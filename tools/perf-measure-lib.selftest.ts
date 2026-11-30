/**
 * Self-test for tools/lib/perf-measure-lib.ts (pure functions only, no browser).
 * Usage: npx tsx tools/perf-measure-lib.selftest.ts   (exit 1 on a failed check)
 */
import { chatBurstProduced, coverSplit, shownPlane, coveredCadence, isTunnelVisible, isWorldCovered, keepConsistentSamples, longFrameStates, stateRecordOf, localTargetError, normalizeTunnelFrames, perFrameDeltas, analysisBasis, basisMismatch, chooseProfileClock, mapProfileSamples, phaseAt, profileTimeToPage, tagLongFrame, tunnelCadence, tunnelSpans, type StateRecord } from './lib/perf-measure-lib.ts';

let fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { fail++; console.error(`FAIL ${name}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); } else console.log(`ok   ${name}`);
};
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

// --- optional portalTunnel.frames (later PR writes this array): worker frames smooth while main stalls ---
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
process.exit(fail ? 1 : 0);
