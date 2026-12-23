/**
 * probe-ac1999-standing-blip — OBS.ac1999-blips live repro against the local AC1999 server.
 *
 * Prod (2026-12-22, Lair of Death 0x01AA): a player standing in the junction cell 0x01D2 and casting every ~2 s was
 * forced 14.7 m / 16.2 m to the foot of the ramp east of it (cells 0x01D7 / 0x01A9), twice in 74 s, with position
 * updates going out and no forward motion left with the server.
 *
 * Logs an admin account in, teleports to that junction, then for each phase stands and acts as the player did, and
 * records every `portal_unasked_move` the page reports. Read the server's own view beside it:
 *   docker logs --since <start> acjs-ac1999-server | grep -E 'FORCEPOS|1999-MOVE-DIAG|MOVE-CONTACT'
 * (`log_level=VERBOSE` in reference/ac1999/Server/Bin/server.cfg; set it back to INFO after).
 *
 * Phases: `kite` (down the ramp, back to the junction, two casts; repeated), `ramp` (walk down the ramp to 0x01A9 and back up to the junction, then turn taps), `stand` (nothing), `turn` (a tap of turn-left every 2 s: a MoveToState with no translation), `runtoggle`
 * (run to the ramp's lip and back, stopping in the junction), `cast` (a war spell every 2 s at the nearest creature
 * or, with none, at a spawned one below the ramp).
 *
 * Usage: AC_BASE=http://localhost:5391/ AC_BRIDGE=ws://localhost:9392 npx tsx tools/probe-ac1999-standing-blip.ts [outDir]
 * env: PREP (admin commands before the teleport, ';' between them, e.g. '@godly' so a level-1 survives the Olthoi),
 * AC_ACCOUNT (an admin on the local 1999 server), PHASES (comma list), PHASE_MS (60000), AC_GPU=1.
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { adminCommand, DEFAULT_VIEWPORT, GPU_ARGS, SWIFTSHADER_ARGS, waitForWorld } from './lib/game-session.ts';
import { createRunProfile } from './lib/temp-profile.ts';

const OUT = process.argv[2] ?? 'verification/ac1999-standing-blip';
const BASE = process.env.AC_BASE ?? 'http://localhost:5391/';
const BRIDGE = process.env.AC_BRIDGE ?? 'ws://localhost:9392';
const ACCOUNT = process.env.AC_ACCOUNT ?? 'agentb99';
const PHASES = (process.env.PHASES ?? 'stand,turn,runtoggle,cast').split(',');
const PHASE_MS = Number(process.env.PHASE_MS ?? 60_000);
/** 'tele' phase: outdoor Holtburg spots 28 m apart in height, then the dungeon junction (TELE_SPOTS, ';' separated, overrides). */
const TELE_SPOTS = (process.env.TELE_SPOTS ?? '0xA9B40021 [102.483 19.116 94.005] 1 0 0 0;0xA9B40026 [110.72 133.43 66.005] 1 0 0 0;0x01AA01D2 [40 -86 -5.995] 1 0 0 0').split(';');
const TELE_GAP_MS = Number(process.env.TELE_GAP_MS ?? 9000);
const SPOT = process.env.SPOT ?? '0x01AA01D2 [40 -86 -5.995] 1 0 0 0';
const DATS = 'datSet=https://dats.playwebac.com/v1/sets/eol-p2072-c982-h497-l994.json'
  + '&eraDatSet=ac1999-retail:https://dats.playwebac.com/v1/sets/ac1999-retail-world-p102-c67.json&era=ac1999-retail';
const URL = `${BASE}?ace&bridge=${BRIDGE}&account=${ACCOUNT}&password=${process.env.AC_PASSWORD ?? ACCOUNT}&${DATS}&debug&agent`;

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const profile = createRunProfile('acjs-standing-blip-', { tool: 'probe-ac1999-standing-blip' });
  const ctx = await chromium.launchPersistentContext(profile.dir, {
    headless: true, viewport: DEFAULT_VIEWPORT, args: process.env.AC_GPU === '1' ? GPU_ARGS : SWIFTSHADER_ARGS,
  });
  profile.setCloser(() => ctx.close());
  const moves: Array<Record<string, unknown>> = [];
  let phase = 'login';
  const page = ctx.pages()[0] ?? await ctx.newPage();
  page.setDefaultTimeout(150_000);
  page.on('request', (r) => {
    const b = r.postData();
    if (!b || !b.includes('portal_unasked_move')) return;
    try { const j = JSON.parse(b); moves.push({ phase, at: new Date().toISOString(), ...j }); console.log(`  [blip] ${phase}: ${b.slice(0, 600)}`); } catch { /* not JSON */ }
  });
  try {
    await page.goto(URL);
    if (!await waitForWorld(page, { timeoutMs: 240_000 })) throw new Error('never reached the world');
    await page.waitForTimeout(4000);
    const ev = <T>(js: string): Promise<T> => page.evaluate(js) as Promise<T>;
    const where = (): Promise<unknown> => ev(`(() => { const a = window.__acAgent.self(); return a ? { cell: '0x' + (a.cell >>> 0).toString(16), x: a.x, y: a.y, z: a.z } : null; })()`);
    console.log('start', JSON.stringify(await where()));
    for (const c of (process.env.PREP ?? '').split(';').filter(Boolean)) { await adminCommand(page, c); await page.waitForTimeout(1500); }
    await adminCommand(page, `@teleloc ${SPOT}`);
    await page.waitForTimeout(15_000);
    console.log('at the junction', JSON.stringify(await where()));
    await page.screenshot({ path: `${OUT}/0-junction.png` });
    const key = async (code: string, ms: number): Promise<void> => { await page.keyboard.down(code); await page.waitForTimeout(ms); await page.keyboard.up(code); };
    await page.mouse.click(640, 300);

    const castOnce = async (): Promise<void> => {
      const t = await ev<{ guid: number; name: string; d: number } | null>(`(() => {
        const me = window.__acAgent.self(); const c = window.acDebug.collisionState(); let best = null;
        for (const o of window.acDebug.getObjects()) {
          if (!o.pos || !(o.type & 0x10) || o.guid === me.guid) continue;
          const d = Math.hypot(o.pos.x - c.x, o.pos.y - c.y, o.pos.z - c.z);
          if (!best || d < best.d) best = { guid: o.guid, name: o.name, d };
        }
        return best;
      })()`);
      const spell = await ev<{ id: number; name: string } | null>("(() => { const s = window.__ac.magicController.knownSpells.find((k) => /bolt|arc|streak/i.test(k.name)); return s ? { id: s.id, name: s.name } : null; })()");
      if (t && spell) await ev(`window.__castSpell(${spell.id}, ${t.guid})`);
      else console.log(`   no ${t ? 'spell' : 'creature'} to cast ${spell ? `${spell.name} ` : ''}at`);
    };

    for (const p of PHASES) {
      phase = p;
      const until = Date.now() + PHASE_MS;
      console.log(`── ${p} (${PHASE_MS / 1000} s) from ${JSON.stringify(await where())}`);
      if (p === 'cast' || p === 'kite') {
        const hasWand = await ev<boolean>("window.__ac.playerState.inventory.getAll().some((i) => /wand/i.test(i.name))");
        if (!hasWand) { await adminCommand(page, '@spawnwcidinv 2472'); await page.waitForTimeout(2500); }
        await ev("window.acDebug.wieldByName(window.__ac.playerState.inventory.getAll().find((i) => /wand/i.test(i.name)).name)");
        await page.waitForTimeout(2500);
        await adminCommand(page, '@learnschool war');
        await adminCommand(page, '@givecredit 20');
        await page.waitForTimeout(1500);
        await ev('window.acDebug.trainSkill(34, 16)');
        await page.waitForTimeout(1500);
        await ev("window.acDebug.combatMode('magic')");
        await page.waitForTimeout(3000);
      }
      while (Date.now() < until) {
        if (p === 'stand') await page.waitForTimeout(2000);
        else if (p === 'ramp') {
          // Down the ramp east of the junction and back up, then a turn tap in the junction (a MoveToState from there).
          for (const cell of ['0x01AA01A9', '0x01AA01D2']) {
            const r = await ev<{ ok: boolean; message: string }>(`window.__acAgent.walkTo(${JSON.stringify(cell)}, { stopOnAggro: false })`);
            console.log(`   walk ${cell}: ${r.ok ? 'ok' : 'FAILED'} ${r.message.slice(0, 120)} → ${JSON.stringify(await where())}`);
          }
          await key('KeyA', 150); await page.waitForTimeout(2000); await key('KeyD', 150); await page.waitForTimeout(2000);
        }
        else if (p === 'kite') {
          // As a mage fights there: down the ramp, back up into the junction, stop, two casts from where you stand.
          for (const cell of ['0x01AA01D7', '0x01AA01D2']) await ev(`window.__acAgent.walkTo(${JSON.stringify(cell)}, { stopOnAggro: false })`);
          await castOnce(); await page.waitForTimeout(2000); await castOnce(); await page.waitForTimeout(2000);
        }
        else if (p === 'tele') {
          // Holding forward through arrivals whose ends differ in height (BUG.outdoor-arrival-stale-feet-height):
          // the first MoveToState after placement must carry the arrival's height, or the 1999 server forces its own.
          // TELE_HOLD=0: press forward only after each arrival has settled (the control: does the body move at all there?).
          const held = process.env.TELE_HOLD !== '0';
          const state = (): Promise<unknown> => ev('(() => { const c = window.acDebug.collisionState(); return { x: +c.x.toFixed(2), y: +c.y.toFixed(2), z: +c.z.toFixed(2), cell: c.cell ?? c.cellId ?? null, indoors: c.indoors ?? null }; })()');
          if (held) await page.keyboard.down('KeyW');
          for (const loc of TELE_SPOTS) {
            await adminCommand(page, `@teleloc ${loc}`); await page.waitForTimeout(TELE_GAP_MS - 3000);
            const a = await state();
            if (!held) await page.keyboard.down('KeyW');
            await page.waitForTimeout(3000);
            console.log(`   tele ${loc.slice(0, 10)} ${held ? 'held' : 'pressed after'}: ${JSON.stringify(a)} -> ${JSON.stringify(await state())}`);
            if (!held) await page.keyboard.up('KeyW');
          }
          if (held) await page.keyboard.up('KeyW');
        }
        // OBS.ac1999-stop-overshoot (prod 2026-12-23, 0x01AA: forced 6.8 m / 7.1 m back ~0.7 s after a stop went out,
        // the server's copy 2 m then 7 m ahead of the stop point). Short run bursts that end in a stop, as that player's.
        else if (p === 'stopburst') { await key('KeyW', 400 + Math.floor(Math.random() * 300)); await page.waitForTimeout(1500); await key('KeyS', 900); await page.waitForTimeout(1200); }
        else if (p === 'turnrelease') {
          await page.keyboard.down('KeyW'); await page.keyboard.down('KeyD'); await page.waitForTimeout(500);
          await page.keyboard.up('KeyW'); await page.waitForTimeout(600); await page.keyboard.up('KeyD'); await page.waitForTimeout(1500);
          await key('KeyA', 1100); await key('KeyS', 900); await page.waitForTimeout(1000);
        }
        else if (p === 'stancestop') {
          // A combat-mode change around the release: the server drops a MoveToState while a stance change plays.
          await page.keyboard.down('KeyW'); await page.waitForTimeout(350);
          await page.keyboard.press('Backquote'); await page.waitForTimeout(Math.floor(Math.random() * 400));
          await page.keyboard.up('KeyW'); await page.waitForTimeout(1800); await key('KeyS', 900); await page.waitForTimeout(1200);
        }
        else if (p === 'jumpstop') { await key('KeyW', 500); await page.waitForTimeout(60); await key('Space', 80); await page.waitForTimeout(1800); await key('KeyS', 900); await page.waitForTimeout(1200); }
        else if (p === 'turn') { await key('KeyA', 150); await page.waitForTimeout(1850); }
        else if (p === 'runtoggle') { await key('KeyW', 500); await page.waitForTimeout(1500); await key('KeyS', 500); await page.waitForTimeout(1500); }
        else if (p === 'cast') {
          await castOnce();
          await page.waitForTimeout(2000);
        }
      }
      console.log(`   end ${JSON.stringify(await where())}, blips so far ${moves.length}`);
    }
    await page.screenshot({ path: `${OUT}/1-end.png` });
    writeFileSync(`${OUT}/result.json`, JSON.stringify({ url: URL.replace(/password=[^&]*/, 'password=…'), spot: SPOT, phases: PHASES, phaseMs: PHASE_MS, moves }, null, 2));
    console.log(`blips: ${moves.length}; wrote ${OUT}/result.json`);
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
