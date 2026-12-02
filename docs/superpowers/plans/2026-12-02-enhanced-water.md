# Enhanced water: design and build plan

Status: APPROVED by the owner 2026-12-02 (see section 8 for the rulings). Options report with renders: https://claude.ai/artifact/JoQTUXBhUGr9USYQG1PSqX

Owner decisions (fixed): build all three tiers. Low = water texture flow plus a subtle sky tint by view angle. Medium = Low plus ripple normals, sun glint, Fresnel sky reflection, shoreline foam on the bank edge, and a depth tint from distance to shore. High = Medium plus a planar mirror that draws terrain and buildings only, skipped when no water is in view, and removed by the frame-time shed. Classic stays pixel-identical. Nothing new is downloaded or hosted; no client files change.

Citations are relative to the repo at 3d647e7. `three:` means three 0.186.1 `src/`.

## Summary

- **Water stays the retail terrain mesh.** No plane is added. `dreamweave/gfx/water/` adds a chained `onBeforeCompile` patch to:
  - the base pool materials of types 0x10-0x14;
  - the water-type blend overlays;
  - the land blend overlays (foam only).
- The pattern is the cloud-detail one (`clouds/index.ts`): restore with `forgetPrograms`, and keep the uniform objects for the life of each material.
- **The patch compiles from the CHOSEN preset; uniforms follow the ACTIVE one.** A shed from High to Medium turns the mirror off with no recompile (the Wave C rule). The one seam change needed is that features also hear `chosenEffects`.
- **Masks come from a world-space "water field"**, a small toroidal DataTexture built on the CPU from `TerrainManager.getLoadedMeshes()`. Per terrain vertex it holds a water flag, distance to shore and flow axis. Per cell it holds "base is water". Terrain geometry is not touched.
- **Foam follows the retail bank exactly**, because it is drawn from the overlay's own alpha-map edge.
- **High's mirror** is a half-resolution render of a private carrier scene. That scene holds proxy meshes, sharing geometry and material with the terrain, overlay and building pools, plus two proxy lights (sun and ambient).
  - It runs with the scaffold forced to the retail light line.
  - It uses an oblique near-plane clip.
  - It is skipped while sealed, in the indoor view, with no water in view, or when shed.
  - The shadow pass (`shadows/pass.ts:9-12`) is the precedent for the carrier.

## 1. Goals and non-goals

**Goal.** Ship the three tiers above. Classic stays pixel-identical. Programs for non-water materials do not change, except fine land blend overlays, which gain the shore-foam branch from Medium (it does no work off water cells). Every new per-frame cost is named and measured.

**Non-goals:**
- Transparency, refraction or a lake bed (retail has none, `main.ts:2903-2910`).
- Reflecting scenery instances, characters, creatures, particles or the sky. The sky in the mirror falls back to the sky colour.
- Foam on coarse (reduced-LOD) blocks.
- Rain ripples or wading splashes.
- Any new asset, any client file change, any stage deploy.

## 2. Current state

**Water geometry:**
- Water types 0x10-0x14 are opaque TexMerge terrain (`main.ts:2903-2910`). `isWaterTerrainType` exists (`packages/shared/src/physics/WaterMap.ts:47-49`).
- The base pool draws one mesh per terrain-type material, so each water type has its own pool mesh, at `TERRAIN_RENDER_ORDER` with `frustumCulled = false` (`terrain/BaseTerrainPool.ts:5-13,107-111,147-155`).
- A cell's base is the TexMerge base type: the first corner pair, else SW (`terrain/TexMergeCodes.ts:76-107`). It is stored in `cellTerrainTypes` (`LandblockMesh.ts:145-158`) and chooses the base material (`TerrainRenderer.ts:829-866`).
- **Mixed land and water cells come in both shapes:**
  - water is the base and land draws as blend overlays on top;
  - land is the base and water draws as a blend overlay.
- Overlays are transparent, use `alphaMap` on `uv` and the terrain texture on `uv1`, and are keyed `${terrainType}|${alphaGID}`, so a material does not know its cell's base (`TerrainRenderer.ts:386-479,541-567`; `OverlayMergePool.ts:177-182`).
- Material creation sites:
  - fine base: `TerrainRenderer.ts:250-254`
  - coarse base: `:735-744`
  - fine blend: `:553-565`
  - coarse blend: `:747-773`
- All terrain materials are `applyRetailLighting(..., 'landscape')`.
- Loaded block data needs no new hook: `TerrainManager.getLoadedMeshes()` (`terrain/TerrainManager.ts:156`) gives `cellCornerTerrainTypes`, `cellTerrainTypes` and `geometry.positions`.

**Retail shader:**
- The extension hook gets `(shader, kind)` and no material (`models/RetailLighting.ts:806`), and all landscape materials share one cache key (`:904-907`). So a `RetailShaderStep` cannot single out water.
- Registry steps can only add light to `dwL` (`shaderRegistry.ts:265-283`). Water needs to change the texture sample and the output colour, so it cannot be a registry step.
- `patchSamplerBias` rewrites the map sample to exactly `texture2D( map, vMapUv, acMipBias )` (`models/TextureSamplerPrefs.ts:429,434,449`).
- Landscape detail REPLACES `RETAIL_OUTGOING_LINE` in some eras (`models/DetailTexturing.ts:335-341`), so that line is not a stable anchor.
- three's Lambert fragment has `#include <opaque_fragment>` once, after `outgoingLight` and before fog (`three:renderers/shaders/ShaderLib/meshlambert.glsl.js:118`). `viewMatrix` and `cameraPosition` are in the fragment prefix (`three:renderers/webgl/WebGLProgram.js:770-771`).

**Per-material patch precedent:** clouds chain `onBeforeCompile`, add a cache-key suffix, keep uniform objects in a WeakMap, and restore with `forgetPrograms` (`clouds/index.ts:1-20,44-67,160-205`; `programs.ts:6-22`). Terrain materials have no dispose listeners.

**Seam:**
- Effects and presets: `contract.ts:22-51`, `GfxSettings.ts:21-23`. A shed steps the active preset down to a floor of Low (`GfxSettings.ts:145-151`).
- Features hear only the active effects (`install.ts:174`, `runtime.ts:58`). `chosenEffects` reaches only the registry (`install.ts:151-152`).

**Lights:** three tests layers on lights as well as meshes (`three:renderers/WebGLRenderer.js:1864-1882`). The filler-padded light count varies with the scene (`effects/DatLightBudget.ts:483-497`).

**Buildings:** exteriors are the `bldginst_*` InstancedMesh pool (`pooledBuildingMeshes`, `main.ts:2576-2596`). Unresolvable models fall back to per-object meshes (`world/LandblockObjectStreamer.ts:1141-1163`).

**Sky:**
- `skybox.horizonColor` is the fog colour. `skyColor` is the fog colour times `(0.35 + litDirBright*0.5)` (`effects/SkyboxRenderer.ts:962-968,1646-1649`).
- `env.cloudTime()` is held by `freezeTimeOfDay` (`gfx/env.ts:27-28`), so it gives gfx-ab a deterministic water clock.

**Pipeline:**
- HDR ceiling 1.3. The composite restores Classic's colour above 1.32 (`uniforms.ts:14,21`).
- The scene target stores display-encoded values (`isXRRenderTarget` + SRGB, RGBA8; `GfxPipeline.ts:10-27`).
- `SceneManager.indoorView` is non-null while the indoor-view multipass draws (`scene/SceneManager.ts:355,363`).

## 3. Design

### 3.1 Effect flags, presets, shed

- **New `GfxEffects` keys:** `water` (Low), `waterdetail` (Medium), `watermirror` (High).
  - `LOW += 'water'`
  - `MEDIUM += 'waterdetail'`
  - `HIGH += 'watermirror'`
- **The level is derived with implication:** `waterLevel(e) = watermirror ? 3 : waterdetail ? 2 : water ? 1 : 0`.
- **Compiled level** = `waterLevel(chosenEffects)`, used for defines. **Active level** = `waterLevel(effects)`, used for uniforms only.
- **Shed:** High to Medium sets `dwWaMirrorOn = 0` and stops the pass. Medium to Low sets `dwWaLevel = 1`. Neither recompiles.
- **Options UI:** no new rows; the tier buttons cover it.

### 3.2 Water field (`water/field.ts`, `water/fieldTexture.ts`)

- **Source.** Diff `env.terrainBlocks()` against the field's own block set in the frame hook. Changes go into a drain queue, processed at most 1 ms per frame. There is no upstream hook.
- **Per-vertex grid** (24 m spacing), RGBA8 with linear filtering:
  - R: water flag (1 for 0x10-0x14). Filtered, it gives a smooth water weight.
  - G: distance to the nearest non-water vertex, a two-pass chamfer capped at 96 m, computed with a 4-vertex margin from loaded neighbours. When a block loads, the borders of its neighbours are recomputed.
  - B, A: flow axis on running-water (0x10) vertices: perpendicular to the G gradient, with its sign from the flow-direction rule (section 8). Speed fades to 0 where the axis crosses the reference direction. Still water is (0.5, 0.5).
- **Per-cell grid** (R8, nearest): 1 where the cell's base type is water. Foam needs this.
- **Toroidal addressing:**
  - Texel = world vertex index mod N, with N = 8*(2R+3) for load radius R (R=25 gives 424^2, about 0.7 MB).
  - The shader samples at `(camVertex + rel/24) / N` with repeat wrapping.
  - `camVertex` is computed in JS in double precision, so a shift of the region origin never rebuilds the field.
- **Per-block summary** (for the mirror): for each water height, the water AABB and the cell count.

### 3.3 The water patch (`water/patch.ts`, `water/materials.ts`, `water/index.ts`)

**Material registry.**
- `TerrainRenderer.ts` exports `terrainMaterialHooks = { created: null }`, called at the four creation sites with `{ terrainType, role: 'base'|'blend', coarse }`.
- main.ts sets it to `recordTerrainMaterial` inside an `isDreamWeave()` block right after `new TerrainRenderer` (`main.ts:2506`), before `buildTerrainMaterials` (`:2533`).
- Recording does nothing else, so Classic and upstream are unaffected.

**Roles:**

| Role | Materials | Gets |
|---|---|---|
| 1 waterBase | base materials of 0x10-0x14, fine and coarse | flow and drift, all reflection terms, depth tint |
| 2 waterOverlay | water-type blend materials, fine and coarse | as role 1, plus foam on its own alpha where the cell base is NOT water (fine only) |
| 3 landOverlay | fine land-type blend materials | foam only, where the cell base IS water |

Roads are never patched.

**Lifecycle:**
- When `waterLevel(chosen)` changes, every recorded material is (re)patched with defines `DW_WA_ROLE`, `DW_WA_TIER` (the compiled level) and `DW_WA_RUNNING`, and cache suffix `|dwWater:<role><tier><r?>`. That is at most about 8 programs per tier.
- At level 0, every material is restored exactly (own-property aware) and `forgetPrograms` runs.
- Materials recorded later are patched on the next `before`.

**Uniforms (`dwWa*`).** Module-level singletons shared by all patched materials and never recreated:
- clock: `dwWaTime` (`env.cloudTime()`)
- levels: `dwWaLevel`, `dwWaMirrorOn`
- field: `dwWaField`, `dwWaCells`, `dwWaFieldXf`
- camera: `dwWaCamY`, `dwWaNoiseOff` (camera.xz mod 384 m)
- sky: `dwWaSkyH`, `dwWaSkyZ` (sRGB display values)
- sun: `dwWaSunDir`, `dwWaSun` (faded by sun elevation)
- mirror: `dwWaMirror` (a 1x1 dummy when unbound), `dwWaMirrorMat` (view space to mirror UV), `dwWaMirrorH`
- other: `dwWaCeil` = `DW_LIGHT_CEILING_HDR`, `dwWaProbe`
- Per material: `dwWaTint`, a fresh/sea/running preset.

**Anchors.** Each must be present exactly once, or that material stays retail and the error is recorded:
- **Map sample** (roles 1-2): `texture2D( map, vMapUv, acMipBias )` becomes `dwWaMap( vMapUv )`.
  - Still water: one sample with drift plus noise warp.
  - Running water: a two-phase flow map (two samples crossfaded) along the field's flow axis.
  - The drift is in `vMapUv` tile units. Base and overlay reach the same tiles per metre (`TerrainRenderer.ts:242-246,524-532`), so the bank is seamless.
- **Before `#include <opaque_fragment>`:** the shading block.
  - It works in display space: `sRGBTransferOETF(outgoingLight)`, then the shading, then `acSRGBToLinear`, matching retail's multiply in sRGB (`DetailTexturing.ts:169`).
  - `rel = transpose(mat3(viewMatrix)) * (-vViewPosition)` is the camera-relative world offset.
  - Noise uses `rel.xz + dwWaNoiseOff`, with noise that tiles every 384 m, so float precision near 32 km never shows.

**Shading per level:**
- **L1:** a mix toward the sky colour of the flat reflection by 0.2 x Fresnel. Stronger turns the sea milky grey (learned in the mock-up).
- **L2:**
  - ripple normal from two octaves of scrolling noise derivatives;
  - Schlick Fresnel sky reflection, at most about 0.5;
  - sun glint `pow(max(dot(r, L), 0), 200) * dwWaSun`;
  - depth tint `mix(1, tint, smoothstep(0, 1, G))`;
  - foam: a band where the water weight is about 0.35-0.8, broken up with noise and a slow pulse, lit by `acLight` so it never glows at night.
  - **Role 3 compositing:** `f' = f*(1-a)`, `rgb = (land*a + foam*f')/(a+f')`, `alpha = min(1, a+f')`.
- **L3:** sample `dwWaMirror` at the projected position offset by the ripple normal. The weight is `m.a`, times a height match to `dwWaMirrorH`, times `dwWaMirrorOn`. The reflection is `mix(sky, mirror, weight)`, and the glint is multiplied by `(1 - weight)`.
- **Final clamp** to `dwWaCeil` (1.3, below the composite restore's 1.32).
- **Probe:** `dwWaProbe` paints roles 1-2 magenta (gfx-ab).

**Interactions:**

| System | Interaction |
|---|---|
| Fog | Applied after the block, so the water fogs normally. Reflections fog twice (accepted). |
| Sky | Not sampled: horizon and zenith colours only. |
| Shadows | Shadow the retail diffuse as before. The glint is not shadow-masked. |
| SSAO | Unchanged. |
| Bloom | Sees a glint at or below 1.3. |
| Per-pixel lighting | No interaction. |

### 3.4 High: the mirror pass (`water/mirror.ts`, `water/mirrorMath.ts`)

**Choice M1 (recommended): private carrier scene.**
- Proxy `Mesh`/`InstancedMesh` objects share geometry, material, `instanceMatrix`, `count`, `visible`, `matrixWorld`, `renderOrder` and `boundingSphere` with the sources. They sync each frame and rebuild when `env.reflectables().version` changes.
- Two proxy lights copy `env.sun()` and `env.ambient()`; `fog = scene.fog`; `background = null`.
- About 100 objects are traversed instead of the whole scene. No scene callbacks run, the background is never drawn (it would set alpha to 1 everywhere, `SkyboxRenderer.ts:1641`), and the program set is stable.

**Fallback M2:** layers on the main scene. It needs no proxy upkeep, but it traverses the whole scene and needs `background` and `matrixWorldAutoUpdate` suspended. Use it only if proxy sync proves fragile.

**Drawn:** `TerrainRenderer.poolMeshes()` minus water roles 1-2 (non-water base, land and road overlays, fine and coarse), plus every `pooledBuildingMeshes` entry.

**Not drawn:** water itself, scenery, statics, cells, characters, particles, the sky, per-object fallback buildings.

**Program gating.** Each newly seen material is compiled with `renderer.compileAsync` on a one-proxy carrier, and its proxy stays hidden until that resolves. A switch to High then shows sky-fallback water for a few frames instead of hitching.

**Camera and target:**
- Reflect the main camera about y = H, copy the projection, apply an oblique near plane at y = H (Lengyel, as three's Reflector does), and build `dwWaMirrorMat = bias * P_m * V_m * inverse(V_main)`.
- Target: half the drawing buffer on each axis, capped at 1280x720. RGBA8 SRGB with `isXRRenderTarget = true` (display-encoded). No MSAA, a depth buffer, linear filtering, no mips. Cleared to (0,0,0,0), so alpha is coverage.
- The target is freed 5 s after `watermirror` turns off.

**Frame hook `water`** (last in `GFX_FEATURES`):
- **`before`:**
  1. Drain the field.
  2. Write the uniforms.
  3. If the mirror is active, the view is not sealed, and the indoor view is not drawing: frustum-test the water AABBs, pick H, and if the camera is above H + 0.05, render the mirror inside `rt.shader.retailOnly(...)`. That call snapshots and resets the scaffold, so the main-camera view-space lighting state never leaks into the mirror.
  4. Restore the render target, autoClear and clear colour and alpha inside the same call.
- **Choosing H:** score = sum over visible water blocks at height h of `cells / max(d, 48)^2`. Keep the current H unless another height beats it by 1.5x. Below a minimum score, render nothing. Water at other heights falls back to the Medium sky reflection.
- **`after`:** `dwWaMirrorOn = 0` and the dummy is bound, so portal space and any draw outside the frame never sample a stale target.
- **Excluded views:**
  - sealed interiors and dungeons;
  - the indoor view, including its outside backdrop pass (new `env.indoorView()`), so water seen through windows gets Medium;
  - portal space (no frame hook runs there).
- **Debug info `water`:** `{ level, compiled, patched, field: { blocks, queue, lastMs }, mirror: { rendered, reason, H, size, calls, triangles, cpuMs, pendingCompiles } }`.

**Costs:**
- Field: per load O(blocks x 289), drained at most 1 ms per frame, 0 at steady state.
- L1/L2: per water pixel, 1-2 map samples, 2 field samples and about 2 noise octaves.
- L3: one extra `render()` of about 100 proxies at a quarter of the pixel count, plus one sample per water pixel. 0 when skipped.
- Memory: up to about 1 MB of field, plus the mirror target and its depth buffer.

## 4. Seam changes (Step 0)

- **`contract.ts`, `GfxSettings.ts`:** the three flags, `NO_EFFECTS`, the preset lists. Update the pins in `tests/verify-dreamweave-gfx-settings.ts` and `verify-dreamweave-gfx-tiers.ts`.
- **`runtime.ts`, `install.ts`:** `onEffects` listeners get a third argument `chosen`. The fanout emits when either changes. Existing listeners ignore the extra argument.
- **`runtime.ts`, `install.ts`:** `rt.shader.retailOnly<T>(fn: () => T): T` (snapshot, `resetScaffold`, run, restore in `finally`).
- **`env.ts`, plus `createGfxWorldEnv` sources in main.ts:**
  - `indoorView()`
  - `ambient()`
  - `skyColors()`
  - `terrainBlocks()`
  - `reflectables(): { version, terrain, buildings }`
  - Add `NULL_ENV` defaults, and extend the plain-object `GfxWorldEnv` fakes in `tests/` (the typecheck catches what vitest does not).
- **`TerrainRenderer.ts`:** `terrainMaterialHooks` and its 4 call sites, `poolMeshes()`, `poolVersion`.
- **`main.ts`:** the guarded hook assignment after `:2506`, and the env sources.
- **`water/contract.ts`, `water/constants.ts`:**
  - uniform names and types;
  - the field encoding;
  - the role enum and the cache-suffix format;
  - `waterLevel()`;
  - `WaterBlockSummary`.
- **Stubs:** `water/index.ts` (an installer that does nothing, registered last) and `tools/lib/gfx-ab-expect/water.ts`.

## 5. Steps

| Step | Who | Files owned | Change | Verified by | Cost |
|---|---|---|---|---|---|
| 0 Seam | engineer | section 4 | flags, chosen fanout, retailOnly, env, terrain hooks, contract, stubs | seam test gains: the fanout emits on a chosen-only change; retailOnly restores on throw; the hook is called once per created material with role and type; a null hook changes nothing. Pins updated, `tsc --noEmit`, gfx-ab `--expect base` identical | M, ~0.5 d |
| 1F Field | worker | `water/field.ts`, `water/fieldTexture.ts`, field test | pure builder plus toroidal textures plus drain | synthetic grids: exact chamfer on a lake and a 1-cell river; cap 96 m; a neighbour load recomputes the border; flow axis perpendicular to the gradient; flip fade; toroidal index under an origin shift; drain budget on an injected clock; per-height AABBs | S-M, ~0.5 d |
| 1S Patch | engineer | `water/patch.ts`, `water/materials.ts`, `water/index.ts`, patch test | GLSL builders, roles, lifecycle, `waterProbe` | each anchor exactly once, and a missing anchor leaves the material retail and records the error; works with and without landscape detail; suffix per role and tier; a chosen change re-patches and a shed does not; `NO_EFFECTS` restores own-property-exact plus `forgetPrograms`; uniform objects identical across cycles; role 3 compositing pinned as a JS mirror; clamp at or below 1.3 | L, ~1.5 d |
| 1M Mirror | engineer | `water/mirror.ts`, `water/mirrorMath.ts`, mirror test | carrier and proxies, camera and oblique clip, H choice, gating, state restore, debug info | math: reflected camera; a plane point lands on the oblique near plane; `dwWaMirrorMat` matches the mirror projection; H scoring, hysteresis, minimum, camera below the plane; each skip renders nothing; renderer state restored; retailOnly wraps the render; water is never proxied; a new material stays hidden until `compileAsync` resolves; `after` zeroes and binds the dummy | L, ~1.5-2 d |
| 2T gfx-ab | worker (after 1F) | `tools/lib/gfx-ab-expect/water.ts`, `types.ts`, `gfx-ab-lib.ts` variants, `index.ts`, selftest | variants `fx:water-probe` and `fx:high-shed`; the scenes below | selftest green; scenes resolve | S, ~0.5 d |
| 3 Integration | orchestrator | none | merge, reconcile, DW-edition `gfx-ab --expect water --png`, cost table, PNG sheet | failing-file set equals a baseline worktree; rows and budgets below | ~0.5 d plus owner look review |

1F, 1S and 1M run in parallel. 2T starts when 1F lands (3-agent cap). The look constants (tints, foam band, Fresnel cap) are tuned by the orchestrator with the owner after Step 3.

**Scenes** (2T derives the telelocs from the dat scan):
- `holtburg-river-noon`: the 28 m river east of Holtburg, looking along it, with a bank and a building in frame.
- `coast-noon` and `coast-dusk`: a 0 m sea coast with a bank, open sea and land in frame.

**Rows (`--expect water`):**

| Pair | river-noon | coast-noon | coast-dusk | holtburg-noon | dungeon |
|---|---|---|---|---|---|
| classic vs `fx:water` | differs, min 1% | differs, min 1% | any | any | identical |
| `fx:water` vs `fx:water-probe` | differs, min 3% | differs, min 10% | any | any | identical |
| `fx:water` vs `fx:waterdetail` | differs | differs | any | any | identical |
| `fx:waterdetail` vs `fx:watermirror` | differs | differs | any | identical if no water in view | identical |
| `medium` vs `fx:high-shed` | identical (else downgrade to `info().water.mirror.rendered === false`) | identical | any | any | identical |
| base `classic@end` | identical | identical | identical | identical | identical |

**Budgets** (RTX 4080 SUPER, median of at least 3 rounds):

| | river-noon GPU (ms) | coast-noon GPU (ms) | render CPU (ms) | no water in view |
|---|---:|---:|---:|---|
| Low over Classic | +0.1 | +0.1 | +0.1 | +0.0 |
| Medium over Low | +0.3 | +0.3 | +0.0 | +0.0 |
| High mirror over Medium | +0.5 | +0.5 | +0.5 cap | +0.0 (skipped) |

Also report the mirror's own `cpuMs`, calls and triangles, and `warmMs` after a switch to High (at most 1.3x Medium, as in Wave C).

**Owner stage test:**
1. Low at the Holtburg river: the water drifts and the river flows along its banks.
2. Medium: ripples, a noon glint, foam on both kinds of bank cell, darker water away from shore.
3. High: buildings and banks reflect in the river and the sea.
4. Walk into a doorway: no hitch, and the window view keeps Medium water.
5. Enter a dungeon and recall: no stray reflections in portal space.
6. Force a shed (`__ac.gfx.shed()`): the reflection goes away with no hitch.
7. Classic: retail water.

## 6. Invariants for the parallel tracks

- **Frozen during 1F/1S/1M/2T:** the Step 0 files, `TerrainRenderer.ts`, `main.ts`, `RetailLighting.ts`, `shaderRegistry.ts`, `GfxPipeline.ts`, `shadows/*`, `clouds/*`, `programs.ts`.
- **Names:** uniforms, the field encoding, the role enum, the cache suffix and `waterLevel()` come only from `water/contract.ts`.
- **Water roles 1-2 never draw in the mirror.** `dwWaMirror` is the dummy outside its sampling window. GLSL samples it only when `DW_WA_TIER >= 3`.
- **Frame hook:**
  - `before` is idempotent per frame.
  - Every renderer state change is restored in the same call.
  - The mirror renders only inside `retailOnly`.
  - `after` zeroes `dwWaMirrorOn`.
  - A throw leaves the uniforms off.
- **Compilation:** defines come from the chosen level only; runtime state is uniforms only.
- **Output clamp** at or below `DW_LIGHT_CEILING_HDR`.
- **Tests:** call functions only, never read source. No `Math.random` token. Typecheck before each commit. `ACJS_TEST_LOCK=0 timeout -k 30 300 npx vitest run <file>`. ASCII only.
- **Reconciliation (Step 3):**
  - dump `info().water` and the patched roles and suffixes;
  - list each track's `dwWa` uniforms against the contract;
  - run `git diff --name-only` per track against its allowed files;
  - rerun the base rows.

## 7. Risks

- **Lights are layer-tested,** so the carrier has its own proxy lights. If the landscape or object kinds secretly read point lights, the mirror would light wrongly. 1M verifies `RetailLighting.ts:546-548` first.
- **Mirror programs are a separate set** whenever the main scene has pooled point lights. `compileAsync` gating costs a few frames without reflection, but no hitch.
- **A glint above 1.32 would be erased** by the composite restore; hence the 1.3 clamp.
- **The landscape detail pass replaces the outgoing line,** so the patch anchors on `opaque_fragment`.
- **Double fog** slightly washes out far reflections.
- **The sky fallback is only the fog-derived gradient** (no clouds or Veil). It decides the look on every tier; a later sky-probe render could replace it.
- **Foam gaps:** none on coarse blocks or on cells with 3-4 types, and none between two different water types (deliberate).
- **Running-water direction has no retail source:** rivers are flat. This is an owner call (section 8).
- **Gaps in the reflection:**
  - per-object fallback buildings are not reflected (rare);
  - the glint shows in building shadows on High (the coverage mask hides the worst of it);
  - the mirror stops at doorways (indoor view uses sky fallback).
- **Restore safety:** `forgetPrograms` on terrain materials calls `dispose()`. It is safe only while terrain materials have no dispose listener.

## 8. Owner rulings (2026-12-02)

1. **Running water flows toward the nearest sea or lake.**
   - The field adds a breadth-first distance, measured through water vertices only, from every still-water vertex (types 0x11-0x14) across the loaded blocks.
   - On running-water (0x10) vertices, the flow axis is the downhill direction of that distance, i.e. toward the nearest still water by path through the river.
   - If no still water is reachable in the loaded area, the speed is 0 (drift only).
   - The direction may flip when the target water unloads; the owner accepted that.
   - Track 1F owns this and replaces the fixed-rule sign in 3.2.
2. **High mirror render-CPU cap: +0.5 ms at river-noon** (tighter than the proposed 1.0). The budget row in section 5 becomes +0.5 ms. If it is over, apply the levers in order:
   1. a quarter-resolution target;
   2. re-render every 2nd frame;
   3. terrain only.
   Report which lever was needed.
3. Water at heights other than the mirror plane keeps the Medium sky reflection on High.
