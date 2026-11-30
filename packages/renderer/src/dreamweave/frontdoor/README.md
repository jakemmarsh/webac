# DreamWeave front door

A responsive DOM page (no UI framework) that replaces the first-run screen in the DreamWeave edition. Step 1 of the
front door: the shell, the UI kit and the **Start** screen (account and game files on one screen). Later steps add
character creation, character select (step 4, below), a preview and the hand-off to the engine.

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
| `start.ts` | The Start view |
| `select/` | The character select screen (see "Character select" below) |
| `creator/` | The one-screen character creator (see "The creator" below) |
| `skillCopy.ts` | One-sentence skill descriptions by skill id for the creator's popover (`TODO(owner copy)` stand-ins) |
| `frontDoor.ts` | The shell and the router/state API |
| `index.ts` | `mountFrontDoor` with the real services |
| `dev/` | `dev/select.html` (the select screen; see below) and `dev/index.html` under `vite`: the screen with fake services (`?files=choose|downloading|ready&account=created|wrong|unreachable|returning&tip=account|remember|files`) |

## API (what later steps plug into)

```ts
const door = mountFrontDoor({ bridgeUrl });   // bootEntry.ts does this; one instance per page

door.show('start' | 'character');             // change the view
door.state();                                 // Readonly<FrontDoorState>
door.subscribe((s) => { ... });               // every state change; returns an unsubscribe
door.setView('character', (ctx) => ({ el, update(state) { ... }, dispose() { ... } }));
door.signOut();                               // drops the in-memory credential, back to Start
door.whenFilesReady();                        // resolves when the game files are ready
// createFrontDoor({ ..., onPlay(slot, session) { ... } })  // the hand-off seam: Play on the select screen (below)
```

`FrontDoorState`:

- `view`: `'start' | 'character' | 'creator'`.
- `session`: `null` until Continue succeeds, then `{ username, password, accountName, characters: { guid, name, deleted }[], slotCount, summaries, likelyCreated, notice }`. `summaries` is the parsed character-summaries answer or null (see "Character select").
  `password` is the credential held in memory for this tab (also when Remember me is off). `accountName` is the name
  the CharacterList carries (a later CharacterCreate must send exactly that).
- `files`: `{ kind: 'choose', consent, error }`, `{ kind: 'downloading', source, pct, bytesDone, bytesTotal, etaSeconds, rows }` or `{ kind: 'ready', persistWarning }`.
- `account`: the Start form (`name`, `password`, `remember`, `busy`, `result`).
- `play`: `null`, `{ guid, phase: 'waiting' }` (Play pressed, files not ready) or `{ guid, phase: 'handed' }` (`onPlay` ran).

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
- **Routing.** An account with no playable character opens the creator after sign-in; otherwise the select screen
  offers "Create a new character". A created character is added to the session and the door returns to the
  select screen, which lists the account again (with summaries) so the new character shows its level and look.
- **Preview.** `createCharacterPreview(canvas, { baseUrl })`, fed `creatorCharacterInfo(c).appearance`; intent
  prefetch on pointer / keyboard rest on an appearance control. `baseUrl` comes from the runtime config key
  `chargenSetUrl` (a same-origin path ending `chargen/v1/`; absent = `/chargen/v1/` on the page's origin), through
  `ACJS_CHARGEN_SET_URL` or the env file's `chargenSetUrl`.
- **Swatches** are numbered buttons for now: the catalog carries palette ids, not colours.

## Character select

`select/selectView.ts` is the `character` view (`dw-frontdoor-design/CharacterSelect.dc.html`): the account's characters
as cards on the left (highest level first), the selected character in a live paper doll on the right with its offline
bonus, last played and Play.

| File | What |
|---|---|
| `select/model.ts` | `buildCards`: the CharacterList slots joined to the summaries by guid, ordered and formatted (select/summaries.ts's `sortSummaries`, `formatDetailLine`, `formatLastPlayed`, `formatOfflineBonus`); `pickSelection`, `slotsFull` |
| `select/remember.ts` | The last character played per account, in localStorage under `dreamweave.frontdoor.lastcharacter.v1:<account>` (the account record has no field for it), every access guarded |
| `select/selectView.ts` | The view; `createPreview` is the preview kit's `createLookPreview` |
| `select/css.ts` | Styles, with the same `data-fit` rule as the creator (no page scroll from 1100 x 640 up; only the card list scrolls) |
| `dev/select.html` | Dev page over fake services and the golden summaries fixture: `?summaries=0`, `?many=1`, `?full=1`, `?preview=0`, `?files=choose`, `?pick=<name>`, `?play=1`, `?probe=1` |

- **Data.** Continue calls the headless list with `withSummaries: true`; the answer's `summaries` land on the session
  (null = older server, feature off, or timeout). Cards come from the CharacterList slots, so a summary for a guid not on
  the list is ignored. With no summary a card is names-only (ordered by name, after the characters that have one) and the
  stage shows the design's silhouette instead of a doll (the wire carries no heritage or sex without a summary). A character marked
  for deletion is greyed with "Being deleted" and can be neither selected nor played.
- **Selection.** The remembered character is preselected when it is still playable, else the first card. Clicking a
  card, or pressing Play, remembers it. Preselecting does not write.
- **Notice.** `session.notice` (Remember me could not save, or kept another account's record) is one persistent status
  line above the cards, and above the creator; hidden when there is none.
- **Keyboard.** The cards are a `radiogroup` of `radio`s with one roving tab stop; arrows, Home and End move and select,
  skipping pending deletions (`aria-disabled`). Focus lands on the selected card once on arrival and stays on the same
  character across redraws. Waiting for the files is announced through one always-present live region.
- **Doll.** `setLook(summary.look, { heritage, gender })`; a summary with a null look draws that heritage and sex's default
  figure. The loading chip shows at once on a new selection. The
  screen is complete without WebGL (a status chip says the preview is unavailable).
- **Create.** "Create a new character" opens the creator. It is off, with a note, when `slotCount` is reached
  (pending-deletion characters still hold a slot, the way `listCharactersHeadless` counts them) and absent when the door
  has no creator.
- **Play and the hand-off seam.** Play does NOT enter the world. The door's `onPlay(slot, session)` option (passed
  through `mountFrontDoor({ onPlay })` and `dreamweaveBootGate({ onPlay })`) is the seam the hand-off step fills in. It runs
  exactly once per press: at once when the game files are ready, else the screen shows "Waiting for game files... you'll
  enter as soon as they finish" (with Cancel) and it runs the moment they finish. A waiting Play is dropped by picking
  another character, opening the creator, or signing out. After it ran the screen is locked ("Entering Dereth...") and
  `state.play` is `{ phase: 'handed' }`; the hand-off step clears it by disposing the door (and, as noted above,
  `setFrontDoorActive(false)`).
