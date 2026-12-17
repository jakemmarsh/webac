/**
 * probe-ui-zoom-text — what UI text looks like at a browser zoom other than 100% (webac#39: a player at
 * 75% zoom, devicePixelRatio 0.75, saw chat and dialog text with strokes missing).
 *
 * Enters the world with the page's devicePixelRatio set to SCALE (what Ctrl -/+ does: the CSS viewport
 * grows or shrinks so the device size stays DEVICE), then screenshots the page in device pixels and
 * crops the chat window, enlarged 3x with no smoothing, into verification/ui-zoom-text/<label>/.
 * One scale per run (a context's scale is fixed); run it once per scale.
 *
 * Usage (env as tools/lib/game-session.ts: AC_BASE, AC_ACCOUNT …):
 *   LABEL=before SCALE=0.75 npx tsx tools/probe-ui-zoom-text.ts
 *   BROWSER=firefox … the same in Playwright's Firefox (headed; logs in with the agent URL of AC_BASE)
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { firefox, type Browser, type Page } from 'playwright';
import { enterWorld } from './lib/game-session.ts';

const s = Number(process.env.SCALE ?? 0.75);
const label = process.env.LABEL ?? 'run';
const DEVICE = { width: 1920, height: 950 };
const out = join('verification', 'ui-zoom-text', label);
mkdirSync(out, { recursive: true });

const viewport = { width: Math.round(DEVICE.width / s), height: Math.round(DEVICE.height / s) };
const ff = process.env.BROWSER === 'firefox';
let browser: Browser, page: Page;
if (ff) {
  const acct = process.env.AC_ACCOUNT ?? 'testacjs3';
  browser = await firefox.launch({ headless: false });
  page = await browser.newPage({ viewport, deviceScaleFactor: s });
  await page.goto(process.env.AC_URL ?? `${process.env.AC_BASE ?? 'http://localhost:5391/'}?ace&agent&bridge=ws://localhost:9090&account=${acct}&password=${acct}`);
  for (let i = 0; i < 240; i++) {
    if (await page.evaluate(`!!(window.__acAgent && window.__acAgent.observe().screen === 'world')`).catch(() => false)) break;
    await page.waitForTimeout(1000);
  }
  await page.waitForTimeout(8000);
} else {
  ({ browser, page } = await enterWorld({ gpu: true, timeoutMs: 420000, viewport, deviceScaleFactor: s }));
}
console.log('CONFIG', JSON.stringify({ query: await page.evaluate('location.search'), scale: s, label, viewport }));
await page.waitForTimeout(3000);
const info = await page.evaluate(`(() => {
  const canv = [...document.querySelectorAll('canvas')].filter((c) => getComputedStyle(c).imageRendering === 'pixelated' && c.getBoundingClientRect().width > 0);
  const ratios = {};
  for (const c of canv) { const r = c.getBoundingClientRect(); const k = (r.width * devicePixelRatio / c.width).toFixed(3); ratios[k] = (ratios[k] || 0) + 1; }
  return { dpr: devicePixelRatio, inner: [innerWidth, innerHeight], pixelatedCanvases: canv.length, devicePxPerCanvasPx: ratios };
})()`);
console.log('[ui-zoom-text]', JSON.stringify(info));
const tag = `${ff ? 'firefox-' : ''}${String(s).replace('.', '_')}`;
const pagePng = join(out, `page-${tag}.png`);
await page.screenshot({ path: pagePng, ...(ff ? {} : { scale: 'device' as const }) });
const cw = Math.round(560 * s), ch = Math.round(150 * s);
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', pagePng, '-vf', `crop=${cw}:${ch}:0:ih-${ch},scale=iw*3:ih*3:flags=neighbor`, join(out, `chat-${tag}-x3.png`)]);
console.log(`[ui-zoom-text] wrote ${out}`);
await browser.close();
