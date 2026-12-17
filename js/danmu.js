/* ============================================================
 * LiveHub · 弹幕管理器（DanmuManager）
 *
 * 说明：各平台的弹幕协议实现（B站二进制帧 / 斗鱼 STT / 虎牙 JCE /
 * 抖音 protobuf+gzip）已统一收敛到 platforms.js 的 PlatformAdapter，
 * 由 createDanmuClient(roomId, onDanmu, onStatus) 返回带可靠性的客户端实例
 * （连接超时重试 + 断线指数退避 + 死链检测 + 错误节流）。
 *
 * 本文件只负责门面：
 *  - 用 PlatformAdapter 创建/销毁弹幕客户端；
 *  - 把弹幕转发到 App.onDanmu；
 *  - 维护连接状态并上报 App.onDanmuStatus；
 *  - 渲染开关 / 字号 / 最大屏显数 / 速度等参数转发到 DanmuEngine。
 * ============================================================ */

const DanmuManager = (() => {
  let client = null;          // 当前活跃的弹幕客户端实例
  let currentPlatform = null; // 当前平台（用于 stop 时清理）
  let generation = 0;         // 连接代际：切换房间后丢弃旧连接的迟到回调

  /* 渲染引擎经 App.getDanmuEngine() 访问（danmuEngine 是 app.js 的 IIFE 局部变量）。
   * 门面内部统一经 _engine() 取实例，实例不存在时所有方法安全降级。 */
  const _engine = () => (window.App && window.App.getDanmuEngine && window.App.getDanmuEngine()) || null;
  const _adapter = (platform) => (window.PlatformAdapter && window.PlatformAdapter.get && window.PlatformAdapter.get(platform)) || null;

  /* 统一的状态上报（节流：相同状态不重复上报） */
  let lastStatus = null;
  let lastStatusDetail = '';
  const reportStatus = (st, detail) => {
    const d = detail == null ? '' : String(detail);
    if (st === lastStatus && d === lastStatusDetail) return;
    lastStatus = st;
    lastStatusDetail = d;
    if (window.App && window.App.onDanmuStatus) window.App.onDanmuStatus(st, d);
  };

  return {
    /**
     * 启动指定平台/房间的弹幕。
     * @param {string} platform - bilibili | douyu | huya | douyin
     * @param {string|number} roomId - 房间号
     */
    start(platform, roomId) {
      this.stop();
      const gen = ++generation;
      const adapter = _adapter(platform);
      if (!adapter || typeof adapter.createDanmuClient !== 'function') {
        reportStatus('unavailable', '未找到平台弹幕适配器：' + platform);
        return null;
      }
      const normId = (window.PlatformAdapter.normalizeRoomId
        ? window.PlatformAdapter.normalizeRoomId(platform, roomId)
        : roomId);
      if (!normId) { reportStatus('invalid_room', '房间号无效：' + roomId); return null; }

      // 弹幕回调：只转发当前代际，旧房间迟到包直接丢弃
      const onDanmu = (d) => {
        if (gen !== generation) return;
        if (window.App && window.App.onDanmu) window.App.onDanmu(d);
      };
      const onClientStatus = (st, detail) => {
        if (gen !== generation) return;
        reportStatus(st, detail);
      };

      let c = null;
      try {
        c = adapter.createDanmuClient(normId, onDanmu, onClientStatus);
      } catch (e) {
        reportStatus('error', '创建弹幕客户端失败：' + ((e && e.message) || e));
        return null;
      }
      if (!c) { reportStatus('unavailable', '平台未返回弹幕客户端'); return null; }
      if (typeof c.onStatus !== 'function') c.onStatus = onClientStatus;

      client = c;
      currentPlatform = platform;
      reportStatus('connecting');

      // 兼容两类客户端：start() 或 connect()
      if (typeof c.start === 'function') {
        try { c.start(); } catch (e) { reportStatus('error', '启动弹幕失败：' + ((e && e.message) || e)); }
      } else if (typeof c.connect === 'function') {
        try { c.connect(); } catch (e) { reportStatus('error', '启动弹幕失败：' + ((e && e.message) || e)); }
      } else {
        reportStatus('unavailable', '弹幕客户端缺少 start/connect 方法');
        this.stop();
        return null;
      }
      return c;
    },

    /** 停止并释放当前弹幕客户端（幂等，可重复调用）。 */
    stop() {
      generation++;
      const hadSession = !!(client || currentPlatform !== null);
      if (client) {
        var active = client;
        client = null;
        try {
          if (typeof active.stop === 'function') active.stop();
          else if (typeof active.close === 'function') active.close();
          else if (typeof active.disconnect === 'function') active.disconnect();
        } catch (e) { /* 释放失败不影响主流程 */ }
      }
      const engine = _engine();
      if (hadSession && engine && typeof engine.clear === 'function') engine.clear();
      if (lastStatus !== 'closed' && (lastStatus !== null || currentPlatform !== null)) reportStatus('closed');
      currentPlatform = null;
      lastStatus = null;
      lastStatusDetail = '';
    },

    /* 当前活跃的弹幕客户端实例（无连接时返回 null） */
    current() { return client; },
    currentPlatform() { return currentPlatform; },

    /* 暂停/恢复弹幕渲染：只停消费（running=false），不断开连接，避免重连风暴 */
    pause() { const e = _engine(); if (e && e.running) { e.running = false; e.clear(); } },
    resume() { const e = _engine(); if (e) e.running = true; },

    /* 切换渲染开关，返回切换后的运行状态 */
    toggle() { const e = _engine(); if (!e) return false; e.running = !e.running; if (!e.running) e.clear(); return e.running; },
    get running() { const e = _engine(); return !!(e && e.running); },

    /* 渲染参数门面：转发到 DanmuEngine 实例 */
    setFontSize(px) { const e = _engine(); if (e) e.setFontSize(px); },
    setMaxOnScreen(n) { const e = _engine(); if (e) e.setMaxOnScreen(n); },
    setSpeed(v) { const e = _engine(); if (e) e.speed = v; },
  };
})();

/* 显式导出全局接口（与 platforms.js 的 PlatformAdapter 同一暴露风格） */
window.DanmuManager = DanmuManager;
