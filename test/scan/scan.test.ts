import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { excludeMatcher } from '../../src/worker/ignoreRules.js';
import { isExcluded, scan, TooManyFilesError, type ScanOptions } from '../../src/worker/scan.js';
import { scanFs } from '../../src/worker/scanFs.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'petri-dish-scan-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Writes a tree of files: keys are relative paths, values are contents. */
async function write(files: Record<string, string>): Promise<void> {
  for (const [relative, text] of Object.entries(files)) {
    const file = path.join(root, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  }
}

function git(...args: string[]): void {
  execFileSync('git', args, {
    cwd: root,
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
}

const fsOnly = { exclude: null, maxFiles: 1e6 };

function options(overrides: Partial<ScanOptions> = {}): ScanOptions {
  return { strategy: 'auto', exclude: [], maxFiles: 1e6, allowGit: true, ...overrides };
}

const paths = (files: { path: string }[]): string[] => files.map((f) => f.path);

describe('filesystem scan', () => {
  it('reports every file with its size, sorted', async () => {
    await write({ 'b.ts': 'bb', 'a/x.ts': 'x', 'a/deep/y.ts': 'yyyy' });
    const files = await scanFs(root, fsOnly);
    expect(files).toEqual([
      { path: 'a/deep/y.ts', size: 4 },
      { path: 'a/x.ts', size: 1 },
      { path: 'b.ts', size: 2 },
    ]);
  });

  it('honours nested .gitignore files, including negations', async () => {
    await write({
      '.gitignore': '*.log\nbuild/\n',
      'keep.ts': '',
      'debug.log': '',
      'build/out.js': '',
      'pkg/.gitignore': '!important.log\n*.tmp\n',
      'pkg/important.log': '',
      'pkg/other.log': '',
      'pkg/scratch.tmp': '',
      'pkg/src/a.ts': '',
      'pkg/src/b.tmp': '',
    });
    const found = paths(await scanFs(root, fsOnly));
    expect(found).toEqual(['.gitignore', 'keep.ts', 'pkg/.gitignore', 'pkg/important.log', 'pkg/src/a.ts']);
  });

  it('applies a pattern anchored to a nested ignore file relative to that file', async () => {
    await write({ 'pkg/.gitignore': '/dist\n', 'pkg/dist/x.js': '', 'dist/y.js': '' });
    expect(paths(await scanFs(root, fsOnly))).toEqual(['dist/y.js', 'pkg/.gitignore']);
  });

  it('never enters .git, and reads .git/info/exclude', async () => {
    await write({ '.git/HEAD': 'ref', '.git/info/exclude': 'secret.txt\n', 'secret.txt': '', 'a.ts': '' });
    expect(paths(await scanFs(root, fsOnly))).toEqual(['a.ts']);
  });

  it('records symbolic links without following them, so a cycle is harmless', async () => {
    await write({ 'dir/a.ts': 'aaa' });
    await symlink('..', path.join(root, 'dir', 'loop'));
    const files = await scanFs(root, fsOnly);
    expect(paths(files)).toEqual(['dir/a.ts', 'dir/loop']);
  });

  it('handles unicode and very long names', async () => {
    const long = 'n'.repeat(200);
    await write({ 'ünïcødé/文件.ts': 'x', [`${long}.ts`]: 'y' });
    expect(paths(await scanFs(root, fsOnly)).sort()).toEqual([`${long}.ts`, 'ünïcødé/文件.ts'].sort());
  });

  it('applies user excludes on top, and they cannot be re-included', async () => {
    await write({ 'docs/a.md': '', 'src/a.ts': '', 'src/b.snap': '', 'src/.gitignore': '!*.snap\n' });
    const exclude = excludeMatcher(['docs/', '*.snap']);
    expect(paths(await scanFs(root, { ...fsOnly, exclude }))).toEqual(['src/.gitignore', 'src/a.ts']);
  });

  it('stops once it passes maxFiles', async () => {
    await write(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}.ts`, ''])));
    await expect(scanFs(root, { ...fsOnly, maxFiles: 10 })).rejects.toBeInstanceOf(TooManyFilesError);
  });
});

describe('strategy', () => {
  it('uses git in a repository with commits, and the walk otherwise', async () => {
    await write({ 'a.ts': 'a' });
    expect((await scan(root, options())).strategy).toBe('fs');
    git('init', '-q');
    expect((await scan(root, options())).strategy).toBe('fs'); // no commits yet
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    expect((await scan(root, options())).strategy).toBe('git');
  });

  it('never runs git when the workspace is untrusted', async () => {
    await write({ 'a.ts': 'a' });
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    expect((await scan(root, options({ allowGit: false }))).strategy).toBe('fs');
    await expect(scan(root, options({ allowGit: false, strategy: 'git' }))).rejects.toThrow(/untrusted/);
  });

  it('git and the walk agree on the same repository', async () => {
    await write({
      '.gitignore': 'node_modules/\n*.log\n',
      'src/a.ts': 'aaaa',
      'src/nested/b.ts': 'bb',
      'node_modules/dep/index.js': 'x',
      'x.log': '',
      'README.md': 'hello',
    });
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    await write({ 'untracked.ts': 'u', 'src/a.ts': 'modified!' });

    const viaGit = await scan(root, options({ strategy: 'git' }));
    const viaFs = await scan(root, options({ strategy: 'fs' }));
    // Only git knows what changed; the walk reports the same files at the same sizes.
    const bare = viaGit.files.map(({ path, size }) => ({ path, size }));
    expect(viaFs.files).toEqual(bare.sort((a, b) => (a.path < b.path ? -1 : 1)));
  });

  it('applies user excludes and maxFiles to git scans too', async () => {
    await write({ 'docs/guide/a.md': '', 'src/a.ts': '', 'src/b.ts': '' });
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    const { files } = await scan(root, options({ exclude: ['docs/', '', '# comment'] }));
    expect(paths(files).sort()).toEqual(['src/a.ts', 'src/b.ts']);
    await expect(scan(root, options({ maxFiles: 2 }))).rejects.toBeInstanceOf(TooManyFilesError);
  });
});

describe('git status', () => {
  it('marks added, modified and deleted files, and keeps a deleted file at its committed size', async () => {
    await write({ 'keep.ts': 'k', 'edit.ts': 'before', 'gone.ts': 'twelve bytes', 'staged-gone.ts': 'x' });
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'init');

    await write({ 'edit.ts': 'after, and longer', 'new.ts': 'n', 'staged-new.ts': 'sn' });
    await rm(path.join(root, 'gone.ts'));
    git('add', 'staged-new.ts');
    git('rm', '-q', 'staged-gone.ts');

    const { files } = await scan(root, options());
    const byPath = Object.fromEntries(files.map((f) => [f.path, f]));
    expect(byPath['keep.ts']).toEqual({ path: 'keep.ts', size: 1 });
    expect(byPath['edit.ts']).toEqual({ path: 'edit.ts', size: 17, status: 'M' });
    expect(byPath['new.ts']).toEqual({ path: 'new.ts', size: 1, status: 'A' });
    expect(byPath['staged-new.ts']).toEqual({ path: 'staged-new.ts', size: 2, status: 'A' });
    expect(byPath['gone.ts']).toEqual({ path: 'gone.ts', size: 12, status: 'D' });
    expect(byPath['staged-gone.ts']).toEqual({ path: 'staged-gone.ts', size: 1, status: 'D' });
  });

  it('drops a deleted file once the deletion is committed', async () => {
    await write({ 'keep.ts': 'k', 'gone.ts': 'g' });
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    git('rm', '-q', 'gone.ts');
    git('commit', '-q', '-m', 'delete');
    expect((await scan(root, options())).files).toEqual([{ path: 'keep.ts', size: 1 }]);
  });
});

describe('renames', () => {
  async function committed(files: Record<string, string>): Promise<void> {
    await write(files);
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
  }

  const changed = async (): Promise<Array<[string, string | undefined]>> =>
    (await scan(root, options())).files
      .filter((f) => f.status)
      .map((f): [string, string | undefined] => [f.path, f.status])
      .sort();

  it('show a staged rename only at its new path, even after an edit', async () => {
    // git measures similarity by lines, so the file needs enough of them to survive one.
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i} of the file`);
    await committed({ 'old.ts': lines.join('\n'), 'other.ts': 'o' });
    git('mv', 'old.ts', 'new.ts');
    await write({ 'new.ts': [...lines.slice(0, 9), 'an edited last line'].join('\n') });
    git('add', 'new.ts');
    expect(await changed()).toEqual([['new.ts', 'R']]);
    expect(paths((await scan(root, options())).files).sort()).toEqual(['new.ts', 'other.ts']);
  });

  it('show an unstaged move as git does, as a deletion and an addition', async () => {
    await committed({ 'src/old.ts': 'content' });
    await mkdir(path.join(root, 'lib'));
    await rename(path.join(root, 'src/old.ts'), path.join(root, 'lib/new.ts'));
    expect(await changed()).toEqual([
      ['lib/new.ts', 'A'],
      ['src/old.ts', 'D'],
    ]);
  });
});

describe('symbolic links', () => {
  it('are recorded by the walk with the target they name and where it resolves to', async () => {
    await write({ 'src/real.ts': 'aaa' });
    await symlink('src/real.ts', path.join(root, 'here.ts'));
    await symlink('../real.ts', path.join(root, 'src/deep-up.ts'));
    await symlink('nowhere.ts', path.join(root, 'broken.ts'));

    const byPath = Object.fromEntries((await scanFs(root, fsOnly)).map((f) => [f.path, f]));
    expect(byPath['here.ts']!.link).toBe('src/real.ts');
    expect(byPath['here.ts']!.linkResolved).toBe(path.join(root, 'src/real.ts'));
    // Resolved against the link's own directory, not the workspace root.
    expect(byPath['src/deep-up.ts']!.linkResolved).toBe(path.join(root, 'real.ts'));
    // A link to nothing is still a link, and still says what it names.
    expect(byPath['broken.ts']!.link).toBe('nowhere.ts');
    expect(byPath['src/real.ts']!.link).toBeUndefined();
  });

  it('are recorded by the git scan, committed or not', async () => {
    await write({ 'real.ts': 'aaa' });
    await symlink('real.ts', path.join(root, 'committed.ts'));
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    await symlink('real.ts', path.join(root, 'untracked.ts'));

    const byPath = Object.fromEntries((await scan(root, options())).files.map((f) => [f.path, f]));
    expect(byPath['committed.ts']!.link).toBe('real.ts');
    expect(byPath['committed.ts']!.linkResolved).toBe(path.join(root, 'real.ts'));
    // An untracked link is sized by `lstat`, so it is the link's own length, not the
    // target's: following it would report the file at the other end.
    expect(byPath['untracked.ts']).toEqual({
      path: 'untracked.ts',
      size: 'real.ts'.length,
      status: 'A',
      link: 'real.ts',
      linkResolved: path.join(root, 'real.ts'),
    });
    expect(byPath['real.ts']!.link).toBeUndefined();
  });
});

describe('exclude patterns', () => {
  it('match a file through any of its ancestors', () => {
    const exclude = excludeMatcher(['generated/', '/top.ts', '**/*.min.js'])!;
    expect(isExcluded(exclude, 'a/generated/x.ts')).toBe(true);
    expect(isExcluded(exclude, 'top.ts')).toBe(true);
    expect(isExcluded(exclude, 'sub/top.ts')).toBe(false);
    expect(isExcluded(exclude, 'a/b/c.min.js')).toBe(true);
    expect(isExcluded(exclude, 'a/b/c.js')).toBe(false);
  });

  it('are absent when there are none', () => {
    expect(excludeMatcher([])).toBeNull();
    expect(excludeMatcher(['  ', '# only a comment'])).toBeNull();
  });
});
