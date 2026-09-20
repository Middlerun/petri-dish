import { excludeMatcher } from './ignoreRules.js';
import { isGitRepoWithCommits, scanGit } from './scanGit.js';
import { scanFs, TooManyFilesError } from './scanFs.js';
import type { ScannedFile } from './tree.js';

export { TooManyFilesError };

export type ScanStrategy = 'auto' | 'git' | 'fs';

export interface ScanOptions {
  strategy: ScanStrategy;
  /** `petriDish.exclude`, in `.gitignore` syntax. */
  exclude: readonly string[];
  maxFiles: number;
  /**
   * False in an untrusted workspace. git reads the repository's own config, and settings
   * such as `core.fsmonitor` or a filter driver name a program for it to run, so a cloned
   * repository could run code the moment it is scanned. Without trust the filesystem walk
   * is used instead; it only reads.
   */
  allowGit: boolean;
  onProgress?: (files: number) => void;
}

export interface ScanOutcome {
  files: ScannedFile[];
  strategy: 'git' | 'fs';
  durationMs: number;
}

/** Enumerates one folder with whichever strategy applies to it. */
export async function scan(root: string, options: ScanOptions): Promise<ScanOutcome> {
  const started = Date.now();
  const exclude = excludeMatcher(options.exclude);

  const useGit = options.allowGit && options.strategy !== 'fs' && (await isGitRepoWithCommits(root));
  if (options.strategy === 'git' && !useGit) {
    throw new Error(
      options.allowGit
        ? 'petriDish.scan.strategy is "git", but this folder is not a git repository with commits.'
        : 'petriDish.scan.strategy is "git", but git is not run in an untrusted workspace.',
    );
  }

  let files: ScannedFile[];
  if (useGit) {
    files = (await scanGit(root)).files;
    if (exclude) files = files.filter((f) => !isExcluded(exclude, f.path));
    if (files.length > options.maxFiles) throw new TooManyFilesError(options.maxFiles);
  } else {
    files = await scanFs(root, { exclude, maxFiles: options.maxFiles, onProgress: options.onProgress });
  }

  return { files, strategy: useGit ? 'git' : 'fs', durationMs: Date.now() - started };
}

/**
 * Whether a file is excluded, either itself or by any directory above it.
 *
 * git reports only files, so a pattern such as `docs/` that names a directory has to be
 * tested against each of the file's ancestors. The filesystem walk never needs this: it
 * tests the directory itself and does not descend.
 */
export function isExcluded(exclude: (path: string, isDir: boolean) => boolean, file: string): boolean {
  let at = file.indexOf('/');
  while (at >= 0) {
    if (exclude(file.slice(0, at), true)) return true;
    at = file.indexOf('/', at + 1);
  }
  return exclude(file, false);
}
