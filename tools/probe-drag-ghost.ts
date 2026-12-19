/**
 * probe-drag-ghost — which item drags carry a drag image (BUG.paperdoll-figure-drag-ghost: a drag off the
 * paperdoll's 3D figure showed no ghost; a slot drag did).
 *
 * A page screenshot never shows the browser's drag image (the OS draws it), so this records what each
 * mouse-driven drag hands to DataTransfer.setDragImage: the element, its size, hotspot and pixels. It
 * presses and drags the real mouse over a grid on the figure's drag band (0x100001d6), then, with the
 * Slots box checked, over every draggable equipment slot, and writes each distinct image as a PNG.
 * Every drag is released where it started moving (inside the paperdoll), so nothing is unequipped.
 *
 * Usage (env as tools/lib/game-session.ts; the character should wear something):
 *   PREP_DBLCLICK='1292,582;1325,582' double-clicks those points first (wear pack items)
 *   AC_URL='http://localhost:5391/?ace&agent&bridge=ws://localhost:9090&account=…&password=…' LABEL=eor \
 *     bash tools/with-gpu-lock.sh -- npx tsx tools/probe-drag-ghost.ts
 * Output: verification/drag-ghost/<LABEL>/{report.json, page.png, ghost-*.png}; prints one DRAG line per press.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { adminCommand, enterWorld } from './lib/game-session.ts';

const label = process.env.LABEL ?? 'run';
const out = join('verification', 'drag-ghost', label);
mkdirSync(out, { recursive: true });

const HOOK = `(() => {
  if (window.__dragLog) return;
  window.__dragLog = [];
  let cur = null;
  window.addEventListener('dragstart', (e) => {
    const t = e.target instanceof Element ? e.target : null;
    cur = { target: t ? (t.getAttribute('data-element-id') || t.className || t.tagName) : '?', payload: '', image: null, prevented: false };
    window.__dragLog.push(cur);
    setTimeout(() => { if (cur) { cur.prevented = e.defaultPrevented; try { cur.payload = (e.dataTransfer && e.dataTransfer.types || []).join(','); } catch {} } }, 0);
  }, true);
  const orig = DataTransfer.prototype.setDragImage;
  DataTransfer.prototype.setDragImage = function (el, x, y) {
    let url = '', opaque = -1, w = 0, h = 0;
    try {
      if (el instanceof HTMLCanvasElement) {
        w = el.width; h = el.height; url = el.toDataURL('image/png');
        const d = el.getContext('2d').getImageData(0, 0, w, h).data; opaque = 0;
        for (let i = 3; i < d.length; i += 4) if (d[i] > 0) opaque++;
      } else if (el instanceof HTMLElement) { const r = el.getBoundingClientRect(); w = Math.round(r.width); h = Math.round(r.height); }
    } catch {}
    if (cur) cur.image = { tag: el && el.tagName, w, h, x, y, opaque, url };
    return orig.call(this, el, x, y);
  };
})()`;

interface DragRec { target: string; payload: string; prevented: boolean; image: { tag: string; w: number; h: number; x: number; y: number; opaque: number; url: string } | null }

async function pressDrag(page: Page, x: number, y: number): Promise<DragRec | null> {
  const before = await page.evaluate('window.__dragLog.length') as number;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 6; i++) { await page.mouse.move(x + i * 4, y + i * 2); await page.waitForTimeout(30); }
  await page.waitForTimeout(120);
  await page.mouse.move(x, y);
  await page.mouse.up();
  await page.waitForTimeout(250);
  const log = await page.evaluate('window.__dragLog') as DragRec[];
  return log.length > before ? log[log.length - 1] : null;
}

const { browser, page } = await enterWorld({ gpu: true, timeoutMs: 420000 });
console.log('CONFIG', JSON.stringify({ query: (await page.evaluate('location.search') as string).replace(/password=[^&]*/, 'password=…'), label }));
await page.evaluate(HOOK);
await page.waitForTimeout(4000);

const bandBox = async () => page.evaluate(`(() => { const b = document.querySelector('[data-element-id="0x100001d6"]'); if (!b) return null; const r = b.getBoundingClientRect(); return r.width > 0 ? { x: r.x, y: r.y, w: r.width, h: r.height } : null; })()`) as Promise<{ x: number; y: number; w: number; h: number } | null>;
let band = await bandBox();
if (!band) { await page.keyboard.press('F12'); await page.waitForTimeout(2500); band = await bandBox(); }
console.log('BAND', JSON.stringify(band));
// PREP_CI="75,39,65": admin-create these weenie ids first (local admin accounts only).
for (const id of (process.env.PREP_CI ?? '').split(',').filter(Boolean)) { await adminCommand(page, `@ci ${id}`); await page.waitForTimeout(1200); }
if (process.env.PREP_CI) await page.screenshot({ path: join(out, 'page-prep.png') });
// PREP_DBLCLICK="x,y;x,y": double-click these points first (pack items to wear, read off an earlier page.png).
for (const pt of (process.env.PREP_DBLCLICK ?? '').split(';').filter(Boolean)) {
  const [px, py] = pt.split(',').map(Number);
  await page.mouse.dblclick(px, py);
  await page.waitForTimeout(1500);
}
await page.screenshot({ path: join(out, 'page.png') });

const images = new Map<string, string>();
const rows: Record<string, unknown>[] = [];
const note = (where: string, x: number, y: number, r: DragRec | null) => {
  let file = '';
  if (r?.image?.url) {
    if (!images.has(r.image.url)) { const f = `ghost-${images.size + 1}.png`; images.set(r.image.url, f); writeFileSync(join(out, f), Buffer.from(r.image.url.split(',')[1], 'base64')); }
    file = images.get(r.image.url)!;
  }
  const row = { where, x: Math.round(x), y: Math.round(y), dragstart: !!r, prevented: r?.prevented ?? null, payload: r?.payload ?? '', image: r?.image ? { tag: r.image.tag, w: r.image.w, h: r.image.h, hot: [r.image.x, r.image.y], opaque: r.image.opaque, file } : null };
  rows.push(row);
  console.log('DRAG', JSON.stringify(row));
};

if (band) {
  for (let gy = 1; gy <= 9; gy++) for (let gx = 1; gx <= 4; gx++) {
    const x = band.x + (band.w * gx) / 5, y = band.y + (band.h * gy) / 10;
    note('figure', x, y, await pressDrag(page, x, y));
  }
}

// Slots view: every draggable equipment slot beside the figure.
const slots = await page.evaluate(`(() => {
  const band = document.querySelector('[data-element-id="0x100001d6"]');
  const root = band && band.parentElement; if (!root) return [];
  return [...root.querySelectorAll('[draggable="true"]')].filter((e) => e !== band).map((e) => { const r = e.getBoundingClientRect(); return { id: e.getAttribute('data-element-id') || '', x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width }; }).filter((s) => s.w > 0);
})()`) as { id: string; x: number; y: number }[];
console.log('SLOTS', slots.length);
for (const s of slots) note(`slot ${s.id}`, s.x, s.y, await pressDrag(page, s.x, s.y));

const fig = rows.filter((r) => r.where === 'figure');
const summary = {
  figurePresses: fig.length,
  figureDrags: fig.filter((r) => r.dragstart && !r.prevented).length,
  figureDragsWithImage: fig.filter((r) => r.dragstart && !r.prevented && r.image).length,
  figureCancelledWithImage: fig.filter((r) => r.prevented && r.image).length,
  slotDrags: rows.filter((r) => r.where !== 'figure' && r.dragstart && !r.prevented).length,
  slotDragsWithImage: rows.filter((r) => r.where !== 'figure' && r.dragstart && !r.prevented && r.image).length,
  distinctImages: images.size,
};
console.log('SUMMARY', JSON.stringify(summary));
writeFileSync(join(out, 'report.json'), JSON.stringify({ summary, rows }, null, 1));
await browser.close();
