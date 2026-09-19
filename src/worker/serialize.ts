import { FLAG_DIR, type PackedTree } from '../shared/protocol.js';
import type { FlatTree } from '../layout/types.js';

/**
 * Converts the working tree into the flat form the webview renders from.
 *
 * Nodes are renumbered in depth-first order with siblings sorted by descending radius.
 * Both properties are load-bearing:
 *
 *  - Depth-first order means a parent is always drawn before its children, so painter's
 *    order falls out of the traversal and no depth buffer or sort pass is needed.
 *  - Descending radius means the culler can stop scanning a directory's children at the
 *    first one below the size threshold, because every later sibling is smaller. That is
 *    what keeps a directory with hundreds of children free when it is zoomed out.
 */
export function packTree(tree: FlatTree): PackedTree {
  const n = tree.n;
  const order = new Int32Array(n);
  const newId = new Int32Array(n);

  const sortedChildren: number[][] = tree.children.map((kids) =>
    [...kids].sort((a, b) => tree.r[b]! - tree.r[a]!),
  );

  let cursor = 0;
  const stack: number[] = [0];
  while (stack.length > 0) {
    const node = stack.pop()!;
    newId[node] = cursor;
    order[cursor] = node;
    cursor++;
    const kids = sortedChildren[node]!;
    // Reversed, because the stack pops in reverse insertion order.
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }

  const packed: PackedTree = {
    names: order.length === 0 ? '' : Array.from(order, (o) => tree.names[o]!).join('\n'),
    parent: new Int32Array(n),
    firstChild: new Int32Array(n).fill(-1),
    nextSibling: new Int32Array(n).fill(-1),
    flags: new Uint8Array(n),
    x: new Float64Array(n),
    y: new Float64Array(n),
    r: new Float64Array(n),
    size: new Float64Array(n),
    depth: new Uint16Array(n),
  };

  for (let i = 0; i < n; i++) {
    const old = order[i]!;
    const oldParent = tree.parent[old]!;
    packed.parent[i] = oldParent < 0 ? -1 : newId[oldParent]!;
    packed.flags[i] = tree.isDir[old] ? FLAG_DIR : 0;
    packed.x[i] = tree.x[old]!;
    packed.y[i] = tree.y[old]!;
    packed.r[i] = tree.r[old]!;
    packed.size[i] = tree.size[old]!;
    packed.depth[i] = tree.depth[old]!;

    const kids = sortedChildren[old]!;
    if (kids.length > 0) packed.firstChild[i] = newId[kids[0]!]!;
    for (let k = 0; k + 1 < kids.length; k++) {
      packed.nextSibling[newId[kids[k]!]!] = newId[kids[k + 1]!]!;
    }
  }

  return packed;
}
