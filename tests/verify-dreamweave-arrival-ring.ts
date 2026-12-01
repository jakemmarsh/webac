/**
 * DreamWeave perf (arrival world-load split, PR 3): the scheduler's optional
 * arrival policy and dreamweave/world/ArrivalRing (default off).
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
 *
 * Pure fakes: no DOM, no dats, no renderer.
 */
import { describe, it, expect, vi } from 'vitest';
import { LandblockLoadScheduler, type LoadPolicy, type LoadViewer } from '../packages/renderer/src/world/LandblockLoadScheduler.js';
import {
  ArrivalRing, arrivalSliceOn, distanceToBlock, type ArrivalRingStreamer,
  ARRIVAL_BUDGET_MS, ARRIVAL_DEADLINE_MS, ARRIVAL_SLICE_DREAMWEAVE_DEFAULT, MARGIN_M,
} from '../packages/renderer/src/dreamweave/world/ArrivalRing.js';
import { TeleportAnimation, TeleportAnimState } from '../packages/renderer/src/effects/PortalSpaceModel.js';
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
/** An arrival 20 m in from block B's low corner: the 2x2 quadrant (B-1..B) is within MARGIN_M. */
const NEAR_X = B * 192 + 20, NEAR_Z = B * 192 + 20;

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

  it('at a block centre only the arrival block is closer than MARGIN_M (the edge neighbours sit at exactly 96 m)', () => {
    const st = fakeStreamer();
    new ArrivalRing(st, () => true).arrive(B, B, B * 192 + 96, B * 192 + 96, 0);
    expect(st.loadNowCalls).toEqual([`${B},${B}`]);
    expect(distanceToBlock(B + 1, B, B * 192 + 96, B * 192 + 96)).toBe(MARGIN_M);
  });

  it('a map-edge arrival captures only in-map blocks', () => {
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(0, 0, 5, 5, 0);
    expect(ring.debugReadings.ringCount).toBe(4);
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
    const p = ring.pumpPolicy(B * 192 + 180, B * 192 + 180)!;
    expect(p.budgetMs).toBe(ARRIVAL_BUDGET_MS);
    expect(p.mandatory(B + 1, B + 1)).toBe(true);
    expect(p.mandatory(B - 1, B - 1)).toBe(false);
    expect(p.eligible(B + 1, B - 1)).toBe(true);
    expect(p.eligible(B + 2, B)).toBe(false); // prefetch ring
  });
});

describe('(e) the deadline', () => {
  it('builds each remaining block with ONE loadNow at arrival + 4500 ms, and the hold ends', () => {
    const st = fakeStreamer();
    const ring = new ArrivalRing(st, () => true);
    ring.arrive(B, B, NEAR_X, NEAR_Z, 1000);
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
    expect(st.loadNowCalls.length).toBe(4);
    expect(ring.holdTunnel(1)).toBe(false);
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
  function continueLength(costMs: number): { continueS: number; flushS: number } {
    const clock = { t: 0 };
    const st = fakeStreamer({ loadNowCostMs: costMs, clock });
    const ring = new ArrivalRing(st, () => true);
    const anim = new TeleportAnimation(() => 0.5);
    anim.begin(TeleportAnimState.Tunnel, 0);
    clock.t = 500;
    // The arrival's own sync builds are not part of CONTINUE (they run before end()).
    ring.arrive(B, B, NEAR_X, NEAR_Z, clock.t);
    const endAt = clock.t / 1000;
    anim.end(endAt);
    let flushS = 0;
    for (let i = 0; i < 2000; i++) {
      clock.t += 16;
      const before = clock.t;
      const hold = ring.holdTunnel(clock.t);
      flushS += (clock.t - before) / 1000;
      // animFrame 0: the 1.1-1.3 s animation window never opens, so only the caps release CONTINUE.
      anim.update(clock.t / 1000, 0, hold);
      if (anim.state === TeleportAnimState.TunnelFadeOut) return { continueS: clock.t / 1000 - endAt, flushS };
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
});

describe('(h) the switch', () => {
  it('arrivalSliceOn: =0 off everywhere; =1 on only where URL overrides are honoured; DreamWeave default off', () => {
    expect(ARRIVAL_SLICE_DREAMWEAVE_DEFAULT).toBe(false);
    const on = (search: string, dreamWeave: boolean, urlOverrides: boolean, dreamWeaveDefault?: boolean) =>
      arrivalSliceOn({ search, dreamWeave, urlOverrides, ...(dreamWeaveDefault === undefined ? {} : { dreamWeaveDefault }) });
    expect(on('', true, false)).toBe(false);
    expect(on('', false, true)).toBe(false);
    expect(on('?arrivalslice=1', false, true)).toBe(true);
    expect(on('?arrivalslice=TRUE', false, true)).toBe(true);
    expect(on('?arrivalslice=1', false, false)).toBe(false);
    expect(on('?arrivalslice=1', true, false)).toBe(false);
    expect(on('?arrivalslice=1', true, true)).toBe(true);
    // The later flip: default on in DreamWeave, and =0 still turns it off on every build.
    expect(on('', true, false, true)).toBe(true);
    expect(on('', false, false, true)).toBe(false);
    for (const v of ['0', 'false', 'OFF', 'no']) {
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
