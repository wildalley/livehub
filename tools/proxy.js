#!/usr/bin/env node
/* ============================================================
 * LiveHub · 本地代理服务器（零依赖，Node >= 16）
 *
 * 用途：
 *  1. HTTP 转发：GET/HEAD /proxy?url=<encoded>  -> 目标地址
 *     用于房间信息 / 流地址 / 弹幕握手等跨域请求（规避 CORS）
 *  2. WebSocket 转发：/ws?target=<ws-url>       -> 目标 wss/ws
 *     用于 B站/斗鱼/虎牙/抖音弹幕 WS（浏览器直连被拦时走此通道）
 *
 * 启动：node tools/proxy.js [port] [静态根目录]
 *   - 默认端口 8787
 *   - 提供静态根目录时，同时作为静态文件服务器托管页面（页面与代理同源，免配置）
 *     例：node tools/proxy.js 8095 .   （在项目根目录执行）
 * ============================================================ */

'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const net = require('net');
const tls = require('tls');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { proxyStream } = require('./stream-proxy');
const { buildWsHeaders } = require('./ws-headers');

const PORT = parseInt(process.argv[2], 10) || 8787;
/* 默认只绑定回环地址；确需局域网访问时显式设置 LIVEHUB_PROXY_HOST=0.0.0.0 */
const HOST = process.env.LIVEHUB_PROXY_HOST || '127.0.0.1';
/* 静态根目录：第三个参数指定（相对当前工作目录）；未指定则纯代理模式 */
const STATIC_ROOT = process.argv[3] ? path.resolve(process.cwd(), process.argv[3]) : null;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.m3u8': 'application/vnd.apple.mpegurl',
};

/* ---------------- 静态文件托管 ---------------- */
function serveStatic(req, res) {
  if (!STATIC_ROOT) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); } catch (e) { return false; }
  if (pathname === '/') pathname = '/index.html';

  const filePath = path.join(STATIC_ROOT, pathname);
  // 防目录穿越：规范化后必须仍位于静态根内
  const relative = path.relative(STATIC_ROOT, filePath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden');
    return true;
  }

  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found: ' + pathname);
      return;
    }
    const headers = {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0',
    };
    res.writeHead(200, headers);
    if (req.method === 'HEAD') { res.end(); return; }
    const stream = fs.createReadStream(filePath);
    stream.pipe(res);
    stream.on('error', () => { res.end(); });
  });
  return true;
}

/* ---------------- CORS 头 ---------------- */
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

function stripConflictingHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders || typeof rawHeaders !== 'object') return out;
  for (const key of Object.keys(rawHeaders)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || lower.startsWith('access-control-')) continue;
    out[key] = rawHeaders[key];
  }
  return out;
}

function setCorsHeaders(headers) {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase().startsWith('access-control-')) delete headers[key];
  }
  headers['Access-Control-Allow-Origin'] = '*';
  headers['Access-Control-Allow-Methods'] = 'GET, HEAD, POST, OPTIONS';
  headers['Access-Control-Allow-Headers'] = 'Content-Type, Range, If-Range, Referer, X-LiveHub-Proxy, X-LiveHub-Referer, X-LiveHub-Cookie, X-LiveHub-Origin, X-LiveHub-UA';
  headers['Access-Control-Expose-Headers'] = 'Date, Content-Type, Content-Length';
}

/* ---------------- B站官方扫码登录（Passport QR） ---------------- */
function extractBiliCookiesFromPoll(setCookies, redirectUrl) {
  const cookies = {};
  const list = Array.isArray(setCookies) ? setCookies : (setCookies ? [setCookies] : []);
  for (const raw of list) {
    const first = String(raw || '').split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) {
      const k = first.slice(0, eq).trim();
      const v = first.slice(eq + 1).trim();
      if (k && v) cookies[k] = v;
    }
  }
  if (redirectUrl) {
    try {
      const ru = new URL(redirectUrl);
      ['SESSDATA', 'bili_jct', 'DedeUserID'].forEach((k) => {
        const val = ru.searchParams.get(k);
        if (val && !cookies[k]) cookies[k] = val;
      });
    } catch (e) { /* ignore malformed redirect url */ }
  }
  return {
    sessdata: cookies.SESSDATA || '',
    biliJct: cookies.bili_jct || '',
    dedeUserId: cookies.DedeUserID || ''
  };
}

function fetchUpstreamJson(targetUrl, extraHeaders) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: 'GET',
      headers: Object.assign({
        'Referer': 'https://www.bilibili.com/',
        'Origin': 'https://www.bilibili.com',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
        'Accept': 'application/json, text/plain, */*'
      }, extraHeaders || {}),
      agent: false,
      timeout: 12000
    }, (up) => {
      const chunks = [];
      up.on('data', (c) => chunks.push(c));
      up.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: up.statusCode, headers: up.headers, json: JSON.parse(raw) });
        } catch (e) {
          reject(new Error('B站返回非 JSON 响应（HTTP ' + up.statusCode + '）'));
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('请求 B站超时')));
    req.end();
  });
}

function sendProxyJson(res, statusCode, body) {
  const h = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  setCorsHeaders(h);
  res.writeHead(statusCode, h);
  res.end(JSON.stringify(body));
}

function handleBiliQr(req, res, u) {
  if (u.pathname === '/bili-qr/generate') {
    fetchUpstreamJson('https://passport.bilibili.com/x/passport-login/web/qrcode/generate')
      .then((resp) => {
        const data = resp.json && resp.json.data;
        if (!resp.json || resp.json.code !== 0 || !data || !data.url || !data.qrcode_key) {
          return sendProxyJson(res, 502, { ok: false, error: (resp.json && resp.json.message) || '生成 B站二维码失败' });
        }
        sendProxyJson(res, 200, { ok: true, url: data.url, qrcodeKey: data.qrcode_key });
      })
      .catch((err) => sendProxyJson(res, 502, { ok: false, error: err.message }));
    return true;
  }

  if (u.pathname === '/bili-qr/poll') {
    const key = (u.searchParams.get('qrcode_key') || '').trim();
    if (!key || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) {
      sendProxyJson(res, 400, { ok: false, error: '无效的 qrcode_key' });
      return true;
    }
    const pollUrl = 'https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=' + encodeURIComponent(key);
    fetchUpstreamJson(pollUrl)
      .then((resp) => {
        const data = (resp.json && resp.json.data) || {};
        const code = typeof data.code === 'number' ? data.code : -1;
        const extracted = code === 0
          ? extractBiliCookiesFromPoll(resp.headers['set-cookie'], data.url)
          : { sessdata: '', biliJct: '', dedeUserId: '' };
        sendProxyJson(res, 200, {
          ok: true,
          code: code,
          message: data.message || '',
          sessdata: extracted.sessdata,
          biliJct: extracted.biliJct,
          dedeUserId: extracted.dedeUserId
        });
      })
      .catch((err) => sendProxyJson(res, 502, { ok: false, error: err.message }));
    return true;
  }

  if (u.pathname === '/bili-qr/nav') {
    const cookie = String(req.headers['x-livehub-cookie'] || '').trim();
    if (!cookie) {
      sendProxyJson(res, 200, { ok: true, isLogin: false });
      return true;
    }
    fetchUpstreamJson('https://api.bilibili.com/x/web-interface/nav', { Cookie: cookie })
      .then((resp) => {
        const data = (resp.json && resp.json.data) || {};
        sendProxyJson(res, 200, {
          ok: true,
          isLogin: !!data.isLogin,
          uname: data.uname || '',
          face: data.face || '',
          mid: data.mid || 0,
          vipStatus: data.vipStatus || 0
        });
      })
      .catch((err) => sendProxyJson(res, 502, { ok: false, error: err.message }));
    return true;
  }

  return false;
}

/* 与应用内 /douyin-room 一样，只读取指定房间在公开页面预载的数据。 */
function douyinRoomFromPage(page, id) {
  for (const chunk of page.split('self.__pace_f.push(').slice(1)) {
    const end = chunk.indexOf('</script>');
    if (end < 0) continue;
    const raw = chunk.slice(0, end);
    if (!raw.includes('roomStore')) continue;
    try {
      const packet = JSON.parse(raw.slice(0, raw.lastIndexOf(')')));
      const tree = JSON.parse(packet[1].slice(packet[1].indexOf(':') + 1));
      const info = tree[3].state.roomStore.roomInfo;
      const room = info.room;
      if (info.web_rid !== id || room.status == null) continue;
      return {
        id_str: room.id_str, status: room.status, title: room.title,
        user_count_str: room.user_count_str,
        owner: { nickname: room.owner?.nickname, avatar_thumb: room.owner?.avatar_thumb }
      };
    } catch (_) { /* 非房间数据 */ }
  }
  return null;
}

async function douyinPublicRoom(id) {
  const home = 'https://live.douyin.com/';
  const headers = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' };
  const signal = AbortSignal.timeout(8000);
  const first = await fetch(home, { headers, signal, redirect: 'manual' });
  const values = first.headers.getSetCookie ? first.headers.getSetCookie()
    : (first.headers.get('set-cookie') || '').split(/,\s*(?=[\w-]+=)/);
  const cookies = values.map(value => value.split(';')[0])
    .filter(value => /^(ttwid|UIFID_TEMP)=/.test(value)).join('; ');
  if (first.body) await first.body.cancel();
  const response = await fetch(home + id, {
    headers: { ...headers, Referer: home, Cookie: cookies }, signal, redirect: 'manual'
  });
  if (!response.ok || !response.body) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 6 * 1024 * 1024) return null;
    chunks.push(chunk);
  }
  return douyinRoomFromPage(Buffer.concat(chunks).toString('utf8'), id);
}

/* ---------------- HTTP 转发 ---------------- */
function handleProxy(req, res, targetUrl) {
  let u;
  try { u = new URL(targetUrl); } catch (e) {
    const h = { 'Content-Type': 'application/json' };
    setCorsHeaders(h);
    res.writeHead(400, h);
    res.end(JSON.stringify({ error: 'invalid url' }));
    return;
  }

  // referer 既支持请求头，也支持 /proxy?url=...&referer=... 的 query 形式
  // （platforms.js 的 proxied() 使用 query，避免浏览器预检复杂化）
  let referer = u.origin + '/';
  let origin = '';
  let customUserAgent = '';
  try {
    const reqUrl = new URL(req.url, 'http://localhost');
    referer = req.headers['x-livehub-referer'] ||
      reqUrl.searchParams.get('referer') || referer;
    origin = req.headers['x-livehub-origin'] ||
      reqUrl.searchParams.get('origin') || '';
    customUserAgent = String(req.headers['x-livehub-ua'] || reqUrl.searchParams.get('ua') || '')
      .replace(/[\r\n]+/g, ' ').trim().slice(0, 512);
  } catch (e) { /* 保底使用目标 origin */ }

  const lib = u.protocol === 'https:' ? https : http;
  const headers = {
    // 常见站点要求 Referer/UA 才返回有效数据
    'Referer': referer,
    'User-Agent': customUserAgent || req.headers['user-agent'] ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  };
  if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
  if (req.headers['content-length']) headers['Content-Length'] = req.headers['content-length'];
  if (req.headers.accept) headers['Accept'] = req.headers.accept;
  if (req.headers['accept-language']) headers['Accept-Language'] = req.headers['accept-language'];
  if (origin) headers['Origin'] = origin;
  if (req.headers['x-livehub-cookie']) headers['Cookie'] = req.headers['x-livehub-cookie'];

  const upstream = lib.request({
    protocol: u.protocol,
    hostname: u.hostname,
    port: u.port,
    path: u.pathname + u.search,
    method: req.method,
    headers,
    agent: false,
    timeout: 15000,
  }, (up) => {
    const outHeaders = stripConflictingHeaders(up.headers);
    setCorsHeaders(outHeaders);
    res.writeHead(up.statusCode, outHeaders);
    up.pipe(res);
  });

  upstream.on('error', (err) => {
    if (!res.headersSent) {
      const h = { 'Content-Type': 'application/json' };
      setCorsHeaders(h);
      res.writeHead(502, h);
    }
    res.end(JSON.stringify({ error: 'upstream error: ' + err.message }));
  });
  upstream.on('timeout', () => { upstream.destroy(new Error('timeout')); });
  if (req.method === 'HEAD') upstream.end(); else req.pipe(upstream);
}

/* ---------------- WebSocket 转发 ---------------- */
/* 浏览器 -> 本代理 /ws?target=wss://... ：先完成上游连接与 101 握手，
 * 再向浏览器返回 101，避免浏览器过早触发 onopen 发送认证帧导致丢包。 */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const WS_CONNECT_TIMEOUT_MS = 8000;

function wsAcceptValue(key) {
  return crypto.createHash('sha1').update(String(key || '') + WS_GUID).digest('base64');
}

function writeHttpError(socket, statusCode, statusText, message) {
  if (!socket || socket.destroyed) return;
  const body = String(message || statusText || '');
  try {
    socket.write(
      'HTTP/1.1 ' + statusCode + ' ' + statusText + '\r\n' +
      'Content-Type: text/plain; charset=utf-8\r\n' +
      'Content-Length: ' + Buffer.byteLength(body) + '\r\n' +
      'Connection: close\r\n\r\n' + body
    );
  } catch (e) { /* socket 已关闭 */ }
}

/* 解析一个 WS 帧，返回 { fin, opcode, payload(Buffer), total(帧总长度) } 或 null（数据不足） */
function parseWsFrame(buf) {
  if (buf.length < 2) return null;
  const fin = (buf[0] & 0x80) !== 0;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < offset + 2) return null;
    len = buf.readUInt16BE(offset); offset += 2;
  } else if (len === 127) {
    if (buf.length < offset + 8) return null;
    len = Number(buf.readBigUInt64BE(offset)); offset += 8;
  }
  if (masked) offset += 4;
  if (buf.length < offset + len) return null;
  const payload = Buffer.from(buf.slice(offset, offset + len));
  const mask = masked ? buf.slice(offset - 4, offset) : null;
  if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
  return { fin, opcode, payload, total: offset + len };
}

/* 构造服务端 -> 客户端帧（未掩码）；保留分片帧的 FIN 标志 */
function buildWsFrame(opcode, payload, fin) {
  const len = payload.length;
  const first = (fin === false ? 0 : 0x80) | opcode;
  let head;
  if (len < 126) {
    head = Buffer.from([first, len]);
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = first; head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = first; head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

function handleWebSocket(req, socket) {
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch (e) {
    writeHttpError(socket, 400, 'Bad Request', 'invalid url');
    socket.end();
    return;
  }
  const target = u.searchParams.get('target');
  if (!target) {
    writeHttpError(socket, 400, 'Bad Request', 'missing target');
    socket.end();
    return;
  }
  let tu;
  try { tu = new URL(target); } catch (e) { tu = null; }
  if (!tu || (tu.protocol !== 'ws:' && tu.protocol !== 'wss:')) {
    writeHttpError(socket, 400, 'Bad Request', 'invalid target');
    socket.end();
    return;
  }
  const browserKey = req.headers['sec-websocket-key'];
  if (!browserKey) {
    writeHttpError(socket, 400, 'Bad Request', 'missing Sec-WebSocket-Key');
    socket.end();
    return;
  }

  const key = crypto.randomBytes(16).toString('base64');
  const expectedAccept = wsAcceptValue(key);
  const headers = buildWsHeaders(target, req.headers, key);

  const opts = {
    host: tu.hostname,
    port: Number(tu.port) || (tu.protocol === 'wss:' ? 443 : 80),
  };
  if (tu.protocol === 'wss:' && net.isIP(tu.hostname) === 0) {
    opts.servername = tu.hostname;
  }

  let upstreamBuf = Buffer.alloc(0);
  let frameBuf = Buffer.alloc(0);
  let clientBuf = Buffer.alloc(0);
  let upstreamHandshaked = false;
  let browserHandshaked = false;
  let connectTimer = null;
  let closed = false;
  let sock = null;

  function cleanup() {
    if (closed) return;
    closed = true;
    if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
    try { socket.destroy(); } catch (e) {}
    try { if (sock) sock.destroy(); } catch (e) {}
  }

  function failUpstream(message) {
    console.error('[proxy] WS upstream failed:', message, '->', target);
    if (closed) return;
    if (!browserHandshaked) {
      const body = 'WebSocket upstream failed: ' + message;
      try {
        socket.end(
          'HTTP/1.1 502 Bad Gateway\r\n' +
          'Content-Type: text/plain; charset=utf-8\r\n' +
          'Content-Length: ' + Buffer.byteLength(body) + '\r\n' +
          'Connection: close\r\n\r\n' + body
        );
      } catch (e) { /* socket 已关闭 */ }
      closed = true;
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
      try { if (sock) sock.destroy(); } catch (e) {}
      return;
    } else if (!socket.destroyed) {
      try { socket.write(buildWsFrame(0x8, Buffer.alloc(0))); } catch (e) {}
    }
    cleanup();
  }

  function processUpstreamData() {
    for (;;) {
      const frame = parseWsFrame(frameBuf);
      if (!frame) break;
      frameBuf = frameBuf.slice(frame.total);
      if (frame.opcode === 0x8) { // close
        try { socket.write(buildWsFrame(0x8, frame.payload, frame.fin)); } catch (e) {}
        cleanup();
        return;
      }
      try { socket.write(buildWsFrame(frame.opcode, frame.payload, frame.fin)); } catch (e) {
        cleanup();
        return;
      }
    }
  }

  function processBrowserData() {
    if (!upstreamHandshaked) return;
    for (;;) {
      const frame = parseWsFrame(clientBuf);
      if (!frame) break;
      clientBuf = clientBuf.slice(frame.total);
      if (frame.opcode === 0x8) { // close
        try { sock.write(buildWsFrame(0x8, frame.payload, frame.fin)); } catch (e) {}
        cleanup();
        return;
      }
      if (frame.opcode === 0x9) { // ping -> pong
        try { socket.write(buildWsFrame(0xa, frame.payload, frame.fin)); } catch (e) {}
        continue;
      }
      try { sock.write(buildWsFrame(frame.opcode, frame.payload, frame.fin)); } catch (e) {
        cleanup();
        return;
      }
    }
  }

  const connectFn = tu.protocol === 'wss:' ? tls.connect : net.connect;
  try {
    sock = connectFn(opts, () => {
      if (closed) return;
      try {
        sock.write(headers.join('\r\n') + '\r\n\r\n');
      } catch (e) {
        failUpstream('发送握手失败：' + (e && e.message ? e.message : e));
      }
    });
  } catch (e) {
    failUpstream('创建上游连接失败：' + (e && e.message ? e.message : e));
    return;
  }

  connectTimer = setTimeout(() => {
    connectTimer = null;
    failUpstream('连接上游超时');
  }, WS_CONNECT_TIMEOUT_MS);

  sock.on('data', (chunk) => {
    if (closed) return;
    if (!upstreamHandshaked) {
      upstreamBuf = Buffer.concat([upstreamBuf, chunk]);
      const idx = upstreamBuf.indexOf('\r\n\r\n');
      if (idx === -1) {
        if (upstreamBuf.length > 64 * 1024) failUpstream('上游握手响应过大');
        return;
      }
      const head = upstreamBuf.slice(0, idx).toString('latin1');
      const rest = upstreamBuf.slice(idx + 4);
      const lines = head.split('\r\n');
      const statusLine = lines[0] || '';
      if (!/^HTTP\/1\.[01]\s+101(\s|$)/.test(statusLine)) {
        failUpstream('上游握手失败（' + (statusLine.slice(0, 80) || '空响应') + '）');
        return;
      }
      let acceptHeader = '';
      for (let i = 1; i < lines.length; i++) {
        if (/^sec-websocket-accept\s*:/i.test(lines[i])) {
          acceptHeader = lines[i].slice(lines[i].indexOf(':') + 1).trim();
          break;
        }
      }
      if (acceptHeader && acceptHeader !== expectedAccept) {
        failUpstream('上游握手校验失败');
        return;
      }
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
      upstreamHandshaked = true;
      browserHandshaked = true;
      try {
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Accept: ' + wsAcceptValue(browserKey) + '\r\n\r\n'
        );
      } catch (e) { cleanup(); return; }
      upstreamBuf = Buffer.alloc(0);
      if (rest.length) {
        frameBuf = Buffer.concat([frameBuf, rest]);
        processUpstreamData();
      }
      if (clientBuf.length) processBrowserData();
      return;
    }
    frameBuf = Buffer.concat([frameBuf, chunk]);
    processUpstreamData();
  });

  // 浏览器 -> 代理 -> 目标（客户端帧带掩码，需剥离后重组为未掩码帧转发）
  socket.on('data', (chunk) => {
    if (closed) return;
    clientBuf = Buffer.concat([clientBuf, chunk]);
    if (upstreamHandshaked) processBrowserData();
  });

  socket.on('close', cleanup);
  socket.on('error', cleanup);
  sock.on('error', (err) => {
    if (!upstreamHandshaked) failUpstream(err && err.message ? err.message : '连接错误');
    else cleanup();
  });
  sock.on('close', () => {
    if (closed) return;
    if (!browserHandshaked) failUpstream('上游关闭连接');
    else cleanup();
  });
}

/* ---------------- 路由 ---------------- */
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');

  if (req.method === 'OPTIONS') {
    const h = {};
    setCorsHeaders(h);
    res.writeHead(204, h);
    res.end();
    return;
  }

  const douyinRoom = /^\/douyin-room\/(\d{1,15})$/.exec(u.pathname);
  if (req.method === 'GET' && douyinRoom) {
    douyinPublicRoom(douyinRoom[1])
      .then(room => sendProxyJson(res, room ? 200 : 404, { room }))
      .catch(() => sendProxyJson(res, 502, { error: '公开直播页不可用' }));
    return;
  }

  if (u.pathname === '/proxy') {
    const target = u.searchParams.get('url');
    if (!target) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'missing url param' }));
      return;
    }
    handleProxy(req, res, target);
    return;
  }

  if (u.pathname === '/stream') {
    const target = u.searchParams.get('url');
    const referer = u.searchParams.get('referer') || 'https://www.huya.com/';
    const userAgent = u.searchParams.get('ua') || '';
    if (!target) {
      const h = { 'Content-Type': 'application/json' };
      setCorsHeaders(h);
      res.writeHead(400, h);
      res.end(JSON.stringify({ error: 'missing url param' }));
      return;
    }
    proxyStream(req, res, target, referer, userAgent);
    return;
  }

  if (u.pathname === '/health') {
    const h = { 'Content-Type': 'application/json' };
    setCorsHeaders(h);
    res.writeHead(200, h);
    res.end(JSON.stringify({
      ok: true,
      name: 'livehub-proxy',
      version: '1.2',
      features: ['proxy', 'stream', 'ws', 'bili-qr']
    }));
    return;
  }

  if (u.pathname.startsWith('/bili-qr/')) {
    if (handleBiliQr(req, res, u)) return;
  }

  // 代理协议之外的请求：若配置了静态根目录，则作为静态文件服务器
  // （注意不能放在 OPTIONS 之后，否则预检请求会被静态处理返回 404）
  if (serveStatic(req, res)) return;

  const h404 = { 'Content-Type': 'application/json' };
  setCorsHeaders(h404);
  res.writeHead(404, h404);
  res.end(JSON.stringify({ error: 'not found', routes: ['/proxy?url=', '/stream?url=', '/ws?target=', '/health'] }));
});

server.on('upgrade', (req, socket) => {
  const u = new URL(req.url, 'http://localhost');
  if (u.pathname === '/ws') {
    handleWebSocket(req, socket);
  } else {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.end();
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log('[livehub-proxy] listening on http://' + HOST + ':' + PORT);
    console.log('  HTTP 转发:  /proxy?url=<encoded-url>');
    console.log('  媒体转发:  /stream?url=<encoded-url>');
    console.log('  WS 转发:    /ws?target=<ws-url>');
    console.log('  健康检查:   /health');
    if (STATIC_ROOT) {
      console.log('  静态托管:   ' + STATIC_ROOT + '  (页面地址: http://' + HOST + ':' + PORT + '/index.html)');
    } else {
      console.log('  静态托管:   未启用（传入第三个参数指定静态根目录，如: node tools/proxy.js ' + PORT + ' .）');
    }
  });
}

module.exports = {
  server,
  douyinRoomFromPage,
  stripConflictingHeaders,
  setCorsHeaders,
  extractBiliCookiesFromPoll,
  wsAcceptValue,
  parseWsFrame,
  buildWsFrame,
  handleWebSocket
};
