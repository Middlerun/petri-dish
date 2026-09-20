import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { isImage, MAX_THUMBNAIL_BYTES } from '../src/webview/Thumbnails.js';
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
// The repository's images, copied beside the harness so image files can be shown as their
// images, as they are in the extension. Copied rather than linked: a link would put the
// whole repository under harness/, where the typecheck, the tests and the editor would all
// pick it up.
const workspace = path.join(process.cwd(), 'harness', 'workspace');
await rm(workspace, { recursive: true, force: true });
const images = scan.files.filter((f) => isImage(path.basename(f.path)) && f.size <= MAX_THUMBNAIL_BYTES);
for (const f of images) {
  const target = path.join(workspace, f.path);
  await mkdir(path.dirname(target), { recursive: true });
  await copyFile(path.join(root, f.path), target);
}
console.log(`${images.length.toLocaleString()} images -> harness/workspace`);
console.log(`${scan.files.length.toLocaleString()} files -> ${path.relative(process.cwd(), out)}`);
