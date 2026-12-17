'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter, once } = require('events');

const {
  PROFILE_BASE,
  normalizeProfile,
  parseStatusLine,
  pickStreamUrl,
  pickPlayCandidates,
  buildHeaders,
  findShaders,
  resolveProfile,
  buildMpvArgs,
  validatePlayRequest,
  MpvSession,
  createServer
} = require('./mpv-core');

test('normalizeProfile falls back to balanced', () => {
  assert.equal(normalizeProfile('quality'), 'quality');
  assert.equal(normalizeProfile('nope'), 'balanced');
  assert.equal(normalizeProfile(''), 'balanced');
});

test('parseStatusLine extracts stats and tolerates extra log text', () => {
  const line =
    '__LH_BEGIN__ time=12.3 drop=7 ddrop=1 vfps=59.94 cfps=59.94 dfps=60 ' +
    'w=1920 h=1080 hw=vaapi idle=no cache=2.5 speed=1234567 __LH_END__pa_write() failed';
  const stats = parseStatusLine(line);
  assert.ok(stats);
  assert.equal(stats.time, 12.3);
  assert.equal(stats.drop, 7);
  assert.equal(stats.decoderDrop, 1);
  assert.equal(stats.vfps, 59.94);
  assert.equal(stats.cfps, 59.94);
  assert.equal(stats.dfps, 60);
  assert.equal(stats.width, 1920);
  assert.equal(stats.height, 1080);
  assert.equal(stats.hwdec, 'vaapi');
  assert.equal(stats.idle, false);
  assert.equal(stats.cache, 2.5);
  assert.equal(stats.speed, 1234567);
});

test('parseStatusLine returns null without sentinels', () => {
  assert.equal(parseStatusLine('VO: [gpu-next] 1920x1080'), null);
  assert.equal(parseStatusLine(''), null);
});

test('pickStreamUrl prefers flv and falls back to hls', () => {
  assert.equal(pickStreamUrl({ flv: 'f', hls: 'h' }), 'f');
  assert.equal(pickStreamUrl({ hls: 'h' }), 'h');
  assert.equal(pickStreamUrl(null), '');
});

test('pickPlayCandidates keeps ordered unique playback URLs', () => {
  assert.deepEqual(pickPlayCandidates({
    url: 'https://example.com/a.flv',
    urls: ['https://example.com/a.flv', 'https://example.com/b.flv', 'https://example.com/c.m3u8']
  }), [
    'https://example.com/a.flv',
    'https://example.com/b.flv',
    'https://example.com/c.m3u8'
  ]);
  assert.deepEqual(pickPlayCandidates({ url: 'https://example.com/a.flv' }), ['https://example.com/a.flv']);
  assert.deepEqual(pickPlayCandidates({}), []);
});

test('buildHeaders adds platform referer and cookie', () => {
  const headers = buildHeaders('bilibili', 'SESSDATA=abc');
  assert.deepEqual(headers, [
    'Referer: https://live.bilibili.com/',
    'Cookie: SESSDATA=abc'
  ]);
  assert.deepEqual(buildHeaders('unknown'), []);
});

test('buildHeaders uses a Huya room referer and explicit referer overrides it', () => {
  assert.deepEqual(buildHeaders('huya', '', { roomId: '518518' }), [
    'Referer: https://www.huya.com/518518',
    'Origin: https://www.huya.com'
  ]);
  assert.deepEqual(buildHeaders('huya', '', {
    roomId: '518518',
    referer: 'https://www.huya.com/custom'
  }), [
    'Referer: https://www.huya.com/custom',
    'Origin: https://www.huya.com'
  ]);
});

test('findShaders scans directories and prefers the first match', () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-shader-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-shader-b-'));
  fs.writeFileSync(path.join(dirA, 'FSRCNNX_x2_8-0-4-1.glsl'), '// a');
  fs.writeFileSync(path.join(dirB, 'FSRCNNX_x2_8-0-4-1.glsl'), '// b');
  fs.writeFileSync(path.join(dirB, 'other.txt'), 'ignore');
  const map = findShaders([dirA, dirB, path.join(dirA, 'missing')]);
  assert.equal(map['FSRCNNX_x2_8-0-4-1.glsl'], path.join(dirA, 'FSRCNNX_x2_8-0-4-1.glsl'));
  assert.equal(map['other.txt'], undefined);
  fs.rmSync(dirA, { recursive: true, force: true });
  fs.rmSync(dirB, { recursive: true, force: true });
});

test('resolveProfile reports missing shaders but keeps base options', () => {
  const profile = resolveProfile('quality', {});
  assert.equal(profile.name, 'quality');
  assert.ok(profile.args.indexOf('--scale=ewa_lanczossharp') >= 0);
  assert.ok(profile.args.indexOf('--deband=yes') >= 0);
  assert.deepEqual(profile.shaders, []);
  assert.ok(profile.missingShaders.indexOf('FSRCNNX_x2_8-0-4-1.glsl') >= 0);
});

test('resolveProfile picks up FSRCNNX and adds interpolation for ultra', () => {
  const shaderPath = '/tmp/FSRCNNX_x2_16-0-4-1.glsl';
  const profile = resolveProfile('ultra', {
    'FSRCNNX_x2_16-0-4-1.glsl': shaderPath
  });
  assert.deepEqual(profile.shaders, [shaderPath]);
  assert.ok(profile.args.indexOf('--interpolation=yes') >= 0);
  assert.ok(profile.args.indexOf('--video-sync=display-resample') >= 0);
});

test('resolveProfile falls back from FSRCNNX HQ to fast without a missing warning', () => {
  const fast = '/tmp/FSRCNNX_x2_8-0-4-1.glsl';
  const profile = resolveProfile('ultra', {
    'FSRCNNX_x2_8-0-4-1.glsl': fast
  });
  assert.deepEqual(profile.shaders, [fast]);
  assert.deepEqual(profile.missingShaders, []);
});

test('buildMpvArgs builds a complete mpv command', () => {
  const built = buildMpvArgs({
    url: 'https://example.com/live.flv',
    title: '测试房间',
    profile: 'balanced',
    shaderMap: {},
    headers: ['Referer: https://live.bilibili.com/'],
    vo: 'gpu-next',
    hwdec: 'auto-safe'
  });
  const args = built.args;
  assert.ok(args.indexOf('--no-config') >= 0);
  assert.ok(args.indexOf('--vo=gpu-next') >= 0);
  assert.ok(args.indexOf('--hwdec=auto-safe') >= 0);
  assert.ok(args.indexOf('--cache-secs=4') >= 0);
  assert.ok(args.indexOf('--http-header-fields-append=Referer: https://live.bilibili.com/') >= 0);
  assert.equal(args[args.length - 2], '--');
  assert.equal(args[args.length - 1], 'https://example.com/live.flv');
  assert.equal(built.profile.name, 'balanced');
});

test('buildMpvArgs appends found shaders', () => {
  const shaderPath = '/tmp/FSRCNNX_x2_8-0-4-1.glsl';
  const built = buildMpvArgs({
    url: 'https://example.com/live.flv',
    title: 'x',
    profile: 'quality',
    shaderMap: { 'FSRCNNX_x2_8-0-4-1.glsl': shaderPath }
  });
  assert.ok(built.args.indexOf('--glsl-shaders-append=' + shaderPath) >= 0);
  assert.deepEqual(built.profile.missingShaders, []);
});

test('buildMpvArgs honors a request-level user agent', () => {
  const userAgent = 'HYSDK(Windows,30000002)_APP(pc_exe&7100004&official)_SDK(trans&2.40.0.6448)';
  const built = buildMpvArgs({
    url: 'https://example.com/live.flv',
    title: 'x',
    profile: 'balanced',
    shaderMap: {},
    userAgent: userAgent
  });
  assert.ok(built.args.indexOf('--user-agent=' + userAgent) >= 0);
});

test('validatePlayRequest rejects bad input and accepts stream protocols', () => {
  assert.throws(() => validatePlayRequest(null), /缺少 url/);
  assert.throws(() => validatePlayRequest({ url: 'not a url' }), /url 格式不正确/);
  assert.throws(() => validatePlayRequest({ url: 'file:///etc/passwd' }), /不支持的 url 协议/);
  assert.throws(() => validatePlayRequest({
    url: 'https://example.com/a.flv',
    urls: ['https://example.com/a.flv', 'file:///etc/passwd']
  }), /不支持的 url 协议/);
  assert.doesNotThrow(() => validatePlayRequest({ url: 'https://example.com/a.flv' }));
  assert.doesNotThrow(() => validatePlayRequest({ url: 'rtmp://example.com/live' }));
  assert.doesNotThrow(() => validatePlayRequest({ url: 'file:///tmp/a.mp4' }, { allowFile: true }));
});

test('all built-in profiles have valid required fields', () => {
  Object.keys(PROFILE_BASE).forEach((name) => {
    const p = PROFILE_BASE[name];
    assert.equal(typeof p.label, 'string');
    assert.equal(typeof p.scale, 'string');
    assert.equal(typeof p.deband, 'boolean');
    assert.equal(typeof p.interpolation, 'boolean');
    assert.ok(Array.isArray(p.shaderKeys));
  });
});

test('MpvSession tries the next CDN candidate when mpv exits with an error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-failover-'));
  const script = path.join(dir, 'fake-mpv.sh');
  const countFile = path.join(dir, 'count');
  const urlFile = path.join(dir, 'urls');
  fs.writeFileSync(script, [
    '#!/bin/sh',
    'n=0',
    '[ -f "' + countFile + '" ] && n=$(cat "' + countFile + '")',
    'n=$((n+1))',
    'echo "$n" > "' + countFile + '"',
    'for last do :; done',
    'echo "$last" >> "' + urlFile + '"',
    'if [ "$n" -eq 1 ]; then exit 2; fi',
    'sleep 3',
    'exit 0',
    ''
  ].join('\n'));
  fs.chmodSync(script, 0o755);
  const session = new MpvSession({ mpvPath: script, shaderMap: {} });
  try {
    const status = await session.play({
      url: 'https://example.com/a.flv',
      urls: ['https://example.com/a.flv', 'https://example.com/b.flv']
    });
    assert.equal(status.running, false);
    await new Promise(function (resolve) { setTimeout(resolve, 650); });
    const urls = fs.readFileSync(urlFile, 'utf8').trim().split(/\r?\n/);
    assert.deepEqual(urls, ['https://example.com/a.flv', 'https://example.com/b.flv']);
    assert.equal(session.status().running, true);
    assert.equal(session.status().line, 2);
  } finally {
    await session.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MpvSession forwards request user agent and Huya room referer to mpv', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-args-'));
  const script = path.join(dir, 'fake-mpv.sh');
  const argsFile = path.join(dir, 'args');
  fs.writeFileSync(script, [
    '#!/bin/sh',
    'printf "%s\\n" "$@" > "' + argsFile + '"',
    'sleep 3',
    'exit 0',
    ''
  ].join('\n'));
  fs.chmodSync(script, 0o755);
  const session = new MpvSession({ mpvPath: script, shaderMap: {} });
  const userAgent = 'HYSDK(Windows,30000002)_APP(pc_exe&7100004&official)_SDK(trans&2.40.0.6448)';
  try {
    await session.play({
      url: 'https://example.com/live.flv',
      platform: 'huya',
      roomId: '518518',
      userAgent: userAgent,
      referer: 'https://www.huya.com/518518'
    });
    await new Promise(function (resolve) { setTimeout(resolve, 120); });
    const lines = fs.readFileSync(argsFile, 'utf8').trim().split(/\r?\n/);
    assert.ok(lines.indexOf('--user-agent=' + userAgent) >= 0);
    assert.ok(lines.indexOf('--http-header-fields-append=Referer: https://www.huya.com/518518') >= 0);
    assert.ok(lines.indexOf('--http-header-fields-append=Origin: https://www.huya.com') >= 0);
    assert.equal(session.lastRequest.userAgent, userAgent);
    assert.equal(session.status().lineUrl, 'https://example.com/live.flv');
  } finally {
    await session.stop();
    fs.rmSync(dir, { recursive: true, force: true });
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

test('createServer exposes health, profiles and status without listening', async () => {
  const calls = {};
  const session = {
    status: function () { return { ok: true, running: false, profile: 'balanced' }; },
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
      return { ok: true, autoDowngrade: enabled };
    },
    stop: function () { return Promise.resolve(); }
  };
  const server = createServer(session, {
    profile: 'balanced',
    shaderDirs: ['/tmp/shaders'],
    shaderMap: {},
    mpvInfo: { path: 'mpv', available: true, version: 'mpv test' }
  });

  const health = await callApi(server, 'GET', '/health');
  assert.equal(health.statusCode, 200);
  assert.equal(JSON.parse(health.body).name, 'livehub-mpv-core');
  assert.equal(health.headers['access-control-allow-origin'], '*');

  const profiles = await callApi(server, 'GET', '/profiles');
  assert.equal(profiles.statusCode, 200);
  assert.equal(JSON.parse(profiles.body).profiles.length, 6);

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
});

test('createServer rejects malformed requests', async () => {
  const session = {
    status: function () { return { ok: true }; },
    play: function () { return Promise.resolve({ ok: true }); },
    changeProfile: function () { return Promise.resolve({ ok: true }); },
    setAutoDowngrade: function () { return { ok: true }; },
    stop: function () { return Promise.resolve(); }
  };
  const server = createServer(session, {});

  const badJson = await callApi(server, 'POST', '/play', '{');
  assert.equal(badJson.statusCode, 400);
  assert.match(JSON.parse(badJson.body).error, /JSON/);

  const badProfile = await callApi(server, 'POST', '/profile', { profile: 'nope' });
  assert.equal(badProfile.statusCode, 400);

  const badAuto = await callApi(server, 'POST', '/auto-downgrade', { enabled: 'yes' });
  assert.equal(badAuto.statusCode, 400);

  const missing = await callApi(server, 'GET', '/nope');
  assert.equal(missing.statusCode, 404);
});

test('setAutoDowngrade updates the live session and last request', () => {
  const session = new MpvSession({ profile: 'quality', autoDowngrade: true });
  session.lastRequest = { autoDowngrade: true };
  const result = session.setAutoDowngrade(false);
  assert.equal(result.autoDowngrade, false);
  assert.equal(session.lastRequest.autoDowngrade, false);
  assert.equal(session.setAutoDowngrade(true).autoDowngrade, true);
});

test('auto downgrade reports the previous and new profile', async () => {
  const session = new MpvSession({ profile: 'quality', autoDowngrade: true });
  session.child = {};
  session.startedAt = Date.now() - 10000;
  session.lastRequest = {
    url: 'https://example.com/live.flv',
    title: 'test',
    profile: 'quality',
    autoDowngrade: true
  };
  session.play = async function (req) {
    this.profile = req.profile;
    return this.status();
  };
  const now = Date.now();
  session._dropSamples = [
    { t: now - 4000, drop: 0, vfps: 60, cfps: 60 },
    { t: now - 3000, drop: 10, vfps: 60, cfps: 60 },
    { t: now - 1000, drop: 30, vfps: 60, cfps: 60 }
  ];
  session._onStats({ drop: 100, vfps: 60, cfps: 60 });
  const event = await once(session, 'downgrade');
  assert.equal(event[0].from, 'quality');
  assert.equal(event[0].to, 'balanced');
});
