import { packEnclose, packSiblings } from 'd3-hierarchy';
import { fileRadius } from './radius.js';
import type { FlatTree, LayoutConfig } from './types.js';

interface PackCircle {
  r: number;
  x: number;
  y: number;
  id: number;
}

/**
 * Lays out a directory's children and returns the parent's radius.
 *
 * Child positions are written as offsets from the parent's centre; a later top-down
 * pass turns them into world coordinates.
 *
 * The parent's radius is deliberately computed as the largest `|offset| + radius`
 * rather than with `packEnclose`. A minimum enclosing circle is defined by a support
 * set that changes discretely as radii change, so recentring on it translates the
 * entire child set whenever that set flips — a one-byte edit would visibly shift a
 * whole directory. Anchoring at the origin instead wastes a few percent of area and
 * removes that failure mode completely.
 */
function packChildren(tree: FlatTree, node: number, cfg: LayoutConfig): number {
  const kids = tree.children[node]!;
  if (kids.length === 0) {
    return fileRadius(cfg.minFileBytes, cfg) * (1 + cfg.parentPad);
  }

  // Descending radius is what d3's front-chain packer expects for a dense result.
  const circles: PackCircle[] = kids
    .map((id) => ({ id, r: tree.r[id]!, x: 0, y: 0 }))
    .sort((a, b) => b.r - a.r);

  // Pack inflated circles, then restore the true radii. The difference is the gap.
  for (const c of circles) c.r *= 1 + cfg.padFrac;
  packSiblings(circles);
  for (const c of circles) c.r /= 1 + cfg.padFrac;

  // Recentre on the enclosing circle once, at cold start only, so the directory is not
  // lopsided. From here on the layout is incremental and never recentres again.
  const enclosing = packEnclose(circles.map((c) => ({ x: c.x, y: c.y, r: c.r })));
  const cx = enclosing?.x ?? 0;
  const cy = enclosing?.y ?? 0;

  let radius = 0;
  for (const c of circles) {
    const dx = c.x - cx;
    const dy = c.y - cy;
    tree.x[c.id] = dx;
    tree.y[c.id] = dy;
    radius = Math.max(radius, Math.hypot(dx, dy) + c.r);
  }
  return radius * (1 + cfg.parentPad);
}

/**
 * Full cold-start layout: assign every node a radius and a world position.
 *
 * Deterministic given the file set, so two clones of the same commit produce the same
 * map with no shared state.
 */
export function coldStartLayout(tree: FlatTree, cfg: LayoutConfig): void {
  // Deepest first, so a directory's children always have radii before it is packed.
  const order = Array.from({ length: tree.n }, (_, i) => i).sort(
    (a, b) => tree.depth[b]! - tree.depth[a]!,
  );

  for (const node of order) {
    if (tree.isDir[node]) tree.r[node] = packChildren(tree, node, cfg);
    else tree.r[node] = fileRadius(tree.size[node]!, cfg);
  }

  // Top-down: child offsets become world coordinates.
  tree.x[0] = 0;
  tree.y[0] = 0;
  for (let i = 1; i < tree.n; i++) {
    const p = tree.parent[i]!;
    tree.x[i] = tree.x[p]! + tree.x[i]!;
    tree.y[i] = tree.y[p]! + tree.y[i]!;
  }
}
