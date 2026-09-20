import * as vscode from 'vscode';
import {
  emptyCache,
  mountCache,
  parseCache,
  serializeCache,
  subCache,
  type LayoutCache,
} from '../layout/cache.js';
import { underPrefix } from '../shared/mapPaths.js';
import type { Root } from './WorkspaceRoots.js';

export type Persistence = 'workspaceStorage' | 'repository' | 'none';

/**
 * Loads and saves the layout cache.
 *
 * Two places make sense to keep it, for different reasons. Workspace storage is private
 * and adds nothing to the repository, which is the right default. Committing it to
 * `.petri-dish/layout.json` instead means a whole team navigates the same geography, and
 * that a fresh clone opens the map everyone else sees — at the cost of a file that
 * changes whenever the tree does.
 *
 * With several folders open, the committed form is split: each folder's file holds only
 * that folder's geometry, relative to the folder, so it is the same file whether the
 * folder is opened alone or alongside others. What belongs to no folder — how the folders
 * themselves are arranged — stays in workspace storage.
 */
export class LayoutStore {
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private pending: LayoutCache | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly roots: readonly Root[],
  ) {}

  private get persistence(): Persistence {
    return vscode.workspace
      .getConfiguration('petriDish')
      .get<Persistence>('layout.persistence', 'workspaceStorage');
  }

  private get workspaceFile(): vscode.Uri | undefined {
    return this.context.storageUri ? vscode.Uri.joinPath(this.context.storageUri, 'layout.json') : undefined;
  }

  private folderFile(root: Root): vscode.Uri {
    return vscode.Uri.joinPath(root.folder.uri, '.petri-dish', 'layout.json');
  }

  async load(): Promise<LayoutCache> {
    const persistence = this.persistence;
    const cache = emptyCache();
    if (persistence === 'none') return cache;

    const shared = this.workspaceFile && (await read(this.workspaceFile));
    if (shared) mountCache(cache, shared, '');
    if (persistence === 'repository') {
      for (const root of this.roots) {
        const own = await read(this.folderFile(root));
        if (own) mountCache(cache, own, root.prefix);
      }
    }
    return cache;
  }

  /** Coalesces rapid edits into a single write. */
  schedule(cache: LayoutCache, delayMs = 5000): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.pending = cache;
    this.saveTimer = setTimeout(() => void this.save(cache), delayMs);
  }

  async save(cache: LayoutCache): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    this.pending = undefined;
    const persistence = this.persistence;
    if (persistence === 'none') return;

    let rest = cache;
    if (persistence === 'repository') {
      for (const root of this.roots) {
        await write(this.folderFile(root), serializeCache(subCache(cache, root.prefix), true));
      }
      // Whatever no folder claimed: in a multi-root workspace, the arrangement of the
      // folders themselves.
      rest = emptyCache();
      for (const [path, dir] of cache.dirs) {
        const claimed = this.roots.some((root) => underPrefix(root.prefix, path) !== undefined);
        if (!claimed) rest.dirs.set(path, dir);
      }
      if (rest.dirs.size === 0) return;
    }
    if (this.workspaceFile) await write(this.workspaceFile, serializeCache(rest, false));
  }

  /** Deletes the cache files for the current setting, and only those. */
  async clear(): Promise<void> {
    // A save still waiting would write the discarded layout straight back.
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    this.pending = undefined;
    const persistence = this.persistence;
    if (persistence === 'none') return;
    const files = [this.workspaceFile];
    if (persistence === 'repository') files.push(...this.roots.map((root) => this.folderFile(root)));
    for (const uri of files) {
      if (!uri) continue;
      try {
        await vscode.workspace.fs.delete(uri);
      } catch {
        /* already gone */
      }
    }
  }

  /** Writes any save still waiting, so closing or reconfiguring the workspace loses nothing. */
  dispose(): void {
    if (this.pending) void this.save(this.pending);
  }
}

async function read(uri: vscode.Uri): Promise<LayoutCache | null> {
  try {
    const bytes = await vscode.workspace.fs.readFile(uri);
    return parseCache(new TextDecoder().decode(bytes));
  } catch {
    // No cache yet, or an unreadable one. Either way, cold start.
    return null;
  }
}

async function write(uri: vscode.Uri, text: string): Promise<void> {
  try {
    await vscode.workspace.fs.createDirectory(uri.with({ path: dirname(uri.path) }));
    // Write beside the target and rename, so an interrupted save cannot leave a
    // half-written cache that would silently reset everyone's map.
    const temp = uri.with({ path: `${uri.path}.tmp` });
    await vscode.workspace.fs.writeFile(temp, new TextEncoder().encode(text));
    await vscode.workspace.fs.rename(temp, uri, { overwrite: true });
  } catch (err) {
    console.warn('petri-dish: could not save layout cache', err);
  }
}

function dirname(path: string): string {
  const at = path.lastIndexOf('/');
  return at <= 0 ? '/' : path.slice(0, at);
}
