import { FLAG_DIR, type PackedTree } from '../shared/protocol.js';
import type { Camera } from './Camera.js';

/** 8 float32 slots per instance. */
export const STRIDE_FLOATS = 8;
export const STRIDE_BYTES = STRIDE_FLOATS * 4;

/** Below this projected radius (device px) a node is not drawn at all. */
export const MIN_PX = 2.0;
/** Below this, a node is drawn but its children are not. */
export const CHILD_MIN_PX = 3.0;

/** 4 float32 slots per glow instance: centre, radius, packed colour. */
export const GLOW_STRIDE_FLOATS = 4;
export const GLOW_STRIDE_BYTES = GLOW_STRIDE_FLOATS * 4;

/** Instances for the additive halo pass over open files. */
export class GlowBuffer {
  buffer: ArrayBuffer;
  f32: Float32Array;
  u32: Uint32Array;
  count = 0;

  constructor(capacity = 256) {
    this.buffer = new ArrayBuffer(capacity * GLOW_STRIDE_BYTES);
    this.f32 = new Float32Array(this.buffer);
    this.u32 = new Uint32Array(this.buffer);
  }

  reset(): void {
    this.count = 0;
  }

  push(cx: number, cy: number, radius: number, color: number): void {
    if (this.count * GLOW_STRIDE_FLOATS >= this.f32.length) {
      const next = new ArrayBuffer(this.buffer.byteLength * 2);
      new Uint8Array(next).set(new Uint8Array(this.buffer));
      this.buffer = next;
      this.f32 = new Float32Array(next);
      this.u32 = new Uint32Array(next);
    }
    const o = this.count * GLOW_STRIDE_FLOATS;
    this.f32[o] = cx;
    this.f32[o + 1] = cy;
    this.f32[o + 2] = radius;
    this.u32[o + 3] = color;
    this.count++;
  }
}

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

/** A node large enough on screen to be worth labelling. */
export interface LabelCandidate {
  node: number;
  /** World coordinates; the camera converts these at draw time. */
  x: number;
  y: number;
  radiusPx: number;
  isDir: boolean;
}

export interface CullResult {
  /** Node the emitted coordinates are relative to. */
  anchor: number;
  count: number;
  visited: number;
  labels: LabelCandidate[];
}

/**
 * Projected radius, in device pixels, below which a label is not worth drawing.
 *
 * Set well above the point where text becomes legible. A map covered in names is harder
 * to read than one with a few, and anything omitted is one zoom step away.
 */
export const LABEL_MIN_PX = 58;
/**
 * Cap on labels per frame. Text is drawn on a 2D canvas rather than in the GL pass, so
 * this is the one part of the frame whose cost is not bounded by the culling geometry.
 * Candidates are taken largest-first, so the cap drops the least readable ones.
 */
export const LABEL_LIMIT = 300;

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
  wantLabels = true,
): CullResult {
  out.reset();
  const labels: LabelCandidate[] = [];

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
    if (wantLabels && rPx >= LABEL_MIN_PX) {
      labels.push({ node: i, x, y, radiusPx: rPx, isDir });
    }

    const lit = brightness ? brightness[i]! : 1;
    // A rim, not just extra brightness. A dimmed circle several levels up is only a
    // little darker than its neighbours, whereas an outline is unambiguous at a glance
    // and survives the node being mostly covered by its own children.
    const stroke = lit > 1.05 ? 3.0 : isDir ? 1.0 : 0;
    out.push((x - ax) * invAr, (y - ay) * invAr, r * invAr, colors[i]!, lit, stroke);

    if (rPx < CHILD_MIN_PX) return;
    for (let c = tree.firstChild[i]!; c !== -1; c = tree.nextSibling[c]!) {
      // Siblings are sorted largest first, so the first one too small to draw means
      // every remaining sibling is too small as well.
      if (tree.r[c]! * scalePx < MIN_PX) break;
      visit(c);
    }
  };

  visit(0);

  // Largest first, so the cap keeps the labels a reader is most likely to want.
  labels.sort((a, b) => b.radiusPx - a.radiusPx);
  if (labels.length > LABEL_LIMIT) labels.length = LABEL_LIMIT;

  return { anchor, count: out.count, visited, labels };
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
