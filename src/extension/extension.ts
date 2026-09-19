import * as vscode from 'vscode';
import { emptyCache } from '../layout/cache.js';
import { emptyState, relayout, type LayoutState } from '../layout/layoutTree.js';
import { DEFAULT_LAYOUT_CONFIG, type LayoutConfig } from '../layout/types.js';
import { isGitRepoWithCommits, scanGit } from '../worker/scanGit.js';
import { packTree } from '../worker/serialize.js';
import { buildTree } from '../worker/tree.js';
import { LayoutStore } from './LayoutStore.js';
import { onOpenEditorsChanged, readOpenEditors } from './OpenEditors.js';
import { MapPanel, type MapPanelHandlers } from './MapPanel.js';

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
  let store: LayoutStore | undefined;
  let state: LayoutState | undefined;
  let revision = 0;

  const folder = (): vscode.WorkspaceFolder | undefined => vscode.workspace.workspaceFolders?.[0];

  async function refresh(target: MapPanel): Promise<void> {
    const root = folder();
    if (!root) {
      target.post({ type: 'error', message: 'Open a folder to see its map.' });
      return;
    }
    const rootPath = root.uri.fsPath;

    if (!(await isGitRepoWithCommits(rootPath))) {
      target.post({
        type: 'error',
        message:
          'This workspace is not a git repository with commits. Filesystem scanning is not implemented yet.',
      });
      return;
    }

    store ??= new LayoutStore(context, root.uri);
    // The layout state is kept across refreshes on purpose: it is what lets a rescan
    // repair the existing map rather than build a new one.
    state ??= emptyState(await store.load());

    const config = readConfig();
    const scan = await scanGit(rootPath);
    const tree = buildTree(scan.files, root.name);
    const report = relayout(tree, state, config);

    revision++;
    target.postTree(revision, packTree(tree));
    target.post({ type: 'scanProgress', files: scan.files.length, done: true });

    if (report.solved > 0 || report.coldStarted > 0) store.schedule(state.cache);
  }

  function sendOpenEditors(target: MapPanel): void {
    const root = folder();
    if (!root) return;
    const { open, active, dirty } = readOpenEditors(root.uri);
    target.post({ type: 'openFiles', open, active, dirty });
  }

  const handlers: MapPanelHandlers = {
    onReady: (panel) => {
      void refresh(panel).then(() => sendOpenEditors(panel));
    },
    onOpenFile: (relativePath, preview) => {
      const root = folder();
      if (!root) return;
      void vscode.window.showTextDocument(vscode.Uri.joinPath(root.uri, relativePath), { preview });
    },
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('codemaps.open', () => {
      MapPanel.createOrShow(context, handlers);
    }),
    onOpenEditorsChanged(() => {
      const panel = MapPanel.active;
      if (panel) sendOpenEditors(panel);
    }),
    vscode.commands.registerCommand('codemaps.rescan', () => {
      const panel = MapPanel.active;
      if (panel) void refresh(panel);
    }),
    vscode.commands.registerCommand('codemaps.resetLayout', async () => {
      await store?.clear();
      state = emptyState(emptyCache());
      const panel = MapPanel.active;
      if (panel) await refresh(panel);
      void vscode.window.showInformationMessage('Code Map: layout reset.');
    }),

    // Restores the panel after a window reload instead of leaving an empty tab behind.
    vscode.window.registerWebviewPanelSerializer(MapPanel.viewType, {
      deserializeWebviewPanel(panel) {
        MapPanel.revive(panel, context, handlers);
        return Promise.resolve();
      },
    }),

    { dispose: () => store?.dispose() },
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

  return [
    watcher,
    { dispose: () => timer && clearTimeout(timer) },
  ];
}

export function deactivate(): void {
  /* nothing to clean up: the panel disposes itself */
}
