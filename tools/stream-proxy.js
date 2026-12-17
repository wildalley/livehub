'use strict';

/* LiveHub · 媒体流代理
 * 浏览器无法自定义 Referer，而虎牙等 CDN 会校验来源。
 * /stream 在本地补 Referer/Origin 后转发；HLS 播放列表会改写其中的
 * 子播放列表、分片和密钥 URI，使 hls.js 的后续请求继续经过本代理。 */

const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { URL } = require('url');

const DEFAULT_REFERER = 'https://www.huya.com/';
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const MAX_REDIRECTS = 5;
const MAX_PLAYLIST_BYTES = 8 * 1024 * 1024;

function isHttpUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (e) {
    return false;
  }
}

function isHlsUrl(value) {
  try {
    return /\.m3u8$/i.test(new URL(value).pathname);
  } catch (e) {
    return false;
  }
}

function isHlsContentType(value) {
  return /mpegurl|m3u8/i.test(String(value || ''));
}

function sanitizeHeaderValue(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 512);
}

function defaultProxyUrl(target, referer, userAgent) {
  return '/stream?url=' + encodeURIComponent(target) +
    '&referer=' + encodeURIComponent(referer || DEFAULT_REFERER) +
    (userAgent ? '&ua=' + encodeURIComponent(userAgent) : '');
}

function resolvePlaylistUri(value, baseUrl) {
  const uri = String(value || '').trim();
  if (!uri || /^(data:|blob:|about:)/i.test(uri)) return '';
  try { return new URL(uri, baseUrl).href; } catch (e) { return ''; }
}

function rewriteHlsPlaylist(text, baseUrl, referer, proxyUrlBuilder) {
  const buildProxyUrl = proxyUrlBuilder || defaultProxyUrl;
  const lines = String(text || '').split(/\r?\n/);
  const out = lines.map(function (line) {
    if (!line) return line;
    if (/^\s*#/.test(line)) {
      return line.replace(/URI="([^"]*)"/gi, function (_match, uri) {
        const absolute = resolvePlaylistUri(uri, baseUrl);
        return absolute ? 'URI="' + buildProxyUrl(absolute, referer) + '"' : 'URI="' + uri + '"';
      });
    }
    const uri = line.trim();
    if (!uri) return line;
    const absolute = resolvePlaylistUri(uri, baseUrl);
    return absolute ? buildProxyUrl(absolute, referer) : line;
  });
  return out.join('\n');
}

const STREAM_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'trailers',
  'transfer-encoding',
  'upgrade'
]);

function setStreamCors(headers) {
  Object.keys(headers).forEach(function (key) {
    if (key.toLowerCase().indexOf('access-control-') === 0) delete headers[key];
  });
  headers['Access-Control-Allow-Origin'] = '*';
  headers['Access-Control-Allow-Methods'] = 'GET, HEAD, OPTIONS';
  headers['Access-Control-Allow-Headers'] = 'Range, If-Range';
  headers['Access-Control-Expose-Headers'] = 'Accept-Ranges, Content-Length, Content-Range';
}

function sanitizeStreamResponseHeaders(rawHeaders) {
  const headers = {};
  if (rawHeaders && typeof rawHeaders === 'object') {
    Object.keys(rawHeaders).forEach(function (key) {
      const lower = key.toLowerCase();
      if (STREAM_HOP_HEADERS.has(lower) || lower.indexOf('access-control-') === 0) return;
      headers[key] = rawHeaders[key];
    });
  }
  setStreamCors(headers);
  return headers;
}

function decodePlaylistBuffer(buffer, contentEncoding) {
  const enc = String(contentEncoding || '').toLowerCase().trim();
  if (!enc || enc === 'identity') return buffer.toString('utf8');
  try {
    if (enc.indexOf('gzip') >= 0) return zlib.gunzipSync(buffer).toString('utf8');
    if (enc.indexOf('deflate') >= 0) return zlib.inflateSync(buffer).toString('utf8');
    if (enc.indexOf('br') >= 0 && typeof zlib.brotliDecompressSync === 'function') {
      return zlib.brotliDecompressSync(buffer).toString('utf8');
    }
  } catch (e) { /* 回退为原始文本 */ }
  return buffer.toString('utf8');
}

function upstreamHeaders(req, referer, userAgent) {
  const headers = {
    'Referer': referer || DEFAULT_REFERER,
    'User-Agent': sanitizeHeaderValue(userAgent || req.headers['x-livehub-ua'] || req.headers['user-agent']) || DEFAULT_UA,
    'Accept': req.headers.accept || '*/*',
    'Accept-Encoding': 'identity'
  };
  try { headers['Origin'] = new URL(headers['Referer']).origin; } catch (e) { /* ignore */ }
  if (req.headers.range) headers['Range'] = req.headers.range;
  if (req.headers['if-range']) headers['If-Range'] = req.headers['if-range'];
  if (req.headers['x-livehub-cookie']) headers['Cookie'] = req.headers['x-livehub-cookie'];
  return headers;
}

function sendJsonError(res, status, message) {
  if (res.headersSent) { res.end(); return; }
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  setStreamCors(headers);
  res.writeHead(status, headers);
  res.end(JSON.stringify({ error: message }));
}

function proxyStream(req, res, targetUrl, referer, userAgent) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJsonError(res, 405, 'method not allowed');
    return;
  }
  if (!isHttpUrl(targetUrl)) {
    sendJsonError(res, 400, 'invalid stream url');
    return;
  }

  const sourceReferer = referer || DEFAULT_REFERER;
  const sourceUserAgent = sanitizeHeaderValue(userAgent || req.headers['x-livehub-ua']);

  function follow(url, redirectsLeft) {
    const parsed = new URL(url);
    const lib = parsed.protocol === 'https:' ? https : http;
    let upstream;

    try {
      upstream = lib.request({
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: req.method,
        headers: upstreamHeaders(req, sourceReferer, sourceUserAgent),
        agent: false,
        timeout: 20000
      }, function (up) {
        if (up.statusCode >= 300 && up.statusCode < 400 && up.headers.location && redirectsLeft > 0) {
          up.resume();
          let next;
          try { next = new URL(up.headers.location, url).href; } catch (e) {
            sendJsonError(res, 502, 'invalid upstream redirect');
            return;
          }
          follow(next, redirectsLeft - 1);
          return;
        }

        const contentType = up.headers['content-type'];
        const playlist = isHlsUrl(url) || isHlsContentType(contentType);
        if (playlist && up.statusCode >= 200 && up.statusCode < 300 && req.method !== 'HEAD') {
          const chunks = [];
          let size = 0;
          let failed = false;
          up.on('data', function (chunk) {
            if (failed) return;
            size += chunk.length;
            if (size > MAX_PLAYLIST_BYTES) {
              failed = true;
              up.destroy(new Error('playlist too large'));
              sendJsonError(res, 502, 'upstream playlist too large');
              return;
            }
            chunks.push(chunk);
          });
          up.on('end', function () {
            if (failed) return;
            const text = decodePlaylistBuffer(Buffer.concat(chunks), up.headers['content-encoding']);
            const rewritten = rewriteHlsPlaylist(text, url, sourceReferer, function (target, targetReferer) {
              return defaultProxyUrl(target, targetReferer, sourceUserAgent);
            });
            const body = Buffer.from(rewritten, 'utf8');
            const headers = {
              'Content-Type': contentType || 'application/vnd.apple.mpegurl; charset=utf-8',
              'Content-Length': body.length,
              'Cache-Control': 'no-store'
            };
            setStreamCors(headers);
            res.writeHead(200, headers);
            res.end(body);
          });
          up.on('error', function (err) {
            if (!failed) sendJsonError(res, 502, 'upstream error: ' + err.message);
          });
          return;
        }

        const headers = sanitizeStreamResponseHeaders(up.headers);
        res.writeHead(up.statusCode || 502, headers);
        up.pipe(res);
        up.on('error', function () { try { res.destroy(); } catch (e) {} });
      });
    } catch (e) {
      sendJsonError(res, 502, 'upstream request failed: ' + e.message);
      return;
    }

    upstream.on('timeout', function () { upstream.destroy(new Error('timeout')); });
    upstream.on('error', function (err) {
      if (!res.headersSent) sendJsonError(res, 502, 'upstream error: ' + err.message);
    });
    req.on('aborted', function () { try { upstream.destroy(); } catch (e) {} });
    res.on('close', function () { try { upstream.destroy(); } catch (e) {} });
    upstream.end();
  }

  follow(targetUrl, MAX_REDIRECTS);
}

module.exports = {
  DEFAULT_REFERER,
  defaultProxyUrl,
  isHlsUrl,
  isHlsContentType,
  rewriteHlsPlaylist,
  sanitizeHeaderValue,
  sanitizeStreamResponseHeaders,
  decodePlaylistBuffer,
  upstreamHeaders,
  proxyStream
};
