#!/usr/bin/env node
/* ============================================================
 * LiveHub · 本机媒体核心（原生 libmpv 宿主适配层）
 *
 * 职责：
 *   - 启动 native/livehub-player（--control-stdio），通过 JSON Lines 控制；
 *   - 对外暴露与 tools/mpv-core.js 兼容的本地 HTTP API；
 *   - 让现有 Web UI 无需改动即可使用 libmpv render API + OpenGL 窗口；
 *   - 切档直接调用 set-profile，不再重启播放器进程。
 *
 * 默认只在首次播放时拉起原生宿主，空闲时不占用窗口和 GPU。
 * 默认只监听 127.0.0.1，不对外网暴露。
 * ============================================================ */

'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { EventEmitter } = require('events');
const {
  PROFILE_BASE,
  PROFILE_LABELS,
  normalizeProfile,
  findShaders,
  resolveProfile,
  validatePlayRequest,
  pickPlayCandidates
} = require('./mpv-core');

const VERSION = '0.2.0';
const DEFAULT_PORT = 8788;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PROFILE = 'balanced';
const ROOT = path.join(__dirname, '..');
const READY_TIMEOUT_MS = 12000;
const COMMAND_TIMEOUT_MS = 8000;
const STATUS_TIMEOUT_MS = 1200;

function sanitizeOneLine(value, max) {
  return String(value == null ? '' : value)
    .replace(/[\r\n]+/g, ' ')
    .slice(0, max || 300);
}

function validateVolume(volume) {
  if (!Number.isFinite(volume) || volume < 0 || volume > 100) {
    const err = new Error('音量必须是 0 到 100 之间的数字');
    err.statusCode = 400;
    throw err;
  }
}

function raceTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise(function (resolve) {
    timer = setTimeout(function () { resolve(false); }, ms);
  });
  return Promise.race([
    promise.then(function (value) { return value === undefined ? true : value; }),
    timeout
  ]).finally(function () {
    if (timer) clearTimeout(timer);
  });
}

function nativeBinaryNames() {
  const exe = process.platform === 'win32' ? 'livehub-player.exe' : 'livehub-player';
  const names = [process.env.LIVEHUB_NATIVE_BIN, path.join(ROOT, 'bin', exe)];
  if (process.env.CARGO_TARGET_DIR) {
    const targetDir = path.resolve(ROOT, process.env.CARGO_TARGET_DIR);
    names.push(path.join(targetDir, 'release', exe));
    names.push(path.join(targetDir, 'debug', exe));
  }
  names.push(
    path.join(ROOT, 'native', 'livehub-player', 'target', 'release', exe),
    path.join(ROOT, 'native', 'livehub-player', 'target', 'debug', exe)
  );
  return names.filter(Boolean);
}

function inspectBinary(binaryPath) {
  try {
    const result = spawnSync(binaryPath, ['--version'], {
      encoding: 'utf8',
      timeout: 4000
    });
    if (result.status === 0 && String(result.stdout || '').trim()) {
      const first = String(result.stdout || '').split(/\r?\n/)[0] || '';
      return {
        path: binaryPath,
        available: true,
        version: first.trim()
      };
    }
    if (result.error || result.status !== 0) {
      return {
        path: binaryPath,
        available: false,
        version: '',
        error: result.error ? result.error.message : 'exit ' + result.status
      };
    }
    return { path: binaryPath, available: false, version: '', error: '无版本输出' };
  } catch (err) {
    return { path: binaryPath, available: false, version: '', error: err.message };
  }
}

function resolveNativeBinary(override) {
  if (override) {
    const info = inspectBinary(override);
    if (info.available) return info;
    return {
      path: override,
      available: false,
      version: '',
      error: '指定的原生播放器不可用：' + override +
        (info.error ? '（' + info.error + '）' : '')
    };
  }
  const checked = [];
  const candidates = nativeBinaryNames();
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    const hasSeparator = candidate.indexOf('/') >= 0 || candidate.indexOf('\\') >= 0;
    if (hasSeparator && !fs.existsSync(candidate)) {
      checked.push(candidate);
      continue;
    }
    const info = inspectBinary(candidate);
    if (info.available) return info;
    checked.push(candidate + (info.error ? ' (' + info.error + ')' : ''));
  }
  const fallback = 'livehub-player';
  const fallbackInfo = inspectBinary(fallback);
  if (fallbackInfo.available) return fallbackInfo;
  return {
    path: 'livehub-player',
    available: false,
    version: '',
    error: '未找到 livehub-player，请运行 npm start 自动构建或 npm run native:build（已检查：' +
      checked.concat(fallback).join(', ') + '）'
  };
}

class NativeSession extends EventEmitter {
  constructor(options) {
    super();
    this.options = Object.assign({}, options || {});
    this.binary = this.options.binary || 'livehub-player';
    this.profile = normalizeProfile(this.options.profile || DEFAULT_PROFILE);
    this.autoDowngrade = this.options.autoDowngrade !== false;
    this.shaderMap = this.options.shaderMap || {};
    this.desktop = !!this.options.desktop;
    this.uiUrl = this.options.uiUrl || '';
    this.child = null;
    this._alive = false;
    this._ready = false;
    this._closing = false;
    this._ended = true;
    this._buffer = '';
    this._stderrTail = [];
    this._crashEvents = [];
    this._nextId = 1;
    this._pending = new Map();
    this._spawnPromise = null;
    this._statusInFlight = null;
    this._queue = Promise.resolve();
    this._spawnImpl = this.options.spawnImpl || spawn;
    this.lastRequest = null;
    this.lastStatus = null;
    this.autoDowngradedTo = null;
    this.autoDowngradeReason = null;
    this.lastError = null;
    this.startedAt = null;
    this._lastLine = 0;
    this._lastLineCount = 0;
    this.danmuConfig = null;
    this.shaderInfo = this._shaderInfoFor(this.profile);
  }

  _shaderInfoFor(profile) {
    const resolved = resolveProfile(profile, this.shaderMap);
    return {
      requested: resolved.shaderNames.slice(),
      found: resolved.shaderNames.slice(),
      missing: resolved.missingShaders.slice()
    };
  }

  _applyShaderInfo(shaderNames, missingShaders) {
    const found = Array.isArray(shaderNames) ? shaderNames.slice() : [];
    const missing = Array.isArray(missingShaders) ? missingShaders.slice() : [];
    this.shaderInfo = {
      requested: found.slice(),
      found: found,
      missing: missing
    };
  }

  _hostArgs() {
    const opts = this.options;
    const args = [
      '--control-stdio',
      '--profile', this.profile,
      '--hwdec', opts.hwdec || 'auto-safe'
    ];
    if (opts.headless) args.push('--headless');
    if (opts.autoDowngrade === false) args.push('--no-auto-downgrade');
    if (opts.useConfig) args.push('--use-config');
    if (opts.verbose) args.push('--verbose');
    (opts.shaderDirs || []).forEach(function (dir) {
      if (dir) args.push('--shader-dir', dir);
    });
    if (opts.userAgent) args.push('--user-agent', opts.userAgent);
    if (opts.desktop) {
      args.push('--embed');
      if (opts.uiUrl) args.push('--ui-url', opts.uiUrl);
    }
    return args;
  }

  _startHost() {
    if (this._alive) return this._spawnPromise || Promise.resolve();
    if (this._spawnPromise) return this._spawnPromise;
    const self = this;
    this._closing = false;
    this._ready = false;
    this._buffer = '';
    this._stderrTail = [];
    const readyPromise = new Promise(function (resolve, reject) {
      let settled = false;
      let child;
      try {
        child = self._spawnImpl(self.binary, self._hostArgs(), {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: false
        });
      } catch (err) {
        self.lastError = err.message;
        reject(err);
        return;
      }

      self.child = child;
      self._alive = true;
      let readyTimer = null;

      function cleanupReady() {
        if (readyTimer) clearTimeout(readyTimer);
        readyTimer = null;
      }

      function fail(err) {
        if (settled) return;
        settled = true;
        cleanupReady();
        self.lastError = err.message;
        self._spawnPromise = null;
        reject(err);
      }

      self._readyResolver = function () {
        if (settled) return;
        settled = true;
        cleanupReady();
        self._ready = true;
        resolve();
      };
      self._readyRejecter = fail;

      readyTimer = setTimeout(function () {
        fail(new Error('原生播放器启动超时（未收到 ready 事件）'));
        try { child.kill('SIGTERM'); } catch (e) { /* ignore */ }
      }, READY_TIMEOUT_MS);

      child.once('error', function (err) {
        fail(err);
        self._handleExit(null, null, err);
      });
      child.once('exit', function (code, signal) {
        if (!settled) {
          const tail = self._stderrTail.length ? '：' + self._stderrTail.join(' | ') : '';
          fail(new Error('原生播放器启动失败（code=' + code +
            (signal ? ', signal=' + signal : '') + '）' + tail));
        }
        self._handleExit(code, signal, null);
      });
      if (child.stdin && child.stdin.on) {
        child.stdin.on('error', function (err) {
          if (self.options.verbose) console.error('[native-core] stdin 错误：' + err.message);
        });
      }
      self._wireOutput(child);
    });
    this._spawnPromise = readyPromise;
    readyPromise.catch(function () {
      if (self._spawnPromise === readyPromise) self._spawnPromise = null;
    });
    return readyPromise;
  }

  startHost() {
    return this._startHost();
  }

  _wireOutput(child) {
    const self = this;
    if (child.stdout && child.stdout.on) {
      child.stdout.on('data', function (chunk) {
        self._buffer += chunk.toString('utf8');
        if (self._buffer.length > 262144) {
          self._buffer = self._buffer.slice(-131072);
        }
        const lines = self._buffer.split(/\r?\n/);
        self._buffer = lines.pop() || '';
        lines.forEach(function (line) { self._handleStdoutLine(line); });
      });
      child.stdout.on('error', function () { /* exit 处理会收口 */ });
    }
    if (child.stderr && child.stderr.on) {
      let buffer = '';
      child.stderr.on('data', function (chunk) {
        buffer += chunk.toString('utf8');
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        lines.forEach(function (line) {
          if (!line) return;
          self._stderrTail.push(line);
          if (self._stderrTail.length > 40) self._stderrTail.shift();
          if (self.options.verbose) console.error('[native] ' + line);
        });
      });
      child.stderr.on('error', function () { /* exit 处理会收口 */ });
    }
  }

  _handleStdoutLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch (err) {
      if (this.options.verbose) {
        console.error('[native-core] 忽略非 JSON 输出：' + trimmed.slice(0, 160));
      }
      return;
    }
    if (!event || typeof event !== 'object') return;
    if (event.type === 'ready') {
      if (this._readyResolver) this._readyResolver();
      return;
    }
    if (event.type === 'ack') {
      this._resolvePending(event.id, event.ok !== false ? null :
        new Error(event.error || '原生播放器命令失败'), event.ok !== false ? event : null);
      return;
    }
    if (event.type === 'status') {
      if (event.status) this.lastStatus = event.status;
      this._resolvePending(event.id, null, event);
      return;
    }
    if (event.type === 'error') {
      const error = new Error(event.message || '原生播放器协议错误');
      if (event.id != null) this._resolvePending(event.id, error, null);
      else this.lastError = error.message;
      return;
    }
    if (event.type === 'pong') {
      this._resolvePending(event.id, null, event);
      return;
    }
    this._applyEvent(event);
  }

  _applyEvent(event) {
    if (event.type === 'profile_changed') {
      this.profile = normalizeProfile(event.profile || this.profile);
      this._applyShaderInfo(event.shaders, event.missing_shaders);
      return;
    }
    if (event.type === 'auto_downgrade_changed') {
      this.autoDowngrade = !!event.enabled;
      return;
    }
    if (event.type === 'playback_started') {
      this.startedAt = Date.now();
      this._ended = false;
      this.lastError = null;
      this._lastLine = event.line || 1;
      this._lastLineCount = event.line_count || this._lastLineCount;
      this.emit('playback_started', event);
      return;
    }
    if (event.type === 'failover') {
      this._lastLine = event.line || this._lastLine;
      this._lastLineCount = event.line_count || this._lastLineCount;
      if (this.options.verbose) {
        console.error('[native-core] 线路切换：' + (event.reason || '') +
          ' -> ' + this._lastLine + '/' + this._lastLineCount);
      }
      this.emit('failover', event);
      return;
    }
    if (event.type === 'auto_downgrade') {
      this.profile = normalizeProfile(event.to || this.profile);
      this.autoDowngradedTo = this.profile;
      this.autoDowngradeReason = event.reason || '掉帧';
      this.shaderInfo = this._shaderInfoFor(this.profile);
      if (this.lastRequest) this.lastRequest.profile = this.profile;
      this.emit('auto_downgrade', event);
      return;
    }
    if (event.type === 'playback_ended') {
      this._ended = true;
      if (event.reason && /(失败|错误)/.test(event.reason)) {
        this.lastError = event.reason;
      }
      this.emit('playback_ended', event);
      return;
    }
    if (event.type === 'state') {
      if (this.lastStatus) {
        this.lastStatus.paused = !!event.paused;
        this.lastStatus.muted = !!event.muted;
        this.lastStatus.volume = event.volume;
      }
      return;
    }
    if (event.type === 'stopped') {
      this._ended = true;
      if (this.lastStatus) {
        this.lastStatus.running = false;
        this.lastStatus.idle = true;
      }
      this.emit('stopped', event);
      return;
    }
  }

  _resolvePending(id, error, value) {
    if (id == null) return;
    const key = String(id);
    const pending = this._pending.get(key);
    if (!pending) return;
    this._pending.delete(key);
    if (pending.timer) clearTimeout(pending.timer);
    if (error) pending.reject(error);
    else pending.resolve(value);
  }

  _sendFireAndForget(payload) {
    if (!this._alive || !this._ready || !this.child || !this.child.stdin) return false;
    try {
      this.child.stdin.write(JSON.stringify(payload) + '\n');
      return true;
    } catch (err) {
      return false;
    }
  }

  pushDanmu(items) {
    if (!Array.isArray(items) || !items.length) return { ok: true, sent: 0 };
    const clean = [];
    for (let i = 0; i < items.length && clean.length < 40; i++) {
      const entry = items[i];
      if (!entry || entry.text == null) continue;
      const text = sanitizeOneLine(entry.text, 120).trim();
      if (!text) continue;
      clean.push({
        text: text,
        color: entry.color != null ? String(entry.color) : undefined
      });
    }
    if (!clean.length) return { ok: true, sent: 0 };
    const sent = this._sendFireAndForget({ type: 'danmu', items: clean });
    return { ok: true, sent: sent ? clean.length : 0 };
  }

  setDanmuConfig(config) {
    const cfg = Object.assign({}, config || {});
    const payload = { type: 'danmu-config' };
    if (typeof cfg.enabled === 'boolean') payload.enabled = cfg.enabled;
    if (Number.isFinite(Number(cfg.fontSize))) payload.fontSize = Number(cfg.fontSize);
    if (Number.isFinite(Number(cfg.area))) payload.area = Number(cfg.area);
    if (Number.isFinite(Number(cfg.speed))) payload.speed = Number(cfg.speed);
    if (Number.isFinite(Number(cfg.maxOnScreen))) payload.maxOnScreen = Math.round(Number(cfg.maxOnScreen));
    if (Number.isFinite(Number(cfg.opacity))) payload.opacity = Number(cfg.opacity);
    this.danmuConfig = Object.assign({}, this.danmuConfig || {}, payload);
    this._sendFireAndForget(payload);
    return { ok: true };
  }

  clearDanmu() {
    this._sendFireAndForget({ type: 'danmu-clear' });
    return { ok: true };
  }

  _send(payload, timeoutMs) {
    if (!this._alive || !this.child || !this.child.stdin) {
      return Promise.reject(new Error('原生播放器未启动'));
    }
    const self = this;
    const id = 'n' + (this._nextId++);
    const command = Object.assign({ id: id }, payload);
    const timeout = timeoutMs || COMMAND_TIMEOUT_MS;
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () {
        self._pending.delete(id);
        reject(new Error('原生播放器响应超时：' + String(payload.type || 'unknown')));
      }, timeout);
      self._pending.set(id, { resolve: resolve, reject: reject, timer: timer });
      try {
        self.child.stdin.write(JSON.stringify(command) + '\n', function (err) {
          if (err) self._resolvePending(id, err, null);
        });
      } catch (err) {
        self._resolvePending(id, err, null);
      }
    });
  }

  _handleExit(code, signal, error) {
    const child = this.child;
    const ready = this._ready;
    this._alive = false;
    this._ready = false;
    this.child = null;
    this._spawnPromise = null;
    this._ended = true;
    this._readyResolver = null;
    this._readyRejecter = null;
    this._pending.forEach(function (pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error('原生播放器已退出'));
    });
    this._pending.clear();
    if (this.lastStatus) {
      this.lastStatus.running = false;
      this.lastStatus.idle = true;
    }
    if (!this._closing && !error && (code !== 0 || signal)) {
      this.lastError = '原生播放器退出（code=' + code +
        (signal ? ', signal=' + signal : '') + '）';
      this._crashEvents.push({
        at: new Date().toISOString(),
        code: code,
        signal: signal,
        message: this.lastError
      });
      if (this._crashEvents.length > 12) this._crashEvents.shift();
    }
    if (child) this.emit('exit', { code: code, signal: signal, ready: ready });
  }

  _queueTask(fn) {
    const run = this._queue.then(fn, fn);
    this._queue = run.then(function () {}, function () {});
    return run;
  }

  _waitReady() {
    if (this._alive && this._ready) return Promise.resolve();
    return this._startHost().then(function () { return undefined; });
  }

  async _shutdownHost() {
    const child = this.child;
    if (!child) return;
    this._closing = true;
    const exited = new Promise(function (resolve) {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once('exit', function () { resolve(); });
    });
    if (this._alive && this._ready) {
      try { await this._send({ type: 'quit' }, 600); } catch (e) { /* ignore */ }
    } else if (child.stdin) {
      try { child.stdin.end(); } catch (e) { /* ignore */ }
    }
    let exitedInTime = await raceTimeout(exited, 900);
    if (!exitedInTime) {
      try { child.kill('SIGTERM'); } catch (e) { /* ignore */ }
      exitedInTime = await raceTimeout(exited, 900);
    }
    if (!exitedInTime) {
      try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
      await raceTimeout(exited, 500);
    }
    this._closing = false;
  }

  async refreshStatus(timeoutMs) {
    if (!this._alive || !this._ready) return this.status();
    if (this._statusInFlight) {
      try { await this._statusInFlight; } catch (e) { /* ignore */ }
      return this.status();
    }
    const self = this;
    this._statusInFlight = this._send({ type: 'status' }, timeoutMs || STATUS_TIMEOUT_MS)
      .catch(function () { return null; })
      .finally(function () { self._statusInFlight = null; });
    await this._statusInFlight;
    return this.status();
  }

  play(request) {
    const self = this;
    return this._queueTask(function () { return self._playNow(request); });
  }

  async _playNow(request) {
    const req = Object.assign({}, request || {});
    if (req.volume !== undefined) validateVolume(req.volume);
    const candidates = pickPlayCandidates(req);
    if (!req.url && candidates.length) req.url = candidates[0];
    validatePlayRequest(req, { allowFile: !!this.options.allowFile });
    if (!candidates.length) {
      const err = new Error('缺少 url');
      err.statusCode = 400;
      throw err;
    }

    const profileName = normalizeProfile(req.profile || this.profile);
    const autoDowngrade = req.autoDowngrade !== false;
    const title = sanitizeOneLine(req.title || ('直播间 ' + (req.roomId || '')), 120);
    const requestMeta = {
      url: candidates[0],
      urls: candidates,
      title: title,
      platform: sanitizeOneLine(req.platform || '', 32).trim(),
      roomId: sanitizeOneLine(req.roomId || '', 120).trim(),
      profile: profileName,
      cookie: String(req.cookie || ''),
      userAgent: sanitizeOneLine(req.userAgent || '', 500).trim(),
      referer: sanitizeOneLine(req.referer || '', 500).trim(),
      autoDowngrade: autoDowngrade
    };

    try {
      await this._waitReady();
    } catch (err) {
      err.statusCode = err.statusCode || 503;
      throw err;
    }

    if (req.volume !== undefined) {
      await this._send({ type: 'set-volume', volume: req.volume });
    }
    if (this.danmuConfig) {
      this._sendFireAndForget(this.danmuConfig);
    }

    this.lastRequest = requestMeta;
    this.profile = profileName;
    this.autoDowngrade = autoDowngrade;
    this.autoDowngradedTo = null;
    this.autoDowngradeReason = null;
    this.lastError = null;
    this.lastStatus = null;
    this.startedAt = Date.now();
    this._ended = false;
    this._lastLine = 1;
    this._lastLineCount = candidates.length;
    this.shaderInfo = this._shaderInfoFor(profileName);

    await this._send({
      type: 'play',
      urls: candidates,
      title: title,
      profile: profileName,
      platform: requestMeta.platform,
      roomId: requestMeta.roomId,
      cookie: requestMeta.cookie,
      referer: requestMeta.referer,
      userAgent: requestMeta.userAgent,
      autoDowngrade: autoDowngrade
    }, 10000);
    return this.refreshStatus(1500);
  }

  changeProfile(profile) {
    const self = this;
    return this._queueTask(function () { return self._changeProfileNow(profile); });
  }

  setVolume(volume) {
    return this._queueTask(async () => {
      validateVolume(volume);
      if (!this._alive || !this._ready) {
        const err = new Error('原生播放器未就绪');
        err.statusCode = 409;
        throw err;
      }
      await this._send({ type: 'set-volume', volume: volume });
      return { ok: true, volume: volume };
    });
  }

  async _changeProfileNow(profile) {
    if (!PROFILE_BASE[profile]) {
      const err = new Error('未知画质档位：' + (profile || ''));
      err.statusCode = 400;
      throw err;
    }
    const next = normalizeProfile(profile);
    if (!this._alive || !this._ready) {
      this.profile = next;
      this.autoDowngradedTo = null;
      this.autoDowngradeReason = null;
      this.shaderInfo = this._shaderInfoFor(next);
      return this.status();
    }
    await this._send({ type: 'set-profile', profile: next });
    this.profile = next;
    this.autoDowngradedTo = null;
    this.autoDowngradeReason = null;
    this.shaderInfo = this._shaderInfoFor(next);
    if (this.lastRequest) this.lastRequest.profile = next;
    return this.refreshStatus(1500);
  }

  setAutoDowngrade(enabled) {
    const self = this;
    return this._queueTask(function () {
      return self._setAutoDowngradeNow(enabled);
    });
  }

  async _setAutoDowngradeNow(enabled) {
    this.autoDowngrade = !!enabled;
    if (this.lastRequest) this.lastRequest.autoDowngrade = this.autoDowngrade;
    if (this._alive && this._ready) {
      await this._send({ type: 'set-auto-downgrade', enabled: this.autoDowngrade });
    }
    return this.status();
  }

  stop(force) {
    const self = this;
    return this._queueTask(function () { return self._stopNow(force); });
  }

  async _stopNow(force) {
    if (!this._alive) {
      this._ended = true;
      return this.status();
    }
    if (this._alive && this._ready) {
      try {
        await this._send({ type: 'stop' }, 1200);
      } catch (e) { /* 退出流程继续 */ }
    }
    this._ended = true;
    if (this.desktop && !force) {
      if (this.lastStatus) {
        this.lastStatus.running = false;
        this.lastStatus.idle = true;
      }
      return this.status();
    }
    await this._shutdownHost();
    return this.status();
  }

  diagnostics() {
    const status = this.status();
    const sanitizeLine = function (line) {
      return String(line || '')
        .replace(/(SESSDATA|Cookie|Authorization)\s*[:=]\s*[^\s;,&"']+/gi, '$1=[REDACTED]')
        .slice(0, 300);
    };
    return {
      ok: true,
      version: VERSION,
      backend: 'libmpv-native',
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      desktop: this.desktop,
      alive: this._alive,
      ready: this._ready,
      profile: this.profile,
      autoDowngrade: this.autoDowngrade,
      shaders: this.shaderInfo,
      lastError: this.lastError ? sanitizeLine(this.lastError) : null,
      crashEvents: this._crashEvents.slice(),
      stderrTail: this._stderrTail.map(sanitizeLine),
      status: {
        running: status.running,
        profile: status.profile,
        platform: status.platform,
        line: status.line,
        lineCount: status.lineCount,
        last: status.last
      }
    };
  }

  status() {
    const s = this.lastStatus || {};
    const req = this.lastRequest;
    const line = s.line || this._lastLine || (req ? 1 : 0);
    const lineCount = s.lineCount || this._lastLineCount ||
      (req && req.urls ? req.urls.length : 0);
    let lineUrl = '';
    if (req) {
      if (line > 0 && req.urls && req.urls[line - 1]) lineUrl = req.urls[line - 1];
      else lineUrl = req.url || '';
    }
    const aliveAndPlaying = this._alive && !this._ended;
    const running = aliveAndPlaying && (s.running != null ? !!s.running : !!req);
    return {
      ok: true,
      backend: 'libmpv-native',
      running: running,
      pid: this.child ? this.child.pid : null,
      profile: this.profile,
      profileLabel: PROFILE_LABELS[this.profile] || this.profile,
      autoDowngrade: this.autoDowngrade,
      autoDowngradedTo: this.autoDowngradedTo,
      autoDowngradeReason: this.autoDowngradeReason,
      startedAt: this.startedAt,
      elapsedSec: this.startedAt && running
        ? Math.round((Date.now() - this.startedAt) / 1000)
        : null,
      title: req ? req.title : (s.title || null),
      platform: req ? req.platform : null,
      roomId: req ? req.roomId : null,
      line: line,
      lineCount: lineCount,
      lineUrl: lineUrl,
      shaders: this.shaderInfo,
      last: {
        time: s.time == null ? null : s.time,
        drop: s.drop == null ? null : s.drop,
        decoderDrop: s.decoderDrop == null ? null : s.decoderDrop,
        vfps: s.vfps == null ? null : s.vfps,
        cfps: s.cfps == null ? null : s.cfps,
        dfps: s.dfps == null ? null : s.dfps,
        renderFps: s.renderFps == null ? null : s.renderFps,
        width: s.width == null ? null : s.width,
        height: s.height == null ? null : s.height,
        renderWidth: s.renderWidth == null ? null : s.renderWidth,
        renderHeight: s.renderHeight == null ? null : s.renderHeight,
        interpolation: !!s.interpolation,
        interpolationActive: !!s.interpolationActive,
        tscale: s.tscale || '',
        scale: s.scale || '',
        videoSync: s.videoSync || '',
        hwdec: s.hwdec || '',
        videoCodec: s.videoCodec || '',
        audioCodec: s.audioCodec || '',
        videoBitrate: s.videoBitrate == null ? null : s.videoBitrate,
        idle: s.idle == null ? !running : !!s.idle,
        cache: s.cache == null ? null : s.cache,
        playbackSpeed: s.playbackSpeed == null ? null : s.playbackSpeed,
        speed: s.speed == null ? null : s.speed
      },
      paused: !!s.paused,
      muted: !!s.muted,
      volume: s.volume == null ? 100 : s.volume,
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
  const nativeInfo = opts.nativeInfo || {
    path: 'livehub-player',
    available: false,
    version: '',
    error: '未检测到原生播放器'
  };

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
        if (!nativeInfo.available) {
          return sendJson(res, 503, {
            ok: false,
            name: 'livehub-native-core',
            version: VERSION,
            backend: 'libmpv-native',
            desktop: !!opts.desktop,
            uiUrl: opts.uiUrl || null,
            error: nativeInfo.error || '原生播放器不可用'
          });
        }
        return sendJson(res, 200, {
          ok: true,
          name: 'livehub-native-core',
          version: VERSION,
          backend: 'libmpv-native',
          capabilities: { nativeDanmu: true },
          mpv: nativeInfo,
          desktop: !!opts.desktop,
          uiUrl: opts.uiUrl || null,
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
            interruptive: false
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
        const status = typeof session.refreshStatus === 'function'
          ? await session.refreshStatus()
          : session.status();
        return sendJson(res, 200, status);
      }

      if (req.method === 'GET' && u.pathname === '/diagnostics') {
        const diag = typeof session.diagnostics === 'function'
          ? session.diagnostics()
          : { ok: true, status: session.status() };
        return sendJson(res, 200, diag);
      }

      if (req.method === 'POST' && u.pathname === '/play') {
        if (!nativeInfo.available) {
          const err = new Error(nativeInfo.error || '原生播放器不可用');
          err.statusCode = 503;
          throw err;
        }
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

      if (req.method === 'POST' && u.pathname === '/volume') {
        const body = await readJson(req);
        return sendJson(res, 200, await session.setVolume(body.volume));
      }

      if (req.method === 'POST' && u.pathname === '/danmu') {
        const body = await readJson(req);
        const items = Array.isArray(body.items) ? body.items : (body.text ? [body] : []);
        return sendJson(res, 200, session.pushDanmu(items));
      }

      if (req.method === 'POST' && u.pathname === '/danmu-config') {
        const body = await readJson(req);
        return sendJson(res, 200, session.setDanmuConfig(body));
      }

      if (req.method === 'POST' && u.pathname === '/danmu-clear') {
        return sendJson(res, 200, session.clearDanmu());
      }

      if (req.method === 'POST' && u.pathname === '/auto-downgrade') {
        const body = await readJson(req);
        if (typeof body.enabled !== 'boolean') {
          const err = new Error('enabled 必须是布尔值');
          err.statusCode = 400;
          throw err;
        }
        const status = await session.setAutoDowngrade(body.enabled);
        return sendJson(res, 200, status);
      }

      if (req.method === 'POST' && u.pathname === '/stop') {
        await session.stop();
        return sendJson(res, 200, session.status());
      }

      if (req.method === 'POST' && u.pathname === '/quit') {
        await session.stop(true);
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
          name: 'livehub-native-core',
          version: VERSION,
          backend: 'libmpv-native',
          routes: ['/health', '/profiles', '/status', '/diagnostics', '/play', '/profile', '/volume', '/auto-downgrade', '/danmu', '/danmu-config', '/danmu-clear', '/stop']
        });
      }

      sendJson(res, 404, { ok: false, error: 'not found' });
    }

    handle().catch(function (err) {
      if (res.headersSent) return;
      const code = err.statusCode || 500;
      console.error('[native-core] ' + req.method + ' ' + u.pathname + ' -> ' + err.message);
      sendJson(res, code, { ok: false, error: err.message });
    });
  });
}

function parseArgs(argv) {
  const opts = {
    port: DEFAULT_PORT,
    host: DEFAULT_HOST,
    binary: process.env.LIVEHUB_NATIVE_BIN || '',
    profile: DEFAULT_PROFILE,
    hwdec: 'auto-safe',
    shaderDirs: [],
    autoDowngrade: true,
    useConfig: false,
    allowFile: false,
    headless: false,
    desktop: false,
    uiUrl: '',
    verbose: false,
    help: false,
    version: false
  };
  const args = argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--version') opts.version = true;
    else if (a === '--port') opts.port = parseInt(args[++i], 10) || DEFAULT_PORT;
    else if (a === '--host') opts.host = args[++i] || DEFAULT_HOST;
    else if (a === '--binary') opts.binary = args[++i] || '';
    else if (a === '--profile') opts.profile = normalizeProfile(args[++i]);
    else if (a === '--hwdec') opts.hwdec = args[++i] || 'auto-safe';
    else if (a === '--shader-dir') opts.shaderDirs.push(args[++i]);
    else if (a === '--no-auto-downgrade') opts.autoDowngrade = false;
    else if (a === '--use-config') opts.useConfig = true;
    else if (a === '--allow-file') opts.allowFile = true;
    else if (a === '--headless') opts.headless = true;
    else if (a === '--desktop') opts.desktop = true;
    else if (a === '--ui-url') opts.uiUrl = args[++i] || opts.uiUrl;
    else if (a === '--verbose' || a === '-v') opts.verbose = true;
  }
  if (!opts.uiUrl) {
    opts.uiUrl = 'http://127.0.0.1:8095/?embed=1&core=' +
      encodeURIComponent('http://127.0.0.1:' + opts.port);
  }
  return opts;
}

function printHelp() {
  console.log([
    'LiveHub 原生 libmpv 媒体核心 ' + VERSION,
    '',
    '用法：node tools/native-core.js [选项]',
    '',
    '选项：',
    '  --port <端口>           HTTP 监听端口（默认 8788）',
    '  --host <地址>           监听地址（默认 127.0.0.1）',
    '  --binary <路径>         livehub-player 可执行文件（默认自动查找）',
    '  --profile <档位>        默认画质档位：low/balanced/quality/smooth/anime/ultra',
    '  --hwdec <模式>          硬解模式（默认 auto-safe）',
    '  --shader-dir <目录>     shader 搜索目录，可重复',
    '  --no-auto-downgrade     关闭掉帧自动降档',
    '  --use-config            加载用户 mpv 配置（默认关闭）',
    '  --allow-file            允许播放本地 file:// 路径（默认关闭）',
    '  --headless              不透传窗口（CI / 无桌面环境测试用）',
    '  --desktop               启动 GTK + WebKit 单窗口内嵌壳（Linux）',
    '  --ui-url <地址>         内嵌壳加载的 Web UI 地址（默认 127.0.0.1:8095 并携带当前核心端口）',
    '  --verbose, -v           打印原生宿主日志',
    '  --version               显示版本',
    '  --help, -h              显示帮助',
    '',
    'API（与 mpv-core 兼容）：',
    '  GET  /health',
    '  GET  /profiles',
    '  GET  /status',
    '  POST /play    {"url":"...","profile":"balanced","title":"..."}',
    '  POST /profile {"profile":"quality"}',
    '  POST /volume  {"volume":65}',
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
  if (opts.version) {
    console.log(VERSION);
    return;
  }

  const shaderDirs = [];
  opts.shaderDirs.forEach(function (dir) { if (dir) shaderDirs.push(path.resolve(dir)); });
  shaderDirs.push(path.join(__dirname, 'shaders'));
  shaderDirs.push(path.join(os.homedir(), '.config', 'mpv', 'shaders'));

  const shaderMap = findShaders(shaderDirs);
  const nativeInfo = resolveNativeBinary(opts.binary);
  if (opts.desktop && opts.headless) {
    console.error('[native-core] --desktop 不能与 --headless 同时使用');
    process.exit(1);
  }
  if (opts.desktop && !nativeInfo.available) {
    console.error('[native-core] 无法启动桌面模式：' + nativeInfo.error);
    process.exit(1);
  }
  if (!nativeInfo.available) {
    console.error('[native-core] 警告：' + nativeInfo.error);
  }

  const session = new NativeSession({
    binary: nativeInfo.path,
    profile: opts.profile,
    autoDowngrade: opts.autoDowngrade,
    hwdec: opts.hwdec,
    useConfig: opts.useConfig,
    allowFile: opts.allowFile,
    headless: opts.headless,
    desktop: opts.desktop,
    uiUrl: opts.uiUrl,
    verbose: opts.verbose,
    shaderDirs: shaderDirs,
    shaderMap: shaderMap
  });

  const server = createServer(session, {
    profile: opts.profile,
    shaderDirs: shaderDirs,
    shaderMap: shaderMap,
    desktop: opts.desktop,
    uiUrl: opts.uiUrl,
    nativeInfo: nativeInfo
  });

  server.on('error', function (err) {
    if (err.code === 'EADDRINUSE') {
      console.error('[native-core] 端口 ' + opts.port + ' 已被占用，请用 --port 换一个端口');
    } else {
      console.error('[native-core] 服务器错误：' + err.message);
    }
    process.exit(1);
  });

  let shuttingDown = false;
  async function shutdown(code) {
    if (shuttingDown) return;
    shuttingDown = true;
    try { await session.stop(true); } catch (e) { /* ignore */ }
    server.close(function () { process.exit(code || 0); });
    setTimeout(function () { process.exit(code || 0); }, 1500).unref();
  }

  session.on('exit', function (info) {
    if (!opts.desktop || shuttingDown) return;
    console.error('[native-core] 桌面壳已退出（code=' + info.code +
      (info.signal ? ', signal=' + info.signal : '') + '）');
    shutdown(info.code === 0 && info.ready ? 0 : info.code || 1);
  });

  server.listen(opts.port, opts.host, function () {
    console.log('[livehub-native-core] listening on http://' + opts.host + ':' + opts.port);
    console.log('  原生宿主:   ' + (nativeInfo.available ? nativeInfo.version : '不可用'));
    console.log('  后端:       libmpv render API + OpenGL');
    console.log('  默认档位:   ' + opts.profile + '（' + PROFILE_LABELS[opts.profile] + '）');
    console.log('  shader 目录: ' + shaderDirs.join(', '));
    console.log('  已发现 shader: ' + (Object.keys(shaderMap).length || '无'));
    console.log('  API:        /health /profiles /status /play /profile /volume /auto-downgrade /stop');
    if (!Object.keys(shaderMap).length) {
      console.log('  提示:       运行 node tools/fetch-shaders.js 下载 FSRCNNX / Anime4K');
    }
    if (opts.desktop) {
      console.log('  桌面壳:     ' + opts.uiUrl);
      session.startHost().catch(function (err) {
        console.error('[native-core] 桌面壳启动失败：' + err.message);
        shutdown(1);
      });
    }
  });
  process.on('SIGINT', function () { shutdown(0); });
  process.on('SIGTERM', function () { shutdown(0); });
}

if (require.main === module) {
  main().catch(function (err) {
    console.error('[native-core] 启动失败：' + err.message);
    process.exit(1);
  });
}

module.exports = {
  VERSION,
  DEFAULT_PORT,
  DEFAULT_HOST,
  DEFAULT_PROFILE,
  NativeSession,
  createServer,
  parseArgs,
  resolveNativeBinary,
  inspectBinary
};
