'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createVideo() {
  const handlers = {};
  const classes = new Set();
  return {
    handlers,
    addEventListener(event, fn) {
      if (!handlers[event]) handlers[event] = [];
      handlers[event].push(fn);
    },
    removeEventListener(event, fn) {
      handlers[event] = (handlers[event] || []).filter(function (item) { return item !== fn; });
    },
    dispatch(event) {
      (handlers[event] || []).slice().forEach(function (fn) { fn({ type: event }); });
    },
    play() { return Promise.resolve(); },
    pause() {},
    load() {},
    removeAttribute() {},
    canPlayType() { return ''; },
    style: {},
    parentElement: {
      classList: {
        add(name) { classes.add(name); },
        remove(name) { classes.delete(name); },
        toggle(name, force) {
          const on = force === undefined ? !classes.has(name) : !!force;
          if (on) classes.add(name); else classes.delete(name);
          return on;
        },
        contains(name) { return classes.has(name); }
      }
    },
    videoWidth: 0,
    videoHeight: 0,
    currentTime: 0,
    readyState: 4,
    paused: false,
    ended: false,
    volume: 1
  };
}

function createHarness() {
  const flvInstances = [];
  const hlsInstances = [];
  const intervals = new Map();
  let nextInterval = 1;

  const flvEvents = {
    ERROR: 'flv_error',
    LOADING_COMPLETE: 'flv_loading_complete',
    METADATA_ARRIVED: 'flv_metadata_arrived'
  };

  const flvjs = {
    Events: flvEvents,
    isSupported() { return true; },
    createPlayer(config) {
      const handlers = {};
      const instance = {
        config,
        attached: null,
        loadCalled: false,
        destroyed: false,
        attachMediaElement(el) { instance.attached = el; },
        on(event, fn) {
          if (!handlers[event]) handlers[event] = [];
          handlers[event].push(fn);
        },
        emit(event, ...args) {
          (handlers[event] || []).slice().forEach(function (fn) { fn(...args); });
        },
        load() { instance.loadCalled = true; },
        destroy() { instance.destroyed = true; }
      };
      flvInstances.push(instance);
      return instance;
    }
  };

  class FakeHls {
    static isSupported() { return true; }
    static Events = { ERROR: 'hls_error', MANIFEST_PARSED: 'hls_manifest_parsed' };
    constructor(options) {
      this.options = options;
      this.handlers = {};
      this.attached = null;
      this.source = null;
      this.destroyed = false;
      hlsInstances.push(this);
    }
    on(event, fn) {
      if (!this.handlers[event]) this.handlers[event] = [];
      this.handlers[event].push(fn);
    }
    emit(event, ...args) {
      (this.handlers[event] || []).slice().forEach(function (fn) { fn(...args); });
    }
    attachMedia(el) { this.attached = el; }
    loadSource(url) { this.source = url; }
    destroy() { this.destroyed = true; }
  }

  const sandbox = {
    window: { flvjs, Hls: FakeHls },
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Error,
    URL,
    isFinite,
    parseInt,
    parseFloat,
    setInterval(fn, ms) {
      const id = nextInterval++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) { intervals.delete(id); },
    setTimeout,
    clearTimeout
  };
  vm.createContext(sandbox);
  const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'player.js'), 'utf8');
  vm.runInContext(source, sandbox, { filename: 'js/player.js' });

  return {
    LivePlayer: sandbox.LivePlayer,
    flvInstances,
    hlsInstances,
    intervals,
    flvEvents,
    FakeHls
  };
}

function makeStream(flv, hls) {
  return {
    urls: {
      flv: flv[0] || '',
      flvCandidates: flv.slice(),
      hls: hls[0] || '',
      hlsCandidates: hls.slice()
    }
  };
}

function makePlayer(harness, video) {
  const lines = [];
  const statuses = [];
  const errors = [];
  const player = new harness.LivePlayer(video, null, {
    onLine(info) { lines.push(info); },
    onStatus(status) { statuses.push(status); },
    onError(error) { errors.push(error); }
  });
  return { player, lines, statuses, errors };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function createDanmuHarness() {
  function makeNode(tagName) {
    const node = {
      tagName: String(tagName || 'div').toUpperCase(),
      style: {},
      className: '',
      textContent: '',
      children: [],
      parentNode: null,
      offsetWidth: 0,
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = node;
        node.children.push(child);
        return child;
      },
      removeChild(child) {
        const index = node.children.indexOf(child);
        if (index >= 0) node.children.splice(index, 1);
        child.parentNode = null;
        return child;
      },
      remove() {
        if (node.parentNode) node.parentNode.removeChild(node);
      }
    };
    return node;
  }
  const layer = makeNode('div');
  layer.clientWidth = 0;
  layer.clientHeight = 0;
  const document = { createElement: makeNode };
  const sandbox = {
    window: {},
    document,
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Error,
    URL,
    isFinite,
    parseInt,
    parseFloat,
    setTimeout,
    clearTimeout
  };
  vm.createContext(sandbox);
  const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'player.js'), 'utf8');
  vm.runInContext(source, sandbox, { filename: 'js/player.js' });
  return {
    DanmuEngine: sandbox.DanmuEngine,
    danmuColorToCss: sandbox.danmuColorToCss,
    layer
  };
}

test('filter canvas stays hidden until filtering is enabled', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'css', 'app.css'), 'utf8');
  assert.match(css, /\.stage #filterCanvas\s*\{[^}]*display:\s*none/);
  assert.match(css, /\.stage\.filtering #filterCanvas\s*\{[^}]*display:\s*block/);
  assert.match(css, /\.stage\.filtering video\s*\{[^}]*visibility:\s*hidden/);
});

test('web filters use a WebGL2 shader pipeline without CPU pixel convolution', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'player.js'), 'utf8');
  assert.match(source, /getContext\('webgl2'/);
  assert.match(source, /uSharpen/);
  assert.match(source, /uWarm/);
  assert.doesNotMatch(source, /getImageData|putImageData|createImageData/);
});

test('LivePlayer falls back to CSS compositor filters when WebGL2 is unavailable', () => {
  const harness = createHarness();
  const video = createVideo();
  const context = makePlayer(harness, video);
  context.player.setFilter({ sharpen: true, warm: true });

  assert.equal(context.player._gfx, null);
  assert.match(video.style.filter, /contrast\(/);
  assert.match(video.style.filter, /sepia\(/);
  assert.equal(video.parentElement.classList.contains('filtering'), false);

  context.player.setFilter({ sharpen: false, warm: false });
  assert.equal(video.style.filter, '');
  context.player.destroy();
});

test('LivePlayer skips WebGL2 upload and uses CSS filters when disableWebGLFilter is enabled', () => {
  const harness = createHarness();
  const video = createVideo();
  let getContextCalled = false;
  const fakeCanvas = {
    getContext() {
      getContextCalled = true;
      return {};
    }
  };
  const player = new harness.LivePlayer(video, fakeCanvas, { disableWebGLFilter: true });
  player.setFilter({ sharpen: 2, warm: true, vivid: true });
  assert.equal(getContextCalled, false);
  assert.equal(player._gfx, null);
  assert.match(video.style.filter, /contrast\(1\.1\)/);
  assert.match(video.style.filter, /sepia\(/);
  assert.match(video.style.filter, /saturate\(1\.18\)/);
  player.destroy();
});

test('LivePlayer renders filters through one WebGL2 pass and caps canvas width', () => {
  const harness = createHarness();
  const video = createVideo();
  video.videoWidth = 3840;
  video.videoHeight = 2160;
  const drawCalls = [];
  const gl = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
    ARRAY_BUFFER: 5, STATIC_DRAW: 6, FLOAT: 7, TEXTURE_2D: 8,
    TEXTURE_MIN_FILTER: 9, TEXTURE_MAG_FILTER: 10, LINEAR: 11,
    TEXTURE_WRAP_S: 12, TEXTURE_WRAP_T: 13, CLAMP_TO_EDGE: 14,
    UNPACK_FLIP_Y_WEBGL: 15, RGBA: 16, UNSIGNED_BYTE: 17, TRIANGLE_STRIP: 18,
    createShader() { return {}; },
    shaderSource() {},
    compileShader() {},
    getShaderParameter() { return true; },
    deleteShader() {},
    createProgram() { return {}; },
    attachShader() {},
    linkProgram() {},
    getProgramParameter() { return true; },
    deleteProgram() {},
    createVertexArray() { return {}; },
    bindVertexArray() {},
    createBuffer() { return {}; },
    createTexture() { return {}; },
    bindBuffer() {},
    bufferData() {},
    getAttribLocation() { return 0; },
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    bindTexture() {},
    texParameteri() {},
    pixelStorei() {},
    useProgram() {},
    getUniformLocation(_program, name) { return { name }; },
    uniform1i() {},
    viewport() {},
    texImage2D() {},
    uniform2f() {},
    uniform1f(_location, value) { drawCalls.push(['uniform1f', value]); },
    drawArrays(mode, first, count) { drawCalls.push(['drawArrays', mode, first, count]); }
  };
  const canvas = {
    width: 0,
    height: 0,
    getContext(type) { return type === 'webgl2' ? gl : null; },
    addEventListener() {}
  };
  const player = new harness.LivePlayer(video, canvas, {});
  player.setFilter({ sharpen: true, warm: true });

  assert.equal(player._gfx !== null, true);
  assert.equal(canvas.width, 1920);
  assert.equal(canvas.height, 1080);
  assert.equal(video.parentElement.classList.contains('filtering'), true);
  assert.deepEqual(drawCalls.filter(function (item) { return item[0] === 'drawArrays'; }), [['drawArrays', 18, 0, 4]]);
  assert.equal(drawCalls.filter(function (item) { return item[0] === 'uniform1f'; }).length, 3);
  player.destroy();
});

test('LivePlayer switches to the next FLV candidate when a stream ends', () => {
  const harness = createHarness();
  const video = createVideo();
  const context = makePlayer(harness, video);
  context.player.loadStream(makeStream(['https://a.flv.huya.com/a.flv', 'https://b.flv.huya.com/b.flv'], []));

  assert.equal(harness.flvInstances.length, 1);
  assert.equal(context.lines[0].auto, false);
  const first = harness.flvInstances[0];
  first.emit(harness.flvEvents.LOADING_COMPLETE);

  assert.equal(first.destroyed, true);
  assert.equal(harness.flvInstances.length, 2);
  assert.equal(harness.flvInstances[1].config.url, 'https://b.flv.huya.com/b.flv');
  assert.deepEqual(plain(context.lines[1]), { kind: 'flv', index: 1, auto: true });
  assert.equal(context.errors.length, 0);
  context.player.destroy();
});

test('LivePlayer falls back to HLS after all FLV candidates finish', () => {
  const harness = createHarness();
  const video = createVideo();
  const context = makePlayer(harness, video);
  context.player.loadStream(makeStream(
    ['https://a.flv.huya.com/a.flv', 'https://b.flv.huya.com/b.flv'],
    ['https://hls.huya.com/live.m3u8']
  ));

  harness.flvInstances[0].emit(harness.flvEvents.LOADING_COMPLETE);
  harness.flvInstances[1].emit(harness.flvEvents.LOADING_COMPLETE);

  assert.equal(harness.hlsInstances.length, 1);
  assert.equal(harness.hlsInstances[0].source, 'https://hls.huya.com/live.m3u8');
  assert.deepEqual(plain(context.lines[2]), { kind: 'hls', index: 0, auto: true });
  assert.equal(context.errors.length, 0);
  context.player.destroy();
});

test('LivePlayer honors HLS-first preference and falls back to FLV after HLS failure', () => {
  const harness = createHarness();
  const video = createVideo();
  const context = makePlayer(harness, video);
  const stream = makeStream(
    ['https://a.flv.huya.com/a.flv'],
    ['https://hls.huya.com/live.m3u8']
  );
  stream.prefer = 'hls';
  context.player.loadStream(stream);

  assert.equal(harness.hlsInstances.length, 1);
  assert.equal(harness.flvInstances.length, 0);
  assert.deepEqual(plain(context.lines[0]), { kind: 'hls', index: 0, auto: false });

  harness.hlsInstances[0].emit(harness.FakeHls.Events.ERROR, {}, { fatal: true, type: 'network' });
  assert.equal(harness.flvInstances.length, 1);
  assert.equal(harness.flvInstances[0].config.url, 'https://a.flv.huya.com/a.flv');
  assert.deepEqual(plain(context.lines[1]), { kind: 'flv', index: 0, auto: true });
  context.player.destroy();
});

test('LivePlayer treats a video ended event as line failure', () => {
  const harness = createHarness();
  const video = createVideo();
  const context = makePlayer(harness, video);
  context.player.loadStream(makeStream(['https://a.flv.huya.com/a.flv', 'https://b.flv.huya.com/b.flv'], []));

  video.dispatch('ended');

  assert.equal(harness.flvInstances.length, 2);
  assert.equal(harness.flvInstances[1].config.url, 'https://b.flv.huya.com/b.flv');
  assert.deepEqual(plain(context.lines[1]), { kind: 'flv', index: 1, auto: true });
  context.player.destroy();
});

test('LivePlayer manual playLine switches immediately and ignores stale events', () => {
  const harness = createHarness();
  const video = createVideo();
  const context = makePlayer(harness, video);
  context.player.loadStream(makeStream(
    ['https://a.flv.huya.com/a.flv', 'https://b.flv.huya.com/b.flv'],
    ['https://hls.huya.com/0.m3u8', 'https://hls.huya.com/1.m3u8']
  ));

  const oldFlv = harness.flvInstances[0];
  assert.equal(context.player.playLine('hls', 0), true);
  assert.equal(oldFlv.destroyed, true);
  assert.equal(harness.hlsInstances.length, 1);
  assert.equal(harness.hlsInstances[0].source, 'https://hls.huya.com/0.m3u8');
  assert.deepEqual(plain(context.lines[1]), { kind: 'hls', index: 0, auto: false });

  oldFlv.emit(harness.flvEvents.LOADING_COMPLETE);
  oldFlv.emit(harness.flvEvents.ERROR, 'NetworkError', { msg: 'stale' });
  assert.equal(harness.flvInstances.length, 1);
  assert.equal(harness.hlsInstances.length, 1);
  assert.equal(context.errors.length, 0);

  const oldHls = harness.hlsInstances[0];
  assert.equal(context.player.playLine('flv', 1), true);
  assert.equal(harness.flvInstances.length, 2);
  oldHls.emit(harness.FakeHls.Events.ERROR, {}, { fatal: true, type: 'network' });
  assert.equal(harness.flvInstances.length, 2);
  assert.equal(harness.hlsInstances.length, 1);
  context.player.destroy();
});

test('LivePlayer reports one final error after exhausting every candidate', () => {
  const harness = createHarness();
  const video = createVideo();
  const context = makePlayer(harness, video);
  context.player.loadStream(makeStream(
    ['https://a.flv.huya.com/a.flv'],
    ['https://hls.huya.com/live.m3u8']
  ));

  harness.flvInstances[0].emit(harness.flvEvents.LOADING_COMPLETE);
  assert.deepEqual(plain(context.lines[1]), { kind: 'hls', index: 0, auto: true });
  harness.hlsInstances[0].emit(harness.FakeHls.Events.ERROR, {}, { fatal: true, type: 'network', details: 'manifestLoadError' });

  assert.equal(context.lines.length, 2);
  assert.equal(context.statuses[context.statuses.length - 1], 'error');
  assert.equal(context.errors.length, 1);
  assert.match(context.errors[0].message, /已尝试 2 条线路/);
  context.player.destroy();
});

test('danmuColorToCss accepts safe color forms and rejects invalid values', () => {
  const harness = createDanmuHarness();
  assert.equal(harness.danmuColorToCss(0xff0000), '#ff0000');
  assert.equal(harness.danmuColorToCss(0), '#000000');
  assert.equal(harness.danmuColorToCss('#ABC'), '#aabbcc');
  assert.equal(harness.danmuColorToCss('16777215'), '#ffffff');
  assert.equal(harness.danmuColorToCss('123456'), '#123456');
  assert.equal(harness.danmuColorToCss('not-a-color'), '');
  assert.equal(harness.danmuColorToCss(null), '');
});

test('LivePlayer falls back to muted playback when unmuted autoplay is rejected', async () => {
  const harness = createHarness();
  const video = createVideo();
  video.muted = false;
  let playCalls = 0;
  video.play = function () {
    playCalls++;
    if (!video.muted) {
      const err = new Error('NotAllowedError');
      err.name = 'NotAllowedError';
      return Promise.reject(err);
    }
    return Promise.resolve();
  };
  let mutedNotified = 0;
  const player = new harness.LivePlayer(video, null, {
    onMutedAutoplay() { mutedNotified++; }
  });
  player.loadStream(makeStream(['https://a.flv.huya.com/a.flv'], []));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(video.muted, true);
  assert.ok(playCalls >= 2);
  assert.equal(mutedNotified, 1);
  player.destroy();
});

test('DanmuEngine uses Canvas 2D sprite blitting when canvas context and rAF are available', () => {
  let rafQueue = [];
  let drawCalls = 0;
  let clearCalls = 0;
  function makeCtx() {
    return {
      font: '',
      globalAlpha: 1,
      textBaseline: '',
      lineJoin: '',
      miterLimit: 0,
      lineWidth: 0,
      strokeStyle: '',
      fillStyle: '',
      scale() {},
      measureText(s) { return { width: s.length * 14 }; },
      strokeText() {},
      fillText() {},
      clearRect() { clearCalls++; },
      drawImage() { drawCalls++; }
    };
  }
  const sandbox = {
    window: {
      devicePixelRatio: 2,
      requestAnimationFrame(fn) { rafQueue.push(fn); return rafQueue.length; },
      cancelAnimationFrame() {}
    },
    document: {
      createElement(tag) {
        const node = {
          tagName: String(tag).toUpperCase(),
          style: {},
          className: '',
          width: 0,
          height: 0,
          children: [],
          parentNode: null,
          appendChild(c) { c.parentNode = node; node.children.push(c); return c; },
          removeChild(c) { const i = node.children.indexOf(c); if (i >= 0) node.children.splice(i, 1); c.parentNode = null; },
          remove() { if (node.parentNode) node.parentNode.removeChild(node); },
          getContext(kind) { return kind === '2d' ? makeCtx() : null; }
        };
        return node;
      }
    },
    console, Date, Math, Number, String, Array, Object, Error, URL, isFinite, parseInt, parseFloat, setTimeout, clearTimeout
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'player.js'), 'utf8'), sandbox, { filename: 'js/player.js' });
  const layer = sandbox.document.createElement('div');
  layer.clientWidth = 800;
  layer.clientHeight = 400;
  const eng = new sandbox.DanmuEngine(layer, { maxOnScreen: 5, fontSize: 22 });
  assert.equal(eng._useCanvas, true);
  assert.equal(layer.children.length, 1);
  assert.equal(layer.children[0].tagName, 'CANVAS');

  eng.push({ user: 'A', text: '流畅Canvas弹幕', color: '#ff9cbe' }, { width: 800, height: 400, font: 'sans-serif' });
  assert.equal(eng._active.length, 1);
  assert.equal(layer.children.length, 1);
  assert.equal(rafQueue.length, 1);
  rafQueue.shift()(16);
  assert.equal(clearCalls >= 1, true);
  assert.equal(drawCalls, 1);

  eng.clear();
  assert.equal(eng._active.length, 0);
  assert.equal(layer.children.length, 1);
});

test('DanmuEngine uses pure pixel translate3d keyframes and cancels WAAPI animations on removal', () => {
  const harness = createDanmuHarness();
  let cancelled = 0;
  let lastKeyframes = null;
  const origCreate = harness.layer.appendChild;
  const engine = new harness.DanmuEngine(harness.layer, { maxOnScreen: 2, fontSize: 20 });
  harness.layer.clientWidth = 800;
  harness.layer.clientHeight = 400;
  const origDocCreate = engine.layer.parentNode;
  void origCreate; void origDocCreate;

  const sandbox = {
    window: {},
    document: {
      createElement(tag) {
        const node = {
          tagName: String(tag).toUpperCase(),
          style: {},
          className: '',
          textContent: '',
          children: [],
          parentNode: null,
          appendChild(c) { c.parentNode = node; node.children.push(c); return c; },
          removeChild(c) { const i = node.children.indexOf(c); if (i >= 0) node.children.splice(i, 1); c.parentNode = null; },
          remove() { if (node.parentNode) node.parentNode.removeChild(node); },
          getContext() { return { font: '', measureText(s) { return { width: s.length * 14 }; } }; },
          animate(keyframes) {
            lastKeyframes = keyframes;
            return {
              onfinish: null,
              oncancel: null,
              cancel() { cancelled++; }
            };
          }
        };
        return node;
      }
    },
    console, Date, Math, Number, String, Array, Object, Error, URL, isFinite, parseInt, parseFloat, setTimeout, clearTimeout
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'player.js'), 'utf8'), sandbox, { filename: 'js/player.js' });
  const layer = sandbox.document.createElement('div');
  layer.clientWidth = 800;
  layer.clientHeight = 400;
  const eng = new sandbox.DanmuEngine(layer, { maxOnScreen: 1, fontSize: 20 });
  try {
    eng.push({ user: 'U', text: '测试弹幕' }, { width: 800, height: 400, font: 'sans-serif' });
    assert.equal(lastKeyframes.length, 2);
    assert.match(lastKeyframes[0].transform, /^translate3d\(\d+px, \d+px, 0\)$/);
    assert.match(lastKeyframes[1].transform, /^translate3d\(-\d+px, \d+px, 0\)$/);
    eng.clear();
    assert.equal(cancelled, 1);
  } finally {
    eng.clear();
  }
});

test('DanmuEngine enforces maxOnScreen, reuses lanes and cleans up timers', () => {
  const harness = createDanmuHarness();
  const engine = new harness.DanmuEngine(harness.layer, { maxOnScreen: 2, fontSize: 20 });
  try {
    engine.push({ user: 'A', text: '第一条', color: 0xff0000 });
    engine.push({ user: 'B', text: '第二条', color: '#0f0' });
    const firstNode = harness.layer.children[0];
    engine.push({ user: 'C', text: '第三条', color: 'invalid' });

    assert.equal(engine._active.length, 2);
    assert.equal(harness.layer.children.length, 2);
    assert.equal(firstNode.parentNode, null);

    const now = Date.now();
    engine._lanes = [{ until: now + 1000 }, { until: now - 1 }, { until: now + 500 }];
    assert.equal(engine._pickLane(now, 3), 1);
    engine._lanes = [{ until: now + 1000 }, { until: now + 500 }];
    assert.equal(engine._pickLane(now, 2), 1);

    engine.setMaxOnScreen(1);
    assert.equal(engine._active.length, 1);
    assert.equal(harness.layer.children.length, 1);

    engine.running = false;
    engine.clear();
    assert.equal(engine._active.length, 0);
    assert.equal(engine._lanes.length, 0);
    assert.equal(harness.layer.children.length, 0);
  } finally {
    engine.clear();
  }
});

