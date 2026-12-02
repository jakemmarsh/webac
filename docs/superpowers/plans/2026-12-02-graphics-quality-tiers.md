# Graphics Quality Tiers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One-click Classic | Low | Medium | High graphics tiers in a merged Graphics Options section, with a tier detected on first visit and a once-only slow-machine prompt.

**Architecture:** Pure tier logic (table, derivation, detection, slow check) lives in new files under
`packages/renderer/src/dreamweave/gfx/`, tested directly. Upstream files (`GameUI.ts`, `main.ts`,
`Capability.ts`, `DynamicResolution.ts`, tips) get only small guarded hook points (`isDreamWeave()`).

**Tech Stack:** TypeScript, three.js, vitest (`tests/verify-*.ts`), jsdom where the existing tips/options tests use it.

**Spec:** `docs/superpowers/specs/2026-12-02-graphics-quality-tiers-design.md` (read it with this plan).

## Global Constraints

- Every behaviour change is behind `isDreamWeave()`; the upstream edition's Options panel, rows and storage are unchanged.
- ASCII hyphens only in code, comments, commits and player text.
- Never write a test that reads `packages/**/*.ts` source text (`tests/verify-test-suite-hygiene.ts`). Extract logic into functions and test those.
- No `Math.random` token anywhere, comments included (`tests/verify-no-random-in-gameplay.ts`).
- Run `npx tsc -p tsconfig.json --noEmit` before every commit (vitest does not typecheck).
- Targeted test runs: `ACJS_TEST_LOCK=0 timeout -k 30 300 npx vitest run <file>`. Memory cap: never more than one full suite at a time; a full run is `timeout -k 30 1500 npm test` and is compared against a clean-baseline worktree's failing-file SET (about 51 files fail on clean `origin/main`).
- Fresh worktree: run `npm ci --ignore-scripts` first.
- Player-facing copy, verbatim (owner-approved with the design):
  - Notice title: `Graphics`
  - Notice body: `The game is running slowly on this computer. Choosing a lower setting here should make it smoother.`
  - Chat line: `Graphics set to <Tier> for this computer. You can change it in Options, under Graphics Options.` (`<Tier>` = `Classic` | `Low` | `Medium` | `High`)
- Tier button labels: `Classic`, `Low`, `Medium`, `High`; derived-custom caption: `Custom`.

## Review Focus

1. **Blocked or throwing localStorage**: detection, derivation and the prompt must never throw into boot or the panel; detection simply does nothing and the panel shows the derived tier. (Task 1, Task 3 tests.)
2. **An era that hides rows (1999: no Texture Filtering / Draw Distance / Degrade Distance)**: a tier click writes no hidden row, and the derived tier compares visible rows only, so a 1999 player can still see a lit tier. (Task 1 tests.)
3. **A hand-picked value outside every tier (Extreme draw distance, a dragged slider)**: the buttons show `Custom`, never the nearest tier. (Task 1 tests.)
4. **The slow trigger firing while a tutorial tip, a modal dialog, or a target mode is up**: the notice waits and still shows at most once; it is marked shown only when it actually renders. (Task 6 tests.)
5. **A player who changed one graphics row but not the others**: detection must skip them entirely (no partial overwrite). (Task 1 tests.)

---

### Task 1: Tier model (pure)

**Files:**
- Create: `packages/renderer/src/dreamweave/gfx/qualityTiers.ts`
- Test: `tests/verify-dreamweave-gfx-tiers.ts`

**Interfaces:**
- Consumes: `GfxPreset`, `GFX_PRESET_ORDER` (`dreamweave/gfx/contract.ts`); `classifyGpu`'s `GpuClass` type (`telemetry/WorldReporter.ts`).
- Produces:
  - `export type TierRowKey = 'landscapeTextureDetail' | 'environmentTextureDetail' | 'textureFiltering' | 'landscapeDrawDistance' | 'buildingDetailTextures' | 'landscapeDetailTextures' | 'adaptiveDegrade' | 'adaptiveDegradeBias' | 'degradeDistance'`
  - `export const TIER_ROWS: Readonly<Record<GfxPreset, Readonly<Record<TierRowKey, number | boolean>>>>`: the spec's tier table, values exactly:
    - classic: `{ landscapeTextureDetail: 3, environmentTextureDetail: 2, textureFiltering: 0, landscapeDrawDistance: 5, buildingDetailTextures: false, landscapeDetailTextures: false, adaptiveDegrade: true, adaptiveDegradeBias: -0.5, degradeDistance: 25 }`
    - low: `{ 2, 1, 1, 8, true, false, true, 0, 50 }` (same key order)
    - medium: `{ 1, 1, 3, 11, true, true, true, 0.5, 75 }`
    - high: `{ 0, 0, 3, 15, true, true, true, 1, 100 }`
  - `export function tierRowValues(tier: GfxPreset, visible: ReadonlySet<TierRowKey>): Record<string, number | boolean>`: only the visible keys.
  - `export function deriveTier(settings: Readonly<Record<string, unknown>>, gfxChosen: GfxPreset, visible: ReadonlySet<TierRowKey>): GfxPreset | 'custom'`: the tier whose preset equals `gfxChosen` AND whose visible rows all equal `settings`; else `'custom'`. Number compare with `Math.abs(a - b) < 1e-6`.
  - `export interface DetectProbe { software: boolean; gpuClass: 'software' | 'integrated' | 'discrete' | 'unknown'; deviceMemoryGb: number | null }`
  - `export function detectTier(p: DetectProbe): GfxPreset`: software or memory < 4 -> `classic`; integrated -> `low`; unknown -> `medium`; discrete -> `high`.
  - `export function detectionEligible(blob: Readonly<Record<string, unknown>> | null, gfxStoreRaw: string | null, untouched: Readonly<Record<TierRowKey, readonly (number | boolean)[]>>): { eligible: boolean; existingPlayer: boolean }`: eligible iff `gfxStoreRaw` is null AND every `TierRowKey` present in `blob` is one of `untouched[key]`. `existingPlayer` = `blob !== null`.
  - `export function untouchedValues(optionsDefaults, freshProfileOverrides): Record<TierRowKey, (number | boolean)[]>`: per key, the `GameUI.OPTIONS_DEFAULTS` value plus the `GameUI.FRESH_PROFILE_OVERRIDES` value. A saved blob holds the whole merged dict, so an untouched profile carries `adaptiveDegrade: true` from the fresh override. For `landscapeDrawDistance` it also allows `3`, the interim shipped default from 2026-09-10 to 2026-09-26 (`world/LandscapeDrawDistance.ts` header), which untouched profiles from that window saved.

- [ ] **Step 1: Write the failing tests** in `tests/verify-dreamweave-gfx-tiers.ts`:
  - `tier table matches the spec`: assert each of the four `TIER_ROWS` entries deep-equals the values above.
  - `tierRowValues skips hidden rows`: visible set without `textureFiltering`, `landscapeDrawDistance`, `degradeDistance` -> result has none of those keys.
  - `deriveTier finds each tier`: for each tier, `deriveTier({ ...TIER_ROWS[t] }, t, ALL)` === t.
  - `deriveTier is custom on an off-table value`: high rows with `landscapeDrawDistance: 25` -> `'custom'`.
  - `deriveTier is custom when preset disagrees`: low rows with `gfxChosen = 'high'` -> `'custom'`.
  - `deriveTier ignores hidden rows`: medium rows with `textureFiltering: 0`, visible set lacking `textureFiltering` -> `'medium'`.
  - `detectTier mapping`: software -> classic; discrete with memory 2 -> classic; integrated -> low; unknown -> medium; discrete with memory null -> high.
  - `detectionEligible`: null blob + null store -> `{ true, false }`; blob at retail defaults (with `adaptiveDegrade: true`, and separately with `landscapeDrawDistance: 3`) -> `{ true, true }`; blob with `landscapeTextureDetail: 0` -> eligible false; store present -> eligible false; blob with only non-tier keys changed (e.g. `chatFontSize: 3`) -> eligible true.
- [ ] **Step 2: Run** `ACJS_TEST_LOCK=0 timeout -k 30 300 npx vitest run tests/verify-dreamweave-gfx-tiers.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `qualityTiers.ts` with the signatures above.
- [ ] **Step 4: Run** the same command. Expected: PASS. Then `npx tsc -p tsconfig.json --noEmit`: no errors.
- [ ] **Step 5: Commit** `git add packages/renderer/src/dreamweave/gfx/qualityTiers.ts tests/verify-dreamweave-gfx-tiers.ts && git commit` ("gfx tiers: tier table, derivation and detection model").

### Task 2: Tier meta store

Deviation from the spec, recorded: instead of bumping `dw.gfx.v1` to v2, tier bookkeeping goes in its own key, so `GfxSettings.parseStored` and its tests stay untouched. Same data, no migration.

**Files:**
- Create: `packages/renderer/src/dreamweave/gfx/tierMeta.ts`
- Test: append to `tests/verify-dreamweave-gfx-tiers.ts`

**Interfaces:**
- Produces:
  - `export const TIER_META_KEY = 'dw.gfx.tierMeta.v1'`
  - `export interface TierMeta { v: 1; detectedTier: GfxPreset | null; detectedAt: number | null; slowPromptShown: boolean; pendingChatNotice: GfxPreset | null }`
  - `export function loadTierMeta(storage: () => Storage | null): TierMeta` (corrupt/absent/blocked -> fresh `{ v:1, null, null, false, null }`)
  - `export function saveTierMeta(storage: () => Storage | null, m: TierMeta): void` (never throws)

- [ ] **Step 1: Failing tests**: round-trip; corrupt JSON -> fresh; a storage whose `getItem`/`setItem` throw -> load returns fresh and save does not throw.
- [ ] **Step 2: Run**, expect FAIL. **Step 3: Implement.** **Step 4: Run**, expect PASS; typecheck.
- [ ] **Step 5: Commit** ("gfx tiers: tier meta store").

### Task 3: First-visit detection at boot

**Files:**
- Create: `packages/renderer/src/dreamweave/gfx/firstVisit.ts`
- Modify: `packages/renderer/src/boot/Capability.ts` (`CapabilityEnv` gains `gpuClass?: GpuClass`; `probeCapabilities` sets it from `classifyGpu(rendererString)` when `webgl2`)
- Modify: `packages/renderer/src/ui/GameUI.ts`: add `static persistOptionsPatch(patch: Record<string, boolean | number | string>, era: OptionsEra, eraOptionDefaults: Readonly<Record<string, boolean | number | string>>): void`, which reads `readPersistedOptionsSettings(era)`, merges `patch`, and writes it exactly the way `saveOptionsSettings` (~31321) does for a known era (shared blob without `ERA_DEFAULTED_OPTION_KEYS` plus `readLegacyEraOptions()`, then `writeEraOptionValues`). Refactor `saveOptionsSettings` to call a shared private static so the two write paths cannot drift.
- Modify: `packages/renderer/src/main.ts`, in the `runCapabilityGate` `probed` callback (~1560), guarded by `isDreamWeave()`: call `runFirstVisitDetection(...)`. This runs before the first `readPersistedOptionsSettings` at ~1692, so the first load uses the detected rows.
- Test: `tests/verify-dreamweave-gfx-first-visit.ts`

**Interfaces:**
- Consumes: Task 1 (`detectTier`, `detectionEligible`, `tierRowValues`), Task 2 (`loadTierMeta`, `saveTierMeta`), `GFX_STORAGE_KEY`.
- Produces: `export function runFirstVisitDetection(deps: { storage: () => Storage | null; probe: DetectProbe; now: number; visibleRows: ReadonlySet<TierRowKey>; untouched: Readonly<Record<TierRowKey, readonly (number | boolean)[]>>; readBlob: () => Record<string, unknown> | null; persistRows: (patch: Record<string, number | boolean>) => void }): GfxPreset | null`. It returns the detected tier, or null when not eligible. When eligible it: persists the rows via `persistRows`; writes `dw.gfx.v1` as `{ chosen: tier, overrides: {} }`; and saves meta `{ detectedTier: tier, detectedAt: now, slowPromptShown: false, pendingChatNotice: existingPlayer ? tier : null }`. The whole body sits in try/catch and returns null on any throw.
- `visibleRows` comes from the era rules main.ts already has: drop `textureFiltering` when `!textureFilteringOption(world)`, `landscapeDrawDistance` when `!landscapeDrawDistanceOption(world)`, `degradeDistance` when `!world.degradeDistanceShift`, and `landscapeDetailTextures` when `!landscapeDetailTexturesOption(world)`. Put this in `export function visibleTierRows(world: EraWorldRules): Set<TierRowKey>` in `qualityTiers.ts`. GameUI Task 4 uses the same function, plus its `landscapeDetailAvailable` host check.

- [ ] **Step 1: Failing tests**:
  - fresh storage + discrete probe -> returns `'high'`, `dw.gfx.v1` chosen high, `persistRows` got `TIER_ROWS.high` (visible keys), meta `pendingChatNotice` null.
  - existing blob at retail defaults + integrated -> `'low'`, meta `pendingChatNotice: 'low'`.
  - second call -> null (store now present), `persistRows` not called again.
  - blob with a changed tier row -> null, nothing written.
  - storage that throws -> null, no throw.
  - software probe -> `'classic'`.
- [ ] **Step 2: Run**, expect FAIL. **Step 3: Implement** `firstVisit.ts`, the Capability field, `persistOptionsPatch`, and the main.ts call (guarded).
- [ ] **Step 4: Run** this test plus `tests/verify-core17hf-options-config-defaults.ts`, `tests/verify-dreamweave-gfx-settings.ts` and `tests/verify-capability-screen-above-loading-overlay.ts`. Expected: PASS. Typecheck.
- [ ] **Step 5: Commit** ("gfx tiers: first-visit detection at boot").

### Task 4: Merged Graphics Options section with tier buttons

**Files:**
- Create: `packages/renderer/src/dreamweave/gfx/tierButtons.ts` (DOM + model; replaces `gfxOptionsRow.ts`'s role, so delete `gfxOptionsRow.ts` and move its still-used exports (`GFX_PRESET_LABELS`) into `tierButtons.ts`. Update its test imports.)
- Modify: `packages/renderer/src/ui/GameUI.ts` Config page build (~30427-30508): under `isDreamWeave()` only, replace the "Graphics Options" + "Rendering Quality Options" blocks with: the section header (`configString('graphicsSection')`), `addTierButtons(...)`, then the covered rows (in the spec's layout order, each keeping its current era condition and apply hook), then Full Screen, Sync with Refresh Rate, Screen Brightness and Multiple Pass Alpha. No Resolution row, no Rendering Quality header, no Enhanced Graphics dropdown. The non-DreamWeave branch keeps the current code byte-for-byte (move it into an `else` without edits).
- Modify: `GameUI.ts` footer Reset / Defaults (~30588-30610) and `optionsSnapshot` capture (~30069): under `isDreamWeave()`, the snapshot also records `gfxController.get().chosen`; Reset restores it via `setPreset`; Defaults applies `TIER_ROWS.low` rows plus `setPreset('low')`.
- Test: `tests/verify-dreamweave-gfx-tier-buttons.ts` (jsdom)

**Interfaces:**
- Consumes: Task 1; `GfxController`; `GFX_SOFTWARE_REASON`.
- Produces:
  - `export interface TierButtonsHost { settings: Record<string, boolean | number | string>; visibleRows: ReadonlySet<TierRowKey>; applyRows(patch: Record<string, number | boolean>): void; rerender(): void }`. `applyRows` is GameUI's existing `applyOptionsBulk(patch)` followed by `saveOptionsSettings()`. Verify that `applyOptionsBulk` runs each row's apply hook. If it does not, call the hooks named in the Config block.
  - `export function addTierButtons(host: TierButtonsHost, container: HTMLElement, controller: GfxController, opts: { software: boolean; recommend?: GfxPreset | null }): HTMLElement`: returns the button group element, which carries `data-dw-gfx-tiers` and has one `button[data-tier="<preset>"]` per tier. The lit one has `aria-pressed="true"`. When the derived tier is custom, none is lit and a `Custom` caption shows. `recommend` adds class `dw-gfx-tier-recommended` to that button. When software, all four are `disabled` and the `GFX_SOFTWARE_REASON` line shows.
  - Click handler: `controller.setEffects` cleared to no overrides, then `controller.setPreset(tier)`, `host.applyRows(tierRowValues(tier, visibleRows))`, `host.rerender()`.

- [ ] **Step 1: Failing tests**:
  - four buttons in order Classic, Low, Medium, High inside `[data-dw-gfx-tiers]`.
  - settings at `TIER_ROWS.medium` + controller chosen medium -> Medium has `aria-pressed="true"`, no Custom caption.
  - settings with `landscapeDrawDistance: 25` -> no button pressed, caption text `Custom`.
  - clicking High -> controller chosen `high`, `applyRows` received `TIER_ROWS.high` limited to visible rows, `rerender` called once.
  - software -> all disabled, reason text equals `GFX_SOFTWARE_REASON`.
  - `recommend: 'low'` -> Low has class `dw-gfx-tier-recommended`.
- [ ] **Step 2: Run**, expect FAIL. **Step 3: Implement** `tierButtons.ts` and the GameUI changes. Style the buttons from the panel's existing button look (`options-footer-btn` class family). The final look is the owner's call in game.
- [ ] **Step 4: Run** this test plus every `tests/verify-*options*.ts` and `tests/verify-core17h*.ts` file, and the existing tests that imported `gfxOptionsRow`. Expected: PASS, with the upstream-edition Options snapshots unchanged. Typecheck.
- [ ] **Step 5: Commit** ("gfx tiers: merged Graphics Options section with tier buttons").

### Task 5: Slow check (pure) and DynamicResolution read-only state

**Files:**
- Create: `packages/renderer/src/dreamweave/gfx/slowCheck.ts`
- Modify: `packages/renderer/src/scene/DynamicResolution.ts`: add read-only getters `get atRatioFloor(): boolean` (ratio <= min bound) and `get lastWindowMedianMs(): number | null` (the median of the most recent evaluated window). Control logic unchanged.
- Test: `tests/verify-dreamweave-gfx-slow-check.ts`

**Interfaces:**
- Produces:
  - `export const SLOW_CHECK = { settleMs: 60_000, sustainMs: 30_000, giveUpMs: 300_000, slowMedianMs: <DynamicResolution's DOWN_MS, imported> } as const`
  - `export class SlowCheck { constructor(armed: boolean); sample(s: { worldMs: number; windowMedianMs: number | null; ratioAtFloor: boolean; activePreset: GfxPreset }): 'idle' | 'fire'; get done(): boolean }`. `worldMs` is cumulative drawn-world time. It is "exhausted" when `ratioAtFloor && (activePreset === 'low' || activePreset === 'classic')`. A window counts as slow when exhausted and `windowMedianMs > slowMedianMs`. It returns `'fire'` once, when accumulated slow time reaches `sustainMs` after `settleMs` and before `giveUpMs`; after that it is `done`. A non-slow sample resets the accumulated slow time. When not armed it is always `'idle'`.
- [ ] **Step 1: Failing tests**:
  - samples before 60 s never fire, even if slow.
  - 30 s of slow exhausted samples after settle -> exactly one `'fire'`, then `'idle'` forever.
  - slow but `ratioAtFloor` false -> never fires.
  - slow with activePreset `medium` -> never fires.
  - a fast sample at 20 s of slow resets the count.
  - after 300 s -> never fires.
  - unarmed -> never fires.
- [ ] **Step 2: Run**, expect FAIL. **Step 3: Implement.** **Step 4: Run** this test plus the existing DynamicResolution tests (`ls tests | grep -i -E "render-adapt|dynamic"`). Expected: PASS. Typecheck.
- [ ] **Step 5: Commit** ("gfx tiers: slow-machine check").

### Task 6: The once-only slow prompt and the chat notice

**Files:**
- Create: `packages/renderer/src/dreamweave/gfx/slowPrompt.ts`
- Modify: `packages/renderer/src/dreamweave/tips/index.ts`: add `TipsHost.showNotice(n: { title: string; body: string; anchorSelector: string; onShown: () => void }): void` and a module-level `showTipsNotice(...)`. The notice queues while a catalog tip is showing, or while `targetModeActive` is set. It is not blocked by the Options panel, because its modal check excludes an `.ac-dialog-plate` that contains the anchor. It renders through the same view, with the "don't show tips" checkbox hidden (add `hideDisable?: boolean` to `TipsView.show`), and ignores the tips-disabled switch. `onShown` fires when it actually renders.
- Modify: `packages/renderer/src/dreamweave/tips/view.ts` to honour `hideDisable` and accept a raw selector anchor.
- Modify: `packages/renderer/src/main.ts`: feed `SlowCheck.sample` once per drawn-world frame from the DynamicResolution getters (guarded `isDreamWeave()`), armed from `!loadTierMeta().slowPromptShown && gfx.get().chosen !== 'classic'`. On `'fire'` or `?gfxSlowPrompt=1` (first settled world frame), call `runSlowPrompt`. On world entry, if `meta.pendingChatNotice`, call `gameUI.addSystemMessage(<chat line>)` and clear it.
- Test: `tests/verify-dreamweave-gfx-slow-prompt.ts`

**Interfaces:**
- Produces: `export function runSlowPrompt(deps: { openConfigPage(): void; scrollGraphicsIntoView(): void; setRecommend(tier: GfxPreset): void; showNotice: typeof showTipsNotice; current: GfxPreset; storage: () => Storage | null; forced: boolean }): void`. It opens the Config page (`gameUI.toggleOptionsPage('config')` only if not already showing it), scrolls the Graphics Options header into view, sets the recommend to one tier below `current` (never below classic), and calls `showNotice` with the verbatim copy and selector `[data-dw-gfx-tiers]`. `onShown` sets `slowPromptShown: true`, unless `forced`.
- [ ] **Step 1: Failing tests**:
  - `runSlowPrompt` with current `medium` -> recommend `low`, notice copy verbatim, after `onShown` meta `slowPromptShown` true.
  - forced -> meta unchanged.
  - TipsHost: a catalog tip showing -> notice not rendered; after `dismiss()` it renders and `onShown` fires once.
  - TipsHost: tips disabled -> notice still renders, and without the disable checkbox.
  - TipsHost: an open `.ac-dialog-plate` that contains the anchor does not block the notice; one that does not contain it does.
- [ ] **Step 2: Run**, expect FAIL. **Step 3: Implement.** **Step 4: Run** this test plus `tests/verify-dreamweave-tips.ts` and `tests/verify-dreamweave-tips-view.ts`. Expected: PASS. Typecheck.
- [ ] **Step 5: Commit** ("gfx tiers: once-only slow prompt and detection chat notice").

### Task 7: Telemetry (conditional)

- [ ] **Step 1:** Find where the world reporter sends its first-minute report (`telemetry/WorldReporter.ts`) and the server-side validation of that payload. If the payload accepts unknown fields without a server change, add `gfxDetected`, `gfxChosen` and `gfxSlowPrompt` with a test in that reporter's existing test file. If it would need a server or schema change, skip the task and report that.
- [ ] **Step 2: Commit** if done ("gfx tiers: report detected and chosen tier").

### Task 8: Branch verification

- [ ] `npx tsc -p tsconfig.json --noEmit`: no errors.
- [ ] Full suite `timeout -k 30 1500 npm test` in this worktree, and the same in a throwaway worktree at the same base. The failing-file sets must be identical, apart from files this branch fixed.
- [ ] Byte-scan the changed files for control bytes and non-ASCII dashes.
- [ ] Hand off for whole-branch code review. Then open the PR with `--repo Awful-Waffle-Rofl/dreamweave-web --base main`, a draft. State the CI-time impact (new test files, expected under 10 s added).
