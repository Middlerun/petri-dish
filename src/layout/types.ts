/**
 * The working tree representation used by the layout solver and the packer.
 *
 * Flat arrays indexed by node id. Node 0 is the root. Coordinates are world-space
 * float64 — deep zoom exhausts float32, so the conversion happens at the last moment,
 * relative to a camera anchor.
 */
export interface FlatTree {
  n: number;
  names: string[];
  /** Workspace-relative path, cached because the layout hashes it constantly. */
  paths: string[];
  parent: Int32Array;
  children: number[][];
  isDir: Uint8Array;
  /** Content bytes; for a directory, the total beneath it. */
  size: Float64Array;
  depth: Uint16Array;
  x: Float64Array;
  y: Float64Array;
  /** The radius the layout is actually using (post-hysteresis). */
  r: Float64Array;
}

export interface LayoutConfig {
  minFileBytes: number;
  sizeExponent: number;
  /** Gap between siblings as a fraction of their combined radii. */
  padFrac: number;
  /** Extra margin between the outermost child and the parent's edge. */
  parentPad: number;
  /** How strongly a node is pulled back toward its remembered position. */
  anchorStiffness: number;
  /** Inward pull, applied only to nodes that have not yet settled. */
  gravity: number;
  /**
   * Fraction of the iteration budget over which the anchor and gravity terms fade to
   * zero. Zero keeps them at full strength throughout.
   */
  anchorAnneal: number;
  maxIterations: number;
  /** Log-space radius change below which a node is considered unchanged. */
  tau: number;
  /** Fraction of the median sibling radius below which a solver step has converged. */
  convergence: number;
}

export const DEFAULT_LAYOUT_CONFIG: LayoutConfig = {
  minFileBytes: 256,
  sizeExponent: 0.7,
  padFrac: 0.05,
  parentPad: 0.04,
  anchorStiffness: 0.12,
  gravity: 0.02,
  anchorAnneal: 0,
  maxIterations: 64,
  tau: 0.004,
  convergence: 1e-4,
};
