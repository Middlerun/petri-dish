import { describe, expect, it } from 'vitest';
import {
  AREA_FRACTION,
  INRADIUS,
  SHAPES,
  contentScale,
  shapeGrowth,
  shapeSdf,
} from '../../src/shared/shapes.js';

describe('shapes', () => {
  it('are all inscribed in the unit circle', () => {
    // The layout gives each node a circle. A shape that poked outside it would overlap
    // its siblings, and circle-based culling would drop parts of it that are on screen.
    for (let id = 0; id < SHAPES.length; id++) {
      for (let a = 0; a < 720; a++) {
        const t = (a / 720) * Math.PI * 2;
        expect(shapeSdf(id, Math.cos(t), Math.sin(t))).toBeGreaterThanOrEqual(-1e-9);
      }
    }
  });

  it('actually reach the unit circle, so none wastes the space it was given', () => {
    for (let id = 0; id < SHAPES.length; id++) {
      let nearest = Infinity;
      for (let a = 0; a < 3600; a++) {
        const t = (a / 3600) * Math.PI * 2;
        nearest = Math.min(nearest, shapeSdf(id, Math.cos(t), Math.sin(t)));
      }
      expect(nearest).toBeLessThan(1e-3);
    }
  });

  it('have the inradius their geometry says they should', () => {
    expect(INRADIUS[SHAPES.indexOf('circle')]).toBeCloseTo(1, 6);
    expect(INRADIUS[SHAPES.indexOf('pentagon')]).toBeCloseTo(Math.cos(Math.PI / 5), 6);
    expect(INRADIUS[SHAPES.indexOf('hexagon')]).toBeCloseTo(Math.cos(Math.PI / 6), 6);
    expect(INRADIUS[SHAPES.indexOf('octagon')]).toBeCloseTo(Math.cos(Math.PI / 8), 6);
  });

  it('put a pentagon point up and an octagon flat side up', () => {
    // y points down: the top of the screen is negative y.
    const pentagon = SHAPES.indexOf('pentagon');
    expect(shapeSdf(pentagon, 0, -1)).toBeCloseTo(0, 6); // the point, at the top
    expect(shapeSdf(pentagon, 0, Math.cos(Math.PI / 5))).toBeCloseTo(0, 6); // flat bottom
    const octagon = SHAPES.indexOf('octagon');
    expect(shapeSdf(octagon, 0, -Math.cos(Math.PI / 8))).toBeCloseTo(0, 6); // flat top
  });

  it('measure their own area correctly', () => {
    // Integrated from the distance functions; checked against the shapes whose area is
    // known in closed form.
    expect(AREA_FRACTION[SHAPES.indexOf('pentagon')]).toBeCloseTo(
      (2.5 * Math.sin((2 * Math.PI) / 5)) / Math.PI,
      3,
    );
    expect(AREA_FRACTION[SHAPES.indexOf('hexagon')]).toBeCloseTo((3 * Math.sqrt(3)) / 2 / Math.PI, 3);
    expect(AREA_FRACTION[SHAPES.indexOf('octagon')]).toBeCloseTo((2 * Math.SQRT2) / Math.PI, 3);
  });

  it('grow just enough to keep the area of the circle they replace', () => {
    for (let id = 0; id < SHAPES.length; id++) {
      const visibleArea = AREA_FRACTION[id]! * shapeGrowth(id) ** 2;
      expect(visibleArea).toBeCloseTo(1, 9);
    }
  });

  it('shrink their contents, never enlarge them', () => {
    expect(contentScale(SHAPES.indexOf('circle'))).toBe(1);
    for (let id = 1; id < SHAPES.length; id++) {
      expect(contentScale(id)).toBeLessThan(1);
      expect(contentScale(id)).toBeGreaterThan(0.85);
    }
  });
});
