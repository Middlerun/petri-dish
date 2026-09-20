/**
 * Paths on the map, across one or several workspace folders.
 *
 * With one folder open, a map path is simply the path relative to that folder, and the
 * map's root is the folder. With several, the map gains a root above them all and each
 * folder becomes a directory beneath it, named after the folder: a map path is then
 * `<folder name>/<path relative to the folder>`, the same form VSCode's own
 * "Copy Relative Path" uses in a multi-root workspace.
 *
 * Everything stored alongside a folder — its styles, and its layout when committed —
 * stays relative to that folder, so the files mean the same thing whether the folder is
 * opened alone or as part of a workspace.
 */

/**
 * The prefix each folder's paths take on the map, given the folders' names in order.
 *
 * A single folder takes no prefix. Several take their names, made safe to use as a path
 * segment and made unique — two folders can share a name, and a workspace file can name a
 * folder anything.
 */
export function folderPrefixes(names: readonly string[]): string[] {
  if (names.length === 1) return [''];
  const used = new Set<string>();
  return names.map((raw) => {
    const base = raw.replace(/[/\\]/g, '-').trim() || 'folder';
    let name = base;
    for (let n = 2; used.has(name) || name === '.' || name === '..'; n++) name = `${base} (${n})`;
    used.add(name);
    return name;
  });
}

export function joinMapPath(prefix: string, relative: string): string {
  if (prefix === '') return relative;
  return relative === '' ? prefix : `${prefix}/${relative}`;
}

/** The part of a map path beneath a folder's prefix, or undefined if it is not beneath it. */
export function underPrefix(prefix: string, mapPath: string): string | undefined {
  if (prefix === '') return mapPath;
  if (mapPath === prefix) return '';
  return mapPath.startsWith(`${prefix}/`) ? mapPath.slice(prefix.length + 1) : undefined;
}
