import * as vscode from 'vscode';
import { emptyCache, parseCache, serializeCache, type LayoutCache } from '../layout/cache.js';

export type Persistence = 'workspaceStorage' | 'repository' | 'none';

/**
 * Loads and saves the layout cache.
 *
 * Two places make sense to keep it, for different reasons. Workspace storage is private
 * and adds nothing to the repository, which is the right default. Committing it to
 * `.codemaps/layout.json` instead means a whole team navigates the same geography, and
 * that a fresh clone opens the map everyone else sees — at the cost of a file that
 * changes whenever the tree does.
 */
export class LayoutStore {
  private saveTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly folder: vscode.Uri,
  ) {}

  private get persistence(): Persistence {
    return vscode.workspace
      .getConfiguration('codemaps')
      .get<Persistence>('layout.persistence', 'workspaceStorage');
  }

  private get location(): vscode.Uri | undefined {
    switch (this.persistence) {
      case 'repository':
        return vscode.Uri.joinPath(this.folder, '.codemaps', 'layout.json');
      case 'workspaceStorage':
        return this.context.storageUri
          ? vscode.Uri.joinPath(this.context.storageUri, 'layout.json')
          : undefined;
      default:
        return undefined;
    }
  }

  async load(): Promise<LayoutCache> {
    const uri = this.location;
    if (!uri) return emptyCache();
    try {
      const bytes = await vscode.workspace.fs.readFile(uri);
      return parseCache(new TextDecoder().decode(bytes));
    } catch {
      // No cache yet, or an unreadable one. Either way, cold start.
      return emptyCache();
    }
  }

  /** Coalesces rapid edits into a single write. */
  schedule(cache: LayoutCache, delayMs = 5000): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.save(cache), delayMs);
  }

  async save(cache: LayoutCache): Promise<void> {
    const uri = this.location;
    if (!uri) return;
    const pretty = this.persistence === 'repository';
    const body = new TextEncoder().encode(serializeCache(cache, pretty));
    try {
      await vscode.workspace.fs.createDirectory(uri.with({ path: dirname(uri.path) }));
      // Write beside the target and rename, so an interrupted save cannot leave a
      // half-written cache that would silently reset everyone's map.
      const temp = uri.with({ path: `${uri.path}.tmp` });
      await vscode.workspace.fs.writeFile(temp, body);
      await vscode.workspace.fs.rename(temp, uri, { overwrite: true });
    } catch (err) {
      console.warn('codemaps: could not save layout cache', err);
    }
  }

  async clear(): Promise<void> {
    const uri = this.location;
    if (!uri) return;
    try {
      await vscode.workspace.fs.delete(uri);
    } catch {
      /* already gone */
    }
  }

  dispose(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
  }
}

function dirname(path: string): string {
  const at = path.lastIndexOf('/');
  return at <= 0 ? '/' : path.slice(0, at);
}
