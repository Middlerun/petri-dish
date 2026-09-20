import * as vscode from 'vscode';
import {
  emptyStyleSheet,
  isValidStylePath,
  parseStylesFile,
  serializeStylesFile,
  styleSheetToRecord,
  storableStyle,
  type NodeStyle,
  type StyleRecord,
  type StyleSheet,
} from '../shared/styles.js';

/** Anything larger is not a styles file anyone wrote by hand or by clicking. */
const MAX_FILE_BYTES = 1024 * 1024;
const SAVE_DELAY_MS = 500;

/**
 * Directory styles, kept in `.petri-dish/styles.json` in the workspace.
 *
 * Kept in the repository rather than in editor storage so that it can be committed: a
 * team that shares the file shares a map, and a styled directory looks the same on every
 * machine. The file is watched, so a teammate's changes arriving through `git pull` show
 * up without a reload.
 */
export class StyleStore {
  private sheet: StyleSheet = emptyStyleSheet();
  /** The text last read or written, so a watcher event for our own save is ignored. */
  private lastText = '';
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private warned = false;
  private readonly changed = new vscode.EventEmitter<void>();
  private readonly watcher: vscode.FileSystemWatcher;

  /** Fires when the styles change, from either the menu or the file. */
  readonly onDidChange = this.changed.event;

  constructor(private readonly folder: vscode.Uri) {
    this.watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(folder, '.petri-dish/styles.json'),
    );
    const reload = (): void => void this.load();
    this.watcher.onDidChange(reload);
    this.watcher.onDidCreate(reload);
    this.watcher.onDidDelete(reload);
  }

  private get uri(): vscode.Uri {
    return vscode.Uri.joinPath(this.folder, '.petri-dish', 'styles.json');
  }

  get current(): StyleSheet {
    return this.sheet;
  }

  get record(): StyleRecord {
    return styleSheetToRecord(this.sheet);
  }

  async load(): Promise<void> {
    let text = '';
    try {
      const bytes = await vscode.workspace.fs.readFile(this.uri);
      if (bytes.byteLength > MAX_FILE_BYTES) {
        this.warn(`.petri-dish/styles.json is over 1 MB and was ignored.`);
      } else {
        text = new TextDecoder().decode(bytes);
      }
    } catch {
      // No file yet: nothing is styled.
    }
    if (text === this.lastText) return;
    this.lastText = text;

    const { sheet, dropped } = parseStylesFile(text);
    if (dropped > 0) {
      this.warn(
        `${dropped} entr${dropped === 1 ? 'y' : 'ies'} in .petri-dish/styles.json could not be ` +
          `used and ${dropped === 1 ? 'was' : 'were'} ignored.`,
      );
    }
    this.sheet = sheet;
    this.changed.fire();
  }

  /** Sets or clears one path's style. Validated here too: the host is the gatekeeper for the file. */
  set(path: string, style: NodeStyle | null): void {
    if (!isValidStylePath(path)) return;
    const valid = style ? storableStyle(style) : null;
    if (valid) this.sheet.styles.set(path, valid);
    else this.sheet.styles.delete(path);
    this.changed.fire();
    this.scheduleSave();
  }

  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.save(), SAVE_DELAY_MS);
  }

  private async save(): Promise<void> {
    const text = serializeStylesFile(this.sheet);
    this.lastText = text;
    try {
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(this.folder, '.petri-dish'));
      // Written beside the target and renamed over it, so an interrupted save cannot leave
      // a half-written file that would wipe everyone's styling.
      const temp = vscode.Uri.joinPath(this.folder, '.petri-dish', 'styles.json.tmp');
      await vscode.workspace.fs.writeFile(temp, new TextEncoder().encode(text));
      await vscode.workspace.fs.rename(temp, this.uri, { overwrite: true });
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Petri Dish: could not save .petri-dish/styles.json: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private warn(message: string): void {
    // Once per session: a teammate's file with one bad entry should not nag on every save.
    if (this.warned) return;
    this.warned = true;
    void vscode.window.showWarningMessage(`Petri Dish: ${message}`);
  }

  dispose(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      void this.save();
    }
    this.watcher.dispose();
    this.changed.dispose();
  }
}
