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
  /** How strongly a node is pulled toward the position its content implies. */
  anchorStiffness: number;
  maxIterations: number;
  /** Width of the ladder a file's radius is rounded to, in log space; see `quantiseRadius`. */
  tau: number;
  /** Fraction of the median sibling radius below which a solver step has converged. */
  convergence: number;
  /**
   * How far the outermost derived anchor lands, in multiples of the radius of a disc with
   * the same total area as the children. Only used by `placement: 'derived'`; larger is
   * more stable and less dense. See `idealAnchors`.
   */
  anchorSpread: number;
}

export const DEFAULT_LAYOUT_CONFIG: LayoutConfig = {
  minFileBytes: 256,
  sizeExponent: 0.7,
  padFrac: 0.05,
  parentPad: 0.04,
  anchorStiffness: 0.12,
  maxIterations: 64,
  tau: 0.004,
  convergence: 1e-4,
  anchorSpread: 1.0,
};
