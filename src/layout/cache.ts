/**
 * Persisted layout geometry.
 *
 * Positions are stored in **parent-relative unit coordinates**: each child's offset
 * divided by its parent's radius. That choice is what makes the map stable. When a
 * directory's radius changes — which happens on any content change anywhere beneath it —
 * the stored coordinates are untouched and the whole subtree simply scales. The
 * arrangement a user has learned is preserved exactly; only its size breathes.
 *
 * Radii are deliberately *not* stored. They are always recomputed from file sizes, so a
 * stale cache can never disagree with the filesystem about how big anything is, and the
 * file stays small.
 */

export const CACHE_VERSION = 1;

export interface DirCache {
  /** Fingerprint of the child names and their radii; see `hashShape`. */
  shapeHash: number;
  children: Map<string, readonly [number, number]>;
}

export interface LayoutCache {
  dirs: Map<string, DirCache>;
}

export function emptyCache(): LayoutCache {
  return { dirs: new Map() };
}

interface SerializedDir {
  k: string;
  c: Record<string, [number, number]>;
}

interface SerializedCache {
  v: number;
  dirs: Record<string, SerializedDir>;
}

/** Six decimal places is well below one screen pixel at any zoom the camera allows. */
function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

export function serializeCache(cache: LayoutCache, pretty: boolean): string {
  const dirs: Record<string, SerializedDir> = {};
  // Sorted keys so the file diffs cleanly when it is committed to a repository.
  for (const path of [...cache.dirs.keys()].sort()) {
    const dir = cache.dirs.get(path)!;
    const children: Record<string, [number, number]> = {};
    for (const name of [...dir.children.keys()].sort()) {
      const [ux, uy] = dir.children.get(name)!;
      children[name] = [round(ux), round(uy)];
    }
    dirs[path] = { k: dir.shapeHash.toString(16), c: children };
  }
  const out: SerializedCache = { v: CACHE_VERSION, dirs };
  return JSON.stringify(out, null, pretty ? 2 : 0);
}

/**
 * Parses a cache file. Anything malformed is dropped rather than thrown, because a bad
 * cache should cost a cold-start relayout, never a broken map.
 */
export function parseCache(json: string): LayoutCache {
  const cache = emptyCache();
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return cache;
  }
  if (typeof raw !== 'object' || raw === null) return cache;
  const parsed = raw as Partial<SerializedCache>;
  if (parsed.v !== CACHE_VERSION || typeof parsed.dirs !== 'object' || parsed.dirs === null) {
    return cache;
  }

  for (const [path, dir] of Object.entries(parsed.dirs)) {
    if (typeof dir !== 'object' || dir === null) continue;
    const shapeHash = Number.parseInt(String(dir.k), 16);
    if (!Number.isFinite(shapeHash)) continue;
    const children = new Map<string, readonly [number, number]>();
    for (const [name, pair] of Object.entries(dir.c ?? {})) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const [ux, uy] = pair;
      if (typeof ux !== 'number' || typeof uy !== 'number') continue;
      if (!Number.isFinite(ux) || !Number.isFinite(uy)) continue;
      children.set(name, [ux, uy]);
    }
    cache.dirs.set(path, { shapeHash, children });
  }
  return cache;
}
