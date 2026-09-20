#version 300 es
precision highp float;

in vec2 v_local;
in vec4 v_color;
in float v_boost;

out vec4 fragColor;

void main() {
  float d = length(v_local);
  if (d >= 1.0) discard;

  // Two terms doing different jobs: a gentle power that carries light well out towards
  // the rim, and a steeper one that concentrates a little extra at the centre so the
  // file can still be located precisely. A single term gives either a flat disc or an
  // invisible smudge.
  //
  // The split between the two decides how the light is distributed. Weight towards the
  // shoulder and it spreads into a broad wash; weight towards the core and it
  // concentrates into a point. The sum is held just under 1 either way, because past
  // that the centre clips flat against the framebuffer and stops reading as light.
  float t = 1.0 - d;
  float halo = pow(t, 1.8);
  float core = pow(t, 4.0);

  // The focused file's halo adds a sharp spike that pushes only the very middle past 1,
  // so it clips to a small solid white core that no ordinary halo can reach. Scaling the
  // whole profile instead clips a broad band and the core spreads into a disc. The spike
  // is not scaled by the colour's alpha, so that alpha can hold the shoulder down without
  // dimming the core.
  float spike = pow(t, 32.0);
  float intensity = clamp((halo * 0.48 + core * 0.45) * v_color.a + spike * v_boost, 0.0, 1.0);

  // Premultiplied. Ordinary halos go into the glow field, which is combined with max
  // rather than sum, so this is the brightness one file produces regardless of how many
  // others overlap it. The focused file's is painted over the top instead.
  fragColor = vec4(v_color.rgb * intensity, intensity);
}
