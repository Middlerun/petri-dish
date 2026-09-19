import { FLAG_DIR, type PackedTree } from '../shared/protocol.js';
import type { Camera } from './Camera.js';

/** 8 float32 slots per instance. */
export const STRIDE_FLOATS = 8;
export const STRIDE_BYTES = STRIDE_FLOATS * 4;

/** Below this projected radius (device px) a node is not drawn at all. */
export const MIN_PX = 2.0;
/** Below this, a node is drawn but its children are not. */
export const CHILD_MIN_PX = 3.0;

export class InstanceBuffer {
  buffer: ArrayBuffer;
  f32: Float32Array;
  u32: Uint32Array;
  count = 0;

  constructor(capacity = 1 << 14) {
    this.buffer = new ArrayBuffer(capacity * STRIDE_BYTES);
    this.f32 = new Float32Array(this.buffer);
    this.u32 = new Uint32Array(this.buffer);
  }

  get capacity(): number {
    return this.f32.length / STRIDE_FLOATS;
  }

  reset(): void {
    this.count = 0;
  }

  private grow(): void {
    const next = new ArrayBuffer(this.buffer.byteLength * 2);
    new Uint8Array(next).set(new Uint8Array(this.buffer));
    this.buffer = next;
    this.f32 = new Float32Array(next);
    this.u32 = new Uint32Array(next);
  }

  push(cx: number, cy: number, r: number, color: number, brightness: number, strokePx: number): void {
    if (this.count >= this.capacity) this.grow();
    const o = this.count * STRIDE_FLOATS;
    this.f32[o] = cx;
    this.f32[o + 1] = cy;
    this.f32[o + 2] = r;
    this.u32[o + 3] = color;
    this.f32[o + 4] = 0;
    this.f32[o + 5] = 0;
    this.f32[o + 6] = brightness;
    this.f32[o + 7] = strokePx;
    this.count++;
  }
}

export interface CullResult {
  /** Node the emitted coordinates are relative to. */
  anchor: number;
  count: number;
  visited: number;
}

/**
 * Picks the deepest node whose circle still fully contains the viewport.
 *
 * Emitting coordinates relative to that node is what keeps float32 usable at extreme
 * zoom: everything drawn sits within a few anchor radii of it, so the exponent range
 * the GPU sees stays tiny no matter how small the absolute world coordinates are.
 */
function pickAnchor(tree: PackedTree, minX: number, minY: number, maxX: number, maxY: number): number {
  let node = 0;
  for (;;) {
    let next = -1;
    for (let c = tree.firstChild[node]!; c !== -1; c = tree.nextSibling[c]!) {
      const x = tree.x[c]!;
      const y = tree.y[c]!;
      const r = tree.r[c]!;
      const dx = Math.max(Math.abs(x - minX), Math.abs(x - maxX));
      const dy = Math.max(Math.abs(y - minY), Math.abs(y - maxY));
      if (dx * dx + dy * dy <= r * r) {
        next = c;
        break;
      }
    }
    if (next === -1) return node;
    node = next;
  }
}

/**
 * Walks the tree and writes one instance per visible node, in depth-first order.
 *
 * Both culls are exact rather than conservative, because a child circle is always
 * strictly inside its parent: a child cannot be on screen if its parent is not, and a
 * child cannot be larger than its parent. So the traversal never descends into a
 * subtree it will end up discarding, and the number of instances is bounded by how
 * many disjoint circles of at least MIN_PX fit on the screen — not by repository size.
 */
export function collect(
  tree: PackedTree,
  colors: Uint32Array,
  brightness: Float32Array | null,
  cam: Camera,
  out: InstanceBuffer,
): CullResult {
  out.reset();

  const scalePx = cam.scale * cam.dpr;
  const halfW = (cam.width / 2) / cam.scale;
  const halfH = (cam.height / 2) / cam.scale;
  const minX = cam.x - halfW;
  const maxX = cam.x + halfW;
  const minY = cam.y - halfH;
  const maxY = cam.y + halfH;

  const anchor = pickAnchor(tree, minX, minY, maxX, maxY);
  const ax = tree.x[anchor]!;
  const ay = tree.y[anchor]!;
  const ar = tree.r[anchor]!;
  const invAr = 1 / ar;

  let visited = 0;

  const visit = (i: number): void => {
    visited++;
    const x = tree.x[i]!;
    const y = tree.y[i]!;
    const r = tree.r[i]!;
    const rPx = r * scalePx;
    if (rPx < MIN_PX) return;

    // Circle vs viewport rectangle.
    const qx = x < minX ? minX - x : x > maxX ? x - maxX : 0;
    const qy = y < minY ? minY - y : y > maxY ? y - maxY : 0;
    if (qx * qx + qy * qy > r * r) return;

    const isDir = (tree.flags[i]! & FLAG_DIR) !== 0;
    out.push(
      (x - ax) * invAr,
      (y - ay) * invAr,
      r * invAr,
      colors[i]!,
      brightness ? brightness[i]! : 1,
      isDir ? 1.0 : 0,
    );

    if (rPx < CHILD_MIN_PX) return;
    for (let c = tree.firstChild[i]!; c !== -1; c = tree.nextSibling[c]!) {
      // Siblings are sorted largest first, so the first one too small to draw means
      // every remaining sibling is too small as well.
      if (tree.r[c]! * scalePx < MIN_PX) break;
      visit(c);
    }
  };

  visit(0);
  return { anchor, count: out.count, visited };
}

/** Deepest node containing a world point, or -1. Mirrors the traversal above. */
export function pick(tree: PackedTree, wx: number, wy: number): number {
  let best = -1;
  let node = 0;
  for (;;) {
    const dx = wx - tree.x[node]!;
    const dy = wy - tree.y[node]!;
    if (dx * dx + dy * dy > tree.r[node]! ** 2) return best;
    best = node;
    let next = -1;
    for (let c = tree.firstChild[node]!; c !== -1; c = tree.nextSibling[c]!) {
      const cx = wx - tree.x[c]!;
      const cy = wy - tree.y[c]!;
      if (cx * cx + cy * cy <= tree.r[c]! ** 2) {
        next = c;
        break;
      }
    }
    if (next === -1) return best;
    node = next;
  }
}
