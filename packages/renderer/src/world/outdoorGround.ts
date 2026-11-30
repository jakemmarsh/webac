/**
 * The outdoor ground the player stands on: the terrain heightmap, or a
 * walkable polygon of a building / static / cell physics BSP (the
 * outdoor collision world) when one lies at or above the terrain.
 *
 * VISUAL.landblock-statics-missing-vs-retail — a teleport's arrival height
 * is where the floor search starts. Retail places the player at the
 * server's position, so a POI whose destination stands on a building's
 * walkable surface (Xarabydun: the pit rim 0x01002bef, z 18.1 over terrain
 * at 16) arrives ON it. Seeding the search from the terrain height instead
 * left the rim beyond the search's reach and dropped the player through it.
 */
import { PhysicsState } from '@ac/shared';
import {
  transitionNumSteps, CREATURE_OBSTACLE_RANGE, type MovementCollider, type MovementCreatureObstacles,
} from '../player/OutdoorMovement.js';
import { addCreatureObstacles, type CreatureBlocker } from './CreatureCollision.js';
import type { CollisionKey, DungeonCollision } from './DungeonCollision.js';
import type { ObjectPhysicsModel } from './ObjectCollision.js';

export interface OutdoorGroundSources {
  /** Terrain heightmap height (renderer Y) at renderer (x, z), or null before the block loads. */
  terrainHeight(worldX: number, worldZ: number): number | null;
  /**
   * Walkable BSP floor nearest `fromY` (DungeonCollision.getFloorHeight),
   * searching at most `maxDrop` below (default: the search window) for a
   * body whose feet are at `bodyFeetY` (default `fromY`; it decides whether
   * land-cell floors count); null = no collision world.
   */
  floorHeight: ((worldX: number, worldZ: number, fromY: number, maxDrop?: number, bodyFeetY?: number) => number | null) | null;
  /**
   * The registered interior cell holding a body whose feet are at `footY`
   * (DungeonCollision.findCellContaining at the feet sphere's centre), 0 for
   * none. Absent = no cells known (the terrain rule alone).
   */
  cellAt?: (worldX: number, worldZ: number, footY: number) => number;
  /**
   * Whether a body whose feet are at `footY` has the land cells in its cell
   * array (DungeonCollision.reachesLandCells): it is in no registered env
   * cell, or in one within reach of an outside portal. Absent = always.
   */
  landReachable?: (worldX: number, worldZ: number, footY: number) => boolean;
}

/** outdoorGroundY's options. */
export interface OutdoorGroundOptions {
  /** Where the asking body's feet are, when the search does not start at them (a search from the head). */
  bodyFeetY?: number;
  /**
   * The ground when the body is in an env cell away from its outside portals
   * and no walkable lies anywhere under it there (the floor it stood on,
   * as interiorGroundY keeps); default null.
   */
  fallbackY?: number | null;
}

/**
 * The per-frame outdoor ground rule: a BSP floor wins when it sits no more
 * than 0.5 m below the terrain (and never below it); else the terrain.
 *
 * BUG.holtburg-statue-tunnel-wall — except inside an interior cell: a BSP
 * floor whose body stands in a registered EnvCell is the ground however far
 * below the terrain it lies. Retail tests the terrain only for the land
 * cells in the body's cell array, and a body in an EnvCell has them only
 * while a sphere is within its radius of an outside portal's plane
 * (CEnvCell::find_transit_cells @ 0052c820 → CLandCell::add_all_outside_cells;
 * the terrain is CLandCell::find_env_collisions @ 00532f20). The Holtburg
 * drudge statue's tunnel ramp (cell 0xA9B40177) runs down to 5.2 m under
 * the town's terrain: on the terrain rule the body walked level on the
 * terrain over the ramp until the sloped ceiling stopped it at x 66.8.
 *
 * BUG.building-floor-sink-a1a4 — only for a body that is in an interior
 * cell already, at the height it stands at (`fromY`). A body on the
 * landscape reaches an EnvCell only through a building's portals
 * (CSortCell::find_transit_cells @ 00534080 → CBuildingObj::
 * find_building_transit_cells @ 006b52a0 → CEnvCell::check_building_transit),
 * so an EnvCell that merely lies under the terrain (a cellar running out
 * past its house's walls) is never its ground: the terrain is. The Glenden
 * Wood shop's cellar strip 0xA1A40120 (floor z 46.04) reaches 2 m out under
 * the open ground SW of the house (terrain z 50.0); a body walking there
 * dropped through the grass into it and on under the house (Claude Bulwark,
 * 2026-10-18 03:48Z), where ACE's own physics walks it on the terrain.
 *
 * Decided by the cell (landReachable), never by the heights: a room whose
 * floor is at or above the terrain is no nearer the land cells for it.
 */
export function outdoorGroundY(
  src: OutdoorGroundSources, worldX: number, worldZ: number, fromY: number, opts: OutdoorGroundOptions = {},
): number | null {
  const terrainY = src.terrainHeight(worldX, worldZ);
  if (src.floorHeight) {
    const bspFloor = src.floorHeight(worldX, worldZ, fromY, undefined, opts.bodyFeetY);
    // In an env cell away from its outside portals the body reaches no land
    // cell: its ground is a walkable of the cells, above or below the
    // terrain, and with none in reach the walkable below it (it falls). It
    // never lands on the terrain (a floor-search miss in a cellar used to
    // snap the feet up through its ceiling onto the grass).
    // The body's own height, never the floor found below it (a yard over a cellar is not in the cellar).
    const feet = opts.bodyFeetY ?? fromY;
    if (src.landReachable && !src.landReachable(worldX, worldZ, feet)) {
      if (bspFloor !== null) return bspFloor;
      return src.floorHeight(worldX, worldZ, fromY, Infinity, feet) ?? opts.fallbackY ?? null;
    }
    if (bspFloor !== null && terrainY !== null && bspFloor < terrainY && src.cellAt?.(worldX, worldZ, bspFloor)
      && src.cellAt(worldX, worldZ, fromY)) return bspFloor;
    if (bspFloor !== null && bspFloor >= (terrainY ?? 0) - 0.5) return Math.max(bspFloor, terrainY ?? 0);
  }
  return terrainY;
}

/**
 * Where this frame's floor search starts: the pending teleport arrival
 * height while one is unresolved (outdoors), else the last ground plus the
 * step-up bias.
 */
export function floorSearchFromY(pendingArrivalZ: number | null, lastGroundY: number, stepBias: number): number {
  return pendingArrivalZ !== null ? pendingArrivalZ : lastGroundY + stepBias;
}

/**
 * Longer moves are not walks (a server snap or teleport moved the body) and
 * are not traced: ACE refuses a transition of more than 1000 steps
 * (Transition.cs:505-511). 64 steps of a 0.48 m sphere = 30 m, more than
 * 0.2 s of the fastest run.
 */
export const MAX_GROUND_TRACE_STEPS = 64;

/** A floor query: the walkable height nearest `fromY` at (worldX, worldZ), or null. */
export type FloorQuery = (worldX: number, worldZ: number, fromY: number) => number | null;

/**
 * BUG.academy-stairs-fall-through — the ground under a frame's move, found
 * by walking the floor search along the path rather than once at its end.
 * Retail sweeps every transition in steps of at most the body sphere's
 * radius (CTransition::calc_num_steps; ACE Transition.cs:97-125), each step
 * keeping contact with the walkable it stands on, so a ramp is followed
 * however far one frame carries the body. A single query at the end of a
 * long frame (a hitch: up to 0.1 s per physics chunk, several chunks per
 * frame) looked for the floor only within the search window around the
 * OLD floor height, and on the academy's 42° stair ramp a 2.2 m move left
 * the ramp above that window. Each step searches from the floor the
 * previous step found; a step with no floor (a polygon seam) keeps the
 * previous height. Returns the last step's floor (null when none there).
 * A normal frame's move is shorter than the radius: one query, as before.
 */
export function traceGroundAlongPath(
  floorAt: FloorQuery,
  fromX: number, fromZ: number, toX: number, toZ: number,
  fromY: number, sphereRadius: number,
): number | null {
  const dx = toX - fromX;
  const dz = toZ - fromZ;
  const steps = transitionNumSteps(dx, dz, sphereRadius);
  if (steps <= 1 || steps > MAX_GROUND_TRACE_STEPS) return floorAt(toX, toZ, fromY);
  let y = fromY;
  let floor: number | null = null;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    floor = floorAt(fromX + dx * t, fromZ + dz * t, y);
    if (floor !== null) y = floor;
  }
  return floor;
}

/** The interior (dungeon) collision world, as interiorGroundY reads it. */
export interface InteriorGroundSources {
  /** Walkable floor nearest `fromY`, searching at most `maxDrop` below (DungeonCollision.getFloorHeight). */
  floorHeight(worldX: number, worldZ: number, fromY: number, maxDrop?: number): number | null;
  /**
   * The registered EnvCell holding a body whose feet are at `footY`, 0 for
   * none: retail finds the cell from the lower body sphere's centre
   * (CObjCell::find_cell_list over the global sphere), so footY plus that
   * sphere's height goes to DungeonCollision.findCellContaining.
   */
  cellAt(worldX: number, worldZ: number, footY: number): number;
}

/**
 * The ground an interior body stands on after moving (fromX, fromZ) →
 * (toX, toZ), its floor search starting at `fromY`:
 *  - the floor traced along the move (traceGroundAlongPath);
 *  - else, when the body is inside a cell of the collision world, the
 *    nearest walkable anywhere below: the cell is open under it (the
 *    academy's stair shafts are floor portals over a 6 m drop), and retail
 *    finds no contact plane within StepDownHeight and falls until it lands
 *    (ACE Transition.cs StepDown, then gravity). The caller's walk-off check
 *    turns the drop into a fall;
 *  - else `fallbackY`, the floor the body stood on (no collision
 *    geometry around it yet, or a step ending exactly on a doorway's
 *    shared polygon edge, where no polygon contains the point;
 *    BUG.academy-olthoi-leg-upper-floor). Never the arrival height.
 */
export function interiorGroundY(
  src: InteriorGroundSources,
  fromX: number, fromZ: number, toX: number, toZ: number,
  fromY: number, sphereRadius: number, fallbackY: number,
): number {
  const traced = traceGroundAlongPath((x, z, y) => src.floorHeight(x, z, y), fromX, fromZ, toX, toZ, fromY, sphereRadius);
  if (traced !== null) return traced;
  if (src.cellAt(toX, toZ, fromY) !== 0) {
    const below = src.floorHeight(toX, toZ, fromY, Infinity);
    if (below !== null) return below;
  }
  return fallbackY;
}

/**
 * BUG.loom-invisible-floor - run a ground query for the move (fromX, fromZ) ->
 * (toX, toZ) with the server objects near it registered in `collider`, and
 * take them out again whatever happens. Retail's step down is part of the
 * same transition as the move (CTransition::step_down -> CheckOtherCells,
 * ACE Transition.cs StepDown), so a walkable object polygon is a floor like a
 * cell's: the Loom's invisible floor plates (Setup 0x02000C2E laid flat over
 * the open cells 0x526A0296 / 0x526A02AC, ACE Content/realms/loom.sql) are
 * only server objects. The movement step registered them for its own sweep
 * (OutdoorMovement withCreatures) and removed them before the frame's floor
 * follow, which then found no floor and dropped the body 6 m into the room
 * below. `objects` = floorObjectRegistrar's registrar (null: none known).
 *
 * The objects are registered around the destination out to the obstacle
 * range plus the move, so every step traceGroundAlongPath queries along the
 * move is covered. A move the trace does not follow (more than
 * MAX_GROUND_TRACE_STEPS steps of `sphereRadius`: a snap or teleport) is one
 * query at the destination, so the move adds nothing to the range.
 */
export function withObjectsNearMove<T>(
  objects: MovementCreatureObstacles | null, collider: MovementCollider,
  fromX: number, fromZ: number, toX: number, toZ: number, sphereRadius: number, query: () => T,
): T {
  if (!objects) return query();
  const dx = toX - fromX;
  const dz = toZ - fromZ;
  const traced = transitionNumSteps(dx, dz, sphereRadius) <= MAX_GROUND_TRACE_STEPS;
  const undo = objects(collider, toX, toZ, CREATURE_OBSTACLE_RANGE + (traced ? Math.hypot(dx, dz) : 0));
  try {
    return query();
  } finally {
    undo();
  }
}

/**
 * The registrar withObjectsNearMove's floor queries use: only the objects
 * near (x, z) that can supply a floor, those whose PhysicsState carries
 * HasPhysicsBSP (a closed door, a plate: their part BSPs have walkable
 * polygons). A creature or player collides by its cylspheres / spheres
 * (addCreatureObstacles), whose tops the movement step's own sweep handles;
 * left in the floor query they would catch a body walking off a ledge above
 * a short creature on its cylinder's top. `blockersNear` =
 * ServerObjectManager.getBlockersNear, `physics` = the Setup physics models.
 */
export function floorObjectRegistrar(
  blockersNear: (x: number, z: number, range: number) => Iterable<CreatureBlocker>,
  physics: (setupId: number) => ObjectPhysicsModel | null,
): MovementCreatureObstacles {
  return (collider, x, z, range) => {
    const collision = collider as DungeonCollision;
    const floors = [...blockersNear(x, z, range)].filter((b) => (b.physicsState & PhysicsState.HasPhysicsBSP) !== 0);
    const keys: CollisionKey[] = floors.length ? addCreatureObstacles(collision, floors, physics) : [];
    return () => { for (const k of keys) collision.removeKey(k); };
  };
}

/** The interior collision world as dungeonBodyGroundY reads it (DungeonCollision). */
export interface DungeonGroundCollider extends MovementCollider {
  getBodyFloorHeight(worldX: number, worldZ: number, fromY: number, stepDownHeight: number, maxDrop?: number): number | null;
  findCellContaining(acX: number, acY: number, acZ: number, preferredCellId?: number): number;
  readonly lowerSphereHeight: number;
  readonly transitionSphereRadius: number;
}

/**
 * The ground of a body in a dungeon after the move (fromX, fromZ) -> (toX,
 * toZ): interiorGroundY over the cells' walkables (the feet sphere's step-down
 * contact, getBodyFloorHeight) and those of the server objects near the move
 * that can supply a floor (withObjectsNearMove; `objects` = floorObjectRegistrar's). `landblockId` (0xXXYYFFFF) is the cell search's
 * preferred landblock; `floorFromY` the search height (floorSearchFromY),
 * `lastGroundY` the floor the body stood on (interiorGroundY's fallback).
 */
export function dungeonBodyGroundY(
  dc: DungeonGroundCollider, objects: MovementCreatureObstacles | null, landblockId: number, stepDownHeight: number,
  fromX: number, fromZ: number, toX: number, toZ: number, floorFromY: number, lastGroundY: number,
): number {
  return withObjectsNearMove(objects, dc, fromX, fromZ, toX, toZ, dc.transitionSphereRadius, () => interiorGroundY(
    {
      floorHeight: (x, z, fromY, maxDrop) => dc.getBodyFloorHeight(x, z, fromY, stepDownHeight, maxDrop),
      cellAt: (x, z, footY) => dc.findCellContaining(x, z, footY + dc.lowerSphereHeight, landblockId >>> 0),
    },
    fromX, fromZ, toX, toZ, floorFromY, dc.transitionSphereRadius, lastGroundY,
  ));
}

/** A collision world as objectLandingZ reads it (DungeonCollision). */
export interface SurfaceCollision {
  /** Whether cell `cellId`'s BSP is registered. */
  hasCell(cellId: number): boolean;
  /** Whether any source is registered. */
  readonly hasCells: boolean;
  /**
   * The highest walkable surface at or below `fromY` (DungeonCollision.floorBelow);
   * `spheres` = the object's spheres where it stands (land-cell floors count only when they reach the land cells).
   */
  floorBelow(worldX: number, worldZ: number, fromY: number, spheres?: readonly { x: number; y: number; z: number; radius: number }[]): number | null;
  /**
   * Does any of these spheres (AC landblock-global centres) overlap a
   * registered source as it stands? Land-cell sources count only when the
   * spheres reach the land cells (DungeonCollision.spheresOverlap).
   */
  spheresOverlap(spheres: readonly { x: number; y: number; z: number; radius: number }[]): boolean;
  /** The registered interior cell holding the point, 0 for none. */
  findCellContaining(acX: number, acY: number, acZ: number, preferredCellId?: number): number;
}

/** The collision worlds a server object can stand in. */
export interface ObjectSurfaceSources {
  /** The interior (dungeon) collision world, when one is built. */
  readonly dungeon: SurfaceCollision | null;
  /** The outdoor collision world: buildings, their cells, statics. */
  readonly outdoor: SurfaceCollision;
  /** Terrain heightmap height at (x, y), or null before the block loads. */
  terrainHeight(worldX: number, worldZ: number): number | null;
}

/** An object's physics sphere relative to its origin (rotated and scaled; AC axes). */
export interface ObjectSphereOffset {
  x: number;
  y: number;
  z: number;
  radius: number;
}

/** The sweep step a falling object's spheres are tested at (m). */
const LANDING_SWEEP_STEP = 0.02;

/**
 * BUG.gravity-item-placed-midair — where a Gravity object placed at
 * (x, y, z) in `cell` comes to rest: the stand-in for the transitions
 * `CPhysicsObj::UpdateObjectInternal @ 005156b0` runs as it falls. Its
 * spheres drop straight down until the lowest one rests on the walkable
 * surface beneath (a desk top, a floor; DungeonCollision.floorBelow), or
 * until they first meet any other geometry on the way (a branch, a
 * shelf's edge — retail's transition stops there too), tested every
 * LANDING_SWEEP_STEP. Returns the origin z it rests at:
 *  - z itself when it already touches something (resting, or sunk into a
 *    wall or the floor — a transition that starts in collision never
 *    moves), when nothing walkable lies under it, or when the resting
 *    point leaves its interior cell (a position that does not match the
 *    cell's geometry);
 *  - null while the collision world holding the cell is not resident (an
 *    interior cell answers once its BSP is registered; its statics — the
 *    desk — are added in the same pass, DungeonCollisionBuild).
 */
export function objectLandingZ(
  src: ObjectSurfaceSources, cell: number, x: number, y: number, z: number,
  spheres: readonly ObjectSphereOffset[],
): number | null {
  if (spheres.length === 0) return z;
  const interior = (cell & 0xffff) >= 0x100;
  let world: SurfaceCollision | null = null;
  if (interior) {
    if (src.dungeon?.hasCell(cell)) world = src.dungeon;
    else if (src.outdoor.hasCell(cell)) world = src.outdoor;
    else return null;
  } else {
    world = src.outdoor.hasCells ? src.outdoor : null;
  }
  let bottom = Infinity, top = -Infinity;
  for (const s of spheres) { bottom = Math.min(bottom, s.z - s.radius); top = Math.max(top, s.z); }
  const at = (oz: number) => spheres.map((s) => ({ x: x + s.x, y: y + s.y, z: oz + s.z, radius: s.radius }));
  if (world?.spheresOverlap(at(z))) return z;
  let surface = world ? world.floorBelow(x, y, z + top, at(z)) : null;
  if (!interior) {
    const terrain = src.terrainHeight(x, y);
    if (terrain === null && surface === null) return null;
    if (terrain !== null && terrain <= z + top && (surface === null || terrain > surface)) surface = terrain;
  }
  if (surface === null) return z;
  const rest = surface - bottom;
  if (rest >= z) return z;
  if (interior && world!.findCellContaining(x, y, rest + top, cell) !== cell) return z;
  // The spheres meet nothing on the way down (the last step stops short of
  // the surface, whose own polygon the resting sphere touches).
  if (world) {
    for (let oz = z - LANDING_SWEEP_STEP; oz > rest + LANDING_SWEEP_STEP; oz -= LANDING_SWEEP_STEP) {
      if (world.spheresOverlap(at(oz))) return oz + LANDING_SWEEP_STEP;
    }
  }
  return rest;
}


/** What unwalkableTerrainNormal reads (renderer axes: y up). */
export interface TerrainContactSources {
  /** Terrain heightmap height at (x, z), or null before the block loads. */
  terrainHeight(worldX: number, worldZ: number): number | null;
  /** The terrain triangle's normal at (x, z) (y up), or null. */
  terrainNormal(worldX: number, worldZ: number): { x: number; y: number; z: number } | null;
  /** OutdoorGroundSources.cellAt. */
  cellAt?: (worldX: number, worldZ: number, footY: number) => number;
  /** OutdoorGroundSources.landReachable. */
  landReachable?: (worldX: number, worldZ: number, footY: number) => boolean;
}

/**
 * RECON.transition-stepup-stepdown-port.a — the terrain face under (x, z)
 * when it is the contact plane of a body standing at `groundY` and fails
 * `floorZ` (its normal), else null: the steep-slope slide starts only there.
 * A BSP floor over the terrain (a bridge, stairs) is the contact instead,
 * and so is an interior cell's floor under it (BUG.holtburg-statue-tunnel-wall).
 * A body in an env cell away from its outside portals has no land cell in
 * its cell array (CEnvCell::find_transit_cells @ 0052c820), so the terrain
 * is never its contact there, even where the room's floor is level with the
 * grass. A wade on the terrain is in no cell.
 */
export function unwalkableTerrainNormal(
  src: TerrainContactSources, x: number, z: number, groundY: number, floorZ: number,
): { x: number; y: number; z: number } | null {
  const terrainY = src.terrainHeight(x, z);
  if (terrainY === null || groundY > terrainY + 0.01) return null;
  if (src.landReachable && !src.landReachable(x, z, groundY)) return null;
  if (groundY < terrainY - 0.01 && (src.cellAt?.(x, z, groundY) ?? 0) !== 0) return null;
  const n = src.terrainNormal(x, z);
  return n && n.y < floorZ ? n : null;
}

/**
 * Whether a body standing at `groundY` stands on the terrain itself (its
 * ground is the terrain's height there and the land cell is in its cell
 * array), not on a BSP floor: the wade (ObjCell.get_water_depth), the
 * terrain triangle as the contact plane, the camera's terrain alignment. A
 * room floor that happens to lie level with the grass is the room's floor
 * (BUG.env-cell-land-reach).
 */
export function standsOnTerrain(
  src: Pick<OutdoorGroundSources, 'terrainHeight' | 'landReachable'>, x: number, z: number, groundY: number,
): boolean {
  if (groundY !== src.terrainHeight(x, z)) return false;
  return src.landReachable ? src.landReachable(x, z, groundY) : true;
}
