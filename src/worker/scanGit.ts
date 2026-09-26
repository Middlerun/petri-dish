import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

import type { GitStatus } from '../shared/protocol.js';
import { linkOf, type SymlinkTarget } from './scanFs.js';
import type { ScannedFile } from './tree.js';

export type { ScannedFile };

export interface ScanResult {
  files: ScannedFile[];
  strategy: 'git' | 'fs';
  /** Milliseconds, for the development log and the progress UI. */
  durationMs: number;
}

/** 64 MB — `ls-tree` on a very large monorepo can run to several MB. */
const MAX_BUFFER = 64 * 1024 * 1024;

async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, {
    cwd: root,
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
  });
  return stdout;
}

export async function isGitRepoWithCommits(root: string): Promise<boolean> {
  try {
    await git(root, ['rev-parse', '--verify', 'HEAD']);
    return true;
  } catch {
    return false;
  }
}

/** git's mode for a symbolic link. Its blob content is the path the link names. */
const SYMLINK_MODE = '120000';

/** One committed file, as `ls-tree` describes it. */
interface Committed {
  size: number;
  symlink: boolean;
}

/**
 * Parses `git ls-tree -r -l -z HEAD`.
 *
 * Each NUL-terminated record is `<mode> <type> <object> <size>\t<path>`, where size is
 * space-padded and is `-` for anything that isn't a blob (submodule commits).
 */
function parseLsTree(stdout: string): Map<string, Committed> {
  const out = new Map<string, Committed>();
  for (const record of stdout.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const header = record.slice(0, tab);
    const filePath = record.slice(tab + 1);
    // Split on runs of spaces: size is right-aligned and padded.
    const fields = header.split(/\s+/);
    if (fields.length < 4) continue;
    if (fields[1] !== 'blob') continue; // skip submodule commits
    const size = Number(fields[3]);
    if (!Number.isFinite(size)) continue;
    out.set(filePath, { size, symlink: fields[0] === SYMLINK_MODE });
  }
  return out;
}

function splitNul(stdout: string): string[] {
  return stdout.split('\0').filter((s) => s.length > 0);
}

/** A file as it is on disk: its own size, and what it links to if it is a symbolic link. */
interface OnDisk {
  size: number;
  target?: SymlinkTarget;
}

/** Runs `work` over `paths` with bounded concurrency, dropping whatever it returns null for. */
async function eachPath<T>(
  paths: readonly string[],
  work: (p: string) => Promise<T | null>,
  limit = 16,
): Promise<Map<string, T>> {
  const result = new Map<string, T>();
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, paths.length) }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= paths.length) return;
      const p = paths[i]!;
      const value = await work(p);
      if (value !== null) result.set(p, value);
    }
  });
  await Promise.all(workers);
  return result;
}

/**
 * Sizes the files git reports as changed, since a working-tree edit makes the blob size
 * stale. `lstat`, not `stat`: a symbolic link is a file in its own right to git, and
 * following it would report the target's size instead of the link's.
 */
function statAll(root: string, paths: readonly string[]): Promise<Map<string, OnDisk>> {
  return eachPath(paths, async (p) => {
    const absolute = path.join(root, p);
    try {
      const s = await lstat(absolute);
      if (s.isSymbolicLink()) {
        const target = await linkOf(absolute);
        return target === null ? { size: s.size } : { size: s.size, target };
      }
      return s.isFile() ? { size: s.size } : null;
    } catch {
      return null;
    }
  });
}

/** What each of the committed symbolic links names, read from the working tree. */
function readLinks(root: string, paths: readonly string[]): Promise<Map<string, OnDisk>> {
  return eachPath(paths, async (p) => {
    const target = await linkOf(path.join(root, p));
    return target === null ? null : { size: 0, target };
  });
}

export interface GitChanges {
  /** Every file with an uncommitted change. */
  status: Map<string, GitStatus>;
  /**
   * Committed paths whose file has moved elsewhere. They leave the map rather than show
   * as deleted: the file is still there, at its new path, marked as renamed.
   */
  movedFrom: Set<string>;
}

/**
 * Every file with an uncommitted change, as git reports it against the last commit —
 * staged and unstaged alike, since the map shows what the working tree holds.
 *
 * A file that is both deleted from the index and present on disk (`git rm --cached`) is
 * untracked, so it counts as added: the map shows what is on disk.
 *
 * Renames are whatever git reports, and git only detects one once both halves are
 * staged. Until then — a file moved in the editor, say — git sees a deletion and an
 * unrelated new file, and so does the map, exactly as VSCode's Source Control view does.
 */
export async function gitChanges(root: string): Promise<GitChanges> {
  const [diff, untrackedOut] = await Promise.all([
    git(root, ['diff', '--name-status', '-M', '-z', 'HEAD']),
    git(root, ['ls-files', '-z', '--others', '--exclude-standard']),
  ]);

  const status = new Map<string, GitStatus>();
  const movedFrom = new Set<string>();
  // Records are a status, then one path — or two for a rename or copy, old then new.
  const fields = diff.split('\0');
  for (let i = 0; i < fields.length;) {
    const letter = fields[i]?.[0];
    if (!letter) break;
    if (letter === 'R' || letter === 'C') {
      const from = fields[i + 1]!;
      const to = fields[i + 2]!;
      if (letter === 'R') movedFrom.add(from);
      status.set(to, letter === 'R' ? 'R' : 'A');
      i += 3;
    } else {
      // T is a type change and U an unresolved merge: both are modifications for the map.
      status.set(fields[i + 1]!, letter === 'A' ? 'A' : letter === 'D' ? 'D' : 'M');
      i += 2;
    }
  }
  for (const p of splitNul(untrackedOut)) status.set(p, 'A');
  return { status, movedFrom };
}

/**
 * Enumerates the workspace using git.
 *
 * This is not an optimisation over walking the filesystem — on a repo with nested
 * worktrees or large build caches, a filesystem walk enumerates millions of paths that
 * `.gitignore` already excludes. git applies those rules itself, including nested
 * ignore files, negations and `.git/info/exclude`, and reports blob sizes straight out
 * of the tree object with no stat syscalls at all.
 */
export async function scanGit(root: string): Promise<ScanResult> {
  const started = Date.now();

  const [lsTree, { status: changes, movedFrom }] = await Promise.all([
    git(root, ['ls-tree', '-r', '-l', '-z', 'HEAD']),
    gitChanges(root),
  ]);
  const committed = parseLsTree(lsTree);

  // Working-tree edits make the blob size stale, so every changed file still on disk is
  // stat'd — only the handful git reports, never the whole tree. A symbolic link's target
  // is its blob's content, but reading it from the working tree costs one `readlink`
  // rather than a `git cat-file` per link, and there are only ever a handful of those.
  const onDisk = [...changes].filter(([, status]) => status !== 'D').map(([p]) => p);
  const [sizes, links] = await Promise.all([
    statAll(root, onDisk),
    readLinks(
      root,
      [...committed].filter(([p, info]) => info.symlink && !changes.has(p)).map(([p]) => p),
    ),
  ]);

  const files: ScannedFile[] = [];
  const linkFields = (found: OnDisk | undefined): SymlinkTarget | Record<string, never> =>
    found?.target ?? {};

  for (const [p, info] of committed) {
    if (changes.has(p) || movedFrom.has(p)) continue;
    files.push({ path: p, size: info.size, ...linkFields(links.get(p)) });
  }
  for (const [p, status] of changes) {
    const found = status === 'D' ? undefined : sizes.get(p);
    if (found) {
      files.push({ path: p, size: found.size, status, ...linkFields(found) });
    } else if (committed.has(p)) {
      // Deleted but not yet committed: it keeps its place, at its last committed size,
      // so the gap it leaves is not mistaken for a real one until the deletion lands.
      files.push({ path: p, size: committed.get(p)!.size, status: 'D' });
    }
  }

  return { files, strategy: 'git', durationMs: Date.now() - started };
}
