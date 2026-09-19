import type { ScannedFile } from '../../src/worker/scanGit.js';

/** Deterministic PRNG, so a failing test always fails the same way. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SyntheticOptions {
  seed?: number;
  depth?: number;
  branching?: number;
  filesPerDir?: number;
}

/**
 * Builds a synthetic file list with a realistic size distribution: mostly small files
 * with a heavy tail, which is what actually stresses the packer.
 */
export function syntheticFiles(opts: SyntheticOptions = {}): ScannedFile[] {
  const { seed = 1, depth = 4, branching = 4, filesPerDir = 6 } = opts;
  const rand = mulberry32(seed);
  const files: ScannedFile[] = [];

  const walk = (prefix: string, level: number): void => {
    for (let f = 0; f < filesPerDir; f++) {
      // Log-uniform between ~100 bytes and ~1 MB, with an occasional large outlier.
      const magnitude = 2 + rand() * 4;
      const size = Math.round(10 ** magnitude) * (rand() < 0.02 ? 40 : 1);
      files.push({ path: `${prefix}file${f}.ts`, size });
    }
    if (level >= depth) return;
    for (let d = 0; d < branching; d++) walk(`${prefix}dir${d}/`, level + 1);
  };

  walk('', 0);
  return files;
}
