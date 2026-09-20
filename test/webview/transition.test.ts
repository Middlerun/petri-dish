import { describe, expect, it } from 'vitest';
import { emptyCache } from '../../src/layout/cache.js';
import { emptyState, relayout } from '../../src/layout/layoutTree.js';
import { DEFAULT_LAYOUT_CONFIG } from '../../src/layout/types.js';
import { pathOf, unpackNames, type PackedTree } from '../../src/shared/protocol.js';
import { interpolate, startingGeometry, type Geometry } from '../../src/webview/transition.js';
import type { ScannedFile } from '../../src/worker/tree.js';
import { packTree } from '../../src/worker/serialize.js';
import { buildTree } from '../../src/worker/tree.js';
import { syntheticFiles } from '../layout/fixtures.js';

const geometry = (t: PackedTree): Geometry => ({ x: t.x, y: t.y, r: t.r });

function paths(t: PackedTree): string[] {
  const names = unpackNames(t);
  return Array.from({ length: t.parent.length }, (_, i) => pathOf(t, names, i));
}

/** Lays out one tree, then a changed one warm-started from it, as the host does. */
function twoLayouts(): { before: PackedTree; after: PackedTree } {
  const files = syntheticFiles({ seed: 3 });
  const state = emptyState(emptyCache());
  const lay = (f: readonly ScannedFile[]): PackedTree => {
    const tree = buildTree(f, 'root');
    relayout(tree, state, DEFAULT_LAYOUT_CONFIG);
    return packTree(tree);
  };
  const before = lay(files);
  const after = lay([
    ...files.map((f, i) => (i % 7 === 0 ? { ...f, size: f.size * 3 } : f)),
    { path: 'brand-new/dir/file.ts', size: 40_000 },
  ]);
  return { before, after };
}

function worstContainment(t: PackedTree, g: Geometry): number {
  let worst = 0;
  for (let i = 1; i < t.parent.length; i++) {
    const p = t.parent[i]!;
    const outside = Math.hypot(g.x[i]! - g.x[p]!, g.y[i]! - g.y[p]!) + g.r[i]! - g.r[p]!;
    worst = Math.max(worst, outside / (g.r[p]! || 1));
  }
  return worst;
}

describe('animating between layouts', () => {
  const { before, after } = twoLayouts();
  const oldIndex = new Map(paths(before).map((p, i) => [p, i]));
  const newPaths = paths(after);
  const previous = (node: number): number => oldIndex.get(newPaths[node]!) ?? -1;
  const identity = {
    fromX: before.x[0]!,
    fromY: before.y[0]!,
    fromR: before.r[0]!,
    toX: after.x[0]!,
    toY: after.y[0]!,
    toR: after.r[0]!,
  };
  const from = startingGeometry(geometry(after), after.parent, previous, geometry(before), identity);

  it('starts every existing node exactly where it was, carried into the new frame', () => {
    const k = after.r[0]! / before.r[0]!;
    for (let i = 0; i < newPaths.length; i++) {
      const old = previous(i);
      if (old < 0) continue;
      expect(from.x[i]).toBeCloseTo(after.x[0]! + (before.x[old]! - before.x[0]!) * k, 9);
      expect(from.r[i]).toBeCloseTo(before.r[old]! * k, 9);
    }
  });

  it('grows new nodes from nothing, inside their parent', () => {
    const fresh = newPaths.findIndex((p) => p === 'brand-new/dir/file.ts');
    expect(previous(fresh)).toBe(-1);
    expect(from.r[fresh]).toBe(0);
  });

  it('keeps every child inside its parent at every step, so culling stays exact', () => {
    const at: Geometry = {
      x: new Float64Array(after.x.length),
      y: new Float64Array(after.x.length),
      r: new Float64Array(after.x.length),
    };
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      interpolate(from, geometry(after), t, at);
      expect(worstContainment(after, at)).toBeLessThan(1e-9);
    }
  });

  it('ends exactly on the new layout', () => {
    const at: Geometry = {
      x: new Float64Array(after.x),
      y: new Float64Array(after.y),
      r: new Float64Array(after.r),
    };
    interpolate(from, geometry(after), 1, at);
    expect(Array.from(at.x)).toEqual(Array.from(after.x));
    expect(Array.from(at.r)).toEqual(Array.from(after.r));
  });
});
