/* Android WebView：双帧运动估计、运动补偿插帧与时域超分。只在用户选中增强档位时上传视频。 */
(function (root) {
  'use strict';

  const vertex = `#version 300 es
    out vec2 uv;
    void main() {
      uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
      gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
    }`;
  const common = `#version 300 es
    precision highp float;
    in vec2 uv;
    out vec4 color;
    uniform sampler2D older, newer;
    uniform vec2 px;
    float luma(vec3 c) { return dot(c, vec3(.2126,.7152,.0722)); }
  `;

  // 按档位每 6/8/12 像素由粗到细搜索运动矢量。矢量指向时间中点两侧，精度为半像素。
  const estimate = common + `
    float cost(vec2 v) {
      float e = 0.0;
      for (int i=0; i<4; ++i) {
        vec2 p = uv + (vec2(i & 1, i >> 1) * 4.0 - 2.0) * px;
        e += abs(luma(texture(older,p-v*px).rgb - texture(newer,p+v*px).rgb));
      }
      return e + .002 * length(v);
    }
    void main() {
      vec2 best = vec2(0.0);
      float err = cost(best);
      if (err > .025) {
        float stepSize = 4.0;
        for (int k=0; k<4; ++k) {
          vec2 base = best;
          for (int i=0; i<8; ++i) {
            vec2 v = base + stepSize * (vec2(i%3,i/3) - 1.0);
            if (i == 4) v = base + stepSize;
            float e = cost(v);
            if (e < err) { err = e; best = v; }
          }
          stepSize *= .5;
        }
      }
      color = vec4((best*16.0+128.0)/255.0, 1.0-smoothstep(.08,.45,err), 1.0);
    }`;

  const reconstruct = common + `
    uniform sampler2D motion;
    uniform bool middle, upscale, history, anime;
    uniform float phase;
    // 用源像素网格上的四个样本估算局部边缘，沿变化较小的对角线重建亚像素。
    vec3 spatial(sampler2D src, vec2 p) {
      vec2 grid = p/px - .5;
      vec2 f = fract(grid);
      vec2 q = (floor(grid)+.5)*px;
      vec3 a = texture(src,q).rgb;
      vec3 b = texture(src,q+vec2(px.x,0)).rgb;
      vec3 c = texture(src,q+vec2(0,px.y)).rgb;
      vec3 d = texture(src,q+px).rgb;
      vec3 bilinear = mix(mix(a,b,f.x),mix(c,d,f.x),f.y);
      float ad = abs(luma(a-d)), bc = abs(luma(b-c));
      float strength = smoothstep(.02,.18,abs(ad-bc));
      vec3 diag = ad < bc ? mix(a,d,(f.x+f.y)*.5) : mix(c,b,(f.x+1.-f.y)*.5);
      float center = 4.0*min(f.x,1.-f.x)*min(f.y,1.-f.y);
      vec3 edge = mix(bilinear,diag,strength*center*(anime ? 1.0 : .8));
      // 限制局部对比度增强幅度，避免高反差文字边缘过冲。
      vec3 lo = min(min(a,b),min(c,d)), hi = max(max(a,b),max(c,d));
      return clamp(edge + .14*strength*(edge-(a+b+c+d)*.25),lo,hi);
    }
    void main() {
      vec3 m = texture(motion,uv).rgb;
      vec2 v = (m.xy*255.0-128.0)/16.0*px;
      vec3 rgb;
      if (middle) {
        vec2 pa = uv-2.0*phase*v, pb = uv+2.0*(1.0-phase)*v;
        vec3 a = upscale ? spatial(older,pa) : texture(older,pa).rgb;
        vec3 b = upscale ? spatial(newer,pb) : texture(newer,pb).rgb;
        vec3 stillA = texture(older,uv).rgb, stillB = texture(newer,uv).rgb;
        // 固定字幕和 HUD 不随镜头运动。遮挡、切镜区只选较近的一帧。
        float mismatch = max(abs(luma(a-b)), .45*length(a-b));
        float trust = m.z*(1.0-smoothstep(.05,.19,mismatch));
        trust *= smoothstep(.008,.055,length(stillA-stillB));
        rgb = mix(phase <= .5 ? stillA : stillB,mix(a,b,phase),trust);
      } else if (upscale) {
        rgb = spatial(newer,uv);
        if (history) {
          // 将前帧投影到新帧的高分辨率网格，按匹配置信度融合亚像素信息。
          vec3 prev = texture(older,uv-2.0*v).rgb;
          float diff = abs(luma(prev-rgb));
          float weight = .35*m.z*(1.0-smoothstep(.015,.09,diff));
          rgb = mix(rgb,prev,weight);
        }
      } else rgb = texture(newer,uv).rgb;
      color = vec4(rgb,1.);
    }`;

  function program(gl, fragment) {
    const p = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, source);
      gl.compileShader(s);
      gl.attachShader(p, s);
      gl.deleteShader(s);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      const message = gl.getProgramInfoLog(p);
      gl.deleteProgram(p);
      throw Error(message || '着色器编译失败');
    }
    gl.useProgram(p);
    const uniforms = {};
    for (const key of ['older', 'newer', 'motion', 'px', 'phase', 'middle', 'history', 'upscale', 'anime']) {
      uniforms[key] = gl.getUniformLocation(p, key);
    }
    ['older', 'newer', 'motion'].forEach((key, i) => gl.uniform1i(uniforms[key], i));
    return { p, ...uniforms };
  }

  function modes(profile) {
    return {
      upscale: ['quality', 'anime', 'ultra'].includes(profile),
      interpolate: profile === 'smooth' || profile === 'ultra'
    };
  }

  // 保留用户目标，只降低本次运行的开销。去重后每一步都改变渲染参数。
  function tiers(profile, scale, motion) {
    const m = modes(profile);
    const list = [];
    function add(p, s, v) {
      const last = list[list.length - 1];
      if (!last || last.profile !== p || last.scale !== s || last.motion !== v)
        list.push({ profile: p, scale: s, motion: v });
    }
    add(profile, scale, motion);
    if (m.upscale || m.interpolate) {
      const cap = scale === 'auto' ? 'auto' : String(Math.min(1.5, Number(scale)));
      const mid = m.interpolate && motion === 'fine' ? 'standard' : motion;
      add(profile, m.upscale ? cap : scale, mid);
      add(profile, m.upscale && scale !== 'auto' ? '1.25' : scale, m.interpolate ? 'eco' : motion);
      if (m.upscale && m.interpolate) add('smooth', 'auto', 'eco');
    }
    add('low', 'auto', 'eco');
    return list;
  }

  class MobileRenderer {
    constructor(video, canvas) {
      this.video = video;
      this.canvas = canvas;
      this.frame = this.frame.bind(this);
      canvas.addEventListener('webglcontextlost', e => {
        e.preventDefault();
        this.gl = null;
        this.fail('GPU 上下文丢失');
      });
      canvas.addEventListener('webglcontextrestored', () => this.start(this.profile, this.scale, this.motion));
      this.stop();
    }

    init() {
      const gl = this.canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false });
      if (!gl) throw Error('WebGL2 不可用');
      this.search = program(gl, estimate);
      this.output = program(gl, reconstruct);
      this.fbo = gl.createFramebuffer();
      this.gl = gl;
    }

    releaseFrames() {
      if (this.gl && this.textures) this.textures.forEach(t => this.gl.deleteTexture(t));
      this.textures = null;
      this.lastMedia = null;
      this.uploaded = false;
    }

    resize(width, height, dpr) {
      if (!(width > 0 && height > 0)) return;
      this.viewport = [Math.round(width*dpr), Math.round(height*dpr)];
      if (this.textures && this.scale === 'auto') this.resizeOutput(this.w, this.h);
    }

    allocate(w, h) {
      const gl = this.gl;
      this.releaseFrames();
      this.w = w;
      this.h = h;
      const block = !this.interpolate ? 8 : this.motion === 'eco' ? 12 : this.motion === 'fine' ? 6 : 8;
      this.mw = Math.ceil(w / block);
      this.mh = Math.ceil(h / block);
      this.textures = [0, 1, 2].map(i => {
        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, i === 2 ? this.mw : w, i === 2 ? this.mh : h);
        return tex;
      });
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.textures[2], 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw Error('运动缓冲不可用');
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this.resizeOutput(w, h);
    }

    resizeOutput(w, h) {
      const auto = this.scale === 'auto';
      const fit = auto && this.viewport ? Math.min(this.viewport[0]/w, this.viewport[1]/h) : 2;
      const scale = this.upscale ? Math.max(1, Math.min(2, auto ? fit : Number(this.scale),
        (auto ? 3200 : 3840) / Math.max(w,h), (auto ? 1800 : 2160) / Math.min(w,h))) : 1;
      const outW = Math.round(w * scale), outH = Math.round(h * scale);
      if (this.canvas.width !== outW) this.canvas.width = outW;
      if (this.canvas.height !== outH) this.canvas.height = outH;
      this.stats.scale = outW / w;
      this.stats.size = scale > 1 ? this.canvas.width + ' × ' + this.canvas.height : '';
    }

    stop() {
      if (this.id != null) this.video.cancelVideoFrameCallback(this.id);
      if (this.raf != null) cancelAnimationFrame(this.raf);
      if (this.probe != null) cancelAnimationFrame(this.probe);
      this.id = this.raf = this.probe = null;
      this.nextProbe = 0;
      this.tripleActive = false;
      this.cleanFrames = this.lateFrames = this.tripleAfter = 0;
      this.pending = 0;
      this.profile = '';
      this.releaseFrames();
      this.canvas.parentElement.classList.remove('mobile-rendering');
      this.stats = { skipped: 0, scheduled: 0, count: 0, generated: 0, fps: 0, size: '', error: '', active: false };
    }

    fail(reason) {
      const profile = this.profile;
      this.stop();
      this.profile = profile;
      this.stats.error = reason;
    }

    start(profile, scale = 'auto', motion = 'standard') {
      if (profile === this.profile && scale === this.scale && motion === this.motion && this.id != null) return;
      this.scale = scale;
      this.motion = motion;
      this.stop();
      Object.assign(this, modes(profile));
      if (!this.upscale && !this.interpolate) return;
      this.profile = profile;
      try {
        if (!this.video.requestVideoFrameCallback) throw Error('缺少视频帧回调');
        if (!this.gl) this.init();
        this.sampleAt = performance.now();
        this.id = this.video.requestVideoFrameCallback(this.frame);
      } catch (err) { this.fail(err.message); }
    }

    // 短时采样 WebView 的回调间隔。刷新率可能随省电模式和横竖屏变化。
    probeRefresh(now) {
      if (this.probe != null || now < this.nextProbe || !root.requestAnimationFrame) return;
      this.nextProbe = now + 5000;
      const intervals = [];
      let last;
      const sample = ts => {
        if (last != null) intervals.push(ts-last);
        last = ts;
        if (intervals.length < 10) this.probe = requestAnimationFrame(sample);
        else {
          this.probe = null;
          const median = intervals.sort((a,b) => a-b)[4];
          if (median > 4 && median < 45) this.stats.hz = Math.round(1000 / median);
        }
      };
      this.probe = requestAnimationFrame(sample);
    }

    draw(phase) {
      const middle = phase > 0 && phase < 1;
      const gl = this.gl, out = this.output;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.useProgram(out.p);
      gl.uniform2f(out.px, 1/this.w, 1/this.h);
      gl.uniform1i(out.middle, middle);
      gl.uniform1f(out.phase, phase);
      gl.uniform1i(out.history, this.history);
      gl.uniform1i(out.upscale, !!this.stats.size);
      gl.uniform1i(out.anime, this.profile === 'anime');
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      this.stats.count++;
      if (middle) this.stats.generated++;
    }

    frame(now, meta) {
      const gl = this.gl, video = this.video, stats = this.stats;
      try {
        this.id = video.requestVideoFrameCallback(this.frame);
        const late = this.raf != null;
        if (late) {
          cancelAnimationFrame(this.raf);
          stats.skipped += this.pending;
          this.pending = 0;
        }
        this.raf = null;
        const w = video.videoWidth, h = video.videoHeight;
        if (!w || !h || document.hidden || video.seeking) { this.lastMedia = null; return; }
        if (!this.textures || w !== this.w || h !== this.h) this.allocate(w,h);
        const dt = meta.mediaTime - this.lastMedia;
        this.history = this.lastMedia != null && dt > 0 && dt < .085 && meta.presentedFrames === this.lastPresented + 1;
        this.lastMedia = meta.mediaTime;
        this.lastPresented = meta.presentedFrames;
        this.probeRefresh(now);
        const period = dt * 1000;
        const hz = stats.hz || 60;
        const eligible = this.interpolate && this.history && dt >= .024 && dt <= .045;
        // 先证明双倍输出稳定，再尝试三倍。连续失约则冷却 30 秒，避免来回切换。
        if (late) {
          this.cleanFrames = 0;
          if (++this.lateFrames >= 2) this.tripleAfter = now + 30000;
        } else if (eligible) {
          this.cleanFrames++;
          if (this.cleanFrames >= 30) this.lateFrames = 0;
        }
        const triple = eligible && (this.cleanFrames >= 90 || this.tripleActive) && now >= this.tripleAfter && this.motion !== 'eco' && hz >= 84 && hz <= 96 && Math.abs(dt*hz - 3) < .16;
        this.tripleActive = triple;
        const steps = eligible && this.uploaded && !late && dt*hz >= 1.85 ? (triple ? 3 : 2) : 1;
        const interpolate = steps > 1;
        stats.highFps = this.history && dt < .024;
        // 不放大且无可补的高帧率源时保留直出，省去每帧 RGBA 上传。
        if (!stats.size && (!this.interpolate || stats.highFps)) {
          if (stats.active) this.canvas.parentElement.classList.remove('mobile-rendering');
          stats.active = false;
          stats.fps = stats.count = 0;
          this.sampleAt = now;
          this.uploaded = false;
          return;
        }
        if (!this.uploaded) this.history = false;
        this.uploaded = true;
        const t = this.textures;
        [t[0], t[1]] = [t[1], t[0]];
        for (let i = 0; i < 3; i++) {
          gl.activeTexture(gl.TEXTURE0 + i);
          gl.bindTexture(gl.TEXTURE_2D, t[i]);
        }
        gl.activeTexture(gl.TEXTURE1);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, video);
        if (this.history && (stats.size || interpolate)) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
          gl.viewport(0, 0, this.mw, this.mh);
          gl.useProgram(this.search.p);
          gl.uniform2f(this.search.px, 1/w, 1/h);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
        stats.scheduled += steps;
        this.draw(1 / steps);
        if (!stats.active) {
          if (gl.getError() !== gl.NO_ERROR) throw Error('视频帧上传失败');
          this.canvas.parentElement.classList.add('mobile-rendering');
          stats.active = true;
        }
        if (interpolate) {
          // 以最近的刷新点呈现，晚到时跳过中间帧，优先保留原帧。
          let index = 1;
          this.pending = steps - 1;
          const present = ts => {
            const elapsed = ts - now;
            if (elapsed >= period * index / steps - 450 / hz) {
              if (index === 1 && steps === 3 && elapsed >= period * 2 / steps - 450 / hz) {
                index++;
                stats.skipped++;
              }
              this.draw(++index / steps);
              this.pending = steps - index;
            }
            this.raf = index < steps ? requestAnimationFrame(present) : null;
          };
          this.raf = requestAnimationFrame(present);
        }
        const elapsed = now - this.sampleAt;
        if (elapsed >= 1000) {
          stats.fps = Math.round(stats.count * 1000 / elapsed);
          stats.count = 0;
          this.sampleAt = now;
        }
      } catch (err) { this.fail(err.message); }
    }
  }
  MobileRenderer.modes = modes;
  MobileRenderer.tiers = tiers;
  root.MobileRenderer = MobileRenderer;
})(window);
