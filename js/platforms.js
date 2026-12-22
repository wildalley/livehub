/* ============================================================
 * LiveHub · 平台适配层
 * 参考开源方案：bilibili-API-collect、douyu protobuf API、
 * DouyinLiveRecorder、huya-sign、DanMuServer 等。
 *
 * 职责：
 *  1. resolveStream(platform, roomId, opts) -> 解析可播放流地址
 *  2. createDanmuClient(platform, roomId, onDanmu) -> 弹幕客户端
 *
 * 浏览器跨域说明：
 *  - 各平台取流/弹幕 API 部分支持 CORS；受限接口（抖音/虎牙等）
 *    可在设置中配置本地代理（tools/proxy.js）后自动走 /proxy 与 /ws。
 * ============================================================ */

/* ---------------- 本地代理（规避 CORS） ---------------- */
/* 设置抽屉中配置代理地址（localStorage livehub_proxy，如 http://localhost:8787）后：
 *  - HTTP 请求经 /proxy?url=<encoded> 转发；
 *  - 弹幕 WebSocket 经 /ws?target=<ws-url> 转发；
 *  - 未配置时直连（B站等支持 CORS 的接口不受影响）。 */
function getProxyBase() {
  var s = '';
  try { s = (localStorage.getItem('livehub_proxy') || '').trim().replace(/\/+$/, ''); } catch (e) {}
  // 未配置时，若页面从 localhost/127.0.0.1 加载，自动尝试同源代理（常见部署模式）
  if (!s) {
    try {
      var loc = window.location;
      if (loc.hostname === 'localhost' || loc.hostname === '127.0.0.1') {
        // 静态服务与代理通常同机不同端口；这里回退到同源根路径作为代理基址
        // 实际使用时建议在设置中显式配置代理地址
        s = loc.origin;
      }
    } catch (e) {}
  }
  return s;
}
/* HTTP 请求走代理；referer 供代理透传给上游 */
function proxied(url, referer, origin, userAgent) {
  var base = getProxyBase();
  if (!base) return url;
  return base + '/proxy?url=' + encodeURIComponent(url) +
    (referer ? '&referer=' + encodeURIComponent(referer) : '') +
    (origin ? '&origin=' + encodeURIComponent(origin) : '') +
    (userAgent ? '&ua=' + encodeURIComponent(userAgent) : '');
}
/* WebSocket 走代理：http(s)://host:port -> ws(s)://host:port/ws?target= */
function wsProxied(wsUrl) {
  var base = getProxyBase();
  if (!base) return wsUrl;
  var wsBase = base.replace(/^http/, 'ws');
  return wsBase + '/ws?target=' + encodeURIComponent(wsUrl);
}

var WEB_REFERERS = {
  bilibili: 'https://live.bilibili.com/',
  douyu: 'https://www.douyu.com/',
  huya: 'https://www.huya.com/',
  douyin: 'https://live.douyin.com/'
};

/* 网页内 MSE 播放无法自定义 Referer。FLV/HLS 统一走本地 /stream，
 * 由代理补 Referer/Origin；HLS 子播放列表与分片也会被重写。 */
function mediaProxied(url, referer, userAgent) {
  var base = getProxyBase();
  if (!base || !/^https?:\/\//i.test(String(url || ''))) return url;
  return base + '/stream?url=' + encodeURIComponent(url) +
    (referer ? '&referer=' + encodeURIComponent(referer) : '') +
    (userAgent ? '&ua=' + encodeURIComponent(userAgent) : '');
}

function playbackReferer(platform, roomId) {
  if (platform === 'huya' && roomId) {
    return 'https://www.huya.com/' + encodeURIComponent(roomId);
  }
  return WEB_REFERERS[platform] || '';
}

function playbackUserAgent(platform) {
  return platform === 'huya' ? HUYA_PLAY_USER_AGENT : '';
}

function webPlayableStream(platform, stream) {
  if (!stream || !stream.urls) return stream;
  var referer = playbackReferer(platform, stream.roomId);
  var userAgent = playbackUserAgent(platform);
  var copy = Object.assign({}, stream);
  var urls = stream.urls;
  function isMediaUrl(url, kind) {
    var value = String(url || '').trim();
    if (!/^https?:\/\//i.test(value)) return false;
    if (platform !== 'huya') return true;
    try {
      var path = new URL(value).pathname.toLowerCase();
      if (kind === 'flv') return /\.flv$/.test(path);
      if (kind === 'hls') return /\.m3u8$/.test(path);
    } catch (e) { /* ignore */ }
    return false;
  }
  function mapOne(url, kind) {
    return isMediaUrl(url, kind) ? mediaProxied(String(url).trim(), referer, userAgent) : '';
  }
  function mapList(list, kind) {
    if (!Array.isArray(list)) return [];
    return list.map(function (url) { return mapOne(url, kind); }).filter(Boolean);
  }
  copy.urls = {
    flv: mapOne(urls.flv, 'flv'),
    hls: mapOne(urls.hls, 'hls'),
    flvCandidates: mapList(urls.flvCandidates, 'flv'),
    hlsCandidates: mapList(urls.hlsCandidates, 'hls')
  };
  copy.webProxied = [copy.urls.flv, copy.urls.hls]
    .concat(copy.urls.flvCandidates, copy.urls.hlsCandidates)
    .some(function (url) { return /\/stream\?url=/.test(String(url || '')); });
  return copy;
}

/* ---------------- 通用流地址与画质工具 ---------------- */
function emptyMediaUrls() {
  return { flv: '', hls: '', flvCandidates: [], hlsCandidates: [] };
}

function addMediaUrl(urls, value, kind) {
  var url = String(value || '').trim();
  if (!url) return;
  if (url.indexOf('//') === 0) url = 'https:' + url;
  if (!/^https?:\/\//i.test(url)) return;
  if (kind !== 'flv' && kind !== 'hls') {
    try {
      var path = new URL(url).pathname.toLowerCase();
      if (/\.flv$/.test(path)) kind = 'flv';
      else if (/\.m3u8$/.test(path)) kind = 'hls';
    } catch (e) { return; }
  }
  if (kind !== 'flv' && kind !== 'hls') return;
  var key = kind + 'Candidates';
  if (urls[key].indexOf(url) < 0) urls[key].push(url);
  if (!urls[kind]) urls[kind] = url;
}

function addMediaUrls(urls, value, kind) {
  if (!value) return;
  if (typeof value === 'string') {
    addMediaUrl(urls, value, kind);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach(function (item) { addMediaUrls(urls, item, kind); });
    return;
  }
  if (typeof value === 'object') {
    Object.keys(value).forEach(function (key) {
      if (/(audio|music|mp3|aac|cover|img|image|poster|thumb|thumbnail|icon|logo|avatar)/i.test(key)) return;
      addMediaUrls(urls, value[key], kind);
    });
  }
}

function dedupeQualities(list) {
  var seen = {};
  var out = [];
  (Array.isArray(list) ? list : []).forEach(function (item) {
    if (!item) return;
    var value = item.value == null ? '' : String(item.value);
    if (!value || seen[value]) return;
    seen[value] = true;
    out.push({ label: String(item.label || value), value: value, bitrate: item.bitrate });
  });
  return out;
}

function selectQuality(qualities, requested) {
  var wanted = requested == null ? '' : String(requested);
  for (var i = 0; i < qualities.length; i++) {
    if (String(qualities[i].value) === wanted) return qualities[i];
  }
  return qualities[0] || null;
}

/* ---------------- B 站 WBI 签名 ----------------
 * 参考 bilibili-API-collect：
 *  1) GET api.bilibili.com/x/web-interface/nav -> data.wbi_img.{img_key,sub_key}
 *  2) imgKey+subKey 取前 32 位，按固定 MIXIN_KEY_ENC_TAB 重排得到MixinKey
 *  3) 请求参数排序后拼 query + mixin_key，md5 即为 w_rid；附 wts=当前秒级时间戳
 * 签名结果缓存 10 分钟（img_key 更新频率低）。 */
var MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52
];
function biliMixinKey(orig) {
  var out = '';
  for (var i = 0; i < MIXIN_KEY_ENC_TAB.length; i++) out += orig.charAt(MIXIN_KEY_ENC_TAB[i]);
  return out.slice(0, 32);
}
/* md5（纯 JS 实现，避免引入依赖；签名计算对性能不敏感） */
function md5hex(input) {
  function leftRotate(n, c) { return ((n << c) | (n >>> (32 - c))) | 0; }
  var shifts = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
  ];
  var constants = [];
  for (var k = 0; k < 64; k++) constants[k] = Math.floor(Math.abs(Math.sin(k + 1)) * 4294967296) | 0;

  var text = unescape(encodeURIComponent(String(input == null ? '' : input)));
  var length = text.length;
  var blocks = Math.floor((length + 8) / 64) + 1;
  var words = new Array(blocks * 16).fill(0);
  for (var i = 0; i < length; i++) words[i >> 2] |= text.charCodeAt(i) << ((i % 4) * 8);
  words[length >> 2] |= 0x80 << ((length % 4) * 8);
  words[blocks * 16 - 2] = (length * 8) | 0;
  words[blocks * 16 - 1] = Math.floor(length / 536870912);

  var a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  for (var block = 0; block < blocks; block++) {
    var offset = block * 16;
    var a = a0, b = b0, c = c0, d = d0;
    for (var j = 0; j < 64; j++) {
      var f, g;
      if (j < 16) { f = (b & c) | (~b & d); g = j; }
      else if (j < 32) { f = (d & b) | (~d & c); g = (5 * j + 1) % 16; }
      else if (j < 48) { f = b ^ c ^ d; g = (3 * j + 5) % 16; }
      else { f = c ^ (b | ~d); g = (7 * j) % 16; }
      var sum = (f + a + constants[j] + words[offset + g]) | 0;
      a = d;
      d = c;
      c = b;
      b = (b + leftRotate(sum, shifts[j])) | 0;
    }
    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }
  function hex(n) {
    var out = '';
    for (var j = 0; j < 4; j++) out += ('0' + ((n >>> (j * 8)) & 0xff).toString(16)).slice(-2);
    return out;
  }
  return hex(a0) + hex(b0) + hex(c0) + hex(d0);
}
/* B 站游客身份与 WBI key 缓存 */
var BILI_GUEST_STORAGE_KEY = 'livehub_bili_guest';
var BILI_GUEST_TTL_MS = 600000;
var BILI_WBI_TTL_MS = 21600000;
var biliGuestCache = null;
var biliGuestPending = null;
var biliWbiCache = { key: '', mixin: '', ts: 0 };
var biliWbiPending = null;

function biliDelay(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function biliReadStoredGuest() {
  try {
    var raw = localStorage.getItem(BILI_GUEST_STORAGE_KEY);
    if (!raw) return null;
    var parsed = JSON.parse(raw);
    if (parsed && (parsed.buvid3 || parsed.buvid4)) return parsed;
  } catch (e) { /* 无本地存储或内容损坏 */ }
  return null;
}

function biliStoreGuest(identity) {
  try {
    localStorage.setItem(BILI_GUEST_STORAGE_KEY, JSON.stringify({
      buvid3: identity.buvid3 || '',
      buvid4: identity.buvid4 || ''
    }));
  } catch (e) { /* 忽略持久化失败 */ }
}

function biliCookieString() {
  var guest = biliGuestCache || biliReadStoredGuest() || {};
  var parts = [];
  if (guest.buvid3) parts.push('buvid3=' + guest.buvid3);
  if (guest.buvid4) parts.push('buvid4=' + guest.buvid4);
  try {
    var cookie = (localStorage.getItem('livehub_bili_cookie') || '').trim();
    if (cookie) parts.push('SESSDATA=' + cookie);
  } catch (e) { /* 无本地存储时仅发送游客身份 */ }
  return parts.join('; ');
}

function biliCookieHeaders(rawUrl, referer) {
  if (proxied(rawUrl, referer) === rawUrl) return {};
  var cookie = biliCookieString();
  return cookie ? { 'X-LiveHub-Cookie': cookie } : {};
}

/* 获取 buvid3/buvid4 游客身份；失败时缓存空结果，避免拖慢后续请求 */
function getBiliGuestIdentity(force) {
  var now = Date.now();
  if (!force && biliGuestCache) {
    var ttl = (biliGuestCache.buvid3 || biliGuestCache.buvid4) ? BILI_GUEST_TTL_MS : 60000;
    if (now - biliGuestCache.ts < ttl) return Promise.resolve(biliGuestCache);
  }
  if (!force && !biliGuestCache) {
    var stored = biliReadStoredGuest();
    if (stored) {
      biliGuestCache = { buvid3: stored.buvid3 || '', buvid4: stored.buvid4 || '', ts: now };
      return Promise.resolve(biliGuestCache);
    }
  }
  if (biliGuestPending) return biliGuestPending;
  biliGuestPending = fetchJsonViaProxy(
    'https://api.bilibili.com/x/frontend/finger/spi',
    'https://www.bilibili.com/',
    '', '', null, 4000
  ).then(function (j) {
    var d = (j && j.data) || {};
    return {
      buvid3: String(d.b_3 || d.buvid3 || ''),
      buvid4: String(d.b_4 || d.buvid4 || ''),
      ts: Date.now()
    };
  }).catch(function () {
    return { buvid3: '', buvid4: '', ts: Date.now() };
  }).then(function (identity) {
    biliGuestPending = null;
    biliGuestCache = identity;
    if (identity.buvid3 || identity.buvid4) biliStoreGuest(identity);
    return identity;
  });
  return biliGuestPending;
}

function invalidateBiliMixinKey() {
  biliWbiCache.key = '';
  biliWbiCache.mixin = '';
  biliWbiCache.ts = 0;
  biliWbiPending = null;
}

/* 获取 wbi keys（6 小时缓存 + 并发去重；-352 时强制续签） */
function getBiliMixinKey(force) {
  var now = Date.now();
  if (!force && biliWbiCache.mixin && now - biliWbiCache.ts < BILI_WBI_TTL_MS) {
    return Promise.resolve(biliWbiCache.mixin);
  }
  if (biliWbiPending) return biliWbiPending;
  biliWbiPending = getBiliGuestIdentity().then(function () {
    var rawUrl = 'https://api.bilibili.com/x/web-interface/nav';
    var headers = biliCookieHeaders(rawUrl, 'https://www.bilibili.com/');
    return fetchJsonViaProxy(rawUrl, 'https://www.bilibili.com/', '', '', headers);
  }).then(function (j) {
    var wbi = (j && j.data && j.data.wbi_img) || {};
    var img = wbi.img_key || wbi.img_url || '';
    var sub = wbi.sub_key || wbi.sub_url || '';
    if (!img || !sub) throw new Error('wbi keys missing');
    var orig = img.slice(img.lastIndexOf('/') + 1).split('.')[0] + sub.slice(sub.lastIndexOf('/') + 1).split('.')[0];
    biliWbiCache.key = orig;
    biliWbiCache.mixin = biliMixinKey(orig);
    biliWbiCache.ts = Date.now();
    return biliWbiCache.mixin;
  }).then(function (mixin) {
    biliWbiPending = null;
    return mixin;
  }, function (e) {
    biliWbiPending = null;
    throw e;
  });
  return biliWbiPending;
}
/* 对参数对象做 WBI 签名：返回追加了 wts/w_rid 的完整 query string */
function biliSignParams(params, force) {
  return getBiliMixinKey(force).then(function (mixinKey) {
    var wts = Math.floor(Date.now() / 1000);
    var signed = {};
    Object.keys(params || {}).forEach(function (k) { signed[k] = params[k]; });
    signed.wts = wts;
    var qs = Object.keys(signed).sort().map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(signed[k]);
    }).join('&');
    // B站要求对 value 中的 !'()* 做转义后再计算（标准实现）
    var escaped = qs.replace(/[!'()*]/g, function (c) { return '%' + c.charCodeAt(0).toString(16).toUpperCase(); });
    var wRid = md5hex(escaped + mixinKey);
    return qs + '&w_rid=' + wRid;
  });
}

/* ---------------- 输入解析 / 房间号归一化 ---------------- */
function stripHtmlText(value) {
  return String(value == null ? '' : value)
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, function (_m, hex) {
      var code = parseInt(hex, 16);
      return isFinite(code) ? String.fromCharCode(code) : '';
    })
    .replace(/&#(\d+);/g, function (_m, num) {
      var code = parseInt(num, 10);
      return isFinite(code) ? String.fromCharCode(code) : '';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeCoverUrl(value) {
  var s = String(value || '').trim();
  if (!s) return '';
  if (s.indexOf('//') === 0) return 'https:' + s;
  return /^https?:\/\//i.test(s) ? s : '';
}

function buildQueryString(params) {
  return Object.keys(params || {}).sort().map(function (key) {
    var value = params[key] == null ? '' : params[key];
    return encodeURIComponent(key) + '=' + encodeURIComponent(String(value));
  }).join('&');
}

function parseUrlLoose(raw) {
  var s = String(raw || '').trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) {
    if (/^(?:[\w-]+\.)+(?:com|tv|cn|net)(?:\/|$|\?)/i.test(s)) s = 'https://' + s;
    else return null;
  }
  try { return new URL(s); } catch (e) { return null; }
}

/* 从文本/链接中识别平台；无法识别返回空字符串。 */
function detectPlatformFromInput(raw) {
  var s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s.indexOf('bilibili.com') >= 0 || s.indexOf('b23.tv') >= 0) return 'bilibili';
  if (s.indexOf('douyu.com') >= 0 || s.indexOf('douyucdn.cn') >= 0) return 'douyu';
  if (s.indexOf('huya.com') >= 0) return 'huya';
  if (s.indexOf('douyin.com') >= 0 || s.indexOf('iesdouyin.com') >= 0 ||
      s.indexOf('amemv.com') >= 0 || /webcast\/amemv\/room\/feed/.test(s)) return 'douyin';
  return '';
}

function extractRoomIdFromInput(platform, raw) {
  var s = String(raw || '').trim();
  if (!s) return '';
  if (/^\d+$/.test(s)) return s;
  var u = parseUrlLoose(s);
  if (!u) return '';
  var host = u.hostname.toLowerCase();
  var segments = u.pathname.split('/').filter(Boolean);
  function lastNumericSegment() {
    for (var i = segments.length - 1; i >= 0; i--) {
      if (/^\d+$/.test(segments[i])) return segments[i];
    }
    return '';
  }
  function queryParam(names) {
    for (var i = 0; i < names.length; i++) {
      var value = u.searchParams.get(names[i]);
      if (value && /^\d+$/.test(value)) return value;
    }
    return '';
  }
  if (platform === 'bilibili') {
    if (host.indexOf('bilibili.com') < 0 && host !== 'b23.tv') return '';
    var infoMatch = u.pathname.match(/\/play-?info\/(\d+)/i);
    if (infoMatch) return infoMatch[1];
    return queryParam(['room_id', 'roomid', 'rid']) || lastNumericSegment();
  }
  if (platform === 'douyu') {
    if (host.indexOf('douyu.com') < 0) return '';
    return lastNumericSegment() || queryParam(['rid', 'room_id', 'roomId']);
  }
  if (platform === 'huya') {
    if (host.indexOf('huya.com') < 0) return '';
    return lastNumericSegment() || queryParam(['roomId', 'room_id', 'rid']);
  }
  if (platform === 'douyin') {
    var isDouyinHost = host.indexOf('douyin.com') >= 0 || host.indexOf('amemv.com') >= 0;
    var isFeedPath = /webcast\/amemv\/room\/feed/i.test(u.pathname);
    if (!isDouyinHost && !isFeedPath) return '';
    return queryParam(['room_id', 'roomId', 'rid']) || lastNumericSegment();
  }
  return '';
}

function normalizeRoomId(platform, raw) {
  return extractRoomIdFromInput(platform, raw);
}

/**
 * 统一解析顶部输入框：
 *  - 纯数字 -> 当前平台房间号
 *  - 直播间链接 -> 自动识别平台并提取房间号
 *  - 其它文本 -> 在当前平台搜索
 */
function parseRoomInput(platform, raw) {
  platform = platform || 'bilibili';
  var s = String(raw || '').trim();
  if (!s) return { kind: 'empty', platform: platform };

  var detected = detectPlatformFromInput(s);
  var isUrlLike = /^https?:\/\//i.test(s) ||
    /^(?:[\w-]+\.)+(?:com|tv|cn|net)(?:\/|$|\?)/i.test(s);
  if (detected || isUrlLike) {
    var targetPlatform = detected || platform;
    var roomId = detected ? extractRoomIdFromInput(targetPlatform, s) : '';
    if (roomId) {
      return {
        kind: 'room',
        platform: targetPlatform,
        roomId: roomId,
        detectedPlatform: targetPlatform,
        fromLink: true
      };
    }
    return {
      kind: 'link',
      platform: targetPlatform,
      detectedPlatform: detected || '',
      raw: s
    };
  }

  if (/^\d+$/.test(s)) {
    return { kind: 'room', platform: platform, roomId: s };
  }
  return { kind: 'search', platform: platform, query: s };
}

/* ---------------- 选台 / 搜索通用请求 ---------------- */
function fetchJsonViaProxy(url, referer, origin, userAgent, extraHeaders, timeoutMs, signal) {
  var target = proxied(url, referer, origin, userAgent);
  var options = { cache: 'no-store' };
  if (extraHeaders) options.headers = extraHeaders;
  var timer = null;
  if (signal) {
    options.signal = signal;
  } else if (typeof AbortController !== 'undefined') {
    var controller = new AbortController();
    options.signal = controller.signal;
    timer = setTimeout(function () { controller.abort(); }, parseInt(timeoutMs, 10) || 12000);
  }
  return Promise.resolve().then(function () {
    return fetch(target, options);
  }).then(function (r) {
    if (r && r.ok === false) throw new Error('HTTP ' + r.status);
    return Promise.resolve(r.json()).catch(function () {
      throw new Error('接口返回非 JSON 内容');
    });
  }).then(function (j) {
    if (timer) { clearTimeout(timer); timer = null; }
    return j;
  }, function (e) {
    if (timer) { clearTimeout(timer); timer = null; }
    throw e;
  });
}

function describeFetchError(e) {
  var msg = e && e.message ? e.message : String(e || '');
  if (/abort/i.test(msg)) return '请求超时';
  if (/Failed to fetch|NetworkError|Load failed|fetch failed|ECONNREFUSED|ENOTFOUND/i.test(msg)) {
    return '网络请求失败（请检查网络；跨域受限时在设置中配置本地代理）';
  }
  return msg || '未知错误';
}

/* ---------------- B 站 ---------------- */
var BILI_QN_LABELS = {
  30000: '杜比', 20000: '4K', 15000: '2K', 10000: '原画',
  400: '蓝光', 250: '超清', 150: '高清', 80: '流畅', 60: '450P', 30: '350P'
};

function biliCodecUrls(codec) {
  var out = [];
  var infos = Array.isArray(codec && codec.url_info) ? codec.url_info : [];
  infos.forEach(function (info) {
    if (!info) return;
    var host = info.host || '';
    var base = codec.base_url || '';
    var extra = info.extra || '';
    var url = info.url || '';
    if (!url) {
      if (/^https?:\/\//i.test(base)) url = base + extra;
      else if (host && base) url = host + base + extra;
    } else if (!/^https?:\/\//i.test(url) && host) {
      url = host + url;
    }
    if (url) out.push(url);
  });
  if (!out.length && codec.base_url) out.push(codec.base_url);
  return out;
}

function biliExtractPlayInfo(payload, roomId, requestedQuality) {
  var d = (payload && payload.data) || payload || {};
  var playurl = d.playurl_info && d.playurl_info.playurl;
  var playInfos = (playurl && Array.isArray(playurl.stream) && playurl.stream) ||
    (Array.isArray(d.play_info) ? d.play_info : []);
  if (!playInfos.length) throw new Error('B站未获取到流信息');

  var hasAvc = false;
  playInfos.forEach(function (entry) {
    (entry.format || []).forEach(function (format) {
      (format.codec || []).forEach(function (codec) {
        if (codec && codec.codec_name === 'avc') hasAvc = true;
      });
    });
  });

  var urls = emptyMediaUrls();
  var primaryCodec = null;
  var primaryKind = '';
  var acceptedSet = {};
  var acceptedOrder = [];
  function rememberAcceptedQn(codec) {
    if (!codec || !Array.isArray(codec.accept_qn)) return;
    codec.accept_qn.forEach(function (value) {
      var qn = parseInt(value, 10);
      if (!isFinite(qn) || qn <= 0 || acceptedSet[qn]) return;
      acceptedSet[qn] = true;
      acceptedOrder.push(qn);
    });
  }
  playInfos.forEach(function (entry) {
    (entry.format || []).forEach(function (format) {
      var kind = '';
      if (format.format_name === 'flv') kind = 'flv';
      else if (format.format_name === 'ts' || format.format_name === 'fmp4' || format.format_name === 'm3u8') kind = 'hls';
      if (!kind) return;
      (format.codec || []).forEach(function (codec) {
        if (!codec) return;
        if (hasAvc && codec.codec_name !== 'avc') return;
        rememberAcceptedQn(codec);
        if (!primaryCodec || (kind === 'flv' && primaryKind !== 'flv')) {
          primaryCodec = codec;
          primaryKind = kind;
        }
        biliCodecUrls(codec).forEach(function (url) { addMediaUrl(urls, url, kind); });
      });
    });
  });

  var requested = parseInt(requestedQuality, 10);
  var currentQn = primaryCodec && parseInt(primaryCodec.current_qn, 10);
  var accept = acceptedOrder.slice();
  if (requested > 0 && !accept.length) accept = [requested];

  var descriptions = (playurl && playurl.g_qn_desc) || [];
  var descMap = {};
  var descOrder = [];
  descriptions.forEach(function (item) {
    var qn = parseInt(item && item.qn, 10);
    if (!isFinite(qn) || qn <= 0) return;
    descMap[qn] = String(item.desc || item.media_base_desc && item.media_base_desc.brief_desc && item.media_base_desc.brief_desc.desc || '').trim();
    descOrder.push(qn);
  });

  var qns = accept.length ? accept.slice() : descOrder.slice();
  if (descOrder.length && accept.length) {
    qns = descOrder.filter(function (qn) { return acceptedSet[qn]; });
    accept.forEach(function (qn) {
      if (qns.indexOf(qn) < 0) qns.push(qn);
    });
  }
  if (!qns.length) qns = [10000, 400, 250, 150, 80];
  var qualities = dedupeQualities(qns.map(function (qn) {
    return {
      value: String(qn),
      label: descMap[qn] || BILI_QN_LABELS[qn] || ('清晰度 ' + qn),
      bitrate: qn
    };
  }));

  function findOfferedQn(value) {
    if (!isFinite(value)) return null;
    for (var i = 0; i < qualities.length; i++) {
      if (parseInt(qualities[i].value, 10) === value) return parseInt(qualities[i].value, 10);
    }
    return null;
  }
  // 接口可能因权限或房间限制返回不同于请求档位的实际流。
  var selectedQn = findOfferedQn(currentQn);
  if (selectedQn == null) selectedQn = findOfferedQn(requested);
  if (selectedQn == null && qualities.length) selectedQn = parseInt(qualities[0].value, 10);
  if (!isFinite(selectedQn)) {
    selectedQn = isFinite(currentQn) && currentQn > 0 ? currentQn : (requested > 0 ? requested : 80);
  }

  var roomInfo = d.room_info || {};
  var anchorInfo = d.anchor_info || {};
  var areaInfo = d.area_info || {};
  var isLive = d.live_status != null
    ? Number(d.live_status) === 1
    : (roomInfo.live_status != null ? Number(roomInfo.live_status) === 1 : !!(urls.flv || urls.hls));
  return {
    platform: 'bilibili',
    roomId: roomId,
    title: roomInfo.room_name || d.room_name || d.title || '',
    anchor: (anchorInfo.base_info && anchorInfo.base_info.uname) || d.uname || '',
    area: areaInfo.name || d.area_name || '',
    avatar: normalizeCoverUrl((anchorInfo.base_info && anchorInfo.base_info.face) || d.face || ''),
    online: roomInfo.online != null ? roomInfo.online : (d.online != null ? d.online : ''),
    quality: selectedQn,
    selectedQuality: String(selectedQn),
    qualities: qualities,
    isLive: isLive,
    urls: urls,
    raw: d
  };
}

function biliRoomFromApi(item) {
  if (!item) return null;
  var rawId = item.roomid != null ? item.roomid
    : (item.room_id != null ? item.room_id
    : (item.rid != null ? item.rid
    : (item.roomid_str != null ? item.roomid_str : item.id)));
  var roomId = String(rawId == null ? '' : rawId).replace(/[^\d]/g, '');
  if (!roomId) return null;
  var areas = [];
  var parent = stripHtmlText(item.parent_name || item.parent_area_name || item.area_v2_parent_name || '');
  // 部分接口的 item.area 是数字分区 ID（如 4），不能直接当分区名展示
  var areaText = typeof item.area === 'string' && !/^\d+$/.test(item.area) ? item.area : '';
  var area = stripHtmlText(item.area_name || item.area_v2_name || item.cate_name || areaText || item.areaName || '');
  if (parent && parent !== '全部') areas.push(parent);
  if (area && areas.indexOf(area) < 0) areas.push(area);
  var anchorInfo = item.anchor_info && item.anchor_info.base_info;
  var online = item.online != null ? item.online
    : (item.online_num != null ? item.online_num
    : (item.online_count != null ? item.online_count : ''));
  return {
    platform: 'bilibili',
    roomId: roomId,
    title: stripHtmlText(item.title || item.room_name || item.name || ('直播间 ' + roomId)),
    anchor: stripHtmlText(item.uname || item.anchor || item.anchor_name || item.owner_name ||
      (anchorInfo && anchorInfo.uname) || ''),
    area: areas.join(' · '),
    online: online,
    avatar: normalizeCoverUrl(item.face || item.uface || item.avatar || (anchorInfo && anchorInfo.face) || ''),
    cover: normalizeCoverUrl(item.cover || item.user_cover || item.room_cover ||
      item.cover_url || item.pic || ''),
    live: item.is_live != null ? !!Number(item.is_live)
      : (item.live_status != null ? Number(item.live_status) === 1 : true)
  };
}

function biliParseRoomList(payload) {
  var data = payload && payload.data !== undefined ? payload.data : {};
  var list = [];
  if (Array.isArray(payload)) list = payload;
  else if (Array.isArray(data)) list = data;
  else if (data && typeof data === 'object') {
    if (Array.isArray(data.recommend_room_list)) list = data.recommend_room_list;
    else if (Array.isArray(data.recommend_rooms)) list = data.recommend_rooms;
    else if (Array.isArray(data.list)) list = data.list;
    else if (Array.isArray(data.result)) list = data.result;
    else if (Array.isArray(data.rooms)) list = data.rooms;
    else if (data.result && typeof data.result === 'object') {
      if (Array.isArray(data.result.live_room)) list = data.result.live_room;
      else if (Array.isArray(data.result.live_rooms)) list = data.result.live_rooms;
      else if (Array.isArray(data.result.room)) list = data.result.room;
      else if (Array.isArray(data.result.list)) list = data.result.list;
    } else if (Array.isArray(data.data)) {
      list = data.data;
    }
  }
  var seen = {};
  var rooms = [];
  list.forEach(function (item) {
    var room = biliRoomFromApi(item);
    if (!room || seen[room.roomId]) return;
    seen[room.roomId] = true;
    rooms.push(room);
  });
  return rooms;
}

function biliOnlineScore(value) {
  if (typeof value === 'number') return isFinite(value) ? value : 0;
  var text = String(value == null ? '' : value).replace(/,/g, '').trim();
  if (!text) return 0;
  var wan = text.match(/^([\d.]+)\s*万$/);
  if (wan) return parseFloat(wan[1]) * 10000;
  var num = parseFloat(text);
  return isFinite(num) ? num : 0;
}

function biliSortRoomsByOnline(rooms) {
  return rooms.map(function (room, index) {
    return { room: room, index: index, score: biliOnlineScore(room.online) };
  }).sort(function (a, b) {
    return (b.score - a.score) || (a.index - b.index);
  }).map(function (entry) { return entry.room; });
}

function biliApiError(payload) {
  var code = Number(payload && payload.code);
  var rawMessage = String((payload && (payload.message || payload.msg)) || '').trim();
  var message = rawMessage && rawMessage !== String(payload && payload.code) ? rawMessage : '';
  if (code === -352) {
    message = '风控校验失败' + (message && message !== '风控校验失败' ? '：' + message : '');
  }
  if (!message) message = 'B站接口错误';
  var err = new Error(message + '（code=' + code + '）');
  err.biliCode = code;
  return err;
}

function biliIsHardRiskBlock(err) {
  if (!err) return false;
  if (err.biliCode === -412) return true;
  return /HTTP\s+412\b/i.test(err.message || '');
}

function fetchBiliApi(url, params, referer, options) {
  options = options || {};
  var unsigned = buildQueryString(params);
  function validate(j) {
    if (typeof options.accept === 'function' && options.accept(j)) return j;
    if (j && j.code !== undefined && Number(j.code) !== 0) throw biliApiError(j);
    return j;
  }
  function request(qs) {
    var rawUrl = url + '?' + qs;
    var headers = biliCookieHeaders(rawUrl, referer);
    return fetchJsonViaProxy(rawUrl, referer, '', '', headers).then(validate);
  }
  return getBiliGuestIdentity().then(function () {
    if (options.sign === false) return request(unsigned);
    return biliSignParams(params).catch(function () { return ''; }).then(function (signedQs) {
      if (!signedQs) return request(unsigned);
      return request(signedQs).catch(function (firstError) {
        if (firstError && firstError.biliCode === -352) {
          invalidateBiliMixinKey();
          return biliDelay(180)
            .then(function () { return biliSignParams(params, true); })
            .catch(function () { return ''; })
            .then(function (freshQs) {
              if (!freshQs) return request(unsigned).catch(function () { throw firstError; });
              return request(freshQs).catch(function (freshError) {
                if (biliIsHardRiskBlock(freshError)) throw freshError;
                return request(unsigned).catch(function () { throw freshError; });
              });
            });
        }
        if (biliIsHardRiskBlock(firstError)) throw firstError;
        return request(unsigned).catch(function () { throw firstError; });
      });
    });
  });
}

var BiliAdapter = {
  /**
   * 解析 B 站直播流。
   * cookie（可选）：SESSDATA，用于高清晰度/会员流。
   * quality：10000=原画（默认）, 400=蓝光, 250=超清, 150=高清, 80=流畅
   */
  resolveStream: function (roomId, opts) {
    opts = opts || {};
    var parsedQn = parseInt(opts.quality, 10);
    var qn = isFinite(parsedQn) ? parsedQn : 10000;
    var rawUrl = 'https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo' +
      '?room_id=' + encodeURIComponent(roomId) +
      '&protocol=0,1&format=0,1,2&codec=0,1&qn=' + qn +
      '&platform=web&ptype=8';
    var apiUrl = proxied(rawUrl, 'https://live.bilibili.com/');
    var identity = getBiliGuestIdentity();
    if (typeof window !== 'undefined' && window.LiveHubFullscreen) {
      identity = Promise.race([identity, new Promise(function (resolve) { setTimeout(resolve, 180); })]);
    }
    return identity.then(function () {
      var headers = biliCookieHeaders(rawUrl, 'https://live.bilibili.com/');
      return fetch(apiUrl, { cache: 'no-store', headers: headers });
    })
      .then(function (r) {
        if (r && r.ok === false) throw new Error('B站取流接口 HTTP ' + r.status);
        return r.json();
      })
      .then(function (j) {
        if (j.code !== 0) throw new Error('B站接口返回：' + (j.message || '房间不存在或已下播'));
        return biliExtractPlayInfo(j, roomId, opts.quality);
      });
  },

  getRoomList: function (opts) {
    opts = opts || {};
    var page = Math.max(1, parseInt(opts.page, 10) || 1);
    var listSize = Math.max(1, Math.min(30, parseInt(opts.page_size, 10) || 30));
    var recSize = Math.max(1, Math.min(20, parseInt(opts.page_size, 10) || 20));
    var referer = 'https://live.bilibili.com/';
    var candidates = [
      {
        url: 'https://api.live.bilibili.com/room/v1/Area/getListByAreaID',
        params: { areaId: 0, parent_area_id: 0, sort: 'online', pageSize: listSize, page: page },
        sign: false,
        hotSort: true
      },
      {
        url: 'https://api.live.bilibili.com/xlive/web-interface/v1/webMain/getMoreRecList',
        params: { platform: 'web', page: page, page_size: recSize },
        sign: false
      },
      {
        url: 'https://api.live.bilibili.com/room/v1/area/getRoomList',
        params: { platform: 'web', parent_area_id: 0, area_id: 0, sort_type: 'online', page: page, page_size: listSize },
        sign: false,
        hotSort: true
      },
      {
        url: 'https://api.live.bilibili.com/xlive/web-interface/v1/second/getList',
        params: { platform: 'web', parent_area_id: 0, area_id: 0, sort_type: 'online', page: page },
        hotSort: true
      }
    ];
    var firstError = null;
    var sawResponse = false;
    function tryCandidate(index) {
      if (index >= candidates.length) {
        if (sawResponse) return Promise.resolve({ rooms: [] });
        return Promise.reject(firstError || new Error('无可用列表接口'));
      }
      var candidate = candidates[index];
      return fetchBiliApi(candidate.url, candidate.params, referer, { sign: candidate.sign !== false })
        .then(function (j) {
          sawResponse = true;
          var rooms = biliParseRoomList(j);
          if (rooms.length) {
            if (candidate.hotSort) rooms = biliSortRoomsByOnline(rooms);
            return { rooms: rooms };
          }
          return tryCandidate(index + 1);
        }, function (e) {
          if (!firstError) firstError = e;
          return tryCandidate(index + 1);
        });
    }
    return tryCandidate(0).catch(function (e) {
      throw new Error('B站热门列表加载失败：' + describeFetchError(e));
    });
  },

  searchRooms: function (query, opts) {
    var keyword = String(query || '').trim();
    if (!keyword) return Promise.resolve({ rooms: [] });
    opts = opts || {};
    var page = Math.max(1, parseInt(opts.page, 10) || 1);
    var url = 'https://api.bilibili.com/x/web-interface/search/type';
    return fetchBiliApi(url, {
      context: '',
      search_type: 'live',
      cover_type: 'user_cover',
      order: '',
      keyword: keyword,
      page: page,
      page_size: 20
    }, 'https://search.bilibili.com/').then(function (j) {
      return { rooms: biliParseRoomList(j) };
    }).catch(function (e) {
      throw new Error('B站搜索失败：' + describeFetchError(e));
    });
  },

  fetchRoomMeta: async function (roomId, signal) {
    async function request(path) {
      var url = 'https://api.live.bilibili.com/' + path + '?room_id=' + encodeURIComponent(roomId);
      var referer = 'https://live.bilibili.com/';
      var j = await fetchJsonViaProxy(url, referer, '', '', biliCookieHeaders(url, referer), 6000, signal);
      return j && (j.code == null || Number(j.code) === 0) && j.data || {};
    }
    var data = {};
    try {
      data = await request('xlive/web-room/v1/index/getInfoByRoom');
    } catch (e) {
      if (signal && signal.aborted) throw e;
    }
    var room = data.room_info || data;
    var anchor = (data.anchor_info && data.anchor_info.base_info) || {};
    // 游客请求综合信息可能只返回 -352，此时使用基础房间信息。
    if (!/^[012]$/.test(room.live_status)) {
      room = Object.assign({}, room, await request('room/v1/Room/get_info'));
    }
    return {
      title: room.title || '',
      anchor: anchor.uname || '',
      area: room.area_name || room.parent_area_name || '',
      avatar: normalizeCoverUrl(anchor.face || ''),
      online: room.online != null ? room.online : '',
      cover: normalizeCoverUrl(room.cover || room.user_cover || room.keyframe || ''),
      isLive: /^[012]$/.test(room.live_status) ? Number(room.live_status) === 1 : null
    };
  },

  createDanmuClient: function (roomId, onDanmu, onStatus) {
    return new BiliDanmuClient(roomId, onDanmu, onStatus);
  }
};

/* ---------------- 弹幕通用二进制工具 ---------------- */
function danmuDecompressBytes(value, format) {
  var data = huyaToBytes(value);
  if (typeof DecompressionStream === 'undefined') {
    return Promise.reject(new Error('当前环境不支持 ' + format + ' 解压'));
  }
  if (typeof Blob !== 'undefined' && typeof Response !== 'undefined') {
    try {
      var ds = new DecompressionStream(format);
      var streamed = new Blob([data]).stream().pipeThrough(ds);
      return new Response(streamed).arrayBuffer().then(function (buffer) {
        return new Uint8Array(buffer);
      });
    } catch (e) { /* 回退到手写读写循环 */ }
  }
  return new Promise(function (resolve, reject) {
    var decompressor;
    try { decompressor = new DecompressionStream(format); } catch (e) { reject(e); return; }
    var writer = decompressor.writable.getWriter();
    var reader = decompressor.readable.getReader();
    var chunks = [];
    var total = 0;
    function pump() {
      return reader.read().then(function (part) {
        if (part.done) return;
        chunks.push(part.value);
        total += part.value.length;
        return pump();
      });
    }
    Promise.all([
      writer.write(data).then(function () { return writer.close(); }),
      pump()
    ]).then(function () {
      var out = new Uint8Array(total);
      var pos = 0;
      chunks.forEach(function (chunk) { out.set(chunk, pos); pos += chunk.length; });
      resolve(out);
    }, reject);
  });
}

/* ---------------- B 站弹幕（二进制大端帧） ---------------- */
function biliEncodePacket(operation, payload, protover, sequenceId) {
  var body = typeof payload === 'string' ? huyaUtf8Encode(payload) : huyaToBytes(payload);
  var headerLen = 16;
  var total = headerLen + body.length;
  var out = new Uint8Array(total);
  var dv = new DataView(out.buffer);
  dv.setUint32(0, total, false);
  dv.setUint16(4, headerLen, false);
  dv.setUint16(6, protover == null ? 0 : protover, false);
  dv.setUint32(8, operation || 0, false);
  dv.setUint32(12, sequenceId == null ? 0 : sequenceId, false);
  out.set(body, headerLen);
  return out;
}

function biliDecodePackets(value) {
  var bytes = huyaToBytes(value);
  var packets = [];
  var offset = 0;
  var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (bytes.length - offset >= 16) {
    var packetLen = view.getUint32(offset, false);
    if (packetLen < 16 || packetLen > 16 * 1024 * 1024) break;
    if (bytes.length - offset < packetLen) break;
    var headerLen = view.getUint16(offset + 4, false);
    if (headerLen < 16 || headerLen > packetLen) break;
    packets.push({
      packetLen: packetLen,
      headerLen: headerLen,
      protoVer: view.getUint16(offset + 6, false),
      operation: view.getUint32(offset + 8, false),
      sequenceId: view.getUint32(offset + 12, false),
      body: bytes.slice(offset + headerLen, offset + packetLen)
    });
    offset += packetLen;
  }
  return { packets: packets, remaining: bytes.slice(offset) };
}

// 仅使用平台明确给出的金额。礼物数量、免费道具和广播均不换算人民币。
function specialChat(kind, user, text, eventId, price) {
  if (typeof text !== 'string' || !text.trim()) return null;
  return { special: kind, user: String(user || '').slice(0, 64),
    text: text.trim().slice(0, 500), eventId: String(eventId === '0' ? '' : eventId || '').slice(0, 100),
    price: price || '' };
}

function giftText(name, count) {
  var n = Number(count);
  return '送出' + String(name || '礼物').slice(0, 48) +
    (Number.isSafeInteger(n) && n > 0 ? ' × ' + n : '');
}

function biliParseDanmuJson(obj) {
  if (obj && (obj.cmd === 'SUPER_CHAT_MESSAGE' || obj.cmd === 'SUPER_CHAT_MESSAGE_JPN')) {
    var sc = obj.data || {};
    var message = specialChat('paid', sc.user_info && sc.user_info.uname, sc.message, sc.id_str || sc.id,
      Number.isFinite(+sc.price) && +sc.price > 0 ? '¥' + Number(sc.price) : '');
    if (!message) return null;
    // B 站时间戳和持续时长均以秒为单位，重连时保留原截止时间。
    var end = Number(sc.end_time), start = Number(sc.start_time), seconds = Number(sc.time);
    if (Number.isFinite(end) && end > 0) message.expiresAt = end * 1000;
    else if (Number.isFinite(seconds) && seconds > 0) {
      message.expiresAt = (Number.isFinite(start) && start > 0 ? start * 1000 : Date.now()) + seconds * 1000;
    }
    return message;
  }
  if (obj && obj.cmd === 'SEND_GIFT') {
    var gift = obj.data || {};
    if (!gift.uname || !gift.giftName) return null;
    return specialChat('gift', gift.uname, giftText(gift.giftName, gift.num), gift.tid);
  }
  if (!obj || typeof obj.cmd !== 'string' || obj.cmd.indexOf('DANMU_MSG') !== 0) return null;
  var info = obj.info;
  if (!Array.isArray(info) || info.length < 2) return null;
  var text = info[1] == null ? '' : String(info[1]);
  if (!text) return null;
  var meta = Array.isArray(info[0]) ? info[0] : [];
  var userBlock = Array.isArray(info[2]) ? info[2] : [];
  var colorRaw = meta[3];
  var color = parseInt(colorRaw, 10);
  if (!isFinite(color)) color = undefined;
  var mode = parseInt(meta[1], 10);
  if (!isFinite(mode)) mode = 0;
  return {
    user: String(userBlock[1] || userBlock[0] || ''),
    text: text,
    color: color,
    mode: mode,
    ts: meta[4] != null ? meta[4] : undefined
  };
}

function biliParseDanmuPacket(packet) {
  if (!packet || typeof packet !== 'object' || packet.operation !== 5) return null;
  var raw = typeof packet.body === 'string' ? packet.body : huyaUtf8Decode(packet.body);
  raw = String(raw || '').replace(/\u0000+$/g, '').trim();
  if (!raw) return null;
  try { return biliParseDanmuJson(JSON.parse(raw)); } catch (e) { return null; }
}

/* B 站弹幕客户端：getDanmuInfo(WBI) -> 二进制 WebSocket
 *  - 16 字节大端帧头，认证 op=7 / 心跳 op=2 / 通知 op=5；
 *  - 兼容服务端 protover=2 的 zlib 子包（DecompressionStream('deflate')）；
 *  - 连接超时、指数退避重连、60s 死链检测。 */
function BiliDanmuClient(roomId, onDanmu, onStatus) {
  this.roomId = roomId;
  this.onDanmu = onDanmu;
  this.onStatus = typeof onStatus === 'function' ? onStatus : null;
  this.ws = null;
  this.heartbeat = null;
  this.closed = false;
  this.retries = 0;
  this.connectTimer = null;
  this.watchdog = null;
  this.reconnectTimer = null;
  this.pending = new Uint8Array(0);
  this.sequence = 0;
  this.connecting = false;
  this.wsHost = '';
  this.warnedDecode = false;
  this.warnedProtoVersions = {};
}
BiliDanmuClient.prototype._emitStatus = function (status, detail) {
  if (status !== 'closed' && this.closed) return;
  if (this.onStatus) { try { this.onStatus(status, detail || ''); } catch (e) { /* ignore */ } }
};
BiliDanmuClient.prototype._emitDanmu = function (msg) {
  if (this.closed || !msg || !this.onDanmu) return;
  try { this.onDanmu(msg); } catch (e) { /* ignore */ }
};
BiliDanmuClient.prototype._fetchServer = function () {
  var self = this;
  var id = String(this.roomId);
  var baseUrl = 'https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo';
  return fetchBiliApi(baseUrl, { id: id, type: 0 }, 'https://live.bilibili.com/', {
    accept: function (j) {
      var data = (j && j.data) || {};
      return !!(data.host_list && data.host_list.length);
    }
  })
    .then(function (j) {
      var data = (j && j.data) || {};
      var hosts = Array.isArray(data.host_list) ? data.host_list : [];
      var chosen = hosts.length ? hosts[self.retries % hosts.length] : {};
      var fallbackReason = '';
      if (!hosts.length || !data.token) {
        fallbackReason = '弹幕服务器信息不完整（' +
          (!hosts.length ? '缺少 host_list' : '缺少 token') + '），已回退备用网关';
      }
      return {
        host: chosen.host || 'broadcastlive.hdslb.com',
        wssPort: parseInt(chosen.wss_port, 10) || parseInt(chosen.port, 10) || 2244,
        token: data.token || '',
        uid: data.uid || 0,
        fallbackReason: fallbackReason
      };
    })
    .catch(function (e) {
      return {
        host: 'broadcastlive.hdslb.com',
        wssPort: 2244,
        token: '',
        uid: 0,
        fallbackReason: '获取弹幕服务器信息失败（' + ((e && e.message) || '未知原因') + '），已回退备用网关'
      };
    });
};
BiliDanmuClient.prototype.start = function () {
  var self = this;
  if (this.closed || this.connecting) return;
  this.connecting = true;
  this._emitStatus('connecting');
  this._fetchServer().then(function (info) {
    self.connecting = false;
    if (self.closed) return;
    if (info && info.fallbackReason) self._emitStatus('connecting', info.fallbackReason);
    self._connect(info);
  }).catch(function (e) {
    self.connecting = false;
    if (!self.closed) self._scheduleReconnect('获取弹幕信息失败：' + ((e && e.message) || e));
  });
};
BiliDanmuClient.prototype._connect = function (info) {
  var self = this;
  if (this.closed) return;
  this.wsHost = info.host + ':' + info.wssPort;
  try {
    this.ws = new WebSocket(wsProxied('wss://' + info.host + ':' + info.wssPort + '/sub'));
  } catch (e) { this._scheduleReconnect('创建 WebSocket 失败'); return; }
  this.ws.binaryType = 'arraybuffer';

  this.connectTimer = setTimeout(function () {
    self.connectTimer = null;
    try { self.ws && self.ws.close(); } catch (e) {}
    self._scheduleReconnect('弹幕连接超时');
  }, 10000);

  this.ws.onopen = function () {
    clearTimeout(self.connectTimer);
    self.connectTimer = null;
    self.retries = 0;
    self.pending = new Uint8Array(0);
    self.warnedDecode = false;
    self.warnedProtoVersions = {};
    self._emitStatus('connected');
    var auth = {
      uid: Number(info.uid) || 0,
      roomid: Number(self.roomId) || 0,
      protover: 2,
      platform: 'web',
      type: 2,
      key: String(info.token || '')
    };
    self._sendPacket(7, JSON.stringify(auth), 1);
    clearInterval(self.heartbeat);
    self.heartbeat = setInterval(function () {
      if (self.ws && self.ws.readyState === 1) self._sendPacket(2, new Uint8Array(0), 1);
    }, 30000);
    self._armWatchdog();
  };
  this.ws.onmessage = function (ev) {
    self._armWatchdog();
    self._handleMessage(ev && ev.data);
  };
  this.ws.onerror = function () {
    self._emitStatus('error', '弹幕 WebSocket 连接失败（' + (self.wsHost || '未知网关') + '）');
  };
  this.ws.onclose = function (ev) {
    clearTimeout(self.connectTimer);
    self.connectTimer = null;
    clearInterval(self.heartbeat);
    self.heartbeat = null;
    clearTimeout(self.watchdog);
    self.watchdog = null;
    self.ws = null;
    if (!self.closed) {
      var detail = 'WebSocket 已断开' +
        (ev && ev.code ? '（code=' + ev.code + (ev.reason ? '，' + ev.reason : '') + '）' : '');
      self._scheduleReconnect(detail);
    }
  };
};
BiliDanmuClient.prototype._handleMessage = function (data) {
  var self = this;
  if (typeof data === 'string') {
    try {
      var msg = biliParseDanmuJson(JSON.parse(data));
      if (msg) this._emitDanmu(msg);
    } catch (e) { /* ignore */ }
    return;
  }
  if (data && typeof data.arrayBuffer === 'function') {
    data.arrayBuffer().then(function (buffer) {
      if (!self.closed) self._handleBytes(new Uint8Array(buffer));
    }, function () {});
    return;
  }
  this._handleBytes(huyaToBytes(data));
};
BiliDanmuClient.prototype._handleBytes = function (bytes) {
  var self = this;
  if (!bytes || !bytes.length) return;
  var combined = new Uint8Array(this.pending.length + bytes.length);
  combined.set(this.pending, 0);
  combined.set(bytes, this.pending.length);
  var decoded = biliDecodePackets(combined);
  this.pending = decoded.remaining;
  var chain = Promise.resolve();
  decoded.packets.forEach(function (packet) {
    chain = chain.then(function () { return self._processPacket(packet); }).catch(function () {});
  });
};
BiliDanmuClient.prototype._processPacket = function (packet) {
  var self = this;
  if (!packet) return Promise.resolve();
  if (packet.operation === 8) {
    var rawReply = '';
    try {
      rawReply = huyaUtf8Decode(packet.body || new Uint8Array(0)).replace(/\u0000+$/g, '').trim();
    } catch (e) { /* ignore */ }
    var reply = null;
    try { reply = rawReply ? JSON.parse(rawReply) : null; } catch (e) { /* ignore */ }
    if (reply && reply.code !== undefined && Number(reply.code) !== 0) {
      this._emitStatus('error', '弹幕认证失败（code=' + reply.code + '）');
    }
    return Promise.resolve();
  }
  if (packet.operation !== 5) return Promise.resolve();
  if (packet.protoVer === 0) {
    var msg = biliParseDanmuPacket(packet);
    if (msg) this._emitDanmu(msg);
    return Promise.resolve();
  }
  if (packet.protoVer === 2) {
    return danmuDecompressBytes(packet.body, 'deflate').then(function (inflated) {
      if (self.closed) return;
      var inner = biliDecodePackets(inflated).packets;
      var chain = Promise.resolve();
      inner.forEach(function (child) {
        chain = chain.then(function () { return self._processPacket(child); });
      });
      return chain;
    }).catch(function (e) {
      if (self.closed || self.warnedDecode) return;
      self.warnedDecode = true;
      self._emitStatus('decoding', '弹幕解压失败：' + ((e && e.message) || e));
    });
  }
  if (!this.warnedProtoVersions[packet.protoVer]) {
    this.warnedProtoVersions[packet.protoVer] = true;
    this._emitStatus('decoding', '收到未知弹幕协议版本 protoVer=' + packet.protoVer);
  }
  return Promise.resolve();
};
BiliDanmuClient.prototype._sendPacket = function (operation, payload, protover) {
  if (!this.ws || this.ws.readyState !== 1) return false;
  this.sequence = (this.sequence + 1) >>> 0;
  try {
    this.ws.send(biliEncodePacket(operation, payload, protover, this.sequence));
    return true;
  } catch (e) { return false; }
};
BiliDanmuClient.prototype._scheduleReconnect = function (detail) {
  var self = this;
  if (this.closed || this.reconnectTimer) return;
  this._emitStatus('reconnecting', detail || '');
  var delay = Math.min(2000 * Math.pow(2, this.retries), 60000);
  this.retries++;
  this.reconnectTimer = setTimeout(function () {
    self.reconnectTimer = null;
    if (!self.closed) self.start();
  }, delay);
};
BiliDanmuClient.prototype._armWatchdog = function () {
  var self = this;
  clearTimeout(this.watchdog);
  this.watchdog = setTimeout(function () {
    self.watchdog = null;
    try { self.ws && self.ws.close(); } catch (e) {}
    self._scheduleReconnect('60 秒未收到弹幕消息');
  }, 60000);
};
BiliDanmuClient.prototype.stop = function () {
  var wasClosed = this.closed;
  this.closed = true;
  this.connecting = false;
  clearInterval(this.heartbeat);
  clearTimeout(this.connectTimer);
  clearTimeout(this.watchdog);
  clearTimeout(this.reconnectTimer);
  this.heartbeat = null;
  this.connectTimer = null;
  this.watchdog = null;
  this.reconnectTimer = null;
  if (this.ws) {
    this.ws.onopen = null;
    this.ws.onmessage = null;
    this.ws.onerror = null;
    this.ws.onclose = null;
    try { this.ws.close(); } catch (e) {}
    this.ws = null;
  }
  if (!wasClosed) this._emitStatus('closed');
};
BiliDanmuClient.prototype.close = BiliDanmuClient.prototype.stop;

/* ---------------- 斗鱼 ---------------- */
function douyuGetDid() {
  var stored = '';
  try { stored = String(localStorage.getItem('livehub_douyu_did') || '').trim(); } catch (e) { /* 无本地存储 */ }
  if (/^[0-9a-f]{32}$/i.test(stored)) return stored.toLowerCase();
  var value = '';
  for (var i = 0; i < 32; i++) value += Math.floor(Math.random() * 16).toString(16);
  try { localStorage.setItem('livehub_douyu_did', value); } catch (e2) { /* 忽略持久化失败 */ }
  return value;
}
var douyuEncryptionCache = null;

function douyuComputeAuth(roomId, ts, key, randStr, encTime, isSpecial) {
  var rounds = parseInt(encTime, 10);
  if (!isFinite(rounds) || rounds < 1) throw new Error('斗鱼签名轮数无效');
  if (rounds > 4096) throw new Error('斗鱼签名轮数过大');
  var suffix = Number(isSpecial) === 1 ? '' : String(roomId) + String(ts);
  var value = String(randStr || '');
  var secret = String(key || '');
  for (var i = 0; i < rounds; i++) value = md5hex(value + secret);
  return md5hex(value + secret + suffix);
}

function douyuFormEncode(fields) {
  return Object.keys(fields).map(function (key) {
    var value = fields[key] == null ? '' : String(fields[key]);
    return value === '' ? encodeURIComponent(key) :
      encodeURIComponent(key) + '=' + encodeURIComponent(value);
  }).join('&');
}

function douyuBuildPlayForm(roomId, ts, enc, did, rate, cdn) {
  enc = enc || {};
  return douyuFormEncode({
    enc_data: enc.enc_data || '',
    tt: ts,
    did: did || douyuGetDid(),
    auth: douyuComputeAuth(roomId, ts, enc.key, enc.rand_str, enc.enc_time, enc.is_special),
    cdn: cdn || '',
    rate: rate,
    hevc: 0,
    fa: 0,
    ive: 0,
    ver: 'Douyu_new',
    iar: 0
  });
}

function douyuEncryptionUsable(enc, nowSec) {
  if (!enc) return false;
  var rounds = parseInt(enc.enc_time, 10);
  if (!enc.key || !enc.rand_str || !enc.enc_data || !isFinite(rounds) || rounds < 1 || rounds > 4096) return false;
  var expireAt = parseInt(enc.expire_at, 10);
  if (isFinite(expireAt) && expireAt > 0 && expireAt <= nowSec + 30) return false;
  return true;
}

function douyuRequestEncryption(did) {
  var url = 'https://www.douyu.com/wgapi/livenc/liveweb/websec/getEncryption?did=' + encodeURIComponent(did);
  return fetch(proxied(url, 'https://www.douyu.com/'), {
    cache: 'no-store',
    headers: { 'X-LiveHub-Cookie': 'dy_did=' + did + '; acf_did=' + did }
  }).then(function (r) {
    if (!r.ok) throw new Error('斗鱼签名接口 HTTP ' + r.status);
    var dateText = r.headers && r.headers.get ? r.headers.get('date') : '';
    var serverTs = dateText ? Math.floor(Date.parse(dateText) / 1000) : NaN;
    var localTs = Math.floor(Date.now() / 1000);
    if (!isFinite(serverTs) || serverTs <= 0) serverTs = localTs;
    return r.json().then(function (j) {
      if (!j || (j.error != null && Number(j.error) !== 0) || !j.data) {
        throw new Error((j && j.msg) || '斗鱼签名接口未返回参数');
      }
      if (!douyuEncryptionUsable(j.data, serverTs)) throw new Error('斗鱼签名参数无效或已过期');
      return { descriptor: j.data, clockOffset: serverTs - localTs };
    });
  });
}

function douyuGetEncryption(force) {
  var nowMs = Date.now();
  var localTs = Math.floor(nowMs / 1000);
  var did = douyuGetDid();
  if (!force && douyuEncryptionCache && douyuEncryptionCache.did === did &&
      nowMs - douyuEncryptionCache.fetchedAt < 5 * 60 * 1000) {
    var cachedTs = localTs + douyuEncryptionCache.clockOffset;
    if (douyuEncryptionUsable(douyuEncryptionCache.descriptor, cachedTs)) {
      return Promise.resolve({ descriptor: douyuEncryptionCache.descriptor, ts: cachedTs });
    }
  }
  return douyuRequestEncryption(did).then(function (result) {
    douyuEncryptionCache = {
      did: did,
      descriptor: result.descriptor,
      clockOffset: result.clockOffset,
      fetchedAt: Date.now()
    };
    return {
      descriptor: result.descriptor,
      ts: Math.floor(Date.now() / 1000) + result.clockOffset
    };
  });
}

function douyuSignedPlayRequest(roomId, rate, cdn, encryption, did) {
  var url = 'https://www.douyu.com/lapi/live/getH5PlayV1/' + encodeURIComponent(roomId);
  var body = douyuBuildPlayForm(roomId, encryption.ts, encryption.descriptor, did, rate, cdn);
  return fetch(proxied(url, 'https://www.douyu.com/' + encodeURIComponent(roomId), 'https://www.douyu.com'), {
    method: 'POST',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-LiveHub-Cookie': 'dy_did=' + did + '; acf_did=' + did
    },
    body: body
  }).then(function (r) {
    if (!r.ok) throw new Error('斗鱼取流接口 HTTP ' + r.status);
    return r.json();
  }).then(function (j) {
    if (!j || (j.error != null && Number(j.error) !== 0) || !j.data) {
      throw new Error((j && j.msg) || '斗鱼未返回流信息');
    }
    return j;
  });
}

function douyuExtractStream(payload, roomId, meta, requestedQuality) {
  meta = meta || {};
  var root = (payload && payload.data) || payload || {};
  var sd = root.stream || root.data || root;
  if (sd && sd.stream && typeof sd.stream === 'object') sd = sd.stream;

  var urls = emptyMediaUrls();
  addMediaUrls(urls, sd.flvUrl, 'flv');
  addMediaUrls(urls, sd.flv_url, 'flv');
  addMediaUrls(urls, sd.flv_mul, 'flv');
  addMediaUrls(urls, sd.flv_url_map, 'flv');
  addMediaUrls(urls, sd.hlsUrl, 'hls');
  addMediaUrls(urls, sd.hls_url, 'hls');
  addMediaUrls(urls, sd.hls_mul, 'hls');
  addMediaUrls(urls, sd.hls_url_map, 'hls');
  var rtmpUrl = sd.rtmp_url || sd.rtmpUrl || '';
  var rtmpLive = sd.rtmp_live || sd.rtmpLive || '';
  if (rtmpUrl && rtmpLive) {
    var mediaUrl = /^https?:\/\//i.test(rtmpLive) ? rtmpLive :
      String(rtmpUrl).replace(/\/+$/, '') + '/' + String(rtmpLive).replace(/^\/+/, '');
    mediaUrl = mediaUrl.replace(/&amp;/g, '&');
    var mediaKind = '';
    try {
      var mediaPath = new URL(mediaUrl).pathname.toLowerCase();
      if (/\.m3u8$/.test(mediaPath)) mediaKind = 'hls';
      else if (/\.flv$/.test(mediaPath)) mediaKind = 'flv';
    } catch (e) { /* 根据后缀兜底 */ }
    if (!mediaKind) mediaKind = /m3u8/i.test(mediaUrl) ? 'hls' : 'flv';
    addMediaUrl(urls, mediaUrl, mediaKind);
  }

  var rateSources = sd.multirates || root.multirates || sd.rates || root.rates ||
    sd.rate_list || root.rate_list || [];
  if (!Array.isArray(rateSources)) rateSources = [];
  var qualities = dedupeQualities(rateSources.map(function (item) {
    if (!item) return null;
    var rate = parseInt(item.rate != null ? item.rate : (item.iBitRate != null ? item.iBitRate : item.bitRate), 10);
    if (!isFinite(rate)) return null;
    var name = String(item.name || item.rate_name || item.desc || '').trim();
    return { value: String(rate), label: name || (rate === 0 ? '原画' : ('码率 ' + rate)), bitrate: rate };
  }));

  var requested = parseInt(requestedQuality, 10);
  if (!qualities.length) {
    var fallbackRate = parseInt(sd.rate != null ? sd.rate : root.rate, 10);
    if (!isFinite(fallbackRate)) fallbackRate = isFinite(requested) && requested >= 0 ? requested : 0;
    var fallbackQuality = {
      value: String(fallbackRate),
      label: fallbackRate === 0 ? '原画' : ('码率 ' + fallbackRate),
      bitrate: fallbackRate
    };
    qualities.push(fallbackQuality);
  }
  var selected = selectQuality(qualities, requestedQuality) || qualities[0];

  var roomPlan = meta.roomPlan || meta.room_plan || {};
  var rts = roomPlan.rtsInfo || roomPlan.rts_info || {};
  if (rts.url && /\.m3u8(?:\?|$)/i.test(rts.url)) addMediaUrl(urls, rts.url, 'hls');

  var isLive = true;
  if (sd.streamStatus != null) isLive = Number(sd.streamStatus) === 1;
  var showStatus = meta.showStatus != null ? meta.showStatus : meta.show_status;
  if (showStatus != null && Number(showStatus) !== 1) isLive = false;
  return {
    platform: 'douyu',
    roomId: roomId,
    title: meta.roomName || meta.room_name || meta.title || '',
    anchor: meta.nickname || meta.nick_name || meta.anchor || '',
    area: meta.categoryName || meta.cate_name || meta.area || '',
    avatar: normalizeCoverUrl(meta.avatar || ''),
    online: meta.online != null ? meta.online : '',
    quality: selected ? selected.bitrate : -1,
    selectedQuality: selected ? selected.value : '',
    qualities: qualities,
    isLive: isLive,
    urls: urls,
    raw: payload
  };
}

function douyuFetchRoomInfo(roomId, signal) {
  var betardUrl = 'https://www.douyu.com/betard/' + encodeURIComponent(roomId);
  return fetch(proxied(betardUrl, 'https://www.douyu.com/'), { cache: 'no-store', signal: signal })
    .then(function (r) {
      if (r && r.ok === false) throw new Error('斗鱼房间接口 HTTP ' + r.status);
      return r.json();
    })
    .then(function (j) {
      var room = (j && (j.room || j.data || j)) || {};
      if (!room || (!room.room_id && !room.room_name && !room.nickname)) throw new Error('empty room info');
      return {
        roomId: room.room_id || room.roomId || roomId,
        nickname: room.nickname || room.nick_name || '',
        roomName: room.room_name || room.roomName || '',
        categoryName: room.cate_name || room.categoryName || '',
        avatar: normalizeCoverUrl(room.avatar_mid || room.avatar_small || room.avatar || room.owner_avatar || ''),
        online: (room.room_biz_all && room.room_biz_all.hot != null) ? room.room_biz_all.hot
          : (room.online != null ? room.online : (room.hn != null ? room.hn : '')),
        roomPlan: room.roomPlan || room.room_plan || {},
        showStatus: room.show_status != null ? room.show_status : (room.showStatus != null ? room.showStatus : room.isLive)
      };
    })
    .catch(function (err) {
      if (signal && signal.aborted) throw err;
      var infoUrl = 'https://m.douyu.com/api/room/baseinfo?roomId=' + encodeURIComponent(roomId);
      return fetch(proxied(infoUrl, 'https://www.douyu.com/'), { cache: 'no-store', signal: signal })
        .then(function (r) {
          if (r && r.ok === false) throw new Error('斗鱼备用房间接口 HTTP ' + r.status);
          return r.json();
        })
        .then(function (j) {
          if (j && j.error != null && Number(j.error) !== 0) throw new Error(j.msg || ('error ' + j.error));
          var room = (j && j.data && j.data.data) || (j && j.data) || {};
          if (!room || (!room.nickname && !room.roomName && !room.roomId && !room.room_name)) throw new Error('empty room info');
          return {
            roomId: room.room_id || room.roomId || roomId,
            nickname: room.nickname || room.nick_name || '',
            roomName: room.room_name || room.roomName || '',
            categoryName: room.cate_name || room.categoryName || '',
            avatar: normalizeCoverUrl(room.avatar_mid || room.avatar_small || room.avatar || room.owner_avatar || ''),
            online: room.hn != null ? room.hn : (room.online != null ? room.online : (room.hot != null ? room.hot : '')),
            roomPlan: room.roomPlan || room.room_plan || {},
            showStatus: room.show_status != null ? room.show_status : (room.showStatus != null ? room.showStatus : room.isLive)
          };
        });
    });
}

function douyuResolveFromSigned(roomId, meta, requestedRate) {
  var did = douyuGetDid();
  var rate = isFinite(requestedRate) ? requestedRate : -1;
  return douyuGetEncryption(false).then(function (encryption) {
    return douyuSignedPlayRequest(roomId, rate, '', encryption, did).then(function (initial) {
      var info = douyuExtractStream(initial, roomId, meta, rate >= 0 ? rate : undefined);
      var rawCdns = (initial.data && Array.isArray(initial.data.cdnsWithName)) ? initial.data.cdnsWithName : [];
      var selectedCdn = String(initial.data.selected_cdn || initial.data.rtmp_cdn || '');
      var hasInitialUrl = !!(info.urls.flv || info.urls.hls);
      var cdns = [];
      rawCdns.forEach(function (item) {
        var code = item && (item.cdn || item.code || item.name);
        if (!code) return;
        code = String(code).trim();
        if (!code || cdns.indexOf(code) >= 0 || cdns.length >= 4) return;
        if (hasInitialUrl && selectedCdn && code === selectedCdn) return;
        cdns.push(code);
      });
      return Promise.all(cdns.map(function (cdn) {
        return douyuSignedPlayRequest(roomId, rate, cdn, encryption, did).then(function (payload) {
          return douyuExtractStream(payload, roomId, meta, rate >= 0 ? rate : undefined);
        }).catch(function () { return null; });
      })).then(function (extras) {
        extras.forEach(function (extra) {
          if (!extra) return;
          addMediaUrls(info.urls, extra.urls.flvCandidates, 'flv');
          addMediaUrls(info.urls, extra.urls.hlsCandidates, 'hls');
        });
        if (!info.urls.flv && !info.urls.hls) throw new Error('斗鱼签名接口未返回可播放地址');
        return info;
      });
    });
  });
}

function douyuResolveFromRateApi(roomId, meta, requestedRate) {
  var streamUrl = 'https://m.douyu.com/api/room/stream/rate?roomId=' +
    encodeURIComponent(roomId) + '&rate=' + requestedRate;
  return fetch(proxied(streamUrl, 'https://www.douyu.com/'), { cache: 'no-store' })
    .then(function (r) {
      if (r && r.ok === false) throw new Error('斗鱼备用取流接口 HTTP ' + r.status);
      return r.json();
    })
    .then(function (sj) {
      if (sj && sj.error != null && Number(sj.error) !== 0) {
        throw new Error(sj.msg || ('error ' + sj.error));
      }
      var info = douyuExtractStream(sj, roomId, meta, requestedRate >= 0 ? requestedRate : undefined);
      if (!info.urls.flv && !info.urls.hls) throw new Error('斗鱼备用接口未返回可播放地址');
      return info;
    });
}

function douyuRoomFromApi(item) {
  if (!item) return null;
  var rawId = item.rid != null ? item.rid
    : (item.roomId != null ? item.roomId
    : (item.room_id != null ? item.room_id : item.id));
  var roomId = String(rawId == null ? '' : rawId).replace(/[^\d]/g, '');
  if (!roomId) return null;
  return {
    platform: 'douyu',
    roomId: roomId,
    title: stripHtmlText(item.roomName || item.rn || item.title || item.name || ('直播间 ' + roomId)),
    anchor: stripHtmlText(item.nickName || item.nickname || item.nn || item.anchor || ''),
    area: stripHtmlText(item.cateName || item.c2name || item.gameName || (/^https?:/i.test(String(item.area || '')) ? '' : item.area) || ''),
    online: item.hot != null ? item.hot : (item.ol != null ? item.ol : (item.online != null ? item.online : '')),
    avatar: normalizeCoverUrl(item.avatar || item.av || item.owner_avatar || ''),
    cover: normalizeCoverUrl(item.roomSrc || item.rs16 || item.rs1 || item.cover || item.pic || item.avatar || item.av || ''),
    live: item.isLive != null ? !!Number(item.isLive)
      : (item.showStatus != null ? Number(item.showStatus) === 1 : true)
  };
}

function douyuParseRoomList(payload) {
  var data = (payload && (payload.data || payload)) || {};
  var list = Array.isArray(data.rl) ? data.rl
    : Array.isArray(data.relateShow) ? data.relateShow
    : Array.isArray(data.roomList) ? data.roomList
    : Array.isArray(data.list) ? data.list
    : Array.isArray(data.rooms) ? data.rooms : [];
  var seen = {};
  var rooms = [];
  list.forEach(function (item) {
    var room = douyuRoomFromApi(item);
    if (!room || room.live === false || seen[room.roomId]) return;
    seen[room.roomId] = true;
    rooms.push(room);
  });
  return rooms;
}

var DouyuAdapter = {
  /**
   * 解析斗鱼流：
   *  1) 房间信息 -> 拿到 room_id / nickname / 分区
   *  2) 通过 rate 接口取流；兼容 flvUrl/hlsUrl、*_mul 与 multirates 响应
   */
  resolveStream: function (roomId, opts) {
    opts = opts || {};
    var requestedRate = parseInt(opts.quality, 10);
    if (!isFinite(requestedRate)) requestedRate = -1;
    return douyuFetchRoomInfo(roomId).then(function (data) {
      if (data.showStatus != null && Number(data.showStatus) === 0) {
        throw new Error('直播间未开播');
      }
      var realRoomId = String(data.roomId || roomId).replace(/\D/g, '') || roomId;
      return douyuResolveFromSigned(realRoomId, data, requestedRate).catch(function (signedError) {
        return douyuResolveFromRateApi(realRoomId, data, requestedRate).catch(function (fallbackError) {
          throw new Error('签名接口：' + signedError.message + '；备用接口：' + fallbackError.message);
        });
      });
    }).catch(function (e) {
      throw new Error('斗鱼取流失败：' + (e.message || ('房间 ' + roomId + ' 可能不存在或接口受限')));
    });
  },

  getRoomList: function (opts) {
    opts = opts || {};
    var page = Math.max(1, parseInt(opts.page, 10) || 1);
    var url = 'https://www.douyu.com/japi/weblist/apinc/allpage/6/' + page;
    return fetchJsonViaProxy(url, 'https://www.douyu.com/').then(function (j) {
      if (j && j.error !== undefined && Number(j.error) !== 0) {
        throw new Error(j.msg || ('斗鱼接口错误 ' + j.error));
      }
      return { rooms: douyuParseRoomList(j) };
    }).catch(function (e) {
      throw new Error('斗鱼热门列表加载失败：' + describeFetchError(e));
    });
  },

  searchRooms: function (query, opts) {
    var keyword = String(query || '').trim();
    if (!keyword) return Promise.resolve({ rooms: [] });
    opts = opts || {};
    var page = Math.max(1, parseInt(opts.page, 10) || 1);
    var url = 'https://www.douyu.com/japi/search/api/searchShow?kw=' +
      encodeURIComponent(keyword) + '&page=' + page + '&pageSize=20';
    return fetchJsonViaProxy(url, 'https://www.douyu.com/search/').then(function (j) {
      if (j && j.error !== undefined && Number(j.error) !== 0) {
        throw new Error(j.msg || ('斗鱼接口错误 ' + j.error));
      }
      return { rooms: douyuParseRoomList(j) };
    }).catch(function (e) {
      throw new Error('斗鱼搜索失败：' + describeFetchError(e));
    });
  },

  fetchRoomMeta: function (roomId, signal) {
    return douyuFetchRoomInfo(roomId, signal).then(function (room) {
      return {
        title: room.roomName || '',
        anchor: room.nickname || '',
        area: room.categoryName || '',
        avatar: room.avatar || '',
        online: room.online != null ? room.online : '',
        cover: '',
        isLive: typeof room.showStatus === 'boolean' ? room.showStatus
          : (/^[01]$/.test(room.showStatus) ? Number(room.showStatus) === 1 : null)
      };
    });
  },

  createDanmuClient: function (roomId, onDanmu, onStatus) {
    return new DouyuDanmuClient(roomId, onDanmu, onStatus);
  }
};

/* ---------------- 斗鱼弹幕（STT 文本协议） ---------------- */
var DOUYU_DANMU_COLORS = {
  1: '#FF0000',
  2: '#1E87F0',
  3: '#7AC84B',
  4: '#FF7F00',
  5: '#9B39F4',
  6: '#FF69B4'
};

function douyuSttUnescape(value) {
  return String(value == null ? '' : value).replace(/@([AS])/g, function (_m, code) {
    return code === 'S' ? '/' : '@';
  });
}

function douyuParseStt(value) {
  var text = String(value == null ? '' : value).replace(/\u0000+$/g, '');
  var out = {};
  text.split('/').forEach(function (part) {
    if (!part) return;
    var idx = part.indexOf('@=');
    if (idx < 0) return;
    var key = douyuSttUnescape(part.slice(0, idx));
    var val = douyuSttUnescape(part.slice(idx + 2));
    if (key) out[key] = val;
  });
  return out;
}

function douyuEncodeFrame(body, type) {
  var data = typeof body === 'string' ? huyaUtf8Encode(body) : huyaToBytes(body);
  var bodyLen = data.length;
  var length = bodyLen + 9;
  var out = new Uint8Array(bodyLen + 13);
  var dv = new DataView(out.buffer);
  dv.setUint32(0, length, true);
  dv.setUint32(4, length, true);
  dv.setUint16(8, type == null ? 689 : type, true);
  out[10] = 0;
  out[11] = 0;
  out.set(data, 12);
  out[12 + bodyLen] = 0;
  return out;
}

function douyuDecodeFrames(value) {
  var bytes = huyaToBytes(value);
  var frames = [];
  var offset = 0;
  var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (bytes.length - offset >= 4) {
    var length = view.getUint32(offset, true);
    if (length < 9 || length > 8 * 1024 * 1024) break;
    var total = length + 4;
    if (total < 13 || bytes.length - offset < total) break;
    var type = view.getUint16(offset + 8, true);
    var encryption = bytes[offset + 10];
    var reserved = bytes[offset + 11];
    var body = bytes.slice(offset + 12, offset + total);
    if (body.length && body[body.length - 1] === 0) body = body.slice(0, body.length - 1);
    frames.push({
      length: length,
      type: type,
      encryption: encryption,
      reserved: reserved,
      body: body
    });
    offset += total;
  }
  return { frames: frames, remaining: bytes.slice(offset) };
}

function douyuParseDanmu(value) {
  var text = typeof value === 'string' ? value : huyaUtf8Decode(value);
  var data = douyuParseStt(text);
  if (data.type === 'ssd') return specialChat('super', data.nn || data.sn, data.content, data.sdid);
  if (data.type === 'spbc' && data.sn && data.gn) {
    return specialChat('gift', data.sn, giftText(data.gn, data.gc), data.cid);
  }
  if (data.type === 'dgb' && data.nn && data.gfid) {
    return specialChat('gift', data.nn, giftText(data.gfn || data.giftname, data.gfcnt), data.cid);
  }
  if (data.type !== 'chatmsg') return null;
  var content = data.txt == null ? '' : String(data.txt);
  if (!content) return null;
  var colorIndex = parseInt(data.col, 10);
  var color = DOUYU_DANMU_COLORS[colorIndex] || '#FFFFFF';
  var ts = data.cst != null && data.cst !== '' ? Number(data.cst) : undefined;
  return {
    user: data.nn == null ? '' : String(data.nn),
    text: content,
    color: color,
    ts: ts
  };
}

/* 斗鱼弹幕客户端：STT over WebSocket（danmuproxy.douyu.com:8506）
 *  - 私有帧：4B length + 4B length + 2B type + encryption + reserved + body + 0；
 *  - loginreq -> joingroup；心跳 mrkl；
 *  - 粘包/半包由 douyuDecodeFrames 处理。 */
function DouyuDanmuClient(roomId, onDanmu, onStatus) {
  this.roomId = roomId;
  this.onDanmu = onDanmu;
  this.onStatus = typeof onStatus === 'function' ? onStatus : null;
  this.ws = null;
  this.timer = null;
  this.closed = false;
  this.retries = 0;
  this.connectTimer = null;
  this.watchdog = null;
  this.reconnectTimer = null;
  this.pending = new Uint8Array(0);
}
DouyuDanmuClient.prototype._emitStatus = function (status, detail) {
  if (status !== 'closed' && this.closed) return;
  if (this.onStatus) { try { this.onStatus(status, detail || ''); } catch (e) { /* ignore */ } }
};
DouyuDanmuClient.prototype._emitDanmu = function (msg) {
  if (this.closed || !msg || !this.onDanmu) return;
  try { this.onDanmu(msg); } catch (e) { /* ignore */ }
};
DouyuDanmuClient.prototype.start = function () {
  var self = this;
  if (this.closed) return;
  if (!this.retries) this._emitStatus('connecting');
  try {
    var target = 'wss://danmuproxy.douyu.com:' + (this.retries % 2 ? '8504' : '8506') + '/';
    var relay = wsProxied(target);
    var direct = typeof window !== 'undefined' && window.LiveHubFullscreen && this.retries % 4 < 2 &&
      /^wss?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/ws\?/.test(relay);
    this.ws = new WebSocket(direct ? target : relay);
  } catch (e) { this._scheduleReconnect(); return; }
  this.ws.binaryType = 'arraybuffer';

  this.connectTimer = setTimeout(function () {
    self.connectTimer = null;
    try { self.ws && self.ws.close(); } catch (e) {}
    self._scheduleReconnect();
  }, 4500);

  this.ws.onopen = function () {
    self.pending = new Uint8Array(0);
    self.confirmed = false;
    var rid = String(self.roomId).replace(/\D/g, '') || String(self.roomId);
    self._sendText('type@=loginreq/roomid@=' + rid + '/');
    self._sendText('type@=joingroup/rid@=' + rid + '/gid@=-9999/');
    clearInterval(self.timer);
    self.timer = setInterval(function () {
      self._sendText('type@=mrkl/');
    }, 30000);
    self._armWatchdog();
  };
  this.ws.onmessage = function (ev) {
    self._armWatchdog();
    var data = ev && ev.data;
    if (data && typeof data.arrayBuffer === 'function') {
      data.arrayBuffer().then(function (buffer) {
        if (!self.closed) self._handleBytes(new Uint8Array(buffer));
      }, function () {});
      return;
    }
    self._handleBytes(huyaToBytes(data));
  };
  this.ws.onclose = function () {
    clearTimeout(self.connectTimer);
    self.connectTimer = null;
    clearInterval(self.timer);
    self.timer = null;
    clearTimeout(self.watchdog);
    self.watchdog = null;
    self.ws = null;
    if (!self.closed) self._scheduleReconnect();
  };
};
DouyuDanmuClient.prototype._sendText = function (text) {
  if (!this.ws || this.ws.readyState !== 1) return false;
  try { this.ws.send(douyuEncodeFrame(text, 689)); return true; } catch (e) { return false; }
};
DouyuDanmuClient.prototype._handleBytes = function (bytes) {
  if (!bytes || !bytes.length) return;
  var combined = new Uint8Array(this.pending.length + bytes.length);
  combined.set(this.pending, 0);
  combined.set(bytes, this.pending.length);
  var decoded = douyuDecodeFrames(combined);
  this.pending = decoded.remaining;
  var self = this;
  decoded.frames.forEach(function (frame) {
    if (!self.confirmed && /^type@=(loginres|chatmsg)\//.test(huyaUtf8Decode(frame.body))) {
      self.confirmed = true;
      clearTimeout(self.connectTimer);
      self.connectTimer = null;
      self.retries = 0;
      self._emitStatus('connected');
    }
    var msg = douyuParseDanmu(frame.body);
    if (msg) self._emitDanmu(msg);
  });
};
DouyuDanmuClient.prototype._scheduleReconnect = function () {
  var self = this;
  if (this.closed || this.reconnectTimer) return;
  this._emitStatus('reconnecting');
  var delay = Math.min(500 * Math.pow(2, this.retries), 60000);
  this.retries++;
  this.reconnectTimer = setTimeout(function () {
    self.reconnectTimer = null;
    if (!self.closed) self.start();
  }, delay);
};
DouyuDanmuClient.prototype._armWatchdog = function () {
  var self = this;
  clearTimeout(this.watchdog);
  this.watchdog = setTimeout(function () {
    self.watchdog = null;
    try { self.ws && self.ws.close(); } catch (e) {}
    self._scheduleReconnect();
  }, 60000);
};
DouyuDanmuClient.prototype.stop = function () {
  var wasClosed = this.closed;
  this.closed = true;
  clearInterval(this.timer);
  clearTimeout(this.connectTimer);
  clearTimeout(this.watchdog);
  clearTimeout(this.reconnectTimer);
  this.timer = null;
  this.connectTimer = null;
  this.watchdog = null;
  this.reconnectTimer = null;
  if (this.ws) {
    this.ws.onopen = null;
    this.ws.onmessage = null;
    this.ws.onerror = null;
    this.ws.onclose = null;
    try { this.ws.close(); } catch (e) {}
    this.ws = null;
  }
  if (!wasClosed) this._emitStatus('closed');
};
DouyuDanmuClient.prototype.close = DouyuDanmuClient.prototype.stop;

/* ---------------- 虎牙 ----------------
 * 取流参考虎牙官网 H5 播放器与 2026 年公开实现：
 *  - 主入口：官方房间页的 hyPlayerConfig / 内嵌 stream 配置；
 *  - mp.huya.com profileRoom 作为接口兜底；
 *  - 用 gameStreamInfoList / baseSteamInfoList 的 AntiCode 自行重签；
 *  - 签名身份是观众 UID（anonymousLogin），不是主播 UID；
 *  - seqid = 观众 UID + 当前毫秒；非 WAP 的 u = rotl64(观众 UID)；
 *  - ctype / t / fs 保留各入口 AntiCode 原值，不把 tars_mp 与 huya_live 混用；
 *  - 最终媒体 URL 携带 ver=1，并移除仅用于本地计算的 fm 模板；
 *  - stream.flv/hls.multiLine 仅作兜底。
 * 虎牙会把过期时间写进 wsTime（16 进制秒），过期地址直接跳过，避免播放器拿到 403。 */
var HUYA_PROFILE_URL = 'https://mp.huya.com/cache.php?m=Live&do=profileRoom&roomid=';
var HUYA_PAGE_URL = 'https://www.huya.com/';
var HUYA_ANONYMOUS_URL = 'https://udblgn.huya.com/web/anonymousLogin';
var HUYA_WUP_URL = 'https://wup.huya.com/';
var HUYA_PLAY_USER_AGENT = 'HYSDK(Windows,30000002)_APP(pc_exe&7100004&official)_SDK(trans&2.40.0.6448)';
var HUYA_API_USER_AGENT = 'Mozilla/5.0 (Linux; Android 11; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.91 Mobile Safari/537.36 Edg/117.0.0.0';

var huyaViewerUid = '';
var huyaViewerOfficial = false;
var huyaViewerRetryAt = 0;
var huyaViewerRequest = null;
var huyaWupInFlight = {};

function huyaNumericUid(value) {
  if (value == null) return '';
  var text = String(value).trim();
  return /^\d+$/.test(text) && !/^0+$/.test(text) ? text : '';
}

/* 官方 rotl64 只旋转 UID 低 32 位并保留高 32 位；匿名 UID 通常大于 2^32。 */
function huyaRotateViewerUid(uid) {
  var text = huyaNumericUid(uid);
  if (!text) return '';
  if (typeof BigInt !== 'function') return text;
  var value = BigInt(text);
  var low = value & 0xffffffffn;
  var high = value & ~0xffffffffn;
  var rotatedLow = ((low << 8n) | (low >> 24n)) & 0xffffffffn;
  return (high | rotatedLow).toString();
}

function huyaCreateFallbackViewerUid() {
  if (huyaViewerUid) return huyaViewerUid;
  if (typeof BigInt === 'function') {
    var high = BigInt(1 + Math.floor(Math.random() * 1000000));
    var low = BigInt(Math.floor(Math.random() * 4294967296));
    huyaViewerUid = ((high << 32n) | low).toString();
  } else {
    huyaViewerUid = String(4294967296 + Math.floor(Math.random() * 2147483647));
  }
  return huyaViewerUid;
}

function huyaCachedViewerUid() {
  return huyaViewerUid || '';
}

function huyaResolveViewerUid() {
  var cached = huyaCachedViewerUid();
  if (cached && (huyaViewerOfficial || Date.now() < huyaViewerRetryAt)) {
    return Promise.resolve(cached);
  }
  if (huyaViewerRequest) return huyaViewerRequest;
  var url = proxied(HUYA_ANONYMOUS_URL, 'https://www.huya.com/', 'https://www.huya.com', HUYA_API_USER_AGENT);
  var request = Promise.resolve().then(function () {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': '*/*' },
      body: JSON.stringify({ appId: 5002, byPass: 3, context: '', version: '2.4', data: {} }),
      cache: 'no-store'
    });
  }).then(function (r) {
    return r.text().then(function (text) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      var json;
      try { json = JSON.parse(text); } catch (e) { throw new Error('返回不是 JSON'); }
      var data = (json && json.data) || {};
      var uid = huyaNumericUid(data.uid) || huyaNumericUid(data.yyuid) ||
        huyaNumericUid(json && json.uid);
      if (!uid) throw new Error('未返回 UID');
      return uid;
    });
  }).then(function (uid) {
    huyaViewerUid = uid;
    huyaViewerOfficial = true;
    huyaViewerRetryAt = 0;
    return uid;
  }).catch(function () {
    var uid = huyaCreateFallbackViewerUid();
    huyaViewerRetryAt = Date.now() + 30000;
    return uid;
  }).then(function (uid) {
    if (huyaViewerRequest === request) huyaViewerRequest = null;
    return uid;
  });
  huyaViewerRequest = request;
  return request;
}

function huyaResetViewerIdentity() {
  huyaViewerUid = '';
  huyaViewerOfficial = false;
  huyaViewerRetryAt = 0;
  huyaViewerRequest = null;
  huyaWupInFlight = {};
}

function huyaSeqId(uid, nowMs) {
  var text = huyaNumericUid(uid);
  if (!text) return '';
  var millis = Math.trunc(Number(nowMs));
  if (typeof BigInt === 'function') return (BigInt(text) + BigInt(millis)).toString();
  return String(Number(text) + millis);
}

function huyaCreateUuid() {
  var value = ((Date.now() % 10000000000) * 1000 + Math.floor(Math.random() * 1000)) % 0xffffffff;
  return String(Math.floor(value));
}

function huyaHtmlUnescape(value) {
  return String(value == null ? '' : value)
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function huyaHttpsUrl(value) {
  var s = huyaHtmlUnescape(value).trim();
  if (!s) return '';
  if (/^\/\//.test(s)) s = 'https:' + s;
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s;
  try {
    var u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    u.protocol = 'https:';
    return u.href;
  } catch (e) {
    return '';
  }
}

function huyaWsTimeMs(url) {
  try {
    var values = new URL(url).searchParams.getAll('wsTime');
    if (!values.length) return null;
    if (values.length !== 1 || !/^[0-9a-f]+$/i.test(values[0])) return null;
    var expiry = parseInt(values[0], 16) * 1000;
    return isFinite(expiry) && expiry > 0 ? expiry : null;
  } catch (e) {
    return null;
  }
}

function huyaUrlFresh(url, nowMs) {
  try {
    var values = new URL(url).searchParams.getAll('wsTime');
    if (!values.length) return true;
    if (values.length !== 1 || !/^[0-9a-f]+$/i.test(values[0])) return false;
    var expiry = parseInt(values[0], 16) * 1000;
    return isFinite(expiry) && expiry + 300000 >= nowMs;
  } catch (e) {
    return false;
  }
}

function huyaBase64ToUtf8(value) {
  var s = String(value || '').replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  var binary = '';
  try {
    if (typeof atob === 'function') binary = atob(s);
    else if (typeof Buffer !== 'undefined') binary = Buffer.from(s, 'base64').toString('binary');
  } catch (e) {
    return '';
  }
  if (!binary) return '';
  try {
    if (typeof TextDecoder !== 'undefined') {
      var bytes = new Uint8Array(binary.length);
      for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return new TextDecoder('utf-8').decode(bytes);
    }
  } catch (e) { /* 回退到 escape/decodeURIComponent */ }
  try { return decodeURIComponent(escape(binary)); } catch (e2) { return binary; }
}

function huyaParseQuery(value) {
  var out = {};
  var text = huyaHtmlUnescape(value).replace(/^\?/, '');
  text.split('&').forEach(function (part) {
    if (!part) return;
    var i = part.indexOf('=');
    var rawKey = i < 0 ? part : part.slice(0, i);
    var rawValue = i < 0 ? '' : part.slice(i + 1);
    var k = rawKey;
    var v = rawValue;
    try { k = decodeURIComponent(rawKey); } catch (e) { /* 保留原值 */ }
    try { v = decodeURIComponent(rawValue); } catch (e2) { /* 保留原值 */ }
    if (!(k in out)) out[k] = v;
  });
  return out;
}

/* ---------------- 虎牙 WUP / Tars（getCdnTokenInfoEx） ---------------- */
function huyaUtf8Encode(value) {
  var text = String(value == null ? '' : value);
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text);
  var binary = unescape(encodeURIComponent(text));
  var out = new Uint8Array(binary.length);
  for (var i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function huyaUtf8Decode(bytes) {
  var data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(data);
  var binary = '';
  for (var i = 0; i < data.length; i++) binary += String.fromCharCode(data[i]);
  try { return decodeURIComponent(escape(binary)); } catch (e) { return binary; }
}

function huyaToBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (typeof ArrayBuffer !== 'undefined') {
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView && ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
  }
  if (Array.isArray(value)) return new Uint8Array(value);
  return new Uint8Array(0);
}

function huyaTarsHead(out, tag, type) {
  if (tag < 15) out.push(((tag & 15) << 4) | (type & 15));
  else {
    out.push(0xf0 | (type & 15));
    out.push(tag & 255);
  }
}

function huyaTarsPushUInt32(out, value) {
  var v = Number(value) >>> 0;
  out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
}

function huyaTarsWriteInt(out, tag, value) {
  if (typeof BigInt === 'function') {
    var big;
    try {
      big = typeof value === 'bigint' ? value : BigInt(Math.trunc(Number(value) || 0));
    } catch (e) { big = 0n; }
    if (big === 0n) { huyaTarsHead(out, tag, 12); return; }
    if (big >= -128n && big <= 127n) {
      huyaTarsHead(out, tag, 0);
      out.push(Number(BigInt.asUintN(8, big)));
      return;
    }
    if (big >= -32768n && big <= 32767n) {
      huyaTarsHead(out, tag, 1);
      var v16 = Number(BigInt.asUintN(16, big));
      out.push((v16 >>> 8) & 255, v16 & 255);
      return;
    }
    if (big >= -2147483648n && big <= 2147483647n) {
      huyaTarsHead(out, tag, 2);
      huyaTarsPushUInt32(out, Number(BigInt.asUintN(32, big)));
      return;
    }
    huyaTarsHead(out, tag, 3);
    var u64 = BigInt.asUintN(64, big);
    for (var shift = 56n; shift >= 0n; shift -= 8n) {
      out.push(Number((u64 >> shift) & 255n));
    }
    return;
  }
  var num = Number(value) || 0;
  if (num === 0) { huyaTarsHead(out, tag, 12); return; }
  if (num >= -128 && num <= 127) {
    huyaTarsHead(out, tag, 0);
    out.push(num & 255);
  } else if (num >= -32768 && num <= 32767) {
    huyaTarsHead(out, tag, 1);
    var s16 = num & 65535;
    out.push((s16 >>> 8) & 255, s16 & 255);
  } else if (num >= -2147483648 && num <= 2147483647) {
    huyaTarsHead(out, tag, 2);
    huyaTarsPushUInt32(out, num);
  } else {
    huyaTarsHead(out, tag, 3);
    var high = Math.floor(num / 4294967296);
    var low = num - high * 4294967296;
    huyaTarsPushUInt32(out, high);
    huyaTarsPushUInt32(out, low);
  }
}

function huyaTarsWriteString(out, tag, value) {
  var bytes = huyaUtf8Encode(value);
  if (bytes.length <= 255) {
    huyaTarsHead(out, tag, 6);
    out.push(bytes.length);
  } else {
    huyaTarsHead(out, tag, 7);
    huyaTarsPushUInt32(out, bytes.length);
  }
  for (var i = 0; i < bytes.length; i++) out.push(bytes[i]);
}

function huyaTarsWriteBytes(out, tag, bytes) {
  var data = huyaToBytes(bytes);
  huyaTarsHead(out, tag, 13);
  huyaTarsHead(out, 0, 0);
  huyaTarsWriteInt(out, 0, data.length);
  for (var i = 0; i < data.length; i++) out.push(data[i]);
}

function huyaTarsEmptyMap(out, tag) {
  huyaTarsHead(out, tag, 8);
  huyaTarsWriteInt(out, 0, 0);
}

function huyaRandomNativeUa() {
  var configs = [
    ['adr', '13.1.0', true],
    ['ios', '13.1.0', false],
    ['huya_nftv', '2.6.10', true],
    ['pc_exe', '7000000', false]
  ];
  var item = configs[Math.floor(Math.random() * configs.length)];
  var version = item[1] + (item[2] ? '.' + (3000 + Math.floor(Math.random() * 2001)) : '');
  var ua = item[0] + '&' + version + '&official';
  if (item[2]) ua += '&' + (28 + Math.floor(Math.random() * 9));
  return ua;
}

function huyaEncodeWupTokenRequest(streamName, huyaUa, options) {
  options = options || {};
  var tReq = [];
  huyaTarsHead(tReq, 0, 10);
  huyaTarsWriteString(tReq, 0, options.flvUrl || '');
  huyaTarsWriteString(tReq, 1, String(streamName || ''));
  huyaTarsWriteInt(tReq, 2, options.loopTime || 0);
  huyaTarsHead(tReq, 3, 10);
  huyaTarsWriteInt(tReq, 0, options.uid || 0);
  huyaTarsWriteString(tReq, 1, options.guid || '');
  huyaTarsWriteString(tReq, 2, options.token || '');
  huyaTarsWriteString(tReq, 3, huyaUa || '');
  huyaTarsWriteString(tReq, 4, options.cookie || '');
  huyaTarsWriteInt(tReq, 5, options.tokenType || 0);
  huyaTarsWriteString(tReq, 6, options.deviceInfo || '');
  huyaTarsWriteString(tReq, 7, options.qimei || '');
  huyaTarsHead(tReq, 0, 11);
  huyaTarsWriteInt(tReq, 4, options.appId == null ? 66 : options.appId);
  huyaTarsHead(tReq, 0, 11);

  var params = [];
  huyaTarsHead(params, 0, 8);
  huyaTarsWriteInt(params, 0, 1);
  huyaTarsWriteString(params, 0, 'tReq');
  huyaTarsWriteBytes(params, 1, tReq);

  var packet = [];
  huyaTarsWriteInt(packet, 1, 3);
  huyaTarsWriteInt(packet, 2, 0);
  huyaTarsWriteInt(packet, 3, 0);
  huyaTarsWriteInt(packet, 4, options.requestId || 0);
  huyaTarsWriteString(packet, 5, 'liveui');
  huyaTarsWriteString(packet, 6, 'getCdnTokenInfoEx');
  huyaTarsWriteBytes(packet, 7, params);
  huyaTarsWriteInt(packet, 8, 0);
  huyaTarsEmptyMap(packet, 9);
  huyaTarsEmptyMap(packet, 10);

  var out = [];
  huyaTarsPushUInt32(out, packet.length + 4);
  for (var i = 0; i < packet.length; i++) out.push(packet[i]);
  return new Uint8Array(out);
}

function huyaTarsReadHead(bytes, state) {
  if (state.pos >= bytes.length) throw new Error('WUP 数据截断');
  var first = bytes[state.pos++];
  var type = first & 15;
  var tag = (first >> 4) & 15;
  if (tag === 15) {
    if (state.pos >= bytes.length) throw new Error('WUP 标签截断');
    tag = bytes[state.pos++];
  }
  return { tag: tag, type: type };
}

function huyaTarsReadUInt32(bytes, state) {
  if (state.pos + 4 > bytes.length) throw new Error('WUP 整数截断');
  var v = ((bytes[state.pos] << 24) | (bytes[state.pos + 1] << 16) |
    (bytes[state.pos + 2] << 8) | bytes[state.pos + 3]) >>> 0;
  state.pos += 4;
  return v;
}

function huyaTarsReadIntBody(bytes, state, type) {
  if (type === 12) return 0;
  if (type === 0) {
    if (state.pos >= bytes.length) throw new Error('WUP int8 截断');
    return (bytes[state.pos++] << 24) >> 24;
  }
  if (type === 1) {
    if (state.pos + 2 > bytes.length) throw new Error('WUP int16 截断');
    var v16 = (bytes[state.pos] << 8) | bytes[state.pos + 1];
    state.pos += 2;
    return (v16 << 16) >> 16;
  }
  if (type === 2) {
    var v32 = huyaTarsReadUInt32(bytes, state);
    return v32 | 0;
  }
  if (type === 3) {
    var hi = huyaTarsReadUInt32(bytes, state);
    var lo = huyaTarsReadUInt32(bytes, state);
    if (typeof BigInt === 'function') {
      var big = (BigInt(hi) << 32n) | BigInt(lo);
      return Number(BigInt.asIntN(64, big));
    }
    return hi * 4294967296 + lo;
  }
  throw new Error('WUP 不支持整数类型 ' + type);
}

function huyaTarsReadIntField(bytes, state) {
  var head = huyaTarsReadHead(bytes, state);
  return huyaTarsReadIntBody(bytes, state, head.type);
}

function huyaTarsReadStringBody(bytes, state, type) {
  var length;
  if (type === 6) {
    if (state.pos >= bytes.length) throw new Error('WUP 字符串截断');
    length = bytes[state.pos++];
  } else if (type === 7) {
    length = huyaTarsReadUInt32(bytes, state);
  } else {
    throw new Error('WUP 不支持字符串类型 ' + type);
  }
  if (state.pos + length > bytes.length) throw new Error('WUP 字符串越界');
  var out = bytes.subarray(state.pos, state.pos + length);
  state.pos += length;
  return huyaUtf8Decode(out);
}

function huyaTarsReadBytesBody(bytes, state, type) {
  if (type !== 13 && type !== 9) throw new Error('WUP 不支持字节类型 ' + type);
  var elem = type === 13 ? huyaTarsReadHead(bytes, state) : null;
  var length = huyaTarsReadIntField(bytes, state);
  if (!isFinite(length) || length < 0 || state.pos + length > bytes.length) {
    throw new Error('WUP 字节越界');
  }
  var out = bytes.subarray(state.pos, state.pos + length);
  state.pos += length;
  if (elem && elem.type !== 0 && elem.type !== 12) return new Uint8Array(0);
  return out;
}

function huyaTarsSkip(bytes, state, type) {
  if (type === 0) state.pos += 1;
  else if (type === 1) state.pos += 2;
  else if (type === 2) state.pos += 4;
  else if (type === 3 || type === 5) state.pos += 8;
  else if (type === 4) state.pos += 4;
  else if (type === 6) {
    if (state.pos >= bytes.length) return;
    var len1 = bytes[state.pos++];
    state.pos += len1;
  } else if (type === 7) {
    var len4 = huyaTarsReadUInt32(bytes, state);
    state.pos += len4;
  } else if (type === 8) {
    var count = huyaTarsReadIntField(bytes, state);
    for (var i = 0; i < count * 2; i++) {
      var h = huyaTarsReadHead(bytes, state);
      huyaTarsSkip(bytes, state, h.type);
    }
  } else if (type === 9) {
    var listCount = huyaTarsReadIntField(bytes, state);
    for (var j = 0; j < listCount; j++) {
      var lh = huyaTarsReadHead(bytes, state);
      huyaTarsSkip(bytes, state, lh.type);
    }
  } else if (type === 10) {
    while (state.pos < bytes.length) {
      var sh = huyaTarsReadHead(bytes, state);
      if (sh.type === 11) break;
      huyaTarsSkip(bytes, state, sh.type);
    }
  } else if (type === 11 || type === 12) {
    return;
  } else if (type === 13) {
    var elem = huyaTarsReadHead(bytes, state);
    var simpleCount = huyaTarsReadIntField(bytes, state);
    if (elem.type === 0 || elem.type === 12) state.pos += simpleCount;
    else {
      for (var k = 0; k < simpleCount; k++) huyaTarsSkip(bytes, state, elem.type);
    }
  } else {
    throw new Error('WUP 不支持类型 ' + type);
  }
  if (state.pos > bytes.length) throw new Error('WUP 数据越界');
}

function huyaDecodeWupTokenResponse(value) {
  var bytes = huyaToBytes(value);
  if (bytes.length < 4) throw new Error('WUP 响应过短');
  var declared = huyaTarsReadUInt32(bytes, { pos: 0 });
  if (declared < 4 || declared > bytes.length) throw new Error('WUP 响应长度无效');
  var packetState = { pos: 4 };
  var version = 0;
  var paramsBytes = null;
  while (packetState.pos < declared) {
    var head = huyaTarsReadHead(bytes, packetState);
    if (head.type === 11) break;
    if (head.tag === 1) version = huyaTarsReadIntBody(bytes, packetState, head.type);
    else if (head.tag === 7) paramsBytes = huyaTarsReadBytesBody(bytes, packetState, head.type);
    else huyaTarsSkip(bytes, packetState, head.type);
  }
  if (version !== 3) throw new Error('WUP 版本不是 TUP3');
  if (!paramsBytes) throw new Error('WUP 缺少 sBuffer');

  var paramsState = { pos: 0 };
  var mapHead = huyaTarsReadHead(paramsBytes, paramsState);
  if (mapHead.tag !== 0 || mapHead.type !== 8) throw new Error('WUP 参数不是 map');
  var count = huyaTarsReadIntField(paramsBytes, paramsState);
  var code = 0;
  var tRspBytes = null;
  for (var i = 0; i < count; i++) {
    var keyHead = huyaTarsReadHead(paramsBytes, paramsState);
    var key = huyaTarsReadStringBody(paramsBytes, paramsState, keyHead.type);
    var valueHead = huyaTarsReadHead(paramsBytes, paramsState);
    if (key === 'tRsp') {
      tRspBytes = huyaTarsReadBytesBody(paramsBytes, paramsState, valueHead.type);
    } else if (key === '') {
      var codeBytes = huyaTarsReadBytesBody(paramsBytes, paramsState, valueHead.type);
      var codeState = { pos: 0 };
      var codeHead = huyaTarsReadHead(codeBytes, codeState);
      code = huyaTarsReadIntBody(codeBytes, codeState, codeHead.type);
    } else {
      huyaTarsSkip(paramsBytes, paramsState, valueHead.type);
    }
  }
  if (!tRspBytes) return { code: code, token: '', expireTime: 0 };

  var rspState = { pos: 0 };
  var outer = huyaTarsReadHead(tRspBytes, rspState);
  if (outer.type !== 10) throw new Error('WUP tRsp 不是结构体');
  var token = '';
  var expireTime = 0;
  while (rspState.pos < tRspBytes.length) {
    var field = huyaTarsReadHead(tRspBytes, rspState);
    if (field.type === 11) break;
    if (field.tag === 0) token = huyaTarsReadStringBody(tRspBytes, rspState, field.type);
    else if (field.tag === 1) expireTime = huyaTarsReadIntBody(tRspBytes, rspState, field.type);
    else huyaTarsSkip(tRspBytes, rspState, field.type);
  }
  return { code: code, token: String(token || '').trim(), expireTime: Number(expireTime) || 0 };
}

function huyaWupTokenExpiry(token, expireTime, nowMs) {
  var query = huyaParseQuery(String(token || ''));
  var wsTime = String(query.wsTime || '').trim().toLowerCase();
  if (!/^[0-9a-f]+$/i.test(wsTime)) return 0;
  var bound = parseInt(wsTime, 16) * 1000 + 300000;
  var server = Number(expireTime) || 0;
  if (server > 0) {
    var serverExpiry = server > 1000000000000
      ? server
      : (server > 1000000000 ? server * 1000 : nowMs + server * 1000);
    if (serverExpiry > 0 && serverExpiry < bound) bound = serverExpiry;
  }
  return isFinite(bound) ? bound : 0;
}

function huyaResponseToBytes(response) {
  if (response && typeof response.arrayBuffer === 'function') {
    return response.arrayBuffer().then(function (buffer) { return huyaToBytes(buffer); });
  }
  if (response && typeof response.bytes === 'function') {
    return response.bytes().then(function (bytes) { return huyaToBytes(bytes); });
  }
  return Promise.reject(new Error('WUP 响应不支持二进制读取'));
}

function huyaRequestNativeToken(streamName) {
  var name = String(streamName || '').trim();
  if (!name) return Promise.reject(new Error('缺少虎牙流名'));
  if (huyaWupInFlight[name]) return huyaWupInFlight[name];
  var requestBody = huyaEncodeWupTokenRequest(name, huyaRandomNativeUa());
  var url = proxied(HUYA_WUP_URL, 'https://www.huya.com/', 'https://www.huya.com', HUYA_PLAY_USER_AGENT);
  var request = Promise.resolve().then(function () {
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var options = {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-wup', 'Accept': '*/*' },
      body: requestBody,
      cache: 'no-store'
    };
    if (controller) options.signal = controller.signal;
    var timer = null;
    var timeout = new Promise(function (_resolve, reject) {
      timer = setTimeout(function () {
        if (controller) { try { controller.abort(); } catch (e) {} }
        reject(new Error('WUP 请求超时'));
      }, 8000);
    });
    return Promise.race([
      fetch(url, options).then(function (response) {
        if (!response.ok) throw new Error('WUP HTTP ' + response.status);
        return huyaResponseToBytes(response);
      }),
      timeout
    ]).then(function (bytes) {
      clearTimeout(timer);
      return bytes;
    }, function (err) {
      clearTimeout(timer);
      throw err;
    });
  }).then(function (bytes) {
    var result = huyaDecodeWupTokenResponse(bytes);
    if (result.code !== 0) throw new Error('WUP code ' + result.code);
    if (!result.token) throw new Error('WUP 未返回 sFlvToken');
    var now = Date.now();
    var expiresAt = huyaWupTokenExpiry(result.token, result.expireTime, now);
    if (!expiresAt || expiresAt <= now) throw new Error('WUP token 已过期');
    return { token: result.token, expireTime: result.expireTime, expiresAt: expiresAt };
  });
  var cleanup = function () {
    if (huyaWupInFlight[name] === request) delete huyaWupInFlight[name];
  };
  huyaWupInFlight[name] = request.then(function (value) { cleanup(); return value; }, function (err) {
    cleanup();
    throw err;
  });
  return huyaWupInFlight[name];
}

function huyaUniqueStreamNames(list) {
  var seen = {};
  var names = [];
  (Array.isArray(list) ? list : []).forEach(function (info) {
    if (!huyaLineAllowed(info)) return;
    var name = String((info && info.sStreamName) || '').trim();
    if (!name || seen[name]) return;
    seen[name] = true;
    names.push(name);
  });
  return names;
}

function huyaProfileStreamNames(profile) {
  var root = (profile && profile.data) || profile || {};
  var stream = root.stream || {};
  var bases = stream.baseSteamInfoList || root.baseSteamInfoList || [];
  return huyaUniqueStreamNames(bases);
}

function huyaPageStreamNames(html) {
  var parsed = huyaPageStreamConfig(html || '');
  var streamRoot = (parsed && parsed.stream) || {};
  if (streamRoot.stream && !streamRoot.data) streamRoot = streamRoot.stream;
  var entries = streamRoot.data;
  var entry = Array.isArray(entries) ? entries[0] : entries;
  return huyaUniqueStreamNames((entry && entry.gameStreamInfoList) || []);
}

function huyaFetchNativeTokens(streamNames) {
  var names = [];
  var seen = {};
  (Array.isArray(streamNames) ? streamNames : []).forEach(function (value) {
    var name = String(value || '').trim();
    if (!name || seen[name]) return;
    seen[name] = true;
    names.push(name);
  });
  if (!names.length) return Promise.resolve({});
  return Promise.all(names.map(function (name) {
    return huyaRequestNativeToken(name).then(function (lease) {
      return { name: name, token: lease && lease.token ? String(lease.token) : '' };
    }, function () {
      return null;
    });
  })).then(function (items) {
    var tokens = {};
    items.forEach(function (item) {
      if (item && item.token) tokens[item.name] = item.token;
    });
    return tokens;
  });
}

function huyaParseJsonOrBase64(value) {
  var current = value;
  for (var depth = 0; depth < 4; depth++) {
    if (current && typeof current === 'object') return current;
    if (typeof current !== 'string' || !current.trim()) return null;
    var text = huyaHtmlUnescape(current).trim();
    var variants = [text];
    if (/%[0-9a-f]{2}/i.test(text)) {
      try {
        var unescaped = decodeURIComponent(text).trim();
        if (unescaped && unescaped !== text) variants.push(unescaped);
      } catch (e) { /* 保留原值 */ }
    }
    var parsed = null;
    var ok = false;
    for (var i = 0; i < variants.length && !ok; i++) {
      try { parsed = JSON.parse(variants[i]); ok = true; } catch (e) { /* 继续尝试 base64 */ }
    }
    if (!ok) {
      for (var j = variants.length - 1; j >= 0 && !ok; j--) {
        var decoded = huyaBase64ToUtf8(variants[j]);
        if (!decoded) continue;
        try { parsed = JSON.parse(huyaHtmlUnescape(decoded).trim()); ok = true; } catch (e2) { /* ignore */ }
      }
    }
    if (!ok) return null;
    if (typeof parsed === 'string') { current = parsed; continue; }
    return parsed && typeof parsed === 'object' ? parsed : null;
  }
  return null;
}

function huyaSliceObject(text, start) {
  if (!text || start < 0 || text.charAt(start) !== '{') return '';
  var depth = 0, inString = false, escaped = false;
  for (var i = start; i < text.length; i++) {
    var c = text.charAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return '';
}

function huyaParseAssignedJson(text, name) {
  var re = new RegExp('(?:var\\s+)?' + name + '\\s*=', 'm');
  var m = re.exec(text || '');
  if (!m) return null;
  var start = (text || '').indexOf('{', m.index + m[0].length);
  var json = huyaSliceObject(text || '', start);
  if (!json) return null;
  try { return JSON.parse(json); } catch (e) { return null; }
}

function huyaStatusIsLive(status) {
  var s = String(status == null ? '' : status).toUpperCase();
  return s === 'ON' || s === '1' || s === 'TRUE';
}

function huyaStatusIsOffline(status) {
  var s = String(status == null ? '' : status).toUpperCase();
  return s === 'OFF' || s === '0' || s === 'FALSE' || s === 'REPLAY';
}

function huyaAddUrl(bucket, value, nowMs) {
  var url = huyaHttpsUrl(value);
  if (!url || !huyaUrlFresh(url, nowMs)) return;
  var path = '';
  try { path = new URL(url).pathname.toLowerCase(); } catch (e) { return; }
  if (/\.flv$/.test(path)) {
    bucket.flvCandidates = bucket.flvCandidates || [];
    if (bucket.flvCandidates.indexOf(url) < 0) bucket.flvCandidates.push(url);
    if (!bucket.flv) bucket.flv = url;
  } else if (/\.m3u8$/.test(path)) {
    bucket.hlsCandidates = bucket.hlsCandidates || [];
    if (bucket.hlsCandidates.indexOf(url) < 0) bucket.hlsCandidates.push(url);
    if (!bucket.hls) bucket.hls = url;
  }
}

function huyaAddMultiLine(bucket, value, nowMs) {
  if (!value) return;
  if (typeof value === 'string') {
    huyaAddUrl(bucket, value, nowMs);
    return;
  }
  var list = Array.isArray(value) ? value : value.multiLine;
  if (!list && (value.url || value.sUrl || value.streamUrl)) list = [value];
  if (!Array.isArray(list)) return;
  list.forEach(function (item) {
    if (!item) return;
    if (typeof item === 'string') huyaAddUrl(bucket, item, nowMs);
    else {
      huyaAddUrl(bucket, item.url || item.sUrl || item.streamUrl, nowMs);
    }
  });
}

function huyaSignTemplate(template, uidParam, streamName, hash, wsTime) {
  var text = String(template || '');
  var values = [uidParam, streamName, hash, wsTime];
  for (var i = 0; i < 4; i++) {
    if (text.indexOf('$' + i) < 0) return '';
  }
  for (var j = 0; j < 4; j++) {
    text = text.replace('$' + j, function () { return String(values[j]); });
  }
  return text;
}

/* 按虎牙当前 H5/WUP 模板生成 FLV/HLS 签名。streamInfo 来自 baseSteamInfoList
 * 或页面里的 gameStreamInfoList。返回空字符串表示缺少签名材料或已过期。 */
function buildHuyaSignedUrl(streamInfo, kind, nowMs, viewerUid, ratioOverride, options) {
  if (!streamInfo) return '';
  options = options || {};
  nowMs = nowMs || Date.now();
  var isHls = kind === 'hls';
  var antiCode = options.antiCode != null
    ? String(options.antiCode || '')
    : (isHls
      ? (streamInfo.sHlsAntiCode || streamInfo.antiCode || '')
      : (streamInfo.sFlvAntiCode || streamInfo.antiCode || ''));
  if (!antiCode) return '';
  var anti = huyaParseQuery(antiCode);
  var fm = String(anti.fm || '').trim();
  var template = '';
  if (fm) {
    if (/%[0-9a-f]{2}/i.test(fm)) {
      try { fm = decodeURIComponent(fm); } catch (e) { /* 保留原值 */ }
    }
    template = huyaBase64ToUtf8(fm);
    if (!template || !/\$[0-3]/.test(template)) return '';
  }
  var wsTime = String(anti.wsTime || '').trim().toLowerCase();
  if (!/^[0-9a-f]+$/i.test(wsTime)) return '';
  var expiry = parseInt(wsTime, 16) * 1000;
  if (!isFinite(expiry) || expiry + 300000 < nowMs) return '';
  if (!template && !anti.wsSecret) return '';

  var streamName = String(streamInfo.sStreamName || '');
  var base = huyaHttpsUrl(isHls
    ? (streamInfo.sHlsUrl || '')
    : (streamInfo.sFlvUrl || ''));
  if (!streamName || !base) return '';
  var suffix = String(isHls
    ? (streamInfo.sHlsUrlSuffix || 'm3u8')
    : (streamInfo.sFlvUrlSuffix || 'flv')).replace(/^\./, '');
  var ctype = String(options.ctype != null ? options.ctype : (anti.ctype || 'huya_webh5')).trim() || 'huya_webh5';
  var platformId = String(options.platformId != null ? options.platformId : (anti.t || '100')).trim() || '100';
  var fs = String(options.fs != null ? options.fs : (anti.fs || 'bgct')).trim() || 'bgct';
  var isWap = platformId === '103';
  var ratio = ratioOverride != null ? parseInt(ratioOverride, 10) : parseInt(streamInfo.iBitRate || streamInfo.ratio, 10);
  if (!isFinite(ratio)) ratio = 0;
  if (ratio < 0) ratio = 0;

  var uid = huyaNumericUid(viewerUid);
  var seqid = '';
  var calcUid = '';
  var wsSecret = String(anti.wsSecret || '');
  if (template) {
    if (!uid) return '';
    seqid = huyaSeqId(uid, nowMs);
    var hash = md5hex(seqid + '|' + ctype + '|' + platformId);
    calcUid = isWap ? uid : huyaRotateViewerUid(uid);
    var secretSource = huyaSignTemplate(template, calcUid, streamName, hash, wsTime);
    if (!secretSource) return '';
    wsSecret = md5hex(secretSource);
  }

  var url;
  try {
    url = new URL(base.replace(/\/+$/, '') + '/' + encodeURIComponent(streamName) + '.' + suffix);
    var params = {};
    Object.keys(anti).forEach(function (key) {
      if (anti[key] !== '') params[key] = anti[key];
    });
    delete params.fm;
    if (template) {
      delete params.wsSecret;
      delete params.seqid;
      delete params.u;
      delete params.uid;
      delete params.uuid;
      params.wsSecret = wsSecret;
      params.wsTime = wsTime;
      params.seqid = seqid;
      params.ctype = ctype;
      params.ver = '1';
      params.fs = fs;
      params.t = platformId;
      if (!params.codec) params.codec = '264';
      if (ratio > 0) params.ratio = String(ratio);
      else delete params.ratio;
      if (isWap) {
        params.uid = uid;
        params.uuid = huyaCreateUuid();
      } else {
        params.u = calcUid;
      }
    } else {
      params.wsSecret = wsSecret;
      params.wsTime = wsTime;
      params.ctype = ctype;
      params.ver = '1';
      params.fs = fs;
      params.t = platformId;
      if (!params.codec) params.codec = '264';
      if (ratio > 0) params.ratio = String(ratio);
      else delete params.ratio;
    }
    Object.keys(params).forEach(function (key) {
      if (params[key] !== '') url.searchParams.set(key, params[key]);
    });
  } catch (e) {
    return '';
  }
  return url.href;
}

function buildHuyaFlvUrl(streamInfo, nowMs, uid, ratioOverride) {
  return buildHuyaSignedUrl(streamInfo, 'flv', nowMs, uid, ratioOverride);
}

function buildHuyaHlsUrl(streamInfo, nowMs, uid, ratioOverride) {
  return buildHuyaSignedUrl(streamInfo, 'hls', nowMs, uid, ratioOverride);
}

function huyaLineAllowed(info) {
  if (!info || typeof info !== 'object') return false;
  if (info.iWebPriorityRate != null && info.iWebPriorityRate !== '') {
    var priority = Number(info.iWebPriorityRate);
    if (isFinite(priority) && priority < 0) return false;
  }
  return true;
}

function huyaNativeSignUid(streamInfo, presenterUid, viewerUid) {
  return huyaNumericUid(streamInfo && streamInfo.lPresenterUid) ||
    huyaNumericUid(presenterUid) ||
    huyaNumericUid(streamInfo && streamInfo.lChannelId) ||
    huyaNumericUid(viewerUid);
}

function huyaAntiNeedsWebNormalize(antiCode) {
  var anti = huyaParseQuery(antiCode);
  var ctype = String(anti.ctype || '').trim().toLowerCase();
  return ctype === 'tars_mp' || String(anti.t || '').trim() === '102';
}

function huyaIsTxOrHw(info) {
  var cdn = String((info && info.sCdnType) || '').trim().toUpperCase();
  return cdn === 'TX' || cdn === 'HW';
}

function huyaAppendVariantUrls(bucket, info, kind, nextSignAt, viewerUid, ratio, nowMs, antiCode, nativeSignUid) {
  if (!antiCode) return;
  var variants = [];
  if (huyaAntiNeedsWebNormalize(antiCode)) {
    var normalized = { antiCode: antiCode, ctype: 'huya_webh5', platformId: '100', fs: 'bgct' };
    var original = { antiCode: antiCode };
    variants = huyaIsTxOrHw(info) ? [normalized, original] : [original, normalized];
  } else {
    variants = [{ antiCode: antiCode }];
  }
  variants.forEach(function (options) {
    var signedUid = nativeSignUid || viewerUid;
    var url = buildHuyaSignedUrl(info, kind, nextSignAt(), signedUid, ratio, options);
    if (url) huyaAddUrl(bucket, url, nowMs);
  });
}

function huyaAppendFlvCandidates(bucket, info, nextSignAt, viewerUid, qualityRatio, nowMs, options) {
  if (!info || !String(info.sFlvUrl || '').trim()) return;
  options = options || {};
  var streamName = String(info.sStreamName || '').trim();
  var token = streamName && options.nativeTokens && options.nativeTokens[streamName];
  if (token) {
    var nativeUid = huyaNativeSignUid(info, options.presenterUid, viewerUid);
    if (nativeUid) {
      var nativeUrl = buildHuyaSignedUrl(info, 'flv', nextSignAt(), nativeUid, qualityRatio, { antiCode: token });
      if (nativeUrl) huyaAddUrl(bucket, nativeUrl, nowMs);
    }
  }
  var antiCode = info.sFlvAntiCode || info.antiCode || '';
  huyaAppendVariantUrls(bucket, info, 'flv', nextSignAt, viewerUid, qualityRatio, nowMs, antiCode, '');
}

function huyaAppendHlsCandidates(bucket, info, nextSignAt, viewerUid, qualityRatio, nowMs) {
  if (!info || !String(info.sHlsUrl || '').trim()) return;
  var antiCode = info.sHlsAntiCode || info.antiCode || '';
  huyaAppendVariantUrls(bucket, info, 'hls', nextSignAt, viewerUid, qualityRatio, nowMs, antiCode, '');
}

function huyaPickStreams(profile, nowMs, viewerUid, qualityRatio, options) {
  options = options || {};
  var urls = { flv: '', hls: '', flvCandidates: [], hlsCandidates: [] };
  var stream = (profile && profile.stream) || {};
  var profileInfo = (profile && profile.profileInfo) || {};
  var live = (profile && profile.liveData) || {};
  var presenterUid = huyaNumericUid(options.presenterUid) ||
    huyaNumericUid(profileInfo.uid) || huyaNumericUid(live.uid) || huyaNumericUid(profile && profile.uid) || '';
  var bases = stream.baseSteamInfoList || (profile && profile.baseSteamInfoList) || [];
  if (!Array.isArray(bases)) bases = [];
  var signAt = Math.trunc(Number(nowMs));
  function nextSignAt() { return signAt++; }
  bases.forEach(function (info) {
    if (!huyaLineAllowed(info)) return;
    huyaAppendFlvCandidates(urls, info, nextSignAt, viewerUid, qualityRatio, nowMs, {
      nativeTokens: options.nativeTokens || {},
      presenterUid: presenterUid
    });
    huyaAppendHlsCandidates(urls, info, nextSignAt, viewerUid, qualityRatio, nowMs);
  });
  /* multiLine 是接口返回的现成签名地址；部分移动端 ctype 可能不可用，
   * 仅作为自行签名线路之后的兜底。 */
  huyaAddMultiLine(urls, stream.flv, nowMs);
  huyaAddMultiLine(urls, stream.hls, nowMs);
  return urls;
}

function huyaParseQualityArray(input) {
  var list = Array.isArray(input) ? input : [];
  var seen = {};
  var qualities = [];
  list.forEach(function (item) {
    if (!item) return;
    var rate = parseInt(item.iBitRate, 10);
    if (!isFinite(rate) || rate < 0 || seen[rate]) return;
    if (item.iCodecType != null && Number(item.iCodecType) !== 0) return;
    if (item.iCompatibleFlag != null && Number(item.iCompatibleFlag) !== 0) return;
    var restricted = ['iNeedLogin', 'iNeedVip', 'isPay', 'iIsPay'].some(function (key) {
      var value = item[key];
      return value != null && value !== 0 && value !== '0' && value !== false && value !== 'false';
    });
    if (restricted) return;
    var label = String(item.sDisplayName || item.sName || '').trim() || (rate === 0 ? '原画' : (rate + 'K'));
    seen[rate] = true;
    qualities.push({ label: label, value: String(rate), bitrate: rate });
  });
  if (!seen[0]) qualities.unshift({ label: '原画', value: '0', bitrate: 0 });
  qualities.sort(function (a, b) {
    if (a.bitrate === 0) return -1;
    if (b.bitrate === 0) return 1;
    return b.bitrate - a.bitrate;
  });
  return qualities;
}

function huyaParseQualities(profile) {
  var stream = (profile && profile.stream) || {};
  var candidates = [
    stream.flv && stream.flv.rateArray,
    stream.hls && stream.hls.rateArray,
    stream.vMultiStreamInfo,
    stream.bitRateInfo,
    profile && profile.vMultiStreamInfo,
    profile && profile.bitRateInfo
  ];
  for (var i = 0; i < candidates.length; i++) {
    if (Array.isArray(candidates[i]) && candidates[i].length) {
      return huyaParseQualityArray(candidates[i]);
    }
  }
  return huyaParseQualityArray([]);
}

function huyaSelectQuality(qualities, requested) {
  var value = requested == null ? '' : String(requested);
  for (var i = 0; i < qualities.length; i++) {
    if (qualities[i].value === value) return qualities[i];
  }
  return qualities[0] || { label: '原画', value: '0', bitrate: 0 };
}

/* 从 profileRoom 的 JSON 中提取元信息与流地址。viewerUid 必须是观众 UID。 */
function extractHuyaStreams(payload, nowMs, viewerUid, requestedQuality, options) {
  options = options || {};
  nowMs = nowMs || Date.now();
  var profile = (payload && payload.data) || payload || {};
  var live = profile.liveData || {};
  var profileInfo = profile.profileInfo || {};
  var status = profile.realLiveStatus || profile.liveStatus ||
    live.realLiveStatus || live.liveStatus || '';
  var qualities = huyaParseQualities(profile);
  var selected = huyaSelectQuality(qualities, requestedQuality);
  var urls = huyaPickStreams(profile, nowMs, viewerUid, selected.bitrate, {
    nativeTokens: options.nativeTokens || {},
    presenterUid: options.presenterUid
  });
  var inferredLive = !!(urls.flv || urls.hls);
  var isLive = huyaStatusIsLive(status) || (!status && inferredLive);
  if (huyaStatusIsOffline(status)) isLive = false;
  return {
    isLive: isLive,
    liveStatus: String(status || (inferredLive ? 'ON' : 'UNKNOWN')),
    title: live.introduction || live.roomName || profile.roomName || profileInfo.roomName || '',
    anchor: profileInfo.nick || live.nick || profile.nickname || '',
    area: live.cateName || profile.cateName || '',
    avatar: normalizeCoverUrl(profileInfo.avatar180 || profileInfo.avatar || live.avatar180 || live.avatar || profile.avatar180 || profile.avatar || ''),
    online: live.totalCount != null ? live.totalCount
      : (profile.totalCount != null ? profile.totalCount
      : (live.attendeeCount != null ? live.attendeeCount : '')),
    qualities: qualities,
    selectedQuality: selected.value,
    quality: selected.bitrate,
    urls: urls
  };
}

function huyaPageConfig(html) {
  var config = huyaParseAssignedJson(html, 'hyPlayerConfig');
  if (!config) return null;
  var stream = huyaParseJsonOrBase64(config.stream);
  if (!stream) return { config: config, stream: null };
  return { config: config, stream: stream };
}

function huyaInlinePageStream(html) {
  var text = String(html || '');
  var re = /(?:^|[^\w$])(?:["']stream["']|stream)\s*:\s*\{/g;
  var match;
  while ((match = re.exec(text))) {
    var start = match.index + match[0].length - 1;
    var json = huyaSliceObject(text, start);
    if (!json) continue;
    try {
      var stream = JSON.parse(json);
      if (stream && Array.isArray(stream.data)) return stream;
    } catch (e) { /* 继续查找下一处 stream 配置 */ }
  }
  return null;
}

function huyaStreamUsable(stream) {
  if (!stream || typeof stream !== 'object') return false;
  var root = stream;
  if (root.stream && !root.data) root = root.stream;
  if (!root || !Array.isArray(root.data)) return false;
  return root.data.some(function (entry) {
    return entry && Array.isArray(entry.gameStreamInfoList) && entry.gameStreamInfoList.length > 0;
  });
}

function huyaPageStreamConfig(html) {
  var parsed = huyaPageConfig(html || '');
  if (parsed && huyaStreamUsable(parsed.stream)) return parsed;
  var inline = huyaInlinePageStream(html || '');
  if (inline && huyaStreamUsable(inline)) {
    return { config: parsed && parsed.config ? parsed.config : null, stream: inline };
  }
  return parsed;
}

/* 页面兜底：hyPlayerConfig 的 stream 可能是对象，也可能是 base64 编码的 JSON。 */
function extractHuyaPageStreams(html, nowMs, viewerUid, requestedQuality, options) {
  options = options || {};
  nowMs = nowMs || Date.now();
  var parsed = huyaPageStreamConfig(html || '');
  var room = huyaParseAssignedJson(html || '', 'TT_ROOM_DATA');
  var profileObj = huyaParseAssignedJson(html || '', 'TT_PROFILE_INFO');
  var state = (room && (room.state || room.liveStatus)) || '';
  var streamRoot = (parsed && parsed.stream) || {};
  if (streamRoot.stream && !streamRoot.data) streamRoot = streamRoot.stream;
  var entries = streamRoot.data;
  var entry = Array.isArray(entries) ? entries[0] : entries;
  var info = entry && entry.gameLiveInfo;
  var list = (entry && entry.gameStreamInfoList) || [];
  var presenterUid = huyaNumericUid(options.presenterUid) ||
    huyaNumericUid(info && info.uid) || huyaNumericUid(room && room.uid) || '';
  var qualities = huyaParseQualities({ stream: streamRoot });
  var selected = huyaSelectQuality(qualities, requestedQuality);
  var urls = { flv: '', hls: '', flvCandidates: [], hlsCandidates: [] };
  var signAt = Math.trunc(Number(nowMs));
  function nextSignAt() { return signAt++; }
  list.forEach(function (streamInfo) {
    if (!huyaLineAllowed(streamInfo)) return;
    huyaAppendFlvCandidates(urls, streamInfo, nextSignAt, viewerUid, selected.bitrate, nowMs, {
      nativeTokens: options.nativeTokens || {},
      presenterUid: presenterUid
    });
    huyaAppendHlsCandidates(urls, streamInfo, nextSignAt, viewerUid, selected.bitrate, nowMs);
  });
  var isLive = huyaStatusIsLive(state) || !!(urls.flv || urls.hls);
  if (huyaStatusIsOffline(state)) isLive = false;
  return {
    isLive: isLive,
    liveStatus: String(state || (urls.flv ? 'ON' : 'UNKNOWN')),
    profileRoom: (room && room.profileRoom) || (info && info.profileRoom) || '',
    title: (info && (info.roomName || info.introduction)) || (room && (room.roomName || room.introduction)) || '',
    anchor: (info && info.nick) || (room && room.nick) || (profileObj && profileObj.nick) || '',
    area: (room && room.cateName) || (info && info.cateName) || '',
    avatar: normalizeCoverUrl(
      (profileObj && (profileObj.avatar || profileObj.avatar180)) ||
      (info && (info.avatar180 || info.avatar)) ||
      (room && (room.avatar180 || room.avatar)) || ''
    ),
    online: (info && info.totalCount != null) ? info.totalCount
      : ((room && room.totalCount != null) ? room.totalCount : ''),
    qualities: qualities,
    selectedQuality: selected.value,
    quality: selected.bitrate,
    urls: urls
  };
}

function huyaFetchText(url, referer, attempts, userAgent, signal) {
  var total = attempts || 3;
  function delay(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }
  function once(left) {
    return fetch(proxied(url, referer, '', userAgent), { cache: 'no-store', signal: signal }).then(function (r) {
      return r.text().then(function (text) {
        if (!r.ok) {
          var brief = String(text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
          var err = new Error('HTTP ' + r.status + (brief ? '：' + brief : ''));
          err.retryable = r.status >= 500;
          throw err;
        }
        return text;
      });
    }).catch(function (err) {
      if (left <= 1 || err.retryable === false || (signal && signal.aborted)) throw err;
      return delay(250 * (total - left + 1)).then(function () { return once(left - 1); });
    });
  }
  return once(total);
}

function huyaToResult(roomId, info, raw) {
  var hasFlv = !!(info.urls && (info.urls.flv || (info.urls.flvCandidates && info.urls.flvCandidates.length)));
  return {
    platform: 'huya',
    roomId: roomId,
    title: info.title || '',
    anchor: info.anchor || '',
    area: info.area || '',
    avatar: info.avatar || '',
    online: info.online != null ? info.online : '',
    quality: info.quality != null ? info.quality : -1,
    selectedQuality: info.selectedQuality || '0',
    qualities: info.qualities || [],
    isLive: !!info.isLive,
    urls: info.urls,
    liveStatus: info.liveStatus,
    /* WUP FLV 令牌比页面 HLS 签名稳定；HLS 的偶发 403 只作为备用线路。 */
    prefer: hasFlv ? 'flv' : 'hls',
    raw: raw
  };
}

function huyaNoStreamError(info) {
  if (!info || !info.isLive) return new Error('虎牙直播间未开播（liveStatus=' + ((info && info.liveStatus) || 'UNKNOWN') + '）');
  return new Error('虎牙未解析到可播放的 FLV/HLS 地址');
}

function huyaResolveFromProfile(roomId, quality, viewerPromise) {
  var url = HUYA_PROFILE_URL + encodeURIComponent(roomId) + '&showSecret=1&_=' + Date.now();
  return huyaFetchText(url, 'https://www.huya.com/').then(function (text) {
    var json;
    try { json = JSON.parse(text); } catch (e) {
      throw new Error('接口返回不是 JSON' + (text ? '：' + text.replace(/\s+/g, ' ').slice(0, 80) : ''));
    }
    if (json && json.status != null && Number(json.status) !== 200) {
      throw new Error('接口返回：' + (json.message || json.status));
    }
    return Promise.all([
      viewerPromise,
      huyaFetchNativeTokens(huyaProfileStreamNames(json))
    ]).then(function (results) {
      var info = extractHuyaStreams(json, Date.now(), results[0], quality, {
        nativeTokens: results[1]
      });
      if (!info.urls.flv && !info.urls.hls) throw huyaNoStreamError(info);
      return huyaToResult(roomId, info, json);
    });
  });
}

function huyaResolveFromPage(roomId, quality, viewerPromise) {
  var roomUrl = HUYA_PAGE_URL + encodeURIComponent(roomId);
  return huyaFetchText(roomUrl, roomUrl, 2, HUYA_PLAY_USER_AGENT).then(function (html) {
    return Promise.all([
      viewerPromise,
      huyaFetchNativeTokens(huyaPageStreamNames(html))
    ]).then(function (results) {
      var info = extractHuyaPageStreams(html, Date.now(), results[0], quality, {
        nativeTokens: results[1]
      });
      if (!info.urls.flv && !info.urls.hls) throw huyaNoStreamError(info);
      return huyaToResult(roomId, info, { page: true });
    });
  });
}

function huyaRoomFromApi(item) {
  if (!item) return null;
  var rawId = item.profileRoom != null ? item.profileRoom
    : (item.profile_room != null ? item.profile_room
    : (item.roomId != null ? item.roomId
    : (item.room_id != null ? item.room_id
    : (item.roomid != null ? item.roomid : item.rid))));
  var roomId = String(rawId == null ? '' : rawId).replace(/[^\d]/g, '');
  if (!roomId) return null;
  // 搜索接口的字段带 game_ 前缀：直播间组有 game_screenshot，主播组只有头像和 gameLiveOn
  var avatar = item.avatar180 || item.avatar || item.avatarUrl || item.game_avatarUrl180 || item.game_imgUrl || '';
  var live = item.liveStatus != null ? Number(item.liveStatus) === 1
    : (item.gameLiveOn != null ? !!item.gameLiveOn : true);
  var online = item.totalCount != null ? item.totalCount
    : (item.online != null ? item.online
    : (item.hot != null ? item.hot : (item.game_total_count != null ? item.game_total_count : '')));
  return {
    platform: 'huya',
    roomId: roomId,
    title: stripHtmlText(item.roomName || item.introduction || item.title || item.name ||
      item.game_roomName || item.game_introduction || item.live_intro || ('直播间 ' + roomId)),
    anchor: stripHtmlText(item.nick || item.nickname || item.nickName || item.anchor || item.userNick || item.game_nick || ''),
    area: stripHtmlText(item.gameFullName || item.gameName || item.game_name || item.category || item.cateName || ''),
    online: online,
    avatar: normalizeCoverUrl(avatar),
    cover: normalizeCoverUrl(item.screenshot || item.game_screenshot || item.cover || item.roomCover || avatar),
    live: live
  };
}

function huyaCollectDocs(node, out, depth) {
  if (!node || depth > 6) return;
  if (Array.isArray(node)) {
    node.forEach(function (item) { huyaCollectDocs(item, out, depth + 1); });
    return;
  }
  if (typeof node !== 'object') return;
  if (Array.isArray(node.docs)) {
    node.docs.forEach(function (doc) { out.push(doc); });
  }
  Object.keys(node).forEach(function (key) {
    if (key === 'docs') return;
    var value = node[key];
    if (value && typeof value === 'object') huyaCollectDocs(value, out, depth + 1);
  });
}

function huyaParseRoomList(payload) {
  var data = (payload && (payload.data || payload)) || {};
  var list = Array.isArray(data.datas) ? data.datas
    : Array.isArray(data.list) ? data.list
    : Array.isArray(data.rooms) ? data.rooms : [];
  var seen = {};
  var rooms = [];
  list.forEach(function (item) {
    var room = huyaRoomFromApi(item);
    if (!room || seen[room.roomId]) return;
    seen[room.roomId] = true;
    rooms.push(room);
  });
  return rooms;
}

// 搜索 CDN 偶尔返回非 JSON 内容。备用站点指定固定回调，只解析参数，不执行脚本。
function huyaFetchSearch(params, fallback) {
  var url = (fallback ? 'https://search.huya.com/' : 'https://search.cdn.huya.com/') +
    params + (fallback ? '&callback=livehubHuyaSearch' : '');
  var controller = typeof AbortController === 'function' ? new AbortController() : null;
  var timer = controller && setTimeout(function () { controller.abort(); }, 8000);
  return huyaFetchText(url, HUYA_PAGE_URL, 1, HUYA_API_USER_AGENT, controller && controller.signal)
    .then(function (text) {
      var body = text.trim();
      var wrapped = /^livehubHuyaSearch\s*\(([\s\S]*)\)\s*;?$/.exec(body);
      var data;
      try { data = JSON.parse(wrapped ? wrapped[1] : body); } catch (e) {
        throw new Error(!body ? '搜索接口返回空内容' : '搜索接口返回了无法识别的内容');
      }
      var results = data && (data.response || data.data);
      var status = data && data.responseHeader && data.responseHeader.status;
      if ((!results || typeof results !== 'object') && !Array.isArray(data && data.docs) ||
          (status != null && Number(status) !== 0)) {
        throw new Error('搜索接口未返回有效结果');
      }
      return { rooms: huyaParseSearch(data) };
    }).finally(function () { clearTimeout(timer); });
}

function huyaParseSearch(payload) {
  var docs = [];
  huyaCollectDocs(payload && (payload.response || payload.data || payload), docs, 0);
  var seen = {};
  var rooms = [];
  docs.forEach(function (item) {
    var room = huyaRoomFromApi(item);
    if (!room) return;
    var prev = seen[room.roomId];
    if (!prev) {
      seen[room.roomId] = room;
      room._shot = !!(item.screenshot || item.game_screenshot);
      rooms.push(room);
      return;
    }
    // 同一房间同时出现在“主播”和“直播间”两组：用直播截图和在线人数补全
    if (!prev._shot && (item.screenshot || item.game_screenshot)) {
      prev.cover = room.cover;
      prev._shot = true;
    }
    if (/^直播间 \d+$/.test(prev.title) && !/^直播间 \d+$/.test(room.title)) prev.title = room.title;
    ['anchor', 'area', 'avatar'].forEach(function (k) { if (!prev[k] && room[k]) prev[k] = room[k]; });
    if ((prev.online === '' || prev.online == null) && room.online !== '') prev.online = room.online;
  });
  rooms.forEach(function (room) { delete room._shot; });
  // 正在直播的排前面
  return rooms.filter(function (r) { return r.live; }).concat(rooms.filter(function (r) { return !r.live; }));
}

var HuyaAdapter = {
  resolveStream: function (roomId, opts) {
    opts = opts || {};
    var viewerPromise = huyaResolveViewerUid();
    return huyaResolveFromPage(roomId, opts.quality, viewerPromise).catch(function (pageError) {
      return huyaResolveFromProfile(roomId, opts.quality, viewerPromise).catch(function (profileError) {
        var message = '虎牙取流失败：' + pageError.message;
        if (profileError && profileError.message && profileError.message !== pageError.message) {
          message += '；接口兜底：' + profileError.message;
        }
        throw new Error(message);
      });
    });
  },

  getRoomList: function (opts) {
    opts = opts || {};
    var page = Math.max(1, parseInt(opts.page, 10) || 1);
    var url = 'https://www.huya.com/cache.php?m=LiveList&do=getLiveListByPage&tagAll=0&page=' + page;
    return fetchJsonViaProxy(url, 'https://www.huya.com/').then(function (j) {
      if (j && j.status !== undefined && Number(j.status) !== 0 && Number(j.status) !== 200) {
        throw new Error(j.message || ('虎牙接口状态 ' + j.status));
      }
      return { rooms: huyaParseRoomList(j) };
    }).catch(function (e) {
      throw new Error('虎牙热门列表加载失败：' + describeFetchError(e));
    });
  },

  searchRooms: function (query, opts) {
    var keyword = String(query || '').trim();
    if (!keyword) return Promise.resolve({ rooms: [] });
    opts = opts || {};
    var rows = Math.max(1, parseInt(opts.rows, 10) || 20);
    var start = Math.max(0, parseInt(opts.start, 10) || 0);
    var params = '?m=Search&do=getSearchContent&q=' +
      encodeURIComponent(keyword) + '&uid=0&v=4&typ=-5&livestate=0&rows=' + rows + '&start=' + start;
    return huyaFetchSearch(params, false).catch(function () {
      return huyaFetchSearch(params, true);
    }).catch(function (e) {
      throw new Error('虎牙搜索失败：' + describeFetchError(e));
    });
  },

  resetIdentity: function () {
    huyaResetViewerIdentity();
  },

  fetchRoomMeta: function (roomId, signal) {
    var url = HUYA_PROFILE_URL + encodeURIComponent(roomId) + '&_=' + Date.now();
    return huyaFetchText(url, 'https://www.huya.com/', 2, '', signal).then(function (text) {
      var json = JSON.parse(text);
      var profile = (json && json.data) || {};
      var live = profile.liveData || {};
      var info = (profile.profileInfo) || {};
      // 0 和 false 也是明确的未开播标记，不能用 || 跳过。
      var status = [profile.realLiveStatus, profile.liveStatus, live.realLiveStatus, live.liveStatus]
        .find(function (v) { return huyaStatusIsLive(v) || huyaStatusIsOffline(v); });
      return {
        title: live.introduction || live.roomName || '',
        anchor: info.nick || live.nick || '',
        area: live.cateName || '',
        avatar: normalizeCoverUrl(info.avatar180 || info.avatar || live.avatar180 || ''),
        online: live.totalCount != null ? live.totalCount : (live.attendeeCount != null ? live.attendeeCount : ''),
        cover: normalizeCoverUrl(live.screenshot || ''),
        isLive: huyaStatusIsLive(status) ? true : (huyaStatusIsOffline(status) ? false : null)
      };
    });
  },

  createDanmuClient: function (roomId, onDanmu, onStatus) {
    return new HuyaDanmuClient(roomId, onDanmu, onStatus);
  }
};

/* ---------------- 虎牙弹幕（JCE/Tars 二进制协议） ---------------- */
var HUYA_DANMU_HEARTBEAT = new Uint8Array([0x00, 0x14, 0x1d, 0x00, 0x0c, 0x2c, 0x36, 0x00, 0x4c]);

function huyaTarsWriteStringList(out, tag, list) {
  var items = Array.isArray(list) ? list : [];
  huyaTarsHead(out, tag, 9);
  huyaTarsWriteInt(out, 0, items.length);
  items.forEach(function (item) { huyaTarsWriteString(out, 0, item); });
}

function huyaTarsReadListBody(bytes, state, type) {
  if (type !== 9) throw new Error('WUP 不是列表类型');
  var count = huyaTarsReadIntField(bytes, state);
  if (!isFinite(count) || count < 0 || count > 100000) throw new Error('WUP 列表长度无效');
  var items = [];
  for (var i = 0; i < count; i++) {
    var head = huyaTarsReadHead(bytes, state);
    if (head.type === 0 || head.type === 1 || head.type === 2 || head.type === 3 || head.type === 12) {
      items.push(huyaTarsReadIntBody(bytes, state, head.type));
    } else if (head.type === 6 || head.type === 7) {
      items.push(huyaTarsReadStringBody(bytes, state, head.type));
    } else if (head.type === 13) {
      items.push(huyaTarsReadBytesBody(bytes, state, head.type));
    } else if (head.type === 10) {
      items.push(huyaTarsDecodeStruct(bytes, state));
    } else {
      huyaTarsSkip(bytes, state, head.type);
    }
  }
  return items;
}

function huyaTarsDecodeStruct(bytes, state) {
  var out = {};
  while (state.pos < bytes.length) {
    var head = huyaTarsReadHead(bytes, state);
    if (head.type === 11) break;
    if (head.type === 0 || head.type === 1 || head.type === 2 || head.type === 3 || head.type === 12) {
      out[head.tag] = huyaTarsReadIntBody(bytes, state, head.type);
    } else if (head.type === 6 || head.type === 7) {
      out[head.tag] = huyaTarsReadStringBody(bytes, state, head.type);
    } else if (head.type === 13) {
      out[head.tag] = huyaTarsReadBytesBody(bytes, state, head.type);
    } else if (head.type === 9) {
      out[head.tag] = huyaTarsReadListBody(bytes, state, head.type);
    } else if (head.type === 10) {
      out[head.tag] = huyaTarsDecodeStruct(bytes, state);
    } else {
      huyaTarsSkip(bytes, state, head.type);
    }
  }
  return out;
}

function huyaEncodeJceCommand(cmdType, data) {
  var out = [];
  huyaTarsWriteInt(out, 0, cmdType);
  huyaTarsWriteBytes(out, 1, data || new Uint8Array(0));
  return new Uint8Array(out);
}

function huyaEncodeHuyaRegisterGroup(channelId) {
  var id = String(channelId == null ? '' : channelId).replace(/\D/g, '');
  var body = [];
  huyaTarsWriteStringList(body, 0, ['live:' + id, 'chat:' + id]);
  huyaTarsWriteString(body, 1, '');
  return huyaEncodeJceCommand(16, new Uint8Array(body));
}

function huyaEncodeHuyaRegisterUser(uid, guid, topsid, subsid) {
  var userId = Number(uid) || 0;
  var top = Number(topsid) || userId;
  var sub = Number(subsid) || top;
  var out = [];
  huyaTarsWriteInt(out, 0, userId);
  huyaTarsWriteInt(out, 1, userId === 0 ? 1 : 0);
  huyaTarsWriteString(out, 2, guid || '');
  huyaTarsWriteString(out, 3, '');
  huyaTarsWriteInt(out, 4, top);
  huyaTarsWriteInt(out, 5, sub);
  huyaTarsWriteInt(out, 6, userId);
  huyaTarsWriteInt(out, 7, 3);
  return huyaEncodeJceCommand(1, new Uint8Array(out));
}

function huyaDecodeWebSocketCommand(value) {
  var bytes = huyaToBytes(value);
  var fields = huyaTarsDecodeStruct(bytes, { pos: 0 });
  return {
    cmdType: Number(fields[0]) || 0,
    data: fields[1] instanceof Uint8Array ? fields[1] : new Uint8Array(0)
  };
}

function huyaDecodePushMessage(value) {
  var bytes = huyaToBytes(value);
  var fields = huyaTarsDecodeStruct(bytes, { pos: 0 });
  return {
    uri: Number(fields[1]) || 0,
    msg: fields[2] instanceof Uint8Array ? fields[2] : new Uint8Array(0)
  };
}

function huyaIsTarsStruct(value) {
  return value && typeof value === 'object' && !(value instanceof Uint8Array) && !Array.isArray(value);
}

function huyaDecodeDanmuFrame(value) {
  return huyaDecodeDanmuFrames(value)[0] || null;
}

function huyaDecodeDanmuFrames(value) {
  var outer = huyaDecodeWebSocketCommand(value);
  var result = [];
  function add(uri, bytes) {
    if ((uri !== 1400 && uri !== 6501 && uri !== 2001314) || !(bytes instanceof Uint8Array)) return;
    try {
      // 虎牙实时超级弹幕。每次推送可包含多条仍在展示的留言。
      if (uri === 2001314) {
        var entries = huyaTarsDecodeStruct(bytes, { pos: 0 })[1];
        if (!Array.isArray(entries)) return;
        var now = Date.now();
        entries.forEach(function (entry) {
          if (!huyaIsTarsStruct(entry)) return;
          var seconds = entry[5] == null ? entry[4] : entry[5];
          if (!Number.isSafeInteger(seconds) || seconds <= 0) return;
          var user = entry[0] && entry[0][1];
          var amount = entry[2] > 0 ? entry[2] : entry[12] / 100;
          var id = entry[9];
          if (!Number.isSafeInteger(id) || id <= 0) {
            id = [Math.round((now + seconds * 1000) / 1000), user, entry[1]].join(':');
          }
          var sc = specialChat('paid', user, entry[1], id,
            Number.isFinite(amount) && amount > 0 ? '¥' + amount : '');
          if (!sc) return;
          sc.expiresAt = now + seconds * 1000;
          result.push(sc);
        });
        return;
      }
      if (uri === 6501) {
        var item = huyaTarsDecodeStruct(bytes, { pos: 0 });
        if (!item[0] || !item[6] || !(Number(item[2]) > 0)) return;
        var note = typeof item[7] === 'string' && item[7].trim();
        result.push(specialChat(note ? 'giftNote' : 'gift', item[6], note || giftText('', item[2]), item[1]));
        return;
      }
      var msg = huyaDecodeNotice(bytes);
      if (msg) result.push(msg);
    } catch (e) { /* 单条消息损坏时继续处理同批其他消息 */ }
  }
  if (outer.cmdType === 7) {
    var push = huyaDecodePushMessage(outer.data);
    add(push.uri, push.msg);
  } else if (outer.cmdType === 22) {
    var items = huyaTarsDecodeStruct(outer.data, { pos: 0 })[1];
    if (Array.isArray(items)) items.forEach(function (item) {
      if (item) add(Number(item[0]), item[1]);
    });
  }
  return result;
}

function huyaDecodeNotice(bytes) {
  var notice = huyaTarsDecodeStruct(bytes, { pos: 0 });
  var sender = huyaIsTarsStruct(notice[0]) ? notice[0] : null;
  var text = typeof notice[3] === 'string' ? notice[3] : '';
  if (!text) return null;
  var bullet = huyaIsTarsStruct(notice[6]) ? notice[6] : null;
  var colorNum = bullet ? Number(bullet[0]) : 0;
  if (!isFinite(colorNum) || colorNum <= 0) colorNum = 0xffffff;
  colorNum = Math.floor(colorNum) & 0xffffff;
  return {
    user: sender && sender[2] != null ? String(sender[2]) : '',
    text: text,
    color: '#' + ('000000' + colorNum.toString(16)).slice(-6),
    mode: Number(notice[4]) || 0
  };
}

function huyaPositiveInt(value) {
  var n = parseInt(value, 10);
  return isFinite(n) && n > 0 ? n : 0;
}

function huyaParseDanmuChannelIds(value) {
  var text = typeof value === 'string' ? value : '';
  var obj = value;
  if (typeof value === 'string') {
    var trimmed = value.trim();
    if (trimmed.charAt(0) === '{') {
      try { obj = JSON.parse(trimmed); } catch (e) { obj = null; }
    } else {
      obj = null;
    }
    if (!obj) {
      var marker = /HNF_GLOBAL_INIT\s*=\s*/m.exec(value);
      if (marker) {
        var start = value.indexOf('{', marker.index + marker[0].length);
        var json = huyaSliceObject(value, start);
        if (json) { try { obj = JSON.parse(json); } catch (e2) { obj = null; } }
      }
    }
  }
  if (obj && typeof obj === 'object') {
    var root = obj.data && typeof obj.data === 'object' ? obj.data : obj;
    var live = root.liveData || root.liveInfo || {};
    var roomInfo = root.roomInfo || {};
    var profile = root.profileInfo || roomInfo.profileInfo || {};
    var roomProfile = root.roomProfile || roomInfo.roomProfile || {};
    var streamCandidates = [];
    [root, root.liveData, root.liveInfo, root.roomInfo].forEach(function (container) {
      if (!container || typeof container !== 'object') return;
      [container.stream, container.liveStreamInfo, container.liveInfo].forEach(function (stream) {
        if (stream && typeof stream === 'object' && streamCandidates.indexOf(stream) < 0) {
          streamCandidates.push(stream);
        }
      });
    });
    var base = {};
    streamCandidates.forEach(function (stream) {
      if (base.lChannelId) return;
      var lists = [stream.baseSteamInfoList, stream.baseStreamInfoList, stream.gameStreamInfoList];
      for (var i = 0; i < lists.length; i++) {
        var list = lists[i];
        var first = Array.isArray(list) ? list[0] : list;
        if (first && huyaPositiveInt(first.lChannelId)) { base = first; return; }
        if (!base.lChannelId && first && typeof first === 'object') base = first;
      }
    });
    [root.baseSteamInfoList, root.baseStreamInfoList].forEach(function (list) {
      var first = Array.isArray(list) ? list[0] : list;
      if (!base.lChannelId && first && huyaPositiveInt(first.lChannelId)) base = first;
    });
    var tLive = roomInfo.tLiveInfo || {};
    var vStream = tLive.tLiveStreamInfo && tLive.tLiveStreamInfo.vStreamInfo;
    var streamList = Array.isArray(vStream) ? vStream : (vStream && Array.isArray(vStream.value) ? vStream.value : []);
    var streamBase = streamList[0] || {};
    var tProfile = roomInfo.tProfileInfo || {};
    var channel = huyaPositiveInt(base && base.lChannelId) ||
      huyaPositiveInt(streamBase.lChannelId) ||
      huyaPositiveInt(live.channel) ||
      huyaPositiveInt(live.channelId) ||
      huyaPositiveInt(live.yyid) ||
      huyaPositiveInt(tLive.lChannel) ||
      huyaPositiveInt(tLive.lLiveChannel) ||
      huyaPositiveInt(profile.yyid) ||
      huyaPositiveInt(roomInfo.yyid) ||
      huyaPositiveInt(roomProfile.yyid) ||
      huyaPositiveInt(live.uid) ||
      huyaPositiveInt(profile.uid) ||
      huyaPositiveInt(roomProfile.lUid) ||
      huyaPositiveInt(tProfile.lUid);
    if (channel) {
      var sub = huyaPositiveInt(base && base.lSubChannelId) ||
        huyaPositiveInt(streamBase.lSubChannelId) ||
        huyaPositiveInt(base && base.subChannelId) || channel;
      var uid = huyaPositiveInt(live.uid) || huyaPositiveInt(profile.uid) ||
        huyaPositiveInt(profile.yyid) || huyaPositiveInt(roomProfile.lUid) ||
        huyaPositiveInt(tProfile.lUid) || channel;
      return { channelId: channel, subChannelId: sub, uid: uid };
    }
  }
  if (text) {
    var chMatch = /"?lChannelId"?\s*[:=]\s*"?(\d+)/.exec(text);
    var ch = chMatch ? huyaPositiveInt(chMatch[1]) : 0;
    var subMatch = /"?lSubChannelId"?\s*[:=]\s*"?(\d+)/.exec(text);
    var subH = subMatch ? huyaPositiveInt(subMatch[1]) : 0;
    var uidMatch = /"?(?:lUid|uid|yyid)"?\s*[:=]\s*"?(\d+)/i.exec(text);
    var uidH = uidMatch ? huyaPositiveInt(uidMatch[1]) : 0;
    var finalChannel = ch || uidH;
    if (finalChannel) {
      return { channelId: finalChannel, subChannelId: subH || finalChannel, uid: uidH || finalChannel };
    }
  }
  return null;
}

/* 虎牙弹幕客户端：cdnws.api.huya.com 上的 JCE/Tars WebSocket
 *  - cmd=16 订阅 live:<channelId> / chat:<channelId> 分组；
 *  - 频道 ID 不可用时回退 cmd=1 WSUserInfo 注册；
 *  - 20s 固定心跳；解析 cmd=7 -> uri=1400 的 MessageNotice；
 *  - live/chat 两个分组会重复推送，1 秒窗口内去重。 */
function HuyaDanmuClient(roomId, onDanmu, onStatus) {
  this.roomId = roomId;
  this.onDanmu = onDanmu;
  this.onStatus = typeof onStatus === 'function' ? onStatus : null;
  this.ws = null;
  this.timer = null;
  this.closed = false;
  this.retries = 0;
  this.connectTimer = null;
  this.watchdog = null;
  this.reconnectTimer = null;
  this.ids = null;
  this.connecting = false;
  this.guid = '';
  this.recent = {};
}
HuyaDanmuClient.prototype._emitStatus = function (status, detail) {
  if (status !== 'closed' && this.closed) return;
  if (this.onStatus) { try { this.onStatus(status, detail || ''); } catch (e) { /* ignore */ } }
};
HuyaDanmuClient.prototype._emitDanmu = function (msg) {
  if (this.closed || !msg || !this.onDanmu) return;
  var key = msg.special && msg.eventId ? msg.special + ':' + msg.eventId : String(msg.user || '') + '\n' + String(msg.text || '');
  var now = Date.now();
  if (this.recent[key] && this.recent[key] > now) return;
  this.recent[key] = now + 1000;
  var keys = Object.keys(this.recent);
  if (keys.length > 100) delete this.recent[keys[0]];
  try { this.onDanmu(msg); } catch (e) { /* ignore */ }
};
HuyaDanmuClient.prototype._fetchIds = function () {
  var roomId = String(this.roomId);
  var profileUrl = 'https://mp.huya.com/cache.php?m=Live&do=profileRoom&roomid=' +
    encodeURIComponent(roomId) + '&showSecret=1';
  function fetchIds(url, referer) {
    return fetch(proxied(url, referer, 'https://www.huya.com'), { cache: 'no-store' })
      .then(function (r) {
        if (r && r.ok === false) throw new Error('虎牙弹幕信息 HTTP ' + r.status);
        return r.text();
      })
      .then(function (text) {
        var parsed = null;
        try { parsed = JSON.parse(text); } catch (e) { /* HTML */ }
        var ids = huyaParseDanmuChannelIds(parsed || text);
        if (!ids || !ids.channelId) throw new Error('虎牙频道 ID 缺失');
        return ids;
      });
  }
  return fetchIds(profileUrl, 'https://www.huya.com/' + encodeURIComponent(roomId))
    .catch(function () {
      return fetchIds('https://www.huya.com/' + encodeURIComponent(roomId), 'https://www.huya.com/');
    })
    .catch(function () {
      var numeric = parseInt(roomId, 10) || 0;
      return numeric ? { channelId: numeric, subChannelId: numeric, uid: numeric, fallback: true } : null;
    });
};
HuyaDanmuClient.prototype.start = function () {
  var self = this;
  if (this.closed || this.connecting) return;
  this.connecting = true;
  this._emitStatus('connecting');
  this._fetchIds().then(function (ids) {
    self.connecting = false;
    if (self.closed) return;
    self.ids = ids || { channelId: parseInt(self.roomId, 10) || 0, subChannelId: parseInt(self.roomId, 10) || 0, uid: 0, fallback: true };
    self._connect();
  });
};
HuyaDanmuClient.prototype._connect = function () {
  var self = this;
  if (this.closed) return;
  try {
    var target = 'wss://cdnws.api.huya.com/';
    var proxy = wsProxied(target);
    // Android 内置转发偶尔握手成功后停收。仅在本地代理与直连之间切换，尊重自定义远端代理。
    this.localRelay = typeof window !== 'undefined' && !!window.LiveHubFullscreen &&
      /^wss?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/ws\?/.test(proxy);
    this.ws = new WebSocket(this.localRelay && !this.retryViaRelay ? target : proxy);
  } catch (e) { this._scheduleReconnect(); return; }
  this.ws.binaryType = 'arraybuffer';

  this.connectTimer = setTimeout(function () {
    self.connectTimer = null;
    try { self.ws && self.ws.close(); } catch (e) {}
    self._scheduleReconnect();
  }, 10000);

  this.ws.onopen = function () {
    clearTimeout(self.connectTimer);
    self.connectTimer = null;
    self.retries = 0;
    self._emitStatus('connected', self.localRelay ? (self.retryViaRelay ? '本地转发' : '直连') : '');
    var ids = self.ids || {};
    var channelId = Number(ids.channelId) || parseInt(self.roomId, 10) || 0;
    var subChannelId = Number(ids.subChannelId) || channelId;
    if (!self.guid) self.guid = huyaCreateUuid();
    self._send(huyaEncodeHuyaRegisterUser(0, self.guid, channelId, subChannelId));
    if (channelId) self._send(huyaEncodeHuyaRegisterGroup(channelId));
    clearInterval(self.timer);
    self.timer = setInterval(function () {
      self._send(HUYA_DANMU_HEARTBEAT);
    }, 20000);
    self._armWatchdog();
  };
  this.ws.onmessage = function (ev) {
    self._armWatchdog();
    var data = ev && ev.data;
    if (data && typeof data.arrayBuffer === 'function') {
      data.arrayBuffer().then(function (buffer) {
        if (!self.closed) self._handleBytes(new Uint8Array(buffer));
      }, function () {});
      return;
    }
    self._handleBytes(huyaToBytes(data));
  };
  this.ws.onerror = function () { self._emitStatus('error'); };
  this.ws.onclose = function () {
    clearTimeout(self.connectTimer);
    self.connectTimer = null;
    clearInterval(self.timer);
    self.timer = null;
    clearTimeout(self.watchdog);
    self.watchdog = null;
    self.ws = null;
    if (!self.closed) self._scheduleReconnect();
  };
};
HuyaDanmuClient.prototype._send = function (bytes) {
  if (!this.ws || this.ws.readyState !== 1) return false;
  try { this.ws.send(bytes); return true; } catch (e) { return false; }
};
HuyaDanmuClient.prototype._handleBytes = function (bytes) {
  if (!bytes || !bytes.length) return;
  try {
    huyaDecodeDanmuFrames(bytes).forEach(this._emitDanmu, this);
  } catch (e) { /* 非弹幕/控制帧忽略 */ }
};
HuyaDanmuClient.prototype._scheduleReconnect = function () {
  var self = this;
  if (this.closed || this.reconnectTimer) return;
  this._emitStatus('reconnecting');
  if (this.localRelay) this.retryViaRelay = !this.retryViaRelay;
  var delay = Math.min(2000 * Math.pow(2, this.retries), 60000);
  this.retries++;
  this.reconnectTimer = setTimeout(function () {
    self.reconnectTimer = null;
    if (!self.closed) self.start();
  }, delay);
};
HuyaDanmuClient.prototype._armWatchdog = function () {
  var self = this;
  clearTimeout(this.watchdog);
  this.watchdog = setTimeout(function () {
    self.watchdog = null;
    try { self.ws && self.ws.close(); } catch (e) {}
    self._scheduleReconnect();
  }, this.localRelay ? 25000 : 60000);
};
HuyaDanmuClient.prototype.stop = function () {
  var wasClosed = this.closed;
  this.closed = true;
  this.connecting = false;
  clearInterval(this.timer);
  clearTimeout(this.connectTimer);
  clearTimeout(this.watchdog);
  clearTimeout(this.reconnectTimer);
  this.timer = null;
  this.connectTimer = null;
  this.watchdog = null;
  this.reconnectTimer = null;
  if (this.ws) {
    this.ws.onopen = null;
    this.ws.onmessage = null;
    this.ws.onerror = null;
    this.ws.onclose = null;
    try { this.ws.close(); } catch (e) {}
    this.ws = null;
  }
  if (!wasClosed) this._emitStatus('closed');
};
HuyaDanmuClient.prototype.close = HuyaDanmuClient.prototype.stop;

/* ---------------- 抖音 ---------------- */
var DOUYIN_QUALITY_RANK = {
  origin: 0,
  full_hd1: 1,
  uhd1: 2,
  uhd: 2,
  oa10k: 2,
  hd1: 3,
  hd: 3,
  sd1: 4,
  sd: 4,
  sd2: 5,
  ld: 5,
  md: 6
};
var DOUYIN_QUALITY_LABELS = {
  origin: '原画', full_hd1: '原画', oa10k: '原画',
  uhd1: '超高清', uhd: '超高清',
  hd1: '高清', hd: '高清',
  sd1: '标清', sd: '标清',
  sd2: '流畅', ld: '标清', md: '流畅'
};

function douyinIsAudioKey(key) {
  var lower = String(key || '').trim().toLowerCase();
  return lower === 'ao' || lower === 'audio' || lower === 'audio_only';
}

function douyinPushMapValue(map, key, value) {
  key = String(key || '').trim();
  if (!key || value == null) return;
  if (Array.isArray(value)) {
    value.forEach(function (item) { douyinPushMapValue(map, key, item); });
    return;
  }
  if (typeof value !== 'string') return;
  var url = value.trim();
  if (!url) return;
  if (!map[key]) map[key] = [];
  if (map[key].indexOf(url) < 0) map[key].push(url);
}

function douyinMergeMap(target, source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return;
  Object.keys(source).forEach(function (key) {
    if (douyinIsAudioKey(key)) return;
    douyinPushMapValue(target, key, source[key]);
  });
}

function douyinAddStreamEntry(flvMap, hlsMap, key, entry) {
  if (!entry || typeof entry !== 'object') return;
  function addEndpoint(endpoint) {
    if (!endpoint || typeof endpoint !== 'object') return;
    if (endpoint.flv) douyinPushMapValue(flvMap, key, endpoint.flv);
    if (endpoint.hls) douyinPushMapValue(hlsMap, key, endpoint.hls);
  }
  addEndpoint(entry);
  Object.keys(entry).forEach(function (part) {
    var endpoint = entry[part];
    if (endpoint && typeof endpoint === 'object') addEndpoint(endpoint);
  });
}

function douyinExtractSdkStreamData(raw, flvMap, hlsMap) {
  if (!raw) return;
  var parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch (e) { return; }
  }
  if (!parsed || typeof parsed !== 'object') return;
  var data = parsed.data || parsed.stream_data || parsed;
  if (Array.isArray(data)) {
    data.forEach(function (item) {
      if (!item || typeof item !== 'object') return;
      var key = item.sdk_key || item.key || item.name;
      if (!key || douyinIsAudioKey(key)) return;
      douyinAddStreamEntry(flvMap, hlsMap, key, item);
    });
    return;
  }
  if (!data || typeof data !== 'object') return;
  Object.keys(data).forEach(function (key) {
    if (douyinIsAudioKey(key)) return;
    douyinAddStreamEntry(flvMap, hlsMap, key, data[key]);
  });
}

function douyinKeyList(flvMap, hlsMap, metadata) {
  var seen = {};
  var keys = [];
  [flvMap, hlsMap].forEach(function (map) {
    Object.keys(map || {}).forEach(function (key) {
      var lower = String(key || '').toLowerCase();
      if (!key || seen[lower] || douyinIsAudioKey(key) || !map[key]) return;
      seen[lower] = true;
      keys.push(key);
    });
  });
  keys.sort(function (a, b) {
    var metaA = metadata && metadata[a.toLowerCase()];
    var metaB = metadata && metadata[b.toLowerCase()];
    var levelA = metaA && isFinite(metaA.level) ? metaA.level : null;
    var levelB = metaB && isFinite(metaB.level) ? metaB.level : null;
    if (levelA != null && levelB != null && levelA !== levelB) return levelB - levelA;
    if (levelA != null && levelB == null) return -1;
    if (levelA == null && levelB != null) return 1;
    var rankA = DOUYIN_QUALITY_RANK[a.toLowerCase()];
    var rankB = DOUYIN_QUALITY_RANK[b.toLowerCase()];
    if (rankA != null && rankB != null && rankA !== rankB) return rankA - rankB;
    if (rankA != null && rankB == null) return -1;
    if (rankA == null && rankB != null) return 1;
    return 0;
  });
  return keys;
}

function douyinFindKey(keys, wanted) {
  var value = String(wanted || '').trim();
  if (!value) return '';
  var lower = value.toLowerCase();
  for (var i = 0; i < keys.length; i++) {
    if (String(keys[i]).toLowerCase() === lower) return keys[i];
  }
  return '';
}

function douyinFindMapKey(map, wanted) {
  if (!map || !wanted) return '';
  if (map[wanted]) return wanted;
  var lower = String(wanted).toLowerCase();
  var names = Object.keys(map);
  for (var i = 0; i < names.length; i++) {
    if (names[i].toLowerCase() === lower && map[names[i]]) return names[i];
  }
  return '';
}

function extractDouyinStreams(payload, roomId, requestedQuality) {
  var root = (payload && payload.data) || payload || {};
  var data = root.data;
  if (Array.isArray(data)) data = data[0];
  if (!data && root.room) data = root.room;
  if (!data) throw new Error('抖音房间不存在或未开播');

  var stream = Object.assign({}, data.stream || {}, data.stream_url || {});
  var sdk = stream.live_core_sdk_data || data.live_core_sdk_data || {};
  var pullData = sdk.pull_data || stream.pull_data || data.pull_data || {};
  var flvMap = {};
  var hlsMap = {};
  douyinExtractSdkStreamData(pullData.stream_data, flvMap, hlsMap);
  var hasSdkUrls = Object.keys(flvMap).length > 0 || Object.keys(hlsMap).length > 0;
  var flvString = typeof stream.flv_pull_url === 'string' ? stream.flv_pull_url.trim() : '';
  var hlsString = typeof stream.hls_pull_url === 'string' ? stream.hls_pull_url.trim() : '';
  if (!hasSdkUrls) {
    douyinMergeMap(flvMap, stream.flv_pull_url_map);
    if (stream.flv_pull_url && typeof stream.flv_pull_url === 'object') douyinMergeMap(flvMap, stream.flv_pull_url);
    douyinMergeMap(hlsMap, stream.hls_pull_url_map);
    if (stream.hls_pull_url && typeof stream.hls_pull_url === 'object') douyinMergeMap(hlsMap, stream.hls_pull_url);
  }

  var optionList = pullData.options && pullData.options.qualities;
  if (!Array.isArray(optionList)) optionList = [];
  var metadata = {};
  var labelMap = {};
  optionList.forEach(function (item) {
    if (!item) return;
    var key = String(item.sdk_key || item.key || '').trim();
    if (!key || douyinIsAudioKey(key)) return;
    var lower = key.toLowerCase();
    var level = parseInt(item.level, 10);
    metadata[lower] = { level: isFinite(level) ? level : null };
    var label = String(item.name || item.label || item.desc || '').trim();
    if (label && label.toLowerCase() !== lower) labelMap[lower] = label;
  });

  var defaultResolution = String(stream.default_resolution || pullData.default_resolution || '').trim();
  var existingKeys = douyinKeyList(flvMap, hlsMap, metadata);
  var fallbackKey = douyinFindKey(existingKeys, defaultResolution) || defaultResolution ||
    Object.keys(flvMap)[0] || Object.keys(hlsMap)[0] || 'ORIGIN';
  if (!Object.keys(flvMap).length && flvString) douyinPushMapValue(flvMap, fallbackKey, flvString);
  if (!Object.keys(hlsMap).length && hlsString) douyinPushMapValue(hlsMap, fallbackKey, hlsString);

  var keys = douyinKeyList(flvMap, hlsMap, metadata);
  var qualities = dedupeQualities(keys.map(function (key) {
    var lower = key.toLowerCase();
    var label = labelMap[lower] || DOUYIN_QUALITY_LABELS[lower] || key;
    if (/H265|H\.265/i.test(label) || /H265/i.test(key)) label += ' · H.265';
    return { value: key, label: label };
  }));

  var requested = requestedQuality == null ? '' : String(requestedQuality);
  var selectedKey = douyinFindKey(keys, requested);
  if (!selectedKey) selectedKey = douyinFindKey(keys, defaultResolution);
  if (!selectedKey) selectedKey = keys[0] || '';
  if (selectedKey && keys.indexOf(selectedKey) >= 0) {
    keys = [selectedKey].concat(keys.filter(function (key) { return key !== selectedKey; }));
  }

  var urls = emptyMediaUrls();
  var flvKeysByLower = {};
  var hlsKeysByLower = {};
  Object.keys(flvMap).forEach(function (key) {
    if (!douyinIsAudioKey(key) && flvMap[key] && flvMap[key].length) flvKeysByLower[key.toLowerCase()] = key;
  });
  Object.keys(hlsMap).forEach(function (key) {
    if (!douyinIsAudioKey(key) && hlsMap[key] && hlsMap[key].length) hlsKeysByLower[key.toLowerCase()] = key;
  });
  keys.forEach(function (key) {
    var lower = key.toLowerCase();
    var flvKey = douyinFindMapKey(flvMap, key) || flvKeysByLower[lower] || '';
    var hlsKey = douyinFindMapKey(hlsMap, key) || hlsKeysByLower[lower] || '';
    if (flvKey) addMediaUrls(urls, flvMap[flvKey], 'flv');
    if (hlsKey) addMediaUrls(urls, hlsMap[hlsKey], 'hls');
  });

  var status = data.status;
  var statusNum = status == null || status === '' ? NaN : Number(status);
  var isLive = isFinite(statusNum) ? (statusNum === 1 || statusNum === 2) : !!(urls.flv || urls.hls);
  var owner = data.owner || {};
  var ownerAvatars = (owner.avatar_thumb && owner.avatar_thumb.url_list) ||
    (owner.avatar_medium && owner.avatar_medium.url_list) || [];
  var stats = data.stats || {};
  return {
    platform: 'douyin',
    roomId: roomId,
    danmuRoomId: /^\d+$/.test(data.id_str || '') ? data.id_str : roomId,
    title: data.title || '',
    anchor: owner.nickname || '',
    area: data.room_category || data.category || '',
    avatar: normalizeCoverUrl(ownerAvatars[0] || ''),
    online: data.user_count_str || (stats.user_count_str != null ? stats.user_count_str
      : (stats.total_user != null ? stats.total_user
      : (stats.user_count != null ? stats.user_count : (data.user_count != null ? data.user_count : '')))),
    quality: -1,
    selectedQuality: selectedKey,
    qualities: qualities,
    isLive: isLive,
    liveStatus: status,
    urls: urls,
    raw: payload
  };
}

function douyinRoomFromRaw(raw) {
  if (!raw || typeof raw !== 'object') return null;
  var room = raw.room || raw.live_room || raw;
  var rawId = room.id_str || room.room_id_str || room.room_id || room.roomId ||
    raw.id_str || raw.room_id || raw.roomId || room.id || raw.id;
  var roomId = String(rawId == null ? '' : rawId).replace(/[^\d]/g, '');
  if (!roomId) return null;
  var owner = room.owner || room.author || room.user || raw.owner || {};
  var stats = room.stats || room.stat || raw.stats || {};
  var coverList = (room.cover && room.cover.url_list) ||
    (raw.cover && raw.cover.url_list) || [];
  var ownerAvatar = (owner.avatar_thumb && owner.avatar_thumb.url_list) || [];
  var gameTag = Array.isArray(room.game_tag) ? room.game_tag : [];
  return {
    platform: 'douyin',
    roomId: roomId,
    title: stripHtmlText(room.title || raw.title || room.room_name || raw.room_name || ('直播间 ' + roomId)),
    anchor: stripHtmlText(owner.nickname || owner.nick_name || room.nickname || raw.nickname || ''),
    area: stripHtmlText((gameTag[0] && gameTag[0].name) || room.category || raw.category || ''),
    online: stats.user_count_str != null ? stats.user_count_str
      : (stats.total_user != null ? stats.total_user
      : (stats.user_count != null ? stats.user_count : (room.online != null ? room.online : ''))),
    avatar: normalizeCoverUrl(ownerAvatar[0] || ''),
    cover: normalizeCoverUrl(coverList[0] || ownerAvatar[0] || room.cover_url || raw.cover_url || ''),
    live: true
  };
}

function douyinParseSearch(payload) {
  var items = [];
  if (payload && Array.isArray(payload.data)) items = payload.data;
  else if (payload && payload.data && Array.isArray(payload.data.data)) items = payload.data.data;
  else if (payload && Array.isArray(payload.rooms)) items = payload.rooms;
  var out = [];
  items.forEach(function (item) {
    if (!item || typeof item !== 'object') return;
    var lives = item.lives || item.live;
    if (lives) {
      var list = Array.isArray(lives) ? lives : [lives];
      list.forEach(function (liveItem) {
        var raw = liveItem && liveItem.rawdata;
        if (typeof raw === 'string') {
          try { raw = JSON.parse(raw); } catch (e) { raw = null; }
        }
        if (raw) {
          var listRaw = Array.isArray(raw) ? raw : [raw];
          listRaw.forEach(function (entry) {
            var room = douyinRoomFromRaw(entry);
            if (room) out.push(room);
          });
        }
        var direct = douyinRoomFromRaw(liveItem);
        if (direct) out.push(direct);
      });
      return;
    }
    var room = douyinRoomFromRaw(item);
    if (room) out.push(room);
  });
  var seen = {};
  return out.filter(function (room) {
    if (seen[room.roomId]) return false;
    seen[room.roomId] = true;
    return true;
  });
}

var DouyinAdapter = {
  /**
   * 解析抖音直播流：
   * webcast amemv 房间信息接口（CORS 受限，需代理或浏览器插件场景）。
   * 浏览器直连失败时提示配置代理。
   */
  resolveStream: function (roomId, opts) {
    opts = opts || {};
    var url = 'https://live.douyin.com/webcast/room/web/enter/?aid=6383&app_name=douyin_web&live_id=1&device_platform=web&language=zh-CN&browser_language=zh-CN&browser_name=Mozilla&enter_from=web_live';
    // 网页直播间号和长数字房间 ID 使用不同参数。兼容直接输入旧版房间号。
    function requestRoom(key) {
      var endpoint = url + '&' + key + '=' + encodeURIComponent(roomId);
      return fetch(proxied(endpoint, 'https://live.douyin.com/'), { cache: 'no-store', signal: opts.signal }).then(function (r) {
        if (r && r.ok === false) throw new Error('抖音取流接口 HTTP ' + r.status);
        return r.json().catch(function (err) {
          if (err.name !== 'SyntaxError') throw err;
          if (key === 'web_rid' && /end of JSON/i.test(err.message)) return requestRoom('room_id');
          throw new Error('未收到有效直播信息，请确认正在开播且可公开访问');
        });
      });
    }
    var longId = /^\d{16,}$/.test(roomId);
    var base = getProxyBase();
    var usePublicPage = opts.metadataOnly || (typeof window !== 'undefined' && window.LiveHubFullscreen);
    var response = !longId && base && usePublicPage
      ? fetch(base + '/douyin-room/' + encodeURIComponent(roomId), { cache: 'no-store', signal: opts.signal })
          .then(function (r) { if (!r.ok) throw new Error('公开直播页不可用'); return r.json(); })
          .then(function (data) { return { status_code: 0, data: data }; })
          .catch(function (err) {
            if (opts.signal && opts.signal.aborted) throw err;
            return requestRoom('web_rid');
          })
      : requestRoom(longId ? 'room_id' : 'web_rid');
    return response.then(function (j) {
      if (j && j.status_code !== 0) {
        throw new Error('抖音接口返回异常' + (j.status_msg ? '：' + j.status_msg : ''));
      }
      return extractDouyinStreams(j, roomId, opts.quality);
    }).catch(function (e) {
      var message = e && e.message ? e.message : String(e);
      if (/Failed to fetch|NetworkError|Load failed|CORS|跨域/i.test(message) && !/HTTP \d+/.test(message)) {
        throw new Error('抖音取流失败（可能被跨域限制，请在设置中配置本地代理）：' + message);
      }
      throw new Error('抖音取流失败：' + message);
    });
  },

  getRoomList: function () {
    return Promise.resolve({
      rooms: [],
      notice: '抖音热门列表需登录签名，请粘贴直播间链接或输入房间号'
    });
  },

  searchRooms: function (query) {
    var keyword = String(query || '').trim();
    if (!keyword) return Promise.resolve({ rooms: [] });
    var url = 'https://www.douyin.com/aweme/v1/web/live/search/' +
      '?device_platform=webapp&aid=6383&channel=channel_pc_web&search_channel=aweme_live' +
      '&keyword=' + encodeURIComponent(keyword) +
      '&search_source=switch_tab&query_correct_type=1&is_filter_search=0&offset=0&count=20';
    return fetchJsonViaProxy(url, 'https://www.douyin.com/').then(function (j) {
      if (j && j.status_code !== undefined && Number(j.status_code) !== 0) {
        throw new Error(j.status_msg || ('抖音接口状态 ' + j.status_code));
      }
      var rooms = douyinParseSearch(j);
      if (!rooms.length) {
        return { rooms: [], notice: '未获取到搜索结果，可粘贴直播间链接或输入房间号' };
      }
      return { rooms: rooms };
    }).catch(function (e) {
      throw new Error('抖音搜索失败：' + describeFetchError(e) + '。请粘贴直播间链接或输入房间号');
    });
  },

  fetchRoomMeta: function (roomId, signal) {
    return this.resolveStream(roomId, { signal: signal, metadataOnly: true }).then(function (info) {
      return {
        title: info.title || '',
        anchor: info.anchor || '',
        area: info.area || '',
        avatar: info.avatar || '',
        online: info.online != null ? info.online : '',
        cover: '',
        isLive: info.isLive ? true : (/^(0|4)$/.test(info.liveStatus) ? false : null)
      };
    });
  },

  createDanmuClient: function (roomId, onDanmu, onStatus) {
    if (typeof window !== 'undefined' && window.LiveHubFullscreen && /^\d{1,15}$/.test(roomId)) {
      return androidDouyinChat(roomId, onDanmu, onStatus);
    }
    return new DouyinDanmuClient(roomId, onDanmu, onStatus);
  }
};

/* ---------------- 抖音弹幕（protobuf + gzip） ---------------- */
var DOUYIN_WS_HOSTS = [
  'webcast3-ws-web-lq.douyin.com',
  'webcast5-ws-web-lf.douyin.com',
  'webcast5-ws-web-hl.douyin.com',
  'webcast100-ws-web-lq.douyin.com',
  'webcast100-ws-web-hl.douyin.com',
  'webcast100-ws-web-lf.douyin.com'
];

function douyinNonZero(value) {
  if (value == null) return false;
  if (typeof value === 'bigint') return value !== 0n;
  return Number(value) !== 0;
}

function douyinVarint(value) {
  var out = [];
  if (typeof value === 'string' && /^-?\d+$/.test(value)) {
    if (typeof BigInt === 'function' && value.replace('-', '').length > 15) value = BigInt(value);
    else value = Number(value);
  }
  if (typeof BigInt === 'function' && (typeof value === 'bigint' || (typeof value === 'number' && value > 9007199254740991))) {
    var big = typeof value === 'bigint' ? value : BigInt(Math.trunc(value));
    if (big < 0n) big = BigInt.asUintN(64, big);
    do {
      var byte = Number(big & 0x7fn);
      big >>= 7n;
      if (big > 0n) byte |= 0x80;
      out.push(byte);
    } while (big > 0n);
    return out;
  }
  var n = Number(value);
  if (!isFinite(n)) n = 0;
  n = Math.trunc(n);
  if (n < 0) n = n >>> 0;
  if (!n) return [0];
  while (n >= 128) {
    out.push((n % 128) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return out;
}

function douyinPushVarint(out, value) {
  var bytes = douyinVarint(value);
  for (var i = 0; i < bytes.length; i++) out.push(bytes[i]);
}

function douyinPushFieldBytes(out, field, value) {
  if (value == null) return;
  var bytes = typeof value === 'string' ? huyaUtf8Encode(value) : huyaToBytes(value);
  if (!bytes.length) return;
  douyinPushVarint(out, (field << 3) | 2);
  douyinPushVarint(out, bytes.length);
  for (var i = 0; i < bytes.length; i++) out.push(bytes[i]);
}

function douyinPushFieldInt(out, field, value) {
  if (!douyinNonZero(value)) return;
  douyinPushVarint(out, field << 3);
  douyinPushVarint(out, value);
}

function douyinReadVarint(bytes, state) {
  if (typeof BigInt === 'function') {
    var result = 0n;
    var shift = 0n;
    var count = 0;
    while (state.pos < bytes.length && count < 10) {
      var b = bytes[state.pos++];
      count++;
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) {
        if (result <= 9007199254740991n) return Number(result);
        return result;
      }
      shift += 7n;
    }
    throw new Error('protobuf varint 无效');
  }
  var value = 0;
  var mul = 1;
  var c = 0;
  while (state.pos < bytes.length && c < 10) {
    var byte = bytes[state.pos++];
    c++;
    value += (byte & 0x7f) * mul;
    if ((byte & 0x80) === 0) return value;
    mul *= 128;
  }
  throw new Error('protobuf varint 无效');
}

function douyinReadBytes(bytes, state) {
  var len = Number(douyinReadVarint(bytes, state));
  if (!isFinite(len) || len < 0 || state.pos + len > bytes.length) throw new Error('protobuf 字节越界');
  var out = bytes.slice(state.pos, state.pos + len);
  state.pos += len;
  return out;
}

function douyinSkipField(bytes, state, wireType) {
  if (wireType === 0) { douyinReadVarint(bytes, state); return; }
  if (wireType === 1) {
    if (state.pos + 8 > bytes.length) throw new Error('protobuf fixed64 截断');
    state.pos += 8;
    return;
  }
  if (wireType === 2) {
    var len = Number(douyinReadVarint(bytes, state));
    if (!isFinite(len) || len < 0 || state.pos + len > bytes.length) throw new Error('protobuf 字段越界');
    state.pos += len;
    return;
  }
  if (wireType === 5) {
    if (state.pos + 4 > bytes.length) throw new Error('protobuf fixed32 截断');
    state.pos += 4;
    return;
  }
  throw new Error('protobuf wire 类型不支持');
}

function douyinEncodePushFrame(frame) {
  frame = frame || {};
  var out = [];
  douyinPushFieldInt(out, 1, frame.seqId);
  douyinPushFieldInt(out, 2, frame.logId);
  douyinPushFieldInt(out, 3, frame.service);
  douyinPushFieldInt(out, 4, frame.method);
  if (Array.isArray(frame.headers)) {
    frame.headers.forEach(function (entry) { douyinPushFieldBytes(out, 5, entry); });
  } else if (frame.headers && typeof frame.headers === 'object') {
    Object.keys(frame.headers).forEach(function (key) {
      var entry = [];
      douyinPushFieldBytes(entry, 1, String(key));
      douyinPushFieldBytes(entry, 2, String(frame.headers[key]));
      douyinPushFieldBytes(out, 5, new Uint8Array(entry));
    });
  }
  douyinPushFieldBytes(out, 6, frame.payloadEncoding);
  douyinPushFieldBytes(out, 7, frame.payloadType);
  douyinPushFieldBytes(out, 8, frame.payload);
  return new Uint8Array(out);
}

function douyinDecodePushFrame(value) {
  var bytes = huyaToBytes(value);
  var state = { pos: 0 };
  var frame = {
    seqId: 0,
    logId: 0,
    service: 0,
    method: 0,
    headers: [],
    payloadEncoding: '',
    payloadType: '',
    payload: new Uint8Array(0)
  };
  while (state.pos < bytes.length) {
    var key = Number(douyinReadVarint(bytes, state));
    var field = Math.floor(key / 8);
    var wire = key & 7;
    if (field === 1 && wire === 0) frame.seqId = douyinReadVarint(bytes, state);
    else if (field === 2 && wire === 0) frame.logId = douyinReadVarint(bytes, state);
    else if (field === 3 && wire === 0) frame.service = douyinReadVarint(bytes, state);
    else if (field === 4 && wire === 0) frame.method = douyinReadVarint(bytes, state);
    else if (field === 5 && wire === 2) frame.headers.push(douyinReadBytes(bytes, state));
    else if (field === 6 && wire === 2) frame.payloadEncoding = huyaUtf8Decode(douyinReadBytes(bytes, state));
    else if (field === 7 && wire === 2) frame.payloadType = huyaUtf8Decode(douyinReadBytes(bytes, state));
    else if (field === 8 && wire === 2) frame.payload = douyinReadBytes(bytes, state);
    else douyinSkipField(bytes, state, wire);
  }
  return frame;
}

function douyinDecodeResponseMessage(value) {
  var bytes = huyaToBytes(value);
  var state = { pos: 0 };
  var message = { method: '', payload: new Uint8Array(0), msgId: 0 };
  while (state.pos < bytes.length) {
    var key = Number(douyinReadVarint(bytes, state));
    var field = Math.floor(key / 8);
    var wire = key & 7;
    if (field === 1 && wire === 2) message.method = huyaUtf8Decode(douyinReadBytes(bytes, state));
    else if (field === 2 && wire === 2) message.payload = douyinReadBytes(bytes, state);
    else if (field === 3 && wire === 0) message.msgId = douyinReadVarint(bytes, state);
    else douyinSkipField(bytes, state, wire);
  }
  return message;
}

function douyinDecodeResponse(value) {
  var bytes = huyaToBytes(value);
  var state = { pos: 0 };
  var response = {
    messages: [],
    cursor: '',
    fetchInterval: 0,
    now: 0,
    internalExt: '',
    fetchType: 0,
    routeParams: '',
    heartbeatDuration: 0,
    needAck: false,
    pushServer: '',
    liveCursor: '',
    historyNoMore: false
  };
  while (state.pos < bytes.length) {
    var key = Number(douyinReadVarint(bytes, state));
    var field = Math.floor(key / 8);
    var wire = key & 7;
    if (field === 1 && wire === 2) response.messages.push(douyinDecodeResponseMessage(douyinReadBytes(bytes, state)));
    else if (field === 2 && wire === 2) response.cursor = huyaUtf8Decode(douyinReadBytes(bytes, state));
    else if (field === 3 && wire === 0) response.fetchInterval = Number(douyinReadVarint(bytes, state));
    else if (field === 4 && wire === 0) response.now = Number(douyinReadVarint(bytes, state));
    else if (field === 5 && wire === 2) response.internalExt = huyaUtf8Decode(douyinReadBytes(bytes, state));
    else if (field === 6 && wire === 0) response.fetchType = Number(douyinReadVarint(bytes, state));
    else if (field === 7 && wire === 2) response.routeParams = huyaUtf8Decode(douyinReadBytes(bytes, state));
    else if (field === 8 && wire === 0) response.heartbeatDuration = Number(douyinReadVarint(bytes, state));
    else if (field === 9 && wire === 0) response.needAck = Number(douyinReadVarint(bytes, state)) !== 0;
    else if (field === 10 && wire === 2) response.pushServer = huyaUtf8Decode(douyinReadBytes(bytes, state));
    else if (field === 11 && wire === 2) response.liveCursor = huyaUtf8Decode(douyinReadBytes(bytes, state));
    else if (field === 12 && wire === 0) response.historyNoMore = Number(douyinReadVarint(bytes, state)) !== 0;
    else douyinSkipField(bytes, state, wire);
  }
  return response;
}

function douyinDecodeChatMessage(value) {
  var bytes = huyaToBytes(value);
  var state = { pos: 0 };
  var chat = { user: '', text: '', userId: 0 };
  while (state.pos < bytes.length) {
    var key = Number(douyinReadVarint(bytes, state));
    var field = Math.floor(key / 8);
    var wire = key & 7;
    if (field === 2 && wire === 2) {
      var userBytes = douyinReadBytes(bytes, state);
      var userState = { pos: 0 };
      while (userState.pos < userBytes.length) {
        var userKey = Number(douyinReadVarint(userBytes, userState));
        var userField = Math.floor(userKey / 8);
        var userWire = userKey & 7;
        if (userField === 1 && userWire === 0) chat.userId = douyinReadVarint(userBytes, userState);
        else if (userField === 3 && userWire === 2) chat.user = huyaUtf8Decode(douyinReadBytes(userBytes, userState));
        else douyinSkipField(userBytes, userState, userWire);
      }
    } else if (field === 3 && wire === 2) {
      chat.text = huyaUtf8Decode(douyinReadBytes(bytes, state));
    } else {
      douyinSkipField(bytes, state, wire);
    }
  }
  return chat;
}

function douyinGiftMessage(msg) {
  function fields(bytes) {
    var result = {}, state = { pos: 0 };
    while (state.pos < bytes.length) {
      var key = Number(douyinReadVarint(bytes, state)), tag = key >>> 3, wire = key & 7;
      if (wire === 0) result[tag] = douyinReadVarint(bytes, state);
      else if (wire === 2) result[tag] = douyinReadBytes(bytes, state);
      else douyinSkipField(bytes, state, wire);
    }
    return result;
  }
  var data = fields(msg.payload);
  if (!data[7] || !data[15]) return null;
  var name = fields(data[7])[3], gift = fields(data[15])[16];
  if (!name || !gift) return null;
  return specialChat('gift', huyaUtf8Decode(name), giftText(huyaUtf8Decode(gift), data[5] || data[6]), msg.msgId);
}

function douyinParseResponseDanmu(value) {
  var response = douyinDecodeResponse(value);
  var out = [];
  response.messages.forEach(function (msg) {
    if (!msg || msg.method !== 'WebcastChatMessage') return;
    try {
      var chat = douyinDecodeChatMessage(msg.payload);
      if (chat && String(chat.text || '').trim()) out.push({ user: chat.user || '', text: chat.text });
    } catch (e) { /* 单条坏包忽略 */ }
  });
  return out;
}

function douyinIsGzip(value) {
  var bytes = huyaToBytes(value);
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

function douyinDecompressGzip(value) {
  if (!douyinIsGzip(value)) return Promise.resolve(huyaToBytes(value));
  return danmuDecompressBytes(value, 'gzip');
}

/* 抖音弹幕客户端：webcast push v2 WebSocket
 *  - PushFrame(protobuf) 心跳 payloadType=hb；
 *  - msg 帧 payload 通常为 gzip 压缩的 Response，浏览器用 DecompressionStream('gzip')；
 *  - needAck 时回发 ack 帧（携带原 logId 与 internalExt）；
 *  - 仅消费 method=WebcastChatMessage 的聊天消息。 */
// 安卓使用官网公开直播页的聊天列表，不把页面脚本接入应用桥。
var douyinChatSerial = 0;
function androidDouyinChat(webId, onDanmu, onStatus) {
  var id = ++douyinChatSerial, timer, active = false, enabled = true, retries = 0;
  function command(action) {
    window.LiveHubFullscreen.postMessage(JSON.stringify({ action: action, id: id, room: String(webId) }));
  }
  function receive(event) {
    if (!enabled || !event.detail || event.detail.id !== id || !Array.isArray(event.detail.rows)) return;
    clearTimeout(timer);
    if (!active) { active = true; onStatus('connected'); }
    event.detail.rows.forEach(function (row) {
      if (!Array.isArray(row) || !row[1]) return;
      if (row[2] === 'paid' || row[2] === 'gift') {
        var special = specialChat(row[2], row[0], row[1], row[3]);
        if (special) onDanmu(special);
      } else onDanmu({user: String(row[0]), text: String(row[1]), color: '#FFFFFF'});
    });
  }
  function resume() {
    clearTimeout(timer);
    active = false;
    if (!enabled || document.hidden) { command('chatStop'); return; }
    onStatus('connecting');
    // 先让视频解码器和 GPU 完成起播，再加载聊天室。
    timer = setTimeout(function () {
      command('chatStart');
      timer = setTimeout(function () {
        if (retries++ < 1) { resume(); return; }
        onStatus('unavailable', '未收到公开弹幕');
      }, 30000);
    }, 1200);
  }
  return {
    setVisible: function (visible) {
      if (enabled === visible) return;
      enabled = visible;
      retries = 0;
      resume();
      if (!enabled) onStatus('closed');
    },
    start: function () {
      window.addEventListener('livehub-chat', receive);
      document.addEventListener('visibilitychange', resume);
      resume();
    },
    stop: function () {
      clearTimeout(timer);
      window.removeEventListener('livehub-chat', receive);
      document.removeEventListener('visibilitychange', resume);
      command('chatStop');
    }
  };
}

function DouyinDanmuClient(roomId, onDanmu, onStatus) {
  this.roomId = roomId;
  this.onDanmu = onDanmu;
  this.onStatus = typeof onStatus === 'function' ? onStatus : null;
  this.ws = null;
  this.heartbeat = null;
  this.closed = false;
  this.retries = 0;
  this.connectTimer = null;
  this.watchdog = null;
  this.reconnectTimer = null;
  this.uniqueId = '';
}
DouyinDanmuClient.prototype._emitStatus = function (status, detail) {
  if (status !== 'closed' && this.closed) return;
  if (this.onStatus) { try { this.onStatus(status, detail || ''); } catch (e) { /* ignore */ } }
};
DouyinDanmuClient.prototype._emitDanmu = function (msg) {
  if (this.closed || !msg || !this.onDanmu) return;
  try { this.onDanmu(msg); } catch (e) { /* ignore */ }
};
DouyinDanmuClient.prototype._buildWsUrl = function () {
  var host = DOUYIN_WS_HOSTS[this.retries % DOUYIN_WS_HOSTS.length];
  if (!this.uniqueId) {
    this.uniqueId = String(Math.floor(1000000000000000 + Math.random() * 9000000000000000));
  }
  var params = [
    ['app_name', 'douyin_web'],
    ['version_code', '180800'],
    ['webcast_sdk_version', '1.3.0'],
    ['update_version_code', '1.3.0'],
    ['compress', 'gzip'],
    ['device_platform', 'web'],
    ['cookie_enabled', 'true'],
    ['screen_width', '1536'],
    ['screen_height', '864'],
    ['browser_language', 'zh-CN'],
    ['browser_platform', 'Win32'],
    ['browser_name', 'Mozilla'],
    ['browser_online', 'true'],
    ['tz_name', 'Asia/Shanghai'],
    ['aid', '6383'],
    ['live_id', '1'],
    ['did_rule', '3'],
    ['endpoint', 'live_pc'],
    ['support_wrds', '1'],
    ['user_unique_id', this.uniqueId],
    ['im_path', '/webcast/im/fetch/'],
    ['identity', 'audience'],
    ['need_persist_msg_count', '15'],
    ['room_id', String(this.roomId)],
    ['heartbeatDuration', '0']
  ];
  var query = params.map(function (pair) {
    return encodeURIComponent(pair[0]) + '=' + encodeURIComponent(pair[1]);
  }).join('&');
  return 'wss://' + host + '/webcast/im/push/v2/?' + query;
};
DouyinDanmuClient.prototype.start = function () {
  var self = this;
  if (this.closed) return;
  if (!this.retries) this._emitStatus('connecting');
  try {
    this.ws = new WebSocket(wsProxied(this._buildWsUrl()));
  } catch (e) { this._scheduleReconnect(); return; }
  this.ws.binaryType = 'arraybuffer';

  this.connectTimer = setTimeout(function () {
    self.connectTimer = null;
    try { self.ws && self.ws.close(); } catch (e) {}
    self._scheduleReconnect();
  }, 10000);

  this.ws.onopen = function () {
    clearTimeout(self.connectTimer);
    self.connectTimer = null;
    self.confirmed = false;
    clearInterval(self.heartbeat);
    self.heartbeat = setInterval(function () {
      self._sendFrame(douyinEncodePushFrame({ payloadType: 'hb' }));
    }, 10000);
    self._armWatchdog();
  };
  this.ws.onmessage = function (ev) {
    self._armWatchdog();
    var data = ev && ev.data;
    if (data && typeof data.arrayBuffer === 'function') {
      data.arrayBuffer().then(function (buffer) {
        if (!self.closed) self._handleBytes(new Uint8Array(buffer));
      }, function () {});
      return;
    }
    self._handleBytes(huyaToBytes(data));
  };
  // 浏览器的 error 后还会收到 close，只由 close 安排重连。
  this.ws.onclose = function () {
    clearTimeout(self.connectTimer);
    self.connectTimer = null;
    clearInterval(self.heartbeat);
    self.heartbeat = null;
    clearTimeout(self.watchdog);
    self.watchdog = null;
    self.ws = null;
    if (!self.closed) self._scheduleReconnect();
  };
};
DouyinDanmuClient.prototype._sendFrame = function (bytes) {
  if (!this.ws || this.ws.readyState !== 1) return false;
  try { this.ws.send(bytes); return true; } catch (e) { return false; }
};
DouyinDanmuClient.prototype._handleBytes = function (bytes) {
  var self = this;
  if (!bytes || !bytes.length) return;
  var socket = this.ws;
  var frame;
  try { frame = douyinDecodePushFrame(bytes); } catch (e) { return; }
  if (!frame || frame.payloadType !== 'msg' || !frame.payload || !frame.payload.length) return;
  var decompressed = douyinIsGzip(frame.payload)
    ? douyinDecompressGzip(frame.payload)
    : Promise.resolve(frame.payload);
  decompressed.then(function (plain) {
    if (self.closed || self.ws !== socket) return;
    var response;
    try { response = douyinDecodeResponse(plain); } catch (e) { return; }
    if (!self.confirmed) {
      self.confirmed = true;
      self.retries = 0;
      self._emitStatus('connected');
    }
    if (response.needAck) {
      self._sendFrame(douyinEncodePushFrame({
        logId: frame.logId,
        payloadType: 'ack',
        payload: huyaUtf8Encode(response.internalExt || '')
      }));
    }
    response.messages.forEach(function (msg) {
      if (msg && msg.method === 'WebcastGiftMessage') {
        try { self._emitDanmu(douyinGiftMessage(msg)); } catch (e) { /* 忽略损坏的单条礼物 */ }
        return;
      }
      if (!msg || msg.method !== 'WebcastChatMessage') return;
      try {
        var chat = douyinDecodeChatMessage(msg.payload);
        var text = String(chat && chat.text || '');
        if (!text.trim()) return;
        self._emitDanmu({ user: chat.user || '', text: text, color: '#FFFFFF' });
      } catch (e) { /* ignore */ }
    });
  }).catch(function () { /* 解压失败只跳过该帧 */ });
};
DouyinDanmuClient.prototype._scheduleReconnect = function () {
  var self = this;
  if (this.closed || this.reconnectTimer) return;
  if (this.retries >= 3) this._emitStatus('unavailable', '后台自动重试');
  else this._emitStatus('reconnecting');
  var delay = Math.min(2000 * Math.pow(2, this.retries), 60000);
  this.retries++;
  this.reconnectTimer = setTimeout(function () {
    self.reconnectTimer = null;
    if (!self.closed) self.start();
  }, delay);
};
DouyinDanmuClient.prototype._armWatchdog = function () {
  var self = this;
  clearTimeout(this.watchdog);
  this.watchdog = setTimeout(function () {
    self.watchdog = null;
    try { self.ws && self.ws.close(); } catch (e) {}
    self._scheduleReconnect();
  }, 60000);
};
DouyinDanmuClient.prototype.stop = function () {
  var wasClosed = this.closed;
  this.closed = true;
  clearInterval(this.heartbeat);
  clearTimeout(this.connectTimer);
  clearTimeout(this.watchdog);
  clearTimeout(this.reconnectTimer);
  this.heartbeat = null;
  this.connectTimer = null;
  this.watchdog = null;
  this.reconnectTimer = null;
  if (this.ws) {
    this.ws.onopen = null;
    this.ws.onmessage = null;
    this.ws.onerror = null;
    this.ws.onclose = null;
    try { this.ws.close(); } catch (e) {}
    this.ws = null;
  }
  if (!wasClosed) this._emitStatus('closed');
};
DouyinDanmuClient.prototype.close = DouyinDanmuClient.prototype.stop;

/* ---------------- 统一入口 ---------------- */
var PlatformAdapter = {
  _adapters: {
    bilibili: BiliAdapter,
    douyu: DouyuAdapter,
    huya: HuyaAdapter,
    douyin: DouyinAdapter
  },
  get: function (platform) {
    return this._adapters[platform] || null;
  },
  normalizeRoomId: normalizeRoomId,
  detectPlatformFromInput: detectPlatformFromInput,
  parseRoomInput: parseRoomInput,
  mediaProxied: mediaProxied,
  playbackReferer: playbackReferer,
  playbackUserAgent: playbackUserAgent,
  webPlayableStream: webPlayableStream
};

/* ---------------- 极简 protobuf 读取器（斗鱼/抖音用） ---------------- */
class PbReader {
  constructor(bytes) { this.b = bytes; this.pos = 0; }
  eof() { return this.pos >= this.b.length; }
  varint() {
    let result = 0, shift = 0, cur;
    do {
      if (this.eof()) return result >>> 0;
      cur = this.b[this.pos++];
      result |= (cur & 0x7f) << shift;
      shift += 7;
    } while (cur & 0x80 && shift < 32);
    return result >>> 0;
  }
  bytes() {
    const len = this.varint();
    const out = this.b.slice(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }
  skip() {
    const key = this.varint(), tag = key & 7;
    if (tag === 0) this.varint();
    else if (tag === 2) {
      const len = this.varint();
      this.pos = Math.min(this.pos + len, this.b.length);
    }
    else if (tag === 5) this.pos += 4;
    else if (tag === 1) this.pos += 8;
    else throw new Error('pb bad tag');
  }
}

/* Node 测试入口；浏览器中 module 未定义，不影响全局 PlatformAdapter。 */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    PlatformAdapter: PlatformAdapter,
    md5hex: md5hex,
    biliSignParams: biliSignParams,
    _resetBiliCaches: function () {
      biliGuestCache = null;
      biliGuestPending = null;
      biliWbiCache = { key: '', mixin: '', ts: 0 };
      biliWbiPending = null;
    },
    normalizeRoomId: normalizeRoomId,
    detectPlatformFromInput: detectPlatformFromInput,
    parseRoomInput: parseRoomInput,
    stripHtmlText: stripHtmlText,
    normalizeCoverUrl: normalizeCoverUrl,
    biliParseRoomList: biliParseRoomList,
    douyuParseRoomList: douyuParseRoomList,
    huyaParseRoomList: huyaParseRoomList,
    huyaParseSearch: huyaParseSearch,
    douyinParseSearch: douyinParseSearch,
    mediaProxied: mediaProxied,
    playbackReferer: playbackReferer,
    playbackUserAgent: playbackUserAgent,
    webPlayableStream: webPlayableStream,
    biliExtractPlayInfo: biliExtractPlayInfo,
    douyuComputeAuth: douyuComputeAuth,
    douyuBuildPlayForm: douyuBuildPlayForm,
    douyuEncryptionUsable: douyuEncryptionUsable,
    douyuExtractStream: douyuExtractStream,
    extractDouyinStreams: extractDouyinStreams,
    buildHuyaFlvUrl: buildHuyaFlvUrl,
    buildHuyaHlsUrl: buildHuyaHlsUrl,
    HUYA_PLAY_USER_AGENT: HUYA_PLAY_USER_AGENT,
    huyaEncodeWupTokenRequest: huyaEncodeWupTokenRequest,
    huyaDecodeWupTokenResponse: huyaDecodeWupTokenResponse,
    huyaWupTokenExpiry: huyaWupTokenExpiry,
    huyaRequestNativeToken: huyaRequestNativeToken,
    huyaAppendFlvCandidates: huyaAppendFlvCandidates,
    huyaAppendHlsCandidates: huyaAppendHlsCandidates,
    huyaRotateViewerUid: huyaRotateViewerUid,
    huyaResetViewerIdentity: huyaResetViewerIdentity,
    extractHuyaStreams: extractHuyaStreams,
    extractHuyaPageStreams: extractHuyaPageStreams,
    huyaPageConfig: huyaPageConfig,
    huyaParseAssignedJson: huyaParseAssignedJson,
    danmuDecompressBytes: danmuDecompressBytes,
    biliEncodePacket: biliEncodePacket,
    biliDecodePackets: biliDecodePackets,
    biliParseDanmuJson: biliParseDanmuJson,
    biliParseDanmuPacket: biliParseDanmuPacket,
    douyuGetDid: douyuGetDid,
    douyuSttUnescape: douyuSttUnescape,
    douyuParseStt: douyuParseStt,
    douyuEncodeFrame: douyuEncodeFrame,
    douyuDecodeFrames: douyuDecodeFrames,
    douyuParseDanmu: douyuParseDanmu,
    huyaEncodeJceCommand: huyaEncodeJceCommand,
    huyaEncodeHuyaRegisterGroup: huyaEncodeHuyaRegisterGroup,
    huyaEncodeHuyaRegisterUser: huyaEncodeHuyaRegisterUser,
    huyaDecodeWebSocketCommand: huyaDecodeWebSocketCommand,
    huyaDecodePushMessage: huyaDecodePushMessage,
    huyaDecodeDanmuFrames: huyaDecodeDanmuFrames,
    huyaDecodeDanmuFrame: huyaDecodeDanmuFrame,
    huyaParseDanmuChannelIds: huyaParseDanmuChannelIds,
    huyaParseSearch: huyaParseSearch,
    douyinEncodePushFrame: douyinEncodePushFrame,
    douyinDecodePushFrame: douyinDecodePushFrame,
    douyinDecodeResponse: douyinDecodeResponse,
    douyinDecodeResponseMessage: douyinDecodeResponseMessage,
    douyinGiftMessage: douyinGiftMessage,
    douyinDecodeChatMessage: douyinDecodeChatMessage,
    douyinParseResponseDanmu: douyinParseResponseDanmu,
    douyinIsGzip: douyinIsGzip,
    douyinDecompressGzip: douyinDecompressGzip
  };
}
