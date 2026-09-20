import * as vscode from 'vscode';
import {
  buildIconTheme,
  dominantSvgColor,
  type IconThemeData,
  type LanguageContribution,
} from '../shared/iconTheme.js';

/** The theme VSCode uses when `workbench.iconTheme` is not set. */
const DEFAULT_ICON_THEME = 'vs-seti';

export interface LoadedIconTheme {
  /** Image and font locations are `file:` URIs; each map converts them for its own page. */
  data: IconThemeData;
  /** The providing extension's folder, which a map must be allowed to load from. */
  root: vscode.Uri;
}

interface ThemeContribution {
  id?: unknown;
  path?: unknown;
}

/** The active icon theme's contribution, and the extension it comes from. Null when icons are off. */
function findIconTheme(): { extension: vscode.Extension<unknown>; path: string } | null {
  const id = vscode.workspace
    .getConfiguration('workbench')
    .get<string | null>('iconTheme', DEFAULT_ICON_THEME);
  if (!id) return null;
  for (const extension of vscode.extensions.all) {
    const themes = (extension.packageJSON as { contributes?: { iconThemes?: unknown } })?.contributes
      ?.iconThemes;
    if (!Array.isArray(themes)) continue;
    for (const theme of themes as ThemeContribution[]) {
      if (theme?.id === id && typeof theme.path === 'string') return { extension, path: theme.path };
    }
  }
  return null;
}

/**
 * The folder a map needs to be allowed to load icons from, found without reading
 * anything, so it can go into the webview's options when the webview is created.
 */
export function iconThemeRoot(): vscode.Uri | undefined {
  return findIconTheme()?.extension.extensionUri;
}

/** Every installed language's file associations, which decide a file's language. */
function languages(): LanguageContribution[] {
  const out: LanguageContribution[] = [];
  for (const extension of vscode.extensions.all) {
    const contributed = (extension.packageJSON as { contributes?: { languages?: unknown } })?.contributes
      ?.languages;
    if (!Array.isArray(contributed)) continue;
    for (const language of contributed as Array<Record<string, unknown>>) {
      if (typeof language?.id !== 'string') continue;
      out.push({
        id: language.id,
        ...(Array.isArray(language.extensions) ? { extensions: language.extensions as string[] } : {}),
        ...(Array.isArray(language.filenames) ? { filenames: language.filenames as string[] } : {}),
      });
    }
  }
  return out;
}

/**
 * Reads the active file icon theme, as the Explorer would use it.
 *
 * Null when icons are turned off, when the theme cannot be found or read, or when it is
 * not the kind of file expected — the map then simply draws pages without icons.
 */
export async function loadIconTheme(): Promise<LoadedIconTheme | null> {
  const found = findIconTheme();
  if (!found) return null;
  const root = found.extension.extensionUri;
  const file = vscode.Uri.joinPath(root, found.path);
  const dir = vscode.Uri.joinPath(file, '..');

  let raw: unknown;
  try {
    raw = parseJsonc(new TextDecoder().decode(await vscode.workspace.fs.readFile(file)));
  } catch {
    return null;
  }

  const data = buildIconTheme(raw, languages(), (relative) => {
    const uri = vscode.Uri.joinPath(dir, relative);
    // Only files inside the theme's own extension; nothing it names elsewhere is loaded.
    return uri.path.startsWith(`${root.path}/`) ? uri.toString() : undefined;
  });
  if (!data) return null;
  await colorSvgIcons(data);
  return { data, root };
}

/**
 * Gives image icons a colour, as glyph icons already have, by reading each SVG's dominant
 * colour. Read here rather than in the page, where a canvas drawn with an image from
 * another origin cannot be read back. Images that are not SVG, or cannot be read, are
 * left without one, and their files keep the map's own colour for their extension.
 */
async function colorSvgIcons(data: IconThemeData): Promise<void> {
  const pending = Object.values(data.definitions).filter(
    (def) => def.iconPath && !def.color && /\.svg$/i.test(def.iconPath),
  );
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < pending.length) {
      const def = pending[cursor++]!;
      try {
        const text = new TextDecoder().decode(
          await vscode.workspace.fs.readFile(vscode.Uri.parse(def.iconPath!)),
        );
        const color = dominantSvgColor(text);
        if (color) def.color = color;
      } catch {
        /* unreadable: no colour */
      }
    }
  };
  await Promise.all(Array.from({ length: 16 }, worker));
}

/** Fires when the icon theme, or anything that could change which icons apply, changes. */
export function onIconThemeChanged(listener: () => void): vscode.Disposable {
  return vscode.Disposable.from(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('workbench.iconTheme')) listener();
    }),
    // A newly installed extension can provide the theme, or a language that changes which
    // icon a file gets.
    vscode.extensions.onDidChange(listener),
  );
}

/**
 * JSON with comments and trailing commas, as VSCode allows in theme files. Comments are
 * removed outside strings only, so a URL in a string survives.
 */
function parseJsonc(text: string): unknown {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
      out += text.slice(start, i + 1);
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2);
      if (i < 0) break;
      i++;
    } else if (c === ',' && /^\s*[}\]]/.test(text.slice(i + 1, i + 64))) {
      // A trailing comma: dropped. Only checked outside strings, like the comments.
    } else {
      out += c;
    }
  }
  return JSON.parse(out);
}
