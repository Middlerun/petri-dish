/**
 * Finding files and directories on the map by name.
 *
 * Ranked the way a reader expects from a file finder: an exact name first, then names that
 * start with what was typed, then names containing it — earlier and at a word boundary
 * beating later and mid-word — then names that merely contain its letters in order. A
 * query with a `/` in it is matched against the whole path instead, so `ui/button` finds
 * `apps/web/ui/Button.tsx`.
 */

export interface SearchHit {
  node: number;
  score: number;
}

/** A character that starts a new word in a file name. */
function isBoundary(text: string, at: number): boolean {
  if (at === 0) return true;
  const before = text[at - 1]!;
  if ('./-_ '.includes(before)) return true;
  // camelCase: a capital after a lower-case letter or digit.
  const here = text[at]!;
  return here !== here.toLowerCase() && before === before.toLowerCase() && before !== before.toUpperCase();
}

/**
 * How well `target` matches `query`, higher being better, or null if it does not. Both are
 * compared ignoring case; `original` is the target as written, for word boundaries.
 */
export function score(query: string, original: string): number | null {
  const target = original.toLowerCase();
  if (target === query) return 1000;
  if (target.startsWith(query)) return 900 - target.length * 0.1;
  const at = target.indexOf(query);
  if (at >= 0) return (isBoundary(original, at) ? 800 : 700) - at - target.length * 0.1;
  if (query.length < 2) return null;

  // The query's letters in order, anywhere: `apsvc` in `appointment.service`. Runs of
  // consecutive letters and letters at word boundaries score higher, gaps lower.
  let total = 0;
  let from = 0;
  let run = 0;
  for (const ch of query) {
    const found = target.indexOf(ch, from);
    if (found < 0) return null;
    run = found === from ? run + 1 : 0;
    total += 1 + run * 2 + (isBoundary(original, found) ? 3 : 0) - Math.min(3, (found - from) * 0.1);
    from = found + 1;
  }
  return Math.min(500, 100 + total * 10) - target.length * 0.1;
}

/**
 * Every node matching `query`, best first; ties go to the shorter path. Empty for an empty
 * query. The root, which has no name, is never a match.
 */
export function search(query: string, names: readonly string[], paths: readonly string[]): SearchHit[] {
  const q = query.trim().toLowerCase();
  if (q === '') return [];
  const byPath = q.includes('/');
  const hits: SearchHit[] = [];
  for (let i = 1; i < names.length; i++) {
    const s = score(q, byPath ? paths[i]! : names[i]!);
    if (s !== null) hits.push({ node: i, score: s });
  }
  hits.sort((a, b) => b.score - a.score || paths[a.node]!.length - paths[b.node]!.length);
  return hits;
}

/**
 * Which nodes stay lit while searching: the matches, and every directory containing one, so
 * the way to each match stays visible from far out. Everything else is dimmed.
 */
export function litForSearch(hits: readonly SearchHit[], parent: Int32Array): Uint8Array {
  const lit = new Uint8Array(parent.length);
  for (const { node } of hits) {
    for (let i = node; i >= 0 && !lit[i]; i = parent[i]!) lit[i] = 1;
  }
  return lit;
}
