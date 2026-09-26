import { lstat, readFile, readdir, readlink, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { isIgnored, ruleSet, type RuleSet } from './ignoreRules.js';
import type { ScannedFile } from './tree.js';

export interface FsScanOptions {
  /** Hard excludes from `petriDish.exclude`, applied on top of the ignore files. */
  exclude: ((path: string, isDir: boolean) => boolean) | null;
  /** The walk stops, and the scan fails, once it has found more files than this. */
  maxFiles: number;
  /** Called with the running file count, at most every few hundred files. */
  onProgress?: ((files: number) => void) | undefined;
}

/** Thrown when a scan finds more files than `petriDish.maxFiles` allows. */
export class TooManyFilesError extends Error {
  constructor(readonly limit: number) {
    super(`More than ${limit.toLocaleString()} files`);
    this.name = 'TooManyFilesError';
  }
}

/** Directories read at once. Each is one `readdir` plus a `stat` per file inside it. */
const CONCURRENCY = 16;

/**
 * Enumerates the workspace by walking the filesystem, for folders git cannot describe:
 * not a repository, a repository with no commits yet, or a workspace not yet trusted
 * (running git there could execute code from the repository's own config).
 *
 * It honours `.gitignore` files the way git does — nested files, negations, and
 * `.git/info/exclude` — and prunes ignored directories *during* the walk rather than
 * filtering afterwards. That is what makes it usable at all: on a repository with a
 * `node_modules` or a build cache, the ignored part is often a hundred times the rest,
 * and walking it just to throw it away takes minutes.
 *
 * Symbolic links are recorded as files at their own size and never followed, which
 * matches what git tracks and rules out cycles. Each one keeps the target it names, so
 * the map can mark it and, when the target is on the map too, go there instead of opening
 * the link.
 */
export async function scanFs(root: string, options: FsScanOptions): Promise<ScannedFile[]> {
  const files: ScannedFile[] = [];
  const base: RuleSet[] = [];
  const infoExclude = await readText(path.join(root, '.git', 'info', 'exclude'));
  if (infoExclude !== null) base.push(ruleSet('', infoExclude));

  const queue: Array<{ dir: string; stack: RuleSet[] }> = [{ dir: '', stack: base }];
  let active = 0;
  let failure: unknown = null;
  let reported = 0;

  const visit = async (dir: string, inherited: RuleSet[]): Promise<void> => {
    const absolute = path.join(root, dir);
    let entries;
    try {
      entries = await readdir(absolute, { withFileTypes: true });
    } catch {
      return; // Unreadable or vanished mid-walk: skip it, as git would.
    }

    // This directory's own ignore file applies to everything in it, so it is read before
    // any entry is tested.
    let stack = inherited;
    if (entries.some((e) => e.name === '.gitignore' && e.isFile())) {
      const text = await readText(path.join(absolute, '.gitignore'));
      if (text !== null) stack = [...inherited, ruleSet(dir, text)];
    }

    for (const entry of entries) {
      if (entry.name === '.git') continue; // A directory, or a file in a worktree.
      const relative = dir === '' ? entry.name : `${dir}/${entry.name}`;
      const isDir = entry.isDirectory();
      if (!isDir && !entry.isFile() && !entry.isSymbolicLink()) continue; // sockets, fifos
      if (isIgnored(stack, relative, isDir)) continue;
      if (options.exclude?.(relative, isDir)) continue;

      if (isDir) {
        queue.push({ dir: relative, stack });
        continue;
      }
      try {
        const absolutePath = path.join(root, relative);
        if (entry.isSymbolicLink()) {
          const info = await lstat(absolutePath);
          files.push({ path: relative, size: info.size, ...((await linkOf(absolutePath)) ?? {}) });
        } else {
          const info = await stat(absolutePath);
          files.push({ path: relative, size: info.size });
        }
      } catch {
        continue;
      }
      if (files.length > options.maxFiles) throw new TooManyFilesError(options.maxFiles);
      if (files.length - reported >= 500) {
        reported = files.length;
        options.onProgress?.(files.length);
      }
    }
  };

  // A pool of workers draining a shared queue of directories. The queue only grows while
  // a directory is being read, so a worker finding it empty waits for the others before
  // concluding the walk is done.
  await new Promise<void>((resolve, reject) => {
    const pump = (): void => {
      if (failure !== null) return;
      while (active < CONCURRENCY && queue.length > 0) {
        const { dir, stack } = queue.pop()!;
        active++;
        visit(dir, stack).then(
          () => {
            active--;
            pump();
          },
          (err: unknown) => {
            failure = err;
            reject(err);
          },
        );
      }
      if (active === 0 && queue.length === 0) resolve();
    };
    pump();
  });

  // The walk finishes in whatever order the disk answers. Sorting makes the result, and
  // therefore a cold-start layout, the same on every run.
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

/** Where a symbolic link points: the two `ScannedFile` fields, always set together. */
export interface SymlinkTarget {
  link: string;
  linkResolved: string;
}

/**
 * What a symbolic link names, and where that resolves to, or null if it cannot be read.
 * Nothing is stat'd: a link to something that does not exist is still a link, and says so.
 */
export async function linkOf(absolute: string): Promise<SymlinkTarget | null> {
  try {
    const target = await readlink(absolute);
    return { link: target, linkResolved: path.resolve(path.dirname(absolute), target) };
  } catch {
    return null; // Unreadable: it stays an ordinary file on the map.
  }
}

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return null;
  }
}
