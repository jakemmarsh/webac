/**
 * Which UI leaves backed 2D canvases out of the document ("loose", prod resource_beat textCanvasLoose)?
 *
 * Wraps document.createElement in the page, keeps a WeakRef to every canvas made, and after a forced GC counts
 * the ones that still have a backing (width and height > 0) and are not connected, grouped by the root of the
 * detached tree each sits in (ids / classes / data-* names only). Phases exercise the suspects one at a time.
 *
 *   AC_BASE=http://localhost:<port>/ AC_BRIDGE=ws://localhost:<port> AC_ACCOUNT=<test account> \
 *     npx tsx tools/probe-loose-text-canvases.ts [--phase-ms 60000]
 *
 * One live session at a time (the lead runs it).
 */
import { enterWorld } from './lib/game-session.ts';
import { soakCharacterName } from './perf-soak-lib.ts';

const args = process.argv.slice(2);
const arg = (n: string, d: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const PHASE_MS = Number(arg('--phase-ms', '60000'));

const { browser, page } = await enterWorld({ gpu: true, createCharacter: soakCharacterName(process.env.AC_ACCOUNT) });
const cdp = await page.context().newCDPSession(page);
const ev = <T>(js: string) => page.evaluate(js) as Promise<T>;

await ev(`(() => {
  const refs = window.__looseRefs = [];
  const ce = document.createElement.bind(document);
  document.createElement = (t, ...a) => { const el = ce(t, ...a); if (String(t).toLowerCase() === 'canvas') refs.push(new WeakRef(el)); return el; };
  const label = (n) => {
    if (!n || n.nodeType !== 1) return n ? '#' + n.nodeType : 'none';
    const attrs = n.getAttributeNames().filter((a) => a.startsWith('data-')).map((a) => a + '=' + String(n.getAttribute(a)).slice(0, 14));
    return n.nodeName.toLowerCase() + (n.id ? '#' + n.id : '') + (n.className && typeof n.className === 'string' ? '.' + n.className.split(/\\s+/).slice(0, 2).join('.') : '') + (attrs.length ? '[' + attrs.slice(0, 3).join(',') + ']' : '');
  };
  window.__looseScan = () => {
    const alive = []; const groups = {}; let made = refs.length, live = 0, loose = 0;
    for (const r of refs) {
      const c = r.deref(); if (!c) continue; alive.push(r); live++;
      if (c.isConnected || c.width === 0 || c.height === 0) continue;
      loose++;
      let root = c, depth = 0; while (root.parentNode) { root = root.parentNode; depth++; }
      const near = c.parentNode ? label(c.parentNode) : 'no-parent';
      const key = label(root) + ' <' + depth + '< ' + near + ' | ' + label(c);
      groups[key] = (groups[key] || 0) + 1;
    }
    window.__looseRefs.length = 0; for (const r of alive) window.__looseRefs.push(r);
    const top = Object.entries(groups).sort((a, b) => b[1] - a[1]).slice(0, 8);
    return { made, live, loose, top };
  };
})()`);

async function sample(tag: string): Promise<void> {
  const before = await ev<{ loose: number }>(`window.__looseScan()`);
  await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
  await page.waitForTimeout(600);
  await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
  const s = await ev<{ made: number; live: number; loose: number; top: Array<[string, number]> }>(`window.__looseScan()`);
  const counts = await ev<Record<string, number>>(`window.acDebug && window.acDebug.textCanvases ? window.acDebug.textCanvases() : {}`);
  console.log(`[loose] ${tag}: loose before GC ${before.loose}, after GC ${s.loose} · live canvases ${s.live} · backed ${counts.backed} tracked ${counts.tracked} retired ${counts.retired}`);
  for (const [k, n] of s.top) console.log(`    ${n} × ${k}`);
}

/** Jump every 2.5 s (vital ticks refresh the character panel) for `ms`, sampling at the end. */
async function busy(tag: string, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { await page.keyboard.press('Space'); await page.waitForTimeout(2500); }
  await sample(tag);
}

const OPEN = (tab: string): string => `(() => { const g = window.__ac.gameUI; if (!(g.charPanelVisible && g.charPanelTab === ${JSON.stringify(tab)})) g.toggleCharPage(${JSON.stringify(tab)}); })()`;

await page.waitForTimeout(5000);
await sample('baseline');
await busy('idle, no panel', PHASE_MS);
await ev(OPEN('skills'));
await busy('skills page open', PHASE_MS);
await ev(`window.__ac.gameUI.toggleCharPanel()`);
await busy('character panel closed', PHASE_MS);
await ev(`window.__ac.gameUI.toggleAutomationWindow()`);
await busy('automation window open', PHASE_MS);
await ev(OPEN('skills'));
await busy('automation window + skills page', PHASE_MS);
await ev(`window.__ac.gameUI.toggleAutomationWindow()`);
await busy('automation window closed, skills open', PHASE_MS);
await ev(OPEN('attributes'));
await busy('attributes page', PHASE_MS);

await browser.close();
process.exit(0);
