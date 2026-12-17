'use strict';

/* LiveHub · WebSocket 上游握手头
 * 浏览器经本地 /ws 代理连接平台弹幕网关时，上游只应收到一个与目标站匹配的
 * Origin；同时复用浏览器的 User-Agent，降低网关拒连概率。 */

const { URL } = require('url');
const { sanitizeHeaderValue } = require('./stream-proxy');

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const WS_ORIGINS = [
  ['bilibili.com', 'https://live.bilibili.com'],
  ['hdslb.com', 'https://live.bilibili.com'],
  ['douyu.com', 'https://www.douyu.com'],
  ['huya.com', 'https://www.huya.com'],
  ['douyin.com', 'https://live.douyin.com']
];

function hostMatches(hostname, domain) {
  return hostname === domain || hostname.endsWith('.' + domain);
}

function resolveWsOrigin(target, requestOrigin) {
  let tu;
  try { tu = new URL(target); } catch (e) { tu = null; }
  if (tu) {
    const hostname = tu.hostname.toLowerCase();
    for (let i = 0; i < WS_ORIGINS.length; i++) {
      if (hostMatches(hostname, WS_ORIGINS[i][0])) return WS_ORIGINS[i][1];
    }
  }
  const browserOrigin = sanitizeHeaderValue(requestOrigin);
  if (browserOrigin) return browserOrigin;
  if (tu) return (tu.protocol === 'wss:' ? 'https://' : 'http://') + tu.host;
  return '';
}

function buildWsHeaders(target, requestHeaders, wsKey) {
  const tu = new URL(target);
  const incoming = requestHeaders || {};
  const userAgent = sanitizeHeaderValue(incoming['user-agent']) || DEFAULT_UA;
  const origin = resolveWsOrigin(target, incoming.origin);
  const headers = [
    'GET ' + ((tu.pathname || '/') + tu.search) + ' HTTP/1.1',
    'Host: ' + tu.host,
    'Upgrade: websocket',
    'Connection: Upgrade',
    'Sec-WebSocket-Key: ' + wsKey,
    'Sec-WebSocket-Version: 13',
    'User-Agent: ' + userAgent
  ];
  if (origin) headers.push('Origin: ' + origin);
  return headers;
}

module.exports = {
  DEFAULT_UA,
  resolveWsOrigin,
  buildWsHeaders
};
