import * as vscode from 'vscode';
import { DEFAULT_LAYOUT_CONFIG, type LayoutConfig } from '../layout/types.js';
import { isGitRepoWithCommits } from '../worker/scanGit.js';
import { MapPanel } from './MapPanel.js';
import { MapSidebar } from './MapSidebar.js';
import { MapWebview, type MapHandlers } from './MapWebview.js';
import { MapSession } from './MapSession.js';
import { closeTabsFor, onOpenEditorsChanged, readOpenEditors } from './OpenEditors.js';

function readConfig(): LayoutConfig {
  const c = vscode.workspace.getConfiguration('codemaps');
  return {
    ...DEFAULT_LAYOUT_CONFIG,
    minFileBytes: c.get('minFileBytes', DEFAULT_LAYOUT_CONFIG.minFileBytes),
    sizeExponent: c.get('sizeExponent', DEFAULT_LAYOUT_CONFIG.sizeExponent),
    padFrac: c.get('padding', DEFAULT_LAYOUT_CONFIG.padFrac),
  };
}

export function activate(context: vscode.ExtensionContext): void {
  let session: MapSession | undefined;

  const folder = (): vscode.WorkspaceFolder | undefined => vscode.workspace.workspaceFolders?.[0];

  async function ensureSession(target: MapWebview): Promise<MapSession | undefined> {
    const root = folder();
    if (!root) {
      target.post({ type: 'error', message: 'Open a folder to see its map.' });
      return undefined;
    }
    if (!(await isGitRepoWithCommits(root.uri.fsPath))) {
      target.post({
        type: 'error',
        message:
          'This workspace is not a git repository with commits. Filesystem scanning is not implemented yet.',
      });
      return undefined;
    }
    session ??= new MapSession(context, root, readConfig, () => MapWebview.all());
    return session;
  }

  function relativePathOf(uri: vscode.Uri | undefined): string | undefined {
    const root = folder();
    if (!root || !uri || uri.scheme !== 'file') return undefined;
    const prefix = root.uri.fsPath.endsWith('/') ? root.uri.fsPath : `${root.uri.fsPath}/`;
    if (!uri.fsPath.startsWith(prefix)) return undefined;
    return uri.fsPath.slice(prefix.length).split('\\').join('/');
  }

  /**
   * Flies every open map to a file.
   *
   * When `show` is set the sidebar is brought into view first, opening it if no map is
   * showing — the reveal commands are an explicit request to see the map. Following the
   * active editor passes false: taking over the sidebar every time the user switches tabs
   * would be hostile, so it only moves maps that are already open.
   */
  async function reveal(uri: vscode.Uri | undefined, show: boolean): Promise<void> {
    const path = relativePathOf(uri);
    if (path === undefined) return;
    if (show) await vscode.commands.executeCommand(`${MapSidebar.viewType}.focus`);
    for (const map of MapWebview.all()) map.post({ type: 'reveal', path, animate: true });
  }

  function sendOpenEditors(target: MapWebview): void {
    const root = folder();
    if (!root) return;
    const { open, active, dirty } = readOpenEditors(root.uri);
    target.post({ type: 'openFiles', open, active, dirty });
  }

  const handlers: MapHandlers = {
    onReady: (map) => {
      void ensureSession(map).then((s) => {
        s?.attach(map);
        sendOpenEditors(map);
      });
    },
    onOpenFile: (relativePath, preview) => {
      const root = folder();
      if (!root) return;
      void vscode.window.showTextDocument(vscode.Uri.joinPath(root.uri, relativePath), { preview });
    },
    onCloseFile: (relativePath) => {
      const root = folder();
      if (!root) return;
      void closeTabsFor(vscode.Uri.joinPath(root.uri, relativePath));
    },
    onSetStyle: (relativePath, style) => session?.setStyle(relativePath, style),
    onRevealInExplorer: (relativePath) => {
      const root = folder();
      if (!root) return;
      void vscode.commands.executeCommand('revealInExplorer', vscode.Uri.joinPath(root.uri, relativePath));
    },
    onCopyPath: (relativePath) => {
      void vscode.env.clipboard.writeText(relativePath);
      vscode.window.setStatusBarMessage(`Copied ${relativePath}`, 2500);
    },
    onRepack: (relativePath) => session?.repack(relativePath),
  };

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(MapSidebar.viewType, new MapSidebar(context, handlers), {
      // As for the editor tab: without this, switching the sidebar to another view
      // destroys the WebGL context and the loaded tree, and switching back rebuilds both.
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('codemaps.open', () => {
      MapPanel.createOrShow(context, handlers);
    }),
    vscode.commands.registerCommand('codemaps.rescan', () => {
      session?.refresh();
    }),
    vscode.commands.registerCommand('codemaps.revealActiveFile', () =>
      reveal(vscode.window.activeTextEditor?.document.uri, true),
    ),
    // Invoked from the explorer and editor-tab context menus, which pass the resource.
    vscode.commands.registerCommand('codemaps.revealInMap', (resource?: vscode.Uri) =>
      reveal(resource ?? vscode.window.activeTextEditor?.document.uri, true),
    ),
    vscode.commands.registerCommand('codemaps.resetLayout', async () => {
      await session?.reset();
      void vscode.window.showInformationMessage('Code Map: layout reset.');
    }),

    onOpenEditorsChanged(() => {
      const maps = MapWebview.all();
      if (maps.length === 0) return;
      for (const map of maps) sendOpenEditors(map);
      // Off by default: a map that jumps every time you switch tabs is disorienting.
      if (vscode.workspace.getConfiguration('codemaps').get('followActiveEditor', false)) {
        void reveal(vscode.window.activeTextEditor?.document.uri, false);
      }
    }),

    // Restores the panel after a window reload instead of leaving an empty tab behind.
    vscode.window.registerWebviewPanelSerializer(MapPanel.viewType, {
      deserializeWebviewPanel(panel) {
        MapPanel.revive(panel, context, handlers);
        return Promise.resolve();
      },
    }),

    { dispose: () => session?.dispose() },
  );

  if (context.extensionMode === vscode.ExtensionMode.Development) {
    context.subscriptions.push(...watchBundleForDevelopment(context));
  }
}

/**
 * Reloads the webview whenever its bundle is rebuilt.
 *
 * `npm run watch` keeps the bundles current, but nothing tells a running webview that its
 * script changed, so iterating on the renderer otherwise means running "Developer: Reload
 * Webviews" by hand after every edit. Development builds only — this never runs for an
 * installed extension.
 */
function watchBundleForDevelopment(context: vscode.ExtensionContext): vscode.Disposable[] {
  const media = vscode.Uri.joinPath(context.extensionUri, 'media');
  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(media, '*.{js,css}'),
  );

  // esbuild writes the script and its source map separately, so a single rebuild arrives
  // as a burst of events.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reload = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      for (const map of MapWebview.all()) map.reload();
    }, 150);
  };

  watcher.onDidChange(reload);
  watcher.onDidCreate(reload);

  return [watcher, { dispose: () => timer && clearTimeout(timer) }];
}

export function deactivate(): void {
  /* nothing to clean up: the panel disposes itself */
}
