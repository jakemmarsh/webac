/**
 * Objects whose Setup has no physics spheres keep their origin per frame.
 *
 * CPhysicsObj::UpdateObjectInternal @ 005156b0: an object without spheres
 * keeps its origin (set_frame with m_position's origin; only the orientation
 * moves). The placement path already honours this (RemotePhysics.resolvePlacement);
 * the per-frame update integrated velocity regardless, so a quest object with
 * no movement spheres and a nonzero velocity drifted / fell forever.
 * Missiles are not on this path: ServerObjectManager creates no
 * RemotePhysicsObject for a Missile object (MissilePhysics flies those).
 */
import { describe, expect, it } from 'vitest';
import { PhysicsState } from '@ac/shared';
import {
  RemotePhysicsObject, type PlacementShape, type RemotePhysicsEnv,
} from '../packages/renderer/src/world/RemotePhysics.js';

const CELL = 0x0363012f;
const START = { x: -2.261, y: -30.103, z: 40 };
const NO_SPHERES: PlacementShape = { spheres: [], stepDownHeight: 0 };
const ONE_SPHERE: PlacementShape = { spheres: [{ origin: { x: 0, y: 0, z: 0.1 }, radius: 0.1 }], stepDownHeight: 0.04 };
const env: RemotePhysicsEnv = { terrainHeight: () => null };

function body(state: number, omega = { x: 0, y: 0, z: 0 }): RemotePhysicsObject {
  return new RemotePhysicsObject({
    position: { cell: CELL, pos: { ...START }, orient: { w: 1, x: 0, y: 0, z: 0 } },
    state,
    velocity: { x: 3, y: 2, z: 1 },
    omega,
  });
}

function run(b: RemotePhysicsObject, seconds: number): void {
  const dt = 1 / 60;
  for (let t = 0; t < seconds; t += dt) b.update(dt, null, env, t);
}

describe('sphereless objects keep their origin on the per-frame path', () => {
  for (const [name, state] of [
    ['Gravity', PhysicsState.Gravity],
    ['no Gravity', 0],
  ] as const) {
    it(`a zero-sphere ${name} object with velocity stays at the server origin`, () => {
      const b = body(state);
      b.enterWorld(() => NO_SPHERES);
      run(b, 2);
      expect(b.pos.x).toBeCloseTo(START.x, 9);
      expect(b.pos.y).toBeCloseTo(START.y, 9);
      expect(b.pos.z).toBeCloseTo(START.z, 9);
    });

    it(`positive control: the same ${name} object WITH spheres still moves`, () => {
      const b = body(state);
      b.enterWorld(() => ONE_SPHERE);
      run(b, 2);
      expect(Math.hypot(b.pos.x - START.x, b.pos.y - START.y)).toBeGreaterThan(1);
    });
  }

  it('orientation still follows omega for a zero-sphere object', () => {
    const b = body(0, { x: 0, y: 0, z: 1 });
    b.enterWorld(() => NO_SPHERES);
    const ref = body(0, { x: 0, y: 0, z: 1 });
    ref.enterWorld(() => ONE_SPHERE);
    run(b, 1);
    run(ref, 1);
    expect(b.pos.z).toBeCloseTo(START.z, 9);
    expect(Math.abs(ref.orient.z)).toBeGreaterThan(0.01);
    expect(b.orient.z).toBeCloseTo(ref.orient.z, 9);
  });

  it('while the Setup is not loaded (shape null) the object moves as before', () => {
    const b = body(0);
    b.enterWorld(() => null);
    run(b, 1);
    expect(Math.hypot(b.pos.x - START.x, b.pos.y - START.y)).toBeGreaterThan(1);
  });

  // Outdoor cell with flat terrain at 0: the contact / landing state machine runs here
  // (an indoor cell keeps ground = pos.z and hides the stuck-airborne failure).
  const OUTDOOR = 0x03630020;
  const outdoorEnv: RemotePhysicsEnv = { terrainHeight: () => 0 };
  function outdoorBody(state: number, z = 50): RemotePhysicsObject {
    return new RemotePhysicsObject({
      position: { cell: OUTDOOR, pos: { x: 0, y: 0, z }, orient: { w: 1, x: 0, y: 0, z: 0 } },
      state,
      velocity: { x: 0, y: 0, z: 1 },
    });
  }
  function runIn(b: RemotePhysicsObject, e: RemotePhysicsEnv, seconds: number, t0 = 0): void {
    const dt = 1 / 60;
    for (let t = 0; t < seconds; t += dt) b.update(dt, null, e, t0 + t);
  }

  it('upward velocity does not strand a sphereless Gravity object airborne: a later server position still applies', () => {
    const b = outdoorBody(PhysicsState.Gravity);
    b.enterWorld(() => NO_SPHERES);
    runIn(b, outdoorEnv, 1);
    expect(b.contact).toBe(true);
    b.receivePosition({ cell: OUTDOOR, pos: { x: 5, y: 0, z: 50 }, orient: { w: 1, x: 0, y: 0, z: 0 }, contact: true, positionTs: 1 }, 5);
    runIn(b, outdoorEnv, 3, 1);
    expect(b.pos.x).toBeGreaterThan(4.9);
    expect(b.pos.z).toBeCloseTo(50, 6);
    expect(b.contact).toBe(true);
    expect(Math.abs(b.velocity.z)).toBeLessThan(5);
  });

  it('a server position 0.1 m away still moves a sphereless contact object there', () => {
    const b = body(0);
    b.enterWorld(() => NO_SPHERES);
    b.receivePosition({ cell: CELL, pos: { x: START.x + 0.1, y: START.y, z: START.z }, orient: { w: 1, x: 0, y: 0, z: 0 }, contact: true, positionTs: 1 }, 5);
    run(b, 2);
    expect(Math.abs(b.pos.x - (START.x + 0.1))).toBeLessThan(0.06);
    expect(b.pos.z).toBeCloseTo(START.z, 9);
  });

  it('a Hidden sphereless object keeps its origin and its contact state', () => {
    const b = outdoorBody(PhysicsState.Gravity | PhysicsState.Hidden);
    b.enterWorld(() => NO_SPHERES);
    runIn(b, outdoorEnv, 2);
    expect(b.pos.x).toBeCloseTo(0, 9);
    expect(b.pos.z).toBeCloseTo(50, 9);
    expect(b.contact).toBe(true);
  });

  it('a Setup that resolves late does not leave the object airborne: a later server position still applies', () => {
    const b = outdoorBody(PhysicsState.Gravity);
    let ready = false;
    b.enterWorld(() => (ready ? NO_SPHERES : null));
    runIn(b, outdoorEnv, 0.5);
    ready = true;
    runIn(b, outdoorEnv, 0.5, 0.5);
    b.receivePosition({ cell: OUTDOOR, pos: { x: 5, y: 0, z: 50 }, orient: { w: 1, x: 0, y: 0, z: 0 }, contact: true, positionTs: 1 }, 5);
    runIn(b, outdoorEnv, 3, 1);
    expect(b.pos.x).toBeGreaterThan(4.9);
    expect(b.contact).toBe(true);
  });

  it('a Setup that never loads is looked up at most once a second past the wait limit', () => {
    const times: number[] = [];
    const b = body(0);
    let t = 0;
    b.enterWorld(() => { times.push(t); return null; });
    for (; t < 30; t += 1 / 60) b.update(1 / 60, null, env, t);
    const late = times.filter((x) => x > 10);
    expect(times.length).toBeGreaterThan(0);
    expect(late.length).toBeGreaterThanOrEqual(15);
    expect(late.length).toBeLessThanOrEqual(21);
    for (let i = 1; i < late.length; i++) expect(late[i] - late[i - 1]).toBeGreaterThanOrEqual(1 - 1e-9);
  });

  it('a Setup that resolves after the wait limit still stops an airborne object drifting', () => {
    const b = new RemotePhysicsObject({
      position: { cell: CELL, pos: { ...START }, orient: { w: 1, x: 0, y: 0, z: 0 } },
      state: 0,
      velocity: { x: 2, y: 0, z: 1 },
    });
    let t = 0;
    b.enterWorld(() => (t >= 11 ? NO_SPHERES : null));
    for (; t < 11; t += 1 / 60) b.update(1 / 60, null, env, t);
    for (; t < 12.5; t += 1 / 60) b.update(1 / 60, null, env, t);
    const x = b.pos.x;
    for (; t < 15; t += 1 / 60) b.update(1 / 60, null, env, t);
    expect(x).toBeGreaterThan(START.x + 5);
    expect(b.pos.x).toBeCloseTo(x, 9);
  });
});
