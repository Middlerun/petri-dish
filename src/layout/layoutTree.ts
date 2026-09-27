import { idealAnchors } from './anchors.js';
import type { DirCache, LayoutCache } from './cache.js';
import { hashShape, hashString } from './hash.js';
import { INRADIUS, shapeGrowth } from '../shared/shapes.js';
import { fileRadius, quantiseRadius } from './radius.js';
import { solveSiblings, type SiblingInput } from './solveSiblings.js';
import type { FlatTree, LayoutConfig } from './types.js';

export interface LayoutState {
  cache: LayoutCache;
  /**
   * Path to the radius the node is currently laid out at, and to the radius its children
   * were laid out against. In memory only: across sessions radii are recomputed from
   * bytes, and the cached unit coordinates keep the arrangement identical regardless.
   */
  laid: Map<string, number>;
  contentRadius: Map<string, number>;
}

export function emptyState(cache: LayoutCache): LayoutState {
  return { cache, laid: new Map(), contentRadius: new Map() };
}

/** An independent copy, for trying changes without disturbing the original. */
export function cloneState(state: LayoutState): LayoutState {
  const dirs = new Map<string, DirCache>();
  for (const [path, dir] of state.cache.dirs) {
    dirs.set(path, { shapeHash: dir.shapeHash, children: new Map(dir.children) });
  }
  return { cache: { dirs }, laid: new Map(state.laid), contentRadius: new Map(state.contentRadius) };
}

/** Per-directory record, collected only when diagnostics ask for it. */
export interface DirDetail {
  path: string;
  kids: number;
  action: 'reused' | 'solved';
  iterations: number;
  /** Largest distance a placed child ended up from its home, as a fraction of the parent radius. */
  displacement: number;
  newChildren: number;
}

export interface RelayoutOptions {
  /** Collect a record per directory. Off by default; only the stability harness uses it. */
  detail?: DirDetail[];
  /**
   * Shape id per node (see `shapes.ts`). Omitted means every directory is a circle.
   *
   * Children are always packed into a circle, which a non-circular shape only partly
   * covers — a pentagon covers 76% of its circumcircle. A shaped directory is therefore
   * laid out a little larger among its siblings, enough that the visible shape has the
   * same area its circle would have had, and its contents are scaled down slightly to
   * sit inside the shape's inscribed circle. Its internal arrangement is stored relative
   * to its contents and is untouched by a change of shape; only its neighbours move.
   */
  shapes?: ArrayLike<number>;
}

export interface RelayoutReport {
  /** Directories worked out afresh. */
  solved: number;
  /** Directories whose stored arrangement was reused untouched, at no cost. */
  reused: number;
  /** Largest distance any placed node ended up from its home, relative to its parent's radius. */
  maxDisplacement: number;
  ms: number;
}

/**
 * Radius a child is treated as occupying when sizing its parent.
 *
 * Folding the margin in here, rather than scaling the parent afterwards, is what makes
 * the parent's radius exactly recoverable from the stored unit coordinates.
 */
function effective(r: number, cfg: LayoutConfig): number {
  return r * (1 + cfg.parentPad);
}

/**
 * Smallest parent radius for which every child fits, from unit coordinates alone.
 *
 * Each child needs `|u| * R + e <= R`, so `R >= e / (1 - |u|)`; the maximum is exact and
 * closed-form. This is what lets an unchanged directory recover its size without running
 * the solver, and what lets a changed one warm-start at the right scale.
 */
function recoverScale(units: readonly (readonly [number, number])[], eff: readonly number[]): number {
  let scale = 0;
  for (let i = 0; i < units.length; i++) {
    const u = units[i]!;
    const len = Math.min(Math.hypot(u[0], u[1]), 0.999);
    scale = Math.max(scale, eff[i]! / (1 - len));
  }
  return scale;
}

/**
 * Recomputes the layout, doing as little work as possible.
 *
 * Runs deepest-first, so a directory always sees final child radii. Each directory
 * compares a fingerprint of its children's names and sizes against the cache: on a match
 * the stored arrangement is reused and its radius recovered in closed form, at no cost.
 * Only on a mismatch does the solver run, and then it *repairs* the previous arrangement
 * rather than building a new one.
 *
 * The cascade upward is damped twice. Aggregation shrinks a relative change at every
 * level — four kilobytes added to a two-megabyte directory is a 0.2% area change, halved
 * again by the square root — and hysteresis then discards whatever is left below the
 * threshold, which stops the fingerprint changing at all. A one-byte edit re-solves
 * nothing; a doubled file typically stops within a level or two of where it happened.
 */
export function relayout(
  tree: FlatTree,
  state: LayoutState,
  cfg: LayoutConfig,
  options: RelayoutOptions = {},
): RelayoutReport {
  const started = Date.now();
  const report: RelayoutReport = {
    solved: 0,
    reused: 0,
    maxDisplacement: 0,
    ms: 0,
  };

  const byDepth = Array.from({ length: tree.n }, (_, i) => i).sort((a, b) => tree.depth[b]! - tree.depth[a]!);
  const unitsByDir = new Map<number, Array<readonly [number, number]>>();

  for (const node of byDepth) {
    const path = tree.paths[node]!;

    if (!tree.isDir[node]) {
      const trueRadius = fileRadius(tree.size[node]!, cfg);
      state.laid.set(path, quantiseRadius(trueRadius, cfg.tau));
      continue;
    }

    const kids = tree.children[node]!;
    if (kids.length === 0) {
      const empty = effective(fileRadius(cfg.minFileBytes, cfg), cfg);
      state.laid.set(path, empty * shapeGrowth(options.shapes?.[node] ?? 0));
      state.contentRadius.set(path, empty);
      continue;
    }

    const items: SiblingInput[] = kids.map((k) => ({
      key: tree.names[k]!,
      r: state.laid.get(tree.paths[k]!)!,
      hash: hashString(tree.paths[k]!),
    }));
    const eff = items.map((item) => effective(item.r, cfg));
    const shapeHash = hashShape(items.map((item) => [item.key, item.r] as const));

    const cached = state.cache.dirs.get(path);
    const units0 = items.map((item) => cached?.children.get(item.key));

    let units: Array<readonly [number, number]>;
    let contentRadius: number;

    // The cache is a memo and nothing more. The layout is a function of the content, so a
    // directory whose fingerprint is unchanged has not changed answer either, and one
    // whose fingerprint is missing or stale is simply worked out again — there is no cold
    // path and warm path to disagree with each other.
    if (cached !== undefined && cached.shapeHash === shapeHash && units0.every((u) => u)) {
      units = units0 as Array<readonly [number, number]>;
      contentRadius = recoverScale(units, eff);
      report.reused++;
      options.detail?.push({
        path,
        kids: items.length,
        action: 'reused',
        iterations: 0,
        displacement: 0,
        newChildren: 0,
      });
    } else {
      // Every child is anchored where the content alone puts it; see `idealAnchors`.
      const anchors = idealAnchors(items, cfg.anchorSpread);
      for (let i = 0; i < items.length; i++) {
        items[i]!.ax = anchors[i]![0];
        items[i]!.ay = anchors[i]![1];
      }
      const result = solveSiblings(items, {
        padFrac: cfg.padFrac,
        parentPad: cfg.parentPad,
        anchorStiffness: cfg.anchorStiffness,
        maxIterations: cfg.maxIterations,
        convergence: cfg.convergence,
      });
      const x = result.x;
      const y = result.y;
      report.solved++;
      const size = result.R > 0 ? result.R : 1;
      report.maxDisplacement = Math.max(report.maxDisplacement, result.maxDisplacement / size);
      options.detail?.push({
        path,
        kids: items.length,
        action: 'solved',
        iterations: result.iterations,
        displacement: result.maxDisplacement / size,
        newChildren: items.length - units0.filter((u) => u).length,
      });

      let enclosing = 0;
      for (let i = 0; i < items.length; i++) {
        enclosing = Math.max(enclosing, Math.hypot(x[i]!, y[i]!) + eff[i]!);
      }
      if (enclosing <= 0) enclosing = eff[0] ?? 1;

      units = items.map((_, i) => [x[i]! / enclosing, y[i]! / enclosing] as const);
      // Recovered from the units, by the same formula the reuse path uses, rather than
      // kept from the line above. The two agree to the last few bits but not to the last
      // one, and a directory's radius is part of its parent's fingerprint — so a
      // difference that small was enough to make an unchanged directory look changed, and
      // re-solve every pass. Deriving both the same way makes reuse exact.
      contentRadius = recoverScale(units, eff);

      const children = new Map<string, readonly [number, number]>();
      for (let i = 0; i < items.length; i++) children.set(items[i]!.key, units[i]!);
      state.cache.dirs.set(path, { shapeHash, children });
    }

    unitsByDir.set(node, units);
    state.contentRadius.set(path, contentRadius);
    const outer = contentRadius * shapeGrowth(options.shapes?.[node] ?? 0);
    // Only files are rounded to the ladder. A directory's radius follows from its
    // contents, and rounding it as well would break the guarantee that a shaped directory
    // covers the same area its circle did — by half a rung, which a test notices. It is
    // not needed either: `hashShape` buckets radii at the same width when it fingerprints
    // a directory, so a hair's difference in a subdirectory's size cannot invalidate
    // anything above it.
    state.laid.set(path, outer);
  }

  applyWorldCoordinates(tree, state, unitsByDir, options.shapes);
  report.ms = Date.now() - started;
  return report;
}

/**
 * Turns unit coordinates into world coordinates, top-down.
 *
 * Each directory carries a scale: the radius it is drawn at over the radius its contents
 * were laid out against. Hysteresis makes those differ by at most a fraction of a
 * percent, and applying the difference as a uniform scale — rather than letting children
 * spill past their parent's edge — keeps containment exact.
 */
function applyWorldCoordinates(
  tree: FlatTree,
  state: LayoutState,
  unitsByDir: Map<number, Array<readonly [number, number]>>,
  shapes: ArrayLike<number> | undefined,
): void {
  tree.x[0] = 0;
  tree.y[0] = 0;
  tree.r[0] = state.laid.get(tree.paths[0]!) ?? 1;

  const stack: number[] = [0];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const units = unitsByDir.get(node);
    const kids = tree.children[node]!;
    if (!units || kids.length === 0) continue;

    // The children occupy the shape's inscribed circle, not the whole node.
    const inner = tree.r[node]! * (INRADIUS[shapes?.[node] ?? 0] ?? 1);
    const contentRadius = state.contentRadius.get(tree.paths[node]!) ?? inner;
    const scale = contentRadius > 0 ? inner / contentRadius : 1;

    for (let i = 0; i < kids.length; i++) {
      const kid = kids[i]!;
      const u = units[i]!;
      tree.x[kid] = tree.x[node]! + u[0] * inner;
      tree.y[kid] = tree.y[node]! + u[1] * inner;
      tree.r[kid] = (state.laid.get(tree.paths[kid]!) ?? 0) * scale;
      stack.push(kid);
    }
  }
}
