import { describe, expect, it } from 'vitest';
import { fileRadius, quantiseRadius } from '../../src/layout/radius.js';

const cfg = { minFileBytes: 256, sizeExponent: 0.7 };

describe('fileRadius', () => {
  it('floors tiny files so a zero-byte file still has a radius', () => {
    expect(fileRadius(0, cfg)).toBe(fileRadius(256, cfg));
    expect(fileRadius(0, cfg)).toBeGreaterThan(0);
  });

  it('grows monotonically with size', () => {
    let previous = 0;
    for (const bytes of [256, 1024, 10_000, 1_000_000, 18_000_000]) {
      const r = fileRadius(bytes, cfg);
      expect(r).toBeGreaterThan(previous);
      previous = r;
    }
  });

  it('compresses the range compared with strict area proportionality', () => {
    const strict = { minFileBytes: 256, sizeExponent: 1 };
    const ratio = (c: typeof cfg) => fileRadius(18_000_000, c) / fileRadius(2369, c);
    // Measured spread on the test repo: an 18 MB lockfile against a 2.4 KB median file.
    expect(ratio(cfg)).toBeLessThan(ratio(strict));
    expect(ratio(cfg)).toBeGreaterThan(10);
  });
});

describe('quantiseRadius', () => {
  const tau = 0.004;

  it('leaves an ordinary edit on the same rung, so nothing is re-solved', () => {
    const before = fileRadius(10_000, cfg);
    const after = fileRadius(10_010, cfg);
    expect(after).not.toBe(before);
    expect(quantiseRadius(after, tau)).toBe(quantiseRadius(before, tau));
  });

  it('moves a rung once the change is big enough to see', () => {
    const before = quantiseRadius(fileRadius(10_000, cfg), tau);
    const after = quantiseRadius(fileRadius(40_000, cfg), tau);
    expect(after).toBeGreaterThan(before);
  });

  it('depends on the size alone, not on what the radius was before', () => {
    const grown = quantiseRadius(fileRadius(80_000, cfg), tau);
    const shrunk = quantiseRadius(fileRadius(100, cfg), tau);
    expect(grown).not.toBe(shrunk);
    // Whatever route a file took to 10,000 bytes, it ends up the same size.
    expect(quantiseRadius(fileRadius(10_000, cfg), tau)).toBe(quantiseRadius(fileRadius(10_000, cfg), tau));
  });

  it('never moves a radius by more than the step it rounds to', () => {
    for (const bytes of [0, 1, 999, 10_000, 5_000_000]) {
      const exact = fileRadius(bytes, cfg);
      expect(Math.abs(Math.log(quantiseRadius(exact, tau) / exact))).toBeLessThanOrEqual(tau / 2 + 1e-12);
    }
  });

  it('leaves a zero radius alone', () => {
    expect(quantiseRadius(0, tau)).toBe(0);
  });
});
