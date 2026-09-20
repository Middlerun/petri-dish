import { writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { scanGit } from '../src/worker/scanGit.js';

/**
 * Dumps a real repository's file list for the renderer harness, which lays it out in the
 * browser exactly as the extension host would. Running the layout there rather than
 * shipping a finished tree is what lets restyling and re-packing be tried in the harness:
 * both change the layout.
 *
 *   npm run harness:data -- /path/to/repo
 */
const root = process.argv[2] ?? process.cwd();
const out = path.join(process.cwd(), 'harness', 'files.json');

const scan = await scanGit(root);
await writeFile(out, JSON.stringify({ name: path.basename(root), files: scan.files }));
console.log(`${scan.files.length.toLocaleString()} files -> ${path.relative(process.cwd(), out)}`);
