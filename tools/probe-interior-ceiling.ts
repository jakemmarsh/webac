/**
 * probe-interior-ceiling — what would it be worth to draw no building interior
 * (env cells, their furniture, the objects in their cells) from outside? A
 * stand-in, not a change: at each heading the same scene is sampled with the
 * interiors drawn as today (A, twice: the second is the noise floor) and with
 * every interior mesh moved to a layer the camera does not see (B). Reports
 * draw calls, renderer.render ms and main-thread ms per frame (CDP
 * TaskDuration: frame intervals snap to the display refresh).
 *
 * It is a CEILING: a real rule still draws what a door or window shows
 * (RenderDeviceD3D::DrawBuilding @ 0x0059f2a0 reaches the doorway cells
 * through the building's portals). Outdoors only.
 *
 *   TELES='@telepoi Holtburg' THROTTLE=4 HEADINGS=8 SLICE_MS=4000 ROUNDS=3
 *   AC_BASE=http://localhost:<vite>/ AC_ACCOUNT=testacjs3 npx tsx tools/probe-interior-ceiling.ts
 */
import { adminCommand, enterWorld } from './lib/game-session.ts';
import { median } from './lib/perf-stats.ts';
import { FRAME_SAMPLER_SRC } from './lib/perf-toggles.ts';

const TAG = '[interior-ceiling]';
const teles = (process.env.TELES ?? '@telepoi Holtburg').split('|').map((s) => s.trim()).filter(Boolean);
const headings = Math.max(1, Number(process.env.HEADINGS ?? 8));
const throttle = Number(process.env.THROTTLE ?? 4);
const sliceMs = Number(process.env.SLICE_MS ?? 4000);
const rounds = Math.max(1, Number(process.env.ROUNDS ?? 3));

/** Interior roots: env-cell groups and their furniture pools, and server objects whose cell is an interior cell. */
const ROOTS = `(() => { const out = []; const s = window.__ac.sceneManager.scene;
  s.traverse((o) => { if (/^(envcell_|envfurninst_)/.test(o.name) || (o.userData && o.userData.envCellId)) out.push(o); });
  for (const c of s.children) { const id = c.userData && c.userData.objCellId; if (id && (id & 0xffff) >= 0x100 && (id & 0xffff) < 0xfffe) out.push(c); }
  return out; })()`;
const HIDE = `(() => { let n = 0; for (const r of ${ROOTS}) r.traverse((o) => { if (o.layers.mask !== 0x80000000) { o.layers.set(31); o.userData.__ceil = 1; n++; } }); return n; })()`;
const SHOW = `(() => { let n = 0; window.__ac.sceneManager.scene.traverse((o) => { if (o.userData && o.userData.__ceil) { o.layers.set(0); delete o.userData.__ceil; n++; } }); return n; })()`;

const { browser, page } = await enterWorld({ gpu: true, createCharacter: process.env.CHAR, timeoutMs: 420000 });
const cdp = await page.context().newCDPSession(page);
await cdp.send('Performance.enable');
const taskS = async (): Promise<number> => ((await cdp.send('Performance.getMetrics')) as { metrics: { name: string; value: number }[] }).metrics.find((m) => m.name === 'TaskDuration')!.value;
await page.evaluate(FRAME_SAMPLER_SRC);
console.log('CONFIG', JSON.stringify({ query: await page.evaluate('location.search'), teles, headings, throttle, sliceMs, rounds }));

const slice = async (hide: boolean): Promise<{ draws: number; render: number; task: number; hidden: number }> => {
  const hidden = Number(await page.evaluate(hide ? HIDE : SHOW));
  await page.waitForTimeout(700);
  if (hide) await page.evaluate(HIDE); // meshes made during the settle
  await page.evaluate('window.__ptab.start()');
  const t0 = await taskS();
  await page.waitForTimeout(sliceMs);
  const t1 = await taskS();
  const s = await page.evaluate('window.__ptab.stop()') as { renderMs: number[]; calls: number[]; frames: number };
  return { draws: median(s.calls), render: median(s.renderMs), task: ((t1 - t0) * 1000) / Math.max(1, s.frames), hidden };
};

try {
  for (const tele of teles) {
    await adminCommand(page, tele);
    await page.waitForTimeout(9000);
    if (throttle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
    const tot = { a: 0, b: 0, n: 0 };
    for (let i = 0; i < headings; i++) {
      const deg = (360 * i) / headings;
      await page.evaluate(`window.acDebug.setPlayerYaw(${(deg * Math.PI) / 180})`);
      await page.waitForTimeout(2500);
      const A: number[] = [], A2: number[] = [], B: number[] = [];
      let last = { a: await slice(false), b: await slice(true) };
      for (let r = 0; r < rounds; r++) {
        const a = await slice(false), b = await slice(true), a2 = await slice(false);
        A.push(a.task); B.push(b.task); A2.push(a2.task); last = { a, b };
      }
      const a = median(A), b = median(B), a2 = median(A2);
      tot.a += a; tot.b += b; tot.n++;
      console.log(`ROW ${tele} heading ${String(deg).padStart(3)}: draws ${last.a.draws} -> ${last.b.draws} (${last.b.hidden} interior nodes hidden)  render ${last.a.render.toFixed(1)} -> ${last.b.render.toFixed(1)} ms  main-thread/frame ${a.toFixed(1)} -> ${b.toFixed(1)} ms (${(b - a).toFixed(1)}; noise ${(a2 - a).toFixed(1)})`);
    }
    await page.evaluate(SHOW);
    if (throttle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    console.log(`PLACE ${tele}: mean main-thread/frame over ${tot.n} headings ${(tot.a / tot.n).toFixed(1)} -> ${(tot.b / tot.n).toFixed(1)} ms at x${throttle}`);
  }
} finally {
  await page.evaluate(SHOW).catch(() => undefined);
  await browser.close();
}
console.log(`${TAG} DONE`);
