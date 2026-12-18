/**
 * probe-fog-off-ab — review evidence for PERF.fog-off-keeps-programs. One page per SIDE:
 *   SIDE=old  fog off puts null in scene.fog (main today; the page starts with ?fogOffNull=1)
 *   SIDE=new  fog off keeps a fog that draws nothing (the branch)
 * At each place (TELES, admin account; none = where the character stands):
 *   1. a screenshot with fog on, then fog is switched off (SceneManager.setFogSystemDisabled, what Map
 *      View does in every era) and for 3 s every frame's interval is recorded: the programs created,
 *      the longest frame and the frames over 50 ms are the cost of the first fog-off on this side;
 *   2. a screenshot with fog off;
 *   3. the same-frame pixel check: in one task, fog off is rendered with the side's own stand-in, then
 *      with the other one (reviewFogOffNull flipped), then the first again. Pixels differing between
 *      the first and second are what the change does to the picture (must be 0); between the first
 *      and third is this method's own noise (must be 0);
 *   4. fog back on, 3 s recorded the same way.
 * Screenshots go to verification/fog-off-ab/<label>/.
 *
 * Usage (env as tools/lib/game-session.ts: AC_URL / AC_BASE / AC_ACCOUNT …):
 *   SIDE=new LABEL=eor TELES='@telepoi Holtburg' npx tsx tools/probe-fog-off-ab.ts
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { adminCommand, enterWorld } from './lib/game-session.ts';

const side = process.env.SIDE === 'old' ? 'old' : 'new';
const label = process.env.LABEL ?? 'run';
const teles = (process.env.TELES ?? '').split('|').map((s) => s.trim()).filter(Boolean);
const out = join('verification', 'fog-off-ab', label);
mkdirSync(out, { recursive: true });
if (side === 'old' && !/fogOffNull=1/.test(process.env.AC_URL ?? '')) {
  const base = process.env.AC_URL;
  if (base) process.env.AC_URL = `${base}&fogOffNull=1`;
  else throw new Error('SIDE=old needs AC_URL (the probe appends &fogOffNull=1 to it)');
}

const { browser, page } = await enterWorld({ gpu: true, timeoutMs: 420000, viewport: { width: 1600, height: 900 } });
const isNull = await page.evaluate('window.__ac.sceneManager.reviewFogOffNull');
console.log('CONFIG', JSON.stringify({ query: (await page.evaluate('location.search') as string).replace(/(account|password)=[^&]+/g, '$1=x'), side, reviewFogOffNull: isNull, teles, label }));
if (typeof isNull !== 'boolean') { await browser.close(); throw new Error('sceneManager.reviewFogOffNull is missing: not the fog branch?'); }
if (isNull !== (side === 'old')) { await browser.close(); throw new Error(`side ${side} but reviewFogOffNull=${isNull}`); }

const WATCH = (ms: number, act: string) => `new Promise((res) => {
  const sm = window.__ac.sceneManager, r = sm.renderer; const p0 = r.info.programs.length; const ids0 = new Set(r.info.programs.map((p) => p.id));
  ${act};
  const t = []; let last = performance.now(); const end = last + ${ms};
  const f = (x) => { t.push(x - last); last = x; if (x < end) requestAnimationFrame(f); else {
    const made = r.info.programs.filter((p) => !ids0.has(p.id)).length;
    res({ programsBefore: p0, programsAfter: r.info.programs.length, programsCreated: made, frames: t.length, maxFrameMs: Math.round(Math.max(...t)), over50: t.filter((d) => d > 50).length, fog: sm.scene.fog === null ? 'null' : (sm.scene.fog.near > 1e20 ? 'fogOff' : 'world') });
  } };
  requestAnimationFrame(f);
})`;
const PIXELS = `(() => {
  const sm = window.__ac.sceneManager, r = sm.renderer, gl = r.getContext(); const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const grab = () => { sm.render(); const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
  const mine = sm.reviewFogOffNull;
  const a = grab(); sm.reviewFogOffNull = !mine; let b; try { b = grab(); } finally { sm.reviewFogOffNull = mine; }
  const c = grab();
  let diff = 0, maxD = 0, self = 0, lit = 0;
  for (let i = 0; i < a.length; i += 4) { let d = 0, e = 0; for (let k = 0; k < 3; k++) { d = Math.max(d, Math.abs(a[i + k] - b[i + k])); e = Math.max(e, Math.abs(a[i + k] - c[i + k])); } if (d) { diff++; maxD = Math.max(maxD, d); } if (e) self++; if (a[i] + a[i + 1] + a[i + 2] > 24) lit++; }
  return { pixels: w * h, litPixels: lit, changed: diff, maxChannelDelta: maxD, methodNoise: self };
})()`;

const runPlace = async (name: string): Promise<void> => {
  await page.waitForTimeout(6000);
  await page.screenshot({ path: join(out, `${name}-${side}-1-fog-on.png`) });
  const off = await page.evaluate(WATCH(3000, 'sm.setFogSystemDisabled(true)'));
  console.log(`[fog-off-ab] ${name} ${side} FOG OFF`, JSON.stringify(off));
  await page.screenshot({ path: join(out, `${name}-${side}-2-fog-off.png`) });
  console.log(`[fog-off-ab] ${name} ${side} SAME-FRAME`, JSON.stringify(await page.evaluate(PIXELS)));
  const on = await page.evaluate(WATCH(3000, 'sm.setFogSystemDisabled(false)'));
  console.log(`[fog-off-ab] ${name} ${side} FOG ON AGAIN`, JSON.stringify(on));
};

if (teles.length === 0) await runPlace('here');
for (const t of teles) {
  await adminCommand(page, t);
  await page.waitForTimeout(12000);
  await runPlace(t.replace(/^@\w+\s*/, '').replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase() || 'place');
}
console.log(`[fog-off-ab] wrote ${out}`);
await browser.close();
