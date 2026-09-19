import { describe, expect, it } from 'vitest';
import { applyHysteresis, fileRadius } from '../../src/layout/radius.js';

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

describe('applyHysteresis', () => {
  const tau = 0.004;

  it('ignores a change too small to see', () => {
    // The point of the whole mechanism: a one-byte edit must not move any pixels.
    const before = fileRadius(4096, cfg);
    const after = fileRadius(4097, cfg);
    expect(after).not.toBe(before);
    expect(applyHysteresis(after, before, tau)).toBe(before);
  });

  it('accepts a change big enough to matter', () => {
    const before = fileRadius(4096, cfg);
    const after = fileRadius(8192, cfg);
    expect(applyHysteresis(after, before, tau)).toBe(after);
  });

  it('adopts the true radius when there is no previous layout', () => {
    const r = fileRadius(4096, cfg);
    expect(applyHysteresis(r, 0, tau)).toBe(r);
  });
});
