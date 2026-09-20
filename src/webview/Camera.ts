import { interpolateZoom } from 'd3-interpolate';

/**
 * Camera for an infinitely zoomable map.
 *
 * World coordinates stay in float64 here and are only narrowed to float32 at the point
 * of upload, relative to an anchor node, so deep zoom never runs out of mantissa.
 *
 * Wheel input is never applied directly to the visible transform. It moves a target,
 * and the visible transform chases the target with a critically-damped step. That is
 * what makes a notchy mouse wheel feel like a continuous glide.
 */
export class Camera {
  /** World-space point at the centre of the viewport. */
  x = 0;
  y = 0;
  /** Pixels per world unit, held in log space because zoom is multiplicative. */
  logScale = 0;

  private targetX = 0;
  private targetY = 0;
  private targetLogScale = 0;

  /** CSS pixels. */
  width = 1;
  height = 1;
  dpr = 1;

  /** Time constant for the chase, in milliseconds. */
  smoothing = 60;

  private velX = 0;
  private velY = 0;

  /**
   * The point a wheel zoom is holding still: where it is on screen, and what is there.
   *
   * While a zoom animates, only the scale eases towards its target. The position is not
   * eased alongside it but derived from the anchor on every frame, so the point under the
   * cursor stays exactly under the cursor throughout. Easing the two separately only puts
   * it back there once the animation ends, and each wheel tick in between would anchor on
   * a point that had already slid — which accumulates into visible drift over a scroll.
   */
  private anchor: { sx: number; sy: number; wx: number; wy: number } | undefined;

  /**
   * An in-progress fly-to.
   *
   * Travelling between two views is not the same problem as chasing a target. Easing
   * position and zoom independently makes the map rush past everything at full
   * magnification and then zoom out, which is disorienting over long distances. The van
   * Wijk and Nuij path zooms out as it travels and back in on arrival, so the
   * destination stays in view the whole way.
   */
  private flight:
    { at: (t: number) => [number, number, number]; durationMs: number; elapsed: number } | undefined;

  get scale(): number {
    return Math.exp(this.logScale);
  }

  resize(width: number, height: number, dpr: number): void {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.dpr = dpr;
  }

  screenToWorld(sx: number, sy: number): { x: number; y: number } {
    const s = this.scale;
    return {
      x: this.x + (sx - this.width / 2) / s,
      y: this.y + (sy - this.height / 2) / s,
    };
  }

  worldToScreen(wx: number, wy: number): { x: number; y: number } {
    const s = this.scale;
    return {
      x: (wx - this.x) * s + this.width / 2,
      y: (wy - this.y) * s + this.height / 2,
    };
  }

  /** Abandons any fly-to or anchored zoom, because something else has taken over. */
  private interrupt(): void {
    this.flight = undefined;
    this.anchor = undefined;
  }

  /** Zooms by `factor` while holding the world point under the cursor fixed. */
  zoomAt(sx: number, sy: number, factor: number): void {
    this.interrupt();
    // What is under the cursor as drawn right now. Mid-animation that is exactly the
    // previous tick's anchor, as long as the cursor has not moved.
    const { x: wx, y: wy } = this.screenToWorld(sx, sy);
    this.targetLogScale = clamp(this.targetLogScale + Math.log(factor), this.minLogScale, this.maxLogScale);
    const s = Math.exp(this.targetLogScale);
    this.targetX = wx - (sx - this.width / 2) / s;
    this.targetY = wy - (sy - this.height / 2) / s;
    this.velX = 0;
    this.velY = 0;
    this.anchor = { sx, sy, wx, wy };
    // At the edge of the map the bounds win over the anchor: the view stops rather than
    // letting the map be zoomed off screen.
    if (this.clampToBounds()) this.anchor = undefined;
  }

  /**
   * Zooms at once, without easing, holding the point under the cursor fixed. For a pinch,
   * which should track the fingers exactly rather than chase them.
   */
  zoomNow(sx: number, sy: number, factor: number): void {
    this.interrupt();
    this.velX = 0;
    this.velY = 0;
    const { x: wx, y: wy } = this.screenToWorld(sx, sy);
    this.logScale = clamp(this.logScale + Math.log(factor), this.minLogScale, this.maxLogScale);
    const s = this.scale;
    this.x = wx - (sx - this.width / 2) / s;
    this.y = wy - (sy - this.height / 2) / s;
    this.targetLogScale = this.logScale;
    this.targetX = this.x;
    this.targetY = this.y;
    if (this.clampToBounds()) this.settle();
  }

  panBy(dxPx: number, dyPx: number): void {
    this.interrupt();
    const s = Math.exp(this.targetLogScale);
    this.targetX -= dxPx / s;
    this.targetY -= dyPx / s;
    this.clampToBounds();
  }

  /**
   * Pans at once, without easing, for input that is already smooth and continuous — a
   * trackpad's scroll, whose momentum the system supplies. Easing it again would only add
   * lag between the fingers and the map.
   */
  scrollBy(dxPx: number, dyPx: number): void {
    this.interrupt();
    this.velX = 0;
    this.velY = 0;
    // Current and target both move, each at its own scale, so a zoom still easing keeps
    // easing and whatever is under the fingers stays under them.
    const target = Math.exp(this.targetLogScale);
    const current = this.scale;
    this.targetX -= dxPx / target;
    this.targetY -= dyPx / target;
    this.x -= dxPx / current;
    this.y -= dyPx / current;
    this.clampToBounds();
  }

  /** Starts inertial drift, in pixels per millisecond. */
  fling(vxPx: number, vyPx: number): void {
    this.interrupt();
    this.velX = vxPx;
    this.velY = vyPx;
  }

  minLogScale = -Infinity;
  maxLogScale = Infinity;

  /**
   * Region the viewport centre is kept within, so the map can never be pushed entirely
   * off screen. An infinite canvas you can get lost on is worse than a bounded one.
   */
  private bounds: { x: number; y: number; radius: number } | undefined;

  setBounds(x: number, y: number, radius: number): void {
    this.bounds = { x, y, radius };
  }

  /** Returns whether the target had to be moved. */
  private clampToBounds(): boolean {
    const b = this.bounds;
    if (!b) return false;
    const dx = this.targetX - b.x;
    const dy = this.targetY - b.y;
    const distance = Math.hypot(dx, dy);
    if (distance <= b.radius || distance === 0) return false;
    const k = b.radius / distance;
    this.targetX = b.x + dx * k;
    this.targetY = b.y + dy * k;
    // Hitting the edge should stop the slide rather than grind along it.
    this.velX = 0;
    this.velY = 0;
    return true;
  }

  /** Frames the given world circle, leaving a small margin. */
  fitCircle(x: number, y: number, r: number, margin = 1.08): void {
    this.interrupt();
    this.targetX = x;
    this.targetY = y;
    this.velX = 0;
    this.velY = 0;
    const fit = Math.min(this.width, this.height) / 2 / (r * margin);
    this.targetLogScale = clamp(Math.log(fit), this.minLogScale, this.maxLogScale);
  }

  /** Travels to a circle along a smooth zoom-out-and-back-in path. */
  flyToCircle(x: number, y: number, r: number, margin = 2.2): void {
    const fromWidth = this.width / this.scale;
    const targetScale = clamp(
      Math.log(Math.min(this.width, this.height) / 2 / (r * margin)),
      this.minLogScale,
      this.maxLogScale,
    );
    const toWidth = this.width / Math.exp(targetScale);

    const at = interpolateZoom([this.x, this.y, fromWidth], [x, y, toWidth]);
    this.anchor = undefined;
    this.velX = 0;
    this.velY = 0;
    this.targetX = x;
    this.targetY = y;
    this.targetLogScale = targetScale;
    // d3's recommended duration is generous; three quarters of it feels responsive
    // without becoming a jump.
    this.flight = {
      at: (t) => at(t) as [number, number, number],
      durationMs: Math.min(1400, Math.max(320, at.duration * 0.75)),
      elapsed: 0,
    };
  }

  /**
   * Moves the camera instantly, abandoning any animation.
   *
   * Used when the map underneath changes rather than when the user moves: the view has
   * to stay put relative to what they were looking at, not glide there.
   */
  jumpTo(x: number, y: number, logScale: number): void {
    this.interrupt();
    this.velX = 0;
    this.velY = 0;
    this.targetX = x;
    this.targetY = y;
    this.targetLogScale = clamp(logScale, this.minLogScale, this.maxLogScale);
    this.clampToBounds();
    this.settle();
  }

  /** Snaps the visible transform to the target, skipping the animation. */
  settle(): void {
    this.x = this.targetX;
    this.y = this.targetY;
    this.logScale = this.targetLogScale;
  }

  /** Advances the animation. Returns true while anything is still moving. */
  step(dtMs: number): boolean {
    const flight = this.flight;
    if (flight) {
      flight.elapsed += dtMs;
      const t = Math.min(1, flight.elapsed / flight.durationMs);
      const [x, y, width] = flight.at(t);
      this.x = x;
      this.y = y;
      this.logScale = Math.log(this.width / width);
      if (t >= 1) {
        this.flight = undefined;
        this.settle();
      }
      return true;
    }

    let moving = false;

    if (this.velX !== 0 || this.velY !== 0) {
      const s = Math.exp(this.targetLogScale);
      this.targetX -= (this.velX * dtMs) / s;
      this.targetY -= (this.velY * dtMs) / s;
      const decay = Math.exp(-dtMs / 150);
      this.velX *= decay;
      this.velY *= decay;
      if (Math.hypot(this.velX, this.velY) < 0.02) {
        this.velX = 0;
        this.velY = 0;
      }
      this.clampToBounds();
      moving = true;
    }

    const k = 1 - Math.exp(-dtMs / this.smoothing);
    const dls = this.targetLogScale - this.logScale;

    const anchor = this.anchor;
    if (anchor) {
      if (Math.abs(dls) < 1e-5) {
        this.anchor = undefined;
        this.settle();
        return moving;
      }
      this.logScale += dls * k;
      const s = this.scale;
      this.x = anchor.wx - (anchor.sx - this.width / 2) / s;
      this.y = anchor.wy - (anchor.sy - this.height / 2) / s;
      return true;
    }

    const dx = this.targetX - this.x;
    const dy = this.targetY - this.y;

    // A pixel of slop is invisible; stopping there avoids burning frames forever.
    const pxTol = 0.05 / Math.max(this.scale, 1e-12);
    if (Math.abs(dls) < 1e-5 && Math.abs(dx) < pxTol && Math.abs(dy) < pxTol) {
      this.logScale = this.targetLogScale;
      this.x = this.targetX;
      this.y = this.targetY;
      return moving;
    }

    this.logScale += dls * k;
    this.x += dx * k;
    this.y += dy * k;
    return true;
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
