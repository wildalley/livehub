#!/usr/bin/env node
/* ============================================================
 * LiveHub · 本机媒体核心（mpv 版 MVP）
 *
 * 职责：
 *   - 用 mpv/libmpv 的播放与 GPU 渲染能力承接直播流；
 *   - 提供低延迟 / 均衡 / 超分 / 补帧 / 动画优化等画质档位；
 *   - 通过本地 HTTP API 给现有 Web UI 调用；
 *   - 掉帧时自动降档，避免“开了 shader 反而卡顿”。
 *
 * 说明：
 *   - 当前是“独立 mpv 窗口 + HTTP 控制”的 MVP，不嵌入 WebView；
 *   - 后续可把这层替换为 libmpv render API + Tauri/nsh 壳，
 *     画质档位与自动降档逻辑可以直接复用；
 *   - 默认只监听 127.0.0.1，不对外网暴露。
 *
 * 启动：
 *   node tools/mpv-core.js
 *   node tools/mpv-core.js --port 8788 --profile balanced
 *   node tools/mpv-core.js --shader-dir ~/.config/mpv/shaders
 * ============================================================ */

'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { EventEmitter } = require('events');

const VERSION = '0.2.0';
const DEFAULT_PORT = 8788;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PROFILE = 'balanced';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const STATUS_BEGIN = '__LH_BEGIN__';
const STATUS_END = '__LH_END__';
const STATUS_MSG =
  STATUS_BEGIN +
  ' time=${=time-pos} drop=${=frame-drop-count} ddrop=${=decoder-frame-drop-count}' +
  ' vfps=${=estimated-vf-fps} cfps=${=container-fps} dfps=${=display-fps}' +
  ' w=${=width} h=${=height} hw=${=hwdec-current} idle=${=idle-active}' +
  ' cache=${=demuxer-cache-time} speed=${=cache-speed} ' +
  STATUS_END;

const PROFILE_LABELS = {
  low: '低延迟',
  balanced: '均衡',
  quality: '高质量超分',
  smooth: '平滑补帧',
  anime: '动画优化',
  ultra: '极致（超分+补帧）'
};

const DOWNGRADE_MAP = {
  ultra: 'quality',
  quality: 'balanced',
  smooth: 'balanced',
  anime: 'balanced',
  balanced: 'low',
  low: null
};

const SHADER_FILES = {
  fsrcnnx_fast: 'FSRCNNX_x2_8-0-4-1.glsl',
  fsrcnnx_hq: 'FSRCNNX_x2_16-0-4-1.glsl'
};

const ANIME4K_CHAIN = [
  'Anime4K_Clamp_Highlights.glsl',
  'Anime4K_Restore_CNN_VL.glsl',
  'Anime4K_Restore_CNN_M.glsl',
  'Anime4K_Upscale_CNN_x2_VL.glsl',
  'Anime4K_Upscale_CNN_x2_M.glsl',
  'Anime4K_AutoDownscalePre_x2.glsl',
  'Anime4K_AutoDownscalePre_x4.glsl'
];

const REFERERS = {
  bilibili: 'https://live.bilibili.com/',
  douyu: 'https://www.douyu.com/',
  huya: 'https://www.huya.com/',
  douyin: 'https://live.douyin.com/'
};

const PROFILE_BASE = {
  low: {
    label: PROFILE_LABELS.low,
    scale: 'bilinear',
    cscale: 'bilinear',
    dscale: 'bilinear',
    deband: false,
    sharpen: 0,
    interpolation: false,
    videoSync: 'audio',
    cacheSecs: 2,
    readaheadSecs: 0.5,
    shaderKeys: []
  },
  balanced: {
    label: PROFILE_LABELS.balanced,
    scale: 'ewa_lanczossharp',
    cscale: 'ewa_lanczossharp',
    dscale: 'mitchell',
    deband: true,
    sharpen: 0.18,
    interpolation: false,
    videoSync: 'audio',
    cacheSecs: 4,
    readaheadSecs: 1,
    shaderKeys: []
  },
  quality: {
    label: PROFILE_LABELS.quality,
    scale: 'ewa_lanczossharp',
    cscale: 'ewa_lanczossharp',
    dscale: 'mitchell',
    deband: true,
    sharpen: 0.25,
    interpolation: false,
    videoSync: 'audio',
    cacheSecs: 5,
    readaheadSecs: 1,
    shaderKeys: ['fsrcnnx_fast']
  },
  smooth: {
    label: PROFILE_LABELS.smooth,
    scale: 'ewa_lanczossharp',
    cscale: 'ewa_lanczossharp',
    dscale: 'mitchell',
    deband: true,
    sharpen: 0.18,
    interpolation: true,
    videoSync: 'display-resample',
    cacheSecs: 6,
    readaheadSecs: 1,
    shaderKeys: []
  },
  anime: {
    label: PROFILE_LABELS.anime,
    scale: 'ewa_lanczossharp',
    cscale: 'ewa_lanczossharp',
    dscale: 'mitchell',
    deband: true,
    sharpen: 0.15,
    interpolation: false,
    videoSync: 'audio',
    cacheSecs: 5,
    readaheadSecs: 1,
    shaderKeys: ['anime4k']
  },
  ultra: {
    label: PROFILE_LABELS.ultra,
    scale: 'ewa_lanczossharp',
    cscale: 'ewa_lanczossharp',
    dscale: 'mitchell',
    deband: true,
    sharpen: 0.3,
    interpolation: true,
    videoSync: 'display-resample',
    cacheSecs: 6,
    readaheadSecs: 1,
    shaderKeys: ['fsrcnnx_hq']
  }
};

function normalizeProfile(name) {
  return Object.prototype.hasOwnProperty.call(PROFILE_BASE, name)
    ? name
    : DEFAULT_PROFILE;
}

function stripAnsi(text) {
  return String(text || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

function parseNumber(value) {
  if (value === '' || value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * 解析 mpv --term-status-msg 输出。
 * 允许前缀/后缀混入 mpv 的其它日志，只提取哨兵之间的内容。
 */
function parseStatusLine(line) {
  const text = stripAnsi(line);
  const match = /__LH_BEGIN__([\s\S]*?)__LH_END__/.exec(text);
  if (!match) return null;
  const raw = {};
  const re = /([a-z][\w-]*)=([^\s]*)/gi;
  let m;
  while ((m = re.exec(match[1]))) raw[m[1].toLowerCase()] = m[2];
  return {
    time: parseNumber(raw.time),
    drop: parseNumber(raw.drop),
    decoderDrop: parseNumber(raw.ddrop),
    vfps: parseNumber(raw.vfps),
    cfps: parseNumber(raw.cfps),
    dfps: parseNumber(raw.dfps),
    width: parseNumber(raw.w),
    height: parseNumber(raw.h),
    hwdec: raw.hw || '',
    idle: raw.idle === 'yes',
    cache: parseNumber(raw.cache),
    speed: parseNumber(raw.speed),
    raw: raw
  };
}

function pickStreamUrl(urls) {
  if (!urls) return '';
  return urls.flv || urls.hls || '';
}

function pickPlayCandidates(request) {
  const out = [];
  function add(value) {
    if (typeof value !== 'string') return;
    const url = value.trim();
    if (url && out.indexOf(url) < 0) out.push(url);
  }
  if (request && Array.isArray(request.urls)) request.urls.forEach(add);
  if (request) add(request.url);
  return out;
}

function buildHeaders(platform, cookie, options) {
  const opts = options || {};
  const headers = [];
  let referer = sanitizeOneLine(opts.referer || '', 500).trim();
  if (!referer && platform === 'huya' && opts.roomId) {
    referer = 'https://www.huya.com/' + encodeURIComponent(String(opts.roomId).trim());
  }
  if (!referer) referer = REFERERS[platform] || '';
  if (referer) headers.push('Referer: ' + referer);
  if (platform === 'huya') {
    let origin = 'https://www.huya.com';
    try { origin = new URL(referer).origin; } catch (e) { /* ignore */ }
    headers.push('Origin: ' + origin);
  }
  if (cookie) {
    const value = String(cookie).replace(/[\r\n]/g, '');
    headers.push('Cookie: ' + value);
  }
  return headers;
}

/**
 * 扫描 shader 目录，返回 { 文件名: 绝对路径 }。
 * 同名文件以先出现的目录为准。
 */
function findShaders(dirs) {
  const result = {};
  (dirs || []).forEach(function (dir) {
    if (!dir) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch (e) {
      return;
    }
    entries.forEach(function (name) {
      if (!/\.glsl$/i.test(name)) return;
      if (!result[name]) result[name] = path.join(dir, name);
    });
  });
  return result;
}

function resolveShaderList(shaderKeys, shaderMap) {
  const paths = [];
  const names = [];
  const missing = [];

  function addByName(name) {
    if (!name) return false;
    if (shaderMap[name]) {
      paths.push(shaderMap[name]);
      names.push(name);
      return true;
    }
    if (missing.indexOf(name) < 0) missing.push(name);
    return false;
  }

  shaderKeys.forEach(function (key) {
    if (key === 'fsrcnnx_fast') {
      addByName(SHADER_FILES.fsrcnnx_fast);
    } else if (key === 'fsrcnnx_hq') {
      if (!addByName(SHADER_FILES.fsrcnnx_hq)) {
        // HQ 缺失时退到 fast，避免 ultra 档完全没有超分
        const missingIndex = missing.indexOf(SHADER_FILES.fsrcnnx_hq);
        if (missingIndex >= 0) missing.splice(missingIndex, 1);
        addByName(SHADER_FILES.fsrcnnx_fast);
      }
    } else if (key === 'anime4k') {
      let added = 0;
      const restore = ['Anime4K_Restore_CNN_VL.glsl', 'Anime4K_Restore_CNN_M.glsl'];
      const upscale = ['Anime4K_Upscale_CNN_x2_VL.glsl', 'Anime4K_Upscale_CNN_x2_M.glsl'];
      addByName('Anime4K_Clamp_Highlights.glsl');
      for (let i = 0; i < restore.length; i++) {
        if (shaderMap[restore[i]]) {
          addByName(restore[i]);
          added++;
          break;
        }
      }
      for (let i = 0; i < upscale.length; i++) {
        if (shaderMap[upscale[i]]) {
          addByName(upscale[i]);
          added++;
          break;
        }
      }
      addByName('Anime4K_AutoDownscalePre_x2.glsl');
      addByName('Anime4K_AutoDownscalePre_x4.glsl');
      if (!added) {
        ANIME4K_CHAIN.forEach(function (name) {
          if (!shaderMap[name] && missing.indexOf(name) < 0) missing.push(name);
        });
      }
    }
  });

  return { paths: paths, names: names, missing: missing };
}

function resolveProfile(name, shaderMap) {
  const profileName = normalizeProfile(name);
  const base = PROFILE_BASE[profileName];
  const shaderInfo = resolveShaderList(base.shaderKeys, shaderMap || {});
  const args = [
    '--scale=' + base.scale,
    '--cscale=' + base.cscale,
    '--dscale=' + base.dscale,
    '--deband=' + (base.deband ? 'yes' : 'no'),
    '--sharpen=' + base.sharpen,
    '--interpolation=' + (base.interpolation ? 'yes' : 'no'),
    '--video-sync=' + base.videoSync
  ];
  if (base.deband) args.push('--deband-iterations=2');
  if (base.interpolation) {
    args.push('--tscale=linear');
    args.push('--interpolation-threshold=-1');
  }

  return {
    name: profileName,
    label: base.label,
    args: args,
    cacheSecs: base.cacheSecs,
    readaheadSecs: base.readaheadSecs,
    shaders: shaderInfo.paths,
    shaderNames: shaderInfo.names,
    missingShaders: shaderInfo.missing
  };
}

function sanitizeOneLine(value, max) {
  return String(value == null ? '' : value)
    .replace(/[\r\n]+/g, ' ')
    .slice(0, max || 300);
}

function buildMpvArgs(options) {
  const opts = options || {};
  const profile = resolveProfile(opts.profile || DEFAULT_PROFILE, opts.shaderMap || {});
  const title = sanitizeOneLine(opts.title || 'LiveHub', 120) || 'LiveHub';
  const args = [];

  if (!opts.useConfig) args.push('--no-config');
  args.push('--terminal=yes');
  args.push('--force-window=yes');
  args.push('--keep-open=no');
  args.push('--idle=no');
  args.push('--osc=yes');
  args.push('--osd-level=1');
  args.push('--title=' + title);
  args.push('--force-media-title=' + title);
  args.push('--vo=' + (opts.vo || 'gpu-next'));
  args.push('--hwdec=' + (opts.hwdec || 'auto-safe'));
  args.push('--cache=yes');
  args.push('--cache-secs=' + profile.cacheSecs);
  args.push('--demuxer-readahead-secs=' + profile.readaheadSecs);
  args.push('--demuxer-max-bytes=128MiB');
  args.push('--network-timeout=15');
  args.push('--user-agent=' + (opts.userAgent || USER_AGENT));
  args.push('--term-status-msg=' + STATUS_MSG);
  args.push.apply(args, profile.args);

  (opts.headers || []).forEach(function (header) {
    const clean = sanitizeOneLine(header, 500);
    if (clean) args.push('--http-header-fields-append=' + clean);
  });
  profile.shaders.forEach(function (shader) {
    args.push('--glsl-shaders-append=' + shader);
  });
  (opts.extraArgs || []).forEach(function (extra) {
    if (extra) args.push(String(extra));
  });
  args.push('--', opts.url);

  return {
    args: args,
    profile: profile
  };
}

function validateStreamUrl(value, options) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch (e) {
    const err = new Error('url 格式不正确');
    err.statusCode = 400;
    throw err;
  }
  const allowed = ['http:', 'https:', 'rtmp:', 'rtsp:'];
  if (options && options.allowFile) allowed.push('file:');
  if (allowed.indexOf(parsed.protocol) < 0) {
    const err = new Error('不支持的 url 协议：' + parsed.protocol);
    err.statusCode = 400;
    throw err;
  }
}

function validatePlayRequest(body, options) {
  if (!body || typeof body.url !== 'string' || !body.url.trim()) {
    const err = new Error('缺少 url');
    err.statusCode = 400;
    throw err;
  }
  validateStreamUrl(body.url, options);
  if (Array.isArray(body.urls)) {
    body.urls.forEach(function (url) { validateStreamUrl(url, options); });
  }
}

/**
 * 单个 mpv 会话：启动、状态解析、停止、自动降档。
 * 不使用 mpv 的 IPC socket，因此不依赖 Unix socket / named pipe，
 * 在受限环境下也能工作；代价是切档需要短暂重启 mpv。
 */
class MpvSession extends EventEmitter {
  constructor(options) {
    super();
    this.options = options || {};
    this.child = null;
    this.profile = normalizeProfile(this.options.profile || DEFAULT_PROFILE);
    this.autoDowngrade = this.options.autoDowngrade !== false;
    this.lastRequest = null;
    this.lastStats = null;
    this.shaderInfo = { requested: [], found: [], missing: [] };
    this.autoDowngradedTo = null;
    this.autoDowngradeReason = null;
    this.lastError = null;
    this.startedAt = null;
    this._stopping = false;
    this._downgrading = false;
    this._dropSamples = [];
    this._buffer = '';
    this._candidateUrls = [];
    this._candidateIndex = 0;
    this._failoverTimer = null;
    this._failoverPending = false;
  }

  async play(request) {
    const req = Object.assign({}, request || {});
    validatePlayRequest(req, { allowFile: this.options.allowFile });
    await this.stop();

    if (!req._lineRetry) {
      const candidates = pickPlayCandidates(req);
      if (!candidates.length) {
        const err = new Error('缺少 url');
        err.statusCode = 400;
        throw err;
      }
      this._candidateUrls = candidates;
      this._candidateIndex = 0;
    } else if (!this._candidateUrls.length) {
      this._candidateUrls = [req.url];
      this._candidateIndex = 0;
    } else {
      const known = this._candidateUrls.indexOf(req.url);
      if (known >= 0) this._candidateIndex = known;
    }
    const activeUrl = req.url || this._candidateUrls[this._candidateIndex] || '';
    if (!activeUrl) throw new Error('缺少 url');

    const profileName = normalizeProfile(req.profile || this.profile);
    const autoDowngrade = req.autoDowngrade !== false;
    const requestUserAgent = sanitizeOneLine(req.userAgent || '', 500).trim();
    const headers = buildHeaders(req.platform, req.cookie, {
      roomId: req.roomId,
      referer: req.referer
    });
    const built = buildMpvArgs({
      url: activeUrl,
      title: req.title,
      profile: profileName,
      shaderMap: this.options.shaderMap || {},
      headers: headers,
      vo: this.options.vo,
      hwdec: this.options.hwdec,
      useConfig: this.options.useConfig,
      userAgent: requestUserAgent || this.options.userAgent,
      extraArgs: this.options.extraArgs
    });

    this.profile = profileName;
    this.autoDowngrade = autoDowngrade;
    this.lastRequest = {
      url: activeUrl,
      title: sanitizeOneLine(req.title || ('直播间 ' + (req.roomId || '')), 120),
      platform: req.platform || '',
      roomId: req.roomId || '',
      profile: profileName,
      cookie: req.cookie || '',
      userAgent: requestUserAgent,
      referer: sanitizeOneLine(req.referer || '', 500).trim(),
      autoDowngrade: autoDowngrade
    };
    this.lastStats = null;
    this.lastError = null;
    this._dropSamples = [];
    this._buffer = '';
    this.shaderInfo = {
      requested: built.profile.shaderNames,
      found: built.profile.shaderNames,
      missing: built.profile.missingShaders
    };
    if (!req._auto) {
      this.autoDowngradedTo = null;
      this.autoDowngradeReason = null;
    }

    try {
      await this._spawn(built.args);
    } catch (err) {
      /* mpv 很快因单条线路失败退出时，交给 _onExit 的候选切换逻辑，
       * 不要立刻让 Web 端判定“本机播放器不可用”并回退网页播放。 */
      if (err && err.exitCode != null && this._candidateIndex + 1 < this._candidateUrls.length) {
        return this.status();
      }
      throw err;
    }
    if (req._auto) {
      this.autoDowngradedTo = profileName;
      this.autoDowngradeReason = req.autoDowngradeReason || this.autoDowngradeReason;
    }
    return this.status();
  }

  _spawn(args) {
    const self = this;
    return new Promise(function (resolve, reject) {
      let child;
      try {
        child = spawn(self.options.mpvPath || 'mpv', args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: false
        });
      } catch (e) {
        self.lastError = e.message;
        reject(e);
        return;
      }

      self.child = child;
      self.startedAt = Date.now();
      self._stopping = false;

      let settled = false;
      let spawnTimer = null;
      function ok() {
        if (settled) return;
        settled = true;
        clearTimeout(spawnTimer);
        resolve();
      }
      function fail(err) {
        if (settled) return;
        settled = true;
        clearTimeout(spawnTimer);
        self.lastError = err.message;
        reject(err);
      }

      self._wireOutput(child);

      child.once('spawn', function () {
        // 给 mpv 一点时间暴露“启动即失败”（如 vo 不存在）
        spawnTimer = setTimeout(ok, 350);
      });
      child.once('error', function (err) {
        fail(err);
        self._onExit(null, null);
      });
      child.once('exit', function (code, signal) {
        if (!settled) {
          const err = new Error('mpv 启动失败（code=' + code +
            (signal ? ', signal=' + signal : '') + '）');
          err.exitCode = code;
          fail(err);
        }
        self._onExit(code, signal);
      });
    });
  }

  _wireOutput(child) {
    const self = this;
    function onData(chunk) {
      self._buffer += chunk.toString('utf8');
      if (self._buffer.length > 65536) {
        self._buffer = self._buffer.slice(-32768);
      }
      const parts = self._buffer.split(/\r\n|\n|\r/);
      self._buffer = parts.pop() || '';
      parts.forEach(function (line) {
        if (self.options.verbose && line.indexOf(STATUS_BEGIN) < 0) {
          console.log('[mpv] ' + stripAnsi(line));
        }
        const stats = parseStatusLine(line);
        if (stats) self._onStats(stats);
      });
    }
    if (child.stdout) child.stdout.on('data', onData);
    if (child.stderr) child.stderr.on('data', onData);
  }

  _onStats(stats) {
    this.lastStats = stats;
    this.emit('stats', stats);
    if (!this.child || !this.autoDowngrade || this._downgrading) return;
    if (!this.startedAt || Date.now() - this.startedAt < 6000) return;
    if (stats.drop == null) return;

    this._dropSamples.push({
      t: Date.now(),
      drop: stats.drop,
      vfps: stats.vfps,
      cfps: stats.cfps
    });
    while (this._dropSamples.length > 8) this._dropSamples.shift();
    if (this._dropSamples.length < 4) return;

    const first = this._dropSamples[0];
    const last = this._dropSamples[this._dropSamples.length - 1];
    const dt = (last.t - first.t) / 1000;
    if (dt < 3) return;
    const delta = last.drop - first.drop;
    if (delta < 0) return;
    const fps = last.cfps || last.vfps || 30;
    const threshold = Math.max(12, fps * dt * 0.06);

    if (delta > threshold) {
      const next = DOWNGRADE_MAP[this.profile];
      if (!next) return;
      const previous = this.profile;
      const reason = '丢帧 ' + delta + ' 帧 / ' + dt.toFixed(1) + 's';
      const req = Object.assign({}, this.lastRequest, {
        profile: next,
        _auto: true,
        _lineRetry: true,
        autoDowngradeReason: reason
      });
      this._downgrading = true;
      const self = this;
      this.play(req).then(function () {
        self._downgrading = false;
        self.emit('downgrade', { from: previous, to: self.profile, reason: reason });
        console.log('[mpv-core] 自动降档 -> ' + next + '（' + reason + '）');
      }).catch(function (err) {
        self._downgrading = false;
        self.lastError = '自动降档失败：' + err.message;
        console.error('[mpv-core] ' + self.lastError);
      });
    }
  }

  _onExit(code, signal) {
    const wasStopping = this._stopping;
    this.child = null;
    this.startedAt = null;
    if (!wasStopping) {
      if (code && code !== 0) {
        this.lastError = 'mpv 退出，code=' + code;
      } else if (signal) {
        this.lastError = 'mpv 被信号终止：' + signal;
      }
    }
    this.emit('exit', { code: code, signal: signal, stopping: wasStopping });
    if (!wasStopping && code && code !== 0 && !this._downgrading &&
        !this._failoverPending && this._candidateIndex + 1 < this._candidateUrls.length) {
      this._scheduleFailover(code);
    }
  }

  _scheduleFailover(code) {
    if (this._failoverPending || this._candidateIndex + 1 >= this._candidateUrls.length) return;
    const self = this;
    this._failoverPending = true;
    const failedIndex = this._candidateIndex + 1;
    console.log('[mpv-core] 线路失败（mpv code=' + code + '），切换第 ' +
      (failedIndex + 1) + '/' + this._candidateUrls.length + ' 条');
    this._failoverTimer = setTimeout(function () {
      self._failoverTimer = null;
      if (self._stopping || !self.lastRequest) {
        self._failoverPending = false;
        return;
      }
      self._candidateIndex++;
      const nextUrl = self._candidateUrls[self._candidateIndex];
      const req = Object.assign({}, self.lastRequest, {
        url: nextUrl,
        _lineRetry: true
      });
      self.play(req).then(function () {
        self._failoverPending = false;
      }).catch(function (err) {
        self._failoverPending = false;
        self.lastError = '线路切换失败：' + err.message;
        console.error('[mpv-core] ' + self.lastError);
        if (!self._stopping && self._candidateIndex + 1 < self._candidateUrls.length) {
          self._scheduleFailover(1);
        }
      });
    }, 150);
  }

  async stop() {
    const child = this.child;
    this._stopping = true;
    this._dropSamples = [];
    if (this._failoverTimer) {
      clearTimeout(this._failoverTimer);
      this._failoverTimer = null;
    }
    this._failoverPending = false;
    if (!child) {
      this._stopping = false;
      return;
    }
    const exited = new Promise(function (resolve) {
      child.once('exit', resolve);
    });
    try {
      child.kill('SIGTERM');
    } catch (e) { /* ignore */ }
    const killTimer = setTimeout(function () {
      try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
    }, 1200);
    await Promise.race([
      exited,
      new Promise(function (resolve) { setTimeout(resolve, 1800); })
    ]);
    clearTimeout(killTimer);
    if (this.child === child) this.child = null;
    this._stopping = false;
  }

  async changeProfile(profile) {
    const next = normalizeProfile(profile);
    if (!this.lastRequest) {
      this.profile = next;
      return this.status();
    }
    const req = Object.assign({}, this.lastRequest, {
      profile: next,
      _auto: false,
      _lineRetry: true
    });
    return this.play(req);
  }

  setAutoDowngrade(enabled) {
    this.autoDowngrade = !!enabled;
    if (this.lastRequest) this.lastRequest.autoDowngrade = this.autoDowngrade;
    if (!this.autoDowngrade) this._dropSamples = [];
    return this.status();
  }

  status() {
    const s = this.lastStats || {};
    return {
      ok: true,
      running: !!this.child,
      pid: this.child ? this.child.pid : null,
      profile: this.profile,
      profileLabel: PROFILE_LABELS[this.profile] || this.profile,
      autoDowngrade: this.autoDowngrade,
      autoDowngradedTo: this.autoDowngradedTo,
      autoDowngradeReason: this.autoDowngradeReason,
      startedAt: this.startedAt,
      elapsedSec: this.startedAt
        ? Math.round((Date.now() - this.startedAt) / 1000)
        : null,
      title: this.lastRequest ? this.lastRequest.title : null,
      platform: this.lastRequest ? this.lastRequest.platform : null,
      roomId: this.lastRequest ? this.lastRequest.roomId : null,
      line: this._candidateUrls.length ? this._candidateIndex + 1 : 0,
      lineCount: this._candidateUrls.length,
      lineUrl: this.lastRequest ? this.lastRequest.url : '',
      shaders: this.shaderInfo,
      last: {
        time: s.time == null ? null : s.time,
        drop: s.drop == null ? null : s.drop,
        decoderDrop: s.decoderDrop == null ? null : s.decoderDrop,
        vfps: s.vfps == null ? null : s.vfps,
        cfps: s.cfps == null ? null : s.cfps,
        dfps: s.dfps == null ? null : s.dfps,
        width: s.width == null ? null : s.width,
        height: s.height == null ? null : s.height,
        hwdec: s.hwdec || '',
        idle: !!s.idle,
        cache: s.cache == null ? null : s.cache,
        speed: s.speed == null ? null : s.speed
      },
      lastError: this.lastError
    };
  }
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res, statusCode, body) {
  const text = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text)
  });
  res.end(text);
}

function readJson(req) {
  return new Promise(function (resolve, reject) {
    let size = 0;
    const chunks = [];
    req.on('data', function (chunk) {
      size += chunk.length;
      if (size > 64 * 1024) {
        const err = new Error('请求体过大');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', function () {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        const err = new Error('JSON 格式不正确');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function createServer(session, options) {
  const opts = options || {};
  const shaderDirs = opts.shaderDirs || [];
  const shaderMap = opts.shaderMap || {};
  const mpvInfo = opts.mpvInfo || { path: 'mpv', available: false, version: '' };

  return http.createServer(function (req, res) {
    setCorsHeaders(res);
    const u = new URL(req.url || '/', 'http://localhost');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    async function handle() {
      if (req.method === 'GET' && u.pathname === '/health') {
        return sendJson(res, 200, {
          ok: true,
          name: 'livehub-mpv-core',
          version: VERSION,
          mpv: mpvInfo,
          defaultProfile: opts.profile || DEFAULT_PROFILE,
          shaderDirs: shaderDirs,
          shaders: Object.keys(shaderMap)
        });
      }

      if (req.method === 'GET' && u.pathname === '/profiles') {
        const profiles = Object.keys(PROFILE_BASE).map(function (name) {
          const p = resolveProfile(name, shaderMap);
          return {
            name: name,
            label: p.label,
            shaders: p.shaderNames,
            missingShaders: p.missingShaders,
            interruptive: true
          };
        });
        return sendJson(res, 200, {
          ok: true,
          defaultProfile: opts.profile || DEFAULT_PROFILE,
          profiles: profiles,
          shaders: Object.keys(shaderMap)
        });
      }

      if (req.method === 'GET' && u.pathname === '/status') {
        return sendJson(res, 200, session.status());
      }

      if (req.method === 'POST' && u.pathname === '/play') {
        const body = await readJson(req);
        const status = await session.play(body);
        return sendJson(res, 200, status);
      }

      if (req.method === 'POST' && u.pathname === '/profile') {
        const body = await readJson(req);
        if (!body.profile || !PROFILE_BASE[body.profile]) {
          const err = new Error('未知画质档位：' + (body.profile || ''));
          err.statusCode = 400;
          throw err;
        }
        const status = await session.changeProfile(body.profile);
        return sendJson(res, 200, status);
      }

      if (req.method === 'POST' && u.pathname === '/auto-downgrade') {
        const body = await readJson(req);
        if (typeof body.enabled !== 'boolean') {
          const err = new Error('enabled 必须是布尔值');
          err.statusCode = 400;
          throw err;
        }
        return sendJson(res, 200, session.setAutoDowngrade(body.enabled));
      }

      if (req.method === 'POST' && u.pathname === '/stop') {
        await session.stop();
        return sendJson(res, 200, session.status());
      }

      if (req.method === 'POST' && u.pathname === '/quit') {
        await session.stop();
        sendJson(res, 200, { ok: true, quitting: true });
        setTimeout(function () {
          try { res.end(); } catch (e) { /* ignore */ }
          process.exit(0);
        }, 120);
        return;
      }

      if (req.method === 'GET' && u.pathname === '/') {
        return sendJson(res, 200, {
          ok: true,
          name: 'livehub-mpv-core',
          version: VERSION,
          routes: ['/health', '/profiles', '/status', '/play', '/profile', '/auto-downgrade', '/stop']
        });
      }

      sendJson(res, 404, { ok: false, error: 'not found' });
    }

    handle().catch(function (err) {
      if (res.headersSent) return;
      const code = err.statusCode || 500;
      console.error('[mpv-core] ' + req.method + ' ' + u.pathname + ' -> ' + err.message);
      sendJson(res, code, { ok: false, error: err.message });
    });
  });
}

function checkMpv(mpvPath) {
  const result = spawnSync(mpvPath, ['--version'], {
    encoding: 'utf8',
    timeout: 5000
  });
  if (result.error || result.status !== 0) {
    return {
      path: mpvPath,
      available: false,
      version: '',
      error: result.error ? result.error.message : 'exit ' + result.status
    };
  }
  const first = String(result.stdout || '').split(/\r?\n/)[0] || '';
  return { path: mpvPath, available: true, version: first.trim() };
}

function parseArgs(argv) {
  const opts = {
    port: DEFAULT_PORT,
    host: DEFAULT_HOST,
    mpv: process.env.LIVEHUB_MPV || 'mpv',
    profile: DEFAULT_PROFILE,
    vo: 'gpu-next',
    hwdec: 'auto-safe',
    shaderDirs: [],
    autoDowngrade: true,
    useConfig: false,
    allowFile: false,
    verbose: false,
    extraArgs: [],
    help: false
  };
  const args = argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--port') opts.port = parseInt(args[++i], 10) || DEFAULT_PORT;
    else if (a === '--host') opts.host = args[++i] || DEFAULT_HOST;
    else if (a === '--mpv') opts.mpv = args[++i] || 'mpv';
    else if (a === '--profile') opts.profile = normalizeProfile(args[++i]);
    else if (a === '--vo') opts.vo = args[++i] || 'gpu-next';
    else if (a === '--hwdec') opts.hwdec = args[++i] || 'auto-safe';
    else if (a === '--shader-dir') opts.shaderDirs.push(args[++i]);
    else if (a === '--no-auto-downgrade') opts.autoDowngrade = false;
    else if (a === '--use-config') opts.useConfig = true;
    else if (a === '--allow-file') opts.allowFile = true;
    else if (a === '--verbose' || a === '-v') opts.verbose = true;
    else if (a === '--extra-arg') opts.extraArgs.push(args[++i]);
    else if (a === '--version') {
      console.log(VERSION);
      process.exit(0);
    }
  }
  return opts;
}

function printHelp() {
  console.log([
    'LiveHub 本机媒体核心 ' + VERSION,
    '',
    '用法：node tools/mpv-core.js [选项]',
    '',
    '选项：',
    '  --port <端口>           HTTP 监听端口（默认 8788）',
    '  --host <地址>           监听地址（默认 127.0.0.1）',
    '  --mpv <路径>            mpv 可执行文件（默认环境变量 LIVEHUB_MPV 或 mpv）',
    '  --profile <档位>        默认画质档位：low/balanced/quality/smooth/anime/ultra',
    '  --vo <输出>             mpv 视频输出（默认 gpu-next）',
    '  --hwdec <模式>          硬解模式（默认 auto-safe）',
    '  --shader-dir <目录>     shader 搜索目录，可重复',
    '  --no-auto-downgrade     关闭掉帧自动降档',
    '  --use-config            加载用户 mpv 配置（默认 --no-config）',
    '  --allow-file            允许播放本地 file:// 路径（默认关闭）',
    '  --extra-arg <参数>      追加 mpv 参数，可重复',
    '  --verbose, -v           打印 mpv 日志',
    '  --version               显示版本',
    '  --help, -h              显示帮助',
    '',
    'API：',
    '  GET  /health',
    '  GET  /profiles',
    '  GET  /status',
    '  POST /play    {"url":"...","profile":"balanced","title":"..."}',
    '  POST /profile {"profile":"quality"}',
    '  POST /auto-downgrade {"enabled":true}',
    '  POST /stop',
    ''
  ].join('\n'));
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) {
    printHelp();
    return;
  }

  const shaderDirs = [];
  opts.shaderDirs.forEach(function (dir) { if (dir) shaderDirs.push(path.resolve(dir)); });
  shaderDirs.push(path.join(__dirname, 'shaders'));
  shaderDirs.push(path.join(os.homedir(), '.config', 'mpv', 'shaders'));

  const shaderMap = findShaders(shaderDirs);
  const mpvInfo = checkMpv(opts.mpv);
  if (!mpvInfo.available) {
    console.error('[mpv-core] 警告：无法运行 mpv（' + (mpvInfo.error || opts.mpv) + '）');
  }

  const session = new MpvSession({
    mpvPath: opts.mpv,
    profile: opts.profile,
    autoDowngrade: opts.autoDowngrade,
    vo: opts.vo,
    hwdec: opts.hwdec,
    useConfig: opts.useConfig,
    allowFile: opts.allowFile,
    verbose: opts.verbose,
    shaderMap: shaderMap,
    extraArgs: opts.extraArgs
  });

  const server = createServer(session, {
    profile: opts.profile,
    shaderDirs: shaderDirs,
    shaderMap: shaderMap,
    mpvInfo: mpvInfo
  });

  server.on('error', function (err) {
    if (err.code === 'EADDRINUSE') {
      console.error('[mpv-core] 端口 ' + opts.port + ' 已被占用，请用 --port 换一个端口');
    } else {
      console.error('[mpv-core] 服务器错误：' + err.message);
    }
    process.exit(1);
  });

  server.listen(opts.port, opts.host, function () {
    console.log('[livehub-mpv-core] listening on http://' + opts.host + ':' + opts.port);
    console.log('  mpv:        ' + (mpvInfo.available ? mpvInfo.version : '不可用'));
    console.log('  默认档位:   ' + opts.profile + '（' + PROFILE_LABELS[opts.profile] + '）');
    console.log('  shader 目录: ' + shaderDirs.join(', '));
    console.log('  已发现 shader: ' + (Object.keys(shaderMap).length || '无'));
    console.log('  API:        /health /profiles /status /play /profile /auto-downgrade /stop');
    if (!Object.keys(shaderMap).length) {
      console.log('  提示:       运行 node tools/fetch-shaders.js 下载 FSRCNNX / Anime4K');
    }
  });

  let shuttingDown = false;
  async function shutdown(code) {
    if (shuttingDown) return;
    shuttingDown = true;
    try { await session.stop(); } catch (e) { /* ignore */ }
    server.close(function () { process.exit(code || 0); });
    setTimeout(function () { process.exit(code || 0); }, 1500).unref();
  }
  process.on('SIGINT', function () { shutdown(0); });
  process.on('SIGTERM', function () { shutdown(0); });
}

if (require.main === module) {
  main().catch(function (err) {
    console.error('[mpv-core] 启动失败：' + err.message);
    process.exit(1);
  });
}

module.exports = {
  VERSION,
  PROFILE_BASE,
  PROFILE_LABELS,
  DOWNGRADE_MAP,
  SHADER_FILES,
  ANIME4K_CHAIN,
  STATUS_MSG,
  normalizeProfile,
  parseStatusLine,
  pickStreamUrl,
  pickPlayCandidates,
  buildHeaders,
  findShaders,
  resolveShaderList,
  resolveProfile,
  buildMpvArgs,
  validatePlayRequest,
  MpvSession,
  createServer,
  parseArgs,
  checkMpv
};
