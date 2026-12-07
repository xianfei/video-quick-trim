// One FFmpeg workspace per operation. Child processes and temporary files
// belong to the originating window, including when that window is closed.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createInterface } = require('node:readline');
const exec = promisify(execFile);

async function controlChild(child, action) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (action === 'cancel') { child.kill('SIGKILL'); return; }
  if (process.platform !== 'win32') {
    process.kill(child.pid, action === 'pause' ? 'SIGSTOP' : 'SIGCONT');
    return;
  }
  // Windows has no SIGSTOP/SIGCONT. Operate on the FFmpeg process handle.
  const method = action === 'pause' ? 'NtSuspendProcess' : 'NtResumeProcess';
  const script = `$ErrorActionPreference='Stop'; Add-Type -Name Native -Namespace QT -MemberDefinition '[DllImport("ntdll.dll")] public static extern int ${method}(IntPtr process);'; $p=Get-Process -Id ${Number(child.pid)}; if ([QT.Native]::${method}($p.Handle) -ne 0) {throw 'FFmpeg process control failed'}`;
  await exec('powershell.exe', ['-NoProfile','-NonInteractive','-EncodedCommand', Buffer.from(script,'utf16le').toString('base64')], { windowsHide: true });
}

function publish(output, requested) {
  const {dir, name, ext} = path.parse(requested);
  for (let index = 1; ; index++) {
    const target = path.join(dir, index === 1 ? name + ext : name + ' (' + index + ')' + ext);
    try { fs.closeSync(fs.openSync(target, 'wx')); }
    catch (error) { if (error.code === 'EEXIST') continue; throw error; }
    try { fs.renameSync(output, target); return target; }
    catch (error) { fs.unlinkSync(target); throw error; }
  }
}

function registerBatch({ipcMain, dialog, BrowserWindow, ffmpegPath, extensions}) {
  const tasks = new Map();
  const key = (owner, id) => owner.id + '/' + id;
  function task(owner, id) {
    const job = tasks.get(key(owner,id));
    if (!job) throw new Error('任务已结束');
    return job;
  }
  ipcMain.handle('batchFiles', async e => {
    const r = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender), {
      properties:['openFile','multiSelections'], filters:[{name:'Video',extensions}]
    });
    return r.canceled ? [] : r.filePaths;
  });
  ipcMain.handle('batchFolder', async e => {
    const r = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender), {
      properties:['openDirectory','createDirectory']
    });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('batchCodecs', async () => (await exec(ffmpegPath, ['-hide_banner','-encoders'], {windowsHide:true})).stdout);
  ipcMain.handle('batchBegin', (e, {id,filePath,trial}) => {
    const owner = e.sender;
    const k = key(owner,id);
    if (tasks.has(k)) throw new Error('重复任务');
    const dir = fs.mkdtempSync(path.join(trial ? os.tmpdir() : path.dirname(filePath), '.quick-trim-'));
    const job = {dir,child:null,canceled:false,paused:false};
    job.onClose = () => {
      job.canceled = true;
      if (job.child) {
        job.child.once('close', () => fs.rmSync(dir,{recursive:true,force:true,maxRetries:4}));
        job.child.kill('SIGKILL');
      } else fs.rmSync(dir,{recursive:true,force:true,maxRetries:4});
      tasks.delete(k);
    };
    owner.once('destroyed',job.onClose);
    tasks.set(k,job);
    return dir;
  });
  ipcMain.handle('batchControl', async (e,{id,action}) => {
    const job = task(e.sender,id);
    if (action === 'cancel') job.canceled = true;
    else if (action !== 'pause' && action !== 'resume') throw new Error('未知操作');
    await controlChild(job.child,action);
    job.paused = action === 'pause';
  });
  ipcMain.handle('batchStep', async (e,{id,args}) => {
    const job = task(e.sender,id);
    if (job.canceled || job.child) throw new Error('任务已取消或正在执行');
    const output = args.at(-1);
    if (path.dirname(path.resolve(output)) !== path.resolve(job.dir)) throw new Error('临时目录无效');
    const child = spawn(ffmpegPath,args,{stdio:['ignore','pipe','pipe'],windowsHide:true});
    job.child = child;
    let errorLog = '', block = {};
    child.stderr.on('data', b => { errorLog = (errorLog + b).slice(-5000); });
    createInterface({input:child.stdout}).on('line', line => {
      const i=line.indexOf('=');
      if (i<0) return;
      block[line.slice(0,i)] = line.slice(i+1).trim();
      if (line.startsWith('progress=')) {
        if (!e.sender.isDestroyed()) e.sender.send('batch-progress',{id,stats:block});
        block = {};
      }
    });
    try {
      const exited = new Promise((resolve,reject) => {
        child.once('error',reject);
        child.once('close',code => code === 0 ? resolve() : reject(new Error(job.canceled ? '已取消' : errorLog || 'FFmpeg 执行失败')));
      });
      if (job.paused) await Promise.all([exited,controlChild(child,'pause').catch(err=>{child.kill('SIGKILL');throw err;})]);
      else await exited;
      if (job.canceled) throw new Error('已取消');
      return {bytes:fs.statSync(output).size, image:output.endsWith('.png') ? fs.readFileSync(output).toString('base64') : null};
    } finally { job.child = null; }
  });
  ipcMain.handle('batchEnd', (e,{id,target}) => {
    const job = task(e.sender,id);
    if (job.child) throw new Error('FFmpeg 正在运行');
    try {
      if (target && !job.canceled) return publish(path.join(job.dir,'output'+path.extname(target)),target);
      return null;
    } finally {
      tasks.delete(key(e.sender,id));
      e.sender.removeListener('destroyed',job.onClose);
      fs.rmSync(job.dir,{recursive:true,force:true,maxRetries:4});
    }
  });
}
module.exports = {registerBatch};
