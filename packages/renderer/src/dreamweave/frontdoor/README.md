# DreamWeave front door

A responsive DOM page (no UI framework) that replaces the first-run screen in the DreamWeave edition. Step 1 of the
front door: the shell, the UI kit and the **Start** screen (account and game files on one screen). Later steps add
character creation, character select, a preview and the hand-off to the engine.

The look and every player-facing string come from the owner-approved design (`dw-frontdoor-design`: `Main.dc.html`,
`CharacterSelect.dc.html`, `Creator1.dc.html`). All text lives in `copy.ts`; a string the design lacks is marked
`TODO(owner copy)` there.

## Files

| File | What |
|---|---|
| `kit.ts` | Tokens (CSS custom properties on `#dreamweave-front-door`), the injected stylesheet, `header`, `card`, `button`, `textField`, `checkbox`, `tip` ((i) tooltip), `message`, `progressBar`, icons |
| `fonts/` | Self-hosted Cinzel + Inter woff2 and their OFL texts (see `NOTICE.md`) |
| `state.ts` | `FrontDoorState` and the store |
| `accountFlow.ts` | Continue: one headless login ending after the CharacterList, the design's result states, Remember me |
| `filesFlow.ts` | The game-files controller (firstRun.ts's logic without its UI): consent gate, mega download, own files, cancel |
| `start.ts`, `character.ts` | The views. `character.ts` is a TEMPORARY placeholder that lists the returned names (and offers "Create a new character") |
| `creator/` | The one-screen character creator (see "The creator" below) |
| `skillCopy.ts` | One-sentence skill descriptions by skill id for the creator's popover (`TODO(owner copy)` stand-ins) |
| `frontDoor.ts` | The shell and the router/state API |
| `index.ts` | `mountFrontDoor` with the real services |
| `dev/` | `dev/index.html` under `vite`: the screen with fake services (`?files=choose|downloading|ready&account=created|wrong|unreachable|returning&tip=account|remember|files`) |

## API (what later steps plug into)

```ts
const door = mountFrontDoor({ bridgeUrl });   // bootEntry.ts does this; one instance per page

door.show('start' | 'character');             // change the view
door.state();                                 // Readonly<FrontDoorState>
door.subscribe((s) => { ... });               // every state change; returns an unsubscribe
door.setView('character', (ctx) => ({ el, update(state) { ... }, dispose() { ... } }));
door.signOut();                               // drops the in-memory credential, back to Start
door.whenFilesReady();                        // resolves when the game files are ready
```

`FrontDoorState`:

- `view`: `'start' | 'character' | 'creator'`.
- `session`: `null` until Continue succeeds, then `{ username, password, accountName, characters: { guid, name }[], slotCount, created, notice }`.
  `password` is the credential held in memory for this tab (also when Remember me is off). `accountName` is the name
  the CharacterList carries (a later CharacterCreate must send exactly that).
- `files`: `{ kind: 'choose', consent, error }`, `{ kind: 'downloading', source, pct, bytesDone, bytesTotal, etaSeconds, rows }` or `{ kind: 'ready', persistWarning }`.
- `account`: the Start form (`name`, `password`, `remember`, `busy`, `result`).

A view factory gets `{ doc, state(), show(view), signOut() }` and returns `{ el, update(state), dispose? }`. `update`
runs on every state change, so patch the DOM in place rather than rebuilding it (focus and typing survive).

## Behaviour worth knowing

- **Consent.** Nothing is sent to the game-files client (so no game-file or dat request) until the consent box is
  ticked and Start download is pressed. Mounting alone makes no request. Own files need no consent.
- **Account.** Continue runs `listCharactersHeadless` (onboarding/headlessSession.ts): login, CharacterList, clean
  disconnect. ACE creates an unknown account at its first login, so new and returning players use the same call.
  "Created" is inferred (nothing listed and no stored record of that name), not read from the wire.
- **Remember me.** On (default): after a successful login the credential is written to the existing
  `dreamweave.account.v1` record (`saveSignedInAccount`, accountStore.ts; record format unchanged). Off: memory only.
  Any name ACE accepts is stored (1-50 characters; Continue refuses only a longer one). A typed account is saved `claimed: true`; a record for a different name that has characters or is unclaimed is never replaced (the player is told it was kept). Sign out deletes the record only when it is this account's, claimed, and has no characters.
- **Off by default.** The door shows only when the runtime config says `"frontDoor": true` (config.json, from the env
  file's `"frontDoor": true` or `ACJS_FRONT_DOOR=1` in `deploy/web/entrypoint.sh`; `?frontDoor=1` in dev builds).
  Absent = today's first-run screen, unchanged. A throw while mounting falls back to the first-run screen.
- **The old auto-login is OFF while the door is up.** `createFrontDoor` calls `setFrontDoorActive(true)`
  (`return/wiring.ts`): `returnTakeAutoLogin()` then returns null and `returnRefreshBanner()` does nothing, so the
  stored login cannot fire underneath and collide with Continue. **The hand-off step (step 2) must clear it**
  (`setFrontDoorActive(false)`, or dispose the door) when the engine takes over.
- **Mounting.** `files/bootEntry.ts` mounts the door when the boot gate needs the files, and also (already ready)
  right after the gate. It stays on screen; the gate resolves only when the files are ready. Z order is
  `ZLayer.BOOT_NOTICE` because the boot loading overlay (`DEBUG_OVERLAY`) is opaque and up during the gate.
- **Tooltip.** `tip()` opens on hover, keyboard focus and tap (a tap pins it); Escape or a tap elsewhere closes it.

## The creator

`creator/creatorView.ts` is the owner-approved one-screen creator (`dw-frontdoor-design/Creator1.dc.html`) in vanilla
DOM. Three columns: your look (heritage, body, Face / Hair / Clothes tabs with per-item colour rows), Create + name +
the live paper doll, and how you play (starting styles, attributes, skills with search and a popover).

| File | What |
|---|---|
| `creator/creatorView.ts` | The view: draws a `Creator` (onboarding/creatorState.ts) and routes clicks into it |
| `creator/model.ts` | View-model: skill groups and rows, look rows, the step / swatch targets. No rule lives here |
| `creator/fit.ts` | `fitMode(width, height)`: `fit` from 1100 x 640 up, else `stack`. The view sets `data-fit` on the door root |
| `creator/startArea.ts` | Holtburg by NAME from the catalog; the heritage's first primary area (and a warning) when it is excluded or missing |
| `creator/create.ts` | Create: one `createCharacterHeadless` session with the signed-in account's credentials |
| `creator/css.ts` | The creator's styles, installed once on top of the kit |
| `dev/creator.html` | Dev page with fake services and the test catalog: `?preview=0`, `?account=returning`, `?fail=name|banner`, `?probe=1`, `?act=tab:clothes,preset:<name>,up:<skill>,help:<skill>,search:<q>,name:<n>` |

- **Rules come from creatorState.** Credits, costs, what a preset's `editable` block allows, appearance bounds: all
  through `creatorState.ts` over the catalog. The additions there are `switchPreset`, `isEdited` and the skill arrows
  (`adjacentSkillLevel`, `canStepSkill`, `stepSkill`). The CharacterCreate bytes are `creatorCharacterCreate` (webAC's
  one encoder); `tests/verify-dreamweave-onboarding.ts` has a golden case for this screen's path.
- **Start area.** No picker: Holtburg, looked up by name. ACE does not check the area against the heritage
  (`PlayerFactory.Create` indexes `StarterAreas[startArea]` directly), so the fallback is the catalog's own rule.
- **Routing.** An account with no characters opens the creator after sign-in; otherwise the placeholder `character`
  view offers "Create a new character". A created character is added to the session and the door returns to the
  `character` view.
- **Preview.** `createCharacterPreview(canvas, { baseUrl })`, fed `creatorCharacterInfo(c).appearance`; intent
  prefetch on pointer / keyboard rest on an appearance control. `baseUrl` comes from the runtime config key
  `chargenSetUrl` (a same-origin path ending `chargen/v1/`; absent = `/chargen/v1/` on the page's origin), through
  `ACJS_CHARGEN_SET_URL` or the env file's `chargenSetUrl`.
- **Swatches** are numbered buttons for now: the catalog carries palette ids, not colours.
