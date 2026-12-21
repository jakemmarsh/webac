/**
 * perf-text-canvas-workload — frame times while the UI rebuilds text, on the real GPU.
 *
 * One build per run (the page it is pointed at). Compare two builds by serving each
 * from its own checkout and alternating runs (old, new, old, new) on the same machine.
 * Per run: an idle slice, then a workload slice that opens and closes the Attributes,
 * Skills and Inventory panels (F8 / F9 / F12) every STEP_MS, the way stat updates and
 * panel use rebuild DAT text. Reported per slice: rAF frame intervals (median, p95,
 * p99, max, count over 33 ms / 50 ms), long tasks (count, total, max), and the JS heap.
 *
 * Usage (env as tools/lib/game-session.ts: AC_BASE, AC_ACCOUNT, AC_BRIDGE …):
 *   LABEL=old IDLE_MS=15000 WORK_MS=40000 STEP_MS=150 THROTTLE=1 npx tsx tools/perf-text-canvas-workload.ts
 * Prints one JSON line starting with RESULT.
 */
import { enterWorld } from './lib/game-session.ts';

const num = (name: string, dflt: number): number => Number(process.env[name] ?? dflt);
const idleMs = num('IDLE_MS', 15000);
const workMs = num('WORK_MS', 40000);
const stepMs = num('STEP_MS', 150);
const throttle = num('THROTTLE', 1);
const label = process.env.LABEL ?? 'run';

const SAMPLER = `(() => {
  const st = { on: false, dts: [], last: 0, long: [], alive: true };
  const tick = (t) => { if (!st.alive) return; if (st.on && st.last) st.dts.push(t - st.last); st.last = t; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  try { new PerformanceObserver((l) => { if (st.on) for (const e of l.getEntries()) st.long.push(e.duration); }).observe({ entryTypes: ['longtask'] }); } catch (e) {}
  st.start = () => { st.dts = []; st.long = []; st.last = 0; st.on = true; };
  st.stop = () => { st.on = false; return { dts: st.dts, long: st.long, heapMb: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null, canvases: document.querySelectorAll('canvas').length }; };
  window.__ptcw = st; return 'ok';
})()`;

interface Raw { dts: number[]; long: number[]; heapMb: number | null; canvases: number }
const pct = (xs: number[], p: number): number => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const r1 = (n: number): number => Math.round(n * 10) / 10;
const summarize = (raw: Raw, ms: number) => ({
  frames: raw.dts.length,
  fps: r1((raw.dts.length * 1000) / ms),
  medianMs: r1(pct(raw.dts, 50)), p95Ms: r1(pct(raw.dts, 95)), p99Ms: r1(pct(raw.dts, 99)), maxMs: r1(Math.max(0, ...raw.dts)),
  over33: raw.dts.filter((d) => d > 33.4).length, over50: raw.dts.filter((d) => d > 50).length,
  longTasks: raw.long.length, longTotalMs: Math.round(raw.long.reduce((a, b) => a + b, 0)), longMaxMs: Math.round(Math.max(0, ...raw.long)),
  heapMb: raw.heapMb, canvases: raw.canvases,
});

const { browser, page } = await enterWorld({ gpu: true, timeoutMs: 420000 });
try {
  if (throttle > 1) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  }
  await page.waitForTimeout(8000);
  await page.evaluate(SAMPLER);
  const build = await page.evaluate('(window.__ac && window.__ac.build) || document.documentElement.dataset.build || null');

  await page.evaluate('window.__ptcw.start()');
  await page.waitForTimeout(idleMs);
  const idle = summarize((await page.evaluate('window.__ptcw.stop()')) as Raw, idleMs);

  await page.evaluate('window.__ptcw.start()');
  const keys = ['F8', 'F9', 'F12'];
  const t0 = Date.now();
  let presses = 0;
  while (Date.now() - t0 < workMs) {
    await page.keyboard.press(keys[presses % keys.length]);
    presses++;
    await page.waitForTimeout(stepMs);
  }
  const elapsed = Date.now() - t0;
  const work = summarize((await page.evaluate('window.__ptcw.stop()')) as Raw, elapsed);
  console.log('RESULT ' + JSON.stringify({ label, build, throttle, stepMs, presses, idle, work }));
} finally {
  await browser.close();
}
