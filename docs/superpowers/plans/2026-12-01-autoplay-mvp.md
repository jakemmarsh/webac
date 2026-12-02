# Auto-play MVP (Auto Fight + Patrol) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give DreamWeave web players two toggles, Auto Fight and Patrol, that drive the existing routine engine headless, plus framed Abilities and Market pages, without reviving any upstream automation surface.

**Architecture:** A new code-constant switch `autoPlayAllowed()` starts the agent runtime without UB / Mag-Tools / GoArrow / Splitpea / the Automation UI. A DreamWeave-owned `AutoPlayController` builds an in-memory VirindiTank macro profile from `gatherLoadout`, starts `RoutineEngine` with it, and narrows targets through a new engine hook (engage range by fight style + line of sight). Threads are recognised through a new server message (ACE change), because the wire carries no instance id. Patrol is a nav route (outdoor ring or dungeon tour) plus a hold anchor; ground markers follow the route.

**Tech Stack:** TypeScript, three.js, vitest + happy-dom (web client); C# / MSTest (ACE server, market).

**Spec:** `docs/superpowers/specs/2026-12-01-autoplay-mvp-design.md` (owner-approved 2026-12-01). Read it with this plan.

## Global Constraints

- Work in `packages/renderer/src/dreamweave/` wherever possible; upstream files get minimal, hook-point diffs (fork CLAUDE.md "Hard rules").
- `automationAllowed()` stays false for DreamWeave [obs packages/renderer/src/dreamweave/edition.ts:76]. Nothing gated on it may turn on.
- New switch `autoPlayAllowed()` is a code constant, never config.
- Engage rule (owner rulings 2026-12-01): target only monsters within the engage range AND with a clear line. Engage range = **10 m** when fighting melee; otherwise **90% of the max range of the weapon in use** (missile launcher range; for a caster, the range of the war/void spell it is casting).
- Patrol outdoors: **40 m** radius around the turn-on spot. In a dungeon: tour of the current dungeon. Drops never taken (`maxDrop: 0`).
- Buffs off: profile `modules.buffs = false` and setting `EnableBuffing: false`. Looting off.
- Any player movement input stops BOTH toggles. Mouse turning does not.
- No automation inside a Thread: refuse to start, stop on entry, one `[Auto]` chat line.
- Every automated action goes through the existing AgentApi path (no new game messages besides the Thread-zone feed).
- Player-facing text: ASCII hyphens only. All `[Auto]` lines live in one copy table (`dreamweave/autoplay/copy.ts`) so the owner can reword them in one place.
- Tests may not read `packages/**/*.ts` source text (`tests/verify-test-suite-hygiene.ts`); no `Math.random` token anywhere in new gameplay code or comments (`tests/verify-no-random-in-gameplay.ts`).
- Every test run carries a time budget: `timeout -k 30 <budget> <runner>`. Single test file (web): `ACJS_TEST_LOCK=0 timeout -k 30 300 npx vitest run tests/<file>.ts`. Full web suite: `timeout -k 30 1800 npm test`, compared by failing-file SET against a throwaway baseline worktree at the same base (about 51 files fail on clean main). A new worktree needs `npm ci` first.
- Each web PR states its CI-time impact (new test files must be dat-free and run in seconds).
- Deploys are OWNER-ONLY: web stage/prod, market, ACE, and the host Caddy config. No task contains a deploy step.
- Branch per task from `origin/main` (web, market) or `origin/master` (ACE); draft PR; `gh` always with `--repo` (web: `Awful-Waffle-Rofl/dreamweave-web`, `--base main`).

## Review Focus

1. **Toggle flipped off (or a takeover / teleport) while the loadout is still being gathered** (up to 6 s, [obs packages/renderer/src/agent/macro/defaultLoadout.ts:138]): nothing may start afterwards. Test in Task 3B.
2. **Thread state never arrives** (server without the Task 3A change, or the feed not yet answered): toggles refuse with a line; they never start "optimistically". Test in Task 3B.
3. **The engine's own movement** (agent key presses, agent stop-moving) never counts as a takeover, while the player's own key does, and mouse turning does not. Test in Task 3B over the full `MOVEMENT_EVENT_SOURCES` list.
4. **Keyboard focus left on a HUD button after a click**: WASD must still move the character (and so take over). Test in Task 4.
5. **A dungeon whose cell graph is incomplete, or whose tour comes out with fewer than 2 points**: Patrol refuses with a line instead of starting a run that stands still. Test in Task 6.

---

### Task 2: `autoPlayAllowed()` switch, headless runtime start, hidden-surface tests

Tier: **engineer** (splits `startAgentImpl` inside main.ts's 22k-line boot closure; a wrong split silently revives a plugin surface).

**Files:**
- Modify: `packages/renderer/src/dreamweave/edition.ts` (add switch beside `automationAllowed`, :76)
- Modify: `packages/renderer/src/dreamweave/automationEntry.ts`
- Modify: `packages/renderer/src/main.ts` (`startAgentImpl` :18306-19412; chat routing :15901-15906)
- Test: `tests/verify-dreamweave-autoplay-switch.ts` (new)

**Facts:**
- `startAgent = guardStartAgent(startAgentImpl)` [obs main.ts:18307]; the guard returns early when `automationAllowed()` is false [obs automationEntry.ts:12-17]. Callers: `?agent` [obs main.ts:19413], relay [obs :18224, :18277], `automationAccess` [obs :18289].
- `startAgentImpl` builds AgentApi, then UbStore/UbMaps/UbRuntime, MagToolsRuntime + `gameUI.setMagTools`, GoArrowRuntime + `gameUI.setGoArrow`, `gameUI.setSplitpea`, and `enableAutomationUi` (the only caller of `gameUI.setAutomationSource`) [obs main.ts:19094-19403]. `window.__acAgent` only when `exposeApi` [obs :19408-19411].
- `gameUI.automationAvailable` = `automationModel !== null && decalPluginsOn` [obs packages/renderer/src/ui/GameUI.ts:24872]; the `/ub`, `/vt`, `/mt`, `/goarrow`, `/automation` chat branches all test it [obs main.ts:15901-15906].
- `agentApi.routine.tidy.keepIn` reads `magTools?.autopackPlacement() ?? new Map()` [obs main.ts:19232] (safe with `magTools` null).
- `automationReporter` is constructed unconditionally [obs main.ts:1475]; whether its sends are suppressed in the DreamWeave edition is [?]: verify (telemetryAllowed is false for DreamWeave [obs edition.ts:82]) before relying on it.

**Interfaces:**
- Produces (edition.ts): `export function autoPlayAllowed(): boolean` - true exactly when `isDreamWeave()`; false upstream.
- Produces (automationEntry.ts):
  - `export function pluginSurfacesAllowed(): boolean` - returns `automationAllowed()`. main.ts wraps every UB / Mag-Tools / GoArrow / Splitpea / UbMaps / `enableAutomationUi` construction in `startAgentImpl` in `if (pluginSurfacesAllowed())`.
  - `export function guardStartAutoPlay(start: (exposeApi: false) => void): () => void` - calls `start(false)` only when `autoPlayAllowed()`; otherwise a no-op.
  - `export function automationChatHandled(message: string, h: { available: boolean; ub?: (m: string) => boolean; vt?: (m: string) => boolean; mag?: (m: string) => boolean; goArrow?: (m: string) => boolean; automation?: (m: string) => boolean }): boolean` - the extracted body of main.ts:15901-15906: false without asking any handler when `!h.available`.
- main.ts: `startAgentImpl` loses its `guardStartAgent` dependency for the auto-play path only: `const startAutoPlayRuntime = guardStartAutoPlay(() => startAgentImplCore(false))`, where `startAgentImplCore` is today's body and `startAgentImpl` keeps the upstream guard. Runtime start is LAZY: Task 3B calls `startAutoPlayRuntime()` on the first toggle, so players who never use it pay nothing per frame.

- [ ] **Step 1: Write the failing tests** in `tests/verify-dreamweave-autoplay-switch.ts` (pattern: `tests/verify-dreamweave-edition-guards.ts` section 4, and the GameUI block in `tests/verify-dreamweave-edition.ts:335-366`):

```ts
it('autoPlayAllowed: on in DreamWeave, off upstream, unaffected by features.automation', () => {
  setEdition({ edition: 'dreamweave', features: { automation: false } }); expect(autoPlayAllowed()).toBe(true);
  setEdition({ edition: 'webac', features: { automation: true } });       expect(autoPlayAllowed()).toBe(false);
  setEdition({ edition: 'webac', features: { automation: false } });      expect(autoPlayAllowed()).toBe(false);
});
it('guardStartAutoPlay starts the runtime without the API in DreamWeave only', () => {
  const calls: unknown[] = [];
  setEdition(DW); guardStartAutoPlay((x) => calls.push(x))(); expect(calls).toEqual([false]);
  setEdition(WEBAC); guardStartAutoPlay((x) => calls.push(x))(); expect(calls).toEqual([false]);
});
it('pluginSurfacesAllowed is false in DreamWeave even with auto-play on', () => {
  setEdition(DW); expect(autoPlayAllowed()).toBe(true); expect(pluginSurfacesAllowed()).toBe(false);
});
it('automationChatHandled: /vt /ub /mt /goarrow /automation reach no handler when unavailable', () => {
  const asked: string[] = []; const h = (n: string) => (m: string) => (asked.push(n), true);
  for (const line of ['/vt start', '/ub help', '/mt help', '/goarrow on', '/automation pair X'])
    expect(automationChatHandled(line, { available: false, ub: h('ub'), vt: h('vt'), mag: h('mag'), goArrow: h('go'), automation: h('auto') })).toBe(false);
  expect(asked).toEqual([]);
  expect(automationChatHandled('/vt start', { available: true, vt: h('vt') })).toBe(true);
});
it('GameUI under DreamWeave: no automation source means automationAvailable false and no plugin window opens', () => {
  // mountGameUI(); setEdition(DW); never call setAutomationSource
  expect(H.ui.automationAvailable).toBe(false);
  H.ui.toggleAutomationWindow(); expect(H.container.querySelector('[data-vtank-window]')).toBeNull();
});
it('agentApiEnabled("?agent") stays false in DreamWeave with auto-play on (no window.__acAgent path)', () => {
  setEdition(DW); expect(agentApiEnabled('?agent')).toBe(false);
});
```

- [ ] **Step 2: Run, expect FAIL** (`autoPlayAllowed` / `guardStartAutoPlay` / `pluginSurfacesAllowed` / `automationChatHandled` not exported).
  `ACJS_TEST_LOCK=0 timeout -k 30 300 npx vitest run tests/verify-dreamweave-autoplay-switch.ts`
- [ ] **Step 3: Implement** the four exports with the signatures above; refactor main.ts as described (wrap plugin construction; replace the five inline `gameUI.automationAvailable && ...` branches with one `automationChatHandled(message, {...})` call). Keep `guardStartAgent` and every existing guard untouched.
- [ ] **Step 4: Run, expect PASS**, then run the existing guard tests: `ACJS_TEST_LOCK=0 timeout -k 30 300 npx vitest run tests/verify-dreamweave-edition-guards.ts tests/verify-dreamweave-edition.ts`.
- [ ] **Step 5: Audit note in the PR body**: list every object `startAgentImplCore` builds on the auto-play path and why it is invisible (AgentApi, metaHost/expressions, the `addSystemMessage` wrapper, `agentFrameTick` with `ubOn: false`, `relaySurface` unreachable because the relay bridge events are dropped [obs edition.ts:96-103]). Mutation-prove one guard: make `pluginSurfacesAllowed` return true and show the test fails.
- [ ] **Step 6: Commit** `feat(dreamweave): autoPlayAllowed switch and headless agent runtime`.

---

### Task 3A (ACE repo): Thread-zone feed (server tells the web client it is in a Thread)

Tier: **worker** (mirrors the existing quest-status feed one-for-one).

**Finding [obs]:** the client cannot recognise a Thread by itself. A Thread is a private copy addressed by `Location.Instance` [obs ACE origin/master Source/ACE.Server/ThreadDungeons/ThreadDungeonRun.cs:59,81], whose landblock ids are shared with the public world ("the run's copy and the public world share landblock ids", [obs ACE origin/master Source/ACE.Server/ThreadDungeons/ThreadRunGeometry.cs:26-27]); outdoor Threads use ordinary footprint landblocks [obs ThreadRunGeometry.cs:34-50]. Positions go on the wire as cell + frame only, no instance [obs ACE origin/master Source/ACE.Entity/Position.cs:353-404]. No Thread code sends the player a property [obs: `git grep` of ThreadDungeons/ for UpdateProperty finds only item updates]. The web client has no realm or Thread awareness [obs: grep of packages/renderer/src/dreamweave].

**Files (ACE, branch from `origin/master`):**
- Modify: `Source/ACE.Server/Network/GameMessages/GameMessageOpcode.cs` (after :96): `AutoPlayZoneSubscribe = 0x44570005`, `AutoPlayZoneUpdate = 0x44570006` (both free [obs GameMessageOpcode.cs:88-97]).
- Create: `Source/ACE.Server/WebClient/AutoPlayZoneWire.cs` (mirror `Source/ACE.Server/WebClient/QuestStatusWire.cs`)
- Create: `Source/ACE.Server/Network/GameMessages/Messages/GameMessageAutoPlayZoneUpdate.cs`
- Create: `Source/ACE.Server/Network/Handlers/DreamWeaveAutoPlayZoneHandler.cs` (mirror `DreamWeaveQuestStatusHandler.cs`, reuse `WebSummaryRateGate` [obs DreamWeaveCharacterSummariesHandler.cs:21])
- Create: `Source/ACE.Server/WorldObjects/Player_AutoPlayZone.cs`
- Modify: `Source/ACE.Server/WorldObjects/Player_Location.cs:1607` - call `SendAutoPlayZoneIfSubscribed()` right after `NoteThreadDungeonArrival()` (OnTeleportComplete also runs at login [obs Player_Location.cs:1230]).
- Create: `Docs/WebClient/autoplay-zone-v1.md` (contract; pattern `Docs/WebClient/quest-status-v1.md`)
- Test: `Source/ACE.Server.Tests/AutoPlayZone/AutoPlayZoneWireTests.cs`, `.../AutoPlayZoneHandlerTests.cs`

**Interfaces (wire contract, consumed by Task 3B):**
- C2S `0x44570005`: u32 version (1), u32 flags (0). Same acceptance as quest status: payload under 8 bytes or version 0 ignored; one per 2 s per session.
- S2C `0x44570006`: u32 version (1), u32 flags; bit 0 = in a Thread. Sent once on accepted subscribe (current state) and on every OnTeleportComplete while subscribed.
- `internal static bool AutoPlayZoneRules.InThread(uint instance, Func<uint, bool> isRunInstance)` - `instance != 0 && isRunInstance(instance)`; live caller passes `i => ThreadDungeonManager.GetRegisteredRun(i) != null` (any state, so a just-ended copy still counts as a Thread [obs ThreadDungeonManager.cs:406-407]).

- [ ] **Step 1: Failing tests**: opcode values `0x44570005u` / `0x44570006u`; `AutoPlayZoneWire.BuildUpdate(true)` bytes = `06 00 57 44 | 01 00 00 00 | 01 00 00 00`, `(false)` ends `00 00 00 00`; `TryParseSubscribe` rejects a 7-byte body and version 0; handler `HandleSubscribe` calls the subscribe action once and not again within 2 s (`ClientMessage` built with `new ClientMessage(byte[])`, never `GetBuffer()`); `InThread(0, _ => true)` false, `InThread(7, i => i == 7)` true, `InThread(7, _ => false)` false.
- [ ] **Step 2: Run, expect FAIL**: `export PATH="$HOME/.dotnet:$PATH"; cd Source; timeout -k 30 900 dotnet test ACE.Server.Tests -p:Platform=x64 --filter "FullyQualifiedName~AutoPlayZone"`
- [ ] **Step 3: Implement** the files above. No PropertyManager kill switch (see open question O3).
- [ ] **Step 4: Run, expect PASS**; then the quest-status classes alone to prove nothing shared moved: `timeout -k 30 900 dotnet test ACE.Server.Tests -p:Platform=x64 --filter "FullyQualifiedName~QuestStatus"`. Full `ACE.Server.Tests` with `ACE_DAT_PATH=$HOME/ace-dats/`: `timeout -k 30 2400 dotnet test ACE.Server.Tests -p:Platform=x64`.
- [ ] **Step 5: Verify [?]** that every way a player enters or leaves a Thread copy ends in OnTeleportComplete (gem entry, recall, death/lifestone, portal out, logout-in-Thread then login). Write the answer in the PR body; any path that does not is a bug in this task.
- [ ] **Step 6: Commit** `feat(webclient): AutoPlayZone feed tells the web client when it is in a Thread`.

---

### Task 3B: Auto Fight (profile, engage rule, takeover stop, Thread refusal, failure lines)

Tier: **engineer** (engine hook, target filter, profile semantics).

**Facts:**
- `gatherLoadout(game, timeoutMs = 6000)` and `generateLoadout(input)` [obs packages/renderer/src/agent/macro/defaultLoadout.ts:70,138]; main.ts builds the `LoadoutGame` for VTank at :19361-19368 (reuse that object).
- VTank's template: `emptyVtankData()` + `generateLoadout` items/consumables, `macro: true`, `initialState 'Default'`, one empty state [obs packages/renderer/src/ui/automation/VTankWindow.ts:1824-1835].
- `routine.start(profile, driver)` resets `hold` and settings [obs packages/renderer/src/agent/RoutineEngine.ts:491-548]. The macro's target list is filtered by `vt.allowTarget` [obs packages/renderer/src/agent/macro/vtMacro.ts:1052,1134,323], which `vtReady` sets to `holdOk && switchOk` [obs RoutineEngine.ts:1576].
- Defaults: Monster Range `AttackDistance` 5 m (`yd(0.0208333)`) [obs packages/shared/src/routines/vtankOptions.ts:46,133]; `EnableBuffing` true [obs :154]; `EnableNav` false [obs :145]; `ApproachDistance` 0 [obs :135]; recharge 75/50/50 [obs :76-78]; `StopMacroOnDeath` true [obs :57].
- Line of sight: `serverObjectManager.lineOfFire(guid)` sweeps walls, the dungeon's cells, outdoor statics and the terrain heightfield, creatures excluded [obs packages/renderer/src/world/ServerObjectManager.ts:3717-3746, main.ts:9958-9971]. This answers the design's outdoor-terrain [?]: terrain blocks.
- Pets: `isObjectAttackable` returns false for any non-player creature with a pet owner (unless FreePk) [obs packages/renderer/src/input/InteractionSystem.ts:44-50]; the agent's `isAttackable` uses it [obs main.ts:18526-18529], so `classify` already reports pets as `npc`, never `monster` [obs agent/AgentApi.ts:837-845]. Players are `player` [obs :839].
- Movement sources: the routine's keys are `agent_key_down`/`agent_key_up` (host `key` -> `simulateKeyDown(code, 'agent')`) [obs main.ts:18764], its stop is `agent_stop_moving` [obs main.ts:18823]; `press` (Claude's ac_press only, never the engine [obs: no `.press(` call under agent/ besides the surface]) is `synthetic_*`. Source list [obs packages/renderer/src/scene/CameraController.ts:71-74]; the last source is readable as `cameraController.recentMovementEventSources` [obs :298].
- No click-to-move exists in the client [obs: grep `click.to.move` finds only MiniGameChess]; the mouse's movement is `mouse_left` under mouse-look [obs CameraController.ts:1105-1118].

**Files:**
- Modify (upstream, minimal): `packages/renderer/src/agent/RoutineEngine.ts` - two public members.
- Create: `packages/renderer/src/dreamweave/autoplay/engage.ts`, `profile.ts`, `takeover.ts`, `threadZone.ts`, `controller.ts`, `copy.ts`
- Modify: `packages/renderer/src/main.ts` (wire controller; subscribe the zone feed next to `questStatusFeed.subscribeOnce()` [obs main.ts:9562]; feed events next to :20149; takeover in `cameraController.onMovementEvent` [obs :4202]; a temporary `/autofight` chat toggle is NOT added - Task 4's HUD is the only entry, so until Task 4 lands the controller is reachable only from tests)
- Test: `tests/verify-dreamweave-autoplay-fight.ts` (FakeHost from `tests/_harness/agentFake.ts`, which already stubs `lineOfFire` [obs agentFake.ts:173]), `tests/verify-dreamweave-autoplay-zone.ts`

**Interfaces:**
- RoutineEngine (upstream): `targetFilter: ((o: { guid: number; dist: number; bearing: number }) => boolean) | null = null;` ANDed into `vt.allowTarget` in `vtReady`; NOT reset by `start()`. `setHold(hold: { x: number; y: number; meters: number } | null): void` (used by Task 5; add now, one line).
- `engage.ts`: `export const MELEE_ENGAGE_M = 10;` `export const RANGED_ENGAGE_FRACTION = 0.9;` `export function engageRange(style: 'melee' | 'missile' | 'magic', weaponMaxRangeM: number | null): number` - melee -> 10; missile/magic -> `0.9 * weaponMaxRangeM`, falling back to 10 when the max range is unknown (null). Where the client reads a launcher's max range and a war/void spell's range is [?]: verify (appraisal range, spell table) before building. `export function createEngageFilter(deps: { lineOfFire(guid: number): { blockedAt: number | null } | null; petOwner(guid: number): number; now(): number; rangeM(): number }): (o: { guid: number; dist: number }) => boolean` - true only when `dist <= deps.rangeM()` (rangeM reflects the style and weapon currently in use), `petOwner === 0`, and `lineOfFire` is non-null with `blockedAt === null`; unknown (null) is NOT engageable; answers cached 250 ms per guid. main.ts passes `serverObjectManager.lineOfFire` (straight bolt line, not the missile arc).
- `profile.ts`: `export const AUTO_PROFILE_NAME = 'DreamWeave Auto';` `export function buildAutoProfile(loadout: Loadout, patrol?: Route): RoutineProfile` - `macro: true`, `modules { buffs:false, vitals:true, combat:true, looting:false, navigation: !!patrol, inventory:false, service:false }`, `settings { EnableBuffing:false, EnableLooting:false, AttackDistance: the largest engage range the loadout can produce (the filter narrows per target), EnableNav: !!patrol }`, `routes: patrol ? [patrol] : []`, `navRoute: patrol?.name`, `vtank: { ...emptyVtankData(), items, consumables }`.
- `takeover.ts`: `export function isPlayerTakeover(source: MovementEventSource): boolean` - true for `key_down`, `autorun`, `stop_moving`, `mouse_left`, `mouse_button_down`, `mouse_stop_moving`, `ui_stop_moving`; false for every other listed source.
- `threadZone.ts`: `AUTO_PLAY_ZONE_SUBSCRIBE = 0x44570005`, `AUTO_PLAY_ZONE_UPDATE = 0x44570006`; `buildZoneSubscribeMessage(): Uint8Array`; `parseZoneUpdate(payload: Uint8Array): { inThread: boolean } | null`; `class ThreadZoneFeed` shaped like `QuestStatusFeed` [obs packages/renderer/src/dreamweave/quests/questStatusFeed.ts:36-60]: `state: 'unknown' | 'outside' | 'inside'` (unknown at session start and after `disconnected`), `onChange: ((s) => void) | null`, `subscribeOnce()`, `onConnectionEvent(e)`.
- `controller.ts`:

```ts
export type AutoStopReason = 'player' | 'takeover' | 'thread' | 'teleport' | 'died' | 'logout' | 'fault' | 'no-weapon';
export interface AutoPlayDeps {
  startRuntime(): void;                                  // Task 2's startAutoPlayRuntime
  routine(): RoutineEngine | null;                       // null until the runtime exists
  loadout(): Promise<LoadoutInput>;
  threadState(): 'unknown' | 'outside' | 'inside';
  engage: (o: { guid: number; dist: number }) => boolean;
  say(line: string): void;                               // System chat, already prefixed by copy.ts
}
export class AutoPlayController {
  constructor(deps: AutoPlayDeps);
  readonly state: { fight: boolean; patrol: boolean };
  onChange: ((s: { fight: boolean; patrol: boolean }) => void) | null;
  setFight(on: boolean): Promise<void>;
  stop(reason: AutoStopReason): void;                    // both off, routine stopped, one line for non-'player' reasons
  onThreadState(s: 'unknown' | 'outside' | 'inside'): void;   // 'inside' while on -> stop('thread')
  onMovementSource(source: MovementEventSource): void;   // isPlayerTakeover -> stop('takeover')
  tick(frame: { teleporting: boolean }): void;           // rising edge -> stop('teleport')
}
```

  The controller chains (never replaces) `routine.onLifecycle`: a `stop` event it did not cause maps `died`/`logout`/`fault`/`rule` to `stop(reason)`. It sets `routine.onReport` to post each distinct Warnings/Errors line once per run as `[Auto] <text>` (the out-of-kits / mana / ammo notices).
- `copy.ts`: one exported `AUTO_COPY` object; initial wording (owner may reword): `thread: '[Auto] Auto Fight and Patrol are off inside Threads.'`, `zoneUnknown: '[Auto] Auto-play is waiting for the server to say where you are. Try again in a moment.'`, `takeover: '[Auto] You took control: Auto Fight is off.'`, `teleport: '[Auto] Auto Fight is off after the portal.'`, `died: '[Auto] Auto Fight is off: you died.'`, `noWeapon: '[Auto] Nothing to fight with: carry a weapon or caster you are trained in.'`, `fault: '[Auto] Auto Fight stopped after an error.'`.

- [ ] **Step 1: Failing tests** (`verify-dreamweave-autoplay-fight.ts`, real AgentApi/RoutineEngine on FakeHost):
  - `buildAutoProfile`: buffs module off, `EnableBuffing === false`, `AttackDistance === 10` for a melee-only loadout and equal to the largest `engageRange` for a loadout with a launcher or caster, `EnableNav === false`, no routes; with a route: navigation on, `navRoute === route.name`.
  - engageRange: melee -> 10; missile with max range 60 -> 54; magic with spell range 50 -> 45; missile with unknown range -> 10.
  - engage (melee): monster at 9.5 m with open line attacked; at 10.5 m not; (bow, max range 60): at 50 m with open line attacked, at 56 m not; at 6 m with `blockedAt: 3` not, and the character's position does not change over 5 s of `run(...)` (never walks toward it); `lineOfFire` returning null not attacked; a creature with `petOwner` 0x5000 not attacked; a `player` never attacked; a target whose line closes mid-fight is dropped within 1 s.
  - takeover: for every entry of `MOVEMENT_EVENT_SOURCES`, `isPlayerTakeover` equals membership in the 7-source list above (table-driven, so a new upstream source fails the test until classified); a 5 s Auto Fight run on FakeHost emits only `agent_*` sources (record via the host's key hook).
  - controller: `setFight(true)` then `setFight(false)` before the loadout promise resolves -> `routine.start` never called (Review Focus 1); same with `onMovementSource('key_down')` and `tick({teleporting:true})` during the gather; `threadState 'unknown'` -> refused with `AUTO_COPY.zoneUnknown`, not started (Review Focus 2); `'inside'` -> refused with `AUTO_COPY.thread`; running then `onThreadState('inside')` -> stopped, exactly one `thread` line; empty loadout items -> refused with `noWeapon`; lifecycle `stop` reason `died` -> state off + `died` line; two identical Warnings reports -> one `[Auto]` line.
  - `verify-dreamweave-autoplay-zone.ts`: subscribe bytes `05 00 57 44 01 00 00 00 00 00 00 00`; update `flags 1` -> `inside`, `0` -> `outside`; short payload -> null, state unchanged; `disconnected` -> `unknown`.
- [ ] **Step 2: Run, expect FAIL**: `ACJS_TEST_LOCK=0 timeout -k 30 300 npx vitest run tests/verify-dreamweave-autoplay-fight.ts tests/verify-dreamweave-autoplay-zone.ts`
- [ ] **Step 3: Implement** with the signatures above. In main.ts: construct `ThreadZoneFeed` and `AutoPlayController` under `autoPlayAllowed()`; `onMovementEvent` reads the newest `recentMovementEventSources` entry and calls `controller.onMovementSource`; call `controller.tick({ teleporting: teleportBusy.value || gameUI.worldHiddenByPortalSpace })` once a frame.
- [ ] **Step 4: Run, expect PASS**; also `tests/verify-agent-routine-engine.ts` and `tests/verify-agent-caster-attack.ts` (engine regression) with the same budget.
- [ ] **Step 5: Mutation-prove** the engage filter (drop the line-of-sight clause; the blocked-monster test must fail) and the takeover table (move `key_down` out of the set).
- [ ] **Step 6: Commit** `feat(dreamweave): Auto Fight controller with style-based line-of-sight engage rule`.

---

### Task 4: Upper-left Automations icon, hover toggles, circling light

Tier: **worker**.

**Files:**
- Create: `packages/renderer/src/dreamweave/autoplay/AutoPlayHud.ts`
- Modify: `packages/renderer/src/main.ts` (mount under `autoPlayAllowed()` once in the world; hide in portal space)
- Test: `tests/verify-dreamweave-autoplay-hud.ts` (happy-dom via `tests/_harness/dom.ts` `loadDomWindow`, pattern `tests/verify-dreamweave-tips-view.ts`)

**Interfaces:**
- Consumes: `AutoPlayController` (`state`, `onChange`, `setFight`), Task 5 adds `setPatrol`.
- Produces: `export const AUTO_HUD_ROOT_ID = 'dw-autoplay-hud';` `export function createAutoPlayHud(doc: Document, host: HTMLElement, deps: { setFight(on: boolean): void; setPatrol?(on: boolean): void; extraIcons?: HTMLElement[] }): { render(s: { fight: boolean; patrol: boolean }): void; dispose(): void }`. Patrol button renders only when `setPatrol` is given (Task 5). `extraIcons` is the slot Task 7 fills with Abilities and Market. Z order from `ui/ZIndexRegistry.ts` `ZLayer` [?: pick the layer the tips card uses].

- [ ] **Step 1: Failing tests**: root exists in the upper-left (computed `left`/`top` small, `right`/`bottom` unset); the toggle tray is hidden until `mouseenter` on the Automations icon and also opens on `click` (touch / keyboard); clicking Fight calls `setFight(true)`, and with `render({fight:true,...})` the button has `aria-pressed="true"` and the root has class `dw-autoplay-active` (the circling light); `render` with both off removes it; with `prefers-reduced-motion` the light is static (no animation name); after a click the button is blurred, so `document.activeElement` is not inside the HUD (Review Focus 4); `dispose()` removes the root.
- [ ] **Step 2: Run, expect FAIL**: `ACJS_TEST_LOCK=0 timeout -k 30 300 npx vitest run tests/verify-dreamweave-autoplay-hud.ts`
- [ ] **Step 3: Implement**; icon art, light animation and exact offsets are the builder's (design "Left to the builder"); CSS lives in the module, no new asset files from dats.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** `feat(dreamweave): auto-play HUD icon with Fight toggle and active light`.

---

### Task 5A: Patrol outdoors (ring route, hold anchor)

Tier: **engineer**.

**Facts:** route points are map-coordinate strings with optional heights in map units (metres / 240) [obs packages/shared/src/routines/RoutineDoc.ts:286-303]; `mapCoordsText` / `parseMapCoords` convert agent global metres [obs packages/renderer/src/agent/RoutineEngine.ts:2891]. `holdAllows` measures the monster's position from the anchor [obs packages/renderer/src/agent/beyondVtank.ts:27-30]. Nav skip of an unreachable point is existing behaviour per the design [?: verify `navFails` advances to the next point; if it stalls, that is a Task 5A fix]. "Outdoors" = not `playerInDungeon` (sealed interior) [obs main.ts:3778, :6086-6088]: a building's interior is an EnvCell but not sealed, so Patrol started in a house uses the ring (deviation from the design's "EnvCell" wording, see report).

**Files:**
- Create: `packages/renderer/src/dreamweave/autoplay/patrolRing.ts`
- Modify: `packages/renderer/src/dreamweave/autoplay/controller.ts` (`setPatrol`), `AutoPlayHud.ts` (pass `setPatrol`), `main.ts` (deps)
- Test: `tests/verify-dreamweave-autoplay-patrol.ts`

**Interfaces:**
- `export const PATROL_RADIUS_M = 40; export const RING_RADIUS_M = 28; export const RING_POINTS = 8;`
- `export function patrolRing(anchor: { x: number; y: number }): Array<{ x: number; y: number }>` - 8 points on a 28 m circle, first due north, clockwise.
- `export function ringRoute(anchor: { x: number; y: number }): Route` - `mode: 'circular'`, `name: 'DreamWeave Patrol'`, points via `mapCoordsText`.
- `AutoPlayDeps` gains `patrolPlan(): Promise<{ route: Route; hold: { x: number; y: number; meters: number } | null } | { refused: string }>` (main.ts picks ring vs Task 6 tour by `playerInDungeon` at turn-on).
- `AutoPlayController.setPatrol(on: boolean): Promise<void>` - on: also turns Fight on, starts `buildAutoProfile(loadout, plan.route)`, then `routine.setHold(plan.hold)`; `setFight(false)` turns Patrol off too.
- `AutoPlayDeps.markers?` is added by 5B, not here.

- [ ] **Step 1: Failing tests**: `patrolRing` returns 8 points all at 28 m from the anchor, first at bearing 0, then increasing clockwise; `setPatrol(true)` -> `state` `{fight:true, patrol:true}`, profile `navRoute` set and hold `{meters: 40}` at the anchor; `setFight(false)` -> both off; a monster at 8 m from the player but 45 m from the anchor is not attacked; on FakeHost with point 3 unreachable the run reaches point 4 (Review Focus item: unreachable points skipped); after a fight the route resumes at the nearest point, not point 0 [?: if the engine does not already do this, call `routine.setNearestWaypoint()` [obs main.ts:19340] when a fight ends].
- [ ] **Step 2: Run, expect FAIL**: `ACJS_TEST_LOCK=0 timeout -k 30 300 npx vitest run tests/verify-dreamweave-autoplay-patrol.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS**; rerun Task 3B's fight test file.
- [ ] **Step 5: Commit** `feat(dreamweave): outdoor Patrol on a 40 m ring`.

---

### Task 5B: Patrol ground markers

Tier: **worker**.

**Files:**
- Create: `packages/renderer/src/dreamweave/autoplay/PatrolMarkerOverlay.ts` (modelled on `dreamweave/quests/QuestMarkerOverlay.ts`: pooled meshes in one `THREE.Group`, constructor takes the scene [obs QuestMarkerOverlay.ts:53-72])
- Modify: `packages/renderer/src/main.ts` (update at most every 250 ms beside `updateQuestMarkers` [obs main.ts:21028-21061]; route points to render frame via the same math as `agentNav().toWorld` [obs main.ts:18408-18412]; heights from `terrainCollision.getHeightAt` outdoors and the route's z in dungeons)
- Test: `tests/verify-dreamweave-autoplay-markers.ts`

**Interfaces:**
- `export const PATROL_MARKERS_SHOWN = 3;`
- `export class PatrolMarkerOverlay { constructor(scene: THREE.Object3D); setPoints(points: ReadonlyArray<{ x: number; y: number; z: number }>, next: number): void; clear(): void; dispose(): void; readonly group: THREE.Group }` - points in render-world axes (x, y = height, z); shows the next 3 points from `next` (wrapping), the `next` one brighter.
- `AutoPlayController` gains `onRouteProgress: ((points: ReadonlyArray<{x:number;y:number;z:number}>, next: number) => void) | null` fired on start and at each waypoint change; `stop` fires it with `[]`.

- [ ] **Step 1: Failing tests**: `setPoints(8 pts, 6)` shows meshes at points 6, 7, 0; the mesh at point 6 has higher emissive/opacity than the others; `setPoints(pts, 2)` after that reuses pooled meshes (group child count unchanged); `clear()` hides all; controller `stop('takeover')` delivers `[]`.
- [ ] **Step 2: Run, expect FAIL**: `ACJS_TEST_LOCK=0 timeout -k 30 300 npx vitest run tests/verify-dreamweave-autoplay-markers.ts`
- [ ] **Step 3: Implement** (ring look is the builder's; no textures from dats).
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** `feat(dreamweave): Patrol ground markers`.

---

### Task 6: Patrol in dungeons (tour generator)

Tier: **engineer**.

**Facts:** `CellGraph` (doors per cell, `airCells`, `floors`, `complete`) and `cellStandPoint(g, cell)` [obs packages/renderer/src/agent/cellPath.ts:184-208, :381]; `findRoute(..., { maxDrop, bodyOnly, reached })` fills `reached` with every cell walkable from the start when the goal is not reached [obs cellPath.ts:518-566]; a door with `b = 0xFFFF` leads outside [obs cellPath.ts:29-31]; graph coordinates are the landblock frame, and agent global metres are landblock frame + `lbX/lbY` (`lb byte * 192`) [obs main.ts:18408-18412]. main.ts already caches graphs per landblock in `agentCellGraph(cell)` [obs main.ts:18316-18321].

**Files:**
- Create: `packages/renderer/src/dreamweave/autoplay/dungeonTour.ts`
- Modify: `main.ts` (`patrolPlan` dungeon branch: graph from `agentCellGraph`, portal object positions as `avoid`)
- Test: `tests/verify-dreamweave-autoplay-tour.ts` (hand-built `CellGraph` fixtures, dat-free) and one dat-backed case in a `describe.skipIf(!existsSync(...))` block on a real dungeon (pattern `tests/verify-agent-dungeon-coords.ts:196-201`)

**Interfaces:**
- `export const TOUR_SPACING_M = 8; export const TOUR_MAX_POINTS = 200; export const TOUR_PORTAL_CLEAR_M = 4;`
- `export function dungeonTour(g: CellGraph, startCell: number, start: Vec3, avoid: Vec3[]): Vec3[] | { refused: 'incomplete' | 'too-small' }` - cells reachable from `startCell` with `maxDrop: 0` and `bodyOnly: true`, air cells and outside doors excluded, depth-first from the start, one `cellStandPoint` per cell, points within `TOUR_SPACING_M` of an earlier kept point dropped, points within `TOUR_PORTAL_CLEAR_M` of an `avoid` point dropped, capped at `TOUR_MAX_POINTS`; `g.complete === false` -> `incomplete`; fewer than 2 points -> `too-small`.
- `export function tourRoute(points: Vec3[], landblock: number): Route` - circular, heights in `z` (metres / 240).

- [ ] **Step 1: Failing tests** (fixture: 6 cells in a chain plus a cell reachable only by a 3 m drop and one air cell): the drop-only cell and the air cell are absent; order is depth-first from the start; two cells 5 m apart yield one point; a stand point 2 m from an avoid point is absent; `complete: false` -> `{ refused: 'incomplete' }` and the controller says one `[Auto]` line and does not start (Review Focus 5); a one-cell graph -> `too-small`; `tourRoute` z equals `point.z / 240`; dat-backed: the tour of a known dungeon has at least 10 points, all inside its landblock.
- [ ] **Step 2: Run, expect FAIL**: `ACJS_TEST_LOCK=0 timeout -k 30 300 npx vitest run tests/verify-dreamweave-autoplay-tour.ts`; for the dat case symlink `dat` to `~/ace-dats` per fork CLAUDE.md and compare skip counts with and without it.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS** (with and without the dat link; remove the link afterwards).
- [ ] **Step 5: Commit** `feat(dreamweave): Patrol tours the current dungeon`.

---

### Task 7A: Abilities and Market framed panel + web client CSP

Tier: **worker**.

**Facts:** `/weblogin` replies with one System chat line: `[WEB] Launch code: <code> (single use, expires in N seconds)`, or one of three `[WEB] ` refusals (turned off, unavailable, too quickly) [obs ACE origin/master Source/ACE.Server/Command/Handlers/WebLaunchCommands.cs:16-23,50]. A quiet command precedent: `QuestTracker` sends `/myquests` through `GameActionType.Talk` [obs main.ts:9569-9576] and swallows its reply in `onServerMessage` [obs main.ts:11316]. The market's sign-in is `GET /launch?code=..&to=/play/abilities` [obs dreamweave-market origin/main Source/ACE.Market.Tests/ClassAbilityPanelApiTests.cs:106-110]. The market origin per environment is already in config as `chargenCatalogUrl` (`https://www.acdreamweave.com/...`, stage `https://www-stage...`) [obs deploy/web/env/dreamweave.json:4, dreamweave-stage.json:4], and its origin is already added to `connect-src` in both CSP builders [obs deploy/web/entrypoint.sh:143-149, tools/lib/web-release.mjs:96-107]. Web client CSP today has no `frame-src`, so `default-src 'self'` blocks the frame [obs entrypoint.sh:151].

**Files:**
- Create: `packages/renderer/src/dreamweave/webpages/launchCode.ts`, `packages/renderer/src/dreamweave/webpages/WebPagePanel.ts`
- Modify: `AutoPlayHud.ts` (`extraIcons`: Abilities, Market), `main.ts` (quiet send; `onServerMessage` swallow next to the quest tracker's)
- Modify: `deploy/web/entrypoint.sh:151` and `tools/lib/web-release.mjs` `cspWith` - DreamWeave edition only: `frame-src <origin of chargenCatalogUrl>` (no frame-src when it is unset or same-origin)
- Test: `tests/verify-dreamweave-webpages.ts`; extend the CSP pins in `tests/verify-dreamweave-edition.ts:109-185`

**Interfaces:**
- `export const LAUNCH_TIMEOUT_MS = 5000;`
- `export class WebLaunchCode { constructor(deps: { send(line: string): boolean; now(): number; schedule(fn: () => void, ms: number): void }); request(): Promise<{ ok: true; code: string } | { ok: false; why: 'off' | 'unavailable' | 'too-quick' | 'timeout' | 'send-failed' }>; onServerLine(text: string): boolean }` - `onServerLine` returns true (swallow) only for a `[WEB] ` line while a request is pending.
- `export function launchUrl(marketOrigin: string, code: string, page: 'abilities' | 'market'): string` - `${origin}/launch?code=${encodeURIComponent(code)}&to=${encodeURIComponent(page === 'abilities' ? '/play/abilities' : '/Browse')}`.
- `export function openWebPagePanel(doc: Document, host: HTMLElement, opts: { url: string | null; fallbackUrl: string; message?: string }): { close(): void }` - iframe with `sandbox="allow-scripts allow-same-origin allow-forms allow-popups"`; close button and Esc close it; with `url: null` shows `message` and an "Open in browser tab" button opening `fallbackUrl` (`${origin}/play/abilities` or `${origin}/Browse`, no code).

- [ ] **Step 1: Failing tests**: `request()` sends exactly `/weblogin`; the issued line resolves `{ok:true, code}` and is swallowed; the three refusal texts map to `off` / `unavailable` / `too-quick` (texts copied byte-exact from WebLaunchCommands.cs); no reply in 5 s -> `timeout`; a `[WEB] ` line with nothing pending is not swallowed; `launchUrl` exact strings for both pages; panel iframe carries the exact sandbox string, Esc and the close button remove it, the failure variant shows the fallback button with the plain URL; CSP: DreamWeave prod config yields `frame-src https://www.acdreamweave.com`, stage `frame-src https://www-stage.acdreamweave.com`, both builders identical (existing equality pin), `frame-ancestors 'none'` unchanged, upstream `production.json` has no `frame-src`.
- [ ] **Step 2: Run, expect FAIL**: `ACJS_TEST_LOCK=0 timeout -k 30 300 npx vitest run tests/verify-dreamweave-webpages.ts tests/verify-dreamweave-edition.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** `feat(dreamweave): Abilities and Market panels in the game view`. PR body: works only after Task 7B is deployed AND the host Caddy config carries the same `frame-ancestors` (owner).

---

### Task 7B (market repo): allow the web client to frame the market

Tier: **worker**.

**Facts:** the CSP is one constant, `SecurityHeaders.ContentSecurityPolicy` [obs dreamweave-market origin/main Source/ACE.Market/SecurityHeaders.cs:10-11], kept byte-identical to every CSP line in `deploy/market/Caddyfile.market.snippet` (live lines :36, :100; commented prod blocks :126, :150, :177, :212) by `SiteHostRoutingTests.cs:1172,1237` [obs]. The snippet says it is pasted into the dreamweave-wiki repo's `Caddyfile.template` [obs snippet :1-4], whose market vhosts carry the same line at :236 and :297 [obs dreamweave-wiki origin/main]; neither repo's default branch defines the live `www.acdreamweave.com` vhost (only commented in the snippet, :169, :205) although it serves this CSP today [obs `curl -sI https://www.acdreamweave.com/Browse`]. Session cookie is `SameSite=Lax` [obs Program.cs:68]; web and www share the registrable domain, so the framed page is same-site and the cookie is sent [rec].

**Files (market, branch from `origin/main`):**
- Modify: `Source/ACE.Market/SecurityHeaders.cs` - `frame-ancestors https://web.acdreamweave.com https://web-stage.acdreamweave.com`
- Modify: `deploy/market/Caddyfile.market.snippet` - every CSP line, live and commented
- Test: existing `Source/ACE.Market.Tests/SiteHostRoutingTests.cs` pins; add one asserting the exact `frame-ancestors` value and that `'none'` is gone

- [ ] **Step 1: Failing test** for the new `frame-ancestors` value.
- [ ] **Step 2: Run, expect FAIL**: `export PATH="$HOME/.dotnet:$PATH"; timeout -k 30 900 dotnet test Source/ACE.Market.Tests --filter "FullyQualifiedName~SiteHostRouting"`
- [ ] **Step 3: Implement** both files, identical text.
- [ ] **Step 4: Run, expect PASS**, then the whole market test project: `timeout -k 30 1200 dotnet test Source/ACE.Market.Tests`.
- [ ] **Step 5: Commit** `feat(market): allow the DreamWeave web client to frame the site`. PR body lists the owner-only follow-ups: the wiki `Caddyfile.template` lines and the live host's www vhosts.

---

## Order and dependencies

2 -> 3A (independent repo, can run in parallel with 2) -> 3B (needs 2; consumes 3A's wire, fails closed without it) -> 4 -> 5A -> 5B -> 6 -> 7A (needs 4) ; 7B independent. Auto-play is usable only after 3A is deployed on the server (owner).
