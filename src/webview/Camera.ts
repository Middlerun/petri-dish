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

  /** Zooms by `factor` while holding the world point under the cursor fixed. */
  zoomAt(sx: number, sy: number, factor: number): void {
    const before = this.screenToWorld(sx, sy);
    this.targetLogScale = clamp(this.targetLogScale + Math.log(factor), this.minLogScale, this.maxLogScale);

    // Recompute against the *target* scale so repeated wheel ticks stay anchored.
    const s = Math.exp(this.targetLogScale);
    const after = {
      x: this.targetX + (sx - this.width / 2) / s,
      y: this.targetY + (sy - this.height / 2) / s,
    };
    this.targetX += before.x - after.x;
    this.targetY += before.y - after.y;
    this.velX = 0;
    this.velY = 0;
    this.clampToBounds();
  }

  panBy(dxPx: number, dyPx: number): void {
    const s = Math.exp(this.targetLogScale);
    this.targetX -= dxPx / s;
    this.targetY -= dyPx / s;
    this.clampToBounds();
  }

  /** Starts inertial drift, in pixels per millisecond. */
  fling(vxPx: number, vyPx: number): void {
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

  private clampToBounds(): void {
    const b = this.bounds;
    if (!b) return;
    const dx = this.targetX - b.x;
    const dy = this.targetY - b.y;
    const distance = Math.hypot(dx, dy);
    if (distance <= b.radius || distance === 0) return;
    const k = b.radius / distance;
    this.targetX = b.x + dx * k;
    this.targetY = b.y + dy * k;
    // Hitting the edge should stop the slide rather than grind along it.
    this.velX = 0;
    this.velY = 0;
  }

  /** Frames the given world circle, leaving a small margin. */
  fitCircle(x: number, y: number, r: number, margin = 1.08): void {
    this.targetX = x;
    this.targetY = y;
    this.velX = 0;
    this.velY = 0;
    const fit = Math.min(this.width, this.height) / 2 / (r * margin);
    this.targetLogScale = clamp(Math.log(fit), this.minLogScale, this.maxLogScale);
  }

  /** Snaps the visible transform to the target, skipping the animation. */
  settle(): void {
    this.x = this.targetX;
    this.y = this.targetY;
    this.logScale = this.targetLogScale;
  }

  /** Advances the animation. Returns true while anything is still moving. */
  step(dtMs: number): boolean {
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
