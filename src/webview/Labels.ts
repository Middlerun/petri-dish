import { FLAG_DIR, type PackedTree, type SymlinkInfo } from '../shared/protocol.js';
import { INRADIUS, PAGE } from '../shared/shapes.js';
import type { Camera } from './Camera.js';
import { FILE_LABEL_MIN_PX, LABEL_MIN_PX, type LabelCandidate } from './Culler.js';
import { STATUS_LOOK, type StatusLook } from './gitStatus.js';
import { breakPoints } from './nameBreaks.js';

/** Labels fade in between the cull threshold and this, so they never pop. */
const FADE_TO_PX = 88;

/** Smallest size a starred name is drawn at, however far out the map is zoomed. */
const STARRED_MIN_FONT_PX = 11;
/** How far a starred name may run, in CSS pixels, when its node is too small to hold it. */
const STARRED_MAX_WIDTH = 220;
const STAR_PREFIX = '★ ';
const STAR_COLOR = '#ffd54a';

/**
 * A symbolic link is marked before its name, the way a star is, rather than with a badge
 * after it: the badge belongs to git status, and a link can be modified too.
 */
const LINK_PREFIX = '↪ ';
const LINK_COLOR = '#8ecbff';
/** Between a hovered link's name and the target it names. */
const LINK_ARROW = ' → ';

/** One glyph drawn before a name, in a colour of its own. */
interface Mark {
  text: string;
  color: string;
}

/**
 * The name under the pointer is shown in full, by dropping the limit on how many lines it
 * may wrap over and nothing else. It keeps the width it wraps at, so it breaks in the same
 * places and stays within the same column, and it keeps its font size and opacity — only
 * the truncation goes away, so nothing about the name jumps as the pointer arrives.
 *
 * A hovered directory's name wraps too, at the width it would otherwise have been
 * truncated to; directory names are on one line only because they are never hovered.
 */
const HOVER_NAME_LINES = Infinity;

/** Left, top, right, bottom, in CSS pixels. */
export type Box = [number, number, number, number];

/**
 * Where a file's name was drawn, and the gap between it and the file's page, so a click
 * there can open the file. Only the label pass knows how wide a name came out.
 */
export interface FileNameHit {
  node: number;
  name: Box;
  /** Between the page and the name; null when the name is not in its place below the page. */
  gap: Box | null;
}

/** The strip between a file's page and its name, as wide as the page. */
function gapBox(screenX: number, screenY: number, radiusCss: number, nameTop: number): Box | null {
  const top = screenY + PAGE.bottom * radiusCss;
  const half = PAGE.halfWidth * radiusCss;
  return nameTop > top ? [screenX - half, top, screenX + half, nameTop] : null;
}

/**
 * Font size for a node's name, from its radius in CSS pixels. A directory's name sits in
 * a band at its top; a file's sits below its page, in the strip of circle the page leaves.
 */
function fontSize(isDir: boolean, radiusCss: number): number {
  return isDir ? Math.min(20, Math.max(10, radiusCss * 0.16)) : Math.min(24, Math.max(9, radiusCss * 0.17));
}

/** How wide a directory's name may be, in CSS pixels, before it is truncated. */
function nameWidth(radiusCss: number): number {
  return radiusCss * 1.5;
}

/**
 * A file's name fades in over the same range as its icon (`ICON_MIN_PX` to
 * `ICON_FULL_PX`), so the two arrive together.
 */
const FILE_FADE_TO_PX = 44;
/**
 * File names wrap rather than truncating on one line: over up to two lines, or three for
 * an open file, and only then truncated.
 *
 * The width they wrap at is in ems of the name's own font, not pixels, so a name breaks in
 * the same places at every zoom. A width in pixels would be outgrown by the font part-way
 * up the zoom, truncating a name that showed in full a moment before. An ordinary file's
 * 8.5 ems come to about its own width once it is large, so names stay inside their circles
 * up close. An open or starred file gets more room, since its name matters more than its
 * neighbours'.
 *
 * Once the font reaches its largest size it stops growing, but the file does not, so the
 * width is never less than what the file itself holds (`FILE_WIDTH_RADII`). While the font
 * still grows the two agree, so names break in the same places; past its cap the file's
 * width takes over and only widens, so zooming in only ever unwraps a name.
 */
const FILE_NAME_EMS = 8.5;
const OPEN_NAME_EMS = 12;
/** Room a file's name has at the height it sits, in radii of the file. */
const FILE_WIDTH_RADII = 1.45;

/** The width a file's name wraps at, in CSS pixels. */
function fileWrapWidth(ems: number, fontPx: number, radiusCss: number): number {
  return Math.max(ems * fontPx, radiusCss * FILE_WIDTH_RADII);
}
const FILE_NAME_LINES = 2;
const OPEN_NAME_LINES = 3;
const LINE_HEIGHT = 1.2;
/**
 * Where a file's name is centred, below its page: in proportion to the file, but never
 * closer to the page than a clear gap, which on a small file the proportion alone would
 * not leave room for.
 *
 * The gap is measured to the name's *centre*, so half a line of it (`NAME_HALF_HEIGHT_EMS`)
 * is taken up by the name itself before any of it is gap. It also has to leave room for
 * the ring around a focused file's page, which is drawn outside the page's edge — at 0.75
 * the two met at every size below about 140 px of radius. See `focusRing`.
 */
const NAME_GAP_EMS = 1.15;
function fileNameY(screenY: number, radiusCss: number, fontPx: number): number {
  return screenY + Math.max(PAGE.nameY * radiusCss, PAGE.bottom * radiusCss + fontPx * NAME_GAP_EMS);
}

/** A name as the lines it is drawn on. The first line is centred where the name goes. */
interface NameLayout {
  lines: string[];
  /** Each line's width, including the markers before the first and the badge after the last. */
  widths: number[];
  width: number;
  lineHeight: number;
}

/** Half a line of text, in ems: how far a name's box reaches above and below its centre. */
const NAME_HALF_HEIGHT_EMS = 0.62;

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
  /** The editor's own focus colour, which is what the ring around the focused file uses. */
  private focusColor = FOCUS_FALLBACK;

  constructor(private readonly canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas unavailable for labels');
    this.ctx = ctx;
    this.readTheme();
  }

  readTheme(): void {
    const style = getComputedStyle(document.body);
    this.fontFamily = style.getPropertyValue('--vscode-font-family').trim() || 'system-ui, sans-serif';
    this.focusColor = style.getPropertyValue('--vscode-focusBorder').trim() || FOCUS_FALLBACK;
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

  /**
   * Directories' names are semi-bold. An open file's name is bold, which is what picks it
   * out among its neighbours when every page is the same shape.
   */
  private font(isDir: boolean, fontPx: number, open = false): string {
    const weight = isDir ? '600 ' : open ? '700 ' : '';
    return `${weight}${fontPx}px ${this.fontFamily}`;
  }

  /**
   * Width of the parts drawn around a name: a star before it, a status badge after it.
   * Kept apart from the name itself so a long name can be truncated to leave room.
   */
  private decorations(font: string, fontPx: number, marks: readonly Mark[], look: StatusLook | undefined) {
    const text = marks.map((m) => m.text).join('');
    const prefix = text === '' ? 0 : this.measure(text, font);
    let badge = 0;
    let badgeHeight = 0;
    let badgeFont = '';
    if (look) {
      badgeHeight = Math.round(fontPx * 1.1);
      badgeFont = `700 ${quantise(fontPx * 0.72)}px ${this.fontFamily}`;
      badge = Math.max(badgeHeight, this.measure(look.letter, badgeFont) + fontPx * 0.5);
    }
    const gap = look ? fontPx * 0.35 : 0;
    return { marks, text, prefix, badge, badgeHeight, badgeFont, gap, extra: prefix + gap + badge };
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
    /** False on all but the last line of a wrapped name, which alone carries the badge. */
    badge = true,
  ): void {
    const ctx = this.ctx;
    ctx.font = font;
    ctx.textAlign = 'left';
    const textLeft = left + parts.prefix;
    const label = parts.text + text;

    // A dark rim keeps text legible over whatever colour it lands on, without the
    // heaviness of a filled plate behind every label.
    ctx.globalAlpha = alpha * rimAlpha;
    ctx.lineWidth = Math.max(2, fontPx * 0.24);
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.72)';
    ctx.strokeText(label, left, y);

    ctx.globalAlpha = alpha;
    // The markers are laid out as one run, so each is drawn at the width of those before it.
    let at = left;
    for (const mark of parts.marks) {
      ctx.fillStyle = mark.color;
      ctx.fillText(mark.text, at, y);
      at += this.measure(mark.text, font);
    }
    ctx.fillStyle = look ? look.text : textColor;
    ctx.fillText(text, textLeft, y);

    if (look && badge) {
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

  /** Breaks a name into at most `maxLines` lines of `width`, the last truncated if need be. */
  private wrap(name: string, font: string, width: number, maxLines: number): string[] {
    const lines: string[] = [];
    let line = '';
    for (let piece of breakPoints(name)) {
      if (this.measure(line + piece, font) <= width) {
        line += piece;
        continue;
      }
      if (line) lines.push(line);
      line = '';
      // A piece wider than a whole line is broken where it has to be.
      while (piece.length > 1 && this.measure(piece, font) > width) {
        let fits = 1;
        while (fits < piece.length && this.measure(piece.slice(0, fits + 1), font) <= width) fits++;
        lines.push(piece.slice(0, fits));
        piece = piece.slice(fits);
      }
      line = piece;
    }
    if (line) lines.push(line);
    if (lines.length <= maxLines) return lines;
    const last = this.fit(lines.slice(maxLines - 1).join(''), font, width) ?? '…';
    return [...lines.slice(0, maxLines - 1), last];
  }

  /**
   * Lays out a name: on one line, truncated to `maxWidth`, or — for a file, when `wrap` is
   * given — over up to `wrap.lines` lines of `wrap.width`, the last truncated if need be.
   */
  private layoutName(
    name: string,
    font: string,
    fontPx: number,
    parts: ReturnType<Labels['decorations']>,
    maxWidth: number,
    wrap: { width: number; lines: number } | null,
  ): NameLayout | null {
    let lines: string[];
    if (wrap === null) {
      const text = this.fit(name, font, maxWidth);
      if (text === null) return null;
      lines = [text];
    } else {
      const width = Math.max(fontPx, wrap.width - parts.extra);
      // Too narrow for even a letter and an ellipsis: no name, as on one line.
      if (this.fit(name, font, width) === null) return null;
      lines = this.wrap(name, font, width, wrap.lines);
    }
    const last = lines.length - 1;
    const widths = lines.map(
      (line, i) =>
        this.measure(line, font) + (i === 0 ? parts.prefix : 0) + (i === last ? parts.gap + parts.badge : 0),
    );
    return { lines, widths, width: Math.max(...widths), lineHeight: fontPx * LINE_HEIGHT };
  }

  /** The box a laid-out name covers, with its first line centred on (x, y). */
  private nameBox(layout: NameLayout, x: number, y: number, fontPx: number): Box {
    const halfWidth = layout.width / 2 + 2;
    const halfHeight = fontPx * NAME_HALF_HEIGHT_EMS;
    return [
      x - halfWidth,
      y - halfHeight,
      x + halfWidth,
      y + (layout.lines.length - 1) * layout.lineHeight + halfHeight,
    ];
  }

  private drawLines(
    layout: NameLayout,
    x: number,
    y: number,
    font: string,
    fontPx: number,
    parts: ReturnType<Labels['decorations']>,
    look: StatusLook | undefined,
    alpha: number,
    textColor: string,
    rimAlpha: number,
  ): void {
    const last = layout.lines.length - 1;
    layout.lines.forEach((line, i) => {
      this.drawName(
        x - layout.widths[i]! / 2,
        y + i * layout.lineHeight,
        line,
        font,
        fontPx,
        i === 0 ? parts : { ...parts, marks: [], text: '', prefix: 0 },
        look,
        alpha,
        textColor,
        rimAlpha,
        i === last,
      );
    });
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
    /** How opaque to draw a node's name: less than 1 for what a search left dim. */
    faded: (node: number) => number,
    extras: LabelExtras,
    /** Drawn after the canvas is cleared and before any text: the file icons. */
    underneath?: (ctx: CanvasRenderingContext2D) => void,
  ): FileNameHit[] {
    const ctx = this.ctx;
    const dpr = cam.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    // Drawn in screen space at device resolution; a scaled transform would blur it.
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    underneath?.(ctx);
    const hits: FileNameHit[] = [];
    if (candidates.length === 0 && starred.length === 0) return hits;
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
    const marksOf = (node: number, starred: boolean): Mark[] => {
      const marks: Mark[] = [];
      if (starred) marks.push({ text: STAR_PREFIX, color: STAR_COLOR });
      if (extras.link(node)) marks.push({ text: LINK_PREFIX, color: LINK_COLOR });
      return marks;
    };
    /**
     * The text of a name: the node's own, and for the link under the pointer the target it
     * names as well, which is the one place there is room to say where it goes.
     */
    const textOf = (node: number): string => {
      const name = names[node] ?? '';
      const link = node === extras.hovered ? extras.link(node) : null;
      return link ? `${name}${LINK_ARROW}${link.to}` : name;
    };

    // Starred names go first, so they are drawn whatever else wants the space and
    // ordinary names give way to them.
    for (const node of starred) {
      const isDir = (tree.flags[node]! & FLAG_DIR) !== 0;
      const screen = cam.worldToScreen(tree.x[node]!, tree.y[node]!);
      const radiusCss = tree.r[node]! * cam.scale * (isDir && shape ? (INRADIUS[shape[node]!] ?? 1) : 1);

      // The usual size for the node's size on screen, but never below a readable floor,
      // however far out the map is zoomed.
      const fontPx = quantise(Math.max(STARRED_MIN_FONT_PX, fontSize(isDir, radiusCss)));
      const lit = highlight ? highlight[node]! > 0 : false;
      const hovered = node === extras.hovered;
      const font = this.font(isDir, fontPx, lit);
      const look = lookOf(node);
      const parts = this.decorations(font, fontPx, marksOf(node, true), look);
      // A starred node can be a speck, so its name may run well past its edge. A file's
      // name wraps, at a width in ems of its font; see `FILE_NAME_EMS`.
      const layout = this.layoutName(
        textOf(node),
        font,
        fontPx,
        parts,
        Math.max(STARRED_MAX_WIDTH, nameWidth(radiusCss)) - parts.extra,
        isDir && !hovered
          ? null
          : isDir
            ? { width: Math.max(STARRED_MAX_WIDTH, nameWidth(radiusCss)), lines: HOVER_NAME_LINES }
            : {
                width: fileWrapWidth(OPEN_NAME_EMS, fontPx, radiusCss),
                lines: hovered ? HOVER_NAME_LINES : lit ? OPEN_NAME_LINES : FILE_NAME_LINES,
              },
      );
      if (!layout) continue;

      // Where an ordinary label would go while the node has room for it; centred on the
      // node once it is too small, where the name also marks where the node is.
      const inPlace = isDir ? radiusCss >= fontPx * 2.5 : radiusCss * cam.dpr >= FILE_LABEL_MIN_PX;
      const baseY = !inPlace
        ? screen.y
        : isDir
          ? screen.y - radiusCss + fontPx * 1.1
          : fileNameY(screen.y, radiusCss, fontPx);
      // Two starred names can land in the same place — a directory and a file inside it,
      // zoomed far out — so a clash is resolved by stepping one of them up or down.
      const blockHeight = fontPx * 1.24 + (layout.lines.length - 1) * layout.lineHeight;
      let box: Box | null = null;
      let y = baseY;
      for (const step of [0, 1, -1, 2, -2]) {
        const candidateY = baseY + step * (blockHeight + fontPx * 0.06);
        const candidate = this.nameBox(layout, screen.x, candidateY, fontPx);
        if (!overlaps(candidate)) {
          box = candidate;
          y = candidateY;
          break;
        }
      }
      box ??= this.nameBox(layout, screen.x, baseY, fontPx);
      if (offScreen(box)) continue;
      claimed.push(box);
      if (!isDir) {
        hits.push({ node, name: box, gap: inPlace ? gapBox(screen.x, screen.y, radiusCss, box[1]) : null });
      }

      this.drawLines(layout, screen.x, y, font, fontPx, parts, look, faded(node), '#ffffff', 0.95);
    }

    const isStarred = new Set(starred);
    for (const c of candidates) {
      if (isStarred.has(c.node)) continue;
      const screen = cam.worldToScreen(c.x, c.y);
      const isDir = (tree.flags[c.node]! & FLAG_DIR) !== 0;
      // A shaped directory's name sits at the top of the room its shape leaves inside,
      // not the top of its layout circle, which can be outside the shape altogether.
      const radiusCss = (c.radiusPx / dpr) * (isDir && shape ? (INRADIUS[shape[c.node]!] ?? 1) : 1);

      const fade = isDir
        ? Math.min(1, (c.radiusPx - LABEL_MIN_PX) / (FADE_TO_PX - LABEL_MIN_PX))
        : Math.min(1, (c.radiusPx - FILE_LABEL_MIN_PX) / (FILE_FADE_TO_PX - FILE_LABEL_MIN_PX));
      const lit = highlight ? highlight[c.node]! > 0 : false;
      const hovered = c.node === extras.hovered;

      // Quantised to half a pixel. The raw size varies continuously with zoom, which
      // would make every cached text width a miss on every frame of a zoom — and text
      // measurement is the most expensive thing here. It also stops glyph widths
      // shimmering as the map scales.
      const fontPx = quantise(fontSize(isDir, radiusCss));
      const font = this.font(isDir, fontPx, lit);
      const look = lookOf(c.node);
      const parts = this.decorations(font, fontPx, marksOf(c.node, false), look);

      // A file's name wraps over two lines, or three for an open file, at a width in ems of
      // its own font; see `FILE_NAME_EMS`. The name under the pointer is shown in full.
      const layout = this.layoutName(
        textOf(c.node),
        font,
        fontPx,
        parts,
        nameWidth(radiusCss) - parts.extra,
        isDir
          ? // A directory's name is drawn on one line and truncated; hovered, it wraps at
            // that same width instead, over as many lines as it takes.
            hovered
            ? { width: nameWidth(radiusCss), lines: HOVER_NAME_LINES }
            : null
          : {
              width: fileWrapWidth(c.open ? OPEN_NAME_EMS : FILE_NAME_EMS, fontPx, radiusCss),
              lines: hovered ? HOVER_NAME_LINES : c.open ? OPEN_NAME_LINES : FILE_NAME_LINES,
            },
      );
      if (!layout) continue;

      // A directory's interior belongs to its children, so its name sits just inside the
      // top edge. A file's name goes below its page.
      const y = isDir ? screen.y - radiusCss + fontPx * 1.1 : fileNameY(screen.y, radiusCss, fontPx);

      const box = this.nameBox(layout, screen.x, y, fontPx);
      if (offScreen(box) || overlaps(box)) continue;
      claimed.push(box);
      if (!isDir) hits.push({ node: c.node, name: box, gap: gapBox(screen.x, screen.y, radiusCss, box[1]) });

      const color = lit ? '#ffffff' : isDir ? 'rgba(255,255,255,0.88)' : 'rgba(255,255,255,0.82)';
      this.drawLines(
        layout,
        screen.x,
        y,
        font,
        fontPx,
        parts,
        look,
        fade * faded(c.node),
        color,
        isDir ? 0.85 : 0.95,
      );
    }

    ctx.globalAlpha = 1;
    return hits;
  }

  /**
   * A translucent rounded rectangle behind everything already drawn on this layer, for
   * the hovered file. Behind, so the file's icon and name stay crisp on top of it.
   */
  highlightBehind(box: Box): void {
    const ctx = this.ctx;
    const pad = Math.max(3, Math.min(10, (box[3] - box[1]) * 0.05));
    ctx.save();
    ctx.globalCompositeOperation = 'destination-over';
    ctx.beginPath();
    ctx.roundRect(
      box[0] - pad,
      box[1] - pad,
      box[2] - box[0] + pad * 2,
      box[3] - box[1] + pad * 2,
      Math.min(8, pad * 1.6),
    );
    ctx.fillStyle = 'rgba(255, 255, 255, 0.16)';
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.4)';
    ctx.stroke();
    ctx.restore();
  }

  /**
   * The ring that says which file the editor is on, drawn over everything else on this
   * layer rather than behind it.
   *
   * Zoomed out, the open-file halo is what finds your work. Zoomed in it stops
   * distinguishing anything: the page is already white and a white page cannot get
   * brighter, so an outline in the editor's own focus colour carries the selection
   * instead. A dark line outside it keeps the ring visible over a pale page.
   *
   * `box` is the file's page, or its image where it has one — see `drawFocusRing`.
   *
   * The padding is a fraction of the file rather than of the box, because the box is
   * shorter for a wide image than for a page and the ring should sit the same distance out
   * either way. It is capped well inside the gap `fileNameY` leaves beneath the page, so
   * the ring never reaches the name. What has to clear the name is the ring's *stroked*
   * edge, `pad + 1.5 * width`, not the path it is stroked along — the line straddles the
   * path, and the dark one sits outside it again.
   *
   * The line scales with the file too, between `RING_MIN_WIDTH` and `RING_MAX_WIDTH`. A
   * fixed width is drawn for a fixed number of pixels however small the thing it encircles,
   * so zoomed out it stops being an outline and becomes a blob; and the same width around a
   * page filling the screen reads as hairline. The dark line behind it keeps its proportion
   * to the coloured one, so the pair looks the same at every size, only smaller.
   */
  focusRing(box: Box, radiusCss: number): void {
    const ctx = this.ctx;
    const pad = Math.max(1.5, Math.min(6, radiusCss * RING_PAD_RADII));
    const width = Math.max(RING_MIN_WIDTH, Math.min(RING_MAX_WIDTH, radiusCss * RING_WIDTH_RADII));
    const radius = Math.min(10, pad * 1.6);
    const outline = (inset: number, width: number, color: string): void => {
      ctx.beginPath();
      ctx.roundRect(
        box[0] - pad - inset,
        box[1] - pad - inset,
        box[2] - box[0] + (pad + inset) * 2,
        box[3] - box[1] + (pad + inset) * 2,
        radius + inset,
      );
      ctx.lineWidth = width;
      ctx.strokeStyle = color;
      ctx.stroke();
    };
    ctx.save();
    ctx.globalAlpha = 1;
    outline(width * 0.75, width * 1.5, 'rgba(0, 0, 0, 0.5)');
    outline(0, width, this.focusColor);
    ctx.restore();
  }

  clear(): void {
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }
}

/** How far the focused file's ring sits outside its page, as a fraction of the file. */
const RING_PAD_RADII = 0.035;
/**
 * How thick the ring's line is, as a fraction of the file, and the range it is held to.
 * The floor is a whole CSS pixel: below that a line only fades rather than thinning, and a
 * ring that faint no longer says anything.
 */
const RING_WIDTH_RADII = 0.02;
const RING_MIN_WIDTH = 1;
const RING_MAX_WIDTH = 3;

/** Only the renderer harness sees this: inside VSCode the theme always sets a focus colour. */
const FOCUS_FALLBACK = '#4a9eff';

/** What the label pass needs that is neither geometry nor style. */
export interface LabelExtras {
  /**
   * The node under the pointer, whose name is drawn in full rather than truncated, and
   * which gets its space before the others so expanding it never loses it to a collision.
   */
  hovered: number;
  /** What a node links to, if it is a symbolic link. */
  link: (node: number) => SymlinkInfo | null;
}
