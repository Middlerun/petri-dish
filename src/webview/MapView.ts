import { pathOf, unpackNames, type PackedTree } from '../shared/protocol.js';
import { Camera } from './Camera.js';
import { collect, pick, GlowBuffer, InstanceBuffer } from './Culler.js';
import { Labels } from './Labels.js';
import { attachInput } from './Input.js';
import { buildColors } from './palette.js';
import { Renderer } from './Renderer.js';

export interface MapViewCallbacks {
  onOpenFile(path: string, preview: boolean): void;
  onCloseFile(path: string): void;
  onStatus(text: string): void;
  /** Per-frame timings, used by the renderer harness. */
  onFrame?(info: { instances: number; visited: number; cpuMs: number }): void;
}

/**
 * Owns the canvas, the camera and the render loop.
 *
 * Frames are only scheduled when something has actually changed. An editor pane that
 * quietly burns a GPU core while nobody is looking at it is a real cost to the user,
 * so the idle state here is genuinely idle.
 */
export class MapView {
  readonly camera = new Camera();
  private renderer: Renderer;
  private instances = new InstanceBuffer();
  private glow = new GlowBuffer();
  /** Nodes for open files, with how strongly each should burn. */
  private lit: Array<{ node: number; intensity: number }> = [];
  private openNodes = new Set<number>();
  /**
   * Open files as the host reported them, by path.
   *
   * Paths are the durable record; the node ids derived from them are not. Every rescan
   * builds a new tree with ids renumbered, and the host's report can arrive before the
   * first tree does — after a window reload it always does. Keeping the paths and
   * re-resolving them whenever the tree changes makes both of those non-events.
   */
  private openState: { open: string[]; active: string | null; dirty: string[] } = {
    open: [],
    active: null,
    dirty: [],
  };
  private tree: PackedTree | null = null;
  private names: string[] = [];
  private colors: Uint32Array = new Uint32Array(0);
  private brightness: Float32Array | null = null;
  /** Workspace-relative path to node id, built once per tree. */
  private index = new Map<string, number>();
  private dirty = true;
  private frame = 0;
  private lastTime = 0;
  /**
   * Camera transform as of the last completed draw.
   *
   * The loop compares against this rather than trusting callers to announce that they
   * moved the camera. Panning settles the camera immediately so the map tracks the
   * cursor one-to-one, which means it reports no animation in progress — so a scheme
   * that only redraws "while something is moving" leaves the canvas frozen for the whole
   * drag. Deriving it from the camera's actual state removes that whole class of bug.
   */
  private drawnAt = { x: NaN, y: NaN, logScale: NaN, width: 0, height: 0, dpr: 0 };
  private detachInput: () => void;
  private hovered = -1;
  /** Smallest radius in the tree, used to decide how far in zooming is useful. */
  private minRadius = 1;
  /**
   * False until the user pans or zooms. While false the view keeps re-framing the whole
   * repository on resize, so a panel that is opened, laid out and resized in quick
   * succession still ends up showing the map rather than a speck.
   */
  private userHasNavigated = false;

  private labels: Labels;
  private labelCanvas: HTMLCanvasElement;

  constructor(
    private canvas: HTMLCanvasElement,
    labelCanvas: HTMLCanvasElement,
    private callbacks: MapViewCallbacks,
  ) {
    this.renderer = new Renderer(canvas);
    this.labels = new Labels(labelCanvas);
    this.labelCanvas = labelCanvas;

    canvas.addEventListener('webglcontextlost', this.onContextLost);
    canvas.addEventListener('webglcontextrestored', this.onContextRestored);

    this.detachInput = attachInput(canvas, this.camera, {
      onChange: () => {
        this.userHasNavigated = true;
        this.requestFrame();
      },
      // The loop notices the camera moved on its own; this only has to wake it up.
      onHover: (sx, sy) => this.updateHover(sx, sy),
      onActivate: (sx, sy, preview) => this.activate(sx, sy, preview),
      onClose: (sx, sy) => this.closeAt(sx, sy),
      onContextMenu: () => {
        /* Phase 4 */
      },
    });

    const observer = new ResizeObserver(() => this.resize());
    observer.observe(canvas);
    this.resize();
  }

  private onContextLost = (e: Event): void => {
    // Without preventDefault the context is never restored.
    e.preventDefault();
    this.callbacks.onStatus('GPU context lost — restoring');
  };

  private onContextRestored = (): void => {
    this.renderer.createResources();
    this.dirty = true;
    this.requestFrame();
    this.callbacks.onStatus('GPU context restored');
  };

  setTree(tree: PackedTree): void {
    this.tree = tree;
    this.names = unpackNames(tree);
    this.colors = buildColors(tree, this.names);
    this.brightness = null;
    this.buildIndex(tree);
    this.applyOpenFiles();
    this.hovered = -1;
    this.userHasNavigated = false;

    let minRadius = Infinity;
    for (let i = 0; i < tree.r.length; i++) {
      const r = tree.r[i]!;
      if (r > 0 && r < minRadius) minRadius = r;
    }
    this.minRadius = Number.isFinite(minRadius) ? minRadius : 1;

    this.updateZoomLimits();
    // Panning stops once the viewport centre reaches the root's edge, which always
    // leaves at least half a screen of map in view.
    this.camera.setBounds(tree.x[0]!, tree.y[0]!, tree.r[0]!);
    this.fitRoot();
    this.camera.settle();
    this.invalidate();
  }

  /**
   * Builds the path lookup top-down, so each path is one concatenation onto its parent's
   * rather than a walk back to the root for every node.
   */
  private buildIndex(tree: PackedTree): void {
    this.index = new Map();
    const paths = new Array<string>(tree.parent.length);
    paths[0] = '';
    for (let i = 1; i < tree.parent.length; i++) {
      const parent = tree.parent[i]!;
      const prefix = paths[parent]!;
      const path = prefix === '' ? this.names[i]! : `${prefix}/${this.names[i]!}`;
      paths[i] = path;
      this.index.set(path, i);
    }
  }

  /**
   * Marks which files are open.
   *
   * Only files light up. Lighting the containing directories as well sounds helpful but
   * is not: every open file shares most of its ancestors with the others, and the root
   * contains everything, so the highlight spreads across the whole map and stops
   * distinguishing anything. The halo pass carries the signal instead, and it works at
   * any zoom — including the one where a file is far too small to draw at all.
   */
  setOpenFiles(open: readonly string[], active: string | null, dirty: readonly string[]): void {
    this.openState = { open: [...open], active, dirty: [...dirty] };
    this.applyOpenFiles();
  }

  /** Resolves the stored open paths against the current tree. */
  private applyOpenFiles(): void {
    const tree = this.tree;
    // No tree yet: nothing to resolve against, and `setTree` will call back here.
    if (!tree) return;

    const { open, active, dirty } = this.openState;
    const dirtySet = new Set(dirty);
    const brightness = new Float32Array(tree.parent.length).fill(1);
    const lit: Array<{ node: number; intensity: number }> = [];

    for (const path of open) {
      const node = this.index.get(path);
      if (node === undefined) continue;
      const isActive = path === active;
      // A gentle lift, not a flare. The halo already marks the file, and driving the
      // circle's own brightness up as well bleaches out the extension colour that says
      // what kind of file it is.
      brightness[node] = isActive ? 1.35 : 1.18;
      lit.push({ node, intensity: isActive ? 1 : dirtySet.has(path) ? 0.95 : 0.85 });
    }

    // The focused file draws last so its halo sits on top of any it overlaps.
    lit.sort((a, b) => a.intensity - b.intensity);

    this.lit = lit;
    this.openNodes = new Set(lit.map((l) => l.node));
    this.brightness = lit.length > 0 ? brightness : null;
    this.invalidate();
  }

  /**
   * Bounds the zoom range against the actual tree rather than fixed constants: out far
   * enough to see the whole repository with room to spare, in far enough that the
   * smallest file fills the viewport.
   */
  private updateZoomLimits(): void {
    const tree = this.tree;
    if (!tree) return;
    const minDim = Math.min(this.camera.width, this.camera.height);
    const rootR = tree.r[0] || 1;
    this.camera.minLogScale = Math.log(minDim / (rootR * 8));
    this.camera.maxLogScale = Math.log(minDim / (this.minRadius * 0.5));
  }

  private resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    if (this.labelCanvas.width !== w || this.labelCanvas.height !== h) {
      this.labelCanvas.width = w;
      this.labelCanvas.height = h;
    }
    this.camera.resize(rect.width, rect.height, dpr);
    this.updateZoomLimits();
    if (!this.userHasNavigated) {
      this.fitRoot();
      this.camera.settle();
    }
    this.invalidate();
  }

  /** Schedules a frame. The loop redraws only if the camera moved or the view is dirty. */
  requestFrame(): void {
    if (this.frame !== 0) return;
    this.frame = requestAnimationFrame(this.tick);
  }

  /**
   * Forces a redraw on the next frame.
   *
   * Needed whenever the camera is repositioned without animating, since a settled
   * camera reports no movement and the loop would otherwise skip the draw.
   */
  invalidate(): void {
    this.dirty = true;
    this.requestFrame();
  }

  private tick = (time: number): void => {
    this.frame = 0;
    const dt = this.lastTime === 0 ? 16 : Math.min(64, time - this.lastTime);
    this.lastTime = time;

    const moving = this.camera.step(dt);
    if (this.dirty || this.cameraMoved()) {
      this.render();
      this.dirty = false;
    }
    if (moving) this.requestFrame();
    else this.lastTime = 0;
  };

  private cameraMoved(): boolean {
    const c = this.camera;
    const d = this.drawnAt;
    return (
      c.x !== d.x ||
      c.y !== d.y ||
      c.logScale !== d.logScale ||
      c.width !== d.width ||
      c.height !== d.height ||
      c.dpr !== d.dpr
    );
  }

  private render(): void {
    const tree = this.tree;
    if (!tree || this.renderer.isContextLost) return;

    const started = performance.now();
    const result = collect(tree, this.colors, this.brightness, this.camera, this.instances);

    const anchorScreen = this.camera.worldToScreen(tree.x[result.anchor]!, tree.y[result.anchor]!);
    const dpr = this.camera.dpr;
    this.renderer.draw(
      this.instances,
      anchorScreen.x * dpr,
      anchorScreen.y * dpr,
      this.camera.scale * dpr * tree.r[result.anchor]!,
      [0, 0, 0, 0],
    );

    this.buildGlow(tree, result.anchor);
    this.renderer.drawGlow(
      this.glow,
      anchorScreen.x * dpr,
      anchorScreen.y * dpr,
      this.camera.scale * dpr * tree.r[result.anchor]!,
    );

    this.labels.draw(tree, this.names, result.labels, this.camera, this.brightness ? asFlags(this.brightness) : null);

    const c = this.camera;
    this.drawnAt = {
      x: c.x,
      y: c.y,
      logScale: c.logScale,
      width: c.width,
      height: c.height,
      dpr: c.dpr,
    };

    this.callbacks.onFrame?.({
      instances: result.count,
      visited: result.visited,
      cpuMs: performance.now() - started,
    });
  }

  /**
   * Builds the halo instances for open files.
   *
   * The radius is clamped in screen space rather than derived from the file's own size.
   * With the whole repository in view an open file is a fraction of a pixel and is culled
   * outright, so a halo that scaled with it would disappear at exactly the zoom level
   * where it is the only way to find your work. The upper bound stops it swallowing the
   * screen once you have zoomed in far enough that the file speaks for itself.
   */
  private buildGlow(tree: PackedTree, anchor: number): void {
    this.glow.reset();
    if (this.lit.length === 0) return;

    const scalePx = this.camera.scale * this.camera.dpr;
    const ax = tree.x[anchor]!;
    const ay = tree.y[anchor]!;
    const ar = tree.r[anchor]!;
    const anchorScale = scalePx * ar;
    if (anchorScale <= 0) return;

    const halfW = this.camera.width / 2 / this.camera.scale;
    const halfH = this.camera.height / 2 / this.camera.scale;

    for (const { node, intensity } of this.lit) {
      const x = tree.x[node]!;
      const y = tree.y[node]!;
      const glowPx = Math.min(420, Math.max(138, tree.r[node]! * scalePx * 6));
      const glowWorld = glowPx / scalePx;

      // Skip halos entirely outside the viewport.
      if (
        Math.abs(x - this.camera.x) > halfW + glowWorld ||
        Math.abs(y - this.camera.y) > halfH + glowWorld
      ) {
        continue;
      }

      this.glow.push(
        (x - ax) / ar,
        (y - ay) / ar,
        glowPx / anchorScale,
        haloColor(this.colors[node]!, intensity),
      );
    }
  }

  private updateHover(sx: number, sy: number): void {
    if (!this.tree) return;
    const w = this.camera.screenToWorld(sx, sy);
    const hit = pick(this.tree, w.x, w.y);
    if (hit === this.hovered) return;
    this.hovered = hit;
    if (hit < 0) {
      this.callbacks.onStatus('');
      return;
    }
    const path = pathOf(this.tree, this.names, hit) || this.names[0]!;
    this.callbacks.onStatus(`${path} — ${formatBytes(this.tree.size[hit]!)}`);
  }

  private activate(sx: number, sy: number, preview: boolean): void {
    if (!this.tree) return;
    const w = this.camera.screenToWorld(sx, sy);
    const hit = pick(this.tree, w.x, w.y);
    if (hit < 0) return;
    const isDir = this.tree.firstChild[hit] !== -1;
    if (isDir && !preview) {
      this.fitNode(hit);
      return;
    }
    if (!isDir) {
      this.callbacks.onOpenFile(pathOf(this.tree, this.names, hit), preview);
    }
  }

  /** Frames the whole repository. */
  /**
   * Closes the file under the cursor, if it is open.
   *
   * Checked here rather than round-tripping to the extension host, so that middle
   * clicking something that is not open can say so immediately instead of silently
   * doing nothing.
   */
  private closeAt(sx: number, sy: number): void {
    const tree = this.tree;
    if (!tree) return;
    const w = this.camera.screenToWorld(sx, sy);
    const hit = pick(tree, w.x, w.y);
    if (hit < 0) return;
    if (tree.firstChild[hit] !== -1) return; // a directory; nothing to close

    const path = pathOf(tree, this.names, hit);
    if (!this.openNodes.has(hit)) {
      this.callbacks.onStatus(`${path} is not open`);
      return;
    }
    this.callbacks.onCloseFile(path);
  }

  /** Frames the whole repository. */
  fitRoot(): void {
    if (!this.tree) return;
    this.camera.fitCircle(this.tree.x[0]!, this.tree.y[0]!, this.tree.r[0]!);
    this.invalidate();
  }

  /** Frames a node by id, animating there from wherever the camera currently is. */
  fitNode(node: number): void {
    if (!this.tree) return;
    this.userHasNavigated = true;
    this.camera.fitCircle(this.tree.x[node]!, this.tree.y[node]!, this.tree.r[node]!);
    this.invalidate();
  }

  /**
   * Flies to a path, leaving it framed with its surroundings visible.
   *
   * A file on its own fills the screen with a featureless circle, so the view settles a
   * few levels out — enough context to see where the file sits without hunting for it.
   */
  revealPath(target: string, animate = true): boolean {
    const tree = this.tree;
    const node = this.index.get(target);
    if (!tree || node === undefined) return false;
    this.userHasNavigated = true;
    if (animate) {
      this.camera.flyToCircle(tree.x[node]!, tree.y[node]!, tree.r[node]!);
    } else {
      this.camera.fitCircle(tree.x[node]!, tree.y[node]!, tree.r[node]! * 2.2);
      this.camera.settle();
    }
    this.invalidate();
    return true;
  }

  stats(): { instances: number; nodes: number } {
    return {
      instances: this.instances.count,
      nodes: this.tree ? this.tree.parent.length : 0,
    };
  }

  dispose(): void {
    this.detachInput();
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored);
    this.renderer.dispose();
  }
}

/** Brightness above 1 means the node is an open file. */
function asFlags(brightness: Float32Array): Uint8Array {
  const flags = new Uint8Array(brightness.length);
  for (let i = 0; i < brightness.length; i++) flags[i] = brightness[i]! > 1.01 ? 1 : 0;
  return flags;
}

/**
 * The file's own colour, pushed towards white.
 *
 * Keeping a good deal of the extension hue ties the halo to the file it belongs to;
 * pushing it too far towards white makes every halo identical and loses that. Alpha
 * carries the intensity.
 */
function haloColor(packed: number, intensity: number): number {
  const r = packed & 0xff;
  const g = (packed >>> 8) & 0xff;
  const b = (packed >>> 16) & 0xff;
  const mix = (c: number): number => Math.round(Math.min(255, c * 0.5 + 255 * 0.52));
  const a = Math.round(Math.max(0, Math.min(1, intensity)) * 255);
  return (a << 24) | (mix(b) << 16) | (mix(g) << 8) | mix(r);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[i]}`;
}
