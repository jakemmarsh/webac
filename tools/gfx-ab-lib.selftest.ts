/**
 * Self-test for tools/lib/gfx-ab-lib.ts (pure functions only, no browser).
 * Usage: npx tsx tools/gfx-ab-lib.selftest.ts   (exit 1 on a failed check)
 */
import { runInNewContext } from 'node:vm';
import { redactSecrets } from './lib/game-session.ts';
import {
  UsageError, abRow, costSummary, identicalVerdict, median, overallVerdict, parseArgs, pctOver, percentile, pixelDiffStats, renderMarkdown, summarize,
  type Report, type SceneReport,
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
eq('no GPU samples -> gpuTimer false, gpuMs null', (({ gpuTimer, gpuMs }) => [gpuTimer, gpuMs])(costSummary([{ frameMs: [16], renderCpuMs: [2], gpuMs: [] }])), [false, null]);

// --- overallVerdict / report ---
const crit2 = { maxDiff: 2, pctWithin: 99.9 };
const good = abRow(big(0, 100), crit2); const bad = abRow(big(50, 100), crit2);
const sc = (control: typeof good, ab: Record<string, typeof good>): SceneReport => ({ name: 's', teleport: 't', timeOfDay: 0.5, control, ab, cost: {} });
eq('all presets match: pass', overallVerdict([sc(good, { low: good, high: good })], true).pass, true);
const v = overallVerdict([sc(good, { low: good, high: bad })], true);
eq('one preset differs: fail, names it', [v.pass, v.failures.length, /s: high differs/.test(v.failures[0])], [false, 1, true]);
const vc = overallVerdict([sc(bad, { low: good })], true);
eq('a failing control fails the run even when every preset passes', [vc.pass, /control/.test(vc.failures[0])], [false, true]);
const report: Report = {
  tool: 'gfx-ab', schema: 1, label: 'x', utc: 'u', origin: 'http://h', renderer: 'GPU', viewport: { width: 1, height: 1 }, devicePixelRatio: 1,
  options: { frames: 300, rounds: 3, presets: ['classic', 'low'], throttle: null, scale: null, expectIdentical: true, identicalMaxDiff: 2, identicalPct: 99.9, hudHidden: true },
  pinnedPixelRatio: null,
  scenes: [{ ...sc(good, { low: bad }), cost: { low: costSummary([{ frameMs: [16], renderCpuMs: [2], gpuMs: [1.5] }]) } }],
  verdict: vc,
};
const md = renderMarkdown(report);
eq('markdown carries the DIFFERS row and the cost row', [/\| s \| low \| 9 .*DIFFERS/.test(md), /\| s \| low \| 1 \| 1\.50 \/ 1\.50 \|/.test(md), /Verdict: FAIL/.test(md)], [true, true, true]);

// --- parseArgs ---
const d = parseArgs([], '2026-12-01T10:20:30.456Z');
eq('defaults', [d.frames, d.rounds, d.presets, d.scenes.length, d.expectIdentical, d.identicalMaxDiff, d.identicalPct, d.gpu], [300, 3, ['classic', 'low', 'medium', 'high'], 3, false, 2, 99.9, true]);
eq('label default has no colon or dot', /^gfx-ab-[0-9TZ-]+$/.test(d.label), true);
const o = parseArgs(['--presets', 'high,low', '--frames', '90', '--throttle', '4', '--scale', '0.5', '--expect-identical', '--viewport', '800x600', '--scenes', 'dungeon', '--attach', '--no-gpu']);
eq('parsed flags', [o.presets, o.frames, o.throttle, o.scale, o.expectIdentical, o.viewport, o.scenes, o.gpu], [['classic', 'low', 'high'], 90, 4, 0.5, true, { width: 800, height: 600 }, ['dungeon'], false]);
throws('unknown flag', () => parseArgs(['--bogus']), UsageError);
throws('unknown preset', () => parseArgs(['--presets', 'ultra']), UsageError);
throws('flag without value', () => parseArgs(['--frames']), UsageError);
throws('non-integer frames', () => parseArgs(['--frames', '12.5']), UsageError);
throws('scale out of range', () => parseArgs(['--scale', '2']), UsageError);
throws('bad label', () => parseArgs(['--label', '../x']), UsageError);
throws('expect-identical with skip-ab', () => parseArgs(['--expect-identical', '--skip-ab']), UsageError);
eq('--help', parseArgs(['--help']).help, true);

// --- redactSecrets: the game URL carries the account password ---
const red = redactSecrets('never entered world (http://h/?ace&account=a&password=SECRET&cb=1) at http://h/?password=S2');
eq('password masked in a URL and an error text', [red.includes('SECRET'), red.includes('S2'), red.includes('account=a'), red.includes('cb=1')], [false, false, true, true]);
eq('no password: unchanged', redactSecrets('plain text'), 'plain text');

if (fail) { console.error(`${fail} check(s) failed`); process.exit(1); }
console.log('all checks passed');
