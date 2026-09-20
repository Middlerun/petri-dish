import * as vscode from 'vscode';

export interface OpenEditorState {
  /** Map paths; see `mapPaths.ts`. */
  open: string[];
  active: string | null;
  dirty: string[];
}

/** The URI a tab refers to, for the tab kinds that correspond to a file on disk. */
export function uriOf(input: unknown): vscode.Uri | undefined {
  if (input instanceof vscode.TabInputText) return input.uri;
  if (input instanceof vscode.TabInputTextDiff) return input.modified;
  if (input instanceof vscode.TabInputNotebook) return input.uri;
  if (input instanceof vscode.TabInputCustom) return input.uri;
  return undefined;
}

/**
 * Which files are open, which one is focused, and which have unsaved changes.
 *
 * Reads the tab model rather than the visible editors, so a file counts as open when its
 * tab exists even if it is not the one on screen — which is what a reader means by "the
 * files I am working on".
 */
export function readOpenEditors(toMapPath: (uri: vscode.Uri) => string | undefined): OpenEditorState {
  const open = new Set<string>();
  const dirty = new Set<string>();
  let active: string | null = null;

  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const uri = uriOf(tab.input);
      const mapPath = uri && toMapPath(uri);
      if (mapPath === undefined) continue;
      open.add(mapPath);
      if (tab.isDirty) dirty.add(mapPath);
      if (tab.isActive && group.isActive) active = mapPath;
    }
  }

  return { open: [...open], active, dirty: [...dirty] };
}

/**
 * Closes every tab showing the given file.
 *
 * A file can be open in more than one group, and leaving the others behind would mean
 * the map still shows it lit after the click. VSCode prompts about unsaved changes
 * itself, which is the right behaviour — the map should not be a way to discard work
 * without being asked.
 */
export async function closeTabsFor(uri: vscode.Uri): Promise<boolean> {
  const matches: vscode.Tab[] = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (uriOf(tab.input)?.fsPath === uri.fsPath) matches.push(tab);
    }
  }
  if (matches.length === 0) return false;
  // Keep focus where it is: closing from the map should not pull the cursor into
  // whichever editor happens to be next, least of all when closing several in a row.
  await vscode.window.tabGroups.close(matches, true);
  return true;
}

/** Fires whenever the set of open tabs, their dirty state, or the focused one changes. */
export function onOpenEditorsChanged(listener: () => void): vscode.Disposable {
  return vscode.Disposable.from(
    vscode.window.tabGroups.onDidChangeTabs(listener),
    vscode.window.tabGroups.onDidChangeTabGroups(listener),
    vscode.window.onDidChangeActiveTextEditor(listener),
  );
}
