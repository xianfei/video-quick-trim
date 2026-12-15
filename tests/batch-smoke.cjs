// End-to-end test against a real desktop window (Chromium or Windows WebView2).
// Node 22+, uses the native bridge, packaged FFmpeg and the normal queue controls.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');

async function test() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'qt-smoke-'));
  const ffmpeg = require('ffmpeg-static');
  const video = path.join(dir,"山景 Sam's $5.mp4");
  const secondDir = path.join(dir, '素材');
  fs.mkdirSync(secondDir);
  const second = path.join(secondDir,'另一段.mp4');
  const trim = path.join(dir,'trim-regression.mp4');
  const sentinel = path.join(dir,"山景 Sam's $5-av1.mp4");
  const server = net.createServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const tauri = process.argv[2] === 'tauri';
  const executable = process.argv[3] || require('electron');
  const profile = path.join(dir,'profile');
  // Exercise live queue controls even when the desktop test window is occluded.
  const args = tauri ? [] : ['--disable-background-timer-throttling','--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding','--remote-debugging-port='+port,'--user-data-dir='+profile,...(process.env.QT_PACKAGED ? [] : ['.'])];
  const env = {...process.env,PATH:path.dirname(ffmpeg)+path.delimiter+process.env.PATH,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:'--remote-debugging-port='+port, WEBVIEW2_USER_DATA_FOLDER:profile};
  const encode = args => execFileSync(ffmpeg,['-v','error','-nostdin',...args],{timeout:90000,windowsHide:true});
  let child,ws;
  try {
    encode(['-f','lavfi','-i','testsrc2=size=160x96:rate=8','-f','lavfi','-i','sine=frequency=400:sample_rate=48000',
      '-t','18','-c:v','libx264','-preset','ultrafast','-c:a','aac',video]);
    encode(['-i',video,'-t','2','-an','-c:v','copy',second]);
    fs.copyFileSync(video,trim);
    // Distinct source dates catch accidental reuse of the first job's metadata.
    fs.utimesSync(video, 1500000000, 1500000000);
    fs.utimesSync(video, 1600000000, 1600000000);
    fs.utimesSync(second, 1650000000, 1650000000);
    if (process.platform==='darwin') {
      // Simulate a copy whose creation date is later than its modification date.
      execFileSync('/usr/bin/osascript',['-l','JavaScript','-e',`function run(args) {
        ObjC.import('Foundation');
        const attrs = $.NSDictionary.dictionaryWithObjectForKey($.NSDate.dateWithTimeIntervalSince1970(1700000000), $.NSFileCreationDate);
        $.NSFileManager.defaultManager.setAttributesOfItemAtPathError(attrs, args[0], null);
      }`,second]);
      assert.equal(fs.statSync(second).birthtimeMs,1700000000000);
    }
    const sources = [video,second].map(p=>fs.statSync(p));
    fs.writeFileSync(sentinel,'keep');
    const invalid = path.join(dir,'invalid.mp4');
    fs.writeFileSync(invalid,'not a video');
    child = spawn(executable,args,{env,stdio:['ignore','ignore','pipe']});
    let diagnostic = '';
    child.stderr.on('data',chunk => { diagnostic = (diagnostic+chunk).slice(-2000); });
    let endpoint;
    for (let i=0;i<300 && !endpoint;i++) {
      if (child.exitCode !== null) throw Error('Desktop process exited '+child.exitCode);
      try {
        const pages = await (await fetch('http://127.0.0.1:'+port+'/json/list')).json();
        endpoint = pages.find(p=>p.type==='page' && p.url.includes('index.html'))?.webSocketDebuggerUrl;
        if (!endpoint && tauri) endpoint=pages.find(p=>p.type==='page' && /tauri\.(localhost)|tauri:\/\//.test(p.url))?.webSocketDebuggerUrl;
      } catch {}
      if (!endpoint) await sleep(200);
    }
    assert(endpoint,'desktop window debugging endpoint');
    ws = new WebSocket(endpoint); await once(ws,'open');
    let seq=0;
    async function evaluate(expression) {
      const id=++seq;
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{ws.removeEventListener('message',reply);reject(Error('Timed out: '+expression.slice(0,120)));},300000);
        function reply(event) {
          const msg=JSON.parse(event.data); if(msg.id!==id) return;
          clearTimeout(timer); ws.removeEventListener('message',reply);
          if(msg.error || msg.result.exceptionDetails) reject(Error(JSON.stringify(msg.error||msg.result.exceptionDetails)));
          else resolve(msg.result.result.value);
        }
        ws.addEventListener('message',reply);
        ws.send(JSON.stringify({id,method:'Runtime.evaluate',params:{expression,awaitPromise:true,returnByValue:true}}));
      });
    }
    const outputDir = path.join(dir,'导出');
    fs.mkdirSync(outputDir);
    // WebView2 may advertise the app URL while its initial document is being replaced.
    // Probe readiness from outside the page before scheduling a mutating operation.
    let ready = false;
    for (let i=0;i<150 && !ready;i++) {
      try { ready=await evaluate('document.readyState==="complete" && !!document.getElementById("batch-open") && !!window.api'); }
      catch(e) { if (!String(e).includes('context was destroyed')) throw e; }
      if (!ready) await sleep(200);
    }
    assert(ready,'desktop document ready');
    let stage = 'queue and trim';
    let report;
    try {
      if (tauri && process.env.GITHUB_ACTIONS) {
        stage = 'managed FFmpeg download';
        await evaluate('('+verifyFfmpegSettings.toString()+')()');
        console.log('Verified system FFmpeg settings, managed download and updated status');
      }
      stage = 'queue and trim';
      const smokeArgs = [[video,second],outputDir,trim,invalid].map(x=>JSON.stringify(x)).join(',');
      report = await evaluate('('+inWindow.toString()+')('+smokeArgs+')');
    } catch(error) {
      await sleep(500);
      throw Error(stage+' (app exit '+child.exitCode+'): '+error+' '+diagnostic);
    }
    assert.equal(report.frames,3);
    assert.notEqual(report.estimate,'—');
    assert.equal(report.outputs.length,2);
    function checkDates(output, source) {
      const actual=fs.statSync(output);
      assert.equal(actual.mtimeMs,source.mtimeMs,'modification time of '+output);
      if (process.platform==='win32' || process.platform==='darwin') {
        assert(Math.abs(actual.birthtimeMs-source.birthtimeMs)<2,'creation time of '+output);
      }
    }
    report.outputs.forEach((output,i)=>checkDates(output,sources[i]));
    assert.equal(fs.readFileSync(sentinel,'utf8'),'keep');
    assert(!fs.existsSync(path.join(dir,'trim-regression-av1.mp4')),'removed job wrote an output');
    const trimInfo = require('node:child_process').spawnSync(ffmpeg,['-hide_banner','-i',trim],{encoding:'utf8'});
    assert.match(trimInfo.stderr,/Duration: 00:00:0[12]\./);
    for(const output of report.outputs) {
      assert(fs.statSync(output).size>100);
      encode(['-i',output,'-map','0:v:0','-frames:v','1','-f','null','-']);
    }
    for (const [i, output] of report.outputs.entries()) {
      const result = require('node:child_process').spawnSync(ffmpeg,['-hide_banner','-i',output],{encoding:'utf8'});
      assert.match(result.stderr,/Video: av1.*yuv420p10le/);
      if (i === 0) assert.match(result.stderr,/Audio: aac/);
      else assert.doesNotMatch(result.stderr,/Audio:/);
    }
    for (const {codec,output} of report.variants) {
      const {stderr} = require('node:child_process').spawnSync(ffmpeg,['-hide_banner','-i',output],{encoding:'utf8'});
      assert.equal(path.dirname(output),outputDir);
      if (codec==='h264') checkDates(output,sources[1]);
      else assert.notEqual(fs.statSync(output).mtimeMs,sources[1].mtimeMs,'disabled preservation');
      assert.match(stderr,new RegExp('Video: '+codec));
      assert.match(stderr,/\d+x480/);
      assert.doesNotMatch(stderr,/Audio:/);
    }
    assert.equal(fs.readdirSync(outputDir).filter(x=>x.startsWith('.quick-trim-')).length,0);
    assert.match(report.outputs[0],/ \(2\)\.mp4$/);
    assert.equal(fs.readdirSync(dir).filter(x=>x.startsWith('.quick-trim-')).length,0);
    console.log('Desktop batch workflow passed:',JSON.stringify(report));
  } finally {
    if(ws) ws.close();
    if(child && child.exitCode===null) {
      const closed=once(child,'exit').catch(()=>{});
      child.kill();
      await Promise.race([closed,sleep(2000)]);
      if(child.exitCode===null && child.signalCode===null) { child.kill('SIGKILL'); await closed; }
    }
    // WebView2/Chromium occasionally holds its profile lock beyond parent exit.
    try { fs.rmSync(dir,{recursive:true,force:true,maxRetries:8,retryDelay:200}); } catch(e) { console.warn(e.message); }
  }
}

async function verifyFfmpegSettings() {
  const wait = async fn => {
    const start = Date.now();
    while (!fn()) {
      if (Date.now()-start>150000) throw Error('FFmpeg settings timeout: '+document.getElementById('ff-error').textContent);
      await new Promise(resolve => setTimeout(resolve,80));
    }
  };
  document.getElementById('batch-open').click();
  const ui = document.querySelector('qt-batch');
  const modal = document.getElementById('ffmpeg-modal');
  const open = async () => {
    ui.querySelector('[data-tools]').click();
    await wait(() => modal.open);
    const current = await window.api.ffmpegInfo();
    if (document.getElementById('ff-path').textContent!==current.ffmpeg) throw Error('Wrong FFmpeg path');
    return current.source;
  };
  if (await open()!=='system' || !document.getElementById('ff-status-text').textContent.includes('系统')) throw Error('System tool not detected');
  document.getElementById('ff-download').click();
  await wait(() => !modal.open && ui.ready);
  if (await open()!=='downloaded' || !document.getElementById('ff-status-text').textContent.includes('已下载')) throw Error('Managed tool not detected');
  document.getElementById('ff-done').click();
  if (modal.open || ui.hidden) throw Error('Did not return to batch');
  ui.querySelector('[data-back]').click();
}

async function inWindow(paths,outputDir,trim,invalid) {
  const wait = async (fn,limit=120000) => {
    const start=Date.now();
    while (!fn()) { if(Date.now()-start>limit) throw Error('Timeout '+fn+' '+document.querySelector('[data-message]')?.textContent); await new Promise(r=>setTimeout(r,60)); }
  };
  function check(ok,message) {if(!ok) throw Error(message);}
  await wait(()=>document.readyState === 'complete' && document.getElementById('batch-open') && window.api);
  await window.api.exportClip({filePath:trim,kind:'lossless',start:0,end:1.5,target:'replace'});
  let progressReports=0;
  const unsubscribe=await window.api.onBatchProgress(e=>{
    if (Number(e.stats.out_time_us)>0 && Number(e.stats.total_size)>0) progressReports++;
  });
  document.getElementById('batch-open').click();
  const ui=document.querySelector('qt-batch');
  const el=s=>ui.querySelector(s);
  await wait(()=>ui.ready);
  check(!el('.bt-bar').textContent.includes('本地处理'),'unexpected processing badge');
  check(el('[data-tools]').hidden===!window.api.pickAndSetFfmpeg,'settings availability');
  await ui.addPaths([paths[0]]);
  const inputDir = p => p.slice(0,Math.max(p.lastIndexOf('/'),p.lastIndexOf('\\')));
  check(el('[data-location]').textContent===inputDir(paths[0]),'source output directory was not shown');
  const viewer = el('.bt-view');
  const start = el('[data-run]');
  check(!viewer.open && !viewer.getBoundingClientRect().height,'comparison took space while collapsed');
  check(!start.disabled && getComputedStyle(start).backgroundColor === 'rgb(242, 204, 96)','start without preview should be highlighted');
  check(ui.jobs.every(j=>j.duration>0 && !j.invalid),'input probe failed '+JSON.stringify(ui.jobs.map(j=>j.error)));
  check(el('[name=codec]').value==='libsvtav1','missing SVT-AV1');
  const preserveTimes = el('[data-preserve-times]');
  if (!preserveTimes.checked) preserveTimes.click();
  check(preserveTimes.checked && ui.optionsFor(ui.jobs[0]).preserveTimes,'file date setting');
  el('.bt-advanced').open=true;
  check(el('[data-command]').textContent.includes('tune=0'),'preview did not reflect default');
  const ignoreTail = el('[data-ignore-tail]');
  check(ignoreTail.checked,'final bitrate spike protection should default to on');
  // Reproduce a muxer flush in the last 0.1% independently of machine speed.
  const {strip,duration} = ui.jobs[0];
  strip.record(duration * 0.5, 1000000, duration);
  strip.record(duration * 0.99, 3000000, duration);
  strip.record(duration * 0.999, 5000000, duration);
  strip.record(duration, 8000000, duration);
  ui.renderQueue();
  const scaled = strip.line.getAttribute('d');
  check(strip.peak===strip.intervalRate(1) && strip.vertices.at(-1).rate===strip.intervalRate(3),
    'tail distorted the chart scale or lost the true bitrate');
  ignoreTail.click();
  check(strip.peak===strip.intervalRate(3) && strip.line.getAttribute('d')!==scaled,'full scale was not restored');
  ignoreTail.click();
  check(strip.line.getAttribute('d')===scaled && strip.points.length===4,'display toggle discarded chart data');
  el('[name=performance]').value='light';
  el('[name=performance]').dispatchEvent(new Event('input',{bubbles:true}));
  check(el('[data-command]').textContent.includes('lp=1'),'CPU policy missing');
  el('[data-trial-all]').click();await wait(()=>!ui.busy);
  const frames=ui.jobs[0].trial?.frames;
  check(frames?.length===3,'sample failure '+ui.jobs[0].trialError);
  const curve = job => job.row.querySelector('.bt-line').getAttribute('d');
  check(!curve(ui.jobs[0]),'trial samples appeared in the full encode chart');
  check(!viewer.open,'trial unexpectedly opened the viewer');
  el('[data-compare-open]').click();
  const frameRect = el('.bt-frame').getBoundingClientRect();
  check(viewer.open && frameRect.width>innerWidth*.85 && frameRect.height>innerHeight*.6,'expanded comparison size');
  await wait(()=>el('[data-original]').naturalWidth>0 && el('[data-output]').naturalWidth>0);
  const estimate=el('[data-size]').textContent;
  el('[data-sample]').selectedIndex=2;el('[data-sample]').dispatchEvent(new Event('change'));
  check(el('[data-output]').src===frames[2].encoded,'frame pair did not change');
  el('[data-zoom]').click();
  check(el('.bt-frame').classList.contains('zoom'),'zoom failed');
  el('[data-compare-close]').click();
  check(!viewer.open,'comparison did not close');
  // Keep the first encode alive long enough to exercise native suspension
  // even on fast Windows runners. Cancel it, then restore source resolution.
  el('[name=resize]').value='1080';
  el('[name=resize]').dispatchEvent(new Event('input',{bubbles:true}));
  el('[data-run]').click();await wait(()=>ui.operation && !el('[data-run]').disabled);
  el('[data-run]').click();await wait(()=>ui.paused || !ui.busy);
  check(ui.paused,'pause failed: '+el('[data-message]').textContent+' / '+ui.jobs.map(j=>j.error));
  check(!ignoreTail.disabled,'chart display option unavailable during encoding');
  check(preserveTimes.disabled,'output date policy changed during encoding');
  check(!el('[data-add]').disabled,'cannot add while paused');
  await ui.addPaths([invalid]);
  check(ui.jobs.at(-1).invalid,'unreadable input was accepted');
  const elapsed=ui.active.elapsed;
  await new Promise(r=>setTimeout(r,650));
  check(ui.active.elapsed===elapsed,'pause clock advanced');
  el('[data-run]').click();await wait(()=>!ui.paused);
  await wait(()=>curve(ui.jobs[0]) || !ui.busy);
  check(ui.busy && ui.jobs[0].strip.points.at(-1).t < ui.jobs[0].duration,'missing live partial curve');
  el('[data-cancel]').click();await wait(()=>!ui.busy);
  check(!ui.jobs.some(j=>j.output),'cancel published output');
  el('[name=resize]').value='source';
  el('[name=resize]').dispatchEvent(new Event('input',{bubbles:true}));
  check(!ui.jobs[0].trial && !start.disabled,'direct export required a trial');
  check(!curve(ui.jobs[0]),'previous bitrate samples survived a settings change');
  start.click();
  // The progress listener is already ready. Add files on the first microtask,
  // before an occluded window's throttled timers can miss this short encode.
  await Promise.resolve();
  check(ui.operation,'direct export did not start');
  check(!el('[data-add]').disabled,'cannot add while encoding');
  const pending = ui.addPaths([trim,paths[1],paths[0]]);
  check(ui.jobs.length===4 && !curve(ui.jobs[3]),'appended job or duplicate handling');
  const remove = ui.jobs[2].row.querySelector('button');
  check(!remove.disabled && ui.active.row.querySelector('button').disabled,'pending and active removal states');
  remove.click();
  check(ui.jobs.length===3 && ui.jobs[2].path===paths[1],'removing a pending job skipped its neighbor');
  await pending;
  if (inputDir(paths[0]) !== inputDir(paths[1])) {
    check(!el('[data-other-dirs]').hidden && el('[data-dir-list]').textContent.includes(inputDir(paths[1])),'mixed source directories missing');
  }
  await wait(()=>!ui.busy);
  check(ui.jobs.filter(j=>!j.invalid).every(j=>j.output),'export failure '+ui.jobs.map(j=>j.error));
  for (const job of ui.jobs.filter(j=>j.output)) {
    const row=job.row;
    check(curve(job).includes(' L1000.00 ') && row.querySelector('.bt-area').getAttribute('d').endsWith('Z'),'completed curve did not span the file');
    const chart=row.querySelector('.bt-bitrate'), cursor=chart.querySelector('.bt-cursor');
    const rect=chart.getBoundingClientRect();
    const hover=(event, fraction)=>chart.dispatchEvent(new PointerEvent(event,{clientX:rect.left + rect.width*fraction}));
    hover('pointerenter',0.25);
    check(!cursor.hidden && /bps/.test(cursor.textContent),'bitrate did not appear on pointer entry');
    const x=parseFloat(cursor.style.left);
    hover('pointermove',0.8);
    check(parseFloat(cursor.style.left)>x+50 && Number.isFinite(parseFloat(cursor.style.top)),'marker did not follow pointer');
    check(cursor.querySelector('.bt-readout').getBoundingClientRect().right<=rect.right,'readout overflowed the chart');
    hover('pointerleave',0.8);
    check(cursor.hidden && job.strip.points.some(p=>p.bytes>0 && p.t>0),'invalid chart or lingering pointer');
  }
  check(el('[data-percent]').textContent==='100%' && el('[data-total-eta]').textContent==='0:00','completion metrics');
  ui.jobs.find(j=>j.invalid).row.querySelector('button').click();
  const report={frames:frames.length,estimate,outputs:ui.jobs.map(j=>j.output),elapsed:ui.jobs.map(j=>j.elapsed),variants:[]};
  ui.querySelector('.bt-row button').click();
  ui.setFolder(outputDir);
  check(el('[data-location]').textContent===outputDir,'selected folder was not shown');
  el('[data-origin]').click();
  check(el('[data-location]').textContent===inputDir(paths[1]),'source folder was not restored');
  ui.setFolder(outputDir);
  const change=(name,value)=>{
    const select=el('[name='+name+']'); select.value=value;
    select.dispatchEvent(new Event('input',{bubbles:true}));
  };
  for (const [encoder,codec] of [['libx264','h264'],['libx265','hevc'],['libaom-av1','av1']]) {
    if (codec==='hevc') preserveTimes.click();
    change('codec',encoder);change('mode','bitrate');change('container','MKV');
    change('resize','480');change('fps','24 fps');change('audio','移除音频');change('depth','8-bit');
    change('speed',encoder==='libaom-av1'?'6':'veryfast');
    const prefix = codec==='av1';
    change('nameRule',prefix?'prefix':'suffix');
    change('nameText','../');
    check(start.disabled && !el('[data-name-error]').hidden && !el('[data-command]').textContent,'invalid filename was accepted');
    change('nameText',prefix?'归档_':'_压缩版');
    const expectedName = prefix?'归档_另一段.mkv':'另一段_压缩版.mkv';
    check(el('[data-name-preview]').textContent===expectedName && el('[data-command]').textContent.includes(expectedName),'filename previews diverged');
    check(el('[data-command]').textContent.includes('-b:v 3.2M'),'bitrate preview');
    el('[data-run]').click();await wait(()=>!ui.busy);
    check(ui.jobs[0].output,'variant '+encoder+' '+ui.jobs[0].error);
    const published = codec==='hevc' ? '另一段_压缩版 (2).mkv' : expectedName;
    check(ui.jobs[0].output.split(/[\\/]/).pop()===published,'unexpected published filename '+ui.jobs[0].output);
    report.variants.push({codec,output:ui.jobs[0].output});
  }
  check(progressReports>0,'native encoder progress never arrived');
  unsubscribe();
  return report;
}
test().catch(e=>{console.error(e);process.exitCode=1;});
