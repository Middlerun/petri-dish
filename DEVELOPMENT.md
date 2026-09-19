# Codemaps — development state

A zoomable, pannable map of a codebase, as a VSCode extension. Directories are circles
containing their children's circles; area scales with content bytes. The design goal that
drives most of the architecture is **spatial memory**: the map has to stay put as files
change, or it is not a map.

Full design: `~/.claude/plans/i-want-to-create-typed-candle.md`.

**Status: Phase 1 complete.** The extension scans a real repository, lays it out, and
renders it with smooth zoom and pan. Layout is cold-start only — nothing is cached yet, so
positions are stable across identical inputs but not yet across file changes. That is
Phase 2, and it is the core of the project.

---

## What works today

| Area | State |
| --- | --- |
| Git scan (`git ls-tree`/`ls-files`/`diff`) | Working |
| Filesystem scan fallback | **Not implemented** — non-git workspaces show an error |
| Tree build + size aggregation | Working |
| Cold-start circle packing | Working, deterministic, invariants tested |
| Incremental / stable layout | **Not started** (Phase 2) |
| Layout cache | **Not started** (Phase 2) |
| Worker thread | **Not started** — scan and layout run on the extension host |
| WebGL2 instanced SDF renderer | Working, incl. context-loss recovery |
| Hierarchical culling + LOD | Working |
| Camera: cursor-anchored zoom, pan, inertia, fit-to-node | Working |
| Labels | Not started (Phase 3) |
| Open-file glow | Not started (Phase 3) |
| File watcher | Not started (Phase 3) |
| Styles / context menu / `.codemaps/styles.json` | Not started (Phase 4) |

Click a file to open it; double-click a directory to fly to it; `Esc` frames the whole repo.

## Running it

```bash
npm install && npm run build
```

Then **F5** in VSCode ("Run Extension") and run **Code Map: Open Map** from the
command palette. The launch config names no folder, so the development host
opens whatever you had open last — point it at a large repository rather than a toy
one; see the measurements below for why that matters.

The renderer harness is much faster to iterate on than the extension-host reload cycle:

```bash
npm run harness:data -- /path/to/repo   # dumps harness/tree.bin
npm run harness                         # serves http://127.0.0.1:8000
```

It runs the real renderer against real data in a plain browser, with a HUD showing
instance counts and cull timings, and exposes the view as `window.view`.

---

## Measured against the test repo

The target repository, measured 2026-09-22:

| | |
| --- | --- |
| Tracked files / directories / total nodes | 18,195 / 4,042 / **22,238** |
| **Files on disk excluding `.git` + `node_modules`** | **1,266,731** |
| `.claude/` (nested worktrees) · `.nx/` · `node_modules/` | 3,054,412 · 640,595 · 387,574 |
| File sizes | min **0** · p50 2,369 · p95 24,288 · max **18,147,475** |
| Depth | median 6, max 12 |
| Largest directory by direct children | 242 (`apps/etl/dbt/tests`) |

End-to-end on this repo: **scan 724 ms, tree build 20 ms, layout 18 ms** (~814 ms total).
Invariant check over all 22,238 nodes: **zero sibling overlaps, zero containment escapes.**

Renderer, whole repo in view at 1024×768: **2,188 instances, 0.30 ms** to cull and write the
instance buffer, in a single draw call. Zoomed into a leaf directory: 17 instances, 0.18 ms.

### Why the git scan is mandatory

A filesystem walk of the test repo enumerates **over a million** paths — `.claude/worktrees`
alone holds 3M files across nested checkouts. `git ls-tree -r -l HEAD` returns the real
18,195 with blob sizes in ~0.15 s CPU and applies `.gitignore` itself. This is not an
optimisation over walking the tree; it is the difference between working and not. The `fs`
fallback, when it is written, must prune ignored directories *during* traversal for the
same reason.

### Size scaling: `sizeExponent = 0.7`

Area is proportional to `bytes ** sizeExponent`. Measured file radii with the whole repo in
view (root = 900 px):

| exponent | median file | largest file | ratio | nodes ≥ 4 px |
| --- | --- | --- | --- | --- |
| 0.5 | 1.13 px | 10.5 px | 9× | 1,191 |
| **0.7** | **0.97 px** | **22.2 px** | **23×** | **1,180** |
| 1.0 (strict) | 0.60 px | 52.3 px | 88× | 878 |

The exponent barely moves the median — 18k files inside one circle are sub-pixel at full
zoom no matter what, which is what zoom is for. What it actually controls is how far the
outliers dominate: at strict proportionality the 18 MB lockfile is ~90× the median file and
visually swamps its neighbourhood. 0.7 keeps it prominent without letting it take over.
Settled; revisit only if it reads badly in practice.

### Packing efficiency

At the root, children occupy **46.5%** of the circle's area. `apps` (r≈7770) and `packages`
(r≈5433) sit side by side, and a circle bounding two large circles is inherently loose, so
the top and bottom of the root circle are empty. This is the known cost of circle packing
(the design estimated 35–45% waste per level) rather than a defect, and it was accepted when
circle packing was chosen over a space-filling Voronoi treemap. Worth revisiting only if
deep drill-down feels like too much scrolling in practice.

---

## Decisions made during implementation

**Tree crosses the webview boundary as raw `ArrayBuffer`s, not typed arrays.** This was the
Phase 0 spike, and it came out differently than the design assumed. VSCode's
`Webview.postMessage` takes no transfer list — the signature is `postMessage(message: any)`
— and the documentation is specific that only values that are literally `ArrayBuffer` get
the efficient path. A typed array falls back to the generic structured clone, which for a
22k-node tree means walking every element. So `toWire`/`fromWire` in `src/shared/protocol.ts`
send bare buffers and rebuild the views on the other side. Payload is **1.49 MB**.

Re-checked against `@types/vscode@1.138` (the newest published typings): still
`postMessage(message: any)`, so this is current behaviour and not an artifact of the
compatibility floor.

**Compatibility floor is VSCode 1.90 (June 2024), chosen from what the code needs.**
This may get published, so the floor is set by the APIs rather than by whatever happens to
be installed. Highest requirement in the whole design is **1.73** (`webview/context` menus,
Phase 4); `tabGroups` is 1.67 and `ArrayBuffer` in `postMessage` is 1.57. Everything else
is far older.

The binding constraint turned out to be tooling, not API. `@types/vscode` must be ≤
`engines.vscode`, and the extension host's Node version is fixed per release (authoritative
source is `.nvmrc` in the vscode repo):

| VSCode | Node | |
| --- | --- | --- |
| 1.75 | 16.14 | Node 16 is too old a floor to type against |
| 1.85 | 18.17.1 | clears every API, but forces vitest 3.x |
| **1.90** | **20.12.1** | **chosen** |
| 1.96 | 20.18.0 | |
| 1.104 | 22.18.0 | |

1.85 would have been the natural pick on API grounds alone, but Node 18 types force
`vitest@3`, and every `vitest` ≤ 4.1.10 carries a moderate advisory
([GHSA-82fw-gwwq-j7x9](https://github.com/advisories/GHSA-82fw-gwwq-j7x9), path traversal in
`@vitest/mocker`) whose only fix is a major bump. `vitest@4.1.11` is patched and accepts
Node 20 types, so moving the floor one notch to 1.90 buys a clean `npm audit` at the cost of
about seven months of reach. Worth it.

**What would force the floor up:** using an API newer than 1.73, or needing `vitest@5`
(Node 22+ types, i.e. VSCode 1.104+).

**Webview targets ES2022 and WebGL2.** VSCode 1.90 ships Chromium 122, which covers ES2022
comfortably. Newer hosts have WebGPU, but a single instanced draw call is already well
inside budget and WebGL2 works everywhere in range. Not worth revisiting unless profiling
says otherwise.

**Worker thread deferred to Phase 2.** At 814 ms for the full pipeline the extension host
blocks for under a second on open, which is acceptable while the layout is cold-start only.
It stops being acceptable once incremental relayout runs on every file save.

---

## Bugs found and fixed

**Initial framing was computed against a 0×0 canvas.** `MapView` framed the root once, at
construction, before layout had given the canvas a size, and never revisited it — so the map
rendered at ~1/1000th of the intended scale and the culler discarded everything. Fixed by
tracking whether the user has navigated yet and re-framing on resize until they have, which
is also the correct behaviour when someone resizes the panel before touching anything.

**A settled camera never redrew.** The render loop only draws when the camera reports
movement or the view is dirty, and `fitRoot()` requested a frame without marking it dirty.
Any camera move that landed exactly on target produced no redraw. Fixed with an explicit
`invalidate()` that every camera mutation now goes through.

---

## Notes for the next session

- **Phase 2 is the heart of the project**: unit-coordinate cache, warm-started relaxation
  solver, hysteresis, dirty propagation. `src/layout/` is already pure (no `vscode`, no DOM)
  so it stays unit-testable. Build the stability metrics harness *before* tuning constants —
  the design's `anchorStiffness = 0.12`, `padFrac = 0.05`, `gravity = 0.02`, `tau = 0.004`
  are educated guesses and the largest schedule risk in the project.
- **Not yet verified: the extension running inside VSCode.** Everything above was verified
  through the standalone harness and headless probes. Press F5 and confirm the panel path
  end to end.
- **Not yet measured: sustained frame time.** The harness reports cull/write CPU cost
  (0.30 ms) but frame pacing could not be measured reliably in a backgrounded browser tab,
  where `requestAnimationFrame` is throttled to 1 Hz. Needs a foreground window.
- **Watcher cost is the known hazard for Phase 3.** the test repo's `files.watcherExclude` covers
  `.nx`, `node_modules`, `build`, `dist` — but *not* `.claude/**` and its 3M files. Measure
  before building on a recursive watcher; the fallback is polling `git status --porcelain`,
  which matches where the sizes come from anyway.
- `harness/tree.bin` and `harness/.dump.mjs` are generated; both are gitignored.

## Toolchain

| | |
| --- | --- |
| Minimum editor | VSCode **1.90** — extension host Node **20.12** |
| Developed against | VSCode 1.138 — Electron 42, Chromium 148, Node 24.18.1 |
| TypeScript | 7.0 (native port) — a build-time tool, so unconstrained by the runtime floor |
| Bundler | esbuild 0.28 — `node20` for the host, `es2022` ESM for the webview |
| Tests | vitest 4.1.11 |

`npm audit` is clean. Note that the dev toolchain (TypeScript, esbuild, vitest) is free to
be current — only `@types/vscode`, `@types/node` and the esbuild `target`s are pinned by the
compatibility floor.
