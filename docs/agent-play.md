# Agent play: LLMs playing (and configuring) Asheron's Call

Status: **phase 1 shipped** (agent API, play daemon, CLI, MCP server, `/play` skill). Later phases are
planned below and filed as `AGENT.*` tasks. Started 2026-10-06 at Jake's request: "ideally I'd be able to
tell any Claude Code session 'go play' and they'd be able to", with automation (the Decal replacement,
`docs/automation-and-plugins.md`) planned on the same layer, and Claude able to **configure** a player's
routines, not only play.

## How to play (any Claude Code session in this repo)

Say "go play" (or `/play`). The skill (`.claude/skills/play/SKILL.md`) does this:

1. `ac_start` (MCP) or `npx tsx tools/ac-agent/cli.ts start` launches a **play daemon** for a profile
   (default `claude`): its own ws-tcp-bridge on a free port (9127+), a **headed Chromium window on the real
   GPU** (so Jake can watch; `headless=true` for none), logs in on the profile's own account
   (`agent<profile>`; ACE auto-creates it) and creates a character if the account has none (Aluvian,
   Holtburg start, via the probe chargen seed).
2. The session loops: `ac_observe` → decide → act (`ac_walk_to`, `ac_use`, `ac_attack`, `ac_cast`,
   `ac_loot`, `ac_say`, …) → `ac_wait` (sleep until an event, instead of polling).
   An observe prints its long lists in full once (every buff, the spells on your gear, the buffs you know that aren't
   up, what is on your corpses, the money and vitae notes), then short while they say the same, for 15 minutes:
   the buff count, the 4 soonest to end, when the rest end, every one that just landed and every one GONE since the
   last look; protections, debuffs, what lowers a maximum vital, RUNNING LOW buffs and gear running out of mana are
   always said in full. `ac_observe full=true` prints everything (2026-10-18: the 40-buff list and two corpses'
   contents on every look made quick checks slow to read). The short record is the page's
   (`AgentApi.playerObserve`); routines read `snapshot()`, which leaves it alone.
3. `ac_stop` logs out and closes the window.

The MCP server is registered in `.mcp.json` as `ac`. A session that started before that file existed (or
in the cloud) uses the CLI; it is the same tool table (`tools/ac-agent/tools.ts`): `cli.ts help` lists it.

Prereqs: ACE + its DB in Docker (`npm run check-stack`). The daemon starts its own bridge (9127+) and, unless
you pass `base=`, its own Vite on a **snapshot of the committed HEAD** (a sparse worktree under
`$TMPDIR/acjs-agent/tree-<sha>`, Vite on 3127+), so other sessions saving files can't reload the game under
the player. That Vite runs with HMR **and its WebSocket** off (`vite.agent.config.mjs`, `tools/lib/vite-no-reload.ts`): `hmr: false` alone left /@vite/client's socket, which reloads the page whenever it closes, and closing the Mac's lid (DarkWake, Chrome closes every socket) reloaded both stream players four times on 2026-10-18. The lid still drops the game socket (the client resumes, but ACE's logout quits the fellowship): keep the lid open while a stream or a party runs. A new daemon prunes old snapshots: it keeps the 3 newest plus any a live daemon serves (before 2026-10-12 none were ever removed: 57 trees, 2.9 GB). The snapshot links `node_modules` and `dat/` from the checkout you start from, or from the main checkout when that is a fresh `git worktree` without them (before 2026-10-11 such a snapshot had no `node_modules` and Vite failed with "Cannot find package 'vite'"; the daemon now repairs those trees). To verify *uncommitted* work, pass `base=http://localhost:<your vite>/`. Logs:
`$TMPDIR/acjs-agent/<profile>.log` (daemon, bridge, Vite, and the client's `[AC] Sent …` / server refusal
lines, the first place to look when an action "did nothing").

To play on the **production streamed DATs** (what playwebac.com serves), set `AC_EXTRA_QUERY` to page parameters,
e.g. `AC_EXTRA_QUERY='datSet=https://dats.playwebac.com/v1/sets/eol-p2072-c982-h497-l994.json'` (another era adds
`&eraDatSet=<era>:<set url>`; the URLs are in https://playwebac.com/config.json). With a `datSet` the daemon waits
240 s, not 60, before its stuck-login reload: a cold streamed boot plus character creation takes 1–3 minutes, and the
60 s reload restarted it forever.

### Your own character, on any server (attach)

`ac_start attach=chrome` lets Claude play **the character you logged in yourself**, on playwebac.com or any
server (2026-10-08). It opens Google Chrome in its own profile (`~/.acjs-agent/chrome`; Chrome refuses remote
debugging on the default profile) with DevTools on 127.0.0.1:9222, at `https://playwebac.com/?agent`. Or it reuses
that window when it's already open. You log in and enter the world there yourself, so your password never
reaches the agent. The daemon (profile `me`) finds the game tab (`pickGameTab`), starts no bridge or Vite,
creates no character, and waits for `__acAgent.self()` to name you. Calls before that fail within 15 s with
"nobody is in the world in that tab yet". A reload (yours, or a reconnect) is waited out the same way.
`ac_stop` only lets go of the tab: you stay logged in, and the window stays open. `attach=<endpoint>` takes any
DevTools endpoint instead, e.g. a Chrome you started with `--remote-debugging-port`. It is the same agent API,
the same player-only rules, and the same `ac_*` tools as a local session; on a public server, its rules on bots
come first.

**From the Claude Desktop app:** add the server to `~/Library/Application Support/Claude/claude_desktop_config.json`
and restart Desktop. Desktop starts MCP servers without your shell's PATH, so name node and tsx by path and pass
PATH for the daemon's own `npx`:

```json
{ "mcpServers": { "ac": {
  "command": "/Users/<you>/.nvm/versions/node/v20.19.6/bin/node",
  "args": ["/Users/<you>/repos/acjs/node_modules/tsx/dist/cli.mjs", "/Users/<you>/repos/acjs/tools/ac-agent/mcp-server.ts"],
  "env": { "PATH": "/Users/<you>/.nvm/versions/node/v20.19.6/bin:/usr/local/bin:/usr/bin:/bin" }
} } }
```

Then ask, for example: "Use ac_start attach=chrome, wait for me to log in, then go hunt drudges near Holtburg
and sell the loot". Claude Code uses the same server from `.mcp.json`. This is the local stand-in for the hosted
connector (docs/hosted-agent-connector.md): it needs this Mac, the repo and a Chrome window, but nothing hosted.

### Your open tab, through the bridge (hosted connector)

An AI app (Claude, ChatGPT, VS Code, Cursor, Codex, any MCP client with OAuth) plays the character in a game tab you logged in yourself. Players read https://playwebac.com/play-with-ai/. No daemon, no Playwright and no password: the bridge relays each tool call down that tab's own game WebSocket (docs/hosted-agent-connector.md §4).

**Pairing (OAuth, no password stored):**
1. Run the bridge with `BRIDGE_MCP=on BRIDGE_PUBLIC_URL=http://127.0.0.1:<bridge-port>`. Optional settings:
   - `BRIDGE_MCP_ACCOUNTS=<account>` allows only some accounts.
   - `BRIDGE_MCP_SECRET=<32+ characters>` keeps pairings across restarts.
   - `BRIDGE_MCP_BLOCKED_APPS=<app id>,…` switches an app off for now (ids in `packages/shared/src/mcp/aiApps.ts`; `all`: every app).
   - `BRIDGE_CONNECT_PAGE=http://localhost:<vite-port>/?bridge=ws://localhost:<bridge-port>` uses the game's connect screen instead of the bridge's plain page.
2. Add the connector, e.g. `claude mcp add --transport http ac-tab http://127.0.0.1:<bridge-port>/mcp`, then authenticate (`/mcp` in Claude Code).
3. The connect page (or, locally, the bridge's own page) shows `/automation pair ABC-123`. Type that in the game's chat while logged in, say Yes to the game's question (it names the app and where its sign-in returns to), then press ALLOW on the page. ONLY ONE (the default when a character is in the world) scopes the grant to that character; ANY ONE allows any of the account's characters.
   - **Several accounts (multiboxing):** type the same code in each account's tab (each logged in on its own account) before pressing ALLOW. The AI then picks a tab with `account=` on every tool, and `ac_status` lists them.
   - **Another tab later (another server or account):** type `/automation ai on` there. A tab in a browser that has paired an AI joins that same connection: no new code, nothing to do in the AI app. The chat line says whether it joined, or why not and what to type (docs/hosted-agent-connector.md §2.4). A grant made for ONLY ONE character takes the character in the world in that tab, so enter the world first. Two tabs with one account name on two servers are told apart as `server:account` in `ac_status` and `account=`.
4. `/automation unpair` in the game revokes it (in one tab: that account only); `/automation ai` says whether an AI is connected, who has control and its last calls. The tab keeps its opt-in across reloads (per bridge and account).
5. **The player always wins:** acting yourself (a key or click in the game) while the AI plays stops it, and its acting calls are refused until you've been idle 60 s. `/automation pause` refuses all of its calls until `/automation resume`.
6. **Gifts and trades are the player's:** before `ac_give` to another player, or a trade, the game asks the player (`agent/playerConsent.ts`). A Yes holds 10 minutes for that player, a No one minute, no answer in 2 minutes is a No. `/automation ai ask off` turns the question off for this account in this browser. The AI can't type `/automation` lines about its own connection, nor `/ub give`.

`/automation claude …` still works everywhere `/automation ai …` does.

**Dev token instead of pairing:**
1. Run the bridge with `BRIDGE_MCP_DEV_TOKENS=<token>=<server>:<account>`. `server` is the routines key, e.g. `local-eor`, and the token is at least 16 characters.
2. Open the game with `?relay` (dev builds) and log in.
3. `claude mcp add --transport http ac-tab http://localhost:<bridge-port>/mcp --header "Authorization: Bearer <token>"`.

Start with `ac_status`: it shows the account, the characters this connection may play, whether the tab is open with AI play on, the screen and the goal. At character select, `ac_enter_world character=<name>` enters the way the player does. `ac_logout` leaves the world for character select (below). `ac_goal` puts a line in the player's chat. Hosted, `ac_wait` waits at most 60 s per call on claude.ai and 45 s in other apps, and each account gets a 20-call burst, then 10 calls a second (50,000 a day).

**Logging out: `ac_logout`** (AGENT.logout, 2026-12-18; local and hosted). Before it, an agent asked to "get somewhere safe and log off" could only leave the character standing: retail's logout is a button on the Options panel, and the hosted tools have no click.
- The path: the confirmed logout that Options → Exit to Character Selection reaches through its Yes (`GameUI.callbacks.onLogout` → `LogoutFlow.endCharacterSessionOutcome`; retail gmGamePlayUI::UseTime @ 0x004ea3a0 → CPlayerSystem::LogOffCharacter @ 0x00563520 → RequestLogOff @ 0x00562dd0). Only the Yes / No dialog is skipped, as retail's End Character Session key skips it. It is the deliberate logout, so no reconnect follows (`SessionLifecycle.noteLogoutRequested`); a drop while it waits lands on character select, as for a player (UX.logout-drop-resume).
- It returns once character select shows, with the seconds the server took. `ac_status` then says `screen: character-select`, and `ac_enter_world` enters again.
- One call waits 18 s (`AgentApi.LOGOUT_WAIT_MS`, under the hosted 22 s call deadline). A slower logout (a player killer's is about 20 s longer) answers what it waits on. The logout is asked once: `ac_logout` again only keeps waiting (`AgentApi.leaveWorld`; a request 90 s old with the character still in the world is asked again).
- Refused, with the reason: not in the world; in portal space; mid-air (the client's own "Cannot log off while in mid-air."); and with monsters attacking in the last 10 s, which it names. `force=true` logs out anyway and says who was on the character. The character stays in the world, and can be hit, until the server finishes the logout, so walk somewhere safe first.
- It cancels the agent's walk or fight and stops a running routine. It is an acting call: refused while the player has control.
- Eras: one path for all three, no era branch. The client sends CharacterLogOff (0xF653) and waits for the server's. What the character does meanwhile is the server's: ACE plays the LogOut motion; the AC1999 server plays the Sanctuary gesture, since the 1999 tables have no LogOut motion (docs/ac1999-support.md). The tool reports only the time to character select.
- Tests: `tests/verify-agent-logout.ts`.

**An arrival the server never finishes** (AGENT.arrival-held-says-blocked, 2026-12-25). After a portal the character stays Hidden (the purple bubbles) until the server lets it in. One character in prod never was; the cause is unproven. For the first 4 s nothing is said (`AgentApi.ARRIVAL_HELD_MS`).
- After that walks, moves, jumps, casts, uses and the rest answer "the server has not finished your arrival …" and are not begun, a walk under way ends with it, `ac_observe` prints a `HELD:` line, and `ac_wait types=portal` hears the hold and its end. A routine's macro stands; its meta rules still run.
- After 30 s the text says to come back in: `ac_logout`, then `ac_enter_world`; if the logout is refused as mid-air, reload the page and log in again. A relog freed the prod character. Its `/lifestone` was refused ("You're too busy!"), and on AC1999 `/lifestone` kills the character.
- A walk, move, turn or jump asked for in portal space waits up to 15 s for the arrival, as a use does.
- Tests: `tests/verify-arrival-held-by-server.ts`.

The connector serves the CLI's tools. Only `ac_start` / `ac_stop` / `ac_sessions` (the player logs in; `ac_status` / `ac_enter_world` stand in) and `ac_click` stay local (`ac_click` also drags: `to_x` / `to_y` release point, e.g. `modifiers=ctrl` to move the VVS bar; and `text=` types into the box the click focused with the real keyboard, `\n` for Enter: `ac_press` sends synthetic key events to the page and can't fill a text box). How the others work through the tab:
- `ac_look` / `ac_screenshot`: the tab's own 3D view. Panels and chat aren't in it.
- `ac_journal` / `ac_note`: kept in the player's browser, per character.
- `ac_routines` / `ac_routine`: the game's own routine store. Pass `doc=` / `files_json=` text in place of file paths.

The connector's instructions are a short start (apps cut long ones: Claude Code at 4,096 characters), and `ac_guide` gives the whole play guide by topic (`tools/ac-agent/hostedGuide.ts`; keep it in step with the /play skill).

**Call timing:**
- Acting calls run one at a time; reads answer at once.
- Every acting call answers within about 22 s. A longer walk or use keeps going in the game and answers "still in progress"; `ac_wait types=task-done` follows it.
- `ac_wait` sleeps up to 60 s here (`timeout_s`; 100 s on the local server), and wakes at once on what it waits for. It was 20 s until 2026-12-18, set before Claude's limit was documented, and a 1.3 km walk took ten empty waits. Claude gives a connector's tool call 240 s (claude.com/docs/connectors/building, "Design within the size and timeout limits"). Only the wait is longer (`tools.ts` `AC_WAIT_HOSTED_MAX_S`, `mcpHttp.ts` `hostedCallDeadlineMs`): a walk that blocked its call for a minute would leave Claude deaf to the game meanwhile. A wait runs beside the acting calls in the tab, not in their line (`relayTab.ts` `WAIT_METHOD`), so an attack sent with it starts at once.
- Big answers (screenshots) cross the bridge in slices under its 64 KB WebSocket cap.

**Covered or hidden windows:** Chrome stops a hidden, minimized or covered window's frames and throttles its timers. That froze Claude's walks whenever Claude Desktop was in front. The CLI's Playwright browser runs with that throttling switched off. Two fixes:
- A worker's beat keeps the frame step running without drawing (`scene/BackgroundTicker.ts`).
- With Claude on, the page's timers ride a worker's clock (`scene/workerTimers.ts`).

Measured in a real Chrome with the game tab hidden: a walk that never moved in 22 s now arrives in 10 s.



- **Not paired, or the tab is off:** the tool says that AI play is switched off in the tab, or that the game is not open.
- **Tab reloading, or the game reconnecting:** a call waits up to 12 s for the tab to come back, and up to 15 s for the character to be back in the world (`relayTab.ts` `returning`), then says to try again in a few seconds.
- **Character-scoped grant, another character in the world:** refused, naming both.

Verified live on 2026-10-10 against local ACE (end of retail), with a stand-in OAuth client:
- pairing by the code typed in chat;
- `ac_say` / `ac_observe` / `ac_character` through `/mcp`;
- the opt-in surviving a reload;
- a refresh-token rotation;
- `/automation unpair` turning the old token into 401.

### Eras

`ac_start era=<id>` plays another era's **local** server (tools/ac-agent/eras.ts; one session and account
per era, profile `claude-<era>`):

| era | server (Docker) | UDP | bridge | account level |
|---|---|---|---|---|
| `eor` (default) | ace-server / ace-db | 9000/9001 | plain | ACE auto-creates admins → demoted to 0 |
| `classicace-customdm` | classicace-server / classicace-db | 9200/9201 | `BRIDGE_ERA` (label) | admin by default → demoted (`ace_auth_customdm`) |
| `classicace-infiltration` | classicace-infiltration-server / -db | 9220/9221 | `BRIDGE_ERA` (label) | admin by default → demoted (`ace_auth_infiltration`) |
| `darkdestiny` | the same Infiltration server started on `CLASSICACE_DAT_DIR=dat-sets/darkdestiny-1.6` | 9220/9221 | `BRIDGE_ERA` (label) | as Infiltration; accounts end `dd` |
| `classic-dereth` | gdl-classic-server / gdl-classic-db | 9210/9211 | `BRIDGE_ERA` (label) | created at basic access (1): nothing to do |
| `ac1999-retail` | acjs-ac1999-server / acjs-ac1999-db | 9310 | `BRIDGE_ERA=ac1999-retail` **required** (its session protocol) | basic (1); account names ≤ 8 chars |

The page gets `&era=<id>`; DAT sets follow the era by themselves (`dat/sets/<era>`). Era gotchas: ClassicACE
crashes on a ranged first action before any movement (move first); 1999 characters start in the 1999 start
areas, and some panels/actions don't exist there. A test pins the table to the client's `ERA_PROFILES`, so
a new era can't be added without an agent entry.

### Memory and looking

Each character has a journal (`~/.acjs-agent/journals/<era>/<account>/<character>.json`, outside `$TMPDIR`)
that only the agent writes (`ac_note kind=goal|done|place|person|event|idea`). `ac_start` and `ac_journal`
show it: open goals, then the latest places, people and events. `ac_look` is a screenshot and the
observation in one call.

### Waiting and reading

`ac_wait` counts from your last `ac_observe` or `ac_wait`, not from the moment it's called, so a tell that came in
between them returns at once. `chat_match` alone waits only for a matching line (never your own "You say" / "You
tell" lines); `types=tell` waits for tells sent to you (not your own). Together they are OR: `types=…,tell
chat_match="] Name says"` wakes on any tell to you and on Name's /f and channel lines. (Until 2026-10-13 they were AND,
so that wait, the stream brief's own, slept through every /f line: "missed chat wakeups" in the second rehearsal.)
Nothing falls in the gap between calls (2026-12-19): a wait that asked for other things and stepped over a task's end
or an attack at you (it counts on from the newest event it handed back) leaves them for the next wait that asks for
them, and `ac_observe`, which is a look too, prints `ENDED since your last look: <task>: <how it ended> (N s ago)` for
every task that ended since the last look and that no wait handed you. On AC1999 the "attacked" event, the attackers
list and a walk's stop for a hit are read from the client's one Combat channel (0x06) by the line's words; end of
retail's CombatEnemy (0x15) is read as before.
`ac_use` on a letter or book returns its text, every page. Item names match the way the game says them in chat:
"Pine Lugian Hammer" finds your "Lugian Hammer". A name in your pack beats one you wear, so `ac_drop` takes the
spare. Drops and equips made together go out one at a time, as the client allows (2026-10-10).
A material name finds an item too ("Bronze Bracelet" is your "Bracelet" of bronze, as the server's lines say it).

`ac_equip item=… slot=left wrist` is the drag onto that paperdoll slot: whatever holds the slot comes off into the
pack first. Without `slot=` it is the double-click (the client picks: a free wrist or ring finger first, and with both
taken it replaces the right one, as retail's CPlayerSystem::AutoWield does); the reply names the slot it went to and what
it took off, and after such a swap the other side's item and the `slot=` that replaces it instead. `ac_unequip item=…` is the drag
off the paperdoll into the main pack (2026-10-16: there was no way to take the dead bracelet off but dropping it).
`ac_move_item item=… to=side` moves an item between your packs, as the drag onto a pack's icon does
(PutItemInContainer, or a merge onto a stack there): `to=` is `side` (the side pack with the most room, the default),
`main`, a side pack's name or #id (its own name wins: Bulwark's side pack is called "Pack") or its pack slot. `items=`
takes several, `filter=junk` / `filter=salvage` / any `ac_inventory` filter every match, one request at a time until
the pack is full; into a side pack only what lies in the main pack goes, unless `from=` says `side`, `all` or a pack.
Each move is reported once the server has moved it (the client changes the item's container only on
InventoryPutObjInContainer), or with its refusal; observe's pack-slots line points at it when the main pack is full
beside a side pack with room (2026-10-17: Bulwark's main pack sat at 109/102 for a segment beside an empty Pack).
`ac_give` walks up beside the recipient first, so ACE's own walk (15 s, then "can't be given - action cancelled") has
nothing to do, waits up to 17 s for the server's answer and ignores other chat; an id that isn't in your inventory is
refused before it is sent (the server's "Item not found!" names an object the client can't resolve, which left its
one pending inventory request stuck for ten minutes of "You can only move or use one item at a time"). A give still
going at 25 s ends with a `task-done` event. A task (walk, follow, use, …) that ended within 15 s answered its own
call, so once a newer task has started its `task-done` is not handed to `ac_wait` (a follow stopped for aggro at 4 s,
a second follow with stop_on_aggro=false, and the wait gave the first one's "stopped … coming at you": Bulwark,
2026-10-16). In a dungeon, `ac_observe` lists creatures in rooms your room can't see
under "also in range, in rooms out of sight of yours"; a target on another floor says so. A bare `routines` lists the
profiles, a bare `routine` shows its status, and any tool missing a required argument answers with its usage line.

From the Tusker-dungeon reports (2026-10-16): `ac_cast` matches a spell by family and level as players say it
("Swift Killer V" is Aura of Swift Killer Other V at a fellow, Self at yourself; "Aura of" and Self/Other may be left
out) and lists the candidates when several fit; Impenetrability and the Banes with no target go on your own armor,
as cast on yourself (ACE redirects a self cast to every worn piece); a fizzle says the school's skill against the
spell's difficulty and the chance a cast lands (ACE SkillCheck.GetMagicSkillChance). A use, use_on, give, pick-up or
item move during a swing breaks the attack off first (the client's Cancel Attack) and says so: the client refuses
them while you swing. A portal that took you during the walk to it is a use that worked. After a portal a selection
left in another place shows as "none (your last target … was left behind)" and the client drops it as retail does.
The one-object tools take `item=` and `target=` alike (pick_up, drop, equip, unequip, sell, appraise, select, use,
loot, attack); `ac_inventory filter=` lists only a kind (weapon, armor, scroll, kit, potion, salvage, junk …) or names
holding the text. A give the server answered "You give …" is done even before the pack shows it, and one that fails
far from the recipient says how far.

**Piled-up waits (stream 2026-10-17 17:10Z).** A wait counts from your last look, so events that came while your other
calls ran (repeat casts, buffs, says) are handed back at once. When the oldest is `AgentApi.PILED_UP_MS` (10 s) old or
more, the wait starts with a `NOW:` line: who is attacking you and coming at you now, what died since your last look, your
selection, your vitals and your fellows', then the events oldest first. A target-died or target-lost read 3 s or more late
says when ("[23 s ago]"), and a kill your own cast already reported says so ("your cast's reply said so"). A task-done
for a task that ended within 15 s (`TASK_ANSWERED_MS`: its call answered it) reaches only a wait already running beside
that call, never a later one. Measured on Arcanist's segment: the 17 waits with 10–42 s old events all returned in
0.2–0.5 s (queued while he acted); no wait that slept woke more than 3 s after its event. An attribute raise names the
skills whose base it moves ("Quickness 112 → 113 (…); with it the base of Run 203 → 204"). A walk's stop_on_aggro
ignores a monster chasing you from another floor (observe already calls it AIMED AT YOU BUT NOT REACHING YOU) until it
is on yours; one turned to face you (a caster) still stops it. A melee run-up refused for a one-way drop says the
target's height from you and where the drop lands from your floor: the route to a ledge 2 m up can come down onto it
from higher still.

**Critical health (2026-10-16, Arcanist at 19:58Z, end of retail).** Below the critical line (`AgentApi.CRITICAL_HEALTH`
40% of max, or one hit of `CRITICAL_HIT_FRAC` 20% that leaves you under 60%) three things happen. (1) Any walk stops,
flee=true included: "stopped … m short: health 26/146 (18%), below the critical 40% … Heal or keep running?". Heal there
with what the stop names (Heal Self only if you know it and have the mana, else your best kit or potion and how many;
a cast needs you standing), or ask the walk again: one asked already under the line runs on until health falls another
`CRITICAL_RUN_ON_FRAC` (10%) of max. A run into a portal (`use` on a portal) and a routine's own walks don't stop for it.
(2) Under 40%, every `ac_wait` wakes, whatever its types (as it does on your death): a `vitals-low` saying CRITICAL, again at each further
10% fall. A wait with no types already woke on everything. A fellow's health still needs `fellow-low`. (3) `ac_cast
spell="Heal Self"` (a family with no level) casts the highest level you know with a 75% or better chance past the fizzle
roll (`SPELL_PICK_MIN_CHANCE`; else the likeliest), naming it in the reply. It used to answer "fits 4 of your spells:
name one", a round trip at 26 HP. Why: a flee walk took Arcanist from 146 to 26 HP in 33 s while it answered "still in
progress" and his `types=task-done,fellow-low,death` wait slept on.

From the Daiklos reports (2026-10-16, 07:29 UTC): a `vitals-low` (or `fellow-low`) event is dropped from a wait once
the vital it names is back above the level it fell below (a heal between the fall and the wait woke the wait at once on
"health 93/156 (60%)" at full health), as threat events about dead creatures are. `ac_observe` and `ac_inventory` count
pack slots ("pack slots: main pack 102/102 FULL, Sack 20/24 (4 free)"; side packs and foci take container slots, not
item slots): an item with no slot left is refused per item ("… is completely full!") whatever your burden, so at 5 free
or fewer the line says LOW, and a loot that began low or hit a full pack ends naming junk to drop and the cheapest
things to sell. `ac_inventory filter=junk` is what no vendor buys (Value 0: ACE "has no value and cannot be sold"; the
undead arms, legs and thighbones a Lich drops) that isn't money, a key, gem, writable, pack, component, mana stone or
salvage (it can still be a quest or crafting piece); `filter=sell` is what a vendor pays for (not an item an appraisal or a vendor showed unsellable: ACE IsSellable false or Retained, marked "unsellable" in the listing), most valuable first,
with the total. An argument a tool doesn't take is refused on the CLI and over MCP naming the one it most likely
meant ("ac_raise: unknown argument "target": raise takes stat=, not target="); some take a second name for the
same argument (raise skill= is stat=, walk_to distance= is within=, the one-object tools item= / target=). `ac_sell
items="A, B"` opens the vendor's window once (one walk) and sells every whole stack in one sale (one payout:
`sellListAt`, GameUI `agentVendorSellMany`; `buy items=` opens it once too, then buys one by one), and `ac_vendor filter=` narrows a vendor's list as inventory's does (text
in the name, or service / scroll / potion / kit / note). A name that finds nothing out on the landscape says why it
often does: an NPC inside a building is sent only once you are at it; a role word that fits several in view ("walk_to
Healer") takes the nearest and names the others. A cast the server answers TargetNotAcquired says when that is your
own portal space (or a teleport a moment ago) or a fellow's, not "dead or gone". A give refused because one of you was
busy ("too busy to accept gifts" while reading a scroll, "one item at a time") is tried once more after 3 s, and the
reply says so.

### Several players at once

One daemon per profile; each profile is its own account, so sessions never kick each other (or Jake on
`testacjs`, the GPU worker on `testacjs2/3`, or the social probes on `fxprobe1/2`). Pass `profile=` to
every tool when more than one is running.

**One running profile per account (2026-11-02).** AC1999 account names are at most 8 characters, so a profile's
1999 account keeps one letter of it: `agent` + the profile's first letter (after any `agent` prefix) + `99`
(claude / claude-ac1999-retail → `agentc99`, yak → `agenty99`). Profiles `rcA` and `rcB` both got `agentr99`,
and starting the second logged into the first one's account and took its character over. The names are kept
(every existing account keeps its character), and `ac_start` now refuses a profile whose account another running
profile plays, on the same server: `profile "rcB" would log in as account agentr99, which profile "rcA" is
playing …; … start "rcB" on its own account: account=<name>`. Start it again with that `account=` (a hash of the
whole profile name, e.g. `ag3k9x99`; never one a profile gets on its own) and pass the same `account=` on every
later start of that profile. The check runs in `start` against the live daemons and again in the daemon, which
takes the account with an exclusive claim file in the state dir (`account-<port>-<name>.claim`,
tools/ac-agent/accountClaim.ts) before anything logs in, so two starts at the same moment can't both pass. A
claim whose daemon died is taken over. Several Claude Code sessions can also share one player (the
daemon serializes nothing; don't have two brains drive one body).

**Agents playing together don't group up unless told how (2026-10-09).** Two subagents, one per character
of a patron/vassal pair, were told to "coordinate and form a fellowship if you can". Each one soloed drudges
about 100 m from the other, and neither sent a tell. Make the teamwork the goal and spell out the steps in each
brief: send an opening `/tell <Name>, …` with coordinates, `ac_wait` for the reply (tell events wake it), and
name one leader. The leader runs `ac_fellowship action=create`, then `recruit target=<partner>`. The recruit
first turns on `ac_fellowship action=requests name=accept` (or `auto name=on`): new characters ignore fellowship
requests. Both confirm with `show` before leaving town.

**A refusal answers the request, not the claim (2026-11-02).** `recruit` says "asked <Name> to join. They have
30 s …" only when the server has neither refused nor changed the fellowship within 5 s. When it refuses, the result is
`ok: false`, "<Name> was not recruited: the server refused", and the refusal line under it, in every era's wording:
end of retail's failure texts and ACE's own lines ("<Name> is already a member of a Fellowship.", "… is not accepting
fellowship requests.", "… is busy.", "… declines your invite"), the 1999 client's failure switch ("You charged too
far!", "You're too busy!", "Unable to move to object!") and the lines the 1999 client adds for the codes that switch
leaves silent (ui/SocialRefusalLines1999.ts); a refusal code that printed nothing is named ("refused (WeenieError
FellowshipMember)"). Someone's words in say, a tell or /f never count. The pane's other buttons (quit, dismiss,
leader, open, close, disband, create) read "<action> refused by the server" the same way. `ac_allegiance
action=swear` does too ("<Name> did not take your oath: the server refused"), and `action=break` now waits up to 5 s
for the answer: "broke from your patron" once the allegiance changes, "could not break from your patron: the server
refused" with the line, else "asked to break … no change yet". Wording table: packages/renderer/src/agent/socialRefusal.ts.

Then the brief sets the rules of play:
- a leash of about 15 m. The observation's `fellows:` line gives each fellow's health, distance and direction, or
  "out of sight". On 2026-10-10 Bulwark sat in 5-minute waits for buffs while Arcanist was 490 m away: brief
  players to keep waits short and to walk to a partner who is out of sight;
- buffs before each outing (observations list known buffs that aren't up);
- **buffing is one of the caster's important jobs (Jake, 2026-10-10: "buffs become pretty crucial, so the caster should be
  aiming to get as many as possible").** Without being told, agents skipped buffs and never learned more. The brief
  has the caster train Creature Enchantment and Life Magic with credits, buy and `use` every buff scroll a magic
  vendor sells at their level (attribute buffs, the tank's weapon and defense masteries, armor, regeneration and
  protections), and rebuff the whole fellowship before each outing, whenever a buff drops and after a death. The
  tank gets buffed whenever the caster can cast them, and if buffing stalls (the caster out of mana, fizzling or far
  away) pulls anyway with kits and potions and says so in /f (2026-10-14: "never pull unbuffed" held Bulwark at the
  Foundry entry for 4 minutes in the second stream rehearsal). It is not the caster's main job (Jake: "not MAIN job, just an important job! it
  should still help fight, heal, etc"): the caster still fights the called target and heals;
- the tank calls each target in `/f`, the caster attacks only that target and heals the tank below 50%;
- "/f RUN" when either is below 35% or more than two monsters are on them;
- after a death, regroup at the lifestone and fetch the corpse together, buffed (2026-10-17, below);
- monster levels within about ±3, checked in the world DB.
Without the retreat and level rules the 2026-10-09 pair both died to a four-drudge pull in the Drudge Hideout.
Don't `observe` a running agent's profile from outside: it consumes that agent's "chat since last look".

**Let them pick the adventure, and have them check it in the world DB (2026-10-09).** Left with "level up",
agents farm drudges next to the start town. Jake asked for "choose your own adventure": the party pitches
options (a dungeon, a quest chain, a landmark, a named boss) and agrees on one. Claude knows Dereth broadly,
but its coordinates, NPC names, portal destinations and era details are unreliable. So before a long trek the
agents check the live server's world DB with read-only SELECTs:
`docker exec ace-db mysql -uroot -p1999asheron2017 ace_world -e "…"`. Useful tables: names are in
`weenie_properties_string` type 1, placements in `landblock_instance` (`obj_Cell_Id` XXYY = landblock),
portal destinations in `weenie_properties_position` position_Type 2, levels in `weenie_properties_int`
type 25, and NPC dialogue in `weenie_properties_emote_action.message`.

**Adventure first, but levelling is the game's goal (Jake, 2026-10-12).** Over about four hours of two sittings the
Opus pair went from level 12 to 14 with roughly 37 killing blows between them: most of the time went to lore
detours, a destination across a river they couldn't reach, shopping and buffing stops, and corpse runs, and after
two deaths to level-20–30 monsters they hunted level-8 drudges. Jake: "i do still want the emphasis to be on
open-ended adventure that makes them actually enjoy themselves, but leveling is ultimately the goal of the game".
The brief keeps the open-ended adventure and adds: pick adventures that also pay XP (XP quests, dungeons and
hunting grounds near their level), hunt when between ideas, keep detours quick, check `ac_character` (total XP and
XP to next level) at the start, and report XP before and after with roughly how much of the session was fighting.

## Streaming (2026-10-13)

`tools/stream/supervisor.ts` keeps Claude Arcanist (profile `mage`) and Claude Bulwark (`soldier`) playing for a
stream with no human or lead session launching each run (Jake, 2026-10-13).

```bash
npx tsx tools/stream/supervisor.ts                 # run (tools/stream/cast.json; --config <file> for another)
npx tsx tools/stream/supervisor.ts stop            # or touch $TMPDIR/acjs-agent/stream/STOP, or Ctrl-C it
npx tsx tools/stream/supervisor.ts stop --at-segment-end   # let each segment finish first: use this to restart
npx tsx tools/stream/supervisor.ts status          # today's segments, minutes and cost per character; a pending stop
```

**What it does.** For each character in the cast it starts the play daemon if none is running (`cli.ts start
profile=… character=…`), then plays it as a headless Claude Code session in **segments**:
- `claude -p --input-format stream-json --output-format stream-json --verbose --model <model>`, the shared brief
  (`tools/stream/brief.md`, with `{{CHARACTER}}`, `{{PROFILE}}` and `{{PARTNER}}` filled in) plus the character's
  personality as `--append-system-prompt`, and an opening message with the journal (`formatJournal`), the partner,
  the segment's length, the report the character wrote at the end of its last segment, and a **readiness** block
  (see "Good players first" below).
- The session runs in its own small directory, `stream/player/<profile>/` (`tools/stream/player.ts`), not the repo, so
  none of the repo's coding context loads (see **Cost** below). It holds two wrappers, the only commands a player runs:
  `./ac <tool> …` (the agent CLI by absolute path through the repo's own `node_modules/.bin/tsx`, no npx; it refuses
  `start` / `stop` and appends `profile=<profile>`, which wins, so a call can't drive the partner) and
  `./world-query "SELECT …"`. `AC_AGENT_PROFILE=<profile>` is set too.
- **Monster lookup:** `./world-query lore "<monster>"` (`tools/stream/lore.ts`, read-only like the rest) is the
  players' wiki: per version of that name, its level, XP per kill, max health and spawn-point count, the damage it
  takes per element best-first (ResistSlash…ResistElectric, PropertyFloat 64–70, absent = 100%), the war bolt that
  hurts it most and least, and its attacks (melee damage types, wielded weapons, MISSILE, spells with their cast
  chance), then a "defend with" line: the protections that cover the most of its expected damage per attack
  (Blade/Piercing/Bludgeoning/Fire/Cold/Acid/Lightning Protection and Armor, Life; Invulnerability vs melee,
  Impregnability vs missile, Magic Resistance vs its spells and debuffs, Creature) and the Item Enchantment banes for
  armor. Spell names and schools are the DAT SpellTable's (checked by the test); whether a monster's spell is cast at
  you is the DAT's Beneficial flag, read from `dat/client_portal.dat` (`ACJS_PORTAL_DAT` for another era). Names match case-insensitively: exact, else prefix, else substring; more than three names lists them.
  Brief rule 5 tells a player to look a monster up before fighting a new kind (Jake 2026-10-14: Arcanist kept
  casting Flame Bolt at Olthoi, which take 75% fire and 100% pierce/bludgeon; a brief line naming the float types
  was ignored). The feed shows the call as "looks up <name>".
- **Shop lookup:** `./world-query sells "<item>" [near 42.1N 33.6E]` (`tools/stream/shops.ts`, read-only; `near` lists the nearest shops first, with how far each is) answers "who sells X and
  where": every shop whose stock (create list, DestinationType.Shop 4) holds an item whose name contains the text,
  grouped by vendor kind, with the price you pay (ACE Vendor.GetSellCost: ceil(SellPrice float 38 × Value int 19 −
  0.1)) and every placement as the retail map readout the agent prints ("41.6N, 34.0E"; building interiors use their
  landblock the same way, and the cell DAT's EnvCell SeenOutside flag says "inside a building" or "underground"),
  with the nearest town from the retail map's town notes (gmMapUI s_rgLocations). Spell families list lowest tier
  first, with who can learn each scroll (Player.CanReadScroll: spell power under 50 or 300+ anyone, else the school
  trained and skill ≥ power − 50, power from the DAT SpellTable). 25 lines at most, then "N more". Added 2026-10-15:
  Claude Arcanist trained Item Enchantment, asked the Holtburg healer and an Archmage for Impenetrability scrolls, and
  gave up, though Holtburg's scriveners sell them. The feed shows it as "looks for a shop selling <item>".
- After `segment.minutes` (75) the supervisor sends "[supervisor] Wrap up now", a numbered list: finish the fight
  (start no new one) and get somewhere safe (nothing on you, not mid-dungeon pack), check with `observe`, `note
  kind=goal` and `goal` for next time, a goodbye in /f, and only then the report, which ends the segment. (Rehearsal
  2026-10-13: characters left mid-fight woke up dead or under attack in the next session.) A player still going `wrapUpMinutes` + 1 min later is
  ended (SIGTERM). A player whose turn ends early (it wrote a report at minute 20, or gave up) is told to keep playing,
  `maxNudges` times, and then the segment ends.
- **Quiet players** (`policy.ts` `quietNudge`, cast.json `segment.quietNudgeSeconds`, default 180, null = off). A
  player who has written no line and made no acting call (anything but wait / observe / look / status / trace / map)
  for that long, while the daemon's `/vitals` shows no `task` of theirs running (walk, follow, fight, repeat cast), is
  sent "[supervisor] Nothing has been said or done …: say in a few words what you're doing". A running task counts as
  activity, so a long walk never sets it off. So does a routine that is running, not paused, and acting: `/vitals`
  carries `routine: { profile, paused, held, actedAgoMs }` (its last cast, attack request or counted kill), and
  `policy.ts runningTask` counts one that acted within `ROUTINE_ACTING_MS` (60 s) as running (Arcanist's routine bolted
  all segment while the nudge said "nothing of yours is running" four times, 2026-10-18). The player session runs with `CLAUDE_CODE_SILENT_TURN_REMINDER=0`:
  Claude Code's own "The user hasn't heard from you in a while" reminder came every few silent turns, long walks
  included, and Arcanist called it dead air he could do nothing about (2026-10-16 11:01 UTC report).
- The next segment starts after `restartPauseSeconds`. A segment shorter than `quickExitMinutes` (a crash) backs off
  (30 s, doubling, up to `maxBackoffSeconds`), and `maxQuickExits` in a row halt that character.
- Characters stay in the world between segments. The players never run `start` or `stop` (their permissions refuse
  both). A daemon that dies mid-segment (a crash, the 15-minute idle logout) is started again and the player told.
- **Stuck characters** (`tools/stream/stuck.ts`, cast.json `stuckMinutes`, default 5, 0 = off). When no vital has
  risen for `stuckMinutes` while one is below its maximum (the daemon's `/vitals`, polled with status) and at least
  three server actions since were refused ("You're too busy!" in the chat log; "no reply", "interrupted", "Action
  cancelled" in the player's tool results) with none answered, the supervisor logs the character out and back in
  (`cli.ts stop`, then `start`), tells its player "[supervisor] Your client was stuck …", and the feed shows a `relog`
  tool line. An attached tab's player is told instead. Why: 2026-10-15 ACE dropped Claude Bulwark from a landblock
  it unloaded as he portalled in and he played a dead session for four hours (docs/ace-server-ops.md §7).
- **Stopping** (the stop file, `stop`, SIGINT/SIGTERM) tells each player "the stream is ending" and gives it
  `stopGraceSeconds` to say goodbye and write a report. Then the session ends and every character is logged out:
  `cli.ts stop profile=…` for each. Jake: "you should always log out if you stop controlling them". A character
  halted by a cap is logged out the same way.
- **Stopping at the segment end** (`stop --at-segment-end`, 2026-10-17) writes `segment-end <iso>` into the same STOP
  file (a plain stop writes a timestamp; a touched empty file is a plain stop too). No character starts another
  segment; each running one keeps its own clock: its normal "Wrap up now" at `segment.minutes`, its report, then that
  character is logged out (`cli.ts stop`) at once, and the supervisor exits after the last. A character already
  between segments (its pause, or waiting for its daemon) stops at once. The command prints when each character will
  stop (its wrap-up time and the hard end, wrap-up time + 1 min after it) from the live state the supervisor keeps in
  `stream/supervisor.json` (`live`: each character's running segment and start); `status` shows the pending stop and
  the same lines. A plain `stop` afterwards still ends everything at once. A supervisor started before this build has
  no `live` state and would read any STOP file as "stop now", so the command refuses to write one for it. Why: at
  18:47Z on 2026-10-17 a plain stop to load a new build sent the goodbye mid-fight with four or five monsters, and
  Claude Arcanist died in it.
- **Restarting the stream for a new build:** `stop --at-segment-end`, wait for the supervisor to exit (`status`: no
  supervisor running), then `run` again from the checkout at the new commit. Then confirm each daemon serves it:
  `$TMPDIR/acjs-agent/<profile>.json`'s `.snapshot` must be `…/tree-<new sha>` (e.g. `jq -r .snapshot
  $TMPDIR/acjs-agent/mage.json`). A daemon left running from before keeps its old snapshot; the stop logs each
  character out with `cli.ts stop`, so the new `run` starts fresh ones.

**Limits** (cast.json): `maxSegments` per run per character; `daily.maxSegments` / `maxMinutes` / `maxUsd` per local
day per character. These are counted from the segment log, so they survive a supervisor restart. `segment.budgetUsd`
becomes `claude --max-budget-usd` for each segment. Each segment's tokens, cost (when `claude -p` reports
`total_cost_usd`), turns, session id and end reason go to `stream/segments.jsonl`.
That cost is `claude -p`'s API-price estimate: on a claude.ai subscription login (`claude auth status`, authMethod
claude.ai) nothing is billed per token, so logs call it "API-equivalent", viewers never see it, and the caps guard
subscription usage rather than a dollar budget (2026-10-15).

**Permissions** (no `--dangerously-skip-permissions`):
- `--tools Bash,Read` and `--permission-mode dontAsk --permission-prompts none`: anything not allowed is refused,
  never prompted.
- `--allowedTools` (matching the wrappers in the player's directory exactly):
  - `Bash(./ac:*)`
  - `Bash(./world-query:*)`: a read-only world-DB query (`tools/stream/world-query.ts`). It takes one SELECT / SHOW /
    DESCRIBE, runs it inside a READ ONLY transaction and clips the output. It replaces the brief's old
    `docker exec ace-db mysql`, which could write.
  - `Bash(date)`
  - `Read`
- `--disallowedTools` `./ac start` and `./ac stop` (and the wrapper refuses both itself).
- `--strict-mcp-config` (no MCP servers: the repo's `ac` server runs an older build), `--no-chrome` and
  `--disable-slash-commands` (no skills list).

The brief therefore asks for one CLI call per Bash command: no `cd`, pipes or other programs.

**Files** (all under `$TMPDIR/acjs-agent/stream/`; `ACJS_AGENT_STATE_DIR` moves `$TMPDIR/acjs-agent`):
- `feed.jsonl` (or `$ACJS_STREAM_FEED`): the overlay's event feed, one JSON object per line, `v: 1`, `t` epoch ms,
  `type`, `char` = profile. The shapes are in `tools/stream/feed-types.ts` (owned by the overlay, `tools/stream/overlay-server.ts`):
  **Deaths are only here** (`"type":"death"`, with `text` and `killer`): the page logs `<profile>.log` never carry the
  death line, so a watcher grepping them for "You have died" sees nothing (2026-10-17: six deaths in one segment went
  unseen that way). Watch the feed.
  `node tools/stream/death-watch.mjs [run.out]` does that as a Monitor command: it first replays every death since the
  last one it reported (a stamp file beside the feed), so a death in the gap between one 30-minute watch expiring and
  the next being armed still shows up (two were missed that way on 2026-10-17).
  - `chat`: every line of `<profile>.chat.log`, with a channel (say / tell-in / tell-out / fellowship / general …;
    combat / magic / system by wording, since the log keeps no chat type). A line between cast members is written
    once, from the speaker's log. A character's own spell words ("You say, "Zojak Quaguz"", which retail prints as
    speech) are `magic`, which the overlay's chat panel leaves out: an incantation-shaped say (two or three
    capitalised words) within 5 s of that character's "Casting …" line, or one already seen that way
    (`isIncantation`). Real /say speech stays `say`.
  - `narration`: the player's own text between tool calls, as one short line (`narrationLine`: at most 240
    characters, cut at a sentence; line breaks flattened). A block with markdown headings, lists or tables, or a long
    multi-paragraph one, is not narration: the end-of-segment report went to the ticker whole in the second rehearsal
    (2026-10-13). The report goes to `reports/` only.
  - `tool`: each CLI call, summarized, with object ids turned into the names observe printed
    ("casts Flame Bolt III at Drudge Servant (repeat)").
  - `segment-start` / `segment-end`, `session-start`.
  - `death` (the victim line, e.g. "Olthoi Harvester slays you viciously …", killer from ACE's / AC1999's death
    templates in `agent/deathLines.ts`; with no such line, the "You've lost …" or "Your corpse is located at" line;
    one event per death within 15 s), `level-up`. The corpse line comes only outdoors and only when something dropped
    (ACE Creature_Death), so keying on it alone missed all three Olthoi Arcade deaths (2026-10-15).
  - `status` every `statusEverySeconds`.
- `segments.jsonl`, `reports/<profile>-…-seg<N>.md` (each final report), `sessions/<profile>-<day>-seg<N>.jsonl`
  (the raw stream-json), `supervisor.log`.

**Cost (rehearsal 2026-10-13, Opus 5.5, 12-minute segments, two segments per character).** $2.11–6.18 per segment
per character ($14.49 for the four), 86–208 model calls each, 5.5–21.3 M cache-read tokens per segment. Each call
re-reads the whole context, and that re-read was most of the bill:
- The first call was already ~38–41k tokens: Claude Code's prompt and tools, the brief, and ~61 KB of instructions
  that had nothing to do with playing: the repo's CLAUDE.md (36 KB), `~/.claude/CLAUDE.md` (9 KB) and the project's
  auto-memory index (15 KB), plus the auto-memory instructions (~2 KB) and the worktree's git status. The account's
  own CLAUDE.md loads from any directory, so a new directory alone isn't enough.
- The context then grew ~5–10k tokens a minute, to 90–160k by the wrap-up. In Bulwark's 208-call segment: 144 bare
  `wait`s (77 KB of results: a bare wait wakes on every chat line, his partner's spell words included), 17 `observe`s
  (63 KB, 25 objects each), one `help` (14 KB, kept in context for every later call) and two `npm warn` lines (~170
  bytes) on every single result.

Trims (applied):
- The player directory plus `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` (`playerEnv`)
  and `--disable-slash-commands`: about 64 KB less on every call (system prompt + reminders went from ~80.5 KB to
  ~16.5 KB of text, about 16–18k tokens fewer; the brief itself grew 1.3 KB). The first call should drop from ~39k to
  ~21–23k tokens.
- `./ac` instead of `npx tsx tools/ac-agent/cli.ts … profile=…`: no npm warnings and ~40 characters less per call,
  and 0.4 s per call instead of npx's start-up.
- The brief: `./ac help <tool>` instead of the full 14 KB list (the tool names are in the brief), waits with `types=`
  and `chat_match="] <partner> says"` in a fight (with `tell` in types: any tell, or the partner's /f lines),
  `observe max=10`, one /f line instead of three.
- `segment.autoCompactTokens` (100000, the smallest Claude Code accepts; `CLAUDE_CODE_AUTO_COMPACT_WINDOW`): a
  segment's cost otherwise grows with the square of its length, and at 75 minutes the context would reach the
  model's default window.

Replayed over the rehearsal's own 510 calls, the first three trims alone remove ~12 M of its 45 M input tokens (27%);
fewer wake-ups and the compaction cap come on top and are measured at the next rehearsal (`segments.jsonl`). The model
(`model` in cast.json) and its effort (`effort`, null = the account's default, which is `high` here) are Jake's call.

**Status without stealing chat.** `observe` consumes the agent's "chat since your last look", so the overlay never
calls it. The daemon has a read-only `GET /vitals` (`AgentClient.vitals()`, `cli.ts vitals profile=…`). It is not
an agent call, so it doesn't hold off the idle logout. It returns the API's `vitals()`: health / stamina / mana,
level, XP total, to-next and the level's start (the client's XpTable 0x0E000018), coords or cell, task, goal and
dead. It reads only, and `READ_METHODS` lists it.

**The goal line.** The overlay's line under each name is the player's `./ac goal text=…` (the agent API's goal,
carried by `/vitals` into each `status`). Nobody set one in the rehearsal, so the brief now asks for it at the start
and whenever the plan changes, and the wrap-up asks for it again.

**Starting two daemons at once.** The rehearsal's two daemons raced: both `git worktree add`ed the same snapshot (one
died: "could not lock config file … config.worktree"), and both took bridge port 9151, so Bulwark's page ran on
Arcanist's bridge and fell to character select when Arcanist's daemon stopped, mid wrap-up (his "sent" goodbye came
from character select). The daemon now makes its snapshot and starts its bridge and Vite under a state-dir lock
(`tools/ac-agent/stateLock.ts`, `STATE_DIR/daemon-start.lock`, an exclusive mkdir with the owner's pid; a dead or
5-minute-old owner is taken over); a bridge that exits on its port is retried on the next, and a half-made snapshot
is removed and made again. A daemon's shutdown also lets a running agent call finish (up to 10 s) before it logs out,
and `/status` reports `busy` (calls running).

**Public servers (attach).** There the daemon does not log in itself: Jake logs each character in, and the
supervisor attaches. In cast.json a character gets
`"attach": { "endpoint": "http://127.0.0.1:9222", "logoutOnStop": true }` (`"chrome"` opens the agent Chrome).
- **Two characters in one Chrome:** open two tabs at `https://playwebac.com/?agent`, log each account in and enter
  with its character. The supervisor starts each daemon with `attach=<endpoint> character=<name>`
  (`--attach-character`). `pickGameTab` then takes only the tab whose `__acAgent.self()` is that character, so the
  two daemons never share a tab. Until the character is in the world, the daemon waits and the supervisor holds that
  character's segment. If another character enters in a tab, its daemon waits rather than drive the wrong one.
- Each character still needs its own profile.
- Chrome throttles hidden tabs. The page's worker clock keeps a hidden tab playing ("Covered or hidden windows",
  above), but for the stream each tab is best in its own visible window.
- A daemon's `stop` never logs an attached tab out. So when the stream stops (or a character halts) the supervisor
  first calls the game's own `logout` through the API and waits for character select. `logoutOnStop: false` leaves
  the tab logged in.
- On a public server its rules on bots come first.

**Settled by the rehearsal (2026-10-13):** a stream-json message sent mid-turn reaches the player (each wrap-up was
answered with a report within a minute); `total_cost_usd` is reported on this login.

**Not yet settled** (verify live):
- that `Bash(./ac:*)` / `Bash(./world-query:*)` allow every player command under `dontAsk` from the player directory;
- that the first call's size drops as estimated with `CLAUDE_CODE_DISABLE_CLAUDE_MDS` / `CLAUDE_CODE_DISABLE_AUTO_MEMORY`
  (the session transcript under `~/.claude/projects/<player dir>/` shows the `instructions` attachment, or its absence);
- how play holds up across an auto-compaction at 100k (the summary keeps the plan? the next call's size?).

### Good players first (2026-10-14)

Jake, watching the stream: "the mage dies so much lol are they upgrading their gear". Claude Arcanist (level 19, ~83
HP) died three times that day (Banderling Striker, Mud Golem, one unattributed), Bulwark none. Read through `gear`:
hands EMPTY, legs clothing only, the cloak slot EMPTY with a Chevron Cloak in his pack, a Pathwarden Helm in the
pack, and no worn armor appraised. The brief's Gear paragraph and observe's `gear:` line were there, and in the whole
segment neither player called gear, appraise, equip or buy: they act on what's in front of them, chiefly the
segment's opening message. Then Jake: "gear, stats, buffs, and useables (heal kits, potions) are always paramount to
survival. adventuring in missing/low-level gear is a death wish", and "i want to optimize for good players over
entertainment; entertainment follows". The brief's stream pressure had been overriding what Claude already knows about
playing well: "Earlier sessions lost hours to … long shopping and buffing stops" and the dead-air framing pushed speed
over preparation. Last, the pair should talk like two friends playing AC, not role-players.

What changed:
- **Where the last segment's time went** (`tools/stream/own-time.ts`, 2026-10-16): right under the readiness block,
  from the character's previous segment (segments.jsonl + its sessions/ stream-json + the feed's status and chat
  lines), one short line each, each left out when its data isn't there, the whole block absent on a first segment
  (or one that ended over 3 h ago). Facts only, no advice words: Jake wants the players to draw their own
  conclusions (e.g. that a 10-minute walk to the same dungeon every hour is worth a Portal Tie).
  ```
  - last hour: travelling 8 min (1 portal trip), fighting 13 min, buffing 2 min, waiting/idle 37 min; longest trip Holtburg → Mountain Keep (54.7N 32.9E), 8 min, 2nd time today
  - XP per hour: Mountain Keep 747k/h over 48 min (today 747k/h over 1.6 h), Holtburg 0/h over 5 min (today 0/h over 11 min)
  - waiting: 6 min with no monster in sight, 5 min resting (mana)
  - offensive casts refused for no line of fire or out of range: Mountain Keep 20% (10/50)
  - apart from Claude Bulwark (over 30 m, another floor or out of sight): 7 min (different floors 2)
  ```
  Each second gets one kind, first match: fighting (combat chat lines, an attack until it ends, a cast at a
  monster), travelling (walk_to / follow / a portal use / portal space; a walk that answered "in progress" runs
  through its waits until task-done), buffing (casts at yourself or a cast member), shopping, looting/gear, else
  waiting/idle. A trip is travel legs joined across pauses under 60 s with no fight between; it is named by its last
  named walk or portal target (else the place it ended), and moving about inside one place isn't a trip. Places: a
  town within 3 map units, else coordinates; indoors, the portal that led into that landblock. XP per hour: status
  samples' total XP per spot (interior place, or nearest town area). Waiting splits idle seconds into "resting"
  (a vital under half) and "no monster in sight" (the last look listed none, held up to 5 min). Refusals: offensive
  casts by place (indoors by name, else "outdoors"). Apart: the looks' `fellows:` line (over 30 m, 4 m+ up or down,
  or out of sight), each held up to 2 min.
- **The opening message's readiness block** (`readinessBrief` in `tools/stream/prompt.ts`): facts only, a few lines.
  Gear gaps from the daemon's `inventory` read (`gearView`: bare body parts, clothing-only parts, pack items that
  would fill an empty slot including the cloak, worn pieces never appraised), unassigned XP and skill credits from
  the `characterSheet` read, healing kits and health / mana potions in the pack (by name: ACE's Healer weenies are
  "… Healing Kit", "… Health Kit", "Renegade Herbal Kit", "… Healing Tissue"; its restoring potions "Potion of
  Healing", "Healing Tonic", "Mana Potion", "… Elixir", "… Draught"), and every character's deaths (with killers) and
  levels since session-start, tallied from the same chat-log events the feed writes. Both reads are agent-API reads
  (`READ_METHODS`) and don't take the player's chat. Example (Arcanist's 2026-10-14 gear):
  ```
  Your readiness right now (`./ac gear`, `./ac character`, `./ac inventory` for the whole picture):
  - gear: nothing worn: no helm or hat (head), no gloves (hands)
  - gear: clothing only, no armor over it: upper legs, lower legs
  - gear: no jewelry on: neck, wrists
  - gear: in your pack, would fill an empty slot: Pathwarden Helm #80002002 (head); Chevron Cloak #80002001 (cloak)
  - gear: 4 worn pieces with unknown armor level (Studded Leather Coat, Shirt, Pants, Leather Boots): appraise to compare
  - unspent: 612,345 XP
  - skill credits: 2 now; next at level 23 (+1) and 26 (+1)
  - in your pack: 0 healing kits, 0 health potions, 2 mana potions
  - deaths and levels this session: Claude Arcanist: 3 deaths (Banderling Striker, Mud Golem, unknown); Claude Bulwark: 0 deaths
  ```
- **The brief, restructured around playing AC well:** the tool and permission facts; a firm **Readiness is survival**
  rule (no fixable EMPTY or clothing-only slots, XP and credits spent, buffs up, kits and potions carried, "adventuring
  in missing or low-level gear is a death wish"); **Play well together** (find each other, fellowship, stay together,
  buffs, tactics with leave rules, progression, move on when a place stops paying, dungeon jumps), where their own AC
  and RPG knowledge leads and the brief gives the facts that differ; Gear and Mana facts; using the tools well;
  keep playing / remember; and one short **On stream** section near the end (talk in /f like friends playing, the goal
  line, narration welcome, "preparing is good play, not dead air; dead air is standing idle with nothing being done").
  Gone: "On stream (this matters as much as the rules below)", "Variety is the show", the line blaming shopping and
  buffing stops, and the "still picture" dead-air framing.
- **Talk like players, not role-players:** the brief asks for game talk (targets, mana and health, loot, where next),
  shorthand (OOM, brb, gg), natural teasing and the odd real excitement, no theatrical in-character speech, emotes
  only when a real player would. `cast.json` personalities are temperaments now (Arcanist the curious one, a bit
  cocky about damage; Bulwark dry, deadpan, protective, with a grudge list), not characters to perform.
- The readiness rule is mirrored in `.claude/skills/play/SKILL.md` and `tools/ac-agent/hostedGuide.ts`.

### A caster's checklist, in town before every outing (2026-12-24)

Each of these was missed in real play. The figures are ACE's code and world data; a server can differ.

1. **Spell levels, school by school** (Creature, Item, Life, War; Void where the era has it). Compare your *buffed* skill
   with the spell's difficulty and own the highest level you cast reliably of every buff, heal and bolt. The macro casts
   the best spell you **know** whose difficulty plus a margin (SpellDiffExcessThreshold: 25 hunting, 5 buffing) is within
   your buffed skill, so a level III buff beside a level V bolt is a missing scroll, not a setting. Scriveners sell by tier:
   Apprentice I–II, Journeyman III, Scrivener IV, Master V, Grand Master VI. None of them sells VII; those are loot.
2. **All six attributes buffed**, not only Focus and Self: Strength carries, Endurance is health and stamina,
   Coordination and Quickness are defense and run.
3. **Components for your top spells.** Scarabs by spell level: Lead I, Iron II, Copper III, Silver IV, Gold V, Pyreal VI,
   Platinum VII. Most archmages stock Lead to Silver; about a third of them have Gold, Pyreal and Platinum. Count again
   after every death (they can drop) and before leaving town. Never part with your foci.
4. **Recall rather than run.** Tie a portal near where you hunt. Appraise it first: "This portal cannot be recalled nor
   linked to." means no tie will take. The *Lifestone Tie* and *Lifestone Recall* spells keep their own lifestone; where
   you wake after death (and where /ls goes) is the lifestone you last **used**. Set both.
5. **How the town is reached.** Some plateau towns are reached only by portal: find it before running at the cliff
   (Timaru has one at the plateau's base).
6. **Sell on every town visit** (`ac_sell all=true dry_run=true`, then without dry_run). It never offers foci, packs, worn
   items, anything on the shortcut bar, gear you wore this session, or gear not clearly worse than yours.
7. **Burden.** Capacity is 150 x Strength (more with the augmentation) and past 100% you lose run, jump and defense: buff
   or raise Strength, sell, or carry less.
8. **The routine.** VirindiTank-style buffs, recharging and spell choice run only when the profile has its `vtank` block.
   Run `ac_routine action=dryrun` before you trust it, and `pause` it while you walk about in town.
9. **Player killers.** Never leave a PK-flagged character standing in the open: log out. Do it before trouble. For 20 s
   after a PK blow (ACE `pk_timer`) a logout is delayed, and you stand frozen until it goes through.

### Using a combat pet (2026-12-30)

A summoned combat pet (ac_use on the essence) appears in front of you and needs about 3 m clear there. It does not follow you: it attacks the nearest monster within roughly 25 m, then the next, and lasts about 45 s, so summon when monsters are already near. The game sends no message for its hits: ac_observe marks it YOUR PET with how long ago it was summoned and the monster it is on, and that monster's health (select it) shows the damage. Events say when it comes and goes. Cosmetic pets only follow you. A routine summons by itself with Summon Pets on and the essence on its Items tab.

- The line: `#80000abc  <you>'s Spectre  [npc L50]  4.0m ahead (N)  YOUR PET, summoned 12 s ago, on Drudge Skulker #80001234`.
  Another player's reads `somebody else's pet`. Yours is listed past `max` too.
- The age counts from when the client first saw it ("at least" when it was already out). The server never says how long is
  left; ~45 s is general knowledge.
- The monster is read from the pet's server movement (its MoveTo / TurnTo, or what it is stuck to). `no target seen` means
  the client has no such sign, not that the pet is idle for certain.

### Corpse first, never a gear gap (2026-10-17)

Jake: "they also should be prioritizing getting their corpses and never going without gear, even if they have to
replace it". Claude Arcanist died at 18:48:02Z in the Tusker Liberator dungeon (0x5B47, cell 0x5B470172) and lost
"1,780 Pyreals, your Studded Leather Greaves, and your Gloves"; the next segment started at 18:49Z, he said "Skip my
corpse, I've got replacements" and the pair went to L60 Viamontian Footmen and L80 Mercenaries at levels 48 and 46;
he died at 19:18:37Z and Bulwark at 19:19:13Z. What the evidence showed (sessions/{mage,soldier}-2026-10-17-seg1.jsonl,
feed.jsonl, reports/mage-2026-10-17T18-48-28-713Z-seg1.md):
- **The gear rule held; the facts misled him.** The lost greaves and gloves were spares in his pack (his 17:09Z plan
  listed both as junk to sell); his 18:49Z `gear` showed Platemail Leggings and Leather Gauntlets worn and every body
  part armored (the Baggy Shirt is under a Platemail Breastplate). His own report still said they "need replacing":
  the "You've lost …" line doesn't say which lost items were worn. And every worn piece was "AL ?" (never appraised),
  with Leather Bracers, Gauntlets and Boots at level 48: low-level gear nobody measured.
- **The death and its corpse were missing from the opening.** The supervisor restarted at 18:48:45Z (a new session),
  so the session tally was empty, and the page's own death log starts empty on every reload. Nothing said where the
  corpse was or when it would rot.
- **No prompt pushed him past preparation.** The brief and supervisor messages were checked for "keep moving" or
  dead-air pressure: none left (the 2026-10-14 pass removed it). Rule 4's "if buffing stalls … pull anyway with kits
  and potions" is the 2026-10-14 fix for a tank stuck 4 minutes waiting on buffs and was kept. The deaths came from
  monsters 12 to 32 levels above them, against rule 5's ±3.

What changed:
- **Brief** (Readiness): "After a death, your corpse comes first: go back for it together, buffed, before anything
  else … If it can't be reached safely or has rotted, replace what you wore before you hunt again: never hunt with a
  gear gap"; rule 5's "after a death" line points there. The play skill and the hosted guide say the same.
- **Opening** (`tools/stream/corpses.ts`, carried by the supervisor's `ownTime` read, `own-time.ts loadOwnTime`, so
  supervisor.ts is unchanged): one line per corpse from the feed (which outlives restarts): the death's time and
  killer, where (outdoors the server's "Your corpse is located at" spot; inside the landblock and cell, a walk_to
  target), what's on it (the loss line's items; the pyreals are destroyed, not on it), and "rots at about HH:MM, N
  from now" or "ROTTED at … what was on it is gone, so replace any of it you wore". A corpse you opened is said for
  10 min, then counted as fetched; a coins-only death leaves none. Readiness adds "- gear: armor on every body part"
  when no part is bare or clothing-only, and "- gear: no jewelry on: neck, wrists".
- **Observe and `gear`** (AgentApi `corpsesLine`, also the page's `corpses` read): `your corpses: from your death 1
  min ago (Tusker Liberator) inside landblock 0x5B47, cell 0x5B470172: Studded Leather Greaves, Gloves (all from your
  pack, none worn); rots in about 4 h`, with "(in view now)", "GONE … (left your view: looted empty, or rotted)" or
  "ROTTED … ago". Which lost items were worn comes from the inventory at the death state (ACE Player_Death.Die sends
  Health 0 at once and makes the corpse after the death animation). Kept in browser storage per character
  (`acAgent.corpses.<name>`), so a reload keeps it. `gear` starts with a `gaps:` line naming each gap and ends with the
  corpses line.
- **Decay source:** ACE `Corpse.RecalculateDecayTime` (reference/ACE/Source/ACE.Server/WorldObjects/Corpse.cs:103-110):
  max(3600 s, level × 300 s) with items, `EmptyDecayTime` 15 s without. `corpse_destroy_pyreals` (PropertyManager.cs:547,
  default true) is 1 on our local server's `ace_shard.config_properties_boolean` (checked 2026-10-17), so dropped coins
  are destroyed (Player_Death.cs:569). AC1999: `CORPSE_PLAYER_SECONDS_PER_LEVEL` 300 × level (reference/ac1999
  Server/Source/Player.cpp:40, 1392), with no one-hour floor: the same from level 12 up.
- **Skill credits ahead and a standing goal** (Jake, 2026-10-14: "lets just get the credits ASAP no temple"). The
  readiness block's credit line names the next two levels that grant credits. They come from the era's own XpTable
  `characterLevelSkillCreditList` (portal 0x0E000018; ACE `Player_Xp` adds `list[newLevel]` on each level-up). The
  client already loads it for the raise costs (`setRaiseCallbacks` → `levelSkillCredits`), and the character sheet
  prints a `Next skill credits: level 23 (+1), level 26 (+1)` line that `readinessBrief` reads. End of retail grants
  one credit at levels 2–10, 12, 14, 16, 18, 20, 23, 26, 29, 32, 35, 40 … 275. AC1999's table differs and comes
  through the same path. A character's `goal` in `cast.json` is a standing plan in every segment's opening ("The
  plan for now: …"), where `startNotes` shows in the first segment only. Arcanist's: Item Enchantment (8 credits,
  EoL SkillTable) as soon as the credits arrive, so efficient XP to level 26, and no Temple of Forgetfulness.
  Bulwark's: help him level efficiently.
- **Mana for casters** (Jake: "the mage should rely on stamina to mana most of the time"): the brief's Mana facts make
  Stamina to Mana Self the routine source, cast between fights since stamina refills fast. Mana Conversion lowers
  costs, and potions are for emergencies mid-fight.
- **Spells you could have** (Jake 2026-10-15: "is arcanist using item magic? armor doesnt seem buffed"). Arcanist had
  trained Item Enchantment (166) and knew no Item Enchantment spell: training a school teaches nothing, its spells
  come from scrolls bought at a mage shop or archmage and read (`use`), and he never bought one. The readiness block
  now has a `spells:` line per trained or specialized magic school with a gap (`tools/stream/spellGaps.ts`): the
  known spells come from the agent API's `spells` read (`READ_METHODS`, like `inventory`), the schools and effective
  skills from the sheet's Specialized / Trained lines, and the staple families (Item: Impenetrability, the Banes, the
  weapon auras; Life: Heal, Revitalize, Stamina to Mana, Armor, the Protections; Creature: the attribute buffs,
  Invulnerability, Impregnability, Magic Resistance; War: the bolts; Void: Nether Bolt / Streak / Arc and the
  curses) are kept to the ones the era's DAT SpellTable has and named as it names them ("Aura of Blood Drinker" at
  end of retail; `ACJS_PORTAL_DAT` for another era). The learnable level is ACE `CanReadScroll` (power ≤ skill + 50,
  levels I–VI). A school missing nothing and with every staple at that level gets no line. Arcanist's, with the EoL
  table:
  ```
  - spells: Item Enchantment trained (166) but no Item Enchantment spells known: buy and read scrolls at a mage shop (Impenetrability, the Banes, Aura of Blood Drinker, Aura of Swift Killer…; you can learn up to level V)
  ```
- **Your own buffs: Self, not Other** (Jake 2026-10-18: "why is arcanist using level 1 spells"). His routine cast
  Strength, Quickness and Coordination Self I, Aura of Defender Self I and Impregnability Self I, the highest Self he
  knew, while he knew their Other versions at III–V for Bulwark; the spells line above counts a family by its best
  level of either, so it said nothing. `selfBuffGaps` / `selfBuffLine` (`spellGaps.ts`) compare each known Self buff
  with the highest Self level the school's skill can read (each level's power from the era's SpellTable, the same
  CanReadScroll rule), and say the Other levels apart. The scrolls come from this era's world DB by spell id
  (a scroll's PropertyDataId 28: `shopScrollOfferSql`, `world-query.ts scrollShops`; the names vary: "Scroll of Self
  Strength V" beside "Scroll of Quickness Self V"), the highest level sold and the next one below, each from the
  seller nearest the character's map coordinates (the daemon's vitals; in a dungeon, the vendor with the most
  places and its towns). A character with no magic school is told it casts none. Example (EoL world DB, 2026-10-18):
  ```
  - your own buffs: Aura of Defender is at Self I, though you can learn up to Self VI (your Item Enchantment 256); Coordination, Impregnability, Quickness and Strength are at Self I, though you can learn up to Self VI (your Creature Enchantment 256); you know Other V of Aura of Defender, Quickness and Strength, Other IV of Coordination and Other III of Impregnability, which go on someone else (Claude Bulwark), not on you
  - Self VI scrolls: Aura of Defender Self VI, 50,000 pyreals, from Grand Master Scrivener of Item Magic at 68.7N, 21.5W indoors (Stonehold), the nearest, 61.3 NW of you; Scroll of Coordination Self VI, …, 50,000 pyreals each, from Grand Master Scrivener of Creature Magic at 68.7N, 21.5W indoors (Stonehold), …
  - Self V scrolls: Aura of Defender Self V, 10,000 pyreals, from Master Scrivener of Item Magic at 8.0S, 73.1E indoors (Dryreach), the nearest, 63.6 SE of you; …
  ```
- **Money: coins and trade notes** (Jake 2026-10-18: "do they not have trade notes? why are they so broke"). Bulwark
  carried ~405,000 in notes and Arcanist a 10,000 note while observe showed coins alone. Observe's header, the
  `character` sheet's `Money:` line and the opening's `money:` line now add the notes (`format.ts tradeNotesOf`: rows
  of ItemType PromissoryNote 0x40000 in every pack, by Value, never by name; a stack's Value is units × face value),
  and the opening adds `fellowship money: you N, <partner> M` from the partner's own inventory read (left out when
  unreadable). What ACE does, said in the line: a vendor takes only coins as payment (Vendor.BuyItems_ValidateTransaction
  checks CoinValue, the Coin stacks, or the vendor's AlternateCurrency), buys a note at its face value (GetBuyCost rate
  1.0; 1,107 of the EoL world's 1,179 vendors buy PromissoryNote) and sells one at 115%; every Trade Note weenie is
  Bonded (33 = 1), which CalculateDeathItems leaves out, so notes are kept on death while half the coins drop above
  level 5. So a vendor does not give change for a note: sell the note first.
  ```
  - money: 2,350 in coins + 405,000 in trade notes (112 notes) = 407,350 (half your coins are lost if you die, notes are kept; vendors take only coins as payment: sell a note to a vendor (most buy them) for its face value in coins)
  - fellowship money: you 407,350 (2,350 in coins + 405,000 in notes), Claude Arcanist 11,150 (1,150 in coins + 10,000 in notes)
  ```

### Fights run under a routine (2026-10-17)

Jake, agreeing the design of "Cut dead air: routines fight, Claude decides and talks": routines do the moment-to-moment
fighting. On 2026-10-17 the pair made no routine call in ~21,500 tool calls and died 16 times; in the last two deaths
each model decision took 4–7 s while three monsters did ~10 health a second, and `attack` / `cast repeat=true` never
heal and hand control back on danger. The brief only listed a routine beside those two. Now:
- **Ready hunts and supervising (2026-12-24):** `ac_routine action=run preset=melee-hunt|archer-hunt|mage-hunt|auto` hunts
  from where the character stands, fitted to what it holds (a shield or second weapon stays on), nothing stored;
  `ac_routines action=example preset=…` prints one to edit. `action=watch` sleeps until something needs a decision (death,
  `supplies-low`, `gear`, `pack-full`, `level-up`, a tell, a dialog, `routine` stopped / stuck / not attacking, blows for 0, the player
  taking control), then says why with the status. The `supplies:` line (`agent/supplies.ts`) counts what this way of
  fighting uses: components, ammunition, kits, drinks.
  Components are counted on every server that has not said it charges none: ACE says nothing when it does charge them
  (`PlayerState.spellComponentsSaid`, 2026-12-26). LOW is VTank's 20 casts (4 at most, whatever the rate), under
  10 minutes at the rate of use, or fewer than one pass of the running profile's buffs takes. A routine that can pay for
  no attack and no heal with monsters on it sends one `supplies-low` that wakes every wait, as critical health does; it is
  said again only after the components were back.
  A macro that takes a weaker spell for want of a component says so once, in the log and as one `supplies-low`: "your
  routine "Mage" is casting Force Bolt V instead of Force Bolt VI: out of Pyreal Scarab (none left, Force Bolt VI needs 1)"
  ("using <item> instead of", "going without" when nothing replaces it). It is said again once the component was back and
  ran out again, or in a new run. The plain `OUT OF` line, and the refusal's, wait 6 s for this one and give way to it.
  Few casts left are named with LOW ("at least 3 casts": a component burns by chance, at most once for each time the
  formula names it). `ac_cast` never lowers the level for components: it is refused and names what is short.
- **Each player has a ready profile**, `tools/stream/routines/<profile>.json` (`mage.json` "Arcanist fights",
  `soldier.json` "Bulwark fights"), which `preparePlayerDir` copies into the player's directory as `routine.json`.
  `./ac routine action=run file=routine.json` starts it in one call (nothing stored; `ac_routine file=` validates it as
  a stored profile would be), `set="Recharge-Norm-HitP=75,AttackDistance=20"` changes settings for that run, and
  `Read routine.json` shows them. Both are the VirindiTank-style macro (`macro: true`, a `<DEFAULT>` Monsters row on
  Attack, no rules): the macro's recharge (`rechargePlan.ts`: Heal at / Restam at / Get Mana at, Heal others at), buffs
  (Arcanist only, recast under 120 s left) and combat (best war bolt for the monster's weakness; the wielded weapon).
  Arcanist: Monster Range 25 m, heal 70% (top-off 90%), Heal Other on a fellow at 60%, Stamina to Mana at 40%, a
  Follow route on Bulwark (8 m) when idle. Bulwark: Monster Range 12 m, a kit at 55% (MinimumHealKitSuccessChance 60),
  a stamina elixir or potion at 20%, no buffing, no route.
- **Beyond VTank, for this pair** (`beyondVtank.ts` `BEYOND_MACRO_DEFAULTS`; settings beside VTank's, any case):
  `OnlyEngaged` (off by default, on in both profiles: no fights of its own; what is on or coming at you or a fellow in
  view, plus the monster you last attacked or cast at by hand), `ProtectFellows` (off; on in both: what is on a fellow
  is fought first after a TargetLock pick, out to `ProtectFellowsDistance` 30 m past Monster Range, and a swing at
  another breaks off when one gets on a fellow) and `SkipUnreachableMonsters` (on by default: hand to hand, a monster
  a storey up or down indoors, or AIMED AT YOU BUT NOT REACHING YOU with no doorway route known to it, is no target; a
  stuck chaser indoors that the doorway route reaches is fought unless the melee chase bar below refuses the walk there,
  2026-10-19; a bolt still goes where its line is open, which UseProjectileAwareness and the cast's own refusal decide,
  and observe says of a stuck chaser which fellow in view has a line of fire to it).
- **Hand-over** (`RoutineEngine.handOver`): every surface command that moves, fights, uses or trades (`HAND_COMMANDS` in
  `AgentApi.surface`) holds a running routine while it runs and `HAND_GRACE_MS` (3 s) after, then it carries on by
  itself; `routine` status says "holding: you took over (…)". So the player pulls with `attack`, loots, rebuffs the
  partner or walks without pausing it; `routine action=stop` before running away, resting or travelling.
- **Engine fixes found checking this pair's case:** the macro's swing wait (10 s) now ends in half-second slices when
  health or stamina is under its Recharge-Norm mark (the vitals-low event wakes only at 60%, so a 70% heal mark waited
  out the swing), when a monster gets on a fellow, or on a hand-over; a recharge between swings sends the attack order
  afresh. A rules profile's `attack-nearest` no longer holds the whole fight (up to 2 minutes) with no rule checked: a
  rule above it that fires (the example's "Low health") breaks it off. A Follow route indoors walks to the leader by the
  doorway route rather than along flat trail corners (a corner past the leader's drop in Mountain Keep was walked on the
  floor above).
- **What a routine still can't do here:** choose pulls or targets by plan, decide to leave, buff the partner (VTank
  buffs only you; Arcanist casts Bulwark's by hand), loot (looting is off in both profiles), or reach what has no way to
  it. The brief says so, and the players use `attack` / `cast repeat=true` by hand only for a one-off target or one of
  those, saying which. Tests: `tests/verify-stream-routines-default-2026-10-17.ts`.
- **First live hour (2026-10-17 23:33Z–00:34Z, Mountain Keep, Dread Mu-miyahs), fixed 2026-10-18**
  (`tests/verify-routine-live-2026-10-18.ts`):
  - *Weak bolt.* VTank's Auto takes the first element of the monster's damage list it can bolt at all; a Dread takes acid
    and fire alike (×1, acid first), so with War Magic ~216 (vitae; Flame Bolt V needs 200 + SpellDiffExcessThreshold-Hunt
    25) the macro cast Acid Stream I (16-31), her only acid bolt, over Flame Bolt IV (52-105). Now (beyond VTank,
    `WeighBoltsByDamage`, on) a caster takes the element whose best castable bolt does the most: the bolt's damage from
    the era's own spell-table description times the monster's Resist* multiplier, which the monster tables now carry
    (`tools/build-monster-tables.ts`, a 6th field). Flame Bolt V once War Magic reaches 225.
  - *"Buffs not recast", "0 rebuffs".* The Pumpkin Buffer's 90-minute Incantations of Acid / Bludgeoning / Piercing
    Protection Other were on her: same spell-table category, stronger, so the buff plan rightly cast nothing when her
    Self III ones ran out. But observe's "buffs you know that aren't up" went by name and listed them, and the run's
    rebuff count counted only a rules profile's buff sets. Both fixed (category check; the macro's landed buffs count).
  - *Follow dropped on floor changes.* The routine's Follow had no raw `lost` read; it stood still because `nearby`
    leaves out a fellow in a dungeon room yours can't see that the server hasn't placed for 5 s, and it never asked
    `fellowLastSeen`. It now walks to where they were last placed by the doorway route, as plain follow and walk_to do.
  - *Bulwark's elixir never landed.* The recharge used the elixir "with" himself mid-swing: the client refuses any use
    during a swing ("You cannot move or use an item while attacking") and ACE refuses a use-with-target of an item with
    no TargetType ("Cannot use the Stamina Elixir with the Claude Bulwark"). `AgentApi.useCarried` breaks the swing off,
    waits it out, uses a potion / elixir / food plainly (a kit on you), waits out the drink, and the macro attacks
    afresh. The macro's mana stones and dispel items and a rule's `use-item` go through it too.
  - *stay_with left her a floor below.* Its leash measured straight distance (~6 m across, 12 m down). A fellow left below
    on the floor a climbing walk set off from now counts by the doorways (`floorRoute`), and is behind wherever they
    stand; a fellow above after a drop is left to the drop's edge wait. A route with no way for them at all still waits
    (past the leash) and the walk's answer names their floor, rather than walking on.

- **Second live hour (2026-10-18 01:35–02:41Z), fixed 2026-10-18** (`tests/verify-stream-reports-2026-10-18-0238.ts`):
  - *Buff levels.* The macro casts the best level whose power + SpellDiffExcessThreshold-Buff is within your buffed skill;
    under vitae that can be below a level you cast by hand, and the log now says so (`levelNote`). Item buffs you cast by
    hand count as up for it (`AgentApi.gearSpellLeftOn`): it had cast Impenetrability V over a hand-cast VI.
  - *No stamina top-off.* Both profiles have Recharge-NoTarg-Stam 1: no elixir is spent above the Restam mark (20% /
    25%); stamina regenerates between fights. The same drink is not sent again within 5 s if the last one raised nothing.
  - *Lost targets.* A walk after a monster out of sight gives up after 15 s, or 25 m from a fellow (`lostChaseGiveUp`);
    a walk_to hint is given only when the doorway route gets there (`noWalkTo`: a locked door is named).

- **Third live hour (2026-10-18 02:41–03:43Z), fixed 2026-10-18** (`tests/verify-stream-reports-2026-10-18-0343.ts`):
  - *Routine supplies.* The segment opening's readiness block has a `- routine supplies (routine.json): …` line: each
    vital the profile's recharge restores from its Consumables list, with what you carry of those exact names (the
    macro matches them by name: a "Potion of Healing" is no listed "Health Potion"), an empty one first ("Stamina
    Elixir, Stamina Potion or Stamina Tincture: NONE carried (your routine drinks one at 20% stamina)"). Observe says
    the missing ones while a routine runs (`macro/routineSupplies.ts`). Bulwark ran out mid-hunt unwarned.
  - *stay_with over a gap.* A stay_with walk waits at the take-off of a route leap while the fellow is more than 6 m
    behind on that floor, then jumps once they are beside it (a leap can be one way, and they jump it after you); a
    later wait for them names the gap. A take-off search that finds none for a leap your own jump made this session no
    longer leaves it out of your routes for 30 min (`leapsMade`), and a route leap's take-off search that finds none is
    laid again from a step aside first (`LEAP_REGRID`: its grid is laid from where you stand).
  - *Melee chases.* SkipUnreachableMonsters (melee, indoors) also leaves alone a monster the doorway route reaches only
    the long way round (more than twice the straight distance and 10 m over it), by no route, a storey off, or by a
    run-up leaving a fellow over 15 m behind (`AgentApi.meleeChaseBar`), said in the routine log; a run-up stops when
    its target goes so, and that monster is no target for 15 s unless it hits you. The one you picked is yours.
  - *Vendors.* `buy` and `sell` take `vendor=` (target= with item=/items= is the vendor): its window is opened first
    (the use walks there), and with no window open the one vendor within 12 m opens by itself (`vendorReady`); `buy`
    takes items= (a name listed n times is n of it) and count=. A walk's doorway left out as "something stands in it"
    comes back into the route once the body stands at it (the Pawn Shopkeep walk had stalled 0.9 m from one).
    A goal within 12 m whose reach the straight line gets to is walked to straight, the doorway route dropped, when the
    next doorway is one no walk gets into (`GOAL_PAST_DOORWAY_M`): the Tufa Archmage stands 1 m past the doorway into
    his cell (0x7C73011B), and a use stood 45 s at 6.7 m searching for it (2026-10-18).
    Observe's pack slots count what is in each pack: worn items are in none (`agent/packCounts.ts`; "main pack 108/102
    FULL" was 89 pack items and 19 worn). A routine held by your own walk_to or follow still recasts a buff under
    RebuffTimeRemainingSeconds between your steps (`RoutineEngine.buffWhileYouWalk`); an attack, cast or use of yours
    still holds it outright.
    items= splits between names only, never inside parentheses or quotes nor at a thousands comma
    (`items="Trade Note (1,000), Mana Stone"`: `tools.ts splitNameList`), and amount= (count=, quantity=) beside
    items= counts its one name (`buy items="Stamina Elixir" amount=6` is six); with several names it is refused.
    give takes count= / quantity= for amount= too (2026-10-18).
  - *2026-10-18 10:21Z segment.* A walk's task line in observe ends "(420 m N to go)", the straight distance and way
    to the goal, so a doorway route out through the next room (the pawn shop leaves by the gaming hall) isn't read
    as a wrong turn. A walk's jump search keeps clear of NPC bodies (their 0.48 m spheres and yours), as it did of
    portals: a hop planned through the Holtburg scriveners' Apprentice of Creature Magic landed back on its take-off
    until the walk "went round in circles". A use's walk that runs out of time says where it set off from and the
    floor ("stopped 116.1 m away; … (straight-line; it was 300 m off when the walk set off)"). The daemon restores the
    agent memory (seen kinds such as the Pumpkin Buffer, places) into its own game origin whatever port Vite took, and
    a save merges with the file rather than replacing it (`pageStorage.ts`).
  - *Multi-slot armor.* `equip` of a piece worn over two or more others takes each off first, one at a time (the
    double-click frees only one, ACE then refuses); a refusal names what came off on the way. The paperdoll was right.
  - *Retail, said:* a mana stone on one item gives it only what it lacks and the rest goes with the stone (ACE
    ManaStone.HandleActionUseOnTarget); used on yourself it is shared among every worn item needing mana, and `use_on`
    says so when another worn piece is still out. The Holtburg Healer buys only Misc and trade notes
    (MerchandiseItemTypes 262272); the "Peddler refused" sales went to the Healer's window still open.
  - *Wielded caster (2026-10-18 06:15Z).* The macro reads the weapon in your hand by its numbers (`macro/wieldedWeapon.ts`:
    EquipMask Held / MeleeWeapon / MissileWeapon / TwoHanded, ItemType Caster / MissileWeapon / MeleeWeapon). The
    page's worn rows had `slot: 'Held'` and no `type` label (main.ts now adds it), and the old text test found no weapon
    in a mage's hand, so "Arcanist fights" never wanted Aura of Hermetic Link / Spirit Drinker Self and let them expire.
    Fakes for worn gear should copy the page's row shape (slot names, mask, itemType), not invent a `type`.
  - *Portal cooldown.* A use of a portal within 3.5 s of arriving from one waits that out first (ACE Portal
    minTimeSinceLastPortal, counted from OnTeleportComplete), and a portal's WeenieError refusal since the use began (the
    walk-in's touch included) is the use's answer, with how long until it takes you; a spell or swing at you meanwhile
    is no answer. A run-up that goes through a portal ends there ("the run-up went through a portal …"), never with an
    attack answer measured from the far side.
  - *Level picks.* A cast with no level names the higher level it passed over and why ("Invulnerability Self VI is
    higher but 59% to land (your Creature Enchantment 255 against its 250)"), vitae included, as the routine log does.

- **Fourth live hour (2026-10-18 06:16–07:18Z, Aerbax Haven), fixed 2026-10-18**
  (`tests/verify-stream-reports-2026-10-18-0717.ts`):
  - *Untrained skills' buffs.* VTank keeps up only trained skills' buffs, and Arcanist's Melee Defense is untrained (101),
    so the macro never wanted Invulnerability Self; he recast it by hand twice. `mage.json` lists Invulnerability Self IV
    under Extra Buff Spells, and the macro says once in its log which self buffs it won't keep for an untrained skill
    (`planBuffs` `untrained`). An Extra Buff Spells name with no level ("Invulnerability Self") finds its family too.
  - *Buff landing bar* (beyond VTank, `BuffMinLandChance`, default 75): a buff level under 75% to land (the fizzle curve:
    your buffed school skill against its power) gives way to the next level down, as the cast tool's pick does. VTank's
    SpellDiffExcessThreshold-Buff 5 alone let Invulnerability Self VI and Impenetrability VI through at 255 against 250
    (59%). The log names the level passed over, its chance and the bar.
  - *Fight before rebuffing* (beyond VTank, `FightBeforeBuffs`, default 60 s; 0 is VTank's order, 2026-10-18 19:28Z
    reports): VTank casts a due buff above Attack, so "Arcanist fights" cast Invulnerability Self VI and four banes at
    the Aerbax Laboratory portal while two dolls hit him. Now, with a monster you can fight in range on you or coming at
    you (not one stuck behind a wall), a rebuff waits for the fight, up to 60 s of it, and the log says once what waits
    ("buff: waiting for the fight"). When the macro can do nothing in that fight (no line of fire), the rebuff goes in at
    once, and the route is never walked past a due buff. A Force Buff round is never held. Every macro step that ran 0.5 s or more says how
    long it took ("took 1.6 s"): the 2 s cut-off left most self-buff casts (under 2 s each, all landed) without one.
    Since 2026-12-28 it also holds buffs due while your own walk or follow has the routine, each fight has its own 60 s,
    and a bane missing on one newly worn piece counts by the time left on the other pieces (the log names the piece).
  - *Seek a line of fire* (beyond VTank, `SeekLineOfFire`, on; 2026-10-19 15:49Z reports): VTank leaves a monster whose
    bolt line is blocked for the pass and stands, so "Arcanist fights" stood 50 s, saying nothing, with a Dread 4 m off
    running at him behind a wall. Now a caster whose line is blocked to a monster hitting it, running at it or on a
    fellow steps to the nearest spot within 3 m with an open line, else beside the fellow whose place has one
    ("combat: no line of fire to …: stepping 2 m NE of you for one"). With no such spot, or after two steps that opened
    none, the log says so once every 30 s and it waits for the monster to come round.
  - *Refused targets (2026-12-24, `tests/verify-routine-refused-targets-2026-12-24.ts`).* An order refused at one monster
    sends the routine to the next one instead of the same order again. A bolt refused because the last two did nothing
    from here: another monster (that one is back once either of you moves, or after 60 s); with none, a step aside (3 m,
    else 6, else 1.5; away or to a side, else past the monster; never into a wall or off a ledge) and again; with no room, or SeekLineOfFire off, the bolt again from here. Five such bolts running blacklist the
    monster (VTank's own count). A resist, or a damage line up to 2 s late, is a bolt that got there. A cast out of range
    or an attack the client won't start sets the monster aside for 15 s (a cast's: until it is nearer).
  - *A spot where the server kills the bolts (2026-12-28, `tests/verify-routine-dead-bolt-spot-2026-12-28.ts`).* Three bolts
    in a row that did nothing to two or more monsters within 4 m, or two that ended where the server made them (at any
    distance, one monster or several), and the routine steps 3 m aside before the next bolt. `ac_attack` with a wand steps
    for those two as well; a single cast and `ac_cast repeat` say which way to step.
  - *A dead spot with no room for a step (2026-12-30, BUG.dead-spot-no-room-walk-out).* With every step refused or found
    shut, a routine with no position held (navigation on or off) walks to open floor 5 to 20 m off and fights from there: back
    the way it came, else the middle of a room about it, on the same floor, by a way with no drop, leap or locked door,
    clear of portals, floors that hurt, sleeping monsters and spots found dead in the last 5 minutes. A Follow route's
    leash bounds it. Three such walks with no bolt landing, then it casts on from where it stands.
  - *A monster on another floor, or one that never comes round the wall.* After 15 s with no line, and with navigation
    on, the routine walks to it by the doorways as `ac_walk_to line=true` does (60 m of way at most, no drops, two tries
    of 30 s; it breaks off for health under the heal mark or another attacker). Then it leaves the monster alone, and it
    no longer holds up loot; the moment a line opens it is fought.
  - *`GuardWalkDistance`: a caster on guard may fetch its line (2026-12-31, off by default).* With navigation off the
    routine never makes that walk. Set `GuardWalkDistance` to metres of way (20, say: round a dividing wall was 17; 60 at most) and indoors it may,
    to a monster hitting, casting at or coming for it that it has had no line to for 10 s, with nothing else to fight. It walks back
    to where it stood once nothing is left to fight or loot ("back to the place it guards" in the log). Not with a bow or
    a sword, on a held position or under the heal mark; one walk a minute at one monster, two at most with no line
    opened. A walk or a stop of your own drops the walk back. Two spots in one
    dungeon cell have no doorway way between them (a big room is usually several cells, walls included).
  - *"You're too busy!" after a kit.* The kit landed; the attack task re-sent its attack during the bandaging and ACE
    refused that (Player_Melee: IsBusy). The attack task now sends no request while the client is busy with a use (its
    busy count, released by the server's UseDone). A `use` of a healing kit with no target goes on you (use-with-target
    on yourself): the plain use armed target mode and the routine's next selection took it ("You can't heal that!"). A
    plain `use` of any other carried item that is used ON something (a mana stone, a key, a tool) is refused with the
    use_on to make.
  - *Bolt cadence.* The routine log stamped each step when it ended, so a bolt's line (its whole ~3.5 s cast, to the
    server's UseDone) came 4–9 s after "turning to face" and read as a wait. Steps are now stamped when they begin, with
    how long they ran when that was 2 s or more. A bolt with no damage line was waited on the full 8 s; once the client
    is free again after the words, 1.5 s more is waited (`BOLT_FLIGHT_WAIT_MS`).
  - *stay_with "out of sight".* Bulwark had logged out 0.1 s before; the stop now says "X left your fellowship N s ago
    (logged out, or quit it)" when the server's line came.
  - *Packs.* With your routine covering the walk, a pack counts only monsters not 10+ levels under you (or whose spells
    or hits hurt); 6+ coming at once still stop it. Marionettes L26–35 no longer stop a L48's walks.
  - *Mana stones.* Inventory says each stone's charge (its appraisal's ItemCurMana, else its glow: UiEffects Magical; no
    glow is EMPTY, and since 2026-12-27 a change of glow drops the old appraisal's figure, BUG.agent-mana-stone-state),
    and an empty stone on something you WEAR is refused, since the server would drain and destroy it. Looted gems hold
    item mana too: a gem worth about 1,000 charges an empty stone without giving up a piece of gear. Inventory also says
    how an empty one is charged (ACE ManaStone: used on an item with mana it drains Efficiency × that mana and
    destroys the item). The gear-out-of-mana line names your stones, and an empty stone's "That item doesn't have enough
    Mana." is explained.
  - *Gear whose spells are off* (BUG.agent-gear-spells-off-unsaid, 2027-01-01). A server turns an emptied item's spells
    off, and a refill does not turn them back on: only a wield does (ACE, GDL / GDLE and AC1999; ClassicACE's CustomDM
    does it by itself and says so, and then no re-wield is advised). It is read from the item, not only from the "is out
    of Mana." line: a worn item with a mana pool whose own spells are neither on it nor on you, twice, the second time on
    a newer appraisal (`agent/gearSpells.ts`, `AgentApi.gearSpellsWatch`). Observe then says "gear with its spells OFF,
    though it has mana: …: ac_unequip, then ac_equip", Inventory marks the row, one `gear` event is pushed, and a stone
    used on yourself ends with the worn pieces still off. The macro refills but never re-wears: it logs the pieces once.
    Nothing is said where it can't be told: a proc or cast-on-use spell, no mana pool, a stronger spell of the same kind
    over it, a failed appraisal, the same cantrip on two worn pieces, an item spell on jewelry, or AC1999 (its appraisals
    name spells without ids; there only the server's line counts). On AC1999 a stone used on yourself does nothing, so it
    is refused with that, and the macro uses it on the low item.
  - *Lowered maximum vitals.* Observe names the debuff behind each (Feeblemind: Self → Maximum Mana; Frailty: Endurance →
    Maximum Health and Stamina; "Decreases maximum health by N"), from the spell table and the DAT's vital formulas.
  - *The fellow leash.* attack's refusal past 12 m says the rule: a melee run-up past 12 m goes only when every fellow
    beside you stays within 15 m of you there; far=true lifts it. Since 2026-10-19 a fellow who has kept up with you
    as you moved lately (every 10 m you move: within 12 m of you on your floor, having moved half as far;
    `AgentApi.noteFollowers`, `followsYou`) counts as coming along, by hand and in the routine's chase bar: Arcanist's
    routine Follow keeps her within 8 m, and the leash refused Bulwark's 13–20 m pulls with her at his side.

- **Fifth live hour (2026-10-18 07:18–08:20Z, Aerbax Haven), fixed 2026-10-18**
  (`tests/verify-stream-reports-2026-10-18-0819.ts`):
  - *Banes recast 5 minutes in.* Each segment reloads the page, and the gear-cast reckoning (`AgentApi.gearCasts`) and
    the macro's item timers lived in it only, so the first buff look after the 07:18 and 08:20 reloads judged all seven
    Banes missing and recast them on ten pieces ("refreshing" every line). The macro's ledger is in localStorage, but the
    daemon's fresh browser context each launch carried only `acAgent.*` keys (`pageStorage.ts`); it now carries the
    ledger's `acjs.vtank.itemTimers.*` too (`AGENT_STORAGE_PREFIXES`). The agent's reckoning is kept in storage as well
    (`acAgent.gearCasts.<name>`, wall-clock), its expiry lines included, and each buff step's log line says
    what it judged was left (`[judged: 1m29s left on your armor, reckoned from the casts seen]`, or `not on …`). The
    in-page rounds were right (2 min before the 30 min end); observe no longer lists a gear spell that is up as a buff
    "not up".
  - *The next target after a kill.* The target-died note was written at the kill, before the routine's pick a moment
    later, and said "but you are not attacking it: ac_attack …": Bulwark took over by hand 20 times. With a macro routine
    fighting for you it now says the routine picks the next target itself, and read after the pick, which it went for.
    The pick itself (`combatPlan` candidates, beyond VTank): after a kill, one on a fellow (ProtectFellows) first, then
    one hitting you (`hittingYou`), then the client's Auto Target selection; the player's own hand pick first of all.
    Mid-fight the order is unchanged. Where it took another in the logs: a Dark Marionette on Arcanist (ProtectFellows,
    by design), or the same-named twin of the Marionette the note named.
  - *Stuck chasers as a pack:* the hold rule above (it stays held as you walk).
  - *Buffs line.* A buff that landed on you (new, or refreshed) in the last 2 min is listed first, newest first, "just
    landed"; past 16 the rest are named after "+N more" (`formatBuffs`).
- **Sixth live hour (2026-10-18 08:20–09:21Z, Aerbax Haven), fixed 2026-10-18**
  (`tests/verify-stream-reports-2026-10-18-0920.ts`):
  - *`use item=… target=…`.* ac_use's item= is an alias of target=, and with both the alias rule kept target= and dropped
    the item: Bulwark's `use item="Excellent Healing Kit" target="Claude Bulwark"` double-clicked himself ("can't use
    #500000a4 (not known to the client)"). Not a2366cf6's kit rule; that path was never reached. ac_use with item= and
    target= naming different things is now ac_use_on (`useArgsAsUseOn`), and a use of yourself says it is you and how
    to use an item on you.
  - *Item buffs under a stronger one.* The macro reads the server's lines about your gear itself (`VtMacro.noteGearLines`):
    "You cast S on <worn item>" (a hand cast too) times S there; "…, but it is surpassed by X" times X there from that
    line, as at most its full duration (its real cast time is unknown), unless a cast of it seen landing times it
    already; "The spell X on <item> has expired." ends X's record (`ItemBuffLedger.dropSpell`), and what was kept under it
    goes on with its own. Impenetrability V was cast over her hand-cast VI at 08:04, 08:22 and 08:49Z.
  - *"Flame Bane V twice."* The first fizzled (09:17:55Z, WeenieError 0x402); a macro step's log line now says when its
    cast did not take (`RoutineEngine.missedCastNote`: "…: did not take (Your spell fizzled)").
  - *stay_with "going elsewhere".* A fellow waited for counts as going elsewhere only when they are both farther from
    your goal by 10 m AND farther from you than when the wait began: one following you comes by whatever way leads to
    you (Arcanist, 16 m → 7 m behind Bulwark round by the doorways, read "going elsewhere").
  - *Sleepers by the way* (`sleepersWalkOn`). Indoors, a walk your routine covers (running and held for it) goes on past
    monsters asleep and names them, unless 6+ not well below you would wake at once; with no routine (since 2026-10-18
    21:32Z), only 3+ near your level, or 2+ with one 15+ above you, stop it: a monster asleep isn't coming at you, and
    the walk keeps clear of it. A jump's or drop's landing among sleepers still stops it (one way). A chaser 10+ under
    you whose kind did nothing that hurt is walked past with or without a routine; `ac_cast spells="A, B, C"` casts a
    list on one target (when mana is short, Stamina to Mana Self between, only while your stamina makes it worth its cost,
    with Revitalize Self first when that helps; mana is judged by the average cost with your Mana Conversion).
  - *"Worn Goggles".* A name with a word saying which of your items (worn / wielded / equipped, spare / pack / carried,
    my / your) that matched nothing in full finds it among those (`qualifiedItem`), for use, use_on, give and the rest.
  - The kill note's hand-attack invitation while a routine fights for you was reworded in 161577067.

- **Live hour 2026-10-18 12:24–13:25Z (Aerbax Laboratory 0x029E), fixed 2026-10-18**
  (`tests/verify-stream-reports-2026-10-18-1325.ts`):
  - *The portal sentinel (`AgentApi.enforcePortalSentinel`, `portalAvoid.portalStepThreat`).* The fourth time a walk went
    through a portal (dfa53b46, 914c301d, 2994488e before): Arcanist's follow ran a leg ending 4.9 m short of Aerbax
    Haven #7029e002 and, between two looks of the walk, ran on past it into the portal (the body itself 1.4 m from its
    middle). Every movement the agent makes now passes one guard, whatever pressed the keys (walk, follow, a routine's
    Follow / nav, flee, stay_with, a stall's sidestep, `move`, `jump`, a held motion): each look, and each movement key
    the agent presses, the stride the body could run before the next look (the pace times the longest of the last ten
    gaps between looks, with slack for a run) is checked against every portal near it that the task isn't sent into; one
    it would come into turns the run into a walk, or, if a walk's stride reaches it too, lets go of the agent's movement
    keys so the body stands (the walk then plans round, or says the way on passes the portal). Each look it also reports
    the body's place when the server's straight line from the last report would cut a portal's disk. Only keys the agent
    itself holds are touched: a player's own movement never is. Its trace line: `portal sentinel: …; let go of KeyW`.
    `ac_move`'s answer names its stop too ("…; the portal sentinel let go of KeyW 2.2 m from Drudge Hideout #7a9b3000 …";
    BUG.drudge-hideout-portal-stop, 2026-11-06: a bare "forward for 3s" beside a portal was taken for a collision wall).
    Since AGENT.self-is-the-body (2026-12-20) every agent read of its own place is the body this frame
    (`AgentApi.selfNow`): a walk's "arrived (N m from …)", observe's distances and the collision probes' start, so an
    "arrived" and the next look can't disagree by a second's run or by a position the server just forced. A walk INTO
    a portal (`enterPortal`) now goes for the portal's middle, not "0.5 m inside its reach".
    It measures from the body's place this frame (`AgentHost.bodyPosition`, not self(), which is the last position sent
    and stays at a run's start for up to a second), and a portal whose Setup isn't built yet counts the stock portal
    radius 1.92 m (`PORTAL_REACH_UNKNOWN_M`), not 1 m (BUG.agent-sentinel-first-approach, 2026-11-21: the first move
    after a teleloc went through). Its stride also counts the stop link's coast after the key comes up (1.29 m at a run,
    from the human motion table's stop links; a walk's 0.41 m is inside the disk's margin) against the portal's touch: a release at 2.7 m coasted to
    1.85 m and through. It slows a run to a walk only when the RunForward → WalkForward link the walk starts (2.16 m,
    played out even if the key comes up) plus the walk's stop stays out of the touch, else it lets go; and it reads
    RunAsDefaultMovement (`AgentHost.runIsDefault`), so with the option off its walk lets go of Shift.
    Every check is "if the next look lets go": the stride to that look plus the travel a release owes, against the
    touch disk, so the body rests outside it whichever look the release falls on.
  - *stay_with after a portal.* A fellow not placed yet within 30 s of your own arrival is waited for up to 20 s ("isn't
    placed here yet … waiting"), not "out of sight" at once; the fellows line says "not placed here yet (you came
    through a portal N s ago; …)". Bulwark's walk set off while Arcanist was still in portal space.
  - *Fizzles at 98%.* Checked, no fault: ACE rolls `GetMagicSkillChance(Current, Power)`, the same curve as
    `magicSkillChance`; 256 against 200 is 98.05%, and 2 fizzles in the segment's 32 Item Enchantment casts happen ~13%
    of the time.
  - *Leash refusal at a wall-stuck monster.* The attack's leash refusal says when the monster is aimed at you or a fellow
    but stuck (no nearer in AGGRO_STALL_MS), so it won't come to you, and whether a walk (so a far=true run-up) gets to it.

- **Live hour 2026-10-18 13:25–14:27Z (Aerbax Laboratory / Haven), fixed 2026-10-18**
  (`tests/verify-stream-reports-2026-10-18-1426.ts`):
  - *Follow leash* (beyond VTank, `FollowLeash`, 0 by default, 7 in mage.json). VTank fights before it follows, so
    Arcanist's routine bolted a mild chaser on Bulwark from where it stood while Bulwark walked on, and ended 16–28 m
    back. It was not "chasing a bolt line": the macro never walks for a line. A Follow leader farther than Follow
    distance + FollowLeash (15 m), or out of sight in another room, is now followed before buffs and fights. Recharge
    still comes first, and something hitting you is still fought. A caster's close-in for range or a line
    (`castAttack`: `ac_attack`, a rules routine's attack) keeps to the melee fellow leash unless far=true, and never
    goes past a routine's Follow leash.
  - *stay_with and mild hits.* With your routine covering the walk, a stay_with wait goes on through a mild chaser's nicks.
    Only real danger walks on without the fellow: a pack, a caster whose spells hurt, a heavy hitter, or health under
    60% (`stayWithDanger`). With no routine, or flee=true, any hit still does.
  - *Busy.* A cast or use (by hand, or the routine's kit or drink) waits up to 10 s for the one already under way, until
    the server's UseDone (`BUSY_WAIT_MS`), and says so. A hand Heal Other had gone out at the old 4 s cap, 0.4 s before
    the routine's own Heal Other ended ("You're too busy!").
  - *Namesakes out of view.* `walk_to` / `use` by a name that several remembered places in this dungeon share take the
    one a walk reaches, nearest by the doorway route, and the walk's answer says which it took. Before, "Surface" took the
    484 m one across a one-way drop.
  - *Corpses out of sight.* `walk_to` and `loot` by a corpse's id go to where it lies. A corpse doesn't move. Loot opens
    it once it is in view again.

- **Live hour 2026-10-18 14:27–15:30Z (Aerbax Laboratory's doll loop), fixed 2026-10-18**
  (`tests/verify-stream-reports-2026-10-18-1529.ts`):
  - *Follow through portals* (beyond VTank, `FollowThroughPortals`, on by default). The routine's Follow "gave up" when
    Bulwark took the Surface portal 2 m from Arcanist: her client placed him outside the dungeon, so there was no spot to
    walk to ("out of sight; standing still"). When he came back in at the entrance, 622 m off, it walked at that spot 36
    times in 20 s, each "no way on foot" (the pocket half reaches the entrance only by that portal). Now the Follow goes
    through the portal its leader stood beside when the server moved them (placed far off, faster than any run, or in
    another space, or gone from your client), or, with them in another space, through the portal near you that took you
    to their landblock before (`fellowPortal`). A walk to their last placement that finds no way on foot is said once and
    tried again only after 15 s. The drops were never the problem: the Follow takes them.
  - *stay_with holds under real danger.* With the fellow already past the leash behind (or waited for), real danger on
    you (a pack, a caster whose spells hurt, a heavy hitter, health under 60%, or any hit with no routine covering the
    walk) ends the walk there, "stopped … short to hold with X", to fight where they catch up, never on without them.
    flee=true still runs on, naming them.
  - *stay_with waits at the bottom of a drop.* Down a one-way drop, the walk stands at the bottom until the fellow is down
    on that floor too (`STAY_WITH_WAIT_MS`), then walks on. Live, Bulwark landed in the Pristine pocket and walked on
    85 m while Arcanist was still up on the ledge.
  - *No message suggests leaving a fellow.* The stay_with hint says to wait on for them (not "walk on without waiting
    (no stay_with)"); a melee run-up's drop refusal says to go down together with drop=true once they're beside you.
  - *Repeat casts and casters already on you.* From the second cast, one on you from the start stops `cast repeat=true`
    only as real danger: a spell of its kind's that took a tenth of your health, a heavy hit, or far above you. A
    debuffer is named ("cast on through, on you from the start") and cast on through. A new caster still stops it. The
    stop names the spell that hurt.
  - *"stopped N m short"* is the straight line to the goal (it was right: 0x029E0197's floor point is 85 m south of the
    drop's edge). Where the doorway route left is much longer, the answer gives both: "stopped 51.0 m short in a straight
    line (94 m left by the doorway route)".
  - Checked, retail (ACE): Heal Other on a full-health target spends its mana (spent at the cast, the boost clamped
    after). A small Heal Self right after the routine's own heal is the routine's heal landing first.
  - Not the Follow: the final split (15:26:37Z) was Arcanist's own `walk_to 0x029E0122 flee=true`, which ran on through
    the dolls' hits 115 m ahead of Bulwark while her routine was held for it.

- **Live hour 2026-10-19 13:46–14:47Z (Sand Shallow 0x02A0's four-room loop), fixed 2026-10-19**
  (`tests/verify-stream-reports-2026-10-19-1447.ts`):
  - *Slanted splits are walked through* (`cellPath` `CellDoor.slanted`). 4115 portal pairs in 3409 landblocks lean past
    the horizontal test (|normal.z| > 0.7; nearly all the stock corridor piece: n.z −0.86, 3 m tall, its low edge on the
    floor), and were read as ceiling holes: a room beyond one led nowhere. Sand Shallow's doorway south of 0x0140 then
    had only 0x013F's 0.75 m sliver of it (z −15) as a route, and every walk there stood ~60 s searching for a point no
    body stands on ("no way into the doorway … (something stands in it)") before a wide search walked straight through,
    ten times in the hour for both players. A tall split whose low edge is on the lower cell's floor is passable both
    ways now, and its centroid is no route point.
  - *A routine Follow's walk tracks its leader* (`WalkOptions.track`, RoutineEngine's Follow). Indoors the way is planned
    again when the leader goes into another room (or moves 4 m with no leg that gets there), as `follow`'s is; before, the
    walk ran the plan made when it set off, straight at him after he had gone down the ramp, stalled at the wall (or up
    into the alcove 0x0135 at z −15) and fell 20–30 m behind. Replayed on the cell DAT: 26 m behind before, under 15 m now.
  - *The routine's own task, cut off by your command, answers only the routine* (`AgentApi.cancelTask`, `Task.byHand`).
    "walking to Claude Bulwark: interrupted (replaced by walking to Claude Bulwark)" was her routine's Follow walk,
    replaced by her own walk_to (which arrived); the hold had applied.
  - *Stuck chasers by what each can hit.* "Bulwark fights" goes after a stuck chaser indoors that the doorway route
    reaches (`AgentApi.walkReaches`, then the chase bar); observe says of a stuck chaser which fellow in view has a line of
    fire to it (`fellowBoltText`), on yours and on the fellows line. The fellow leash counts a fellow who keeps up with you
    as coming along (above). An HP-tracker set-aside names the likely reason (no line of fire, another floor, out of
    range, bolts into the wall) instead of "ghost monster" when one is known (`TargetTracker.checkHp`, `VtMacro.unhitWhy`).
- **A routine standing under attack, fixed 2026-12-25** (BUG.routine-idle-under-attack,
  `tests/verify-routine-idle-under-attack-2026-12-25.ts`):
  - *What is hitting you is a target.* It is never a ghost, and moving 3 m ends its blacklist for misses.
  - *One list of what the planner leaves out, and why* (`VtMacro.unplanned`, `setAside`, `idleWhy`). The loot gate and the
    idle warning both read it, so they can't disagree with the planner.
  - *Busy, but never attacking* (2026-12-29, `macro/attackStarve.ts`, `tests/verify-routine-attack-starved-2026-12-29.ts`):
    with monsters on you (or a fellow) that the macro would attack, 6 steps running over 10 s, or 3 over 20 s, with no
    attack among them (recharges, a fellow's, buffs, debuffs, weapon or stance changes, refused attacks, anything else)
    are said in the log, the chat and as a `routine` event, at most once a minute: "your routine "Mage" is not attacking.
    No attack in 21 s with 3 monsters on you: 8 recharges. Health 142/200 (71%), mana 60/300 (20%). Restoring health comes
    before attacking while it is under Recharge-Norm-HitP=88 (71% at the last one). Lower that to make room to attack, or
    leave the fight." An attack that goes out, a pause, your own hand and 10 s without such a step start the count again.
    The routine's order is VTank's and unchanged.
  - *The idle warning comes once a stall, not once a run*, with that reason: "stands idle. Combat: <monster> is within
    Monster Range, but <reason> (#id, distance, hitting you)". It is a `routine` event, a chat warning and a History line.
- **Live 2026-10-18 16:27–17:04Z (Aerbax Laboratory, then the Qalaba'r portal ring), fixed 2026-10-18**
  (`tests/verify-stream-live-2026-10-18-1700.ts`):
  - *walk_to a portal that was out of view at the start.* Bulwark's `walk_to "Qalabar Oasis Settlement"` set off 429 m
    away (the portal a remembered place) and stood 3+ minutes 34 m short in the ring: the walk's arrival reach was fixed
    at the start (the default 2 m, no reach, no portal stand-off), while the planner's disk round the goal portal itself,
    once in view, was its 1.92 m reach + 0.8 = 2.72 m, so no point within 2 m of its middle was outside it and every
    search failed. The probe trace showed it: the straight line stopped 2.75 m from the middle (the disk's rim) and went
    through "without the portal / NPC disks". Now the target's reach (and a portal's stand-off) is taken in on every
    look, as soon as the client knows it (in view, its Setup loaded). `use` was unaffected: its walk-in is exempt from
    its own portal's disk. Also: in a ring round the walk's own goal portal (GOAL_PORTAL_RING_M) the other portals are
    kept out of at their touch (the sentinel's disk) rather than the wider clearance; and a straight probe that stops
    within the goal's reach (a disk's rim, a statue's own collision) goes straight there instead of searching for the
    middle. The portal-safety guarantees are unchanged (no walk into a portal it wasn't sent into; the sentinel still
    guards every movement, and a walk sent into a portal is let in).
  - *Heal hints name what you have* (`AgentApi.restoreOptions`). The critical-health stop ("Heal or keep running?"), the
    CRITICAL vitals-low and the EXHAUSTED lines offer Heal Self / Revitalize only when you know it and have the mana for
    a cast; otherwise the best kit and the best potion you carry, each with its count; otherwise that you carry nothing
    for it. Bulwark (no magic) was told to cast Heal Self at 27% with 18 kits and 19 potions in his pack.
  - *Route text says what the way does.* "climbs about 6 m above both ends and comes back down" was said of a way from
    z −6 up to 0 and down to −12; it now reads "climbs about 6 m, then goes down about 12 m (one way: a 6 m drop, and
    6 m by stairs or ramps)" (`AgentApi.routeClimbText`).

### Dead air (measured 2026-10-14)

Dead air is time a viewer watches a character doing nothing visible. Measure every rehearsal the same way:

```bash
npx tsx tools/stream/dead-air.ts $TMPDIR/acjs-agent/stream          # [--logs <dir>] [--top 8] [--min 10] [--json]
```

It classifies every second of each segment from three sources. The session stream-json gives each tool call's start,
end and result. `<profile>.chat.log` gives the character's own swings, casts, damage, speech and portal space, and the
partner's lines. The daemon log's walk trace shows searches that found nothing and stalls; it has timestamps from
2026-10-14 on (`pageLogLine`). Visible classes are fighting, talking and moving. Dead-air classes are stuck, waiting
(inside a `wait`), tools (any other call) and thinking (between calls). The report gives:
- each segment's split, up to the wrap-up and in full;
- the seconds both players were idle at once (what a viewer of both windows sees);
- the idle stretches of 10 s or more with their cause, the player's own words and calls;
- the model's gaps between calls and the time per tool;
- the waits that slept on after the partner spoke.

The tool has two known gaps. A walk that "arrived" counts as moving unless the timed trace shows its failed searches.
A follow beside a leader who stands still also counts as moving.

| | rehearsal 1 (4 × 12 min) | rehearsal 2 (2 × 12 min, after the cost trim) |
|---|---|---|
| visible, per character | 72% (fighting 38, moving 26, talking 9) | 48% (fighting 15, moving 28, talking 6) |
| waiting / thinking / tools / stuck | 11 / 10 / 4 / 3% | 37 / 6 / 4 / 5% |
| both players idle at once | 7% / 6% | 29% |
| waits that slept after the partner spoke | 9 waits, 0:57 | 11 waits, 3:52 |

The causes, in idle stretches of 10 s or more:
- **Waiting for the partner:** 5:09 in rehearsal 2, 2:51 in rehearsal 1. In rehearsal 2 most of it was the fight wait
  `types=…,tell chat_match="] <partner> says"`, which slept through every one of the partner's /f lines (the AND bug,
  fixed in 04639865 after that rehearsal). Bulwark also held the Foundry entry for 4 minutes while Arcanist was stuck
  topside.
- **Waiting for mana:** 3:12 and 1:00. Arcanist began at 25% mana and both stood in town ("let it regen", "meditate").
  On ACE, standing doesn't restore mana faster: `GetStanceMod` changes only health and stamina (sit ×2.5, crouch ×2,
  sleep ×3, combat stance or running ×0.5). AC has no meditation.
- **Stuck walk / portal hand-off:** 3:02 and 1:37. This was the Holtburg pedestal pit to the Mannikin Foundry portal,
  in every entry of both rehearsals: `use` on the portal timed out at 45 s 19 m away, then a walk took 55–105 s. The
  trace shows 6–12 doorway searches that found nothing ("no doorway route … 1 door(s) that would not open left out",
  "no way into the doorway … something stands in it") before "searching wide straight for the goal, jumps and drops
  included" found the way in 16 points.
- **Buffing:** 1:36 in rehearsal 1 (Bulwark standing while being buffed; the caster's casts are visible, so the pair
  was rarely idle).
- **The model's thinking:** a median of 1.6–2.2 s between calls, 6–10% of the time, spread out rather than in long
  gaps. Gaps between pulls were 2–4 s, so a ready-made hunt routine would win little. None was built.

Changes made after this measurement:
- **The brief (`brief.md`):** a "Dead air" paragraph (replaced the same day by "preparing is good play, not dead air":
  see "Good players first") and the mana facts above (regeneration is the same standing or
  walking; mana potions; Mana Boost Self, Stamina to Mana Self, Health to Mana Self, Mana Renewal Self, all in the
  end-of-retail SpellTable). The two "keep `wait` to 30–60 s" lines are gone; rule 4 now says go to the partner rather
  than wait.
- **A 30 s reply for a player's acting calls:** the `./ac` wrapper sets `AC_AGENT_REPLY_S=30` (`PLAYER_REPLY_S`), the
  client sends it as `replyMs`, and the daemon answers a walk, follow, use or cast repeat still running at that point
  with "still in progress" (`replyDeadlineMs`). Waits and reads keep the daemon's 240 s. Before this, a 120 s follow
  held Arcanist beside a leader who had stopped, and `claude -p` pushed it to the background. Another queued Bulwark's
  "/f Belay the Mosswart" for two minutes.
- **`follow`:** when the leader vanishes beside a portal, the reply names the portal, says where it is, and says to
  `ac_use` it. "Last seen" now comes from where the leader last stood in sight; it used to read "23954 m SW" from the
  leader's new dungeon cell.
- **The feed:** a war spell's damage and kill lines ("You burn … for 43 points with Flame Bolt III", "… is incinerated
  by your assault!") are combat, not system. 13 of them reached the overlay's chat in rehearsal 2.

**What the next rehearsal should show:**
- visible time back to at least rehearsal 1's ~70%;
- "both idle at once" under 10%;
- "slept on after the partner spoke" near 0;
- no "waiting for mana" stretches;
- calls blocking more than about 30 s gone from the tool times (except waits).

**The pedestal walk, fixed after the measurement (2026-10-14).** On the real A9B4 DATs, the cell route's first doorway
into the statue's tunnel has its sill (feet) at z 68, 2 m above the town's ground at z 66. A search toward it can never
reach its floor ("none after 1829 points" offline, 1827 live), while the wide search for the portal walks down the ramp
in 16 points (`tests/verify-agent-walk-ladder.ts`). The walk ran that doorway's whole ladder (the box, wider, with
jumps and drops), went to open the pedestal, and then ran the ladder again. Now a leg whose ladder found no way once
goes straight to the wide search when the walk comes back to it (`AgentApi.LEG_LADDER_RERUNS`, 0). The door detour
still runs once. In the fake-host repro this took 6 failed searches (25,661 points) down to 3 (14,175). At the
pedestal's ~4.5 ms a point, that is about 50 s less standing in the 105 s walk. Each "walk search" trace line now says
how long it stood and how far into the walk it was. The brief also no longer has Bulwark refuse to pull unbuffed.

**The root cause, fixed in the cell router.** The tunnel's real way in is cell 0x177's outside portal: 1.79 m tall,
with its sill on the ramp's top at z 66.21, over the town at z 66. The body walks through it
(`verify-bug-holtburg-statue-tunnel-wall`). `cellPath` took it for a window because it is under `OPENING_MIN_HEIGHT_M`
(1.83), so the only route left went in by 0x178's opening, whose sill is at z 68 over a floorless cell
(`grounded: false`). Now `routeViaOutside` tries a slightly low opening (`lowDoorway`: from `LOW_DOOR_MIN_M` 1.75 up to
1.83) whose sill is on the ground, after the doorways the ground reaches and before a doorway no walk reaches.
`groundExits` now also measures whether those low openings are on the ground. House windows (1.68 m) stay windows,
and the tavern's 1.80 m bar openings are interior, so their route is unchanged. On the real DATs every leg of the route
from the town to the portal is now found by the first search, with no failed searches (the DAT test in
`verify-agent-walk-ladder.ts`, which also keeps the old route's first-leg failure as the "before").

## What a player sees that the agent is told (2026-10-11)

The agent only knows what the tools say, so anything a player reads off the screen has to reach it as text. Information,
never a decision: what to fight, wear or sell stays the model's call (Jake: "I'd expect the LLM to use more common sense
here, not having to hardcode behavior").
- **Who is hitting you.** Each CombatEnemy line ("The Drudge Skulker hits your chest …", "You evaded …") of the last
  10 s is credited to the monster it names (the nearest of that name): observe marks it `ATTACKING YOU (N× in 10 s)` and,
  when it isn't your target, adds `under attack by: …`; `ac_attack` on another monster adds a note. (A Haiku Bulwark
  kept starting on new monsters while one chased him.)
- **Line of fire.** A war bolt flies straight and the server says nothing when it hits a wall ("You cast …" only means it
  left your hands). `ServerObjectManager.lineOfFire` sweeps the client's own missile collision (walls, terrain, closed
  doors; not creatures) along the bolt's real path (`boltLaunch`, ACE WorldObject_Magic): from your eye to the spawn
  point (ACE's `IsProjectileVisible`: 0.58 m ahead at 2/3 of your height when the target is within 0.6 m cylinder
  distance, else 1.16 m), then from there to the target's 2/3-height point: the target line shows
  `no line of fire: blocked D m along it`, and `ac_cast` refuses a projectile spell (MetaSpellType Projectile /
  LifeProjectile / EnchantmentProjectile) with no line. (Arcanist cast round a corner and hit nothing.) There is no
  minimum bolt distance in ACE or retail: ACE's own physics (the live server's ACE.Server.dll driven offline over the
  EoL DATs by `tools/ace-physics-harness/run.sh`, 2026-10-14) hits a still target at 0.6–3.5 m on open ground and at 1.4–2.4 m in every one of 2797 spots of
  dungeon 0x0145 where 3–4 m shots hit. The "point-blank misses" were a closed door between you: ACE monster melee
  checks distance only (`GetDistanceToTarget`: cylinder distance ≤ 0.75 m), so a skeleton pressed against Door
  #70145010 (the lever-timed door at the foot of 0x0145's stairs) clawed the mage through it while every bolt died on
  the door in silence. The old check swept the eye-to-target-middle line minus its first 0.58 m and last 0.71 m, which
  is where such a door stands; a bolt that still does nothing names what is in its way.
  Against a wall or door jamb with the target round the corner, the refusal is real too (dungeon 0x0286, 2026-10-15:
  "a wall 0.4 m along the line" for dillos 3–5 m off): ACE starts the bolt 1.16 m ahead, past the wall, and drops it
  when the spawn point can't see back to your eye. On 96,000 placements in that cave our check and ACE agreed on
  99.96% (disagreements: corners grazed ≥ 1.2 m out; every refusal under 0.8 m was an ACE miss too). The refusal now
  says the wall is between you and where the bolt starts and names the nearest spot within 3 m on your floor with an
  open line (`ServerObjectManager.openLineSpot`: the 8 compass points every 0.5 m, a 5 cm margin; ACE hit from all 436
  spots it named). A/B any such check with `ALL=1 STEP=… run.sh grid <lb> <setup> <scale> x0 x1 y0 y1 r` (every shot,
  with ACE's placed positions) and `run.sh pairs <lb> <setup> <scale> /work/pairs.txt`.
  Mountain Keep, 2026-10-17 07:14–08:16Z: 40 of Arcanist's 83 Flame Bolt calls were refused (28 a wall, 6 at the spawn
  point, 4 the floor, 2 the ceiling), mostly Dreads a storey up or down or stuck behind walls; every bolt that went out
  landed or was resisted (none died on a wall), and the path's numbers are ACE's (Flame Bolt's projectile, wcid 1499,
  Setup 0x0200050D: one sphere of 0.1 m, height 0.2; spawn 2 × (0.48 + 0.1) ahead). So the check stands. The 3 m spot
  search found a spot once; what worked by hand, six times, was walking to Bulwark. With no spot, the refusal now asks
  `lineOfFireFrom(target, fellow)` (the same path with your body where a fellow in view stands) and says
  `… but where Claude Bulwark stands (10 m NE of you) has: walk_to target="Claude Bulwark" within=2`.
  Mountain Keep again, 2026-10-17 20:53–21:55Z, after 8725a9c9 registered CylSphere/Sphere-only statics: 46 of 117
  calls refused (39%, against 46% and 36% in the two segments without them), 14 at the spawn point, most in the walled
  pocket 0x01D201EA/0x01AD where no such static stands. On 102,619 harness shots there ours and ACE agree on 99.1% with
  or without the statics; every spawn-side refusal is an ACE miss. Upper storeys: `ZMIN=17 ZMAX=19 … run.sh grid …`
  (grid searches floors below 4 m unless told). Monster melee reaching you while every bolt is refused is ACE too.
- **Stream reports, 2026-10-15 (Arcanist / Bulwark).** Four fixes, each with its sweep
  (tests/verify-agent-stream-reports-2026-10-15.ts):
  - *Waits never hand back threats from the dead.* Events queue between looks, so `ac_wait types=aggro` after a fight
    returned five "coming at you" from Brigands already killed, and aggro + attackers-up for a Hea Hunter its cast had
    reported dead. `aggro`, `attackers-up`, `cast-at-you` and `fellow-aggro` about a creature that is dead or gone when
    the wait returns are left out (`AgentApi.staleThreat`): its death start seen, a kill reported for it (target-died, a
    cast's kill: events from before it are dropped), health 0, or gone from the client's world. A spell line is credited
    to its caster's guid so it drops too. The hit lines themselves (`attacked`) stay: they happened.
  - *A tell's name ends at the first comma, and the answer says so every time.* Retail's DoTell (00577e40) takes the
    name up to the first comma and sends nothing without one ("Use comma after the name for targeted chat."), so
    "/tell Claude Bulwark hi, ready?" goes to a "Claude Bulwark hi" and the server answers "That person is not
    available now". That is retail and is sent as typed; `ac_say` now adds the hint whenever the name part starts with a
    player you know (fellows, players in view, anyone you exchanged tells with) without being that name, for /tell, /t,
    /send, /whisper, /w and their "@" forms (which `say` now lets through, as retail's "/" is an "@"). The old hint only
    looked for any comma in the whole line, so a message with a comma in it got none.
  - *Equip is done when the server says so.* The client wields optimistically (the paperdoll at once, rolled back on
    InventoryServerSaveFailed), so `equip` read "equipped Large Round Shield" while the server said "The Large Round
    Shield can't be wielded". It now waits for the server's WieldObject (host `inventoryPending`, main.ts
    pendingEquipmentActions), reports a refusal line as a failure, and never reports "no answer" as success (drop
    too: `inventoryRequest`). Gear: a caster (ItemType Caster, wielded Held), a two-hander or a launcher takes the shield
    hand too (retail BlocksUseOfShield @ 0055d3e0; ACE CheckWeaponCollision refuses a shield beside one), so `ac_gear`
    shows the shield slot as taken by it, never EMPTY, and `equip` of a shield beside one says to wield a one-handed
    weapon first. Checked, retail: AutoWield's shield branch sends the wield without that check, so the server's
    refusal is what a player got.
  - *Repeat casts cast on through mild newcomers* (the rule above): three lurkers hitting for 1 each had stopped every
    repeat. Swept: castAttack already kept on through attackers; walks stop on hits by design.
- **Repeat casting (2026-10-12).** `ac_cast repeat=true` keeps casting one spell at one target, each cast through the
  single cast's own path (busy wait, line-of-fire check, outcome wait), so no faster than the client allows, and answers
  one summary: each cast's result, damage dealt, resists and fizzles, your vitals, and why it stopped. It stops, saying
  so, when the target dies or goes, your mana is below the spell's cost (its average with your Mana Conversion, or the least a cast
  took this run; else the server's "not enough Mana"), the server or client
  refuses a cast (no line of fire, out of range, "too busy" twice running, no reply twice), your health is below
  `until_health` (default 60% since 2026-10-14), a monster that wasn't hitting you when it started (attackersOfMe), isn't the target
  and is real danger starts to (since 2026-10-15: it casts, one hit of its kind took 10% or more of your health, or its
  examined level is above yours; milder ones are cast on through and named under "joined in meanwhile"), two hits
  in a row landed for 0 (since 2026-12-20, AGENT.zero-damage-stop: "<target> takes no damage from fire (2 hits for 0
  with Flame Bolt III): try another element"; the element is the damage line's verb read back through the shared verb
  table, a resist is no hit, any damage above 0 starts the count again; `ac_attack` says "your slashing damage does
  no damage to <target>" at two weapon hits for 0 and ends at four when no hit of the order did any), or after
  `max_casts` (20) / `max_s` (120). It is a task like a walk: another action, `ac_stop_moving` or
  your death ends it with the summary so far, and a long one answers "still in progress" with the summary on
  task-done. A single cast replaces it. Why: Bulwark's `ac_attack` is one call and the server keeps swinging (a
  level-8 drudge in ~5 s), while each `ac_cast` was one bolt per tool call, and with 5–8 s of thinking between calls
  Arcanist got a bolt off every 10–15 s: over 7 minutes Bulwark landed 6 killing blows to Arcanist's 3 bolts, and the
  mage looked stuck to the human watching. A retail player keeps pressing the bolt key, VirindiTank and our routines
  cast repeatedly too: a tool gap, not a play decision. Nothing era-specific (the same cast path in all three eras).
- **Opt-in chaining: `ac_attack next=true` (2026-10-16).** When the target dies, the attack goes straight on to the
  next monster on you (the one hitting you most, else one standing on you, else the one on a fellow nearest you within
  30 m), with the same height and power and `next=true` again, and the target-died event names it ("next=true: attacking
  Essa Sclavus #800051ad now (on you, 6× in 10 s)"); nothing left on anyone ends the chain and says so. Any order of
  yours in between (another attack without `next`, a walk, a cast) wins. Default unchanged: retail's Auto Target only
  selects the next attacker (AttackRequest.autoTarget), it never swings at it, so a plain `ac_attack` stops at the kill.
  Why: Bulwark re-issued `ac_attack` after every Essa at the Sclavus camp (report 12:56Z, "re-attacking after every
  single kill"). The same in all three eras (the attack path is shared).
  A kill the client never saw start chains too (BUG.agent-attack-next-unseen-death, 2026-12-18): the AC1999 server
  deletes a killed creature with no Dead motion, and a creature can die out of the client's sight in any era, so the
  kill is settled up to 3 s later by its corpse or kill line (`pendingLoss`). That target-died now asks the chain as
  every other one does ("… died: its corpse #… lies where it was last seen, 8 m N; next=true: attacking … now"), the
  attack task itself having ended "is gone (dead or out of view …)". A target that turns out lost, not killed, ends
  the chain. A caster's chain knows its repeat task as its own, so a kill settled while the repeat still runs goes on
  (before, the event said "attacking … now" and nothing was cast). Seen first with a bow on the AC1999 server: the
  kill named no next target and a second Drudge Skulker in melee on the archer went unanswered.
- **A melee attack doesn't leave your fellow's floor (2026-10-16).** Indoors, `ac_attack` at a monster a storey up or
  down (4 m or more, observe's "ON ANOTHER FLOOR") is refused while a fellow in view stands on your floor within 30 m: the run-up would be a climb or a
  drop away from them. The refusal says where it is, the way there (`floorRoute`: the doorway route's length, its drops
  and leaps, or that none reaches it) and what to do instead (let it come, have a caster bolt it through an opening, a
  monster on your floor it names); `far=true` goes anyway. With no target given, a monster on your floor is taken first;
  `next=true` never chains onto one the refusal would stop; routines and the macro keep their own targets (far). Why:
  Bulwark's attacks on Mu-miyahs 6–12 m up or down pulled him off Arcanist's floor three times in Mountain Keep
  (0x01D2, 2026-10-16 15:12–15:20Z), and the reply named the floor change only once he was on his way. Shared by all
  three eras (floors and doorways from each era's cell DAT).
- **Portals, drops and pass-bys on the way (2026-10-17 06:14Z reports).** No jump or drop the planner takes lands in
  (or flies over) a portal's disk it wasn't sent into (`JumpSearch.avoid`, `jumpOptions` `accept`): a jump onto the
  Mountain Keep portal's platform had landed in its reach. A walk that does go through the portal it was sent to says so
  as the walk's end, not "a fault to report". A melee `ac_attack` with a portal's disk across the straight line to the
  target runs up round it (the server's MoveToObject is that straight line) and stops, naming it, if the line crosses
  one mid-fight. A one-way drop off the floor a fellow stands on now needs `drop=true`: a melee run-up is refused (or
  stops at the edge) with the drop's height and who stays up (`far=true` alone doesn't allow it), and a `stay_with` walk
  stops at the edge while they are on your floor (with `drop=true` it waits for them there, then goes down). A target
  2.5–4 m up or down counts as another floor when its doorway way drops or runs the long way round. A walk to a moving
  player arrives only once they stand or have stayed within reach on your floor for 0.7 s (no "arrived" as they run
  past). A walk whose doorway way climbs 5 m or more above both ends says so (0x01D20101 from the east halls: up to
  +2 and back down; correct, but read as a wrong turn). A fellow the client now places in another space reads "went
  through a portal or recalled … outside this dungeon (at …)", never "last seen 32352 m E", and a follow says it at
  once. A repeat cast that ends a running follow says so in its summary (one task at a time; a caster stands to cast;
  no auto-resume). Shared code: all three eras.
- **Mountain Keep, second segment (2026-10-16 16:08–17:08Z).** A swing line ("Dread Mu-miyah grazes your foot") is
  credited to the nearest creature of that name by the straight line, floors and all, and never to one a storey up or
  down (ACE melee range is CylinderDistance, heights included, 0.75 m): mummies overhead read "ATTACKING YOU" with the
  one beside you doing the hitting. A door that answered "The door is locked!" / "The key doesn't fit this lock." is
  remembered for the session (by guid, until seen open): routes go round it, walks don't use it or try the key again,
  and a walk whose only doorway route is through it ends at once naming it; observe's other-floor line and the
  other-floor attack refusal say "no walk reaches it from here but through Door #…". The agent keeps each fellow's last
  place while in sight, so a follow / walk_to after the client destroyed their object (ObjectMaint, 25 s out of view)
  still goes to where they were. A melee `ac_attack` at a target more than 12 m off is refused when a fellow within
  15 m of you would be more than 15 m from you there (`far=true` goes anyway; a target on the fellow is no run-away).
  `ac_stop_moving` is retail's Stop Moving: it takes control back from the server, so the server's approach to a
  melee target stops where you are and the attack is cancelled. A walk that ran more than 3 m past its goal between two
  looks turns back for it (twice at most) instead of "arrived (9 m away, run past it a little)". "…, but it is surpassed
  by X" says X is the target's own enchantment (ACE EnchantmentManager.Add on the target) and that the cast is kept under
  it and takes over when it wears off.
- **A caster's attack casts (2026-10-13).** `ac_attack`, and a routine's `pull` and `attack-nearest` (all `AgentApi.attack`),
  with a wand, staff or orb wielded (or already in magic mode) fight with spells: magic mode, then the attack spell the
  VirindiTank macro would pick for its `<DEFAULT>` row (`combatPlan.casterAttackSpell` → `planCombat`: Auto element from
  the era's monster table, bolt / arc / streak finisher, Drain Auto with neither War nor Void trained), cast again and
  again through `ac_cast repeat`'s path until the target dies, closing in only when the spell's range or a wall is in
  the way. The spell, its family and your skill all come from the era's spell table and your known spells, so it is the
  same in all three eras. Before, the attack sent the attack key's swing, which magic mode has none of (no attack event
  in magic mode: retail ExecuteAttack, ACE Player_Melee), and nothing was ever cast: a mage's routine pull of a Sparring
  Golem said "no swing or shot landed in 25 s; not pulled" while the VTank macro profile fought the same golem fine.
  No castable attack spell: the attack says so at once.
- **Ranged attacks shoot from where you stand (2026-10-12).** `ac_attack` with a launcher or thrown weapon (missile
  mode, or peace mode with one wielded) no longer runs up to the target: Jake's archer Azreath (Shortbow, Range 65 yd)
  was run 48 m in to ~1 m of a Virindi Observer it could hit from 53.7 m. The server never walks you to a missile target
  (ACE Player_Missile turns and fires); it refuses with "Out of Range!" + AttackDone when TargetInRange fails (3D
  distance over min(MaximumVelocity² / 9.8, 85 yd)) or when no ballistic arc reaches the aim point
  (Creature_Missile.GetProjectileVelocity → Trajectory.solve_ballistic_arc, at MaximumVelocity × 1.2 with Use Fast
  Missiles; uphill the reach shrinks: a 24.9 m/s Shortbow reaches ~40 m across at +19 m). The agent applies the same
  two tests (`missileShot`, packages/shared/src/combat/MissileRange.ts) with the launcher's MaximumVelocity from its
  appraisal (WeaponProfile MaxVelocity; an unappraised launcher is examined quietly first, up to 2 s, and with no reply
  it says it assumes ACE's default 20 m/s), the body and target heights and the attack height: in reach (97%) with a
  clear line (`lineOfFire`; unknown, doorways between count as blocked) it shoots at once and says "shooting at X from
  here: 53.7 m away, within your Shortbow's ~59 m"; otherwise it walks only until both hold (90% of the reach), saying
  why ("out of your Shortbow's ~59 m", "no clear line of fire"). A server "Out of Range!" anyway (its view of you lags,
  the target moved) closes in under the distance it was said at, twice, then ends as `target-lost`. Melee keeps its
  run-up; magic mode is unchanged. All three eras: combat mode and the appraisal's MaxVelocity come the same way (the
  1999 codec maps its weapon profile onto the EoL one; a 1999 or Classic thrown weapon's velocity is the server's
  Strength-based figure). The 1999 server's own gate is a flat 80 m plus its trajectory; ClassicACE is ACE's.
- **Idle characters are logged out (2026-10-12).** Jake: "you should always log out if you stop controlling them
  otherwise they might die to stuff? unless ive taken over". Whoever stops driving a profile runs `stop` (briefs end
  with it), and the daemon itself logs an agent-started character out after 15 minutes (`--idle-logout-min`,
  `AC_IDLE_LOGOUT_MIN`; 0 = never) with no agent call, nothing Claude started still acting (`acting()`: a task or
  a running routine) and no trusted key/mouse/wheel input in its window (a human who took over). It never touches an
  attached tab (the human's own login), and players' own sessions never run the daemon at all.
- **Leaving a fight and planning trips (2026-10-12, Jake's archer Azreath on Coldeve, via acjs-1b).** He died after two
  Virindi Executors and an Observer joined a tusker fight; vitals-low woke him only at 14% health, and he had tried /ls
  to escape. The hosted guide and the play skill now say: decide your leave rules before a fight (a second attacker, any
  caster, 60% health) and check in every few seconds; leave early with `ac_walk_to flee=true`. /ls is no escape: ACE
  (Player_Location.HandleActionTeleToLifestone) plays the NonCombat LifestoneRecall motion, waits its length and cancels
  if you moved more than RecallMoveThreshold (8 m) by then; damage doesn't stop it; on the client a jump cuts the
  animation short (CMotionInterp::LeaveGround @ 00528b00 → RemoveLinkAnimations). Plan trips (destination, route,
  spawns, entry requirements: the Temple of Forgetfulness guardian wants an Archmage herb, and its portal drops you at
  Far Horizon Cottages 92.9N 2.4W, a run from 88.8N 0.0E). Archers shoot from range.
- **Monsters coming at you, and at your fellow (stream day 2026-10-14).** Jake: "as they run to destinations they make
  no effort to avoid mobs and dont stop until they're actually hit which might be once they're mobbed". At 19:44 UTC in
  Dryreach Arcanist's `walk_to` ran on while two Shadows and a Shadow Child closed from behind: the first word was a
  23-point crit, 85 → 28 HP in four seconds, dead eight seconds after the first hit. At 19:29 the pair came out of the
  Bone Lair into five Mud Golems; Bulwark read "none are attacking" and raised skills 2 m from the mage while they killed
  her ("I was counting skill points while the mud ate you"): nothing told him his partner was being hit. What the client
  knows: the server's MoveToObject / TurnToObject for a creature carries its target (ACE Creature_Navigation.MoveTo /
  TurnTo; Monster_Navigation chases its AttackTarget with a MoveToObject, after a TurnTo; the 1999 server's AttackEventData
  MoveToObject / TurnToObject likewise), our client runs it on the creature's MoveToManager, and a melee monster at its target is stuck to it
  (StickTo). The host passes it as `AgentHostObject.seeks` (main.ts), and `AgentApi.comingAt(who)` reads it: aimed at
  them (running at / turned to face / on them), its last aim at them while within 6 m (a swing's motion cancels the
  MoveTo on the client), or its own place closing on them by 4 m within 3 s inside 40 m (sampled every 250 ms); a monster
  walking home (MoveToPosition) or aimed at someone else is not. Information and capability, not decisions:
  - observe: `COMING AT YOU (running at you)` on a monster not yet hitting you; a fellow's line adds
    `MONSTERS AT THEM: Mud Golem L8 #8000b17c on them, Shadow L26 #8000b6e1 running at them, 20 m from them` (by guid,
    and "from them": "20 m off" read as from you, 2026-10-17). A chase that gets nowhere reads
    `AIMED AT YOU BUT NOT REACHING YOU (running at you, no closer in 33 s, 6 m up: another floor, no melee from there,
    no line of fire: a wall in the way)`: the server's MoveTo at you is real, but it has come no 3 m nearer for 20 s,
    or it stands a storey up or down indoors (a monster turned to face you, a shooter or caster, is never marked so).
    Whether a monster is on you is by the straight line, heights and all: a Dread 2 m across and 12 m up is not.
    A fellow's line uses the same rule for their chasers: one no nearer to them for 20 s goes under
    `AIMED AT THEM BUT NOT REACHING THEM: Dread Mu-miyah L60 #80003576 (running at them, no closer to them in 39 s, 18 m
    from them, 6 m up from you)`, not MONSTERS AT THEM; a fellow's threats are on their storey only, each says its
    height from you when that's a storey off yours, and a fellow-aggro read late about a monster gone a floor off them
    since is history (2026-10-17 10:12Z reports: Dreads stuck behind walls read as on Arcanist).
  - Events read late say so (`fellowWhereNow`, 3 s or more after they came): a fellow-aggro gives the monster's distance
    from them and from you, then "N s ago; Claude Bulwark was 5 m NE of you then and is 25 m N of you now, …; Dread
    Mu-miyah #8000475f is 12 m from Claude Bulwark and 30 m N of you now" (Arcanist read "was 5 m NE … (25 m N now)"
    as one Dread in two places; it was Bulwark, who had run 20 m to intercept). aggro and a caster's cast-at-you get
    `[N s ago; now 2 m N of you]`, attackers-up "attacking you N s ago … [now 1 attacking you: …]", fellow-low "they were
    … then, … now". An aggro on another floor says `, 6 m up: another floor`.
  - `ac_wait` types `aggro` (a monster started coming at you, with its level, distance and how; its level is looked up
    quietly when unknown), `fellow-aggro` (one started coming at or fighting a fellow) and `fellow-low` (a fellow's
    health below 60%, `fellow_below=` per wait, or a quarter of it in one drop; the fellowship panel's vitals).
  - *A monster that can't reach you stops re-raising it (2026-10-16, Tumerok Cave).* Shore Armoredillos behind the
    cave's walls re-raised "running at you" every minute or two from the same 11–14 m (ACE re-sends a MoveToObject it
    can't path; each pause past the 10 s forget window made it "new" again), and Arcanist dropped `aggro` from his waits,
    which hides real threats. Now (`AgentApi.aggroVerdict`, per monster and per you / fellow): once a monster has raised
    aggro and its own place gets no 3 m nearer where they stand for 20 s (`AGGRO_STALL_MS` / `AGGRO_STALL_CLOSE_M`), its
    next re-raise is one line instead: `Shore Armoredillo #8000dd45 (level 30) keeps facing you, 12 m N (running at you),
    but it hasn't come closer in 24 s (no line of fire: a wall in the way): stuck, or it can't path round to you. No
    more aggro for it until it closes in or attacks.` It is then quiet until it comes 3 m nearer (an aggro at once, no
    forget window), is on them or attacks; you walking toward it doesn't count. Held, it stays held while it gets no
    closer, wherever you (or the fellow) walk: it is let go when it comes 3 m nearer by its own movement and is 3 m nearer
    you than when it was held, and indoors the doorway route to it is no longer the long way round (`wayRound`); a chaser
    held a storey off raises aggro the moment it is on your floor. (914c301d dropped the hold once you moved 4 m; a
    fight's footwork then never let its 20 s add up, and three Marionettes behind the west wall of 0x029F0144 stopped
    Bulwark's walks as a pack for 15 minutes, 2026-10-18 08:06–08:20Z.) observe marks it `AIMED AT YOU BUT NOT
    REACHING YOU (running at you, no closer in 40 s)` (from 20 s without coming nearer, held or not), and a held monster doesn't stop an `ac_walk_to` / `ac_follow`. A real chase
    closes metres a second, so it never holds. fellow-aggro is held the same way.
  - `ac_walk_to` and `ac_follow` answer when a monster starts coming at you: `stopped 31.0 m short: Shadow #8000b6e1
    (level 26) is coming at you, 24 m E (running at you). Fight it …, get away from it …, or walk on anyway
    (stop_on_aggro=false)`. One already coming when you set off doesn't stop it; flee never does. Routines' own walks
    (api.walkTo without the tool) are unchanged. With your routine running (held for your walk, `routineCoversWalk`) a
    walk stops only for a pack (`ROUTINE_WALK_PACK`, 3+ coming at once), a caster whose spells took a tenth of your
    health, or a heavy hitter (`walkDanger`: the repeat cast's rule; a debuff-only caster is mild); the answer says the
    rule, and names the mild chasers it walked on past (the routine takes them once the walk is done). A monster under half your level (`trivialFoe`: its examined level, else
    the level one of its name showed) neither stops a walk / follow nor is kept clear of (the pack stop's rule); one of
    unknown level is examined quietly and gets `AGGRO_LEVEL_WAIT_MS` (1.5 s) for the answer before it stops the walk; one
    that hits you stops it as any hit does (Bulwark L33's follows stopped for L8 trash, 2026-10-16).
  - NPCs and shopkeepers on your storey are disks the walk's probe keeps out of (their body radius + 0.45 m), since the
    probe leaves creatures out and a standing NPC blocks the body like a wall; not the walk's own target, not one on the
    goal. The agent API's `probe` (diagnostics, and the play-through's walk-short and open-heading checks) is the same
    view (`walkViewProbe`: portals and NPC bodies as walls; `{ raw: true }` for the collision alone), and so is the
    check whether a use / pick-up / loot / give walks up first (`straightStopsShort`: an NPC body or another portal on
    the server's straight line means the planner's way). An offset with no way to its point walks the farthest point
    the search reached once that gains half the offset (`partialMinGainM`; 4 m for offsets of 8 m or more, as before):
    "3.6m SW" beside the AC1999 Merchant just used stood still saying "no way on SW past 2 m" (live gate, 2026-12-07).
    Doors are matched to a doorway (and to the stall fallbacks) only on its storey (`DOOR_STOREY_M` 1.5 m), and on
    ACE a door that stays shut without "The door is locked!" is never called locked (the GDLE family is silent, so two
    silent Uses still try a key there). The Holtburg scriveners, 0xA9B30102 (2026-10-16).
  - `ac_walk_to` keeps 10 m clear of monsters near the way outdoors (15 m of one more than 5 levels above you; not in a
    dungeon or building, whose corridors keep no one 10 m clear): each is a disk the
    planner routes round, as portals are (`portalAvoid.avoidDisks`). A leg blocked only by monsters gets one quick search
    round them (a 20 m margin, 2500 points); any search that finds no way while keeping clear plans again without them at
    once (wider searches and jumps are for walls). The result names what it went round, or "no way on kept clear of …:
    the walk went past them". Not the target, not a monster beside the destination, none once you're hit, off with flee
    and for a follow; `avoid_monsters=false` walks straight.
  - A walk or follow to a fellow with monsters on them (on them, or within 10 m of them) keeps going through hits and new
    aggro, as a portal's does: the hits are the price of getting there. What to do on arrival is the agent's call.
  - Heal earlier (Jake: "the mage's threshold for healing seems too low"): `vitals-low` defaults to 60% (was 50%) and
    `ac_cast repeat`'s `until_health` to 60%; the brief, the play skill and the hosted guide say to heal a fragile caster
    at about 70% and the tank at about 60%, between pulls, kits and potions for emergencies, and the stream's leave rule
    is "/f RUN" with the caster below about 50% (the tank below about 35%) or more than two monsters on you.
  All three eras: the MoveTo / TurnTo movement types, the fellowship vitals and the client's position updates are the
  same path in each (tests/verify-agent-aggro-avoid.ts).
- **Deaths read against each other, and fellows' health that moves (2026-10-15, Olthoi Arcade).** Arcanist (L24 mage)
  died three times in an hour to packs of ~10 Olthoi (00:44, 01:25, 01:45 UTC; 4,948, 1,556 and 778 pyreals plus
  jewellery) and the pair went back each time (Jake: "are they not re-evaluating?"). Three causes, all fixed:
  - **Fellows' vitals froze.** ACE sends a fellow's vitals (FellowshipUpdateFellow, FellowUpdateType.Vitals, from
    Player_Tick via Fellowship.OnVitalUpdate) only to fellows whose client said the fellowship pane is shown
    (Player.FellowshipPanelOpen, set by HandleFellowshipUpdateRequest); the EoL client sends that request only from
    gmFellowshipUI::OnVisibilityChanged, and retail's QueryHealth / UpdateHealth covers only the one selected object
    (Player.HandleTargetVitals). The agent never shows the pane, so after each (re)forming its `fellows:` line and
    fellow-low read the join's full update: Bulwark saw Arcanist at 98% through the 01:45 death ("your health bar never
    moved on my end"); the session logs show the line moving only after an `ac_fellowship action=show`. Now the agent's
    first look asks for the same updates a player gets by keeping the pane up (`GameUI.setFellowVitalsWanted`: the
    request goes out while in a fellowship, pane drawn or not, again after each new world session, off when the
    fellowship ends). A player's own client keeps retail's pane-only requests. Same request in all three eras (AC1999's
    0xA6 FellowshipUpdate).
  - **Each death was a fresh "you died".** The `death` event now says which death this is this session and in this
    landblock, what killed you at what level against yours (examined levels), and what the earlier ones cost; observe
    adds `deaths this session: you 3 (3 in this landblock; 7,282 pyreals lost in all): …` with each death's cost from
    the "You've lost …" line, and your fellows' deaths. A fellow's death is a `fellow-low` event ("your fellow Claude
    Arcanist died, killed by Olthoi Harvester (level 20): their 3rd death this session that you saw, the 3rd in this
    landblock"), from ACE's bystander line plus "Your fellow … has died!" (Fellowship.OnDeath; AC1999 has only the
    bystander line), once per death. Facts only.
  - **The overlay missed all three** (the feed keyed on the corpse line, which a dungeon death never gets).
  Tests: tests/verify-agent-death-tally.ts, tests/verify-stream-supervisor.ts (the real lines),
  tests/verify-allegiance-pane-native.ts (the vitals request).
  - **Vitae read as a buff, "Vitae permanent"** (Arcanist, three deaths in 25 min, 2026-10-17). Observe now has a
    `VITAE −18%: …` line under the header (agent/vitaeFacts.ts, from the Vitae enchantment's StatModValue): max vitals
    and every skill N% lower (with the max health without it), the XP that regains the next 1% (retail's Vitae panel)
    and that clears it (ACE UpdateXpVitae run to the end), the cap at your level, and whether a fellow's kill XP counts
    (ACE Fellowship.SplitXp: the share for your levels, 600 m). `character` ends with the same line and the stream
    opening's readiness leads with it. Facts only. Tests: tests/verify-stream-vitae-2026-10-17.ts.
- **Follow through the hits (2026-10-12).** `ac_follow flee=true` keeps following while you're hit, as `ac_walk_to
  flee=true` does; without it the first hit ends the follow (as before). Arcanist died four times in an hour in Holtburg
  Dungeon: separated from Bulwark, drudge spawners refilled next to the 67-HP mage, its follow ended at the first hit,
  and the next decision (10–20 s away) came after Bulwark had walked on or the mage was dead.
- **Inventory.** Pack items show their type, what they fit (ValidLocations) and value, so an upgrade or something to
  sell is visible without appraising everything. Top-level containers and RequiresBackpackSlot items (packs, foci)
  are listed under `pack slots`, as the retail pack column shows them; a focus counts only there (ACE `HasFoci`).
- **Gear slots (2026-10-14).** `ac_gear`, and the top of `ac_inventory`, is the paperdoll as text (agent/gear.ts):
  the nine body parts (head, chest, abdomen, upper/lower arms, hands, upper/lower legs, feet) and the neck, two wrists,
  two rings, shield, weapon and ammo slots (cloak, trinket and sigils only when used), each with what is worn there and
  its Armor Level, or **EMPTY** with any pack item that would fit. One item covers several parts (a robe, a coat), and a
  part with only clothing on it says no armor is over it. Each wearable pack item says the parts it covers, the EMPTY
  ones it fills, what it would replace (any worn item sharing an EquipMask bit: ACE TryEquipObject's eviction) and what
  that leaves bare, its AL against the replaced item's ("AL 60 vs your 20"), and its wield requirements with whether
  you meet them (ACE `CheckWieldRequirement`: level, buffed / base skill, training; attributes are named only). The
  numbers: EquipMask ValidLocations / CurrentWieldedLocation, CoverageMask ClothingPriority (ACE
  `GetArmorLayers` adds every covering item's AL), ArmorLevel 28 from the appraisals the client holds (with the
  item's armor enchantments, as ACE AppraiseInfo sends it); an unexamined item says "appraise it to see its armor
  level". Observe adds `gear: no helm or hat (head), no gloves (hands); in your pack that would cover one: …` while a
  body part is bare. Armor costs a caster nothing in AC (ACE `GetCastingPreCheckStatus`: skill against spell power;
  only burden), which the brief says. Why: Arcanist reached level 19 with no gloves; the inventory left empty slots
  out and showed no armor level, so nothing prompted an upgrade. The same data in all three eras (AC1999's
  ObjectCreate carries ValidLocations / Location / Priority and its appraisal ArmorLevel 28, pinned in
  verify-ac1999-objects / -inventory). An older tab without the numbers keeps the plain list, and `ac_gear` says to
  reload.
- **What a use did.** `ac_use` and `ac_use_on` wait for the result and report everything a player would see: chat
  replies, the centre-screen notices ("You're too busy!"), a refusal the server sends with no text (UseDone's
  WeenieError by name), and what changed: vitals, items used up or gained, a spell learned, a buff on you. A scroll
  you can't learn yet says by how much (ACE `CanReadScroll`: the school's skill ≥ the spell's power − 50).
  (Arcanist read scrolls above its skill; `ac_use_on` used to return "using X on Y" at once.) Routines and the
  macro still call the quick `useOn`.
- **Used from where you stand (2026-12-24).** An action's own walk (use, use_on, give, pick-up, loot) is skipped when you
  already stand within the server's reach of the target, and one that falls short still sends the action from there, with
  a line saying so (`AgentApi.serverReach` / `orFromHere`). Reach is the object's UseRadius against ACE's cylinder
  distance, height included and no line of sight (`WorldObject_Use.cs` IsWithinUseRadiusOf), less 0.5 m; on GDLE and
  AC1999 a give, pick-up or use_on reaches 1 m. Portals, lifestones, doors and monsters are always walked up to. A walk
  stopped by low health, an attacker (without flee) or another order sends nothing.
- **Chat log.** The daemon writes every chat line and notice the player saw, theirs included, to
  `$TMPDIR/acjs-agent/<profile>.chat.log` with timestamps (the page logs `[AC:Chat]` lines). Before this the party's
  conversation lived only in each agent's transcript.
- **Loot takes what it says (2026-10-11).** `ac_loot` never Uses a container you already have open (that closes it:
  ACE Container.ActOnUse / Chest.CheckUseRequirements, and every later pick is "Source item not found!"), moves one
  item at a time and waits for each answer (the client allows one inventory request: IsPlayerReadyToMakeInventoryRequest),
  reopens a container that closed with items left, and reports only what reached your pack, with the server's reason
  for each refusal. (Arcanist took one item per pass, four passes, each claiming all four.)
- **Loot judges an item by its name, once it has one (2026-12-29, BUG.loot-judges-nameless-items).** ACE lists a corpse
  before it describes the items, so on a slow link they start with no name or type. Loot rules and `match=` read the
  current listing; a nameless item is tried after the others, for up to 4 s from the listing, then left ("left 1 the
  server never named: #…"). With no rules and no `match=` nothing waits. Something another player took meanwhile is
  counted as "no longer in there".
- **Range and price.** `ac_spells` shows each spell's range for you, a cast at a target more than a metre past it is
  refused before it is sent with the metres to close ("walk 35 m closer"), and an "Out of Range!" cast says it: retail's
  DetermineSpellRange reads InqSkillLevel (ranks + init level, no attributes or buffs), as ACE's check does, so the
  spell examine's Range line now uses that too. A skill raise names the next one's price; "creature" picks Creature
  Enchantment over Assess Creature. A cheaper first raise is XP already in the skill (cost = table[rank+1] − spent).
- **Spell bars (2026-12-20, AGENT.spell-bars).** `ac_spell_bar` reads and edits the character's spell bars, so spells
  an agent learns are on a bar when the human next plays: `action=list` (each tab, slots in order, and how many known
  spells are on none), `action=add spell=<name or id> [tab=<1-8>] [slot=<n>]`, `action=remove spell=… [tab=…]`; tab
  defaults to the open one, slot to the end. `ac_spells` says the tabs each spell is on and `off_bar=true` lists the
  ones on none. **Keep the bars current after learning spells.** It acts through the bar's own paths
  (`GameUI.agentSpellBarAdd` / `agentSpellBarRemove` → the spellbook drag's drop and the shortcut pick-up →
  AddSpellFavorite 0x01E3 / RemoveSpellFavorite 0x01E4), never a packet beside the UI, so the visible bar, the
  client's list and the server agree. A spell already on the tab is not doubled: with no slot (or its own) nothing
  changes; with another slot it moves, as a drop of it does in retail (0x004c7060 removes it first). Only spells in
  the spellbook (ACE refuses others: `HandleActionAddSpellFavorite` checks `SpellIsKnown`); an unknown name is
  refused with the nearest names you know. Names resolve as `ac_cast`'s do. Eras: end of retail and Dark Majesty
  have eight tabs (ACE / ClassicACE `CharacterPropertiesSpellBar`, the GDL family's `favorite_spells_[8]`); AC1999
  has one bar and no tabs (`eraClientRules().spellBarTabs` = 1; its server keeps `favorite_spells_[0]`), so `tab=2`
  there is refused in words. Every era's server stores them. Not covered: the item quick slots (the toolbar's 18 / 9
  shortcuts), which hold items by id and are filled by the player's own drags; task AGENT.shortcut-bar.
- **Windows.** A panel gmPanelUI hands back when the one over it closes (a book over the Character panel, closed or
  dropped by its range check after a portal) is listed as `Character (back when the Book over it closed)`.
- **Waits, places, walks.** `types=chat,tell` wakes on every chat line (tell only narrows a wait without chat);
  observe's radius and filter apply to remembered places, and without a radius only this region's (1 km) are
  listed; `ac_walk_to "10m north"` / `"5m ahead"` walks an offset; `ac_use` gives up its walk after 45 s (inside the
  tool's time), stops it, and names an open dialog; stopped within 6 m of the object on its floor, it uses it from
  there (the server walks the last metres), and a use that ran past 18 s ends with its own `task-done` (`use: …`), its
  walk's end staying quiet (Bulwark's portal use, 2026-10-17 10:13Z: the only word was "interrupted (ac_use stopped
  waiting for it)"); a walk judges a door only after the server answered the Use,
  gives a door that ignored its Use (ACE ignores a Use while the door swings) a second try, and never blames a door
  that opened.
- **Far targets are walked to first (2026-12-07).** Every era's server walks you to what you use, pick up, give to or
  use an item on for 15 s at most (AC1999 / GDLE `CUseEventData::SetupUse` `_timeout = cur_time + 15.0`, then
  `WERROR_MOVED_TOO_FAR` "You have moved too far!"; ACE `Player.CreateMoveToChain` `defaultMoveToTimeout`, silently).
  Past half of that run at your run rate (`AgentApi.serverWalkReachM`: 15 s × 4 m/s × run rate × 0.5, 30 m at least;
  `AgentHost.runRate` is the client's GetRunRate) the page walks you up first (`ownWalkFirst`, shared by `ac_use`,
  `ac_vendor` / `ac_buy` / `ac_sell` with `vendor=`, `ac_use_on`, `ac_pick_up`, `ac_loot` and `ac_give`), then sends
  the action. A use the server still gives up on says "the server gave up on its walk to …", not just the refusal. The
  live gate's AC1999 vendor step had sent Use from 123 m. Melee `ac_attack` already runs up past 12 m (`ATTACK_RUN_UP_M`).
- **A monster throwing or shooting at you is said to (2026-12-24).** Its attack lines read as swings do ("Brutish Monouga
  hits your chest …"). Where an attacker is listed (observe, `attackers-up`, "N attacking you", a kill's note, an attack's
  note, a refused logout), one that wields a missile weapon and attacked from beyond a swing's reach (8 m) is marked
  "throwing or shooting at you from 29 m". A cast or attack with no line to it adds that its missiles, which fly in an
  arc, reach you there all the same. An aggro line says when a monster past 8 m holds a missile weapon. Nothing is said
  of its spells, or of one the client knows no missile weapon for (tests/verify-agent-thrower-marked.ts).
- **Doors a lever opens (2026-10-14).** A door whose ItemUseable is No (ACE `doordungeonactivated`, Usable 1; the server
  sends it in the CreateObject) opens only through what is linked to it: a Lever (`leverboxswitch`, a Switch) or a
  Pressure Plate whose `ActivationTarget` is the door (`landblock_instance_link` parent = the door). Retail's own
  `ItemHolder::UseObject` refuses a Use of it with "You can't open or close this Door that way" and sends nothing
  (`input/UseObject.ts`). The link toggles the door (ACE `Door.ActOnUse` closes an open door for any activator but a
  Switch or PressurePlate object, and a lever passes the player on), and it shuts itself after its ResetInterval (300 s
  for the skeleton dungeon's door 0x70145013). Observe marks such a door `opened by a lever or switch, not by hand` and
  every door `open` / `closed`; a walk never uses one: a shut one in the doorway ahead is routed round (and through
  again once it stands open), and the answer names it with the levers, switches and plates in view within 30 m of it
  (the client never learns which one is linked). `ac_use` on it answers the same at once; a door whose Use got that
  line is remembered for the session. NPCs near it are named too, as a possibility only: Fort Tethana's gate is opened by
  using its Sentry, which the client is never told. A walk that ends with no way found names the nearest one or two
  shut doors its searches came up to that no hand opens (or that it couldn't open itself), on whichever side of you, as
  what may be the only way on; a door no search reached is not named (2026-12-24, tests/verify-agent-walk-sealed-by-gate.ts). `ac_use` on anything reports a door within 40 m that swung open or shut. Before:
  Bulwark's walks walked to and used door 0x70145013 about sixty times in an hour (skeleton dungeon, landblock 0x0145,
  2026-10-14), counted the silent refusals as a locked door and tried the Academy Library Key on it. Same in every era:
  the useability comes from the server's object data, and the 1999 client has the same line ("… that way.",
  reference/ac1999 modules.csv). A routine's OpenDoors (`routeNodes.openDoorOnTheWay`) skips such a door too, and
  `ac_loot` stops at a container's refusal (ACE Chest "The Chest is locked", Corpse "You do not yet have the right to
  loot …", "… is already in use by …") instead of a second Use and a 20 s wait.
- **Purse.** Above level 5 a death takes half your coins and trade notes aren't coins (ACE
  `Player_Death.GetNumCoinsDropped`; with ACE's default `corpse_destroy_pyreals` they are destroyed, not left on the
  corpse); observe says "half are lost if you die" beside a purse of 1,000 or more. 412 vendors sell trade notes. On
  ACE a vendor takes only pyreals for a sale (`Player_Commerce.SpendCurrency` spends coin stacks), so sell a trade note
  back when you need cash.

- **The evening's batch (2026-10-11, Arcanist + Bulwark).** A stack's value is the stack's own (ACE `Value =
  StackUnitValue × StackSize`; the inventory had squared it). Nanto's upstairs Journeyman Scriveners did open their
  shops: ACE sent ApproachVendor (its Open emote, "Isn't it wonderful…", rides with it), and our vendor bar's range
  check (gmVendorUI's ObjectsInRange, UseRadius 3) measured from the terrain under the building (z 94), not the
  floor the player stood on (z 99), so the bar closed itself at once; it now uses the character's true feet (the
  ranged-speech check had the same bug). `ac_use` on a vendor waits for that vendor's own window (another's still
  open is no answer) and says when none opened; a use far off keeps waiting while the server's walk closes in and
  reports "you are still N m from it" instead of "used". `ac_give amount=` takes from a stack that holds the
  amount, says when none does, and is a failure unless the item left the pack (the server's refusal is the reply).
  Your own name is "you" (`use_on target=<your name>`). A far walk whose 35 m stretch ends in a lake or a wall
  goes as far as the search reached, then tries stretches turned 45° and 90° aside, keeping to the side that
  worked; a walk from inside a building to one in another landblock routes out of ours first. Being hit stops a
  walk unless the way on leads away from every attacker (or `flee=true`): you can run. ("You're too busy!" for a
  healing kit is ACE's IsBusy, set by the kit's own heal or another action in flight: checked, server behaviour.)
  A drop or jump never lands where a drop of over a metre lies within 0.45 m (jumpPlan.stableLanding: the dam
  pylons at 42.3N 78.35W turned a planned 4.8 m drop into a 28 m fall), the arrival after one waits 1.2 s to see
  the body stays, and an unplanned fall is told. A player can't walk off a ledge (CTransition::edge_slide @
  0050b3d0 holds every EdgeSlide body, ACE PhysicsGlobals.DefaultState), so a drop is always a jump; a jump or drop
  that comes down on its own take-off twice ends the walk ("the drop didn't happen", or "couldn't jump: no stamina"
  when stamina is 0: retail jumps with Jump 0 then, CACQualities::InqJumpVelocity @ 00592980), and one take-off
  landing off the plan 3 times, or 6 off-plan landings in a walk, end it too (the AC1999 start dungeon walk planned
  the same drop every 4 s for minutes, 2026-10-16). A door is Used once per errand: the stall fallback's Use ends
  the detour to the same door, a door already open is never Used (that swings it shut), a door that opened for the
  walk and swung shut again is opened again, and a stuck walk Uses a shut door within 4 m once more before giving up
  unless it said "locked" (Training Academy 0x7202, 2026-10-16). The CLI prints ac_look's text after the screenshot path.
  Rifts and shafts (the doll dungeon 0x0290, 2026-10-16): the doorway route may leap a floorless cell from one wall
  doorway to another at the same height when your full running jump (forward speed × time in the air: Jump and Run
  skill, burden, stamina) carries it with a metre to spare (`cellPath` RouteOptions.jumpAcross, `AgentApi.jumpReach`
  − `LEAP_MARGIN_M`); its route point lies 1.5 m past the far lip and the leg goes straight to the search that may
  jump. A fall through a stack of floorless cells lands on the first floor under the opening (`shaftLanding`; it was
  "no landing" before, so such shafts were never routed or measured). With no route, the answer names what stands
  between (`routeBarrier`): "the only way from this part of the dungeon to there is across the gap at cell
  0x029002E7: 10.0 m of open air over a 42 m drop; your longest jump … carries about 10.1 m, short of …; dropping in
  is a 42 m fall: about 103 damage against the 131 health you have". A follow that finds no way to the leader ends
  as soon as the search that may jump finds none ("couldn't follow …"), and one that got nowhere in its time is no
  longer an ok "followed for 25 s". The loop detector ("went round in circles") skips a goal that moved since and a
  point a storey above or below (winding ramps). An offset walk ("3m north") stays on your storey, and one walled
  within a few metres answers at once. The map draws 'v' only where open air lets the body over the edge (not over a
  hall behind rock or a balcony rail).
- **Hollow Lair (0x039C, 2026-10-16, Arcanist + Bulwark, end of retail).** (1) `within` of `RANGED_WITHIN_M` (5 m) or
  more is a range: arrival is the straight distance, floors and all, and the answer says when the line to the target is
  blocked (host.lineOfFire) and where it opens. Before, every arrival needed the target's floor (|dz| < 2.5), so
  `walk_to <Tusker in the pit> within=30` ran down the ramp to its foot (0x039C0109) and stopped 21.6 m off. Below 5 m
  arrival still means beside it on its floor. (2) Indoors a walk_to (avoid_monsters) or follow (stop_on_aggro) stops
  before it comes within the server's wake range + 4 m (straight) of `PACK_MIN` (2) or more monsters not yet awake
  (none coming at you or a fellow; ACE wakes a monster within VisualAwarenessRange_Default 18 m, and AlertFriendly wakes
  its kind near it; the GDLE family's MonsterAI from 40 m), and before a drop that lands among them, naming them; monsters already that near at the start, monsters
  on a fellow you're going to, and flee don't stop it. (3) Arrival (and a follow's "beside them", a door detour's door,
  a partial point) is judged along the stretch run since the last tick (`onTheWay`): at a low frame rate the body ran
  8 m between ticks either side of a goal 4 m off ("20m east" in 0x039C019C: stalls at 662.0 and 670.1 round 666.1)
  until "in circles". An offset point a body's width past a floor's edge is that floor's room (`storeyCellNear`), and
  one with no room near it is the cell you're in now, never the start cell (the stall's replan had routed back three
  doorways to it). (4) A cell id of your landblock is a target (`cellPoint` → cellPath `cellStandPoint`: the floor
  under the cell's middle); an id nothing answers to says so at once (was "target vanished"). (5) `stay_with`: a fellow
  heard casting (their spell words or casts, last 8 s) or with monsters on them is waited for quietly, up to 120 s,
  and one back within three quarters of the leash who stops has stopped beside you. (6) Of several objects with the
  name asked for, walk_to and use take the one a walk reaches, nearest by the doorway route (`reachableNamesake`:
  "Exit" in the doll dungeon had taken the one across the rift).
  A walk names a fellow it left far behind, and `stay_with=<fellow>` keeps you together: the walk runs as always,
  and when the fellow is more than `stay_within` m behind (15 by default) it stops once and waits until they are
  within 4 m (or have come back within the leash and stopped there, not casting; a fellow heard casting in the last
  30 s is in a round of buffs and waited for), then runs on together: one stop per gap, not
  a stop every second at the leash's edge (Bulwark, stream day 2026-10-14). There is no walking pace: a run eased
  to a walk (Shift) to let a slower fellow catch up was removed the same day, because on stream the pair walked
  most of the time (Arcanist walked ~25 s, ran ~2 s, walked again, as Bulwark's run is a little slower than his;
  Jake: "why do they keep shift walking!!"). Players run, and the one ahead stops a moment. Over 500 m behind a
  fellow at 3.5 m/s the walk went from 74 s walking / 66 s running to 125 s running and 6 stops of ~3 s. The
  distances are straight-line: a fellow off to the side counts as behind (only one more than half the leash
  nearer the goal is ahead, no reason to wait), and a wait ends the walk if they pass you on another way by a
  leash. Measured along the way alone, Arcanist 50 m abeam on her own parallel route read ~0 m behind: no stop
  (20:00 UTC). `ac_follow` and a routine's Follow leg run too: up to within `within` of the leader, stand, and
  run again once they are 3 m past it; only a jump's take-off still slows to a walk. Monster levels: CreateObject carries none and the retail selection asks only for health, but ACE's
  appraisal sends Level even on a failed Assess, so ac_observe / ac_look examine the nearest three monsters with
  no level, quietly, once each (routines' own looks don't). The daemon's shutdown has a 30 s deadline, a second
  SIGTERM ends it at once, and the bridge and Vite are killed as process groups (`tools/ac-agent/shutdown.ts`:
  browser.close hung and left the daemon up for 20 minutes, deaf to SIGTERM).

- **The river batch (2026-10-12, Arcanist + Bulwark around Holtburg).** Most of the session went into the river
  east of Holtburg: walks stalled at z 27.55, every search "none", and ac_map drew 24 m rectangles of `#`. The client
  stopped a player at every fully flooded *cell*; retail (`CLandCell::find_env_collisions` @ 00532f20,
  `get_block_water_type`; ACE `LandCell.cs`; the 1999 server's `LandCell.cpp`) stops one only where the whole
  *landblock* is water (open sea), and a flooded cell is waded 0.9 m deep. Fixed in `OutdoorMovement` / `WaterMap`
  for every era (tests/verify-agent-river-holtburg.ts walks the real DAT terrain). Walks now also answer promptly
  when there is no way: a search that walked every point it could reach says the ground is closed in (with its
  area), a walk back where it stood 30 s ago, no nearer, stops ("went round in circles"; for a goal over 60 m off, out
  on the landscape, only once the next 35 m have been searched with jumps and drops too, 2026-12-24), a coordinate out in open
  sea is refused before a step, and a stuck walk names open sea or an unclimbable slope on the line to the goal
  (host `navTerrain`). An attack whose run-up finds no way ends as `target-lost` with the reason. `stay_with` waits
  only for a fellow *behind* you (two players both walking with it used to wait for each other), and says when they
  stand still (12 s) or head elsewhere instead of waiting 45 s. **`ac_follow`** follows a player (within N m,
  re-aiming, standing while they stand; with no duration_s it runs until they have stood beside you 30 s, at most 10 minutes, then answers "still following": the old 120 s default ended a follow every two minutes mid-journey, Bulwark 2026-10-16): retail has no follow command (none in the decomp), this is
  VirindiTank's Follow nav / `/ub follow`. `ac_buy` waits for each buy's answer and queues the next (ACE refuses a
  service while the vendor `IsBusy` casting the last one); `ac_vendor` marks services (ItemType TYPE_SERVICE
  0x100000: "service: casts it on you when you buy it; not a scroll"), and with `target=<the vendor>` opens that vendor first with ac_use's own use (walk there, use) when it isn't the open one: eleven `vendor target=…` calls were refused as an unknown argument in one segment (2026-10-16). A give that went through drops a busy notice from its reply ("You can only move or use one item at a time" was another give's, sent a quarter-second later). `ac_loot` waits for peace mode to really take
  (a mode change asked mid-swing goes out later and cut the server's walk to the corpse short) and Uses once more if
  nothing opened. `ac_attack` on a monster that just died says so and where its corpse is. `ac_give` that the
  server cancels ("… can't be given - action cancelled": its walk to them was cut short; coins are not special)
  tries once more, then says what works. `ac_inventory` lists each side pack's contents under it and says when a
  pack is empty. The daemon answers any call within 240 s ("still in progress" for a long walk): Node's fetch gives
  up after 300 s with a bare "fetch failed". Checked, not bugs: chat lines and `seq` printed twice came from the
  agent's own `sed` ranges overlapping; a focus still burns Prismatic Tapers (ACE `SpellFormula.GetFociFormula`: the
  scarab plus tapers by power); an Orb wielded with too little Arcane Lore stays wielded with its spells off (ACE
  `TryActivateSpells` → `CheckUseRequirements`).

- **The night batch (2026-10-12, Arcanist + Bulwark in Dungeon Fern 0x01B3 and Holtburg Dungeon 0x01F6).** Fleeing
  didn't move: `walk_to "15m east" flee=true` aimed into the rock past a corridor wall and stood still through four
  escalating searches (box, wider, jumps, straight for the goal; ~250 points a second headless) while drudges killed the
  mage, and the result said "you kept going". Under attack a search now stands at most 1.5 s; no way to the point means
  the farthest open point it reached (an offset like "15m east" is a direction: walked as far as the way goes, attacked
  or not), else an answer at once with the open ways (`Open ways from here: N 20+ m, S 12 m…`, a straight probe each
  compass point). A stall under attack is 1.2 s, and hemmed in by monsters (they block a body; the probe leaves them
  out) says who and where it's open (since 2026-12-25 with nothing hitting you too, after about 20 s: fight or wait, then
  walk again; NPCs' and pets' bodies that close a walk in are planned past, and a spot no step leads off is looked at
  twice more, a second apart, before "closed in"). "You kept going N m" only when the body got 3 m or more from the first hit; else
  "you did NOT get away". A cast stops the player with W still held (CommandInterpreter::MaybeStopCompletely: a held key
  moves nothing until pressed again), so a walk whose body hasn't moved for 0.5 s lets W go and presses it again.
  A dungeon is its own space (host `cellSealed`: an interior cell without SeenOutside): a walk from one to another
  landblock, or to landscape map coordinates, is refused with where the place is ("stopped 34360 m short" six times,
  for a sign outside by the portal). Map coordinates of the dungeon you are in DO walk (2026-10-13): Decal and
  VirindiTank give a dungeon position as coordinates of its landblock's own frame (origin + the EnvCell-frame position;
  a VTank dungeon .nav is a list of them, with Z = metres / 240), and so does `mapCoordsText(me.pos)`. `coordsCell`
  asks host `floorsAt` (cellPath `floorsAt`: the cells' walkable floors under the point) for the room, on the storey
  nearest the walk's `z` (a route point's VTank Z) or your feet, and the walk routes to that cell like any in-dungeon
  goal. The point is never placed by dividing by 192: dungeon frames run outside 0–192 (the Training Academy 0x7202
  spans local y −255..5; a hive route's point at 0x039D is local (51, −56), room 0x039D0156 at z −30, VTank Z −0.125).
  In a building the same lookup puts a coordinate inside it in its room (within 3 m of your storey). Attack lines are placed when they come, on the nearest of that name within reach (a swing
  8 m, more for a body wider than 1.5 m, from you or, with none of the name there, from a place the server was told you are at in the last 3 s: it judges a runner's attackers from behind them (`swingFrom`, BUG.attacker-reach-while-running, 2026-12-26); a spell 60 m, a shot 78 m from a monster in a missile motion style (`world/AttackReach.ts` shootsFromAfar; a thrower holds nothing and faces nobody between throws, BUG.agent-thrower-between-throws, 2026-12-26; one that turned to someone else in the last 5 s is theirs), or wielding a bow, crossbow, atlatl or thrown weapon (read from the host's `wielded()`: held items are out of the world, so `objects()` never lists them) or turned to face you: ACE's ranged monsters TurnTo and stand, and a Sata Sclavus's arrows from 22 m read as melee lines, 2026-10-16), never moved onto another of the name later; none in reach is `hit by a <name> you can't see` (observe, and one `attackers-up` per name), with where the server last placed one of the name in a room out of your sight when the client knows it (in a dungeon ACE shows you no monster in a cell yours can't see, yet its melee checks distance only, so it can hit you through a wall or shut door; its bolts need a clear line from it when it picks the spell, Monster_Combat.GetMaxRange → IsDirectVisible, and walls stop them, so a bolt that reached you came through an opening). A name counts only where the line names its attacker (its start, after "You evaded" or "cast by"): "Dark Marionette grazes …" is never the Marionette in sight (2026-10-18). ac_wait:
  vitals-low at half health by default (`vitals_below=`, `mana_below=`, `stamina_below=` per wait; it was 35%, and woke
  an archer at 14%), any single hit over a quarter of max health (one event per fall: a hit that also crosses 60% or the critical line says both, and a wait's own mark adds none beside it), `attackers-up` and `cast-at-you` (a spell landing on,
  failing on or resisted by you, or a creature within 40 m speaking spell words: ACE Monster_Magic broadcasts them).
  `ac_pick_up` waits for the item in the pack or the server's refusal (a walk_to straight after cancelled ACE's walk to
  the note: "can't be picked up - action cancelled"); a note or book on the ground is read from the pack (ACE's torn
  notes are ItemUseable Contained; ac_use from the pack shows the pages). Shopkeeper Renald the Elder stands in a booth
  (0xA9B40141) reached only through counters: the route ends at the street outside his service window 0x14F
  (`cellPath.counterSpot`), not through the shop's 1 m counter sill. A buy you can't afford says the price and your
  purse (ACE BuyItems_ValidateTransaction refuses with no words); trade notes don't pay (SpendCurrency). A vendor id from
  an earlier listing buys nothing and is answered with that name's items now, ids and prices (the stock gets new ids
  on every open; until 2026-12-19 it was "found again by its name", which bought another item of the name), and a
  decimal id is read as one.
  A portal whose server walk never moved you is walked into; walk_to a portal stops beside it. A dying creature is
  `DYING`, never "hp 32%". The line of fire names what blocks it and counts only objects in the world (not held items or
  released ones); an offline sweep of Dungeon Fern's cells and statics from the DAT (30,000 pairs with a clear waist-high
  line) found no false eye-line blocks, so the liches' "blocked 1.5 m" came from an object: the blocker's name will say.
  Checked, not ours: Bulwark's corpse went in 15 s because it was empty (ACE `Corpse.RecalculateDecayTime`: no items,
  EmptyDecayTime 15 s, with corpse_destroy_pyreals on; a corpse with items lasts max(1 h, level × 5 min)); "Your Arcane
  Lore skill is too low to use that item's magic" is the retail client's own line (decomp :360421); a Risen Soldier
  hitting for 0–2 is its world-DB claws (body parts 2–3 damage, variance 0.75).

- **The late batch (2026-10-12: Arcanist in Dungeon Fern, Jake's Azreath and prod session).** `ac_follow` stood
  Arcanist under the ledge Bulwark had walked up a ramp onto, 6 m overhead: "beside the leader" was across the ground
  only. Indoors (a building or dungeon) a leader 2.5 m or more up or down is not beside you: the follow says so in an
  `[Agent]` line, takes the floor-aware planner's way up (or down), and a follow that finds none ends "X is 6 m above
  you on a ledge or upper floor; no way up to them was found from here". Out on the landscape a fellow up a slope is
  still beside you. A walk to an object right overhead now searches for the way to its floor instead of standing under
  it. Arrows: ACE spawns the missile 2 × (your radius + the arrow's 0.1 m) in front of you at Height × 0.8454, tilted
  by the aim motion (GetAimLevel: normalized z × 90 snapped to 15°), and flies it on the low `solve_ballistic_arc` to the
  target's Height / GetAimHeight (Player_Missile.LaunchMissile, Creature_Missile.GetProjectileSpawnOrigin /
  CalculateProjectileVelocity; `missileArc` in packages/shared/src/combat/MissileRange.ts). `ServerObjectManager
  .missileArcOfFire` sweeps that arc (and the server's IsProjectileVisible check, spawn point back to your eye) with
  lineOfFire's own sweeps; the archer's clear-shot test, observe's target line in missile mode ("your arrow's arc
  would hit that") and the macro's line check in missile mode use it. War bolts keep the straight line (ACE
  CalculateProjectileVelocity: gravity only for Arc spells). A long level shot lobs at AimHigh45 and its apex finds a
  dungeon ceiling the eye line clears. Two "Your missile attack hit the environment." in a row (ACE
  ProjectileCollisionHelper.OnCollideEnvironment) stop the shooting: the attack says so, walks off that spot (2.5 m at
  least) to where the arc is clear, and after two moves gives up as target-lost; such shots no longer count as the
  "server won't attack it" empties. `ac_sell amount=1` of a 38-note stack reported "not sold" while the sale went
  through: it stopped waiting at the client's own "Splitting the Trade Notes (250,000) before selling them" notice. It
  now waits for the coins, the item leaving, or a refusal (ACE Player_Commerce texts). `ac_use` of a portal keeps
  walking while hit and runs into it (`flee=true` does the same for a door, lifestone or NPC); a walk hemmed in by
  creatures while hit steps round them (the open direction nearest the way on that no creature stands in, up to three
  tries, said in an `[Agent]` line) before it says who blocks. The guides say to commit to an exit early: monsters
  body-block. All three eras share this code; nothing era-specific (the 1999 server's missile flight is its own, but
  the "hit the environment" words are the same, targetTracker.HIT_ENVIRONMENT).
  **Closed doors (2026-12-18, BUG.agent-missile-closed-door; Rithwic Crypt 0x01CD, AC1999: 17 arrows into a closed
  Door with a Gnawer Shreth biting through it).** (1) `missileArcOfFire` sweeps solid server objects on through the
  target's body to its aim point (walls and floors still end at its surface), as the bolt's line does: a creature
  pressed against a door overlaps it in our view, and the sweep used to stop short of the door. Line results carry
  `blockerGuid`. (2) A door on the line is named: "no clear shot: a closed Door #701cd036 1.4 m ahead is in the way:
  open it (ac_use target=#701cd036) or go round" (or that it doesn't open by hand). A close-in that arrives with the
  door still on the line ends target-lost instead of shooting. (3) Only a shot of yours that reached the target
  resets the environment-hit count (its blows on you used to, so the count never reached two). After two in a row:
  a closed door on or within 1 m of the line ends the attack naming it and the arrows spent (`shotDoor`; this check
  runs only after the server's own verdict, so a side door never refuses a shot); a move off the spot of under 1 m
  ends it too; else the two moves as before, and every end says how many shots hit the environment. (4) Stamina:
  while an attack is on, falling below 25% raises one `vitals-low` (`ATTACK_STAMINA_LOW`), and the server's "You are
  too fatigued to attack!" (WeenieError 0x3F7) ends the attack, melee or missile, with target-lost and what restores it.
  **A target at your feet (2026-12-18, BUG.agent-missile-melee-floor; Cave of Alabree 0xA4B4, AC1999: four Gnawer
  Shreths bit an archer to death from a ramp a step below him while the attack "closed in" on "the arrow's arc would
  hit the floor or ground 0.6 m out").** (1) The pre-shot test flies the launch of the server family in use
  (`missileServerFor(getString16Wire())` → `missileArc({ server })`). ACE / ClassicACE: as before (the spawn point
  2 × (radius + arrow) ahead, tilted by the aim motion; a 75° down aim starts the arrow 0.3 m ahead at shin height).
  GDLE, GDL and the AC1999 server (`gdleMissileArc`; CMissileAttackEvent::CalculateSpawnPosition /
  CalculateTargetPosition / CalculateMissileVelocity): from Height × 0.75 over your feet, pushed Setup radius + arrow
  radius + 0.1 along the straight line to the aim point (Height × 1/6 low, 1/2 medium, 5/6 high), velocity offset / t
  with z + g·t / 2. On the cave's real cells the ACE launch refuses 229 of 676 floor-to-ramp pairs within 2.4 m as
  "the floor or ground", the GDLE launch 150 (targets under the floor's lip); flat ground and the Old Warehouse
  (0x0165) agree on both. (2) A target that is on you (within 4 m, heights and all, and hitting you or come at you to
  within reach: `onYouInReach`) is shot from where you stand whatever the test says, a closed door apart; the reply
  says so, and the server's "hit the environment" twice in a row moves or ends the attack as above. A close-in stops
  and shoots when the target reaches you.

- **What an assessment said, on the monster's line (2026-12-18).** A level-6 archer died to Red Phyntos Wasps (Frost
  Bolt I) knowing only their name and level. A monster's line now carries `assessed: max health 40`, and
  `, stamina 60, mana 30` (maximums) when the assessment succeeded, from any Assess Creature answer the client has for
  that creature: `ac_appraise`, the player's own examine, or observe's quiet level look (`itemRecord.ts`
  `creatureVitals` / `assessedText`, `AgentObject.assessed`). Current values are left out: they were true when it
  was assessed. Every era sends the same profile (ACE `CreatureProfile`: Health / HealthMax even on a failed roll,
  the rest with ShowAttributes; the AC1999 adapter builds it too); on the AC1999 server no quiet look is sent
  (webac#20), so the line shows after an `ac_appraise`.
  - *The kind, once one of it is known (2026-12-19, AGENT.known-monster-facts).* An archer asked for "level, max health
    and damage per hit" on the nearby list. Level was already there (`[monster L6]`), an assessed creature's own health
    too, and `seen: … hits up to N` for the kind's biggest blow. Added: a creature not assessed itself reads `its kind
    assessed: max health 40` when another of its **name and level** was assessed this session (`AgentApi.kindHealth`;
    two of them with different health read `35–40`; another level of the same name reads nothing, since it is another
    weenie), and the kind's blows read as a range once two sizes landed on you (`seen: hits 4–9`, `seenKinds.minHit`,
    kept per character like the rest). Nothing is guessed: a record from before the least was measured keeps
    `hits up to N`. The numbers are the server's own lines and assessment replies in every era.
  - *No spells before the first cast.* No assessment lists a creature's spells: ACE `AppraiseInfo.BuildSpells`
    returns at once for a Creature, and the 1999 spell-name string belongs to the item section. `seen: casts …`
    (below) stays the only source, after the fact. A creature's spell book lives only in the server's database.
  - *No aim-height hint.* Checked for "aim high at flying things": the Red Phyntos Wasp's Setup 0x02001121 has the
    same ground-up collision spheres as a human (z 0.49 and 1.17, r 0.5; height 1.68), so collision geometry does not
    mark a flyer, and ACE aims a missile at `target.Height / GetAimHeight` and picks the body part from the server's
    body-part table (the wasp's is even at every height). Only its selection sphere (z 1.44, r 0.42) sits high. A
    hint from that would be a guess, so none was built.
- **The fight's tally on a kill (2026-12-18).** The `target-died` event of a creature you had an attack order on
  says, right after "died": `[fight: 7 attacks (5 hits for 38, 2 evaded, 1 hit the environment), hits on you
  meanwhile: 3 for 21 (Red Phyntos Wasp 3 for 21), now HP 23/44, ST 31/60, 112 Arrow left]` (`AgentApi.fightTallyText`,
  added in `push`). It is counted from the server's lines since the newest attack order on it, by the creature's name
  (the lines carry no id, so a namesake fought in the same seconds is counted with it; "hit the environment" lines
  name no one). No order of yours, or no attack of yours in the lines: the event is as before. The notes after it
  ("X is on you …", "next=true: …") still end the text, and the tally holds no "; " (those notes are parsed from
  there). The attack call's own answer does not carry it.
- **What a kind of creature was seen doing (2026-10-12).** Jake's archer judged Tusker Worshippers (level-V bolts) from a
  world-DB read, and the pair met Dungeon Fern's liches (Frost Bolt II for 40) as if they were drudges. observe now
  adds `seen: casts Frost Bolt II (40), Drain Health Other II; hits up to 6` to every monster of a name, and its target
  line, built only from the server's lines this session (a spell's damage line, "X cast S on you", "… due to X casting
  S on you", "X fails to affect you with S", spell words heard, a blow's damage). Per kind, kept for the session
  (`AgentApi.seenText`). Fellows' fights don't reach your chat (retail shows only your own combat lines), so only what
  hit you counts. Same in all three eras.

- **The Holtburg Dungeon batch (2026-10-13, Arcanist + Bulwark, Dungeon Fern and Holtburg Dungeon 0x01F6).** About a
  third of the session was "where are you?". `ac_follow` stood still (12 s, three times) beside a fellow `walk_to` reached
  at once: a walk took any point within the goal's reach as reached, doorways included, and a follow's reach is 4 m, so
  the doorway 0x01F60224 → 0x0233 two metres off counted as passed and no way round was searched, while a row of
  bookshelves (statics 0x02000183) stands in that doorway; W pushed into the shelves. A doorway (or a door to open) is
  now reached on it (`legWithin`), and a doorway no search gets into is routed round through the others first (it joins
  the walk's `closed` list), before wider searches (tests: the real 0x01F6 cells and statics). Fellows read "out of sight
  (was 0 m away)" crossing 0x01F60289 / 0x027A → 0x0269: the agent hid a creature whose cell isn't in your cell's
  VisibleCells, but those lists aren't even symmetric (ACE PlayerCommands /objsend's note) and ACE keeps sending a
  mover's positions to every player that knows it. A creature the server placed in the last 5 s (`heardAt`, set with
  `ServerObject.serverPlaceAt`) is in view whatever the PVS says; `stay_with` walks on through a fellow beside you
  dropping from view for up to 10 s; `map` and `fellows:` read the same list. The fellows line says `up/down N m`.
  Names: a corpse "Corpse of X" ranks under anything else unless "corpse" is asked for (a cast at "Claude Bulwark" took
  his corpse; with only the corpse here the answer says he isn't in view), remembered places in your landblock come before
  ones elsewhere ("Surface" took Dungeon Fern's exit), and a creature or place whose name the query has words beyond is
  no match ("Holtburg Dungeon Directions", a sign, took the "Holtburg Dungeon" portal; an item named with its material
  still matches). The cast's no-line-of-fire refusal and the archer's clear-line test name the blocker. A cast's reply
  leads with its outcome (fizzle, resist, damage) on the line after the head, before the incantation (a fizzle printed
  last was cut off by `| head`); a bolt with no damage line, no resist and no kill says `no hit seen` and the distance, and
  `repeat` stops after two such bolts running. Point-blank bolts at a Spikey Armoredillo (7 at under 2 m, no damage line,
  00:19:46–00:20:48Z) and at Skeleton Warriors (2026-10-14, 1.5–1.6 m, twice at Door #70145010): not a distance
  limit (see Line of fire: ACE's own physics hits at point blank) but an obstacle between the bodies, a closed door
  above all, which the old line-of-fire sweep could not see that close. It now sweeps the bolt's real path, and a bolt
  that still does nothing names what is in its way ("Door 1.4 m from you is in the bolt's way"). A close one (under
  2.5 m) with nothing in our view's way says the server has a wall or door between you, or the creature elsewhere, and
  to step back about 3 m so it follows you out; two from the same spots and the next cast at it is refused until you or
  it move (a Drudge Lurker "wedged in a wall" in Daiklos, 2026-10-16: two Flame Bolts at 1.6 m did nothing, the first
  two from 4 m back killed it). `until_health` takes a fraction or a percent (0.4 was 0.4%). `ac_pick_up` waits on
  while the server's walk to the item keeps moving you (up to 45 s), and a no-answer says how far it is. The blank
  Parchment was blank: weenie 365 has no page data (max 1 page; vendors sell it), so "(it has no writing)" is right. The
  attack's first answer says how far the target is, on which floor, and which fellow you'd be left far from. An attack
  whose swings report nothing at all three heights (a ghost, #80004cf6) ends with `target-lost` instead of cycling
  heights for 120 s (attacks ACE ends ActionCancelled never cycle heights; two in a row with a shut door or wall on the line
  to the target end it naming that: Silver Rats behind Arwic Mines doors, 2026-10-15) (each change had reset the 20 s give-up), and every attack end now raises an event its suggested
  wait hears. `/tell Name text` without a comma is retail's "Use comma after the name for targeted chat." (DoTell
  @ 00577e40); `ac_say` now says how to write it. `*blush*` is not in the end-of-retail ChatPoseTable (0x0E000007), so it
  prints as typed: retail. `/sit` (or `/wave`, any pose typed as a command) is no retail command: the client sends it
  on and ACE answers "Unknown command: sit"; `ac_say` doesn't send it and says to type `*sit*` (the pose), and for
  resting the Sit key (`ac_press key="Sit"`, G): ACE's Creature_Vitals.GetStanceMod gives health and stamina 2.5×
  sitting (Crouch 2×, Sleeping 3×) and half rate in a combat stance or running (the pose's SitState gets nothing).
  Crouch / Sit / Lay Down and chat emotes in a combat stance are refused with retail's "You can't sit down while in
  combat mode" etc. (CMotionInterp::DoMotion; the 1999 client.exe has the same lines). AC1999's ChatPoseTable strings
  carry a NUL (AcStrings): the 1999 overlay translates it now, and before that no pose matched there. A `use_on` cut short by your death says so. Checked: 2–3 fizzles of 5 Level III buffs at skill
  110–120 is ACE's (and retail's) sigmoid, SkillCheck.GetMagicSkillChance (factor 0.07, difficulty = Power 100):
  67–80% success before Vitae, about 48% with 10% Vitae on the skill. All three eras share this code (the walk, names,
  casts and attack messages); nothing era-specific.

- **Gear check on what comes in (2026-12-19, AGENT.gear-compare).** An archer asked that a looted piece be compared
  with what is worn. `ac_gear` already had each pack piece's note (`gearNote`) and `ac_equip` its swap text
  (`equipSwapText`), but both read "appraise … to compare" until the caller had appraised each piece. Now
  `gear.ts wearCompare` compares armor **by body part** (the sum of every worn piece covering the part, ACE
  `Creature_BodyPart` GetArmorLayers, now against with the piece on and what it takes off gone: `wearReplaces`, the
  coverage rule `equip` already applies) and says BETTER / WORSE / MIXED / the same, and which parts would go bare.
  `ac_loot` and `ac_pick_up` add it as a `gear check` line for each armor, clothing or shield piece that came in (at
  most 3 a call), after a quiet appraisal of the piece and the worn ones on the parts it changes (at most 6 requests,
  1 s, each item asked once a session: `AgentApi.gearAppraise`); `ac_equip` makes the same quiet appraisal first, so
  its swap text has both armor levels. Nothing is ever put on by the check. An armor level no appraisal has said is
  "not compared", never guessed; weapons and jewelry get no check. The same in all three eras (AC1999's ObjectCreate
  carries ValidLocations and Priority, its appraisal ArmorLevel). A routine's own loot and equip are unchanged (the
  check is on the player's calls only).
- **Gear is compared without the spells cast on it (2026-12-25, BUG.gear-compare-counts-buffs).** An appraisal's numbers
  have the item's enchantments in them, and a wielded weapon's your auras (ACE `AppraiseInfo`, `ArmorProfile`,
  `WeaponProfile`; GDL and AC1999 the same). A worn 100 in Impenetrability VI read 300, so a pack piece of 239 was "61
  LESS" and was sold. `ownFigures.ts` is the one place that takes them off (armor level, the seven protections, weapon
  damage, modifier, speed, attack, defense, elemental damage, mana conversion), for `ac_gear`, `ac_equip`, the gear check
  and the bulk sale; `itemSpellMods.ts` is the spells' amounts, made by `tools/build-item-spell-mods.ts`.
  - The lines read "AL 100, 300 with the spells on it now" and "without the spells cast on them"; `ac_appraise` adds the
    own figures of an enchanted item. A piece's own cantrips always count; an ordinary spell of its own doesn't (a
    stronger cast replaces it) and is said: "+150 from its own spell while worn".
  - ACE lists the spells on an item. GDL and AC1999 only mark the figure as enchanted (highlight bits): the figure an
    earlier appraisal without spells gave is used (`AgentAppraisal.own`, kept with the appraisals), else the answer
    says it can't be told, gives no verdict, and a bulk sale keeps the piece. So does a figure at the server's limit
    (a protection of 2, a speed of 0).
  - Rules a player wrote on a value (VTank, UtilityBelt, Mag-Tools fields) read what they always did.

- **`ac_heal`: one healing-kit heal (2026-12-19, AGENT.heal).** A kit heal was a look for the kit, a stance change, an
  `ac_use_on`, another after "You fail to heal yourself", and `ac_attack` again. `AgentApi.heal` strings together what
  was there: the quiet restorative appraisal, `useOnNow` (busy / jump waits, `peaceForKit` where the stance has no
  bandaging motion, the server's answer awaited) and `breakOffAttack` / `noted` (the attack starts again after).
  - *The pick* (`pickHealKit`): of the appraised health kits, the most expected health at what is missing now
    (`rechargePlan.kitExpectedGain` = chance to succeed × the middle of the heal range, capped at the missing), the
    lower HealkitMod on an exact tie. The rule is the server family's (`host.fallServer`, read off the wire):
    ACE / ClassicACE Healer.cs DoSkillCheck + GetHealAmount (Healing + BoostValue, × 1.1 trained / 1.5 specialized,
    against missing × 2, × 1.1 in a combat stance; heals Healing × HealkitMod × 0.2..0.5); GDL / GDLE / the AC1999
    server Healer.cpp:147-205 (Healing + BoostValue with no training multiplier, against missing × 2 × heal_combat_mod
    (default 1.3, Config.cpp:387) in a combat stance; heals boosted / 10 .. boosted × HealkitMod / 3.5). The macro's kit
    choice (`planRecharge`) now gets the family too, so its Healing-kit threshold reads the right chance on GDLE worlds.
  - *Bounded.* `tries=` uses at most (3 by default, 6 at the outside); only "You fail to heal yourself" is used again;
    silence, a refusal, death, full health or the first success end it. Full health, no kit or Healing untrained use
    nothing and say what else restores health.
  - *A potion or food* whose appraisal says it restores more for certain than the kit is expected to is named in the
    answer (`restoreBoost`: its own BoostValue; no ranking constants).
  - With Healing untrained `restoreOptions` offers no kit at all (every caller: the low-health hints and ac_heal's
    "Instead:"), since both servers refuse one; ac_heal then names only what works, or says to rest or buy potions.
  - The vitals hints (`restoreOptions`) now read "a kit: ac_heal (…; you carry …)" and no longer say "restores up to N"
    of a kit (a kit's BoostValue is its roll bonus, not what it restores).
  - A heal that runs past a call's early answer ("still in progress", 30 s for a stream player) raises its answer
    as a `task-done` event ("heal: …", `saidLate`, the late-use rule), so `ac_wait` hands it back.
  - Limits: an operator's own `heal_combat_mod` / `heal_variance` are not visible to the client (the defaults are
    assumed for the chance said); the GDLE family's ± heal_variance and both families' critical heal are left out of
    the range said.

- **`ac_hunt`: one fight from the pull to the loot (2026-12-19, AGENT.hunt).** An archer's kill was `ac_attack`, an
  `ac_wait`, a look for who had joined, `ac_loot`, and a health check between each. `AgentApi.hunt` is no second
  fight: it calls `attack` (its own closing: a missile weapon moves to a shot, melee runs up) and, on the target's
  `target-died`, `loot` on the corpse where it fell (`corpseAtLastSpot`, waited for up to 6 s). Meanwhile it watches,
  ten times a second, what the answers' ATTACKED line reads (`attackersOfMe`, the events) and stops at once
  (`stopAttacking`, or the loot's task cancelled) when anything other than the target attacks you (hit or miss) or
  your health is under `until_health` (default 0.6, the repeat cast's). The target's own blows never stop it. Two or
  more on you already, or health already under the mark: no attack is made; one other on you: the attack is broken
  off at once and said. Also ends on the attack's own `target-lost` (out of ammunition, no clear shot, …), `max_s`
  (180 s, at most 480), or another order taking the attack's place. One answer: the kill with the kill event's fight
  tally, the loot's own answer (and the gear check), `hitsOnYouText`, vitals, the limits, why it stopped. Stricter
  than `ac_cast repeat=true` on purpose (that one casts on through a mild newcomer; a hunt is one fight). Like
  `ac_heal` it is no task of its own: past a call's early answer its end is a `task-done` "hunt: …" (`saidLate`).
  Same in every era: nothing in it is era-keyed (the attack and loot under it are the era-aware parts).

- **A routine's kills are the server's own word (2026-12-25, BUG.routine-kills-undercount).** One KillerNotification
  (0x01AD) reaches the killer for each kill, on every server family, whatever killed it (a blow, a ring's splash, a
  spell still working after you turned away). `RoutineEngine.heardKill` counts it once. The count came from target-died
  events before, raised only for the attack target and the last one cast at, so a group dying together counted short. A
  death of something you fought without that notice is not counted while another player is in sight (their kill), but
  its corpse is still looked at; with nobody in sight it counts (a summoned pet's kill, for which ACE sends none).
- **`ac_sell all=true`: the loot across the vendors in view (2026-12-19, AGENT.sell-all).** Selling a hunt's loot was
  `ac_inventory filter=sell`, an `ac_vendor` per shopkeeper to learn what it buys, and an `ac_sell items=` each.
  `AgentApi.sellAll` reuses the sale: a vendor's window opens as any sale opens it (`vendorReadyForTrade`), and each
  vendor gets one list sale (`sellListBody`).
  - *What is offered* (`sellAllKeeps`): `filter=sell`'s rule (`isSellable`: never anything worn or wielded, money,
    trade notes, packs, valueless, unsellable or Retained items), minus what a player keeps whatever a vendor pays: the
    junk rule's `KEEP_TYPES` (keys, gems, scrolls and books, spell components, mana stones, salvage), attuned or bonded
    items, food, potions and healing kits, ammunition for the launcher held (same AmmoType, goes in the ammunition
    slot). `keep=<regex>` keeps more; `match=<regex>` offers only those names; `dry_run=true` is the plan with nothing
    sold. The answer lists what was kept and why.
  - *Each line has its own money (2026-12-31, BUG.agent-sell-pay-late).* ACE takes the goods first and sends the coins
    and the purse total after, so a vendor's line could read "for 0 pyreals" and the next one hold both sums. A sale now
    waits up to 2 s for its pay (none when it is there already). Pay still missing reads "(its pay has not reached your
    purse yet)": look at the purse, don't sell again.
  - *Your own gear stays (2026-12-25, BUG.sell-all-sells-hand-equipped).* Two reasons, one shared rule
    (`format.ts bulkKeepReason`), each said in the answer, and `ac_sell item=` sells the thing anyway:
    1. `AgentItem.yours`: you wore or wielded it since this page loaded, or it is on the loaded routine's Items tab
       (an entry by name protects one item of that name). It holds for every path that picks items by itself: sell-all,
       a routine's Sell by Loot Rules, `/ub autovendor`, `/ub vendor addsellp`, `/ub give` by pattern, `/ub ig`, the
       routine's salvaging, Mag-Tools' auto add to trade, and the full-pack advice.
    2. `AgentItem.gearKeep` (`sellGear.ts`), sales and that advice only: a weapon, caster or armor piece you could use
       that is not clearly worse than what holds its slot. Clearly worse is no figure higher and at least one lower
       (average damage, damage modifier, elemental damage, mana conversion, attack, defense, imbues, a rend, slayer or
       major cantrip the other lacks; armor by `wearCompare`), both sides by their own figures (below). A figure that
       can't be told, or less armor that is more against some damage type, keeps the piece. Gear whose
       skill you have not trained or whose wield requirement you miss sells, and of the pack's own only the best of a
       kind stays, so a hunt's junk still goes. Not weighed: element, speed, lesser spells.
    `AgentApi.bulkInventory` appraises what it needs quietly first (up to 5 s); what stays unread is kept and said.
    *Limit:* what was worn is the page's memory. After a tab reload or a login in a new page only what is worn then
    counts, and the comparison and the routine's Items tab protect the rest.
  - *Tools stay (2026-12-25, BUG.sell-all-offers-ust).* The same rule keeps, by item type and never by name, the Ust
    (TinkeringTool 0x20000000), keys, keyrings and lockpicks (Key 0x4000, or a Misc item used on keys) and mana stones
    and charges (ManaStone 0x80000), where the sale picks by itself: `ac_sell all=true`, `ac_inventory filter=sell`, the
    full-pack advice. A Sell rule the player wrote wins, as in VTank: Sell by Loot Rules and `/ub autovendor` sell the
    keys, lockpicks and stones it matches, and hold back only the Ust and gear of yours (each said once), besides what
    they never sold (packs, foci, the shortcut bar, gear not clearly worse than what you wear). A hand-over the player
    typed (`/ub ig`, `/ub givep`, the trade add) is the same. A second copy is kept too. Crafting tools (a Splitting Tool) are
    typed Misc like any trophy, so nothing sent tells them apart: put one on the shortcut bar or name it in `keep=`.
  - *A routine wields only its profile's items*, as VirindiTank does (docs/vtank-macro-behavior.md §5), so it puts a
    weapon you equipped by hand back in the pack when that isn't listed. Its log says so, once an item, and that adding
    it to the profile's items (`vtank.items`) changes it.
  - *What a vendor takes*: the client's own sell-list rule (`vendorSellRejectionReason`) on the merchandise ItemType
    mask its ApproachVendor sent (`AgentVendor.buys`), remembered per vendor id for the session once its window has
    been seen (`vendorsSeen`, noted by `ac_vendor` too). A vendor never opened is unknown: it is visited to find out
    (nearest first, after the known ones that take something left) or named in the answer as "what they buy is
    unknown"; nothing is guessed from its name.
  - *Bounds*: vendors within 80 m, `max_vendors` 4 by default (8 at most); stops when a monster attacks you or a walk
    is interrupted.
  - *`notes=true`*: at a visited vendor that sells trade notes, the largest note the purse affords is bought with the
    existing buy (`buyReported`), again while one is affordable (5 at most). Each line says the price paid (the purse's
    drop) over the face (the amount the note's own name carries): "575 pyreals: 75 over its face of 500 (15.0%)".
  - *Every item not sold has its reason on its own line*: the vendor it was offered to and the server's words (or
    that it said none), the visited vendors that do not buy its kind, a vendor that buys it but was not reached
    (max_vendors, the stop), vendors in range not opened yet (unknown), or that no known vendor in range takes it.
  - On a GDLE-family world a vendor that does not deal in magical items refuses anything with mana; the line says so.
  - Same code in every era; the profile, the item types and values are the server's.
  - *A full pack (2026-12-24).* ACE makes a sale's payout into new coin stacks, one free slot each, before it takes the
    goods (Player_Commerce.HandleActionSellItem), so with no slot free every sale at every vendor is refused. The answer
    says that, names something to part with (nothing is dropped for you), and asks no other vendor. With a slot or two
    free and a big payout it sells in parts that fit. `ac_sell` of one item says the same.

## What makes it play, not automation (Claude's view, 2026-10-07)

Jake asked whether a Claude would enjoy playing this way. The honest answer after a session through the
Academy and into Holtburg: **the first hour, yes. Coming back depends on three things the tools must
provide.**

- **What worked:** the quest chain reads as a story in text, which is Claude's native medium (the Greeter,
  the Foreman's wasp wings, the Blacksmith's stolen bellows, Jonathan's "once you leave the Academy, you
  cannot come back"). Problem-solving felt like play.
- **What didn't:**
  - The world arrived mostly as a list ("Drudge Skulker [monster] 14.2m ahead-left"); a dozen screenshots
    in a whole session.
  - The pace is inverted: combat happens without the player (the page swings), while crossing a room is
    several tool calls.
  - Nothing carries over: the next session doesn't know who Samuel was or why the bow was sold.
  - Nobody else was there.
- **So the tools provide, in this order:**
  1. **Memory per character:** a journal (goals, places, people, events) that `start` shows and the
     agent keeps up (`note` / `journal`).
  2. **Looking:** `look` returns the screenshot *and* the observation in one call. The skill says to look
     at every new place and whenever the text list is not enough to picture where you are.
  3. **Other people:** tells, players nearby and fellowships are the point. Several Claudes (profiles) and
     Jake on his own account can play together, and the skill says to answer people.
- **Also true:** as QA it is excellent. A fresh agent with only `/play` found more real friction in
  15 minutes than code reading did.

## No cheating (Jake, 2026-10-06)

"None of this should allow cheating, just automation to play the game." Hard rules, enforced in code:

- **Only what a player can do.** Every action goes through the client's own UI paths (select, use, attack,
  cast, chat, inventory placement, raise via the same XP-cost tables). No packet the UI couldn't send.
- **Only what the client shows.** Observations come from the client's own state: objects the server sent
  (what the radar knows), creature health only for the selected target (the HUD's health query), levels
  only when the server has told us. No weenie class ids, DB reads or server internals.
- **A plain player account.** Local ACE auto-creates accounts as admin (`DefaultAccessLevel: 5`); the
  daemon demotes each agent account to AccessLevel 0 before its character exists (else the name also gets
  the admin "+"), and `say()` refuses `@` server commands outright.
- **Real movement.** Walking holds the movement keys and steers; no teleports, no speed changes.
- Automation (the routine engine, later) follows the same rules: it automates play, it never adds powers.

## Architecture

```
 Claude (MCP: tools/ac-agent/mcp-server.ts)   CLI (cli.ts)    [later] automation panel, plugins
            \                                    |                 /
             '--- tools.ts (one tool table) -----'                /
                          |  HTTP 127.0.0.1                      /
                 daemon.ts (Playwright, owns the window)        /
                          |  page.evaluate                     /
          window.__acAgent  =  packages/renderer/src/agent/AgentApi.ts   <---'
                          |
       the client's own state + the same action paths the UI uses (identical packets)
```

- **AgentApi** (`packages/renderer/src/agent/`): observation (`observe`, `inventory`, `spells`,
  `characterSheet`), an event ring (`events`, `waitFor`), and actions. Actions call the functions the UI's
  own buttons/gestures call, so the server sees exactly what a human's client sends; nothing here is a
  protocol shortcut. Motor tasks (`walkTo`, `attack`, `loot`) run inside the page each frame, because an LLM
  thinks in seconds and AC runs in real time: the LLM sets intent, the page executes reflexes.
- Enabled only with the `?agent` URL parameter (or the debug-tools gate). It is a non-retail layer and
  off by default (CLAUDE.md "Always Match Retail's Defaults").
- **Its work runs only while an agent runs** (AGENT.idle-no-agent-work, Jake 2026-11-04). The API object exists
  for every automation player (the Decal plugins are built on it), but its watchers (creature sampler and
  background level looks, door / buff / fellow watchers, object diff, remembered places, chat parsers, the
  `[AC:Chat]` console line) run only while `AgentApi.agentRunning()`: the `?agent` API exposed, Claude on for
  the tab, or the API's own work under way (a task, a wait, an attack order, held keys, a routine loaded).
  Idle, its tick is the routine engine's stand-by upkeep and the death event UtilityBelt reads. When an agent
  starts, `wake()` rebaselines: a monster already coming at you is raised from the next looks (~1 s) and its
  level asked for then or at the first observe. A new watcher goes in the running tick, not `idleTick`,
  unless a player-facing plugin needs it with no agent (tests/verify-agent-idle-no-agent-work.ts).
- `format.ts` renders results as compact text (nearby objects with distance + direction relative to
  facing, e.g. `#80001a2b Drudge Skulker [monster L5]  14.2m ahead-left (NW)  hp 100%`).

## Walking: `ac_walk_to` and `ac_map`

Targets: an object, a remembered place, map coordinates (with or without the comma, any spacing: "42.6N, 33.6E",
"42.6N 33.6E", "42.6N33.6E"; one reader for walk_to, the routine documents and the stream tools, `@ac/shared
mapCoordsText`; half a pair such as "42.6N" is refused, never searched as a name), an offset ("10m NNW"), or a room by its cell id
(`target=0x01850148`: the floor under the cell's middle; an id the landblock hasn't says which ids it has). From
the landscape, a building's room or an outdoor cell (0xXXYY0001–0040) of any landblock is a target too: the walk crosses
the landscape and takes the building's doorways once in its landblock; a cell of a landblock not loaded yet is walked
toward by the landblock's middle until it loads (a dungeon's cell then says which portal took you there, if one did). `./world-query` prints cell columns in hex and `lore` lists the rooms a monster is
placed in: Bulwark converted the DB's decimal 25493832 to "0x01850248" by hand and Daiklos's Mu-miyah floor
read as unreachable, though the doorway route walks there (2026-10-16). A fellow out of your sight in a
dungeon (ACE stops placing a player in a room yours can't see; the fellowship's updates carry no place) is
walked to where the client last placed them, and `ac_follow` follows on from there when they are in sight.
A monster the client has let go (out of the rooms in sight of yours) that you saw in the last minute, in the landblock
you are in, is walked to the same way: `X #id is out of sight (your client let it go); going to where it was last seen:
20 m N of you, 4 s ago`, then whether it is in sight from there (`AgentApi.monsterLastSeen`, 2026-10-16).

**Portals are never entered unasked.** The planner keeps out of every portal's disk (its part radius + 0.8 m), but a
body at a run carries metres past a waypoint between two looks, and Bulwark, standing in the ring of seven housing
portals SE of Holtburg (landblock 0xABB1: 27 such rings stand by towns, 354 outdoor portal pairs under 12 m apart),
ran past a waypoint 2.8 m from the Holtburg Wilderness Settlement Portal and through it (2026-10-16 21:18Z). Each tick
`portalGuard` (agent/portalAvoid.ts) walks instead of running when a portal's disk lies on the next 4 m of the heading,
and lets go of forward and plans again when the body is inside a disk heading nearer. If the only way on goes through
a portal, the walk stops saying so (`kept out of <portal> …: ac_use a portal to go through it`). A portal that still
takes you is named in "went through a portal on the way (X, which this walk was not sent to …)": report it.

**What you use by a portal** (BUG.agent-server-walk-through-portal, 2027-01-01). The server walks you straight to what you
use, loot, pick up, give to or use an item on, through any portal on the line. With one there, the agent walks first to a
spot in the object's reach and clear of the portal (`AgentApi.portalSafe`), then sends. When there is no such spot (a
thing on the floor right behind a portal) it sends nothing: "… not picked up: nothing was sent: X #… is 0.6 m
from Portal to Arwic #… (a portal, …)".

**A cell with a portal in it** (`walk_to 0xB070010C`; BUG.agent-walk-to-cell-with-portal, 2026-12-31). The walk ends in the
cell, 5.5 m from the portal where the cell has such a floor point, else as far as it has (at least 1 m past the walk's
disk), on the side it comes in by (`portalAvoid.clearCellSpot`), and says so: "arrived (N m from the middle of cell …);
that point is 3.0 m from X #…, a portal, so the walk stopped outside its edge …". A cell with no such point on that side (the
portal fills the doorway or the corridor) is not entered: "stopped short of cell 0x…: X #… (N m W of you), a portal, stands in
it and leaves nowhere clear of it to stand on this side … ac_use it to go through". `ac_use` on the portal goes through as
before; `walk_to` the portal ends at its edge.

**The server may run the body itself, and hears of a pace change only if told.** ACE does for a PK (`Player_Tick.cs`
`FastTick => IsPKType`), ClassicACE and the GDL family for everyone: its copy runs on the last commands until the next
MoveToState. The client sends none when the hold-run key alone changes (retail's SetHoldRun @ 006b3370; a player's Shift
stays that way), so when the agent slowed from a run to a walk the copy ran on at 15 m/s into the portal, our body 11 m from it on the
recorded walk (local ACE, a PK, 2026-12-31). `AgentApi.pressHost` is the one place the agent's Shift changes: with a movement key
held it asks for that MoveToState (`AgentHost.reportPace` → `MovementSync.sendPaceChange`), once a look at most. Held back only while a use sent during the
movement is unanswered (on ACE a MoveToState ends the walk to it). Every slow-down gets it: portals, arrivals, take-offs, a
held motion's Walk. A turn has no message of its own either (up to 1 s until the next position report): a turn away from a
portal within that second's run is reported at once (`enforcePortalSentinel`); other turns are not.
`tests/_harness/serverCopy.ts` simulates that copy from the real MovementSync's messages; use it for any walk near something
the server acts on by touch.

**`line=true` (casters, archers).** `within` alone counts as arrived across a wall: "arrived (5.0 m away)" and the next
bolt refused "no line of fire" (Arcanist, Mountain Keep, 2026-10-16). With `line=true` the walk also needs an open line
of fire (`AgentHost.lineOfFire`): within range but walled off, it closes in 1.5 m at a time (round the wall, as the
planner goes) until the line opens. On another floor, or right behind a wall from it, getting nearer across opens
nothing, so it goes on by the doorways to the target's room and stands at the first place in range where the line is open
and stays open. With no such place it does not arrive: `ok` is false, and the answer says what shuts the line, which floor
and cell the target is in, and how far that is by the doorways (or that no doorway route leads there). Before 2026-12-23 a
range of 5 m or more counted through the floor: "arrived" at once, 6 m over the monster. It is an
option, not the default, because walk_to doesn't know you mean to shoot (a fellow, an NPC or a melee approach needs no
line). Without it, an arrival beside a monster still says when the line is shut and suggests line=true.

`walkTo` (packages/renderer/src/agent/AgentApi.ts) gets you there the way a player would, and every check
uses the client's own movement collision:

1. **The doorway route.** Into, out of and between interior cells it follows the cell graph
   (`agent/cellPath.ts`): each doorway's floor is a waypoint. A floor opening is passed **up** only where a
   stair or ramp climbs to it, and **down** as a fall onto the floor under it, only when your health takes
   the fall and only when no walk round is within 30 m. A cell with no floor (the air over an atrium or a
   pit) is never crossed. Banderling Ruin (0x01E0), 2026-10-10: the route used to go straight up through
   the atrium's 6 m ceiling opening instead of round by the corner ramps.
   A doorway into such a floorless cell, when the route's next step is the fall through it, is not a
   waypoint: the walk goes from the doorway before it straight to the fall, and its search finds the edge
   (or the rail) to drop or jump from. The AC1999 tutorial's balcony fence stands in its doorway over the
   training pit, and the walk to that doorway's point never arrived (§0.12 of docs/vtank-parity-gaps.md,
   2026-10-11).
   A fall no drop or jump reaches (a rail higher than your Jump clears: that fence is 2 m, too high below
   Jump 65) is routed round by stairs, ramps and doors. A locked door on the way is unlocked with a key
   from your pack (use the key on the door, then open it); with no key, the walk says where one lies.
   From the landscape it goes in by a doorway the ground reaches (`CellDoor.grounded`): the terrain is at
   the door's feet, or the walkable surfaces outside it (the building's porch, a landblock static's ramp
   or steps, from LandblockInfo) join a step (StepUpHeight) at a time down to the terrain. A door on a
   porch no stair reaches is used only from up on that porch, or when no grounded door gives a route.
   Nanto's scriveners' hall (0xE63D), 2026-10-11: four doors 5 m up, and the way in is 0x0161 at the top
   of the ramp static 0x020002F8. The graph counts the EnvCells LandblockInfo says the landblock has, so
   a streamed cell still in flight leaves it incomplete (rebuilt next time) instead of silently cut short.
   A doorway whose sill is over a step (0.6 m) above the floor on your side costs 100 m of route (`SILL_PENALTY_M`): a
   window slit 2 m tall passes for a doorway by its height, no walk climbs it, and at best a hop is found after the two
   searches on foot (~17 s). From the other side it is a step down and costs nothing. A doorway found blocked is left out
   with those within 2.5 m of it, or alone when that would leave no way (Abandoned Tumerok Site 0x0284, 2026-12-23).
2. **Each leg.** A straight walk when the probe says it arrives; else a path search round walls, door
   frames and furniture (`agent/navPlanner.ts`, a 12 m box round the leg). When that search ran into its
   box, a **wider** one (35 m); out on the landscape, when that too ran into its box, a **far** one (a 2 m
   grid, 150 m round start and goal: a town wall whose gate is over 100 m off); when there's still no way on foot,
   one that may **jump and drop**. The far search's way round is kept as waypoints (each leg planned again
   from where a stall leaves the body), and the walk's time limit grows with it. Arwic, 2026-10-15: the
   north wall (landblock 0xC6A9, face at local y ≈ 98) has no gate; the gates are west (y 70–75) and south
   (x 46–50), and every walk to the Mines portal 43 m beyond it ended in one corner
   (tests/verify-agent-walk-town-wall.ts). A goal over 60 m off is walked in straight 35 m stretches, and
   one with no way on asks for the far search first (at most two that find nothing in a walk), before going
   as far as it can or turning aside: Yanshi (0xB470) is walled 98 × 128 m with one gate, in the south
   wall, and 9 of 16 walks out of it ended at a wall after 80–270 s (2026-12-23,
   tests/verify-agent-walk-walled-town.ts). Past 250 m it searches for a point that far along. Its probes
   step 0.5 m, not frame by frame, and each leg of its way is probed at the run's own frames before it is walked.
   When that search finds no way it is asked once more with the shut gates on the landscape taken as open (hand-openable,
   not known locked, not already tried): the walk goes to the gate on the way it finds, opens it and goes on. An open way
   round is always tried first, a locked gate is pressed once, and one only a lever opens is never pressed. Timaru's fort
   (0x1DB6), 2026-12-24: its one way in is a shut gate in the west wall (tests/verify-agent-walk-shut-gate.ts).
   A shut door in reach across the way is used before any of the wider searches. A gate that stays shut is followed by the
   way round to the next one; when every search ends at a door the server said is locked, the walk ends there, naming it
   and, from its heading, the side it was not tried from (ACE opens a locked door used from behind, Door.ActOnUse). A
   search that found no way answers for the same one for two minutes, across walks, while no door or body it saw has
   changed (2026-12-24, Dryreach 0xDA75: tests/verify-agent-walk-stands-at-locked-door.ts).
   Locks (BUG.agent-walk-locked-door-loop, 2026-12-26): before walking round to shut gates the walk looks at them quietly
   (the same appraisal a routine's OpenDoors asks), so gates that are locked are named without a visit. Without an
   answer, or on the AC1999 server (a look turns you), each is tried once by hand; a door that stays shut through two
   silent uses there is noted as locked too. A door known locked is no way in from its front, wherever you stand: the
   "opens from behind" rule counts only for a way that comes to it from behind (out of the town, or on through a house).
   It is forgotten when seen open, when a look says unlocked, after ten minutes without news, or while you carry a key
   not tried on it; up to four keys are tried on one door.
3. **Jumps and drops** (`agent/jumpPlan.ts`). A player can't walk off a ledge (the client's edge slide
   stops it), so going down a level, across a gap or up onto a platform is a jump. Where the walk stops
   short, the planner flies the jumps the client would: a standing long jump (charge started standing
   still, the forward key pressed during it, Shift for a walking jump), the launch from your own Jump
   skill and load, the flight through the real collision at 30 Hz. It keeps a jump only if a slightly
   shorter or longer charge lands on the same floor, and only if the landing's fall damage (ACE
   `HandleFallingDamage`: none below a 12.7 m fall) is at most half your current health, less a margin
   for a bludgeon weakness. Each jump costs 8 m of path, so a walk round that isn't much longer wins.
   The walk then goes to the take-off (the last metres at a walk), stops, re-aims the charge from where
   it actually stands, faces the way and jumps. A landing off the plan re-plans from there.
4. **Attacked, or about to be.** A monster starting to come at you ends an ac_walk_to / ac_follow first (stop_on_aggro;
   see "Monsters coming at you" above), and ac_walk_to keeps clear of monsters near the way (avoid_monsters). A kind
   of creature seen only buffing you (every spell it cast on you beneficial by the spell table, no blow landed:
   `harmlessKind`) is no threat to any of these, nor to aggro events: Holtburg's Pumpkin Buffer turns to face you to
   cast its Incantations. One harmful spell or blow and it counts again. Its stacked buffs read
   "…cast X on you, refreshing Y" (ACE's suffix), and what each kind did to you is kept per character in
   browser storage (`acAgent.seenKinds.<name>`), so a page reload doesn't make it a stranger again. A
   third party is never told of a creature's cast on someone else (ACE sends the Magic line to the
   caster and the target only), so a fellow's buffer counts once it has buffed you. Indoors
   both stop before taking you within the server's wake range (ACE 18 m, GDLE 40 m) of two or more monsters not yet awake, naming them: a
   pit's pack, before the ramp down or the drop in (Hollow Lair, 2026-10-16).
   A hit, miss or evade line aimed at you (the `attacked` event), or health falling below
   half since the walk began, ends the walk at once: `stopped 12.3 m short: you're under attack (…)`.
   Fight, heal or run, then walk again (`attack`'s own run-up fights instead). Crossing a landblock edge
   or stepping out of a doorway goes on; only a teleport (40 m in one tick) ends a walk as "went through a
   portal".
5. **Stuck.** A door the walk opened that stayed shut (locked, or opened only with a key or a quest item,
   like the Holtburg drudge statue's Pedestal Weak Spot) is a wall: the route is planned again round its
   doorway (`RouteOptions.closed`), and it is never tried twice. The doorway behind you, near the same door, still
   counts when the probe walks back out through it (`RouteOptions.walksTo`: Yanshi Tunnels' locked doors stand in
   cells 0.5 m deep), and a walk whose only way is a door it just found locked ends there, a step back from it, naming it. A door nobody
   has tried isn't known to be locked. A walk to a cell id with no `within` goes on to the cell's middle (0.7 m) when a
   way leads there and no shut door is beside it; 2 m off is often the doorway before it. No way at all: a closed door **on the way** (in a doorway still ahead on the route, or ahead
   on the line to the leg's aim; never the one you stand in or one off to the side), then a wide search
   straight for the goal (jumps included). Stalls back off, sidestep, and give up on the fifth.
   **A building in the next landblock** (2026-12-18, BUG.walk-neighbour-building-stall): from the landscape, a goal
   in a room of a building in ANOTHER landblock gets that building's doorway route at once, planned in the
   building's landblock frame (`planRoute`: `host.route` asked with `fromCell` = that landblock's outdoor cell and
   where you stand in its frame, outside 0–192), and map coordinates over a building of another landblock resolve
   to its room (`coordsCell`, only a cell `cellSealed` says is a building's). Before, both waited until you stood
   in the building's landblock, and a building within a last leg of the border was never reached: the leg was a
   straight line into its wall and the walk stood through the search ladder (30 s + 30 s + 60 s + 30 s wall
   clocks) with its door shut 29 m off (AC1999 South Rithwic Outpost: walk_to "7.6N, 58.4E" and walk_to
   Brentsella the Collector each stood over a minute, the task still "walking to …"). use / give / attack
   run-ups plan with the same route. While a walk stands for a search, its task line says so after 3 s:
   `walking to X (51 m S to go; standing 12 s while it searches for a way round)`.
   A walk that ends stuck where an earlier walk toward (about) the same goal ended says so ("this route
   keeps ending here …: walk 2 toward there to stop at this spot"), with the open ways from there.
6. **Arrival.** `within` (default 2) under 5 m means beside it on its floor; 5 m or more is a range to stand at, by
   the straight distance whatever floor it is on, with a note when the line to it is blocked. It is judged along the
   stretch run since the last tick, so a slow frame rate never hops the body either side of the goal. An offset with
   no `within` ("1m north", a line-of-fire hint's spot) is a step: arrived within a quarter of it (0.25 m to 2 m),
   and the last metres of one 5 m or shorter at a walk. Before, "1m north" answered "arrived (1.0 m away)" standing
   still (Daiklos, 2026-10-16). Offsets and `ac_turn` take all 16 compass points (`NNW`, `west-southwest`) and
   degrees (`"10m 330°"`, `"10 m bearing 330"`). A walk to map coordinates that ends short adds how far the point is,
   where you are and the map's scale: 0.1 is 24 m, 1.0 is 240 m ("1489 m short" of Daiklos from Holtburg was right).
   With `stay_with`, a fellow who passes you on your own way (within the leash of your line to the goal) leads: the
   walk goes on after them. Only one going past on a parallel way, farther off your line, ends it ("went on past you
   on another way").
7. **Uses, pick-ups, loots and melee run-ups.** The server walks you to an object in a straight line (ACE
   MoveTo). When the client's own collision stops that line short (a wall, a fence, a building between),
   the walk above goes first and the request after; with a clear line the server's walk is used as before.
   A turn or jump by hand (`ac_turn`, `ac_jump`) ends a walk or follow under way, as `ac_move` already
   did: the walk no longer steers the body back after the player moves it. `ac_turn` takes compass words
   (`east`, `NW`) and `left` / `right` / `back`.

The trace (browser console, `[AC:Agent] walk …`) logs each leg, search, jump (`walk drop 6.0 m from … facing
0°, walking, jump key held 150 ms (power 0.15); landing … in 1.4 s`) and landing. The result says what the
walk did: `arrived (1.2 m from Dread Mu-miyah); on the way you dropped off a ledge (6.0 m) and jumped once (a gap or a
platform)`. An arrival names what its distance is from: the object (centre to centre), `the spot` for "5m north", the
coordinate, `the middle of cell 0x…`, or `where X was last seen` when the walk went to a last-seen spot (2026-10-17:
"arrived (0.1 m away)" at a Dread's last-seen spot read as being on it, with it 5 m W).

A last leg to an object with a reach (a portal, a lifestone, a statue) is straight when the line reaches its reach: its
middle is inside the disk the walk keeps from portals, or inside its own collision, so the probe to the middle always
stopped short and every such leg searched (the Al-Jalima flee walk to the Town Network portal stood searching while it
was killed, 2026-10-17 19:53Z).

**Line of fire is to where the server has the target.** The client plays a monster's MoveTo out on its own, and a Dread
the server held a storey up can run down to you in your view. When the copy here and the server's last position split
by a storey (2.5 m) or 6 m across, `lineOfFire` checks the server's spot too (walk_to `line=true`, the cast refusal and
the arrival note all read it) and says "where the server has it: 12.9 m off, 6 m up" (Mountain Keep, 2026-10-17).
Since 2026-12-31 (BUG.agent-line-from-stale-server-place) the server's place is its last word on the monster: its last
position, or, when later, the spot beside you from which it swung at you. ACE swings only within 0.75 m between the two
bodies and sends no positions while a monster is stuck to you, so an old place ("19.4 m off") had bolts refused at one
hitting the mage. Only the monster's own swing motion counts, seen here within a swing's reach: not a hit line (it names
a kind, and another of the name may have landed it), an arrow or a spell. A position sent after the swing counts again.
The refusal gives the place's age from 3 s on ("19.4 m off as of 8 s ago"), and an open spot, near you or beside a
fellow, must be open to the server's place too.

`ac_map` draws the floor you can reach from where you stand, and with the jump physics also:
`v` a ledge you can drop off (the fall is one your health takes), `!` a drop that would hurt too much, and
`J` floor only a jump reaches. The legend gives each object's distance and compass direction (as
`ac_observe` does) and its floor when it isn't yours (`18.6 m NE, 6 m down`). You don't need to jump yourself: `ac_walk_to` the place and it jumps and
drops on its own. `ac_jump hold_ms=… forward=true` is the same jump by hand (1000 ms = a full charge).

### Floors that hurt (`~`)

`agent/hazards.ts`, BUG.agent-hazard-floor-unseen (Matron Hive West, 2026-12-29: a routine healed and fought on in an acid
pool, 218 health to 92, told only of creatures' hits). A hotspot (weenie type 13) hurts whoever's body touches it, every
few seconds. The client gets one plain line on the default channel ("You suffer 33 damage from acid!") and the vital, in
all three server families; no hit notice, so no attack. ACE also plays TriggerActivated on a sent one just before its line.
About half of them are never sent (their Visibility property), so:

- **Where it is.** A sent one: the object, with the reach of its Setup's cylsphere / sphere x scale plus the body's 0.48 m
  (`setupTouchShape`; an acid floor reaches 7.2 m, past its 10 m room, so it hurts in the next room's doorway too). One
  that hurt you makes every object of its name a hazard; a sent, UiHidden field named for it (Acid, Mag-Ma!, Flames) is
  taken for one before it hurts. One never sent: the spot you were hurt at, 2.5 m round, more as it hurts elsewhere,
  less once you stand there three cycles unhurt. Kept for the page's life; nothing is looked up in the world DB.
- **Said** as `FLOOR DAMAGE (the place you stand in, not a creature): acid, 31-34 health about every 3 s, 5 hits; step off
  it, 4 m NE (ac_walk_to target="4.2m 45°")` in ac_observe, at the head of the next answer (its own line beside ATTACKED),
  in `ac_routine` status / watch, and in brackets on every low-health alarm and on a walk that stops for lost health.
  Standing in one with no routine to step off wakes every wait. Periodic damage (an effect on you) and falls are named
  apart, as OTHER DAMAGE: moving away ends neither. Health that falls three times in 20 s with no line is said too.
- **Stepped off** by `AgentApi.stepOffHazard` (walkTo, the one mover): the nearest clear floor in a straight walk, else
  back the way you came. A running routine does it before healing, looting, buffing or fighting; so does an agent's walk
  that is cut short in one. Never while you act by hand, with the routine paused, or on the way through. With no way out
  it says so once a minute, fights and heals on, and tries again every 10 s.
- **Kept out of.** A melee routine leaves a monster standing in one (a caster or bow shoots it; one you picked is fought),
  loot leaves a corpse lying in one and says so, and the hemmed-in step never steps into one.
- **Walks** go round (`kept out of acid on the way`), by other doorways too; when the only way leads through they walk
  through and say so. A goal inside one is walked to. `ac_map` draws `~` over the floor of the known ones.

## Plan: one layer for Claude and for the built-in Decal

The agent API **is** the automation layer's state/event/action API (Decal's CharacterFilter /
WorldFilter / EchoFilter / ACHooks, typed). Front ends sit on top and never reach around it:

| Front end | Speed | Uses |
|---|---|---|
| Claude playing (this doc, phase 1) | seconds per decision | observe, task-level actions, `waitFor` |
| Routine engine (Decal replacement) | every frame | events + actions directly; VTank-style rules |
| Claude configuring | n/a | reads/writes routine **data**, inspects live state to tune it |
| Plugin API (later) | every frame | sandboxed subset |

### Claude as configurator, not just player (Jake, 2026-10-06)

"I don't ask you to play for me, I just ask you to configure my routine(s)." So routines are **data**:

- One versioned JSON document per routine profile (`schemaVersion`, routines/metas as state machines of
  condition→action rules, nav routes, loot rules, buff sets, combat settings, service-bot config), with a
  validator in `packages/shared/src/routines/`. The editor UI
  (docs/mockups/automation) is a view over this document; VTank `.met/.nav/.utl` import converts into it.
- **Per account** (Jake, 2026-10-06): routines belong to the account, shared by all its characters, and
  readable/writable from any device and by any Claude session. ACE has no store for client data, so they
  live with the bridge, keyed by server + account. **How a session proves the account (2026-10-07):** the
  bridge reads the game server's CharacterList, which ACE sends only after the password check and which
  names the account as the server knows it (AC1999's names it too). The page asks over its game socket
  with the text message `routines`; the bridge answers a token for that server/account (valid while the
  session lives, plus 10 minutes), and `GET`/`PUT /routines` with `Authorization: Bearer <token>` read and
  write that one document (PUT validates: 422 with the issues). Pinned bridges store under `local-<era>`,
  the id the agent tools use, in `~/.acjs-agent/routines` (`BRIDGE_ROUTINES_DIR` / `ACJS_ROUTINES_DIR`), so
  `ac_routines` and the client see the same files. A production bridge keeps none until
  `BRIDGE_ROUTINES_DIR` names a volume. Client: `packages/renderer/src/agent/RoutineSync.ts`; bridge:
  `services/ws-tcp-bridge/src/routines.ts`. The client never keeps the only copy in browser storage.
- Agent API gains `routines.list/get/put/validate/run/stop/status` and a `dryRun(routine)` that evaluates
  rules against the live observation without acting, so Claude can explain "this rule would fire now".
- **Shipped (2026-10-07):** the document format and validator (`packages/shared/src/routines/`), a worked
  example profile, and the store (`services/ws-tcp-bridge/src/routineStore.ts`: `~/.acjs-agent/routines/<server>/<account>.json`,
  `ACJS_ROUTINES_DIR` to move it). Claude configures with `ac_routines action=list|show|explain|example|validate|set`
  (`account=` / `server=` for any account; no session needed); `action=export kind=met|nav|utl` hands a profile back
  as a VirindiTank file's text (`out=` also writes it locally; docs/vtank-formats.md §5). `set` validates and refuses an invalid document
  with the path of every problem. `ac_routine run` loads the profile through the game client from the bridge
  (it says "from the bridge"), falling back to the local files on a bridge without `/routines`.
- Configuring **Jake's** routines needs no game session at all (edit the account's documents through the
  bridge API with the CLI/MCP `ac_routines_*` tools); tuning them live attaches to his running client
  (daemon `--attach <CDP endpoint>`) or to an agent session on the same account.

### Rules / policy

Tiers from `docs/automation-and-plugins.md` §5 (info → attended automation → service bots → attended
combat → unattended), declared by the server and enforced under the agent API, so neither Claude nor a
routine can bypass them. Local ACE: everything allowed. **playwebac.com (Jake, 2026-10-07):** the agent
API is on there with `?agent` ("okay with agent tools in prod"), but the Automation panel, `/automation`, the
HUD strip and `[Automation]` chat reports are not ("not the command or UI yet"): `agentApiEnabled(search)`
vs `automationUiEnabled(urlOverridesAllowed)` in AgentApi.ts. The daemon logs in on its own only to local
servers (its URL needs the dev-only ?bridge/?account overrides). On playwebac.com it plays a character you logged
in yourself (`attach`, above). A public server's own rules on bots come first, and agent-driven characters should
identify themselves.

## Phases (tasks `AGENT.*`)

1. **Play, phase 1 (done):** AgentApi observe/events/actions, daemon, CLI, MCP, `/play` skill, live-verified.
   Navigation: straight lines outdoors, cell-graph doorway routes within/into/out of/between buildings and
   dungeon cells (done). Remembered NPCs/vendors/portals by name (done; AGENT.landmarks extends it to
   places never seen, from map markers).
2. **Every era (Jake, 2026-10-07):** `start era=<id>` for the classic servers (ClassicACE CustomDM /
   Infiltration, GDL Classic Dereth) and AC1999, each against its local server (docs/dark-majesty-support.md
   lists the containers), with per-era account handling and chargen. AGENT.eras.
2b. **Character choices (done):** `ac_start heritage= gender= template= town= seed=` through the chargen's own handlers.
2c. **Custom builds and allegiance (done, 2026-10-09):** `ac_start attributes="coordination=100, focus=100, self=100,
   strength=10, endurance=10" skills="Weapon Tinkering=trained; Armor Tinkering=trained; …"`. Attributes go through the
   profession page's sliders and locks, each kept once set. Skills go through SetSkillLevel, and the list is the whole
   build: paid skills it doesn't name are untrained, free ones stay. The end-of-retail SkillTable prices specializing a
   tinkering skill at 1003 credits, so a new tinkerer trains them; there is no Tinkerer template. `ac_allegiance
   action=show|swear|break [target=]` uses the allegiance pane's own gate (UpdateSwearButton: IsPlayer, no patron,
   not already a member). The server walks the vassal to the patron, and the patron answers its "would like to swear
   allegiance to you" dialog with `ac_dialog button=Yes`. A name already in use stops `ac_start` within seconds with
   the server's retail message. Multibox recipe for "a tinkerer sworn to my main": the main plays attached, the
   tinkerer as a second profile (§11 of docs/hosted-agent-connector.md). On a public server each account is the human's own.
3. **Routine data model + per-account store:** schema, validator, bridge `/routines/<account>`, client
   load/save, `ac_routines_*` tools (Claude configures without playing).
4. **Routine engine (running, 2026-10-07):** `RoutineEngine.ts` on the agent API; `ac_routine dryrun|run|status|stop`.
   Loot rules run per corpse item, first match wins; an item whose deciding rule reads value, burden or
   appraisal text is Appraised first (name- and type-only items are not). `train { plan: [{ stat, upTo }] }`
   (with `unassigned-xp-above`) spends XP round-robin over the plan. The client loads/saves the account's
   routines through the bridge (done 2026-10-07). **VirindiTank files import** (`ac_routines action=import
   files=a.met,b.nav,c.utl name=…`, or the editor's Import from VirindiTank…; formats: docs/vtank-formats.md),
   and the engine runs what metas use: VTank's macro (`macro` + `settings`: fight / loot / buff / walk the
   loaded route), VTank's once-while-true rule firing (`ruleFiring: 'once'`), call/return states, watchdogs,
   load-route, landblock/cell, portal, death, vendor and route-finished checks, monster counts, `/vt opt set`
   and friends, and meta expressions. What still can't run comes in switched off with a note naming it.
5. **Automation panel UI (shipped 2026-10-07; rebuilt to the mocks the same day after Jake found the first cut "incredibly confusing"):** `/automation` opens it in the panels window (the Vitae panel's
   retail shell): profile, status, Run / Pause / Stop / Edit…, module switches, Stats; a HUD strip under the
   vitals while a routine runs; the editor window (states + rules as When/Do, loot, buffs, routes) saves through
   the bridge. `ui/automation/AutomationPanel.ts`. Dev / URL-override builds only (not playwebac.com yet); the
   mockup's Combat / Service pages wait on routine data for them. Agents use it with `ac_click` on screenshot
   coordinates.
6. **Headless host:** pull game state out of main.ts so `@ac/network` + the state model run in Node without
   a renderer (cheap always-on agents and service bots).
7. **Long-lived agent players:** per-character memory (goals, map knowledge, relationships), Agent-SDK
   loop with a fast model for reflex decisions and a stronger one for planning, fellowships of agents.

## Learnings (append as they come)

- **Play it, then fix what the player hits.** The best test of this layer was a fresh subagent given only
  `/play`. Its report found the attack loop restarting the server's approach, `use` with no feedback,
  reload confusion, and walls between it and NPCs. Rerun that after big changes.
- **Retail does the repetition.** One attack request, and Repeat Attacks (on by default) keeps swinging.
  Re-sending every few seconds restarted ACE's MoveTo chain and a fleeing thrungus was never reached.
- **The server's MoveTo is a straight line.** Indoors, `use`/`attack`/`give` walk the cell route first.
- **Reloads.** A dev-server reload kills the session silently and loses unsaved position, since ACE saves
  on logout only. Hence the snapshot Vite, the retry + NOTE, and the waited-out logout on `stop`.
- **Lost is not dead.** A target leaving view (fled, out of range, reload) is `target-lost`. `target-died`
  only when the client saw the death start (isDying).
- **Selling goes through the sell list.** Calling the Sell callback directly skipped the vendor's
  acceptance check, and a sell sent while the player is still busy from the vendor Use is dropped by ACE
  without a word. Wait for not-busy, then report "sold" only when the item has left the pack.
- **Run up to far targets.** A server's own approach over a long uphill run can give up (GDL: AttackDone, no swing, at 46 m); `attack` walks within 2.5 m of anything over 12 m away first.
- **Doorsteps.** Aim at a point outside a building's doorway, not its centre, or an agent behind the building walks into the wall.
- **Eras differ in small ways.** 1999 teleports a new character into its tutorial dungeon right after login, so a walk issued at that moment sees its target vanish; just retry.
- **Profiles are machine-wide.** `start` with a profile another session is using attaches to that session's player (acjs-ea's `mage`, 2026-10-07); it now says so. Use a profile name that's yours.
- **From the 1999 run (acjs-ea):** the snapshot Vite runs without HMR (a page whose Vite went away reloaded into the next one on the port); a kill counts when the corpse appears or a kill line names the target (1999 deletes the object with no death start); `cast` defaults self-only spells to you and never targets a selected item; `start template=` picks the profession; `loot` takes `target`.
- **Dungeons need jumps.** Many go down a level only by dropping off a ledge, or across a gap or onto a platform only by jumping; a walk that only walks stalls at the edge. The cell route also has to know that a ceiling opening no stair reaches is no way up (Banderling Ruin, 2026-10-10).
- **JSON nulls.** An omitted trailing argument arrives as `null`; treat `!= null` as given.
- **Dialogs block.** Server popups (the Academy's tutorial boxes) sit modal until answered (`dialog OK`).
- **Holtburg's outskirts don't start fights.** Their spawns are the world DB's `-noaggro` variants
  (`mitescion-noaggro`, `drudgeskulker-noaggro`, `banderlingyoung-noaggro`… Tolerance 64 = Retaliate), so a
  monster standing next to you there is not an aggro bug. Elsewhere the same names come from aggressive
  weenies, and ACE wakes an idle monster only when a player moves within its VisualAwarenessRange
  (Player.CheckMonsters on a position update).
- **A rule that does nothing must not starve the others.** A first rule whose condition held but whose
  action had nothing to do (a met training plan) fired twice a second and the Fight rule under it never ran;
  such a rule now rests 30 s.
- **A corpse line can name a corpse that is already gone (2026-10-14).** ACE sends "Your corpse is located at (…)"
  whenever the death dropped anything, but its default `corpse_destroy_pyreals` destroys dropped coins, so a level
  6–10 death that drops only pyreals leaves an empty corpse that rots in about 10 s (Corpse.EmptyDecayTime). The
  agent forgets the line's spot once it has stood within 60 m of it for 5 s with no "Corpse of <you>" there
  (`AgentApi.CORPSE_SIGHT_M` / `CORPSE_ABSENT_GRACE_MS`), so `my-corpse-within` stops sending you back to nothing.
  The same shape for remembered places: one the server deletes while it is in view (a summoned Gateway rotting)
  is forgotten; one released out of range, or dropped by a teleport, is kept.
- **Follow and walk_to plan alike; a stay_with partner off your way is gone back to; a foe of a moment ago stays a
  target (Mountain Keep, 2026-10-17).** A follow plans the way to the leader with walk_to's own planner (planRoute's
  doorway route, bridges, drops and leaps, then the legs), and plans again when the leader goes into another room or
  is `FOLLOW_REPLAN_M` (4 m) on from where they stood at the last plan while the walk is still searching; its
  "no way to them" waits until the leader has stood still through the searches (a follow had aimed every search at
  where Bulwark was in mid-jump). A leader (or a walk_to's creature target) standing where the collision has no
  floor under them says so ("stands where the game's collision has no floor under them (open air, 6 m over the
  floor below)"). Indoors, a `stay_with` fellow who stands still for 12 s off your way (another floor, or no
  straight walk between you) is gone back to once (`STAY_WITH_REJOINS`), then the walk goes on from beside them;
  the same at a drop's edge with them still on the floor above; the chain's legs push no task-done of their own.
  A creature that attacked you or stood on a fellow in the last 30 s (`RECENT_FOE_MS`) stays one `ac_attack` goes
  after once the client lets it go: to its last placement (`monsterLastSeen`), then the attack once it is in sight
  there (a `target-lost` event if not); observe's target line says "it attacked N s ago".
  A leader the client has let go but the server placed in the last 5 s (`released()` false: in a dungeon the client
  keeps only the rooms in sight of yours) is followed on as in sight; only one not placed since stands the follow
  (then on to their last placement for a fellow, or "went out of sight" after `FOLLOW_LOST_MS`). The "is N m below
  you; no way down to them was found" lead is only for a follow that searched and found none, never over an
  out-of-sight stop (Mountain Keep 20:29Z, 2026-10-17: tests/verify-stream-split-2026-10-17-2029.ts).
- **A leap your jump failed is left out of your routes for 30 min (2026-10-17).** A leap of the doorway route whose
  take-off no jump search found, or whose jump came down in the gap, is remembered per character and landblock
  (`AgentApi.leapsFailed`, `LEAP_FAILED_MS`) and passed to the planner as `cellPath` RouteOptions.noLeapTo (that
  direction only: by its landing doorway). A later walk that needs it ends at once with the cut-off answer, which
  names it ("the doorway route there needs a 7.1 m leap over open air, and your jump didn't make it N min ago …").
  Mountain Keep's 0x01D20340 from the halls under the walkways is reachable only across the 7.1 m corner leap over
  the pit 0x01D202A7 from the 0x02A6 side (~400 m, 100 doorways); the locked door #701d2021 (0x01D201A6) is on no
  route. (2026-10-18: "Bulwark finds no take-off there" was the take-off search's grid, laid from where he stood; it is
  laid again from a step aside now (`LEAP_REGRID`) and his jump makes the leap, as it did live at 03:20:59Z. A take-off
  search that finds none for a leap you made this session no longer leaves it out.)
- **Walks and uses from the 12:07Z stream reports (2026-10-17).** Each with its evidence in
  tests/verify-stream-reports-2026-10-17-1207-walk.ts:
  - A monster in a combat stance is awake (ACE `Monster.Sleep` sets NonCombat): the pack stop ("monsters not awake
    yet") skips it, and one in a combat stance within 4 m of a fellow you walk to counts as on them (`fightingBeside`),
    since a swing in place leaves no MoveTo once the aim memory runs out. A kind below your level seen only nicking you
    (at most 5% of your health a blow, no spell that hurt: `nickOnlyKind`) is no pack either.
  - A leap that comes down on its own take-off is tried again from another spot along the edge (`JumpSearch.skipFrom`,
    0.3 m apart), up to three, and not at all with no stamina. `drop=true` matters only with `stay_with` or a melee
    run-up; a plain walk_to plans drops itself.
  - `ac_use` refuses at once what the server marks unusable (ItemUseable No; the Pumpkin Buffer, wcid 32205): retail's
    client sends no Use for it. A use's reply never includes another player's words (channels, a fellow's say or tell).
  - Names: "lifestone" matches "Life Stone" (two words run together), and a town in the name narrows the match to that
    town's places, in view or remembered ("Holtburg lifestone"; the town notes are `agent/towns.ts`).
  - A walk to a portal remembered out of view that goes through it is its own portal (the name comes from the object
    once seen, or the remembered place), not "a fault to report".
  - A far walk whose stretch leads into a building's rooms plans the doorways out; a stuck answer names only doors
    found locked in this landblock.
  - A stall where the probe walks on and no creature is beside sidesteps off the wall first (to the side with more
    room): a body a few cm closer to a wall than its 0.48 m radius has its 0.05–0.13 m frame steps refused where the
    probe's 0.15 m steps pass (Monty's Den 0xA9B20113, on the cell DAT). Not at a door being opened or beside a shut one.

- Headed Chromium launched by Playwright on macOS gets the real GPU (`ANGLE Metal Renderer: Apple M3 Max`),
  so a watchable window is free; game-session.ts's "headed hangs" note is about its own harness.
- **2026-10-17, Mountain Keep (0x01D2):** some parts of a dungeon are joined to the rest one way only (drops in, nothing climbs back). A walk with no way there now ends at once saying so, which way the parts ARE joined, the portals you know on your side, and how high your side climbs (the −6 halls under the 0 m walkways lead only up to 0x01D203A5, where a second Surface portal stands). A walk to a point at a portal stops outside its edge and says so; only `use` goes through a portal. A door use's reply waits for that door: another door swinging meanwhile (a monster walking into it opens it) is marked "not by this use".
- **2026-10-17, Shreth camp (0x5779) and Holtburg:** a plugin's chat prints (Mag-Tools' item info) are tagged `plugin` on the event and no action's reply reads them (`AgentApi.replyLines`): every sale to a vendor whose shop re-selects its first item (ACE re-sends the shop after each sale) printed the girth sold earlier. An Other spell whose target type leaves you out (creature-only: Heal Other, Magic Resistance Other) is never offered or sent at you (`spellCastsOnYou`, the client's 0x8107 rule). A use of a carried item that broke off a swing sends a fresh attack once the drink is done, as a player presses Attack again. The quiet-swing height cycling waits for a finished swing (AttackDone 0); before that the server is still running you up to it.
- **2026-10-17 14:11Z, Mountain Keep (0x01D2):** a monster the client "let go" in a dungeon is out of your cell's stab list (ObjectMaint, retail `CEnvCell::grab_visible_cells`, ACE `EnvCell.IsVisibleIndoors` read the same VisibleCells), not out of the server's update range: the refusal now says that, where it was last seen, and that it died when its corpse lies there. `buff-expired` wakes a wait when one of your enchantments ends (the client's "<Spell> has expired.") or an item spell on your gear does (ACE's "The spell … on … has expired.", one event per spell); observe has `BUFFS RUNNING LOW` (2 min or less, from the server's enchantment data) and `spells on your gear` (no timer for an item's spells reaches the client, so it is reckoned from your casts and the spell's Duration, as a player would). Aggro holds a chase that gets no nearer at 20 s whether or not its MoveTo lets up, and one a storey off at 8 s; its walks about the other floor don't count as closing in. stay_with doesn't go back for a fellow standing on the way you came (they can come; they aren't following), and a going-back that ends away from them says so. `/tell Name msg` with no comma after a known player's name gets the comma put in (retail DoTell takes the name up to the first comma; the player's own chat box is unchanged).
- **2026-10-17 17:54Z, Tusker Habitat (0x5B47):** a melee approach the server gives up on or leaves stuck (8 s, no answer, no nearer, the target 1 m+ off your level or past 4 m, no wall or door seen between) is run up to with the walk planner and attacked once more (`AgentApi` fight: `APPROACH_FAILED`, `APPROACH_STALL_MS`). ACE's melee charge (UseChargeAttack, on by default) is a straight MoveTo with no progress give-up for players: on a ramp or a step-down it waits silently (20 s with no swing and no answer, #8000032f 2–3 m below Bulwark), and ends only on a lost target ("Unable to move to object!", WeenieError ObjectGone / NoObject) or 15 m charged ("You charged too far!"). The fight's reply says which, then "running up to it with the walk planner … then attacking it once more"; a second failure ends it with target-lost. An "Unable to move to object!" that comes after your last melee target died is that death's (ObjectGone: the server's approach ending because the target left its tracking), and a `[Agent]` line says so: both of Bulwark's were. ACE's use, pick-up, give and loot walks (`CreateMoveToChain`) never send that text: their failed approach answers UseDone / InventoryServerSaveFailed(ActionCancelled) after 15 s. `ac_press` takes an action by its other names (`input/KeybindActionLookup.ts`): the posture motion an emote input action holds (`key=Sitting` is Sit, `Sleeping` is Lay Down: ACCmdInterp::InitializeEmoteInputActionHash), the name squashed (`ShowHideInventoryPanel`, `lay_down`) or inflected (`Jumping`), and a refusal lists the closest names. Each tool with one time argument takes the others' names for it (`TIME_ARG_ALIASES`): `follow timeout_s=` is `duration_s=`, `wait`/`walk_to` take `duration_s=`, `move` takes `duration_s=` / `timeout_s=` for `seconds=`, `cast` takes them for `max_s=`; `trace`'s `seconds=` (how far back) keeps its name.
- **2026-10-17 18:48Z / 19:18Z, Tusker Habitat (0x5B47) and Viamontian Lab (0x0068):** a follow beside its leader stops at the first hit, flee or not (getting there is done; a leader with monsters on them no longer keeps you standing in the pile), and a walk to a mobbed fellow stops once the hits take you under half. A walk being hit never stands still for a `stay_with` fellow. `stop_on_aggro=false` (walk_to, follow) walks on through hits too, as flee does; the critical stop still applies. A repeat cast already under its `until_health` makes one cast and ends there, saying so (never a refusal for a threshold you set). `use` with a loose restorative name ("Health Potion") while that vital is under 60% (or something is on you) uses the strongest you carry (BoostValue from an appraisal, else price per unit) and says which; otherwise it asks, strongest first. Stamina 0 is ACE's IsExhausted: no defense (every attack lands) and a crawl for a run, and each attack at you in a combat stance costs a point; an "EXHAUSTED" vitals-low wakes any wait while something is on you, and observe's header marks it. A walk's own notes (hit on the way, waited for a fellow) are in its task-done too. Dungeon statics that are only a CylSphere (the Tusker Habitat pole 0x020009A3) collide for movement and line of fire, as ACE's projectile physics has them (tools/ace-physics-harness pairs: 236/237 agree). A way round a doorway no search gets into that is 3× and 10+ doorways longer waits for one wide search for the goal first.
- **2026-10-17 19:50–20:53Z, Al-Jalima and Mountain Keep (0x01D2):** an ACE buy makes a new stack (it never tops up one you carry; retail's pack shows two icons), so `buy` now says where the goods went and what you carry of them in all ("in your main pack: #8000e175 x12 (a new stack); you carry 15 Stamina Elixir in all, in 2 stacks"), and a use's stack line names the other stacks ("gone from your pack: Stamina Elixir (and 12 more in another stack: #8000e175 x12)"). Bulwark's 12 elixirs sat unused all hour behind the old 3-stack's "gone from your pack". A vendor's shop opens after it turns to you (ACE Vendor.ActOnUse: ApproachVendor after Rotate's time), and your own status lines ("You're no longer protected by the Lifestone's magic!", "… has expired.") are no use's answer (`SELF_STATUS_LINE`): a use waits for the vendor's window. Aggro "closing" counts on your floor only. `raise` with `attribute=` / `vital=` / `skill=` naming the other kind raises it and says which it raised and the other by name, from the DAT's SecondaryAttributeTable ("raised Maximum Stamina: a vital, not an attribute; the attribute that feeds it is Endurance").
- **2026-10-18 04:11–05:13Z, doll dungeon 0x029E and Aerbax Haven 0x029F:** the server moves you along the straight line between two AutonomousPositions (ACE `UpdatePlayerPosition` → `update_object_server`), at most a second apart, so a walk round a portal's disk in a corridor never entered the disk while the server's chord ran 0.5 m from the portal (Bulwark through Aerbax Haven #7029e002; reproduced on the cell DAT). Near a portal that isn't the goal the walk now reports the body's place at each bend (`AgentHost.reportPosition`, `portalAvoid.chordNeedsReport`), jumps' take-offs included. A slow frame's run (the page looked every ~0.5 s) is walked for the last metres when one stride would carry it past the reach (`strideSlow`), and a walk to a point turns back once it is 1 m past (`OVERSHOOT_PAST_M`): no more "run past it a little" at cell middles. An offset into rock keeps the farthest open point as its goal through stalls (it went back to the point in the rock: "stuck … walls all round"). A follow doesn't stop for sleepers its leader stands about as near to. A spell named by its skill points to retail's line ("Melee Defense spells are called Invulnerability: Invulnerability Other V", `spellFamilies.ts` from the spell table's descriptions). A second attack order on the same target (the routine resuming after your hand-over) no longer loses its target-died, and no attack request goes at a target that is no longer attackable (the client's "You must select a valid combat target").

- **2026-12-19, an AC1999 level 4-5 archer's two hours on prod (eight reports, one batch):**
  - *Shots at a target above you.* The agent's arc is the server's (launch at 0.75 of your height, the same gravity),
    with the launch speed now the server family's own: ACE ×1 / ×1.2 (fast missiles), the GDLE family (AC1999 server,
    GDL, GDLE) ×0.9 / ×1.25 (`MissileRange.missileLaunchSpeed`). What it does not model is the server's aim at a moving
    target (both lead it along its velocity with Lead Missile Targets on). So after 3 shots in a row "hit the
    environment" at a target beyond the flat range (where the arc rises under 0.5 m: `missileFlatRange`): a target that
    moved 2 m+ during them gets a hold of fire until it is inside that range or stands still (at most 12 s, twice); a
    still one gets a walk TOWARD it to inside that range (halfway first), never a sidestep at the same distance, and
    the reply says "closing to within ~N m". Near targets keep the sidestep.
  - *Food counts as a restorative by its data*, not its name: ItemType Food with BoosterEnum (int 89: 2 health, 4
    stamina, 6 mana) and BoostValue (int 90) from its appraisal. Food not appraised yet is named ("food you carry that
    may restore it … Fried Steak ×2") and appraised quietly, so the next warning counts it.
  - *The deaths line reads every loss line*: ACE's "You've lost 4,948 Pyreals, your Sword, and your Shield!" and
    the AC1999 server's "You've lost 56 Pyreals and your Studded Leather Boots!" (no comma), coins only, items only,
    several items; and a loss line that arrives before the client sees the death is kept for it.
  - *A healing kit on yourself in a combat stance, AC1999.* The 1999 human motion table links the bandaging motion
    (SkillHealSelf 0x1000010E) out of combat only; the server starts it anyway and ends the use in silence after 15 s.
    `ac_use_on` / `ac_use` (and a routine's kit) ask the live motion table (`stanceMotion.styleHasAction`): where the
    stance lacks it they go to peace mode first and say so (you are left in peace; `ac_attack` goes back). End of retail
    and Dark Majesty tables have it in every fighting stance: nothing changes there. Any use-on the server ends with
    nothing done is answered when its UseDone comes ("the server ended the use … nothing came of it"), not after 10 s.
  - *`ac_sell` / `ac_buy` with the vendor far off are one task.* Past the reply deadline the one `task-done` is the
    trade's own answer ("sell: (used X to open its window) sold Y for N pyreals", or "sell: nothing sold: …" with the
    reason); the use that opened the window raises none of its own.
  - *Burden.* A buy, loot or pick-up that takes you over 100% adds "BURDEN now N% (was M%): …" with the servers' rule:
    run, jump and Melee / Missile Defense ×(200% − burden), ×0 at 200%, nothing more into the pack past 300% (ACE
    `EncumbranceSystem.GetBurdenMod`; the GDLE family's `Calc_BurdenMod` / `CalculateLoadImpactOnDefense` /
    `RefuseIfOverloaded`). `ac_attack` says "BURDEN N%: …" while you are over.
  - *`ac_attack` names who else is near*: monsters not in the fight yet within 20 m of you or of the target, by name,
    count and distance ("NOT IN THE FIGHT YET, within 20 m …").
- **2026-12-19, the same archer's death (hits taken between calls):** four hits from a second monster across a kill,
  a loot and a walk, health 33 to 8, and the first word was the walk's "losing health".
  - *Every action's answer leads with the attacks since the last answer*: "ATTACKED since your last call's answer: 4
    attacks at you, hits 4 for 29 (Brown Armoredillo 4 for 29); health now 8/33 (24%); 1 attacking you: …". One place
    (`AgentApi.surface()`: every `{ ok, message }` answer leaves through it), said once, and it takes nothing from
    `ac_wait types=attacked` (its own cursor, `attackedToldSeq`; an observe and a wait that handed attacks back count
    as told). "Who is attacking you" is the same text a wait's pile-up head uses (`attackingYouText`).
  - *A loot, pick-up, give or trade begun with something on you* says "UNDER ATTACK when this began (it went ahead): …"
    first and still happens (a corpse loot is a second or two; fight or leave is the player's call).
  - *A walk's stop for a hit says your health*: "stopped N m short: you're under attack (<the hit line>; health
    28/37)", at the first damaging hit. The rule from 2026-10-11 stays: a walk whose way leads away from everything
    hitting you keeps going and says "hit on the way" (as do `flee=true` and `stop_on_aggro=false`); stopping those
    was tried here and broke that report's case. A walk's head line is the attacks from before it set off (its own
    answer says the ones on its way), and a stop that already names the hit has no head. A monster attacking you is
    no longer a disk the route "goes round".
  - *Every kill of a target you had an order on carries the fight summary*: a kill with no hit line of yours (one blow:
    the server sends the death line only) says so, with the hits on you and your vitals, whenever something hit you
    meanwhile (no hit line of yours and nothing at you: nothing to sum up, most often someone else's kill).
  - *A vendor id is only the item it names in the open window.* `ac_buy` with an id from an earlier opening bought
    the first item of the old id's name (the 110 trade note for the 550's id). Now: "Banker has no #… in the stock now
    open … It was Trade Note then; on sale now under that name: #… Trade Note 110, #… Trade Note 550 …", nothing
    bought. A name that fits several differing items (name or price) is refused with the same list; identical rows are
    one choice, and an exact name wins over a longer one. Inventory ids (sell, give, use_on, move_item) never fell
    back to a name: a number is that object or a refusal.
  - *`ac_equip` says what the server took off.* A wear sends GetAndWieldItem alone; the server takes off the piece on
    that slot and says so after the wield's own answer, so the answer read the worn list too early. It now waits (up
    to 1.6 s, only while two pieces share a slot) and adds, when a slot is left bare: "(Leather Leggings #… covered
    UpperLegArmor + LowerLegArmor and is in your main pack: UpperLegArmor is bare now)".
  - On AC1999 the attackers list, "next=true: nothing else is on you" and the walk's stop for a hit were all blind
    until the Combat-channel fix above (same day): all three read `attackersOfMe` / the attacked events.

- **An action's walk that has to go round gets walk_to's time (2026-12-25, BUG.agent-use-portal-first-walk-fails).**
  `ac_use`, a pick-up, a loot and a buffer's walk waited by the straight line (45 s, or more for a long way on foot
  indoors). Out in a town the way can be three times that (Timaru's fort: 50 m straight, about 140 m round by its gate),
  so the first `ac_use` was stopped on its way in and the second, from inside, worked. Once the walk finds a way round
  the wait is walk_to's own budget for it (`wayRoundLimitMs`), and the straight line's again when that way's gate proves
  locked. A give keeps its fixed time. And a search whose points run out before its box's edge is no answer: the wider
  and the far search still run (it said "walls all round" beside the Timaru Jeweler). `ac_walk_to` never enters a portal.

- **An hour of an AC1999 archer, 13 reports and a wish (2026-12-20, AGENT.archer-hour-1220; progress.md has the evidence per item).**
  - *Walks.* One set of stop rules, `AgentApi.askedWalkRules()`: ac_walk_to and every vendor walk (ac_vendor target=,
    ac_buy / ac_sell vendor=, ac_sell all=true) use it. A vendor walk that stops answers "<vendor>'s window not
    opened: the walk there (N m still to go) …" and opens or trades nothing. An action's own walk (use, use-on,
    give, pick-up, loot: `ACTION_WALK`) stops for a damaging hit and for a monster that STARTS coming at you on the
    way; it does not route round monsters, and one already swinging at you is the hit rule's.
  - *Casters.* A kind one of whose spells took health from you (`seenKinds`, the only source: no description or
    appraisal carries a spell book) is kept clear of by `casterClearM`: 30 m, or 5 m past the farthest it was seen
    casting from, at most 45 (the walk's answer says "it casts: N m"); the aggro stop takes it with no level wait.
  - *What is coming.* A kill's note and every loot / pick-up / give / trade answer name a monster coming at you
    that has not hit yet (COMING AT YOU …). A next=true chain does not attack one still on its way.
  - *Stance.* ac_combat_mode with an attack running ends the attack (and a use's pending restart). A kit's answer is
    never a monster's swing line.
  - *Archery.* "hit the environment" is every non-target collision, the ground included (both server families), so a
    streak at a target that moved is its movement: inside the flat range the attack shoots on (twice an order). With
    the target on you the attack shoots on too: without limit once an arrow has reached it, else 6 shots.
  - *Tally.* Counted from the fight's first order (an order again within 2 min is the same fight); the killing blow
    sends no damage line on either family and the tally says so.
  - *Burden.* ac_inventory says each item's burden; a stack's follows its count; over 100% observe names the heaviest.
  - *Money.* The money line's note and death facts come from the era's rules (AC1999: 110% to buy, face only at the
    issuing vendor, 80% elsewhere; half the coins at every level).
  - *Appraisals.* The page keeps what you carry or wear appraised whatever else is looked at (`rememberAppraisal`),
    and ac_equip slot= reads them as plain ac_equip does.
  - *Resting.* `ac_wait stamina_above=0.8 health_above=0.9`: a `rested` event when every mark is met; aggro and an
    attack wake it first.
- **The same archer's second list, and two tabs on one connection (2026-12-20, AGENT.archer-hour-2; progress.md has the evidence per item).**
  - *New tools in a running Claude session.* `/mcp` answers each POST with JSON and holds no stream, so it cannot
    send `notifications/tools/list_changed` and declares no `listChanged`. Claude reads the tool list when the
    connector connects. What the bridge does: the `Mcp-Session-Id` it issues at `initialize` carries the tool set's
    version (`hostedToolsVersion`: a hash of the hosted tool names and arguments), and ac_status's last line says
    when the set served now is another one. Then the player disconnects and reconnects the WebAC connector in Claude
    (Settings → Connectors) or starts a new conversation; the game tab needs nothing. "No logout tool" was this:
    ac_logout has been a hosted tool since 2026-12-19.
  - *Unknown armor level.* "AL not appraised", never 0 and never "no armor level" (which only a successful appraisal
    with no armor level says); nothing is compared against it. An AC1999 appraisal that fails the skill roll comes
    back with success 0 and its numbers stripped: the row is `appraisalFailed`, the label says so, and it never
    replaces an appraisal that succeeded (`appraisalToKeep`).
  - *Appraisals across a reload.* What you carry keeps its appraisal in this tab's sessionStorage, per world +
    account + character, the newest 200 (`agent/appraisalKeep.ts`); only while Claude or the agent API is on.
  - *Failed-appraisal food.* The same stripped answer made Bread, Cabbage, Apple and Cheese read as "appraised,
    restores nothing" and the stamina warning say "you carry nothing". A failed appraisal is not knowledge: the food
    is named as food that may restore it.
  - *Tally.* "N attacks before the killing blow (…; then the blow that killed it, which the server sends as the
    death line with no damage figure)": a 15-health monster dead after "1 hit for 9" is one counted hit plus the
    kill, on every server family (ACE Player_Combat.cs DamageTarget sends the attacker line only while the target
    is alive; the AC1999 server's OnDealtDamage sends the killer event in its place).
  - *Ammunition.* `agent/ammo.ts`: at 5 or fewer in the slot, observe and ac_attack say AMMUNITION LOW and what the
    pack holds for the weapon. Out of ammunition with such a stack in the pack: the attack wields it and goes on
    (up to 4 times an order). What fits is the items' own AmmoType where both carry one, else only the very
    ammunition that was in the slot, by name (AC1999 rows carry no AmmoType); never another kind. Wielding a stack
    of the kind already in the slot adds to it (seen on AC1999).
  - *A walk that teleports.* A walk hit on the way and then taken through a portal says "<portal> took you through
    to <place>", not "you kept going 38416 m".
  - *Items by name.* One resolver for the tools that part with an item (`needItem`: ac_drop, ac_give, ac_sell, the
    sell list, ac_trade add): the pack item before the worn one (as before), a name only a worn item has is refused
    with its id by give, sell and trade (a drop of it goes on and says "it was worn", as since 2026-10-10), and several pack items of one name that differ (armor level, value, workmanship, material, burden,
    mana) are answered with their ids when the call is the player's own. ac_unequip by name takes the worn one (it
    took the pack copy and answered "is not worn").
  - *Pack slots and notes.* With 5 or fewer slots free the pack line names what takes the most slots. With notes in
    10 slots or more the money line says how many, and which bigger notes vendors' lists showed this session (read
    from the vendor rows' own names, `noteFaceOf`; no table of ours).
  - *Burden.* Over 100% observe's burden figure carries what it costs: Melee and Missile Defense and the skill part
    of run and jump × (200% − burden).
  - *Two tabs.* Each ac_status row names its own character: the tab's state frame falls back to the world's own
    character name when a later character list cleared the entered one (`relayStateCharacter`), and a tab in the
    world with no name is said as that. A character name two tabs share never picks a tab (pass the account). A
    tab registering again no longer fails the calls in flight on the socket it replaces (`AgentRelay.supersede`);
    only that socket's close does. With several tabs a failed call starts with its account.
  - *A cast the server never made (2026-12-21).* A cast counts on the server's word only: your spell words, an
    outcome line of yours, mana spent, or the target dying. With none of them and no refusal, the answer is "X not
    cast: the server did not cast it" with the server's mode when the host knows it (a client in magic over a server
    in peace has every cast dropped with a bare UseDone on ACE), and magic mode is asked for again. `spells=` counts
    "landed" only on the server's outcome line, lists words-only casts as "not confirmed" and stops after two the
    server never cast; the repeat stops the same way and never calls such a cast a miss. The buffs line's "just
    landed" times start afresh when the page leaves the world (a relog's login enchantments are no new casts).
