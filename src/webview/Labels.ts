import { FLAG_DIR, type PackedTree } from '../shared/protocol.js';
import { INRADIUS } from '../shared/shapes.js';
import type { Camera } from './Camera.js';
import { LABEL_MIN_PX, type LabelCandidate } from './Culler.js';
import { STATUS_LOOK, type StatusLook } from './gitStatus.js';

/** Labels fade in between the cull threshold and this, so they never pop. */
const FADE_TO_PX = 88;

/** Smallest size a starred name is drawn at, however far out the map is zoomed. */
const STARRED_MIN_FONT_PX = 11;
/** How far a starred name may run, in CSS pixels, when its node is too small to hold it. */
const STARRED_MAX_WIDTH = 220;
const STAR_PREFIX = '★ ';
const STAR_COLOR = '#ffd54a';

type Box = [number, number, number, number];

/**
 * Font size for a node's name, from its radius in CSS pixels. A directory's name sits in
 * a band at its top, so it grows slowly; a file's fills its circle.
 */
function fontSize(isDir: boolean, radiusCss: number): number {
  return isDir ? Math.min(20, Math.max(10, radiusCss * 0.16)) : Math.min(18, Math.max(9, radiusCss * 0.42));
}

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

  /** Text width, cached by font and text: measuring is the most expensive thing here. */
  private measure(text: string, font: string): number {
    const key = `${font}|${text}`;
    let width = this.widths.get(key);
    if (width === undefined) {
      this.ctx.font = font;
      width = this.ctx.measureText(text).width;
      // Unbounded growth would be a slow leak across a long session.
      if (this.widths.size > 4000) this.widths.clear();
      this.widths.set(key, width);
    }
    return width;
  }

  private fit(text: string, font: string, maxWidth: number): string | null {
    if (this.measure(text, font) <= maxWidth) return text;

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
      if (this.measure(candidate, font) <= maxWidth) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }

  private font(isDir: boolean, fontPx: number): string {
    return `${isDir ? '600 ' : ''}${fontPx}px ${this.fontFamily}`;
  }

  /**
   * Width of the parts drawn around a name: a star before it, a status badge after it.
   * Kept apart from the name itself so a long name can be truncated to leave room.
   */
  private decorations(font: string, fontPx: number, starred: boolean, look: StatusLook | undefined) {
    const star = starred ? this.measure(STAR_PREFIX, font) : 0;
    let badge = 0;
    let badgeHeight = 0;
    let badgeFont = '';
    if (look) {
      badgeHeight = Math.round(fontPx * 1.1);
      badgeFont = `700 ${quantise(fontPx * 0.72)}px ${this.fontFamily}`;
      badge = Math.max(badgeHeight, this.measure(look.letter, badgeFont) + fontPx * 0.5);
    }
    const gap = look ? fontPx * 0.35 : 0;
    return { star, badge, badgeHeight, badgeFont, gap, extra: star + gap + badge };
  }

  /**
   * Draws a name with its decorations, left-aligned from `left` and centred on `y`.
   * `alpha` fades the whole group together.
   */
  private drawName(
    left: number,
    y: number,
    text: string,
    font: string,
    fontPx: number,
    parts: ReturnType<Labels['decorations']>,
    look: StatusLook | undefined,
    alpha: number,
    textColor: string,
    rimAlpha: number,
  ): void {
    const ctx = this.ctx;
    ctx.font = font;
    ctx.textAlign = 'left';
    const textLeft = left + parts.star;
    const label = parts.star > 0 ? STAR_PREFIX + text : text;

    // A dark rim keeps text legible over whatever colour it lands on, without the
    // heaviness of a filled plate behind every label.
    ctx.globalAlpha = alpha * rimAlpha;
    ctx.lineWidth = Math.max(2, fontPx * 0.24);
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.72)';
    ctx.strokeText(label, left, y);

    ctx.globalAlpha = alpha;
    if (parts.star > 0) {
      ctx.fillStyle = STAR_COLOR;
      ctx.fillText(STAR_PREFIX, left, y);
    }
    ctx.fillStyle = look ? look.text : textColor;
    ctx.fillText(text, textLeft, y);

    if (look) {
      const x = textLeft + this.measure(text, font) + parts.gap;
      const top = y - parts.badgeHeight / 2;
      ctx.fillStyle = look.badge;
      ctx.beginPath();
      ctx.roundRect(x, top, parts.badge, parts.badgeHeight, parts.badgeHeight * 0.28);
      ctx.fill();
      ctx.font = parts.badgeFont;
      ctx.textAlign = 'center';
      ctx.fillStyle = '#ffffff';
      ctx.fillText(look.letter, x + parts.badge / 2, y + fontPx * 0.04);
    }
  }

  draw(
    tree: PackedTree,
    names: string[],
    candidates: readonly LabelCandidate[],
    cam: Camera,
    highlight: Uint8Array | null,
    shape: Uint8Array | null,
    starred: readonly number[],
    status: Uint8Array | null,
  ): void {
    const ctx = this.ctx;
    const dpr = cam.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    if (candidates.length === 0 && starred.length === 0) return;

    // Drawn in screen space at device resolution; a scaled transform would blur it.
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';

    // Rectangles already claimed this frame. Candidates arrive largest-first, so a
    // collision drops the smaller of the two — which is also the one a reader is less
    // likely to be looking for, and the one they can reveal by zooming in slightly.
    // Without this, a directory's name and its largest child's name land on top of each
    // other and neither is readable.
    const claimed: Box[] = [];
    const overlaps = (box: Box): boolean =>
      claimed.some((o) => box[0] < o[2] && box[2] > o[0] && box[1] < o[3] && box[3] > o[1]);
    const offScreen = (box: Box): boolean =>
      box[2] < 0 || box[0] > cam.width || box[3] < 0 || box[1] > cam.height;
    const lookOf = (node: number): StatusLook | undefined =>
      status && status[node]! > 0 ? STATUS_LOOK[status[node]!] : undefined;

    // Starred names go first, so they are drawn whatever else wants the space and
    // ordinary names give way to them.
    for (const node of starred) {
      const isDir = (tree.flags[node]! & FLAG_DIR) !== 0;
      const screen = cam.worldToScreen(tree.x[node]!, tree.y[node]!);
      const radiusCss = tree.r[node]! * cam.scale * (isDir && shape ? (INRADIUS[shape[node]!] ?? 1) : 1);

      // The usual size for the node's size on screen, but never below a readable floor,
      // however far out the map is zoomed.
      const fontPx = quantise(Math.max(STARRED_MIN_FONT_PX, fontSize(isDir, radiusCss)));
      const font = this.font(isDir, fontPx);
      const look = lookOf(node);
      const parts = this.decorations(font, fontPx, true, look);
      // A starred node can be a speck, so its name may run well past its edge.
      const maxWidth = Math.max(STARRED_MAX_WIDTH, isDir ? radiusCss * 1.5 : radiusCss * 1.7) - parts.extra;
      const text = this.fit(names[node] ?? '', font, maxWidth);
      if (text === null) continue;
      const width = parts.extra + this.measure(text, font);

      // Where an ordinary label would go while the node has room for it; centred on the
      // node once it is too small, where the name also marks where the node is.
      const atTop = isDir && radiusCss >= fontPx * 2.5;
      const baseY = atTop ? screen.y - radiusCss + fontPx * 1.1 : screen.y;
      const halfWidth = width / 2 + 2;
      const halfHeight = fontPx * 0.62;

      // Two starred names can land in the same place — a directory and a file inside it,
      // zoomed far out — so a clash is resolved by stepping one of them up or down.
      let box: Box | null = null;
      let y = baseY;
      for (const step of [0, 1, -1, 2, -2]) {
        const candidateY = baseY + step * halfHeight * 2.1;
        const candidate: Box = [
          screen.x - halfWidth,
          candidateY - halfHeight,
          screen.x + halfWidth,
          candidateY + halfHeight,
        ];
        if (!overlaps(candidate)) {
          box = candidate;
          y = candidateY;
          break;
        }
      }
      box ??= [screen.x - halfWidth, baseY - halfHeight, screen.x + halfWidth, baseY + halfHeight];
      if (offScreen(box)) continue;
      claimed.push(box);

      this.drawName(screen.x - width / 2, y, text, font, fontPx, parts, look, 1, '#ffffff', 0.95);
    }

    const isStarred = new Set(starred);
    for (const c of candidates) {
      if (isStarred.has(c.node)) continue;
      const screen = cam.worldToScreen(c.x, c.y);
      const isDir = (tree.flags[c.node]! & FLAG_DIR) !== 0;
      // A shaped directory's name sits at the top of the room its shape leaves inside,
      // not the top of its layout circle, which can be outside the shape altogether.
      const radiusCss = (c.radiusPx / dpr) * (isDir && shape ? (INRADIUS[shape[c.node]!] ?? 1) : 1);

      const fade = Math.min(1, (c.radiusPx - LABEL_MIN_PX) / (FADE_TO_PX - LABEL_MIN_PX));
      const lit = highlight ? highlight[c.node]! > 0 : false;

      // Quantised to half a pixel. The raw size varies continuously with zoom, which
      // would make every cached text width a miss on every frame of a zoom — and text
      // measurement is the most expensive thing here. It also stops glyph widths
      // shimmering as the map scales.
      const fontPx = quantise(fontSize(isDir, radiusCss));
      const font = this.font(isDir, fontPx);
      const look = lookOf(c.node);
      const parts = this.decorations(font, fontPx, false, look);

      const maxWidth = (isDir ? radiusCss * 1.5 : radiusCss * 1.7) - parts.extra;
      const text = this.fit(names[c.node] ?? '', font, maxWidth);
      if (text === null) continue;
      const width = parts.extra + this.measure(text, font);

      // A directory's interior belongs to its children, so its name sits just inside the
      // top edge. A file owns its whole circle and takes the middle.
      const y = isDir ? screen.y - radiusCss + fontPx * 1.1 : screen.y;

      const halfWidth = width / 2 + 2;
      const halfHeight = fontPx * 0.62;
      const box: Box = [screen.x - halfWidth, y - halfHeight, screen.x + halfWidth, y + halfHeight];
      if (offScreen(box) || overlaps(box)) continue;
      claimed.push(box);

      const color = lit ? '#ffffff' : isDir ? 'rgba(255,255,255,0.88)' : 'rgba(255,255,255,0.82)';
      this.drawName(
        screen.x - width / 2,
        y,
        text,
        font,
        fontPx,
        parts,
        look,
        fade,
        color,
        isDir ? 0.85 : 0.95,
      );
    }

    ctx.globalAlpha = 1;
  }

  clear(): void {
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }
}
