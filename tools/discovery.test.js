'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  PlatformAdapter,
  detectPlatformFromInput,
  parseRoomInput,
  normalizeRoomId,
  biliParseRoomList,
  _resetBiliCaches,
  douyuParseRoomList,
  huyaParseRoomList,
  huyaParseSearch,
  douyinParseSearch
} = require('../js/platforms');

test('detectPlatformFromInput recognizes platform hosts and ignores plain text', () => {
  assert.equal(detectPlatformFromInput('https://live.bilibili.com/123'), 'bilibili');
  assert.equal(detectPlatformFromInput('b23.tv/abc'), 'bilibili');
  assert.equal(detectPlatformFromInput('https://www.douyu.com/123'), 'douyu');
  assert.equal(detectPlatformFromInput('https://www.huya.com/518518'), 'huya');
  assert.equal(detectPlatformFromInput('https://live.douyin.com/123'), 'douyin');
  assert.equal(detectPlatformFromInput('英雄联盟'), '');
  assert.equal(detectPlatformFromInput(''), '');
});

test('parseRoomInput extracts room ids from every platform link form', () => {
  assert.deepEqual(
    parseRoomInput('douyu', 'https://live.bilibili.com/123?broadcast_type=0'),
    { kind: 'room', platform: 'bilibili', roomId: '123', detectedPlatform: 'bilibili', fromLink: true }
  );
  assert.equal(
    parseRoomInput('bilibili', 'https://www.bilibili.com/blackboard/play-info/456').roomId,
    '456'
  );
  assert.equal(parseRoomInput('bilibili', 'www.douyu.com/999?dyshid=abc').roomId, '999');
  assert.equal(parseRoomInput('bilibili', 'https://www.huya.com/518518/?x=1').roomId, '518518');
  assert.equal(
    parseRoomInput('bilibili', 'https://live.douyin.com/7312345678901234567').roomId,
    '7312345678901234567'
  );
  assert.equal(
    parseRoomInput('bilibili', 'https://www.douyin.com/root/live/789').roomId,
    '789'
  );
  assert.equal(
    parseRoomInput('bilibili', 'https://webcast.amemv.com/webcast/amemv/room/feed?room_id=123456').roomId,
    '123456'
  );
});

test('parseRoomInput distinguishes numeric rooms, searches and unsupported links', () => {
  assert.deepEqual(parseRoomInput('huya', '12345'), {
    kind: 'room',
    platform: 'huya',
    roomId: '12345'
  });
  assert.deepEqual(parseRoomInput('bilibili', '英雄联盟'), {
    kind: 'search',
    platform: 'bilibili',
    query: '英雄联盟'
  });
  assert.deepEqual(parseRoomInput('bilibili', ''), {
    kind: 'empty',
    platform: 'bilibili'
  });
  const unknown = parseRoomInput('bilibili', 'https://example.com/abc');
  assert.equal(unknown.kind, 'link');
  const shortLink = parseRoomInput('bilibili', 'https://b23.tv/abcdef');
  assert.equal(shortLink.kind, 'link');
  assert.equal(shortLink.platform, 'bilibili');
});

test('normalizeRoomId keeps numeric ids and does not turn search text into digits', () => {
  assert.equal(normalizeRoomId('bilibili', '00123'), '00123');
  assert.equal(normalizeRoomId('bilibili', '英雄联盟 2024'), '');
  assert.equal(normalizeRoomId('huya', 'https://www.huya.com/518518'), '518518');
  assert.equal(normalizeRoomId('douyu', 'https://www.douyu.com/288016?foo=1'), '288016');
});

test('biliParseRoomList supports hot list and search payloads with HTML titles', () => {
  const list = biliParseRoomList({
    data: {
      list: [{
        roomid: 1,
        title: '热门房间',
        uname: '主播A',
        cover: '//i0.hdslb.com/a.jpg',
        parent_name: '网游',
        area_name: '英雄联盟',
        online: 12345
      }]
    }
  });
  assert.equal(list.length, 1);
  assert.equal(list[0].roomId, '1');
  assert.equal(list[0].cover, 'https://i0.hdslb.com/a.jpg');
  assert.equal(list[0].area, '网游 · 英雄联盟');
  assert.equal(list[0].online, 12345);

  const search = biliParseRoomList({
    data: {
      result: [{
        roomid: '2',
        title: '<em class="keyword">原神</em> &amp; 直播',
        uname: '主播B',
        cover: 'https://i0.hdslb.com/b.jpg',
        is_live: 1
      }]
    }
  });
  assert.equal(search.length, 1);
  assert.equal(search[0].title, '原神 & 直播');
  assert.equal(search[0].anchor, '主播B');
  assert.equal(search[0].live, true);
});

test('biliParseRoomList supports recommend_room_list and direct area payloads', () => {
  const recommended = biliParseRoomList({
    code: 0,
    data: {
      recommend_room_list: [{
        roomid: 11,
        title: '推荐房间',
        uname: '主播R',
        cover: '//i0.hdslb.com/r.jpg',
        parent_name: '单机',
        area_name: '主机游戏',
        online: '1.2万'
      }]
    }
  });
  assert.equal(recommended.length, 1);
  assert.equal(recommended[0].roomId, '11');
  assert.equal(recommended[0].area, '单机 · 主机游戏');
  assert.equal(recommended[0].online, '1.2万');

  const area = biliParseRoomList({
    code: 0,
    data: [{ roomid: '22', title: '分区房间', uname: '主播A', area_name: '英雄联盟', online: 300 }]
  });
  assert.equal(area.length, 1);
  assert.equal(area[0].roomId, '22');
  assert.equal(area[0].online, 300);
});

test('douyuParseRoomList supports weblist and searchShow payloads and drops offline rooms', () => {
  const list = douyuParseRoomList({
    data: {
      rl: [{ rid: 288016, rn: '斗鱼房间', nn: '主播A', c2name: '英雄联盟', ol: 12345, rs16: '//rpic.douyucdn.cn/a.jpg', isLive: 1 }]
    }
  });
  assert.equal(list.length, 1);
  assert.equal(list[0].roomId, '288016');
  assert.equal(list[0].title, '斗鱼房间');
  assert.equal(list[0].anchor, '主播A');
  assert.equal(list[0].area, '英雄联盟');
  assert.equal(list[0].online, 12345);
  assert.equal(list[0].cover, 'https://rpic.douyucdn.cn/a.jpg');

  const search = douyuParseRoomList({
    data: {
      relateShow: [
        { rid: '9999', roomName: '搜索房间', nickName: '主播B', hot: '12.3万', isLive: 1 },
        { rid: '10000', roomName: '下播房间', nickName: '主播C', isLive: 0 }
      ]
    }
  });
  assert.equal(search.length, 1);
  assert.equal(search[0].roomId, '9999');
  assert.equal(search[0].online, '12.3万');
});

test('huyaParseRoomList and huyaParseSearch read list datas and search docs', () => {
  const list = huyaParseRoomList({
    status: 200,
    data: {
      datas: [{
        profileRoom: '518518',
        roomName: '虎牙房间',
        nick: '主播A',
        screenshot: 'https://huyaimg.msstatic.com/a.jpg',
        totalCount: 88888,
        gameFullName: '英雄联盟'
      }]
    }
  });
  assert.equal(list.length, 1);
  assert.equal(list[0].roomId, '518518');
  assert.equal(list[0].title, '虎牙房间');
  assert.equal(list[0].area, '英雄联盟');
  assert.equal(list[0].online, 88888);

  const search = huyaParseSearch({
    response: {
      3: {
        docs: [{
          profileRoom: '123',
          introduction: '搜索房间',
          nick: '主播B',
          screenshot: '//huyaimg.msstatic.com/b.jpg',
          totalCount: 12
        }]
      }
    }
  });
  assert.equal(search.length, 1);
  assert.equal(search[0].roomId, '123');
  assert.equal(search[0].title, '搜索房间');
  assert.equal(search[0].anchor, '主播B');
  assert.equal(search[0].cover, 'https://huyaimg.msstatic.com/b.jpg');
});

test('douyinParseSearch parses lives.rawdata JSON and deduplicates rooms', () => {
  const raw = JSON.stringify({
    id_str: '7312345678901234567',
    title: '抖音房间',
    owner: { nickname: '主播A', avatar_thumb: { url_list: ['https://p3.douyinpic.com/a.jpg'] } },
    stats: { user_count_str: '2.3万' },
    cover: { url_list: ['https://p3.douyinpic.com/cover.jpg'] }
  });
  const rooms = douyinParseSearch({
    data: [
      { lives: { rawdata: raw } },
      { lives: { rawdata: raw } }
    ]
  });
  assert.equal(rooms.length, 1);
  assert.equal(rooms[0].roomId, '7312345678901234567');
  assert.equal(rooms[0].title, '抖音房间');
  assert.equal(rooms[0].anchor, '主播A');
  assert.equal(rooms[0].online, '2.3万');
  assert.equal(rooms[0].cover, 'https://p3.douyinpic.com/cover.jpg');
});

test('platform adapters expose list and search methods', () => {
  for (const platform of ['bilibili', 'douyu', 'huya', 'douyin']) {
    const adapter = PlatformAdapter.get(platform);
    assert.equal(typeof adapter.getRoomList, 'function');
    assert.equal(typeof adapter.searchRooms, 'function');
  }
});

test('DouyuAdapter.searchRooms requests the search endpoint and parses relateShow', async () => {
  const oldFetch = global.fetch;
  const oldWindow = global.window;
  const requested = [];
  global.window = { location: { hostname: 'example.test', origin: 'https://example.test' } };
  global.fetch = function (url) {
    requested.push(String(url));
    return Promise.resolve({
      ok: true,
      json: function () {
        return Promise.resolve({
          error: 0,
          data: {
            relateShow: [{ rid: '777', roomName: '测试房间', nickName: '主播', isLive: 1 }]
          }
        });
      }
    });
  };
  try {
    const result = await PlatformAdapter.get('douyu').searchRooms('英雄联盟', { page: 1 });
    assert.equal(requested.length, 1);
    assert.match(requested[0], /\/japi\/search\/api\/searchShow\?kw=/);
    assert.match(requested[0], /kw=%E8%8B%B1%E9%9B%84%E8%81%94%E7%9B%9F/);
    assert.equal(result.rooms.length, 1);
    assert.equal(result.rooms[0].roomId, '777');
  } finally {
    global.fetch = oldFetch;
    global.window = oldWindow;
  }
});

test('BiliAdapter.searchRooms signs the search request and parses live results', async () => {
  const oldFetch = global.fetch;
  const oldWindow = global.window;
  const requested = [];
  global.window = { location: { hostname: 'example.test', origin: 'https://example.test' } };
  global.fetch = function (url) {
    requested.push(String(url));
    if (url.indexOf('/x/web-interface/nav') >= 0) {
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
    }
    return Promise.resolve({
      ok: true,
      json: function () {
        return Promise.resolve({
          code: 0,
          data: {
            result: [{ roomid: 88, title: '<em>英雄联盟</em>直播', uname: '主播B', cover: '//i0.hdslb.com/c.jpg', online: 99 }]
          }
        });
      }
    });
  };
  try {
    const result = await PlatformAdapter.get('bilibili').searchRooms('英雄联盟', { page: 1 });
    assert.ok(requested.some(function (url) { return url.indexOf('/x/web-interface/nav') >= 0; }));
    assert.ok(requested.some(function (url) { return url.indexOf('/x/web-interface/search/type') >= 0; }));
    assert.ok(requested.some(function (url) { return /(?:wts=|w_rid=)/.test(url); }));
    assert.equal(result.rooms.length, 1);
    assert.equal(result.rooms[0].roomId, '88');
    assert.equal(result.rooms[0].title, '英雄联盟直播');
    assert.equal(result.rooms[0].cover, 'https://i0.hdslb.com/c.jpg');
  } finally {
    global.fetch = oldFetch;
    global.window = oldWindow;
  }
});

test('DouyinAdapter.getRoomList falls back with a paste-link notice', async () => {
  const result = await PlatformAdapter.get('douyin').getRoomList({ page: 1 });
  assert.deepEqual(result.rooms, []);
  assert.match(result.notice, /直播间链接/);
});

function jsonResponse(payload) {
  return Promise.resolve({
    ok: true,
    json: function () { return Promise.resolve(payload); }
  });
}

function installProxyStorage(extra) {
  const store = Object.assign({ livehub_proxy: 'http://127.0.0.1:8095' }, extra || {});
  return {
    store: store,
    storage: {
      getItem: function (key) {
        return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null;
      },
      setItem: function (key, value) { store[key] = String(value); }
    }
  };
}

test('BiliAdapter.getRoomList uses area hot endpoint, forwards guest cookie and sorts by online', async () => {
  const oldFetch = global.fetch;
  const oldWindow = global.window;
  const oldStorage = global.localStorage;
  const proxy = installProxyStorage({ livehub_bili_cookie: 'sess123' });
  const requests = [];
  _resetBiliCaches();
  global.window = { location: { hostname: 'example.test', origin: 'https://example.test' } };
  global.localStorage = proxy.storage;
  global.fetch = function (url, options) {
    const parsed = new URL(String(url));
    const upstream = new URL(parsed.searchParams.get('url'));
    requests.push({ upstream: upstream, headers: (options && options.headers) || {} });
    if (upstream.pathname.indexOf('/x/frontend/finger/spi') >= 0) {
      return jsonResponse({ code: 0, data: { b_3: 'B3GUEST', b_4: 'B4GUEST' } });
    }
    return jsonResponse({
      code: 0,
      data: [
        { roomid: 1, title: 'A', uname: '主播A', online: 100 },
        { roomid: 2, title: 'B', uname: '主播B', online: 5000 },
        { roomid: 3, title: 'C', uname: '主播C', online: 5000 }
      ]
    });
  };
  try {
    const result = await PlatformAdapter.get('bilibili').getRoomList({ page: 1 });
    const listReq = requests.find(function (item) {
      return item.upstream.pathname.indexOf('/room/v1/Area/getListByAreaID') >= 0;
    });
    assert.ok(listReq);
    assert.equal(listReq.upstream.searchParams.get('areaId'), '0');
    assert.equal(listReq.upstream.searchParams.get('parent_area_id'), '0');
    assert.equal(listReq.upstream.searchParams.get('sort'), 'online');
    assert.equal(listReq.upstream.searchParams.get('pageSize'), '30');
    assert.equal(listReq.upstream.searchParams.get('page'), '1');
    const cookie = listReq.headers['X-LiveHub-Cookie'] || '';
    assert.match(cookie, /buvid3=B3GUEST/);
    assert.match(cookie, /buvid4=B4GUEST/);
    assert.match(cookie, /SESSDATA=sess123/);
    assert.deepEqual(result.rooms.map(function (room) { return room.roomId; }), ['2', '3', '1']);
    assert.match(proxy.store.livehub_bili_guest || '', /B3GUEST/);
  } finally {
    _resetBiliCaches();
    global.fetch = oldFetch;
    global.window = oldWindow;
    global.localStorage = oldStorage;
  }
});

test('BiliAdapter.getRoomList falls back to getMoreRecList when area endpoint is risk-controlled', async () => {
  const oldFetch = global.fetch;
  const oldWindow = global.window;
  const oldStorage = global.localStorage;
  const proxy = installProxyStorage();
  const paths = [];
  _resetBiliCaches();
  global.window = { location: { hostname: 'example.test', origin: 'https://example.test' } };
  global.localStorage = proxy.storage;
  global.fetch = function (url) {
    const upstream = new URL(new URL(String(url)).searchParams.get('url'));
    paths.push(upstream.pathname);
    if (upstream.pathname.indexOf('/x/frontend/finger/spi') >= 0) {
      return jsonResponse({ code: 0, data: { b_3: 'B3FALLBACK', b_4: 'B4FALLBACK' } });
    }
    if (upstream.pathname.indexOf('/room/v1/Area/getListByAreaID') >= 0) {
      return jsonResponse({ code: -352, message: '-352' });
    }
    if (upstream.pathname.indexOf('/webMain/getMoreRecList') >= 0) {
      return jsonResponse({
        code: 0,
        data: { recommend_room_list: [{ roomid: 77, title: '推荐房间', uname: '主播R', online: 88 }] }
      });
    }
    return jsonResponse({ code: -1, message: 'unexpected' });
  };
  try {
    const result = await PlatformAdapter.get('bilibili').getRoomList({ page: 1 });
    assert.equal(result.rooms.length, 1);
    assert.equal(result.rooms[0].roomId, '77');
    assert.ok(paths.some(function (p) { return p.indexOf('/room/v1/Area/getListByAreaID') >= 0; }));
    assert.ok(paths.some(function (p) { return p.indexOf('/webMain/getMoreRecList') >= 0; }));
  } finally {
    _resetBiliCaches();
    global.fetch = oldFetch;
    global.window = oldWindow;
    global.localStorage = oldStorage;
  }
});

test('BiliAdapter.searchRooms re-signs WBI once after -352 and retries with guest cookie', async () => {
  const oldFetch = global.fetch;
  const oldWindow = global.window;
  const oldStorage = global.localStorage;
  const proxy = installProxyStorage();
  let navCalls = 0;
  let searchCalls = 0;
  const cookies = [];
  const searchQueries = [];
  _resetBiliCaches();
  global.window = { location: { hostname: 'example.test', origin: 'https://example.test' } };
  global.localStorage = proxy.storage;
  global.fetch = function (url, options) {
    const upstream = new URL(new URL(String(url)).searchParams.get('url'));
    if (upstream.pathname.indexOf('/x/frontend/finger/spi') >= 0) {
      return jsonResponse({ code: 0, data: { b_3: 'B3SEARCH', b_4: 'B4SEARCH' } });
    }
    if (upstream.pathname.indexOf('/x/web-interface/nav') >= 0) {
      navCalls++;
      return jsonResponse({
        data: {
          wbi_img: {
            img_key: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
            sub_key: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png'
          }
        }
      });
    }
    if (upstream.pathname.indexOf('/x/web-interface/search/type') >= 0) {
      searchCalls++;
      searchQueries.push(upstream.searchParams);
      cookies.push((options && options.headers && options.headers['X-LiveHub-Cookie']) || '');
      if (searchCalls === 1) return jsonResponse({ code: -352, message: '-352' });
      return jsonResponse({
        code: 0,
        data: { result: [{ roomid: 99, title: '重签成功', uname: '主播S', online: 12 }] }
      });
    }
    return jsonResponse({ code: -1, message: 'unexpected' });
  };
  try {
    const result = await PlatformAdapter.get('bilibili').searchRooms('英雄联盟', { page: 1 });
    assert.equal(navCalls, 2);
    assert.equal(searchCalls, 2);
    assert.equal(searchQueries[0].has('w_rid'), true);
    assert.equal(searchQueries[1].has('w_rid'), true);
    assert.match(cookies[0], /buvid3=B3SEARCH/);
    assert.equal(cookies[0], cookies[1]);
    assert.equal(result.rooms.length, 1);
    assert.equal(result.rooms[0].roomId, '99');
    assert.equal(result.rooms[0].title, '重签成功');
  } finally {
    _resetBiliCaches();
    global.fetch = oldFetch;
    global.window = oldWindow;
    global.localStorage = oldStorage;
  }
});

test('BiliAdapter.getRoomList reports a clear -352 reason when all endpoints are blocked', async () => {
  const oldFetch = global.fetch;
  const oldWindow = global.window;
  const oldStorage = global.localStorage;
  const proxy = installProxyStorage();
  _resetBiliCaches();
  global.window = { location: { hostname: 'example.test', origin: 'https://example.test' } };
  global.localStorage = proxy.storage;
  global.fetch = function (url) {
    const upstream = new URL(new URL(String(url)).searchParams.get('url'));
    if (upstream.pathname.indexOf('/x/frontend/finger/spi') >= 0) {
      return jsonResponse({ code: 0, data: { b_3: 'B3BLOCK', b_4: 'B4BLOCK' } });
    }
    if (upstream.pathname.indexOf('/x/web-interface/nav') >= 0) {
      return jsonResponse({
        data: {
          wbi_img: {
            img_key: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
            sub_key: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png'
          }
        }
      });
    }
    return jsonResponse({ code: -352, message: '-352' });
  };
  try {
    await assert.rejects(
      PlatformAdapter.get('bilibili').getRoomList({ page: 1 }),
      /B站热门列表加载失败.*风控校验失败.*code=-352/
    );
  } finally {
    _resetBiliCaches();
    global.fetch = oldFetch;
    global.window = oldWindow;
    global.localStorage = oldStorage;
  }
});

test('Huya retries aj on the alternate search host when the CDN returns HTML', async t => {
  const urls = [];
  t.mock.method(global, 'fetch', async url => {
    urls.push(new URL(url));
    if (urls.length === 1) return new Response('<html>服务暂不可用</html>');
    const data = { response: { 1: { docs: [
      { room_id: 707, game_nick: 'AmazingJ', gameLiveOn: false }
    ] } }, responseHeader: { status: 0 } };
    return new Response('livehubHuyaSearch(' + JSON.stringify(data) + '\n);');
  });
  const { rooms } = await PlatformAdapter.get('huya').searchRooms(' aj ', { rows: 10, start: 5 });
  assert.deepEqual(urls.map(url => url.host), ['search.cdn.huya.com', 'search.huya.com']);
  for (const url of urls) {
    assert.equal(url.searchParams.get('q'), 'aj');
    assert.equal(url.searchParams.get('rows'), '10');
    assert.equal(url.searchParams.get('start'), '5');
  }
  assert.equal(urls[1].searchParams.get('callback'), 'livehubHuyaSearch');
  assert.equal(rooms[0].roomId, '707');
  assert.equal(rooms[0].anchor, 'AmazingJ');
});

test('Huya accepts empty search results but rejects unexpected script responses', async t => {
  const mock = t.mock.method(global, 'fetch', async () => new Response('{"response":{"1":{"docs":[]}}}'));
  const huya = PlatformAdapter.get('huya');
  assert.deepEqual(await huya.searchRooms('空结果'), { rooms: [] });
  assert.equal(mock.mock.callCount(), 1);
  mock.mock.mockImplementation(async () => new Response('other({"response":{}});'));
  await assert.rejects(huya.searchRooms('aj'), /虎牙搜索失败/);
  assert.equal(mock.mock.callCount(), 3);
});
