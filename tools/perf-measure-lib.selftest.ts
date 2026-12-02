/**
 * Self-test for tools/lib/perf-measure-lib.ts (pure functions only, no browser).
 * Usage: npx tsx tools/perf-measure-lib.selftest.ts   (exit 1 on a failed check)
 */
import { RECORD_LAG_MS, arrivalWindows, loginCoverWindows, arrivalWorstMs, chatBurstProduced, coverSplit, shownPlane, coveredCadence, isTunnelVisible, isWorldCovered, keepConsistentSamples, longFrameStates, stateRecordOf, localTargetError, normalizeTunnelFrames, perFrameDeltas, analysisBasis, basisMismatch, chooseProfileClock, mapProfileSamples, phaseAt, profileTimeToPage, tagLongFrame, tunnelCadence, tunnelSpans, stateDurations, phaseWindow, numericStats, warmupDelta, compileTraceInWindow, throttleUsageError, type StateRecord, timelineInWindow, timelineDropped, contentSizeInWindow, overlapsContentRead, firstStateStart, warmTimelineSummary, compareRuns, loginHitchMeasures, measureKind, hitchArriveMeasures, resultMeasures, parseSides, median, tagError, tagArg, expandGlob, worstVisibleExcludingReads, loginHitchInitScript, HITCH_PROBE_PAGE_SCRIPTS, joinScripts, firstStateDurationMs, firstDrawInWindow, state4RowFor, state0OnlyNote, fileTag, mixedTags, restoreLocArg, sessionEventKind, classifySession, invalidReasonOf, INVALID_RUN_EXIT, measureWindowOf, teleportWaitState, firstFatalSince, pageTimeOf, state3Windows, HUD_PANEL_IDS, HUD_PRESENCE_JS, hudPanels, expectModelsArg, parkMismatch, type SessionEvent, type WarmTimelineRecord } from './lib/perf-measure-lib.ts';
import { SETTLED_OFFSET_MS, CONTENT_SIZE_RECORDER_JS, ARRIVAL_GATE_ROW, EXACT_ROW, EXACT_MISMATCH_EXIT, type CompareGate, type ContentSizeSample, afterStartGame, absFloorOf } from './lib/perf-measure-lib.ts';
import { gameUrl, paramArgs } from './lib/game-session.ts';
import { accountOf as accountOfUrl } from './lib/account-lock.ts';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { firstRunStep, newStallState, planGameFileImport, stallCheck } from './lib/dw-game-files.ts';

let fail = 0;
// Structural deep-equal. Unlike a JSON.stringify comparison it tells apart undefined, null and a missing key (own keys are compared),
// arrays and objects, and NaN / Infinity / functions (a function equals only itself, never data). 0 and -0 are equal.
const deepEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') return Number.isNaN(a) && Number.isNaN(b);
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
};
// JSON for readable failure output, but with the values JSON hides spelled out (undefined, NaN, Infinity, functions).
const show = (v: unknown): string => JSON.stringify(v, (_k, x) => (x === undefined ? '<undefined>' : typeof x === 'function' ? `<function ${x.name || 'anonymous'}>` : typeof x === 'number' && !Number.isFinite(x) ? `<${x}>` : x)) ?? '<undefined>';
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = deepEqual(got, want);
  if (!ok) { fail++; console.error(`FAIL ${name}: got ${show(got)} want ${show(want)}`); } else console.log(`ok   ${name}`);
};
// The comparison itself: what JSON.stringify used to hide must now differ.
{
  const f = () => 1;
  const cases: Array<[string, unknown, unknown, boolean]> = [
    ['undefined vs null', undefined, null, false], ['a function vs null', f, null, false], ['a function vs a different function', f, () => 1, false], ['the same function', f, f, true],
    ['{a: undefined} vs {} (own key vs missing)', { a: undefined }, {}, false], ['{a: undefined} vs {a: null}', { a: undefined }, { a: null }, false], ['{} vs {}', {}, {}, true],
    ['[undefined] vs [null]', [undefined], [null], false], ['[f] vs [null]', [f], [null], false], ['NaN vs NaN', NaN, NaN, true], ['NaN vs null', NaN, null, false], ['Infinity vs null', Infinity, null, false],
    ['[] vs {}', [], {}, false], ['[1] vs {0: 1}', [1], { 0: 1 }, false], ['0 vs -0', 0, -0, true], ['"1" vs 1', '1', 1, false], ['key order is irrelevant', { a: 1, b: [2] }, { b: [2], a: 1 }, true], ['array length', [1], [1, 2], false],
  ];
  for (const [n, a, b, want] of cases) eq(`eq distinguishes: ${n}`, deepEqual(a, b), want);
}
// Record at tick t = state AFTER the frame that ended at t.
const recs = [{ t: 100, tunnel: false }, { t: 200, tunnel: false }, { t: 800, tunnel: true }, { t: 850, tunnel: true }, { t: 900, tunnel: false }];
eq('frame that starts the tunnel is "in"', tagLongFrame(recs, 200, 800).transition, 'in');
eq('frame wholly inside the tunnel', tagLongFrame(recs, 800, 850).transition, 'inside');
eq('frame that ends the tunnel is "out"', tagLongFrame(recs, 850, 900).transition, 'out');
eq('frame before the tunnel is "none"', tagLongFrame(recs, 100, 200).transition, 'none');
eq('tunnel flag on "in"', tagLongFrame(recs, 200, 800).tunnel, true);
eq('no records', tagLongFrame([], 0, 10).tunnel, false);
eq('local ok', localTargetError('http://localhost:3000/?ace&bridge=ws://localhost:9090'), null);
eq('loopback v6 + v4 bridge ok', localTargetError('http://[::1]:3000/?bridge=ws://127.0.0.1:9090'), null);
eq('remote page refused', localTargetError('https://play.example/?bridge=ws://localhost:9090') !== null, true);
eq('remote bridge refused', localTargetError('http://localhost:3000/?bridge=wss://bridge.example') !== null, true);

// --- isTunnelVisible: same predicate as the old inline tunnelOf in perf-login-hitch ---
eq('state 0 off', isTunnelVisible({ st: 0, cover: false, hid: false }), false);
eq('state null (no gameUI yet)', isTunnelVisible({ st: null, cover: null, hid: null }), false);
eq('state 3 tunnel', isTunnelVisible({ st: 3, cover: false, hid: false }), true);
eq('state 6 world fade in', isTunnelVisible({ st: 6, cover: false, hid: false }), true);
eq('cover alone', isTunnelVisible({ st: 0, cover: true, hid: false }), true);
eq('world hidden alone', isTunnelVisible({ st: 0, cover: false, hid: true }), true);
eq('undefined state counts as tunnel, exactly like the old inline predicate', isTunnelVisible({ st: undefined, cover: false, hid: false }), true);
eq("'Off' string", isTunnelVisible({ st: 'Off', cover: false, hid: false }), false);

// --- tunnelCadence: ticks every 16 ms outside, tunnel from 1000 to 1160, one 120 ms stall, one 60 ms gap ---
const ticks = [0, 16, 32, 1000, 1016, 1032, 1152, 1168, 1228, 1244, 1260, 1276, 2000];
const recs2: StateRecord[] = ticks.map((t) => ({ t, tunnel: t >= 1000 && t <= 1260 }));
eq('spans: one run', tunnelSpans(recs2), [{ start: 1000, end: 1260 }]);
const c = tunnelCadence(recs2);
const interior = (m: object) => { const { spanEdges, maxEntryGapMs, maxExitGapMs, ...rest } = m as Record<string, unknown>; return rest; };
eq('main cadence (interior fields)', interior(c.main), { frames: 8, maxGapMs: 120, gapsOver50: 2, gapsOver100: 1, p95GapMs: 120, source: 'main-raf', spans: 1 });
eq('edge gaps: entry 32 -> 1000, exit 1260 -> 1276', [c.main.maxEntryGapMs, c.main.maxExitGapMs], [968, 16]);
eq('no frames -> no portalTunnel block', c.portalTunnel, null);
eq('entry gap (32 -> 1000) is not an interior gap', c.main.maxGapMs < 968, true);
// threshold is strictly greater: a 50 ms gap is not over 50, a 100 ms gap is not over 100
const edge = tunnelCadence([{ t: 0, tunnel: true }, { t: 50, tunnel: true }, { t: 150, tunnel: true }]);
eq('50 / 100 are not over', [edge.main.gapsOver50, edge.main.gapsOver100, edge.main.maxGapMs], [1, 0, 100]);
// p95 is nearest-rank: 20 gaps of 10 ms and one of 200 -> n=21, rank ceil(19.95)=20 -> 10; 2 big of 22 -> rank 21 -> 200
const flat = (n: number, big: number[]) => { const out: StateRecord[] = [{ t: 0, tunnel: true }]; let t = 0; for (let i = 0; i < n; i++) { t += 10; out.push({ t, tunnel: true }); } for (const b of big) { t += b; out.push({ t, tunnel: true }); } return out; };
eq('p95 ignores a single outlier of 21 gaps', tunnelCadence(flat(20, [200])).main.p95GapMs, 10);
eq('p95 sees two outliers of 22 gaps', tunnelCadence(flat(20, [200, 200])).main.p95GapMs, 200);
eq('empty records', interior(tunnelCadence([]).main), { frames: 0, maxGapMs: 0, gapsOver50: 0, gapsOver100: 0, p95GapMs: 0, source: 'main-raf', spans: 0 });
eq('single tunnel frame has no gap', tunnelCadence([{ t: 5, tunnel: true }]).main.maxGapMs, 0);
// two teleports: the gap between the spans is never a tunnel gap
const two: StateRecord[] = [{ t: 0, tunnel: true }, { t: 16, tunnel: true }, { t: 100, tunnel: false }, { t: 5000, tunnel: true }, { t: 5016, tunnel: true }];
eq('two spans, no cross-span gap', interior(tunnelCadence(two).main), { frames: 4, maxGapMs: 16, gapsOver50: 0, gapsOver100: 0, p95GapMs: 16, source: 'main-raf', spans: 2 });

// --- optional portalTunnel.frames (the worker tunnel writes this array): worker frames smooth while main stalls ---
const wf = [1000, 1020, 1040, 1060, 1080, 1100, 1120, 1140, 1160, 1180, 1200, 1220, 1240, 1260, 1500].map((t) => ({ t, source: 'worker' as const }));
const nf = (frames: Array<{ t: number; source: 'worker' | 'main' }>, extra = 0) => ({ frames, rawFrames: frames.length + extra, droppedMalformed: extra });
const cw = tunnelCadence(recs2, nf(wf));
eq('main block unchanged by worker frames', cw.main, c.main);
eq('worker cadence (1500 is past the next record at 1276, so it is outside the window)', cw.portalTunnel, { frames: 14, maxGapMs: 20, gapsOver50: 0, gapsOver100: 0, p95GapMs: 20, source: 'portalTunnel:worker', spans: 1, rawFrames: 15, droppedMalformed: 0 });
const mixed = tunnelCadence(recs2, nf([{ t: 1000, source: 'main' }, { t: 1100, source: 'worker' }, { t: 1260, source: 'worker' }]));
eq('mixed sources', [mixed.portalTunnel?.source, mixed.portalTunnel?.maxGapMs, mixed.portalTunnel?.gapsOver100], ['portalTunnel:mixed', 160, 1]);
eq('frames given but none in span', tunnelCadence(recs2, nf([{ t: 50, source: 'worker' }])).portalTunnel, { frames: 0, maxGapMs: 0, gapsOver50: 0, gapsOver100: 0, p95GapMs: 0, source: 'portalTunnel:none', spans: 1, rawFrames: 1, droppedMalformed: 0 });
eq('unsorted worker frames are sorted', tunnelCadence(recs2, nf([{ t: 1100, source: 'worker' }, { t: 1000, source: 'worker' }])).portalTunnel?.maxGapMs, 100);
eq('normalize: absent', normalizeTunnelFrames(undefined), null);
eq('normalize: null', normalizeTunnelFrames(null), null);
eq('normalize: drops malformed and counts them', normalizeTunnelFrames([{ t: 1, source: 'worker' }, { t: 'x', source: 'worker' }, { t: 2, source: 'gpu' }, null, { t: 3, source: 'main' }]), { frames: [{ t: 1, source: 'worker' }, { t: 3, source: 'main' }], rawFrames: 5, droppedMalformed: 3 });
const bad = normalizeTunnelFrames([{ ts: 1, src: 'worker' }, { ts: 2, src: 'worker' }]);
eq('schema mismatch: all dropped, droppedMalformed > 0 (not "worker rendered nothing")', [bad?.frames.length, (bad?.droppedMalformed ?? 0) > 0, tunnelCadence(recs2, bad).portalTunnel?.droppedMalformed], [0, true, 2]);

// --- F1 edge gaps: records [0:off, 800:tunnel, 816:tunnel, 900:off] ---
const e1 = tunnelCadence([{ t: 0, tunnel: false }, { t: 800, tunnel: true }, { t: 816, tunnel: true }, { t: 900, tunnel: false }]).main;
eq('edge: entry 800, exit 84', [e1.maxEntryGapMs, e1.maxExitGapMs, e1.spanEdges], [800, 84, [{ start: 800, end: 816, entryGapMs: 800, exitGapMs: 84 }]]);
eq('edge: interior fields unchanged by edges', [e1.frames, e1.maxGapMs], [2, 16]);
const e2 = tunnelCadence([{ t: 0, tunnel: true }, { t: 16, tunnel: true }, { t: 100, tunnel: false }]).main;
eq('edge: span at the first record has null entry', [e2.spanEdges?.[0].entryGapMs, e2.maxEntryGapMs, e2.maxExitGapMs], [null, null, 84]);
const e3 = tunnelCadence([{ t: 0, tunnel: false }, { t: 800, tunnel: true }, { t: 816, tunnel: true }]).main;
eq('edge: span at the last record has null exit', [e3.spanEdges?.[0].exitGapMs, e3.maxExitGapMs, e3.maxEntryGapMs], [null, null, 800]);
eq('edge: worst of two spans', [tunnelCadence([{ t: 0, tunnel: false }, { t: 100, tunnel: true }, { t: 110, tunnel: false }, { t: 500, tunnel: true }, { t: 510, tunnel: false }]).main].map((m) => [m.maxEntryGapMs, m.maxExitGapMs])[0], [390, 10]);
// --- F5: a worker frame presented while main is stalled past the last tunnel record is counted ---
const stall5: StateRecord[] = [{ t: 0, tunnel: false }, { t: 1000, tunnel: true }, { t: 1016, tunnel: true }, { t: 1700, tunnel: false }];
eq('worker frame between the last tunnel record and the next record is counted', tunnelCadence(stall5, nf([{ t: 1010, source: 'worker' }, { t: 1030, source: 'worker' }, { t: 1500, source: 'worker' }, { t: 1700, source: 'worker' }])).portalTunnel?.frames, 3);

// --- perFrameDeltas ---
const pf = perFrameDeltas([{ frame: 10, layout: 100, style: 200 }, { frame: 11, layout: 101, style: 203 }, { frame: 12, layout: 101, style: 203 }, { frame: 15, layout: 109, style: 206 }, { frame: 15, layout: 120, style: 220 }]);
eq('per-frame deltas (stalled frame counter ignored, 3-frame gap spread)', pf, { samples: 3, frames: 5, layoutTotal: 9, styleTotal: 6, layoutMaxPerFrame: 2.67, styleMaxPerFrame: 3, layoutMeanPerFrame: 1.8, styleMeanPerFrame: 1.2, maxFramesSpanned: 3 });
// --- F2: samples whose rAF counter moved across the CDP round trip are dropped ---
const ks = keepConsistentSamples([{ frameBefore: 5, frameAfter: 5, layout: 1, style: 1 }, { frameBefore: 6, frameAfter: 7, layout: 2, style: 2 }, { frameBefore: 8, frameAfter: 8, layout: 3, style: 3 }]);
eq('mismatched before/after is dropped', [ks.kept.map((k) => k.frame), ks.discarded], [[5, 8], 1]);
eq('per-frame deltas: <2 samples', perFrameDeltas([{ frame: 1, layout: 1, style: 1 }]).frames, 0);

// --- isWorldCovered: the world is hidden (cover up or world draw hidden), NOT merely "teleport animation active" ---
eq('covered: state 4 cover+hid', isWorldCovered({ cover: true, hid: true }), true);
eq('covered: state 5 TunnelFadeOut (cover, world drawn under it)', isWorldCovered({ cover: true, hid: false }), true);
eq('covered: hid alone', isWorldCovered({ cover: false, hid: true }), true);
eq('not covered: state 6 WorldFadeIn (isTunnelVisible says true, world is visible)', [isTunnelVisible({ st: 6, cover: false, hid: false }), isWorldCovered({ cover: false, hid: false })], [true, false]);
eq('not covered: null (page not ready)', isWorldCovered({ cover: null, hid: null }), false);

// --- longFrameStates: numeric state before / after, from the same lookup as tagLongFrame ---
const sr = (t: number, st: unknown, cover: boolean | null, hid: boolean | null) => stateRecordOf({ t, st, cover, hid });
const prec = [sr(100, 0, false, false), sr(200, 0, false, false), sr(800, 4, true, true), sr(850, 5, true, false), sr(900, 6, false, false)];
eq('in-frame: before visible, after covered, state carried', longFrameStates(prec, 200, 800), { stateBefore: { st: 0, cover: false, hid: false }, stateAfter: { st: 4, cover: true, hid: true }, covered: { before: false, after: true }, shows: { before: 'world', after: 'tunnel' } });
eq('inside the cover', longFrameStates(prec, 800, 850).covered, { before: true, after: true });
eq('out-frame: covered then world visible (state 6)', [longFrameStates(prec, 850, 900).covered, longFrameStates(prec, 850, 900).stateAfter?.st], [{ before: true, after: false }, 6]);
eq('no earlier record: stateBefore null', longFrameStates(prec, 0, 100).stateBefore, null);
eq('no records at all', longFrameStates([], 0, 10), { stateBefore: null, stateAfter: null, covered: { before: false, after: false }, shows: { before: 'unknown', after: 'unknown' } });
eq('record without state: null state, not covered, shows unknown', longFrameStates([{ t: 1, tunnel: true }], 1, 1), { stateBefore: null, stateAfter: null, covered: { before: false, after: false }, shows: { before: 'unknown', after: 'unknown' } });
eq('agrees with tagLongFrame: its before/after flags are isTunnelVisible of the states longFrameStates returns, for every bracket', [[0, 100], [100, 160], [150, 210], [200, 800], [800, 850], [850, 900], [850, 2000], [0, 50]].every(([a, e]) => { const t = tagLongFrame(prec, a, e), l = longFrameStates(prec, a, e); const tv = (x: typeof l.stateBefore) => !!x && isTunnelVisible(x); return t.before === tv(l.stateBefore) && t.after === tv(l.stateAfter); }), true);

// --- coveredCadence: spans are covered-only; the all-tunnel block still spans the whole animation ---
const cc: StateRecord[] = [sr(0, 0, false, false), sr(100, 1, false, false), sr(116, 3, true, true), sr(132, 3, true, true), sr(400, 5, true, false), sr(416, 6, false, false), sr(432, 6, false, false), sr(448, 0, false, false)];
eq('all-tunnel span covers states 1..6', [tunnelCadence(cc).main.frames, tunnelCadence(cc).main.spans], [6, 1]);
const cov = coveredCadence(cc);
eq('covered-only span is the cover (states 3,3,5), with the 268 ms gap inside it', [cov.main.frames, cov.main.spans, cov.main.maxGapMs, cov.main.gapsOver100], [3, 1, 268, 1]);
eq('covered edges: entry 100 -> 116 = 16, exit 400 -> 416 = 16', [cov.main.maxEntryGapMs, cov.main.maxExitGapMs], [16, 16]);
eq('covered portalTunnel block present when frames given, same shape', coveredCadence(cc, nf([{ t: 120, source: 'worker' }, { t: 140, source: 'worker' }])).portalTunnel?.source, 'portalTunnel:worker');
eq('no state -> nothing covered', coveredCadence([{ t: 0, tunnel: true }, { t: 16, tunnel: true }]).main.frames, 0);

// --- shownPlane: what the player looks at ---
eq('shows: state 4 cover+hid -> tunnel', shownPlane({ cover: true, hid: true }), 'tunnel');
eq('shows: state 5 (cover, world drawn under the opaque overlay) -> tunnel', shownPlane({ cover: true, hid: false }), 'tunnel');
eq('shows: state 6 (no cover) -> world', shownPlane({ cover: false, hid: false }), 'world');
eq('shows: state 1 WorldFadeOut -> world', shownPlane({ cover: false, hid: false }), 'world');
eq('shows: hid alone -> tunnel', shownPlane({ cover: false, hid: true }), 'tunnel');
eq('shows: cover null (no game UI yet) -> unknown', shownPlane({ cover: null, hid: null }), 'unknown');
eq('shows: no record -> unknown (null and undefined)', [shownPlane(null), shownPlane(undefined)], ['unknown', 'unknown']);
eq('longFrameStates.shows: out-frame tunnel -> world', longFrameStates(prec, 850, 900).shows, { before: 'tunnel', after: 'world' });

// --- coverSplit: four exhaustive buckets with over100 / over250 ---
const T = 'tunnel' as const, W = 'world' as const, U = 'unknown' as const;
const bk = (n: number, over100: number, over250: number, worstMs: number) => ({ n, over100, over250, worstMs });
const cs = coverSplit([
  { dur: 100, shows: { before: T, after: T } }, { dur: 300, shows: { before: T, after: T } }, { dur: 70, shows: { before: W, after: W } },
  { dur: 900, shows: { before: W, after: T } }, { dur: 60, shows: { before: T, after: W } }, { dur: 400, shows: { before: U, after: W } }]);
eq('split: tunnel-frozen 2 (100 not over100, 300 over both), world 1, edge 2, unknown 1', cs,
  { n: 6, covered: bk(2, 1, 1, 300), visible: bk(1, 0, 0, 70), edge: bk(2, 1, 1, 900), unknown: bk(1, 1, 1, 400) });
eq('split: n is the sum of the four buckets', cs.n, cs.covered.n + cs.visible.n + cs.edge.n + cs.unknown.n);
eq('split: empty', coverSplit([]), { n: 0, covered: bk(0, 0, 0, 0), visible: bk(0, 0, 0, 0), edge: bk(0, 0, 0, 0), unknown: bk(0, 0, 0, 0) });
const od = coverSplit([70, 100, 101, 250, 251].map((dur) => ({ dur, shows: { before: W, after: W } }))).visible;
eq('split: thresholds strictly greater (70/100/101/250/251 -> over100 3, over250 1)', [od.over100, od.over250, od.n], [3, 1, 5]);
const nu = coverSplit([{ dur: 500, shows: { before: U, after: W } }, { dur: 500, shows: { before: W, after: U } }, { dur: 500, shows: { before: U, after: U } }]);
eq('split: a row with an unknown side never increments visible / covered / edge', [nu.visible.n, nu.covered.n, nu.edge.n, nu.unknown.n], [0, 0, 0, 3]);

// --- coveredCadence: two covered spans split by one uncovered record; interior gap only ---
const two2: StateRecord[] = [sr(0, 3, true, true), sr(20, 3, true, true), sr(500, 6, false, false), sr(900, 3, true, true), sr(930, 3, true, true)];
const c2 = coveredCadence(two2).main;
eq('covered: two spans, maxGapMs is interior only (30, not the 480 / 400 gaps between spans)', [c2.spans, c2.frames, c2.maxGapMs, c2.gapsOver50], [2, 4, 30, 0]);

// --- chatBurstProduced: ADDED element nodes (MutationObserver sum), net growth is irrelevant ---
eq('chat: 120 added with a near-full log trimming net growth negative -> ok', chatBurstProduced(true, 120, 60), { ok: true, added: 120, required: 30 });
eq('chat: 0 added fails', chatBurstProduced(true, 0, 60).ok, false);
eq('chat: #hud-chat absent fails even with a count', chatBurstProduced(false, 500, 60).ok, false);
eq('chat: a lone stray node (5 of 60 lines) fails', chatBurstProduced(true, 5, 60).ok, false);
eq('chat: exactly ceil(0.5 * lines) passes, one less fails', [chatBurstProduced(true, 30, 60).ok, chatBurstProduced(true, 29, 60).ok, chatBurstProduced(true, 1, 1).ok, chatBurstProduced(true, 0, 1).ok], [true, false, true, false]);
eq('chat: odd line count rounds the requirement up (7 lines -> 4)', chatBurstProduced(true, 3, 7), { ok: false, added: 3, required: 4 });
// --- phaseAt: phase by START time against page-clock change timestamps ---
const pc = [{ name: 'start', t: 10 }, { name: 'A:arrive', t: 100 }, { name: 'A:settled', t: 500 }];
eq('phaseAt: before the first change -> null', phaseAt(pc, 9.9), null);
eq('phaseAt: exactly on the first change', phaseAt(pc, 10), 'start');
eq('phaseAt: between changes', phaseAt(pc, 99.9), 'start');
eq('phaseAt: exactly on a change belongs to the new phase', phaseAt(pc, 100), 'A:arrive');
eq('phaseAt: inside a middle phase', phaseAt(pc, 300), 'A:arrive');
eq('phaseAt: after the last change', phaseAt(pc, 1e9), 'A:settled');
eq('phaseAt: empty list -> null', phaseAt([], 5), null);
eq('phaseAt: unsorted list gives the same answer', phaseAt([pc[2], pc[0], pc[1]], 300), 'A:arrive');
eq('phaseAt: a frame that STARTED in start but was delivered later is start', phaseAt(pc, 95), 'start');

// --- profile clock: exact NavigationStart offset; the stop bracket is only a check / fallback ---
// A 100 s profile. NavigationStart = 1000 s on the monotonic clock, so page ms = u / 1000 - 1_000_000. endTime is stamped at the START of
// Profiler.stop (page 100_001 ms, 1 ms after `before`); the bracket then spans 52 ms of serialization.
const prof = { startTime: 1_000_000_000 + 1_000, endTime: 1_100_001_000, timeDeltas: [500, 500, 500] };
const sbr = { before: 100_000, after: 100_052 };
const nav = chooseProfileClock(prof, sbr, 1000);
eq('clock: exact offset used when endTime lands in the bracket', nav, { mapping: 'navstart', offsetMs: 1_000_000, endTimeInBracket: true });
eq('clock: golden - endTime maps to 100001 ms (the true stop instant, NOT the 100026 midpoint)', profileTimeToPage(prof, nav, prof.endTime), { pageMs: 100_001, clamped: false });
eq('clock: golden - startTime maps 100 s earlier', profileTimeToPage(prof, nav, prof.startTime), { pageMs: 1, clamped: false });
eq('clock: golden - microsecond resolution', profileTimeToPage(prof, nav, 1_100_000_750).pageMs, 100_000.75);
eq('clock: 4 ms outside the bracket on either side is still inside the 5 ms tolerance, 6 ms is not', [1000.005, 999.945, 1000.007, 999.943].map((n) => chooseProfileClock(prof, sbr, n).mapping), ['navstart', 'navstart', 'stop-before', 'stop-before']);
const out1 = chooseProfileClock(prof, sbr, 1000.2); // derived endTime = 99_801 ms: 199 ms before the bracket
eq('clock: derived endTime outside the bracket -> fallback anchors endTime at `before`', out1, { mapping: 'stop-before', offsetMs: 1_100_001_000 / 1000 - 100_000, endTimeInBracket: false });
eq('clock: fallback maps endTime exactly to stop.before', profileTimeToPage(prof, out1, prof.endTime).pageMs, 100_000);
const wide = { before: 100_000, after: 100_500 }; // a 500 ms bracket: midpoint 100_250 vs before 100_000 disagree
const fb = chooseProfileClock(prof, wide, null);
eq('clock: no NavigationStart -> fallback, 500 ms bracket uses `before` (100000), not the midpoint (100250)', [fb.mapping, profileTimeToPage(prof, fb, prof.endTime).pageMs], ['stop-before', 100_000]);
eq('clock: a non-finite NavigationStart falls back', chooseProfileClock(prof, wide, NaN).mapping, 'stop-before');
eq('clock: non-finite bracket throws', (() => { try { chooseProfileClock(prof, { before: NaN, after: 1 }, 1000); return false; } catch { return true; } })(), true);

// --- mapProfileSamples: never throws, clamps into [startTime, endTime] and counts ---
const ok3 = mapProfileSamples(prof, nav);
eq('samples: three in-range samples, none clamped, 0.5 ms apart', [ok3.times, ok3.clamped], [[1.5, 2, 2.5], 0]);
const neg = mapProfileSamples({ ...prof, timeDeltas: [-300, 500, 600] }, nav);
eq('samples: a negative first delta does not throw, clamps to startTime and is counted', [neg.times[0], neg.clamped], [1, 1]);
const over = mapProfileSamples({ startTime: 0, endTime: 1000, timeDeltas: [600, 600, 600] }, { offsetMs: 0 });
eq('samples: overshooting endTime clamps the tail (2 of 3) to endTime', [over.times, over.clamped], [[0.6, 1, 1], 2]);
eq('samples: non-finite input throws (the only throw)', (() => { try { profileTimeToPage(prof, nav, NaN); return false; } catch { return true; } })(), true);

// --- basis: files compared must share phase attribution and profile mapping ---
eq('basis: old file defaults to delivery / start', analysisBasis({}), { phaseAttribution: 'delivery', profileMapping: 'start' });
eq('basis: new file', analysisBasis({ phaseAttribution: 'start', profileMapping: 'navstart' }), { phaseAttribution: 'start', profileMapping: 'navstart' });
const bn = analysisBasis({ phaseAttribution: 'start', profileMapping: 'navstart' }), bo = analysisBasis({});
eq('basis: same basis -> no warnings', basisMismatch([{ name: 'a', basis: bn }, { name: 'b', basis: bn }]), []);
eq('basis: old vs new -> both fields reported', basisMismatch([{ name: 'a', basis: bo }, { name: 'b', basis: bn }]).length, 2);
eq('basis: only the mapping differs -> one warning naming both files', basisMismatch([{ name: 'a', basis: { ...bn, profileMapping: 'stop-before' } }, { name: 'b', basis: bn }]), ['profileMapping differs: a=stop-before, b=navstart']);

// --- stateDurations: hand-derived. Record at t holds the state after that frame, until the next record. ---
const sd = (rows: Array<[number, unknown]>, a: number, b: number) => stateDurations(rows.map(([t, st]) => ({ t, st, cover: false, hid: false })), a, b);
// 100:0 200:1 300:1 400:4 700:4 800:5 900:4 1000:0, window [150, 950]:
//  150-200 off 50 | 200-400 st1 200 | 400-800 st4 400 | 800-900 st5 100 | 900-950 st4 50 (window ends mid-state, and state 4 is revisited)
const sdA = sd([[100, 0], [200, 1], [300, 1], [400, 4], [700, 4], [800, 5], [900, 4], [1000, 0]], 150, 950);
eq('durations: revisited state 4 sums both visits, window cut mid-state', sdA.stateDurationsMs, { '1': 200, '2': 0, '3': 0, '4': 450, '5': 100, '6': 0 });
eq('durations: carried-in off state and no unknown time', [sdA.offMs, sdA.unknownMs, sdA.otherMs, sdA.windowMs], [50, 0, 0, 800]);
eq('durations: sequence merges equal neighbours and keeps both state-4 visits', sdA.sequence.map((x) => [x.t, x.st, x.durMs]), [[150, 0, 50], [200, 1, 200], [400, 4, 400], [800, 5, 100], [900, 4, 50]]);
eq('durations: parts add up to the window', Object.values(sdA.stateDurationsMs).reduce((a, b) => a + b, 0) + sdA.offMs + sdA.unknownMs + sdA.otherMs, sdA.windowMs);
const sdB = sd([[100, 0], [200, 0], [300, 0]], 150, 450);
eq('durations: no tunnel at all -> every numeric state 0, all time off', [Object.values(sdB.stateDurationsMs), sdB.offMs, sdB.sequence.length], [[0, 0, 0, 0, 0, 0], 300, 1]);
const sdC = sd([], 100, 400);
eq('durations: no records -> all unknown, empty sequence', [sdC.unknownMs, sdC.offMs, sdC.sequence], [300, 0, []]);
const sdD = sd([[500, 4], [600, 0]], 100, 900);
eq('durations: first record inside the window -> leading unknown time', [sdD.unknownMs, sdD.stateDurationsMs['4'], sdD.offMs], [400, 100, 300]);
const sdE = sd([[0, 4], [50, 'weird'], [60, null], [80, 3]], 0, 100);
eq('durations: other / null states are kept apart from 1-6', [sdE.stateDurationsMs['4'], sdE.otherMs, sdE.unknownMs, sdE.stateDurationsMs['3']], [50, 10, 20, 20]);
eq('durations: a record at or after window end is ignored', sd([[0, 4], [100, 5]], 0, 100).stateDurationsMs, { '1': 0, '2': 0, '3': 0, '4': 100, '5': 0, '6': 0 });
eq('durations: unsorted input gives the same answer', sdA.stateDurationsMs, stateDurations([{ t: 900, st: 4 }, { t: 100, st: 0 }, { t: 800, st: 5 }, { t: 200, st: 1 }, { t: 1000, st: 0 }, { t: 300, st: 1 }, { t: 700, st: 4 }, { t: 400, st: 4 }], 150, 950).stateDurationsMs);
eq('durations: empty window', sd([[0, 4]], 50, 50).windowMs, 0);

// --- phaseWindow ---
const pcs = [{ name: 'start', t: 0 }, { name: 'A:arrive', t: 100 }, { name: 'A:settled', t: 900 }, { name: 'A:arrive', t: 2000 }];
eq('phaseWindow: ends at the next change', phaseWindow(pcs, 'A:arrive', 5000), { start: 100, end: 900 });
eq('phaseWindow: second occurrence by index, last window ends at the fallback', phaseWindow(pcs, 'A:arrive', 5000, 1), { start: 2000, end: 5000 });
eq('phaseWindow: absent', phaseWindow(pcs, 'B:arrive', 5000), null);

// --- numericStats / warmupDelta: copy every numeric field, no hard-coded list ---
eq('numericStats: drops non-numeric, keeps unknown future fields', numericStats({ catchUpMsTotal: 12.5, texturesDrained: 3, label: 'x', bad: NaN, flag: true }), { catchUpMsTotal: 12.5, texturesDrained: 3 });
eq('numericStats: null in, null out', numericStats(null), null);
eq('warmupDelta: after - before per counter field (the max-type one reports `after`, see below)', warmupDelta({ compiled: 10, variantQueueMax: 4 }, { compiled: 25, variantQueueMax: 9 }), { compiled: 15, variantQueueMax: 9 });
eq('warmupDelta: a field only in `after` counts from 0, only in `before` goes negative', warmupDelta({ a: 2 }, { b: 3 }), { a: -2, b: 3 });
eq('warmupDelta: no stats on either side -> null', [warmupDelta(null, { a: 1 }), warmupDelta({ a: 1 }, null)], [null, null]);

// --- compileTraceInWindow ---
const ctf = [{ at: 50 }, { at: 150 }, { at: 250 }, { at: 950 }];
eq('compileTrace: only frames inside the window', compileTraceInWindow(ctf, 100, 300)?.frames, [{ at: 150 }, { at: 250 }]);
eq('compileTrace: a short ring is not truncated', compileTraceInWindow(ctf, 0, 1000)?.mayBeTruncated, false);
eq('compileTrace: a full ring that starts after the window start may be truncated', compileTraceInWindow(ctf, 0, 1000, 4)?.mayBeTruncated, true);
eq('compileTrace: a full ring that reaches back before the window start is complete', compileTraceInWindow(ctf, 60, 1000, 4)?.mayBeTruncated, false);
eq('compileTrace: no trace -> null', compileTraceInWindow(null, 0, 1), null);

// --- throttleUsageError: session mode must refuse --throttle ---
eq('throttle: run mode with throttle is fine', throttleUsageError(4, 60, false), null);
eq('throttle: session mode without throttle is fine', throttleUsageError(1, 0, false), null);
eq('throttle: session mode with --throttle 4 is refused and names the run-mode flags', /--run SECS/.test(throttleUsageError(4, 0, false) ?? '') && /4x/.test(throttleUsageError(4, 0, false) ?? ''), true);
eq('throttle: session mode with --throttle-arrive alone is refused', throttleUsageError(1, 0, true) !== null, true);
eq('throttle: NaN is refused', throttleUsageError(NaN, 60, false) !== null, true);

// --- dw-game-files: which names the first-run screen maps, and when the import has finished ---
const plan0 = planGameFileImport(['client_portal.dat', 'client_cell_1.dat', 'client_local_English.dat', 'client_highres.dat', 'acclient.exe', 'readme.txt']);
eq('import plan: all four roles in role order, others ignored', [plan0.chosen.map((c) => c.fileName), plan0.ignored, plan0.missingRequired, plan0.duplicates], [['client_portal.dat', 'client_cell_1.dat', 'client_local_English.dat', 'client_highres.dat'], ['acclient.exe', 'readme.txt'], [], []]);
const plan1 = planGameFileImport(['CLIENT_PORTAL.DAT', 'client_cell_1.dat']);
eq('import plan: names match ignoring case (like mapFilesToRoles), keeps the on-disk spelling, reports the missing required file', [plan1.chosen.map((c) => c.fileName), plan1.missingRequired], [['CLIENT_PORTAL.DAT', 'client_cell_1.dat'], ['client_local_English.dat']]);
eq('import plan: highres alone is never enough, all three required reported', planGameFileImport(['client_highres.dat']).missingRequired, ['client_portal.dat', 'client_cell_1.dat', 'client_local_English.dat']);
eq('import plan: a role under two spellings is a duplicate and sends one', (() => { const p = planGameFileImport(['client_portal.dat', 'Client_Portal.dat', 'client_cell_1.dat', 'client_local_English.dat']); return [p.chosen.length, p.duplicates]; })(), [3, ['portal']]);
eq('import plan: a near-miss name is ignored, not accepted', planGameFileImport(['client_portal.dat.bak', 'client_portal.dat']).ignored, ['client_portal.dat.bak']);
const snap = (o: object = {}) => ({ inputPresent: true, gameReady: false, continueVisible: false, progressVisible: true, doneVisible: false, errors: [] as string[], progressLine: '', ...o });
eq('first-run step: copying -> wait', firstRunStep(snap({ progressLine: 'Copying game files: 41% (540 MB of 1.3 GB).' })), { kind: 'wait' });
eq('first-run step: screen closed -> done', firstRunStep(snap({ inputPresent: false })), { kind: 'done' });
eq('first-run step: engine up -> done even if the input lingers', firstRunStep(snap({ gameReady: true })), { kind: 'done' });
eq('first-run step: Continue showing -> click it', firstRunStep(snap({ continueVisible: true })), { kind: 'continue' });
eq('first-run step: errors win over a stale Continue button', firstRunStep(snap({ continueVisible: true, errors: ['client_portal.dat: not a DAT file'] })), { kind: 'error', errors: ['client_portal.dat: not a DAT file'] });

// --- stallCheck: a hung import must fail in minutes, not at the 30 min timeout ---
const walk = (steps: Array<[number, object]>) => { let st = newStallState(0); let r: { state: typeof st; reason: string | null } = { state: st, reason: null }; for (const [t, o] of steps) { r = stallCheck(st, snap(o), t); st = r.state; } return r.reason; };
const L1 = { progressLine: 'Copying game files: 41% (540 MB of 1.3 GB).' };
eq('stall: a progress line that keeps changing never stalls', walk([[0, L1], [100_000, { progressLine: 'Copying game files: 50%.' }], [250_000, { progressLine: 'Copying game files: 60%.' }]]), null);
eq('stall: the unchanged clock restarts at each change (150 s after the last change is fine)', walk([[0, L1], [150_000, { progressLine: 'Copying game files: 50%.' }], [300_000, { progressLine: 'Copying game files: 50%.' }]]), null);
eq('stall: line unchanged 179 s is not yet a stall', walk([[0, L1], [100_000, L1], [179_000, L1]]), null);
const stalled = walk([[0, L1], [100_000, L1], [200_000, L1]]);
eq('stall: line unchanged 200 s -> stalled, with the last progress line in the reason', [/200 s/.test(stalled ?? ''), /41%/.test(stalled ?? '')], [true, true]);
const hid = (t: number, o: object = {}) => [t, { progressVisible: false, ...o }] as [number, object];
const hidReason = walk([[0, L1], hid(1000), hid(7000)]);
eq('stall: choice view back with no error for 6 s -> stalled, last line kept', [/hidden with no error for 6 s/.test(hidReason ?? ''), /41%/.test(hidReason ?? '')], [true, true]);
eq('stall: hidden only 4 s is tolerated', walk([[0, L1], hid(1000), hid(5000)]), null);
eq('stall: hidden with an error showing is the error path, not a stall', walk([[0, L1], hid(1000, { errors: ['x'] }), hid(30_000, { errors: ['x'] })]), null);
eq('stall: hidden while "Game files ready." shows is not a stall', walk([[0, L1], hid(1000, { doneVisible: true }), hid(30_000, { doneVisible: true })]), null);
eq('stall: hidden while the Continue button shows is not a stall', walk([[0, L1], hid(1000, { continueVisible: true }), hid(30_000, { continueVisible: true })]), null);
eq('stall: the progress view coming back resets the hidden clock', walk([[0, L1], hid(1000), [3000, L1], hid(4000), hid(8000)]), null);
eq('stall: never any progress line -> reason says so', /no progress line was ever shown/.test(walk([hid(0), hid(9000)]) ?? ''), true);

// --- review round 2: endState, max-type deltas, a mid-window gap with zero records ---
eq('endState: window closes with state 4 open -> 4 (and its duration is the truncated 400)', [sd([[0, 0], [100, 4]], 0, 500).endState, sd([[0, 0], [100, 4]], 0, 500).stateDurationsMs['4']], [4, 400]);
eq('endState: window closes after the tunnel ended -> null', sd([[0, 0], [100, 4], [300, 0]], 0, 500).endState, null);
eq('endState: no records, or a non-tunnel state, -> null', [sd([], 0, 500).endState, sd([[0, 'weird']], 0, 500).endState], [null, null]);
eq('endState: a record exactly at the window end counts (state 5 in force at the end)', sd([[0, 4], [100, 5]], 0, 100).endState, 5);
eq('durations: a mid-window gap with zero records holds the last known state across it (4 for 300 ms), not unknown', ((r) => [r.stateDurationsMs['4'], r.offMs, r.unknownMs, r.sequence.length])(sd([[0, 0], [100, 4], [400, 0]], 0, 500)), [300, 200, 0, 3]);
eq('warmupDelta max-type: a mark that rose reports `after`', warmupDelta({ variantQueueMax: 10, compiled: 5 }, { variantQueueMax: 40, compiled: 9 }), { variantQueueMax: 40, compiled: 4 });
eq('warmupDelta max-type: an unchanged mark is null, never 0 or a subtraction', warmupDelta({ variantQueueMax: 40 }, { variantQueueMax: 40 }), { variantQueueMax: null });
eq('warmupDelta max-type: matches case-insensitively; a mark that appeared only in `after` reports it', warmupDelta({}, { peakMAXdepth: 7, other: 1 }), { peakMAXdepth: 7, other: 1 });

// --- PERF.p1-warm-timeline: timeline slicing / summary, content size, comparison ---
const ms0 = { traverseCollect: 0, initTextures: 0, queueVariants: 0, compileAsyncCall: 0, sweepPass: 0, textureDrain: 0, catchUpScan: 0, catchUpWalk: 0, catchUpCompile: 0, variantBatch: 0, sliceStep: 0, precompile: 0, playWarm: 0, programSignature: 0, variantFor: 0 };
const rec = (t: number, covered: boolean, ms: Partial<typeof ms0>, tickMs: number, why: string[] = [], warmStart: WarmTimelineRecord['warmStart'] = null): WarmTimelineRecord => ({ t, covered, phaseBefore: 'idle', phaseAfter: 'idle', why, tickMs, ms: { ...ms0, ...ms }, warmStart });
const scene = { drawables: 900, materials: 300, serverObjects: 120, textures: 250, sinceCoverMs: 1500, sinceVersionMs: 260 };
const tlRecs = [
  rec(900, true, { catchUpScan: 2 }, 3),
  rec(1000, true, { traverseCollect: 40, initTextures: 120, queueVariants: 6, compileAsyncCall: 300, programSignature: 3, variantFor: 2 }, 470, ['quiet'], { ...scene }),
  rec(1100, true, { variantBatch: 7, programSignature: 1 }, 7.5),
  rec(1200, true, { sweepPass: 5 }, 5),
  rec(1300, false, { playWarm: 0.5 }, 1.5, ['noteAdded']),
  rec(5000, true, { traverseCollect: 10 }, 10, ['quiet', 'reWarm'], { ...scene, drawables: 950 }),
];
eq('timelineInWindow: inclusive bounds, null passes through', [timelineInWindow(tlRecs, 1000, 1200)!.map((r) => r.t), timelineInWindow(null, 0, 1)], [[1000, 1100, 1200], null]);
const sum = warmTimelineSummary(timelineInWindow(tlRecs, 950, 1400)!, 400);
eq('summary: covered ms by top-level step (queueVariants included), breakdown kept out of the totals', [sum.coveredMsByStep, sum.coveredMs, sum.breakdownMs], [{ traverseCollect: 40, initTextures: 120, queueVariants: 6, compileAsyncCall: 300, variantBatch: 7, sweepPass: 5 }, 478, { programSignature: 4, variantFor: 2 }]);
eq('summary: unattributed = tickMs - top-level steps, covered and uncovered', [sum.coveredUnattributedMs, sum.uncoveredMs, sum.uncoveredUnattributedMs, sum.uncoveredMsByStep], [4.5, 0.5, 1, { playWarm: 0.5 }]);
eq('summary: records without tickMs (an older page) give unattributed null, not a guess', warmTimelineSummary([{ ...rec(1, true, { sweepPass: 1 }, 0), tickMs: undefined }], 0).coveredUnattributedMs, null);
eq('summary: first warm start, its delay after state 4 began, why, scene', sum.firstWarmStart, { t: 1000, delayAfterState4Ms: 600, why: ['quiet'], sinceCoverMs: 1500, sinceVersionMs: 260, scene: { drawables: 900, materials: 300, serverObjects: 120, textures: 250 } });
const late4 = warmTimelineSummary(tlRecs, 2000);
eq('summary: first start AT OR AFTER state 4 reported, the earliest (before state 4) separately with a negative delay', [late4.firstWarmStart?.t, late4.firstWarmStart?.delayAfterState4Ms, late4.earliestWarmStart?.t, late4.earliestWarmStart?.delayAfterState4Ms], [5000, 3000, 1000, -1000]);
eq('summary: no state 4 -> the first start, delay null', [warmTimelineSummary(tlRecs, null).firstWarmStart?.t, warmTimelineSummary(tlRecs, null).firstWarmStart?.delayAfterState4Ms], [1000, null]);
eq('timelineDropped: committed beyond capacity; null when the page did not say', [timelineDropped({ records: [], committed: 600, capacity: 512, faults: 0 }), timelineDropped({ records: [], committed: 3, capacity: 512, faults: 0 }), timelineDropped({ records: [], committed: null, capacity: null, faults: null }), timelineDropped(null)], [88, 0, null, null]);
eq('summary truncation: dropped and the window starts before its first record -> true; nothing dropped -> false; unknown -> null', [warmTimelineSummary(tlRecs, null, { dropped: 5, windowStart: 0 }).mayBeTruncated, warmTimelineSummary(tlRecs, null, { dropped: 0, windowStart: 0 }).mayBeTruncated, warmTimelineSummary(tlRecs, null, { dropped: 5, windowStart: 950 }).mayBeTruncated, warmTimelineSummary(tlRecs, null, {}).mayBeTruncated], [true, false, false, null]);
eq('summary truncation: dropped and ZERO records in the window -> truncated (not "clean")', [warmTimelineSummary([], null, { dropped: 5, windowStart: 0 }).mayBeTruncated, warmTimelineSummary([], null, { dropped: 5, windowStart: 0 }).dropped], [true, 5]);
eq('summary: no warm start -> null', [warmTimelineSummary([rec(1, true, { sweepPass: 1 }, 1)], 0).firstWarmStart, warmTimelineSummary([rec(1, true, { sweepPass: 1 }, 1)], 0).earliestWarmStart], [null, null]);
eq('firstStateStart: the first entry into the state at or after `from`', [firstStateStart([{ t: 10, st: 3 }, { t: 20, st: 4 }, { t: 30, st: 4 }, { t: 40, st: 0 }, { t: 50, st: 4 }], 4), firstStateStart([{ t: 10, st: 3 }, { t: 20, st: 4 }, { t: 30, st: 4 }, { t: 40, st: 0 }, { t: 50, st: 4 }], 4, 25), firstStateStart([{ t: 1, st: 0 }], 4)], [20, 50, null]);
const css = [{ t: 100, st: 4, size: { serverObjects: 10 } }, { t: 300, st: 0, size: { serverObjects: 40 } }, { t: 900, st: 4, size: { serverObjects: 41 } }];
eq('contentSizeInWindow: first state-4 and the state-0 after it, per window', [contentSizeInWindow(css, 0, 500)?.atState4?.t, contentSizeInWindow(css, 0, 500)?.atState0?.t, contentSizeInWindow(css, 800, 1000)?.atState0, contentSizeInWindow(null, 0, 1)], [100, 300, null, null]);
eq('contentSizeInWindow: a state-0 sample from BEFORE the window\'s state 4 (the previous tunnel\'s end) is not the arrival\'s', contentSizeInWindow([{ t: 50, st: 0, size: { serverObjects: 1 } }, ...css], 0, 500)?.atState0?.t, 300);
const reads = [{ t: 0, st: 4, readStart: 1000, readMs: 30, size: null }, { t: 0, st: 0, size: null }];
eq('overlapsContentRead: a frame overlapping a read (edges inclusive), not one beside it, not a sample without a read time', [overlapsContentRead(reads, 990, 1001), overlapsContentRead(reads, 1029, 1100), overlapsContentRead(reads, 1030, 1100), overlapsContentRead(reads, 900, 1000), overlapsContentRead(reads, 1031, 1100), overlapsContentRead(reads, 900, 999), overlapsContentRead(null, 0, 1e9)], [true, true, true, true, false, false, false]);
const lh = (server: number, worst: number, extra: { textures?: number; scene?: number } = {}) => ({ tool: 'tools/perf-login-hitch.ts', worstLoafMs: worst, worstRafMs: worst, coverSplit: { loaf: { visible: { n: 1, worstMs: worst }, covered: { n: 2, worstMs: 50 } } }, longFramesOverlappingContentRead: 1,
  contentSize: { atState4: { size: { serverObjects: 5, sceneObjects: 50, landblockModelsPlaced: 600 } }, atState0: { size: { serverObjects: server, sceneObjects: extra.scene ?? 3000, landblockModelsPlaced: 700, textures: extra.textures ?? 500, geometries: 400, programs: 60 } } },
  warmTimelineSummary: warmTimelineSummary(tlRecs, 400), firstDrawUploads: { totals: { frames: 4, textures: 3, geometries: 4, netTextures: 1, netGeometries: 4, renderMs: 10 } } });
const m1 = loginHitchMeasures(lh(100, 300));
eq('loginHitchMeasures: content, outcome and cost keys', [m1['content.serverObjects@state0'], m1['content.warmStart.drawables'], m1['outcome.textures@state0'], 'content.textures@state0' in m1, m1.worstLoafMs, m1['warm.coveredMs'], m1['warm.coveredUnattributedMs'], m1['warm.covered.queueVariants'], m1['warm.breakdown.variantFor'], m1['warm.startDelayAfterState4Ms'], m1['warm.earliestStartDelayAfterState4Ms'], m1['firstDraw.renderMsPerFrame'], m1['firstDraw.netTextures'], m1['longFrames.overlappingContentRead']], [100, 900, 500, false, 300, 490, 5.5, 6, 2, 600, 600, 2.5, 1, 1]);
eq('loginHitchMeasures: an old file (no timeline, no content) gives nulls, never zeros', [loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts', worstLoafMs: 5 })['content.serverObjects@state0'], loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts' })['warm.coveredMs'], loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts' })['warm.breakdown.variantFor']], [null, null, null]);
const req = { 'content.serverObjects@state4': 5, 'content.sceneObjects@state4': 50, 'content.landblockModelsPlaced@state4': 600 };
const R = (m: Record<string, number | null>) => ({ ...req, ...m });
eq('worstVisibleExcludingReads: visible (world both sides) frames only, skipping ones overlapping a content read', worstVisibleExcludingReads([{ dur: 400, shows: { before: 'world', after: 'world' }, contentRead: true }, { dur: 300, shows: { before: 'world', after: 'world' } }, { dur: 900, shows: { before: 'tunnel', after: 'world' } }, { dur: 250, shows: { before: 'world', after: 'world' }, contentRead: false }]), 300);
eq('loginHitchMeasures: worstVisibleLoafMsExcludingReadFrames next to loaf.visible.worstMs', ((m) => [m['loaf.visible.worstMs'], m['loaf.visible.worstMsExcludingReadFrames']])(loginHitchMeasures({ ...lh(100, 300), worstVisibleLoafMsExcludingReadFrames: 120 })), [300, 120]);
eq('median: odd, even, empty', [median([3, 1, 2]), median([4, 1, 3, 2]), median([])], [2, 2.5, null]);
const same = compareRuns([loginHitchMeasures(lh(100, 300)), loginHitchMeasures(lh(104, 320))], [loginHitchMeasures(lh(98, 200)), loginHitchMeasures(lh(101, 220))]);
eq('compareRuns: every run within 10% -> comparable, medians and delta', [same.comparable, same.reason, same.warnings, same.rows.find((r) => r.measure === 'worstLoafMs')!.a, same.rows.find((r) => r.measure === 'worstLoafMs')!.b, same.rows.find((r) => r.measure === 'worstLoafMs')!.delta], [true, null, [], 310, 210, 100]);
eq('compareRuns: rows ordered content, then outcome, then cost', ((k) => k.join('') === [...k].sort((x, y) => ['content', 'outcome', 'cost'].indexOf(x) - ['content', 'outcome', 'cost'].indexOf(y)).join('') && k[0] === 'content' && k.includes('outcome'))(same.rows.map((r) => r.kind)), true);
const differ = compareRuns([loginHitchMeasures(lh(3333, 300))], [loginHitchMeasures(lh(796, 200))]);
eq('compareRuns: content differs > 10% -> "content differs, not comparable", naming the measure', [differ.comparable, /^content differs, not comparable/.test(differ.reason ?? ''), /content\.serverObjects@state0 ranges 796\.\.3333/.test(differ.reason ?? '')], [false, true, true]);
eq('compareRuns F5a: a bad pair hidden by the medians (100 and 5000 vs 2500 and 2600) is not comparable', compareRuns([R({ 'content.s': 100 }), R({ 'content.s': 5000 })], [R({ 'content.s': 2500 }), R({ 'content.s': 2600 })]).comparable, false);
eq('compareRuns F5a: a spread WITHIN one side alone also refuses', compareRuns([R({ 'content.s': 100 }), R({ 'content.s': 150 })], [R({ 'content.s': 120 }), R({ 'content.s': 125 })]).comparable, false);
eq('compareRuns: the 10% denominator is the larger value (A=90 B=100 comparable both ways; 89 not)', [compareRuns([R({ 'content.x': 90 })], [R({ 'content.x': 100 })]).comparable, compareRuns([R({ 'content.x': 100 })], [R({ 'content.x': 90 })]).comparable, compareRuns([R({ 'content.x': 89 })], [R({ 'content.x': 100 })]).comparable], [true, true, false]);
eq('compareRuns F5b: unequal run counts warn with n (and still compare)', ((c) => [c.comparable, c.warnings])(compareRuns([R({ 'content.x': 100 }), R({ 'content.x': 100 })], [R({ 'content.x': 100 })])), [true, ['unequal run counts: n=2 vs n=1']]);
eq('compareRuns F5c: a content row present in some runs of a side and absent in others is not comparable', [compareRuns([R({ 'content.x': 1 }), R({ 'content.x': null })], [R({ 'content.x': 1 })]).comparable, compareRuns([R({ 'content.x': 1 })], [R({ 'content.x': 1 }), R({})]).comparable], [false, false]);
eq('compareRuns: a warmStart row absent from EVERY run of one side is excluded from the gate, named by side', ((c) => [c.comparable, c.excluded, c.rows.find((r) => r.measure === 'content.warmStart.y')!.excludedBy])(compareRuns([R({ 'content.x': 1, 'content.warmStart.y': 5 })], [R({ 'content.x': 1, 'content.warmStart.y': null })], 0.1, ['cost', 'base'])), [true, ['content.warmStart.y: not measured by base (excluded from the content gate)'], 'base']);
eq('compareRuns G1: any OTHER content row absent from every run of one side is not comparable (only warmStart rows may be excluded)', ((c) => [c.comparable, c.excluded])(compareRuns([R({ 'content.x': 1, 'content.y': 5 })], [R({ 'content.x': 1, 'content.y': null })], 0.1, ['cost', 'base'])), [false, []]);
{
  const ws0 = warmTimelineSummary(tlRecs, 400);
  const noState0 = { ...lh(100, 200), contentSize: { atState4: { size: { serverObjects: 5, sceneObjects: 50, landblockModelsPlaced: 600 } }, atState0: null } };
  const g1a = compareRuns([loginHitchMeasures({ ...lh(100, 300), warmTimelineSummary: ws0 })], [loginHitchMeasures(noState0)], 0.1, ['cost', 'base']);
  eq('compareRuns G1 (reviewer case 1): a side whose state-0 sample never fired is not comparable on state-4 rows alone', [g1a.comparable, /content\.serverObjects@state0 measured in 1\/1 vs 0\/1 runs/.test(g1a.reason ?? '')], [false, true]);
}
eq('compareRuns G3: zero runs on a side is not comparable', [compareRuns([], [R({})]).comparable, /no runs on A/.test(compareRuns([], [R({})]).reason ?? ''), compareRuns([R({})], []).comparable], [false, true, false]);
eq('compareRuns G3: a content difference under 5 objects is snapshot noise (3 vs 4, 25% apart), 5 or more past 10% is not', [compareRuns([R({ 'content.x': 3 })], [R({ 'content.x': 4 })]).comparable, compareRuns([R({ 'content.x': 10 })], [R({ 'content.x': 15 })]).comparable, compareRuns([R({ 'content.x': 10 })], [R({ 'content.x': 14 })]).comparable], [true, false, true]);
eq('compareRuns: the state-4 contentSize rows are never excluded: one side lacking them is not comparable', [compareRuns([R({})], [{ 'content.serverObjects@state4': 5, 'content.sceneObjects@state4': 50 }]).comparable, /landblockModelsPlaced@state4/.test(compareRuns([R({})], [{ 'content.serverObjects@state4': 5, 'content.sceneObjects@state4': 50 }]).reason ?? ''), compareRuns([R({})], [{ 'content.serverObjects@state4': 5, 'content.sceneObjects@state4': 50 }]).excluded], [false, true, []]);
eq('compareRuns: a state-4 contentSize row missing from one run of a side is not comparable', compareRuns([R({}), { ...req, 'content.sceneObjects@state4': null }], [R({}), R({})]).comparable, false);
{
  const ws = warmTimelineSummary(tlRecs, 400);
  const costRun = (server: number) => loginHitchMeasures({ ...lh(server, 300), warmTimelineSummary: ws });
  const baseRun = (server: number) => loginHitchMeasures({ ...lh(server, 200), warmTimelineSummary: null });
  const both = compareRuns([costRun(100), costRun(101)], [baseRun(99), baseRun(100)], 0.1, ['cost', 'base']);
  eq('cost/base: warm-start rows in every cost run and no base run -> comparable when contentSize agrees, exclusions listed', [both.comparable, both.excluded], [true, ['content.warmStart.drawables: not measured by base (excluded from the content gate)', 'content.warmStart.materials: not measured by base (excluded from the content gate)', 'content.warmStart.textures: not measured by base (excluded from the content gate)']]);
  const partial = compareRuns([costRun(100), costRun(101)], [loginHitchMeasures({ ...lh(99, 200), warmTimelineSummary: ws }), baseRun(100)], 0.1, ['cost', 'base']);
  eq('cost/base: base has the warm-start rows in one of two runs -> not comparable (a run failed to measure them)', [partial.comparable, /content\.warmStart\.drawables measured in 2\/2 vs 1\/2 runs/.test(partial.reason ?? '')], [false, true]);
  const noSize = compareRuns([loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts', worstLoafMs: 1, warmTimelineSummary: ws })], [loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts', worstLoafMs: 2 })], 0.1, ['cost', 'base']);
  eq('cost/base: both sides missing contentSize -> not comparable', [noSize.comparable, /^content differs, not comparable \(contentSize serverObjects@state4, sceneObjects@state4, landblockModelsPlaced@state4/.test(noSize.reason ?? '')], [false, true]);
}
eq('compareRuns F5d: outcomes (textures / geometries / programs at state 0) differing 50% do not gate', compareRuns([loginHitchMeasures(lh(100, 300, { textures: 2000 }))], [loginHitchMeasures(lh(100, 300, { textures: 1000 }))]).comparable, true);
eq('compareRuns F5d: but sceneObjects is content and does gate', compareRuns([loginHitchMeasures(lh(100, 300, { scene: 4000 }))], [loginHitchMeasures(lh(100, 300, { scene: 3000 }))]).comparable, false);
eq('compareRuns: no content measured -> not comparable', [compareRuns([{ worst: 1 }], [{ worst: 2 }]).comparable, compareRuns([{ 'content.x': null }], [{ 'content.x': null }]).comparable], [false, false]);
const hp = (at0: Record<string, number> | null, after: Record<string, number>) => ({ arrive: [{ stop: 'holtburg', stateDurationsMs: { '4': 1800 }, contentSize: { atState4: { size: { serverObjects: 7, sceneObjects: 90, landblockModelsPlaced: 4 } }, atState0: at0 ? { size: at0 } : null, after }, warmTimelineSummary: sum }, { stop: 'holtburg', stateDurationsMs: { '4': 900 }, contentSize: { atState4: { size: { serverObjects: 6, sceneObjects: 80, landblockModelsPlaced: 4 } }, atState0: null, after: { serverObjects: 60 } }, warmTimelineSummary: null }] });
const hm = hitchArriveMeasures(hp({ serverObjects: 70, sceneObjects: 900 }, { serverObjects: 75 }));
eq('hitchArriveMeasures: per stop (repeat stops numbered), the content source in the key', [hm['content.holtburg.serverObjects@state0'], hm['holtburg.state4Ms'], hm['holtburg.warm.coveredMs'], hm['holtburg.warm.covered.queueVariants'], hm['content.holtburg#2.serverObjects@after'], hm['holtburg#2.warm.coveredMs'], 'content.holtburg.serverObjects@after' in hm], [70, 1800, 478, 6, 60, null, false]);
eq('compareRuns G1 (reviewer case 2): a hitch stop ending @state0 9000 on one side and @after 2000 on the other refuses (never paired, never excluded)', ((c) => [c.comparable, c.excluded, /content\.holtburg\.serverObjects@state0 measured in 1\/1 vs 0\/1 runs/.test(c.reason ?? ''), /content\.holtburg\.serverObjects@after measured in 0\/1 vs 1\/1 runs/.test(c.reason ?? '')])(compareRuns([hitchArriveMeasures(hp({ serverObjects: 9000, sceneObjects: 900, landblockModelsPlaced: 5 }, { serverObjects: 9000 }))], [hitchArriveMeasures(hp(null, { serverObjects: 2000, sceneObjects: 900, landblockModelsPlaced: 5 }))])), [false, [], true, true]);
eq('compareRuns: the same hitch stop source on both sides compares normally', compareRuns([hitchArriveMeasures(hp({ serverObjects: 70, sceneObjects: 900, landblockModelsPlaced: 5 }, { serverObjects: 70 }))], [hitchArriveMeasures(hp({ serverObjects: 71, sceneObjects: 905, landblockModelsPlaced: 5 }, { serverObjects: 71 }))]).comparable, true);
eq('hitchArriveMeasures: the state-4 contentSize per stop', [hm['content.holtburg.landblockModelsPlaced@state4'], hm['content.holtburg#2.sceneObjects@state4']], [4, 80]);
eq('resultMeasures: kind by file shape', [resultMeasures(lh(1, 1))?.kind, resultMeasures(hp(null, {}))?.kind, resultMeasures({ summaries: [] })], ['login-hitch', 'hitch', null]);
eq('parseSides: NAME= starts a side; following files join it', parseSides(['cost=a.json', 'b.json', 'base=c.json', 'd.json']), [{ name: 'cost', files: ['a.json', 'b.json'] }, { name: 'base', files: ['c.json', 'd.json'] }]);
const fakeDir = (d: string) => (d === 'verification/perf' ? ['login-hitch-2-cost-x.json', 'login-hitch-1-cost-x.json', 'login-hitch-1-base-x.json', 'other.txt'] : []);
eq('expandGlob: * and ? in the file name, sorted; a plain path passes through; no match is empty', [expandGlob('verification/perf/login-hitch-*-cost-?.json', fakeDir), expandGlob('a/b.json', fakeDir), expandGlob('verification/perf/*.csv', fakeDir), expandGlob('verification/perf/login-hitch-1.base-x.json', fakeDir)], [['verification/perf/login-hitch-1-cost-x.json', 'verification/perf/login-hitch-2-cost-x.json'], ['a/b.json'], [], ['verification/perf/login-hitch-1.base-x.json']]);
eq('expandGlob: a dot in the pattern is literal; a wildcard in a directory part throws', [expandGlob('verification/perf/login-hitch-2.cost-x.*', fakeDir).length, (() => { try { expandGlob('verif*/x.json', fakeDir); return 'no throw'; } catch { return 'throws'; } })()], [0, 'throws']);
eq('tagError: undefined ok, safe tag ok, path or space refused', [tagError(undefined), tagError('cost-1'), tagError('../x') !== null, tagError('a b') !== null, tagError('') !== null], [null, null, true, true, true]);
eq('tagArg: a following flag is never taken as the tag; a missing value is an error', [tagArg(['--tag', 'cost-1', '--secs', '10']), tagArg(['--tag', '--secs', '10']).error !== undefined, tagArg(['--tag']).error !== undefined, tagArg(['--secs', '10']), tagArg(['--tag', 'a/b']).error !== undefined], [{ tag: 'cost-1' }, true, true, {}, true]);
// --- verify3 follow-ups: state-4 durations beside content, state-0-only note, per-stop first-draw, tags, --restore-loc ---
eq('firstStateDurationMs: the first run of the state; null when never entered or still open', [firstStateDurationMs([{ t: 0, st: 0 }, { t: 100, st: 4 }, { t: 2300, st: 5 }, { t: 2400, st: 4 }, { t: 2500, st: 0 }], 4), firstStateDurationMs([{ t: 0, st: 0 }], 4), firstStateDurationMs([{ t: 0, st: 4 }], 4)], [2200, null, null]);
eq('loginHitchMeasures: state4Ms from the state sequence', loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts', stateSequence: [{ t: 10, st: 3 }, { t: 20, st: 4 }, { t: 3020, st: 5 }] }).state4Ms, 3000);
eq('firstDrawInWindow: totals over the frames in the window only; null passes through', [firstDrawInWindow({ frames: [{ t: 5, textures: 9, geometries: 9, renderMs: 9 }, { t: 10, textures: 2, geometries: 1, netTextures: -1, netGeometries: 1, renderMs: 4.25 }, { t: 20, textures: 3, geometries: 0, renderMs: 1 }] }, 10, 20), firstDrawInWindow(null, 0, 1)], [{ frames: 2, textures: 5, geometries: 1, netTextures: 2, netGeometries: 1, renderMs: 5.3 }, null]);
eq('state4RowFor: a hitch stop row maps to <stop>.state4Ms, a login row to state4Ms', [state4RowFor('content.arwic.serverObjects@state0'), state4RowFor('content.arwic#2.sceneObjects@after'), state4RowFor('content.serverObjects@state0'), state4RowFor('content.warmStart.drawables')], ['arwic.state4Ms', 'arwic#2.state4Ms', 'state4Ms', 'state4Ms']);
{
  const stop = (server0: number, s4: number) => hitchArriveMeasures({ arrive: [{ stop: 'arwic', stateDurationsMs: { '4': s4 }, contentSize: { atState4: { size: { serverObjects: 80, sceneObjects: 900, landblockModelsPlaced: 40 } }, atState0: { size: { serverObjects: server0, sceneObjects: 1200, landblockModelsPlaced: 40 } } }, warmTimelineSummary: null, firstDrawUploads: { frames: 3, textures: 7, geometries: 2, netTextures: 7, netGeometries: 2, renderMs: 12 }, longFramesOverlappingContentRead: 1 }] });
  const refused = compareRuns([stop(129, 5600), stop(129, 6100)], [stop(89, 2300), stop(121, 3100)], 0.1, ['cost', 'base']);
  const note = state0OnlyNote(refused, ['cost', 'base']);
  eq('state0OnlyNote: a refusal on state-0 rows only (state-4 rows agree) says so and names the state-4 durations; the gate still refuses', [refused.comparable, refused.problemRows, /refused on state-0 rows only/.test(note ?? ''), /arwic\.state4Ms cost \[5600 6100\] base \[2300 3100\]/.test(note ?? '')], [false, ['content.arwic.serverObjects@state0'], true, true]);
  const s4differs = compareRuns([{ ...stop(129, 5600), 'content.arwic.serverObjects@state4': 120 }], [stop(89, 2300)]);
  eq('state0OnlyNote: no note when a non-state-0 row also refused, or when comparable', [state0OnlyNote(s4differs), state0OnlyNote(compareRuns([stop(100, 3000)], [stop(101, 3000)]))], [null, null]);
  const m = stop(100, 3000);
  eq('hitchArriveMeasures: per-stop firstDraw and long frames overlapping a content read', [m['arwic.firstDraw.frames'], m['arwic.firstDraw.textures'], m['arwic.firstDraw.renderMs'], m['arwic.longFrames.overlappingContentRead']], [3, 7, 12, 1]);
}
eq('fileTag: the tag in a result file name, "" untagged, null for other names', [fileTag('verification/perf/hitch-2026-12-01T01-02-03-456Z-cost-t4.json'), fileTag('C:\\perf\\login-hitch-2026-12-01T01-02-03-456Z-discard-cost-t4.json'), fileTag('perf-2026-12-01T01-02-03-456Z.json'), fileTag('notes.json')], ['cost-t4', 'discard-cost-t4', '', null]);
eq('mixedTags: one tag -> null; a discard- run caught by the glob -> both tags named', [mixedTags(['hitch-2026-12-01T01-02-03-456Z-cost-t4.json', 'hitch-2026-12-01T01-09-03-456Z-cost-t4.json']), mixedTags(['hitch-2026-12-01T01-02-03-456Z-cost-t4.json', 'hitch-2026-12-01T01-09-03-456Z-discard-cost-t4.json'])?.map((x) => x.tag)], [null, ['cost-t4', 'discard-cost-t4']]);
eq('restoreLocArg: the @teleloc argument form; refuses a flag or a malformed value; absent -> {}', [restoreLocArg(['--restore-loc', '0xA9B3001D [84 100.6 103] 0 0 0 1']), restoreLocArg(['--restore-loc', '--tag']).error !== undefined, restoreLocArg(['--restore-loc', '0xA9B3001D 84 100 103']).error !== undefined, restoreLocArg(['--restore-loc', '0xA9B3001D [84 100.6 103] 0 0 0 1; @smite all']).error !== undefined, restoreLocArg([])], [{ loc: '0xA9B3001D [84 100.6 103] 0 0 0 1' }, true, true, true, {}]);
// --- page script assembly: EVALUATE each tool's scripts in a stub window and check every recorder installed (verify3 bug) ---
function stubWindow() {
  const raf: Array<(t: number) => void> = [];
  const observed: string[] = [];
  class PerformanceObserver { constructor(_cb: unknown) {} observe(o: { type: string }) { observed.push(o.type); } }
  const win: Record<string, unknown> = {};
  const ctx = { window: win, requestAnimationFrame: (f: (t: number) => void) => { raf.push(f); return raf.length; }, PerformanceObserver, performance: { now: () => 0 } };
  return { win, raf, observed, ctx };
}
{
  const st = stubWindow();
  let err: string | null = null;
  try { runInNewContext(loginHitchInitScript(), st.ctx); } catch (e) { err = (e as Error).message; }
  eq('login-hitch init script: evaluates without throwing', err, null);
  eq('login-hitch init script: every recorder installed (long-frame observers, portal state, content size)', [st.observed.sort(), Array.isArray(st.win.__loaf), Array.isArray(st.win.__lt), st.win.__frRec, Array.isArray(st.win.__fr), st.win.__csRec, Array.isArray(st.win.__cs), st.raf.length], [['long-animation-frame', 'longtask'], true, true, true, true, true, true, 2]);
  let tickErr: string | null = null;
  try { for (const f of st.raf.splice(0)) f(16); for (const f of st.raf.splice(0)) f(33); } catch (e) { tickErr = (e as Error).message; }
  eq('login-hitch init script: the recorders survive two frames with no game UI yet', [tickErr, (st.win.__fr as unknown[]).length], [null, 1]);
}
{
  const st = stubWindow();
  const errs: string[] = [];
  for (const js of HITCH_PROBE_PAGE_SCRIPTS) { try { runInNewContext(js, st.ctx); } catch (e) { errs.push((e as Error).message); } }
  eq('hitch-probe page scripts: each evaluates, and both recorders installed', [errs, st.win.__frRec, st.win.__csRec, st.raf.length], [[], true, true, 2]);
}
eq('joinScripts: two IIFEs joined never call each other (the second still runs)', ((st) => { runInNewContext(joinScripts('(() => { window.a = 1; })()', '(() => { window.b = 2; })()'), st.ctx); return [st.win.a, st.win.b]; })(stubWindow()), [1, 2]);
// Session guard (PERF.p1-tools-session-end): the exact strings the client logs (packages/renderer/src/main.ts), then the classification.
eq('session events: the client lines map to their kinds', [
  sessionEventKind('[AC] Sent LoginComplete (teleport animation finished)'),
  sessionEventKind('[AC] World state torn down'),
  sessionEventKind('[AC:NET] Session ended (server_silent) - connection diagnostics: {}'),
  sessionEventKind('[AC:NET] Session ended (socket_closed 1006) - connection diagnostics: {}'),
  sessionEventKind('[AC] AccountBoot: Your account has been booted'),
  sessionEventKind('[AC:NET] No server data for 12 s (server_silent) - connection diagnostics: {}'),
], ['login-complete', 'world-torn-down', 'session-ended', 'session-ended', 'account-boot', 'no-server-data']);
eq('session events: unrelated lines are not events', [sessionEventKind('[AC] Gameplay UI up (at the game start)'), sessionEventKind('Sent LoginComplete'), sessionEventKind('[hitch-probe] World state torn down')], [null, null, null]);
{
  const W = { startWallMs: 10_000, endWallMs: 100_000 };
  const ev = (wallMs: number, kind: SessionEvent['kind'], text: string = kind): SessionEvent => ({ wallMs, t: null, kind, text });
  // The default-on check 1 run (2026-12-01): LoginComplete at login, a takeover tears the world down 6 s into the first arrive.
  eq('classifySession: a clean run (LoginCompletes and a no-server-data warning only) is valid', classifySession([ev(5_000, 'login-complete'), ev(20_000, 'login-complete'), ev(30_000, 'no-server-data'), ev(60_000, 'login-complete')], W), null);
  const mid = classifySession([ev(5_000, 'login-complete'), ev(45_772, 'world-torn-down', '[AC] World state torn down')], W);
  eq('classifySession: a teardown mid-arrive -> invalid, naming the kind and when', [mid !== null, /^world-torn-down at \+35\.8 s into the measurement/.test(mid?.reason ?? '')], [true, true]);
  eq('classifySession: a session end or account boot inside the window -> invalid', [classifySession([ev(50_000, 'session-ended')], W)?.reason.startsWith('session-ended'), classifySession([ev(50_000, 'account-boot')], W)?.reason.startsWith('account-boot')], [true, true]);
  eq('classifySession: a LoginComplete timeout -> invalid, naming the command', classifySession([ev(5_000, 'login-complete')], W, ['@telepoi Cragstone']), { reason: 'LoginComplete wait timed out after @telepoi Cragstone' });
  eq('classifySession: a teardown after the last sample (browser close, --restore-loc) is still valid', classifySession([ev(100_001, 'world-torn-down'), ev(130_000, 'session-ended')], W), null);
  eq('classifySession: a teardown before the window (a login retry) is still valid', classifySession([ev(9_999, 'world-torn-down'), ev(12_000, 'login-complete')], W), null);
  eq('classifySession: the window edges count (inclusive)', [classifySession([ev(10_000, 'world-torn-down')], W) !== null, classifySession([ev(100_000, 'world-torn-down')], W) !== null], [true, true]);
  eq('classifySession: the first fatal event is the reason, timeouts or not', classifySession([ev(70_000, 'session-ended'), ev(40_000, 'world-torn-down')], W, ['@telepoi Arwic'])?.reason.startsWith('world-torn-down at +30.0 s'), true);
}
eq('invalidReasonOf: marked, unmarked, null, empty reason', [invalidReasonOf({ invalid: { reason: 'x' } }), invalidReasonOf({}), invalidReasonOf({ invalid: null }), invalidReasonOf({ invalid: {} })], ['x', null, null, 'invalid (no reason given)']);
eq('invalidReasonOf: false is unmarked; true, a string, a number are marks with no reason', [invalidReasonOf({ invalid: false }), invalidReasonOf({ invalid: true }), invalidReasonOf({ invalid: 'torn down' }), invalidReasonOf({ invalid: 1 })], [null, 'invalid (no reason given)', 'invalid (no reason given)', 'invalid (no reason given)']);
{
  // The client's own lines carry an em dash (written from code so this file stays ASCII).
  const D = String.fromCharCode(0x2014);
  eq('session events: the real em-dash client lines map to their kinds', [
    sessionEventKind(`[AC:NET] Session ended (server_silent) ${D} connection diagnostics: {"rtt":12}`),
    sessionEventKind(`[AC:NET] Session ended (socket_closed 1006) ${D} connection diagnostics: {}`),
    sessionEventKind(`[AC:NET] No server data for 15 s (server_silent) ${D} connection diagnostics: {}`),
  ], ['session-ended', 'session-ended', 'no-server-data']);
}
{
  // perf-login-hitch / hitch-probe: the window ends when the CPU profile stops, not after the dump reads.
  const ev = (wallMs: number, kind: SessionEvent['kind']): SessionEvent => ({ wallMs, t: null, kind, text: kind });
  const w = measureWindowOf({ startWall: 10_000, profilerStopWall: 100_000, readsDoneWall: 104_000 });
  eq('measureWindowOf: start to the profiler stop', w, { startWallMs: 10_000, endWallMs: 100_000 });
  eq('classifySession: a teardown during the dump reads (after the profiler stopped) is still valid', classifySession([ev(102_000, 'world-torn-down')], w), null);
  eq('classifySession: a teardown just before the profiler stopped is invalid (control)', classifySession([ev(99_999, 'world-torn-down')], w) !== null, true);
  // settleTeleport's wait: stop at once on a fatal event, done on LoginComplete, events from before the command ignored.
  eq('teleportWaitState: nothing since the command -> waiting; an older LoginComplete does not count', [teleportWaitState([], 50), teleportWaitState([ev(40, 'login-complete')], 50)], ['waiting', 'waiting']);
  eq('teleportWaitState: LoginComplete since the command -> done', teleportWaitState([ev(60, 'login-complete')], 50), 'done');
  eq('teleportWaitState: a teardown, session end or boot since the command -> fatal (even with a LoginComplete)', [teleportWaitState([ev(60, 'world-torn-down')], 50), teleportWaitState([ev(60, 'session-ended')], 50), teleportWaitState([ev(55, 'login-complete'), ev(60, 'account-boot')], 50)], ['fatal', 'fatal', 'fatal']);
  eq('teleportWaitState: a no-server-data warning alone keeps waiting', teleportWaitState([ev(60, 'no-server-data')], 50), 'waiting');
  eq('firstFatalSince: the first fatal event at or after the mark, or null', [firstFatalSince([ev(5, 'world-torn-down'), ev(60, 'session-ended')], 50)?.kind, firstFatalSince([ev(5, 'world-torn-down')], 50)], ['session-ended', null]);
}
eq('pageTimeOf: page ms on the final document; null for an earlier document (negative) or no origin', [pageTimeOf(1_500.4, 1_000), pageTimeOf(900, 1_000), pageTimeOf(1_000, 1_000), pageTimeOf(1_500, null)], [500, null, 0, null]);
eq('INVALID_RUN_EXIT is distinct from the usage error (2) and a crash (1)', [INVALID_RUN_EXIT !== 1, INVALID_RUN_EXIT !== 2, INVALID_RUN_EXIT], [true, true, 4]);
// perf-compare end to end (F4): a glob glued to NAME=, a pattern matching nothing, an unparseable file. Exit codes 0 / 3 / 2.
{
  const d = mkdtempSync(join(tmpdir(), 'perf-compare-selftest-'));
  try {
    for (const [n, server] of [['c1', 100], ['c2', 104], ['b1', 98], ['b2', 101], ['x1', 3333]] as const) writeFileSync(join(d, `login-hitch-${n}.json`), JSON.stringify(lh(server, 300)));
    writeFileSync(join(d, 'login-hitch-bad.json'), '{ not json');
    const run = (...a: string[]) => spawnSync(process.execPath, [...process.execArgv, 'tools/perf-compare.ts', ...a], { encoding: 'utf8' });
    const ok = run(`cost=${d}/login-hitch-c*.json`, `base=${d}/login-hitch-b?.json`);
    eq('perf-compare: globs glued to NAME= are expanded by the tool; comparable -> exit 0, n per side printed', [ok.status, /cost \(n=2\)/.test(ok.stdout), /base \(n=2\)/.test(ok.stdout)], [0, true, true]);
    const differs = run(`cost=${d}/login-hitch-x1.json`, `base=${d}/login-hitch-b1.json`);
    eq('perf-compare: content differs -> exit 3 and the sentence', [differs.status, /content differs, not comparable/.test(differs.stdout)], [3, true]);
    writeFileSync(join(d, 'cb-cost.json'), JSON.stringify({ ...lh(100, 300), warmTimelineSummary: warmTimelineSummary(tlRecs, 400) }));
    writeFileSync(join(d, 'cb-base.json'), JSON.stringify({ ...lh(100, 200), warmTimelineSummary: null }));
    const cb = run(`cost=${d}/cb-cost.json`, `base=${d}/cb-base.json`);
    eq('perf-compare: cost with the timeline vs base without -> exit 0, the exclusion printed', [cb.status, /content\.warmStart\.drawables: not measured by base \(excluded from the content gate\)/.test(cb.stdout)], [0, true]);
    const self = run(`cost=${d}/login-hitch-b?.json`, `base=${d}/login-hitch-b?.json`);
    eq('perf-compare G3: the same files on both sides print a warning', [self.status, /WARNING: cost and base name the same files/.test(self.stdout)], [0, true]);
    writeFileSync(join(d, 'login-hitch-2026-12-01T01-02-03-456Z-cost-t4.json'), JSON.stringify(lh(100, 300)));
    writeFileSync(join(d, 'login-hitch-2026-12-01T01-09-03-456Z-discard-cost-t4.json'), JSON.stringify(lh(100, 300)));
    const tags = run(`cost=${d}/login-hitch-*-cost-t4.json`, `base=${d}/login-hitch-b1.json`);
    eq('perf-compare: a side whose glob caught a discard- run -> exit 2 naming both tags', [tags.status, /different tags/.test(tags.stderr), /'cost-t4'/.test(tags.stderr), /'discard-cost-t4'/.test(tags.stderr)], [2, true, true, true]);
    const none = run(`cost=${d}/nothing-*.json`, `base=${d}/login-hitch-b1.json`);
    eq('perf-compare: a pattern matching no file -> exit 2, one line', [none.status, /no file matches/.test(none.stderr), none.stderr.trim().split('\n').length], [2, true, 1]);
    writeFileSync(join(d, 'login-hitch-inv.json'), JSON.stringify({ ...lh(100, 300), invalid: { reason: 'world-torn-down at +6.0 s into the measurement' } }));
    const inv = run(`cost=${d}/login-hitch-c1.json`, `base=${d}/login-hitch-inv.json`);
    eq('perf-compare: a file marked invalid -> exit 2, one line naming the file and the reason', [inv.status, /login-hitch-inv\.json: marked invalid by its tool \(world-torn-down at \+6\.0 s/.test(inv.stderr), inv.stderr.trim().split('\n').length], [2, true, 1]);
    const invOk = run(`cost=${d}/login-hitch-c1.json`, `base=${d}/login-hitch-b1.json`);
    eq('perf-compare: the same pair without the invalid file still compares (control)', invOk.status, 0);
    const bad = run(`cost=${d}/login-hitch-bad.json`, `base=${d}/login-hitch-b1.json`);
    eq('perf-compare: an unparseable file -> exit 2, one line', [bad.status, /cannot read or parse/.test(bad.stderr), bad.stderr.trim().split('\n').length], [2, true, 1]);
  } finally { rmSync(d, { recursive: true, force: true }); }
}
// --- arrival gate (PERF.arrival-load PR 1): state-5 / settled samples, the arrival gate, --param ---
{
  // The recorder in a stub page: a fake game UI whose portal state we step, per frame.
  const st = stubWindow();
  let state: number | null = null;
  const world = { shownBlocks: 9, shownModels: 120 };
  const win = st.win as Record<string, unknown>;
  win.__ac = {
    gameUI: { get portalSpaceState() { return state; }, portalSpaceCovering: true, worldHiddenByPortalSpace: true },
    get contentSize() { return { serverObjects: 7, sceneObjects: 70, landblockModelsPlaced: 12, ...world }; },
    rendererWarmup: { phaseName: 'compiling' },
    arrival: { active: true, ringCount: 9, syncCount: 2, pendingCount: 1, flushFired: false, flushCount: 0, holdMs: null },
  };
  runInNewContext(CONTENT_SIZE_RECORDER_JS, st.ctx);
  const frame = (t: number, s: number | null) => { state = s; for (const f of st.raf.splice(0)) f(t); };
  frame(0, null); frame(16, 3); frame(1000, 4); frame(1016, 4); frame(6000, 5);
  (win.__ac as { rendererWarmup: { phaseName: string } }).rendererWarmup.phaseName = 'idle';
  frame(6016, 5); frame(7000, 0); frame(7016, 0); frame(7032, 0); frame(9999, 0); frame(10000, 0); frame(10016, 0);
  const cs = win.__cs as Array<{ t: number; st: number; which: string; warmPhase: string | null; size: Record<string, number> | null; arrival?: Record<string, number> | null }>;
  eq('recorder: state4-first, state5-first, state0-second and settled, once each, in order', cs.map((x) => x.which), ['state4-first', 'state5-first', 'state0-second', 'settled']);
  eq('recorder: the state-5 sample is the FIRST frame of state 5 and carries shownBlocks / shownModels and the warm phase then', [cs[1].t, cs[1].size?.shownBlocks, cs[1].size?.shownModels, cs[1].warmPhase], [6000, 9, 120, 'compiling']);
  eq('recorder: the settled sample is the first frame SETTLED_OFFSET_MS after state 0 began (not before)', [SETTLED_OFFSET_MS, cs[3].t, cs[3].st], [3000, 10000, 0]);
  eq('recorder: every sample carries window.__ac.arrival (as a copy)', [cs[1].arrival?.syncCount, cs[1].arrival === (win.__ac as { arrival: unknown }).arrival], [2, false]);
  frame(10032, 0);
  eq('recorder: no second settled sample in the same state 0', (win.__cs as unknown[]).length, 4);
}
{
  // A page with no window.__ac.arrival, and one whose getter throws: the sample is still taken, with arrival null.
  const run = (arrivalDef: PropertyDescriptor | null) => {
    const st = stubWindow();
    let state: number | null = null;
    const ac: Record<string, unknown> = {
      gameUI: { get portalSpaceState() { return state; }, portalSpaceCovering: true, worldHiddenByPortalSpace: true },
      get contentSize() { return { serverObjects: 7, sceneObjects: 70, landblockModelsPlaced: 12, shownBlocks: 9, shownModels: 120 }; },
      rendererWarmup: { phaseName: 'compiling' },
    };
    if (arrivalDef) Object.defineProperty(ac, 'arrival', arrivalDef);
    st.win.__ac = ac;
    runInNewContext(CONTENT_SIZE_RECORDER_JS, st.ctx);
    const frame = (t: number, s: number | null) => { state = s; for (const f of st.raf.splice(0)) f(t); };
    frame(0, null); frame(16, 4); frame(32, 5);
    return (st.win.__cs as Array<{ which: string; warmPhase: string | null; size: Record<string, number> | null; arrival: unknown }>).find((x) => x.which === 'state5-first');
  };
  const none = run(null);
  eq('recorder: a page with no window.__ac.arrival -> arrival null, size and warmPhase still present', [none?.arrival, none?.size?.shownBlocks, none?.warmPhase], [null, 9, 'compiling']);
  const throws = run({ get() { throw new Error('boom'); }, enumerable: true });
  eq('recorder: an arrival getter that throws -> arrival null, size and warmPhase still present', [throws?.arrival, throws?.size?.shownBlocks, throws?.warmPhase], [null, 9, 'compiling']);
  const nonObj = run({ value: 'x', enumerable: true });
  eq('recorder: a non-object arrival -> null', nonObj?.arrival, null);
}
{
  const cs: ContentSizeSample[] = [
    { t: 100, st: 4, which: 'state4-first', size: { serverObjects: 10 } }, { t: 200, st: 5, which: 'state5-first', size: { shownBlocks: 9 } },
    { t: 300, st: 0, which: 'state0-second', size: { serverObjects: 40 } }, { t: 900, st: 0, which: 'settled', size: { serverObjects: 60 } },
  ];
  const w = contentSizeInWindow(cs, 0, 1000);
  eq('contentSizeInWindow: atState5 and settled are their own rows; atState0 stays the second frame of state 0', [w?.atState5?.t, w?.settled?.t, w?.atState0?.t], [200, 900, 300]);
  eq('contentSizeInWindow: a window with no state-5 / settled sample gives null for them', [contentSizeInWindow(cs.slice(0, 1), 0, 1000)?.atState5, contentSizeInWindow(cs.slice(0, 1), 0, 1000)?.settled], [null, null]);
}
{
  // A login-hitch result with the arrival rows. s4 = the state-4 object counts, which a tunnel that runs a different length changes.
  const sz = (o: Record<string, number>) => ({ size: o });
  const arr = (o: { s4?: number; blocks?: number; models?: number; settledServer?: number; noSettled?: boolean; s3?: number; s4ms?: number; phase?: string; arrival?: Record<string, unknown> }) => ({
    tool: 'tools/perf-login-hitch.ts', worstLoafMs: 300, worstRafMs: 300,
    stateSequence: [{ t: 0, st: 3 }, { t: o.s3 ?? 1000, st: 4 }, { t: (o.s3 ?? 1000) + (o.s4ms ?? 5000), st: 5 }, { t: 9000, st: 0 }],
    contentSize: {
      atState4: sz({ serverObjects: o.s4 ?? 5, sceneObjects: 50, landblockModelsPlaced: 600 }),
      atState0: sz({ serverObjects: 100, sceneObjects: 3000, landblockModelsPlaced: 700, textures: 500, geometries: 400, programs: 60 }),
      atState5: { ...sz({ shownBlocks: o.blocks ?? 9, shownModels: o.models ?? 300, serverObjects: o.s4 ?? 5 }), warmPhase: o.phase ?? 'idle' },
      settled: o.noSettled ? null : sz({ serverObjects: o.settledServer ?? 120, sceneObjects: 3100, landblockModelsPlaced: 700, shownBlocks: 9, shownModels: 300 }),
    },
    ...(o.arrival ? { arrival: o.arrival } : {}),
  });
  const m = loginHitchMeasures(arr({ s3: 800, s4ms: 4400 }));
  eq('loginHitchMeasures: state5 and settled content rows', [m['content.shownBlocks@state5'], m['content.shownModels@state5'], m['content.serverObjects@state5'], m['content.serverObjects@settled'], m['content.sceneObjects@settled'], m['content.shownModels@settled']], [9, 300, 5, 120, 3100, 300]);
  eq('loginHitchMeasures: state3Ms, tunnelTotalMs (state 3 + state 4), warm.activeAtState5', [m.state3Ms, m.state4Ms, m.tunnelTotalMs, m['warm.activeAtState5'], loginHitchMeasures(arr({ phase: 'slicing' }))['warm.activeAtState5']], [800, 4400, 5200, 0, 1]);
  eq('loginHitchMeasures: arrival.* are null when the file has none', [m['arrival.holdMs'], m['arrival.flushFired'], m['arrival.syncCount'], m['arrival.ringCount'], m['arrival.continueDelayMs']], [null, null, null, null, null]);
  const rd = { active: true, ringCount: 9, syncCount: 2, pendingCount: 0, flushFired: true, flushCount: 3, holdMs: 4510, continueDelayMs: 1800 };
  const mr = loginHitchMeasures(arr({ arrival: rd }));
  eq('loginHitchMeasures: arrival.continueDelayMs is read, and CONTINUE\'s hold is holdMs - continueDelayMs', [mr['arrival.continueDelayMs'], (mr['arrival.holdMs'] as number) - (mr['arrival.continueDelayMs'] as number)], [1800, 2710]);
  eq('loginHitchMeasures: an arrival from a build before continueDelayMs gives null for it', loginHitchMeasures(arr({ arrival: { ...rd, continueDelayMs: undefined } }))['arrival.continueDelayMs'], null);
  eq('loginHitchMeasures: an arrival object (the controller\'s own names) yields arrival.flushFired = 1 and arrival.syncCount = N', [mr['arrival.flushFired'], mr['arrival.syncCount'], mr['arrival.active'], mr['arrival.ringCount'], mr['arrival.pendingCount'], mr['arrival.flushCount'], mr['arrival.holdMs']], [1, 2, 1, 9, 0, 3, 4510]);
  eq('loginHitchMeasures: flushFired false -> 0 (not null)', loginHitchMeasures(arr({ arrival: { ...rd, flushFired: false } }))['arrival.flushFired'], 0);
  const fromSample = loginHitchMeasures({ ...arr({}), contentSize: { ...arr({}).contentSize, atState5: { ...arr({}).contentSize.atState5, arrival: rd } } });
  eq('loginHitchMeasures: with no top-level arrival, the state-5 sample\'s reading is used', [fromSample['arrival.syncCount'], fromSample['arrival.flushFired']], [2, 1]);
  const hmA = hitchArriveMeasures({ arrive: [{ stop: 'arwic', stateDurationsMs: { '3': 700, '4': 4000 }, contentSize: { atState4: null, atState0: null, atState5: { size: { shownBlocks: 9 }, warmPhase: 'idle', arrival: rd }, settled: null } }] });
  eq('hitchArriveMeasures: per-stop arrival.* come from the state-5 sample', [hmA['arwic.arrival.syncCount'], hmA['arwic.arrival.flushFired'], hmA['arwic.arrival.holdMs']], [2, 1, 4510]);
  eq('loginHitchMeasures: an old file (no state-5 / settled sample) gives nulls', [loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts' })['content.shownBlocks@state5'], loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts' })['content.serverObjects@settled'], loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts' })['warm.activeAtState5'], loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts' }).tunnelTotalMs], [null, null, null, null]);
  const run = (o: Parameters<typeof arr>[0]) => loginHitchMeasures(arr(o));
  const gate = (a: ReturnType<typeof run>[], b: ReturnType<typeof run>[], g: CompareGate) => compareRuns(a, b, 0.1, ['cost', 'base'], g);
  // state 4 differs on purpose (a tunnel that ran longer: 400 objects vs 5), state 5 and settled agree.
  const moved = gate([run({ s4: 400 }), run({ s4: 402 })], [run({ s4: 5 }), run({ s4: 6 })], 'arrival');
  eq('arrival gate: passes when state5 / settled match and the state-4 rows differ (they are reported outcomes)', [moved.comparable, moved.rows.find((r) => r.measure === 'content.serverObjects@state4')?.kind, moved.rows.find((r) => r.measure === 'content.shownBlocks@state5')?.kind, moved.rows.find((r) => r.measure === 'content.serverObjects@settled')?.kind], [true, 'outcome', 'content', 'content']);
  const defMoved = gate([run({ s4: 400 })], [run({ s4: 5 })], 'default');
  eq('default gate unchanged: the same state-4 difference is not comparable', [defMoved.comparable, /serverObjects@state4/.test(defMoved.reason ?? '')], [false, true]);
  // The arrival.* readings are costs, never content: a run with the controller's readings compares with one without, and widely different readings never refuse.
  {
    const withR = { ...run({}), 'arrival.holdMs': 4500, 'arrival.flushFired': 1, 'arrival.syncCount': 2, 'arwic.arrival.holdMs': 4500 };
    const without = run({});
    const far = { ...run({}), 'arrival.holdMs': 100, 'arrival.flushFired': 0, 'arrival.syncCount': 9, 'arwic.arrival.holdMs': 100 };
    for (const g of ['default', 'arrival'] as const) {
      for (const [name, a, b] of [['one side has none', [withR], [{ ...without, 'arrival.holdMs': null, 'arrival.flushFired': null, 'arrival.syncCount': null }]], ['readings differ widely', [withR], [far]], ['one side lacks the keys entirely', [withR], [without]]] as const) {
        const c = gate([...a], [...b], g);
        const rows = c.rows.filter((r) => /(^|\.)arrival\./.test(r.measure));
        eq(`arrival.* rows stay ungated (${g} gate, ${name}): comparable, every row kind cost (the state-like release-frame flags: outcome)`, [c.comparable, rows.length > 0, rows.every((r) => r.kind === (/arrival\.(?:collisionFirst|terrainDeferred|terrainFlushFired|firstPumpSkipped)$/.test(r.measure) ? 'outcome' : 'cost'))], [true, true, true]);
      }
    }
  }
  const blocksDiffer = gate([run({ blocks: 4 })], [run({ blocks: 9 })], 'arrival');
  eq('arrival gate: fails when state5 shownBlocks differ, naming the row', [blocksDiffer.comparable, blocksDiffer.problemRows], [false, ['content.shownBlocks@state5']]);
  const modelsDiffer = gate([run({ models: 100 })], [run({ models: 300 })], 'arrival');
  eq('arrival gate: fails when state5 shownModels differ', [modelsDiffer.comparable, modelsDiffer.problemRows], [false, ['content.shownModels@state5']]);
  const settledDiffer = gate([run({ settledServer: 200 })], [run({ settledServer: 120 })], 'arrival');
  eq('arrival gate: fails when a settled row differs', [settledDiffer.comparable, settledDiffer.problemRows], [false, ['content.serverObjects@settled']]);
  const noSettled = gate([run({ noSettled: true })], [run({})], 'arrival');
  eq('arrival gate: a side with no settled sample is not comparable, saying which row', [noSettled.comparable, /serverObjects@settled/.test(noSettled.reason ?? ''), /^content differs, not comparable \(arrival gate:/.test(noSettled.reason ?? '')], [false, true, true]);
  const sameDef = gate([run({ blocks: 4, models: 10 })], [run({ blocks: 9, models: 300 })], 'default');
  eq('default gate unchanged: state5 / settled rows never gate (shown as outcomes)', [sameDef.comparable, sameDef.rows.find((r) => r.measure === 'content.shownBlocks@state5')?.kind], [true, 'outcome']);
  eq('ARRIVAL_GATE_ROW: shown rows at state 5 and every settled row, with or without a stop; not state 4 / state 0 / serverObjects@state5', [
    ['content.shownBlocks@state5', 'content.arwic.shownModels@state5', 'content.serverObjects@settled', 'content.arwic#2.sceneObjects@settled'].map((k) => ARRIVAL_GATE_ROW.test(k)),
    ['content.serverObjects@state4', 'content.serverObjects@state0', 'content.serverObjects@state5', 'content.warmStart.drawables'].map((k) => ARRIVAL_GATE_ROW.test(k)),
  ], [[true, true, true, true], [false, false, false, false]]);
  const hm = hitchArriveMeasures({ arrive: [{ stop: 'arwic', stateDurationsMs: { '3': 700, '4': 4000 }, contentSize: { atState4: sz({ serverObjects: 1, sceneObjects: 2, landblockModelsPlaced: 3 }), atState0: null, atState5: { ...sz({ shownBlocks: 9, shownModels: 50, serverObjects: 8 }), warmPhase: 'sweeping' }, settled: sz({ serverObjects: 90, sceneObjects: 800, landblockModelsPlaced: 40, shownBlocks: 9, shownModels: 50 }), after: { serverObjects: 91 } } }] });
  eq('hitchArriveMeasures: per-stop state5 / settled rows, state3Ms, tunnelTotalMs, warm.activeAtState5', [hm['content.arwic.shownBlocks@state5'], hm['content.arwic.serverObjects@settled'], hm['arwic.state3Ms'], hm['arwic.tunnelTotalMs'], hm['arwic.warm.activeAtState5'], hm['arwic.arrival.holdMs']], [9, 90, 700, 4700, 1, null]);
}
{
  const d = mkdtempSync(join(tmpdir(), 'perf-compare-arrival-selftest-'));
  try {
    const sz = (o: Record<string, number>) => ({ size: o });
    const file = (n: string, s4: number, blocks: number) => writeFileSync(join(d, `login-hitch-${n}.json`), JSON.stringify({ tool: 'tools/perf-login-hitch.ts', stateSequence: [], contentSize: { atState4: sz({ serverObjects: s4, sceneObjects: 50, landblockModelsPlaced: 600 }), atState0: sz({ serverObjects: 100, sceneObjects: 3000, landblockModelsPlaced: 700 }), atState5: sz({ shownBlocks: blocks, shownModels: 300, serverObjects: s4 }), settled: sz({ serverObjects: 120, sceneObjects: 3100, landblockModelsPlaced: 700, shownBlocks: blocks, shownModels: 300 }) } }));
    file('a1', 400, 9); file('a2', 402, 9); file('b1', 5, 9); file('b2', 6, 9); file('c1', 5, 4);
    const cli = (...a: string[]) => spawnSync(process.execPath, [...process.execArgv, 'tools/perf-compare.ts', ...a], { encoding: 'utf8' });
    const arrivalOk = cli(`cost=${d}/login-hitch-a?.json`, `base=${d}/login-hitch-b?.json`, '--gate', 'arrival');
    eq('perf-compare --gate arrival: state 4 differs, state 5 / settled match -> exit 0, the arrival gate named', [arrivalOk.status, /arrival gate/.test(arrivalOk.stdout)], [0, true]);
    const defaultRefuses = cli(`cost=${d}/login-hitch-a?.json`, `base=${d}/login-hitch-b?.json`);
    eq('perf-compare (no --gate): the same files are refused on the state-4 rows, exit 3', [defaultRefuses.status, /serverObjects@state4/.test(defaultRefuses.stdout)], [3, true]);
    const arrivalFail = cli(`cost=${d}/login-hitch-c1.json`, `base=${d}/login-hitch-b1.json`, '--gate', 'arrival');
    eq('perf-compare --gate arrival: state-5 shownBlocks differ -> exit 3', [arrivalFail.status, /shownBlocks@state5/.test(arrivalFail.stdout)], [3, true]);
    const badGate = cli(`cost=${d}/login-hitch-a1.json`, `base=${d}/login-hitch-b1.json`, '--gate', 'nope');
    eq('perf-compare --gate nope -> exit 2, one line', [badGate.status, badGate.stderr.trim().split('\n').length], [2, 1]);
    const gateFirst = cli('--gate', 'arrival', `cost=${d}/login-hitch-a?.json`, `base=${d}/login-hitch-b?.json`);
    eq('perf-compare: --gate may come first; its value is not taken for a file', gateFirst.status, 0);
  } finally { rmSync(d, { recursive: true, force: true }); }
}
{
  const base = { AC_BASE: 'http://localhost:3000/', AC_ACCOUNT: 'Perf7' } as NodeJS.ProcessEnv;
  const plain = gameUrl({ role: 'perf', env: base, platform: 'linux', params: [] });
  const withP = gameUrl({ role: 'perf', env: base, platform: 'linux', params: [['arrivalslice', '1'], ['x.y', 'a b']] });
  eq('gameUrl: --param pairs are appended after the tool URL, encoded; no params leaves the URL unchanged', [withP, plain], [`${plain}&arrivalslice=1&x.y=a%20b`, plain]);
  eq('gameUrl: a param already in an AC_URL is replaced, not duplicated', gameUrl({ env: { AC_URL: 'http://localhost:3000/?ace&account=a&arrivalslice=0&z=1' }, params: [['arrivalslice', '1']] }), 'http://localhost:3000/?ace&account=a&z=1&arrivalslice=1');
  eq('gameUrl: the account the lock sees is unchanged by params', accountOfUrl(withP), accountOfUrl(plain));
  eq('paramArgs: repeatable, in order; the value keeps any later =', paramArgs(['--gpu', '--param', 'a=1', '--tag', 't', '--param', 'b=c=d']), [['a', '1'], ['b', 'c=d']]);
  const bad = (a: string[]) => { try { paramArgs(a); return null; } catch (e) { return (e as Error).message; } };
  eq('paramArgs: no =, no value, an unsafe key and a protected key throw', [bad(['--param', 'abc']) !== null, bad(['--param']) !== null, bad(['--param', 'a&b=1']) !== null, /not allowed/.test(bad(['--param', 'account=x']) ?? ''), /not allowed/.test(bad(['--param', 'Bridge=ws://x']) ?? '')], [true, true, true, true, true]);
}
{
  // Review fix 1: a block COUNT short of the ring is a real difference (floor 1), object counts keep the floor of 5.
  const row = (b: number) => ({ 'content.shownBlocks@state5': b, 'content.shownModels@state5': 300, 'content.serverObjects@settled': 120, 'content.sceneObjects@settled': 3000, 'content.landblockModelsPlaced@settled': 700, 'content.shownBlocks@settled': b });
  const g = (c: number) => compareRuns([row(c)], [row(9)], 0.1, ['cost', 'base'], 'arrival');
  eq('arrival gate: shownBlocks 9 vs 8 -> not comparable, naming the state-5 row', [g(8).comparable, g(8).problemRows.includes('content.shownBlocks@state5')], [false, true]);
  eq('arrival gate: shownBlocks 9 vs 6 -> not comparable, naming the state-5 row', [g(6).comparable, g(6).problemRows.includes('content.shownBlocks@state5')], [false, true]);
  eq('arrival gate: shownBlocks 9 vs 9 -> comparable (control)', g(9).comparable, true);
  eq('absFloorOf: 1 for shownBlocks at state 5 / settled (with or without a stop), 5 for object rows', [absFloorOf('content.shownBlocks@state5'), absFloorOf('content.arwic.shownBlocks@settled'), absFloorOf('content.shownModels@state5'), absFloorOf('content.serverObjects@settled')], [1, 1, 5, 5]);
  const mo = compareRuns([{ ...row(9), 'content.serverObjects@settled': 124 }], [row(9)], 0.1, ['cost', 'base'], 'arrival');
  eq('arrival gate: an object row 4 apart (under the floor of 5) is still noise', mo.comparable, true);
}
{
  // Review fix 2: onSessionEvent after startGame across frames.
  eq('afterStartGame: frame 1 startGame 700 / onSessionEvent 880, frame 2 onSessionEvent 200 -> 380 (worst 200)', afterStartGame([{ start: 10, onSessionEventMs: 880, startGameMs: 700 }, { start: 20, onSessionEventMs: 200, startGameMs: 0 }]), { sum: 380, worst: 200, unknown: false });
  eq('afterStartGame: frames are walked in start order, not array order', afterStartGame([{ start: 20, onSessionEventMs: 200, startGameMs: 0 }, { start: 10, onSessionEventMs: 880, startGameMs: 700 }]).sum, 380);
  eq('afterStartGame: onSessionEvent before any startGame is unknown, not counted', afterStartGame([{ start: 5, onSessionEventMs: 150, startGameMs: 0 }, { start: 10, onSessionEventMs: 880, startGameMs: 700 }]), { sum: 180, worst: 180, unknown: true });
  eq('afterStartGame: no startGame at all -> sum 0, unknown', afterStartGame([{ start: 5, onSessionEventMs: 150, startGameMs: 0 }]), { sum: 0, worst: 0, unknown: true });
}
{
  const dir = mkdtempSync(join(tmpdir(), 'param-selftest-'));
  let bad;
  try {
    // A script file inside tools/ would be committed; a temp file importing by absolute path is not.
    writeFileSync(join(dir, 'p.ts'), `import { gameUrl } from '${join(process.cwd(), 'tools/lib/game-session.ts').replace(/\\/g, '/')}';\ngameUrl({ env: {}, platform: 'linux' });\n`);
    bad = spawnSync(process.execPath, [...process.execArgv, join(dir, 'p.ts'), '--param', 'account=x'], { encoding: 'utf8' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
  eq('a bad --param in a tool prints one line and exits 2 (no stack)', [bad.status, bad.stderr.trim().split('\n').length, /--param account is not allowed/.test(bad.stderr)], [2, 1, true]);
}
// --- arrivalWorstMs: covered OR edge frames touching the state-4 / state-5 window ---
{
  const seq = [{ t: 100, st: 0 }, { t: 1000, st: 4 }, { t: 3000, st: 5 }, { t: 3500, st: 6 }, { t: 4000, st: 0 }];
  const win = arrivalWindows(seq);
  eq('arrivalWindows: one window from the state-4 entry to the first non-4/5 entry', win, [{ start: 1000, end: 3500 }]);
  eq('arrivalWindows: a sequence that ends inside the cover has an open end', arrivalWindows([{ t: 5, st: 4 }])[0].end, Infinity);
  const frame = (start: number, dur: number, before: 'tunnel' | 'world' | 'unknown', after: 'tunnel' | 'world' | 'unknown') => ({ start, dur, shows: { before, after } });
  // Case A: the biggest frame starts 10 ms before the state-4 record (world before, tunnel after) = edge; the next is covered.
  const A = [frame(990, 1640, 'world', 'tunnel'), frame(2700, 920, 'tunnel', 'tunnel'), frame(300, 400, 'world', 'world')];
  const csA = coverSplit(A.map((f) => ({ dur: f.dur, shows: f.shows })));
  eq('arrivalWorstMs A: the edge frame straddling the state-4 start wins; covered.worstMs reports the next one', [arrivalWorstMs(A, win), csA.covered.worstMs, csA.edge.worstMs], [1640, 920, 1640]);
  // Case B: the largest frame is fully inside covered: both measures agree.
  const B = [frame(1500, 700, 'tunnel', 'tunnel'), frame(990, 200, 'world', 'tunnel')];
  eq('arrivalWorstMs B: a frame fully inside covered gives the same number as covered.worstMs', [arrivalWorstMs(B, win), coverSplit(B.map((f) => ({ dur: f.dur, shows: f.shows }))).covered.worstMs], [700, 700]);
  // Case C: a frame entirely in world before the tunnel is excluded, however large; so are unknown frames and edge frames outside the window.
  const C = [frame(100, 5000, 'world', 'world'), frame(100, 800, 'unknown', 'world'), frame(5000, 900, 'world', 'tunnel'), frame(1200, 50, 'tunnel', 'tunnel')];
  eq('arrivalWorstMs C: world-before-tunnel, unknown and out-of-window edge frames are excluded', arrivalWorstMs(C, win), 50);
  eq('arrivalWorstMs: no windows or no frames -> 0', [arrivalWorstMs(A, []), arrivalWorstMs([], win)], [0, 0]);
  // F1: the state change can land one record late, so the rising-edge frame may END before the window start.
  eq('arrivalWorstMs F1: a rising-edge frame ending 5 ms before the window start is counted', arrivalWorstMs([frame(0, 995, 'world', 'tunnel')], win), 995);
  eq('arrivalWorstMs F1: the allowance edge is inclusive (ends exactly RECORD_LAG_MS before) and one ms beyond is not', [arrivalWorstMs([frame(0, 1000 - RECORD_LAG_MS, 'world', 'tunnel')], win), arrivalWorstMs([frame(0, 1000 - RECORD_LAG_MS - 1, 'world', 'tunnel')], win)], [950, 0]);
  eq('arrivalWorstMs: a lowering-edge (reveal) frame starting exactly at the window end is counted', arrivalWorstMs([frame(3500, 400, 'tunnel', 'world')], win), 400);
  // F2
  eq('arrivalWorstMs F2: an unknown frame touching the window is excluded (either side)', arrivalWorstMs([frame(1500, 2000, 'unknown', 'tunnel'), frame(1500, 2000, 'tunnel', 'unknown')], win), 0);
  eq('arrivalWindows F2: an unsorted state sequence gives the same windows as the sorted one', [arrivalWindows([{ t: 3500, st: 6 }, { t: 1000, st: 4 }, { t: 100, st: 0 }, { t: 3000, st: 5 }]), arrivalWorstMs([frame(1200, 300, 'tunnel', 'tunnel')], arrivalWindows([{ t: 3500, st: 6 }, { t: 1000, st: 4 }, { t: 100, st: 0 }, { t: 3000, st: 5 }]))], [[{ start: 1000, end: 3500 }], 300]);
  const seq2 = [...seq, { t: 6000, st: 4 }, { t: 7000, st: 5 }, { t: 7500, st: 6 }];
  const win2 = arrivalWindows(seq2);
  const two = [frame(1200, 400, 'tunnel', 'tunnel'), frame(6200, 900, 'tunnel', 'tunnel'), frame(4500, 3000, 'world', 'world')];
  eq('arrivalWorstMs F2: a login plus a teleport window, a long frame in each: the worst of both, and each alone', [win2.length, arrivalWorstMs(two, win2), arrivalWorstMs(two, [win2[0]]), arrivalWorstMs(two, [win2[1]])], [2, 900, 400, 900]);
  // F3: no state-4/5 window -> null (not measured); a window with no qualifying frame -> 0.
  eq('loginHitchMeasures F3: no arrival window gives null, a window with no qualifying frame gives 0', [loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts', stateSequence: [{ t: 1, st: 0 }], longLoaf: A })['loaf.arrivalWorstMs'], loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts', stateSequence: seq, longLoaf: [] })['loaf.arrivalWorstMs']], [null, 0]);
  const m = loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts', stateSequence: seq, longLoaf: A, coverSplit: { loaf: csA } });
  eq('loginHitchMeasures: loaf.arrivalWorstMs sits next to loaf.covered.worstMs, with loaf.edge.worstMs', [m['loaf.covered.worstMs'], m['loaf.edge.worstMs'], m['loaf.arrivalWorstMs']], [920, 1640, 1640]);
  eq('loginHitchMeasures: an old file with no longLoaf / stateSequence gives null, never 0', loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts' })['loaf.arrivalWorstMs'], null);
  eq('loaf.arrivalWorstMs is a cost row (no gate)', ['loaf.arrivalWorstMs', 'loaf.edge.worstMs'].map((k) => measureKind(k)), ['cost', 'cost']);
}
// --- loaf.loginCoverWorstMs (HUD build split PR 1): the arrival rule over states 3-5 ---
{
  const frame = (start: number, dur: number, before: 'tunnel' | 'world' | 'unknown', after: 'tunnel' | 'world' | 'unknown') => ({ start, dur, shows: { before, after } });
  const seq = [{ t: 100, st: 0 }, { t: 500, st: 3 }, { t: 1000, st: 4 }, { t: 3000, st: 5 }, { t: 3500, st: 6 }, { t: 4000, st: 0 }];
  const tl = (j: Record<string, unknown>) => loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts', ...j });
  // A HUD-sized frame inside state 3 (covered), well before the state-4 window starts (1000 - RECORD_LAG_MS).
  const s3 = [frame(600, 300, 'tunnel', 'tunnel')];
  eq('loginCoverWindows: states 3, 4 and 5 are one window from the state-3 entry', loginCoverWindows(seq), [{ start: 500, end: 3500 }]);
  eq('loginCoverWindows: an unsorted sequence gives the same window', loginCoverWindows([...seq].reverse()), [{ start: 500, end: 3500 }]);
  eq('state-3 frame: counts in loginCoverWorstMs, not in arrivalWorstMs', [tl({ stateSequence: seq, longLoaf: s3 })['loaf.loginCoverWorstMs'], tl({ stateSequence: seq, longLoaf: s3 })['loaf.arrivalWorstMs']], [300, 0]);
  eq('a state-4 frame counts in both', [tl({ stateSequence: seq, longLoaf: [frame(1500, 700, 'tunnel', 'tunnel')] })['loaf.loginCoverWorstMs'], tl({ stateSequence: seq, longLoaf: [frame(1500, 700, 'tunnel', 'tunnel')] })['loaf.arrivalWorstMs']], [700, 700]);
  eq('loginCover keeps the arrival rule: world/world and unknown frames are excluded, an edge frame in the window counts', tl({ stateSequence: seq, longLoaf: [frame(600, 9000, 'world', 'world'), frame(600, 8000, 'unknown', 'tunnel'), frame(490, 300, 'world', 'tunnel')] })['loaf.loginCoverWorstMs'], 300);
  eq('loginCover keeps the RECORD_LAG_MS allowance at the state-3 start (inclusive; one ms beyond is out)', [tl({ stateSequence: seq, longLoaf: [frame(0, 500 - RECORD_LAG_MS, 'world', 'tunnel')] })['loaf.loginCoverWorstMs'], tl({ stateSequence: seq, longLoaf: [frame(0, 500 - RECORD_LAG_MS - 1, 'world', 'tunnel')] })['loaf.loginCoverWorstMs']], [450, 0]);
  eq('a file with no state 3-5 window gives null (not 0), with or without longLoaf', [tl({ stateSequence: [{ t: 1, st: 0 }, { t: 2, st: 6 }], longLoaf: s3 })['loaf.loginCoverWorstMs'], tl({ stateSequence: [{ t: 1, st: 0 }, { t: 2, st: 6 }] })['loaf.loginCoverWorstMs'], tl({})['loaf.loginCoverWorstMs']], [null, null, null]);
  eq('a window with no qualifying frame gives 0', tl({ stateSequence: seq, longLoaf: [] })['loaf.loginCoverWorstMs'], 0);
  const aborted = tl({ stateSequence: [{ t: 100, st: 0 }, { t: 500, st: 3 }, { t: 1000, st: 0 }], longLoaf: s3 });
  eq('an aborted login (0 -> 3 -> 0) with a qualifying frame: loginCover = its duration, arrivalWorst null (no state 4-5 window)', [aborted['loaf.loginCoverWorstMs'], aborted['loaf.arrivalWorstMs']], [300, null]);
  const content = loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts', contentSize: { atState4: { size: { serverObjects: 5, sceneObjects: 50, landblockModelsPlaced: 600 } }, atState0: { size: { serverObjects: 100 } }, atState5: { size: { shownBlocks: 9, shownModels: 300 } }, settled: { size: { serverObjects: 120, sceneObjects: 3100, landblockModelsPlaced: 700 } } } });
  for (const g of ['default', 'arrival'] as const) {
    const c = compareRuns([{ ...content, 'loaf.loginCoverWorstMs': 900 }], [{ ...content, 'loaf.loginCoverWorstMs': null }], 0.1, ['cost', 'base'], g);
    const r = c.rows.filter((x) => x.measure === 'loaf.loginCoverWorstMs');
    eq(`loaf.loginCoverWorstMs is an ungated cost row (${g} gate, null on one side)`, [measureKind('loaf.loginCoverWorstMs'), c.comparable, r.length, r.every((x) => x.kind === 'cost')], ['cost', true, 1, true]);
  }
}
// --- hud.* (HUD build split PR 1): window.__ac.hudBuild at the state-5 first frame ---
{
  const hud = { mode: 'sliced', steps: 12, slices: 4, maxSliceMs: 41.5, buildMs: 160, deadlineFired: false, startedAt: 1000, endedAt: 1160 };
  // The content rows are identical on both sides, so the gates compare on them and only the hud.* rows differ.
  const base = { tool: 'tools/perf-login-hitch.ts', stateSequence: [{ t: 0, st: 3 }, { t: 1000, st: 4 }, { t: 2000, st: 5 }, { t: 3000, st: 0 }], contentSize: { atState4: { size: { serverObjects: 5, sceneObjects: 50, landblockModelsPlaced: 600 } }, atState0: { size: { serverObjects: 100 } }, atState5: { size: { shownBlocks: 9, shownModels: 300 } }, settled: { size: { serverObjects: 120, sceneObjects: 3100, landblockModelsPlaced: 700 } } } };
  const m = loginHitchMeasures({ ...base, hudBuild: hud });
  eq('hud.*: mode (off 0, unsliced 1, sliced 2), counts and ms are read; booleans are 1 / 0', [m['hud.mode'], m['hud.steps'], m['hud.slices'], m['hud.maxSliceMs'], m['hud.buildMs'], m['hud.deadlineFired']], [2, 12, 4, 41.5, 160, 0]);
  eq('hud.*: deadlineFired true -> 1, mode unsliced / off', [loginHitchMeasures({ ...base, hudBuild: { ...hud, deadlineFired: true } })['hud.deadlineFired'], loginHitchMeasures({ ...base, hudBuild: { ...hud, mode: 'unsliced' } })['hud.mode'], loginHitchMeasures({ ...base, hudBuild: { ...hud, mode: 'off' } })['hud.mode']], [1, 1, 0]);
  const keys = ['hud.mode', 'hud.steps', 'hud.slices', 'hud.maxSliceMs', 'hud.buildMs', 'hud.deadlineFired', 'hud.endedBeforeState5'];
  eq('hud.*: every row is null when the file has no hudBuild (a build without it), never 0', keys.map((k) => loginHitchMeasures(base)[k]), keys.map(() => null));
  eq('hud.*: an unknown mode name or a non-object hudBuild gives null', [loginHitchMeasures({ ...base, hudBuild: { ...hud, mode: 'weird' } })['hud.mode'], loginHitchMeasures({ ...base, hudBuild: 'x' })['hud.steps']], [null, null]);
  eq('hud.endedBeforeState5: endedAt a number -> 1, endedAt null -> 0 (still running), hudBuild absent -> null', [m['hud.endedBeforeState5'], loginHitchMeasures({ ...base, hudBuild: { ...hud, endedAt: null } })['hud.endedBeforeState5'], loginHitchMeasures(base)['hud.endedBeforeState5']], [1, 0, null]);
  eq('hud.endedBeforeState5: endedAt missing from a present hudBuild -> 0; a non-finite endedAt -> 0', [loginHitchMeasures({ ...base, hudBuild: { mode: 'off' } })['hud.endedBeforeState5'], loginHitchMeasures({ ...base, hudBuild: { ...hud, endedAt: 'x' } })['hud.endedBeforeState5']], [0, 0]);
  // Compared as `=== null`, not through JSON: JSON.stringify turns a function into null, which would let an inherited Object.prototype member pass as a null row.
  eq('hud.*: Object.prototype names are not modes (toString, constructor -> exactly null)', [loginHitchMeasures({ ...base, hudBuild: { ...hud, mode: 'toString' } })['hud.mode'] === null, loginHitchMeasures({ ...base, hudBuild: { ...hud, mode: 'constructor' } })['hud.mode'] === null], [true, true]);
  eq('hud.*: a top-level hudBuild wins over the state-5 sample\'s copy', loginHitchMeasures({ ...base, hudBuild: { ...hud, steps: 12 }, contentSize: { ...base.contentSize, atState5: { size: {}, hudBuild: { ...hud, steps: 7 } } } })['hud.steps'], 12);
  const fromSample = loginHitchMeasures({ ...base, contentSize: { atState5: { size: {}, hudBuild: hud } } });
  eq('hud.*: with no top-level hudBuild, the state-5 sample\'s copy is used', [fromSample['hud.steps'], fromSample['hud.mode']], [12, 2]);
  const withH = { ...m }, without = loginHitchMeasures(base);
  const far = loginHitchMeasures({ ...base, hudBuild: { ...hud, steps: 99, buildMs: 5, maxSliceMs: 900, deadlineFired: true, mode: 'off' } });
  for (const g of ['default', 'arrival'] as const) {
    for (const [name, a, b] of [['one side null', withH, without], ['readings differ widely', withH, far], ['one side lacks the keys', withH, Object.fromEntries(Object.entries(without).filter(([k]) => !k.startsWith('hud.')))]] as const) {
      const c = compareRuns([a], [b], 0.1, ['cost', 'base'], g);
      const rows = c.rows.filter((r) => r.measure.startsWith('hud.'));
      eq(`hud.* rows stay ungated (${g} gate, ${name}): comparable, every row a cost (panel counts: outcome)`, [c.comparable, rows.length > 0, rows.every((r) => r.kind === (/^hud\.panels/.test(r.measure) ? 'outcome' : 'cost'))], [true, true, true]);
    }
  }
  eq('hud.* measureKind is cost (panel counts: outcome)', keys.map((k) => measureKind(k)), keys.map((k) => (/^hud\.panels/.test(k) ? 'outcome' : 'cost')));
}
{
  // The recorder copies window.__ac.hudBuild into the state-5 sample; null when absent, throwing or not an object.
  const run = (def: PropertyDescriptor | null) => {
    const st = stubWindow();
    let state: number | null = null;
    const ac: Record<string, unknown> = {
      gameUI: { get portalSpaceState() { return state; }, portalSpaceCovering: true, worldHiddenByPortalSpace: true },
      get contentSize() { return { serverObjects: 7, shownBlocks: 9, shownModels: 120 }; },
      rendererWarmup: { phaseName: 'compiling' },
    };
    if (def) Object.defineProperty(ac, 'hudBuild', def);
    st.win.__ac = ac;
    runInNewContext(CONTENT_SIZE_RECORDER_JS, st.ctx);
    const frame = (t: number, s: number | null) => { state = s; for (const f of st.raf.splice(0)) f(t); };
    frame(0, null); frame(16, 4); frame(32, 5);
    return { sample: (st.win.__cs as Array<{ which: string; size: Record<string, number> | null; warmPhase: string | null; hudBuild: unknown }>).find((x) => x.which === 'state5-first') };
  };
  const live = { mode: 'sliced', steps: 12, slices: 4, maxSliceMs: 41.5, buildMs: 160, deadlineFired: false, startedAt: 1000, endedAt: null };
  const ok = run({ value: live, enumerable: true });
  eq('recorder: hudBuild is copied at state 5, not held by reference', [JSON.stringify(ok.sample?.hudBuild), ok.sample?.hudBuild === live], [JSON.stringify(live), false]);
  live.steps = 99;
  eq('recorder: the copy is unchanged after the page mutates its object', (ok.sample?.hudBuild as { steps: number }).steps, 12);
  const none = run(null);
  eq('recorder: a page with no window.__ac.hudBuild -> null, size and warmPhase still present', [none.sample?.hudBuild, none.sample?.size?.shownBlocks, none.sample?.warmPhase], [null, 9, 'compiling']);
  const throws = run({ get() { throw new Error('boom'); }, enumerable: true });
  eq('recorder: a hudBuild getter that throws -> null, size and warmPhase still present', [throws.sample?.hudBuild, throws.sample?.size?.shownBlocks, throws.sample?.warmPhase], [null, 9, 'compiling']);
  eq('recorder: a non-object hudBuild -> null', run({ value: 'x', enumerable: true }).sample?.hudBuild, null);
  eq('recorder: a null hudBuild -> null', run({ value: null, enumerable: true }).sample?.hudBuild, null);
}
// --- run-1 gaps: hudPrewarm.*, hud.panels*, loaf.state3WorstMs, tunnelTotalMs, --expect-models ---
{
  const req0 = { 'content.serverObjects@state4': 5, 'content.sceneObjects@state4': 50, 'content.landblockModelsPlaced@state4': 600 };
  const tl = (j: Record<string, unknown>) => loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts', ...j });
  const hp = { state: 'done', layouts: 14, textures: 60, fontSheets: 3, workMs: 212.5, slices: 9 };
  const keys = ['hudPrewarm.state', 'hudPrewarm.layouts', 'hudPrewarm.textures', 'hudPrewarm.fontSheets', 'hudPrewarm.workMs', 'hudPrewarm.slices'];
  const m = tl({ hudPrewarm: hp });
  eq('hudPrewarm.*: present values are read (state done = 2)', keys.map((k) => m[k]), [2, 14, 60, 3, 212.5, 9]);
  eq('hudPrewarm.state names map to numbers, idle 0 to failed 5', ['idle', 'running', 'done', 'stopped', 'skipped', 'failed'].map((s) => tl({ hudPrewarm: { ...hp, state: s } })['hudPrewarm.state']), [0, 1, 2, 3, 4, 5]);
  eq('hudPrewarm.*: absent is null on every row, never 0', keys.map((k) => tl({})[k]), keys.map(() => null));
  eq('hudPrewarm.*: null / array / string / number readings are null', [null, [], 'x', 7].map((v) => keys.map((k) => tl({ hudPrewarm: v })[k]).every((x) => x === null)), [true, true, true, true]);
  eq('hudPrewarm.*: malformed fields are null (unknown or Object.prototype state name, non-number, NaN as JSON null), others still read', [tl({ hudPrewarm: { ...hp, state: 'weird' } })['hudPrewarm.state'], tl({ hudPrewarm: { ...hp, state: 'toString' } })['hudPrewarm.state'], tl({ hudPrewarm: { ...hp, state: 2 } })['hudPrewarm.state'], tl({ hudPrewarm: { ...hp, layouts: '14' } })['hudPrewarm.layouts'], tl({ hudPrewarm: { ...hp, workMs: null } })['hudPrewarm.workMs'], tl({ hudPrewarm: { ...hp, state: 'weird' } })['hudPrewarm.slices']], [null, null, null, null, null, 9]);
  eq('hudPrewarm.state is an outcome row (a state code, never a duration); the other hudPrewarm rows are costs', keys.map((k) => measureKind(k)), ['outcome', 'cost', 'cost', 'cost', 'cost', 'cost']);
  const oc = compareRuns([{ ...req0, 'hudPrewarm.state': 2 }, { ...req0, 'hudPrewarm.state': 3 }], [{ ...req0, 'hudPrewarm.state': 2 }], 0.1, ['a', 'b']);
  eq('hudPrewarm.state under compareRuns: comparable, listed as an outcome row, not a cost', [oc.comparable, oc.rows.find((r) => r.measure === 'hudPrewarm.state')?.kind], [true, 'outcome']);
}
{
  const tl = (j: Record<string, unknown>) => loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts', ...j });
  const all = Object.fromEntries(HUD_PANEL_IDS.map((id) => [id, true]));
  eq('HUD_PANEL_IDS: the six GameUI panels, no power bar', [...HUD_PANEL_IDS], ['chat-messages', 'hud-chat', 'hud-vitals', 'hud-radar', 'hud-toolbar', 'hud-indicators']);
  eq('hud.panels*: all present', [tl({ hudPresence: all })['hud.panelsPresent'], tl({ hudPresence: all })['hud.panelsMissing']], [6, 0]);
  eq('hud.panels*: two missing -> counts 4 / 2 and the ids', [tl({ hudPresence: { ...all, 'hud-radar': false, 'hud-chat': false } })['hud.panelsPresent'], tl({ hudPresence: { ...all, 'hud-radar': false, 'hud-chat': false } })['hud.panelsMissing'], hudPanels({ ...all, 'hud-radar': false, 'hud-chat': false })?.missing], [4, 2, ['hud-chat', 'hud-radar']]);
  eq('hud.panels*: hud-power-bar false (or true) is ignored: absent by design, never a miss', [tl({ hudPresence: { ...all, 'hud-power-bar': false } })['hud.panelsMissing'], tl({ hudPresence: { ...all, 'hud-power-bar': true } })['hud.panelsPresent']], [0, 6]);
  eq('hud.panels*: an id missing from the object counts as missing; {} = all missing', [tl({ hudPresence: { 'chat-messages': true } })['hud.panelsMissing'], tl({ hudPresence: {} })['hud.panelsMissing'], tl({ hudPresence: {} })['hud.panelsPresent']], [5, 6, 0]);
  eq('hud.panels*: only exactly true is present (1, "true", null count as missing)', [tl({ hudPresence: { ...all, 'hud-vitals': 1, 'hud-radar': 'true', 'hud-chat': null } })['hud.panelsPresent']], [3]);
  eq('hud.panels*: absent / null / array / scalar reading is null on both rows, never 0', [undefined, null, [], 'x', 3].map((v) => [tl(v === undefined ? {} : { hudPresence: v })['hud.panelsPresent'], tl(v === undefined ? {} : { hudPresence: v })['hud.panelsMissing']]), [[null, null], [null, null], [null, null], [null, null], [null, null]]);
  eq('hud.panels* are outcome rows (counts of panels present, not durations)', ['hud.panelsPresent', 'hud.panelsMissing'].map((k) => measureKind(k)), ['outcome', 'outcome']);
  // The page script reports existence for exactly those ids.
  const seen: string[] = [];
  const got = runInNewContext(HUD_PRESENCE_JS, { document: { getElementById: (id: string) => { seen.push(id); return id === 'hud-radar' ? null : {}; } } });
  eq('HUD_PRESENCE_JS: asks for each panel id once and reports existence', [seen, Object.entries(got as Record<string, boolean>).filter(([, v]) => !v).map(([k]) => k)], [[...HUD_PANEL_IDS], ['hud-radar']]);
}
{
  const frame = (start: number, dur: number, before: 'tunnel' | 'world' | 'unknown', after: 'tunnel' | 'world' | 'unknown') => ({ start, dur, shows: { before, after } });
  const tl = (j: Record<string, unknown>) => loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts', ...j });
  const seq = [{ t: 100, st: 0 }, { t: 500, st: 3 }, { t: 1000, st: 4 }, { t: 3000, st: 5 }, { t: 3500, st: 6 }, { t: 4000, st: 0 }];
  eq('state3Windows: only the state-3 run, unsorted input too', [state3Windows(seq), state3Windows([...seq].reverse())], [[{ start: 500, end: 1000 }], [{ start: 500, end: 1000 }]]);
  eq('loaf.state3WorstMs: the worst covered frame in state 3; a state-4 frame is not counted', [tl({ stateSequence: seq, longLoaf: [frame(600, 300, 'tunnel', 'tunnel'), frame(700, 450, 'tunnel', 'tunnel'), frame(1500, 900, 'tunnel', 'tunnel')] })['loaf.state3WorstMs']], [450]);
  eq('loaf.state3WorstMs: world/world and unknown frames in state 3 are excluded; an edge frame counts', tl({ stateSequence: seq, longLoaf: [frame(600, 9000, 'world', 'world'), frame(600, 8000, 'unknown', 'tunnel'), frame(900, 300, 'tunnel', 'world')] })['loaf.state3WorstMs'], 300);
  eq('loaf.state3WorstMs keeps the RECORD_LAG_MS allowance at the state-3 start (inclusive; one ms beyond is out)', [tl({ stateSequence: seq, longLoaf: [frame(0, 500 - RECORD_LAG_MS, 'world', 'tunnel')] })['loaf.state3WorstMs'], tl({ stateSequence: seq, longLoaf: [frame(0, 500 - RECORD_LAG_MS - 1, 'world', 'tunnel')] })['loaf.state3WorstMs']], [450, 0]);
  eq('loaf.state3WorstMs: a state-3 window with no qualifying frame is 0', tl({ stateSequence: seq, longLoaf: [] })['loaf.state3WorstMs'], 0);
  const no3 = [{ t: 100, st: 0 }, { t: 1000, st: 4 }, { t: 3000, st: 5 }, { t: 4000, st: 0 }];
  eq('loaf.state3WorstMs: no state 3 (HUD-first off), no longLoaf, or no stateSequence -> null, never 0', [tl({ stateSequence: no3, longLoaf: [frame(1500, 900, 'tunnel', 'tunnel')] })['loaf.state3WorstMs'], tl({ stateSequence: seq })['loaf.state3WorstMs'], tl({ longLoaf: [] })['loaf.state3WorstMs'], tl({})['loaf.state3WorstMs']], [null, null, null, null]);
  eq('loaf.state3WorstMs: malformed stateSequence / longLoaf (not arrays) -> null', [tl({ stateSequence: 'x', longLoaf: [] })['loaf.state3WorstMs'], tl({ stateSequence: seq, longLoaf: {} })['loaf.state3WorstMs']], [null, null]);
  eq('loaf.state3WorstMs is a cost row', measureKind('loaf.state3WorstMs'), 'cost');
  // tunnelTotalMs: from the first tunnel state seen.
  eq('tunnelTotalMs: state 3 + state 4 when the run has both (unchanged)', [tl({ stateSequence: seq }).state3Ms, tl({ stateSequence: seq }).state4Ms, tl({ stateSequence: seq }).tunnelTotalMs], [500, 2000, 2500]);
  eq('tunnelTotalMs: a run with no state 3 measures from state 4 (was null)', [tl({ stateSequence: no3 }).state3Ms, tl({ stateSequence: no3 }).tunnelTotalMs], [null, 2000]);
  eq('tunnelTotalMs: no state 4, or a state 4 still open, or no sequence -> null', [tl({ stateSequence: [{ t: 0, st: 3 }, { t: 500, st: 0 }] }).tunnelTotalMs, tl({ stateSequence: [{ t: 0, st: 4 }] }).tunnelTotalMs, tl({}).tunnelTotalMs], [null, null, null]);
  const hm = hitchArriveMeasures({ arrive: [{ stop: 'a', stateDurationsMs: { '4': 900 } }, { stop: 'b', stateDurationsMs: { '3': 100, '4': 900 } }, { stop: 'c', stateDurationsMs: { '3': 100 } }] });
  eq('hitchArriveMeasures: tunnelTotalMs per stop follows the same rule', [hm['a.tunnelTotalMs'], hm['b.tunnelTotalMs'], hm['c.tunnelTotalMs']], [900, 1000, null]);
}
{
  eq('expectModelsArg: absent -> {}', expectModelsArg(['--gpu']), {});
  eq('expectModelsArg: a whole number, 0 included', [expectModelsArg(['--expect-models', '700']), expectModelsArg(['--expect-models', '0'])], [{ n: 700 }, { n: 0 }]);
  eq('expectModelsArg: missing, flag-like, negative, fractional, hex or empty value is an error', [[], ['--tag'], ['-5'], ['7.5'], ['0x10'], ['']].map((v) => expectModelsArg(['--expect-models', ...v]).error !== undefined), [true, true, true, true, true, true]);
  eq('parkMismatch: no expectation -> null whatever the settled reading is', [parkMismatch(undefined, 5), parkMismatch(undefined, null)], [null, null]);
  eq('parkMismatch: equal -> null; any difference (either direction, off by one) -> invalid', [parkMismatch(700, 700), parkMismatch(700, 699)?.reason.includes('was 699'), parkMismatch(700, 701)?.reason.includes('was 701')], [null, true, true]);
  eq('parkMismatch: expected 0 matches 0 and rejects 1', [parkMismatch(0, 0), parkMismatch(0, 1) === null], [null, false]);
  eq('parkMismatch: a missing or malformed settled reading is invalid (never passes on nothing)', [null, undefined, 'x', NaN, Infinity, {}].map((v) => parkMismatch(700, v)?.reason.includes('not measured') === true), [true, true, true, true, true, true]);
  eq('parkMismatch: the reason names the re-park procedure', parkMismatch(700, 5)?.reason.includes('@exitinstance'), true);
}
// --- release-frame split P1 (tool rows): drain.*, the new arrival.* fields, content.collisionKeys@state4, content.terrainMeshes@state5 ---
{
  const sz = (o: Record<string, number | null>) => ({ size: o });
  const cs = (o: { at4?: Record<string, number | null>; at5?: Record<string, number | null>; drain?: unknown; arrival?: unknown } = {}) => ({
    atState4: sz({ serverObjects: 5, sceneObjects: 50, landblockModelsPlaced: 600, ...(o.at4 ?? {}) }),
    atState0: sz({ serverObjects: 100 }),
    atState5: { ...sz({ shownBlocks: 9, shownModels: 300, serverObjects: 5, ...(o.at5 ?? {}) }), warmPhase: 'idle', ...(o.drain !== undefined ? { drain: o.drain } : {}), ...(o.arrival !== undefined ? { arrival: o.arrival } : {}) },
    settled: sz({ serverObjects: 120, sceneObjects: 3100, landblockModelsPlaced: 700, shownBlocks: 9, shownModels: 300 }),
  });
  const file = (o: Parameters<typeof cs>[0] = {}, top: Record<string, unknown> = {}) => ({ tool: 'tools/perf-login-hitch.ts', stateSequence: [{ t: 0, st: 4 }, { t: 1000, st: 5 }, { t: 2000, st: 0 }], contentSize: cs(o), ...top });
  const dr = { mode: 'sliced', events: 38, slices: 6, maxSliceMs: 44.5, totalMs: 310, deadlineFired: false, startedAt: 2000, endedAt: 2310 };
  const dkeys = ['drain.mode', 'drain.events', 'drain.slices', 'drain.maxSliceMs', 'drain.totalMs', 'drain.deadlineFired', 'drain.endedBeforeState5'];
  const d = loginHitchMeasures(file({}, { drain: dr }));
  // drain.*
  eq('drain.*: present values are read (mode sliced = 2, deadlineFired false = 0, endedAt a number = 1)', dkeys.map((k) => d[k]), [2, 38, 6, 44.5, 310, 0, 1]);
  eq('drain.*: absent -> every row null, never 0', dkeys.map((k) => loginHitchMeasures(file())[k]), dkeys.map(() => null));
  eq('drain.*: malformed (string / array / number drain) -> every row null', ['x', [], 7].map((v) => dkeys.map((k) => loginHitchMeasures(file({}, { drain: v }))[k]).every((x) => x === null)), [true, true, true]);
  eq('drain.*: malformed fields are null and the rest still read (unknown or Object.prototype mode, string events, NaN as null, 1 for a boolean)', [loginHitchMeasures(file({}, { drain: { ...dr, mode: 'weird' } }))['drain.mode'], loginHitchMeasures(file({}, { drain: { ...dr, mode: 'toString' } }))['drain.mode'], loginHitchMeasures(file({}, { drain: { ...dr, events: '38' } }))['drain.events'], loginHitchMeasures(file({}, { drain: { ...dr, totalMs: null } }))['drain.totalMs'], loginHitchMeasures(file({}, { drain: { ...dr, mode: 'weird' } }))['drain.slices']], [null, null, null, null, 6]);
  eq('drain.*: an empty backlog (events 0, slices 0, startedAt = endedAt) reads events 0 and endedBeforeState5 1, not null', [loginHitchMeasures(file({}, { drain: { mode: 'sliced', events: 0, slices: 0, maxSliceMs: 0, totalMs: 0, deadlineFired: false, startedAt: 2000, endedAt: 2000 } }))].map((m) => [m['drain.events'], m['drain.slices'], m['drain.endedBeforeState5']])[0], [0, 0, 1]);
  eq('drain.deadlineFired true -> 1', loginHitchMeasures(file({}, { drain: { ...dr, deadlineFired: true } }))['drain.deadlineFired'], 1);
  eq('drain.endedBeforeState5: endedAt null -> 0, endedAt missing -> 0, endedAt non-finite -> 0, drain absent -> null', [loginHitchMeasures(file({}, { drain: { ...dr, endedAt: null } }))['drain.endedBeforeState5'], loginHitchMeasures(file({}, { drain: { mode: 'off' } }))['drain.endedBeforeState5'], loginHitchMeasures(file({}, { drain: { ...dr, endedAt: 'x' } }))['drain.endedBeforeState5'], loginHitchMeasures(file())['drain.endedBeforeState5']], [0, 0, 0, null]);
  eq('drain.*: a top-level drain wins over the state-5 sample copy; with none, the sample copy is used', [loginHitchMeasures(file({ drain: { ...dr, events: 7 } }, { drain: { ...dr, events: 12 } }))['drain.events'], loginHitchMeasures(file({ drain: { ...dr, events: 7 } }))['drain.events']], [12, 7]);
  eq('drain.* measureKind: mode, deadlineFired, endedBeforeState5 are outcome rows (state-like); events, slices, maxSliceMs, totalMs are costs', dkeys.map((k) => measureKind(k)), ['outcome', 'cost', 'cost', 'cost', 'cost', 'outcome', 'outcome']);
  // The page-side recorder copies window.__ac.drain into the state-5 sample.
  const rec = (def: PropertyDescriptor | null) => {
    const st = stubWindow();
    let state: number | null = null;
    const ac: Record<string, unknown> = { gameUI: { get portalSpaceState() { return state; }, portalSpaceCovering: true, worldHiddenByPortalSpace: true }, get contentSize() { return { serverObjects: 7, shownBlocks: 9, shownModels: 120 }; }, rendererWarmup: { phaseName: 'compiling' } };
    if (def) Object.defineProperty(ac, 'drain', def);
    st.win.__ac = ac;
    runInNewContext(CONTENT_SIZE_RECORDER_JS, st.ctx);
    const frame = (t: number, s: number | null) => { state = s; for (const f of st.raf.splice(0)) f(t); };
    try { frame(0, null); frame(16, 4); frame(32, 5); } catch { return undefined; }
    return (st.win.__cs as Array<{ which: string; size: Record<string, number> | null; drain: unknown }>).find((x) => x.which === 'state5-first');
  };
  const liveDrain = { ...dr };
  const ok = rec({ value: liveDrain, enumerable: true });
  liveDrain.events = 99;
  eq('recorder: drain is copied at state 5 (not held by reference), size still present', [(ok?.drain as { events: number } | null | undefined)?.events, ok?.size?.shownBlocks], [38, 9]);
  eq('recorder: no drain / a throwing getter / a non-object / null -> null, size still present', [rec(null), rec({ get() { throw new Error('boom'); }, enumerable: true }), rec({ value: 'x', enumerable: true }), rec({ value: null, enumerable: true })].map((x) => [x?.drain, x?.size?.shownBlocks]), [[null, 9], [null, 9], [null, 9], [null, 9]]);
  // arrival.* new fields
  const akeys = ['collisionFirst', 'visualJobs', 'terrainDeferred', 'terrainSlices', 'terrainFlushFired', 'firstPumpSkipped'].map((k) => `arrival.${k}`);
  const ar = { active: true, ringCount: 9, collisionFirst: true, visualJobs: 14, terrainDeferred: true, terrainSlices: 5, terrainFlushFired: false, firstPumpSkipped: true };
  eq('arrival.*: the six new fields are read (booleans 1 / 0, counts as numbers)', akeys.map((k) => loginHitchMeasures(file({ arrival: ar }))[k]), [1, 14, 1, 5, 0, 1]);
  eq('arrival.*: absent -> every new row null, never 0', akeys.map((k) => loginHitchMeasures(file())[k]), akeys.map(() => null));
  eq('arrival.*: an arrival from a build before these fields gives null for them and still reads the old ones', [akeys.map((k) => loginHitchMeasures(file({ arrival: { active: true, ringCount: 9 } }))[k]), loginHitchMeasures(file({ arrival: { active: true, ringCount: 9 } }))['arrival.ringCount']], [akeys.map(() => null), 9]);
  eq('arrival.*: malformed fields (strings, null, objects) -> null; the others still read', [loginHitchMeasures(file({ arrival: { ...ar, visualJobs: '14', terrainSlices: null, collisionFirst: 'yes', terrainDeferred: {} } }))].map((m) => [m['arrival.visualJobs'], m['arrival.terrainSlices'], m['arrival.collisionFirst'], m['arrival.terrainDeferred'], m['arrival.firstPumpSkipped']])[0], [null, null, null, null, 1]);
  eq('arrival.*: a non-object arrival (string, array) -> every new row null', ['x', []].map((v) => akeys.every((k) => loginHitchMeasures(file({ arrival: v }))[k] === null)), [true, true]);
  eq('arrival.* measureKind: the four flags are outcome rows (also per stop); the counts stay costs', [...akeys, 'arwic.arrival.collisionFirst', 'arwic.arrival.visualJobs'].map((k) => measureKind(k)), ['outcome', 'cost', 'outcome', 'cost', 'outcome', 'outcome', 'outcome', 'cost']);
  const hm = hitchArriveMeasures({ arrive: [{ stop: 'arwic', stateDurationsMs: { '4': 900 }, contentSize: { atState4: null, atState0: null, atState5: { size: { shownBlocks: 9 }, warmPhase: 'idle', arrival: ar }, settled: null } }] });
  eq('hitchArriveMeasures: per-stop arrival.* carries the new fields', [hm['arwic.arrival.collisionFirst'], hm['arwic.arrival.visualJobs'], hm['arwic.arrival.firstPumpSkipped']], [1, 14, 1]);
  // content rows
  eq('content.collisionKeys@state4, collisionKeys@state5, ringCollisionKeys@state5 and terrainMeshes@state5 are read', [loginHitchMeasures(file({ at4: { collisionKeys: 700 }, at5: { collisionKeys: 812, ringCollisionKeys: 640, terrainMeshes: 49 } }))].map((m) => [m['content.collisionKeys@state4'], m['content.collisionKeys@state5'], m['content.ringCollisionKeys@state5'], m['content.terrainMeshes@state5']])[0], [700, 812, 640, 49]);
  eq('content.*: absent (an older build) -> null, never 0', [loginHitchMeasures(file())].map((m) => [m['content.collisionKeys@state4'], m['content.collisionKeys@state5'], m['content.ringCollisionKeys@state5'], m['content.terrainMeshes@state5']])[0], [null, null, null, null]);
  eq('content.ringCollisionKeys@state5: null (no active ring) and a malformed string -> null, never 0', [null, '640' as unknown as number].map((v) => loginHitchMeasures(file({ at5: { ringCollisionKeys: v } }))['content.ringCollisionKeys@state5']), [null, null]);
  eq('content.*: malformed (string, NaN as null) -> null', [loginHitchMeasures(file({ at4: { collisionKeys: '812' as unknown as number }, at5: { collisionKeys: '812' as unknown as number, terrainMeshes: null } }))].map((m) => [m['content.collisionKeys@state4'], m['content.collisionKeys@state5'], m['content.terrainMeshes@state5']])[0], [null, null, null]);
  const hmc = hitchArriveMeasures({ arrive: [{ stop: 'arwic', stateDurationsMs: { '4': 900 }, contentSize: { atState4: { size: { serverObjects: 1, collisionKeys: 300 } }, atState0: null, atState5: { size: { shownBlocks: 9, terrainMeshes: 49, collisionKeys: 310, ringCollisionKeys: 250 }, warmPhase: 'idle' }, settled: null } }] });
  eq('hitchArriveMeasures: per-stop content.<stop>.collisionKeys@state4, collisionKeys@state5, ringCollisionKeys@state5 and terrainMeshes@state5', [hmc['content.arwic.collisionKeys@state4'], hmc['content.arwic.collisionKeys@state5'], hmc['content.arwic.ringCollisionKeys@state5'], hmc['content.arwic.terrainMeshes@state5']], [300, 310, 250, 49]);
  // exact rows: never part of the 10% gate under any gate; checked for exact equality (CompareResult.exactMismatch)
  const rowsOf = (keys: number | null, meshes: number | null, keys4: number | null = 800, all: number | null = keys === null ? null : keys + 500) => ({ ...loginHitchMeasures(file({ at4: { collisionKeys: keys4 }, at5: { collisionKeys: all, ringCollisionKeys: keys, terrainMeshes: meshes } })) });
  type RunMeasuresLike = ReturnType<typeof rowsOf>;
  const cmp = (a: RunMeasuresLike[], b: RunMeasuresLike[], g: CompareGate) => compareRuns(a, b, 0.1, ['on', 'off'], g);
  const RB = 'content.ringBlocksLoaded@state5', K = 'content.ringCollisionKeys@state5', A5 = 'content.collisionKeys@state5', T = 'content.terrainMeshes@state5';
  eq('exact rows: outcome under measureKind (also per stop)', [K, T, 'content.arwic.ringCollisionKeys@state5', 'content.arwic.terrainMeshes@state5', 'content.collisionKeys@state4', 'content.arwic.collisionKeys@state4', A5, 'content.arwic.collisionKeys@state5'].map((k) => measureKind(k)), ['outcome', 'outcome', 'outcome', 'outcome', 'outcome', 'outcome', 'outcome', 'outcome']);
  eq('exact rows: EXACT_ROW is the ring row and terrainMeshes, NOT the all-blocks collisionKeys@state5', [K, T, 'content.arwic.ringCollisionKeys@state5', A5, 'content.collisionKeys@state4', 'content.ringCollisionKeys@state4'].map((k) => EXACT_ROW.test(k)), [true, true, true, false, false, false]);
  eq('ringBlocksLoaded@state5: read (per stop too), a plain outcome row, not exact, not an ARRIVAL_GATE_ROW', [loginHitchMeasures(file({ at5: { ringBlocksLoaded: 9 } }))[RB], loginHitchMeasures(file())[RB], hitchArriveMeasures({ arrive: [{ stop: 'arwic', stateDurationsMs: { '4': 900 }, contentSize: { atState4: null, atState0: null, atState5: { size: { shownBlocks: 9, ringBlocksLoaded: 8 }, warmPhase: 'idle' }, settled: null } }] })['content.arwic.ringBlocksLoaded@state5'], measureKind(RB), EXACT_ROW.test(RB), ARRIVAL_GATE_ROW.test(RB)], [9, null, 8, 'outcome', false, false]);
  {
    const withRb = (rb: number) => loginHitchMeasures(file({ at5: { collisionKeys: 900, ringCollisionKeys: 800, terrainMeshes: 49, ringBlocksLoaded: rb } }));
    const c = compareRuns([withRb(9)], [withRb(8)], 0.1, ['on', 'off'], 'arrival');
    eq('ringBlocksLoaded@state5 differing (9 vs 8) is reported only: no mismatch, comparable, no problem row', [c.exactMismatch, c.comparable, c.problemRows.length], [[], true, 0]);
  }
  eq('exact rows: neither is an ARRIVAL_GATE_ROW (nor is collisionKeys@state4 or @state5)', [ARRIVAL_GATE_ROW.test(K), ARRIVAL_GATE_ROW.test(T), ARRIVAL_GATE_ROW.test('content.collisionKeys@state4'), ARRIVAL_GATE_ROW.test(A5)], [false, false, false, false]);
  for (const g of ['default', 'arrival'] as const) {
    const c = cmp([rowsOf(800, 49, 300)], [rowsOf(800, 49, 800)], g);
    eq(`collisionKeys@state4 (${g} gate): differing by 300 vs 800 (ring still pumping) is a plain outcome, not a mismatch, comparable`, [c.exactMismatch, c.comparable, c.rows.find((r) => r.measure === 'content.collisionKeys@state4')?.kind, c.problemRows.length], [[], true, 'outcome', 0]);
  }
  for (const g of ['default', 'arrival'] as const) {
    const c = cmp([rowsOf(800, 49)], [rowsOf(760, 40)], g);
    eq(`exact rows (${g} gate): 760 vs 800 and 40 vs 49 are in exactMismatch, comparable stays true, both rows are outcomes, neither is a problem row`, [c.exactMismatch.some((m) => m.startsWith(`${K}:`)), c.exactMismatch.some((m) => m.startsWith(`${T}:`)), c.comparable, c.rows.find((r) => r.measure === K)?.kind, c.rows.find((r) => r.measure === T)?.kind, c.problemRows.length], [true, true, true, 'outcome', 'outcome', 0]);
    eq(`exact rows (${g} gate): 800 vs 800 and 49 vs 49 -> empty list`, cmp([rowsOf(800, 49), rowsOf(800, 49)], [rowsOf(800, 49)], g).exactMismatch, []);
    eq(`exact rows (${g} gate): one differing run among several is a mismatch (not a median compare)`, cmp([rowsOf(800, 49), rowsOf(800, 49), rowsOf(800, 49)], [rowsOf(800, 49), rowsOf(800, 49), rowsOf(799, 49)], g).exactMismatch.length, 1);
    eq(`exact rows (${g} gate): null on one WHOLE side (an older baseline build) -> not a mismatch, comparable`, [cmp([rowsOf(800, 49)], [rowsOf(null, null)], g)].map((c) => [c.exactMismatch, c.comparable])[0], [[], true]);
    eq(`exact rows (${g} gate): null on both whole sides -> not a mismatch`, cmp([rowsOf(null, null)], [rowsOf(null, null)], g).exactMismatch, []);
    eq(`exact rows (${g} gate): missing from ONE run of a side that has it elsewhere -> mismatch naming the run counts`, [cmp([rowsOf(800, 49), rowsOf(null, 49)], [rowsOf(800, 49), rowsOf(800, 49)], g).exactMismatch].map((m) => [m.length, /1\/2 vs 2\/2 runs/.test(m[0] ?? '')])[0], [1, true]);
    eq(`exact rows (${g} gate): missing from one run on side B (not A) is a mismatch too`, cmp([rowsOf(800, 49), rowsOf(800, 49)], [rowsOf(800, 49), rowsOf(null, 49)], g).exactMismatch.length, 1);
    eq(`exact rows (${g} gate): an exact-row difference never makes the files not comparable`, cmp([rowsOf(800, 49)], [rowsOf(1, 1)], g).comparable, true);
    {
      const c = cmp([rowsOf(800, 49, 800, 1592)], [rowsOf(800, 49, 800, 1974)], g);
      eq(`ring keys (${g} gate): equal ring keys with all-block keys 1592 vs 1974 (prefetch order) -> no mismatch, comparable, collisionKeys@state5 a plain outcome row`, [c.exactMismatch, c.comparable, c.rows.find((r) => r.measure === A5)?.kind, c.problemRows.length], [[], true, 'outcome', 0]);
      const m = cmp([rowsOf(800, 49, 800, 1592)], [rowsOf(799, 49, 800, 1592)], g);
      eq(`ring keys (${g} gate): ring keys 800 vs 799 with equal all-block keys -> mismatch naming ringCollisionKeys@state5 only`, m.exactMismatch.map((x) => x.split(':')[0]), [K]);
      eq(`ring keys (${g} gate): an older file with no ringCollisionKeys (all-block keys present) is skipped on both sides, not a mismatch`, [cmp([rowsOf(null, 49, 800, 1592)], [rowsOf(800, 49, 800, 1974)], g), cmp([rowsOf(800, 49, 800, 1592)], [rowsOf(null, 49, 800, 1974)], g)].map((x) => [x.exactMismatch, x.comparable]), [[[], true], [[], true]]);
    }
  }
}
{
  // perf-compare end to end: exit 4 for an exact mismatch, 3 wins when also not comparable, --json carries exactMismatch
  const d = mkdtempSync(join(tmpdir(), 'perf-compare-exact-selftest-'));
  try {
    const wr = (n: string, keys: number | null, meshes: number | null, s4 = 5) => writeFileSync(join(d, `login-hitch-${n}.json`), JSON.stringify({ tool: 'tools/perf-login-hitch.ts', stateSequence: [], contentSize: { atState4: { size: { serverObjects: s4, sceneObjects: 50, landblockModelsPlaced: 600, collisionKeys: 100 } }, atState0: { size: { serverObjects: 100 } }, atState5: { size: { shownBlocks: 9, shownModels: 300, serverObjects: 5, collisionKeys: keys === null ? null : keys + (n === 'x' ? 7 : 500), ringCollisionKeys: keys, terrainMeshes: meshes } }, settled: { size: { serverObjects: 120, sceneObjects: 3100, landblockModelsPlaced: 700, shownBlocks: 9, shownModels: 300 } } } }));
    wr('a', 800, 49); wr('b', 800, 49); wr('c', 760, 49); wr('e', 760, 49, 400); wr('x', 800, 49);
    const cli = (...a: string[]) => spawnSync(process.execPath, [...process.execArgv, 'tools/perf-compare.ts', ...a], { encoding: 'utf8' });
    const same = cli(`on=${d}/login-hitch-a.json`, `off=${d}/login-hitch-b.json`);
    eq('perf-compare: equal exact rows -> exit 0, no HARD FAIL block', [same.status, /HARD FAIL/.test(same.stdout)], [0, false]);
    const mism = cli(`on=${d}/login-hitch-c.json`, `off=${d}/login-hitch-a.json`);
    eq('perf-compare: ringCollisionKeys 760 vs 800 -> exit 4 (EXACT_MISMATCH_EXIT), a HARD FAIL block naming the row', [mism.status, EXACT_MISMATCH_EXIT, /HARD FAIL/.test(mism.stdout), /ringCollisionKeys@state5/.test(mism.stdout)], [4, 4, true, true]);
    eq('perf-compare: the header documents exit 4', /4 comparable but an exact row/.test(readFileSync('tools/perf-compare.ts', 'utf8')), true);
    const both = cli(`on=${d}/login-hitch-e.json`, `off=${d}/login-hitch-a.json`);
    eq('perf-compare: not comparable AND an exact mismatch -> exit 3, the HARD FAIL block still printed', [both.status, /HARD FAIL/.test(both.stdout)], [3, true]);
    const js = cli(`on=${d}/login-hitch-c.json`, `off=${d}/login-hitch-a.json`, '--json');
    eq('perf-compare --json: exactMismatch is in the JSON and the exit is 4', [js.status, (JSON.parse(js.stdout) as { exactMismatch: string[] }).exactMismatch.length], [4, 1]);
    const jsBoth = cli(`on=${d}/login-hitch-e.json`, `off=${d}/login-hitch-a.json`, '--json');
    eq('perf-compare --json: not comparable AND an exact mismatch -> exit 3', jsBoth.status, 3);
    const allDiffers = cli(`on=${d}/login-hitch-x.json`, `off=${d}/login-hitch-a.json`);
    eq('perf-compare: ring keys equal, all-block collisionKeys@state5 differs -> exit 0, no HARD FAIL', [allDiffers.status, /HARD FAIL/.test(allDiffers.stdout)], [0, false]);
    wr('o', null, null);
    const older = cli(`on=${d}/login-hitch-a.json`, `off=${d}/login-hitch-o.json`);
    eq('perf-compare: one whole side lacks the exact rows (older build) -> exit 0', older.status, 0);
  } finally { rmSync(d, { recursive: true, force: true }); }
}
process.exit(fail ? 1 : 0);
