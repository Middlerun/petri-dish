/**
 * Size-to-radius mapping, and the hysteresis that stops trivial edits from moving
 * anything at all.
 */

export interface RadiusConfig {
  /** Floor applied to file sizes, so zero-byte files still have a visible radius. */
  minFileBytes: number;
  /** Area exponent: 1.0 is strict proportionality to bytes, lower compresses the range. */
  sizeExponent: number;
}

/**
 * Radius for a given byte count. Area is proportional to `bytes ** sizeExponent`,
 * so radius is `bytes ** (sizeExponent / 2)`.
 */
export function fileRadius(bytes: number, cfg: RadiusConfig): number {
  return Math.pow(Math.max(bytes, cfg.minFileBytes), cfg.sizeExponent / 2);
}

/**
 * Returns the radius the layout should actually use.
 *
 * A node keeps its previously laid-out radius until the true radius has moved by more
 * than `tau` in log space. This is what makes a one-byte edit cost literally nothing:
 * the radius does not change, so the directory is never marked dirty, so nothing moves.
 *
 * Deliberately hysteresis rather than snapping to a fixed geometric ladder — a ladder
 * flaps back and forth when a value happens to sit on a boundary.
 */
export function applyHysteresis(trueRadius: number, laidOutRadius: number, tau: number): number {
  if (laidOutRadius <= 0) return trueRadius;
  return Math.abs(Math.log(trueRadius / laidOutRadius)) < tau ? laidOutRadius : trueRadius;
}
