/**
 * perf-toggle-ab — is a perf change real or noise? An interleaved same-session
 * A/B with a measured noise floor. A is the change off, B is the change on,
 * and A' is a second "off" slice: A' − A is what two identical slices differ
 * by, the noise floor the B − A effect has to beat.
 *
 * Per place, ROUNDS rounds of three slices (A, A', B) in a seeded random
 * order. Each slice: apply the side, settle 1 s, then 4 s of samples per
 * frame: time inside renderer.render, frames per second from rAF, and
 * renderer.info.render.calls. Per round each slice gives a median and a p95;
 * the B − A and A' − A differences get a bootstrap 95% CI over rounds
 * (tools/lib/perf-stats.ts). Verdict: `faster` / `slower` only when the CI
 * excludes 0 AND the effect is larger than the noise CI's half-width, else
 * `noise`. The place's verdict is the median render time's.
 *
 * Usage (env; AC_URL / AC_BASE / AC_ACCOUNT … as tools/lib/game-session.ts):
 *   TOGGLE=terrain-cull | particle-cull | fog-off-null   a built-in (tools/lib/perf-toggles.ts)
 *   AB_ON='<js>' AB_OFF='<js>'               or a snippet pair evaluated in the page
 *   TELES='@telepoi Holtburg|@telepoi Arwic' places (admin accounts); none = where the character stands
 *   THROTTLE=4                               CDP CPU throttle (Emulation.setCPUThrottlingRate)
 *   ROUNDS=6  SLICE_MS=4000  SETTLE_MS=1000  YAW=0 (degrees)  SEED=<n>  CHAR=<name>
 *   TOGGLE=terrain-cull TELES='@telepoi Holtburg' THROTTLE=4 npx tsx tools/perf-toggle-ab.ts
 */
import { adminCommand, enterWorld } from './lib/game-session.ts';
import { bootstrapCI, median, pairedDiffs, percentile, seededRandom, shuffled, verdict, type Interval } from './lib/perf-stats.ts';
import { FRAME_SAMPLER_SRC, resolveToggle, type SampledSlice } from './lib/perf-toggles.ts';

const TAG = '[perf-toggle-ab]';
const toggle = resolveToggle(process.env);
const teles = (process.env.TELES ?? process.env.TELE ?? '').split('|').map((s) => s.trim()).filter(Boolean);
const num = (name: string, dflt: number): number => {
  const v = Number(process.env[name] ?? dflt);
  if (!Number.isFinite(v)) throw new Error(`${name} is not a number: ${process.env[name]}`);
  return v;
};
const rounds = Math.max(2, num('ROUNDS', 6));
const sliceMs = num('SLICE_MS', 4000);
const settleMs = num('SETTLE_MS', 1000);
const throttle = num('THROTTLE', 1);
const yawDeg = num('YAW', 0);
const seed = num('SEED', Date.now() % 1_000_000) >>> 0;
const rand = seededRandom(seed);

const { browser, page } = await enterWorld({ gpu: true, createCharacter: process.env.CHAR, timeoutMs: 420000 });
console.log('CONFIG', JSON.stringify({ query: await page.evaluate('location.search'), toggle: toggle.name, on: toggle.on, off: toggle.off, teles, rounds, sliceMs, settleMs, throttle, yawDeg, seed }));

type Slice = SampledSlice;
type Side = 'A' | "A'" | 'B';
const METRICS = [
  { key: 'render median ms', lowerIsBetter: true, judged: true, of: (s: Slice) => median(s.renderMs) },
  { key: 'render p95 ms', lowerIsBetter: true, judged: true, of: (s: Slice) => percentile(s.renderMs, 95) },
  { key: 'fps', lowerIsBetter: false, judged: true, of: (s: Slice) => (s.elapsedMs > 0 ? (s.frames * 1000) / s.elapsedMs : NaN) },
  { key: 'draw calls', lowerIsBetter: true, judged: false, of: (s: Slice) => median(s.calls) },
] as const;

const apply = async (side: Side): Promise<void> => {
  const js = side === 'B' ? toggle.on : toggle.off;
  try { await page.evaluate(js); } catch (e) { throw new Error(`the ${side === 'B' ? 'ON' : 'OFF'} snippet threw in the page: ${(e as Error).message}\n  snippet: ${js}`); }
};

const f = (v: number, d = 2): string => (Number.isFinite(v) ? v.toFixed(d) : 'n/a');
const ci = (c: Interval): string => `${c.estimate >= 0 ? '+' : ''}${f(c.estimate)} [${f(c.lo)}, ${f(c.hi)}]`;

const runPlace = async (label: string): Promise<void> => {
  await page.evaluate(`window.acDebug.setPlayerYaw(${(yawDeg * Math.PI) / 180})`);
  await page.waitForTimeout(3000);
  const perRound: Record<Side, number[][]> = { A: [], "A'": [], B: [] }; // side → round → metric values
  for (let round = 0; round < rounds; round++) {
    const order = shuffled<Side>(['A', "A'", 'B'], rand);
    for (const side of order) {
      await apply(side);
      await page.waitForTimeout(settleMs);
      await apply(side); // again: meshes made during the settle (new particle draws) get the side too
      await page.evaluate('window.__ptab.start()');
      await page.waitForTimeout(sliceMs);
      const s = await page.evaluate('window.__ptab.stop()') as Slice;
      if (s.renderMs.length < 5) console.log(`${TAG} WARN ${label} round ${round + 1} ${side}: only ${s.renderMs.length} rendered frames in ${f(s.elapsedMs, 0)} ms (canvas hidden, or the tab is not drawing?)`);
      perRound[side][round] = METRICS.map((m) => m.of(s));
    }
    console.log(`${TAG} ${label} round ${round + 1}/${rounds} order ${order.join(' ')}  render median ms: ${(['A', "A'", 'B'] as Side[]).map((sd) => `${sd}=${f(perRound[sd][round][0])}`).join(' ')}`);
  }
  await apply('B'); // leave the change on, as the page had it
  console.log(`\nPLACE ${label}`);
  console.log(`  ${'metric'.padEnd(18)} ${'A (off)'.padStart(9)} ${'B (on)'.padStart(9)}   ${'B-A [95% CI]'.padEnd(28)} ${"noise A'-A [95% CI]".padEnd(28)} verdict`);
  const out: Record<string, unknown> = {};
  let placeVerdict = 'noise';
  METRICS.forEach((m, i) => {
    const col = (sd: Side): number[] => perRound[sd].map((r) => r[i]);
    const a = col('A'), a2 = col("A'"), b = col('B');
    const effect = bootstrapCI(pairedDiffs(a, b), rand);
    const noise = bootstrapCI(pairedDiffs(a, a2), rand);
    const v = m.judged ? verdict(effect, noise, m.lowerIsBetter) : '-';
    if (i === 0) placeVerdict = v;
    console.log(`  ${m.key.padEnd(18)} ${f(median(a)).padStart(9)} ${f(median(b)).padStart(9)}   ${ci(effect).padEnd(28)} ${ci(noise).padEnd(28)} ${v}`);
    out[m.key] = { A: median(a), B: median(b), effect, noise, verdict: v };
  });
  console.log(`VERDICT ${label}: ${placeVerdict}`);
  console.log('RESULT', JSON.stringify({ place: label, rounds, verdict: placeVerdict, metrics: out }));
};

let failed: unknown = null;
try {
  await page.waitForTimeout(20000);
  // Both snippets must run before anything is measured.
  await apply('A'); await apply('B');
  await page.evaluate(FRAME_SAMPLER_SRC);
  const cdp = await page.context().newCDPSession(page);
  if (throttle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  if (teles.length === 0) await runPlace('start');
  for (const t of teles) { await adminCommand(page, t); await page.waitForTimeout(25000); await runPlace(t); }
  if (throttle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.evaluate('window.__ptab && window.__ptab.uninstall()');
} catch (e) { failed = e; console.error(`${TAG} ERROR`, (e as Error).message); }
await browser.close();
console.log(`${TAG} DONE${failed ? ' (with an error, see above)' : ''}`);
process.exit(failed ? 1 : 0);
