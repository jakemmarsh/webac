/**
 * The Abandoned Tumerok Site (landblock 0x0284, end of retail; an agent's reports, 2026-12-23), on the real cells with the
 * server's doors:
 *  1. From the inner square's SE corner 0x028401F3 every walk stood 56 s "searching for a way round". Each corner has a slit
 *     (0x01F2), its sill 1 m over the floor and 2 m tall: tall enough to pass for a doorway, so the shortest route went
 *     through it. Giving up on it then left out every doorway within 2.5 m, both real ways out of the corner too.
 *  2. walk_to a monster "within=8 line=true" from the floor over it answered "arrived" at once, the floor in the line.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findRoute, sillRise, SILL_PENALTY_M, type CellDoor, type CellGraph } from '../packages/renderer/src/agent/cellPath.ts';
import type { Ac1999Fixture } from './_harness/ac1999Fixtures.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';
import { lineOfFireOf } from './_harness/dungeonLine.ts';
import type { DungeonNav } from './_harness/dungeonNav.ts';
import { DungeonHost } from './_harness/dungeonWalk.ts';

/** Room 1 (floor 0) and room 3, joined by window cell 2 (floor `sill`) and by hall 4, `round` m out of the way. */
function twoWays(sill: number, round: number): CellGraph {
  const doors = new Map<number, CellDoor[]>();
  const join = (a: number, b: number, x: number, y: number, bottom: number, nx: number, ny: number): void => {
    for (const [p, q] of [[a, b], [b, a]]) doors.set(p, [...(doors.get(p) ?? []), { a: p, b: q, at: { x, y, z: bottom + 1 }, normal: { x: nx, y: ny, z: 0 }, height: 2, bottom } as CellDoor]);
  };
  join(1, 2, 0, 0, sill, 0, 1); join(2, 3, 0, -1, sill, 0, 1);
  join(1, 4, round / 2, 4, 0, 1, 0); join(4, 3, round / 2, -4, 0, 1, 0);
  const box = (x0: number, x1: number, y0: number, y1: number, z: number) => [{ n: { x: 0, y: 0, z: 1 }, d: z, pts: [{ x: x0, y: y0, z }, { x: x1, y: y0, z }, { x: x1, y: y1, z }, { x: x0, y: y1, z }] }];
  const r = round / 2;
  return {
    doors, centers: new Map([[1, { x: 0, y: 4, z: 0 }], [2, { x: 0, y: -0.5, z: sill }], [3, { x: 0, y: -5, z: 0 }], [4, { x: r + 3, y: 0, z: 0 }]]),
    floors: new Map([[1, box(-3, r, 0, 8, 0)], [2, box(-3, 3, -1, 0, sill)], [3, box(-3, r, -9, -1, 0)], [4, box(r, r + 6, -6, 6, 0)]]),
  } as unknown as CellGraph;
}
const through = (g: CellGraph, opts = {}): string => (findRoute(g, 1, { x: 0, y: 4, z: 0 }, 3, { x: 0, y: -5, z: 0 }, [], opts) ?? []).slice(0, -1).map((p) => `${p.x},${p.y}`).join(' ');

describe('findRoute: a sill higher than a step', () => {
  it('is measured from the floor on the side you come from', () => {
    const g = twoWays(1, 40);
    const of = (a: number, b: number): number | null => sillRise(g, g.doors.get(a)!.find((d) => d.b === b)!, a);
    expect(of(1, 2)).toBeCloseTo(1);
    expect(of(2, 1)).toBeCloseTo(0); // down off it is no climb
    expect(of(1, 4)).toBeCloseTo(0);
  });
  it('is gone round when there is another way, and still taken when that is far longer or there is none', () => {
    expect(through(twoWays(1, 40))).toBe('20,4 20,-4');
    expect(through(twoWays(1, 40 + SILL_PENALTY_M * 2))).toBe('0,0 0,-1');
    expect(through(twoWays(1, 40), { avoid: [{ x: 20, y: 4, z: 1 }] })).toBe('0,0 0,-1');
  });
  it('a step or a threshold changes nothing', () => {
    expect(through(twoWays(0.5, 40))).toBe('0,0 0,-1');
    expect(through(twoWays(0, 40))).toBe('0,0 0,-1');
  });
  it('a doorway with a window over it is no sill, whichever of the two comes first', () => {
    for (const first of [true, false]) {
      const g = twoWays(0, 40);
      for (const [p, q] of [[1, 2], [2, 1]]) {
        const own = g.doors.get(p)!, low = own.find((d) => d.b === q)!, over = { ...low, bottom: 3, at: { ...low.at, z: 4 } } as CellDoor;
        g.doors.set(p, first ? [over, ...own] : [...own, over]);
      }
      expect(through(g)).toBe('0,0 0,-1');
    }
  });
  it('closed `only`: that doorway alone, not one 2 m beside it', () => {
    const g = twoWays(0, 4); // the hall's doorway is at (2, 4), the window's at (0, 0) 4.5 m off
    const at = { x: 1, y: 3, z: 0 }; // 1.4 m from (2, 4)
    expect(through(g, { closed: [{ x: 0, y: 0, z: 0 }, at] })).toBe('');
    expect(through(g, { closed: [{ x: 0, y: 0, z: 0 }, { ...at, only: true }] })).toBe('2,4 2,-4');
    expect(through(g, { closed: [{ x: 0, y: 0, z: 0 }, { x: 2, y: 4, z: 0, only: true }] })).toBe('');
  });
});

const LB = 0x02840000;
const door = (guid: number, cell: number, x: number, y: number, z: number, w: number, qz: number): Ac1999Fixture => ({ guid, wcid: 5624, name: 'Door', cell, x, y, z, quat: { w, x: 0, y: 0, z: qz }, setupId: 0x0200024f, itemType: 0x80, physicsState: 24, locked: false, door: true }) as Ac1999Fixture;
// ACE-World-16PY-Patches, landblock 0284: the two doors on the way from the inner square to 0x02840164.
const DOORS = [door(0x7028402e, 0x028401e0, 79.9952, -65.3029, -5.995, 0, -1), door(0x70284018, 0x02840162, 89.9865, -84.6815, -11.995, 1, 0)];
const CORNER = { x: 86.945, y: -46.895, z: -5.995 };

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('the Abandoned Tumerok Site, walked', () => {
  let nav: DungeonNav;
  let dats: { portal: ReturnType<typeof openDat>; cell: ReturnType<typeof openDat> };
  let host: DungeonHost | null = null;
  beforeAll(async () => {
    dats = { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) };
    const { dungeonNav } = await import('./_harness/dungeonNav.ts');
    nav = await dungeonNav(LB, { statics: true });
  }, 120_000);
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
  afterEach(() => { host?.dispose(); host = null; vi.useRealTimers(); });
  const make = (extra: Ac1999Fixture[] = []): DungeonHost => (host = new DungeonHost(nav, dats, LB, { fixtures: [...DOORS, ...extra], rooms: true, serverMoveTo: true }));

  it('out of the inner square\'s corner to the door and to the level below, without standing (56 s before)', async () => {
    for (const [target, seconds] of [[0x7028402e, 16], ['0x02840164', 30]] as const) {
      const h = make(), t0 = h.t;
      const r = await h.walkTarget(LB + 0x1f3, CORNER, target, { ownTimeout: true });
      expect(r.ok, r.message).toBe(true);
      expect((h.t - t0) / 1000).toBeLessThan(seconds);
      expect(h.traces.filter((t) => /something stands in it|no doorway route/.test(t))).toEqual([]);
      h.dispose();
    }
  });

  it('a doorway blocked by things that are no door: round by the next one, though it is within 2.5 m (86 s before)', async () => {
    // Across the doorway (139.43, −112.58) out of 0x028401A8, one of a ring of doorways 2.4 m apart.
    const th = -2.8365, w = Math.cos(th / 2), qz = Math.sin(th / 2);
    const h = make([-1.4, 0, 1.4].map((k, i) => ({ ...door(0x70284f00 + i, LB + 0x1a8, 139.433 + Math.cos(th) * k, -112.575 + Math.sin(th) * k, -11.995, w, qz), name: 'Crate', door: false }))), t0 = h.t;
    const r = await h.walkTarget(LB + 0x1a8, { x: 139.717, y: -113.788, z: -12 }, '0x0284018A', { ownTimeout: true });
    expect(h.traces.some((t) => /something stands in it\); routing round it/.test(t)), h.traces.join('\n')).toBe(true);
    expect(r.ok, h.traces.join('\n')).toBe(true);
    expect((h.t - t0) / 1000).toBeLessThan(40);
  });

  const HARVESTER = 0x80000001;
  const toMonster = async (from: { cell: number; x: number; y: number; z: number }, at: { cell: number; x: number; y: number; z: number }, within: number) => {
    const h = make();
    const { som, place } = lineOfFireOf(h, nav, dats.portal, LB);
    place({ guid: HARVESTER, name: 'Olthoi Harvester', setupId: 0x02000001, ...at });
    const r = await h.run(from.cell, from, (api) => api.walkTo(HARVESTER, { line: true, within, stopOnAggro: false, avoidMonsters: false }), { maxMs: 120_000 });
    return { h, r, open: som.lineOfFire(HARVESTER)?.blockedAt === null };
  };
  const ROOM = { cell: LB + 0x199, x: 130.88, y: -120, z: -12 }, UNDER = { cell: LB + 0x10a, x: 130, y: -120, z: -18 };
  const HALL = { cell: LB + 0x1c1, x: 58.46, y: -30, z: -6 }, OVER = { cell: LB + 0x227, x: 41.78, y: -38.7, z: 0 };

  it.each([[8, 'below', ROOM, UNDER], [12, 'below', ROOM, UNDER], [8, 'above', HALL, OVER]] as const)('line=true within=%i, the monster on the floor %s: goes on, and arrives only with the line open', async (within, _where, from, at) => {
    const { r, open, h } = await toMonster(from, at, within);
    expect(r.ok, r.message).toBe(true);
    expect(open, r.message).toBe(true);
    expect(Math.hypot(h.me.x - at.x, h.me.y - at.y, h.me.z - at.z)).toBeLessThanOrEqual(within);
    expect(r.message).toMatch(/^arrived \(\d\.\d m from [^)]+\); the line of fire to it is open/);
  });

  it('…and with no way to its floor: no arrival, but which floor and cell, and that no doorway route leads there', async () => {
    // 0x028401EC: a sealed cell over the inner square.
    const { r, open } = await toMonster({ cell: LB + 0x1f3, ...CORNER }, { cell: LB + 0x1ec, x: 90, y: -40, z: -0.2 }, 12);
    expect(open).toBe(false);
    expect(r.ok, r.message).toBe(false);
    expect(r.message).not.toMatch(/^arrived/);
    expect(r.message).toMatch(/no open line to Olthoi Harvester from here \(the (ceiling|floor or ground) \d/);
    expect(r.message).toMatch(/it is on another floor, 6 m above you, in cell 0x028401EC, and no doorway route leads there from here/);
  });
});
