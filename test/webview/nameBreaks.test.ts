import { describe, expect, it } from 'vitest';
import { breakPoints } from '../../src/webview/nameBreaks.js';

describe('where a file name may wrap', () => {
  it('breaks after dots, dashes, underscores and spaces, keeping them on the first line', () => {
    expect(breakPoints('appointment.availability.service.test.ts')).toEqual([
      'appointment.',
      'availability.',
      'service.',
      'test.',
      'ts',
    ]);
    expect(breakPoints('d1-same_day diff.ts')).toEqual(['d1-', 'same_', 'day ', 'diff.', 'ts']);
  });

  it('breaks between camelCase words, and nowhere else inside a word', () => {
    expect(breakPoints('processDiagnosticReport.ts')).toEqual(['process', 'Diagnostic', 'Report.', 'ts']);
    expect(breakPoints('README.md')).toEqual(['README.', 'md']);
  });

  it('loses nothing: the pieces rejoin to the name', () => {
    for (const name of ['.eslintrc.json', 'a..b', '__init__.py', 'x', 'CHANGELOG']) {
      expect(breakPoints(name).join('')).toBe(name);
    }
  });
});
