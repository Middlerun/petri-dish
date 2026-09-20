import { describe, expect, it } from 'vitest';
import { buildIconTheme, dominantSvgColor, normalizeHex, resolveIcon } from '../../src/shared/iconTheme.js';

const raw = {
  fonts: [{ id: 'seti', src: [{ path: './seti.woff', format: 'woff' }], size: '150%' }],
  iconDefinitions: {
    _default: { fontCharacter: '\\E023', fontColor: '#d4d7d6' },
    _default_light: { fontCharacter: '\\E023', fontColor: '#bfc2c1' },
    _ts: { fontCharacter: '\\E0B0', fontColor: '#519aba' },
    _ts_light: { fontCharacter: '\\E0B0', fontColor: '#498ba7' },
    _dts: { fontCharacter: '\\E0B1' },
    _json: { fontCharacter: '\\E040' },
    _eslint: { fontCharacter: '\\E050' },
    _docker: { iconPath: './docker.svg' },
    _ignore: { fontCharacter: '\\E060' },
    bad: { fontColor: 'red' },
  },
  file: '_default',
  fileExtensions: { 'd.ts': '_dts', JSON: '_json', 'eslintrc.json': '_eslint' },
  fileNames: { dockerfile: '_docker' },
  languageIds: { typescript: '_ts', ignore: '_ignore' },
  light: { file: '_default_light', languageIds: { typescript: '_ts_light' } },
};

const languages = [
  { id: 'typescript', extensions: ['.ts', '.mts'] },
  { id: 'ignore', filenames: ['.gitignore'] },
];

const theme = buildIconTheme(raw, languages, (p) => `uri:${p}`)!;

describe('icon theme', () => {
  it('resolves by name, then longest extension, then language, then default', () => {
    expect(resolveIcon(theme, 'Dockerfile')).toBe('_docker');
    expect(resolveIcon(theme, 'types.d.ts')).toBe('_dts');
    expect(resolveIcon(theme, 'package.JSON')).toBe('_json');
    expect(resolveIcon(theme, 'index.ts')).toBe('_ts_light');
    expect(resolveIcon(theme, 'index.mts')).toBe('_ts_light');
    expect(resolveIcon(theme, 'notes.xyz')).toBe('_default_light');
  });

  it('treats a leading dot as starting an extension, as the Explorer does', () => {
    expect(resolveIcon(theme, '.eslintrc.json')).toBe('_eslint');
    expect(resolveIcon(theme, '.gitignore')).toBe('_ignore');
  });

  it('prefers the light variants, since icons are drawn on a light page', () => {
    expect(theme.file).toBe('_default_light');
  });

  it('reads glyph escapes and resolves image and font paths', () => {
    expect(theme.definitions._ts!.fontCharacter).toBe('');
    expect(theme.definitions._docker!.iconPath).toBe('uri:./docker.svg');
    expect(theme.fonts).toEqual([{ id: 'seti', src: 'uri:./seti.woff', size: '150%' }]);
  });

  it('drops definitions it cannot draw, and colours that are not plain hex', () => {
    expect(theme.definitions.bad).toBeUndefined();
    const odd = buildIconTheme(
      { iconDefinitions: { x: { fontCharacter: 'a', fontColor: 'url(javascript:1)' } } },
      [],
      () => undefined,
    )!;
    expect(odd.definitions.x).toEqual({ fontCharacter: 'a' });
  });

  it('finds nothing on the prototype, even after a structured clone', () => {
    const cloned = structuredClone(theme);
    expect(resolveIcon(cloned, 'constructor')).toBe('_default_light');
    expect(resolveIcon(cloned, 'x.__proto__')).toBe('_default_light');
  });

  it('survives input that is not a theme', () => {
    expect(buildIconTheme(null, [], () => undefined)).toBeNull();
    expect(buildIconTheme({ fonts: 'x', iconDefinitions: 7 }, [], () => undefined)).not.toBeNull();
  });
});

describe('icon colours', () => {
  it('come from a glyph, normalised to #rrggbb', () => {
    expect(theme.definitions._ts!.color).toBe('#519aba');
    expect(normalizeHex('#AbC')).toBe('#aabbcc');
    expect(normalizeHex('#11223344')).toBe('#112233');
    expect(normalizeHex('red')).toBeUndefined();
  });

  it('come from an SVG by its most used saturated colour, over greys and whites', () => {
    const svg = `<svg><path fill="#ffffff"/><path fill="#ffffff"/><path fill="#fff"/>
      <path fill="#3178c6"/><path style="fill:#3178c6;stroke:#333333"/><path stroke="#e44d26"/></svg>`;
    expect(dominantSvgColor(svg)).toBe('#3178c6');
    expect(dominantSvgColor('<svg><path fill="#777"/></svg>')).toBe('#777777');
    expect(dominantSvgColor('<svg><path fill="url(#g)"/></svg>')).toBeUndefined();
  });
});
