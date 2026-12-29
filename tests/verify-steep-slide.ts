/**
 * RECON.transition-stepup-stepdown-port.a — a body in contact with a terrain
 * face it cannot stand on (Normal.Z < FloorZ) slides down it under gravity:
 * the held keys move nothing (UpdatePositionInternal zeroes the animation
 * offset off a walkable), the gravity offset is projected onto the face
 * (CTransition::adjust_offset), a walkable ends it (HitGround) and three
 * stationary transitions stand the body on a level plane (StationaryStuck).
 * ACE PhysicsObj.cs:1171-1256 / 1834-1875 / 2073 / 2656, Transition.cs:34 / 980-1057.
 *
 * Driven against the real shared TerrainCollision / WaterMap and the outdoor
 * DungeonCollision world main.ts wires in.
 */
import { describe, it, expect } from 'vitest';
import {
  slideStep, bounceVelocity, noteSlideStep, resolveSlopeContact, initialSlopeContact,
  SLIDE_GRAVITY, MAX_VELOCITY, DEFAULT_ELASTICITY, STATIONARY_STUCK_FRAMES, TRAPPED_CROSSINGS, type Vec3,
} from '../packages/renderer/src/player/SteepSlide.js';
import {
  stepPlayerMovement, stepMoveToMotion, type MovementServices, type MovementStepState,
} from '../packages/renderer/src/player/OutdoorMovement.js';
import { flyBody, type BodyMotion } from '../packages/renderer/src/player/BodyQuantum.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { TerrainCollision } from '../packages/shared/src/physics/TerrainCollision.js';
import { WaterMap } from '../packages/shared/src/physics/WaterMap.js';

const BX = 10, BY = 10;
const X0 = BX * 192, Z0 = BY * 192;

/** Heights rise 40 m per 24 m column along +X: Normal.Z ≈ 0.51 < FloorZ, downhill is −X. */
function rampTerrain(height: (col: number) => number = (c) => 100 + 40 * c): TerrainCollision {
  const t = new TerrainCollision();
  const heights = Array.from({ length: 81 }, (_, i) => height(Math.floor(i / 9)));
  t.setLandblock(BX, BY, { heights, blockX: BX, blockY: BY });
  return t;
}

function dryWater(): WaterMap {
  const w = new WaterMap();
  w.setLandblock(BX, BY, new Array(256).fill(0));
  return w;
}

function services(terrain: TerrainCollision, outdoor = new DungeonCollision()): MovementServices {
  return {
    dungeonCollision: null,
    outdoorCollision: outdoor,
    terrain,
    water: dryWater(),
    creatureObstacles: null,
    defaultPlayerRadius: DungeonCollision.PLAYER_RADIUS,
    edgeSlide: true,
    stepDownHeight: 1.5,
  };
}

function state(terrain: TerrainCollision, x: number, z: number, slideVelocity: Vec3 | null): MovementStepState {
  return {
    x, z, floorY: terrain.getHeightAt(x, z) ?? 0,
    inDungeon: false, airborne: false, slideVelocity,
  };
}

const dot = (a: Vec3, b: Vec3) => a.x * b.x + a.y * b.y + a.z * b.z;
const ZERO: Vec3 = { x: 0, y: 0, z: 0 };

describe('slideStep — UpdatePhysicsInternal + adjust_offset on an unwalkable plane', () => {
  const t = rampTerrain();
  const n = t.getTriangleNormalAt(X0 + 40, Z0 + 40)!;

  it('the ramp is a face the player cannot stand on', () => {
    expect(n.y).toBeLessThan(TerrainCollision.ACE_FLOOR_Z);
    expect(t.isWalkable(X0 + 40, Z0 + 40)).toBe(false);
  });

  it('from rest the gravity offset lies in the plane and points downhill; velocity gains g·dt', () => {
    const r = slideStep(ZERO, n, 1 / 30);
    expect(dot(r.offset, n)).toBeCloseTo(0, 12);
    expect(r.offset.x).toBeLessThan(0); // downhill is −X
    expect(r.offset.y).toBeLessThan(0);
    expect(r.velocity.y).toBeCloseTo(SLIDE_GRAVITY / 30, 12);
  });

  it('integrated over 1 s the slide covers a frictionless incline: ½·g·Nz·|Nh|·t² downhill', () => {
    let v = ZERO;
    let dx = 0;
    for (let i = 0; i < 60; i++) {
      const r = slideStep(v, n, 1 / 60);
      dx += r.offset.x;
      v = r.velocity;
    }
    const nh = Math.hypot(n.x, n.z);
    expect(-dx).toBeCloseTo(0.5 * 9.8 * n.y * nh, 6);
  });

  it('an offset away from the plane is snapped onto it, keeping its horizontal part', () => {
    const r = slideStep({ x: 0, y: 20, z: 0 }, n, 0.1);
    expect(dot(r.offset, n)).toBeCloseTo(0, 9);
    expect(r.offset.x).toBe(0);
  });

  it('|velocity| is clamped to MaxVelocity before it moves the body', () => {
    const r = slideStep({ x: 0, y: -200, z: 0 }, { x: 0, y: 1, z: 0 }, 0.1);
    expect(r.velocity.y).toBeCloseTo(-MAX_VELOCITY + SLIDE_GRAVITY * 0.1, 9);
  });
});

describe('bounceVelocity — handle_all_collisions', () => {
  it('reflects the into-plane component by the elasticity and leaves the rest', () => {
    const v = bounceVelocity({ x: 3, y: -10, z: 1 }, { x: 0, y: 1, z: 0 });
    expect(v.y).toBeCloseTo(10 * DEFAULT_ELASTICITY, 12);
    expect(v.x).toBe(3);
    expect(v.z).toBe(1);
  });
  it('a velocity leaving the plane is unchanged', () => {
    expect(bounceVelocity({ x: 1, y: 2, z: 3 }, { x: 0, y: 1, z: 0 })).toEqual({ x: 1, y: 2, z: 3 });
  });
});

describe('stepPlayerMovement — sliding substeps', () => {
  it('the held keys move nothing: uphill input still slides the body downhill', () => {
    const t = rampTerrain();
    const svc = services(t);
    let s = state(t, X0 + 60, Z0 + 40, ZERO);
    for (let i = 0; i < 60; i++) {
      const r = stepPlayerMovement(s, 0.1 /* uphill input */, 0, 1 / 60, svc);
      expect(r.revertCamera).toBe(true);
      expect(r.slide!.moved).toBe(true);
      s = { ...s, x: r.x, z: r.z, slideVelocity: r.slide!.velocity };
    }
    expect(s.x).toBeLessThan(X0 + 60 - 1); // slid over a metre down in 1 s
    expect(s.z).toBeCloseTo(Z0 + 40, 9);
  });

  it('without a slide velocity the same input walks (the existing grounded path)', () => {
    const t = rampTerrain();
    const r = stepPlayerMovement(state(t, X0 + 60, Z0 + 40, null), -0.1, 0, 1 / 60, services(t));
    expect(r.x).toBeCloseTo(X0 + 60 - 0.1, 9);
    expect(r.slide?.velocity).toBeUndefined();
  });

  it('a slide stopped by an obstacle is a stationary transition and loses its velocity', () => {
    const t = rampTerrain();
    const world = new DungeonCollision();
    const x = X0 + 60;
    // Touching the post downhill: walls stop the body spheres (BODY_SPHERE_RADIUS).
    world.addCylinderObstacle('test:post', x - DungeonCollision.BODY_SPHERE_RADIUS - 0.5 - 1e-4, Z0 + 40, 0.5);
    const r = stepPlayerMovement(state(t, x, Z0 + 40, { x: 0, y: -5, z: 0 }), 0, 0, 1 / 30, services(t, world));
    expect(r.slide!.moved).toBe(false);
    expect(r.slide?.velocity).toEqual(ZERO);
    expect(r.x).toBe(x);
  });

  it('a server MoveTo does not walk a sliding body', () => {
    const t = rampTerrain();
    const s = state(t, X0 + 60, Z0 + 40, ZERO);
    expect(stepMoveToMotion(s, 0, 4, [1 / 60, 1 / 60], services(t))).toEqual({ x: s.x, z: s.z });
  });
});

describe('resolveSlopeContact — SetPositionInternal\'s OnWalkable decision', () => {
  const leave = () => ({ x: 1, y: 0, z: 2 });

  it('walkable → unwalkable: LeaveGround with get_leave_ground_velocity', () => {
    const r = resolveSlopeContact(initialSlopeContact(), true, true, leave);
    expect(r.event).toBe('leave');
    expect(r.state.velocity).toEqual({ x: 1, y: 0, z: 2 });
  });

  it('sliding onto a walkable: HitGround, state cleared', () => {
    const r = resolveSlopeContact({ ...initialSlopeContact(), velocity: { x: 0, y: -3, z: 0 } }, false, true, leave);
    expect(r.event).toBe('hit');
    expect(r.state).toEqual(initialSlopeContact());
  });

  it('walkable stays walkable with no event', () => {
    expect(resolveSlopeContact(initialSlopeContact(), false, true, leave).event).toBeNull();
  });

  it('the third stationary transition stands the body (StationaryStuck) until it moves again', () => {
    const stuck = resolveSlopeContact(
      { ...initialSlopeContact(), velocity: ZERO, stationaryFrames: STATIONARY_STUCK_FRAMES }, true, false, leave);
    expect(stuck.event).toBe('hit');
    expect(stuck.state).toEqual({ ...initialSlopeContact(), stuck: true });
    const still = resolveSlopeContact(stuck.state, true, false, leave);
    expect(still.event).toBeNull();
    expect(still.state.stuck).toBe(true);
    const walked = resolveSlopeContact(still.state, true, true, leave);
    expect(walked.event).toBe('leave');
    expect(walked.state.stuck).toBe(false);
  });

  it('fewer stationary transitions keep the slide', () => {
    const s = { ...initialSlopeContact(), velocity: ZERO, stationaryFrames: STATIONARY_STUCK_FRAMES - 1 };
    expect(resolveSlopeContact(s, true, false, leave)).toEqual({ state: s, event: null });
  });
});

describe('the frame loop: a slide ends on the walkable below, or stuck in a crease', () => {
  /** main.ts's per-frame order: substeps, then the OnWalkable decision. */
  function run(t: TerrainCollision, x: number, frames: number) {
    const svc = services(t);
    let contact = resolveSlopeContact(initialSlopeContact(), true, true, () => ZERO).state;
    const events: string[] = ['leave'];
    let px = x;
    for (let f = 0; f < frames; f++) {
      const prevX = px;
      if (contact.velocity) {
        const r = stepPlayerMovement(state(t, px, Z0 + 40, contact.velocity), 0.2, 0, 1 / 60, svc);
        px = r.x;
        contact = noteSlideStep(contact, r.slide!);
      }
      const unwalkable = !t.isWalkable(px, Z0 + 40);
      const res = resolveSlopeContact(contact, unwalkable, px !== prevX, () => ZERO);
      contact = res.state;
      if (res.event) events.push(res.event);
      if (!contact.velocity) break;
    }
    return { x: px, contact, events };
  }

  it('a ramp onto a flat valley floor: slides down, then HitGround on the floor', () => {
    // Flat (walkable) for columns 0..2, steep from column 2 up.
    const t = rampTerrain((c) => (c <= 2 ? 100 : 100 + 40 * (c - 2)));
    const r = run(t, X0 + 70, 600);
    expect(r.events).toEqual(['leave', 'hit']);
    expect(r.contact.stuck).toBe(false);
    expect(r.x).toBeLessThanOrEqual(X0 + 48 + 0.5);
    expect(t.isWalkable(r.x, Z0 + 40)).toBe(true);
  });

  it('a level V between two steep faces: no way down, so after a few crossings the body stands stuck', () => {
    const t = rampTerrain((c) => 100 + 40 * Math.abs(c - 4));
    const r = run(t, X0 + 60, 600);
    expect(r.events).toEqual(['leave', 'hit']);
    expect(r.contact.stuck).toBe(true);
    expect(Math.abs(r.x - (X0 + 96))).toBeLessThan(2);
  });
});

describe('flyBody — the landing velocity a slide inherits', () => {
  it('a fall onto a face it cannot stand on: no HitGround, the fall is bounced off the face and it goes on down it in hops', () => {
    const t = rampTerrain();
    const col = new DungeonCollision();
    col.setTerrainLanding((x, z) => ({ height: t.getHeightAt(x, z)!, normal: t.getTriangleNormalAt(x, z)!, waterDepth: 0 }));
    const x = X0 + 40, z = Z0 + 40, ground = t.getHeightAt(x, z)!, n = t.getTriangleNormalAt(x, z)!;
    const body: BodyMotion = {
      airborne: true, baseY: ground + 1, offsetY: 0, velocityX: 0, velocityY: 0, velocityZ: 0, groundVelocity: null, slope: initialSlopeContact(), prevFeetY: null,
    };
    let hits = 0, before = body.velocityY, at = { x, z };
    const fly = (): void => { at = flyBody(body, at, 1 / 60, services(t, col), { inDungeon: false, gravity: -9.8, hitGround: () => { hits++; } }); };
    for (let i = 0; i < 120 && body.air?.touchedY === undefined; i++) {
      before = body.velocityY - 9.8 / 60;
      fly();
    }
    // handle_all_collisions @ 00514780: the bounce leaves the velocity pointing off the face, so the contact goes.
    const v = bounceVelocity({ x: 0, y: before, z: 0 }, n);
    expect(body.velocityX).toBeCloseTo(v.x, 6);
    expect(body.velocityY).toBeCloseTo(v.y, 6);
    expect(before).toBeLessThan(-3);
    for (let i = 0; i < 60; i++) fly();
    expect(at.x).toBeLessThan(x - 2); // downhill is −X
    expect(hits).toBe(0);
    expect(body.baseY + body.offsetY).toBeGreaterThan(t.getHeightAt(at.x, at.z)! - 0.05);
  });
});

describe('BUG.steep-gully-slide-stuck: another steep face lifts a sliding body, it does not stop or bounce it', () => {
  it('a concave bend onto a gentler unwalkable face leaves the velocity alone (validate_walkable sets no normal in Contact)', () => {
    // Columns 0..2 rise 30 m per column (gentler, still < FloorZ), 2.. rise 60 m (steeper); downhill is -X.
    const t = rampTerrain((c) => (c <= 2 ? 100 + 30 * c : 160 + 60 * (c - 2)));
    const v: Vec3 = { x: 0, y: -20, z: 0 };
    const r = stepPlayerMovement(state(t, X0 + 48.05, Z0 + 40, v), 0, 0, 1 / 30, services(t));
    expect(r.x).toBeLessThan(X0 + 48); // crossed the bend
    expect(r.slide!.crossed).toBe(false);
    expect(r.slide!.velocity.x).toBeCloseTo(0, 12);
    expect(r.slide!.velocity.y).toBeCloseTo(-20 + SLIDE_GRAVITY / 30, 9);
  });

  /** A V along Z (bottom at column 4) whose bottom falls `fall` m per row toward -Z. */
  function gully(fall: number): TerrainCollision {
    const t = new TerrainCollision();
    const heights = Array.from({ length: 81 }, (_, i) => 100 + 40 * Math.abs(Math.floor(i / 9) - 4) + fall * (i % 9));
    t.setLandblock(BX, BY, { heights, blockX: BX, blockY: BY });
    return t;
  }
  function slide(t: TerrainCollision, x: number, z: number, seconds: number, dt = 1 / 60) {
    const svc = services(t);
    let c = resolveSlopeContact(initialSlopeContact(), true, true, () => ZERO).state;
    let ended: 'walkable' | 'stuck' | null = null;
    for (let f = 0; f * dt < seconds && !ended; f++) {
      const r = stepPlayerMovement(state(t, x, z, c.velocity), 0, 0, dt, svc);
      const moved = r.x !== x || r.z !== z;
      x = r.x; z = r.z;
      c = resolveSlopeContact(noteSlideStep(c, r.slide!), !t.isWalkable(x, z), moved, () => ZERO).state;
      if (!c.velocity) ended = c.stuck ? 'stuck' : 'walkable';
    }
    return { x, z, ended };
  }

  it.each([[18, 1 / 60], [18, 1 / 30], [18, 1 / 144], [8, 1 / 60]])('a gully falling %d m a cell is slid down (dt %f)', (fall, dt) => {
    const t = gully(fall);
    const r = slide(t, X0 + 97, Z0 + 150, 4, dt);
    expect(r.ended).toBeNull();
    // Along the bottom each face gives half g t^2 x its Normal's vertical part x its part down the gully.
    const n = t.getTriangleNormalAt(X0 + 97, Z0 + 150)!;
    expect(Z0 + 150 - r.z).toBeCloseTo(0.5 * 9.8 * 16 * n.y * Math.abs(n.z), 0);
    expect(Math.abs(r.x - (X0 + 96))).toBeLessThan(3);
  });

  it('a level V stands the body, and a stuck body is free again (keys move it, it can jump)', () => {
    expect(slide(gully(0), X0 + 97, Z0 + 150, 4).ended).toBe('stuck');
  });

  it('counts only crossings that bring the body no lower', () => {
    const step = (crossed: boolean, feetY: number) => ({ velocity: ZERO, moved: true, crossed, feetY });
    let c = { ...initialSlopeContact(), velocity: ZERO };
    c = { ...noteSlideStep(c, step(true, 10)), velocity: ZERO };
    expect(c.crossings).toBe(0);
    for (let i = 0; i < TRAPPED_CROSSINGS - 1; i++) c = { ...noteSlideStep(c, step(true, 10)), velocity: ZERO };
    expect(resolveSlopeContact(c, true, true, () => ZERO).event).toBeNull();
    expect(noteSlideStep(c, step(true, 9)).crossings).toBe(0);
    c = { ...noteSlideStep(c, step(false, 10.5)), velocity: ZERO };
    expect(resolveSlopeContact(c, true, true, () => ZERO).event).toBeNull();
    c = { ...noteSlideStep(c, step(true, 10.5)), velocity: ZERO };
    expect(resolveSlopeContact(c, true, true, () => ZERO).state.stuck).toBe(true);
  });
});
