/**
 * DreamWeave fork, auto-play MVP task 6: Patrol in a dungeon (dreamweave/autoplay/dungeonTour.ts).
 *
 * - dungeonTour on a hand-built cell graph: the cells walkable from the start with no fall (a cell reached only by a 3 m
 *   drop, one only through a too-low opening and an air cell are left out), depth-first from the start, one stand point per cell, points within
 *   TOUR_SPACING_M of a kept one dropped, points within TOUR_PORTAL_CLEAR_M of a portal dropped; an incomplete graph and a
 *   one-cell graph are refused.
 * - tourRoute: circular, global map coordinates, heights in z (metres / 240).
 * - The controller: an incomplete graph's refusal is one [Auto] line and nothing starts; a tour's heights reach the
 *   ground markers as finite y (metres), so dungeon markers sit on each point's own floor.
 * - On the cell DAT (skipped without dats): a real dungeon's tour has at least 10 points, all inside its landblock.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { AgentApi, parseMapCoords } from '../packages/renderer/src/agent/AgentApi.ts';
import { cellStandPoint, findRoute, floorsAt, loadCellGraph, type RouteOptions, type CellDoor, type CellGraph, type FloorPoly, type Vec3 } from '../packages/renderer/src/agent/cellPath.ts';
import type { LoadoutInput } from '../packages/renderer/src/agent/macro/defaultLoadout.ts';
import { AutoPlayController, type RoutePoint } from '../packages/renderer/src/dreamweave/autoplay/controller.ts';
import { AUTO_COPY } from '../packages/renderer/src/dreamweave/autoplay/copy.ts';
import {
  TOUR_MAX_POINTS, TOUR_PORTAL_CLEAR_M, TOUR_SPACING_M, TOUR_STOREY_DZ_M, dungeonPatrolPlan, dungeonTour, portalSpots, tourRoute,
} from '../packages/renderer/src/dreamweave/autoplay/dungeonTour.ts';
import { PATROL_ROUTE_NAME, outdoorPatrolPlan, patrolPlanAt } from '../packages/renderer/src/dreamweave/autoplay/patrolRing.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

const LB = 0x01d20000;
const cellId = (n: number) => (LB | (0x100 + n)) >>> 0;

/** A flat square floor of side `s` with its south-west corner at (x0, y0), height z. */
const square = (x0: number, y0: number, s: number, z: number): FloorPoly => ({
  pts: [{ x: x0, y: y0, z }, { x: x0 + s, y: y0, z }, { x: x0 + s, y: y0 + s, z }, { x: x0, y: y0 + s, z }],
  n: { x: 0, y: 0, z: 1 }, d: z,
});

/** A wall doorway 3 m tall between `a` and `b` at `at` (feet at z 0): both cells' copies. */
const wall = (a: number, b: number, at: Vec3): [CellDoor, CellDoor] => [
  { a, b, at: { ...at, z: 1.5 }, normal: { x: 1, y: 0, z: 0 }, height: 3, bottom: 0 },
  { a: b, b: a, at: { ...at, z: 1.5 }, normal: { x: -1, y: 0, z: 0 }, height: 3, bottom: 0 },
];

/**
 * The fixture (landblock frame, z 0 unless said):
 *  - a chain C1..C6 along x: 10 m cells for C1..C5 (centres x 5..45), then C6 a 2 m sliver whose centre is 5 m on from
 *    C5's (x 50);
 *  - C7 a branch north of C2 (its door listed after C2's door to C3), so depth-first order (C3..C6 before C7) differs
 *    from breadth-first (C7 before C4);
 *  - DROP (C8) under C3, reached only through a floor opening 3 m above its floor (no stair);
 *  - AIR (C9), a floorless cell beside C4 through a wall doorway;
 *  - an outside doorway in C1.
 */
function fixture(): CellGraph {
  const [C1, C2, C3, C4, C5, C6, C7, DROP, AIR] = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(cellId);
  const doors = new Map<number, CellDoor[]>();
  const add = (d: CellDoor) => { const l = doors.get(d.a) ?? []; l.push(d); doors.set(d.a, l); };
  const pair = (p: [CellDoor, CellDoor]) => { add(p[0]); add(p[1]); };
  add({ a: C1, b: 0xffff, at: { x: 0, y: 5, z: 1.5 }, normal: { x: -1, y: 0, z: 0 }, height: 3, bottom: 0 });
  pair(wall(C1, C2, { x: 10, y: 5, z: 0 }));
  pair(wall(C2, C3, { x: 20, y: 5, z: 0 }));
  pair(wall(C2, C7, { x: 15, y: 10, z: 0 }));
  pair(wall(C3, C4, { x: 30, y: 5, z: 0 }));
  pair(wall(C4, C5, { x: 40, y: 5, z: 0 }));
  pair(wall(C5, C6, { x: 49, y: 5, z: 0 }));
  pair(wall(C4, AIR, { x: 35, y: 10, z: 0 }));
  // The floor opening in C3 down to DROP's floor 3 m below: no stair (climb false), so only a fall.
  add({ a: C3, b: DROP, at: { x: 25, y: 5, z: 0 }, normal: { x: 0, y: 0, z: -1 }, below: DROP, climb: false, landing: -3 });
  add({ a: DROP, b: C3, at: { x: 25, y: 5, z: 0 }, normal: { x: 0, y: 0, z: -1 }, below: DROP, climb: false, landing: -3 });
  const floors = new Map<number, FloorPoly[]>([
    [C1, [square(0, 0, 10, 0)]], [C2, [square(10, 0, 10, 0)]], [C3, [square(20, 0, 10, 0)]],
    [C4, [square(30, 0, 10, 0)]], [C5, [square(40, 0, 9, 0)]], [C6, [square(49, 0, 2, 0)]],
    [C7, [square(10, 10, 10, 0)]],
    // DROP's floor runs from under the opening south to y -20, so its stand point (centre y -12) is 17 m from C3's.
    [DROP, [{ pts: [{ x: 20, y: -20, z: -3 }, { x: 30, y: -20, z: -3 }, { x: 30, y: 10, z: -3 }, { x: 20, y: 10, z: -3 }], n: { x: 0, y: 0, z: 1 }, d: -3 }]],
  ]);
  // C5's centre at x 45 (its floor 40..49 with the centre given), C6's at 50: 5 m apart.
  const centers = new Map<number, Vec3>([
    [C1, { x: 5, y: 5, z: 1 }], [C2, { x: 15, y: 5, z: 1 }], [C3, { x: 25, y: 5, z: 1 }], [C4, { x: 35, y: 5, z: 1 }],
    [C5, { x: 45, y: 5, z: 1 }], [C6, { x: 50, y: 5, z: 1 }], [C7, { x: 15, y: 15, z: 1 }], [DROP, { x: 25, y: -12, z: -2 }],
    [AIR, { x: 35, y: 15, z: 1 }],
  ]);
  return { landblock: LB, doors, centers, floors, airCells: new Set([AIR]), complete: true };
}

const START = { x: 5, y: 5, z: 0 };
const pointOf = (g: CellGraph, n: number) => cellStandPoint(g, cellId(n))!;
const near = (p: Vec3, q: Vec3) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z) < 0.01;

describe('dungeonTour on a hand-built cell graph', () => {
  it('constants', () => {
    expect(TOUR_SPACING_M).toBe(8);
    expect(TOUR_MAX_POINTS).toBe(200);
    expect(TOUR_PORTAL_CLEAR_M).toBe(4);
    expect(TOUR_STOREY_DZ_M).toBe(3);
  });

  it('a room right over a kept one (6 m up, same x, y: 6 m in 3D) is kept; 2 m up (same storey), merged', () => {
    const g = fixture();
    const UP = cellId(11);
    // Up a stair from C1 to the room over it: a floor opening in C1's ceiling that a stair climbs.
    const stair = (a: number, b: number): CellDoor => ({ a, b, at: { x: 8, y: 8, z: 6 }, normal: { x: 0, y: 0, z: 1 }, below: cellId(1), climb: true, landing: 0 });
    g.doors.get(cellId(1))!.push(stair(cellId(1), UP));
    g.doors.set(UP, [stair(UP, cellId(1))]);
    g.floors!.set(UP, [square(0, 0, 10, 6)]);
    g.centers!.set(UP, { x: 5, y: 5, z: 7 });
    const t = dungeonTour(g, cellId(1), START, []) as Vec3[];
    expect(pointOf(g, 11)).toEqual({ x: 5, y: 5, z: 6 });
    expect(t.some((p) => near(p, pointOf(g, 11)))).toBe(true);
    expect(t.some((p) => near(p, pointOf(g, 1)))).toBe(true);
    // A mezzanine 2 m up is the same storey: within TOUR_SPACING_M, merged.
    g.floors!.set(UP, [square(0, 0, 10, 2)]);
    g.centers!.set(UP, { x: 5, y: 5, z: 3 });
    const u = dungeonTour(g, cellId(1), START, []) as Vec3[];
    expect(u.some((p) => near(p, pointOf(g, 11)))).toBe(false);
  });

  it('the walkable cells depth-first from the start; the drop-only cell, the air cell and the 5 m sliver are absent', () => {
    const g = fixture();
    const t = dungeonTour(g, cellId(1), START, []);
    if (!Array.isArray(t)) throw new Error(`refused: ${t.refused}`);
    // Depth-first: C1, C2, then down the chain C3, C4, C5 (C6 is 5 m from C5: dropped), then the branch C7.
    // Breadth-first would put C7 straight after C3.
    expect(t).toEqual([1, 2, 3, 4, 5, 7].map((n) => pointOf(g, n)));
    expect(t.some((p) => near(p, pointOf(g, 8)))).toBe(false); // the drop-only cell
    expect(t.some((p) => p.x > 49)).toBe(false); // the sliver C6, 5 m from C5
    expect(t.some((p) => Math.abs(p.x - 35) < 0.01 && Math.abs(p.y - 15) < 0.01)).toBe(false); // the air cell
    expect(t.every((p) => p.z === 0)).toBe(true);
  });

  it('two cells 5 m apart yield one point; with the near one gone, the other is kept (positive control)', () => {
    const g = fixture();
    const t = dungeonTour(g, cellId(1), START, []) as Vec3[];
    expect(t.filter((p) => p.x >= 44 && p.x <= 51)).toHaveLength(1);
    // Without C5's floor, C6 (the sliver) is the only one there and is kept.
    g.floors!.delete(cellId(5));
    const u = dungeonTour(g, cellId(1), START, []) as Vec3[];
    expect(u.some((p) => near(p, pointOf(g, 6)))).toBe(true);
  });

  it('a stand point 2 m from a portal is absent; 5 m from it, kept', () => {
    const g = fixture();
    const c4 = pointOf(g, 4);
    const t = dungeonTour(g, cellId(1), START, [{ x: c4.x + 2, y: c4.y, z: c4.z }]) as Vec3[];
    expect(t.some((p) => near(p, c4))).toBe(false);
    const u = dungeonTour(g, cellId(1), START, [{ x: c4.x, y: c4.y + 5, z: c4.z }]) as Vec3[];
    expect(u.some((p) => near(p, c4))).toBe(true);
  });

  it('the drop cell is in the tour once a stair joins it (positive control for maxDrop 0)', () => {
    const g = fixture();
    for (const d of [...g.doors.get(cellId(3))!, ...g.doors.get(cellId(8))!]) if (d.below === cellId(8)) d.climb = true;
    const t = dungeonTour(g, cellId(1), START, []) as Vec3[];
    expect(t.some((p) => near(p, pointOf(g, 8)))).toBe(true);
  });

  it('a cell reached only through an opening too low for a body (a 1 m window) is absent; 3 m tall, it is in', () => {
    const g = fixture();
    const WIN = cellId(10);
    const [a, b] = wall(cellId(1), WIN, { x: 5, y: 0, z: 0 });
    for (const d of [a, b]) { d.normal = { x: 0, y: d === a ? -1 : 1, z: 0 }; d.height = 1; }
    g.doors.get(cellId(1))!.push(a);
    g.doors.set(WIN, [b]);
    g.floors!.set(WIN, [square(0, -20, 10, 0)]);
    g.centers!.set(WIN, { x: 5, y: -15, z: 1 });
    const t = dungeonTour(g, cellId(1), START, []) as Vec3[];
    expect(t.some((p) => near(p, pointOf(g, 10)))).toBe(false);
    a.height = 3; b.height = 3;
    const u = dungeonTour(g, cellId(1), START, []) as Vec3[];
    expect(u.some((p) => near(p, pointOf(g, 10)))).toBe(true);
  });

  it('complete: false -> incomplete; a one-cell graph -> too-small', () => {
    const g = fixture();
    g.complete = false;
    expect(dungeonTour(g, cellId(1), START, [])).toEqual({ refused: 'incomplete' });
    const one: CellGraph = {
      landblock: LB, doors: new Map([[cellId(1), []]]), centers: new Map([[cellId(1), { x: 5, y: 5, z: 1 }]]),
      floors: new Map([[cellId(1), [square(0, 0, 10, 0)]]]), complete: true,
    };
    expect(dungeonTour(one, cellId(1), START, [])).toEqual({ refused: 'too-small' });
  });

  it('capped at TOUR_MAX_POINTS', () => {
    // A 300-cell corridor, 10 m apart.
    const doors = new Map<number, CellDoor[]>();
    const floors = new Map<number, FloorPoly[]>();
    const centers = new Map<number, Vec3>();
    for (let i = 0; i < 300; i++) {
      const c = cellId(i);
      floors.set(c, [square(i * 10, 0, 10, 0)]);
      centers.set(c, { x: i * 10 + 5, y: 5, z: 1 });
      doors.set(c, doors.get(c) ?? []);
      if (i > 0) { const [a, b] = wall(cellId(i - 1), c, { x: i * 10, y: 5, z: 0 }); doors.get(cellId(i - 1))!.push(a); doors.get(c)!.push(b); }
    }
    const t = dungeonTour({ landblock: LB, doors, floors, centers, complete: true }, cellId(0), START, []) as Vec3[];
    expect(t).toHaveLength(TOUR_MAX_POINTS);
  });
});

describe('tourRoute', () => {
  it('circular, named DreamWeave Patrol, global map coordinates, z = point.z / 240', () => {
    const pts: Vec3[] = [{ x: 10, y: 20, z: -12 }, { x: 30, y: 40, z: 6 }];
    const r = tourRoute(pts, cellId(1));
    expect(r.mode).toBe('circular');
    expect(r.name).toBe(PATROL_ROUTE_NAME);
    expect(r.z).toEqual([-12 / 240, 6 / 240]);
    const lbX = 0x01 * 192, lbY = 0xd2 * 192;
    r.points.forEach((pt, i) => {
      const g = parseMapCoords(pt)!;
      expect(Math.hypot(g.x - (pts[i].x + lbX), g.y - (pts[i].y + lbY))).toBeLessThan(0.05);
    });
  });

  it('dungeonPatrolPlan: the tour route and no hold; refusals as their [Auto] lines', () => {
    const g = fixture();
    const plan = dungeonPatrolPlan(g, cellId(1), START, []);
    if ('refused' in plan) throw new Error(plan.refused);
    expect(plan.hold).toBeNull();
    expect(plan.noDrops).toBe(true);
    expect('noDrops' in outdoorPatrolPlan({ x: 1, y: 2 })).toBe(false);
    expect(plan.route).toEqual(tourRoute(dungeonTour(g, cellId(1), START, []) as Vec3[], cellId(1)));
    g.complete = false;
    expect(dungeonPatrolPlan(g, cellId(1), START, [])).toEqual({ refused: AUTO_COPY.patrolTourIncomplete });
    g.complete = true;
    expect(dungeonPatrolPlan(g, cellId(1), START, [{ ...pointOf(g, 2) }, { ...pointOf(g, 3) }, { ...pointOf(g, 4) }, { ...pointOf(g, 5) }, { ...pointOf(g, 6) }, { ...pointOf(g, 7) }]))
      .toEqual({ refused: AUTO_COPY.patrolTourTooSmall });
    expect(AUTO_COPY.patrolTourIncomplete.startsWith('[Auto] ')).toBe(true);
    expect(AUTO_COPY.patrolTourTooSmall.startsWith('[Auto] ')).toBe(true);
  });

  it('patrolPlanAt in a dungeon is the dungeon plan; none yet (no runtime or position) is the no-position line', () => {
    const g = fixture();
    const plan = dungeonPatrolPlan(g, cellId(1), START, []);
    expect(patrolPlanAt({ inDungeon: true, pos: { x: 1, y: 2 }, dungeon: () => plan })).toBe(plan);
    expect(patrolPlanAt({ inDungeon: true, pos: { x: 1, y: 2 }, dungeon: () => null })).toEqual({ refused: AUTO_COPY.patrolNoPosition });
    expect(patrolPlanAt({ inDungeon: true, pos: null })).toEqual({ refused: AUTO_COPY.patrolNoPosition });
  });
});

describe('portalSpots (main.ts: the tour\'s avoid points)', () => {
  it('the portals standing in the landblock\'s cells, landblock frame; not other objects, other landblocks, or carried ones', () => {
    const PORTAL = 0x40000;
    const objs = [
      { cell: cellId(4), x: 35, y: 5, z: 0, objectDescFlags: PORTAL },
      { cell: cellId(5), x: 45, y: 5, z: 0, objectDescFlags: 0x10 }, // a monster
      { cell: 0x01d30105, x: 1, y: 1, z: 0, objectDescFlags: PORTAL }, // the next landblock
      { cell: cellId(2), x: 15, y: 5, z: 0, objectDescFlags: PORTAL, containerId: 7 },
      { cell: null, x: 0, y: 0, z: 0, objectDescFlags: PORTAL },
    ];
    expect(portalSpots(objs, cellId(1))).toEqual([{ x: 35, y: 5, z: 0 }]);
  });
});

describe('the controller with a dungeon plan', () => {
  const SWORD = 0x50000301;
  const HEAVY = 44;
  const setup = (plan: () => ReturnType<typeof dungeonPatrolPlan>) => {
    const host = new FakeHost();
    const api = new AgentApi(host);
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [{ id: HEAVY, name: 'Heavy Weapons', training: 'trained', base: 200, buffed: 200 }];
    host.inv = [{ guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    host.appraisalDatas.set(SWORD, { int: { 48: HEAVY }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(SWORD);
    const said: string[] = [];
    const input = (): LoadoutInput => ({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: HEAVY } }], skills: api.skillList() });
    const calls: Array<{ points: ReadonlyArray<RoutePoint>; next: number }> = [];
    const c = new AutoPlayController({
      startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => 'outside',
      engage: () => true, say: (l) => { said.push(l); }, patrolPlan: async () => plan(), now: () => 0,
    });
    c.onRouteProgress = (points, next) => { calls.push({ points, next }); };
    return { api, c, said, calls };
  };

  it('an incomplete graph: one [Auto] line, nothing started', async () => {
    const g = fixture();
    g.complete = false;
    const { api, c, said, calls } = setup(() => dungeonPatrolPlan(g, cellId(1), START, []));
    await c.setPatrol(true);
    expect(said).toEqual([AUTO_COPY.patrolTourIncomplete]);
    expect(c.state).toEqual({ fight: false, patrol: false });
    expect(api.routine.loadedProfile).toBeNull();
    expect(calls).toEqual([]);
  });

  it('a tour\'s heights reach the markers as finite y in metres (each point\'s own floor)', async () => {
    const g = fixture();
    // Two storeys: C2..C7 raised to z 6 (and the door feet with them), so the points' heights differ.
    for (const n of [2, 3, 4, 5, 6, 7]) g.floors!.set(cellId(n), g.floors!.get(cellId(n))!.map((f) => ({ ...f, pts: f.pts.map((p) => ({ ...p, z: 6 })), d: 6 })));
    const tour = dungeonTour(g, cellId(1), START, []) as Vec3[];
    expect(tour.some((p) => p.z === 6)).toBe(true);
    const { c, calls } = setup(() => dungeonPatrolPlan(g, cellId(1), START, []));
    await c.setPatrol(true);
    expect(calls.length).toBeGreaterThan(0);
    const pts = calls[0].points;
    expect(pts).toHaveLength(tour.length);
    pts.forEach((p, i) => {
      expect(Number.isFinite(p.y)).toBe(true);
      expect(p.y).toBeCloseTo(tour[i].z, 3);
    });
    await c.setFight(false);
  });
});

describe('Patrol route legs never drop or leap (WalkOptions.noDrops, RoutineEngine.routeNoDrops)', () => {
  // Landblock 0xA9B4 (the fake host's), dungeon frame. Upper room U (z 10) over lower room L (z 7, 3 m down) with a hole
  // in U's floor; the dropless way is round a corridor C1 (east) and C2 (south) into L, about 40 m longer than the drop.
  const H = 0xa9b40000;
  const [U, L, C1, C2] = [0x105, 0x106, 0x107, 0x108].map((c) => (H | c) >>> 0);
  const graph = (): CellGraph => {
    const doors = new Map<number, CellDoor[]>();
    const add = (d: CellDoor) => { const l = doors.get(d.a) ?? []; l.push(d); doors.set(d.a, l); };
    const both = (a: number, b: number, at: Vec3, bottom: number) => {
      add({ a, b, at, normal: { x: 1, y: 0, z: 0 }, height: 3, bottom });
      add({ a: b, b: a, at, normal: { x: -1, y: 0, z: 0 }, height: 3, bottom });
    };
    // The hole: no stair, a 3 m fall onto L's floor.
    add({ a: U, b: L, at: { x: 5, y: 5, z: 10 }, normal: { x: 0, y: 0, z: -1 }, below: L, climb: false, landing: 7 });
    add({ a: L, b: U, at: { x: 5, y: 5, z: 10 }, normal: { x: 0, y: 0, z: -1 }, below: L, climb: false, landing: 7 });
    both(U, C1, { x: 10, y: 5, z: 11.5 }, 10);
    both(C1, C2, { x: 34, y: 0, z: 10 }, 8.5);
    both(C2, L, { x: 10, y: -5, z: 8.5 }, 7);
    const floors = new Map<number, FloorPoly[]>([
      [U, [square(0, 0, 10, 10)]], [L, [square(0, -10, 10, 7), square(0, 0, 10, 7)]],
      [C1, [square(10, 0, 26, 10)]], [C2, [square(10, -10, 26, 7)]],
    ]);
    return { landblock: H, doors, floors, complete: true };
  };
  const TARGET = 0x7000a001;
  let host: FakeHost;
  let api: AgentApi;
  let asked: Array<{ opts: RouteOptions; drops: number }>;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    host.me.cell = U; host.me.x = 2; host.me.y = 5; host.me.z = 10;
    host.cellSealed = () => true;
    asked = [];
    useGraph(graph());
    // Something to walk to on L's floor, south of the hole.
    host.add({ guid: TARGET, name: 'Bucket', itemType: 0x1, objectDescFlags: 0, cell: L, x: 5, y: -5, z: 7 });
  });
  afterEach(() => { api.routine.stop(); vi.restoreAllMocks(); vi.useRealTimers(); });
  /** The fake's floors, floor lookup and doorway routes from `g` (its jump kit: navFloor / navAirStep / jumpLaunch). */
  const useGraph = (g: CellGraph) => {
    host.floorsAt = (_lb, x, y) => floorsAt(g, x, y);
    host.floors = (x, y) => floorsAt(g, x, y).map((f) => f.z);
    host.route = ((fc: number, f: Vec3, tc: number, to: Vec3, opts: RouteOptions = {}) => {
      const r = findRoute(g, fc, f, tc, to, [], opts);
      asked.push({ opts: { ...opts }, drops: (r ?? []).filter((p) => p.drop !== undefined || p.leap !== undefined).length });
      return r;
    }) as never;
  };
  /** The graph with the corridor cut (C1 and C2 no longer meet): the drop is the only way from U to L. */
  const cutGraph = (): CellGraph => {
    const g = graph();
    g.doors.set(C1, g.doors.get(C1)!.filter((d) => d.b !== C2));
    g.doors.set(C2, g.doors.get(C2)!.filter((d) => d.b !== C1));
    return g;
  };
  /** Runs the page until `p` settles or `ms` pass; its result (null: still going). */
  const settle = async <T,>(p: Promise<T>, ms: number): Promise<T | null> => {
    let out: T | null = null;
    void p.then((x) => { out = x; });
    for (let t = 0; t < ms && out === null; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(0); }
    return out;
  };
  const firstPlan = async (opts: { noDrops?: boolean }) => {
    void api.walkTo(TARGET, { within: 1, timeoutMs: 5_000, ...opts });
    for (let i = 0; i < 5 && !asked.length; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
    expect(asked.length, 'the walk planned a route').toBeGreaterThan(0);
    return asked[0];
  };

  it('without noDrops (the upstream default) the walk plans the drop, with a drop height and a leap reach', async () => {
    const a = await firstPlan({});
    expect(a.opts.maxDrop).toBeGreaterThanOrEqual(3);
    expect(a.opts.jumpAcross ?? 0).toBeGreaterThan(0);
    expect(a.drops).toBe(1);
  });

  it('with noDrops it plans the dropless way round (maxDrop 0, no leap)', async () => {
    const a = await firstPlan({ noDrops: true });
    expect(a.opts.maxDrop).toBe(0);
    expect(a.opts.jumpAcross ?? 0).toBe(0);
    expect(a.drops).toBe(0);
  });

  it('with noDrops and no dropless way (no cut-off answer): the fallback searches carry no jumps; the walk fails up top, no jump or drop', async () => {
    useGraph(cutGraph());
    expect(host.routeCutOff).toBeUndefined();
    const traces: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { traces.push(a.join(' ')); });
    vi.spyOn(api as unknown as { wayOnFootM: () => number }, 'wayOnFootM').mockReturnValue(Infinity);
    const r = await settle(api.walkTo(TARGET, { within: 1, timeoutMs: 60_000, noDrops: true }), 61_000);
    expect(r, traces.join('\n')).not.toBeNull();
    expect(r!.ok).toBe(false);
    // Every doorway plan the walk made had no drop height and no leap. (The result's "m left by the doorway route" note
    // measures the way with an ordinary plan after the walk has ended, AgentApi wayOnFootM: stubbed out here, so every
    // plan recorded is the walk's own.)
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((a) => a.opts.maxDrop === 0 && (a.opts.jumpAcross ?? 0) === 0 && a.drops === 0), JSON.stringify(asked)).toBe(true);
    expect(host.launches).toEqual([]);
    expect(host.me.z).toBeCloseTo(10, 1);
    expect(traces.some((l) => /jumps and drops included/.test(l))).toBe(false);
  });

  it('positive control: the same walk without noDrops goes down (a jump or drop) and gets there', async () => {
    useGraph(cutGraph());
    const r = await settle(api.walkTo(TARGET, { within: 1, timeoutMs: 60_000 }), 61_000);
    expect(r).not.toBeNull();
    expect(host.me.z).toBeCloseTo(7, 1);
  });

  it('the engine skips a dungeon tour point only a drop reaches, promptly (well inside the 90 s leg timeout), and walks on', async () => {
    useGraph(cutGraph());
    const SWORD = 0x50000301;
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [{ id: 44, name: 'Heavy Weapons', training: 'trained', base: 200, buffed: 200 }];
    const input = (): LoadoutInput => ({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: 44 } }], skills: api.skillList() });
    const { buildAutoProfile } = await import('../packages/renderer/src/dreamweave/autoplay/profile.ts');
    const { generateLoadout } = await import('../packages/renderer/src/agent/macro/defaultLoadout.ts');
    // Point 1 is on L's floor (only the drop reaches it); points 0 and 2 are up in U.
    const route = tourRoute([{ x: 2, y: 5, z: 10 }, { x: 5, y: -5, z: 7 }, { x: 8, y: 8, z: 10 }], U);
    const walks: Array<{ pt: string; ok: boolean; at: number }> = [];
    const walk = api.walkTo.bind(api);
    vi.spyOn(api, 'walkTo').mockImplementation(async (t, o = {}) => {
      const r = await walk(t, o);
      if (typeof t === 'string') walks.push({ pt: t, ok: r.ok, at: host.t });
      return r;
    });
    api.routine.routeNoDrops = true;
    const t0 = host.t;
    expect(api.routine.start(buildAutoProfile(generateLoadout(input()), route), 'player').ok).toBe(true);
    for (let i = 0; i < 900 && !walks.some((w) => w.pt === route.points[2]); i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(0); }
    const one = walks.find((w) => w.pt === route.points[1]);
    expect(one, api.routine.history().join('\n')).toBeDefined();
    expect(one!.ok).toBe(false);
    expect(one!.at - t0).toBeLessThan(60_000);
    expect(walks.some((w) => w.pt === route.points[2]), api.routine.history().join('\n')).toBe(true);
    expect(host.me.z).toBeCloseTo(10, 1);
    expect(host.launches).toEqual([]);
  });

  it('the engine walks route legs with noDrops only while routeNoDrops is set; the controller sets it for the dungeon tour only', async () => {
    const legs: Array<{ noDrops?: boolean }> = [];
    const walk = api.walkTo.bind(api);
    vi.spyOn(api, 'walkTo').mockImplementation((t, o = {}) => { if (typeof t === 'string') legs.push({ ...(o.noDrops ? { noDrops: true } : {}) }); return walk(t, o); });
    const SWORD = 0x50000301;
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [{ id: 44, name: 'Heavy Weapons', training: 'trained', base: 200, buffed: 200 }];
    host.inv = [{ guid: SWORD, name: 'Yaoji', where: 'equipped', slot: 'MeleeWeapon', itemType: 0x1 }] as never;
    host.appraisalDatas.set(SWORD, { int: { 48: 44 }, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    host.appraised.push(SWORD);
    const input = (): LoadoutInput => ({ items: [{ guid: SWORD, name: 'Yaoji', itemType: 0x1, ints: { 48: 44 } }], skills: api.skillList() });
    const plan = dungeonPatrolPlan(graph(), U, { x: 2, y: 5, z: 10 }, []);
    if ('refused' in plan) throw new Error(plan.refused);
    const c = new AutoPlayController({
      startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => 'outside',
      engage: () => true, say: () => {}, patrolPlan: async () => plan, now: () => 0,
    });
    expect(api.routine.routeNoDrops).toBe(false);
    await c.setFight(true);
    expect(api.routine.routeNoDrops).toBe(false);
    await c.setPatrol(true);
    expect(api.routine.routeNoDrops).toBe(true);
    for (let i = 0; i < 30 && !legs.length; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
    expect(legs.length, api.routine.history().join('\n')).toBeGreaterThan(0);
    expect(legs.every((l) => l.noDrops === true)).toBe(true);
    await c.setPatrol(false);
    expect(api.routine.routeNoDrops).toBe(false);
    await c.setPatrol(true);
    c.stop('takeover');
    expect(api.routine.routeNoDrops).toBe(false);
    // The outdoor ring: legs keep their jumps and drops (owner ruling: dungeon tour legs only).
    const ring = new AutoPlayController({
      startRuntime: () => {}, routine: () => api.routine, loadout: async () => input(), threadState: () => 'outside',
      engage: () => true, say: () => {}, patrolPlan: async () => outdoorPatrolPlan({ x: 1000, y: 1000 }), now: () => 0,
    });
    await ring.setPatrol(true);
    expect(ring.state).toEqual({ fight: true, patrol: true });
    expect(api.routine.routeNoDrops).toBe(false);
    ring.stop('player');
    // Upstream (no controller): a route leg goes without it.
    legs.length = 0;
    api.routine.start({ ...(await import('../packages/renderer/src/dreamweave/autoplay/profile.ts')).buildAutoProfile(
      (await import('../packages/renderer/src/agent/macro/defaultLoadout.ts')).generateLoadout(input()), plan.route) }, 'player');
    for (let i = 0; i < 30 && !legs.length; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
    expect(legs.length).toBeGreaterThan(0);
    expect(legs.every((l) => l.noDrops === undefined)).toBe(true);
  });
});

// Hive landblock 0x039D: a real multi-storey dungeon already read by tests/verify-agent-dungeon-coords.ts (room 0x039D0156
// at z -30, from a real VirindiTank hive route). Started in its first cell, 0x039D0100.
const HIVE = 0x039d0000;
describe.skipIf(!existsSync(DAT_PATHS.cell) || !existsSync(DAT_PATHS.portal))('dungeonTour on the cell DAT', () => {
  let hive: CellGraph;
  beforeAll(() => { hive = loadCellGraph(openDat(DAT_PATHS.cell), openDat(DAT_PATHS.portal), HIVE); });
  it('the hive\'s tour has at least 10 points, all inside its landblock (each on one of its floors)', () => {
    expect(hive.complete).not.toBe(false);
    const startCell = (HIVE | 0x0100) >>> 0;
    const start = cellStandPoint(hive, startCell)!;
    expect(start).not.toBeNull();
    const t = dungeonTour(hive, startCell, start, []);
    if (!Array.isArray(t)) throw new Error(`refused: ${t.refused}`);
    expect(t.length).toBeGreaterThanOrEqual(10);
    expect(t.length).toBeLessThanOrEqual(TOUR_MAX_POINTS);
    // Inside the landblock: each point stands on a floor of one of its cells (a dungeon's frame runs past the 192 m
    // square, so the square is no test: verify-agent-dungeon-coords.ts), and its route point maps back onto it.
    const lbX = 0x03 * 192, lbY = 0x9d * 192;
    const route = tourRoute(t, startCell);
    t.forEach((p, i) => {
      const on = floorsAt(hive, p.x, p.y).filter((f) => (f.cell >>> 16) === (HIVE >>> 16) && Math.abs(f.z - p.z) < 0.05);
      expect(on.length, `point ${i} (${p.x}, ${p.y}, ${p.z})`).toBeGreaterThan(0);
      const g = parseMapCoords(route.points[i])!;
      expect(Math.hypot(g.x - lbX - p.x, g.y - lbY - p.y)).toBeLessThan(0.05);
    });
  });
});
