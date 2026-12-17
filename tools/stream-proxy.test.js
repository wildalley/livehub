'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  defaultProxyUrl,
  isHlsUrl,
  isHlsContentType,
  rewriteHlsPlaylist,
  sanitizeHeaderValue,
  sanitizeStreamResponseHeaders,
  decodePlaylistBuffer,
  upstreamHeaders
} = require('./stream-proxy');
const zlib = require('zlib');

test('isHlsUrl recognizes m3u8 playlists with query strings', () => {
  assert.equal(isHlsUrl('https://tx.hls.huya.com/src/live.m3u8?wsTime=abc'), true);
  assert.equal(isHlsUrl('https://tx.flv.huya.com/src/live.flv?x=1'), false);
  assert.equal(isHlsContentType('application/vnd.apple.mpegurl; charset=utf-8'), true);
});

test('rewriteHlsPlaylist proxies nested playlists, segments, maps and keys', () => {
  const base = 'https://tx.hls.huya.com/src/live.m3u8?wsTime=abc';
  const referer = 'https://www.huya.com/';
  const calls = [];
  const playlist = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="keys/key.bin"',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000',
    'chunks/720p.m3u8?token=1',
    '#EXTINF:2.0,',
    'https://edge.hls.huya.com/src/seg-1.ts?token=2'
  ].join('\n');

  const out = rewriteHlsPlaylist(playlist, base, referer, function (target, targetReferer) {
    calls.push({ target: target, referer: targetReferer });
    return 'proxy:' + target;
  });

  assert.match(out, /URI="proxy:https:\/\/tx\.hls\.huya\.com\/src\/keys\/key\.bin"/);
  assert.match(out, /URI="proxy:https:\/\/tx\.hls\.huya\.com\/src\/init\.mp4"/);
  assert.ok(out.indexOf('proxy:https://tx.hls.huya.com/src/chunks/720p.m3u8?token=1') >= 0);
  assert.ok(out.indexOf('proxy:https://edge.hls.huya.com/src/seg-1.ts?token=2') >= 0);
  assert.equal(calls.length, 4);
  calls.forEach(function (call) { assert.equal(call.referer, referer); });
});

test('rewriteHlsPlaylist leaves data URIs untouched', () => {
  const out = rewriteHlsPlaylist(
    '#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain;base64,AAAA"',
    'https://example.com/live.m3u8',
    'https://www.huya.com/',
    function (target) { return 'proxy:' + target; }
  );
  assert.match(out, /URI="data:text\/plain;base64,AAAA"/);
});

test('defaultProxyUrl preserves the referer and custom user agent', () => {
  const url = defaultProxyUrl('https://tx.hls.huya.com/a.m3u8', 'https://www.huya.com/518518', 'HYSDK-Test');
  const parsed = new URL(url, 'http://127.0.0.1');
  assert.equal(parsed.pathname, '/stream');
  assert.equal(parsed.searchParams.get('url'), 'https://tx.hls.huya.com/a.m3u8');
  assert.equal(parsed.searchParams.get('referer'), 'https://www.huya.com/518518');
  assert.equal(parsed.searchParams.get('ua'), 'HYSDK-Test');
});

test('upstreamHeaders uses the explicit Huya agent and sanitizes header values', () => {
  const headers = upstreamHeaders(
    { headers: { 'user-agent': 'Chrome', accept: '*/*' } },
    'https://www.huya.com/518518',
    'HYSDK-Test'
  );
  assert.equal(headers['User-Agent'], 'HYSDK-Test');
  assert.equal(headers['Referer'], 'https://www.huya.com/518518');
  assert.equal(headers['Origin'], 'https://www.huya.com');
  assert.equal(sanitizeHeaderValue('HYSDK\r\nX-Injected: 1'), 'HYSDK X-Injected: 1');
});

test('sanitizeStreamResponseHeaders strips duplicate lowercase CORS and hop-by-hop headers', () => {
  const out = sanitizeStreamResponseHeaders({
    'content-type': 'video/x-flv',
    'access-control-allow-origin': 'https://live.bilibili.com',
    'access-control-allow-methods': 'GET',
    'transfer-encoding': 'chunked',
    'connection': 'keep-alive',
    'keep-alive': 'timeout=5'
  });
  const corsKeys = Object.keys(out).filter((k) => k.toLowerCase() === 'access-control-allow-origin');
  assert.deepEqual(corsKeys, ['Access-Control-Allow-Origin']);
  assert.equal(out['Access-Control-Allow-Origin'], '*');
  assert.equal(out['content-type'], 'video/x-flv');
  assert.equal('transfer-encoding' in out, false);
  assert.equal('connection' in out, false);
});

test('decodePlaylistBuffer inflates gzipped HLS playlists before rewriting', () => {
  const raw = '#EXTM3U\n#EXTINF:2.0,\nseg1.ts\n';
  const gz = zlib.gzipSync(Buffer.from(raw, 'utf8'));
  assert.equal(decodePlaylistBuffer(gz, 'gzip'), raw);
  assert.equal(decodePlaylistBuffer(Buffer.from(raw, 'utf8'), 'identity'), raw);
});
