import * as path from 'node:path';
import * as vscode from 'vscode';
import { folderPrefixes, joinMapPath, underPrefix } from '../shared/mapPaths.js';

export interface Root {
  folder: vscode.WorkspaceFolder;
  /** Where the folder sits on the map: `''` when it is the only folder, else its name. */
  prefix: string;
}

/**
 * The workspace folders, and the translation between files on disk and paths on the map.
 * See `mapPaths.ts` for how several folders share one map.
 */
export class WorkspaceRoots {
  readonly roots: readonly Root[];
  /** Name of the map's root node. */
  readonly name: string;

  private constructor(folders: readonly vscode.WorkspaceFolder[]) {
    const prefixes = folderPrefixes(folders.map((f) => f.name));
    this.roots = folders.map((folder, i) => ({ folder, prefix: prefixes[i]! }));
    this.name = folders.length === 1 ? folders[0]!.name : (vscode.workspace.name ?? 'Workspace');
  }

  /** The folders currently open, or undefined if there are none. */
  static current(): WorkspaceRoots | undefined {
    const folders = vscode.workspace.workspaceFolders;
    return folders && folders.length > 0 ? new WorkspaceRoots(folders) : undefined;
  }

  get multi(): boolean {
    return this.roots.length > 1;
  }

  /**
   * The map path of a file on disk, or undefined if it is in none of the folders.
   *
   * Folders can nest — a repository and one of its packages opened side by side — and a
   * file inside both is placed in the innermost, the folder that is most specifically
   * about it.
   */
  toMapPath(uri: vscode.Uri): string | undefined {
    if (uri.scheme !== 'file') return undefined;
    let best: { root: Root; relative: string } | undefined;
    for (const root of this.roots) {
      const base = root.folder.uri.fsPath;
      const prefix = base.endsWith(path.sep) ? base : base + path.sep;
      if (!uri.fsPath.startsWith(prefix)) continue;
      if (best && best.root.folder.uri.fsPath.length >= base.length) continue;
      best = { root, relative: uri.fsPath.slice(prefix.length).split(path.sep).join('/') };
    }
    return best ? joinMapPath(best.root.prefix, best.relative) : undefined;
  }

  /** The folder a map path belongs to, and the path relative to it. */
  locate(mapPath: string): { root: Root; relative: string } | undefined {
    for (const root of this.roots) {
      const relative = underPrefix(root.prefix, mapPath);
      if (relative !== undefined) return { root, relative };
    }
    return undefined;
  }

  toUri(mapPath: string): vscode.Uri | undefined {
    const at = this.locate(mapPath);
    if (!at) return undefined;
    return at.relative === '' ? at.root.folder.uri : vscode.Uri.joinPath(at.root.folder.uri, at.relative);
  }
}
