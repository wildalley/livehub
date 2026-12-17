'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);

async function reservePort(port = 0) {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server;
}

async function close(server) {
  await new Promise(resolve => server.close(resolve));
}

test('desktop launcher propagates host exit and releases both service ports', {
  skip: process.platform !== 'linux'
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'livehub-desktop-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const host = path.join(dir, 'player');
  await fs.writeFile(host, `#!/bin/sh
case "$1" in
  --version) echo fake-player; exit 0 ;;
  --help) echo --embed; exit 0 ;;
esac
case "$LIVEHUB_TEST_EXIT" in
  before-ready) exit 0 ;;
esac
echo '{"type":"ready","protocol":1}'
case "$LIVEHUB_TEST_EXIT" in
  signal) kill -TERM "$$" ;;
  failure) exit 7 ;;
esac
`, { mode: 0o700 });

  for (const [scenario, expected] of [
    ['normal', 0], ['signal', 1], ['failure', 7], ['before-ready', 1]
  ]) {
    await t.test(scenario, async () => {
      const web = await reservePort();
      const core = await reservePort();
      const ports = [web.address().port, core.address().port];
      await Promise.all([close(web), close(core)]);
      let code = 0;
      let stderr;
      try {
        ({ stderr } = await execFile(process.execPath, [
          path.join(__dirname, 'start.js'), '--desktop',
          '--proxy-port', String(ports[0]), '--core-port', String(ports[1])
        ], {
          env: { ...process.env, LIVEHUB_NATIVE_BIN: host, LIVEHUB_TEST_EXIT: scenario },
          timeout: 12000
        }));
      } catch (err) {
        code = err.code;
        stderr = err.stderr;
      }
      assert.match(stderr, /桌面壳已退出/);
      assert.equal(code, expected, stderr);
      for (const port of ports) {
        await close(await reservePort(port));
      }
    });
  }
});
