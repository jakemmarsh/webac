/**
 * BUG.airborne-hand-made-collision — the transition of a body in the air, ported as retail runs it: one 3-D offset
 * per physics quantum, swept through the world once.
 *
 * The client used to split it: a sideways step at the feet height (with the ground's step up, which retail runs only
 * for a body in contact), a separate straight-up ceiling test, and a landing decided by a FLOOR SEARCH, whose stair
 * window reaches above the feet. So a jump was lifted onto ledges and the storey over it, landed while still rising,
 * and kept its whole speed after meeting a wall or a sloped ceiling. webac#44 was one instance of it.
 *
 * End of retail (the 1999 client has the same functions: transitional_insert @ 0x00448a70, handle_all_collisions
 * @ 0x00436650), and ACE's port of them (Physics/Animation/Transition.cs):
 *  - CTransition::find_transitional_position @ 0050bdf0: the offset in steps no longer than the sphere radius
 *    (calc_num_steps @ 0050a0b0), each through adjust_offset @ 0050a370 (the part into the sliding normal is taken
 *    away; the sliding normal is then cleared) and transitional_insert @ 0050b6f0;
 *  - without Contact there is no step up, no step down and no edge slide. The feet sphere meeting a face
 *    (SPHEREPATH::set_collide) looks for a walkable to rest on, back along the movement (find_walkable, allowance
 *    LandingZ), and the body lands where it fits (a Placement insert); otherwise the step is undone. The head sphere
 *    meeting a face undoes the step. Both leave the face's normal as the collision normal;
 *  - CTransition::validate_transition @ 0050aa70: the collision normal's horizontal part is the next step's sliding
 *    normal; a transition that ends where it began counts frames_stationary_fall, the third stands the body;
 *  - CPhysicsObj::handle_all_collisions @ 00514780: the velocity into the collision normal is taken away (elasticity
 *    0.05), or all of it from the second stationary transition on.
 *
 * Two deviations. The transition that starts a jump still knows the plane the body stood on, and retail zeroes the
 * whole velocity when that first one is blocked (OBJECTINFO::stop_velocity); ours only bounces it. An obstacle the
 * body already overlaps does not stop it moving out (AirWorld.insert).
 *
 * Axes: AC (x east, y north, z up). A position is the body's origin: its feet plus the few millimetres retail's
 * spheres float over the ground (DungeonCollision.restFloat).
 */
import { FLOOR_WALKABLE_Z } from '@ac/shared';
import { bounceVelocity, STATIONARY_STUCK_FRAMES } from '../player/SteepSlide.js';

export interface AirVec { x: number; y: number; z: number }

/** F_EPSILON. */
const EPSILON = 0.0002;
/** z_for_landing: a face steeper than this is no landing. */
export const LANDING_Z = 0.0871557;
/** CTransition::transitional_insert(3). */
const INSERT_ATTEMPTS = 3;
/** find_transitional_position gives up past this many steps. */
const MAX_STEPS = 1000;

const dot = (a: AirVec, b: AirVec): number => a.x * b.x + a.y * b.y + a.z * b.z;

export type InsertState = 'ok' | 'adjusted' | 'collided';

/** SPHEREPATH and COLLISIONINFO for one step. */
export interface AirPath {
  /** global_curr_center's origin: where the step began. */
  readonly cur: AirVec;
  /** check_pos: where it is being tried. */
  check: AirVec;
  /** set_collide: a face stopped the feet; the insert now looks for the walkable to rest on. */
  collide: boolean;
  /** The body is in contact with a steep face: an insert returns at the first face its feet meet (steepInsert steps or slides). */
  onSteep: boolean;
  walkInterp: number;
  stepUpNormal: AirVec;
  /** contact_plane. */
  contact: AirContact | null;
  collisionNormal: AirVec | null;
}

export interface AirContact {
  normal: AirVec;
  /** The land cell's own terrain, not a building's, a cell's or an object's face. */
  terrain: boolean;
}

/** What the body flies through (DungeonCollision). */
export interface AirWorld {
  /** The feet sphere's radius: calc_num_steps' step length. */
  readonly radius: number;
  /** One pass of insert_into_cell + check_other_cells at `path.check`. */
  insert(path: AirPath): InsertState;
  /** The Placement insert at `at`, for a step that began at `from`. */
  fits(at: AirVec, from: AirVec): boolean;
  /** A step of the transition ended at `at`; the next one starts there. */
  stepped?(at: AirVec): void;
}

/** What a body in the air carries from one transition to the next (CPhysicsObj::transient_state). */
export interface AirCarry {
  /** sliding_normal (horizontal, unit), null = none. */
  slidingNormal: { x: number; y: number } | null;
  /** frames_stationary_fall. */
  stationary: number;
  /**
   * In contact with a face too steep to stand on (contact_plane.N.z < FloorZ) of a building, cell or object: the body
   * stays off its feet and the next offset runs along the face. The terrain's steep faces are player/SteepSlide.ts's.
   */
  steep: AirVec | null;
}

/**
 * CPhysicsObj::check_contact @ 0050f5b0, asked by get_object_info @ 00511cc0 before every transition with the velocity
 * the quantum's gravity already changed: a body moving off the face it touches is no longer in contact with it.
 * Without it a jump that had met a wall's battered foot, and then the upright wall over it, was brought back down to
 * the foot every quantum: it glided along the wall with no fall (Yaraq 0xDA55001D, frames under ~10 ms).
 */
export function airInContact<T extends { steep: AirVec | null }>(air: T | null | undefined, velocity: AirVec): T | null {
  return air?.steep && dot(velocity, air.steep) > EPSILON ? { ...air, steep: null } : air ?? null;
}

export function initialAirCarry(): AirCarry {
  return { slidingNormal: null, stationary: 0, steep: null };
}

/** transitional_insert's step up and step down for a body in contact but off a walkable. */
const STEEP_STEP = 0.04;

export interface AirMove {
  at: AirVec;
  landed: AirContact | null;
  /** The last collision normal, kept over the whole transition. */
  collisionNormal: AirVec | null;
  carry: AirCarry;
  /** All of the velocity goes: a second stationary transition, or a steep face's body stopped (OBJECTINFO::stop_velocity). */
  stopped: boolean;
  /** Landed before the last step: the horizontal offset left for a body on the ground. */
  rest: { x: number; y: number } | null;
}

export function setCollide(path: AirPath, normal: AirVec): InsertState {
  path.collide = true;
  path.stepUpNormal = normal;
  path.walkInterp = 1;
  return 'adjusted';
}

/** transitional_insert for a body without Contact: where the step ends, or false when it is undone. */
function transitionalInsert(world: AirWorld, path: AirPath): boolean {
  let state: InsertState = 'ok';
  let backup = path.check;
  for (let i = 0; i < INSERT_ATTEMPTS; i++) {
    const collided = path.collide;
    state = world.insert(path);
    if (state === 'collided') return false;
    if (!collided && path.collide) backup = path.check;
    if (state === 'adjusted') continue;
    if (!path.collide) return true;
    path.collide = false;
    if (path.contact && world.fits(path.check, path.cur)) return true;
    path.check = backup;
    path.contact = null;
    path.collisionNormal = path.stepUpNormal;
    return false;
  }
  return state === 'ok';
}

/** The plane found going STEEP_STEP down from `from`, with the body fitting on it, set on `path`. */
function steepStepDown(world: AirWorld, path: AirPath, from: AirVec): boolean {
  const down: AirPath = { ...path, cur: from, check: { ...from, z: from.z - STEEP_STEP }, collide: true, onSteep: false, walkInterp: 1, contact: null };
  world.insert(down);
  if (!down.contact || down.contact.normal.z < LANDING_Z || !world.fits(down.check, path.cur)) return false;
  path.check = down.check;
  path.contact = down.contact;
  return true;
}

/**
 * transitional_insert for a body in contact with a face it cannot stand on: a face its feet meet is stepped onto when
 * it is within STEEP_STEP (CTransition::step_up @ 0050b2f0 with no OnWalkable), else, like one its head meets, slid
 * along (CSphere::slide_sphere @ 00537440: the crease the two faces make).
 */
function steepInsert(world: AirWorld, path: AirPath, steep: AirVec): boolean {
  for (let i = 0; i < INSERT_ATTEMPTS; i++) {
    path.collide = false;
    const state = world.insert(path);
    let n: AirVec | null = null;
    if (path.collide) {
      path.collide = false;
      n = path.stepUpNormal;
      if (steepStepDown(world, path, { ...path.check, z: path.check.z + STEEP_STEP })) return true;
    } else if (state === 'collided') {
      if (!path.collisionNormal) return false;
      n = path.collisionNormal;
    } else if (state === 'ok') {
      if (!path.contact) steepStepDown(world, path, path.check);
      return true;
    }
    if (!n) continue;
    path.collisionNormal = n;
    path.contact = null;
    const d = { x: path.check.x - path.cur.x, y: path.check.y - path.cur.y, z: path.check.z - path.cur.z };
    const crease = { x: n.y * steep.z - n.z * steep.y, y: n.z * steep.x - n.x * steep.z, z: n.x * steep.y - n.y * steep.x };
    const len2 = dot(crease, crease);
    const k = len2 >= EPSILON ? dot(crease, d) / len2 : 0;
    const o = len2 >= EPSILON ? { x: crease.x * k, y: crease.y * k, z: crease.z * k }
      : { x: d.x - n.x * dot(n, d), y: d.y - n.y * dot(n, d), z: d.z - n.z * dot(n, d) };
    if (len2 >= EPSILON ? dot(o, o) < EPSILON : dot(n, steep) < 0) return false;
    path.check = { x: path.cur.x + o.x, y: path.cur.y + o.y, z: path.cur.z + o.z };
  }
  return false;
}

/** find_transitional_position for a body in the air: `offset` from `from`. */
export function airTransition(world: AirWorld, from: AirVec, offset: AirVec, carry: AirCarry): AirMove {
  let cur = from;
  let sliding: AirVec | null = carry.slidingNormal ? { x: carry.slidingNormal.x, y: carry.slidingNormal.y, z: 0 } : null;
  let stationary = carry.stationary;
  let collisionNormal: AirVec | null = null;
  let contact: AirContact | null = null;
  let rest: AirMove['rest'] = null;
  let steep = carry.steep;
  let stopped = false;
  /** Steep terrain met by an earlier step: the steps left run along it. */
  let slope: AirVec | null = null;
  const length = Math.sqrt(dot(offset, offset));
  // UpdateObjectInternal @ 0x005156b0 runs no transition for a body that has not moved: gravity takes it up again.
  const still: AirMove = { at: from, landed: null, collisionNormal: null, carry, stopped: false, rest: null };
  if (length === 0) return still;
  const ratio = length / world.radius;
  const steps = ratio > 1 ? Math.ceil(ratio) : 1;
  const step = { x: offset.x / steps, y: offset.y / steps, z: offset.z / steps };
  for (let i = 0; i < steps && steps <= MAX_STEPS; i++) {
    let o = step;
    if (sliding && dot(o, sliding) >= 0) sliding = null;
    const face = steep ?? slope;
    if (face && sliding) {
      // Both: along the crease between them.
      const c = { x: face.y * sliding.z - face.z * sliding.y, y: face.z * sliding.x - face.x * sliding.z, z: face.x * sliding.y - face.y * sliding.x };
      const len2 = dot(c, c);
      const k = len2 < EPSILON * EPSILON ? 0 : dot(c, o) / len2;
      o = { x: c.x * k, y: c.y * k, z: c.z * k };
    } else if (face || sliding) {
      const n = (face ?? sliding)!;
      const into = dot(o, n);
      if (into <= 0) o = { x: o.x - n.x * into, y: o.y - n.y * into, z: o.z - n.z * into };
      // Plane::snap_to_plane: off a contact plane it is brought back down onto it.
      else if (face) o = { ...o, z: -(o.x * n.x + o.y * n.y) / n.z };
    }
    const wedged = Math.sqrt(dot(o, o)) < EPSILON;
    if (wedged && i > 0) break;
    // find_transitional_position fails here and leaves everything as it was, for good when a steep face and a wall
    // facing it take the whole fall: that counts as a stationary transition, so the body is stood up as any stuck one is.
    if (wedged && !steep) return still;
    sliding = null;
    const path: AirPath = {
      cur, check: { x: cur.x + o.x, y: cur.y + o.y, z: cur.z + o.z },
      collide: false, onSteep: steep !== null, walkInterp: 1, stepUpNormal: { x: 0, y: 0, z: 0 }, contact: null, collisionNormal,
    };
    const ok = wedged ? false : steep ? steepInsert(world, path, steep) : transitionalInsert(world, path);
    // A terrain contact stays set through a refused step (transitional_insert's Adjusted): only a step that stands lands.
    contact = ok ? path.contact : null;
    collisionNormal = path.collisionNormal ?? (ok ? null : { x: 0, y: 0, z: 1 });
    const moved = ok && (path.check.x !== cur.x || path.check.y !== cur.y || path.check.z !== cur.z);
    if (ok) cur = path.check;
    // Refused: the body keeps the face it is on, and loses its velocity.
    if (steep && !ok) stopped = true;
    if (collisionNormal) {
      const h = Math.hypot(collisionNormal.x, collisionNormal.y);
      sliding = h < EPSILON ? null : { x: collisionNormal.x / h, y: collisionNormal.y / h, z: 0 };
    }
    stationary = moved ? 0 : Math.min(STATIONARY_STUCK_FRAMES, stationary + 1);
    if (stationary === STATIONARY_STUCK_FRAMES) {
      contact = { normal: { x: 0, y: 0, z: 1 }, terrain: false };
      collisionNormal = { x: 0, y: 0, z: 1 };
    }
    const left = steps - 1 - i;
    slope = contact?.terrain && contact.normal.z < FLOOR_WALKABLE_Z && left > 0 ? contact.normal : null;
    if (slope) contact = null;
    if (contact && (contact.terrain || contact.normal.z >= FLOOR_WALKABLE_Z)) {
      if (left > 0 && stationary === 0) rest = { x: step.x * left, y: step.y * left };
      break;
    }
    if (ok && !slope) steep = contact ? (contact as AirContact).normal : null;
    contact = null;
    if (stationary > 0) break;
    if (i < steps - 1) world.stepped?.(cur);
  }
  return {
    at: cur, landed: contact, collisionNormal, rest, stopped: stopped || stationary > 1,
    carry: {
      slidingNormal: sliding ? { x: sliding.x, y: sliding.y } : null, stationary,
      steep: contact ? null : steep,
    },
  };
}

/** handle_all_collisions: the velocity after the transition. */
export function airVelocityAfter(velocity: AirVec, collisionNormal: AirVec | null, stopped = false): AirVec {
  if (stopped) return { x: 0, y: 0, z: 0 };
  return collisionNormal ? bounceVelocity(velocity, collisionNormal) : velocity;
}

/** What a sphere or cylinder obstacle does to one body sphere pair (centres in the same axes as the obstacle). */
export interface BodySpheres {
  /** The feet and head spheres' centre heights over the origin. */
  heights: readonly number[];
  radius: number;
}

/** CCylSphere::intersects_sphere @ 0053b440 for a body without contact: its feet land on the top, its head stops. */
export function airInsertCylinder(
  path: AirPath, body: BodySpheres, cyl: { x: number; y: number; bottom: number; top: number; radius: number },
): InsertState {
  const radsum = cyl.radius - EPSILON + body.radius;
  const { cur, check } = path;
  const dx = check.x - cyl.x, dy = check.y - cyl.y;
  const d2 = dx * dx + dy * dy;
  if (d2 > radsum * radsum) return 'ok';
  const spans = (z: number): boolean => z >= cyl.bottom - (body.radius - EPSILON) && z <= cyl.top + (body.radius - EPSILON);
  const cx = cur.x - cyl.x, cy = cur.y - cyl.y;
  const c2 = cx * cx + cy * cy;
  const hits = body.heights.map((h) => spans(check.z + h) && !(c2 <= radsum * radsum && spans(cur.z + h) && d2 >= c2));
  if (!hits.some(Boolean)) return 'ok';
  if (path.collide) {
    const mz = cur.z - check.z;
    if (Math.abs(mz) < EPSILON) return 'collided';
    const t = (cyl.top + body.radius - (check.z + body.heights[0])) / mz;
    const ox = (cur.x - check.x) * t, oy = (cur.y - check.y) * t;
    if ((ox + dx) ** 2 + (oy + dy) ** 2 > radsum * radsum) return 'ok';
    const interp = (1 - t) * path.walkInterp;
    if (interp >= path.walkInterp || interp < -0.1) return 'collided';
    path.walkInterp = interp;
    path.contact = { normal: { x: 0, y: 0, z: 1 }, terrain: false };
    path.check = { x: check.x + ox, y: check.y + oy, z: check.z + mz * t };
    return 'adjusted';
  }
  // CCylSphere::normal_of_collision: its side when the body came from beside it, else its top or bottom.
  const c = Math.sqrt(c2);
  const normal = c2 > radsum * radsum ? { x: cx / c, y: cy / c, z: 0 } : { x: 0, y: 0, z: check.z - cur.z <= 0 ? 1 : -1 };
  if (hits[0]) return setCollide(path, normal);
  path.collisionNormal = normal;
  return 'collided';
}

/** CSphere::intersects_sphere @ 00537a80 for a body without contact. A creature is never landed on. */
export function airInsertSphere(
  path: AirPath, body: BodySpheres, sph: { x: number; y: number; z: number; radius: number; creature: boolean },
): InsertState {
  const radsum = sph.radius + body.radius - EPSILON;
  const { cur, check } = path;
  const from = (p: AirVec, h: number): AirVec => ({ x: p.x - sph.x, y: p.y - sph.y, z: p.z + h - sph.z });
  const hits = body.heights.map((h) => {
    const d = from(check, h), c = from(cur, h);
    const d2 = dot(d, d), c2 = dot(c, c);
    return d2 <= radsum * radsum && !(c2 <= radsum * radsum && d2 >= c2);
  });
  if (path.collide) {
    if (sph.creature || !hits.some(Boolean)) return 'ok';
    const disp = from(check, body.heights[0]);
    const m = { x: cur.x - check.x, y: cur.y - check.y, z: cur.z - check.z };
    const reach = radsum + EPSILON;
    const len2 = dot(m, m);
    if (len2 < EPSILON) return 'collided';
    const diff = -dot(m, disp);
    let t = Math.sqrt(diff * diff - (dot(disp, disp) - reach * reach) * len2) + diff;
    if (t > 1) t = diff * 2 - t;
    const time = t / len2;
    const interp = (1 - time) * path.walkInterp;
    if (!(interp < path.walkInterp && interp >= -0.1)) return 'collided';
    const n = { x: (disp.x + m.x * time) / reach, y: (disp.y + m.y * time) / reach, z: (disp.z + m.z * time) / reach };
    if (n.z <= LANDING_Z) return 'ok';
    path.walkInterp = interp;
    path.contact = { normal: n, terrain: false };
    path.check = { x: check.x + m.x * time, y: check.y + m.y * time, z: check.z + m.z * time };
    return 'adjusted';
  }
  const hit = hits.indexOf(true);
  if (hit < 0) return 'ok';
  const c = from(cur, body.heights[hit]);
  const len = Math.sqrt(dot(c, c));
  if (len < EPSILON) return 'collided';
  const normal = { x: c.x / len, y: c.y / len, z: c.z / len };
  if (hit === 0) return setCollide(path, normal);
  path.collisionNormal = normal;
  return 'collided';
}

/**
 * CLandCell::find_env_collisions @ 00532f20 → OBJECTINFO::validate_walkable @ 0050d010 for a body without contact:
 * the feet sphere's lowest point under the terrain plane is lifted onto it, however steep it is.
 */
export function airInsertTerrain(
  path: AirPath, body: BodySpheres, terrain: { height: number; normal: AirVec; waterDepth: number },
): InsertState {
  const n = terrain.normal;
  if (!(n.z > 0)) return 'ok';
  const low = path.check.z + body.heights[0] - body.radius;
  const dist = (low - terrain.height) * n.z + terrain.waterDepth;
  if (dist > EPSILON) return 'ok';
  path.contact = { normal: n, terrain: true };
  path.collisionNormal = n;
  if (dist >= -EPSILON) return 'ok';
  path.check = { ...path.check, z: path.check.z - dist / n.z };
  return 'adjusted';
}
