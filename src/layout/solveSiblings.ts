import { quadtree, type Quadtree, type QuadtreeInternalNode, type QuadtreeLeaf } from 'd3-quadtree';
import { bearing } from './hash.js';
import { seedPosition, type PlacedCircle } from './seed.js';

export interface SiblingInput {
  /** Child name. Stable identity within the parent, and the cache key. */
  key: string;
  /** Radius this child should be laid out at. */
  r: number;
  /** Hash of the child's full path, used for every tie-break and seed direction. */
  hash: number;
  /** Previous position in the parent's frame. Absent means the node is new. */
  ax?: number;
  ay?: number;
}

export interface SolveOptions {
  padFrac: number;
  parentPad: number;
  anchorStiffness: number;
  gravity: number;
  anchorAnneal: number;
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

  const newcomers: number[] = [];
  for (let i = 0; i < n; i++) {
    const item = items[i]!;
    r[i] = item.r;
    collisionR[i] = item.r * (1 + opts.padFrac);
    // Inverse area: the correction a circle absorbs falls off with its size.
    invWeight[i] = 1 / (item.r * item.r + 1e-9);
    if (item.ax !== undefined && item.ay !== undefined) {
      x[i] = item.ax;
      y[i] = item.ay;
      settled[i] = 1;
    } else {
      newcomers.push(i);
    }
  }

  // Place new nodes into gaps before relaxing, largest first so the big ones get the
  // choice of space. Ties break on hash, never on array order, so the result does not
  // depend on how the filesystem happened to enumerate the directory.
  newcomers.sort((a, b) => r[b]! - r[a]! || items[a]!.hash - items[b]!.hash);
  const placed: PlacedCircle[] = [];
  for (let i = 0; i < n; i++) {
    if (settled[i]) placed.push({ x: x[i]!, y: y[i]!, cr: collisionR[i]! });
  }
  for (const i of newcomers) {
    const seeded = seedPosition(items[i]!.hash, collisionR[i]!, placed);
    x[i] = seeded.x;
    y[i] = seeded.y;
    settled[i] = 0;
    placed.push({ x: seeded.x, y: seeded.y, cr: collisionR[i]! });
  }

  const median = medianRadius(r);
  const eps = opts.convergence * median;
  let iterations = 0;

  const annealOver = opts.anchorAnneal > 0 ? opts.maxIterations * opts.anchorAnneal : 0;

  for (let iter = 0; iter < opts.maxIterations; iter++) {
    iterations = iter + 1;
    dx.fill(0);
    dy.fill(0);

    accumulateCollisions(n, x, y, collisionR, invWeight, items, dx, dy);

    const bias = annealOver > 0 ? Math.max(0, 1 - iter / annealOver) : 1;
    let maxStep = 0;
    for (let i = 0; i < n; i++) {
      let stepX = dx[i]!;
      let stepY = dy[i]!;

      const item = items[i]!;
      if (item.ax !== undefined && item.ay !== undefined) {
        stepX += (item.ax - x[i]!) * opts.anchorStiffness * bias;
        stepY += (item.ay - y[i]!) * opts.anchorStiffness * bias;
      } else if (!settled[i]) {
        stepX -= x[i]! * opts.gravity * bias;
        stepY -= y[i]! * opts.gravity * bias;
      }

      x[i] = x[i]! + stepX;
      y[i] = y[i]! + stepY;

      const step = Math.hypot(stepX, stepY);
      if (step < eps) settled[i] = 1;
      if (step > maxStep) maxStep = step;
    }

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
  for (let iter = 0; iter < PROJECTION_ITERATIONS; iter++) {
    dx.fill(0);
    dy.fill(0);
    const worstOverlap = accumulateCollisions(n, x, y, collisionR, invWeight, items, dx, dy);
    iterations++;
    if (worstOverlap < overlapTolerance) break;

    for (let i = 0; i < n; i++) {
      x[i] = x[i]! + dx[i]!;
      y[i] = y[i]! + dy[i]!;
    }
  }

  let R = 0;
  let maxDisplacement = 0;
  for (let i = 0; i < n; i++) {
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
 * Adds each overlapping pair's separation to the correction accumulators, and reports
 * the largest overlap found.
 *
 * The quadtree is pruned by the largest collision radius in each quadrant, the same
 * trick d3's collide force uses. It matters here because sibling radii routinely span
 * three orders of magnitude, which makes a uniform grid useless.
 */
function accumulateCollisions(
  n: number,
  x: Float64Array,
  y: Float64Array,
  collisionR: Float64Array,
  invWeight: Float64Array,
  items: readonly SiblingInput[],
  dx: Float64Array,
  dy: Float64Array,
): number {
  let worstOverlap = 0;
  const indices = new Array<number>(n);
  for (let i = 0; i < n; i++) indices[i] = i;

  const tree: Quadtree<number> = quadtree<number>()
    .x((i) => x[i]!)
    .y((i) => y[i]!)
    .addAll(indices);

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
    const ri = collisionR[i]!;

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
          const overlap = separate(i, j, x, y, collisionR, invWeight, items, dx, dy);
          if (overlap > worstOverlap) worstOverlap = overlap;
        }
        leaf = leaf.next;
      }
      return false;
    });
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
