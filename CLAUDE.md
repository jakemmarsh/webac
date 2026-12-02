# CLAUDE.md - DreamWeave Web

DreamWeave Web is the DreamWeave fork of webAC: a browser client for the DreamWeave Asheron's Call server
(ACE). Upstream is https://github.com/jakemmarsh/webac; our changes live under `packages/renderer/src/dreamweave/`,
`deploy/web/env/dreamweave*.json`, `deploy/web/site-dreamweave/` and `services/ws-tcp-bridge` (the relay).
Read `NOTICE.md` for what this fork is and is not.

## Hard rules

- `gh` defaults to the UPSTREAM repo here. Every `gh pr create` / `gh pr view` / `gh pr merge` must pass
  `--repo Awful-Waffle-Rofl/dreamweave-web` (and `--base main` on create), or it targets jakemmarsh/webac.
- DreamWeave never hosts, streams or bundles the game's dat files, and never uses webAC's dat CDN. Players
  either download the community archive from mega.nz in their own browser after consenting, or pick their
  own files. No dat or game-file request before that consent.
- One owner-approved exception (2026-11-29): the character-creation preview set. DreamWeave hosts, on its
  own server and outside git, only the portal.dat entries the character creator's paper doll reads
  (heritage and body setups, starter clothing, hair, face and skin palettes and their textures), built by
  the chargen set tool from the pinned portal.dat. The client fetches each piece on demand while the
  player uses the creator. No world data (cell.dat, landblocks, environments, regions, sounds) and no
  other portal.dat entry is ever hosted, and the set is never committed to this repository.
- In-game automation is allowed in the DreamWeave edition, except inside Threads, where it must be off
  (owner ruling 2026-12-01; the server rules ban automation in Threads only). It ships through the auto-play
  switch (Auto Fight and Patrol, design: `docs/superpowers/specs/2026-12-01-autoplay-mvp-design.md`), which
  must refuse to start, and stop, inside a Thread. Upstream's wider automation surface stays off until a
  scoped release turns a piece on: the agent/MCP API, Claude pairing, relay automation, routine sync, and the
  VirindiTank / UtilityBelt / Mag-Tools / GoArrow windows and chat commands. `isDreamWeave()` in
  `packages/renderer/src/dreamweave/edition.ts` is only the edition predicate; the switch for that upstream
  surface is `automationAllowed()` in the same file, false for DreamWeave. Any new automation entry point
  must go through a guard in `packages/renderer/src/dreamweave/automationEntry.ts` or check its own switch
  in `edition.ts` - never `isDreamWeave()` alone. Switches are code constants, never config values.
- The relay (`services/ws-tcp-bridge`, dreamweave-web#4) fails closed when SPP is on: it refuses to start if
  any of `BRIDGE_MCP`, `BRIDGE_MCP_DEV_TOKENS`, `BRIDGE_MCP_ACCOUNTS`, `BRIDGE_AUTOMATION_ACCOUNTS`,
  `BRIDGE_PREVIEW_ACCOUNTS`, `BRIDGE_HANDOVER_SECRET`, `BRIDGE_MCP_SECRET` or `BRIDGE_EGRESS_SERVERS` is
  non-empty, if `BRIDGE_ROUTINES_DIR` is not exactly `none`, or if the trusted-proxy pair is missing. With
  SPP off it does not check; keep the DreamWeave env template's `BRIDGE_SPP=1`.
- Keep upstream files' diffs minimal: put DreamWeave code under `dreamweave/` and call it from guarded hook
  points (`isDreamWeave()`), so upstream merges stay easy.
- ASCII hyphens only in code, docs, commits and player-facing text.

## Tests

- A full `npm test` on a CLEAN `origin/main` already fails about 51 files, because upstream's reference
  fixtures are not in the public tree. Never read a red full run as your regression: build a baseline in a
  THROWAWAY worktree at the same base, run it, and compare the failing-file SETS (not the counts - the JSON
  reporter's suite count differs from the console's file count).
- Never `git stash` to get a baseline: the stash stack is shared across worktrees and other sessions.
- Every vitest run passes a machine-wide lock and a free-memory gate (`tests/_harness/suite-guard.ts`), so
  even a single-file run can wait behind another session's full run. `ACJS_TEST_LOCK=0` skips both; use it
  only for targeted single files, never for full runs on a shared machine.
- `tests/verify-test-suite-hygiene.ts` forbids NEW tests that read `packages/**/*.ts` source text (existing
  ones are grandfathered in `tests/source-grep-baseline.json`, which may only shrink). Source-pin tests are not
  available for new work: to make wiring in `main.ts` testable, extract the logic into a function and call it.
- `tests/verify-no-random-in-gameplay.ts` scans source lines for `Math.random`, so even a COMMENT containing
  that token trips it outside the approved directories.
- `tests/verify-bridge-egress.ts` "late reply to an earlier socket" is timing-sensitive under load; rerun it
  alone before treating it as a regression.
- A new worktree has no `node_modules`: run `npm ci` in it first.
- A new worktree also has no `dat/` (gitignored), and tests that need the game files then SKIP rather than
  fail, so a run can report green without having tested anything. `ACJS_DAT_DIR` covers only the tests that
  open dats through `tests/_harness/dat.ts` (`dataPath`); many older tests resolve `../dat/...` directly.
  For a run that must exercise them, symlink `dat` in the worktree root to a dat folder (in WSL,
  `ln -s ~/ace-dats dat`), compare the skip count against a run without it, and remove the link afterwards.
- Some tests call a `PreviewFigures` method on a hand-built `this` (`PreviewFigures.prototype.<method>.call({...}, ...)`). When
  such a method starts reading a new field or calling a private helper, those stubs throw, and the preview controller
  turns the throw into an `unavailable` status that a weak assertion can miss. Before changing a `PreviewFigures`
  method, grep `tests/` for `PreviewFigures.prototype.` and update every stub.

- Vitest does not typecheck. A test fake that passes vitest can still fail `npx tsc -p tsconfig.json --noEmit`
  (a Veil fake worker hit TS2339 this way, 2026-12-02), so run the typecheck before every commit.
- A test fake for a queue, gate or session object must carry the same callback wiring `main.ts` gives the
  real one (for the session gate's `GatedEventQueue`: `gateFor`, `passThrough`, `beforeRelease`, `afterRelease`). A fake that leaves a hook out can
  pass for the wrong reason: a HUD-first reset test passed with no `afterRelease` on its `GatedEventQueue`
  while the real wiring could strand the login, and only a reviewer probe on the real queue caught it
  (PRs #84 and #85, 2026-12-01). Prefer the real `GatedEventQueue` with a fake scheduler over a hand-rolled queue.

## Enhanced graphics (dreamweave/gfx)

- three.js sorts a mesh under a `THREE.Group` by the Group's own renderOrder first, and only then by the mesh's.
  Retail sky meshes sit under an inner gfxobj Group whose renderOrder is 0, so a new sky layer whose root is a
  Group carrying the dome's renderOrder sorts BEFORE the base sky box and is painted over. The Veil's root is a plain
  `Object3D` for this reason (`tests/verify-dreamweave-sky-veil.ts:374` pins it). The bug was invisible to every
  unit test and only showed in a live render-list dump [obs live gfx-ab runs, PR #92].
- A gfx-ab row comparing Classic with an effect cannot prove the effect draws when turning it on also hides
  something (the Veil hides the retail star dome, which alone changes ~74% of the sky frame). Prove it with a
  probe variant that recolours the effect's own output, as `tools/lib/gfx-ab-expect/sky.ts:44-48` does
  [obs live mutation runs, PR #92].
- gfx-ab PNGs are not comparable across runs: Classic differed by up to 48/255 between two runs. Compare variants
  inside one page task [obs live runs, PR #92].
- `verification/` holds tracked files. Clean up only `verification/gfx-ab/<label>`, never the whole folder
  [obs `git ls-files verification`].
- Restoring a patched material must drop its programs: call `forgetPrograms` (`packages/renderer/src/dreamweave/gfx/programs.ts:18`),
  never a bare `needsUpdate`. three.js keeps compiled programs per material and runs `onBeforeCompile`, and rebuilds the
  uniform set, only on a cache miss. A material whose FIRST compile was patched, then restored, then patched again hits
  its cached patched program and keeps the retail uniforms of the restore's miss, so the effect silently draws retail.
  Day-group rebuilds make that order routine for sky materials [obs review of PR #107; fixed there for clouds and skydetail].
- Test a material patch against a per-material program-cache model (the last miss's uniforms stay active, `dispose`
  clears them), like `programSim` at `tests/verify-dreamweave-gfx-skydetail.ts:274`, with a first-compile-patched,
  off, on case (`:549`). A single global cache keyed by program key passed both effects' tests while the bug above
  was live [obs PR #107].
- Live gfx-ab against a local stack, from a worktree with `node_modules` (WSL with the game server and the
  ws-tcp-bridge running on Windows):
  1. Check the bridge: `timeout 5 bash -c 'echo > /dev/tcp/127.0.0.1/9090'` (TCP only; the game's UDP 9000 is the server's).
  2. Serve this worktree: `VITE_ACJS_EDITION=dreamweave ACJS_VITE_NO_RELOAD=1 node node_modules/.bin/vite --port 3215 --strictPort`
     in the background; find its PID with `pgrep -f "vite --port 3215"`.
  3. Start Windows Edge headless on the real GPU and attach to it: `--headless=new --ignore-gpu-blocklist --use-angle=d3d11
     --mute-audio --remote-debugging-port=9345 --user-data-dir=<temp profile> --window-size=1280,800` plus
     `--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2`.
     An attached browser must carry `--mute-audio` itself (`tools/lib/game-session.ts:266`).
  4. `AC_BASE=http://localhost:3215/ AC_BRIDGE=ws://127.0.0.1:9090 AC_DW_FILES_DIR=<dat dir> npx tsx tools/gfx-ab.ts
     --attach http://127.0.0.1:9345 --expect <table> --png --label <label>`, as a background command (a run takes about
     10 minutes). A good run logs `in world; renderer ANGLE (...)` naming the real GPU; exit 3 means an expect row failed.
     The first run on a fresh profile imports the game files first (about 23 s).
  5. Stop Vite and Edge by PID (Edge: the processes whose command line names the temp profile); leave a server and
     bridge you did not start running [obs live runs, PR #107].

## Shell

- `pkill -f <pattern>` from an agent's Bash tool can match and kill its own shell. Kill by PID.
- Mutation-test with a script that asserts the target text occurs EXACTLY ONCE before replacing it: a `sed` pattern
  that silently matches nothing produces a false "still green", and text that also occurs elsewhere mutates the
  wrong copy (a #101 review mutated the no-slicer `drain()` loop instead of `dispatchQueued` and reported a false
  survivor, 2026-12-02). Count a nonzero exit with no FAIL lines as a broken mutation, not a survivor.
- A force-push to a PR that is ready for review can start NO CI run at all (#103 and #104, 2026-12-02, twice in a
  row; a close and reopen did not help). After any force-push, poll `gh pr checks <n>` until checks appear; if none
  appear within 5 minutes, push an empty commit to the branch. Do not detect runs with `actions/runs?head_sha=`,
  which returned 0 even for a completed run, and do not read a `gh pr checks --watch` that exits on "no checks" as a pass.

## Deploy

Deploying is owner-only. The compose services (`dw-relay`, `dw-web`), Caddy vhosts and the ACE side
(`Server.Network.TrustedProxyAddresses`) are documented in the ACE repo at `deploy/webclient/README.md`.
