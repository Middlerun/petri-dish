import * as vscode from 'vscode';
import { toWire, type HostToWebview, type PackedTree, type WebviewToHost } from '../shared/protocol.js';
import type { NodeStyle } from '../shared/styles.js';

export interface MapPanelHandlers {
  /** Called whenever the webview has (re)loaded and is ready to receive a tree. */
  onReady(panel: MapPanel): void;
  onOpenFile(relativePath: string, preview: boolean): void;
  onCloseFile(relativePath: string): void;
  onSetStyle(relativePath: string, style: NodeStyle | null): void;
  onRevealInExplorer(relativePath: string): void;
  onCopyPath(relativePath: string): void;
  onRepack(relativePath: string): void;
}

function nonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i++) out += chars.charAt(Math.floor(Math.random() * chars.length));
  return out;
}

export class MapPanel {
  static readonly viewType = 'codemaps.map';
  private static current: MapPanel | undefined;

  private disposables: vscode.Disposable[] = [];
  private ready = false;
  private pending: HostToWebview[] = [];

  static createOrShow(context: vscode.ExtensionContext, handlers: MapPanelHandlers): MapPanel {
    if (MapPanel.current) {
      MapPanel.current.panel.reveal();
      return MapPanel.current;
    }
    const panel = vscode.window.createWebviewPanel(
      MapPanel.viewType,
      'Code Map',
      vscode.ViewColumn.Active,
      MapPanel.options(context),
    );
    return new MapPanel(panel, context, handlers);
  }

  /** Rebuilds the panel after a window reload, from the one VSCode hands back. */
  static revive(
    panel: vscode.WebviewPanel,
    context: vscode.ExtensionContext,
    handlers: MapPanelHandlers,
  ): MapPanel {
    // Webview options are not persisted across a reload, so they have to be reapplied
    // or the restored panel cannot load its own script.
    panel.webview.options = MapPanel.options(context);
    MapPanel.current?.dispose();
    return new MapPanel(panel, context, handlers);
  }

  private static options(context: vscode.ExtensionContext): vscode.WebviewOptions & vscode.WebviewPanelOptions {
    return {
      enableScripts: true,
      // Without this the webview is torn down when its tab is hidden, which destroys the
      // WebGL context and the whole loaded tree along with it.
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
    };
  }

  static get active(): MapPanel | undefined {
    return MapPanel.current;
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly context: vscode.ExtensionContext,
    private readonly handlers: MapPanelHandlers,
  ) {
    MapPanel.current = this;
    this.panel.webview.html = this.render();

    this.panel.webview.onDidReceiveMessage(
      (msg: WebviewToHost) => this.handle(msg),
      undefined,
      this.disposables,
    );
    this.panel.onDidDispose(() => this.dispose(), undefined, this.disposables);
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

  post(msg: HostToWebview): void {
    if (!this.ready) {
      this.pending.push(msg);
      return;
    }
    void this.panel.webview.postMessage(msg);
  }

  postTree(revision: number, tree: PackedTree): void {
    this.post({ type: 'tree', revision, tree: toWire(tree) });
  }

  /**
   * Reloads the webview in place, then asks for a fresh tree once it comes back.
   *
   * Used by the development watcher below: the HTML carries a new nonce and a new asset
   * version each time it is rendered, so assigning it is enough to make the iframe
   * reload rather than sit on the bundle it already has.
   */
  reload(): void {
    this.ready = false;
    this.panel.webview.html = this.render();
  }

  private render(): string {
    const webview = this.panel.webview;
    // Changes on every render, which both satisfies the CSP and guarantees the iframe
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
<body data-vscode-context='{"preventDefaultContextMenuItems": true}'>
<canvas id="map"></canvas>
<canvas id="labels"></canvas>
<div id="status"></div>
<div id="hint"></div>
<script type="module" nonce="${n}" src="${asset('webview.js')}"></script>
</body>
</html>`;
  }

  dispose(): void {
    if (MapPanel.current === this) MapPanel.current = undefined;
    this.panel.dispose();
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}
