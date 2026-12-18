/**
 * probe-toggle-same-frame — review evidence for a perf toggle in any era: at each place (TELES, or where
 * the character stands) it takes a screenshot with the toggle on and one with it off, and in one page
 * task renders on, off, on again and counts the pixels that differ (on vs off = what the change does to
 * the picture; on vs on = the method's own noise), plus the renderer's geometry count each way.
 * Screenshots go to verification/toggle-same-frame/<toggle>/<label>/.
 *
 *   TOGGLE=geometry-share LABEL=dm TELES='@telepoi Holtburg' AC_URL=… npx tsx tools/probe-toggle-same-frame.ts
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { adminCommand, enterWorld } from './lib/game-session.ts';
import { BUILTIN_TOGGLES } from './lib/perf-toggles.ts';

const name = process.env.TOGGLE ?? '';
const toggle = BUILTIN_TOGGLES[name];
if (!toggle) throw new Error(`TOGGLE must be one of ${Object.keys(BUILTIN_TOGGLES).join(', ')}`);
const label = process.env.LABEL ?? 'run';
const teles = (process.env.TELES ?? '').split('|').map((s) => s.trim()).filter(Boolean);
const out = join('verification', 'toggle-same-frame', name, label);
mkdirSync(out, { recursive: true });

const { browser, page } = await enterWorld({ gpu: true, timeoutMs: 420000, viewport: { width: 1600, height: 900 } });
console.log('CONFIG', JSON.stringify({ query: (await page.evaluate('location.search') as string).replace(/(account|password)=[^&]+/g, '$1=x'), toggle: name, teles, label }));

const PIXELS = `(() => {
  const sm = window.__ac.sceneManager, r = sm.renderer, gl = r.getContext(); const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const grab = () => { sm.render(); const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return { px, geos: r.info.memory.geometries, calls: r.info.render.calls }; };
  ${toggle.on}; const a = grab(); ${toggle.off}; const b = grab(); ${toggle.on}; const c = grab();
  let diff = 0, maxD = 0, self = 0, lit = 0;
  for (let i = 0; i < a.px.length; i += 4) { let d = 0, e = 0; for (let k = 0; k < 3; k++) { d = Math.max(d, Math.abs(a.px[i + k] - b.px[i + k])); e = Math.max(e, Math.abs(a.px[i + k] - c.px[i + k])); } if (d) { diff++; maxD = Math.max(maxD, d); } if (e) self++; if (a.px[i] + a.px[i + 1] + a.px[i + 2] > 24) lit++; }
  return { pixels: w * h, litPixels: lit, changed: diff, maxChannelDelta: maxD, methodNoise: self, geometriesOn: a.geos, geometriesOff: b.geos, drawCallsOn: a.calls, drawCallsOff: b.calls };
})()`;

const runPlace = async (place: string): Promise<void> => {
  await page.waitForTimeout(8000);
  await page.evaluate(`(() => { ${toggle.on}; })()`);
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(out, `${place}-on.jpg`), type: 'jpeg', quality: 85 });
  await page.evaluate(`(() => { ${toggle.off}; })()`);
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(out, `${place}-off.jpg`), type: 'jpeg', quality: 85 });
  console.log(`[same-frame] ${name} ${label} ${place}`, JSON.stringify(await page.evaluate(PIXELS)));
};

if (teles.length === 0) await runPlace('here');
for (const t of teles) {
  await adminCommand(page, t);
  await page.waitForTimeout(12000);
  await runPlace(t.replace(/^@\w+\s*/, '').replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase() || 'place');
}
console.log(`[same-frame] wrote ${out}`);
await browser.close();
