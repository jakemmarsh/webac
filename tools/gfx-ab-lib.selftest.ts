/**
 * Self-test for tools/lib/gfx-ab-lib.ts (pure functions only, no browser).
 * Usage: npx tsx tools/gfx-ab-lib.selftest.ts   (exit 1 on a failed check)
 */
import { runInNewContext } from 'node:vm';
import { assertStaffAccount, claimAccountOrExit, closeOwnPageWithBrowser, redactSecrets, type SignalHost } from './lib/game-session.ts';
import { EXPECT_TABLES } from './lib/gfx-ab-expect/index.ts';
import { WATER_ROWS } from './lib/gfx-ab-expect/water.ts';
import { browserDirFor, browserFilePaths, isWindowsPath, joinBrowserPath, planGameFileImport } from './lib/dw-game-files.ts';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import {
  AIM_CAMERA_JS, APPLY_VARIANT_JS as APPLY_VARIANT_JS_FOR_TEST, DEBUG_DEFAULTS, WARM_PENDING_JS, RESTORE_CLASSIC_JS, SHADOW_INFO_JS, UsageError, captureFileStem, captureOrder, costSummary, identicalVerdict, median, overallVerdict, parseArgs, pctOver, percentile, pixelDiffStats, planFor,
  renderMarkdown, rowVerdict, rowsForScene, runScenes, summarize, variantJs, variantSpec, warmVariantJs,
  type PlanRow, type Report, type RowResult, type SceneReport,
} from './lib/gfx-ab-lib.ts';

let fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { fail++; console.error(`FAIL ${name}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); } else console.log(`ok   ${name}`);
};
const throws = (name: string, fn: () => unknown, cls: new (...a: never[]) => Error = Error) => {
  try { fn(); fail++; console.error(`FAIL ${name}: did not throw`); } catch (e) { eq(name, e instanceof cls, true); }
};
/** An error thrown inside a vm context is another realm's Error, so `instanceof Error` fails: judge by shape. */
const throwsInPage = (name: string, fn: () => unknown) => {
  try { fn(); fail++; console.error(`FAIL ${name}: did not throw`); } catch (e) { eq(name, typeof (e as Error)?.message === 'string' && (e as Error).message.length > 0, true); }
};

// --- pixelDiffStats ---
const px = (n: number, v: number[]) => { const a = new Uint8Array(n * 4); for (let i = 0; i < n; i++) { a[i * 4] = v[0]; a[i * 4 + 1] = v[1]; a[i * 4 + 2] = v[2]; a[i * 4 + 3] = 255; } return a; };
const same = pixelDiffStats(px(10, [10, 20, 30]), px(10, [10, 20, 30]));
eq('identical buffers: max 0, mean 0, all in bin 0', [same.pixels, same.maxDiff, same.meanAbsDiff, same.hist[0]], [10, 0, 0, 10]);
const a = px(4, [100, 100, 100]); const b = px(4, [100, 100, 100]);
b[0] = 103; // pixel 0: R +3
b[4 + 1] = 98; // pixel 1: G -2
b[8 + 3] = 0; // pixel 2: alpha only, ignored
eq('max channel diff, either sign', pixelDiffStats(a, b).maxDiff, 3);
eq('mean abs diff over RGB values: (3+2)/(4*3)', pixelDiffStats(a, b).meanAbsDiff, 5 / 12);
eq('histogram: bins 0,2,3 = 2,1,1', [0, 2, 3].map((d) => pixelDiffStats(a, b).hist[d]), [2, 1, 1]);
eq('alpha-only change is not a difference', pixelDiffStats(px(3, [1, 2, 3]), (() => { const c = px(3, [1, 2, 3]); c[3] = 0; return c; })()).maxDiff, 0);
throws('length mismatch throws', () => pixelDiffStats(new Uint8Array(8), new Uint8Array(12)));
// The page gets this function as source: it must run with no imports and no outer names.
const shipped = runInNewContext(`(${pixelDiffStats.toString()})`) as typeof pixelDiffStats;
eq('shipped source runs in a bare context and agrees', JSON.stringify(shipped(a, b)), JSON.stringify(pixelDiffStats(a, b)));

// --- pctOver: strictly MORE than tol ---
const st = pixelDiffStats(a, b);
eq('pctOver tol 2: only the 3-diff pixel (1 of 4)', pctOver(st, 2), 25);
eq('pctOver tol 3: none over', pctOver(st, 3), 0);
eq('pctOver tol 0: both nonzero pixels', pctOver(st, 0), 50);

// --- identicalVerdict ---
const big = (over: number, total: number) => { const x = px(total, [0, 0, 0]); const y = px(total, [0, 0, 0]); for (let i = 0; i < over; i++) y[i * 4] = 9; return pixelDiffStats(x, y); };
const crit = { maxDiff: 2, pctWithin: 99.9 };
eq('0 of 10000 over: pass', identicalVerdict(big(0, 10000), crit).pass, true);
eq('10 of 10000 over (exactly 0.1%): pass', identicalVerdict(big(10, 10000), crit).pass, true);
eq('11 of 10000 over: fail', identicalVerdict(big(11, 10000), crit).pass, false);
eq('a diff of exactly the tolerance is within it', identicalVerdict(((): ReturnType<typeof pixelDiffStats> => { const x = px(5, [0, 0, 0]); const y = px(5, [2, 2, 2]); return pixelDiffStats(x, y); })(), crit).pass, true);
eq('one over the tolerance on every pixel fails', identicalVerdict(((): ReturnType<typeof pixelDiffStats> => { const x = px(5, [0, 0, 0]); const y = px(5, [3, 0, 0]); return pixelDiffStats(x, y); })(), crit).pass, false);
eq('zero pixels never passes', identicalVerdict(pixelDiffStats(new Uint8Array(0), new Uint8Array(0)), crit).pass, false);
eq('stricter criteria: 0.0 pct needs all within', identicalVerdict(big(1, 10000), { maxDiff: 2, pctWithin: 100 }).pass, false);

// --- percentile / median / summarize ---
eq('p95 nearest rank of 1..20 is 19', percentile(Array.from({ length: 20 }, (_, i) => i + 1), 95), 19);
eq('p95 of 21 values with one outlier is not the outlier', percentile([...Array(20).fill(10), 200], 95), 10);
eq('p95 of 22 with two outliers is the outlier', percentile([...Array(20).fill(10), 200, 200], 95), 200);
eq('percentile ignores order', percentile([5, 1, 3], 50), 3);
eq('percentile of nothing', percentile([], 95), null);
eq('percentile skips NaN', percentile([NaN, 4], 50), 4);
eq('median odd', median([3, 1, 2]), 2);
eq('median even averages the pair', median([4, 1, 2, 3]), 2.5);
eq('summarize', summarize([1, 2, 3, 4, 100]), { n: 5, median: 3, p95: 100, mean: 22 });
eq('summarize empty', summarize([]), null);

// --- costSummary pools rounds, notes timer presence ---
const cs = costSummary([{ frameMs: [16, 17], renderCpuMs: [2, 3], gpuMs: [1] }, { frameMs: [18], renderCpuMs: [4], gpuMs: [] }]);
eq('costSummary pools rounds', [cs.frames, cs.gpuTimer, cs.frameMs?.median, cs.renderCpuMs?.n, cs.gpuMs?.n], [3, true, 17, 3, 1]);
eq('busyGpuMs pools rounds; absent in older samples', [costSummary([{ frameMs: [16], renderCpuMs: [2], gpuMs: [1], busyGpuMs: [0.5, 0.7] }, { frameMs: [16], renderCpuMs: [2], gpuMs: [1] }]).busyGpuMs?.n, costSummary([{ frameMs: [16], renderCpuMs: [2], gpuMs: [1] }]).busyGpuMs], [2, null]);
eq('no GPU samples -> gpuTimer false, gpuMs null', (({ gpuTimer, gpuMs }) => [gpuTimer, gpuMs])(costSummary([{ frameMs: [16], renderCpuMs: [2], gpuMs: [] }])), [false, null]);

// --- variantSpec: the preset and the FULL 15-flag vector ---
const on = (e: object): string[] => Object.entries(e).filter(([, v]) => v === true).map(([k]) => k);
eq('classic: preset classic, every effect off', [variantSpec('classic').preset, on(variantSpec('classic').effects)], ['classic', []]);
eq('classic@end is classic', variantSpec('classic@end'), variantSpec('classic'));
eq('low: its eight effects', [variantSpec('low').preset, on(variantSpec('low').effects)], ['low', ['hemi', 'grade', 'aniso', 'sky', 'foliage', 'clouds', 'skydetail', 'water']]);
eq('medium: low plus ao, bloom, lights, waterdetail', on(variantSpec('medium').effects), ['hemi', 'grade', 'aniso', 'ao', 'bloom', 'lights', 'sky', 'foliage', 'clouds', 'skydetail', 'water', 'waterdetail']);
eq('high: all fifteen', on(variantSpec('high').effects).length, 15);
eq('fx:ao: preset high, ONLY ao on', [variantSpec('fx:ao').preset, on(variantSpec('fx:ao').effects)], ['high', ['ao']]);
eq('fx:none: preset high, nothing on', [variantSpec('fx:none').preset, on(variantSpec('fx:none').effects)], ['high', []]);
eq('fx:raw: fx:none plus forceRawLight; no other variant sets it', [variantSpec('fx:raw').preset, on(variantSpec('fx:raw').effects), variantSpec('fx:raw').debug, ['classic', 'low', 'fx:none', 'fx:lights'].map((c) => variantSpec(c).debug)], ['high', [], { forceRawLight: true }, [{}, {}, {}, {}]]);
eq('fx:lights-static: fx:lights with weaponLights off; no other variant touches it', [variantSpec('fx:lights-static').preset, on(variantSpec('fx:lights-static').effects), variantSpec('fx:lights-static').debug, ['classic', 'medium', 'fx:lights', 'fx:raw'].map((c) => 'weaponLights' in variantSpec(c).debug)], ['high', ['lights'], { weaponLights: false }, [false, false, false, false]]);
eq('fx:direct: high, every effect off, debug forceDirect only', [variantSpec('fx:direct').preset, on(variantSpec('fx:direct').effects), variantSpec('fx:direct').debug], ['high', [], { forceDirect: true }]);
eq('fx:shadows-opaque: high, ONLY shadows on, debug shadowAlphaCasters off', [variantSpec('fx:shadows-opaque').preset, on(variantSpec('fx:shadows-opaque').effects), variantSpec('fx:shadows-opaque').debug], ['high', ['shadows'], { shadowAlphaCasters: false }]);
eq('fx:pixel is gone (Phase 5 ships per-pixel lighting only: no smoothNormals switch)', (() => { try { variantSpec('fx:pixel'); return 'accepted'; } catch { return 'refused'; } })(), 'refused');
eq('plain fx:shadows / fx:smoothing set no debug switch', [variantSpec('fx:shadows').debug, variantSpec('fx:smoothing').debug], [{}, {}]);
eq('every debug switch any variant sets has a default (what a reset restores)', ['fx:raw', 'fx:direct', 'fx:lights-static', 'fx:shadows-opaque', 'fx:sky-probe', 'fx:sky-probe-stars', 'fx:clouds-probe', 'fx:skydetail-probe', 'fx:water-probe', 'fx:high-shed'].every((c) => Object.keys(variantSpec(c).debug).every((k) => k in DEBUG_DEFAULTS)), true);
eq('the defaults are the un-touched values (forced switches off; weapon lights, alpha casters and both portal-glow clamps on; Veil, cloud, sky-detail and water probes off; cut-out edges on with the shipped blend, the centred ramp and the coverage mips)', DEBUG_DEFAULTS, { forceRawLight: false, weaponLights: true, forceDirect: false, shadowAlphaCasters: true, veilProbe: false, veilProbeStars: false, cloudsProbe: false, skydetailProbe: false, waterProbe: false, luminousClassicCeiling: true, bloomInputCap: true, foliageAA: true, foliageAABlend: false, foliageAACentered: true, foliageAAMips: true });
eq('a +switch modifier keeps the base capture and moves only the named switches', [variantSpec('high+luminousClassicCeiling=0+bloomInputCap=0').preset, on(variantSpec('high+luminousClassicCeiling=0+bloomInputCap=0').effects).length, variantSpec('high+luminousClassicCeiling=0+bloomInputCap=0').debug], ['high', on(variantSpec('high').effects).length, { luminousClassicCeiling: false, bloomInputCap: false }]);
eq('a modifier stacks on a debug variant', variantSpec('fx:raw+bloomInputCap=1').debug, { forceRawLight: true, bloomInputCap: true });
throws('a modifier naming an unknown switch', () => variantSpec('high+sparkle=1'));
throws('a modifier with a value other than 0 or 1', () => variantSpec('high+bloomInputCap=2'));
throws('a modifier on an unknown capture', () => variantSpec('ultra+bloomInputCap=0'));
eq('parseArgs --cost-variants takes the new variants', parseArgs(['--cost-variants', 'fx:direct,fx:shadows-opaque,fx:smoothing']).costVariants, ['classic', 'fx:direct', 'fx:shadows-opaque', 'fx:smoothing']);
eq('every variant carries all 15 flags', ['classic', 'low', 'high', 'fx:none', 'fx:smoothing', 'fx:sky', 'fx:clouds', 'fx:skydetail', 'fx:lights-static', 'fx:direct', 'fx:shadows-opaque', 'fx:foliage', 'fx:water', 'fx:waterdetail', 'fx:watermirror'].map((c) => Object.keys(variantSpec(c).effects).length), [15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15]);
eq('fx:foliage+foliageAA=0: high, ONLY foliage on, debug foliageAA off', [variantSpec('fx:foliage+foliageAA=0').preset, on(variantSpec('fx:foliage+foliageAA=0').effects), variantSpec('fx:foliage+foliageAA=0').debug], ['high', ['foliage'], { foliageAA: false }]);
eq('fx:clouds-probe: high, ONLY clouds on, debug cloudsProbe on', [variantSpec('fx:clouds-probe').preset, on(variantSpec('fx:clouds-probe').effects), variantSpec('fx:clouds-probe').debug], ['high', ['clouds'], { cloudsProbe: true }]);
eq('fx:skydetail-probe: high, ONLY skydetail on, debug skydetailProbe on', [variantSpec('fx:skydetail-probe').preset, on(variantSpec('fx:skydetail-probe').effects), variantSpec('fx:skydetail-probe').debug], ['high', ['skydetail'], { skydetailProbe: true }]);
eq('fx:sky-probe: high, ONLY sky on, debug veilProbe on', [variantSpec('fx:sky-probe').preset, on(variantSpec('fx:sky-probe').effects), variantSpec('fx:sky-probe').debug], ['high', ['sky'], { veilProbe: true }]);
eq('fx:sky-probe-stars: high, ONLY sky on, debug veilProbeStars on', [variantSpec('fx:sky-probe-stars').preset, on(variantSpec('fx:sky-probe-stars').effects), variantSpec('fx:sky-probe-stars').debug], ['high', ['sky'], { veilProbeStars: true }]);
eq('fx:water-probe: high, ONLY water on, debug waterProbe on', [variantSpec('fx:water-probe').preset, on(variantSpec('fx:water-probe').effects), variantSpec('fx:water-probe').debug], ['high', ['water'], { waterProbe: true }]);
eq('fx:high-shed: active medium with exactly Medium\'s effects, chosen high with High\'s, no debug switch', [variantSpec('fx:high-shed').preset, on(variantSpec('fx:high-shed').effects), variantSpec('fx:high-shed').chosen, on(variantSpec('fx:high-shed').chosenEffects!), variantSpec('fx:high-shed').debug], ['medium', on(variantSpec('medium').effects), 'high', on(variantSpec('high').effects), {}]);
eq('only fx:high-shed carries a chosen preset', ['classic', 'low', 'medium', 'high', 'fx:water', 'fx:water-probe', 'fx:high-shed'].filter((c) => variantSpec(c).chosen !== undefined), ['fx:high-shed']);
eq('a +switch modifier stacks on fx:high-shed and keeps its chosen preset', [variantSpec('fx:high-shed+waterProbe=1').chosen, variantSpec('fx:high-shed+waterProbe=1').debug], ['high', { waterProbe: true }]);
eq('fx:sky: high with only the Veil on, no debug switch', [variantSpec('fx:sky').preset, Object.entries(variantSpec('fx:sky').effects).filter(([, v]) => v).map(([k]) => k), variantSpec('fx:sky').debug], ['high', ['sky'], {}]);
eq('a variant never aliases NO_EFFECTS', (() => { variantSpec('fx:none').effects.ao = true; return NO_EFFECTS.ao; })(), false);
throws('fx: with an unknown effect', () => variantSpec('fx:sparkle'));
throws('an unknown capture', () => variantSpec('ultra'));
eq('every row of every committed table names valid captures', Object.keys(EXPECT_TABLES).map((n) => planFor(n, ['classic', 'low', 'medium', 'high']).rows.every((r) => { variantSpec(r.a); variantSpec(r.b); return true; })), Object.keys(EXPECT_TABLES).map(() => true));

// --- warm-until-ready and the fixed view (page snippets, run in a vm) ---
{
  const page = (info: unknown, withTools = true) => {
    let renders = 0;
    const window = { __ac: { sceneManager: { render: () => { renders++; } }, gfxDebug: withTools ? { info: () => info } : undefined } };
    return { ready: runInNewContext(WARM_PENDING_JS, { window }) as boolean, renders };
  };
  eq('warm: a pending report holds the capture; it renders a frame each poll', page({ sky: { pending: true, state: 'baking' }, shader: {} }), { ready: false, renders: 1 });
  eq('warm: nothing pending (or no reports, or no debug tools) is ready', [page({ sky: { pending: false }, scaffold: { dwRawLight: 0 }, x: null }).ready, page({}).ready, page({}, false).ready], [true, true, true]);
  const calls: unknown[] = [];
  const v3 = (x = 0, y = 0, z = 0) => ({ x, y, z, set(a: number, b: number, c: number) { this.x = a; this.y = b; this.z = c; }, clone() { return v3(this.x, this.y, this.z); }, copy(o: { x: number; y: number; z: number }) { this.set(o.x, o.y, o.z); } });
  const cam = {
    position: v3(10, 20, 30), up: v3(0, 0, 1), fov: 50, quaternion: { tag: 'orig', clone() { return { tag: 'saved' }; }, copy(q: { tag: string }) { calls.push(['restoreQ', q.tag]); } },
    updateProjectionMatrix() { calls.push(['proj', this.fov]); }, updateMatrixWorld() {}, lookAt(x: number, y: number, z: number) { calls.push(['lookAt', +(x - 10).toFixed(6), +(y - 20).toFixed(6), +(z - 30).toFixed(6)]); },
  };
  const aim = runInNewContext(`${AIM_CAMERA_JS}; aimCamera`, { Math }) as (c: unknown, l: unknown, w: number, h: number) => () => void;
  const undo = aim(cam, { az: 90, alt: 0, hfov: 90 }, 200, 100);
  const vfov = 2 * Math.atan(Math.tan(Math.PI / 4) * 100 / 200) * 180 / Math.PI;
  eq('aim: az 90 alt 0 looks AC east (three +x), hfov 90 over a 2:1 frame', [calls[1], +(calls[0] as number[])[1].toFixed(6), [cam.up.x, cam.up.y, cam.up.z]], [['lookAt', 1, 0, 0], +vfov.toFixed(6), [0, 1, 0]]);
  undo();
  eq('aim: the restore puts the rotation, up and fov back', [calls.some((c) => JSON.stringify(c) === '["restoreQ","saved"]'), cam.fov, [cam.up.x, cam.up.y, cam.up.z]], [true, 50, [0, 0, 1]]);
  calls.length = 0;
  aim(cam, { az: 0, alt: 90, hfov: 80 }, 100, 100);
  eq('aim: alt 90 looks straight up (three +y)', calls.find((c) => (c as unknown[])[0] === 'lookAt'), ['lookAt', 0, 1, 0]);
  calls.length = 0;
  aim(cam, null, 100, 100)();
  eq('aim: no look touches nothing', calls, []);
  const bad = { ...cam, fov: 50, lookAt() { throw new Error('boom'); } };
  calls.length = 0;
  let threw = false;
  try { aim(bad, { az: 10, alt: 10, hfov: 80 }, 100, 100); } catch { threw = true; }
  eq('aim: a throw part-way puts the fov and rotation back before rethrowing', [threw, bad.fov, calls.some((c) => JSON.stringify(c) === '["restoreQ","saved"]')], [true, 50, true]);
}

// --- captureOrder: classic first, classic@end last, each once ---
const row = (a: string, b: string, expect: PlanRow['expect'] = 'identical', extra: Partial<PlanRow> = {}): PlanRow => ({ table: 't', scene: '*', a: a as PlanRow['a'], b: b as PlanRow['b'], expect, ...extra });
eq('captureOrder', captureOrder([row('classic', 'fx:ao'), row('classic', 'classic'), row('classic', 'classic@end'), row('classic', 'fx:none'), row('fx:ao', 'fx:none')]), ['classic', 'fx:ao', 'fx:none', 'classic@end']);
eq('captureOrder: classic@end listed first still runs last', captureOrder([row('classic', 'classic@end'), row('classic', 'low')]), ['classic', 'low', 'classic@end']);
throws('captureOrder rejects an unknown capture', () => captureOrder([row('classic', 'fx:nope')]));
eq('rowsForScene: * and the named scene only', rowsForScene([row('classic', 'low'), { ...row('classic', 'high'), scene: 'dungeon' }, { ...row('classic', 'medium'), scene: 'other' }], 'dungeon').map((r) => r.b), ['low', 'high']);
eq('captureFileStem', [captureFileStem('fx:ao'), captureFileStem('classic@end')], ['fx-ao', 'classic-end']);

// --- rowVerdict ---
const crit3 = { maxDiff: 2, pctWithin: 99.9 };
eq('identical row: 0 over passes, 50 of 100 over fails', [rowVerdict(row('classic', 'low'), big(0, 100), crit3).pass, rowVerdict(row('classic', 'low'), big(50, 100), crit3).pass], [true, false]);
eq('differs without minPctOver: any pixel over', [rowVerdict(row('classic', 'low', 'differs'), big(0, 100), crit3).pass, rowVerdict(row('classic', 'low', 'differs'), big(1, 100), crit3).pass], [false, true]);
eq('differs with minPctOver 5: 4 of 100 fails, 5 of 100 passes', [4, 5].map((n) => rowVerdict(row('classic', 'low', 'differs', { minPctOver: 5 }), big(n, 100), crit3).pass), [false, true]);
eq('differs: no pixels never passes', rowVerdict(row('classic', 'low', 'differs'), pixelDiffStats(new Uint8Array(0), new Uint8Array(0)), crit3).pass, false);
eq('any row always passes and is labelled informational', [rowVerdict(row('classic', 'low', 'any'), big(100, 100), crit3).pass, /informational/.test(rowVerdict(row('classic', 'low', 'any'), big(100, 100), crit3).reason)], [true, true]);
eq('the diff under the tolerance does not count as over (differs)', rowVerdict(row('classic', 'low', 'differs'), pixelDiffStats(px(5, [0, 0, 0]), px(5, [2, 2, 2])), crit3).pass, false);

// --- planFor / runScenes ---
eq('no --expect: a control row plus one informational row per non-classic preset', planFor(null, ['classic', 'low', 'high']).rows.map((r) => [r.a, r.b, r.expect]), [['classic', 'classic', 'identical'], ['classic', 'low', 'any'], ['classic', 'high', 'any']]);
eq('identical: every preset must match', planFor('identical', ['classic', 'medium']).rows.map((r) => [r.b, r.expect]), [['classic', 'identical'], ['medium', 'identical']]);
eq('base: the five base rows, classic as A, all identical', planFor('base', []).rows.map((r) => [r.a, r.b, r.expect]), [['classic', 'classic', 'identical'], ['classic', 'fx:none', 'identical'], ['classic', 'fx:raw', 'identical'], ['classic', 'fx:direct', 'identical'], ['classic', 'classic@end', 'identical']]);
eq('base: the fx:direct row applies to every scene', planFor('base', []).rows.filter((r) => r.b === 'fx:direct').map((r) => [r.scene, r.a, r.expect]), [['*', 'classic', 'identical']]);
eq('runScenes starts with the three stock scenes', runScenes('waveb').slice(0, 3).map((x) => x.name), ['holtburg-noon', 'holtburg-midnight', 'dungeon']);

// --- overallVerdict / report ---
const res = (a: string, b: string, pass: boolean, expect: RowResult['expect'] = 'identical'): RowResult => ({ table: 't', a: a as RowResult['a'], b: b as RowResult['b'], expect, maxDiff: pass ? 0 : 9, meanAbsDiff: 0, pctOver: pass ? 0 : 50, tol: 2, pixels: 100, pass, reason: pass ? 'ok' : 'differs a lot' });
const sc = (rows: RowResult[]): SceneReport => ({ name: 's', teleport: 't', timeOfDay: 0.5, rows, cost: {} });
eq('all rows pass', overallVerdict([sc([res('classic', 'classic', true), res('classic', 'low', true)])], 'base').pass, true);
const v = overallVerdict([sc([res('classic', 'classic', true), res('classic', 'high', false)])], 'base');
eq('one row fails: fail, names it', [v.pass, v.failures.length, /s: classic vs high expected identical/.test(v.failures[0])], [false, 1, true]);
const vc = overallVerdict([sc([res('classic', 'classic', false), res('classic', 'low', true)])], 'base');
eq('a failing control fails the run and says the harness is unstable', [vc.pass, /control/.test(vc.failures[0])], [false, true]);
const report: Report = {
  tool: 'gfx-ab', schema: 2, label: 'x', utc: 'u', origin: 'http://h', renderer: 'GPU', viewport: { width: 1, height: 1 }, devicePixelRatio: 1,
  options: { frames: 300, rounds: 3, presets: ['classic', 'low'], throttle: null, scale: null, expect: 'base', identicalMaxDiff: 2, identicalPct: 99.9, hudHidden: true, png: false },
  pinnedPixelRatio: null,
  scenes: [{ ...sc([res('classic', 'low', false), res('classic', 'fx:ao', true, 'any')]), cost: { low: costSummary([{ frameMs: [16], renderCpuMs: [2], gpuMs: [1.5] }]) } }],
  verdict: vc,
};
const md = renderMarkdown(report);
eq('markdown carries the FAIL row, the info row and the cost row', [/\| s \| t \| classic \| low \| identical \| 9 .*FAIL/.test(md), /\| fx:ao \| any .*info/.test(md), /\| s \| low \| 1 \| 1\.50 \/ 1\.50 \|/.test(md), /Verdict: FAIL \(--expect base\)/.test(md)], [true, true, true, true]);

// --- the page-side applyVariant (shipped as source): debug switches through gfxDebug.set, fail loud, reset ---
type Dbg = Record<string, unknown> | undefined;
const fakePage = (mkDbg: Dbg | ((calls: string[]) => Dbg)) => {
  const calls: string[] = [];
  const dbg = typeof mkDbg === 'function' ? mkDbg(calls) : mkDbg;
  const state = { active: 'classic', effects: { ...NO_EFFECTS } as Record<string, boolean> };
  const gfx = {
    setPreset: (p: string) => { calls.push(`preset:${p}`); state.active = p; },
    setEffects: (e: Record<string, boolean>) => { calls.push('effects'); state.effects = { ...e }; },
    get: () => state,
  };
  let renders = 0;
  const win = { __ac: { gfx, gfxDebug: dbg, sceneManager: { render: () => { renders++; calls.push('render'); } } }, __gfxabDebug: undefined };
  const run = (js: string) => runInNewContext(js, { window: win, performance: { now: () => 1 } });
  return { calls, run, renders: () => renders };
};
const setDbg = (calls: string[], refuse: string[] = []): Dbg => ({ set: (n: string, on: boolean) => { calls.push(`set:${n}=${on}`); return refuse.includes(n) ? false : true; } });
{
  const p = fakePage(undefined); p.run(variantJs(variantSpec('classic'))); // no gfxDebug at all, no switch needed
  eq('a variant with no debug switch needs no gfxDebug', p.calls, ['preset:classic', 'effects']);
}
{
  const p = fakePage((c) => setDbg(c)); const calls = p.calls;
  p.run(variantJs(variantSpec('fx:direct')));
  p.run(variantJs(variantSpec('fx:shadows-opaque')));
  p.run(variantJs(variantSpec('classic')));
  eq('switches go through gfxDebug.set, BEFORE the preset; the next variant first resets what the last one set', calls,
    ['set:forceDirect=true', 'preset:high', 'effects', 'set:forceDirect=false', 'set:shadowAlphaCasters=false', 'preset:high', 'effects', 'set:shadowAlphaCasters=true', 'preset:classic', 'effects']);
}
{
  const calls: string[] = []; const p = fakePage(setDbg(calls));
  p.run(variantJs(variantSpec('fx:lights-static'))); p.run(variantJs(variantSpec('fx:raw'))); p.run(variantJs(variantSpec('fx:raw')));
  eq('weaponLights restores to true; a repeated variant re-sets its switch', calls.filter((c) => c.startsWith('set:')), ['set:weaponLights=false', 'set:weaponLights=true', 'set:forceRawLight=true', 'set:forceRawLight=true']);
}
{
  const calls: string[] = []; const p = fakePage({ forceRawLight: (on: boolean) => calls.push(`raw:${on}`), weaponLights: (on: boolean) => calls.push(`wl:${on}`) });
  p.run(variantJs(variantSpec('fx:raw'))); p.run(variantJs(variantSpec('fx:lights-static'))); p.run(variantJs(variantSpec('classic')));
  eq('without gfxDebug.set the old named functions still serve forceRawLight and weaponLights (main\'s build)', calls, ['raw:true', 'raw:false', 'wl:false', 'wl:true']);
}
{
  const calls: string[] = []; const p = fakePage({ forceRawLight: () => calls.push('raw') });
  throwsInPage('without gfxDebug.set a switch with no older function (forceDirect) throws', () => p.run(variantJs(variantSpec('fx:direct'))));
  eq('...and nothing was changed before it threw (no silent measurement of the wrong thing)', p.calls, []);
  throwsInPage('without gfxDebug.set, shadowAlphaCasters throws', () => fakePage({}).run(variantJs(variantSpec('fx:shadows-opaque'))));
  throwsInPage('shadowAlphaCasters with no gfxDebug at all throws', () => fakePage(undefined).run(variantJs(variantSpec('fx:shadows-opaque'))));
  throwsInPage('fx:raw with no gfxDebug at all throws', () => fakePage(undefined).run(variantJs(variantSpec('fx:raw'))));
  const msg = (() => { try { fakePage({}).run(variantJs(variantSpec('fx:direct'))); return ''; } catch (e) { return String((e as Error).message); } })();
  eq('the error names the missing switch', /forceDirect/.test(msg) && /gfxDebug\.set is missing/.test(msg), true);
  const q = fakePage(setDbg([], ['forceDirect']));
  throwsInPage('a gfxDebug.set that refuses the name (returns false) throws', () => q.run(variantJs(variantSpec('fx:direct'))));
  eq('...and the preset was not touched', q.calls, []);
  const u = fakePage({ set: () => undefined });
  throwsInPage('a gfxDebug.set that answers undefined (not true) counts as a refusal', () => u.run(variantJs(variantSpec('fx:direct'))));
  eq('...and the preset was not touched either', u.calls, []);
}
{
  // The end of a capture task: a switch that fails to reset must not leave the page on High.
  const restore = (set: (n: string, on: boolean) => unknown) => {
    const calls: string[] = []; const state = { active: 'high' };
    const win = { __ac: { gfxDebug: { set } }, __gfxabDebug: { forceDirect: true, shadowAlphaCasters: true } as Record<string, boolean> };
    const gfx = { setPreset: (p: string) => { calls.push(`preset:${p}`); state.active = p; }, setEffects: () => { calls.push('effects'); } };
    runInNewContext(`${APPLY_VARIANT_JS_FOR_TEST} const defaults = ${JSON.stringify(DEBUG_DEFAULTS)}; try { throw 1; } catch (_) {} finally { ${RESTORE_CLASSIC_JS} }`, { window: win, gfx });
    return { calls, active: state.active, touched: Object.keys(win.__gfxabDebug) };
  };
  const ok = restore(() => true);
  eq('restore: switches reset, then Classic', [ok.active, ok.touched], ['classic', []]);
  const bad = restore((n) => { if (n === 'forceDirect') throw new Error('boom'); return true; });
  eq('restore: a throwing switch reset still returns the page to Classic (separate tries)', [bad.active, bad.calls], ['classic', ['preset:classic', 'effects']]);
  eq('restore: the other switch was still reset after the first failed', bad.touched, ['forceDirect']);
}
{
  const p = fakePage(setDbg([]));
  throwsInPage('a switch with no known default is refused', () => p.run(variantJs({ ...variantSpec('classic'), debug: { bogusSwitch: true } })));
  const w = p.run(warmVariantJs(variantSpec('fx:shadows-opaque'))) as { active: string; warmMs: number };
  eq('warmVariantJs: applies the variant, then ONE render, and answers the active preset and a CPU ms', [w.active, typeof w.warmMs, p.renders(), p.calls.slice(-3)], ['high', 'number', 1, ['preset:high', 'effects', 'render']]);
  eq('the warm render comes after the switch, not before', p.calls.indexOf('render') > p.calls.indexOf('preset:high'), true);
}
{
  const snap = (win: unknown) => runInNewContext(SHADOW_INFO_JS, { window: win });
  eq('SHADOW_INFO_JS: null without gfxDebug.info', [snap({ __ac: { gfxDebug: {} } }), snap({ __ac: {} }), snap({})], [null, null, null]);
  eq('SHADOW_INFO_JS: info().shadows when present', snap({ __ac: { gfxDebug: { info: () => ({ shadows: { cascades: [{ draws: 3, tris: 900 }] } }) } } }), { cascades: [{ draws: 3, tris: 900 }] });
  eq('SHADOW_INFO_JS: info() without shadows is null', snap({ __ac: { gfxDebug: { info: () => ({}) } } }), null);
}

// --- cost fields: warmMs and shadowInfo ---
const w1 = costSummary([{ frameMs: [16], renderCpuMs: [2], gpuMs: [1], warmMs: 40, shadowInfo: { c: 1 } }, { frameMs: [16], renderCpuMs: [2], gpuMs: [1], warmMs: 4 }, { frameMs: [16], renderCpuMs: [2], gpuMs: [1], warmMs: 6, shadowInfo: { c: 2 } }]);
eq('costSummary: warmMs pooled over rounds (median 6, p95 40), shadowInfo = the last round that read one', [w1.warmMs?.n, w1.warmMs?.median, w1.warmMs?.p95, w1.shadowInfo], [3, 6, 40, { c: 2 }]);
const w0 = costSummary([{ frameMs: [16], renderCpuMs: [2], gpuMs: [1] }]);
eq('costSummary: no warmMs / shadowInfo measured -> warmMs null, warmColdMs null, no shadowInfo key', [w0.warmMs, w0.warmColdMs, 'shadowInfo' in w0], [null, null, false]);
const wc = costSummary([40, 2, 2].map((warmMs) => ({ frameMs: [16], renderCpuMs: [2], gpuMs: [1], warmMs })));
eq('warm samples [40,2,2]: warmColdMs is round 1 (40), the median is a cached render (2)', [wc.warmColdMs, wc.warmMs?.median], [40, 2]);
eq('warmColdMs of w1 is its first round', w1.warmColdMs, 40);
const costRep = (cost: Record<string, ReturnType<typeof costSummary>>): Report => ({ ...report, scenes: [{ ...sc([]), cost }] });
const base0 = costSummary([{ frameMs: [16], renderCpuMs: [2], gpuMs: [1.5] }]);
const mdNone = renderMarkdown(costRep({ low: base0 }));
eq('markdown: neither column when nothing measured them', [/warm render CPU/.test(mdNone), /shadow info/.test(mdNone), mdNone.split('\n').find((l) => l.startsWith('| scene | preset'))], [false, false, '| scene | preset | frames | GPU | GPU busy | render CPU | frame interval |']);
const wOnly = costSummary([{ frameMs: [16], renderCpuMs: [2], gpuMs: [1], warmMs: 40 }, { frameMs: [16], renderCpuMs: [2], gpuMs: [1], warmMs: 4 }, { frameMs: [16], renderCpuMs: [2], gpuMs: [1], warmMs: 6 }]);
const mdWarm = renderMarkdown(costRep({ low: base0, 'fx:direct': wOnly }));
const hdr = mdWarm.split('\n').find((l) => l.startsWith('| scene | preset')) ?? '';
eq('markdown: warm column appears with warmMs; a capture without one shows -; no shadow column without shadowInfo', [/warm render CPU \| warm cold \(round 1\) \|$/.test(hdr) && !/shadow info/.test(hdr), /\| s \| low \|.* \| - \|$/.test(mdWarm.split('\n').find((l) => l.startsWith('| s | low')) ?? ''), /\| s \| fx:direct \|.*\| 6\.00 \/ 40\.00 \| 40\.00 \|$/.test(mdWarm.split('\n').find((l) => l.startsWith('| s | fx:direct')) ?? '')], [true, true, true]);
const w2 = costSummary([{ frameMs: [16], renderCpuMs: [2], gpuMs: [1], warmMs: 3, shadowInfo: { a: 'x|y' } }]);
const mdBoth = renderMarkdown(costRep({ 'fx:shadows': w2 }));
const hdr2 = mdBoth.split('\n').find((l) => l.startsWith('| scene | preset')) ?? '';
eq('markdown: shadow info column appears with shadowInfo, its pipe escaped so the row keeps its cells', [/warm render CPU \| warm cold \(round 1\) \| shadow info \|$/.test(hdr2), mdBoth.includes('`{"a":"x/y"}`'), (mdBoth.split('\n').find((l) => l.startsWith('| s | fx:shadows')) ?? '').split('|').length === (hdr2.split('|').length)], [true, true, true]);
eq('the JSON report carries warmMs and shadowInfo', ((j) => [j.scenes[0].cost['fx:shadows'].warmMs?.median, j.scenes[0].cost['fx:shadows'].shadowInfo])(JSON.parse(JSON.stringify(costRep({ 'fx:shadows': w2 })))), [3, { a: 'x|y' }]);

// --- browser paths: what an ATTACHED browser (not co-located) is handed ---
eq('isWindowsPath', ['C:\\x', 'c:/x', '\\\\wsl.localhost\\Ubuntu\\x', '/mnt/c/x', 'x'].map(isWindowsPath), [true, true, true, false, false]);
eq('joinBrowserPath: Windows keeps backslashes and trims a trailing one', [joinBrowserPath('C:\\dw', 'a.dat'), joinBrowserPath('C:\\dw\\', 'a.dat'), joinBrowserPath('\\\\wsl.localhost\\Ubuntu\\home\\d', 'a.dat')], ['C:\\dw\\a.dat', 'C:\\dw\\a.dat', '\\\\wsl.localhost\\Ubuntu\\home\\d\\a.dat']);
eq('joinBrowserPath: POSIX uses slashes', [joinBrowserPath('/data/dw', 'a.dat'), joinBrowserPath('/data/dw/', 'a.dat')], ['/data/dw/a.dat', '/data/dw/a.dat']);
const plan = planGameFileImport(['client_portal.dat', 'CLIENT_CELL_1.DAT', 'client_local_English.dat', 'README.txt']);
eq('browserFilePaths keeps the on-disk file name spelling, one per chosen file', browserFilePaths(plan.chosen, 'C:\\dw'), plan.chosen.map((c) => `C:\\dw\\${c.fileName}`));
eq('browserDirFor: the explicit override wins', browserDirFor('/home/d/dats', { AC_DW_FILES_DIR_BROWSER: 'D:\\x', WSL_DISTRO_NAME: 'Ubuntu' }, 'linux', () => 'IGNORED'), 'D:\\x');
eq('browserDirFor: Linux maps through wslpath', browserDirFor('/home/d/dats', { WSL_DISTRO_NAME: 'Ubuntu' }, 'linux', (p) => `\\\\wsl.localhost\\Ubuntu${p.replace(/\//g, '\\')}`), '\\\\wsl.localhost\\Ubuntu\\home\\d\\dats');
eq('browserDirFor: off Linux the host path already is the browser path', browserDirFor('C:\\dats', {}, 'win32', () => { throw new Error('must not be called'); }), 'C:\\dats');
throws('browserDirFor: an unmappable path names the override', () => browserDirFor('/home/d/dats', { WSL_DISTRO_NAME: 'Ubuntu' }, 'linux', () => null))
eq('browserDirFor: native Linux (no WSL_DISTRO_NAME) keeps the host path and never calls wslpath', browserDirFor('/home/d/dats', {}, 'linux', () => { throw new Error('must not be called'); }), '/home/d/dats');;

// --- parseArgs ---
const d = parseArgs([], '2026-12-01T10:20:30.456Z');
eq('defaults', [d.frames, d.rounds, d.presets, d.scenes.length, d.expect, d.png, d.identicalMaxDiff, d.identicalPct, d.gpu], [300, 3, ['classic', 'low', 'medium', 'high'], 3, null, false, 2, 99.9, true]);
eq('label default has no colon or dot', /^gfx-ab-[0-9TZ-]+$/.test(d.label), true);
const o = parseArgs(['--presets', 'high,low', '--frames', '90', '--throttle', '4', '--scale', '0.5', '--expect-identical', '--viewport', '800x600', '--scenes', 'dungeon', '--attach', '--no-gpu']);
eq('parsed flags', [o.presets, o.frames, o.throttle, o.scale, o.expect, o.viewport, o.scenes, o.gpu], [['classic', 'low', 'high'], 90, 4, 0.5, 'identical', { width: 800, height: 600 }, ['dungeon'], false]);
throws('unknown flag', () => parseArgs(['--bogus']), UsageError);
throws('unknown preset', () => parseArgs(['--presets', 'ultra']), UsageError);
throws('flag without value', () => parseArgs(['--frames']), UsageError);
throws('non-integer frames', () => parseArgs(['--frames', '12.5']), UsageError);
throws('scale out of range', () => parseArgs(['--scale', '2']), UsageError);
throws('bad label', () => parseArgs(['--label', '../x']), UsageError);
throws('expect-identical with skip-ab', () => parseArgs(['--expect-identical', '--skip-ab']), UsageError);
eq('--expect base --png', ((x) => [x.expect, x.png])(parseArgs(['--expect', 'base', '--png'])), ['base', true]);
eq('--expect waveb: scenes include the stock three', parseArgs(['--expect', 'waveb']).scenes.slice(0, 3), ['holtburg-noon', 'holtburg-midnight', 'dungeon']);
throws('unknown --expect table', () => parseArgs(['--expect', 'nope']), UsageError);
throws('--expect and --expect-identical disagree', () => parseArgs(['--expect', 'base', '--expect-identical']), UsageError);
throws('--png with --skip-ab', () => parseArgs(['--png', '--skip-ab']), UsageError);
eq('--help', parseArgs(['--help']).help, true);

// --- redactSecrets: the game URL carries the account password ---
const red = redactSecrets('never entered world (http://h/?ace&account=a&password=SECRET&cb=1) at http://h/?password=S2');
eq('password masked in a URL and an error text', [red.includes('SECRET'), red.includes('S2'), red.includes('account=a'), red.includes('cb=1')], [false, false, true, true]);
eq('no password: unchanged', redactSecrets('plain text'), 'plain text');

// --- attached browser: the page the tool opened is closed with the browser (and on a signal), once ---
{
  const calls: string[] = [];
  const mk = () => {
    let closed = false;
    const page = { async close() { calls.push('page'); closed = true; }, isClosed: () => closed };
    const browser = { async close() { calls.push('browser'); } };
    const handlers: Record<string, Array<() => void>> = { SIGINT: [], SIGTERM: [] };
    const exits: number[] = [];
    const host: SignalHost = {
      prependOnceListener: (sig, fn) => { const w = () => { handlers[sig] = handlers[sig].filter((x) => x !== w); fn(); }; (w as { orig?: () => void }).orig = fn; handlers[sig].unshift(w); },
      once: (sig, fn) => { const w = () => { handlers[sig] = handlers[sig].filter((x) => x !== w); fn(); }; (w as { orig?: () => void }).orig = fn; handlers[sig].push(w); }, removeListener: (sig, fn) => { handlers[sig] = handlers[sig].filter((x) => (x as { orig?: () => void }).orig !== fn); },
      listenerCount: (sig) => handlers[sig].length, exit: (c) => { exits.push(c); },
    };
    return { page, browser, handlers, exits, host };
  };
  const a = mk(); closeOwnPageWithBrowser(a.browser, a.page, a.host);
  void a.browser.close();
  await new Promise((r) => setTimeout(r, 5));
  eq('browser.close closes the opened page first, then the browser', calls.splice(0), ['page', 'browser']);
  eq('close removes the signal handlers', [a.handlers.SIGINT.length, a.handlers.SIGTERM.length], [0, 0]);
  const b = mk(); closeOwnPageWithBrowser(b.browser, b.page, b.host);
  b.handlers.SIGINT.forEach((fn) => fn());
  await new Promise((r) => setTimeout(r, 5));
  eq('SIGINT closes the page and exits 130 when nothing else owns the exit', [calls.splice(0), b.exits], [['page'], [130]]);
  const c = mk(); closeOwnPageWithBrowser(c.browser, c.page, c.host);
  c.handlers.SIGTERM.push(() => {}); // the tool's own handler stays registered: it owns the exit
  c.handlers.SIGTERM[0]();
  await new Promise((r) => setTimeout(r, 5));
  eq('with another handler present the page is closed but the exit is left to it', [calls.splice(0), c.exits], [['page'], []]);
  const d = mk(); closeOwnPageWithBrowser(d.browser, d.page, d.host);
  await d.page.close(); calls.splice(0);
  await d.browser.close();
  eq('an already-closed page is not closed again', calls.splice(0), ['browser']);
}

// --- a dead CDP link: page.close never settles, yet the first signal must still end the process; and a tool's own handler keeps the exit ---
{
  const mk = (closeNeverSettles: boolean) => {
    const handlers: Record<string, Array<() => void>> = { SIGINT: [], SIGTERM: [] };
    const exits: number[] = [];
    const mkW = (sig: string, fn: () => void) => { const w = () => { handlers[sig] = handlers[sig].filter((x) => x !== w); fn(); }; (w as { orig?: () => void }).orig = fn; return w; };
    const host: SignalHost = {
      once: (sig, fn) => { handlers[sig].push(mkW(sig, fn)); }, prependOnceListener: (sig, fn) => { handlers[sig].unshift(mkW(sig, fn)); },
      removeListener: (sig, fn) => { handlers[sig] = handlers[sig].filter((x) => (x as { orig?: () => void }).orig !== fn); },
      listenerCount: (sig) => handlers[sig].length, exit: (c) => { exits.push(c); },
    };
    const emit = (sig: string) => [...handlers[sig]].forEach((w) => w()); // Node copies the listener list, then calls each
    const page = { close: () => (closeNeverSettles ? new Promise<void>(() => {}) : Promise.resolve()), isClosed: () => false };
    return { host, exits, emit, page, browser: { async close() {} } };
  };
  const h = mk(true); closeOwnPageWithBrowser(h.browser, h.page, h.host, 40);
  h.emit('SIGINT');
  await new Promise((r) => setTimeout(r, 20));
  eq('dead CDP link: not exited before the timeout', h.exits, []);
  await new Promise((r) => setTimeout(r, 80));
  eq('dead CDP link: page.close never settles, exit 130 once the timeout passed', h.exits, [130]);
  const t = mk(false); const toolRan: string[] = [];
  t.host.once('SIGINT', () => { toolRan.push('tool-cleanup'); }); // the tool registers first, as gfx-ab does
  closeOwnPageWithBrowser(t.browser, t.page, t.host, 40);
  t.emit('SIGINT');
  await new Promise((r) => setTimeout(r, 60));
  eq('a tool handler registered BEFORE the helper still owns the exit: the helper does not exit', [toolRan, t.exits], [['tool-cleanup'], []]);
}

// --- failure branches that end the process: the page must be closed (awaited) BEFORE process.exit ---
{
  const order: string[] = [];
  const page = { async close() { await new Promise((r) => setTimeout(r, 10)); order.push('page-closed'); }, isClosed: () => false, evaluate: async () => false };
  const browser = { async close() { order.push('browser-closed'); }, once() {} };
  const noSig: SignalHost = { once() {}, removeListener() {}, listenerCount: () => 0, exit() {} };
  const wire = () => closeOwnPageWithBrowser(browser, page, noSig);
  const realExit = process.exit; const realErr = console.error;
  const trapExit = async (fn: () => Promise<unknown>): Promise<number | null> => {
    let code: number | null = null;
    (process as { exit: unknown }).exit = (c: number) => { order.push('exit'); code = c; throw new Error('exit-trapped'); };
    console.error = () => {};
    try { await fn(); } catch (e) { if ((e as Error).message !== 'exit-trapped') throw e; } finally { process.exit = realExit; console.error = realErr; }
    return code;
  };
  const undo = wire();
  const code78 = await trapExit(() => assertStaffAccount(page as never, 'someacct', browser as never));
  eq('assertStaffAccount (not staff): page closed, then browser, THEN exit 78', [code78, order.splice(0)], [78, ['page-closed', 'browser-closed', 'exit']]);
  undo();
  const undo2 = wire();
  const saved = process.env.AC_ACCOUNT_WAIT; process.env.AC_ACCOUNT_WAIT = 'not-a-number';
  const code64 = await trapExit(() => claimAccountOrExit({ url: 'http://h/?account=a' }, browser as never, true));
  if (saved === undefined) delete process.env.AC_ACCOUNT_WAIT; else process.env.AC_ACCOUNT_WAIT = saved;
  eq('claimAccountOrExit refusing for an ATTACHED browser also closes the page before exit', [code64, order.splice(0)], [64, ['page-closed', 'browser-closed', 'exit']]);
  undo2();
}

// --- the page-side shed variant (fx:high-shed): chosen High with the overrides cleared, shed to Medium, no effect vector applied ---
{
  const mk = (shedWorks = true) => {
    const calls: string[] = [];
    const order = ['classic', 'low', 'medium', 'high'];
    const presets: Record<string, Record<string, boolean>> = { classic: { ...NO_EFFECTS }, low: { ...variantSpec('low').effects }, medium: { ...variantSpec('medium').effects }, high: { ...variantSpec('high').effects } };
    const st = { chosen: 'classic', active: 'classic' };
    const gfx = {
      setPreset: (p: string, o?: { persist?: boolean; clearOverrides?: boolean }) => { calls.push(`preset:${p}:${o?.persist === false ? 'nopersist' : 'persist'}:${o?.clearOverrides ? 'clear' : 'keep'}`); st.chosen = p; st.active = p; },
      setEffects: () => { calls.push('effects'); },
      shed: () => { calls.push('shed'); if (!shedWorks) return false; const i = order.indexOf(st.active); if (i <= 1) return false; st.active = order[i - 1]; return true; },
      get: () => ({ chosen: st.chosen, active: st.active, effects: presets[st.active], chosenEffects: presets[st.chosen] }),
    };
    const win = { __ac: { gfx, gfxDebug: undefined, sceneManager: { render: () => {} } }, __gfxabDebug: undefined };
    return { calls, run: (js: string) => runInNewContext(js, { window: win, performance: { now: () => 1 } }) };
  };
  const p = mk();
  const active = p.run(variantJs(variantSpec('fx:high-shed')));
  eq('fx:high-shed on the page: High chosen with overrides cleared (not persisted), ONE shed, no setEffects, active Medium', [active, p.calls], ['medium', ['preset:high:nopersist:clear', 'shed']]);
  const q = mk();
  q.run(variantJs(variantSpec('medium')));
  eq('a plain variant afterwards sets preset and effects as before', (q.run(variantJs(variantSpec('high'))), q.calls.slice(-2)), ['preset:high:nopersist:keep', 'effects']);
  throwsInPage('a shed that cannot step down (the floor or a pinned page) throws instead of capturing the wrong preset', () => mk(false).run(variantJs(variantSpec('fx:high-shed'))));
}
{
  // a chosenEffects mismatch (a leftover override) is loud, not a silent measurement of the wrong thing
  const spec = { ...variantSpec('fx:high-shed'), chosenEffects: { ...variantSpec('fx:high-shed').chosenEffects!, watermirror: false } };
  const win = { __ac: { gfx: { setPreset() {}, setEffects() {}, shed: () => true, get: () => ({ chosen: 'high', active: 'medium', effects: spec.effects, chosenEffects: variantSpec('high').effects }) }, gfxDebug: undefined }, __gfxabDebug: undefined };
  throwsInPage('a chosen preset whose effects are not the expected ones throws', () => runInNewContext(`${APPLY_VARIANT_JS_FOR_TEST} applyVariant(window.__ac.gfx, ${JSON.stringify(spec)}, ${JSON.stringify(DEBUG_DEFAULTS)});`, { window: win }));
}

// --- the water table: scenes, rows, and what each row needs ---
{
  const w = EXPECT_TABLES.water;
  const table = w[w.length - 1];
  eq('water: the table adds exactly the three scenes, by name', table.scenes?.map((s) => s.name), ['holtburg-river-noon', 'coast-noon', 'coast-dusk']);
  eq('water: every scene is a @teleloc with a full cell id, finite coordinates and a look', table.scenes?.every((s) => /^@teleloc 0x[0-9A-F]{8} \[-?[\d.]+ -?[\d.]+ -?[\d.]+\] -?[\d.]+ 0 0 -?[\d.]+$/.test(s.teleport) && !!s.look), true);
  eq('water: the outdoor cell index of each teleloc is cx * 8 + cy + 1 of its own x and y', table.scenes?.map((s) => {
    const m = /^@teleloc 0x[0-9A-F]{4}([0-9A-F]{4}) \[(-?[\d.]+) (-?[\d.]+) /.exec(s.teleport)!;
    return parseInt(m[1], 16) === Math.floor(+m[2] / 24) * 8 + Math.floor(+m[3] / 24) + 1;
  }), [true, true, true]);
  eq('water: the two coast scenes share a place and differ only by the clock', [table.scenes![1].teleport === table.scenes![2].teleport, table.scenes![1].timeOfDay, table.scenes![2].timeOfDay], [true, 0.5, 0.72]);
  const known = [...runScenes('water').map((s) => s.name)];
  eq('water: runScenes carries the three stock scenes and the three water ones', known, ['holtburg-noon', 'holtburg-midnight', 'dungeon', 'holtburg-river-noon', 'coast-noon', 'coast-dusk']);
  eq('water: every row names a known scene', WATER_ROWS.every((r) => known.includes(r.scene)), true);
  const sceneNames = ['holtburg-river-noon', 'coast-noon', 'coast-dusk', 'holtburg-noon', 'dungeon'];
  const pair = (a: string, b: string) => sceneNames.map((n) => { const r = WATER_ROWS.find((x) => x.scene === n && (x.a ?? 'classic') === a && x.b === b); return r ? [r.expect, r.minPctOver ?? null] : null; });
  eq('water rows: classic vs fx:water (differs 1%, differs 1%, any, any, identical)', pair('classic', 'fx:water'), [['differs', 1], ['differs', 1], ['any', null], ['any', null], ['identical', null]]);
  eq('water rows: fx:water vs fx:water-probe (differs 3%, differs 10%, any, any, identical)', pair('fx:water', 'fx:water-probe'), [['differs', 3], ['differs', 10], ['any', null], ['any', null], ['identical', null]]);
  eq('water rows: fx:water vs fx:waterdetail (differs, differs, any, any, identical)', pair('fx:water', 'fx:waterdetail'), [['differs', null], ['differs', null], ['any', null], ['any', null], ['identical', null]]);
  eq('water rows: fx:waterdetail vs fx:watermirror (differs, differs, any, identical, identical)', pair('fx:waterdetail', 'fx:watermirror'), [['differs', null], ['differs', null], ['any', null], ['identical', null], ['identical', null]]);
  eq('water rows: medium vs fx:high-shed (identical, identical, any, any, identical)', pair('medium', 'fx:high-shed'), [['identical', null], ['identical', null], ['any', null], ['any', null], ['identical', null]]);
  eq('water: 25 table rows, and every capture they name resolves', [WATER_ROWS.length, WATER_ROWS.every((r) => { variantSpec(r.a ?? 'classic'); variantSpec(r.b); return true; })], [25, true]);
  const plan = planFor('water', ['classic', 'low', 'medium', 'high']);
  eq('water: the plan keeps classic@end identical on every scene (base row)', plan.rows.filter((r) => r.b === 'classic@end').map((r) => [r.scene, r.expect]), [['*', 'identical']]);
  eq('water: captureOrder over the river scene lists the probe and the shed variant between classic and classic@end', (() => { const o = captureOrder(rowsForScene(plan.rows, 'holtburg-river-noon')); return [o[0], o[o.length - 1], o.includes('fx:water-probe'), o.includes('fx:high-shed')]; })(), ['classic', 'classic@end', true, true]);
}

if (fail) { console.error(`${fail} check(s) failed`); process.exit(1); }
console.log('all checks passed');
