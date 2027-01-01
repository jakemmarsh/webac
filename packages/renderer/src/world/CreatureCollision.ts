/**
 * Whether, and how wide, a server creature / player blocks our character —
 * ACE PhysicsObj.FindObjCollisions (Physics/PhysicsObj.cs:381-455) for a
 * moving player against a live object:
 *
 *  - an Ethereal object (PhysicsState 0x4) never stops us (the collision is
 *    recorded as ObstructionEthereal and passed through);
 *  - player vs player is exempt unless both are PK or both PK-Lite
 *    (`exemption`, PhysicsObj.cs:402-404) — non-PKs walk through each other;
 *  - otherwise the object's Setup CylSpheres, else its Spheres, scaled by the
 *    object's scale (CylSphere/Sphere.IntersectsSphere(pos, scale)); an
 *    object with neither is walk-through. NOT the Setup's bounding Radius —
 *    that is PartArray.GetRadius, the melee/use distance term.
 */
import { ObjectDescriptionFlag, PhysicsState } from '@ac/shared';
import { SourceSet, type CollisionKey, type DungeonCollision } from './DungeonCollision.js';
import { addObjectCollision, type AcQuat, type AcVec3, type ObjectPhysicsModel } from './ObjectCollision.js';

export interface CollisionShapeSource {
  cylSpheres: { radius: number }[];
  spheres: { radius: number }[];
}

/** The horizontal blocking radius (metres): the widest cylsphere, else sphere, × scale. */
export function creatureBlockRadius(setup: CollisionShapeSource | null, scale = 1): number {
  if (!setup) return 0;
  const shapes = setup.cylSpheres.length ? setup.cylSpheres : setup.spheres;
  let r = 0;
  for (const s of shapes) r = Math.max(r, s.radius);
  return r * (scale || 1);
}

/** A Setup sphere in the object's frame, × scale: centre (m) and radius (m). */
export interface PhysicsSphere { x: number; y: number; z: number; radius: number }

/**
 * The Setup's Spheres × scale — the shape a server transition tests for an
 * object with no cylspheres and no physics BSP (a portal: Setup 0x020001B3
 * has one sphere, r 1.357 at z 1.42), and the moving player's own shape
 * (CPhysicsObj::GetSphere; the human Setup 0x02000001: r 0.48 at z 0.475 and
 * 1.35). Empty when the Setup can't load or has none.
 */
export function setupPhysicsSpheres(
  setup: { spheres?: { origin?: { x: number; y: number; z: number }; radius: number }[] } | null | undefined,
  scale = 1,
): PhysicsSphere[] {
  if (!setup?.spheres) return [];
  const s = scale || 1;
  return setup.spheres
    .filter((sp) => sp.radius > 0)
    .map((sp) => ({ x: (sp.origin?.x ?? 0) * s, y: (sp.origin?.y ?? 0) * s, z: (sp.origin?.z ?? 0) * s, radius: sp.radius * s }));
}

/**
 * What a body touches of an object with no physics BSP (CPhysicsObj::is_touching's test: its cylspheres, else its spheres,
 * x scale), as one upright cylinder about its middle: the radius, and the heights it spans. An acid floor (Setup
 * 0x020007A7) is one cylsphere, r 6.71 and 1.48 high, while its Setup radius reads 9.5. Null: no shape, never touched.
 */
export function setupTouchShape(
  setup: { cylSpheres?: { origin?: { x: number; y: number; z: number }; radius: number; height: number }[]; spheres?: { origin?: { x: number; y: number; z: number }; radius: number }[] } | null | undefined,
  scale = 1,
): { r: number; lo: number; hi: number } | null {
  const s = scale || 1;
  const cyl = setup?.cylSpheres?.filter((c) => c.radius > 0) ?? [];
  const parts = cyl.length
    ? cyl.map((c) => ({ o: c.origin, r: c.radius, lo: c.origin?.z ?? 0, hi: (c.origin?.z ?? 0) + c.height }))
    : (setup?.spheres ?? []).filter((p) => p.radius > 0).map((p) => ({ o: p.origin, r: p.radius, lo: (p.origin?.z ?? 0) - p.radius, hi: (p.origin?.z ?? 0) + p.radius }));
  if (!parts.length) return null;
  return {
    r: Math.max(...parts.map((p) => Math.hypot(p.o?.x ?? 0, p.o?.y ?? 0) + p.r)) * s,
    lo: Math.min(...parts.map((p) => p.lo)) * s, hi: Math.max(...parts.map((p) => p.hi)) * s,
  };
}

/**
 * SWEEP1006B.world-objects.remote-objects-radius-height-are — the object's
 * bounding cylinder as retail's physics reads it for EVERY object with a part
 * array (not only creatures): CPartArray::GetRadius @ 005180a0 /
 * GetHeight @ 005180b0 return `setup->radius|height * scale.z`, where scale is
 * the ObjScale (CPhysicsObj::SetScaleInternal @ 00511bb0). No part array
 * (Setup unresolved) → 0 (CPhysicsObj::GetRadius/GetHeight @ 0050e9c0/0050e9e0).
 * This is the MoveToObject / melee / range-check distance term
 * (CPhysicsObj::MoveToObject @ 00512860), not the blocking shape.
 */
export function partArrayCylinder(
  setup: { radius?: number; height?: number } | null | undefined,
  scale = 1,
): { radius: number; height: number } {
  if (!setup) return { radius: 0, height: 0 };
  const s = scale || 1;
  return { radius: (setup.radius ?? 0) * s, height: (setup.height ?? 0) * s };
}

const PK = ObjectDescriptionFlag.PlayerKiller;
const PKL = ObjectDescriptionFlag.PkLiteStatus;

/** Does this object stop our character at all (before its shape is tested)? */
export function blocksLocalPlayer(obj: { physicsState: number; objectDescFlags: number }, localDescFlags: number): boolean {
  if (obj.physicsState & PhysicsState.Ethereal) return false;
  if (obj.objectDescFlags & ObjectDescriptionFlag.Player) {
    const bothPk = (obj.objectDescFlags & PK) !== 0 && (localDescFlags & PK) !== 0;
    const bothPkl = (obj.objectDescFlags & PKL) !== 0 && (localDescFlags & PKL) !== 0;
    return bothPk || bothPkl;
  }
  return true;
}

/** A blocking object near the player — a creature, a closed door, a chest — posed for collision (ServerObjectManager.getBlockersNear). */
export interface CreatureBlocker {
  guid: number;
  /** THREE world position (worldY = height). */
  worldX: number;
  worldY: number;
  worldZ: number;
  /** Widest blocking radius (prefilter / diagnostics). */
  collisionRadius: number;
  setupId: number;
  /** AC-axes orientation (THREE mesh quaternion (x, y, z, w) = AC (−x, −z, −y, w)). */
  quat: AcQuat;
  scale: number;
  /** The object's PhysicsState as last set by the server (HasPhysicsBSP picks part BSPs over shapes). */
  physicsState: number;
  /**
   * BUG.door-collision-static-pose-no-hold — each part's frame (AC axes,
   * object-local, unscaled) at the object's current animation frame, for an
   * object with a sequence: CPartArray::SetFrame → UpdateParts @ 005190f0
   * places every part at `object frame × get_curr_animframe` before
   * CPartArray::FindObjCollisions @ 00518180 tests `part->pos`, so an open
   * door collides as its swung leaf, not as the closed slab of the Setup's
   * placement frame. Absent (no sequence), or for a missing index, the part
   * keeps its placement frame.
   */
  partFrames?: readonly ({ origin: AcVec3; orientation: AcQuat } | undefined)[];
}

/**
 * VERIFY.position-drift-beside-fighting-creature.a.a — register the blockers'
 * shapes in `collision` for one player transition, as ACE
 * PhysicsObj.FindObjCollisions tests them inside the mover's own transition
 * (CylSphere/Sphere.IntersectsSphere → StepSphereUp / SlideSphere,
 * Physics/CylSphere.cs:222-295): every Setup CylSphere at the object's frame
 * and scale (LowPoint .. LowPoint + Height), else every Sphere. The collider
 * then stops or slides the body spheres at contact, or steps up onto a
 * cylinder short enough, like scenery — no push-out afterwards. Returns the
 * keys registered, for DungeonCollision.removeKey once the step is done.
 */
export function addCreatureObstacles(
  collision: DungeonCollision,
  blockers: Iterable<CreatureBlocker>,
  physics: (setupId: number) => ObjectPhysicsModel | null,
): CollisionKey[] {
  const keys: CollisionKey[] = [];
  for (const b of blockers) {
    const model = physics(b.setupId);
    if (!model) continue;
    // RECON.closed-doors-walkthrough — CPhysicsObj::FindObjCollisions
    // @ 0050f050 branches on the object's own PhysicsState HasPhysicsBSP
    // (0x10000, the state the server sent: set_state @ 00514dd0 replaces it
    // whole): set → the part BSPs (a closed door or gate); clear → its
    // CylSpheres, else its Spheres (a creature). Not the part array's own
    // BSPs: a creature whose parts carry one still collides by its shapes.
    const hasPhysicsBSP = (b.physicsState & PhysicsState.HasPhysicsBSP) !== 0 && model.hasPhysicsBSP;
    if (!hasPhysicsBSP && model.cylSpheres.length === 0 && model.spheres.length === 0) continue;
    const frames = hasPhysicsBSP ? b.partFrames : undefined;
    const shapes: ObjectPhysicsModel = frames
      ? { ...model, objId: undefined, hasPhysicsBSP, parts: model.parts.map((p, i) => (frames[i] ? { ...p, frame: frames[i]! } : p)) }
      : { ...model, objId: undefined, hasPhysicsBSP };
    keys.push(...addObjectCollision(collision, (kind, i) => `creature:${b.guid}:${kind}${i}`, shapes,
      { x: b.worldX, y: b.worldZ, z: b.worldY }, b.quat, b.scale || 1, 0, 0));
  }
  return keys;
}

/**
 * PERF.jump-search-holds-frame — the blockers of one moment for many tests of it: the walk's planner steps a body through
 * them thousands of times with nothing moving in between, and resolving, posing and filing the same doors anew for each
 * step was most of a planned flight's cost. `near` lays in the collider exactly what
 * addCreatureObstacles(ServerObjectManager.getBlockersNear(x, z, range)) would register there, until its return is called.
 * Good only while no object moves: make a new one for the next frame.
 */
export class HeldObstacles {
  private readonly own = new Map<CreatureBlocker, SourceSet>();
  private readonly joined = new Map<string, SourceSet>();
  private collider: DungeonCollision | null = null;
  private last: { picked: CreatureBlocker[]; set: SourceSet } | null = null;

  constructor(private readonly blockers: readonly CreatureBlocker[], private readonly physics: (setupId: number) => ObjectPhysicsModel | null) {}

  near(collision: DungeonCollision, x: number, z: number, range: number, through?: ReadonlySet<number>): () => void {
    if (collision !== this.collider) { this.collider = collision; this.own.clear(); this.joined.clear(); this.last = null; }
    const picked: CreatureBlocker[] = [];
    for (const b of this.blockers) {
      const dx = b.worldX - x, dz = b.worldZ - z;
      if (dx * dx + dz * dz > range * range || through?.has(b.guid >>> 0)) continue;
      picked.push(b);
    }
    const last = this.last;
    if (!last || last.picked.length !== picked.length || picked.some((b, i) => last.picked[i] !== b)) {
      const key = picked.map((b) => b.guid).join();
      let set = this.joined.get(key);
      if (!set) {
        set = SourceSet.join(picked.map((b) => {
          let one = this.own.get(b);
          if (!one) { one = collision.collect(() => { addCreatureObstacles(collision, [b], this.physics); }); this.own.set(b, one); }
          return one;
        }));
        this.joined.set(key, set);
      }
      this.last = { picked, set };
    }
    return collision.lay(this.last!.set);
  }
}
