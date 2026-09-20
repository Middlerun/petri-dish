import * as vscode from 'vscode';
import { DEFAULT_LAYOUT_CONFIG, type LayoutConfig } from '../layout/types.js';
import { isGitRepoWithCommits } from '../worker/scanGit.js';
import { MapPanel, type MapPanelHandlers } from './MapPanel.js';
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

  async function ensureSession(target: MapPanel): Promise<MapSession | undefined> {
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
    session ??= new MapSession(context, root, readConfig, () => MapPanel.active);
    return session;
  }

  function reveal(uri: vscode.Uri | undefined): void {
    const root = folder();
    const target = MapPanel.active;
    if (!root || !target || !uri || uri.scheme !== 'file') return;
    const prefix = root.uri.fsPath.endsWith('/') ? root.uri.fsPath : `${root.uri.fsPath}/`;
    if (!uri.fsPath.startsWith(prefix)) return;
    const relative = uri.fsPath.slice(prefix.length).split('\\').join('/');
    target.post({ type: 'reveal', path: relative, animate: true });
  }

  function sendOpenEditors(target: MapPanel): void {
    const root = folder();
    if (!root) return;
    const { open, active, dirty } = readOpenEditors(root.uri);
    target.post({ type: 'openFiles', open, active, dirty });
  }

  const handlers: MapPanelHandlers = {
    onReady: (panel) => {
      void ensureSession(panel).then((s) => {
        s?.refresh();
        sendOpenEditors(panel);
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
    vscode.commands.registerCommand('codemaps.open', () => {
      MapPanel.createOrShow(context, handlers);
    }),
    vscode.commands.registerCommand('codemaps.rescan', () => {
      session?.refresh();
    }),
    vscode.commands.registerCommand('codemaps.revealActiveFile', () => {
      reveal(vscode.window.activeTextEditor?.document.uri);
    }),
    // Invoked from the explorer and editor-tab context menus, which pass the resource.
    vscode.commands.registerCommand('codemaps.revealInMap', (resource?: vscode.Uri) => {
      const uri = resource ?? vscode.window.activeTextEditor?.document.uri;
      if (!MapPanel.active) MapPanel.createOrShow(context, handlers);
      reveal(uri);
    }),
    vscode.commands.registerCommand('codemaps.resetLayout', async () => {
      await session?.reset();
      void vscode.window.showInformationMessage('Code Map: layout reset.');
    }),

    onOpenEditorsChanged(() => {
      const panel = MapPanel.active;
      if (!panel) return;
      sendOpenEditors(panel);
      // Off by default: a map that jumps every time you switch tabs is disorienting.
      if (vscode.workspace.getConfiguration('codemaps').get('followActiveEditor', false)) {
        reveal(vscode.window.activeTextEditor?.document.uri);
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
    timer = setTimeout(() => MapPanel.active?.reload(), 150);
  };

  watcher.onDidChange(reload);
  watcher.onDidCreate(reload);

  return [watcher, { dispose: () => timer && clearTimeout(timer) }];
}

export function deactivate(): void {
  /* nothing to clean up: the panel disposes itself */
}
