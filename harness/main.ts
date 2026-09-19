import { fromWire, type WireTree } from '../src/shared/protocol.js';
import { MapView } from '../src/webview/MapView.js';

/**
 * Standalone renderer harness.
 *
 * Runs the real renderer against a real repository dump in a plain browser, so
 * renderer changes can be checked without going through an Extension Development Host
 * reload for every edit. Run `npm run harness:data -- <repo>` first.
 */

const canvas = document.getElementById('map') as HTMLCanvasElement;
const labelCanvas = document.getElementById('labels') as HTMLCanvasElement;
const hud = document.getElementById('hud')!;
const status = document.getElementById('status')!;

async function loadTree(url: string): Promise<WireTree> {
  const raw = await (await fetch(url)).arrayBuffer();
  const headerLength = new DataView(raw).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(raw, 4, headerLength))) as {
    names: string;
    lengths: Array<[string, number]>;
  };
  let offset = 4 + headerLength;
  const out: Record<string, unknown> = { names: header.names };
  for (const [key, length] of header.lengths) {
    out[key] = raw.slice(offset, offset + length);
    offset += length;
  }
  return out as unknown as WireTree;
}

const frames: number[] = [];
let lastFrameAt = 0;
let lastInfo = { instances: 0, visited: 0, cpuMs: 0 };

// The harness stands in for the extension host's tab model, so that opening and closing
// behave the same way here as they do in the editor.
let openPaths: string[] = [];
let activePath: string | null = null;
const applyOpenFiles = (): void => view.setOpenFiles(openPaths, activePath, []);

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

const tree = fromWire(await loadTree('./tree.bin'));
view.setTree(tree);

setInterval(() => {
  const mean = frames.length > 0 ? frames.reduce((a, b) => a + b, 0) / frames.length : 0;
  const worst = frames.length > 0 ? Math.max(...frames) : 0;
  hud.textContent = [
    `nodes      ${tree.parent.length.toLocaleString()}`,
    `instances  ${lastInfo.instances.toLocaleString()}`,
    `visited    ${lastInfo.visited.toLocaleString()}`,
    `cull+write ${lastInfo.cpuMs.toFixed(2)} ms`,
    `frame      ${mean.toFixed(1)} ms avg / ${worst.toFixed(1)} worst`,
    `zoom       ${view.camera.scale.toExponential(2)} px/unit`,
  ].join('\n');
  frames.length = 0;
}, 500);

// Expose for scripted benchmarking and for driving the open-file set from the console.
Object.assign(window as unknown as Record<string, unknown>, {
  view,
  setOpen: (paths: string[], active?: string) => {
    openPaths = [...paths];
    activePath = active ?? paths[0] ?? null;
    applyOpenFiles();
  },
  openPaths: () => openPaths,
});
