# Front door character preview

A live 3D paper doll for the DreamWeave front door. It runs in a DOM page before the game engine exists. It is
fed piece by piece from the hosted character-creation set (`docs/chargen-set.md`; the format is
`../../chargenSet/format.ts`).

| file | what |
|---|---|
| `kit.ts` | `createCharacterPreview` / `createLookPreview`: its own WebGLRenderer on your canvas, camera, light, idle animation, input, resize, context loss |
| `controller.ts` | what is shown and when: latest request wins, the last complete figure is held, status events, intent prefetch |
| `figure.ts` | the renderer stack over a resident DAT, the build ids (the set tool's own id functions), the look snapshot path |
| `effects.ts` | the figure's Setup DefaultScript (particle emitters: the Umbraen smoke body and head wisps), with the world's PhysicsScriptPlayer over the resident DAT |
| `fetcher.ts` | pointer / pack / object fetches: verify, de-duplicate, cache, retry |
| `localPortal.ts` | the select doll's second source: worn gear the set lacks, read in byte ranges from the player's own portal.dat in OPFS |
| `intent.ts` | the 150 ms rest detector and the Save-Data / slow-connection policy |
| `dev/` | a dev page with heritage, sex and option controls (see "Dev page" below) |

## API

```ts
import { createCharacterPreview, createLookPreview } from './dreamweave/frontdoor/preview/index.js';

const preview = createCharacterPreview(canvas, { baseUrl: '/' });   // the set at <baseUrl>chargen/v1/
preview.onStatus((s) => spinner.hidden = s.state !== 'loading');
await preview.setAppearance(heritage, gender, creatorCharacterInfo(creator).appearance);
preview.prefetchIntent({ shirtStyle: 3 });   // pointer / focus rests on an option
preview.prefetchIntent(null);                // it left
preview.rotate(Math.PI / 8);                 // radians, positive = clockwise from above (a drag to the right is negative)
preview.zoom(1);                             // notches: + towards the face, - towards the full body
const colors = await preview.swatchColors(heritage, gender, [{ kind: 'hair', index: 2 }, { kind: 'clothing', garment: 'shirts', style: 1, template: 7 }]);  // '#rrggbb' | null each (swatches.ts)
preview.dispose();

const select = createLookPreview(canvas2, { fetcher: preview.debug.fetcher });  // share caches if both are up
await select.setLook(summary.look, { heritage: summary.heritage, gender: summary.gender });  // look may be null
```

- `appearanceInfo` is the creator's shape: `AppearanceInfo` from `@ac/shared`, as
  `dreamweave/onboarding/encode.ts` `creatorCharacterInfo(c).appearance` builds it.
- Options: `baseUrl` (runtime config, default same-origin `/`), `fetcher` (share one between previews),
  `fetch` (injected), `input` (drag and wheel on the canvas, default on), `zoomedIn` (start on the face).
  Seams for tests: `createRenderer`, `frames` (animation-frame scheduler), `ResizeObserver`, `devicePixelRatio`,
  `createAnimator`, `createController`.
- **The canvas must have a CSS size** (a width and height from a stylesheet, or a sized parent such as a flex
  or grid cell). The kit sets the drawing buffer to that CSS box x `devicePixelRatio`, capped at
  `MAX_BUFFER_SIDE` (4096) per side. A canvas with no CSS size takes its size from its own attributes, so
  each resize would feed the next. The kit treats only the first observer report after its own resize, at
  exactly that buffer size, as such an echo: it ignores it and warns once. Any other report is a real layout
  change and is honoured.
- **Without WebGL** (no context, a blocklisted GPU), the kit is inert. It never throws: every `onStatus`
  subscriber gets `{ state: 'unavailable', reason: 'WebGL is not available (...)' }` at once, nothing is
  fetched, and `setAppearance` / `setLook` resolve immediately. Show a fallback image in that case.
- `setAppearance` / `setLook` resolve once the request settles (shown, replaced by a newer one, or failed).
  They never reject: failures arrive as a status.

### Status events

| state | when |
|---|---|
| `loading` | a request has been in flight for 150 ms (a warm click never emits it) |
| `ready` | its figure is on screen |
| `partial` | a look's pieces were not all in the set: those fell back to the base figure (`dropped` counts them) |
| `unavailable` | the request failed (network, hash, missing pack): the previous figure stays (`reason`) |

The last complete figure stays on screen while a new one's pieces are in flight. Only the latest request is
ever shown.

### Look snapshots

`setLook(look, { heritage, gender })` takes a character's `look` exactly as ACE's character summaries carry it
(contract v1, ACE `Docs/WebClient/character-summaries-v1.md`):
`{ setup, motion, palette, sub_palettes: [{ id, offset, length }], texture_changes: [{ part, old, new }],
anim_parts: [{ part, model }] }`. `heritage` and `gender` are the summary's character fields; they pick the set's
pack.

- `sub_palettes[].offset/length` are WIRE bytes (0-255). The kit multiplies them by 8 (`SUBPALETTE_WIRE_SCALE`),
  because webAC's parsed ranges are the bytes x 8 (`models/AppearanceOverrides.ts`).
- `motion` is carried but not read: the figure poses with the chargen view's own animations.
- A `null` look (no snapshot recorded yet) draws that heritage + sex's default figure, as the contract asks.
- A `setup` the set does not carry (a non-starter form) is replaced by the heritage + sex's base setup and
  counted as dropped (`partial`).
- The set only carries starter pieces, so worn non-starter gear is dropped piece by piece: a missing part keeps
  the setup's own part, a missing texture keeps the part's surface, and a missing sub-palette leaves its range on
  the base palette. The status is then `partial`, and nothing is requested for the missing pieces.

### Worn gear from the player's own files (select doll only)

`createLookPreview(canvas, { localPortal: createLocalPortal() })` and `setLook(look, owner, { useLocal: true })`
read the pieces the set lacks from the player's own `client_portal.dat` in OPFS (`dreamweave/dats/v1/`) before
dropping them. The select screen passes `useLocal` only while its game files are `ready`, and redraws the look once
when they become ready. Nothing is fetched: `localPortal.ts` reads byte ranges through `File.slice` (RangedDat: the
B-tree nodes on the path to each id and each file's sector chain), walks each root's build closure (DatClosure), and
keeps what it read in memory (capped at `LOCAL_PORTAL_CAP_BYTES`, oldest look first). The hosted store never holds a
local file; the figure's DAT reads hosted first, then local.

Every local failure is a smaller answer, never a failed look: no state.json, a portal.dat that is not complete or
not the recorded size, the files' Web Lock held by another tab (it is taken shared and if-available, only for one
read), a read failing partway, or no answer within `LOCAL_PORTAL_TIMEOUT_MS` (and `LOCAL_LOOK_WAIT_MS` on the figure
side) all leave those pieces to the hosted fallback above. The creator's doll never reads local files.

### Memory

Every figure swap releases the materials and textures the shown figure does not draw
(`PreviewFigures.releaseExcept`: the kit's own MaterialFactory / TextureManager sweeps). That also takes each
released texture out of the global `textureSamplerPrefs` registry, which otherwise keeps every texture ever
built (about 0.65 MB per build) for the life of the page. `dispose()` clears the rest.

## Network behaviour

- Nothing is requested until the first `setAppearance` / `setLook` / `prefetchIntent`. The caller owns the
  consent gate: the set is game data (CLAUDE.md hard rules, `docs/chargen-set.md`).
- `pointer.json` uses `cache: 'no-cache'`. Packs and objects use default caching (immutable content-hash
  names). In memory, objects are kept by hash, and requests in flight are shared.
- Every payload is inflated (`DecompressionStream`) with the declared size as the inflate cap, then checked
  with SHA-256 (`crypto.subtle`, or the format's pure-TS hash). A body whose `Content-Length` is over what the
  allowance (`maxStoredFor(declared size)`: the pointer's stored size for a pack, the index's size for an
  object) is refused before it is read. A mismatch, a cap
  hit or an oversized body is rejected and never retried.
- Network errors and 408/425/429/5xx are retried with backoff (4 attempts, 250 ms doubling). A 404 on a
  pack re-reads `pointer.json` (the set may have been replaced; every concurrent 404 shares one re-read)
  and follows the new pointer once. A 404 on an object retries the same content-hash URL once (objects
  never change name). Other statuses fail at once.
- Cache lifetime: the pointer, packs, objects and resident files stay in memory for the fetcher's lifetime
  (the whole set is about 25 MB stored). `fetcher.clear()` drops them all; a request in flight at that
  moment settles with an error and brings nothing back; the next call starts from `pointer.json` again, and
  the HTTP cache still holds the immutable objects. A fetcher shared between
  previews outlives each one's `dispose()`; clear it when the front door is done with the set.
- A first figure costs the pointer, the heritage + sex pack and its big files, in one parallel batch. An
  option click costs only the big files that option's build adds.
- Intent prefetch fires after the pointer or keyboard has rested 150 ms on one option, and fetches only
  that option's pieces. It is off when `navigator.connection.saveData` is set or `effectiveType` is
  `slow-2g`, `2g` or `3g`. A heritage / sex intent fetches that pack and its default figure.

## Rendering

The figure is built over the kit's own `DatDatabase(DatResidentSource)` by `CharacterModelBuilder` (looks go
through `buildAppearanceOverrides` and `SetupModelRenderer.createSetupMeshWithOverrides`). It is drawn as
gmCG3DView does:
- CreatureMode ambient 0.3 and one distant light (`CreatureViewRender.buildCreatureModeScene`);
- the mirrored CreatureMode camera (`CreatureViewCamera.placeCreatureModeCamera`), lerped between the
  full-body and face positions of `ChargenAppearanceView`;
- `ChargenViewAnimator`: the idle loop while zoomed out, the rest pose past half zoom (retail: zoomed in =
  StopAnimation).
- the world's ObjScale: ACE stores `sex.Scale / 100` as the player's DefaultScale (Empyrean male 1.2, Lugian,
  Gear Knight, ...) and the world draws the model at it, so the kit scales the figure by it too
  (`ShownFigure.objScale`, figure.ts `sexObjScale`) and scales the camera and its near plane by the same factor: the
  body frames exactly as the retail camera table has it. What does not scale with the figure is the DefaultScript's
  emitter offsets and sprite sizes, which are authored for the scaled body (the Empyrean eye glow sat on the
  forehead of an unscaled head).

The kit also handles the rest of its own lifecycle:
- It requests an animation frame only while something moves (the idle loop, a zoom easing in, live
  particles from the figure's DefaultScript) or after a change (a new figure, a turn, a resize); in the rest
  pose with nothing changing and no live particles, the loop idles. Live particles alone redraw at about
  30 fps (`EFFECTS_FRAME_MS`); a figure with an endless emitter (the Umbraen smoke) keeps that up while shown.
- An emitter whose sprite surface expects a texture (Base1Image / Base1ClipMap) the set lacks is left out
  (effects.ts), not drawn as solid squares. A particle surface with a null map is a solid-colour surface
  (`ParticleSurface.map` in `effects/ParticleGfx.ts`), not a missing texture, and still plays.
- If the view's animation cannot start when a figure appears (its file not resident yet), it is tried again
  every 500 ms, up to 20 times (`ANIMATION_RETRY_MS`, `ANIMATION_RETRIES`), and on every frame in between.
- A `ResizeObserver` keeps the drawing buffer at CSS size x `devicePixelRatio`.
- On WebGL context loss, drawing pauses. On restore it resumes, and three re-uploads.
- `dispose()` frees what the kit created: listeners, the loop, the resize observer, the figure, materials,
  textures and the renderer. It is idempotent, and nothing is fetched, built or emitted after it. It does
  not force context loss on your canvas.

## Dev page

```
DW_CHARGEN_SET_DIR=/path/to/generated/out npx vite --config tools/frontdoor-preview-dev.vite.config.ts
open http://localhost:3000/src/dreamweave/frontdoor/preview/dev/index.html?pair=1:1
```

The dev config maps `/chargen/v1/*` to `$DW_CHARGEN_SET_DIR/chargen/v1/*`, for `vite` serve only. The set is
never committed or bundled. Query parameters:
- `?pair=<heritage>:<gender>` picks the heritage and sex;
- any `AppearanceInfo` field sets that field (`&shirtColor=2&shirtHue=0.5`);
- `&zoom=<notches>` sets the zoom.

`window.__dwPreview` exposes the kit and its status history to probes.

## Tests

- `tests/verify-frontdoor-preview-kit.ts` runs without dats or WebGL, through the seams: listeners, the
  frame loop, context loss / restore, dispose, the resize echo guard and cap, and the no-WebGL status.
- `tests/verify-frontdoor-preview-fetcher.ts` runs without dats. It covers the fetcher against a synthetic
  set (request counts, de-duplication, hash rejection, retry/backoff, 404), the intent policy, the
  controller (hold, spinner delay, latest wins, failure) and the look filter.
- `tests/verify-frontdoor-preview-objscale.ts`: the ObjScale wiring without dats (controller, framing), and with
  dats the Empyrean eye emitters on the head mesh against the same figure set up the world's way.
- `tests/verify-frontdoor-preview-alt-setup.ts`: a creator appearance is built on the Setup the world gives the
  character (an Undead hair style's AlternateSetup, ACE PlayerFactory) and plays that setup's DefaultScript; with
  dats it compares setup, parts and script against the world path.
- `tests/verify-frontdoor-gear-look.ts`: the Gear Knight swatch arithmetic without dats, and with dats its look data
  and every swatch against the renderer's own decode of the body atlas.
- `tests/verify-frontdoor-preview-coverage.ts` is LOCAL ONLY (it needs `ACJS_DAT_DIR`). It walks every
  heritage + sex and every option value through this kit's fetch-then-build path. The DAT it reads holds only
  what the fetcher requested. It also runs `setLook` (`ready`, `partial`, the contract's golden look, a null look), a sampler-registry
  growth check over 24 rebuilds, and a wire-level mutation (one
  dep dropped from a re-packed index must fail). With `ACJS_CHARGEN_SET_DIR` it also compares the on-disk
  pointer with a fresh build.
