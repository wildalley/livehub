#version 300 es
  precision highp float;
  in vec2 uv;
  out vec4 color;
  uniform highp sampler2D older, newer;
  uniform vec2 px;
  float luma(vec3 c) { return dot(c, vec3(.2126,.7152,.0722)); }

  uniform highp sampler2D motion;
  uniform bool middle, upscale, history, anime;
  const float phase = .5;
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
      // 静止区和不可靠运动都沿用原帧的空间重建，避免字幕每隔一帧变软。
      vec3 stillA = texture(older,uv).rgb, stillB = texture(newer,uv).rgb;
      vec3 base = upscale ? spatial(older,uv) : stillA;
      float change = length(stillA-stillB);
      rgb = base;
      if (change > .012 && m.z > .05) {
        vec3 a = upscale ? spatial(older,uv-v) : texture(older,uv-v).rgb;
        vec3 b = upscale ? spatial(newer,uv+v) : texture(newer,uv+v).rgb;
        float mismatch = max(abs(luma(a-b)), .55*length(a-b));
        float trust = m.z*(1.0-smoothstep(.035,.15,mismatch));
        trust *= smoothstep(.012,.065,change);
        // 匹配后差异没有减小，通常是遮挡或运动块跨越了物体边缘。
        trust *= 1.0-smoothstep(.45,1.,length(a-b)/max(change,.04));
        rgb = mix(base,mix(a,b,phase),trust);
      }
    } else if (upscale) {
    rgb = spatial(newer,uv);
    if (history) {
      // 将前帧投影到新帧的高分辨率网格，按匹配置信度融合亚像素信息。
      vec3 prev = texture(older,uv-2.0*v).rgb;
      float diff = max(abs(luma(prev-rgb)), .55*length(prev-rgb));
      float weight = .24*m.z*(1.0-smoothstep(.012,.065,diff));
      rgb = mix(rgb,prev,weight);
    }
    } else rgb = texture(newer,uv).rgb;
    color = vec4(rgb,1.);
  }
