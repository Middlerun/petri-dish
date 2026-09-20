import { joinMapPath, underPrefix } from '../shared/mapPaths.js';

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

/**
 * Bumped whenever the stored geometry changes meaning. Version 2 added homes; a version 1
 * cache records only where nodes had been pushed to, which would have baked any existing
 * displacement in as permanent, so older caches are discarded and laid out afresh once.
 */
export const CACHE_VERSION = 2;

export interface DirCache {
  /** Fingerprint of the child names and their radii; see `hashShape`. */
  shapeHash: number;
  /** Where each child currently is, in unit coordinates. */
  children: Map<string, readonly [number, number]>;
  /**
   * Where each child *belongs*: the position it was given when first placed, in the
   * directory's own layout units rather than unit coordinates.
   *
   * A child pushed aside by a neighbour that grew is displaced from its home, not moved
   * to a new one. The solver starts every child at home and pulls it back there, so once
   * the neighbour shrinks again — a shape tried and reverted, a large file added and then
   * deleted — everything around it returns to exactly where it was. Without this the
   * layout only remembered where things had been pushed to, and every temporary growth
   * left the map permanently inflated.
   *
   * Stored in layout units, not normalised by the directory's size, precisely so that a
   * directory growing around a child cannot carry the child's home outward with it.
   * Homes only change when a child is first placed or the directory is re-packed.
   */
  home: Map<string, readonly [number, number]>;
}

export interface LayoutCache {
  dirs: Map<string, DirCache>;
}

export function emptyCache(): LayoutCache {
  return { dirs: new Map() };
}

/**
 * The part of a cache at or beneath one folder's prefix, re-keyed relative to the folder.
 *
 * Directory entries hold only child names, never full paths, so re-keying the entries is
 * all it takes to move a folder's geometry between the combined map and a file of its own.
 */
export function subCache(cache: LayoutCache, prefix: string): LayoutCache {
  const out = emptyCache();
  for (const [path, dir] of cache.dirs) {
    const relative = underPrefix(prefix, path);
    if (relative !== undefined) out.dirs.set(relative, dir);
  }
  return out;
}

/** Adds a folder's cache into a combined one, beneath the folder's prefix. */
export function mountCache(into: LayoutCache, sub: LayoutCache, prefix: string): void {
  for (const [path, dir] of sub.dirs) into.dirs.set(joinMapPath(prefix, path), dir);
}

interface SerializedDir {
  k: string;
  c: Record<string, [number, number]>;
  /** Homes, in layout units. */
  h: Record<string, [number, number]>;
}

interface SerializedCache {
  v: number;
  dirs: Record<string, SerializedDir>;
}

/** Six decimal places is well below one screen pixel at any zoom the camera allows. */
function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** Homes are in layout units, which run to the tens of thousands; four places is ample. */
function roundHome(value: number): number {
  return Math.round(value * 1e4) / 1e4;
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
    const home: Record<string, [number, number]> = {};
    for (const name of [...dir.home.keys()].sort()) {
      const [hx, hy] = dir.home.get(name)!;
      home[name] = [roundHome(hx), roundHome(hy)];
    }
    dirs[path] = { k: dir.shapeHash.toString(16), c: children, h: home };
  }
  const out: SerializedCache = { v: CACHE_VERSION, dirs };
  return JSON.stringify(out, null, pretty ? 2 : 0);
}

function readPairs(raw: unknown): Map<string, readonly [number, number]> {
  const pairs = new Map<string, readonly [number, number]>();
  if (typeof raw !== 'object' || raw === null) return pairs;
  for (const [name, pair] of Object.entries(raw)) {
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const [a, b] = pair;
    if (typeof a !== 'number' || typeof b !== 'number') continue;
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    pairs.set(name, [a, b]);
  }
  return pairs;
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
    const children = readPairs(dir.c);
    const home = readPairs(dir.h);
    // Every cached child must have a home; an entry that does not is laid out afresh.
    if ([...children.keys()].some((name) => !home.has(name))) continue;
    cache.dirs.set(path, { shapeHash, children, home });
  }
  return cache;
}
