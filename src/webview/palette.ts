import { FLAG_DIR, type PackedTree } from '../shared/protocol.js';
import { hashString } from '../layout/hash.js';
import {
  ensureContrast,
  hexToRgb,
  lightness,
  oklch,
  packRgba,
  unpackRgba,
  withLightness,
  type Rgb,
} from './color.js';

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
 * The lightness a directory should take, given its parent's: a step towards whichever end
 * of the range has more room. That is what makes nesting alternate lighter and darker at
 * any depth, and the range is wide enough that the step always fits.
 */
function stepFrom(parentL: number, step: number): number {
  const mid = (DIRECTORY_L[0] + DIRECTORY_L[1]) / 2;
  return parentL < mid ? parentL + step : parentL - step;
}

/**
 * Default fill colours for every node.
 *
 * **Directories are coloured relative to their parent.** Each is placed a fixed perceptual
 * step lighter or darker than the directory containing it, so nesting is visible at every
 * level. Assigning lightness by depth instead cannot do that: it needs a step per level,
 * and a dozen levels of visible steps do not fit in the range of lightness that still works
 * as a dark background. Stepping away from the parent in alternating directions fits any
 * depth.
 *
 * **Contrast is measured in OKLab**, whose lightness tracks what the eye sees. HSL
 * lightness does not — a yellow looks much brighter than a blue at the same value — and
 * stepping it left 83% of the test repo's directories almost indistinguishable from their
 * parents.
 *
 * **Files** take the colour of their icon in the Explorer's icon theme, when there is one,
 * so a file on the map is the colour a reader already associates with its type. Only the
 * icon's hue and chroma are kept: every file sits at one perceptual lightness, well above
 * the directory range, because an icon's own lightness was chosen for a sidebar, not to
 * stand out against a directory. Files without an icon colour are hued by extension, so
 * every `.xyz` still shares one.
 *
 * These colours depend on the tree alone, never on styling. A directory given a colour by
 * hand is painted over them (`applyRequestedColors`) and changes nothing else: its
 * subdirectories and files keep exactly the colours they had.
 */
export function buildColors(
  tree: PackedTree,
  names: string[],
  /** A file's icon colour, `#rrggbb`, when the icon theme gives it one. */
  iconColor: (name: string) => string | undefined = () => undefined,
): Uint32Array {
  const n = tree.parent.length;
  const colors = new Uint32Array(n);
  /** The colour actually drawn for each directory, after packing, so children compare against the real thing. */
  const drawn: Rgb[] = new Array<Rgb>(n);
  const drawnL = new Float64Array(n);
  /** File colours, by icon colour or by extension, since thousands of files share a few. */
  const fileColor = new Map<string, { rgb: Rgb; packed: number; L: number }>();
  const dirMin = MIN_DIRECTORY_CONTRAST + QUANTISATION_MARGIN;
  const fileMin = MIN_FILE_CONTRAST + QUANTISATION_MARGIN;

  // Parents always precede their children in a packed tree, so one forward pass works.
  for (let i = 0; i < n; i++) {
    const name = names[i] ?? '';
    const parent = tree.parent[i]!;

    if (!(tree.flags[i]! & FLAG_DIR)) {
      const icon = iconColor(name);
      const dot = name.lastIndexOf('.');
      const key = icon ?? `.${dot > 0 ? name.slice(dot + 1).toLowerCase() : ''}`;
      let base = fileColor.get(key);
      if (!base) {
        const rgb = icon
          ? withLightness(hexToRgb(icon), FILE_L)
          : // Golden-angle stepping keeps adjacent extensions visually distinct.
            oklch(FILE_L, FILE_CHROMA, (hashString(key.slice(1)) * 137.508) % 360);
        const packed = packRgba(rgb);
        base = { rgb, packed, L: lightness(unpackRgba(packed)) };
        fileColor.set(key, base);
      }
      // With directories held to their range this never adjusts anything; it keeps the
      // guarantee honest if either range is ever changed.
      colors[i] =
        parent < 0 || Math.abs(base.L - drawnL[parent]!) >= fileMin
          ? base.packed
          : packRgba(ensureContrast(base.rgb, drawn[parent]!, fileMin));
      // Files have no children, so their drawn colour is never needed again.
      continue;
    }

    // Hue and step size come from the name alone, so `src`, `__tests__` and the like look
    // alike wherever they appear.
    const hue = unit(hashString(name)) * 360;
    let color: Rgb;
    if (parent < 0) {
      color = oklch(ROOT_L, DIRECTORY_CHROMA, hue);
    } else {
      const step = dirMin + unit(hashString(`${name}\u0001`)) * STEP_SPREAD;
      color = ensureContrast(
        oklch(stepFrom(drawnL[parent]!, step), DIRECTORY_CHROMA, hue),
        drawn[parent]!,
        dirMin,
        DIRECTORY_L,
      );
    }

    colors[i] = packRgba(color);
    drawn[i] = unpackRgba(colors[i]!);
    drawnL[i] = lightness(drawn[i]!);
  }

  return colors;
}

/**
 * Paints hand-picked colours over the defaults.
 *
 * Exactly as chosen, and only on the directory they were chosen for. Nothing is adjusted
 * for contrast, in either direction: the chosen colour is not nudged away from its
 * surroundings, and nothing around it changes to make room for it.
 *
 * @param requested per node, a `#rrggbb` fill, or null to keep the default.
 */
export function applyRequestedColors(
  defaults: Uint32Array,
  requested: ArrayLike<string | null>,
): Uint32Array {
  const colors = defaults.slice();
  for (let i = 0; i < colors.length; i++) {
    const hex = requested[i];
    if (hex) colors[i] = packRgba(hexToRgb(hex));
  }
  return colors;
}
