import * as vscode from 'vscode';
import { coldStartLayout } from '../layout/circlePack.js';
import { DEFAULT_LAYOUT_CONFIG, type LayoutConfig } from '../layout/types.js';
import { isGitRepoWithCommits, scanGit } from '../worker/scanGit.js';
import { packTree } from '../worker/serialize.js';
import { buildTree } from '../worker/tree.js';
import { MapPanel } from './MapPanel.js';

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
  let panel: MapPanel | undefined;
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

    const config = readConfig();
    const scan = await scanGit(rootPath);
    const tree = buildTree(scan.files, root.name);
    coldStartLayout(tree, config);
    const packed = packTree(tree);

    revision++;
    target.postTree(revision, packed);
    target.post({ type: 'scanProgress', files: scan.files.length, done: true });
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('codemaps.open', () => {
      panel = MapPanel.createOrShow(
        context,
        (p) => void refresh(p),
        (relativePath, preview) => {
          const root = folder();
          if (!root) return;
          const uri = vscode.Uri.joinPath(root.uri, relativePath);
          void vscode.window.showTextDocument(uri, { preview });
        },
      );
    }),
    vscode.commands.registerCommand('codemaps.rescan', () => {
      if (panel) void refresh(panel);
    }),
  );
}

export function deactivate(): void {
  /* nothing to clean up: the panel disposes itself */
}
