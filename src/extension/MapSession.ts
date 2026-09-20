import { stat } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { emptyState, relayout, type LayoutState } from '../layout/layoutTree.js';
import { resolveStyles, type NodeStyle } from '../shared/styles.js';
import type { LayoutConfig } from '../layout/types.js';
import { scanGit, type ScannedFile } from '../worker/scanGit.js';
import type { FlatTree } from '../layout/types.js';
import { packTree } from '../worker/serialize.js';
import { buildTree } from '../worker/tree.js';
import { LayoutStore } from './LayoutStore.js';
import type { MapWebview } from './MapWebview.js';
import { StyleStore } from './StyleStore.js';

/** Coalescing window for updates, so a burst of saves produces one relayout. */
const DEBOUNCE_MS = 250;

/**
 * Holds the live state of one workspace's map: the file sizes, the layout, and the
 * triggers that keep them current.
 *
 * ## Why there is no recursive file watcher
 *
 * The obvious approach is a `**​/*` watcher over the workspace. On the repository this
 * was built for that would cover **over three million files** — `.claude/worktrees`
 * alone holds 3,054,413 across nested checkouts, and VSCode's `files.watcherExclude`
 * does not cover it. Extension-side filtering does not help, because the cost is in the
 * OS-level watch itself. Polling `git status` instead costs ~300ms of syscalls per pass,
 * which is too much to run on a timer.
 *
 * So nothing watches the tree. Instead:
 *
 *  - Saving a file is reported directly by the editor, and only that file is re-stat'd.
 *    This is the case that happens constantly, and it costs nothing.
 *  - Creating, deleting and renaming through VSCode are likewise reported directly.
 *  - Everything else worth noticing — checkout, pull, stash, commit, rebase — moves
 *    `.git/index` or `.git/HEAD`. Watching those **two files** catches all of it.
 *  - Returning to the window triggers a check, which picks up anything done by an
 *    outside tool while the editor was in the background.
 */
export class MapSession {
  private sizes = new Map<string, number>();
  private state: LayoutState | undefined;
  private store: LayoutStore;
  private styles: StyleStore;
  /** Styles are read before the first layout, since shapes change how much room directories take. */
  private stylesReady: Promise<void>;
  private revision = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pendingFullScan = true;
  private running = false;
  private disposables: vscode.Disposable[] = [];

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly folder: vscode.WorkspaceFolder,
    private readonly readConfig: () => LayoutConfig,
    /** Every map currently open; all of them are kept current. */
    private readonly targets: () => MapWebview[],
  ) {
    this.store = new LayoutStore(context, folder.uri);
    this.styles = new StyleStore(folder.uri);
    // Subscribed only after the first load, so reading the file at startup does not
    // queue a second, redundant layout.
    this.stylesReady = this.styles.load().then(() => {
      this.disposables.push(this.styles.onDidChange(() => this.schedule({ delayMs: 0 })));
    });
    this.watch();
  }

  private get rootPath(): string {
    return this.folder.uri.fsPath;
  }

  private watch(): void {
    // Two files, rather than a recursive watch over the whole tree. Every git operation
    // that could change what is on disk touches one of them.
    const gitWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.joinPath(this.folder.uri, '.git'), '{index,HEAD}'),
    );
    const rescan = (): void => this.schedule({ full: true });
    gitWatcher.onDidChange(rescan);
    gitWatcher.onDidCreate(rescan);

    this.disposables.push(
      gitWatcher,
      vscode.workspace.onDidSaveTextDocument((doc) => {
        const relative = this.relativePath(doc.uri);
        if (relative) this.schedule({ touched: relative });
      }),
      vscode.workspace.onDidCreateFiles(rescan),
      vscode.workspace.onDidDeleteFiles(rescan),
      vscode.workspace.onDidRenameFiles(rescan),
      vscode.window.onDidChangeWindowState((e) => {
        if (e.focused) this.schedule({ full: true, delayMs: 1000 });
      }),
    );
  }

  private relativePath(uri: vscode.Uri): string | undefined {
    if (uri.scheme !== 'file') return undefined;
    const prefix = this.rootPath.endsWith(path.sep) ? this.rootPath : this.rootPath + path.sep;
    if (!uri.fsPath.startsWith(prefix)) return undefined;
    return uri.fsPath.slice(prefix.length).split(path.sep).join('/');
  }

  private touched = new Set<string>();
  /** The last tree laid out, so a newly opened map can be shown it without a rescan. */
  private lastTree: FlatTree | null = null;
  private lastFileCount = 0;

  schedule(opts: { full?: boolean; touched?: string; delayMs?: number } = {}): void {
    if (opts.full) this.pendingFullScan = true;
    if (opts.touched) this.touched.add(opts.touched);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), opts.delayMs ?? DEBOUNCE_MS);
  }

  /** Recomputes and pushes the map. Re-entrant calls are folded into the next pass. */
  private async run(): Promise<void> {
    if (this.running) {
      this.schedule();
      return;
    }
    const targets = this.targets();
    // Nothing to show it in. Pending work stays pending until a map opens.
    if (targets.length === 0) return;

    this.running = true;
    try {
      if (this.pendingFullScan) {
        const scan = await scanGit(this.rootPath);
        this.sizes = new Map(scan.files.map((f) => [f.path, f.size]));
        this.pendingFullScan = false;
        this.touched.clear();
      } else if (this.touched.size > 0) {
        // Only the saved files changed size, so only those need a stat.
        for (const relative of this.touched) {
          try {
            const info = await stat(path.join(this.rootPath, relative));
            if (info.isFile()) this.sizes.set(relative, info.size);
          } catch {
            this.sizes.delete(relative);
          }
        }
        this.touched.clear();
      }

      const config = this.readConfig();
      this.state ??= emptyState(await this.store.load());
      await this.stylesReady;

      const files: ScannedFile[] = [];
      for (const [p, size] of this.sizes) files.push({ path: p, size });
      const tree = buildTree(files, this.folder.name);

      // Shapes are resolved here as well as in the webview, because a shape changes how
      // much room a directory needs and so has to be known before layout.
      const looks = resolveStyles(
        {
          count: tree.n,
          parent: (i) => tree.parent[i]!,
          isDir: (i) => tree.isDir[i] === 1,
          path: (i) => tree.paths[i]!,
        },
        this.styles.current,
      );
      const report = relayout(tree, this.state, config, { shapes: looks.shape });

      this.revision++;
      this.lastTree = tree;
      this.lastFileCount = files.length;
      for (const target of this.targets()) this.send(target);

      if (report.solved > 0 || report.coldStarted > 0) this.store.schedule(this.state.cache);
    } catch (err) {
      for (const target of targets) {
        target.post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      this.running = false;
    }
  }

  /** Shows one map the current tree. Styles go first, so they are there when the tree arrives. */
  private send(target: MapWebview): void {
    if (!this.lastTree) return;
    target.post({ type: 'styles', styles: this.styles.record });
    target.postTree(this.revision, packTree(this.lastTree));
    target.post({ type: 'scanProgress', files: this.lastFileCount, done: true });
  }

  /**
   * Brings a newly opened map up to date.
   *
   * With the sidebar and an editor tab both able to show the map, opening one while the
   * other is showing is common, and should not cost a full rescan: it is shown the tree
   * that already exists, and only work that is actually outstanding is scheduled.
   */
  attach(target: MapWebview): void {
    if (!this.lastTree) {
      this.refresh();
      return;
    }
    this.send(target);
    if (this.pendingFullScan || this.touched.size > 0) this.schedule({ delayMs: 0 });
  }

  setStyle(path: string, style: NodeStyle | null): void {
    this.styles.set(path, style);
  }

  /**
   * Packs one directory's contents afresh.
   *
   * The only operation that deliberately rearranges anything. Deleted files leave gaps
   * rather than letting their neighbours close in, which is what keeps the map still;
   * over time a directory can accumulate enough of them to look sparse, and this is the
   * way to tidy it — on request, one directory at a time, never automatically.
   */
  repack(path: string): void {
    this.state?.cache.dirs.delete(path);
    this.schedule({ delayMs: 0 });
  }

  /** Forces a rescan from scratch, discarding the cached layout. */
  async reset(): Promise<void> {
    await this.store.clear();
    this.state = undefined;
    this.pendingFullScan = true;
    await this.run();
  }

  refresh(): void {
    this.pendingFullScan = true;
    this.schedule({ delayMs: 0 });
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.store.dispose();
    this.styles.dispose();
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}
