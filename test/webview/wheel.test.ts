import { describe, expect, it } from 'vitest';
import {
  isPinch,
  looksLikeTrackpad,
  pinchFactor,
  WheelClassifier,
  type WheelSample,
} from '../../src/webview/wheel.js';

const sample = (overrides: Partial<WheelSample>): WheelSample => ({
  deltaMode: 0,
  deltaX: 0,
  deltaY: 0,
  wheelDeltaY: 0,
  timeStamp: 0,
  ...overrides,
});

describe('telling a trackpad from a mouse wheel', () => {
  it('reads a notched wheel as a wheel', () => {
    // Windows, Chromium: 100 px and a legacy step of 120 per notch.
    expect(looksLikeTrackpad(sample({ deltaY: 100, wheelDeltaY: -120 }))).toBe(false);
    // macOS, Chromium: a few pixels, but still a whole legacy step.
    expect(looksLikeTrackpad(sample({ deltaY: 4, wheelDeltaY: -120 }))).toBe(false);
    // Firefox and some mice scroll in lines.
    expect(looksLikeTrackpad(sample({ deltaMode: 1, deltaY: 3 }))).toBe(false);
    // No legacy delta: large whole steps.
    expect(looksLikeTrackpad(sample({ deltaY: 100, wheelDeltaY: undefined }))).toBe(false);
  });

  it('reads a two-finger scroll as a trackpad', () => {
    expect(looksLikeTrackpad(sample({ deltaY: 7, wheelDeltaY: -21 }))).toBe(true);
    expect(looksLikeTrackpad(sample({ deltaY: 2.5, wheelDeltaY: -7 }))).toBe(true);
    // Any sideways movement: wheels scroll one axis.
    expect(looksLikeTrackpad(sample({ deltaX: 3, deltaY: 0 }))).toBe(true);
    expect(looksLikeTrackpad(sample({ deltaY: 1.25, wheelDeltaY: undefined }))).toBe(true);
  });

  it('keeps a gesture on its first answer, so a scroll cannot flip half-way', () => {
    const wheel = new WheelClassifier();
    expect(wheel.classify(sample({ deltaY: 7, wheelDeltaY: -21, timeStamp: 1000 }))).toBe('trackpad');
    // Mid-gesture, an event that alone would look like a wheel notch.
    expect(wheel.classify(sample({ deltaY: 40, wheelDeltaY: -120, timeStamp: 1016 }))).toBe('trackpad');
    // After a pause, a new gesture is judged afresh.
    expect(wheel.classify(sample({ deltaY: 100, wheelDeltaY: -120, timeStamp: 2000 }))).toBe('wheel');
  });
});

describe('pinching', () => {
  it('is a ctrl-flagged event that does not look like a wheel notch, whatever its legacy delta', () => {
    expect(isPinch({ ...sample({ deltaY: -2.4, wheelDeltaY: 30 }), ctrlKey: true })).toBe(true);
    // As VSCode's Chromium sends them on macOS: a legacy delta of 120 on every event,
    // whatever the pinch's size.
    for (const deltaY of [-1.5864697694778442, -6.157201290130615, -10.053167343139648]) {
      expect(isPinch({ ...sample({ deltaY, wheelDeltaY: 120 }), ctrlKey: true })).toBe(true);
    }
    expect(isPinch({ ...sample({ deltaY: -2.4 }), ctrlKey: false })).toBe(false);
    // Ctrl held over a mouse wheel.
    expect(isPinch({ ...sample({ deltaY: 100, wheelDeltaY: -120 }), ctrlKey: true })).toBe(false);
  });

  it('zooms in proportion to the fingers, however the pinch is split into events', () => {
    // Chromium sends a pinch of scale s as a total delta of −100·ln(s).
    const doubling = -100 * Math.LN2;
    const deltas = [0.5, 0.25, 0.25].map((part) => doubling * part);
    expect(deltas.reduce((z, d) => z * pinchFactor(d), 1)).toBeCloseTo(2, 10);
    // And back again.
    expect(pinchFactor(-doubling)).toBeCloseTo(0.5, 10);
  });
});
