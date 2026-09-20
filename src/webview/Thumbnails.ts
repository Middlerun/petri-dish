import { underPrefix } from '../shared/mapPaths.js';
import type { ResourceRoot } from '../shared/protocol.js';

/** Image formats the page can draw, by extension. */
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'svg']);

/** Largest side of a stored thumbnail, in device pixels. Larger on screen draws the original. */
const THUMBNAIL_PX = 256;
/** Images loading at once. More would only compete with each other and with the frame. */
const MAX_LOADING = 6;
/** Thumbnails kept, most recently drawn first. A few hundred cover any one screen. */
const MAX_KEPT = 400;
/** Beyond this, an image is left as its icon: decoding it would stall the page for a thumbnail. */
export const MAX_THUMBNAIL_BYTES = 20 * 1024 * 1024;

export function isImage(name: string): boolean {
  const dot = name.lastIndexOf('.');
  return dot > 0 && IMAGE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

interface Entry {
  state: 'queued' | 'loading' | 'ready' | 'failed';
  img: HTMLImageElement | null;
  /** A small copy, for drawing at thumbnail size without resampling the original each frame. */
  bitmap: ImageBitmap | null;
  lastUsed: number;
}

/**
 * Image files' own contents, drawn in place of their pages.
 *
 * Loaded from the workspace through the webview's resource URLs, only for images on screen
 * and large enough to be pages, a few at a time. Each is decoded once and kept as a small
 * bitmap, since drawing a full-size image down to a thumbnail every frame is expensive; the
 * original is drawn instead only once the page is larger than the bitmap.
 *
 * Loaded as images, so an SVG from the repository cannot run anything: an SVG in an image
 * element has scripting and external loads disabled.
 */
export class Thumbnails {
  private roots: ResourceRoot[] = [];
  private entries = new Map<string, Entry>();
  private queue: string[] = [];
  private loading = 0;
  private clock = 0;

  /** @param onLoaded called when a thumbnail arrives, so the map can redraw. */
  constructor(private readonly onLoaded: () => void) {}

  setRoots(roots: readonly ResourceRoot[]): void {
    this.roots = [...roots];
    this.clear();
  }

  private clear(): void {
    for (const entry of this.entries.values()) entry.bitmap?.close();
    this.entries.clear();
    this.queue = [];
  }

  private urlFor(mapPath: string): string | null {
    for (const root of this.roots) {
      const relative = underPrefix(root.prefix, mapPath);
      if (relative === undefined || relative === '') continue;
      return `${root.base.replace(/\/$/, '')}/${relative.split('/').map(encodeURIComponent).join('/')}`;
    }
    return null;
  }

  /** Whether an image has loaded, so its page can give way to it. */
  isReady(mapPath: string): boolean {
    return this.entries.get(mapPath)?.state === 'ready';
  }

  /**
   * What to draw for an image file at a size, in device pixels, or null while it is loading
   * (or cannot be) — the file then stays a page with its icon. Asking is what starts the load.
   */
  get(mapPath: string, sizePx: number): CanvasImageSource | null {
    let entry = this.entries.get(mapPath);
    if (!entry) {
      if (this.roots.length === 0) return null;
      entry = { state: 'queued', img: null, bitmap: null, lastUsed: 0 };
      this.entries.set(mapPath, entry);
      this.queue.push(mapPath);
      this.pump();
    }
    entry.lastUsed = ++this.clock;
    if (entry.state !== 'ready') return null;
    if (sizePx > THUMBNAIL_PX || !entry.bitmap) return entry.img;
    return entry.bitmap;
  }

  private pump(): void {
    while (this.loading < MAX_LOADING && this.queue.length > 0) {
      // Most recently asked for first: what is on screen now, not what was a zoom ago.
      const mapPath = this.queue.pop()!;
      const entry = this.entries.get(mapPath);
      const url = this.urlFor(mapPath);
      if (!entry || entry.state !== 'queued') continue;
      if (!url) {
        entry.state = 'failed';
        continue;
      }
      entry.state = 'loading';
      this.loading++;
      void this.load(url, entry).finally(() => {
        this.loading--;
        this.pump();
      });
    }
    this.evict();
  }

  private async load(url: string, entry: Entry): Promise<void> {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    try {
      await img.decode();
    } catch {
      entry.state = 'failed';
      return;
    }
    entry.img = img;
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (w > 0 && h > 0) {
      const scale = Math.min(1, THUMBNAIL_PX / Math.max(w, h));
      try {
        entry.bitmap = await createImageBitmap(img, {
          resizeWidth: Math.max(1, Math.round(w * scale)),
          resizeHeight: Math.max(1, Math.round(h * scale)),
          resizeQuality: 'medium',
        });
      } catch {
        // Some SVGs cannot be turned into a bitmap; the original is drawn instead.
      }
    }
    entry.state = 'ready';
    this.onLoaded();
  }

  /** Forgets the least recently drawn thumbnails beyond the budget. */
  private evict(): void {
    if (this.entries.size <= MAX_KEPT) return;
    const byAge = [...this.entries].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (const [mapPath, entry] of byAge.slice(0, this.entries.size - MAX_KEPT)) {
      if (entry.state === 'loading') continue;
      entry.bitmap?.close();
      this.entries.delete(mapPath);
    }
  }
}
