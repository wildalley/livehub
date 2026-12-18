'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function harness() {
  let callback, raf;
  const window = {};
  const draws = [];
  const gl = {
    bindFramebuffer(_target, fb) { this.offscreen = !!fb; },
    createFramebuffer() { return {}; },
    checkFramebufferStatus() { return this.FRAMEBUFFER_COMPLETE; },
    getProgramParameter() { return true; },
    getError() { return this.NO_ERROR; },
    getUniformLocation(_p, name) { return name; },
    uniform1i(key, value) { if (key === 'middle') this.middle = value; },
    drawArrays() { draws.push(this.offscreen ? 'flow' : this.middle ? 'mid' : 'original'); }
  };
  const video = {
    videoWidth: 1920, videoHeight: 1080,
    requestVideoFrameCallback(fn) { callback = fn; return 1; },
    cancelVideoFrameCallback() { callback = null; }
  };
  const canvas = {
    getContext: () => new Proxy(gl, { get: (obj, key) => key in obj ? obj[key] :
      /^[A-Z]/.test(key) ? key : () => {} }),
    addEventListener() {},
    parentElement: { classList: { add() {}, remove() {} } }
  };
  const context = {
    window, document: {}, performance: { now: () => 0 },
    requestAnimationFrame(fn) { raf = fn; return 1; },
    cancelAnimationFrame() { raf = null; }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../js/mobile-renderer.js'), 'utf8'), context);
  const renderer = new window.MobileRenderer(video, canvas);
  return {
    renderer, draws, video,
    frame(n, fps) {
      callback(n * 1000 / fps, { mediaTime: n / fps, presentedFrames: n });
      assert.equal(renderer.stats.error, '');
    },
    refresh(t) { if (raf) { const fn = raf; raf = null; fn(t); } },
    running: () => !!callback
  };
}

test('Android ultra renders a motion-compensated midpoint and schedules the real frame separately', () => {
  const h = harness();
  h.renderer.start('ultra');
  h.frame(1, 30);
  h.frame(2, 30);
  assert.deepEqual(h.draws, ['original', 'flow', 'mid']);
  h.refresh(67);
  assert.equal(h.draws.length, 3);
  h.refresh(84);
  assert.equal(h.draws.at(-1), 'original');
  assert.equal(h.renderer.stats.generated, 1);
  assert.equal(h.renderer.stats.size, '3200 × 1800');
  h.frame(4, 30);
  assert.equal(h.renderer.stats.generated, 1, 'do not interpolate across lost frames');
  h.frame(5, 30);
  h.renderer.stop();
  h.refresh(185);
  assert.equal(h.draws.at(-1), 'mid', 'stale render cancelled');
  assert.equal(h.running(), false);
});

test('Android SR and interpolation work independently, skip 60fps interpolation and release direct mode', () => {
  const h = harness();
  h.renderer.start('quality');
  h.video.videoWidth = 1280;
  h.video.videoHeight = 720;
  h.frame(1, 30);
  h.frame(2, 30);
  assert.deepEqual(h.draws, ['original', 'flow', 'original']);
  assert.equal(h.renderer.stats.size, '2560 × 1440');
  h.renderer.start('smooth');
  h.frame(1, 60);
  h.frame(2, 60);
  assert.equal(h.renderer.stats.highFps, true);
  assert.equal(h.renderer.stats.generated, 0);
  assert.equal(h.renderer.stats.size, '');
  h.renderer.start('smooth');
  h.frame(3, 30);
  h.frame(4, 30);
  assert.equal(h.renderer.stats.generated, 1, 'rebuild history after direct playback');
  h.renderer.start('low');
  assert.equal(h.running(), false);
  assert.equal(h.renderer.stats.active, false);
});

test('changing levels reallocates output size and motion grid within the same preset', () => {
  const h = harness();
  for (const [scale, motion, size, width] of [
    ['1.25', 'eco', '2400 × 1350', 160],
    ['1.5', 'standard', '2880 × 1620', 240],
    ['2', 'fine', '3840 × 2160', 320]
  ]) {
    h.renderer.start('ultra', scale, motion);
    h.frame(1, 30);
    h.frame(2, 30);
    assert.equal(h.renderer.stats.size, size);
    assert.equal(h.renderer.mw, width);
    assert.equal(h.renderer.stats.generated, 1);
  }
});

test('auto fits the actual physical video area and skips redundant processing', () => {
  const h = harness();
  h.renderer.resize(360, 202, 3);
  h.renderer.start('quality');
  h.frame(1, 30);
  assert.equal(h.draws.length, 0);
  h.renderer.resize(1056, 480, 3);
  h.frame(2, 30);
  assert.equal(h.renderer.stats.size, '2560 × 1440');
  assert.deepEqual(h.draws, ['original']);
  h.frame(3, 30);
  assert.deepEqual(h.draws.slice(-2), ['flow', 'original']);
  h.renderer.resize(360, 202, 3);
  h.frame(4, 30);
  assert.equal(h.renderer.stats.active, false);
});

test('90Hz uses two intermediate frames for 30fps, skips late work and preserves new originals', () => {
  const h = harness();
  h.renderer.start('ultra');
  h.renderer.stats.hz = 90;
  h.renderer.cleanFrames = 90;
  h.frame(1, 30);
  h.frame(2, 30);
  h.refresh(78);
  h.refresh(89);
  assert.deepEqual(h.draws.slice(-3), ['mid', 'mid', 'original']);
  h.frame(3, 30);
  h.frame(4, 30);
  assert.equal(h.renderer.stats.skipped, 2);
  assert.equal(h.draws.at(-1), 'original');
  h.refresh(145);
  assert.equal(h.draws.at(-1), 'original');
});

test('protection reduces work in steps and recovers without changing user preferences', () => {
  const MobileRenderer = harness().renderer.constructor;
  const src = fs.readFileSync(path.join(__dirname, '../js/app.js'), 'utf8');
  const policy = { ready: true };
  const state = { native: { profile: 'ultra' }, currentStream: {}, webStats: { reset() {} } };
  const run = vm.runInNewContext(src.slice(src.indexOf('  function resetAndroidSample()'), src.indexOf('  function mobileStats()')) +
    '\nadaptAndroidPlayback', { MobileRenderer, androidPolicy: policy, state, mobileScale: '2', mobileMotion: 'fine',
      androidSession: null, hasWebFilter: () => !policy.bypass, log() {}, applyWebFilters() {}, syncWebFilterUI() {} });
  for (let i = 1; i <= 4; i++) {
    run('down');
    assert.equal(policy.step, i);
    assert.equal(policy.bypass, i === 4);
  }
  for (let i = 3; i >= 0; i--) {
    run('up');
    assert.equal(policy.step, i);
    assert.equal(policy.bypass, false);
  }
  assert.equal(state.native.profile, 'ultra');
});
