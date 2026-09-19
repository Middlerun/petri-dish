import { describe, expect, it } from 'vitest';
import { emptyCache } from '../../src/layout/cache.js';
import { emptyState, relayout } from '../../src/layout/layoutTree.js';
import { DEFAULT_LAYOUT_CONFIG } from '../../src/layout/types.js';
import { buildTree } from '../../src/worker/tree.js';
import { syntheticFiles } from './fixtures.js';

function layout(seed: number) {
  const tree = buildTree(syntheticFiles({ seed }), 'root');
  relayout(tree, emptyState(emptyCache()), DEFAULT_LAYOUT_CONFIG);
  return tree;
}

describe('cold-start layout', () => {
  it('leaves no two siblings overlapping', () => {
    const tree = layout(1);
    let worst = 0;
    for (let p = 0; p < tree.n; p++) {
      const kids = tree.children[p]!;
      for (let i = 0; i < kids.length; i++) {
        for (let j = i + 1; j < kids.length; j++) {
          const a = kids[i]!;
          const b = kids[j]!;
          const gap =
            Math.hypot(tree.x[a]! - tree.x[b]!, tree.y[a]! - tree.y[b]!) - tree.r[a]! - tree.r[b]!;
          worst = Math.min(worst, gap / (tree.r[a]! + tree.r[b]!));
        }
      }
    }
    // Negative means penetration; a hair of float slop is fine, real overlap is not.
    expect(worst).toBeGreaterThan(-1e-9);
  });

  it('keeps every child strictly inside its parent', () => {
    const tree = layout(2);
    for (let p = 0; p < tree.n; p++) {
      for (const k of tree.children[p]!) {
        const reach =
          Math.hypot(tree.x[k]! - tree.x[p]!, tree.y[k]! - tree.y[p]!) + tree.r[k]!;
        expect(reach).toBeLessThanOrEqual(tree.r[p]! + 1e-9);
      }
    }
  });

  it('is deterministic: the same input produces bit-identical geometry', () => {
    // This is what lets two clones of a repository render the same map with no shared
    // state, and it is why nothing in the layout may consult Math.random.
    const a = layout(3);
    const b = layout(3);
    expect(Array.from(a.x)).toEqual(Array.from(b.x));
    expect(Array.from(a.y)).toEqual(Array.from(b.y));
    expect(Array.from(a.r)).toEqual(Array.from(b.r));
  });

  it('gives a directory the total size of its contents', () => {
    const files = syntheticFiles({ seed: 4, depth: 2, branching: 2, filesPerDir: 3 });
    const tree = buildTree(files, 'root');
    const total = files.reduce((sum, f) => sum + f.size, 0);
    expect(tree.size[0]).toBe(total);
  });

  it('orders siblings so that a larger directory never has a smaller radius than its contents', () => {
    const tree = layout(5);
    for (let p = 0; p < tree.n; p++) {
      for (const k of tree.children[p]!) {
        expect(tree.r[p]!).toBeGreaterThan(tree.r[k]!);
      }
    }
  });
});
