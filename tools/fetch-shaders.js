#!/usr/bin/env node
/* ============================================================
 * LiveHub · 下载常用的 mpv 画质 shader
 *
 * 用法：
 *   node tools/fetch-shaders.js
 *   node tools/fetch-shaders.js --force
 *
 * 说明：
 *   - 需要网络；下载到 tools/shaders/；
 *   - FSRCNNX 用于实时超分，Anime4K 用于动画/番剧；
 *   - 依次尝试 GitHub、jsDelivr 与两个 GitHub 加速镜像；
 *   - 下载后校验 mpv hook 头，避免把 HTML 错误页当成 shader。
 * ============================================================ */

'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const DEST = path.join(__dirname, 'shaders');
const FSRCNNX_RELEASE = 'https://github.com/igv/FSRCNN-TensorFlow/releases/download/1.1/';
const FSRCNNX_COPY_REPO = 'dyphire/mpv-config';
const FSRCNNX_COPY_REF = '89490fdc84c42d79da3e9430f8a99bd244fd46d5';

function fsrcnnxSources(name) {
  const release = FSRCNNX_RELEASE + name;
  const copy = 'shaders/igv/' + name;
  return [
    { name: 'GitHub Release', url: release },
    {
      name: 'dyphire',
      url: 'https://raw.githubusercontent.com/' + FSRCNNX_COPY_REPO + '/' +
        FSRCNNX_COPY_REF + '/' + copy
    },
    {
      name: 'jsDelivr',
      url: 'https://cdn.jsdelivr.net/gh/' + FSRCNNX_COPY_REPO + '@' +
        FSRCNNX_COPY_REF + '/' + copy
    },
    { name: 'ghfast', url: 'https://ghfast.top/' + release },
    { name: 'gh-proxy', url: 'https://gh-proxy.com/' + release }
  ];
}

const SHADERS = [
  {
    name: 'FSRCNNX_x2_8-0-4-1.glsl',
    sources: fsrcnnxSources('FSRCNNX_x2_8-0-4-1.glsl')
  },
  {
    name: 'FSRCNNX_x2_16-0-4-1.glsl',
    sources: fsrcnnxSources('FSRCNNX_x2_16-0-4-1.glsl')
  },
  {
    name: 'Anime4K_Clamp_Highlights.glsl',
    repo: 'bloc97/Anime4K',
    branch: 'master',
    file: 'Anime4K_Clamp_Highlights.glsl',
    dir: 'glsl/Restore'
  },
  {
    name: 'Anime4K_Restore_CNN_VL.glsl',
    repo: 'bloc97/Anime4K',
    branch: 'master',
    file: 'Anime4K_Restore_CNN_VL.glsl',
    dir: 'glsl/Restore'
  },
  {
    name: 'Anime4K_Restore_CNN_M.glsl',
    repo: 'bloc97/Anime4K',
    branch: 'master',
    file: 'Anime4K_Restore_CNN_M.glsl',
    dir: 'glsl/Restore'
  },
  {
    name: 'Anime4K_Upscale_CNN_x2_VL.glsl',
    repo: 'bloc97/Anime4K',
    branch: 'master',
    file: 'Anime4K_Upscale_CNN_x2_VL.glsl',
    dir: 'glsl/Upscale'
  },
  {
    name: 'Anime4K_Upscale_CNN_x2_M.glsl',
    repo: 'bloc97/Anime4K',
    branch: 'master',
    file: 'Anime4K_Upscale_CNN_x2_M.glsl',
    dir: 'glsl/Upscale'
  },
  {
    name: 'Anime4K_AutoDownscalePre_x2.glsl',
    repo: 'bloc97/Anime4K',
    branch: 'master',
    file: 'Anime4K_AutoDownscalePre_x2.glsl',
    dir: 'glsl/Upscale'
  },
  {
    name: 'Anime4K_AutoDownscalePre_x4.glsl',
    repo: 'bloc97/Anime4K',
    branch: 'master',
    file: 'Anime4K_AutoDownscalePre_x4.glsl',
    dir: 'glsl/Upscale'
  }
];

function sourceUrls(shader) {
  if (shader.sources) return shader.sources;
  const file = shader.dir ? shader.dir + '/' + shader.file : shader.file;
  const raw = 'https://raw.githubusercontent.com/' + shader.repo + '/' +
    shader.branch + '/' + file;
  return [
    { name: 'GitHub', url: raw },
    {
      name: 'jsDelivr',
      url: 'https://cdn.jsdelivr.net/gh/' + shader.repo + '@' +
        shader.branch + '/' + file
    },
    { name: 'ghfast', url: 'https://ghfast.top/' + raw },
    { name: 'gh-proxy', url: 'https://gh-proxy.com/' + raw }
  ];
}

function validateShaderBuffer(data) {
  if (!data || !data.length) throw new Error('空文件');
  const text = data.toString('utf8', 0, Math.min(data.length, 8192));
  if (/^\s*(?:<!doctype\s+html|<html)/i.test(text)) {
    throw new Error('返回了 HTML 页面');
  }
  if (!/\/\/!HOOK\s+[A-Z0-9_]+/i.test(text)) {
    throw new Error('缺少 mpv shader hook');
  }
  return true;
}

function download(url, redirects) {
  const left = redirects == null ? 5 : redirects;
  return new Promise(function (resolve, reject) {
    if (left < 0) return reject(new Error('重定向次数过多'));
    const lib = url.indexOf('https:') === 0 ? https : http;
    const req = lib.get(url, {
      headers: {
        'User-Agent': 'LiveHub-shader-fetch/1.1'
      },
      timeout: 20000
    }, function (res) {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        resolve(download(new URL(res.headers.location, url).toString(), left - 1));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error('HTTP ' + res.statusCode));
        return;
      }
      const chunks = [];
      res.on('data', function (chunk) { chunks.push(chunk); });
      res.on('end', function () {
        const data = Buffer.concat(chunks);
        try {
          validateShaderBuffer(data);
          resolve(data);
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('timeout', function () { req.destroy(new Error('下载超时')); });
    req.on('error', reject);
  });
}

async function downloadShader(shader) {
  const sources = sourceUrls(shader);
  const errors = [];
  for (const source of sources) {
    try {
      process.stdout.write('[' + source.name + '] ');
      const data = await download(source.url);
      return { data: data, source: source.name };
    } catch (e) {
      errors.push(source.name + ': ' + e.message);
    }
  }
  throw new Error(errors.join('; '));
}

async function main() {
  const force = process.argv.indexOf('--force') >= 0;
  fs.mkdirSync(DEST, { recursive: true });
  let ok = 0;
  let skipped = 0;
  let failed = 0;

  for (const shader of SHADERS) {
    const dest = path.join(DEST, shader.name);
    if (!force && fs.existsSync(dest)) {
      try {
        validateShaderBuffer(fs.readFileSync(dest));
        console.log('跳过（已存在）: ' + shader.name);
        skipped++;
        continue;
      } catch (e) {
        console.log('已有文件无效，重新下载: ' + shader.name + '（' + e.message + '）');
      }
    }

    try {
      process.stdout.write('下载 ' + shader.name + ' ... ');
      const result = await downloadShader(shader);
      const temp = dest + '.tmp-' + process.pid;
      fs.writeFileSync(temp, result.data);
      fs.renameSync(temp, dest);
      console.log('OK (' + Math.round(result.data.length / 1024) +
        ' KiB, ' + result.source + ')');
      ok++;
    } catch (e) {
      console.log('失败：' + e.message);
      failed++;
    }
  }

  console.log('');
  console.log('完成：成功 ' + ok + '，跳过 ' + skipped + '，失败 ' + failed);
  console.log('shader 目录：' + DEST);
  if (failed) process.exitCode = 1;
}

if (require.main === module) {
  main().catch(function (e) {
    console.error('下载失败：' + e.message);
    process.exit(1);
  });
}

module.exports = {
  DEST,
  SHADERS,
  sourceUrls,
  validateShaderBuffer,
  downloadShader,
  main
};
