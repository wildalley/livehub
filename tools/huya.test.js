'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  PlatformAdapter,
  HUYA_PLAY_USER_AGENT,
  buildHuyaFlvUrl,
  buildHuyaHlsUrl,
  extractHuyaStreams,
  extractHuyaPageStreams,
  huyaEncodeWupTokenRequest,
  huyaDecodeWupTokenResponse,
  huyaWupTokenExpiry,
  huyaRequestNativeToken,
  huyaResetViewerIdentity,
  huyaRotateViewerUid,
  normalizeRoomId,
  webPlayableStream
} = require('../js/platforms');

const NOW = 1760000000000;
const UID = 12345678;
const PRESENTER_UID = 987654321;
const FUTURE_WS_TIME = Math.floor((NOW + 3600000) / 1000).toString(16);
const PAST_WS_TIME = Math.floor((NOW - 3600000) / 1000).toString(16);
const REAL_FUTURE_WS_TIME = Math.floor((Date.now() + 3600000) / 1000).toString(16);
const FM = Buffer.from('testPrefix_$0_$1_$2_$3').toString('base64');
const WUP_NATIVE_REQUEST_HEX =
  '0000009210032c3c4c56066c6976657569661167657443646e546f6b656e496e666f45787d0000650800010604745265711d0000580a0600162837383934313936392d323535393436313539332d31303939323830333833373330333036323532382c3a0c16002600361770635f6578652637303630303030266f6666696369616c46005c660076000b40420b8c980ca80c';
const WUP_WEB_REQUEST_HEX =
  '000000c010032c3c4c56066c6976657569661167657443646e546f6b656e496e666f45787d000100920800010604745265711d000100840a061b68747470733a2f2f74782e666c762e687579612e636f6d2f737263160b73747265616d2d6e616d652c3a0300000145fddc7d15160c666978747572652d6775696426003615776562683526302e312e3026776562736f636b6574461c79797569643d313430303132333435363738393b20666f6f3d6261725c660076000b40420b8c980ca80c';
const WUP_RESPONSE_OK_HEX =
  '0000009810032c3c4c56066c6976657569661167657443646e546f6b656e496e666f45787d00006b08000206001d0000010c0604745273701d0000570a065077735365637265743d61626326777354696d653d366162613337303126666d3d63484a6c5a6d6c345879517758795178587951795879517a2663747970653d687579615f70635f65786526743d31303011012c0b8c980ca80c';
const WUP_RESPONSE_REFUSED_HEX =
  '0000004710032c3c4c56066c6976657569661167657443646e546f6b656e496e666f45787d00001a08000206001d00000200fd0604745273701d0000050a06001c0b8c980ca80c';

function tarsHead(tag, type) {
  if (tag < 15) return [(tag << 4) | type];
  return [0xf0 | type, tag];
}

function tarsIntField(tag, value) {
  const v = Number(value) || 0;
  if (v === 0) return Buffer.from(tarsHead(tag, 12));
  if (v >= -128 && v <= 127) return Buffer.from([].concat(tarsHead(tag, 0), [v & 255]));
  if (v >= -32768 && v <= 32767) {
    const body = Buffer.alloc(2);
    body.writeInt16BE(v);
    return Buffer.concat([Buffer.from(tarsHead(tag, 1)), body]);
  }
  const body = Buffer.alloc(4);
  body.writeInt32BE(v);
  return Buffer.concat([Buffer.from(tarsHead(tag, 2)), body]);
}

function tarsStringField(tag, value) {
  const bytes = Buffer.from(String(value), 'utf8');
  if (bytes.length <= 255) {
    return Buffer.concat([Buffer.from([].concat(tarsHead(tag, 6), [bytes.length])), bytes]);
  }
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([Buffer.from(tarsHead(tag, 7)), length, bytes]);
}

function tarsBytesField(tag, data) {
  const bytes = Buffer.from(data);
  return Buffer.concat([
    Buffer.from(tarsHead(tag, 13)),
    Buffer.from(tarsHead(0, 0)),
    tarsIntField(0, bytes.length),
    bytes
  ]);
}

function tarsEmptyMap(tag) {
  return Buffer.concat([Buffer.from(tarsHead(tag, 8)), tarsIntField(0, 0)]);
}

function wupResponse(token, expireTime, code) {
  const rsp = Buffer.concat([
    Buffer.from(tarsHead(0, 10)),
    tarsStringField(0, token),
    tarsIntField(1, expireTime || 0),
    Buffer.from(tarsHead(0, 11))
  ]);
  const params = Buffer.concat([
    Buffer.from(tarsHead(0, 8)),
    tarsIntField(0, 2),
    tarsStringField(0, ''),
    tarsBytesField(1, tarsIntField(0, code || 0)),
    tarsStringField(0, 'tRsp'),
    tarsBytesField(1, rsp)
  ]);
  const packet = Buffer.concat([
    tarsIntField(1, 3),
    tarsIntField(2, 0),
    tarsIntField(3, 0),
    tarsIntField(4, 0),
    tarsStringField(5, 'liveui'),
    tarsStringField(6, 'getCdnTokenInfoEx'),
    tarsBytesField(7, params),
    tarsIntField(8, 0),
    tarsEmptyMap(9),
    tarsEmptyMap(10),
    Buffer.from(tarsHead(0, 11))
  ]);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(packet.length + 4);
  return Buffer.concat([head, packet]);
}

function futureWupToken(wsTime) {
  return 'wsSecret=old&wsTime=' + (wsTime || REAL_FUTURE_WS_TIME) +
    '&fm=' + encodeURIComponent(FM) + '&ctype=huya_pc_exe&t=100&fs=bgct';
}

function fakeWupResponse() {
  return wupResponse(futureWupToken(), 300, 0);
}

function isWupUrl(url) {
  return String(url).indexOf('wup.huya.com') >= 0;
}

function antiCode(wsTime, ctype, platform) {
  return [
    'wsSecret=old',
    'wsTime=' + wsTime,
    'fm=' + encodeURIComponent(FM),
    'ctype=' + (ctype || 'huya_live'),
    'fs=bgct',
    't=' + (platform || '100')
  ].join('&');
}

function customAntiCode(templateText, wsTime, ctype, platform) {
  return [
    'wsSecret=old',
    'wsTime=' + wsTime,
    'fm=' + encodeURIComponent(Buffer.from(templateText).toString('base64')),
    'ctype=' + (ctype || 'huya_live'),
    'fs=bgct',
    't=' + (platform || '100')
  ].join('&');
}

function streamInfo(overrides) {
  return Object.assign({
    sCdnType: 'AL',
    sStreamName: 'room-518518',
    sFlvUrl: 'https://al.flv.huya.com/src',
    sFlvUrlSuffix: 'flv',
    sFlvAntiCode: antiCode(FUTURE_WS_TIME),
    iBitRate: 0
  }, overrides || {});
}

function expectedHuyaSecret(uid, stream, ctype, platform, wsTime, templateText, nowMs) {
  const calcUid = platform === '103' ? String(uid) : huyaRotateViewerUid(uid);
  const seqid = (BigInt(uid) + BigInt(nowMs == null ? NOW : nowMs)).toString();
  const hash = crypto.createHash('md5')
    .update(seqid + '|' + ctype + '|' + platform).digest('hex');
  const source = (templateText || 'testPrefix_$0_$1_$2_$3')
    .replace(/\$0/g, calcUid)
    .replace(/\$1/g, stream)
    .replace(/\$2/g, hash)
    .replace(/\$3/g, wsTime);
  return {
    calcUid: calcUid,
    seqid: seqid,
    secret: crypto.createHash('md5').update(source).digest('hex')
  };
}

test('buildHuyaFlvUrl signs with anonymous viewer UID and current web algorithm', () => {
  const url = buildHuyaFlvUrl(streamInfo(), NOW, UID);
  assert.ok(url);
  const parsed = new URL(url);
  const expected = expectedHuyaSecret(UID, 'room-518518', 'huya_live', '100', FUTURE_WS_TIME);

  assert.equal(parsed.protocol, 'https:');
  assert.equal(parsed.pathname, '/src/room-518518.flv');
  assert.equal(parsed.searchParams.get('wsSecret'), expected.secret);
  assert.equal(parsed.searchParams.get('wsTime'), FUTURE_WS_TIME);
  assert.equal(parsed.searchParams.get('u'), expected.calcUid);
  assert.equal(parsed.searchParams.get('u'), '3160493568');
  assert.equal(parsed.searchParams.get('seqid'), expected.seqid);
  assert.equal(parsed.searchParams.get('ctype'), 'huya_live');
  assert.equal(parsed.searchParams.get('ver'), '1');
  assert.equal(parsed.searchParams.get('t'), '100');
  assert.equal(parsed.searchParams.get('fs'), 'bgct');
  assert.equal(parsed.searchParams.get('codec'), '264');
  assert.equal(parsed.searchParams.get('ratio'), null);
  assert.equal(parsed.searchParams.get('fm'), null);
  assert.equal(parsed.searchParams.get('sdk_sid'), null);
  assert.equal(parsed.searchParams.get('sv'), null);
});

test('buildHuyaFlvUrl rotates only the low 32 bits and preserves the high 32 bits', () => {
  const cases = [
    ['12345678', '3160493568'],
    ['1400123456789', '1399563556349'],
    ['1471259343403', '1472703638413'],
    ['1468407317036', '1468434361571']
  ];
  cases.forEach(function (uid) {
    assert.equal(huyaRotateViewerUid(uid[0]), uid[1]);
    const url = buildHuyaFlvUrl(streamInfo(), NOW, uid[0]);
    const parsed = new URL(url);
    const expected = expectedHuyaSecret(uid[0], 'room-518518', 'huya_live', '100', FUTURE_WS_TIME);
    assert.equal(parsed.searchParams.get('u'), uid[1]);
    assert.equal(parsed.searchParams.get('seqid'), expected.seqid);
    assert.equal(parsed.searchParams.get('wsSecret'), expected.secret);
  });
});

test('buildHuyaFlvUrl preserves profileRoom tars_mp t=102 AntiCode family', () => {
  const info = streamInfo({ sFlvAntiCode: antiCode(FUTURE_WS_TIME, 'tars_mp', '102') });
  const url = buildHuyaFlvUrl(info, NOW, UID);
  const parsed = new URL(url);
  const expected = expectedHuyaSecret(UID, 'room-518518', 'tars_mp', '102', FUTURE_WS_TIME);
  assert.equal(parsed.searchParams.get('t'), '102');
  assert.equal(parsed.searchParams.get('ctype'), 'tars_mp');
  assert.equal(parsed.searchParams.get('ver'), '1');
  assert.equal(parsed.searchParams.get('u'), expected.calcUid);
  assert.equal(parsed.searchParams.get('seqid'), expected.seqid);
  assert.equal(parsed.searchParams.get('uid'), null);
  assert.equal(parsed.searchParams.get('uuid'), null);
  assert.equal(parsed.searchParams.get('wsSecret'), expected.secret);
});

test('buildHuyaHlsUrl follows WAP t=103 uid/uuid variant when present', () => {
  const info = streamInfo({
    sHlsUrl: 'https://tx.hls.huya.com/src',
    sHlsUrlSuffix: 'm3u8',
    sHlsAntiCode: antiCode(FUTURE_WS_TIME, 'tars_mobile', '103')
  });
  const url = buildHuyaHlsUrl(info, NOW, UID);
  const parsed = new URL(url);
  const expected = expectedHuyaSecret(UID, 'room-518518', 'tars_mobile', '103', FUTURE_WS_TIME);
  assert.equal(parsed.searchParams.get('t'), '103');
  assert.equal(parsed.searchParams.get('ver'), '1');
  assert.equal(parsed.searchParams.get('uid'), String(UID));
  assert.match(parsed.searchParams.get('uuid'), /^\d+$/);
  assert.equal(parsed.searchParams.get('u'), null);
  assert.equal(parsed.searchParams.get('wsSecret'), expected.secret);
});

test('buildHuyaFlvUrl fills arbitrary $0-$3 fm templates', () => {
  const info = streamInfo({ sFlvAntiCode: customAntiCode('custom_$2_$3_$1_$0', FUTURE_WS_TIME, 'huya_live', '102') });
  const url = buildHuyaFlvUrl(info, NOW, UID);
  const parsed = new URL(url);
  const expected = expectedHuyaSecret(UID, 'room-518518', 'huya_live', '102', FUTURE_WS_TIME, 'custom_$2_$3_$1_$0');
  assert.equal(parsed.searchParams.get('t'), '102');
  assert.equal(parsed.searchParams.get('wsSecret'), expected.secret);
});

test('buildHuyaHlsUrl matches the current anonymous viewer signing contract', () => {
  const info = {
    sStreamName: 'abc',
    sHlsUrl: 'http://al.hls.huya.com/src',
    sHlsUrlSuffix: 'm3u8',
    sHlsAntiCode: 'wsSecret=old&wsTime=6553f100&fm=c2FsdF8kMF8kMV8kMl8kMw%3D%3D&ctype=huya_live&fs=bgct'
  };
  const url = buildHuyaHlsUrl(info, 1700000000000, 123456, 2000);
  assert.ok(url);
  const parsed = new URL(url);
  assert.equal(parsed.protocol, 'https:');
  assert.equal(parsed.hostname, 'al.hls.huya.com');
  assert.equal(parsed.pathname, '/src/abc.m3u8');
  assert.equal(parsed.searchParams.get('wsSecret'), 'dd964716db66a718b6e5bec30b6cf56e');
  assert.equal(parsed.searchParams.get('seqid'), '1700000123456');
  assert.equal(parsed.searchParams.get('u'), '31604736');
  assert.equal(parsed.searchParams.get('t'), '100');
  assert.equal(parsed.searchParams.get('ctype'), 'huya_live');
  assert.equal(parsed.searchParams.get('ver'), '1');
  assert.equal(parsed.searchParams.get('fs'), 'bgct');
  assert.equal(parsed.searchParams.get('codec'), '264');
  assert.equal(parsed.searchParams.get('ratio'), '2000');
  assert.equal(parsed.searchParams.get('fm'), null);
  assert.equal(parsed.searchParams.get('sdk_sid'), null);
  assert.equal(parsed.searchParams.get('sv'), null);
});

test('buildHuyaFlvUrl refuses to sign without a viewer UID', () => {
  const info = streamInfo({ lPresenterUid: 987654321 });
  assert.equal(buildHuyaFlvUrl(info, NOW, null), '');
  assert.equal(buildHuyaFlvUrl(info, NOW, ''), '');
  assert.equal(buildHuyaFlvUrl(info, NOW, '0'), '');
});

test('buildHuyaFlvUrl enforces the wsTime + 300s grace window', () => {
  assert.equal(buildHuyaFlvUrl(streamInfo({ sFlvAntiCode: antiCode(PAST_WS_TIME) }), NOW, UID), '');
  const withinGrace = Math.floor((NOW - 60000) / 1000).toString(16);
  assert.notEqual(buildHuyaFlvUrl(streamInfo({ sFlvAntiCode: antiCode(withinGrace) }), NOW, UID), '');
  const atBoundary = Math.floor((NOW - 300000) / 1000).toString(16);
  assert.notEqual(buildHuyaFlvUrl(streamInfo({ sFlvAntiCode: antiCode(atBoundary) }), NOW, UID), '');
  const justExpired = Math.floor((NOW - 300001) / 1000).toString(16);
  assert.equal(buildHuyaFlvUrl(streamInfo({ sFlvAntiCode: antiCode(justExpired) }), NOW, UID), '');
});

test('huyaEncodeWupTokenRequest matches native and web TUP3 golden vectors', () => {
  const nativeBody = huyaEncodeWupTokenRequest(
    '78941969-2559461593-10992803837303062528',
    'pc_exe&7060000&official'
  );
  assert.equal(Buffer.from(nativeBody).toString('hex'), WUP_NATIVE_REQUEST_HEX);

  const webBody = huyaEncodeWupTokenRequest('stream-name', 'webh5&0.1.0&websocket', {
    flvUrl: 'https://tx.flv.huya.com/src',
    uid: 1400123456789,
    guid: 'fixture-guid',
    cookie: 'yyuid=1400123456789; foo=bar'
  });
  assert.equal(Buffer.from(webBody).toString('hex'), WUP_WEB_REQUEST_HEX);

  const longCookie = 'yyuid=1400123456789; ' + Array(40).fill('k=v123').join('; ');
  const longBody = huyaEncodeWupTokenRequest('stream-name', 'webh5&0.1.0&websocket', {
    flvUrl: 'https://al.flv.huya.com/src',
    uid: 1400123456789,
    guid: 'fixture-guid',
    cookie: longCookie
  });
  const cookieHex = Buffer.from(longCookie, 'utf8').toString('hex');
  assert.equal(
    Buffer.from(longBody).toString('hex'),
    '000001fa10032c3c4c56066c6976657569661167657443646e546f6b656e496e666f45787d000101cc0800010604745265711d000101be0a061b68747470733a2f2f616c2e666c762e687579612e636f6d2f737263160b73747265616d2d6e616d652c3a0300000145fddc7d15160c666978747572652d6775696426003615776562683526302e312e3026776562736f636b65744700000153' +
    cookieHex + '5c660076000b40420b8c980ca80c'
  );
});

test('huyaDecodeWupTokenResponse decodes token, expiry and signed error codes', () => {
  const ok = huyaDecodeWupTokenResponse(Buffer.from(WUP_RESPONSE_OK_HEX, 'hex'));
  assert.deepEqual(ok, {
    code: 0,
    token: 'wsSecret=abc&wsTime=6aba3701&fm=cHJlZml4XyQwXyQxXyQyXyQz&ctype=huya_pc_exe&t=100',
    expireTime: 300
  });
  const refused = huyaDecodeWupTokenResponse(Buffer.from(WUP_RESPONSE_REFUSED_HEX, 'hex'));
  assert.equal(refused.code, -3);
  assert.equal(refused.token, '');
  assert.equal(refused.expireTime, 0);
  assert.throws(() => huyaDecodeWupTokenResponse(Buffer.from('00000010', 'hex')), /WUP/);
});

test('huyaWupTokenExpiry bounds by wsTime + 300s and earlier server expiry', () => {
  const wsTime = '6aba3701';
  const wsBase = parseInt(wsTime, 16) * 1000;
  const token = 'wsSecret=x&wsTime=' + wsTime + '&fm=x';
  assert.equal(huyaWupTokenExpiry(token, 0, wsBase), wsBase + 300000);
  assert.equal(huyaWupTokenExpiry(token, 300, wsBase), wsBase + 300000);
  assert.equal(huyaWupTokenExpiry(token, wsBase - 5000, wsBase), wsBase - 5000);
  assert.equal(huyaWupTokenExpiry(token, Math.floor((wsBase - 5000) / 1000), wsBase), wsBase - 5000);
  assert.equal(huyaWupTokenExpiry('wsSecret=x', 300, wsBase), 0);
});

test('huyaRequestNativeToken posts binary WUP and deduplicates in-flight requests', async () => {
  const oldFetch = global.fetch;
  const oldWindow = global.window;
  huyaResetViewerIdentity();
  global.window = { location: { hostname: '127.0.0.1', origin: 'http://127.0.0.1:8095' } };
  let wupCalls = 0;
  let captured = null;
  global.fetch = function (url, options) {
    assert.match(String(url), /\/proxy\?url=https%3A%2F%2Fwup\.huya\.com%2F/);
    wupCalls++;
    captured = { url: String(url), options: options };
    return new Promise(function (resolve) {
      setTimeout(function () { resolve(fakeResponse(200, fakeWupResponse())); }, 10);
    });
  };
  try {
    const results = await Promise.all([
      huyaRequestNativeToken('room-518518'),
      huyaRequestNativeToken('room-518518')
    ]);
    assert.equal(wupCalls, 1);
    assert.equal(results[0].token, results[1].token);
    assert.match(results[0].token, /wsTime=/);
    assert.equal(captured.options.method, 'POST');
    assert.equal(captured.options.headers['Content-Type'], 'application/x-wup');
    const body = Buffer.from(captured.options.body);
    assert.equal(body.readUInt32BE(0), body.length);
    assert.match(body.toString('latin1'), /room-518518/);
  } finally {
    global.fetch = oldFetch;
    global.window = oldWindow;
    huyaResetViewerIdentity();
  }
});

test('huyaRequestNativeToken rejects non-zero WUP return codes', async () => {
  const oldFetch = global.fetch;
  const oldWindow = global.window;
  huyaResetViewerIdentity();
  global.window = { location: { hostname: '127.0.0.1', origin: 'http://127.0.0.1:8095' } };
  global.fetch = function () {
    return Promise.resolve(fakeResponse(200, wupResponse('', 0, -3)));
  };
  try {
    await assert.rejects(huyaRequestNativeToken('room-518518'), /WUP code -3/);
  } finally {
    global.fetch = oldFetch;
    global.window = oldWindow;
    huyaResetViewerIdentity();
  }
});

test('buildHuyaHlsUrl signs HLS with its own antiCode and requested ratio', () => {
  const info = streamInfo({
    sHlsUrl: 'https://tx.hls.huya.com/src',
    sHlsUrlSuffix: 'm3u8',
    sHlsAntiCode: antiCode(FUTURE_WS_TIME, 'tars_mp', '102')
  });
  const url = buildHuyaHlsUrl(info, NOW, UID, 4000);
  const parsed = new URL(url);
  assert.equal(parsed.hostname, 'tx.hls.huya.com');
  assert.equal(parsed.pathname, '/src/room-518518.m3u8');
  assert.equal(parsed.searchParams.get('ctype'), 'tars_mp');
  assert.equal(parsed.searchParams.get('t'), '102');
  assert.equal(parsed.searchParams.get('ver'), '1');
  assert.equal(parsed.searchParams.get('u'), huyaRotateViewerUid(UID));
  assert.equal(parsed.searchParams.get('seqid'), String(BigInt(UID) + BigInt(NOW)));
  assert.equal(parsed.searchParams.get('ratio'), '4000');
  assert.match(parsed.searchParams.get('wsSecret'), /^[0-9a-f]{32}$/);
});

test('extractHuyaStreams rejects invalid wsTime instead of playing it', () => {
  const payload = {
    data: {
      liveStatus: 'ON',
      stream: { flv: { multiLine: [{ url: 'https://al.flv.huya.com/live/stream.flv?wsTime=not-hex' }] } }
    }
  };
  const info = extractHuyaStreams(payload, NOW, UID);
  assert.equal(info.urls.flv, '');
  assert.equal(info.isLive, true);
});

test('extractHuyaStreams uses multiLine when base signing info is unavailable', () => {
  const payload = {
    status: 200,
    data: {
      realLiveStatus: 'ON',
      liveData: { introduction: '测试标题', roomName: '房间名', cateName: '英雄联盟' },
      profileInfo: { nick: '主播名' },
      stream: {
        flv: { multiLine: [{ url: 'http://al.flv.huya.com/live/stream.flv?wsTime=' + FUTURE_WS_TIME }] },
        hls: { multiLine: [{ url: 'http://al.hls.huya.com/live/stream.m3u8?wsTime=' + FUTURE_WS_TIME }] }
      }
    }
  };
  const info = extractHuyaStreams(payload, NOW, UID);
  assert.equal(info.isLive, true);
  assert.equal(info.liveStatus, 'ON');
  assert.equal(info.title, '测试标题');
  assert.equal(info.anchor, '主播名');
  assert.equal(info.area, '英雄联盟');
  assert.match(info.urls.flv, /^https:\/\/al\.flv\.huya\.com\/live\/stream\.flv\?/);
  assert.match(info.urls.hls, /^https:\/\/al\.hls\.huya\.com\/live\/stream\.m3u8\?/);
});

test('extractHuyaStreams prefers self-signed huya_live source over mobile multiLine', () => {
  const payload = {
    data: {
      realLiveStatus: 'ON',
      stream: {
        flv: { multiLine: [{ url: 'https://tx.flv.huya.com/src/mobile.flv?ctype=tars_mobile&wsTime=' + FUTURE_WS_TIME }] },
        baseSteamInfoList: [streamInfo()]
      }
    }
  };
  const info = extractHuyaStreams(payload, NOW, UID);
  const url = new URL(info.urls.flv);
  assert.equal(url.hostname, 'al.flv.huya.com');
  assert.equal(url.searchParams.get('ctype'), 'huya_live');
  assert.match(url.searchParams.get('wsSecret'), /^[0-9a-f]{32}$/);
});

test('extractHuyaStreams exposes self-signed HLS before mobile multiLine fallback', () => {
  const payload = {
    data: {
      realLiveStatus: 'ON',
      stream: {
        hls: { multiLine: [{ url: 'https://mobile.hls.huya.com/live/mobile.m3u8?ctype=tars_mobile&wsTime=' + FUTURE_WS_TIME }] },
        baseSteamInfoList: [streamInfo({
          sCdnType: 'TX',
          sHlsUrl: 'https://tx.hls.huya.com/src',
          sHlsUrlSuffix: 'm3u8',
          sHlsAntiCode: antiCode(FUTURE_WS_TIME, 'tars_mp')
        })]
      }
    }
  };
  const info = extractHuyaStreams(payload, NOW, UID);
  assert.ok(info.urls.hlsCandidates.length >= 3);
  assert.equal(new URL(info.urls.hlsCandidates[0]).hostname, 'tx.hls.huya.com');
  assert.equal(new URL(info.urls.hlsCandidates[0]).searchParams.get('ctype'), 'huya_webh5');
  assert.equal(new URL(info.urls.hlsCandidates[0]).searchParams.get('t'), '100');
  assert.equal(new URL(info.urls.hlsCandidates[1]).hostname, 'tx.hls.huya.com');
  assert.equal(new URL(info.urls.hlsCandidates[1]).searchParams.get('ctype'), 'tars_mp');
  assert.equal(new URL(info.urls.hlsCandidates[2]).hostname, 'mobile.hls.huya.com');
});

test('extractHuyaStreams adds huya_webh5 compatibility candidate for tars_mp t=102', () => {
  function payloadFor(cdn) {
    return {
      data: {
        realLiveStatus: 'ON',
        stream: {
          baseSteamInfoList: [streamInfo({
            sCdnType: cdn,
            sFlvUrl: 'https://' + cdn.toLowerCase() + '.flv.huya.com/src',
            sFlvAntiCode: antiCode(FUTURE_WS_TIME, 'tars_mp', '102')
          })]
        }
      }
    };
  }
  const al = extractHuyaStreams(payloadFor('AL'), NOW, UID);
  assert.equal(al.urls.flvCandidates.length, 2);
  assert.equal(new URL(al.urls.flvCandidates[0]).searchParams.get('ctype'), 'tars_mp');
  assert.equal(new URL(al.urls.flvCandidates[0]).searchParams.get('t'), '102');
  assert.equal(new URL(al.urls.flvCandidates[1]).searchParams.get('ctype'), 'huya_webh5');
  assert.equal(new URL(al.urls.flvCandidates[1]).searchParams.get('t'), '100');
  assert.equal(new URL(al.urls.flvCandidates[1]).searchParams.get('fs'), 'bgct');

  const tx = extractHuyaStreams(payloadFor('TX'), NOW, UID);
  assert.equal(tx.urls.flvCandidates.length, 2);
  const normalized = new URL(tx.urls.flvCandidates[0]);
  assert.equal(normalized.searchParams.get('ctype'), 'huya_webh5');
  assert.equal(normalized.searchParams.get('t'), '100');
  assert.equal(normalized.searchParams.get('fs'), 'bgct');
  const signAt = BigInt(normalized.searchParams.get('seqid')) - BigInt(UID);
  const expected = expectedHuyaSecret(
    UID, 'room-518518', 'huya_webh5', '100', FUTURE_WS_TIME, undefined, Number(signAt)
  );
  assert.equal(normalized.searchParams.get('wsSecret'), expected.secret);
  assert.equal(new URL(tx.urls.flvCandidates[1]).searchParams.get('ctype'), 'tars_mp');
  assert.equal(new URL(tx.urls.flvCandidates[1]).searchParams.get('t'), '102');
});

test('extractHuyaStreams prioritizes native WUP FLV token and keeps web fallback', () => {
  const token = 'wsSecret=old&wsTime=' + FUTURE_WS_TIME + '&fm=' + encodeURIComponent(FM) +
    '&ctype=huya_pc_exe&t=100&fs=bgct';
  const payload = {
    data: {
      realLiveStatus: 'ON',
      profileInfo: { uid: PRESENTER_UID },
      stream: {
        baseSteamInfoList: [streamInfo({
          sFlvAntiCode: antiCode(FUTURE_WS_TIME, 'tars_mp', '102'),
          sHlsUrl: 'https://al.hls.huya.com/src',
          sHlsUrlSuffix: 'm3u8',
          sHlsAntiCode: antiCode(FUTURE_WS_TIME, 'huya_live', '100')
        })]
      }
    }
  };
  const info = extractHuyaStreams(payload, NOW, UID, '0', {
    nativeTokens: { 'room-518518': token }
  });
  assert.equal(info.urls.flvCandidates.length, 3);
  const native = new URL(info.urls.flvCandidates[0]);
  assert.equal(native.searchParams.get('ctype'), 'huya_pc_exe');
  assert.equal(native.searchParams.get('t'), '100');
  assert.equal(native.searchParams.get('u'), huyaRotateViewerUid(PRESENTER_UID));
  const nativeSignAt = BigInt(native.searchParams.get('seqid')) - BigInt(PRESENTER_UID);
  const expectedNative = expectedHuyaSecret(
    PRESENTER_UID, 'room-518518', 'huya_pc_exe', '100', FUTURE_WS_TIME, undefined, Number(nativeSignAt)
  );
  assert.equal(native.searchParams.get('wsSecret'), expectedNative.secret);
  const fallback = new URL(info.urls.flvCandidates[1]);
  assert.equal(fallback.searchParams.get('ctype'), 'tars_mp');
  assert.equal(fallback.searchParams.get('u'), huyaRotateViewerUid(UID));
  const hls = new URL(info.urls.hls);
  assert.equal(hls.searchParams.get('ctype'), 'huya_live');
  assert.equal(hls.searchParams.get('t'), '100');
  assert.equal(hls.searchParams.get('u'), huyaRotateViewerUid(UID));
  const hlsSignAt = BigInt(hls.searchParams.get('seqid')) - BigInt(UID);
  const expectedHls = expectedHuyaSecret(
    UID, 'room-518518', 'huya_live', '100', FUTURE_WS_TIME, undefined, Number(hlsSignAt)
  );
  assert.equal(hls.searchParams.get('wsSecret'), expectedHls.secret);
});

test('extractHuyaStreams signs with viewer UID and ignores presenter UID', () => {
  const payload = {
    data: {
      realLiveStatus: 'ON',
      profileInfo: { uid: 987654321, nick: '主播' },
      stream: {
        hls: { multiLine: [{ url: 'https://mobile.hls.huya.com/live/mobile.m3u8?wsTime=' + FUTURE_WS_TIME }] },
        baseSteamInfoList: [streamInfo({
          sHlsUrl: 'https://tx.hls.huya.com/src',
          sHlsUrlSuffix: 'm3u8',
          sHlsAntiCode: antiCode(FUTURE_WS_TIME, 'tars_mp', '102')
        })]
      }
    }
  };
  const info = extractHuyaStreams(payload, NOW, UID);
  const hls = new URL(info.urls.hls);
  assert.equal(hls.searchParams.get('u'), huyaRotateViewerUid(UID));
  assert.notEqual(hls.searchParams.get('u'), huyaRotateViewerUid(987654321));
  const hlsSignAt = BigInt(hls.searchParams.get('seqid')) - BigInt(UID);
  assert.ok(hlsSignAt === BigInt(NOW) || hlsSignAt === BigInt(NOW) + 1n);
  const expectedHls = expectedHuyaSecret(
    UID, 'room-518518', 'tars_mp', '102', FUTURE_WS_TIME, undefined, Number(hlsSignAt)
  );
  assert.equal(hls.searchParams.get('wsSecret'), expectedHls.secret);
  assert.equal(hls.searchParams.get('t'), '102');
  assert.equal(hls.searchParams.get('ctype'), 'tars_mp');
});

test('extractHuyaStreams gives every candidate a distinct signing timestamp', () => {
  const payload = {
    data: {
      realLiveStatus: 'ON',
      stream: {
        baseSteamInfoList: [
          streamInfo({ sCdnType: 'AL', sFlvUrl: 'https://al.flv.huya.com/src' }),
          streamInfo({ sCdnType: 'TX', sFlvUrl: 'https://tx.flv.huya.com/src' })
        ]
      }
    }
  };
  const info = extractHuyaStreams(payload, NOW, UID);
  assert.equal(info.urls.flvCandidates.length, 2);
  const seqids = info.urls.flvCandidates.map(function (url) {
    return new URL(url).searchParams.get('seqid');
  });
  const secrets = info.urls.flvCandidates.map(function (url) {
    return new URL(url).searchParams.get('wsSecret');
  });
  assert.equal(new Set(seqids).size, 2);
  assert.equal(new Set(secrets).size, 2);
  assert.ok(BigInt(seqids[1]) > BigInt(seqids[0]));
});

test('extractHuyaStreams exposes Huya quality rates and all signed CDN candidates', () => {
  const payload = {
    data: {
      realLiveStatus: 'ON',
      stream: {
        baseSteamInfoList: [
          streamInfo({ sCdnType: 'AL', sFlvUrl: 'https://al.flv.huya.com/src' }),
          streamInfo({ sCdnType: 'TX', sFlvUrl: 'https://tx.flv.huya.com/src' })
        ],
        flv: {
          multiLine: [],
          rateArray: [
            { sDisplayName: '原画', iBitRate: 0, iCodecType: 0, iCompatibleFlag: 0 },
            { sDisplayName: '蓝光4M', iBitRate: 4000, iCodecType: 0, iCompatibleFlag: 0 },
            { sDisplayName: '会员蓝光', iBitRate: 10000, iCodecType: 0, iCompatibleFlag: 0, iNeedLogin: 1 }
          ]
        }
      }
    }
  };
  const info = extractHuyaStreams(payload, NOW, UID, '4000');
  assert.equal(info.selectedQuality, '4000');
  assert.deepEqual(info.qualities.map(function (q) { return q.value; }), ['0', '4000']);
  assert.equal(info.urls.flvCandidates.length, 2);
  info.urls.flvCandidates.forEach(function (url) {
    assert.equal(new URL(url).searchParams.get('ratio'), '4000');
  });
});

test('extractHuyaStreams falls back to baseSteamInfoList signing', () => {
  const payload = {
    data: {
      liveStatus: 'ON',
      liveData: { introduction: 'fallback' },
      stream: { baseSteamInfoList: [streamInfo()] }
    }
  };
  const info = extractHuyaStreams(payload, NOW, UID);
  assert.equal(info.isLive, true);
  assert.match(info.urls.flv, /\/room-518518\.flv\?/);
  assert.match(info.urls.flv, /wsSecret=/);
});

test('extractHuyaStreams does not revive an offline room from stale stream data', () => {
  const payload = {
    data: {
      liveStatus: 'OFF',
      stream: {
        flv: { multiLine: [{ url: 'https://al.flv.huya.com/live/old.flv?wsTime=' + FUTURE_WS_TIME }] }
      }
    }
  };
  const info = extractHuyaStreams(payload, NOW, UID);
  assert.equal(info.isLive, false);
  assert.equal(info.liveStatus, 'OFF');
});

test('extractHuyaPageStreams decodes base64 hyPlayerConfig stream data', () => {
  const streamPayload = {
    data: [{
      gameLiveInfo: { uid: 22334455, liveId: '1', nick: '页面主播', roomName: '页面标题', profileRoom: '518518' },
      gameStreamInfoList: [streamInfo({ sFlvAntiCode: antiCode(FUTURE_WS_TIME, 'tars_mp', '102') })]
    }]
  };
  const encoded = Buffer.from(JSON.stringify(streamPayload), 'utf8').toString('base64');
  const html = [
    '<script>var hyPlayerConfig = ' + JSON.stringify({ stream: encoded }) + ';</script>',
    '<script>var TT_ROOM_DATA = {"state":"ON","profileRoom":"518518"};</script>'
  ].join('\n');
  const info = extractHuyaPageStreams(html, NOW, UID);
  assert.equal(info.isLive, true);
  assert.equal(info.title, '页面标题');
  assert.equal(info.anchor, '页面主播');
  assert.equal(info.profileRoom, '518518');
  assert.match(info.urls.flv, /room-518518\.flv/);
  const flv = new URL(info.urls.flv);
  assert.equal(flv.searchParams.get('u'), huyaRotateViewerUid(UID));
  assert.equal(flv.searchParams.get('t'), '102');
  assert.equal(flv.searchParams.get('ctype'), 'tars_mp');
  assert.equal(flv.searchParams.get('ver'), '1');
});

test('extractHuyaPageStreams parses inline stream config from the official room page', () => {
  const streamPayload = {
    data: [{
      gameLiveInfo: { nick: '内嵌主播', roomName: '内嵌标题' },
      gameStreamInfoList: [streamInfo({ sFlvAntiCode: antiCode(FUTURE_WS_TIME, 'huya_live', '100') })]
    }],
    vMultiStreamInfo: [
      { sDisplayName: '原画', iBitRate: 0 },
      { sDisplayName: '蓝光4M', iBitRate: 4000 }
    ]
  };
  const html = [
    '<script>window.HNF_GLOBAL_INIT = { stream: ' + JSON.stringify(streamPayload) + ', other: 1 };</script>',
    '<script>var TT_ROOM_DATA = {"state":"ON","profileRoom":"518518"};</script>'
  ].join('\n');
  const info = extractHuyaPageStreams(html, NOW, UID, '4000');
  assert.equal(info.isLive, true);
  assert.equal(info.title, '内嵌标题');
  assert.equal(info.anchor, '内嵌主播');
  assert.deepEqual(info.qualities.map(function (q) { return q.value; }), ['0', '4000']);
  const flv = new URL(info.urls.flv);
  assert.equal(flv.searchParams.get('ctype'), 'huya_live');
  assert.equal(flv.searchParams.get('t'), '100');
  assert.equal(flv.searchParams.get('ver'), '1');
  assert.equal(flv.searchParams.get('ratio'), '4000');
});

test('extractHuyaPageStreams parses quoted stream config from HNF_GLOBAL_INIT', () => {
  const streamPayload = {
    data: [{
      gameLiveInfo: { uid: PRESENTER_UID, nick: 'JSON主播', roomName: 'JSON标题' },
      gameStreamInfoList: [streamInfo()]
    }]
  };
  const html = '<script>window.HNF_GLOBAL_INIT = ' +
    JSON.stringify({ stream: streamPayload, other: 1 }) + ';</script>';
  const info = extractHuyaPageStreams(html, NOW, UID);
  assert.equal(info.title, 'JSON标题');
  assert.equal(info.anchor, 'JSON主播');
  assert.match(info.urls.flv, /room-518518\.flv/);
});

test('extractHuyaPageStreams accepts URL-encoded hyPlayerConfig stream JSON', () => {
  const streamPayload = {
    data: [{
      gameLiveInfo: { uid: PRESENTER_UID, nick: '编码主播', roomName: '编码标题' },
      gameStreamInfoList: [streamInfo()]
    }]
  };
  const encoded = encodeURIComponent(JSON.stringify(streamPayload));
  const html = '<script>var hyPlayerConfig = ' + JSON.stringify({ stream: encoded }) +
    ';</script><script>var TT_ROOM_DATA = {"state":"ON"};</script>';
  const info = extractHuyaPageStreams(html, NOW, UID);
  assert.equal(info.title, '编码标题');
  assert.equal(info.anchor, '编码主播');
  assert.match(info.urls.flv, /room-518518\.flv/);
});

test('extractHuyaPageStreams ignores a non-stream hyPlayerConfig payload', () => {
  const streamPayload = {
    data: [{
      gameLiveInfo: { nick: '真实主播', roomName: '真实标题' },
      gameStreamInfoList: [streamInfo({ sFlvAntiCode: antiCode(FUTURE_WS_TIME, 'huya_live', '100') })]
    }]
  };
  const decoy = Buffer.from(JSON.stringify({ foo: 'bar' }), 'utf8').toString('base64');
  const html = [
    '<script>var hyPlayerConfig = ' + JSON.stringify({ stream: decoy }) + ';</script>',
    '<script>window.HNF_GLOBAL_INIT = { stream: ' + JSON.stringify(streamPayload) + ' };</script>',
    '<script>var TT_ROOM_DATA = {"state":"ON","profileRoom":"518518"};</script>'
  ].join('\n');
  const info = extractHuyaPageStreams(html, NOW, UID);
  assert.equal(info.title, '真实标题');
  assert.equal(info.anchor, '真实主播');
  assert.match(info.urls.flv, /room-518518\.flv/);
});

test('extractHuyaPageStreams respects TT_ROOM_DATA offline state', () => {
  const streamPayload = {
    data: [{ gameLiveInfo: { nick: 'x' }, gameStreamInfoList: [streamInfo()] }]
  };
  const encoded = Buffer.from(JSON.stringify(streamPayload), 'utf8').toString('base64');
  const html = '<script>var hyPlayerConfig = ' + JSON.stringify({ stream: encoded }) +
    ';</script><script>var TT_ROOM_DATA = {"state":"OFF"};</script>';
  const info = extractHuyaPageStreams(html, NOW, UID);
  assert.equal(info.isLive, false);
  assert.equal(info.liveStatus, 'OFF');
});

test('extractHuyaPageStreams parses qualities and signs HLS from page fallback', () => {
  const streamPayload = {
    data: [{
      gameLiveInfo: { nick: '页面主播', roomName: '页面标题' },
      gameStreamInfoList: [streamInfo({
        sHlsUrl: 'https://tx.hls.huya.com/src',
        sHlsUrlSuffix: 'm3u8',
        sHlsAntiCode: antiCode(FUTURE_WS_TIME, 'tars_mp')
      })]
    }],
    vMultiStreamInfo: [
      { sDisplayName: '原画', iBitRate: 0 },
      { sDisplayName: '蓝光4M', iBitRate: 4000 }
    ]
  };
  const encoded = Buffer.from(JSON.stringify(streamPayload), 'utf8').toString('base64');
  const html = '<script>var hyPlayerConfig = ' + JSON.stringify({ stream: encoded }) +
    ';</script><script>var TT_ROOM_DATA = {"state":"ON"};</script>';
  const info = extractHuyaPageStreams(html, NOW, UID, '4000');
  assert.deepEqual(info.qualities.map(function (q) { return q.value; }), ['0', '4000']);
  assert.equal(info.selectedQuality, '4000');
  const hls = new URL(info.urls.hls);
  assert.equal(hls.hostname, 'tx.hls.huya.com');
  assert.equal(hls.searchParams.get('ctype'), 'tars_mp');
  assert.equal(hls.searchParams.get('ver'), '1');
  assert.equal(hls.searchParams.get('ratio'), '4000');
});

test('extractHuyaPageStreams signs native FLV with gameLiveInfo uid and keeps HLS on viewer uid', () => {
  const token = 'wsSecret=old&wsTime=' + FUTURE_WS_TIME + '&fm=' + encodeURIComponent(FM) +
    '&ctype=huya_pc_exe&t=100&fs=bgct';
  const streamPayload = {
    data: [{
      gameLiveInfo: { uid: PRESENTER_UID, nick: '页面主播', roomName: '页面标题' },
      gameStreamInfoList: [streamInfo({
        sFlvAntiCode: antiCode(FUTURE_WS_TIME, 'tars_mp', '102'),
        sHlsUrl: 'https://al.hls.huya.com/src',
        sHlsUrlSuffix: 'm3u8',
        sHlsAntiCode: antiCode(FUTURE_WS_TIME, 'huya_live', '100')
      })]
    }]
  };
  const html = '<script>var hyPlayerConfig = ' + JSON.stringify({
    stream: Buffer.from(JSON.stringify(streamPayload), 'utf8').toString('base64')
  }) + ';</script><script>var TT_ROOM_DATA = {"state":"ON","profileRoom":"518518"};</script>';
  const info = extractHuyaPageStreams(html, NOW, UID, '0', {
    nativeTokens: { 'room-518518': token }
  });
  const native = new URL(info.urls.flvCandidates[0]);
  assert.equal(native.searchParams.get('ctype'), 'huya_pc_exe');
  assert.equal(native.searchParams.get('t'), '100');
  assert.equal(native.searchParams.get('u'), huyaRotateViewerUid(PRESENTER_UID));
  const hls = new URL(info.urls.hls);
  assert.equal(hls.searchParams.get('ctype'), 'huya_live');
  assert.equal(hls.searchParams.get('u'), huyaRotateViewerUid(UID));
});

test('normalizeRoomId accepts Huya room URLs', () => {
  assert.equal(normalizeRoomId('huya', 'https://www.huya.com/518518'), '518518');
  assert.equal(normalizeRoomId('huya', '518518'), '518518');
});

test('webPlayableStream wraps Huya media URLs with the local stream proxy', () => {
  assert.equal(typeof PlatformAdapter.webPlayableStream, 'function');
  const oldWindow = global.window;
  global.window = { location: { hostname: '127.0.0.1', origin: 'http://127.0.0.1:8095' } };
  try {
    const raw = 'https://al.flv.huya.com/src/a.flv?wsTime=123';
    const stream = webPlayableStream('huya', { prefer: 'hls', urls: { flv: raw, hls: '' } });
    const proxied = new URL(stream.urls.flv);
    assert.equal(proxied.origin, 'http://127.0.0.1:8095');
    assert.equal(proxied.pathname, '/stream');
    assert.equal(proxied.searchParams.get('url'), raw);
    assert.equal(proxied.searchParams.get('referer'), 'https://www.huya.com/');
    assert.equal(proxied.searchParams.get('ua'), HUYA_PLAY_USER_AGENT);
    assert.equal(stream.prefer, 'hls');
    assert.equal(stream.webProxied, true);
    assert.equal(stream.urls.flvCandidates.length, 0);
    const withCandidates = webPlayableStream('huya', {
      roomId: '518518',
      urls: { flv: raw, hls: '', flvCandidates: [raw, raw + '&ratio=4000'], hlsCandidates: [] }
    });
    assert.equal(withCandidates.urls.flvCandidates.length, 2);
    assert.match(withCandidates.urls.flvCandidates[0], /\/stream\?url=/);
    const candidate = new URL(withCandidates.urls.flvCandidates[0]);
    assert.equal(candidate.searchParams.get('referer'), 'https://www.huya.com/518518');
    assert.equal(candidate.searchParams.get('ua'), HUYA_PLAY_USER_AGENT);
    const filtered = webPlayableStream('huya', {
      urls: {
        flv: 'https://www.huya.com/518518',
        hls: 'https://www.huya.com/',
        flvCandidates: ['https://www.huya.com/518518', raw],
        hlsCandidates: ['https://www.huya.com/']
      }
    });
    assert.equal(filtered.urls.flv, '');
    assert.equal(filtered.urls.hls, '');
    assert.equal(filtered.urls.flvCandidates.length, 1);
    assert.equal(new URL(filtered.urls.flvCandidates[0]).searchParams.get('url'), raw);
    assert.equal(filtered.urls.hlsCandidates.length, 0);
    assert.equal(PlatformAdapter.playbackUserAgent('huya'), HUYA_PLAY_USER_AGENT);
    assert.equal(PlatformAdapter.playbackUserAgent('bilibili'), '');
    assert.equal(PlatformAdapter.playbackReferer('huya', '518518'), 'https://www.huya.com/518518');
    assert.equal(PlatformAdapter.playbackReferer('huya'), 'https://www.huya.com/');
    assert.equal(PlatformAdapter.playbackReferer('bilibili', '1'), 'https://live.bilibili.com/');
  } finally {
    global.window = oldWindow;
  }
});

function pageStreamHtml(overrides) {
  overrides = overrides || {};
  const wsTime = overrides.wsTime || REAL_FUTURE_WS_TIME;
  const ctype = overrides.ctype || 'huya_live';
  const platform = overrides.platform || '100';
  const streamPayload = {
    data: [{
      gameLiveInfo: {
        uid: overrides.presenterUid || PRESENTER_UID,
        nick: overrides.nick || '页面主播',
        roomName: overrides.title || '页面标题',
        profileRoom: '518518'
      },
      gameStreamInfoList: overrides.streams || [streamInfo({
        sFlvAntiCode: antiCode(wsTime, ctype, platform),
        sHlsUrl: 'https://tx.hls.huya.com/src',
        sHlsUrlSuffix: 'm3u8',
        sHlsAntiCode: antiCode(wsTime, ctype, platform)
      })]
    }],
    vMultiStreamInfo: overrides.qualities || [
      { sDisplayName: '原画', iBitRate: 0 },
      { sDisplayName: '蓝光4M', iBitRate: 4000 }
    ]
  };
  const encoded = Buffer.from(JSON.stringify(streamPayload), 'utf8').toString('base64');
  return '<script>var hyPlayerConfig = ' + JSON.stringify({ stream: encoded }) +
    ';</script><script>var TT_ROOM_DATA = {"state":"ON","profileRoom":"518518"};</script>';
}

test('HuyaAdapter retries a transient room page 502', async () => {
  const oldFetch = global.fetch;
  huyaResetViewerIdentity();
  const html = pageStreamHtml();
  let calls = 0;
  global.fetch = function (url) {
    if (isWupUrl(url)) return Promise.resolve(fakeResponse(200, fakeWupResponse()));
    if (String(url).indexOf('anonymousLogin') >= 0) {
      return Promise.resolve(fakeResponse(200, JSON.stringify({ data: { uid: String(UID) } })));
    }
    calls++;
    if (calls === 1) return Promise.resolve(fakeResponse(502, '{"error":"read ECONNRESET"}'));
    return Promise.resolve(fakeResponse(200, html));
  };
  try {
    const result = await PlatformAdapter.get('huya').resolveStream('518518');
    assert.equal(calls, 2);
    assert.equal(result.isLive, true);
    assert.equal(result.title, '页面标题');
  } finally {
    global.fetch = oldFetch;
  }
});

function fakeResponse(status, body) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body == null ? '' : String(body), 'utf8');
  return {
    ok: status >= 200 && status < 300,
    status: status,
    text: function () { return Promise.resolve(bytes.toString('utf8')); },
    arrayBuffer: function () { return Promise.resolve(Uint8Array.from(bytes).buffer); }
  };
}

test('HuyaAdapter resolves the official room page first', async () => {
  const oldFetch = global.fetch;
  huyaResetViewerIdentity();
  const html = pageStreamHtml();
  let anonymousCalls = 0;
  const requested = [];
  global.fetch = function (url, options) {
    if (isWupUrl(url)) return Promise.resolve(fakeResponse(200, fakeWupResponse()));
    if (String(url).indexOf('anonymousLogin') >= 0) {
      anonymousCalls++;
      assert.equal(options.method, 'POST');
      assert.match(String(options.body), /"appId":5002/);
      return Promise.resolve(fakeResponse(200, JSON.stringify({ data: { uid: String(UID) } })));
    }
    requested.push(String(url));
    return Promise.resolve(fakeResponse(200, html));
  };
  try {
    const result = await PlatformAdapter.get('huya').resolveStream('518518');
    assert.equal(result.title, '页面标题');
    assert.equal(result.anchor, '页面主播');
    assert.equal(result.isLive, true);
    assert.equal(result.prefer, 'flv');
    assert.equal(result.qualities.length, 2);
    assert.match(result.urls.flv, /al\.flv\.huya\.com/);
    assert.equal(requested.length, 1);
    assert.match(requested[0], /www\.huya\.com\/518518$/);
    assert.doesNotMatch(requested[0], /profileRoom/);
    const flv = new URL(result.urls.flv);
    assert.equal(flv.searchParams.get('ver'), '1');
    assert.equal(flv.searchParams.get('ctype'), 'huya_pc_exe');
    assert.equal(flv.searchParams.get('t'), '100');
    assert.equal(flv.searchParams.get('u'), huyaRotateViewerUid(PRESENTER_UID));
    const hls = new URL(result.urls.hls);
    assert.equal(hls.searchParams.get('ver'), '1');
    assert.equal(hls.searchParams.get('ctype'), 'huya_live');
    assert.equal(hls.searchParams.get('t'), '100');
    assert.equal(hls.searchParams.get('u'), huyaRotateViewerUid(UID));
    assert.equal(anonymousCalls, 1);
  } finally {
    global.fetch = oldFetch;
    huyaResetViewerIdentity();
  }
});

test('HuyaAdapter prefers HLS only when no FLV candidate exists', async () => {
  const oldFetch = global.fetch;
  huyaResetViewerIdentity();
  const html = pageStreamHtml({
    streams: [streamInfo({
      sFlvUrl: '',
      sFlvAntiCode: '',
      sHlsUrl: 'https://tx.hls.huya.com/src',
      sHlsUrlSuffix: 'm3u8',
      sHlsAntiCode: antiCode(REAL_FUTURE_WS_TIME, 'huya_live', '100')
    })]
  });
  global.fetch = function (url) {
    if (isWupUrl(url)) return Promise.resolve(fakeResponse(200, fakeWupResponse()));
    if (String(url).indexOf('anonymousLogin') >= 0) {
      return Promise.resolve(fakeResponse(200, JSON.stringify({ data: { uid: String(UID) } })));
    }
    return Promise.resolve(fakeResponse(200, html));
  };
  try {
    const result = await PlatformAdapter.get('huya').resolveStream('518518');
    assert.equal(result.urls.flv, '');
    assert.match(result.urls.hls, /tx\.hls\.huya\.com/);
    assert.equal(result.prefer, 'hls');
  } finally {
    global.fetch = oldFetch;
    huyaResetViewerIdentity();
  }
});

test('HuyaAdapter falls back to web signing when WUP is unavailable', async () => {
  const oldFetch = global.fetch;
  huyaResetViewerIdentity();
  const html = pageStreamHtml();
  global.fetch = function (url) {
    if (isWupUrl(url)) return Promise.resolve(fakeResponse(502, 'bad gateway'));
    if (String(url).indexOf('anonymousLogin') >= 0) {
      return Promise.resolve(fakeResponse(200, JSON.stringify({ data: { uid: String(UID) } })));
    }
    return Promise.resolve(fakeResponse(200, html));
  };
  try {
    const result = await PlatformAdapter.get('huya').resolveStream('518518');
    const flv = new URL(result.urls.flv);
    assert.equal(flv.searchParams.get('ctype'), 'huya_live');
    assert.equal(flv.searchParams.get('t'), '100');
    assert.equal(flv.searchParams.get('u'), huyaRotateViewerUid(UID));
    assert.equal(flv.searchParams.get('ver'), '1');
  } finally {
    global.fetch = oldFetch;
    huyaResetViewerIdentity();
  }
});

test('HuyaAdapter requests the room page with HYSDK UA and room referer', async () => {
  const oldFetch = global.fetch;
  const oldWindow = global.window;
  huyaResetViewerIdentity();
  global.window = { location: { hostname: '127.0.0.1', origin: 'http://127.0.0.1:8095' } };
  const html = pageStreamHtml();
  let pageRequest = '';
  global.fetch = function (url) {
    if (isWupUrl(url)) return Promise.resolve(fakeResponse(200, fakeWupResponse()));
    if (String(url).indexOf('anonymousLogin') >= 0) {
      return Promise.resolve(fakeResponse(200, JSON.stringify({ data: { uid: String(UID) } })));
    }
    pageRequest = String(url);
    return Promise.resolve(fakeResponse(200, html));
  };
  try {
    await PlatformAdapter.get('huya').resolveStream('518518');
    const proxiedRequest = new URL(pageRequest);
    assert.equal(proxiedRequest.pathname, '/proxy');
    assert.equal(proxiedRequest.searchParams.get('url'), 'https://www.huya.com/518518');
    assert.equal(proxiedRequest.searchParams.get('referer'), 'https://www.huya.com/518518');
    assert.equal(proxiedRequest.searchParams.get('ua'), HUYA_PLAY_USER_AGENT);
  } finally {
    global.fetch = oldFetch;
    global.window = oldWindow;
  }
});

test('HuyaAdapter falls back to profileRoom when the room page fails', async () => {
  const oldFetch = global.fetch;
  huyaResetViewerIdentity();
  const payload = {
    status: 200,
    data: {
      realLiveStatus: 'ON',
      liveData: { introduction: '真实接口', cateName: '游戏' },
      profileInfo: { nick: '主播' },
      stream: {
        baseSteamInfoList: [streamInfo({ sFlvAntiCode: antiCode(REAL_FUTURE_WS_TIME, 'tars_mp', '102') })]
      }
    }
  };
  let calls = 0;
  global.fetch = function (url) {
    if (isWupUrl(url)) return Promise.resolve(fakeResponse(200, wupResponse('', 0, -3)));
    if (String(url).indexOf('anonymousLogin') >= 0) {
      return Promise.resolve(fakeResponse(200, JSON.stringify({ data: { uid: String(UID) } })));
    }
    calls++;
    if (String(url).indexOf('profileRoom') >= 0) {
      return Promise.resolve(fakeResponse(200, JSON.stringify(payload)));
    }
    return Promise.resolve(fakeResponse(403, '<html>blocked</html>'));
  };
  try {
    const result = await PlatformAdapter.get('huya').resolveStream('518518');
    assert.equal(calls, 2);
    assert.equal(result.title, '真实接口');
    assert.match(result.urls.flv, /room-518518\.flv/);
    const flv = new URL(result.urls.flv);
    assert.equal(flv.searchParams.get('u'), huyaRotateViewerUid(UID));
    assert.equal(flv.searchParams.get('ctype'), 'tars_mp');
    assert.equal(flv.searchParams.get('t'), '102');
    assert.equal(flv.searchParams.get('ver'), '1');
    assert.equal(result.urls.flvCandidates.length, 2);
    assert.equal(new URL(result.urls.flvCandidates[1]).searchParams.get('ctype'), 'huya_webh5');
  } finally {
    global.fetch = oldFetch;
  }
});

test('HuyaAdapter fetches one native token per stream name from profileRoom', async () => {
  const oldFetch = global.fetch;
  huyaResetViewerIdentity();
  const payload = {
    status: 200,
    data: {
      realLiveStatus: 'ON',
      liveData: { introduction: '真实接口' },
      profileInfo: { uid: PRESENTER_UID, nick: '主播' },
      stream: {
        baseSteamInfoList: [
          streamInfo({ sCdnType: 'AL', sFlvAntiCode: antiCode(REAL_FUTURE_WS_TIME, 'tars_mp', '102') }),
          streamInfo({
            sCdnType: 'TX',
            sFlvUrl: 'https://tx.flv.huya.com/src',
            sFlvAntiCode: antiCode(REAL_FUTURE_WS_TIME, 'tars_mp', '102')
          })
        ]
      }
    }
  };
  let wupCalls = 0;
  global.fetch = function (url) {
    if (isWupUrl(url)) {
      wupCalls++;
      return Promise.resolve(fakeResponse(200, fakeWupResponse()));
    }
    if (String(url).indexOf('anonymousLogin') >= 0) {
      return Promise.resolve(fakeResponse(200, JSON.stringify({ data: { uid: String(UID) } })));
    }
    if (String(url).indexOf('profileRoom') >= 0) {
      return Promise.resolve(fakeResponse(200, JSON.stringify(payload)));
    }
    return Promise.resolve(fakeResponse(403, '<html>blocked</html>'));
  };
  try {
    const result = await PlatformAdapter.get('huya').resolveStream('518518');
    assert.equal(wupCalls, 1);
    const flv = new URL(result.urls.flv);
    assert.equal(flv.searchParams.get('ctype'), 'huya_pc_exe');
    assert.equal(flv.searchParams.get('t'), '100');
    assert.equal(flv.searchParams.get('u'), huyaRotateViewerUid(PRESENTER_UID));
    const nativeCandidates = result.urls.flvCandidates.filter(function (candidate) {
      return new URL(candidate).searchParams.get('ctype') === 'huya_pc_exe';
    });
    assert.equal(nativeCandidates.length, 2);
  } finally {
    global.fetch = oldFetch;
    huyaResetViewerIdentity();
  }
});

test('HuyaAdapter keeps useful errors when both sources fail', async () => {
  const oldFetch = global.fetch;
  huyaResetViewerIdentity();
  global.fetch = function (url) {
    if (String(url).indexOf('anonymousLogin') >= 0) {
      return Promise.resolve(fakeResponse(200, JSON.stringify({ data: { uid: String(UID) } })));
    }
    return Promise.resolve(fakeResponse(403, '<html>denied</html>'));
  };
  try {
    await assert.rejects(
      PlatformAdapter.get('huya').resolveStream('518518'),
      /虎牙取流失败：HTTP 403：denied/
    );
  } finally {
    global.fetch = oldFetch;
  }
});

test('HuyaAdapter falls back to a stable viewer UID when anonymousLogin fails', async () => {
  const oldFetch = global.fetch;
  huyaResetViewerIdentity();
  const payload = {
    status: 200,
    data: {
      realLiveStatus: 'ON',
      stream: {
        baseSteamInfoList: [streamInfo({ sFlvAntiCode: antiCode(REAL_FUTURE_WS_TIME, 'tars_mp', '102') })]
      }
    }
  };
  global.fetch = function (url) {
    if (isWupUrl(url)) return Promise.resolve(fakeResponse(502, ''));
    if (String(url).indexOf('anonymousLogin') >= 0) {
      return Promise.resolve(fakeResponse(503, '{}'));
    }
    return Promise.resolve(fakeResponse(200, JSON.stringify(payload)));
  };
  try {
    const result = await PlatformAdapter.get('huya').resolveStream('518518');
    const flv = new URL(result.urls.flv);
    assert.match(flv.searchParams.get('u'), /^\d+$/);
    assert.notEqual(flv.searchParams.get('u'), '0');
    assert.equal(flv.searchParams.get('t'), '102');
    assert.equal(flv.searchParams.get('ctype'), 'tars_mp');
    assert.equal(flv.searchParams.get('ver'), '1');
    assert.match(flv.searchParams.get('wsSecret'), /^[0-9a-f]{32}$/);
  } finally {
    global.fetch = oldFetch;
    huyaResetViewerIdentity();
  }
});

test('HuyaAdapter caches the anonymous viewer UID across resolutions', async () => {
  const oldFetch = global.fetch;
  huyaResetViewerIdentity();
  const payload = {
    status: 200,
    data: {
      realLiveStatus: 'ON',
      stream: {
        baseSteamInfoList: [streamInfo({ sFlvAntiCode: antiCode(REAL_FUTURE_WS_TIME, 'tars_mp', '102') })]
      }
    }
  };
  let anonymousCalls = 0;
  global.fetch = function (url) {
    if (isWupUrl(url)) return Promise.resolve(fakeResponse(502, ''));
    if (String(url).indexOf('anonymousLogin') >= 0) {
      anonymousCalls++;
      return Promise.resolve(fakeResponse(200, JSON.stringify({ data: { uid: String(UID) } })));
    }
    return Promise.resolve(fakeResponse(200, JSON.stringify(payload)));
  };
  try {
    await PlatformAdapter.get('huya').resolveStream('518518');
    await PlatformAdapter.get('huya').resolveStream('518518');
    assert.equal(anonymousCalls, 1);
  } finally {
    global.fetch = oldFetch;
    huyaResetViewerIdentity();
  }
});
