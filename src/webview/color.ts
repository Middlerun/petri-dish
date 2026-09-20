/**
 * Colour in a perceptual space.
 *
 * Contrast has to be judged in terms of how light a colour *looks*, and HSL lightness
 * is not that: at the same HSL lightness a yellow looks far brighter than a blue. OKLab
 * (Björn Ottosson, 2020) is built so that its L channel tracks perceived lightness, so
 * a difference in L is a difference a reader can actually see, whatever the hues.
 *
 * All sRGB values here are components in [0, 1].
 */

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export interface Oklab {
  L: number;
  a: number;
  b: number;
}

function toLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function fromLinear(c: number): number {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
}

export function srgbToOklab({ r, g, b }: Rgb): Oklab {
  const lr = toLinear(r);
  const lg = toLinear(g);
  const lb = toLinear(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return {
    L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  };
}

/** Converts without clamping, so callers can tell whether the result is in gamut. */
function oklabToSrgbRaw({ L, a, b }: Oklab): Rgb {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return {
    r: fromLinear(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: fromLinear(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: fromLinear(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  };
}

function inGamut({ r, g, b }: Rgb): boolean {
  const eps = 1e-6;
  return r >= -eps && r <= 1 + eps && g >= -eps && g <= 1 + eps && b >= -eps && b <= 1 + eps;
}

function clamp01(c: Rgb): Rgb {
  return {
    r: Math.min(1, Math.max(0, c.r)),
    g: Math.min(1, Math.max(0, c.g)),
    b: Math.min(1, Math.max(0, c.b)),
  };
}

/**
 * A colour from perceptual lightness, chroma and hue (in degrees).
 *
 * Some combinations fall outside what a screen can show. Rather than clipping each
 * channel, which shifts both hue and lightness, chroma is reduced until the colour fits.
 * That keeps lightness exact — which is the property contrast depends on — and gives up
 * only saturation.
 */
export function oklch(L: number, C: number, hueDeg: number): Rgb {
  const h = (hueDeg * Math.PI) / 180;
  const cos = Math.cos(h);
  const sin = Math.sin(h);
  const at = (chroma: number): Rgb => oklabToSrgbRaw({ L, a: chroma * cos, b: chroma * sin });

  const direct = at(C);
  if (inGamut(direct)) return clamp01(direct);

  let lo = 0;
  let hi = C;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (inGamut(at(mid))) lo = mid;
    else hi = mid;
  }
  return clamp01(at(lo));
}

/** Perceived lightness, 0 (black) to 1 (white). */
export function lightness(c: Rgb): number {
  return srgbToOklab(c).L;
}

/** The same hue and as much of the same chroma as fits, at a different lightness. */
export function withLightness(c: Rgb, L: number): Rgb {
  const lab = srgbToOklab(c);
  const C = Math.hypot(lab.a, lab.b);
  const hueDeg = (Math.atan2(lab.b, lab.a) * 180) / Math.PI;
  return oklch(L, C, hueDeg);
}

/**
 * Adjusts a colour's lightness just enough to stand apart from a background.
 *
 * Hue and chroma are kept, so a colour someone chose still reads as that colour. If it
 * is already far enough from the background it is returned untouched. Otherwise it moves
 * in whichever direction needs the smaller change, falling back to the other direction
 * if the first would leave the permitted range.
 */
export function ensureContrast(
  candidate: Rgb,
  background: Rgb,
  minDelta: number,
  range: readonly [number, number] = [0, 1],
): Rgb {
  const lc = lightness(candidate);
  const lb = lightness(background);
  if (Math.abs(lc - lb) >= minDelta) return candidate;

  const lighter = lb + minDelta;
  const darker = lb - minDelta;
  const within = (l: number): boolean => l >= range[0] && l <= range[1];
  const lighterFits = within(lighter);
  const darkerFits = within(darker);
  const preferLighter = lc >= lb;

  const target =
    lighterFits && (preferLighter || !darkerFits)
      ? lighter
      : darkerFits
        ? darker
        : // Neither fits inside the range: take whichever extreme is further away.
          Math.abs(range[1] - lb) >= Math.abs(lb - range[0])
          ? range[1]
          : range[0];

  return withLightness(candidate, target);
}

/** Parses `#rrggbb`. Callers are expected to have validated the format already. */
export function hexToRgb(hex: string): Rgb {
  const value = Number.parseInt(hex.slice(1), 16);
  return { r: ((value >> 16) & 0xff) / 255, g: ((value >> 8) & 0xff) / 255, b: (value & 0xff) / 255 };
}

export function rgbToHex(c: Rgb): string {
  const byte = (v: number): string =>
    Math.round(Math.min(1, Math.max(0, v)) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${byte(c.r)}${byte(c.g)}${byte(c.b)}`;
}

/** Packs into the little-endian RGBA word the instance buffer expects. */
export function packRgba(c: Rgb, alpha = 1): number {
  const byte = (v: number): number => Math.round(Math.min(1, Math.max(0, v)) * 255);
  return ((byte(alpha) << 24) | (byte(c.b) << 16) | (byte(c.g) << 8) | byte(c.r)) >>> 0;
}

export function unpackRgba(packed: number): Rgb {
  return {
    r: (packed & 0xff) / 255,
    g: ((packed >>> 8) & 0xff) / 255,
    b: ((packed >>> 16) & 0xff) / 255,
  };
}
