/**
 * Telling a trackpad's two-finger scroll from a mouse wheel.
 *
 * Both arrive as the same wheel event, but they want different things: on a trackpad a
 * two-finger scroll should pan, as in Figma, while a mouse has no other way to zoom. There
 * is no field that says which device sent an event, so it is read from how the deltas look.
 */

/** The parts of a wheel event the classification reads. */
export interface WheelSample {
  deltaMode: number;
  deltaX: number;
  deltaY: number;
  /** Chromium's legacy delta, in 120ths of a notch; 0 or absent where unsupported. */
  wheelDeltaY?: number | undefined;
  timeStamp: number;
}

export type WheelKind = 'trackpad' | 'wheel';

/**
 * Whether an event is a trackpad pinch. The browser delivers a pinch as a wheel event with
 * `ctrlKey` set; the only other source of those is Ctrl held over a mouse wheel.
 *
 * Told apart by the pixel delta alone: a pinch's steps are small and fractional, a wheel
 * notch's whole. Not by the legacy delta, which Chromium sets to 120 on every pinch event
 * whatever its size — reading that as a wheel notch sent every pinch down the wheel path,
 * at about a tenth of the strength.
 *
 * Judged apart from scrolling, and never by the gesture classifier, whose first answer for
 * a gesture could otherwise make a pinch zoom at a wheel's rate.
 */
export function isPinch(e: WheelSample & { ctrlKey: boolean }): boolean {
  if (!e.ctrlKey || e.deltaMode !== 0) return false;
  return !Number.isInteger(e.deltaY) || Math.abs(e.deltaY) < 50;
}

/**
 * Pinch delta, summed over a gesture, that doubles or halves the finger spacing.
 *
 * Chromium turns a pinch of scale `s` into a wheel delta of `−100·ln(s)`, so a doubling is
 * `100·ln 2`, about 69. An early hand measurement suggested about 20, but a recorded pinch
 * totalled −123 — about 100× at that rate, and about 6× at Chromium's, which matches the
 * fingers.
 */
const PINCH_DELTA_PER_DOUBLING = 100 * Math.LN2;

/**
 * How much a pinch event zooms: in proportion to the fingers, so fingers twice as far
 * apart make the map twice the size.
 */
export function pinchFactor(deltaY: number): number {
  return 2 ** (-deltaY / PINCH_DELTA_PER_DOUBLING);
}

/**
 * A gap longer than this starts a new gesture. Within one, events arrive every frame or so,
 * macOS's momentum included, and the first event's answer holds for the rest.
 */
const GESTURE_GAP_MS = 250;

/**
 * Whether one event looks like it came from a trackpad.
 *
 * - A notched wheel scrolls in lines on some platforms, and on one axis only.
 * - Chromium reports a notched wheel's legacy delta in whole steps of 120, and a trackpad's
 *   as exactly −3× its pixel delta.
 * - Without the legacy delta, a wheel's steps are whole and large (±100 px on Windows),
 *   where a trackpad's are small or fractional.
 */
export function looksLikeTrackpad(e: WheelSample): boolean {
  if (e.deltaMode !== 0) return false;
  if (e.deltaX !== 0) return true;
  const legacy = e.wheelDeltaY ?? 0;
  if (legacy !== 0) {
    if (legacy % 120 === 0) return false;
    return Math.abs(legacy + 3 * e.deltaY) < 1;
  }
  return !Number.isInteger(e.deltaY) || Math.abs(e.deltaY) < 50;
}

/**
 * Classifies wheel events by gesture rather than one by one, so a single scroll cannot flip
 * between panning and zooming half-way — a trackpad's events can look like a wheel's for a
 * moment, when one happens to be whole and vertical.
 */
export class WheelClassifier {
  private kind: WheelKind = 'wheel';
  private last = -Infinity;

  classify(e: WheelSample): WheelKind {
    if (e.timeStamp - this.last > GESTURE_GAP_MS) this.kind = looksLikeTrackpad(e) ? 'trackpad' : 'wheel';
    this.last = e.timeStamp;
    return this.kind;
  }
}
