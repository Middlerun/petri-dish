import { describe, expect, it } from 'vitest';
import { emptyCache } from '../../src/layout/cache.js';
import { emptyState, relayout } from '../../src/layout/layoutTree.js';
import { DEFAULT_LAYOUT_CONFIG } from '../../src/layout/types.js';
import { FLAG_DIR, unpackNames, type PackedTree } from '../../src/shared/protocol.js';
import { lightness, unpackRgba } from '../../src/webview/color.js';
import {
  buildColors,
  MIN_DIRECTORY_CONTRAST,
  MIN_FILE_CONTRAST,
} from '../../src/webview/palette.js';
import type { ScannedFile } from '../../src/worker/scanGit.js';
import { packTree } from '../../src/worker/serialize.js';
import { buildTree } from '../../src/worker/tree.js';
import { syntheticFiles } from '../layout/fixtures.js';

function pack(files: readonly ScannedFile[]): PackedTree {
  const tree = buildTree(files, 'root');
  relayout(tree, emptyState(emptyCache()), DEFAULT_LAYOUT_CONFIG);
  return packTree(tree);
}

/** Smallest parent-to-child lightness difference, measured on the packed output. */
function worstContrast(tree: PackedTree, colors: Uint32Array): { dir: number; file: number } {
  const L = Array.from(colors, (c) => lightness(unpackRgba(c)));
  let dir = Infinity;
  let file = Infinity;
  for (let i = 1; i < tree.parent.length; i++) {
    const delta = Math.abs(L[i]! - L[tree.parent[i]!]!);
    if (tree.flags[i]! & FLAG_DIR) dir = Math.min(dir, delta);
    else file = Math.min(file, delta);
  }
  return { dir, file };
}

describe('buildColors', () => {
  it('separates every directory from its parent', () => {
    const tree = pack(syntheticFiles({ seed: 7, depth: 5, branching: 3, filesPerDir: 4 }));
    const { dir } = worstContrast(tree, buildColors(tree, unpackNames(tree)));
    expect(dir).toBeGreaterThanOrEqual(MIN_DIRECTORY_CONTRAST);
  });

  it('separates every file from its directory', () => {
    const tree = pack(syntheticFiles({ seed: 8, depth: 4, branching: 3, filesPerDir: 6 }));
    const { file } = worstContrast(tree, buildColors(tree, unpackNames(tree)));
    expect(file).toBeGreaterThanOrEqual(MIN_FILE_CONTRAST);
  });

  it('keeps the guarantee at any depth', () => {
    // Lightness-by-depth ran out of room around depth nine, after which every level was
    // identical. Stepping relative to the parent has to hold however deep a tree goes.
    const parts = Array.from({ length: 40 }, (_, i) => `level${i}`);
    const files: ScannedFile[] = [];
    for (let d = 1; d <= parts.length; d++) {
      files.push({ path: `${parts.slice(0, d).join('/')}/file.ts`, size: 2000 });
    }
    const tree = pack(files);
    const { dir, file } = worstContrast(tree, buildColors(tree, unpackNames(tree)));
    expect(dir).toBeGreaterThanOrEqual(MIN_DIRECTORY_CONTRAST);
    expect(file).toBeGreaterThanOrEqual(MIN_FILE_CONTRAST);
  });

  it('gives every file with the same extension the same colour', () => {
    const tree = pack(syntheticFiles({ seed: 9, depth: 4, branching: 3, filesPerDir: 4 }));
    const names = unpackNames(tree);
    const colors = buildColors(tree, names);
    const seen = new Set<number>();
    for (let i = 0; i < names.length; i++) {
      if (!(tree.flags[i]! & FLAG_DIR) && names[i]!.endsWith('.ts')) seen.add(colors[i]!);
    }
    expect(seen.size).toBe(1);
  });

  it('is deterministic', () => {
    const tree = pack(syntheticFiles({ seed: 10 }));
    const names = unpackNames(tree);
    expect(Array.from(buildColors(tree, names))).toEqual(Array.from(buildColors(tree, names)));
  });
});
