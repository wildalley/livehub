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
