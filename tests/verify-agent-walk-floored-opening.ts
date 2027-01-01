/**
 * BUG.agent-drops-into-floored-pit (2026-12-31, a live walk in 0x8904): the cell route went down through the floor openings
 * of two pits at z 18 that a static lies right across (0x02000898, a solid 10 × 10 m floor). The walk dropped 6 m into the
 * pit, stood 30 s at each opening searching for an edge that is not there, and could not leave. A portal says only which
 * cell is beyond; what stops a body is the physics polygons (ACE EnvCell.cs find_collisions: the cell's and its objects').
 */
import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { floored, type CellDoor, type FloorPoly } from '../packages/renderer/src/agent/cellPath.js';

const slab = (x0: number, x1: number, z: number): FloorPoly => ({ pts: [[x0, 0], [x1, 0], [x1, 10], [x0, 10]].map(([x, y]) => ({ x, y, z })), n: { x: 0, y: 0, z: 1 }, d: z });
const opening: CellDoor = { a: 1, b: 2, at: { x: 5, y: 5, z: 18 }, normal: { x: 0, y: 0, z: 1 }, outline: slab(0, 10, 18).pts };

describe('floored: a floor lies right across an opening', () => {
  it('one slab as big as the opening, or two that meet', () => {
    expect(floored([slab(0, 10, 18)], opening)).toBe(true);
    expect(floored([slab(0, 5, 18), slab(5, 10, 18.2)], opening)).toBe(true);
  });
  it('not with a gap in it, a ledge round it, a floor well over or under it, or none', () => {
    expect(floored([slab(0, 4.5, 18), slab(5.5, 10, 18)], opening)).toBe(false);
    expect(floored([slab(0, 3, 18)], opening)).toBe(false);
    expect(floored([slab(0, 10, 21)], opening)).toBe(false);
    expect(floored([slab(0, 10, 12)], opening)).toBe(false);
    expect(floored([], opening)).toBe(false);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.cell) || !existsSync(DAT_PATHS.portal))('the pits of 0x8904', () => {
  const LB = 0x89040000, BX = 137 * 192, BY = 4 * 192;
  const START = 0x89040340, AT = { x: 50, y: -40, z: 24 };
  let nav: import('./_harness/dungeonNav.js').DungeonNav, graph: import('../packages/renderer/src/agent/cellPath.js').CellGraph;
  let CP: typeof import('../packages/renderer/src/agent/cellPath.js');
  beforeAll(async () => {
    const { dungeonNav } = await import('./_harness/dungeonNav.js');
    CP = await import('../packages/renderer/src/agent/cellPath.js');
    nav = await dungeonNav(LB, { statics: true, runRate: 3, bodySpeed: 12, jumpSkill: 300 });
    graph = CP.loadCellGraph(openDat(DAT_PATHS.cell), openDat(DAT_PATHS.portal), LB);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  }, 120_000);
  afterAll(() => { vi.useRealTimers(); });
  const down = (cell: number): CellDoor => graph.doors.get(cell)!.find((d) => d.below === d.b)!;

  it('nothing falls through their floors, and a body does fall into them', () => {
    for (const [pit, over] of [[0x890402d9, 0x8904037d], [0x890402df, 0x8904038a]]) {
      expect(down(pit)).toMatchObject({ covered: true, landing: null });
      expect(down(over).covered).toBeUndefined();
      expect(down(over).landing).toBeCloseTo(18, 3);
    }
  });

  it('every opening called covered is solid to a body, all over', () => {
    let n = 0;
    for (const [cell, doors] of graph.doors) for (const d of doors) {
      if (!d.covered || d.below === cell) continue;
      const xs = d.outline!.map((q) => q.x), ys = d.outline!.map((q) => q.y);
      for (let x = Math.min(...xs) + 0.3; x < Math.max(...xs); x += 1.1) for (let y = Math.min(...ys) + 0.3; y < Math.max(...ys); y += 1.1) {
        n++;
        expect(nav.col.getFloorHeight(BX + x, BY + y, d.at.z + 0.6, Infinity), `${cell.toString(16)} (${x}, ${y})`).toBeGreaterThan(d.at.z - 0.55);
      }
    }
    expect(n).toBeGreaterThan(500);
  });

  it('a walk to the floor under them says there is no way at once, and drops into no pit', async () => {
    const { DungeonHost } = await import('./_harness/dungeonWalk.js');
    const host = new DungeonHost(nav, { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) }, LB, { rooms: true });
    const t0 = host.now();
    const r = await host.walkTarget(START, AT, '0x890401a9', { timeoutMs: 170_000 });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/no doorway, stair or ramp joins the two parts/);
    expect(host.now() - t0).toBeLessThan(5_000);
    expect(host.traces.join('\n')).not.toMatch(/walk drop/);
  }, 120_000);
});
