import { describe, expect, it } from 'vitest';
import { folderPrefixes, joinMapPath, underPrefix } from '../../src/shared/mapPaths.js';

describe('folder prefixes', () => {
  it('gives a lone folder no prefix', () => {
    expect(folderPrefixes(['repo'])).toEqual(['']);
  });

  it('names several folders, keeping names unique and safe as path segments', () => {
    expect(folderPrefixes(['app', 'lib', 'app', 'a/b', '', '..'])).toEqual([
      'app',
      'lib',
      'app (2)',
      'a-b',
      'folder',
      '.. (2)',
    ]);
  });
});

describe('map paths', () => {
  it('join and split around a prefix', () => {
    expect(joinMapPath('', 'src/a.ts')).toBe('src/a.ts');
    expect(joinMapPath('app', 'src/a.ts')).toBe('app/src/a.ts');
    expect(joinMapPath('app', '')).toBe('app');
    expect(underPrefix('app', 'app/src/a.ts')).toBe('src/a.ts');
    expect(underPrefix('app', 'app')).toBe('');
    expect(underPrefix('app', 'apple/a.ts')).toBeUndefined();
    expect(underPrefix('', 'anything')).toBe('anything');
  });
});
