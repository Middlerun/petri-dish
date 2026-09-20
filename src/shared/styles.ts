import { PATTERNS, SHAPES, patternId, shapeId, type Pattern, type Shape } from './shapes.js';

/**
 * Per-directory styling, and stars, as stored in `.petri-dish/styles.json`.
 *
 * That file is repository content, which means it arrives with any clone and should be
 * treated as untrusted input. Everything read from it is validated field by field and
 * anything unrecognised is dropped rather than rejected wholesale — a single bad entry
 * from a teammate's newer version should cost that entry, not everyone's styling.
 * Nothing from it is ever interpolated into markup or CSS; colours are only accepted as
 * `#rrggbb`.
 */

export interface NodeStyle {
  shape?: Shape;
  /** `#rrggbb`, lower case. */
  color?: string;
  pattern?: Pattern;
  /** Size of the texture relative to its default; larger is coarser. */
  patternScale?: number;
  /**
   * Keeps the name on screen at every zoom level. The one property a file can have as
   * well as a directory: it marks a place rather than changing how anything looks.
   */
  star?: true;
}

export interface StyleSheet {
  /** Workspace-relative POSIX path to style. The root is the empty string. */
  styles: Map<string, NodeStyle>;
}

/** Plain-object form, for JSON and for crossing the webview boundary. */
export type StyleRecord = Record<string, NodeStyle>;

export const STYLES_FILE_VERSION = 1;
export const PATTERN_SCALE_MIN = 0.25;
export const PATTERN_SCALE_MAX = 4;
/** Generous for any real repository; a ceiling so a hostile file cannot balloon memory. */
export const MAX_STYLED_PATHS = 10_000;
const MAX_PATH_LENGTH = 1024;
const COLOR = /^#[0-9a-f]{6}$/i;

export function emptyStyleSheet(): StyleSheet {
  return { styles: new Map() };
}

export function isValidStylePath(path: unknown): path is string {
  if (typeof path !== 'string') return false;
  if (path === '') return true;
  if (path.length > MAX_PATH_LENGTH) return false;
  if (path.startsWith('/') || path.endsWith('/') || path.includes('\\')) return false;
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/** Returns only the fields that are valid, or null if none are. */
export function validateNodeStyle(raw: unknown): NodeStyle | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const style: NodeStyle = {};

  if (typeof source.shape === 'string' && (SHAPES as readonly string[]).includes(source.shape)) {
    style.shape = source.shape as Shape;
  }
  if (typeof source.color === 'string' && COLOR.test(source.color)) {
    style.color = source.color.toLowerCase();
  }
  if (typeof source.pattern === 'string' && (PATTERNS as readonly string[]).includes(source.pattern)) {
    style.pattern = source.pattern as Pattern;
  }
  if (typeof source.patternScale === 'number' && Number.isFinite(source.patternScale)) {
    style.patternScale = Math.min(PATTERN_SCALE_MAX, Math.max(PATTERN_SCALE_MIN, source.patternScale));
  }
  if (source.star === true) style.star = true;

  return Object.keys(style).length > 0 ? style : null;
}

/**
 * Removes properties set to their defaults, or returns null if nothing is left.
 *
 * With nothing inherited, "circle" or "solid" means exactly the same as leaving the
 * property unset, and a texture size does nothing without a texture, so storing them
 * would only add lines to the file that change nothing.
 */
export function normalizeStyle(style: NodeStyle): NodeStyle | null {
  const next: NodeStyle = { ...style };
  if (next.shape === 'circle') delete next.shape;
  if (next.pattern === 'solid') delete next.pattern;
  if (next.pattern === undefined || next.patternScale === 1) delete next.patternScale;
  return Object.keys(next).length > 0 ? next : null;
}

/** Validated and stripped of defaults: exactly what should be stored for a path. */
export function storableStyle(raw: unknown): NodeStyle | null {
  const valid = validateNodeStyle(raw);
  return valid ? normalizeStyle(valid) : null;
}

/** Builds a sheet from untrusted input, counting what had to be discarded. */
export function styleSheetFromRecord(raw: unknown): { sheet: StyleSheet; dropped: number } {
  const sheet = emptyStyleSheet();
  let dropped = 0;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { sheet, dropped };

  for (const [path, value] of Object.entries(raw as Record<string, unknown>)) {
    if (sheet.styles.size >= MAX_STYLED_PATHS) {
      dropped++;
      continue;
    }
    const valid = isValidStylePath(path) ? validateNodeStyle(value) : null;
    if (!valid) {
      dropped++;
      continue;
    }
    // An entry of nothing but defaults is redundant, not wrong, so it goes without a
    // warning.
    const style = normalizeStyle(valid);
    if (style) sheet.styles.set(path, style);
  }
  return { sheet, dropped };
}

/**
 * Null-prototype object, so no path — not even `__proto__` — can reach anything but its
 * own entry when the record is built or read.
 */
export function styleSheetToRecord(sheet: StyleSheet): StyleRecord {
  const record = Object.create(null) as StyleRecord;
  for (const path of [...sheet.styles.keys()].sort()) record[path] = { ...sheet.styles.get(path)! };
  return record;
}

export function parseStylesFile(json: string): { sheet: StyleSheet; dropped: number } {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { sheet: emptyStyleSheet(), dropped: 0 };
  }
  if (typeof raw !== 'object' || raw === null) return { sheet: emptyStyleSheet(), dropped: 0 };
  const file = raw as { version?: unknown; styles?: unknown };
  if (file.version !== STYLES_FILE_VERSION) return { sheet: emptyStyleSheet(), dropped: 0 };
  return styleSheetFromRecord(file.styles);
}

/** Sorted keys in a fixed field order, so the file diffs cleanly when committed. */
export function serializeStylesFile(sheet: StyleSheet): string {
  const styles = Object.create(null) as Record<string, NodeStyle>;
  for (const path of [...sheet.styles.keys()].sort()) {
    const s = sheet.styles.get(path)!;
    const ordered: NodeStyle = {};
    if (s.shape !== undefined) ordered.shape = s.shape;
    if (s.color !== undefined) ordered.color = s.color;
    if (s.pattern !== undefined) ordered.pattern = s.pattern;
    if (s.patternScale !== undefined) ordered.patternScale = s.patternScale;
    if (s.star) ordered.star = true;
    styles[path] = ordered;
  }
  return `${JSON.stringify({ version: STYLES_FILE_VERSION, styles }, null, 2)}\n`;
}

/** The nodes of a tree, as the resolver needs to see them. */
export interface StyleTarget {
  count: number;
  /** Parent id; parents must come before their children. */
  parent(i: number): number;
  isDir(i: number): boolean;
  path(i: number): string;
}

export interface ResolvedStyles {
  shape: Uint8Array;
  pattern: Uint8Array;
  patternScale: Float32Array;
  /** Requested fill, or null for the default palette. */
  color: Array<string | null>;
  /** 1 for a starred node, file or directory. */
  star: Uint8Array;
}

/**
 * Works out every node's style.
 *
 * A style applies to exactly the directory it is set on. Nothing cascades: a directory
 * that is not styled looks the same whatever its parent looks like, which keeps what a
 * style does predictable and local. Files are never styled; they keep the colour of
 * their type, which is the most useful thing a file's colour can say. Either can be
 * starred.
 */
export function resolveStyles(target: StyleTarget, sheet: StyleSheet): ResolvedStyles {
  const n = target.count;
  const resolved: ResolvedStyles = {
    shape: new Uint8Array(n),
    pattern: new Uint8Array(n),
    patternScale: new Float32Array(n).fill(1),
    color: new Array<string | null>(n).fill(null),
    star: new Uint8Array(n),
  };
  if (sheet.styles.size === 0) return resolved;

  for (let i = 0; i < n; i++) {
    const style = sheet.styles.get(target.path(i));
    if (!style) continue;
    if (style.star) resolved.star[i] = 1;
    if (!target.isDir(i)) continue;
    if (style.shape) resolved.shape[i] = shapeId(style.shape);
    if (style.pattern) resolved.pattern[i] = patternId(style.pattern);
    if (style.patternScale !== undefined) resolved.patternScale[i] = style.patternScale;
    if (style.color) resolved.color[i] = style.color;
  }
  return resolved;
}
