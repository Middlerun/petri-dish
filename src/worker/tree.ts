import type { FlatTree } from '../layout/types.js';
import type { GitStatus } from '../shared/protocol.js';

/**
 * One file as a scanner reports it. Defined here rather than beside the git scanner so
 * that building and laying out a tree needs nothing from Node, and the renderer harness
 * can do both in a browser.
 */
export interface ScannedFile {
  /** Workspace-relative, POSIX separators. */
  path: string;
  size: number;
  /** Uncommitted change, when the scan came from git and there is one. */
  status?: GitStatus;
  /**
   * For a symbolic link, the target exactly as the link records it — relative or absolute,
   * and possibly pointing at nothing. This is what `ls -l` shows, and what the map shows.
   */
  link?: string;
  /**
   * The absolute path the link resolves to. Turning that into a path on the map needs to
   * know every workspace folder, which a scanner of one folder does not, so the host does
   * it: see `MapSession.scanAll`.
   */
  linkResolved?: string;
}

interface MutableNode {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  children: Map<string, MutableNode>;
}

function makeNode(name: string, path: string, isDir: boolean): MutableNode {
  return { name, path, isDir, size: 0, children: new Map() };
}

/**
 * Builds the directory hierarchy from a flat file list and aggregates sizes upward.
 *
 * Intermediate directories are created implicitly, so the scanner only has to report
 * files — which is exactly what `git ls-tree` gives us.
 */
export function buildTree(files: readonly ScannedFile[], rootName: string): FlatTree {
  const root = makeNode(rootName, '', true);

  for (const file of files) {
    const parts = file.path.split('/');
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i]!;
      let next = node.children.get(part);
      if (!next) {
        next = makeNode(part, node.path ? `${node.path}/${part}` : part, true);
        node.children.set(part, next);
      }
      node = next;
    }
    const leafName = parts[parts.length - 1]!;
    const leaf = makeNode(leafName, file.path, false);
    leaf.size = file.size;
    node.children.set(leafName, leaf);
  }

  // Flatten breadth-first so that a parent always precedes its children. That ordering
  // lets the size aggregation run as a single backward pass.
  const nodes: MutableNode[] = [];
  const parents: number[] = [];
  const depths: number[] = [];
  const queue: Array<{ node: MutableNode; parent: number; depth: number }> = [
    { node: root, parent: -1, depth: 0 },
  ];
  while (queue.length > 0) {
    const { node, parent, depth } = queue.shift()!;
    const id = nodes.length;
    nodes.push(node);
    parents.push(parent);
    depths.push(depth);
    for (const child of node.children.values()) {
      queue.push({ node: child, parent: id, depth: depth + 1 });
    }
  }

  const n = nodes.length;
  const tree: FlatTree = {
    n,
    names: nodes.map((node) => node.name),
    paths: nodes.map((node) => node.path),
    parent: Int32Array.from(parents),
    children: Array.from({ length: n }, () => [] as number[]),
    isDir: Uint8Array.from(nodes, (node) => (node.isDir ? 1 : 0)),
    size: Float64Array.from(nodes, (node) => node.size),
    depth: Uint16Array.from(depths),
    x: new Float64Array(n),
    y: new Float64Array(n),
    r: new Float64Array(n),
  };

  for (let i = 1; i < n; i++) tree.children[tree.parent[i]!]!.push(i);

  // Backward pass: children always have a higher id than their parent.
  for (let i = n - 1; i > 0; i--) {
    const p = tree.parent[i]!;
    tree.size[p] = tree.size[p]! + tree.size[i]!;
  }

  return tree;
}
