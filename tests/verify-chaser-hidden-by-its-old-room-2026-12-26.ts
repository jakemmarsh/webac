/**
 * BUG.chaser-hidden-by-its-old-room (2026-12-26) — in a dungeon a monster was in the world or out of it by the room the
 * server last placed it in, not the one it had walked into since. The server says nothing while a monster sticks to its
 * target (ACE Monster_Tick.cs), so one that had followed the player for seconds vanished and froze as soon as its old
 * room was out of the player's sight (local, end of retail: 0.5 s at 8-11 m, last placed 6.4 s before).
 *
 * Retail: the object's own steps change its cell (CPhysicsObj::SetPositionInternal @ 0x00515330), and it leaves
 * visibility with that one (CObjCell::release_objects @ 0x0052b490). Having no cell, it is placed by the next position
 * (MoveOrTeleport @ 0x00516330), not slid there from where it was hidden.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ME, MOB, Y0, creatureWorld } from './_harness/creatureWorld.ts';

beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

// Three rooms along y, 20 m each: A 0-20, B 20-40, C 40-.
const BLOCK = 0xa9b40000, A = BLOCK | 0x100, B = BLOCK | 0x101, C = BLOCK | 0x102;
const u = (n: number) => n >>> 0;
const roomAt = (y: number) => u(y - Y0 < 20 ? A : y - Y0 < 40 ? B : C);

function dungeon(finder = true) {
  const w = creatureWorld();
  w.me.y = Y0 + 36;
  w.som.setSurfaceCells({
    surfaceCellAt: () => 0, holdsSurfaceCell: () => false, surfaceFloorZ: () => null,
    ...(finder ? { dungeonCellAt: (_x: number, y: number) => roomAt(y) } : {}),
  });
  const o = w.spawn(MOB, 10, { position: { landblock: u(A), x: 100, y: 10, z: 10, rw: 1, rx: 0, ry: 0, rz: 0 } });
  let t = 1, seq = 50;
  return {
    ...w, o,
    /** The rooms the player's own sees; the maintenance pass. */
    see: (...cells: number[]) => w.som.updateObjectMaint((c) => cells.map(u).includes(u(c)), ++t, u(B)),
    put: (cell: number, y: number, isGrounded = true) => w.som.updatePosition({ guid: MOB, landblock: u(cell), x: 100, y, z: 10, rw: 1, rx: 0, ry: 0, rz: 0, velocityX: 0, velocityY: 0, velocityZ: 0, flags: isGrounded ? 0x4 : 0, isGrounded, instanceSequence: 1, positionSequence: ++seq, teleportSequence: 1, forcePositionSequence: 1 } as never),
    y: () => o.physics!.pos.y - Y0,
  };
}

describe('BUG.chaser-hidden-by-its-old-room', () => {
  it('a chaser that walked into the player\'s room stays when the room the server last placed it in goes out of sight', () => {
    const d = dungeon();
    d.chase(ME);
    d.tick(3.5);
    expect(d.y()).toBeGreaterThan(22);
    expect(u(d.o.physics!.cell)).toBe(u(B));
    d.see(B);
    expect(d.o.lostCell).toBeFalsy();
    const before = d.y();
    d.tick(0.5);
    expect(d.y()).toBeGreaterThan(before); // still coming, not frozen
  });

  it('the inverse: one that walked out of sight leaves the world, though the server last placed it in a room in sight', () => {
    const d = dungeon();
    d.chase(ME);
    d.tick(3.5);
    d.see(A);
    expect(d.o.lostCell).toBe(true);
    // …and is back when the room it stands in is in sight again, not its old one.
    d.see(A);
    expect(d.o.lostCell).toBe(true);
    d.see(B);
    expect(d.o.lostCell).toBe(false);
  });

  it('a hidden one the server places in sight stands there at once, no slide from the spot it was hidden at', () => {
    for (const grounded of [true, false]) {
      const d = dungeon();
      d.see(B);
      expect(d.o.lostCell).toBe(true);
      d.put(B, 30, grounded);
      expect(d.y()).toBeCloseTo(30, 3);
      expect(d.o.physics!.interp.queue.length).toBe(0);
      d.see(B);
      expect(d.o.lostCell).toBe(false);
    }
  });

  it('one hidden and placed in another room out of sight stays hidden, then comes back by that room', () => {
    const d = dungeon();
    d.see(B);
    d.put(C, 45);
    d.see(B);
    expect(d.o.lostCell).toBe(true);
    d.see(B, C);
    expect(d.o.lostCell).toBe(false);
    expect(d.y()).toBeCloseTo(45, 3);
  });

  it('one in sight still slides to its next place; one that stands still keeps the server\'s room', () => {
    const d = dungeon();
    d.put(A, 12);
    expect(d.y()).toBeCloseTo(10, 3);
    d.tick(1);
    expect(d.y()).toBeCloseTo(12, 1);
    const still = dungeon();
    still.o.physics!.cell = u(C);
    still.tick(1);
    expect(u(still.o.physics!.cell)).toBe(u(C));
  });

  it('with no dungeon collision resident, the server\'s room counts, as before', () => {
    const d = dungeon(false);
    d.chase(ME);
    d.tick(3.5);
    d.see(B);
    expect(d.o.lostCell).toBe(true);
  });
});
