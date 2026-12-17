'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { resolveWsOrigin, buildWsHeaders } = require('./ws-headers');

test('resolveWsOrigin maps platform hosts to their canonical web origins', () => {
  assert.equal(resolveWsOrigin('wss://cdnws.api.huya.com/', 'http://localhost:8095'), 'https://www.huya.com');
  assert.equal(resolveWsOrigin('wss://danmuproxy.douyu.com:8506/', 'http://localhost:8095'), 'https://www.douyu.com');
  assert.equal(resolveWsOrigin('wss://broadcastlive.hdslb.com:2244/sub', ''), 'https://live.bilibili.com');
  assert.equal(resolveWsOrigin('wss://webcast3-ws-web-lq.douyin.com/webcast/im/push/v2/', ''), 'https://live.douyin.com');
});

test('buildWsHeaders emits exactly one origin and reuses the browser user agent', () => {
  const headers = buildWsHeaders(
    'wss://cdnws.api.huya.com/',
    { origin: 'http://127.0.0.1:8095', 'user-agent': 'TestBrowser/1.0' },
    'dGhlIHNhbXBsZSBub25jZQ=='
  );
  assert.equal(headers.filter(function (line) { return /^Origin:/i.test(line); }).length, 1);
  assert.ok(headers.includes('Origin: https://www.huya.com'));
  assert.ok(headers.includes('User-Agent: TestBrowser/1.0'));
  assert.ok(headers.includes('Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=='));
});

test('buildWsHeaders sanitizes header values and falls back to target origin', () => {
  const headers = buildWsHeaders(
    'wss://example.test/socket',
    { origin: 'https://safe.test\r\nX-Injected: 1', 'user-agent': 'UA\r\nX-Bad: 1' },
    'key'
  );
  assert.equal(headers.filter(function (line) { return /^Origin:/i.test(line); }).length, 1);
  assert.ok(headers.includes('Origin: https://safe.test X-Injected: 1'));
  assert.ok(headers.includes('User-Agent: UA X-Bad: 1'));
});
