import { pathOf, unpackNames, type PackedTree } from '../shared/protocol.js';
import { Camera } from './Camera.js';
import { collect, pick, InstanceBuffer } from './Culler.js';
import { Labels } from './Labels.js';
import { attachInput } from './Input.js';
import { buildColors } from './palette.js';
import { Renderer } from './Renderer.js';

export interface MapViewCallbacks {
  onOpenFile(path: string, preview: boolean): void;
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
   * Marks open files and the directories containing them.
   *
   * The ancestor walk happens here rather than on the extension host because the webview
   * already has the tree: it is a few hundred pointer hops up the parent array, and
   * sending a precomputed set would mean shipping a list that changes on every tab
   * switch.
   */
  setOpenFiles(open: readonly string[], active: string | null, dirty: readonly string[]): void {
    const tree = this.tree;
    if (!tree) return;

    const n = tree.parent.length;
    if (open.length === 0) {
      this.brightness = null;
      this.invalidate();
      return;
    }

    // Everything else dims, so the highlight reads as emphasis rather than leaving the
    // map uniformly bright.
    const brightness = new Float32Array(n).fill(0.62);
    for (const path of open) {
      const node = this.index.get(path);
      if (node === undefined) continue;
      brightness[node] = 2.0;

      // The chain brightens with depth. A flat value would light the root as strongly
      // as the containing folder, and since the root is an ancestor of everything that
      // washes the whole map out and says nothing about where the work is.
      const depth = tree.depth[node]! || 1;
      for (let p = tree.parent[node]!; p >= 0; p = tree.parent[p]!) {
        const value = 0.8 + 0.75 * (tree.depth[p]! / depth);
        if (brightness[p]! < value) brightness[p] = value;
      }
    }
    for (const path of dirty) {
      const node = this.index.get(path);
      if (node !== undefined) brightness[node] = 2.4;
    }
    if (active !== null) {
      const node = this.index.get(active);
      if (node !== undefined) brightness[node] = 3.0;
    }

    this.brightness = brightness;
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

/** Brightness above 1 means the node is open or an ancestor of one. */
function asFlags(brightness: Float32Array): Uint8Array {
  const flags = new Uint8Array(brightness.length);
  for (let i = 0; i < brightness.length; i++) flags[i] = brightness[i]! > 1.01 ? 1 : 0;
  return flags;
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
