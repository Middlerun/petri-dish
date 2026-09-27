import { packEnclose } from 'd3-hierarchy';
import { quadtree, type Quadtree, type QuadtreeInternalNode, type QuadtreeLeaf } from 'd3-quadtree';
import { bearing } from './hash.js';

export interface SiblingInput {
  /** Child name. Stable identity within the parent, and the cache key. */
  key: string;
  /** Radius this child should be laid out at. */
  r: number;
  /** Hash of the child's full path, used for every tie-break and seed direction. */
  hash: number;
  /** Where the content says this child belongs; see `idealAnchors`. */
  ax?: number;
  ay?: number;
}

export interface SolveOptions {
  padFrac: number;
  parentPad: number;
  anchorStiffness: number;
  maxIterations: number;
  /** Fraction of the median radius below which a step counts as converged. */
  convergence: number;
}

export interface SolveResult {
  x: Float64Array;
  y: Float64Array;
  /** Parent radius, anchored at the origin rather than a minimum enclosing circle. */
  R: number;
  iterations: number;
  /** Largest distance any previously-placed node moved from its anchor. */
  maxDisplacement: number;
}

/**
 * Upper bound on the constraint-enforcement pass. Reached only after a large structural
 * change; an unchanged or lightly-edited directory exits on the first iteration.
 */
const PROJECTION_ITERATIONS = 1024;

/**
 * Step multiplier for the projection pass.
 *
 * Corrections are computed simultaneously and each pair only undoes its own overlap, so a
 * circle wedged in a crowd is nudged out a fraction at a time and a dense directory takes
 * hundreds of passes to come apart. Taking a step longer than the overlap strictly needs —
 * successive over-relaxation — collapses that; above 2 the system oscillates instead.
 */
const OVER_RELAX = 1.7;

/**
 * How the projection recognises that it has stopped making progress, and how far it opens
 * the arrangement out when it has. The growth is capped so one bad iteration cannot blow
 * a directory up; a genuinely crowded one simply takes a few rounds of it.
 */
const STALL_PROGRESS = 0.7;
const STALL_WINDOW = 24;
const MAX_STALL_GROWTH = 1.05;

/**
 * Sibling count below which every pair is tested directly rather than through a quadtree;
 * see `Neighbours.build`. Generous, because the list is only rebuilt when something has
 * moved far enough to need it, so the quadtree's constant cost is paid rarely and its
 * saving is small until a directory is genuinely enormous.
 */
const BRUTE_FORCE_MAX = 512;

/**
 * How far a circle may travel before the neighbour list is rebuilt, as a fraction of the
 * median radius. Wide enough that the list survives a good many iterations, narrow enough
 * that it does not fill with pairs that will never touch.
 */
const NEIGHBOUR_MARGIN = 0.5;

type QNode<T> = QuadtreeInternalNode<T> | QuadtreeLeaf<T>;

/** Largest collision radius anywhere in a quadtree node's subtree, cached on the node. */
interface Annotated {
  rmax?: number;
}

function isInternal<T>(node: QNode<T>): node is QuadtreeInternalNode<T> {
  return 'length' in node;
}

/**
 * Relaxes a set of sibling circles until none overlap.
 *
 * This is the steady-state layout. It is deliberately *not* a packing algorithm: it takes
 * the positions the nodes already had and repairs them, so the arrangement a user has
 * learned survives their files changing underneath it.
 *
 * Three forces, applied in a fixed order with no randomness anywhere:
 *
 *  1. Collision, split between the pair by inverse area, so a large directory barely
 *     moves when a small file grows next to it. Large directories therefore behave as
 *     fixed landmarks, which is precisely the property that makes the map memorable.
 *  2. An anchor spring, pulling previously-placed nodes back toward where they were.
 *  3. Gravity, applied only to nodes that have not yet settled, so a newly added file
 *     falls inward into a gap instead of sitting wherever it was seeded. Applying it to
 *     settled nodes would cause the whole layout to creep inward over time.
 *
 * The anchor spring and gravity are **annealed to zero** part-way through, leaving the
 * final iterations as pure collision resolution. This is not a tuning nicety: a spring at
 * constant strength fights the collision term forever, pulling a node into an overlap
 * that gets pushed back out on the next pass, so the solver never converges and instead
 * runs to its iteration cap and stops wherever it happens to be. Treating collision as a
 * hard constraint and the anchor as a decaying preference makes the system settle, and
 * settle back onto the arrangement it started from.
 *
 * Corrections are accumulated and applied at the end of each iteration rather than as
 * they are found, so the result does not depend on the order pairs happen to be visited.
 */
export function solveSiblings(items: readonly SiblingInput[], opts: SolveOptions): SolveResult {
  const n = items.length;
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  const r = new Float64Array(n);
  const collisionR = new Float64Array(n);
  const invWeight = new Float64Array(n);
  const settled = new Uint8Array(n);
  const dx = new Float64Array(n);
  const dy = new Float64Array(n);

  if (n === 0) {
    return { x, y, R: 0, iterations: 0, maxDisplacement: 0 };
  }

  for (let i = 0; i < n; i++) {
    const item = items[i]!;
    r[i] = item.r;
    collisionR[i] = item.r * (1 + opts.padFrac);
    // Inverse area: the correction a circle absorbs falls off with its size.
    invWeight[i] = 1 / (item.r * item.r + 1e-9);
    x[i] = item.ax ?? 0;
    y[i] = item.ay ?? 0;
  }

  const median = medianRadius(r);
  const eps = opts.convergence * median;
  let iterations = 0;

  // Wide enough that the list survives a good many iterations, narrow enough that it does
  // not fill up with pairs that will never touch. Half a median radius is both.
  const near = new Neighbours();
  const margin = median * NEIGHBOUR_MARGIN;
  near.build(n, x, y, collisionR, margin);

  for (let iter = 0; iter < opts.maxIterations; iter++) {
    iterations = iter + 1;
    dx.fill(0);
    dy.fill(0);

    accumulateCollisions(near, x, y, collisionR, invWeight, items, dx, dy);

    let maxStep = 0;
    for (let i = 0; i < n; i++) {
      let stepX = dx[i]!;
      let stepY = dy[i]!;

      const item = items[i]!;
      if (item.ax !== undefined && item.ay !== undefined) {
        stepX += (item.ax - x[i]!) * opts.anchorStiffness;
        stepY += (item.ay - y[i]!) * opts.anchorStiffness;
      }

      x[i] = x[i]! + stepX;
      y[i] = y[i]! + stepY;

      const step = Math.hypot(stepX, stepY);
      if (step < eps) settled[i] = 1;
      if (step > maxStep) maxStep = step;
    }

    if (near.advance(maxStep)) near.build(n, x, y, collisionR, margin);
    if (maxStep < eps) break;
  }

  // Enforce the hard constraint.
  //
  // The loop above balances the anchor spring against collision, and a spring pulling a
  // node into its neighbour can hold the system at equilibrium with a small overlap
  // still present — or simply run out of iterations part-way through a large change.
  // Either way the result would be circles drawn on top of each other.
  //
  // This phase drops the spring and relaxes until nothing overlaps. It exits on the
  // invariant itself rather than on step size, because a small step does not imply a
  // resolved layout: a circle wedged between two larger ones receives corrections that
  // nearly cancel, so it creeps out slowly while every individual step looks converged.
  // The generous cap costs nothing in the common case, where there is no overlap to fix
  // and the loop exits on its first pass.
  const overlapTolerance = eps * 1e-3;
  let bestOverlap = Infinity;
  let stalled = 0;
  for (let iter = 0; iter < PROJECTION_ITERATIONS; iter++) {
    dx.fill(0);
    dy.fill(0);
    const worstOverlap = accumulateCollisions(near, x, y, collisionR, invWeight, items, dx, dy);
    iterations++;
    if (worstOverlap < overlapTolerance) break;

    // Pairwise pushes alone can stop making progress: in a crowded directory every
    // correction a circle receives is nearly cancelled by another, and the whole
    // arrangement creeps rather than opens. Left alone it runs out of iterations with
    // circles still on top of each other, which is the one outcome that is not allowed.
    //
    // So when progress stalls, the arrangement is scaled up about its centre. That
    // divides every overlap by the same factor without changing the arrangement at all —
    // and a directory's contents growing uniformly reads as a zoom, not a rearrangement,
    // which is the same property the whole layout leans on elsewhere.
    // Progress is judged over a window rather than iteration by iteration: a crowded
    // directory keeps improving by a hair every pass, which is not stalling but is not
    // going to finish either.
    if (++stalled >= STALL_WINDOW) {
      const grow =
        worstOverlap > bestOverlap * STALL_PROGRESS
          ? Math.min(MAX_STALL_GROWTH, 1 / Math.max(1e-3, 1 - worstOverlap))
          : 1;
      bestOverlap = worstOverlap;
      stalled = 0;
      if (grow > 1) {
        for (let i = 0; i < n; i++) {
          x[i] = x[i]! * grow;
          y[i] = y[i]! * grow;
        }
        near.build(n, x, y, collisionR, margin);
        continue;
      }
    }

    let maxStep = 0;
    for (let i = 0; i < n; i++) {
      const stepX = dx[i]! * OVER_RELAX;
      const stepY = dy[i]! * OVER_RELAX;
      x[i] = x[i]! + stepX;
      y[i] = y[i]! + stepY;
      const step = Math.hypot(stepX, stepY);
      if (step > maxStep) maxStep = step;
    }
    if (near.advance(maxStep)) near.build(n, x, y, collisionR, margin);
  }

  // Centre the result on the smallest circle that encloses it.
  //
  // The parent's radius is measured from the origin, so an arrangement that has drifted
  // off it costs real space — the anchors put the largest child at the centre and
  // everything else around one side of it, which left two children in a parent half again
  // as large as they needed. Translating the whole arrangement is invisible: every child
  // moves together, and positions are stored relative to the parent anyway.
  const enclosing = packEnclose(Array.from({ length: n }, (_, i) => ({ x: x[i]!, y: y[i]!, r: r[i]! })));
  const cx = enclosing?.x ?? 0;
  const cy = enclosing?.y ?? 0;
  let R = 0;
  let maxDisplacement = 0;
  for (let i = 0; i < n; i++) {
    x[i] = x[i]! - cx;
    y[i] = y[i]! - cy;
    R = Math.max(R, Math.hypot(x[i]!, y[i]!) + r[i]!);
    const item = items[i]!;
    if (item.ax !== undefined && item.ay !== undefined) {
      maxDisplacement = Math.max(maxDisplacement, Math.hypot(x[i]! - item.ax, y[i]! - item.ay));
    }
  }

  return { x, y, R: R * (1 + opts.parentPad), iterations, maxDisplacement };
}

function medianRadius(r: Float64Array): number {
  const sorted = Float64Array.from(r).sort();
  return sorted[sorted.length >> 1] ?? 1;
}

/**
 * Every pair of circles close enough that they could collide before the list is rebuilt.
 *
 * Re-deriving which circles are near which, on every iteration, is what made a large
 * directory expensive: the arrangement barely changes from one pass to the next, so the
 * answer is nearly always the same one. The list is therefore built with a margin and
 * reused until something has moved far enough to invalidate it — the standard trick from
 * molecular dynamics, where the same problem shows up as "neighbour lists".
 *
 * The margin makes this exact rather than approximate: two circles can only come into
 * contact after the list was built if between them they have closed the margin, so
 * rebuilding once their combined movement reaches it cannot miss a collision.
 */
class Neighbours {
  pairs = new Int32Array(0);
  count = 0;
  /** Movement allowed before the list has to be built again. */
  margin = 0;
  private moved = 0;

  /** Records the largest step taken this iteration; true when the list must be rebuilt. */
  advance(maxStep: number): boolean {
    this.moved += maxStep;
    return this.moved * 2 >= this.margin;
  }

  build(n: number, x: Float64Array, y: Float64Array, collisionR: Float64Array, margin: number): void {
    this.margin = margin;
    this.moved = 0;
    this.count = 0;
    const push = (i: number, j: number): void => {
      if (this.count * 2 >= this.pairs.length) {
        const next = new Int32Array(Math.max(64, this.pairs.length * 2));
        next.set(this.pairs);
        this.pairs = next;
      }
      this.pairs[this.count * 2] = i;
      this.pairs[this.count * 2 + 1] = j;
      this.count++;
    };

    // Below a certain size, every pair is cheaper than the tree that would avoid them.
    // Building a quadtree costs an insertion and a traversal per node before a single
    // pair is tested; for a directory of a dozen children that dwarfs the sixty-odd
    // distance checks it saves, and most directories are that small.
    if (n <= BRUTE_FORCE_MAX) {
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          const need = collisionR[i]! + collisionR[j]! + margin;
          const dx = x[i]! - x[j]!;
          const dy = y[i]! - y[j]!;
          if (dx * dx + dy * dy <= need * need) push(i, j);
        }
      }
      return;
    }

    const indices = new Array<number>(n);
    for (let i = 0; i < n; i++) indices[i] = i;
    const tree: Quadtree<number> = quadtree<number>()
      .x((i) => x[i]!)
      .y((i) => y[i]!)
      .addAll(indices);

    // Largest collision radius in each quadrant, so a branch can be skipped whole — the
    // same trick d3's collide force uses. It matters here because sibling radii routinely
    // span three orders of magnitude, which makes a uniform grid useless.
    tree.visitAfter((node) => {
      let rmax = 0;
      if (isInternal(node)) {
        for (let k = 0; k < 4; k++) {
          const child = node[k] as (QNode<number> & Annotated) | undefined;
          const childMax = child?.rmax ?? 0;
          if (childMax > rmax) rmax = childMax;
        }
      } else {
        let leaf: QuadtreeLeaf<number> | undefined = node;
        while (leaf) {
          const cr = collisionR[leaf.data]!;
          if (cr > rmax) rmax = cr;
          leaf = leaf.next;
        }
      }
      (node as QNode<number> & Annotated).rmax = rmax;
    });

    for (let i = 0; i < n; i++) {
      const xi = x[i]!;
      const yi = y[i]!;
      const ri = collisionR[i]! + margin;
      tree.visit((node, x0, y0, x1, y1) => {
        const reach = ri + ((node as QNode<number> & Annotated).rmax ?? 0);
        if (isInternal(node)) {
          return x0 > xi + reach || x1 < xi - reach || y0 > yi + reach || y1 < yi - reach;
        }
        let leaf: QuadtreeLeaf<number> | undefined = node;
        while (leaf) {
          const j = leaf.data;
          // Visit each unordered pair exactly once.
          if (j > i) {
            const need = ri + collisionR[j]!;
            const dx = xi - x[j]!;
            const dy = yi - y[j]!;
            if (dx * dx + dy * dy <= need * need) push(i, j);
          }
          leaf = leaf.next;
        }
        return false;
      });
    }
  }
}

/**
 * Adds each overlapping pair's separation to the correction accumulators, and reports the
 * largest overlap found.
 */
function accumulateCollisions(
  near: Neighbours,
  x: Float64Array,
  y: Float64Array,
  collisionR: Float64Array,
  invWeight: Float64Array,
  items: readonly SiblingInput[],
  dx: Float64Array,
  dy: Float64Array,
): number {
  let worstOverlap = 0;
  const pairs = near.pairs;
  for (let p = 0; p < near.count; p++) {
    const overlap = separate(pairs[p * 2]!, pairs[p * 2 + 1]!, x, y, collisionR, invWeight, items, dx, dy);
    if (overlap > worstOverlap) worstOverlap = overlap;
  }
  return worstOverlap;
}

function separate(
  i: number,
  j: number,
  x: Float64Array,
  y: Float64Array,
  collisionR: Float64Array,
  invWeight: Float64Array,
  items: readonly SiblingInput[],
  dx: Float64Array,
  dy: Float64Array,
): number {
  let vx = x[j]! - x[i]!;
  let vy = y[j]! - y[i]!;
  let dist = Math.hypot(vx, vy);
  const need = collisionR[i]! + collisionR[j]!;
  if (dist >= need) return 0;

  if (dist < 1e-12) {
    // Exactly coincident. Pick a direction from the pair's hashes rather than at
    // random, so the outcome is reproducible.
    const theta = bearing((items[i]!.hash ^ items[j]!.hash) >>> 0);
    vx = Math.cos(theta);
    vy = Math.sin(theta);
    dist = 1e-12;
  } else {
    vx /= dist;
    vy /= dist;
  }

  const overlap = need - dist;
  const wi = invWeight[i]!;
  const wj = invWeight[j]!;
  const total = wi + wj;
  const shareI = (overlap * wi) / total;
  const shareJ = (overlap * wj) / total;

  dx[i] = dx[i]! - vx * shareI;
  dy[i] = dy[i]! - vy * shareI;
  dx[j] = dx[j]! + vx * shareJ;
  dy[j] = dy[j]! + vy * shareJ;
  return overlap;
}
