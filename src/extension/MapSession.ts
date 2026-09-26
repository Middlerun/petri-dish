import { stat } from 'node:fs/promises';
import * as vscode from 'vscode';
import { emptyState, relayout, type LayoutState } from '../layout/layoutTree.js';
import { joinMapPath } from '../shared/mapPaths.js';
import { resolveStyles, styleSheetToRecord, type NodeStyle, type StyleSheet } from '../shared/styles.js';
import type { LayoutConfig } from '../layout/types.js';
import type { GitStatus, SymlinkInfo } from '../shared/protocol.js';
import { scan, TooManyFilesError, type ScanStrategy } from '../worker/scan.js';
import { gitChanges } from '../worker/scanGit.js';
import type { FlatTree } from '../layout/types.js';
import type { ScannedFile } from '../worker/tree.js';
import { packTree } from '../worker/serialize.js';
import { buildTree } from '../worker/tree.js';
import { LayoutStore } from './LayoutStore.js';
import type { MapWebview } from './MapWebview.js';
import { StyleStore } from './StyleStore.js';
import type { Root, WorkspaceRoots } from './WorkspaceRoots.js';

/** Coalescing window for updates, so a burst of saves produces one relayout. */
const DEBOUNCE_MS = 250;

/** Settings that change which files are on the map, and so need a fresh scan. */
const SCAN_SETTINGS = ['petriDish.exclude', 'petriDish.scan.strategy', 'petriDish.maxFiles'];
/** Settings that change only how the same files are laid out. */
const LAYOUT_SETTINGS = ['petriDish.minFileBytes', 'petriDish.sizeExponent', 'petriDish.padding'];

/**
 * Holds the live state of the workspace's map: the file sizes, the layout, and the
 * triggers that keep them current. With several folders open they share one map, and
 * one session; see `mapPaths.ts`.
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
  /** Size of every file on the map, by map path. */
  private sizes = new Map<string, number>();
  /**
   * Uncommitted changes, by map path. Kept apart from the sizes because committing or
   * staging changes a status without moving anything, and needs no layout.
   */
  private statuses = new Map<string, GitStatus>();
  /**
   * Every symbolic link on the map, by map path. Kept apart from the sizes for the same
   * reason the statuses are: a link can be repointed without anything changing size.
   */
  private symlinks = new Map<string, SymlinkInfo>();
  /** Folders last scanned with git, whose statuses a save should refresh. */
  private gitRoots = new Set<Root>();
  private state: LayoutState | undefined;
  private store: LayoutStore;
  private styles: Array<{ root: Root; store: StyleStore }>;
  /** Styles are read before the first layout, since shapes change how much room directories take. */
  private stylesReady: Promise<void>;
  private revision = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pendingFullScan = true;
  /**
   * Set by anything that changes the layout without changing a file: a style, a layout
   * setting, a re-pack. Without it, a pass that finds every file the same size as before
   * has nothing to do and stops early.
   */
  private layoutDirty = false;
  private running = false;
  private warnedTooMany = false;
  private disposables: vscode.Disposable[] = [];

  constructor(
    context: vscode.ExtensionContext,
    private readonly roots: WorkspaceRoots,
    private readonly readConfig: () => LayoutConfig,
    /** Every map currently open; all of them are kept current. */
    private readonly targets: () => MapWebview[],
  ) {
    this.store = new LayoutStore(context, roots.roots);
    this.styles = roots.roots.map((root) => ({ root, store: new StyleStore(root.folder.uri) }));
    // Subscribed only after the first load, so reading the files at startup does not
    // queue a second, redundant layout.
    this.stylesReady = Promise.all(this.styles.map(({ store }) => store.load())).then(() => {
      for (const { store } of this.styles) {
        this.disposables.push(store.onDidChange(() => this.schedule({ delayMs: 0 })));
      }
    });
    this.watch();
  }

  private watch(): void {
    const rescan = (): void => this.schedule({ full: true });

    // Two files per folder, rather than a recursive watch over the whole tree. Every git
    // operation that could change what is on disk touches one of them. Watched even in a
    // folder that is not yet a repository, so the first commit switches it over to git.
    for (const root of this.roots.roots) {
      const gitWatcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.joinPath(root.folder.uri, '.git'), '{index,HEAD}'),
      );
      gitWatcher.onDidChange(rescan);
      gitWatcher.onDidCreate(rescan);
      this.disposables.push(gitWatcher);
    }

    this.disposables.push(
      vscode.workspace.onDidSaveTextDocument((doc) => {
        const mapPath = this.roots.toMapPath(doc.uri);
        if (mapPath === undefined) return;
        // An ignore file changes which files belong on the map, not just one file's size.
        if (mapPath === '.gitignore' || mapPath.endsWith('/.gitignore')) rescan();
        else this.schedule({ touched: mapPath });
      }),
      vscode.workspace.onDidCreateFiles(rescan),
      vscode.workspace.onDidDeleteFiles(rescan),
      vscode.workspace.onDidRenameFiles(rescan),
      vscode.window.onDidChangeWindowState((e) => {
        if (e.focused) this.schedule({ full: true, delayMs: 1000 });
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (SCAN_SETTINGS.some((key) => e.affectsConfiguration(key))) this.refresh();
        else if (LAYOUT_SETTINGS.some((key) => e.affectsConfiguration(key))) this.schedule({ delayMs: 0 });
        // Written straight away to wherever the setting now points, so switching to
        // "repository" produces the file to commit without waiting for the next edit.
        if (e.affectsConfiguration('petriDish.layout.persistence') && this.state) {
          void this.store.save(this.state.cache);
        }
      }),
      // Untrusted workspaces are scanned without running git; once trusted, git takes over.
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.refresh()),
    );
  }

  private touched = new Set<string>();
  /** The last tree laid out, so a newly opened map can be shown it without a rescan. */
  private lastTree: FlatTree | null = null;
  private lastFileCount = 0;

  /** Queues a pass. With neither a scan nor a touched file, it is a request to lay out again. */
  schedule(opts: { full?: boolean; touched?: string; delayMs?: number } = {}): void {
    if (opts.full) this.pendingFullScan = true;
    if (opts.touched) this.touched.add(opts.touched);
    if (!opts.full && !opts.touched) this.layoutDirty = true;
    this.defer(opts.delayMs ?? DEBOUNCE_MS);
  }

  private defer(delayMs: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), delayMs);
  }

  /** Recomputes and pushes the map. Re-entrant calls are folded into the next pass. */
  private async run(): Promise<void> {
    if (this.running) {
      this.defer(DEBOUNCE_MS);
      return;
    }
    const targets = this.targets();
    // Nothing to show it in. Pending work stays pending until a map opens.
    if (targets.length === 0) return;

    this.running = true;
    try {
      let changed = false;
      const statusesBefore = this.statuses;
      const symlinksBefore = this.symlinks;
      if (this.pendingFullScan) {
        const scanned = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Window, title: 'Petri Dish: scanning' },
          () => this.scanAll(),
        );
        changed = !sameEntries(scanned.sizes, this.sizes);
        this.sizes = scanned.sizes;
        this.statuses = scanned.statuses;
        this.symlinks = scanned.symlinks;
        this.gitRoots = scanned.gitRoots;
        this.pendingFullScan = false;
        this.touched.clear();
      } else if (this.touched.size > 0) {
        // Only the saved files changed size, so only those need a stat. A file not
        // already on the map is ignored, excluded, or new — new files arrive through the
        // create event and a full scan, which knows which of the three it is.
        for (const mapPath of this.touched) {
          const uri = this.roots.toUri(mapPath);
          if (!uri || !this.sizes.has(mapPath)) continue;
          try {
            const info = await stat(uri.fsPath);
            if (info.isFile() && info.size !== this.sizes.get(mapPath)) {
              this.sizes.set(mapPath, info.size);
              changed = true;
            }
          } catch {
            this.sizes.delete(mapPath);
            changed = true;
          }
        }
        await this.refreshStatuses(this.touched);
        this.touched.clear();
      }
      const statusChanged = !sameEntries(statusesBefore, this.statuses);
      // A link repointed at something of the same name length changes no size at all, so
      // it has to be compared in its own right or the map would keep the old target.
      const linksChanged = !sameEntries(symlinksBefore, this.symlinks, sameLink);

      // The common case by far is returning to the window, or saving, with nothing
      // actually different. Rebuilding the tree and laying it out would reproduce the
      // map already showing, for ~40 ms of the extension host's time on a 20k-file repo.
      if (!changed && !this.layoutDirty && this.lastTree) {
        for (const target of targets) {
          if (statusChanged) target.post({ type: 'gitStatus', status: this.statusRecord() });
          if (linksChanged) target.post({ type: 'symlinks', links: this.symlinkRecord() });
          target.post({ type: 'scanProgress', files: this.lastFileCount, done: true });
        }
        return;
      }

      const config = this.readConfig();
      this.state ??= emptyState(await this.store.load());
      await this.stylesReady;

      const files: ScannedFile[] = [];
      for (const [p, size] of this.sizes) files.push({ path: p, size });
      const tree = buildTree(files, this.roots.name);

      // Shapes are resolved here as well as in the webview, because a shape changes how
      // much room a directory needs and so has to be known before layout.
      const looks = resolveStyles(
        {
          count: tree.n,
          parent: (i) => tree.parent[i]!,
          isDir: (i) => tree.isDir[i] === 1,
          path: (i) => tree.paths[i]!,
        },
        this.styleSheet(),
      );
      const report = relayout(tree, this.state, config, { shapes: looks.shape });

      this.revision++;
      this.layoutDirty = false;
      this.lastTree = tree;
      this.lastFileCount = files.length;
      for (const target of this.targets()) this.send(target);

      if (report.solved > 0 || report.coldStarted > 0) this.store.schedule(this.state.cache);
    } catch (err) {
      // Whatever went wrong, the next pass lays out and sends a tree, which clears the error.
      this.layoutDirty = true;
      const message = this.describe(err);
      for (const target of targets) target.post({ type: 'error', message });
    } finally {
      this.running = false;
    }
  }

  /**
   * Re-reads git's view of what changed, for the folders that saved files are in.
   *
   * Saving a file changes whether it counts as modified, but touches nothing git's
   * watched files would notice, so without this a file's badge would wait for the next
   * full scan. Only statuses are re-read — two git commands run outside the extension
   * host — never the whole tree.
   */
  private async refreshStatuses(touched: ReadonlySet<string>): Promise<void> {
    const roots = new Set<Root>();
    for (const mapPath of touched) {
      const at = this.roots.locate(mapPath);
      if (at && this.gitRoots.has(at.root)) roots.add(at.root);
    }
    if (roots.size === 0) return;

    const statuses = new Map(this.statuses);
    for (const root of roots) {
      let changes: Map<string, GitStatus>;
      try {
        changes = (await gitChanges(root.folder.uri.fsPath)).status;
      } catch {
        continue; // The next full scan will have it.
      }
      for (const mapPath of statuses.keys()) {
        if (this.roots.locate(mapPath)?.root === root) statuses.delete(mapPath);
      }
      for (const [path, status] of changes) {
        const mapPath = joinMapPath(root.prefix, path);
        // A file not on the map is new or excluded; a full scan decides which.
        if (this.sizes.has(mapPath)) statuses.set(mapPath, status);
      }
    }
    this.statuses = statuses;
  }

  private statusRecord(): Record<string, GitStatus> {
    const record = Object.create(null) as Record<string, GitStatus>;
    for (const [path, status] of this.statuses) record[path] = status;
    return record;
  }

  private symlinkRecord(): Record<string, SymlinkInfo> {
    const record = Object.create(null) as Record<string, SymlinkInfo>;
    for (const [path, info] of this.symlinks) record[path] = info;
    return record;
  }

  /** Scans every folder: sizes and uncommitted changes by map path. */
  private async scanAll(): Promise<{
    sizes: Map<string, number>;
    statuses: Map<string, GitStatus>;
    symlinks: Map<string, SymlinkInfo>;
    gitRoots: Set<Root>;
  }> {
    const config = vscode.workspace.getConfiguration('petriDish');
    const maxFiles = config.get<number>('maxFiles', 200_000);
    const counts = new Map<Root, number>();
    const progress = (): void => {
      let files = 0;
      for (const n of counts.values()) files += n;
      for (const target of this.targets()) target.post({ type: 'scanProgress', files, done: false });
    };

    const results = await Promise.all(
      this.roots.roots.map(async (root) => {
        try {
          const outcome = await scan(root.folder.uri.fsPath, {
            strategy: config.get<ScanStrategy>('scan.strategy', 'auto'),
            exclude: config.get<string[]>('exclude', []),
            maxFiles,
            allowGit: vscode.workspace.isTrusted,
            onProgress: (files) => {
              counts.set(root, files);
              progress();
            },
          });
          return { root, files: outcome.files, git: outcome.strategy === 'git' };
        } catch (err) {
          if (err instanceof TooManyFilesError || !this.roots.multi) throw err;
          throw new Error(`${root.folder.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }),
    );

    const sizes = new Map<string, number>();
    const statuses = new Map<string, GitStatus>();
    const symlinks = new Map<string, SymlinkInfo>();
    const gitRoots = new Set<Root>();
    for (const { root, files, git } of results) {
      if (git) gitRoots.add(root);
      for (const f of files) {
        const mapPath = joinMapPath(root.prefix, f.path);
        sizes.set(mapPath, f.size);
        if (f.status) statuses.set(mapPath, f.status);
        // A scanner knows one folder, so only the session can say whether a link's target
        // is on the map: with several folders open, a link out of one folder can land in
        // another, and that is still somewhere to go.
        if (f.link !== undefined) {
          const target =
            f.linkResolved === undefined ? undefined : this.roots.toMapPath(vscode.Uri.file(f.linkResolved));
          symlinks.set(mapPath, { to: f.link, target: target ?? null });
        }
      }
    }
    if (sizes.size > maxFiles) throw new TooManyFilesError(maxFiles);
    return { sizes, statuses, symlinks, gitRoots };
  }

  private describe(err: unknown): string {
    if (err instanceof TooManyFilesError) {
      const message =
        `This workspace has more than ${err.limit.toLocaleString()} files after .gitignore and ` +
        'petriDish.exclude are applied. Exclude some with the petriDish.exclude setting, or raise petriDish.maxFiles.';
      if (!this.warnedTooMany) {
        this.warnedTooMany = true;
        void vscode.window.showWarningMessage(`Petri Dish: ${message}`, 'Open Settings').then((choice) => {
          if (choice)
            void vscode.commands.executeCommand('workbench.action.openSettings', 'petriDish.exclude');
        });
      }
      return message;
    }
    return err instanceof Error ? err.message : String(err);
  }

  /** Every folder's styles on one sheet, keyed by map path. */
  private styleSheet(): StyleSheet {
    const styles = new Map<string, NodeStyle>();
    for (const { root, store } of this.styles) {
      for (const [path, style] of store.current.styles) styles.set(joinMapPath(root.prefix, path), style);
    }
    return { styles };
  }

  /** Shows one map the current tree. Styles go first, so they are there when the tree arrives. */
  private send(target: MapWebview): void {
    if (!this.lastTree) return;
    target.post({ type: 'styles', styles: styleSheetToRecord(this.styleSheet()) });
    target.postTree(this.revision, packTree(this.lastTree));
    target.post({ type: 'gitStatus', status: this.statusRecord() });
    target.post({ type: 'symlinks', links: this.symlinkRecord() });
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
    if (this.pendingFullScan || this.touched.size > 0) this.defer(0);
  }

  /**
   * Styles a directory, in the styles file of the folder it belongs to.
   *
   * The root above several folders belongs to none of them and has nowhere to be saved;
   * the maps are sent the styles again so the preview they applied is undone.
   */
  setStyle(mapPath: string, style: NodeStyle | null): void {
    const at = this.roots.locate(mapPath);
    const entry = at && this.styles.find(({ root }) => root === at.root);
    if (!at || !entry) {
      const styles = styleSheetToRecord(this.styleSheet());
      for (const target of this.targets()) target.post({ type: 'styles', styles });
      return;
    }
    entry.store.set(at.relative, style);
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
    this.layoutDirty = true;
    await this.run();
  }

  /** Rescans now. The map is only rebuilt if the scan finds something different. */
  refresh(): void {
    this.pendingFullScan = true;
    this.defer(0);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.store.dispose();
    for (const { store } of this.styles) store.dispose();
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}

/**
 * Whether two maps hold the same entries: two scans' sizes, statuses or symbolic links.
 * `same` compares the values, and defaults to identity, which is right for the first two.
 */
function sameEntries<V>(
  a: ReadonlyMap<string, V>,
  b: ReadonlyMap<string, V>,
  same: (x: V, y: V) => boolean = (x, y) => x === y,
): boolean {
  if (a.size !== b.size) return false;
  for (const [path, value] of a) {
    const other = b.get(path);
    if (other === undefined || !same(value, other)) return false;
  }
  return true;
}

function sameLink(a: SymlinkInfo, b: SymlinkInfo): boolean {
  return a.to === b.to && a.target === b.target;
}
