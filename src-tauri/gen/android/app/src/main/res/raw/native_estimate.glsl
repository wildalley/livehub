#version 300 es
  precision highp float;
  in vec2 uv;
  out vec4 color;
  uniform sampler2D older, newer;
  uniform vec2 px;
  float luma(vec3 c) { return dot(c, vec3(.2126,.7152,.0722)); }

  uniform int rounds;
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
    float stepSize = rounds == 3 ? 2.0 : 4.0;
    for (int k=0; k<rounds; ++k) {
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
  }
