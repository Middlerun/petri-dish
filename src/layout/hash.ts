/**
 * Deterministic hashing. Every layout decision that would otherwise need a random
 * number is derived from a path hash instead, so the same repo produces the same map
 * on every machine and in every clone.
 */

/** FNV-1a, 32-bit. */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Fingerprint of a directory's children: their names *and* their sizes.
 *
 * This is the whole cache-invalidation mechanism. If the fingerprint matches, nothing
 * about this directory's layout problem has changed and its stored arrangement can be
 * reused untouched; if it differs, the directory is re-solved. Because a directory's own
 * radius feeds its parent's fingerprint, changes propagate upward exactly as far as they
 * actually matter and no further.
 *
 * Radii are quantised in log space at the same threshold hysteresis uses, so a change too
 * small to move anything does not invalidate anything either. A radius sitting exactly on
 * a quantisation boundary can flip the fingerprint spuriously, but the cost is one
 * warm-started re-solve that lands back on the same answer — not a visible jump.
 */
export function hashShape(entries: readonly (readonly [string, number])[], tau: number): number {
  const sorted = [...entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  let h = 0x811c9dc5;
  for (const [name, radius] of sorted) {
    for (let i = 0; i < name.length; i++) {
      h ^= name.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    const bucket = radius > 0 ? Math.round(Math.log(radius) / tau) : 0;
    h ^= bucket;
    h = Math.imul(h, 0x01000193);
    h ^= 0x1f;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Maps a hash onto [0, 2π) — a node's stable bearing from its parent's centre. */
export function bearing(hash: number): number {
  return (hash / 0x100000000) * Math.PI * 2;
}
