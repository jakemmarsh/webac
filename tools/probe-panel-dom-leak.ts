/**
 * Which panel leaks DOM nodes / listeners when opened and closed?
 *
 * tools/perf-soak.ts (150 min, 2026-12-19) found nodes 1.5k → 102k and
 * listeners 1.9k → 41k, all gained in its panel-cycling phase and kept after a
 * forced GC. This probe names the panel: for each retail panel key it opens and
 * closes the panel CYCLES times, forces a GC, and prints the per-cycle gain in
 * DOM nodes, JS event listeners and canvases created.
 *
 *   AC_BASE=http://localhost:<port>/ npx tsx tools/probe-panel-dom-leak.ts [--cycles 20] [--keys F12,F8]
 *
 * One live session at a time (the lead runs it). A panel that gains ~0 per
 * cycle after GC is clean; a steady gain is a leak.
 */
import { enterWorld } from './lib/game-session.ts';
import { soakCharacterName } from './perf-soak-lib.ts';

const args = process.argv.slice(2);
const arg = (n: string, d: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const CYCLES = Number(arg('--cycles', '20'));
const KEYS = arg('--keys', 'F12,F8,F9,F5,F6,F3,F4,F10,F11').split(',');

const { browser, page } = await enterWorld({ gpu: true, createCharacter: soakCharacterName(process.env.AC_ACCOUNT) });
const cdp = await page.context().newCDPSession(page);
await page.evaluate(`(() => { window.__probeCanvases = 0; const ce = document.createElement.bind(document);
  document.createElement = (t, ...a) => { if (String(t).toLowerCase() === 'canvas') window.__probeCanvases++; return ce(t, ...a); }; })()`);

async function counters(): Promise<{ nodes: number; listeners: number; canvases: number }> {
  await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
  await page.waitForTimeout(800);
  await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
  const dom = await cdp.send('Memory.getDOMCounters') as { nodes: number; jsEventListeners: number };
  const canvases = await page.evaluate('window.__probeCanvases') as number;
  return { nodes: dom.nodes, listeners: dom.jsEventListeners, canvases };
}

async function cycle(key: string, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await page.keyboard.press(key); await page.waitForTimeout(450);
    await page.keyboard.press(key); await page.waitForTimeout(200);
  }
}

await page.waitForTimeout(5000);
// Warm-up: a first open builds each panel once, which is not a leak.
for (const key of KEYS) await cycle(key, 2);
const idleA = await counters();
await page.waitForTimeout(CYCLES * 650);
const idleB = await counters();
const per = (a: number, b: number) => ((b - a) / CYCLES).toFixed(1);
console.log(`CONFIG cycles=${CYCLES} keys=${KEYS.join(',')}`);
console.log('key'.padEnd(8) + 'nodes/cycle'.padStart(13) + 'listeners/cycle'.padStart(17) + 'canvases/cycle'.padStart(16));
console.log('(idle)'.padEnd(8) + per(idleA.nodes, idleB.nodes).padStart(13) + per(idleA.listeners, idleB.listeners).padStart(17) + per(idleA.canvases, idleB.canvases).padStart(16));
let before = idleB;
for (const key of KEYS) {
  await cycle(key, CYCLES);
  const after = await counters();
  console.log(key.padEnd(8) + per(before.nodes, after.nodes).padStart(13) + per(before.listeners, after.listeners).padStart(17) + per(before.canvases, after.canvases).padStart(16));
  before = after;
}
await browser.close();
