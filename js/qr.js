/* ============================================================
 * LiveHub · 轻量级零依赖 QR Code 编码器（ISO/IEC 18004 Byte Mode, EC-M）
 * 用于本地直接绘制 B站官方扫码登录二维码，qrcode_key 不经过任何第三方服务。
 * 支持 Version 1 ~ 10（最多 213 UTF-8 字节）。
 * ============================================================ */

(function (global) {
  'use strict';

  // EC Level M (format bits = 00): [version, totalDataBytes, ecBytesPerBlock, groups: [[blocks, dataBytes], ...], alignCenters]
  var VERSIONS_M = [
    null,
    [1, 16, 10, [[1, 16]], []],
    [2, 28, 16, [[1, 28]], [6, 18]],
    [3, 44, 26, [[1, 44]], [6, 22]],
    [4, 64, 18, [[2, 32]], [6, 26]],
    [5, 86, 24, [[2, 43]], [6, 30]],
    [6, 108, 16, [[4, 27]], [6, 34]],
    [7, 124, 18, [[4, 31]], [6, 22, 38]],
    [8, 154, 22, [[2, 38], [2, 39]], [6, 24, 42]],
    [9, 182, 22, [[3, 36], [2, 37]], [6, 26, 46]],
    [10, 216, 26, [[4, 43], [1, 44]], [6, 28, 50]]
  ];

  // GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
  var GF_EXP = new Uint8Array(512);
  var GF_LOG = new Uint8Array(256);
  (function initGalois() {
    var x = 1;
    for (var i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (var j = 255; j < 512; j++) GF_EXP[j] = GF_EXP[j - 255];
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    var poly = [1];
    for (var i = 0; i < degree; i++) {
      var next = new Array(poly.length + 1).fill(0);
      var factor = GF_EXP[i];
      for (var j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsComputeEc(data, ecCount) {
    var gen = rsGeneratorPoly(ecCount);
    var res = new Uint8Array(ecCount);
    for (var i = 0; i < data.length; i++) {
      var factor = data[i] ^ res[0];
      for (var j = 0; j < ecCount - 1; j++) res[j] = res[j + 1];
      res[ecCount - 1] = 0;
      if (factor !== 0) {
        for (var k = 0; k < ecCount; k++) {
          res[k] ^= gfMul(gen[k + 1], factor);
        }
      }
    }
    return res;
  }

  function utf8Bytes(str) {
    var s = String(str || '');
    if (typeof TextEncoder !== 'undefined') return Array.from(new TextEncoder().encode(s));
    var out = [];
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) {
        out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      } else {
        out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    return out;
  }

  function pickVersion(byteLen) {
    for (var v = 1; v < VERSIONS_M.length; v++) {
      var countBits = v <= 9 ? 8 : 16;
      var capacityBits = VERSIONS_M[v][1] * 8;
      if (4 + countBits + byteLen * 8 <= capacityBits) return v;
    }
    throw new Error('二维码内容过长（超出 Version 10 容量）');
  }

  function buildCodewords(bytes, version) {
    var spec = VERSIONS_M[version];
    var totalDataBytes = spec[1];
    var ecBytes = spec[2];
    var groups = spec[3];

    var bits = [];
    function pushBits(val, len) {
      for (var i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    }

    // Byte mode indicator (0100) + length
    pushBits(0x4, 4);
    pushBits(bytes.length, version <= 9 ? 8 : 16);
    for (var i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);

    var totalBits = totalDataBytes * 8;
    var terminator = Math.min(4, totalBits - bits.length);
    pushBits(0, terminator);
    while (bits.length % 8 !== 0) bits.push(0);

    var data = [];
    for (var b = 0; b < bits.length; b += 8) {
      var byteVal = 0;
      for (var k = 0; k < 8; k++) byteVal = (byteVal << 1) | bits[b + k];
      data.push(byteVal);
    }
    var padToggle = 0;
    while (data.length < totalDataBytes) {
      data.push(padToggle === 0 ? 0xec : 0x11);
      padToggle ^= 1;
    }

    var blocks = [];
    var ecBlocks = [];
    var offset = 0;
    var maxDataLen = 0;
    for (var g = 0; g < groups.length; g++) {
      var count = groups[g][0];
      var len = groups[g][1];
      if (len > maxDataLen) maxDataLen = len;
      for (var c = 0; c < count; c++) {
        var slice = data.slice(offset, offset + len);
        offset += len;
        blocks.push(slice);
        ecBlocks.push(rsComputeEc(slice, ecBytes));
      }
    }

    var interleaved = [];
    for (var dIdx = 0; dIdx < maxDataLen; dIdx++) {
      for (var bIdx = 0; bIdx < blocks.length; bIdx++) {
        if (dIdx < blocks[bIdx].length) interleaved.push(blocks[bIdx][dIdx]);
      }
    }
    for (var eIdx = 0; eIdx < ecBytes; eIdx++) {
      for (var ebIdx = 0; ebIdx < ecBlocks.length; ebIdx++) {
        interleaved.push(ecBlocks[ebIdx][eIdx]);
      }
    }
    return interleaved;
  }

  function bchFormatBits(mask) {
    // EC Level M = 00
    var data = mask & 7;
    var rem = data << 10;
    for (var i = 4; i >= 0; i--) {
      if ((rem >>> (i + 10)) & 1) rem ^= 0x537 << i;
    }
    return ((data << 10) | rem) ^ 0x5412;
  }

  function bchVersionBits(version) {
    var rem = version << 12;
    for (var i = 5; i >= 0; i--) {
      if ((rem >>> (i + 12)) & 1) rem ^= 0x1f25 << i;
    }
    return (version << 12) | rem;
  }

  function maskBit(mask, r, c) {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2 + (r * c) % 3) === 0;
      case 6: return (((r * c) % 2 + (r * c) % 3) % 2) === 0;
      case 7: return (((r + c) % 2 + (r * c) % 3) % 2) === 0;
      default: return false;
    }
  }

  function createMatrix(version, codewords, mask) {
    var size = version * 4 + 17;
    var grid = [];
    var func = [];
    for (var i = 0; i < size; i++) {
      grid.push(new Uint8Array(size));
      func.push(new Uint8Array(size));
    }

    function setFunc(r, c, dark) {
      if (r < 0 || c < 0 || r >= size || c >= size) return;
      grid[r][c] = dark ? 1 : 0;
      func[r][c] = 1;
    }

    function drawFinder(top, left) {
      for (var dr = -1; dr <= 7; dr++) {
        for (var dc = -1; dc <= 7; dc++) {
          var r = top + dr;
          var c = left + dc;
          if (r < 0 || c < 0 || r >= size || c >= size) continue;
          var dark = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 &&
            (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
          setFunc(r, c, dark);
        }
      }
    }

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Timing patterns
    for (var t = 8; t < size - 8; t++) {
      setFunc(6, t, t % 2 === 0);
      setFunc(t, 6, t % 2 === 0);
    }

    // Alignment patterns (skip only the 3 finder corners; timing pattern is overwritten)
    var centers = VERSIONS_M[version][4];
    var lastCenter = centers.length - 1;
    for (var ai = 0; ai < centers.length; ai++) {
      for (var aj = 0; aj < centers.length; aj++) {
        if ((ai === 0 && aj === 0) || (ai === 0 && aj === lastCenter) || (ai === lastCenter && aj === 0)) continue;
        var cr = centers[ai];
        var cc = centers[aj];
        for (var dr = -2; dr <= 2; dr++) {
          for (var dc = -2; dc <= 2; dc++) {
            var d = Math.max(Math.abs(dr), Math.abs(dc));
            setFunc(cr + dr, cc + dc, d !== 1);
          }
        }
      }
    }

    // Reserve format areas + dark module
    var fmt = bchFormatBits(mask);
    for (var f = 0; f <= 5; f++) setFunc(8, f, (fmt >>> (14 - f)) & 1);
    setFunc(8, 7, (fmt >>> 8) & 1);
    setFunc(8, 8, (fmt >>> 7) & 1);
    setFunc(7, 8, (fmt >>> 6) & 1);
    for (var f2 = 9; f2 < 15; f2++) setFunc(14 - f2, 8, (fmt >>> (14 - f2)) & 1);

    for (var f3 = 0; f3 < 8; f3++) setFunc(8, size - 1 - f3, (fmt >>> f3) & 1);
    for (var f4 = 0; f4 < 7; f4++) setFunc(size - 1 - f4, 8, (fmt >>> (14 - f4)) & 1);
    setFunc(size - 8, 8, true);

    // Version info for Version >= 7
    if (version >= 7) {
      var vbits = bchVersionBits(version);
      for (var vb = 0; vb < 18; vb++) {
        var bit = (vbits >>> vb) & 1;
        var a = Math.floor(vb / 3);
        var b = size - 11 + (vb % 3);
        setFunc(a, b, bit);
        setFunc(b, a, bit);
      }
    }

    // Place data bits in upward/downward 2-column zigzag
    var bitIdx = 0;
    var totalBits = codewords.length * 8;
    var upward = true;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (var step = 0; step < size; step++) {
        var r = upward ? (size - 1 - step) : step;
        for (var dx = 0; dx < 2; dx++) {
          var c = right - dx;
          if (func[r][c]) continue;
          var rawBit = 0;
          if (bitIdx < totalBits) {
            rawBit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
            bitIdx++;
          }
          grid[r][c] = rawBit ^ (maskBit(mask, r, c) ? 1 : 0);
        }
      }
      upward = !upward;
    }

    return { size: size, version: version, modules: grid };
  }

  function penaltyScore(grid) {
    var n = grid.length;
    var score = 0;
    // Rule 1: adjacent runs >= 5
    for (var r = 0; r < n; r++) {
      var runR = 1;
      var runC = 1;
      for (var c = 1; c < n; c++) {
        if (grid[r][c] === grid[r][c - 1]) runR++;
        else { if (runR >= 5) score += 3 + (runR - 5); runR = 1; }
        if (grid[c][r] === grid[c - 1][r]) runC++;
        else { if (runC >= 5) score += 3 + (runC - 5); runC = 1; }
      }
      if (runR >= 5) score += 3 + (runR - 5);
      if (runC >= 5) score += 3 + (runC - 5);
    }
    // Rule 2: 2x2 blocks
    for (var r2 = 0; r2 < n - 1; r2++) {
      for (var c2 = 0; c2 < n - 1; c2++) {
        var v = grid[r2][c2];
        if (v === grid[r2][c2 + 1] && v === grid[r2 + 1][c2] && v === grid[r2 + 1][c2 + 1]) score += 3;
      }
    }
    // Rule 4: dark/light balance
    var dark = 0;
    for (var r4 = 0; r4 < n; r4++) {
      for (var c4 = 0; c4 < n; c4++) if (grid[r4][c4]) dark++;
    }
    var ratio = Math.abs(Math.round((dark * 100) / (n * n)) - 50);
    score += Math.floor(ratio / 5) * 10;
    return score;
  }

  function encode(text) {
    var bytes = utf8Bytes(text);
    var version = pickVersion(bytes.length);
    var codewords = buildCodewords(bytes, version);
    var best = null;
    var bestScore = Infinity;
    for (var mask = 0; mask < 8; mask++) {
      var cand = createMatrix(version, codewords, mask);
      var s = penaltyScore(cand.modules);
      if (s < bestScore) {
        bestScore = s;
        best = cand;
      }
    }
    return best;
  }

  function renderToCanvas(canvas, text, opts) {
    if (!canvas || typeof canvas.getContext !== 'function') return null;
    var qr = encode(text);
    var quiet = (opts && opts.quiet != null) ? opts.quiet : 3;
    var targetSize = (opts && opts.size) || 184;
    var totalMods = qr.size + quiet * 2;
    var scale = Math.max(2, Math.floor(targetSize / totalMods));
    var px = totalMods * scale;
    canvas.width = px;
    canvas.height = px;
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, px, px);
    ctx.fillStyle = '#11141c';
    for (var r = 0; r < qr.size; r++) {
      for (var c = 0; c < qr.size; c++) {
        if (qr.modules[r][c]) {
          ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
        }
      }
    }
    return qr;
  }

  var api = {
    encode: encode,
    renderToCanvas: renderToCanvas,
    _bchFormatBits: bchFormatBits,
    _bchVersionBits: bchVersionBits
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (global) global.LiveHubQR = api;
})(typeof window !== 'undefined' ? window : globalThis);
