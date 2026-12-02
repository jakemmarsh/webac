/**
 * perf-compare - two builds side by side, content size FIRST (PERF.p1-warm-timeline).
 *
 *   npx tsx tools/perf-compare.ts cost=verification/perf/login-hitch-*-cost*.json base=verification/perf/login-hitch-*-base*.json
 *   npx tsx tools/perf-compare.ts cost=verification/perf/hitch-*-cost*.json base=verification/perf/hitch-*-base*.json
 *
 * Reads perf-login-hitch and hitch-probe result files (one kind per comparison). A side takes every file named after `NAME=` up to
 * the next `NAME=`; `*` and `?` in a file NAME are expanded by the tool itself (a shell does not expand a glob glued to `cost=`).
 * Rows: content (what was in the world: the comparability gate), outcome (textures / geometries / programs alive at state 0, which
 * the warm-up produced: shown, never gated), cost. For each it prints both sides' medians and every value.
 * The gate looks at every run. Only the warm-start scene rows (content.*warmStart.*, which a build without the warm-up timeline
 * cannot produce) may be absent from EVERY run of one side: they are then excluded and printed as `not measured by <side> (excluded
 * from the content gate)`. Otherwise "content differs, not comparable" is printed, and no cost difference below is real, when: any
 * other content row is missing from any run (a state-0 sample that never fired; a hitch stop whose end sample is `@state0` on one
 * side and `@after` on the other); a content row's largest and smallest value over ALL runs of both sides differ by more than 10%
 * of the largest and by 5 or more objects; the state-4 contentSize rows are not measured on both sides in every run; or a side has
 * no runs. Unequal run counts, and the same files on both sides, print a warning.
 *
 * Each content row also shows the matching state-4 duration (`state4Ms`, or `<stop>.state4Ms` for a hitch stop): content at state 0
 * grows with how long the tunnel ran. When the gate refuses on state-0 rows only, a note says so and lists those durations; the
 * gate itself is unchanged.
 *
 * --gate arrival (PERF.arrival-load): for a change that moves the world's load on purpose. Gates on the SHOWN rows at state 5's first
 * frame (shownBlocks, shownModels) and every row of the `settled` sample (taken SETTLED_OFFSET_MS after state 0 begins); the state-4,
 * state-0 and state-5 object rows and the warm-start scene rows are printed as outcomes, not gated. The default gate is unchanged.
 *
 * Exact rows (content.ringCollisionKeys@state5, content.terrainMeshes@state5; EXACT_ROW in the lib) are outcomes under EVERY gate and never decide
 * comparability. They are checked for exact equality over all runs of both sides: a HARD-FAIL block lists each row with more than one distinct value or
 * missing in some run; a row one whole side lacks (an older build, or a build with no active ring) is skipped. ringCollisionKeys counts the 3x3 arrival
 * ring's collision keys only; content.collisionKeys@state5 (all loaded blocks, prefetch order is timing-dependent) is a plain outcome row. Both are COUNTS, so equal counts do not
 * prove identical key sets: the P4 golden test is the real proof.
 * Exit codes: 0 comparable; 2 usage error, a pattern that matched no file, a side whose files carry different --tag values (a glob
 * that also caught `discard-` runs), a file that could not be read or parsed, or a file marked `invalid` by its tool (its session ended
 * under it, PERF.p1-tools-session-end) (one line on stderr naming the file); 3 not comparable (content differs); 4 comparable but an exact row
 * differs (HARD FAIL; when both apply, 3 wins and the exact block is still printed). --json prints the comparison as JSON (same exit codes,
 * `exactMismatch` included).
 */
import { readFileSync, readdirSync } from 'node:fs';
import { basename } from 'node:path';
import { compareRuns, EXACT_MISMATCH_EXIT, type CompareGate, expandGlob, invalidReasonOf, mixedTags, parseSides, resultMeasures, state0OnlyNote, state4RowFor, type RunMeasures } from './lib/perf-measure-lib.ts';

const die = (msg: string): never => { console.error(`[perf-compare] ${msg}`); process.exit(2); };
const JSON_OUT = process.argv.includes('--json');
const rawArgs = process.argv.slice(2);
const gateAt = rawArgs.indexOf('--gate');
const gateName = gateAt > -1 ? rawArgs[gateAt + 1] : 'default';
if (gateName !== 'default' && gateName !== 'arrival') die(`--gate must be 'default' or 'arrival' (got ${gateAt > -1 && rawArgs[gateAt + 1] === undefined ? 'nothing' : JSON.stringify(gateName)})`);
const GATE: CompareGate = gateName === 'arrival' ? 'arrival' : 'default';
const sides = parseSides(rawArgs.filter((a, i) => a !== '--json' && a !== '--gate' && !(gateAt > -1 && i === gateAt + 1)));
if (sides.length !== 2 || sides.some((s) => s.files.length === 0)) die('usage: npx tsx tools/perf-compare.ts A=<files...> B=<files...> [--json] [--gate default|arrival]  (two sides, at least one file each)');
for (const s of sides) {
  s.files = s.files.flatMap((p) => {
    let m: string[];
    try { m = expandGlob(p, (d) => readdirSync(d)); } catch (e) { return die(`${s.name}: ${p}: ${(e as Error).message}`); }
    if (m.length === 0) die(`${s.name}: ${p}: no file matches`);
    return m;
  });
}
for (const s of sides) {
  const mixed = mixedTags(s.files);
  if (mixed) die(`${s.name}: its files carry different tags (${mixed.map((m) => `'${m.tag || '(none)'}' e.g. ${basename(m.file)}`).join(', ')}): narrow the pattern`);
}
const kinds = new Set<string>();
const load = (files: string[]): RunMeasures[] => files.map((f) => {
  let j: Record<string, unknown>;
  try { j = JSON.parse(readFileSync(f, 'utf8')) as Record<string, unknown>; } catch (e) { return die(`${f}: cannot read or parse: ${(e as Error).message.split('\n')[0]}`); }
  const inv = invalidReasonOf(j);
  if (inv !== null) return die(`${f}: marked invalid by its tool (${inv}): not a measurement, leave it out or rerun it`);
  const r = resultMeasures(j);
  if (!r) return die(`${f}: not a perf-login-hitch or hitch-probe result file`);
  kinds.add(r.kind);
  return r.measures;
});
const [a, b] = sides;
const aRuns = load(a.files), bRuns = load(b.files);
if (kinds.size > 1) die(`mixed result kinds (${[...kinds].join(', ')}): compare like with like`);
const cmp = compareRuns(aRuns, bRuns, 0.10, [a.name, b.name], GATE);
if (JSON_OUT) {
  console.log(JSON.stringify({ gate: GATE, sides: sides.map((s) => ({ name: s.name, files: s.files })), ...cmp, note: state0OnlyNote(cmp, [a.name, b.name]) }, null, 1));
  process.exit(!cmp.comparable ? 3 : cmp.exactMismatch.length ? EXACT_MISMATCH_EXIT : 0);
}
const fmt = (v: number | null) => (v === null ? '-' : Number.isInteger(v) ? String(v) : v.toFixed(1));
console.log(`${a.name} (n=${a.files.length}): ${a.files.map((f) => basename(f)).join(', ')}`);
console.log(`${b.name} (n=${b.files.length}): ${b.files.map((f) => basename(f)).join(', ')}`);
if (a.files.length === b.files.length && [...a.files].sort().every((f, i) => f === [...b.files].sort()[i])) cmp.warnings.push(`${a.name} and ${b.name} name the same files: this compares a build with itself`);
for (const w of cmp.warnings) console.log(`WARNING: ${w}`);
for (const x of cmp.excluded) console.log(x);
const w = Math.max(28, ...cmp.rows.map((r) => r.measure.length));
const titles: Record<string, string> = {
  content: GATE === 'arrival' ? '-- content (the arrival gate: shown rows at state 5 and the settled rows, every run within 10%) --' : '-- content (the gate: every run within 10%) --',
  outcome: GATE === 'arrival' ? '-- outcomes (not gated: the state-4 / state-0 content rows are reported here under the arrival gate; exact rows are checked below) --' : '-- outcomes of the warm (not gated; exact rows are checked below) --',
  cost: cmp.comparable ? '-- cost measures --' : '-- cost measures (NOT comparable: no difference below is real) --',
};
let last = '';
for (const r of cmp.rows) {
  if (r.kind !== last) { last = r.kind; if (r.kind === 'cost' && !cmp.comparable) console.log(`\n!!!! ${cmp.reason}`); console.log(`\n${titles[r.kind]}`); }
  const rel = r.relDelta === null ? '' : ` (${(r.relDelta * 100).toFixed(0)}%)`;
  const s4 = r.kind === 'content' && !r.excludedBy ? cmp.rows.find((x) => x.measure === state4RowFor(r.measure)) : undefined;
  const s4txt = s4 ? `  [${s4.measure} ${a.name} ${s4.aValues.map(fmt).join(' ')} | ${b.name} ${s4.bValues.map(fmt).join(' ')}]` : '';
  const spread = r.excludedBy ? `  not measured by ${r.excludedBy} (excluded from the content gate)`
    : r.kind === 'content' && r.spread !== null && r.spread !== undefined ? `  spread ${(r.spread * 100).toFixed(0)}%${r.missing ? ' MISSING in some runs' : ''}` : '';
  console.log(`${r.measure.padEnd(w)}  ${a.name} ${fmt(r.a).padStart(9)} [${r.aValues.map(fmt).join(' ')}]  ${b.name} ${fmt(r.b).padStart(9)} [${r.bValues.map(fmt).join(' ')}]  diff ${fmt(r.delta)}${rel}${spread}${s4txt}`);
}
if (cmp.exactMismatch.length) {
  console.log(`\nHARD FAIL: exact rows differ (exit ${EXACT_MISMATCH_EXIT}; equal COUNTS do not prove identical key sets, the P4 golden test does):`);
  for (const m of cmp.exactMismatch) console.log(`  ${m}`);
}
if (!cmp.comparable) {
  console.log(`\n${cmp.reason}`);
  const note = state0OnlyNote(cmp, [a.name, b.name]);
  if (note) console.log(note);
  process.exit(3);
}
if (cmp.exactMismatch.length) process.exit(EXACT_MISMATCH_EXIT);
