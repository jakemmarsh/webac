/**
 * probe-portal-narrowing — PERF.portal-view-narrowing live check: does the
 * narrowed doorway view hide anything that reaches a pixel, and what does it
 * save? At each place and heading:
 *
 *  1. The nodes the narrowing hides are found by flipping the switch
 *     (acDebug.setPortalViewNarrowing) and comparing every scene node's own
 *     `visible` a few frames later (off → on).
 *  2. SAME-TASK PIXEL A/B: with the switch on, one frame is rendered and read
 *     back; those nodes are made visible, the frame is rendered again in the
 *     same task (nothing animates in between) and read back; the nodes are
 *     hidden again. Any differing pixel is something the narrowing hid that
 *     was on screen: DIFF must be 0.
 *  3. PERF: main-thread ms per frame (CDP TaskDuration; frame intervals snap
 *     to the refresh), draws and renderer.render ms with the switch off / on /
 *     off, ROUNDS times, CPU throttled.
 *
 *   TELES='@telepoi Holtburg|@telepoi Cragstone|here' HEADINGS=8 THROTTLE=4 ROUNDS=3 SHOTS=<dir>
 *   AC_BASE=http://localhost:<vite>/ AC_ACCOUNT=testacjs3 npx tsx tools/probe-portal-narrowing.ts
 */
import { mkdirSync } from 'node:fs';
import { adminCommand, enterWorld } from './lib/game-session.ts';
import { median } from './lib/perf-stats.ts';
import { FRAME_SAMPLER_SRC } from './lib/perf-toggles.ts';

const teles = (process.env.TELES ?? '@telepoi Holtburg').split('|').map((s) => s.trim()).filter(Boolean);
const headings = Math.max(1, Number(process.env.HEADINGS ?? 8));
const throttle = Number(process.env.THROTTLE ?? 4);
const sliceMs = Number(process.env.SLICE_MS ?? 4000);
const rounds = Math.max(0, Number(process.env.ROUNDS ?? 3));
const shots = process.env.SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

const { browser, page } = await enterWorld({ gpu: true, createCharacter: process.env.CHAR, timeoutMs: 420000 });
const cdp = await page.context().newCDPSession(page);
await cdp.send('Performance.enable');
const taskS = async (): Promise<number> => ((await cdp.send('Performance.getMetrics')) as { metrics: { name: string; value: number }[] }).metrics.find((m) => m.name === 'TaskDuration')!.value;
await page.evaluate(FRAME_SAMPLER_SRC);
const has = await page.evaluate('typeof (window.acDebug && window.acDebug.setPortalViewNarrowing)');
console.log('CONFIG', JSON.stringify({ query: await page.evaluate('location.search'), teles, headings, throttle, rounds, switch: has }));
if (has !== 'function') { await browser.close(); throw new Error('acDebug.setPortalViewNarrowing is missing: not the narrowing branch?'); }

const sw = (on: boolean): Promise<unknown> => page.evaluate(`window.acDebug.setPortalViewNarrowing(${on})`);
const VISIBLE = '(() => { const s = new Set(); window.__ac.sceneManager.scene.traverse((o) => { if (o.visible) s.add(o); }); window.__pvnOff = s; return s.size; })()';
const HIDDEN = '(() => { const h = []; for (const o of window.__pvnOff) if (!o.visible && o.parent) h.push(o); window.__pvnHidden = h; window.__pvnOff = null; return h.length; })()';
const PIXELS = `(() => {
  const sm = window.__ac.sceneManager, r = sm.renderer, gl = r.getContext(); const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const grab = () => { sm.render(); const calls = r.info.render.calls; const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return { px, calls }; };
  const hid = window.__pvnHidden.filter((o) => !o.visible);
  const a = grab(); hid.forEach((o) => { o.visible = true; }); let b; try { b = grab(); } finally { hid.forEach((o) => { o.visible = false; }); }
  const c = grab(); // the first frame again: the noise floor of this method (must be 0)
  let diff = 0, maxD = 0, self = 0;
  for (let i = 0; i < a.px.length; i += 4) { let d = 0, e = 0; for (let k = 0; k < 3; k++) { d = Math.max(d, Math.abs(a.px[i + k] - b.px[i + k])); e = Math.max(e, Math.abs(a.px[i + k] - c.px[i + k])); } if (d) { diff++; maxD = Math.max(maxD, d); } if (e) self++; }
  // Which kind of hidden node the differing pixels come from: each kind shown alone, same task.
  const kindOf = (o) => o.isLight ? 'light' : /^envcell/.test(o.name) ? 'envcell' : /^particles/.test(o.name) ? 'particles' : /^server_/.test(o.name) ? 'server' : 'other';
  const byKind = {}; let where = null;
  if (diff) {
    for (const k of ['light', 'envcell', 'particles', 'server', 'other']) { const g = hid.filter((o) => kindOf(o) === k); if (!g.length) continue;
      g.forEach((o) => { o.visible = true; }); let x; try { x = grab(); } finally { g.forEach((o) => { o.visible = false; }); }
      let n = 0; for (let i = 0; i < a.px.length; i += 4) if (a.px[i] !== x.px[i] || a.px[i + 1] !== x.px[i + 1] || a.px[i + 2] !== x.px[i + 2]) n++; byKind[k] = n; }
    // Each hidden cell shown alone: which cells put the pixels there (with the camera, for an offline replay).
    const cells = hid.filter((o) => kindOf(o) === 'envcell'); byKind.cells = [];
    for (const o of cells) { o.visible = true; let x; try { x = grab(); } finally { o.visible = false; }
      let n = 0; for (let i = 0; i < a.px.length; i += 4) if (a.px[i] !== x.px[i] || a.px[i + 1] !== x.px[i + 1] || a.px[i + 2] !== x.px[i + 2]) n++;
      if (n) byKind.cells.push(o.name + ':' + n); }
    const cam = sm.camera; cam.updateMatrixWorld(); const e = cam.matrixWorld.elements; const pl = window.__ac.playerState;
    byKind.cam = { pos: [e[12], e[13], e[14]].map((v) => +v.toFixed(3)), fwd: [-e[8], -e[9], -e[10]].map((v) => +v.toFixed(4)), fov: cam.fov, aspect: +cam.aspect.toFixed(4), origin: sm.worldOrigin ? [sm.worldOrigin.x, sm.worldOrigin.y, sm.worldOrigin.z] : null, player: pl && pl.position ? JSON.stringify(pl.position).slice(0, 120) : null };
    let x0 = w, x1 = 0, y0 = h, y1 = 0; for (let i = 0; i < a.px.length; i += 4) if (a.px[i] !== b.px[i] || a.px[i + 1] !== b.px[i + 1] || a.px[i + 2] !== b.px[i + 2]) { const q = i / 4, X = q % w, Y = h - 1 - ((q / w) | 0); x0 = Math.min(x0, X); x1 = Math.max(x1, X); y0 = Math.min(y0, Y); y1 = Math.max(y1, Y); }
    where = [x0, y0, x1, y1, w, h];
  }
  const names = {}; for (const o of hid) { const n = (o.name || o.type).replace(/[0-9a-f]{6,}/gi, '#').slice(0, 24); names[n] = (names[n] || 0) + 1; }
  return { hidden: hid.length, callsOn: a.calls, callsAll: b.calls, diff, maxD, self, names, byKind, where, state: window.acDebug.surfaceCellState ? window.acDebug.surfaceCellState() : null };
})()`;

const slice = async (on: boolean): Promise<{ draws: number; render: number; task: number }> => {
  await sw(on);
  await page.waitForTimeout(700);
  await page.evaluate('window.__ptab.start()');
  const t0 = await taskS();
  await page.waitForTimeout(sliceMs);
  const t1 = await taskS();
  const s = await page.evaluate('window.__ptab.stop()') as { renderMs: number[]; calls: number[]; frames: number };
  return { draws: median(s.calls), render: median(s.renderMs), task: ((t1 - t0) * 1000) / Math.max(1, s.frames) };
};

let bad = 0;
/** WALK='<teleloc args>|<yaw rad>|<steps>;…': walk through a doorway in short steps, checking pixels at each stop, there and back. */
const walks = (process.env.WALK ?? '').split(';').map((x) => x.trim()).filter(Boolean);
const stopCheck = async (label: string): Promise<void> => {
  await sw(false); await page.waitForTimeout(500);
  await page.evaluate(VISIBLE);
  await sw(true); await page.waitForTimeout(500);
  await page.evaluate(HIDDEN);
  const px = await page.evaluate(PIXELS) as { hidden: number; callsOn: number; callsAll: number; diff: number; maxD: number; self: number; byKind?: unknown; state: { narrowedGates?: number; wholeGates?: number; currentCellId?: number; narrowing?: boolean } | null };
  if (px.diff || px.self) bad++;
  if (shots) await page.screenshot({ path: `${shots}/walk-${label.replace(/\W+/g, '_')}.png` });
  console.log(`STEP ${label}: cell ${px.state?.currentCellId ? '0x' + (px.state.currentCellId >>> 0).toString(16) : 'outdoors'} hides ${px.hidden} nodes (${px.callsAll - px.callsOn} draws) DIFF ${px.diff}px${px.diff ? ` max ${px.maxD} ${JSON.stringify(px.byKind).slice(0, 200)}` : ''} self ${px.self} gates ${px.state?.narrowedGates ?? '?'}/${px.state?.wholeGates ?? '?'}`);
};
try {
  for (const [wi, w] of walks.entries()) {
    const [loc, yaw, steps] = w.split('|');
    await adminCommand(page, `@teleloc ${loc}`);
    await page.waitForTimeout(12000);
    for (const dir of [0, 1]) {
      await page.evaluate(`window.acDebug.setPlayerYaw(${Number(yaw) + dir * Math.PI})`);
      await page.waitForTimeout(1500);
      for (let i = 0; i <= Number(steps ?? 12); i++) {
        await stopCheck(`w${wi} ${dir ? 'back' : 'in'} ${String(i).padStart(2, '0')}`);
        await page.keyboard.down('w'); await page.waitForTimeout(Number(process.env.STEP_MS ?? 350)); await page.keyboard.up('w');
        await page.waitForTimeout(500);
      }
    }
  }
  // AGENT_WALK='<teleloc start>|<target>;<target>…' (page opened with &agent): the agent API walks (it opens doors) while pixels are checked about once a second.
  if (process.env.AGENT_WALK) {
    const [start, targets] = process.env.AGENT_WALK.split('|');
    await adminCommand(page, `@teleloc ${start}`); await page.waitForTimeout(12000);
    for (const [ti, tgt] of targets.split(';').entries()) {
      await page.evaluate(`(() => { window.__pvnWalk = 'walking'; window.__acAgent.walkTo(${JSON.stringify(tgt.trim())}).then((r) => { window.__pvnWalk = 'done ' + JSON.stringify(r).slice(0, 160); }, (e) => { window.__pvnWalk = 'error ' + e; }); })()`);
      for (let i = 0; i < 45; i++) {
        await stopCheck(`a${ti} ${String(i).padStart(2, '0')}`);
        if ((await page.evaluate('window.__pvnWalk') as string) !== 'walking') break;
      }
      console.log(`WALK ${tgt}: ${await page.evaluate('window.__pvnWalk')}`);
      await stopCheck(`a${ti} end`);
    }
  }
  if ((walks.length || process.env.AGENT_WALK) && !process.env.TELES) teles.length = 0;
  for (const tele of teles) {
    if (tele !== 'here') { await adminCommand(page, tele); await page.waitForTimeout(10000); } // 'here': where the character stands (servers without the admin command)
    const tot = { off: 0, on: 0, n: 0, diff: 0, hidden: 0 };
    for (let i = 0; i < headings; i++) {
      const deg = (360 * i) / headings;
      await page.evaluate(`window.acDebug.setPlayerYaw(${(deg * Math.PI) / 180})`);
      await page.waitForTimeout(2500);
      await sw(false); await page.waitForTimeout(600);
      if (shots) await page.screenshot({ path: `${shots}/${tele.replace(/\W+/g, '_')}-h${deg}-off.png` });
      await page.evaluate(VISIBLE);
      await sw(true); await page.waitForTimeout(600);
      if (shots) await page.screenshot({ path: `${shots}/${tele.replace(/\W+/g, '_')}-h${deg}-on.png` });
      await page.evaluate(HIDDEN);
      const px = await page.evaluate(PIXELS) as { hidden: number; callsOn: number; callsAll: number; diff: number; maxD: number; self: number; names: Record<string, number>; state: { narrowedGates?: number; wholeGates?: number; viewCells?: number } | null };
      if (px.diff || px.self) bad++;
      let perf = '';
      if (rounds > 0) {
        if (throttle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
        const A: number[] = [], B: number[] = [], A2: number[] = []; let la = { draws: 0, render: 0, task: 0 }, lb = la;
        for (let r = 0; r < rounds; r++) { la = await slice(false); lb = await slice(true); const a2 = await slice(false); A.push(la.task); B.push(lb.task); A2.push(a2.task); }
        if (throttle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
        const a = median(A), b = median(B);
        tot.off += a; tot.on += b; tot.n++;
        perf = `  draws ${la.draws} -> ${lb.draws}  render ${la.render.toFixed(1)} -> ${lb.render.toFixed(1)} ms  main-thread/frame ${a.toFixed(1)} -> ${b.toFixed(1)} ms (${(b - a).toFixed(1)}; noise ${(median(A2) - a).toFixed(1)})`;
      }
      tot.diff += px.diff; tot.hidden += px.hidden;
      console.log(`ROW ${tele} h${String(deg).padStart(3)}: hides ${px.hidden} nodes (${px.callsAll - px.callsOn} draws) DIFF ${px.diff}px${px.diff ? ` max ${px.maxD}` : ''} self ${px.self}  gates narrowed/whole ${px.state?.narrowedGates ?? '?'}/${px.state?.wholeGates ?? '?'}${perf}`);
      if (px.diff) console.log(`  by kind shown alone: ${JSON.stringify((px as any).byKind)} box ${JSON.stringify((px as any).where)}`);
    }
    console.log(`PLACE ${tele}: DIFF total ${tot.diff}px over ${headings} headings, ${tot.hidden} nodes hidden${tot.n ? `; mean main-thread/frame ${(tot.off / tot.n).toFixed(1)} -> ${(tot.on / tot.n).toFixed(1)} ms at x${throttle}` : ''}`);
  }
} finally {
  await sw(true).catch(() => undefined);
  await browser.close();
}
console.log(`[portal-narrowing] ${bad === 0 ? 'PIXELS OK' : `PIXELS BAD in ${bad} views`}`);
