/**
 * probe-char-panel-ab — the character panel's pixels and text-canvas rate on one build
 * (PERF.char-panel-rebuilds). Run it once per build (each served from its own checkout), then
 * compare the two output folders with `--compare a b`.
 *
 * Per run: enter the world, wait SETTLE_MS for vitals to fill (the panel shows them), open the
 * Attributes page (F8) and the Skills page (F9), save a clip of the panel for each, then leave the
 * Skills page open for RATE_MS while shooting the nearest monsters (stamina and XP updates refresh
 * the panel), and read acDebug.textCanvases() at both ends. The world's canvas is hidden for the clips.
 *   LABEL=before AC_URL='http://localhost:5391/?ace&agent&bridge=…&account=…&password=…' npx tsx tools/probe-char-panel-ab.ts
 *   npx tsx tools/probe-char-panel-ab.ts --compare before after
 * Output: verification/char-panel-ab/<LABEL>/{attributes,skills}.png + result.json; RESULT / COMPARE lines.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join('verification', 'char-panel-ab');
const ci = process.argv.indexOf('--compare');
if (ci >= 0) {
  const { PNG } = await import('pngjs');
  const pixelmatch = (await import('pixelmatch')).default;
  const [a, b] = [process.argv[ci + 1], process.argv[ci + 2]];
  for (const name of ['attributes', 'skills']) {
    const pa = PNG.sync.read(readFileSync(join(root, a, `${name}.png`)));
    const pb = PNG.sync.read(readFileSync(join(root, b, `${name}.png`)));
    if (pa.width !== pb.width || pa.height !== pb.height) { console.log(`COMPARE ${name}: sizes differ ${pa.width}x${pa.height} vs ${pb.width}x${pb.height}`); continue; }
    const diff = new PNG({ width: pa.width, height: pa.height });
    const n = pixelmatch(pa.data, pb.data, diff.data, pa.width, pa.height, { threshold: 0 });
    writeFileSync(join(root, `diff-${a}-${b}-${name}.png`), PNG.sync.write(diff));
    console.log(`COMPARE ${name}: ${n} px differ of ${pa.width * pa.height} (${pa.width}x${pa.height})`);
  }
  process.exit(0);
}

const { enterWorld } = await import('./lib/game-session.ts');
const label = process.env.LABEL ?? 'run';
const out = join(root, label);
mkdirSync(out, { recursive: true });
const settleMs = Number(process.env.SETTLE_MS ?? 45000);
const rateMs = Number(process.env.RATE_MS ?? 60000);
const RECT = `(() => { for (const el of document.querySelectorAll('[data-layout-id]')) { if (Number(el.getAttribute('data-layout-id')) === 0x2100002e) { const r = el.getBoundingClientRect(); if (r.width > 0) return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }; } } return null; })()`;
const WORLD_HIDDEN = (hide: boolean): string => `(() => { let big = null; for (const c of document.querySelectorAll('canvas')) { if (!big || c.width * c.height > big.width * big.height) big = c; } if (big) big.style.visibility = ${hide} ? 'hidden' : ''; document.body.style.background = ${hide} ? '#000' : ''; })()`;
const COUNTS = `(() => { const d = window.acDebug; return d && d.textCanvases ? d.textCanvases() : null; })()`;

const { browser, page } = await enterWorld({ gpu: true, timeoutMs: 420000 });
try {
  await page.waitForTimeout(settleMs);
  const shots: Record<string, unknown> = {};
  for (const [name, key] of [['attributes', 'F8'], ['skills', 'F9']] as const) {
    await page.keyboard.press(key);
    await page.waitForTimeout(2500);
    const clip = (await page.evaluate(RECT)) as { x: number; y: number; width: number; height: number } | null;
    shots[name] = clip;
    if (clip) {
      // The panel is see-through: hide the 3D world's canvas for the capture so only the panel's own pixels compare.
      await page.evaluate(WORLD_HIDDEN(true));
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(out, `${name}.png`), clip });
      await page.evaluate(WORLD_HIDDEN(false));
    }
  }
  const a = (await page.evaluate(COUNTS)) as { tracked: number } | null;
  // A fight: shoot the nearest monsters through the in-page agent API (the UI's own attack path). Each shot spends
  // stamina and each kill gives XP, so the open panel refreshes the way it does for a player with it open.
  const t0 = Date.now();
  let attacks = 0;
  while (Date.now() - t0 < rateMs) {
    const r = (await page.evaluate(`(async () => { const a = window.__acAgent; const o = await a.observe({ filter: 'monster', radius: 70, max: 20 }); const m = o.nearby.filter((x) => x.kind === 'monster').sort((x, y) => x.dist - y.dist)[0]; if (!m) return 'none'; const r = await a.attack(m.guid, { far: true }); return r && r.ok === false ? 'refused' : 'ok'; })()`).catch((e) => 'error: ' + String(e).slice(0, 80))) as string;
    if (r === 'ok') attacks++;
    await page.waitForTimeout(4000);
  }
  const jumps = attacks;
  const b = (await page.evaluate(COUNTS)) as { tracked: number } | null;
  const result = { label, shots, rateMs, attacks: jumps, made: a && b ? b.tracked - a.tracked : null, first: a, last: b };
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  console.log('RESULT ' + JSON.stringify(result));
} finally {
  await browser.close();
}
