/**
 * PERF.jump-search-holds-frame (2026-12-31) — a live hunt in dungeon 0x8904 held frames for 0.7–1.3 s while a walk
 * planned its way over a floor opening: PathSearch.step looked at its budget between two points only, and one edge's
 * jumps are 8 directions of up to 35 flights. Counted with a clock that ticks per piece of physics work, never timed.
 * And the cheaper collision under it answers as the full one: the server's objects laid in once (HeldObstacles,
 * CollisionGrid.lay) against added anew each step, a source passed over by its bounding sphere against asked in full.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { PhysicsState, getJumpVelocity } from '@ac/shared';
import { PathSearch, type NavPoint, type NavProbe, type PlanOptions, type PlanResult } from '../packages/renderer/src/agent/navPlanner.ts';
import { jumpOptions, reaimJump, reaimSteps, runFor, type JumpKit } from '../packages/renderer/src/agent/jumpPlan.ts';
import { probeWalk, probeWalkSteps, type ProbeWalkBody } from '../packages/renderer/src/agent/probeWalk.ts';
import { avoidDisks } from '../packages/renderer/src/agent/portalAvoid.ts';
import { CollisionGrid, GridLayer, type GridEntry } from '../packages/renderer/src/world/CollisionGrid.ts';
import { HeldObstacles, addCreatureObstacles, type CreatureBlocker } from '../packages/renderer/src/world/CreatureCollision.ts';
import type { ObjectPhysicsModel } from '../packages/renderer/src/world/ObjectCollision.ts';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.ts';
import { stepPlayerMovement, type MovementCreatureObstacles } from '../packages/renderer/src/player/OutdoorMovement.ts';
import { AgentApi, toGlobal } from '../packages/renderer/src/agent/AgentApi.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { openDat, DAT_PATHS } from './_harness/dat.js';
import type { DungeonNav } from './_harness/dungeonNav.ts';

/** Two floors at 10 m with a 2.5 m gap over a 40 m pit between x 6 and 8.5; `far`: whether the second is there. */
const world = (far = true) => {
  const floors = (x: number): number[] => (x < 6 ? [10, -30] : far && x > 8.5 ? [10, -30] : [-30]);
  let work = 0;
  const floor = (x: number, _y: number, fromZ: number): number | null => floors(x).find((f) => f <= fromZ + 0.05) ?? null;
  const kit: JumpKit = {
    floor,
    airStep: (from, dx, dy) => { work++; return { x: from.x + dx, y: from.y + dy }; },
    launch: (power, walk) => ({ forward: walk ? 3.12 : 8, up: getJumpVelocity(0, 200, power) }),
    chargeSeconds: 1,
  };
  const body: ProbeWalkBody = {
    step: (x, z, _f, dx, dz) => { work++; return { x: x + dx, z: z + dz }; },
    ground: (_a, _b, x, z, floorY) => floor(x, z, floorY + 0.5),
    stepDown: 1.5,
  };
  const args = (a: NavPoint, b: { x: number; y: number }): Parameters<typeof probeWalkSteps> => [body, { x: a.x, z: a.y }, { x: b.x, z: b.y }, a.z, 0.15, 9];
  const out = (g: { x: number; z: number; floorY: number }): NavPoint => ({ x: g.x, y: g.z, z: g.floorY });
  const probe: NavProbe = (a, b) => out(probeWalk(...args(a, b)));
  probe.steps = function* (a, b) { return out(yield* probeWalkSteps(...args(a, b))); };
  return { kit, probe, clock: () => work };
};
const start = { x: 0, y: 0, z: 10 };
const searchOf = (w: ReturnType<typeof world>, opts: PlanOptions = {}): PathSearch =>
  new PathSearch(w.probe, start, { x: 12, y: 0, z: 10 }, { spacing: 1, within: 1, margin: 3, jumps: { kit: w.kit, maxDamage: 10 }, ...opts });
/** The search run `budget` of work at a time: its answer, the calls it took, and the most work of one call. */
const drive = (w: ReturnType<typeof world>, s: PathSearch, budget: number): { r: PlanResult; calls: number; most: number } => {
  let r: PlanResult | null = null, calls = 0, most = 0;
  while (!r) { const t = w.clock(); r = s.step(budget, w.clock); most = Math.max(most, w.clock() - t); calls++; }
  return { r, calls, most };
};

describe('a search with jumps, a step at a time', () => {
  // What one look apart holds: a grid point (eight 1 m probes of 7–10 sub-steps), or a few quanta of a flight or a longer walk.
  const OVER = 80;

  it('does no more than one grid point of probes past its budget, however many flights an edge takes', () => {
    const w = world();
    const { r, calls, most } = drive(w, searchOf(w), 20);
    expect(r.status).toBe('found');
    expect(calls).toBeGreaterThan(20);
    expect(most).toBeLessThanOrEqual(20 + OVER);
  });

  it('finds the same way with the same flights whatever the budget', () => {
    for (const far of [true, false]) {
      const a = world(far), b = world(far), sa = searchOf(a), sb = searchOf(b);
      const whole = drive(a, sa, Infinity), bits = drive(b, sb, 0);
      expect(whole.calls).toBe(1);
      expect(bits.r).toEqual(whole.r);
      expect(b.clock()).toBe(a.clock());
      expect(whole.r.status).toBe(far ? 'found' : 'none');
      if (whole.r.status === 'found') expect(whole.r.path.some((p) => p.jump)).toBe(true);
    }
  });

  it('cut off with an edge half jumped from, it does not claim to have seen the ground round it', () => {
    const w = world(false), full = world(false);
    const s = searchOf(w), sig = s.signature;
    // To where the walking is done and the last edges are being tried.
    const whole = searchOf(full);
    drive(full, whole, Infinity);
    expect(whole.sawAllWithin(3)).toBe(true);
    while (w.clock() < full.clock() - 30) expect(s.step(0, w.clock)).toBeNull();
    const cut = s.abandon();
    expect(cut.status).toBe('none');
    expect(s.sawAllWithin(3)).toBe(false);
    expect(s.signature).toBe(sig);
    expect(s.step(Infinity, w.clock)).toBe(cut);
    expect(s.cameNear({ x: 4, y: 0, z: 10 }, 1)).toBe(true);
    expect(s.cameNear({ x: 12, y: 0, z: 10 }, 1)).toBe(false);
    expect(s.answersFor({ x: 12, y: 1, z: 10 }, 1)).toBe(true);
    expect(s.answersFor({ x: 8, y: 0, z: 10 }, 4)).toBe(false); // it stood within 4 m of there
  });

  it('a way found and cut off while it is smoothed is taken', () => {
    const w = world(), full = world();
    const way = drive(full, searchOf(full), Infinity).r;
    const s = searchOf(w);
    const arrived = (): boolean => (s as unknown as { arrived: boolean }).arrived;
    for (let i = 0; i < 1e5 && !arrived(); i++) expect(s.step(0, w.clock)).toBeNull();
    expect(arrived()).toBe(true);
    expect(s.abandon()).toEqual(way);
  });
});

describe('a walk standing to plan', () => {
  it('plans on in the frames between two ticks, and not once its walk is over', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    let looks = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (looks += 1));
    try {
      const host = new FakeHost();
      const at = toGlobal(host.me.cell, host.me.x, host.me.y);
      let probes = 0;
      // A wall 6 m north, as wide as the search looks.
      Object.defineProperty(host, 'navProbe', { value: (from: NavPoint, to: { x: number; y: number }) => { probes++; return { x: to.x, y: Math.min(to.y, Math.max(from.y, at.y + 6)), z: from.z }; } });
      const api = new AgentApi(host);
      void api.walkTo('30m north', { within: 1.5 });
      const planning = (): boolean => !!(api as unknown as { planning: unknown }).planning;
      for (let i = 0; i < 50 && !planning(); i++) await run(api, host, 100);
      expect(planning()).toBe(true);
      probes = 0;
      for (let i = 0; i < 5; i++) api.planOn(1000 / 60);
      expect(probes).toBeGreaterThan(20);
      api.stopMoving();
      probes = 0;
      api.planOn(1000 / 60);
      expect(probes).toBe(0);
    } finally { vi.restoreAllMocks(); vi.useRealTimers(); }
  });
});

describe('the pieces it is made of', () => {
  it('jumpOptions and the aim at the edge answer as their steps do, and the aim spreads over calls', () => {
    const w = world(), edge = { x: 5.9, y: 0, z: 10 };
    const spec = jumpOptions(w.kit, edge, { x: 1, y: 0 }, { maxDamage: 10 }).find((o) => o.to.z === 10)!;
    expect(spec).toBeTruthy();
    const here = { x: 5.7, y: 0.1, z: 10 }, now = reaimJump(w.kit, here, spec, 10);
    const steps = reaimSteps(w.kit, here, spec, 10);
    let got: { value: unknown } | null = null, calls = 0, most = 0;
    while (!got) { const t = w.clock(); got = runFor(steps, 25, w.clock); most = Math.max(most, w.clock() - t); calls++; }
    expect(got.value).toEqual(now);
    expect(calls).toBeGreaterThan(5);
    expect(most).toBeLessThanOrEqual(25 + 12);
  });

  it('a probe by steps ends where the probe does, a portal in the way too', () => {
    const w = world(), to = { x: 5, y: 1 };
    const avoiding = avoidDisks(w.probe, () => [{ x: 3, y: 0.6, z: 10, r: 1 }]);
    const g = avoiding.steps!(start, to);
    let n = 0, s = g.next();
    while (!s.done) { n++; s = g.next(); }
    expect(n).toBeGreaterThan(20);
    expect(s.value).toEqual(avoiding(start, to));
    expect(s.value!.x).toBeLessThan(2.2);
  });
});

describe('sources laid over the collision grid', () => {
  it('are met as if inserted last, and are gone once lifted, whatever was filed or removed between', () => {
    let seed = 3; const rnd = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const entry = (seq: number): GridEntry => ({ seq, gridCells: [] });
    const g = new CollisionGrid<GridEntry>();
    const disc = (): [number, number, number] => (rnd() < 0.1 ? [NaN, NaN, NaN] : [rnd() * 60, rnd() * 60, rnd() * 5]);
    const filed: GridEntry[] = [];
    for (let i = 0; i < 40; i++) { const e = entry(i); filed.push(e); g.insert(e, ...disc()); }
    const over = Array.from({ length: 12 }, (_, i) => ({ e: entry(1000 + i), at: disc() }));
    for (const o of over) o.e.gridCells = g.tilesOf(...o.at);
    const layer = new GridLayer(over.map((o) => o.e));
    for (let round = 0; round < 6; round++) {
      const boxes = Array.from({ length: 60 }, () => { const x = rnd() * 60, z = rnd() * 60, r = rnd() * 9; return [x - r, x + r, z - r, z + r] as const; });
      const seqs = (): number[][] => boxes.map((b) => [...g.queryBox(...b)].map((e) => e.seq));
      const bare = seqs();
      g.lay(layer);
      const laid = [seqs(), seqs()];
      g.lay(null);
      expect(seqs()).toEqual(bare);
      for (const o of over) g.insert(o.e, ...o.at);
      const inserted = seqs();
      for (const o of over) { g.remove(o.e); o.e.gridCells = g.tilesOf(...o.at); }
      expect(laid).toEqual([inserted, inserted]);
      g.remove(filed[round]);
    }
  });
});

describe('the objects of one moment (HeldObstacles)', () => {
  const at = { orientation: { w: 1, x: 0, y: 0, z: 0 } };
  const model: ObjectPhysicsModel = { parts: [{ gfx: null, frame: { origin: { x: 0, y: 0, z: 0 }, ...at } }], hasPhysicsBSP: false, spheres: [],
    cylSpheres: [{ origin: { x: 0, y: 0, z: 0 }, radius: 0.5, height: 3 }], sortingSphere: { origin: { x: 0, y: 0, z: 0 }, radius: 1 } };
  const post = (guid: number, x: number, z: number): CreatureBlocker => ({ guid, worldX: x, worldY: 0, worldZ: z, collisionRadius: 0.5, setupId: 1, quat: at.orientation, scale: 1, physicsState: PhysicsState.ReportCollisions });
  const posts = [post(1, 3, 0), post(2, 3, 1.2), post(3, 30, 0)];
  const walk = (col: DungeonCollision, obstacles: MovementCreatureObstacles, dx: number, dz: number, z: number): { x: number; z: number } =>
    stepPlayerMovement({ x: 1.5, z, floorY: 0, inDungeon: false, airborne: false, slideVelocity: null }, dx, dz, 1 / 60, {
      dungeonCollision: null, outdoorCollision: col, creatureObstacles: obstacles, defaultPlayerRadius: col.playerRadius, edgeSlide: true, stepDownHeight: 1.5, slide: { slidingNormal: null },
      terrain: { getHeightAt: () => 0, getTriangleNormalAt: () => ({ x: 0, y: 1, z: 0 }), isWalkable: () => true }, water: { blockWaterTypeAt: () => null },
      groundAt: () => 0, landReachable: () => true,
    } as never);

  it('stop a body where the same objects added for the step do, pose each once, and leave nothing behind', () => {
    let posed = 0;
    const physics = (): ObjectPhysicsModel => { posed++; return model; };
    const col = new DungeonCollision();
    const held = new HeldObstacles(posts, physics);
    const laid: MovementCreatureObstacles = (c, x, z, range) => held.near(c as DungeonCollision, x, z, range);
    const added: MovementCreatureObstacles = (c, x, z, range) => {
      const keys = addCreatureObstacles(c as DungeonCollision, posts.filter((b) => Math.hypot(b.worldX - x, b.worldZ - z) <= range), () => model);
      return () => { for (const k of keys) (c as DungeonCollision).removeKey(k); };
    };
    let stopped = 0;
    for (let z = -1.5; z <= 3; z += 0.1) for (const [dx, dz] of [[1.2, 0], [1.2, 0.3], [1, -0.4]]) {
      const a = walk(col, laid, dx, dz, z), b = walk(col, added, dx, dz, z);
      expect(a).toEqual(b);
      if (Math.abs(a.x - 1.5 - dx) > 0.05) stopped++;
    }
    expect(stopped).toBeGreaterThan(20);
    expect(posed).toBeLessThanOrEqual(posts.length);
    expect(walk(col, () => () => {}, 1.2, 0, 0).x).toBeCloseTo(2.7, 5);
  });

  it('a gate taken as open is not there, and one out of range is not either', () => {
    const col = new DungeonCollision(), held = new HeldObstacles(posts, () => model);
    const near = (range: number, through?: ReadonlySet<number>): MovementCreatureObstacles => (c, x, z) => held.near(c as DungeonCollision, x, z, range, through);
    const shut = walk(col, near(8), 1.2, 0, 0).x;
    expect(shut).toBeLessThan(2.6);
    expect(walk(col, near(8, new Set([1, 2])), 1.2, 0, 0).x).toBeCloseTo(2.7, 5);
    expect(walk(col, near(0.5), 1.2, 0, 0).x).toBeCloseTo(2.7, 5);
    expect(walk(col, near(8), 1.2, 0, 0).x).toBe(shut);
  });
});

const have = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);
describe.skipIf(!have)('real rooms', () => {
  const places: Array<{ nav: DungeonNav; cells: Array<{ ball?: unknown }>; spots: NavPoint[] }> = [];
  beforeAll(async () => {
    const { dungeonNav } = await import('./_harness/dungeonNav.ts');
    const { loadCellGraph, cellStandPoint } = await import('../packages/renderer/src/agent/cellPath.ts');
    for (const [lb, surface] of [[0x89040000, false], [0x1db60000, true]] as const) {
      const added: Array<{ ball?: unknown }> = [];
      const nav = await dungeonNav(lb, { statics: true, surface, runRate: 3, bodySpeed: 12, jumpSkill: 300 });
      const col = nav.col as unknown as { cells: Map<unknown, { ball?: unknown }> };
      added.push(...col.cells.values());
      const ox = (lb >>> 24) * 192, oy = ((lb >>> 16) & 255) * 192;
      const spots: NavPoint[] = [];
      if (surface) for (let i = 0; i < 40; i++) { const x = ox + 60 + (i % 8) * 10, y = oy + 50 + Math.floor(i / 8) * 14; const z = nav.kit.floor(x, y, 500); if (z !== null) spots.push({ x, y, z }); }
      else {
        const g = loadCellGraph(openDat(DAT_PATHS.cell), openDat(DAT_PATHS.portal), lb);
        for (const c of [...g.doors.keys()].filter((_, i) => i % 9 === 0)) { const p = cellStandPoint(g, c); if (p) spots.push({ x: p.x + ox, y: p.y + oy, z: p.z }); }
      }
      places.push({ nav, cells: added, spots });
    }
  }, 240_000);

  it('a source passed over by its bounding sphere would have answered nothing: walks, flights and ceilings end the same', () => {
    for (const { nav, cells, spots } of places) {
      const ask = (): unknown[] => spots.slice(0, 40).flatMap((p) => [0, 1, 2, 3, 4].map((i) => {
        const a = i * 1.2566, d = { x: Math.cos(a), y: Math.sin(a) };
        return [nav.probe(p, { x: p.x + d.x * 5, y: p.y + d.y * 5 }), nav.kit.ceiling!(p.x, p.y, p.z, p.z + 9), nav.kit.airStep({ ...p, z: p.z + 0.5 }, d.x, d.y),
          i ? null : jumpOptions(nav.kit, p, d, { maxDamage: 20 })];
      }));
      const quick = ask(), balls = cells.map((c) => c.ball);
      expect(balls.filter(Boolean).length).toBeGreaterThan(cells.length / 2);
      for (const c of cells) c.ball = undefined;
      const full = ask();
      cells.forEach((c, i) => { c.ball = balls[i]; });
      expect(quick).toEqual(full);
    }
  }, 240_000);
});
