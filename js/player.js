/* ============================================================
 * LiveHub · 播放器核心
 * - FLV 流：flv.js（MSE），适用抖音/斗鱼/虎牙/部分 B 站
 * - HLS 流：hls.js（MSE），Safari/iOS 原生回退
 * - 渲染增强：requestVideoFrameCallback 逐帧同步 + WebGL2 滤镜管线
 * ============================================================ */

function livePlayerUrlList(list, fallback) {
  var out = [];
  function add(value) {
    if (typeof value !== 'string') return;
    var s = value.trim();
    if (s && out.indexOf(s) < 0) out.push(s);
  }
  if (Array.isArray(list)) list.forEach(add);
  add(fallback);
  return out;
}

/* ---------------- WebGL2 单 pass 滤镜管线 ---------------- */
/* 锐化与暖色全部在 GPU fragment shader 中完成，避免 CPU 全帧卷积。 */
function createWebGLFilterRenderer(canvas, onLost) {
  if (!canvas || typeof canvas.getContext !== 'function') return null;
  var gl = null;
  try {
    gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance'
    });
  } catch (e) {
    return null;
  }
  if (!gl) return null;

  var vertexSource = [
    '#version 300 es',
    'in vec2 aPos;',
    'out vec2 vUv;',
    'void main() {',
    '  vUv = aPos * 0.5 + 0.5;',
    '  gl_Position = vec4(aPos, 0.0, 1.0);',
    '}'
  ].join('\n');
  var fragmentSource = [
    '#version 300 es',
    'precision highp float;',
    'in vec2 vUv;',
    'out vec4 outColor;',
    'uniform sampler2D uVideo;',
    'uniform vec2 uTexel;',
    'uniform float uSharpen;',
    'uniform float uWarm;',
    'uniform float uVivid;',
    'void main() {',
    '  vec4 c = texture(uVideo, vUv);',
    '  if (uSharpen > 0.05) {',
    '    vec3 n = texture(uVideo, vUv + vec2(0.0, uTexel.y)).rgb;',
    '    vec3 s = texture(uVideo, vUv - vec2(0.0, uTexel.y)).rgb;',
    '    vec3 e = texture(uVideo, vUv + vec2(uTexel.x, 0.0)).rgb;',
    '    vec3 w = texture(uVideo, vUv - vec2(uTexel.x, 0.0)).rgb;',
    '    vec3 detail = c.rgb * 4.0 - n - s - e - w;',
    '    float strength = clamp(uSharpen, 0.0, 2.0) * 0.55;',
    '    c.rgb = clamp(c.rgb + detail * strength, 0.0, 1.0);',
    '  }',
    '  if (uVivid > 0.5) {',
    '    float luma = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));',
    '    c.rgb = clamp(mix(vec3(luma), c.rgb, 1.16), 0.0, 1.0);',
    '    c.rgb = clamp((c.rgb - 0.5) * 1.06 + 0.5, 0.0, 1.0);',
    '  }',
    '  if (uWarm > 0.5) {',
    '    c.rgb = mix(c.rgb, c.rgb * vec3(1.04, 0.98, 0.90) + vec3(0.025, 0.01, 0.0), 0.5);',
    '  }',
    '  outColor = c;',
    '}'
  ].join('\n');

  function compile(type, source) {
    var shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      try { gl.deleteShader(shader); } catch (e) {}
      return null;
    }
    return shader;
  }

  try {
    var vs = compile(gl.VERTEX_SHADER, vertexSource);
    var fs = compile(gl.FRAGMENT_SHADER, fragmentSource);
    if (!vs || !fs) return null;
    var program = gl.createProgram();
    if (!program) return null;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    try { gl.deleteShader(vs); } catch (e) {}
    try { gl.deleteShader(fs); } catch (e) {}
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      try { gl.deleteProgram(program); } catch (e) {}
      return null;
    }

    var vao = typeof gl.createVertexArray === 'function' ? gl.createVertexArray() : null;
    if (vao && typeof gl.bindVertexArray === 'function') gl.bindVertexArray(vao);
    var buffer = gl.createBuffer();
    var texture = gl.createTexture();
    if (!buffer || !texture) {
      try { if (program) gl.deleteProgram(program); } catch (e) {}
      return null;
    }

    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    var posLoc = gl.getAttribLocation(program, 'aPos');
    if (posLoc < 0) return null;
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.useProgram(program);
    gl.uniform1i(gl.getUniformLocation(program, 'uVideo'), 0);

    if (typeof canvas.addEventListener === 'function') {
      canvas.addEventListener('webglcontextlost', function (event) {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        if (typeof onLost === 'function') onLost();
      }, false);
    }

    return {
      gl: gl,
      program: program,
      buffer: buffer,
      texture: texture,
      vao: vao,
      uTexel: gl.getUniformLocation(program, 'uTexel'),
      uSharpen: gl.getUniformLocation(program, 'uSharpen'),
      uWarm: gl.getUniformLocation(program, 'uWarm'),
      uVivid: gl.getUniformLocation(program, 'uVivid')
    };
  } catch (e) {
    return null;
  }
}

/* 用连续有效播放区间判断负载。切线路、暂停、后台和计数器重置都不能算作丢帧。 */
function PlaybackMonitor() {
  this.reset();
}

PlaybackMonitor.prototype.reset = function () {
  this.last = null;
  this.fps = 0;
  this.dropRate = null;
  this.warmup = true;
  this.bad = false;
  this.stable = 0;
  this.elapsed = this.frames = this.drops = 0;
};

PlaybackMonitor.prototype.sample = function (now, total, dropped) {
  var prev = this.last;
  var ms = prev ? now - prev.now : 0;
  if (prev && ms >= 0 && ms < 500) return;
  var frames = prev && total - prev.total;
  var drops = prev && dropped - prev.dropped;
  if (!prev || ms <= 0 || ms > 2500 || frames <= 0 || drops < 0 || drops > frames) {
    this.reset();
    this.last = { now: now, total: total, dropped: dropped };
    return;
  }
  this.last = { now: now, total: total, dropped: dropped };
  this.fps = (frames - drops) * 1000 / ms;
  this.elapsed += ms;
  this.frames += frames;
  this.drops += drops;
  if (this.elapsed < 2900) return;
  var rate = this.drops / this.frames;
  var duration = this.elapsed;
  this.dropRate = rate;
  this.elapsed = this.frames = this.drops = 0;
  if (this.warmup) {
    this.warmup = false;
    return;
  }
  this.stable = rate < 0.005 ? this.stable + duration : 0;
  var overload = rate >= 0.18 || (rate >= 0.05 && this.bad);
  this.bad = rate >= 0.05;
  if (overload) {
    this.bad = false;
    return 'down';
  }
  if (this.stable >= 90000) {
    this.stable = 0;
    return 'up';
  }
};

function adjacentStreamQuality(stream, direction) {
  // 斗鱼 rate 是档位 ID，虎牙的 0 表示原画。仅 B 站按 QN 排序。
  var levels = (stream.qualities || []).slice();
  if (stream.platform === 'bilibili') levels.sort(function (a, b) { return Number(b.value) - Number(a.value); });
  var index = levels.findIndex(function (q) { return String(q.value) === String(stream.selectedQuality); });
  if (index < 0) return null;
  return levels[index + (direction === 'down' ? 1 : -1)] || null;
}

/* ---------------- 播放器封装 ---------------- */
function LivePlayer(videoEl, canvasEl, opts) {
  this.video = videoEl;
  this.canvas = canvasEl;
  this.ctx = null;
  this._gfx = null;
  this.opts = opts || {};
  var self = this;
  if (canvasEl && !this.opts.disableWebGLFilter) {
    this._gfx = createWebGLFilterRenderer(canvasEl, function () {
      self._gfx = null;
      self._syncFiltering();
    });
  }

  this.flvPlayer = null;
  this.hls = null;
  this.currentStream = null;

  // 滤镜/补帧状态
  this.smooth = false;
  this.filter = { sharpen: false, warm: false, vivid: false };
  this._rafPending = false;
  this._rVFC = null;
  this._rVFCId = null;
  this._flvCandidates = [];
  this._flvIndex = 0;
  this._hlsCandidates = [];
  this._hlsIndex = 0;
  this._generation = 0;
  this._activeKind = '';
  this._activeIndex = -1;
  this._tried = {};
  this._attemptFailed = true;
  this._attemptStartedAt = 0;
  this._lastProgressAt = 0;
  this._madeProgress = false;
  this._lastTime = -1;
  this._watchdog = null;
  this._videoHandlers = null;
}

LivePlayer.prototype.prepareStream = function (stream) {
  this.destroy();
  this.currentStream = stream || {};

  var urls = this.currentStream.urls || {};
  this._flvCandidates = livePlayerUrlList(urls.flvCandidates, urls.flv);
  this._hlsCandidates = livePlayerUrlList(urls.hlsCandidates, urls.hls);
  this._flvIndex = 0;
  this._hlsIndex = 0;
  this._tried = {};
};

LivePlayer.prototype.loadStream = function (stream) {
  this.prepareStream(stream);
  // 默认 FLV（低延迟）；平台可通过 prefer: 'hls' 指定 HLS 优先
  var preferHls = this.currentStream && this.currentStream.prefer === 'hls';
  if (preferHls && this._hlsCandidates.length) {
    this._startHlsAt(0, false);
  } else if (this._flvCandidates.length && this._flvSupported()) {
    this._startFlvAt(0, false);
  } else if (this._hlsCandidates.length) {
    this._startHlsAt(0, false);
  } else if (this._flvCandidates.length) {
    this._emitError(new Error('当前浏览器不支持 FLV 播放'));
  } else {
    this._emitError(new Error('无可用流地址'));
  }
};

LivePlayer.prototype._flvApi = function () {
  if (typeof window === 'undefined') return null;
  if (window.flvjs && typeof window.flvjs.isSupported === 'function') return window.flvjs;
  if (window.mpegts && typeof window.mpegts.isSupported === 'function') return window.mpegts;
  return window.flvjs || window.mpegts || null;
};

LivePlayer.prototype._hlsApi = function () {
  return (typeof window !== 'undefined' && window.Hls) ? window.Hls : null;
};

LivePlayer.prototype._flvSupported = function () {
  var flv = this._flvApi();
  return !!(flv && typeof flv.isSupported === 'function' && flv.isSupported() &&
    typeof flv.createPlayer === 'function' && flv.Events);
};

LivePlayer.prototype._isCurrent = function (gen) {
  return gen === this._generation;
};

LivePlayer.prototype._lineKey = function (kind, index) {
  return kind + ':' + index;
};

LivePlayer.prototype._emitLine = function (kind, index, auto) {
  if (this.opts.onLine) this.opts.onLine({ kind: kind, index: index, auto: !!auto });
};

LivePlayer.prototype.playLine = function (kind, index) {
  index = parseInt(index, 10);
  if (!isFinite(index) || index < 0) return false;
  if (kind === 'flv') {
    if (!this._flvCandidates[index]) return false;
    if (!this._flvSupported()) {
      this._emitError(new Error('当前浏览器不支持 FLV 播放'));
      return false;
    }
    this._tried = {};
    this._startFlvAt(index, false);
    return true;
  }
  if (kind === 'hls') {
    if (!this._hlsCandidates[index]) return false;
    this._tried = {};
    this._startHlsAt(index, false);
    return true;
  }
  return false;
};

LivePlayer.prototype._findNextCandidate = function () {
  var self = this;
  var flvOk = this._flvSupported();
  function pick(kind, list, start, end) {
    for (var i = start; i < end; i++) {
      if (self._tried[self._lineKey(kind, i)]) continue;
      if (kind === 'hls' || flvOk) return { kind: kind, index: i };
    }
    return null;
  }
  var flvLen = this._flvCandidates.length;
  var hlsLen = this._hlsCandidates.length;
  if (this._activeKind === 'flv') {
    return pick('flv', this._flvCandidates, this._activeIndex + 1, flvLen) ||
      pick('hls', this._hlsCandidates, 0, hlsLen) ||
      pick('flv', this._flvCandidates, 0, this._activeIndex);
  }
  if (this._activeKind === 'hls') {
    return pick('hls', this._hlsCandidates, this._activeIndex + 1, hlsLen) ||
      pick('flv', this._flvCandidates, 0, flvLen) ||
      pick('hls', this._hlsCandidates, 0, this._activeIndex);
  }
  return pick('flv', this._flvCandidates, 0, flvLen) ||
    pick('hls', this._hlsCandidates, 0, hlsLen);
};

LivePlayer.prototype._failAttempt = function (reason, gen) {
  if (!this._isCurrent(gen) || this._attemptFailed) return;
  this._attemptFailed = true;
  this._clearWatchdog();
  var triedCount = Object.keys(this._tried).length;
  var next = this._findNextCandidate();
  if (next) {
    if (next.kind === 'flv') this._startFlvAt(next.index, true);
    else this._startHlsAt(next.index, true);
    return;
  }
  this._emitStatus('error');
  this._emitError(new Error(reason + (triedCount > 1 ? '（已尝试 ' + triedCount + ' 条线路）' : '')));
};

LivePlayer.prototype._startFlvAt = function (index, auto) {
  var url = this._flvCandidates[index];
  var flv = this._flvApi();
  if (!url) {
    this._emitError(new Error('FLV 线路不存在'));
    return;
  }
  if (!this._flvSupported()) {
    this._emitError(new Error('当前浏览器不支持 FLV 播放'));
    return;
  }

  this._destroyAttempt();
  var gen = this._generation;
  var self = this;
  this._flvIndex = index;
  this._activeKind = 'flv';
  this._activeIndex = index;
  this._tried[this._lineKey('flv', index)] = true;
  this._attemptFailed = false;
  this._attemptStartedAt = Date.now();
  this._lastProgressAt = 0;
  this._madeProgress = false;
  this._lastTime = -1;
  this._emitLine('flv', index, auto);
  this._bindVideoEvents(gen);
  this._startWatchdog(gen);

  try {
    var player = flv.createPlayer({
      type: 'flv',
      isLive: true,
      url: url
    }, {
      // Android WebView 中 flv.js Worker 可能一直没有首帧；HLS 仍使用 Worker。
      enableWorker: false,
      enableStashBuffer: true,
      stashInitialSize: 128 * 1024,
      autoCleanupSourceBuffer: true,
      autoCleanupMaxBackwardDuration: 15,
      autoCleanupMinBackwardDuration: 8,
      lazyLoad: false
    });
    this.flvPlayer = player;
    player.attachMediaElement(this.video);
    player.on(flv.Events.ERROR, function (type, detail) {
      if (!self._isCurrent(gen)) return;
      var msg = 'FLV 错误：' + (type || 'unknown');
      if (detail && detail.msg) msg += '（' + detail.msg + '）';
      self._failAttempt(msg, gen);
    });
    if (flv.Events.LOADING_COMPLETE) {
      player.on(flv.Events.LOADING_COMPLETE, function () {
        if (!self._isCurrent(gen)) return;
        self._failAttempt('FLV 流提前结束', gen);
      });
    }
    player.on(flv.Events.METADATA_ARRIVED, function () {
      if (!self._isCurrent(gen)) return;
      self._tryPlay();
    });
    player.load();
    this._tryPlay();
  } catch (e) {
    this._failAttempt('FLV 启动失败：' + (e && e.message || e), gen);
  }
};

LivePlayer.prototype._startHlsAt = function (index, auto) {
  var url = this._hlsCandidates[index];
  if (!url) {
    this._emitError(new Error('HLS 线路不存在'));
    return;
  }

  this._destroyAttempt();
  var gen = this._generation;
  var self = this;
  this._hlsIndex = index;
  this._activeKind = 'hls';
  this._activeIndex = index;
  this._tried[this._lineKey('hls', index)] = true;
  this._attemptFailed = false;
  this._attemptStartedAt = Date.now();
  this._lastProgressAt = 0;
  this._madeProgress = false;
  this._lastTime = -1;
  this._emitLine('hls', index, auto);
  this._bindVideoEvents(gen);
  this._startWatchdog(gen);

  var HlsCtor = this._hlsApi();
  if (HlsCtor && typeof HlsCtor.isSupported === 'function' && HlsCtor.isSupported()) {
    try {
      var hls = new HlsCtor({
        lowLatencyMode: false,
        enableWorker: true,
        maxBufferLength: 16,
        maxMaxBufferLength: 30,
        liveSyncDurationCount: 3,
        liveMaxLatencyDurationCount: 8
      });
      var mediaRecovered = false;
      this.hls = hls;
      hls.on(HlsCtor.Events.ERROR, function (_evt, data) {
        if (!self._isCurrent(gen)) return;
        if (data && data.fatal) {
          if (!mediaRecovered && HlsCtor.ErrorTypes && data.type === HlsCtor.ErrorTypes.MEDIA_ERROR &&
              typeof hls.recoverMediaError === 'function') {
            mediaRecovered = true;
            try { hls.recoverMediaError(); return; } catch (e) {}
          }
          var msg = 'HLS 错误：' + (data.type || 'unknown');
          if (data.details) msg += ' / ' + data.details;
          self._failAttempt(msg, gen);
        }
      });
      hls.on(HlsCtor.Events.MANIFEST_PARSED, function () {
        if (!self._isCurrent(gen)) return;
        self._tryPlay();
      });
      hls.attachMedia(this.video);
      hls.loadSource(url);
    } catch (e) {
      this._failAttempt('HLS 启动失败：' + (e && e.message || e), gen);
    }
    return;
  }

  if (typeof this.video.canPlayType === 'function' &&
      this.video.canPlayType('application/vnd.apple.mpegurl')) {
    try {
      this.video.src = url;
      this._tryPlay();
    } catch (e) {
      this._failAttempt('HLS 原生播放失败：' + (e && e.message || e), gen);
    }
    return;
  }
  this._failAttempt('当前浏览器不支持 HLS 播放', gen);
};

LivePlayer.prototype._tryPlay = function () {
  var self = this;
  var video = this.video;
  var gen = this._generation;
  if (!video || typeof video.play !== 'function') return;
  try {
    var result = video.play();
    if (result && typeof result.catch === 'function') {
      result.catch(function (err) {
        if (!self._isCurrent(gen)) return;
        var name = err && err.name ? String(err.name) : '';
        if (name === 'AbortError') return;
        if (!video.muted) {
          video.muted = true;
          try {
            var retry = video.play();
            if (retry && typeof retry.then === 'function') {
              retry.then(function () {
                if (self._isCurrent(gen) && typeof self.opts.onMutedAutoplay === 'function') {
                  self.opts.onMutedAutoplay();
                }
              }).catch(function () {});
            } else if (typeof self.opts.onMutedAutoplay === 'function') {
              self.opts.onMutedAutoplay();
            }
          } catch (e) {}
        }
      });
    }
  } catch (e) { /* 等待用户交互或下一帧事件 */ }
};

LivePlayer.prototype._markProgress = function () {
  this._madeProgress = true;
  this._lastProgressAt = Date.now();
};

LivePlayer.prototype._bindVideoEvents = function (gen) {
  var self = this;
  this._unbindVideoEvents();
  var video = this.video;
  if (!video || typeof video.addEventListener !== 'function') return;

  function add(event, fn) {
    var handler = function () {
      if (!self._isCurrent(gen)) return;
      fn();
    };
    self._videoHandlers.push({ event: event, fn: handler });
    video.addEventListener(event, handler);
  }

  this._videoHandlers = [];
  add('loadedmetadata', function () {
    self._tryPlay();
    if (!self._gfx) self._syncFiltering();
  });
  add('loadeddata', function () {
    self._markProgress();
    if (video.paused) self._tryPlay();
    if (!self._gfx) self._syncFiltering();
  });
  add('canplay', function () {
    if (video.paused) self._tryPlay();
  });
  add('playing', function () {
    self._markProgress();
    self._emitStatus('playing');
    self._setupSmooth();
    if (!self._gfx) self._syncFiltering();
  });
  add('timeupdate', function () {
    var t = Number(video.currentTime || 0);
    if (t !== self._lastTime) {
      self._lastTime = t;
      self._markProgress();
    }
  });
  add('ended', function () { self._failAttempt('直播流已结束', gen); });
  add('error', function () { self._failAttempt('视频播放错误', gen); });
};

LivePlayer.prototype._unbindVideoEvents = function () {
  var handlers = this._videoHandlers;
  if (!handlers) return;
  var video = this.video;
  handlers.forEach(function (item) {
    try { video.removeEventListener(item.event, item.fn); } catch (e) {}
  });
  this._videoHandlers = null;
};

LivePlayer.prototype._clearWatchdog = function () {
  if (this._watchdog) {
    clearInterval(this._watchdog);
    this._watchdog = null;
  }
};

LivePlayer.prototype._startWatchdog = function (gen) {
  var self = this;
  this._clearWatchdog();
  this._watchdog = setInterval(function () {
    if (!self._isCurrent(gen) || self._attemptFailed) return;
    var now = Date.now();
    if (typeof document !== 'undefined' && document.hidden) {
      self._lastProgressAt = now;
      return;
    }
    var video = self.video;
    if (!self._madeProgress) {
      var timeout = self.opts.fastFlvFailover && self._activeKind === 'flv' && self._findNextCandidate() ? 5500 : 15000;
      if (now - self._attemptStartedAt > timeout && (!video.readyState || video.readyState < 2)) {
        self._failAttempt('线路长时间无画面', gen);
      }
      return;
    }
    if (video.paused || video.ended) return;
    if (now - self._lastProgressAt > 18000) {
      self._failAttempt('线路长时间无新画面', gen);
    }
  }, 2000);
};

/* ---------------- 逐帧同步 / GPU 滤镜（requestVideoFrameCallback） ---------------- */
LivePlayer.prototype._hasRequestedFilter = function () {
  return !!(this.filter && (this.filter.sharpen || this.filter.warm || this.filter.vivid));
};

LivePlayer.prototype._hasCanvasFilter = function () {
  return !!(this._gfx && this._hasRequestedFilter());
};

/* WebGL2 不可用、上下文丢失或 WebKit2GTK 桌面内嵌壳下，回退到零崩溃浏览器合成器 CSS filter */
LivePlayer.prototype._applyCssFallback = function () {
  var video = this.video;
  if (!video || !video.style) return;
  if (!this._hasRequestedFilter() || this._gfx) {
    if (video.style.filter) video.style.filter = '';
    return;
  }
  var filters = [];
  if (this.filter.sharpen) {
    var strong = Number(this.filter.sharpen) > 1;
    filters.push(strong ? 'contrast(1.1) saturate(1.06) brightness(1.02)' : 'contrast(1.06) saturate(1.04)');
  }
  if (this.filter.vivid) filters.push('saturate(1.18) contrast(1.05)');
  if (this.filter.warm) filters.push('sepia(0.14) saturate(1.06)');
  video.style.filter = filters.join(' ');
};

LivePlayer.prototype._syncFiltering = function () {
  var parent = this.video && this.video.parentElement;
  var on = this._hasCanvasFilter() && !!(this.video && this.video.videoWidth > 0);
  if (parent && parent.classList) {
    if (typeof parent.classList.toggle === 'function') {
      parent.classList.toggle('filtering', on);
    } else if (on) {
      parent.classList.add('filtering');
    } else {
      parent.classList.remove('filtering');
    }
  }
  this._applyCssFallback();
};

LivePlayer.prototype._stopSmooth = function () {
  var video = this.video;
  if (this._rVFCId != null && video && typeof video.cancelVideoFrameCallback === 'function') {
    try { video.cancelVideoFrameCallback(this._rVFCId); } catch (e) {}
    this._rVFCId = null;
  }
  if (this._rafId != null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
    try { window.cancelAnimationFrame(this._rafId); } catch (e) {}
    this._rafId = null;
  }
  this._rVFC = null;
};

LivePlayer.prototype._setupSmooth = function () {
  this._stopSmooth();
  if (!this.smooth && !this._hasCanvasFilter()) return;
  var self = this;
  var video = this.video;
  var hasRvf = typeof video.requestVideoFrameCallback === 'function';
  var raf = (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function')
    ? window.requestAnimationFrame
    : null;
  if (!hasRvf && !raf) return;
  var schedule = function (cb) {
    if (hasRvf) {
      try { self._rVFCId = video.requestVideoFrameCallback(cb); }
      catch (e) { self._rVFC = null; self._rVFCId = null; }
    } else if (raf) {
      try { self._rafId = raf(cb); }
      catch (e) { self._rVFC = null; self._rafId = null; }
    }
  };
  var cb = function () {
    if (!self._rVFC || self._rVFC !== cb) return;
    if (self._hasCanvasFilter()) self._renderFrame();
    if (self.smooth || self._hasCanvasFilter()) schedule(cb);
    else self._stopSmooth();
  };
  this._rVFC = cb;
  schedule(cb);
};

/* WebGL2 滤镜管线：仅在开启滤镜时经 canvas 输出（默认直通 video） */
LivePlayer.prototype._renderFrame = function () {
  var v = this.video;
  if (!this._hasCanvasFilter()) {
    this._syncFiltering();
    return;
  }
  if (!v || !v.videoWidth || !v.videoHeight) return;
  if (typeof v.readyState === 'number' && v.readyState < 2) return;
  var gfx = this._gfx;
  if (!gfx || !this.canvas) return;

  var maxWidth = 1920;
  var scale = v.videoWidth > maxWidth ? maxWidth / v.videoWidth : 1;
  var width = Math.max(2, Math.round(v.videoWidth * scale));
  var height = Math.max(2, Math.round(v.videoHeight * scale));
  if (this.canvas.width !== width || this.canvas.height !== height) {
    this.canvas.width = width;
    this.canvas.height = height;
  }

  var gl = gfx.gl;
  try {
    gl.viewport(0, 0, width, height);
    gl.bindTexture(gl.TEXTURE_2D, gfx.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, v);
    gl.useProgram(gfx.program);
    if (gfx.vao && typeof gl.bindVertexArray === 'function') gl.bindVertexArray(gfx.vao);
    gl.uniform2f(gfx.uTexel, 1 / width, 1 / height);
    var sharpVal = this.filter.sharpen === true ? 1 : (Number(this.filter.sharpen) || 0);
    gl.uniform1f(gfx.uSharpen, sharpVal);
    gl.uniform1f(gfx.uWarm, this.filter.warm ? 1 : 0);
    if (gfx.uVivid) gl.uniform1f(gfx.uVivid, this.filter.vivid ? 1 : 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  } catch (e) {
    this._gfx = null;
  }
  this._syncFiltering();
};

/* ---------------- 控制接口 ---------------- */
LivePlayer.prototype.setSmooth = function (on) {
  this.smooth = !!on;
  if (this.smooth || this._hasCanvasFilter()) this._setupSmooth();
  else {
    this._stopSmooth();
    this._syncFiltering();
  }
};
LivePlayer.prototype.setFilter = function (f) {
  this.filter = Object.assign(this.filter, f || {});
  if (this._hasCanvasFilter()) {
    this._setupSmooth();
    if (this.video && this.video.videoWidth > 0) this._renderFrame();
    else this._syncFiltering();
  } else {
    if (!this.smooth) this._stopSmooth();
    this._syncFiltering();
  }
};
LivePlayer.prototype.setVolume = function (v) {
  this.video.volume = Math.max(0, Math.min(1, v));
};
/* 倍速：直播流多数不支持，静默降级 */
LivePlayer.prototype.setPlaybackRate = function (r) {
  try { this.video.playbackRate = r; } catch (e) { /* 直播流不支持倍速 */ }
};

LivePlayer.prototype._destroyAttempt = function () {
  this._generation++;
  this._clearWatchdog();
  if (this._rVFCId != null && typeof this.video.cancelVideoFrameCallback === 'function') {
    try { this.video.cancelVideoFrameCallback(this._rVFCId); } catch (e) {}
  }
  this._rVFCId = null;
  if (this._rafId != null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
    try { window.cancelAnimationFrame(this._rafId); } catch (e) {}
  }
  this._rafId = null;
  this._rVFC = null;
  this._unbindVideoEvents();
  if (this.flvPlayer) {
    try { this.flvPlayer.destroy(); } catch (e) {}
    this.flvPlayer = null;
  }
  if (this.hls) {
    try { this.hls.destroy(); } catch (e) {}
    this.hls = null;
  }
  try { this.video.removeAttribute('src'); } catch (e) {}
  this.video.onerror = null;
  this.video.onplaying = null;
  try { this.video.load(); } catch (e) {}
  if (this.video.parentElement && this.video.parentElement.classList) {
    this.video.parentElement.classList.remove('filtering');
  }
  if (this.video.style) this.video.style.filter = '';
  this._activeKind = '';
  this._activeIndex = -1;
  this._attemptFailed = true;
  this._madeProgress = false;
  this._lastProgressAt = 0;
  this._lastTime = -1;
};

LivePlayer.prototype.destroy = function () {
  this._destroyAttempt();
  this.currentStream = null;
};

LivePlayer.prototype._emitStatus = function (s) {
  if (this.opts.onStatus) this.opts.onStatus(s);
};
LivePlayer.prototype._emitError = function (e) {
  if (this.opts.onError) this.opts.onError(e);
};

/* ---------------- 弹幕引擎（渲染层） ---------------- */
/* 负责把弹幕消息绘制到 danmakuLayer（当前为滚动弹幕）。 */
function danmuColorToCss(color) {
  if (color == null || color === '') return '';
  function fromNumber(value) {
    if (!isFinite(value)) return '';
    var n = Math.floor(value);
    n = ((n % 0x1000000) + 0x1000000) % 0x1000000;
    return '#' + ('000000' + n.toString(16)).slice(-6);
  }
  if (typeof color === 'number') return fromNumber(color);
  var text = String(color).trim();
  if (!text) return '';
  if (/^#[0-9a-f]{6}$/i.test(text)) return text.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(text)) {
    return ('#' + text.charAt(1) + text.charAt(1) + text.charAt(2) + text.charAt(2) + text.charAt(3) + text.charAt(3)).toLowerCase();
  }
  if (/^[0-9a-f]{6}$/i.test(text)) return '#' + text.toLowerCase();
  if (/^\d+$/.test(text)) return fromNumber(parseInt(text, 10));
  return '';
}

function DanmuEngine(layerEl, opts) {
  this.layer = layerEl;
  var max = parseInt((opts && opts.maxOnScreen) || 18, 10);
  var size = parseInt((opts && opts.fontSize) || 24, 10);
  this.maxOnScreen = isFinite(max) && max > 0 ? max : 18;
  this.fontSize = isFinite(size) && size > 0 ? size : 24;
  this.running = true;
  this.showUser = !opts || opts.showUser !== false;
  this.maxFps = opts && opts.maxFps;
  this.dropWhenBusy = !!(opts && opts.dropWhenBusy);
  this.area = 1;
  this._speed = 1;
  this._lanes = [];
  this._active = [];
  this._measure = null;
  this._measureFont = '';
  this._canvas = null;
  this._ctx = null;
  this._rafId = 0;
  this._lastFrameTs = 0;
  this._canvasW = 0;
  this._canvasH = 0;
  this._canvasDpr = 1;
  this._canvasArea = 1;
  this._spritePool = [];
  this._useCanvas = false;
  this.mobile = !!(opts && opts.mobile);
  if (!this.mobile) this._initCanvas();
}

DanmuEngine.prototype._initCanvas = function () {
  if (!this.layer || typeof document === 'undefined' || !document.createElement) return;
  if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return;
  try {
    var canvas = document.createElement('canvas');
    if (!canvas || typeof canvas.getContext !== 'function') return;
    var ctx = canvas.getContext('2d');
    if (!ctx || typeof ctx.clearRect !== 'function' || typeof ctx.drawImage !== 'function') return;
    canvas.className = 'danmaku-canvas';
    this.layer.appendChild(canvas);
    this._canvas = canvas;
    this._ctx = ctx;
    this._measure = ctx;
    this._useCanvas = true;
  } catch (e) {
    this._useCanvas = false;
  }
};

DanmuEngine.prototype._stopLoop = function () {
  if (this._rafId && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
    try { window.cancelAnimationFrame(this._rafId); } catch (e) {}
  }
  this._rafId = 0;
  this._lastFrameTs = 0;
};

DanmuEngine.prototype._nowMs = function () {
  return (typeof performance !== 'undefined' && typeof performance.now === 'function')
    ? performance.now()
    : Date.now();
};

DanmuEngine.prototype._ensureCanvasSize = function (layerW, layerH) {
  if (!this._canvas || !this._ctx) return;
  var dpr = Math.min(1.5, Math.max(1, (typeof window !== 'undefined' && window.devicePixelRatio) || 1));
  var area = Math.max(0.25, Math.min(1, Number(this.area) || 1));
  var w = Math.max(1, Math.round(layerW));
  var h = Math.max(1, Math.round(layerH * area));
  if (this._canvasW === w && this._canvasH === h && this._canvasDpr === dpr && this._canvasArea === area) return;
  var prevW = this._canvasW;
  this._canvasW = w;
  this._canvasH = h;
  this._canvasDpr = dpr;
  this._canvasArea = area;
  this._canvas.width = Math.round(w * dpr);
  this._canvas.height = Math.round(h * dpr);
  if (this._canvas.style) {
    this._canvas.style.height = (area * 100) + '%';
  }
  if (prevW > 0 && prevW !== w && this._active.length) {
    var ratio = w / prevW;
    var nowTs = this._nowMs();
    for (var i = 0; i < this._active.length; i++) {
      var item = this._active[i];
      if (!item || !item.sprite) continue;
      item.startX = item.x * ratio;
      item.x = item.startX;
      item.startTs = nowTs;
    }
  }
};

DanmuEngine.prototype.resize = function (width, height) {
  if (!this._useCanvas || !this._canvas) return;
  var w = width || (this.layer && this.layer.clientWidth) || 0;
  var h = height || (this.layer && this.layer.clientHeight) || 0;
  if (w > 0 && h > 0) this._ensureCanvasSize(w, h);
};

DanmuEngine.prototype._acquireSpriteCanvas = function (pixelW, pixelH) {
  var off = this._spritePool.length ? this._spritePool.pop() : document.createElement('canvas');
  if (off.width !== pixelW) off.width = pixelW;
  if (off.height !== pixelH) off.height = pixelH;
  return off;
};

DanmuEngine.prototype._releaseSpriteCanvas = function (off) {
  if (!off || this._spritePool.length >= 24) return;
  this._spritePool.push(off);
};

DanmuEngine.prototype._buildSprite = function (userText, text, color, fontFamily, dpr) {
  var fontSize = this.fontSize;
  var padX = 6;
  var padY = 4;
  var font = '600 ' + fontSize + 'px ' + (fontFamily || 'sans-serif');
  var userFont = '500 ' + fontSize + 'px ' + (fontFamily || 'sans-serif');
  var measureCtx = this._measure || this._ctx;
  var userW = 0;
  if (userText) {
    measureCtx.font = userFont;
    userW = measureCtx.measureText(userText + '：').width;
  }
  measureCtx.font = font;
  var textW = measureCtx.measureText(text).width;
  var logicalW = Math.max(24, Math.ceil(userW + textW + padX * 2));
  var logicalH = Math.ceil(fontSize * 1.32 + padY * 2);

  var pixelW = Math.max(1, Math.ceil(logicalW * dpr));
  var pixelH = Math.max(1, Math.ceil(logicalH * dpr));
  var off = this._acquireSpriteCanvas(pixelW, pixelH);
  var octx = off.getContext('2d');
  if (!octx) return null;

  octx.setTransform ? octx.setTransform(dpr, 0, 0, dpr, 0, 0) : octx.scale(dpr, dpr);
  octx.clearRect(0, 0, logicalW, logicalH);
  octx.textBaseline = 'middle';
  octx.lineJoin = 'round';
  octx.miterLimit = 2;
  octx.lineWidth = Math.max(2.2, fontSize * 0.12);
  octx.strokeStyle = 'rgba(0, 0, 0, 0.84)';
  var midY = logicalH / 2;
  var cursorX = padX;

  if (userText) {
    octx.font = userFont;
    octx.globalAlpha = 0.82;
    octx.strokeText(userText + '：', cursorX, midY);
    octx.fillStyle = color || '#ffffff';
    octx.fillText(userText + '：', cursorX, midY);
    octx.globalAlpha = 1;
    cursorX += userW;
  }
  octx.font = font;
  octx.strokeText(text, cursorX, midY);
  octx.fillStyle = color || '#ffffff';
  octx.fillText(text, cursorX, midY);

  return { canvas: off, width: logicalW, height: logicalH };
};

DanmuEngine.prototype._startLoop = function () {
  if (!this._useCanvas || this._rafId || typeof window === 'undefined' ||
      typeof window.requestAnimationFrame !== 'function') return;
  var self = this;
  var step = function (ts) {
    self._rafId = 0;
    if (!self.running || !self._active.length || !self._ctx) {
      if (self._ctx && self._canvas) self._ctx.clearRect(0, 0, self._canvas.width, self._canvas.height);
      self._lastFrameTs = 0;
      return;
    }
    var nowTs = typeof ts === 'number' && isFinite(ts) ? ts : self._nowMs();
    if (self.maxFps && self._lastFrameTs && nowTs - self._lastFrameTs < 1000 / self.maxFps - 1) {
      self._rafId = window.requestAnimationFrame(step);
      return;
    }
    self._lastFrameTs = nowTs;
    var ctx = self._ctx;
    var dpr = self._canvasDpr || 1;
    var speedMul = self.speed;
    ctx.clearRect(0, 0, self._canvas.width, self._canvas.height);

    for (var i = self._active.length - 1; i >= 0; i--) {
      var entry = self._active[i];
      if (!entry.startTs) entry.startTs = nowTs;
      var elapsed = Math.max(0, nowTs - entry.startTs);
      entry.x = entry.startX - (entry.baseSpeed * speedMul * elapsed) / 1000;
      if (entry.x + entry.w < -16) {
        self._removeEntry(entry);
        continue;
      }
      if (entry.sprite) {
        ctx.drawImage(entry.sprite, entry.x * dpr, Math.round(entry.y * dpr));
      }
    }

    if (self._active.length && self.running) {
      self._rafId = window.requestAnimationFrame(step);
    } else {
      ctx.clearRect(0, 0, self._canvas.width, self._canvas.height);
      self._lastFrameTs = 0;
    }
  };
  this._rafId = window.requestAnimationFrame(step);
};

DanmuEngine.prototype.start = function () { this.running = true; };
DanmuEngine.prototype.stop = function () {
  this.running = false;
  this.clear();
};
DanmuEngine.prototype._removeEntry = function (entry) {
  if (!entry || entry.removed) return;
  entry.removed = true;
  if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
  if (entry.anim) {
    try {
      entry.anim.onfinish = null;
      entry.anim.oncancel = null;
      entry.anim.cancel();
    } catch (e) {}
    entry.anim = null;
  }
  if (entry.sprite) {
    this._releaseSpriteCanvas(entry.sprite);
    entry.sprite = null;
  }
  var idx = this._active.indexOf(entry);
  if (idx >= 0) this._active.splice(idx, 1);
  if (entry.lane >= 0 && this._lanes[entry.lane] === entry) this._lanes[entry.lane] = null;
  if (entry.node) {
    try {
      if (typeof entry.node.remove === 'function') entry.node.remove();
      else if (entry.node.parentNode && typeof entry.node.parentNode.removeChild === 'function') {
        entry.node.parentNode.removeChild(entry.node);
      }
    } catch (e) { /* 已从 DOM 移除 */ }
    entry.node = null;
  }
};
DanmuEngine.prototype.clear = function () {
  this._stopLoop();
  for (var i = this._active.length - 1; i >= 0; i--) this._removeEntry(this._active[i]);
  this._active = [];
  this._lanes = [];
  if (this._ctx && this._canvas) {
    try { this._ctx.clearRect(0, 0, this._canvas.width, this._canvas.height); } catch (e) {}
  }
  if (this.layer && this.layer.children) {
    var canvasEl = this._canvas;
    Array.prototype.slice.call(this.layer.children).forEach(function (el) {
      if (el === canvasEl) return;
      try {
        if (typeof el.remove === 'function') el.remove();
        else if (el.parentNode && typeof el.parentNode.removeChild === 'function') el.parentNode.removeChild(el);
      } catch (e) { /* ignore */ }
    });
  }
};
DanmuEngine.prototype.setFontSize = function (px) {
  var n = parseInt(px, 10);
  if (isFinite(n) && n > 0) this.fontSize = n;
};
DanmuEngine.prototype.setMaxOnScreen = function (n) {
  var value = parseInt(n, 10);
  if (!isFinite(value) || value < 1) return;
  this.maxOnScreen = value;
  while (this._active.length > this.maxOnScreen) this._removeEntry(this._active[0]);
};
/* 倍速：影响弹幕滚动速度（1 = 常速） */
Object.defineProperty(DanmuEngine.prototype, 'speed', {
  get: function () { return this._speed || 1; },
  set: function (v) {
    var next = (typeof v === 'number' && isFinite(v) && v > 0) ? v : 1;
    if (this._useCanvas && this._active.length && next !== this._speed) {
      var nowTs = this._lastFrameTs || this._nowMs();
      for (var i = 0; i < this._active.length; i++) {
        var item = this._active[i];
        if (!item || !item.sprite) continue;
        item.startX = item.x;
        item.startTs = nowTs;
      }
    }
    this._speed = next;
  }
});

DanmuEngine.prototype._pickLane = function (now, laneCount) {
  var lane = -1, earliest = Infinity;
  for (var i = 0; i < laneCount; i++) {
    var entry = this._lanes[i];
    if (!entry || !entry.until || entry.until <= now) { lane = i; break; }
    if (entry.until < earliest) { earliest = entry.until; lane = i; }
  }
  if (lane < 0) lane = 0;
  return lane;
};

/* 推入一条弹幕：{ user, text, color } */
DanmuEngine.prototype.push = function (msg, viewport) {
  if (!this.running || !msg) return;
  var text = msg.text == null ? '' : String(msg.text);
  if (!text) return;
  if (!this.layer || typeof document === 'undefined' || !document.createElement) return;
  var self = this;
  var now = Date.now();
  var layerW = (viewport && viewport.width ? viewport.width : this.layer.clientWidth) || 640;
  var size = this.mobile ? Math.max(12, Math.round(this.fontSize * (layerW < 550 ? 0.65 : 0.85))) : this.fontSize;
  var laneH = this.mobile ? Math.ceil(size * 1.25) + 3 : Math.ceil(size * 1.38) + 4;
  var layerH = (viewport && viewport.height ? viewport.height : this.layer.clientHeight) || laneH * 6;
  var laneCount = Math.max(1, Math.floor(layerH * this.area / laneH));
  var lane = this._pickLane(now, laneCount);
  if (this.dropWhenBusy && (this._active.length >= this.maxOnScreen ||
      (this._lanes[lane] && this._lanes[lane].until > now))) return false;
  while (this._active.length >= this.maxOnScreen) this._removeEntry(this._active[0]);

  var color = danmuColorToCss(msg.color);
  var userText = !this.showUser || msg.user == null ? '' : String(msg.user);
  var fontFamily = (viewport && viewport.font) || 'sans-serif';

  if (this._useCanvas && this._ctx && this._canvas) {
    this._ensureCanvasSize(layerW, layerH);
    var spriteInfo = this._buildSprite(userText, text, color, fontFamily, this._canvasDpr);
    if (spriteInfo) {
      var baseSpeed = Math.max(145, layerW / 5.8) + Math.min(45, spriteInfo.width * 0.08);
      var effectiveSpeed = baseSpeed * this.speed;
      var yPos = lane * laneH + 6;
      var startX = Math.ceil(layerW) + 12;
      var canvasEntry = {
        x: startX,
        startX: startX,
        startTs: 0,
        y: yPos,
        w: spriteInfo.width,
        h: spriteInfo.height,
        baseSpeed: baseSpeed,
        lane: lane,
        sprite: spriteInfo.canvas,
        until: now + (spriteInfo.width + 48) / effectiveSpeed * 1000,
        timer: null,
        anim: null,
        node: null,
        removed: false
      };
      this._lanes[lane] = canvasEntry;
      this._active.push(canvasEntry);
      this._startLoop();
      return true;
    }
  }

  var el = document.createElement('div');
  el.className = 'dm';
  el.style.fontSize = size + 'px';
  if (color) el.style.color = color;

  if (userText) {
    var u = document.createElement('span');
    u.className = 'dm-uname';
    u.textContent = userText + '：';
    el.appendChild(u);
  }
  var t = document.createElement('span');
  t.textContent = text;
  el.appendChild(t);

  var fullText = userText ? userText + '：' + text : text;
  var elW = Math.max(40, fullText.length * size);
  if (typeof el.animate === 'function') {
    if (!this._measure) {
      var probe = document.createElement('canvas');
      if (probe && typeof probe.getContext === 'function') {
        this._measure = probe.getContext('2d');
      }
    }
    if (this._measure) {
      var fontSpec = '600 ' + size + 'px ' + fontFamily;
      if (this._measureFont !== fontSpec) {
        this._measure.font = fontSpec;
        this._measureFont = fontSpec;
      }
      elW = Math.ceil(this._measure.measureText(fullText).width) + 12;
    }
  }

  var y = lane * laneH + 6;
  var startX = Math.ceil(layerW) + 8;
  var endX = -Math.ceil(elW) - 24;
  var startTransform = 'translate3d(' + startX + 'px, ' + y + 'px, 0)';
  var endTransform = 'translate3d(' + endX + 'px, ' + y + 'px, 0)';
  var pixelsPerSecond = Math.max(this.mobile ? 96 : 150, layerW / 5.5) * this.speed;
  var duration = Math.round((startX - endX) / pixelsPerSecond * 1000);

  el.style.transform = startTransform;
  this.layer.appendChild(el);

  var entry = {
    node: el,
    lane: lane,
    until: now + (elW + (this.mobile ? 16 : 32)) / pixelsPerSecond * 1000,
    timer: null,
    anim: null,
    removed: false
  };
  this._lanes[lane] = entry;
  this._active.push(entry);

  if (typeof el.animate === 'function') {
    try {
      var anim = el.animate([
        { transform: startTransform },
        { transform: endTransform }
      ], {
        duration: duration,
        easing: 'linear',
        fill: 'forwards'
      });
      entry.anim = anim;
      anim.onfinish = function () { self._removeEntry(entry); };
    } catch (e) {
      el.style.transition = 'transform ' + duration + 'ms linear';
      el.style.transform = endTransform;
    }
  } else {
    el.style.transition = 'transform ' + duration + 'ms linear';
    void el.offsetWidth;
    el.style.transform = endTransform;
  }

  entry.timer = setTimeout(function () { self._removeEntry(entry); }, duration + 350);
  return true;
};
