# Graphics quality tiers and first-visit detection (design)

Status: design, 2026-12-02. Owner decisions are marked "(owner)". Everything else marked "(my call)" is the
orchestrator's proposal and can be corrected.

## Why

Players should be one click away from a graphics setup that suits their machine, and a new player
should not have to find that click at all on the first visit. Today the Enhanced Graphics effects and
the retail quality rows are set separately, across two sections, and the retail rows are expert knobs
(texture detail menus, degrade bias, draw distance) that a new player cannot judge.

## Goals

1. **One tier control: Classic | Low | Medium | High**, as four side-by-side buttons at the top of the
   Graphics Options section (owner). A click sets the Enhanced Graphics preset AND every retail quality
   row the tier covers (owner).
2. **Classic = the retail look and the bottom tier**, for weak PCs (owner): Enhanced Graphics off, the
   retail rows at their cheapest sensible values.
3. **Remove the Resolution row** (owner, conditional on it being unusable). It is unusable: it is a fixed
   readout `'1024x768'` with no options and no consumer (`GameUI.ts` Graphics Options block, the
   `addDropdownRow(..., configString('resolution'), '1024x768', undefined, undefined, ...)` call). The tier
   buttons take its place at the top of the section.
4. **Merge "Graphics Options" and "Rendering Quality Options"** into one section, headed "Graphics
   Options", so the tier's scope is the section (owner).
5. **First-visit detection** (owner: "guess, then check in world"): with no saved graphics settings in
   this browser, pick a tier from what the browser reports at load; then watch the first minutes in the
   world, and if the machine clearly cannot keep up, prompt once (below).
6. **The slow-machine prompt, once ever per browser** (owner): never downgrade automatically. Instead
   open the Config (Options) panel, scroll to the Graphics Options section, and show the new-player tip
   card (the `dreamweave/tips` card) pointing at the tier buttons, recommending a lower tier.

## Non-goals

- Any change to the upstream (non-DreamWeave) edition. Every change sits behind `isDreamWeave()`; the
  upstream build keeps its retail rows, sections and Resolution row as they are.
- Per-effect toggles in the UI (`setEffects` stays API-only, as today).
- Detecting upward (a strong machine guessed too low is never prompted to raise its tier).
- Server-side or per-account storage. Settings stay browser-local, so "first login" in practice means
  "first visit in this browser profile" (my call, follows the existing stores).
- Changing the dynamic-resolution / frame-time shed behaviour. It keeps running as today underneath.

## Anti-goals

- Overwriting a returning player's CHOSEN settings. Detection skips anyone who changed a covered row or
  picked an Enhanced preset; it only fills in for players still on untouched retail defaults.
- Nagging. The prompt shows at most once per browser, whatever the player does with it.
- An automatic downgrade (owner).

## Constraints (observed in code, origin/main d3309c7)

- `GfxPreset` is already `'classic' | 'low' | 'medium' | 'high'` (`dreamweave/gfx/contract.ts`); presets
  map to effect sets in `GfxSettings.ts` (`LOW`, `MEDIUM`, `HIGH`). Store key `dw.gfx.v1`.
- Software GPUs are already pinned to Classic (`GfxSettings.ts`, `isSoftware` from
  `boot/Capability.ts` `softwareGpu`). The tier buttons are disabled there with the existing
  `GFX_SOFTWARE_REASON` ("Needs a graphics card").
- The boot probe already gives `classifyGpu(renderer)` -> `software | integrated | discrete | unknown`
  (`telemetry/WorldReporter.ts`) and `deviceMemoryGb` (Chromium only, capped at 8).
- Retail rows and their stored values live in `GameUI.optionsSettings` (defaults `GameUI.ts` ~3314-3333,
  menu values `CONFIG_MENU_CHOICES` ~3412). Some rows are era-conditional (`degradeDistance`,
  `textureFiltering`, `landscapeDrawDistance`, `landscapeDetailTextures`): a tier writes a row only where
  the era shows it.
- `DynamicResolution.ts` already measures median frame time per window, sheds the Enhanced preset, and
  lowers pixel ratio and draw distance. It never rewrites the player's Landscape Draw Distance.
- The tip card (`dreamweave/tips`) anchors to a CSS selector and is suppressed while a modal
  `.ac-dialog-plate` is up. It has its own seen-list store (`dreamweave.tips.v1`).

## Approaches considered

1. **Guess at load only** from GPU class, memory and screen size. Instant and free, but browsers that
   mask the GPU (Firefox, Safari) mostly land on "unknown".
2. **Guess at load, then check in world** (picked by owner). Same free guess, corrected by real frame
   times from the first minutes in the world, using measurement that `DynamicResolution` already does.
3. **Benchmark before character select.** Most precise, but adds load time on the first visit and needs
   a representative test scene. Too much for the gain over 2.

Owner amendment to 2: the in-world check does not downgrade, it prompts once (Goal 6).

## Design

### Tier table (my call; exact values are tunable in one constant)

| Row | Classic | Low | Medium | High |
|---|---|---|---|---|
| Enhanced Graphics preset | classic (off) | low | medium | high |
| Landscape Texture Detail | Low (3) | Medium (2) | High (1) | Very High (0) |
| Environment Texture Detail | Medium (2) | High (1) | High (1) | Very High (0) |
| Texture Filtering | Bilinear (0) | Trilinear (1) | Anisotropic (3) | Anisotropic (3) |
| Landscape Draw Distance | Low (5) | Medium (8) | High (11) | Very High (15) |
| Environment Detail Textures | off | on | on | on |
| Landscape Detail Textures (era-only) | off | off | on | on |
| Adaptive Degrade | on | on | on | on |
| Adaptive Degrade Bias | -0.5 (speed) | 0 | 0.5 | 1 (detail) |
| Degrade Distance (era-only) | 25 | 50 | 75 | 100 |

Low equals the shipped retail defaults except Adaptive Degrade (on, as a fresh profile already starts).
"Extreme" draw distance (25) is never set by a tier; a player can still pick it by hand.

Rows the tier does NOT touch: Full Screen, Sync with Refresh Rate, Screen Brightness (display
preferences, not quality), and Multiple Pass Alpha (persisted, no reader). In the merged section Full
Screen, Sync with Refresh Rate and Multiple Pass Alpha sit above the tier buttons, followed by a light gap
(owner ruling 2026-12-02), and Screen Brightness stays below the tier-covered rows, so everything between
the tier buttons and Screen Brightness is what the tier sets.

### Tier selection state

- Clicking a tier: set the Enhanced preset (clears any per-effect overrides), write every covered row,
  save, apply each row's existing `apply*` hook, re-render the panel.
- Hand-changing any covered row afterwards: the buttons show **Custom** (no button lit, a small "Custom"
  caption). The shown tier is DERIVED: the tier whose full row set matches the current values, else
  Custom. Nothing extra is stored for it (my call: no stored tier that can drift from the rows).
- A shed by the frame-time controller is temporary and never changes the lit button (it changes
  `active`, not `chosen`).

### Merged section layout (DreamWeave edition)

```
Graphics Options
  Full Screen ...................... [x]
  Sync with Refresh Rate ........... [x]
  Multiple Pass Alpha .............. [x]
                                                (light gap)
  [ Classic ][  Low  ][ Medium ][  High  ]      (Custom)
  Landscape Texture Detail ......... [menu]
  Environment Texture Detail ....... [menu]
  Texture Filtering ................ [menu]     (era-only)
  Landscape Draw Distance .......... [menu]     (era-only)
  Environment Detail Textures ...... [x]
  Landscape Detail Textures ........ [x]        (era-only)
  Adaptive Degrade ................. [x]
  Adaptive Degrade Bias ............ ---o---
  Degrade Distance ................. ---o---    (era-only)
  Screen Brightness ................ ---o---
```

The "Rendering Quality Options" header and the "Enhanced Graphics" dropdown row are removed (the buttons
replace the dropdown). The buttons are styled from the panel's existing button look; final visual polish
is the owner's in-game call.

### First-visit detection (at load)

Runs once per browser, when the gfx store (`dw.gfx.v1`/`v2`) is absent AND every covered row in the saved
options blob (`ac_options_settings_v1`) is either absent or still at its retail default. So it covers a
brand-new browser AND an existing player who never changed the graphics rows (owner, 2026-12-02). A player
who changed any covered row, or who already picked an Enhanced Graphics preset, keeps their settings; their
shown tier is derived as above. The result is applied as if the player had clicked that tier, then saved,
so it never runs again.

For an existing player (an options blob was present), the first world entry after detection posts one
chat line (owner). Draft copy (my call, owner to approve): "Graphics set to <Tier> for this computer. You
can change it in Options, under Graphics Options." A brand-new browser gets no chat line (its settings were
never anything else).

| Probe | Tier |
|---|---|
| software GPU | Classic (already pinned) |
| `deviceMemoryGb` < 4 | Classic |
| integrated GPU | Low |
| unknown GPU (masked) | Medium |
| discrete GPU | High |

(My call. Apple Silicon classifies as integrated and lands on Low; the in-world check only prompts
downward, so an underestimate stays until the player raises it. Accepted for a first cut.)

Detection also stores `detectedAt` and `slowPromptShown: false` in the gfx store (bump to `dw.gfx.v2`
with a v1 migration that keeps `chosen` and `overrides`).

### In-world check and the one-time prompt

- Armed only while `slowPromptShown` is false and the current tier is not Classic.
- Uses `DynamicResolution`'s own windowed medians (no second frame-time measurement). After a settle
  period (the first 60 s of drawn world frames, which the loading noise dominates), it counts "slow"
  windows: median over `DOWN_MS` while the controller has nothing left to give (ratio at floor AND
  Enhanced already shed to its floor, or draw distance at its floor). Sustained slowness for about
  30 s of such windows inside the first 5 minutes of world time triggers the prompt. Constants are the
  builder's to tune, behind one named object and pinned by tests.
- The prompt: open the Options panel on its Config page, scroll the Graphics Options header into view,
  and show a tip card anchored on the tier buttons. Card copy (my draft, owner to approve):
  title **Graphics**, text "The game is running slowly on this computer. Choosing a lower setting here
  should make it smoother." The recommended button (one tier below current) gets a highlight.
- `slowPromptShown` is set to true the moment the card shows, so it never shows again even if the
  page closes. It is not added to the tips "Show new-player tips" switch: it shows even when tips are
  turned off (my call: it is a performance notice, not a tutorial).
- If a modal dialog or combat is in progress when the trigger fires, it waits until clear, within the
  same session; if the session ends first, the next session's check re-arms from zero.

### Telemetry (my call)

The existing world reporter already records GPU class. Add the detected tier, the chosen tier, and
whether the slow prompt fired, so the owner can see how good the guess is.

## Builder-check resolutions (my calls unless marked)

- **When detection runs:** at boot, before `main.ts` reads the persisted options (it reads Landscape Draw
  Distance before GameUI exists). Detection is a storage-only step: it writes the tier's rows into the
  options blob and the preset into the gfx store, so the first world load already uses them. No live
  `apply*` calls are needed at that point.
- **Eras:** a tier writes the ACTIVE era's entries only, and only rows the era shows. The derived tier
  compares only the rows visible in the current era. Switching era re-derives (it may show Custom).
- **Apply / Reset / Defaults:** a tier click edits the panel's working copy like any other row, preset
  included: Reset rolls back rows AND preset; Defaults sets the Low tier (Low equals the retail defaults).
  The preset change still renders live, as the Enhanced row does today.
- **Prompt vs tutorial tips:** the slow card queues behind any tip that is showing, never pre-empts it.
  The Options panel the prompt opens must not count as a suppressing modal for this card.
- **"Nothing left to give":** the dynamic-resolution ratio is at its floor AND the active preset is Low
  or Classic (a Medium/High chosen tier counts only after it has shed to Low). Read through a new
  read-only getter on `DynamicResolution`; its control behaviour does not change.
- **Telemetry:** client-only fields on the existing world report, only if the server accepts them
  without a schema change; otherwise dropped from this build.
- **Forced prompt:** `?gfxSlowPrompt=1` shows the prompt on the next settled world frame, bypasses the
  first-visit and `slowPromptShown` guards, and writes nothing. Inert without the parameter.
- **Software GPU:** detection writes the Classic rows and the gfx-store marker like any other tier, so it
  runs once; the buttons stay disabled with the existing reason.

## Left to the builder

- Button styling details within the panel's existing look.
- Exact slow-window constants, within the shape above.
- How the tip host is asked to show an out-of-catalog card (a new catalog entry with a programmatic
  trigger, or a host method), as long as it reuses the same card view.

## Verification

- Unit tests: tier table write-through (each tier writes exactly the covered rows, era-only rows skipped
  where hidden), derived Custom state, detection mapping, v1->v2 store migration, detection skipped when
  either store exists, slow-check state machine against synthetic window sequences (fires once, never
  below Classic, not before settle).
- Upstream edition untouched: the Options panel snapshot for a non-DreamWeave build is unchanged.
- Live check on web stage (owner): fresh browser profile on an integrated-GPU laptop and a discrete-GPU
  desktop; the slow prompt forced via a test URL parameter.
