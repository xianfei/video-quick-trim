// ffmpeg-static's Windows build omits libsvtav1. Install the full static
// build before packaging, keeping the normal asarUnpack/runtime path.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const {pipeline} = require('node:stream/promises');
const release = require('../assets/windows-ffmpeg.json');

async function prepare() {
  if (process.platform !== 'win32') return;
  // FFMPEG_BIN may point to a user's system installation. Package preparation
  // owns only files inside the project's ffmpeg-static dependency.
  const binary = path.join(path.dirname(require.resolve('ffmpeg-static')),'ffmpeg.exe');
  const framework = path.join(process.env.SystemRoot,'Microsoft.NET');
  const compiler = ['Framework64','Framework'].map(d => path.join(framework,d,'v4.0.30319','csc.exe')).find(fs.existsSync);
  if (!compiler) throw Error('The Windows .NET Framework C# compiler is required to package process control.');
  execFileSync(compiler,['/nologo','/optimize+','/target:exe',
    '/out:'+path.join(path.dirname(binary),'qt-process.exe'),path.join(__dirname,'windows-process-control.cs')],{windowsHide:true});
  const list = fs.existsSync(binary) ? execFileSync(binary,['-hide_banner','-encoders'],{encoding:'utf8',windowsHide:true}) : '';
  if (/\blibsvtav1\b/.test(list)) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'quick-trim-ffmpeg-'));
  try {
    console.log('Preparing the Windows FFmpeg build with SVT-AV1…');
    const response = await fetch(release.url,{signal:AbortSignal.timeout(600000)});
    if (!response.ok) throw Error('FFmpeg download: HTTP '+response.status);
    const archive = path.join(dir,'ffmpeg.zip');
    const hash = createHash('sha256');
    await pipeline(response.body, async function* (stream) {
      for await (const bytes of stream) { hash.update(bytes); yield bytes; }
    }, fs.createWriteStream(archive));
    if (hash.digest('hex') !== release.sha256) throw Error('Windows FFmpeg checksum mismatch');
    const exe = release.directory+'/bin/ffmpeg.exe';
    const license = release.directory+'/LICENSE';
    execFileSync('tar.exe',['-xf',archive,'-C',dir,exe,license],{windowsHide:true});
    const staged = binary+'.new';
    fs.copyFileSync(path.join(dir,exe),staged);
    fs.renameSync(staged,binary);
    fs.copyFileSync(path.join(dir,license),binary+'.LICENSE');
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
}
prepare().catch(error=>{console.error(error.message);process.exitCode=1;});
