/**
 * BUG.dead-spot-no-room-walk-out (production 2026-12-30, JawnTide, ACE; landblock 0x011C, cells 0x011C02A7 and
 * 0x011C01E1): with no room for a step aside a mage's routine cast on from a spot where the server ended every bolt.
 * The place it walks to instead, chosen and walked in the real dungeon's rooms (cell DAT, the client's own collision).
 * The routine's side is in verify-routine-dead-bolt-spot-2026-12-28.ts.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { toGlobal, type AgentApi, type AgentHost, type BoltStep } from '../packages/renderer/src/agent/AgentApi.ts';
import { cellStandPoint, loadCellGraph, type CellGraph } from '../packages/renderer/src/agent/cellPath.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';
import type { DungeonNav } from './_harness/dungeonNav.ts';

const LB = 0x011c0000, NEAR = 0x80020003;

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('out of a dead nook in the real dungeon', () => {
  let nav: DungeonNav, graph: CellGraph;
  let DungeonHost: typeof import('./_harness/dungeonWalk.ts').DungeonHost;
  beforeAll(async () => {
    ({ DungeonHost } = await import('./_harness/dungeonWalk.ts'));
    nav = await (await import('./_harness/dungeonNav.ts')).dungeonNav(LB, { statics: true });
    graph = loadCellGraph(openDat(DAT_PATHS.cell), openDat(DAT_PATHS.portal), LB);
  }, 120_000);
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  for (const c of [0x02a7, 0x01e1]) {
    it(`from 0x011C0${c.toString(16).toUpperCase()}: an open place 5 to 20 m off on this floor, and the walk gets there`, async () => {
      const cell = (LB | c) >>> 0, at = cellStandPoint(graph, cell)!;
      const h = new DungeonHost(nav, { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) }, LB, { rooms: true });
      (h as AgentHost).roomAhead = () => false;
      h.add({ guid: NEAR, name: 'Tumerok Major', itemType: 0x10, objectDescFlags: 0x10, level: 60, cell, x: at.x, y: at.y + 1.5, z: at.z });
      const steps: BoltStep[] = [];
      const dead = (api: AgentApi): BoltStep | null => { vi.spyOn(api, 'boltSpotDead').mockReturnValue({ n: 2, targets: 1, born: true }); return api.boltStepAside(NEAR, 0, {}); };
      const r = await h.run(cell, at, (api) => {
        expect(api.boltStepAside(NEAR), 'no step, and no leave to walk off').toBeNull();
        const s = dead(api);
        expect(s, 'no place').not.toBeNull();
        steps.push(s!);
        return api.walkStepAside(s!);
      }, { maxMs: 40_000 });
      expect(r.ok, `${r.message}\n${h.traces.join('\n')}`).toBe(true);
      const s = steps[0], o = toGlobal(LB, 0, 0), d = Math.hypot(s.place!.x - o.x - at.x, s.place!.y - o.y - at.y);
      expect(s.open).toBe(true);
      expect(d).toBeGreaterThanOrEqual(5);
      expect(d).toBeLessThanOrEqual(20);
      expect(Math.hypot(h.me.x - (s.place!.x - o.x), h.me.y - (s.place!.y - o.y))).toBeLessThan(1.5);
      expect(Math.abs(h.me.z - at.z)).toBeLessThan(2.5);
    }, 60_000);
  }
});
