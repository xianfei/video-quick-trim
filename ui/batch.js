// Shared batch workbench for Electron and Tauri.
(() => {
  const codecs = {
    libsvtav1: { speeds: ['0','1','2','3','4','5','6','7','8'], speed: '4', crf: 32, max: 63 },
    'libaom-av1': { speeds: ['0','1','2','3','4','5','6'], speed: '4', crf: 32, max: 63 },
    libx265: { speeds: ['veryslow','slow','medium','fast','veryfast'], speed: 'medium', crf: 28, max: 51 },
    libx264: { speeds: ['veryslow','slow','medium','fast','veryfast'], speed: 'medium', crf: 23, max: 51 }
  };
  function time(seconds) {
    if (!Number.isFinite(seconds)) return '—';
    const value = Math.floor(Math.round(seconds * 1000) / 1000);
    const minutes = Math.floor(value / 60);
    const pad = n => String(n).padStart(2, '0');
    return (minutes >= 60 ? Math.floor(minutes / 60) + ':' + pad(minutes % 60) : minutes) + ':' + pad(value % 60);
  }
  const bytes = (n) => n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : (n >= 1e6 ? (n / 1e6).toFixed(n < 10e6 ? 1 : 0) + ' MB' : Math.max(1,Math.round(n/1000)) + ' kB');
  const videoExt = /\.(mp4|mov|mkv|m4v|avi|webm|m2?ts|flv|wmv|mpg|mpeg|mxf)$/i;

  // Keep cumulative muxed bytes at media timestamps. Long files use wider
  // intervals so each chart stays bounded regardless of encoder speed.
  class BitrateStrip {
    constructor(row) {
      const chart = row.querySelector('.bt-bitrate');
      this.area = chart.querySelector('.bt-area');
      this.line = chart.querySelector('.bt-line');
      this.cursor = chart.querySelector('.bt-cursor');
      this.readout = chart.querySelector('.bt-readout');
      this.chart = chart;
      const gradient = chart.querySelector('linearGradient');
      gradient.id = 'bt-rate-' + (++BitrateStrip.nextId);
      this.area.setAttribute('fill', 'url(#' + gradient.id + ')');
      chart.onpointerenter = chart.onpointermove = e => {
        this.pointerX = e.clientX;
        this.updateCursor();
      };
      chart.onpointerleave = chart.onpointercancel = () => {
        this.pointerX = null;
        this.cursor.hidden = true;
      };
      this.reset();
    }

    reset() {
      this.points = [];
      this.bin = 0;
      this.dirty = true;
      this.vertices = [];
      this.cursor.hidden = true;
    }

    record(seconds, bytes, duration) {
      const t = duration > 0 ? Math.min(duration, seconds) : seconds;
      const last = this.points.at(-1);
      if (!Number.isFinite(t) || !Number.isFinite(bytes) ||
          t <= (last?.t || 0) || bytes <= (last?.bytes || 0)) return;
      const rate = (bytes - (last?.bytes || 0)) * 8e-6 / (t - (last?.t || 0));
      this.bin ||= (duration || 60) / 768;
      if (last && Math.floor(t / this.bin) === Math.floor(last.t / this.bin)) {
        this.points.pop();
      }
      this.points.push({t, bytes});
      if (this.points.length > 1024) {
        // A source without duration can outgrow its initial time scale.
        this.bin = t / 512;
        this.points = this.points.filter((p, i, a) => i === a.length - 1 ||
          Math.floor(p.t / this.bin) !== Math.floor(a[i + 1].t / this.bin));
      }
      this.dirty = true;
      return rate;
    }

    intervalRate(i) {
      const {t, bytes} = this.points[i];
      const prev = this.points[i - 1];
      return (bytes - (prev?.bytes || 0)) * 8e-6 / (t - (prev?.t || 0));
    }

    y(rate) {
      return 29 - 28 * Math.min(1, rate / this.peak);
    }

    updateCursor() {
      const bounds = this.chart.getBoundingClientRect();
      const fraction = (this.pointerX - bounds.left) / bounds.width;
      const t = fraction * this.span;
      const right = this.vertices.findIndex(p => p.t >= t);
      if (right < 0 || fraction < 0 || fraction > 1) {
        this.cursor.hidden = true;
        return;
      }
      // Use the same vertices as the SVG so the dot stays on the drawn line.
      const b = this.vertices[right], a = this.vertices[right - 1] || b;
      const weight = a.t === b.t ? 0 : (t - a.t) / (b.t - a.t);
      const rate = a.rate + (b.rate - a.rate) * weight;
      // Interpolate the plotted heights separately when a peak is clipped.
      const y = this.y(a.rate) + (this.y(b.rate) - this.y(a.rate)) * weight;
      this.cursor.style.left = (fraction * 100) + '%';
      this.cursor.style.top = (y / 30 * 100) + '%';
      this.cursor.classList.toggle('align-left', fraction > 0.5);
      this.readout.textContent = time(t) + ' · ' + (rate < 1 ?
        Math.round(rate * 1000) + ' kbps' : rate.toFixed(2) + ' Mbps');
      this.cursor.hidden = false;
    }

    render(duration, complete, ignoreTail) {
      const span = duration || this.points.at(-1)?.t || 0;
      if (!this.dirty && this.span === span && this.complete === complete && this.ignoreTail === ignoreTail) return;
      this.dirty = false;
      this.span = span;
      this.complete = complete;
      this.ignoreTail = ignoreTail;
      const rates = this.points.map((_, i) => this.intervalRate(i));
      // FFmpeg can flush buffered packets and container metadata in the last
      // progress report. Keep all samples for timing and hover, but let the
      // preceding intervals determine the scale once the end time is known.
      let scaleRates = rates;
      if (ignoreTail && (duration || complete)) {
        const tail = this.points.findIndex(p => p.t > span * 0.99);
        // A short encode may have only a header and a final report.
        if (tail > 0 && this.points[tail - 1].t >= span / 2) scaleRates = rates.slice(0, tail);
      }
      this.peak = Math.max(0.001, ...scaleRates);
      this.chart.setAttribute('aria-label', rates.length ?
        '输出码率曲线，最近区间 ' + rates.at(-1).toFixed(2) + ' Mbps，视频时间 ' + time(span) : '等待输出码率数据');
      this.vertices = [];
      if (rates.length) {
        this.vertices = this.points.map((p, i) => ({
          t: ((this.points[i - 1]?.t || 0) + p.t) / 2, rate: rates[i]
        }));
        this.vertices.unshift({t: 0, rate: rates[0]});
        this.vertices.push({t: complete ? span : this.points.at(-1).t, rate: rates.at(-1)});
      }
      const path = this.vertices.map((p, i) => (i ? ' L' : 'M') +
        (1000 * p.t / span).toFixed(2) + ' ' + this.y(p.rate).toFixed(2)).join('');
      this.area.setAttribute('d', path ? path + ' V30 H0 Z' : '');
      this.line.setAttribute('d', path);
      if (this.pointerX != null) this.updateCursor();
    }
  }
  BitrateStrip.nextId = 0;

  function commandText(args, windows) {
    const quote = arg => {
      if (/^[-a-zA-Z0-9_./:+,=]+$/.test(arg)) return arg;
      const escaped = windows ? arg.replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&") : arg.replace(/'/g, "'\\''");
      return "'" + escaped + "'";
    };
    return ['ffmpeg', ...args.map(quote)].join(' ');
  }

  class BatchWorkbench extends HTMLElement {
    connectedCallback() {
      if (!this.hidden) this.show();
    }

    show() {
      this.hidden = false;
      if (!this.jobs) this.initialize();
      if (this.desktop && !this.busy) this.loadEncoders();
      this.querySelector('h1').focus({ preventScroll: true });
    }

    hide() {
      this.hidden = true;
    }

    initialize() {
      this.jobs = [];
      this.desktop = Boolean(window.api?.batchStep);
      this.message = this.desktop ? '' : '请在 Quick Trim 桌面版中运行转码和试编码。';
      this.innerHTML = `
        <header class="bt-bar" data-tauri-drag-region>
          <strong class="bt-brand" data-tauri-drag-region><i aria-hidden="true"></i>Quick Trim</strong>
          <span class="bt-slash">/</span><span data-tauri-drag-region>批量转码</span>
          <div class="bt-bar-end"><button data-tools hidden aria-haspopup="dialog">FFmpeg 设置…</button><button data-back>返回首页</button></div>
        </header>
        <div class="bt-body">
          <main class="bt-main">
            <div class="bt-title"><h1 tabindex="-1">批量转码</h1><span>按顺序处理队列中的视频</span></div>
            <button class="bt-compare-open" data-compare-open aria-haspopup="dialog" aria-controls="bt-comparison"><strong>画质对比</strong><span>展开 ›</span></button>
            <dialog class="bt-view" id="bt-comparison" aria-labelledby="bt-compare-title">
              <div class="bt-section-head"><h2 id="bt-compare-title">画质对比</h2><button data-compare-close autofocus>收起</button></div>
              <div class="bt-view-controls">
                <label class="bt-source">对比文件<select data-source></select></label>
                <div class="bt-tools"><select data-sample aria-label="对比片段"></select>
                  <button data-zoom aria-label="切换两倍放大" aria-pressed="false">1×</button>
                  <button data-trial>试编码此文件</button></div>
              </div>
              <div class="bt-frame">
                <img data-original alt="原始画面" hidden>
                <div class="bt-encoded" hidden><img data-output alt="实际编码后的同一时间点"></div>
                <span class="bt-tag bt-tag-left" hidden>原始</span><span class="bt-tag bt-tag-right" hidden>编码后</span>
                <i class="bt-divider" hidden><b>‹ ›</b></i>
                <input data-wipe type="range" min="0" max="100" value="52" aria-label="拖动分界线对比画质" hidden>
                <span class="bt-empty-view">添加视频后，试编码以对比实际画面</span>
              </div>
              <div class="bt-caption"><span data-caption role="status"></span></div>
            </dialog>
            <section class="bt-queue">
              <div class="bt-section-head"><h2>任务队列 <small data-count></small></h2>
                <button data-add>＋ 添加视频</button><input data-files type="file" multiple accept="video/*,.mkv,.m4v,.mxf,.ts,.flv,.wmv" hidden></div>
              <div data-list class="bt-list"></div>
            </section>
          </main>
          <aside class="bt-settings">
            <div class="bt-section-head"><h2>编码设置</h2><button data-reset>恢复常用配置</button></div>
            <fieldset data-form>
              <div class="bt-profile"><b data-profile>常用 AV1</b><span>整批应用</span></div>
              <label>视频编码器<select name="codec"><option value="libsvtav1">AV1 · SVT-AV1</option><option value="libaom-av1">AV1 · libaom</option><option value="libx265">HEVC · x265</option><option value="libx264">H.264 · x264</option></select></label>
              <label>质量控制<select name="mode"><option value="crf">恒定质量 · CRF</option><option value="bitrate">目标平均码率</option></select></label>
              <div data-quality class="bt-quality">
                <label for="bt-crf">CRF <output for="bt-crf" data-crf></output></label>
                <input type="range" name="crf" id="bt-crf" min="0" max="63" value="32">
                <div><span>更高画质</span><span>更小体积</span></div>
              </div>
              <label data-rate-field hidden>视频码率（Mbps）<input name="rate" type="number" min="0.1" max="200" step="0.1" value="3.2"></label>
              <div class="bt-pair"><label><span data-speed-label>Preset</span><select name="speed"></select></label>
                <label>分辨率<select name="resize"><option value="source">保持原始</option><option value="2160">2160p</option><option value="1440">1440p</option><option value="1080">1080p</option><option value="720">720p</option><option value="480">480p</option></select></label></div>
              <div class="bt-performance">
                <label>CPU 使用策略<select name="performance"><option value="auto">自动 · 编码器默认</option><option value="light">轻载 · 边转边用</option><option value="custom">自定义并行度</option></select></label>
                <label data-budget-field hidden><span data-budget-label></span><select name="budget"></select></label>
                <p data-cpu-note></p>
              </div>
              <details class="bt-advanced"><summary>高级参数</summary>
                <div class="bt-pair"><label>封装<select name="container"><option>MP4</option><option>MKV</option></select></label>
                <label>位深<select name="depth"><option>10-bit</option><option>8-bit</option></select></label></div>
                <div class="bt-pair"><label>帧率<select name="fps"><option>保持原始</option><option>24 fps</option><option>30 fps</option><option>60 fps</option></select></label>
                <label>GOP（帧）<input name="gop" type="number" min="1" max="9999" value="240"></label></div>
                <div class="bt-pair"><label>音轨<select name="audio"><option>AAC-LC</option><option>移除音频</option></select></label>
                <label>音频码率（kbps）<select name="audioRate"><option>96</option><option selected>128</option><option>192</option><option>256</option></select></label></div>
                <p data-spec></p>
                <label class="bt-check"><input type="checkbox" data-ignore-tail checked>
                  码率图缩放时忽略片尾 1%</label>
                <section class="bt-command" aria-label="FFmpeg 命令预览">
                  <div class="bt-section-head"><h3>FFmpeg 命令预览</h3><button type="button" data-copy>复制</button></div>
                  <label>预览文件<select data-command-file></select></label>
                  <pre tabindex="0" aria-label="FFmpeg 命令"><code data-command></code></pre>
                  <p data-command-note role="status"></p>
                </section>
              </details>
            </fieldset>
            <section class="bt-location" aria-label="输出位置与命名">
              <div class="bt-section-head"><h2>输出位置</h2><button data-folder>选择目录…</button></div>
              <div class="bt-destination"><small data-location-mode></small><div data-location></div>
                <details data-other-dirs hidden><summary></summary><div data-dir-list></div></details>
              </div>
              <button data-origin hidden>恢复源目录</button>
              <label>文件命名规则<select name="nameRule">
                <option value="codec">添加编码器后缀</option><option value="suffix">添加自定义后缀</option><option value="prefix">添加自定义前缀</option>
              </select></label>
              <label data-name-field hidden><span data-name-label></span><input type="text" name="nameText" autocomplete="off" spellcheck="false" aria-describedby="bt-name-error"></label>
              <p id="bt-name-error" data-name-error role="status" hidden></p>
              <div class="bt-name-preview"><small>文件名预览</small><div data-name-preview></div><small>同名文件自动编号</small></div>
              <label class="bt-check"><input type="checkbox" data-preserve-times>
                保留原视频的创建日期和修改日期</label>
            </section>
            <div class="bt-estimate"><span>预计输出大小</span><strong data-size></strong><p data-basis></p><button data-trial-all>试编码估算整批</button>
              <details class="bt-trial"><summary>试编码需要多久？</summary><p>从每个视频的前、中、后各取 5 秒连续画面。按 0.5× 编码速度，15 秒素材约需 30 秒，另计定位和启动开销。15 秒以内的短片只编码一次。</p></details></div>
          </aside>
        </div>
        <div class="bt-message" role="status" data-message hidden></div>
        <footer class="bt-foot">
          <div class="bt-total"><div><span data-status>队列进度</span><b data-percent>0%</b></div><progress aria-label="队列总进度" max="100" value="0"></progress>
            <p class="bt-clockline"><span>预计总用时 <b data-total-time></b></span><span>总剩余 <b data-total-eta></b></span><span>已用 <b data-total-elapsed></b></span></p></div>
          <div class="bt-stat"><span>实时码率</span><b data-live>—</b></div>
          <div class="bt-stat"><span>编码速度</span><b data-velocity>—</b></div>
          <button data-cancel hidden>取消</button><button class="bt-run" data-run>▶ 开始转码</button>
        </footer>`;
      this.el = (s) => this.querySelector(s);
      this.field = (n) => this.el('[name="' + n + '"]');
      const back = this.el('[data-back]');
      back.hidden = !document.getElementById('batch-open');
      back.onclick = () => { this.hide(); this.dispatchEvent(new Event('batch-close')); };
      this.el('[data-tools]').onclick = () => this.dispatchEvent(new Event('batch-ffmpeg-settings'));
      this.el('[data-reset]').onclick = () => this.reset();
      const ignoreTail = this.el('[data-ignore-tail]');
      try { ignoreTail.checked = localStorage.getItem('qt.ignoreBitrateTail') !== '0'; } catch {}
      ignoreTail.onchange = () => {
        try { localStorage.setItem('qt.ignoreBitrateTail', ignoreTail.checked ? '1' : '0'); } catch {}
        this.renderQueue();
      };
      this.el('[data-form]').oninput = (event) => {
        if (!event.target.name) return;
        if (event.target.name === 'codec') this.configureCodec();
        this.custom = true;
        this.clearProgress();
        this.render();
      };
      this.el('[data-command-file]').onchange = event => {
        this.previewJob = this.jobs[event.target.selectedIndex];
        this.render();
      };
      this.el('[data-copy]').onclick = async () => {
        const command = this.el('[data-command]');
        try {
          await navigator.clipboard.writeText(command.textContent);
          this.el('[data-command-note]').textContent = '命令已复制';
        } catch {
          const range = document.createRange();
          range.selectNodeContents(command);
          window.getSelection().removeAllRanges();
          window.getSelection().addRange(range);
          this.el('[data-command-note]').textContent = '命令已选中，可使用系统复制快捷键。';
        }
      };
      this.el('[data-wipe]').oninput = e => this.el('.bt-frame').style.setProperty('--cut', e.target.value + '%');
      const comparison = this.el('.bt-view');
      this.el('[data-compare-open]').onclick = () => comparison.showModal();
      this.el('[data-compare-close]').onclick = () => comparison.close();
      this.el('[data-source]').onchange = e => {
        this.previewJob = this.jobs[e.target.selectedIndex];
        this.render();
      };
      this.el('[data-sample]').onchange = e => {
        this.previewJob.frameIndex = e.target.selectedIndex;
        this.renderComparison();
      };
      this.el('[data-trial]').onclick = () => this.runJobs('sample', [this.previewJob]);
      this.el('[data-trial-all]').onclick = () => this.runJobs('sample', this.jobs);
      this.el('[data-cancel]').onclick = () => this.control('cancel');
      this.el('[data-zoom]').onclick = e => {
        const on = this.el('.bt-frame').classList.toggle('zoom');
        e.currentTarget.textContent = on ? '2×' : '1×';
        e.currentTarget.setAttribute('aria-pressed', on);
      };
      this.el('[data-folder]').onclick = async () => {
        try {
          const dir = await window.api.batchFolder();
          if (dir) this.setFolder(dir);
        } catch (e) { this.notify(String(e)); }
      };
      this.el('[data-origin]').onclick = () => this.setFolder('');
      const preserveTimes = this.el('[data-preserve-times]');
      try { preserveTimes.checked = localStorage.getItem('qt.batchPreserveTimes') === '1'; } catch {}
      preserveTimes.onchange = () => {
        try { localStorage.setItem('qt.batchPreserveTimes', preserveTimes.checked ? '1' : '0'); } catch {}
      };
      this.field('nameRule').oninput = this.field('nameText').oninput = () => this.outputSettingsChanged();
      this.el('[data-add]').onclick = async () => {
        if (!this.desktop) return this.el('[data-files]').click();
        if (this.picking) return;
        this.picking = window.api.batchFiles().catch(error => { this.notify(String(error)); return []; });
        this.el('[data-add]').disabled = true;
        const paths = await this.picking;
        this.picking = null;
        this.el('[data-add]').disabled = false;
        await this.addPaths(paths);
      };
      this.el('[data-files]').onchange = e => {
        this.addFiles(Array.from(e.target.files));
        e.target.value = '';
      };
      if (!window.api) {
        this.ondragover = e => e.preventDefault();
        this.ondrop = e => { e.preventDefault(); this.addFiles(Array.from(e.dataTransfer.files)); };
      }
      this.el('[data-run]').onclick = () => {
        if (this.busy) return this.control(this.paused ? 'resume' : 'pause');
        this.runJobs('encode', this.jobs);
      };
      this.progressReady = this.desktop ? window.api.onBatchProgress(e => this.onProgress(e)).catch(error => {
        this.progressError = String(error);
      }) : Promise.resolve();
      this.reset();
    }

    configureCodec() {
      const id = this.field('codec').value;
      const config = codecs[id];
      this.field('speed').replaceChildren(...config.speeds.map(s => new Option(s, s)));
      this.field('speed').value = config.speed;
      this.field('crf').max = config.max;
      this.field('crf').value = config.crf;
      const svt = id === 'libsvtav1';
      const limit = svt ? 6 : Math.max(1, navigator.hardwareConcurrency || 1);
      const budget = this.field('budget');
      budget.replaceChildren(...Array.from({ length: limit }, (_, i) => new Option(
        svt ? 'LP ' + (i + 1) : (i + 1) + ' 个线程', String(i + 1)
      )));
      budget.value = String(svt ? 2 : Math.max(1, Math.floor(limit / 2)));
      this.el('[data-budget-label]').textContent = svt ? 'SVT 并行参数（LP）' : '目标编码线程数';
      this.el('[data-speed-label]').textContent = id === 'libaom-av1' ? 'CPU-used' : 'Preset';
    }

    reset() {
      for (const control of this.querySelectorAll('fieldset select[name]')) {
        control.selectedIndex = Array.from(control.options).findIndex(o => !o.disabled);
      }
      if (!this.field('codec').value) return;
      this.field('audioRate').value = '128';
      this.field('gop').value = '240';
      this.field('rate').value = '3.2';
      this.configureCodec();
      this.custom = false;
      this.clearProgress();
      this.render();
    }

    notify(message) {
      this.message = message;
      this.el('[data-message]').textContent = message;
      this.el('[data-message]').hidden = !message;
    }

    async loadEncoders() {
      const request = Symbol();
      this.encoderRequest = request;
      this.ready = false;
      this.render();
      try {
        const list = await window.api.batchCodecs();
        if (this.encoderRequest !== request) return;
        const supported = new Set(list.split(/\r?\n/).map(l => l.trim().split(/\s+/)[1]));
        const codec = this.field('codec');
        for (const option of codec.options) option.disabled = !supported.has(option.value);
        if (!this.custom && supported.has('libsvtav1') && codec.value !== 'libsvtav1') {
          codec.value = 'libsvtav1'; this.configureCodec(); this.clearProgress();
        }
        if (!codec.value || codec.selectedOptions[0]?.disabled) {
          codec.selectedIndex = Array.from(codec.options).findIndex(o => !o.disabled);
          if (codec.value) { this.configureCodec(); this.clearProgress(); }
        }
        this.ready = Boolean(codec.value);
        if (!this.ready) this.notify('当前 FFmpeg 缺少支持的视频编码器。');
        else if (!supported.has('libsvtav1')) this.notify('此 FFmpeg 缺少 SVT-AV1，已列出可用编码器。');
      } catch (e) {
        if (this.encoderRequest !== request) return;
        this.notify('读取 FFmpeg 编码器失败：' + e);
      }
      this.render();
    }

    setFolder(dir) {
      if (this.busy || dir === this.outputDir) return;
      this.outputDir = dir;
      this.outputSettingsChanged();
    }

    outputSettingsChanged() {
      for (const job of this.jobs) {
        job.strip?.reset();
        Object.assign(job,{output:null,canceled:false,progress:0,encoded:0,elapsed:0,speed:0,rate:0,error:job.invalid || ''});
      }
      this.render();
    }

    clearProgress() {
      for (const job of this.jobs) {
        job.strip?.reset();
        Object.assign(job,{progress:0,encoded:0,elapsed:0,output:null,trial:null,canceled:false,frameIndex:0,
          speed:0,rate:0,error:job.invalid || '',trialError:''});
      }
      if (this.desktop) this.notify('');
    }

    addFiles(files) {
      // Standalone browser view can preview commands using relative filenames.
      for (const file of files.filter(f => videoExt.test(f.name))) {
        this.jobs.push({name:file.name,size:file.size,progress:0,encoded:0,elapsed:0});
      }
      this.render();
    }

    async addPaths(paths) {
      const key = p => window.api.platform === 'win32' ? p.toLowerCase() : p;
      const seen = new Set(this.jobs.map(j => key(j.path)));
      let metadata = Promise.resolve();
      for (const path of paths) {
        if (!videoExt.test(path) || seen.has(key(path))) continue;
        seen.add(key(path));
        const job = {path,name:path.split(/[\\/]/).pop(),progress:0,encoded:0,elapsed:0,probing:true};
        this.jobs.push(job);
        job.metadataReady = metadata = metadata.then(() => this.readMetadata(job));
      }
      this.render();
      await metadata;
    }

    async readMetadata(job) {
      if (!this.jobs.includes(job)) return;
      try {
        const info = await window.api.probe(job.path);
        if (!(info.width > 0 && info.height > 0)) throw new Error('未找到视频轨道');
        Object.assign(job,{duration:info.durationSec || undefined,width:info.width,height:info.height,
          size:info.size,hasAudio:Boolean(info.acodec)});
      } catch (e) { job.error = job.invalid = String(e); }
      job.probing = false;
      this.render();
    }

    async runJobs(mode, jobs) {
      if (this.busy || !this.ready || !this.valid() || !jobs.length) return;
      this.busy = mode;
      this.stopping = false;
      this.hold = false;
      this.paused = false;
      this.notify('');
      const failures = [];
      const canceled = new Promise(resolve => { this.signalCancel = resolve; });
      let completed = 0;
      this.render();
      try {
        await this.progressReady;
        if (this.progressError) throw new Error(this.progressError);
        const visited = new Set();
        while (!this.stopping) {
          const job = jobs.find(item => !visited.has(item) && this.jobs.includes(item));
          // A picker opened before the last file finished still belongs to this batch.
          if (!job && jobs === this.jobs && this.picking) {
            this.renderQueue();
            await Promise.race([this.picking, canceled]);
            continue;
          }
          if (!job) break;
          visited.add(job);
          if (job.probing) {
            this.renderQueue();
            const removed = new Promise(resolve => { job.wakeOnRemoval = resolve; });
            await Promise.race([job.metadataReady, canceled, removed]);
            delete job.wakeOnRemoval;
          }
          if (!this.jobs.includes(job)) continue;
          if (job.invalid || (mode === 'sample' ? !job.duration : job.output)) continue;
          if (this.hold && !this.stopping) {
            this.paused = true;
            await new Promise(resolve => {
              this.releaseHold = job.wakeOnRemoval = resolve;
              this.renderQueue();
            });
            delete job.wakeOnRemoval;
            this.releaseHold = null;
            this.paused = false;
          }
          if (this.stopping) break;
          if (!this.jobs.includes(job)) continue;
          this.active = job;
          const trial = mode === 'sample';
          job.trialError = '';
          if (!trial) {
            Object.assign(job,{error:'',canceled:false,encoded:0,progress:0,elapsed:0,rate:0,speed:0});
            job.strip.reset();
          }
          this.clockStart = performance.now();
          this.clockBase = 0;
          this.operation = new window.QTBatchOperation(window.api,this.optionsFor(job),trial);
          this.timer = setInterval(() => { this.updateClock(); this.renderQueue(); }, 400);
          this.render();
          try {
            const result = await this.operation.run((index,count) => {
              this.sampleStatus = '试编码 ' + index + '/' + count;
              this.renderComparison();
              this.renderQueue();
            });
            if (trial) {
              job.trial = result;
              job.frameIndex = 0;
              // Keep estimates for all files, and at most three decoded frame sets.
              if (this.jobs.filter(j => j.trial?.frames.length).length > 3) {
                const old = this.jobs.find(j => j !== job && j !== this.previewJob && j.trial?.frames.length);
                if (old) old.trial.frames = [];
              }
            } else {
              this.updateClock();
              job.strip.record(job.duration || job.encoded, result.bytes, job.duration);
              Object.assign(job,{output:result.output,bytes:result.bytes,progress:1,encoded:job.duration || job.encoded});
              if (job.elapsed && job.encoded) job.speed = job.encoded / job.elapsed;
            }
            completed++;
          } catch (e) {
            if (!this.stopping) {
              const message = String(e.message || e).trim().slice(-1600);
              if (trial) job.trialError = message;
              else job.error = message;
              failures.push(job.name);
            }
          } finally {
            this.updateClock();
            clearInterval(this.timer);
            this.timer = this.operation = this.active = null;
            this.sampleStatus = '';
            this.paused = false;
            if (this.stopping && !job.output && !trial) job.canceled = true;
          }
        }
        const verb = mode === 'sample' ? '试编码' : '转码';
        this.notify((this.stopping ? '已取消。' : '') + verb + '完成 ' + completed + ' 个文件' +
          (failures.length ? '，失败 ' + failures.length + ' 个，详见任务队列。' : '。'));
      } catch (error) { this.notify(String(error)); }
      finally {
        this.busy = null;
        this.signalCancel = null;
        this.stopping = false;
        this.render();
      }
    }

    updateClock() {
      if (this.active && this.busy === 'encode' && !this.paused) {
        this.active.elapsed = this.clockBase + (performance.now() - this.clockStart) / 1000;
      }
    }

    onProgress({id,stats}) {
      if (this.operation?.id !== id || this.busy !== 'encode' || this.paused) return;
      const job = this.active;
      const media = Number(stats.out_time_us)/1e6;
      if (!Number.isFinite(media) || media < 0) return;
      job.encoded = Math.max(job.encoded, media);
      if (job.duration) job.progress = Math.min(0.999,job.encoded/job.duration);
      this.updateClock();
      if (job.elapsed > 0 && job.encoded > 0) job.speed = job.encoded / job.elapsed;
      const bytes = Number(stats.total_size);
      const sampleEnd = stats.progress === 'end' && job.duration ? job.duration : media;
      job.rate = job.strip.record(sampleEnd, bytes, job.duration) ?? job.rate;
      this.renderQueue();
    }

    async control(action) {
      if (this.controlling) return;
      if (action === 'cancel') {
        this.stopping = true;
        this.signalCancel?.();
      }
      if (this.releaseHold) {
        this.stopping = action === 'cancel';
        this.hold = false;
        this.releaseHold();
        return;
      }
      const op = this.operation;
      if (!op) return;
      this.hold = action === 'pause';
      this.controlling = true;
      this.renderQueue();
      try {
        await op.control(action);
        if (this.operation !== op) return;
        if (action === 'pause') {
          this.updateClock();
          this.clockBase = this.active.elapsed;
          this.paused = true;
        } else if (action === 'resume') {
          this.clockStart = performance.now();
          this.paused = false;
        }
      } catch (e) {
        if (this.operation === op && !op.finished) {
          this.hold = this.paused;
          this.notify('控制任务失败：' + e);
        }
      }
      finally { this.controlling = false; this.renderQueue(); }
    }

    parallelism() {
      const policy = this.field('performance').value;
      const budget = this.field('budget');
      if (policy === 'custom') return Number(budget.value);
      if (policy === 'light') return this.field('codec').value === 'libsvtav1' ? 1 : Math.max(1, Math.floor(budget.options.length / 2));
      return 0;
    }

    remaining(job) {
      if (job.output) return 0;
      if (job.invalid || job.error) return NaN;
      const reference = this.jobs.find(j => j.speed > 0 && j.height === job.height) || this.jobs.find(j => j.speed > 0);
      const speed = job.speed || job.trial?.speed || reference?.speed;
      return speed && job.duration ? Math.max(0, job.duration-(job.canceled ? 0 : job.encoded))/speed : NaN;
    }

    valid() {
      return !this.nameError() && this.field('gop').value !== '' && this.field('gop').validity.valid &&
        (this.field('mode').value === 'crf' || (this.field('rate').value !== '' && this.field('rate').validity.valid));
    }

    renderEstimate() {
      const average = this.field('mode').value === 'bitrate';
      const jobs = this.jobs.filter(j => !j.invalid);
      const estimates = jobs.map(job => {
        if (job.output) return job.bytes;
        if (average) {
          const audio = job.hasAudio && this.field('audio').value === 'AAC-LC' ? Number(this.field('audioRate').value)/1000 : 0;
          return (Number(this.field('rate').value)+audio)*1e6/8*job.duration;
        }
        return job.trial?.estimate;
      });
      const known = estimates.filter(Number.isFinite);
      const complete = jobs.length > 0 && known.length === jobs.length;
      this.el('[data-size]').textContent = complete && this.valid() ? '≈ ' + bytes(known.reduce((a,b)=>a+b,0)) : '—';
      this.el('[data-basis]').textContent = !jobs.length ? '添加视频以估算输出大小。' :
        jobs.every(j=>j.output) ? '所有已导出文件的实际总大小。' :
        average ? '按视频时长与目标音视频码率估算。' :
        complete ? '按试编码的实际文件大小与取样时长推算。' : '完成试编码后估算整批大小（'+known.length+'/'+jobs.length+'）。';
    }

    optionsFor(job) {
      const value = name => this.field(name).value;
      return {
        duration:job.duration, outputDir:this.outputDir, nameRule:value('nameRule'), nameText:value('nameText'),
        preserveTimes:this.el('[data-preserve-times]').checked,
        oddDimensions:job.width % 2 === 1 || job.height % 2 === 1,
        kind: 'batch', filePath: job.path || './' + job.name, container: value('container').toLowerCase(),
        video: {
          codec: value('codec'), preset: value('speed'), crf: value('crf'),
          bitrate: value('mode') === 'bitrate' ? value('rate') + 'M' : null,
          scaleH: value('resize') === 'source' ? null : value('resize'),
          fps: parseInt(value('fps'), 10) || null, gop: value('gop'),
          pixelFormat: value('depth') === '10-bit' ? 'yuv420p10le' : 'yuv420p',
          parallelism: this.parallelism()
        },
        audio: { mode: value('audio') === 'AAC-LC' ? 'aac' : 'remove', bitrate: value('audioRate') + 'k' }
      };
    }

    nameError() {
      return window.QTExportArgs.batchNameError(this.field('nameRule').value, this.field('nameText').value);
    }

    renderOutputSettings() {
      const running = Boolean(this.busy);
      this.el('[data-preserve-times]').disabled = running;
      this.el('[data-folder]').disabled = running || !this.desktop;
      this.el('[data-origin]').hidden = !this.outputDir;
      this.el('[data-origin]').disabled = running;
      const dirs = this.outputDir ? [this.outputDir] : [...new Set(this.jobs.filter(j => j.path).map(j => {
        // Keep root directories (including a Windows drive root) intact.
        const dir = j.path.slice(0, -j.name.length);
        return /^(?:[A-Za-z]:)?[\\/]$/.test(dir) ? dir : dir.replace(/[\\/]$/, '');
      }))];
      this.el('[data-location-mode]').textContent = this.outputDir ? '指定目录' : '与各源视频同目录';
      this.el('[data-location]').textContent = dirs[0] || (this.desktop ? '添加视频后显示目录路径' : '各视频所在目录');
      const other = this.el('[data-other-dirs]');
      other.hidden = dirs.length <= 1;
      other.querySelector('summary').textContent = '另外 ' + (dirs.length - 1) + ' 个源目录';
      this.el('[data-dir-list]').replaceChildren(...dirs.slice(1).map(dir => {
        const line = document.createElement('div');
        line.textContent = dir;
        return line;
      }));
      const rule = this.field('nameRule'), input = this.field('nameText');
      rule.disabled = running;
      input.disabled = running || rule.value === 'codec';
      this.el('[data-name-field]').hidden = rule.value === 'codec';
      this.el('[data-name-label]').textContent = rule.value === 'prefix' ? '文件名前缀' : '文件名后缀';
      input.placeholder = rule.value === 'prefix' ? '例如：成片_' : '例如：_压缩版';
      const error = this.nameError();
      input.setAttribute('aria-invalid', String(Boolean(error)));
      this.el('[data-name-error]').textContent = error;
      this.el('[data-name-error]').hidden = !error;
      const job = this.previewJob || {name:'示例视频.mp4'};
      const target = !error && this.field('codec').value ? window.QTExportArgs.batchOutputPath(this.optionsFor(job)) : '';
      this.el('[data-name-preview]').textContent = target.split(/[\\/]/).pop() || '—';
    }

    renderCommand() {
      const job = this.previewJob;
      const available = job && this.valid() && this.field('codec').value;
      this.el('[data-copy]').disabled = !available;
      const text = this.el('[data-command]');
      const note = this.el('[data-command-note]');
      if (!available) {
        text.textContent = '';
        note.textContent = job ? '请检查编码参数。' : '添加视频后可预览命令。';
        return;
      }
      const options = this.optionsFor(job);
      const api = window.QTExportArgs;
      const args = api.buildArgs(options, api.batchOutputPath(options));
      const windows = window.api ? window.api.platform === 'win32' : /Win/i.test(navigator.platform);
      text.textContent = commandText(args, windows);
      const shell = windows ? 'PowerShell' : '终端';
      note.textContent = job.path ? shell + ' · 软件会为同名输出自动编号。' :
        shell + ' · 请在视频所在目录运行。';
    }

    renderComparison() {
      const job = this.previewJob;
      const frames = job?.trial?.frames || [];
      const index = job?.frameIndex || 0;
      const frame = frames[index];
      const select = this.el('[data-sample]');
      select.replaceChildren(...frames.map(f => new Option(time(f.time))));
      select.selectedIndex = index;
      select.hidden = !frame;
      this.el('[data-zoom]').disabled = !frame;
      this.el('.bt-empty-view').hidden = Boolean(frame);
      this.el('.bt-empty-view').textContent = job ? '试编码此文件，查看与原片的画质差异' : '添加视频后可对比画质';
      for (const el of this.querySelectorAll('.bt-frame > :not(.bt-empty-view)')) el.hidden = !frame;
      for (const [el,src] of [[this.el('[data-original]'),frame?.original],[this.el('[data-output]'),frame?.encoded]]) {
        if (!src) el.removeAttribute('src');
        else if (el.getAttribute('src') !== src) el.src = src;
      }
      const sampling = job && job === this.active && this.busy === 'sample';
      this.el('[data-caption]').textContent = sampling ? this.sampleStatus || '正在准备试编码…' :
        job?.trialError || (job?.trial ?
        '试编码估算 ' + bytes(job.trial.estimate) + ' · ' + job.trial.speed.toFixed(2) + '×' :
        '前、中、后各取 5 秒；15 秒以内的素材使用整段。');
    }

    render() {
      const average = this.field('mode').value === 'bitrate';
      const running = Boolean(this.busy);
      for (const control of this.querySelectorAll('[data-form] [name]')) control.disabled = running;
      this.el('[data-reset]').disabled = running;
      this.el('[data-quality]').hidden = average;
      this.el('[data-rate-field]').hidden = !average;
      this.el('[data-crf]').textContent = this.field('crf').value;
      this.el('[data-profile]').textContent = this.custom ? '自定义配置' : '常用 AV1';
      const audio = this.field('audio').value === 'AAC-LC';
      this.field('audioRate').disabled = running || !audio;
      const svt = this.field('codec').value === 'libsvtav1';
      const mp4 = this.field('container').value === 'MP4';
      const av1 = svt || this.field('codec').value === 'libaom-av1';
      const policy = this.field('performance').value;
      this.el('[data-budget-field]').hidden = policy !== 'custom';
      this.el('[data-cpu-note]').textContent = policy === 'auto' ? '队列逐个编码，由编码器决定并行度。' :
        svt ? (policy === 'light' ? '轻载使用 LP 1。' : '') + 'SVT 3 及以后按并行等级调节，早期版本按逻辑处理器数调节。' :
        (policy === 'light' ? '减少编码工作线程，给其他应用留出余量。' : '线程数作为编码器目标，解码和滤镜也会占用 CPU。');
      this.el('[data-spec]').textContent = [
        this.field('depth').value === '10-bit' ? 'yuv420p10le' : 'yuv420p', av1 && 'Main', svt && 'Tune 0',
        av1 && mp4 && 'av01', audio && '立体声 / 48 kHz', '跳过字幕与数据流', mp4 && 'Fast Start'
      ].filter(Boolean).join(' · ');
      if (!this.jobs.includes(this.previewJob)) this.previewJob = this.jobs[0];
      for (const selector of ['[data-source]','[data-command-file]']) {
        const select = this.el(selector);
        select.replaceChildren(...this.jobs.map(job => new Option(job.name)));
        select.selectedIndex = this.jobs.indexOf(this.previewJob);
        select.disabled = !this.jobs.length;
      }
      const canTrial = this.ready && !running && this.valid();
      this.el('[data-trial]').disabled = !(canTrial && this.previewJob?.duration && !this.previewJob.invalid);
      this.el('[data-trial-all]').disabled = !(canTrial && this.jobs.some(j=> j.duration && !j.invalid));
      this.el('[data-back]').disabled = running;
      this.el('[data-tools]').hidden = !window.api?.pickAndSetFfmpeg;
      this.el('[data-tools]').disabled = running;
      this.renderOutputSettings();
      this.notify(this.message);
      this.renderComparison();
      this.renderCommand();
      this.renderEstimate();
      this.renderQueue();
    }

    renderQueue() {
      const active = this.active;
      const validJobs = this.jobs.filter(job => !job.invalid);
      const done = validJobs.length > 0 && validJobs.every(j=>j.output);
      const running = Boolean(this.busy);
      const list = this.el('[data-list]');
      const ignoreTail = this.el('[data-ignore-tail]').checked;
      // Keep row controls in place while progress and metadata change.
      for (const job of this.jobs) {
        if (!job.row) {
          job.row = document.createElement('div');
          job.row.className = 'bt-row';
          job.row.innerHTML = '<div class="bt-row-head"><span class="bt-film" aria-hidden="true">▷</span><div class="bt-file"><b></b><small></small></div><div class="bt-file-clocks"><span title="已编码的媒体时长 / 源视频时长">已编码 / 视频时长 <b data-media></b></span><span title="已用和剩余仅计算此文件的编码用时">已用 <b data-spent></b> · 剩余 <b data-left></b></span></div><span class="bt-state"></span><button aria-label="移除任务">×</button></div>';
          job.row.querySelector('b').textContent = job.name;
          job.row.insertAdjacentHTML('beforeend', `<div class="bt-bitrate" role="img">
            <svg viewBox="0 0 1000 30" preserveAspectRatio="none" aria-hidden="true">
              <defs><linearGradient x1="0" x2="0" y1="0" y2="1"><stop stop-color="#ffe8a5" stop-opacity=".95"/><stop offset="1" stop-color="#dac081" stop-opacity=".18"/></linearGradient></defs>
              <path class="bt-area"/><path class="bt-line" fill="none" stroke="#f8dfa0" stroke-width="1.25" vector-effect="non-scaling-stroke"/>
            </svg><span class="bt-cursor" aria-hidden="true" hidden><span class="bt-readout"></span></span></div>`);
          job.strip = new BitrateStrip(job.row);
          job.row.querySelector('button').onclick = () => {
            const index = this.jobs.indexOf(job);
            if (index < 0 || (this.busy && (job === this.active || job.output))) return;
            this.jobs.splice(index, 1);
            job.wakeOnRemoval?.();
            job.row.remove();
            this.render();
            this.el('[data-add]').focus();
          };
          list.append(job.row);
        }
        const isActive = job === active;
        job.row.classList.toggle('active', isActive);
        job.strip.render(job.duration, Boolean(job.output), ignoreTail);
        job.row.querySelector('small').textContent = [job.height && job.height + 'p',
          job.size != null && bytes(job.size)].filter(Boolean).join('  ·  ');
        const info = job.row.querySelector('small');
        if (job.error || job.trialError || job.output) info.textContent = job.error || job.trialError || job.output;
        info.title = info.textContent;
        job.row.querySelector('[data-media]').textContent = time(job.encoded) + ' / ' + time(job.duration);
        job.row.querySelector('[data-spent]').textContent = time(job.elapsed);
        job.row.querySelector('[data-left]').textContent = time(Math.ceil(this.remaining(job)));
        let status = '等待中';
        if (isActive) status = this.busy === 'sample' ? this.sampleStatus || '试编码' :
          (this.paused ? '已暂停' : '编码中') + (job.duration ? ' ' + Math.floor(job.progress * 100)+'%' : '');
        else if (job.probing) status = '读取中';
        else if (job.canceled) status = '已取消';
        else if (job.error) status = '失败';
        else if (job.output) status = '✓ 完成';
        else if (job.trialError) status = '试编码失败';
        job.row.querySelector('.bt-state').textContent = status;
        job.row.querySelector('button').disabled = running && (isActive || Boolean(job.output));
      }
      list.dataset.empty = this.jobs.length ? '' : '添加视频以建立队列';
      this.el('[data-count]').textContent = this.jobs.length;
      const total = validJobs.reduce((sum, job) => sum + (job.duration > 0 ? job.duration : NaN), 0);
      const encoded = validJobs.reduce((sum, job) => sum + job.progress * job.duration, 0);
      const progress = this.el('progress');
      const percent = done ? 100 : total === 0 ? 0 : Math.min(99, Math.floor(100 * encoded / total));
      if (Number.isFinite(percent)) progress.value = percent;
      else progress.removeAttribute('value');
      this.el('[data-percent]').textContent = Number.isFinite(percent) ? percent + '%' : '时长未知';
      const elapsed = this.jobs.reduce((sum, job) => sum + job.elapsed, 0);
      const remaining = validJobs.reduce((sum, job) => sum + this.remaining(job), 0);
      this.el('[data-total-eta]').textContent = validJobs.length ? time(Math.ceil(remaining)) : '—';
      this.el('[data-total-time]').textContent = validJobs.length ? time(elapsed + Math.ceil(remaining)) : '—';
      this.el('[data-total-elapsed]').textContent = time(elapsed);
      this.el('[data-status]').textContent = this.stopping ? '取消中' : this.busy === 'sample' ? '试编码中' :
        this.paused ? '已暂停' : running ? '转码中' : done ? '队列完成' : '队列进度';
      const encoding = this.busy === 'encode' && !this.paused;
      this.el('[data-live]').textContent = encoding && active?.rate ? active.rate.toFixed(2) + ' Mbps' : '—';
      this.el('[data-velocity]').textContent = encoding && active?.speed ? active.speed.toFixed(2) + '×' : '—';
      const runnable = this.jobs.some(j=>!j.output && !j.invalid && !j.probing);
      this.el('[data-run]').disabled = running ? this.controlling || this.stopping || this.busy === 'sample' || !(this.operation || this.releaseHold) :
        !this.ready || !this.valid() || !runnable;
      this.el('[data-run]').textContent = running ? this.paused ? '▶ 继续转码' : 'Ⅱ 暂停转码' : done ? '转码完成' : '▶ 开始转码';
      this.el('[data-cancel]').hidden = !running;
      this.el('[data-cancel]').disabled = this.controlling || this.stopping;
    }
  }
  customElements.define('qt-batch', BatchWorkbench);
})();
