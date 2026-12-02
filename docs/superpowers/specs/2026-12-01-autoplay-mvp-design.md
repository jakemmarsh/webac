# Auto-play MVP: Auto Fight and Patrol (design)

Status: design, 2026-12-01. Owner-approved direction; mockups at
https://claude.ai/artifact/VP2D2zs9gaTFWzzEbpe4aT (boards 1-4; board 5 "Go to" is later).
UI details (icons, art, exact placement) are to be settled later by the owner; this document fixes behaviour.

## Why

The web client is the easy way in for brand-new Asheron's Call players. Veterans run VirindiTank or
Rynth to take the grind out of the game; new players should get the same benefit without learning any
of that. Success is a new player pressing one toggle and getting a character that fights sensibly with
whatever it is carrying, and a second toggle that hunts an area or a dungeon for them.

## Goals

- Three icons in the upper left of the game view: **Automations**, **Abilities**, **Market**.
- Hovering Automations shows two toggle icons: **Fight** (sword) and **Patrol** (feet).
- While either toggle is on, a light runs around the border of the Automations icon.
- **Auto Fight**: attacks nearby monsters with the right style, derived from the character's
  equipment and known spells. No setup and no profile.
- **Patrol**: outdoors, roams within a radius of the spot where it was turned on and fights. In a
  dungeon, walks through the current dungeon and fights. Glowing ground markers show the places the
  character will run to next.
- **Abilities** and **Market** load the existing web pages (the class ability distribution page
  `/play/abilities` and the market site) inside the game view, signed in as the playing character.

## Non-goals (this release)

- Buffs (items provide most of them), looting, salvage, vendoring.
- Any settings screen, setup dialog, profile, target card, status panel, or "go to" travel.
- Automation of any kind inside Threads.
- Prompts, check-ins or attendance checks (owner: the player must never have to fight the automation).
- Redesigning the Abilities or Market pages.
- Exposing any of the upstream VTank / UtilityBelt / Mag-Tools / GoArrow surfaces, the agent API,
  relay, or plugin windows.

## Anti-goals

- Anything the player has to configure before it works.
- Automation that keeps acting after the player tries to take control.
- Attacking players, or another player's pet.

## Constraints

- Automation is banned inside Threads only (owner ruling 2026-12-01). Fight and Patrol refuse to turn on
  inside a Thread and switch off on entering one, with one `[Auto]` chat line saying why. How the client
  recognises a Thread (landblock/realm, a server property, or a server message) is the builder's first
  recon item [?]; if the client cannot tell reliably, the server must say so (an ACE change).
- The fork CLAUDE.md rule now reads "allowed except inside Threads" (amended 2026-12-01 on this branch).
  The new switch is a code constant, like `automationAllowed()`.
- `automationAllowed()` stays false. Everything upstream gates on it stays off.
- Every automated action goes through the existing action path (same game messages the UI sends).
- No server change is needed for fighting or patrolling. `web_launch_enabled` must be on for the
  embedded pages (`ACE WebLaunchCommands.cs:41`).
- The market sends `frame-ancestors 'none'` today (`curl -sI https://www.acdreamweave.com/Browse`), and
  the web client's CSP has no `frame-src` (`deploy/web/entrypoint.sh:151`). Embedding needs both
  changed. Deploying either is owner-only.

## Approaches considered

1. **Turn on upstream automation and hide the panels.** Flip `automationAllowed()` and suppress UI.
   Rejected: it revives `/vt`, `/ub`, `/mt`, the agent API, relay and routine sync all at once, and
   hiding is a leak waiting to happen.
2. **New narrow switch, drive the existing engine headless (chosen).** Add `autoPlayAllowed()`, start
   the agent runtime without the plugin surfaces, and feed `RoutineEngine` an in-memory profile built
   from VirindiTank's own "[Default]" behaviour. Reuses the combat planner, vitals recharge, nav,
   PathSearch and the cell graph that already exist and are tested.
3. **Write a small new fight/patrol loop.** Rejected: it would re-derive weapon choice, elemental
   weakness, war/void spell choice, missile ammo, vitals and obstacle-aware walking, all of which the
   engine already does.

## Design

### Switch and runtime
- `autoPlayAllowed()` in `dreamweave/edition.ts`: true in the DreamWeave edition build, code constant.
- `automationEntry.ts` starts the agent runtime when `autoPlayAllowed()` is true, without the plugin
  surfaces. `gameUI.automationAvailable` and `agentApiEnabled` stay false (tested).
- Each runtime constructed by `startAgentImpl` is audited for anything visible or reachable by chat
  command; anything that is gets gated.

### Auto Fight
- On toggle: gather the loadout (`gatherLoadout`, `agent/macro/defaultLoadout.ts:127`), which lists
  weapons whose skill is trained, casters only if a magic school is trained, plus kits, foods and
  mana stones. Build the profile in memory the way `VTankWindow.ts:1823-1841` does, with
  `EnableBuffing: false`, and call `routine.start(profile, 'player')`.
- Style comes from `planCombat` (`agent/macro/combatPlan.ts`): weapon by elemental weakness, war/void
  for casters, missile with ammo, else melee.
- Vitals: the engine's recharge step (heal, stamina, mana by spell, kit or food) stays on with its
  defaults (heal 75%, stamina 50%, mana 50%).
- Targets: monsters only (`classify`, `agent/AgentApi.ts:837-845`). Another player's pet is excluded
  explicitly.
- **Engage rule (owner rulings 2026-12-01): range by fight style, with line of sight.** Range is 10 m
  when fighting melee, otherwise 90% of the max range of the weapon in use (for a caster, the range of
  the war/void spell being cast). A monster is a target only if it is within that range AND a clear line runs from the character to it (dungeon walls, terrain and static
  objects block it). A monster without line of sight is ignored, never walked toward, so the character
  never gets stuck running into or attacking a wall. Line of sight reuses the client's collision sweeps
  (`world/DungeonCollision.ts:1641` `sweepSphere`, `world/ObjectCollision.ts:240`,
  `world/MissilePhysics.ts:380` `sweepSpheres`); outdoor terrain blocking is the builder's to confirm [?].
  The check is re-run while fighting: a target that drops out of sight is dropped.
- Without Patrol the character does not walk off to find monsters; it only closes in on a target
  that already passes the engage rule.

### Patrol
- Turning Patrol on turns Fight on. Turning Fight off turns Patrol off.
- **Outdoors**: anchor = position when turned on. Radius **40 m** (my call). Generate a circular route
  of ring points around the anchor, set the engine's `hold` anchor so fights stay inside the radius (targets still pass the engage rule),
  and turn `EnableNav` on. Unreachable points are skipped (existing behaviour).
- **In a dungeon**: build a tour of the current dungeon from the cell graph (`agent/cellPath.ts`):
  cells reachable from the current cell without drops, spaced stand points, ordered depth-first,
  emitted as a circular route with z. Doors are opened when possible; locked doors, lever doors and
  portals are not used; the tour stays in the current landblock.
- "Outdoors" vs "dungeon" is decided by the cell the player is in when Patrol is turned on.

### Ground markers
- A `PatrolMarkerOverlay` modelled on `QuestMarkerOverlay` (pooled flat ring meshes on the scene,
  updated a few times a second), placed at the route's upcoming points via `agentNav().toWorld`.
  The next point is brighter. Markers vanish when Patrol stops.

### Taking over
- Any movement key the player presses (a movement event not from the agent,
  `scene/CameraController.ts:1218-1242`) turns both toggles off and stops the routine. Mouse turning
  does not count. (My call: stop, not the engine's 3-second hold-and-resume, because the owner does
  not want the player fighting the automation.)
- Automation also stops on death, logout and portal/teleport.

### Abilities and Market
- Clicking an icon sends `/weblogin`, reads the `[WEB] Launch code:` reply (suppressed from chat),
  and opens `https://<market>/launch?code=<code>&to=<path>` in a framed panel over the game view:
  `/play/abilities` for Abilities, `/Browse` for Market. Close button and Esc close it.
- CSP: the market adds the web client origins (prod and stage) to `frame-ancestors`, in both places
  that must stay identical (`deploy/market/Caddyfile.market.snippet`, `Source/ACE.Market/SecurityHeaders.cs`);
  the web client adds the market origins to `frame-src`.
- The pages themselves are unchanged, including their existing rules (ability changes only where mule
  storage is allowed).

## Settled details (calls made while writing; the owner can overturn any)

- **Other players' pets:** skipped when the client can tell a creature is another player's summon.
  The builder confirms which object properties carry ownership before the Auto Fight PR. If ownership
  cannot be read, the creature is treated as a monster (PvP pets are only attackable where PvP is on).
- **Fight-only range:** see the engage rule (style range, line of sight). After a kill it stays where the fight ended.
- **Patrol after a fight:** resumes at the nearest route point, not the start. Fights stay inside the
  patrol radius (outdoors) via the hold anchor.
- **Takeover:** the player's movement keys, autorun, and click-to-move all count. The player's own
  attacks, spells and item use do not. The builder confirms that the engine's own key presses are
  always tagged as agent input, because a mislabelled source would make automation switch itself off.
- **Hidden upstream surfaces, definition of done for PR 2:** `/vt`, `/ub`, `/mt`, `/goarrow` and
  `/automation` stay unregistered; `gameUI.automationAvailable`, `agentApiEnabled`, `window.__acAgent`,
  relay and routine sync stay off; no plugin window can open. A test asserts each.
- **Failures:** a toggle that cannot start, or a routine that stops on its own (death, nothing to
  fight with, no route), flips the toggle off and posts one `[Auto]` chat line saying why. Running
  out of kits, mana or ammo is reported in chat once; fighting continues as the engine does today.
- **Dungeon tour:** loops for as long as Patrol is on. Drops are never taken (`maxDrop: 0`), so a
  one-way drop is never on the tour. "Dungeon" = the player is in an EnvCell; the tour covers the
  current landblock's cells (AC dungeons are almost always one landblock [rec]).
- **Embedded pages:** market origins `https://www.acdreamweave.com` and
  `https://www-stage.acdreamweave.com`; web client origins `https://web.acdreamweave.com` and
  `https://web-stage.acdreamweave.com`. The panel is an iframe with
  `sandbox="allow-scripts allow-same-origin allow-forms allow-popups"`. If `/weblogin` fails, times out
  (5 s), or is turned off, the panel shows a short message and an "Open in browser tab" button.

## Corrections from planning (2026-12-01)

- Abilities and Market in the game view: approved by the owner; the market CSP change and the live
  host Caddy edit for `www` / `www-stage` are owner-run at deploy time.

- Line of sight reuses the client's existing `ServerObjectManager.lineOfFire` (walls, dungeon cells,
  outdoor statics and terrain), so no new collision code is needed.
- "Dungeon" is the client's sealed-interior flag `playerInDungeon`, not "in an EnvCell": house
  interiors are EnvCells, and Patrol started in a house uses the outdoor ring.
- The client cannot tell it is inside a Thread (a Thread is a private instance of public landblocks and
  the wire carries no instance id), so ACE gains a small Thread-zone message. Until the client has
  heard it, the toggles refuse to start (fail closed).
- Click-to-move does not exist in the client; mouse movement under mouse-look counts as movement.

## Left to the builder

Icon art, exact layout and animation of the light, marker look, ring point spacing, dungeon tour
point spacing, code organisation, and test design (dat-backed tests for the dungeon tour).

## Build order (each a PR)

1. Doctrine (done on this branch): fork CLAUDE.md and `edition.ts` comment amended.
2. `autoPlayAllowed()` switch and headless runtime start, with tests that nothing upstream surfaces.
3. Auto Fight profile + toggle (no UI polish yet) + takeover stop.
4. Upper-left icons, hover toggles, circling light.
5. Patrol outdoors + ground markers.
6. Patrol in dungeons (tour generator).
7. Abilities/Market framed panel + CSP changes (market repo + web deploy; owner deploys).
