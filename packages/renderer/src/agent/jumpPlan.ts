/**
 * AGENT.walk-drops-jumps — the jumps and drops walk_to plans, flown with the
 * client's own jump physics.
 *
 * A player can't walk off a ledge: CTransition::edge_slide @ 0050b3d0 /
 * SPHEREPATH::precipice_slide @ 0050cc80 slide an EdgeSlide body (every
 * player, ACE PhysicsGlobals.DefaultState) along the edge of the floor it
 * stands on (OutdoorMovement.precipiceStep). Getting down a level, across a
 * gap or up onto a platform is a jump: the agent stands at the take-off,
 * faces the way, and makes a standing long jump (the charge started with no
 * movement key held, the forward key pressed during it — CMotionInterp
 * standing_longjump), so the body leaves from exactly where the plan said.
 *
 * The launch is the client's: get_leave_ground_velocity @ 005280c0 = the
 * held keys' get_state_velocity @ 00527d50 (RunForward × run_anim_speed ×
 * run rate, or WalkForward × walk_anim_speed at a walk) with z =
 * get_jump_v_z @ 00527aa0 → CACQualities::InqJumpVelocity @ 00592980 =
 * sqrt(MovementSystem::GetJumpHeight @ 006b09b0 (load, Jump skill, extent)
 * × 19.6). The extent is the charge time over ATTACK_POWERUP_TIME (1 s;
 * ClientCombatSystem::GetJumpPowerLevel @ 0056b050). The host supplies the
 * launch for the player's own skill and load (AgentHost.jumpLaunch).
 *
 * The flight is the client's too: each 1/30 s the body's momentum moves it
 * through the collision world with gravity as the frame loop moves it
 * (BodyQuantum.flyBody: one 3-D transition, world/AirTransition.ts), and it
 * lands where that transition finds a floor under its feet.
 *
 * Fall damage is the server's, and the two server families differ
 * (AGENT.fall-damage-per-era, 2026-10-16). Both bill the landing's
 * EnvCollisionProfile velocity z (CPhysicsObj::report_environment_collision
 * @ 00512fc0 hands the client's own weenie only the profile;
 * ACCWeenieObject::DoCollision @ 0058c3a0 does no damage), never |v|:
 *   ratio = −(jV + v.z + 4.5) / jV, damage only when ratio > 0.
 * - ACE / ClassicACE (end of retail, the ClassicACE Dark Majesty worlds):
 *   Player_Move.cs:247 HandleFallingDamage, jV fixed at 11.25434 ("TODO:
 *   figure out how to scale this better"), damage = ratio × 87.293810,
 *   scaled by the bludgeon resistance and rounded (TakeDamage_Falling). No
 *   damage under 15.754 m/s (a 12.66 m fall).
 * - GDLE family (the AC1999 server, GDL-Classic Classic Dereth / Seedsow,
 *   GDLE end-of-retail worlds): CWeenieObject::DoCollision(EnvCollisionProfile)
 *   in Server/Source/WeenieObject.cpp, jV = the player's own full-power
 *   InqJumpVelocity(1.0) = sqrt(19.6 × GetJumpHeight(load, Jump, 1)) (2.62 m/s
 *   floor), damage = (int)(ratio × 40), unmitigated. A Jump-85 character
 *   (jV 5.26) takes damage past 9.76 m/s, a 4.9 m fall: the AC1999 start
 *   dungeon's 7.8 m drop landed at −12.55 m/s for 21 of 25 health
 *   ([FALLDMG] ratio=0.530 damage=21, 2026-10-16), where the ACE curve the
 *   planner then used said 0.
 * The planner estimates each landing FALL_SPEED_MARGIN faster than it flies it
 * (the server's tick lands ~2% fast) and keeps it within fallBudget.
 */
import type { NavPoint } from './navPlanner.js';
import { integrateAirborneStep } from '@ac/shared';
import { heldGroundY, landBody, type BodyMotion, type FlownQuantum } from '../player/BodyQuantum.js';
import { coastQuantum } from '../player/LandingCoast.js';
import { initialSlopeContact } from '../player/SteepSlide.js';
import { losesContact, PLAYER_STEP_DOWN_HEIGHT } from '../world/fallPhysics.js';

/**
 * BUG.planner-live-jump-gap — one flight's body in the client's own frame physics, with one set of collision services
 * (one sliding normal kept from frame to frame, as the live frame's movementServices.slide is). Agent global metres.
 */
export interface FlightBody {
  /**
   * One quantum of the body in the air (BodyQuantum.flyBody, the frame loop's own): gravity, the 3-D transition, the
   * bounce, the landing. `body` is changed; three.js axes (x east, y up, z north).
   */
  air(body: BodyMotion, at: { x: number; y: number }, dt: number): FlownQuantum;
  /**
   * One grounded quantum of the landing's coast (stepPlayerMovement with groundVelocity: calc_friction, the collided
   * move, the edge slide, a wall's bounce): the body standing at `from` carrying `v` (m/s) for `dt` s; where it ends
   * and the velocity left (null: stopped).
   */
  coast(from: NavPoint, v: { x: number; y: number }, dt: number): { x: number; y: number; v: { x: number; y: number } | null };
  /**
   * The live frame's ground under the body that moved from (px, py) to (x, y) with its feet at `feetZ` (main.ts
   * bodyGroundY: interiorGroundY indoors, traceGroundAlongPath outdoors, searched from the feet plus the step's
   * step-up), `lastGround` the frame before's; null when there is none.
   */
  ground(px: number, py: number, x: number, y: number, feetZ: number, lastGround: number): number | null;
  /** The body's StepDownHeight: a coast that finds its floor more than this below leaves the ground (losesContact). */
  stepDown: number;
}

/** What the planner needs from the client to fly a jump. All heights are feet heights (agent global metres, z up). */
export interface JumpKit {
  /** The walkable floor at (x, y) at or below `fromZ` (+ 5 cm), or null when there is none. */
  floor(x: number, y: number, fromZ: number): number | null;
  /** Where a body in the air with its feet at `from.z` gets to going (dx, dy) level (OutdoorMovement.airGlide): is the way open. */
  airStep(from: NavPoint, dx: number, dy: number): { x: number; y: number };
  /** A standing long jump charged to `power` (0..1): forward speed along the facing and upward speed, m/s; `walk` = the walking pace (not the Shift key: AgentApi.paceShift maps it). */
  launch(power: number, walk: boolean): { forward: number; up: number };
  /** Seconds of holding the jump key to charge it fully (ATTACK_POWERUP_TIME; 0.8 s in dual wield). */
  chargeSeconds: number;
  /**
   * The highest feet height a body rising at (x, y) from `fromZ` toward `toZ` reaches before its head meets a ceiling
   * (OutdoorMovement.airRise), or null when nothing stops it. Absent: no ceilings.
   */
  ceiling?(x: number, y: number, fromZ: number, toZ: number): number | null;
  /**
   * BUG.planner-live-jump-gap — a fresh body for one flight in the live frame's physics (the host's navFlight). Absent:
   * one built from `airStep` and `floor` (a fresh sliding normal each step, the floor under a point, a coast that
   * meets no walls).
   */
  flight?(): FlightBody;
  /** The server's fall-damage formula (ACE's when absent). */
  fall?: FallModel;
}

/** A planned jump: from the take-off along `dir`, charged `holdMs`, landing at `to`. */
export interface JumpSpec {
  from: NavPoint;
  to: NavPoint;
  /** Unit direction to face (agent global x east, y north). */
  dir: { x: number; y: number };
  power: number;
  /** How long to hold the jump key, ms (power × the charge time). */
  holdMs: number;
  /** A walking jump (shorter); the agent holds the hold-run key for it as RunAsDefaultMovement says (AgentApi.paceShift). */
  walk: boolean;
  /** Seconds in the air. */
  flight: number;
  /** Seconds from the launch until the landing's coast has stopped the body at `to` (flight when it never coasts). */
  settle?: number;
  /** Where the feet first came down (`to` is where the coast after it stops the body). */
  touch?: NavPoint;
  /** The fall damage the planner counts on for the landing (expectedFallDamage, before resistances). */
  damage: number;
}

/** ACE PhysicsGlobals.Gravity. */
export const GRAVITY = 9.8;
/** The fall-damage formula of the server the player is on (see the header). */
export interface FallModel {
  /** 'ace': ACE / ClassicACE; 'gdle': GDLE-family servers (the AC1999 server, GDL-Classic, GDLE). */
  server: 'ace' | 'gdle';
  /** The ratio's jump velocity, m/s: ACE's fixed 11.25434, or the player's own full-power jump (GDLE). */
  jumpVelocity: number;
  /** Damage per unit of overspeed ratio: ACE 87.293810, GDLE 40. */
  scale: number;
}
/** HandleFallingDamage's leeway, m/s (both families). */
const FALL_LEEWAY = 4.5;
/** ACE Player_Move.cs HandleFallingDamage (ClassicACE's is the same). */
export const ACE_FALL_MODEL: FallModel = Object.freeze({ server: 'ace', jumpVelocity: 11.25434, scale: 87.29381 });
/** The GetJumpHeight floor's velocity: sqrt(19.6 × 0.35), m/s (MovementSystem::GetJumpHeight). */
const GDLE_MIN_JUMP_VELOCITY = Math.sqrt(19.6 * 0.35);

/** GDLE's DoCollision for a player whose full-power jump leaves the ground at `fullJumpUp` m/s (InqJumpVelocity(1.0)). */
export function gdleFallModel(fullJumpUp: number): FallModel {
  return { server: 'gdle', jumpVelocity: Math.max(GDLE_MIN_JUMP_VELOCITY, fullJumpUp), scale: 40 };
}

/** The model for a server family, with the player's full-power jump velocity (used by GDLE only). */
export function fallModelFor(server: 'ace' | 'gdle', fullJumpUp: number): FallModel {
  return server === 'gdle' ? gdleFallModel(fullJumpUp) : ACE_FALL_MODEL;
}

/** The server's damage for landing at vertical speed `vz` (m/s, negative = down), before ACE's bludgeon resistance. */
export function fallDamage(vz: number, model: FallModel = ACE_FALL_MODEL): number {
  const ratio = -(model.jumpVelocity + vz + FALL_LEEWAY) / model.jumpVelocity;
  if (!(ratio > 0)) return 0;
  // GDLE: int damage = overSpeedRatio * 40.0 (truncated); ACE rounds only after the resistance.
  return model.server === 'gdle' ? Math.trunc(ratio * model.scale) : ratio * model.scale;
}

/**
 * How much faster than the flight's own landing speed the planner bills it, m/s. The server's
 * tick lands about 2% fast (the 1999 server: a max jump modelled at −5.76 landed at −5.89; the
 * 7.8 m drop modelled at −12.53 landed at −12.55), and GDLE bills ~7.6 health per m/s at jV 5.26.
 */
export const FALL_SPEED_MARGIN = 0.4;

/** The damage the planner counts on for a landing at `vz`: the server's at FALL_SPEED_MARGIN faster. */
export function expectedFallDamage(vz: number, model: FallModel = ACE_FALL_MODEL): number {
  return vz < 0 ? fallDamage(vz - FALL_SPEED_MARGIN, model) : 0;
}

/** The damage the planner counts on for stepping off a ledge `h` metres high (no upward speed). */
export function dropDamage(h: number, model: FallModel = ACE_FALL_MODEL): number {
  return expectedFallDamage(-Math.sqrt(2 * GRAVITY * Math.max(0, h)), model);
}

/**
 * The fall damage the agent will take on a planned drop or jump: at most half the health it has now,
 * with a quarter more for a bludgeon vulnerability (ACE's TakeDamage_Falling scales by the bludgeon
 * resistance). A landing never leaves it below 60% of the health it had: a full-health character
 * never risks more than 40% of it; a hurt one less.
 */
export function fallBudget(health: { current: number; max: number }): number {
  return Math.max(0, health.current * 0.5) / 1.25;
}

/** The highest ledge a step off costs (by the planner's estimate) no more than `budget` of fall damage. */
export function safeDropHeight(budget: number, model: FallModel = ACE_FALL_MODEL): number {
  // ACE: below ~12 m (12.66 m less the margin) a fall does no damage at all; GDLE: from 2.6 m to ~11 m by Jump and load.
  const speed = model.jumpVelocity + FALL_LEEWAY + (Math.max(0, budget) / model.scale) * model.jumpVelocity - FALL_SPEED_MARGIN;
  return speed > 0 ? (speed * speed) / (2 * GRAVITY) : 0;
}

/**
 * Where a flight ends: the body at rest after the landing's coast (x, y, z), the hardest landing on the way (vz, m/s;
 * a coast off a narrow landing falls and lands again), when it first touched down (`t`, `touch`) and when it stopped
 * (`settle`).
 */
export interface Landing extends NavPoint {
  vz: number;
  t: number;
  /** Where the feet first met a walkable. */
  touch: NavPoint;
  /** Seconds from the launch until the coast stopped. */
  settle: number;
}

/** The flight's time step: one physics quantum of the client at 60 frames a second (main.ts's usual frame). */
const FLIGHT_DT = 1 / 60;
/** Quanta of a flight between two looks at the planner's budget. */
const FLIGHT_SHARE = 8;

/** A flight body from a kit's point hooks (no host navFlight): airStep, floor, ceiling, the coast moved by airStep from the feet. */
function pointFlightBody(kit: Pick<JumpKit, 'floor' | 'airStep' | 'ceiling'>): FlightBody {
  return {
    air: (body, at, dt) => {
      const feet = body.baseY + body.offsetY;
      const arc = integrateAirborneStep(0, body.velocityY, dt, -GRAVITY);
      const to = kit.airStep({ x: at.x, y: at.y, z: feet }, body.velocityX * dt, body.velocityZ * dt);
      const top = arc.y > 0 ? kit.ceiling?.(to.x, to.y, feet, feet + arc.y) ?? null : null;
      const z = top ?? feet + arc.y;
      body.offsetY = z - body.baseY;
      body.velocityY = top === null ? arc.velocityY : 0;
      const out: FlownQuantum = { x: to.x, z: to.y, landedY: null, peakY: body.offsetY, walkedOn: false };
      const g = body.velocityY <= 0 ? kit.floor(to.x, to.y, feet) : null;
      if (g !== null && z <= g) {
        out.landedY = g;
        landBody(body, g, { x: 0, y: 1, z: 0 }, () => {});
      }
      return out;
    },
    coast: (from, v, dt) => {
      const q = coastQuantum({ x: v.x, z: v.y }, dt);
      const to = q.dx || q.dz ? kit.airStep(from, q.dx, q.dz) : from;
      return { x: to.x, y: to.y, v: q.velocity ? { x: q.velocity.x, y: q.velocity.z } : null };
    },
    ground: (_px, _py, x, y, feetZ) => kit.floor(x, y, feetZ),
    stepDown: PLAYER_STEP_DOWN_HEIGHT,
  };
}

/**
 * Fly the body from `from` (standing, feet at from.z) with launch velocity (vx, vy, vz), frame by frame in main.ts's
 * order (BUG.planner-live-jump-gap; tests/_harness/liveFrames.ts is the same order over real cells): the quantum in
 * the air the frame loop runs (flyBody); on the landing the jump's velocity kept as a coast (landingGroundVelocity)
 * that friction stops (calc_friction), the body falling again when the coast carries it off its floor. Returns where
 * it comes to rest, or null when it never does within `maxSeconds` or falls more than `maxFall` metres.
 */
export function simulateFlight(kit: Pick<JumpKit, 'floor' | 'airStep' | 'ceiling' | 'flight'>, from: NavPoint, vx: number, vy: number, vz: number, opts: { maxSeconds?: number; maxFall?: number } = {}): Landing | null {
  return runOut(flightSteps(kit, from, vx, vy, vz, opts));
}

/** Go on with a planning generator for about `budgetMs`: its answer once it ends, else null. */
export function runFor<T>(steps: Generator<void, T, void>, budgetMs: number, now: () => number): { value: T } | null {
  const t0 = now();
  for (;;) {
    const s = steps.next();
    if (s.done) return s;
    if (now() - t0 > budgetMs) return null;
  }
}

/** A planning generator's answer, all of it now. */
export function runOut<T>(steps: Generator<void, T, void>): T {
  for (;;) { const s = steps.next(); if (s.done) return s.value; }
}

/** simulateFlight, yielding every FLIGHT_SHARE quanta: one flight can take longer than a frame's share of planning. */
function* flightSteps(kit: Pick<JumpKit, 'floor' | 'airStep' | 'ceiling' | 'flight'>, from: NavPoint, vx: number, vy: number, vz: number, opts: { maxSeconds?: number; maxFall?: number } = {}): Generator<void, Landing | null, void> {
  const maxT = opts.maxSeconds ?? 6;
  const maxFall = opts.maxFall ?? 60;
  const flight = kit.flight ? kit.flight() : pointFlightBody(kit);
  const dt = FLIGHT_DT;
  let x = from.x, y = from.y, t = 0;
  const body: BodyMotion = {
    airborne: true, baseY: from.z, offsetY: 0, velocityX: vx, velocityY: vz, velocityZ: vy,
    groundVelocity: null, slope: initialSlopeContact(), prevFeetY: null,
  };
  let lastGround = from.z;
  let touch: NavPoint | null = null, touchT = 0, worst = 0;
  for (let n = 1; t < maxT; n++) {
    if (n % FLIGHT_SHARE === 0) yield;
    const px = x, py = y;
    t += dt;
    if (body.airborne) {
      const vy0 = body.velocityY;
      const f = flight.air(body, { x, y }, dt);
      x = f.x; y = f.z;
      if (f.landedY !== null) {
        lastGround = f.walkedOn ? flight.ground(px, py, x, y, f.landedY, f.landedY) ?? f.landedY : f.landedY;
        worst = Math.min(worst, vy0 - GRAVITY * dt);
        if (!touch) { touch = { x, y, z: lastGround }; touchT = t; }
      }
    } else if (body.groundVelocity) {
      const c = flight.coast({ x, y, z: lastGround }, { x: body.groundVelocity.x, y: body.groundVelocity.z }, dt);
      x = c.x; y = c.y;
      body.groundVelocity = c.v ? { x: c.v.x, z: c.v.y } : null;
      const g = heldGroundY(body, x, y) ?? flight.ground(px, py, x, y, lastGround, lastGround);
      if (g === null || losesContact(lastGround, g, flight.stepDown)) {
        // The coast carried the body off its floor: it falls from there with what it carried (losesContact).
        Object.assign(body, { airborne: true, baseY: lastGround, offsetY: 0, velocityX: (x - px) / dt, velocityY: 0, velocityZ: (y - py) / dt, groundVelocity: null });
      } else lastGround = g;
    }
    if (!body.airborne && !body.groundVelocity && touch) return { x, y, z: lastGround, vz: worst, t: touchT, touch, settle: t };
    if (body.airborne && from.z - (body.baseY + body.offsetY) > maxFall) return null;
  }
  return null;
}

/** How far round a landing it must not drop away (m): about the body's radius (0.48), so no part of it hangs over a drop. */
export const LANDING_MARGIN_M = 0.45;
/** A drop beside a landing deeper than this makes it an edge (m). */
const LANDING_EDGE_DROP_M = 1;

/**
 * Whether a landing spot holds the body: eight points LANDING_MARGIN_M out round it, none over a drop of
 * more than a metre. A landing on a pylon's lip or a ledge's rim slides
 * the body off (CTransition::edge_slide only holds it while it walks): the dam at 42.3N 78.35W, planned
 * as a 4.8 m drop, became a 28 m fall and 47 damage (2026-10-11).
 */
export function stableLanding(kit: Pick<JumpKit, 'floor'>, at: NavPoint): boolean {
  for (let k = 0; k < 8; k++) {
    const a = (k * Math.PI) / 4;
    const f = kit.floor(at.x + LANDING_MARGIN_M * Math.cos(a), at.y + LANDING_MARGIN_M * Math.sin(a), at.z + 0.5);
    // No floor at all there is a wall's footing or the world's edge, not a drop: only a floor found far below is.
    if (f !== null && f < at.z - LANDING_EDGE_DROP_M) return false;
  }
  return true;
}

/**
 * Whether the body first came down on its floor clear of the edge: its middle over that floor and no drop within
 * LANDING_MARGIN_M round it (stableLanding at the touchdown; BUG.planner-live-jump-gap). The live frame's ground is
 * the body's (getBodyFloorHeight: any floor under its sphere), so a jump that comes down a few tenths short of a far
 * lip lands on the lip's edge and the coast carries it on; that holds only by the width of the sphere at one frame
 * rate, so the walk never counts on it (the doll dungeon's 10 m rift: Arcanist's jumps touched down 0.46 m short of
 * the far lip, 0.37 m down its edge, or 0.27 m past it at full charge, then coasted 4 m onto the floor).
 */
export function touchdownOnFloor(kit: Pick<JumpKit, 'floor'>, l: Pick<Landing, 'touch'>): boolean {
  const f = kit.floor(l.touch.x, l.touch.y, l.touch.z + 0.5);
  return f !== null && Math.abs(f - l.touch.z) < 0.25 && stableLanding(kit, l.touch);
}

/** The charge powers tried, gentlest first. A press shorter than ~0.15 s can't fit the forward key in after the charge starts. */
const POWERS = [0.15, 0.3, 0.45, 0.6, 0.75, 0.9, 1];
/**
 * A jump must land the same way from this far (m) short of or past its take-off along the jump (BUG.planner-live-jump-gap):
 * the walk's body stands within about this of the planned spot when it jumps. Mountain Keep's 7.1 m leap planned for
 * Arcanist from (89.6, −64.5) came down on the far lip's edge from where her body really stood, and into the pit.
 */
const TAKEOFF_SLOP_M = 0.15;
/** A jump must land the same way when the key is held a frame or two longer or shorter. */
const POWER_SLOP = 0.05;

/**
 * The jumps from `from` facing `dir` that land somewhere new: walking jumps first, then
 * running ones, each from the gentlest charge up. Kept only when the landing deals at most
 * `maxDamage` and a slightly shorter or longer charge lands on the same floor. At most `max`.
 */
/** `accept`: a leg the caller may take, to `to` from `via` (the take-off, then the touchdown for the coast after it; navPlanner: none through a portal's or an NPC's disk); a refused one is no option, and the search goes on. */
export function jumpOptions(kit: JumpKit, from: NavPoint, dir: { x: number; y: number }, opts: JumpChoice): JumpSpec[] {
  return runOut(jumpOptionSteps(kit, from, dir, opts));
}

export interface JumpChoice { maxDamage: number; max?: number; minDistance?: number; accept?: (to: NavPoint, via: NavPoint) => boolean }

/** jumpOptions, yielding along and after every flight (the walk's search shares frames with rendering). */
export function* jumpOptionSteps(kit: JumpKit, from: NavPoint, dir: { x: number; y: number }, opts: JumpChoice): Generator<void, JumpSpec[], void> {
  const out: JumpSpec[] = [];
  const max = opts.max ?? 3;
  const minDistance = opts.minDistance ?? 0.6;
  const n = Math.hypot(dir.x, dir.y) || 1;
  const u = { x: dir.x / n, y: dir.y / n };
  const fly = function* (power: number, walk: boolean, shift = 0): Generator<void, Landing | null, void> {
    const l = kit.launch(power, walk);
    // A take-off shifted along the jump only as far as the body gets there (never into the wall it stands against).
    const moved = shift ? kit.airStep({ x: from.x, y: from.y, z: from.z + 0.05 }, u.x * shift, u.y * shift) : from;
    const at = { x: moved.x, y: moved.y, z: from.z };
    const to = yield* flightSteps(kit, at, u.x * l.forward, u.y * l.forward, l.up);
    yield;
    return to;
  };
  const ruledOut = (to: Landing | null): boolean =>
    // The flight itself must carry the body (a hop whose coast does the moving is a walk, for the walk's probe).
    !to || Math.hypot(to.touch.x - from.x, to.touch.y - from.y) < minDistance
    || (!!opts.accept && !(opts.accept(to.touch, from) && opts.accept(to, to.touch)))
    || expectedFallDamage(to.vz, kit.fall) > opts.maxDamage
    || !stableLanding(kit, to) || !touchdownOnFloor(kit, to);
  for (const walk of [true, false]) {
    let full: Landing | null | undefined;
    for (const power of POWERS) {
      let to: Landing | null;
      // (Flown already, to compare with: counted again, not flown again.)
      if (power === 1 && full !== undefined) { kit.launch(power, walk); to = full; } else to = yield* fly(power, walk);
      if (ruledOut(to) || !to) {
        // A battlement's or a parapet's top stops every charge alike: when a full one ends where this one did, so do those
        // between (Fort Tethana's tower roof spent 28 flights a step of its edge on one lip, two thirds of a search's).
        if (to && full === undefined) full = yield* fly(1, walk);
        if (to && full && Math.hypot(full.x - to.x, full.y - to.y) < 0.5 && Math.abs(full.z - to.z) < 0.5 && ruledOut(full)) break;
        continue;
      }
      const damage = expectedFallDamage(to.vz, kit.fall);
      if (out.some((o) => Math.hypot(o.to.x - to.x, o.to.y - to.y) < 1 && Math.abs(o.to.z - to.z) < 0.5)) continue;
      // ...and when the body takes off a little short of or past the planned spot (the walk stops within a step of it).
      const tries: Array<[number, number]> = [[power - POWER_SLOP, 0], [power + POWER_SLOP, 0], [power, -TAKEOFF_SLOP_M], [power, TAKEOFF_SLOP_M]];
      let steady = true;
      for (const [p, shift] of tries) {
        if (!(p > 0 && p <= 1)) continue;
        const o: Landing | null = yield* fly(p, walk, shift);
        steady = !!o && Math.abs(o.z - to.z) < 0.5 && Math.hypot(o.x - to.x, o.y - to.y) < 1.5 && expectedFallDamage(o.vz, kit.fall) <= opts.maxDamage;
        if (!steady) break;
      }
      if (!steady) continue;
      out.push({ from, to: { x: to.x, y: to.y, z: to.z }, dir: u, power, holdMs: Math.round(power * kit.chargeSeconds * 1000), walk, flight: to.t, settle: to.settle, touch: to.touch, damage });
      if (out.length >= max) return out;
    }
  }
  return out;
}

/**
 * Re-aim a planned jump from where the body really stands: the charge (same walk / run) whose landing
 * is nearest the planned one, on its floor. Null when none lands there (re-plan).
 */
export function reaimJump(kit: JumpKit, here: NavPoint, plan: JumpSpec, maxDamage: number): JumpSpec | null {
  return runOut(reaimSteps(kit, here, plan, maxDamage));
}

/** reaimJump, yielding along and after each of its 35 flights. */
export function* reaimSteps(kit: JumpKit, here: NavPoint, plan: JumpSpec, maxDamage: number): Generator<void, JumpSpec | null, void> {
  const dir = { x: plan.to.x - here.x, y: plan.to.y - here.y };
  const d = Math.hypot(dir.x, dir.y);
  if (d < 0.1) return null;
  const u = { x: dir.x / d, y: dir.y / d };
  const STEP = 0.025;
  const found: Array<{ spec: JumpSpec; err: number } | null> = [];
  for (let power = 0.15; power <= 1.0001; power += STEP) {
    const l = kit.launch(power, plan.walk);
    const to: Landing | null = yield* flightSteps(kit, here, u.x * l.forward, u.y * l.forward, l.up);
    yield;
    const err = to ? Math.hypot(to.x - plan.to.x, to.y - plan.to.y) : Infinity;
    if (!to || err >= 1.5 || Math.abs(to.z - plan.to.z) > 0.5 || expectedFallDamage(to.vz, kit.fall) > maxDamage || !stableLanding(kit, to) || !touchdownOnFloor(kit, to)) { found.push(null); continue; }
    found.push({ err, spec: { from: here, to: { x: to.x, y: to.y, z: to.z }, dir: u, power, holdMs: Math.round(power * kit.chargeSeconds * 1000), walk: plan.walk, flight: to.t, settle: to.settle, touch: to.touch, damage: expectedFallDamage(to.vz, kit.fall) } });
  }
  // A charge a frame or two off must get there too: beside a rail one charge clears it and the next is stopped by its
  // edge. One with no such neighbours only when there is nothing better.
  const slop = Math.round(POWER_SLOP / STEP);
  const steady = found.filter((f, k) => f && [k - slop, k + slop].every((n) => n < 0 || n >= found.length || found[n]));
  const best = (steady.length ? steady : found).reduce((a, b) => (b && (!a || b.err < a.err) ? b : a), null);
  return best?.spec ?? null;
}

/** Whether a planned jump is a drop (lands more than a step down) rather than a jump across or up. */
export const isDrop = (j: Pick<JumpSpec, 'from' | 'to'>): boolean => j.to.z < j.from.z - 1;
