'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { EventEmitter } = require('events');
const { PassThrough, Writable } = require('stream');

const {
  NativeSession,
  createServer,
  parseArgs,
  inspectBinary,
  resolveNativeBinary
} = require('./native-core');
const start = require('./start');

let fakePid = 1000;

class FakeChild extends EventEmitter {
  constructor(onCommand) {
    super();
    const self = this;
    this.pid = ++fakePid;
    this.exitCode = null;
    this.signalCode = null;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    let buffer = '';
    this.stdin = new Writable({
      write: function (chunk, encoding, callback) {
        buffer += chunk.toString('utf8');
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        lines.forEach(function (line) {
          if (line.trim()) onCommand(JSON.parse(line), self);
        });
        callback();
      }
    });
  }

  kill() {
    if (this.exitCode !== null || this.signalCode !== null) return true;
    this.exitCode = 0;
    process.nextTick(() => this.emit('exit', 0, null));
    return true;
  }
}

function fakeHostFactory() {
  const spawned = [];
  return {
    spawned: spawned,
    spawnImpl: function (binary, args) {
      spawned.push({ binary: binary, args: args });
      const state = {
        profile: 'balanced',
        volume: 100,
        autoDowngrade: true,
        urls: [],
        title: ''
      };
      function profileEvent() {
        return {
          type: 'profile_changed',
          profile: state.profile,
          label: state.profile,
          shaders: ['FSRCNNX_x2_8-0-4-1.glsl'],
          missing_shaders: ['FSRCNNX_x2_8-0-4-1.glsl'],
          auto_downgrade: state.autoDowngrade
        };
      }
      const child = new FakeChild(function (msg, host) {
        function out(value) {
          host.stdout.write(JSON.stringify(value) + '\n');
        }
        if (msg.type === 'play') {
          state.urls = msg.urls || [];
          state.title = msg.title || '';
          state.profile = msg.profile || state.profile;
          state.autoDowngrade = msg.autoDowngrade !== false;
          out(profileEvent());
          out({ type: 'playback_started', profile: state.profile, line: 1, line_count: state.urls.length });
          out({ type: 'state', paused: false, muted: false, volume: state.volume });
          out({ type: 'ack', id: msg.id, ok: true });
          if (msg.title === 'auto-drop') {
            setTimeout(function () {
              state.profile = 'balanced';
              out(profileEvent());
              out({ type: 'auto_downgrade', from: 'quality', to: 'balanced', reason: '丢帧 20 帧' });
            }, 40);
          }
        } else if (msg.type === 'status') {
          out({
            type: 'status',
            id: msg.id,
            status: {
              running: true,
              idle: false,
              profile: state.profile,
              profileLabel: state.profile,
              autoDowngrade: state.autoDowngrade,
              title: state.title,
              line: 1,
              lineCount: state.urls.length,
              paused: false,
              muted: false,
              volume: state.volume,
              time: 12.5,
              drop: 2,
              decoderDrop: 1,
              vfps: 60,
              cfps: 60,
              dfps: 60,
              width: 1920,
              height: 1080,
              hwdec: 'vaapi',
              cache: 1.5,
              speed: 1000000,
              shaders: [],
              missingShaders: []
            }
          });
        } else if (msg.type === 'set-volume') {
          state.volume = msg.volume;
          out({ type: 'state', paused: false, muted: false, volume: state.volume });
          out({ type: 'ack', id: msg.id, ok: true });
        } else if (msg.type === 'set-profile') {
          state.profile = msg.profile;
          out(profileEvent());
          out({ type: 'ack', id: msg.id, ok: true });
        } else if (msg.type === 'set-auto-downgrade') {
          state.autoDowngrade = !!msg.enabled;
          out({ type: 'auto_downgrade_changed', enabled: state.autoDowngrade });
          out({ type: 'ack', id: msg.id, ok: true });
        } else if (msg.type === 'stop') {
          out({ type: 'stopped' });
          out({ type: 'ack', id: msg.id, ok: true });
        } else if (msg.type === 'quit') {
          out({ type: 'ack', id: msg.id, ok: true });
          setTimeout(function () {
            child.exitCode = 0;
            child.emit('exit', 0, null);
          }, 10);
        }
      });
      process.nextTick(function () {
        child.stdout.write(JSON.stringify({ type: 'ready', protocol: 1, version: 'fake-native' }) + '\n');
      });
      return child;
    }
  };
}

function delay(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

test('NativeSession maps JSON Lines events to the legacy HTTP status shape', async () => {
  const fake = fakeHostFactory();
  const session = new NativeSession({
    binary: 'livehub-player',
    profile: 'balanced',
    autoDowngrade: true,
    shaderMap: {},
    spawnImpl: fake.spawnImpl
  });
  try {
    const status = await session.play({
      url: 'https://example.com/a.flv',
      urls: ['https://example.com/a.flv', 'https://example.com/b.flv'],
      title: '测试直播间',
      profile: 'quality',
      platform: 'bilibili',
      roomId: '123',
      userAgent: 'LiveHubTest/1.0',
      autoDowngrade: true
    });
    assert.equal(status.backend, 'libmpv-native');
    assert.equal(status.running, true);
    assert.equal(status.profile, 'quality');
    assert.equal(status.title, '测试直播间');
    assert.equal(status.lineCount, 2);
    assert.equal(status.lineUrl, 'https://example.com/a.flv');
    assert.equal(status.last.width, 1920);
    assert.equal(status.last.height, 1080);
    assert.equal(status.last.hwdec, 'vaapi');
    assert.deepEqual(status.shaders.missing, ['FSRCNNX_x2_8-0-4-1.glsl']);
    assert.equal(fake.spawned.length, 1);
    const args = fake.spawned[0].args;
    assert.ok(args.indexOf('--control-stdio') >= 0);
    assert.ok(args.indexOf('--profile') >= 0);
  } finally {
    await session.stop();
  }
});

test('NativeSession changes profile without restarting and follows auto downgrade', async () => {
  const fake = fakeHostFactory();
  const session = new NativeSession({
    binary: 'livehub-player',
    profile: 'balanced',
    shaderMap: {},
    spawnImpl: fake.spawnImpl
  });
  try {
    await session.play({
      url: 'https://example.com/a.flv',
      title: '普通测试',
      profile: 'quality'
    });
    const pid = session.child.pid;
    const changed = await session.changeProfile('smooth');
    assert.equal(changed.profile, 'smooth');
    assert.equal(session.child.pid, pid);
    assert.equal(fake.spawned.length, 1);

    await session.play({
      url: 'https://example.com/a.flv',
      title: 'auto-drop',
      profile: 'quality'
    });
    await delay(100);
    const after = await session.refreshStatus();
    assert.equal(after.profile, 'balanced');
    assert.equal(after.autoDowngradedTo, 'balanced');
    assert.match(after.autoDowngradeReason, /丢帧/);
  } finally {
    await session.stop();
  }
});

test('NativeSession stops playback and shuts the native host down', async () => {
  const fake = fakeHostFactory();
  const session = new NativeSession({
    binary: 'livehub-player',
    spawnImpl: fake.spawnImpl
  });
  await session.play({ url: 'https://example.com/a.flv', title: '停止测试' });
  const stopped = await session.stop();
  assert.equal(stopped.running, false);
  assert.equal(stopped.last.idle, true);
  assert.equal(session.child, null);
});

test('Native volume can start muted and be changed without restarting playback', async () => {
  const fake = fakeHostFactory();
  const session = new NativeSession({ spawnImpl: fake.spawnImpl });
  const server = createServer(session);
  try {
    const started = await session.play({ url: 'https://example.com/live.flv', volume: 0 });
    assert.equal(started.volume, 0);

    const changed = await callApi(server, 'POST', '/volume', { volume: 42 });
    assert.equal(changed.statusCode, 200);
    assert.equal((await session.refreshStatus()).volume, 42);
    assert.equal(fake.spawned.length, 1);

    for (const volume of [-1, 101, '50', null]) {
      const invalid = await callApi(server, 'POST', '/volume', { volume: volume });
      assert.equal(invalid.statusCode, 400);
    }
  } finally {
    await session.stop();
  }
});

test('NativeSession desktop mode embeds Web UI and keeps the shell alive between rooms', async () => {
  const fake = fakeHostFactory();
  const uiUrl = 'http://127.0.0.1:8095/?embed=1&core=http%3A%2F%2F127.0.0.1%3A8790';
  const session = new NativeSession({
    binary: 'livehub-player',
    desktop: true,
    uiUrl: uiUrl,
    spawnImpl: fake.spawnImpl
  });
  const hostArgs = session._hostArgs();
  assert.ok(hostArgs.includes('--embed'));
  assert.equal(hostArgs[hostArgs.indexOf('--ui-url') + 1], uiUrl);

  await session.play({ url: 'https://example.com/a.flv', title: '桌面内嵌测试' });
  const firstPid = session.child.pid;
  const stopped = await session.stop();
  assert.equal(stopped.running, false);
  assert.equal(session.child && session.child.pid, firstPid);
  assert.equal(session.child.exitCode, null);

  await session.stop(true);
  assert.equal(session.child, null);
});

test('NativeSession serializes rapid stop and respawns the host for the next room', async () => {
  const fake = fakeHostFactory();
  const session = new NativeSession({
    binary: 'livehub-player',
    spawnImpl: fake.spawnImpl
  });
  try {
    await session.play({ url: 'https://example.com/a.flv', title: '房间 A' });
    const firstPid = session.child.pid;
    const stopping = session.stop();
    const next = session.play({ url: 'https://example.com/b.flv', title: '房间 B' });
    const results = await Promise.all([stopping, next]);
    assert.equal(results[0].running, false);
    assert.equal(results[1].running, true);
    assert.equal(results[1].title, '房间 B');
    assert.notEqual(session.child.pid, firstPid);
    assert.equal(fake.spawned.length, 2);
  } finally {
    await session.stop();
  }
});

function apiResponse(finish) {
  let ended = false;
  return {
    statusCode: 200,
    headers: {},
    headersSent: false,
    body: '',
    setHeader: function (name, value) {
      this.headers[String(name).toLowerCase()] = value;
    },
    writeHead: function (code, headers) {
      this.statusCode = code;
      this.headersSent = true;
      Object.assign(this.headers, headers || {});
    },
    end: function (chunk) {
      if (ended) return;
      ended = true;
      this.body = chunk == null ? '' : String(chunk);
      finish({
        statusCode: this.statusCode,
        headers: this.headers,
        body: this.body
      });
    }
  };
}

function callApi(server, method, url, body) {
  return new Promise(function (resolve, reject) {
    const req = new EventEmitter();
    req.method = method;
    req.url = url;
    req.headers = {};
    const timer = setTimeout(function () {
      reject(new Error('API test timeout'));
    }, 1000);
    const res = apiResponse(function (result) {
      clearTimeout(timer);
      resolve(result);
    });
    const handler = server.listeners('request')[0];
    handler(req, res);
    if (body !== undefined) {
      req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    }
    if (method === 'POST' || body !== undefined) {
      process.nextTick(function () { req.emit('end'); });
    }
  });
}

test('createServer is compatible with the existing Web UI API', async () => {
  const calls = {};
  const session = {
    status: function () { return { ok: true, running: false, profile: 'balanced' }; },
    refreshStatus: function () { return Promise.resolve(this.status()); },
    play: function (body) {
      calls.play = body;
      return Promise.resolve({ ok: true, profile: body.profile });
    },
    changeProfile: function (profile) {
      calls.profile = profile;
      return Promise.resolve({ ok: true, profile: profile });
    },
    setAutoDowngrade: function (enabled) {
      calls.autoDowngrade = enabled;
      return Promise.resolve({ ok: true, autoDowngrade: enabled });
    },
    stop: function () { return Promise.resolve(); }
  };
  const server = createServer(session, {
    profile: 'balanced',
    shaderDirs: ['/tmp/shaders'],
    shaderMap: {},
    nativeInfo: { path: '/tmp/livehub-player', available: true, version: 'livehub-player test' }
  });

  const health = await callApi(server, 'GET', '/health');
  assert.equal(health.statusCode, 200);
  const healthBody = JSON.parse(health.body);
  assert.equal(healthBody.backend, 'libmpv-native');
  assert.equal(healthBody.name, 'livehub-native-core');

  const profiles = await callApi(server, 'GET', '/profiles');
  const profileBody = JSON.parse(profiles.body);
  assert.equal(profileBody.profiles.length, 6);
  assert.ok(profileBody.profiles.every(function (p) { return p.interruptive === false; }));

  const played = await callApi(server, 'POST', '/play', {
    url: 'https://example.com/live.flv',
    profile: 'quality'
  });
  assert.equal(played.statusCode, 200);
  assert.equal(calls.play.profile, 'quality');

  const profile = await callApi(server, 'POST', '/profile', { profile: 'smooth' });
  assert.equal(profile.statusCode, 200);
  assert.equal(calls.profile, 'smooth');

  const auto = await callApi(server, 'POST', '/auto-downgrade', { enabled: false });
  assert.equal(auto.statusCode, 200);
  assert.equal(calls.autoDowngrade, false);

  const stopped = await callApi(server, 'POST', '/stop');
  assert.equal(stopped.statusCode, 200);

  const badProfile = await callApi(server, 'POST', '/profile', { profile: 'nope' });
  assert.equal(badProfile.statusCode, 400);
  const badAuto = await callApi(server, 'POST', '/auto-downgrade', { enabled: 'yes' });
  assert.equal(badAuto.statusCode, 400);
  const missing = await callApi(server, 'GET', '/nope');
  assert.equal(missing.statusCode, 404);
});

test('createServer reports a missing native binary clearly', async () => {
  const session = {
    status: function () { return { ok: true }; },
    refreshStatus: function () { return Promise.resolve(this.status()); },
    play: function () { return Promise.resolve({ ok: true }); },
    changeProfile: function () { return Promise.resolve({ ok: true }); },
    setAutoDowngrade: function () { return Promise.resolve({ ok: true }); },
    stop: function () { return Promise.resolve(); }
  };
  const server = createServer(session, {
    nativeInfo: { available: false, error: '未找到 livehub-player' }
  });
  const health = await callApi(server, 'GET', '/health');
  assert.equal(health.statusCode, 503);
  assert.match(JSON.parse(health.body).error, /未找到/);
  const play = await callApi(server, 'POST', '/play', { url: 'https://example.com/a.flv' });
  assert.equal(play.statusCode, 503);
});

test('parseArgs supports native core options and start.js picks the native core', () => {
  const opts = parseArgs([
    'node', 'native-core.js',
    '--port', '8789',
    '--binary', '/tmp/livehub-player',
    '--profile', 'ultra',
    '--headless',
    '--no-auto-downgrade',
    '--shader-dir', '/tmp/shaders'
  ]);
  assert.equal(opts.port, 8789);
  assert.equal(opts.binary, '/tmp/livehub-player');
  assert.equal(opts.profile, 'ultra');
  assert.equal(opts.headless, true);
  assert.equal(opts.autoDowngrade, false);
  assert.deepEqual(opts.shaderDirs, ['/tmp/shaders']);

  const desktop = parseArgs([
    'node', 'native-core.js',
    '--port', '8791',
    '--desktop'
  ]);
  assert.equal(desktop.desktop, true);
  assert.equal(desktop.uiUrl,
    'http://127.0.0.1:8095/?embed=1&core=http%3A%2F%2F127.0.0.1%3A8791');

  const defaultStart = start.parseArgs([]);
  assert.equal(defaultStart.core, 'native');

  const started = start.parseArgs(['--core', 'native', '--profile', 'quality']);
  assert.equal(started.core, 'native');
  assert.equal(started.profile, 'quality');

  const mpvFallback = start.parseArgs(['--core', 'mpv']);
  assert.equal(mpvFallback.core, 'mpv');
  const desktopStart = start.parseArgs(['--desktop', '--core-port', '8792']);
  assert.equal(desktopStart.desktop, true);
  assert.equal(desktopStart.corePort, 8792);
  assert.equal(desktopStart.open, false);
  assert.throws(function () {
    start.parseArgs(['--core', 'unknown']);
  }, /--core/);
  assert.throws(function () {
    start.parseArgs(['--desktop', '--core', 'mpv']);
  }, /--desktop/);

  const missing = inspectBinary('/definitely/not/a/real/livehub-player');
  assert.equal(missing.available, false);
  assert.ok(missing.error);

  const explicit = resolveNativeBinary('/definitely/not/a/real/livehub-player');
  assert.equal(explicit.available, false);
  assert.match(explicit.error, /指定的原生播放器不可用/);
});

test('start.waitForHttp resolves once the local service is ready', async () => {
  const server = http.createServer(function (req, res) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise(function (resolve) { server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  try {
    await start.waitForHttp('http://127.0.0.1:' + port + '/health', 2000);
  } finally {
    await new Promise(function (resolve) { server.close(resolve); });
  }
});

test('native-core exposes nativeDanmu capability and forwards danmu commands', async () => {
  const received = [];
  const session = new NativeSession({
    binary: 'fake-livehub-player',
    spawnImpl: function () {
      const child = new FakeChild(function (msg, host) {
        received.push(msg);
        if (msg.type === 'play') {
          host.stdout.write(JSON.stringify({ type: 'ack', id: msg.id, ok: true }) + '\n');
        } else if (msg.type === 'status') {
          host.stdout.write(JSON.stringify({ type: 'status', id: msg.id, status: { running: true, idle: false } }) + '\n');
        } else if (msg.type === 'stop' || msg.type === 'quit') {
          host.stdout.write(JSON.stringify({ type: 'ack', id: msg.id, ok: true }) + '\n');
          if (msg.type === 'quit') host.kill();
        }
      });
      process.nextTick(() => {
        child.stdout.write(JSON.stringify({ type: 'ready', protocol: 1, version: '0.1.0' }) + '\n');
      });
      return child;
    }
  });
  const server = createServer(session, {
    nativeInfo: { path: 'fake-livehub-player', available: true, version: '0.1.0' }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  async function post(pathname, body) {
    const res = await fetch('http://127.0.0.1:' + port + pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    });
    return { status: res.status, body: await res.json() };
  }
  try {
    const healthRes = await fetch('http://127.0.0.1:' + port + '/health');
    const health = await healthRes.json();
    assert.equal(health.capabilities.nativeDanmu, true);

    await post('/danmu-config', { enabled: true, fontSize: 26, area: 0.5, speed: 1.2, maxOnScreen: 20, opacity: 0.9 });
    await post('/play', { url: 'https://example.com/live.flv', title: 'danmu-test' });
    const dmRes = await post('/danmu', { items: [{ text: '流畅弹幕', color: '#ff4f5e' }] });
    assert.equal(dmRes.status, 200);
    assert.equal(dmRes.body.sent, 1);
    const clearRes = await post('/danmu-clear', {});
    assert.equal(clearRes.status, 200);

    const diagRes = await fetch('http://127.0.0.1:' + port + '/diagnostics');
    const diag = await diagRes.json();
    assert.equal(diagRes.status, 200);
    assert.equal(diag.ok, true);
    assert.equal(diag.backend, 'libmpv-native');
    assert.ok(Array.isArray(diag.stderrTail));

    assert.ok(received.some((m) => m.type === 'danmu-config' && m.fontSize === 26));
    assert.ok(received.some((m) => m.type === 'danmu' && m.items && m.items[0].text === '流畅弹幕'));
    assert.ok(received.some((m) => m.type === 'danmu-clear'));
    await session.stop(true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
