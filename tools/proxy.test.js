'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { wsAcceptValue, parseWsFrame, buildWsFrame } = require('./proxy');

test('wsAcceptValue matches the RFC6455 handshake example', () => {
  assert.equal(wsAcceptValue('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('parseWsFrame unmasks client frames and preserves FIN and opcode', () => {
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const payload = Buffer.from('hi');
  const masked = Buffer.concat([
    Buffer.from([0x81, 0x80 | payload.length]),
    mask,
    Buffer.from(payload.map((byte, i) => byte ^ mask[i & 3]))
  ]);
  const parsed = parseWsFrame(masked);
  assert.equal(parsed.fin, true);
  assert.equal(parsed.opcode, 1);
  assert.equal(parsed.payload.toString(), 'hi');
  assert.equal(parsed.total, masked.length);
});

test('buildWsFrame and parseWsFrame round-trip fragmented and large payloads', () => {
  const small = buildWsFrame(9, Buffer.from('ping'), false);
  const smallParsed = parseWsFrame(small);
  assert.equal(smallParsed.fin, false);
  assert.equal(smallParsed.opcode, 9);
  assert.equal(smallParsed.payload.toString(), 'ping');

  const largePayload = Buffer.alloc(70000, 0x61);
  const large = buildWsFrame(2, largePayload);
  const largeParsed = parseWsFrame(large);
  assert.equal(largeParsed.opcode, 2);
  assert.equal(largeParsed.payload.length, 70000);
});
