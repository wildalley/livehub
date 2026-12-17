#!/usr/bin/env node
/* ============================================================
 * LiveHub · 一键启动 Web UI 与本机媒体核心
 *
 * 用法：
 *   node tools/start.js
 *   node tools/start.js --profile quality --open
 *   node tools/start.js --desktop
 *
 * 两个子进程都只绑定回环地址；Ctrl+C 会一起退出。
 * ============================================================ */

'use strict';

const http = require('http');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { resolveNativeBinary } = require('./native-core');

const ROOT = path.resolve(__dirname, '..');
const CHILDREN = [];

function parseArgs(argv) {
  const opts = {
    proxyPort: 8095,
    corePort: 8788,
    profile: 'balanced',
    core: 'native',
    desktop: false,
    open: false,
    help: false,
    coreExtra: []
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--proxy-port') opts.proxyPort = parseInt(argv[++i], 10) || opts.proxyPort;
    else if (arg === '--core-port') opts.corePort = parseInt(argv[++i], 10) || opts.corePort;
    else if (arg === '--profile') opts.profile = argv[++i] || opts.profile;
    else if (arg === '--core') {
      const value = argv[++i];
      if (value !== 'mpv' && value !== 'native') {
        throw new Error('--core 只支持 mpv 或 native');
      }
      opts.core = value;
    }
    else if (arg === '--desktop') opts.desktop = true;
    else if (arg === '--open') opts.open = true;
    else if (arg === '--no-open') opts.open = false;
    else if (arg === '--core-arg') opts.coreExtra.push(argv[++i]);
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error('未知参数：' + arg);
  }
  if (opts.desktop && opts.core === 'mpv') {
    throw new Error('--desktop 使用内嵌 libmpv，不能与 --core mpv 同时使用');
  }
  return opts;
}

function printHelp() {
  console.log([
    'LiveHub 一键启动器',
    '',
    '用法：node tools/start.js [选项]',
    '',
    '选项：',
    '  --proxy-port <端口>   Web UI / 代理端口（默认 8095）',
    '  --core-port <端口>    本机媒体核心端口（默认 8788）',
    '  --profile <档位>      默认画质档位（默认 balanced）',
    '  --core <native|mpv>   本机媒体核心：内嵌 libmpv 宿主或外部 mpv 回退（默认 native）',
    '  --desktop             启动 Linux 单窗口内嵌壳（GTK + WebKitGTK + GLArea）',
    '  --open                启动后打开浏览器',
    '  --core-arg <参数>     追加本机核心参数，可重复',
    '  --help, -h            显示帮助',
    ''
  ].join('\n'));
}

function prefixStream(stream, prefix, output) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', function (chunk) {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    lines.forEach(function (line) {
      if (line) output.write('[' + prefix + '] ' + line + '\n');
    });
  });
  stream.on('end', function () {
    if (buffer) output.write('[' + prefix + '] ' + buffer + '\n');
  });
}

function startChild(name, script, args) {
  const child = spawn(process.execPath, [script].concat(args), {
    cwd: ROOT,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  prefixStream(child.stdout, name, process.stdout);
  prefixStream(child.stderr, name, process.stderr);
  CHILDREN.push(child);
  return child;
}

function openBrowser(url) {
  let command;
  let args;
  if (process.platform === 'win32') {
    command = 'cmd';
    args = ['/c', 'start', '', url];
  } else if (process.platform === 'darwin') {
    command = 'open';
    args = [url];
  } else {
    command = 'xdg-open';
    args = [url];
  }
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.on('error', function () {
      console.error('[start] 无法自动打开浏览器，请手动访问 ' + url);
    });
    child.unref();
  } catch (e) {
    console.error('[start] 无法自动打开浏览器，请手动访问 ' + url);
  }
}

function cargoAvailable() {
  const result = spawnSync('cargo', ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (!result) return false;
  if (String(result.stdout || '').trim()) return true;
  return result.status === 0;
}

function supportsEmbed(binaryPath) {
  const result = spawnSync(binaryPath, ['--help'], { encoding: 'utf8', timeout: 4000 });
  if (result.error || result.status !== 0) return false;
  return /(?:^|\s)--embed(?:\s|,|$)/.test(String(result.stdout || ''));
}

function ensureNativeBinary(requireEmbed) {
  let info = resolveNativeBinary('');
  if (info.available && (!requireEmbed || supportsEmbed(info.path))) return info;
  if (info.available) {
    console.log('[start] 现有原生宿主不支持桌面内嵌壳，开始重新构建...');
  } else {
    console.log('[start] 未找到原生 libmpv 宿主，开始构建（首次可能需要几分钟）...');
  }
  if (!cargoAvailable()) {
    console.error('[start] 未找到 Cargo。默认后端需要 Rust 与 libmpv 开发库。');
    console.error('[start] 安装后运行 npm run native:build，或使用外部 mpv 回退：npm run start:mpv');
    return { available: false, error: '未找到 Cargo' };
  }
  const result = spawnSync('cargo', [
    'build',
    '--manifest-path', path.join(ROOT, 'native', 'livehub-player', 'Cargo.toml')
  ], {
    cwd: ROOT,
    env: process.env,
    stdio: 'inherit'
  });
  if (result.error || result.status !== 0) {
    console.error('[start] 原生宿主构建失败' +
      (result.error ? '：' + result.error.message : '（exit ' + result.status + '）'));
    console.error('[start] 请确认已安装 libmpv 开发库，或使用外部 mpv 回退：npm run start:mpv');
    return { available: false, error: '原生宿主构建失败' };
  }
  info = resolveNativeBinary('');
  if (!info.available) {
    console.error('[start] 构建完成但未找到 livehub-player：' + (info.error || ''));
    return info;
  }
  if (requireEmbed && !supportsEmbed(info.path)) {
    const error = '原生宿主不支持 --embed，请使用默认 desktop feature 重新构建';
    console.error('[start] ' + error + '：' + info.path);
    return { path: info.path, available: false, version: info.version, error: error };
  }
  return info;
}

function waitForHttp(url, timeoutMs, child) {
  const deadline = Date.now() + (timeoutMs || 8000);
  return new Promise(function (resolve, reject) {
    let done = false;

    function finish(err) {
      if (done) return;
      done = true;
      if (err) reject(err);
      else resolve();
    }

    function schedule() {
      if (!done) setTimeout(attempt, 150);
    }

    function attempt() {
      if (done) return;
      if (child && (child.exitCode !== null || child.signalCode !== null)) {
        finish(new Error('服务进程已退出'));
        return;
      }
      if (Date.now() >= deadline) {
        finish(new Error('等待服务就绪超时：' + url));
        return;
      }
      let retried = false;
      function retry() {
        if (retried) return;
        retried = true;
        schedule();
      }
      const req = http.get(url, { timeout: 800 }, function (res) {
        res.resume();
        if (res.statusCode && res.statusCode < 500) finish();
        else retry();
      });
      req.on('timeout', function () { req.destroy(); retry(); });
      req.on('error', retry);
    }

    attempt();
  });
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error('[start] ' + e.message);
    process.exit(1);
  }
  if (opts.help) {
    printHelp();
    return;
  }
  if (opts.desktop && process.platform !== 'linux') {
    console.error('[start] --desktop 当前仅支持 Linux（GTK + WebKitGTK + GLArea）');
    process.exit(1);
  }

  const native = opts.core === 'native';
  const nativeInfo = native ? ensureNativeBinary(opts.desktop) : null;
  const nativeReady = !!(nativeInfo && nativeInfo.available);
  if (opts.desktop && !nativeReady) {
    console.error('[start] 桌面内嵌壳需要原生 libmpv 宿主：' + (nativeInfo && nativeInfo.error || '不可用'));
    process.exit(1);
  }

  const uiUrl = 'http://127.0.0.1:' + opts.proxyPort + '/';
  const desktopUrl = 'http://127.0.0.1:' + opts.proxyPort + '/?embed=1&core=' +
    encodeURIComponent('http://127.0.0.1:' + opts.corePort);
  const proxyHealthUrl = 'http://127.0.0.1:' + opts.proxyPort + '/health';
  let stopping = false;
  let exitCode = 0;
  let live = 0;

  function shutdown(code) {
    if (stopping) return;
    stopping = true;
    exitCode = code || 0;
    process.exitCode = exitCode;
    CHILDREN.forEach(function (child) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGTERM'); } catch (e) { /* ignore */ }
      }
    });
    setTimeout(function () {
      CHILDREN.forEach(function (child) {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
        }
      });
      process.exit(exitCode);
    }, 2500).unref();
  }

  function supervise(child, name) {
    live++;
    child.on('error', function (err) {
      console.error('[start] ' + name + ' 启动失败：' + err.message);
      shutdown(1);
    });
    child.on('exit', function (code, signal) {
      live--;
      if (stopping) {
        if (live === 0) process.exit(exitCode);
        return;
      }
      console.error('[start] ' + name + ' 已退出（code=' + code +
        (signal ? ', signal=' + signal : '') + '）');
      shutdown(code === null ? 1 : code);
    });
  }

  console.log('[start] LiveHub 启动中...');
  const proxy = startChild('web', path.join(__dirname, 'proxy.js'), [
    String(opts.proxyPort), '.'
  ]);
  const coreScript = native ? 'native-core.js' : 'mpv-core.js';
  const coreName = native ? 'native-core' : 'mpv-core';
  supervise(proxy, 'web');

  process.on('SIGINT', function () { shutdown(0); });
  process.on('SIGTERM', function () { shutdown(0); });

  waitForHttp(proxyHealthUrl, 8000, proxy).then(function () {
    if (stopping) return;
    const coreArgs = [
      '--port', String(opts.corePort),
      '--profile', opts.profile
    ].concat(opts.coreExtra);
    if (opts.desktop) coreArgs.push('--desktop', '--ui-url', desktopUrl);
    const core = startChild(coreName, path.join(__dirname, coreScript), coreArgs);
    supervise(core, coreName);

    console.log('[start] Web UI:  ' + (opts.desktop ? desktopUrl : uiUrl));
    console.log('[start] ' + coreName + ': http://127.0.0.1:' + opts.corePort);
    if (native) {
      if (nativeReady) {
        console.log('[start] 播放引擎:  ' + nativeInfo.version + '（内嵌 libmpv + OpenGL）');
        console.log('[start] 原生宿主:  ' + nativeInfo.path);
      } else {
        console.warn('[start] 内置 libmpv 宿主不可用，Web UI 将回退到网页播放');
        console.warn('[start] 修复后可运行 npm run native:build，或运行 npm run start:mpv 使用外部 mpv 回退');
      }
    } else {
      console.log('[start] 播放引擎:  外部 mpv 回退');
    }
    if (opts.desktop) console.log('[start] 桌面壳:    Linux GTK + WebKitGTK + GLArea（单窗口内嵌）');
    console.log('[start] 画质档位: ' + opts.profile + '，按 Ctrl+C 停止');
    if (!opts.desktop && opts.open) setTimeout(function () { openBrowser(uiUrl); }, 700);
  }).catch(function (err) {
    if (stopping) return;
    console.error('[start] Web UI 未就绪：' + err.message);
    shutdown(1);
  });
}

if (require.main === module) main();

module.exports = { parseArgs, supportsEmbed, waitForHttp };
