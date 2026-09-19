import { FLAG_DIR, type PackedTree } from '../shared/protocol.js';
import { hashString } from '../layout/hash.js';
import { ensureContrast, lightness, oklch, packRgba, unpackRgba, type Rgb } from './color.js';

/**
 * Smallest perceived-lightness difference (OKLab ΔL) between a directory and the
 * directory it sits inside. A directory's fill is drawn directly on its parent's, so
 * this is the contrast that makes nesting visible at all.
 */
export const MIN_DIRECTORY_CONTRAST = 0.08;

/** Smallest perceived-lightness difference between a file and its directory. */
export const MIN_FILE_CONTRAST = 0.12;

/**
 * Lightness range for directories. Dark, so files stand out against them, and wide
 * enough to hold a guaranteed step in either direction from any point inside it.
 */
const DIRECTORY_L: readonly [number, number] = [0.21, 0.47];
const ROOT_L = 0.29;
/** How far beyond the minimum a directory may step, varied per directory by hash. */
const STEP_SPREAD = 0.04;
const DIRECTORY_CHROMA = 0.04;

const FILE_L = 0.72;
const FILE_CHROMA = 0.12;

/**
 * Headroom for rounding to 8 bits per channel. Contrast is checked against the packed
 * colours that are actually drawn, and quantisation can move lightness by a few
 * thousandths, which would otherwise shave the guarantee.
 */
const QUANTISATION_MARGIN = 0.006;

/** Hash to [0, 1). */
function unit(hash: number): number {
  return hash / 0x100000000;
}

/**
 * Default colours, used until something is styled explicitly.
 *
 * **Directories are coloured relative to their actual parent.** Each is placed a fixed
 * perceptual step lighter or darker than the directory containing it, so nesting is
 * visible at every level. Assigning lightness by depth instead cannot do that: it needs
 * a step per level, and a dozen levels of visible steps do not fit in the range of
 * lightness that still works as a dark background. Stepping away from the parent in
 * alternating directions fits any depth. The direction is chosen by which half of the
 * range the parent sits in, so it always has room.
 *
 * **Contrast is measured in OKLab**, whose lightness tracks what the eye sees. The
 * previous scheme stepped HSL lightness, where a yellow looks much brighter than a blue
 * at the same value — so the hue each directory took from its name could cancel the
 * step entirely. Measured on the test repo, the median directory-to-parent difference was
 * 0.021, and 83% of directories were below 0.04.
 *
 * **Files** are hued by extension, so every `.ts` in the repository shares a colour, and
 * all sit at one perceptual lightness, well above the directory range. Having a single
 * lightness matters here: if the colour for an extension depended on how dark its folder
 * happened to be, the same extension would look different in different places.
 *
 * Every colour is also passed through `ensureContrast` against its parent's final,
 * packed colour. With the defaults above this never changes anything. It is there so the
 * guarantee survives colours that come from somewhere else, such as a directory the user
 * has styled by hand.
 */
export function buildColors(tree: PackedTree, names: string[]): Uint32Array {
  const n = tree.parent.length;
  const colors = new Uint32Array(n);
  /** The colour actually drawn for each node, after packing, so children compare against the real thing. */
  const drawn: Rgb[] = new Array<Rgb>(n);
  const extHue = new Map<string, number>();
  const mid = (DIRECTORY_L[0] + DIRECTORY_L[1]) / 2;

  // Parents always precede their children in a packed tree, so one forward pass works.
  for (let i = 0; i < n; i++) {
    const name = names[i] ?? '';
    const parent = tree.parent[i]!;
    let color: Rgb;

    if (parent < 0) {
      color = oklch(ROOT_L, DIRECTORY_CHROMA, unit(hashString(name)) * 360);
    } else if (tree.flags[i]! & FLAG_DIR) {
      const background = drawn[parent]!;
      const parentL = lightness(background);
      // Hue and step size come from the name alone, so `src`, `__tests__` and the like
      // look alike wherever they appear.
      const hue = unit(hashString(name)) * 360;
      const step =
        MIN_DIRECTORY_CONTRAST + QUANTISATION_MARGIN + unit(hashString(`${name}\u0001`)) * STEP_SPREAD;

      let target = parentL < mid ? parentL + step : parentL - step;
      if (target > DIRECTORY_L[1] || target < DIRECTORY_L[0]) {
        target = parentL < mid ? parentL - step : parentL + step;
      }
      color = ensureContrast(
        oklch(target, DIRECTORY_CHROMA, hue),
        background,
        MIN_DIRECTORY_CONTRAST + QUANTISATION_MARGIN,
        DIRECTORY_L,
      );
    } else {
      const dot = name.lastIndexOf('.');
      const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
      let hue = extHue.get(ext);
      if (hue === undefined) {
        // Golden-angle stepping keeps adjacent extensions visually distinct.
        hue = (hashString(ext) * 137.508) % 360;
        extHue.set(ext, hue);
      }
      color = ensureContrast(
        oklch(FILE_L, FILE_CHROMA, hue),
        drawn[parent]!,
        MIN_FILE_CONTRAST + QUANTISATION_MARGIN,
      );
    }

    colors[i] = packRgba(color);
    drawn[i] = unpackRgba(colors[i]!);
  }

  return colors;
}
