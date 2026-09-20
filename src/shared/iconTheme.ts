/**
 * The Explorer's file icons, read from the active file icon theme.
 *
 * VSCode has no API that hands an extension the icon for a file. File icon themes are a
 * documented JSON format shipped inside the extension that provides them, though, so the
 * host reads that file directly and the map resolves icons the way the Explorer does:
 * an exact file name first, then the longest matching extension, then the file's
 * language, then the theme's default.
 *
 * Icons are drawn on a light page, whatever the editor's theme, so the theme's `light`
 * variants are always used where it has them — they are the ones made for a light
 * background.
 */

export interface IconDefinition {
  /** An image file, as a URI the page can load. */
  iconPath?: string;
  /** A glyph in one of the theme's fonts, as the character itself. */
  fontCharacter?: string;
  fontColor?: string;
  /** Which of the theme's fonts; the first when absent. */
  fontId?: string;
  /** Relative to the font's own size, as CSS: `150%`. */
  fontSize?: string;
  /**
   * The icon's colour, as `#rrggbb`, for tinting the file when it is too small to show
   * its icon: a glyph's own colour, or the dominant colour of an SVG image.
   */
  color?: string;
}

export interface IconFont {
  id: string;
  /** A URI the page can load. */
  src: string;
  /** How large the theme draws its glyphs, relative to the text around them: `150%`. */
  size?: string;
  weight?: string;
  style?: string;
}

export interface IconThemeData {
  fonts: IconFont[];
  definitions: Record<string, IconDefinition>;
  /** The icon for a file nothing else matches. */
  file?: string;
  /** Keys are lower case, without a leading dot: `ts`, `d.ts`. */
  fileExtensions: Record<string, string>;
  /** Keys are lower case. */
  fileNames: Record<string, string>;
  languageIds: Record<string, string>;
  /** A file's language by extension, from the installed languages. Lower case, no dot. */
  languageByExtension: Record<string, string>;
  /** A file's language by exact name, from the installed languages. Lower case. */
  languageByFileName: Record<string, string>;
}

/** The parts of a language contribution that say which files it covers. */
export interface LanguageContribution {
  id: string;
  extensions?: string[];
  filenames?: string[];
}

interface RawAssociations {
  file?: unknown;
  fileExtensions?: unknown;
  fileNames?: unknown;
  languageIds?: unknown;
}

/** Keeps only string-to-string entries, keyed in lower case where the theme's keys are. */
function associations(raw: unknown, lowerKeys: boolean): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  if (typeof raw !== 'object' || raw === null) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') out[lowerKeys ? key.toLowerCase() : key] = value;
  }
  return out;
}

/** Reads the theme's `\E001`-style escapes into the character they name. */
function glyph(raw: string): string {
  const escape = /^\\([0-9a-fA-F]{1,6})$/.exec(raw);
  return escape ? String.fromCodePoint(Number.parseInt(escape[1]!, 16)) : raw;
}

/**
 * Builds what the map needs from a parsed icon theme file and the installed languages.
 *
 * `resolvePath` turns a path relative to the theme file into a URI the page can load, or
 * undefined to leave that image out. Everything is validated, since the theme comes from
 * another extension and is only trusted to be data.
 */
export function buildIconTheme(
  raw: unknown,
  languages: readonly LanguageContribution[],
  resolvePath: (relative: string) => string | undefined,
): IconThemeData | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const theme = raw as RawAssociations & { fonts?: unknown; iconDefinitions?: unknown; light?: unknown };

  const fonts: IconFont[] = [];
  if (Array.isArray(theme.fonts)) {
    for (const font of theme.fonts as unknown[]) {
      if (typeof font !== 'object' || font === null) continue;
      const f = font as { id?: unknown; src?: unknown; size?: unknown; weight?: unknown; style?: unknown };
      const first = Array.isArray(f.src) ? (f.src[0] as { path?: unknown } | undefined) : undefined;
      const src = typeof first?.path === 'string' ? resolvePath(first.path) : undefined;
      if (typeof f.id !== 'string' || !src) continue;
      fonts.push({
        id: f.id,
        src,
        ...(typeof f.size === 'string' ? { size: f.size } : {}),
        ...(typeof f.weight === 'string' ? { weight: f.weight } : {}),
        ...(typeof f.style === 'string' ? { style: f.style } : {}),
      });
    }
  }

  const definitions = Object.create(null) as Record<string, IconDefinition>;
  if (typeof theme.iconDefinitions === 'object' && theme.iconDefinitions !== null) {
    for (const [id, value] of Object.entries(theme.iconDefinitions)) {
      if (typeof value !== 'object' || value === null) continue;
      const d = value as Record<string, unknown>;
      const def: IconDefinition = {};
      if (typeof d.iconPath === 'string') {
        const uri = resolvePath(d.iconPath);
        if (uri) def.iconPath = uri;
      }
      if (typeof d.fontCharacter === 'string') def.fontCharacter = glyph(d.fontCharacter);
      if (typeof d.fontColor === 'string' && /^#[0-9a-f]{3,8}$/i.test(d.fontColor)) {
        def.fontColor = d.fontColor;
        const color = normalizeHex(d.fontColor);
        if (color) def.color = color;
      }
      if (typeof d.fontId === 'string') def.fontId = d.fontId;
      if (typeof d.fontSize === 'string') def.fontSize = d.fontSize;
      if (def.iconPath || def.fontCharacter) definitions[id] = def;
    }
  }

  const light = (
    typeof theme.light === 'object' && theme.light !== null ? theme.light : {}
  ) as RawAssociations;
  const pick = (key: keyof RawAssociations, lowerKeys: boolean): Record<string, string> =>
    Object.assign(
      Object.create(null),
      associations(theme[key], lowerKeys),
      associations(light[key], lowerKeys),
    );
  const fileDefault =
    typeof light.file === 'string' ? light.file : typeof theme.file === 'string' ? theme.file : undefined;

  const languageByExtension = Object.create(null) as Record<string, string>;
  const languageByFileName = Object.create(null) as Record<string, string>;
  for (const language of languages) {
    for (const ext of language.extensions ?? []) {
      if (typeof ext === 'string') languageByExtension[ext.replace(/^\./, '').toLowerCase()] ??= language.id;
    }
    for (const name of language.filenames ?? []) {
      if (typeof name === 'string') languageByFileName[name.toLowerCase()] ??= language.id;
    }
  }

  return {
    fonts,
    definitions,
    ...(fileDefault !== undefined ? { file: fileDefault } : {}),
    fileExtensions: pick('fileExtensions', true),
    fileNames: pick('fileNames', true),
    languageIds: pick('languageIds', false),
    languageByExtension,
    languageByFileName,
  };
}

/**
 * The icon definition id for a file name, resolved as the Explorer does: exact name,
 * then the longest matching extension (`d.ts` before `ts`), then language, then default.
 */
export function resolveIcon(theme: IconThemeData, fileName: string): string | undefined {
  const name = fileName.toLowerCase();
  const byName = own(theme.fileNames, name);
  if (byName) return byName;

  // Every suffix after a dot, longest first, as the Explorer builds them — a leading dot
  // included, so `.eslintrc.json` tries `eslintrc.json` and then `json`.
  for (let at = name.indexOf('.'); at >= 0; at = name.indexOf('.', at + 1)) {
    const byExtension = own(theme.fileExtensions, name.slice(at + 1));
    if (byExtension) return byExtension;
  }

  const language = own(theme.languageByFileName, name) ?? languageOfExtension(theme, name);
  const byLanguage = language ? own(theme.languageIds, language) : undefined;
  return byLanguage ?? theme.file;
}

/**
 * A record's own entry. The tables cross the webview boundary, which gives them an
 * ordinary prototype again, so a file named `constructor` must not find `Object`'s.
 */
function own(record: Record<string, string>, key: string): string | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function languageOfExtension(theme: IconThemeData, name: string): string | undefined {
  for (let at = name.indexOf('.'); at >= 0; at = name.indexOf('.', at + 1)) {
    const language = own(theme.languageByExtension, name.slice(at + 1));
    if (language) return language;
  }
  return undefined;
}

/** `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa` as `#rrggbb`, alpha dropped; undefined for anything else. */
export function normalizeHex(hex: string): string | undefined {
  const m = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(hex.trim());
  if (!m) return undefined;
  const digits = m[1]!.length <= 4 ? m[1]!.replace(/./g, (c) => c + c) : m[1]!;
  return `#${digits.slice(0, 6).toLowerCase()}`;
}

/**
 * The colour that most characterises an SVG icon: the most used fill or stroke colour,
 * preferring saturated ones, since an icon's greys and whites are outlines and highlights
 * rather than the colour a reader associates with it. Undefined if it names no colours —
 * one drawn entirely with gradients by reference, say.
 */
export function dominantSvgColor(svg: string): string | undefined {
  const counts = new Map<string, number>();
  for (const m of svg.matchAll(/(?:fill|stroke|stop-color)\s*[=:]\s*["']?\s*(#[0-9a-f]{3,8})\b/gi)) {
    const color = normalizeHex(m[1]!);
    if (color) counts.set(color, (counts.get(color) ?? 0) + 1);
  }
  let best: string | undefined;
  let bestScore = -1;
  for (const [color, count] of counts) {
    const value = Number.parseInt(color.slice(1), 16);
    const r = (value >> 16) & 0xff;
    const g = (value >> 8) & 0xff;
    const b = value & 0xff;
    // Spread between the strongest and weakest channel: a quick stand-in for saturation.
    const saturation = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
    const score = count * (saturation > 0.15 ? 1 + saturation * 4 : 0.2);
    if (score > bestScore) {
      best = color;
      bestScore = score;
    }
  }
  return best;
}
