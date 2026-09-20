import { describe, expect, it } from 'vitest';
import {
  emptyStyleSheet,
  parseStylesFile,
  resolveStyles,
  serializeStylesFile,
  styleSheetFromRecord,
  storableStyle,
  styleSheetToRecord,
  type StyleSheet,
  type StyleTarget,
} from '../../src/shared/styles.js';
import { patternId, shapeId } from '../../src/shared/shapes.js';

describe('validation', () => {
  it('keeps good fields and drops bad ones, entry by entry', () => {
    const { sheet, dropped } = styleSheetFromRecord({
      apps: { shape: 'hexagon', color: '#AABBCC', pattern: 'nope', patternScale: 99, inherit: true },
      'bad/../path': { shape: 'circle' },
      '/absolute': { shape: 'circle' },
      empty: { shape: 'dodecahedron' },
      packages: 'not an object',
    });
    // The texture size is dropped too: it does nothing without a valid texture.
    expect(sheet.styles.get('apps')).toEqual({ shape: 'hexagon', color: '#aabbcc' });
    expect(sheet.styles.size).toBe(1);
    expect(dropped).toBe(4);
  });

  it('does not store defaults', () => {
    expect(storableStyle({ shape: 'circle', color: '#112233' })).toEqual({ color: '#112233' });
    expect(storableStyle({ pattern: 'solid', color: '#112233' })).toEqual({ color: '#112233' });
    expect(storableStyle({ pattern: 'dots', patternScale: 1 })).toEqual({ pattern: 'dots' });
    expect(storableStyle({ pattern: 'dots', patternScale: 2 })).toEqual({ pattern: 'dots', patternScale: 2 });
    expect(storableStyle({ patternScale: 2 })).toBeNull();
  });

  it('quietly drops an entry of nothing but defaults, without counting it as bad', () => {
    const { sheet, dropped } = styleSheetFromRecord({ apps: { shape: 'circle', pattern: 'solid' } });
    expect(sheet.styles.size).toBe(0);
    expect(dropped).toBe(0);
  });

  it('only accepts colours as plain hex', () => {
    for (const color of ['red', 'url(x)', '#fff', '#12345g', 'expression(alert(1))']) {
      expect(styleSheetFromRecord({ a: { color } }).sheet.styles.size).toBe(0);
    }
  });

  it('cannot be used to reach the prototype', () => {
    const { sheet } = styleSheetFromRecord(
      JSON.parse('{"__proto__": {"shape": "octagon"}, "a/__proto__": {"shape": "octagon"}}'),
    );
    const record = styleSheetToRecord(sheet);
    expect(Object.getPrototypeOf(record)).toBeNull();
    expect(({} as Record<string, unknown>).shape).toBeUndefined();
  });

  it('ignores a file from a different format version rather than guessing', () => {
    expect(parseStylesFile('{"version": 2, "styles": {"a": {"shape": "octagon"}}}').sheet.styles.size).toBe(
      0,
    );
    expect(parseStylesFile('not json').sheet.styles.size).toBe(0);
  });

  it('round-trips through the file format with sorted keys', () => {
    const { sheet } = styleSheetFromRecord({
      zeta: { pattern: 'dots', shape: 'pentagon' },
      alpha: { color: '#112233' },
    });
    const text = serializeStylesFile(sheet);
    expect(text.indexOf('alpha')).toBeLessThan(text.indexOf('zeta'));
    expect(text.indexOf('"shape"')).toBeLessThan(text.indexOf('"pattern"'));
    expect(parseStylesFile(text).sheet.styles).toEqual(sheet.styles);
  });
});

/** root/ a/ a/b/ a/b/c/ a/b/file.ts */
function tree(): StyleTarget {
  const nodes = [
    { path: '', parent: -1, dir: true },
    { path: 'a', parent: 0, dir: true },
    { path: 'a/b', parent: 1, dir: true },
    { path: 'a/b/c', parent: 2, dir: true },
    { path: 'a/b/file.ts', parent: 2, dir: false },
  ];
  return {
    count: nodes.length,
    parent: (i) => nodes[i]!.parent,
    isDir: (i) => nodes[i]!.dir,
    path: (i) => nodes[i]!.path,
  };
}

function sheetOf(record: Record<string, unknown>): StyleSheet {
  return styleSheetFromRecord(record).sheet;
}

describe('stars', () => {
  it('accept only true, and are stored beside a style without changing it', () => {
    expect(storableStyle({ star: true })).toEqual({ star: true });
    expect(storableStyle({ star: false })).toBeNull();
    expect(storableStyle({ star: 'yes' })).toBeNull();
    expect(storableStyle({ star: true, shape: 'circle', pattern: 'solid' })).toEqual({ star: true });
  });

  it('round-trip through the file format', () => {
    const sheet: StyleSheet = emptyStyleSheet();
    sheet.styles.set('src/index.ts', { star: true });
    sheet.styles.set('src', { shape: 'hexagon', star: true });
    const text = serializeStylesFile(sheet);
    expect(text).toContain('"src": {\n      "shape": "hexagon",\n      "star": true\n    }');
    expect(parseStylesFile(text).sheet.styles).toEqual(sheet.styles);
  });
});

describe('resolution', () => {
  it('styles exactly the directory the style is set on', () => {
    const r = resolveStyles(
      tree(),
      sheetOf({ 'a/b': { shape: 'hexagon', color: '#112233', pattern: 'dots' } }),
    );
    expect(r.shape[2]).toBe(shapeId('hexagon'));
    expect(r.color[2]).toBe('#112233');
    expect(r.pattern[2]).toBe(patternId('dots'));
  });

  it('does not cascade to subdirectories', () => {
    const r = resolveStyles(tree(), sheetOf({ a: { shape: 'hexagon', color: '#112233', pattern: 'dots' } }));
    expect(r.shape[2]).toBe(0);
    expect(r.color[2]).toBeNull();
    expect(r.pattern[3]).toBe(0);
  });

  it('never styles files', () => {
    const r = resolveStyles(tree(), sheetOf({ 'a/b/file.ts': { shape: 'octagon', color: '#112233' } }));
    expect(r.shape[4]).toBe(0);
    expect(r.color[4]).toBeNull();
  });

  it('stars files and directories alike, without cascading', () => {
    const r = resolveStyles(
      tree(),
      sheetOf({ 'a/b/file.ts': { star: true }, a: { star: true, shape: 'hexagon' } }),
    );
    expect(Array.from(r.star)).toEqual([0, 1, 0, 0, 1]);
    expect(r.shape[1]).toBe(shapeId('hexagon'));
  });

  it('leaves everything at defaults with an empty sheet', () => {
    const r = resolveStyles(tree(), emptyStyleSheet());
    expect(Array.from(r.shape)).toEqual([0, 0, 0, 0, 0]);
    expect(r.color.every((c) => c === null)).toBe(true);
  });
});
