import * as vscode from 'vscode';
import { toWire, type HostToWebview, type PackedTree, type WebviewToHost } from '../shared/protocol.js';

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

  static createOrShow(
    context: vscode.ExtensionContext,
    onReady: (panel: MapPanel) => void,
    onOpenFile: (relativePath: string, preview: boolean) => void,
  ): MapPanel {
    if (MapPanel.current) {
      MapPanel.current.panel.reveal();
      return MapPanel.current;
    }

    const panel = vscode.window.createWebviewPanel(
      MapPanel.viewType,
      'Code Map',
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        // Without this the webview is torn down when its tab is hidden, which destroys
        // the WebGL context and the whole loaded tree along with it.
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
      },
    );

    const instance = new MapPanel(panel, context, onOpenFile);
    MapPanel.current = instance;
    instance.disposables.push(new vscode.Disposable(() => (MapPanel.current = undefined)));
    instance.onReadyCallback = onReady;
    return instance;
  }

  private onReadyCallback?: (panel: MapPanel) => void;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    context: vscode.ExtensionContext,
    private readonly onOpenFile: (relativePath: string, preview: boolean) => void,
  ) {
    this.panel.webview.html = this.render(context);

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
        for (const item of this.pending) this.post(item);
        this.pending = [];
        this.onReadyCallback?.(this);
        break;
      }
      case 'openFile':
        this.onOpenFile(msg.path, msg.preview);
        break;
      case 'error':
        vscode.window.showErrorMessage(`Code Map: ${msg.message}`);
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

  private render(context: vscode.ExtensionContext): string {
    const webview = this.panel.webview;
    const asset = (...parts: string[]): vscode.Uri =>
      webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', ...parts));
    const n = nonce();

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${n}'; style-src ${webview.cspSource}; font-src ${webview.cspSource}; img-src ${webview.cspSource} data: blob:; connect-src ${webview.cspSource};">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${asset('main.css')}" rel="stylesheet">
<title>Code Map</title>
</head>
<body>
<canvas id="map"></canvas>
<div id="status"></div>
<div id="hint"></div>
<script type="module" nonce="${n}" src="${asset('webview.js')}"></script>
</body>
</html>`;
  }

  dispose(): void {
    MapPanel.current = undefined;
    this.panel.dispose();
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}
