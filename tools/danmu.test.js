'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');

const {
  PlatformAdapter,
  biliSignParams,
  danmuDecompressBytes,
  biliEncodePacket,
  biliDecodePackets,
  biliParseDanmuJson,
  biliParseDanmuPacket,
  douyuGetDid,
  douyuSttUnescape,
  douyuParseStt,
  douyuEncodeFrame,
  douyuDecodeFrames,
  douyuParseDanmu,
  huyaEncodeJceCommand,
  huyaEncodeHuyaRegisterGroup,
  huyaEncodeHuyaRegisterUser,
  huyaDecodeWebSocketCommand,
  huyaDecodePushMessage,
  huyaDecodeDanmuFrame,
  huyaDecodeDanmuFrames,
  huyaParseDanmuChannelIds,
  huyaParseSearch,
  douyinEncodePushFrame,
  douyinDecodePushFrame,
  douyinDecodeResponse,
  douyinDecodeResponseMessage,
  douyinDecodeChatMessage,
  douyinParseResponseDanmu,
  douyinIsGzip,
  douyinDecompressGzip
} = require('../js/platforms');

function buffer(value) {
  return Buffer.from(value);
}

function biliPacketText(packet) {
  return buffer(packet.body).toString('utf8').replace(/\u0000+$/g, '');
}

function biliDanmu(obj) {
  return JSON.stringify(obj);
}

/* ---------------- 通用弹幕解压 ---------------- */

test('danmuDecompressBytes inflates zlib and gzip payloads', async () => {
  if (typeof DecompressionStream === 'undefined') return;
  const text = 'LiveHub 弹幕解压';
  const deflated = await danmuDecompressBytes(zlib.deflateSync(Buffer.from(text)), 'deflate');
  assert.equal(Buffer.from(deflated).toString('utf8'), text);
  const gzipped = await danmuDecompressBytes(zlib.gzipSync(Buffer.from(text)), 'gzip');
  assert.equal(Buffer.from(gzipped).toString('utf8'), text);
});

/* ---------------- B 站 ---------------- */

test('biliEncodePacket writes the 16-byte big-endian header and body', () => {
  const packet = biliEncodePacket(7, '{"roomid":123}', 1, 42);
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  assert.equal(view.getUint32(0, false), packet.length);
  assert.equal(view.getUint16(4, false), 16);
  assert.equal(view.getUint16(6, false), 1);
  assert.equal(view.getUint32(8, false), 7);
  assert.equal(view.getUint32(12, false), 42);
  assert.equal(Buffer.from(packet.slice(16)).toString('utf8'), '{"roomid":123}');
});

test('biliDecodePackets handles concatenated packets and keeps an incomplete tail', () => {
  const first = biliEncodePacket(5, 'first', 0, 1);
  const second = biliEncodePacket(5, 'second', 0, 2);
  const third = biliEncodePacket(5, 'third', 0, 3);
  const all = Buffer.concat([Buffer.from(first), Buffer.from(second), Buffer.from(third)]);
  const splitAt = first.length + second.length + 8;

  const one = biliDecodePackets(all.slice(0, splitAt));
  assert.equal(one.packets.length, 2);
  assert.equal(biliPacketText(one.packets[0]), 'first');
  assert.equal(biliPacketText(one.packets[1]), 'second');
  assert.equal(one.packets[0].operation, 5);
  assert.equal(one.packets[1].sequenceId, 2);
  assert.equal(one.remaining.length, 8);

  const two = biliDecodePackets(Buffer.concat([Buffer.from(one.remaining), all.slice(splitAt)]));
  assert.equal(two.packets.length, 1);
  assert.equal(biliPacketText(two.packets[0]), 'third');
  assert.equal(two.remaining.length, 0);
});

test('biliParseDanmuJson extracts text, user, color, mode and timestamp', () => {
  const raw = biliDanmu({
    cmd: 'DANMU_MSG:4:0:2:2:2:0',
    info: [
      [0, 1, 25, 16711680, 1700000000],
      '测试弹幕',
      [12345, '观众甲'],
      [0, 0, 16777215]
    ]
  });
  const msg = biliParseDanmuJson(JSON.parse(raw));
  assert.deepEqual(msg, {
    user: '观众甲',
    text: '测试弹幕',
    color: 16711680,
    mode: 1,
    ts: 1700000000
  });
  assert.equal(biliParseDanmuJson({ cmd: 'SEND_GIFT', info: [] }), null);
  assert.equal(biliParseDanmuJson({ cmd: 'DANMU_MSG', info: [[0, 0], ''] }), null);
  const noColor = biliParseDanmuJson({ cmd: 'DANMU_MSG', info: [[0, 0, 25], '无颜色', [1, 'U']] });
  assert.equal(noColor.color, undefined);
  assert.equal(noColor.ts, undefined);
});

test('biliParseDanmuPacket parses an operation=5 notification and ignores other operations', async () => {
  const payload = biliDanmu({ cmd: 'DANMU_MSG', info: [[0, 1, 25, 255], '你好', [1, 'A']] });
  const plain = biliEncodePacket(5, payload, 0, 1);
  const decoded = biliDecodePackets(plain).packets[0];
  assert.equal(biliParseDanmuPacket(decoded).text, '你好');
  assert.equal(biliParseDanmuPacket({ operation: 2, body: plain }), null);

  if (typeof DecompressionStream !== 'undefined') {
    const inner = Buffer.concat([
      Buffer.from(biliEncodePacket(5, payload, 0, 1)),
      Buffer.from(biliEncodePacket(5, biliDanmu({ cmd: 'NOTICE', info: [] }), 0, 2))
    ]);
    const compressed = zlib.deflateSync(inner);
    const outer = biliDecodePackets(biliEncodePacket(5, compressed, 2, 3)).packets[0];
    const inflated = await danmuDecompressBytes(outer.body, 'deflate');
    const child = biliDecodePackets(inflated).packets[0];
    assert.equal(biliParseDanmuPacket(child).text, '你好');
  }
});

test('Bilibili danmu client authenticates with protover 2 and sends op=7', () => {
  const oldWs = global.WebSocket;
  const oldStorage = global.localStorage;
  const instances = [];
  const sent = [];
  class FakeWs {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      instances.push(this);
    }
    send(data) { sent.push(data); }
    close() { this.readyState = 3; }
  }
  global.WebSocket = FakeWs;
  global.localStorage = { getItem: function () { return null; } };
  try {
    const client = PlatformAdapter.get('bilibili').createDanmuClient('12345', function () {}, function () {});
    client._connect({ host: 'broadcastlive.hdslb.com', wssPort: 2244, token: 'token-abc', uid: 0 });
    instances[0].onopen();
    const first = biliDecodePackets(sent[0]).packets[0];
    assert.equal(first.operation, 7);
    assert.equal(first.protoVer, 1);
    const auth = JSON.parse(biliPacketText(first));
    assert.equal(auth.roomid, 12345);
    assert.equal(auth.protover, 2);
    assert.equal(auth.key, 'token-abc');
    assert.equal(auth.type, 2);
    client.stop();
  } finally {
    global.WebSocket = oldWs;
    global.localStorage = oldStorage;
  }
});

test('Bilibili danmu client reports server-info fallback and auth failure details', async () => {
  const oldWs = global.WebSocket;
  const oldFetch = global.fetch;
  const oldStorage = global.localStorage;
  const instances = [];
  const statuses = [];
  class FakeWs {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      instances.push(this);
    }
    send() {}
    close() { this.readyState = 3; }
  }
  global.WebSocket = FakeWs;
  global.localStorage = { getItem: function () { return null; } };
  global.fetch = function () { return Promise.reject(new Error('fetch failed')); };
  try {
    const client = PlatformAdapter.get('bilibili').createDanmuClient(
      '12345',
      function () {},
      function (status, detail) { statuses.push([status, detail || '']); }
    );
    client.start();
    for (let i = 0; i < 8 && !instances.length; i++) {
      await new Promise(function (resolve) { setTimeout(resolve, 0); });
    }
    assert.equal(instances.length, 1);
    assert.ok(statuses.some(function (entry) {
      return entry[0] === 'connecting' && /回退备用网关/.test(entry[1]);
    }));
    instances[0].onopen();
    assert.ok(statuses.some(function (entry) { return entry[0] === 'connected'; }));
    await client._processPacket({ operation: 8, body: Buffer.from('{"code":-101}') });
    assert.ok(statuses.some(function (entry) {
      return entry[0] === 'error' && /认证失败.*-101/.test(entry[1]);
    }));
    client.stop();
  } finally {
    global.WebSocket = oldWs;
    global.fetch = oldFetch;
    global.localStorage = oldStorage;
  }
});

test('biliSignParams includes wts in the WBI signature', async () => {
  const oldFetch = global.fetch;
  global.fetch = function () {
    return Promise.resolve({
      ok: true,
      json: function () {
        return Promise.resolve({
          data: {
            wbi_img: {
              img_key: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
              sub_key: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png'
            }
          }
        });
      }
    });
  };
  try {
    const query = await biliSignParams({ id: '123', type: 0 });
    assert.match(query, /wts=\d+/);
    const split = query.lastIndexOf('&w_rid=');
    const signInput = query.slice(0, split);
    const wRid = query.slice(split + '&w_rid='.length);
    const expected = crypto.createHash('md5')
      .update(signInput + 'ea1db124af3c7062474693fa704f4ff8')
      .digest('hex');
    assert.equal(wRid, expected);
    assert.match(signInput, /(?:^|&)wts=\d+/);
  } finally {
    global.fetch = oldFetch;
  }
});

/* ---------------- 斗鱼 ---------------- */

test('douyu STT escapes and parses key/value fields', () => {
  assert.equal(douyuSttUnescape('a@Sb@Ac'), 'a/b@c');
  const data = douyuParseStt('type@=chatmsg/nn@=A@SB/txt@=hello@Aworld/cst@=1700000000/');
  assert.deepEqual(data, {
    type: 'chatmsg',
    nn: 'A/B',
    txt: 'hello@world',
    cst: '1700000000'
  });
});

test('douyuEncodeFrame and douyuDecodeFrames round-trip, including glue and partial frames', () => {
  const first = douyuEncodeFrame('type@=mrkl/', 689);
  const second = douyuEncodeFrame('type@=chatmsg/nn@=A/txt@=你好/col@=2/', 689);
  const third = douyuEncodeFrame('type@=mrkl/', 689);
  const firstBuf = buffer(first);
  const view = new DataView(first.buffer, first.byteOffset, first.byteLength);
  assert.equal(view.getUint32(0, true), first.length - 4);
  assert.equal(view.getUint32(4, true), first.length - 4);
  assert.equal(view.getUint16(8, true), 689);
  assert.equal(first[10], 0);
  assert.equal(first[11], 0);
  assert.equal(first[first.length - 1], 0);

  const all = Buffer.concat([firstBuf, buffer(second), buffer(third)]);
  const cut = all.length - 7;
  const decoded = douyuDecodeFrames(all.slice(0, cut));
  assert.equal(decoded.frames.length, 2);
  assert.equal(Buffer.from(decoded.frames[0].body).toString('utf8'), 'type@=mrkl/');
  assert.equal(Buffer.from(decoded.frames[1].body).toString('utf8'),
    'type@=chatmsg/nn@=A/txt@=你好/col@=2/');

  const tail = douyuDecodeFrames(Buffer.concat([Buffer.from(decoded.remaining), all.slice(cut)]));
  assert.equal(tail.frames.length, 1);
  assert.equal(Buffer.from(tail.frames[0].body).toString('utf8'), 'type@=mrkl/');
  assert.equal(tail.remaining.length, 0);
});

test('douyuParseDanmu extracts chatmsg and maps colors', () => {
  const msg = douyuParseDanmu('type@=chatmsg/nn@=观众/txt@=斗鱼弹幕/col@=2/cst@=1700000000/');
  assert.deepEqual(msg, {
    user: '观众',
    text: '斗鱼弹幕',
    color: '#1E87F0',
    ts: 1700000000
  });
  assert.equal(douyuParseDanmu('type@=uenter/nn@=观众/'), null);
  assert.equal(douyuParseDanmu('type@=chatmsg/nn@=观众/txt@=/'), null);
  assert.equal(douyuParseDanmu('type@=chatmsg/nn@=观众/txt@=无颜色/').color, '#FFFFFF');
});

test('douyuGetDid persists a 32-character lowercase hex DID', () => {
  const oldStorage = global.localStorage;
  const store = {};
  global.localStorage = {
    getItem: function (key) { return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null; },
    setItem: function (key, value) { store[key] = String(value); }
  };
  try {
    const first = douyuGetDid();
    const second = douyuGetDid();
    assert.match(first, /^[0-9a-f]{32}$/);
    assert.equal(first, second);
    assert.equal(store.livehub_douyu_did, first);
  } finally {
    global.localStorage = oldStorage;
  }
});

/* ---------------- 虎牙 ---------------- */

function tarsHead(tag, type) {
  if (tag < 15) return [(tag << 4) | type];
  return [0xf0 | type, tag];
}

function tarsIntField(tag, value) {
  const n = Number(value) || 0;
  if (n === 0) return Buffer.from(tarsHead(tag, 12));
  if (n >= -128 && n <= 127) return Buffer.from([].concat(tarsHead(tag, 0), [n & 255]));
  if (n >= -32768 && n <= 32767) {
    const out = Buffer.alloc(2);
    out.writeInt16BE(n);
    return Buffer.concat([Buffer.from(tarsHead(tag, 1)), out]);
  }
  const out = Buffer.alloc(4);
  out.writeInt32BE(n);
  return Buffer.concat([Buffer.from(tarsHead(tag, 2)), out]);
}

function tarsStringField(tag, value) {
  const data = Buffer.from(String(value), 'utf8');
  if (data.length <= 255) {
    return Buffer.concat([Buffer.from([].concat(tarsHead(tag, 6), [data.length])), data]);
  }
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([Buffer.from(tarsHead(tag, 7)), length, data]);
}

function tarsBytesField(tag, value) {
  const data = Buffer.from(value);
  return Buffer.concat([
    Buffer.from(tarsHead(tag, 13)),
    Buffer.from(tarsHead(0, 0)),
    tarsIntField(0, data.length),
    data
  ]);
}

function tarsStructField(tag, body) {
  return Buffer.concat([
    Buffer.from(tarsHead(tag, 10)),
    body,
    Buffer.from(tarsHead(0, 11))
  ]);
}

test('huyaEncodeJceCommand and register packets round-trip through the JCE reader', () => {
  const register = huyaEncodeHuyaRegisterUser(0, 'guid-1', 518518, 518518);
  const command = huyaDecodeWebSocketCommand(register);
  assert.equal(command.cmdType, 1);
  assert.ok(command.data.length > 0);

  const group = huyaEncodeHuyaRegisterGroup('518518');
  const groupCmd = huyaDecodeWebSocketCommand(group);
  assert.equal(groupCmd.cmdType, 16);
  const expected = Buffer.concat([
    Buffer.from(tarsHead(0, 9)),
    tarsIntField(0, 2),
    tarsStringField(0, 'live:518518'),
    tarsStringField(0, 'chat:518518'),
    tarsStringField(1, '')
  ]);
  assert.deepEqual(buffer(groupCmd.data), expected);
});

test('huyaDecodeDanmuFrame parses uri=1400 MessageNotice frames', () => {
  const sender = Buffer.concat([tarsIntField(0, 123), tarsStringField(2, '虎牙观众')]);
  const bullet = Buffer.concat([tarsIntField(0, 0xff0000), tarsIntField(1, 24)]);
  const notice = Buffer.concat([
    tarsStructField(0, sender),
    tarsIntField(1, 0),
    tarsStringField(3, '虎牙弹幕'),
    tarsIntField(4, 1),
    tarsStructField(6, bullet)
  ]);
  const push = Buffer.concat([tarsIntField(1, 1400), tarsBytesField(2, notice)]);

  const decodedPush = huyaDecodePushMessage(push);
  assert.equal(decodedPush.uri, 1400);
  assert.deepEqual(buffer(decodedPush.msg), notice);

  const frame = huyaEncodeJceCommand(7, push);
  assert.deepEqual(huyaDecodeDanmuFrame(frame), {
    user: '虎牙观众',
    text: '虎牙弹幕',
    color: '#ff0000',
    mode: 1
  });

  const otherUri = huyaEncodeJceCommand(7, Buffer.concat([tarsIntField(1, 1401), tarsBytesField(2, notice)]));
  assert.equal(huyaDecodeDanmuFrame(otherUri), null);
  const otherCmd = huyaEncodeJceCommand(3, push);
  assert.equal(huyaDecodeDanmuFrame(otherCmd), null);
  const noTextNotice = Buffer.concat([tarsStructField(0, sender), tarsIntField(1, 0)]);
  const noText = huyaEncodeJceCommand(7, Buffer.concat([tarsIntField(1, 1400), tarsBytesField(2, noTextNotice)]));
  assert.equal(huyaDecodeDanmuFrame(noText), null);
});

test('huyaParseDanmuChannelIds reads profileRoom JSON, nested stream config and HTML', () => {
  const profile = {
    data: {
      liveData: { liveStreamInfo: { baseSteamInfoList: [{ lChannelId: 456, lSubChannelId: 789 }] } },
      profileInfo: { uid: 111, yyid: 222 }
    }
  };
  assert.deepEqual(huyaParseDanmuChannelIds(profile), {
    channelId: 456,
    subChannelId: 789,
    uid: 111
  });
  assert.deepEqual(huyaParseDanmuChannelIds({ data: { profileInfo: { uid: 111, yyid: 222 } } }), {
    channelId: 222,
    subChannelId: 222,
    uid: 111
  });

  const json = JSON.stringify({
    roomInfo: { tProfileInfo: { lUid: 999 }, tLiveInfo: { lLiveChannel: 321 } },
    profileInfo: { uid: 111 }
  });
  const html = '<script>window.HNF_GLOBAL_INIT = ' + json + ';</script>';
  assert.deepEqual(huyaParseDanmuChannelIds(html), {
    channelId: 321,
    subChannelId: 321,
    uid: 111
  });
  const raw = '<script>var cfg={lChannelId:654,lSubChannelId:321,lUid:987};</script>';
  assert.deepEqual(huyaParseDanmuChannelIds(raw), {
    channelId: 654,
    subChannelId: 321,
    uid: 987
  });
  assert.equal(huyaParseDanmuChannelIds('<html>empty</html>'), null);
});

/* ---------------- 抖音 ---------------- */

function pbVarint(value) {
  let n = BigInt(value);
  if (n < 0n) n = BigInt.asUintN(64, n);
  const out = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    out.push(byte);
  } while (n > 0n);
  return Buffer.from(out);
}

function pbInt(field, value) {
  return Buffer.concat([pbVarint((field << 3) | 0), pbVarint(value)]);
}

function pbBytes(field, value) {
  const data = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  return Buffer.concat([pbVarint((field << 3) | 2), pbVarint(data.length), data]);
}

test('douyin PushFrame protobuf round-trips headers, payload and 64-bit logId', () => {
  const payload = Buffer.from('payload-bytes');
  const encoded = douyinEncodePushFrame({
    seqId: 1,
    logId: 9007199254740993n,
    service: 2,
    method: 3,
    headers: { 'x-test': 'ok' },
    payloadEncoding: 'gzip',
    payloadType: 'msg',
    payload: payload
  });
  const decoded = douyinDecodePushFrame(encoded);
  assert.equal(decoded.seqId, 1);
  assert.equal(decoded.logId, 9007199254740993n);
  assert.equal(decoded.service, 2);
  assert.equal(decoded.method, 3);
  assert.equal(decoded.headers.length, 1);
  assert.equal(decoded.payloadEncoding, 'gzip');
  assert.equal(decoded.payloadType, 'msg');
  assert.equal(Buffer.from(decoded.payload).toString('utf8'), 'payload-bytes');
});

test('douyin Response, Message and ChatMessage decoders keep only chat messages', () => {
  const user = Buffer.concat([pbInt(1, 42), pbBytes(3, '抖音观众')]);
  const chat = Buffer.concat([pbBytes(2, user), pbBytes(3, '抖音弹幕')]);
  const chatMessage = Buffer.concat([
    pbBytes(1, 'WebcastChatMessage'),
    pbBytes(2, chat),
    pbInt(3, 99)
  ]);
  const giftMessage = Buffer.concat([
    pbBytes(1, 'WebcastGiftMessage'),
    pbBytes(2, Buffer.from('gift'))
  ]);
  const response = Buffer.concat([
    pbBytes(1, chatMessage),
    pbBytes(1, giftMessage),
    pbBytes(2, 'cursor-1'),
    pbInt(3, 500),
    pbBytes(5, 'internal-ext'),
    pbInt(9, 1)
  ]);

  const message = douyinDecodeResponseMessage(chatMessage);
  assert.equal(message.method, 'WebcastChatMessage');
  assert.equal(message.msgId, 99);
  assert.deepEqual(douyinDecodeChatMessage(message.payload), {
    user: '抖音观众',
    text: '抖音弹幕',
    userId: 42
  });

  const decodedResponse = douyinDecodeResponse(response);
  assert.equal(decodedResponse.messages.length, 2);
  assert.equal(decodedResponse.cursor, 'cursor-1');
  assert.equal(decodedResponse.fetchInterval, 500);
  assert.equal(decodedResponse.internalExt, 'internal-ext');
  assert.equal(decodedResponse.needAck, true);
  assert.deepEqual(douyinParseResponseDanmu(response), [{ user: '抖音观众', text: '抖音弹幕' }]);
});

test('douyin gzip helpers detect magic, decompress payloads and reject when unsupported', async () => {
  const gzipped = zlib.gzipSync(Buffer.from('gzip 弹幕'));
  assert.equal(douyinIsGzip(gzipped), true);
  assert.equal(douyinIsGzip(Buffer.from('plain')), false);
  if (typeof DecompressionStream !== 'undefined') {
    const plain = await douyinDecompressGzip(gzipped);
    assert.equal(Buffer.from(plain).toString('utf8'), 'gzip 弹幕');
  }
  const same = await douyinDecompressGzip(Buffer.from('plain'));
  assert.equal(Buffer.from(same).toString('utf8'), 'plain');

  const oldDecompression = global.DecompressionStream;
  try {
    global.DecompressionStream = undefined;
    await assert.rejects(douyinDecompressGzip(gzipped), /不支持 gzip 解压/);
  } finally {
    if (oldDecompression === undefined) delete global.DecompressionStream;
    else global.DecompressionStream = oldDecompression;
  }
});

/* ---------------- 弹幕管理器 ---------------- */

test('DanmuManager forwards messages, status and render controls, then cleans up', () => {
  const statuses = [];
  const rendered = [];
  const created = [];
  const engineChanges = [];
  let cleared = 0;
  const engine = {
    running: true,
    clear: function () { cleared++; },
    setFontSize: function (v) { engineChanges.push(['size', v]); },
    setMaxOnScreen: function (v) { engineChanges.push(['max', v]); },
    set speed(v) {
      engineChanges.push(['speed', v]);
      this._speed = v;
    },
    get speed() { return this._speed; }
  };
  const adapter = {
    createDanmuClient: function (roomId, onDanmu, onStatus) {
      const client = {
        roomId: roomId,
        onDanmu: onDanmu,
        onStatus: onStatus,
        started: false,
        stopped: false,
        start: function () {
          this.started = true;
          this.onStatus('connected');
        },
        stop: function () {
          this.stopped = true;
          this.onStatus('closed');
        }
      };
      created.push(client);
      return client;
    }
  };
  const sandbox = {
    window: {
      PlatformAdapter: {
        get: function (platform) { return platform === 'bilibili' ? adapter : null; },
        normalizeRoomId: function (_platform, roomId) { return String(roomId).replace(/\D/g, ''); }
      },
      App: {
        getDanmuEngine: function () { return engine; },
        onDanmu: function (message) { rendered.push(message); },
        onDanmuStatus: function (status) { statuses.push(status); }
      }
    },
    console: console
  };
  vm.createContext(sandbox);
  const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'danmu.js'), 'utf8');
  vm.runInContext(source, sandbox, { filename: 'js/danmu.js' });
  const manager = sandbox.window.DanmuManager;

  const client = manager.start('bilibili', 'https://live.bilibili.com/12345');
  assert.ok(client);
  assert.equal(client.roomId, '12345');
  assert.equal(client.started, true);
  assert.equal(manager.current(), client);
  assert.equal(manager.currentPlatform(), 'bilibili');
  assert.deepEqual(statuses, ['connecting', 'connected']);

  client.onDanmu({ user: '观众', text: '你好' });
  assert.deepEqual(rendered, [{ user: '观众', text: '你好' }]);

  manager.pause();
  assert.equal(engine.running, false);
  assert.equal(cleared, 1);
  manager.resume();
  assert.equal(engine.running, true);
  manager.setFontSize(30);
  manager.setMaxOnScreen(12);
  manager.setSpeed(1.5);
  assert.deepEqual(engineChanges, [['size', 30], ['max', 12], ['speed', 1.5]]);

  manager.stop();
  assert.equal(client.stopped, true);
  assert.equal(manager.current(), null);
  assert.deepEqual(statuses, ['connecting', 'connected', 'closed']);
  manager.stop();
  assert.deepEqual(statuses, ['connecting', 'connected', 'closed']);
});

test('Huya batch push keeps all chat notices in order and ignores other events', () => {
  const item = (uri, text) => tarsStructField(0, Buffer.concat([
    tarsIntField(0, uri), tarsBytesField(1, tarsStringField(3, text))
  ]));
  const batch = huyaEncodeJceCommand(22, Buffer.concat([
    Buffer.from(tarsHead(1, 9)), tarsIntField(0, 3),
    item(1400, '第一条'), item(6111, '其他事件'), item(1400, '第二条')
  ]));
  assert.deepEqual(huyaDecodeDanmuFrames(batch).map(m => m.text), ['第一条', '第二条']);
});

test('Android Huya prefers direct chat, retries via local relay and preserves remote proxies', () => {
  const urls = [];
  let base = 'http://127.0.0.1:8095';
  const sandbox = {
    window: { LiveHubFullscreen: {} },
    localStorage: { getItem: () => base },
    WebSocket: class { constructor(url) { urls.push(url); } close() {} },
    setTimeout: () => 1, clearTimeout() {}, clearInterval() {}
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../js/platforms.js'), 'utf8'), sandbox);
  const client = new sandbox.HuyaDanmuClient('518518', () => {});
  client._connect();
  assert.equal(urls[0], 'wss://cdnws.api.huya.com/');
  client.ws.onclose();
  client._connect();
  assert.ok(urls[1].startsWith('ws://127.0.0.1:8095/ws?target='));
  base = 'https://relay.example.org';
  new sandbox.HuyaDanmuClient('518518', () => {})._connect();
  assert.ok(urls[2].startsWith('wss://relay.example.org/ws?target='));
});

test('Douyin retries back off until a valid message confirms this socket', async () => {
  const statuses = [];
  const client = PlatformAdapter.get('douyin').createDanmuClient('7720536704771328818', () => {}, s => statuses.push(s));
  assert.match(client._buildWsUrl(), /room_id=7720536704771328818/);
  client.retries = 3;
  client._scheduleReconnect();
  assert.deepEqual(statuses, ['unavailable']);
  clearTimeout(client.reconnectTimer);
  client.reconnectTimer = null;
  const frame = douyinEncodePushFrame({payloadType: 'msg', payload: pbBytes(2, 'cursor')});
  client.ws = {};
  client._handleBytes(frame);
  client.ws = {};
  await Promise.resolve();
  assert.equal(client.retries, 4);
  client._handleBytes(frame);
  await Promise.resolve();
  assert.equal(client.retries, 0);
  assert.deepEqual(statuses, ['unavailable', 'connected']);
  client.stop();
});

test('Android Douyu uses direct chat, waits for login and honors remote relays', () => {
  let base = 'http://127.0.0.1:8095';
  const statuses = [];
  const sandbox = {
    window: { LiveHubFullscreen: {} }, localStorage: { getItem: () => base },
    WebSocket: class { constructor(url) { this.url = url; } close() {} },
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    TextEncoder, TextDecoder, Uint8Array
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../js/platforms.js'), 'utf8'), sandbox);
  const client = new sandbox.DouyuDanmuClient('63136', () => {}, s => statuses.push(s));
  client.start();
  assert.equal(client.ws.url, 'wss://danmuproxy.douyu.com:8506/');
  client.ws.onopen();
  assert.deepEqual(statuses, ['connecting']);
  client._handleBytes(douyuEncodeFrame('type@=loginres/', 690));
  assert.equal(statuses.at(-1), 'connected');
  client.stop();
  base = 'https://relay.example.org';
  const remote = new sandbox.DouyuDanmuClient('63136', () => {});
  remote.start();
  assert.ok(remote.ws.url.startsWith('wss://relay.example.org/ws?target='));
  remote.stop();
});

test('Android Douyin reports only live rows and stops its page with the current session', () => {
  const actions = [], events = {}, messages = [], statuses = [];
  let timer;
  const sandbox = {
    window: {
      LiveHubFullscreen: { postMessage: raw => actions.push(JSON.parse(raw)) },
      addEventListener: (name, cb) => { events[name] = cb; },
      removeEventListener: name => { delete events[name]; }
    },
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    setTimeout(fn) { timer = fn; return 1; }, clearTimeout() {}
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../js/platforms.js'), 'utf8'), sandbox);
  const chat = sandbox.DouyinAdapter.createDanmuClient('97357794054', m => messages.push(m), status => statuses.push(status));
  chat.start();
  timer();
  assert.equal(actions[0].action, 'chatStart');
  const rows = [['viewer', 'test']];
  events['livehub-chat']({ detail: { id: 0, rows } });
  assert.equal(messages.length, 0);
  events['livehub-chat']({ detail: { id: actions[0].id, rows } });
  assert.equal(messages[0].text, 'test');
  assert.equal(statuses.at(-1), 'connected');
  chat.stop();
  assert.equal(actions.at(-1).action, 'chatStop');
  assert.ok(!events['livehub-chat']);
});

test('paid comments, gifts and regular chat remain distinct without guessing monetary amounts', () => {
  const sc = biliParseDanmuPacket({ operation: 5, body: JSON.stringify({ cmd: 'SUPER_CHAT_MESSAGE',
    data: { id_str: '778899', user_info: { uname: '观众' }, price: 30, message: '晚上好' } }) });
  assert.deepEqual(sc, { special: 'paid', user: '观众', text: '晚上好', price: '¥30', eventId: '778899' });
  assert.equal(biliParseDanmuJson({cmd:'SEND_GIFT', data:{uname:'A', giftName:'花', num:2}}).special, 'gift');
  const ssd = douyuParseDanmu('type@=ssd/sdid@=12/content@=加油/');
  assert.equal(ssd.text, '加油');
  assert.equal(ssd.special, 'super');
  assert.equal(ssd.price, '');
  assert.equal(douyuParseDanmu('type@=chatmsg/nn@=A/txt@=付费留言/').special, undefined);
  assert.equal(douyuParseDanmu('type@=dgb/gfid@=1/nn@=A/gfcnt@=2/').text, '送出礼物 × 2');
  const item = Buffer.concat([tarsIntField(0, 123), tarsStringField(1,'order'), tarsIntField(2,2),
    tarsStringField(6,'观众'), tarsStringField(7,'礼物留言内容')]);
  const frame = huyaEncodeJceCommand(7, Buffer.concat([tarsIntField(1,6501), tarsBytesField(2,item)]));
  assert.deepEqual(huyaDecodeDanmuFrame(frame), { special: 'giftNote', user: '观众',
    text:'礼物留言内容', eventId:'order', price:'' });
  const payload = Buffer.concat([pbInt(5,3), pbBytes(7,pbBytes(3,'访客')),pbBytes(15,pbBytes(16,'玫瑰'))]);
  const gift = require('../js/platforms.js').douyinGiftMessage({payload, msgId:42});
  assert.equal(gift.user, '访客');
  assert.equal(gift.special, 'gift');
  assert.equal(gift.text,'送出玫瑰 × 3');
  assert.equal(gift.price,'');
});

test('B站醒目留言优先使用截止时间，缺失时按开始时间和秒数计算', () => {
  const parse = data => biliParseDanmuJson({cmd: 'SUPER_CHAT_MESSAGE', data: {message: 'SC', ...data}});
  assert.equal(parse({start_time: 100, time: 60, end_time: 155}).expiresAt, 155000);
  assert.equal(parse({start_time: 100, time: 60}).expiresAt, 160000);
  const before = Date.now();
  const end = parse({time: 60}).expiresAt;
  assert.ok(end >= before + 60000 && end <= Date.now() + 60000);
});

test('虎牙实时超级弹幕按剩余时间到期，不根据金额重算', () => {
  function parse(left) {
    const entry = Buffer.concat([tarsStructField(0, tarsStringField(1, '访客')),
      tarsStringField(1, '加油'), tarsIntField(2, 30), tarsIntField(4, 120),
      left == null ? Buffer.alloc(0) : tarsIntField(5, left), tarsIntField(9, 456)]);
    const body = Buffer.concat([Buffer.from(tarsHead(1, 9)), tarsIntField(0, 1), tarsStructField(0, entry)]);
    return huyaDecodeDanmuFrame(huyaEncodeJceCommand(7, Buffer.concat([
      tarsIntField(1, 2001314), tarsBytesField(2, body)])));
  }
  const now = Date.now();
  const sc = parse(7);
  assert.equal(sc.user, '访客');
  assert.equal(sc.price, '¥30');
  assert.equal(sc.eventId, '456');
  assert.equal(sc.special, 'paid');
  assert.ok(sc.expiresAt >= now + 7000 && sc.expiresAt <= Date.now() + 7000);
  assert.ok(parse(null).expiresAt >= now + 120000);
  assert.equal(parse(0), null);
});

test('huyaParseSearch reads game_-prefixed search docs and merges anchor and live-room groups', () => {
  const payload = { response: {
    1: { docs: [
      { room_id: 660000, game_nick: '赛事', live_intro: '预告', game_avatarUrl180: 'https://a/avatar.jpg', gameLiveOn: true },
      { room_id: 1, game_nick: '没开播', game_avatarUrl180: 'https://a/off.jpg', gameLiveOn: false }
    ] },
    1024: { docs: [{ game_id: 1, game_name: '英雄联盟' }] },
    3: { docs: [
      { room_id: 660000, game_nick: '赛事', game_introduction: '决赛', game_screenshot: '//shot/1.jpg',
        game_imgUrl: 'https://a/avatar.jpg', gameName: '英雄联盟', game_total_count: 123 },
      { room_id: 333003, game_nick: '姿态', game_introduction: '团播', game_screenshot: 'https://shot/2.jpg', game_total_count: 9 }
    ] }
  } };
  const rooms = huyaParseSearch(payload);
  assert.deepEqual(rooms.map(r => r.roomId), ['660000', '333003', '1']);
  assert.equal(rooms[0].title, '预告');
  assert.equal(rooms[0].anchor, '赛事');
  assert.equal(rooms[0].cover, 'https://shot/1.jpg');
  assert.equal(rooms[0].online, 123);
  assert.equal(rooms[0].area, '英雄联盟');
  assert.equal(rooms[1].cover, 'https://shot/2.jpg');
  assert.equal(rooms[2].live, false);
  assert.equal(rooms[2].cover, 'https://a/off.jpg');
  assert.ok(rooms.every(r => !('_shot' in r)));
});
