/**
 * probe-char-panel-evidence — the review evidence for PERF.char-panel-rebuilds: the character panel's
 * pixels in every state the change can touch, and its cost, on ONE build and ONE era per run. Run it
 * against the build without the change and the build with it (each served by its own Vite), then
 * `--compare <era> <a> <b>` reports the pixels that differ per scene.
 *
 * Scenes (clips of the panel 0x2100002e with the 3D canvas hidden, so only UI pixels compare):
 *   attributes, attributes-row (first row selected), skills, skills-row (a row selected: raise buttons
 *   when there is XP), skills-scrolled, titles (eras that have the page), hud (the whole page, panel
 *   open), attributes-resized + hud-resized (the browser at 1024x700), attributes-restored,
 *   skills-pre-loss, skills-after-webgl-loss (the game canvas's context lost and given back),
 *   skills-after-gpu-crash (a real GPU-process crash of this browser: every 2D canvas loses its pixels).
 * Cost: CPU throttled 4x, Skills page open, a jump every 2.5 s for COST_MS (stamina spent and regained
 * refreshes the panel as play does): frame intervals and text canvases made.
 *
 *   LABEL=before ERA=eor AC_BASE=http://localhost:5391/ AC_BRIDGE=ws://localhost:9391 AC_ACCOUNT=testacjs3 npx tsx tools/probe-char-panel-evidence.ts
 *   npx tsx tools/probe-char-panel-evidence.ts --compare eor before after
 * env: PREP (admin commands first, ';' between), SETTLE_MS (30000), COST_MS (40000), NO_CRASH=1.
 * Output: verification/char-panel-ab/<era>/<label>/*.png + result.json.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join('verification', 'char-panel-ab');
const ci = process.argv.indexOf('--compare');
if (ci >= 0) {
  const { PNG } = await import('pngjs');
  const pixelmatch = (await import('pixelmatch')).default;
  const [era, a, b] = [process.argv[ci + 1], process.argv[ci + 2], process.argv[ci + 3]];
  const diffPair = (pa: string, pb: string, out: string, label: string): void => {
    const A = PNG.sync.read(readFileSync(pa)); const B = PNG.sync.read(readFileSync(pb));
    if (A.width !== B.width || A.height !== B.height) { console.log(`COMPARE ${label}: sizes differ ${A.width}x${A.height} vs ${B.width}x${B.height}`); return; }
    const d = new PNG({ width: A.width, height: A.height });
    const n = pixelmatch(A.data, B.data, d.data, A.width, A.height, { threshold: 0 });
    if (n) writeFileSync(out, PNG.sync.write(d));
    console.log(`COMPARE ${label}: ${n} px differ of ${A.width * A.height} (${A.width}x${A.height})`);
  };
  const names = readdirSync(join(root, era, a)).filter((f) => f.endsWith('.png')).sort();
  for (const f of names) diffPair(join(root, era, a, f), join(root, era, b, f), join(root, era, `diff-${a}-${b}-${f}`), `${era} ${f.replace('.png', '')} ${a} vs ${b}`);
  // Inside one run: the panel after each loss against the same panel just before it.
  for (const run of [a, b]) for (const after of ['skills-after-webgl-loss', 'skills-after-gpu-crash']) {
    if (names.includes(`${after}.png`)) diffPair(join(root, era, run, 'skills-pre-loss.png'), join(root, era, run, `${after}.png`), join(root, era, `diff-${run}-pre-vs-${after}.png`), `${era} ${run}: skills-pre-loss vs ${after}`);
  }
  process.exit(0);
}

const { adminCommand, enterWorld } = await import('./lib/game-session.ts');
const era = process.env.ERA ?? 'eor';
const label = process.env.LABEL ?? 'run';
const out = join(root, era, label);
mkdirSync(out, { recursive: true });
const SETTLE_MS = Number(process.env.SETTLE_MS ?? 30000);
const COST_MS = Number(process.env.COST_MS ?? 40000);
const base = process.env.AC_BASE ?? 'http://localhost:5391/';
const account = process.env.AC_ACCOUNT ?? 'testacjs3';
const url = `${base}?ace&agent&debug&bridge=${process.env.AC_BRIDGE ?? 'ws://localhost:9391'}&account=${account}&password=${process.env.AC_PASSWORD ?? account}`
  + (era === 'eor' ? '' : `&era=${era}`) + (process.env.AC_EXTRA_QUERY ? `&${process.env.AC_EXTRA_QUERY}` : '');

const VISIBLE = (sel: string): string => `(() => { for (const el of document.querySelectorAll(${JSON.stringify(sel)})) { const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden') return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }; } return null; })()`;
const PANEL = VISIBLE('[data-layout-id="0x2100002e"]');
const LIST = `(() => { const p = [...document.querySelectorAll('[data-layout-id="0x2100002e"]')].find((e) => e.getBoundingClientRect().width > 0); if (!p) return null; let best = null; for (const el of p.querySelectorAll('[data-element-id="0x1000023d"]')) { const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0 && el.offsetParent !== null && (!best || r.height > best.height)) best = { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }; } return best; })()`;
const WORLD_HIDDEN = (hide: boolean): string => `(() => { const c = document.getElementById('game-canvas'); if (c) c.style.visibility = ${hide ? "'hidden'" : "''"}; })()`;
const OPEN = (tab: string): string => `(() => { const g = window.__ac.gameUI; if (!(g.charPanelVisible && g.charPanelTab === ${JSON.stringify(tab)})) g.toggleCharPage(${JSON.stringify(tab)}); return { visible: g.charPanelVisible, tab: g.charPanelTab }; })()`;
const COUNTS = `(() => { const d = window.acDebug; return d && d.textCanvases ? d.textCanvases() : null; })()`;
const HEALTH = `(() => { const h = window.__acHealth; return h ? { webglLost: h.webglLost, webglRestored: h.webglRestored, canvas2dLost: h.canvas2dLost, canvas2dRestored: h.canvas2dRestored, fontSheetBad: h.fontSheetBad ?? 0 } : null; })()`;

type Rect = { x: number; y: number; width: number; height: number };
const { browser, page } = await enterWorld({ gpu: true, timeoutMs: 420000, url });
const result: Record<string, unknown> = { era, label, url: url.replace(/password=[^&]*/, 'password=…') };
try {
  const ev = <T>(js: string): Promise<T> => page.evaluate(js) as Promise<T>;
  for (const c of (process.env.PREP ?? '').split(';').filter(Boolean)) { await adminCommand(page, c); await page.waitForTimeout(1500); }
  await page.waitForTimeout(SETTLE_MS);
  const viewport = page.viewportSize() ?? { width: 1280, height: 720 };
  const shots: Record<string, Rect | null | string> = {};
  const shot = async (name: string, whole = false): Promise<void> => {
    await page.mouse.move(5, 5);
    await page.waitForTimeout(1200);
    const clip = whole ? null : await ev<Rect | null>(PANEL);
    shots[name] = whole ? 'page' : clip;
    if (!whole && !clip) { console.log(`   ${name}: no panel`); return; }
    await ev(WORLD_HIDDEN(true));
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(out, `${name}.png`), ...(clip ? { clip } : {}) });
    await ev(WORLD_HIDDEN(false));
    console.log(`   shot ${name}${clip ? ` ${clip.width}x${clip.height}` : ''}`);
  };
  const clickRow = async (dy: number): Promise<void> => { const l = await ev<Rect | null>(LIST); if (l) await page.mouse.click(l.x + Math.round(l.width * 0.35), l.y + dy); else console.log('   no list to click'); };

  await ev(OPEN('attributes')); await shot('attributes');
  await clickRow(12); await shot('attributes-row');
  await ev(OPEN('skills')); await shot('skills');
  await clickRow(34); await shot('skills-row');
  { const l = await ev<Rect | null>(LIST); if (l) { await page.mouse.move(l.x + l.width / 2, l.y + l.height / 2); await page.mouse.wheel(0, 400); } }
  await shot('skills-scrolled');
  const titles = await ev<boolean>("window.__ac.gameUI.eraSupports('characterTitles')");
  result.titles = titles;
  if (titles) { await ev(OPEN('titles')); await shot('titles'); }
  await ev(OPEN('attributes')); await shot('hud', true);
  await page.setViewportSize({ width: 1024, height: 700 }); await page.waitForTimeout(2500);
  await shot('attributes-resized'); await shot('hud-resized', true);
  await page.setViewportSize(viewport); await page.waitForTimeout(2500);
  await shot('attributes-restored');

  // Cost: the Skills page open while stamina is spent and regained, CPU 4x slower.
  await ev(OPEN('skills')); await page.waitForTimeout(1500);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await page.mouse.click(Math.round(viewport.width * 0.7), Math.round(viewport.height * 0.35));
  await ev(`(() => { const w = window; w.__cpFrames = []; w.__cpLong = []; let last = performance.now(); const tick = (t) => { w.__cpFrames.push(t - last); last = t; if (w.__cpOn) requestAnimationFrame(tick); }; w.__cpOn = true; requestAnimationFrame(tick); try { w.__cpObs = new PerformanceObserver((l) => { for (const e of l.getEntries()) w.__cpLong.push(e.duration); }); w.__cpObs.observe({ entryTypes: ['longtask'] }); } catch {} })()`);
  const c0 = await ev<{ tracked: number } | null>(COUNTS);
  const t0 = Date.now(); let jumps = 0;
  while (Date.now() - t0 < COST_MS) { await page.keyboard.press('Space'); jumps++; await page.waitForTimeout(2500); }
  const c1 = await ev<{ tracked: number } | null>(COUNTS);
  const cost = await ev<Record<string, number>>(`(() => { const w = window; w.__cpOn = false; const f = w.__cpFrames.slice(2).sort((a, b) => a - b); const q = (p) => f.length ? +f[Math.min(f.length - 1, Math.floor(f.length * p))].toFixed(1) : 0; const sum = f.reduce((s, v) => s + v, 0); return { frames: f.length, meanMs: +(sum / Math.max(1, f.length)).toFixed(2), p50: q(0.5), p95: q(0.95), p99: q(0.99), maxMs: q(1), over50: f.filter((v) => v > 50).length, over100: f.filter((v) => v > 100).length, longTasks: w.__cpLong.length, longTaskMs: Math.round(w.__cpLong.reduce((s, v) => s + v, 0)), longTaskMaxMs: Math.round(Math.max(0, ...w.__cpLong)) }; })()`);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  result.cost = { ...cost, jumps, ms: Date.now() - t0, textCanvasesMade: c0 && c1 ? c1.tracked - c0.tracked : null };
  console.log('COST ' + JSON.stringify(result.cost));

  // Losses, the Skills page open (its kept canvases are the ones at stake).
  await page.waitForTimeout(8000);
  await shot('skills-pre-loss');
  const h0 = await ev<unknown>(HEALTH);
  await ev(`(() => { const gl = window.__ac.sceneManager.renderer.getContext(); const ext = gl.getExtension('WEBGL_lose_context'); if (!ext) return; ext.loseContext(); setTimeout(() => ext.restoreContext(), 2000); })()`);
  await page.waitForTimeout(7000);
  await shot('skills-after-webgl-loss');
  const h1 = await ev<unknown>(HEALTH);
  let h2: unknown = null;
  if (process.env.NO_CRASH !== '1') {
    await browser.newBrowserCDPSession().then((c) => c.send('Browser.crashGpuProcess')).catch((e) => console.log(`   Browser.crashGpuProcess failed: ${String(e).slice(0, 120)}`));
    await page.waitForTimeout(12000);
    await shot('skills-after-gpu-crash');
    h2 = await ev<unknown>(HEALTH).catch(() => null);
  }
  result.health = { before: h0, afterWebglLoss: h1, afterGpuCrash: h2 };
  result.shots = shots;
  console.log('HEALTH ' + JSON.stringify(result.health));
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  await browser.close();
}
