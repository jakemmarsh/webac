/**
 * probe-zero-pixel-draws — which draws reach no pixel? At 8 headings, one
 * frame is rendered with every scene mesh's draw wrapped in a WebGL2 occlusion
 * query (ANY_SAMPLES_PASSED_CONSERVATIVE, begun in the mesh's onBeforeRender
 * and ended in its onAfterRender; the hooks are put back before the frame's
 * task ends). A draw whose query passed no sample put nothing on screen: it
 * was off screen, behind what was already drawn, or all discarded. Reported
 * per category (tools/lib/draw-categories.ts) with the 15 meshes that had the
 * most zero-sample draws.
 *
 * What a result means:
 *  - "zero" is exact: that draw wrote no pixel (the conservative query only
 *    errs towards "passed"). A draw that passed may still be painted over
 *    later in the frame, so the zero count is a lower bound on waste.
 *  - Draws three.js culled by frustum are never issued, so they are not here.
 *  - CULL_CHECK=<toggle> renders each heading a second time in the same task
 *    with that cull off: a mesh the cull hides that passes samples with the
 *    cull off is a cull hiding something visible (CULLED-VISIBLE, must be 0;
 *    set EXACT=1 for it, so a conservative "maybe" is not reported).
 *
 * Usage (env; AC_URL / AC_BASE / AC_ACCOUNT … as tools/lib/game-session.ts):
 *   TELES='@telepoi Holtburg|@telepoi Arwic'   places (admin accounts); none = where the character stands
 *   CULL_CHECK=terrain-cull | particle-cull    (or AB_ON / AB_OFF with CULL_CHECK=custom)
 *   EXACT=1   ANY_SAMPLES_PASSED instead of the conservative query
 *   HEADINGS=8  TOP=15  CHAR=<name>
 *   TELES='@telepoi Holtburg' npx tsx tools/probe-zero-pixel-draws.ts
 */
import { adminCommand, enterWorld } from './lib/game-session.ts';
import { DRAW_CATEGORIES, emptyTally, tallyDraws, topZeroLabels, zeroPixelFrameSrc, type ZeroPixelFrame } from './lib/draw-categories.ts';
import { resolveToggle, type Toggle } from './lib/perf-toggles.ts';

const TAG = '[zero-pixel-draws]';
const teles = (process.env.TELES ?? process.env.TELE ?? '').split('|').map((s) => s.trim()).filter(Boolean);
const headings = Math.max(1, Number(process.env.HEADINGS ?? 8) || 8);
const top = Math.max(1, Number(process.env.TOP ?? 15) || 15);
const exact = process.env.EXACT === '1';
const cullName = process.env.CULL_CHECK?.trim();
const cull: Toggle | null = cullName ? resolveToggle(cullName === 'custom' ? { AB_ON: process.env.AB_ON, AB_OFF: process.env.AB_OFF } : { TOGGLE: cullName }) : null;

const { browser, page } = await enterWorld({ gpu: true, createCharacter: process.env.CHAR, timeoutMs: 420000 });
console.log('CONFIG', JSON.stringify({ query: await page.evaluate('location.search'), teles, headings, exact, cullCheck: cull?.name ?? null }));

const FRAME = zeroPixelFrameSrc({ exact, cull });

let culledVisibleExact = 0;
const pct = (z: number, n: number): string => (n ? `${((100 * z) / n).toFixed(1)}%` : '-');

/** → 'ok', or 'unavailable' when the context has no occlusion queries. Throws on a page-side error. */
const runPlace = async (label: string): Promise<'ok' | 'unavailable'> => {
  const tally = emptyTally();
  let unresolved = 0, noQuery = 0, culled = 0;
  const culledVisible = new Set<string>();
  for (let i = 0; i < headings; i++) {
    const deg = (360 * i) / headings;
    await page.evaluate(`window.acDebug.setPlayerYaw(${(deg * Math.PI) / 180})`);
    await page.waitForTimeout(2500);
    const res = await page.evaluate(FRAME) as ZeroPixelFrame;
    if (res.unavailable) { console.log(`${TAG} occlusion queries unavailable: ${res.unavailable}`); return 'unavailable'; }
    if (res.error) throw new Error(`${label} heading ${deg}: ${res.error}`);
    const rows = res.rows ?? [];
    const zero = rows.filter((r) => !r[2]).length;
    tallyDraws(rows, tally);
    unresolved += res.unresolved ?? 0; noQuery += res.noQuery ?? 0; culled += res.culled ?? 0;
    for (const l of res.culledVisible ?? []) culledVisible.add(l);
    console.log(`${TAG} ${label} heading ${String(deg).padStart(3)}: ${rows.length} draws, ${zero} zero-sample (${pct(zero, rows.length)}), ${res.hooked} meshes in the scene${cull ? `, ${res.culled} hidden by ${cull.name}, ${res.culledVisible?.length ?? 0} of them visible` : ''}`);
    if (rows.length === 0) console.log(`${TAG} WARN ${label} heading ${deg}: no draw was issued (canvas hidden, or the world is not up?)`);
  }
  console.log(`\nPLACE ${label}  (${headings} headings, one frame each)`);
  console.log(`  ${'category'.padEnd(22)} ${'draws'.padStart(7)} ${'zero'.padStart(7)} ${'zero %'.padStart(7)}`);
  for (const c of [...DRAW_CATEGORIES, ...Object.keys(tally.byCategory).filter((k) => !(DRAW_CATEGORIES as readonly string[]).includes(k))]) {
    const v = tally.byCategory[c];
    console.log(`  ${c.padEnd(22)} ${String(v.issued).padStart(7)} ${String(v.zero).padStart(7)} ${pct(v.zero, v.issued).padStart(7)}`);
  }
  console.log(`  ${'all'.padEnd(22)} ${String(tally.issued).padStart(7)} ${String(tally.zero).padStart(7)} ${pct(tally.zero, tally.issued).padStart(7)}`);
  if (unresolved || noQuery) console.log(`  not counted: ${unresolved} draws whose query never resolved, ${noQuery} draws with no query object`);
  console.log(`  top ${top} zero-sample meshes (zero / draws over the ${headings} headings):`);
  for (const t of topZeroLabels(tally, top)) console.log(`    ${String(t.zero).padStart(4)} / ${String(t.issued).padEnd(4)} [${t.category}] ${t.label}`);
  if (cull) {
    console.log(`  ${culledVisible.size === 0 ? 'CULLED-VISIBLE 0' : `CULLED-VISIBLE BAD ${culledVisible.size}`}: ${cull.name} hid ${culled} mesh draws over the headings${exact ? '' : ' (conservative query: rerun with EXACT=1 before trusting a non-zero count)'}`);
    for (const l of [...culledVisible].slice(0, top)) console.log(`    visible but culled: ${l}`);
    if (exact) culledVisibleExact += culledVisible.size;
  }
  console.log('RESULT', JSON.stringify({ place: label, headings, issued: tally.issued, zero: tally.zero, byCategory: tally.byCategory, unresolved, noQuery, culled: cull ? culled : undefined, culledVisible: cull ? [...culledVisible] : undefined }));
  return 'ok';
};

let failed: unknown = null;
try {
  await page.waitForTimeout(20000);
  let state = teles.length === 0 ? await runPlace('start') : 'ok';
  for (const t of teles) {
    if (state !== 'ok') break;
    await adminCommand(page, t); await page.waitForTimeout(25000);
    state = await runPlace(t);
  }
} catch (e) { failed = e; console.error(`${TAG} ERROR`, (e as Error).message); }
await browser.close();
console.log(`${TAG} DONE${failed ? ' (with an error, see above)' : culledVisibleExact ? ` (${culledVisibleExact} visible meshes culled, see CULLED-VISIBLE)` : ''}`);
process.exit(failed || culledVisibleExact ? 1 : 0);
