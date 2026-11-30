/**
 * Self-test for tools/lib/perf-measure-lib.ts (pure functions only, no browser).
 * Usage: npx tsx tools/perf-measure-lib.selftest.ts   (exit 1 on a failed check)
 */
import { isTunnelVisible, keepConsistentSamples, localTargetError, normalizeTunnelFrames, perFrameDeltas, tagLongFrame, tunnelCadence, tunnelSpans, type StateRecord } from './lib/perf-measure-lib.ts';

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
process.exit(fail ? 1 : 0);
