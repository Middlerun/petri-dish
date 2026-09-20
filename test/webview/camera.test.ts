import { describe, expect, it } from 'vitest';
import { Camera } from '../../src/webview/Camera.js';

function camera(): Camera {
  const cam = new Camera();
  cam.resize(800, 600, 2);
  cam.jumpTo(0, 0, Math.log(0.01));
  return cam;
}

/** How far, in CSS pixels, a world point has strayed from where it should be on screen. */
function stray(cam: Camera, wx: number, wy: number, sx: number, sy: number): number {
  const at = cam.worldToScreen(wx, wy);
  return Math.hypot(at.x - sx, at.y - sy);
}

describe('wheel zoom', () => {
  it('holds the point under the cursor exactly still on every frame of a scroll', () => {
    const cam = camera();
    const sx = 612;
    const sy = 147;
    const { x: wx, y: wy } = cam.screenToWorld(sx, sy);

    // A burst of wheel ticks arriving mid-animation, zooming in and then back out, with
    // uneven frame times — the case where easing position and scale separately drifted.
    let worst = 0;
    const ticks = [1.2, 1.2, 1.2, 1.2, 1.2, 0.8, 0.8, 1.5, 0.7, 0.7];
    for (const factor of ticks) {
      cam.zoomAt(sx, sy, factor);
      for (const dt of [7, 16, 16, 11]) {
        cam.step(dt);
        worst = Math.max(worst, stray(cam, wx, wy, sx, sy));
      }
    }
    while (cam.step(16)) worst = Math.max(worst, stray(cam, wx, wy, sx, sy));
    worst = Math.max(worst, stray(cam, wx, wy, sx, sy));

    expect(worst).toBeLessThan(1e-6);
  });

  it('re-anchors on whatever is under the cursor when the cursor moves between ticks', () => {
    const cam = camera();
    cam.zoomAt(100, 100, 1.5);
    cam.step(16);
    const { x: wx, y: wy } = cam.screenToWorld(500, 400);
    cam.zoomAt(500, 400, 1.5);
    while (cam.step(16)) expect(stray(cam, wx, wy, 500, 400)).toBeLessThan(1e-6);
  });

  it('ends exactly at the target, so a settled camera matches one that snapped', () => {
    const eased = camera();
    const snapped = camera();
    for (const cam of [eased, snapped]) {
      cam.zoomAt(300, 200, 2);
      cam.zoomAt(300, 200, 2);
    }
    while (eased.step(16));
    snapped.settle();
    expect(eased.x).toBe(snapped.x);
    expect(eased.y).toBe(snapped.y);
    expect(eased.logScale).toBe(snapped.logScale);
  });

  it('still lets a drag take over part-way through a zoom', () => {
    const cam = camera();
    cam.zoomAt(400, 300, 2);
    cam.step(16);
    const before = cam.screenToWorld(400, 300);
    cam.panBy(50, 0);
    while (cam.step(16));
    // The drag moved the map 50 px right, from where the zoom was heading.
    const after = cam.worldToScreen(before.x, before.y);
    expect(after.x).toBeCloseTo(450, 6);
  });
});
