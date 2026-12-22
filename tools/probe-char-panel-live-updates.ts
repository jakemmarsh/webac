/**
 * probe-char-panel-live-updates — does the character panel, updated in place by real play (a skill
 * raised with the panel's own raise button, an attribute raised, a skill trained), show exactly what a
 * panel built from scratch shows for the same character? Session 1 does the actions with the panel
 * open and captures it after each; session 2 is a new page (nothing kept) on the same character and
 * captures the same scenes; then every pair is compared (pixelmatch threshold 0).
 *
 *   ERA=eor AC_BASE=http://localhost:5391/ AC_BRIDGE=ws://localhost:9391 AC_ACCOUNT=testacjs3 npx tsx tools/probe-char-panel-live-updates.ts
 * env: TRAIN (skill names to try, ',' between), RAISE_ATTR (default Strength), SETTLE_MS (25000).
 * Output: verification/char-panel-ab/<era>/live/{updated,fresh}-*.png. It spends the character's XP.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
import { enterWorld } from './lib/game-session.ts';

const era = process.env.ERA ?? 'eor';
const out = join('verification', 'char-panel-ab', era, 'live');
mkdirSync(out, { recursive: true });
const account = process.env.AC_ACCOUNT ?? 'testacjs3';
const url = `${process.env.AC_BASE ?? 'http://localhost:5391/'}?ace&agent&debug&bridge=${process.env.AC_BRIDGE ?? 'ws://localhost:9391'}&account=${account}&password=${process.env.AC_PASSWORD ?? account}`
  + (era === 'eor' ? '' : `&era=${era}`);
const SETTLE_MS = Number(process.env.SETTLE_MS ?? 25000);
const TRAIN = (process.env.TRAIN ?? 'Cooking,Fletching,Alchemy,Lockpick,Healing,Jump,Run,Appraise Item,Assess Creature,Deception,Leadership,Loyalty,Salvaging').split(',');
const ATTR = process.env.RAISE_ATTR ?? 'Strength';

type Rect = { x: number; y: number; width: number; height: number };
const PANEL = `(() => { for (const el of document.querySelectorAll('[data-layout-id="0x2100002e"]')) { const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0) return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }; } return null; })()`;
const LIST = `(() => { const p = [...document.querySelectorAll('[data-layout-id="0x2100002e"]')].find((e) => e.getBoundingClientRect().width > 0); if (!p) return null; let best = null; for (const el of p.querySelectorAll('[data-element-id="0x1000023d"]')) { const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0 && el.offsetParent !== null && (!best || r.height > best.height)) best = { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }; } return best; })()`;
const OPEN = (tab: string): string => `(() => { const g = window.__ac.gameUI; if (!(g.charPanelVisible && g.charPanelTab === ${JSON.stringify(tab)})) g.toggleCharPage(${JSON.stringify(tab)}); })()`;
const HIDE = (h: boolean): string => `(() => { const c = document.getElementById('game-canvas'); if (c) c.style.visibility = ${h ? "'hidden'" : "''"}; })()`;

async function session(kind: 'updated' | 'fresh'): Promise<void> {
  const { browser, page } = await enterWorld({ gpu: true, timeoutMs: 420000, url });
  try {
    const ev = <T>(js: string): Promise<T> => page.evaluate(js) as Promise<T>;
    await page.waitForTimeout(SETTLE_MS);
    const shot = async (name: string): Promise<void> => {
      await page.mouse.move(5, 5); await page.waitForTimeout(1500);
      const clip = await ev<Rect | null>(PANEL); if (!clip) { console.log(`   ${name}: no panel`); return; }
      await ev(HIDE(true)); await page.waitForTimeout(250);
      await page.screenshot({ path: join(out, `${kind}-${name}.png`), clip });
      await ev(HIDE(false));
    };
    const clickRow = async (dy: number): Promise<void> => { const l = await ev<Rect | null>(LIST); if (l) await page.mouse.click(l.x + Math.round(l.width * 0.35), l.y + dy); };
    const act = kind === 'updated';

    // 1. Skills: select the first skill row; raise it once with the panel's own raise button (the mouse).
    await ev(OPEN('skills')); await page.waitForTimeout(800); await clickRow(34); await page.waitForTimeout(600);
    if (act) {
      const p = await ev<Rect | null>(PANEL);
      if (p) { await page.mouse.click(p.x + p.width - 27, p.y + p.height - 17); await page.waitForTimeout(2500); }
      console.log('   raised the selected skill with the raise button');
    }
    await shot('skills-raised');
    // 2. Attributes: raise one (the agent's raise acts through the panel's path), row 1 selected for the capture.
    await ev(OPEN('attributes')); await page.waitForTimeout(800);
    if (act) { const r = await ev<unknown>(`window.__acAgent.raise(${JSON.stringify(ATTR)})`); console.log('   raise attribute: ' + JSON.stringify(r).slice(0, 200)); await page.waitForTimeout(2500); }
    await clickRow(12); await page.waitForTimeout(600);
    await shot('attribute-raised');
    // 3. Skills: train one, the page open while it happens.
    await ev(OPEN('skills')); await page.waitForTimeout(800);
    if (act) {
      let trained = 'none';
      for (const s of TRAIN) { const r = await ev<{ ok?: boolean }>(`window.__acAgent.trainSkill(${JSON.stringify(s)})`).catch(() => null); if (r && r.ok) { trained = s; break; } }
      console.log(`   trained: ${trained}`); await page.waitForTimeout(3000);
    }
    await clickRow(34); await page.waitForTimeout(600);
    await shot('skill-trained');
    // The panel closed and opened again in the same session (the first session only): same picture?
    if (act) {
      await ev(`window.__ac.gameUI.toggleCharPanel()`); await page.waitForTimeout(1500);
      await ev(OPEN('skills')); await page.waitForTimeout(800); await clickRow(34); await page.waitForTimeout(600);
      await shot('skill-trained-reopened');
    }
    { const l = await ev<Rect | null>(LIST); if (l) { await page.mouse.move(l.x + l.width / 2, l.y + l.height / 2); await page.mouse.wheel(0, 300); } }
    await shot('skill-trained-scrolled');
    if (act) await page.waitForTimeout(4000);
  } finally { await browser.close(); }
}

await session('updated');
await session('fresh');
// skills-raised is a capture only: the fresh session sees the later raise and training too. The raised
// skill's row and its raise buttons are compared in skill-trained (the same row selected, final state).
for (const n of ['attribute-raised', 'skill-trained', 'skill-trained-scrolled']) {
  try {
    const A = PNG.sync.read(readFileSync(join(out, `updated-${n}.png`))); const B = PNG.sync.read(readFileSync(join(out, `fresh-${n}.png`)));
    const d = new PNG({ width: A.width, height: A.height });
    const px = A.width === B.width && A.height === B.height ? pixelmatch(A.data, B.data, d.data, A.width, A.height, { threshold: 0 }) : -1;
    if (px) writeFileSync(join(out, `diff-${n}.png`), PNG.sync.write(d));
    console.log(`LIVE ${era} ${n}: updated-in-place vs fresh build: ${px} px differ`);
  } catch (e) { console.log(`LIVE ${era} ${n}: ${String(e).slice(0, 120)}`); }
}
{
  const A = PNG.sync.read(readFileSync(join(out, 'updated-skill-trained-reopened.png'))); const B = PNG.sync.read(readFileSync(join(out, 'fresh-skill-trained.png')));
  const px = A.width === B.width && A.height === B.height ? pixelmatch(A.data, B.data, new PNG({ width: A.width, height: A.height }).data, A.width, A.height, { threshold: 0 }) : -1;
  console.log(`LIVE ${era} skill-trained: closed and reopened vs fresh build: ${px} px differ`);
}
