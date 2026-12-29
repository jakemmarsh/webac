/**
 * DEBT.main-ts-extractions — one physics substep of the local player's
 * horizontal movement, lifted out of main.ts animate() (the retail MAX_QUANTUM
 * substep loop) as a pure function of (state, input delta, collision
 * services) → new position.
 *
 * Grounded: the camera controller's input delta for the substep is wall-slid
 * through the active collision world (dungeon cells, or the outdoor
 * building / static / scenery world), then — outdoors — GAP.5 rejects
 * ascending onto unwalkable terrain and GAP.6 rejects entering a
 * landblock of open sea (EntirelyWater); finally the player is pushed out of creature
 * cylinders (only when it moved — retail never displaces an idle player).
 *
 * Airborne: stepAirborne. The preserved jump momentum and gravity are one 3-D
 * offset through the same environment + object collision (LandCell.
 * FindEnvCollisions returns Collided for a non-viewer, non-missile object
 * entering an EntirelyWater landblock regardless of contact, LandCell.cs:54-58).
 */
import * as THREE from 'three';
import { LandWaterType, TerrainCollision } from '@ac/shared';
import { bounceVelocity, slideStep, type SlideStepOutcome, type Vec3 } from './SteepSlide.js';
import { moveInQuantum, type QuantumState } from './RetailQuantum.js';
import { bounceGroundVelocity, coastQuantum, type GroundVelocity } from './LandingCoast.js';
import type { ContactSlope } from '../world/DungeonCollision.js';
import type { AirCarry, AirMove, AirVec } from '../world/AirTransition.js';

/** A collision world that slides a horizontal move along its walls (DungeonCollision). */
export interface MovementCollider {
  /** `pos.y` is the floor height the body spheres stack on, `slope` its rise per metre; returns the adjusted (dx, dz). */
  getAdjustedMovement(pos: THREE.Vector3, deltaX: number, deltaZ: number, slope?: ContactSlope | null): [number, number];
  /** The walkable BSP floor's normal under a body standing at (x, z, feetY), y up; null = none there (DungeonCollision.getFloorNormal). */
  getFloorNormal?(x: number, z: number, feetY: number): Normal | null;
  /** Per-heritage player cylinder radius (BUG.collision-radius-step-up-hardcoded-human). */
  readonly playerRadius: number;
  /**
   * The body-sphere radius a transition is subdivided by (retail
   * CTransition::calc_num_steps uses local_sphere[0].radius). Falls back to
   * playerRadius when a collider doesn't expose one.
   */
  readonly transitionSphereRadius?: number;
  /** Step-up height the last getAdjustedMovement resolved (0 = none); main.ts biases floor search by it. */
  lastStepUp?: number;
  /**
   * COLLISIONINFO::collision_normal: the horizontal outward normal (XZ, unit)
   * of the last wall / obstacle getAdjustedMovement slid on or stopped at.
   * The sweep clears it when a transition starts; the collider only sets it.
   */
  collisionNormal?: { x: number; z: number } | null;
  /**
   * RECON.transition-stepup-stepdown-port.b — the walkable BSP polygon under
   * the body and the edge a step to (destX, destZ) crosses
   * (DungeonCollision.precipiceEdge). Null = not on a BSP floor.
   */
  precipiceEdge?(
    x: number, z: number, floorY: number, destX: number, destZ: number,
  ): { edge: Normal | null; floorNormal: Normal } | null;
  /**
   * BUG.ledge-seam-edge-slide-stall — retail's step down at the destination with check_walkable's r / 2 test, then
   * edge_slide's walkable and crossed edge (DungeonCollision.edgeSlideStep). `{ ok: true }` = the step stands; null =
   * the body is on no BSP floor. Preferred over precipiceEdge where a collider has it.
   */
  edgeSlideStep?(
    x: number, z: number, standY: number, destX: number, destZ: number, stepDownHeight: number,
  ): { ok: true } | { ok: false; edge: Normal | null; floorNormal: Normal } | null;
  /**
   * RECON.transition-stepup-stepdown-port.e — the step down at (destX,
   * destZ) for a body at (x, z) whose ground was `fromY` lands on a walkable it does
   * not fit on (StepDown's Placement insert fails), so the step has no
   * contact plane and is refused (DungeonCollision.stepDownBlocked).
   */
  stepDownBlocked?(x: number, z: number, destX: number, destZ: number, fromY: number, stepDownHeight: number): boolean;
  /** The body's own cell (DungeonCollision.setBodyCell), and a step that may have taken it in through a doorway. */
  readonly bodyCellId?: number;
  setBodyCell?(cellId: number): void;
  bodyStepped?(x: number, z: number, feetY: number): void;
  /** The 3-D transition of a body in the air, AC axes (DungeonCollision.airTransition). Absent = open air. */
  /** A body in the air there is in no room and over no terrain we hold (DungeonCollision.isLost). */
  isLost?(x: number, z: number, feetY: number): boolean;
  airTransition?(from: AirVec, offset: AirVec, carry: AirCarry, openSea?: (x: number, y: number) => boolean): AirMove;
}

/**
 * The player's sliding normal (CPhysicsObj::sliding_normal + transient_state
 * Sliding, 0x4): what the last transition ended with, carried into the next
 * one (CPhysicsObj::get_object_info @ 00511cc0 → CTransition::init_sliding_normal).
 */
export interface SlideState {
  slidingNormal: { x: number; z: number } | null;
}

/**
 * The body was put somewhere (a teleport, a blip, a forced position): CPhysicsObj::SetPosition @ 005160c0 runs a new
 * transition, and only an ordinary move's loads the old sliding normal, so none is left. Kept, it cancelled every step
 * back toward the wall last leaned on: a player who portalled out while pushing at one arrived unable to walk that way
 * until they turned (BUG.teleport-keeps-wall-slide).
 */
export function bodyPlaced(slide: SlideState | undefined): void {
  if (slide) slide.slidingNormal = null;
}

export interface MovementTerrain {
  /** GAP.5 — normal.Z >= PhysicsGlobals.FloorZ (PhysicsObj.cs:2861). */
  isWalkable(worldX: number, worldZ: number): boolean;
  getHeightAt(worldX: number, worldZ: number): number | null;
  /** The terrain triangle's plane normal, Three.js Y-up (CLandCell::find_terrain_poly's polygon). */
  getTriangleNormalAt(worldX: number, worldZ: number): { x: number; y: number; z: number } | null;
}

export interface MovementWater {
  /**
   * GAP.6 — the water type of the LANDBLOCK under a world position (shared/physics/WaterMap): retail's gate is
   * CObjCell::get_block_water_type, so only a block of open sea (every cell fully flooded) stops a player; a
   * flooded cell of a river or lake is waded.
   */
  blockWaterTypeAt(worldX: number, worldZ: number): LandWaterType | null;
}

/**
 * Register the creatures that block us near (x, z) in `collider` for one
 * transition; returns the undo (VERIFY.position-drift-beside-fighting-
 * creature.a.a — they collide inside the transition, like scenery).
 */
export type MovementCreatureObstacles = (collider: MovementCollider, x: number, z: number, range: number) => () => void;

export interface MovementServices {
  dungeonCollision: MovementCollider | null;
  outdoorCollision: MovementCollider;
  terrain: MovementTerrain;
  water: MovementWater;
  /** Adds the creatures near (x, z) to a collider for one step; null before the server object manager exists. */
  creatureObstacles: MovementCreatureObstacles | null;
  /** Radius used when no collision world resolved one (DungeonCollision.PLAYER_RADIUS). */
  defaultPlayerRadius: number;
  /** The player's sliding normal, kept between transitions (MOVE.slide-speed-around-sphere). */
  slide?: SlideState;
  /**
   * BUG.step-up-needs-long-frame — retail's update the mover is in (player/RetailQuantum.ts), kept between its frames;
   * a held grounded move also tries the step up over that update's length. Absent = each call is a whole update.
   */
  quantum?: QuantumState;
  /**
   * The player's PhysicsState carries EdgeSlide (0x00400000): get_object_info
   * then sets OBJECTINFO 0x200, which arms CTransition::edge_slide. ACE sends
   * it for every player (PhysicsGlobals.DefaultState).
   */
  readonly edgeSlide: boolean;
  /** Setup.StepDownHeight * scale (ObjectInfo.StepDownHeight), m. */
  readonly stepDownHeight: number;
  /**
   * The outdoor ground at (x, z) searched from fromY (outdoorGroundY: a BSP
   * floor or the terrain). The terrain edge rule only runs where the terrain
   * is the contact; null/absent = terrain only.
   */
  groundAt?: (worldX: number, worldZ: number, fromY: number) => number | null;
  /**
   * Whether a body whose feet are at `feetY` at (x, z) has the land cells in
   * its cell array (DungeonCollision.reachesLandCells): it stands in no
   * registered env cell, or in one within reach of an outside portal
   * (CEnvCell::find_transit_cells @ 0052c820). The terrain's slope and water
   * rules (CLandCell::find_env_collisions @ 00532f20) apply only then.
   * Absent = always.
   */
  landReachable?: (worldX: number, worldZ: number, feetY: number) => boolean;
  /**
   * The nearest walkable below fromY inside a dungeon (DungeonCollision
   * getFloorHeight with no drop limit); null/absent = none known. The
   * dungeon step's precipice rule measures the drop with it.
   */
  dungeonGroundAt?: (worldX: number, worldZ: number, fromY: number) => number | null;
}

export interface MovementStepState {
  /** Player world X / Z (three.js axes: AC X / AC Y). */
  x: number;
  z: number;
  /** Last floor-aware ground Y — the collision probe's floor height. */
  floorY: number;
  inDungeon: boolean;
  /** In the air the motions move nothing (stepMoveToMotion); the flight is BodyQuantum.flyBody's. */
  airborne?: boolean;
  /**
   * RECON.transition-stepup-stepdown-port.a — in contact with an unwalkable
   * terrain face (player/SteepSlide.ts): the body's velocity, three.js axes.
   * Null / absent = on a walkable.
   */
  slideVelocity?: Vec3 | null;
  /**
   * BUG.remote-running-jump-snapback — the velocity still on the body on a
   * walkable after a landing (player/LandingCoast.ts): it moves the body on
   * top of the input motion, in the same transition, and friction takes it
   * away. Null / absent = none.
   */
  groundVelocity?: GroundVelocity | null;
  /**
   * BUG.local-player-sticky-target — this step's offset toward a sticky target (controllers/PlayerSticky.ts): it
   * replaces the motions' offset (moveDelta), whatever the body stands on; a jump's, slide's or coast's velocity
   * still adds (CPhysicsObj::UpdatePositionInternal @ 0x00512c30).
   */
  pull?: { x: number; z: number } | null;
}

export interface MovementStepResult {
  x: number;
  z: number;
  /** The camera's own input motion must be undone (position is driven by momentum / dungeon collision). */
  revertCamera: boolean;
  /** What the slide substep did (only when state.slideVelocity was set). */
  slide?: SlideStepOutcome;
  /** The ground velocity after the substep (only when state.groundVelocity was set); null = stopped. */
  groundVelocity?: GroundVelocity | null;
  /** The ground velocity's share of the requested move this substep (before collision). */
  coastMoved?: { x: number; z: number };
}

/** Creatures are only registered as obstacles within this range of the player, m. */
export const CREATURE_OBSTACLE_RANGE = 15;

const scratchProbe = new THREE.Vector3();

/**
 * BUG.max-quantum-server-value — retail CTransition::calc_num_steps
 * @0050a0b0 (ACE Transition.CalcNumSteps, Transition.cs:97-127): a
 * non-viewer transition of length `dist` is swept in
 * ceil(dist / (TRANSITIONAL_PERCENT_OF_RADIUS * sphere.radius)) equal steps
 * when that ratio exceeds 1 (TRANSITIONAL_PERCENT_OF_RADIUS = 1.0,
 * globals.tsv), otherwise as one step. Our collision world only tests the
 * destination of each call, so this subdivision is what keeps a hitch
 * substep (up to MAX_QUANTUM = 0.2s of travel) from tunnelling through a
 * wall or post. A normal frame's move is shorter than the ~0.48m body
 * sphere radius and stays a single call — behaviour identical to before.
 */
export const TRANSITIONAL_PERCENT_OF_RADIUS = 1.0;

/** Number of transition steps retail sweeps a (dx, dz) move in; 0 for no motion. */
export function transitionNumSteps(dx: number, dz: number, sphereRadius: number): number {
  if (dx === 0 && dz === 0) return 0;
  const ratio = Math.sqrt(dx * dx + dz * dz) / (TRANSITIONAL_PERCENT_OF_RADIUS * sphereRadius);
  return ratio > 1 ? Math.ceil(ratio) : 1;
}

/** F_EPSILON (0.0002): find_transitional_position stops on a step offset shorter than this. */
const F_EPSILON = 0.0002;

/**
 * Run `adjust` over the retail transition steps of (dx, dz), advancing the
 * probe position through each step's adjusted result. A fully-blocked step
 * ends the sweep (every later step would re-test the same position and
 * delta). The collider's lastStepUp is left at the largest step-up any step
 * resolved, so main.ts's floor-search bias still sees it.
 *
 * MOVE.slide-speed-around-sphere — CTransition::find_transitional_position
 * @ 0050bdf0 runs each step's offset through CTransition::adjust_offset
 * @ 0050a370 first: while the sliding normal is valid and the step still
 * pushes into it (offset · normal < 0) the offset is projected onto the
 * slide line, cross(contact normal, sliding normal); a step that no longer
 * pushes into it clears it. The sliding normal is then cleared, the step is
 * inserted, and validate_transition @ 0050aa70 makes the transition's
 * collision normal (kept for the whole transition, COLLISIONINFO::init only
 * runs when a transition starts) the sliding normal again. What the last step
 * leaves is the player's sliding normal for its next transition
 * (get_object_info → init_sliding_normal). So a step after a slide off a
 * round obstacle follows the tangent at the previous contact, which leads
 * away from it, and the next one hits it again and slides from where the
 * body is: retail loses ground going round a sphere that a fresh per-step
 * tangent slide does not.
 */
function sweepTransition(
  collider: MovementCollider,
  x: number, z: number, dx: number, dz: number,
  adjust: (x: number, z: number, dx: number, dz: number, slope: ContactSlope | null) => [number, number],
  slide?: SlideState,
  feetY?: number,
  /** The walkable contact plane under the body at (x, z), `climbed` m over where the move began. */
  contact?: (x: number, z: number, climbed: number) => Normal | null,
): [number, number] {
  const n = transitionNumSteps(dx, dz, collider.transitionSphereRadius ?? collider.playerRadius);
  if (n === 0) return [0, 0];
  const sx = dx / n;
  const sz = dz / n;
  let totX = 0;
  let totZ = 0;
  let maxStepUp = 0;
  collider.collisionNormal = null;
  let sliding = slide?.slidingNormal ?? null;
  // A step in through a doorway leaves the body in that cell for the steps behind it (bodyStepped). Only for this
  // sweep: the ground trace over the same move settles the cell with the heights (outdoorGround.traceBodyGround).
  const bodyCell = n > 1 && feetY !== undefined ? collider.bodyCellId : undefined;
  let climbed = 0;
  for (let i = 0; i < n; i++) {
    let ox = sx;
    let oz = sz;
    const plane = contact?.(x + totX, z + totZ, climbed) ?? null;
    const slope = plane && plane.y > 0 && plane.y < 1 - 1e-6 ? { x: -plane.x / plane.y, z: -plane.z / plane.y } : null;
    if (sliding && ox * sliding.x + oz * sliding.z < 0) {
      // The slide line, cross(contact normal, sliding normal): the sliding normal's horizontal perpendicular, sloped
      // as the contact plane is. The step's part along it, measured on the slope.
      const tx = -sliding.z;
      const tz = sliding.x;
      const up = slope ? slope.x * tx + slope.z * tz : 0;
      const along = (ox * tx + oz * tz) / (1 + up * up);
      ox = along * tx;
      oz = along * tz;
    } else if (slope && plane) {
      // Up the slope the push into the contact plane goes, so the body climbs slower than it runs on the level; down it
      // the level part is kept (snap_to_plane).
      const into = ox * plane.x + oz * plane.z;
      if (into < 0) {
        ox -= plane.x * into;
        oz -= plane.z * into;
      }
    }
    if (ox * ox + oz * oz < F_EPSILON * F_EPSILON) break;
    const [ax, az] = adjust(x + totX, z + totZ, ox, oz, slope);
    maxStepUp = Math.max(maxStepUp, collider.lastStepUp ?? 0);
    sliding = collider.collisionNormal ?? null;
    if (ax === 0 && az === 0) break;
    totX += ax;
    totZ += az;
    climbed += collider.lastStepUp || (slope ? slope.x * ax + slope.z * az : 0);
    if (bodyCell !== undefined && i < n - 1) collider.bodyStepped?.(x + totX, z + totZ, feetY!);
  }
  if (bodyCell !== undefined) collider.setBodyCell?.(bodyCell);
  if (slide) slide.slidingNormal = sliding;
  if (collider.lastStepUp !== undefined) collider.lastStepUp = maxStepUp;
  return [totX, totZ];
}

/** A body stands on terrain this close to its feet (m): past the climb of one transition step up a slope at FloorZ. */
const CONTACT_REACH_M = 0.6;

/**
 * Outdoor wall-slide + GAP.5 slope + GAP.6 water for one horizontal delta,
 * swept in retail transition steps (sweepTransition).
 */
function outdoorAdjusted(
  state: MovementStepState, dx: number, dz: number, services: MovementServices,
): [number, number] {
  return withCreatures(services, services.outdoorCollision, state, () =>
    sweepTransition(services.outdoorCollision, state.x, state.z, dx, dz,
      (x, z, sx, sz, slope) => outdoorAdjustedStep(x === state.x && z === state.z ? state : { ...state, x, z },
        sx, sz, services, slope), services.slide, state.floorY,
      state.slideVelocity ? undefined : (x, z, climbed) => services.outdoorCollision.getFloorNormal?.(x, z, state.floorY + climbed)
        ?? terrainSlope(x, z, state.floorY + climbed, services)));
}

/** The terrain's normal under a body on the land cells with no BSP floor at its feet; null when it is level or too steep to stand on. */
function terrainSlope(x: number, z: number, feetY: number, services: MovementServices): Normal | null {
  const n = services.terrain.getTriangleNormalAt(x, z);
  if (!n || n.y < FLOOR_Z || n.y >= 1 - 1e-6) return null;
  const h = services.terrain.getHeightAt(x, z);
  // More than a step from the feet, the terrain is not what it stands on (a bridge, a cellar).
  if (h === null || Math.abs(h - feetY) > CONTACT_REACH_M) return null;
  return reachesLand(services, x, z, feetY) ? n : null;
}

/**
 * Run one collided move with the nearby creatures registered in `collider`
 * (ACE PhysicsObj.FindObjCollisions runs inside the mover's transition), and
 * take them out again whatever happens.
 */
function withCreatures<T>(
  services: MovementServices, collider: MovementCollider, state: MovementStepState, move: () => T,
): T {
  const undo = services.creatureObstacles?.(collider, state.x, state.z, CREATURE_OBSTACLE_RANGE);
  try {
    return move();
  } finally {
    undo?.();
  }
}

/** PhysicsGlobals.EPSILON (0.0002): ObjectInfo.ValidateWalkable's contact tolerance. */
const PHYSICS_EPSILON = 0.0002;
/** CTransition::transitional_insert(3) — the insertion attempts of one transition step. */
const TRANSITION_INSERT_ATTEMPTS = 3;
/** ObjCell.get_water_depth's deepest wade (0.45 m): a feet height this far under the terrain is still on it. */
const MAX_WADE_DEPTH = 0.45;
/** PhysicsGlobals.FloorZ — the walkable z (ObjectInfo.GetWalkableZ). */
const FLOOR_Z = TerrainCollision.ACE_FLOOR_Z;

type Normal = { x: number; y: number; z: number };

/**
 * The terrain under (x, z) when it is the player's contact plane and
 * walkable (ObjectInfo OnWalkable on a land cell): no BSP floor stands over
 * it there. Its height is the feet height the step-down measures from (a
 * wade sinks both ends of a step alike). The per-frame floorY is not used:
 * it is stale for every substep but the frame's first.
 */
function walkableTerrainContact(
  x: number, z: number, fromY: number, services: MovementServices,
): { n: Normal; h: number } | null {
  const h = services.terrain.getHeightAt(x, z);
  if (h === null) return null;
  // In an env cell away from its outside portals the terrain is not there (landReachable).
  if (!reachesLand(services, x, z, fromY)) return null;
  const ground = services.groundAt?.(x, z, fromY) ?? null;
  // A BSP floor is the contact: one over the terrain, or an interior cell's under it.
  if (ground !== null && Math.abs(ground - h) > 0.01) return null;
  const n = services.terrain.getTriangleNormalAt(x, z);
  return n && n.y >= FLOOR_Z ? { n, h } : null;
}

/**
 * CTransition::cliff_slide @ 0050a6d0 for a horizontal step, in AC axes
 * (x = three X, y = three Z, z = three Y). `n` is the unwalkable contact
 * plane, `last` the last known (walkable) one. The slide normal is the
 * horizontal perpendicular of the planes' crossing line; the step loses
 * |offset·normal| along it (both branches add normal * -|angle|). Null when
 * the cross is too small to normalize (cliff_slide returns OK unchanged).
 */
export function cliffSlideOffset(dx: number, dz: number, n: Normal, last: Normal): [number, number] | null {
  return cliffSlide(dx, dz, n, last)?.offset ?? null;
}

/**
 * cliff_slide's offset and the collision normal it sets
 * (COLLISIONINFO::set_collision_normal: the crossing normal when the step
 * pushed against it, its negation otherwise), XZ.
 */
function cliffSlide(
  dx: number, dz: number, n: Normal, last: Normal,
): { offset: [number, number]; normal: { x: number; z: number } } | null {
  // c = N x L (cliff_slide's fVar2 / fVar3); collide = (-c.y, c.x, 0).
  const nx = n.x, ny = n.z, nz = n.y;
  const lx = last.x, ly = last.z, lz = last.y;
  const cx = ny * lz - nz * ly;
  const cy = nz * lx - nx * lz;
  let colX = -cy;
  let colY = cx;
  const len = Math.hypot(colX, colY);
  if (len < 0.0002) return null; // normalize_check_small
  colX /= len;
  colY /= len;
  const angle = colX * dx + colY * dz;
  const k = angle <= 0 ? angle : -angle;
  return {
    offset: [dx + colX * k, dz + colY * k],
    normal: angle <= 0 ? { x: colX, z: colY } : { x: -colX, z: -colY },
  };
}

/** services.landReachable, true when absent. */
function reachesLand(services: MovementServices, x: number, z: number, feetY: number): boolean {
  return services.landReachable ? services.landReachable(x, z, feetY) : true;
}

/**
 * The terrain under (x, z) is the contact plane of a body whose last ground
 * was `fromY`: the body reaches the land cells there and no BSP floor stands
 * over (or, in an interior cell, under) the terrain.
 */
function terrainIsContact(services: MovementServices, x: number, z: number, fromY: number): boolean {
  if (!reachesLand(services, x, z, fromY)) return false;
  const h = services.terrain.getHeightAt(x, z);
  if (h === null) return false;
  const ground = services.groundAt?.(x, z, fromY) ?? null;
  return ground === null || Math.abs(ground - h) <= 0.01;
}

/**
 * BUG.holtburg-statue-tunnel-wall — the body at (x, z) stands on an interior
 * cell's floor under the terrain (outdoorGroundY's cell rule: the only
 * ground below it). Retail's cell array then holds no land cell
 * (CEnvCell::find_transit_cells @ 0052c820), so the terrain's slope and water
 * rules (CLandCell::find_env_collisions @ 00532f20) do not apply there.
 * Also true for any body in an env cell away from its outside portals,
 * whatever its floor's height against the terrain (landReachable).
 */
function onCellFloorUnderTerrain(services: MovementServices, x: number, z: number, fromY: number): boolean {
  if (!reachesLand(services, x, z, fromY)) return true;
  const h = services.terrain.getHeightAt(x, z);
  if (h === null || fromY >= h + 0.5) return false;
  const ground = services.groundAt?.(x, z, fromY) ?? null;
  return ground !== null && ground < h - 0.01;
}

function outdoorAdjustedStep(
  state: MovementStepState, dx: number, dz: number, services: MovementServices, slope: ContactSlope | null,
): [number, number] {
  // RECON.transition-stepup-stepdown-port — an EdgeSlide object standing on
  // walkable terrain runs CTransition::transitional_insert's step-down /
  // edge_slide for the step: the last known contact plane is the terrain
  // triangle under it.
  // The contact is resolved lazily: only a step that descends onto an
  // unwalkable face needs it (keeps the BSP floor search off ordinary steps).
  let contact: { n: Normal; h: number } | null | undefined;
  let tryX = dx;
  let tryZ = dz;
  for (let attempt = 0; attempt < TRANSITION_INSERT_ATTEMPTS; attempt++) {
    const checkPos = scratchProbe.set(state.x, state.floorY, state.z);
    let [adjX, adjZ] = services.outdoorCollision.getAdjustedMovement(checkPos, tryX, tryZ, slope);
    if (adjX === 0 && adjZ === 0) return [0, 0];
    const destX = state.x + adjX;
    const destZ = state.z + adjZ;
    // GAP.5 — ACE slope rejection (was dead code in the un-instantiated
    // MovementSystem): a destination whose terrain normal fails
    // is_valid_walkable (normal.Z >= PhysicsGlobals.FloorZ,
    // PhysicsObj.cs:2861) cannot be ASCENDED onto: ValidateWalkable
    // neither lifts an OnWalkable sphere onto an unwalkable plane nor takes
    // it as the contact plane, so every insertion attempt stays Adjusted and
    // ValidateTransition puts the sphere back. A sliding body is off a
    // walkable, so the plane does lift it (stepSlide).
    if (!state.slideVelocity && !services.terrain.isWalkable(destX, destZ)) {
      const destH = services.terrain.getHeightAt(destX, destZ);
      const curH = services.terrain.getHeightAt(state.x, state.z);
      // Only where that terrain face is the contact plane: a body on a BSP
      // floor (a ground-floor room on the slope, a bridge) never touches it.
      if (destH !== null && curH !== null && destH > curH + 0.001
        && terrainIsContact(services, destX, destZ, state.floorY)) return [0, 0];
    }
    // GAP.6 — open sea is impassable: CLandCell::find_env_collisions
    // @ 00532f20 (ACE LandCell.cs:54-58) returns Collided for any
    // non-missile, non-viewer object on a land cell whose LANDBLOCK
    // is EntirelyWater (get_block_water_type). AC1 has no swimming;
    // a fully flooded cell inside a block with any dry land (a river,
    // a lake) is waded, 0.9 m deep (get_water_depth).
    // The land cell is tested only when it is in the cell array (onCellFloorUnderTerrain's landReachable).
    if (services.water.blockWaterTypeAt(destX, destZ) === LandWaterType.EntirelyWater
      && !onCellFloorUnderTerrain(services, destX, destZ, state.floorY)) return [0, 0];
    if (stepDownRefused(services.outdoorCollision, state.x, state.z, destX, destZ, state.floorY, services)) return [0, 0];
    if (!services.edgeSlide || (services.outdoorCollision.lastStepUp ?? 0) > 0) return [adjX, adjZ];

    // RECON.transition-stepup-stepdown-port.b — on a BSP floor (a roof, a
    // bridge, a stair landing) a step past its edge with no walkable in
    // reach slides along the edge (precipice_slide). The outdoor ground is
    // below the terrain only on an interior cell's floor (a tunnel, a
    // cellar), so only a destination whose terrain lies out of step-down
    // reach, or a body on such a floor, can be one; ordinary steps skip the
    // BSP search.
    const destTerrain = services.terrain.getHeightAt(destX, destZ);
    if (destTerrain !== null && (state.floorY - destTerrain > services.stepDownHeight
      || !reachesLand(services, state.x, state.z, state.floorY)
      || (state.floorY < destTerrain - 0.01 && onCellFloorUnderTerrain(services, state.x, state.z, state.floorY)))) {
      const precipice = precipiceStep(services.outdoorCollision, state.x, state.z, state.floorY, adjX, adjZ,
        services.stepDownHeight, services.groundAt);
      if (precipice === 'collided') return [0, 0];
      if (precipice !== null) {
        [tryX, tryZ] = precipice;
        continue;
      }
    }

    // Step-down onto the terrain under the destination. A plane below the
    // feet is no contact, so transitional_insert steps down by
    // StepDownHeight (two half steps for a two-sphere body). A walkable
    // plane in reach keeps contact (main.ts's floor follow); one beyond it is
    // a walk-off (main.ts losesContact) — both accept the step as before.
    const destH = services.terrain.getHeightAt(destX, destZ);
    const startH = services.terrain.getHeightAt(state.x, state.z);
    if (destH === null || startH === null || destH >= startH - PHYSICS_EPSILON) return [adjX, adjZ];
    const destN = services.terrain.getTriangleNormalAt(destX, destZ);
    if (!destN || destN.y >= FLOOR_Z) return [adjX, adjZ];
    if (contact === undefined) contact = walkableTerrainContact(state.x, state.z, state.floorY, services);
    if (!contact) return [adjX, adjZ];
    const ground = services.groundAt?.(destX, destZ, contact.h) ?? null;
    if (ground !== null && Math.abs(ground - destH) > 0.01) return [adjX, adjZ]; // a BSP floor is the contact there
    // The step-down lands on an unwalkable plane (Normal.Z < walkable z), so
    // step_down fails and edge_slide runs. Within StepDownHeight the probe
    // made it the contact plane: cliff_slide along the walkable/unwalkable
    // crossing and retry the insert. Out of reach there is no contact and a
    // land cell sets no walkable polygon, so the step is Collided.
    if (contact.h - destH > services.stepDownHeight) return [0, 0];
    const slid = cliffSlide(adjX, adjZ, destN, contact.n);
    if (!slid) return [adjX, adjZ];
    services.outdoorCollision.collisionNormal = slid.normal;
    [tryX, tryZ] = slid.offset;
  }
  // Every attempt was Adjusted: ValidateTransition restores the start.
  return [0, 0];
}

/**
 * RECON.transition-stepup-stepdown-port.e — a grounded step that did not
 * step up runs the step down at its destination (transitional_insert); a
 * walkable in reach that the body does not fit on (a stair stringer running
 * under the floor above) gives no contact plane, and the step is Collided.
 */
function stepDownRefused(
  collider: MovementCollider, x: number, z: number, destX: number, destZ: number, floorY: number,
  services: MovementServices,
): boolean {
  if ((collider.lastStepUp ?? 0) > 0 || !collider.stepDownBlocked) return false;
  return collider.stepDownBlocked(x, z, destX, destZ, floorY, services.stepDownHeight);
}

/** Dungeon wall-slide for one horizontal delta, swept in retail transition steps. */
function dungeonAdjusted(
  collider: MovementCollider, state: MovementStepState, dx: number, dz: number, services: MovementServices,
): [number, number] {
  return withCreatures(services, collider, state, () => sweepTransition(collider, state.x, state.z, dx, dz,
    (x, z, sx, sz, slope) => dungeonAdjustedStep(collider, x, z, state.floorY, sx, sz, services, slope), services.slide, undefined,
    (x, z, climbed) => collider.getFloorNormal?.(x, z, state.floorY + climbed) ?? null));
}

/** One dungeon transition step: the wall slide, then the precipice rule. */
function dungeonAdjustedStep(
  collider: MovementCollider, x: number, z: number, floorY: number, dx: number, dz: number,
  services: MovementServices, slope: ContactSlope | null,
): [number, number] {
  let tryX = dx;
  let tryZ = dz;
  for (let attempt = 0; attempt < TRANSITION_INSERT_ATTEMPTS; attempt++) {
    const [adjX, adjZ] = collider.getAdjustedMovement(scratchProbe.set(x, floorY, z), tryX, tryZ, slope);
    if (adjX === 0 && adjZ === 0) return [0, 0];
    if (stepDownRefused(collider, x, z, x + adjX, z + adjZ, floorY, services)) return [0, 0];
    if (!services.edgeSlide || (collider.lastStepUp ?? 0) > 0) return [adjX, adjZ];
    const p = precipiceStep(collider, x, z, floorY, adjX, adjZ, services.stepDownHeight, services.dungeonGroundAt);
    if (p === null) return [adjX, adjZ];
    if (p === 'collided') return [0, 0];
    [tryX, tryZ] = p;
  }
  return [0, 0];
}

/**
 * RECON.transition-stepup-stepdown-port.b — CTransition::edge_slide @
 * 0050b3d0 for an EdgeSlide body (OBJECTINFO 0x200) on a walkable BSP
 * polygon. transitional_insert steps the destination down by
 * StepDownHeight; when no walkable is in reach, step_down fails and
 * edge_slide runs: with no contact plane it steps down from the current
 * position, finds the polygon the body stands on (SPHEREPATH::walkable) and
 * runs SPHEREPATH::precipice_slide @ 0050cc80: find_crossed_edge on that
 * polygon, the edge normal turned against the step, then
 * CSphere::slide_sphere along the edge on the floor's plane (offset
 * projected onto normal x floorNormal) and the insert retried. No crossed
 * edge, or a slide shorter than sqrt(EPSILON), is Collided. So the body
 * cannot walk off a roof, bridge or dungeon ledge; it jumps off.
 *
 * Returns null when the rule does not apply (a walkable in reach, the drop
 * not known, or the body not on a BSP floor — terrain's own branch and the
 * GAP.7 walk-off cover those), 'collided', or the slid (dx, dz).
 */
export function precipiceStep(
  collider: Pick<MovementCollider, 'precipiceEdge' | 'edgeSlideStep' | 'collisionNormal'>,
  x: number, z: number, floorY: number, dx: number, dz: number,
  stepDownHeight: number,
  groundAt: ((x: number, z: number, fromY: number) => number | null) | undefined,
): [number, number] | 'collided' | null {
  if (!groundAt || (!collider.precipiceEdge && !collider.edgeSlideStep)) return null;
  const destX = x + dx;
  const destZ = z + dz;
  // The floor under this transition step's start: floorY is the frame's,
  // and a sloped floor has moved on by the later substeps. A centre standing
  // past a ledge (edgeSlideStep lets it, by r / 2) has the drop under it: the
  // body still stands at floorY. A floor less than half StepDownHeight below
  // is no such drop: check_walkable's second look (half StepDownHeight lower)
  // would have stepped the body down onto it.
  const under = groundAt(x, z, floorY);
  const standY = under !== null && under >= floorY - stepDownHeight / 2 ? under : floorY;
  // A walkable within StepDownHeight under the destination: the step stands (or walks off onto it; see
  // DungeonCollision.edgeSlideStep for why that walk-off is kept). The cheap test every grounded step makes first.
  const ground = groundAt(destX, destZ, standY);
  if (ground !== null && standY - ground <= stepDownHeight) return null;
  let pe: { edge: Normal | null; floorNormal: Normal } | null;
  if (collider.edgeSlideStep) {
    // BUG.ledge-seam-edge-slide-stall: retail's step down at the destination and check_walkable decide, not the
    // floor under the destination's centre; edge_slide then takes the walkable that step down landed on.
    const r = collider.edgeSlideStep(x, z, standY, destX, destZ, stepDownHeight);
    if (r === null || r.ok) return null;
    pe = r;
  } else {
    pe = collider.precipiceEdge!(x, z, standY, destX, destZ);
  }
  if (!pe) return null;
  if (!pe.edge) return 'collided';
  // precipice_slide: turn the edge normal against the offset.
  let { x: ex, y: ey, z: ez } = pe.edge;
  if (ex * dx + ez * dz > 0) { ex = -ex; ey = -ey; ez = -ez; }
  // slide_sphere: direction = collisionNormal x contactPlane.N.
  const f = pe.floorNormal;
  const cx = ey * f.z - ez * f.y;
  const cy = ez * f.x - ex * f.z;
  const cz = ex * f.y - ey * f.x;
  const lenSq = cx * cx + cy * cy + cz * cz;
  if (lenSq < PHYSICS_EPSILON) return 'collided';
  const along = (cx * dx + cz * dz) / lenSq;
  const ox = cx * along;
  const oz = cz * along;
  if (ox * ox + cy * along * cy * along + oz * oz < PHYSICS_EPSILON) return 'collided';
  const hl = Math.hypot(ex, ez);
  collider.collisionNormal = hl > 0 ? { x: ex / hl, z: ez / hl } : null;
  return [ox, oz];
}

/**
 * RELEASE.gdle-npc-use-teleport — a server MoveTo's forward motion, moved
 * through the same collided transitions as keyed movement. Retail moves every
 * motion through CPhysicsObj::UpdateObjectInternal @ 005156b0
 * (UpdatePositionInternal, then transition(); a failed transition leaves the
 * frame where it was); MoveToManager::UseTime only issues the motion
 * commands. The walk used to be added straight along the heading after the
 * collided substeps, so a Use of a distant NPC walked through walls and
 * reported positions outside every cell (GDLE's AdjustPosition then lost the
 * cell, teleported the player back and cancelled the use).
 */
export function stepMoveToMotion(
  state: MovementStepState,
  yaw: number,
  speed: number,
  steps: readonly number[],
  services: MovementServices,
): { x: number; z: number } {
  let x = state.x;
  let z = state.z;
  // Airborne, the body follows its jump momentum (stepPlayerMovement's
  // airborne branch, already run by the frame's substeps), not the motion;
  // sliding off a walkable, the animation offset is zeroed
  // (RECON.transition-stepup-stepdown-port.a).
  if (state.airborne || (state.slideVelocity && !state.inDungeon)) return { x, z };
  const dirX = -Math.sin(yaw);
  const dirZ = -Math.cos(yaw);
  for (const stepDt of steps) {
    const r = stepPlayerMovement({ ...state, x, z }, dirX * speed * stepDt, dirZ * speed * stepDt, stepDt, services);
    x = r.x;
    z = r.z;
  }
  return { x, z };
}

/** What a flight carries between quanta besides the sliding normal, which the ground's transitions share (SlideState). */
export type AirState = Pick<AirCarry, 'stationary' | 'steep'> & {
  /** The lowest feet height at which this flight touched steep terrain (BodyQuantum.flyBody). */
  touchedY?: number;
};

/** What the air needs of the services: no walkable rules, no floor search. */
export type AirServices = Pick<MovementServices, 'dungeonCollision' | 'outdoorCollision' | 'water' | 'creatureObstacles' | 'slide'>;

export interface AirborneStep {
  x: number;
  z: number;
  feetY: number;
  /** The contact plane the body came down on (three.js axes); null = still in the air. */
  landed: { normal: Vec3; terrain: boolean } | null;
  /** COLLISIONINFO::collision_normal, three.js axes. */
  collisionNormal: Vec3 | null;
  /** The collision normal when it is not the landing's own plane: a wall met on the way down. */
  wallNormal: Vec3 | null;
  /** The horizontal offset left for a body that landed before the quantum's last step. */
  rest: { x: number; z: number } | null;
  air: AirState;
  /** AirMove.stopped. */
  stopped: boolean;
}

/**
 * BUG.airborne-hand-made-collision — the body's transition in the air: `offset` (three.js axes, metres) from its feet,
 * all three axes at once, through the same collision world and creatures as a grounded step (world/AirTransition.ts).
 * No step up, no edge slide and no floor search: retail runs those only for a body in contact.
 */
export function stepAirborne(
  at: { x: number; z: number; feetY: number; inDungeon: boolean }, offset: Vec3, air: AirState | null, services: AirServices,
): AirborneStep {
  const collider = at.inDungeon ? services.dungeonCollision : services.outdoorCollision;
  if (!collider?.airTransition) {
    return {
      x: at.x + offset.x, z: at.z + offset.z, feetY: at.feetY + offset.y,
      landed: null, collisionNormal: null, wallNormal: null, rest: null, air: { stationary: 0, steep: null }, stopped: false,
    };
  }
  const undo = services.creatureObstacles?.(collider, at.x, at.z, CREATURE_OBSTACLE_RANGE);
  let m: AirMove;
  try {
    const n = services.slide?.slidingNormal ?? null;
    m = collider.airTransition(
      { x: at.x, y: at.z, z: at.feetY }, { x: offset.x, y: offset.z, z: offset.y },
      { slidingNormal: n ? { x: n.x, y: n.z } : null, stationary: air?.stationary ?? 0, steep: air?.steep ?? null },
      at.inDungeon ? undefined : (x, y) => services.water.blockWaterTypeAt(x, y) === LandWaterType.EntirelyWater,
    );
  } finally {
    undo?.();
  }
  const s = m.carry.slidingNormal;
  if (services.slide) services.slide.slidingNormal = s ? { x: s.x, z: s.y } : null;
  const three = (v: AirVec | null): Vec3 | null => (v ? { x: v.x, y: v.z, z: v.y } : null);
  const landed = m.landed ? { normal: three(m.landed.normal)!, terrain: m.landed.terrain } : null;
  return {
    x: m.at.x, z: m.at.y, feetY: m.at.z, landed,
    collisionNormal: three(m.collisionNormal),
    wallNormal: m.collisionNormal === m.landed?.normal ? null : three(m.collisionNormal),
    rest: landed && m.rest ? { x: m.rest.x, z: m.rest.y } : null,
    air: { stationary: m.carry.stationary, steep: m.carry.steep }, stopped: m.stopped,
  };
}

/** The feet sphere a transition is cut into steps by. */
const stepRadius = (c: MovementCollider | null): number => c?.transitionSphereRadius ?? c?.playerRadius ?? 0.48;

/**
 * Where a body in the air at `at` gets to when it keeps going (dx, dz) at that height, a sphere radius a frame, sliding
 * along the walls it meets: the jump planner's look at whether the way is open.
 */
export function airGlide(at: { x: number; z: number; feetY: number; inDungeon: boolean }, dx: number, dz: number, services: MovementServices): { x: number; z: number } {
  const sv = { ...services, slide: { slidingNormal: null } };
  const n = Math.max(1, Math.ceil(Math.hypot(dx, dz) / stepRadius(at.inDungeon ? sv.dungeonCollision : sv.outdoorCollision)));
  let { x, z } = at;
  for (let i = 0; i < n; i++) {
    for (let tries = 0; tries < 2; tries++) {
      const s = stepAirborne({ ...at, x, z }, { x: dx / n, y: 0, z: dz / n }, null, sv);
      const moved = s.x !== x || s.z !== z;
      x = s.x;
      z = s.z;
      if (moved) break;
    }
  }
  return { x, z };
}

/** airRise's look for what is over the head: its stride, and how close it comes to it (m). */
const RISE_LOOK_M = 0.1;
const RISE_NEAR_M = 0.01;

/** The feet height a body rising straight up from `at` toward `toY` is stopped at, null when nothing is over it. */
export function airRise(at: { x: number; z: number; feetY: number; inDungeon: boolean }, toY: number, services: MovementServices): number | null {
  let look = RISE_LOOK_M;
  for (let y = at.feetY; y < toY;) {
    const next = Math.min(toY, y + look);
    const s = stepAirborne({ ...at, feetY: y }, { x: 0, y: next - y, z: 0 }, null, { ...services, slide: undefined });
    if (s.feetY > y) y = next;
    else if (look <= RISE_NEAR_M) return y;
    else look /= 2;
  }
  return null;
}

/**
 * One substep of a body on the ground (stepAirborne is the air's). `moveDeltaX/Z` is the camera
 * controller's input motion this substep; `stepDt` the substep's seconds.
 */
export function stepPlayerMovement(
  state: MovementStepState,
  moveDeltaX: number,
  moveDeltaZ: number,
  stepDt: number,
  services: MovementServices,
): MovementStepResult {
  const pull = state.pull ?? null;
  if (state.slideVelocity && !state.inDungeon) {
    const slid = stepSlide(state, state.slideVelocity, stepDt, services);
    if (!pull) return slid;
    const pulled = stepGrounded({ ...state, x: slid.x, z: slid.z, slideVelocity: null }, pull.x, pull.z, services);
    return { ...slid, x: pulled.x, z: pulled.z };
  }
  if (pull) { moveDeltaX = pull.x; moveDeltaZ = pull.z; }

  // BUG.remote-running-jump-snapback — UpdatePhysicsInternal's velocity
  // (calc_friction on the walkable) joins the animation's offset in the
  // frame UpdateObjectInternal transitions as one move.
  let coast: ReturnType<typeof coastQuantum> | null = null;
  if (state.groundVelocity) {
    coast = coastQuantum(state.groundVelocity, stepDt);
    moveDeltaX += coast.dx;
    moveDeltaZ += coast.dz;
    if (state.inDungeon && services.dungeonCollision) services.dungeonCollision.collisionNormal = null;
    else if (!state.inDungeon) services.outdoorCollision.collisionNormal = null;
  }
  const collider = state.inDungeon ? services.dungeonCollision : services.outdoorCollision;
  let r: MovementStepResult;
  // A coast or a sticky pull is its own velocity, spent a frame at a time: those frames stay single steps.
  if (services.quantum && services.slide && collider && !pull && !coast) {
    r = moveInQuantum(services.quantum, services.slide, collider, state, moveDeltaX, moveDeltaZ, stepDt,
      (from, dx, dz) => stepGrounded(from === state ? state : { ...state, x: from.x, z: from.z, floorY: from.floorY }, dx, dz, services));
  } else {
    if (services.quantum) services.quantum.open = null;
    r = stepGrounded(state, moveDeltaX, moveDeltaZ, services);
  }
  if (pull) r.revertCamera = true; // the camera's own move was not made
  if (coast) {
    // handle_all_collisions: a wall the move ran into bounces the velocity.
    const wall = state.inDungeon ? services.dungeonCollision?.collisionNormal : services.outdoorCollision.collisionNormal;
    r.groundVelocity = coast.velocity && wall ? bounceGroundVelocity(coast.velocity, wall) : coast.velocity;
    r.coastMoved = { x: coast.dx, z: coast.dz };
  }
  return r;
}

function stepGrounded(state: MovementStepState, moveDeltaX: number, moveDeltaZ: number, services: MovementServices): MovementStepResult {
  let x = state.x;
  let z = state.z;
  let revertCamera = false;
  // Wall collision — wall-sliding for buildings and dungeon walls.
  // checkPos.y is the floor Y; DungeonCollision.getAdjustedMovement
  // tests the DAT-sourced dual body spheres (LOWER_SPHERE_HEIGHT /
  // UPPER_SPHERE_HEIGHT) stacked above it, not a single guessed point.
  if (state.inDungeon && services.dungeonCollision && (moveDeltaX !== 0 || moveDeltaZ !== 0)) {
    const [adjX, adjZ] = dungeonAdjusted(services.dungeonCollision, state, moveDeltaX, moveDeltaZ, services);
    x += adjX;
    z += adjZ;
    revertCamera = true;
  } else if (!state.inDungeon && (moveDeltaX !== 0 || moveDeltaZ !== 0)) {
    const [adjX, adjZ] = outdoorAdjusted(state, moveDeltaX, moveDeltaZ, services);
    x += adjX;
    z += adjZ;
  } else {
    x += moveDeltaX;
    z += moveDeltaZ;
  }

  // Creatures collide inside the transitions above (withCreatures). Only a
  // substep the player itself moves runs one — VERIFY.position-drift-beside-
  // fighting-creature.a: retail CPhysicsObj::UpdateObjectInternal only
  // set_frame()s an unmoved object, and another object's transition stops
  // that mover without displacing us, so a creature walking into a standing
  // player never moves the player.
  return { x, z, revertCamera };
}

/**
 * RECON.transition-stepup-stepdown-port.a — a substep in contact with an
 * unwalkable terrain face (SteepSlide.ts): the held keys move nothing
 * (UpdatePositionInternal zeroes the animation offset off a walkable), the
 * gravity offset is projected onto the face (adjust_offset) and collided like
 * any transition. A wall's collision normal bounces the velocity
 * (handle_all_collisions) and one that refuses the move stops it
 * (ObjectInfo.StopVelocity). Another steep face does neither
 * (BUG.steep-gully-slide-stuck): validate_walkable @ 0050d010 lifts a body in
 * Contact and off a walkable onto the triangle under it and sets no collision
 * normal, so the slide goes on down that face.
 */
function stepSlide(state: MovementStepState, velocity: Vec3, stepDt: number, services: MovementServices): MovementStepResult {
  const n = services.terrain.getTriangleNormalAt(state.x, state.z);
  if (!n) {
    return { x: state.x, z: state.z, revertCamera: true, slide: { velocity, moved: false, crossed: false, feetY: null } };
  }
  const step = slideStep(velocity, n, stepDt);
  const [ax, az] = outdoorAdjusted(state, step.offset.x, step.offset.z, services);
  // The plane's horizontal normal points downhill: a face rises along the move when the move opposes it.
  let crossed = false;
  if (ax !== 0 || az !== 0) {
    const dest = services.terrain.getTriangleNormalAt(state.x + ax, state.z + az);
    crossed = !!dest && dest.y < FLOOR_Z && ax * dest.x + az * dest.z < 0;
  }
  // Stationary = the collision world refused a real offset. An offset under
  // F_EPSILON (a slide from rest on a near-vertical face, at our sub-1/30 s
  // quanta — SteepSlide.ts's deviation note) is not a blocked transition.
  const requested = Math.hypot(step.offset.x, step.offset.z);
  const moved = requested < F_EPSILON || ax !== 0 || az !== 0;
  let v = step.velocity;
  if (!moved) {
    v = { x: 0, y: 0, z: 0 };
  } else {
    const wall = services.outdoorCollision.collisionNormal;
    if (wall) v = bounceVelocity(v, { x: wall.x, y: 0, z: wall.z });
  }
  const x = state.x + ax, z = state.z + az;
  return { x, z, revertCamera: true, slide: { velocity: v, moved, crossed, feetY: services.terrain.getHeightAt(x, z) } };
}
