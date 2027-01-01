/**
 * PERF.routine-nav-plan-stall-in-crowd (2026-12-31) — a hunting routine held the page for seconds: its worst tick was
 * 2694 ms in dungeon 0x8904 with 73 creatures about, and 1764 ms outdoors at 0x96B6 (first_minute, ACE, end of retail).
 * Counted here, never timed: whole-way body probes at a walk's start, lines of fire a tick, cell graph reads, and
 * doorway reads in a route search; and that none of the answers now shared is kept once the world has changed.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { ALL_MODULES_OFF, emptyVtankData, type RoutineProfile } from '../packages/shared/src/index.ts';
import { AgentApi, toGlobal } from '../packages/renderer/src/agent/AgentApi.ts';
import { INCOMPLETE_GRAPH_KEEP_MS, cellGraphCache, cellStandPoint, findRoute, loadCellGraph, routeBarrier, routeCutOff, type CellGraph } from '../packages/renderer/src/agent/cellPath.ts';
import { straightWalk } from '../packages/renderer/src/agent/navPlanner.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { DAT_PATHS, openDat } from './_harness/dat.js';

beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** A probe this long is the whole way in one go: the walk's legs are 0.6 m, its search's steps 1–1.5 m. */
const LONG_M = 4;

describe('a walk start', () => {
  type P = { x: number; y: number; z: number };
  /** A walk 30 m north over ground whose probe answers `step` (metres from where you stand): the long probes asked, and the trace. */
  const walk = async (step: (from: P, to: { x: number; y: number }) => { x: number; y: number }) => {
    const host = new FakeHost();
    const at = toGlobal(host.me.cell, host.me.x, host.me.y);
    const long: number[] = [];
    Object.defineProperty(host, 'navProbe', { value: (from: P, to: { x: number; y: number }) => {
      const far = Math.hypot(to.x - from.x, to.y - from.y);
      if (far > LONG_M) long.push(far);
      const got = step({ x: from.x - at.x, y: from.y - at.y, z: from.z }, { x: to.x - at.x, y: to.y - at.y });
      return { x: at.x + got.x, y: at.y + got.y, z: from.z };
    } });
    const api = new AgentApi(host);
    void api.walkTo('30m north', { within: 1.5 });
    await run(api, host, 100);
    return { long, trace: vi.mocked(console.log).mock.calls.join('\n') };
  };

  it('asks for no probe of the whole way when a wall stands well short of the goal', async () => {
    const { long, trace } = await walk((from, to) => ({ x: to.x, y: from.y <= 6 ? Math.min(to.y, 6) : to.y }));
    expect(trace).toMatch(/walk leg blocked straight; searching 30\.0 m .* the probe stops at/);
    expect(long).toEqual([]);
  });

  it('still takes the straight way slid past a post near the goal', async () => {
    // A thin post 26 m on: the body slides 0.3 m aside of it and comes to the goal's side.
    const { trace } = await walk((from, to) => (from.y < 26 && to.y >= 26 && Math.abs(from.x + ((to.x - from.x) * (26 - from.y)) / (to.y - from.y)) < 0.2 ? { x: 0.3, y: to.y } : { ...to }));
    expect(trace).toMatch(/the straight way stops 0\.3 m from its middle, within its reach/);
  });
});

describe('the line of fire', () => {
  const crowd = (n: number) => {
    const host = new FakeHost();
    const swept = new Map<number, number>();
    let open = false;
    host.lineOfFire = ((g: number) => { swept.set(g, (swept.get(g) ?? 0) + 1); return { dist: 9, blockedAt: open ? null : 3, blocker: 'a wall' }; }) as never;
    for (let i = 0; i < n; i++) host.add({ guid: 0x80000000 + i, name: 'Crystalline Wisp', cell: host.me.cell, x: host.me.x + 4 + i * 0.2, y: host.me.y + 4, z: host.me.z, itemType: 0x10, objectDescFlags: 0x10, level: 200, seeks: { kind: 'object', guid: host.me.guid } } as never);
    return { host, api: new AgentApi(host), swept, openIt: () => { open = true; } };
  };
  const profile = { name: 'VT', modules: { ...ALL_MODULES_OFF, combat: true }, initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], routes: [], macro: true, ruleFiring: 'once',
    settings: { EnableCombat: true, AttackDistance: 30 }, vtank: emptyVtankData() } as unknown as RoutineProfile;

  it('is swept once a monster in a tick, however often the step looks round', async () => {
    const { host, api, swept } = crowd(12);
    expect(api.routine.start(profile).ok).toBe(true);
    let most = 0, asked = 0;
    for (let i = 0; i < 300; i++) {
      swept.clear();
      await run(api, host, 100);
      for (const v of swept.values()) { most = Math.max(most, v); asked += v; }
    }
    expect(asked).toBeGreaterThan(0);
    expect(most).toBe(1);
  });

  it('is asked afresh outside a tick, so an opened line is seen at once', () => {
    const { host, api, swept, openIt } = crowd(1);
    void host;
    api.tick();
    expect(api.lineOfFireBlocked(0x80000000)).toBe(true);
    openIt();
    expect(api.lineOfFireBlocked(0x80000000)).toBe(false);
    expect(swept.get(0x80000000)).toBeGreaterThanOrEqual(2);
  });
});

/**
 * PortalStorm, landblock 0x4FF1 (2027-01-01 01:08Z): a player's macro in a fellowship, chasers that could not get to them.
 * Each look round swept every stuck chaser from every fellow, for a text only an observe shows: 228 ms of routine a frame.
 */
describe('stuck chasers with fellows in view', () => {
  const FELLOWS = 5, CHASERS = 10;
  const scene = async () => {
    const host = new FakeHost();
    const swept = new Map<string, number>();
    let open = false;
    const line = (key: string) => { swept.set(key, (swept.get(key) ?? 0) + 1); return { dist: 9, blockedAt: open ? null : 3, blocker: 'a wall' }; };
    host.lineOfFire = ((g: number) => line(`${g}`)) as never;
    host.lineOfFireFrom = ((g: number, f: number) => line(`${g}:${f}`)) as never;
    const v = { cur: 300, max: 300 };
    const fellows = Array.from({ length: FELLOWS }, (_, i) => ({ guid: 0x50000100 + i, name: `Fellow ${i}`, health: v, stamina: v, mana: v }));
    host.fellows = (() => fellows) as never;
    fellows.forEach((f, i) => host.add({ guid: f.guid, name: f.name, cell: host.me.cell, x: host.me.x + 2 + i, y: host.me.y, z: host.me.z, itemType: 0x10, objectDescFlags: 0x8 }));
    for (let i = 0; i < CHASERS; i++) {
      const at = i % 2 ? fellows[i % FELLOWS].guid : host.me.guid;
      host.add({ guid: 0x80000000 + i, name: 'Crystalline Wisp', cell: host.me.cell, x: host.me.x + 4 + i * 0.5, y: host.me.y + 9, z: host.me.z, itemType: 0x10, objectDescFlags: 0x10, level: 200, seeks: { kind: 'move', guid: at } });
    }
    const api = new AgentApi(host);
    const profile = { name: 'VT', modules: { ...ALL_MODULES_OFF, combat: true }, initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], routes: [], macro: true, ruleFiring: 'once',
      settings: { EnableCombat: true, AttackDistance: 30 }, vtank: emptyVtankData() } as unknown as RoutineProfile;
    expect(api.routine.start(profile).ok).toBe(true);
    await run(api, host, AgentApi.AGGRO_STALL_MS + 5000); // held: no nearer all that time
    swept.clear();
    return { host, api, swept, openIt: () => { open = true; } };
  };

  it('a routine\'s look sweeps no line for them, and still tells which come and which are stuck', async () => {
    const { host, api, swept } = await scene();
    const look = api.look({ radius: 60, max: 60 });
    const chasing = look.nearby.filter((o) => o.comingAtYou);
    expect(chasing.length).toBe(CHASERS / 2);
    expect(chasing.every((o) => o.comingAtYouStuck)).toBe(true);
    expect(look.fellows!.map((f) => f.name)).toHaveLength(FELLOWS);
    await run(api, host, 10_000);
    expect([...swept.keys()].filter((k) => k.includes(':'))).toEqual([]);
  });

  it('an observe still says whose bolts reach them, each line swept once, and afresh the next time', async () => {
    const { api, swept, openIt } = await scene();
    const seen = api.observe({ radius: 60, max: 60 });
    const mine = seen.nearby.find((o) => o.comingAtYouStuck)!;
    expect(mine.comingAtYou).toMatch(/no closer in \d+ s, no line of fire: a wall in the way, no line of fire from Fellow 0 or .* either/);
    expect(seen.fellows!.some((f) => /no line of fire from you; no line of fire from Fellow 0/.test(f.stuckThreats ?? ''))).toBe(true);
    expect(swept.size).toBeGreaterThan(CHASERS);
    expect(Math.max(...swept.values())).toBe(1);
    openIt();
    expect(api.observe({ radius: 60, max: 60 }).nearby.find((o) => o.comingAtYouStuck)!.comingAtYou).toMatch(/Fellow 0 has a line of fire to it/);
  });
});

describe('the cell graphs', () => {
  const graph = (complete: boolean): CellGraph => ({ landblock: 0x89040000, doors: new Map(), complete }) as unknown as CellGraph;

  it('one read with files still on their way stands in for a second, then is read again until complete', () => {
    let t = 0, complete = false, reads = 0;
    const of = cellGraphCache(() => { reads++; return graph(complete); }, () => t);
    const first = of(0x89040326);
    for (let i = 0; i < 40; i++) expect(of(0x89040100 + i)).toBe(first);
    expect(reads).toBe(1);
    complete = true; t = INCOMPLETE_GRAPH_KEEP_MS;
    expect(of(0x89040326).complete).toBe(true);
    t = 1e9;
    of(0x89040326);
    expect(reads).toBe(2);
    of(0x01d20100); // another landblock is its own
    expect(reads).toBe(3);
  });
});

const have = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);
describe.skipIf(!have)('dungeon 0x8904', () => {
  const LB = 0x89040000, HOME = 0x89040326;
  let g: CellGraph, nav: Awaited<ReturnType<typeof import('./_harness/dungeonNav.ts')['dungeonNav']>>, shut: number;
  beforeAll(async () => {
    g = loadCellGraph(openDat(DAT_PATHS.cell), openDat(DAT_PATHS.portal), LB);
    nav = await (await import('./_harness/dungeonNav.ts')).dungeonNav(LB, { statics: true });
    const home = cellStandPoint(g, HOME)!;
    shut = [...g.doors.keys()].find((c) => {
      const p = cellStandPoint(g, c), d = p ? Math.hypot(p.x - home.x, p.y - home.y) : 0;
      if (!(d > 15 && d < 40)) return false;
      // No route, no gap between to cross, and no opening overhead a jump might reach: the walk answers at once.
      const cut = routeCutOff(g, HOME, home, c, p!, { maxDrop: 12, jumpAcross: 8 });
      return !!cut && !(cut.climb && cut.climb.height < 5) && !routeBarrier(g, HOME, c, { maxDrop: 12 })?.length;
    })!;
  }, 120_000);

  it('a walk to a room no way leads to says so without probing the whole way there', async () => {
    const { DungeonHost } = await import('./_harness/dungeonWalk.ts');
    const long: number[] = [];
    const counted = { ...nav, probe: ((a, b, ...r) => { const m = Math.hypot(b.x - a.x, b.y - a.y); if (m > LONG_M) long.push(m); return nav.probe(a, b, ...r); }) as typeof nav.probe };
    const host = new DungeonHost(counted, { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) }, LB, { rooms: true });
    const r = await host.run(HOME, cellStandPoint(g, HOME)!, (api) => api.walkTo(`0x${shut.toString(16)}`), { maxMs: 2000 });
    expect(r.message).toMatch(/no way on foot to there/);
    expect(long).toEqual([]);
  }, 60_000);

  it('one walk of a leg answers with and without a clamber, as two walks did', () => {
    const rooms = [...g.doors.keys()].map((c) => cellStandPoint(g, c)).filter((p) => !!p);
    const o = toGlobal(LB, 0, 0);
    let clambers = 0, goes = 0;
    for (let i = 0; i < rooms.length; i += 20) for (const b of rooms.slice(i + 1, i + 4)) {
      const a = rooms[i];
      if (Math.hypot(a.x - b.x, a.y - b.y) > 15) continue;
      const from = { x: a.x + o.x, y: a.y + o.y, z: a.z }, to = { x: b.x + o.x, y: b.y + o.y, z: b.z };
      const c = { at: false };
      const both = straightWalk(nav.probe, from, to, 0.6, 0.15, { clambered: c });
      expect(both).toBe(straightWalk(nav.probe, from, to));
      expect(both && !c.at).toBe(straightWalk(nav.probe, from, to, 0.6, 0.15, { noClamber: true }));
      if (both) { goes++; if (c.at) clambers++; }
    }
    expect(goes).toBeGreaterThan(5);
    expect(clambers).toBeLessThan(goes);
  }, 120_000);

  it('a search that finds no way asks each room\'s doorways of the graph once at most', () => {
    const home = cellStandPoint(g, HOME)!, to = cellStandPoint(g, shut)!;
    findRoute(g, HOME, home, shut, to);
    const get = vi.spyOn(g.doors, 'get');
    expect(findRoute(g, HOME, home, shut, to)).toBeNull();
    expect(get.mock.calls.length).toBeLessThanOrEqual(g.doors.size);
  });

  it('a doorway shut, then open again, is left out and taken again, and a route handed out is the caller\'s own', () => {
    const home = cellStandPoint(g, HOME)!;
    const far = [...g.doors.keys()].find((c) => { const p = cellStandPoint(g, c); return p && (findRoute(g, HOME, home, c, p)?.length ?? 0) > 4; })!;
    const to = cellStandPoint(g, far)!;
    const way = findRoute(g, HOME, home, far, to)!, kept = structuredClone(way);
    const door = way[1];
    const round = findRoute(g, HOME, home, far, to, [], { closed: [{ x: door.x, y: door.y, z: door.feet ?? door.z }] });
    expect(round).not.toEqual(kept);
    for (const p of way) p.x += 100;
    expect(findRoute(g, HOME, home, far, cellStandPoint(g, far)!)).toEqual(kept);
  });
});
