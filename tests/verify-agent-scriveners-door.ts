/**
 * The Holtburg scriveners' building (end of retail, landblock 0xA9B3, 2026-10-16 10:55–11:06Z): Arcanist bought from
 * the Scrivener of War Magic and stood in cell 0xA9B30102 behind him. Every walk out (walk_to Renald the Eldest, a
 * follow of Bulwark) stalled in place for minutes, Used "Door" #7a9b3006 six times and gave up ("tried the door, which
 * stayed shut: locked"). Two causes, both reproduced here on the real cells:
 *  1. #7a9b3006 is the UPSTAIRS balcony door (z 119, over the ground-floor doorways at z 116): the walk's
 *     door-in-the-doorway match was 2D, so it detoured to a door 3 m overhead and Used it again and again (each Use
 *     swings an ACE door the other way: Door.ActOnUse), then called it locked after two silent Uses.
 *  2. The Scrivener of War Magic stands beside the doorway out of 0x0102: the walk's probe leaves creatures out (they
 *     move), so every search led through his body and the body stood against him.
 * The world: ACE-World-16PY-Patches 6 LandBlockExtendedData/A9B3.sql (doors weenie 412 "door-aluvian-house", Setup
 * 0x0200027C, PhysicsState 8, unlocked; the scriveners weenies 20205–20226, Setups 0x02000001 / 0x0200004E,
 * PhysicsState 0x200418), the cells and their statics from the cell DAT. DAT-gated: loads in beforeAll.
 */
import { newQuantum } from '../packages/renderer/src/player/RetailQuantum.js';
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import type { DungeonNav } from './_harness/dungeonNav.js';
import type { Ac1999Fixture } from './_harness/ac1999Fixtures.js';

const LB = 0xa9b30000;
const door = (guid: number, x: number, y: number, z: number, qw: number, qz: number): Ac1999Fixture => ({
  guid, wcid: 412, name: 'Door', cell: LB, x, y, z, quat: { w: qw, x: 0, y: 0, z: qz }, setupId: 0x0200027c, itemType: 128, physicsState: 8, locked: false, door: true,
});
const npc = (guid: number, wcid: number, name: string, cell: number, x: number, y: number, z: number, qw: number, qz: number, setupId: number): Ac1999Fixture => ({
  guid, wcid, name, cell: (LB | cell) >>> 0, x, y, z, quat: { w: qw, x: 0, y: 0, z: qz }, setupId, itemType: 0x10, physicsState: 0x200418, locked: false, door: false,
});
const FIXTURES: Ac1999Fixture[] = [
  door(0x7a9b3004, 180.2, 77.59, 116.01, 1, 0),
  door(0x7a9b3005, 184.695, 82.545, 115.995, 0.707107, 0.707107),
  door(0x7a9b3006, 183.245, 83.895, 118.995, 1, 0),
  door(0x7a9b3007, 182.21, 80.19, 119, 0.707107, 0.707107),
  npc(0x7a9b3009, 20217, 'Apprentice Scrivener of Life Magic', 0x102, 184.705, 85.6623, 116.005, -0.640611, -0.767865, 0x02000001),
  npc(0x7a9b300a, 20205, 'Apprentice Scrivener of Creature Magic', 0x103, 178.117, 85.9785, 116.005, 0.34272, -0.939438, 0x0200004e),
  npc(0x7a9b3016, 20209, 'Journeyman Scrivener of Creature Magic', 0x108, 184.464, 86.8825, 119.005, -0.561384, -0.827555, 0x0200004e),
  npc(0x7a9b3017, 20210, 'Scrivener of Creature Magic', 0x108, 182.096, 88.1446, 119.005, -0.287065, -0.957911, 0x0200004e),
  npc(0x7a9b3018, 20226, 'Scrivener of War Magic', 0x100, 182.336, 87.0061, 116.005, -0.001401, -0.999999, 0x0200004e),
  npc(0x7a9b3013, 43354, 'Scrivener of Void Magic', 0x103, 177.444, 79.747, 116.005, 0.812668, -0.582727, 0x02000001),
];

describe.skipIf(!existsSync(DAT_PATHS.cell) || !existsSync(DAT_PATHS.portal))('Holtburg scriveners (landblock 0xA9B3, end of retail)', () => {
  let nav: DungeonNav;
  beforeAll(async () => {
    const { dungeonNav } = await import('./_harness/dungeonNav.js');
    nav = await dungeonNav(LB, { statics: true, surface: true, runRate: 2, bodySpeed: 8 }); // a town building: the live client walks it outdoors; a real run, 8 m/s
  }, 120_000);
  afterEach(() => vi.useRealTimers());

  // Harness = the live client here (BUG.planner-live-jump-gap; both starts walked live to the front door 2026-11-08 and
  // 2026-12-25 and arrived): the building is walked in the OUTDOOR movement (dungeonNav surface), the body at the run's
  // speed with one sliding normal, the NPCs' disks at their live size (Setup block radius 0.48), the planner flying
  // jumps with the live flight body (navFlight), and the frames uneven, as live ones are: the way out is over a 0.8 m
  // plinth, which takes a step of about 0.13 m or more (below), decided over retail's 1/30 s update at any frame rate.
  // The walk is run from each phase of the frame cycle, and at even frame rates.
  const FRAMES = [8.3, 16.7, 16.7, 8.3, 25, 16.7, 8.3, 16.7, 33.3, 16.7];
  const RATES = [...FRAMES.map((_, k) => [...FRAMES.slice(k), ...FRAMES.slice(0, k)]), ...[30, 60, 120, 144, 240].map((hz) => [1000 / hz])];
  for (const start of [{ x: 182.8, y: 87.9, z: 116 }, { x: 183.3, y: 87.2, z: 116.815 }]) {
    it(`walks out of 0x0102 from (${start.x}, ${start.y}) past the scrivener, never Using the door upstairs`, async () => {
      const { DungeonHost } = await import('./_harness/dungeonWalk.js');
      const stuck: string[] = [];
      for (const frameMs of RATES) {
        vi.useFakeTimers();
        const host = new DungeonHost(nav, { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) }, LB, { fixtures: FIXTURES, creatures: true, frameMs });
        host.objectReach = (g) => (host.object(g)?.itemType ?? 0) & 0x10 ? 0.48 : 0;
        try {
          // The front door #7a9b3004: the way out toward Renald, and what the live walks were sent to.
          const r = await host.walkTarget(0xa9b30102, start, 0x7a9b3004, { maxMs: 120_000 });
          if (!r.ok) stuck.push(`frames ${frameMs.slice(0, 3).join(', ')} ms: ${r.message}\n${host.traces.join('\n')}`);
          expect(host.sent.filter((s) => s === 'use 7a9b3006' || s === 'use 7a9b3007'), host.traces.join('\n')).toEqual([]);
          expect(host.traces.filter((l) => /\blocked\b|did not open/.test(l))).toEqual([]);
        } finally {
          host.dispose();
          vi.useRealTimers();
        }
      }
      expect(stuck).toEqual([]);
    }, 120_000);
  }

  // BUG.step-up-needs-long-frame: straight south at the plinth from clear floor. ACE's port of the retail transition
  // (tools/ace-physics-harness, `runs`) climbs it with 0.133 to 0.333 m steps and stands before it with 0.067 and 0.1 m
  // ones. Retail's step is at least 1/30 s (0.27 m at this run), so a frame's step alone (no quantum) must not decide.
  it('climbs the plinth at every frame rate, as retail does; a 1/120 s step alone stands before it', () => {
    const rise = (hz: number, quantum: boolean): { top: number; south: number } => {
      const slide = { slidingNormal: null, ...(quantum ? { quantum: newQuantum() } : {}) };
      let p = { x: 0xa9 * 192 + 180.7, y: 0xb3 * 192 + 88, z: 116 }, top = 0;
      for (let i = 0; i < hz / 4; i++) { p = nav.stepBody(p, 0, -8 / hz, 1 / hz, slide); top = Math.max(top, p.z - 116); }
      return { top, south: 0xb3 * 192 + 88 - p.y };
    };
    expect(rise(120, false).top).toBeLessThan(0.05);
    for (const hz of [30, 60, 120, 144, 240]) {
      const r = rise(hz, true);
      expect(r.top, `${hz} Hz`).toBeGreaterThan(0.7);
      expect(r.top, `${hz} Hz`).toBeLessThan(0.95);
      expect(r.south, `${hz} Hz: no more than the asked 2 m`).toBeLessThanOrEqual(2 + 1e-6);
    }
  });
});
