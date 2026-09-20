/**
 * Directory shapes and textures.
 *
 * Every shape is inscribed in the unit circle — its farthest point is at distance 1 from
 * the centre — so a shaped node still fits the circle the layout gave it, and circle-based
 * culling stays exact. What differs is the *inradius*: the largest circle centred inside
 * the shape, which is where the node's children go. The fewer sides a polygon has, the
 * smaller its inscribed circle: a pentagon's is 81% of its circumradius, an octagon's 92%.
 *
 * Coordinates are node-local with y pointing *down*, matching the screen and the shader.
 * The signed distance functions here must stay in step with `node.frag`, which evaluates
 * the same shapes on the GPU; they are ports of Inigo Quilez's exact 2D SDFs.
 */

export const SHAPES = ['circle', 'rounded', 'pentagon', 'hexagon', 'octagon'] as const;
export type Shape = (typeof SHAPES)[number];

export const PATTERNS = ['solid', 'dots', 'hatch', 'cross', 'rings', 'grid', 'grain'] as const;
export type Pattern = (typeof PATTERNS)[number];

export const SHAPE_LABELS: Record<Shape, string> = {
  circle: 'Circle',
  rounded: 'Rounded square',
  pentagon: 'Pentagon',
  hexagon: 'Hexagon',
  octagon: 'Octagon',
};

export const PATTERN_LABELS: Record<Pattern, string> = {
  solid: 'Solid',
  dots: 'Dots',
  hatch: 'Hatch',
  cross: 'Cross-hatch',
  rings: 'Rings',
  grid: 'Grid',
  grain: 'Grain',
};

export function shapeId(shape: Shape): number {
  return SHAPES.indexOf(shape);
}

export function patternId(pattern: Pattern): number {
  return PATTERNS.indexOf(pattern);
}

// Geometry constants, mirrored as literals in node.frag.
/** Rounded square: corner radius as a fraction of the half-width. */
const ROUNDED_CORNER_FRACTION = 0.35;
/** Half-width chosen so the corner arcs just touch the unit circle. */
export const ROUNDED_HALF = 1 / ((1 - ROUNDED_CORNER_FRACTION) * Math.SQRT2 + ROUNDED_CORNER_FRACTION);
export const ROUNDED_CORNER = ROUNDED_CORNER_FRACTION * ROUNDED_HALF;
/** Apothems (centre to middle of a side) for regular polygons with vertices on the unit circle. */
export const PENTAGON_APOTHEM = Math.cos(Math.PI / 5);
export const HEXAGON_APOTHEM = Math.cos(Math.PI / 6);
export const OCTAGON_APOTHEM = Math.cos(Math.PI / 8);

function sdRoundBox(x: number, y: number, half: number, corner: number): number {
  const qx = Math.abs(x) - half + corner;
  const qy = Math.abs(y) - half + corner;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - corner;
}

function sdHexagon(x: number, y: number, apothem: number): number {
  const kx = -Math.cos(Math.PI / 6);
  const ky = Math.sin(Math.PI / 6);
  const kz = Math.tan(Math.PI / 6);
  let px = Math.abs(x);
  let py = Math.abs(y);
  const d = 2 * Math.min(kx * px + ky * py, 0);
  px -= d * kx;
  py -= d * ky;
  px -= Math.min(Math.max(px, -kz * apothem), kz * apothem);
  py -= apothem;
  return Math.hypot(px, py) * Math.sign(py);
}

/** Regular pentagon with a point at the top of the screen and a flat side at the bottom. */
function sdPentagon(x: number, y: number, apothem: number): number {
  const kx = Math.cos(Math.PI / 5);
  const ky = Math.sin(Math.PI / 5);
  const kz = Math.tan(Math.PI / 5);
  let px = Math.abs(x);
  let py = y;
  let d = 2 * Math.min(-kx * px + ky * py, 0);
  px -= d * -kx;
  py -= d * ky;
  d = 2 * Math.min(kx * px + ky * py, 0);
  px -= d * kx;
  py -= d * ky;
  px -= Math.min(Math.max(px, -apothem * kz), apothem * kz);
  py -= apothem;
  return Math.hypot(px, py) * Math.sign(py);
}

/** Regular octagon with flat sides top, bottom, left and right. */
function sdOctagon(x: number, y: number, apothem: number): number {
  const kx = -Math.cos(Math.PI / 8);
  const ky = Math.sin(Math.PI / 8);
  const kz = Math.tan(Math.PI / 8);
  let px = Math.abs(x);
  let py = Math.abs(y);
  let d = 2 * Math.min(kx * px + ky * py, 0);
  px -= d * kx;
  py -= d * ky;
  d = 2 * Math.min(-kx * px + ky * py, 0);
  px -= d * -kx;
  py -= d * ky;
  px -= Math.min(Math.max(px, -kz * apothem), kz * apothem);
  py -= apothem;
  return Math.hypot(px, py) * Math.sign(py);
}

/** Signed distance from a node-local point to the shape's edge; negative inside. */
export function shapeSdf(id: number, x: number, y: number): number {
  switch (id) {
    case 1:
      return sdRoundBox(x, y, ROUNDED_HALF, ROUNDED_CORNER);
    case 2:
      return sdPentagon(x, y, PENTAGON_APOTHEM);
    case 3:
      return sdHexagon(x, y, HEXAGON_APOTHEM);
    case 4:
      return sdOctagon(x, y, OCTAGON_APOTHEM);
    default:
      return Math.hypot(x, y) - 1;
  }
}

/**
 * Largest circle, centred on the node, that fits inside each shape, as a fraction of
 * the node's radius. This is the room the node's children get.
 */
export const INRADIUS: readonly number[] = SHAPES.map((_, id) => -shapeSdf(id, 0, 0));

/**
 * Distance from the centre to the shape's edge along a direction, found by bisecting the
 * distance function. Every shape here is convex, so the ray crosses the edge exactly once.
 */
function edgeDistance(id: number, theta: number): number {
  const dx = Math.cos(theta);
  const dy = Math.sin(theta);
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (shapeSdf(id, dx * mid, dy * mid) <= 0) lo = mid;
    else hi = mid;
  }
  return lo;
}

/**
 * Each shape's area as a fraction of its circle's, integrated in polar form from the
 * same distance functions that draw it, so the two cannot disagree.
 */
export const AREA_FRACTION: readonly number[] = SHAPES.map((_, id) => {
  if (id === 0) return 1;
  const steps = 360;
  let sum = 0;
  for (let k = 0; k < steps; k++) {
    const r = edgeDistance(id, ((k + 0.5) / steps) * Math.PI * 2);
    sum += r * r;
  }
  // (1/2) ∮ r² dθ, divided by the unit circle's area π.
  return (0.5 * sum * ((Math.PI * 2) / steps)) / Math.PI;
});

/**
 * How much bigger than its contents' circle a node of this shape is laid out.
 *
 * Just enough that the visible shape has the same area as the circle it replaces, so a
 * shaped directory still looks as big as its contents are, next to its siblings. The
 * alternative — growing until the contents fit at full size — makes a shaped directory
 * look larger than its bytes warrant, and compounds through any nested shaped directories.
 * Instead the contents are scaled down slightly to fit the shape (`contentScale`), which
 * reads as nothing more than a zoom once you look inside.
 */
export function shapeGrowth(id: number): number {
  return 1 / Math.sqrt(AREA_FRACTION[id] ?? 1);
}

/** How much a shaped node's contents are scaled down to fit inside it. */
export function contentScale(id: number): number {
  return shapeGrowth(id) * (INRADIUS[id] ?? 1);
}
