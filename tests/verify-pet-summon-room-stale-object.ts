/**
 * BUG.pet-summon-room-stale-object (webac#38, 2026-12-10) — "Summoning fails after random period of time when
 * hunting inside a dungeon": the VTank macro's Summon Pets asks ServerObjectManager.roomAhead for 3 m of room, and
 * held the summon in silence when there was none.
 *
 * roomAhead kept its own copy of the missile sweep's object loop without the in-cell rule
 * (ServerObjectManager.inWorldForMissiles): an object that had left the world (SmartBox::DoPickupEvent @ 0x00452240 →
 * CPhysicsObj::leave_world @ 0x005155a0) or whose cell was released (CPhysicsObj::leave_visibility @ 0x00514220)
 * keeps its record, mesh and last place, and took the room from there. It now runs the one sweep lineOfFire runs
 * (missileSegmentContact) and names what is in the way.
 *
 * Both directions: nothing out of the world blocks, and nothing in the world stops blocking (a closed door, a wall
 * behind a released object, an object that comes back). The missile flight sweep (missileSweepFor) follows the same
 * rule for creatures: one frozen in a released cell stops no arrow.
 *
 * Drives the real ServerObjectManager through CreateObject, PickupEvent, UpdatePosition and the object upkeep; only
 * the geometry of a hit (the DAT collision) is a stand-in. ServerObjectManager is shared by all three eras: nothing
 * here reads an era.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { PhysicsState } from '@ac/shared';
import type { CreateObjectData } from '@ac/network';
import { ServerObjectManager, type ServerObject } from '../packages/renderer/src/world/ServerObjectManager.js';

const LB = 0x01E30105; // a dungeon cell (Arwic Mines)
const OTHER_CELL = 0x01E30106;
const BX = 0x01 * 192, BY = 0xE3 * 192;
// Our character at block (100, 100), facing north; the door 1.5 m north of it.
const ME = { x: BX + 100, y: BY + 100, z: 6 };

type V3 = { x: number; y: number; z: number };

function makeSOM(): ServerObjectManager {
  const som = new ServerObjectManager({} as never, {} as never, { add: () => {}, remove: () => {} } as never);
  (som as unknown as { buildMesh: () => THREE.Group }).buildMesh = () => new THREE.Group();
  som.missileLocalPlayer = () => ({ ...ME, radius: 0.5, height: 1.8 });
  som.missileEnvironmentSweep = () => null;
  // Each object is a 0.2 m thick slab across the line at its own AC y (the stand-in for its Setup's collision).
  som.missileObjectSweep = (o: ServerObject, from: V3, to: V3) => {
    const y = o.worldZ;
    if (!(from.y < y && to.y >= y)) return null;
    return { t: (y - from.y) / (to.y - from.y), normal: { x: 0, y: -1, z: 0 } };
  };
  return som;
}

function createData(guid: number, over: Partial<CreateObjectData> = {}): CreateObjectData {
  return {
    guid, name: 'Door', weenieClassId: 412, itemType: 0x80 /* Misc */,
    position: { landblock: LB, x: 100, y: 101.5, z: 6, rw: 1, rx: 0, ry: 0, rz: 0 },
    setupId: 0x020001a3, motionTableId: 0, iconId: 0,
    physicsState: 0, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
    basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
    containerId: 0, wielderId: 0, currentWieldedLocation: 0, parentLocation: 0,
    validLocations: 0, stackSize: 0, maxStackSize: 0, value: 0, burden: 0,
    uiEffects: 0, usable: 0, useRadius: 0.6,
    velocityX: 0, velocityY: 0, velocityZ: 0, soundTableId: 0,
    objScale: 1.0, translucency: 0, defaultScript: 0, defaultScriptIntensity: 1.0,
    iconOverlayId: 0, iconUnderlayId: 0, cooldownId: 0, cooldownDuration: 0,
    timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 5],
    ...over,
  } as CreateObjectData;
}

const wallNorthAt = (wallY: number) => (from: V3, to: V3) =>
  (to.y < wallY ? null : { t: Math.max(0, (wallY - from.y) / (to.y - from.y)), normal: { x: 0, y: -1, z: 0 } });

describe('roomAhead: the one in-cell rule of the missile sweeps (BUG.pet-summon-room-stale-object)', () => {
  it('a solid object in the world ahead takes the room, named and placed', () => {
    const som = makeSOM();
    som.createObject(createData(0x7a000001));
    const r = som.roomAheadInfo(0, 3)!;
    expect(r.room).toBe(false);
    expect(r.blocker).toBe('Door');
    expect(r.object).toBe(true);
    // About where its near face is (the swept sphere's centre stops a radius short of it).
    expect(r.at).toBeGreaterThan(1.4);
    expect(r.at).toBeLessThan(2.0);
    expect(som.roomAhead(0, 3)).toBe(false);
    // Behind you it takes none.
    expect(som.roomAheadInfo(180, 3)).toEqual({ room: true });
  });

  it('a wall is named as one; the floor and the ceiling by the contact normal', () => {
    const som = makeSOM();
    som.missileEnvironmentSweep = wallNorthAt(ME.y + 2);
    expect(som.roomAheadInfo(0, 3)).toMatchObject({ room: false, blocker: 'a wall', object: false });
    som.missileEnvironmentSweep = () => ({ t: 0.5, normal: { x: 0, y: 0, z: 1 } });
    expect(som.roomAheadInfo(0, 3)).toMatchObject({ room: false, blocker: 'the floor or ground' });
    som.missileLocalPlayer = () => null;
    expect(som.roomAheadInfo(0, 3)).toBeNull();
    expect(som.roomAhead(0, 3)).toBeNull();
  });

  it('the object leaves the world while ahead (PickupEvent): its record and mesh stay where they were, and the room is back', () => {
    const som = makeSOM();
    const o = som.createObject(createData(0x7a000002, { name: 'Crate' }))!;
    expect(som.roomAhead(0, 3)).toBe(false);
    expect(som.pickupEvent(0x7a000002, 2, 5)).toBe(true);
    // Still in the table with its mesh at the old spot: what the room check tripped over before the fix.
    expect(som.getObject(0x7a000002)).toBe(o);
    expect(o.mesh).toBeTruthy();
    expect(o.outOfWorld).toBe(true);
    expect(o.worldZ).toBeCloseTo(ME.y + 1.5, 5);
    expect(som.roomAheadInfo(0, 3)).toEqual({ room: true });
  });

  it('…and comes back with its next position (a drop): it blocks again, where it now stands', () => {
    const som = makeSOM();
    som.createObject(createData(0x7a000003, { name: 'Crate' }));
    som.pickupEvent(0x7a000003, 2, 5);
    expect(som.roomAhead(0, 3)).toBe(true);
    som.updatePosition({
      guid: 0x7a000003, flags: 0, landblock: LB, x: 100, y: 102.5, z: 6, rw: 1, rx: 0, ry: 0, rz: 0,
      instanceSequence: 5, positionSequence: 3, teleportSequence: 1, forcePositionSequence: 0,
    });
    const r = som.roomAheadInfo(0, 3)!;
    expect(r.room).toBe(false);
    expect(r.blocker).toBe('Crate');
    expect(r.at).toBeGreaterThan(2.3);
    // Dropped 6 m off instead: past the 3 m asked for.
    som.pickupEvent(0x7a000003, 4, 5);
    som.updatePosition({
      guid: 0x7a000003, flags: 0, landblock: LB, x: 100, y: 106, z: 6, rw: 1, rx: 0, ry: 0, rz: 0,
      instanceSequence: 5, positionSequence: 5, teleportSequence: 1, forcePositionSequence: 0,
    });
    expect(som.roomAhead(0, 3)).toBe(true);
  });

  it('an object whose cell is released (kept hidden for the 25 s queue, and past it while we stand still in a dungeon) takes no room; back in view it does', () => {
    const som = makeSOM();
    const o = som.createObject(createData(0x7a000004))!;
    expect(som.roomAhead(0, 3)).toBe(false);
    som.updateObjectMaint(() => false, 0, 0x01E30110);
    expect(o.lostCell).toBe(true);
    expect(som.roomAhead(0, 3)).toBe(true);
    // 10 min on in the same viewer cell: the record is still held (ACE forgets it only on our next cell change).
    som.updateObjectMaint(() => false, 600, 0x01E30110);
    expect(som.getObject(0x7a000004)).toBe(o);
    expect(som.roomAhead(0, 3)).toBe(true);
    som.updateObjectMaint(() => true, 601, 0x01E30110);
    expect(o.lostCell).toBe(false);
    expect(som.roomAheadInfo(0, 3)).toMatchObject({ room: false, blocker: 'Door' });
  });

  it('the inverse: nothing in the world stops blocking: a wall behind a released object, a closed door, and only an Ethereal (open) one lets a pet through', () => {
    const som = makeSOM();
    const o = som.createObject(createData(0x7a000005))!;
    // A released object in front of a wall: the wall still takes the room.
    som.missileEnvironmentSweep = wallNorthAt(ME.y + 2.5);
    som.updateObjectMaint(() => false, 0, 0x01E30110);
    expect(som.roomAheadInfo(0, 3)).toMatchObject({ room: false, blocker: 'a wall' });
    som.missileEnvironmentSweep = () => null;
    som.updateObjectMaint(() => true, 1, 0x01E30110);
    // In the world and solid: blocks, whatever its neighbours do (another object's cell going changes nothing for it).
    som.createObject(createData(0x7a000006, { name: 'Chest', position: { landblock: OTHER_CELL, x: 130, y: 101.5, z: 6, rw: 1, rx: 0, ry: 0, rz: 0 } }));
    som.updateObjectMaint((cell) => (cell >>> 0) !== OTHER_CELL, 2, 0x01E30110);
    expect(o.lostCell).toBeFalsy();
    expect(som.roomAheadInfo(0, 3)).toMatchObject({ room: false, blocker: 'Door' });
    // The door opens (ACE Door.Open: Ethereal on): room; closes: none.
    som.setPhysicsState(0x7a000005, PhysicsState.Ethereal, 2);
    expect(som.roomAhead(0, 3)).toBe(true);
    som.setPhysicsState(0x7a000005, 0, 3);
    expect(som.roomAhead(0, 3)).toBe(false);
  });

  it('a carried item (created with no position: its mesh sits at the world origin) takes no room even there', () => {
    const som = makeSOM();
    som.missileLocalPlayer = () => ({ x: 0, y: -1.5, z: 0, radius: 0.5, height: 1.8 });
    const o = som.createObject(createData(0x7a000007, { name: 'Pack', position: null, containerId: 0x50000001 }))!;
    expect(o.mesh).toBeTruthy();
    expect(o.outOfWorld).toBe(true);
    expect(som.roomAhead(0, 3)).toBe(true);
  });

  it('creatures take no room (they move): unchanged', () => {
    const som = makeSOM();
    som.createObject(createData(0x80000010, { name: 'Drudge Skulker', itemType: 0x10 }));
    expect(som.roomAhead(0, 3)).toBe(true);
  });

  it('lineOfFire follows the same rule on the same objects (pinned: unchanged by the fix)', () => {
    const som = makeSOM();
    som.createObject(createData(0x80000020, { name: 'Drudge Skulker', itemType: 0x10, position: { landblock: LB, x: 100, y: 108, z: 6, rw: 1, rx: 0, ry: 0, rz: 0 } }));
    som.createObject(createData(0x7a000008));
    expect(som.lineOfFire(0x80000020)!.blockedAt).not.toBeNull();
    expect(som.lineOfFire(0x80000020)!.blocker).toBe('Door');
    som.pickupEvent(0x7a000008, 2, 5);
    expect(som.lineOfFire(0x80000020)!.blockedAt).toBeNull();
  });
});

describe('the missile flight sweep: a creature in no cell stops no missile (the same rule)', () => {
  const sweepFor = (som: ServerObjectManager, guid: number) =>
    (som as unknown as { missileSweepFor: (g: number) => (from: V3, to: V3, radius: number) => { t: number; objectGuid?: number } | null }).missileSweepFor(guid);
  const from = { x: ME.x, y: ME.y, z: ME.z + 1 }, to = { x: ME.x, y: ME.y + 6, z: ME.z + 1 };

  it('in its cell it stops the arrow; frozen in a released cell it does not; back in view it does again', () => {
    const som = makeSOM();
    som.missileLocalPlayer = () => null;
    const c = som.createObject(createData(0x80000030, { name: 'Drudge Skulker', itemType: 0x10, position: { landblock: LB, x: 100, y: 103, z: 6, rw: 1, rx: 0, ry: 0, rz: 0 } }))!;
    c.collisionRadius = 0.5;
    c.collisionHeight = 1.6;
    const sweep = sweepFor(som, 0x7fffffff);
    expect(sweep(from, to, 0.1)?.objectGuid).toBe(0x80000030);
    som.updateObjectMaint(() => false, 0, 0x01E30110);
    expect(c.lostCell).toBe(true);
    expect(sweep(from, to, 0.1)).toBeNull();
    som.updateObjectMaint(() => true, 1, 0x01E30110);
    expect(sweep(from, to, 0.1)?.objectGuid).toBe(0x80000030);
  });

  it('a solid object in its cell still stops it; out of the world it does not (unchanged)', () => {
    const som = makeSOM();
    som.missileLocalPlayer = () => null;
    som.createObject(createData(0x7a000009));
    const sweep = sweepFor(som, 0x7fffffff);
    expect(sweep(from, to, 0.1)?.objectGuid).toBe(0x7a000009);
    som.pickupEvent(0x7a000009, 2, 5);
    expect(sweep(from, to, 0.1)).toBeNull();
  });
});

/** A sphere swept at a floor profile h(y) (AC y north of ME) in 1 cm pieces: ground under it, with that place's normal. */
const groundOf = (h: (y: number) => number, ceiling = Infinity) => (from: V3, to: V3, r: number) => {
  const n = 400;
  for (let i = 0; i <= n; i++) {
    const t = i / n, y = from.y + (to.y - from.y) * t, z = from.z + (to.z - from.z) * t;
    if (z + r > ceiling) return { t, normal: { x: 0, y: 0, z: -1 } };
    for (let a = -r; a <= r; a += 0.02) {
      const g = h(y + a - ME.y);
      if (z - Math.sqrt(Math.max(0, r * r - a * a)) < ME.z + g - 1e-4) {
        const s = (h(y + a - ME.y + 0.01) - h(y + a - ME.y - 0.01)) / 0.02, l = Math.hypot(1, s);
        return { t, normal: { x: 0, y: -s / l, z: 1 / l } };
      }
    }
  }
  return null;
};

describe('roomAhead follows the floor (BUG.pet-summon-room-slope)', () => {
  const room = (h: (y: number) => number, ceiling?: number) => {
    const som = makeSOM();
    som.missileEnvironmentSweep = groundOf(h, ceiling) as never;
    return som.roomAheadInfo(0, 3)!;
  };
  it('level ground, a slope you can walk up or down, and stairs are room', () => {
    expect(room(() => 0)).toEqual({ room: true });
    for (const s of [0.2, 0.4, 0.8, -0.4, -0.8]) expect(room((y) => s * y), `slope ${s}`).toEqual({ room: true });
    expect(room((y) => Math.max(0, Math.floor(y / 0.4) * 0.2)), 'stairs').toEqual({ room: true });
  });
  it('a ramp that levels out under a low ceiling is room (the sweep levels out with it)', () => {
    expect(room((y) => Math.min(1, Math.max(0, 0.7 * y)), ME.z + 1 + 1.9)).toEqual({ room: true });
  });
  it('the inverse: ground too steep to stand on, a wall up the slope and a ceiling that closes in still take the room', () => {
    expect(room((y) => Math.max(0, 2.5 * (y - 1)))).toMatchObject({ room: false });
    expect(room((y) => 0.4 * y + (y > 2.5 ? 4 : 0))).toMatchObject({ room: false });
    expect(room((y) => 0.6 * y, ME.z + 2)).toMatchObject({ room: false, blocker: 'the ceiling' });
  });
  it('a ledge ahead is no wall: the sweep goes on level past it', () => {
    expect(room((y) => (y > 1.2 ? -5 : 0))).toEqual({ room: true });
  });
  it('a one-sided wall nearer than where the sweep starts takes the room (dungeon 0x011C, 2026-12-30: called room from its far side)', () => {
    for (const wallAt of [0.5, 0.9, 1.5]) {
      const som = makeSOM();
      const ground = groundOf(() => 0) as unknown as (a: { y: number }, b: { y: number }, r: number) => { t: number; normal: { x: number; y: number; z: number } } | null;
      // As a cell's polygon: it stops only what comes at its face.
      const wall = ME.y + wallAt;
      som.missileEnvironmentSweep = ((a: { y: number }, b: { y: number }, r: number) =>
        a.y < wall && b.y + r > wall ? { t: Math.max(0, (wall - r - a.y) / (b.y - a.y)), normal: { x: 0, y: -1, z: 0 } } : ground(a, b, r)) as never;
      expect(som.roomAheadInfo(0, 3), `wall ${wallAt} m ahead`).toMatchObject({ room: false, blocker: 'a wall', object: false });
      expect(som.roomAheadInfo(180, 3), 'away from it').toEqual({ room: true });
    }
  });
  it('a door up a slope still takes the room', () => {
    const som = makeSOM();
    som.missileEnvironmentSweep = groundOf((y) => 0.4 * y) as never;
    som.createObject(createData(0x7a000009));
    expect(som.roomAheadInfo(0, 3)).toMatchObject({ room: false, blocker: 'Door', object: true });
  });
});
