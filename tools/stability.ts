import { emptyCache } from '../src/layout/cache.js';
import { cloneState, emptyState, relayout, type LayoutState } from '../src/layout/layoutTree.js';
import { DEFAULT_LAYOUT_CONFIG, type LayoutConfig } from '../src/layout/types.js';
import { readFile } from 'node:fs/promises';
import { isGitRepoWithCommits, scanGit, type ScannedFile } from '../src/worker/scanGit.js';
import { buildTree } from '../src/worker/tree.js';
import type { FlatTree } from '../src/layout/types.js';

/**
 * Measures how much the map moves when files change.
 *
 * The stability requirement is the whole point of the project, so it needs a number
 * rather than an impression. Everything is measured in **parent-relative unit
 * coordinates** — each node's offset from its parent divided by the parent's radius —
 * because the absolute scale of the map is meaningless: the entire tree breathes when
 * the repository grows, and that is invisible to a user. What a user would actually
 * notice is a node moving relative to its siblings.
 *
 *   npm run stability -- [repo] [--trials N]
 *   npm run stability -- --files harness/files.json
 *
 * `--files` reads a dump from `npm run harness:data` instead of scanning, so a repository
 * that is not on this machine can still be measured, and so two runs are guaranteed to be
 * looking at exactly the same tree.
 */

interface Child {
  name: string;
  ux: number;
  uy: number;
  /** Radius as a fraction of the parent's. */
  rel: number;
}

/** Children grouped by parent, since stability is judged per directory. */
type Snapshot = Map<string, Child[]>;

function snapshot(tree: FlatTree): Snapshot {
  const byParent: Snapshot = new Map();
  for (let i = 1; i < tree.n; i++) {
    const p = tree.parent[i]!;
    const pr = tree.r[p]!;
    if (pr <= 0) continue;
    const path = tree.paths[p]!;
    let list = byParent.get(path);
    if (!list) byParent.set(path, (list = []));
    list.push({
      name: tree.names[i]!,
      ux: (tree.x[i]! - tree.x[p]!) / pr,
      uy: (tree.y[i]! - tree.y[p]!) / pr,
      rel: tree.r[i]! / pr,
    });
  }
  return byParent;
}

interface Metrics {
  /** Residual move after removing each directory's uniform scale and translation. */
  medianAligned: number;
  p99Aligned: number;
  maxAligned: number;
  /** Raw move, including the directory breathing. Kept for contrast. */
  maxRaw: number;
  /** Children that genuinely changed place relative to their siblings. */
  rearranged: number;
  /** Directories whose internal arrangement changed by more than a rounding error. */
  dirsRearranged: number;
  survivors: number;
  solved: number;
  reused: number;
  ms: number;
}

/**
 * Best-fit uniform scale and translation mapping one arrangement onto another.
 *
 * A directory that gains a child grows, and every existing child's parent-relative
 * coordinate shrinks to match — but nothing has actually moved relative to anything
 * else, and on screen that reads as the directory breathing, not as a reshuffle.
 * Rotation is deliberately *not* fitted: the relaxation has nothing that would rotate an
 * arrangement, so a rotation would be a genuine loss of the user's spatial memory and
 * must show up in the residual rather than being absorbed.
 */
function align(a: readonly Child[], b: readonly Child[]): { scale: number; residuals: number[] } {
  const n = a.length;
  let ax = 0;
  let ay = 0;
  let bx = 0;
  let by = 0;
  for (let i = 0; i < n; i++) {
    ax += a[i]!.ux;
    ay += a[i]!.uy;
    bx += b[i]!.ux;
    by += b[i]!.uy;
  }
  ax /= n;
  ay /= n;
  bx /= n;
  by /= n;

  let dot = 0;
  let norm = 0;
  for (let i = 0; i < n; i++) {
    const cax = a[i]!.ux - ax;
    const cay = a[i]!.uy - ay;
    dot += cax * (b[i]!.ux - bx) + cay * (b[i]!.uy - by);
    norm += cax * cax + cay * cay;
  }
  const scale = norm > 1e-18 ? dot / norm : 1;

  const residuals: number[] = [];
  for (let i = 0; i < n; i++) {
    const rx = b[i]!.ux - bx - scale * (a[i]!.ux - ax);
    const ry = b[i]!.uy - by - scale * (a[i]!.uy - ay);
    // Expressed against the *new* scale, so it reads as a fraction of what is on screen.
    residuals.push(Math.hypot(rx, ry) / (scale || 1));
  }
  return { scale, residuals };
}

function compare(before: Snapshot, after: Snapshot): Omit<Metrics, 'solved' | 'reused' | 'ms'> {
  const aligned: number[] = [];
  let maxRaw = 0;
  let rearranged = 0;
  let dirsRearranged = 0;

  for (const [path, prev] of before) {
    const next = after.get(path);
    if (!next) continue;
    const byName = new Map(next.map((c) => [c.name, c]));

    const a: Child[] = [];
    const b: Child[] = [];
    for (const child of prev) {
      const match = byName.get(child.name);
      if (!match) continue; // deleted by the mutation
      a.push(child);
      b.push(match);
      maxRaw = Math.max(maxRaw, Math.hypot(match.ux - child.ux, match.uy - child.uy));
    }
    // Two points can always be fitted exactly by a scale and a translation, so a
    // directory that small tells us nothing and is left out of the aligned figures.
    if (a.length < 3) continue;

    const { residuals } = align(a, b);
    let dirty = false;
    for (const residual of residuals) {
      aligned.push(residual);
      if (residual > 0.001) {
        rearranged++;
        dirty = true;
      }
    }
    if (dirty) dirsRearranged++;
  }

  aligned.sort((x, y) => x - y);
  const q = (f: number) => aligned[Math.min(aligned.length - 1, Math.floor(aligned.length * f))] ?? 0;
  return {
    medianAligned: q(0.5),
    p99Aligned: q(0.99),
    maxAligned: aligned[aligned.length - 1] ?? 0,
    maxRaw,
    rearranged,
    dirsRearranged,
    survivors: aligned.length,
  };
}

type Mutation = { name: string; apply(files: ScannedFile[], rand: () => number): void };

const MUTATIONS: Mutation[] = [
  {
    name: 'edit file (+20%)',
    apply(files, rand) {
      const i = Math.floor(rand() * files.length);
      files[i] = { ...files[i]!, size: Math.round(files[i]!.size * 1.2) + 1 };
    },
  },
  {
    name: 'edit file (1 byte)',
    apply(files, rand) {
      const i = Math.floor(rand() * files.length);
      files[i] = { ...files[i]!, size: files[i]!.size + 1 };
    },
  },
  {
    name: 'add file',
    apply(files, rand) {
      const sibling = files[Math.floor(rand() * files.length)]!;
      const dir = sibling.path.includes('/') ? sibling.path.replace(/\/[^/]*$/, '/') : '';
      files.push({ path: `${dir}__added_${Math.floor(rand() * 1e9)}.ts`, size: 4096 });
    },
  },
  {
    name: 'delete file',
    apply(files, rand) {
      files.splice(Math.floor(rand() * files.length), 1);
    },
  },
  {
    name: 'add directory (5 files)',
    apply(files, rand) {
      const sibling = files[Math.floor(rand() * files.length)]!;
      const dir = sibling.path.includes('/') ? sibling.path.replace(/\/[^/]*$/, '/') : '';
      const tag = Math.floor(rand() * 1e9);
      for (let i = 0; i < 5; i++) {
        files.push({ path: `${dir}__newdir_${tag}/file${i}.ts`, size: 2048 + i * 512 });
      }
    },
  },
];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function layoutFrom(files: readonly ScannedFile[], state: LayoutState, cfg: LayoutConfig) {
  const tree = buildTree(files, 'root');
  const report = relayout(tree, state, cfg);
  return { tree, report };
}

function pct(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const repo = args.find((a) => !a.startsWith('--')) ?? process.cwd();
  const trialsArg = args.indexOf('--trials');
  const trials = trialsArg >= 0 ? Number(args[trialsArg + 1]) : 20;

  const filesArg = args.indexOf('--files');
  let scan: { files: ScannedFile[] };
  let source: string;
  if (filesArg >= 0) {
    const dump = JSON.parse(await readFile(args[filesArg + 1]!, 'utf8')) as { files: ScannedFile[] };
    scan = { files: dump.files };
    source = `${args[filesArg + 1]} (dump)`;
  } else {
    if (!(await isGitRepoWithCommits(repo))) {
      console.error(`${repo} is not a git repository with commits`);
      process.exit(1);
    }
    scan = await scanGit(repo);
    source = repo;
  }
  const overrides: Partial<LayoutConfig> = {};
  for (const key of ['anchorStiffness', 'padFrac', 'maxIterations', 'anchorSpread'] as const) {
    const at = args.indexOf(`--${key}`);
    if (at >= 0) overrides[key] = Number(args[at + 1]);
  }
  const cfg: LayoutConfig = { ...DEFAULT_LAYOUT_CONFIG, ...overrides };
  console.log(`source ${source}`);
  console.log(`${scan.files.length.toLocaleString()} files · ${trials} trials per mutation`);
  console.log(
    `config padFrac=${cfg.padFrac} parentPad=${cfg.parentPad} anchor=${cfg.anchorStiffness} ` +
      `spread=${cfg.anchorSpread} tau=${cfg.tau} iters=${cfg.maxIterations}\n`,
  );

  // Cold start once, then measure only incremental updates from that baseline.
  const state = emptyState(emptyCache());
  const cold = layoutFrom(scan.files, state, cfg);
  console.log(`cold start: ${cold.report.solved} directories solved in ${cold.report.ms}ms\n`);

  // A no-op relayout must be free and must move nothing. If this is not clean, none of
  // the numbers below mean anything.
  const noop = layoutFrom(scan.files, state, cfg);
  const noopDelta = compare(snapshot(cold.tree), snapshot(noop.tree));
  console.log(
    `idempotence: solved=${noop.report.solved} reused=${noop.report.reused} ` +
      `rearranged=${noopDelta.rearranged} ` +
      `maxResidual=${pct(noopDelta.maxAligned)} (${noop.report.ms}ms)\n`,
  );

  // A file set that was *arrived at* by editing, against the same file set laid out from
  // nothing. This is the property the whole `derived` experiment is for: under
  // `remembered` it is how far a working copy drifts from what a fresh clone would show,
  // and it can only grow with the number of edits.
  //
  // Comparing a cold start with another cold start would tell us nothing — both take the
  // same deterministic path — so the history has to be built first.
  const churned = scan.files.slice();
  {
    const rand = mulberry32(99);
    for (let i = 0; i < 200; i++) MUTATIONS[i % MUTATIONS.length]!.apply(churned, rand);
    const edited = layoutFrom(churned, cloneState(state), cfg).tree;
    const fresh = layoutFrom(churned, emptyState(emptyCache()), cfg).tree;
    const before = snapshot(edited);
    const after = snapshot(fresh);
    const delta = compare(before, after);
    console.log(
      `after 200 edits, against a fresh clone of the same files: ` +
        `median ${pct(delta.medianAligned)} p99 ${pct(delta.p99Aligned)} max ${pct(delta.maxAligned)} ` +
        `(${delta.dirsRearranged} directories differ)\n`,
    );
  }

  // Density: how much of each directory's circle its children actually occupy. A layout
  // that is still but sparse costs the reader zooming, so it is part of the trade.
  {
    let covered = 0;
    let area = 0;
    const kinds = { 'of files': [0, 0], 'of directories': [0, 0], mixed: [0, 0] } as Record<string, number[]>;
    const sizes: Record<string, number[]> = {
      '1': [0, 0],
      '2': [0, 0],
      '3-4': [0, 0],
      '5-16': [0, 0],
      '17+': [0, 0],
    };
    for (const p of Array.from({ length: cold.tree.n }, (_, i) => i)) {
      const kids = cold.tree.children[p]!;
      if (kids.length === 0) continue;
      const parent = cold.tree.r[p]! ** 2;
      let child = 0;
      for (const k of kids) child += cold.tree.r[k]! ** 2;
      area += parent;
      covered += child;
      const dirs = kids.filter((k) => cold.tree.isDir[k] === 1).length;
      const kind = dirs === 0 ? 'of files' : dirs === kids.length ? 'of directories' : 'mixed';
      kinds[kind]![0] += child;
      kinds[kind]![1] += parent;
      const size =
        kids.length === 1
          ? '1'
          : kids.length === 2
            ? '2'
            : kids.length <= 4
              ? '3-4'
              : kids.length <= 16
                ? '5-16'
                : '17+';
      sizes[size]![0] += child;
      sizes[size]![1] += parent;
    }
    console.log(`density: children fill ${pct(covered / area)} of their parent's circle`);
    for (const [name, [c, a]] of Object.entries(kinds)) {
      console.log(`  directory ${name.padEnd(16)} ${pct(c / (a || 1))}`);
    }
    for (const [name, [c, a]] of Object.entries(sizes)) {
      console.log(`  ${(name + ' children').padEnd(26)} ${pct(c / (a || 1))}`);
    }
    console.log();
  }

  // A layout that is stable but invalid is worthless, so check the hard invariants on
  // the real tree after a batch of incremental changes, not just on synthetic fixtures.
  {
    const state2: LayoutState = cloneState(state);
    const { tree } = layoutFrom(churned, state2, cfg);
    let overlap = 0;
    let escape = 0;
    for (let p = 0; p < tree.n; p++) {
      const kids = tree.children[p]!;
      for (const k of kids) {
        const reach = Math.hypot(tree.x[k]! - tree.x[p]!, tree.y[k]! - tree.y[p]!) + tree.r[k]!;
        escape = Math.max(escape, reach / tree.r[p]! - 1);
      }
      for (let i = 0; i < kids.length; i++) {
        for (let j = i + 1; j < kids.length; j++) {
          const a = kids[i]!;
          const b = kids[j]!;
          const need = tree.r[a]! + tree.r[b]!;
          const gap = Math.hypot(tree.x[a]! - tree.x[b]!, tree.y[a]! - tree.y[b]!) - need;
          overlap = Math.min(overlap, gap / need);
        }
      }
    }
    console.log(
      `after 200 mixed mutations: worstOverlap=${pct(-overlap)} worstEscape=${pct(escape)} ` +
        `(both must be 0.00%)\n`,
    );
  }

  // Round trips: a temporary change must leave no trace. Grow a file a lot, then put it
  // back, and compare every node's world position with the baseline.
  {
    let worst = 0;
    for (let t = 0; t < trials; t++) {
      const rand = mulberry32(0x5eed + t * 104729);
      const branch = cloneState(state);
      const baseline = layoutFrom(scan.files, branch, cfg).tree;
      const i = Math.floor(rand() * scan.files.length);
      const grown = scan.files.slice();
      grown[i] = { ...grown[i]!, size: grown[i]!.size * 20 + 50_000 };
      layoutFrom(grown, branch, cfg);
      const back = layoutFrom(scan.files, branch, cfg).tree;
      for (let n = 0; n < baseline.n; n++) {
        worst = Math.max(
          worst,
          Math.hypot(baseline.x[n]! - back.x[n]!, baseline.y[n]! - back.y[n]!) / baseline.r[0]!,
          Math.abs(baseline.r[n]! - back.r[n]!) / baseline.r[0]!,
        );
      }
    }
    console.log(
      `round trips (grow a file ×20, then restore): worst residual ${pct(worst)} of the root radius\n`,
    );
  }

  // Re-packing a directory throws its cached arrangement away and builds it again.
  //
  // This is where `remembered` shows its hand: on a directory that has accumulated edits,
  // the arrangement on screen is not the one the content implies, so re-packing jumps. It
  // has to be measured on directories that have actually drifted — re-packing one that
  // has not been touched since it was first packed reproduces it exactly either way, and
  // most directories are untouched. So the drifted set is identified first, by comparing
  // the edited cache against a cache built from the same files from nothing.
  {
    const branch = cloneState(state);
    layoutFrom(churned, branch, cfg);
    const baseline = layoutFrom(churned, branch, cfg).tree;
    const freshState = emptyState(emptyCache());
    layoutFrom(churned, freshState, cfg);

    const drifted = [...branch.cache.dirs.keys()].filter((dir) => {
      const edited = branch.cache.dirs.get(dir)!;
      const fresh = freshState.cache.dirs.get(dir);
      if (!fresh || edited.children.size < 4 || edited.children.size !== fresh.children.size) return false;
      for (const [key, u] of edited.children) {
        const v = fresh.children.get(key);
        if (!v || Math.hypot(u[0] - v[0], u[1] - v[1]) > 1e-6) return true;
      }
      return false;
    });

    console.log(
      `${drifted.length} of ${branch.cache.dirs.size} directories hold an arrangement the ` +
        `content alone would not produce`,
    );

    if (drifted.length === 0) {
      console.log('re-pack any directory: nothing to change\n');
    } else {
      const rand = mulberry32(31337);
      const medians: number[] = [];
      let worst = 0;
      for (let t = 0; t < trials; t++) {
        const trial = cloneState(branch);
        trial.cache.dirs.delete(drifted[Math.floor(rand() * drifted.length)]!);
        const after = layoutFrom(churned, trial, cfg).tree;
        const delta = compare(snapshot(baseline), snapshot(after));
        medians.push(delta.medianAligned);
        worst = Math.max(worst, delta.maxAligned);
      }
      medians.sort((a, b) => a - b);
      console.log(
        `re-pack one of those: median move ${pct(medians[medians.length >> 1] ?? 0)} ` +
          `worst ${pct(worst)}\n`,
      );
    }
  }

  const header = 'mutation                | solved | dirs~ | nodes~ | median | p99    | max    | rawmax | ms';
  console.log(header);
  console.log('-'.repeat(header.length));

  for (const mutation of MUTATIONS) {
    const agg: Metrics[] = [];
    for (let t = 0; t < trials; t++) {
      const rand = mulberry32(0x9e37 + t * 7919);
      // Each trial branches from the same baseline, so trials stay independent.
      const branchState: LayoutState = cloneState(state);
      const baseline = layoutFrom(scan.files, branchState, cfg);
      const before = snapshot(baseline.tree);

      const mutated = scan.files.slice();
      mutation.apply(mutated, rand);
      const after = layoutFrom(mutated, branchState, cfg);

      agg.push({
        ...compare(before, snapshot(after.tree)),
        solved: after.report.solved,
        reused: after.report.reused,
        ms: after.report.ms,
      });
    }

    const mean = (pick: (m: Metrics) => number): number => agg.reduce((s, m) => s + pick(m), 0) / agg.length;
    const worst = (pick: (m: Metrics) => number): number => Math.max(...agg.map(pick));

    console.log(
      `${mutation.name.padEnd(23)} | ` +
        `${mean((m) => m.solved)
          .toFixed(1)
          .padStart(6)} | ` +
        `${mean((m) => m.dirsRearranged)
          .toFixed(1)
          .padStart(5)} | ` +
        `${mean((m) => m.rearranged)
          .toFixed(1)
          .padStart(6)} | ` +
        `${pct(mean((m) => m.medianAligned)).padStart(6)} | ` +
        `${pct(mean((m) => m.p99Aligned)).padStart(6)} | ` +
        `${pct(worst((m) => m.maxAligned)).padStart(6)} | ` +
        `${pct(worst((m) => m.maxRaw)).padStart(6)} | ` +
        `${mean((m) => m.ms).toFixed(0)}`,
    );
  }

  console.log(
    '\nAll figures are fractions of the parent circle radius, after removing each ' +
      "directory's\nuniform scale and translation — a directory growing around its " +
      'children is breathing,\nnot rearranging. rawmax is the same worst case *without* ' +
      'that correction, for contrast.\ndirs~/nodes~ count directories and nodes whose ' +
      'arrangement genuinely changed.',
  );
}

await main();
