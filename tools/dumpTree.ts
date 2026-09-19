import { writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { emptyCache } from '../src/layout/cache.js';
import { emptyState, relayout } from '../src/layout/layoutTree.js';
import { DEFAULT_LAYOUT_CONFIG } from '../src/layout/types.js';
import { toWire } from '../src/shared/protocol.js';
import { scanGit } from '../src/worker/scanGit.js';
import { packTree } from '../src/worker/serialize.js';
import { buildTree } from '../src/worker/tree.js';

/**
 * Dumps a real repository's packed tree for the renderer harness, so renderer work can
 * be iterated in a plain browser instead of through the extension-host reload cycle.
 *
 *   npm run harness:data -- /path/to/repo
 */
const root = process.argv[2] ?? process.cwd();
const out = path.join(process.cwd(), 'harness', 'tree.bin');

const scan = await scanGit(root);
const tree = buildTree(scan.files, path.basename(root));
relayout(tree, emptyState(emptyCache()), DEFAULT_LAYOUT_CONFIG);
const wire = toWire(packTree(tree));

const buffers: Array<[string, ArrayBuffer]> = [
  ['parent', wire.parent],
  ['firstChild', wire.firstChild],
  ['nextSibling', wire.nextSibling],
  ['flags', wire.flags],
  ['x', wire.x],
  ['y', wire.y],
  ['r', wire.r],
  ['size', wire.size],
  ['depth', wire.depth],
];

const header = JSON.stringify({
  names: wire.names,
  lengths: buffers.map(([k, b]) => [k, b.byteLength]),
});
const headerBytes = Buffer.from(header, 'utf8');
const lengthPrefix = Buffer.alloc(4);
lengthPrefix.writeUInt32LE(headerBytes.byteLength, 0);

await writeFile(
  out,
  Buffer.concat([lengthPrefix, headerBytes, ...buffers.map(([, b]) => Buffer.from(b))]),
);

const bytes = (await import('node:fs')).statSync(out).size;
console.log(
  `${scan.files.length.toLocaleString()} files -> ${tree.n.toLocaleString()} nodes, ` +
    `${(bytes / 1024 / 1024).toFixed(2)} MB -> ${path.relative(process.cwd(), out)}`,
);
