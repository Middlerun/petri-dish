# Codemaps — development state

A zoomable, pannable map of a codebase, as a VSCode extension. Directories are circles
containing their children's circles; area scales with content bytes. The design goal that
drives most of the architecture is **spatial memory**: the map has to stay put as files
change, or it is not a map.

Full design: `~/.claude/plans/i-want-to-create-typed-candle.md`.

**Status: Phase 3 complete.** The extension scans a real repository, lays it out, renders
it with smooth zoom and pan, and — the part that matters — keeps the map still when files
change. A one-byte edit moves nothing at all; the most disruptive mutation measured moves
0.7% of nodes, 99% of them by less than 0.14% of their parent's radius.

Still to come: styling and the right-click menu (Phase 4), and moving the scan and solve
into a worker thread.

---

## What works today

| Area | State |
| --- | --- |
| Git scan (`git ls-tree`/`ls-files`/`diff`) | Working |
| Filesystem scan fallback | **Not implemented** — non-git workspaces show an error |
| Tree build + size aggregation | Working |
| Cold-start circle packing | Working, deterministic, invariants tested |
| Incremental / stable layout | Working — see the measurements below |
| Layout cache | Working, `workspaceStorage` or committed to the repo |
| Worker thread | **Not started** — scan and layout run on the extension host |
| WebGL2 instanced SDF renderer | Working, incl. context-loss recovery |
| Hierarchical culling + LOD | Working |
| Camera: cursor-anchored zoom, pan, inertia, fit-to-node | Working |
| Labels | Working — collision-rejected, largest-first |
| Open-file glow | Working — additive halo pass over files only |
| Reveal active file | Working — van Wijk fly-to, `followActiveEditor` off by default |
| Live updates | Working — no recursive watcher; see below |
| Styles / context menu / `.codemaps/styles.json` | Not started (Phase 4) |

Click a file to open it, middle-click to close it; double-click a directory to fly to it;
`Esc` frames the whole repo.

### Stability, measured

`npm run stability -- /path/to/repo` mutates the real repository and reports how far
the map moves. Figures are fractions of the parent circle's radius, after removing each
directory's uniform scale and translation — a directory growing around its children is
breathing, not rearranging, and a user would read it as a zoom rather than a reshuffle.

| mutation | dirs changed | nodes moved | median | p99 | worst |
| --- | --- | --- | --- | --- | --- |
| edit a file, +20% | 1.3 | 10.8 | 0.00% | 0.00% | 1.11% |
| **edit a file, 1 byte** | **0** | **0** | **0.00%** | **0.00%** | **0.00%** |
| add a file | 3.5 | 81.9 | 0.00% | 0.03% | 15.06% |
| **delete a file** | **0** | **0** | **0.00%** | **0.00%** | **0.00%** |
| add a directory of 5 files | 4.9 | 149.6 | 0.00% | 0.14% | 64.15% |

Out of 22,238 nodes. A no-op relayout re-solves **nothing** and moves nothing. After 200
mixed mutations the tree still has zero overlaps and zero containment escapes.

The worst case is always a small directory that genuinely gained a sibling: when four
tightly packed circles must accommodate a fifth, there is no arrangement where nobody
moves. That change is local, and it is where the user just added something.

## Running it

```bash
npm install && npm run build
```

Then **F5** in VSCode ("Run Extension") and run **Code Map: Open Map** from the
command palette. The launch config names no folder, so the development host
opens whatever you had open last — point it at a large repository rather than a toy
one; see the measurements below for why that matters.

### The edit loop

`npm run watch` runs as a background task for as long as the debug session is alive, so the
bundles are always current. What it takes to *see* a change depends on which side it landed
on:

| Changed | To see it |
| --- | --- |
| `src/webview/**`, shaders, `media/main.css` | **Nothing** — the webview reloads itself |
| `src/extension/**`, `src/worker/**` | `Developer: Reload Window` (⌘R in the dev host) |
| `src/layout/**`, `src/shared/**` | `Developer: Reload Window` — these bundle into both |

The webview reloads itself because development builds watch `media/` and re-render the
panel when the bundle changes (`watchBundleForDevelopment`). This is off for an installed
extension. Asset URLs carry a `?v=` stamp that changes on every render, so the iframe can
never sit on a cached copy of a bundle that has just been rebuilt.

`Developer: Reload Window` no longer loses the panel: a `WebviewPanelSerializer` restores
it and the map redraws by itself. The layout cache is reloaded from disk at the same time,
which makes a window reload a reasonable way to check that persistence works.

The renderer harness is still faster than either for pure renderer work, since it skips the
extension host entirely:

```bash
npm run harness:data -- /path/to/repo   # dumps harness/tree.bin
npm run harness                         # serves http://127.0.0.1:8000
```

It runs the real renderer against real data in a plain browser, with a HUD showing instance
counts and cull timings, and exposes the view as `window.view`.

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

## Phase 2: how the map stays still

Three mechanisms, and each turned out to be load-bearing.

**Unit coordinates.** Children are stored as offsets divided by the parent's radius. A
directory's radius changes on *any* content change beneath it, and storing positions this
way means the stored numbers are untouched and the subtree simply scales. That alone
removes the largest source of movement, for free.

**A shape fingerprint per directory**, hashing child names together with their radii
quantised in log space. If it matches the cache, the directory's stored arrangement is
reused untouched and its radius recovered in closed form — `R = max eᵢ / (1 - |uᵢ|)`, exact,
no iteration. Because a directory's own radius feeds its parent's fingerprint, changes
propagate upward exactly as far as they matter. This replaced a separate child-set hash
*and* a dirty-set: one fingerprint does the whole job.

**Warm-started relaxation.** When a directory does change, the solver repairs its previous
arrangement rather than building a new one. Collision corrections are split by inverse
area, so large directories behave as fixed landmarks while small files absorb the movement.
New nodes are placed by walking outward along a bearing derived from the hash of their
path, stopping at the first gap that fits — so a given path always sets off in the same
direction from its parent's centre, on every machine, and returns to the same place if it
is deleted and restored.

### Bugs found by measuring

**The first metric was wrong, and it was measuring the algorithm unfairly.** Raw
parent-relative displacement reported moves of up to 72%, which looked alarming. Nearly all
of it was a directory growing around children that had not moved at all: a five-child
directory gained a sixth, its enclosing circle grew 1.56×, and every child's unit
coordinate shrank by the same 0.64× — mean ratio 0.64 across all five. The metric now fits
and removes a per-directory uniform scale and translation, and reports the residual.
Rotation is deliberately *not* fitted: nothing in the solver rotates an arrangement, so a
rotation would be a genuine loss of spatial memory and must show up.

**Warm-start anchors were being compressed.** Unit coordinates describe only an
arrangement's shape, so lifting them back to absolute space needs a scale. Using the
*recovered* scale is wrong when a child has shrunk: every child is pulled inward while
radii stay put, manufacturing overlaps that never existed and forcing a directory that had
not really changed to rearrange. Within a session the previous scale is known exactly, so
anchors now reproduce previous positions to the last bit.

**The solver could finish with circles overlapping.** The anchor spring and the collision
term balance against each other, and a spring pulling a node into its neighbour holds the
system at equilibrium with a real overlap still present. A final phase now drops the spring
and relaxes until the constraint is satisfied. It exits on the invariant itself, not on step
size — a circle wedged between two larger ones receives corrections that nearly cancel, so
it creeps out slowly while every individual step looks converged. Synthetic fixtures passed
while the test repo still had a **19.4% overlap**; only checking the real tree caught it.

### Tuning: less fragile than expected

The plan called the empirical constants the largest schedule risk. Sweeping them against
the harness says otherwise. `anchorStiffness` has a **wide plateau**: 0.12, 0.3 and 0.6 give
bit-identical results, and only the extremes differ (0.01 is much worse at 70.8% worst-case;
0.99 churns more, 148 nodes against 121). With exact anchors the solver relaxes to the
*nearest* valid configuration, and the stiffness affects the path there, not the
destination.

Annealing the anchor to zero part-way through was tried and **rejected**: it halves the
worst single move but nearly doubles how much of the map churns (5.5 directories and 176
nodes against 4.2 and 121). One large move in a directory the user just added something to
is expected and local; hundreds of small moves scattered across the map is precisely what
erodes spatial memory. `anchorAnneal` is kept as a config knob, defaulting to 0.

## Phase 3 notes

**Labels are a 2D canvas over the GL one.** A node needs a couple of dozen pixels before
its name is legible, so only a few hundred are ever drawable at once — which makes a
signed-distance font atlas (build step, asset, second shader) a solution to a problem that
does not exist. Native canvas text also hints properly at small sizes and picks up the
editor's own font.

Labels are collision-rejected greedily, largest-first. Without it a directory's name and
its biggest child's name land on top of each other and neither is readable; with it, the
smaller one is dropped, which is both the less-wanted name and the one a slight zoom
reveals.

**Only files glow, and they glow as light rather than as colour.** Highlighting the
containing directories as well was tried and removed: every open file shares most of its
ancestors with the others and the root contains everything, so the emphasis spread across
the whole map and stopped distinguishing anything.

The halo cannot be a property of the file's circle: with the whole repository in view an
open file is a fraction of a pixel and is culled outright, so a glow that scaled with it
would vanish at exactly the zoom where it is the only way to find your work. The radius is
therefore clamped in *screen* space, with a floor so a halo is always large enough to
notice and a ceiling so it does not swallow the screen when zoomed in.

**It is accumulated with `max`, not added.** This is the part that took three attempts.
Drawing the halos straight onto the map with additive blending makes brightness depend on
how many happen to overlap: one file is faint, and a folder with eight open files sums
past white and blows out. Turning the per-file brightness down to control the cluster just
makes the single file invisible — the two cannot both be right while the compositing sums.

So the halos are rendered into an **offscreen field at half resolution** with
`blendEquation(MAX)`, and that field is applied to the scene once, additively. Overlapping
halos take the brighter of the two, so one file and eight files in the same folder produce
the same peak. Half resolution is deliberate: the bilinear upsample blurs the field for
free, which is exactly what a glow wants, and it quarters the fill cost of the widest
halos.

The falloff is a **shoulder term plus a core term**, and the split between them is the
shape control: weight towards the shoulder and the light spreads into a broad wash,
weight towards the core and it concentrates into a point. The sum is held just under 1
either way, because past that the centre clips flat against the framebuffer and stops
reading as light — it becomes an opaque disc pasted over the map, hiding the file it is
pointing at. For the same reason the file's own circle only gets a gentle brightness
lift; driving that up as well bleaches out the extension colour that says what kind of
file it is.

Current balance is towards the core: a concentrated centre with a contained halo, rather
than a diffuse cloud.

**Label threshold is deliberately high** (58 device pixels of radius, well above
legibility). A map covered in names is harder to read than one with a few, and anything
omitted is one zoom step away.

Two things make label drawing cheap, and both were found by watching the frame cost climb
to 13 ms at mid zoom. Font sizes are **quantised to half a pixel**, because the raw size
varies continuously with zoom and every cached text width was therefore a miss on every
frame — text measurement is by far the most expensive thing on this path. And truncation
**bisects** for the longest prefix that fits rather than scanning down one character at a
time, which costs one measurement per character. Together: 13 ms to 0.9 ms.

### Colour: contrast guaranteed, not hoped for

Directories were often hard to tell apart from the directory around them. Measured on
the test repo as perceived-lightness difference (OKLab ΔL) between each node and its parent:

| | median | minimum | below 0.04 | below 0.08 |
| --- | --- | --- | --- | --- |
| directory → parent, before | 0.021 | 0.000 | 83% | ~100% |
| **directory → parent, now** | **0.105** | **0.084** | **0%** | **0%** |
| file → parent, before | 0.366 | 0.102 | 0% | 0% |
| **file → parent, now** | **0.379** | **0.266** | **0%** | **0%** |

So the problem was not occasional. Directories had essentially no lightness contrast with
their parents; where they looked separated at all, it came from the one-pixel rim or a
lucky difference in hue. The old scheme had three compounding faults: a step of only
0.022 HSL lightness per level; HSL lightness is not perceptual, so the hue each directory
took from its name could add to that step, cancel it or reverse it; and the lightness
floor was reached at about depth nine, below which every level was identical.

`palette.ts` now builds contrast in:

- **Colours are assigned in OKLab/OKLCH** (`color.ts`), whose lightness tracks what the
  eye sees regardless of hue. Out-of-gamut requests give up chroma rather than being
  clipped per channel, because clipping moves lightness and lightness is what contrast
  depends on.
- **Each directory steps a guaranteed amount away from its actual parent**, not from a
  depth-based target. A dozen levels of visible steps cannot fit into the lightness range
  that still works as a dark background, so the step alternates direction: lighter if the
  parent is in the darker half of the range, darker otherwise. That fits any depth, and a
  test holds it at depth 40.
- **It is checked on the colours actually drawn.** Children are compared against their
  parent's colour *after* packing to 8 bits, with a small margin for rounding.
- **Files share one lightness**, well above the directory range, with hue by extension.
  Keeping lightness uniform means an extension never has to change colour to clear a
  particular folder, so every `.ts` is the same colour everywhere.
- Everything also goes through **`ensureContrast`**, which moves only lightness and keeps
  hue and chroma. With the default palette it never changes anything. It is there for
  styling: when directories can be coloured by hand, a user's choice will keep its hue
  but still be pushed clear of its parent.

Hue and step size come from a directory's *name*, so `src`, `components`, `__tests__` and
the like look alike wherever they appear. Directory chroma is higher than before (the old
HSL saturation of 0.16 at those lightnesses was close to grey), which makes the map more
colourful; `DIRECTORY_CHROMA` in `palette.ts` is the control if that is too much.

### Live updates without a recursive watcher

The obvious design is a `**/*` `FileSystemWatcher` over the workspace. Measured on
the test repo, that would cover **3,054,413 files under `.claude/` alone** — nested worktrees
that `files.watcherExclude` does not cover. Filtering events in the extension does not
help, because the cost is the OS-level watch itself. Polling `git status --porcelain`
instead costs ~300 ms of syscalls per pass (0.04 s user, 0.38 s system), too much for a
timer.

So nothing watches the tree. `MapSession` instead listens for:

| Source | Catches | Cost |
| --- | --- | --- |
| `onDidSaveTextDocument` | the case that happens constantly | one `stat` |
| `onDidCreate/Delete/RenameFiles` | file operations through VSCode | free |
| watcher on `.git/{index,HEAD}` | checkout, pull, commit, stash, rebase | **two files** |
| `onDidChangeWindowState` (focus) | anything an outside tool did | a debounced rescan |

Watching `.git/index` is the key move: every git operation that can change what is on
disk touches it, so two watched files replace three million.

A save takes the fast path — only the saved file is re-stat'd, then the tree is rebuilt
(~20 ms) and relayout runs (~20 ms, and usually re-solves nothing at all thanks to
hysteresis). Everything else triggers a full `scanGit`, which is ~700 ms and debounced.

**Known simplification:** every update resends the whole packed tree (1.49 MB) rather than
a geometry-only delta. A narrow update is awkward because node ids come from a depth-first
walk with siblings ordered by radius, so a radius change can renumber them. Matching by
path and sending only changed geometry is the fix if this proves costly; it has not been
measured yet.

**The glow vanished after a window reload.** Introduced when live updates moved into
`MapSession`: on ready, the host now only *schedules* the scan and then reports open
files immediately, so the report reached the webview before any tree existed and was
dropped. A rescan had a related flaw — it replaced the tree without re-applying the open
files, and the halo list kept node ids from the previous tree, which are renumbered on
every rebuild. The webview now keeps open files by path, the durable identifier, and
re-resolves them whenever the tree changes, so neither message order nor rescans matter.
This is the same rule the camera already follows: anchor on paths, never on node ids.
Not covered by an automated test, since `MapView` needs a WebGL context; checked in the
harness by replaying both sequences.

## Notes for the next session

- **Phase 4 is next**: per-directory styling, the in-webview context menu, procedural
  shader patterns, and `.codemaps/styles.json`.
- **Animated geometry transitions** were deferred. The stability work means updates are
  small, but they currently snap rather than easing over ~250 ms, which would make "the
  map barely moved" visibly obvious rather than merely true.
- **Still not verified: the extension running inside VSCode.** Everything is checked through
  the standalone harness, the stability harness and unit tests. Press F5 and confirm the
  panel path end to end, including that the layout cache survives a reload.
- **Still not measured: sustained frame time.** The renderer harness reports cull/write CPU
  cost (0.20 ms for 2,752 instances) but frame pacing could not be measured in a
  backgrounded browser tab, where `requestAnimationFrame` is throttled to 1 Hz.
- **Worker thread.** Scan plus relayout is ~800 ms on open and ~20-60 ms incrementally, all
  on the extension host. Acceptable now; move it before the watcher starts firing relayouts
  on every save.
- `harness/tree.bin`, `harness/.dump.mjs` and `harness/.stability.mjs` are generated and
  gitignored.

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
