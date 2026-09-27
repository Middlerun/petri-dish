import { describe, expect, it } from 'vitest';
import { emptyCache, mountCache, parseCache, serializeCache, subCache } from '../../src/layout/cache.js';
import { emptyState, relayout, type LayoutState } from '../../src/layout/layoutTree.js';
import { DEFAULT_LAYOUT_CONFIG, type FlatTree } from '../../src/layout/types.js';
import type { ScannedFile } from '../../src/worker/scanGit.js';
import { buildTree } from '../../src/worker/tree.js';
import { syntheticFiles } from './fixtures.js';
import { AREA_FRACTION, INRADIUS, SHAPES } from '../../src/shared/shapes.js';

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

  it('barely moves the rest of the map when a file is deleted', () => {
    // The gap a deleted file leaves is closed rather than held open: the layout is what
    // the content implies, and the content no longer has that file in it. What keeps the
    // map recognisable is that closing it moves the survivors a little, not that nothing
    // moves at all.
    const state = emptyState(emptyCache());
    const before = layout(files, state);

    const fewer = files.filter((_, i) => i !== 5);
    const after = layout(fewer, state);

    expect(largestMove(before, after)).toBeLessThan(0.1);
  });

  it('gives the same map however the content was arrived at', () => {
    // The property everything else rests on. A working copy that reached this state by
    // editing must agree with a clone that has only ever seen the end result — otherwise
    // the map records a history rather than a repository.
    const edited = emptyState(emptyCache());
    layout(files, edited);
    for (let i = 0; i < 12; i++) {
      const churned = files.map((f, at) => (at % (i + 2) === 0 ? { ...f, size: f.size * 2 + i } : f));
      layout(churned, edited);
    }
    const arrived = layout(files, edited);
    const fresh = layout(files, emptyState(emptyCache()));

    expect(largestMove(arrived, fresh)).toBeLessThan(1e-12);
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
    expect(largestMove(before, after)).toBeLessThan(1e-4);
  });
});

describe('cache serialization', () => {
  it('round-trips', () => {
    const state = emptyState(emptyCache());
    layout(syntheticFiles({ seed: 3, depth: 2, branching: 2, filesPerDir: 3 }), state);
    const parsed = parseCache(serializeCache(state.cache, true));
    expect(parsed.dirs.size).toBe(state.cache.dirs.size);
  });

  it('discards caches from before homes existed', () => {
    // A version 1 cache records where nodes had been pushed to, not where they belong;
    // keeping it would make any displacement already in it permanent.
    const v1 = '{"v":1,"dirs":{"":{"k":"1","c":{"a":[0.1,0.2]}}}}';
    expect(parseCache(v1).dirs.size).toBe(0);
  });

  it('discards a cache written by an older version', () => {
    // Versions 1 and 2 stored where nodes had been pushed to, which was the layout rather
    // than a note about it. Keeping one would hold a map in an arrangement its content no
    // longer implies, so it is thrown away and worked out again.
    const old = '{"v":2,"dirs":{"":{"k":"1","c":{"a":[0.1,0.2]},"h":{"a":[1,2]}}}}';
    const current = '{"v":3,"dirs":{"":{"k":"1","c":{"a":[0.1,0.2]}}}}';
    expect(parseCache(old).dirs.size).toBe(0);
    expect(parseCache(current).dirs.size).toBe(1);
  });

  it('survives corrupt input without throwing', () => {
    expect(parseCache('not json').dirs.size).toBe(0);
    expect(parseCache('{"v":999,"dirs":{}}').dirs.size).toBe(0);
    expect(parseCache('{"v":1,"dirs":{"a":{"k":"zz","c":{"x":[1,"bad"]}}}}').dirs.size).toBe(0);
  });
});

describe('shaped directories', () => {
  const files = syntheticFiles({ seed: 21, depth: 3, branching: 3, filesPerDir: 5 });
  const PENTAGON = SHAPES.indexOf('pentagon');

  function shapesFor(tree: FlatTree, path: string, shape: number): Uint8Array {
    const shapes = new Uint8Array(tree.n);
    shapes[tree.paths.indexOf(path)] = shape;
    return shapes;
  }

  it('keeps every child inside the shape’s inscribed circle', () => {
    const state = emptyState(emptyCache());
    const tree = buildTree(files, 'root');
    relayout(tree, state, cfg, { shapes: shapesFor(tree, 'dir1', PENTAGON) });

    const node = tree.paths.indexOf('dir1');
    const inner = tree.r[node]! * INRADIUS[PENTAGON]!;
    for (const kid of tree.children[node]!) {
      const reach = Math.hypot(tree.x[kid]! - tree.x[node]!, tree.y[kid]! - tree.y[node]!) + tree.r[kid]!;
      expect(reach).toBeLessThanOrEqual(inner * (1 + 1e-9));
    }
    expect(worstOverlap(tree)).toBeGreaterThan(-1e-9);
    expect(worstEscape(tree)).toBeLessThan(1e-9);
  });

  it('draws a shaped directory with the same area its circle had', () => {
    const state = emptyState(emptyCache());
    const plain = layout(files, state);
    const node = plain.paths.indexOf('dir1');
    const circleArea = Math.PI * plain.r[node]! ** 2;

    const shaped = buildTree(files, 'root');
    relayout(shaped, state, cfg, { shapes: shapesFor(shaped, 'dir1', PENTAGON) });
    const pentagonArea = AREA_FRACTION[PENTAGON]! * Math.PI * shaped.r[node]! ** 2;
    // dir1 sits directly under the root, where layout units are world units, so the two
    // can be compared directly.
    expect(pentagonArea / circleArea).toBeCloseTo(1, 6);
  });

  it('does not rearrange a directory’s contents when its shape changes', () => {
    const state = emptyState(emptyCache());
    const plain = layout(files, state);
    const node = plain.paths.indexOf('dir1');
    const inside = (t: FlatTree, inner: number) =>
      t.children[node]!.map((k) => [(t.x[k]! - t.x[node]!) / inner, (t.y[k]! - t.y[node]!) / inner]);
    const before = inside(plain, plain.r[node]!);

    const shaped = buildTree(files, 'root');
    relayout(shaped, state, cfg, { shapes: shapesFor(shaped, 'dir1', PENTAGON) });
    const after = inside(shaped, shaped.r[node]! * INRADIUS[PENTAGON]!);

    for (let i = 0; i < before.length; i++) {
      expect(after[i]![0]).toBeCloseTo(before[i]![0]!, 9);
      expect(after[i]![1]).toBeCloseTo(before[i]![1]!, 9);
    }
  });
});

describe('re-packing a directory', () => {
  it('changes nothing, because the cache was never the layout', () => {
    // Re-packing used to be the only way to reclaim the gaps deletions left, and it
    // produced a visibly different arrangement — which was the tell that what was on
    // screen owed as much to the order of past edits as to the files. Now a directory's
    // arrangement follows from its contents, so throwing the cached copy away and working
    // it out again lands in exactly the same place.
    const files = syntheticFiles({ seed: 31, depth: 2, branching: 3, filesPerDir: 8 });
    const target = 'dir0';
    const remaining = files.filter((f, i) => !(f.path.startsWith(`${target}/file`) && i % 2 === 0));

    const state = emptyState(emptyCache());
    layout(files, state);
    const before = layout(remaining, state);

    state.cache.dirs.delete(target);
    const after = layout(remaining, state);

    expect(largestMove(before, after)).toBeLessThan(1e-12);
    // And it matches a layout that never saw the deleted files at all.
    const fresh = layout(remaining, emptyState(emptyCache()));
    expect(largestMove(before, fresh)).toBeLessThan(1e-12);
  });
});

describe('round trips', () => {
  const files = syntheticFiles({ seed: 41, depth: 3, branching: 3, filesPerDir: 5 });

  /** Largest difference in any node's world position or radius, relative to the root. */
  function difference(a: FlatTree, b: FlatTree): number {
    let worst = 0;
    for (let i = 0; i < a.n; i++) {
      const j = b.paths.indexOf(a.paths[i]!);
      worst = Math.max(
        worst,
        Math.hypot(a.x[i]! - b.x[j]!, a.y[i]! - b.y[j]!) / a.r[0]!,
        Math.abs(a.r[i]! - b.r[j]!) / a.r[0]!,
      );
    }
    return worst;
  }

  it('returns everything to where it was when a shape is tried and reverted', () => {
    // The reported bug: neighbours pushed aside by a shape stayed pushed aside after it
    // went back to a circle, leaving the whole map inflated around it.
    const state = emptyState(emptyCache());
    const before = layout(files, state);

    const shaped = buildTree(files, 'root');
    const shapes = new Uint8Array(shaped.n);
    shapes[shaped.paths.indexOf('dir1')] = SHAPES.indexOf('pentagon');
    relayout(shaped, state, cfg, { shapes });
    expect(shaped.r[0]).toBeGreaterThan(before.r[0]!); // it really did push things out

    const after = layout(files, state);
    expect(difference(before, after)).toBeLessThan(1e-9);
  });

  it('returns everything to where it was when a file grows and shrinks back', () => {
    const state = emptyState(emptyCache());
    const before = layout(files, state);
    const grown = files.map((f, i) => (i === 3 ? { ...f, size: f.size * 40 } : f));
    layout(grown, state);
    const after = layout(files, state);
    expect(difference(before, after)).toBeLessThan(1e-9);
  });

  it('still returns after the cache has been saved and restored in between', () => {
    const state = emptyState(emptyCache());
    const before = layout(files, state);
    const grown = files.map((f, i) => (i === 3 ? { ...f, size: f.size * 40 } : f));
    layout(grown, state);

    const restored = emptyState(parseCache(serializeCache(state.cache, false)));
    layout(grown, restored);
    const after = layout(files, restored);
    // The cache stores positions to six decimal places and homes to four, and rounding
    // accumulates down the levels — the same tolerance as restoring a layout outright.
    expect(difference(before, after)).toBeLessThan(1e-5);
  });

  it('puts a deleted file back exactly where it was when it returns', () => {
    // The space a deleted file leaves is closed rather than held open, so this is not the
    // trivial claim it used to be: the survivors move in, and must move back out again to
    // the last bit when the file comes back. It is what makes switching branches cheap.
    const state = emptyState(emptyCache());
    const before = layout(files, state);
    layout(
      files.filter((_, i) => i !== 3),
      state,
    );
    const restored = layout(files, state);

    expect(largestMove(before, restored)).toBeLessThan(1e-12);
  });
});

describe('layout settings', () => {
  it('keeps the layout valid when padding and size scaling change mid-session', () => {
    const files = syntheticFiles({ seed: 11 });
    const state = emptyState(emptyCache());
    layout(files, state);
    for (const change of [{ padFrac: 0.12 }, { sizeExponent: 1 }, { padFrac: 0.02, sizeExponent: 0.5 }]) {
      const tree = buildTree(files, 'root');
      relayout(tree, state, { ...cfg, ...change });
      expect(worstOverlap(tree)).toBeGreaterThan(-1e-9);
    }
  });
});

describe('several workspace folders', () => {
  it('lays a folder out the same beneath the workspace root as when opened alone', () => {
    const app = syntheticFiles({ seed: 5 });
    const lib = syntheticFiles({ seed: 6 });

    const alone = emptyState(emptyCache());
    const before = layout(app, alone);

    // The folder's own cache, as its committed `.petri-dish/layout.json` would hold it,
    // mounted beneath the folder's prefix in a workspace with a second folder beside it.
    const combined = emptyCache();
    mountCache(combined, subCache(alone.cache, ''), 'app');
    const state = emptyState(combined);
    const tree = layout(
      [
        ...app.map((f) => ({ ...f, path: `app/${f.path}` })),
        ...lib.map((f) => ({ ...f, path: `lib/${f.path}` })),
      ],
      state,
    );

    const inside = new Map<string, { ux: number; uy: number }>();
    for (const [path, u] of unitCoords(tree)) {
      if (path.startsWith('app/')) inside.set(path.slice(4), u);
    }
    let worst = 0;
    for (const [path, u] of unitCoords(before)) {
      const v = inside.get(path)!;
      worst = Math.max(worst, Math.hypot(v.ux - u.ux, v.uy - u.uy));
    }
    expect(worst).toBeLessThan(1e-9);

    // And the split taken back out is the folder's cache again.
    expect(serializeCache(subCache(state.cache, 'app'), false)).toBe(serializeCache(alone.cache, false));
  });
});
