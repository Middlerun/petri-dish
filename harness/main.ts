import '../media/menu.css';
import { emptyCache } from '../src/layout/cache.js';
import { emptyState, relayout } from '../src/layout/layoutTree.js';
import { DEFAULT_LAYOUT_CONFIG } from '../src/layout/types.js';
import { emptyStyleSheet, resolveStyles, styleSheetToRecord } from '../src/shared/styles.js';
import { ContextMenu } from '../src/webview/ContextMenu.js';
import { MapView } from '../src/webview/MapView.js';
import { opensSearch, SearchBox } from '../src/webview/SearchBox.js';
import { Toolbar } from '../src/webview/Toolbar.js';
import type { IconThemeData } from '../src/shared/iconTheme.js';
import type { GitStatus, SymlinkInfo } from '../src/shared/protocol.js';
import { packTree } from '../src/worker/serialize.js';
import { buildTree, type ScannedFile } from '../src/worker/tree.js';

/**
 * Standalone renderer harness.
 *
 * Runs the real renderer and the real layout against a real repository in a plain
 * browser, standing in for the extension host: it keeps the layout state, the styles and
 * the open-file set, and re-lays-out when styles change, just as `MapSession` does. That
 * makes renderer and styling work checkable without an Extension Development Host reload
 * for every edit. Run `npm run harness:data -- <repo>` first.
 */

const canvas = document.getElementById('map') as HTMLCanvasElement;
const labelCanvas = document.getElementById('labels') as HTMLCanvasElement;
const hud = document.getElementById('hud')!;
const status = document.getElementById('status')!;

const data = (await (await fetch('./files.json')).json()) as {
  name: string;
  /** `mapTarget` is added by `dumpTree`: a link's target as a path on the map, if it is on it. */
  files: Array<ScannedFile & { mapTarget?: string }>;
};

// --- stand-in for the extension host ---------------------------------------------------
const layoutState = emptyState(emptyCache());
const sheet = emptyStyleSheet();
let openPaths: string[] = [];
let activePath: string | null = null;
let lastLayoutMs = 0;
// As the scan reported it; `window.setGitStatus` replaces it to try other states.
let gitStatus: Record<string, GitStatus> = Object.fromEntries(
  data.files.flatMap((f) => (f.status ? [[f.path, f.status]] : [])),
);
// The host resolves a link's target to a map path; with one folder that is the path
// relative to it, which is what the dump's absolute target reduces to here.
const symlinks: Record<string, SymlinkInfo> = Object.fromEntries(
  data.files.flatMap((f) =>
    f.link === undefined ? [] : [[f.path, { to: f.link, target: f.mapTarget ?? null }]],
  ),
);

function layOut(): void {
  const started = performance.now();
  const tree = buildTree(data.files, data.name);
  const looks = resolveStyles(
    {
      count: tree.n,
      parent: (i) => tree.parent[i]!,
      isDir: (i) => tree.isDir[i] === 1,
      path: (i) => tree.paths[i]!,
    },
    sheet,
  );
  relayout(tree, layoutState, DEFAULT_LAYOUT_CONFIG, { shapes: looks.shape });
  view.setStyles(styleSheetToRecord(sheet));
  view.setTree(packTree(tree));
  view.setGitStatus(gitStatus);
  view.setSymlinks(symlinks);
  lastLayoutMs = performance.now() - started;
}

const applyOpenFiles = (): void => view.setOpenFiles(openPaths, activePath, []);

// --- view ------------------------------------------------------------------------------
const frames: number[] = [];
let lastFrameAt = 0;
let lastInfo = { instances: 0, visited: 0, cpuMs: 0 };
let menu: ContextMenu | undefined;

const view = new MapView(canvas, labelCanvas, {
  onOpenFile: (path) => {
    if (!openPaths.includes(path)) openPaths.push(path);
    activePath = path;
    applyOpenFiles();
    status.textContent = `open: ${path}`;
  },
  onCloseFile: (path) => {
    openPaths = openPaths.filter((p) => p !== path);
    if (activePath === path) activePath = openPaths[openPaths.length - 1] ?? null;
    applyOpenFiles();
    status.textContent = `closed: ${path}`;
  },
  onContextMenu: (target) => menu?.open(target, document.body),
  onStatus: (text) => {
    status.textContent = text;
  },
  onFrame: (info) => {
    lastInfo = info;
    const now = performance.now();
    if (lastFrameAt > 0) {
      frames.push(now - lastFrameAt);
      if (frames.length > 60) frames.shift();
    }
    lastFrameAt = now;
  },
});

menu = new ContextMenu(view, {
  setStyle: (path, style) => {
    if (style) sheet.styles.set(path, style);
    else sheet.styles.delete(path);
    layOut();
  },
  openFile: (path) => view.revealPath(path),
  openFileWith: (path) => (status.textContent = `open with: ${path}`),
  closeFile: (path) => {
    openPaths = openPaths.filter((p) => p !== path);
    applyOpenFiles();
  },
  revealInExplorer: (path) => (status.textContent = `reveal in explorer: ${path}`),
  copyPath: (path) => (status.textContent = `copied: ${path}`),
  repack: (path) => {
    layoutState.cache.dirs.delete(path);
    layOut();
  },
});

layOut();

const searchBox = new SearchBox(view, { openFile: (path) => view.revealPath(path) }, document.body);

// Standing in for the host, which remembers the choice and tells every map about it.
const toolbar: Toolbar = new Toolbar(
  {
    setFollowActiveEditor: (value) => {
      toolbar.setFollowActiveEditor(value);
      status.textContent = `follow active editor: ${value ? 'on' : 'off'}`;
    },
  },
  document.body,
);
window.addEventListener('keydown', (e) => {
  if (opensSearch(e)) {
    e.preventDefault();
    searchBox.open();
  } else if (e.key === 'Escape' && searchBox.isOpen) {
    searchBox.close();
  }
});

// Image files are loaded from the repository's images, which `npm run harness:data` copies here.
view.setResourceRoots([{ prefix: '', base: './workspace' }]);

// The Explorer's icons, when `npm run harness:icons` has been run.
void fetch('./icons.json').then(
  async (response) => {
    if (response.ok) view.setIconTheme((await response.json()) as IconThemeData);
  },
  () => {},
);

setInterval(() => {
  const mean = frames.length > 0 ? frames.reduce((a, b) => a + b, 0) / frames.length : 0;
  const worst = frames.length > 0 ? Math.max(...frames) : 0;
  hud.textContent = [
    `nodes      ${view.stats().nodes.toLocaleString()}`,
    `instances  ${lastInfo.instances.toLocaleString()}`,
    `visited    ${lastInfo.visited.toLocaleString()}`,
    `cull+write ${lastInfo.cpuMs.toFixed(2)} ms`,
    `layout     ${lastLayoutMs.toFixed(0)} ms`,
    `frame      ${mean.toFixed(1)} ms avg / ${worst.toFixed(1)} worst`,
    `zoom       ${view.camera.scale.toExponential(2)} px/unit`,
  ].join('\n');
  frames.length = 0;
}, 500);

// Exposed for scripted checks from the console.
Object.assign(window as unknown as Record<string, unknown>, {
  view,
  menu,
  sheet,
  layOut,
  setOpen: (paths: string[], active?: string) => {
    openPaths = [...paths];
    activePath = active ?? paths[0] ?? null;
    applyOpenFiles();
  },
  openPaths: () => openPaths,
  // The scanned files, to change and re-lay-out, as a save would.
  files: data.files,
  searchBox,
  setGitStatus: (status: Record<string, GitStatus>) => {
    gitStatus = status;
    view.setGitStatus(status);
  },
  // Real repositories rarely hold symbolic links, so the marker, the hovered target and
  // clicking through to a target on the map are tried by supplying them.
  setSymlinks: (links: Record<string, SymlinkInfo>) => view.setSymlinks(links),
  toolbar,
});
