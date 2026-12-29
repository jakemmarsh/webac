/**
 * main.ts's frame loop for the player's body over a landblock's real collision, offline (BUG.jump-through-ceiling,
 * BUG.ledge-step-off-hangs-in-air): the shipped pieces in the live frame's order — stepPlayerMovement (the collided
 * step on the ground), interiorGroundY (getBodyFloorHeight + findCellContaining, as main.ts passes them), and
 * BodyQuantum's runBodyQuanta (every physics quantum of a long frame settled before the next moves), settleContact
 * (the walk-off) and flyBody (the quantum of a body in the air: the 3-D transition, the bounce, the landing).
 * Landblock-local metres in and out, AC axes (y north). Build `nav` with dungeonNav (tests/_harness/dungeonNav.ts).
 */
import { smartBoxPhysicsSteps } from '../../packages/shared/src/physics/PhysicsQuantum.js';
import { airborneReferenceY } from '../../packages/renderer/src/world/fallPhysics.js';
import { flyBody, heldGroundY, runBodyQuanta, settleContact, type BodyMotion, type FlownQuantum } from '../../packages/renderer/src/player/BodyQuantum.js';
import { initialSlopeContact } from '../../packages/renderer/src/player/SteepSlide.js';
import { floorSearchFromY, interiorGroundY } from '../../packages/renderer/src/world/outdoorGround.js';
import { stepPlayerMovement, type MovementServices } from '../../packages/renderer/src/player/OutdoorMovement.js';
import type { GroundVelocity } from '../../packages/renderer/src/player/LandingCoast.js';
import type { DungeonNav } from './dungeonNav.js';

const G = -9.8; // main.ts GRAVITY (ACE PhysicsGlobals.Gravity)

export interface LiveRun {
  x: number; y: number; z: number; cell: number;
  maxX: number; minX: number; maxY: number; minY: number;
  peak: number; frames: number; landed: boolean;
  /** The frame the body landed on (-1: never). */
  landedFrame: number;
  /** The body left the ground (a jump, or a walk-off). */
  fell: boolean;
  /** The landing velocity still carrying the body at the end. */
  carried: GroundVelocity | null;
}

export interface LiveFrameOptions {
  /** A jump from `at`: launch velocity, m/s (vx east, vy north, up). */
  jump?: { vx: number; vy: number; up: number };
  /** The ground velocity a landing already left it with (with `coast`). */
  carried?: GroundVelocity;
  /** Walk / run at this ground velocity (m/s) every grounded frame. */
  walk?: { vx: number; vy: number };
  seconds?: number;
  /** The body's EdgeSlide (default true: every player, ACE and the AC1999 server alike). */
  edgeSlide?: boolean;
  /** A landing keeps the jump's velocity and coasts (player/LandingCoast.ts, as main.ts does since 0cff3b710). */
  coast?: boolean;
  /** The frame's seconds (default 1/60: main.ts at 60 Hz). */
  dt?: number;
  /** Instead of `dt`: the seconds of the frame that starts at `t` (s). */
  frameAt?: (t: number) => number;
  /** A flat floor at this height wherever the cells have none (dungeonNav's `ground`): open level ground. */
  ground?: number;
  /** Every frame after its step: time (ms from the start), landblock-local position, feet, the cell, on the ground. */
  onFrame?: (f: { t: number; x: number; y: number; z: number; cell: number; onGround: boolean }) => void;
}

/**
 * Standing at `at`, jumping (`jump`) or walking (`walk`) until the body has landed and stood a moment, or `seconds`
 * pass. The movement services keep one sliding normal across frames, as main.ts's movementServices.slide does.
 */
export function liveFramesOver(nav: DungeonNav, landblock: number, at: { x: number; y: number; z: number }, opts: LiveFrameOptions): LiveRun {
  const col = nav.col;
  const BX = ((landblock >>> 24) & 0xff) * 192, BY = ((landblock >>> 16) & 0xff) * 192;
  const stepDown = nav.stepDown;
  const flat = (fromY: number): number | null => (opts.ground !== undefined && fromY >= opts.ground - 0.05 ? opts.ground : null);
  const sv = {
    dungeonCollision: col, outdoorCollision: col,
    terrain: { getHeightAt: () => null, getTriangleNormalAt: () => null, isWalkable: () => true },
    water: { blockWaterTypeAt: () => null }, creatureObstacles: null, defaultPlayerRadius: col.playerRadius,
    edgeSlide: opts.edgeSlide ?? true, stepDownHeight: stepDown, slide: { slidingNormal: null },
    dungeonGroundAt: (x: number, z: number, fromY: number) => col.getFloorHeight(x, z, fromY, Infinity) ?? flat(fromY),
  } as unknown as MovementServices;
  let cell = col.findCellContaining(BX + at.x, BY + at.y, at.z + col.lowerSphereHeight);
  const ground = {
    floorHeight: (x: number, z: number, fromY: number, maxDrop?: number) => col.getBodyFloorHeight(x, z, fromY, stepDown, maxDrop) ?? flat(fromY),
    cellAt: (x: number, z: number, footY: number) => col.findCellContaining(x, z, footY + col.lowerSphereHeight, cell),
  };
  let x = BX + at.x, z = BY + at.y;
  let lastGround = at.z;
  const jump = opts.jump;
  const body: BodyMotion = {
    airborne: !!jump, baseY: at.z, offsetY: 0, velocityX: jump?.vx ?? 0, velocityY: jump?.up ?? 0, velocityZ: jump?.vy ?? 0,
    groundVelocity: opts.carried ?? null, slope: initialSlopeContact(), prevFeetY: jump ? null : at.z,
  };
  let fell = !!jump;
  let maxX = -Infinity, minX = Infinity, maxY = -Infinity, minY = Infinity, peak = at.z, landedAt = -1, landedT = 0, landed = false;
  const total = opts.seconds ?? 6;
  let f = 0, t = 0;
  const reference = (): number => airborneReferenceY(body.airborne, body.baseY, body.offsetY, lastGround);
  for (; t < total - 1e-6; f++) {
    const dt = opts.frameAt?.(t) ?? opts.dt ?? 1 / 60;
    let px = x, pz = z;
    let flown: FlownQuantum | null = null;
    const search = (from: number): number =>
      interiorGroundY(ground, px, pz, x, z, from, col.transitionSphereRadius, lastGround);
    const fly = (q: number, launch = false): void => {
      flown = flyBody(body, { x, z }, q, sv, { inDungeon: true, gravity: G, launch, lostGround: (_x, _z, feet) => search(feet), hitGround: () => {} });
      x = flown.x; z = flown.z;
      peak = Math.max(peak, flown.landedY ?? body.baseY + body.offsetY);
    };
    const move = (q: number): void => {
      if (body.airborne) { fly(q); return; }
      const walking = !!opts.walk;
      const step = stepPlayerMovement(
        { x, z, floorY: reference(), inDungeon: true, slideVelocity: null, ...(opts.coast ? { groundVelocity: body.groundVelocity } : {}) },
        walking ? opts.walk!.vx * q : 0, walking ? opts.walk!.vy * q : 0, q, sv,
      );
      x = step.x; z = step.z;
      if (opts.coast && step.groundVelocity !== undefined) body.groundVelocity = step.groundVelocity;
    };
    const settle = (steps: readonly number[]): void => {
      const q = steps.reduce((a, b) => a + b, 0);
      if (!flown) {
        const groundY = heldGroundY(body, x, z) ?? search(floorSearchFromY(null, reference(), col.lastStepUp ?? 0));
        lastGround = groundY;
        if (settleContact(body, {
          inDungeon: true, foundY: groundY, groundY, moved: x !== px || z !== pz, stepDownHeight: stepDown,
          unwalkable: () => false, slideVelocity: () => ({ x: 0, y: 0, z: 0 }),
          walkOffVelocity: () => ({ x: (x - px) / q, z: (z - pz) / q }), leaveGround: () => {}, hitGround: () => {},
        })) { fell = true; fly(q, true); }
      }
      const done = flown as FlownQuantum | null;
      if (done) {
        if (!body.airborne) {
          lastGround = done.walkedOn ? search(done.landedY!) : body.baseY;
          body.prevFeetY = lastGround;
          landed = true; landedAt = f; landedT = t + dt;
          if (!opts.coast) body.groundVelocity = null;
        }
      }
      flown = null;
      px = x; pz = z;
    };
    settle(runBodyQuanta(smartBoxPhysicsSteps(dt, false), move, (q) => settle([q])).steps);
    t += dt;
    const feet = body.airborne ? body.baseY + body.offsetY : lastGround;
    peak = Math.max(peak, feet);
    maxX = Math.max(maxX, x - BX); minX = Math.min(minX, x - BX);
    maxY = Math.max(maxY, z - BY); minY = Math.min(minY, z - BY);
    const c = col.findCellContaining(x, z, feet + col.lowerSphereHeight, cell);
    if (c) cell = c;
    opts.onFrame?.({ t: t * 1000, x: x - BX, y: z - BY, z: feet, cell: c >>> 0, onGround: !body.airborne });
    if (landed && !body.airborne && t - landedT > (opts.coast ? 1.5 : 0.5)) break;
  }
  const feet = reference();
  return { x: x - BX, y: z - BY, z: feet, cell: col.findCellContaining(x, z, feet + col.lowerSphereHeight) >>> 0, maxX, minX, maxY, minY, peak, frames: f, landed, landedFrame: landedAt, fell, carried: body.groundVelocity };
}
