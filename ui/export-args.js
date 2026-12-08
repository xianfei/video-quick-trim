// Shared ffmpeg argument builder — the single source of truth for how every
// export kind maps to ffmpeg CLI args. Used by BOTH backends:
//   - Electron main process (Node, via require)
//   - Tauri bridge (browser, via <script> global window.QTExportArgs)
// Keep this file pure: no Node APIs, no DOM, no framework imports.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api; // Node
  else root.QTExportArgs = api;                                           // browser
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MP4_LIKE = /\.(mp4|mov|m4v|mkv|ts)$/i;
  const MP4_OR_MOV = /\.(mp4|mov|m4v)$/i;
  const HW_SUFFIXES = ['_videotoolbox', '_nvenc', '_qsv', '_amf'];
  const isHwEncoder = (c) => HW_SUFFIXES.some((s) => c.endsWith(s));
  const isHevcEncoder = (c) => c === 'libx265' || /^hevc_/.test(c);

  function extname(p) {
    const m = String(p).match(/(\.[^.\/\\]+)$/);
    return m ? m[1] : '';
  }

  // Encoders reject odd dimensions (yuv420p needs even width/height).
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);

  // Parse "HH:MM:SS.xx" / "MM:SS" / seconds into a number of seconds.
  function hmsToSeconds(t) {
    if (typeof t === 'number') return t;
    if (!t) return 0;
    const parts = String(t).split(':').map(Number);
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return Number(t) || 0;
  }

  // Output file extension for a given export descriptor.
  function outputExtFor(opts) {
    const srcExt = extname(opts.filePath);
    switch (opts.kind) {
      case 'frame': return '.' + (opts.frameFormat || 'png');
      case 'audio': return { mp3: '.mp3', m4a: '.m4a', aac: '.m4a', wav: '.wav', flac: '.flac' }[opts.audioFormat || 'mp3'];
      case 'gif': return '.gif';
      case 'concat':
      case 'batch':
      case 'reencode': return '.' + (opts.container || 'mp4');
      case 'precise': return MP4_LIKE.test(srcExt) ? srcExt : '.mp4';
      case 'stripAudio':
      case 'lossless':
      default: return srcExt;
    }
  }

  // Default filename suffix for "save as".
  function suffixFor(kind) {
    const map = { frame: '_frame', audio: '_audio', gif: '', stripAudio: '_noaudio', concat: '_trimmed' };
    return kind in map ? map[kind] : '_trimmed';
  }

  // Video-encoder args (codec + quality knobs) shared by 'reencode' and 'concat'.
  function videoEncoderArgs(v, outPath) {
    const codec = v.codec || 'libx264';
    const out = ['-c:v', codec];
    if (isHwEncoder(codec)) {
      out.push('-b:v', v.bitrate || '8M');
    } else if (codec === 'libvpx-vp9') {
      out.push('-b:v', '0', '-crf', String(v.crf != null ? v.crf : 31));
    } else {
      out.push('-crf', String(v.crf != null ? v.crf : 23), '-preset', v.preset || 'medium');
    }
    if (isHevcEncoder(codec) && MP4_OR_MOV.test(outPath)) out.push('-tag:v', 'hvc1');
    return out;
  }

  // --- concat: lossless (stream-copy) path -----------------------------------
  //
  // The concat DEMUXER joins segments without re-encoding, but it reads its
  // segment list from a file rather than argv. This module stays pure, so it
  // only produces the text — each backend writes it to a temp file and passes
  // the path back as opts.listPath.
  //
  // Only valid when every segment shares codecs/geometry/container (the caller
  // checks); ffmpeg errors out otherwise, which is safe — the export writes to
  // a temp file, so the original is untouched.

  // Escape a path for a concat list line. Backslashes are escape characters in
  // the demuxer's parser, so Windows paths must use forward slashes (ffmpeg
  // accepts them); a literal quote becomes '\''.
  function concatListPath(p) {
    return String(p).replace(/\\/g, '/').replace(/'/g, "'\\''");
  }

  function buildConcatList(opts) {
    const lines = ['# Quick Trim concat list'];
    for (const s of (opts.segments || [])) {
      lines.push("file '" + concatListPath(s.filePath) + "'");
      lines.push('inpoint ' + hmsToSeconds(s.start));
      lines.push('outpoint ' + hmsToSeconds(s.end));
    }
    return lines.join('\n') + '\n';
  }

  // Stitch retained segments into one video. The UI currently supplies ranges
  // from one source video (multi-cut); the builder stays generic and pure.
  //
  // opts.mode 'copy' → concat demuxer, no re-encode (see above). Like every
  // other stream-copy cut, each segment's start snaps to a keyframe.
  //
  // opts.mode 'encode' → every segment is decoded and normalised to a single
  // canvas (letterboxed to keep its aspect), frame rate and pixel format, then
  // joined by the concat FILTER — the only way to join heterogeneous sources.
  // Segments with no audio track get a matching stretch of silence appended as
  // an extra lavfi input, so the filter still sees one audio stream per segment
  // (it refuses to run otherwise).
  function buildConcatArgs(opts, outPath) {
    if (opts.mode === 'copy') {
      return ['-f', 'concat', '-safe', '0', '-i', opts.listPath,
        '-map', '0:v?', '-map', '0:a?', '-map', '0:s?', '-c', 'copy',
        ...(MP4_OR_MOV.test(outPath) ? ['-movflags', '+faststart'] : []),
        '-y', outPath];
    }
    const segs = opts.segments || [];
    const v = opts.video || {};
    const a = opts.audio || {};
    const container = opts.container || 'mp4';
    const W = even(v.width || 1920);
    const H = even(v.height || 1080);
    const fps = v.fps || 30;
    const keepAudio = a.mode !== 'remove';

    const durOf = (s) => Math.max(0.001, hmsToSeconds(s.end) - hmsToSeconds(s.start));

    const args = [];
    for (const s of segs) {
      args.push('-ss', String(hmsToSeconds(s.start)), '-t', String(durOf(s)), '-i', s.filePath);
    }
    // Silence fillers live after all real inputs, so segment i stays input i.
    const silenceIdx = {};
    if (keepAudio) {
      let next = segs.length;
      segs.forEach((s, i) => {
        if (s.hasAudio) return;
        args.push('-f', 'lavfi', '-t', String(durOf(s)),
          '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
        silenceIdx[i] = next++;
      });
    }

    const chains = [];
    const feeds = [];
    segs.forEach((s, i) => {
      chains.push(
        `[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,` +
        `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p,` +
        `setpts=PTS-STARTPTS[v${i}]`
      );
      feeds.push(`[v${i}]`);
      if (!keepAudio) return;
      const src = s.hasAudio ? `${i}:a` : `${silenceIdx[i]}:a`;
      chains.push(
        `[${src}]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,` +
        `asetpts=PTS-STARTPTS[a${i}]`
      );
      feeds.push(`[a${i}]`);
    });
    chains.push(
      `${feeds.join('')}concat=n=${segs.length}:v=1:a=${keepAudio ? 1 : 0}` +
      `[outv]${keepAudio ? '[outa]' : ''}`
    );

    args.push('-filter_complex', chains.join(';'), '-map', '[outv]');
    if (keepAudio) args.push('-map', '[outa]');
    args.push(...videoEncoderArgs(v, outPath));
    if (keepAudio) args.push('-c:a', container === 'webm' ? 'libopus' : 'aac', '-b:a', a.bitrate || '192k');
    else args.push('-an');
    if (MP4_OR_MOV.test(outPath)) args.push('-movflags', '+faststart');
    return [...args, '-y', outPath];
  }

  function batchNameError(rule, text) {
    if (!rule || rule === 'codec') return '';
    if (!['prefix', 'suffix'].includes(rule)) return '未知的文件名规则。';
    if (!text || !text.trim()) return rule === 'prefix' ? '请输入文件名前缀。' : '请输入文件名后缀。';
    if (/[<>:"/\\|?*\x00-\x1f]/.test(text)) return '文件名不能包含路径分隔符、控制字符或 < > : " | ? *。';
    return '';
  }

  function batchOutputPath(opts) {
    const suffix = { libsvtav1: 'av1', 'libaom-av1': 'av1', libx265: 'hevc', libx264: 'h264' };
    const source = opts.filePath;
    const cut = Math.max(source.lastIndexOf('/'), source.lastIndexOf('\\')) + 1;
    const stem = source.slice(cut, source.length - extname(source).length);
    const {nameRule, nameText} = opts;
    const error = batchNameError(nameRule, nameText);
    if (error) throw new Error(error);
    const base = nameRule === 'prefix' ? nameText + stem : nameRule === 'suffix' ? stem + nameText : stem + '-' + suffix[opts.video.codec];
    const name = base + outputExtFor(opts);
    if (!opts.outputDir) return source.slice(0, cut) + name;
    const sep = /^(?:[A-Za-z]:|\\\\)/.test(opts.outputDir) ? '\\' : '/';
    return opts.outputDir.replace(/[\\/]+$/, '') + sep + name;
  }

  function buildBatchArgs(opts, outPath) {
    const v = opts.video;
    const a = opts.audio;
    const svt = v.codec === 'libsvtav1';
    const aom = v.codec === 'libaom-av1';
    const args = [];
    if (opts.sample) args.push('-ss', String(opts.sample.start));
    args.push('-i', opts.filePath);
    if (opts.sample) args.push('-t', String(opts.sample.duration));
    args.push('-map', '0:V:0');
    if (a.mode !== 'remove') args.push('-map', '0:a:0?');
    args.push('-c:v', v.codec, aom ? '-cpu-used' : '-preset', v.preset);
    if (v.bitrate) args.push('-b:v', v.bitrate);
    else {
      args.push('-crf', v.crf);
      if (aom) args.push('-b:v', '0');
    }
    args.push('-pix_fmt', v.pixelFormat);
    if (svt || aom) args.push('-profile:v', svt ? 'main' : '0');
    if (svt) args.push('-svtav1-params', v.parallelism ? 'tune=0:lp=' + v.parallelism : 'tune=0');
    else if (v.parallelism) {
      args.push('-threads:v', String(v.parallelism));
      if (v.codec === 'libx265') args.push('-x265-params', 'pools=' + v.parallelism);
    }
    args.push('-g', v.gop);
    if (MP4_OR_MOV.test(outPath)) {
      if (svt || aom) args.push('-tag:v', 'av01');
      else if (isHevcEncoder(v.codec)) args.push('-tag:v', 'hvc1');
    }
    if (v.scaleH) args.push('-vf', 'scale=-2:' + v.scaleH);
    else if (opts.oddDimensions) args.push('-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2');
    if (v.fps) args.push('-r', String(v.fps));
    if (a.mode === 'remove') args.push('-an');
    else args.push('-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', a.bitrate, '-ac', '2', '-ar', '48000');
    // Let progress report muxed bytes before the output IO buffer fills.
    args.push('-sn', '-dn', '-flush_packets', '1');
    if (MP4_OR_MOV.test(outPath)) args.push('-movflags', '+faststart');
    return [...args, outPath];
  }

  function trialRanges(duration) {
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('需要已知的视频时长');
    if (duration <= 15) return [{start: 0, duration}];
    const span = duration - 5;
    const margin = Math.min(span * 0.1, (duration - 15) / 2);
    return [margin, span / 2, span - margin].map(start => ({start, duration: 5}));
  }

  function comparisonFrame(input, seconds, output) {
    return ['-ss', String(seconds), '-i', input, '-map', '0:V:0', '-frames:v', '1',
      '-vf', "scale='min(1280,iw)':-1", '-c:v', 'png', '-threads:v', '1', output];
  }

  function withProgress(args) {
    return ['-hide_banner','-loglevel','error','-nostdin','-nostats','-progress','pipe:1', ...args];
  }

  // Build the ffmpeg argument list for a given export descriptor + output path.
  function buildArgs(opts, outPath) {
    if (opts.kind === 'batch') return buildBatchArgs(opts, outPath);
    // Concat has many inputs and no single source range — handled separately.
    if (opts.kind === 'concat') return buildConcatArgs(opts, outPath);

    const ss = hmsToSeconds(opts.start);
    const dur = Math.max(0.001, hmsToSeconds(opts.end) - ss);
    const inSeek = ['-ss', String(ss), '-i', opts.filePath, '-t', String(dur)];
    const faststart = () => (MP4_OR_MOV.test(outPath) ? ['-movflags', '+faststart'] : []);

    switch (opts.kind) {
      case 'frame': {
        const t = hmsToSeconds(opts.frameTime != null ? opts.frameTime : ss);
        const q = /\.png$/i.test(outPath) ? [] : ['-q:v', '2'];
        return ['-ss', String(t), '-i', opts.filePath, '-frames:v', '1', ...q, '-y', outPath];
      }

      case 'audio': {
        const abr = opts.audioBitrate || '192k';
        const enc = {
          mp3: ['-c:a', 'libmp3lame', '-b:a', abr],
          m4a: ['-c:a', 'aac', '-b:a', abr],
          aac: ['-c:a', 'aac', '-b:a', abr],
          wav: ['-c:a', 'pcm_s16le'],
          flac: ['-c:a', 'flac']
        }[opts.audioFormat || 'mp3'] || ['-c:a', 'libmp3lame', '-b:a', abr];
        return [...inSeek, '-vn', ...enc, '-y', outPath];
      }

      case 'gif': {
        const fps = opts.gifFps || 15;
        const scale = opts.gifWidth ? `,scale=${opts.gifWidth}:-1:flags=lanczos` : '';
        const fc = `[0:v]fps=${fps}${scale},split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5`;
        return [...inSeek, '-filter_complex', fc, '-y', outPath];
      }

      case 'stripAudio':
        return [...inSeek, '-map', '0:v?', '-map', '0:s?', '-c', 'copy', '-an',
          '-avoid_negative_ts', 'make_zero', '-y', outPath];

      case 'precise':
        return [...inSeek, '-c:v', 'libx264', '-crf', '18', '-preset', 'veryfast',
          '-c:a', 'aac', '-b:a', '192k', ...faststart(), '-y', outPath];

      case 'reencode': {
        const v = opts.video || {};
        const a = opts.audio || {};
        const container = opts.container || 'mp4';
        const args = [...inSeek];

        const vf = [];
        if (v.fps) vf.push(`fps=${v.fps}`);
        if (v.scaleH) vf.push(`scale=-2:${v.scaleH}`);

        if (v.codec === 'copy') {
          args.push('-c:v', 'copy');
        } else {
          if (vf.length) args.push('-vf', vf.join(','));
          args.push(...videoEncoderArgs(v, outPath));
        }

        if (a.mode === 'remove') args.push('-an');
        else if (a.mode === 'copy') args.push('-c:a', 'copy');
        else args.push('-c:a', container === 'webm' ? 'libopus' : 'aac', '-b:a', a.bitrate || '192k');

        return [...args, ...faststart(), '-y', outPath];
      }

      case 'lossless':
      default:
        return [...inSeek, '-map', '0:v?', '-map', '0:a?', '-map', '0:s?',
          '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-y', outPath];
    }
  }

  return {
    buildArgs, buildConcatList, batchOutputPath, batchNameError, trialRanges, comparisonFrame, withProgress, outputExtFor, suffixFor, hmsToSeconds, extname,
    isHwEncoder, isHevcEncoder, even
  };
});
