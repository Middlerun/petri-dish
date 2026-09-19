import { describe, expect, it } from 'vitest';
import { ensureContrast, lightness, oklch, packRgba, unpackRgba } from '../../src/webview/color.js';

describe('oklch', () => {
  it('produces the requested perceived lightness', () => {
    for (const L of [0.2, 0.45, 0.72]) {
      for (const hue of [0, 90, 180, 270]) {
        expect(lightness(oklch(L, 0.04, hue))).toBeCloseTo(L, 4);
      }
    }
  });

  it('keeps lightness exact when the requested colour is outside the screen gamut', () => {
    // A strongly saturated blue at this lightness cannot be displayed. Reducing chroma
    // is what keeps the lightness — and so the contrast — exactly as asked.
    const c = oklch(0.72, 0.4, 265);
    for (const channel of [c.r, c.g, c.b]) {
      expect(channel).toBeGreaterThanOrEqual(0);
      expect(channel).toBeLessThanOrEqual(1);
    }
    expect(lightness(c)).toBeCloseTo(0.72, 4);
  });

  it('survives packing to 8 bits with lightness nearly intact', () => {
    const c = oklch(0.3, 0.04, 120);
    expect(Math.abs(lightness(unpackRgba(packRgba(c))) - 0.3)).toBeLessThan(0.006);
  });
});

describe('ensureContrast', () => {
  const background = oklch(0.3, 0.04, 200);

  it('leaves a colour alone when it already stands apart', () => {
    const candidate = oklch(0.5, 0.05, 40);
    expect(ensureContrast(candidate, background, 0.08)).toBe(candidate);
  });

  it('moves a colour that is too close by exactly the amount needed', () => {
    const adjusted = ensureContrast(oklch(0.32, 0.05, 40), background, 0.08);
    expect(lightness(adjusted) - lightness(background)).toBeCloseTo(0.08, 4);
  });

  it('moves in the direction that is already closer', () => {
    const darker = ensureContrast(oklch(0.28, 0.05, 40), background, 0.08);
    expect(lightness(darker)).toBeCloseTo(0.22, 4);
  });

  it('turns around rather than leaving the permitted range', () => {
    const nearTop = oklch(0.44, 0.04, 200);
    const adjusted = ensureContrast(oklch(0.46, 0.05, 40), nearTop, 0.08, [0.21, 0.47]);
    expect(lightness(adjusted)).toBeCloseTo(0.36, 4);
  });

  it('holds for a hand-picked colour that would otherwise vanish into its parent', () => {
    // The case a styling menu will produce: a user picks a pale directory colour and
    // then a similar pale colour for a subdirectory.
    const parent = oklch(0.85, 0.06, 90);
    const child = ensureContrast(oklch(0.83, 0.1, 30), parent, 0.08);
    expect(Math.abs(lightness(child) - lightness(parent))).toBeGreaterThanOrEqual(0.08 - 1e-6);
  });
});
