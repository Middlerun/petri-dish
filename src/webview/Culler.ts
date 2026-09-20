import { FLAG_DIR, type PackedTree } from '../shared/protocol.js';
import { PATTERNS, shapeSdf } from '../shared/shapes.js';
import type { ResolvedStyles } from '../shared/styles.js';
import type { Camera } from './Camera.js';
import { STATUS_DELETED } from './gitStatus.js';

/**
 * 9 float32 slots per instance: centre (2), radius, packed fill, shape, pattern,
 * brightness, rim width, pattern scale.
 */
export const STRIDE_FLOATS = 9;
export const STRIDE_BYTES = STRIDE_FLOATS * 4;

/** Below this projected radius (device px) a node is not drawn at all. */
export const MIN_PX = 2.0;
/** Below this, a node is drawn but its children are not. */
export const CHILD_MIN_PX = 3.0;

/** 5 float32 slots per glow instance: centre, radius, packed colour, boost. */
export const GLOW_STRIDE_FLOATS = 5;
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

  /**
   * @param boost extra gain on top of the normal profile. Zero for an ordinary halo;
   *   positive drives the centre past full brightness so it clips to a solid core.
   */
  push(cx: number, cy: number, radius: number, color: number, boost = 0): void {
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
    this.f32[o + 4] = boost;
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

  push(
    cx: number,
    cy: number,
    r: number,
    color: number,
    shape: number,
    pattern: number,
    brightness: number,
    strokePx: number,
    patternScale: number,
  ): void {
    if (this.count >= this.capacity) this.grow();
    const o = this.count * STRIDE_FLOATS;
    this.f32[o] = cx;
    this.f32[o + 1] = cy;
    this.f32[o + 2] = r;
    this.u32[o + 3] = color;
    this.f32[o + 4] = shape;
    this.f32[o + 5] = pattern;
    this.f32[o + 6] = brightness;
    this.f32[o + 7] = strokePx;
    this.f32[o + 8] = patternScale;
    this.count++;
  }
}

/**
 * Pattern id for a deleted file's stripes, after the user-selectable ones. Must match
 * `STRUCK` in node.frag.
 */
export const STRUCK_PATTERN = PATTERNS.length;

/** A node large enough on screen to be worth labelling. */
export interface LabelCandidate {
  node: number;
  /** World coordinates; the camera converts these at draw time. */
  x: number;
  y: number;
  radiusPx: number;
  isDir: boolean;
  /** An open file, whose name appears sooner and wins a collision with an ordinary one. */
  open: boolean;
}

export interface CullResult {
  /** Node the emitted coordinates are relative to. */
  anchor: number;
  count: number;
  visited: number;
  labels: LabelCandidate[];
  /** Files large enough on screen to show their icon. */
  icons: LabelCandidate[];
}

/**
 * Projected radius, in device pixels, from which a file starts turning into a page with
 * its icon. Must match `PAPER_FROM_PX` in node.frag.
 */
export const ICON_MIN_PX = 24;
/** Radius, in device pixels, by which a file is fully a page. Matches `PAPER_TO_PX` in node.frag. */
export const ICON_FULL_PX = 44;
/**
 * Cap on icons per frame. They are drawn on the 2D canvas like labels, and there can be
 * many more files large enough for an icon than for a name.
 */
export const ICON_LIMIT = 3000;

/**
 * Projected radius, in device pixels, below which a label is not worth drawing.
 *
 * Set well above the point where text becomes legible. A map covered in names is harder
 * to read than one with a few, and anything omitted is one zoom step away.
 */
export const LABEL_MIN_PX = 58;
/**
 * The same for a file, whose name is worth showing as soon as the file turns into a page
 * with its icon: it fades in with the icon, from `ICON_MIN_PX`.
 */
export const FILE_LABEL_MIN_PX = 24;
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
  styles: ResolvedStyles | null,
  status: Uint8Array | null,
  cam: Camera,
  out: InstanceBuffer,
  wantLabels = true,
  /**
   * Whether a file is shown as its own image rather than as a page. Its page fades out
   * over the range where a page would otherwise fade in, as the image fades in over it.
   */
  pictured: (node: number) => boolean = () => false,
): CullResult {
  out.reset();
  const labels: LabelCandidate[] = [];
  const icons: LabelCandidate[] = [];

  const scalePx = cam.scale * cam.dpr;
  const halfW = cam.width / 2 / cam.scale;
  const halfH = cam.height / 2 / cam.scale;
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
    const lit = brightness ? brightness[i]! : 1;
    // Open files are drawn brighter than 1; see `applyOpenFiles`.
    const open = !isDir && lit > 1.05;
    if (wantLabels && rPx >= (isDir ? LABEL_MIN_PX : FILE_LABEL_MIN_PX)) {
      labels.push({ node: i, x, y, radiusPx: rPx, isDir, open });
    }
    if (wantLabels && !isDir && rPx >= ICON_MIN_PX && icons.length < ICON_LIMIT) {
      icons.push({ node: i, x, y, radiusPx: rPx, isDir, open });
    }

    // A rim, not just extra brightness. A dimmed circle several levels up is only a
    // little darker than its neighbours, whereas an outline is unambiguous at a glance
    // and survives the node being mostly covered by its own children.
    const stroke = lit > 1.05 ? 3.0 : isDir ? 1.0 : 0;
    // A file deleted but not yet committed is struck through with red stripes, drawn as
    // a pattern of its own. Files never have a texture, so nothing is displaced.
    const struck = status !== null && status[i] === STATUS_DELETED;
    let color = colors[i]!;
    if (!isDir && rPx >= ICON_MIN_PX && pictured(i)) {
      const t = Math.min(1, (rPx - ICON_MIN_PX) / (ICON_FULL_PX - ICON_MIN_PX));
      const alpha = Math.round((1 - t * t * (3 - 2 * t)) * 255);
      color = ((color & 0x00ffffff) | (alpha << 24)) >>> 0;
    }
    out.push(
      (x - ax) * invAr,
      (y - ay) * invAr,
      r * invAr,
      color,
      styles ? styles.shape[i]! : 0,
      struck ? STRUCK_PATTERN : styles ? styles.pattern[i]! : 0,
      lit,
      stroke,
      styles ? styles.patternScale[i]! : 1,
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

  // Open files first, then largest first, so the cap keeps the labels a reader is most
  // likely to want and the label pass gives open files' names the room when they collide.
  labels.sort((a, b) => Number(b.open) - Number(a.open) || b.radiusPx - a.radiusPx);
  if (labels.length > LABEL_LIMIT) labels.length = LABEL_LIMIT;

  return { anchor, count: out.count, visited, labels, icons };
}

/** Whether a world point lies inside a node's drawn shape, not merely its circle. */
function contains(tree: PackedTree, node: number, wx: number, wy: number, shape: Uint8Array | null): boolean {
  const r = tree.r[node]!;
  const dx = wx - tree.x[node]!;
  const dy = wy - tree.y[node]!;
  if (dx * dx + dy * dy > r * r) return false;
  const id = shape ? shape[node]! : 0;
  // A file is hit on its page. Its name, and the gap between, are drawn by the label pass,
  // which alone knows how wide the name came out; the map checks those separately.
  return id === 0 || shapeSdf(id, dx / r, dy / r) <= 0;
}

/**
 * Deepest node containing a world point, or -1. Mirrors the traversal above.
 *
 * Tests the drawn shape rather than the layout circle, so that clicking just outside a
 * pentagon's edge, but inside its circle, selects whatever the pentagon sits in.
 */
export function pick(tree: PackedTree, wx: number, wy: number, shape: Uint8Array | null = null): number {
  if (!contains(tree, 0, wx, wy, shape)) return -1;
  let node = 0;
  for (;;) {
    let next = -1;
    for (let c = tree.firstChild[node]!; c !== -1; c = tree.nextSibling[c]!) {
      if (contains(tree, c, wx, wy, shape)) {
        next = c;
        break;
      }
    }
    if (next === -1) return node;
    node = next;
  }
}
