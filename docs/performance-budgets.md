# Performance Budgets

Standing parameter of the iteration loop (Jake, 2026-08-23): "this is an old,
arguably ugly game — we should aim for pretty high performance benchmarks."

## The covenant: fidelity is not a performance lever

**No shortcut that sacrifices game fidelity or UX is a valid perf fix.**
Forbidden moves: removing/simplifying DAT-mandated visuals or effects, reducing
draw distance below retail, skipping animation/particle work, debouncing or
coalescing UI updates in ways a player could notice, lowering texture
resolution, culling that pops visibly. Perf fixes must be *transparent*:
batching, caching, pooling, async/off-thread work, algorithmic fixes. Every
perf change passes the SAME live visual verification + side-by-side as any
visual change — if the screenshots differ, it's not a perf fix, it's a
regression. If a genuine fidelity/perf tradeoff ever seems necessary, file it
with evidence and STOP — Jake decides.

## Bars

**Real GPU (the actual bar, measured on the dev machine, visible tab):**
- Sustained 60 fps in normal play: frame p95 ≤ 16.7ms (idle/turning/running)
- Zero >100ms hitches in steady-state play; landblock-streaming hitches ≤ 50ms
- Portal transitions/login exempt from the hitch bar but must not grow

**Cloud (SwiftShader — FPS is meaningless there; these are the comparable
scene-cost budgets, from `tools/measure-perf.ts` render metrics):**
- Draw calls per frame: TARGET < 1,500 (stretch 800). Ratchet: never regress >10%.
  **TARGET MET 2026-09-07** (perf-2026-09-07T19-14-38-989Z.json): phase means
  736 idle / 1,176 turning / 644 running after the PERF.1 cross-landblock
  overlay pool (OverlayMergePool) — down from 13,559/16,463/15,368 at the
  2026-08-23 baseline (−92–96%). Stretch met at idle+running. Cross-run
  ratchet caveat: a same-code back-to-back run flagged +60% idle draw calls
  that decomposed entirely into +706 dynamic `part` meshes (server creature
  spawns accumulate while sessions keep Holtburg blocks active) plus two
  extra streamed landblocks — when the ratchet flags a regression, check the
  census `part`/`envcell` rows before blaming renderer code; the
  code-attributable delta lives in the deterministic static-mesh categories
  (blendmerge/roadmerge/sceneryinst/staticinst/bldginst) and in same-session
  point samples.
- Triangles: < 1.5M. Since 2026-09-07 the steady-state sits at ~1.03–1.06M:
  the PERF.1 cross-landblock scenery/statics pool (SceneryInstancePool) trades
  per-landblock frustum culling for one InstancedMesh per distinct
  (GfxObj, submesh) region-wide, so off-frustum instances are submitted
  (vertex-stage only, zero visible pixels) instead of culled. Accepted
  deliberately: draw calls fell 33–45% and renderJs p50 fell ~58% in the same
  run, and the count is heading-invariant. Don't "fix" the triangle number by
  re-chunking scenery without re-measuring renderJs; the submission win
  dominates on both renderers. (In-frustum scenery draws 2× per frame — the
  three.js double-sided-transparent two-pass on canopy materials — which
  inflates both calls and triangles equally on every run; pre-existing,
  renderer-level, applies to any A/B symmetrically.)
- Geometry count: `renderer.info.memory.geometries` is a CUMULATIVE memory
  counter (BufferGeometries with GPU buffers allocated), not a per-frame
  cost. three.js uploads buffers lazily on first render, so the counter
  GROWS on the first full camera sweep as off-heading meshes get first-drawn,
  then plateaus — idle→turning growth alone is NOT churn or a leak.
  Measured (PERF.2 probe, 2026-09-07, tools/perf2-probe.ts at Holtburg):
  12+ revolutions grew geometries 1243→2101 with the scene-graph mesh count
  exactly flat (4,679) and ZERO BufferGeometry.dispose calls; revolutions
  after the first sweep added nothing. Textures (391→560) and shader
  programs (81→155) behave the same way (lazy upload / lazy compile).
  The travel-leak half is likewise disproved (tools/perf2-leak-probe.ts,
  2026-09-07): settled+swept geometries went Holtburg 1,875 → Eastham 1,460
  (Holtburg's buffers disposed on unload while Eastham's uploaded) → back to
  Holtburg 1,759 — full recovery, slightly BELOW the original plateau.
  Textures do NOT recover (479→530→530): MaterialFactory's cache is
  deliberately never disposed — bounded by distinct materials seen, not a
  leak. The actual churn/leak signals to gate on: continued geometry growth
  across REPEATED sweeps of the same scene, nonzero dispose counts while
  stationary, or a post-travel return to a settled+swept spot far above its
  prior plateau. The per-phase ratchet comparison (same phase vs same phase
  at the same location) stays valid.
- JS frame-integration cost + hitch counts: ratchet, never regress >10%.

## Baseline (2026-08-23, SwiftShader, spawn area — the "before" picture)

| phase | drawCalls | triangles | geometries | textures |
|---|---|---|---|---|
| idle | 13,559 | 523k | 7,572 | 241 |
| turning | 16,463 | 337k | 22,106 | 464 |
| running | 15,368 | 310k | 22,126 | 474 |

Two filed findings fall straight out of this baseline:
- **PERF.1** draw calls are ~10x over budget — per-part/per-object meshes with
  no static batching. This is THE bottleneck: ~15k calls ≈ 30-60ms/frame of
  CPU submission overhead on any GPU. Fix shape: merge/instance static
  landblock+scenery geometry by material, texture atlas where the DAT permits
  — visually identical output (covenant applies).
- **PERF.2** geometry count triples on first camera turn and stays — rebuild
  churn or leak in landblock/scenery/EnvCell paths. (RESOLVED 2026-09-07:
  neither — lazy first-render GPU upload of already-loaded meshes; see the
  geometry-count bullet above for the probe evidence.)

## Real-GPU check (2026-08-29, Jake's machine, Holtburg, visible tab)

**11 fps.** `renderer.info`: 10,704 draw calls, 503k triangles, 23,329
meshes, **0 InstancedMesh**, 13,728 geometries. Census by named ancestor:
`part_N` scenery parts 19,681 (8,534 beyond 600 m, 15.5k beyond 300 m —
no scenery distance cull, camera.far=2000); `envcell_#` 1,305 interior-cell
meshes with 829 beyond 600 m drawn while outdoors; `physcoll_#` 444
collision proxies in the render scene. Jake's verdict: "performance seems a
little lacking." This is PERF.1 / CORE.14 felt live.

Why the ratchet never said so: every cloud run is SwiftShader at ~0.4 fps,
so "no regression" only ever meant "draw calls didn't climb" — and ~12.5k
was the accepted baseline from the first run. The harness now records four
things that DO track the real bottleneck across renderers (see
`tools/measure-perf.ts` header): `location`, `census`, `renderJs` (JS-side
`renderer.render()` time — submission cost, not rasterization), and
`estimatedRealGpu` (draw calls × `REAL_GPU_US_PER_DRAW_CALL` = 8.5 µs,
calibrated from this run; re-calibrate and date it when the scenery pipeline
changes shape). Sanity check the same day: a local SwiftShader (LLVM) run at
the same spot reported `renderJs` p50 = 98.7 ms idle against the real GPU's
91 ms whole-frame — the JS submission cost really is the frame, on either
renderer. `--ratchet` makes the comparison mechanical: the median of the
last 3 same-renderer + same-location runs (PERF.6, see "Ratchet noise floor"
below), >10% worse on draw calls / triangles, >25% on renderJs p50, >50% on
geometries, AND worse than every one of those 3 runs → exit 2. Between real-GPU runs it additionally
ratchets measured avgFps (>10% drop) and hitch100 (up by more than 2);
those two are skipped between software-renderer runs — on SwiftShader every
frame is >100ms, so hitch100 ≡ frames sampled and a FASTER run (more frames
per phase) false-flagged as a hitch regression on 2026-09-04.

## Real-GPU check (2026-09-26, Jake's Mac, `--gpu` headless, Holtburg)

`measure-perf.ts --gpu` runs HEADLESS on the real GPU. Playwright's `chromium`
channel is Chrome's new headless mode, which on macOS renders through ANGLE
Metal and reports "Apple M3 Max". The default headless shell is SwiftShader.
No window and no visible-tab requirement, and it works from inside the Claude
harness, unlike `--headed`. Exits 3 rather than record a software run.

| Landscape Draw Distance | avgFps idle / turning / running | draw calls idle / turn / run | triangles (idle) | renderJs p50 idle | worst frame |
|---|---|---|---|---|---|
| 3 (the shipped interim default) | 120 / 108.7 / 119 (vsync cap) | 421 / 580 / 431 | 59k | 3.6 ms | 375 ms (turning) |
| **8 (retail default, Medium)** | **76.8 / 67.1 / 70.7** | **806 / 950 / 788** | 106k | 6.5 ms | 258 ms (turning) |

JSON: `verification/perf/perf-2026-09-26T18-05-22-587Z.json` (3) and
`perf-2026-09-26T18-07-38-485Z.json` (8). Since 2026-08-29 (11 fps, 10,704 draw
calls) the CORE.14/PERF work cut submission ~13×. Retail's default 8 now clears
the 60 fps bar and the draw-call/triangle budgets on this machine, which is the
tradeoff CORE.17.h.g.a.a was waiting on (it is Jake's call). The M3 Max is
high-end, so a mid-range GPU has less headroom. The turning phase still logs
2–3 frames over 100 ms at either radius: the first-look shader-compile /
upload stall PERF.4 predicted, now confirmed on real hardware.

`--draw-distance N` seeds the Options value before load (an integer 1..25,
retail's menu range; anything else exits 1; ignored with a warning under
`--attach`). Runs record
`landscapeDrawDistance`, and the ratchet never compares across radii (absent
= the shipped 3).

**Nightly real-GPU run:** `tools/local-gpu-perf.sh` (launchd, 04:10 local,
installed by `tools/install-local-gpu-perf.sh`; `--uninstall` removes it). It
checks origin/main out in a private worktree, brings up Docker/ACE/bridge/Vite
as needed, runs `measure-perf --gpu --ratchet --throttle 4` (the 4x CPU pass
since 2026-11-15, below), and pushes the JSON (renderer
string "ANGLE Metal … Apple M3 Max"). **Cloud cycles:** the latest such JSON is
the real-GPU reference. Quote it next to your SwiftShader scene costs, and treat
an fps or hitch drop between two consecutive nightly runs as a PERF finding
(the ratchet already flags it on real-GPU pairs). Log: `~/Library/Logs/acjs/gpu-perf.log`.

Safety (2026-09-26): ACE boots an in-use session on a new login
(`account_login_boots_in_use`, default true), so the job SKIPS (exit 0, logged)
while any client is connected through the bridge on :9090. It checks at start
and again just before measuring. It commits only when measure-perf exits 0. A
regression (exit 2) or failure goes to `~/Library/Logs/acjs/gpu-perf-quarantine/`
and is never committed. Every `--ratchet` JSON records `ratchetVerdict`, and
`findBaseline` never uses a `regression` run as a baseline. A push that fails
three times leaves the commit on a local `gpu-perf-unpushed-<utc>` branch and
logs it; the job never drops it silently.

## PERF.3 / PERF.5 — landblock content census (2026-09-26, node, real DATs)

`npx tsx tools/landblock-content-census.ts [0xXXYY …] [--radius N]` drives the
shipped `LandblockObjectStreamer` over the EoL cell/portal DATs (mesh builders
counted, physics models null) — no browser. Draw distance 8:

| spot | before: cell meshes / physcoll proxies / cell collision | after: cell meshes / cell collision | before: statics / buildings / scenery instances | after (drawn) |
|---|---|---|---|---|
| Holtburg 0xA9B4 | 665 / 665 / 665 | 197 / 197 (25 blocks built, 9 drawn) | 787 / 60 / 32,066 | 223 / 16 / 383 |
| sparring-golem area 0x0366 | 18,886 / 18,886 / 18,886 | 0 / 0 | 0 / 0 / 217 | 0 / 0 / 11 |

Not a covenant trade: retail itself instantiates objects only on the 3×3
full-detail blocks (docs/retail-client-symbols.md "Objects exist only on the
3×3 full-detail blocks"); interior cells beyond the building stab sets build
on the player's PVS demand, exactly when the surface rule can show them.

## First-look hitch: program-key churn (PERF.4, 2026-09-27, M3 Max `--gpu`, Holtburg, radius 8)

`measure-perf --program-keys` stores every live WebGLProgram's `cacheKey`
after settle / idle / turning / running (`result.programKeys`). Diffing the
keys a phase adds against the idle set showed the turning phase's new
programs differed from existing ones in exactly ONE field: index 34 of the
key, `numPointLights`. DatLightBudget's enabled count follows cell
visibility, so a camera turn cycled the scene through 0/8/9/16/17/24/32/33/40/41
point lights, and three.js recompiled every visible lit material at each
count. That is why the first GPU prewarm (compileAsync under the portal-space
cover) compiled programs that were never used: it compiled the cover-time
count. Fix: `DatLightBudget` `fixedLightCount` pads with zero-intensity
fillers to ONE total (47 pool slots + 8 external headroom, external lights
counted every update), so the lit variant never changes. Then
`scene/RendererWarmup` (cover-time compileAsync + textures, 8 MiB a frame at most
(`WARM_UPLOAD_BYTES`, OBS.gtx960-context-lost) + 1×1 sweep; during
play, new subtrees get compileAsync + a 1×1 unlit geometry-upload draw) sticks.

**Programs no scene holds at cover time (PERF.cellobject-prewarm, 2026-12-13).**
A `cellobject` material exists only once something draws in an env cell, a
faded copy only once a part fades, so a cover outdoors compiled neither and
play linked them: on Windows / D3D11 p90 280 ms, max 1,345 ms per
`Lambert/cellobject:*` program (78 point lights looped in the vertex stage).
`models/PlayWarmSet` is the fixed set of them (4 lit bases × cell, cell
instanced, cell faded, landscape faded, viewport, plus an emitter's five
draws (blended, Additive, alpha-tested, solid, solid Additive:
PERF.prewarm-particle-variant), a portal punch's two meshes, a clip-map surface on a plain mesh
(one-sided and two-sided), the empty part (GfxObj 0x010001EC) in a UI viewport (textured, and the 1999
DAT's solid one) and the nav lines (PERF.prewarm-leftovers) = 32 drawables, never in the scene; 16 until
2026-12-14, 27 until 2026-12-15). Emitters are made in play with their own materials and never go
through `noteAdded`, so only the set guarantees their programs;
every cover warm compiles it (`RendererWarmup` `warmSet`). When a new lit
material state is added (a new key input: a define, a map slot, an instanced
path), add its drawable there, and extend
tests/verify-perf-cellobject-prewarm.ts, which draws the real paths on the
stub GL and fails if play creates a program. To see what still links in play,
read the `first_minute` after-cover kinds (`+n` = no warm compiled it).

**Reading a leftover kind back to its draw (PERF.prewarm-leftovers, 2026-12-15).**
The label's flags name one material state, and usually only one path in our
code makes it: `a` on a Lambert is a Base1ClipMap surface (nothing else turns
the alpha test on); no `o`, no `a`, no `.p78` is a blended surface in a UI
viewport, and on a human figure that is the empty part (0x010001EC, parts
17-33 of Setup 0x02000001: alpha 0, still a draw), not hair (`ma` / `ma2`);
`LineBasic` is the nav lines (the only line material); no `f` on a material
that fogs means the player has Disable Distance Fog on. Then ask the DAT how
common the state is before adding a drawable (a census of GfxObj surfaces by
state and sidedness, over all GfxObjs, the creature weenies' Setups and the
ClothingTable models; counts in models/PlayWarmSet's header). An AC1999 label
carries `+software1999` after the kind (`Lambert/object+software1999:…`): one
without it on a 1999 session is a material built under the wrong point-light
rule, which no set drawable covers.

**What a kind label hides, and the four other ways a program is made in play
(PERF.prewarm-lightless-variants, 2026-12-14).** `programKindLabel` leaves out
the render target's colour space, the geometry's normal / uv1 attributes and
flat shading, so two programs can share a label. The first day of the set
named these, all proven on the stub GL (tests/verify-perf-prewarm-play-keys.ts):

- `Lambert/object:*.d1` with no `.p78`: a UI viewport (paperdoll, examine
  portrait). Its own scene (one distant light, no point lights, no fog) and a
  render target, read back in the same frame, so the link is waited for even
  with parallel compile. Not a light state gone wrong. The `viewport`
  drawables carry `WARM_VIEW_KEY` (that scene + a target,
  `creatureModeWarmView`) and `RendererWarmup` compiles them there.
- `Lambert/cellobject:*.d1`: a bug, not a variant. A selection-lighting copy
  of a cell variant had no base, so the viewport's `setCellLighting(false)`
  could not move it to the landscape pass (also a sunless figure). Copies go
  through `MaterialOwnership.ownedCopyOf` now.
- `Basic:o` drawn by the play-time upload draw: three.js keys its override
  material on the geometry's normal and uv1-3 attributes. `uploadKind`
  includes them; the set's portal punch gives the no-normals kind, and the
  KHR cover warm compiles one override program per kind in the scene (the
  sliced warm always did).
- `Lambert/landscape:*+n`: the merged terrain meshes were added to the scene
  without `noteAdded`. `BaseTerrainPool` / `OverlayMergePool.onMeshAdded` now
  hand them to the play-time warm.
- Every material again without `f`: fog turned off in play (Map View, Disable
  Distance Fog) set `scene.fog = null`, and every program is keyed on the
  scene having a fog. `SceneManager.fogOff` (a fog whose factor is 0) stands
  in, so both states share programs; read the drawn fog with
  `sceneManager.drawnFog`, never `scene.fog`.

Programs with no `+w` / `+n` suffix were made by a compile, not a draw
(streamed content's play-time warm, or a later cover in the same minute):
expected, and off the main thread with parallel compile.

| config | turning programs added | turning >50 / >100 ms | turning max |
|---|---|---|---|
| main (no warm, step padding), 2 runs | +156, +78 | 8/4, 5/0 | 208, 76 ms |
| warm only (the first PERF.4 patch), 2 runs | +71, +86 | 5/0, 5/0 | 84, 68 ms |
| fixed light count only | +10 | 0/0 | 27 ms |
| **warm + fixed count + play-time upload**, 3 runs | **0, 0, 0** | **0/0** | **18.5–18.7 ms** |

Run JSONs (10 s phases, `--program-keys`) were kept out of `verification/perf/` so they never become a ratchet baseline; they were exploratory A/B configs. Check a program-count jump with `--program-keys`. A key-field diff names the
parameter that is churning.

## Protocol

- `npx tsx tools/measure-perf.ts --ratchet` (idle/turning/running phases;
  JSON to verification/perf/ — commit the JSON). Renderer string recorded;
  NEVER compare frame times across renderers. Render metrics, `renderJs`
  and the census ARE comparable; `estimatedRealGpu` is the fps-flavoured
  number to quote.
- Any cycle touching renderer/world/streaming code runs it with `--ratchet`
  before close; exit code 2 (a >10% regression on any budget metric, or a
  `no-baseline` verdict at a new location) blocks the close until explained
  or fixed. Quote the `estimatedRealGpu` fps and the census deltas in the
  close note, not just draw calls.
- **Runs are only comparable at the same map location.** measure-perf samples
  wherever the persistent testacjs character is standing — a verification
  script that `@telepoi`s elsewhere and exits leaves the next run measuring a
  different scene (2026-08-29: a run at Eastham showed 39k draw calls vs the
  Holtburg baseline's ~15k — scene difference, not a regression). Since
  CORE.14.e measure-perf parks the character itself: `@telepoi holtburg` +
  `setPlayerYaw(0)` before every phase (skip with `--no-reset`, but such runs
  may not be ratchet-comparable). Treat any cross-location comparison as
  invalid.
- **Scene costs are phase MEANS, not end-of-phase point samples**
  (CORE.14.e). A single renderer.info read after a phase lands at an
  arbitrary camera heading — three same-code Holtburg runs on 2026-09-04
  point-sampled idle.drawCalls at 93 / 239 / 929 and turning.drawCalls at
  1046 → 228 → 1144, false-flagging the mechanical gate both directions.
  measure-perf now reads renderer.info ~once/second during each phase and
  records the mean (raw samples in the JSON under `renderSamples`; run
  marked `renderSampling: 'phase-mean-1s'`). The ratchet never compares a
  mean run against a legacy point-sample run — the first mean-mode run at a
  location starts a fresh baseline chain.
- **PERF.6 (2026-10-11): every frame, weighted by heading.** The 1/s
  schedule aliased with the turn: SwiftShader's turning phase does about one
  revolution per 2.6 s, so 1.3 s samples alternated between two headings
  (2026-10-10 turning samples 422 / 868 / 439 / 867 / 427 / 1223 …), and
  which two depended on frame timing. measure-perf now reads renderer.info
  on EVERY frame together with the camera yaw, and the phase value is the
  mean of 12 heading sectors' means (`summarizeInfoSamples`; runs marked
  `renderSampling: 'frame-heading-binned'`, a new baseline chain). Slow,
  heavy headings no longer count less for drawing fewer frames. Idle and
  running never turn, so they are one sector: the plain per-frame mean.
- **Ratchet noise floor (PERF.6).** Same-code SwiftShader runs spread wider
  than 10%. Consecutive LDD-8 Holtburg pairs 2026-09-26..10-10 (16 pairs
  within 30 min): idle/running draw calls and triangles median |Δ| 1–3%,
  max +6–13%; turning draw calls median 7%, max +19%; geometries median
  5–10%, max +32%; renderJs p50 median 9–27%, max +72%. A single-run
  baseline therefore fired REGRESSION on 77 of 129 historical runs, and the
  verdict stopped meaning anything. The ratchet (`compareToHistory`) now:
  1. compares against the per-metric MEDIAN of the last 3 comparable runs,
     so one outlier run cannot become the bar;
  2. reports a metric that is past tolerance but no worse than a value one
     of those 3 runs itself recorded as `noise` (printed, not failing): the
     same code has already produced it. A real regression clears every
     recent run and still exits 2. With one baseline both rules reduce to
     the old single-run comparison;
  3. gates geometries at 50% (`GEOMETRY_TOLERANCE`): it is a cumulative
     upload counter, not a per-frame cost, so a doubling fails and upload
     order does not. Geometry stability (leaks) is the memory soak's budget.
  The budgets themselves (10% draw calls / triangles, 25% renderJs) are
  unchanged. Replaying the 129 historical runs under the new rules flags 52
  instead of 77 (`tests/verify-perf-ratchet.ts` pins the rules); most of
  the remainder are real changes (the 2026-10-08 triangle rise is Automatic
  Degrades) or turning draw calls measured by the old aliased sampler.
- Real-GPU runs: Jake's machine, visible tab (hidden tabs suspend rAF).
  Headed Playwright (`--headed`) hangs under the local harness (sandboxed
  launch) — it works only from a plain terminal. The harness-safe path is
  `--attach` (CORE.14.d): start Chrome yourself with
  `--remote-debugging-port=9222`, keep the game tab visible/frontmost, then
  `npx tsx tools/measure-perf.ts --attach --ratchet`. It reuses the open
  game tab (or opens one), measures, and disconnects leaving your browser
  up. On real-GPU runs the ratchet also compares measured per-phase avgFps
  (>10% drop = regression) — `isSoftwareRenderer` in perf-ratchet-lib
  decides which mode a run is in; SwiftShader runs stay scene-cost-only.
- measure-perf now warns (console + `warnings` in the JSON) when every frame
  of a phase dropped its physics substeps (`droppedFrames == frames`, dt >
  HugeQuantum): camera input applies inside the substep loop, so such a
  turning/running phase silently re-measured the idle scene — pre-CORE.14
  SwiftShader runs did exactly this (identical render info across phases was
  the tell). Treat a warned phase's numbers as untrustworthy.
- **CORE.18 (2026-09-26): the turning phase holds ArrowRight.** CORE.18 made
  the controls true-handed, so ArrowLeft now turns the other way through the
  world. ArrowRight sweeps the world-space arc (yaw increasing from 0) that
  ArrowLeft swept for every earlier baseline, so runs stay comparable. The
  CORE.18 same-server-state A/B (verification/perf/core18-ab/) found every
  metric within 4%. Server/streaming state alone moved the Holtburg census
  from 5,079 to 6,783 meshes between runs that day, so when a ratchet flags a
  change that crosses a server-state shift, confirm it with an A/B on the
  same state before filing.
- **CORE.18.a (2026-09-26): measure-perf settles facing yaw 0.** Login and
  @telepoi now turn the camera to the server heading (the saved one / the
  POI's), so the post-park scene settle ran facing that heading and uploaded
  a different geometry/texture set before idle's setYaw(0) (idle geometries
  1,760 vs 666 on the same state, draw calls/triangles identical). The run
  now calls setYaw(0) before the settle. Same-state A/B (pre-change renderer
  vs CORE.18.a, verification/perf/perf-2026-09-26T05-15-49-718Z.json vs
  …T05-22-46-173Z.json): idle 685/52,044/666 vs 685/52,044/668, running
  679/51,799 vs 677/51,776; turning draw calls 801 vs 906 sit inside the
  per-sample spread every run shows (467–1,244, PERF.6).

## Memory soak + CPU profile (2026-09-30)

- `npx tsx tools/perf-soak.ts --stops 8` (real GPU; on AC or above 20% battery: Chrome's Energy Saver caps fps at 30 only at 20% or lower by default, and the 2026-09-30 flat 30 fps was at 10% battery) runs before closing any task that touched renderer/world/streaming code, and as the PERF discovery lens. **Budget:** at the end of the route (after the forced GC), GPU textures and geometries must be within 25% of their start, and the process-tree RSS must not grow more than 1 GB. A metric that climbs at every stop and stays up is a leak: find its owner (docs/perf-pass-2026-09-30.md has the Texture.needsUpdate stack-hook recipe) and fix it the same cycle.
- `npx tsx tools/perf-profile.ts` gives the top main-thread self-time functions and the per-process RSS split (renderer / browser / GPU, and the ArrayBuffer backing store). Use it for any fps or hitch finding before changing code.
- Commit both JSONs under verification/perf/ with the cycle's evidence.


### Loose text canvases: what the code read found (2026-12-22, MON.text-canvas-loose-macro-tab)

A loose canvas is backed, not retired and out of the document. `resource_beat` names them since 2026-12-22
(`textCanvasLooseAt`, docs/monitoring.md). What a read of every maker and a run of the real GameUI in happy-dom
(DAT fonts, a scripted macro, every VirindiTank tab and small window, the docked panel, the editor, chat, the
character panel, a logout and back in) showed:

- **Proven 2026-12-29: a window redrawn after it was CLOSED** (tests/verify-loose-canvas-closed-windows.ts, the real
  GameUI + VTankWindow + RoutineSync). The 2026-12-22 read below looked only at `tickAutomation`, which skips closed
  windows; the redraw closures themselves had no such check, and models keep them. `VTankWindow.redrawWindow` outlives
  the close (Options > Remote closes the main window too), and a load, a stored document changed by another tab or
  device (the 30 s re-check), `/vt refresh`, a `/vt` line while the store is unreachable, or a save landing late
  rebuilt the whole closed window. `VhsHotkeys.onChange` did the same for the Hotkeys window. Each rebuild cuts the
  build before it out of its named window, so it read plain `n:vvs-text`. Closed window, another tab storing a change
  every 30 s: 1,230 loose in 15 minutes (41 per rebuild); 0 after. A healthy store with only this tab's
  `/vt opt set` lines: 0 before and after. Fix: every plugin window's redraw does nothing unless its window is
  the open one (compared by element, not `isConnected`, so a window swept by `renderHUD` still takes a redraw).
- **The sampler does not release loose canvases, on purpose.** Coming back into the document would redraw one in a
  tree, but a canvas in a cache (UB's labels) or drawn from before it is placed would go blank, the garbage collector
  already takes the rest, and a release would hide the count that found this.
- **The other shape: a window that is still redrawn by `tickAutomation` after it left the
  document.** The HUD layer is emptied by `renderHUD` (every `showGame`); whatever is not put back by
  `reattachPluginLayers` or closed first stays referenced and detached, and each redraw builds into a tree no
  removal record will ever name. Measured with the docked Automation panel left open across a HUD rebuild:
  +476 loose per 120 s of a run. In the client's own flow `closeAllPanels` (main.ts teardownWorldState) closes
  that panel first, so this exact case is not reachable today; the HUD strip and the routine editor were the two
  that were neither closed nor put back (BUG.automation-strip-lost-on-relog, fixed: 2 loose per HUD rebuild, and
  the strip never shown again).
- **Bounded by design:** UB's map label cache (`ui/maps/UbMaps.ts` `texts`: canvases drawn from and never placed
  in a tree, dropped and released whole past 600). A page with UB maps open can sit at a few hundred loose for
  hours; it reads `n:bare:cache-ub-maps:vvs-text` (`n:bare:vvs-text` before 2026-12-29).
- **Not sources** (each checked): a `keptTextCanvas` handover in a rebuild that is attached (the ordinary case);
  the chat logs and floaty chat (trimmed with a release); LayoutRenderer's label registries (WeakMaps); the font
  sheets and tints (not tracked text canvases); VTankWindow / VTankRemote / StatusHud / VcsWindow while in the
  document (0 loose over 3 simulated minutes on every tab).
- **happy-dom is not the judge of a missed retirement.** It delivers no record for a removal inside a subtree
  that was itself removed earlier in the same task (browsers do, through transient observers), so a harness run
  can show "loose" canvases a browser retires (10 spell-bar labels per HUD rebuild here). Pass the window's own
  `MutationObserver` to `installTextCanvasRetirement` in a harness, or nothing is retired at all.
- Prod's 2026-12-29 page (1,165 loose, 65 % `n:vvs-text`, about 700 in 15 min) fits the closed-window shape in label
  and rate. Which trigger that player had is not known, and the earlier 12 -> 492 -> 1,332 page sent no label. If a
  later build still reports it, `n:top-…` names the tree.

### Data-sized lists in plugin windows: draw the rows in view (2026-12-22, BUG.goarrow-list-canvas-flood)

Prod: one end-of-retail page's beat read `textCanvasPeak` 18,389, `textCanvasSettledPeak` 9,444 and
`textCanvasBurst` 8,945, the burst and the peak both `vtank-aux-goarrow:vvs-text`. Cause, reproduced to the
canvas in happy-dom (tests/verify-goarrow-list-canvas-flood.ts): GoArrow's Atlas > Search with an empty Text box
matches the era's whole location database (4,463 at end of retail; 2,272 Dark Majesty; 1,077 AC1999). The
results list drew every row, two text canvases each, and every redraw of the window (any click in it) built all
of them again before the old ones were retired: 8,946 held, +8,945 on each redraw, past the 16,384 surface limit.

The rules that came out of it:

- **A list whose length comes from data draws only the rows in view** (`ui/automation/windowedRows.ts`: the
  column keeps its whole height, so the scrollbar is unchanged; a scroll builds the rows that enter and removes
  the ones that leave; rows that stay are not touched). It is the one mechanism: GoArrow's location lists,
  Splitpea's spell cards (which had its own copy of it) and UB Dungeon Maps' Search list use it. A new plugin
  list longer than a screen or two goes through it too.
- **A window that redraws by rebuilding its body wraps the rebuild in `rebuildKeepingTextCanvases`.**
  `renderVvsText` takes back the old build's canvas for the same text, colour, font and wrap, so a redraw that
  changes nothing makes none (GoArrow: 8,945 before, 0 after; 50 canvases held with 4,463 results).
- **A list's scroll offset lives on the kit's scroll wrapper** (`[data-scroll-key]` inside the list box, GameUI
  `addPanelScrollbar`), not on the box given to `kit.list`. GoArrow read and set the box, so with the real kit
  every click in a scrolled list sent it back to the top (a fake kit in the tests hid it).
- **Reading a beat:** a `textCanvasBurstAt` / `textCanvasPeakAt` naming one window with a burst in the thousands
  is a list drawn whole. Count the list's source (`node -e` over the era file) and compare with the burst.

Lists still drawn whole (lengths set by what the player made, none named by a beat so far): the VirindiTank
window's Route waypoints, Meta rules, Monsters and Items / Consumables lists and the loot editor's rules
(`ui/automation/VTankWindow.ts`, `lootEditor.ts`), the hotkey and Chat System lists, Mag-Tools' tables, and the
menu a GoArrow Route letter opens (at most 505 rows, letter A at end of retail). The Action History is capped at
1,000 rows. If a beat names one of them, move it onto `windowedRows` (rows there are a fixed 18 px; `paintLive`
must then read the live value when a row is built, not only repaint rows that exist).

## Session soak, crash alarms and hitch budgets (2026-10-03)

**Why:** Jake's session went grey and every label went blank. The cause was
macOS IOSurface exhaustion: each GPU-backed 2D canvas holds one, and our text
canvases are many and recreated often. The teleport-only soak never exercised
UI, combat or chat, so nothing caught it.

**Fixes:**
- 2D canvases are CPU-backed by default (`ui/CanvasBacking.ts`).
- Tinted text draws from cached tinted glyph sheets (`ACFontRenderer`). That
  cut UI canvas churn by 46% with identical pixels.

**2026-12-20, BUG.text-canvas-backing-churn.** CPU backing was not enough:
prod chrome://gpu still logged "Failed to allocate IOSurface of size 7x18 /
115x16 / 364x16 …" by the hundred before the GPU process died (a tab an agent
had driven for hours, mostly hidden). A drawn 2D canvas holds a GPU shared
image whether or not it is `willReadFrequently`, until it is collected, and the
UI replaces text and rebuilds panels by making new canvases. Now:
- A text canvas out of the document holds no backing (`CanvasBacking.ts`
  `trackTextCanvas` / `installTextCanvasRetirement`): a MutationObserver sets
  a removed text canvas to 0 x 0 in the same task's microtasks, and draws it
  again from its own recipe if the node is put back. Every `ACFontRenderer`
  and `renderVvsText` canvas is registered. Other canvases (radar, map,
  paperdoll, UB map labels drawn from but never attached) are not touched.
- Temp canvases are released after use with `releaseCanvas` (data-URL encodes,
  the agent's screenshot, evicted or dropped glyph tints, the replaced
  paperdoll portrait). New code that makes a canvas it will drop does the same.
- A font heal repaints only that font's labels, and a GPU reset heals each
  font once, not once per tint.
- Live counts: `textCanvasCounts()` (tracked / retired / revived, and `backed`
  = holding a backing now, attached or not; `acDebug.textCanvases()` in the
  page). The check of a build is the surface soak below.

**2026-12-21, BUG.automation-window-canvas-churn: the creation rate is a budget too.**
Retiring a dropped canvas bounds how many are held, not how many are made. Prod
(Edge / Windows / integrated GPU, a build with the retirement fix): a macro run
with the MiniRemote open made 118,165 text canvases in 30 min (about 65 a
second; a player without the macro makes about 4) and lost the WebGL context at
minute 32. The plugin windows rebuilt themselves from nothing on the
once-a-second tick whatever had changed. Now a window is rebuilt only when what
it shows of the run changed, and the texts that follow the run are replaced one
at a time (`CanvasBacking.ts` `keepOrReplaceTextCanvas`; `keepVvsText`,
`keepKitText`).
- **Expected `textCanvasesMade` per second with a macro running**, from
  `tests/verify-automation-canvas-churn.ts` (the real GameUI tick, happy-dom),
  before → after, the windows named open and nothing else:
  MiniRemote + Status HUD (4 rows) + Reporter 52 → 1.0; VirindiTank window on
  Options 41 → 1.0, on Route with 60 waypoints 81 → 0.7; Action History +
  Virindi UIs 6 → 3.0; Mag-Tools on Trackers / Mana with 12 items 43 → 1.5, on
  any other tab → 0; every window closed 0. The plugin layer's share of a
  session should be **under 5 a second** with any of these open; chat lines
  the macro causes come on top (one canvas a wrapped row). A `resource_beat`
  whose `textCanvasesMade` grows by more than about 20 a second between beats
  is a window rebuilding on a timer again: look at `textCanvasBurstAt`.
- **New timer-driven UI follows the same rule:** nothing is rebuilt when what
  it draws is unchanged, a closed window does no work, and a changing text is
  drawn through `keepOrReplaceTextCanvas` so an unchanged second makes nothing.
- Not measured in a browser yet (owed live): the real rate on the deployed
  build, and whether the context loss stops with it.

**2026-12-21, PERF.char-panel-rebuilds (branch `review/char-panel-rebuilds`, not merged: waits for Jake's review).**
The resource beat's `textCanvasBurstAt` named the character panel
(`l0x2100002e:e0x1000023d`) as the top text-canvas source of ordinary play:
bursts of 80-122 at a time. `GameUI.renderCharPanel` rebuilds the whole panel on
every refresh (each vital tick while it is open, twice per kill) and each
rebuild drew every text anew. The panel is still rebuilt whole, so nothing in it
can go stale, but a text the new build draws exactly as the old one did keeps
the old build's canvas:
- `CanvasBacking.rebuildKeepingTextCanvases(old, build)` offers `old`'s text
  canvases to the drawing code while `build` runs; `ACFontRenderer` asks
  `keptTextCanvas(sig)` before making a canvas and records each one it makes
  (`noteTextCanvasSig`). `sig` is everything the pixels depend on: the font
  renderer and the generation of its sheets, the text (or runs), colour, scale,
  outline, wrap width and justification. A kept canvas is handed over with no
  attribute but its size; the new build styles and tags it as it would a new
  one. It is the same rule as `keepOrReplaceTextCanvas` (same signature store),
  for a subtree rebuilt whole instead of one slot.
- Never kept: a retired canvas, one drawn before any 2D context loss the page
  has seen since, one lost and not yet restored, one whose redraw waits on its
  font, and anything drawn before the font's sheets changed, went blank or
  healed (`ACFontRenderer.drawGen`). Those are drawn anew, as before.
- `LayoutRenderer`'s label paint runs through the same call, so a label set or
  repainted with what it already shows keeps its canvas.
- **Expected canvases made per refresh** (`tests/verify-char-panel-rebuilds.ts`,
  the real panel in happy-dom, before → after): Attributes tab, a vital tick
  39 → 4; a kill (two refreshes) 78 → 10; Skills tab, a vital tick 100 → 3; a
  kill 200 → 9. Three per build are the tab labels' resting-state canvases,
  made and replaced inside the build (before and after).
- Other panels rebuilt whole (inventory, magic, social, options) can take the
  same one-line wrap around their rebuild when telemetry names them.
- Owed live before merge: before / after captures of the panel (both tabs, a
  row selected, scrolled), a same-frame pixel comparison, and the rate from
  `acDebug.textCanvases()` in a fight with the panel open.

### GPU surfaces: the soak that counts them (TOOL.gpu-surface-soak, 2026-12-21)

No sweep caught that bug because nothing counted 2D canvas surfaces: textures,
geometries, DOM nodes and the heap were flat while the GPU process's IOSurface
count climbed to its 16,384 limit. **The live gate's fast tier cannot see this
class**: its play-throughs and screen captures never count surfaces, and on
SwiftShader (`--no-gpu`, the cloud) there is no GPU process holding them the
way a player's Chrome does. This soak is the check, on a Mac with the real GPU.

```
# The surface check alone: text step + graphics loss, about 4 min. Exit 2 = a budget breached.
AC_BASE=http://localhost:<port>/ AC_BRIDGE=ws://localhost:9090 npx tsx tools/perf-soak.ts --surfaces-only
# The same with a REAL GPU-process crash (crashes the GPU process of the browser the tool itself launched):
AC_BASE=http://localhost:<port>/ AC_BRIDGE=ws://localhost:9090 npx tsx tools/perf-soak.ts --surfaces-only --loss=gpu-process
# The whole session soak (route, panels, combat, chat) also samples surfaces and ends with the loss step:
AC_BASE=http://localhost:<port>/ npx tsx tools/perf-soak.ts --stops 8 [--loss=gpu-process]
```

- **The probe** (`tools/lib/gpu-surfaces.ts`): `vmmap --summary <pid>` of the
  GPU process, the `IOSurface` row's last column (the region count). The GPU
  process is the `--type=gpu-process` child of the browser the tool launched,
  found by parent pid (other Chromes run on the Mac; never a name pattern).
  Null off macOS or when vmmap fails; the budgets then do not run and the tool
  says so (a `--surfaces-only` run on a Mac with no reading fails).
- **The text step** (`--text-rounds N`, default 24): Attributes (F8), Skills
  (F9) and Inventory (F12) opened and closed each round (144 toggles) with chat
  lines between, a reading after every round. Every sample of the route soak
  carries `gpuSurfaces` and `textCanvases` too.
- **Budgets** (real GPU, macOS; exit 2): the count never passes the ceiling
  (1500: the pre-fix client peaked at 3944 in this workload and the fixed one at 261, 2026-12-20; `--surface-ceiling N` or `AC_SURFACE_CEILING`), and the end sample
  (after the sweep and a GC) is within baseline + 25% + 100. The JSON
  (`verification/perf/soak-*.json`) has `surfaces: { baseline, min, max, final,
  ceiling, returnBound }`.
- **What the page counts** (`resource_beat`, `acDebug`): `textCanvases` (DAT-font
  and VVS text canvases holding a backing) and, since AUDIT.canvas2d-other-kinds
  (2026-12-21), `viewCanvases` / `viewCanvasesMade`: the kept 2D canvases that
  are not text (the examine / paperdoll / chargen / barber 3D views, the map,
  the UB map windows, the radar disc, its coordinates and the two debug lines),
  backed now and ever registered (`CanvasBacking.viewCanvasCounts`,
  `acDebug.viewCanvases()`; every soak sample carries `viewCanvases`). A HUD
  holds four and each open view one more, so in the world it reads 4 to about
  8; a count that climbs with `viewCanvasesMade` means views are not released
  when they leave the document. Not counted (bounded by construction): the
  font glyph sheets and tints (48 a font), nametag line canvases (one per
  shown line, at most 128, released with their texture), the UB map label
  cache (600, released on eviction), the one drag-icon canvas, the go-arrow.
- **What this soak does not exercise** (each makes canvases the text step never
  touches; check them by hand with `acDebug.viewCanvases()` and the surface
  count when one changes): examining creatures and players (one 3D view per
  examine), character creation's appearance and summary views (one per click),
  the barber, the UB map windows and their labels, UB nametags (off by
  default), item drags, the go-arrow, vendor and trade lists, a big inventory's
  icons (data URLs, no kept canvas), and the AC1999 and Dark Majesty panels
  (the run is end of retail). `--surfaces-only` presses F8 / F9 / F12 only: the
  paperdoll view is the one view canvas it makes (one per F12). The full soak
  also opens the map (F10).
- **Reference numbers** (2026-12-20, 144 toggles, a visible tab, the M-series
  GPU): the old code swings 500-1730 from a 155 idle and fails the return; the
  fix stays 177-184 from a 141 idle. A normal HUD holds a few hundred; the
  prod crash loop climbed about 100 a second.
- **The graphics-loss step** runs after the end sample (so the zero-loss
  budget above never sees it). `--loss=webgl` (the default on the real GPU):
  `WEBGL_lose_context` `loseContext()` on the game canvas, `restoreContext()`
  2 s later; page-level. `--loss=gpu-process`: opens `chrome://gpucrash` in a
  second tab of the tool's own browser (CDP `Browser.crashGpuProcess` if that
  leaves it running), which crashes that browser's GPU process: run it only
  against the tool's own throwaway browser, which is the only one it can
  reach. `--loss=none` skips it (the default with `--swiftshader`). Checks,
  60 s after the loss (`lossStepFailures`): (a) every surface reading of the
  last 20 s is within baseline + 25% + 100 and the count rises by at most 50
  over those 20 s; (b) the game canvas has its context back, or the
  lost-graphics notice (`#context-lost-notice`) is showing; (c) text is drawn:
  the visible 2D canvases with ink and with none are counted before and after.
  The real crash is the strict mode, because it is the one that reproduces the
  2026-12-20 loop (2D canvases get `contextlost`, fonts heal, labels repaint):
  the GPU process must have a new pid, the page must have counted a loss, no
  added blank canvas is allowed (2 in webgl mode), 90% of the inked canvases
  must be back (75%), and a missing surface reading fails instead of skipping.
- **Where it runs.** Every `perf-soak` job of the GPU worker (the daily
  60-minute run included) now samples surfaces and ends with the webgl loss
  step. The live gate's FULL tier has the step `surfaces-eor`
  (`perf-soak.ts --surfaces-only` on the gate's account). Not the fast tier.
- `AC_HEADED=1` opens a visible window instead of headless Chromium (the
  reference numbers were measured in a visible tab). Tests:
  `tests/verify-gpu-surface-soak.ts`.
- **Prod side** (TELEM.text-canvas-counts): every `resource_beat` carries
  `textCanvases` / `textCanvasPeak` and the monitor flags a session at 3000+
  (docs/monitoring.md). TELEM.text-canvas-peak-source adds the settled peak
  (`textCanvasSettledPeak`: what was still held once the observer had run),
  loose canvases and the owner labels, so a one-task rebuild burst is told
  from a pile-up (docs/monitoring.md, "Reading a text-canvas peak").

**`tools/perf-soak.ts` is now a session soak.** At each stop it runs the route,
cycles every panel with the retail default keys, fights a spawned Drudge
Skulker in combat mode, and sends chat. `--minutes N` repeats the route for a
long run, and `--route-only` gives the old behaviour.

**Budgets** (`tools/perf-soak-lib.ts`), on top of the texture, geometry and RSS
ones above. Exit 2 on a breach:
- Zero graphics-context losses (WebGL or 2D) in the session.
- DOM nodes, event listeners and in-page canvases (outside the chat log, which
  its 100-line cap bounds) end within +25% (+20) of the first stop.
- **Hitches, real GPU only:** per phase (running, ui, combat, chat), worst-window
  p99 frame ≤ 50 ms and worst single frame ≤ 100 ms. Teleport arrival is
  exempt. These are about 2× the first run on the M3 Max
  (`soak-2026-10-03T15-14-39`):

  | phase | p99 | worst frame |
  |---|---|---|
  | running | 24.8 ms | 41.0 ms |
  | ui | 18.2 ms | 50.8 ms |
  | combat | 17.7 ms | 18.3 ms |
  | chat | 17.5 ms | 26.6 ms |
  | arrived | — | 250 ms |

**Crash alarms.** The page counts graphics-context losses into
`window.__acHealth` (`ui/ContextHealth.ts`). Portal space's deliberate
`forceContextLoss` is marked and excluded. `tools/lib/game-session.ts` records
page crashes. `shot()` and capture-ui-screens' captures refuse to capture after
a crash or context loss (`CrashSignal`), so a broken frame can't pass as
evidence. Live check: a forced `WEBGL_lose_context` was counted on
`#game-canvas` and the next shot was refused.

**Host contention.** The hitch budgets assume the Mac runs only the soak. The
soak samples what else is running at every stop: other Playwright browsers,
the retail client, and the 1-minute load average. It prints `host quiet: …`
or `HOST CONTENDED in n/m samples (…)`. A contended run's frame budgets are
not this build's alone, so re-run it before treating a breach as a
regression. The GPU worker holds perf and perf-soak jobs until the host is
quiet (docs/gpu-worker.md). Evidence (PERF.gpu-soak-hitch-ee124a12): five
2026-10-04 soaks from 20:40Z on broke the running p99 budget, the pre-range
commit 58f711db included, at 73–97 fps and main-thread busy 0.91–0.99. Every
earlier run that day held 115 fps at busy 0.78. Four of the five measured
another session's browser as their own RSS.

**Long run.** Once a day: `node tools/gpu-queue.mjs request --kind perf-soak
--task OPS.session-soak --minutes 60`. It runs on the Mac when the worker's
guards allow.

## Mid-play hitches: shader-program relinks (PERF.gpu-soak-frame-hitches-28a525da, 2026-10-04)

The 28a525da real-GPU session soak broke the hitch budget in every phase
(running p99 266.9 ms, worst frames 625 / 558 / 856 / 333 ms in running / ui /
combat / chat). `tools/hitch-probe.ts` attributes each Long Animation Frame
to the functions sampled inside it and logs every WebGLProgram three.js
creates or releases. On a two-town route (Arwic, Cragstone; SwiftShader) the
long frames during play were dominated by `WebGLProgram.getUniforms` →
`getProgramInfoLog` / `getShaderInfoLog`, the synchronous wait for a link.
14 of the 63 program keys were **relinked**: three.js destroys a program when
its last material is disposed (the resource sweep after a teleport, a
despawned monster, the paperdoll's copies), and the next material with the
same key compiles it again on its first draw.

**Fix (transparent):** `scene/ProgramRetention.ts` holds one extra reference
on every program the first time it appears (`SceneManager.render`), so none is
ever destroyed and `acquireProgram` finds it again by key. Probe, same route:
programs released 30 → 0, recompiled keys 14 → 0, link-stall time inside
long play-phase frames 5,351 → 945 ms. The program count now plateaus at the
session's distinct keys (64 here) instead of swinging 31–38; that is the
intended cache, not a leak.

What remains is first-use, not churn: the paperdoll's first render on the
first inventory open, and portal space's first draw. They are filed separately.

## Where the frame goes, by bucket and by function (2026-10-31, M3 Max `--gpu`, Holtburg, LDD 8)

Prompted by an outside comparison (another three.js AC client) suggesting
draw count is the lever and pointing at creature parts, per-emitter
particles, "far interior furniture" and portal punches.

**Census fix.** The scene census measured distance from each mesh's own
position (and an InstancedMesh's local bounding sphere), so every cell
furniture InstancedMesh (under a cell group) and every portal punch (world
vertices on a mesh at 0,0,0) read as ">600 m" while standing a few metres
off. `tools/lib/scene-census.ts` now measures world-space bounding-sphere
centres, counts `visible` (whole ancestor chain visible), and adds a draw
census: renderBufferDirect calls per frame by category and blend class
(measure-perf.ts `draws`). Outdoors facing yaw 0: 0 of 848 furniture meshes
and 0 of 477 cell meshes visible; 408 draws.

**Draws by heading** (draw census, 30 frames per 30° step). Facing out of
town (yaw 300–120) 396–501 draws; facing into town (150–270) 678–1,437:

| yaw 240 bucket | draws | note |
|---|---|---|
| `part` (server-object Setup parts) | 350 | 43 objects, ~8 draws each, all within 100 m |
| `lod_N` (degrade-level part groups) | ~200 | ~16 objects, ~13 each, within 100 m |
| `envfurninst` + `envcell` (interiors through doorways) | ~356 | 60 cells; ~60% within 50 m, ~130 draws at 100–200 m |
| terrain base (unnamed, renderOrder −10) + `blendmerge` | ~257 | constant every heading; ~180 of them beyond 300 m |
| portal punch | 18–30 | |
| particles | 16–25 | |

**CPU profile, town view (yaw 210, idle), `tools/perf-profile.ts --throttle 4`**
(4× CPU throttle as the stand-in for PERF.integrated-gpu-cpu-bound): 24–26 fps,
idle 0.1% (main-thread bound); unthrottled 100 fps, also ~0 idle.
Self time: three.js draw submission 27.6%, three.js scene graph 20.6%
(updateMatrixWorld alone 8.1%, all from `SceneManager.render`), browser
(program) 19.3%, three.js other 6.6%, raycasts 5.5% (mouse-over
`pickAtScreenPos` 3.1%, camera collision `DungeonCollision` 3.1%), native 5%,
all game code together ~15% (world 4.8, scene 3.3, ui 1.5, effects 1.4).
Scene graph: 7,714 nodes, 4,672 (61%) under hidden subtrees; three's
updateMatrixWorld walks them every frame.

**Reading.** Draw submission is the largest single cost, but only about a
quarter of the throttled frame; the matrix walk over mostly hidden nodes is
the next fifth and needs no batching. The draw-heavy buckets are server-object
parts (~550 draws from ~60 objects), interiors seen through doorways (~350)
and terrain (~257 at every heading), not far furniture or punches.

### Shipped from it (2026-10-31): hidden-subtree matrix skip + base terrain pool

- **PERF.hidden-subtree-matrix-skip** (`scene/HiddenSubtreeMatrixSkip.ts`): the
  world scene's `updateMatrixWorld` stops at hidden top-level children. Their own
  matrices stay current; the subtree is refreshed the moment the child is shown
  (an accessor on `visible`), so pre-render readers (DegradeLod, picking, the
  indoor view's second pass with matrixWorldAutoUpdate off) never see a stale
  matrix. Nodes that override updateMatrixWorld (ParticleSystem's object,
  ObjectLights: they re-sync their own visibility there) still run every frame,
  and hidden nodes under a VISIBLE top-level object (degrade holders) are walked
  as before, because picking ray-casts a visible object's whole subtree.
- **PERF.terrain-base-pool** (`terrain/BaseTerrainPool.ts`): every landblock's
  base terrain triangles draw from one mesh per material. Vertices are
  origin-relative: baking world coordinates into float32 (as the overlay pool
  does) jittered vertices by millimetres in the GPU's view transform and changed
  10–23% of terrain pixels by up to 36 levels against the per-block meshes; with
  the mesh origin at its blocks' centre, 0–1,992 of 1.2M pixels differ, almost
  all by 1 level (PERF.overlay-pool-world-space-precision files the overlays).

**How it was validated** (`tools/perf-render-ab.ts` runs the speed A/B, matrix invariant and pixel A/B below in any era):
- Same-session A/B at 4× CPU throttle, Holtburg, median of 3 interleaved rounds
  (swap three's own updateMatrixWorld back in; hide the pool and re-add the frozen
  per-block meshes):

  | view | before | skip only | pool only | both |
  |---|---|---|---|---|
  | into town (yaw 210) | 26.3 fps, 26.4 ms, 1,332 draws | 27.5 fps, 24.9 ms | 27.1 fps, 25.4 ms, 1,224 | 28.3 fps, 23.9 ms |
  | out of town (yaw 0) | 49.0 fps, 10.4 ms, 396 draws | 56.2 fps, 7.8 ms | 52.5 fps, 9.4 ms, 319 | 60.4 fps, 7.0 ms |

  Dark Majesty (ClassicACE CustomDM, Holtburg, yaw 0): 33.5 → 39.9 fps,
  11.4 → 7.2 ms, 374 → 297 draws. AC1999 (start area): 96 → 104 fps,
  5.7 → 4.9 ms, 314 → 276 draws. `measure-perf --gpu` (unthrottled M3 Max):
  idle draws 415 → 319, renderJs p50 idle/turning/running 3.0/3.5/3.5 →
  1.7/2.0/2.0 ms.
- Matrix invariant, checked live after every render: each drawn, unfrozen mesh's
  matrixWorld against the product of its chain's local transforms. 0 mismatches:
  3.1M mesh-frames walking/turning outdoors, 755k in a Holtburg building interior
  (two-pass indoor view), 629k in a dungeon, 2.0M Dark Majesty, 1.7M AC1999.
- Same-frame pixel A/B of the pool against the per-block meshes (render, read
  pixels, swap, render again in one task; pool-vs-pool noise is 0): 12 views at
  Holtburg / Rithwic / Yaraq plus 4 each in Dark Majesty and AC1999.
- Streaming: a landblock crossing rebuilds the touched pool meshes in ~1–1.4 ms
  (4× throttle) and the next render is ~4 ms slower once (the upload); no frame
  over 100 ms in two minutes of running.

## Integrated-GPU CPU pass (PERF.integrated-gpu-cpu-bound, 2026-11-15)

Input: prod telemetry (322 integrated-GPU sessions, median CPU work 15 ms, 35%
at ≤ 30 FPS) and `verification/perf/profile-2026-11-15T11-56-25-719Z.json`
(4× throttle, Holtburg yaw 210, 30.5 fps). **Read profile line numbers against
`packages/renderer/node_modules/.vite/deps/three.js`**: the profile's
"setFromRotationMatrix 6427" is *Euler*.setFromRotationMatrix (Object3D's
quaternion → rotation sync), not Quaternion's.

Shipped, one commit each, each output-identical by test:

| fix | work removed (unit-test counts) |
|---|---|
| DegradeLod `partScaleZ` (no per-part decompose) | 1 decompose + 1 Quaternion.setFromRotationMatrix per registered part per frame → 0 |
| `world/RaycastBroadPhase` (three's sphere early-out first) | camera-boom / fallback casts: 582-mesh town, 3,000 rays: 1,746,000 → 4,068 objects flipped and cast |

Live check: `acDebug.matrixInvariant(true)` (or `?matrixInvariant`) compares
every drawn node's world matrix with a stock recomputation after each render.

Measured and rejected:
- **Dirty-tracked updateMatrixWorld** (skip compose / multiply when a node's
  position, quaternion, scale and parent are unchanged). A micro-benchmark with
  the real three.js (2,551 nodes, 240 animated) ran the stock walk at
  115–200 µs/frame and the dirty walk at 163 µs with version checks only and
  270 µs with the content snapshots needed to stay exact under out-of-band
  `updateWorldMatrix` / `updateMatrix` calls. V8 does the matrix math faster
  than the bookkeeping; the walk's cost is visiting nodes, not arithmetic. Only
  not visiting helps (the 2026-10-31 hidden-subtree skip, freezeStatic).
- **DatLightBudget's per-frame `traverseVisible`** (2.7% self): counting
  external point lights without it needs a hook on every PointLight's
  construction (a prototype setter on `isPointLight`). Its result only sizes
  zero-intensity fillers (program keys, no pixels), so it is safe, but it is a
  global three.js hook for ~3%, so it was not shipped in this core-rendering
  batch (Jake: fewer, safer wins).

### The standing 4x CPU-throttled number (2026-11-15)

**What it stands in for.** The players behind this task are CPU-bound, not
fill-bound: old MacBooks on Intel HD 5000 and similar integrated GPUs at about
20 fps, whose frame is mostly our main-thread work (prod: an HD 5000 at dpr 1
spent 28 of its 33 ms frame in CPU work). The M3 Max is unthrottled at
100+ fps, so the nightly number could not see a regression that costs them
5 fps. CDP `Emulation.setCPUThrottlingRate 4` slows only the main thread and
lands the Holtburg town view (yaw 210) at 24-30 fps, close to those players.
measure-perf's idle and running phases face yaw 0, out of town (49-60 fps at
4x on 2026-10-31); the turning phase sweeps the whole circle, town included.
It does not emulate their GPU; it measures our CPU cost.

**Where it lives.** `tools/measure-perf.ts --throttle N` runs the normal
idle / turning / running phases, re-parks at the Holtburg POI (the running
phase moved the character), settles at full speed, then runs the same three
phases under N x throttle and resets the rate to 1 (also on error, so an
`--attach` tab is left at full speed). The nightly `tools/local-gpu-perf.sh`
passes `--throttle 4` (`STANDING_CPU_THROTTLE` in `tools/perf-ratchet-lib.ts`).
Both passes land in the same `verification/perf/perf-<utc>.json`:

- top level, as before: `phases` (avgFps, p50 / p95 frame ms, hitches),
  `render` (scene costs), `renderJs`, and now `work`;
- `throttled`: `{ rate, phases, renderJs, work, ratchetVerdict, warnings }`.
  No scene costs: the scene is the same, and the unthrottled pass ratchets them.

`work[phase]` is the game's own CPU time per frame: frameStep from its first
line through `renderer.render()`, the sum of the page's FramePhaseTimer phases
(`__ac.framePhases`, read once per frame through its `frames` counter), the
same quantity prod telemetry reports as `workMedianMs` / `workP95Ms`. It has
`p50Ms`, `p95Ms`, `meanMs` and `phaseMs` (mean ms per frame in each
FRAME_PHASES phase: physics, anim, camera, fx, stream, hud, lod, render, ...),
so a throttled regression names its phase.

**Ratchet.** The throttled pass ratchets only against earlier throttled passes
at the same rate (`throttledView` / `compareThrottled`): same renderer,
location, phase length, sampling, draw distance and dynamic-resolution state,
median of the last 3, the PERF.6 noise rule. Throttled and unthrottled numbers
never meet. Tolerances are the existing ones: avgFps a 10% drop, hitch100 up by
more than 2, renderJs p50 and work p50 25% (both wall-clock CPU time). JSON from
before 2026-11-15 has no `throttled` section and no `work`; it still serves as
an unthrottled baseline (work is compared only once every baseline has it) and
never as a throttled one, so the first throttled run is `no-baseline` and the
chain starts there. Each pass keeps its own verdict (top-level `ratchetVerdict`
is the unthrottled pass's, `throttled.ratchetVerdict` the throttled one's), and
measure-perf exits 2 if either regressed, so the nightly job quarantines the
whole JSON. The 10% fps tolerance was set for unthrottled runs; if the first
week of throttled passes shows a wider same-code spread, widen it for the
throttled pass with that week's numbers rather than letting it cry wolf.

**Dynamic resolution stays off.** `renderAdaptConfigFor` (scene/RenderScale.ts)
turns it off whenever `navigator.webdriver` is set unless the URL has
`?renderAdapt=1`, and every launched run (`--gpu`, SwiftShader, `--headed`) is
a Playwright browser, so the buffer is fixed and the number is CPU cost, not
the controller's. An `--attach` tab in an ordinary Chrome has it on: the run
records `dynamicResolution` (whether `sceneManager.dynamicResolution` exists),
warns, and compares only with runs in the same state (absent = off).

**Held (2026-11-15, lead):** `scene/LazyObjectEuler` (Object3D.rotation converted from the quaternion only when read; 3.6% of the throttled frame) is not shipped: it patches three.js's Euler / Quaternion prototypes globally, and a three upgrade could silently break it. Revisit only with a three-version guard and a live A/B showing it matters. Branch worktree-agent-a736344154b2c1bc9, a5fdc9658.
