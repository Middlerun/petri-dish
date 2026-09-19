#version 300 es
precision highp float;

uniform sampler2D u_glow;
uniform float u_gain;

in vec2 v_uv;
out vec4 fragColor;

void main() {
  vec4 g = texture(u_glow, v_uv);
  if (g.a <= 0.002) discard;
  // The field is already premultiplied, so this is a single additive application of
  // light over the finished map.
  fragColor = vec4(g.rgb * u_gain, g.a * u_gain);
}
