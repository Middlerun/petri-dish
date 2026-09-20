#version 300 es
precision highp float;

in vec2 v_local;
in vec4 v_fill;
in float v_brightness;
in float v_strokePx;
in float v_radiusPx;
in float v_patternScale;
flat in int v_shape;
flat in int v_pattern;

out vec4 fragColor;

// ---------------------------------------------------------------------------------------
// Shapes. Exact signed distance functions (after Inigo Quilez), in node-local coordinates
// where the node's circle is the unit circle and y points down the screen. Every shape is
// inscribed in that circle.
//
// These must match `src/shared/shapes.ts`, which evaluates the same functions on the CPU
// for picking, layout and the menu previews. The constants below are its literals.
// ---------------------------------------------------------------------------------------

float sdRoundBox(vec2 p, float half_, float corner) {
  vec2 q = abs(p) - vec2(half_ - corner);
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - corner;
}

float sdHexagon(vec2 p, float apothem) {
  const vec3 k = vec3(-0.866025404, 0.5, 0.577350269);
  p = abs(p);
  p -= 2.0 * min(dot(k.xy, p), 0.0) * k.xy;
  p -= vec2(clamp(p.x, -k.z * apothem, k.z * apothem), apothem);
  return length(p) * sign(p.y);
}

// Point at the top of the screen, flat side at the bottom.
float sdPentagon(vec2 p, float apothem) {
  const vec3 k = vec3(0.809016994, 0.587785252, 0.726542528);
  p.x = abs(p.x);
  p -= 2.0 * min(dot(vec2(-k.x, k.y), p), 0.0) * vec2(-k.x, k.y);
  p -= 2.0 * min(dot(vec2(k.x, k.y), p), 0.0) * vec2(k.x, k.y);
  p -= vec2(clamp(p.x, -apothem * k.z, apothem * k.z), apothem);
  return length(p) * sign(p.y);
}

// Flat sides top, bottom, left and right.
float sdOctagon(vec2 p, float apothem) {
  const vec3 k = vec3(-0.9238795325, 0.3826834323, 0.4142135623);
  p = abs(p);
  p -= 2.0 * min(dot(vec2(k.x, k.y), p), 0.0) * vec2(k.x, k.y);
  p -= 2.0 * min(dot(vec2(-k.x, k.y), p), 0.0) * vec2(-k.x, k.y);
  p -= vec2(clamp(p.x, -k.z * apothem, k.z * apothem), apothem);
  return length(p) * sign(p.y);
}

// The file page: PAGE in shapes.ts. A rectangle less its folded top-right corner.
const float PAGE_HALF_WIDTH = 0.5;
const float PAGE_TOP = -0.86;
const float PAGE_BOTTOM = 0.4;
const float PAGE_FOLD = 0.26;
// Open files are the bright ones at every zoom: zoomed out by their brightness, up close
// by their paper. A closed file's page is a light grey, and an open file's full white —
// brightening a page that was already white would show nothing.
const vec3 CLOSED_PAPER = vec3(0.74, 0.75, 0.77);
const vec3 OPEN_PAPER = vec3(0.97, 0.975, 0.98);
const float PAPER_FROM_PX = 24.0;
const float PAPER_TO_PX = 44.0;

float sdPage(vec2 p) {
  float hy = (PAGE_BOTTOM - PAGE_TOP) * 0.5;
  vec2 q = vec2(abs(p.x) - PAGE_HALF_WIDTH, abs(p.y - (PAGE_TOP + hy)) - hy);
  float box = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
  float cut = (p.x - (PAGE_HALF_WIDTH - PAGE_FOLD) - (p.y - PAGE_TOP)) * 0.70710678;
  return max(box, cut);
}

float shapeSdf(vec2 p) {
  if (v_shape == 1) return sdRoundBox(p, 0.787874, 0.275756);
  if (v_shape == 2) return sdPentagon(p, 0.809017);
  if (v_shape == 3) return sdHexagon(p, 0.866025);
  if (v_shape == 4) return sdOctagon(p, 0.923880);
  if (v_shape == 5) return sdPage(p); // files: FILE_SHAPE in shapes.ts
  return length(p) - 1.0;
}

// ---------------------------------------------------------------------------------------
// Textures. Procedural rather than sampled from images: an image either blurs or aliases
// at the extremes of zoom this map lives at, whereas these are evaluated exactly at every
// scale and cost nothing to ship. They are laid out in node-local space, so a pattern
// moves and scales with its directory and reads as part of it.
// ---------------------------------------------------------------------------------------

// Cycles across the node's radius at the default pattern scale.
const float PATTERN_FREQUENCY = 7.0;

// A file deleted but not yet committed: red diagonal stripes, set by the renderer rather
// than chosen from the menu. Must match `STRUCK_PATTERN` in Culler.ts.
const int STRUCK = 7;
const vec3 STRUCK_INK = vec3(0.86, 0.21, 0.2);
// Stripes across the file's radius: few enough to read as a strike-through, not a texture.
const float STRUCK_FREQUENCY = 2.5;
// A deleted file is drawn faint, so it reads as no longer there and its red name, drawn
// over it, stands out from the stripes.
const float STRUCK_OPACITY = 0.3;

// Antialiased coverage of a band of half-width `w` around distance zero.
float band(float d, float w) {
  float aa = fwidth(d);
  return 1.0 - smoothstep(w - aa, w + aa, d);
}

// Distance to the nearest line of a set of evenly spaced parallel lines.
float lines(float t) {
  return abs(fract(t + 0.5) - 0.5);
}

float patternInk(vec2 p, float freq) {
  vec2 q = p * freq;
  if (v_pattern == 1) return band(length(fract(q) - 0.5), 0.2);               // dots
  if (v_pattern == 2) return band(lines((q.x + q.y) * 0.70710678), 0.12);      // hatch
  if (v_pattern == 3) {                                                         // cross
    float a = lines((q.x + q.y) * 0.70710678);
    float b = lines((q.x - q.y) * 0.70710678);
    return band(min(a, b), 0.09);
  }
  if (v_pattern == 4) return band(lines(length(p) * freq), 0.14);              // rings
  if (v_pattern == 5) {                                                         // grid
    vec2 g = vec2(lines(q.x), lines(q.y));
    return band(min(g.x, g.y), 0.06);
  }
  if (v_pattern == 6) {                                                         // grain
    vec2 cell = floor(q * 2.0);
    float h = fract(sin(dot(cell, vec2(12.9898, 78.233))) * 43758.5453);
    return step(0.7, h) * 0.85;
  }
  return 0.0;
}

void main() {
  // Signed distance to the shape's edge, in local units where 1.0 is the radius.
  // Evaluating it analytically rather than sampling a texture is what keeps the edge
  // exact at any zoom level, which is the whole point of an infinitely zoomable map.
  float d = shapeSdf(v_local);
  float w = fwidth(d);
  float alpha = 1.0 - smoothstep(-w, w, d);
  if (alpha < 0.002) discard;

  vec3 fill = v_fill.rgb * v_brightness;

  if (v_shape == 5) {
    // A small file keeps its type colour, which is what reads at a distance. Once it is
    // big enough to carry its icon it turns into a light page, over the same range that
    // the icon fades in on the label layer (PAPER_FROM_PX and PAPER_TO_PX in Icons.ts).
    float paper = smoothstep(PAPER_FROM_PX, PAPER_TO_PX, v_radiusPx);
    // Open files are drawn with a brightness above 1; see `applyOpenFiles`.
    // Brightness below 1 is a search dimming what did not match; the paper dims with it.
    vec3 page = (v_brightness > 1.05 ? OPEN_PAPER : CLOSED_PAPER) * min(v_brightness, 1.0);
    fill = mix(fill, page, paper);

    // The folded-over corner, a shade darker: the triangle between the cut and the two
    // lines the fold's ends make across the page.
    float aa = fwidth(v_local.x);
    float flapX = smoothstep(-aa, aa, v_local.x - (PAGE_HALF_WIDTH - PAGE_FOLD));
    float flapY = smoothstep(-aa, aa, (PAGE_TOP + PAGE_FOLD) - v_local.y);
    fill = mix(fill, fill * 0.8, flapX * flapY * paper);

    // A fine darker edge, so a page still has an outline against a pale directory.
    float edge = smoothstep(-2.0 * w, -0.5 * w, d);
    fill = mix(fill, fill * 0.72, edge * paper);
  }

  vec3 color = fill;

  if (v_pattern == STRUCK) {
    vec2 q = v_local * STRUCK_FREQUENCY;
    float stripe = band(lines((q.x - q.y) * 0.70710678), 0.2);
    // Once the stripes are too fine to resolve they would alias, so the file fades to a
    // red tint instead, which still reads as deleted at a glance.
    float periodPx = v_radiusPx / STRUCK_FREQUENCY;
    float visibility = smoothstep(2.0, 5.0, periodPx);
    color = mix(fill, STRUCK_INK, mix(0.55, stripe * 0.9, visibility));
  } else if (v_pattern > 0) {
    float freq = PATTERN_FREQUENCY / max(v_patternScale, 0.01);
    // Pixels per pattern cycle. Once that falls to a few pixels the pattern can only
    // alias into moiré, so it fades to the plain fill instead. Grain's cells are half a
    // cycle, so it fades later.
    float periodPx = v_radiusPx / freq * (v_pattern == 6 ? 0.5 : 1.0);
    float visibility = smoothstep(3.0, 7.0, periodPx);
    if (visibility > 0.0) {
      // Ink goes lighter on a dark fill and darker on a light one, so the texture reads
      // whatever colour the directory is.
      float luma = dot(fill, vec3(0.2126, 0.7152, 0.0722));
      vec3 ink = luma < 0.4 ? mix(fill, vec3(1.0), 0.26) : mix(fill, vec3(0.0), 0.24);
      color = mix(fill, ink, patternInk(v_local, freq) * visibility);
    }
  }

  // Inner rim, drawn only when the node is big enough for it to read as an outline
  // rather than as noise.
  if (v_strokePx > 0.0 && v_radiusPx > 3.0) {
    float strokeLocal = v_strokePx / max(v_radiusPx, 0.001);
    float ring = smoothstep(-w, w, d + strokeLocal);
    color = mix(color, fill * 1.9 + 0.06, ring * 0.9);
  }

  float opacity = v_pattern == STRUCK ? STRUCK_OPACITY : 1.0;
  fragColor = vec4(color, alpha * v_fill.a * opacity);
}
