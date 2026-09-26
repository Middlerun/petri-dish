import { PATTERN_LABELS, PATTERNS, SHAPE_LABELS, SHAPES, shapeSdf } from '../shared/shapes.js';
import { PATTERN_SCALE_MAX, PATTERN_SCALE_MIN, storableStyle, type NodeStyle } from '../shared/styles.js';
import { hexToRgb, oklch, rgbToHex } from './color.js';
import type { MapView, MenuTarget } from './MapView.js';

export interface MenuActions {
  setStyle(path: string, style: NodeStyle | null): void;
  openFile(path: string): void;
  openFileWith(path: string): void;
  closeFile(path: string): void;
  revealInExplorer(path: string): void;
  copyPath(path: string): void;
  repack(path: string): void;
}

/**
 * Twelve hues at even steps around OKLCH, at one lightness and chroma. Even spacing in a
 * perceptual space is what makes them look like a set rather than a random handful, and
 * the shared lightness — between the default directory colours and the file colours —
 * keeps any of them readable as a directory fill.
 */
const SWATCHES: readonly string[] = Array.from({ length: 12 }, (_, i) =>
  rgbToHex(oklch(0.55, 0.11, 25 + i * 30)),
);

/** An edit from the menu: a property set to `undefined` is being cleared. */
type StyleChange = { [K in keyof NodeStyle]?: NodeStyle[K] | undefined };

/** Matches `PATTERN_FREQUENCY` in node.frag, so previews show the real density. */
const PATTERN_FREQUENCY = 7;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Whether a local point is inked by a pattern. A CPU rendition of `patternInk` in node.frag. */
function inked(pattern: number, x: number, y: number, freq: number): boolean {
  const lines = (t: number): number => Math.abs(((((t + 0.5) % 1) + 1) % 1) - 0.5);
  const qx = x * freq;
  const qy = y * freq;
  switch (pattern) {
    case 1:
      return Math.hypot((((qx % 1) + 1) % 1) - 0.5, (((qy % 1) + 1) % 1) - 0.5) < 0.2;
    case 2:
      return lines((qx + qy) * Math.SQRT1_2) < 0.12;
    case 3:
      return Math.min(lines((qx + qy) * Math.SQRT1_2), lines((qx - qy) * Math.SQRT1_2)) < 0.09;
    case 4:
      return lines(Math.hypot(x, y) * freq) < 0.14;
    case 5:
      return Math.min(lines(qx), lines(qy)) < 0.06;
    case 6: {
      const cx = Math.floor(qx * 2);
      const cy = Math.floor(qy * 2);
      const h = Math.sin(cx * 12.9898 + cy * 78.233) * 43758.5453;
      return h - Math.floor(h) > 0.7;
    }
    default:
      return false;
  }
}

/**
 * Draws a shape swatch by evaluating the same signed distance functions the renderer
 * uses, so a tile in the menu is exactly what clicking it will produce.
 */
function drawTile(
  canvas: HTMLCanvasElement,
  shape: number,
  pattern: number,
  fill: string,
  scale: number,
): void {
  const css = 26;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const size = Math.round(css * dpr);
  canvas.width = size;
  canvas.height = size;
  canvas.style.width = `${css}px`;
  canvas.style.height = `${css}px`;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const base = hexToRgb(fill);
  const luma = 0.2126 * base.r + 0.7152 * base.g + 0.0722 * base.b;
  const ink =
    luma < 0.4
      ? { r: base.r + (1 - base.r) * 0.26, g: base.g + (1 - base.g) * 0.26, b: base.b + (1 - base.b) * 0.26 }
      : { r: base.r * 0.76, g: base.g * 0.76, b: base.b * 0.76 };

  // Scaled up for the tile, since the real density would be lost at this size.
  const freq = (PATTERN_FREQUENCY / Math.max(scale, 0.01)) * 0.45;
  const image = ctx.createImageData(size, size);
  const px = 1 / (size / 2);
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const x = (i + 0.5) * px - 1;
      const y = (j + 0.5) * px - 1;
      const d = shapeSdf(shape, x / 0.92, y / 0.92);
      const cover = Math.min(1, Math.max(0, 0.5 - d / (px * 1.1)));
      if (cover <= 0) continue;
      const c = pattern > 0 && inked(pattern, x, y, freq) ? ink : base;
      const o = (j * size + i) * 4;
      image.data[o] = Math.round(c.r * 255);
      image.data[o + 1] = Math.round(c.g * 255);
      image.data[o + 2] = Math.round(c.b * 255);
      image.data[o + 3] = Math.round(cover * 255);
    }
  }
  ctx.putImageData(image, 0, 0);
}

/**
 * The right-click menu.
 *
 * An HTML menu inside the webview rather than VSCode's native one. Native webview menus
 * attach to DOM elements, but everything here is drawn on a canvas, and they can only
 * list fixed commands — no swatches, no shape previews, no slider, and no way to preview
 * a choice while hovering over it. Styling uses VSCode's menu theme colours so it looks
 * native anyway.
 *
 * Hovering over a choice previews it on the map; clicking it saves it and leaves the menu
 * open, since styling usually means adjusting a few things in a row.
 */
export class ContextMenu {
  private root: HTMLDivElement | null = null;
  private target: MenuTarget | null = null;
  /** The directory's own style as edited so far. */
  private style: NodeStyle = {};
  /** Set while the native colour picker is open, which takes focus away from the page. */
  private pickingColor = false;

  constructor(
    private readonly view: MapView,
    private readonly actions: MenuActions,
  ) {
    window.addEventListener('pointerdown', this.onOutsidePointer, true);
    window.addEventListener('keydown', this.onKey, true);
    window.addEventListener('blur', this.onBlur);
    window.addEventListener('resize', this.close);
  }

  get isOpen(): boolean {
    return this.root !== null;
  }

  open(target: MenuTarget, container: HTMLElement): void {
    this.close();
    this.target = target;
    this.style = { ...(target.own ?? {}) };

    const root = el('div', 'cm');
    root.setAttribute('role', 'menu');
    root.setAttribute('aria-label', target.path || 'Repository');
    root.addEventListener('contextmenu', (e) => e.preventDefault());

    root.append(el('div', 'cm-title', target.path || '(repository root)'));
    // A link's own path says nothing about where it goes, which is the thing worth knowing.
    if (target.link) root.append(el('div', 'cm-title', `↪ ${target.link.to}`));
    if (target.isDir) this.buildStyleSection(root, target);
    this.buildActions(root, target);

    container.append(root);
    this.root = root;
    this.position(root, target.x, target.y);
    // Focus goes to the menu rather than its first item. Focusing a choice previews it,
    // and the first item is the circle tile, so the map would show every shaped directory
    // as a circle the moment its menu opened. The arrow keys still start from the top.
    root.tabIndex = -1;
    root.focus();
  }

  close = (): void => {
    if (!this.root) return;
    this.view.endPreview();
    this.root.remove();
    this.root = null;
    this.target = null;
    this.pickingColor = false;
  };

  dispose(): void {
    this.close();
    window.removeEventListener('pointerdown', this.onOutsidePointer, true);
    window.removeEventListener('keydown', this.onKey, true);
    window.removeEventListener('blur', this.onBlur);
    window.removeEventListener('resize', this.close);
  }

  // --- building ----------------------------------------------------------------------

  private buildStyleSection(root: HTMLElement, target: MenuTarget): void {
    const fill = (): string => this.style.color ?? target.fill;
    const shapeNow = (): number => (this.style.shape ? SHAPES.indexOf(this.style.shape) : target.shape);
    const patternNow = (): number =>
      this.style.pattern ? PATTERNS.indexOf(this.style.pattern) : target.pattern;
    const scaleNow = (): number => this.style.patternScale ?? target.patternScale;

    // Shape
    const shapes = this.section(root, 'Shape');
    const shapeTiles: HTMLButtonElement[] = [];
    SHAPES.forEach((shape, id) => {
      const tile = this.tile(SHAPE_LABELS[shape], () => drawTile(canvas, id, 0, fill(), 1));
      const canvas = tile.querySelector('canvas')!;
      this.bindChoice(tile, { shape }, () => shapeNow() === id);
      shapeTiles.push(tile);
      shapes.append(tile);
    });

    // Colour
    const colors = this.section(root, 'Colour');
    colors.classList.add('cm-swatches');
    const auto = el('button', 'cm-swatch cm-swatch-auto', 'A');
    auto.title = 'Automatic';
    auto.setAttribute('role', 'menuitemradio');
    this.bindChoice(auto, { color: undefined }, () => this.style.color === undefined);
    colors.append(auto);
    for (const hex of SWATCHES) {
      const swatch = el('button', 'cm-swatch');
      swatch.title = hex;
      swatch.setAttribute('role', 'menuitemradio');
      swatch.style.backgroundColor = hex;
      this.bindChoice(swatch, { color: hex }, () => this.style.color === hex);
      colors.append(swatch);
    }
    const custom = el('input', 'cm-color');
    custom.type = 'color';
    custom.title = 'Custom colour';
    custom.value = this.style.color ?? target.fill;
    custom.addEventListener('pointerdown', () => (this.pickingColor = true));
    custom.addEventListener('input', () => this.preview({ color: custom.value.toLowerCase() }));
    custom.addEventListener('change', () => {
      this.pickingColor = false;
      this.commit({ color: custom.value.toLowerCase() });
    });
    colors.append(custom);

    // Texture
    const patterns = this.section(root, 'Texture');
    const patternTiles: Array<{ tile: HTMLButtonElement; id: number }> = [];
    PATTERNS.forEach((pattern, id) => {
      const tile = this.tile(PATTERN_LABELS[pattern], () =>
        drawTile(canvas, shapeNow(), id, fill(), scaleNow()),
      );
      const canvas = tile.querySelector('canvas')!;
      this.bindChoice(tile, { pattern }, () => patternNow() === id);
      patternTiles.push({ tile, id });
      patterns.append(tile);
    });

    const sizeRow = el('label', 'cm-row');
    sizeRow.append(el('span', 'cm-row-label', 'Texture size'));
    const slider = el('input', 'cm-slider');
    slider.type = 'range';
    // Logarithmic, so doubling and halving take the same travel.
    slider.min = String(Math.log2(PATTERN_SCALE_MIN));
    slider.max = String(Math.log2(PATTERN_SCALE_MAX));
    slider.step = '0.05';
    slider.value = String(Math.log2(scaleNow()));
    slider.setAttribute('aria-label', 'Texture size');
    const scaleOf = (): number => Math.round(2 ** Number(slider.value) * 100) / 100;
    slider.addEventListener('input', () => this.preview({ patternScale: scaleOf() }));
    slider.addEventListener('change', () => this.commit({ patternScale: scaleOf() }));
    sizeRow.append(slider);
    root.append(sizeRow);

    // A star marks a place rather than styling it, so resetting the look keeps it.
    const reset = this.item(root, 'Reset style', () => {
      this.style = this.style.star ? { star: true } : {};
      this.save();
      this.refresh();
    });
    reset.disabled = !hasLook(this.style);

    root.append(el('div', 'cm-separator'));

    this.redraw = () => {
      for (const t of shapeTiles) t.dispatchEvent(new Event('cm-redraw'));
      for (const { tile } of patternTiles) tile.dispatchEvent(new Event('cm-redraw'));
      custom.value = this.style.color ?? target.fill;
      reset.disabled = !hasLook(this.style);
    };
  }

  private buildActions(root: HTMLElement, target: MenuTarget): void {
    const { path } = target;
    if (!target.isDir) {
      // Clicking a link whose target is on the map goes there, so the way to open the link
      // itself is here. Listed first either way: it is what a click does for everything else.
      const onMap = target.link?.onMap ?? null;
      if (onMap !== null) {
        this.item(root, 'Go to Link Target', () => this.run(() => this.view.revealPath(onMap)));
      }
      this.item(root, 'Open', () => this.run(() => this.actions.openFile(path)));
      this.item(root, 'Open With…', () => this.run(() => this.actions.openFileWith(path)));
      if (target.isOpen) this.item(root, 'Close', () => this.run(() => this.actions.closeFile(path)));
    } else {
      this.item(root, 'Fit to View', () => this.run(() => this.view.fitPath(path)));
    }
    const starred = this.style.star === true;
    // Saved before closing, since saving needs the target that closing forgets.
    const star = this.item(root, starred ? 'Unstar' : 'Star', () => {
      this.commit({ star: starred ? undefined : true });
      this.close();
    });
    star.title = 'A starred name stays on the map at every zoom level.';
    this.item(root, 'Reveal in Explorer', () => this.run(() => this.actions.revealInExplorer(path)));
    this.item(root, 'Copy Path', () => this.run(() => this.actions.copyPath(path)));
    if (target.isDir) {
      const repack = this.item(root, 'Re-pack Layout', () => this.run(() => this.actions.repack(path)));
      repack.title =
        'Packs this directory’s contents afresh, closing gaps left by deleted files. ' +
        'Its arrangement will change.';
    }
  }

  private section(root: HTMLElement, label: string): HTMLDivElement {
    root.append(el('div', 'cm-label', label));
    const row = el('div', 'cm-tiles');
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', label);
    root.append(row);
    return row;
  }

  private tile(label: string, draw: () => void): HTMLButtonElement {
    const tile = el('button', 'cm-tile');
    tile.title = label;
    tile.setAttribute('role', 'menuitemradio');
    tile.setAttribute('aria-label', label);
    tile.append(el('canvas'));
    tile.addEventListener('cm-redraw', draw);
    queueMicrotask(draw);
    return tile;
  }

  private item(root: HTMLElement, label: string, onClick: () => void): HTMLButtonElement {
    const button = el('button', 'cm-item', label);
    button.setAttribute('role', 'menuitem');
    button.addEventListener('click', onClick);
    root.append(button);
    return button;
  }

  /** Hover or focus previews the choice; leaving restores; clicking keeps it. */
  private bindChoice(node: HTMLButtonElement, change: StyleChange, selected: () => boolean): void {
    const sync = (): void => node.setAttribute('aria-checked', String(selected()));
    sync();
    node.addEventListener('cm-redraw', sync);
    node.addEventListener('pointerenter', () => this.preview(change));
    node.addEventListener('focus', () => this.preview(change));
    node.addEventListener('pointerleave', () => this.restorePreview());
    node.addEventListener('blur', () => this.restorePreview());
    node.addEventListener('click', () => this.commit(change));
  }

  // --- state -------------------------------------------------------------------------

  private redraw: () => void = () => {};

  /**
   * The style with a change applied, in the form it will be stored. Goes through the same
   * validation as the file, so choosing "circle" or "solid" clears that property here too,
   * and the menu never disagrees with what is saved.
   */
  private merged(change: StyleChange): NodeStyle | null {
    const next: StyleChange = { ...this.style, ...change };
    for (const key of Object.keys(next) as Array<keyof NodeStyle>) {
      if (next[key] === undefined) delete next[key];
    }
    return storableStyle(next);
  }

  private preview(change: StyleChange): void {
    if (!this.target) return;
    this.view.previewStyle(this.target.path, this.merged(change));
  }

  private restorePreview(): void {
    if (this.target) this.view.endPreview();
  }

  private commit(change: StyleChange): void {
    this.style = this.merged(change) ?? {};
    this.save();
    this.refresh();
  }

  private save(): void {
    if (!this.target) return;
    const style = Object.keys(this.style).length > 0 ? { ...this.style } : null;
    this.view.applyStyle(this.target.path, style);
    this.actions.setStyle(this.target.path, style);
  }

  private refresh(): void {
    this.redraw();
    for (const node of this.root?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? []) {
      node.dispatchEvent(new Event('cm-redraw'));
    }
  }

  private run(action: () => void): void {
    this.close();
    action();
  }

  // --- placement and dismissal -------------------------------------------------------

  private position(root: HTMLElement, x: number, y: number): void {
    const margin = 8;
    const bounds = root.parentElement!.getBoundingClientRect();
    const rect = root.getBoundingClientRect();
    const left = Math.min(x, bounds.width - rect.width - margin);
    const top = Math.min(y, bounds.height - rect.height - margin);
    root.style.left = `${Math.max(margin, left)}px`;
    root.style.top = `${Math.max(margin, top)}px`;
  }

  private focusables(): HTMLElement[] {
    if (!this.root) return [];
    return [...this.root.querySelectorAll<HTMLElement>('button:not(:disabled), input')];
  }

  private onOutsidePointer = (e: PointerEvent): void => {
    if (this.root && !this.root.contains(e.target as Node)) this.close();
  };

  private onBlur = (): void => {
    // The native colour picker takes focus from the page; that is not a reason to close.
    if (!this.pickingColor) this.close();
  };

  private onKey = (e: KeyboardEvent): void => {
    if (!this.root) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.close();
      return;
    }
    const nav: Record<string, number> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };
    const step = nav[e.key];
    const active = document.activeElement as HTMLElement | null;
    // Let sliders keep their own arrow keys.
    if (step === undefined || (active instanceof HTMLInputElement && active.type === 'range')) return;
    e.preventDefault();
    const items = this.focusables();
    const at = active ? items.indexOf(active) : -1;
    items[(at + step + items.length) % items.length]?.focus();
  };
}

/** Whether a style changes how anything looks, as opposed to only starring it. */
function hasLook(style: NodeStyle): boolean {
  return Object.keys(style).some((key) => key !== 'star');
}
