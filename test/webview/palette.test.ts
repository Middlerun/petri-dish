import { describe, expect, it } from 'vitest';
import { emptyCache } from '../../src/layout/cache.js';
import { emptyState, relayout } from '../../src/layout/layoutTree.js';
import { DEFAULT_LAYOUT_CONFIG } from '../../src/layout/types.js';
import { FLAG_DIR, unpackNames, type PackedTree } from '../../src/shared/protocol.js';
import { lightness, srgbToOklab, unpackRgba } from '../../src/webview/color.js';
import {
  applyRequestedColors,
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
  it('tints files with their icon colour, at the file lightness, keeping the contrast', () => {
    const tree = pack([
      { path: 'a/x.ts', size: 900 },
      { path: 'a/y.ts', size: 700 },
      { path: 'a/z.json', size: 800 },
      { path: 'a/w.unknown', size: 600 },
    ]);
    const names = unpackNames(tree);
    // A dark blue and a bright yellow, as a sidebar icon theme might use.
    const icons: Record<string, string> = { 'x.ts': '#1f4e79', 'y.ts': '#1f4e79', 'z.json': '#f5de19' };
    const colors = buildColors(tree, names, (name) => icons[name]);
    const at = (name: string): number => colors[names.indexOf(name)]!;

    expect(at('x.ts')).toBe(at('y.ts'));
    const blue = srgbToOklab(unpackRgba(at('x.ts')));
    const yellow = srgbToOklab(unpackRgba(at('z.json')));
    // The icon's hue survives: blue stays blue, yellow stays yellow.
    expect(blue.b).toBeLessThan(0);
    expect(yellow.b).toBeGreaterThan(0);
    // But both are brought to the same lightness, whatever the icon's own.
    expect(Math.abs(blue.L - yellow.L)).toBeLessThan(0.01);
    // A file with no icon colour still gets the extension's colour it always had.
    expect(at('w.unknown')).toBe(buildColors(tree, names)[names.indexOf('w.unknown')]);
    expect(worstContrast(tree, colors).file).toBeGreaterThanOrEqual(MIN_FILE_CONTRAST);
  });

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

describe('applyRequestedColors', () => {
  function pathsOf(tree: PackedTree, names: string[]): string[] {
    const paths: string[] = new Array(tree.parent.length);
    paths[0] = '';
    for (let i = 1; i < tree.parent.length; i++) {
      const p = paths[tree.parent[i]!]!;
      paths[i] = p === '' ? names[i]! : `${p}/${names[i]!}`;
    }
    return paths;
  }

  function hexOf(packed: number): string {
    const c = unpackRgba(packed);
    return `#${[c.r, c.g, c.b]
      .map((v) =>
        Math.round(v * 255)
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')}`;
  }

  it('changes only the directory that was recoloured', () => {
    // Recolouring a directory must not ripple through its subtree: every other node keeps
    // exactly the colour it had.
    const tree = pack(syntheticFiles({ seed: 12, depth: 4, branching: 2, filesPerDir: 3 }));
    const names = unpackNames(tree);
    const paths = pathsOf(tree, names);
    const defaults = buildColors(tree, names);
    const styled = applyRequestedColors(
      defaults,
      paths.map((p) => (p === 'dir0' ? '#f2e6c8' : null)),
    );
    const target = paths.indexOf('dir0');
    for (let i = 0; i < defaults.length; i++) {
      if (i === target) expect(hexOf(styled[i]!)).toBe('#f2e6c8');
      else expect(styled[i]).toBe(defaults[i]);
    }
  });

  it('uses the chosen colour exactly, even where it is close to its parent', () => {
    const tree = pack(syntheticFiles({ seed: 14, depth: 2, branching: 2, filesPerDir: 2 }));
    const names = unpackNames(tree);
    const paths = pathsOf(tree, names);
    const defaults = buildColors(tree, names);
    // The root's own default colour: as close to its parent as a colour can be.
    const same = hexOf(defaults[0]!);
    const styled = applyRequestedColors(
      defaults,
      paths.map((p) => (p === 'dir0' ? same : null)),
    );
    expect(hexOf(styled[paths.indexOf('dir0')]!)).toBe(same);
  });

  it('leaves the defaults untouched', () => {
    const tree = pack(syntheticFiles({ seed: 15, depth: 2, branching: 2, filesPerDir: 2 }));
    const names = unpackNames(tree);
    const defaults = buildColors(tree, names);
    const copy = defaults.slice();
    applyRequestedColors(defaults, new Array<string | null>(defaults.length).fill('#123456'));
    expect(Array.from(defaults)).toEqual(Array.from(copy));
  });
});
