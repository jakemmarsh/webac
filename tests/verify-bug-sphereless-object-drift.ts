/**
 * BUG.sphereless-object-drift — a server object whose Setup has no physics
 * spheres moved on its own velocity, gravity and sequence offset with
 * nothing to stop it (no spheres = no transition), so it drifted or sank.
 *
 * Retail, CPhysicsObj::UpdateObjectInternal @ 0x005156b0: after
 * UpdatePositionInternal builds the frame's new position, an object with no
 * part array or whose CPartArray::GetNumSphere is 0 takes that frame with
 * its origin put back to m_position's (set_frame): only the orientation
 * changes. Its velocity still integrates (UpdatePhysicsInternal ran), and
 * the PositionManager still runs, so a server position it cannot walk to
 * blips it there (InterpolationManager::UseTime).
 */
import { describe, expect, it } from 'vitest';
import { PhysicsState } from '@ac/shared';
import { RemotePhysicsObject, type RemotePhysicsEnv } from '../packages/renderer/src/world/RemotePhysics.js';
import { identityFrame } from '../packages/renderer/src/animation/SequenceFrame.js';
import { headingOfQuat } from '../packages/renderer/src/world/Heading.js';

const CELL = 0x7f7f0012; // an outdoor land cell
const env: RemotePhysicsEnv = { terrainHeight: () => 10 };

function body(numSphere: number | null, state: number = PhysicsState.Gravity): RemotePhysicsObject {
  const b = new RemotePhysicsObject({
    position: { cell: CELL, pos: { x: 100, y: 100, z: 12 }, orient: { w: 1, x: 0, y: 0, z: 0 } },
    state,
  });
  b.numSphere = numSphere;
  return b;
}

function run(b: RemotePhysicsObject, seconds: number, offset: (() => ReturnType<typeof identityFrame>) | null = null): void {
  const dt = 1 / 60;
  for (let t = 0; t < seconds; t += dt) b.update(dt, offset ? offset() : null, env, t);
}

describe('BUG.sphereless-object-drift — UpdateObjectInternal @ 0x005156b0', () => {
  it('an object with no spheres keeps its origin under a velocity and gravity', () => {
    const b = body(0);
    b.receiveVector({ x: 1, y: 0.5, z: 3 }, { x: 0, y: 0, z: 0 });
    run(b, 3);
    expect(b.pos).toEqual({ x: 100, y: 100, z: 12 });
    expect(b.cell).toBe(CELL);
    // It never lands on the terrain under it (z 10) either.
    expect(b.drawPosition()).toEqual({ x: 100, y: 100, z: 12 });
  });

  it('its sequence offset turns it but does not move it', () => {
    const b = body(0);
    run(b, 1, () => {
      const f = identityFrame();
      f.origin = { x: 0, y: 0.05, z: 0 };
      // 1° about +z per frame.
      const h = (Math.PI / 180) / 2;
      f.orientation = { w: Math.cos(h), x: 0, y: 0, z: Math.sin(h) };
      return f;
    });
    expect(b.pos).toEqual({ x: 100, y: 100, z: 12 });
    expect(Math.abs(headingOfQuat(b.orient))).toBeGreaterThan(30);
  });

  it('its omega still turns it in the air (the frame keeps its rotation)', () => {
    const b = body(0, 0);
    b.contact = false;
    b.onWalkable = false;
    b.receiveVector({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
    run(b, 1);
    expect(b.pos).toEqual({ x: 100, y: 100, z: 12 });
    expect(Math.abs(headingOfQuat(b.orient))).toBeGreaterThan(30);
  });

  it('a server position it cannot walk to blips it there', () => {
    const b = body(0);
    expect(b.receivePosition({ cell: CELL, pos: { x: 103, y: 100, z: 12 }, orient: { w: 1, x: 0, y: 0, z: 0 }, contact: true }, 10)).toBe('interpolate');
    run(b, 1);
    expect(b.pos).toEqual({ x: 103, y: 100, z: 12 });
    expect(b.interp.isInterpolating()).toBe(false);
  });

  it('an object with spheres, or whose Setup is not known yet, moves as before', () => {
    for (const n of [1, 2, null]) {
      const b = body(n);
      b.receiveVector({ x: 1, y: 0, z: 3 }, { x: 0, y: 0, z: 0 });
      run(b, 0.5);
      expect(b.pos.x).toBeGreaterThan(100.3);
      expect(b.pos.z).toBeGreaterThan(12);
      run(b, 3);
      // It lands on the terrain.
      expect(b.pos.z).toBe(10);
    }
  });
});
