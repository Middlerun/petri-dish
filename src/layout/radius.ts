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
 * Rounds a file's radius to a fixed ladder of sizes, in log space.
 *
 * A file's exact byte count is noise: every save moves it, and a map that moved with it
 * would never be still. Rounding to a ladder of `tau`-wide steps means an ordinary edit
 * leaves the radius bit-identical, so the directory's fingerprint is unchanged, so nothing
 * is re-solved and nothing moves — at no cost, and without remembering anything.
 *
 * This replaced hysteresis, which held a node at its previous radius until the true one
 * had moved by `tau`. That did the same job but made a radius depend on the radii before
 * it, which is a history: two people at the same commit could disagree about how big a
 * file was, by up to `tau`, according to how they had got there.
 *
 * A ladder was rejected for that job once, on the grounds that a value sitting on a
 * boundary flaps between two steps. It does — but each flap is a `tau` change in radius,
 * which is a fraction of a percent, and it is *deterministic*: the same bytes always give
 * the same rung, so the flapping is between two maps everyone agrees on rather than a
 * drift nobody can reproduce. The layout now varies continuously with the radius, so a
 * rung change moves things by a proportionally tiny amount instead of re-solving from
 * remembered positions.
 *
 * Files only. A directory's radius comes from its contents, and rounding that as well
 * would cost a shaped directory the guarantee that it covers the area its circle did.
 */
export function quantiseRadius(trueRadius: number, tau: number): number {
  if (!(trueRadius > 0)) return trueRadius;
  return Math.exp(Math.round(Math.log(trueRadius) / tau) * tau);
}
