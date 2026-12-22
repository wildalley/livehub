/* ============================================================
 * LiveHub · 主应用
 * 视图路由（首页 / 收藏 / 播放）+ 平台取流 + 内置 libmpv + 弹幕
 * ============================================================ */

(function () {
  'use strict';

  var isAndroid = !!window.LiveHubFullscreen || /Android/i.test(navigator.userAgent);
  var androidPolicy = { auto: true };

  var PLATFORM_NAMES = {
    bilibili: 'B站',
    douyu: '斗鱼',
    huya: '虎牙',
    douyin: '抖音'
  };

  var PROFILE_META = {
    low: { label: '低延迟', desc: '最小缓存、不做后处理，适合性能较弱的电脑' },
    balanced: { label: '均衡', desc: '硬件解码 + 去色带 + 轻度锐化，日常推荐' },
    quality: { label: '超分', desc: 'FSRCNNX 2 倍超分，画面更清晰' },
    smooth: { label: '补帧', desc: '时间插值补帧，动作更顺滑' },
    anime: { label: '动画', desc: 'Anime4K 画质链，强化动画线条' },
    ultra: { label: '极致', desc: '超分 + 补帧，建议独立显卡' }
  };

  var mobileRenderer = null;
  var mobileScale = 'auto', mobileMotion = 'standard';
  if (isAndroid) {
    PROFILE_META.low.desc = '视频直出';
    PROFILE_META.balanced.desc = '轻量合成';
    PROFILE_META.quality.desc = '运动补偿时域超分';
    PROFILE_META.smooth.desc = '低帧率视频运动补偿插帧';
    PROFILE_META.anime.desc = '边缘增强超分';
    PROFILE_META.ultra.desc = '时域超分与运动补偿插帧';
  }
  var PROFILE_LABELS = {};
  Object.keys(PROFILE_META).forEach(function (key) {
    PROFILE_LABELS[key] = PROFILE_META[key].label;
  });

  var BILI_QUALITIES = [
    { label: '原画', value: '10000' },
    { label: '蓝光', value: '400' },
    { label: '超清', value: '250' },
    { label: '高清', value: '150' },
    { label: '流畅', value: '80' }
  ];

  var ROUTES = ['home', 'favorites', 'history', 'watch', 'settings'];
  var FAV_KEY = 'livehub_favs';
  var RECENT_KEY = 'livehub_recent_rooms';
  var THEME_KEY = 'livehub_theme';
  var UI_MODE_KEY = 'livehub_ui_mode';
  var CRASH_LOG_KEY = 'livehub_crash_logs';
  var ISSUE_URL_KEY = 'livehub_issue_url';
  var DEFAULT_ISSUE_URL = 'https://github.com/wildalley/livehub/issues/new';
  var SEARCH_BTN_TEXT = '搜索';

  var DANMU_STATUS_LABELS = {
    connecting: '连接中',
    connected: '已连接',
    reconnecting: '重连中',
    error: '出错',
    closed: '已关闭',
    unavailable: '不可用',
    invalid_room: '房间号无效',
    decoding: '解码异常'
  };
  var DANMU_STATUS_KINDS = {
    connected: 'ok',
    connecting: 'warn',
    reconnecting: 'warn',
    error: 'bad',
    unavailable: 'bad',
    invalid_room: 'bad',
    decoding: 'bad',
    closed: ''
  };

  var state = {
    route: 'home',
    platform: 'bilibili',
    browsePlatform: 'bilibili',
    roomId: '',
    roomMeta: null,
    currentStream: null,
    lines: [],
    playing: false,
    listRequestId: 0,
    playRequestId: 0,
    listLoading: false,
    lastListQuery: '',
    listPlatform: '',
    roomList: [],
    featuredRoom: null,
    spotlightRoom: null,
    lastError: '',
    brightness: 100,
    webFilters: { smooth: false, sharp: false, warm: false, vivid: false },
    webStats: new PlaybackMonitor(),
    native: {
      enabled: false,
      embedded: false,
      embedBridge: '',
      active: false,
      nativeDanmu: false,
      backend: 'libmpv-native',
      baseUrl: 'http://127.0.0.1:8788',
      profile: 'balanced',
      autoDowngrade: true,
      online: null,
      lastStatus: null,
      startedAt: 0,
      pollTimer: null,
      pollBusy: false,
      pollErrors: 0,
      stoppedPolls: 0,
      downgradeNotified: '',
      switching: false,
      healthRetryTimer: null
    },
    themePref: 'system',
    uiModePref: 'auto',
    uiMode: 'desktop',
    muted: false,
    lastVolume: 80,
    statsHudOpen: false,
    chatTab: 'chat',
    chatCollapsed: false,
    chatShowGifts: true,
    favLive: {}
  };

  var player = null;
  var danmuEngine = null;
  var huyaReplayTimer = null;
  var huyaReplayCount = 0;
  var metricsTimer = null;
  var stageRectRaf = 0;
  var stageRectSettleTimers = [];
  var stageResizeObserver = null;
  var lastStageRect = '';
  var danmuQueue = [];
  var danmuScreenQueue = [];
  var danmuRetry = null;
  var receivedCount = 0, shownCount = 0;
  var nativeDanmuBatch = [];
  var nativeDanmuTimer = null;
  var danmuFrame = 0;
  var danmuKeywords = [];
  var danmuAutoFollow = true;
  var danmuViewportCache = { width: 640, height: 360, font: 'sans-serif' };
  var stageNoticeTimer = null;
  var stageNoticeHovered = false;
  var controlsHideTimer = null;
  var controlsHovered = false;
  var biliQrPollTimer = null;
  var biliQrSessionId = 0;
  var eventLogHistory = [];
  var selectPickers = new Map();

  /* ---------------- DOM / 基础工具 ---------------- */
  function $(id) { return document.getElementById(id); }
  function $$(selector, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(selector));
  }
  function createEl(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }
  function icon(name) {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    var use = document.createElementNS(ns, 'use');
    use.setAttribute('href', '#' + name);
    svg.appendChild(use);
    return svg;
  }
  function setText(id, text) {
    var node = typeof id === 'string' ? $(id) : id;
    if (node) node.textContent = text == null ? '' : String(text);
  }
  function setMetric(id, text) {
    var node = $(id);
    if (node && node.textContent !== text) node.textContent = text;
  }

  var video = $('video');
  var filterCanvas = $('filterCanvas');
  var danmakuLayer = $('danmakuLayer');
  var recentSpecial = new Set();
  var scLayer = $('scLayer');
  var danmuFeed = $('danmuFeed');
  var eventLog = $('eventLog');
  var toastWrap = $('toastWrap');
  var roomList = $('roomList');
  var favList = $('favList');
  var homeFavPreview = $('homeFavPreview');
  var recentList = $('recentList');
  var recentSection = $('recentSection');
  var roomInput = $('roomInput');
  var playBtn = $('playBtn');
  var favBtn = $('favBtn');
  var navWatchBtn = $('navWatchBtn');
  var platformTabs = $('platformTabs');
  var profileSel = $('profileSel');
  var qnSel = $('qnSel');
  var lineSel = $('lineSel');
  var danmuOn = $('danmuOn');
  var stageCenter = $('stageCenter');
  var stageNotice = $('stageNotice');
  var stageInfo = $('stageInfo');
  var nativeStage = $('nativeStage');
  var miniPlayer = $('miniPlayer');
  var spotlightCover = $('spotlightCover');

  function stored(key, fallback) {
    try {
      var value = localStorage.getItem(key);
      return value === null ? fallback : value;
    } catch (e) {
      return fallback;
    }
  }

  function store(key, value) {
    try { localStorage.setItem(key, value); } catch (e) {}
  }

  function platformName(platform) {
    return PLATFORM_NAMES[platform] || platform || '直播';
  }

  function normalizeCover(url) {
    var s = String(url || '').trim();
    if (!s) return '';
    if (s.indexOf('//') === 0) return 'https:' + s;
    if (/^https?:\/\//i.test(s) || /^data:image\//i.test(s) || s.charAt(0) === '/') return s;
    return '';
  }

  function formatOnline(value) {
    if (value == null || value === '') return '';
    var num = typeof value === 'number' ? value : (/^\d+(?:\.\d+)?$/.test(String(value).trim()) ? Number(value) : NaN);
    if (isFinite(num) && num >= 0) {
      if (num >= 100000000) return (num / 100000000).toFixed(1).replace(/\.0$/, '') + '亿';
      if (num >= 10000) return (num / 10000).toFixed(1).replace(/\.0$/, '') + '万';
      return String(Math.round(num));
    }
    return String(value);
  }

  /* ---------------- 日志 / 提示 / 诊断崩溃记录 ---------------- */
  function redactSensitive(text) {
    return String(text == null ? '' : text)
      .replace(/(SESSDATA|bili_jct|Cookie|Authorization|token|antiCode|wsSecret)\s*[:=]\s*[^\s;,&"']+/gi, '$1=[REDACTED]')
      .slice(0, 500);
  }

  function loadCrashLogs() {
    try {
      var list = JSON.parse(localStorage.getItem(CRASH_LOG_KEY) || '[]');
      return Array.isArray(list) ? list : [];
    } catch (e) {
      return [];
    }
  }

  function saveCrashLogs(list) {
    try { localStorage.setItem(CRASH_LOG_KEY, JSON.stringify((list || []).slice(-30))); } catch (e) {}
  }

  function recordDiagnosticError(source, detail) {
    var msg = redactSensitive(detail || '未知异常');
    if (!msg) return;
    var list = loadCrashLogs();
    list.push({
      at: new Date().toISOString(),
      source: String(source || 'runtime'),
      message: msg
    });
    saveCrashLogs(list);
    refreshDiagnosticsPreview();
  }

  function log(msg) {
    var t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    var line = '[' + t + '] ' + redactSensitive(msg);
    eventLogHistory.push(line);
    if (eventLogHistory.length > 200) eventLogHistory.shift();
    if (!eventLog) return;
    var li = document.createElement('li');
    li.textContent = line;
    eventLog.insertBefore(li, eventLog.firstChild);
    while (eventLog.children.length > 200) eventLog.removeChild(eventLog.lastChild);
  }

  function toast(msg, type) {
    if (!toastWrap) return;
    var el = createEl('div', 'toast ' + (type || 'info'), msg);
    toastWrap.appendChild(el);
    setTimeout(function () { el.classList.add('show'); }, 10);
    setTimeout(function () {
      el.classList.remove('show');
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 300);
    }, 3200);
  }

  /* ---------------- 平台徽标 / 封面 ---------------- */
  function createPlatformPill(platform) {
    var pill = createEl('span', 'platform-pill' + (platform ? ' tag-' + platform : ''), platformName(platform));
    return pill;
  }

  function setPlatformPill(el, platform) {
    if (!el) return;
    el.className = 'platform-pill' + (platform ? ' tag-' + platform : '');
    el.textContent = platformName(platform);
  }

  function fillThumb(el, room) {
    if (!el) return;
    el.textContent = '';
    var label = String(room.anchor || room.title || platformName(room.platform) || 'L').trim().charAt(0).toUpperCase() || 'L';
    el.appendChild(document.createTextNode(label));
    var src = normalizeCover(room.cover);
    if (!src) return;
    var img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', function () { if (img.parentNode) img.parentNode.removeChild(img); });
    img.src = src;
    el.appendChild(img);
  }

  function fillCardMedia(media, room) {
    var label = String(room.anchor || room.title || platformName(room.platform) || 'L').trim().charAt(0).toUpperCase() || 'L';
    media.appendChild(createEl('div', 'live-card-fallback', label));
    var src = normalizeCover(room.cover);
    if (!src) return;
    var img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', function () { if (img.parentNode) img.parentNode.removeChild(img); });
    img.src = src;
    media.appendChild(img);
  }

  function fillWatchAvatar(el, meta) {
    if (!el) return;
    var label = meta
      ? (String(meta.anchor || meta.title || platformName(meta.platform) || 'L').trim().charAt(0).toUpperCase() || 'L')
      : 'L';
    var src = meta ? (normalizeCover(meta.avatar) || normalizeCover(meta.cover)) : '';
    if (el.dataset.avatarKey === (label + '|' + src)) return;
    el.dataset.avatarKey = label + '|' + src;
    el.textContent = label;
    if (!src) return;
    var img = document.createElement('img');
    img.alt = meta.anchor ? (meta.anchor + ' 头像') : '';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', function () { if (img.parentNode) img.parentNode.removeChild(img); });
    img.src = src;
    el.appendChild(img);
  }

  /* ---------------- 收藏 ---------------- */
  function loadFavs() {
    try {
      var list = JSON.parse(localStorage.getItem(FAV_KEY) || '[]');
      if (!Array.isArray(list)) return [];
      return list.filter(function (f) { return f && f.platform && f.roomId != null; });
    } catch (e) {
      return [];
    }
  }

  function saveFavs(favs) {
    try { localStorage.setItem(FAV_KEY, JSON.stringify((favs || []).slice(0, 100))); } catch (e) {}
    if (!syncState.applying) scheduleFavPush();
  }

  /* ---------------- 多设备收藏同步（局域网扫码配对，数据由本机 Rust 服务交换） ---------------- */
  var FAV_REMOVED_KEY = 'livehub_fav_removed';
  var syncState = {
    available: null, rev: -1, info: null, applying: false,
    pushTimer: null, syncTimer: null, pairTimer: null, pairUntil: 0, pairPeers: 0
  };

  function favKey(f) { return f.platform + ':' + f.roomId; }

  function loadFavRemoved() {
    try {
      var map = JSON.parse(localStorage.getItem(FAV_REMOVED_KEY) || '{}');
      return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
    } catch (e) {
      return {};
    }
  }

  function saveFavRemoved(map) {
    try { localStorage.setItem(FAV_REMOVED_KEY, JSON.stringify(map || {})); } catch (e) {}
  }

  function localFavDoc() {
    var items = {};
    loadFavs().forEach(function (f) {
      var item = Object.assign({}, f);
      if (!item.updatedAt) item.updatedAt = item.addedAt || 0;
      items[favKey(f)] = item;
    });
    return { items: items, removed: loadFavRemoved() };
  }

  function syncFetch(path, opts) {
    opts = opts || {};
    var init = { method: opts.method || 'GET', cache: 'no-store', headers: {} };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    return fetch(path, init).then(function (r) {
      return r.text().then(function (text) {
        var data = null;
        try { data = JSON.parse(text); } catch (e) {}
        if (!r.ok) {
          var err = new Error((data && data.error) || ('HTTP ' + r.status));
          err.status = r.status;
          throw err;
        }
        return data;
      });
    });
  }

  function markSyncUnavailable(err) {
    // 网页开发模式（Node 代理）没有同步接口
    if (err && (err.status === 404 || err.status === 405 || err.status === 403)) {
      syncState.available = false;
      renderSyncUI();
    }
  }

  function applyFavDoc(res) {
    if (!res || !res.doc) return;
    syncState.rev = res.rev;
    var doc = res.doc;
    saveFavRemoved(doc.removed || {});
    var current = loadFavs();
    var byKey = {};
    current.forEach(function (f) { byKey[favKey(f)] = f; });
    var list = Object.keys(doc.items || {}).map(function (k) { return doc.items[k]; })
      .filter(function (f) { return f && f.platform && f.roomId != null; })
      .map(function (f) {
        // 同一房间保留本机更完整的元数据（头像、标题等）
        var mine = byKey[favKey(f)];
        return mine && (mine.updatedAt || mine.addedAt || 0) >= (f.updatedAt || 0) ? mine : f;
      });
    var same = list.length === current.length && list.every(function (f) { return !!byKey[favKey(f)]; });
    if (same) return;
    list.sort(function (a, b) { return (b.addedAt || b.updatedAt || 0) - (a.addedAt || a.updatedAt || 0); });
    syncState.applying = true;
    saveFavs(list);
    syncState.applying = false;
    syncFavUI();
  }

  function scheduleFavPush() {
    if (syncState.available === false) return;
    clearTimeout(syncState.pushTimer);
    syncState.pushTimer = setTimeout(pushFavDoc, 600);
  }

  function pushFavDoc() {
    if (syncState.available === false) return Promise.resolve();
    return syncFetch('/sync/doc', { method: 'PUT', body: localFavDoc() }).then(function (res) {
      syncState.available = true;
      applyFavDoc(res);
      scheduleSyncNow(1200);
    }).catch(markSyncUnavailable);
  }

  function hostPeers() {
    var peers = (syncState.info && syncState.info.peers) || [];
    return peers.filter(function (p) { return p.role === 'host'; });
  }

  function scheduleSyncNow(delay) {
    if (!hostPeers().length) return;
    clearTimeout(syncState.syncTimer);
    syncState.syncTimer = setTimeout(function () { syncNow(false); }, delay || 0);
  }

  function syncNow(manual) {
    if (syncState.available === false) return Promise.resolve();
    return syncFetch('/sync/now', { method: 'POST', body: {} }).then(function (res) {
      applyFavDoc(res);
      syncState.info = res.state || syncState.info;
      renderSyncUI();
      if (manual) {
        var failed = (res.results || []).filter(function (r) { return !r.ok; });
        if (!(res.results || []).length) toast('没有需要主动同步的设备', 'info');
        else if (failed.length) toast('部分设备同步失败：' + (failed[0].error || '未知错误'), 'warn');
        else toast('收藏已同步', 'success');
      }
    }).catch(function (err) {
      markSyncUnavailable(err);
      if (manual) toast('同步失败：' + err.message, 'warn');
    });
  }

  function pullFavDoc() {
    if (!syncState.available) return Promise.resolve();
    return syncFetch('/sync/doc').then(function (res) {
      if (res && res.rev !== syncState.rev) applyFavDoc(res);
    }).catch(markSyncUnavailable);
  }

  function refreshSyncState() {
    return syncFetch('/sync/state').then(function (info) {
      syncState.available = true;
      syncState.info = info;
      renderSyncUI();
      return info;
    }).catch(function (err) {
      markSyncUnavailable(err);
      if (syncState.available !== false) renderSyncUI();
      return null;
    });
  }

  function formatAgo(ms) {
    if (!ms) return '尚未同步';
    var sec = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (sec < 60) return '刚刚同步';
    if (sec < 3600) return Math.floor(sec / 60) + ' 分钟前同步';
    if (sec < 86400) return Math.floor(sec / 3600) + ' 小时前同步';
    return Math.floor(sec / 86400) + ' 天前同步';
  }

  function renderSyncUI() {
    var pill = $('syncStatusPill');
    var info = syncState.info;
    var unavailable = syncState.available === false;
    var peers = (info && info.peers) || [];
    if (pill) {
      pill.className = 'status-pill' + (unavailable ? ' warn' : (peers.length ? ' ok' : ''));
      pill.textContent = unavailable ? '不可用' : (!info ? '检测中' : (peers.length ? '已配对 ' + peers.length + ' 台' : '未配对'));
    }
    var nameInput = $('syncDeviceName');
    if (nameInput) {
      nameInput.disabled = unavailable;
      if (info && document.activeElement !== nameInput) nameInput.value = info.device.name || '';
    }
    var lanInfo = $('syncLanInfo');
    if (lanInfo) {
      if (unavailable) {
        lanInfo.textContent = '多设备同步需要 LiveHub 桌面版或安卓版，网页调试模式下不可用。';
      } else if (info && info.lan && info.lan.port) {
        lanInfo.textContent = '本机地址 ' + ((info.lan.addrs || [])[0] || '未知') + ':' + info.lan.port +
          '，已配对的设备可以随时连接本机同步。';
      } else if (info && info.lan && info.lan.error) {
        lanInfo.textContent = info.lan.error;
      } else {
        lanInfo.textContent = '同一 Wi-Fi 下的设备可以互相同步收藏，数据不经过任何服务器。';
      }
    }
    ['syncShowQrBtn', 'syncManualBtn', 'syncScanBtn'].forEach(function (id) {
      var btn = $(id);
      if (btn) btn.disabled = unavailable;
    });
    var scanBtn = $('syncScanBtn');
    if (scanBtn) scanBtn.hidden = !(window.LiveHubFullscreen && state.uiMode !== 'tv');
    var nowBtn = $('syncNowBtn');
    if (nowBtn) nowBtn.hidden = !hostPeers().length;
    var list = $('syncPeerList');
    if (!list) return;
    if (!peers.length) {
      list.replaceChildren(createEl('li', 'hint', unavailable ? '当前环境不支持同步' : '还没有配对的设备'));
      return;
    }
    list.replaceChildren.apply(list, peers.map(function (peer) {
      var li = createEl('li', 'sync-peer');
      var copy = createEl('div', 'sync-peer-copy');
      copy.appendChild(createEl('strong', '', peer.name || '未命名设备'));
      var meta = peer.role === 'host'
        ? '本机连接它' + (peer.address ? ' · ' + peer.address : '')
        : '它连接本机';
      copy.appendChild(createEl('span', 'sync-peer-meta', meta + ' · ' + formatAgo(peer.lastSync)));
      if (peer.lastError) copy.appendChild(createEl('span', 'sync-peer-error', peer.lastError));
      li.appendChild(copy);
      var remove = createEl('button', 'ghost-btn small', '解除配对');
      remove.type = 'button';
      remove.addEventListener('click', function () {
        if (!window.confirm('解除与「' + (peer.name || '该设备') + '」的配对？两边已有的收藏都会保留。')) return;
        syncFetch('/sync/peer/remove', { method: 'POST', body: { id: peer.id } }).then(function (res) {
          syncState.info = res.state;
          renderSyncUI();
          toast('已解除配对', 'info');
        }).catch(function (err) { toast('操作失败：' + err.message, 'warn'); });
      });
      li.appendChild(remove);
      return li;
    }));
  }

  function stopPairing(silent) {
    clearInterval(syncState.pairTimer);
    syncState.pairTimer = null;
    var box = $('syncQrBox');
    if (box) box.hidden = true;
    if (!silent) syncFetch('/sync/pair/cancel', { method: 'POST', body: {} }).catch(function () {});
  }

  function startPairing() {
    $('syncManualForm').hidden = true;
    syncFetch('/sync/pair/start', { method: 'POST', body: {} }).then(function (res) {
      var box = $('syncQrBox');
      box.hidden = false;
      if (window.LiveHubQR) window.LiveHubQR.renderToCanvas($('syncQrCanvas'), res.link, { size: 200, quiet: 3 });
      setText('syncQrAddress', res.address);
      setText('syncQrCode', res.code);
      syncState.pairUntil = res.expiresAt;
      syncState.pairPeers = ((syncState.info && syncState.info.peers) || []).length;
      clearInterval(syncState.pairTimer);
      syncState.pairTimer = setInterval(function () {
        var left = Math.max(0, Math.round((syncState.pairUntil - Date.now()) / 1000));
        setText('syncQrStatus', '等待另一台设备扫码… ' + Math.floor(left / 60) + ':' + ('0' + (left % 60)).slice(-2));
        if (!left) {
          stopPairing(true);
          toast('配对码已过期', 'info');
          return;
        }
        refreshSyncState().then(function (info) {
          if (!info || (info.peers || []).length <= syncState.pairPeers || info.pairingUntil) return;
          stopPairing(true);
          var peer = info.peers[info.peers.length - 1];
          toast('已与「' + (peer && peer.name || '新设备') + '」配对', 'success');
          setTimeout(pullFavDoc, 800);
        });
      }, 2000);
    }).catch(function (err) { toast('无法开始配对：' + err.message, 'warn'); });
  }

  function joinPairing(body) {
    toast('正在配对…', 'info');
    return syncFetch('/sync/pair/join', { method: 'POST', body: body }).then(function (res) {
      syncState.info = res.state;
      applyFavDoc(res);
      renderSyncUI();
      $('syncManualForm').hidden = true;
      var host = hostPeers().slice(-1)[0];
      toast('已与「' + (host && host.name || '对方设备') + '」配对并同步收藏', 'success');
    }).catch(function (err) { toast('配对失败：' + err.message, 'warn'); });
  }

  /* ---------- 设置 → 播放：画质增强文件（仅桌面内嵌壳，接口在原生核心 /shaders/*） ---------- */
  var shaderState = { timer: 0, lastFinished: null };

  function renderShaderStatus(data) {
    var list = $('shaderGroupList');
    var pill = $('shaderStatusPill');
    var allBtn = $('shaderDownloadAllBtn');
    var info = $('shaderJobInfo');
    var groups = (data && data.groups) || [];
    var job = (data && data.job) || {};
    var installed = groups.filter(function (g) { return g.installed; }).length;
    if (pill) {
      pill.textContent = job.running ? '下载中' : (installed === groups.length && groups.length ? '已全部安装' : installed + '/' + groups.length + ' 已安装');
      pill.className = 'status-pill ' + (job.running ? 'warn' : (installed === groups.length && groups.length ? 'ok' : ''));
    }
    if (allBtn) {
      allBtn.disabled = !!job.running;
      allBtn.hidden = !!groups.length && installed === groups.length;
    }
    if (list) {
      list.replaceChildren.apply(list, groups.map(function (group) {
        var li = createEl('li', 'shader-group');
        var copy = createEl('div', 'shader-group-copy');
        copy.appendChild(createEl('strong', '', group.label));
        copy.appendChild(createEl('small', '', group.desc));
        li.appendChild(copy);
        var active = job.running && (job.group === group.id || job.group === 'all');
        if (group.installed) {
          li.appendChild(createEl('span', 'status-pill ok', '已安装'));
        } else {
          var btn = createEl('button', 'ghost-btn small', active ? '下载中…' : (group.partial ? '补全' : '下载'));
          btn.type = 'button';
          btn.disabled = !!job.running;
          btn.addEventListener('click', function () { startShaderDownload(group.id); });
          li.appendChild(btn);
        }
        return li;
      }));
    }
    if (info) {
      var text = '';
      if (job.running) {
        text = '正在下载 ' + (job.current || '…') + '（' + job.done + '/' + job.total + '）';
      } else if (job.error) {
        text = '部分文件下载失败，可稍后重试：\n' + job.error;
      } else if (data && data.dir) {
        text = '保存位置：' + data.dir;
      }
      info.textContent = text;
      info.hidden = !text;
    }
  }

  function refreshShaderStatus() {
    if (!state.native.embedded) return Promise.resolve(null);
    return nativeRequest('/shaders/status').then(function (data) {
      renderShaderStatus(data);
      var job = data.job || {};
      if (job.running) {
        clearTimeout(shaderState.timer);
        shaderState.timer = setTimeout(refreshShaderStatus, 800);
      } else if (job.finishedAt && shaderState.lastFinished !== null && job.finishedAt !== shaderState.lastFinished) {
        toast(job.error ? '画质增强文件部分下载失败' : '画质增强文件已下载，立即生效', job.error ? 'warn' : 'success');
        log('着色器下载完成' + (job.error ? '（有失败）：' + job.error : ''));
      }
      if (!job.running) shaderState.lastFinished = job.finishedAt || 0;
      return data;
    }).catch(function (e) {
      var list = $('shaderGroupList');
      if (list) list.replaceChildren(createEl('li', 'hint', '无法读取：' + e.message));
    });
  }

  function startShaderDownload(group) {
    shaderState.lastFinished = shaderState.lastFinished || 0;
    nativeRequest('/shaders/download', {
      method: 'POST',
      body: JSON.stringify({ group: group || 'all' })
    }).then(function (data) {
      renderShaderStatus(data);
      clearTimeout(shaderState.timer);
      shaderState.timer = setTimeout(refreshShaderStatus, 800);
    }).catch(function (e) {
      toast('无法开始下载：' + e.message, 'warn');
    });
  }

  /* ---------- 设置 → 关于：版本与应用内更新（接口在本页同源 /app/update/*） ---------- */
  var REPO_URL = 'https://github.com/wildalley/livehub';
  var updateState = { info: null, timer: 0, ready: false, launchWhenReady: false, retries: 0 };

  function appRequest(path, options) {
    return fetch(path, Object.assign({ cache: 'no-store' }, options || {})).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) {}
        if (!res.ok) {
          var err = new Error((data && data.error) || ('HTTP ' + res.status));
          err.status = res.status;
          err.data = data;
          throw err;
        }
        return data;
      });
    });
  }

  function formatBytes(n) {
    if (!n) return '0 MB';
    return (n / 1048576).toFixed(n >= 10485760 ? 0 : 1) + ' MB';
  }

  function setUpdateInfo(text) {
    var info = $('updateInfo');
    if (info) info.textContent = text;
  }

  function launchAndroidInstaller() {
    setUpdateInfo('下载完成，正在验证安装包…');
    if (!androidPost({ action: 'installUpdate' })) {
      setUpdateInfo('无法启动系统安装器，请检查 Android System WebView 是否可用。');
    }
  }

  function renderUpdateProgress(st) {
    var box = $('updateProgress');
    var fill = $('updateProgressFill');
    var label = $('updateProgressText');
    var phase = st && st.phase;
    var busy = phase === 'downloading' || phase === 'installing' || phase === 'restarting';
    if (box) box.hidden = !busy;
    var pct = st && st.total ? Math.min(100, Math.round(st.downloaded / st.total * 100)) : 0;
    if (fill) fill.style.width = (phase === 'downloading' ? pct : 100) + '%';
    if (label) {
      label.textContent = phase === 'downloading'
        ? (st.total ? pct + '%' : formatBytes(st.downloaded))
        : (phase === 'installing' ? '安装中' : '重启中');
    }
    var install = $('updateInstallBtn');
    if (install) {
      install.disabled = busy;
      if (phase === 'ready') {
        install.hidden = false;
        install.textContent = '安装更新';
      }
    }
    var check = $('updateCheckBtn');
    if (check) check.disabled = busy;
    if (phase === 'installing') setUpdateInfo('下载完成，正在安装。安装完成后 LiveHub 会自动重新打开。');
    if (phase === 'ready') {
      var launch = updateState.launchWhenReady;
      updateState.launchWhenReady = false;
      if (!updateState.ready) setUpdateInfo('安装包已下载，可继续安装。');
      updateState.ready = true;
      if (launch) launchAndroidInstaller();
    }
    if (phase === 'error') {
      updateState.launchWhenReady = false;
      setUpdateInfo(st.error || '更新失败');
    }
  }

  function refreshUpdateStatus() {
    return appRequest('/app/update/status').then(function (st) {
      updateState.retries = 0;
      var ver = $('aboutVersion');
      if (ver) ver.textContent = '版本 ' + st.current;
      renderUpdateProgress(st);
      if (st.phase === 'downloading' || st.phase === 'installing' || st.phase === 'restarting') {
        clearTimeout(updateState.timer);
        updateState.timer = setTimeout(refreshUpdateStatus, 500);
      }
      return st;
    }).catch(function (e) {
      if (updateState.launchWhenReady) {
        clearTimeout(updateState.timer);
        if (++updateState.retries <= 3) {
          updateState.timer = setTimeout(refreshUpdateStatus, 1500);
        } else {
          renderUpdateProgress({ phase: 'error', error: '无法查询下载进度，请重新打开关于页面。' });
        }
        return null;
      }
      // 网页版（Node 服务）没有更新接口
      if (e.status === 404) {
        var btn = $('updateCheckBtn');
        if (btn) btn.hidden = true;
        setUpdateInfo('网页版请到项目主页查看最新版本。');
      }
      return null;
    });
  }

  function checkForUpdates() {
    var btn = $('updateCheckBtn');
    var install = $('updateInstallBtn');
    var open = $('updateOpenBtn');
    var notesBox = $('updateNotesBox');
    updateState.info = null;
    updateState.ready = false;
    if (install) { install.hidden = true; install.textContent = '下载并安装'; }
    if (open) open.hidden = true;
    if (notesBox) notesBox.hidden = true;
    if (btn) btn.disabled = true;
    setUpdateInfo('正在检查更新…');
    appRequest('/app/update/check').then(function (info) {
      updateState.info = info;
      var notes = $('updateNotes');
      if (info.available) {
        if (isAndroid && (!info.canInstall || !window.LiveHubFullscreen)) {
          setUpdateInfo('发现新版本 ' + info.version + '，当前环境无法启动应用内安装。');
          return;
        }
        setUpdateInfo('发现新版本 ' + info.version + '（当前 ' + info.current + '）' +
          (info.canInstall ? '' : '\n本平台需手动下载安装包更新。'));
        if (install) install.hidden = !info.canInstall;
        if (open) open.hidden = !!info.canInstall;
        if (notes) notes.textContent = info.notes || '（没有更新说明）';
        if (notesBox) { notesBox.hidden = false; notesBox.open = true; }
      } else {
        setUpdateInfo('已是最新版本（' + info.current + '）。');
      }
    }).catch(function (e) {
      setUpdateInfo('检查更新失败：' + e.message + (isAndroid ? '' : '\n可以稍后重试，或前往项目主页下载。'));
      if (open) open.hidden = isAndroid;
    }).finally(function () {
      if (btn) btn.disabled = false;
    });
  }

  function installUpdate() {
    if (updateState.ready) return launchAndroidInstaller();
    var install = $('updateInstallBtn');
    var check = $('updateCheckBtn');
    if (install) install.disabled = true;
    if (check) check.disabled = true;
    setUpdateInfo('正在下载更新…');
    appRequest('/app/update/install', { method: 'POST' }).then(function (st) {
      updateState.launchWhenReady = isAndroid;
      renderUpdateProgress(st);
      clearTimeout(updateState.timer);
      updateState.timer = setTimeout(refreshUpdateStatus, 500);
    }).catch(function (e) {
      if (install) install.disabled = false;
      if (check) check.disabled = false;
      setUpdateInfo('无法开始更新：' + e.message);
    });
  }

  function initAboutAndShaders() {
    window.addEventListener('livehub-update', function (event) {
      if (event.detail && event.detail.message) setUpdateInfo(event.detail.message);
    });
    var shaderSection = $('shaderSection');
    if (shaderSection) shaderSection.hidden = !state.native.embedded;
    var allBtn = $('shaderDownloadAllBtn');
    if (allBtn) allBtn.addEventListener('click', function () { startShaderDownload('all'); });
    var check = $('updateCheckBtn');
    if (check) check.addEventListener('click', checkForUpdates);
    var install = $('updateInstallBtn');
    if (install) install.addEventListener('click', installUpdate);
    var open = $('updateOpenBtn');
    if (open) open.addEventListener('click', function () {
      var url = (updateState.info && updateState.info.url) || (REPO_URL + '/releases/latest');
      window.open(url, '_blank', 'noopener');
    });
    var repo = $('aboutRepoBtn');
    if (repo) repo.addEventListener('click', function () { window.open(REPO_URL, '_blank', 'noopener'); });
  }

  function initSync() {
    var nameInput = $('syncDeviceName');
    if (nameInput) {
      nameInput.addEventListener('change', function () {
        syncFetch('/sync/device', { method: 'POST', body: { name: nameInput.value } }).then(function (info) {
          syncState.info = info;
          renderSyncUI();
        }).catch(function (err) { toast('保存失败：' + err.message, 'warn'); });
      });
    }
    var showQr = $('syncShowQrBtn');
    if (showQr) showQr.addEventListener('click', startPairing);
    var cancelQr = $('syncQrCancelBtn');
    if (cancelQr) cancelQr.addEventListener('click', function () { stopPairing(false); });
    var manualBtn = $('syncManualBtn');
    if (manualBtn) {
      manualBtn.addEventListener('click', function () {
        stopPairing(false);
        var form = $('syncManualForm');
        form.hidden = !form.hidden;
        if (!form.hidden) $('syncManualAddr').focus();
      });
    }
    var form = $('syncManualForm');
    if (form) {
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        joinPairing({ address: $('syncManualAddr').value, code: $('syncManualCode').value });
      });
    }
    var scanBtn = $('syncScanBtn');
    if (scanBtn) {
      scanBtn.addEventListener('click', function () {
        stopPairing(false);
        try { window.LiveHubFullscreen.postMessage(JSON.stringify({ action: 'scanQr' })); } catch (e) {}
      });
    }
    window.addEventListener('livehub-scan', function (e) {
      var detail = (e && e.detail) || {};
      if (detail.text) joinPairing({ link: detail.text });
      else if (detail.error) toast('扫码失败：' + detail.error, 'warn');
    });
    var nowBtn = $('syncNowBtn');
    if (nowBtn) nowBtn.addEventListener('click', function () { syncNow(true); });
    var hwBtn = $('hwRefreshBtn');
    if (hwBtn) hwBtn.addEventListener('click', renderHardwareInfo);

    // 启动：把现有收藏并入同步文档，再与主机设备交换一次；之后前台时定期拉取
    refreshSyncState().then(function (info) {
      if (!info) return;
      return pushFavDoc().then(function () { if (hostPeers().length) syncNow(false); });
    });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden || !syncState.available) return;
      refreshSyncState().then(function () {
        pullFavDoc();
        scheduleSyncNow(300);
      });
    });
    setInterval(function () {
      if (!document.hidden && syncState.available) pullFavDoc();
    }, 15000);
    setInterval(function () {
      if (!document.hidden && syncState.available && hostPeers().length) syncNow(false);
    }, 5 * 60 * 1000);
  }

  /* ---------------- 本机硬件与播放能力 ---------------- */
  function measureRefreshRate() {
    return new Promise(function (resolve) {
      if (typeof requestAnimationFrame !== 'function' || document.hidden) return resolve(0);
      var frames = 0, start = 0;
      function tick(t) {
        if (!start) start = t;
        if (++frames >= 40) return resolve(Math.round((frames - 1) * 1000 / (t - start)));
        requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
      setTimeout(function () { resolve(0); }, 2000);
    });
  }

  function renderHardwareInfo() {
    var box = $('hwInfo');
    if (!box) return;
    var gpu = '—', webgl = '不支持';
    try {
      var canvas = document.createElement('canvas');
      var gl = canvas.getContext('webgl2');
      webgl = gl ? 'WebGL 2' : '';
      if (!gl) { gl = canvas.getContext('webgl'); webgl = gl ? 'WebGL 1' : '不支持'; }
      if (gl) {
        var ext = gl.getExtension('WEBGL_debug_renderer_info');
        gpu = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) || '—');
        var lose = gl.getExtension('WEBGL_lose_context');
        if (lose) lose.loseContext();
      }
    } catch (e) {}
    var codecs = [['H.264', 'video/mp4; codecs="avc1.640028"'], ['HEVC', 'video/mp4; codecs="hev1.1.6.L120.90"'],
      ['AV1', 'video/mp4; codecs="av01.0.08M.08"']].map(function (c) {
      var ok = false;
      try { ok = !!(window.MediaSource && MediaSource.isTypeSupported(c[1])); } catch (e) {}
      return c[0] + (ok ? ' ✓' : ' ✗');
    }).join('  ');
    var last = (state.native.lastStatus && state.native.lastStatus.last) || {};
    var engine = state.native.embedded
      ? '内置 libmpv · ' + (state.native.online ? '已就绪' : '未连接')
      : (isAndroid ? 'Android Media3（系统硬件解码）' : '网页播放（flv.js / hls.js）');
    var dpr = window.devicePixelRatio || 1;
    var rows = [
      ['显卡', gpu],
      ['图形接口', webgl],
      ['CPU 线程', navigator.hardwareConcurrency ? String(navigator.hardwareConcurrency) : '—'],
      ['内存', navigator.deviceMemory ? '约 ' + navigator.deviceMemory + ' GB' : '—'],
      ['屏幕', screen.width + '×' + screen.height + '（实际 ' + Math.round(screen.width * dpr) + '×' + Math.round(screen.height * dpr) + '，缩放 ' + dpr + '）'],
      ['刷新率', '检测中…'],
      ['播放引擎', engine],
      ['硬件解码', last.hwdec ? String(last.hwdec) : (state.native.embedded ? '播放后显示' : '由系统决定')],
      ['默认画质档位', profileLabel(state.native.profile)],
      ['网页解码支持', codecs]
    ];
    box.replaceChildren.apply(box, rows.map(function (row) {
      var wrap = createEl('div');
      wrap.appendChild(createEl('dt', '', row[0]));
      var dd = createEl('dd', '', row[1]);
      if (row[0] === '刷新率') dd.dataset.hw = 'refresh';
      wrap.appendChild(dd);
      return wrap;
    }));
    measureRefreshRate().then(function (hz) {
      var el = box.querySelector('[data-hw="refresh"]');
      if (el) el.textContent = hz ? '约 ' + hz + ' Hz' : '—';
    });
  }

  function isFav(platform, roomId) {
    if (!platform || roomId == null) return false;
    return loadFavs().some(function (f) {
      return f.platform === platform && String(f.roomId) === String(roomId);
    });
  }

  function syncCardFavButton(btn, active) {
    if (!btn) return;
    btn.classList.toggle('is-fav', active);
    btn.title = active ? '取消收藏' : '收藏';
    btn.setAttribute('aria-label', active ? '取消收藏' : '收藏直播间');
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  }

  function toggleFavorite(platform, roomId, meta) {
    platform = platform || state.platform;
    roomId = String(roomId == null ? '' : roomId).trim();
    if (!platform || !roomId) return false;
    var favs = loadFavs();
    var index = -1;
    for (var i = 0; i < favs.length; i++) {
      if (favs[i].platform === platform && String(favs[i].roomId) === roomId) { index = i; break; }
    }
    if (index >= 0) {
      favs.splice(index, 1);
      var removed = loadFavRemoved();
      removed[platform + ':' + roomId] = Date.now();
      saveFavRemoved(removed);
      saveFavs(favs);
      syncFavUI();
      toast('已取消收藏', 'info');
      log('已取消收藏：' + platformName(platform) + ' / ' + roomId);
      return false;
    }
    var info = meta || findKnownRoom(platform, roomId) || {};
    favs.unshift({
      platform: platform,
      roomId: roomId,
      title: info.title || ('直播间 ' + roomId),
      anchor: info.anchor || '',
      area: info.area || '',
      avatar: normalizeCover(info.avatar),
      online: info.online != null ? info.online : '',
      cover: normalizeCover(info.cover),
      addedAt: Date.now(),
      updatedAt: Date.now()
    });
    saveFavs(favs);
    syncFavUI();
    toast('已收藏', 'success');
    log('收藏房间：' + platformName(platform) + ' / ' + roomId);
    return true;
  }

  function fillAvatarCircle(el, room) {
    if (!el) return;
    var label = String((room && (room.anchor || room.title || platformName(room.platform))) || 'L').trim().charAt(0).toUpperCase() || 'L';
    el.textContent = label;
    var src = room ? (normalizeCover(room.avatar) || normalizeCover(room.cover)) : '';
    if (!src) return;
    var img = document.createElement('img');
    img.alt = room && room.anchor ? (room.anchor + ' 头像') : '';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', function () { if (img.parentNode) img.parentNode.removeChild(img); });
    img.src = src;
    el.appendChild(img);
  }

  function resolveFavMeta(f) {
    if (!f) return f;
    if (f.avatar && f.cover) return f;
    var known = findKnownRoom(f.platform, f.roomId);
    if (!known) return f;
    return Object.assign({}, f, {
      avatar: normalizeCover(f.avatar) || normalizeCover(known.avatar),
      cover: normalizeCover(f.cover) || normalizeCover(known.cover),
      anchor: f.anchor || known.anchor || '',
      area: f.area || known.area || '',
      online: (f.online != null && f.online !== '') ? f.online : known.online
    });
  }

  function syncSavedFavoriteMeta(meta) {
    if (!meta || !meta.platform || meta.roomId == null) return;
    var favs = loadFavs();
    var changed = false;
    for (var i = 0; i < favs.length; i++) {
      if (favs[i].platform === meta.platform && String(favs[i].roomId) === String(meta.roomId)) {
        var nextAvatar = normalizeCover(meta.avatar) || normalizeCover(favs[i].avatar);
        var nextCover = normalizeCover(meta.cover) || normalizeCover(favs[i].cover);
        var nextAnchor = meta.anchor || favs[i].anchor || '';
        var nextArea = meta.area || favs[i].area || '';
        var nextTitle = meta.title || favs[i].title || '';
        var nextOnline = (meta.online != null && meta.online !== '') ? meta.online : favs[i].online;
        if (nextAvatar !== favs[i].avatar || nextCover !== favs[i].cover ||
            nextAnchor !== favs[i].anchor || nextTitle !== favs[i].title || nextOnline !== favs[i].online) {
          favs[i] = Object.assign({}, favs[i], {
            avatar: nextAvatar,
            cover: nextCover,
            anchor: nextAnchor,
            area: nextArea,
            title: nextTitle,
            online: nextOnline
          });
          changed = true;
        }
        break;
      }
    }
    if (changed) {
      saveFavs(favs);
      if (state.route === 'favorites') {
        renderFavList(favs);
      }
    }
  }

  /* 收藏开播状态只保留在本机内存。undefined 等待查询，null 表示平台未给出可信结果。 */
  var FAV_LIVE_TTL = 120000;
  var favLiveLoading = false;
  var favLiveOnly = false;
  var favRows = new Map();

  function favLiveOf(f) {
    var entry = state.favLive[favKey(f)];
    return entry && entry.live;
  }

  function sortFavsByLive(favs) {
    function rank(f) {
      var live = favLiveOf(f);
      return live === true ? 0 : (live === false ? 2 : 1);
    }
    return favs.slice().sort(function (a, b) { return rank(a) - rank(b); });
  }

  function syncLiveLabel(el, live) {
    el.classList.toggle('is-live', live === true);
    el.classList.toggle('is-offline', live === false);
    el.querySelector('.live-state-chip').textContent = live === true ? '直播中'
      : live === false ? '未开播' : live === null ? '状态未知' : '查询中';
  }

  function updateFavRow(key) {
    var row = favRows.get(key);
    if (!row) return;
    var entry = state.favLive[key];
    var live = entry && entry.live;
    syncLiveLabel(row.card, live);
    syncLiveLabel(row.avatar, live);
    var online = row.card.querySelector('.online-pill');
    row.room.online = live === true && entry.online != null ? entry.online : '';
    online.textContent = formatOnline(row.room.online);
    online.hidden = !online.textContent;
  }

  function syncFavFilter() {
    var total = favRows.size;
    if (!total) favLiveOnly = false;
    var liveCount = 0, unknown = 0, pending = 0, visible = 0;
    favRows.forEach(function (row, key) {
      var entry = state.favLive[key];
      if (!entry) pending++;
      else if (entry.live === null) unknown++;
      else if (entry.live) liveCount++;
      var hide = favLiveOnly && !(entry && entry.live);
      var hideAvatar = hide || visible >= 20;
      if (row.card.hidden !== hide) row.card.hidden = hide;
      if (row.avatar.hidden !== hideAvatar) row.avatar.hidden = hideAvatar;
      if (!hide) visible++;
    });
    homeFavPreview.hidden = !visible;
    $('favLiveOnly').setAttribute('aria-pressed', String(favLiveOnly));
    $('favLiveOnly').hidden = !total;
    $('refreshFavBtn').hidden = !total;
    $('refreshFavBtn').disabled = favLiveLoading;
    setMetric('favRefreshLabel', favLiveLoading ? '刷新中' : '刷新状态');
    var summary = total + ' 个房间';
    if (total) summary += ' · ' + liveCount + ' 个在播';
    if (pending) summary += ' · ' + pending + ' 个查询中';
    else if (unknown) summary += ' · ' + unknown + ' 个未知';
    setMetric('favCount', summary);
    $('favLiveEmpty').hidden = !favLiveOnly || liveCount > 0;
    if (favLiveOnly && !liveCount) {
      setMetric('favLiveEmptyText', pending || favLiveLoading ? '正在查询开播状态…'
        : unknown ? '暂未查到直播，部分房间状态未知，可刷新重试' : '收藏的主播暂时都没开播');
    }
  }

  async function fetchFavMeta(f) {
    var adapter = window.PlatformAdapter && window.PlatformAdapter.get(f.platform);
    if (!adapter || !adapter.fetchRoomMeta) return null;
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, 10000);
    try {
      return await adapter.fetchRoomMeta(f.roomId, controller.signal);
    } catch (e) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function refreshFavLiveStatus(force) {
    if (favLiveLoading || state.route !== 'favorites' || document.hidden) return;
    var now = Date.now();
    var todo = loadFavs().filter(function (f) {
      var entry = state.favLive[favKey(f)];
      return force || !entry || now - entry.at >= (entry.live === null ? 30000 : FAV_LIVE_TTL);
    });
    if (!todo.length) return;
    favLiveLoading = true;
    todo.forEach(function (f) {
      var key = favKey(f);
      if (favLiveOf(f) === null) {
        delete state.favLive[key];
        updateFavRow(key);
      }
    });
    syncFavFilter();
    var metas = {};
    // 逐个更新标签，整批完成后只排一次序，避免用户点击时卡片不断移动。
    async function worker() {
      while (todo.length && state.route === 'favorites' && !document.hidden) {
        var f = todo.shift();
        var key = favKey(f);
        if (!favRows.has(key)) continue;
        var meta = await fetchFavMeta(f);
        var live = meta && typeof meta.isLive === 'boolean' ? meta.isLive : null;
        metas[key] = meta;
        state.favLive[key] = { live: live, at: Date.now(), online: meta && meta.online };
        updateFavRow(key);
        syncFavFilter();
      }
    }
    try {
      await Promise.all([worker(), worker(), worker()]);
    } finally {
      favLiveLoading = false;
      syncFavFilter();
    }
    // 重新读取，保留查询期间用户删除或从其他设备同步的收藏。
    var favs = loadFavs();
    var changed = false;
    favs.forEach(function (f, i) {
      var meta = metas[favKey(f)];
      if (!meta) return;
      var next = Object.assign({}, f, {
        title: meta.title || f.title,
        anchor: meta.anchor || f.anchor,
        area: meta.area || f.area,
        avatar: normalizeCover(f.avatar) || normalizeCover(meta.avatar),
        cover: normalizeCover(meta.cover) || normalizeCover(f.cover)
      });
      if (JSON.stringify(next) !== JSON.stringify(f)) { favs[i] = next; changed = true; }
    });
    if (changed) saveFavs(favs);
    if (state.route === 'favorites') {
      // 仅人气变化时保留现有卡片，避免重载封面和打断键盘导航。
      var order = Array.from(favRows.keys());
      if (changed || order.length !== favs.length ||
          sortFavsByLive(favs).some(function (f, i) { return order[i] !== favKey(f); })) {
        renderFavList(favs);
      }
      if (favs.some(function (f) { return !state.favLive[favKey(f)]; })) refreshFavLiveStatus(false);
    }
  }

  function renderFavList(favs) {
    if (!favList || !homeFavPreview) return;
    var active = document.activeElement;
    var focused = active && active.closest('[data-fav-key]');
    var focusKey = focused && focused.dataset.favKey;
    var scrollLeft = homeFavPreview.scrollLeft;
    favRows.clear();
    favList.innerHTML = '';
    homeFavPreview.innerHTML = '';
    if (!favs.length) {
      showEmptyState(
        favList,
        '还没有收藏',
        '在发现页或播放页点击星标，把常看的主播收进来。',
        '去发现页看看',
        function () { navigate('home'); }
      );
    }
    sortFavsByLive(favs).forEach(function (raw) {
      var f = Object.assign({}, resolveFavMeta(raw));
      var key = favKey(f);
      var btn = createEl('button', 'fav-avatar-chip');
      btn.type = 'button';
      btn.dataset.favKey = key;
      btn.title = (f.anchor || f.title || ('直播间 ' + f.roomId)) + ' · ' + platformName(f.platform);
      var ring = createEl('span', 'fav-avatar-ring');
      fillAvatarCircle(ring, f);
      btn.appendChild(ring);
      btn.appendChild(createEl('span', 'live-state-chip'));
      btn.appendChild(createEl('span', 'fav-avatar-name', f.anchor || f.title || ('房间 ' + f.roomId)));
      btn.addEventListener('click', function () { playRoom(f.platform, f.roomId, false, f); });
      var card = makeLiveCard(f, { showAvatar: true, favorite: true });
      card.dataset.favKey = key;
      favRows.set(key, { card: card, avatar: btn, room: f });
      updateFavRow(key);
      homeFavPreview.appendChild(btn);
      favList.appendChild(card);
    });
    syncFavFilter();
    homeFavPreview.scrollLeft = scrollLeft;
    var row = favRows.get(focusKey);
    if (row) {
      var next = focused.classList.contains('fav-avatar-chip') ? row.avatar : row.card;
      if (active !== focused) next = row.card.querySelector('.live-card-fav');
      if (next) next.focus({ preventScroll: true });
    }
  }

  function updateFavoriteButtons(favs) {
    favs = favs || loadFavs();
    var currentFav = !!(state.roomId && state.platform && favs.some(function (f) {
      return f.platform === state.platform && String(f.roomId) === String(state.roomId);
    }));
    var topTarget = currentFavoriteTarget();
    var topFav = !!(topTarget && favs.some(function (f) {
      return f.platform === topTarget.platform && String(f.roomId) === String(topTarget.roomId);
    }));

    var watchBtn = $('watchFavBtn');
    if (watchBtn) {
      var watchLabel = watchBtn.querySelector('span');
      if (watchLabel) watchLabel.textContent = currentFav ? '已收藏' : '收藏';
      else watchBtn.textContent = currentFav ? '已收藏' : '收藏';
      watchBtn.title = currentFav ? '取消收藏' : '收藏直播间';
      watchBtn.classList.toggle('is-active', currentFav);
      watchBtn.disabled = !state.roomId;
    }

    if (favBtn) {
      favBtn.hidden = true;
    }

    var spotFav = $('spotlightFavBtn');
    if (spotFav) {
      var room = state.spotlightRoom;
      var active = room ? favs.some(function (f) {
        var rid = room.roomId != null ? room.roomId : (room.roomid != null ? room.roomid : room.rid);
        return f.platform === (room.platform || state.browsePlatform) && String(f.roomId) === String(rid);
      }) : false;
      var label = spotFav.querySelector('span');
      if (label) label.textContent = active ? '已收藏' : '收藏';
      spotFav.classList.toggle('is-active', active);
      spotFav.disabled = !room;
    }
  }

  function syncFavUI() {
    var favs = loadFavs();
    var badge = $('favNavBadge');
    if (badge) {
      badge.textContent = String(favs.length);
      badge.hidden = favs.length === 0;
    }

    var keys = new Set(favs.map(favKey));
    $$('.live-card').forEach(function (card) {
      var btn = card.querySelector('.live-card-fav');
      if (btn) syncCardFavButton(btn, keys.has(favKey(card.dataset)));
    });

    if (state.route === 'favorites') {
      renderFavList(favs);
      refreshFavLiveStatus(false);
    }
    updateFavoriteButtons(favs);
  }

  /* ---------------- 最近观看 ---------------- */
  function loadRecentRooms() {
    try {
      var list = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
      return Array.isArray(list) ? list : [];
    } catch (e) {
      return [];
    }
  }

  function saveRecentRooms(list) {
    try { localStorage.setItem(RECENT_KEY, JSON.stringify((list || []).slice(0, 40))); } catch (e) {}
  }

  function rememberRecentRoom(room) {
    if (!room || !room.platform || room.roomId == null) return;
    var list = loadRecentRooms().filter(function (item) {
      return !(item.platform === room.platform && String(item.roomId) === String(room.roomId));
    });
    list.unshift({
      platform: room.platform,
      roomId: String(room.roomId),
      title: room.title || ('直播间 ' + room.roomId),
      anchor: room.anchor || '',
      area: room.area || '',
      avatar: normalizeCover(room.avatar),
      online: room.online != null ? room.online : '',
      cover: normalizeCover(room.cover)
    });
    saveRecentRooms(list);
  }

  function renderRecent() {
    if (!recentList) return;
    var recents = loadRecentRooms();
    setText('recentCount', recents.length + ' 条记录');
    var clearBtn = $('clearRecentBtn');
    if (clearBtn) clearBtn.hidden = !recents.length;
    if (recentSection) recentSection.hidden = false;
    recentList.innerHTML = '';
    if (!recents.length) {
      showEmptyState(
        recentList,
        '还没有观看记录',
        '打开任意直播间后，会自动保存在这里方便回看。',
        '去发现热门直播',
        function () { navigate('home'); }
      );
      return;
    }
    var frag = document.createDocumentFragment();
    recents.slice(0, 30).forEach(function (room) {
      frag.appendChild(makeLiveCard({
        platform: room.platform,
        roomId: room.roomId,
        title: room.title || ('直播间 ' + room.roomId),
        anchor: room.anchor || '',
        area: room.area || '',
        avatar: room.avatar || '',
        online: room.online,
        cover: room.cover || ''
      }, { platform: room.platform }));
    });
    recentList.appendChild(frag);
  }

  /* ---------------- 房间查找 / 卡片 ---------------- */
  function roomIdOf(room) {
    if (!room) return '';
    var raw = room.roomId != null ? room.roomId : (room.roomid != null ? room.roomid : room.rid);
    return raw == null ? '' : String(raw).trim();
  }

  function findRoomInList(platform, roomId) {
    for (var i = 0; i < state.roomList.length; i++) {
      var item = state.roomList[i];
      if (!item) continue;
      if ((item.platform || platform) === platform && roomIdOf(item) === String(roomId)) return item;
    }
    return null;
  }

  function findKnownRoom(platform, roomId) {
    if (state.roomMeta && state.roomMeta.platform === platform &&
        String(state.roomMeta.roomId) === String(roomId)) return state.roomMeta;
    var fromList = findRoomInList(platform, roomId);
    if (fromList) return fromList;
    var recents = loadRecentRooms();
    for (var i = 0; i < recents.length; i++) {
      if (recents[i].platform === platform && String(recents[i].roomId) === String(roomId)) return recents[i];
    }
    var favs = loadFavs();
    for (var j = 0; j < favs.length; j++) {
      if (favs[j].platform === platform && String(favs[j].roomId) === String(roomId)) return favs[j];
    }
    return null;
  }

  function makeLiveCard(room, opts) {
    opts = opts || {};
    var platform = room.platform || opts.platform || state.browsePlatform;
    var roomId = roomIdOf(room);
    var card = document.createElement('article');
    card.className = 'live-card';
    card.tabIndex = 0;
    card.dataset.platform = platform;
    card.dataset.roomId = roomId;
    if (state.platform === platform && String(state.roomId) === roomId) card.classList.add('is-active');

    var media = createEl('div', 'live-card-media');
    fillCardMedia(media, room);

    var top = createEl('div', 'live-card-top');
    if (!opts.favorite) top.appendChild(createPlatformPill(platform));
    if (opts.favorite || typeof opts.liveStatus === 'boolean') {
      top.appendChild(createEl('span', 'live-state-chip'));
    }
    media.appendChild(top);

    var bottom = createEl('div', 'live-card-bottom');
    var onlineText = opts.liveStatus === false ? '' : formatOnline(room.online);
    if (opts.favorite || onlineText) bottom.appendChild(createEl('span', 'online-pill', onlineText));
    var areaTag = String(room.area || '').split(' · ').pop();
    if (areaTag) bottom.appendChild(createEl('span', 'live-card-area-tag', areaTag));
    media.appendChild(bottom);

    var fav = createEl('button', 'live-card-fav');
    fav.type = 'button';
    fav.appendChild(icon('i-star'));
    syncCardFavButton(fav, opts.favorite || isFav(platform, roomId));
    fav.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      toggleFavorite(platform, roomId, room);
    });
    media.appendChild(fav);

    var play = createEl('div', 'live-card-play');
    var circle = createEl('span');
    circle.appendChild(createEl('span', 'play-triangle'));
    play.appendChild(circle);
    media.appendChild(play);
    card.appendChild(media);
    if (typeof opts.liveStatus === 'boolean') syncLiveLabel(card, opts.liveStatus);

    var showAvatar = !!(opts.showAvatar || normalizeCover(room.avatar));
    var body = createEl('div', 'live-card-body' + (showAvatar ? ' has-avatar' : ''));
    if (showAvatar) {
      var avatar = createEl('span', 'live-card-avatar');
      fillAvatarCircle(avatar, room);
      body.appendChild(avatar);
    }
    var copy = showAvatar ? createEl('div', 'live-card-copy') : body;
    copy.appendChild(createEl('h3', 'live-card-title', room.title || ('直播间 ' + roomId)));
    var meta = createEl('div', 'live-card-meta');
    if (opts.favorite) meta.appendChild(createPlatformPill(platform));
    meta.appendChild(createEl('span', 'live-card-anchor', room.anchor || ('房间 ' + roomId)));
    copy.appendChild(meta);
    if (showAvatar) body.appendChild(copy);
    card.appendChild(body);

    card.addEventListener('click', function (e) {
      if (e.target && e.target.closest && e.target.closest('.live-card-fav')) return;
      playRoom(platform, roomId, false, room);
    });
    card.addEventListener('keydown', function (e) {
      if (e.target !== card) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        playRoom(platform, roomId, false, room);
      }
    });
    return card;
  }

  /* ---------------- 首页 / 视图路由 ---------------- */
  function renderSpotlight() {
    var favs = loadFavs();
    var recents = loadRecentRooms();
    // 横幅只展示当前平台的房间：热门第一 > 该平台收藏 > 该平台最近观看
    var samePlatform = function (r) { return r && (r.platform || state.browsePlatform) === state.browsePlatform; };
    var favPick = favs.filter(samePlatform)[0] || null;
    var recentPick = recents.filter(samePlatform)[0] || null;
    var featured = samePlatform(state.featuredRoom) ? state.featuredRoom : null;
    var room = featured || favPick || recentPick || null;
    state.spotlightRoom = room;
    var card = $('spotlightCard');
    if (card) card.hidden = !!state.lastListQuery || !room;
    var kicker = room && room === featured ? '当前人气第一' : (room && room === favPick ? '来自收藏' : '最近看过');
    setText('spotlightKicker', kicker);
    var coverSrc = room ? normalizeCover(room.cover) : '';
    if (card) {
      if (coverSrc) card.style.setProperty('--spot-cover', 'url("' + coverSrc.replace(/["\\]/g, '') + '")');
      else card.style.removeProperty('--spot-cover');
    }

    var title = $('spotlightTitle');
    var meta = $('spotlightMeta');
    var spotPlay = $('spotlightPlayBtn');

    if (room) {
      var src = normalizeCover(room.cover);
      if (spotlightCover) {
        if (src) {
          if (spotlightCover.dataset.failed === src) {
            spotlightCover.hidden = true;
          } else {
            if (spotlightCover.getAttribute('src') !== src) {
              spotlightCover.dataset.failed = '';
              spotlightCover.setAttribute('src', src);
            }
            spotlightCover.hidden = false;
          }
        } else {
          spotlightCover.removeAttribute('src');
          spotlightCover.hidden = true;
        }
      }
      var platform = room.platform || state.browsePlatform;
      setText(title, room.title || ('直播间 ' + roomIdOf(room)));
      var bits = [];
      if (room.anchor) bits.push('主播 ' + room.anchor);
      if (room.area) bits.push(room.area);
      var online = formatOnline(room.online);
      if (online) bits.push(online + ' 人气');
      if (!bits.length) bits.push(platformName(platform) + ' 热门直播');
      setText(meta, bits.join(' · '));
      setPlatformPill($('spotlightPlatform'), platform);
      if (spotPlay) spotPlay.disabled = false;
    } else {
      if (spotlightCover) { spotlightCover.removeAttribute('src'); spotlightCover.hidden = true; }
      setText(title, '正在载入直播列表');
      setText(meta, 'B站、斗鱼、虎牙、抖音，一处观看');
      setPlatformPill($('spotlightPlatform'), state.browsePlatform);
      if (spotPlay) spotPlay.disabled = true;
    }
    updateFavoriteButtons(favs);
  }

  function updateWatchHeader(meta) {
    state.roomMeta = meta || null;
    var onlineWrap = $('watchOnline');
    var onlineTextEl = $('watchOnlineText');
    fillWatchAvatar($('watchAvatar'), meta);
    if (!meta) {
      setText('watchTitle', '尚未选择直播间');
      setText('watchAnchor', '');
      setText('watchArea', '');
      if (onlineWrap) onlineWrap.hidden = true;
      if (onlineTextEl) onlineTextEl.textContent = '';
      setPlatformPill($('watchPlatformPill'), state.browsePlatform);
      setText('siTitle', '');
      setPlatformPill($('siPlatform'), state.browsePlatform);
      setText('siAnchor', '');
      setText('siArea', '');
    } else {
      // 标题里常带换行、连续空格；分类可能是“父分区 · 子分区”
      var clean = function (v) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); };
      var title = clean(meta.title) || ('直播间 ' + meta.roomId);
      var area = /^https?:/i.test(String(meta.area || '')) ? '' : clean(meta.area);
      setText('watchTitle', title);
      setText('watchAnchor', clean(meta.anchor));
      setText('watchArea', area);
      var titleEl = $('watchTitle');
      if (titleEl) titleEl.title = title;
      var anchorEl = $('watchAnchor');
      if (anchorEl) anchorEl.title = clean(meta.anchor);
      var areaEl = $('watchArea');
      if (areaEl) areaEl.title = area;
      var onlineStr = formatOnline(meta.online);
      if (onlineWrap && onlineTextEl) {
        onlineWrap.hidden = !onlineStr;
        onlineTextEl.textContent = onlineStr ? (onlineStr + ' 人气') : '';
      }
      setPlatformPill($('watchPlatformPill'), meta.platform);
      setText('siTitle', title);
      setPlatformPill($('siPlatform'), meta.platform);
      setText('siAnchor', meta.anchor || '');
      setText('siArea', meta.area || '');
    }
    updateFavoriteButtons();
    updateMiniPlayer();
    syncAppState();
  }

  function updateMiniPlayer() {
    if (!miniPlayer) return;
    var show = !!(state.playing && state.route !== 'watch' && state.roomMeta);
    miniPlayer.hidden = !show;
    if (!show) return;
    setText('miniTitle', state.roomMeta.title || '正在播放');
    var bits = [platformName(state.roomMeta.platform)];
    if (state.roomMeta.anchor) bits.push(state.roomMeta.anchor);
    bits.push(state.native.active ? (nativeShortName() + ' · ' + profileLabel(state.native.profile)) : '网页播放');
    setText('miniMeta', bits.join(' · '));
  }

  function syncChrome() {
    var hasRoom = !!(state.playing || state.roomId);
    if (navWatchBtn) navWatchBtn.hidden = !hasRoom;
    var mobileWatch = $('mobileWatchTab');
    if (mobileWatch) mobileWatch.hidden = !hasRoom;
    updateMiniPlayer();
    updateFavoriteButtons();
  }

  function parseHash() {
    var raw = String(window.location.hash || '').replace(/^#\/?/, '').split('?')[0].toLowerCase();
    return ROUTES.indexOf(raw) >= 0 ? raw : 'home';
  }

  /* 深链：#/watch?platform=huya&room=333003 直接打开直播间
   * （分享链接、安卓 Intent、电视端启动参数共用） */
  function readDeepLink() {
    var raw = String(window.location.hash || '');
    var q = raw.indexOf('?');
    if (q < 0) return null;
    var params;
    try { params = new URLSearchParams(raw.slice(q + 1)); } catch (e) { return null; }
    var platform = String(params.get('platform') || '').toLowerCase();
    var room = String(params.get('room') || '').trim();
    if (!PLATFORM_NAMES[platform] || !room) return null;
    return { platform: platform, room: room };
  }

  function consumeDeepLink() {
    var link = readDeepLink();
    if (!link) return false;
    if (window.history && window.history.replaceState) {
      window.history.replaceState(null, '', '#/watch');
    }
    playRoom(link.platform, link.room);
    return true;
  }

  function applyRoute(name) {
    if (ROUTES.indexOf(name) < 0) name = 'home';
    var changed = state.route !== name;
    if (changed && name === 'settings') state.routeBeforeSettings = state.route;
    if (changed && state.route === 'settings') {
      stopBiliQrLogin();
      if (syncState.pairTimer) stopPairing(false);
    }
    state.route = name;
    if (name !== 'watch') {
      setPlayerFullscreen(false);
      clearSuperMarquee();
    }
    document.body.classList.toggle('route-watch', name === 'watch');
    syncAccentPlatform();

    $$('.view').forEach(function (view) {
      view.hidden = view.dataset.view !== name;
    });
    $$('.nav-item[data-route], .mobile-tab[data-route], .rail-action[data-route]').forEach(function (btn) {
      var active = btn.dataset.route === name;
      btn.classList.toggle('active', active);
      if (active) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });

    syncChrome();
    if (name === 'favorites') {
      syncFavUI();
    }
    if (name === 'history') {
      renderRecent();
      syncFavUI();
    }
    if (name === 'home') {
      renderSpotlight();
      if (!state.roomList.length && !state.listLoading) {
        loadRoomList({ platform: state.browsePlatform, query: state.lastListQuery || '' });
      }
    }

    var titles = { home: 'LiveHub · 发现', favorites: 'LiveHub · 收藏', history: 'LiveHub · 最近观看', watch: 'LiveHub · 播放', settings: 'LiveHub · 设置' };
    if (name === 'settings') refreshDiagnosticsPreview();
    document.title = titles[name] || titles.home;
    if (changed) {
      var stack = document.querySelector('.view-stack');
      if (stack) stack.scrollTop = 0;
    }
    if (name === 'watch') refreshDanmuViewport();
    syncNativeDanmuConfig();
    scheduleStageRectSettled();
  }

  function navigate(name, opts) {
    if (ROUTES.indexOf(name) < 0) name = 'home';
    var hash = '#/' + name;
    var changed = state.route !== name;
    if (window.location.hash !== hash) {
      if (opts && opts.replace && window.history && window.history.replaceState) {
        window.history.replaceState(null, '', hash);
      } else {
        window.location.hash = hash;
      }
    }
    applyRoute(name);
    if (changed) {
      var stack = document.querySelector('.view-stack');
      if (stack) stack.scrollTop = 0;
    }
    scheduleStageRect();
  }

  /* ---------------- 主题系统（浅色 / 深色 / 跟随系统） ---------------- */
  function resolveThemeDark(pref) {
    if (pref === 'dark') return true;
    if (pref === 'light') return false;
    try {
      return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    } catch (e) {
      return true;
    }
  }

  function syncRangeTrack(input) {
    if (!input) return;
    var min = Number(input.min);
    var max = Number(input.max);
    var val = Number(input.value);
    if (!isFinite(min)) min = 0;
    if (!isFinite(max) || max <= min) max = 100;
    if (!isFinite(val)) val = min;
    var pct = Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100));
    input.style.setProperty('--range-pct', pct.toFixed(1) + '%');
  }

  function applyTheme(pref, persist) {
    if (pref !== 'light' && pref !== 'dark' && pref !== 'system') pref = 'system';
    state.themePref = pref;
    if (persist !== false) store(THEME_KEY, pref);
    var isDark = resolveThemeDark(pref);
    var mode = isDark ? 'dark' : 'light';
    var root = document.documentElement;
    var changed = root.getAttribute('data-theme') !== mode;
    if (changed) root.classList.add('theme-switching');
    root.setAttribute('data-theme', mode);
    root.setAttribute('data-theme-pref', pref);
    if (changed) {
      void root.offsetHeight;
      var clearSwitch = function () { root.classList.remove('theme-switching'); };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(clearSwitch);
      else setTimeout(clearSwitch, 0);
    }

    var toggleBtn = $('themeToggleBtn');
    if (toggleBtn) {
      var nextLabel = isDark ? '切换到浅色模式' : '切换到深色模式';
      toggleBtn.title = nextLabel;
      toggleBtn.setAttribute('aria-label', nextLabel);
    }
    $$('.theme-seg-btn').forEach(function (btn) {
      var active = btn.dataset.themeMode === pref;
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    if (state.native.embedded) {
      // 把页面实际底色同步给 GTK 窗口：播放页透明区域露出的就是这个颜色
      var bg = '';
      try { bg = getComputedStyle(root).getPropertyValue('--bg').trim(); } catch (e) {}
      postEmbed({ type: 'theme', dark: isDark, bg: bg });
    }
  }

  function initTheme() {
    var saved = stored(THEME_KEY, 'system');
    applyTheme(saved, false);
    if (window.matchMedia) {
      var mq = window.matchMedia('(prefers-color-scheme: dark)');
      var onChange = function () {
        if (state.themePref === 'system') applyTheme('system', false);
      };
      if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange);
      else if (typeof mq.addListener === 'function') mq.addListener(onChange);
    }
  }

  /* ---------------- 多平台布局模式（Windows / macOS / Linux / Android / Android TV） ---------------- */
  function detectAutoUiMode() {
    var ua = (typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent : '';
    if (/Android.*TV|AFT[A-Z]|SmartTV|BRAVIA|Tizen|Web0S|Shield|MiBOX|Leanback|GoogleTV/i.test(ua)) {
      return 'tv';
    }
    var coarse = false;
    try {
      coarse = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
    } catch (e) {}
    if (window.innerWidth <= 768 || (coarse && window.innerWidth <= 900)) {
      return 'mobile';
    }
    return 'desktop';
  }

  function applyUiMode(pref, persist) {
    if (pref !== 'auto' && pref !== 'desktop' && pref !== 'mobile' && pref !== 'tv') pref = 'auto';
    state.uiModePref = pref;
    if (persist !== false) store(UI_MODE_KEY, pref);
    var resolved = pref === 'auto' ? detectAutoUiMode() : pref;
    state.uiMode = resolved;
    document.documentElement.setAttribute('data-ui-mode', resolved);
    document.documentElement.setAttribute('data-ui-mode-pref', pref);
    $$('.ui-mode-btn').forEach(function (btn) {
      var active = btn.dataset.uiMode === pref;
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    refreshDanmuViewport();
    scheduleStageRectSettled();
  }

  function initUiMode() {
    var ua = (typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent : '';
    var isMac = /Macintosh|Mac OS X/i.test(ua) && !/iPhone|iPad/i.test(ua);
    var kbd = document.querySelector('.search-kbd');
    if (kbd && isMac) kbd.textContent = '⌘ K';
    var urlMode = '';
    try { urlMode = new URLSearchParams(window.location.search || '').get('mode') || ''; } catch (e) {}
    var saved = urlMode || stored(UI_MODE_KEY, 'auto');
    applyUiMode(saved, false);
  }

  function handleTvSpatialNav(direction) {
    var root = $('appShell');
    if (!root) return false;
    var candidates = $$('button:not(:disabled), a[href], summary, input:not(:disabled), .live-card', root)
      .filter(function (el) {
        if (el.hidden || el.offsetParent === null) return false;
        var rect = el.getBoundingClientRect();
        return rect.width > 4 && rect.height > 4;
      });
    if (!candidates.length) return false;

    var active = document.activeElement;
    if (!active || candidates.indexOf(active) < 0) {
      candidates[0].focus();
      try { candidates[0].scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) {}
      return true;
    }

    var origin = active.getBoundingClientRect();
    var ox = origin.left + origin.width / 2;
    var oy = origin.top + origin.height / 2;
    var best = null;
    var bestScore = Infinity;

    for (var i = 0; i < candidates.length; i++) {
      var el = candidates[i];
      if (el === active) continue;
      var r = el.getBoundingClientRect();
      var cx = r.left + r.width / 2;
      var cy = r.top + r.height / 2;
      var dx = cx - ox;
      var dy = cy - oy;
      var primary = 0;
      var secondary = 0;
      if (direction === 'right') {
        if (dx <= 6) continue;
        primary = dx;
        secondary = Math.abs(dy);
      } else if (direction === 'left') {
        if (dx >= -6) continue;
        primary = -dx;
        secondary = Math.abs(dy);
      } else if (direction === 'down') {
        if (dy <= 6) continue;
        primary = dy;
        secondary = Math.abs(dx);
      } else if (direction === 'up') {
        if (dy >= -6) continue;
        primary = -dy;
        secondary = Math.abs(dx);
      }
      var score = primary + secondary * 2.6;
      if (score < bestScore) {
        bestScore = score;
        best = el;
      }
    }

    if (best) {
      best.focus();
      try { best.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) {}
      return true;
    }
    return false;
  }

  /* ---------------- 舞台状态 ---------------- */
  function setStageUnmuteVisible(visible) {
    var btn = $('stageUnmuteBtn');
    if (btn) btn.hidden = !visible;
  }

  function clearStageNoticeTimer() {
    if (stageNoticeTimer) {
      clearTimeout(stageNoticeTimer);
      stageNoticeTimer = null;
    }
  }

  function hideStageNotice() {
    clearStageNoticeTimer();
    if (stageNotice) stageNotice.hidden = true;
  }

  function scheduleStageNoticeAutoHide() {
    clearStageNoticeTimer();
    if (!stageNotice || stageNotice.hidden || stageNoticeHovered) return;
    stageNoticeTimer = setTimeout(function () {
      stageNoticeTimer = null;
      if (!stageNoticeHovered && stageNotice) stageNotice.hidden = true;
    }, 8000);
  }

  function formatStageError(raw) {
    var msg = String(raw || '').trim();
    if (!msg) return '';
    if (/getaddrinfo\s+(?:EAI_AGAIN|ENOTFOUND)/i.test(msg)) {
      return '网络或 DNS 解析失败，请检查网络连接并确认通过 npm start 启动本地代理（' +
        msg.replace(/\{\"error\":\"([^\"]+)\"\}/g, '$1').slice(0, 140) + '）';
    }
    return msg.replace(/\{\"error\":\"([^\"]+)\"\}/g, '$1');
  }

  var gestureHudTimer = null;
  var suppressStageClickUntil = 0;

  function syncMuteUI() {
    var btn = $('muteBtn');
    var volEl = $('volume');
    var volValEl = $('volumeVal');
    var vol = Number(volEl ? volEl.value : 80);
    if (!isFinite(vol)) vol = 80;
    var isMuted = (state.native.active || !state.playing)
      ? (vol === 0 || state.muted)
      : !!(video && (video.muted || video.volume === 0));
    var displayVol = isMuted ? 0 : Math.max(0, Math.min(100, Math.round(vol)));
    if (volEl) {
      volEl.style.setProperty('--vol-pct', displayVol + '%');
    }
    if (volValEl) {
      volValEl.textContent = String(displayVol);
    }
    if (!btn) return;
    btn.classList.toggle('is-muted', isMuted);
    btn.setAttribute('aria-pressed', isMuted ? 'true' : 'false');
    btn.title = isMuted ? '取消静音' : '静音';
  }

  function setStageBrightness(pct) {
    var next = Math.max(20, Math.min(100, Math.round(Number(pct) || 100)));
    state.brightness = next;
    var mask = $('stageBrightnessMask');
    if (mask) {
      var dimOpacity = ((100 - next) / 100) * 0.82;
      mask.style.opacity = dimOpacity <= 0.001 ? '0' : dimOpacity.toFixed(3);
    }
    var resetBtn = $('ctxResetBrightness');
    if (resetBtn) resetBtn.hidden = next >= 100;
    return next;
  }

  function showStageGestureHud(kind, label, pct) {
    var hud = $('stageGestureHud');
    if (!hud) return;
    var safePct = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
    hud.dataset.kind = kind;
    var labelEl = $('stageGestureLabel');
    var valEl = $('stageGestureVal');
    var fillEl = $('stageGestureFill');
    if (labelEl) labelEl.textContent = label;
    if (valEl) valEl.textContent = safePct + '%';
    if (fillEl) fillEl.style.width = safePct + '%';
    hud.hidden = false;
    if (gestureHudTimer) clearTimeout(gestureHudTimer);
    gestureHudTimer = setTimeout(function () {
      gestureHudTimer = null;
      hud.hidden = true;
    }, 720);
  }

  function applyVolumeValue(value, sendNative) {
    var clamped = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
    var volEl = $('volume');
    if (volEl) volEl.value = String(clamped);
    if (clamped > 0) {
      state.lastVolume = clamped;
      state.muted = false;
    } else {
      state.muted = true;
    }
    if (player) player.setVolume(clamped / 100);
    if (video) {
      video.volume = clamped / 100;
      if (clamped > 0) {
        video.muted = false;
        setStageUnmuteVisible(false);
      } else {
        video.muted = true;
      }
    }
    store('livehub_volume', String(clamped));
    syncMuteUI();
    if (sendNative && state.native.active && state.native.backend === 'libmpv-native') {
      nativeRequest('/volume', {
        method: 'POST', body: JSON.stringify({ volume: clamped })
      }).catch(function () {});
    }
    return clamped;
  }

  function setStageState(s) {
    if (!stageCenter || !stageNotice || !stageInfo) return;
    syncAppState();
    var nativeActive = !!state.native.active;
    var showCenter = (s === 'idle' || s === 'loading') && !nativeActive;
    stageCenter.hidden = !showCenter;
    if (s === 'error') {
      stageNotice.hidden = false;
      if (state.lastError) {
        var formattedErr = formatStageError(state.lastError);
        var noticeText = $('stageNoticeText');
        if (noticeText) noticeText.textContent = formattedErr;
        else stageNotice.textContent = formattedErr;
      }
      scheduleStageNoticeAutoHide();
    } else {
      hideStageNotice();
    }
    if (s !== 'playing') setStageUnmuteVisible(false);
    stageInfo.hidden = isAndroid || !(s === 'playing' || nativeActive);
    if (nativeStage) nativeStage.hidden = !(s === 'playing' && nativeActive) || !!state.native.embedded;
    var embedNative = !!(nativeActive && state.native.embedded);
    var stage = $('stage');
    if (stage) stage.classList.toggle('native-playing', embedNative);
    var frame = $('playerFrame');
    if (frame) {
      frame.classList.toggle('native-playing', embedNative);
      frame.classList.toggle('is-playing', s === 'playing');
      if (s === 'playing') showPlayerControls(true);
      else showPlayerControls(false);
    }
    var dot = $('statusDot');
    if (dot) {
      dot.className = 'status-dot ' + (s === 'playing' ? 'live' : s === 'error' ? 'error' : 'idle');
      dot.title = s === 'playing' ? '直播播放中' : s === 'error' ? '播放异常' : '未播放';
    }
    var emptyHome = $('emptyHomeBtn');
    if (emptyHome) emptyHome.hidden = s !== 'idle';
    syncStageAspect();
    var textEl = stageCenter.querySelector('.placeholder-text');
    var hintEl = stageCenter.querySelector('.placeholder-hint');
    if (s === 'loading') {
      if (textEl) textEl.textContent = '正在解析直播流…';
      if (hintEl) hintEl.textContent = '正在获取可用线路与清晰度';
    } else if (s === 'idle') {
      if (textEl) textEl.textContent = '还没有选择直播间';
      if (hintEl) hintEl.textContent = '去发现页挑一个，或在顶部搜索框粘贴直播间链接';
    }
    scheduleStageRect();
  }

  function resetPlayButton() {
    if (!playBtn) return;
    playBtn.disabled = false;
    playBtn.classList.remove('is-busy');
    playBtn.setAttribute('aria-label', SEARCH_BTN_TEXT);
  }

  /* ---------------- 弹幕状态与渲染 ---------------- */
  function setDanmuStatus(text, kind) {
    var pill = $('danmuStatusText');
    if (!pill) return;
    pill.textContent = text || '等待连接';
    pill.className = 'status-pill' + (kind ? ' ' + kind : '');
  }

  function refreshDanmuViewport() {
    if (!danmakuLayer) return;
    var w = danmakuLayer.clientWidth;
    var h = danmakuLayer.clientHeight;
    if (w > 0) danmuViewportCache.width = w;
    if (h > 0) danmuViewportCache.height = h;
    try {
      var font = getComputedStyle(danmakuLayer).fontFamily;
      if (font) danmuViewportCache.font = font;
    } catch (e) {}
    if (danmuEngine && typeof danmuEngine.resize === 'function' && w > 0 && h > 0) {
      danmuEngine.resize(w, h);
    }
  }

  function updateDanmuJumpBtn() {
    var btn = $('danmuJumpBottomBtn');
    if (btn) btn.hidden = danmuAutoFollow;
  }

  function useNativeDanmuOverlay() {
    return !!(state.native.active && state.native.nativeDanmu && state.native.backend === 'libmpv-native');
  }

  function clearNativeDanmu() {
    nativeDanmuBatch.length = 0;
    if (nativeDanmuTimer) {
      clearTimeout(nativeDanmuTimer);
      nativeDanmuTimer = null;
    }
    if (state.native.nativeDanmu && state.native.online) {
      nativeRequest('/danmu-clear', { method: 'POST', timeoutMs: 1200 }).catch(function () {});
    }
  }

  function syncNativeDanmuConfig() {
    if (!state.native.nativeDanmu || !state.native.online) return;
    var sizeVal = parseInt(($('setDanmuSize') && $('setDanmuSize').value) || stored('livehub_dm_size', '24'), 10) || 24;
    var maxVal = parseInt(($('setDanmuMax') && $('setDanmuMax').value) || stored('livehub_dm_max', '18'), 10) || 18;
    var opacityVal = parseInt(($('setDanmuOpacity') && $('setDanmuOpacity').value) || stored('livehub_dm_opacity', '92'), 10) || 92;
    var areaVal = ($('dmArea') && $('dmArea').value === 'full') ? 1 : 0.5;
    var speedVal = parseFloat(($('dmSpeed') && $('dmSpeed').value) || stored('livehub_dm_speed', '1')) || 1;
    var enabled = !!(danmuOn && danmuOn.checked && state.route === 'watch');
    nativeRequest('/danmu-config', {
      method: 'POST',
      timeoutMs: 1500,
      body: JSON.stringify({
        enabled: enabled,
        fontSize: sizeVal,
        area: areaVal,
        speed: speedVal,
        maxOnScreen: maxVal,
        opacity: Math.max(0.15, Math.min(1, opacityVal / 100))
      })
    }).catch(function () {});
  }

  function flushNativeDanmuBatch() {
    nativeDanmuTimer = null;
    if (!nativeDanmuBatch.length) return;
    if (!useNativeDanmuOverlay() || !danmuOn || !danmuOn.checked || state.route !== 'watch') {
      nativeDanmuBatch.length = 0;
      return;
    }
    var items = nativeDanmuBatch.splice(0, 32);
    nativeRequest('/danmu', {
      method: 'POST',
      timeoutMs: 1200,
      body: JSON.stringify({ items: items })
    }).catch(function () {});
    if (nativeDanmuBatch.length && !nativeDanmuTimer) {
      nativeDanmuTimer = setTimeout(flushNativeDanmuBatch, 75);
    }
  }

  function queueNativeDanmu(d) {
    if (!d || !d.text) return;
    if (nativeDanmuBatch.length >= 40) nativeDanmuBatch.shift();
    nativeDanmuBatch.push({
      text: String(d.text),
      color: d.color != null ? String(d.color) : ''
    });
    if (!nativeDanmuTimer) {
      nativeDanmuTimer = setTimeout(flushNativeDanmuBatch, 70);
    }
  }

  function resetDanmuUI(statusText, hintText, kind) {
    clearTimeout(danmuRetry);
    danmuRetry = null;
    receivedCount = shownCount = 0;
    if (isAndroid) {
      $('danmuCountRow').hidden = false;
      $('danmuCounts').textContent = '收到 0 · 上屏 0';
    }
    danmuQueue.length = 0;
    danmuScreenQueue.length = 0;
    clearNativeDanmu();
    danmuAutoFollow = true;
    updateDanmuJumpBtn();
    if (danmuEngine && typeof danmuEngine.clear === 'function') danmuEngine.clear();
    if (danmuFeed) {
      danmuFeed.innerHTML = '';
      danmuFeed.appendChild(createEl('li', 'hint', hintText || '选择房间后显示'));
    }
    recentSpecial.clear();
    clearSuperCards();
    setDanmuStatus(statusText || '等待连接', kind || '');
  }

  function isDanmuBlocked(text) {
    if (!danmuKeywords.length) return false;
    var value = String(text || '').toLowerCase();
    return danmuKeywords.some(function (word) { return value.indexOf(word) !== -1; });
  }

  // 醒目留言：在画面上从右向左跑一遍，跑完只留在侧栏「醒目留言」列表。
  // 列表里未到期的排在最前并显示剩余时间，到期后按时间留作本场记录。
  var SC_LABELS = { paid: '醒目留言', super: '超级弹幕', giftNote: '礼物留言' };
  var SC_HISTORY_MAX = 100, SC_MARQUEE_LANES = 2, SC_MARQUEE_PX_PER_SEC = 140;
  var scHistory = [], scQueue = [], scLanes = [], scExpireTimer = null, scUnread = 0;

  function clearSuperMarquee() {
    scQueue.length = 0;
    scLanes.forEach(function (slot) {
      if (slot && slot.anim) { try { slot.anim.cancel(); } catch (e) {} }
    });
    scLanes = [];
    if (scLayer) scLayer.replaceChildren();
  }

  function clearSuperCards() {
    clearTimeout(scExpireTimer);
    scExpireTimer = null;
    scHistory.length = 0;
    scUnread = 0;
    clearSuperMarquee();
    refreshSuperCards();
  }

  function canRunSuperMarquee() {
    return !!scLayer && state.route === 'watch' && !(danmuOn && !danmuOn.checked);
  }

  function pumpSuperMarquee() {
    if (!canRunSuperMarquee()) { scQueue.length = 0; return; }
    while (scQueue.length) {
      var lane = -1;
      for (var i = 0; i < SC_MARQUEE_LANES; i++) {
        if (!scLanes[i]) { lane = i; break; }
      }
      if (lane < 0) return;
      var item = scQueue.shift();
      if (isDanmuBlocked(item.text)) continue;
      runSuperMarquee(item, lane);
    }
  }

  function runSuperMarquee(item, lane) {
    var el = createEl('div', 'sc-marquee');
    el.style.setProperty('--lane', String(lane));
    el.appendChild(createEl('span', 'sc-marquee-tag', item.label + (item.price ? ' ' + item.price : '')));
    if (item.user) el.appendChild(createEl('b', 'sc-marquee-user', item.user + '：'));
    el.appendChild(createEl('span', 'sc-marquee-text', item.text));
    scLayer.appendChild(el);
    var slot = { el: el, anim: null };
    scLanes[lane] = slot;
    var layerW = scLayer.clientWidth || 640;
    var width = el.offsetWidth || 240;
    var duration = Math.max(6000, Math.round((layerW + width) / SC_MARQUEE_PX_PER_SEC * 1000));
    var done = function () {
      if (scLanes[lane] !== slot) return;
      scLanes[lane] = null;
      if (el.parentNode) el.parentNode.removeChild(el);
      pumpSuperMarquee();
    };
    if (typeof el.animate === 'function') {
      slot.anim = el.animate([
        { transform: 'translateX(' + layerW + 'px)' },
        { transform: 'translateX(' + (-width) + 'px)' }
      ], { duration: duration, easing: 'linear' });
      slot.anim.onfinish = done;
    } else {
      setTimeout(done, duration);
    }
  }

  function formatClock(ms) {
    var d = new Date(ms);
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }

  function buildSuperItem(item) {
    var li = createEl('li', 'sc-item');
    var head = createEl('div', 'sc-item-head');
    head.appendChild(createEl('span', 'sc-label', item.label));
    if (item.price) head.appendChild(createEl('span', 'sc-price', item.price));
    head.appendChild(createEl('b', 'sc-user', item.user || '匿名'));
    head.appendChild(createEl('time', 'sc-time', formatClock(item.at)));
    li.appendChild(head);
    li.appendChild(createEl('p', 'sc-text', item.text));
    var bar = createEl('i', 'sc-countdown');
    li.appendChild(bar);
    item.li = li;
    item.bar = bar;
    return li;
  }

  // 重排列表：未到期的在前（新的在上），到期的随后；顺便安排下一次到期刷新。
  function refreshSuperCards() {
    clearTimeout(scExpireTimer);
    scExpireTimer = null;
    syncSuperBadges();
    var list = $('scList');
    if (!list) return;
    if (!scHistory.length) {
      list.replaceChildren(createEl('li', 'hint', '本场还没有醒目留言'));
      return;
    }
    var now = Date.now(), next = Infinity;
    var active = [], expired = [];
    scHistory.forEach(function (item) {
      if (!item.li) buildSuperItem(item);
      var live = item.end > now;
      if (live) next = Math.min(next, item.end);
      item.li.hidden = isDanmuBlocked(item.text);
      if (item.li.classList.contains('is-active') !== live) {
        item.li.classList.toggle('is-active', live);
        if (live) {
          item.bar.style.animationDuration = Math.max(1, item.end - item.at) + 'ms';
          item.bar.style.animationDelay = -(now - item.at) + 'ms';
        }
      }
      (live ? active : expired).push(item.li);
    });
    var nodes = active.concat(expired);
    if (nodes.length !== list.children.length ||
        nodes.some(function (node, i) { return list.children[i] !== node; })) {
      list.replaceChildren.apply(list, nodes);
    }
    if (next !== Infinity) {
      scExpireTimer = setTimeout(refreshSuperCards, Math.min(next - now + 50, 2147483647));
    }
  }

  function syncSuperBadges() {
    var text = scUnread > 99 ? '99+' : String(scUnread);
    ['scTabBadge', 'chatExpandBadge'].forEach(function (id) {
      var el = $(id);
      if (!el) return;
      el.textContent = text;
      el.hidden = scUnread === 0;
    });
  }

  function showSuperCard(s) {
    // 画面弹幕关闭只停跑马灯，侧栏记录照常收集
    if (!s || state.route !== 'watch') return;
    var now = Date.now();
    var hasExpiry = Number.isFinite(s.expiresAt);
    var item = {
      label: SC_LABELS[s.special] || '付费留言',
      price: s.price || '',
      user: s.user || '',
      text: s.text || '',
      at: now,
      end: hasExpiry ? s.expiresAt : now
    };
    if (scHistory.length >= SC_HISTORY_MAX) scHistory.pop();
    scHistory.unshift(item);
    if (!isDanmuBlocked(item.text) && (state.chatTab !== 'sc' || state.chatCollapsed)) scUnread++;
    refreshSuperCards();
    // 进房前已到期的留言只进记录，不再上屏
    if ((hasExpiry && s.expiresAt <= now) || !canRunSuperMarquee()) return;
    if (scQueue.length >= 20) scQueue.shift();
    scQueue.push(item);
    pumpSuperMarquee();
  }

  function queueDanmu(d) {
    if (state.route !== 'watch') return;
    if (d.special && d.eventId) {
      var key = d.special + ':' + d.eventId;
      if (recentSpecial.has(key)) return;
      if (recentSpecial.size >= 256) recentSpecial.delete(recentSpecial.values().next().value);
      recentSpecial.add(key);
    }
    if (d.special && d.special !== 'gift') {
      window.App.onSuperEvent(d);
      return;
    }
    if (danmuQueue.length >= 80) danmuQueue.shift();
    danmuQueue.push(d);
    if (!danmuFrame) danmuFrame = requestAnimationFrame(flushDanmu);
  }

  function flushDanmu() {
    danmuFrame = 0;
    if (state.route !== 'watch') {
      danmuQueue.length = 0;
      danmuScreenQueue.length = 0;
      return;
    }

    // 弹幕开关只控制画面上的滚动弹幕；侧栏列表始终更新
    var screenOn = !!(danmuOn && danmuOn.checked);
    if (!screenOn) danmuScreenQueue.length = 0;
    var incoming = danmuQueue;
    danmuQueue = [];
    var canRenderScreen = screenOn && (!state.native.active || state.native.embedded) && !!danmuEngine;
    var nativeGpuDanmu = screenOn && useNativeDanmuOverlay();

    if (incoming.length) {
      var rows = document.createDocumentFragment();
      for (var i = 0; i < incoming.length; i++) {
        var d = incoming[i];
        var msgText = d.text || '';
        var blocked = isDanmuBlocked(msgText);
        var li = document.createElement('li');
        li.dataset.message = msgText;
        li.hidden = blocked;
        if (d.special) {
          li.className = 'special-message ' + d.special;
          li.appendChild(createEl('span', 'special-label', '礼物'));
        }
        if (d.user) li.appendChild(createEl('span', 'dm-user', d.user + '：'));
        li.appendChild(createEl('span', '', msgText));
        rows.appendChild(li);
        if (!blocked && !d.special) {
          if (nativeGpuDanmu) {
            queueNativeDanmu(d);
          } else if (canRenderScreen) {
            if (danmuScreenQueue.length >= 36) danmuScreenQueue.shift();
            danmuScreenQueue.push({ msg: d, expires: Date.now() + 4000 });
          }
        }
      }
      if (rows.childNodes.length && danmuFeed) {
        var hint = danmuFeed.querySelector('.hint');
        if (hint) hint.remove();
        danmuFeed.appendChild(rows);
        while (danmuFeed.children.length > 200) danmuFeed.removeChild(danmuFeed.firstChild);
        if (danmuAutoFollow) danmuFeed.scrollTop = danmuFeed.scrollHeight;
      }
    }

    // 短时拥堵时让队首等待空轨道。列表仍立即更新，过期消息不再追播。
    receivedCount += incoming.length;
    if (!nativeGpuDanmu && canRenderScreen && danmuScreenQueue.length && !danmuRetry) {
      if (!danmuViewportCache.width) refreshDanmuViewport();
      var now = Date.now();
      while (danmuScreenQueue.length && danmuScreenQueue[0].expires <= now) danmuScreenQueue.shift();
      if (danmuScreenQueue.length) {
        var sent = danmuEngine.push(danmuScreenQueue[0].msg, danmuViewportCache);
        if (sent === false && isAndroid) {
          danmuRetry = setTimeout(function () {
            danmuRetry = null;
            if (danmuScreenQueue.length && !danmuFrame) danmuFrame = requestAnimationFrame(flushDanmu);
          }, 100);
        } else {
          danmuScreenQueue.shift();
          if (sent) shownCount++;
        }
      }
    }
    if (isAndroid) $('danmuCounts').textContent = '收到 ' + receivedCount + ' · 上屏 ' + shownCount;
    if (danmuQueue.length || (!danmuRetry && !nativeGpuDanmu && canRenderScreen && danmuScreenQueue.length)) {
      danmuFrame = requestAnimationFrame(flushDanmu);
    }
  }

  var danmuArgs = null;
  function startDanmu(platform, roomId) {
    danmuArgs = { platform: platform, roomId: roomId };
    stopDanmu();
    resetDanmuUI('等待连接', '正在连接弹幕…');
    var client = DanmuManager.start(platform, roomId);
    if (!client) {
      log('弹幕客户端未能启动（' + platformName(platform) + '）');
      return null;
    }
    log('弹幕客户端已启动（' + platformName(platform) + '），等待连接…');
    return client;
  }

  function stopDanmu() {
    if (window.DanmuManager) DanmuManager.stop();
    else if (danmuEngine && typeof danmuEngine.clear === 'function') danmuEngine.clear();
  }

  /* ---------------- 清晰度 / 线路 ---------------- */
  function renderQualityOptions(platform, qualities, selected) {
    if (!qnSel) return;
    var list = qualities && qualities.length ? qualities : (platform === 'bilibili' ? BILI_QUALITIES : []);
    qnSel.innerHTML = '';
    if (isAndroid && list.length) {
      var current = list.find(function (q) { return String(q.value) === String(selected); });
      var adaptive = document.createElement('option');
      adaptive.value = '';
      adaptive.textContent = '自动' + (current && androidPolicy.auto ? ' · ' + current.label : '');
      qnSel.appendChild(adaptive);
    }
    if (!list.length) {
      var auto = document.createElement('option');
      auto.value = '';
      auto.textContent = '自动';
      qnSel.appendChild(auto);
      qnSel.value = '';
    } else {
      list.forEach(function (q) {
        var opt = document.createElement('option');
        opt.value = String(q.value);
        opt.textContent = q.label || q.value;
        qnSel.appendChild(opt);
      });
      var wanted = selected != null ? String(selected) : String(list[0].value);
      var found = false;
      Array.prototype.forEach.call(qnSel.options, function (opt) {
        if (opt.value === wanted) found = true;
      });
      qnSel.value = isAndroid && androidPolicy.auto ? '' : (found ? wanted : String(list[0].value));
    }
    qnSel.dataset.platform = platform;
  }

  function lineHost(url) {
    try { return new URL(url).hostname || url; }
    catch (e) { return String(url || '').slice(0, 32); }
  }

  function streamLines(stream) {
    var urls = (stream && stream.urls) || {};
    function list(candidates, fallback) {
      if (typeof livePlayerUrlList === 'function') return livePlayerUrlList(candidates, fallback);
      var out = [];
      function add(value) {
        if (typeof value !== 'string') return;
        var s = value.trim();
        if (s && out.indexOf(s) < 0) out.push(s);
      }
      if (Array.isArray(candidates)) candidates.forEach(add);
      add(fallback);
      return out;
    }
    var flvLines = [];
    var hlsLines = [];
    list(urls.flvCandidates, urls.flv).forEach(function (url, i) {
      flvLines.push({ kind: 'flv', index: i, url: url });
    });
    list(urls.hlsCandidates, urls.hls).forEach(function (url, i) {
      hlsLines.push({ kind: 'hls', index: i, url: url });
    });
    return stream && stream.prefer === 'hls' ? hlsLines.concat(flvLines) : flvLines.concat(hlsLines);
  }

  function syncLineUI() {
    if (!lineSel) return;
    lineSel.hidden = !(state.lines && state.lines.length);
  }

  function hasOpenControlsPopover() {
    var frame = $('playerFrame');
    if (!frame) return false;
    if (frame.querySelector('.controls details[open]')) return true;
    if (frame.querySelector(isAndroid ? '.volume-control.is-open' : '.volume-control:hover, .volume-control:focus-within, .volume-control.is-open')) return true;
    var ctx = $('stageContextMenu');
    if (ctx && !ctx.hidden) return true;
    return false;
  }

  function clearControlsHideTimer() {
    if (controlsHideTimer) {
      clearTimeout(controlsHideTimer);
      controlsHideTimer = null;
    }
  }

  function scheduleControlsHide() {
    clearControlsHideTimer();
    var frame = $('playerFrame');
    if (!frame || !frame.classList.contains('is-playing')) return;
    if (controlsHovered || hasOpenControlsPopover()) return;
    controlsHideTimer = setTimeout(function () {
      controlsHideTimer = null;
      if (controlsHovered || hasOpenControlsPopover()) return;
      if (frame.classList.contains('is-playing')) frame.classList.remove('controls-visible');
    }, 2800);
  }

  function showPlayerControls(autoHide) {
    var frame = $('playerFrame');
    if (!frame) return;
    frame.classList.add('controls-visible');
    if (autoHide !== false && frame.classList.contains('is-playing')) {
      scheduleControlsHide();
    } else {
      clearControlsHideTimer();
    }
  }

  function renderLineOptions(lines) {
    state.lines = lines || [];
    if (!lineSel) return;
    lineSel.innerHTML = '';
    var hasMultipleKinds = false;
    var firstKind = state.lines.length ? state.lines[0].kind : '';
    for (var i = 1; i < state.lines.length; i++) {
      if (state.lines[i].kind !== firstKind) { hasMultipleKinds = true; break; }
    }
    state.lines.forEach(function (line, idx) {
      var opt = document.createElement('option');
      opt.value = line.kind + ':' + line.index;
      var num = idx + 1;
      var suffix = (hasMultipleKinds && line.kind !== firstKind) ? (' (' + line.kind.toUpperCase() + ')') : '';
      var host = lineHost(line.url);
      opt.textContent = '线路 ' + num + suffix;
      opt.dataset.host = host;
      opt.title = opt.textContent + (host ? (' · ' + host) : '');
      lineSel.appendChild(opt);
    });
    syncLineUI();
  }

  function clearLineOptions() {
    state.lines = [];
    if (!lineSel) return;
    lineSel.innerHTML = '';
    lineSel.hidden = true;
  }

  function activeLineLabel(withHost) {
    if (!lineSel || lineSel.hidden || !lineSel.value) return '';
    var opt = lineSel.options[lineSel.selectedIndex];
    if (!opt) return lineSel.value;
    if (withHost && opt.dataset && opt.dataset.host) {
      return opt.textContent + ' · ' + opt.dataset.host;
    }
    return opt.textContent;
  }

  function findLine(kind, index) {
    for (var i = 0; i < state.lines.length; i++) {
      if (state.lines[i].kind === kind && state.lines[i].index === index) return state.lines[i];
    }
    return null;
  }

  /* ---------------- 内置 libmpv / mpv 桥接 ---------------- */
  function nativeBaseUrl() {
    return String(state.native.baseUrl || '').replace(/\/+$/, '');
  }

  function nativeRequest(route, options) {
    var base = nativeBaseUrl();
    if (!base) return Promise.reject(new Error('未配置本机播放器地址'));
    var opts = Object.assign({ method: 'GET', headers: {} }, options || {});
    var timeoutMs = opts.timeoutMs || (route === '/play' ? 15000 : route === '/profile' ? 8000 : 3000);
    delete opts.timeoutMs;
    if (opts.body && !opts.headers['Content-Type']) opts.headers['Content-Type'] = 'application/json';
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = null;
    if (controller) {
      opts.signal = controller.signal;
      timer = setTimeout(function () { controller.abort(); }, timeoutMs);
    }
    return fetch(base + route, opts).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) {}
        if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
        return data;
      });
    }).finally(function () {
      if (timer) clearTimeout(timer);
    });
  }

  function setNativeBadge(text, kind) {
    var badge = $('nativeBadge');
    if (!badge) return;
    badge.textContent = text;
    badge.className = 'native-badge ' + (kind || '');
    badge.hidden = !state.native.enabled;
  }

  function nativeStateLabel(suffix) {
    return state.native.backend === 'mpv' ? ('mpv ' + suffix) : ('原生' + suffix);
  }

  function nativeShortName() {
    return state.native.backend === 'mpv' ? 'mpv' : 'libmpv';
  }

  /* 内嵌壳消息：Linux 走 WebKit 消息通道；Windows / macOS（bridge=http）发到原生接口 /embed。
     HTTP 请求可能乱序到达，带上单调递增的 seq，宿主丢弃旧消息 */
  var embedSeq = 0;
  function postEmbed(payload) {
    try {
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.livehub) {
        window.webkit.messageHandlers.livehub.postMessage(JSON.stringify(payload));
        return;
      }
      if (state.native.embedBridge === 'http' && state.native.baseUrl) {
        embedSeq = Math.max(embedSeq + 1, Date.now() * 1000);
        var body = Object.assign({ seq: embedSeq }, payload);
        fetch(state.native.baseUrl + '/embed', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          keepalive: true
        }).catch(function () {});
      }
    } catch (e) {}
  }

  function embedShellName(detail) {
    var ua = navigator.userAgent || '';
    var os = /Windows/i.test(ua) ? 'Windows' : (/Mac OS X|Macintosh/i.test(ua) ? 'macOS' : 'Linux');
    if (!detail) return os + ' 桌面内嵌壳';
    var stack = os === 'Windows' ? 'WebView2 + 子窗口 OpenGL'
      : (os === 'macOS' ? 'WKWebView + NSView OpenGL' : 'GTK + WebKit2GTK + GLArea');
    return os + ' 桌面内嵌壳 (' + stack + ')';
  }

  function scheduleStageRect() {
    if ((!state.native.embedded && !androidSession) || stageRectRaf) return;
    stageRectRaf = requestAnimationFrame(function () {
      stageRectRaf = 0;
      if (androidSession) {
        var area = androidRect();
        var signature = JSON.stringify(area);
        if (lastStageRect !== signature) {
          lastStageRect = signature;
          mediaCommand('rect', area);
          if (androidSession.active) syncStageHole(area);
        }
        return;
      }
      if (!state.native.embedded) return;
      var stage = $('stage');
      if (!stage) return;
      var rect = stage.getBoundingClientRect();
      var payload = {
        type: 'stage-rect',
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        visible: !!(state.native.active && state.route === 'watch' &&
          rect.width > 0 && rect.height > 0)
      };
      var key = payload.visible ? JSON.stringify(payload) : 'hidden';
      if (key !== lastStageRect) {
        lastStageRect = key;
        postEmbed(payload);
        syncStageHole(payload);
      }
    });
  }

  /* 桌面壳：页面整体不透明，只在原生画面所在的舞台区域挖一个透明洞，
     避免窗口其余透明区域透出桌面壁纸（合成器模糊等），亮/暗主题都稳定 */
  function syncStageHole(payload) {
    var root = document.documentElement;
    if (payload && payload.visible) {
      root.style.setProperty('--hole-x', payload.x + 'px');
      root.style.setProperty('--hole-y', payload.y + 'px');
      root.style.setProperty('--hole-w', payload.width + 'px');
      root.style.setProperty('--hole-h', payload.height + 'px');
      root.classList.add('stage-hole');
    } else {
      root.classList.remove('stage-hole');
    }
  }

  function scheduleStageRectSettled() {
    scheduleStageRect();
    stageRectSettleTimers.forEach(function (id) { clearTimeout(id); });
    stageRectSettleTimers = [];
    [80, 220].forEach(function (ms) {
      stageRectSettleTimers.push(setTimeout(function () {
        refreshDanmuViewport();
        scheduleStageRect();
      }, ms));
    });
  }

  function setPlayerFullscreen(active) {
    // 小窗时 F / 双击 / Esc 先恢复窗口
    if (miniMode.active) {
      if (miniMode.kind === 'mini') setMiniMode(false);
      return;
    }
    var frame = $('playerFrame');
    if (!frame || frame.classList.contains('is-fullscreen') === active) return;
    frame.classList.toggle('is-fullscreen', active);
    if (isAndroid) {
      setStatsHudVisible(false);
      resetAndroidSample();
    }
    document.documentElement.classList.toggle('player-expanded', active);
    relayoutStage();
    showPlayerControls(true);
    var button = $('fullscreenBtn');
    if (button) {
      button.setAttribute('aria-pressed', String(active));
      button.classList.toggle('is-fullscreen', active);
      var fsLabel = isAndroid ? (active ? '退出横屏' : '横屏全屏播放')
        : (active ? '退出全屏 (F)' : '全屏播放 (F)');
      button.title = fsLabel;
      button.setAttribute('aria-label', fsLabel);
    }
    if (state.native.embedded) {
      postEmbed({ type: 'fullscreen', active: active });
    } else if (window.LiveHubFullscreen) {
      // Android 的 WebView 会立即关闭 HTML 全屏，由 Activity 控制系统栏和方向。
      window.LiveHubFullscreen.postMessage(active ? 'enter' : 'exit');
    } else if (active && frame.requestFullscreen) {
      frame.requestFullscreen().then(function () {
        if (!frame.classList.contains('is-fullscreen') && document.fullscreenElement === frame) {
          return document.exitFullscreen();
        }
      }).catch(function () {});
    } else if (!active && document.fullscreenElement === frame) {
      document.exitFullscreen().catch(function () {});
    }
    scheduleStageRectSettled();
  }

  function syncSelectPicker(select) {
    var sync = selectPickers.get(select);
    if (sync) sync();
  }

  function initSelectPickers() {
    var menus = [];
    $$('select[data-picker]').forEach(function (select) {
      if (isAndroid && select.id === 'dmSpeed') return;
      var menu = createEl('details', 'select-picker');
      if (select.id) menu.dataset.pickerId = select.id;
      var summary = createEl('summary', 'select-trigger');
      var summaryLabel = createEl('span', 'select-trigger-label');
      var options = createEl('div', 'select-options');
      select.classList.add('select-source');
      summary.appendChild(summaryLabel);
      menu.appendChild(summary);
      menu.appendChild(options);
      select.insertAdjacentElement('afterend', menu);
      menus.push(menu);

      function sync() {
        var selected = select.options[select.selectedIndex];
        if (menu.hidden !== select.hidden || select.disabled) menu.open = false;
        menu.hidden = select.hidden || !select.options.length;
        var text = selected ? selected.textContent : select.dataset.picker;
        summaryLabel.textContent = text;
        summary.title = text;
        summary.setAttribute('aria-label', select.dataset.picker + ' · ' + text);
        summary.setAttribute('aria-disabled', String(select.disabled));
        Array.prototype.forEach.call(options.children, function (button, index) {
          button.setAttribute('aria-pressed', String(index === select.selectedIndex));
        });
      }

      function renderOptions() {
        options.replaceChildren();
        Array.prototype.forEach.call(select.options, function (option) {
          var button = createEl('button', 'select-option', option.textContent);
          button.type = 'button';
          if (option.title) button.title = option.title;
          button.disabled = option.disabled;
          button.addEventListener('click', function () {
            var previous = select.selectedIndex;
            select.selectedIndex = option.index;
            menu.open = false;
            summary.focus();
            if (select.selectedIndex !== previous) select.dispatchEvent(new Event('change', { bubbles: true }));
            sync();
          });
          options.appendChild(button);
        });
        sync();
      }
      selectPickers.set(select, sync);
      new MutationObserver(renderOptions).observe(select, { childList: true, subtree: true, attributes: true });
      summary.addEventListener('click', function (event) {
        if (select.disabled) event.preventDefault();
        menus.forEach(function (other) { if (other !== menu) other.open = false; });
        sync();
      });
      menu.addEventListener('keydown', function (event) {
        if (event.key === 'Escape' && menu.open) {
          event.stopPropagation();
          menu.open = false;
          summary.focus();
        }
      });
      select.addEventListener('change', sync);
      renderOptions();
    });
    var danmuSettings = document.querySelector('.danmu-settings');
    if (isAndroid) {
      [danmuSettings].concat(menus).forEach(function (menu) {
        menu.addEventListener('toggle', function () {
          if (menu.open && menu.closest('.controls') && state.statsHudOpen) setStatsHudVisible(false);
        });
      });
    }
    danmuSettings.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && danmuSettings.open) {
        event.stopPropagation();
        danmuSettings.open = false;
        danmuSettings.querySelector('summary').focus();
      }
    });
    document.addEventListener('click', function (event) {
      menus.forEach(function (menu) { if (!menu.contains(event.target)) menu.open = false; });
      if (!danmuSettings.contains(event.target)) danmuSettings.open = false;
    });
  }

  function setNativeStatsText(text) {
    var stats = $('nativeStats');
    if (!stats) return;
    stats.textContent = text || '';
    stats.hidden = !state.native.enabled;
  }

  function profileLabel(name) {
    return PROFILE_LABELS[name] || name || '均衡';
  }

  function syncProfileUI() {
    if (profileSel) {
      profileSel.value = state.native.profile;
      syncSelectPicker(profileSel);
    }
    var settingsProfile = $('setNativeProfile');
    if (settingsProfile) {
      settingsProfile.value = state.native.profile;
      syncSelectPicker(settingsProfile);
    }
    var selected = state.native.profile;
    if (isAndroid) {
      var modes = MobileRenderer.modes(selected);
      var scaleNow = modes.upscale ? mobileScale : 'off';
      var motionNow = modes.interpolate ? mobileMotion : 'off';
      $$('#mobileLevels button').forEach(function (btn) {
        var pressed = btn.dataset.scale ? btn.dataset.scale === scaleNow : btn.dataset.motion === motionNow;
        btn.setAttribute('aria-pressed', String(pressed));
      });
      [[$('scaleSel'), scaleNow], [$('motionSel'), motionNow]].forEach(function (pair) {
        if (!pair[0] || pair[0].value === pair[1]) return;
        pair[0].value = pair[1];
        syncSelectPicker(pair[0]);
      });
    }
    syncEnhanceSummary();
    $$('.profile-card').forEach(function (card) {
      var active = card.dataset.profile === selected;
      card.classList.toggle('active', active);
      card.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    syncEngineUI();
  }

  var SCALE_LABELS = { off: '关闭', auto: '自动', '1.25': '1.25×', '1.5': '1.5×', '2': '2×' };
  var MOTION_LABELS = { off: '关闭', eco: '省电', standard: '标准', fine: '精细' };

  // 画质面板收起时的一行摘要：当前档位，或 Android 的超分 / 补帧，或网页滤镜
  function syncEnhanceSummary() {
    var el = $('enhanceSummary');
    if (!el) return;
    var text;
    if (isAndroid) {
      var modes = MobileRenderer.modes(state.native.profile);
      var parts = [];
      if (modes.upscale) parts.push('超分 ' + SCALE_LABELS[mobileScale]);
      if (modes.interpolate) parts.push('补帧 ' + MOTION_LABELS[mobileMotion]);
      text = parts.length ? parts.join(' · ') : profileLabel(state.native.profile);
    } else if (state.native.enabled) {
      text = profileLabel(state.native.profile);
    } else {
      var names = { sharp: '锐化', warm: '暖色' };
      var on = Object.keys(names).filter(function (k) { return state.webFilters && state.webFilters[k]; });
      text = on.length ? on.map(function (k) { return names[k]; }).join(' · ') : '未加滤镜';
    }
    if (el.textContent !== text) el.textContent = text;
  }

  // Android：超分 / 补帧由面板按钮或控制栏选择器设置，最终折算成画质档位
  function setAndroidLevel(kind, value) {
    var modes = MobileRenderer.modes(state.native.profile);
    if (kind === 'scale') {
      modes.upscale = value !== 'off';
      if (modes.upscale && SCALE_LABELS[value]) {
        mobileScale = value;
        store('livehub_android_scale', mobileScale);
      }
    } else {
      modes.interpolate = value !== 'off';
      if (modes.interpolate && MOTION_LABELS[value]) {
        mobileMotion = value;
        store('livehub_android_motion', mobileMotion);
      }
    }
    selectProfile(modes.upscale ? (modes.interpolate ? 'ultra' : 'quality') : (modes.interpolate ? 'smooth' : 'low'));
    showPlayerControls(true);
  }

  function setEnhancePanelOpen(open) {
    var panel = $('enhancePanel'), body = $('enhanceBody'), btn = $('enhanceToggleBtn');
    if (!panel || !body) return;
    panel.classList.toggle('is-collapsed', !open);
    body.hidden = !open;
    if (btn) {
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      btn.title = open ? '收起画质调整' : '展开画质调整';
    }
    store('livehub_enhance_open', open ? '1' : '0');
    relayoutStage();
  }

  function reloadCurrentRoom() {
    if (!state.roomId || !state.platform) return;
    log('手动重新加载直播');
    playRoom(state.platform, state.roomId, false, state.roomMeta);
  }

  function syncNativeSettingsUI() {
    var mode = $('setNativeMode');
    var url = $('setNativeUrl');
    var auto = $('setNativeAutoDown');
    if (mode) mode.checked = state.native.enabled;
    if (url) url.value = state.native.baseUrl;
    if (auto) auto.checked = state.native.autoDowngrade;
    if (profileSel) profileSel.hidden = isAndroid;
    var badge = $('nativeBadge');
    if (badge) badge.hidden = !state.native.enabled;
    var stats = $('nativeStats');
    if (stats) stats.hidden = !state.native.enabled;
    var showWebTools = !state.native.enabled || state.native.online === false;
    var webEnhance = $('webEnhanceSection');
    if (webEnhance) webEnhance.hidden = !showWebTools;
    var webQuick = $('webEnhanceQuick');
    if (webQuick) webQuick.hidden = !showWebTools;
    // 网页播放时档位不生效：桌面端直接收起档位，只留网页滤镜（Android 用档位调超分 / 补帧）
    var profileGrid = $('profileGrid');
    if (profileGrid) profileGrid.hidden = showWebTools && !isAndroid;
    var note = $('enhanceNote');
    if (note) {
      if (!state.native.enabled || state.native.online === false) {
        note.textContent = isAndroid
          ? '自动超分匹配显示区域，手动最高 2 倍。负载过高时逐级降低增强，稳定后尝试恢复。'
          : (state.native.unavailable
            ? '网页播放：可叠加锐化和暖色滤镜。'
            : '网页播放：可叠加锐化和暖色滤镜。切换到原生播放后可选超分、补帧等画质档位。');
      } else if (state.native.embedded) {
        note.textContent = '原生播放中：超分、补帧和弹幕都由本机 GPU 渲染在这个窗口里。';
      } else {
        note.textContent = '原生播放时由本机 GPU 完成超分和补帧；原生播放器未连接时自动改用网页播放。';
      }
    }
    syncLineUI();
    syncProfileUI();
  }

  function loadNativeSettings() {
    var savedMode = stored('livehub_native_mode', '');
    state.native.enabled = savedMode === '' ? true : savedMode === '1';
    state.native.baseUrl = stored('livehub_native_url', 'http://127.0.0.1:8788');
    state.native.profile = stored('livehub_native_profile', 'balanced');
    if (!PROFILE_META[state.native.profile]) state.native.profile = 'balanced';
    state.native.autoDowngrade = stored('livehub_native_auto_down', '1') === '1';
    syncNativeSettingsUI();
  }

  function checkNativeBridge(showToast, retries) {
    if (state.native.healthRetryTimer) {
      clearTimeout(state.native.healthRetryTimer);
      state.native.healthRetryTimer = null;
    }
    if (!state.native.enabled) {
      state.native.online = null;
      setNativeBadge(nativeStateLabel('未启用'), 'offline');
      syncEngineUI();
      return Promise.resolve(false);
    }
    return nativeRequest('/health').then(function (health) {
      state.native.online = true;
      state.native.backend = health && health.backend === 'libmpv-native' ? 'libmpv-native' : 'mpv';
      state.native.nativeDanmu = !!(health && health.capabilities && health.capabilities.nativeDanmu);
      setNativeBadge(nativeStateLabel('在线'), 'online');
      if (showToast) toast(state.native.backend === 'mpv' ? '本机 mpv 已连接' : '内置 libmpv 已就绪', 'success');
      syncNativeSettingsUI();
      syncNativeDanmuConfig();
      syncEngineUI();
      return true;
    }).catch(function (e) {
      state.native.online = false;
      state.native.nativeDanmu = false;
      setNativeBadge(nativeStateLabel('离线'), 'offline');
      var hint = state.native.backend === 'mpv'
        ? '请运行 npm run start:mpv'
        : '请使用 npm start 启动内置 libmpv 播放核心';
      setNativeStatsText('未连接：' + (e.message || hint));
      if (showToast) toast((state.native.backend === 'mpv' ? 'mpv' : '原生播放器') + '未连接：' + (e.message || hint), 'warn');
      if (retries > 0 && state.native.enabled) {
        state.native.healthRetryTimer = setTimeout(function () {
          state.native.healthRetryTimer = null;
          if (state.native.enabled) checkNativeBridge(false, retries - 1);
        }, 900);
      }
      syncNativeSettingsUI();
      syncEngineUI();
      return false;
    });
  }

  function updateNativeStats(status) {
    if (!status) return;
    if (status.lineUrl && state.lines && state.lines.length && lineSel) {
      for (var i = 0; i < state.lines.length; i++) {
        if (state.lines[i].url === status.lineUrl) {
          lineSel.value = state.lines[i].kind + ':' + state.lines[i].index;
          syncSelectPicker(lineSel);
          break;
        }
      }
    }
    var last = status.last || {};
    var parts = [profileLabel(status.profile || state.native.profile)];
    if (last.width && last.height) parts.push(last.width + '×' + last.height);
    if (last.vfps) parts.push(Math.round(last.vfps) + 'fps');
    if (last.drop != null) parts.push('丢帧 ' + last.drop);
    if (last.hwdec && last.hwdec !== 'no') parts.push('硬解');
    if (status.lineCount > 1 && status.line) parts.push('线路 ' + status.line + '/' + status.lineCount);
    var missing = status.shaders && status.shaders.missing;
    if (missing && missing.length) parts.push('缺 shader ' + missing.length);
    setNativeStatsText(parts.join(' · '));
    syncEngineUI();
  }

  function syncEngineUI() {
    var meta = PROFILE_META[state.native.profile] || PROFILE_META.balanced;
    var enabled = state.native.enabled;
    var active = enabled && state.native.active;
    var online = state.native.online;
    var modeText;
    var modeKind;

    if (androidSession) {
      modeText = androidSession.active ? '原生播放' : '原生连接中';
      modeKind = androidSession.active ? 'live' : 'warn';
    } else if (!enabled) {
      modeText = '网页播放';
      modeKind = '';
    } else if (online === false) {
      modeText = state.native.backend === 'mpv' ? 'mpv 未连接' : '原生未连接';
      modeKind = 'bad';
    } else if (online === null) {
      modeText = state.native.backend === 'mpv' ? '正在连接 mpv' : '正在连接';
      modeKind = 'warn';
    } else if (active) {
      modeText = state.native.backend === 'mpv' ? 'mpv 播放中' : '原生播放中';
      modeKind = 'live';
    } else {
      modeText = state.native.backend === 'mpv' ? 'mpv 就绪' : '原生就绪';
      modeKind = 'ok';
    }

    setStatusPill($('homeEngineStatus'), modeText, modeKind);
    setStatusPill($('engineModeLabel'), modeText, modeKind);
    if (window.LiveHubFullscreen) {
      $('webEnhanceQuick').hidden = !!androidSession;
      $('enhanceNote').textContent = androidSession
        ? 'Media3 原生播放，超分和补帧都关闭时直接输出。播放失败时自动切换到网页。'
        : '网页播放中，可在视频信息中重试原生播放。';
    }
    setText('homeProfileLabel', meta.label);
    setText('homeProfileDesc', meta.desc);
    var toggleText = enabled ? '改用网页播放' : '使用原生播放';
    setText('quickNativeToggle', toggleText);
    setText('enableNativeQuickBtn', toggleText);

    var dot = $('railEngineDot');
    var dotState = enabled
      ? (online === false ? 'offline' : online === null ? 'pending' : active ? 'active' : 'online')
      : 'idle';
    if (dot) dot.className = 'rail-engine-dot ' + dotState;
    var railLabels = { idle: '网页', offline: '未连接', pending: '连接中', active: '播放中', online: '就绪' };
    setText('railEngineLabel', railLabels[dotState]);
    var engineBtn = $('engineStatusBtn');
    if (engineBtn) engineBtn.title = '原生播放器：' + modeText + '（点击查看播放设置）';

    var qBadge = $('qualityBadge');
    if (qBadge) {
      if (enabled && online !== false) qBadge.textContent = nativeShortName() + ' · ' + meta.label;
      else if (androidPolicy.bypass) qBadge.textContent = '流畅优先 · 增强已暂停';
      else if (hasWebFilter()) qBadge.textContent = '网页增强 · ' + meta.label;
      else qBadge.textContent = '网页播放';
    }

    var metrics = $('homeEngineMetrics');
    if (metrics) {
      if (!enabled) {
        metrics.textContent = '已关闭 · 打开后可使用超分和补帧';
      } else if (online === false) {
        metrics.textContent = state.native.backend === 'mpv'
          ? '没有连接到 mpv · 用 npm run start:mpv 启动'
          : '没有连接到原生播放器 · 用 npm start 启动后会自动连接';
      } else if (active && state.native.lastStatus && state.native.lastStatus.last) {
        var last = state.native.lastStatus.last;
        var bits = [];
        if (last.width && last.height) bits.push(last.width + '×' + last.height);
        if (last.vfps) bits.push(Math.round(last.vfps) + ' fps');
        if (last.drop != null) bits.push('丢帧 ' + last.drop);
        if (!bits.length) bits.push('本机 GPU 渲染中');
        metrics.textContent = bits.join(' · ');
      } else if (online === null) {
        metrics.textContent = '正在连接内置 libmpv…';
      } else {
        metrics.textContent = nativeShortName() + ' 已就绪 · 播放时使用「' + meta.label + '」档位';
      }
    }
    updateEnhanceMetrics();
  }

  function setStatusPill(el, text, kind) {
    if (!el) return;
    el.textContent = text;
    el.className = 'status-pill' + (kind ? ' ' + kind : '');
  }

  /* ---------------- 指标与网页滤镜 ---------------- */
  function loadAdaptiveStream(stream) {
    state.currentStream = stream;
    renderQualityOptions(state.platform, stream.qualities, stream.selectedQuality);
    renderLineOptions(streamLines(stream));
    startWebPlayback(stream, state.platform, true);
  }

  function resetAndroidSample() {
    state.webStats.reset();
    androidPolicy.renderSample = null;
    androidPolicy.busy = 0;
  }

  function androidTiers() {
    return MobileRenderer.tiers(state.native.profile, mobileScale, mobileMotion);
  }

  function renderOverloaded(now) {
    var stats = mobileRenderer.stats;
    var prev = androidPolicy.renderSample;
    if (!prev || prev.stats !== stats) {
      androidPolicy.renderSample = { stats: stats, now: now, count: stats.scheduled, skipped: stats.skipped };
      androidPolicy.busy = 0;
      return false;
    }
    if (now - prev.now < 2900) return false;
    var total = stats.scheduled - prev.count;
    var missed = stats.skipped - prev.skipped;
    androidPolicy.busy = total >= 45 && missed / total > .08 ? androidPolicy.busy + 1 : 0;
    androidPolicy.renderSample = { stats: stats, now: now, count: stats.scheduled, skipped: stats.skipped };
    if (androidPolicy.busy) state.webStats.stable = 0;
    return androidPolicy.busy >= 2;
  }

  function adaptAndroidPlayback(direction) {
    var policy = androidPolicy;
    var stream = state.currentStream;
    if (androidSession || !stream || !policy.ready || state.native.active || policy.pending || policy.rollback) return;
    var tiers = androidTiers();
    var step = policy.step || 0;
    // 先降低渲染成本，保留用户目标。稳定后一次只恢复一级。
    if ((direction === 'down' && hasWebFilter()) || (direction === 'up' && step > 0)) {
      policy.step = direction === 'down' ? Math.min(step + 1, tiers.length - 1) : step - 1;
      policy.bypass = policy.step > 0 && tiers[policy.step].profile === 'low';
      resetAndroidSample();
      applyWebFilters();
      syncWebFilterUI();
      log((direction === 'down' ? '播放负载高，降低增强开销' : '播放稳定，恢复一级增强') +
        '（保护级别 ' + policy.step + '）');
      return;
    }
    if (!policy.auto || Date.now() < policy.retryAfter) return;
    // 仅在自动降档后尝试一次回升，避免设备持续过载时来回切换。
    if (direction === 'up' && (!policy.lowered || policy.probed)) return;
    var target = adjacentStreamQuality(stream, direction);
    if (!target) return;
    if (direction === 'up') policy.probed = true;
    var generation = player._generation;
    policy.pending = true;
    PlatformAdapter.get(state.platform).resolveStream(state.roomId, { quality: target.value }).then(function (next) {
      if (androidSession || policy !== androidPolicy || generation !== player._generation || document.hidden ||
          !state.playing || state.native.active || state.currentStream !== stream) return;
      if (String(next.selectedQuality) !== String(target.value) || !streamLines(next).length) {
        throw new Error('平台未提供目标清晰度');
      }
      policy.rollback = { stream: stream, direction: direction };
      if (direction === 'down') policy.lowered = true;
      log((direction === 'down' ? '持续丢帧，自动降至' : '播放稳定，尝试恢复至') + target.label);
      loadAdaptiveStream(next);
    }).catch(function (error) {
      if (policy !== androidPolicy) return;
      if (direction === 'down') policy.retryAfter = Date.now() + 60000;
      log('自动画质切换失败，保留原画质：' + error.message);
    }).finally(function () { policy.pending = false; });
  }

  function mobileStats() {
    var stats = mobileRenderer.stats;
    var profile = state.native.profile;
    var target = androidTiers()[androidPolicy.step || 0];
    var modes = MobileRenderer.modes(target.profile);
    var reason = androidPolicy.bypass ? '丢帧保护已暂停增强' : stats.error;
    var upscale = '未开启', interp = '未开启';
    if (modes.upscale || MobileRenderer.modes(profile).upscale) {
      upscale = reason || (!modes.upscale ? '保护降档 · 暂停' : stats.size ? '时域 ' + stats.scale.toFixed(2) + '× → ' + stats.size :
        stats.scale ? '已匹配显示尺寸 · 直出' : '等待视频帧');
    }
    if (modes.interpolate || MobileRenderer.modes(profile).interpolate) {
      interp = reason || (stats.highFps ? '高帧率源，跳过补帧' : stats.generated
        ? ({ eco: '省电', standard: '标准', fine: '精细' })[target.motion] + ' · 已插 ' + stats.generated + ' 帧' : '等待连续帧');
    }
    var fps = state.webStats.fps ? Math.round(state.webStats.fps) : 0;
    var output = stats.active && stats.fps && !reason ? stats.fps : 0;
    var size = stats.active && stats.size ? ' → ' + stats.size : '';
    var label = reason ? '视频直出 · ' + reason : stats.active
      ? (size ? '超分' : '') + (stats.generated && !stats.highFps ? (size ? ' + 补帧' : '补帧') : '') : '';
    if (androidPolicy.step && !reason) label = (label || '视频直出') + ' · 自动降档';
    return { upscale: upscale, interp: interp, size: size, label: label || '视频直出',
      fps: fps ? fps + (output ? ' → ' + output : '') + ' fps' : '—' };
  }

  function sampleWebStats() {
    if (!video) return;
    var width = video.videoWidth || 0;
    var height = video.videoHeight || 0;
    var quality = (typeof video.getVideoPlaybackQuality === 'function') ? video.getVideoPlaybackQuality() : null;
    var frames = quality ? quality.totalVideoFrames : (video.webkitDecodedFrameCount || 0);
    var dropped = quality ? quality.droppedVideoFrames : (video.webkitDroppedFrameCount || 0);
    var now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    var hasVideo = !!(state.playing && width > 0);

    if (hasVideo && !video.paused && !video.seeking && !document.hidden && frames > 0) {
      var direction = state.webStats.sample(now, frames, dropped);
      if (mobileRenderer && renderOverloaded(now)) direction = 'down';
      if (isAndroid && direction) adaptAndroidPlayback(direction);
    } else {
      state.webStats.reset();
    }
    var rate = state.webStats.dropRate;
    state.webStats.dropText = String(dropped) + (rate == null ? '' : ' · 近期 ' + (rate * 100).toFixed(1) + '%');
    setMetric('metricResolution', hasVideo ? (width + ' × ' + height) : '—');
    setMetric('metricFps', state.webStats.fps > 0 ? (Math.round(state.webStats.fps) + ' fps') : '—');
    setMetric('metricDrop', hasVideo ? state.webStats.dropText : '—');
    setMetric('metricDecode', hasVideo ? '网页 MSE' : '—');
    if (mobileRenderer && hasVideo) {
      var mobile = mobileStats();
      setMetric('metricResolution', width + ' × ' + height + mobile.size);
      setMetric('metricFps', mobile.fps);
      setMetric('metricDecode', 'WebView · ' + mobile.label);
    }
  }

  function formatBitrate(bps) {
    var n = Number(bps);
    if (!isFinite(n) || n <= 0) return '—';
    if (n >= 1000000) return (n / 1000000).toFixed(2) + ' Mbps';
    if (n >= 1000) return Math.round(n / 1000) + ' kbps';
    return Math.round(n) + ' bps';
  }

  function formatSpeedBytes(bytesPerSec) {
    var n = Number(bytesPerSec);
    if (!isFinite(n) || n <= 0) return '';
    if (n >= 1048576) return (n / 1048576).toFixed(2) + ' MB/s';
    return Math.round(n / 1024) + ' KB/s';
  }

  function currentActiveStreamUrl() {
    if (state.native.active && state.native.lastStatus && state.native.lastStatus.lineUrl) {
      return state.native.lastStatus.lineUrl;
    }
    if (lineSel && !lineSel.hidden && lineSel.value) {
      var parts = String(lineSel.value).split(':');
      var found = findLine(parts[0], parseInt(parts[1], 10));
      if (found && found.url) return found.url;
    }
    if (state.lines && state.lines.length) return state.lines[0].url || '';
    return '';
  }

  function setStatsHudVisible(visible) {
    state.statsHudOpen = !!visible;
    var hud = $('streamStatsOverlay');
    if (hud) {
      hud.hidden = !state.statsHudOpen;
      if (visible) hud.scrollTop = 0;
    }
    var btn = $('streamInfoBtn');
    if (btn) {
      btn.classList.toggle('is-active', state.statsHudOpen);
      btn.setAttribute('aria-pressed', String(state.statsHudOpen));
    }
    if (state.statsHudOpen) updateStreamStatsHud();
  }

  function hideStageContextMenu() {
    var menu = $('stageContextMenu');
    if (menu) menu.hidden = true;
  }

  function showStageContextMenu(clientX, clientY) {
    var menu = $('stageContextMenu');
    var stage = $('stage');
    if (!menu || !stage) return;
    var rect = stage.getBoundingClientRect();
    var relX = Math.max(8, clientX - rect.left);
    var relY = Math.max(8, clientY - rect.top);
    menu.hidden = false;
    var maxX = Math.max(8, rect.width - menu.offsetWidth - 8);
    var maxY = Math.max(8, rect.height - menu.offsetHeight - 8);
    menu.style.left = Math.min(relX, maxX) + 'px';
    menu.style.top = Math.min(relY, maxY) + 'px';
  }

  function summarizeNativeShaders(shaders, missing) {
    var list = Array.isArray(shaders) ? shaders : [];
    var miss = Array.isArray(missing) ? missing : [];
    if (list.length) {
      var hasHq = list.some(function (s) { return /FSRCNNX_x2_16/i.test(s); });
      var hasFast = list.some(function (s) { return /FSRCNNX_x2_8/i.test(s); });
      var animeCount = list.filter(function (s) { return /Anime4K/i.test(s); }).length;
      if (hasHq) return { label: 'FSRCNNX x2 HQ', kind: 'fsrcnnx', is2x: true };
      if (hasFast) return { label: 'FSRCNNX x2', kind: 'fsrcnnx', is2x: true };
      if (animeCount > 0) return { label: 'Anime4K (' + animeCount + ' 链)', kind: 'anime4k', is2x: true };
      return { label: list.map(function (s) { return String(s).replace(/\.glsl$/i, ''); }).join(' + '), kind: 'custom', is2x: false };
    }
    if (miss.length) {
      return { label: '缺 shader (' + miss.length + ')', kind: 'missing', is2x: false };
    }
    return { label: '', kind: 'none', is2x: false };
  }

  function nativeUpscaleState(srcW, srcH, outW, outH, shaderInfo) {
    if (!srcW || !srcH || !outW || !outH) {
      return { ratio: 1, mode: 'unknown', active: false };
    }
    var ratio = Math.min(outW / srcW, outH / srcH);
    if (shaderInfo.kind === 'fsrcnnx') {
      return { ratio: ratio, mode: ratio > 1.05 ? 'upscale' : 'supersample', active: true };
    }
    if (shaderInfo.kind === 'anime4k') {
      return { ratio: ratio, mode: ratio > 1.05 ? 'upscale' : 'supersample', active: true };
    }
    if (ratio > 1.05) return { ratio: ratio, mode: 'scale-up', active: false };
    if (ratio < 0.98) return { ratio: ratio, mode: 'downscale', active: false };
    return { ratio: ratio, mode: 'native', active: false };
  }

  function updateStreamStatsHud() {
    if (!state.statsHudOpen) return;
    var lineText = activeLineLabel(true) || '—';
    if (androidSession && androidSession.active && androidSession.data) {
      var d = androidSession.data;
      var gpu = d.gpu;
      var sr = gpu && gpu.width > d.width;
      $('renderRow').hidden = !gpu;
      setMetric('statEngine', 'Media3 · ' + androidSession.kind.toUpperCase() + (gpu ? ' · GLES 3' : ''));
      setMetric('statResolution', d.width + ' × ' + d.height + (sr ? ' → ' + gpu.width + ' × ' + gpu.height : ''));
      setMetric('statFps', androidSession.fps ? androidSession.fps + (gpu && gpu.fps ? ' → ' + gpu.fps : '') + ' fps' : '—');
      setMetric('statUpscale', sr ? '时域超分 · ' + (gpu.width / d.width).toFixed(2) + '×' :
        gpu && gpu.scale !== 'off' ? '已匹配显示尺寸' : '关闭');
      setMetric('statInterp', !gpu || gpu.motion === 'off' ? '关闭' : gpu.high ? '高帧率源 · 跳过' :
        ({ eco: '省电', standard: '标准', fine: '精细' })[gpu.motion] + ' · 已插 ' + gpu.generated + ' 帧');
      if (gpu) setMetric('statRender', '输入 ' + gpu.inputs + ' · 迟到 ' + gpu.late + ' · 跳过 ' + gpu.skipped);
      setMetric('statBitrate', '—');
      setMetric('statCodec', 'MediaCodec · ' + d.audioHz / 1000 + ' kHz');
      setMetric('statDrop', String(d.dropped));
      setMetric('statCache', (d.buffer / 1000).toFixed(1) + 's');
      setMetric('statLine', lineText);
      setMetric('statProfile', gpu ? '原生增强' : d.gpuError ? '增强不可用 · 已直出' : '原生直出');
      return;
    }
    if (state.native.enabled && state.native.active) {
      var st = state.native.lastStatus || {};
      var last = st.last || {};
      var shaderList = (st.shaders && Array.isArray(st.shaders.found)) ? st.shaders.found : [];
      var missingList = (st.shaders && Array.isArray(st.shaders.missing)) ? st.shaders.missing : [];
      var shaderInfo = summarizeNativeShaders(shaderList, missingList);

      setMetric('statEngine', (state.native.embedded ? '内置 libmpv (单窗内嵌)' : (nativeShortName() + ' (原生)')) +
        (useNativeDanmuOverlay() ? ' · GPU 弹幕' : ''));

      var srcW = last.width || 0;
      var srcH = last.height || 0;
      var outW = last.renderWidth || 0;
      var outH = last.renderHeight || 0;
      var upState = nativeUpscaleState(srcW, srcH, outW, outH, shaderInfo);
      var resText = '—';
      if (srcW && srcH) {
        if (outW && outH) {
          var fitW = Math.round(srcW * upState.ratio);
          var fitH = Math.round(srcH * upState.ratio);
          if (upState.mode === 'upscale') {
            resText = srcW + '×' + srcH + ' → ' + fitW + '×' + fitH + ' (2×超分)';
          } else if (upState.mode === 'supersample') {
            resText = srcW + '×' + srcH + ' → 2×超采样 → ' + fitW + '×' + fitH;
          } else if (upState.mode === 'downscale') {
            resText = '源 ' + srcW + '×' + srcH + ' · 视口 ' + fitW + '×' + fitH;
          } else if (upState.mode === 'scale-up') {
            resText = srcW + '×' + srcH + ' → ' + fitW + '×' + fitH;
          } else {
            resText = srcW + ' × ' + srcH + ' (1:1)';
          }
        } else {
          resText = srcW + ' × ' + srcH;
        }
      } else if (outW && outH) {
        resText = '视口 ' + outW + ' × ' + outH;
      }
      setMetric('statResolution', resText);

      var srcFps = last.cfps || last.vfps || 0;
      var outFps = last.renderFps || last.dfps || 0;
      var interpOn = !!(last.interpolationActive || (last.interpolation && last.videoSync === 'display-resample'));
      var fpsText = '—';
      if (interpOn && srcFps > 0) {
        var targetFps = outFps > 0 ? outFps : (last.dfps || 60);
        fpsText = srcFps.toFixed(1) + ' → ' + targetFps.toFixed(1) + ' fps' +
          (last.dfps ? (' (' + Math.round(last.dfps) + 'Hz)') : '');
      } else {
        var fpsParts = [];
        if (last.vfps) fpsParts.push(last.vfps.toFixed(1) + ' fps');
        else if (last.cfps) fpsParts.push(last.cfps.toFixed(1) + ' fps');
        if (last.renderFps && (!srcFps || Math.abs(last.renderFps - srcFps) >= 2)) {
          fpsParts.push('渲染 ' + last.renderFps.toFixed(1) + ' fps');
        }
        if (last.dfps) fpsParts.push(Math.round(last.dfps) + 'Hz');
        if (fpsParts.length) fpsText = fpsParts.join(' · ');
      }
      setMetric('statFps', fpsText);

      var upscaleParts = [];
      if (shaderInfo.label) {
        if (shaderInfo.kind === 'fsrcnnx' || shaderInfo.kind === 'anime4k') {
          upscaleParts.push(shaderInfo.label + (upState.mode === 'upscale' ? '（超分生效）' : '（2×超采样生效）'));
        } else {
          upscaleParts.push(shaderInfo.label);
        }
      }
      if (last.scale) upscaleParts.push(last.scale);
      setMetric('statUpscale', upscaleParts.length ? upscaleParts.join(' · ') : '直出缩放');

      var interpText = '未开启（切「平滑补帧/极致」启用）';
      if (last.interpolationActive) {
        interpText = '补帧生效 · ' + (last.tscale || 'linear') +
          (last.renderFps ? (' · ' + last.renderFps.toFixed(1) + ' fps') : '');
      } else if (last.interpolation) {
        interpText = '已开启 · ' + (last.tscale || 'linear') +
          (last.videoSync ? (' (' + last.videoSync + ')') : '');
      }
      setMetric('statInterp', interpText);

      var br = last.videoBitrate ? formatBitrate(last.videoBitrate)
        : (last.speed ? formatBitrate(last.speed * 8) : '—');
      setMetric('statBitrate', br);
      var codecBits = [];
      if (last.videoCodec) codecBits.push(String(last.videoCodec).split(' ')[0]);
      if (last.audioCodec) codecBits.push(String(last.audioCodec));
      codecBits.push(last.hwdec && last.hwdec !== 'no' ? ('硬解 ' + last.hwdec) : '软解');
      setMetric('statCodec', codecBits.join(' · '));
      var dropText = (last.drop != null ? String(last.drop) : '0') +
        (last.decoderDrop != null ? (' (解码 ' + last.decoderDrop + ')') : '');
      setMetric('statDrop', dropText);
      var cacheBits = [];
      if (last.cache != null) cacheBits.push(last.cache.toFixed(1) + 's');
      if (last.playbackSpeed && last.playbackSpeed > 1.02) {
        cacheBits.push('追帧 ' + last.playbackSpeed.toFixed(2) + '×');
      }
      var spd = formatSpeedBytes(last.speed);
      if (spd) cacheBits.push(spd);
      setMetric('statCache', cacheBits.length ? cacheBits.join(' · ') : '—');
      setMetric('statLine', lineText);
      setMetric('statProfile', profileLabel(st.profile || state.native.profile));
      return;
    }

    var width = video ? (video.videoWidth || 0) : 0;
    var height = video ? (video.videoHeight || 0) : 0;
    var hasVideo = !!(state.playing && width > 0);
    var bufSec = '';
    if (video && video.buffered && video.buffered.length) {
      try {
        var diff = video.buffered.end(video.buffered.length - 1) - (video.currentTime || 0);
        if (isFinite(diff) && diff >= 0) bufSec = diff.toFixed(1) + 's';
      } catch (e) {}
    }
    setMetric('statEngine', hasVideo ? '网页 MSE (' + (player && player._activeKind ? player._activeKind.toUpperCase() : 'HTML5') + ')' : '网页待机');
    setMetric('statResolution', hasVideo ? (width + ' × ' + height) : '—');
    setMetric('statFps', state.webStats.fps > 0 ? (state.webStats.fps.toFixed(1) + ' fps') : '—');
    if (mobileRenderer) {
      var mobile = mobileStats();
      setMetric('statResolution', hasVideo ? width + ' × ' + height + mobile.size : '—');
      setMetric('statFps', mobile.fps);
      var render = mobileRenderer.stats;
      $('renderRow').hidden = !render.active;
      setMetric('statRender', (render.hz ? '约 ' + render.hz + ' Hz' : '采样中') +
        ' · 跳过 ' + (render.scheduled ? (100 * render.skipped / render.scheduled).toFixed(1) : '0') + '%');
      setMetric('statUpscale', mobile.upscale);
      setMetric('statInterp', mobile.interp);
      setMetric('statBitrate', '—');
      setMetric('statCodec', hasVideo ? 'WebView · ' + (mobileRenderer.stats.active ? 'WebGL2' : '视频直出') : '—');
      setMetric('statDrop', hasVideo ? state.webStats.dropText : '—');
      setMetric('statCache', bufSec || '—');
      setMetric('statLine', lineText);
      setMetric('statProfile', profileLabel(state.native.profile) + (androidPolicy.bypass ? '（已暂停）' : androidPolicy.step ? '（自动降档）' : ''));
      return;
    }
    var webUpParts = [];
    if (hasWebFilter() && state.webFilters.sharp) {
      webUpParts.push(isAndroid ? '对比度增强' : (Number(state.webFilters.sharp) > 1 ? '细节增强(强)' : '锐化增强'));
    }
    if (hasWebFilter() && state.webFilters.vivid) webUpParts.push('色彩强化');
    if (hasWebFilter() && state.webFilters.warm) webUpParts.push('暖色');
    var webRenderer = (player && player._gfx) ? 'WebGL2' : 'GPU 合成器';
    setMetric('statUpscale', webUpParts.length ? (webRenderer + ' · ' + webUpParts.join(' + ')) : '未开启');
    setMetric('statInterp', player && player.smooth ? 'rVFC 逐帧同步（生效中）' : '未开启');
    setMetric('statBitrate', '—');
    setMetric('statCodec', hasVideo ? (hasWebFilter() ? (webRenderer + ' 增强') : '浏览器解码') : '—');
    setMetric('statDrop', hasVideo ? state.webStats.dropText : '—');
    setMetric('statCache', bufSec || '—');
    setMetric('statLine', lineText);
    setMetric('statProfile', hasWebFilter() ? ('网页 · ' + profileLabel(state.native.profile)) : '网页播放');
  }

  /* ---------------- 画面比例：播放器按视频比例在播放槽内居中 ---------------- */
  var ASPECT_KEY = 'livehub_aspect';
  var ASPECT_RATIOS = { '16:9': 16 / 9, '4:3': 4 / 3, '21:9': 21 / 9 };
  var stageLayout = { mode: 'auto', natural: 0, w: 0, h: 0 };

  function sourceVideoRatio() {
    var d = androidSession && androidSession.active && androidSession.data;
    if (d && d.width && d.height) return d.width / d.height;
    var last = state.native.active && state.native.lastStatus && state.native.lastStatus.last;
    if (last && last.width && last.height) return last.width / last.height;
    if (state.playing && video && video.videoWidth && video.videoHeight) return video.videoWidth / video.videoHeight;
    return 0;
  }

  function stageRatio() {
    if (ASPECT_RATIOS[stageLayout.mode]) return ASPECT_RATIOS[stageLayout.mode];
    var natural = stageLayout.natural;
    // 竖屏直播（如 9:16）到超宽（32:9）之间按源比例，其余回退 16:9
    return natural >= 0.45 && natural <= 3.6 ? natural : 16 / 9;
  }

  function layoutStage() {
    var slot = $('playerSlot'), frame = $('playerFrame'), stage = $('stage');
    if (!slot || !frame || !stage) return;
    var ratio = stageRatio();
    var fullscreen = frame.classList.contains('is-fullscreen');
    var fit = stageLayout.mode === 'fill' ? 'cover'
      : (ASPECT_RATIOS[stageLayout.mode] && !fullscreen ? 'stretch' : 'contain');
    if (stage.dataset.fit !== fit) stage.dataset.fit = fit;
    document.documentElement.style.setProperty('--stage-ar', ratio.toFixed(4));
    var w = 0, h = 0;
    // 全屏和触屏竖排布局由 CSS 决定尺寸
    if (!fullscreen && getComputedStyle(slot).display !== 'block') {
      var sw = slot.clientWidth, sh = slot.clientHeight;
      if (sw && sh) {
        if (stageLayout.mode === 'fill') {
          w = sw;
          h = sh;
        } else {
          w = Math.floor(Math.min(sw, sh * ratio));
          h = Math.floor(w / ratio);
        }
      }
    }
    if (w === stageLayout.w && h === stageLayout.h) return;
    stageLayout.w = w;
    stageLayout.h = h;
    frame.style.width = w ? w + 'px' : '';
    frame.style.height = h ? h + 'px' : '';
    refreshDanmuViewport();
    scheduleStageRectSettled();
  }

  function relayoutStage() {
    stageLayout.w = -1;
    layoutStage();
  }

  function syncStageAspect() {
    var natural = sourceVideoRatio();
    if (Math.abs(natural - stageLayout.natural) < 0.005) return;
    stageLayout.natural = natural;
    relayoutStage();
    syncAppState();
  }

  function setStageAspectMode(mode) {
    if (mode !== 'fill' && !ASPECT_RATIOS[mode]) mode = 'auto';
    stageLayout.mode = mode;
    store(ASPECT_KEY, mode);
    var sel = $('aspectSel');
    if (sel && sel.value !== mode) {
      sel.value = mode;
      syncSelectPicker(sel);
    }
    relayoutStage();
  }

  function initStageAspect() {
    var sel = $('aspectSel');
    if (sel) sel.addEventListener('change', function () { setStageAspectMode(sel.value); });
    if (video) {
      video.addEventListener('loadedmetadata', syncStageAspect);
      video.addEventListener('resize', syncStageAspect);
    }
    var slot = $('playerSlot');
    if (slot && window.ResizeObserver) new ResizeObserver(layoutStage).observe(slot);
    window.addEventListener('resize', layoutStage);
    setStageAspectMode(stored(ASPECT_KEY, 'auto'));
  }

  /* ---------------- 后台播放 / 小窗 ---------------- */
  // 两个开关默认都关闭。后台播放关闭时，窗口最小化或切到别的应用就停止播放，回来自动续播。
  // 小窗：桌面把主窗口缩成置顶小窗；Android 使用系统画中画。
  var BG_PLAY_KEY = 'livehub_bg_play', PIP_KEY = 'livehub_pip';
  var isDesktopApp = /(?:^|[?&])app=desktop(?:&|$)/.test(location.search);
  var playbackPrefs = { bg: stored(BG_PLAY_KEY, '0') === '1', pip: stored(PIP_KEY, '0') === '1' };
  var androidPipSupported = null;
  var miniMode = { active: false, kind: '', pending: false, wasFullscreen: false };
  var hiddenSuspend = { room: null, timer: 0, danmu: false };
  var lastAppState = '';

  function pipAvailable() {
    if (state.uiMode === 'tv') return false;
    if (isDesktopApp) return true;
    return !!window.LiveHubFullscreen && androidPipSupported === true;
  }

  function syncBackgroundUI() {
    var bg = $('setBgPlay'), pip = $('setPip'), pipRow = $('pipRow');
    if (bg) bg.checked = playbackPrefs.bg;
    if (pip) pip.checked = playbackPrefs.pip;
    if (pipRow) pipRow.hidden = !pipAvailable();
    var btn = $('miniBtn');
    if (btn) {
      var pipKind = isAndroid ? '画中画' : '小窗';
      btn.hidden = !(playbackPrefs.pip && pipAvailable()) || !state.playing;
      btn.setAttribute('aria-pressed', String(miniMode.active));
      btn.classList.toggle('is-mini', miniMode.active);
      var label = miniMode.active ? '恢复窗口 (P)' : (pipKind + '播放 (P)');
      btn.title = label;
      btn.setAttribute('aria-label', label);
    }
  }

  // Android：把播放状态和开关同步给 Activity（决定离开应用时进画中画、转后台音频还是停止）
  function syncAppState() {
    syncBackgroundUI();
    if (!window.LiveHubFullscreen) return;
    var title = ($('watchTitle') && $('watchTitle').textContent) || '';
    var anchor = ($('watchAnchor') && $('watchAnchor').textContent) || '';
    var payload = {
      action: 'appState', playing: !!state.playing,
      bgPlay: playbackPrefs.bg, pip: playbackPrefs.pip && state.uiMode !== 'tv',
      title: state.playing ? title : '', text: state.playing ? [platformName(state.platform), anchor].filter(Boolean).join(' · ') : '',
      ratio: Math.round(stageRatio() * 1000) / 1000
    };
    var key = JSON.stringify(payload);
    if (key === lastAppState) return;
    lastAppState = key;
    androidPost(payload);
  }

  function applyMiniClasses(active, kind) {
    var frame = $('playerFrame');
    if (!frame || miniMode.active === active) return;
    var root = document.documentElement;
    if (active) {
      miniMode.kind = kind;
      miniMode.wasFullscreen = frame.classList.contains('is-fullscreen');
    }
    miniMode.active = active;
    root.classList.toggle('player-' + miniMode.kind, active);
    // 小窗复用网页全屏的布局：只留播放器铺满窗口
    if (!miniMode.wasFullscreen) {
      frame.classList.toggle('is-fullscreen', active);
      root.classList.toggle('player-expanded', active);
    }
    if (!active) miniMode.kind = '';
    relayoutStage();
    showPlayerControls(true);
    syncBackgroundUI();
  }

  function setMiniMode(active) {
    active = !!active;
    if (window.LiveHubFullscreen) {
      if (active && state.playing) androidPost({ action: 'enterPip' });
      return;
    }
    if (!isDesktopApp || miniMode.pending || miniMode.active === active) return;
    if (active && (!state.playing || !playbackPrefs.pip || state.route !== 'watch')) return;
    var frame = $('playerFrame');
    if (active && frame && frame.classList.contains('is-fullscreen')) setPlayerFullscreen(false);
    miniMode.pending = true;
    fetch('/app/mini', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ on: active, ratio: stageRatio() })
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      applyMiniClasses(active, 'mini');
    }).catch(function (err) {
      toast('小窗切换失败：' + (err && err.message || err), 'warn');
    }).then(function () {
      miniMode.pending = false;
    });
  }

  function setBackgroundPref(on) {
    playbackPrefs.bg = !!on;
    store(BG_PLAY_KEY, on ? '1' : '0');
    if (on && window.LiveHubFullscreen) androidPost({ action: 'requestNotify' });
    syncAppState();
    syncBackgroundUI();
  }

  function setPipPref(on) {
    playbackPrefs.pip = !!on;
    store(PIP_KEY, on ? '1' : '0');
    if (!on && miniMode.active && miniMode.kind === 'mini') setMiniMode(false);
    syncAppState();
    syncBackgroundUI();
  }

  function reconnectDanmuAfterBackground() {
    var args = hiddenSuspend.danmu;
    hiddenSuspend.danmu = false;
    if (!args || !state.playing || args.platform !== state.platform || !window.DanmuManager) return;
    // 不清空弹幕列表，直接重连
    DanmuManager.start(args.platform, args.roomId);
    log('回到前台，弹幕已重新连接');
  }

  function onPageVisibility() {
    if (document.hidden) {
      // Android：后台不保持弹幕连接（省电省流量），回来再连
      if (isAndroid && state.playing && danmuArgs && !hiddenSuspend.danmu) {
        hiddenSuspend.danmu = danmuArgs;
        stopDanmu();
      }
      // 原生播放由 Activity 处理（转纯音频或停止）；网页播放在这里处理
      if (!state.playing || playbackPrefs.bg || androidSession || miniMode.active) return;
      clearTimeout(hiddenSuspend.timer);
      hiddenSuspend.timer = setTimeout(function () {
        if (!document.hidden || !state.playing || playbackPrefs.bg || androidSession || miniMode.active) return;
        hiddenSuspend.room = { platform: state.platform, roomId: state.roomId, meta: state.roomMeta };
        hiddenSuspend.danmu = false;
        stopPlayback(true);
        log('窗口已切到后台，暂停播放（未开启后台播放）');
      }, isAndroid ? 0 : 1000);
      return;
    }
    clearTimeout(hiddenSuspend.timer);
    var room = hiddenSuspend.room;
    hiddenSuspend.room = null;
    if (room && !state.playing && room.platform === state.platform && String(room.roomId) === String(state.roomId)) {
      log('回到前台，继续播放');
      playRoom(room.platform, room.roomId, false, room.meta);
      return;
    }
    reconnectDanmuAfterBackground();
  }

  function initBackgroundPlay() {
    var bg = $('setBgPlay'), pip = $('setPip');
    if (bg) bg.addEventListener('change', function () { setBackgroundPref(bg.checked); });
    if (pip) pip.addEventListener('change', function () { setPipPref(pip.checked); });
    var bgHint = $('bgPlayHint'), pipHint = $('pipHint');
    if (isAndroid) {
      if (bgHint) bgHint.textContent = '切到其他应用或锁屏后继续播放声音，通知栏可停止；弹幕会暂时断开，回来自动重连';
      if (pipHint) pipHint.textContent = '离开应用时自动进入画中画小窗，也可点播放器上的小窗按钮';
    } else if (!isDesktopApp) {
      if (bgHint) bgHint.textContent = '切到其他标签页或最小化后继续播放；关闭时切走即停止，回来自动续播';
    }
    var btn = $('miniBtn');
    if (btn) btn.addEventListener('click', function () { setMiniMode(!miniMode.active); });
    document.addEventListener('visibilitychange', onPageVisibility);
    window.addEventListener('livehub-app-caps', function (e) {
      var pipOk = !!(e.detail && e.detail.pip);
      if (pipOk === androidPipSupported) return;
      androidPipSupported = pipOk;
      syncBackgroundUI();
    });
    window.addEventListener('livehub-pip', function (e) {
      var d = e.detail || {};
      if (d.active) {
        applyMiniClasses(true, 'pip');
        return;
      }
      applyMiniClasses(false);
      if (d.closed) {
        // 画中画被关掉：停止播放，不再自动续播
        hiddenSuspend.room = null;
        hiddenSuspend.danmu = false;
        suspendedAndroid = null;
        if (state.playing) stopPlayback();
      }
    });
    window.addEventListener('livehub-bg-stop', function () {
      hiddenSuspend.room = null;
      hiddenSuspend.danmu = false;
      suspendedAndroid = null;
      if (state.playing) stopPlayback();
    });
    syncBackgroundUI();
    lastAppState = '';
    syncAppState();
  }

  function updateEnhanceMetrics() {
    syncStageAspect();
    if (androidSession && androidSession.active && androidSession.data) {
      var d = androidSession.data, gpu = d.gpu;
      var size = d.width + ' × ' + d.height;
      if (gpu && gpu.width > d.width) size += ' → ' + gpu.width + ' × ' + gpu.height;
      setMetric('metricResolution', size);
      setMetric('metricFps', androidSession.fps ? androidSession.fps + (gpu && gpu.fps ? ' → ' + gpu.fps : '') + ' fps' : '—');
      setMetric('metricDrop', String(d.dropped));
      setMetric('metricDecode', 'MediaCodec' + (gpu ? ' · GLES 3' : ' · 直出'));
    } else if (state.native.enabled) {
      var st = state.native.lastStatus || {};
      var last = (state.native.active && st.last) || null;
      var shaderInfo = summarizeNativeShaders(st.shaders && st.shaders.found, st.shaders && st.shaders.missing);
      var resLabel = '—';
      if (last && last.width && last.height) {
        var up = nativeUpscaleState(last.width, last.height, last.renderWidth, last.renderHeight, shaderInfo);
        if (up.mode === 'upscale') {
          resLabel = last.height + 'p → ' + Math.round(last.height * up.ratio) + 'p 超分';
        } else if (up.mode === 'supersample') {
          resLabel = last.height + 'p → ' + (last.height * 2) + 'p 2×';
        } else {
          resLabel = last.width + ' × ' + last.height;
        }
      }
      setMetric('metricResolution', resLabel);

      var fpsLabel = '—';
      if (last) {
        var srcFps = last.cfps || last.vfps || 0;
        var interpOn = !!(last.interpolationActive || (last.interpolation && last.videoSync === 'display-resample'));
        if (interpOn && srcFps > 0) {
          var outFps = last.renderFps || last.dfps || 60;
          fpsLabel = Math.round(srcFps) + '→' + Math.round(outFps) + ' fps';
        } else if (last.vfps) {
          fpsLabel = Math.round(last.vfps) + ' fps';
        } else if (last.cfps) {
          fpsLabel = Math.round(last.cfps) + ' fps';
        }
      }
      setMetric('metricFps', fpsLabel);
      setMetric('metricDrop', last && last.drop != null ? String(last.drop) : '—');
      var decode = '—';
      if (state.native.active) {
        decode = last && last.hwdec && last.hwdec !== 'no' ? ('硬解 ' + last.hwdec) : '软解';
      } else if (state.native.online === false) {
        decode = '离线';
      } else if (state.native.online) {
        decode = nativeShortName();
      }
      setMetric('metricDecode', decode);
    } else {
      sampleWebStats();
    }
    updateStreamStatsHud();
  }

  var WEB_PROFILE_PRESETS = {
    low: { smooth: false, sharp: false, vivid: false },
    balanced: { smooth: false, sharp: 1, vivid: false },
    quality: { smooth: false, sharp: 2, vivid: false },
    smooth: { smooth: true, sharp: false, vivid: false },
    anime: { smooth: false, sharp: 1, vivid: true },
    ultra: { smooth: true, sharp: 2, vivid: true }
  };

  function loadWebFilters() {
    var savedSharp = stored('livehub_web_sharp', '0');
    state.webFilters = {
      smooth: stored('livehub_web_smooth', '0') === '1',
      sharp: savedSharp === '2' ? 2 : (savedSharp === '1' ? 1 : false),
      warm: stored('livehub_web_warm', '0') === '1',
      vivid: stored('livehub_web_vivid', '0') === '1'
    };
  }

  function hasWebFilter() {
    var modes = isAndroid && MobileRenderer.modes(state.native.profile);
    return !androidPolicy.bypass && !!((modes && (modes.upscale || modes.interpolate)) || (!isAndroid && state.webFilters.smooth) || state.webFilters.sharp || state.webFilters.warm || state.webFilters.vivid);
  }

  function applyWebFilters() {
    if (!player) return;
    if (mobileRenderer) {
      if ((androidSession && androidSession.active) || androidPolicy.bypass || !androidPolicy.ready) mobileRenderer.stop();
      else {
        var target = androidTiers()[androidPolicy.step || 0];
        mobileRenderer.start(target.profile, target.scale, target.motion);
      }
    }
    player.setSmooth(!isAndroid && !!state.webFilters.smooth);
    if (androidPolicy.bypass) {
      player.setFilter({ sharpen: false, warm: false, vivid: false });
      if (mobileRenderer) filterCanvas.style.filter = '';
      return;
    }
    player.setFilter({
      sharpen: state.webFilters.sharp || false,
      warm: !!state.webFilters.warm,
      vivid: !!state.webFilters.vivid
    });
    if (mobileRenderer) filterCanvas.style.filter = video.style.filter;
  }

  function applyWebProfilePreset(profile) {
    androidPolicy.step = 0;
    androidPolicy.bypass = false;
    var preset = WEB_PROFILE_PRESETS[profile] || WEB_PROFILE_PRESETS.balanced;
    if (isAndroid) {
      // 旧测试包将超分、补帧映射到了色彩预设。切换档位时清除旧预设。
      state.webStats.reset();
      preset = profile === 'balanced' ? WEB_PROFILE_PRESETS.balanced : WEB_PROFILE_PRESETS.low;
      state.webFilters.warm = false;
      store('livehub_web_warm', '0');
    }
    state.webFilters.smooth = !isAndroid && !!preset.smooth;
    state.webFilters.sharp = preset.sharp || false;
    state.webFilters.vivid = !!preset.vivid;
    store('livehub_web_smooth', state.webFilters.smooth ? '1' : '0');
    store('livehub_web_sharp', state.webFilters.sharp ? String(state.webFilters.sharp) : '0');
    store('livehub_web_vivid', state.webFilters.vivid ? '1' : '0');
    applyWebFilters();
    syncWebFilterUI();
  }

  function syncWebFilterUI() {
    var map = { smooth: $('setSmooth'), sharp: $('setSharp'), warm: $('setWarm') };
    Object.keys(map).forEach(function (key) {
      if (map[key]) map[key].checked = !!state.webFilters[key];
    });
    $$('.web-filter-btn').forEach(function (btn) {
      var active = !androidPolicy.bypass && !!state.webFilters[btn.dataset.webFilter];
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    if (isAndroid) syncProfileUI();
    else syncEngineUI();
    syncEnhanceSummary();
  }

  function setWebFilter(key, value, silent) {
    if (!(key in state.webFilters)) return;
    androidPolicy.step = 0;
    androidPolicy.bypass = false;
    state.webFilters[key] = !!value;
    store('livehub_web_' + key, value ? '1' : '0');
    applyWebFilters();
    syncWebFilterUI();
    if (!silent) {
      var names = { smooth: '逐帧回调', sharp: '锐化滤镜', warm: '暖色滤镜' };
      log((names[key] || key) + '：' + (value ? '开' : '关'));
    }
  }

  /* ---------------- 播放 ---------------- */
  var androidSession = null, androidSerial = 0, suspendedAndroid = null;
  var levelsChanged = false;

  // 仅记录最近成功的线路标号和域名，不缓存含短期签名的流地址。
  function biliLineHost(line) {
    try { return new URL(new URL(line.url).searchParams.get('url')).host; }
    catch (e) { return ''; }
  }

  function recentBiliLines() {
    try {
      var entries = JSON.parse(stored('livehub_bili_lines', '[]'));
      return entries.filter(function (entry) { return entry && Date.now() - entry.time < 1800000; }).slice(0, 12);
    } catch (e) { return []; }
  }

  function preferBiliLine(lines, room) {
    if (lines.length < 2) return;
    var recent = recentBiliLines().find(function (entry) { return entry.room === room; });
    if (!recent || recent.kind !== lines[0].kind) return;
    var index = lines.findIndex(function (line) {
      return recent.host && line.kind === recent.kind && biliLineHost(line) === recent.host;
    });
    if (index < 0) index = lines.findIndex(function (line) {
      return line.kind === recent.kind && line.index === recent.index;
    });
    if (index > 0) lines.unshift(lines.splice(index, 1)[0]);
  }

  function androidRect() {
    var r = $('stage').getBoundingClientRect();
    return {
      x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width),
      height: Math.round(r.height), viewport: window.innerWidth,
      visible: state.route === 'watch' && r.width > 0 && r.height > 0
    };
  }

  function androidPost(payload) {
    try {
      window.LiveHubFullscreen.postMessage(JSON.stringify(payload));
      return true;
    } catch (e) { return false; }
  }

  function saveAndroidLevels() {
    androidPost({ action: 'saveLevels', saved: {
      profile: state.native.profile, scale: mobileScale, motion: mobileMotion
    } });
  }

  function mediaCommand(action, rect) {
    if (!androidSession) return false;
    var levels = {};
    if (action === 'levels') {
      var modes = MobileRenderer.modes(state.native.profile);
      levels.scale = modes.upscale ? mobileScale : 'off';
      levels.motion = modes.interpolate ? mobileMotion : 'off';
      levels.anime = state.native.profile === 'anime';
    }
    return androidPost({
      levels: levels, rect: rect,
      action: action, id: androidSession.id, kind: androidSession.kind,
      fastFailover: state.platform === 'bilibili' && !!androidSession.alternate,
      url: action === 'play' ? (androidSession.raceUrl || androidSession.url) : undefined,
      volume: video.muted ? 0 : video.volume
    });
  }

  function stopAndroidSession(resume) {
    var old = androidSession;
    if (!old) return;
    clearTimeout(old.timer);
    mediaCommand('stop');
    androidSession = null;
    lastStageRect = '';
    document.documentElement.classList.remove('media3-playing');
    syncStageHole(null);
    $('androidEngine').textContent = '切换到原生播放';
    syncEngineUI();
    if (resume && (old.active || old.first) && state.playing && old.stream === state.currentStream) {
      setStageState('loading');
      log('网页接管当前线路 · ' + old.kind.toUpperCase());
      if (!player.playLine(old.kind, old.index)) player.loadStream(old.webStream);
    }
  }

  // 自动起播只准备网页候选线路，不启动第二个解码器。手动重试时保留网页画面直到原生就绪。
  function startAndroidLine(kind, index, first, alternate, race) {
    if (!window.LiveHubFullscreen || !state.playing || !state.currentStream) return false;
    var url = (kind === 'hls' ? player._hlsCandidates : player._flvCandidates)[index];
    if (!url || !url.startsWith(location.origin + '/stream?')) return false;
    stopAndroidSession(false);
    if (first) {
      androidPolicy.ready = false;
      mobileRenderer.stop();
      setStageState('loading');
    }
    var session = androidSession = { id: ++androidSerial, kind: kind, index: index, url: url,
      stream: state.currentStream, webStream: player.currentStream, first: first, alternate: alternate };
    if (race && race.length > 1) {
      var request = new URL(url);
      session.race = race;
      race.slice(1).forEach(function (candidate, i) {
        request.searchParams.set('bili_alt' + (i + 1), new URL(candidate.url).searchParams.get('url'));
      });
      session.raceUrl = request.href;
    }
    if (lineSel) {
      lineSel.value = kind + ':' + index;
      syncSelectPicker(lineSel);
    }
    $('androidEngine').textContent = '正在启动原生播放 · 改用网页';
    lastStageRect = '';
    session.timer = setTimeout(function () {
      if (session !== androidSession) return;
      stopAndroidSession(true);
      toast('原生播放超时，已切换网页播放', 'warn');
    }, 11000);
    if (!mediaCommand('play', androidRect())) stopAndroidSession(true);
    return true;
  }

  function initAndroidEngine() {
    var btn = $('androidEngine');
    btn.hidden = false;
    window.addEventListener('livehub-levels', function (e) {
      if (levelsChanged) return;
      var pref = e.detail;
      if (!Object.prototype.hasOwnProperty.call(PROFILE_META, pref.profile)) {
        saveAndroidLevels();
        return;
      }
      state.native.profile = pref.profile;
      if (['auto', '1.25', '1.5', '2'].includes(pref.scale)) mobileScale = pref.scale;
      if (['eco', 'standard', 'fine'].includes(pref.motion)) mobileMotion = pref.motion;
      store('livehub_native_profile', state.native.profile);
      store('livehub_android_scale', mobileScale);
      store('livehub_android_motion', mobileMotion);
      syncProfileUI();
      if (androidSession && androidSession.active) mediaCommand('levels');
    });
    androidPost({ action: 'readLevels' });
    btn.addEventListener('click', function () {
      if (androidSession) { stopAndroidSession(true); return; }
      if (!androidPolicy.ready || !startAndroidLine(player._activeKind, player._activeIndex, false)) {
        toast('当前线路暂不支持原生播放', 'warn');
      }
    });
    window.addEventListener('livehub-media', function (e) {
      var s = androidSession, data = e.detail;
      if (!s || s.id !== data.id) return;
      if (data.gpuError && !s.gpuError) toast('GPU 增强不可用，已恢复原生直出', 'warn');
      s.gpuError = !!data.gpuError;
      if (s.race && s.race[data.winner]) {
        var chosen = s.race[data.winner];
        s.alternate = s.race.find(function (line) { return line.index !== chosen.index; });
        s.index = chosen.index;
        s.url = chosen.url;
        if (lineSel) { lineSel.value = s.kind + ':' + s.index; syncSelectPicker(lineSel); }
        log('B站自动测速 · ' + s.race.length + ' 条线路中选用线路 ' + (s.index + 1));
        s.race = null;
      }
      if (data.status === 'fallback') {
        // 自动起播无数据或缺少音轨时只换一次线路，避免反复切换或干扰手动选线。
        if (!s.active && s.alternate && (!data.buffer || data.audioHz === 0) && s.stream === state.currentStream &&
            startAndroidLine(s.alternate.kind, s.alternate.index, true)) {
          log('原生首选线路音视频不完整，尝试备用线路');
          return;
        }
        stopAndroidSession(true);
        toast('原生线路不可用，已切换网页播放', 'warn');
        return;
      }
      if (data.status === 'ready' && !s.active) {
        clearTimeout(s.timer);
        s.active = true;
        if (state.platform === 'bilibili') {
          var recent = recentBiliLines().filter(function (entry) { return entry.room !== state.roomId; });
          recent.unshift({ room: state.roomId, kind: s.kind, index: s.index, host: biliLineHost(s), time: Date.now() });
          store('livehub_bili_lines', JSON.stringify(recent.slice(0, 12)));
        }
        androidPolicy.ready = false;
        androidPolicy.rollback = null;
        mobileRenderer.stop();
        if (!s.first) {
          player.destroy();
          player.currentStream = s.webStream;
        }
        mediaCommand('volume');
        document.documentElement.classList.add('media3-playing');
        syncStageHole(androidRect());
        mediaCommand('levels');
        setStageState('playing');
        scheduleStageRectSettled();
        syncEngineUI();
        btn.textContent = '切换到网页播放';
        log('Android 原生播放 · Media3 ' + s.kind.toUpperCase() + ' · 取流 ' + state.resolveMs +
          'ms · 首帧 ' + Math.round(performance.now() - state.playStarted) + 'ms');
      }
      if (!s.active) return;
      var now = performance.now();
      if (s.data && now - s.at > 500) s.fps = Math.round((data.shown - s.data.shown) * 1000 / (now - s.at));
      s.at = now;
      s.data = data;
      updateEnhanceMetrics();
    });
    video.addEventListener('volumechange', function () { mediaCommand('volume'); });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden && androidSession && !playbackPrefs.bg) {
        suspendedAndroid = androidSession;
        stopAndroidSession(false);
      } else if (!document.hidden && suspendedAndroid) {
        var old = suspendedAndroid;
        suspendedAndroid = null;
        if (!androidSession && old.stream === state.currentStream && state.playing) {
          if (!old.first && !old.active) return;
          startAndroidLine(old.kind, old.index, true);
        }
      }
    });
  }

  function startWebPlayback(stream, platform, webOnly) {
    stopAndroidSession(false);
    stopNativePolling();
    state.native.active = false;
    var webStream = (window.PlatformAdapter && PlatformAdapter.webPlayableStream)
      ? PlatformAdapter.webPlayableStream(platform, stream)
      : stream;
    if (webStream && webStream.webProxied) log('使用本地媒体代理转发');
    if (video) {
      var vol = Number($('volume') ? $('volume').value : 80);
      video.volume = Math.max(0, Math.min(1, vol / 100));
      video.muted = state.muted || vol === 0;
    }
    setStageUnmuteVisible(false);
    state.playing = true;
    var nativeStarted = false;
    if (window.LiveHubFullscreen && !webOnly) {
      player.prepareStream(webStream);
      var candidates = streamLines(webStream);
      if (platform === 'bilibili') preferBiliLine(candidates, state.roomId);
      var line = candidates[0];
      var race = platform === 'bilibili' && line && line.kind === 'flv'
        ? candidates.filter(function (c) { return c.kind === 'flv'; }).slice(0, 3) : null;
      if (line) nativeStarted = startAndroidLine(line.kind, line.index, true, candidates[1], race);
    }
    if (!nativeStarted) player.loadStream(webStream);
    syncLineUI();
    applyWebFilters();
    setStageState('loading');
    var textEl = stageCenter && stageCenter.querySelector('.placeholder-text');
    var hintEl = stageCenter && stageCenter.querySelector('.placeholder-hint');
    if (textEl) textEl.textContent = '正在连接直播流…';
    if (hintEl) hintEl.textContent = '正在缓冲首帧画面，若线路异常将自动切换';
    var currentLine = activeLineLabel();
    if (currentLine) log('当前线路：' + currentLine);
    syncMuteUI();
    syncEngineUI();
    syncChrome();
    return Promise.resolve();
  }

  function playNative(stream, platform, roomId, preferredUrl) {
    var urls = (stream && stream.urls) || {};
    var candidates = [];
    function addCandidate(value) {
      if (!value) return;
      if (Array.isArray(value)) { value.forEach(addCandidate); return; }
      if (typeof value !== 'string') return;
      var clean = value.trim();
      if (clean && candidates.indexOf(clean) < 0) candidates.push(clean);
    }
    if (stream && stream.prefer === 'hls') {
      addCandidate(urls.hls);
      addCandidate(urls.hlsCandidates);
      addCandidate(urls.flv);
      addCandidate(urls.flvCandidates);
    } else {
      addCandidate(urls.flv);
      addCandidate(urls.flvCandidates);
      addCandidate(urls.hls);
      addCandidate(urls.hlsCandidates);
    }
    if (preferredUrl && candidates.indexOf(preferredUrl) >= 0) {
      candidates = candidates.filter(function (item) { return item !== preferredUrl; });
      candidates.unshift(preferredUrl);
    }
    var url = candidates[0] || '';
    if (!url) return Promise.reject(new Error('无可用流地址'));

    var userAgent = PlatformAdapter.playbackUserAgent ? PlatformAdapter.playbackUserAgent(platform) : '';
    var referer = PlatformAdapter.playbackReferer ? PlatformAdapter.playbackReferer(platform, roomId) : '';
    var cookie = platform === 'bilibili' ? nativeCookie() : '';
    var body = {
      url: url,
      urls: candidates,
      title: stream.title || (state.roomMeta && state.roomMeta.title) || ('直播间 ' + roomId),
      platform: platform,
      roomId: roomId,
      profile: state.native.profile,
      volume: Number($('volume').value),
      autoDowngrade: state.native.autoDowngrade,
      userAgent: userAgent,
      referer: referer,
      cookie: cookie
    };

    return nativeRequest('/play', { method: 'POST', body: JSON.stringify(body), timeoutMs: 15000 }).then(function (status) {
      state.native.active = true;
      state.native.online = true;
      state.native.startedAt = Date.now();
      state.native.pollErrors = 0;
      state.native.stoppedPolls = 0;
      state.native.downgradeNotified = '';
      state.native.lastStatus = status;
      state.playing = true;
      try { video.pause(); } catch (e) {}
      if (player) player.destroy();
      if (useNativeDanmuOverlay()) {
        if (danmuEngine && typeof danmuEngine.clear === 'function') danmuEngine.clear();
        danmuScreenQueue.length = 0;
        syncNativeDanmuConfig();
      }
      syncLineUI();
      setNativeBadge(nativeStateLabel('在线'), 'online');
      updateNativeStats(status);
      startNativePolling();
      syncNativeSettingsUI();
      setStageState('playing');
      syncEngineUI();
      syncChrome();
      log('已交给' + (state.native.backend === 'mpv' ? '本机 mpv' : '内置 libmpv') + '播放：' +
        profileLabel(status.profile || state.native.profile) +
        (candidates.length > 1 ? '（' + candidates.length + ' 条线路）' : ''));
      return status;
    });
  }

  function startPlayback(stream, platform, roomId) {
    if (!state.native.enabled) return startWebPlayback(stream, platform);
    return playNative(stream, platform, roomId).catch(function (e) {
      state.native.active = false;
      state.native.online = false;
      state.native.lastStatus = null;
      setNativeBadge(nativeStateLabel('离线'), 'offline');
      setNativeStatsText('本机播放失败：' + (e.message || ''));
      log('原生播放入口失败，回退网页播放：' + (e.message || e));
      toast((state.native.backend === 'mpv' ? 'mpv' : '内置 libmpv') + '不可用，已回退网页播放', 'warn');
      syncEngineUI();
      return startWebPlayback(stream, platform);
    });
  }

  function handleNativeEnded(status, reason) {
    if (!state.native.active) return;
    state.native.active = false;
    state.native.stoppedPolls = 0;
    stopNativePolling();
    stopDanmu();
    state.playing = false;
    state.currentStream = null;
    clearLineOptions();
    if (status && status.lastError) state.lastError = status.lastError;
    resetDanmuUI('等待连接', '选择房间后显示');
    setStageState('idle');
    syncEngineUI();
    syncChrome();
    var endedLabel = state.native.backend === 'mpv' ? 'mpv 已结束播放' : '原生播放器已结束播放';
    log(reason || (endedLabel + (status && status.lastError ? '：' + status.lastError : '')));
  }

  function pollNativeStatus() {
    if (!state.native.active || state.native.pollBusy) return;
    state.native.pollBusy = true;
    nativeRequest('/status').then(function (status) {
      if (!state.native.active) return;
      state.native.lastStatus = status;
      state.native.online = true;
      state.native.pollErrors = 0;
      setNativeBadge(nativeStateLabel('在线'), 'online');
      updateNativeStats(status);

      if (status.running) {
        state.native.stoppedPolls = 0;
      } else if (!state.native.switching) {
        var inStartupGrace = state.native.startedAt && (Date.now() - state.native.startedAt < 10000) && !status.lastError;
        if (!inStartupGrace) {
          state.native.stoppedPolls = (state.native.stoppedPolls || 0) + 1;
          if (state.native.stoppedPolls >= 4 || (status.lastError && state.native.stoppedPolls >= 2)) {
            handleNativeEnded(status);
            return;
          }
        }
      }

      if (status.autoDowngradedTo && state.native.downgradeNotified !== status.autoDowngradedTo) {
        state.native.downgradeNotified = status.autoDowngradedTo;
        state.native.profile = status.profile || status.autoDowngradedTo;
        syncProfileUI();
        toast('检测到掉帧，已自动降档到 ' + profileLabel(state.native.profile), 'warn');
        log('自动降档：' + state.native.profile + '（' + (status.autoDowngradeReason || '掉帧') + '）');
      }
    }).catch(function (e) {
      state.native.pollErrors = (state.native.pollErrors || 0) + 1;
      setNativeBadge(nativeStateLabel('离线'), 'offline');
      if (state.native.pollErrors >= 3) {
        state.native.online = false;
        handleNativeEnded(null, '本机播放器连接中断：' + (e.message || ''));
      }
    }).finally(function () {
      state.native.pollBusy = false;
    });
  }

  function startNativePolling() {
    stopNativePolling();
    state.native.stoppedPolls = 0;
    state.native.pollTimer = setInterval(pollNativeStatus, 1000);
    pollNativeStatus();
  }

  function stopNativePolling() {
    if (state.native.pollTimer) {
      clearInterval(state.native.pollTimer);
      state.native.pollTimer = null;
    }
    state.native.pollBusy = false;
  }

  function stopPlayback(silent) {
    suspendedAndroid = null;
    if (!silent && miniMode.active && miniMode.kind === 'mini') setMiniMode(false);
    stopAndroidSession(false);
    if (!silent) setPlayerFullscreen(false);
    state.playRequestId++;
    if (huyaReplayTimer) {
      clearTimeout(huyaReplayTimer);
      huyaReplayTimer = null;
    }
    var wasNative = state.native.active;
    stopDanmu();
    stopNativePolling();
    state.playing = false;
    state.currentStream = null;
    if (isAndroid) {
      if (mobileRenderer) mobileRenderer.stop();
      androidPolicy = { auto: androidPolicy.auto };
      state.webStats.reset();
      syncWebFilterUI();
    }
    clearLineOptions();
    state.native.active = false;
    state.native.switching = false;
    state.native.stoppedPolls = 0;
    state.native.lastStatus = null;
    if (wasNative) {
      nativeRequest('/stop', { method: 'POST' }).catch(function () {});
    } else {
      try { video.pause(); } catch (e) {}
      if (player) player.destroy();
    }
    resetPlayButton();
    resetDanmuUI('等待连接', '选择房间后显示');
    setStageState('idle');
    syncEngineUI();
    syncChrome();
    if (!silent) log('已停止播放');
  }

  function setNativeProfile(profile, persist) {
    if (!PROFILE_META[profile]) profile = 'balanced';
    var changed = state.native.profile !== profile;
    state.native.profile = profile;
    state.native.downgradeNotified = '';
    if (persist !== false) store('livehub_native_profile', profile);
    syncProfileUI();
    if (!state.native.active) {
      log('画质档位：' + profileLabel(profile));
      return;
    }
    if (!changed) {
      toast('当前已是「' + profileLabel(profile) + '」', 'info');
      return;
    }
    state.native.switching = true;
    nativeRequest('/profile', {
      method: 'POST',
      body: JSON.stringify({ profile: profile })
    }).then(function (status) {
      state.native.lastStatus = status;
      state.native.stoppedPolls = 0;
      updateNativeStats(status);
      log('画质档位切换：' + profileLabel(profile) +
        (state.native.backend === 'libmpv-native' ? '（实时切换，不重启播放）' : '（mpv 会短暂重启）'));
      toast('画质档位：' + profileLabel(profile), 'success');
    }).catch(function (e) {
      toast('切换档位失败：' + (e.message || e), 'error');
    }).finally(function () {
      state.native.switching = false;
      syncEngineUI();
    });
  }

  function setNativeEnabled(enabled, opts) {
    opts = opts || {};
    enabled = !!enabled;
    if (state.native.enabled === enabled) {
      if (enabled) checkNativeBridge(opts.showToast);
      syncNativeSettingsUI();
      syncEngineUI();
      return;
    }
    state.native.enabled = enabled;
    store('livehub_native_mode', enabled ? '1' : '0');

    if (!enabled) {
      if (state.native.healthRetryTimer) {
        clearTimeout(state.native.healthRetryTimer);
        state.native.healthRetryTimer = null;
      }
      var wasNative = state.native.active;
      state.native.active = false;
      state.native.switching = false;
      state.native.lastStatus = null;
      clearNativeDanmu();
      stopNativePolling();
      if (wasNative) nativeRequest('/stop', { method: 'POST' }).catch(function () {});
      setNativeBadge(nativeStateLabel('未启用'), 'offline');
      setNativeStatsText('');
      syncNativeSettingsUI();
      syncEngineUI();
      syncChrome();
      if (opts.showToast) toast('已切回网页播放', 'info');
      if (wasNative && state.playing && state.roomId && state.platform) {
        log('已切换回网页播放，正在重新获取最新流地址…');
        playRoom(state.platform, state.roomId, false, state.roomMeta);
      } else {
        setStageState(state.playing ? 'playing' : 'idle');
      }
      return;
    }

    syncNativeSettingsUI();
    syncEngineUI();
    setStageState(state.playing ? 'playing' : 'idle');
    checkNativeBridge(opts.showToast).then(function (ok) {
      if (!ok || !state.native.enabled) return;
      if (!state.playing || !state.currentStream) return;
      var stream = state.currentStream;
      var platform = state.platform;
      var roomId = state.roomId;
      log('正在切换到' + (state.native.backend === 'mpv' ? '本机 mpv' : '内置 libmpv') + '…');
      playNative(stream, platform, roomId).catch(function (e) {
        if (!state.native.enabled) return;
        state.native.active = false;
        state.native.online = false;
        setNativeBadge(nativeStateLabel('离线'), 'offline');
        log('切换原生播放失败，继续网页播放：' + (e.message || e));
        toast((state.native.backend === 'mpv' ? 'mpv' : '内置 libmpv') + '不可用，继续网页播放', 'warn');
        syncEngineUI();
        startWebPlayback(stream, platform);
      });
    });
  }

  function toggleNativeMode() {
    setNativeEnabled(!state.native.enabled, { showToast: true });
  }

  function selectProfile(profile) {
    if (!PROFILE_META[profile]) return;
    var useWebPreset = !state.native.enabled || state.native.online === false;
    if (useWebPreset) {
      state.native.profile = profile;
      store('livehub_native_profile', profile);
      if (window.LiveHubFullscreen) {
        levelsChanged = true;
        saveAndroidLevels();
      }
      applyWebProfilePreset(profile);
      syncProfileUI();
      if (androidSession && androidSession.active) mediaCommand('levels');
      log((androidSession ? '原生' : '网页') + '画质档位：' + profileLabel(profile));
      if (!isAndroid) toast('网页画质增强：' + profileLabel(profile), 'success');
      return;
    }
    setNativeProfile(profile);
    if (!state.playing) {
      toast('画质档位：' + profileLabel(profile), 'success');
    }
  }

  function nativeCookie() {
    var cookie = stored('livehub_bili_cookie', '');
    return cookie ? 'SESSDATA=' + cookie : '';
  }

  function playRoom(platform, roomId, isReplay, meta) {
    platform = platform || state.platform || state.browsePlatform;
    roomId = (window.PlatformAdapter && PlatformAdapter.normalizeRoomId)
      ? PlatformAdapter.normalizeRoomId(platform, roomId)
      : String(roomId == null ? '' : roomId).trim();
    if (!roomId) {
      toast('请输入有效的房间号', 'warn');
      return;
    }
    if (!isReplay) huyaReplayCount = 0;

    var known = meta || findKnownRoom(platform, roomId) || {};
    stopPlayback(true);
    if (isAndroid && (qnSel.dataset.platform !== platform || !qnSel.value)) androidPolicy.auto = true;
    var requestId = ++state.playRequestId;
    state.playStarted = performance.now();

    state.platform = platform;
    state.roomId = roomId;
    state.browsePlatform = platform;
    store('livehub_browse_platform', platform);
    syncPlatformUI();
    if (roomInput) roomInput.value = roomId;
    updateSearchClear();

    updateWatchHeader({
      platform: platform,
      roomId: roomId,
      title: known.title || ('直播间 ' + roomId),
      anchor: known.anchor || '',
      area: known.area || '',
      avatar: normalizeCover(known.avatar),
      online: known.online != null ? known.online : '',
      cover: known.cover || ''
    });
    navigate('watch');
    resetDanmuUI('等待连接', '正在解析直播间…');
    log('开始解析：' + platformName(platform) + ' / ' + roomId);
    setStageState('loading');
    if (playBtn) { playBtn.disabled = true; playBtn.classList.add('is-busy'); playBtn.setAttribute('aria-label', '解析中…'); }

    if (state.listPlatform !== platform) {
      loadRoomList({ platform: platform, query: '' });
    }

    var adapter = window.PlatformAdapter && PlatformAdapter.get ? PlatformAdapter.get(platform) : null;
    if (!adapter) {
      state.lastError = '不支持的平台：' + platform;
      setStageState('error');
      resetPlayButton();
      return;
    }

    var opts = {};
    if (qnSel && qnSel.dataset.platform === platform && qnSel.value) opts.quality = qnSel.value;

    adapter.resolveStream(roomId, opts).then(function (stream) {
      if (requestId !== state.playRequestId) return;
      state.currentStream = stream;
      state.resolveMs = Math.round(performance.now() - state.playStarted);
      var merged = {
        platform: platform,
        roomId: roomId,
        title: stream.title || known.title || ('直播间 ' + roomId),
        anchor: stream.anchor || known.anchor || '',
        area: stream.area || known.area || '',
        avatar: normalizeCover(stream.avatar) || normalizeCover(known.avatar),
        online: (stream.online != null && stream.online !== '') ? stream.online
          : ((known.online != null && known.online !== '') ? known.online : ''),
        cover: normalizeCover(known.cover) || normalizeCover(stream.cover)
      };
      updateWatchHeader(merged);
      rememberRecentRoom(merged);
      syncSavedFavoriteMeta(merged);
      renderRecent();
      if ((!merged.avatar || merged.online === '' || !merged.anchor) &&
          typeof adapter.fetchRoomMeta === 'function') {
        adapter.fetchRoomMeta(roomId).then(function (extra) {
          if (requestId !== state.playRequestId || !extra) return;
          var enriched = Object.assign({}, merged, {
            title: extra.title || merged.title,
            anchor: extra.anchor || merged.anchor,
            area: extra.area || merged.area,
            avatar: normalizeCover(extra.avatar) || merged.avatar,
            online: (extra.online != null && extra.online !== '') ? extra.online : merged.online,
            cover: merged.cover || normalizeCover(extra.cover)
          });
          updateWatchHeader(enriched);
          rememberRecentRoom(enriched);
          syncSavedFavoriteMeta(enriched);
        }).catch(function () {});
      }
      log('解析成功：' + merged.title + '（主播：' + (merged.anchor || '未知') + '）');

      renderQualityOptions(platform, stream.qualities || [], stream.selectedQuality);
      var lines = streamLines(stream);
      renderLineOptions(lines);
      var flvCount = lines.filter(function (line) { return line.kind === 'flv'; }).length;
      var hlsCount = lines.filter(function (line) { return line.kind === 'hls'; }).length;
      if (flvCount || hlsCount) {
        log('可用线路：FLV ' + flvCount + ' 条 / HLS ' + hlsCount + ' 条，失败时自动切换');
      }
      if (stream.qualities && stream.qualities.length > 1) {
        log('可用画质：' + stream.qualities.length + ' 档（当前 ' + (stream.selectedQuality || '自动') + '）');
      }

      var urls = (stream && stream.urls) || {};
      var hasStream = !!(urls.flv || urls.hls ||
        (urls.flvCandidates && urls.flvCandidates.length) ||
        (urls.hlsCandidates && urls.hlsCandidates.length));
      if (!hasStream) throw new Error('未获取到可播放的流地址');

      return startPlayback(stream, platform, roomId).then(function () {
        if (requestId !== state.playRequestId) return;
        startDanmu(platform, platform === 'douyin' && !window.LiveHubFullscreen && stream.danmuRoomId || roomId);
        log('播放器已启动，等待弹幕连接…');
        highlightRoomInList();
        syncEngineUI();
        syncChrome();
      });
    }).catch(function (e) {
      if (requestId !== state.playRequestId) return;
      state.lastError = (e && e.message) || '解析失败';
      recordDiagnosticError('resolve', platformName(platform) + '/' + roomId + ': ' + state.lastError);
      log('解析失败：' + state.lastError);
      toast('解析失败：' + state.lastError, 'error');
      state.playing = false;
      stopDanmu();
      resetDanmuUI('等待连接', '等待重新选择直播间');
      setStageState('error');
      syncEngineUI();
      syncChrome();
    }).finally(function () {
      if (requestId !== state.playRequestId) return;
      resetPlayButton();
    });
  }

  function highlightRoomInList() {
    if (!roomList) return;
    $$('.live-card', roomList).forEach(function (el) {
      var active = el.dataset.platform === state.platform &&
        el.dataset.roomId === String(state.roomId);
      el.classList.toggle('is-active', active);
    });
  }

  /* ---------------- 列表 / 搜索 ---------------- */
  function showEmptyState(container, titleText, descText, actionLabel, actionFn) {
    if (!container) return;
    container.innerHTML = '';
    var wrap = createEl('div', 'empty-state');
    wrap.appendChild(createEl('span', 'empty-icon', '◌'));
    wrap.appendChild(createEl('p', '', titleText));
    if (descText) wrap.appendChild(createEl('p', 'hint', descText));
    if (actionLabel && actionFn) {
      var btn = createEl('button', 'primary small', actionLabel);
      btn.type = 'button';
      btn.addEventListener('click', actionFn);
      wrap.appendChild(btn);
    }
    container.appendChild(wrap);
  }

  /* 界面强调色跟随平台：播放页取正在播放的平台，其余页面取当前浏览的平台 */
  function syncAccentPlatform() {
    var root = document.documentElement;
    var next = (state.route === 'watch' && state.platform && state.roomId) ? state.platform : state.browsePlatform;
    if (!PLATFORM_NAMES[next]) return;
    if (root.getAttribute('data-platform') === next) return;
    root.setAttribute('data-platform', next);
    var header = document.querySelector('.app-header');
    if (header) {
      header.classList.remove('is-tuning');
      void header.offsetWidth;
      header.classList.add('is-tuning');
    }
  }

  function syncPlatformUI() {
    syncAccentPlatform();
    if (!platformTabs) return;
    $$('.platform-tab', platformTabs).forEach(function (btn) {
      var active = btn.dataset.platform === state.browsePlatform;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }

  function setBrowsePlatform(platform, opts) {
    if (!PLATFORM_NAMES[platform]) return;
    opts = opts || {};
    var changed = state.browsePlatform !== platform;
    state.browsePlatform = platform;
    store('livehub_browse_platform', platform);
    syncPlatformUI();
    if (!state.playing) renderQualityOptions(platform, []);
    if (opts.clearSearch) {
      if (roomInput) roomInput.value = '';
      updateSearchClear();
      updateFavoriteButtons();
      state.lastListQuery = '';
    }
    if (opts.loadList !== false) {
      var query = opts.query != null ? opts.query : (opts.clearSearch ? '' : (state.lastListQuery || ''));
      loadRoomList({ platform: platform, query: query });
    }
    if (changed && !opts.silent) log('切换平台：' + platformName(platform));
  }

  function renderRoomList(platform, rooms, meta) {
    if (!roomList) return;
    meta = meta || {};
    var label = platformName(platform);
    setText('homeSectionTitle', meta.query ? '搜索结果' : '热门直播');
    var metaBits = [];
    if (meta.query) metaBits.push(label + ' · 「' + meta.query + '」');
    metaBits.push(rooms.length ? (rooms.length + ' 个直播间') : '没有结果');
    if (meta.notice) metaBits.push(meta.notice);
    setText('roomListMeta', metaBits.join(' · '));

    if (!rooms.length) {
      showEmptyState(
        roomList,
        meta.query ? '没有找到相关直播间' : '暂无直播数据',
        meta.notice || (meta.query ? '换个关键词，或直接粘贴直播间链接试试。' : '点击重新加载，或切换其他平台看看。'),
        meta.query ? '清空搜索' : '重新加载',
        meta.query ? clearSearch : function () { loadRoomList({ platform: platform, query: '' }); }
      );
      return;
    }

    roomList.innerHTML = '';
    var frag = document.createDocumentFragment();
    var added = 0;
    var featured = !meta.query && state.featuredRoom === rooms[0] && rooms.length > 4 ? rooms[0] : null;
    rooms.forEach(function (room) {
      if (!room || room === featured) return;
      var rp = room.platform || platform;
      var rid = roomIdOf(room);
      if (!rid || !/^[A-Za-z0-9_-]+$/.test(rid)) return;
      var normalized = {
        platform: rp,
        roomId: rid,
        title: room.title || room.uname || ('直播间 ' + rid),
        anchor: room.anchor || room.uname || '',
        area: room.area || room.cateName || '',
        online: room.online,
        avatar: room.avatar || '',
        cover: room.cover || ''
      };
      // 搜索结果里也有没开播的主播：明确标出“未开播”
      frag.appendChild(makeLiveCard(normalized, { platform: rp, liveStatus: room.live === false ? false : undefined }));
      added++;
    });

    if (!added) {
      showEmptyState(
        roomList,
        '暂无可展示的直播间',
        meta.notice || '返回其他平台，或直接粘贴直播间链接。',
        '重新加载',
        function () { loadRoomList({ platform: platform, query: meta.query || '' }); }
      );
      return;
    }
    roomList.appendChild(frag);
    highlightRoomInList();
  }

  function renderRoomListError(platform, query, message) {
    if (!roomList) return;
    setText('homeSectionTitle', query ? '搜索结果' : '热门直播');
    setText('roomListMeta', (query ? platformName(platform) + ' · 「' + query + '」 · ' : '') + '加载失败');
    showEmptyState(
      roomList,
      '列表加载失败',
      message || '请点击重新加载',
      '重新加载',
      function () { loadRoomList({ platform: platform, query: query || '' }); }
    );
  }

  function loadRoomList(opts) {
    opts = opts || {};
    var platform = opts.platform || state.browsePlatform;
    var query = String(opts.query != null ? opts.query : '').trim();
    var requestId = ++state.listRequestId;
    state.listLoading = true;
    state.lastListQuery = query;
    state.listPlatform = platform;
    state.roomList = [];
    setText('homeSectionTitle', query ? '搜索结果' : '热门直播');
    setText('roomListMeta', (query ? platformName(platform) + ' · 「' + query + '」 · ' : '') + '加载中…');
    if (roomList) {
      roomList.innerHTML = '';
      var loading = createEl('div', 'empty-state loading');
      loading.appendChild(createEl('span', 'empty-icon', '◌'));
      loading.appendChild(createEl('p', '', '正在加载' + (query ? '搜索结果' : '直播列表') + '…'));
      roomList.appendChild(loading);
    }

    var adapter = window.PlatformAdapter && PlatformAdapter.get ? PlatformAdapter.get(platform) : null;
    if (!adapter) {
      state.listLoading = false;
      renderRoomListError(platform, query, '不支持的平台：' + platform);
      return Promise.resolve();
    }

    var task;
    if (query) {
      if (typeof adapter.searchRooms !== 'function') {
        state.listLoading = false;
        renderRoomListError(platform, query, '当前平台暂不支持搜索，请粘贴直播间链接或输入房间号');
        return Promise.resolve();
      }
      task = adapter.searchRooms(query, { page: 1 });
    } else if (typeof adapter.getRoomList === 'function') {
      task = adapter.getRoomList({ page: 1 });
    } else {
      task = Promise.resolve({ rooms: [], notice: '当前平台暂不支持列表，请粘贴直播间链接或输入房间号' });
    }

    return Promise.resolve(task).then(function (result) {
      if (requestId !== state.listRequestId) return;
      state.listLoading = false;
      var rooms = Array.isArray(result) ? result : ((result && result.rooms) || []);
      var notice = (result && result.notice) || '';
      if (platform === 'douyin' && !query) {
        var recent = loadRecentRooms().filter(function (room) { return room.platform === 'douyin'; });
        if (!rooms.length && recent.length) {
          rooms = recent;
          notice = '显示最近观看；也可粘贴直播间链接或输入房间号';
        }
      }
      state.roomList = rooms;
      if (!query) state.featuredRoom = rooms[0] || null;
      renderRoomList(platform, rooms, { query: query, notice: notice });
      renderSpotlight();
      highlightRoomInList();
    }).catch(function (e) {
      if (requestId !== state.listRequestId) return;
      state.listLoading = false;
      var message = (e && e.message) || String(e || '加载失败');
      if (platform === 'douyin' && query) {
        var recentMatch = loadRecentRooms().filter(function (room) {
          if (room.platform !== 'douyin') return false;
          var text = (room.title || '') + ' ' + (room.anchor || '') + ' ' + String(room.roomId);
          return text.indexOf(query) >= 0;
        });
        if (recentMatch.length) {
          state.roomList = recentMatch;
          renderRoomList(platform, recentMatch, { query: query, notice: '搜索接口受限，显示本地最近观看' });
          return;
        }
      }
      state.roomList = [];
      renderRoomListError(platform, query, message);
    });
  }

  function updateSearchClear() {
    var btn = $('clearSearchBtn');
    if (!btn) return;
    btn.hidden = !(roomInput && roomInput.value.trim());
  }

  function clearSearch() {
    if (roomInput) roomInput.value = '';
    updateSearchClear();
    updateFavoriteButtons();
    state.lastListQuery = '';
    loadRoomList({ platform: state.browsePlatform, query: '' });
    navigate('home');
    if (roomInput) {
      try { roomInput.focus(); } catch (e) {}
    }
  }

  function submitRoomInput() {
    if (isAndroid && roomInput) roomInput.blur();
    var raw = roomInput ? roomInput.value.trim() : '';
    var parsed = PlatformAdapter.parseRoomInput(state.browsePlatform, raw);
    if (parsed.kind === 'empty') {
      toast('请输入主播 / 游戏 / 房间号，或粘贴直播间链接', 'warn');
      if (roomInput) roomInput.focus();
      return;
    }
    if (parsed.kind === 'link') {
      toast('未能从链接识别房间号，请使用直播间完整链接或直接输入房间号', 'warn');
      return;
    }
    if (parsed.kind === 'room') {
      playRoom(parsed.platform, parsed.roomId);
      return;
    }
    var platform = parsed.platform || state.browsePlatform;
    if (platform !== state.browsePlatform) {
      state.browsePlatform = platform;
      store('livehub_browse_platform', platform);
      syncPlatformUI();
      if (!state.playing) renderQualityOptions(platform, []);
      log('切换平台：' + platformName(platform));
    }
    loadRoomList({ platform: platform, query: parsed.query });
    navigate('home');
  }

  /* ---------------- 设置抽屉 ---------------- */
  function setSettingsTab(tab) {
    var drawer = $('settingsDrawer');
    if (!drawer || !tab) return;
    if (tab === 'playback') refreshShaderStatus();
    if (tab === 'about') refreshUpdateStatus();
    if (tab === 'devices') {
      refreshSyncState();
      renderHardwareInfo();
    } else if (syncState.pairTimer) {
      stopPairing(false);
    }
    drawer.setAttribute('data-active-tab', tab);
    $$('.drawer-tab', drawer).forEach(function (btn) {
      var active = btn.dataset.settingsTab === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      btn.tabIndex = active ? 0 : -1;
    });
    var stack = document.querySelector('.view-stack');
    if (stack && state.route === 'settings') stack.scrollTop = 0;
  }

  function openSettings(tab) {
    if (typeof tab === 'string') setSettingsTab(tab);
    if (state.route !== 'settings') navigate('settings');
    refreshDiagnosticsPreview();
  }

  // 设置是独立页面：返回进入设置前的页面
  function closeSettings() {
    if (state.route !== 'settings') return;
    navigate(state.routeBeforeSettings || 'home');
  }

  /* ---------------- B站官方扫码登录（Passport QR） ---------------- */
  function proxyApiBase() {
    var configured = stored('livehub_proxy', '').trim();
    if (configured) return configured.replace(/\/+$/, '');
    if (window.location && /^https?:/i.test(window.location.protocol)) {
      return window.location.origin.replace(/\/+$/, '');
    }
    return 'http://127.0.0.1:8095';
  }

  function setBiliQrStatus(text, kind) {
    var el = $('biliQrStatus');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'bili-qr-status' + (kind ? (' ' + kind) : '');
  }

  function renderBiliAccountUI(info) {
    var avatar = $('biliAccountAvatar');
    var name = $('biliAccountName');
    var meta = $('biliAccountMeta');
    var logoutBtn = $('biliLogoutBtn');
    var qrBtn = $('biliQrBtn');
    var hasCookie = !!stored('livehub_bili_cookie', '').trim();

    if (info && info.isLogin) {
      if (name) name.textContent = info.uname || ('UID ' + (info.mid || ''));
      if (meta) {
        meta.textContent = (info.vipStatus ? '大会员 · ' : '已登录 · ') + 'B站高画质原画已解锁';
      }
      if (avatar) {
        avatar.textContent = String(info.uname || 'B').trim().charAt(0).toUpperCase() || 'B';
        var face = normalizeCover(info.face);
        if (face) {
          var img = document.createElement('img');
          img.alt = '';
          img.referrerPolicy = 'no-referrer';
          img.addEventListener('error', function () { if (img.parentNode) img.parentNode.removeChild(img); });
          img.src = face;
          avatar.appendChild(img);
        }
      }
      if (logoutBtn) logoutBtn.hidden = false;
      if (qrBtn) qrBtn.textContent = '重新扫码登录';
    } else if (hasCookie) {
      if (name) name.textContent = '已配置 SESSDATA';
      if (meta) meta.textContent = '已保存本地登录态，如画质未解锁可重新扫码';
      if (avatar) avatar.textContent = 'B';
      if (logoutBtn) logoutBtn.hidden = false;
      if (qrBtn) qrBtn.textContent = '重新扫码登录';
    } else {
      if (name) name.textContent = '未登录 B站账号';
      if (meta) meta.textContent = '使用 B站 App 扫码登录，自动解锁原画 / 蓝光高画质';
      if (avatar) avatar.textContent = 'B';
      if (logoutBtn) logoutBtn.hidden = true;
      if (qrBtn) qrBtn.textContent = '扫码登录 B站';
    }
  }

  function refreshBiliAccountStatus() {
    var sessdata = stored('livehub_bili_cookie', '').trim();
    if (!sessdata) {
      renderBiliAccountUI(null);
      return Promise.resolve(null);
    }
    renderBiliAccountUI(null);
    return fetch(proxyApiBase() + '/bili-qr/nav', {
      headers: { 'X-LiveHub-Cookie': 'SESSDATA=' + sessdata },
      cache: 'no-store'
    }).then(function (r) {
      return r.json();
    }).then(function (data) {
      if (data && data.ok && data.isLogin) {
        renderBiliAccountUI(data);
        return data;
      }
      if (data && data.ok && data.isLogin === false) {
        renderBiliAccountUI({ isLogin: false });
        var meta = $('biliAccountMeta');
        if (meta) meta.textContent = '当前登录态已失效，请重新扫码登录';
      }
      return data;
    }).catch(function () {
      return null;
    });
  }

  function stopBiliQrLogin() {
    biliQrSessionId++;
    if (biliQrPollTimer) {
      clearTimeout(biliQrPollTimer);
      biliQrPollTimer = null;
    }
    var box = $('biliQrBox');
    if (box) box.hidden = true;
  }

  function startBiliQrLogin() {
    stopBiliQrLogin();
    var sessionId = ++biliQrSessionId;
    var box = $('biliQrBox');
    var canvas = $('biliQrCanvas');
    if (box) box.hidden = false;
    setBiliQrStatus('正在向 B站申请登录二维码…');

    fetch(proxyApiBase() + '/bili-qr/generate', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        if (sessionId !== biliQrSessionId) return;
        if (!res || !res.ok || !res.url || !res.qrcodeKey) {
          throw new Error((res && res.error) || '生成二维码失败');
        }
        if (window.LiveHubQR && typeof window.LiveHubQR.renderToCanvas === 'function' && canvas) {
          window.LiveHubQR.renderToCanvas(canvas, res.url, { size: 184, quiet: 3 });
        }
        setBiliQrStatus('请打开 B站 App 扫一扫上方二维码');
        pollBiliQr(res.qrcodeKey, sessionId);
      })
      .catch(function (err) {
        if (sessionId !== biliQrSessionId) return;
        setBiliQrStatus('生成失败：' + ((err && err.message) || '请确认通过 npm start 启动代理'), 'is-err');
      });
  }

  function pollBiliQr(qrcodeKey, sessionId) {
    if (sessionId !== biliQrSessionId) return;
    fetch(proxyApiBase() + '/bili-qr/poll?qrcode_key=' + encodeURIComponent(qrcodeKey), { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        if (sessionId !== biliQrSessionId) return;
        if (!res || !res.ok) throw new Error((res && res.error) || '轮询状态失败');
        if (res.code === 86101) {
          setBiliQrStatus('等待扫码 · 请用 B站 App 扫描二维码');
          biliQrPollTimer = setTimeout(function () { pollBiliQr(qrcodeKey, sessionId); }, 2000);
        } else if (res.code === 86090) {
          setBiliQrStatus('已扫码，请在手机 B站 App 上点击确认登录', 'is-warn');
          biliQrPollTimer = setTimeout(function () { pollBiliQr(qrcodeKey, sessionId); }, 1500);
        } else if (res.code === 86038) {
          setBiliQrStatus('二维码已过期，请点击「刷新二维码」', 'is-err');
        } else if (res.code === 0 && res.sessdata) {
          store('livehub_bili_cookie', res.sessdata);
          if (window.App) window.App.settings.biliCookie = res.sessdata;
          var cookieInput = $('setBiliCookie');
          if (cookieInput) cookieInput.value = res.sessdata;
          setBiliQrStatus('登录成功！已保存登录态', 'is-ok');
          toast('B站扫码登录成功，已解锁高画质', 'success');
          log('B站扫码登录成功');
          refreshBiliAccountStatus();
          setTimeout(function () {
            if (sessionId === biliQrSessionId) stopBiliQrLogin();
          }, 1200);
          if (state.playing && state.platform === 'bilibili' && state.roomId) {
            playRoom('bilibili', state.roomId, false, state.roomMeta);
          }
        } else {
          setBiliQrStatus(res.message || ('状态码：' + res.code), 'is-warn');
          biliQrPollTimer = setTimeout(function () { pollBiliQr(qrcodeKey, sessionId); }, 2200);
        }
      })
      .catch(function (err) {
        if (sessionId !== biliQrSessionId) return;
        setBiliQrStatus('轮询异常：' + ((err && err.message) || '网络错误'), 'is-err');
      });
  }

  function logoutBiliAccount() {
    stopBiliQrLogin();
    store('livehub_bili_cookie', '');
    if (window.App) window.App.settings.biliCookie = '';
    var cookieInput = $('setBiliCookie');
    if (cookieInput) cookieInput.value = '';
    renderBiliAccountUI(null);
    toast('已退出 B站账号登录', 'info');
    log('已清除 B站登录态');
  }

  /* ---------------- 诊断报告 / 崩溃日志 / 上报 Issue ---------------- */
  function buildDiagnosticMarkdown(nativeDiag) {
    var crashes = loadCrashLogs();
    var st = state.native.lastStatus || {};
    var last = st.last || {};
    var lines = [
      '## LiveHub 诊断与崩溃报告',
      '',
      '### 1. 运行环境',
      '- 时间: `' + new Date().toISOString() + '`',
      '- 界面模式: `' + (state.uiMode || 'desktop') + '` (偏好: `' + (state.uiModePref || 'auto') + '`, 主题: `' + (document.documentElement.getAttribute('data-theme') || 'dark') + '`)',
      '- 运行形态: `' + (state.native.embedded ? embedShellName(true) : '浏览器 Web 模式') + '`',
      '- 视口 / 屏幕: `' + window.innerWidth + 'x' + window.innerHeight + '` / `' + (screen ? (screen.width + 'x' + screen.height) : '-') + '` (DPR `' + (window.devicePixelRatio || 1) + '`)',
      '- User-Agent: `' + redactSensitive(navigator.userAgent || '-') + '`',
      '',
      '### 2. 播放与画质配置',
      '- 原生引擎: `' + (state.native.enabled ? '开启' : '关闭') + '` · 后端 `' + state.native.backend + '` · 在线 `' + String(state.native.online) + '` · GPU弹幕 `' + String(state.native.nativeDanmu) + '`',
      '- 画质档位: `' + state.native.profile + '` (' + profileLabel(state.native.profile) + ') · 自动降档 `' + String(state.native.autoDowngrade) + '`',
      '- 网页滤镜: `smooth=' + String(state.webFilters.smooth) + ', sharp=' + String(state.webFilters.sharp) + ', warm=' + String(state.webFilters.warm) + ', vivid=' + String(state.webFilters.vivid) + '`',
      '- 当前房间: `' + (state.platform || '-') + ' / ' + (state.roomId || '-') + '` · 线路 `' + (activeLineLabel(true) || '-') + '`',
      '- B站登录态: `' + (stored('livehub_bili_cookie', '').trim() ? '已配置（已脱敏）' : '未登录') + '`'
    ];

    if (last && (last.width || last.vfps || last.hwdec)) {
      lines.push(
        '- 实时流指标: `源 ' + (last.width || 0) + 'x' + (last.height || 0) +
        ' -> 视口 ' + (last.renderWidth || 0) + 'x' + (last.renderHeight || 0) +
        ', cfps=' + (last.cfps || '-') + ', vfps=' + (last.vfps || '-') +
        ', renderFps=' + (last.renderFps || '-') + ', dfps=' + (last.dfps || '-') +
        ', drop=' + (last.drop != null ? last.drop : '-') +
        ', cache=' + (last.cache != null ? (last.cache.toFixed(1) + 's') : '-') +
        ', hwdec=' + (last.hwdec || '-') + '`'
      );
    }

    if (nativeDiag && nativeDiag.ok) {
      lines.push(
        '',
        '### 3. 原生核心信息',
        '- 系统 / 架构 / Node: `' + (nativeDiag.platform || '-') + '/' + (nativeDiag.arch || '-') + '` · `' + (nativeDiag.nodeVersion || '-') + '`',
        '- Shaders: `' + ((nativeDiag.shaders && nativeDiag.shaders.found && nativeDiag.shaders.found.join(', ')) || '无') + '` (缺失: `' + ((nativeDiag.shaders && nativeDiag.shaders.missing && nativeDiag.shaders.missing.join(', ')) || '无') + '`)'
      );
      if (nativeDiag.lastError) lines.push('- 最近原生错误: `' + redactSensitive(nativeDiag.lastError) + '`');
      if (nativeDiag.crashEvents && nativeDiag.crashEvents.length) {
        lines.push('', '#### 原生崩溃退出记录', '```text');
        nativeDiag.crashEvents.forEach(function (ev) {
          lines.push((ev.at || '') + ' ' + redactSensitive(ev.message || ('code=' + ev.code + ' signal=' + ev.signal)));
        });
        lines.push('```');
      }
      if (nativeDiag.stderrTail && nativeDiag.stderrTail.length) {
        lines.push('', '#### 原生宿主日志尾部', '```text');
        nativeDiag.stderrTail.slice(-20).forEach(function (entry) { lines.push(redactSensitive(entry)); });
        lines.push('```');
      }
    }

    lines.push('', '### 4. 错误与崩溃日志 (' + crashes.length + ')');
    if (crashes.length) {
      lines.push('```text');
      crashes.slice(-15).forEach(function (item) {
        lines.push('[' + (item.at || '') + '] [' + (item.source || 'err') + '] ' + redactSensitive(item.message));
      });
      lines.push('```');
    } else {
      lines.push('（无异常崩溃记录）');
    }

    lines.push('', '### 5. 最近运行日志');
    if (eventLogHistory.length) {
      lines.push('```text');
      eventLogHistory.slice(-20).forEach(function (l) { lines.push(l); });
      lines.push('```');
    } else {
      lines.push('（无运行日志）');
    }
    return lines.join('\n');
  }

  function fetchFullDiagnosticReport() {
    var nativePromise = state.native.online
      ? nativeRequest('/diagnostics', { timeoutMs: 2000 }).catch(function () { return null; })
      : Promise.resolve(null);
    return nativePromise.then(function (nativeDiag) {
      return buildDiagnosticMarkdown(nativeDiag);
    });
  }

  function refreshDiagnosticsPreview() {
    var crashes = loadCrashLogs();
    var pill = $('diagCount');
    if (pill) {
      pill.textContent = crashes.length ? (crashes.length + ' 条异常') : '运行正常';
      pill.className = 'status-pill ' + (crashes.length ? 'warn' : 'ok');
    }
    var preview = $('diagPreview');
    if (!preview) return;
    var summary = [
      '环境: ' + (state.native.embedded ? embedShellName(false) : '浏览器') + ' · ' + (state.uiMode || 'desktop') + ' · ' + window.innerWidth + '×' + window.innerHeight,
      '引擎: ' + (state.native.enabled ? (state.native.backend + ' (' + (state.native.online ? '在线' : '离线') + ')') : '网页模式') + ' · 档位 ' + profileLabel(state.native.profile),
      '异常记录: ' + crashes.length + ' 条'
    ];
    if (crashes.length) {
      var latest = crashes[crashes.length - 1];
      summary.push('最近异常: [' + latest.source + '] ' + latest.message);
    } else if (eventLogHistory.length) {
      summary.push('最近日志: ' + eventLogHistory[eventLogHistory.length - 1]);
    }
    preview.textContent = summary.join('\n');
  }

  function copyTextToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text).catch(function () {
        return copyTextFallback(text);
      });
    }
    return Promise.resolve(copyTextFallback(text));
  }

  function copyTextFallback(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try { document.execCommand('copy'); } catch (e) {}
    if (ta.parentNode) ta.parentNode.removeChild(ta);
  }

  function downloadDiagnosticFile(markdown) {
    try {
      var blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'livehub-diagnostics-' + new Date().toISOString().slice(0, 10) + '.md';
      document.body.appendChild(a);
      a.click();
      if (a.parentNode) a.parentNode.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    } catch (e) {}
  }

  function currentRoomFavoriteTarget() {
    if (!state.roomId) return null;
    return { platform: state.platform, roomId: state.roomId, meta: state.roomMeta || {} };
  }

  function currentFavoriteTarget() {
    var raw = roomInput ? roomInput.value.trim() : '';
    if (raw) {
      var parsed = PlatformAdapter.parseRoomInput(state.browsePlatform, raw);
      if (parsed.kind === 'room') {
        var meta = findKnownRoom(parsed.platform, parsed.roomId) || {};
        if (!meta.title && state.roomId && state.platform === parsed.platform &&
            String(state.roomId) === String(parsed.roomId)) {
          meta = state.roomMeta || meta;
        }
        return { platform: parsed.platform, roomId: parsed.roomId, meta: meta };
      }
    }
    return currentRoomFavoriteTarget();
  }

  /* ---------------- 初始化与事件 ---------------- */
  function refreshMobileViewport() {
    if (!mobileRenderer) return;
    var stage = $('stage');
    $('playerFrame').style.setProperty('--menu-height', Math.max(60, stage.clientHeight - 70) + 'px');
    mobileRenderer.resize(stage.clientWidth, stage.clientHeight, window.devicePixelRatio || 1);
  }

  function initPlayer() {
    if (isAndroid) {
      mobileRenderer = new MobileRenderer(video, filterCanvas);
      refreshMobileViewport();
    }
    player = new LivePlayer(video, filterCanvas, {
      disableWebGLFilter: isAndroid || !!state.native.embedded,
      fastFlvFailover: isAndroid,
      onStatus: function (s) {
        if (s === 'playing' && !state.native.active) {
          refreshMobileViewport();
          androidPolicy.ready = true;
          androidPolicy.rollback = null;
          if (mobileRenderer) applyWebFilters();
          setStageState('playing');
          syncMuteUI();
        }
      },
      onMutedAutoplay: function () {
        if (state.native.active) return;
        setStageUnmuteVisible(true);
        syncMuteUI();
        log('浏览器拦截了有声自动播放，已自动静音起播，点击画面可恢复声音');
      },
      onLine: function (info) {
        stopAndroidSession(false);
        state.webStats.reset();
        androidPolicy.ready = false;
        if (mobileRenderer) mobileRenderer.stop();
        if (!lineSel) return;
        lineSel.value = info.kind + ':' + info.index;
        syncSelectPicker(lineSel);
        if (info.auto) {
          var opt = lineSel.options[lineSel.selectedIndex];
          log('线路失败，自动切换：' + (opt ? opt.textContent : (info.kind + ' ' + (info.index + 1))));
        }
      },
      onError: function (e) {
        if (mobileRenderer) mobileRenderer.stop();
        androidPolicy.ready = false;
        if (androidPolicy.rollback) {
          var previous = androidPolicy.rollback;
          androidPolicy.rollback = null;
          if (previous.direction === 'down') androidPolicy.retryAfter = Date.now() + 60000;
          log('新清晰度无法起播，恢复上一个可用流');
          loadAdaptiveStream(previous.stream);
          return;
        }
        var message = (e && e.message) || '播放错误';
        recordDiagnosticError('player', message);
        log('播放错误：' + message);
        state.lastError = message;
        setStageState('error');
        if (state.playing && state.platform === 'huya' && !state.native.active &&
            !huyaReplayTimer && huyaReplayCount < 2) {
          huyaReplayCount++;
          huyaReplayTimer = setTimeout(function () {
            huyaReplayTimer = null;
            if (!state.playing || state.native.active || !state.roomId) return;
            log('虎牙线路均失败，重新取流并签名（第 ' + huyaReplayCount + ' 次）');
            var huya = PlatformAdapter.get('huya');
            if (huya && typeof huya.resetIdentity === 'function') huya.resetIdentity();
            playRoom(state.platform, state.roomId, true, state.roomMeta);
          }, 1500);
        }
      }
    });
  }

  function initDanmu() {
    danmuEngine = new DanmuEngine(danmakuLayer, {
      mobile: isAndroid, maxOnScreen: 18, fontSize: 24, showUser: false, dropWhenBusy: true
    });
    danmuEngine.start();
  }

  function initDanmuPrefs() {
    $('dmArea').value = stored('livehub_dm_area', 'half') === 'full' ? 'full' : 'half';
    danmuEngine.area = $('dmArea').value === 'full' ? 1 : 0.5;
    applyDanmuVisibility(stored('livehub_dm_visible', '1') === '1');
    $('dmFilter').value = stored('livehub_dm_filter', '');
    updateDanmuFilter();
    var dmSpeedSel = $('dmSpeed');
    var speed = parseFloat(stored('livehub_dm_speed', '1'));
    if (!isFinite(speed) || speed <= 0) speed = 1;
    if (dmSpeedSel) dmSpeedSel.value = String(speed);
    DanmuManager.setSpeed(speed);

    var size = parseInt(stored('livehub_dm_size', '24'), 10);
    if (!isFinite(size)) size = 24;
    var max = parseInt(stored('livehub_dm_max', '18'), 10);
    if (!isFinite(max)) max = 18;
    var sizeInput = $('setDanmuSize');
    var sizeOut = $('danmuSizeOut');
    var maxInput = $('setDanmuMax');
    var maxOut = $('danmuMaxOut');
    if (sizeInput) { sizeInput.value = String(size); syncRangeTrack(sizeInput); }
    if (sizeOut) sizeOut.textContent = size + 'px';
    if (maxInput) { maxInput.value = String(max); syncRangeTrack(maxInput); }
    if (maxOut) maxOut.textContent = max + ' 条';
    var opacity = parseInt(stored('livehub_dm_opacity', '92'), 10);
    if (!isFinite(opacity)) opacity = 92;
    opacity = Math.max(25, Math.min(100, opacity));
    var opacityInput = $('setDanmuOpacity');
    var opacityOut = $('danmuOpacityOut');
    if (opacityInput) { opacityInput.value = String(opacity); syncRangeTrack(opacityInput); }
    if (opacityOut) opacityOut.textContent = opacity + '%';
    if (danmakuLayer) danmakuLayer.style.setProperty('--danmu-opacity', String(opacity / 100));

    DanmuManager.setFontSize(size);
    DanmuManager.setMaxOnScreen(max);
  }

  function syncDanmuModeUI() {
    var visible = !!(danmuOn && danmuOn.checked);
    var area = ($('dmArea') && $('dmArea').value === 'full') ? 'full' : 'half';
    var mode = !visible ? 'off' : area;
    var tip = mode === 'half' ? '半屏弹幕' : mode === 'full' ? '全屏弹幕' : '画面弹幕已关闭';
    var nextHint = mode === 'half'
      ? '半屏弹幕（点击切换全屏）'
      : mode === 'full'
        ? '全屏弹幕（点击关闭弹幕）'
        : '画面弹幕已关闭（点击开启半屏）';
    var ctrlGroup = $('danmuCtrlGroup');
    if (ctrlGroup) {
      ctrlGroup.classList.toggle('is-on', visible);
      ctrlGroup.dataset.dmMode = mode;
    }
    var modeBtn = $('danmuModeBtn');
    if (modeBtn) {
      modeBtn.dataset.dmMode = mode;
      modeBtn.dataset.dmTip = tip;
      modeBtn.title = nextHint;
      modeBtn.setAttribute('aria-label', nextHint);
    }
  }

  function setDanmuArea(area) {
    var next = area === 'full' ? 'full' : 'half';
    var areaEl = $('dmArea');
    if (areaEl) areaEl.value = next;
    if (danmuEngine) {
      danmuEngine.area = next === 'full' ? 1 : 0.5;
      danmuEngine.clear();
    }
    refreshDanmuViewport();
    store('livehub_dm_area', next);
    syncDanmuModeUI();
    syncNativeDanmuConfig();
  }

  function cycleDanmuMode() {
    var visible = !!(danmuOn && danmuOn.checked);
    var area = ($('dmArea') && $('dmArea').value === 'full') ? 'full' : 'half';
    if (!visible) {
      setDanmuArea('half');
      applyDanmuVisibility(true);
      store('livehub_dm_visible', '1');
    } else if (area === 'half') {
      setDanmuArea('full');
    } else {
      applyDanmuVisibility(false);
      store('livehub_dm_visible', '0');
    }
  }

  function applyDanmuVisibility(visible) {
    danmuOn.checked = visible;
    $('setDanmuOn').checked = visible;
    var dmSettingsEl = $('danmuSettings');
    if (dmSettingsEl && !visible) dmSettingsEl.open = false;
    syncDanmuModeUI();
    if (visible) DanmuManager.resume();
    else {
      danmuQueue.length = 0;
      danmuScreenQueue.length = 0;
      clearNativeDanmu();
      DanmuManager.pause();
      clearSuperMarquee();
    }
    syncNativeDanmuConfig();
  }

  function updateDanmuFilter() {
    danmuKeywords = $('dmFilter').value.toLowerCase().split(/[,，、;；\n]/).map(function (word) {
      return word.trim();
    }).filter(Boolean);
    refreshSuperCards();
    $$('[data-message]', danmuFeed).forEach(function (node) {
      node.hidden = isDanmuBlocked(node.dataset.message);
    });
    danmuScreenQueue.length = 0;
    if (danmuEngine) danmuEngine.clear();
    clearNativeDanmu();
  }

  /* ---------------- 弹幕侧栏：分组标签 / 礼物过滤 / 收起 ---------------- */
  function setChatTab(tab) {
    if (tab !== 'sc') tab = 'chat';
    state.chatTab = tab;
    $$('.chat-tab').forEach(function (btn) {
      var active = btn.dataset.chatTab === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    $$('[data-chat-pane]').forEach(function (pane) {
      pane.hidden = pane.dataset.chatPane !== tab;
    });
    if (tab === 'sc' && !state.chatCollapsed) scUnread = 0;
    if (tab === 'chat' && danmuAutoFollow && danmuFeed) danmuFeed.scrollTop = danmuFeed.scrollHeight;
    syncSuperBadges();
  }

  function setChatShowGifts(show) {
    state.chatShowGifts = !!show;
    store('livehub_chat_gifts', show ? '1' : '0');
    if (danmuFeed) danmuFeed.classList.toggle('hide-gifts', !show);
    var btn = $('chatGiftBtn');
    if (btn) {
      var label = show ? '隐藏礼物消息' : '显示礼物消息';
      btn.setAttribute('aria-pressed', show ? 'true' : 'false');
      btn.setAttribute('aria-label', label);
      btn.title = label;
    }
    if (danmuAutoFollow && danmuFeed) danmuFeed.scrollTop = danmuFeed.scrollHeight;
  }

  function setChatCollapsed(collapsed) {
    state.chatCollapsed = !!collapsed;
    store('livehub_chat_collapsed', collapsed ? '1' : '0');
    var layout = document.querySelector('.watch-layout');
    if (layout) layout.classList.toggle('chat-collapsed', state.chatCollapsed);
    var card = $('danmuCard');
    if (card) card.hidden = state.chatCollapsed;
    var expand = $('chatExpandBtn');
    if (expand) expand.hidden = !state.chatCollapsed;
    if (!state.chatCollapsed) setChatTab(state.chatTab);
    refreshDanmuViewport();
    scheduleStageRectSettled();
  }

  function initChatPanel() {
    $$('.chat-tab').forEach(function (btn) {
      btn.addEventListener('click', function () { setChatTab(btn.dataset.chatTab); });
    });
    var giftBtn = $('chatGiftBtn');
    if (giftBtn) giftBtn.addEventListener('click', function () { setChatShowGifts(!state.chatShowGifts); });
    var collapseBtn = $('chatCollapseBtn');
    if (collapseBtn) collapseBtn.addEventListener('click', function () { setChatCollapsed(true); });
    var expandBtn = $('chatExpandBtn');
    if (expandBtn) expandBtn.addEventListener('click', function () { setChatCollapsed(false); });
    setChatShowGifts(stored('livehub_chat_gifts', '1') !== '0');
    setChatTab('chat');
    setChatCollapsed(stored('livehub_chat_collapsed', '0') === '1');
  }

  function initVolume() {
    var volume = $('volume');
    var saved = parseFloat(stored('livehub_volume', '80'));
    if (!isFinite(saved)) saved = 80;
    saved = Math.max(0, Math.min(100, saved));
    if (volume) volume.value = String(saved);
    if (player) player.setVolume(saved / 100);
    if (video) video.volume = saved / 100;
    syncMuteUI();
  }

  function checkLocalProxy() {
    var loc = window.location;
    if (loc.hostname !== 'localhost' && loc.hostname !== '127.0.0.1') return;
    var base = '';
    try { base = (localStorage.getItem('livehub_proxy') || '').trim(); } catch (e) {}
    base = (base || loc.origin).replace(/\/+$/, '');
    fetch(base + '/health', { cache: 'no-store' }).then(function (r) {
      return r.json();
    }).then(function (info) {
      if (info && info.name === 'livehub-proxy') {
        log('本地代理在线（' + (info.version || '?') + '）');
      } else {
        log('警告：8095 端口不是 LiveHub 代理，网页播放会失败');
        toast('请通过 npm start 启动新版 LiveHub', 'warn');
      }
    }).catch(function () {
      log('警告：未检测到本地代理，请通过 npm start 启动');
      toast('本地代理未启动，虎牙/网页播放会失败', 'warn');
    });
  }

  function bindEvents() {
    function resetPlaybackSample() { resetAndroidSample(); }
    document.addEventListener('visibilitychange', resetPlaybackSample);
    document.addEventListener('visibilitychange', refreshSuperCards);
    video.addEventListener('pause', resetPlaybackSample);
    video.addEventListener('seeking', resetPlaybackSample);
    $$('[data-route]').forEach(function (node) {
      node.addEventListener('click', function (e) {
        var route = node.dataset.route;
        if (!route || ROUTES.indexOf(route) < 0) return;
        if (node.tagName === 'A') e.preventDefault();
        if (route === 'watch' && !state.roomId && !state.playing) return;
        navigate(route);
      });
    });

    var settingsBtn2 = $('settingsBtn2');
    if (settingsBtn2) settingsBtn2.addEventListener('click', openSettings);
    var drawerTabs = $('drawerTabs');
    if (drawerTabs) {
      drawerTabs.addEventListener('click', function (e) {
        var btn = e.target && e.target.closest ? e.target.closest('.drawer-tab') : null;
        if (btn && btn.dataset.settingsTab) setSettingsTab(btn.dataset.settingsTab);
      });
      drawerTabs.addEventListener('keydown', function (e) {
        var forward = e.key === 'ArrowRight' || e.key === 'ArrowDown';
        if (!forward && e.key !== 'ArrowLeft' && e.key !== 'ArrowUp') return;
        if (state.uiMode === 'tv') return;
        var tabs = $$('.drawer-tab', drawerTabs);
        var idx = tabs.indexOf(document.activeElement);
        if (idx < 0) return;
        e.preventDefault();
        var next = tabs[(idx + (forward ? 1 : tabs.length - 1)) % tabs.length];
        setSettingsTab(next.dataset.settingsTab);
        next.focus();
      });
    }
    var closeSettingsBtn = $('closeSettingsBtn');
    if (closeSettingsBtn) closeSettingsBtn.addEventListener('click', closeSettings);

    var uiModeSeg = $('uiModeSeg');
    if (uiModeSeg) {
      uiModeSeg.addEventListener('click', function (e) {
        var btn = e.target && e.target.closest ? e.target.closest('.ui-mode-btn') : null;
        if (!btn || !btn.dataset.uiMode) return;
        applyUiMode(btn.dataset.uiMode);
      });
    }

    var themeToggleBtn = $('themeToggleBtn');
    if (themeToggleBtn) {
      themeToggleBtn.addEventListener('click', function () {
        var currentlyDark = document.documentElement.getAttribute('data-theme') === 'dark';
        applyTheme(currentlyDark ? 'light' : 'dark');
      });
    }
    var themeSeg = $('themeSeg');
    if (themeSeg) {
      themeSeg.addEventListener('click', function (e) {
        var btn = e.target && e.target.closest ? e.target.closest('.theme-seg-btn') : null;
        if (!btn || !btn.dataset.themeMode) return;
        applyTheme(btn.dataset.themeMode);
      });
    }
    var engineStatusBtn = $('engineStatusBtn');
    if (engineStatusBtn) {
      engineStatusBtn.addEventListener('click', function () {
        openSettings('playback');
        setTimeout(function () {
          var select = $('setNativeProfile');
          if (select) try { select.scrollIntoView({ block: 'center' }); } catch (e) {}
        }, 60);
      });
    }
    var stageRetryBtn = $('stageRetryBtn');
    if (stageRetryBtn) {
      stageRetryBtn.addEventListener('click', function () {
        hideStageNotice();
        if (state.roomId && state.platform) {
          playRoom(state.platform, state.roomId, false, state.roomMeta);
        }
      });
    }
    var stageNoticeCloseBtn = $('stageNoticeCloseBtn');
    if (stageNoticeCloseBtn) {
      stageNoticeCloseBtn.addEventListener('click', function () {
        hideStageNotice();
      });
    }
    if (stageNotice) {
      stageNotice.addEventListener('mouseenter', function () {
        stageNoticeHovered = true;
        clearStageNoticeTimer();
      });
      stageNotice.addEventListener('mouseleave', function () {
        stageNoticeHovered = false;
        scheduleStageNoticeAutoHide();
      });
    }
    var stageUnmuteBtn = $('stageUnmuteBtn');
    if (stageUnmuteBtn) {
      stageUnmuteBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (video) {
          video.muted = false;
          var vol = Number($('volume') ? $('volume').value : 80);
          if (vol === 0) {
            vol = state.lastVolume || 80;
            if ($('volume')) $('volume').value = String(vol);
          }
          video.volume = vol / 100;
          state.muted = false;
        }
        setStageUnmuteVisible(false);
        syncMuteUI();
      });
    }
    var muteBtn = $('muteBtn');
    if (muteBtn) {
      muteBtn.addEventListener('click', function () {
        var volumeEl = $('volume');
        var cur = Number(volumeEl ? volumeEl.value : 80);
        if (state.native.active) {
          if (state.muted || cur === 0) {
            state.muted = false;
            var restored = state.lastVolume || 80;
            if (volumeEl) volumeEl.value = String(restored);
            if (state.native.backend === 'libmpv-native') {
              nativeRequest('/volume', { method: 'POST', body: JSON.stringify({ volume: restored }) }).catch(function () {});
            }
          } else {
            state.lastVolume = cur || 80;
            state.muted = true;
            if (volumeEl) volumeEl.value = '0';
            if (state.native.backend === 'libmpv-native') {
              nativeRequest('/volume', { method: 'POST', body: JSON.stringify({ volume: 0 }) }).catch(function () {});
            }
          }
        } else if (video) {
          var nextMuted = !(video.muted || video.volume === 0);
          state.muted = nextMuted;
          video.muted = nextMuted;
          if (!nextMuted && cur === 0) {
            var v = state.lastVolume || 80;
            if (volumeEl) volumeEl.value = String(v);
            video.volume = v / 100;
          }
          if (!nextMuted) setStageUnmuteVisible(false);
        }
        syncMuteUI();
      });
    }
    if (danmuFeed) {
      danmuFeed.addEventListener('scroll', function () {
        if (!danmuFeed.clientHeight) return;
        var nearBottom = danmuFeed.scrollHeight - danmuFeed.scrollTop - danmuFeed.clientHeight < 28;
        if (danmuAutoFollow !== nearBottom) {
          danmuAutoFollow = nearBottom;
          updateDanmuJumpBtn();
        }
      }, { passive: true });
    }
    var jumpBottomBtn = $('danmuJumpBottomBtn');
    if (jumpBottomBtn) {
      jumpBottomBtn.addEventListener('click', function () {
        danmuAutoFollow = true;
        if (danmuFeed) danmuFeed.scrollTop = danmuFeed.scrollHeight;
        updateDanmuJumpBtn();
      });
    }

    if (playBtn) playBtn.addEventListener('click', submitRoomInput);
    if (roomInput) {
      roomInput.addEventListener('keydown', function (e) {
        if (e.isComposing) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          submitRoomInput();
        }
      });
      roomInput.addEventListener('input', function () {
        updateSearchClear();
        updateFavoriteButtons();
      });
      roomInput.addEventListener('paste', function () {
        setTimeout(function () {
          var detected = PlatformAdapter.detectPlatformFromInput(roomInput.value);
          if (detected && detected !== state.browsePlatform) {
            setBrowsePlatform(detected, { loadList: false, silent: true });
          }
          updateSearchClear();
          updateFavoriteButtons();
        }, 0);
      });
    }
    var clearBtn = $('clearSearchBtn');
    if (clearBtn) clearBtn.addEventListener('click', clearSearch);

    if (platformTabs) {
      platformTabs.addEventListener('click', function (e) {
        var btn = e.target && e.target.closest ? e.target.closest('.platform-tab') : null;
        if (!btn) return;
        setBrowsePlatform(btn.dataset.platform, { clearSearch: true });
        navigate('home');
      });
    }
    var refreshListBtn = $('refreshListBtn');
    if (refreshListBtn) {
      refreshListBtn.addEventListener('click', function () {
        loadRoomList({ platform: state.browsePlatform, query: state.lastListQuery || '' });
      });
    }

    $('favLiveOnly').addEventListener('click', function () {
      favLiveOnly = !favLiveOnly;
      syncFavFilter();
    });
    $('showAllFavs').addEventListener('click', function () {
      favLiveOnly = false;
      syncFavFilter();
      $('favLiveOnly').focus();
    });
    function checkFavStatus() { refreshFavLiveStatus(false); }
    document.addEventListener('visibilitychange', checkFavStatus);
    setInterval(checkFavStatus, 30000);
    var refreshFavBtn = $('refreshFavBtn');
    if (refreshFavBtn) refreshFavBtn.addEventListener('click', function () { refreshFavLiveStatus(true); });
    var closeRoomBtn = $('closeRoomBtn');
    if (closeRoomBtn) {
      closeRoomBtn.addEventListener('click', function () {
        stopPlayback();
        navigate('home');
      });
    }
    var miniStop = $('miniStopBtn');
    if (miniStop) miniStop.addEventListener('click', function () { stopPlayback(); });
    var miniReturn = $('miniReturnBtn');
    if (miniReturn) miniReturn.addEventListener('click', function () { navigate('watch'); });

    var spotPlay = $('spotlightPlayBtn');
    if (spotPlay) {
      spotPlay.addEventListener('click', function () {
        var room = state.spotlightRoom;
        if (!room) { toast('暂无可播放的推荐直播间', 'info'); return; }
        playRoom(room.platform || state.browsePlatform, roomIdOf(room), false, room);
      });
    }
    var spotFav = $('spotlightFavBtn');
    if (spotFav) {
      spotFav.addEventListener('click', function () {
        var room = state.spotlightRoom;
        if (!room) return;
        toggleFavorite(room.platform || state.browsePlatform, roomIdOf(room), room);
      });
    }
    var viewAll = $('viewAllFavsBtn');
    if (viewAll) viewAll.addEventListener('click', function () { navigate('favorites'); });

    var quickNative = $('quickNativeToggle');
    if (quickNative) quickNative.addEventListener('click', toggleNativeMode);
    var enableNative = $('enableNativeQuickBtn');
    if (enableNative) enableNative.addEventListener('click', toggleNativeMode);
    var enhanceToggleBtn = $('enhanceToggleBtn');
    if (enhanceToggleBtn) {
      enhanceToggleBtn.addEventListener('click', function () {
        setEnhancePanelOpen($('enhancePanel').classList.contains('is-collapsed'));
      });
      if (stored('livehub_enhance_open', '0') === '1') setEnhancePanelOpen(true);
    }
    var reloadBtn = $('reloadBtn');
    if (reloadBtn) reloadBtn.addEventListener('click', function () {
      reloadCurrentRoom();
      showPlayerControls(true);
    });
    var engineSettingsLink = $('engineSettingsLink');
    if (engineSettingsLink) {
      engineSettingsLink.addEventListener('click', function () {
        openSettings('playback');
        setTimeout(function () {
          var select = $('setNativeProfile');
          if (!select) return;
          try { select.scrollIntoView({ block: 'center' }); } catch (e) {}
          try { select.focus(); } catch (e) {}
        }, 60);
      });
    }

    var profileGrid = $('profileGrid');
    if (profileGrid) {
      profileGrid.addEventListener('click', function (e) {
        var card = e.target && e.target.closest ? e.target.closest('.profile-card') : null;
        if (!card) return;
        selectProfile(card.dataset.profile);
      });
    }
    var webQuick = $('webEnhanceQuick');
    if (webQuick) {
      webQuick.addEventListener('click', function (e) {
        var btn = e.target && e.target.closest ? e.target.closest('.web-filter-btn') : null;
        if (!btn) return;
        var key = btn.dataset.webFilter;
        setWebFilter(key, androidPolicy.bypass || !state.webFilters[key]);
      });
    }

    var watchFav = $('watchFavBtn');
    if (watchFav) {
      watchFav.addEventListener('click', function () {
        var target = currentRoomFavoriteTarget();
        if (!target) { toast('请先播放房间或输入有效房间号', 'warn'); return; }
        toggleFavorite(target.platform, target.roomId, target.meta);
      });
    }
    if (favBtn) {
      favBtn.addEventListener('click', function () {
        var target = currentFavoriteTarget();
        if (!target) { toast('请先播放房间或输入有效房间号', 'warn'); return; }
        toggleFavorite(target.platform, target.roomId, target.meta);
      });
    }
    var backHome = $('backHomeBtn');
    if (backHome) {
      backHome.addEventListener('click', function () {
        if (roomInput && roomInput.value.trim() === String(state.roomId || '')) {
          roomInput.value = '';
          updateSearchClear();
        }
        navigate('home');
      });
    }
    var emptyHome = $('emptyHomeBtn');
    if (emptyHome) emptyHome.addEventListener('click', function () { navigate('home'); });
    var clearRecentBtn = $('clearRecentBtn');
    if (clearRecentBtn) {
      clearRecentBtn.addEventListener('click', function () {
        saveRecentRooms([]);
        renderRecent();
        toast('已清空最近观看记录', 'info');
      });
    }

    [danmuOn, $('setDanmuOn')].forEach(function (toggle) {
      toggle.addEventListener('change', function () {
        applyDanmuVisibility(toggle.checked);
        store('livehub_dm_visible', toggle.checked ? '1' : '0');
      });
    });
    var danmuModeBtn = $('danmuModeBtn');
    if (danmuModeBtn) {
      danmuModeBtn.addEventListener('click', function () {
        cycleDanmuMode();
      });
    }
    $('dmArea').addEventListener('change', function (event) {
      setDanmuArea(event.target.value);
    });
    $('dmFilter').addEventListener('input', function (event) {
      updateDanmuFilter();
      store('livehub_dm_filter', event.target.value);
    });
    $('fullscreenBtn').addEventListener('click', function () {
      setPlayerFullscreen(!document.querySelector('.player-frame.is-fullscreen'));
    });
    var streamInfoBtn = $('streamInfoBtn');
    if (streamInfoBtn) {
      streamInfoBtn.addEventListener('click', function () {
        setStatsHudVisible(!state.statsHudOpen);
      });
    }
    var streamStatsCloseBtn = $('streamStatsCloseBtn');
    if (streamStatsCloseBtn) {
      streamStatsCloseBtn.addEventListener('click', function () {
        setStatsHudVisible(false);
      });
    }
    var ctxMenu = $('stageContextMenu');
    if (ctxMenu) {
      ctxMenu.addEventListener('click', function (e) {
        var btn = e.target && e.target.closest ? e.target.closest('[data-ctx]') : null;
        if (!btn) return;
        e.stopPropagation();
        var action = btn.dataset.ctx;
        hideStageContextMenu();
        if (action === 'stats') {
          setStatsHudVisible(!state.statsHudOpen);
        } else if (action === 'copy-url') {
          var url = currentActiveStreamUrl();
          if (!url) { toast('当前暂无可复制的流地址', 'warn'); return; }
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(url).then(function () {
              toast('流地址已复制到剪贴板', 'success');
            }).catch(function () {
              toast('复制失败，请检查剪贴板权限', 'warn');
            });
          } else {
            toast('当前环境不支持剪贴板复制', 'warn');
          }
        } else if (action === 'toggle-danmu') {
          var nextOn = !(danmuOn && danmuOn.checked);
          applyDanmuVisibility(nextOn);
          store('livehub_dm_visible', nextOn ? '1' : '0');
        } else if (action === 'fullscreen') {
          setPlayerFullscreen(!document.querySelector('.player-frame.is-fullscreen'));
        } else if (action === 'reload') {
          reloadCurrentRoom();
        } else if (action === 'reset-brightness') {
          setStageBrightness(100);
          showStageGestureHud('brightness', '亮度', 100);
        }
      });
    }
    document.addEventListener('click', function (e) {
      if (ctxMenu && !ctxMenu.hidden && !ctxMenu.contains(e.target)) hideStageContextMenu();
    });
    window.addEventListener('livehub-exit-fullscreen', function () {
      setPlayerFullscreen(false);
    });
    window.addEventListener('pagehide', function () {
      if (window.LiveHubFullscreen) setPlayerFullscreen(false);
    });
    document.addEventListener('fullscreenchange', function () {
      if (!document.fullscreenElement && !state.native.embedded) setPlayerFullscreen(false);
      scheduleStageRectSettled();
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && document.querySelector('.player-frame.is-fullscreen')) {
        setPlayerFullscreen(false);
      }
    });

    var volume = $('volume');
    if (volume) {
      volume.addEventListener('input', function (e) {
        var value = parseInt(e.target.value, 10);
        if (!isFinite(value)) return;
        if (value > 0) {
          state.lastVolume = value;
          state.muted = false;
        }
        if (player) player.setVolume(value / 100);
        if (video) {
          video.volume = value / 100;
          if (value > 0) {
            video.muted = false;
            setStageUnmuteVisible(false);
          }
        }
        store('livehub_volume', String(value));
        syncMuteUI();
      });
      volume.addEventListener('change', function () {
        if (!state.native.active || state.native.backend !== 'libmpv-native') return;
        nativeRequest('/volume', {
          method: 'POST', body: JSON.stringify({ volume: Number(volume.value) })
        }).catch(function (err) { log('调整原生音量失败：' + err.message); });
      });
    }
    var dmSpeed = $('dmSpeed');
    if (dmSpeed) {
      dmSpeed.addEventListener('change', function (e) {
        var speed = parseFloat(e.target.value);
        if (!isFinite(speed) || speed <= 0) return;
        DanmuManager.setSpeed(speed);
        store('livehub_dm_speed', String(speed));
        syncNativeDanmuConfig();
      });
    }

    if (qnSel) {
      qnSel.addEventListener('change', function () {
        if (isAndroid) {
          androidPolicy = { auto: !qnSel.value, ready: state.playing };
          state.webStats.reset();
          if (state.currentStream && (androidPolicy.auto || qnSel.value === String(state.currentStream.selectedQuality))) {
            renderQualityOptions(state.platform, state.currentStream.qualities, state.currentStream.selectedQuality);
            applyWebFilters();
            syncWebFilterUI();
            return;
          }
        }
        if (state.playing && state.roomId && state.platform === qnSel.dataset.platform) {
          playRoom(state.platform, state.roomId, false, state.roomMeta);
        }
      });
    }
    if (lineSel) {
      lineSel.addEventListener('change', function (e) {
        if (!state.playing) return;
        var parts = String(e.target.value || '').split(':');
        var kind = parts[0];
        var index = parseInt(parts[1], 10);
        var opt = e.target.options[e.target.selectedIndex];
        var label = opt ? opt.textContent : e.target.value;
        if (state.native.active) {
          var line = findLine(kind, index);
          if (!line || !line.url || !state.currentStream) {
            toast('切换线路失败', 'warn');
            return;
          }
          log('切换线路：' + label);
          playNative(state.currentStream, state.platform, state.roomId, line.url).catch(function (err) {
            toast('切换线路失败：' + (err.message || ''), 'warn');
            log('本机线路切换失败：' + (err.message || err));
          });
          return;
        }
        if (androidSession && startAndroidLine(kind, index, true)) {
          log('原生切换线路：' + label);
          return;
        }
        if (!player || !player.playLine(kind, index)) {
          toast('切换线路失败', 'warn');
          return;
        }
        log('切换线路：' + label);
      });
    }
    if (profileSel) {
      profileSel.addEventListener('change', function () {
        selectProfile(profileSel.value);
      });
    }

    var danmuSize = $('setDanmuSize');
    if (danmuSize) {
      danmuSize.addEventListener('input', function (e) {
        var px = parseInt(e.target.value, 10);
        if (!isFinite(px)) return;
        syncRangeTrack(danmuSize);
        setText('danmuSizeOut', px + 'px');
        DanmuManager.setFontSize(px);
        store('livehub_dm_size', String(px));
        syncNativeDanmuConfig();
      });
    }
    var danmuMax = $('setDanmuMax');
    if (danmuMax) {
      danmuMax.addEventListener('input', function (e) {
        var n = parseInt(e.target.value, 10);
        if (!isFinite(n)) return;
        syncRangeTrack(danmuMax);
        setText('danmuMaxOut', n + ' 条');
        DanmuManager.setMaxOnScreen(n);
        store('livehub_dm_max', String(n));
        syncNativeDanmuConfig();
      });
    }
    var danmuOpacity = $('setDanmuOpacity');
    if (danmuOpacity) {
      danmuOpacity.addEventListener('input', function (e) {
        var pct = parseInt(e.target.value, 10);
        if (!isFinite(pct)) return;
        syncRangeTrack(danmuOpacity);
        setText('danmuOpacityOut', pct + '%');
        if (danmakuLayer) danmakuLayer.style.setProperty('--danmu-opacity', String(pct / 100));
        store('livehub_dm_opacity', String(pct));
        syncNativeDanmuConfig();
      });
    }
    ['setSmooth', 'setSharp', 'setWarm'].forEach(function (id) {
      var input = $(id);
      if (!input) return;
      var key = id === 'setSmooth' ? 'smooth' : id === 'setSharp' ? 'sharp' : 'warm';
      input.addEventListener('change', function () {
        setWebFilter(key, input.checked);
      });
    });

    var cookieInput = $('setBiliCookie');
    var proxyInput = $('setProxyUrl');
    try {
      if (cookieInput) cookieInput.value = localStorage.getItem('livehub_bili_cookie') || '';
      var storedProxy = localStorage.getItem('livehub_proxy') || '';
      if (proxyInput) {
        if (!storedProxy && window.location.hostname === 'localhost') {
          proxyInput.value = window.location.origin;
          log('提示：检测到本地开发环境，已自动填充代理地址为 ' + window.location.origin);
        } else {
          proxyInput.value = storedProxy;
        }
      }
    } catch (e) {}
    if (cookieInput) {
      cookieInput.addEventListener('change', function () {
        var value = cookieInput.value.trim();
        if (window.App) window.App.settings.biliCookie = value;
        store('livehub_bili_cookie', value);
        toast('Cookie 已保存', 'success');
        refreshBiliAccountStatus();
      });
    }
    var biliQrBtn = $('biliQrBtn');
    if (biliQrBtn) biliQrBtn.addEventListener('click', startBiliQrLogin);
    var biliQrRefreshBtn = $('biliQrRefreshBtn');
    if (biliQrRefreshBtn) biliQrRefreshBtn.addEventListener('click', startBiliQrLogin);
    var biliQrCancelBtn = $('biliQrCancelBtn');
    if (biliQrCancelBtn) biliQrCancelBtn.addEventListener('click', stopBiliQrLogin);
    var biliLogoutBtn = $('biliLogoutBtn');
    if (biliLogoutBtn) biliLogoutBtn.addEventListener('click', logoutBiliAccount);

    var issueUrlInput = $('setIssueUrl');
    if (issueUrlInput) {
      issueUrlInput.value = stored(ISSUE_URL_KEY, '');
      issueUrlInput.addEventListener('change', function () {
        var val = issueUrlInput.value.trim();
        store(ISSUE_URL_KEY, val);
        toast(val ? 'Issue 上报地址已保存' : '已清除自定义 Issue 地址', 'success');
      });
    }
    var copyDiagBtn = $('copyDiagBtn');
    if (copyDiagBtn) {
      copyDiagBtn.addEventListener('click', function () {
        fetchFullDiagnosticReport().then(function (report) {
          var preview = $('diagPreview');
          if (preview) preview.textContent = report;
          return copyTextToClipboard(report).then(function () {
            toast('诊断报告已复制（已自动脱敏）', 'success');
          });
        });
      });
    }
    var reportIssueBtn = $('reportIssueBtn');
    if (reportIssueBtn) {
      reportIssueBtn.addEventListener('click', function () {
        fetchFullDiagnosticReport().then(function (report) {
          return copyTextToClipboard(report).then(function () {
            var target = stored(ISSUE_URL_KEY, '').trim() || DEFAULT_ISSUE_URL;
            if (/^https?:\/\//i.test(target)) {
              var sep = target.indexOf('?') >= 0 ? '&' : '?';
              var title = encodeURIComponent('[Bug] ' + (state.lastError ? String(state.lastError).slice(0, 60) : '播放/界面异常反馈'));
              var body = encodeURIComponent(report.slice(0, 3200));
              window.open(target + sep + 'title=' + title + '&body=' + body, '_blank', 'noopener');
              toast('已复制报告并打开 Issue 上报页面', 'success');
            } else {
              downloadDiagnosticFile(report);
              toast('已复制报告并导出 .md 文件，可在高级选项配置仓库 Issue 链接', 'success');
            }
          });
        });
      });
    }
    var copyLogBtn = $('copyLogBtn');
    if (copyLogBtn) {
      copyLogBtn.addEventListener('click', function () {
        var text = eventLogHistory.join('\n');
        if (!text) { toast('暂无日志', 'info'); return; }
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(text).then(function () {
            toast('日志已复制', 'success');
          }).catch(function () { toast('复制失败，请检查剪贴板权限', 'warn'); });
        } else {
          toast('当前环境不支持剪贴板复制', 'warn');
        }
      });
    }
    var clearDiagBtn = $('clearDiagBtn');
    if (clearDiagBtn) {
      clearDiagBtn.addEventListener('click', function () {
        saveCrashLogs([]);
        refreshDiagnosticsPreview();
        toast('已清空崩溃与异常日志', 'info');
      });
    }

    var playerFrameEl = $('playerFrame');
    var controlsEl = playerFrameEl ? playerFrameEl.querySelector('.controls') : null;
    if (playerFrameEl) {
      playerFrameEl.addEventListener('mousemove', function () {
        showPlayerControls(true);
      }, { passive: true });
      playerFrameEl.addEventListener('touchstart', function () {
        showPlayerControls(true);
      }, { passive: true });
      playerFrameEl.addEventListener('mouseleave', function () {
        controlsHovered = false;
        if (playerFrameEl.classList.contains('is-playing') && !hasOpenControlsPopover()) {
          clearControlsHideTimer();
          controlsHideTimer = setTimeout(function () {
            controlsHideTimer = null;
            if (!controlsHovered && !hasOpenControlsPopover() && playerFrameEl.classList.contains('is-playing')) {
              playerFrameEl.classList.remove('controls-visible');
            }
          }, 420);
        }
      });
    }
    if (controlsEl) {
      controlsEl.addEventListener('pointerenter', function (event) {
        if (event.pointerType === 'touch') return;
        controlsHovered = true;
        showPlayerControls(false);
      });
      controlsEl.addEventListener('pointerleave', function (event) {
        if (event.pointerType === 'touch') return;
        controlsHovered = false;
        scheduleControlsHide();
      });
      controlsEl.addEventListener('click', function () {
        showPlayerControls(true);
      });
    }

    window.addEventListener('error', function (ev) {
      var msg = (ev && ev.message) || 'Uncaught Error';
      if (ev && ev.filename) msg += ' @ ' + ev.filename.split('/').pop() + ':' + (ev.lineno || 0);
      recordDiagnosticError('js-error', msg);
    });
    window.addEventListener('unhandledrejection', function (ev) {
      var reason = ev && ev.reason;
      var msg = (reason && (reason.stack || reason.message)) || String(reason || 'Unhandled Promise Rejection');
      recordDiagnosticError('promise', msg);
    });
    if (proxyInput) {
      proxyInput.addEventListener('change', function () {
        var value = proxyInput.value.trim();
        store('livehub_proxy', value);
        toast(value ? '代理地址已保存（重连后生效）' : '代理已清除', 'success');
      });
      if (proxyInput.value) log('已配置本地代理：' + proxyInput.value);
    }

    var nativeMode = $('setNativeMode');
    if (nativeMode) {
      nativeMode.addEventListener('change', function (e) {
        setNativeEnabled(e.target.checked, { showToast: true });
      });
    }
    var nativeUrl = $('setNativeUrl');
    if (nativeUrl) {
      nativeUrl.addEventListener('change', function () {
        var value = nativeUrl.value.trim() || 'http://127.0.0.1:8788';
        state.native.baseUrl = value.replace(/\/+$/, '');
        nativeUrl.value = state.native.baseUrl;
        store('livehub_native_url', state.native.baseUrl);
        toast('本机桥接地址已保存', 'success');
        checkNativeBridge(false);
      });
    }
    var nativeProfileSelect = $('setNativeProfile');
    if (nativeProfileSelect) {
      nativeProfileSelect.addEventListener('change', function (e) {
        selectProfile(e.target.value);
      });
    }
    var nativeAuto = $('setNativeAutoDown');
    if (nativeAuto) {
      nativeAuto.addEventListener('change', function (e) {
        var enabled = e.target.checked;
        var previous = !enabled;
        state.native.autoDowngrade = enabled;
        store('livehub_native_auto_down', enabled ? '1' : '0');
        if (!state.native.active) {
          log('掉帧自动降档：' + (enabled ? '开' : '关') + '（下次本机播放生效）');
          return;
        }
        nativeRequest('/auto-downgrade', {
          method: 'POST',
          body: JSON.stringify({ enabled: enabled })
        }).then(function (status) {
          state.native.lastStatus = status;
          log('掉帧自动降档：' + (enabled ? '开' : '关') + '（已实时生效）');
        }).catch(function (err) {
          state.native.autoDowngrade = previous;
          nativeAuto.checked = previous;
          store('livehub_native_auto_down', previous ? '1' : '0');
          toast('切换自动降档失败：' + (err.message || err), 'error');
        });
      });
    }

    if (spotlightCover) {
      spotlightCover.addEventListener('error', function () {
        spotlightCover.dataset.failed = spotlightCover.getAttribute('src') || '';
        spotlightCover.hidden = true;
      });
    }

    window.addEventListener('hashchange', function () {
      if (consumeDeepLink()) return;
      applyRoute(parseHash());
    });
    window.addEventListener('resize', function () {
      if (state.uiModePref === 'auto') applyUiMode('auto', false);
      else {
        refreshDanmuViewport();
        scheduleStageRectSettled();
      }
    }, { passive: true });
    // 安卓竖屏有时由整个文档滚动，横屏和桌面布局则由 view-stack 滚动。
    if (isAndroid) window.addEventListener('scroll', scheduleStageRect, { passive: true });
    var viewStackNode = document.querySelector('.view-stack');
    if (viewStackNode) {
      viewStackNode.addEventListener('scroll', scheduleStageRect, { passive: true });
    }
    if (window.ResizeObserver) {
      stageResizeObserver = new ResizeObserver(function () {
        refreshMobileViewport();
        refreshDanmuViewport();
        scheduleStageRect();
      });
      var stageNode = $('stage');
      if (stageNode) stageResizeObserver.observe(stageNode);
      if (viewStackNode) stageResizeObserver.observe(viewStackNode);
    }

    document.addEventListener('keydown', function (e) {
      if ((e.metaKey || e.ctrlKey) && String(e.key || '').toLowerCase() === 'k') {
        e.preventDefault();
        if (roomInput) {
          try { roomInput.focus(); roomInput.select(); } catch (err) {}
        }
        return;
      }
      var targetTag = e.target && e.target.tagName ? String(e.target.tagName).toLowerCase() : '';
      var isEditable = targetTag === 'input' || targetTag === 'textarea' || targetTag === 'select' ||
        (e.target && e.target.isContentEditable);

      if (e.key === 'Escape' || e.key === 'BrowserBack' || (e.key === 'Backspace' && !isEditable && state.uiMode === 'tv')) {
        if (ctxMenu && !ctxMenu.hidden) {
          e.preventDefault();
          hideStageContextMenu();
        } else if (state.route === 'settings' && !isEditable) {
          e.preventDefault();
          closeSettings();
        } else if (stageNotice && !stageNotice.hidden) {
          hideStageNotice();
        } else if (state.uiMode === 'tv' && state.route !== 'home' &&
            !document.querySelector('.player-frame.is-fullscreen')) {
          e.preventDefault();
          navigate('home');
        }
        return;
      }

      if (state.uiMode === 'tv' && !isEditable) {
        var dirMap = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
        if (dirMap[e.key] && handleTvSpatialNav(dirMap[e.key])) {
          e.preventDefault();
          return;
        }
      }

      if (!isEditable && !e.ctrlKey && !e.metaKey && !e.altKey && state.route === 'watch') {
        var key = String(e.key || '').toLowerCase();
        if (key === 'f') {
          e.preventDefault();
          setPlayerFullscreen(!document.querySelector('.player-frame.is-fullscreen'));
        } else if (key === 'm') {
          e.preventDefault();
          var mb = $('muteBtn');
          if (mb) mb.click();
        } else if (key === 'd') {
          e.preventDefault();
          var nextOn = !(danmuOn && danmuOn.checked);
          applyDanmuVisibility(nextOn);
          store('livehub_dm_visible', nextOn ? '1' : '0');
        } else if (key === 'i') {
          e.preventDefault();
          setStatsHudVisible(!state.statsHudOpen);
        } else if (key === 'c') {
          e.preventDefault();
          setChatCollapsed(!state.chatCollapsed);
        } else if (key === 'p' && playbackPrefs.pip && pipAvailable() && (state.playing || miniMode.active)) {
          e.preventDefault();
          setMiniMode(!miniMode.active);
        } else if (key === 'r' && state.roomId) {
          e.preventDefault();
          reloadCurrentRoom();
        } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && state.uiMode !== 'tv') {
          var volEl = $('volume');
          if (volEl) {
            e.preventDefault();
            var cur = state.muted ? 0 : Number(volEl.value) || 0;
            var nextVol = Math.max(0, Math.min(100, cur + (e.key === 'ArrowUp' ? 5 : -5)));
            nextVol = applyVolumeValue(nextVol, true);
            showStageGestureHud(nextVol ? 'volume' : 'mute', '音量', nextVol);
          }
        }
      }
    });

    var stageEl = $('stage');
    if (stageEl) {
      var stageGesture = null;
      var lastNativeGestureVolAt = 0;
      var GESTURE_IGNORE_SELECTOR = '.controls, .stream-stats-hud, .stage-context-menu, .stage-notice, .stage-unmute, button, a, input, select, summary';

      stageEl.addEventListener('pointerdown', function (e) {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        if (e.target && e.target.closest && e.target.closest(GESTURE_IGNORE_SELECTOR)) return;
        var rect = stageEl.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        var side = (e.clientX - rect.left) < rect.width * 0.5 ? 'brightness' : 'volume';
        var volEl = $('volume');
        var curVol = volEl ? Number(volEl.value) : 80;
        if (!isFinite(curVol)) curVol = 80;
        if (side === 'volume' && (state.muted || (video && !state.native.active && video.muted))) curVol = 0;
        stageGesture = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          height: rect.height,
          side: side,
          startValue: side === 'brightness' ? state.brightness : curVol,
          active: false,
          cancelled: false
        };
      });

      stageEl.addEventListener('pointermove', function (e) {
        if (!stageGesture || stageGesture.pointerId !== e.pointerId || stageGesture.cancelled) return;
        var dx = e.clientX - stageGesture.startX;
        var dy = stageGesture.startY - e.clientY;
        if (!stageGesture.active) {
          if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy)) {
            stageGesture.cancelled = true;
            return;
          }
          if (Math.abs(dy) < 12 || Math.abs(dy) < Math.abs(dx) * 1.15) return;
          stageGesture.active = true;
          hideStageContextMenu();
          if (typeof stageEl.setPointerCapture === 'function') {
            try { stageEl.setPointerCapture(e.pointerId); } catch (err) {}
          }
        }
        e.preventDefault();
        var span = Math.max(160, stageGesture.height * 0.65);
        var delta = (dy / span) * 100;
        if (stageGesture.side === 'brightness') {
          var nextBright = setStageBrightness(stageGesture.startValue + delta);
          showStageGestureHud('brightness', '亮度', nextBright);
        } else {
          var now = Date.now();
          var shouldPushNative = (now - lastNativeGestureVolAt) >= 85;
          if (shouldPushNative) lastNativeGestureVolAt = now;
          var nextVol = applyVolumeValue(stageGesture.startValue + delta, shouldPushNative);
          showStageGestureHud(nextVol === 0 ? 'mute' : 'volume', '音量', nextVol);
        }
      });

      function endStageGesture(e) {
        if (!stageGesture || stageGesture.pointerId !== e.pointerId) return;
        var finished = stageGesture;
        stageGesture = null;
        if (finished.active) {
          suppressStageClickUntil = Date.now() + 280;
          if (finished.side === 'volume' && state.native.active && state.native.backend === 'libmpv-native') {
            var volEl = $('volume');
            var finalVol = volEl ? Number(volEl.value) : 80;
            nativeRequest('/volume', {
              method: 'POST', body: JSON.stringify({ volume: finalVol })
            }).catch(function () {});
          }
          if (typeof stageEl.releasePointerCapture === 'function') {
            try { stageEl.releasePointerCapture(e.pointerId); } catch (err) {}
          }
        }
      }
      stageEl.addEventListener('pointerup', endStageGesture);
      stageEl.addEventListener('pointercancel', endStageGesture);

      stageEl.addEventListener('contextmenu', function (e) {
        e.preventDefault();
        showStageContextMenu(e.clientX, e.clientY);
      });
      stageEl.addEventListener('dblclick', function (e) {
        if (Date.now() < suppressStageClickUntil) return;
        if (e.target && e.target.closest && e.target.closest('.stream-stats-hud, .stage-context-menu, button')) return;
        hideStageContextMenu();
        setPlayerFullscreen(!document.querySelector('.player-frame.is-fullscreen'));
      });
      stageEl.addEventListener('click', function () {
        if (Date.now() < suppressStageClickUntil) return;
        hideStageContextMenu();
        if (video && !state.native.active && video.muted && !state.muted) {
          video.muted = false;
          var volEl = $('volume');
          if (volEl) video.volume = Number(volEl.value) / 100;
          setStageUnmuteVisible(false);
          syncMuteUI();
        }
      });
    }
  }

  /* ---------------- 对外接口（danmu.js 使用） ---------------- */
  window.App = {
    settings: {},
    getDanmuEngine: function () { return danmuEngine; },
    onDanmu: function (d) {
      if (d) queueDanmu(d);
    },
    onSuperEvent: showSuperCard,
    onDanmuStatus: function (st, detail) {
      var label = DANMU_STATUS_LABELS[st] || st || '未知';
      // 弹幕异常不打断观看，简短状态留在标题右侧，具体原因留在列表和日志中。
      setDanmuStatus(st === 'error' ? '暂不可用' : label, DANMU_STATUS_KINDS[st] || '');
      log('弹幕状态：' + label + (detail ? '（' + detail + '）' : ''));
      var hint = danmuFeed ? danmuFeed.querySelector('.hint') : null;
      if (!hint) return;
      if (st === 'connected') hint.textContent = '弹幕已连接，等待消息…';
      else if (st === 'connecting') hint.textContent = '正在连接弹幕…';
      else if (st === 'reconnecting') hint.textContent = '弹幕重连中…';
      else if (DANMU_STATUS_KINDS[st] === 'bad') hint.textContent = '弹幕暂不可用' + (detail ? ' · ' + detail : '');
    }
  };
  try { window.App.settings.biliCookie = stored('livehub_bili_cookie', ''); } catch (e) {}

  function init() {
    var missing = [];
    if (!window.flvjs || typeof window.flvjs.createPlayer !== 'function') missing.push('flv.js');
    if (typeof window.Hls !== 'function') missing.push('hls.js');
    if (missing.length) {
      log('内置播放库加载失败：' + missing.join('、') + '，请检查安装包是否完整');
    } else {
      log('内置播放库已加载：flv.js ' + window.flvjs.version + ' · hls.js ' + window.Hls.version);
    }
    checkLocalProxy();

    var embedParams = new URLSearchParams(window.location.search || '');
    var hasEmbedBridge = !!(window.webkit && window.webkit.messageHandlers &&
      window.webkit.messageHandlers.livehub);
    if (!hasEmbedBridge && embedParams.get('bridge') === 'http') {
      state.native.embedBridge = 'http';
      hasEmbedBridge = true;
    }
    state.native.embedded = hasEmbedBridge && embedParams.get('embed') === '1';
    if (state.native.embedded) {
      document.documentElement.classList.add('embed-shell');
      document.body.classList.add('embed-shell');
    }

    var initialPlatform = stored('livehub_browse_platform', 'bilibili');
    if (!PLATFORM_NAMES[initialPlatform]) initialPlatform = 'bilibili';
    state.browsePlatform = initialPlatform;
    state.platform = initialPlatform;

    syncPlatformUI();
    renderQualityOptions(initialPlatform, []);
    loadWebFilters();
    loadNativeSettings();
    // 宿主声明本平台没有原生引擎（Android / Windows 的 Tauri 版）：只用网页播放，隐藏引擎切换
    if (embedParams.get('native') === '0') {
      state.native.enabled = false;
      state.native.unavailable = true;
      document.documentElement.classList.add('no-native');
      syncNativeSettingsUI();
    }
    if (state.native.embedded) {
      var embedCore = (embedParams.get('core') || '').trim().replace(/\/+$/, '');
      if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(embedCore)) {
        state.native.baseUrl = embedCore;
      }
      state.native.enabled = true;
      store('livehub_native_mode', '1');
      syncNativeSettingsUI();
    }
    initTheme();
    initUiMode();
    if (isAndroid) {
      $$('.profile-card').forEach(function (card) {
        var meta = PROFILE_META[card.dataset.profile];
        card.title = meta.desc;
        card.querySelector('.profile-name').textContent = meta.label;
        card.querySelector('.profile-desc').textContent = meta.desc;
      });
      if (stored('livehub_android_renderer', '') !== '1') {
        state.webFilters = { smooth: false, sharp: false, warm: false, vivid: false };
        ['smooth', 'sharp', 'warm', 'vivid'].forEach(function (k) { store('livehub_web_' + k, '0'); });
        store('livehub_android_renderer', '1');
      }
      document.documentElement.classList.add('android-player');
      var levels = $('mobileLevels');
      levels.hidden = false;
      var scale = stored('livehub_android_scale', 'auto');
      var motion = stored('livehub_android_motion', 'standard');
      if (['auto', '1.25', '1.5', '2'].includes(scale)) mobileScale = scale;
      if (['eco', 'standard', 'fine'].includes(motion)) mobileMotion = motion;
      levels.addEventListener('click', function (event) {
        var btn = event.target.closest('button');
        if (!btn || btn.getAttribute('aria-pressed') === 'true') return;
        if (btn.dataset.scale) setAndroidLevel('scale', btn.dataset.scale);
        else setAndroidLevel('motion', btn.dataset.motion);
      });
      ['scale', 'motion'].forEach(function (kind) {
        var sel = $(kind + 'Sel');
        if (!sel) return;
        sel.hidden = false;
        sel.addEventListener('change', function () { setAndroidLevel(kind, sel.value); });
      });
      $('fullscreenBtn').setAttribute('aria-label', '横屏全屏播放');
      var sharpButton = document.querySelector('[data-web-filter="sharp"]');
      sharpButton.title = sharpButton.textContent = '对比度';
      $('setSharp').nextElementSibling.textContent = '增强对比度';
    }
    initPlayer();
    if (window.LiveHubFullscreen) initAndroidEngine();
    initDanmu();
    initDanmuPrefs();
    initVolume();
    initChatPanel();
    initStageAspect();
    initBackgroundPlay();
    initSync();
    initAboutAndShaders();
    syncMuteUI();
    initSelectPickers();
    bindEvents();
    refreshDanmuViewport();

    updateSearchClear();
    updateWatchHeader(null);
    resetDanmuUI('等待连接', '选择房间后显示');
    syncWebFilterUI();
    applyWebFilters();
    syncFavUI();
    renderRecent();
    refreshBiliAccountStatus();
    setStageState('idle');
    applyRoute(parseHash());
    // 深链需等原生核心探测完成，才能选对播放引擎
    var bridgeReady = state.native.enabled ? checkNativeBridge(false, 2) : Promise.resolve(false);
    if (readDeepLink()) {
      bridgeReady.then(consumeDeepLink, consumeDeepLink);
    }
    metricsTimer = setInterval(updateEnhanceMetrics, 1000);
    log('LiveHub 已就绪');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
