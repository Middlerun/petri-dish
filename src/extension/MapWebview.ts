import * as vscode from 'vscode';
import { toWire, type HostToWebview, type PackedTree, type WebviewToHost } from '../shared/protocol.js';
import type { NodeStyle } from '../shared/styles.js';

export interface MapHandlers {
  /** Called whenever a map webview has (re)loaded and is ready to receive a tree. */
  onReady(host: MapWebview): void;
  onOpenFile(relativePath: string, preview: boolean): void;
  onCloseFile(relativePath: string): void;
  onSetStyle(relativePath: string, style: NodeStyle | null): void;
  onRevealInExplorer(relativePath: string): void;
  onCopyPath(relativePath: string): void;
  onRepack(relativePath: string): void;
}

/** Where a map is shown. The sidebar needs its own background colour to blend in. */
export type MapHostKind = 'editor' | 'sidebar';

function nonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i++) out += chars.charAt(Math.floor(Math.random() * chars.length));
  return out;
}

/** The webview options every map needs, wherever it is shown. */
export function mapWebviewOptions(context: vscode.ExtensionContext): vscode.WebviewOptions {
  return {
    enableScripts: true,
    localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
  };
}

/**
 * One map, in whatever it is shown in — an editor tab or the sidebar.
 *
 * Both are the same page talking the same protocol, so everything that is not about the
 * container lives here. Every live map is tracked, because more than one can be open at
 * once — the sidebar alongside an editor tab — and each needs the tree, styles and
 * open-file state kept current.
 */
export class MapWebview {
  private static live = new Set<MapWebview>();

  /** Every map currently open. */
  static all(): MapWebview[] {
    return [...MapWebview.live];
  }

  private disposables: vscode.Disposable[] = [];
  private ready = false;
  private pending: HostToWebview[] = [];
  private disposed = false;

  constructor(
    private readonly webview: vscode.Webview,
    private readonly context: vscode.ExtensionContext,
    private readonly handlers: MapHandlers,
    readonly kind: MapHostKind,
  ) {
    MapWebview.live.add(this);
    this.webview.html = this.render();
    this.webview.onDidReceiveMessage((msg: WebviewToHost) => this.handle(msg), undefined, this.disposables);
  }

  get isReady(): boolean {
    return this.ready;
  }

  private handle(msg: WebviewToHost): void {
    switch (msg.type) {
      case 'ready': {
        this.ready = true;
        const queued = this.pending;
        this.pending = [];
        for (const item of queued) this.post(item);
        this.handlers.onReady(this);
        break;
      }
      case 'openFile':
        this.handlers.onOpenFile(msg.path, msg.preview);
        break;
      case 'closeFile':
        this.handlers.onCloseFile(msg.path);
        break;
      case 'setStyle':
        this.handlers.onSetStyle(msg.path, msg.style);
        break;
      case 'revealInExplorer':
        this.handlers.onRevealInExplorer(msg.path);
        break;
      case 'copyPath':
        this.handlers.onCopyPath(msg.path);
        break;
      case 'repack':
        this.handlers.onRepack(msg.path);
        break;
      case 'error':
        void vscode.window.showErrorMessage(`Code Map: ${msg.message}`);
        break;
    }
  }

  /** Sends a message, or holds it until the page has loaded and said it is ready. */
  post(msg: HostToWebview): void {
    if (this.disposed) return;
    if (!this.ready) {
      this.pending.push(msg);
      return;
    }
    void this.webview.postMessage(msg);
  }

  postTree(revision: number, tree: PackedTree): void {
    this.post({ type: 'tree', revision, tree: toWire(tree) });
  }

  /**
   * Reloads the page in place, then asks for a fresh tree once it comes back.
   *
   * The HTML carries a new nonce and asset version each time it is rendered, so
   * assigning it is enough to make the frame reload rather than keep the bundle it has.
   */
  reload(): void {
    this.ready = false;
    this.webview.html = this.render();
  }

  private render(): string {
    const webview = this.webview;
    // Changes on every render, which both satisfies the CSP and guarantees the frame
    // does not serve a cached copy of a bundle that has just been rebuilt.
    const version = Date.now().toString(36);
    const asset = (name: string): string =>
      `${webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', name))}?v=${version}`;
    const n = nonce();

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${n}'; style-src ${webview.cspSource}; font-src ${webview.cspSource}; img-src ${webview.cspSource} data: blob:; connect-src ${webview.cspSource};">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${asset('main.css')}" rel="stylesheet">
<link href="${asset('menu.css')}" rel="stylesheet">
<title>Code Map</title>
</head>
<body data-host="${this.kind}" data-vscode-context='{"preventDefaultContextMenuItems": true}'>
<canvas id="map"></canvas>
<canvas id="labels"></canvas>
<div id="status"></div>
<div id="hint"></div>
<script type="module" nonce="${n}" src="${asset('webview.js')}"></script>
</body>
</html>`;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    MapWebview.live.delete(this);
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}
