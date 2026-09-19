import { FLAG_DIR, type PackedTree } from '../shared/protocol.js';
import { hashString } from '../layout/hash.js';

/** Packs r,g,b,a (0-255) into a little-endian uint32 for the instance buffer. */
function rgba(r: number, g: number, b: number, a: number): number {
  return (a << 24) | (b << 16) | (g << 8) | r;
}

function hslToRgba(h: number, s: number, l: number, a: number): number {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = l - c / 2;
  return rgba(
    Math.round((r + m) * 255),
    Math.round((g + m) * 255),
    Math.round((b + m) * 255),
    Math.round(a * 255),
  );
}

/**
 * Default colours, used until a directory is styled explicitly.
 *
 * Files are hued by extension so that every `.ts` in the repo shares a colour, which
 * turns out to be the single most useful thing the map can tell you at a glance.
 * Directories get a desaturated hue from their own path and darken with depth, so
 * nesting reads as depth rather than as noise.
 */
export function buildColors(tree: PackedTree, names: string[]): Uint32Array {
  const colors = new Uint32Array(tree.parent.length);
  const extHue = new Map<string, number>();

  for (let i = 0; i < colors.length; i++) {
    const name = names[i] ?? '';
    if (tree.flags[i]! & FLAG_DIR) {
      const hue = (hashString(name) % 360) + (tree.depth[i]! * 37) % 360;
      const depth = tree.depth[i]!;
      colors[i] = hslToRgba(hue, 0.16, Math.max(0.1, 0.30 - depth * 0.022), 1);
    } else {
      const dot = name.lastIndexOf('.');
      const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
      let hue = extHue.get(ext);
      if (hue === undefined) {
        // Golden-angle stepping keeps adjacent extensions visually distinct.
        hue = (hashString(ext) * 137.508) % 360;
        extHue.set(ext, hue);
      }
      colors[i] = hslToRgba(hue, 0.55, 0.58, 1);
    }
  }
  return colors;
}

/** Number of distinct node ids the tree covers. */
export function nodeCount(tree: PackedTree): number {
  return tree.parent.length;
}
