import * as vscode from 'vscode';
import { MapWebview, mapWebviewOptions, type MapHandlers } from './MapWebview.js';

/** The map in an editor tab. */
export class MapPanel {
  static readonly viewType = 'petriDish.map';
  private static current: MapPanel | undefined;

  private readonly map: MapWebview;

  static createOrShow(context: vscode.ExtensionContext, handlers: MapHandlers): MapPanel {
    if (MapPanel.current) {
      MapPanel.current.panel.reveal();
      return MapPanel.current;
    }
    const panel = vscode.window.createWebviewPanel(
      MapPanel.viewType,
      'Petri Dish',
      vscode.ViewColumn.Active,
      MapPanel.options(context),
    );
    return new MapPanel(panel, context, handlers);
  }

  /** Rebuilds the panel after a window reload, from the one VSCode hands back. */
  static revive(
    panel: vscode.WebviewPanel,
    context: vscode.ExtensionContext,
    handlers: MapHandlers,
  ): MapPanel {
    // Webview options are not persisted across a reload, so they have to be reapplied
    // or the restored panel cannot load its own script.
    panel.webview.options = MapPanel.options(context);
    MapPanel.current?.panel.dispose();
    return new MapPanel(panel, context, handlers);
  }

  private static options(
    context: vscode.ExtensionContext,
  ): vscode.WebviewOptions & vscode.WebviewPanelOptions {
    return {
      ...mapWebviewOptions(context),
      // Without this the webview is torn down when its tab is hidden, which destroys the
      // WebGL context and the whole loaded tree along with it.
      retainContextWhenHidden: true,
    };
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    context: vscode.ExtensionContext,
    handlers: MapHandlers,
  ) {
    MapPanel.current = this;
    this.map = new MapWebview(panel.webview, context, handlers, 'editor');
    panel.onDidDispose(() => {
      this.map.dispose();
      if (MapPanel.current === this) MapPanel.current = undefined;
    });
  }
}
