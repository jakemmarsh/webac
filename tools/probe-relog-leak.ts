/**
 * Relog leak probe (2026-11-28, prod trace 958ed4d12205f16e): one tab that logs out and back in
 * should come back to the same scene cost each time. Production showed a long-lived tab whose
 * three.js geometry count and 'fx' frame phase grew on every relog (12k → 17k → 20k → 23k
 * geometries, 33 → 63 ms of fx a frame).
 *
 * Enters the world, settles, samples; then logs out (the agent API's logout), presses Enter at
 * character select, settles and samples again, RELOGS times. Each sample: renderer.info geometries /
 * textures / programs, scene mesh count, the fx subsystems' live counts, and the mean 'fx' phase
 * over SAMPLE_FRAMES frames. PASS = the last sample's geometries and fx counts within a small
 * margin of the first.
 *
 *   AC_BASE=http://localhost:<vite>/ AC_ACCOUNT=testacjs3 npx tsx tools/probe-relog-leak.ts [--gpu]
 *   env: RELOGS (default 3), SETTLE_MS (default 20000), SAMPLE_FRAMES (default 120)
 *   other modes (no relog): SOAK_CYCLES=N (spawn SOAK_SPAWNS of SOAK_WCID and @smite them each cycle; SOAK_PORTAL=0 stays put;
 *   COOLDOWN_MIN samples while corpses decay), DAYGROUP_CYCLES=N (rebuild the sky set), TOD_CYCLES=N (whole days of sky).
 *   The soak needs an admin account. Weapon-wielding monster: SOAK_WCID=35440 (Drudge Skulker).
 */
import type { Page } from 'playwright';
import { adminCommand, telepoi, deleteSpawnsNear, enterWorld, gameUrl, sessionArgs, waitForWorld, waitForCharSelect, isTrue, PRESS_CHARSEL_ENTER_JS } from './lib/game-session.js';

const RELOGS = Number(process.env.RELOGS ?? 3);
const SETTLE_MS = Number(process.env.SETTLE_MS ?? 20_000);
/** SOAK_CYCLES>0: instead of relogging, stay in the world: each cycle spawns and kills SOAK_SPAWNS monsters
 * (admin account), every third cycle portals away and back (TOWN_A / TOWN_B), then samples. */
const SOAK_CYCLES = Number(process.env.SOAK_CYCLES ?? 0);
const SOAK_SPAWNS = Number(process.env.SOAK_SPAWNS ?? 4);
const SOAK_WCID = Number(process.env.SOAK_WCID ?? 7);
const TOWN_A = process.env.TOWN_A ?? 'holtburg';
const TOWN_B = process.env.TOWN_B ?? 'yaraq';
const SAMPLE_FRAMES = Number(process.env.SAMPLE_FRAMES ?? 120);

interface Sample {
  label: string; geometries: number; textures: number; programs: number; meshes: number; objects: number;
  particleSystems: number | null; detachedSystems: number | null; activeScripts: number | null; staticScripts: number | null; staticAnimations: number | null; fxMs: number;
}

const SAMPLE_JS = `(async () => {
  const ac = window.__ac, dbg = window.acDebug;
  const sm = ac.sceneManager, info = sm.renderer.info;
  let meshes = 0, objects = 0;
  sm.scene.traverse((o) => { objects++; if (o.isMesh || o.isPoints || o.isLine) meshes++; });
  const fp = ac.framePhases;
  let sum = 0, n = 0, seen = fp.frames;
  while (n < ${SAMPLE_FRAMES}) {
    await new Promise((r) => requestAnimationFrame(r));
    if (fp.frames !== seen) { seen = fp.frames; sum += fp.frameMs[FX]; n++; }
  }
  const call = (f) => { try { return typeof f === 'function' ? f() : null; } catch { return null; } };
  return {
    geometries: info.memory.geometries, textures: info.memory.textures, programs: info.programs ? info.programs.length : 0,
    meshes, objects,
    activeScripts: call(dbg && dbg.activeScripts), staticScripts: call(dbg && dbg.staticScripts),
    staticAnimations: call(dbg && dbg.staticAnimations), particleSystems: ac.spellEffects ? ac.spellEffects.activeCount : null,
    detachedSystems: ac.spellEffects ? ac.spellEffects.activeParticleSystems.filter((p) => { let n = p.parent; while (n && n.parent) n = n.parent; return n !== sm.scene; }).length : null, fxDetached: (() => { const f = call(dbg && dbg.fxState); return f ? f.detached : null; })(), fxMs: Math.round((sum / n) * 100) / 100,
  };
})()`;

async function sample(page: Page, label: string, fxIndex: number): Promise<Sample> {
  const s = await page.evaluate(SAMPLE_JS.replace('[FX]', `[${fxIndex}]`)) as Omit<Sample, 'label'>;
  const out = { label, ...s };
  console.log(`[relog-leak] ${label}: ${JSON.stringify(s)}`);
  return out;
}

async function main(): Promise<void> {
  const url = gameUrl({ cb: 'relog-leak' }) + '&agent';
  const { browser, page } = await enterWorld({ ...sessionArgs(), url, settleMs: SETTLE_MS });
  try {
    const { FRAME_PHASES } = await import('../packages/renderer/src/telemetry/MainThreadCost.js');
    const fxIndex = FRAME_PHASES.indexOf('fx');
    const samples: Sample[] = [await sample(page, 'entry 1', fxIndex)];
    // DAYGROUP_CYCLES>0: rebuild the sky set by switching the pinned day group (what a day boundary does), sampling after each pass.
    const dayCycles = Number(process.env.DAYGROUP_CYCLES ?? 0);
    for (let c = 1; c <= dayCycles; c++) {
      const n = await page.evaluate('window.acDebug.dayGroup().groups.length') as number;
      for (let g = 0; g < n; g++) { await page.evaluate(`window.acDebug.pinDayGroup(${g})`); await page.waitForTimeout(300); }
      await page.waitForTimeout(3000);
      samples.push(await sample(page, `day-group pass ${c} (${n} groups)`, fxIndex));
    }
    if (dayCycles > 0) { await page.evaluate('window.acDebug.pinDayGroup(null)'); }
    // TOD_CYCLES>0: run the time of day through whole days (sky objects' show / hide windows), sampling after each day.
    const todCycles = Number(process.env.TOD_CYCLES ?? 0);
    for (let c = 1; c <= todCycles; c++) {
      for (let t = 0; t < 1; t += 0.02) { await page.evaluate(`window.acDebug.freezeTimeOfDay(${t})`); await page.waitForTimeout(150); }
      samples.push(await sample(page, `day ${c}`, fxIndex));
    }
    if (todCycles > 0) await page.evaluate('window.acDebug.freezeTimeOfDay(null)');
    if (SOAK_CYCLES > 0) {
      await telepoi(page, TOWN_A, SETTLE_MS);
      samples[0] = await sample(page, 'soak start', fxIndex);
      for (let c = 1; c <= SOAK_CYCLES; c++) {
        for (let k = 0; k < SOAK_SPAWNS; k++) { await adminCommand(page, `@create ${SOAK_WCID}`); await page.waitForTimeout(400); }
        await page.waitForTimeout(4000);
        await adminCommand(page, '@smite all');
        await page.waitForTimeout(8000);
        if (process.env.SOAK_PORTAL !== '0' && c % 3 === 0) { await telepoi(page, TOWN_B, 15_000); await telepoi(page, TOWN_A, SETTLE_MS); }
        samples.push(await sample(page, `soak ${c}`, fxIndex));
      }
      // Corpses decay on their own; sample after they have gone (COOLDOWN_MIN, one sample every 2 min).
      const cooldownMin = Number(process.env.COOLDOWN_MIN ?? 0);
      for (let m = 2; m <= cooldownMin; m += 2) { await page.waitForTimeout(120_000); samples.push(await sample(page, `cooldown ${m} min`, fxIndex)); }
      await deleteSpawnsNear(page, [SOAK_WCID], 200).catch(() => 0);
    }
    for (let i = 2; i <= (SOAK_CYCLES > 0 || dayCycles > 0 || todCycles > 0 ? 0 : RELOGS + 1); i++) {
      await page.evaluate('window.__acAgent.logout()');
      if (!(await waitForCharSelect(page, { timeoutMs: 60_000, reloadEveryMs: 0 }))) throw new Error(`no character select after logout ${i - 1}`);
      let pressed = false;
      for (let t = 0; t < 30 && !pressed; t++) { await page.waitForTimeout(1000); pressed = await isTrue(page, PRESS_CHARSEL_ENTER_JS); }
      if (!pressed) throw new Error('no Enter button at character select');
      if (!(await waitForWorld(page, { timeoutMs: 120_000, reloadEveryMs: 0, url }))) throw new Error(`never re-entered (relog ${i - 1})`);
      await page.waitForTimeout(SETTLE_MS);
      samples.push(await sample(page, `entry ${i}`, fxIndex));
    }
    const a = samples[0], z = samples[samples.length - 1];
    const geoGrowth = z.geometries - a.geometries;
    const scriptGrowth = (z.activeScripts ?? 0) - (a.activeScripts ?? 0);
    const verdict = geoGrowth > Math.max(500, a.geometries * 0.25) || scriptGrowth > 20 ? 'FAIL' : 'PASS';
    console.log(`[relog-leak] ${verdict}: geometries ${a.geometries} → ${z.geometries} (+${geoGrowth}), activeScripts ${a.activeScripts} → ${z.activeScripts}, meshes ${a.meshes} → ${z.meshes}, fx ${a.fxMs} → ${z.fxMs} ms`);
  } finally {
    await page.evaluate('window.__acAgent && window.__acAgent.logout && window.__acAgent.logout()').catch(() => {});
    await page.waitForTimeout(3000).catch(() => {});
    await browser.close().catch(() => {});
  }
}

main().catch((e) => { console.error(`[relog-leak] ERROR ${e instanceof Error ? e.message : String(e)}`); process.exit(1); });
