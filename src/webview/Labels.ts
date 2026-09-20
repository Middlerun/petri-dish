import { FLAG_DIR, type PackedTree } from '../shared/protocol.js';
import { INRADIUS } from '../shared/shapes.js';
import type { Camera } from './Camera.js';
import { LABEL_MIN_PX, type LabelCandidate } from './Culler.js';

/** Labels fade in between the cull threshold and this, so they never pop. */
const FADE_TO_PX = 88;

/** Rounds to half-pixel steps, so font sizes repeat across frames and cache. */
function quantise(px: number): number {
  return Math.round(px * 2) / 2;
}

/**
 * Draws node names on a 2D canvas stacked over the WebGL one.
 *
 * Text is the one thing not worth putting through the GL pass. A node needs a fair
 * number of pixels before its name is legible at all, and only a few hundred nodes are
 * ever that large at once, so a signed-distance font atlas would mean a build step, an
 * asset and a second shader to solve a problem that does not exist. Native canvas text
 * also hints and subpixel-positions properly at small sizes, and picks up the editor's
 * own font.
 */
export class Labels {
  private ctx: CanvasRenderingContext2D;
  private widths = new Map<string, number>();
  private fontFamily = 'sans-serif';

  constructor(private readonly canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas unavailable for labels');
    this.ctx = ctx;
    this.readTheme();
  }

  readTheme(): void {
    const style = getComputedStyle(document.body);
    this.fontFamily = style.getPropertyValue('--vscode-font-family').trim() || 'system-ui, sans-serif';
    this.widths.clear();
  }

  private measure(text: string, fontPx: number): number {
    const key = `${fontPx}|${text}`;
    let width = this.widths.get(key);
    if (width === undefined) {
      width = this.ctx.measureText(text).width;
      // Unbounded growth would be a slow leak across a long session.
      if (this.widths.size > 4000) this.widths.clear();
      this.widths.set(key, width);
    }
    return width;
  }

  private fit(text: string, fontPx: number, maxWidth: number): string | null {
    if (this.measure(text, fontPx) <= maxWidth) return text;

    // Truncate from the end; the start of a filename is the identifying part. Width
    // grows monotonically with length, so the longest prefix that fits is found by
    // bisection — a linear scan costs one text measurement per character, which is the
    // most expensive thing on the label path.
    let lo = 1;
    let hi = text.length - 1;
    let best: string | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const candidate = `${text.slice(0, mid)}…`;
      if (this.measure(candidate, fontPx) <= maxWidth) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }

  draw(
    tree: PackedTree,
    names: string[],
    candidates: readonly LabelCandidate[],
    cam: Camera,
    highlight: Uint8Array | null,
    shape: Uint8Array | null,
  ): void {
    const ctx = this.ctx;
    const dpr = cam.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    if (candidates.length === 0) return;

    // Drawn in screen space at device resolution; a scaled transform would blur it.
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.textBaseline = 'middle';

    // Rectangles already claimed this frame. Candidates arrive largest-first, so a
    // collision drops the smaller of the two — which is also the one a reader is less
    // likely to be looking for, and the one they can reveal by zooming in slightly.
    // Without this, a directory's name and its largest child's name land on top of each
    // other and neither is readable.
    const claimed: Array<[number, number, number, number]> = [];

    for (const c of candidates) {
      const screen = cam.worldToScreen(c.x, c.y);
      const isDir = (tree.flags[c.node]! & FLAG_DIR) !== 0;
      // A shaped directory's name sits at the top of the room its shape leaves inside,
      // not the top of its layout circle, which can be outside the shape altogether.
      const radiusCss = (c.radiusPx / dpr) * (isDir && shape ? (INRADIUS[shape[c.node]!] ?? 1) : 1);

      const fade = Math.min(1, (c.radiusPx - LABEL_MIN_PX) / (FADE_TO_PX - LABEL_MIN_PX));
      const lit = highlight ? highlight[c.node]! > 0 : false;

      // A directory's interior belongs to its children, so its name sits just inside the
      // top edge. A file owns its whole circle and takes the middle.
      //
      // Quantised to half a pixel. The raw size varies continuously with zoom, which
      // would make every cached text width a miss on every frame of a zoom — and text
      // measurement is the most expensive thing here. It also stops glyph widths
      // shimmering as the map scales.
      const fontPx = quantise(
        isDir
          ? Math.min(20, Math.max(10, radiusCss * 0.16))
          : Math.min(18, Math.max(9, radiusCss * 0.42)),
      );
      ctx.font = `${isDir ? '600 ' : ''}${fontPx}px ${this.fontFamily}`;

      const maxWidth = isDir ? radiusCss * 1.5 : radiusCss * 1.7;
      const text = this.fit(names[c.node] ?? '', fontPx, maxWidth);
      if (text === null) continue;

      const y = isDir ? screen.y - radiusCss + fontPx * 1.1 : screen.y;

      const halfWidth = this.measure(text, fontPx) / 2 + 2;
      const halfHeight = fontPx * 0.62;
      const box: [number, number, number, number] = [
        screen.x - halfWidth,
        y - halfHeight,
        screen.x + halfWidth,
        y + halfHeight,
      ];
      if (box[2] < 0 || box[0] > cam.width || box[3] < 0 || box[1] > cam.height) continue;
      if (claimed.some((o) => box[0] < o[2] && box[2] > o[0] && box[1] < o[3] && box[3] > o[1])) {
        continue;
      }
      claimed.push(box);

      ctx.textAlign = 'center';
      ctx.globalAlpha = fade * (isDir ? 0.85 : 0.95);
      // A dark rim keeps text legible over whatever colour it lands on, without the
      // heaviness of a filled plate behind every label.
      ctx.lineWidth = Math.max(2, fontPx * 0.24);
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.72)';
      ctx.lineJoin = 'round';
      ctx.strokeText(text, screen.x, y);

      ctx.globalAlpha = fade;
      ctx.fillStyle = lit ? '#ffffff' : isDir ? 'rgba(255,255,255,0.88)' : 'rgba(255,255,255,0.82)';
      ctx.fillText(text, screen.x, y);
    }

    ctx.globalAlpha = 1;
  }

  clear(): void {
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }
}
