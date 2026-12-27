/**
 * BUG.held-items-never-released — on the GDL family (Dark Majesty, AC1999) a monster's death sends a DeleteObject for the
 * monster alone; ours unparented its weapon and shield and kept them for the session (prod 2026-12-27, Seedsow: 224
 * objects at login, 4555 after 20 h). Retail destroys what nothing holds after NONVISIBLE_OBJECT_DESTRUCTION_TIME
 * (ACCWeenieObject::ObjectBeingDeleted @ 0058e4d0, CPlayerSystem::RecvNotice_ServerSaysMoveItem @ 00563260).
 */
import { describe, expect, it, vi } from 'vitest';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { NONVISIBLE_OBJECT_DESTRUCTION_TIME as T } from '../packages/renderer/src/world/ObjectMaint.js';

const CELL = 0xdc740028, MOB = 0x80010001, SWORD = 0x80020001, SHIELD = 0x80020002, ME = 0x50000001;
const at = { landblock: CELL, x: 10, y: 10, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 };
const data = (guid: number, over: object = {}): any => ({
  guid, name: `o${guid.toString(16)}`, weenieClassId: 1, setupId: 0, iconId: 0, itemType: 1, physicsState: 0, position: at,
  basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], ...over,
});
const held = (guid: number, by: number): any => data(guid, { position: null, wielderId: by, physicsParentId: by, parentLocation: 1 });

function rig() {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const som = new ServerObjectManager({} as any, {} as any, { add: () => {}, remove: () => {} } as any);
  (som as unknown as { localPlayerGuid: number }).localPlayerGuid = ME;
  let t = 1000;
  const run = (sec: number, viewer?: number): void => { for (let i = 0; i < sec; i++) { t++; som.updateObjectMaint(() => true, t, viewer); } };
  const has = (g: number): boolean => som.getAllObjects().has(g);
  return { som, run, has };
}

describe('what a deleted holder held', () => {
  it('goes 25 s after it, on the server\'s delete of the monster alone', () => {
    const { som, run, has } = rig();
    som.createObject(data(MOB)); som.createObject(held(SWORD, MOB)); som.createObject(held(SHIELD, MOB));
    run(60);
    expect(som.getAllObjects().size).toBe(3); // held: stays as long as its holder
    som.deleteObject(MOB);
    run(T - 2);
    expect([has(SWORD), has(SHIELD)]).toEqual([true, true]);
    run(4);
    expect(som.getAllObjects().size).toBe(0);
  });

  it('a night of kills leaves nothing behind', () => {
    const { som, run } = rig();
    for (let i = 0; i < 200; i++) {
      som.createObject(data(MOB + i)); som.createObject(held(0x90000000 + i, MOB + i));
      run(3); som.deleteObject(MOB + i);
    }
    expect(som.getAllObjects().size).toBeLessThan(12);
    run(T + 2);
    expect(som.getAllObjects().size).toBe(0);
  });

  it('taken up by a new holder, or put on the ground, it stays', () => {
    const { som, run, has } = rig();
    som.createObject(data(MOB)); som.createObject(data(MOB + 1)); som.createObject(held(SWORD, MOB)); som.createObject(held(SHIELD, MOB));
    som.deleteObject(MOB);
    run(10);
    som.parentEvent(SWORD, MOB + 1, 1, 9);
    som.updatePosition({ guid: SHIELD, flags: 4, landblock: CELL, x: 12, y: 12, z: 0, rw: 1, rx: 0, ry: 0, rz: 0, positionSequence: 9, teleportSequence: 0 } as any);
    run(120);
    expect([has(SWORD), has(SHIELD)]).toEqual([true, true]);
  });

  it('named by the server after it went, it comes back from its record', () => {
    const { som, run, has } = rig();
    som.createObject(data(MOB)); som.createObject(held(SWORD, MOB));
    som.deleteObject(MOB); run(T + 2);
    expect(has(SWORD)).toBe(false);
    expect(som.holdsReleased(SWORD)).toBe(true);
    som.reviveReleased(SWORD, (rec) => { som.createObject(rec); });
    expect(has(SWORD)).toBe(true);
  });
});

describe('an item in no cell', () => {
  it('picked up by somebody else: gone after 25 s; ours, a shop\'s, a trade\'s or an open chest\'s: kept', () => {
    const { som, run, has } = rig();
    som.keepsOutOfWorld = (g) => g === SHIELD;
    for (const g of [SWORD, SHIELD]) { som.createObject(data(g)); som.pickupEvent(g, 9); }
    run(T + 2);
    expect([has(SWORD), has(SHIELD)]).toEqual([false, true]);
    som.keepsOutOfWorld = null; // left the open chest's list
    run(T + 2);
    expect(has(SHIELD)).toBe(false);
  });

  it('in our own hand: kept', () => {
    const { som, run, has } = rig();
    som.createObject(held(SWORD, ME));
    run(T * 3);
    expect(has(SWORD)).toBe(true);
  });

  it('in a dungeon it too waits for a change of cell', () => {
    const { som, run, has } = rig();
    som.createObject(data(MOB)); som.createObject(held(SWORD, MOB)); run(1, 0x01e30100);
    som.deleteObject(MOB);
    run(T + 5, 0x01e30100);
    expect(has(SWORD)).toBe(true);
    run(1, 0x01e30101);
    expect(has(SWORD)).toBe(false);
  });
});
