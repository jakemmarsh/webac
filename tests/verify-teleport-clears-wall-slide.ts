/**
 * BUG.teleport-keeps-wall-slide: a body that is put somewhere starts with no sliding normal. CPhysicsObj::SetPosition
 * @ 005160c0 places it with a new transition, SetPositionInternal @ 00515330 keeps that one's (none), and only an
 * ordinary move loads the old one (get_object_info @ 00511cc0; ACE PhysicsObj.cs:1249, :2610). Ours kept it: a player
 * who teleported while pushing at a crate in the Jahannan Vault (0x011B0138, webac#44's dungeon) could not walk toward
 * it from anywhere, on open floor, until they turned.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PhysicsState } from '../packages/shared/src/index.js';
import { bodyPlaced, stepPlayerMovement, type MovementServices } from '../packages/renderer/src/player/OutdoorMovement.js';
import { RemotePhysicsObject } from '../packages/renderer/src/world/RemotePhysics.js';
import { dungeonNav } from './_harness/dungeonNav.js';

const EOR = ['client_portal.dat', 'client_cell_1.dat'].every((f) => existsSync(resolve(__dirname, '../dat', f)));

describe.skipIf(!EOR)('the player, put back on open floor after pushing at a crate', () => {
  it('walks the way it was pushing', async () => {
    const nav = await dungeonNav(0x011b0000, { statics: true });
    const ox = 0x01 * 192, oz = 0x1b * 192;
    const sv = {
      dungeonCollision: nav.col, outdoorCollision: nav.col, creatureObstacles: null, defaultPlayerRadius: nav.col.playerRadius,
      terrain: { getHeightAt: () => null, getTriangleNormalAt: () => null, isWalkable: () => true }, water: { blockWaterTypeAt: () => null },
      edgeSlide: true, stepDownHeight: nav.stepDown, slide: { slidingNormal: null },
      dungeonGroundAt: (x: number, z: number, fromY: number) => nav.col.getFloorHeight(x, z, fromY, Infinity),
    } as unknown as MovementServices;
    /** West at a run for a second, from the middle of the room: how far it got, m. */
    const west = (): number => {
      let x = ox + 40, z = oz - 50;
      for (let i = 0; i < 60; i++) {
        const s = stepPlayerMovement({ x, z, floorY: -66, inDungeon: true, slideVelocity: null }, -6.67 / 60, 0, 1 / 60, sv);
        x = s.x; z = s.z;
      }
      return ox + 40 - x;
    };
    expect(west()).toBeCloseTo(2.7, 0); // the crate at 36.2, -50.2
    expect(sv.slide!.slidingNormal).not.toBeNull();
    expect(west()).toBe(0); // the fault: put back by hand, the old wall still holds it
    west();
    bodyPlaced(sv.slide);
    expect(west()).toBeCloseTo(2.7, 0);
  }, 120_000);
});

describe('another body', () => {
  const at = (x: number) => ({ cell: 0xa9b40001, pos: { x, y: 0, z: 0 }, orient: { w: 1, x: 0, y: 0, z: 0 } });
  const body = () => new RemotePhysicsObject({ position: at(0), state: PhysicsState.Gravity } as ConstructorParameters<typeof RemotePhysicsObject>[0]);

  it('forgets the wall when the server teleports it, and keeps it while it moves', () => {
    const b = body();
    b.slide.slidingNormal = { x: 1, z: 0 };
    b.receivePosition({ ...at(2), contact: true, positionTs: 1, teleportTs: 1 } as Parameters<RemotePhysicsObject['receivePosition']>[0], 5);
    b.slide.slidingNormal = { x: 1, z: 0 };
    expect(b.receivePosition({ ...at(3), contact: true, positionTs: 2, teleportTs: 1 } as Parameters<RemotePhysicsObject['receivePosition']>[0], 5)).toBe('interpolate');
    expect(b.slide.slidingNormal).toEqual({ x: 1, z: 0 });
    expect(b.receivePosition({ ...at(60), contact: true, positionTs: 3, teleportTs: 2 } as Parameters<RemotePhysicsObject['receivePosition']>[0], 5)).toBe('teleport');
    expect(b.slide.slidingNormal).toBeNull();
  });
});
