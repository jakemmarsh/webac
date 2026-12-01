/**
 * gfx-ab - Enhanced Graphics measurement (Phase 0, Track 3). Per scene (Holtburg noon, Holtburg midnight, a dungeon) and per preset:
 *   1. same-frame pixel A/B against Classic: render + read pixels with classic, switch preset, render + read again in ONE page task,
 *      so nothing else moves between the reads (the method of tools/perf-render-ab.ts); max / mean channel difference and the share of
 *      pixels over a tolerance. A classic-vs-classic control row is the harness noise floor.
 *   2. frame cost: GPU time (EXT_disjoint_timer_query_webgl2 when present), CPU time inside the whole SceneManager.render() (world draw plus every pipeline pass), and the rAF
 *      interval; median and p95; presets interleaved over rounds to cancel drift; optional CDP CPU throttle and pinned render scale.
 * `--expect-identical` is the Phase 0 acceptance gate: no effect exists yet, so every preset must match Classic.
 *
 *   npx tsx tools/gfx-ab.ts --help
 * Env as tools/lib/game-session.ts: AC_URL (full URL) or AC_BASE / AC_BRIDGE / AC_ACCOUNT / AC_PASSWORD. The account must be an admin.
 * Talks to the game only through page.evaluate: window.__ac.gfx (GfxController, packages/renderer/src/dreamweave/gfx/contract.ts),
 * window.acDebug and window.__ac.sceneManager / skybox.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { adminCommand, enterWorld, REPO, redactSecrets, sessionArgs, waitFor } from './lib/game-session.ts';
import {
  SCENES, UsageError, USAGE, abRow, costSummary, overallVerdict, parseArgs, pixelDiffStats, renderMarkdown,
  type CostSample, type Options, type Report, type SceneReport, type PixelDiffStats,
} from './lib/gfx-ab-lib.ts';
import type { GfxPreset } from '../packages/renderer/src/dreamweave/gfx/contract.ts';

// tsx's keepNames wraps named functions in __name(); page code built from function source needs the shim.
(globalThis as unknown as { __name: (f: unknown) => unknown }).__name = (f) => f;

const GFX_MISSING = 'window.__ac.gfx is missing. Either this build has no Enhanced Graphics controller (GfxController, packages/renderer/src/dreamweave/gfx/contract.ts: '
  + 'run against a build with the Phase 0 pipeline/settings tracks), or the page did not expose the debug globals: window.__ac only exists behind the '
  + 'debug-globals gate (`?debug` on a URL-overrides build, or the Vite dev server).';

/** Hide every element but the world canvas (the spike's trick); the world canvas is whatever sceneManager.renderer draws into. */
const HIDE_HUD_JS = `(() => {
  const c = window.__ac && window.__ac.sceneManager && window.__ac.sceneManager.renderer && window.__ac.sceneManager.renderer.domElement;
  if (!c) return false;
  c.classList.add('dw-gfxab-world');
  let st = document.getElementById('dw-gfxab-hide');
  if (!st) { st = document.createElement('style'); st.id = 'dw-gfxab-hide'; document.head.appendChild(st); }
  st.textContent = 'body *{visibility:hidden !important} canvas.dw-gfxab-world{visibility:visible !important}';
  return true;
})()`;

const PRECHECK_JS = `(() => {
  const ac = window.__ac;
  const g = ac && ac.gfx;
  if (!g || typeof g.get !== 'function' || typeof g.setPreset !== 'function') return { ok: false, why: 'gfx' };
  if (!ac.sceneManager || !ac.sceneManager.renderer || typeof ac.sceneManager.render !== 'function') return { ok: false, why: 'sceneManager.render' };
  if (!window.acDebug || typeof window.acDebug.freezeTimeOfDay !== 'function' || typeof window.acDebug.pinDayGroup !== 'function') return { ok: false, why: 'acDebug.freezeTimeOfDay/pinDayGroup' };
  const gl = ac.sceneManager.renderer.getContext();
  const e = gl.getExtension('WEBGL_debug_renderer_info');
  return { ok: true, renderer: e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : 'unknown', dpr: window.devicePixelRatio,
    timer: !!gl.getExtension('EXT_disjoint_timer_query_webgl2'), dynamicRes: !!ac.sceneManager.dynamicResolution, presets: g.get() };
})()`;

/**
 * Same-frame A/B for one preset: classic read, switch, one warm render (a pipeline may allocate on its first frame), second read, back to
 * classic. All in one task. `pixelDiffStats` is spliced in as source. Returns stats, or { err }.
 */
const abJs = (preset: string, control: boolean): string => `(() => {
  const pixelDiffStats = ${pixelDiffStats.toString()};
  const ac = window.__ac; const sm = ac.sceneManager; const gl = sm.renderer.getContext(); const gfx = ac.gfx;
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const grab = () => { sm.render(); const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
  try {
    gfx.setPreset('classic', { persist: false });
    const a = grab();
    ${control ? '' : `gfx.setPreset(${JSON.stringify(preset)}, { persist: false }); if (gfx.get().active !== ${JSON.stringify(preset)}) return { err: 'preset ${preset} did not become active: ' + JSON.stringify(gfx.get()) }; sm.render();`}
    const b = grab();
    const stats = pixelDiffStats(a, b);
    return { stats, w, h, state: gfx.get() };
  } catch (e) { return { err: String(e && e.message || e) }; }
  finally { try { gfx.setPreset('classic', { persist: false }); } catch (_) {} }
})()`;

/**
 * Installs the frame recorder: wraps renderer.render (world scene only, never nested) with CPU timing and a GPU timer query, and runs a rAF
 * counter. window.__gfxab.run(n) resolves with per-frame arrays once n frames have passed and the queries have drained.
 */
const INSTALL_RECORDER_JS = `(() => {
  const ac = window.__ac; const sm = ac.sceneManager; const gl = sm.renderer.getContext();
  if (window.__gfxab) return true;
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  const st = { on: false, cur: -1, cpu: [], gpu: [], pending: [], depth: 0 };
  // Time the WHOLE sm.render() (scene pass plus every pipeline pass: composite, AO, bloom ...), not renderer.render, so effect cost counts.
  // One TIME_ELAPSED query may be active at a time, so a nested sm.render() (depth > 0) is just passed through.
  const hadOwn = Object.prototype.hasOwnProperty.call(sm, 'render');
  const orig = sm.render;
  sm.render = function (...args) {
    if (!st.on || st.depth > 0) return orig.apply(this, args);
    st.depth++;
    let q = null;
    if (ext) { try { q = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, q); } catch (_) { q = null; } }
    const t0 = performance.now();
    try { return orig.apply(this, args); }
    finally {
      const dt = performance.now() - t0;
      if (q) { try { gl.endQuery(ext.TIME_ELAPSED_EXT); st.pending.push({ q, f: st.cur }); } catch (_) {} }
      if (st.cur >= 0) st.cpu[st.cur] = (st.cpu[st.cur] || 0) + dt;
      st.depth--;
    }
  };
  const drain = () => {
    if (!ext) return;
    const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
    st.pending = st.pending.filter((p) => {
      if (!gl.getQueryParameter(p.q, gl.QUERY_RESULT_AVAILABLE)) return true;
      if (!disjoint && p.f >= 0) st.gpu[p.f] = (st.gpu[p.f] || 0) + gl.getQueryParameter(p.q, gl.QUERY_RESULT) / 1e6;
      gl.deleteQuery(p.q); return false;
    });
  };
  window.__gfxab = {
    hasTimer: !!ext,
    restore() { if (hadOwn) sm.render = orig; else delete sm.render; },
    run(n) {
      return new Promise((resolve) => {
        st.cpu = []; st.gpu = []; st.pending = []; st.cur = -1; st.on = true;
        const frameMs = []; let last = null; let count = 0;
        const tick = (t) => {
          if (last !== null) { frameMs.push(t - last); st.cur = count; count++; }
          last = t;
          drain();
          if (count >= n) {
            st.on = false;
            const wait = (left) => { drain(); if (st.pending.length === 0 || left <= 0) {
              resolve({ frameMs, renderCpuMs: st.cpu.filter((x) => x > 0), gpuMs: st.gpu.filter((x) => x > 0), unresolved: st.pending.length }); }
              else setTimeout(() => wait(left - 1), 50); };
            wait(60);
          } else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
    },
  };
  return true;
})()`;

/** Pin the world buffer to `scale` x devicePixelRatio. Dynamic resolution is off under automation, so nothing fights it. */
const pinScaleJs = (scale: number | null): string => `(() => {
  const sm = window.__ac.sceneManager; const r = sm.renderer; const c = r.domElement;
  if (window.__gfxabDpr === undefined) window.__gfxabDpr = r.getPixelRatio();
  if (sm.dynamicResolution) return { ok: false, why: 'dynamic resolution is active (page loaded with ?renderAdapt=1): it would override the pin' };
  const ratio = ${scale === null ? 'window.__gfxabDpr' : `window.__gfxabDpr * ${scale}`};
  r.setPixelRatio(ratio);
  sm.resize(c.clientWidth, c.clientHeight);
  return { ok: true, ratio: r.getPixelRatio(), buffer: [r.getContext().drawingBufferWidth, r.getContext().drawingBufferHeight] };
})()`;

const log = (m: string): void => console.error(`[gfx-ab] ${m}`);

function originOf(url: string): string {
  try { return new URL(url).origin; } catch { return 'unknown'; }
}

async function teleportTo(page: Page, scene: { teleport: string }, settleMs: number): Promise<void> {
  const before = (await page.evaluate('window.acDebug.collisionState()')) as { x: number; z: number };
  await adminCommand(page, scene.teleport);
  // The position jumps when the teleport lands; poll for it (a teleport to where we already stand never moves, hence the cap).
  const moved = await waitFor(page, `(() => { const c = window.acDebug.collisionState(); return !!c && c.x > 0 && (Math.abs(c.x - ${before.x}) > 5 || Math.abs(c.z - ${before.z}) > 5); })()`, { timeoutMs: 30_000, pollMs: 500, reloadEveryMs: 0 });
  if (!moved) log('position did not change after the teleport (already there?); settling anyway');
  await page.waitForTimeout(settleMs);
}

async function freezeWorld(page: Page, timeOfDay: number): Promise<void> {
  await page.evaluate(`window.__ac.skybox.setWeatherEnabled(false)`);
  await page.evaluate(`window.acDebug.pinDayGroup('Sunny')`);
  await page.evaluate(`window.acDebug.freezeTimeOfDay(${timeOfDay})`);
}

async function main(): Promise<number> {
  const opts: Options = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(USAGE); return 0; }
  const scenes = SCENES.filter((s) => opts.scenes.includes(s.name));
  const nonClassic = opts.presets.filter((p) => p !== 'classic');
  const criteria = { maxDiff: opts.identicalMaxDiff, pctWithin: opts.identicalPct };

  let browser: Browser | null = null;
  let page: Page | null = null;
  let throttled = false;
  const cleanup = async (): Promise<void> => {
    if (page && throttled) {
      try { const cdp = await page.context().newCDPSession(page); await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }); } catch { /* browser gone */ }
    }
    if (browser) await browser.close().catch(() => {});
    browser = null;
  };
  const onSignal = (): void => { void cleanup().finally(() => process.exit(130)); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const entered = await enterWorld({ ...sessionArgs(), gpu: opts.gpu, viewport: opts.viewport ?? undefined, timeoutMs: 420_000, settleMs: 5000, createCharacter: process.env.CHAR });
    browser = entered.browser;
    page = entered.page;
    const pre = (await page.evaluate(PRECHECK_JS)) as { ok: boolean; why?: string; renderer: string; dpr: number; timer: boolean; dynamicRes: boolean };
    if (!pre.ok) throw new Error(pre.why === 'gfx' ? GFX_MISSING : `the page lacks ${pre.why}`);
    log(`in world; renderer ${pre.renderer}; GPU timer ${pre.timer ? 'available' : 'NOT available (GPU ms will read n/a)'}`);
    if (pre.dynamicRes && opts.scale !== null) throw new Error('--scale cannot pin: dynamic resolution is active (the page was loaded with ?renderAdapt=1)');
    await page.evaluate(`window.__ac.gfx.setPreset('classic', { persist: false })`);
    if (!opts.keepHud) await page.evaluate(HIDE_HUD_JS);
    const vp = page.viewportSize() ?? { width: 0, height: 0 };

    const report: Report = {
      tool: 'gfx-ab', schema: 1, label: opts.label, utc: new Date().toISOString(), origin: originOf(entered.url),
      renderer: pre.renderer, viewport: vp, devicePixelRatio: pre.dpr,
      options: { frames: opts.frames, rounds: opts.rounds, presets: opts.presets, throttle: opts.throttle, scale: opts.scale,
        expectIdentical: opts.expectIdentical, identicalMaxDiff: opts.identicalMaxDiff, identicalPct: opts.identicalPct, hudHidden: !opts.keepHud },
      pinnedPixelRatio: null, scenes: [], verdict: { expectIdentical: opts.expectIdentical, pass: true, failures: [] },
    };

    // Teleport once per place; the two Holtburg scenes share one.
    let here = '';
    for (const sc of scenes) {
      if (here !== sc.teleport) { log(`teleport: ${sc.name}`); await teleportTo(page, sc, opts.settleMs); here = sc.teleport; }
      await freezeWorld(page, sc.timeOfDay);
      await page.waitForTimeout(2500); // sky / lighting settle after the freeze
      const rep: SceneReport = { name: sc.name, teleport: sc.teleport, timeOfDay: sc.timeOfDay, ab: {}, cost: {} };

      if (!opts.skipAb) {
        const run = async (preset: string, control: boolean): Promise<PixelDiffStats> => {
          const r = (await page!.evaluate(abJs(preset, control))) as { stats?: PixelDiffStats; err?: string };
          if (!r.stats) throw new Error(`${sc.name}/${preset}: ${r.err ?? 'no result'}`);
          return r.stats;
        };
        rep.control = abRow(await run('classic', true), criteria);
        for (const p of nonClassic) rep.ab[p] = abRow(await run(p, false), criteria);
        log(`${sc.name}: A/B done`);
      }

      if (!opts.skipCost) {
        await page.evaluate(INSTALL_RECORDER_JS);
        if (opts.scale !== null) {
          const pin = (await page.evaluate(pinScaleJs(opts.scale))) as { ok: boolean; why?: string; ratio?: number; buffer?: number[] };
          if (!pin.ok) throw new Error(`--scale: ${pin.why}`);
          report.pinnedPixelRatio = pin.ratio ?? null;
          await page.waitForTimeout(1500);
        }
        if (opts.throttle !== null) {
          const cdp = await page.context().newCDPSession(page);
          await cdp.send('Emulation.setCPUThrottlingRate', { rate: opts.throttle });
          throttled = true;
        }
        const perRound = Math.ceil(opts.frames / opts.rounds);
        const samples: Record<string, CostSample[]> = Object.fromEntries(opts.presets.map((p) => [p, [] as CostSample[]]));
        for (let round = 0; round < opts.rounds; round++) {
          for (const p of opts.presets) {
            await page.evaluate(`window.__ac.gfx.setPreset(${JSON.stringify(p)}, { persist: false })`);
            const act = (await page.evaluate(`window.__ac.gfx.get().active`)) as GfxPreset;
            if (act !== p) throw new Error(`${sc.name}: preset ${p} did not become active (active is ${act})`);
            await page.waitForTimeout(1500); // pipeline / program warm-up after a switch
            const s = (await page.evaluate(`window.__gfxab.run(${perRound})`)) as CostSample & { unresolved: number };
            samples[p].push(s);
          }
          log(`${sc.name}: cost round ${round + 1}/${opts.rounds}`);
        }
        await page.evaluate(`window.__ac.gfx.setPreset('classic', { persist: false })`);
        for (const p of opts.presets) rep.cost[p] = costSummary(samples[p]);
        if (throttled) {
          const cdp = await page.context().newCDPSession(page);
          await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
          throttled = false;
        }
        if (opts.scale !== null) await page.evaluate(pinScaleJs(null));
      }
      report.scenes.push(rep);
    }

    report.verdict = overallVerdict(report.scenes, opts.expectIdentical);
    const dir = join(REPO, 'verification', 'gfx-ab');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${opts.label}.json`);
    writeFileSync(file, JSON.stringify(report, null, 2) + '\n');
    console.log(renderMarkdown(report));
    console.log(`\nreport: ${file}`);
    return opts.expectIdentical && !report.verdict.pass ? 3 : 0;
  } finally {
    await cleanup();
  }
}

main().then((code) => process.exit(code), (e) => {
  if (e instanceof UsageError) { console.error(`gfx-ab: ${e.message}\n\n${USAGE}`); process.exit(2); }
  console.error(redactSecrets(e instanceof Error ? e.stack ?? e.message : String(e)));
  process.exit(1);
});
