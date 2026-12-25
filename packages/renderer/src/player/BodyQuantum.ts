/**
 * BUG.long-frame-landing-overshoot — the player's body, one physics quantum at a time.
 *
 * CPhysicsObj::update_object @ 0x00515d10 splits a long frame into MAX_QUANTUM pieces and runs all of
 * UpdateObjectInternal @ 0x005156b0 on each: the move, its transition, the contact and walkable decision
 * (SetPositionInternal: LeaveGround / HitGround) and MovementManager::UseTime. So a jump that comes down in one
 * quantum spends the next on the ground, under calc_friction @ 0x0050ee70.
 *
 * The frame loop used to split only the horizontal move and decide the contact once, after the last piece: with one
 * 400 ms frame across the touchdown the body flew on at full speed until the frame's end. Now every quantum is
 * settled before the next one moves. A frame with one quantum (0.2 s or less, PhysicsQuantum.ts) is exactly what it
 * was. Within one quantum a landing still keeps its whole horizontal move, as retail's does.
 */
import { advanceAirborneFrame, losesContact, type AirborneFrame, type AirborneSurroundings } from '../world/fallPhysics.js';
import { landingGroundVelocity, type GroundVelocity } from './LandingCoast.js';
import { bounceVelocity, initialSlopeContact, resolveSlopeContact, type SlopeContactState, type Vec3 } from './SteepSlide.js';

/** What is left to settle once every quantum has moved: the last one (empty when the frame ran none). */
export interface LastQuantum {
  steps: readonly number[];
  /** It is also the frame's first (one quantum, or none): the frame's input has not been acted on yet. */
  first: boolean;
}

/**
 * Move the body through the frame's quanta, settling each before the next one moves. The last is returned unsettled:
 * the frame loop has its own work (a server correction) between that move and its contact.
 */
export function runBodyQuanta(
  steps: readonly number[],
  move: (dt: number) => void,
  settle: (dt: number, first: boolean) => void,
): LastQuantum {
  const last = steps.length - 1;
  for (let i = 0; i <= last; i++) {
    move(steps[i]);
    if (i < last) settle(steps[i], i === 0);
  }
  return { steps: last > 0 ? steps.slice(last) : steps, first: last <= 0 };
}

/** The body's own motion state between quanta (three.js axes, metres and seconds). */
export interface BodyMotion {
  airborne: boolean;
  /** In the air the feet are at baseY + offsetY. */
  baseY: number;
  offsetY: number;
  velocityX: number;
  velocityY: number;
  velocityZ: number;
  /** The velocity left on a walkable after a landing (LandingCoast.ts). */
  groundVelocity: GroundVelocity | null;
  slope: SlopeContactState;
  /** The feet on the last quantum's solid ground, null when there was none (losesContact). */
  prevFeetY: number | null;
}

export interface ContactServices {
  inDungeon: boolean;
  /** The ground found under the body, null when none is. */
  foundY: number | null;
  /** The height it stands at (`foundY`, or the caller's fallback). */
  groundY: number;
  /** The quantum moved the body. */
  moved: boolean;
  stepDownHeight: number;
  /** The contact plane is a terrain face too steep to stand on. */
  unwalkable: () => boolean;
  /** get_leave_ground_velocity with no jump, for a body starting down a steep face. */
  slideVelocity: () => Vec3;
  /** LeaveGround's velocity for a body that walked off an edge (JumpLaunch.walkOffVelocity). */
  walkOffVelocity: (own: GroundVelocity | null) => { x: number; z: number };
  /** MovementManager::LeaveGround / HitGround: the animation's side. */
  leaveGround: () => void;
  hitGround: () => void;
}

/**
 * SetPositionInternal's contact decision for a body on the ground, after a quantum's move: a slide down a steep face
 * starts or ends, or the ground is gone and the body falls. Changes `body`; true when it walked off an edge.
 */
export function settleContact(body: BodyMotion, c: ContactServices): boolean {
  // RECON.transition-stepup-stepdown-port.a — SetPositionInternal's
  // OnWalkable decision for a body in contact: a terrain face with
  // Normal.Z < FloorZ starts (LeaveGround) or keeps the gravity slide, a
  // walkable ends it (HitGround), and three stationary slide transitions
  // stand it on validate_transition's level plane (StationaryStuck).
  const wasSlide = body.slope.velocity !== null;
  if (!body.airborne && !c.inDungeon && c.foundY !== null) {
    const slope = resolveSlopeContact(body.slope, c.unwalkable(), c.moved, c.slideVelocity);
    // BUG.remote-running-jump-snapback — the slide's velocity is the body's:
    // HitGround keeps it on the walkable (friction then stops it; a stuck
    // stop has none: handle_all_collisions zeroed it), LeaveGround replaces it.
    if (slope.event === 'hit' && body.slope.velocity && !slope.state.stuck) {
      body.groundVelocity = landingGroundVelocity(body.slope.velocity.x, body.slope.velocity.z);
    } else if (slope.event === 'leave') {
      body.groundVelocity = null;
    }
    body.slope = slope.state;
    if (slope.event === 'leave') c.leaveGround();
    else if (slope.event === 'hit') c.hitGround();
  } else if (body.slope.velocity && c.inDungeon) {
    body.slope = initialSlopeContact();
    c.hitGround();
  }

  // GAP.7 — walk-off falling. If the ground under the new position is
  // more than StepDownHeight below the feet, contact is lost: transition
  // to airborne from the ledge height instead of snapping down the cliff
  // face. Mirrors ACE keeping contact only when a walkable is found
  // within StepDownHeight below the sphere (Transition.cs:462 StepDown).
  // A slide is never a walk-off (RECON.transition-stepup-stepdown-port.a):
  // adjust_offset keeps its every step on the contact plane, so the body
  // keeps Contact however fast it descends — including the quantum it
  // reaches walkable ground.
  let walkedOff = false;
  if (!body.airborne && !wasSlide && losesContact(body.prevFeetY, c.foundY, c.stepDownHeight)) {
    walkedOff = true;
    body.airborne = true;
    body.baseY = body.prevFeetY as number;
    body.offsetY = 0;
    body.velocityY = 0; // fell, didn't jump — no upward velocity
    // BUG.walk-off-speed-by-frame-rate — LeaveGround's velocity is the commands', not what this frame moved: the
    // sequence moves the body a whole animation frame at a time, so 0.13 m in a 7 ms frame launched at 19 m/s.
    const off = c.walkOffVelocity(body.groundVelocity);
    body.velocityX = off.x;
    body.velocityZ = off.z;
    body.groundVelocity = null;
    c.leaveGround(); // CMotionInterp::LeaveGround: the link into Falling
  }
  // The last solid ground, for the next walk-off check;
  // teleports/corrections null this out to avoid false positives.
  body.prevFeetY = body.airborne || c.foundY === null ? null : c.groundY;
  return walkedOff;
}

/**
 * A quantum of the air: gravity, the ceiling, and the landing on `groundY`. `steps` is that quantum (empty in a frame
 * that ran none). On a landing the body keeps its horizontal velocity as `groundVelocity`, or slides off a face it
 * cannot stand on (`steepNormal`), which is no HitGround.
 */
export function settleAir(
  body: BodyMotion,
  steps: readonly number[],
  groundY: number,
  gravity: number,
  around: AirborneSurroundings,
  steepNormal: () => Vec3 | null,
  hitGround: () => void,
): AirborneFrame {
  const air = advanceAirborneFrame(body.baseY, body.offsetY, body.velocityY, steps, groundY, gravity, around);
  body.offsetY = air.offsetY;
  body.velocityY = air.velocityY;
  if (!air.landed) return air;
  // RECON.transition-stepup-stepdown-port.a — landing on a terrain
  // face it cannot stand on keeps the body off a walkable: contact
  // without OnWalkable (no HitGround, Falling holds), its velocity
  // bounced off the face (handle_all_collisions), and the slide
  // carries it down.
  const steep = steepNormal();
  body.slope = steep
    ? { ...initialSlopeContact(), velocity: bounceVelocity({ x: body.velocityX, y: air.impactVelocityY, z: body.velocityZ }, steep) }
    : initialSlopeContact();
  // BUG.remote-running-jump-snapback — HitGround keeps the horizontal
  // velocity (CMotionInterp::HitGround @ 00528ac0 sets none); friction
  // takes it away over the next ~second (LandingCoast.ts). Onto a face
  // it cannot stand on, the slide carries it instead.
  body.groundVelocity = steep ? null : landingGroundVelocity(body.velocityX, body.velocityZ);
  body.offsetY = 0;
  body.velocityX = 0;
  body.velocityY = 0;
  body.velocityZ = 0;
  body.airborne = false;
  // BUG.invented-landing-dust-footstep — retail landing makes no
  // client-side dust or thud: CPhysicsObj::set_on_walkable @ 00511310
  // → MovementManager::HitGround → CMotionInterp::HitGround
  // @ 00528ac0 only drops the link animations and re-applies the
  // current motion; any landing sound/particle would be a hook of
  // the resulting animation (the human motion table 0x09000001's
  // Falling → Ready links carry none, and its sound table 0x20000001
  // has no Footstep entries).
  if (!steep) hitGround();
  return air;
}
