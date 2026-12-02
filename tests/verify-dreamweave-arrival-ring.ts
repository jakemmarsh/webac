/**
 * DreamWeave perf (arrival world-load split, PR 3): the scheduler's optional
 * arrival policy and dreamweave/world/ArrivalRing (on by default in DreamWeave).
 *
 * (a) With no policy the scheduler runs the same steps in the same order as
 *     origin/main's (golden captured from origin/main's LandblockLoadScheduler
 *     on the scenario below, 2026-12-01).
 * (b) The policy's mandatory predicate, eligibility filter and budget each act.
 * (c) An arrival builds exactly the sync set at once.
 * (d) The tunnel hold stays true until all 9 ring blocks are shown.
 * (e) At the deadline each remaining block gets one loadNow and the hold ends.
 * (f) The set never grows.
 * (g) TeleportAnimation driven by the hold keeps CONTINUE <= max(5, 4.5 + flush).
 * (h) Switch off / upstream edition: loadAround as before, hold always false.
 * (o) Release-frame split candidate 4 (`?firstpumpskip=`, default off): the
 *     first pump after an arrival has a zero budget; mandatory still drains.
 *
 * (p) Release-frame split candidate 2 (`?collisionfirst=`, default off): the
 *     scheduler's visual jobs, and a held arrival's sync set built
 *     collision-first with the hold waiting for the visual jobs.
 *
 * Pure fakes: no DOM, no dats, no renderer.
 */
import { describe, it, expect, vi } from 'vitest';
import { HUGE_QUANTUM, RUN_ANIM_SPEED, getClientRunRate, getPlayerRunRate } from '@ac/shared';
import { LandblockLoadScheduler, type LoadPolicy, type LoadViewer } from '../packages/renderer/src/world/LandblockLoadScheduler.js';
import {
  ArrivalRing, arrivalSliceOn, distanceToBlock, distanceToReach, listedBlocksReaching, type ArrivalRingStreamer,
  ONE_FRAME_RUN_M, ARRIVAL_BUDGET_MS, ARRIVAL_DEADLINE_MS, ARRIVAL_SAFETY_CAP_MS, ARRIVAL_SLICE_DREAMWEAVE_DEFAULT, MARGIN_M,
  FIRST_PUMP_SKIP_DREAMWEAVE_DEFAULT, firstPumpSkipOn, COLLISION_FIRST_DREAMWEAVE_DEFAULT, collisionFirstOn,
} from '../packages/renderer/src/dreamweave/world/ArrivalRing.js';
import { perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import { TeleportAnimation, TeleportAnimState } from '../packages/renderer/src/effects/PortalSpaceModel.js';
import { boxOverhang, diskOverhang, heightVerdict, bspZRange, reachCeil } from '../tools/probe-block-overhang.js';
import { GROUND_INTERIOR_BLOCKS } from '../packages/renderer/src/dreamweave/world/groundInteriorBlocks.js';
import { LandblockObjectStreamer, type LandblockObjectStreamerDeps, type BlockInstancePool } from '../packages/renderer/src/world/LandblockObjectStreamer.js';

const GOLDEN_ORDER = [
  '39,39:0 39,39:1 39,39:2 39,39:3 39,40:0 39,40:1 39,40:2 39,41:0 39,41:1 40,39:0 40,39:1 40,39:2 40,40:0',
  '40,40:1 40,41:0 40,41:1 40,41:2 40,41:3 40,41:4 41,39:0 41,39:1 41,40:0 41,40:1 41,40:2 41,40:3 41,40:4',
  '41,41:0 41,41:1 41,41:2 41,41:3 | 42,40:0 42,40:1 42,40:2 42,40:3 | 42,39:0 42,39:1 42,39:2 42,39:3 | 42,39:4',
  '42,41:0 42,41:1 | 42,41:2 41,38:0 41,38:1 | 41,38:2 41,42:0 41,42:1 | 41,42:2 40,38:0 40,38:1 40,38:2 40,38:3',
  '40,42:0 40,42:1 40,42:2 40,42:3 | 39,38:0 39,38:1 39,38:2 39,38:3 39,38:4 39,42:0 39,42:1 39,42:2 39,42:3',
  '39,42:4 38,40:0 38,40:1 38,40:2 38,40:3 | 38,39:0 38,39:1 38,39:2 38,39:3 38,39:4 38,41:0 38,41:1 38,41:2',
  '42,38:0 42,38:1 42,42:0 42,42:1 43,40:0 43,40:1 43,40:2 43,39:0 43,39:1 | 43,39:2 43,39:3 43,41:0 43,41:1',
  '38,38:0 38,38:1 38,42:0 38,42:1 41,37:0 41,37:1 41,37:2 41,37:3 41,43:0 41,43:1 40,37:0 40,37:1 40,37:2',
  '40,37:3 40,37:4 40,43:0 | 40,43:1 40,43:2 43,38:0 43,38:1 43,38:2 43,38:3 43,38:4 43,42:0 43,42:1 43,42:2',
  '43,42:3 43,42:4 42,37:0 42,37:1 42,37:2 | 41,39:0 41,39:1 41,40:0 41,40:1 41,40:2 41,40:3 41,40:4 41,41:0',
  '41,41:1 41,41:2 41,41:3 42,39:0 42,39:1 42,39:2 42,39:3 42,39:4 42,40:0 42,40:1 42,40:2 42,40:3 42,41:0',
  '42,41:1 42,41:2 43,39:0 43,39:1 43,39:2 43,39:3 43,40:0 43,40:1 43,40:2 43,41:0 43,41:1 | 40,40:0 40,40:1',
  '40,41:0 40,41:1 40,41:2 40,41:3 40,41:4 40,39:0 40,39:1 | 40,39:2 41,42:0 41,42:1 41,42:2 42,42:0 42,42:1',
  '42,38:0 | 42,38:1 41,38:0 41,38:1 41,38:2 43,42:0 43,42:1 | 43,42:2 43,42:3 43,42:4 40,42:0 40,42:1 | 40,42:2',
  '40,42:3 43,38:0 43,38:1 | C 43,38:2 43,38:3 43,38:4 44,40:0 44,40:1 40,38:0 40,38:1 40,38:2 40,38:3 44,39:0',
  '44,39:1 44,39:2 44,41:0 44,41:1 44,41:2 44,41:3 44,41:4 44,38:0 44,38:1 44,38:2 44,38:3',
].join(' ');

/** The golden scenario: requests, viewer / no-viewer pumps, slow frames, cancelOutside, complete, flush. `|` ends a pump. */
function goldenScenario(policy?: LoadPolicy): string {
  let t = 0;
  const log: string[] = [];
  const factory = (bx: number, by: number): Iterator<void> => (function* () {
    const n = 2 + ((bx * 7 + by * 3) % 4);
    for (let i = 0; i < n; i++) {
      t += 1;
      log.push(`${bx},${by}:${i}`);
      if (i < n - 1) yield;
    }
  })();
  const s = new LandblockLoadScheduler(factory, { budgetMs: 3, now: () => t });
  const pump = (px: number, py: number, v?: LoadViewer | null) => {
    s.pump(px, py, v, policy);
    log.push('|');
  };
  s.request(40, 40, 3);
  pump(40, 40);
  for (let f = 0; f < 5; f++) { t += 16; pump(40, 40, { x: 40 * 192 + 96, z: 40 * 192 + 96, dirX: 1, dirZ: 0 }); }
  for (let f = 0; f < 4; f++) { t += 300; pump(41, 40); }
  pump(41, 40, null);
  s.cancelOutside(42, 40, 2);
  s.request(42, 40, 2);
  for (let f = 0; f < 6; f++) { t += 20; pump(42, 40, { x: 42 * 192 + 10, z: 40 * 192 + 180, dirX: 0, dirZ: -1 }); }
  s.complete(44, 42);
  log.push('C');
  s.flush(42, 40);
  return log.join(' ');
}

/** A scheduler over a fake world: each block is `steps` steps of 1 fake ms. */
function fakeWorld(steps: number) {
  let t = 0;
  const done = new Set<string>();
  const started: string[] = [];
  const factory = (bx: number, by: number): Iterator<void> => (function* () {
    started.push(`${bx},${by}`);
    for (let i = 0; i < steps; i++) {
      t += 1;
      if (i < steps - 1) yield;
    }
    done.add(`${bx},${by}`);
  })();
  return { factory, done, started, now: () => t };
}

describe('(a) LandblockLoadScheduler without a policy: origin/main order', () => {
  it('the step order equals the golden captured from origin/main', () => {
    expect(goldenScenario()).toBe(GOLDEN_ORDER);
  });
});

describe('(b) LandblockLoadScheduler with a policy', () => {
  it('mandatory replaces the sync radius: only the predicate\'s blocks finish at once', () => {
    const w = fakeWorld(5);
    const s = new LandblockLoadScheduler(w.factory, { budgetMs: 6, now: w.now });
    s.request(10, 10, 1);
    s.pump(10, 10, undefined, { mandatory: (x, y) => x === 11 && y === 9, eligible: () => false, budgetMs: 0 });
    expect([...w.done]).toEqual(['11,9']);
    // Control: without a policy the 3x3 around the player drains at once.
    const w2 = fakeWorld(5);
    const s2 = new LandblockLoadScheduler(w2.factory, { budgetMs: 0, now: w2.now });
    s2.request(10, 10, 1);
    s2.pump(10, 10);
    expect(w2.done.size).toBe(9);
  });

  it('eligibility: only eligible blocks START under the budget; the block in progress is still resumed', () => {
    const w = fakeWorld(4);
    const s = new LandblockLoadScheduler(w.factory, { budgetMs: 2, now: w.now, syncRadius: 0 });
    s.request(20, 20, 2);
    s.pump(50, 50); // far: starts the nearest block (22,22) and leaves it half-built
    expect(w.started).toEqual(['22,22']);
    const only = (x: number, y: number) => x === 18 && y === 18;
    const policy: LoadPolicy = { mandatory: () => false, eligible: only, budgetMs: 100 };
    s.pump(50, 50, undefined, policy);
    expect(w.done.has('22,22')).toBe(true); // resumed although not eligible
    expect(w.started).toEqual(['22,22', '18,18']); // nothing else started
    expect(w.done.has('18,18')).toBe(true);
    s.pump(50, 50, undefined, policy);
    expect(w.started).toEqual(['22,22', '18,18']);
    expect(s.queuedCount).toBe(23);
  });

  it('budget: the policy\'s budgetMs replaces the frame budget', () => {
    const steps = (budgetMs: number | null): number => {
      const w = fakeWorld(1000);
      const s = new LandblockLoadScheduler(w.factory, { budgetMs: 6, now: w.now, syncRadius: 0 });
      s.request(30, 30, 0);
      const st = budgetMs === null ? s.pump(90, 90) : s.pump(90, 90, undefined, { mandatory: () => false, eligible: () => true, budgetMs });
      return st.steps;
    };
    expect(steps(null)).toBe(6);
    expect(steps(ARRIVAL_BUDGET_MS)).toBe(40);
    expect(steps(0)).toBe(0);
  });
});

/** A fake LandblockObjectStreamer: loadNow builds and shows at once; `show` / `hide` stand in for the scheduler and rebuilds. */
function fakeStreamer(opts: { loadNowCostMs?: number; clock?: { t: number }; throwOn?: Set<string> } = {}) {
  const shown = new Set<string>();
  const calls: string[] = [];
  const loadNow: string[] = [];
  const s: ArrivalRingStreamer & { shown: Set<string>; calls: string[]; loadNowCalls: string[]; show(x: number, y: number): void; hide(x: number, y: number): void } = {
    objectRadius: 1,
    prefetchRadius: 2,
    shown, calls, loadNowCalls: loadNow,
    loadAround: (cx, cy) => { calls.push(`loadAround ${cx},${cy}`); },
    streamAround: (cx, cy) => { calls.push(`streamAround ${cx},${cy}`); },
    loadNow: (x, y) => {
      calls.push(`loadNow ${x},${y}`);
      loadNow.push(`${x},${y}`);
      if (opts.clock) opts.clock.t += opts.loadNowCostMs ?? 0;
      if (opts.throwOn?.has(`${x},${y}`)) throw new Error(`build failed ${x},${y}`);
      shown.add(`${x},${y}`);
    },
    isBlockShown: (x, y) => shown.has(`${x},${y}`),
    show(x, y) { shown.add(`${x},${y}`); },
    hide(x, y) { shown.delete(`${x},${y}`); },
  };
  return s;
}

const B = 100; // arrival block
const RING = (): string[] => { const r: string[] = []; for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) r.push(`${B + dx},${B + dy}`); return r; };
/** An arrival MARGIN_M / 2 in from block B's low corner: the 2x2 quadrant (B-1..B) is within MARGIN_M. */
const NEAR_X = B * 192 + MARGIN_M / 2, NEAR_Z = B * 192 + MARGIN_M / 2;

describe('(c) ArrivalRing.begin', () => {
  it('re-centres first, then builds exactly the sync set (arrival block + blocks within MARGIN_M)', () => {
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 1000);
    expect(st.calls[0]).toBe(`streamAround ${B},${B}`);
    expect(st.calls.some(c => c.startsWith('loadAround'))).toBe(false);
    expect(new Set(st.loadNowCalls)).toEqual(new Set([`${B - 1},${B - 1}`, `${B - 1},${B}`, `${B},${B - 1}`, `${B},${B}`]));
    expect(st.loadNowCalls.length).toBe(4);
    expect(ring.debugReadings).toMatchObject({ active: true, ringCount: 9, syncCount: 4, pendingCount: 5 });
  });

  it('at a block centre only the arrival block syncs', () => {
    const st = fakeStreamer();
    new ArrivalRing(st, () => true).arrive(B, B, B * 192 + 96, B * 192 + 96, 0);
    expect(st.loadNowCalls).toEqual([`${B},${B}`]);
  });

  it('MARGIN_M = the probe\'s outdoor overhang (9.77 m, rounded to 10) + 2 m of body + one 2 s frame at the fastest run (18 m/s), and the edge is strict', () => {
    expect(ONE_FRAME_RUN_M).toBe(36);
    expect(Math.ceil(HUGE_QUANTUM * getClientRunRate(0, 800) * RUN_ANIM_SPEED)).toBe(36);
    expect(getClientRunRate(0, 800) * RUN_ANIM_SPEED).toBe(18);
    // 800 is the fastest Run skill for the client's rate (anything else stays below 15/4 x 4 = 15 m/s).
    for (const skill of [0, 100, 400, 799, 801, 1000, 15000]) expect(getClientRunRate(0, skill) * RUN_ANIM_SPEED).toBeLessThan(18);
    expect(MARGIN_M).toBe(10 + 2 + 36);
    const at = (dx: number) => { const st = fakeStreamer(); new ArrivalRing(st, () => true).arrive(B, B, B * 192 + dx, B * 192 + 96, 0); return st.loadNowCalls; };
    expect(at(MARGIN_M)).toEqual([`${B},${B}`]); // exactly MARGIN_M from the west neighbour: not closer
    expect(new Set(at(MARGIN_M - 0.01))).toEqual(new Set([`${B},${B}`, `${B - 1},${B}`]));
  });

  it('the measuring spot (0xA9B3 at local 84, 100.6, Holtburg): syncCount 1 at MARGIN_M (it was 3 at 96 m)', () => {
    const [bx, by, lx, ly] = [0xa9, 0xb3, 84, 100.6];
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(bx, by, bx * 192 + lx, by * 192 + ly, 0);
    expect(ring.debugReadings.syncCount).toBe(1);
    expect(st.loadNowCalls).toEqual([`${bx},${by}`]);
    // Control: the old 96 m margin reached the west (84 m) and north (91.4 m) neighbours.
    const near96 = [[bx - 1, by], [bx + 1, by], [bx, by - 1], [bx, by + 1], [bx - 1, by + 1], [bx + 1, by + 1], [bx - 1, by - 1], [bx + 1, by - 1]]
      .filter(([x, y]) => distanceToBlock(x, y, bx * 192 + lx, by * 192 + ly) < 96);
    expect(near96).toEqual([[bx - 1, by], [bx, by + 1]]);
  });

  it('a ring holding a GROUND_INTERIOR_BLOCKS block builds ALL of it at once: nothing pending, no hold, no policy', () => {
    expect(GROUND_INTERIOR_BLOCKS.has(0xf784)).toBe(true);
    const [bx, by] = [0xf7, 0x85]; // 0xF784 is the south neighbour
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(bx, by, bx * 192 + 96, by * 192 + 96, 0);
    const want: string[] = [];
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) want.push(`${bx + dx},${by + dy}`);
    expect(new Set(st.loadNowCalls)).toEqual(new Set(want));
    expect(st.loadNowCalls.length).toBe(9);
    expect(ring.debugReadings).toMatchObject({ syncCount: 9, ringCount: 9, pendingCount: 0, holdMs: null }); // no hold was armed at all
    ring.endArrival(5, () => {}); // main.ts's endArrivalTunnel: nothing to anchor
    expect(ring.debugReadings).toMatchObject({ holdMs: null, continueDelayMs: null });
    expect(ring.holdTunnel(1)).toBe(false);
    expect(ring.pumpPolicy(bx * 192 + 96, by * 192 + 96)).toBeUndefined();
    // Even when a block did not come up shown (its files still streaming): nothing is held for it.
    const st2 = fakeStreamer({ throwOn: new Set([`${bx + 1},${by + 1}`]) });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ring2 = new ArrivalRing(st2, () => true);
      ring2.arrive(bx, by, bx * 192 + 96, by * 192 + 96, 0);
      expect(ring2.holdTunnel(1)).toBe(false);
      expect(ring2.pumpPolicy(bx * 192 + 96, by * 192 + 96)).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it('a listed block two blocks out whose reach covers the arrival is built at begin; the ring keeps the margin rule', () => {
    const [bx, by] = [0xf7, 0x86]; // ring 0xF6..0xF8 x 0x85..0x87: no listed block; 0xF784 (reach 425 m) is in the prefetch ring
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) expect(GROUND_INTERIOR_BLOCKS.has(((bx + dx) << 8) | (by + dy))).toBe(false);
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(bx, by, bx * 192 + 96, by * 192 + 96, 0);
    expect(st.loadNowCalls).toEqual([`${bx},${by}`, '247,132']); // the arrival block, then 0xF784
    expect(ring.debugReadings).toMatchObject({ syncCount: 2, ringCount: 9, pendingCount: 8 });
    expect(ring.holdTunnel(1)).toBe(true);
    // While pending, walking anywhere its reach covers makes 0xF784 mandatory; an unlisted block as far is not.
    const p = ring.pumpPolicy(bx * 192 + 96, by * 192 + 96)!;
    expect(p.mandatory(0xf7, 0x84)).toBe(true);
    expect(p.mandatory(0xf7, 0x88)).toBe(false);
  });

  it('a listed block whose reach does not cover the arrival is not built at begin, nor mandatory', () => {
    const [bx, by] = [0x48, 0x2f]; // 0x482D (reach 10.78 m) is two blocks south, 288 m from the block centre
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(bx, by, bx * 192 + 96, by * 192 + 96, 0);
    expect(st.loadNowCalls).toEqual([`${bx},${by}`]);
    expect(ring.pumpPolicy(bx * 192 + 96, by * 192 + 96)!.mandatory(0x48, 0x2d)).toBe(false);
    // Walking south toward it: mandatory strictly inside its reach + MARGIN_M from its north edge (y = 0x2E * 192).
    const reach = GROUND_INTERIOR_BLOCKS.get(0x482d)!;
    expect(ring.pumpPolicy(bx * 192 + 96, 0x2e * 192 + reach + MARGIN_M)!.mandatory(0x48, 0x2d)).toBe(false);
    expect(ring.pumpPolicy(bx * 192 + 96, 0x2e * 192 + reach + MARGIN_M - 0.01)!.mandatory(0x48, 0x2d)).toBe(true);
  });

  it('a listed block beyond the prefetch window is out of scope (the streamer never builds it, ring or not)', () => {
    const [bx, by] = [0xf7, 0x87]; // 0xF784 three blocks south; its 425 m reach covers the arrival point
    expect(distanceToReach(0xf7, 0x84, GROUND_INTERIOR_BLOCKS.get(0xf784)!, bx * 192 + 96, by * 192)).toBe(0);
    const st = fakeStreamer();
    new ArrivalRing(st, () => true).arrive(bx, by, bx * 192 + 96, by * 192, 0);
    expect(st.loadNowCalls).not.toContain('247,132');
  });

  it('the test ring around B is far from every listed block', () => {
    for (const k of RING()) { const [x, y] = k.split(',').map(Number); expect(GROUND_INTERIOR_BLOCKS.has((x << 8) | y)).toBe(false); }
    expect(listedBlocksReaching(B, B, 2, NEAR_X, NEAR_Z)).toEqual([]);
  });

  it('a map-edge arrival captures only in-map blocks', () => {
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(0, 0, 5, 5, 0);
    expect(ring.debugReadings.ringCount).toBe(4);
  });

  it('debugRingKeys: the captured ring\'s block keys (the exact collision-key check\'s ring); null before an arrival and with the switch off', () => {
    const st = fakeStreamer();
    let enabled = true;
    const ring = new ArrivalRing(st, () => enabled);
    expect(ring.debugRingKeys).toBeNull();
    ring.arrive(B, B, NEAR_X, NEAR_Z, 1000);
    const want = RING().map(k => { const [x, y] = k.split(',').map(Number); return (x << 8) | y; });
    expect([...ring.debugRingKeys!].sort((a, b) => a - b)).toEqual(want.sort((a, b) => a - b));
    expect(ring.debugRingKeys!.size).toBe(ring.debugReadings.ringCount);
    enabled = false;
    ring.arrive(B, B, NEAR_X, NEAR_Z, 2000);
    expect(ring.debugRingKeys).toBeNull();
  });

  const keysAround = (bx: number, by: number) => { const r: number[] = []; for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) r.push(((bx + dx) << 8) | (by + dy)); return r.sort((a, b) => a - b); };

  it('debugRingKeys after a whole-ring arrival (no hold, nothing pending): still the full 9-block ring', () => {
    const [bx, by] = [0xf7, 0x85]; // a ring holding GROUND_INTERIOR_BLOCKS 0xF784
    const ring = new ArrivalRing(fakeStreamer(), () => true);
    ring.arrive(bx, by, bx * 192 + 96, by * 192 + 96, 0);
    expect(ring.debugReadings).toMatchObject({ pendingCount: 0, holdMs: null });
    expect([...ring.debugRingKeys!].sort((a, b) => a - b)).toEqual(keysAround(bx, by));
  });

  it('debugRingKeys after a re-begin: the NEW arrival\'s ring replaces the old one', () => {
    const ring = new ArrivalRing(fakeStreamer(), () => true);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 1000);
    ring.arrive(B + 10, B + 10, (B + 10) * 192 + 96, (B + 10) * 192 + 96, 2000);
    expect([...ring.debugRingKeys!].sort((a, b) => a - b)).toEqual(keysAround(B + 10, B + 10));
  });
});

describe('(d) the tunnel hold waits for the ring', () => {
  it('stays true until all 9 ring blocks are shown, then goes false', () => {
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 1000);
    const rest = RING().filter(k => !st.shown.has(k));
    expect(rest.length).toBe(5);
    for (const [i, k] of rest.entries()) {
      expect(ring.holdTunnel(1000 + i * 100)).toBe(true);
      const [x, y] = k.split(',').map(Number);
      st.show(x, y);
    }
    expect(ring.holdTunnel(1600)).toBe(false);
    expect(ring.debugReadings).toMatchObject({ pendingCount: 0, flushFired: false, flushCount: 0, holdMs: 600 });
    expect(ring.pumpPolicy(NEAR_X, NEAR_Z)).toBeUndefined();
  });

  it('the per-frame policy: mandatory within MARGIN_M of the CURRENT position, eligible = ring only', () => {
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
    // The player walked to near block B's high corner.
    const p = ring.pumpPolicy(B * 192 + 192 - MARGIN_M / 2, B * 192 + 192 - MARGIN_M / 2)!;
    expect(p.budgetMs).toBe(ARRIVAL_BUDGET_MS);
    expect(p.mandatory(B + 1, B + 1)).toBe(true);
    expect(p.mandatory(B - 1, B - 1)).toBe(false);
    expect(p.eligible(B + 1, B - 1)).toBe(true);
    expect(p.eligible(B + 2, B)).toBe(false); // prefetch ring
  });

  it('the per-frame mandatory edge is strict at MARGIN_M from the player', () => {
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
    const at = (dx: number) => ring.pumpPolicy(B * 192 + 192 - dx, B * 192 + 96)!.mandatory(B + 1, B);
    expect(at(MARGIN_M)).toBe(false);
    expect(at(MARGIN_M - 0.01)).toBe(true);
  });
});

describe('(e) the deadline', () => {
  it('builds each remaining block with ONE loadNow at CONTINUE + 4500 ms, and the hold ends', () => {
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 1000);
    ring.continueBegan(1000);
    st.show(B + 1, B + 1);
    st.loadNowCalls.length = 0;
    expect(ring.holdTunnel(1000 + ARRIVAL_DEADLINE_MS - 1)).toBe(true);
    expect(st.loadNowCalls).toEqual([]);
    expect(ring.holdTunnel(1000 + ARRIVAL_DEADLINE_MS)).toBe(false);
    expect(new Set(st.loadNowCalls)).toEqual(new Set([`${B + 1},${B - 1}`, `${B + 1},${B}`, `${B - 1},${B + 1}`, `${B},${B + 1}`]));
    expect(st.loadNowCalls.length).toBe(4);
    expect(ring.debugReadings).toMatchObject({ flushFired: true, flushCount: 4, holdMs: ARRIVAL_DEADLINE_MS });
    // Never again.
    expect(ring.holdTunnel(1000 + ARRIVAL_DEADLINE_MS + 10)).toBe(false);
    ring.tick(1000 + ARRIVAL_DEADLINE_MS + 20);
    expect(st.loadNowCalls.length).toBe(4);
  });

  it('flushes even when the hold is never asked (hidden tab: the game loop\'s tick)', () => {
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
    ring.continueBegan(0);
    st.loadNowCalls.length = 0;
    ring.tick(ARRIVAL_DEADLINE_MS - 1);
    expect(st.loadNowCalls).toEqual([]);
    ring.tick(ARRIVAL_DEADLINE_MS);
    expect(st.loadNowCalls.length).toBe(5);
    expect(ring.holdTunnel(ARRIVAL_DEADLINE_MS + 1)).toBe(false);
  });

  it('a sealed-interior arrival: the same ring and policy, but no hold and no deadline flush', () => {
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0, true);
    ring.continueBegan(0); // the teleport's endArrivalTunnel: nothing to anchor
    expect(st.loadNowCalls.length).toBe(4);
    expect(ring.holdTunnel(1)).toBe(false);
    expect(ring.debugReadings.continueDelayMs).toBeNull();
    st.loadNowCalls.length = 0;
    ring.tick(ARRIVAL_DEADLINE_MS * 10);
    expect(st.loadNowCalls).toEqual([]);
    expect(ring.pumpPolicy(NEAR_X, NEAR_Z)).toBeDefined();
  });
});

describe('(f) the set never grows', () => {
  it('a block that was shown and is rebuilt (hidden again) does not re-arm the hold or the flush', () => {
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
    st.show(B + 1, B + 1);
    expect(ring.holdTunnel(10)).toBe(true); // prunes (B+1, B+1)
    st.hide(B + 1, B + 1); // a rebuild unloads it
    for (const k of RING()) { if (k !== `${B + 1},${B + 1}`) { const [x, y] = k.split(',').map(Number); st.show(x, y); } }
    expect(ring.holdTunnel(20)).toBe(false);
    st.hide(B, B); // a late rebuild after the hold ended
    st.loadNowCalls.length = 0;
    expect(ring.holdTunnel(ARRIVAL_DEADLINE_MS + 1)).toBe(false);
    ring.tick(ARRIVAL_DEADLINE_MS + 2);
    expect(st.loadNowCalls).toEqual([]);
    expect(ring.pumpPolicy(NEAR_X, NEAR_Z)).toBeUndefined();
  });

  it('only a new arrival re-arms it', () => {
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
    for (const k of RING()) { const [x, y] = k.split(',').map(Number); st.show(x, y); }
    expect(ring.holdTunnel(1)).toBe(false);
    ring.arrive(B + 5, B, (B + 5) * 192 + 20, B * 192 + 20, 100);
    expect(ring.holdTunnel(101)).toBe(true);
  });
});

describe('(g) TeleportAnimation driven by the hold', () => {
  /** CONTINUE length (s) for an arrival whose ring never finishes on its own; each flushed loadNow costs `costMs`. */
  function continueLength(costMs: number, startGameMs = 0): { continueS: number; flushS: number; flushAfterEndS: number | null } {
    const clock = { t: 0 };
    const st = fakeStreamer({ loadNowCostMs: costMs, clock });
    const ring = new ArrivalRing(st, () => true);
    const anim = new TeleportAnimation(() => 0.5);
    anim.begin(TeleportAnimState.Tunnel, 0);
    clock.t = 500;
    // The arrival's own sync builds are not part of CONTINUE (they run before end()).
    ring.arrive(B, B, NEAR_X, NEAR_Z, clock.t);
    clock.t += startGameMs; // the rest of startGame / the teleport, before EndTeleportAnimation
    const endAt = clock.t / 1000;
    anim.end(endAt);
    ring.continueBegan(clock.t); // main.ts endArrivalTunnel: the same moment
    let flushS = 0;
    let flushAfterEndS: number | null = null;
    for (let i = 0; i < 2000; i++) {
      clock.t += 16;
      const before = clock.t;
      const hold = ring.holdTunnel(clock.t);
      if (flushAfterEndS === null && ring.debugReadings.flushFired) flushAfterEndS = before / 1000 - endAt;
      flushS += (clock.t - before) / 1000;
      // animFrame 0: the 1.1-1.3 s animation window never opens, so only the caps release CONTINUE.
      anim.update(clock.t / 1000, 0, hold);
      if (anim.state === TeleportAnimState.TunnelFadeOut) return { continueS: clock.t / 1000 - endAt, flushS, flushAfterEndS };
    }
    throw new Error('CONTINUE never released');
  }

  it('no flush cost: CONTINUE ends at retail\'s 5 s cap', () => {
    const { continueS } = continueLength(0);
    expect(continueS).toBeLessThanOrEqual(5 + 0.016 + 1e-9);
  });

  it('a slow flush: CONTINUE <= 4.5 s + flush (+ one tick), never the 30 s warm cap', () => {
    const { continueS, flushS } = continueLength(400); // 5 blocks x 400 ms = 2 s flush
    expect(flushS).toBeCloseTo(2, 5);
    expect(continueS).toBeLessThanOrEqual(Math.max(5, ARRIVAL_DEADLINE_MS / 1000 + flushS) + 0.016 + 1e-9);
    expect(continueS).toBeGreaterThan(5);
  });

  it('a 2 s startGame before end(): the flush waits for CONTINUE + 4.5 s, and CONTINUE still ends at 5 s', () => {
    const { continueS, flushAfterEndS } = continueLength(0, 2000);
    expect(flushAfterEndS).not.toBeNull();
    expect(flushAfterEndS!).toBeGreaterThanOrEqual(ARRIVAL_DEADLINE_MS / 1000 - 1e-9);
    expect(flushAfterEndS!).toBeLessThan(ARRIVAL_DEADLINE_MS / 1000 + 0.016 + 1e-9);
    expect(continueS).toBeLessThanOrEqual(5 + 0.016 + 1e-9);
  });
});

describe('(l) the deadline is anchored at CONTINUE\'s start', () => {
  it('the hold lasts until end + 4500, not arrival + 4500', () => {
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
    ring.continueBegan(2000);
    st.loadNowCalls.length = 0;
    expect(ring.holdTunnel(ARRIVAL_DEADLINE_MS + 100)).toBe(true); // past arrival + 4500
    ring.tick(ARRIVAL_DEADLINE_MS + 100);
    expect(st.loadNowCalls).toEqual([]);
    expect(ring.holdTunnel(2000 + ARRIVAL_DEADLINE_MS - 1)).toBe(true);
    expect(ring.holdTunnel(2000 + ARRIVAL_DEADLINE_MS)).toBe(false);
    expect(st.loadNowCalls.length).toBe(5);
    expect(ring.debugReadings).toMatchObject({ continueDelayMs: 2000, holdMs: 2000 + ARRIVAL_DEADLINE_MS, flushFired: true });
  });

  it('the safety cap fires when end is never called (hold and tick)', () => {
    for (const via of ['hold', 'tick'] as const) {
      const st = fakeStreamer();
      const ring = new ArrivalRing(st, () => true);
      ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
      st.loadNowCalls.length = 0;
      expect(ring.holdTunnel(ARRIVAL_SAFETY_CAP_MS - 1)).toBe(true);
      if (via === 'hold') expect(ring.holdTunnel(ARRIVAL_SAFETY_CAP_MS)).toBe(false);
      else ring.tick(ARRIVAL_SAFETY_CAP_MS);
      expect(st.loadNowCalls.length).toBe(5);
      expect(ring.holdTunnel(ARRIVAL_SAFETY_CAP_MS + 1)).toBe(false);
      expect(ring.pumpPolicy(NEAR_X, NEAR_Z)).toBeUndefined();
    }
    expect(ARRIVAL_SAFETY_CAP_MS).toBe(15000);
  });

  it('a very late end cannot push the deadline past the cap', () => {
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
    ring.continueBegan(12000);
    expect(ring.holdTunnel(ARRIVAL_SAFETY_CAP_MS - 1)).toBe(true);
    expect(ring.holdTunnel(ARRIVAL_SAFETY_CAP_MS)).toBe(false);
  });

  it('only the first end per arrival counts (a stray later one cannot extend the hold)', () => {
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
    ring.continueBegan(1000);
    ring.continueBegan(3000);
    expect(ring.debugReadings.continueDelayMs).toBe(1000);
    expect(ring.holdTunnel(1000 + ARRIVAL_DEADLINE_MS)).toBe(false);
  });

  it('a second arrival resets the anchor', () => {
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
    ring.continueBegan(1000); // first arrival's deadline: 5500
    ring.arrive(B + 5, B, (B + 5) * 192 + MARGIN_M / 2, B * 192 + MARGIN_M / 2, 3000);
    st.loadNowCalls.length = 0;
    expect(ring.holdTunnel(1000 + ARRIVAL_DEADLINE_MS + 100)).toBe(true); // not the first arrival's deadline
    expect(ring.debugReadings.continueDelayMs).toBeNull();
    ring.continueBegan(4000); // second arrival's end: deadline 8500
    expect(ring.holdTunnel(4000 + ARRIVAL_DEADLINE_MS - 1)).toBe(true);
    expect(ring.holdTunnel(4000 + ARRIVAL_DEADLINE_MS)).toBe(false);
    expect(ring.debugReadings.continueDelayMs).toBe(1000);
  });

  it('endArrival (main.ts endArrivalTunnel) arms the deadline BEFORE ending the portal space, and ends it exactly once', () => {
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
    const seen: Array<number | null> = [];
    ring.endArrival(2000, () => { seen.push(ring.debugReadings.continueDelayMs); });
    expect(seen).toEqual([2000]); // called once, with the anchor already set
    st.loadNowCalls.length = 0;
    expect(ring.holdTunnel(2000 + ARRIVAL_DEADLINE_MS - 1)).toBe(true);
    expect(ring.holdTunnel(2000 + ARRIVAL_DEADLINE_MS)).toBe(false); // end + 4500, not the 15 s cap
    expect(st.loadNowCalls.length).toBe(5);
  });

  it('endArrival with the switch off (and on a sealed arrival) still ends the portal space once', () => {
    for (const [enabled, sealed] of [[false, false], [true, true]] as const) {
      const ring = new ArrivalRing(fakeStreamer(), () => enabled);
      ring.arrive(B, B, NEAR_X, NEAR_Z, 0, sealed);
      let calls = 0;
      ring.endArrival(10, () => { calls++; });
      expect(calls).toBe(1);
      expect(ring.holdTunnel(11)).toBe(false);
    }
  });

  it('switch off: continueBegan does nothing and the hold stays false', () => {
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => false);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
    ring.continueBegan(0);
    expect(ring.holdTunnel(1)).toBe(false);
    expect(st.calls).toEqual([`loadAround ${B},${B}`]);
  });
});

describe('(h) the switch', () => {
  it('arrivalSliceOn: =0 off everywhere; =1 on only where URL overrides are honoured; DreamWeave default on', () => {
    expect(ARRIVAL_SLICE_DREAMWEAVE_DEFAULT).toBe(true);
    const on = (search: string, dreamWeave: boolean, urlOverrides: boolean, dreamWeaveDefault?: boolean) =>
      arrivalSliceOn({ search, dreamWeave, urlOverrides, ...(dreamWeaveDefault === undefined ? {} : { dreamWeaveDefault }) });
    expect(on('', true, false)).toBe(true);
    expect(on('', false, true)).toBe(false);
    expect(on('?arrivalslice=1', false, true)).toBe(true);
    expect(on('?arrivalslice=TRUE', false, true)).toBe(true);
    expect(on('?arrivalslice=1', false, false)).toBe(false);
    expect(on('?arrivalslice=1', true, false)).toBe(true);
    expect(on('?arrivalslice=1', true, true)).toBe(true);
    // The explicit default: off keeps working when a build pins it, and =0 turns it off on every build.
    expect(on('', true, false, false)).toBe(false);
    expect(on('', true, false, true)).toBe(true);
    expect(on('', false, false, true)).toBe(false);
    // A deployed build (no URL overrides) can still turn it off.
    expect(on('?arrivalslice=0', true, false)).toBe(false);
    for (const v of ['0', 'false', 'OFF', 'no']) {
      expect(on(`?arrivalslice=${v}`, true, false)).toBe(false);
      expect(on(`?arrivalslice=${v}`, true, true, true)).toBe(false);
      expect(on(`?arrivalslice=${v}`, false, true)).toBe(false);
    }
  });

  it('switch off: arrive calls loadAround exactly as before, no policy, and the hold is always false', () => {
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => false);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
    expect(st.calls).toEqual([`loadAround ${B},${B}`]);
    for (const t of [0, 1, ARRIVAL_DEADLINE_MS, ARRIVAL_DEADLINE_MS * 10]) {
      expect(ring.holdTunnel(t)).toBe(false);
      ring.tick(t);
    }
    expect(ring.pumpPolicy(NEAR_X, NEAR_Z)).toBeUndefined();
    // The sealed-interior hook does nothing (upstream never called loadAround there).
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0, true);
    expect(st.calls).toEqual([`loadAround ${B},${B}`]);
  });

  it('an arrival with the switch off cancels a pending ring from an earlier (on) arrival', () => {
    let enabled = true;
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => enabled);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
    enabled = false;
    ring.arrive(B, B, NEAR_X, NEAR_Z, 10);
    expect(ring.holdTunnel(11)).toBe(false);
    expect(ring.pumpPolicy(NEAR_X, NEAR_Z)).toBeUndefined();
  });
});

/** The real LandblockObjectStreamer over empty blocks (no LandblockInfo, no scenery): each block builds in one step. */
function realStreamer() {
  let t = 0;
  const pool: BlockInstancePool = { addBlock: () => {}, removeBlock: () => {}, setVisible: () => {} };
  const deps = {
    cellDb: { getFileData: () => null },
    addToScene: () => {}, removeFromScene: () => {}, setTerrainVisible: () => {},
    sceneryPool: pool, staticsPool: pool, buildingsPool: pool,
    warn: { warn: (d: string) => { throw new Error(`unexpected streaming warning: ${d}`); } },
    onCollisionMeshesChanged: () => {},
    loadRadius: 1,
    budgetMs: 1e9,
    now: () => t,
  } as unknown as LandblockObjectStreamerDeps;
  return { streamer: new LandblockObjectStreamer(deps), advance: (ms: number) => { t += ms; } };
}

describe('(i) with the real LandblockObjectStreamer', () => {
  it('pump passes the policy through to the scheduler', () => {
    const none: LoadPolicy = { mandatory: () => false, eligible: () => false, budgetMs: 0 };
    const a = realStreamer();
    a.streamer.pump(B, B, undefined, none);
    expect(a.streamer.isBlockLoaded(B, B)).toBe(false);
    const b = realStreamer();
    b.streamer.pump(B, B);
    expect(b.streamer.isBlockShown(B, B)).toBe(true); // control: the sync radius builds it
  });

  it('an arrival builds the ring under the policy before any prefetch block, then the hold drops', () => {
    const { streamer } = realStreamer();
    const ring = new ArrivalRing(streamer, () => true);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
    expect(streamer.isBlockShown(B, B)).toBe(true);
    expect(streamer.isBlockShown(B + 1, B + 1)).toBe(false);
    expect(ring.holdTunnel(1)).toBe(true);
    streamer.pump(B, B, undefined, ring.pumpPolicy(NEAR_X, NEAR_Z));
    for (const k of RING()) { const [x, y] = k.split(',').map(Number); expect(streamer.isBlockShown(x, y)).toBe(true); }
    expect(streamer.isBlockLoaded(B + 2, B)).toBe(false); // the prefetch ring waited
    expect(ring.holdTunnel(2)).toBe(false);
    expect(ring.pumpPolicy(NEAR_X, NEAR_Z)).toBeUndefined();
    streamer.pump(B, B, undefined, ring.pumpPolicy(NEAR_X, NEAR_Z));
    expect(streamer.isBlockLoaded(B + 2, B)).toBe(true);
    expect(streamer.isBlockShown(B + 2, B)).toBe(false); // built hidden
  });
});

describe('(j) a throwing loadNow never wedges the tunnel', () => {
  it('the deadline flush: holdTunnel returns false without throwing, every remaining block still gets loadNow, and stays false', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const bad = `${B + 1},${B - 1}`;
      const st = fakeStreamer({ throwOn: new Set([bad]) });
      const ring = new ArrivalRing(st, () => true);
      ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
      ring.continueBegan(0);
      st.loadNowCalls.length = 0;
      let hold: boolean | undefined;
      expect(() => { hold = ring.holdTunnel(ARRIVAL_DEADLINE_MS); }).not.toThrow();
      expect(hold).toBe(false);
      expect(new Set(st.loadNowCalls)).toEqual(new Set(RING().filter(k => !['99,99', '99,100', '100,99', '100,100'].includes(k))));
      expect(st.loadNowCalls.length).toBe(5);
      expect(ring.holdTunnel(ARRIVAL_DEADLINE_MS + 1)).toBe(false);
      expect(ring.debugReadings).toMatchObject({ flushFired: true, flushCount: 5, pendingCount: 0 });
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('the game loop\'s tick flush survives a throw too', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const st = fakeStreamer({ throwOn: new Set([`${B + 1},${B + 1}`]) });
      const ring = new ArrivalRing(st, () => true);
      ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
      ring.continueBegan(0);
      st.loadNowCalls.length = 0;
      expect(() => ring.tick(ARRIVAL_DEADLINE_MS)).not.toThrow();
      expect(st.loadNowCalls.length).toBe(5);
      expect(ring.holdTunnel(ARRIVAL_DEADLINE_MS + 1)).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it('a second arrival whose sync loadNow throws never keeps the first arrival\'s deadline', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const B2 = B + 5;
      const throwOn = new Set<string>();
      const st = fakeStreamer({ throwOn });
      const ring = new ArrivalRing(st, () => true);
      ring.arrive(B, B, NEAR_X, NEAR_Z, 0); // deadline 4500, hold active
      ring.continueBegan(0);
      expect(ring.holdTunnel(1)).toBe(true);
      throwOn.add(`${B2},${B2}`);
      try { ring.arrive(B2, B2, B2 * 192 + 20, B2 * 192 + 20, 3000); } catch { /* either outcome below is acceptable */ }
      st.loadNowCalls.length = 0;
      // Past the FIRST arrival's deadline: no flush may fire for it.
      ring.holdTunnel(ARRIVAL_DEADLINE_MS + 100);
      ring.tick(ARRIVAL_DEADLINE_MS + 100);
      expect(st.loadNowCalls).toEqual([]);
      expect(ring.debugReadings.flushFired).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('(k) tools/probe-block-overhang: the overhang measure behind MARGIN_M', () => {
  it('a box or disk inside the square overhangs 0; past an edge, by its farthest point', () => {
    const x0 = B * 192, y0 = B * 192;
    expect(boxOverhang(B, B, x0 + 10, y0 + 10, x0 + 50, y0 + 50)).toBe(0);
    expect(boxOverhang(B, B, x0 + 180, y0 + 10, x0 + 195, y0 + 20)).toBeCloseTo(3, 9); // 3 m past the east edge
    expect(boxOverhang(B, B, x0 - 3, y0 - 4, x0 + 1, y0 + 1)).toBeCloseTo(5, 9); // the SW corner: 3-4-5
    expect(boxOverhang(B, B, x0 + 190, y0 + 190, x0 + 194, y0 + 196)).toBeCloseTo(Math.hypot(2, 4), 9); // only the NE corner reaches that far
    expect(diskOverhang(B, B, x0 + 96, y0 + 96, 50)).toBe(0);
    expect(diskOverhang(B, B, x0 + 190, y0 + 96, 5)).toBeCloseTo(3, 6);
    expect(diskOverhang(B, B, x0 + 192, y0 + 192, 2)).toBeCloseTo(2, 6); // centred on the NE corner
    // The rim is swept all round: past the west, south and north edges too.
    expect(diskOverhang(B, B, x0 + 2, y0 + 96, 5)).toBeCloseTo(3, 6);
    expect(diskOverhang(B, B, x0 + 96, y0 + 2, 5)).toBeCloseTo(3, 6);
    expect(diskOverhang(B, B, x0 + 96, y0 + 190, 5)).toBeCloseTo(3, 6);
  });
});

describe('(m) the probe\'s height verdict and Z range (behind GROUND_INTERIOR_BLOCKS)', () => {
  it('buried at 3 m or more under the lowest terrain; floating at 5 m or more over the highest; else ground', () => {
    expect(heightVerdict(-20, -3, 0, 10)).toBe('buried'); // top exactly 3 m under
    expect(heightVerdict(-20, -2.99, 0, 10)).toBe('ground');
    expect(heightVerdict(15, 20, 0, 10)).toBe('floating'); // bottom exactly 5 m over
    expect(heightVerdict(14.99, 20, 0, 10)).toBe('ground');
    expect(heightVerdict(-5.6, -1.6, 0, 0)).toBe('ground'); // the shallow 0xF784 rooms count (erring safe)
  });

  it('no terrain under the overhang (off the map / no data) is ground, never buried', () => {
    expect(heightVerdict(-500, -400, Infinity, -Infinity)).toBe('ground');
    expect(heightVerdict(400, 500, Infinity, -Infinity)).toBe('ground');
  });

  it('bspZRange carries every vertex through the frame: rotation, scale, origin', () => {
    // One polygon on a child node; the root holds another (shared polygons are counted once).
    const shared = { vertices: [{ x: 0, y: 1, z: 0 }, { x: 0, y: -2, z: 0 }] };
    const root = { polygons: [shared], posNode: { polygons: [shared, { vertices: [{ x: 5, y: 0, z: 0.5 }] }] } };
    // 90 degrees about +X: (x, y, z) -> (x, -z, y), so z' = y. Scale 2, origin z 10.
    const q = { w: Math.SQRT1_2, x: Math.SQRT1_2, y: 0, z: 0 };
    const r = bspZRange(root, { x: 0, y: 0, z: 10 }, q, 2);
    expect(r.max).toBeCloseTo(10 + 2 * 1, 9);
    expect(r.min).toBeCloseTo(10 + 2 * -2, 9);
    // Identity frame: z itself.
    const id = bspZRange(root, { x: 0, y: 0, z: 0 }, { w: 1, x: 0, y: 0, z: 0 }, 1);
    expect([id.min, id.max]).toEqual([0, 0.5]);
  });

  it('reach values round UP to the centimetre', () => {
    expect(reachCeil(10.771)).toBe(10.78);
    expect(reachCeil(425.24)).toBe(425.24);
  });
});

describe('(n) ONE_FRAME_RUN_M covers every run rate the client can reach', () => {
  it('Run skill 0-3000 x burden 0-2 (rested and exhausted): speed x HUGE_QUANTUM <= ONE_FRAME_RUN_M', () => {
    let worst = 0;
    for (let skill = 0; skill <= 3000; skill++) {
      for (let b = 0; b <= 20; b++) {
        for (const exhausted of [false, true]) {
          const m = getPlayerRunRate(b / 10, skill, exhausted) * RUN_ANIM_SPEED * HUGE_QUANTUM;
          if (m > worst) worst = m;
        }
      }
    }
    expect(worst).toBeLessThanOrEqual(ONE_FRAME_RUN_M);
    expect(worst).toBe(36); // reached at Run 800, unburdened
  });
});

describe('(o) first pump skip (?firstpumpskip=, release-frame split candidate 4)', () => {
  const skipRing = (st: ArrivalRingStreamer, skip = true, enabled = true) => new ArrivalRing(st, () => enabled, { firstPumpSkip: () => skip });

  it('the first policy after begin has budget 0, the second the normal budget; the reading says so', () => {
    const st = fakeStreamer();
    const ring = skipRing(st);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
    expect(ring.debugReadings.firstPumpSkipped).toBe(false); // nothing skipped yet
    const first = ring.pumpPolicy(NEAR_X, NEAR_Z)!;
    expect(first.budgetMs).toBe(0);
    expect(ring.debugReadings.firstPumpSkipped).toBe(true);
    // The same mandatory / eligible rules as the normal policy.
    const second = ring.pumpPolicy(NEAR_X, NEAR_Z)!;
    expect(second.budgetMs).toBe(ARRIVAL_BUDGET_MS);
    for (const [x, y] of [[B + 1, B + 1], [B - 1, B - 1], [B + 2, B], [B, B]]) {
      expect(first.mandatory(x, y)).toBe(second.mandatory(x, y));
      expect(first.eligible(x, y)).toBe(second.eligible(x, y));
    }
    expect(ring.pumpPolicy(NEAR_X, NEAR_Z)!.budgetMs).toBe(ARRIVAL_BUDGET_MS);
    expect(ring.debugReadings.firstPumpSkipped).toBe(true);
  });

  it('with the real streamer and scheduler: budget 0 builds nothing optional, but mandatory blocks still drain', () => {
    const corner = (n: number) => B * 192 + 192 - n; // near block B's high corner
    // Arrive at the block centre: only B syncs. The first pump is from near the high corner.
    const a = realStreamer();
    const ring = skipRing(a.streamer);
    ring.arrive(B, B, B * 192 + 96, B * 192 + 96, 0);
    a.streamer.pump(B, B, undefined, ring.pumpPolicy(corner(MARGIN_M / 2), corner(MARGIN_M / 2)));
    const shownA = RING().filter(k => { const [x, y] = k.split(',').map(Number); return a.streamer.isBlockShown(x, y); });
    // B plus the three blocks within MARGIN_M of the corner: mandatory, so built with budget 0.
    expect(new Set(shownA)).toEqual(new Set([`${B},${B}`, `${B + 1},${B + 1}`, `${B + 1},${B}`, `${B},${B + 1}`]));
    expect(ring.holdTunnel(1)).toBe(true);
    // The next pump has the normal budget and finishes the ring.
    a.streamer.pump(B, B, undefined, ring.pumpPolicy(corner(MARGIN_M / 2), corner(MARGIN_M / 2)));
    for (const k of RING()) { const [x, y] = k.split(',').map(Number); expect(a.streamer.isBlockShown(x, y)).toBe(true); }
    expect(ring.holdTunnel(2)).toBe(false);
    // Control, switch off: the same first pump builds the whole ring.
    const b = realStreamer();
    const ringB = skipRing(b.streamer, false);
    ringB.arrive(B, B, B * 192 + 96, B * 192 + 96, 0);
    b.streamer.pump(B, B, undefined, ringB.pumpPolicy(corner(MARGIN_M / 2), corner(MARGIN_M / 2)));
    for (const k of RING()) { const [x, y] = k.split(',').map(Number); expect(b.streamer.isBlockShown(x, y)).toBe(true); }
    expect(ringB.debugReadings.firstPumpSkipped).toBe(false);
  });

  it('a re-begin re-arms the skip', () => {
    const st = fakeStreamer();
    const ring = skipRing(st);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
    expect(ring.pumpPolicy(NEAR_X, NEAR_Z)!.budgetMs).toBe(0);
    expect(ring.pumpPolicy(NEAR_X, NEAR_Z)!.budgetMs).toBe(ARRIVAL_BUDGET_MS);
    ring.arrive(B + 5, B, (B + 5) * 192 + 96, B * 192 + 96, 100);
    expect(ring.debugReadings.firstPumpSkipped).toBe(false);
    expect(ring.pumpPolicy((B + 5) * 192 + 96, B * 192 + 96)!.budgetMs).toBe(0);
    expect(ring.debugReadings.firstPumpSkipped).toBe(true);
    expect(ring.pumpPolicy((B + 5) * 192 + 96, B * 192 + 96)!.budgetMs).toBe(ARRIVAL_BUDGET_MS);
  });

  it('a whole-ring arrival (no policy) consumes the skip without reporting one', () => {
    const [bx, by] = [0xf7, 0x85]; // 0xF784 (GROUND_INTERIOR_BLOCKS) is the south neighbour
    const st = fakeStreamer();
    const ring = skipRing(st);
    ring.arrive(bx, by, bx * 192 + 96, by * 192 + 96, 0);
    expect(ring.pumpPolicy(bx * 192 + 96, by * 192 + 96)).toBeUndefined();
    expect(ring.debugReadings.firstPumpSkipped).toBe(false);
  });

  it('switch off: every policy has the normal budget; arrivalslice off: no policy at all, loadAround as before', () => {
    for (const opts of [undefined, { firstPumpSkip: () => false }]) {
      const st = fakeStreamer();
      const ring = new ArrivalRing(st, () => true, opts);
      ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
      expect(ring.pumpPolicy(NEAR_X, NEAR_Z)!.budgetMs).toBe(ARRIVAL_BUDGET_MS);
      expect(ring.debugReadings.firstPumpSkipped).toBe(false);
    }
    const st = fakeStreamer();
    const ring = skipRing(st, true, false);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
    expect(st.calls).toEqual([`loadAround ${B},${B}`]);
    expect(ring.pumpPolicy(NEAR_X, NEAR_Z)).toBeUndefined();
    expect(ring.debugReadings.firstPumpSkipped).toBe(false);
    // An off arrival after an armed one disarms it: a later on arrival starts fresh.
    let enabled = true;
    const st2 = fakeStreamer();
    const ring2 = new ArrivalRing(st2, () => enabled, { firstPumpSkip: () => true });
    ring2.arrive(B, B, NEAR_X, NEAR_Z, 0);
    enabled = false;
    ring2.arrive(B, B, NEAR_X, NEAR_Z, 10);
    expect(ring2.pumpPolicy(NEAR_X, NEAR_Z)).toBeUndefined();
  });

  it('the switch: default on in DreamWeave, the shared parser\'s value sets, off upstream and off on this (URL-less) page', () => {
    expect(FIRST_PUMP_SKIP_DREAMWEAVE_DEFAULT).toBe(true);
    const on = (search: string, dreamWeave: boolean, urlOverrides: boolean) =>
      perfSwitchOn('firstpumpskip', { search, dreamWeave, urlOverrides, dreamWeaveDefault: FIRST_PUMP_SKIP_DREAMWEAVE_DEFAULT });
    expect(on('', true, true)).toBe(true);
    expect(on('', true, false)).toBe(true);
    expect(on('', false, true)).toBe(false);
    expect(on('?firstpumpskip=1', true, true)).toBe(true);
    expect(on('?firstpumpskip=1', false, false)).toBe(false);
    expect(on('?firstpumpskip=0', true, true)).toBe(false);
    expect(on('?firstpumpskip=0', true, false)).toBe(false);
    expect(on('?firstpumpskip=0', false, true)).toBe(false);
    expect(firstPumpSkipOn()).toBe(false);
  });
});

describe('(p) collision-first: the scheduler\'s visual jobs', () => {
  /** A visual job of `n` steps that logs each one; `shown` is set when it ends. */
  function visualJob(log: string[], name: string, n: number) {
    const state = { shown: false };
    const it = (function* () {
      for (let i = 0; i < n; i++) { log.push(`${name}:${i}`); yield; }
      state.shown = true;
    })();
    return { it, state };
  }

  it('a visual job is never mandatory: not by the policy, not by the sync radius', () => {
    const w = fakeWorld(3);
    const log: string[] = [];
    const s = new LandblockLoadScheduler(w.factory, { budgetMs: 0, now: w.now, syncRadius: 1 });
    const v = visualJob(log, 'v', 2);
    s.requestVisual(10, 10, v.it);
    s.pump(10, 10); // the player's own block, sync radius 1, budget 0
    expect(log).toEqual([]);
    s.pump(10, 10, undefined, { mandatory: () => true, eligible: () => true, budgetMs: 0 });
    expect(log).toEqual([]);
    expect(s.queuedCount).toBe(1);
    // Under a budget it runs like any job, nearest first.
    s.pump(10, 10, undefined, { mandatory: () => false, eligible: () => true, budgetMs: 100 });
    expect(log).toEqual(['v:0', 'v:1']);
    expect(v.state.shown).toBe(true);
    expect(s.queuedCount).toBe(0);
  });

  it('complete() finishes a waiting visual job (a deadline loadNow cannot leave the block hidden); a waiting full job is still only dropped', () => {
    const w = fakeWorld(3);
    const log: string[] = [];
    const s = new LandblockLoadScheduler(w.factory, { budgetMs: 0, now: w.now });
    const v = visualJob(log, 'v', 3);
    s.requestVisual(10, 10, v.it);
    s.request(20, 20, 0);
    s.complete(10, 10);
    expect(log).toEqual(['v:0', 'v:1', 'v:2']);
    expect(v.state.shown).toBe(true);
    s.complete(20, 20);
    expect(w.started).toEqual([]);
    expect(s.queuedCount).toBe(0);
  });

  it('complete() also finishes a visual job in progress', () => {
    const w = fakeWorld(3);
    const log: string[] = [];
    let t = 0;
    const s = new LandblockLoadScheduler(w.factory, { budgetMs: 2, now: () => ++t });
    const v = visualJob(log, 'v', 4);
    s.requestVisual(10, 10, v.it);
    s.pump(10, 10, undefined, { mandatory: () => false, eligible: () => true, budgetMs: 2 });
    expect(log).toEqual(['v:0']);
    s.complete(10, 10);
    expect(v.state.shown).toBe(true);
    expect(s.queuedCount).toBe(0);
  });

  it('cancelOutside keeps a visual job; cancelVisual drops it, waiting or in progress, and nothing else', () => {
    const w = fakeWorld(3);
    const log: string[] = [];
    let t = 0;
    const s = new LandblockLoadScheduler(w.factory, { budgetMs: 2, now: () => ++t });
    const v = visualJob(log, 'v', 4);
    s.requestVisual(10, 10, v.it);
    s.request(10, 11, 0);
    s.cancelOutside(50, 50, 1);
    expect(s.isQueued(10, 10)).toBe(true);
    expect(s.isQueued(10, 11)).toBe(false);
    s.cancelVisual(10, 10);
    expect(s.queuedCount).toBe(0);
    // In progress.
    const v2 = visualJob(log, 'w', 4);
    s.requestVisual(12, 12, v2.it);
    s.request(13, 13, 0);
    s.pump(12, 12, undefined, { mandatory: () => false, eligible: (x) => x === 12, budgetMs: 2 });
    expect(log).toEqual(['w:0']);
    s.cancelVisual(12, 12);
    s.cancelVisual(13, 13); // a full job is not a visual job: kept
    expect(s.isQueued(12, 12)).toBe(false);
    expect(s.isQueued(13, 13)).toBe(true);
    s.flush(12, 12);
    expect(log).toEqual(['w:0']);
    expect(v2.state.shown).toBe(false);
  });

  it('no visual jobs and no policy: the step order is still origin/main\'s golden', () => {
    expect(goldenScenario()).toBe(GOLDEN_ORDER);
  });
});

/** fakeStreamer plus loadCollisionNow: collision now, the block shown only when its visual job runs (`runVisual`). */
function cfStreamer(opts: { throwOn?: Set<string> } = {}) {
  const base = fakeStreamer({ throwOn: opts.throwOn });
  const jobs = new Set<string>();
  const collision: string[] = [];
  return Object.assign(base, {
    jobs, collisionNowCalls: collision,
    loadCollisionNow: (x: number, y: number) => {
      base.calls.push(`loadCollisionNow ${x},${y}`);
      collision.push(`${x},${y}`);
      if (opts.throwOn?.has(`${x},${y}`)) throw new Error(`build failed ${x},${y}`);
      jobs.add(`${x},${y}`);
      return true;
    },
    runVisual(x: number, y: number) { if (jobs.delete(`${x},${y}`)) base.shown.add(`${x},${y}`); },
  });
}

describe('(p) collision-first: the arrival ring', () => {
  const cfRing = (st: ArrivalRingStreamer, on = true, enabled = true) => new ArrivalRing(st, () => enabled, { collisionFirst: () => on });

  it('a held arrival builds the sync set with loadCollisionNow (the same blocks loadNow got), and reports it', () => {
    const st = cfStreamer();
    const ring = cfRing(st);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
    expect(new Set(st.collisionNowCalls)).toEqual(new Set([`${B - 1},${B - 1}`, `${B - 1},${B}`, `${B},${B - 1}`, `${B},${B}`]));
    expect(st.loadNowCalls).toEqual([]);
    expect(ring.debugReadings).toMatchObject({ collisionFirst: true, visualJobs: 4, syncCount: 4, pendingCount: 9 });
    // Control (switch off): the same set through loadNow.
    const off = cfStreamer();
    const ringOff = cfRing(off, false);
    ringOff.arrive(B, B, NEAR_X, NEAR_Z, 0);
    expect(new Set(off.loadNowCalls)).toEqual(new Set(st.collisionNowCalls));
    expect(off.collisionNowCalls).toEqual([]);
    expect(ringOff.debugReadings).toMatchObject({ collisionFirst: false, visualJobs: 0, pendingCount: 5 });
  });

  it('the hold stays true until every sync block\'s visual job has run', () => {
    const st = cfStreamer();
    const ring = cfRing(st);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
    for (const k of RING()) { if (!st.jobs.has(k)) { const [x, y] = k.split(',').map(Number); st.show(x, y); } }
    const jobs = [...st.jobs];
    for (const [i, k] of jobs.entries()) {
      expect(ring.holdTunnel(10 + i)).toBe(true);
      const [x, y] = k.split(',').map(Number);
      st.runVisual(x, y);
    }
    expect(ring.holdTunnel(100)).toBe(false);
    expect(ring.debugReadings.flushFired).toBe(false);
  });

  it('whole-ring, sealed, switch-off and listed-outside-the-ring builds keep loadNow', () => {
    // Whole ring (0xF784 is the south neighbour).
    const whole = cfStreamer();
    cfRing(whole).arrive(0xf7, 0x85, 0xf7 * 192 + 96, 0x85 * 192 + 96, 0);
    expect(whole.collisionNowCalls).toEqual([]);
    expect(whole.loadNowCalls.length).toBe(9);
    // Sealed: no hold.
    const sealed = cfStreamer();
    const rs = cfRing(sealed);
    rs.arrive(B, B, NEAR_X, NEAR_Z, 0, true);
    expect(sealed.collisionNowCalls).toEqual([]);
    expect(sealed.loadNowCalls.length).toBe(4);
    expect(rs.debugReadings.collisionFirst).toBe(false);
    // A listed block outside the ring (0xF784, two blocks south of 0xF786): loadNow; the arrival block collision-first.
    const listed = cfStreamer();
    cfRing(listed).arrive(0xf7, 0x86, 0xf7 * 192 + 96, 0x86 * 192 + 96, 0);
    expect(listed.collisionNowCalls).toEqual(['247,134']);
    expect(listed.loadNowCalls).toEqual(['247,132']);
    // arrivalslice off: loadAround as before.
    const sliceOff = cfStreamer();
    cfRing(sliceOff, true, false).arrive(B, B, NEAR_X, NEAR_Z, 0);
    expect(sliceOff.calls).toEqual([`loadAround ${B},${B}`]);
    // A streamer without loadCollisionNow: loadNow.
    const plain = fakeStreamer();
    const rp = cfRing(plain);
    rp.arrive(B, B, NEAR_X, NEAR_Z, 0);
    expect(plain.loadNowCalls.length).toBe(4);
    expect(rp.debugReadings.collisionFirst).toBe(false);
  });

  it('a throwing loadCollisionNow is reported, counts no job, and the block stays pending for the pump / flush', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const st = cfStreamer({ throwOn: new Set([`${B},${B}`]) });
      const ring = cfRing(st);
      expect(() => ring.arrive(B, B, B * 192 + 96, B * 192 + 96, 0)).not.toThrow();
      expect(ring.debugReadings).toMatchObject({ collisionFirst: true, visualJobs: 0, syncCount: 1 });
      expect(ring.holdTunnel(1)).toBe(true);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('with the real streamer: begin registers the block hidden, the pump\'s visual job shows it, then the hold drops', () => {
    const { streamer } = realStreamer();
    const ring = cfRing(streamer);
    ring.arrive(B, B, B * 192 + 96, B * 192 + 96, 0);
    expect(streamer.isBlockLoaded(B, B)).toBe(true);
    expect(streamer.isBlockShown(B, B)).toBe(false);
    expect(ring.debugReadings).toMatchObject({ collisionFirst: true, visualJobs: 1 });
    expect(ring.holdTunnel(1)).toBe(true);
    streamer.pump(B, B, undefined, ring.pumpPolicy(B * 192 + 96, B * 192 + 96));
    for (const k of RING()) { const [x, y] = k.split(',').map(Number); expect(streamer.isBlockShown(x, y)).toBe(true); }
    expect(ring.holdTunnel(2)).toBe(false);
  });

  it('with the real streamer and firstpumpskip: the visual job waits one frame (budget 0), then runs', () => {
    const { streamer } = realStreamer();
    const ring = new ArrivalRing(streamer, () => true, { collisionFirst: () => true, firstPumpSkip: () => true });
    ring.arrive(B, B, B * 192 + 96, B * 192 + 96, 0);
    streamer.pump(B, B, undefined, ring.pumpPolicy(B * 192 + 96, B * 192 + 96));
    expect(streamer.isBlockShown(B, B)).toBe(false); // the arrival block is mandatory by distance, but a visual job never is
    streamer.pump(B, B, undefined, ring.pumpPolicy(B * 192 + 96, B * 192 + 96));
    expect(streamer.isBlockShown(B, B)).toBe(true);
  });

  it('with the real streamer: the deadline flush leaves every ring block shown, the sync block included', () => {
    const { streamer } = realStreamer();
    const ring = cfRing(streamer);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 0);
    ring.continueBegan(0);
    expect(ring.holdTunnel(ARRIVAL_DEADLINE_MS)).toBe(false);
    expect(ring.debugReadings.flushFired).toBe(true);
    for (const k of RING()) { const [x, y] = k.split(',').map(Number); expect(streamer.isBlockShown(x, y)).toBe(true); }
  });

  it('the switch: default on in DreamWeave, off upstream, =0 off everywhere, and off on this (URL-less) page', () => {
    expect(COLLISION_FIRST_DREAMWEAVE_DEFAULT).toBe(true);
    const on = (search: string, dreamWeave: boolean, urlOverrides: boolean) =>
      perfSwitchOn('collisionfirst', { search, dreamWeave, urlOverrides, dreamWeaveDefault: COLLISION_FIRST_DREAMWEAVE_DEFAULT });
    expect(on('', true, true)).toBe(true);
    expect(on('', true, false)).toBe(true);
    expect(on('', false, true)).toBe(false);
    expect(on('?collisionfirst=1', false, true)).toBe(true);
    expect(on('?collisionfirst=0', true, true)).toBe(false);
    expect(on('?collisionfirst=0', true, false)).toBe(false);
    expect(on('?collisionfirst=0', false, true)).toBe(false);
    expect(collisionFirstOn()).toBe(false);
  });
});
