import * as vscode from 'vscode';
import type { IconThemeData } from '../shared/iconTheme.js';
import { toWire, type HostToWebview, type PackedTree, type WebviewToHost } from '../shared/protocol.js';
import type { Root } from './WorkspaceRoots.js';
import type { NodeStyle } from '../shared/styles.js';
import { iconThemeRoot, type LoadedIconTheme } from './IconTheme.js';

export interface MapHandlers {
  /** Called whenever a map webview has (re)loaded and is ready to receive a tree. */
  onReady(host: MapWebview): void;
  onOpenFile(relativePath: string, preview: boolean): void;
  onOpenFileWith(relativePath: string): void;
  onCloseFile(relativePath: string): void;
  onSetStyle(relativePath: string, style: NodeStyle | null): void;
  onRevealInExplorer(relativePath: string): void;
  onCopyPath(relativePath: string): void;
  onRepack(relativePath: string): void;
  onSetFollowActiveEditor(value: boolean): void;
}

/** Where a map is shown. The sidebar needs its own background colour to blend in. */
export type MapHostKind = 'editor' | 'sidebar';

function nonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i++) out += chars.charAt(Math.floor(Math.random() * chars.length));
  return out;
}

/**
 * The webview options every map needs, wherever it is shown. The active icon theme's
 * extension is included so its icons and fonts can be loaded; it is known without reading
 * anything, so it can be set before the page first loads. The workspace folders are
 * included so image files can be shown as thumbnails.
 */
export function mapWebviewOptions(
  context: vscode.ExtensionContext,
  iconRoot: vscode.Uri | undefined = iconThemeRoot(),
): vscode.WebviewOptions {
  return {
    enableScripts: true,
    localResourceRoots: [
      vscode.Uri.joinPath(context.extensionUri, 'media'),
      ...(iconRoot ? [iconRoot] : []),
      ...(vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri),
    ],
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
      case 'openFileWith':
        this.handlers.onOpenFileWith(msg.path);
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
      case 'setFollowActiveEditor':
        this.handlers.onSetFollowActiveEditor(msg.value);
        break;
      case 'error':
        void vscode.window.showErrorMessage(`Petri Dish: ${msg.message}`);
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

  /**
   * Sends the file icons, with their images and fonts made loadable by this page.
   *
   * A theme from an extension the page was not set up to load from widens the page's
   * allowed folders first. VSCode may reload the page to apply that; if it does, the page
   * reports ready again and is sent everything afresh, this included.
   */
  postIconTheme(loaded: LoadedIconTheme | null): void {
    if (this.disposed) return;
    if (!loaded) {
      this.post({ type: 'iconTheme', theme: null });
      return;
    }
    const roots = this.webview.options.localResourceRoots ?? [];
    if (!roots.some((r) => r.toString() === loaded.root.toString())) {
      this.webview.options = mapWebviewOptions(this.context, loaded.root);
    }
    const local = (uri: string): string => this.webview.asWebviewUri(vscode.Uri.parse(uri)).toString();
    const data = loaded.data;
    const theme: IconThemeData = {
      ...data,
      fonts: data.fonts.map((font) => ({ ...font, src: local(font.src) })),
      definitions: Object.fromEntries(
        Object.entries(data.definitions).map(([id, def]) => [
          id,
          def.iconPath ? { ...def, iconPath: local(def.iconPath) } : def,
        ]),
      ),
    };
    this.post({ type: 'iconTheme', theme });
  }

  /**
   * Tells the page where each workspace folder's files can be loaded from, allowing it to
   * load from them first if the folders have changed since the page was set up.
   */
  postResourceRoots(roots: readonly Root[]): void {
    if (this.disposed) return;
    const allowed = new Set((this.webview.options.localResourceRoots ?? []).map((r) => r.toString()));
    if (roots.some((root) => !allowed.has(root.folder.uri.toString()))) {
      this.webview.options = mapWebviewOptions(this.context);
    }
    this.post({
      type: 'resourceRoots',
      roots: roots.map((root) => ({
        prefix: root.prefix,
        base: this.webview.asWebviewUri(root.folder.uri).toString(),
      })),
    });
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
<title>Petri Dish</title>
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
