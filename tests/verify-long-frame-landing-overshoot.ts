/**
 * BUG.long-frame-landing-overshoot — a running jump with one 400 ms frame across its touchdown covered 10.9–11.5 m
 * instead of 7.9–8.1 m (local ACE, 2026-12-25): the frame loop stepped only the horizontal move per physics quantum
 * and settled the contact once, after the last, so the body flew on for the whole frame. Retail runs all of
 * UpdateObjectInternal @ 0x005156b0 per quantum (CPhysicsObj::update_object @ 0x00515d10).
 *
 * The frame here is main.ts's, over the real terrain collision: smartBoxPhysicsSteps, runBodyQuanta,
 * stepPlayerMovement, traceGroundAlongPath, settleContact, the jump's release, settleAir. `before` is a transcription
 * of the loop as it was (every quantum's move, then one contact), kept to show the bug and to pin that a frame of one
 * quantum (0.2 s or less) is unchanged to the last bit.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { smartBoxPhysicsSteps, physicsQuantumSteps, MAX_QUANTUM } from '../packages/shared/src/physics/PhysicsQuantum.js';
import { TerrainCollision } from '../packages/shared/src/physics/TerrainCollision.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { stepPlayerMovement, type MovementServices } from '../packages/renderer/src/player/OutdoorMovement.js';
import { runBodyQuanta, settleAir, settleContact, type BodyMotion } from '../packages/renderer/src/player/BodyQuantum.js';
import { advanceAirborneFrame, airborneReferenceY, losesContact } from '../packages/renderer/src/world/fallPhysics.js';
import { traceGroundAlongPath } from '../packages/renderer/src/world/outdoorGround.js';
import { bounceVelocity, initialSlopeContact, noteSlideStep, resolveSlopeContact } from '../packages/renderer/src/player/SteepSlide.js';
import { landingGroundVelocity } from '../packages/renderer/src/player/LandingCoast.js';
import { CharacterAnimController } from '../packages/renderer/src/animation/CharacterAnimController.js';
import { RemotePhysicsObject, type RemotePhysicsEnv } from '../packages/renderer/src/world/RemotePhysics.js';
import { MoveToManager, type MoveToHost } from '../packages/renderer/src/controllers/MoveToManager.js';
import { MotionCommand } from '../packages/renderer/src/animation/MotionCommands.js';
import { PhysicsState, getJumpVelocity } from '@ac/shared';
import { DAT_PATHS } from './_harness/dat.js';
import { dungeonNav, type DungeonNav } from './_harness/dungeonNav.js';
import { liveFramesOver, type LiveFrameOptions } from './_harness/liveFrames.js';

const G = -9.8;
const BLOCK = 10;
const X0 = BLOCK * 192, Z = BLOCK * 192 + 90;
const STEP_DOWN = 1.5;

interface World {
  /** Terrain height at each 24 m column of the landblock (9 values, along the run). */
  columns: number[];
  /** A floor `y` over the terrain up to x (block-local): a platform to run off. */
  platform?: { toX: number; y: number };
}

interface Run {
  world: World;
  /** The seconds of the frame that starts at t. */
  frameAt: (t: number) => number;
  startX?: number;
  /** The keys' ground speed (m/s along +x) while held(t). */
  speed?: number;
  held?: (t: number) => boolean;
  /** The jump charge's release: the first frame that starts at or after it launches at `speed`, `up`. */
  jumpAt?: number;
  up?: number;
  seconds?: number;
  before?: boolean;
}

interface Row { t: number; x: number; feet: number; airborne: boolean; sliding: boolean; coast: number }

/** The body along +x from startX. */
function run(o: Run) {
  const terrain = new TerrainCollision();
  const heights = o.world.columns.flatMap((h) => new Array(9).fill(h) as number[]);
  terrain.setLandblock(BLOCK, BLOCK, { heights, blockX: BLOCK, blockY: BLOCK });
  const collision = new DungeonCollision();
  const sv: MovementServices = {
    dungeonCollision: null, outdoorCollision: collision, terrain, water: { blockWaterTypeAt: () => null } as never,
    creatureObstacles: null, defaultPlayerRadius: DungeonCollision.PLAYER_RADIUS, edgeSlide: false, stepDownHeight: STEP_DOWN,
  };
  const floorAt = (x: number, z: number, fromY: number): number | null => {
    const p = o.world.platform;
    return p && x <= X0 + p.toX && fromY >= p.y - 0.1 ? p.y : terrain.getHeightAt(x, z);
  };
  const speed = o.speed ?? 0;
  const held = o.held ?? (() => true);
  let x = X0 + (o.startX ?? 10), z = Z;
  let lastGroundY = floorAt(x, z, 1000)!;
  let b: BodyMotion = {
    airborne: false, baseY: 0, offsetY: 0, velocityX: 0, velocityY: 0, velocityZ: 0,
    groundVelocity: null, slope: initialSlopeContact(), prevFeetY: lastGroundY,
  };
  const rows: Row[] = [];
  const landings: { t: number; x: number }[] = [];
  const takeoffs: { t: number; x: number }[] = [];
  let peak = -Infinity, jumped = false;
  // eslint-disable-next-line prefer-const
  let t = 0, clock = 0;
  const steep = (groundY: number) => {
    const h = terrain.getHeightAt(x, z);
    if (h === null || groundY > h + 0.01) return null;
    const n = terrain.getTriangleNormalAt(x, z);
    return n && n.y < TerrainCollision.ACE_FLOOR_Z ? n : null;
  };
  let fromX = x, fromZ = z;

  const move = (dt: number): void => {
    clock += dt;
    const keys = held(t) ? speed * dt : 0;
    const step = stepPlayerMovement({
      x, z, floorY: airborneReferenceY(b.airborne, b.baseY, b.offsetY, lastGroundY), inDungeon: false, airborne: b.airborne,
      jumpVelocityX: b.velocityX, jumpVelocityZ: b.velocityZ,
      slideVelocity: b.airborne ? null : b.slope.velocity,
      groundVelocity: b.airborne || b.slope.velocity ? null : b.groundVelocity,
    }, keys, 0, dt, sv);
    x = step.x; z = step.z;
    if (step.groundVelocity !== undefined) b.groundVelocity = step.groundVelocity;
    if (step.slide) b.slope = noteSlideStep(b.slope, step.slide);
  };
  const ground = (): number => {
    lastGroundY = traceGroundAlongPath(floorAt, fromX, fromZ, x, z,
      airborneReferenceY(b.airborne, b.baseY, b.offsetY, lastGroundY), collision.transitionSphereRadius)!;
    return lastGroundY;
  };
  const release = (groundY: number): void => {
    if (o.jumpAt === undefined || jumped || t < o.jumpAt - 1e-9) return;
    jumped = true;
    Object.assign(b, { airborne: true, baseY: groundY, offsetY: 0, velocityX: speed, velocityY: o.up!, velocityZ: 0, groundVelocity: null });
    takeoffs.push({ t, x });
  };
  const slideVelocity = () => ({ x: held(t) ? speed : 0, y: 0, z: 0 });

  const settle = (steps: readonly number[], first: boolean): void => {
    const groundY = ground();
    if (settleContact(b, {
      inDungeon: false, foundY: groundY, groundY, moved: x !== fromX || z !== fromZ, stepDownHeight: STEP_DOWN,
      unwalkable: () => steep(groundY) !== null, slideVelocity,
      walkOffVelocity: () => ({ x: speed, z: 0 }), leaveGround: () => {}, hitGround: () => {},
    })) takeoffs.push({ t: clock, x });
    if (first) release(groundY);
    if (b.airborne) {
      const air = settleAir(b, steps, groundY, G, { height: 1.835 }, () => steep(groundY), () => {});
      peak = Math.max(peak, air.peakY);
      if (air.landed) landings.push({ t: clock, x });
    }
    fromX = x; fromZ = z;
  };

  /** main.ts's contact, once a frame, before the fix (d914e721f). */
  const settleBefore = (steps: readonly number[]): void => {
    const groundY = ground();
    const wasSlide = b.slope.velocity !== null;
    if (!b.airborne) {
      const s = resolveSlopeContact(b.slope, steep(groundY) !== null, x !== fromX || z !== fromZ, slideVelocity);
      if (s.event === 'hit' && b.slope.velocity && !s.state.stuck) b.groundVelocity = landingGroundVelocity(b.slope.velocity.x, b.slope.velocity.z);
      else if (s.event === 'leave') b.groundVelocity = null;
      b.slope = s.state;
    }
    if (!b.airborne && !wasSlide && losesContact(b.prevFeetY, groundY, STEP_DOWN)) {
      b = { ...b, airborne: true, baseY: b.prevFeetY!, offsetY: 0, velocityY: 0, velocityX: speed, velocityZ: 0, groundVelocity: null };
      takeoffs.push({ t: clock, x });
    }
    b.prevFeetY = b.airborne ? null : groundY;
    release(groundY);
    if (b.airborne) {
      const air = advanceAirborneFrame(b.baseY, b.offsetY, b.velocityY, steps, groundY, G, { height: 1.835 });
      b.offsetY = air.offsetY; b.velocityY = air.velocityY;
      peak = Math.max(peak, air.peakY);
      if (air.landed) {
        const n = steep(groundY);
        b.slope = n ? { ...initialSlopeContact(), velocity: bounceVelocity({ x: b.velocityX, y: air.impactVelocityY, z: b.velocityZ }, n) } : initialSlopeContact();
        b.groundVelocity = n ? null : landingGroundVelocity(b.velocityX, b.velocityZ);
        Object.assign(b, { airborne: false, offsetY: 0, velocityX: 0, velocityY: 0, velocityZ: 0 });
        landings.push({ t: clock, x });
      }
    }
    fromX = x; fromZ = z;
  };

  while (t < (o.seconds ?? 4) - 1e-9) {
    const steps = smartBoxPhysicsSteps(o.frameAt(t), false);
    if (o.before) {
      for (const s of steps) move(s);
      settleBefore(steps);
    } else {
      const last = runBodyQuanta(steps, move, (dt, first) => settle([dt], first));
      settle(last.steps, last.first);
    }
    t = clock;
    rows.push({
      t, x: x - X0, feet: b.airborne ? b.baseY + b.offsetY : lastGroundY, airborne: b.airborne, sliding: b.slope.velocity !== null,
      coast: b.groundVelocity?.x ?? 0,
    });
  }
  const at = (p: { t: number; x: number }) => ({ t: p.t, x: p.x - X0 });
  return { rows, landings: landings.map(at), takeoffs: takeoffs.map(at), peak, end: rows[rows.length - 1] };
}

const HZ60 = 1 / 60;
const steady = () => HZ60;
/** 60 Hz with one frame of `long` s: the first that starts at or after `at`. */
const oneLong = (at: number, long: number) => { let done = false; return (t: number) => (!done && t >= at - 1e-9 ? (done = true, long) : HZ60); };

const flat: World = { columns: new Array(9).fill(10) };
// The live jump: 640 ms in the air at 8.2 m/s, W released in the air.
const SPEED = 8.2, UP = 0.64 * 4.9, JUMP_AT = 0.5;
const jumpRun = (frameAt: Run['frameAt'], over: Partial<Run> = {}): Run => ({
  world: flat, frameAt, speed: SPEED, up: UP, jumpAt: JUMP_AT, held: (t) => t < JUMP_AT + 0.1, ...over,
});
const covered = (r: ReturnType<typeof run>) => r.end.x - r.takeoffs[0].x;

describe('a running jump with one long frame across the touchdown', () => {
  const short = run(jumpRun(steady));
  const TOUCH = JUMP_AT + 0.64;

  it('reproduces the live numbers: 8 m at 60 Hz, 10.9–11.5 m with the old loop and one 400 ms frame', () => {
    expect(covered(short)).toBeGreaterThan(7.7);
    expect(covered(short)).toBeLessThan(8.2);
    const old = run(jumpRun(oneLong(TOUCH - 0.015, 0.4), { before: true }));
    expect(covered(old)).toBeGreaterThan(10.8);
    expect(covered(old)).toBeLessThan(11.6);
    expect(old.landings[0].t - old.takeoffs[0].t).toBeGreaterThan(0.98); // measured: 1010–1070 ms
  });

  it('lands within a quantum of the short frames, once, never early, whatever the frame\'s length and phase', () => {
    for (const long of [0.21, 0.25, 0.4, 0.5, 0.8, 1.3, 1.9]) {
      for (let at = JUMP_AT + 0.12; at < TOUCH + 0.1; at += 0.03) {
        const r = run(jumpRun(oneLong(at, long)));
        const label = `${long}s at ${at.toFixed(2)}`;
        expect(r.landings, label).toHaveLength(1);
        const late = r.landings[0].t - short.landings[0].t;
        expect(late, label).toBeGreaterThan(-2 * HZ60);
        expect(late, label).toBeLessThanOrEqual(MAX_QUANTUM + HZ60);
        expect(r.landings[0].x - short.landings[0].x, label).toBeLessThanOrEqual((MAX_QUANTUM + HZ60) * SPEED);
        // The whole way: at most the one quantum's flight more, and a coast of long quanta is no longer than a short one's.
        expect(covered(r), label).toBeLessThan(covered(short) + (MAX_QUANTUM + HZ60) * SPEED);
        expect(covered(r), label).toBeGreaterThan(covered(short) - 1);
        expect(r.end.coast, label).toBe(0);
      }
    }
  });

  it('W still held: the run goes on in the quantum after the landing', () => {
    const held = { held: () => true, seconds: 2 };
    const a = run(jumpRun(steady, held)), b = run(jumpRun(oneLong(TOUCH - 0.03, 0.6), held));
    expect(b.landings).toHaveLength(1);
    expect(Math.abs((b.end.x - SPEED * b.end.t) - (a.end.x - SPEED * a.end.t))).toBeLessThan(1);
  });
});

/** Every shape the contact decides: flat jumps, a ledge, hills, a steep face down and up, a jump onto one. */
const scenarios: Record<string, Partial<Run>> = {
  'jump on the flat': { jumpAt: 0.5, up: UP },
  'high jump': { jumpAt: 0.3, up: 9, speed: 5 },
  'running off a platform': { world: { columns: flat.columns, platform: { toX: 20, y: 14 } } },
  'jump off a platform': { world: { columns: flat.columns, platform: { toX: 20, y: 14 } }, jumpAt: 1, up: 4 },
  'over hills': { world: { columns: [10, 16, 9, 15, 8, 14, 7, 13, 6] }, speed: 11 },
  'jump over hills': { world: { columns: [10, 16, 9, 15, 8, 14, 7, 13, 6] }, speed: 11, jumpAt: 1.2, up: 5 },
  'down a steep face and off it': { world: { columns: [80, 80, 30, 30, 30, 30, 30, 30, 30] }, startX: 16, seconds: 6 },
  'jump onto a steep face': { world: { columns: [80, 80, 30, 30, 30, 30, 30, 30, 30] }, startX: 14, jumpAt: 0.6, up: 5, seconds: 6 },
  'up against a steep face': { world: { columns: [10, 10, 60, 60, 60, 60, 60, 60, 60] }, startX: 14 },
};
const scenario = (name: string, frameAt: Run['frameAt'], over: Partial<Run> = {}): Run =>
  ({ world: flat, speed: SPEED, frameAt, ...scenarios[name], ...over });

/** A repeatable jitter in [lo, hi). */
const jitter = (seed: number, lo: number, hi: number) => {
  let s = seed;
  return () => { s = (s * 1103515245 + 12345) % 2147483648; return lo + (s / 2147483648) * (hi - lo); };
};

describe('a frame of one quantum is what it was', () => {
  it.each(Object.keys(scenarios))('%s: every frame identical to the last bit, 5–200 ms', (name) => {
    for (const mk of [() => steady, () => () => 1 / 144, () => () => MAX_QUANTUM, () => jitter(7, 0.005, 0.2), () => jitter(99, 0.03, 0.2)]) {
      const now = run(scenario(name, mk())), then = run(scenario(name, mk(), { before: true }));
      expect(now.rows).toEqual(then.rows);
      expect(now.landings).toEqual(then.landings);
      expect(now.takeoffs).toEqual(then.takeoffs);
      expect(now.peak).toBe(then.peak);
    }
  });
});

describe('a frame of several quanta is that many frames of one', () => {
  it.each(Object.keys(scenarios))('%s', (name) => {
    let differedBefore = 0;
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const frames: number[] = [];
      const j = jitter(seed, 0.2, 1.1);
      for (let sum = 0; sum < 8;) { const f = j(); frames.push(f); sum += f; }
      // The jump's release waits for a frame to start: give both runs the same one.
      const { jumpAt } = scenarios[name];
      const lead = jumpAt ?? 0;
      const seq = (list: number[]) => { let i = 0; return (t: number) => (t < lead - 1e-9 ? Math.min(HZ60, lead - t) : list[i++]); };
      const seconds = 5;
      const whole = run(scenario(name, seq(frames), { seconds }));
      const split = run(scenario(name, seq(frames.flatMap(physicsQuantumSteps)), { seconds: whole.end.t }));
      expect(whole.end).toEqual(split.end);
      expect(whole.landings).toEqual(split.landings);
      expect(whole.takeoffs).toEqual(split.takeoffs);
      expect(whole.peak).toBe(split.peak);
      const old = run(scenario(name, seq(frames), { seconds, before: true }));
      if (Math.abs(old.end.x - split.end.x) > 1e-6 || JSON.stringify(old.landings) !== JSON.stringify(split.landings)) differedBefore++;
    }
    // The old loop gave another result in each of these (it settled once a frame); a body held at a face stands either way.
    if (name !== 'up against a steep face') expect(differedBefore).toBeGreaterThan(0);
  });
});

describe('runBodyQuanta', () => {
  const trace = (steps: number[]) => {
    const log: string[] = [];
    const last = runBodyQuanta(steps, (d) => log.push(`m${d}`), (d, first) => log.push(`s${d}${first ? '!' : ''}`));
    return { log, last };
  };
  it('settles every quantum but the last, which the frame settles; the input is acted on once', () => {
    expect(trace([3, 2, 1])).toEqual({ log: ['m3', 's3!', 'm2', 's2', 'm1'], last: { steps: [1], first: false } });
    expect(trace([3])).toEqual({ log: ['m3'], last: { steps: [3], first: true } });
  });
  it('a frame that runs no physics (a hold, a stall over 2 s) still settles its contact once', () => {
    expect(trace([])).toEqual({ log: [], last: { steps: [], first: true } });
  });
});

describe('HitGround between two quanta: the held motion is applied with no time passing', () => {
  it('a jump charge counts the frame\'s time once', () => {
    const mm = {
      queueAction: () => {}, setStanceFromId: () => {}, changeStyle: () => true, requestMotion: () => {}, removeLinkAnimations: () => {},
      setForwardMotion: () => {}, isPlayingAction: false, styleKey: 0,
    };
    const input = { isJumpHeld: true, isMovingForward: true, isMovingBackward: false, isStrafingLeft: false, isStrafingRight: false, isTurningLeft: false, isTurningRight: false, isRunning: true };
    const charge = (between: number) => {
      const c = new CharacterAnimController(mm as never);
      for (const dt of [0.4, 0.3]) {
        for (let i = 0; i < between; i++) c.update(0, input as never);
        c.update(dt, input as never);
      }
      return c.jumpPower;
    };
    expect(charge(0)).toBeCloseTo(0.7, 6);
    expect(charge(3)).toBe(charge(0));
  });
});

describe('another player\'s jump, one long frame of ours across its touchdown (RemotePhysics)', () => {
  const env: RemotePhysicsEnv = { terrainHeight: () => 10, terrainNormal: () => ({ x: 0, y: 0, z: 1 }) };
  const fly = (frameAt: (t: number) => number) => {
    let hits = 0;
    const o = new RemotePhysicsObject({
      position: { cell: 0x0a0a0012, pos: { x: 100, y: 100, z: 10 }, orient: { w: 1, x: 0, y: 0, z: 0 } }, state: PhysicsState.Gravity,
    });
    o.numSphere = 2;
    o.motion.hitGround = () => { hits++; };
    o.receiveVector({ x: SPEED, y: 0, z: UP }, { x: 0, y: 0, z: 0 });
    let t = 0;
    for (let i = 0; t < 4; i++) { const dt = i === 0 ? HZ60 : frameAt(t); o.update(dt, null, env, t); t += dt; }
    return { x: o.pos.x - 100, z: o.pos.z, hits };
  };
  it('lands within a quantum of the short frames, once', () => {
    const short = fly(steady);
    expect(short.hits).toBe(1);
    expect(short.x).toBeGreaterThan(7);
    for (const long of [0.4, 0.6, 1]) {
      const r = fly(oneLong(0.62, long));
      expect(r.hits).toBe(1);
      expect(r.z).toBeCloseTo(10, 6);
      expect(r.x - short.x).toBeLessThan((MAX_QUANTUM + 1 / 30) * SPEED);
      expect(r.x).toBeGreaterThan(short.x - 1);
    }
  });
});

describe('a server MoveTo looks at where it has got to after every quantum (MovementManager::UseTime)', () => {
  /** An 8 m/s run to an object 10 m off; the frame's order is main.ts's: the move decided, then made. */
  const walk = (frame: number, perQuantum: boolean) => {
    let x = 0, now = 0, forward = false;
    const host: MoveToHost = {
      position: () => ({ x, y: 0, z: 0 }), heading: () => 90, setHeading: () => {}, radius: () => 0.5, height: () => 1.8,
      doMotion: (m) => { if (m === MotionCommand.WalkForward || m === MotionCommand.RunForward) forward = true; return 0; },
      stopMotion: () => { forward = false; return 0; }, stopCompletely: () => { forward = false; }, motionsPending: () => false,
      hasContact: () => true, target: () => ({ pos: { x: 10, y: 0, z: 0 }, radius: 0.4, height: 1 }), now: () => now,
    };
    const mgr = new MoveToManager(host);
    mgr.moveToObject(0x80000001, { flags: 0x1ee0f, distanceToObject: 0.6, minDistance: 0, failDistance: 1e30, speed: 1, walkRunThreshold: 15, desiredHeading: 0 } as never);
    const use = (steps: readonly number[]): void => {
      if (!mgr.isMovingTo()) return;
      mgr.useTime();
      if (forward) for (const s of steps) x += 8 * s;
    };
    for (let i = 0; i < 400 && now < 5; i++) {
      now += frame;
      const steps = physicsQuantumSteps(frame);
      if (perQuantum) use(runBodyQuanta(steps, () => {}, (dt) => use([dt])).steps); else use(steps);
    }
    return { x, arrived: !mgr.isMovingTo() };
  };
  it('it stops within a quantum of where short frames stop it', () => {
    const short = walk(HZ60, true);
    expect(short.arrived).toBe(true);
    expect(short.x).toBeGreaterThan(8);
    expect(walk(HZ60, false)).toEqual(short);
    for (const frame of [0.35, 0.8, 1.2]) {
      const r = walk(frame, true);
      expect(r.arrived, `${frame}`).toBe(true);
      expect(r.x - short.x, `${frame}`).toBeLessThan(MAX_QUANTUM * 8);
    }
    // Before: a look once a frame, 6.4 m apart, ran on past the target (here nothing turns it back).
    expect(walk(0.8, false).arrived).toBe(false);
  });
});

const DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);

describe.skipIf(!DATS)('Mountain Keep (0x01D2) in long frames, over the real cells (needs DAT files)', () => {
  const LB = 0x01d20000;
  let nav: DungeonNav;
  beforeAll(async () => { nav = await dungeonNav(LB, { statics: true, jumpSkill: 450 }); }, 120_000);
  const each = (at: { x: number; y: number; z: number }, opts: LiveFrameOptions, check: (r: ReturnType<typeof liveFramesOver>, seed: number) => void) => {
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) check(liveFramesOver(nav, LB, at, { ...opts, coast: true, frameAt: jitter(seed, 0.21, 0.9) }), seed);
  };

  it('a high jump under a 3 m ceiling stays under it and inside the walls, and lands on the corridor floor', () => {
    const heading = (269 * Math.PI) / 180;
    each({ x: 86.6, y: -46.1, z: 0 }, { jump: { vx: 6 * Math.sin(heading), vy: 6 * Math.cos(heading), up: getJumpVelocity(0, 450, 0.85) } }, (r, seed) => {
      expect(r.peak, `${seed}`).toBeLessThan(1.2);
      expect(r.minX, `${seed}`).toBeGreaterThan(85.4);
      expect(r.landed, `${seed}`).toBe(true);
      expect(r.z, `${seed}`).toBeCloseTo(0, 2);
    });
  });

  it('a jump into the pit lands on its floor, not on the ledge', () => {
    each({ x: 90, y: -62, z: 0 }, { jump: { vx: 0.1, vy: -8, up: getJumpVelocity(0, 450, 0.85) } }, (r, seed) => {
      expect(r.landed, `${seed}`).toBe(true);
      expect(r.z, `${seed}`).toBeLessThan(-5.5);
      expect(r.cell, `${seed}`).not.toBe(0);
    });
  });

  it('a run at the pit is held at the ledge', () => {
    each({ x: 90, y: -62, z: 0 }, { walk: { vx: 0, vy: -6.54 }, seconds: 3 }, (r, seed) => {
      expect(r.fell, `${seed}`).toBe(false);
      expect(r.z, `${seed}`).toBeCloseTo(0, 2);
    });
  });
});
