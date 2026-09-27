# Petri Dish — development state

A zoomable, pannable map of a codebase, as a VSCode extension. Directories are circles
containing their children's circles; area scales with content bytes. The design goal that
drives most of the architecture is **spatial memory**: the map has to stay put as files
change, or it is not a map.

Full design: `~/.claude/plans/i-want-to-create-typed-candle.md`.

**Status: Phase 5 complete, with work beyond it since.** Folders that git cannot describe are scanned by
walking the filesystem with `.gitignore` honoured; multi-root workspaces share one map; the
user can exclude paths and is protected from runaway scans; and the extension packages into
an 85 KB `.vsix`, with a README and a CI workflow.

Still to come: integration tests that run inside VSCode, and
— only for repositories several times larger than the test repo — a worker thread (see
"Extension host cost").

---

## What works today

| Area | State |
| --- | --- |
| Git scan (`git ls-tree`/`ls-files`/`diff`) | Working |
| Filesystem scan fallback | Working — honours nested `.gitignore`; agrees with git on the test repo |
| `petriDish.exclude`, `petriDish.maxFiles` | Working, for both scan strategies |
| Untrusted workspaces | Scanned without running git |
| Multi-root workspaces | Working — one map, each folder a directory beneath a shared root |
| Tree build + size aggregation | Working |
| Layout | Working — a pure function of the content; see the measurements below |
| Layout cache | Working — a memo only, `workspaceStorage` or committed to the repo |
| Worker thread | **Not started** — scan and layout run on the extension host |
| WebGL2 instanced SDF renderer | Working, incl. context-loss recovery |
| Hierarchical culling + LOD | Working |
| Camera: cursor-anchored zoom, pan, inertia, fit-to-node | Working |
| Labels | Working — collision-rejected, largest-first |
| Open-file glow | Working — halo field over files only; the file being edited gets a white-hot core |
| Focus ring on the edited file | Working — an outline in the theme's focus colour, once the file is more than a speck |
| Full name on hover | Working — the hovered name loses its truncation, at the same size and opacity |
| Symbolic links | Working — marked, target shown on hover, click goes to a target that is on the map |
| Follow-editor toggle | Working in the harness; a control on the map, not a setting |
| Reveal active file | Working — van Wijk fly-to, `followActiveEditor` off by default |
| Live updates | Working — no recursive watcher; see below |
| Styles: shape, colour, texture | Working — per directory, from the right-click menu |
| Stars | Working — a starred name shows at every zoom, with a size floor |
| Git status | Working — added, modified and deleted files marked; deleted files struck through |
| File pages and icons | Trial — files drawn as pages with the Explorer's icon, name below |
| `.petri-dish/styles.json` | Working — validated, saved atomically, watched for changes |
| Sidebar view | Working in the harness; not yet seen inside VSCode — see below |
| Packaging | `npm run package` → 85 KB `.vsix`; icon, README, CHANGELOG, LICENSE |
| CI | GitHub Actions workflow written; the remote is on GitHub, but no run has been looked at |

Click a file to open it, middle-click to close it; double-click a directory to fly to it;
`Esc` frames the whole repo. Clicking a symbolic link whose target is also on the map goes
to the target instead.

### Stability, measured

`npm run stability -- /path/to/repo` mutates the real repository and reports how far
the map moves. Figures are fractions of the parent circle's radius, after removing each
directory's uniform scale and translation — a directory growing around its children is
breathing, not rearranging, and a user would read it as a zoom rather than a reshuffle.

| mutation | dirs changed | nodes moved | median | p99 | worst |
| --- | --- | --- | --- | --- | --- |
| edit a file, +20% | 1.3 | 59.1 | 0.00% | 0.03% | 25.09% |
| **edit a file, 1 byte** | **0.1** | **1.9** | **0.00%** | **0.00%** | **4.65%** |
| add a file | 2.0 | 93.5 | 0.00% | 0.04% | 31.03% |
| delete a file | 2.5 | 87.8 | 0.00% | 0.03% | 58.29% |
| add a directory of 5 files | 3.8 | 116.5 | 0.00% | 0.07% | 55.20% |

Out of 22,238 nodes. A no-op relayout re-solves **nothing** and moves nothing. After 200
mixed mutations the tree still has zero overlaps and zero containment escapes.

And the property those figures exist to serve:

| | |
| --- | --- |
| After 200 edits, against a fresh clone of the same files | **0 directories differ** |
| Directories holding an arrangement the content would not produce | **0 of 4,083** |
| Re-packing a directory | **nothing to change** |
| Grow a file ×20 and restore it | **0.00%** residual |

A one-byte edit usually moves nothing, and occasionally moves a little: a file's radius is
rounded to a ladder, and one edit in a few hundred lands on the far side of a rung. That is
the cost of the ladder being stateless, and it is a fraction of a percent of a directory.

The worst case is always a small directory that genuinely gained a sibling: when four
tightly packed circles must accommodate a fifth, there is no arrangement where nobody
moves. That change is local, and it is where the user just added something.

## Running it

```bash
npm install && npm run build
```

Formatting is Prettier, pinned in `devDependencies` and configured in `.prettierrc`
(single quotes, 110 columns). `npm run format` reformats everything. `npm run package` builds
the `.vsix`.

Then **F5** in VSCode ("Run Extension") and click the **Petri Dish** icon in the
Activity Bar, or run **Petri Dish: Open in Editor** from the command palette for a full-size
tab. The launch config names no folder, so the development host opens
whatever you had open last — point it at a large repository rather than a toy one; see
the measurements below for why that matters.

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
npm run harness:data -- /path/to/repo   # dumps harness/files.json
npm run harness                         # serves http://127.0.0.1:8000
```

It runs the real renderer *and the real layout* against real data in a plain browser,
standing in for the extension host: it keeps layout state, styles and the open-file set,
and re-lays-out on restyle just as `MapSession` does. The right-click menu works there too.
A HUD shows instance counts, cull and layout timings. `window.view`, `window.sheet` and
`window.layOut()` are exposed for scripted checks.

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
fallback prunes ignored directories *during* traversal for the same reason, and with that it
is usable here too — see Phase 5.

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

**Two-finger panning, as in Figma.** On a trackpad, a two-finger scroll pans and a pinch
zooms. A mouse wheel still zooms, having no other way to, and ⌘ or Ctrl makes any scroll
zoom.

Both devices send the same wheel event, so `wheel.ts` tells them apart by the deltas:

- lines rather than pixels, or a legacy delta in whole steps of 120, is a notched wheel
- Chromium reports a trackpad's legacy delta as exactly −3× its pixel delta
- any sideways movement is a trackpad
- without the legacy delta, a wheel's steps are whole and large

The first event of a gesture decides it for the rest, until a 250 ms pause, so a scroll
can't flip between panning and zooming half-way. A trackpad scroll pans at once
(`Camera.scrollBy`), without the easing a wheel zoom gets: its motion is already smooth and
the system supplies the momentum, so easing would only add lag behind the fingers.

A pinch zooms in proportion to the fingers: fingers twice as far apart, the map twice the
size. Chromium delivers a pinch of scale `s` as a Ctrl-flagged wheel event with a total
delta of `−100·ln(s)`, so the map zooms by `2^(−delta / 100·ln 2)` (`pinchFactor`).

That took three attempts, because pinches weren't reaching the pinch code at all (below).
While they weren't, Chromium's figure seemed too weak, and a hand measurement of about −20
per doubling was tried. Once pinches arrived, that zoomed about 100× for one recorded pinch
totalling −123, where Chromium's figure gives about 6×.

The zoom is applied at once (`Camera.zoomNow`), so the map stays locked to the fingers
mid-gesture. A pinch is recognised on its own (`isPinch`: Ctrl set, and not a wheel notch),
never by the scroll classifier, which could judge a pinch's first event a wheel's. It is
told apart from Ctrl held over a mouse wheel by its pixel delta alone, which is small and
fractional. The legacy delta can't be used: VSCode's Chromium sets it to 120 on every pinch
event, whatever the pinch's size. Reading that as a wheel notch sent every pinch down the
wheel path at about a tenth of the strength, which is why changing the pinch constant at
first made no difference.

**Zooming let the map drift under the cursor.** A wheel tick set a target scale and a target
position chosen to keep the cursor's point fixed. The camera then eased towards each
separately. That combination only puts the point back under the cursor when the ease
ends. Each tick arriving mid-ease also anchored on a point that had already slid, so the
error built up — 24 px over a ten-tick scroll in the test. Now only the scale eases, and the
position is derived from the anchor on every frame. The point under the cursor holds to
within 1e-13 px in the harness, frame by frame. A drag, a fly-to or the map's edge takes
over from the anchor. At the edge the bounds win, so zooming out there can still shift the
view.

---

## How the map stays still

The map is a **function of the repository's content**. Lay the same files out on two
machines, or on one machine that reached them by a hundred edits, and you get the same
arrangement to the last bit. Nothing is remembered; the cache is a memo for a function,
and throwing it away costs time and changes nothing.

That was not the original design, and the difference is worth stating plainly, because the
first version *measured* better. It anchored each child where it had last been placed, so
an edit moved almost nothing — but the map then depended on the order edits had happened
in. Two people at the same commit saw different maps. Re-packing a directory rearranged it,
which was the tell: what was on screen was not what the files implied. A gap left by a
deleted file stayed open forever. The cache had a format version and a migration, because
it held the layout rather than a note about it.

Four mechanisms, and each is load-bearing.

**Unit coordinates.** Children are stored as offsets divided by the parent's radius. A
directory's radius changes on *any* content change beneath it, and storing positions this
way means the stored numbers are untouched and the subtree simply scales. That alone
removes the largest source of movement, for free.

**An anchor derived from the content** (`anchors.ts`). Every child has a position it wants,
worked out from the sibling set alone: a bearing from the hash of its path, and a distance
from where the cumulative area of everything larger than it runs out. So a path always lies
in the same direction from its parent's centre — in every clone, on every machine, and
again after the file is deleted and restored — while large children gather near the middle
and small ones toward the rim.

**A projection onto non-overlapping.** The anchors ask for a packing with no gaps at all,
which is impossible, so the solver opens them out until nothing overlaps and stops. Because
it starts from the anchors and moves as little as it can, the result is determined by the
content and not by the path taken to it. Collision corrections are split by inverse area,
so large directories behave as fixed landmarks while small files absorb the movement.

**A shape fingerprint per directory**, hashing child names together with their exact radii.
If it matches the cache, the directory's stored arrangement is reused and its radius
recovered in closed form — `R = max eᵢ / (1 - |uᵢ|)`, exact, no iteration. Because a
directory's own radius feeds its parent's fingerprint, work propagates upward exactly as
far as it matters. This is now purely an optimisation: the reused answer is the answer the
solver would have produced.

### Radii are rounded, not remembered

A file's exact byte count is noise — every save moves it — so its radius is rounded to a
ladder of `tau`-wide steps in log space (`quantiseRadius`). An ordinary edit leaves the
radius bit-identical, so no fingerprint changes, so nothing is re-solved and nothing moves.

This replaced **hysteresis**, which held a node at its previous radius until the true one
had moved by `tau`. It did the same job, but a radius then depended on the radii before it:
two people at the same commit could disagree about how big a file was, according to how
they had got there. It was the last piece of history in the system, and it left 115
directories out of 4,083 holding an arrangement their content did not imply.

A ladder had been rejected for this once, on the grounds that a value sitting on a boundary
flaps between two rungs. It does. But each flap is a fraction of a percent of a radius, it
is *deterministic* — the same bytes always give the same rung — and the layout now varies
continuously with the radius rather than re-solving from remembered positions. Flapping
between two maps everyone agrees on is worth more than a drift nobody can reproduce.

Only files are rounded. A directory's radius follows from its contents, and rounding that
as well would cost a shaped directory the guarantee that it covers the area its circle did
— by half a rung, which a test notices.

### The fingerprint has to be exact

Bucketing radii in the fingerprint, as it once did, left a leak: a directory could reuse an
arrangement computed for slightly different sizes. Hashing the exact bits closed it, and
took the 33 remaining drifted directories to zero.

That change immediately exposed a second leak, and it was one bit wide. The solve path
computed a directory's radius as `max(|pos| + eff)`; the reuse path recovered it from the
stored units. The two agree mathematically but not to the last bit, and a directory's
radius is part of its parent's fingerprint — so an unchanged directory looked changed and
re-solved every single pass. Both paths now derive it by the same formula.

### Bugs found by measuring

**The first metric was wrong, and it was measuring the algorithm unfairly.** Raw
parent-relative displacement reported moves of up to 72%, which looked alarming. Nearly all
of it was a directory growing around children that had not moved at all: a five-child
directory gained a sixth, its enclosing circle grew 1.56×, and every child's unit
coordinate shrank by the same 0.64× — mean ratio 0.64 across all five. The metric now fits
and removes a per-directory uniform scale and translation, and reports the residual.
Rotation is deliberately *not* fitted: nothing in the solver rotates an arrangement, so a
rotation would be a genuine loss of spatial memory and must show up.

**Two checks in the harness were measuring nothing.** "Do two cold starts agree" and "does
re-packing change anything" both compared a cold start against a cold start, which take the
same deterministic path, so both reported a clean 0.00% while the map was in fact drifting
badly. They now build 200 edits of history first, and the old design scored p99 **1848%**
and a re-pack that moved things by **5281%** of the parent radius. A check that cannot fail
is worse than no check: it reads as evidence.

**The solver could finish with circles overlapping.** The anchor spring and the collision
term balance against each other, and a spring pulling a node into its neighbour holds the
system at equilibrium with a real overlap still present. A final phase now drops the spring
and relaxes until the constraint is satisfied. It exits on the invariant itself, not on step
size — a circle wedged between two larger ones receives corrections that nearly cancel, so
it creeps out slowly while every individual step looks converged. Synthetic fixtures passed
while the test repo still had a **19.4% overlap**; only checking the real tree caught it.

### Density: two bugs, not a tuning problem

Derived anchors started at **32.0%** of each parent's circle against the old design's
60.9%, which looked like the inherent price of not remembering anything. It was not; it was
two mistakes.

Each child was placed at the *midpoint* of its own share of the cumulative area, so a lone
child sat at 0.707 of the radius and its parent had to be 1.76× bigger than it needed —
giving exactly the 32% that was being measured. Directories with a single child are the
most common kind there is (1,738 of 3,903 here), so that one line cost more than everything
else combined. Using the *start* of the band puts the largest child at the centre, where it
belongs: **32.4% → 90.7%** for those directories.

The second was that the arrangement was not centred. A parent's radius is measured from the
origin, and the anchors put the largest child at the centre with everything else around one
side of it, so two children ended up in a parent half again as large as they needed.
Centring on the smallest enclosing circle took two-child directories from 32.5% to 60.9%.
It is invisible, because every child moves together.

Together: **47.5%**, against 60.9% for the design that remembered everything. The map is
about 13% larger linearly for the same content.

| children | derived | remembered |
| --- | --- | --- |
| 1 | 92.5% | 92.5% |
| 2 | 60.9% | 60.4% |
| 3–4 | 56.8% | 62.4% |
| 5–16 | 59.5% | 68.2% |
| **17+** | **45.4%** | **59.6%** |

The remaining gap is entirely in large directories, where hashed bearings clump: a Poisson
process on the circle leaves voids, and the parent has to be big enough to hold the clumps.
Two fixes were measured and **rejected**, both on the same trade. Drawing each child inward
along its own bearing after solving gains 1.8 points and takes the worst single move from
22% to 62%. Laying the children along a spiral in size order — sunflower packing — gains
two or three points, and costs five to sixteen times the stability, because it makes every
bearing a function of every sibling's size, so an ordinary edit rotates the directory. The
clumps are the price of a bearing that never moves.

### Solver performance

Working the whole layout out on every change, rather than patching it, made the solver the
cost centre: a cold start went from 74 ms to **6663 ms**. Four changes took it to **753 ms**,
and three of them are exact — the benchmark digests the whole answer, so "faster" can be
told from "different".

| | cold start | |
| --- | --- | --- |
| baseline | 3012 ms | *(leaf directories only)* |
| over-relax the projection (ω = 1.7) | 1042 ms | answer differs slightly |
| brute force below 512 siblings | 674 ms | identical |
| neighbour list with a margin | 367 ms | identical |
| retuned thresholds | 191 ms | identical |

**Over-relaxation.** Each pair only undid its own overlap, so a circle in a crowd was
nudged out a fraction at a time — 529 passes for a large directory. Stepping 1.7× the
overlap collapses that; above 2 the system oscillates instead.

**Brute force for small directories.** Building a quadtree costs an insertion and a
traversal per node *before a single pair is tested*, and it ran every iteration. For a
dozen children that dwarfs the sixty distance checks it saves, and most directories are
that small.

**A neighbour list with a margin.** The arrangement barely changes between passes, so
re-deriving which circles are near which was near-pure waste. The list is rebuilt only once
combined movement closes the margin, which makes it exact rather than approximate — two
circles can only come into contact after it was built if between them they have closed the
margin.

**A stall escape**, which turned out to be a correctness fix rather than a speed one. Above
about two thousand siblings the projection hit its iteration cap and gave up *with circles
still overlapping* — 7.3% at five thousand. When progress stalls over a window, the
arrangement is now scaled up about its centre, which divides every overlap by the same
factor without rearranging anything, and a directory's contents growing uniformly reads as
a zoom. Nothing in a real repository triggers it: the largest directory here has 242
children.

| synthetic directory | before | after |
| --- | --- | --- |
| 1,000 children | 650 ms, no overlap | 424 ms, no overlap |
| 2,000 | 3134 ms, **0.43% overlap** | 838 ms, none |
| 5,000 | 10240 ms, **7.34% overlap** | 3103 ms, none |

### Tuning: less fragile than expected

The plan called the empirical constants the largest schedule risk. Sweeping them against
the harness says otherwise. `anchorStiffness` has a **wide plateau**: 0.12, 0.3 and 0.6 give
bit-identical results, and only the extremes differ. With exact anchors the solver relaxes
to the *nearest* valid configuration, and the stiffness affects the path there, not the
destination.

`anchorSpread` is the one knob that matters, and it trades density against stillness. At 1
the anchors ask for a packing with no gaps, and the projection opens them out to whatever
is achievable — which is *denser* than starting them apart and leaving them there. Below 1
it is denser still, but the further the solver has to move a child from where the content
put it, the less the result is determined by the content: at 0.6 the density gains two
points and the drift after 200 edits goes from a p99 of 1.6% to 30%.

`gravity`, `anchorAnneal` and the hash-bearing seed for new nodes are **gone**. They existed
to settle a child that had no remembered position, and now every child has one.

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

**The file being edited is deliberately the exception** to that last rule. Its halo is
kept out of the field and painted over everything in a third, full-resolution pass, with
a sharp extra term (`t^32`, weighted by `ACTIVE_GLOW_BOOST`, 1.0) that pushes only its
middle past 1, so it clips to a small solid-white core — about 3% of the halo's radius.
The shoulder around it is held at 80% (the alpha of `ACTIVE_GLOW_COLOR`): painted over
the map rather than added, a full-strength shoulder washes a wide area out to near-white
and the core stops reading as a point. Scaling the whole profile up was tried first and
had the same problem worse.
Painted rather than added, because added light only brightens what is underneath and
would never reach white over a dark directory. It uses the same size curve as other halos
with a larger floor and cap, and is never smaller than 2.5× the file, so up close the
white covers the file's middle instead of sitting inside it as a spot. A version tinted
in the theme's focus colour was tried and dropped: brightness alone is more obvious.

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
  hue and chroma. With the default ranges it never changes anything; it keeps the guarantee
  honest if either range is changed. Hand-picked colours (Phase 4) bypass it deliberately.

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
(~20 ms) and relayout runs (~20 ms, and usually re-solves nothing at all, because a file's
radius is rounded to a ladder and an ordinary edit leaves it on the same rung). Everything else triggers a full `scanGit`, which is ~700 ms and debounced.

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

## Phase 4: styling

A directory can be given a **shape** (circle, rounded square, pentagon, hexagon, octagon),
a **colour** (twelve presets or any custom colour) and a **texture** (dots, hatch,
cross-hatch, rings, grid, grain) with a size. Styles apply to exactly the directory they are
set on; nothing cascades to subdirectories. Files are never styled — they keep the colour of
their type.

Defaults are never stored. With nothing inherited, "circle" and "solid" mean the same as not
setting the property, and a texture size does nothing without a texture (or at its default of
1), so all of these are removed on the way into the file — choosing Circle on a directory whose
only style was a shape removes its entry entirely. `storableStyle` in `shared/styles.ts` is the
single place that decides this; the menu, the host and the file reader all go through it, so
they cannot disagree. An entry that is nothing but defaults is dropped quietly, since it is
redundant rather than wrong.

**Shapes are a layout property, not just a drawing one.** Children are packed into a
circle, and a non-circular shape covers only part of it — a pentagon 76%. Drawing a shape in
the old circle leaves children spilling out of it. So a shaped directory is laid out a
little larger among its siblings, and its children go inside the shape's inscribed circle.

How much larger took two attempts. The first grew each shaped directory until its contents
fitted at full size (1/inradius: ×2 for a triangle), with shapes cascading to
subdirectories. Styling `packages` as a hexagon then made it several times its real size:
each nested level multiplied by another 1.155, about ×4 over ten levels, and a triangle
cascade would have been ~1000×. It also cost 1,456 ms, because every directory in the
subtree changed size and had to be re-solved.

Now growth **preserves area**: a shaped directory grows just enough that its visible shape
has the same area as the circle it replaces (`shapeGrowth` = 1/√area-fraction), so its size
next to its siblings still reflects its bytes. Its contents are scaled down slightly to fit
the inscribed circle (`contentScale`: octagon 0.97, hexagon 0.95, pentagon 0.93, rounded
square 0.90). The trade is deliberate — as Phase 2 established, a uniform scale of a subtree
reads as a zoom once you look inside it, whereas a directory the wrong size next to its
siblings is plainly wrong. With no cascading, growth can only compound where someone has
explicitly shaped nested directories. Restyling `packages` as a hexagon now changes the whole
map's scale by 6% and takes 72 ms.

A directory's internal arrangement is stored relative to its contents, so changing its shape
never rearranges what is inside it — tested to nine decimal places. Only its neighbours move,
and they move back if the shape is reverted (see the round-trip bug below).

Shape geometry lives in `src/shared/shapes.ts` as exact signed distance functions, used for
layout (inradius, area), for picking and for the menu previews. `node.frag` evaluates the
same functions on the GPU and has to be kept in step by hand; its constants are the TS
module's literals. Areas are integrated from the distance functions rather than written by
hand, so they cannot drift from the drawing; tests check them against the closed forms.

**Picking follows the drawn shape**, so clicking the empty corner of a triangle's circle
selects whatever the triangle sits in.

**Textures are procedural** in `node.frag`, laid out in node-local space so they move and
scale with their directory. Each fades to plain fill once a cycle drops to a few pixels,
where it could only alias into moiré.

**The menu is HTML inside the webview.** VSCode's native webview menus attach to DOM
elements, but the map is a canvas, and they can only list fixed commands — no swatches, no
previews, no slider, no hover preview. It is styled with VSCode's menu theme colours, built
from DOM nodes only (never HTML strings), and its shape and texture tiles are drawn with the
same distance functions as the map, so a tile is exactly what clicking it gives. Hovering
previews on the map (≈3 ms per hover to re-resolve and recolour 22k nodes); clicking saves
and leaves the menu open. `data-vscode-context` suppresses VSCode's own Cut/Copy/Paste menu.

**`.petri-dish/styles.json` is untrusted input** — it arrives with any clone. Every field is
validated separately and anything unrecognised is dropped, with one warning per session;
colours are only accepted as `#rrggbb`; paths are checked; the sheet is capped at 10,000
entries and the file at 1 MB; records crossing the webview boundary are null-prototype
objects, so no path can reach `__proto__`. It is written with sorted keys for clean diffs,
atomically, and watched, so a teammate's changes arriving by `git pull` restyle the map live.
A watcher event for our own save is recognised and ignored.

**A chosen colour changes that directory and nothing else.** Default colours are computed
from the tree alone, ignoring styles, once per tree; chosen colours are painted over them
exactly as picked. Recolouring `packages` changes one node of 22,238. Nothing is adjusted for
contrast in either direction — the chosen colour is not nudged away from its surroundings,
and its subdirectories do not shift to make room for it — so the contrast guarantee covers
the default colours, and a hand-picked colour is the user's call. An earlier version stepped
each default subdirectory away from its parent's *actual* colour, so recolouring a directory
rippled through its whole subtree.

**The shape set was trimmed to shapes that fill their circle well.** Square, triangle and
star were offered at first and removed: they left 21%, 40% and 47% of the shape's area
outside the inscribed circle the children use, which looked sparse, and shrank their
contents to as little as 73%. Packing children to fill each polygon properly was
considered and rejected as not worth its complexity — it would need a containment-aware
solver, and would rearrange a directory's contents whenever its shape changed. The remaining polygons leave at most 19% unused (rounded square) and the pentagon
and octagon replace the variety lost. Styles naming a removed shape simply lose the shape.

### Bugs found while building Phase 4

**Every update reset the view to the whole repository.** `setTree` re-framed the root
unconditionally, so since live updates landed, every save, every return to the window and
every git operation threw the user back out — and every restyle would have too. The view is
now anchored to the node under the centre of the screen, by path, in that node's own frame,
and restored after each new tree. Checked with a tree that is unchanged and one where every
coordinate has been scaled and shifted: the anchor node stays at the same screen position
and size to two decimal places.

**Trying a shape and reverting it left the map inflated.** Neighbours pushed aside by a
triangle stayed pushed aside after it went back to a circle: `packages` returned to its exact
size, but the root stayed 12% larger than before, so everything looked shrunken inside it.
The cause was general, not specific to shapes — the cache recorded where each node *was*,
so a node pushed by a neighbour that grew had that position become its new normal, and any
temporary growth (a large file added and later removed) did the same.

The fix at the time was to record each child's **home** as well, the position it was first
given, and to anchor it there. That worked, and it is also the clearest example of the
deeper problem: a second layer of memory, added to paper over the first. The layout is now
worked out from the content on every pass, so there is nothing to push permanently out of
place and no home to remember — a shape tried and reverted, or a file grown and restored,
returns to the last bit because the content it is derived from is the same content. Homes
went with the cache's version 3.

**The startup hint reappeared on every tree.** Harmless while trees arrived once; not now
that they arrive on every save.

**Opening the menu previewed every shaped directory as a circle.** The menu focused its
first item on opening, for keyboard use. Focusing a choice previews it, and the first item
is the circle tile. The map showed a circle until another tile was hovered and left. Now
the menu itself takes focus, so nothing is previewed until a choice is actually hovered or
navigated to, and the arrow keys still start from the top.

## Files as pages, with the Explorer's icons

Each file is drawn as a page with a folded corner, the icon the Explorer would show on it,
and its name below. Only the drawing changes. The layout still packs files as circles, and
each page sits inside its circle, so positions are exactly as before.

**Getting the icons.** VSCode has no API that gives an extension the Explorer's icon for
a file; `ThemeIcon.File` only works in tree views and pickers. File icon themes are a
documented JSON format inside the extension that provides them, though, so
`IconTheme.ts` reads it directly:

- `workbench.iconTheme` names the theme; unset means `vs-seti`.
- The providing extension is found in `vscode.extensions.all`.
- The file is parsed allowing comments and trailing commas, as VSCode does.
- Every installed language's `extensions` and `filenames` go along too, since a theme maps
  most files through their language.

`buildIconTheme` validates everything, and `resolveIcon` matches the Explorer's order:

1. exact name
2. longest extension, where a leading dot counts, so `.eslintrc.json` tries
   `eslintrc.json` then `json`
3. language
4. the default

Lookups are own-property only: the tables cross the webview boundary and come back with a
prototype, and a file named `constructor` must not find `Object`'s.

**Always the light variants.** The page is light whatever the editor theme, so the
theme's `light` associations are always used. Seti's light colours are the ones meant for
a light background.

**Loading.** Seti is a font of glyphs (`seti.woff`), each with a colour. Other themes use
image files. Both are drawn on the 2D label canvas rather than through WebGL: the canvas
draws either sharply at any size with no texture atlas, and only a few hundred files are
ever big enough at once. The webview is allowed to load from the theme extension's
folder. That folder is found without reading anything, so it goes into the webview's
options when the webview is created. A theme change re-reads everything and widens the
allowed folders if needed, and `extensions.onDidChange` covers a theme or language being
installed.

**The page.** `FILE_SHAPE` is now a page, not a square: a rectangle in the upper part of
the circle, with its top-right corner cut at 45°. The folded flap is shaded darker and
there is a fine darker edge. The page and name are sized to fill as much of the circle as
they can:

- The page is 1.0 × 1.26 radii, and its top corners sit at 99.5% of the radius.
- The name is 17% of the radius, up to 24 px.
- The name's line is as low as still leaves it 1.45 radii of width.

**Clicking and hovering.** A file is hit on its page, its name, or the gap between them,
and nowhere else in its circle. A click in the empty part of the circle goes to the
directory, as a click between files always has. The page is hit by its distance function.
The name's width depends on the text as drawn, so the label pass returns where it put each
file's name, and the gap between that and the page (`FileNameHit`). Pointer events check
those from the last frame before falling back to the shapes.

Hovering a file draws a file-manager-style rounded highlight around its page, gap and
name — exactly the area that opens it. It is drawn on the label layer with
`destination-over`, so it goes behind the icons and text already there without a second
layout pass. The cursor becomes a pointer over a file, and leaving the map clears the
hover.

**Zoomed out.** A small file keeps its type colour, which is what reads at a distance.
Between 24 and 44 device px of radius, the fill fades to paper and the icon fades in, both
over the same range (`PAPER_FROM_PX`/`PAPER_TO_PX` in node.frag, `ICON_MIN_PX` and
`ICON_FULL_PX` in the webview). At most 3,000 icons are drawn a frame. Frames measured
1.0–1.8 ms in the harness with icons and names drawn, after a first frame that pays for
the font.

**Open files up close.** Zoomed out, an open file stands out by being brighter than its
neighbours. Up close that cue vanished: every page was white, and a white page brightened
is still white, so only the glow said which files were open. Now a closed file's page is
light grey and an open file's is full white. That keeps "open files are the bright ones"
true at every zoom rather than adding a second visual language. The shader picks the paper
by brightness, above 1 meaning open. An open file's name is also bold, so it stands out
when scanning names rather than pages.

**File names** fade in with the icon, from 24 to 44 device px of radius
(`FILE_LABEL_MIN_PX`); directories' names still wait for 58. This was done for open files
first, then for every file.

- **Wrapping:** a file's name wraps before it is truncated, on up to two lines, or three for
  an open file. The width is in ems of the name's own font: 8.5 for an ordinary file, which
  comes to about its own width once it is large, and 12 for an open or starred file.
  - A fixed pixel allowance (160 px at first) was outgrown by the growing font part-way up
    the zoom, so a name showed in full, then truncated, then showed in full again.
  - Letting a name run to any width made neighbouring open files' names collide.
  - The font stops growing at 24 px, and at first the width stopped with it: zoomed right
    in, long names wrapped and truncated inside huge pages. The width is now never less
    than 1.45 radii of the file (`fileWrapWidth`). While the font still grows the two agree,
    so breaks stay put; past the cap the file's width takes over and only widens, so zooming
    in only ever unwraps a name.
  - Measured in ems, a name breaks in the same places at every zoom. Breaks come after
    `.`, `-`, `_` and spaces and between camelCase words (`breakPoints`), and fall back to
    mid-word only for a piece wider than a whole line.
  - Where names still collide, zoomed out where they are at their 9 px minimum and pages
    a few pixels apart, the later one is hidden rather than overlapping.
- **Priority:** open files' labels are sorted first, so they are kept under the 300-label
  cap and win collisions with ordinary names.
- **Position:** on a small file, the proportional height would put the name on top of the
  page, so a file's name is always at least a clear gap below it (`fileNameY`). The gap is
  measured to the name's *centre*, so half a line of it is the name itself; `NAME_GAP_EMS`
  is 1.15 rather than the 0.75 it started at, which also keeps the focus ring clear of it.
- **Cost:** at a mid zoom on the test repo, with 61 names drawn, a frame took 2.5–5 ms in the
  harness.

**Image files are shown as their images**, in place of the page (`Thumbnails.ts`).

- **Loading:** the webview is allowed to load from the workspace folders, and the host
  sends each folder's resource URL (`resourceRoots`). Images load only when on screen and
  big enough to be a page, six at a time, the most recently asked-for first.
- **Drawing:** each image is decoded once and kept as a bitmap at most 256 px across, so
  drawing hundreds is cheap. Once the image is larger than that on screen, the original is
  drawn, so it stays sharp up close. The 400 most recently drawn are kept, and files over
  20 MB stay a page with their icon.
- **Transition:** while an image loads, or if it can't be loaded, the file is a page with
  its icon. Once it has loaded, the page fades out over the range where it would otherwise
  turn to paper (the culler sets the page's alpha), and the image fades in. The image fills
  the space the page takes, keeping its proportions and standing on the page's bottom edge,
  so the name stays right beneath it.
- **Opening:** files open with `vscode.open`, as in the Explorer, so an image opens in the
  image preview and any extension's custom editor is used. `showTextDocument` only handled
  text: binary images failed to open, and SVGs opened as text.
  **Open With…** in a file's right-click menu runs the Explorer's own `explorer.openWith`,
  which lists every editor that can open the file, so an SVG can be opened as an image or
  as text.
- **Safety:** SVGs are loaded as images, where scripts and external loads are disabled, so
  a cloned repository's SVGs are only ever pictures.
- **Open and deleted images:** with no page, an open image is marked by its bold name and
  glow, and a deleted one is drawn at 30% with its red name and badge, without stripes.
- **Cost:** in the harness, 0.4–1.4 ms per frame zoomed in on an image, after a one-off
  ~80 ms the first time a full-size original is drawn. `npm run harness:data` copies the
  repository's images into `harness/workspace` so the harness can load them. It copies
  rather than links: a link put the whole repository under `harness/`, where the typecheck
  picked it all up and ran without finishing.

**Colours from the icons.** Files take their icon's colour, so the map agrees with the
Explorer about what colour a file type is:

- **Source:** a glyph's `fontColor`, normalised to `#rrggbb`. For an SVG icon, the host
  reads the file and takes its most used saturated fill or stroke colour
  (`dominantSvgColor`). That happens on the host because a canvas that has drawn a
  cross-origin image can't be read back in the page.
- **Lightness:** only hue and chroma are kept, and every file stays at the one file
  lightness (`FILE_L`). An icon's lightness was chosen for the sidebar. Kept as is, a
  dark-blue icon would vanish into a dark directory, and the file-to-directory contrast
  guarantee would no longer hold.
- **Fallback:** files whose icon has no colour — PNG icons, or no icon theme at all — keep
  the extension-hashed colour.

With Seti on the test repo: `.ts`, `.tsx`, `.md` and `.py` share Seti's blue, `*.test.ts` is
orange, `.sql` pink, `.json` yellow, and `.yml` and images purple. The palette is coarser
than one hue per extension, but it matches the Explorer, and test files now stand out
from source at a glance.

**Names.** A file's name goes below its page, sized to 17% of the radius, between 9 and
24 px. A starred file's name goes there too once the file is big enough, and is centred on
the node below that.

`npm run harness:icons` dumps Seti from the installed VSCode, with the font, for the
renderer harness.

## Git status

Files with uncommitted changes are marked. Their names are coloured and followed by a
badge — green **A**, yellow **M** or **R**, red **D** — and a deleted file is drawn at 30%
opacity, struck through with red stripes. The fade is what makes the red name over it
readable. Directories are not marked.

**Where it comes from.** `gitChanges` runs `git diff --name-status -M HEAD` and
`git ls-files --others --exclude-standard` — the second was already part of every scan.
Staged and unstaged changes count alike, because the map shows the working tree.

- Untracked and newly staged files are both "added".
- Type changes and unresolved merges count as modified.
- A renamed file shows only at its new path, marked **R**. The old path leaves the map
  (`movedFrom`) rather than showing as deleted. On the map a rename is still a new circle
  and a gap, since paths are identity.
- Renames are exactly what git's `-M` reports. It matches edited files too, by line
  similarity, but only once both halves are staged. A move in the editor or with `mv` is
  a deletion plus an untracked file until then, as in VSCode's Source Control view.
  Matching unstaged moves by content was built and then removed: the map should agree
  with git rather than second-guess it.
- A deleted file keeps its last committed size from `ls-tree`, so it keeps its place. It
  only leaves when the deletion is committed, at which point it is a normal deletion: it
  leaves a gap, and the stability design keeps that gap open.

**Kept apart from sizes.** The session holds statuses separately from sizes and sends them
as their own `gitStatus` message. Staging, committing or discarding a change often alters
a status without moving anything. When only statuses changed, the early-skip still skips
the layout and sends just the statuses.

**Saves refresh statuses.** A save changes whether a file is modified, but touches neither
of the git files the session watches, so the badge would wait for the next full scan.
After a save, the saved file's folder re-runs the two status commands, which take
~0.1 s + ~0.2 s on the test repo, outside the extension host. Folders scanned without git have
no statuses at all. That includes untrusted workspaces.

**Drawing.**

- **Stripes:** a deleted file is drawn with a pattern of its own, `STRUCK_PATTERN`, 7, the
  id after the menu's patterns. The culler swaps it in, and nothing is displaced because
  files never have a texture. The stripes are fixed at 2.5 across the radius, so they read
  as a strike-through rather than a texture. Below ~5 px per stripe they fade to a flat red
  tint instead of aliasing.
- **Colours:** fixed rather than the theme's git decoration colours. Names are always drawn
  light over a dark rim, and a light theme's decoration colours vanish against it. Badge
  backgrounds are deeper than the text colours, so the white letter stays readable.
- **Label layout:** labels are now laid out as a group — optional star, name, optional
  badge — left-aligned from the group's left edge. Truncation leaves room for the
  decorations, and the collision box covers all of it.
- **Only named files are marked:** a changed file is marked where its name is drawn, like
  any other file, so zoomed far out only starred changed files show their status.

## Layout changes ease in

When a new tree arrives, every node glides from where it was to where it is now over
280 ms, decelerating (`transition.ts`), instead of jumping. The stability work keeps
changes small, and easing makes that visible: a directory that grew a little is seen to
grow a little.

- **No jump at the start:** the view is re-anchored on every update to the node it was
  on. The old layout is carried into the new tree's frame on that same node, so the first
  frame is exactly what was showing. This matters because the whole map can scale between
  layouts: the root grows when anything is added.
- **Where nodes start:** existing nodes start where they were. New nodes grow from nothing
  at the matching point inside their parent's starting circle. Deleted nodes simply go.
- **Nothing escapes its parent:** moving each node in a straight line between two layouts
  in which every child is inside its parent keeps every child inside its parent throughout,
  by the triangle inequality. The culler's and picker's containment shortcuts stay exact
  mid-animation. A test checks this at every step.
- **Continuity:** the tree's own arrays hold the in-between geometry, so drawing, picking
  and labels need nothing new. A tree arriving mid-animation starts from wherever the last
  had got to.
- **When it doesn't animate:** changes smaller than half a pixel don't animate, and none do
  when the system asks for reduced motion.

## Find on map

`/` opens a search box (`SearchBox.ts`), as does the **Find on Map** command, which has a
button in the sidebar's title bar. It isn't bound to ⌘F / Ctrl+F: VSCode keeps those for
finding within a file.

- **Ranking (`search.ts`):**
  - exact name, then prefix, then substring, with a substring at a word boundary (after
    `.`, `-`, `_` or a camelCase capital) above one mid-word
  - then letters in order, like a fuzzy file finder
  - a query containing `/` is matched against the whole path
- **Dimming:** everything but the matches and the directories leading to them is dimmed
  to 30%. That covers fills (via brightness, including the paper of file pages), icons,
  names, and the glow of open files that don't match. Matches' names sort first, so they
  win collisions and the label cap. From far out, the lit directories show where the
  matches are.
- **Keys:** ↑/↓ choose among the eight listed, Enter flies to one and highlights it as if
  hovered, and ⌘/Ctrl+Enter opens it. Escape closes the box and restores the map. A new
  tree re-runs the search and keeps the focused match by path.

## Stars

Any file or directory can be starred from the right-click menu, which keeps its name on
screen at every zoom level. Stored as `"star": true` in `.petri-dish/styles.json`, the one
property a file can carry: it marks a place rather than changing how anything looks. For the
same reason **Reset style** keeps it, and the reset button only counts visual properties.

Starred names are drawn before any other label and claim their space first, so ordinary
names give way to them. They are not candidates from the culler, since a starred file is
usually far below the culling threshold, often in a directory the traversal never enters.
The label pass takes their positions straight from the tree instead:

- **Size:** the usual size for the node's size on screen, with a floor of 11 px
  (`STARRED_MIN_FONT_PX`), and no fade-in.
- **Placement:**
  - A directory's name goes at its top edge, as an ordinary label would, while it has room
    for that.
  - Once the node is too small, the name is centred on it, where it also marks the node's
    position.
  - The name may run up to 220 px past a node too small to hold it.
- **Clashes:** zoomed far out, a starred directory and a starred file inside it land in
  the same place, so a clash steps one name up or down by a line.
- **Marker:** a gold ★ comes before the name, so a label showing at an unusual zoom
  explains itself.

The text-width cache was keyed by size and text but not weight, so a bold directory name
and a regular file name of the same size could share a width. It is now keyed by the
whole font string.

## Selection, hover and symbolic links

Three changes that all land on the label layer, which is where anything drawn around a
file's page and name has to go: only the label pass knows how wide a name came out.

### The edited file is ringed, not only lit

Zoomed out, the white-hot halo is the only cue that can work — the file is a fraction of a
pixel and is culled outright. Zoomed in the same halo says nothing: the page is already
white and a white page cannot be brightened, so "brightest is selected" stops
distinguishing anything at exactly the zoom where the file fills the screen.

So the focused file now also gets an outline in `--vscode-focusBorder`, over everything
else on the label layer. A dark line is stroked outside it, because the ring sits over a
pale page as often as a dark directory and one colour cannot be legible against both. It
appears at the same threshold as the hover highlight (`HOVER_MIN_RADIUS_CSS`), since below
that a mark around a speck is noise; and it is skipped while a search has the file dimmed,
which would otherwise contradict the dimming.

**It goes round the page alone**, or round the image for a file drawn as one — not round
the page and the name together, the way the hover highlight does. The page is the file; a
ring wide enough to take in the name is mostly empty space, and on a long wrapped name it
dwarfs what it is pointing at. `pageBox` and `thumbnailBox` are exported from `Icons.ts`
and used both to draw and to ring, so the ring cannot drift from what was actually drawn —
an image is fitted to the page's space keeping its proportions, so its box is not the
page's.

Its padding and its line thickness are both fractions of the file, not of the box: a wide
image's box is shorter than a page's, and the ring should stand off the same distance and
be drawn the same weight either way. A fixed thickness is drawn for a fixed number of
pixels however small the thing it encircles, so zoomed out it stops reading as an outline
and becomes a blob, while the same figure around a page filling the screen reads as
hairline. `RING_WIDTH_RADII` runs it from 1 px to 3 px, and the dark line behind keeps its
proportion to the coloured one, so the pair looks the same at every size, only smaller.

Both are capped well inside the gap `fileNameY` leaves beneath the page. **What has to
clear the name is the ring's stroked edge, `pad + 1.5 × width`, not the path it is stroked
along** — a line straddles its path, and the dark line sits outside it again. Checking the
path alone is what made the first attempt at this look fixed while the ring still touched
the name around 54 px of radius. Measured over radii from 6 to 1200 px, reading the
constants back out of the source, the stroked edge now clears the name everywhere, by
1.26 px at the worst point.

A tint on the page was the alternative and was not taken: the page's colour already carries
"open" (light grey against white), and a third value in the same channel would have made
none of them readable.

### A hovered name is shown in full

Truncation is decided in the label pass, so the fix is to give the hovered node more room
*in that pass* rather than to redraw over what it produced. Over-drawing was the first
idea and is worse in every way: the truncated text underneath shows through, and covering
it means a plate behind the name, which is a tooltip — a different thing that appears and
disappears.

Done in the pass instead, the only thing that changes is the limit on how many lines the
name may wrap over (`HOVER_NAME_LINES`, unbounded). It keeps the width it wraps at, so it
breaks in the same places and stays in the same column, and it keeps its font size, fade
and colour. A hovered directory's name wraps as well, at the width it would otherwise have
been truncated to — directory names are on one line only because they are never hovered.

Giving the hovered name extra width was tried first and is worse: the name moves sideways
under the pointer as well as growing downward, and on a file it escapes the column its
circle gives it.

**The hovered name claims its space first.** Labels are collision-rejected largest-first,
so a name that suddenly needs more room would often lose to a neighbour already drawn and
vanish on hover — the opposite of the point. It is moved to the front of the candidates,
as search matches are, so its neighbours give way instead.

Only a name that is drawn at all can expand, which is exactly the "only if the filename is
visible" rule: below the label threshold there is nothing to expand.

### Symbolic links

Links travel by path in a message of their own, as git statuses do. There are only ever a
handful in a repository, they carry strings rather than numbers, and node ids are
renumbered on every rebuild while paths are not. Nothing about the packed tree changes.

- **Where the target comes from.** The walk `readlink`s each link it meets. The git scan
  reads the mode from `ls-tree` — `120000` is a link — and `readlink`s those from the
  working tree rather than paying a `git cat-file` per link for the blob that holds the
  same string. A changed file is now `lstat`'d rather than `stat`'d, which is also a fix:
  following a link reported the size of the file at the other end instead of the link's.
- **Resolving it is the host's job.** A scanner knows one folder, so it reports the target
  as written and the absolute path it resolves to; only the session knows every folder, and
  with several open a link out of one can land in another, which is still somewhere to go.
- **Showing it.** A `↪` before the name, in the same mechanism the star uses — a prefix
  marker rather than a badge, because the badge belongs to git status and a link can be
  modified too. `decorations` now takes a list of marks instead of a boolean, so a starred
  link gets both. The target itself is shown where there is room for it: appended to the
  hovered name, in the status line, and in the right-click menu's title.
- **Clicking goes to the target**, when the target is on the map, because the thing at the
  other end is what the link is for and on the map it has a place. A link out of the
  workspace, or to something `.gitignore` keeps off the map, opens as any file does. The
  menu gains **Go to Link Target** for the first case and keeps **Open** for both.
- Links are never directories: the walk sees a link to a directory as a link, not a
  directory, and never descends, which is also what rules out cycles.

## Follow editor is a control, not a setting

"Fly to the active file whenever you switch editors" is something you turn on for a few
minutes while finding your way around a part of the repository, and off again once you
have. That is a control, not configuration, so `petriDish.followActiveEditor` is gone and
there is a toggle at the top left of the map (`Toolbar.ts`).

It is remembered in `globalState`, not in settings — the same choice in every window,
without a line in anyone's `settings.json`. A value already in the old setting is still
read as the fallback, so an existing choice carries over. The host owns the state and
broadcasts it to every open map, so the sidebar and an editor tab never disagree; the
button also sets itself on click so it answers immediately rather than after the round
trip. Turning it on reveals the active file at once, since asking to follow the editor is
asking to see where you are now as well as where you go next.

The label hides itself below 280px, where a sidebar is narrower than the text; the
button's own title still says what it does.

## The sidebar

The map is also a sidebar view with its own Activity Bar icon, so it can be switched to in
place of the Explorer's file tree, the way Search or Source Control are. Like any view it can
be dragged into the Explorer or the secondary sidebar. Its title bar has Reveal Active File,
Rescan and Open in Editor; the editor tab remains available alongside it.

Supporting two places to show the map meant removing the assumption that there is one.
`MapWebview` holds everything common to both — the page, the message protocol, queueing until
the page is ready — and keeps a registry of every live map; `MapPanel` (editor tab) and
`MapSidebar` (view provider) own only their containers. The session broadcasts every tree,
style change and open-file update to every live map.

A map opened while another is already showing is handed the tree the session already has
(`MapSession.attach`) rather than triggering a rescan, so opening the sidebar next to the tab
costs nothing beyond sending the tree.

**Reveal in Petri Dish** and **Reveal Active File** bring the sidebar into view, opening it if
necessary; following the active editor (off by default) only moves maps that are already
open, since taking over the sidebar on every tab switch would be hostile. Opening the sidebar
from a reveal sends the request before the tree exists, so the map holds a reveal that
arrives early and performs it once the tree does.

The page takes the sidebar's background colour when shown there, the startup hint wraps, and
the right-click menu never grows wider than the view — at 300 px it is 280 px with the tiles
wrapping. The renderer harness gained the same `viewport` meta tag as the extension's page,
without which narrow widths were laid out at a virtual 980 px and could not be tested.

## Phase 5: hardening and packaging

### The filesystem scan

`scanFs` walks the folder with 16 directories in flight at once, and follows `.gitignore`
the way git does. Each directory's ignore file is read before its entries are tested, and
rule sets are stacked root-down with `.git/info/exclude` at the bottom, so a nested
`!keep.log` re-includes what the root excluded. Ignored directories are never entered,
which is also why re-including a file inside an excluded directory is not modelled — git
does not allow that either. Symbolic links are recorded at their own size and never
followed. The result is sorted, because the walk finishes in whatever order the disk
answers and a cold-start layout should not depend on that. Matching uses `ignore@7`.

Against the test repo, the walk takes **346 ms against git's 539 ms**, and the two agree on
all but 4 of 18,196 files:

| | |
| --- | --- |
| Only git sees | 3 files committed despite matching `.gitignore` — a walk cannot know |
| Size differs | 1 file, 63 bytes in git against 67 on disk — line-ending normalisation |

The walk came out faster on this machine, but git stays the first choice: its ignore
handling is authoritative (global excludes, committed-but-ignored files), and timings like
these depend heavily on a warm disk cache.

`auto` picks git per folder when the folder is a repository with at least one commit, and
the walk otherwise. `git` insists and reports an error when it cannot be used; `fs` always
walks.

### Untrusted workspaces never run git

Running git in a cloned repository is running code from that repository: `core.fsmonitor`
in its `.git/config` names a program for git to run on every status check, and a filter
driver in `.gitattributes` does the same for `git diff`. VSCode's own git extension disables
itself in untrusted workspaces for this reason. So without trust the map walks the
filesystem — which only reads — and the grant of trust triggers a rescan with git.

### Excludes and the file limit

`petriDish.exclude` takes `.gitignore`-syntax patterns and applies them on top of either
strategy, absolutely: nothing re-includes what it excludes. The walk tests each directory
and never enters an excluded one. git reports only files, so there each file is tested
against its ancestors too, which is how `docs/` excludes `docs/guide/a.md`.

`petriDish.maxFiles` (200,000) is a guard, not a truncation. A partial map would be
misleading — whole directories missing with no sign of it — so past the limit the map shows
an error naming both settings, with a one-off notification that opens them. The walk stops
at the limit rather than counting on, so pointing the map at a home directory by mistake
costs a moment, not minutes. A tree arriving later clears the error.

### Several folders

With one folder the map is unchanged. With several, a synthetic root named after the
workspace holds each folder as a directory, and map paths become `<folder>/<path>` — the
form VSCode's own *Copy Relative Path* uses in a multi-root workspace. Folder names are made
unique and safe as path segments (`app`, `app (2)`). `WorkspaceRoots` translates between
URIs and map paths everywhere the host meets the map: opening, closing, revealing, the open
editor set, and saves. Where folders nest, a file is placed in the innermost.

Everything stored beside a folder stays relative to that folder, so it means the same thing
whether the folder is opened alone or with others:

- **Styles:** each folder has its own `StyleStore`, and the session merges them under
  their prefixes. The shared root belongs to no folder and has nowhere to be saved. Styling
  it re-sends the styles, which undoes the preview.
- **Layout cache:** `subCache` and `mountCache` re-key a cache between the combined map and
  one folder. Only keys need rewriting, because entries hold child names, not paths. With
  `repository` persistence each folder's `.petri-dish/layout.json` holds its own subtree.
  The arrangement of the folders themselves goes to workspace storage. A test lays a folder
  out alone, mounts its cache under a prefix beside a second folder, and gets
  bit-identical unit coordinates.

Adding or removing a folder rebuilds the session, and every open map starts over.

### Reacting to settings

Settings that change which files are on the map (`exclude`, `scan.strategy`, `maxFiles`)
trigger a full rescan. Settings that change only the layout (`padding`, `sizeExponent`,
`minFileBytes`) trigger a relayout from the existing cache. A test confirms that padding
and size scaling can change mid-session without any overlap. Changing
`layout.persistence` writes the current layout to the new location immediately, so
switching to `repository` produces the file to commit.

A saved `.gitignore` now triggers a full rescan rather than a re-stat of one file. A save
of a file not already on the map is now ignored rather than added. Before, saving an
ignored file such as `.env` put it on the map until the next full scan. A new file arrives
through the create event and a full scan instead, which knows whether it belongs.

Full scans show a spinner in the status bar (`ProgressLocation.Window`), and the walk
reports its running file count to the map every 500 files.

### Extension host cost

Measured on the test repo by running the real scan, tree build, layout and packing outside the
editor, with the event loop monitored:

| Event | Total | Blocking the extension host |
| --- | --- | --- |
| First open, no cache | ~400 ms | 55 ms (tree 16, layout 33, pack 4) |
| Rescan, nothing changed | ~400 ms | 43 ms — now ~0.5 ms, see below |
| Save, file grew 20% | 33 ms | 32 ms (tree 13, layout 16, pack 3) |

Most of the total is git, which runs as a separate process. The longest single stall
during a scan was 11 ms. What blocks is one 30–55 ms stretch of tree building, layout and
packing per update. That can't delay typing, which happens in a different process, and it
is far below VSCode's unresponsiveness warnings.

**So scanning and layout stay on the extension host for now.** A worker thread would cost
a second bundle, a message protocol, moving the cache's saving or shipping it back, and
crash handling. At this size it would gain nothing anyone would notice. The cost grows
roughly with file count, though: near the 200,000-file limit a save would block for
300–500 ms. That is the point to move the work into a worker.

**A pass that finds nothing different now stops early.** Returning to the window is the
most frequent trigger, and it usually changes nothing. The same goes for a save that
leaves the file's size unchanged. The session compares the new sizes with the old (0.4 ms
for 18k files) and, if they match, sends nothing and lays nothing out. A style, a layout
setting or a reset sets `layoutDirty`, which forces the layout, since those change the map
without changing any file. An error does too, so the next pass sends a
tree that clears it.

### Packaging

`npm run package` runs a production build (minified, no source maps) and produces
`petri-dish-0.0.1.vsix` — **85 KB, 12 files**. `.vscodeignore` is an allowlist: the two
bundles, the stylesheets, the two icons and the Marketplace documents. Everything else is
bundled, so `--no-dependencies` keeps `node_modules` out.

### The two icons

They are different pictures for different jobs, and neither can do the other's.

`media/petri-dish.svg` is the Activity Bar icon. VSCode masks it to a single theme
colour, so it is line art with no colour of its own: nested circles, drawn in
`currentColor`.

`media/icon.png` is the Marketplace and extensions-list icon, 256×256 — the gallery takes
a raster image, and vsce rejects an SVG. Nothing masks it, so it is the map as the map
actually looks: the repository's circle holding two large directories side by side, files
in Seti's own colours so the icon agrees with the map about what colour a file type is,
and one open file burning white. `media/icon.svg` is the source it is rendered from, and
is not shipped:

```bash
magick -background none media/icon.svg -resize 256x256 -define png:compression-level=9 media/icon.png
```

`galleryBanner` is set to the icon's own background, so the Marketplace page does not
frame it in a colour it was not drawn against.
`--allow-missing-repository` stands in for a `repository` field, which `package.json`
still does not carry even though the remote now exists. Adding one would also let the
README use relative image links, which `vsce` rejects without a URL to resolve them
against.

`publisher` is set to `eddiemclean`. It becomes part of the extension's id and so of its
storage path. A development host that had been running without it lays out once from
scratch.

The README is written for users. It covers controls, styling and the styles file, how
files are found, excludes, multi-root, persistence, settings, commands, how updates
arrive without a watcher, and limitations. There are no images: `vsce` rejects relative
image links without a repository URL to resolve them against.

### CI

`.github/workflows/ci.yml` runs on Node 22, which `vsce` 4 requires. It runs
`format:check`, `typecheck`, the tests (which create real git repositories) and `package`,
and uploads the `.vsix`. The remote is `github.com/Middlerun/petri-dish`, so it runs on
push; nobody has looked at a run yet. `typecheck` now covers the tests too.

## Notes for the next session

- **Not verified inside VSCode, only in the harness:** the styles file being written,
  watched and reloaded; *Reveal in Explorer*; *Copy Path*; whether `data-vscode-context`
  fully suppresses VSCode's native context menu over the canvas; and everything about the
  sidebar that only VSCode draws — the Activity Bar icon, the view's title (a lone view in
  its own container may be titled "Petri Dish: Petri Dish"), the title-bar buttons, and whether
  the WebGL context survives switching the sidebar away and back.
- **Still not verified: the extension running inside VSCode.** Everything is checked through
  the standalone harness, the stability harness and unit tests. Press F5 and confirm the
  panel path end to end, including that the layout cache survives a reload. Phase 5 adds
  to the list: a multi-root workspace, an untrusted workspace (Restricted Mode) switching
  to git when trusted, a non-git folder, the status-bar spinner, the too-many-files error
  and its notification, and settings changes taking effect live.
- **Integration tests** (`@vscode/test-electron`) would cover much of the above
  automatically, at the cost of downloading a VSCode build in CI.
- **Still not measured: sustained frame time.** The renderer harness reports cull/write CPU
  cost (0.20 ms for 2,752 instances) but frame pacing could not be measured in a
  backgrounded browser tab, where `requestAnimationFrame` is throttled to 1 Hz.
- **Worker thread: not needed yet.** See "Extension host cost": a save blocks the host
  for ~32 ms on the test repo. Revisit if the map is used on a repository several times larger,
  where that grows towards half a second.
- `harness/files.json`, `harness/bundle.css`, `harness/.dump.mjs` and `harness/.stability.mjs` are generated and
  gitignored.
- **Symbolic links have not been seen on a real map.** Neither the test repo nor this repository
  has one, so the marker, the hovered target and clicking through to a target are covered
  by unit tests on the scanners and by `window.setSymlinks(...)` in the harness, which
  supplies them. Worth a look in a repository that has some.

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
