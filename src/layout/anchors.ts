import { bearing } from './hash.js';
import type { SiblingInput } from './solveSiblings.js';

/**
 * Where each child would sit if nothing else were in the way.
 *
 * This is the whole of the "derived placement" experiment: the position a child wants is
 * computed from the sibling set alone — no previous positions, no cache, no record of
 * what the directory used to look like — so the layout becomes a function of the
 * repository's content and nothing else. Two properties do the work.
 *
 * **Bearing comes from the hash of the path.** A path always sets off in the same
 * direction from its parent's centre, on every machine and in every clone, and comes back
 * to it if the file is deleted and restored. That is a rule a reader can learn, rather
 * than an arrangement they have to take on trust. `seed.ts` already relies on this for
 * newly added nodes; here it applies to every node, always.
 *
 * **Distance comes from the size distribution.** A child sits where the cumulative area
 * of everything at least as large as it runs out, so large children gather near the
 * middle and small ones toward the rim — which is also roughly how a dense packing
 * arranges itself, so the solver has less to undo. Adding a sibling shifts every quantile
 * slightly, moving every anchor slightly: the response to a change is continuous rather
 * than combinatorial, and that is what makes the arrangement stable.
 *
 * `spread` sets how far out the outermost anchors land, in multiples of the radius of a
 * disc with the same total area as the children. At 1 the anchors ask for a packing with
 * no gaps at all, which is impossible, and the overlap solver opens them out to whatever
 * is achievable — which turns out to be denser than starting them apart and leaving them
 * there. Below 1 it is denser still, but the further the solver has to move a child from
 * where the content put it, the less the result is determined by the content.
 *
 * **What was tried and rejected.** Advancing the angle with the cumulative area instead
 * of hashing it lays the children along a spiral, the way a sunflower packs its seeds,
 * and gains two or three points of density — but it makes every bearing a function of
 * every sibling's size, so an ordinary edit rotates the directory. Measured, that cost
 * five to sixteen times the stability for those two points. Drawing the children inward
 * along their own bearings after solving gains about the same and costs about as much.
 * The clumps a hashed bearing leaves are the price of a bearing that never moves.
 */
export function idealAnchors(
  items: readonly SiblingInput[],
  spread: number,
): Array<readonly [number, number]> {
  const n = items.length;
  if (n === 0) return [];

  let total = 0;
  for (const item of items) total += item.r * item.r;
  if (total <= 0) return items.map(() => [0, 0] as const);

  // Largest first. Ties break on the hash and then the name, never on array order, so
  // the result cannot depend on how the filesystem happened to enumerate the directory.
  const order = items
    .map((_, i) => i)
    .sort((a, b) => {
      const byRadius = items[b]!.r - items[a]!.r;
      if (byRadius !== 0) return byRadius;
      const byHash = items[a]!.hash - items[b]!.hash;
      return byHash !== 0 ? byHash : items[a]!.key < items[b]!.key ? -1 : 1;
    });

  // Each child sits where the area of everything strictly larger than it runs out — the
  // *start* of its own band, not the middle of it. That puts the largest child exactly at
  // the centre, which is where it belongs: an only child should fill its parent, and
  // measuring the midpoint instead left it stranded at 0.7 of the radius with the parent
  // grown to 1.76x the size it needed. Directories with a single child are the most
  // common kind there is, so that one line cost more density than everything else
  // combined.
  const reach = Math.sqrt(total) * spread;
  const out = new Array<readonly [number, number]>(n);
  let covered = 0;
  for (const i of order) {
    const rho = reach * Math.sqrt(covered / total);
    covered += items[i]!.r * items[i]!.r;
    const theta = bearing(items[i]!.hash);
    out[i] = [Math.cos(theta) * rho, Math.sin(theta) * rho] as const;
  }
  return out;
}
