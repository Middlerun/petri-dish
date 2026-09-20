#version 300 es
precision highp float;

layout(location = 0) in vec2 a_quad;

// Per-instance. The radius is computed on the CPU so it can be given a screen-space
// floor: an open file is sub-pixel when the whole repository is in view, and a halo
// that scaled with it would vanish exactly when it is most needed.
layout(location = 1) in vec2 a_center;
layout(location = 2) in float a_radius;
layout(location = 3) in vec4 a_color;
layout(location = 4) in float a_boost;

uniform vec2 u_translate;
uniform float u_scale;
uniform vec2 u_viewport;

out vec2 v_local;
out vec4 v_color;
out float v_boost;

void main() {
  vec2 posPx = a_center * u_scale + u_translate + a_quad * (a_radius * u_scale);
  vec2 clip = (posPx / u_viewport) * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_local = a_quad;
  v_color = a_color;
  v_boost = a_boost;
}
