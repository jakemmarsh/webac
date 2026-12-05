/**
 * BUG.surface-cell-guard-far-rooms (prod, end of retail, build 2ef35603ba80, 2026-12-04).
 *
 * The BUG.stale-surface-cell-sent guard fired for the first time in prod: `stale surface cell 76e901a6 in an
 * outgoing position (sent 76ea0000)`. It was a false positive. 0x76E901A6 is one of the rooms of the walk-in
 * complex under building 0x010045CD of 0x76E9 (208 rooms reached through its door): EnvCell flags 2 (not
 * SeenOutside), Environment 0x0D000107, origin (128, 289.78, 94.8) in 0x76E9's frame, i.e. 97.8 m into 0x76EA.
 * The guard measured the body from the room's LANDBLOCK (allowed 96 m outside it, sized from SeenOutside rooms
 * only), so a player walking legitimately in those rooms was "corrected": ACE was told they stood on 0x76EA's
 * land cell above the complex, and main.ts dropped the room (the player counted as outdoors under the terrain).
 * End of retail has 3,975 walkable rooms in 11 blocks past that 96 m (0x200F's to y −927), Dark Majesty 1.1 790.
 *
 * Fix: the guard measures the body from the room's own bounds (DungeonCollision.envCellBounds via
 * MovementSync.surfaceCellBounds); the block frame is only the fallback for a room whose data is not registered.
 * The Coldeve case (0xA9B40162 with the body 200 m off) is still corrected.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import {
  MovementSync, SURFACE_CELL_FRAME_SLACK, surfaceCellDistance, type PlayerPosition, type MovementState, type SurfaceCellBounds,
} from '../packages/renderer/src/network/MovementSync.js';
import { DAT_PATHS, dataPath } from './_harness/dat.js';

const IDLE: MovementState = { forward: false, backward: false, turnLeft: false, turnRight: false, strafeLeft: false, strafeRight: false, running: true };

function sync(bounds?: (id: number) => SurfaceCellBounds | undefined) {
  const ms = new MovementSync({ sendMessage: () => {} } as never, () => 1);
  const corrected: [number, number, number][] = [];
  ms.onSurfaceCellCorrected = (stale, cell, outsideBy) => corrected.push([stale >>> 0, cell >>> 0, outsideBy]);
  if (bounds) ms.surfaceCellBounds = bounds;
  return { ms, corrected };
}

function at(worldX: number, worldY: number, surfaceCell: number): PlayerPosition {
  return { worldX, worldZ: worldY, groundY: 94.8, playerYaw: 0, landblock: 0, localX: 0, localY: 0, localZ: 94.8, inDungeon: false, onGround: true, surfaceCell };
}

const ROOM = 0x76e901a6;
const OX = 0x76 * 192, OY = 0xe9 * 192;
/** 0x76E901A6's room, roughly: a 10 m square about its origin (128, 289.78) in 0x76E9's frame. */
const ROOM_BOUNDS: SurfaceCellBounds = { minX: OX + 123, maxX: OX + 133, minY: OY + 284.78, maxY: OY + 294.78 };

describe('the outgoing guard measures the body from the room, not from its landblock', () => {
  it('a body in 0x76E901A6 (97.8 m into 0x76EA) goes out as the room in 0x76E9\'s frame (was: corrected to 0x76EA\'s land cell)', () => {
    const { ms, corrected } = sync((id) => (id === ROOM ? ROOM_BOUNDS : undefined));
    ms.update(IDLE, at(OX + 128, OY + 289.78, ROOM), 1000);
    expect(ms.lastSentFrame).toMatchObject({ cellId: ROOM });
    expect(ms.lastSentFrame!.y).toBeCloseTo(289.78, 3);
    expect(ms.surfaceCellCorrections).toBe(0);
    expect(corrected).toEqual([]);
  });

  it('the prod report, reproduced: with no room data the block frame decides and corrects it (sent 0x76EA…)', () => {
    const { ms, corrected } = sync();
    ms.update(IDLE, at(OX + 128, OY + 289.78, ROOM), 1000);
    expect((ms.lastSentFrame!.cellId >>> 16).toString(16)).toBe('76ea');
    expect(corrected.length).toBe(1);
    expect(corrected[0][0]).toBe(ROOM);
    expect(corrected[0][2]).toBeCloseTo(97.78, 1);
  });

  it('the Coldeve case stays corrected: 0xA9B40162 with the body 200 m away in 0xA9B3', () => {
    const a9b4: SurfaceCellBounds = { minX: 0xa9 * 192 + 100, maxX: 0xa9 * 192 + 115, minY: 0xb4 * 192 + 30, maxY: 0xb4 * 192 + 42 };
    const { ms, corrected } = sync((id) => (id === 0xa9b40162 ? a9b4 : undefined));
    ms.update(IDLE, at(0xa9 * 192 + 14.3, 0xb3 * 192 + 36, 0xa9b40162), 1000);
    expect((ms.lastSentFrame!.cellId >>> 16).toString(16)).toBe('a9b3');
    expect(corrected.length).toBe(1);
    expect(corrected[0][2]).toBeGreaterThan(SURFACE_CELL_FRAME_SLACK);
  });

  it('surfaceCellDistance: 0 inside the bounds, the horizontal gap outside them; the block fallback adds the slack back', () => {
    expect(surfaceCellDistance(ROOM, OX + 128, OY + 289.78, ROOM_BOUNDS)).toBe(0);
    expect(surfaceCellDistance(ROOM, OX + 136, OY + 298.78, ROOM_BOUNDS)).toBeCloseTo(5, 6);
    // A room the body is 100 m from, inside its own block's frame: the room's bounds say not in it.
    expect(surfaceCellDistance(ROOM, OX + 128, OY + 189.78, ROOM_BOUNDS)).toBeCloseTo(95, 6);
    expect(surfaceCellDistance(ROOM, OX + 128, OY + 150, ROOM_BOUNDS)).toBeGreaterThan(SURFACE_CELL_FRAME_SLACK);
    // Unknown bounds: the block frame (0 within 96 m of the block, else the gap past the block).
    expect(surfaceCellDistance(ROOM, OX + 60, OY + 280, undefined)).toBe(0);
    expect(surfaceCellDistance(ROOM, OX + 60, OY + 300, undefined)).toBeCloseTo(108, 6);
  });
});

// ── The real complex on the end-of-retail DATs ──

const haveDat = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);

describe.skipIf(!haveDat)('0x76E9 — the walk-in complex the prod player was in (end of retail)', () => {
  let dc: DungeonCollision;
  let walkable: number[];
  beforeAll(async () => {
    const { buildLandblockWorld } = await import('./_harness/a9b4-world.js');
    const base = (await buildLandblockWorld(0x76, 0xe9, { interiors: true }))({ slidingNormal: null });
    dc = base.outdoorCollision as DungeonCollision;
    walkable = [];
    for (let idx = 0x100; idx < 0x100 + 210; idx++) if (dc.hasCell((0x76e90000 | idx) >>> 0)) walkable.push((0x76e90000 | idx) >>> 0);
  }, 120_000);

  it('0x76E901A6 is a walkable room whose bounds lie in 0x76EA, past the old 96 m block slack', () => {
    expect(walkable).toContain(ROOM);
    const b = dc.envCellBounds(ROOM)!;
    expect(b).toBeDefined();
    expect(Math.floor(((b.minY + b.maxY) / 2) / 192)).toBe(0xea);
    expect((b.minY + b.maxY) / 2 - OY).toBeGreaterThan(192 + SURFACE_CELL_FRAME_SLACK);
  });

  it('a body at 0x76E901A6\'s middle is in it (the tracker keeps it) and goes out as the room', () => {
    const b = dc.envCellBounds(ROOM)!;
    const x = (b.minX + b.maxX) / 2, y = (b.minY + b.maxY) / 2;
    const floor = b.minZ + 0.05;
    expect(dc.nextBodyCell(ROOM, x, y, floor)).toBe(ROOM);
    const { ms, corrected } = sync((id) => dc.envCellBounds(id));
    ms.update(IDLE, at(x, y, ROOM), 1000);
    expect(ms.lastSentFrame).toMatchObject({ cellId: ROOM });
    expect(corrected).toEqual([]);
  });

  it('no room of the complex is ever corrected with the body at its middle (28 were with the block frame)', () => {
    let byBlock = 0;
    for (const id of walkable) {
      const b = dc.envCellBounds(id)!;
      const x = (b.minX + b.maxX) / 2, y = (b.minY + b.maxY) / 2;
      const room = sync((c) => dc.envCellBounds(c));
      room.ms.update(IDLE, at(x, y, id), 1000);
      expect(room.corrected, `0x${id.toString(16)}`).toEqual([]);
      const block = sync();
      block.ms.update(IDLE, at(x, y, id), 1000);
      byBlock += block.corrected.length;
    }
    expect(walkable.length).toBe(208);
    expect(byBlock).toBeGreaterThan(0);
  });
});

// ── Dark Majesty 1.1: the same shape in 0x1A8E (rooms to 158 m outside it) ──

const DM_CELL = dataPath('dat/sets/classic-dereth/client_cell_1.dat');
const DM_PORTAL = dataPath('dat/sets/classic-dereth/client_portal.dat');
const haveDm = existsSync(DM_CELL) && existsSync(DM_PORTAL);

describe.skipIf(!haveDm)('Dark Majesty 0x1A8E — rooms 158 m west of their block are not corrected', () => {
  let dc: DungeonCollision;
  beforeAll(async () => {
    const { buildLandblockWorld } = await import('./_harness/a9b4-world.js');
    const base = (await buildLandblockWorld(0x1a, 0x8e, { interiors: true, dats: { portal: DM_PORTAL, cell: DM_CELL } }))({ slidingNormal: null });
    dc = base.outdoorCollision as DungeonCollision;
  }, 120_000);

  it('every walkable room far outside the block goes out as itself with the body at its middle', () => {
    let far = 0;
    for (let idx = 0x100; idx < 0x400; idx++) {
      const id = (0x1a8e0000 | idx) >>> 0;
      const b = dc.envCellBounds(id);
      if (!b) continue;
      const x = (b.minX + b.maxX) / 2, y = (b.minY + b.maxY) / 2;
      if (surfaceCellDistance(id, x, y, undefined) <= SURFACE_CELL_FRAME_SLACK) continue;
      far++;
      const { ms, corrected } = sync((c) => dc.envCellBounds(c));
      ms.update(IDLE, at(x, y, id), 1000);
      expect(corrected, `0x${id.toString(16)}`).toEqual([]);
      expect(ms.lastSentFrame!.cellId >>> 0).toBe(id);
    }
    expect(far).toBeGreaterThan(0);
  });
});
