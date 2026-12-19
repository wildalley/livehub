'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  PlatformAdapter,
  biliExtractPlayInfo,
  douyuBuildPlayForm,
  douyuComputeAuth,
  douyuEncryptionUsable,
  douyuExtractStream,
  extractDouyinStreams
} = require('../js/platforms');

test('biliExtractPlayInfo reads current playurl_info, qualities and every CDN host', () => {
  const payload = {
    code: 0,
    data: {
      live_status: 1,
      playurl_info: {
        playurl: {
          g_qn_desc: [
            { qn: 10000, desc: '原画' },
            { qn: 400, desc: '蓝光' }
          ],
          stream: [
            {
              protocol_name: 'http_stream',
              format: [{
                format_name: 'flv',
                codec: [{
                  codec_name: 'avc',
                  current_qn: 400,
                  accept_qn: [10000, 400],
                  base_url: '/live-bvc/a.flv?',
                  url_info: [
                    { host: 'https://a.bilivideo.com', extra: 'expires=1&sig=a' },
                    { host: 'https://b.bilivideo.com', extra: 'expires=1&sig=b' }
                  ]
                }]
              }]
            },
            {
              protocol_name: 'http_hls',
              format: [{
                format_name: 'ts',
                codec: [{
                  codec_name: 'avc',
                  current_qn: 400,
                  accept_qn: [10000, 400],
                  base_url: '/live-bvc/a.m3u8?',
                  url_info: [
                    { host: 'https://h1.bilivideo.com', extra: 'expires=1&sig=a' },
                    { host: 'https://h2.bilivideo.com', extra: 'expires=1&sig=b' }
                  ]
                }]
              }]
            }
          ]
        }
      }
    }
  };

  const info = biliExtractPlayInfo(payload, '123', '400');
  assert.equal(info.selectedQuality, '400');
  assert.deepEqual(info.qualities, [
    { label: '原画', value: '10000', bitrate: 10000 },
    { label: '蓝光', value: '400', bitrate: 400 }
  ]);
  assert.equal(info.urls.flvCandidates.length, 2);
  assert.equal(info.urls.hlsCandidates.length, 2);
  assert.equal(info.urls.flv, 'https://a.bilivideo.com/live-bvc/a.flv?expires=1&sig=a');
  assert.equal(info.urls.hls, 'https://h1.bilivideo.com/live-bvc/a.m3u8?expires=1&sig=a');
  assert.equal(info.isLive, true);
});

test('biliExtractPlayInfo keeps compatibility with legacy play_info responses', () => {
  const payload = {
    data: {
      room_info: { room_name: '旧接口', live_status: 1 },
      play_info: [{
        format: [{
          format_name: 'flv',
          codec: [{ codec_name: 'avc', current_qn: 10000, accept_qn: [10000], base_url: 'https://cdn.test/live.flv?x=1' }]
        }]
      }]
    }
  };
  const info = biliExtractPlayInfo(payload, '1');
  assert.equal(info.title, '旧接口');
  assert.equal(info.urls.flv, 'https://cdn.test/live.flv?x=1');
  assert.equal(info.qualities.length, 1);
});

test('biliExtractPlayInfo unions accept_qn across codecs and keeps only server-offered qualities', () => {
  const payload = {
    data: {
      live_status: 1,
      playurl_info: {
        playurl: {
          g_qn_desc: [
            { qn: 10000, desc: '原画' },
            { qn: 400, desc: '蓝光' }
          ],
          stream: [{
            format: [{
              format_name: 'flv',
              codec: [
                {
                  codec_name: 'avc',
                  current_qn: 10000,
                  accept_qn: [10000],
                  base_url: '/flv-a.flv',
                  url_info: [{ host: 'https://a.bilivideo.com', extra: '?sig=a' }]
                },
                {
                  codec_name: 'avc',
                  current_qn: 400,
                  accept_qn: [400, 25000],
                  base_url: '/flv-b.flv',
                  url_info: [{ host: 'https://b.bilivideo.com', extra: '?sig=b' }]
                }
              ]
            }]
          }]
        }
      }
    }
  };
  const info = biliExtractPlayInfo(payload, '1', '80');
  assert.deepEqual(info.qualities.map(function (q) { return q.value; }), ['10000', '400', '25000']);
  assert.equal(info.urls.flvCandidates.length, 2);
});

test('biliExtractPlayInfo falls back to HEVC when AVC is absent and keeps selectedQuality offered', () => {
  const payload = {
    data: {
      live_status: 1,
      playurl_info: {
        playurl: {
          g_qn_desc: [
            { qn: 10000, desc: '原画' },
            { qn: 400, desc: '蓝光' }
          ],
          stream: [{
            format: [{
              format_name: 'flv',
              codec: [{
                codec_name: 'hevc',
                current_qn: 400,
                accept_qn: [400],
                base_url: '/live-bvc/hevc.flv',
                url_info: [{ host: 'https://hevc.bilivideo.com' }]
              }]
            }]
          }]
        }
      }
    }
  };
  const info = biliExtractPlayInfo(payload, '1', '10000');
  assert.equal(info.urls.flv, 'https://hevc.bilivideo.com/live-bvc/hevc.flv');
  assert.equal(info.selectedQuality, '400');
  assert.ok(info.qualities.some(function (q) { return q.value === info.selectedQuality; }));
});

test('BilibiliAdapter forwards quality=0 as qn=0', async () => {
  const oldFetch = global.fetch;
  const oldStorage = global.localStorage;
  let requestedUrl = '';
  global.localStorage = { getItem: function () { return null; } };
  global.fetch = function (url) {
    requestedUrl = String(url);
    return Promise.resolve({
      ok: true,
      json: function () {
        return Promise.resolve({
          code: 0,
          data: {
            live_status: 1,
            playurl_info: {
              playurl: {
                g_qn_desc: [{ qn: 10000, desc: '原画' }],
                stream: [{
                  format: [{
                    format_name: 'flv',
                    codec: [{
                      codec_name: 'avc',
                      current_qn: 10000,
                      accept_qn: [10000],
                      base_url: 'https://a.bilivideo.com/live-bvc/a.flv',
                      url_info: [{}]
                    }]
                  }]
                }]
              }
            }
          }
        });
      }
    });
  };
  try {
    const info = await PlatformAdapter.get('bilibili').resolveStream('1', { quality: 0 });
    const requested = new URL(requestedUrl);
    const upstream = requested.pathname === '/proxy'
      ? new URL(requested.searchParams.get('url'))
      : requested;
    assert.equal(upstream.searchParams.get('qn'), '0');
    assert.equal(info.selectedQuality, '10000');
  } finally {
    global.fetch = oldFetch;
    global.localStorage = oldStorage;
  }
});

test('BilibiliAdapter defaults to 原画 and forwards SESSDATA through the local proxy', async () => {
  const oldFetch = global.fetch;
  const oldStorage = global.localStorage;
  const payload = {
    code: 0,
    data: {
      live_status: 1,
      room_info: { room_name: 'B站测试' },
      playurl_info: {
        playurl: {
          g_qn_desc: [{ qn: 10000, desc: '原画' }],
          stream: [{
            format: [{
              format_name: 'flv',
              codec: [{
                codec_name: 'avc',
                current_qn: 10000,
                accept_qn: [10000],
                base_url: '/live-bvc/a.flv',
                url_info: [{ host: 'https://a.bilivideo.com' }]
              }]
            }]
          }]
        }
      }
    }
  };
  let requestedUrl = '';
  let requestedOpts = null;
  global.localStorage = {
    getItem: function (key) {
      if (key === 'livehub_proxy') return 'http://127.0.0.1:8095';
      if (key === 'livehub_bili_cookie') return 'cookie123';
      return null;
    }
  };
  global.fetch = function (url, opts) {
    requestedUrl = String(url);
    requestedOpts = opts || {};
    return Promise.resolve({ ok: true, json: function () { return Promise.resolve(payload); } });
  };
  try {
    const info = await PlatformAdapter.get('bilibili').resolveStream('1');
    const upstream = new URL(new URL(requestedUrl).searchParams.get('url'));
    assert.equal(upstream.searchParams.get('qn'), '10000');
    assert.equal(upstream.searchParams.get('room_id'), '1');
    assert.equal(requestedOpts.headers['X-LiveHub-Cookie'], 'SESSDATA=cookie123');
    assert.equal(info.selectedQuality, '10000');
  } finally {
    global.fetch = oldFetch;
    global.localStorage = oldStorage;
  }
});

test('BilibiliAdapter keeps direct requests CORS-simple when no local proxy is configured', async () => {
  const oldFetch = global.fetch;
  const oldStorage = global.localStorage;
  let requestedUrl = '';
  let requestedOpts = null;
  global.localStorage = { getItem: function () { return null; } };
  global.fetch = function (url, opts) {
    requestedUrl = String(url);
    requestedOpts = opts || {};
    return Promise.resolve({
      ok: true,
      json: function () {
        return Promise.resolve({
          code: 0,
          data: {
            live_status: 1,
            playurl_info: {
              playurl: {
                g_qn_desc: [{ qn: 10000, desc: '原画' }],
                stream: [{
                  format: [{
                    format_name: 'flv',
                    codec: [{
                      codec_name: 'avc',
                      current_qn: 10000,
                      accept_qn: [10000],
                      base_url: 'https://a.bilivideo.com/live-bvc/a.flv',
                      url_info: [{}]
                    }]
                  }]
                }]
              }
            }
          }
        });
      }
    });
  };
  try {
    await PlatformAdapter.get('bilibili').resolveStream('1');
    assert.match(requestedUrl, /^https:\/\/api\.live\.bilibili\.com\//);
    assert.equal(requestedOpts.headers['X-LiveHub-Cookie'], undefined);
  } finally {
    global.fetch = oldFetch;
    global.localStorage = oldStorage;
  }
});

test('douyuExtractStream exposes multirates, FLV CDN lines and HLS', () => {
  const payload = {
    error: 0,
    data: {
      stream: {
        streamStatus: 1,
        multirates: [
          { name: '原画', rate: 0 },
          { name: '高清', rate: 2 }
        ],
        flv_mul: [
          'https://hw1a.douyucdn.cn/live/a.flv?token=1',
          'https://hw2a.douyucdn.cn/live/a.flv?token=2'
        ],
        hlsUrl: 'https://hw1a.douyucdn.cn/live/a.m3u8?token=1'
      }
    }
  };
  const info = douyuExtractStream(payload, '24422', { roomName: '斗鱼房间', nickname: '主播' }, '0');
  assert.equal(info.selectedQuality, '0');
  assert.deepEqual(info.qualities.map(function (q) { return q.value; }), ['0', '2']);
  assert.equal(info.urls.flvCandidates.length, 2);
  assert.match(info.urls.hls, /a\.m3u8/);
  assert.equal(info.isLive, true);
});

test('douyu signing matches known web getH5PlayV1 vectors', () => {
  const descriptor = {
    key: 'GlkoMXGjtEkDnNfribxUdl7dXT',
    rand_str: 'PyLsxPFkThf4VucS',
    enc_time: 1,
    is_special: 0,
    enc_data: 'mEHgaKwVJ7faC9qEwjky40UVsWmflzdE1F8ResqE+DusTpkr0cStY4qWB8dWKnHfDNxSIvP/ZZ63fFKcZjR4I0b3jRta==',
    expire_at: 1790502900
  };
  assert.equal(
    douyuComputeAuth('5526219', 1790502300, descriptor.key, descriptor.rand_str, 1, 0),
    'bde1d390853c0c55574b093a48dbef60'
  );
  assert.equal(
    douyuBuildPlayForm('5526219', 1790502300, descriptor, 'a4c123b1612dd272d1371c17149d4395', -1, ''),
    'enc_data=mEHgaKwVJ7faC9qEwjky40UVsWmflzdE1F8ResqE%2BDusTpkr0cStY4qWB8dWKnHfDNxSIvP%2FZZ63fFKcZjR4I0b3jRta%3D%3D' +
      '&tt=1790502300&did=a4c123b1612dd272d1371c17149d4395&auth=bde1d390853c0c55574b093a48dbef60' +
      '&cdn&rate=-1&hevc=0&fa=0&ive=0&ver=Douyu_new&iar=0'
  );
  assert.equal(
    douyuBuildPlayForm('5526219', 1790502300, Object.assign({}, descriptor, { enc_time: 16 }), 'a4c123b1612dd272d1371c17149d4395', 4, 'hs-h5'),
    'enc_data=mEHgaKwVJ7faC9qEwjky40UVsWmflzdE1F8ResqE%2BDusTpkr0cStY4qWB8dWKnHfDNxSIvP%2FZZ63fFKcZjR4I0b3jRta%3D%3D' +
      '&tt=1790502300&did=a4c123b1612dd272d1371c17149d4395&auth=c1f75fcbf4a61e4c181a8ab06e1f00ac' +
      '&cdn=hs-h5&rate=4&hevc=0&fa=0&ive=0&ver=Douyu_new&iar=0'
  );
  assert.equal(douyuEncryptionUsable(descriptor, 1790502300), true);
  assert.equal(douyuEncryptionUsable(descriptor, 1790502900), false);
  assert.equal(douyuEncryptionUsable(Object.assign({}, descriptor, { enc_time: 0 }), 1790502300), false);
});

test('douyuExtractStream builds the signed rtmp_url/rtmp_live FLV candidate', () => {
  const payload = {
    error: 0,
    data: {
      streamStatus: 1,
      rate: 4,
      rtmp_url: 'https://hw1a.douyucdn2.cn/live',
      rtmp_live: 'room_stream_4000.flv?wsAuth=abc&token=xyz',
      multirates: [
        { name: '原画2K60', rate: 0, bit: 20150 },
        { name: '蓝光4M', rate: 4, bit: 4000 }
      ]
    }
  };
  const info = douyuExtractStream(payload, '24422', { roomName: '斗鱼房间', showStatus: 1 }, '4');
  assert.equal(info.selectedQuality, '4');
  assert.equal(info.urls.flv, 'https://hw1a.douyucdn2.cn/live/room_stream_4000.flv?wsAuth=abc&token=xyz');
  assert.deepEqual(info.qualities.map(function (q) { return q.label; }), ['原画2K60', '蓝光4M']);
});

test('douyuExtractStream provides a fallback quality when multirates is absent', () => {
  const withRate = {
    error: 0,
    data: {
      stream: {
        streamStatus: 1,
        rate: 4,
        flvUrl: 'https://hw1a.douyucdn.cn/live/a.flv'
      }
    }
  };
  const info = douyuExtractStream(withRate, '1', {}, '4');
  assert.equal(info.selectedQuality, '4');
  assert.deepEqual(info.qualities.map(function (q) { return q.value; }), ['4']);

  const withoutRate = {
    error: 0,
    data: {
      stream: {
        streamStatus: 1,
        flvUrl: 'https://hw1a.douyucdn.cn/live/a.flv'
      }
    }
  };
  const fallback = douyuExtractStream(withoutRate, '1');
  assert.equal(fallback.selectedQuality, '0');
  assert.deepEqual(fallback.qualities.map(function (q) { return q.value; }), ['0']);
});

test('extractDouyinStreams lists qualities, orders the selected one first and keeps all lines', () => {
  const payload = {
    status_code: 0,
    data: {
      data: [{
        title: '抖音房间',
        status: 2,
        owner: { nickname: '抖音主播' },
        stream: {
          flv_pull_url: {
            FULL_HD1: 'https://a.douyin.test/full.flv',
            HD1: 'https://a.douyin.test/hd.flv',
            SD1: 'https://a.douyin.test/sd.flv'
          },
          hls_pull_url_map: {
            FULL_HD1: 'https://b.douyin.test/full.m3u8',
            HD1: 'https://b.douyin.test/hd.m3u8'
          }
        }
      }]
    }
  };
  const info = extractDouyinStreams(payload, '999', 'HD1');
  assert.equal(info.selectedQuality, 'HD1');
  assert.deepEqual(info.qualities.map(function (q) { return q.value; }), ['FULL_HD1', 'HD1', 'SD1']);
  assert.equal(info.urls.flv, 'https://a.douyin.test/hd.flv');
  assert.equal(info.urls.flvCandidates.length, 3);
  assert.equal(info.urls.hlsCandidates.length, 2);
  assert.equal(info.isLive, true);
});

test('extractDouyinStreams reads stream_url and SDK main/backup URLs with lowercase qualities', () => {
  const payload = {
    status_code: 0,
    data: {
      data: [{
        title: '新版抖音',
        status: 2,
        owner: { nickname: '主播' },
        stream_url: {
          default_resolution: 'origin',
          flv_pull_url: { FULL_HD1: 'https://legacy.example/lower.flv' },
          live_core_sdk_data: {
            pull_data: {
              options: {
                qualities: [
                  { sdk_key: 'ld', level: 1, name: '标清' },
                  { sdk_key: 'uhd', level: 4, name: '超高清' },
                  { sdk_key: 'origin', level: 5, name: '原画' }
                ]
              },
              stream_data: JSON.stringify({
                data: {
                  ld: { main: { flv: 'https://fresh.example/ld.flv', hls: 'https://fresh.example/ld.m3u8' } },
                  uhd: { main: { flv: 'https://fresh.example/uhd.flv' } },
                  origin: {
                    main: {
                      flv: 'https://fresh.example/origin.flv',
                      hls: 'https://fresh.example/origin.m3u8'
                    },
                    backup: { flv: 'https://backup.example/origin.flv' }
                  },
                  ao: { main: { flv: 'https://fresh.example/audio.flv' } }
                }
              })
            }
          }
        }
      }]
    }
  };

  const info = extractDouyinStreams(payload, '123', 'uhd');
  assert.deepEqual(info.qualities.map(function (q) { return q.value + ':' + q.label; }), [
    'origin:原画', 'uhd:超高清', 'ld:标清'
  ]);
  assert.equal(info.selectedQuality, 'uhd');
  assert.equal(info.urls.flv, 'https://fresh.example/uhd.flv');
  assert.deepEqual(info.urls.flvCandidates, [
    'https://fresh.example/uhd.flv',
    'https://fresh.example/origin.flv',
    'https://backup.example/origin.flv',
    'https://fresh.example/ld.flv'
  ]);
  assert.ok(info.urls.flvCandidates.indexOf('https://backup.example/origin.flv') >= 0);
  assert.ok(info.urls.flvCandidates.indexOf('https://fresh.example/origin.flv') >= 0);
  assert.ok(info.urls.flvCandidates.indexOf('https://fresh.example/audio.flv') < 0);
  assert.equal(info.urls.hls, 'https://fresh.example/origin.m3u8');
  assert.ok(info.urls.hlsCandidates.indexOf('https://fresh.example/origin.m3u8') >= 0);
});

test('extractDouyinStreams treats hls_pull_url string as one candidate instead of character keys', () => {
  const payload = {
    status_code: 0,
    data: {
      data: [{
        title: '旧版抖音',
        status: 2,
        stream: {
          flv_pull_url: { FULL_HD1: 'https://a.douyin.test/full.flv' },
          hls_pull_url: 'https://a.douyin.test/source.m3u8'
        }
      }]
    }
  };

  const info = extractDouyinStreams(payload, '456');
  assert.deepEqual(info.qualities.map(function (q) { return q.value; }), ['FULL_HD1']);
  assert.deepEqual(info.urls.hlsCandidates, ['https://a.douyin.test/source.m3u8']);
});

test('extractDouyinStreams marks status 0 and 4 as offline', () => {
  [0, 4].forEach(function (status) {
    const payload = {
      status_code: 0,
      data: {
        data: [{
          title: '未开播',
          status: status,
          stream: { flv_pull_url: { HD1: 'https://a.douyin.test/hd.flv' } }
        }]
      }
    };
    const info = extractDouyinStreams(payload, '1');
    assert.equal(info.isLive, false);
    assert.equal(info.liveStatus, status);
  });
});

test('extractDouyinStreams matches default_resolution case-insensitively', () => {
  const payload = {
    status_code: 0,
    data: {
      data: [{
        status: 2,
        stream: {
          default_resolution: 'HD1',
          flv_pull_url: {
            hd1: 'https://a.douyin.test/lower-hd.flv',
            sd1: 'https://a.douyin.test/lower-sd.flv'
          }
        }
      }]
    }
  };
  const info = extractDouyinStreams(payload, '1');
  assert.equal(info.selectedQuality, 'hd1');
  assert.deepEqual(info.qualities.map(function (q) { return q.value; }), ['hd1', 'sd1']);
});

test('DouyinAdapter preserves business errors without a CORS proxy hint', async () => {
  const oldFetch = global.fetch;
  global.fetch = function () {
    return Promise.resolve({
      ok: true,
      json: function () {
        return Promise.resolve({ status_code: 10001, status_msg: '房间不存在' });
      }
    });
  };
  try {
    await assert.rejects(
      PlatformAdapter.get('douyin').resolveStream('1'),
      function (error) {
        assert.match(error.message, /房间不存在/);
        assert.doesNotMatch(error.message, /本地代理/);
        return true;
      }
    );
  } finally {
    global.fetch = oldFetch;
  }
});

test('Bilibili reports the actual QN when the server overrides an offered quality', () => {
  const codec = { codec_name: 'avc', current_qn: 400, accept_qn: [10000, 400, 250], base_url: 'https://cdn.test/live.flv' };
  const info = biliExtractPlayInfo({ play_info: [{ format: [{ format_name: 'flv', codec: [codec] }] }] }, '1', '10000');
  assert.equal(info.selectedQuality, '400');
});

test('Douyin retries empty web room responses once and reports a readable error', async () => {
  const original = global.fetch;
  const calls = [];
  global.fetch = async url => {
    calls.push(decodeURIComponent(url));
    return { ok: true, json: async () => JSON.parse('') };
  };
  try {
    const adapter = PlatformAdapter.get('douyin');
    await assert.rejects(adapter.resolveStream('33077025320'), /未收到有效直播信息/);
    assert.equal(calls.length, 2);
    assert.match(calls[0], /web_rid=33077025320/);
    assert.match(calls[1], /room_id=33077025320/);
    await assert.rejects(adapter.resolveStream('7312345678901234567'), /未收到有效直播信息/);
    assert.equal(calls.length, 3);
    assert.match(calls[2], /room_id=7312345678901234567/);
  } finally {
    global.fetch = original;
  }
});

test('Android resolves a public Douyin web room via the local service', async () => {
  const original = global.fetch;
  const prev = global.window;
  global.window = { LiveHubFullscreen: {}, location: { hostname: '127.0.0.1', origin: 'http://127.0.0.1:8095' } };
  global.fetch = async url => {
    assert.equal(url, 'http://127.0.0.1:8095/douyin-room/31862549675');
    return { ok: true, json: async () => ({ room: {
      id_str: '7720536704771328818', status: 2, owner: { nickname: '主播' }, stream_url: { flv_pull_url: { HD1: 'https://a.test/play.flv' } }
    } }) };
  };
  try {
    const parsed = PlatformAdapter.parseRoomInput('huya', 'https://live.douyin.com/31862549675?anchor_id=3294573111811501&is_vs=0');
    const info = await PlatformAdapter.get(parsed.platform).resolveStream(parsed.roomId);
    assert.equal(info.danmuRoomId, '7720536704771328818');
    assert.equal(info.anchor, '主播');
    assert.equal(info.urls.flv, 'https://a.test/play.flv');
  } finally {
    global.fetch = original;
    if (prev === undefined) delete global.window;
    else global.window = prev;
  }
});

test('Bilibili favorites fall back to basic room info for guest responses without status', async t => {
  const urls = [];
  const controller = new AbortController();
  t.mock.method(global, 'fetch', async (url, options) => {
    urls.push(url);
    assert.equal(options.signal, controller.signal);
    const payload = urls.length === 1 ? { code: -352 } : {
      code: 0, data: { live_status: '1', title: '今晚直播', online: 2300, user_cover: '//example.com/a.jpg' }
    };
    return { ok: true, json: async () => payload };
  });
  const meta = await PlatformAdapter.get('bilibili').fetchRoomMeta('42', controller.signal);
  assert.equal(urls.length, 2);
  assert.match(urls[1], /Room\/get_info\?room_id=42/);
  assert.equal(meta.isLive, true);
  assert.equal(meta.online, 2300);
  assert.equal(meta.cover, 'https://example.com/a.jpg');
});

test('favorite metadata keeps explicit offline flags and distinguishes unavailable status', async t => {
  let payload;
  t.mock.method(global, 'fetch', async () => ({
    ok: true, json: async () => payload, text: async () => JSON.stringify(payload)
  }));
  for (const [name, response, expected] of [
    ['bilibili', { data: { room_info: { live_status: 2 } } }, false],
    ['bilibili', { code: -352 }, null],
    ['douyu', { room: { room_id: 42, show_status: '0' } }, false],
    ['douyu', { room: { room_id: 42, isLive: 1 } }, true],
    ['douyu', { room: { room_id: 42, isLive: false } }, false],
    ['douyu', { room: { room_id: 42, show_status: '' } }, null],
    ['huya', { data: { realLiveStatus: 0, liveStatus: 'ON' } }, false],
    ['huya', { data: { liveData: { liveStatus: false } } }, false],
    ['huya', { data: { liveStatus: 'UNKNOWN' } }, null],
    ['douyin', { status_code: 0, data: { room: { status: 4 } } }, false],
    ['douyin', { status_code: 0, data: { room: {} } }, null]
  ]) {
    payload = response;
    const meta = await PlatformAdapter.get(name).fetchRoomMeta('42');
    assert.equal(meta.isLive, expected, name);
  }
});

test('aborting a favorite lookup stops retries and fallback requests on all platforms', async t => {
  const controller = new AbortController();
  controller.abort();
  const fetch = t.mock.method(global, 'fetch', async (_url, options) => {
    assert.equal(options.signal, controller.signal);
    options.signal.throwIfAborted();
  });
  for (const name of ['bilibili', 'douyu', 'huya', 'douyin']) {
    await assert.rejects(PlatformAdapter.get(name).fetchRoomMeta('42', controller.signal), /abort/i);
  }
  assert.equal(fetch.mock.callCount(), 4);
});
