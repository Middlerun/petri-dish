import * as vscode from 'vscode';
import { MapWebview, mapWebviewOptions, type MapHandlers } from './MapWebview.js';

/**
 * The map as a sidebar view, with its own icon in the Activity Bar, so it can be
 * switched to in place of the Explorer's file tree. It can also be dragged into the
 * Explorer or the secondary sidebar like any other view.
 */
export class MapSidebar implements vscode.WebviewViewProvider {
  static readonly viewType = 'petriDish.sidebar';

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly handlers: MapHandlers,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.options = mapWebviewOptions(this.context);
    const map = new MapWebview(view.webview, this.context, this.handlers, 'sidebar');
    view.onDidDispose(() => map.dispose());
  }
}
