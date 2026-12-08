// Tag the body with the OS so CSS can pad the top bar clear of the native
// window controls (macOS traffic lights on the left, Windows controls on right).
document.body.classList.add('platform-' + (window.api.platform || 'other'));

// ---------- element refs ----------
const $ = (id) => document.getElementById(id);
const dropzone = $('dropzone');
const editor = $('editor');
const video = $('video');
const filenameEl = $('filename');
const track = $('track');
const filmstrip = $('filmstrip');
const sel = $('sel');
const dimLeft = $('dim-left');
const dimRight = $('dim-right');
const playhead = $('playhead');
const handleStart = $('handle-start');
const handleEnd = $('handle-end');
const startInput = $('start-input');
const endInput = $('end-input');
const durLabel = $('dur-label');
const playBtn = $('play-btn');
const preciseCheck = $('precise-check');
const previewFallback = $('preview-fallback');
const overlay = $('overlay');
const overlayMsg = $('overlay-msg');
const progressBar = $('progress-bar');
const progressPct = $('progress-pct');
const toastEl = $('toast');

// ---------- state ----------
let filePath = null;
let duration = 0;
let startT = 0;
let endT = 0;
const MIN_GAP = 0.05;
let ffmpegReady = false;       // Tauri: set once ffmpeg is found/installed
let ffmpegMissing = false;     // Tauri: set once the status check confirms it's absent
let pendingLoadPath = null;    // a file to load after ffmpeg becomes ready
let currentInfo = null;        // probe result for the loaded file (shown in 高级设置)
let pendingAutoplay = false;   // start playing once the next load has metadata

// Persisted preferences (shared across windows via localStorage).
const settings = {
  preserveTimes: localStorage.getItem('qt.preserveTimes') === '1',
  autoplay: localStorage.getItem('qt.autoplay') === '1'
};
function saveSetting(key, val) {
  settings[key] = val;
  try { localStorage.setItem('qt.' + key, val ? '1' : '0'); } catch (_) {}
}

// ---------- time helpers ----------
const pad = (n) => String(n).padStart(2, '0');
const pad3 = (n) => String(n).padStart(3, '0');

function formatTime(sec) {
  sec = Math.max(0, sec || 0);
  const totalMs = Math.round(sec * 1000);
  const ms = totalMs % 1000;
  let t = Math.floor(totalMs / 1000);
  const s = t % 60; t = Math.floor(t / 60);
  const m = t % 60; const h = Math.floor(t / 60);
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad3(ms)}`;
}

function parseTime(str) {
  const s = String(str).trim();
  let m = s.match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/);   // HH:MM:SS(.mmm)
  if (m) return (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
  m = s.match(/^(\d+):(\d+(?:\.\d+)?)$/);             // MM:SS(.mmm)
  if (m) return (+m[1]) * 60 + parseFloat(m[2]);
  if (/^\d+(?:\.\d+)?$/.test(s)) return parseFloat(s); // bare seconds
  return null;                                         // reject anything else
}

// Resolve a filesystem path into a <video>-playable URL. Provided by the
// platform bridge (Electron: file:// ; Tauri: local http media server).
const toMediaSrc = (p) => window.api.toMediaSrc(p);

// ---------- toast ----------
let toastTimer = null;
function toast(msg, isError = false) {
  toastEl.textContent = msg;
  toastEl.classList.toggle('error', isError);
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add('hidden'), isError ? 5000 : 2500);
}

// ---------- load a video ----------
async function loadVideo(p, autoplay = settings.autoplay) {
  // ffmpeg must be available before we can probe/preview (Tauri may need setup).
  // While the status check is still in flight, just queue — don't flash the
  // setup modal; only prompt once we KNOW ffmpeg is missing.
  if (!ffmpegReady) { pendingLoadPath = p; if (ffmpegMissing) presentFfmpegModal(); return; }
  try {
    const info = await window.api.probe(p);
    if (filePath && p !== filePath) resetCuts();
    filePath = p;
    currentInfo = info;
    duration = info.durationSec || 0;
    startT = 0;
    endT = duration;

    filenameEl.textContent = info.name;
    if (window.api.whenReady) await window.api.whenReady(); // media-server base ready (Tauri)
    pendingAutoplay = !!autoplay;
    video.src = toMediaSrc(p);
    video.load();
    setCaptureSource(p); // hidden decoder that feeds the fine-tune loupe's neighbour frames

    batch.hide();
    dropzone.classList.add('hidden');
    editor.classList.remove('hidden');
    hidePreviewFallback();

    renderSelection();
    updateInputs();
    renderCuts();
    buildFilmstrip(p);
  } catch (err) {
    toast('无法读取该视频：' + err.message, true);
  }
}

async function buildFilmstrip(p) {
  filmstrip.innerHTML = '';
  const COUNT = 12;
  // placeholders first
  for (let i = 0; i < COUNT; i++) {
    const f = document.createElement('div');
    f.className = 'frame';
    filmstrip.appendChild(f);
  }
  try {
    const thumbs = await window.api.thumbnails({ filePath: p, count: COUNT, durationSec: duration });
    if (p !== filePath) return; // user switched videos meanwhile
    const frames = filmstrip.children;
    thumbs.forEach((url, i) => {
      if (url && frames[i]) frames[i].style.backgroundImage = `url("${url}")`;
    });
  } catch (_) { /* filmstrip is best-effort */ }
}

// ---------- selection rendering ----------
function renderSelection() {
  const W = track.clientWidth;
  if (duration <= 0) return;
  const sx = (startT / duration) * W;
  const ex = (endT / duration) * W;
  sel.style.left = sx + 'px';
  sel.style.width = Math.max(0, ex - sx) + 'px';
  dimLeft.style.width = sx + 'px';
  dimRight.style.left = ex + 'px';
  dimRight.style.width = Math.max(0, W - ex) + 'px';
}

function updatePlayhead() {
  const W = track.clientWidth;
  if (duration <= 0) return;
  playhead.style.left = (video.currentTime / duration) * W + 'px';
}

function updateInputs() {
  if (document.activeElement !== startInput) startInput.value = formatTime(startT);
  if (document.activeElement !== endInput) endInput.value = formatTime(endT);
  durLabel.textContent = formatTime(Math.max(0, endT - startT));
}

// ---------- handle dragging (QuickLook-style precision fine-tuning) ----------
// "Pull up to fine-tune", like iOS variable-speed scrubbing:
//   • Drag horizontally as usual — the handle tracks the cursor 1:1 (跟手).
//   • Drag the cursor UP off the timeline and the px→time mapping gears down
//     (every HALVE_PX of lift halves the sensitivity), so a long mouse sweep
//     becomes a frame-level nudge. Return to the timeline level → back to 1:1.
// We integrate relative deltas (curT += dx · gain); at gain 1 that's identical
// to direct positioning, so unfine drags drift not at all.
const DRAG = {
  DEAD: 22,        // px of upward slack before gearing engages
  HALVE_PX: 90,    // each HALVE_PX of additional lift halves sensitivity
  GAIN_MIN: 0.05,  // finest mapping (5% of 1:1)
  TILES: 5,        // neighbor frames shown in the loupe (odd → middle is the exact frame)
  STEP_BASE: 1.0,  // seconds between adjacent frames at gain 1; shrinks with the gear
  SETTLE_MS: 70    // debounce before rendering the neighbor frames
};

// Map upward lift (px above the grab point) → sensitivity gain in [GAIN_MIN, 1].
function gainForLift(lift) {
  const over = lift - DRAG.DEAD;
  if (over <= 0) return 1;
  return Math.max(DRAG.GAIN_MIN, Math.pow(0.5, over / DRAG.HALVE_PX));
}

// --- frame loupe: a row of the REAL frames surrounding the cut point, captured
// live by drawing a hidden <video> to canvases (no ffmpeg round-trip; identical
// in both backends). The gap between adjacent frames tracks the gear — the finer
// you fine-tune, the closer together (down to ~1 frame) they sit. ---
const TILE_W = 52;
let loupeEl = null, loupeRow = null, loupeTime = null, loupeHint = null, loupeArrow = null;
let loupeShown = false;
let loupeTiles = [];           // <canvas> per frame; middle index is the exact cut
let framesCapable = false;     // false when the codec can't be decoded for preview

// A second, independently-seekable decoder used only to grab neighbour frames,
// so the main preview's playhead is never disturbed.
let capVideo = null, capGen = 0, settleTimer = null;
function ensureCapVideo() {
  if (capVideo) return;
  capVideo = document.createElement('video');
  capVideo.muted = true; capVideo.playsInline = true; capVideo.preload = 'auto';
  capVideo.style.cssText = 'position:fixed;left:-10000px;top:0;width:2px;height:2px;opacity:0;pointer-events:none;';
  document.body.appendChild(capVideo);
}
function setCaptureSource(p) {
  ensureCapVideo();
  capVideo.src = toMediaSrc(p);
  capVideo.load();
}

const tileCenter = () => (DRAG.TILES - 1) / 2;
function ensureLoupe() {
  if (loupeEl) return;
  loupeEl = document.createElement('div');
  loupeEl.className = 'loupe';
  loupeEl.innerHTML =
    '<div class="loupe-view"><div class="loupe-row"></div></div>' +
    '<div class="loupe-time">00:00:00.000</div>' +
    '<div class="loupe-hint">↑ 向上拖动可微调</div>' +
    '<div class="loupe-arrow"></div>';
  document.body.appendChild(loupeEl);
  loupeRow = loupeEl.querySelector('.loupe-row');
  loupeTime = loupeEl.querySelector('.loupe-time');
  loupeHint = loupeEl.querySelector('.loupe-hint');
  loupeArrow = loupeEl.querySelector('.loupe-arrow');
}
function buildLoupeTiles() {
  const vw = video.videoWidth, vh = video.videoHeight;
  const tileH = vw && vh ? Math.max(24, Math.min(64, Math.round((TILE_W * vh) / vw))) : 30;
  loupeRow.innerHTML = '';
  loupeTiles = [];
  for (let i = 0; i < DRAG.TILES; i++) {
    const c = document.createElement('canvas');
    c.width = TILE_W; c.height = tileH;
    c.className = 'loupe-tile' + (i === tileCenter() ? ' center' : '');
    loupeRow.appendChild(c);
    loupeTiles.push(c);
  }
}
// Times of the frames to show: centred on t, spaced by a gear-scaled step.
function tileTimes(t, gain) {
  const step = Math.max(1 / 60, DRAG.STEP_BASE * gain);
  const arr = [];
  for (let i = 0; i < DRAG.TILES; i++) arr.push(Math.max(0, Math.min(duration || 0, t + (i - tileCenter()) * step)));
  return arr;
}
function drawTile(idx, srcVideo) {
  const c = loupeTiles[idx];
  const vw = srcVideo.videoWidth, vh = srcVideo.videoHeight;
  if (!c || !vw || !vh) return;
  const scale = Math.max(c.width / vw, c.height / vh); // cover
  const dw = vw * scale, dh = vh * scale;
  c.getContext('2d').drawImage(srcVideo, (c.width - dw) / 2, (c.height - dh) / 2, dw, dh);
}
function seekCapture(t) {
  return new Promise((resolve) => {
    if (!capVideo || capVideo.readyState < 1) return resolve(false);
    if (Math.abs(capVideo.currentTime - t) < 1e-3 && capVideo.readyState >= 2) return resolve(true);
    let done = false;
    const finish = (ok) => { if (done) return; done = true; capVideo.removeEventListener('seeked', onSeeked); clearTimeout(to); resolve(ok); };
    const onSeeked = () => finish(true);
    const to = setTimeout(() => finish(false), 500);
    capVideo.addEventListener('seeked', onSeeked);
    try { capVideo.currentTime = t; } catch (_) { finish(false); }
  });
}
// Seek the hidden decoder to each neighbour time in turn and paint its tile.
// `gen` guards against a newer drag position superseding this pass mid-flight.
async function captureNeighbors(times, gen) {
  for (let i = 0; i < times.length; i++) {
    if (i === tileCenter()) continue;     // centre is painted from the main preview
    if (gen !== capGen) return;
    const ok = await seekCapture(times[i]);
    if (gen !== capGen) return;
    if (ok) drawTile(i, capVideo);
  }
}

function positionLoupe(t) {
  const LW = loupeEl.offsetWidth || 280;
  const rect = track.getBoundingClientRect();
  const hx = rect.left + (duration > 0 ? (t / duration) * rect.width : 0);
  const left = Math.max(6, Math.min(window.innerWidth - LW - 6, hx - LW / 2));
  loupeEl.style.left = left + 'px';
  loupeEl.style.top = (rect.top - (loupeEl.offsetHeight || 96) - 12) + 'px';
  loupeArrow.style.left = Math.max(12, Math.min(LW - 12, hx - left)) + 'px'; // keep pointing at the handle even when clamped
}
function updateLoupe(t, gain) {
  if (!loupeShown) return;
  loupeTime.textContent = formatTime(t);
  const fine = gain < 0.999;
  loupeHint.textContent = fine ? ('精调 ' + Math.round(1 / gain) + '×') : '↑ 向上拖动可微调';
  loupeHint.classList.toggle('fine', fine);

  if (framesCapable) {
    drawTile(tileCenter(), video);        // live centre frame, straight from the main preview
    const times = tileTimes(t, gain);
    const gen = ++capGen;                 // invalidate any in-flight neighbour capture
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => { drawTile(tileCenter(), video); captureNeighbors(times, gen); }, DRAG.SETTLE_MS);
  }
  positionLoupe(t);
}
function showLoupe(t, gain) {
  ensureLoupe();
  if (!loupeShown) {
    loupeShown = true;
    loupeEl.classList.toggle('no-frames', !framesCapable);
    if (framesCapable) buildLoupeTiles();
    loupeEl.classList.add('show');
  }
  updateLoupe(t, gain);
}
function hideLoupe() {
  loupeShown = false;
  capGen++;                                // cancel any pending capture
  clearTimeout(settleTimer);
  if (loupeEl) loupeEl.classList.remove('show');
}

function beginDrag(which, ev) {
  ev.preventDefault();
  const rect = track.getBoundingClientRect();
  const handleEl = which === 'start' ? handleStart : handleEnd;
  let lastX = ev.clientX;
  const refY = ev.clientY;        // gearing is measured as upward lift from here
  let curGain = 1;
  const curT = () => (which === 'start' ? startT : endT);

  const apply = (t) => {
    if (which === 'start') {
      startT = Math.max(0, Math.min(t, endT - MIN_GAP));
      video.currentTime = startT;
    } else {
      endT = Math.min(duration, Math.max(t, startT + MIN_GAP));
      video.currentTime = endT;
    }
    renderSelection();
    updateInputs();
    updateLoupe(curT(), curGain);
  };

  const move = (e) => {
    const dx = e.clientX - lastX;
    lastX = e.clientX;
    curGain = gainForLift(refY - e.clientY);
    if (!loupeShown) showLoupe(curT(), curGain); // teaches the up-drag from the first move
    apply(curT() + (dx / rect.width) * duration * curGain);
    handleEl.classList.toggle('focusing', curGain < 0.999);
  };

  const up = () => {
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
    handleEl.classList.remove('focusing');
    hideLoupe();
  };

  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
}
handleStart.addEventListener('mousedown', (e) => beginDrag('start', e));
handleEnd.addEventListener('mousedown', (e) => beginDrag('end', e));

// ---------- click track to seek ----------
track.addEventListener('mousedown', (e) => {
  if (e.target.classList.contains('handle')) return;
  const rect = track.getBoundingClientRect();
  const x = Math.min(rect.width, Math.max(0, e.clientX - rect.left));
  video.currentTime = (x / rect.width) * duration;
  updatePlayhead();
});

// ---------- time inputs ----------
function commitInput(which) {
  const el = which === 'start' ? startInput : endInput;
  const v = parseTime(el.value);
  if (v === null) { updateInputs(); return; }
  if (which === 'start') {
    startT = Math.max(0, Math.min(v, endT - MIN_GAP));
    video.currentTime = startT;
  } else {
    endT = Math.min(duration, Math.max(v, startT + MIN_GAP));
    video.currentTime = endT;
  }
  renderSelection();
  updateInputs();
}
startInput.addEventListener('change', () => commitInput('start'));
endInput.addEventListener('change', () => commitInput('end'));
startInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') startInput.blur(); });
endInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') endInput.blur(); });

// ---------- playback ----------
function togglePlay() {
  if (video.paused) {
    if (video.currentTime < startT || video.currentTime >= endT - 0.02) {
      video.currentTime = startT;
    }
    video.play();
  } else {
    video.pause();
  }
}
playBtn.addEventListener('click', togglePlay);
video.addEventListener('click', togglePlay);
video.addEventListener('play', () => { playBtn.textContent = '❚❚'; });
video.addEventListener('pause', () => { playBtn.textContent = '▶'; });

video.addEventListener('timeupdate', () => {
  if (!video.paused && video.currentTime >= endT) {
    video.currentTime = startT; // loop within selection
  }
  updatePlayhead();
});

// If the selection reaches the true end of the media, 'timeupdate' may not fire
// the loop before playback stops — restart the selection on 'ended'.
video.addEventListener('ended', () => {
  if (endT >= duration - 0.05) { video.currentTime = startT; video.play(); }
});

video.addEventListener('loadedmetadata', () => {
  if (!duration || duration <= 0) {
    duration = video.duration || 0;
    endT = duration;
    renderSelection();
    updateInputs();
  }
  // videoWidth === 0 after metadata means the codec can't be decoded for preview.
  framesCapable = !!video.videoWidth;        // gates the loupe's frame thumbnails
  if (!video.videoWidth) showPreviewFallback(); else hidePreviewFallback();
  if (pendingAutoplay) {
    pendingAutoplay = false;
    video.currentTime = startT;
    video.play().catch(() => {});
  }
});

// Decode/codec failure (e.g. HEVC/HDR without OS support): trimming still works.
video.addEventListener('error', () => { framesCapable = false; showPreviewFallback(); });

function showPreviewFallback() { if (previewFallback) previewFallback.classList.remove('hidden'); }
function hidePreviewFallback() { if (previewFallback) previewFallback.classList.add('hidden'); }

// ---------- keyboard ----------
window.addEventListener('keydown', (e) => {
  const typing = document.activeElement === startInput || document.activeElement === endInput;
  if (typing) return;
  if (editor.classList.contains('hidden')) return;
  // When a settings dialog is open, only Escape (to close it) is handled.
  const openModalEl = document.querySelector('.modal:not(.hidden)');
  if (openModalEl?.id === 'ffmpeg-modal') return; // Native dialog handles Escape.
  if (openModalEl) { if (e.key === 'Escape') closeModal(openModalEl); return; }
  if (e.key === ' ') { e.preventDefault(); togglePlay(); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); video.currentTime = Math.max(0, video.currentTime - (e.shiftKey ? 1 : 0.1)); updatePlayhead(); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); video.currentTime = Math.min(duration, video.currentTime + (e.shiftKey ? 1 : 0.1)); updatePlayhead(); }
});

window.addEventListener('resize', () => { renderSelection(); updatePlayhead(); });

// ---------- open / drop ----------
const batch = document.querySelector('qt-batch');
$('batch-open').addEventListener('click', () => {
  dropzone.classList.add('hidden');
  batch.show();
});
batch.addEventListener('batch-close', () => {
  dropzone.classList.remove('hidden');
  $('batch-open').focus();
});
batch.addEventListener('batch-ffmpeg-settings', presentFfmpegModal);
$('open-btn').addEventListener('click', openFile);
$('close-btn').addEventListener('click', () => {
  video.pause();
  video.removeAttribute('src');
  video.load();
  filePath = null;
  resetCuts();
  editor.classList.add('hidden');
  dropzone.classList.remove('hidden');
});

async function openFile() {
  const p = await window.api.openDialog();
  if (p) loadVideo(p);
}

// Drag-and-drop is handled by the platform bridge (Electron DOM events / Tauri
// native drag-drop events), surfaced uniformly via window.api.onFileDrop.
if (window.api.onFileDrop) window.api.onFileDrop({
  onEnter: () => dropzone.classList.add('dragover'),
  onLeave: () => dropzone.classList.remove('dragover'),
  onDrop: (p, paths) => {
    dropzone.classList.remove('dragover');
    if (!batch.hidden) batch.addPaths(paths || [p]);
    else if (p) loadVideo(p);
  }
});

// Load a file the app was launched/opened with (double-click, "Open With").
if (window.api.onOpenFile) window.api.onOpenFile((p) => { if (p) loadVideo(p); });

// ---------- ffmpeg setup (Tauri: ffmpeg isn't bundled) ----------
const ffModal = $('ffmpeg-modal');
const ffActions = $('ff-actions');
const ffProgressWrap = $('ff-progress-wrap');
const ffBar = $('ff-bar');
const ffPct = $('ff-pct');
const ffTitle = $('ff-title');
const ffStatus = $('ff-status');
const ffStatusText = $('ff-status-text');
const ffPath = $('ff-path');
const ffNote = $('ff-note');
const ffDesc = $('ff-desc');
const ffError = $('ff-error');
const ffDoneBtn = $('ff-done');
const ffDownloadBtn = $('ff-download');
const ffPickBtn = $('ff-pick');

let ffDownloading = false;
function hideFfmpegModal() {
  ffModal.close();
  ffModal.classList.add('hidden');
}
function showFfmpegError(message) {
  ffError.textContent = message;
  ffError.classList.remove('hidden');
}

const FF_SOURCE_LABEL = {
  bundled: '内置 ffmpeg（随应用打包）',
  downloaded: '已下载的 ffmpeg（应用数据目录）',
  system: '系统 FFmpeg', manual: '手动指定的 FFmpeg'
};

// Populate the modal from the current ffmpeg state: when it's already available
// show WHERE it comes from (no misleading "download needed" prompt); only when
// it's genuinely missing do we lead with download / manual-pick.
async function renderFfmpegModal() {
  let info = { available: false, source: 'none' };
  try { if (window.api.ffmpegInfo) info = await window.api.ffmpegInfo(); } catch (_) {}

  if (info.available) {
    ffTitle.textContent = 'FFmpeg 设置';
    ffStatus.classList.remove('hidden', 'warn');
    ffStatus.classList.add('ok');
    ffStatusText.textContent = '正在使用：' + (FF_SOURCE_LABEL[info.source] || 'ffmpeg');
    ffPath.textContent = info.ffmpeg || '';
    ffNote.classList.toggle('hidden', !!info.ffprobe);
    ffNote.textContent = info.ffprobe ? '' : '未找到 ffprobe —— 时长/分辨率会回退到解析 ffmpeg 输出。';
    ffDesc.textContent = '裁剪和批量转码共用此 FFmpeg。';
    ffDoneBtn.classList.remove('hidden');
    ffDownloadBtn.textContent = '重新下载 FFmpeg';
    ffDownloadBtn.classList.remove('btn-primary'); ffDownloadBtn.classList.add('btn-secondary');
    ffPickBtn.textContent = '手动选择其他 ffmpeg…';
  } else {
    ffTitle.textContent = '需要 ffmpeg';
    ffStatus.classList.remove('hidden', 'ok');
    ffStatus.classList.add('warn');
    ffStatusText.textContent = '未在系统 PATH 中找到 ffmpeg';
    ffPath.textContent = '';
    ffNote.classList.add('hidden');
    ffDesc.textContent = '精简版不预置 ffmpeg。你可以自动下载，或手动指定一个已有的 ffmpeg 可执行文件。';
    ffDoneBtn.classList.add('hidden');
    ffDownloadBtn.textContent = '下载 FFmpeg（仅一次）';
    ffDownloadBtn.classList.remove('btn-secondary'); ffDownloadBtn.classList.add('btn-primary');
    ffPickBtn.textContent = '手动选择 ffmpeg…';
  }
}

// Reset to the actions view, refresh the status, then show. Used by both the
// auto prompt (ffmpeg missing) and the ⋯ → 设置 ffmpeg… menu item.
async function presentFfmpegModal() {
  if (ffDownloading || ffModal.open) return;
  ffError.classList.add('hidden');
  ffActions.classList.remove('hidden');
  ffProgressWrap.classList.add('hidden');
  await renderFfmpegModal();
  ffModal.classList.remove('hidden');
  if (!ffModal.open) ffModal.showModal();
}

// The ffmpeg modal closes on backdrop click or 完成, but never mid-download.
if (ffModal) ffModal.addEventListener('click', (e) => {
  if (e.target === ffModal && !ffDownloading) hideFfmpegModal();
});
if (ffDoneBtn) ffDoneBtn.addEventListener('click', hideFfmpegModal);
ffModal.addEventListener('cancel', event => {
  event.preventDefault();
  if (!ffDownloading) hideFfmpegModal();
});

function onFfmpegReady(changed = false) {
  ffmpegReady = true;
  ffmpegMissing = false;
  hideFfmpegModal();
  loadHwEncoders(changed);
  if (changed && batch.jobs) {
    for (const job of batch.jobs) { job.trial = null; job.trialError = ''; job.frameIndex = 0; }
    batch.loadEncoders();
  }
  // "设置 ffmpeg…" is only meaningful where ffmpeg isn't bundled (Tauri).
  if (window.api.downloadFfmpeg) { const m = document.getElementById('adv-ffmpeg'); if (m) m.classList.remove('hidden'); }
  if (pendingLoadPath) { const p = pendingLoadPath; pendingLoadPath = null; loadVideo(p); }
}

// Decide on startup whether ffmpeg is available. Electron always returns true;
// Tauri returns false when ffmpeg isn't found → we show the setup modal.
(function initFfmpeg() {
  if (!window.api.ffmpegStatus) { onFfmpegReady(); return; } // no gate → ready
  window.api.ffmpegStatus().then((ok) => {
    if (ok) onFfmpegReady();
    else { ffmpegMissing = true; presentFfmpegModal(); }
  }).catch(() => { ffmpegMissing = true; presentFfmpegModal(); });
})();

if (ffDownloadBtn) ffDownloadBtn.addEventListener('click', async () => {
  ffError.classList.add('hidden');
  ffBar.classList.remove('indeterminate');
  ffActions.classList.add('hidden');
  ffProgressWrap.classList.remove('hidden');
  ffBar.style.width = '0%';
  ffPct.textContent = '0%';
  ffDownloading = true;
  const off = window.api.onFfmpegProgress ? window.api.onFfmpegProgress((pct) => {
    if (pct < 0) { ffBar.classList.add('indeterminate'); ffBar.style.width = '100%'; ffPct.textContent = '下载中…'; }
    else { ffBar.classList.remove('indeterminate'); ffBar.style.width = pct.toFixed(0) + '%'; ffPct.textContent = pct.toFixed(0) + '%'; }
  }) : null;
  try {
    await window.api.downloadFfmpeg();
    if (off) off();
    ffDownloading = false;
    onFfmpegReady(true);
  } catch (err) {
    if (off) off();
    ffDownloading = false;
    ffProgressWrap.classList.add('hidden');
    ffActions.classList.remove('hidden');
    showFfmpegError('下载失败：' + (err && err.message ? err.message : err));
  }
});

if (ffPickBtn) ffPickBtn.addEventListener('click', async () => {
  ffError.classList.add('hidden');
  try {
    const ok = await window.api.pickAndSetFfmpeg();
    if (ok) onFfmpegReady(true);
  } catch (err) {
    showFfmpegError(err && err.message ? err.message : String(err));
  }
});

// ---------- export ----------

// Release the OS file handles the preview + hidden capture decoder hold on the
// current file, so it can be safely overwritten. Windows refuses to replace an
// open file (EPERM); this also stops the preview from showing stale content
// after the file changes. Resolves once both elements have emptied.
function releaseVideoFiles() {
  const empty = (el) => new Promise((resolve) => {
    if (!el || (!el.getAttribute('src') && !el.currentSrc)) return resolve();
    const done = () => { el.removeEventListener('emptied', done); resolve(); };
    el.addEventListener('emptied', done);
    try { el.pause(); } catch (_) {}
    el.removeAttribute('src');
    el.load();
    setTimeout(done, 300); // fallback if 'emptied' never fires
  });
  return Promise.all([empty(video), empty(capVideo)]);
}

// Re-point the preview at the current file and restore the playhead — used after
// a failed/cancelled replace, where the original is left untouched.
function reattachVideo(seekTo) {
  if (!filePath) return;
  video.src = toMediaSrc(filePath);
  video.load();
  setCaptureSource(filePath);
  const onMeta = () => {
    video.removeEventListener('loadedmetadata', onMeta);
    try { video.currentTime = Math.max(0, Math.min(seekTo || 0, (video.duration || duration) - 0.05)); } catch (_) {}
  };
  video.addEventListener('loadedmetadata', onMeta);
}

function exportErrorMessage(err) {
  const m = (err && err.message) ? err.message : String(err);
  if (/ENOSPC|no space|not enough space|disk full/i.test(m)) {
    return '磁盘空间不足，无法写入导出文件。请清理磁盘，或用「另存为」保存到有空间的磁盘。';
  }
  if (/EPERM|EBUSY|being used|access is denied|permission denied/i.test(m)) {
    return '无法覆盖原文件：文件可能被其他程序占用，请关闭后重试。';
  }
  return '导出失败：' + m;
}

// Single entry point for every export kind. opts.filePath/start/end are filled
// from current state; needChoice asks replace-vs-saveAs first.
async function performExport(opts, { needChoice = false, msg = '正在导出…', errorHint = '' } = {}) {
  // Most exports act on the currently open file. Multi-cut also stays bound to
  // that one source; its many retained ranges are carried in opts.segments.
  if (!opts.filePath) {
    if (!filePath) return;
    opts.filePath = filePath;
  }
  if (opts.start == null) opts.start = startT;
  if (opts.end == null) opts.end = endT;

  let target = 'saveAs';
  if (needChoice) {
    const choice = await window.api.saveChoice();
    if (choice === 'cancel') return;
    target = choice;
  }
  opts.target = target;
  // Preserve the source file's dates on video outputs (opt-in); not for
  // frame/audio/gif, which are a different medium.
  opts.preserveTimes = settings.preserveTimes &&
    ['lossless', 'precise', 'reencode', 'stripAudio', 'concat'].includes(opts.kind);

  overlayMsg.textContent = msg;
  progressBar.style.width = '0%';
  progressPct.textContent = '0%';
  overlay.classList.remove('hidden');
  const off = window.api.onProgress((pct) => {
    progressBar.style.width = pct.toFixed(0) + '%';
    progressPct.textContent = pct.toFixed(0) + '%';
  });

  // Replacing the original: free the file first (else Windows blocks the
  // overwrite), then reload the trimmed result afterwards.
  const isReplace = target === 'replace';
  const resumeAt = video.currentTime;
  if (isReplace) await releaseVideoFiles();

  try {
    const res = await window.api.exportClip(opts);
    off();
    if (res && res.canceled) { overlay.classList.add('hidden'); if (isReplace) reattachVideo(resumeAt); return; }
    // Reload from outPath, not the old filePath — a container change writes a new
    // extension and removes the original, so filePath may no longer exist.
    // Don't auto-play a just-exported result.
    if (isReplace) {
      if (opts.kind === 'concat') resetCuts();
      await loadVideo((res && res.outPath) || filePath, false);
    }
    overlay.classList.add('hidden');
    toast('已保存：' + (res.outPath || ''));
  } catch (err) {
    off();
    overlay.classList.add('hidden');
    if (isReplace) reattachVideo(resumeAt); // original is intact on failure — restore the preview
    toast(exportErrorMessage(err) + (errorHint ? '\n' + errorHint : ''), true);
  }
}

// Primary 完成 button: lossless, or quick frame-accurate via the 精确模式 checkbox.
$('done-btn').addEventListener('click', () => {
  performExport(
    { kind: preciseCheck.checked ? 'precise' : 'lossless' },
    { needChoice: true, msg: preciseCheck.checked ? '正在精确导出（重新编码）…' : '正在无损导出…' }
  );
});

// ---------- advanced menu ----------
const advBtn = $('adv-btn');
const advMenu = $('adv-menu');
const closeAdvMenu = () => advMenu.classList.add('hidden');

advBtn.addEventListener('click', (e) => { e.stopPropagation(); advMenu.classList.toggle('hidden'); });
document.addEventListener('click', (e) => {
  if (!advMenu.classList.contains('hidden') && !advMenu.contains(e.target) && e.target !== advBtn) closeAdvMenu();
});

advMenu.addEventListener('click', (e) => {
  const item = e.target.closest('.adv-item');
  if (!item) return;
  closeAdvMenu();
  switch (item.dataset.act) {
    case 'reencode': openModal('reencode-modal'); break;
    case 'audio': openModal('audio-modal'); break;
    case 'gif': openModal('gif-modal'); break;
    case 'stripAudio': performExport({ kind: 'stripAudio' }, { needChoice: true, msg: '正在移除音频…' }); break;
    case 'frame': performExport({ kind: 'frame', frameTime: video.currentTime, frameFormat: 'png' }, { msg: '正在导出当前帧…' }); break;
    case 'settings': openSettingsModal(); break;
    case 'ffmpeg': presentFfmpegModal(); break;
  }
});

// ---------- advanced settings modal ----------
function openSettingsModal() {
  const el = $('set-fileinfo');
  if (currentInfo && filePath) {
    const i = currentInfo;
    const res = (i.width && i.height) ? `${i.width}×${i.height}` : '';
    const fps = i.fps ? `${Math.round(i.fps * 100) / 100} fps` : '';
    const vLine = [i.vcodec || '—', res, fps].filter(Boolean).join(' · ');
    el.innerHTML =
      '<div class="set-fi-name"></div>' +
      '<div class="set-fi-row"><span class="k">视频</span><span class="v"></span></div>' +
      '<div class="set-fi-row"><span class="k">音频</span><span class="v"></span></div>' +
      '<div class="set-fi-row"><span class="k">时长</span><span class="v"></span></div>' +
      '<div class="set-fi-row"><span class="k">封装</span><span class="v"></span></div>';
    el.querySelector('.set-fi-name').textContent = i.name || '';
    const v = el.querySelectorAll('.set-fi-row .v');
    v[0].textContent = vLine;
    v[1].textContent = i.acodec || '无';
    v[2].textContent = formatTime(i.durationSec || duration);
    v[3].textContent = (i.ext || '').toUpperCase();
  } else {
    el.innerHTML = '<div class="set-fi-empty">未打开视频</div>';
  }
  $('set-preserve-times').checked = settings.preserveTimes;
  $('set-autoplay').checked = settings.autoplay;
  openModal('settings-modal');
}
$('set-preserve-times').addEventListener('change', (e) => saveSetting('preserveTimes', e.target.checked));
$('set-autoplay').addEventListener('change', (e) => saveSetting('autoplay', e.target.checked));

// ---------- modals ----------
function openModal(id) { document.getElementById(id).classList.remove('hidden'); }
function closeModal(el) { el.classList.add('hidden'); }
document.querySelectorAll('.modal').forEach((m) => {
  if (m.id === 'ffmpeg-modal') return; // handled separately (no dismiss mid-download)
  m.addEventListener('click', (e) => {
    if (e.target === m || e.target.hasAttribute('data-close')) closeModal(m);
  });
});

// --- Re-encode modal ---
const reVcodec = $('re-vcodec');
const reCrf = $('re-crf');
const reCrfVal = $('re-crf-val');
const reCrfLabel = $('re-crf-label');
const reCrfWrap = $('re-crf-wrap');
const reBitrateLabel = $('re-bitrate-label');
const reBitrate = $('re-bitrate');
const reRes = $('re-res');
const reFps = $('re-fps');
const reAudio = $('re-audio');
const reContainer = $('re-container');

reCrf.addEventListener('input', () => { reCrfVal.textContent = reCrf.value; });

const HW_SUFFIXES = ['_videotoolbox', '_nvenc', '_qsv', '_amf'];
const isHwCodec = (c) => HW_SUFFIXES.some((s) => c.endsWith(s));
let HW_LIST = [];

function syncReencodeUI() {
  const codec = reVcodec.value;
  const isHw = isHwCodec(codec);
  const isCopy = codec === 'copy';
  // Hardware encoders use a target bitrate; software codecs use CRF; copy uses neither.
  reCrfLabel.classList.toggle('hidden', isHw || isCopy);
  reCrfWrap.classList.toggle('hidden', isHw || isCopy);
  reBitrateLabel.classList.toggle('hidden', !isHw);
  reBitrate.classList.toggle('hidden', !isHw);
  reRes.disabled = isCopy; // stream copy can't scale or change fps
  reFps.disabled = isCopy;
}
reVcodec.addEventListener('change', syncReencodeUI);
syncReencodeUI();

// Inject this machine's working hardware encoders (auto-detected per platform)
// into the codec dropdown. Hide the 硬件加速 preset if none are available.
// Called once ffmpeg is ready (detection needs to run ffmpeg).
let hwRequest = 0;
function loadHwEncoders(changed = false) {
  if (hwRequest && !changed) return;
  const request = ++hwRequest;
  window.api.hwEncoders().then((list) => {
    if (request !== hwRequest) return;
    const previous = [reVcodec.value, ccVcodec.value];
    for (const select of [reVcodec, ccVcodec]) select.querySelectorAll('[data-hardware]').forEach(o => o.remove());
    HW_LIST = list || [];
    const vtBtn = document.querySelector('.preset[data-preset="vt"]');
    if (vtBtn) vtBtn.classList.toggle('hidden', !HW_LIST.length);
    const vp9opt = reVcodec.querySelector('option[value="libvpx-vp9"]');
    for (const enc of HW_LIST) {
      const opt = document.createElement('option');
      opt.dataset.hardware = '';
      opt.value = enc.id;
      opt.textContent = enc.label;
      reVcodec.insertBefore(opt, vp9opt);
      ccVcodec.appendChild(opt.cloneNode(true)); // precise multi-cut uses the same encoders
    }
    for (const [index, select] of [reVcodec, ccVcodec].entries()) {
      if (Array.from(select.options).some(o => o.value === previous[index])) select.value = previous[index];
    }
    syncReencodeUI();
  }).catch(() => {});
}

const PRESETS = {
  h264: { vcodec: 'libx264', crf: 20, res: '', fps: '', audio: 'copy', container: 'mp4' },
  h265: { vcodec: 'libx265', crf: 24, res: '', fps: '', audio: 'copy', container: 'mp4' },
  vt:   { bitrate: '8M', res: '', fps: '', audio: 'copy', container: 'mp4' }, // vcodec chosen from HW_LIST
  web:  { vcodec: 'libvpx-vp9', crf: 31, res: '1080', fps: '', audio: 'aac', container: 'webm' }
};
document.querySelectorAll('.preset').forEach((b) => {
  b.addEventListener('click', () => {
    const p = { ...PRESETS[b.dataset.preset] };
    if (b.dataset.preset === 'vt') {
      // Prefer a hardware H.265 encoder, else any available hardware encoder.
      const hw = HW_LIST.find((c) => c.codec === 'hevc') || HW_LIST[0];
      if (!hw) return;
      p.vcodec = hw.id;
    }
    document.querySelectorAll('.preset').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    if (p.vcodec) reVcodec.value = p.vcodec;
    if (p.crf != null) { reCrf.value = p.crf; reCrfVal.textContent = p.crf; }
    if (p.bitrate) reBitrate.value = p.bitrate;
    reRes.value = p.res; reFps.value = p.fps; reAudio.value = p.audio; reContainer.value = p.container;
    syncReencodeUI();
  });
});

$('re-export').addEventListener('click', () => {
  closeModal($('reencode-modal'));
  performExport({
    kind: 'reencode',
    container: reContainer.value,
    video: {
      codec: reVcodec.value,
      crf: Number(reCrf.value),
      bitrate: reBitrate.value,
      scaleH: reRes.value ? Number(reRes.value) : null,
      fps: reFps.value ? Number(reFps.value) : null
    },
    audio: {
      mode: reAudio.value === 'copy' ? 'copy' : reAudio.value === 'remove' ? 'remove' : 'encode',
      bitrate: '192k'
    }
  }, { needChoice: true, msg: '正在重编码导出…' });
});

// --- Audio modal ---
const auFormat = $('au-format');
const auBitrate = $('au-bitrate');
const auBitrateLabel = $('au-bitrate-label');
function syncAudioUI() {
  const lossless = auFormat.value === 'wav' || auFormat.value === 'flac';
  auBitrate.classList.toggle('hidden', lossless);
  auBitrateLabel.classList.toggle('hidden', lossless);
}
auFormat.addEventListener('change', syncAudioUI);
syncAudioUI();
$('au-export').addEventListener('click', () => {
  closeModal($('audio-modal'));
  performExport({ kind: 'audio', audioFormat: auFormat.value, audioBitrate: auBitrate.value }, { msg: '正在导出音频…' });
});

// --- GIF modal ---
$('gif-export').addEventListener('click', () => {
  closeModal($('gif-modal'));
  performExport({
    kind: 'gif',
    gifFps: Number($('gif-fps').value),
    gifWidth: $('gif-width').value ? Number($('gif-width').value) : null
  }, { msg: '正在生成 GIF…' });
});

// ---------- 多段裁剪（implemented with concat internally） ----------
// The sidebar stores ranges to REMOVE from the current video. Before export we
// invert them into chronological ranges to KEEP, which the shared concat engine
// joins. Keeping the UI source-bound makes naming, replacement and timestamps
// unambiguous.
const clipsBtn = $('clips-btn');
const clipPanel = $('clip-panel');
const cpList = $('cp-list');
const cpEmpty = $('cp-empty');
const cpCount = $('cp-count');
const cpTotal = $('cp-total');
const cpAddBtn = $('cp-add');
const cpExportBtn = $('cp-export');
const clipAddBtn = $('clip-add');

let cuts = [];       // chronological, non-overlapping ranges: {id, start, end, thumb}
let cutSeq = 0;
let editingCutId = null;

const cutDur = (c) => Math.max(0, c.end - c.start);
const cutsTotal = () => cuts.reduce((n, c) => n + cutDur(c), 0);
const multiCutMode = () => !clipPanel.classList.contains('hidden');

function setMultiCutMode(on) {
  clipPanel.classList.toggle('hidden', !on);
  clipsBtn.classList.toggle('on', on);
  clipAddBtn.classList.toggle('hidden', !on);
  renderCuts();
  // The timeline just changed width — re-lay the selection over it.
  renderSelection();
  updatePlayhead();
}
clipsBtn.addEventListener('click', () => setMultiCutMode(!multiCutMode()));

function syncCutEditState() {
  const editing = editingCutId != null && cuts.some((c) => c.id === editingCutId);
  cpAddBtn.textContent = editing ? '更新剪除区间' : '＋ 剪除当前选区';
  clipAddBtn.textContent = editing ? '更新剪除' : '＋ 剪除';
}

function resetCuts() {
  cuts = [];
  editingCutId = null;
  renderCuts();
}

// Sort and merge overlaps/touching boundaries. Output order is always the
// original timeline order, so a draggable ordering would have no valid meaning.
function normalizeCuts(ranges) {
  const sorted = ranges
    .map((c) => ({ ...c, start: Math.max(0, c.start), end: Math.min(duration, c.end) }))
    .filter((c) => c.end - c.start >= MIN_GAP)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const out = [];
  for (const c of sorted) {
    const last = out[out.length - 1];
    if (!last || c.start > last.end + 0.001) {
      out.push(c);
    } else {
      last.end = Math.max(last.end, c.end);
      if (!last.thumb && c.thumb) last.thumb = c.thumb;
    }
  }
  return out;
}

// Convert removed ranges into the complement that ffmpeg should retain.
function keptSegments(ranges = cuts) {
  const out = [];
  let cursor = 0;
  for (const c of normalizeCuts(ranges)) {
    if (c.start - cursor >= MIN_GAP) out.push({ start: cursor, end: c.start });
    cursor = Math.max(cursor, c.end);
  }
  if (duration - cursor >= MIN_GAP) out.push({ start: cursor, end: duration });
  return out;
}

const keptTotal = (segments = keptSegments()) =>
  segments.reduce((n, s) => n + Math.max(0, s.end - s.start), 0);

// Grab a still for the list row straight from the hidden capture decoder — no
// ffmpeg round-trip. Returns null when the codec can't be decoded for preview.
async function grabClipThumb(t) {
  if (!framesCapable || !capVideo) return null;
  const ok = await seekCapture(t);
  if (!ok) return null;
  const vw = capVideo.videoWidth, vh = capVideo.videoHeight;
  if (!vw || !vh) return null;
  const c = document.createElement('canvas');
  c.width = 124; c.height = 72;                       // 2× the CSS box (retina)
  const scale = Math.max(c.width / vw, c.height / vh); // cover
  const dw = vw * scale, dh = vh * scale;
  try {
    c.getContext('2d').drawImage(capVideo, (c.width - dw) / 2, (c.height - dh) / 2, dw, dh);
    return c.toDataURL('image/jpeg', 0.72);
  } catch (_) { return null; }
}

async function addCurrentCut() {
  if (!filePath) return;
  if (endT - startT < MIN_GAP) { toast('选区太短，无法剪除。', true); return; }

  const id = editingCutId != null ? editingCutId : ++cutSeq;
  const previous = cuts.filter((c) => c.id !== editingCutId);
  const next = normalizeCuts([...previous, { id, start: startT, end: endT, thumb: null }]);
  if (!keptSegments(next).length) {
    toast('不能剪除整个视频，请至少保留一小段内容。', true);
    return;
  }

  cuts = next;
  editingCutId = null;
  if (!multiCutMode()) setMultiCutMode(true); else renderCuts();
  toast('已标记剪除区间（共 ' + cuts.length + ' 段）');

  // Add a representative frame after the state is visible. If the new range
  // merged with an existing one, update that merged row.
  const merged = cuts.find((c) => c.start <= startT + 0.001 && c.end >= endT - 0.001);
  if (!merged) return;
  const rangeStart = merged.start, rangeEnd = merged.end;
  const thumb = await grabClipThumb(rangeStart);
  const current = cuts.find((c) => c.id === merged.id && c.start === rangeStart && c.end === rangeEnd);
  if (!current) return;
  current.thumb = thumb;
  const el = cpList.querySelector('.cp-item[data-id="' + current.id + '"] .cp-thumb');
  if (el) paintThumb(el, current);
}
cpAddBtn.addEventListener('click', addCurrentCut);
clipAddBtn.addEventListener('click', addCurrentCut);

function paintThumb(el, c) {
  if (c.thumb) {
    el.textContent = '';
    el.style.backgroundImage = 'url("' + c.thumb + '")';
    el.style.backgroundSize = 'cover';
    el.style.backgroundPosition = 'center';
  } else {
    el.textContent = '🎞';
  }
}

function renderCuts() {
  cpCount.textContent = String(cuts.length);
  cpTotal.textContent = formatTime(cutsTotal());
  cpEmpty.classList.toggle('hidden', cuts.length > 0);
  cpExportBtn.disabled = cuts.length === 0 || keptSegments().length === 0;
  cpAddBtn.disabled = !filePath;
  cpList.innerHTML = '';
  cuts.forEach((c, i) => cpList.appendChild(buildCutRow(c, i)));
  syncCutEditState();
}

function buildCutRow(c, i) {
  const el = document.createElement('div');
  el.className = 'cp-item' + (c.id === editingCutId ? ' current' : '');
  el.dataset.id = String(c.id);
  el.title = '点击跳到这个剪除区间并修改';
  el.innerHTML =
    '<div class="cp-idx"></div>' +
    '<div class="cp-thumb"></div>' +
    '<div class="cp-info"><div class="cp-name"></div><div class="cp-time"></div></div>' +
    '<button class="cp-del" title="移除">✕</button>';
  el.querySelector('.cp-idx').textContent = String(i + 1);
  el.querySelector('.cp-name').textContent = '剪除区间 ' + String(i + 1);
  el.querySelector('.cp-time').textContent =
    formatTime(c.start) + ' → ' + formatTime(c.end) + ' · ' + cutDur(c).toFixed(2) + 's';
  paintThumb(el.querySelector('.cp-thumb'), c);
  el.querySelector('.cp-del').addEventListener('click', (e) => {
    e.stopPropagation();
    cuts = cuts.filter((x) => x !== c);
    if (editingCutId === c.id) editingCutId = null;
    renderCuts();
  });
  el.addEventListener('click', () => openCut(c));
  return el;
}

// Clicking a row selects it on the timeline; the add button becomes Update.
function openCut(c) {
  editingCutId = c.id;
  startT = Math.max(0, Math.min(c.start, duration));
  endT = Math.min(duration, Math.max(c.end, startT + MIN_GAP));
  video.currentTime = startT;
  renderSelection();
  updateInputs();
  renderCuts();
}

// --- concat export modal ---
const ccVcodec = $('cc-vcodec');
const ccCrf = $('cc-crf');
const ccCrfVal = $('cc-crf-val');
const ccCrfLabel = $('cc-crf-label');
const ccCrfWrap = $('cc-crf-wrap');
const ccBitrateLabel = $('cc-bitrate-label');
const ccBitrate = $('cc-bitrate');
const ccRes = $('cc-res');
const ccFps = $('cc-fps');
const ccAudio = $('cc-audio');
const ccContainer = $('cc-container');

ccCrf.addEventListener('input', () => { ccCrfVal.textContent = ccCrf.value; });
function syncConcatUI() {
  const isHw = isHwCodec(ccVcodec.value);
  ccCrfLabel.classList.toggle('hidden', isHw);
  ccCrfWrap.classList.toggle('hidden', isHw);
  ccBitrateLabel.classList.toggle('hidden', !isHw);
  ccBitrate.classList.toggle('hidden', !isHw);
}
ccVcodec.addEventListener('change', syncConcatUI);
syncConcatUI();

// --- lossless vs. frame-accurate ---
const ccModeCopy = $('cc-mode-copy');
const ccModeEncode = $('cc-mode-encode');
const ccEncodeOpts = $('cc-encode-opts');

const ccMode = () => (ccModeCopy.checked ? 'copy' : 'encode');

function syncConcatMode() {
  const copy = ccMode() === 'copy';
  ccEncodeOpts.classList.toggle('hidden', copy);
  $('cc-note').textContent = copy
    ? '无损导出直接复制原始流，画质零损失、速度极快。每个切口会吸附到附近的关键帧，因此可能残留少量原本标记为剪除的画面。'
    : '精确导出会重新编码视频，以帧精度剪掉所选区间；速度较慢且可能有轻微画质损失。';
  renderConcatSummary();
}
ccModeCopy.addEventListener('change', syncConcatMode);
ccModeEncode.addEventListener('change', syncConcatMode);

// Re-encoded output defaults to the source geometry and exact reported fps.
function concatGeometry() {
  const even = window.QTExportArgs.even;
  const src = currentInfo || {};
  const ar = (src.width && src.height) ? src.width / src.height : 16 / 9;
  const pick = ccRes.value ? Number(ccRes.value) : 0;
  const height = pick || src.height || 1080;
  const width = pick ? Math.round(height * ar) : (src.width || 1920);
  const fps = ccFps.value ? Number(ccFps.value)
    : Math.min(120, Math.max(1, src.fps || 30));
  return { width: even(width), height: even(height), fps };
}

function renderConcatSummary() {
  const src = currentInfo || {};
  const kept = keptSegments();
  const copy = ccMode() === 'copy';
  const g = concatGeometry();
  $('cc-summary').innerHTML =
    '剪除 <b></b> 个区间（<b></b>），保留 <b></b> 段（<b></b>）<br>输出：<b></b>';
  const b = $('cc-summary').querySelectorAll('b');
  b[0].textContent = String(cuts.length);
  b[1].textContent = formatTime(cutsTotal());
  b[2].textContent = String(kept.length);
  b[3].textContent = formatTime(keptTotal(kept));
  b[4].textContent = copy
    ? (src.width && src.height ? src.width + '×' + src.height : '原始') + ' · 保持原编码'
    : g.width + '×' + g.height + ' · ' + g.fps + ' fps';
}
ccRes.addEventListener('change', renderConcatSummary);
ccFps.addEventListener('change', renderConcatSummary);

cpExportBtn.addEventListener('click', () => {
  if (!cuts.length) { toast('还没有标记要剪除的区间。', true); return; }
  if (!keptSegments().length) { toast('不能剪除整个视频。', true); return; }
  ccModeCopy.checked = true;
  ccContainer.value = '';
  syncConcatMode();
  openModal('concat-modal');
});

$('cc-export').addEventListener('click', () => {
  const kept = keptSegments();
  if (!cuts.length || !kept.length || !filePath) return;
  closeModal($('concat-modal'));
  const copy = ccMode() === 'copy';
  const g = concatGeometry();
  const i = currentInfo || {};
  const srcContainer = (i.ext || 'mp4').toLowerCase();
  const encodeContainer = /^(mp4|mov|m4v|mkv|ts)$/.test(srcContainer) ? srcContainer : 'mp4';
  performExport({
    kind: 'concat',
    mode: copy ? 'copy' : 'encode',
    filePath,
    start: 0, end: keptTotal(kept),   // drives the progress percentage
    container: ccContainer.value || (copy ? srcContainer : encodeContainer),
    segments: kept.map((s) => ({
      filePath, start: s.start, end: s.end, hasAudio: !!i.acodec
    })),
    video: {
      codec: ccVcodec.value,
      crf: Number(ccCrf.value),
      bitrate: ccBitrate.value,
      width: g.width, height: g.height, fps: g.fps
    },
    audio: { mode: ccAudio.value === 'remove' ? 'remove' : 'encode', bitrate: '192k' }
  }, {
    needChoice: true,
    msg: copy ? '正在无损导出多段裁剪…' : '正在精确导出多段裁剪…',
    errorHint: copy ? '如果切口不够准确，请改用「精确导出」。' : ''
  });
});

renderCuts();
