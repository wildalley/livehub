'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'css', 'app.css'), 'utf8');
const app = fs.readFileSync(path.join(root, 'js', 'app.js'), 'utf8');

const REQUIRED_IDS = [
  'appShell', 'homeView', 'favoritesView', 'watchView', 'stage', 'video', 'filterCanvas',
  'roomInput', 'playBtn', 'platformTabs', 'favBtn', 'stopBtn', 'settingsBtn', 'railEngineDot',
  'spotlightCard', 'spotlightCover', 'spotlightPlatform', 'spotlightTitle', 'spotlightMeta',
  'spotlightPlayBtn', 'spotlightFavBtn', 'homeEngineStatus', 'homeProfileLabel', 'homeProfileDesc',
  'homeEngineMetrics', 'quickNativeToggle', 'engineSettingsLink', 'homeFavPreview', 'viewAllFavsBtn',
  'homeSectionTitle', 'roomListMeta', 'refreshListBtn', 'roomList', 'recentSection', 'recentList',
  'favCount', 'favList', 'watchPlatformPill', 'watchTitle', 'watchAnchor', 'watchArea',
  'watchFavBtn', 'backHomeBtn', 'enhancePanel', 'enhanceToggleBtn', 'enhanceBody', 'engineModeLabel',
  'enableNativeQuickBtn', 'profileGrid', 'metricResolution', 'metricFps', 'metricDrop', 'metricDecode',
  'webEnhanceQuick', 'enhanceNote', 'danmuStatusText', 'danmuOn', 'dmSpeed', 'danmuFeed', 'eventLog',
  'miniPlayer', 'miniTitle', 'miniMeta', 'miniReturnBtn', 'miniStopBtn', 'settingsDrawerMask',
  'settingsDrawer', 'closeSettingsBtn', 'toastWrap'
];

test('index.html keeps every DOM id referenced by the app and has no duplicates', () => {
  const ids = Array.from(html.matchAll(/\bid="([^"]+)"/g), function (match) { return match[1]; });
  const unique = new Set(ids);
  assert.equal(unique.size, ids.length, 'duplicate id found');
  REQUIRED_IDS.forEach(function (id) {
    assert.equal(unique.has(id), true, 'missing id: ' + id);
  });
  for (const match of app.matchAll(/\$\('([A-Za-z0-9_-]+)'\)/g)) {
    assert.equal(unique.has(match[1]), true, 'app.js references missing id: ' + match[1]);
  }
});

test('layout is a compact top-nav aggregator without heavy backdrop blur', () => {
  assert.match(html, /class="app-header"/);
  assert.match(html, /class="spotlight-strip"/);
  assert.match(html, /class="live-grid"/);
  assert.match(css, /\.live-grid\s*\{[^}]*repeat\(auto-fill, minmax\(224px, 1fr\)\)/);
  assert.doesNotMatch(css, /backdrop-filter\s*:/);
});

test('accent color follows the active platform and settings drawer is grouped into tabs', () => {
  ['bilibili', 'douyu', 'huya', 'douyin'].forEach(function (platform) {
    assert.match(css, new RegExp('html\\[data-platform="' + platform + '"\\]\\s*\\{[^}]*--plat:'));
  });
  assert.match(html, /setAttribute\('data-platform', plat\)/);
  assert.match(app, /function syncAccentPlatform\(\)/);
  assert.match(html, /id="drawerTabs"/);
  ['appearance', 'playback', 'danmu', 'account', 'diag'].forEach(function (tab) {
    assert.match(html, new RegExp('data-settings-tab="' + tab + '"'));
    assert.match(html, new RegExp('data-settings-pane="' + tab + '"'));
  });
  assert.match(app, /function setSettingsTab\(tab\)/);
  assert.doesNotMatch(html, /SIGNAL DECK|SAVED CHANNELS|WATCH HISTORY|VIDEO PIPELINE|LIVE CHAT|PREFERENCES/);
});

test('native libmpv playback is enabled by default without requiring external mpv', () => {
  assert.match(app, /var savedMode = stored\('livehub_native_mode', ''\);\s*state\.native\.enabled = savedMode === '' \? true : savedMode === '1';/);
  assert.match(html, /内置 libmpv/);
  assert.match(html, /无需单独安装 mpv 命令/);
  assert.doesNotMatch(app, /本机 mpv 不可用/);
});

test('desktop embed shell renders libmpv behind a transparent WebKit stage and keeps danmu above it', () => {
  assert.match(app, /state\.native\.embedded = hasEmbedBridge && embedParams\.get\('embed'\) === '1'/);
  assert.match(app, /embedParams\.get\('core'\)/);
  assert.match(app, /messageHandlers\.livehub/);
  assert.match(app, /type:\s*'stage-rect'/);
  assert.match(app, /stage\.classList\.toggle\('native-playing'/);
  assert.match(app, /\(!state\.native\.active \|\| state\.native\.embedded\)/);
  assert.match(css, /html\.embed-shell,\s*body\.embed-shell\s*\{[^}]*background:\s*transparent/s);
  assert.match(css, /body\.embed-shell #appShell,\s*body\.embed-shell \.workspace,\s*body\.embed-shell \.view-stack,\s*body\.embed-shell #watchView,\s*body\.embed-shell \.watch-layout,\s*body\.embed-shell \.watch-main\s*\{[^}]*background:\s*transparent/s);
  assert.match(css, /body\.embed-shell \.stage\s*\{[^}]*background:\s*transparent/s);
  assert.match(css, /body\.embed-shell \.stage\.native-playing video,\s*body\.embed-shell \.stage\.native-playing #filterCanvas\s*\{[^}]*visibility:\s*hidden/s);
});

test('theme system defines both light and dark tokens and exposes toggle controls', () => {
  assert.match(html, /id="themeToggleBtn"/);
  assert.match(html, /id="themeSeg"/);
  assert.match(html, /id="watchAvatar"/);
  assert.match(html, /id="watchOnline"/);
  assert.match(html, /id="streamInfoBtn"/);
  assert.match(html, /id="streamStatsOverlay"/);
  assert.match(html, /id="stageContextMenu"/);
  assert.match(css, /\.select-trigger-label\s*\{[^}]*text-overflow:\s*ellipsis/s);
  assert.match(css, /\[data-theme="dark"\]/);
  assert.match(css, /\[data-theme="light"\]/);
  assert.match(app, /livehub_theme/);
  assert.doesNotMatch(app, /document\.addEventListener\('scroll',\s*scheduleStageRect,\s*true\)/);
});

test('multi-platform responsive layout and native GPU danmaku bridge are wired', () => {
  assert.match(html, /viewport-fit=cover/);
  assert.match(html, /class="header-center"/);
  assert.match(html, /id="sideRail"/);
  assert.match(html, /id="historyView"/);
  assert.match(html, /id="mobileTabbar"/);
  assert.match(html, /id="uiModeSeg"/);
  assert.match(html, /id="biliQrBtn"/);
  assert.match(html, /id="biliQrCanvas"/);
  assert.match(html, /id="copyDiagBtn"/);
  assert.match(html, /id="reportIssueBtn"/);
  assert.match(html, /id="danmuCtrlGroup"/);
  assert.match(html, /id="stageBrightnessMask"/);
  assert.match(html, /id="stageGestureHud"/);
  assert.match(html, /drawer-advanced/);
  assert.match(css, /\.side-rail\s*\{/);
  assert.match(css, /\.player-frame\.is-playing:not\(\.controls-visible\) \.controls/);
  assert.match(css, /\.controls \.select-options,\s*\.controls \.danmu-options/);
  assert.match(css, /\.volume-popover\s*\{/);
  assert.match(css, /\[data-ui-mode="tv"\]/);
  assert.match(css, /\[data-ui-mode="mobile"\]/);
  assert.match(css, /\.select-picker\[data-picker-id="lineSel"\]/);
  assert.match(css, /body\.route-watch \.view-stack/);
  assert.match(app, /useNativeDanmuOverlay/);
  assert.match(app, /\/danmu-config/);
  assert.match(app, /\/bili-qr\/generate/);
  assert.match(app, /buildDiagnosticMarkdown/);
  assert.match(app, /setStageBrightness/);
  assert.match(app, /showStageGestureHud/);
  assert.match(app, /'线路 ' \+ num/);
  assert.match(app, /handleTvSpatialNav/);
});

test('Bilibili QR helper extracts SESSDATA from Set-Cookie or redirect URL and QR encoder produces valid matrices', () => {
  const proxy = require('./proxy');
  const qr = require('../js/qr');

  const fromHeader = proxy.extractBiliCookiesFromPoll(
    ['SESSDATA=abc%2C123; Domain=.bilibili.com; Path=/; HttpOnly', 'bili_jct=csrf9; Path=/'],
    ''
  );
  assert.equal(fromHeader.sessdata, 'abc%2C123');
  assert.equal(fromHeader.biliJct, 'csrf9');

  const fromUrl = proxy.extractBiliCookiesFromPoll(
    [],
    'https://passport.biligame.com/x/passport-login/web/crossDomain?DedeUserID=42&SESSDATA=tok_xyz&bili_jct=jct1'
  );
  assert.equal(fromUrl.sessdata, 'tok_xyz');
  assert.equal(fromUrl.dedeUserId, '42');
  assert.equal(fromUrl.biliJct, 'jct1');

  assert.equal(qr._bchFormatBits(0), 0x5412);
  assert.equal(qr._bchVersionBits(7), 0x7c94);
  const matrix = qr.encode('https://passport.bilibili.com/h5-app/passport/login/scan?navhide=1&qrcode_key=0123456789abcdef0123456789abcdef');
  assert.equal(matrix.version, 7);
  assert.equal(matrix.size, 45);
});

test('Android fullscreen bridge and player agree on entry, exit and system back', () => {
  const activity = fs.readFileSync(path.join(root,
    'src-tauri/gen/android/app/src/main/java/app/livehub/MainActivity.kt'), 'utf8');
  const bridge = activity.match(/addWebMessageListener\(webView, "(\w+)"/)[1];
  const exitEvent = activity.match(/dispatchEvent\(new Event\('([^']+)'\)/)[1];
  assert.ok(app.includes("window.addEventListener('" + exitEvent + "'"));
  assert.match(activity, /"enter" -> setFullscreen\(true\)/);
  assert.match(activity, /"exit" -> setFullscreen\(false\)/);

  const messages = [];
  const window = { [bridge]: { postMessage: message => messages.push(message) } };
  const classes = new Set();
  const levels = {};
  const panel = { insertBefore(node) { node.parent = this; } };
  const statsLevels = { appendChild(node) { node.parent = this; } };
  const frame = {
    classList: {
      contains: name => classes.has(name),
      toggle: (name, active) => active ? classes.add(name) : classes.delete(name)
    },
    requestFullscreen() { assert.fail('Android must bypass Wry HTML fullscreen'); }
  };
  const document = { documentElement: { classList: frame.classList } };
  const source = app.slice(app.indexOf('function setPlayerFullscreen('), app.indexOf('function syncSelectPicker('));
  const toggle = require('node:vm').runInNewContext(source + '\nsetPlayerFullscreen', {
    window, document, isAndroid: true, state: { native: { embedded: false } },
    $: id => ({ playerFrame: frame, mobileLevels: levels, enhancePanel: panel, statsLevels })[id],
    resetAndroidSample() {}, stopAndroidSession() { assert.fail("rotation stopped playback"); }, setStatsHudVisible(visible) { assert.equal(visible, false); },
    showPlayerControls() {}, scheduleStageRectSettled() {}
  });
  toggle(true);
  toggle(true);
  assert.ok(classes.has('player-expanded'));
  assert.equal(levels.parent, statsLevels);
  assert.match(html, /id="streamStatsOverlay"[^]*?id="statsLevels"[^]*?<\/aside>/);
  assert.doesNotMatch(css, /\.player-fullscreen::after/);
  toggle(false);
  toggle(false);
  assert.equal(classes.size, 0);
  assert.equal(levels.parent, panel);
  assert.deepEqual(messages, ['enter', 'exit']);
});

test('bundled playback libraries load synchronously before the player without network access', () => {
  const vm = require('node:vm');
  const context = { navigator: { userAgent: 'Android' }, console, setTimeout, clearTimeout, URL, TextDecoder, performance };
  context.self = context.window = context;
  const scripts = [...html.matchAll(/<script\b[^>]*src="([^"?]+)/g)].map(match => match[1]);
  const player = scripts.indexOf('js/player.js');
  assert.ok(player >= 0);
  for (const name of ['flv-1.6.2', 'hls-1.5.13']) {
    const file = 'js/' + name + '.min.js';
    assert.ok(scripts.indexOf(file) >= 0 && scripts.indexOf(file) < player);
    assert.ok(html.includes('<script src="' + file + '"></script>'));
    vm.runInNewContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  }
  assert.equal(context.flvjs.version, '1.6.2');
  assert.equal(typeof context.flvjs.createPlayer, 'function');
  assert.equal(context.Hls.version, '1.5.13');
  assert.equal(typeof context.Hls, 'function');
});

test('Android waits for native readiness, ignores stale replies and restores the original web line', () => {
  const events = {}, commands = [], restored = [];
  const toggle = { addEventListener(_, fn) { this.click = fn; } };
  const playerFrame = { classList: { contains: () => true } };
  const stage = { getBoundingClientRect: () => ({ left: 12, top: 300, width: 360, height: 202 }) };
  let timeout;
  const window = { innerWidth: 384,
    LiveHubFullscreen: { postMessage(value) { commands.push(JSON.parse(value)); } },
    addEventListener(type, fn) { events[type] = fn; }
  };
  const player = {
    _activeKind: 'flv', _activeIndex: 1,
    _flvCandidates: ['', 'http://127.0.0.1:8095/stream?url=test'],
    prepareStream(stream) { this.currentStream = stream; },
    loadStream() { assert.fail('unexpected second decoder'); },
    destroy() { this.destroyed = true; },
    playLine(kind, index) { restored.push([kind, index]); return true; }
  };
  const document = { documentElement: { classList: new Set() }, addEventListener() {} };
  document.documentElement.classList.remove = document.documentElement.classList.delete;
  const video = { volume: 0.65, muted: false, addEventListener(name, fn) { events[name] = fn; } };
  const sandbox = {
    window, video, player, document, location: { origin: 'http://127.0.0.1:8095' },
    lineSel: null, lastStageRect: '', stageCenter: null, PROFILE_META: { ultra: {} },
    syncStageHole() {}, scheduleStageRectSettled() {}, syncEngineUI() {}, updateEnhanceMetrics() {},
    syncProfileUI() {}, store() {}, stopNativePolling() {}, setStageUnmuteVisible() {}, syncLineUI() {},
    applyWebFilters() {}, activeLineLabel() {}, syncMuteUI() {}, syncChrome() {},
    streamLines: () => [{ kind: 'flv', index: 1 }],
    state: { route: 'watch', playing: true, currentStream: {}, native: { profile: 'ultra' } }, androidPolicy: { ready: true },
    MobileRenderer: { modes: () => ({ upscale: true, interpolate: true }) },
    mobileScale: '1.5', mobileMotion: 'fine',
    $: id => ({ androidEngine: toggle, playerFrame, stage, statsLevels: {} })[id],
    mobileRenderer: { stop() {} }, setTimeout(fn) { timeout = fn; }, clearTimeout() {}, performance,
    log() {}, toast() {}, setStageState() {}, updateStreamStatsHud() {}
  };
  const src = app.slice(app.indexOf('  var androidSession ='), app.indexOf('  function playNative('));
  require('node:vm').runInNewContext(src + '\ninitAndroidEngine()', sandbox);
  const emit = (id, status) => events['livehub-media']({ detail: { id, status } });
  toggle.click();
  emit(1, 'fallback');
  assert.ok(!player.destroyed);
  toggle.click();
  emit(1, 'ready');
  assert.ok(!player.destroyed);
  emit(2, 'ready');
  assert.ok(player.destroyed);
  assert.equal(commands.at(-1).volume, 0.65);
  assert.equal(commands.at(-1).action, 'levels');
  assert.deepEqual(commands.at(-1).levels, { scale: '1.5', motion: 'fine', anime: false });
  video.muted = true;
  events.volumechange();
  assert.equal(commands.at(-1).volume, 0);
  emit(2, 'fallback');
  assert.deepEqual(restored, [['flv', 1]]);
  assert.equal(document.documentElement.classList.size, 0);
  events['livehub-levels']({ detail: { profile: 'ultra', scale: '2', motion: 'eco' } });
  sandbox.startWebPlayback(sandbox.state.currentStream, 'huya');
  assert.equal(commands.at(-1).action, 'play');
  assert.equal(commands.at(-1).rect.y, 300);
  const stale = timeout;
  emit(3, 'fallback');
  assert.equal(restored.length, 2);
  sandbox.startWebPlayback(sandbox.state.currentStream, 'huya');
  stale();
  emit(3, 'fallback');
  assert.equal(restored.length, 2);
  emit(4, 'ready');
  assert.deepEqual(commands.at(-1).levels, { scale: '2', motion: 'eco', anime: false });
  sandbox.startWebPlayback(sandbox.state.currentStream, 'huya');
  timeout();
  emit(5, 'fallback');
  assert.equal(restored.length, 3);

  player._flvCandidates[0] = 'http://127.0.0.1:8095/stream?url=alternate';
  sandbox.streamLines = () => [{ kind: 'flv', index: 1 }, { kind: 'flv', index: 0 }];
  sandbox.startWebPlayback(sandbox.state.currentStream, 'douyu');
  events['livehub-media']({ detail: { id: 6, status: 'fallback', buffer: 7491, audioHz: 0 } });
  assert.equal(commands.at(-1).url, player._flvCandidates[0]);
  assert.equal(restored.length, 3);
  emit(7, 'fallback');
  assert.equal(restored.length, 4);
  assert.deepEqual(restored.at(-1), ['flv', 0]);
});

test('chat reconnects stay inline and counters cannot displace the right-aligned status', () => {
  const heading = html.match(/<div class="danmu-heading">([\s\S]*?)<\/div>/)[1];
  assert.ok(heading.includes('danmuStatusText'));
  assert.ok(!heading.includes('danmuCounts'));
  assert.match(html, /id="enhanceBody"[^]*?id="danmuCounts"[^]*?id="enhanceNote"/);
  assert.match(css, /#danmuStatusText\s*\{[^}]*margin-inline-start: auto/);
  const source = app.slice(app.indexOf('onDanmuStatus: function'), app.indexOf('\n  };', app.indexOf('onDanmuStatus: function')));
  const labels = { error: '出错', reconnecting: '重连中', connected: '已连接' };
  const statuses = [];
  const handler = require('node:vm').runInNewContext('({' + source + '}).onDanmuStatus', {
    DANMU_STATUS_LABELS: labels, DANMU_STATUS_KINDS: { error: 'bad' },
    setDanmuStatus(text) { statuses.push(text); }, log() {},
    danmuFeed: { querySelector() { return {}; } }, toast() { assert.fail('unexpected chat toast'); }
  });
  for (const status of ['error', 'reconnecting', 'connected', 'error', 'reconnecting']) handler(status);
  assert.deepEqual(statuses, ['暂不可用', '重连中', '已连接', '暂不可用', '重连中']);
});

test('Bili reuses the recent working host with fresh URLs and expires the preference', () => {
  const lines = ['a', 'b'].map((host, index) => ({
    index, kind: 'flv', url: 'http://127.0.0.1/stream?url=' + encodeURIComponent('https://' + host + '.test/v.flv?fresh=1')
  }));
  const entry = { room: '42', time: Date.now(), host: 'b.test', kind: 'flv', index: 0 };
  const src = app.slice(app.indexOf('  function biliLineHost('), app.indexOf('  function androidRect('));
  const prefer = require('node:vm').runInNewContext(src + '\npreferBiliLine', { URL, stored: () => JSON.stringify([entry]) });
  prefer(lines, '99');
  assert.equal(lines[0].index, 0);
  prefer(lines, '42');
  assert.equal(lines[0].index, 1);
  lines.reverse();
  entry.time -= 1800001;
  prefer(lines, '42');
  assert.equal(lines[0].index, 0);
});

test('Android confines player menus to the stage and keeps the keyword field still on focus', () => {
  assert.match(css, /\.player-frame:not\(\.is-fullscreen\) \.danmu-settings\s*\{ position: static/);
  assert.match(css, /\.player-frame:not\(\.is-fullscreen\) \.danmu-options\s*\{[^}]*calc\(100% - 20px\)/);
  assert.match(css, /\.player-frame\.is-fullscreen \.danmu-options\s*\{[^}]*position: fixed/);
  assert.doesNotMatch(css, /\.danmu-options:has\(input:focus\)/);
  assert.match(app, /if \(isAndroid && select.id === 'dmSpeed'\) return/);
  assert.match(app, /setProperty\('--menu-height', Math.max\(60, stage.clientHeight - 70\)/);
});

test('安卓付费留言不进入普通队列，轮换和迟到不延长截止时间', () => {
  function createEl(tag, cls, text) {
    return { text, children: [], appendChild(node) { this.children.push(node); },
      replaceChildren(...nodes) { this.children = nodes; } };
  }
  const scLayer = createEl(), danmuQueue = [], danmuOn = { checked: true };
  const source = app.slice(app.indexOf('  var superCards ='), app.indexOf('  function flushDanmu()'));
  let now = 10000, timer;
  const ctx = {
    scLayer, createEl, danmuOn, danmuQueue, danmuFrame: 1, recentSpecial: new Set(),
    window: {}, state: { route: 'watch' }, isAndroid: true, Date: { now: () => now },
    isDanmuBlocked: text => text === '屏蔽', clearTimeout: () => { timer = null; },
    setTimeout: (cb, delay) => (timer = { cb, delay })
  };
  require('node:vm').runInNewContext(source, ctx);
  ctx.window.App = { onSuperEvent: ctx.showSuperCard };
  const send = (text, expiresAt) => ctx.queueDanmu({ special: 'paid', text, expiresAt });
  const shown = () => scLayer.children[0].children[1].text;
  send('屏蔽');
  send('已到期', now);
  danmuOn.checked = false;
  send('隐藏');
  assert.equal(scLayer.children.length, 0);
  danmuOn.checked = true;
  send('长留言', 70000);
  assert.equal(timer.delay, 60000);
  send('迟到', 11500);
  assert.equal(shown(), '迟到');
  assert.equal(timer.delay, 1500);
  now = 11500;
  timer.cb();
  assert.equal(shown(), '长留言');
  send('默认时长');
  now += 4000;
  timer.cb();
  assert.equal(shown(), '长留言');
  now += 4000;
  timer.cb();
  assert.equal(timer.delay, 70000 - now);
  now = 72000;
  timer.cb();
  assert.equal(scLayer.children.length, 0);
  assert.equal(danmuQueue.length, 0);
  ctx.queueDanmu({ text: '普通' });
  assert.equal(danmuQueue.length, 1);
  send('换房前');
  ctx.clearSuperCards();
  assert.equal(timer, null);
  assert.equal(scLayer.children.length, 0);
});
