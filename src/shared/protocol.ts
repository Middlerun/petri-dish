/**
 * Types shared between the extension host, the worker, and the webview.
 *
 * The tree is a struct-of-arrays rather than a node graph: it traverses fast in the
 * render hot path, transfers across the webview boundary without serialization cost,
 * and avoids allocating tens of thousands of objects on the extension host.
 */

import type { IconThemeData } from './iconTheme.js';
import type { NodeStyle, StyleRecord } from './styles.js';

/**
 * A file's uncommitted change, relative to the last commit. Untracked and newly staged
 * files are both "added"; a deleted file stays on the map, with its last committed size,
 * until the deletion is committed; a renamed file shows only at its new path.
 */
export type GitStatus = 'A' | 'M' | 'D' | 'R';

export const GIT_STATUSES: readonly GitStatus[] = ['A', 'M', 'D', 'R'];

/** Where a workspace folder's files can be loaded from, by the prefix its paths take on the map. */
export interface ResourceRoot {
  prefix: string;
  /** A URL the page can load the folder's files beneath. */
  base: string;
}

export const FLAG_DIR = 1 << 0;

/**
 * A symbolic link, as the map shows it.
 *
 * Links travel by path in a message of their own, as git statuses do, rather than in the
 * packed tree: there are only ever a handful in a repository, and node ids are renumbered
 * on every rebuild while paths are not.
 */
export interface SymlinkInfo {
  /** The target exactly as the link records it, which is what the map shows. */
  to: string;
  /** Where it resolves to on the map, or null when that is outside it. */
  target: string | null;
}

/** Node geometry and topology, indexed by node id. Node 0 is always the root. */
export interface PackedTree {
  /** Node names joined by '\n', index-aligned with the arrays below. */
  names: string;
  parent: Int32Array;
  firstChild: Int32Array;
  /** Siblings are ordered by DESCENDING radius, which lets the culler stop early. */
  nextSibling: Int32Array;
  flags: Uint8Array;
  /** World coordinates. Float64 because deep zoom exhausts float32. */
  x: Float64Array;
  y: Float64Array;
  r: Float64Array;
  /** Content bytes. For a directory, the total of everything beneath it. */
  size: Float64Array;
  depth: Uint16Array;
}

export interface MapConfig {
  minFileBytes: number;
  sizeExponent: number;
  padding: number;
}

/**
 * Wire form of the tree.
 *
 * VSCode's webview `postMessage` only fast-paths values that are literally
 * `ArrayBuffer`s — a typed array falls back to the generic structured clone, which for
 * a tree this size means walking every element one at a time. So the buffers travel
 * bare and the views are rebuilt on the other side.
 */
export interface WireTree {
  names: string;
  parent: ArrayBuffer;
  firstChild: ArrayBuffer;
  nextSibling: ArrayBuffer;
  flags: ArrayBuffer;
  x: ArrayBuffer;
  y: ArrayBuffer;
  r: ArrayBuffer;
  size: ArrayBuffer;
  depth: ArrayBuffer;
}

export function toWire(t: PackedTree): WireTree {
  return {
    names: t.names,
    parent: t.parent.buffer as ArrayBuffer,
    firstChild: t.firstChild.buffer as ArrayBuffer,
    nextSibling: t.nextSibling.buffer as ArrayBuffer,
    flags: t.flags.buffer as ArrayBuffer,
    x: t.x.buffer as ArrayBuffer,
    y: t.y.buffer as ArrayBuffer,
    r: t.r.buffer as ArrayBuffer,
    size: t.size.buffer as ArrayBuffer,
    depth: t.depth.buffer as ArrayBuffer,
  };
}

export function fromWire(w: WireTree): PackedTree {
  return {
    names: w.names,
    parent: new Int32Array(w.parent),
    firstChild: new Int32Array(w.firstChild),
    nextSibling: new Int32Array(w.nextSibling),
    flags: new Uint8Array(w.flags),
    x: new Float64Array(w.x),
    y: new Float64Array(w.y),
    r: new Float64Array(w.r),
    size: new Float64Array(w.size),
    depth: new Uint16Array(w.depth),
  };
}

export type HostToWebview =
  | { type: 'config'; config: MapConfig }
  | { type: 'tree'; revision: number; tree: WireTree }
  | { type: 'scanProgress'; files: number; done: boolean }
  | { type: 'openFiles'; open: string[]; active: string | null; dirty: string[] }
  | { type: 'reveal'; path: string; animate: boolean }
  | { type: 'styles'; styles: StyleRecord }
  /** Every file with an uncommitted change, by map path. Files not listed are unchanged. */
  | { type: 'gitStatus'; status: Record<string, GitStatus> }
  /** Every symbolic link on the map, by map path. */
  | { type: 'symlinks'; links: Record<string, SymlinkInfo> }
  /** The state of the map's own controls, which the page draws rather than VSCode. */
  | { type: 'settings'; followActiveEditor: boolean }
  /** The Explorer's file icons, or null to draw pages without them. */
  | { type: 'iconTheme'; theme: IconThemeData | null }
  /** Open the find-on-map box, from the command or its keybinding. */
  | { type: 'find' }
  /** Where each workspace folder's files can be loaded from, for image thumbnails. */
  | { type: 'resourceRoots'; roots: ResourceRoot[] }
  | { type: 'error'; message: string };

export type WebviewToHost =
  | { type: 'ready' }
  | { type: 'openFile'; path: string; preview: boolean }
  /** Choose which editor to open a file in, as the Explorer's "Open With…" does. */
  | { type: 'openFileWith'; path: string }
  | { type: 'closeFile'; path: string }
  | { type: 'setStyle'; path: string; style: NodeStyle | null }
  | { type: 'revealInExplorer'; path: string }
  | { type: 'copyPath'; path: string }
  | { type: 'repack'; path: string }
  /** From the toggle in the map's own toolbar; the host remembers it. */
  | { type: 'setFollowActiveEditor'; value: boolean }
  | { type: 'error'; message: string; stack?: string };

/** Splits the packed name blob once, for code that needs real strings. */
export function unpackNames(tree: PackedTree): string[] {
  return tree.names.split('\n');
}

/** Rebuilds a node's workspace-relative path by walking to the root. */
export function pathOf(tree: PackedTree, names: string[], node: number): string {
  const parts: string[] = [];
  for (let i = node; i > 0; i = tree.parent[i]!) parts.push(names[i]!);
  return parts.reverse().join('/');
}
