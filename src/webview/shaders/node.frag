#version 300 es
precision highp float;

in vec2 v_local;
in vec4 v_fill;
in float v_brightness;
in float v_strokePx;
in float v_radiusPx;

out vec4 fragColor;

void main() {
  // Signed distance to the circle edge, in local units where 1.0 is the radius.
  // Evaluating it analytically rather than sampling a texture is what keeps the edge
  // exact at any zoom level, which is the whole point of an infinitely zoomable map.
  float d = length(v_local) - 1.0;
  float w = fwidth(d);
  float alpha = 1.0 - smoothstep(-w, w, d);
  if (alpha < 0.002) discard;

  vec3 color = v_fill.rgb * v_brightness;

  // Inner rim, drawn only when the node is big enough for it to read as an outline
  // rather than as noise.
  if (v_strokePx > 0.0 && v_radiusPx > 3.0) {
    float strokeLocal = v_strokePx / max(v_radiusPx, 0.001);
    float ring = smoothstep(-w, w, d + strokeLocal);
    color = mix(color, color * 1.9 + 0.06, ring * 0.9);
  }

  fragColor = vec4(color, alpha * v_fill.a);
}
