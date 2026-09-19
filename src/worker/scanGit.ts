import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export interface ScannedFile {
  /** Workspace-relative, POSIX separators. */
  path: string;
  size: number;
}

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

/**
 * Parses `git ls-tree -r -l -z HEAD`.
 *
 * Each NUL-terminated record is `<mode> <type> <object> <size>\t<path>`, where size is
 * space-padded and is `-` for anything that isn't a blob (submodule commits).
 */
function parseLsTree(stdout: string): ScannedFile[] {
  const out: ScannedFile[] = [];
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
    out.push({ path: filePath, size });
  }
  return out;
}

function splitNul(stdout: string): string[] {
  return stdout.split('\0').filter((s) => s.length > 0);
}

/** Stats files with bounded concurrency; missing files resolve to null. */
async function statAll(root: string, paths: string[], limit = 16): Promise<Map<string, number | null>> {
  const result = new Map<string, number | null>();
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, paths.length) }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= paths.length) return;
      const p = paths[i]!;
      try {
        const s = await stat(path.join(root, p));
        result.set(p, s.isFile() ? s.size : null);
      } catch {
        result.set(p, null);
      }
    }
  });
  await Promise.all(workers);
  return result;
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

  const [lsTree, untracked, modified] = await Promise.all([
    git(root, ['ls-tree', '-r', '-l', '-z', 'HEAD']),
    git(root, ['ls-files', '-z', '--others', '--exclude-standard']),
    git(root, ['diff', '--name-only', '-z', 'HEAD']),
  ]);

  const byPath = new Map<string, number>();
  for (const f of parseLsTree(lsTree)) byPath.set(f.path, f.size);

  // Working-tree edits make the blob size stale, and deletions leave a phantom entry.
  // Both are corrected by stat-ing only the handful of paths git reports as changed.
  const needStat = [...new Set([...splitNul(untracked), ...splitNul(modified)])];
  const sizes = await statAll(root, needStat);
  for (const [p, size] of sizes) {
    if (size === null) byPath.delete(p);
    else byPath.set(p, size);
  }

  const files: ScannedFile[] = [];
  for (const [p, size] of byPath) files.push({ path: p, size });

  return { files, strategy: 'git', durationMs: Date.now() - started };
}
