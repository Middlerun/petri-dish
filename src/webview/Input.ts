import type { Camera } from './Camera.js';
import { isPinch, pinchFactor, WheelClassifier } from './wheel.js';

export interface InputHandlers {
  onChange(): void;
  onHover(sx: number, sy: number): void;
  /** The pointer has left the map. */
  onLeave(): void;
  onActivate(sx: number, sy: number, preview: boolean): void;
  onClose(sx: number, sy: number): void;
  onContextMenu(sx: number, sy: number): void;
}

/** Wheel notches are coarse; this converts one notch into a comfortable zoom step. */
const WHEEL_ZOOM = 0.0016;

/**
 * Ceiling on fling speed, in CSS pixels per millisecond.
 *
 * Pointer samples can arrive a millisecond apart, and dividing a large movement by a tiny
 * interval yields a velocity that, decayed over the fling's lifetime, throws the map
 * thousands of screen-widths away. Roughly four screen-widths a second is already faster
 * than anyone flicks deliberately.
 */
const MAX_FLING_SPEED = 4;
/** Pointer timestamps can repeat; this keeps the velocity estimate finite. */
const MIN_SAMPLE_MS = 8;

export function attachInput(canvas: HTMLCanvasElement, cam: Camera, handlers: InputHandlers): () => void {
  let dragging = false;
  let pointerId = -1;
  let lastX = 0;
  let lastY = 0;
  let lastT = 0;
  let velX = 0;
  let velY = 0;
  let moved = 0;

  const wheel = new WheelClassifier();

  /**
   * Scrolling, as Figma does it. On a trackpad a two-finger scroll pans and a pinch zooms;
   * a mouse wheel zooms, since a mouse has no other way to. Holding ⌘ or Ctrl makes any
   * scroll zoom, so a trackpad can zoom without pinching.
   */
  const onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const sample = {
      deltaMode: e.deltaMode,
      deltaX: e.deltaX,
      deltaY: e.deltaY,
      wheelDeltaY: (e as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY,
      timeStamp: e.timeStamp,
    };
    // A pinch zooms in exact proportion to the fingers, at once.
    if (isPinch({ ...sample, ctrlKey: e.ctrlKey })) {
      cam.zoomNow(e.clientX - rect.left, e.clientY - rect.top, pinchFactor(e.deltaY));
      handlers.onChange();
      return;
    }
    const kind = wheel.classify(sample);
    if (kind === 'trackpad' && !e.metaKey && !e.ctrlKey) {
      // Content follows the fingers, as a page does when scrolled.
      cam.scrollBy(-e.deltaX, -e.deltaY);
      handlers.onChange();
      return;
    }
    // deltaMode 1 is lines rather than pixels; Firefox and some mice report it.
    let delta = e.deltaY * (e.deltaMode === 1 ? 16 : 1);
    delta = Math.max(-400, Math.min(400, delta));
    cam.zoomAt(e.clientX - rect.left, e.clientY - rect.top, Math.exp(-delta * WHEEL_ZOOM));
    handlers.onChange();
  };

  const onPointerDown = (e: PointerEvent): void => {
    if (e.button !== 0) return;
    dragging = true;
    pointerId = e.pointerId;
    canvas.setPointerCapture(e.pointerId);
    lastX = e.clientX;
    lastY = e.clientY;
    lastT = e.timeStamp;
    velX = 0;
    velY = 0;
    moved = 0;
    cam.fling(0, 0);
  };

  const onPointerMove = (e: PointerEvent): void => {
    if (!dragging) {
      const rect = canvas.getBoundingClientRect();
      handlers.onHover(e.clientX - rect.left, e.clientY - rect.top);
      return;
    }
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    const dt = Math.max(MIN_SAMPLE_MS, e.timeStamp - lastT);
    moved += Math.abs(dx) + Math.abs(dy);
    // Exponential moving average, so a jittery last sample doesn't define the fling.
    velX = velX * 0.7 + (dx / dt) * 0.3;
    velY = velY * 0.7 + (dy / dt) * 0.3;
    lastX = e.clientX;
    lastY = e.clientY;
    lastT = e.timeStamp;
    cam.panBy(dx, dy);
    cam.settle();
    handlers.onChange();
  };

  const endDrag = (e: PointerEvent): void => {
    if (!dragging || e.pointerId !== pointerId) return;
    dragging = false;
    canvas.releasePointerCapture(e.pointerId);
    // Only fling if the gesture was still moving when it ended.
    const speed = Math.hypot(velX, velY);
    if (e.timeStamp - lastT < 80 && speed > 0.05) {
      const limit = speed > MAX_FLING_SPEED ? MAX_FLING_SPEED / speed : 1;
      cam.fling(velX * limit, velY * limit);
      handlers.onChange();
    }
    if (moved < 4) {
      const rect = canvas.getBoundingClientRect();
      handlers.onActivate(e.clientX - rect.left, e.clientY - rect.top, true);
    }
  };

  const onDoubleClick = (e: MouseEvent): void => {
    const rect = canvas.getBoundingClientRect();
    handlers.onActivate(e.clientX - rect.left, e.clientY - rect.top, false);
  };

  // Middle click closes a file, matching the same gesture on an editor tab.
  const onAuxClick = (e: MouseEvent): void => {
    if (e.button !== 1) return;
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    handlers.onClose(e.clientX - rect.left, e.clientY - rect.top);
  };

  // Chromium starts autoscroll on a middle press unless the default is suppressed here;
  // preventing it on auxclick alone is too late.
  const onMouseDown = (e: MouseEvent): void => {
    if (e.button === 1) e.preventDefault();
  };

  const onContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    handlers.onContextMenu(e.clientX - rect.left, e.clientY - rect.top);
  };

  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('dblclick', onDoubleClick);
  canvas.addEventListener('auxclick', onAuxClick);
  canvas.addEventListener('mousedown', onMouseDown);
  canvas.addEventListener('contextmenu', onContextMenu);
  const onLeave = (): void => handlers.onLeave();
  canvas.addEventListener('pointerleave', onLeave);

  return () => {
    canvas.removeEventListener('wheel', onWheel);
    canvas.removeEventListener('pointerdown', onPointerDown);
    canvas.removeEventListener('pointermove', onPointerMove);
    canvas.removeEventListener('pointerup', endDrag);
    canvas.removeEventListener('pointercancel', endDrag);
    canvas.removeEventListener('dblclick', onDoubleClick);
    canvas.removeEventListener('auxclick', onAuxClick);
    canvas.removeEventListener('mousedown', onMouseDown);
    canvas.removeEventListener('contextmenu', onContextMenu);
    canvas.removeEventListener('pointerleave', onLeave);
  };
}
