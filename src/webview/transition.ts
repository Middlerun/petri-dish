/**
 * Easing the map from one layout to the next, when files change.
 *
 * The layout is built to barely move, but a move of a few percent still reads as a jump
 * when it happens between one frame and the next. Gliding each node from where it was to
 * where it is now makes the change visible for what it is: that directory grew a little,
 * that one made room for a new file.
 */

export interface Geometry {
  x: Float64Array;
  y: Float64Array;
  r: Float64Array;
}

/**
 * The similarity that carries old coordinates into the new tree's frame: whatever the view
 * is anchored on sits in the same place in both, so the first frame of the animation looks
 * exactly like the last frame before it. The whole map can grow or shift between layouts —
 * the root grows when anything is added — and the view is re-anchored on every update, so
 * without this the old layout would first jump to the new frame and only then animate.
 */
export interface FrameMap {
  /** The anchor's centre and radius in the old layout. */
  fromX: number;
  fromY: number;
  fromR: number;
  /** And in the new one. */
  toX: number;
  toY: number;
  toR: number;
}

/**
 * Where each node of the new layout starts from.
 *
 * A node that was there before starts where it was, carried into the new frame. A new node
 * starts at nothing, at the point inside its parent's starting circle that corresponds to
 * where it will end up — so it grows in place, and a child never starts outside its parent.
 * Nodes are visited parents first, as a packed tree orders them.
 *
 * Moving every node in a straight line between two layouts in which each child lies inside
 * its parent keeps each child inside its parent the whole way (by the triangle inequality),
 * so the culling and picking that rely on containment stay exact mid-animation.
 */
export function startingGeometry(
  to: Geometry,
  parent: Int32Array,
  /** The node's index in the old layout, or -1 if it is new. */
  previous: (node: number) => number,
  from: Geometry,
  frame: FrameMap,
): Geometry {
  const n = to.x.length;
  const out: Geometry = { x: new Float64Array(n), y: new Float64Array(n), r: new Float64Array(n) };
  const k = frame.fromR > 0 ? frame.toR / frame.fromR : 1;
  for (let i = 0; i < n; i++) {
    const old = previous(i);
    if (old >= 0) {
      out.x[i] = frame.toX + (from.x[old]! - frame.fromX) * k;
      out.y[i] = frame.toY + (from.y[old]! - frame.fromY) * k;
      out.r[i] = from.r[old]! * k;
      continue;
    }
    const p = parent[i]!;
    if (p < 0) {
      out.x[i] = to.x[i]!;
      out.y[i] = to.y[i]!;
      out.r[i] = to.r[i]!;
      continue;
    }
    const scale = to.r[p]! > 0 ? out.r[p]! / to.r[p]! : 0;
    out.x[i] = out.x[p]! + (to.x[i]! - to.x[p]!) * scale;
    out.y[i] = out.y[p]! + (to.y[i]! - to.y[p]!) * scale;
    out.r[i] = 0;
  }
  return out;
}

/**
 * Writes the geometry `t` of the way from one layout to the other, into `into`. At the end
 * it is the new layout exactly, not `from + (to − from)`, which can be off in the last bit.
 */
export function interpolate(from: Geometry, to: Geometry, t: number, into: Geometry): void {
  if (t >= 1) {
    into.x.set(to.x);
    into.y.set(to.y);
    into.r.set(to.r);
    return;
  }
  for (let i = 0; i < into.x.length; i++) {
    into.x[i] = from.x[i]! + (to.x[i]! - from.x[i]!) * t;
    into.y[i] = from.y[i]! + (to.y[i]! - from.y[i]!) * t;
    into.r[i] = from.r[i]! + (to.r[i]! - from.r[i]!) * t;
  }
}

/** Decelerating: quick to start moving, gentle to settle. */
export function easeOut(t: number): number {
  const u = 1 - Math.min(1, Math.max(0, t));
  return 1 - u * u * u;
}

/** The largest distance, in the new layout's world units, any node moves or grows by. */
export function largestChange(from: Geometry, to: Geometry): number {
  let worst = 0;
  for (let i = 0; i < to.x.length; i++) {
    worst = Math.max(
      worst,
      Math.abs(to.x[i]! - from.x[i]!),
      Math.abs(to.y[i]! - from.y[i]!),
      Math.abs(to.r[i]! - from.r[i]!),
    );
  }
  return worst;
}
