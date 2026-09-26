import * as vscode from 'vscode';
import { DEFAULT_LAYOUT_CONFIG, type LayoutConfig } from '../layout/types.js';
import { loadIconTheme, onIconThemeChanged } from './IconTheme.js';
import { MapPanel } from './MapPanel.js';
import { MapSidebar } from './MapSidebar.js';
import { MapWebview, type MapHandlers } from './MapWebview.js';
import { MapSession } from './MapSession.js';
import { closeTabsFor, onOpenEditorsChanged, readOpenEditors } from './OpenEditors.js';
import { WorkspaceRoots } from './WorkspaceRoots.js';

function readConfig(): LayoutConfig {
  const c = vscode.workspace.getConfiguration('petriDish');
  return {
    ...DEFAULT_LAYOUT_CONFIG,
    minFileBytes: c.get('minFileBytes', DEFAULT_LAYOUT_CONFIG.minFileBytes),
    sizeExponent: c.get('sizeExponent', DEFAULT_LAYOUT_CONFIG.sizeExponent),
    padFrac: c.get('padding', DEFAULT_LAYOUT_CONFIG.padFrac),
  };
}

/**
 * Where "follow the active editor" is remembered.
 *
 * It is a control in the map's own toolbar rather than a setting, because it is something
 * you turn on for a few minutes while finding your way around and off again — not
 * something you configure once. Global, so it means the same thing in every window.
 */
const FOLLOW_KEY = 'petriDish.followActiveEditor';

export function activate(context: vscode.ExtensionContext): void {
  let session: MapSession | undefined;
  let roots = WorkspaceRoots.current();
  // Read once and shared by every map; re-read when the theme or the installed
  // extensions change.
  let iconTheme = loadIconTheme();

  /** The remembered choice, falling back to the setting this replaced. */
  function followActiveEditor(): boolean {
    const stored = context.globalState.get<unknown>(FOLLOW_KEY);
    if (typeof stored === 'boolean') return stored;
    return vscode.workspace.getConfiguration('petriDish').get('followActiveEditor', false);
  }

  function ensureSession(target: MapWebview): MapSession | undefined {
    if (!roots) {
      target.post({ type: 'error', message: 'Open a folder to see its map.' });
      return undefined;
    }
    session ??= new MapSession(context, roots, readConfig, () => MapWebview.all());
    return session;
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
    const path = uri && roots?.toMapPath(uri);
    if (path === undefined) return;
    if (show) await vscode.commands.executeCommand(`${MapSidebar.viewType}.focus`);
    for (const map of MapWebview.all()) map.post({ type: 'reveal', path, animate: true });
  }

  function sendOpenEditors(target: MapWebview): void {
    const current = roots;
    if (!current) return;
    const { open, active, dirty } = readOpenEditors((uri) => current.toMapPath(uri));
    target.post({ type: 'openFiles', open, active, dirty });
  }

  const handlers: MapHandlers = {
    onReady: (map) => {
      ensureSession(map)?.attach(map);
      sendOpenEditors(map);
      map.post({ type: 'settings', followActiveEditor: followActiveEditor() });
      map.postResourceRoots(roots?.roots ?? []);
      void iconTheme.then((theme) => map.postIconTheme(theme));
    },
    onOpenFile: (mapPath, preview) => {
      const uri = roots?.toUri(mapPath);
      // `vscode.open`, as the Explorer uses, rather than `showTextDocument`: it opens each
      // file in its default editor, so an image opens in the image preview, and any custom
      // editor an extension registers is used, instead of only files that are text.
      if (uri) void vscode.commands.executeCommand('vscode.open', uri, { preview });
    },
    onOpenFileWith: (mapPath) => {
      const uri = roots?.toUri(mapPath);
      // The Explorer's own command: it lists every editor that can open the file — text,
      // image preview, or any an extension provides — and opens it in the one chosen.
      if (uri) void vscode.commands.executeCommand('explorer.openWith', uri);
    },
    onCloseFile: (mapPath) => {
      const uri = roots?.toUri(mapPath);
      if (uri) void closeTabsFor(uri);
    },
    onSetStyle: (mapPath, style) => session?.setStyle(mapPath, style),
    onRevealInExplorer: (mapPath) => {
      const uri = roots?.toUri(mapPath);
      if (uri) void vscode.commands.executeCommand('revealInExplorer', uri);
    },
    onCopyPath: (mapPath) => {
      void vscode.env.clipboard.writeText(mapPath);
      vscode.window.setStatusBarMessage(`Copied ${mapPath}`, 2500);
    },
    onRepack: (mapPath) => session?.repack(mapPath),
    onSetFollowActiveEditor: (value) => {
      void context.globalState.update(FOLLOW_KEY, value);
      // Every map shows the same toggle, so every map is told, not just the one clicked.
      for (const map of MapWebview.all()) map.post({ type: 'settings', followActiveEditor: value });
      // Turning it on is a request to see where you are now, not only where you go next.
      if (value) void reveal(vscode.window.activeTextEditor?.document.uri, false);
    },
  };

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(MapSidebar.viewType, new MapSidebar(context, handlers), {
      // As for the editor tab: without this, switching the sidebar to another view
      // destroys the WebGL context and the loaded tree, and switching back rebuilds both.
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('petriDish.open', () => {
      MapPanel.createOrShow(context, handlers);
    }),
    // From the command palette and the sidebar's title bar; `/` in the map opens it too.
    vscode.commands.registerCommand('petriDish.find', () => {
      for (const map of MapWebview.all()) map.post({ type: 'find' });
    }),
    vscode.commands.registerCommand('petriDish.rescan', () => {
      session?.refresh();
    }),
    vscode.commands.registerCommand('petriDish.revealActiveFile', () =>
      reveal(vscode.window.activeTextEditor?.document.uri, true),
    ),
    // Invoked from the explorer and editor-tab context menus, which pass the resource.
    vscode.commands.registerCommand('petriDish.revealInMap', (resource?: vscode.Uri) =>
      reveal(resource ?? vscode.window.activeTextEditor?.document.uri, true),
    ),
    vscode.commands.registerCommand('petriDish.resetLayout', async () => {
      await session?.reset();
      void vscode.window.showInformationMessage('Petri Dish: layout reset.');
    }),

    onOpenEditorsChanged(() => {
      const maps = MapWebview.all();
      if (maps.length === 0) return;
      for (const map of maps) sendOpenEditors(map);
      // Off by default: a map that jumps every time you switch tabs is disorienting.
      if (followActiveEditor()) void reveal(vscode.window.activeTextEditor?.document.uri, false);
    }),

    // Restores the panel after a window reload instead of leaving an empty tab behind.
    vscode.window.registerWebviewPanelSerializer(MapPanel.viewType, {
      deserializeWebviewPanel(panel) {
        MapPanel.revive(panel, context, handlers);
        return Promise.resolve();
      },
    }),

    // Adding or removing a folder changes the map's root and every path beneath it, so
    // the session is rebuilt rather than patched, and every open map starts over.
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      session?.dispose();
      session = undefined;
      roots = WorkspaceRoots.current();
      for (const map of MapWebview.all()) handlers.onReady(map);
    }),

    onIconThemeChanged(() => {
      iconTheme = loadIconTheme();
      void iconTheme.then((theme) => {
        for (const map of MapWebview.all()) map.postIconTheme(theme);
      });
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
  const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(media, '*.{js,css}'));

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
