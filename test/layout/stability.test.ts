import { describe, expect, it } from 'vitest';
import { emptyCache, parseCache, serializeCache } from '../../src/layout/cache.js';
import { emptyState, relayout, type LayoutState } from '../../src/layout/layoutTree.js';
import { DEFAULT_LAYOUT_CONFIG, type FlatTree } from '../../src/layout/types.js';
import type { ScannedFile } from '../../src/worker/scanGit.js';
import { buildTree } from '../../src/worker/tree.js';
import { syntheticFiles } from './fixtures.js';

const cfg = DEFAULT_LAYOUT_CONFIG;

function layout(files: readonly ScannedFile[], state: LayoutState): FlatTree {
  const tree = buildTree(files, 'root');
  relayout(tree, state, cfg);
  return tree;
}

/** Each node's offset from its parent, divided by the parent's radius. */
function unitCoords(tree: FlatTree): Map<string, { ux: number; uy: number }> {
  const out = new Map<string, { ux: number; uy: number }>();
  for (let i = 1; i < tree.n; i++) {
    const p = tree.parent[i]!;
    if (tree.r[p]! <= 0) continue;
    out.set(tree.paths[i]!, {
      ux: (tree.x[i]! - tree.x[p]!) / tree.r[p]!,
      uy: (tree.y[i]! - tree.y[p]!) / tree.r[p]!,
    });
  }
  return out;
}

function largestMove(a: FlatTree, b: FlatTree): number {
  const before = unitCoords(a);
  const after = unitCoords(b);
  let worst = 0;
  for (const [path, u] of before) {
    const v = after.get(path);
    if (!v) continue;
    worst = Math.max(worst, Math.hypot(v.ux - u.ux, v.uy - u.uy));
  }
  return worst;
}

function worstOverlap(tree: FlatTree): number {
  let worst = 0;
  for (let p = 0; p < tree.n; p++) {
    const kids = tree.children[p]!;
    for (let i = 0; i < kids.length; i++) {
      for (let j = i + 1; j < kids.length; j++) {
        const a = kids[i]!;
        const b = kids[j]!;
        const need = tree.r[a]! + tree.r[b]!;
        const gap = Math.hypot(tree.x[a]! - tree.x[b]!, tree.y[a]! - tree.y[b]!) - need;
        worst = Math.min(worst, gap / need);
      }
    }
  }
  return worst;
}

function worstEscape(tree: FlatTree): number {
  let worst = 0;
  for (let p = 0; p < tree.n; p++) {
    for (const k of tree.children[p]!) {
      const reach = Math.hypot(tree.x[k]! - tree.x[p]!, tree.y[k]! - tree.y[p]!) + tree.r[k]!;
      worst = Math.max(worst, reach / tree.r[p]! - 1);
    }
  }
  return worst;
}

describe('incremental relayout', () => {
  const files = syntheticFiles({ seed: 11, depth: 3, branching: 3, filesPerDir: 5 });

  it('does nothing at all when nothing changed', () => {
    // The property the whole design rests on. If a no-op relayout is not free and exact,
    // no other stability claim can be trusted.
    const state = emptyState(emptyCache());
    const first = layout(files, state);
    const before = unitCoords(first);

    const second = buildTree(files, 'root');
    const report = relayout(second, state, cfg);

    expect(report.solved).toBe(0);
    expect(report.coldStarted).toBe(0);
    expect(report.reused).toBeGreaterThan(0);
    // Not exactly zero: coordinates are divided by the parent radius, so float64
    // rounding leaves noise around 1e-16. Anything at that scale is immeasurably
    // smaller than a pixel at any zoom the camera permits.
    for (const [path, u] of before) {
      const v = unitCoords(second).get(path)!;
      expect(Math.hypot(v.ux - u.ux, v.uy - u.uy)).toBeLessThan(1e-12);
    }
  });

  it('moves nothing when a file changes by one byte', () => {
    const state = emptyState(emptyCache());
    const before = layout(files, state);

    const nudged = files.slice();
    nudged[7] = { ...nudged[7]!, size: nudged[7]!.size + 1 };
    const after = layout(nudged, state);

    expect(largestMove(before, after)).toBeLessThan(1e-12);
  });

  it('leaves the rest of the map alone when a file is deleted', () => {
    // Deleted nodes leave their gap behind rather than triggering a repack, which is
    // what makes switching branches cheap: the file comes back to the same place.
    const state = emptyState(emptyCache());
    const before = layout(files, state);

    const fewer = files.filter((_, i) => i !== 5);
    const after = layout(fewer, state);

    expect(largestMove(before, after)).toBeLessThan(1e-12);
  });

  it('keeps the layout valid after files are added', () => {
    const state = emptyState(emptyCache());
    layout(files, state);

    const more = files.slice();
    for (let i = 0; i < 10; i++) more.push({ path: `dir0/dir1/added${i}.ts`, size: 3000 + i * 700 });
    const after = layout(more, state);

    expect(worstOverlap(after)).toBeGreaterThan(-1e-9);
    expect(worstEscape(after)).toBeLessThan(1e-9);
  });

  it('barely disturbs the map when a file is added', () => {
    const state = emptyState(emptyCache());
    const before = layout(files, state);

    const more = [...files, { path: 'dir0/dir1/newcomer.ts', size: 4096 }];
    const after = layout(more, state);

    const moved = [...unitCoords(before)].filter(([path, u]) => {
      const v = unitCoords(after).get(path);
      return v !== undefined && Math.hypot(v.ux - u.ux, v.uy - u.uy) > 0.001;
    });
    // Only the directory that actually received the file may reshuffle.
    const touchedParents = new Set(moved.map(([path]) => path.replace(/\/[^/]*$/, '')));
    expect(touchedParents.size).toBeLessThanOrEqual(2);
  });

  it('is deterministic across independent runs', () => {
    const a = layout(files, emptyState(emptyCache()));
    const b = layout(files, emptyState(emptyCache()));
    expect(Array.from(a.x)).toEqual(Array.from(b.x));
    expect(Array.from(a.r)).toEqual(Array.from(b.r));
  });

  it('reproduces the layout from a serialized cache alone', () => {
    // Restoring from disk must land on the same map, or the geography would shift every
    // time the editor restarts.
    const original = emptyState(emptyCache());
    const before = layout(files, original);

    const restored = emptyState(parseCache(serializeCache(original.cache, false)));
    const after = layout(files, restored);

    // Unit coordinates are stored to six decimal places, so the restored map differs by
    // well under a millionth of the parent radius rather than not at all.
    expect(largestMove(before, after)).toBeLessThan(1e-5);
  });
});

describe('cache serialization', () => {
  it('round-trips', () => {
    const state = emptyState(emptyCache());
    layout(syntheticFiles({ seed: 3, depth: 2, branching: 2, filesPerDir: 3 }), state);
    const parsed = parseCache(serializeCache(state.cache, true));
    expect(parsed.dirs.size).toBe(state.cache.dirs.size);
  });

  it('survives corrupt input without throwing', () => {
    expect(parseCache('not json').dirs.size).toBe(0);
    expect(parseCache('{"v":999,"dirs":{}}').dirs.size).toBe(0);
    expect(parseCache('{"v":1,"dirs":{"a":{"k":"zz","c":{"x":[1,"bad"]}}}}').dirs.size).toBe(0);
  });
});
