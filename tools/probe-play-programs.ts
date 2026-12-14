/**
 * probe-play-programs — which shader programs are created DURING PLAY (with
 * no cover up) around an arrival inside a building? Prod (2026-12-13
 * progress.md): the `cellobject` lighting variants linked after the cover are
 * the slow ones on Windows. The page is polled every animation frame from
 * before the teleport: each new program is logged with whether the
 * portal-space cover was up. Then creatures are spawned and deleted there.
 *
 * Run it on main and on a branch: the branch should list no `cellobject`
 * program created with the cover down.
 *
 *   SPOT='@teleloc 0xA9B40155 [108.766 34.9263 94.08]' WCIDS=7,185 TRIPS=2
 *   AC_BASE=http://localhost:<vite>/ AC_ACCOUNT=testacjs3 npx tsx tools/probe-play-programs.ts
 */
import { adminCommand, deleteSpawnsNear, enterWorld } from './lib/game-session.ts';

const spot = process.env.SPOT ?? '@teleloc 0xA9B40155 [108.766 34.9263 94.08]';
const away = process.env.AWAY ?? '@telepoi Arwic';
const wcids = (process.env.WCIDS ?? '7,185').split(',').map(Number);
const trips = Math.max(1, Number(process.env.TRIPS ?? 2));

const { browser, page } = await enterWorld({ gpu: true, createCharacter: process.env.CHAR, timeoutMs: 420000 });
const WATCH = `(() => { if (window.__ppp) return; const seen = new Set(); const w = window.__ppp = { log: [], mark: 'login' };
  const kind = (p) => { const k = String(p.cacheKey); const t = k.split(',');
    const fam = /cellobject/.test(k) ? 'cellobject' : /envcell/.test(k) ? 'envcell' : /landscape/.test(k) ? 'landscape' : /:object/.test(k) ? 'object' : 'plain';
    const lights = t.find((x, i) => i > 30 && i < 40 && /^\\d+$/.test(x) && Number(x) > 8) || '0';
    return p.type.replace('Material', '').replace('Mesh', '') + '/' + fam + (/software1999/.test(k) ? '+sw1999' : '') + '.p' + lights + (/srgb-linear/.test(k) ? '.offscreen' : ''); };
  const tick = () => { const r = window.__ac && window.__ac.sceneManager && window.__ac.sceneManager.renderer;
    if (r) for (const p of r.info.programs) if (!seen.has(p.id)) { seen.add(p.id);
      const ui = window.__ac.gameUI; w.log.push([w.mark, !!(ui && ui.portalSpaceCovering), kind(p)]); }
    requestAnimationFrame(tick); };
  tick(); })()`;
const mark = (m: string): Promise<unknown> => page.evaluate(`window.__ppp.mark = ${JSON.stringify(m)}`);
const tally = (xs: string[]): string => { const m = new Map<string, number>(); for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1); return [...m].map(([k, n]) => `${k}×${n}`).join(', ') || 'none'; };

try {
  await page.evaluate(WATCH);
  console.log('CONFIG', JSON.stringify({ query: await page.evaluate('location.search'), spot, away, wcids, trips, hasGameUi: await page.evaluate('!!(window.__ac && window.__ac.gameUI)') }));
  await adminCommand(page, '@god');
  for (let t = 1; t <= trips; t++) {
    await mark(`trip${t} arrive-indoors`);
    await adminCommand(page, spot);
    await page.waitForTimeout(15000);
    await mark(`trip${t} spawn`);
    for (const w of wcids) { await adminCommand(page, `@create ${w}`); await page.waitForTimeout(2500); }
    await page.waitForTimeout(4000);
    await mark(`trip${t} delete`);
    await deleteSpawnsNear(page, wcids, 60);
    await page.waitForTimeout(6000);
    if (t < trips) { await mark(`trip${t} leave`); await adminCommand(page, away); await page.waitForTimeout(15000); }
  }
  const log = await page.evaluate('window.__ppp.log') as [string, boolean, string][];
  const marks = [...new Set(log.map((l) => l[0]))];
  for (const m of marks) {
    const rows = log.filter((l) => l[0] === m);
    console.log(`STEP ${m}: under cover ${tally(rows.filter((r) => r[1]).map((r) => r[2]))} | COVER DOWN ${tally(rows.filter((r) => !r[1]).map((r) => r[2]))}`);
  }
  const play = log.filter((l) => l[0] !== 'login' && !l[1]);
  console.log(`RESULT programs created with the cover down after login: ${play.length}; cellobject among them: ${play.filter((l) => /cellobject/.test(l[2])).length}; not offscreen: ${play.filter((l) => !/offscreen/.test(l[2])).length}`);
  await adminCommand(page, '@ungod');
} finally {
  await deleteSpawnsNear(page, wcids, 60).catch(() => undefined);
  await browser.close();
}
