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
 * Fingerprint of a directory's children: their names *and* their exact radii.
 *
 * This is the whole cache-invalidation mechanism. If the fingerprint matches, nothing
 * about this directory's layout problem has changed and its stored arrangement can be
 * reused untouched; if it differs, the directory is solved again. Because a directory's
 * own radius feeds its parent's fingerprint, changes propagate upward exactly as far as
 * they actually matter and no further.
 *
 * Radii are compared exactly, bit for bit, rather than bucketed. The layout is a function
 * of the content, and the cache is only a memo for that function — so it has to be keyed
 * on everything the function reads, or it hands back an arrangement computed for
 * different sizes and the map quietly stops being what the content implies. A file's
 * radius is already rounded to a ladder (`quantiseRadius`), which is what keeps an
 * ordinary edit from changing any fingerprint at all; bucketing here as well bought
 * nothing and cost that guarantee.
 */
export function hashShape(entries: readonly (readonly [string, number])[]): number {
  const sorted = [...entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const bits = new DataView(new ArrayBuffer(8));
  let h = 0x811c9dc5;
  for (const [name, radius] of sorted) {
    for (let i = 0; i < name.length; i++) {
      h ^= name.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    bits.setFloat64(0, radius);
    h ^= bits.getUint32(0);
    h = Math.imul(h, 0x01000193);
    h ^= bits.getUint32(4);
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
