import {
  FLAG_DIR,
  GIT_STATUSES,
  pathOf,
  unpackNames,
  type GitStatus,
  type PackedTree,
  type ResourceRoot,
  type SymlinkInfo,
} from '../shared/protocol.js';
import {
  emptyStyleSheet,
  resolveStyles,
  styleSheetFromRecord,
  type NodeStyle,
  type ResolvedStyles,
  type StyleRecord,
  type StyleSheet,
} from '../shared/styles.js';
import type { IconThemeData } from '../shared/iconTheme.js';
import { FILE_SHAPE, PAGE } from '../shared/shapes.js';
import { Camera } from './Camera.js';
import { rgbToHex, unpackRgba } from './color.js';
import { collect, pick, GlowBuffer, ICON_MIN_PX, InstanceBuffer } from './Culler.js';
import { MAX_STATUSES, STATUS_CODE, STATUS_DELETED } from './gitStatus.js';
import { Icons, pageBox, thumbnailBox, thumbnailPx } from './Icons.js';
import { easeOut, interpolate, largestChange, startingGeometry, type Geometry } from './transition.js';
import { litForSearch, search, type SearchHit } from './search.js';
import { isImage, MAX_THUMBNAIL_BYTES, Thumbnails } from './Thumbnails.js';
import { Labels, type Box, type FileNameHit } from './Labels.js';
import { attachInput } from './Input.js';
import { applyRequestedColors, buildColors } from './palette.js';
import { Renderer } from './Renderer.js';

/** A search match, as the search box lists it. */
export interface SearchResult {
  path: string;
  name: string;
  isDir: boolean;
}

/** What a right-click landed on, for the context menu. */
export interface MenuTarget {
  path: string;
  isDir: boolean;
  isOpen: boolean;
  /** Where the menu was asked for, in CSS pixels relative to the canvas. */
  x: number;
  y: number;
  /** The directory's own stored style, which is what the menu edits. */
  own: NodeStyle | null;
  /** What it links to, if it is a symbolic link, and where on the map that is. */
  link: (SymlinkInfo & { onMap: string | null }) | null;
  /** How it currently looks, after inheritance, for the menu's previews. */
  fill: string;
  shape: number;
  pattern: number;
  patternScale: number;
}

export interface MapViewCallbacks {
  onOpenFile(path: string, preview: boolean): void;
  onCloseFile(path: string): void;
  onContextMenu?(target: MenuTarget): void;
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
  /** The focused file's halo, drawn separately so it can reach full white. */
  private highlight = new GlowBuffer();
  /** Node of the focused file, or -1. */
  private activeNode = -1;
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
  /** Workspace-relative path per node id. */
  private paths: string[] = [];
  /** Styles as the host last reported them. */
  private sheet: StyleSheet = emptyStyleSheet();
  /** A style being tried out from the menu, drawn but not saved. */
  private preview: { path: string; style: NodeStyle | null } | null = null;
  /** Shape, texture and colour per node, after inheritance. */
  private looks: ResolvedStyles | null = null;
  /** Starred nodes, whose names are drawn at every zoom level. */
  private starred: number[] = [];
  /** What is being searched for, kept so the search can be re-run on a new tree. */
  private searchQuery = '';
  /** Nodes left lit by the search — the matches and the directories leading to them — or null. */
  private searchLit: Uint8Array | null = null;
  /** The match last flown to, highlighted as if hovered. */
  private searchFocus = -1;
  private searchFocusPath: string | null = null;
  /** A layout change being eased in; see `beginTransition`. */
  private transition: { from: Geometry; to: Geometry; start: number } | null = null;
  /** Where the last frame drew each file's name, for clicks on it. */
  private fileHits: FileNameHit[] = [];
  /** The Explorer's file icons, drawn on the pages large files become. */
  private icons = new Icons(() => this.invalidate());
  /** Image files' own contents, drawn on their pages in place of the icon. */
  private thumbnails = new Thumbnails(() => this.invalidate());
  /** Uncommitted changes by path, as the host last sent them. */
  private gitStatus = new Map<string, GitStatus>();
  /** Symbolic links by path, as the host last sent them. */
  private symlinks = new Map<string, SymlinkInfo>();
  /** The same, per node, since the label pass and the picker both work in node ids. */
  private linkByNode = new Map<number, SymlinkInfo>();
  /** The same, per node: see `STATUS_CODE`. Zero for anything unchanged. */
  private statusByNode: Uint8Array = new Uint8Array(0);
  /** Default colours, which depend on the tree alone and so are built once per tree. */
  private baseColors: Uint32Array = new Uint32Array(0);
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
  /**
   * A reveal that arrived before there was a tree to reveal in. Opening the sidebar from
   * "Reveal in Petri Dish" does exactly this: the request is sent as the view is created,
   * and the tree only follows once the view has loaded.
   */
  private pendingReveal: string | null = null;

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
      // The loop notices the camera moved on its own; this only has to wake it up.
      onChange: () => {
        this.userHasNavigated = true;
        this.requestFrame();
      },
      onHover: (sx, sy) => this.updateHover(sx, sy),
      onLeave: () => this.setHovered(-1),
      onActivate: (sx, sy, preview) => this.activate(sx, sy, preview),
      onClose: (sx, sy) => this.closeAt(sx, sy),
      onContextMenu: (sx, sy) => this.openMenuAt(sx, sy),
    });

    const observer = new ResizeObserver(() => this.resize());
    observer.observe(canvas);
    this.resize();

    // VSCode marks a theme change by swapping classes on <body>; the theme's colours are
    // CSS variables that change with it. Re-read the ones the map draws with.
    new MutationObserver(() => {
      this.labels.readTheme();
      this.invalidate();
    }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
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
    // Captured before anything is replaced, while node ids still refer to the old tree.
    const anchor = this.tree && this.userHasNavigated ? this.captureView() : null;
    const previous = this.tree ? { tree: this.tree, index: this.index } : null;

    this.tree = tree;
    this.names = unpackNames(tree);
    this.brightness = null;
    this.buildIndex(tree);
    this.baseColors = this.fileColors(tree);
    this.restyle();
    this.applyOpenFiles();
    this.resolveGitStatus();
    this.resolveSymlinks();
    // A search in progress applies to the new tree too, and keeps its focus by path.
    if (this.searchQuery) this.runSearch();
    this.searchFocus = this.searchFocusPath !== null ? (this.index.get(this.searchFocusPath) ?? -1) : -1;
    this.hovered = -1;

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

    if (anchor) {
      this.restoreView(anchor);
    } else {
      this.userHasNavigated = false;
      this.fitRoot();
      this.camera.settle();
    }
    if (this.pendingReveal !== null) {
      const target = this.pendingReveal;
      this.pendingReveal = null;
      this.revealPath(target);
    }
    if (previous) this.beginTransition(previous.tree, previous.index, anchor?.path ?? '');
    this.invalidate();
  }

  /**
   * Starts easing from the layout that was on screen to the one just arrived.
   *
   * The new tree's geometry is kept as the target, and the tree itself is set back to the
   * starting geometry, carried into the new frame on the node the view is anchored on — so
   * the first frame is exactly what was showing. Everything that reads the tree (drawing,
   * picking, labels) then sees the layout mid-way, frame by frame. A layout that arrives
   * mid-animation starts from wherever the last one had got to.
   */
  private beginTransition(old: PackedTree, oldIndex: Map<string, number>, anchorPath: string): void {
    const tree = this.tree;
    this.transition = null;
    if (!tree || REDUCED_MOTION.matches) return;
    const oldAnchor = anchorPath === '' ? 0 : oldIndex.get(anchorPath);
    const newAnchor = anchorPath === '' ? 0 : this.index.get(anchorPath);
    // Without the anchor in both, the view kept its world coordinates, so those are the frame.
    const frame =
      oldAnchor !== undefined && newAnchor !== undefined
        ? {
            fromX: old.x[oldAnchor]!,
            fromY: old.y[oldAnchor]!,
            fromR: old.r[oldAnchor]!,
            toX: tree.x[newAnchor]!,
            toY: tree.y[newAnchor]!,
            toR: tree.r[newAnchor]!,
          }
        : { fromX: 0, fromY: 0, fromR: 1, toX: 0, toY: 0, toR: 1 };
    const to = { x: new Float64Array(tree.x), y: new Float64Array(tree.y), r: new Float64Array(tree.r) };
    const paths = this.paths;
    const from = startingGeometry(
      to,
      tree.parent,
      (node) => (node === 0 ? 0 : (oldIndex.get(paths[node]!) ?? -1)),
      { x: old.x, y: old.y, r: old.r },
      frame,
    );
    // Nothing moved by as much as half a pixel: nothing to show.
    if (largestChange(from, to) * this.camera.scale < 0.5) return;
    interpolate(from, to, 0, tree);
    this.transition = { from, to, start: performance.now() };
  }

  /** Advances the layout animation; true while it is still running. */
  private stepTransition(time: number): boolean {
    const transition = this.transition;
    const tree = this.tree;
    if (!transition || !tree) return false;
    const t = (time - transition.start) / TRANSITION_MS;
    interpolate(transition.from, transition.to, t >= 1 ? 1 : easeOut(t), tree);
    this.dirty = true;
    if (t < 1) return true;
    this.transition = null;
    return false;
  }

  /**
   * Where the camera is, relative to what it is looking at.
   *
   * A new tree arrives on every save, every return to the window and every restyle.
   * Resetting the view each time would throw the user back out to the whole repository,
   * so the view is anchored to the node under the centre of the screen — by path, since
   * node ids are renumbered on every rebuild — and expressed in that node's own frame,
   * so it lands in the same place relative to it even if the node itself moved.
   */
  private captureView(): { path: string; lx: number; ly: number; logScale: number; x: number; y: number } {
    const tree = this.tree!;
    const c = this.camera;
    const hit = pick(tree, c.x, c.y, this.shapes());
    const node = hit >= 0 ? hit : 0;
    const r = tree.r[node]! || 1;
    return {
      path: node === 0 ? '' : pathOf(tree, this.names, node),
      lx: (c.x - tree.x[node]!) / r,
      ly: (c.y - tree.y[node]!) / r,
      logScale: c.logScale + Math.log(r),
      x: c.x,
      y: c.y,
    };
  }

  private restoreView(anchor: ReturnType<MapView['captureView']>): void {
    const tree = this.tree!;
    const node = anchor.path === '' ? 0 : this.index.get(anchor.path);
    if (node === undefined) {
      // The node under the view is gone. The layout is stable, so the old world
      // coordinates are still very nearly right for everything around it.
      this.camera.jumpTo(anchor.x, anchor.y, this.camera.logScale);
      return;
    }
    const r = tree.r[node]! || 1;
    this.camera.jumpTo(
      tree.x[node]! + anchor.lx * r,
      tree.y[node]! + anchor.ly * r,
      anchor.logScale - Math.log(r),
    );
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
    this.paths = paths;
  }

  /** Shape per node, for picking, or null while nothing is styled. */
  private shapes(): Uint8Array | null {
    return this.looks?.shape ?? null;
  }

  /** Replaces the stored styles with the host's. Validated again: the webview trusts nothing it is sent. */
  setStyles(record: StyleRecord): void {
    this.sheet = styleSheetFromRecord(record).sheet;
    this.restyle();
  }

  /** Draws a style without saving it. Null shows the directory with no style of its own. */
  previewStyle(path: string, style: NodeStyle | null): void {
    this.preview = { path, style };
    this.restyle();
  }

  endPreview(): void {
    if (!this.preview) return;
    this.preview = null;
    this.restyle();
  }

  /**
   * Applies a style immediately, ahead of the host saving it and sending the sheet back,
   * so the change does not wait on a round trip.
   */
  applyStyle(path: string, style: NodeStyle | null): void {
    if (style) this.sheet.styles.set(path, style);
    else this.sheet.styles.delete(path);
    this.preview = null;
    this.restyle();
  }

  ownStyle(path: string): NodeStyle | null {
    return this.sheet.styles.get(path) ?? null;
  }

  /** Re-resolves styles and colours. Runs on every new tree, style change and preview. */
  private restyle(): void {
    const tree = this.tree;
    if (!tree) return;

    let sheet = this.sheet;
    if (this.preview) {
      const styles = new Map(sheet.styles);
      if (this.preview.style) styles.set(this.preview.path, this.preview.style);
      else styles.delete(this.preview.path);
      sheet = { styles };
    }

    const paths = this.paths;
    this.looks = resolveStyles(
      {
        count: tree.parent.length,
        parent: (i) => tree.parent[i]!,
        isDir: (i) => (tree.flags[i]! & FLAG_DIR) !== 0,
        path: (i) => paths[i]!,
      },
      sheet,
    );
    // Files are drawn as squares inside the circles the layout gives them. Only the
    // drawing changes: the layout, and so everything's position, is exactly as before.
    for (let i = 0; i < tree.parent.length; i++) {
      if ((tree.flags[i]! & FLAG_DIR) === 0) this.looks.shape[i] = FILE_SHAPE;
    }
    this.colors = applyRequestedColors(this.baseColors, this.looks.color);
    const starred: number[] = [];
    this.looks.star.forEach((flag, i) => {
      if (flag) starred.push(i);
    });
    this.starred = starred;
    this.invalidate();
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
  setResourceRoots(roots: readonly ResourceRoot[]): void {
    this.thumbnails.setRoots(roots);
    this.invalidate();
  }

  private hasPicture(node: number): boolean {
    const tree = this.tree;
    return !!tree && isImage(this.names[node] ?? '') && tree.size[node]! <= MAX_THUMBNAIL_BYTES;
  }

  /** Whether an image file's image has loaded, so it is drawn in place of its page. */
  private pictured(node: number): boolean {
    return this.hasPicture(node) && this.thumbnails.isReady(this.paths[node] ?? '');
  }

  /** An image file's image at a size in device pixels, or null to show it as a page with its icon. */
  private thumbnailFor(node: number, sizePx: number): CanvasImageSource | null {
    return this.hasPicture(node) ? this.thumbnails.get(this.paths[node] ?? '', sizePx) : null;
  }

  /** Replaces the file icons. Files take their icon's colour, so colours are rebuilt too. */
  setIconTheme(theme: IconThemeData | null): void {
    this.icons.setTheme(theme);
    if (this.tree) {
      this.baseColors = this.fileColors(this.tree);
      this.restyle();
    }
    this.invalidate();
  }

  private fileColors(tree: PackedTree): Uint32Array {
    return buildColors(tree, this.names, (name) => this.icons.colorFor(name));
  }

  /**
   * Searches the map, dimming everything but the matches and the directories that lead to
   * them. Returns how many matched, and the best `listed` of them.
   */
  setSearch(query: string, listed: number): { total: number; results: SearchResult[] } {
    this.searchQuery = query;
    this.searchFocus = -1;
    this.searchFocusPath = null;
    const hits = this.runSearch();
    this.invalidate();
    const tree = this.tree;
    if (!tree) return { total: 0, results: [] };
    return {
      total: hits.length,
      results: hits.slice(0, listed).map(({ node }) => ({
        path: this.paths[node]!,
        name: this.names[node]!,
        isDir: (tree.flags[node]! & FLAG_DIR) !== 0,
      })),
    };
  }

  private runSearch(): SearchHit[] {
    const tree = this.tree;
    if (!tree || this.searchQuery.trim() === '') {
      this.searchLit = null;
      return [];
    }
    const hits = search(this.searchQuery, this.names, this.paths);
    this.searchLit = litForSearch(hits, tree.parent);
    return hits;
  }

  clearSearch(): void {
    this.searchQuery = '';
    this.searchLit = null;
    this.searchFocus = -1;
    this.searchFocusPath = null;
    this.invalidate();
  }

  /** Flies to a search match and highlights it. */
  focusSearchResult(path: string): void {
    const node = this.index.get(path);
    if (node === undefined) return;
    this.searchFocus = node;
    this.searchFocusPath = path;
    this.revealPath(path, true);
    this.invalidate();
  }

  /** Brightness with everything the search left unlit dimmed. */
  private dimmedBrightness(lit: Uint8Array): Float32Array {
    const base = this.brightness;
    const out = new Float32Array(lit.length);
    for (let i = 0; i < lit.length; i++) out[i] = (base ? base[i]! : 1) * (lit[i] ? 1 : SEARCH_DIM);
    return out;
  }

  /** Replaces the uncommitted changes. Validated: the webview trusts nothing it is sent. */
  setGitStatus(record: Record<string, unknown>): void {
    const statuses = new Map<string, GitStatus>();
    for (const [path, status] of Object.entries(record)) {
      if (statuses.size >= MAX_STATUSES) break;
      if (GIT_STATUSES.includes(status as GitStatus)) statuses.set(path, status as GitStatus);
    }
    this.gitStatus = statuses;
    this.resolveGitStatus();
    this.invalidate();
  }

  /**
   * Replaces the symbolic links. Validated, like everything else the webview is sent: the
   * record can carry a repository's own paths, so nothing is taken on trust.
   */
  setSymlinks(record: Record<string, unknown>): void {
    const links = new Map<string, SymlinkInfo>();
    for (const [path, value] of Object.entries(record)) {
      if (links.size >= MAX_SYMLINKS) break;
      if (typeof value !== 'object' || value === null) continue;
      const { to, target } = value as { to?: unknown; target?: unknown };
      if (typeof to !== 'string') continue;
      links.set(path, { to, target: typeof target === 'string' ? target : null });
    }
    this.symlinks = links;
    this.resolveSymlinks();
    this.invalidate();
  }

  private resolveSymlinks(): void {
    const byNode = new Map<number, SymlinkInfo>();
    for (const [path, info] of this.symlinks) {
      const node = this.index.get(path);
      if (node !== undefined) byNode.set(node, info);
    }
    this.linkByNode = byNode;
  }

  /** What the node links to, if it is a symbolic link. */
  private linkOf(node: number): SymlinkInfo | null {
    return this.linkByNode.get(node) ?? null;
  }

  /**
   * Where a symbolic link goes on the map, if it goes anywhere the map shows. A link out
   * of the workspace, or to something `.gitignore` keeps off the map, has nowhere to go.
   */
  private linkDestination(node: number): string | null {
    const target = this.linkOf(node)?.target ?? null;
    return target !== null && this.index.has(target) ? target : null;
  }

  private resolveGitStatus(): void {
    const tree = this.tree;
    if (!tree) return;
    const codes = new Uint8Array(tree.parent.length);
    for (const [path, status] of this.gitStatus) {
      const node = this.index.get(path);
      if (node !== undefined && (tree.flags[node]! & FLAG_DIR) === 0) codes[node] = STATUS_CODE[status];
    }
    this.statusByNode = codes;
  }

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
    this.activeNode = active !== null ? (this.index.get(active) ?? -1) : -1;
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
    const animating = this.stepTransition(time);
    if (this.dirty || this.cameraMoved()) {
      this.render();
      this.dirty = false;
    }
    if (moving || animating) this.requestFrame();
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
    const result = collect(
      tree,
      this.colors,
      this.searchLit ? this.dimmedBrightness(this.searchLit) : this.brightness,
      this.looks,
      this.statusByNode,
      this.camera,
      this.instances,
      true,
      (node) => this.pictured(node),
    );

    const searchLit = this.searchLit;
    // While searching, matches' names come first, so they win collisions and the label cap.
    if (searchLit) result.labels.sort((a, b) => searchLit[b.node]! - searchLit[a.node]!);
    // The name under the pointer claims its space before any other, so showing it in full
    // pushes its neighbours' names aside rather than losing to them.
    if (this.hovered >= 0) {
      const at = result.labels.findIndex((l) => l.node === this.hovered);
      if (at > 0) result.labels.unshift(...result.labels.splice(at, 1));
    }
    const faded = (node: number): number => (searchLit && !searchLit[node] ? SEARCH_DIM : 1);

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
      this.highlight,
      anchorScreen.x * dpr,
      anchorScreen.y * dpr,
      this.camera.scale * dpr * tree.r[result.anchor]!,
    );

    this.fileHits = this.labels.draw(
      tree,
      this.names,
      result.labels,
      this.camera,
      this.brightness ? asFlags(this.brightness) : null,
      this.shapes(),
      this.starred,
      this.statusByNode,
      faded,
      { hovered: this.hovered, link: (node) => this.linkOf(node) },
      (ctx) =>
        this.icons.draw(
          ctx,
          this.names,
          result.icons,
          this.camera,
          (node) => (this.statusByNode[node] === STATUS_DELETED ? STRUCK_OPACITY : 1) * faded(node),
          (node, px) => this.thumbnailFor(node, px),
        ),
    );
    this.drawHover(tree, this.hovered);
    if (this.searchFocus !== this.hovered) this.drawHover(tree, this.searchFocus);
    this.drawFocusRing(tree, this.activeNode);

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
    this.highlight.reset();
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
      // While searching, an open file that does not match stays dark with everything else.
      if (this.searchLit && !this.searchLit[node]) continue;
      const x = tree.x[node]!;
      const y = tree.y[node]!;
      const isActive = node === this.activeNode;
      const filePx = tree.r[node]! * scalePx;
      // The focused file's halo follows the same curve with a larger floor and cap, and
      // never shrinks below a few times the file, so its white core covers the file's
      // middle rather than sitting inside it as a spot.
      const glowPx = isActive
        ? Math.max(Math.min(520, Math.max(190, filePx * 6)), filePx * 2.5)
        : Math.min(420, Math.max(138, filePx * 6));
      const glowWorld = glowPx / scalePx;

      // Skip halos entirely outside the viewport.
      if (
        Math.abs(x - this.camera.x) > halfW + glowWorld ||
        Math.abs(y - this.camera.y) > halfH + glowWorld
      ) {
        continue;
      }

      if (isActive) {
        this.highlight.push(
          (x - ax) / ar,
          (y - ay) / ar,
          glowPx / anchorScale,
          ACTIVE_GLOW_COLOR,
          ACTIVE_GLOW_BOOST,
        );
      } else {
        this.glow.push(
          (x - ax) / ar,
          (y - ay) / ar,
          glowPx / anchorScale,
          haloColor(this.colors[node]!, intensity),
        );
      }
    }
  }

  /**
   * A file-manager-style highlight around a file's page and name — exactly the area that
   * opens it — drawn behind the icons and text already on the label layer. For the file
   * under the pointer, and for the search match last flown to.
   */
  private drawHover(tree: PackedTree, node: number): void {
    const box = this.fileBox(tree, node);
    if (box) this.labels.highlightBehind(box);
  }

  /**
   * Outlines the file the editor is on, so up close it is plainly the selected one.
   *
   * Zoomed out its halo is the only cue that can work, since the file is a fraction of a
   * pixel. Zoomed in the halo stops saying anything: the page is already white, and a
   * white page cannot be brightened.
   *
   * The ring goes round the file's page alone — or round its image, for a file drawn as
   * one — rather than round the page and the name together as the hover highlight does.
   * The page is the file; a ring wide enough to take in the name is a box with a lot of
   * empty space in it, and on a long wrapped name it dwarfs what it is pointing at.
   */
  private drawFocusRing(tree: PackedTree, node: number): void {
    // A search dims everything it does not match, the focused file included; a ring at
    // full strength around a dimmed file would contradict that.
    if (node < 0 || (this.searchLit && !this.searchLit[node])) return;
    if ((tree.flags[node]! & FLAG_DIR) !== 0) return;
    const radiusCss = tree.r[node]! * this.camera.scale;
    if (radiusCss < HOVER_MIN_RADIUS_CSS) return;
    const c = this.camera.worldToScreen(tree.x[node]!, tree.y[node]!);
    // Below the icon threshold an image file is still drawn as a page, not as its image,
    // so the ring follows the page there too.
    const thumb =
      radiusCss * this.camera.dpr >= ICON_MIN_PX && this.pictured(node)
        ? this.thumbnailFor(node, thumbnailPx(radiusCss) * this.camera.dpr)
        : null;
    const box = thumb ? thumbnailBox(c.x, c.y, radiusCss, thumb) : pageBox(c.x, c.y, radiusCss);
    this.labels.focusRing(box, radiusCss);
  }

  /**
   * The area a file reads as — its page, its name, and the gap between — or null when it
   * is not a file, or is too small for a mark around it to be anything but noise.
   */
  private fileBox(tree: PackedTree, node: number): Box | null {
    if (node < 0 || (tree.flags[node]! & FLAG_DIR) !== 0) return null;
    const r = tree.r[node]! * this.camera.scale;
    if (r < HOVER_MIN_RADIUS_CSS) return null;
    const c = this.camera.worldToScreen(tree.x[node]!, tree.y[node]!);
    const box: Box = [
      c.x - PAGE.halfWidth * r,
      c.y + PAGE.top * r,
      c.x + PAGE.halfWidth * r,
      c.y + PAGE.bottom * r,
    ];
    const hit = this.fileHits.find((h) => h.node === node);
    for (const part of hit ? [hit.name, hit.gap] : []) {
      if (!part) continue;
      box[0] = Math.min(box[0], part[0]);
      box[1] = Math.min(box[1], part[1]);
      box[2] = Math.max(box[2], part[2]);
      box[3] = Math.max(box[3], part[3]);
    }
    return box;
  }

  /**
   * The node under a screen point. A file is hit on its page, its name, or the gap between
   * them — which together are what reads as the file — and not on the rest of its circle.
   * The name was placed by the label pass, so its last-drawn position is checked first.
   */
  private hitTest(sx: number, sy: number): number {
    const tree = this.tree;
    if (!tree) return -1;
    const inside = (b: Box | null): boolean =>
      b !== null && sx >= b[0] && sx <= b[2] && sy >= b[1] && sy <= b[3];
    for (const hit of this.fileHits) {
      if (inside(hit.name) || inside(hit.gap)) return hit.node;
    }
    const w = this.camera.screenToWorld(sx, sy);
    return pick(tree, w.x, w.y, this.shapes());
  }

  private updateHover(sx: number, sy: number): void {
    if (!this.tree) return;
    this.setHovered(this.hitTest(sx, sy));
  }

  private setHovered(hit: number): void {
    const tree = this.tree;
    if (!tree || hit === this.hovered) return;
    this.hovered = hit;
    const isFile = hit >= 0 && (tree.flags[hit]! & FLAG_DIR) === 0;
    this.canvas.classList.toggle('over-file', isFile);
    // The hover highlight is drawn with the frame.
    this.invalidate();
    if (hit < 0) {
      this.callbacks.onStatus('');
      return;
    }
    const path = pathOf(tree, this.names, hit) || this.names[0]!;
    const link = this.linkOf(hit);
    const where = link ? `${path} → ${link.to}` : path;
    this.callbacks.onStatus(`${where} — ${formatBytes(tree.size[hit]!)}`);
  }

  private activate(sx: number, sy: number, preview: boolean): void {
    if (!this.tree) return;
    const hit = this.hitTest(sx, sy);
    if (hit < 0) return;
    const isDir = (this.tree.flags[hit]! & FLAG_DIR) !== 0;
    if (isDir && !preview) {
      this.fitNode(hit);
      return;
    }
    if (!isDir) {
      // A symbolic link to something the map already shows goes there instead of opening:
      // the point of the link is the thing at the other end, and on the map that thing has
      // a place. Opening it is still a click away, from the right-click menu.
      const destination = this.linkDestination(hit);
      if (destination !== null) {
        this.revealPath(destination);
        this.callbacks.onStatus(`${this.paths[hit]!} → ${destination}`);
        return;
      }
      this.callbacks.onOpenFile(pathOf(this.tree, this.names, hit), preview);
    }
  }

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
    const hit = this.hitTest(sx, sy);
    if (hit < 0) return;
    if (tree.flags[hit]! & FLAG_DIR) return; // a directory; nothing to close

    const path = pathOf(tree, this.names, hit);
    if (!this.openNodes.has(hit)) {
      this.callbacks.onStatus(`${path} is not open`);
      return;
    }
    this.callbacks.onCloseFile(path);
  }

  /** Reports what a right-click landed on, so the page can show a menu for it. */
  private openMenuAt(sx: number, sy: number): void {
    const tree = this.tree;
    const looks = this.looks;
    if (!tree || !looks || !this.callbacks.onContextMenu) return;
    const hit = this.hitTest(sx, sy);
    if (hit < 0) return;
    const path = this.paths[hit] ?? '';
    const link = this.linkOf(hit);
    this.callbacks.onContextMenu({
      path,
      isDir: (tree.flags[hit]! & FLAG_DIR) !== 0,
      isOpen: this.openNodes.has(hit),
      link: link && { ...link, onMap: this.linkDestination(hit) },
      x: sx,
      y: sy,
      own: this.sheet.styles.get(path) ?? null,
      fill: rgbToHex(unpackRgba(this.colors[hit]!)),
      shape: looks.shape[hit]!,
      pattern: looks.pattern[hit]!,
      patternScale: looks.patternScale[hit]!,
    });
  }

  /** Frames a path, animating there. */
  fitPath(path: string): void {
    const node = path === '' ? 0 : this.index.get(path);
    if (node !== undefined) this.fitNode(node);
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
    if (!tree) {
      this.pendingReveal = target;
      return true;
    }
    const node = this.index.get(target);
    if (node === undefined) return false;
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

/** How bright, relative to normal, what a search leaves unlit is drawn. */
const SEARCH_DIM = 0.3;
/** A deleted file is drawn faint. Matches `STRUCK_OPACITY` in node.frag. */
const STRUCK_OPACITY = 0.3;

/**
 * How long a layout change takes to ease in. Long enough to see what moved, short enough
 * that the map is never behind what the files say for more than a moment.
 */
const TRANSITION_MS = 280;
/** Layout changes snap instead of easing when the system asks for less motion. */
const REDUCED_MOTION = window.matchMedia('(prefers-reduced-motion: reduce)');

/** Below this radius a file is a speck, and a highlight around it would only be noise. */
const HOVER_MIN_RADIUS_CSS = 6;

/** Cap on the symbolic links the map will hold, as `MAX_STATUSES` caps the git statuses. */
const MAX_SYMLINKS = 20_000;

/**
 * Colour of the focused file's halo: white, with alpha scaling the shoulder around the
 * core. That halo is painted over the map rather than added to it, so at full strength
 * its shoulder alone washes a wide area out to near-white.
 */
const ACTIVE_GLOW_COLOR = ((Math.round(0.8 * 255) << 24) | 0xffffff) >>> 0;

/**
 * Strength of the spike at the centre of the focused file's halo. At 1 the middle clips
 * to solid white out to about 3% of the halo's radius; lower narrows it.
 */
const ACTIVE_GLOW_BOOST = 1.0;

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
