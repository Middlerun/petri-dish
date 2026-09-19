import { packEnclose, packSiblings } from 'd3-hierarchy';
import type { LayoutCache } from './cache.js';
import { hashShape, hashString } from './hash.js';
import { applyHysteresis, fileRadius } from './radius.js';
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

/** Per-directory record, collected only when diagnostics ask for it. */
export interface DirDetail {
  path: string;
  kids: number;
  action: 'reused' | 'solved' | 'cold';
  iterations: number;
  /** Largest distance an anchored child moved, as a fraction of the parent radius. */
  displacement: number;
  newChildren: number;
}

export interface RelayoutOptions {
  /** Collect a record per directory. Off by default; only the stability harness uses it. */
  detail?: DirDetail[];
}

export interface RelayoutReport {
  /** Directories re-solved from their previous arrangement. */
  solved: number;
  /** Directories whose stored arrangement was reused untouched, at no cost. */
  reused: number;
  /** Directories with no usable cache entry, packed from scratch. */
  coldStarted: number;
  /** Largest distance any already-placed node moved, relative to its parent's radius. */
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

/** Dense packing for a directory being laid out for the first time. */
function coldStartChildren(items: readonly SiblingInput[], cfg: LayoutConfig): {
  x: Float64Array;
  y: Float64Array;
} {
  const circles = items
    .map((item, index) => ({ index, r: item.r * (1 + cfg.padFrac), x: 0, y: 0 }))
    .sort((a, b) => b.r - a.r);
  packSiblings(circles);
  const enclosing = packEnclose(circles.map((c) => ({ x: c.x, y: c.y, r: c.r })));
  const cx = enclosing?.x ?? 0;
  const cy = enclosing?.y ?? 0;

  const x = new Float64Array(items.length);
  const y = new Float64Array(items.length);
  for (const c of circles) {
    x[c.index] = c.x - cx;
    y[c.index] = c.y - cy;
  }
  return { x, y };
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
    coldStarted: 0,
    maxDisplacement: 0,
    ms: 0,
  };

  const byDepth = Array.from({ length: tree.n }, (_, i) => i).sort(
    (a, b) => tree.depth[b]! - tree.depth[a]!,
  );
  const unitsByDir = new Map<number, Array<readonly [number, number]>>();

  for (const node of byDepth) {
    const path = tree.paths[node]!;

    if (!tree.isDir[node]) {
      const trueRadius = fileRadius(tree.size[node]!, cfg);
      state.laid.set(path, applyHysteresis(trueRadius, state.laid.get(path) ?? trueRadius, cfg.tau));
      continue;
    }

    const kids = tree.children[node]!;
    if (kids.length === 0) {
      const empty = effective(fileRadius(cfg.minFileBytes, cfg), cfg);
      state.laid.set(path, empty);
      state.contentRadius.set(path, empty);
      continue;
    }

    const items: SiblingInput[] = kids.map((k) => ({
      key: tree.names[k]!,
      r: state.laid.get(tree.paths[k]!)!,
      hash: hashString(tree.paths[k]!),
    }));
    const eff = items.map((item) => effective(item.r, cfg));
    const shapeHash = hashShape(
      items.map((item) => [item.key, item.r] as const),
      cfg.tau,
    );

    const cached = state.cache.dirs.get(path);
    const anchors = items.map((item) => cached?.children.get(item.key));
    const anchorCount = anchors.reduce<number>((n, a) => n + (a ? 1 : 0), 0);

    let units: Array<readonly [number, number]>;
    let contentRadius: number;

    if (cached !== undefined && cached.shapeHash === shapeHash && anchorCount === items.length) {
      units = anchors as Array<readonly [number, number]>;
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
      let x: Float64Array;
      let y: Float64Array;

      if (anchorCount === 0) {
        const cold = coldStartChildren(items, cfg);
        x = cold.x;
        y = cold.y;
        report.coldStarted++;
        options.detail?.push({
          path,
          kids: items.length,
          action: 'cold',
          iterations: 0,
          displacement: 0,
          newChildren: items.length,
        });
      } else {
        // Lift the cached coordinates back into absolute space and hand them to the
        // solver as anchors. Children without an entry are new and get seeded on their
        // own hash bearing instead.
        //
        // The scale matters more than it looks. Unit coordinates only describe the
        // arrangement's *shape*, so choosing a scale smaller than the one they were
        // produced at pulls every child inward while their radii stay put, manufacturing
        // overlaps that were never there and forcing the solver to rearrange a directory
        // that did not actually change. Within a session the previous scale is known
        // exactly, so the anchors reproduce the previous positions to the last bit.
        // Falling back to the recovered scale is only needed on the first relayout after
        // loading a cache, where it is exact whenever radii have not changed.
        const knownUnits: Array<readonly [number, number]> = [];
        const knownEff: number[] = [];
        for (let i = 0; i < items.length; i++) {
          const a = anchors[i];
          if (a) {
            knownUnits.push(a);
            knownEff.push(eff[i]!);
          }
        }
        const scale = state.contentRadius.get(path) ?? recoverScale(knownUnits, knownEff);
        for (let i = 0; i < items.length; i++) {
          const a = anchors[i];
          if (a) {
            items[i]!.ax = a[0] * scale;
            items[i]!.ay = a[1] * scale;
          }
        }
        const result = solveSiblings(items, {
          padFrac: cfg.padFrac,
          parentPad: cfg.parentPad,
          anchorStiffness: cfg.anchorStiffness,
          gravity: cfg.gravity,
          anchorAnneal: cfg.anchorAnneal,
          maxIterations: cfg.maxIterations,
          convergence: cfg.convergence,
        });
        x = result.x;
        y = result.y;
        report.solved++;
        if (scale > 0) {
          report.maxDisplacement = Math.max(report.maxDisplacement, result.maxDisplacement / scale);
        }
        options.detail?.push({
          path,
          kids: items.length,
          action: 'solved',
          iterations: result.iterations,
          displacement: scale > 0 ? result.maxDisplacement / scale : 0,
          newChildren: items.length - anchorCount,
        });
      }

      let enclosing = 0;
      for (let i = 0; i < items.length; i++) {
        enclosing = Math.max(enclosing, Math.hypot(x[i]!, y[i]!) + eff[i]!);
      }
      if (enclosing <= 0) enclosing = eff[0] ?? 1;

      units = items.map((_, i) => [x[i]! / enclosing, y[i]! / enclosing] as const);
      contentRadius = enclosing;

      const children = new Map<string, readonly [number, number]>();
      for (let i = 0; i < items.length; i++) children.set(items[i]!.key, units[i]!);
      state.cache.dirs.set(path, { shapeHash, children });
    }

    unitsByDir.set(node, units);
    state.contentRadius.set(path, contentRadius);
    state.laid.set(
      path,
      applyHysteresis(contentRadius, state.laid.get(path) ?? contentRadius, cfg.tau),
    );
  }

  applyWorldCoordinates(tree, state, unitsByDir);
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

    const contentRadius = state.contentRadius.get(tree.paths[node]!) ?? tree.r[node]!;
    const scale = contentRadius > 0 ? tree.r[node]! / contentRadius : 1;

    for (let i = 0; i < kids.length; i++) {
      const kid = kids[i]!;
      const u = units[i]!;
      tree.x[kid] = tree.x[node]! + u[0] * tree.r[node]!;
      tree.y[kid] = tree.y[node]! + u[1] * tree.r[node]!;
      tree.r[kid] = (state.laid.get(tree.paths[kid]!) ?? 0) * scale;
      stack.push(kid);
    }
  }
}
