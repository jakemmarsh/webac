/**
 * BUG.hill-over-room-falls-in — landblock 0x482E, Count Phainor's Tomb: the room 0x482E0131 (floor z 3.66, volume up to
 * z 9.2) comes up through the hill over it, so a body on the hill was taken for one in the room and dropped 3-6 m.
 * Retail's body on the land enters a room only through a building's portals (CSortCell::find_transit_cells @ 0x00534080,
 * CEnvCell::check_building_transit @ 0x0052c5d0, CObjCell::find_cell_list @ 0x0052b4e0).
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { surfaceBodyCell, surfaceCellScanDue } from '../packages/renderer/src/world/SurfaceCellScan.js';
import { standingCell } from '../packages/renderer/src/world/outdoorGround.js';
import { surfaceViewerCell } from '../packages/renderer/src/scene/ViewerBoom.js';
import type { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import type { MovementServices } from '../packages/renderer/src/player/OutdoorMovement.js';
import { buildLandblockWorld } from './_harness/a9b4-world.js';
import { surfaceWalk, type SurfaceFrame } from './_harness/surfaceFrames.js';

const ROOM = 0x482e0131, LAND = 0x482e001a;
const OX = 0x48 * 192, OY = 0x2e * 192;
const hasDats = ['client_portal.dat', 'client_cell_1.dat'].every((f) => existsSync(resolve(__dirname, '../dat', f)));

describe('surfaceBodyCell', () => {
  it('is the room, else the land cell under the feet', () => {
    expect(surfaceBodyCell(ROOM, false, OX + 76, OY + 36.6, 3.66, 8.7)).toBe(ROOM);
    expect(surfaceBodyCell(0, false, OX + 76, OY + 36.6, 8.7, 8.7)).toBe(LAND);
  });
  it('is not known with the room lost, the terrain not loaded or the feet under it', () => {
    expect(surfaceBodyCell(0, true, OX + 76, OY + 36.6, 8.7, 8.7)).toBe(0);
    expect(surfaceBodyCell(0, false, OX + 76, OY + 36.6, 8.7, null)).toBe(0);
    expect(surfaceBodyCell(0, false, OX + 76, OY + 36.6, 3.66, 8.7)).toBe(0);
  });
  it('from a land cell the room is always looked for', () => {
    expect(surfaceCellScanDue(LAND, false, 8.7, () => { throw new Error('terrain read'); })).toBe(true);
  });
});

describe.skipIf(!hasDats)('the hill over 0x482E0131', () => {
  let S: MovementServices, dc: DungeonCollision;
  beforeAll(async () => {
    S = (await buildLandblockWorld(0x48, 0x2e, { interiors: true }))({ slidingNormal: null });
    dc = S.outdoorCollision as DungeonCollision;
  }, 60_000);
  const over = (f: SurfaceFrame[]): number[] => f.map((p) => p.feet - p.terrain!);
  const ground = (x: number, y: number): number => S.terrain.getHeightAt(OX + x, OY + y)!;

  const CROSSINGS: [string, { x: number; y: number; z?: number }, [number, number]][] = [
    ['E along y 33', { x: 69, y: 33 }, [90, 33]], ['W along y 36.6', { x: 94, y: 36.6 }, [66, 36.6]],
    ['W along y 40', { x: 94, y: 40 }, [66, 40]], ['S along x 78', { x: 78, y: 46 }, [78, 25]],
    ['N along x 80', { x: 80, y: 27 }, [80, 45]],
  ];
  for (const [name, at, to] of CROSSINGS) {
    for (const [rate, dt, speed] of [['60 fps', 1 / 60, 4.5], ['a slow 5 fps', 0.2, 10]] as const) {
      it(`${name} stays on the terrain at ${rate}, and no wall or ceiling holds it`, () => {
        const f = surfaceWalk(S, 0x48, 0x2e, { at, legs: [to], dt, speed });
        for (const h of over(f)) expect(Math.abs(h)).toBeLessThan(0.05);
        expect(f.every((p) => p.cell === 0)).toBe(true);
        expect(Math.hypot(f.at(-1)!.x - to[0], f.at(-1)!.y - to[1])).toBeLessThan(0.5);
      });
    }
  }
  it('is the fall the client had before it knew the land cell (the harness reproduces the bug)', () => {
    const f = surfaceWalk(S, 0x48, 0x2e, { at: { x: 94, y: 36.6 }, legs: [[66, 36.6]], landCells: false });
    expect(Math.min(...over(f))).toBeLessThan(-2);
  });
  it('a body set down at 76, 36.6, z 11 lands on the hill, and so does a jump there', () => {
    const drop = surfaceWalk(S, 0x48, 0x2e, { at: { x: 76, y: 36.6, z: 11 }, legs: [], seconds: 3 });
    expect(drop.at(-1)!.feet).toBeCloseTo(ground(76, 36.6), 1);
    const jump = surfaceWalk(S, 0x48, 0x2e, { at: { x: 76, y: 36.6 }, legs: [], jumpUp: 8, seconds: 4 });
    expect(Math.max(...over(jump))).toBeGreaterThan(2.5); // the room's ceiling does not stop it
    expect(jump.at(-1)!.feet).toBeCloseTo(ground(76, 36.6), 1);
    expect(jump.at(-1)!.cell).toBe(0);
  });

  const roomFloor = { x: 76, y: 36.6, z: 3.66 };
  it('a body in the room stays there, with its room known or looked for by volume', () => {
    for (const start of [{ room: ROOM }, { unknown: true }, {}]) {
      const f = surfaceWalk(S, 0x48, 0x2e, { at: roomFloor, legs: [[72, 36]], ...start });
      expect(f.at(-1)!.cell).toBe(ROOM);
      expect(f.at(-1)!.feet).toBeCloseTo(3.66, 1);
    }
  });
  it('the shaft cell 0x482E014F, whose top is under its ledge, is still entered from the land', () => {
    for (const landCells of [false, true]) {
      const f = surfaceWalk(S, 0x48, 0x2e, { at: { x: 57.3, y: 154.6, z: 100.2 }, legs: [[57.3, 157.6], [57.3, 158.6], [56, 160]], landCells, seconds: 3, insideShell: () => true });
      expect(f.some((p) => p.cell === 0x482e014f), `land cells ${landCells}`).toBe(true);
    }
  });

  it('another body: on the hill it has no room; the server\'s cell and a room it is in stand', () => {
    const p = (x: number, z: number) => ({ x: OX + x, y: OY + 36.6, z });
    expect(dc.remoteBodyCell(LAND, LAND, p(80, ground(80, 36.6)), p(76, ground(76, 36.6)))).toBe(0);
    expect(dc.remoteBodyCell(LAND, ROOM, p(76, 3.66), p(76, 3.66))).toBe(ROOM);
    expect(dc.remoteBodyCell(ROOM, ROOM, p(76, 3.66), p(74, 3.66))).toBe(ROOM);
    expect(dc.remoteBodyCell(0, ROOM, p(76, 3.66), p(76, 3.66))).toBe(ROOM);
  });
  it('a point on the hill is the land\'s for agent paths and set-down objects, one on the room\'s floor the room\'s', () => {
    dc.setBodyCell(0);
    const src = {
      terrainHeight: (x: number, y: number) => S.terrain.getHeightAt(x, y),
      cellAt: (x: number, y: number, f: number) => dc.findCellContaining(x, y, f + dc.lowerSphereHeight, 0),
      roomFloorAt: (x: number, y: number, f: number) => dc.floorBelow(x, y, f + 0.5),
    };
    expect(standingCell(src, OX + 78, OY + 36.6, ground(78, 36.6), LAND)).toBe(LAND);
    expect(standingCell(src, OX + 76, OY + 36.6, 3.66, LAND)).toBe(ROOM);
  });
  it('the camera and a missile over the hill are not in the room', () => {
    dc.setBodyCell(LAND);
    const y = ground(80, 36.6);
    const pivot = new THREE.Vector3(OX + 80, y + 1.5, OY + 36.6), cam = new THREE.Vector3(OX + 80, y + 0.4, OY + 38);
    const world = { collision: dc, seenOutside: () => true };
    expect(dc.findCellContaining(cam.x, cam.z, cam.y)).toBe(ROOM); // by volume it would be
    expect(surfaceViewerCell({ ...world, pivot }, LAND, cam)).toBe(LAND);
    expect(dc.getCameraDistance(pivot, 0, 1, 3, -0.3)).toBeGreaterThan(2.9);
    const from = { x: OX + 72, y: ground(72, 36.6) + 0.6, z: OY + 36.6 }, to = { x: OX + 88, y: ground(88, 36.6) + 1.2, z: OY + 36.6 };
    expect(dc.sweepSphere(from, to, 0.1, dc.landPathFrom(LAND))).toBeNull();
    dc.setBodyCell(0);
  });
});

describe.skipIf(!hasDats)('a room left at any frame rate', () => {
  it('0x3A110101: the door out does not lead into the buried shaft 0x3A11012B beside it', async () => {
    const S = (await buildLandblockWorld(0x3a, 0x11, { interiors: true }))({ slidingNormal: null });
    for (const doorway of [96, 97]) for (const dt of [1 / 60, 0.1, 0.2]) {
      const f = surfaceWalk(S, 0x3a, 0x11, { at: { x: 84, y: 84, z: 8.2 }, room: 0x3a110101, legs: [[84, 88], [84, doorway], [84, 99], [84, 103]], dt, speed: 10 });
      expect(f.at(-1)!.cell).toBe(0);
      expect(f.at(-1)!.feet).toBeCloseTo(f.at(-1)!.terrain!, 1);
    }
  }, 60_000);
});

// The same bug under the towns of the older worlds: a room under the ground whose volume comes up through it.
for (const era of [
  { name: 'Dark Majesty', set: 'classic-dereth-1.1', portal: 'client_portal.dat', cell: 'client_cell_1.dat', block: 0xe822, room: 0xe8220104 },
  { name: 'AC1999', set: 'ac1999-retail', portal: 'portal.dat', cell: 'cell.dat', block: 0xc95b, room: 0xc95b0104 },
]) {
  const dats = { portal: resolve(__dirname, '../dat-sets', era.set, era.portal), cell: resolve(__dirname, '../dat-sets', era.set, era.cell), ac1999: era.name === 'AC1999' };
  describe.skipIf(!existsSync(dats.portal) || !existsSync(dats.cell))(`the ground over a buried room (${era.name})`, () => {
    it(`holds a body over 0x${era.room.toString(16)}`, async () => {
      const BX = era.block >> 8, BY = era.block & 0xff;
      const S = (await buildLandblockWorld(BX, BY, { interiors: true, dats }))({ slidingNormal: null });
      const dc = S.outdoorCollision as DungeonCollision;
      const b = (dc as unknown as { envCells: Map<number, { cellBox: { minX: number; maxX: number; minY: number; maxY: number } }> }).envCells.get(era.room)!.cellBox;
      let tried = 0;
      for (let x = b.minX + 0.5; x < b.maxX; x += 1) for (let y = b.minY + 0.5; y < b.maxY; y += 1) {
        const z = S.terrain.getHeightAt(x, y)!;
        dc.setBodyCell(0);
        const floor = dc.floorBelow(x, y, z + 0.3);
        if (dc.findCellContaining(x, y, z + dc.lowerSphereHeight, 0) !== era.room || floor === null || floor > z - 1) continue;
        const at = { x: x - BX * 192, y: y - BY * 192 };
        const run = (landCells: boolean) => surfaceWalk(S, BX, BY, { at, legs: [], jumpUp: 0.5, seconds: 2, landCells, insideShell: () => true }).at(-1)!;
        if (run(false).feet > z - 0.5) continue;
        tried++;
        expect(run(true).feet).toBeCloseTo(z, 1);
      }
      expect(tried).toBeGreaterThan(5);
    }, 60_000);
  });
}
