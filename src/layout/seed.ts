import { bearing } from './hash.js';

export interface PlacedCircle {
  x: number;
  y: number;
  /** Collision radius, i.e. already inflated by the sibling padding. */
  cr: number;
}

/**
 * Chooses a starting position for a node being added to an existing arrangement.
 *
 * The node is given a fixed **bearing** derived from the hash of its path, and is walked
 * outward from the centre along that bearing until it first clears everything already
 * placed. Two properties follow, and both matter more than they might appear:
 *
 *  - A given path always sets off in the same direction from its parent's centre, on
 *    every machine and in every clone. `src/auth/session.ts` is always toward the same
 *    corner of `auth`, and stays there even if it is deleted and later restored — which
 *    makes switching branches nearly free in terms of where things are.
 *  - Because it stops at the *first* gap that fits, the node lands in space that is
 *    already empty instead of being dropped on top of its neighbours and pushed out by
 *    the relaxation. That is the difference between a new file appearing in a gap and a
 *    new file visibly shoving half the directory aside.
 */
export function seedPosition(
  hash: number,
  collisionRadius: number,
  placed: readonly PlacedCircle[],
): { x: number; y: number } {
  const theta = bearing(hash);
  const dirX = Math.cos(theta);
  const dirY = Math.sin(theta);

  let reach = collisionRadius;
  for (const p of placed) {
    reach = Math.max(reach, Math.hypot(p.x, p.y) + p.cr + collisionRadius * 2);
  }

  // Fine enough to find narrow gaps, coarse enough to stay cheap on large directories.
  const step = Math.max(collisionRadius * 0.25, reach / 512);

  for (let t = 0; t <= reach; t += step) {
    const x = dirX * t;
    const y = dirY * t;
    if (clears(x, y, collisionRadius, placed)) return { x, y };
  }

  // Nothing along the ray fits, so sit just outside everything and let the relaxation
  // settle it inward.
  return { x: dirX * (reach + collisionRadius), y: dirY * (reach + collisionRadius) };
}

function clears(x: number, y: number, cr: number, placed: readonly PlacedCircle[]): boolean {
  for (const p of placed) {
    const need = cr + p.cr;
    const dx = p.x - x;
    const dy = p.y - y;
    if (dx * dx + dy * dy < need * need) return false;
  }
  return true;
}
