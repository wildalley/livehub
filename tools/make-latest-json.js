#!/usr/bin/env node
'use strict';

/*
 * 生成应用内更新清单 latest.json（tauri-plugin-updater 读取）。
 * 在发布目录里找各平台更新包的 .sig 签名，写出下载地址与签名；更新说明取 CHANGELOG.md 对应版本一节。
 * 没有任何签名文件时不生成（未配置签名私钥）。
 *
 * 用法：node tools/make-latest-json.js --tag v0.8.0 --dir release-assets --repo owner/name
 */

const fs = require('fs');
const path = require('path');

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const tag = arg('tag');
const dir = arg('dir', 'release-assets');
const repo = arg('repo', 'wildalley/livehub');
if (!tag) {
  console.error('需要 --tag');
  process.exit(1);
}

// 平台键 → 更新包文件名（与 release.yml 中的命名一致）
const PLATFORMS = {
  'windows-x86_64': 'livehub-' + tag + '-windows-x64-setup.exe',
  'darwin-aarch64': 'livehub-' + tag + '-macos-arm64.app.tar.gz'
};

function releaseNotes(version) {
  const file = path.join(__dirname, '..', 'CHANGELOG.md');
  if (!fs.existsSync(file)) return '';
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const out = [];
  let inside = false;
  for (const line of lines) {
    if (line.startsWith('## ')) {
      if (inside) break;
      inside = line.split(/\s+/)[1] === version;
      continue;
    }
    if (inside) out.push(line);
  }
  return out.join('\n').trim();
}

const platforms = {};
for (const [key, name] of Object.entries(PLATFORMS)) {
  const sigFile = path.join(dir, name + '.sig');
  if (!fs.existsSync(sigFile) || !fs.existsSync(path.join(dir, name))) continue;
  platforms[key] = {
    signature: fs.readFileSync(sigFile, 'utf8').trim(),
    url: 'https://github.com/' + repo + '/releases/download/' + tag + '/' + name
  };
}

if (!Object.keys(platforms).length) {
  console.log('没有找到更新包签名，跳过 latest.json');
  process.exit(0);
}

const manifest = {
  version: tag.replace(/^v/, ''),
  notes: releaseNotes(tag),
  pub_date: new Date().toISOString(),
  platforms: platforms
};
fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log('已生成 latest.json：' + Object.keys(platforms).join('、'));
