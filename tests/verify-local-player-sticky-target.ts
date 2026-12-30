/**
 * BUG.local-player-sticky-target (2026-12-23) — a server's melee swing holds our own body to its target.
 *
 * Retail: MovementManager::unpack_movement @ 0x00524440 case 0 reads the object id a StickToObject movement carries
 * and sticks ANY object to it, the player included (CPhysics::SetObjectMovement @ 0x00509690 skips only the player's
 * autonomous ones); StickyManager::adjust_offset @ 0x00555430 then steps the body to 0.3 m from the target's
 * cylinder. ACE writes it for every player melee swing (Player_Melee.cs DoSwingMotion; MovementInvalid.cs). AC1999:
 * 0x004829b0 case 0, 0x4a50a0, 0x4a5160.
 *
 * Drives the shipped parser, ServerObjectManager, PlayerSticky and the shared movement step.
 */
import { flyBody, type BodyMotion } from '../packages/renderer/src/player/BodyQuantum.js';
import { initialSlopeContact } from '../packages/renderer/src/player/SteepSlide.js';
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { parseMovementData } from '../packages/network/src/MovementDataParser';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager';
import { PlayerSticky, type StickyTarget } from '../packages/renderer/src/controllers/PlayerSticky';
import { MoveToManager, MoveFlag, type MoveToHost } from '../packages/renderer/src/controllers/MoveToManager';
import { MotionManager } from '../packages/renderer/src/animation/MotionManager';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision';
import { stepPlayerMovement, type MovementServices, type MovementStepState } from '../packages/renderer/src/player/OutdoorMovement';
import { EOR_WORLD_RULES, AC1999_WORLD_RULES, CLASSIC_WORLD_RULES } from '../packages/renderer/src/era/EraWorldRules';
import { headingForYaw, yawForHeading } from '../packages/renderer/src/world/Heading';

const ME = 0x50000001;
const DRUDGE = 0x80001234;
const SWING = 0x58;

/** A type 0 movement as ACE's MovementData / InterpretedMotionState / MovementInvalid write it. */
function swing(o: { header?: boolean; flags?: number; autonomous?: boolean; target?: number; actions?: number; forward?: number } = {}): Uint8Array {
  const b: number[] = [];
  const u16 = (v: number): void => { b.push(v & 0xff, (v >> 8) & 0xff); };
  const u32 = (v: number): void => { u16(v & 0xffff); u16((v >>> 16) & 0xffff); };
  const f32 = (v: number): void => { b.push(...new Uint8Array(new Float32Array([v]).buffer)); };
  if (o.header !== false) { u16(1); u16(1); b.push(o.autonomous ? 1 : 0, 0); }
  const base = b.length;
  b.push(0, o.flags ?? 1); u16(0x3c);
  const n = o.actions ?? 0;
  u32((o.forward === undefined ? 0x1 : 0x1 | 0x2 | 0x4) | (n << 7));
  u16(0x3c);
  if (o.forward !== undefined) { u16(o.forward); f32(1.2); }
  for (let i = 0; i < n; i++) { u16(SWING); u16(i + 1); f32(1); }
  while ((b.length - base) % 4) b.push(0);
  if (o.target) u32(o.target);
  return new Uint8Array(b);
}

describe('the wire: a type 0 movement\'s sticky object', () => {
  it('is read after the DWORD align, header and headerless, whatever comes before it', () => {
    for (const header of [true, false]) for (const actions of [0, 1, 2]) for (const forward of [undefined, SWING]) {
      const p = parseMovementData(swing({ header, actions, forward, target: DRUDGE }), header)!;
      expect(p.stickyObject, JSON.stringify({ header, actions, forward })).toBe(DRUDGE);
      expect(p.actions).toHaveLength(actions);
    }
  });
  it('is 0 without the flag (a cast, a missile\'s aim, a stop) and when cut short', () => {
    expect(parseMovementData(swing({ flags: 0, target: DRUDGE, forward: SWING }), true)!.stickyObject).toBe(0);
    expect(parseMovementData(swing({ flags: 2, target: DRUDGE }), true)!.stickyObject).toBe(0);
    expect(parseMovementData(swing({ target: 0 }), true)!.stickyObject).toBe(0);
  });
});

describe('ServerObjectManager: who is told to stick', () => {
  const rig = () => {
    const som = new ServerObjectManager({} as never, {} as never, { add: () => {}, remove: () => {} } as never);
    const log: string[] = [];
    const mm = {
      queueAction: () => log.push('swing'), setForwardMotion: () => true, setStanceFromId: () => true, changeStyle: () => true,
      playDeath: () => { log.push('dead'); return true; }, isPlayingAction: false, currentStyleId: 0x8000003c, motion: 0,
    };
    som.registerAnimatedEntity(ME, { motionManager: mm } as never, true);
    som.onLocalPlayerServerMotion = () => log.push('unstick');
    som.onLocalPlayerStick = (id) => log.push(`stick ${id.toString(16)}`);
    return { log, ev: (b: Uint8Array) => som.handleMovementEvent({ guid: ME, movementData: b } as never) };
  };
  it('a swing unsticks, plays, then sticks; the next movement without the flag only unsticks', () => {
    const { log, ev } = rig();
    ev(swing({ forward: SWING, target: DRUDGE }));
    expect(log).toEqual(['unstick', 'swing', 'stick 80001234']);
    log.length = 0;
    ev(swing({ flags: 0 }));
    expect(log).toEqual(['unstick']);
  });
  it('our own autonomous echo, a death and a cast never stick', () => {
    const { log, ev } = rig();
    ev(swing({ autonomous: true, forward: SWING, target: DRUDGE }));
    expect(log).toEqual([]);
    ev(swing({ forward: 0x11, target: DRUDGE }));
    ev(swing({ flags: 0, forward: SWING }));
    expect(log.filter((l) => l.startsWith('stick'))).toEqual([]);
  });
});

/** Our body and one target, on the shared movement step (flat ground unless told otherwise). */
function world(rules = EOR_WORLD_RULES.sticky, runRate = 1.5) {
  const w = {
    x: 0, z: 0, feet: 0, yaw: yawForHeading(0), now: 100, cancelled: 0,
    target: { pos: { x: 2, y: 0, z: 0 }, radius: 0.4, height: 1, teleportTs: 3 } as StickyTarget | null,
    collider: new DungeonCollision(),
    normal: { x: 0, y: 1, z: 0 },
  };
  const services: MovementServices = {
    dungeonCollision: null, outdoorCollision: w.collider,
    terrain: { isWalkable: () => w.normal.y > 0.66, getHeightAt: () => 0, getTriangleNormalAt: () => w.normal },
    water: { blockWaterTypeAt: () => null }, creatureObstacles: null, defaultPlayerRadius: 0.48, edgeSlide: false, stepDownHeight: 0.6,
    slide: { slidingNormal: null },
  };
  const sticky = new PlayerSticky({
    position: () => ({ x: w.x, y: w.z, z: w.feet }), heading: () => headingForYaw(w.yaw), setHeading: (h) => { w.yaw = yawForHeading(h); },
    radius: () => 0.5, height: () => 1.8, maxSpeed: () => runRate * 4,
    target: (id) => (id === DRUDGE ? w.target : null), cancelMoveTo: () => { w.cancelled++; },
  }, () => rules);
  const run = (seconds: number, o: { keyX?: number; state?: Partial<MovementStepState> } = {}): void => {
    const dt = 1 / 60;
    for (let i = 0; i < Math.round(seconds / dt); i++) {
      const off = sticky.step(dt);
      const s = stepPlayerMovement({
        x: w.x, z: w.z, floorY: 0, inDungeon: false, airborne: false, ...o.state,
        pull: off ? { x: off.x, z: off.y } : null,
      }, (o.keyX ?? 0) * dt, 0, dt, services);
      w.x = s.x; w.z = s.z;
      w.now += dt;
      sticky.useTime(w.now);
    }
  };
  return { w, sticky, run, services };
}
/** Contact distance: both radii + STICKY_RADIUS. */
const HELD = 0.5 + 0.4 + 0.3;

describe('the pull on our body', () => {
  it('runs to 0.3 m from the target\'s cylinder at 5 × max speed, faces it, and holds there against the keys', () => {
    const { w, sticky, run } = world();
    sticky.stickTo(DRUDGE, w.now);
    run(1 / 60);
    expect(w.x).toBeCloseTo((1.5 * 4 * 5) / 60, 5);
    expect(headingForYaw(w.yaw)).toBeCloseTo(90, 3); // due east
    run(0.3, { keyX: -6 });
    expect(w.x).toBeCloseTo(2 - HELD, 5);
    w.target!.pos = { x: 2, y: 1, z: 0 }; // it moves: we follow and turn
    run(0.3);
    expect(Math.hypot(2 - w.x, 1 - w.z)).toBeCloseTo(HELD, 4);
  });

  it('a body closer than that is pushed back out', () => {
    const { w, sticky, run } = world();
    w.target!.pos.x = 1;
    sticky.stickTo(DRUDGE, w.now);
    run(0.2);
    expect(w.x).toBeCloseTo(1 - HELD, 5);
  });

  it('the pull is collided: a wall between holds it', () => {
    const { w, sticky, run } = world();
    w.collider.addCylinderObstacle('st:1:0:c0', 1, 0, 0.3, 0, 3);
    w.target!.pos.x = 4;
    sticky.stickTo(DRUDGE, w.now);
    run(0.3);
    expect(w.x).toBeLessThan(0.3);
  });

  it('in the air and down a steep face the velocity adds to it', () => {
    const a = world();
    a.w.target!.pos.x = 1000;
    a.sticky.stickTo(DRUDGE, a.w.now);
    const body: BodyMotion = {
      airborne: true, baseY: 20, offsetY: 0, velocityX: 2, velocityY: 0, velocityZ: 3, groundVelocity: null, slope: initialSlopeContact(), prevFeetY: null,
    };
    const off = a.sticky.step(0.1)!;
    const f = flyBody(body, { x: a.w.x, z: a.w.z }, 0.1, a.services, { inDungeon: false, gravity: -9.8, pull: { x: off.x, z: off.y }, hitGround: () => {} });
    expect(f.x).toBeCloseTo((30 + 2) * 0.1, 4);
    expect(f.z).toBeCloseTo(3 * 0.1, 1);
    const s = world();
    s.w.normal = { x: 0, y: 0.5, z: Math.sqrt(0.75) };
    s.sticky.stickTo(DRUDGE, s.w.now);
    s.run(0.1, { state: { slideVelocity: { x: 0, y: -1, z: 1 } } });
    expect(s.w.x).toBeGreaterThan(0.2);
    expect(s.w.z).toBeGreaterThan(0);
  });

  it('with nothing to stick to the step is exactly the keyed one', () => {
    const { w, sticky, run } = world();
    sticky.stickTo(0x999, w.now); // an object we do not know
    expect(sticky.sticking).toBe(false);
    run(1, { keyX: 6 });
    expect(w.x).toBeCloseTo(6, 6);
    expect(headingForYaw(w.yaw)).toBeCloseTo(0, 6);
    expect(w.cancelled).toBe(0);
  });
});

describe('what lets go', () => {
  it('the timeout: 1 s at end of retail and on the classic eras, 5 s and 20 m/s in 1999', () => {
    expect(CLASSIC_WORLD_RULES.sticky).toEqual(EOR_WORLD_RULES.sticky);
    for (const [rules, held, speed] of [[EOR_WORLD_RULES, 1, 30], [CLASSIC_WORLD_RULES, 1, 30], [AC1999_WORLD_RULES, 5, 20]] as const) {
      const { w, sticky, run } = world(rules.sticky);
      w.target!.pos.x = 1e6;
      sticky.stickTo(DRUDGE, w.now);
      run(held - 0.1);
      expect(sticky.sticking).toBe(true);
      expect(w.x).toBeCloseTo(speed * (held - 0.1), 1);
      run(0.2);
      expect(sticky.sticking).toBe(false);
      const at = w.x;
      run(1);
      expect(w.x).toBe(at);
    }
  });

  it('1999 measures the cylinders in height too; end of retail does not', () => {
    for (const [rules, x] of [[EOR_WORLD_RULES, 2 - HELD], [AC1999_WORLD_RULES, 2]] as const) {
      const { w, sticky, run } = world(rules.sticky);
      w.target!.pos = { x: 2, y: 0, z: 10 };
      sticky.stickTo(DRUDGE, w.now);
      run(0.5);
      expect(Math.abs(w.x - x)).toBeLessThan(0.35);
    }
  });

  it('the target leaving the world, or teleporting', () => {
    const gone = world();
    gone.sticky.stickTo(DRUDGE, gone.w.now);
    gone.w.target = null;
    gone.run(0.1);
    expect([gone.sticky.sticking, gone.w.x]).toEqual([false, 0]);
    const tele = world();
    tele.sticky.stickTo(DRUDGE, tele.w.now);
    tele.w.target = { ...tele.w.target!, pos: { x: 90, y: 0, z: 0 }, teleportTs: 4 };
    tele.run(0.1);
    expect([tele.sticky.sticking, tele.w.x]).toEqual([false, 0]);
  });

  it('a finished swing (MotionDone), not a finished step into a walk', () => {
    const md = (animId: number): unknown => ({ numAnims: 1, bitfield: 0, flags: 0, anims: [{ animId, lowFrame: 0, highFrame: -1, framerate: 30 }] });
    const anim = (id: number, n: number): unknown => ({
      id, flags: 0, numParts: 1, numFrames: n, posFrames: [],
      partFrames: Array.from({ length: n }, () => ({ frames: [{ origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }], hooks: [] })),
    });
    const key = (m: number): number => MotionManager.compositeKey(0x8000003c, m);
    const READY = key(0x41000003), WALK = key(0x45000005);
    const mm = new MotionManager({ getFileData: () => null } as never);
    mm.setMotionTable({
      defaultStyle: 0x8000003c, styleDefaults: new Map([[0x8000003c, 0x41000003]]),
      cycles: new Map([[READY, md(2)], [WALK, md(2)]]), modifiers: new Map(),
      links: new Map([[READY, new Map([[0x10000058, md(1)], [0x45000005, md(1)]])]]),
    } as never);
    const cache = (mm as unknown as { animationCache: Map<number, unknown> }).animationCache;
    cache.set(1, anim(1, 6)); cache.set(2, anim(2, 10));
    mm.setDefaultStance();
    let done = 0;
    mm.onActionDone = () => { done++; };
    mm.queueAction(0x10000058);
    mm.update(0.1);
    expect(done).toBe(0);
    mm.update(0.15);
    expect(done).toBe(1);
    mm.setForwardMotion(WALK, 1);
    mm.update(0.5);
    expect(done).toBe(1);
  });

  it('a MoveTo with the Sticky flag sticks on arrival, and a new one lets go first', () => {
    const { w, sticky } = world();
    const host: MoveToHost = {
      position: () => ({ x: w.x, y: w.z, z: 0 }), heading: () => headingForYaw(w.yaw), setHeading: (h) => { w.yaw = yawForHeading(h); },
      radius: () => 0.5, height: () => 1.8, doMotion: () => 0, stopMotion: () => 0, stopCompletely: () => {}, motionsPending: () => false,
      hasContact: () => true, target: () => ({ pos: { x: 1.2, y: 0, z: 0 }, radius: 0.4, height: 1 }), now: () => w.now,
      stickTo: (id) => sticky.stickTo(id, w.now), unstick: () => sticky.unStick('new_move'),
    };
    const mgr = new MoveToManager(host);
    w.yaw = yawForHeading(90);
    const params = (flags: number) => ({ flags, distanceToObject: 0.6, minDistance: 0, failDistance: 1e30, speed: 1, walkRunThreshold: 15, desiredHeading: 0 });
    mgr.moveToObject(DRUDGE, params(0x1ee0f | MoveFlag.Sticky) as never);
    for (let i = 0; i < 20 && mgr.isMovingTo(); i++) { w.now += 0.1; mgr.useTime(); }
    expect(sticky.sticking).toBe(true);
    mgr.moveToObject(DRUDGE, params(0x1ee0f & ~MoveFlag.Sticky) as never);
    expect(sticky.sticking).toBe(false);
  });
});
