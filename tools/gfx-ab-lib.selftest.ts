/**
 * Self-test for tools/lib/gfx-ab-lib.ts (pure functions only, no browser).
 * Usage: npx tsx tools/gfx-ab-lib.selftest.ts   (exit 1 on a failed check)
 */
import { runInNewContext } from 'node:vm';
import { assertStaffAccount, claimAccountOrExit, closeOwnPageWithBrowser, redactSecrets, type SignalHost } from './lib/game-session.ts';
import { EXPECT_TABLES } from './lib/gfx-ab-expect/index.ts';
import { browserDirFor, browserFilePaths, isWindowsPath, joinBrowserPath, planGameFileImport } from './lib/dw-game-files.ts';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import {
  UsageError, captureFileStem, captureOrder, costSummary, identicalVerdict, median, overallVerdict, parseArgs, pctOver, percentile, pixelDiffStats, planFor,
  renderMarkdown, rowVerdict, rowsForScene, runScenes, summarize, variantSpec,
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

// --- variantSpec: the preset and the FULL 8-flag vector ---
const on = (e: object): string[] => Object.entries(e).filter(([, v]) => v === true).map(([k]) => k);
eq('classic: preset classic, every effect off', [variantSpec('classic').preset, on(variantSpec('classic').effects)], ['classic', []]);
eq('classic@end is classic', variantSpec('classic@end'), variantSpec('classic'));
eq('low: its three effects', [variantSpec('low').preset, on(variantSpec('low').effects)], ['low', ['hemi', 'grade', 'aniso']]);
eq('medium: low plus ao, bloom, lights', on(variantSpec('medium').effects), ['hemi', 'grade', 'aniso', 'ao', 'bloom', 'lights']);
eq('high: all eight', on(variantSpec('high').effects).length, 8);
eq('fx:ao: preset high, ONLY ao on', [variantSpec('fx:ao').preset, on(variantSpec('fx:ao').effects)], ['high', ['ao']]);
eq('fx:none: preset high, nothing on', [variantSpec('fx:none').preset, on(variantSpec('fx:none').effects)], ['high', []]);
eq('fx:raw: fx:none plus the forced raw-light branch; no other variant forces it', [variantSpec('fx:raw').preset, on(variantSpec('fx:raw').effects), variantSpec('fx:raw').forceRawLight, ['classic', 'low', 'fx:none', 'fx:lights'].map((c) => variantSpec(c).forceRawLight)], ['high', [], true, [undefined, undefined, undefined, undefined]]);
eq('fx:lights-static: fx:lights with weapon lights off; no other variant turns them off', [variantSpec('fx:lights-static').preset, on(variantSpec('fx:lights-static').effects), variantSpec('fx:lights-static').weaponLightsOff, variantSpec('fx:lights-static').forceRawLight, ['classic', 'medium', 'fx:lights', 'fx:raw'].map((c) => variantSpec(c).weaponLightsOff)], ['high', ['lights'], true, undefined, [undefined, undefined, undefined, undefined]]);
eq('every variant carries all 8 flags', ['classic', 'low', 'high', 'fx:none', 'fx:smoothing', 'fx:lights-static'].map((c) => Object.keys(variantSpec(c).effects).length), [8, 8, 8, 8, 8, 8]);
eq('a variant never aliases NO_EFFECTS', (() => { variantSpec('fx:none').effects.ao = true; return NO_EFFECTS.ao; })(), false);
throws('fx: with an unknown effect', () => variantSpec('fx:sparkle'));
throws('an unknown capture', () => variantSpec('ultra'));
eq('every row of every committed table names valid captures', Object.keys(EXPECT_TABLES).map((n) => planFor(n, ['classic', 'low', 'medium', 'high']).rows.every((r) => { variantSpec(r.a); variantSpec(r.b); return true; })), Object.keys(EXPECT_TABLES).map(() => true));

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
eq('base: the four base rows, classic as A', planFor('base', []).rows.map((r) => [r.a, r.b, r.expect]), [['classic', 'classic', 'identical'], ['classic', 'fx:none', 'identical'], ['classic', 'fx:raw', 'identical'], ['classic', 'classic@end', 'identical']]);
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

if (fail) { console.error(`${fail} check(s) failed`); process.exit(1); }
console.log('all checks passed');
