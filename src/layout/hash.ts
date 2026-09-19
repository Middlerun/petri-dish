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

/** Hash of a child-name set, used to detect "did this directory's contents change". */
export function hashChildSet(names: readonly string[]): number {
  const sorted = [...names].sort();
  let h = 0x811c9dc5;
  for (const n of sorted) {
    for (let i = 0; i < n.length; i++) {
      h ^= n.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    h ^= 0x1f;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Maps a hash onto [0, 2π) — a node's stable bearing from its parent's centre. */
export function bearing(hash: number): number {
  return (hash / 0x100000000) * Math.PI * 2;
}
