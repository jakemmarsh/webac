# DreamWeave front door

A responsive DOM page (no UI framework) that replaces the first-run screen in the DreamWeave edition. Step 1 of the
front door: the shell, the UI kit and the **Start** screen (account and game files on one screen). Later steps add
character creation, character select (step 4, below), a preview and the hand-off to the engine (step 5, "Hand-off" below).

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
| `skillCopy.ts` | One-sentence skill descriptions by skill id for the creator's popover (all from the owner: the design and the 2026-11-29 skill-copy draft) |
| `frontDoor.ts` | The shell and the router/state API |
| `handoff.ts` | The hand-off to the engine: Play enters the world, logout / Exit Game come back to select (see "Hand-off" below) |
| `index.ts` | `mountFrontDoor` with the real services |
| `dev/` | `dev/select.html` (the select screen; see below) and `dev/index.html` under `vite`: the screen with fake services (`?files=choose|downloading|ready&account=created|wrong|unreachable|returning|busy&tip=account|remember|files`) |

## API (what later steps plug into)

```ts
const door = mountFrontDoor({ bridgeUrl });   // bootEntry.ts does this; one instance per page

door.show('start' | 'character');             // change the view
door.state();                                 // Readonly<FrontDoorState>
door.subscribe((s) => { ... });               // every state change; returns an unsubscribe
door.setView('character', (ctx) => ({ el, update(state) { ... }, dispose() { ... } }));
door.signOut();                               // drops the in-memory credential, back to Start
door.whenFilesReady();                        // resolves when the game files are ready
door.suspend(); door.resume({ notice });      // the hand-off: hidden while in the world, back on select after
door.refresh(); door.idle();                  // re-list the account; wait for the door's own headless sessions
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
  stored login cannot fire underneath and collide with Continue. `suspend()` (the world is up) clears it and `resume()`
  sets it again; main.ts asks the hand-off before the stored login anyway.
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
| `creator/fit.ts` | `fitMode(width, height)`: `fit` from 1100 x 640 up, else `stack` (the select screen). The creator uses `creatorFitMode(width)`: `fit` from 1100 wide at any height, its grid filling the window but never shorter than `FIT_FLOOR` (840, compact 730: the tallest Look tab), so switching Look tabs never changes its height and a short window scrolls the page; compact below 935 high (`creatorFitCompact`). The view sets `data-fit` on the door root |
| `creator/startArea.ts` | Holtburg by NAME from the catalog; the heritage's first primary area (and a warning) when it is excluded or missing |
| `creator/create.ts` | Create: one `createCharacterHeadless` session with the signed-in account's credentials. A `name` failure carries `reason: 'in_use' | 'refused'` |
| `creator/names.ts` | The suggested character name: heritage-flavoured syllable lists over `crypto.getRandomValues`, always passing `nameAcceptable` |
| `creator/heritageAugs.ts` | The augmentation each heritage starts with (static map, cited to ACE `PlayerFactory.SetInnateAugmentations`; the catalog does not carry it) |
| `creator/css.ts` | The creator's styles, installed once on top of the kit |
| `dev/creator.html` | Dev page with fake services and the test catalog: `?preview=0`, `?account=returning`, `?fail=name|banner`, `?probe=1`, `?act=tab:clothes,preset:<name>,up:<skill>,help:<skill>,search:<q>,name:<n>` |

- **Create's sub-line** reads "Ready to play as soon as the game files finish" while the files are still coming and
  "Ready to play right away" once they are ready (`createSubReady`, `TODO(owner copy)`).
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
- **Swatches** are buttons painted with the real colour (the preview kit's `swatchColors`, preview/swatches.ts: the retail
  creator's spot colours from the chargen set's palette data). A neutral hatched placeholder shows until the colour is known;
  a colour the set lacks (or a page with no preview) shows the swatch's number instead. Labels stay "Hair color 3" etc.
  The Gear Knight (heritage 6) is the exception: its body is one paletted atlas that the face colours recolour directly,
  mostly from the dark end of each range, so its swatches are the texel-weighted mean of the chosen palette over the
  indices its own body textures use under the chosen hair style, which swaps the atlas (the retail skin and eye spots
  are near-white highlights there). Its swatch refs carry `bodyStyle`, so stepping the style asks for new colours.
- **The Gear Knight's look** (heritage 6, by id; owner ruling 2026-11-30) is one **Colors** list in place of Face and Hair:
  Primary color (the hair colour, with the hair-style stepper, which swaps the body atlas's trim pattern), Secondary color
  (the skin shade) and Tertiary color (the eye colour, no stepper). Its eye strip, nose and mouth choices are identity
  ObjDescs on an invisible head part, so they are not offered. CharacterCreate carries the same fields as before.
- **Starting styles never lock.** The creator is started `unlocked` (creatorState `Creator.unlocked`): a preset's `editable`
  attributes / skills have no effect (the credits and rules still bound every change; Olthoi stay off). The style row ends
  with a **Custom** chip: selected automatically the moment attributes or skills differ from the chosen style
  (`isCustom`), pressing it changes no value, pressing a style again re-applies that style. The preset stays the LAST CHOSEN
  style, so its `template_option` is what CharacterCreate carries for a custom build. The appearance lock still applies.
- **Name.** The field starts with a generated name (`names.ts`) and the player can Create without typing. While the player
  has not typed in the field, a heritage change, "Surprise me" or the "Another name" button suggests a new one, and a
  NameInUse answer is replaced silently and retried once (any other refusal, or a typed name, keeps the inline error).
- **Heritage and style popovers (round 4).** A heritage chip shows the augmentation that heritage starts with, a style chip
  its blurb. The popover FOLLOWS HOVER: it goes when the pointer leaves the chip, selected or not (selecting no longer
  keeps it open: the CSS shows it on `:focus-visible`, keyboard focus only, not on a mouse click's focus), and while any chip
  of a section is hovered no focused one shows, so never two at once. The view's re-focus after a rebuild that follows a mouse press
  is marked `data-mouse` (the CSS skips it, since some browsers would call a script re-focus `:focus-visible`); the mark goes on
  blur or the next key press, so the keyboard path still shows the popover. The heritage (i) and credits (i) tooltips: the
  heritage one opens below its icon.
- **Heritage names.** The catalog's heritage name is the dat text (id 6 is "Gear"). The creator shows `heritageDisplayName(id,
  catalogName)` (select/summaries.ts, the same table the select screen uses): id 6 is "Gear Knight", every other id keeps
  the catalog name. By id, never by name; nothing on the wire changes.
- **Starting-style grid.** 4 chips per row, every chip (Custom too) one fixed height (46 px, 38 px compact). The expected set
  is 7 presets + Custom = two full rows. `dev/creator.html?presets=7` adds the three dev extras and a seventh, "Dual Wield"
  (`dual-wield`, order 70), to the fixture in the page (the shared catalog fixture is unchanged); `?presets=6` is the old six.

## Round 4: sign-in feedback, the Game files modal, header links

- **Busy buttons.** `setButtonBusy(button, busy)` (kit.ts) puts a CSS-only spinner before the label and sets `aria-busy`
  while Continue (`account.busy`) or Create (`creating`) runs. Under `prefers-reduced-motion` the ring does not turn (a static
  ring). `dev/index.html?account=busy` holds Continue busy for a look.
- **Game files is a modal** (filesScreen.ts): a `role="dialog"` `aria-modal` box over the current view with a dimmed
  backdrop, an X and a Back button, Escape and a backdrop press close it. Focus moves into the dialog, Tab wraps inside
  (`wrapTabFocus`) and, when the panel rebuilds (Start download, ready) and focus falls to the body, is pulled back into the dialog.
  While it is open one document-level keydown listener (Escape, Tab wrap) covers keys that reach the document; it is removed on
  close, suspend and dispose. Focus returns to the control that opened it (the header entry, or the select screen's link). The page
  behind (header and view) stays visible under the dim and is `inert` while it is open. The consent gate, progress, folder
  picker and cancel are the unchanged `filesPanel`.
- **Discord is an icon** (inline SVG, `currentColor`, `aria-label` and `title` "Discord"); Website and Source stay text.
- **Cursor.** The engine's window-wide cursor (ui/GlobalCursor.ts) is `html * { cursor: ... !important }`, which beat every
  plain `cursor:pointer` here, so no control showed a hand. kit.ts adds id-scoped `!important` rules: a hand over links,
  buttons, labels and checkboxes, "help" over the (i) buttons, not-allowed over disabled buttons. Header links also gain a
  hover / focus-visible colour and underline.

## Character select

`select/selectView.ts` is the `character` view (`dw-frontdoor-design/CharacterSelect.dc.html`): the account's characters
as cards on the left (highest level first), the selected character in a live paper doll on the right with its offline
bonus, last played and Play.

| File | What |
|---|---|
| `select/model.ts` | `buildCards`: the CharacterList slots joined to the summaries by guid, ordered and formatted (select/summaries.ts's `sortSummaries`, `formatDetailLine`, `formatLastPlayed`, `formatOfflineBonus`); `pickSelection`, `slotsFull` |
| `select/remember.ts` | The last character played per account, in localStorage under `dreamweave.frontdoor.lastcharacter.v1:<account>` (the account record has no field for it), every access guarded |
| `select/selectView.ts` | The view; `createPreview` is the preview kit's `createLookPreview` |
| `select/css.ts` | Styles, keyed off `data-fit` from `fitMode` (no page scroll from 1100 x 640 up; only the card list scrolls). The creator has its own rule, `creatorFitMode` |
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
- **Play and the hand-off seam.** The select view does not enter the world itself; `handoff.ts` does (see "Hand-off"). The door's `onPlay(slot, session)` option (passed
  through `mountFrontDoor({ onPlay })` and `dreamweaveBootGate({ onPlay })`) is the seam the hand-off step fills in. It runs
  exactly once per press: at once when the game files are ready, else the screen shows "Waiting for game files... you'll
  enter as soon as they finish" (with Cancel) and it runs the moment they finish. A waiting Play is dropped by picking
  another character, opening the creator, or signing out. After it ran the screen is locked ("Entering Dereth...") and
  `state.play` is `{ phase: 'handed' }`; the hand-off step clears it by disposing the door (and, as noted above,
  `setFrontDoorActive(false)`).

## Hand-off

`handoff.ts` (`frontDoorHandoff`, one per page) connects the door to the engine. bootEntry.ts attaches the mounted door
and gives it the controller's `onPlay`; main.ts asks the controller at a few points and acts on the pure `hook*`
decisions at the bottom of `handoff.ts`. With no door attached every answer leaves main.ts on its old path, so with the
flag off it runs unchanged.

- **One ACE session at a time, spaced.** ACE keeps a session for 2 s after its connection ends (`Session.Terminate`
  sets `TerminationEndTicks` to now + 2 s and `NetworkManager.Find` still returns it), and a login inside that window is
  answered "Cannot have two accounts logged on". So `ACE_RELEASE_MS` (3 s) separates every pair of sessions on the
  account. Every headless session the door starts (sign-in, re-list, create) goes through one gate in `frontDoor.ts`:
  they run one at a time, each starting only 3 s after the previous one ended, or after the engine's session ended
  (`resume()` stamps that). `door.idle()` waits on the same gate; the hand-off also waits 3 s after the engine left.
  Seen on stage before the gate covered the door's own sessions: the re-list on the way back from the creator started
  while the create's session was still closing.
- **Play.** main.ts `runLauncher` calls `takeLogin()` before the old stored login and the launcher: it resolves with the
  session's username and password and the chosen guid once Play is pressed and the waits above are over. main.ts logs
  in with them as a launcher login. On the CharacterList (asked before the old character select would be built, so it
  never is), `characterList()` answers `enter` with that guid's slot and main.ts calls `gameUI.autoEnterCharacter`. The
  door stays on "Entering Dereth..." (no Sign out) until `worldEntered()` at main.ts's `gameStarted = true`, which hides
  it, disposes its view (the doll's WebGL context with it) and clears `setFrontDoorActive`.
- **Failure.** The character gone (`missing`), a refused login, a pre-world ServerDied or char-select CharacterError, or
  no progress for `ENTER_TIMEOUT_MS` (120 s; every CharacterList, the server's enter-ready, PlayerCreate, an enter retry
  and the world packs arriving restart it): main.ts `leaveForLauncher('refused', text)`. Its door branch tears down a
  world that had started (as raiseServerDied does), cancels a pending auto-enter, clears the engine's copy of the
  password, and `leaving(text)` makes the text the door's error banner (`session.noticeKind: 'error'`). A timeout while
  the door is still waiting on its own sessions brings the door back by itself.
- **Return.** Logout (CharacterLogOff) and Exit Game both end in `leaveForLauncher`, which disconnects and calls
  `runLauncher` again: `takeLogin()` resumes the door on the select screen for the same account (the session never
  left memory), Play unlocked, and lists it again (with summaries) 3 s later; Play before then cancels that re-list.
  While the door holds the screen (`holdsScreen()`), the closing session's late CharacterList and ServerName are dropped
  and a second leave does nothing. A list after the world that is not the engine's resume of a drop for a character
  still listed (the Disconnected screen's Quit Game relaunch, or a resume whose character is gone) goes back to the door.
- **URL login / era reload.** Not the door's: `abandon()` disposes it and the page runs as before.
