import { describe, expect, it } from 'vitest';
import { litForSearch, search } from '../../src/webview/search.js';

const paths = [
  '',
  'apps',
  'apps/web',
  'apps/web/ui',
  'apps/web/ui/Button.tsx',
  'apps/web/ui/IconButton.tsx',
  'apps/web/ui/buttonStyles.ts',
  'packages',
  'packages/appointment',
  'packages/appointment/appointment.service.ts',
  'packages/appointment/appointment.service.test.ts',
  'packages/booking.ts',
];
const names = paths.map((p) => p.split('/').pop()!);
const parent = Int32Array.from(paths, (p) =>
  p === '' ? -1 : paths.indexOf(p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : ''),
);
const found = (query: string): string[] => search(query, names, paths).map((h) => paths[h.node]!);

describe('finding on the map', () => {
  it('ranks an exact name, then a prefix, then a word inside the name, then any substring', () => {
    expect(found('button.tsx')[0]).toBe('apps/web/ui/Button.tsx');
    expect(found('button')).toEqual([
      'apps/web/ui/Button.tsx',
      'apps/web/ui/buttonStyles.ts',
      'apps/web/ui/IconButton.tsx',
    ]);
  });

  it('ignores case', () => {
    expect(found('BUTTON')[0]).toBe('apps/web/ui/Button.tsx');
  });

  it('matches letters in order when nothing contains the query, below any real substring', () => {
    expect(found('apsvc')).toEqual([
      'packages/appointment/appointment.service.ts',
      'packages/appointment/appointment.service.test.ts',
    ]);
    const hits = search('appointment', names, paths);
    expect(paths[hits[0]!.node]).toBe('packages/appointment');
  });

  it('matches the whole path when the query has a slash in it', () => {
    // `IconButton` only has the letters in order, so it comes after the real substrings.
    expect(found('ui/button')).toEqual([
      'apps/web/ui/Button.tsx',
      'apps/web/ui/buttonStyles.ts',
      'apps/web/ui/IconButton.tsx',
    ]);
  });

  it('finds nothing for an empty query, and never the root', () => {
    expect(found('  ')).toEqual([]);
    expect(found('a').includes('')).toBe(false);
  });

  it('keeps the matches and the directories leading to them lit', () => {
    const lit = litForSearch(search('booking', names, paths), parent);
    const litPaths = paths.filter((_, i) => lit[i]);
    expect(litPaths).toEqual(['', 'packages', 'packages/booking.ts']);
  });
});
