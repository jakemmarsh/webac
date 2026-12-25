/**
 * Catwalks through floorless cells (BUG.agent-walk-catwalk-no-floor, 2026-12-24). Bellig Tower (dungeon landblock 0x01D4)
 * has a catwalk at z 36: from the balcony 0x01D401B5, `walk_to 0x01D401BA` and `0x01D401B9` answered "no floor in that
 * cell" and `0x01D401CB` "one way only", while a body walks it. The deck's floor polygons are in the cells under the
 * catwalk (0x0192, 0x018F, 0x019C, 0x0196: Environment polygons lying in the opening between the two), and a body on it is,
 * by its spheres, in the floorless cells above (0x01BA, 0x01B9, 0x01BF, 0x01BE). The cell graph asked what lies under the
 * middle of each opening, taken from the upper cell's polygon, which is one 10 × 10 m square shared by three portals.
 * Now each opening is its own side's polygon (EnvCell CellPortal OtherPortalId), and every surface lying in one is a deck.
 * The other way round is pinned too: a cell with no deck stays without floor, a one-way drop stays one-way, two decks with
 * air between are not joined, and no walk along the deck leaves it.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bridgeAcross, cellStandPoint, decksOf, findRoute, floorsAt, loadCellGraph, routeCutOff, type CellDoor, type CellGraph, type FloorPoly } from '../packages/renderer/src/agent/cellPath.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';
import type { DungeonNav } from './_harness/dungeonNav.ts';

type P = { x: number; y: number; z: number };
const flat = (x0: number, y0: number, x1: number, y1: number, z: number): FloorPoly => ({
  pts: [{ x: x0, y: y0, z }, { x: x1, y: y0, z }, { x: x1, y: y1, z }, { x: x0, y: y1, z }], n: { x: 0, y: 0, z: 1 }, d: z,
} as FloorPoly);

describe('a deck in a floorless cell\'s opening (a graph built by hand)', () => {
  /** Air cell 2 (x 0–10, z 0–6) over pit cell 3 (its floor at −6, and `deck` in the opening), rooms 1 (west) and 4 (east). */
  const graph = (deck: FloorPoly[]): CellGraph => {
    const up = (a: number, b: number, x: number): CellDoor => ({
      a, b, at: { x, y: 5, z: 3 }, normal: { x: 1, y: 0, z: 0 }, height: 6, bottom: 0,
      outline: [{ x, y: 0, z: 0 }, { x, y: 10, z: 0 }, { x, y: 10, z: 6 }, { x, y: 0, z: 6 }],
    });
    const hole = (a: number, b: number): CellDoor => ({
      a, b, at: { x: 5, y: 5, z: 0 }, normal: { x: 0, y: 0, z: 1 }, height: 0, bottom: 0, below: 3, landing: -6, landingCell: 3,
      outline: [{ x: 0, y: 0, z: 0 }, { x: 10, y: 0, z: 0 }, { x: 10, y: 10, z: 0 }, { x: 0, y: 10, z: 0 }],
    });
    return {
      landblock: 0,
      doors: new Map([[1, [up(1, 2, 0)]], [2, [up(2, 1, 0), up(2, 4, 10), hole(2, 3)]], [3, [hole(3, 2)]], [4, [up(4, 2, 10)]]]),
      centers: new Map([[1, { x: -5, y: 5, z: 3 }], [2, { x: 5, y: 5, z: 3 }], [3, { x: 5, y: 5, z: -3 }], [4, { x: 15, y: 5, z: 3 }]]),
      airCells: new Set([2]),
      floors: new Map([[1, [flat(-10, 0, 0, 10, 0)]], [2, []], [3, [flat(0, 0, 10, 10, -6), ...deck]], [4, [flat(10, 0, 20, 10, 0)]]]),
    };
  };
  const W: P = { x: -5, y: 5, z: 0 }, E: P = { x: 15, y: 5, z: 0 };
  const across = (g: CellGraph) => findRoute(g, 1, W, 4, E, [], { maxDrop: 12, bodyOnly: true });

  it('a deck from side to side is floor of the cell above it, and the way across', () => {
    const g = graph([flat(0, 4, 10, 6, 0)]);
    expect(decksOf(g, 2)).toHaveLength(1);
    expect(cellStandPoint(g, 2)).toEqual({ x: 5, y: 5, z: 0 });
    expect(floorsAt(g, 5, 5)[0]).toEqual({ cell: 2, z: 0 });
    expect(bridgeAcross(g, 2, g.doors.get(2)![0], g.doors.get(2)![1])).toBe(true);
    expect(across(g)).not.toBeNull();
  });

  it('no deck: no floor in the air, no way across', () => {
    const g = graph([]);
    expect(decksOf(g, 2)).toEqual([]);
    expect(cellStandPoint(g, 2)).toBeNull();
    expect(floorsAt(g, 5, 5)).toEqual([{ cell: 3, z: -6 }]);
    expect(across(g)).toBeNull();
  });

  it('two decks with 3 m of air between are two decks, and no way across', () => {
    const g = graph([flat(0, 4, 3.5, 6, 0), flat(6.5, 4, 10, 6, 0)]);
    expect(decksOf(g, 2)).toHaveLength(2);
    expect(bridgeAcross(g, 2, g.doors.get(2)![0], g.doors.get(2)![1])).toBe(false);
    expect(across(g)).toBeNull();
  });

  it('two decks that meet only at a corner are no way across; along an edge they are', () => {
    expect(across(graph([flat(0, 3, 5, 5, 0), flat(5, 5, 10, 7, 0)]))).toBeNull();
    expect(across(graph([flat(0, 4, 5, 6, 0), flat(5, 4, 10, 6, 0)]))).not.toBeNull();
  });

  it('a floor a storey under the opening is no deck', () => {
    expect(decksOf(graph([flat(0, 4, 10, 6, -3)]), 2)).toEqual([]);
  });
});

const HAS_DATS = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);
describe.skipIf(!HAS_DATS)('on the end-of-retail DATs', () => {
  const T = (n: number): number => (0x01d40000 | n) >>> 0;
  let tower: CellGraph;
  let leap: CellGraph;
  let nav: DungeonNav;
  const way = (g: CellGraph, a: number, b: number, o: Record<string, unknown> = {}) => findRoute(g, a, cellStandPoint(g, a)!, b, cellStandPoint(g, b)!, [], { maxDrop: 12, bodyOnly: true, ...o });
  beforeAll(async () => {
    const cell = openDat(DAT_PATHS.cell), portal = openDat(DAT_PATHS.portal);
    tower = loadCellGraph(cell, portal, 0x01d40000);
    leap = loadCellGraph(cell, portal, 0x01c60000);
    nav = await (await import('./_harness/dungeonNav.ts')).dungeonNav(0x01d40000, { statics: true });
  }, 180_000);

  it('Bellig Tower: the catwalk\'s cells have a place to stand at z 36, on the collision\'s floor and in that cell', () => {
    for (const n of [0x1ba, 0x1b9, 0x1bf, 0x1be]) {
      const p = cellStandPoint(tower, T(n));
      expect(p, n.toString(16)).not.toBeNull();
      expect(p!.z).toBeCloseTo(36, 1);
      const x = 0x01 * 192 + p!.x, y = 0xd4 * 192 + p!.y;
      expect(nav.col.floorPlanesAt(x, y, 0.6641741).some((f) => Math.abs(f.y - 36) < 0.1), n.toString(16)).toBe(true);
      expect(nav.col.findCellContaining(x, y, 36 + nav.col.lowerSphereHeight, T(n)) >>> 0).toBe(T(n));
    }
  });

  it('Bellig Tower: 0x01D401B8, the open air beside it, still has no floor', () => {
    expect(tower.airCells!.has(T(0x1b8))).toBe(true);
    expect(cellStandPoint(tower, T(0x1b8))).toBeNull();
  });

  it('Bellig Tower: the balcony and the far end are joined along it, both ways, without a drop', () => {
    for (const [a, b] of [[0x1b5, 0x1cb], [0x1cb, 0x1b5], [0x1b5, 0x1b9]]) {
      const r = way(tower, T(a), T(b));
      expect(r, `${a.toString(16)} > ${b.toString(16)}`).not.toBeNull();
      expect(r!.some((p) => p.drop || p.leap)).toBe(false);
    }
    expect(way(tower, T(0x115), T(0x1cb))).not.toBeNull();
  });

  it('Hunter\'s Leap: 0x01C60111 from 0x01C60181 really is one way on foot (back is a 6 m drop)', () => {
    const a = 0x01c60181, b = 0x01c60111;
    expect(way(leap, a, b)).toBeNull();
    const back = way(leap, b, a);
    expect(back!.some((p) => (p.drop ?? 0) > 5)).toBe(true);
    expect(routeCutOff(leap, a, cellStandPoint(leap, a)!, b, cellStandPoint(leap, b)!, { maxDrop: 12 })).not.toBeNull();
  });

  it('a stair\'s top, not the flat top of its rail, is where to stand in the cell over it (0x0120011E)', () => {
    const p = cellStandPoint(loadCellGraph(openDat(DAT_PATHS.cell), openDat(DAT_PATHS.portal), 0x01200000), 0x0120011e)!;
    expect(p.y).toBeLessThan(-41.7); // the stair, y -45 to -41.7; the rail beside it is y -41.7 to -41.1
    expect(p.z).toBeGreaterThan(5.5);
  });

  it('a bookcase is no stair: nothing climbs from 0x01200116 to the cell over its shelves', () => {
    const g = loadCellGraph(openDat(DAT_PATHS.cell), openDat(DAT_PATHS.portal), 0x01200000);
    expect(g.doors.get(0x01200116)!.find((d) => d.b === 0x01200117)!.climb).toBe(false);
    // The stair in the hall 0x01200108 still climbs.
    expect(g.doors.get(0x01200108)!.find((d) => d.b === 0x0120011e)!.climb).toBe(true);
  });

  it('a deck whose floor runs on through an opening off its middle leads through it (0x33F402BD); one that stops short does not (0x33F40368)', () => {
    const g = loadCellGraph(openDat(DAT_PATHS.cell), openDat(DAT_PATHS.portal), 0x33f40000);
    const joined = (air: number, a: number, b: number): boolean => {
      const door = (n: number) => g.doors.get((0x33f40000 | air) >>> 0)!.find((d) => (d.b & 0xffff) === n)!;
      return bridgeAcross(g, (0x33f40000 | air) >>> 0, door(a), door(b));
    };
    expect(joined(0x2bd, 0x2b5, 0x2be)).toBe(true);
    expect(joined(0x2bd, 0x2be, 0x2bc)).toBe(true);
    for (const n of [0x371, 0x367, 0x35b]) expect(joined(0x368, n, 0x369)).toBe(false);
  });

  describe('walked by the agent through the real collision', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });
    const host = async () => {
      const { DungeonHost } = await import('./_harness/dungeonWalk.ts');
      const h = new DungeonHost(nav, { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) }, 0x01d40000, { rooms: true });
      let low = Infinity;
      const step = h.physics.bind(h);
      h.physics = (ms: number) => { step(ms); low = Math.min(low, h.me.z); };
      return { h, low: () => low };
    };
    /** A body on 0x01CB's stair (42°) rests with its feet 0.17 m over the surface: its 0.48 m sphere touches it off its lowest point. */
    const start = (n: number) => { const p = cellStandPoint(tower, T(n))!; return n === 0x1cb ? { ...p, z: p.z + 0.17 } : p; };

    it.each([[0x1b5, 0x1ba], [0x1b5, 0x1b9], [0x1b5, 0x1cb], [0x1cb, 0x1b5]])('cell %i to cell %i: arrives, never below the deck', async (a, b) => {
      const { h, low } = await host();
      const r = await h.walkTarget(T(a), start(a), `0x${T(b).toString(16).padStart(8, '0')}`);
      expect(r.ok, `${r.message}\n${h.traces.slice(-20).join('\n')}`).toBe(true);
      expect(low()).toBeGreaterThan(35);
      const to = start(b);
      expect(Math.hypot(h.me.x - to.x, h.me.y - to.y)).toBeLessThan(4);
    }, 120_000);

    it('an offset out along it ("17m northeast" of the balcony) is walked too', async () => {
      const { h, low } = await host();
      const r = await h.walkTarget(T(0x1b5), start(0x1b5), '17m northeast');
      expect(r.ok, `${r.message}\n${h.traces.slice(-20).join('\n')}`).toBe(true);
      expect(low()).toBeGreaterThan(35);
    }, 120_000);

    it('the whole way from the drop\'s landing 0x01D40115, in one walk', async () => {
      const { h } = await host();
      const r = await h.walkTarget(T(0x115), start(0x115), '0x01D401CB', { ownTimeout: true, maxMs: 900_000 });
      expect(r.ok, `${r.message}\n${h.traces.slice(-20).join('\n')}`).toBe(true);
      expect(h.me.z).toBeGreaterThan(35);
    }, 300_000);

    it('0x01D401B8 still answers that there is no floor there', async () => {
      const { h } = await host();
      const r = await h.walkTarget(T(0x1b5), start(0x1b5), '0x01D401B8');
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/no floor/);
    }, 60_000);
  });
});
