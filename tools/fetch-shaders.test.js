'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SHADERS,
  sourceUrls,
  validateShaderBuffer
} = require('./fetch-shaders');

test('shader sources include mirror fallbacks', () => {
  assert.equal(SHADERS.length, 9);
  const fsrcnnx = sourceUrls(SHADERS[0]);
  assert.equal(fsrcnnx.length, 5);
  assert.match(fsrcnnx[0].url, /FSRCNN-TensorFlow\/releases\/download\/1\.1/);
  assert.match(fsrcnnx[1].url, /raw\.githubusercontent\.com\/dyphire\/mpv-config/);
  assert.match(fsrcnnx[2].url, /cdn\.jsdelivr\.net/);
  assert.match(fsrcnnx[3].url, /ghfast\.top/);
  assert.match(fsrcnnx[4].url, /gh-proxy\.com/);

  const anime4k = sourceUrls(SHADERS[2]);
  assert.equal(anime4k.length, 4);
  assert.match(anime4k[0].url, /Anime4K\/master\/glsl\/Restore\//);
});

test('validateShaderBuffer accepts mpv shader hooks', () => {
  const shader = Buffer.from(
    '//!DESC test\n//!HOOK LUMA\n//!BIND HOOKED\nvec4 hook() { return HOOKED_texOff(0.0); }\n'
  );
  assert.equal(validateShaderBuffer(shader), true);
});

test('validateShaderBuffer rejects empty files, HTML and non-shader text', () => {
  assert.throws(() => validateShaderBuffer(Buffer.alloc(0)), /空文件/);
  assert.throws(
    () => validateShaderBuffer(Buffer.from('<!DOCTYPE html><html>blocked</html>')),
    /HTML/
  );
  assert.throws(
    () => validateShaderBuffer(Buffer.from('console.log("not a shader")')),
    /hook/
  );
});
