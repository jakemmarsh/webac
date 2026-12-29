/**
 * The physics object of ANOTHER object — how the retail client moves
 * everything it did not create itself between server updates. AC world axes
 * (x east, y north, z up; landblock-global metres), headings in degrees.
 *
 * DECOMP.position-interpolation — a received position goes through
 * `SmartBox::HandleReceivedPosition @ 00453fd0`: a position whose
 * POSITION_TS is not newer than the object's is stale and dropped; one whose
 * TELEPORT_TS is older is dropped too. `CPhysicsObj::MoveOrTeleport
 * @ 00516330` then snaps it (a newer teleport stamp, or no cell yet), or —
 * for a position with contact — hands it to the InterpolationManager when
 * the object is within MAX_PHYSICS_DISTANCE (96 m) of the player, else snaps
 * it; a position without contact changes nothing (the object is flying on
 * its own velocity).
 *
 * `InterpolationManager` (InterpolateTo @ 00555b20, adjust_offset
 * @ 00555d30, NodeCompleted @ 005559a0, UseTime @ 00555f20): a queue of
 * target positions; each frame the object's offset is REPLACED by the move
 * toward the head node, capped at 2 × the motion interpreter's adjusted max
 * speed (7.5 m/s without one); a node reached within 0.05 m completes; a
 * node the object fails to approach at 30 % of that speed for 5 frames
 * fails, and after 4 failures (or a target farther than the blip distance —
 * 100 m outdoors, 20 m indoors) it blips (snaps) there.
 *
 * DECOMP.remote-motion-no-displacement — `CPhysicsObj::UpdatePositionInternal
 * @ 00512c30`: the sequence's offset (root pos-frames + velocity / omega,
 * see AnimationPlayer.update) is taken only while the object stands on
 * something walkable (its origin is dropped in the air, scaled by the
 * object's scale on the ground), the PositionManager adjusts it
 * (interpolation, then sticky), it is combined onto the position, and
 * `UpdatePhysicsInternal @ 00510700` adds the object's own velocity
 * (gravity, friction, omega).
 *
 * DECOMP.remote-constraint — after each position MoveOrTeleport takes,
 * HandleReceivedPosition constrains the object to where it stands
 * (ConstraintManager): its own motion carries it 10 m (5 indoors), then
 * fades to nothing by 50 m (20) until the next position.
 *
 * DECOMP.remote-vector-update — `SmartBox::DoVectorUpdate @ 004521c0`: a
 * VectorUpdate newer than the object's VECTOR_TS sets its velocity
 * (`set_velocity @ 005113f0`, clamped to max_velocity 50) and omega on ANY
 * object — a peer's jump, a knockback.
 *
 * BUG.remote-creature-obstacle-collision — a move of the object's own motion
 * (sequence, velocity, sticky) runs through the static world's transition
 * (the `transition` hook, world/RemoteTransition.ts) when it has one: walls,
 * buildings, rocks, trees, other creatures stop or slide it, and it climbs
 * stairs and ramps on the ground the step down finds. In the air each quantum
 * runs through the `flight` hook, the player's own airborne transition
 * (BUG.airborne-hand-made-collision). Without one (no
 * spheres, beyond 96 m, a world we hold no collision for) an object on the
 * ground outdoors follows the terrain height under it, and an airborne one
 * lands on the terrain (outdoors) or back at the height it last stood at
 * (indoors) — the stand-in for `transition()`'s contact test. The one
 * exception is a non-Static Gravity object entering the world over a
 * surface (BUG.gravity-item-placed-midair, `enterWorld`): it falls onto
 * the collision world's surface beneath it (env.landingZ).
 */
import {
  combineFrame, identityFrame, quatMultiply, quatNormalized, rotateVector,
  type SequenceFrame, type SeqQuat, type SeqV3,
} from '../animation/SequenceFrame.js';
import { landingGroundVelocity } from '../player/LandingCoast.js';
import { bodyPlaced, type AirState, type SlideState } from '../player/OutdoorMovement.js';
import { airInContact, airVelocityAfter } from './AirTransition.js';
import type { RemoteFlightResult } from './RemoteTransition.js';
import { headingFromTo, headingOfQuat, quatForHeading } from './Heading.js';
import { cylinderDistance } from '../controllers/MoveToManager.js';
import { PhysicsState } from '@ac/shared';
import { MIN_QUANTUM, MAX_QUANTUM, HUGE_QUANTUM } from './MissilePhysics.js';
import { StepSmoother, type StepVector } from '../animation/StepSmoother.js';

/** How the object's sequence stepped this frame (AnimationPlayer.takeSteps / stepPhase / nodeEpoch). */
export interface SequenceStepInfo { steps: number; phase: number | null; epoch?: number }

/** A heading angle (radians, counter-clockwise about +z) for the draw lag. */
function yawOf(q: SeqQuat): number {
  const f = rotateVector(q, { x: 0, y: 1, z: 0 });
  return Math.atan2(f.y, f.x);
}
function wrapAngle(a: number): number {
  return a - 2 * Math.PI * Math.round(a / (2 * Math.PI));
}

/** `F_EPSILON`. */
export const F_EPSILON = 0.0002;
/** `DESIRED_DISTANCE`. */
export const DESIRED_DISTANCE = 0.05;
/** `MAX_INTERPOLATED_VELOCITY` (m/s) — the cap when there is no motion interpreter. */
export const MAX_INTERPOLATED_VELOCITY = 7.5;
/** `MAX_INTERPOLATED_VELOCITY_MOD`. */
export const MAX_INTERPOLATED_VELOCITY_MOD = 2;
/** `CREATURE_FAILED_INTERPOLATION_PERCENTAGE`. */
export const CREATURE_FAILED_INTERPOLATION_PERCENTAGE = 0.3;
/** `MIN_DISTANCE_TO_REACH_POSITION`. */
export const MIN_DISTANCE_TO_REACH_POSITION = 0.2;
/** `BIG_DISTANCE`. */
export const BIG_DISTANCE = 999999;
/** `CREATURE_OUTSIDE_BLIP_DISTANCE` / `CREATURE_INSIDE_BLIP_DISTANCE` (m). */
export const CREATURE_OUTSIDE_BLIP_DISTANCE = 100;
export const CREATURE_INSIDE_BLIP_DISTANCE = 20;
/**
 * `CREATURE_{OUTSIDE,INSIDE}_CONSTRAINT_DISTANCE_{START,MAX}` (m) —
 * `CPhysicsObj::GetStartConstraintDistance @ 0050ebc0` /
 * `GetMaxConstraintDistance @ 0050ec10` for an object other than the player.
 */
export const CREATURE_OUTSIDE_CONSTRAINT_DISTANCE_START = 10;
export const CREATURE_OUTSIDE_CONSTRAINT_DISTANCE_MAX = 50;
export const CREATURE_INSIDE_CONSTRAINT_DISTANCE_START = 5;
export const CREATURE_INSIDE_CONSTRAINT_DISTANCE_MAX = 20;
/** `MAX_PHYSICS_DISTANCE` (m): farther than this from the player, a position snaps. */
export const MAX_PHYSICS_DISTANCE = 96;
/** `STICKY_RADIUS` (m) / `STICKY_TIMEOUT` (s). */
export const STICKY_RADIUS = 0.3;
export const STICKY_TIMEOUT = 1;
/** `MAX_VELOCITY_MOD` / `MAX_VELOCITY` (StickyManager's speed). */
export const STICKY_MAX_VELOCITY_MOD = 5;
export const STICKY_MAX_VELOCITY = 15;
/** `max_velocity` / `small_velocity` (CPhysicsObj). */
export const MAX_OBJECT_VELOCITY = 50;
export const SMALL_VELOCITY = 0.25;
/** `PhysicsGlobals::gravity`. */
export const GRAVITY = -9.8;
/** `DEFAULT_FRICTION`. */
export const DEFAULT_FRICTION = 0.95;
/** The interpolation queue holds at most this many nodes (InterpolateTo drops the oldest at 20). */
const MAX_QUEUE = 20;
/** InterpolationManager's node-fail count that triggers the blip. */
const NODE_FAIL_BLIP = 4;

/**
 * `PhysicsGlobals::floor_z` — the least contact-plane Normal.Z an object can stand on (cos 48.4°;
 * ACE PhysicsGlobals.FloorZ, TerrainCollision.ACE_FLOOR_Z).
 */
export const FLOOR_Z = 0.66417414618662751;
/** COLLISIONINFO::frames_stationary_fall: the third stationary slide stands the body (validate_transition). */
const STATIONARY_STUCK_FRAMES = 3;

/** PhysicsState `Sledding` (0x800000) — calc_acceleration / calc_friction's sled branch. */
const SLEDDING = 0x800000;

export interface PhysPosition {
  /** Full cell id (0xXXYYcccc). */
  cell: number;
  pos: SeqV3;
  orient: SeqQuat;
}

/** Wraparound-aware ushort "newer" (`CPhysicsObj::newer_event`'s comparison): equal is not newer. */
export function newerStamp(incoming: number, stored: number): boolean {
  const diff = (incoming - stored) & 0xffff;
  return diff > 0 && diff < 0x8000;
}

function dist3(a: SeqV3, b: SeqV3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function isOutdoorCell(cell: number): boolean {
  return (cell & 0xffff) < 0x100;
}

/** What InterpolationManager / StickyManager need from their object. */
export interface PositionHost {
  position(): PhysPosition;
  /** `CPhysicsObj::SetPositionSimple` — snap. */
  setPositionSimple(p: PhysPosition): void;
  /** `CPhysicsObj::set_heading(h, 1)`. */
  setHeading(heading: number): void;
  /** transient_state & Contact. */
  hasContact(): boolean;
  /** `CMotionInterp::get_adjusted_max_speed` (0 = no motion interpreter). */
  adjustedMaxSpeed(): number;
  /** `CMotionInterp::get_max_speed` (0 = no motion interpreter). */
  maxSpeed(): number;
  /** `CPhysicsObj::GetRadius`. */
  radius(): number;
  /** The sticky target's current position (null = gone). */
  stickyTargetPosition(id: number): SeqV3 | null;
  /** `CPhysicsObj::cancel_moveto` (a sticky object that loses its target). */
  cancelMoveTo(): void;
  /** `CPhysicsObj::get_sticky_object_id` (0 = none). */
  stickyObjectId(): number;
}

type InterpNode = { kind: 'position'; p: PhysPosition };

/** `InterpolationManager` (retail @ 005558d0…). */
export class InterpolationManager {
  queue: InterpNode[] = [];
  keepHeading = false;
  frameCounter = 0;
  originalDistance = BIG_DISTANCE;
  progressQuantum = 0;
  nodeFailCounter = 0;
  blipTo: PhysPosition | null = null;

  constructor(private host: PositionHost) {}

  isInterpolating(): boolean {
    return this.queue.length > 0;
  }

  stopInterpolating(): void {
    this.queue.length = 0;
    this.frameCounter = 0;
    this.progressQuantum = 0;
    this.nodeFailCounter = 0;
    this.originalDistance = BIG_DISTANCE;
  }

  private node(p: PhysPosition): InterpNode {
    const n: InterpNode = { kind: 'position', p: { cell: p.cell, pos: { ...p.pos }, orient: { ...p.orient } } };
    if (this.keepHeading) n.p.orient = quatForHeading(headingOfQuat(this.host.position().orient));
    return n;
  }

  /** `InterpolateTo @ 00555b20`. */
  interpolateTo(p: PhysPosition, keepHeading: boolean): void {
    const tail = this.queue[this.queue.length - 1];
    const cur = this.host.position();
    const from = tail ? tail.p.pos : cur.pos;
    const blip = isOutdoorCell(cur.cell) ? CREATURE_OUTSIDE_BLIP_DISTANCE : CREATURE_INSIDE_BLIP_DISTANCE;
    if (dist3(from, p.pos) > blip) {
      this.queue.push(this.node(p));
      this.nodeFailCounter = NODE_FAIL_BLIP;
      return;
    }
    if (dist3(cur.pos, p.pos) <= DESIRED_DISTANCE) {
      if (!keepHeading) this.host.setHeading(headingOfQuat(p.orient));
      this.stopInterpolating();
      return;
    }
    while (this.queue.length > 0 && dist3(this.queue[this.queue.length - 1].p.pos, p.pos) < DESIRED_DISTANCE) this.queue.pop();
    while (this.queue.length >= MAX_QUEUE) this.queue.shift();
    this.keepHeading = keepHeading;
    this.queue.push(this.node(p));
  }

  /** `NodeCompleted @ 005559a0`. */
  private nodeCompleted(success: boolean): void {
    this.frameCounter = 0;
    this.progressQuantum = 0;
    const head = this.queue.shift();
    const next = this.queue[0];
    if (!next) {
      this.originalDistance = BIG_DISTANCE;
      if (success) { this.stopInterpolating(); return; }
    } else {
      this.originalDistance = dist3(this.host.position().pos, next.p.pos);
      return;
    }
    if (head) this.blipTo = head.p;
  }

  /**
   * `adjust_offset @ 00555d30`: replace `offset` with the move toward the
   * head node. Returns true when it did.
   */
  adjustOffset(offset: SequenceFrame, quantum: number): boolean {
    const head = this.queue[0];
    if (!head || !this.host.hasContact()) return false;
    const cur = this.host.position();
    const d = dist3(cur.pos, head.p.pos);
    if (d < DESIRED_DISTANCE) { this.nodeCompleted(true); return false; }
    let speed = this.host.adjustedMaxSpeed() * MAX_INTERPOLATED_VELOCITY_MOD;
    if (speed < F_EPSILON) speed = MAX_INTERPOLATED_VELOCITY;
    this.frameCounter++;
    this.progressQuantum += quantum;
    if (this.frameCounter > 4) {
      const progress = this.originalDistance - d;
      if (this.host.stickyObjectId() === 0
        && (progress < F_EPSILON || (progress / this.progressQuantum) / speed < CREATURE_FAILED_INTERPOLATION_PERCENTAGE)) {
        if (d >= MIN_DISTANCE_TO_REACH_POSITION) {
          this.nodeFailCounter++;
          this.nodeCompleted(false);
        } else {
          this.nodeCompleted(true);
        }
        return false;
      }
      this.frameCounter = 0;
      this.progressQuantum = 0;
      this.originalDistance = d;
    }
    // Position::subtract2: the target in the object's local frame.
    const conj = { w: cur.orient.w, x: -cur.orient.x, y: -cur.orient.y, z: -cur.orient.z };
    const local = rotateVector(conj, { x: head.p.pos.x - cur.pos.x, y: head.p.pos.y - cur.pos.y, z: head.p.pos.z - cur.pos.z });
    let rot = quatNormalized(quatMultiply(conj, head.p.orient));
    const mag = Math.hypot(local.x, local.y, local.z);
    if (mag <= DESIRED_DISTANCE) this.nodeCompleted(true);
    const step = speed * quantum;
    const k = mag > step ? step / mag : 1;
    if (this.keepHeading) rot = { w: 1, x: 0, y: 0, z: 0 };
    offset.origin = { x: local.x * k, y: local.y * k, z: local.z * k };
    offset.orientation = rot;
    return true;
  }

  /** `UseTime @ 00555f20`: blip after too many failures. */
  useTime(): void {
    if (this.nodeFailCounter < NODE_FAIL_BLIP) {
      if (this.queue.length > 0 || this.nodeFailCounter < 1) return;
    }
    const tail = this.queue[this.queue.length - 1];
    const target = tail ? tail.p : this.blipTo;
    if (target) this.host.setPositionSimple(target);
    this.stopInterpolating();
  }
}

/**
 * What differs between the eras' StickyManagers. End of retail (the classic eras run the same client): 1 s, the
 * object's max speed × 5, a flat cylinder distance (cylinder_distance_no_z @ 005a98b0). AC1999: 5 s (StickTo
 * @ 0x4a50a0), 20 m/s whatever its run rate, the height-aware cylinder_distance (adjust_offset @ 0x4a5160).
 */
export interface StickyRules {
  timeoutS: number;
  /** m/s; null: get_max_speed × STICKY_MAX_VELOCITY_MOD. */
  flatSpeed: number | null;
  heightAware: boolean;
}
export const RETAIL_STICKY: StickyRules = Object.freeze({ timeoutS: STICKY_TIMEOUT, flatSpeed: null, heightAware: false });

/** What the StickyManager needs of its object. */
export type StickyHost = Pick<PositionHost, 'position' | 'maxSpeed' | 'radius' | 'stickyTargetPosition' | 'cancelMoveTo'> & { height?(): number };

/** `StickyManager` (retail @ 00555400…): hold within STICKY_RADIUS of a target for STICKY_TIMEOUT. */
export class StickyManager {
  private targetHeight = 0;
  targetId = 0;
  targetRadius = 0;
  initialized = false;
  timeout = 0;
  targetPosition: SeqV3 | null = null;

  constructor(private host: StickyHost, private rules: () => StickyRules = () => RETAIL_STICKY) {}

  /** `StickTo @ 00555710`. */
  stickTo(id: number, radius: number, now: number, height = 0): void {
    this.targetHeight = height;
    if (this.targetId) this.unStick();
    this.targetId = id;
    this.targetRadius = radius;
    this.initialized = false;
    this.timeout = now + this.rules().timeoutS;
  }

  /** `UnStick @ 00555400`. */
  unStick(): void {
    if (!this.targetId) return;
    this.targetId = 0;
    this.initialized = false;
    this.host.cancelMoveTo();
  }

  /** `HandleUpdateTarget @ 00555780`. */
  updateTarget(): void {
    if (!this.targetId) return;
    const p = this.host.stickyTargetPosition(this.targetId);
    if (p) { this.initialized = true; this.targetPosition = p; } else this.unStick();
  }

  /** `UseTime @ 00555610`. */
  useTime(now: number): void {
    if (this.targetId && this.timeout < now) this.unStick();
  }

  /** `adjust_offset @ 00555430`: step toward the target's cylinder (no z) and face it. */
  adjustOffset(offset: SequenceFrame, quantum: number): boolean {
    if (!this.targetId || !this.initialized || !this.targetPosition) return false;
    const cur = this.host.position();
    const t = this.host.stickyTargetPosition(this.targetId) ?? this.targetPosition;
    const conj = { w: cur.orient.w, x: -cur.orient.x, y: -cur.orient.y, z: -cur.orient.z };
    const local = rotateVector(conj, { x: t.x - cur.pos.x, y: t.y - cur.pos.y, z: t.z - cur.pos.z });
    local.z = 0;
    const flat = Math.hypot(t.x - cur.pos.x, t.y - cur.pos.y);
    const rules = this.rules();
    const dist = (rules.heightAware
      ? cylinderDistance(this.host.radius(), this.host.height?.() ?? 0, cur.pos, this.targetRadius, this.targetHeight, t)
      : flat - (this.host.radius() + this.targetRadius)) - STICKY_RADIUS;
    const l = Math.hypot(local.x, local.y);
    const dir = l < F_EPSILON ? { x: 0, y: 0 } : { x: local.x / l, y: local.y / l };
    let speed = rules.flatSpeed ?? this.host.maxSpeed() * STICKY_MAX_VELOCITY_MOD;
    if (speed < F_EPSILON) speed = STICKY_MAX_VELOCITY;
    const step = speed * quantum;
    const move = Math.abs(dist) <= step ? dist : step;
    offset.origin = { x: dir.x * move, y: dir.y * move, z: 0 };
    let h = headingFromTo(cur.pos, t) - headingOfQuat(cur.orient);
    if (Math.abs(h) < F_EPSILON) h = 0;
    if (h < -F_EPSILON) h += 360;
    offset.orientation = quatForHeading(h);
    return true;
  }
}

/**
 * `ConstraintManager` (retail @ 00556090…). `SmartBox::HandleReceivedPosition
 * @ 00453fd0` constrains a remote object to where it stands each time
 * MoveOrTeleport takes a position (`ConstrainTo(obj, &obj->m_position,
 * start, max)`); from then on every frame's offset adds its length to
 * `constraintPosOffset`, and while the object has contact an offset past
 * `start` metres is scaled down linearly to nothing at `max` metres. An
 * object whose updates stop (lost behind a wall, its stop late) runs on its
 * motion for 10 m outdoors, then slows to a halt by 50 m — instead of
 * running away forever.
 */
export class ConstraintManager {
  isConstrained = false;
  constraintPosOffset = 0;
  constraintDistanceStart = 0;
  constraintDistanceMax = 0;

  constructor(private host: { hasContact(): boolean }) {}

  /** `ConstrainTo @ 00556240` — `distance` = Position::distance(constraint pos, the object's position). */
  constrainTo(distance: number, start: number, max: number): void {
    this.isConstrained = true;
    this.constraintDistanceStart = start;
    this.constraintDistanceMax = max;
    this.constraintPosOffset = distance;
  }

  /** `UnConstrain @ 005560c0`. */
  unConstrain(): void {
    this.isConstrained = false;
  }

  /** `IsFullyConstrained @ 005560d0`: past 90 % of the max distance. */
  isFullyConstrained(): boolean {
    return this.constraintDistanceMax * 0.9 < this.constraintPosOffset;
  }

  /** `adjust_offset @ 00556180`. */
  adjustOffset(offset: SequenceFrame): void {
    if (!this.isConstrained) return;
    if (this.host.hasContact()) {
      if (this.constraintPosOffset < this.constraintDistanceMax) {
        if (this.constraintPosOffset > this.constraintDistanceStart) {
          const k = (this.constraintDistanceMax - this.constraintPosOffset) / (this.constraintDistanceMax - this.constraintDistanceStart);
          offset.origin = { x: offset.origin.x * k, y: offset.origin.y * k, z: offset.origin.z * k };
        }
      } else {
        offset.origin = { x: 0, y: 0, z: 0 };
      }
    }
    this.constraintPosOffset += Math.hypot(offset.origin.x, offset.origin.y, offset.origin.z);
  }
}

/** What a remote object's transition did with its move (world/RemoteTransition.ts RemoteMoveResult). */
export interface RemoteTransitionResult {
  x: number;
  y: number;
  /** The ground under it (AC z), or null when not asked / none found. */
  groundZ: number | null;
  /** That ground is the terrain itself. */
  onTerrain: boolean;
  /** The move was stopped or turned. */
  blocked: boolean;
  /** Nothing to stand on within the step down: `groundZ` is a floor further below (RemoteMoveResult.offEdge). */
  offEdge?: boolean;
}

/** What the object's physics reads from its surroundings. */
export interface RemotePhysicsEnv {
  /** AC ground height (z) under (x, y) outdoors, or null (no terrain there / unknown). */
  terrainHeight(x: number, y: number): number | null;
  /**
   * Where an object placed at (x, y, z) in `cell` with these spheres
   * (offsets from its origin, rotated and scaled) comes to rest falling
   * straight down through the collision world that holds the cell — its
   * origin z (z itself = it stays). Null = that cell's collision is not
   * resident yet (outdoorGround.objectLandingZ).
   */
  landingZ?(cell: number, x: number, y: number, z: number, spheres: readonly { x: number; y: number; z: number; radius: number }[]): number | null;
  /**
   * The landscape's registered env cell (a building's room, the ramp under
   * a statue) holding a body whose feet are at (x, y, z), 0 for none (it is
   * on a land cell), for one that was in `fromCell` at `from` a frame ago and
   * whose last server position named `serverCell`: from a land cell only a room
   * it can have entered through a building's portals (DungeonCollision.
   * remoteBodyCell). Absent = no cells known: the cell changes only with the
   * server's positions.
   */
  surfaceCellAt?(x: number, y: number, z: number, fromCell: number, from: SeqV3, serverCell: number): number;
  /** The resident dungeon's env cell holding a body whose feet are at (x, y, z), `from` first; 0 = none, or `from` is not that dungeon's. */
  dungeonCellAt?(x: number, y: number, z: number, from: number): number;
  /** Whether the landscape's collision holds env cell `cell` (surfaceCellAt can answer for a body in it). */
  holdsSurfaceCell?(cell: number): boolean;
  /** The walkable of the landscape's collision under (x, y) nearest feet height z, or null. */
  surfaceFloorZ?(x: number, y: number, z: number): number | null;
  /**
   * The unit normal (AC axes, z up) of the terrain triangle under AC global (x, y), or null when the
   * landblock's heights are not loaded: the contact plane of a body on the land (BUG.ac1999-monster-jitter).
   */
  terrainNormal?(x: number, y: number): SeqV3 | null;
}

/** The land cell (0xXXYY00NN, NN = 1 + 8·column + row) holding AC global (x, y). */
export function landCellAt(x: number, y: number): number {
  const bx = Math.min(0xff, Math.max(0, Math.floor(x / 192)));
  const by = Math.min(0xff, Math.max(0, Math.floor(y / 192)));
  const cx = Math.min(7, Math.max(0, Math.floor((x - bx * 192) / 24)));
  const cy = Math.min(7, Math.max(0, Math.floor((y - by * 192) / 24)));
  return ((bx << 24) | (by << 16) | (cx * 8 + cy + 1)) >>> 0;
}

/** One of the object's physics spheres (Setup `Spheres`, object-local, unscaled). */
export interface PlacementSphere {
  origin: SeqV3;
  radius: number;
}

/** What `CPhysicsObj::enter_world`'s placement reads from the object's Setup. */
export interface PlacementShape {
  /** CPartArray::GetSphere — the Setup's spheres (not its cylspheres). */
  spheres: readonly PlacementSphere[];
  /** Setup StepDownHeight (× the object's scale.z = object_info.step_down_height). */
  stepDownHeight: number;
}

/**
 * How far `CTransition::find_placement_position @ 0050c170` steps a placed
 * object down looking for a contact plane: the object's step-down height,
 * cut to half its sphere radius for a one-sphere object whose diameter is
 * under it; a height over the sphere's diameter is tried as two halves.
 */
export function placementStepDownReach(numSphere: number, radius: number, stepDownHeight: number): number {
  let h = stepDownHeight;
  if (numSphere < 2 && radius * 2 < h) h = radius * 0.5;
  return h <= radius * 2 ? h : h * 0.5;
}

/** How long an object waits for its Setup / cell collision before its placement is given up (s). */
const PLACEMENT_WAIT_LIMIT = 10;

/** Receiving a position (the PositionPack fields HandleReceivedPosition uses). */
export interface ReceivedPosition extends PhysPosition {
  contact: boolean;
  positionTs?: number;
  teleportTs?: number;
}

/** The per-object update timestamps (`update_times`) this object tracks. */
export interface PhysicsStamps {
  position?: number;
  teleport?: number;
  vector?: number;
}

/**
 * A remote object's CPhysicsObj. `host` is the rest of the object (its motion
 * interpreter, MoveToManager and target lookups).
 */
export class RemotePhysicsObject implements PositionHost {
  cell: number;
  /**
   * BUG.hill-over-room-falls-in — the cell the body itself is in: `cell` names the newest server position's as soon as
   * it comes (MoveOrTeleport), while the body still walks there. Its next cell is found from this one (surfaceCellAt).
   */
  bodyCell: number;
  /** The cell the last server position named. */
  private serverCell: number;
  pos: SeqV3;
  orient: SeqQuat;
  velocity: SeqV3 = { x: 0, y: 0, z: 0 };
  omega: SeqV3 = { x: 0, y: 0, z: 0 };
  acceleration: SeqV3 = { x: 0, y: 0, z: 0 };
  state: number;
  scale = 1;
  friction = DEFAULT_FRICTION;
  contact = true;
  onWalkable = true;
  /** The height the object last stood at (the indoor landing floor). */
  groundZ: number;
  /**
   * BUG.gravity-item-placed-midair — the object's world-entry placement
   * still to resolve (`enterWorld`): its Setup shape provider, and the
   * time it started waiting.
   */
  private placement: { shape: () => PlacementShape | null; since: number | null } | null = null;
  /**
   * Set by a placement that found no contact: the origin z the object's
   * fall ends at (env.landingZ — its spheres on the desk top or floor).
   */
  private settle: { landZ: number } | null = null;
  /** What the body carries from one quantum in the air to the next (BodyQuantum.BodyMotion.air); null = nothing. */
  private air: AirState | null = null;
  /** Where (z) and when (update's `now`, s) the body last walked off an edge by itself; telemetry only (attacker_far fellM). */
  leftEdge: { z: number; at: number } | null = null;
  /**
   * `CPartArray::GetNumSphere` — the Setup's sphere count (0 also for an object with no part array:
   * its Setup cannot load); null until the object's parts are built. See `update`.
   */
  numSphere: number | null = null;
  /** Elapsed time not yet stepped by the physics (under MIN_QUANTUM). */
  private physicsCarry = 0;
  /**
   * BUG.ac1999-monster-jitter — the steep terrain face the body is in contact with but cannot stand on
   * (Normal.Z < FLOOR_Z), null on a walkable: it slides down it (see `update`).
   */
  private slidePlane: SeqV3 | null = null;
  /** Consecutive slide frames that went nowhere (frames_stationary_fall). */
  private slideStationary = 0;
  /** CPhysicsObj::sliding_normal between its transitions; none after it is put somewhere (setPositionSimple). */
  readonly slide: SlideState = { slidingNormal: null };
  /**
   * MOVE.chunked-motion-judder — the object moves in whole steps (its
   * sequence's animation frames, its velocity's MIN_QUANTUM updates); these
   * place the DRAWN object between them (drawPosition / drawOrientation).
   * `pos` / `orient` stay the simulated position.
   */
  private readonly sequenceDraw = new StepSmoother();
  private readonly quantumDraw = new StepSmoother();
  /** The time the last physics update consumed — the length of the quantum interval being drawn across. */
  private lastQuantum = MIN_QUANTUM;
  /** Placed in a cell yet (`CPhysicsObj::cell`) — false until a first position arrives. */
  inCell: boolean;
  stamps: PhysicsStamps;
  readonly interp: InterpolationManager;
  readonly sticky: StickyManager;
  readonly constraint: ConstraintManager;

  /**
   * BUG.remote-creature-obstacle-collision — the object's transition for a move of its own motion
   * from where it stands to AC (x, y) (ServerObjectManager wires world/RemoteTransition.ts); null =
   * no collision (no spheres, out of range, no collision world). Returns null when not run.
   */
  transition: ((to: { x: number; y: number }, opts: { wantGround: boolean }) => RemoteTransitionResult | null) | null = null;

  /** One quantum in the air from the feet at `from` by `offset` (world/RemoteTransition.ts remoteFlight); null as `transition`. */
  flight: ((from: SeqV3, offset: SeqV3, air: AirState | null) => RemoteFlightResult | null) | null = null;

  /** Hooks into the rest of the object. */
  motion: {
    adjustedMaxSpeed(): number;
    maxSpeed(): number;
    radius(): number;
    height?(): number;
    /** The era's StickyManager figures; absent: retail's. */
    stickyRules?(): StickyRules;
    isMovingTo(): boolean;
    cancelMoveTo(): void;
    /** `MovementManager::HitGround` — the object landed on something walkable. */
    hitGround(): void;
    /** `MovementManager::LeaveGround` — the object left the walkable ground. */
    leaveGround(): void;
    targetPosition(id: number): SeqV3 | null;
  } = {
    adjustedMaxSpeed: () => 0, maxSpeed: () => 0, radius: () => 0, isMovingTo: () => false,
    cancelMoveTo: () => {}, hitGround: () => {}, leaveGround: () => {}, targetPosition: () => null,
  };

  constructor(init: { position: PhysPosition | null; state: number; stamps?: PhysicsStamps; velocity?: SeqV3; omega?: SeqV3; scale?: number }) {
    this.cell = this.bodyCell = this.serverCell = init.position?.cell ?? 0;
    this.pos = init.position ? { ...init.position.pos } : { x: 0, y: 0, z: 0 };
    this.orient = init.position ? { ...init.position.orient } : { w: 1, x: 0, y: 0, z: 0 };
    this.inCell = !!init.position;
    this.state = init.state;
    this.stamps = { ...(init.stamps ?? {}) };
    this.scale = init.scale ?? 1;
    this.groundZ = this.pos.z;
    this.interp = new InterpolationManager(this);
    this.sticky = new StickyManager(this, () => this.motion.stickyRules?.() ?? RETAIL_STICKY);
    this.constraint = new ConstraintManager(this);
    this.calcAcceleration();
    if (init.velocity) this.setVelocity(init.velocity);
    if (init.omega) this.omega = { ...init.omega };
  }

  // ── PositionHost ──
  position(): PhysPosition { return { cell: this.cell, pos: this.pos, orient: this.orient }; }
  setPositionSimple(p: PhysPosition): void {
    this.cell = this.bodyCell = this.serverCell = p.cell;
    this.pos = { ...p.pos };
    this.orient = { ...p.orient };
    this.inCell = true;
    if (this.contact) this.groundZ = this.pos.z;
    bodyPlaced(this.slide);
    this.resetDraw();
  }
  setHeading(heading: number): void { this.orient = quatForHeading(heading); this.resetDraw(); }

  /** Draw the object exactly where it is (a snap, a teleport). */
  resetDraw(): void {
    this.sequenceDraw.reset();
    this.quantumDraw.reset();
  }

  /** MOVE.chunked-motion-judder — where to draw the object: its position less the step lags. */
  drawPosition(): SeqV3 {
    const a = this.sequenceDraw.lag, b = this.quantumDraw.lag;
    return { x: this.pos.x - a.x - b.x, y: this.pos.y - a.y - b.y, z: this.pos.z - a.z - b.z };
  }

  /** MOVE.chunked-motion-judder — the orientation to draw: turned back about +z by the step lags. */
  drawOrientation(): SeqQuat {
    const yaw = this.sequenceDraw.lag.yaw + this.quantumDraw.lag.yaw;
    if (Math.abs(yaw) < 1e-9) return this.orient;
    const h = -yaw / 2;
    return quatNormalized(quatMultiply({ w: Math.cos(h), x: 0, y: 0, z: Math.sin(h) }, this.orient));
  }
  hasContact(): boolean { return this.contact; }
  adjustedMaxSpeed(): number { return this.motion.adjustedMaxSpeed(); }
  maxSpeed(): number { return this.motion.maxSpeed(); }
  radius(): number { return this.motion.radius(); }
  height(): number { return this.motion.height?.() ?? 0; }
  stickyTargetPosition(id: number): SeqV3 | null { return this.motion.targetPosition(id); }
  cancelMoveTo(): void { this.motion.cancelMoveTo(); }
  stickyObjectId(): number { return this.sticky.targetId; }

  get heading(): number { return headingOfQuat(this.orient); }

  /** `CPhysicsObj::set_velocity @ 005113f0` — clamped to max_velocity. */
  setVelocity(v: SeqV3): void {
    const l2 = v.x * v.x + v.y * v.y + v.z * v.z;
    if (l2 > MAX_OBJECT_VELOCITY * MAX_OBJECT_VELOCITY) {
      const k = MAX_OBJECT_VELOCITY / Math.sqrt(l2);
      this.velocity = { x: v.x * k, y: v.y * k, z: v.z * k };
    } else {
      this.velocity = { ...v };
    }
  }

  /** `CPhysicsObj::set_local_velocity @ 005114d0` — an object-local velocity, turned into the world by the object's orientation. */
  setLocalVelocity(v: SeqV3): void {
    this.setVelocity(rotateVector(this.orient, v));
  }

  /** `CPhysicsObj::calc_acceleration @ 00510950`. */
  calcAcceleration(): void {
    if (this.contact && this.onWalkable && (this.state & SLEDDING) === 0) {
      this.acceleration = { x: 0, y: 0, z: 0 };
      this.omega = { x: 0, y: 0, z: 0 };
      return;
    }
    this.acceleration = { x: 0, y: 0, z: (this.state & PhysicsState.Gravity) ? GRAVITY : 0 };
  }

  setState(state: number): void {
    this.state = state;
    this.calcAcceleration();
  }

  /**
   * BUG.gravity-item-placed-midair — `CPhysicsObj::enter_world @ 00516170`
   * (SmartBox::HandleCreateObject, for a parentless object with a cell)
   * sets the object's position with Placement | Slide: `SetPositionInternal`
   * → `CTransition::find_placement_position @ 0050c170` inserts its spheres
   * at the server's frame, then steps them down by the placement reach
   * (placementStepDownReach) looking for a contact plane. Found, the object
   * rests on it; not found, the contact is cleared, `calc_acceleration`
   * gives a Gravity object −9.8 m/s², and a non-Static object is made
   * Active, so `UpdateObjectInternal @ 005156b0` drops it until its
   * transition lands it on the surface beneath (the Academy's Application
   * Form, sent at z 1.5 over a 0.92 m desk, falls onto the desk). A Static
   * object never becomes Active; an object without Gravity has no
   * acceleration; an object without spheres keeps its origin in
   * UpdateObjectInternal and stays where the server put it.
   *
   * Resolved on the object's first physics frame whose Setup and cell
   * collision are resident (`env.landingZ` answers), so a streamed
   * cell's desk is in the collision world before the item is judged.
   */
  enterWorld(shape: () => PlacementShape | null): void {
    if ((this.state & PhysicsState.Static) !== 0 || (this.state & PhysicsState.Gravity) === 0) return;
    this.placement = { shape, since: null };
  }

  /** Whether the world-entry placement is still waiting on the Setup or the cell's collision. */
  get placementPending(): boolean { return this.placement !== null; }

  /** Whether the object is falling onto the surface beneath its placement. */
  get settling(): boolean { return this.settle !== null; }

  /** The spheres relative to the origin: rotated by the object's orientation and scaled (CPartArray::GetSphere × m_scale). */
  private sphereOffsets(spheres: readonly PlacementSphere[]): { x: number; y: number; z: number; radius: number }[] {
    return spheres.map((s) => ({
      ...rotateVector(this.orient, { x: s.origin.x * this.scale, y: s.origin.y * this.scale, z: s.origin.z * this.scale }),
      radius: s.radius * this.scale,
    }));
  }

  /** Resolve a pending enterWorld placement (see there). */
  private resolvePlacement(env: RemotePhysicsEnv, now: number): void {
    const p = this.placement;
    if (!p) return;
    if (p.since === null) p.since = now;
    if (now - p.since > PLACEMENT_WAIT_LIMIT) { this.placement = null; return; }
    const shape = p.shape();
    if (!shape) return;
    // UpdateObjectInternal @ 005156b0: an object without spheres keeps its
    // origin (set_frame with m_position's origin; only the orientation
    // moves), so it stays at the server's frame.
    if (shape.spheres.length === 0) { this.placement = null; return; }
    const offsets = this.sphereOffsets(shape.spheres);
    const landZ = env.landingZ?.(this.cell, this.pos.x, this.pos.y, this.pos.z, offsets) ?? null;
    if (landZ === null) return;
    this.placement = null;
    const gap = this.pos.z - landZ;
    // Resting (or held where it starts): the server's frame stands.
    if (gap <= F_EPSILON) return;
    let radius = 0;
    for (const s of offsets) radius = Math.max(radius, s.radius);
    const reach = placementStepDownReach(offsets.length, radius, shape.stepDownHeight * this.scale);
    if (gap <= reach) {
      // step_down found the contact plane: the spheres rest on it.
      this.pos = { ...this.pos, z: landZ };
      this.groundZ = this.pos.z;
      this.resetDraw();
      return;
    }
    // No contact within the reach: Gravity takes the object down.
    this.contact = false;
    this.onWalkable = false;
    this.settle = { landZ };
    this.groundZ = landZ;
    this.calcAcceleration();
  }

  /**
   * `SmartBox::HandleReceivedPosition @ 00453fd0` + `MoveOrTeleport
   * @ 00516330`. Returns what happened.
   */
  receivePosition(p: ReceivedPosition, playerDistance: number): 'stale' | 'teleport' | 'interpolate' | 'snap' | 'ignored' {
    const prevPositionTs = this.stamps.position;
    if (p.positionTs !== undefined) {
      if (this.stamps.position !== undefined && !newerStamp(p.positionTs, this.stamps.position)) return 'stale';
      this.stamps.position = p.positionTs;
    }
    let teleported = false;
    if (p.teleportTs !== undefined && this.stamps.teleport !== undefined) {
      if (newerStamp(this.stamps.teleport, p.teleportTs)) {
        this.stamps.position = prevPositionTs;
        return 'stale';
      }
      teleported = newerStamp(p.teleportTs, this.stamps.teleport);
    }
    if (p.teleportTs !== undefined) this.stamps.teleport = p.teleportTs;
    let r: 'teleport' | 'interpolate' | 'snap';
    if (teleported || !this.inCell) {
      this.interp.stopInterpolating();
      this.sticky.unStick(); // teleport_hook @ 0x00514ed0: PositionManager::HandleExitWorld
      this.setPositionSimple(p);
      r = 'teleport';
    } else if (!p.contact) {
      return 'ignored';
    } else if (playerDistance < MAX_PHYSICS_DISTANCE) {
      this.interp.interpolateTo(p, this.motion.isMovingTo());
      this.cell = this.serverCell = p.cell;
      r = 'interpolate';
    } else {
      this.interp.stopInterpolating();
      this.setPositionSimple(p);
      r = 'snap';
    }
    // HandleReceivedPosition: MoveOrTeleport took it — constrain the object
    // to where it now stands (its own position: the offset starts at 0).
    const outdoor = isOutdoorCell(this.cell);
    this.constraint.constrainTo(0,
      outdoor ? CREATURE_OUTSIDE_CONSTRAINT_DISTANCE_START : CREATURE_INSIDE_CONSTRAINT_DISTANCE_START,
      outdoor ? CREATURE_OUTSIDE_CONSTRAINT_DISTANCE_MAX : CREATURE_INSIDE_CONSTRAINT_DISTANCE_MAX);
    return r;
  }

  /** `SmartBox::DoVectorUpdate @ 004521c0`. Returns false for a stale update. */
  receiveVector(velocity: SeqV3, omega: SeqV3, vectorTs?: number): boolean {
    if (vectorTs !== undefined && this.stamps.vector !== undefined && !newerStamp(vectorTs, this.stamps.vector)) return false;
    if (vectorTs !== undefined) this.stamps.vector = vectorTs;
    this.setVelocity(velocity);
    this.omega = { ...omega };
    return true;
  }

  /**
   * One frame: `UpdatePositionInternal` with the sequence's offset
   * (`motionOffset`, object-local — null when the object has no sequence).
   */
  update(dt: number, motionOffset: SequenceFrame | null, env: RemotePhysicsEnv, now: number, sequenceStep?: SequenceStepInfo): void {
    if (!(dt > 0)) return;
    this.resolvePlacement(env, now);
    const startX = this.pos.x, startY = this.pos.y, startZ = this.pos.z, startYaw = yawOf(this.orient);
    const quantumMoved: StepVector = { x: 0, y: 0, z: 0, yaw: 0 };
    let quantumRan = false;
    let settled = false;
    const hidden = (this.state & PhysicsState.Hidden) !== 0;
    const offset = motionOffset && !hidden ? motionOffset : identityFrame();
    if (!hidden) {
      if (!this.onWalkable) offset.origin = { x: 0, y: 0, z: 0 };
      else offset.origin = { x: offset.origin.x * this.scale, y: offset.origin.y * this.scale, z: offset.origin.z * this.scale };
    }
    this.sticky.updateTarget();
    const interpolating = this.interp.adjustOffset(offset, dt);
    const stuck = this.sticky.adjustOffset(offset, dt);
    // BUG.swinging-monster-left-behind — a stick replaces the interpolation's offset with a flat step of the body's own:
    // retail's transition collides it and keeps it on the ground (UpdateObjectInternal @ 0x005156b0), like a step of a MoveTo.
    const interpolated = interpolating && !stuck;
    // PositionManager::adjust_offset @ 00555190: interpolation, sticky, then the constraint.
    this.constraint.adjustOffset(offset);
    let oldX = this.pos.x, oldY = this.pos.y;
    // Where the body's quanta in the air have got to this frame (fly); null = none ran.
    let flew: SeqV3 | null = null;
    const flies = !hidden && !this.contact && !this.settle && this.numSphere !== 0;
    const frame: SequenceFrame = { origin: { ...this.pos }, orientation: { ...this.orient } };
    combineFrame(frame, offset);
    if (!hidden) {
      // CPhysicsObj::update_object's quanta: physics steps of at least
      // MIN_QUANTUM (1/30 s — shorter frames carry over), at most MAX_QUANTUM.
      this.physicsCarry += dt;
      if (this.physicsCarry > HUGE_QUANTUM) this.physicsCarry = 0;
      if (this.physicsCarry >= MIN_QUANTUM) {
        let rem = this.physicsCarry;
        this.physicsCarry = 0;
        this.lastQuantum = Math.min(rem, MAX_QUANTUM);
        const bx = frame.origin.x, by = frame.origin.y, bz = frame.origin.z, byaw = yawOf(frame.orientation);
        while (rem > 0) {
          const q = Math.min(rem, MAX_QUANTUM);
          rem -= q;
          this.updatePhysicsInternal(q, frame, this.slidePlane);
          // update_object @ 0x00515d10 runs the whole of UpdateObjectInternal per quantum: a jumper that is down
          // is under friction for the rest of the frame, not flying on. (An item settling where it was put has
          // nowhere to overshoot to, and lands below.)
          if (flies && !this.contact) flew = this.fly(env, flew ?? this.pos, frame.origin);
        }
        quantumRan = true;
        quantumMoved.x = frame.origin.x - bx;
        quantumMoved.y = frame.origin.y - by;
        quantumMoved.z = frame.origin.z - bz;
        quantumMoved.yaw = wrapAngle(yawOf(frame.orientation) - byaw);
      }
      // A frame between two quanta still carries the sticky manager's pull: it is collided as the quantum's is.
      if (flies && !flew && (frame.origin.x !== oldX || frame.origin.y !== oldY)) flew = this.fly(env, this.pos, frame.origin);
    }
    // BUG.sphereless-object-drift — UpdateObjectInternal @ 0x005156b0: an object with no part array
    // or no spheres takes the new frame with its origin put back (set_frame): it only turns. Its
    // velocity has integrated, and the PositionManager below still blips it to a server position.
    const sphereless = this.numSphere === 0;
    if (sphereless) {
      frame.origin = { ...this.pos };
      quantumMoved.x = quantumMoved.y = quantumMoved.z = 0;
    }
    if (flew) {
      // What is left of the frame's move is a step on the ground, from where the body came down.
      this.pos = { ...flew };
      oldX = flew.x; oldY = flew.y;
    }
    // BUG.remote-creature-obstacle-collision — UpdateObjectInternal @ 005156b0: a frame that moved
    // goes through CPhysicsObj::transition @ 00512dc0 from where the object stands; a blocked one
    // keeps its origin (set_frame), a slid one ends where the sphere path did. An interpolated step
    // is not collided again: it heads for a position the server's own transition reached
    // (RemoteTransition.ts; a node it still cannot reach blips there, InterpolationManager.useTime).
    let transitGround: number | null = null;
    let transitOnTerrain = true;
    let offEdge = false;
    if (!hidden && !interpolated && this.contact && this.transition) {
      const mx = frame.origin.x - this.pos.x, my = frame.origin.y - this.pos.y;
      const want = Math.hypot(mx, my);
      if (want >= F_EPSILON) {
        const wantGround = this.onWalkable && (this.state & PhysicsState.Gravity) !== 0;
        const r = this.transition({ x: frame.origin.x, y: frame.origin.y }, { wantGround });
        if (r) {
          if (r.blocked) {
            const got = Math.hypot(r.x - this.pos.x, r.y - this.pos.y);
            const k = want > 0 ? Math.min(1, got / want) : 0;
            quantumMoved.x *= k;
            quantumMoved.y *= k;
            frame.origin = { x: r.x, y: r.y, z: frame.origin.z };
          }
          transitGround = r.groundZ;
          // Told only when asked: a body sliding down a hillside stays on it (it used to be stood up on the slope).
          if (wantGround) transitOnTerrain = r.onTerrain;
          offEdge = r.offEdge === true;
        }
      }
    }
    let outdoor = isOutdoorCell(this.cell);
    if (sphereless) {
      // No transition: no cell change, no ground to follow, leave or land on.
    } else if (this.contact) {
      // The transition finds the body's cell from where it moved to
      // (CTransition::check_other_cells / find_cell_list): a creature
      // walking on its own MoveTo into the ramp under a statue is in the
      // ramp's env cell, where the land cell's terrain is not tested
      // (CEnvCell::find_transit_cells @ 0052c820; CLandCell::
      // find_env_collisions @ 00532f20), and follows the cell's floor.
      // A land cell, one of the landscape's own env cells and a dungeon's
      // are all re-found (BUG.chaser-hidden-by-its-old-room). An interpolated
      // step moves through the cells too (InterpolationManager's offset goes
      // through the same transition): the cell is where the body has got to,
      // not the newest position's, which MoveOrTeleport set when it came. A
      // player walking down into a classic town bunker was drawn inside (or
      // outside) the hut before reaching its doorway.
      const refind = !!env.surfaceCellAt && (outdoor || !!env.holdsSurfaceCell?.(this.cell));
      if (refind) {
        const inCell = env.surfaceCellAt!(frame.origin.x, frame.origin.y, frame.origin.z, this.bodyCell, this.pos, this.serverCell);
        if (inCell !== 0) {
          this.cell = inCell >>> 0;
        } else if (!outdoor) {
          this.cell = landCellAt(frame.origin.x, frame.origin.y);
        }
        outdoor = isOutdoorCell(this.cell);
        this.bodyCell = this.cell;
      } else if (env.dungeonCellAt && (frame.origin.x !== oldX || frame.origin.y !== oldY)) {
        this.cell = (env.dungeonCellAt(frame.origin.x, frame.origin.y, frame.origin.z, this.cell) || this.cell) >>> 0;
        this.bodyCell = this.cell;
      }
      // BUG.ac1999-monster-jitter — sliding down a steep face: the body stays on the terrain.
      if (this.slidePlane && outdoor) {
        const h = env.terrainHeight(frame.origin.x, frame.origin.y);
        if (h !== null) frame.origin.z = h;
      } else if (offEdge) {
        // OBS.eor-chaser-dropped-a-floor — past an edge with no walkable in step-down reach (CTransition::step_down
        // @ 0050b2a0; edge_slide @ 0050b3d0 lets a body without EdgeSlide go): the transition ends with no contact
        // plane, at the height it had, and the body falls from there. It used to be put on the floor below at once,
        // however deep, still in contact.
      } else if (!interpolated && transitGround !== null) {
        // BUG.remote-creature-obstacle-collision — the ground the transition's step down found (a
        // stair tread, a porch, a dungeon ramp, the terrain less any wade).
        frame.origin.z = transitGround;
      } else if (!interpolated) {
      // Ground contact: follow the ground under a self-moved object (a
      // server target is already at the height the server gave).
        if (refind && !outdoor) {
          const f = env.surfaceFloorZ?.(frame.origin.x, frame.origin.y, frame.origin.z) ?? null;
          if (f !== null) frame.origin.z = f;
        }
        if (outdoor) {
          const h0 = env.terrainHeight(oldX, oldY);
          const h1 = env.terrainHeight(frame.origin.x, frame.origin.y);
          if (h0 !== null && h1 !== null) frame.origin.z += h1 - h0;
        }
      }
      // The terrain is the contact plane only where the body stands on it (not on a porch or a bridge).
      if (outdoor && transitOnTerrain && !offEdge) this.contactPlane(env, frame.origin, oldX, oldY, interpolated, quantumRan);
      else if (this.slidePlane) this.endSlide();
      if (this.velocity.z > SMALL_VELOCITY || offEdge) {
        // Moving up off the ground, or off an edge (set_on_walkable(false) →
        // MovementManager::LeaveGround, then calc_acceleration).
        if (offEdge) this.leftEdge = { z: frame.origin.z, at: now };
        this.air = null;
        this.contact = false;
        this.onWalkable = false;
        this.motion.leaveGround();
        this.calcAcceleration();
      }
    } else {
      // In the air the body goes through doorways too: its own cell follows it, for the room it lands in.
      if (env.surfaceCellAt && (isOutdoorCell(this.bodyCell) || env.holdsSurfaceCell?.(this.bodyCell))) {
        this.bodyCell = env.surfaceCellAt(frame.origin.x, frame.origin.y, frame.origin.z, this.bodyCell, this.pos, this.serverCell)
          || landCellAt(frame.origin.x, frame.origin.y);
      }
      const settling = this.settle !== null;
      if (!flies && this.landOn(env, frame.origin)) settled = settling;
    }
    this.pos = frame.origin;
    this.orient = frame.orientation;
    if (this.contact) this.groundZ = this.pos.z;
    this.interp.useTime();
    this.sticky.useTime(now);

    // MOVE.chunked-motion-judder — the draw lags. The velocity's share moved
    // in MIN_QUANTUM updates (phase = the carried time's share of one); the
    // rest of the frame's move is the sequence's whole-frame steps, unless
    // the interpolation / sticky managers replaced the offset with their own
    // per-frame (continuous) move.
    // BUG.gravity-item-placed-midair — a settling fall ends drawn exactly
    // on the desk (no quantum lag left hovering it over the landing).
    if (hidden || settled) {
      this.resetDraw();
      return;
    }
    this.quantumDraw.update(quantumRan ? 1 : 0, quantumMoved, Math.min(this.physicsCarry / this.lastQuantum, 1), dt);
    if (sequenceStep && !interpolated && !stuck) {
      const seqMoved: StepVector = {
        x: this.pos.x - startX - quantumMoved.x,
        y: this.pos.y - startY - quantumMoved.y,
        z: this.pos.z - startZ - quantumMoved.z,
        yaw: wrapAngle(yawOf(this.orient) - startYaw - quantumMoved.yaw),
      };
      this.sequenceDraw.update(sequenceStep.steps, seqMoved, sequenceStep.phase, dt, sequenceStep.epoch);
    } else {
      this.sequenceDraw.update(0, null, null, dt);
    }
  }

  /**
   * BUG.ac1999-monster-jitter — `CPhysicsObj::SetPositionInternal`'s walkable decision for a body on
   * the land: a move onto a terrain face whose Normal.Z is under FLOOR_Z clears OnWalkable
   * (`set_on_walkable @ 00511310` → MovementManager::LeaveGround: the run becomes the leave-ground
   * velocity and Falling), `calc_acceleration @ 00510950` gives it gravity, `UpdatePositionInternal
   * @ 00512c30` drops its animation offset, and CTransition::adjust_offset keeps its fall on the
   * plane: it slides down until a walkable plane (set_on_walkable(1) → HitGround), or stands on the
   * third stationary slide (validate_transition's StationaryStuck). The player's port of the same
   * rules is player/SteepSlide.ts.
   *
   * Pre-fix a remote creature followed the terrain height whatever its slope, so it ran straight up a
   * face the server's copy (the same physics) cannot climb, and every position correction (each
   * 0.2 s for a creature mid-moveto on the AC1999 server) pulled it back: a monster chasing an archer
   * on a hill jumped back and forth and never reached him.
   *
   * Only a body that moved is judged (a standing object is never re-transitioned), and only a Gravity
   * object (nothing else falls).
   */
  private contactPlane(env: RemotePhysicsEnv, at: SeqV3, oldX: number, oldY: number, serverMoved: boolean, quantumRan: boolean): void {
    if ((this.state & PhysicsState.Gravity) === 0 || !env.terrainNormal) return;
    const moved = Math.hypot(at.x - oldX, at.y - oldY);
    const n = env.terrainNormal(at.x, at.y);
    if (!n) return;
    const walkable = n.z >= FLOOR_Z;
    if (this.slidePlane) {
      if (walkable) { this.endSlide(); return; }
      this.slidePlane = n;
      // A frame between two quanta runs no transition, so it can't count as a stationary one: at 120 fps three of
      // them in a row stood a sliding body up on the cliff, and friction stopped it there (BUG.remote-slide-stuck-high-fps).
      if (!quantumRan && moved < F_EPSILON) return;
      this.slideStationary = moved < F_EPSILON ? this.slideStationary + 1 : 0;
      if (this.slideStationary >= STATIONARY_STUCK_FRAMES) this.endSlide();
      return;
    }
    // A server position (interpolation) is where the server's own transition put it.
    if (walkable || serverMoved || moved < F_EPSILON) return;
    this.slidePlane = n;
    this.slideStationary = 0;
    this.onWalkable = false;
    this.motion.leaveGround();
    this.calcAcceleration();
  }

  /**
   * BUG.airborne-hand-made-collision — one quantum in the air, already added to `to`, through the transition from
   * `from`: handle_all_collisions' velocity, the landing. Moves `to` where it ended and returns where the next one
   * starts. With no collision world to fly through (or outside all of it) the body comes down by landOn.
   */
  private fly(env: RemotePhysicsEnv, from: SeqV3, to: SeqV3): SeqV3 {
    const r = this.flight?.(from, { x: to.x - from.x, y: to.y - from.y, z: to.z - from.z }, airInContact(this.air, this.velocity)) ?? null;
    if (!r) {
      this.landOn(env, to);
      return { ...to };
    }
    to.x = r.at.x; to.y = r.at.y; to.z = r.at.z;
    this.velocity = airVelocityAfter(this.velocity, r.wallNormal, r.stopped);
    this.air = r.air;
    if (!r.landed) {
      if (r.lost) this.landOn(env, to);
      return { ...to };
    }
    this.air = null;
    this.contact = true;
    if (r.landed.terrain && r.landed.normal.z < FLOOR_Z) {
      // A face too steep to stand on: in contact, off its feet, sliding (contactPlane).
      this.velocity = airVelocityAfter(this.velocity, r.landed.normal);
      this.slidePlane = r.landed.normal;
      this.slideStationary = 0;
      this.calcAcceleration();
    } else {
      // As the player's own landing (LandingCoast.ts): less the part into the plane it came down on.
      const { normal: n } = r.landed;
      const kept = landingGroundVelocity(this.velocity.x, this.velocity.y, { vy: this.velocity.z, normal: { x: n.x, y: n.z, z: n.y } });
      this.velocity = { x: kept?.x ?? 0, y: kept?.z ?? 0, z: 0 };
      this.onWalkable = true;
      this.calcAcceleration();
      this.motion.hitGround();
    }
    const at = { ...to };
    if (r.rest) { to.x += r.rest.x; to.y += r.rest.y; }
    return at;
  }

  /**
   * A body in the air with no transition (an item settling where it was put, a body in no collision world we hold) at
   * or under its ground, on the way down, is on it (HitGround). True when it landed.
   */
  private landOn(env: RemotePhysicsEnv, at: SeqV3): boolean {
    // A settling object (enterWorld) lands where its placement found its
    // spheres come to rest (env.landingZ: the desk top, the floor).
    // Any other lands on the terrain, or indoors at the height it last stood at.
    const ground = this.settle
      ? this.settle.landZ
      : (isOutdoorCell(this.cell) ? env.terrainHeight(at.x, at.y) : null) ?? this.groundZ;
    if (!(at.z <= ground && this.velocity.z <= 0)) return false;
    this.settle = null;
    this.air = null;
    at.z = ground;
    this.velocity = { x: this.velocity.x, y: this.velocity.y, z: 0 };
    this.contact = true;
    this.onWalkable = true;
    this.calcAcceleration();
    this.motion.hitGround();
    return true;
  }

  /** The slide ended on a walkable plane (or stuck): set_on_walkable(1) → MovementManager::HitGround. */
  private endSlide(): void {
    this.slidePlane = null;
    this.slideStationary = 0;
    if (this.onWalkable || !this.contact) return;
    this.onWalkable = true;
    this.calcAcceleration();
    this.motion.hitGround();
  }

  /** Whether the body is sliding down a face it cannot stand on (BUG.ac1999-monster-jitter). */
  get sliding(): boolean { return this.slidePlane !== null; }

  /** `UpdatePhysicsInternal @ 00510700` (+ `calc_friction @ 0050ee70` on a flat walkable plane). */
  private updatePhysicsInternal(q: number, frame: SequenceFrame, plane: SeqV3 | null = null): void {
    const v = this.velocity;
    let v2 = v.x * v.x + v.y * v.y + v.z * v.z;
    if (v2 > 0) {
      if (v2 > MAX_OBJECT_VELOCITY * MAX_OBJECT_VELOCITY) {
        const k = MAX_OBJECT_VELOCITY / Math.sqrt(v2);
        v.x *= k; v.y *= k; v.z *= k;
        v2 = MAX_OBJECT_VELOCITY * MAX_OBJECT_VELOCITY;
      }
      if (this.onWalkable) {
        // calc_friction against the contact plane (up): drop the into-plane part, then damp.
        if (v.z < SMALL_VELOCITY) {
          v.z = 0;
          const k = Math.pow(1 - this.friction, q);
          v.x *= k; v.y *= k;
        }
      }
      if (v2 - SMALL_VELOCITY * SMALL_VELOCITY < F_EPSILON) { v.x = 0; v.y = 0; v.z = 0; }
      const a = this.acceleration;
      let o = { x: v.x * q + 0.5 * a.x * q * q, y: v.y * q + 0.5 * a.y * q * q, z: v.z * q + 0.5 * a.z * q * q };
      if (plane) {
        // CTransition::adjust_offset: an offset into the contact plane loses its normal component.
        const into = o.x * plane.x + o.y * plane.y + o.z * plane.z;
        if (into <= 0) o = { x: o.x - plane.x * into, y: o.y - plane.y * into, z: o.z - plane.z * into };
      }
      frame.origin = { x: frame.origin.x + o.x, y: frame.origin.y + o.y, z: frame.origin.z + o.z };
    }
    const a = this.acceleration;
    v.x += a.x * q; v.y += a.y * q; v.z += a.z * q;
    // Frame::grotate(omega · q) — about the global axes.
    const w = this.omega;
    const l = Math.hypot(w.x * q, w.y * q, w.z * q);
    if (l >= F_EPSILON) {
      const s = Math.sin(l / 2) / l;
      frame.orientation = quatNormalized(quatMultiply({ w: Math.cos(l / 2), x: w.x * q * s, y: w.y * q * s, z: w.z * q * s }, frame.orientation));
    }
  }
}
