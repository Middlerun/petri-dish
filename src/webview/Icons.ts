import { resolveIcon, type IconDefinition, type IconThemeData } from '../shared/iconTheme.js';
import { PAGE } from '../shared/shapes.js';
import type { Camera } from './Camera.js';
import { ICON_FULL_PX, ICON_MIN_PX, type LabelCandidate } from './Culler.js';
/** Icon height as a fraction of the file's radius, before the theme's own glyph scale. */
const ICON_SIZE = 0.42;
/** Centre of the page, where its icon goes, in node-local units. */
const PAGE_CENTRE_Y = (PAGE.top + PAGE.bottom) / 2 + PAGE.fold * 0.2;
/** A deleted file's page is drawn faint; its icon matches. Matches `STRUCK_OPACITY` in node.frag. */
const STRUCK_OPACITY = 0.3;
/** For a glyph whose definition names no colour. */
const DEFAULT_GLYPH_COLOR = '#6f7378';

function smoothstep(from: number, to: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - from) / (to - from)));
  return t * t * (3 - 2 * t);
}

/** `150%` → 1.5. */
function percent(value: string | undefined): number {
  const match = value ? /^(\d+(?:\.\d+)?)%$/.exec(value.trim()) : null;
  return match ? Number(match[1]) / 100 : 1;
}

interface LoadedFont {
  family: string;
  scale: number;
  ready: boolean;
}

/**
 * The Explorer's file icons, drawn on the pages files become when they are large enough.
 *
 * Drawn on the 2D label canvas rather than through WebGL. Icon themes are either a font of
 * glyphs (the default, Seti) or image files (SVG, usually), and the canvas draws both
 * sharply at any size with no texture atlas to build or keep in step with the zoom — and
 * only a few hundred files are ever large enough to need one at a time.
 */
export class Icons {
  private theme: IconThemeData | null = null;
  private fonts = new Map<string, LoadedFont>();
  private images = new Map<string, HTMLImageElement>();
  /** Definition per file name, since thousands of files share a few dozen names' endings. */
  private byName = new Map<string, IconDefinition | null>();
  /** Faces added to the page, removed again when the theme changes. */
  private faces: FontFace[] = [];
  private generation = 0;

  /** @param onLoaded called when a font or image arrives, so the map can redraw. */
  constructor(private readonly onLoaded: () => void) {}

  setTheme(theme: IconThemeData | null): void {
    this.theme = theme;
    this.byName.clear();
    this.images.clear();
    this.fonts.clear();
    for (const face of this.faces) document.fonts.delete(face);
    this.faces = [];
    const generation = ++this.generation;
    if (!theme) return;

    theme.fonts.forEach((font, i) => {
      // A name of our own, so the theme's font can never replace one the page uses.
      const family = `petri-dish-icons-${generation}-${i}`;
      const loaded: LoadedFont = { family, scale: percent(font.size), ready: false };
      this.fonts.set(font.id, loaded);
      const face = new FontFace(family, `url("${font.src}")`, {
        ...(font.weight ? { weight: font.weight } : {}),
        ...(font.style ? { style: font.style } : {}),
      });
      void face.load().then(
        (ready) => {
          if (generation !== this.generation) return;
          document.fonts.add(ready);
          this.faces.push(ready);
          loaded.ready = true;
          this.onLoaded();
        },
        () => {
          /* A font that will not load leaves its icons out, and nothing else. */
        },
      );
    });
  }

  private lookup(name: string): IconDefinition | null {
    const theme = this.theme;
    if (!theme) return null;
    let def = this.byName.get(name);
    if (def === undefined) {
      const id = resolveIcon(theme, name);
      def =
        (id !== undefined && Object.hasOwn(theme.definitions, id) ? theme.definitions[id] : undefined) ??
        null;
      this.byName.set(name, def);
    }
    return def;
  }

  /** The colour of a file's icon, `#rrggbb`, if its theme gives the icon one. */
  colorFor(name: string): string | undefined {
    return this.lookup(name)?.color;
  }

  private image(src: string): HTMLImageElement {
    let img = this.images.get(src);
    if (!img) {
      img = new Image();
      img.decoding = 'async';
      img.onload = () => this.onLoaded();
      img.src = src;
      this.images.set(src, img);
    }
    return img;
  }

  /**
   * Draws the icon on every page in `candidates` — or, for an image file whose image
   * `thumbnail` has, the image itself, in place of the page. The context is in CSS pixels.
   */
  draw(
    ctx: CanvasRenderingContext2D,
    names: readonly string[],
    candidates: readonly LabelCandidate[],
    cam: Camera,
    struck: (node: number) => boolean,
    thumbnail: (node: number, sizePx: number) => CanvasImageSource | null = () => null,
  ): void {
    if (candidates.length === 0) return;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.imageSmoothingQuality = 'high';

    for (const c of candidates) {
      // Fades in with the page, which the node shader turns from the type colour to paper
      // over the same range.
      const fade = smoothstep(ICON_MIN_PX, ICON_FULL_PX, c.radiusPx);
      if (fade <= 0) continue;

      const radiusCss = c.radiusPx / cam.dpr;
      const screen = cam.worldToScreen(c.x, c.y);
      ctx.globalAlpha = fade * (struck(c.node) ? STRUCK_OPACITY : 1);

      const boxW = PAGE.halfWidth * 2 * radiusCss;
      const boxH = (PAGE.bottom - PAGE.top) * radiusCss;
      const thumb = thumbnail(c.node, Math.max(boxW, boxH) * cam.dpr);
      if (thumb) {
        // In the page's place: as large as fits the space the page takes, keeping the
        // image's proportions, and standing on the page's bottom edge so the name stays
        // right beneath it whatever the image's shape.
        const [w, h] = sourceSize(thumb);
        const scale = Math.min(boxW / w, boxH / h);
        const drawW = w * scale;
        const drawH = h * scale;
        const bottom = screen.y + PAGE.bottom * radiusCss;
        ctx.drawImage(thumb, screen.x - drawW / 2, bottom - drawH, drawW, drawH);
        continue;
      }

      if (!this.theme) continue;
      const def = this.lookup(names[c.node] ?? '');
      if (!def) continue;
      const x = screen.x;
      const y = screen.y + PAGE_CENTRE_Y * radiusCss;

      if (def.fontCharacter !== undefined) {
        const font = this.fonts.get(def.fontId ?? this.theme.fonts[0]?.id ?? '');
        if (!font?.ready) continue;
        const size = radiusCss * ICON_SIZE * font.scale * percent(def.fontSize);
        ctx.font = `${size.toFixed(1)}px "${font.family}"`;
        ctx.fillStyle = def.fontColor ?? DEFAULT_GLYPH_COLOR;
        ctx.fillText(def.fontCharacter, x, y);
      } else if (def.iconPath) {
        const img = this.image(def.iconPath);
        if (!img.complete || img.naturalWidth === 0) continue;
        const size = radiusCss * ICON_SIZE * 1.5;
        ctx.drawImage(img, x - size / 2, y - size / 2, size, size);
      }
    }
    ctx.globalAlpha = 1;
  }
}

/** Natural size of anything the canvas can draw that thumbnails come as. */
function sourceSize(source: CanvasImageSource): [number, number] {
  if (source instanceof HTMLImageElement) return [source.naturalWidth || 1, source.naturalHeight || 1];
  if (source instanceof ImageBitmap) return [source.width || 1, source.height || 1];
  return [1, 1];
}
