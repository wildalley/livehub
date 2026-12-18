#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const RUNTIME_TOOL_FILES = [
  'start.js',
  'proxy.js',
  'stream-proxy.js',
  'ws-headers.js',
  'native-core.js',
  'mpv-core.js',
  'fetch-shaders.js'
];

function parseArgs(argv) {
  const opts = {
    platform: '',
    binary: '',
    extraBins: [],
    outDir: path.join(ROOT, 'dist'),
    version: PKG.version || '0.3.0',
    format: ''
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--platform' && argv[i + 1]) opts.platform = argv[++i];
    else if (arg === '--binary' && argv[i + 1]) opts.binary = argv[++i];
    else if (arg === '--extra-bin' && argv[i + 1]) opts.extraBins.push(argv[++i]);
    else if (arg === '--out-dir' && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
    else if (arg === '--version' && argv[i + 1]) opts.version = argv[++i].replace(/^v/i, '');
    else if (arg === '--format' && argv[i + 1]) opts.format = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      console.log([
        '用法: node tools/package-release.js --platform <name> [选项]',
        '  --platform <linux-x64|windows-x64|macos-arm64|macos-x64|web-portable>',
        '  --binary <path>       预编译 livehub-player(.exe) 路径',
        '  --extra-bin <path>    附加动态库（如 Windows libmpv-2.dll），可多次指定',
        '  --out-dir <dir>       输出目录（默认 dist/）',
        '  --version <ver>       版本号（默认读取 package.json）',
        '  --format <tar.gz|zip|both>'
      ].join('\n'));
      process.exit(0);
    }
  }
  if (!opts.platform) {
    throw new Error('必须指定 --platform（例如 linux-x64 / windows-x64 / macos-arm64 / web-portable）');
  }
  if (!opts.format) {
    if (opts.platform.startsWith('windows')) opts.format = 'zip';
    else if (opts.platform === 'web-portable') opts.format = 'both';
    else opts.format = 'tar.gz';
  }
  return opts;
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

function writeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, 'utf8');
  if (process.platform !== 'win32') {
    fs.chmodSync(filePath, 0o755);
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function createTarGz(stagingParent, bundleName, outFile) {
  execFileSync('tar', ['-czf', outFile, '-C', stagingParent, bundleName], { stdio: 'inherit' });
}

function createZip(stagingParent, bundleName, outFile) {
  if (fs.existsSync(outFile)) fs.unlinkSync(outFile);
  if (process.platform === 'win32') {
    const src = path.join(stagingParent, bundleName);
    execFileSync('powershell.exe', [
      '-NoProfile',
      '-Command',
      `Compress-Archive -Path '${src.replace(/'/g, "''")}' -DestinationPath '${outFile.replace(/'/g, "''")}' -Force`
    ], { stdio: 'inherit' });
    return;
  }
  const pyScript = [
    'import os, sys, zipfile',
    'parent, name, out_file = sys.argv[1], sys.argv[2], sys.argv[3]',
    'root = os.path.join(parent, name)',
    'with zipfile.ZipFile(out_file, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as zf:',
    '    for dirpath, _, filenames in os.walk(root):',
    '        for fn in sorted(filenames):',
    '            full = os.path.join(dirpath, fn)',
    '            arc = os.path.relpath(full, parent)',
    '            st = os.stat(full)',
    '            zi = zipfile.ZipInfo.from_file(full, arc)',
    '            zi.compress_type = zipfile.ZIP_DEFLATED',
    '            zi.external_attr = (st.st_mode & 0xFFFF) << 16',
    '            with open(full, "rb") as f:',
    '                zf.writestr(zi, f.read())'
  ].join('\n');
  execFileSync('python3', ['-c', pyScript, stagingParent, bundleName, outFile], { stdio: 'inherit' });
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const bundleName = `livehub-v${opts.version}-${opts.platform}`;
  const stageParent = path.join(opts.outDir, '.staging');
  const stageDir = path.join(stageParent, bundleName);

  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });
  fs.mkdirSync(opts.outDir, { recursive: true });

  for (const file of ['index.html', 'package.json', 'README.md', 'CHANGELOG.md', 'LICENSE']) {
    const src = path.join(ROOT, file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(stageDir, file));
  }
  copyDirRecursive(path.join(ROOT, 'css'), path.join(stageDir, 'css'));
  copyDirRecursive(path.join(ROOT, 'js'), path.join(stageDir, 'js'));

  const toolsDst = path.join(stageDir, 'tools');
  fs.mkdirSync(path.join(toolsDst, 'shaders'), { recursive: true });
  for (const toolFile of RUNTIME_TOOL_FILES) {
    fs.copyFileSync(path.join(ROOT, 'tools', toolFile), path.join(toolsDst, toolFile));
  }
  const shaderReadme = path.join(ROOT, 'tools', 'shaders', 'README.md');
  if (fs.existsSync(shaderReadme)) {
    fs.copyFileSync(shaderReadme, path.join(toolsDst, 'shaders', 'README.md'));
  }

  if (opts.binary) {
    const binPath = path.resolve(opts.binary);
    if (!fs.existsSync(binPath)) {
      throw new Error('指定的二进制不存在：' + binPath);
    }
    const binDir = path.join(stageDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const targetBin = path.join(binDir, path.basename(binPath));
    fs.copyFileSync(binPath, targetBin);
    if (process.platform !== 'win32') fs.chmodSync(targetBin, 0o755);

    for (const extra of opts.extraBins) {
      const extraPath = path.resolve(extra);
      if (!fs.existsSync(extraPath)) {
        throw new Error('指定的附加库不存在：' + extraPath);
      }
      fs.copyFileSync(extraPath, path.join(binDir, path.basename(extraPath)));
    }
  }

  if (opts.platform.startsWith('linux')) {
    writeExecutable(path.join(stageDir, 'livehub-desktop.sh'), [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'cd "$(dirname "$0")"',
      'exec node tools/start.js --desktop "$@"',
      ''
    ].join('\n'));
    writeExecutable(path.join(stageDir, 'livehub-web.sh'), [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'cd "$(dirname "$0")"',
      'exec node tools/start.js --open "$@"',
      ''
    ].join('\n'));
  } else if (opts.platform.startsWith('macos')) {
    writeExecutable(path.join(stageDir, 'LiveHub.command'), [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'cd "$(dirname "$0")"',
      'exec node tools/start.js --open "$@"',
      ''
    ].join('\n'));
  } else if (opts.platform.startsWith('windows')) {
    fs.writeFileSync(path.join(stageDir, 'LiveHub.bat'), [
      '@echo off',
      'chcp 65001 >nul',
      'cd /d "%~dp0"',
      'set "PATH=%~dp0bin;%PATH%"',
      'node tools\\start.js --open %*',
      'if errorlevel 1 pause',
      ''
    ].join('\r\n'), 'utf8');
  } else {
    writeExecutable(path.join(stageDir, 'start.sh'), [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'cd "$(dirname "$0")"',
      'exec node tools/proxy.js 8095 .',
      ''
    ].join('\n'));
    fs.writeFileSync(path.join(stageDir, 'start.bat'), [
      '@echo off',
      'chcp 65001 >nul',
      'cd /d "%~dp0"',
      'node tools\\proxy.js 8095 .',
      'if errorlevel 1 pause',
      ''
    ].join('\r\n'), 'utf8');
  }

  const outputs = [];
  if (opts.format === 'tar.gz' || opts.format === 'both') {
    const out = path.join(opts.outDir, `${bundleName}.tar.gz`);
    createTarGz(stageParent, bundleName, out);
    outputs.push(out);
  }
  if (opts.format === 'zip' || opts.format === 'both') {
    const out = path.join(opts.outDir, `${bundleName}.zip`);
    createZip(stageParent, bundleName, out);
    outputs.push(out);
  }

  fs.rmSync(stageParent, { recursive: true, force: true });

  for (const out of outputs) {
    const sizeMB = (fs.statSync(out).size / (1024 * 1024)).toFixed(2);
    console.log(`[package] ${path.basename(out)} (${sizeMB} MB) sha256=${sha256File(out)}`);
  }
}

try {
  main();
} catch (err) {
  console.error('[package] 打包失败：' + (err && err.message ? err.message : err));
  process.exit(1);
}
