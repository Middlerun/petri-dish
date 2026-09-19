#version 300 es
precision highp float;

// Per-vertex: a unit quad corner in [-1, 1].
layout(location = 0) in vec2 a_quad;

// Per-instance. Positions are relative to a camera anchor node rather than the world
// origin, which keeps float32 precise no matter how far in the camera is zoomed.
layout(location = 1) in vec2 a_center;
layout(location = 2) in float a_radius;
layout(location = 3) in vec4 a_fill;
layout(location = 4) in vec4 a_params; // x: unused, y: unused, z: brightness, w: strokePx

uniform vec2 u_translate;  // anchor-space origin, in pixels
uniform float u_scale;     // anchor units -> pixels
uniform vec2 u_viewport;   // device pixels

out vec2 v_local;
out vec4 v_fill;
out float v_brightness;
out float v_strokePx;
out float v_radiusPx;

void main() {
  float radiusPx = a_radius * u_scale;

  // Grow the quad by 1.5px so the antialiased edge is never clipped by the geometry.
  float pad = 1.5 / max(radiusPx, 0.001);
  vec2 local = a_quad * (1.0 + pad);

  vec2 posPx = a_center * u_scale + u_translate + local * radiusPx;
  vec2 clip = (posPx / u_viewport) * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);

  v_local = local;
  v_fill = a_fill;
  v_brightness = a_params.z;
  v_strokePx = a_params.w;
  v_radiusPx = radiusPx;
}
