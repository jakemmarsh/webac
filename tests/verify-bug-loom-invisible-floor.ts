/**
 * BUG.loom-invisible-floor - the Loom (DreamWeave realm 2 over Portal Space,
 * landblock 0x526A) has two 10 x 10 m holes in its floor: cells 0x526A0296
 * and 0x526A02AC are open cells with no physics polygons at all, over the
 * rooms 6 m below. The server covers each with four invisible plates: server
 * objects of the LiveOp wall's Setup 0x02000C2E (two 6 m physics-BSP panels),
 * rotated 90 degrees about X and scaled 0.9167 so they lie flat on the floor
 * (ACE Content/realms/loom.sql, weenie 1000060). Retail walks on them.
 *
 * The web client registered server objects only inside the movement step's
 * own sweep (OutdoorMovement withCreatures) and removed them before the
 * frame's floor follow (main.ts bodyGroundY), so the follow found no floor
 * over the hole and the body dropped into 0x526A01E9 below (seen live on
 * stage, 2026-11-29). dungeonBodyGroundY runs the follow with the objects
 * near the move that can supply a floor registered (withObjectsNearMove,
 * floorObjectRegistrar), as retail's step down is part of the same
 * transition (CTransition::step_down -> CheckOtherCells).
 *
 * The first block builds the same shape from synthetic polygons (no DATs);
 * the second drives a plate through the real ServerObjectManager
 * (createObject -> getBlockersNear -> blockerOf); the third replays the Loom
 * itself from the DAT files.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import { makePlane, PhysicsState } from '@ac/shared';
import type { PhysicsPolygon } from '@ac/shared';
import { DungeonCollision } from '@ac/renderer/world/DungeonCollision.js';
import * as THREE from 'three';
import { dungeonBodyGroundY, withObjectsNearMove, floorObjectRegistrar, floorSearchFromY } from '@ac/renderer/world/outdoorGround.js';
import { ServerObjectManager } from '@ac/renderer/world/ServerObjectManager.js';
import { addCreatureObstacles, type CreatureBlocker } from '@ac/renderer/world/CreatureCollision.js';
import type { ObjectPhysicsModel } from '@ac/renderer/world/ObjectCollision.js';
import { stepPlayerMovement, type MovementCreatureObstacles } from '@ac/renderer/player/OutdoorMovement.js';
import { openDat, DAT_PATHS } from './_harness/dat.js';
import { objectData } from './_harness/doorFixture.js';

type V = [number, number, number];

function quad(v0: V, v1: V, v2: V, v3: V): PhysicsPolygon {
  const vertices = [v0, v1, v2, v3].map(([x, y, z]) => ({ x, y, z }));
  return { vertices, plane: makePlane(vertices), numPts: 4 };
}
/** A floor (normal +Z) over [x0, x1] x [y0, y1] at height z. */
const floor = (x0: number, x1: number, y0: number, y1: number, z: number) => quad([x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]);

/** A GfxObj-shaped physics source holding `polys` in one leaf (addGfxObjCollision input). */
function gfx(polys: PhysicsPolygon[]) {
  const physicsPolygons = new Map<number, unknown>();
  const vertices = new Map<number, unknown>();
  let vi = 0;
  polys.forEach((p, pi) => {
    const ids: number[] = [];
    for (const v of p.vertices) { vertices.set(vi, { origin: v, normal: { x: 0, y: 0, z: 1 }, uvs: [] }); ids.push(vi++); }
    physicsPolygons.set(pi, { vertexIndices: ids, numVertices: ids.length, stippling: 0, sidesType: 0, portalIndex: -1, polyId: pi });
  });
  return {
    physicsBSP: { rootNode: { type: 'LEAF', solid: 0, sphere: { origin: { x: 0, y: 0, z: 0 }, radius: 100 }, inPolys: [...physicsPolygons.keys()] } },
    physicsPolygons,
    vertexArray: { vertices },
  } as never;
}

const IDENTITY = { w: 1, x: 0, y: 0, z: 0 };

/**
 * The PhysicsState the server sends a Loom plate: 0x10018. Derived, no packet
 * capture: weenie 22174 (which 1000060 clones) carries PhysicsState int 93 =
 * 0x18 (ReportCollisions | IgnoreCollisions), and ACE adds HasPhysicsBSP when
 * the Setup has a physics BSP (WorldObject_Networking.cs, CSetup.HasPhysicsBSP;
 * Setup 0x02000C2E's flags carry it).
 */
const PLATE_STATE = PhysicsState.HasPhysicsBSP | PhysicsState.ReportCollisions | PhysicsState.IgnoreCollisions;

/** ServerObjectManager.getBlockersNear over a fixed set of objects, counting its calls. */
function nearOf(blockers: CreatureBlocker[]): ((x: number, z: number, range: number) => CreatureBlocker[]) & { calls: number } {
  const fn = ((x: number, z: number, range: number) => {
    fn.calls++;
    return blockers.filter((b) => Math.hypot(b.worldX - x, b.worldZ - z) <= range);
  }) as ((x: number, z: number, range: number) => CreatureBlocker[]) & { calls: number };
  fn.calls = 0;
  return fn;
}

/** The movement step's creatureObstacles (main.ts): every blocker near the point, unfiltered. */
function registrar(blockers: CreatureBlocker[], physics: (setupId: number) => ObjectPhysicsModel | null): MovementCreatureObstacles & { calls: number } {
  const fn = ((collider, x, z, range) => {
    fn.calls++;
    const near = blockers.filter((b) => Math.hypot(b.worldX - x, b.worldZ - z) <= range);
    const collision = collider as DungeonCollision;
    const keys = addCreatureObstacles(collision, near, physics);
    return () => { for (const k of keys) collision.removeKey(k); };
  }) as MovementCreatureObstacles & { calls: number };
  fn.calls = 0;
  return fn;
}

describe('BUG.loom-invisible-floor - a floor that is a server object (synthetic)', () => {
  // A room floor at z 0 over x 0..20 with a hole at x 8..12, and a lower floor at z -3 under it all.
  const dc = new DungeonCollision();
  dc.addGfxObjCollision(1, gfx([floor(0, 8, -5, 5, 0), floor(12, 20, -5, 5, 0), floor(0, 20, -5, 5, -3)]), { x: 0, y: 0, z: 0 }, IDENTITY, 0, 0);
  // The plate: one flat walkable quad 0.1 m thick, as a server object's part BSP.
  const plateModel: ObjectPhysicsModel = {
    parts: [{ gfx: gfx([floor(-2.5, 2.5, -5, 5, 0.1)]), frame: { origin: { x: 0, y: 0, z: 0 }, orientation: IDENTITY } }],
    hasPhysicsBSP: true, cylSpheres: [], spheres: [], sortingSphere: { origin: { x: 0, y: 0, z: 0 }, radius: 6 },
  };
  const plate: CreatureBlocker = {
    guid: 0x7526af90, worldX: 10, worldY: 0, worldZ: 0, collisionRadius: 0, setupId: 0x02000c2e,
    quat: IDENTITY, scale: 1, physicsState: PLATE_STATE,
  };
  const physics = (id: number) => (id === 0x02000c2e ? plateModel : null);
  const floorObjects = (blockers: CreatureBlocker[]) => {
    const near = nearOf(blockers);
    return { near, objects: floorObjectRegistrar(near, physics) };
  };
  const STEP_DOWN = 0.6;

  /** Walk the body along +x from x 6 to x 10 (over the hole) in 0.2 m frames; the ground of every frame. */
  function walk(objects: MovementCreatureObstacles | null): number[] {
    const ys: number[] = [];
    let y = 0;
    for (let x = 6; x < 10 - 1e-9; x += 0.2) {
      y = dungeonBodyGroundY(dc, objects, 0, STEP_DOWN, x, 0, x + 0.2, 0, y, y);
      ys.push(y);
    }
    return ys;
  }

  it('without the object the floor follow over the hole drops to the floor below', () => {
    expect(walk(null).at(-1)).toBeCloseTo(-3, 3);
  });

  it('with the object near the move the body stays on its walkable top', () => {
    const { near, objects } = floorObjects([plate]);
    const ys = walk(objects);
    expect(near.calls).toBe(ys.length);
    for (const y of ys) expect(y).toBeGreaterThanOrEqual(-1e-6);
    expect(ys.at(-1)).toBeCloseTo(0.1, 3);
  });

  it('the objects are taken out again after the query, even when it throws', () => {
    const { objects } = floorObjects([plate]);
    const R = dc.transitionSphereRadius;
    expect(withObjectsNearMove(objects, dc, 10, 0, 10, 0, R, () => dc.getBodyFloorHeight(10, 0, 0.1, STEP_DOWN))).toBeCloseTo(0.1, 3);
    expect(dc.getBodyFloorHeight(10, 0, 0.1, STEP_DOWN)).toBeCloseTo(-3, 3);
    expect(() => withObjectsNearMove(objects, dc, 10, 0, 10, 0, R, () => { throw new Error('boom'); })).toThrow('boom');
    expect(dc.getBodyFloorHeight(10, 0, 0.1, STEP_DOWN)).toBeCloseTo(-3, 3);
  });

  it('the objects are registered around the destination, out to the obstacle range plus a traced move only', () => {
    const seen: Array<{ x: number; z: number; range: number }> = [];
    const spy: MovementCreatureObstacles = (_c, x, z, range) => { seen.push({ x, z, range }); return () => {}; };
    withObjectsNearMove(spy, dc, 0, 0, 3, 4, 0.5, () => 0);
    // 32 m at a 0.5 m sphere is 64 steps, the longest move traceGroundAlongPath follows: still covered.
    withObjectsNearMove(spy, dc, 0, 0, 32, 0, 0.5, () => 0);
    // 32.5 m is 65 steps: the trace makes one query at the destination, so the move adds nothing.
    withObjectsNearMove(spy, dc, 0, 0, 32.5, 0, 0.5, () => 0);
    withObjectsNearMove(spy, dc, 0, 0, 0, 5000, 0.5, () => 0);
    expect(seen).toEqual([
      { x: 3, z: 4, range: 15 + 5 },
      { x: 32, z: 0, range: 15 + 32 },
      { x: 32.5, z: 0, range: 15 },
      { x: 0, z: 5000, range: 15 },
    ]);
  });
});

describe('BUG.loom-invisible-floor - only objects that can supply a floor join the floor follow (synthetic)', () => {
  // A ledge at z 0 over x 0..8, a lower floor at z -1 under x 0..20 (a drop past the 0.6 m step down); a short
  // creature (a 0.6 m cylinder, no physics BSP, not ethereal) stands on it just past the ledge, its top at z -0.4,
  // inside the step down's reach (DungeonCollision obstacleLandings: a cylinder top lands only within it).
  const dc = new DungeonCollision();
  dc.addGfxObjCollision(1, gfx([floor(0, 8, -5, 5, 0), floor(0, 20, -5, 5, -1)]), { x: 0, y: 0, z: 0 }, IDENTITY, 0, 0);
  const CREATURE_SETUP = 0x02000001;
  const creatureModel: ObjectPhysicsModel = {
    parts: [], hasPhysicsBSP: false, cylSpheres: [{ origin: { x: 0, y: 0, z: 0 }, radius: 0.6, height: 0.6 }], spheres: [],
    sortingSphere: { origin: { x: 0, y: 0, z: 0.5 }, radius: 1 },
  };
  const creature: CreatureBlocker = {
    guid: 0x80000001, worldX: 9, worldY: -1, worldZ: 0, collisionRadius: 0.6, setupId: CREATURE_SETUP,
    quat: IDENTITY, scale: 1, physicsState: PhysicsState.ReportCollisions | PhysicsState.Gravity,
  };
  const physics = (id: number) => (id === CREATURE_SETUP ? creatureModel : null);
  const STEP_DOWN = 0.6;

  function walkOffLedge(objects: MovementCreatureObstacles | null): number {
    let y = 0;
    for (let x = 6; x < 9 - 1e-9; x += 0.2) y = dungeonBodyGroundY(dc, objects, 0, STEP_DOWN, x, 0, x + 0.2, 0, y, y);
    return y;
  }

  it('control: registered unfiltered (the movement step\'s set) the body would land on the cylinder\'s top', () => {
    const y = walkOffLedge(registrar([creature], physics));
    expect(y).toBeGreaterThan(-0.45);
    expect(y).toBeLessThan(-0.35);
  });

  it('the floor registrar leaves the creature out: the body walks off the ledge to the floor below', () => {
    const near = nearOf([creature]);
    expect(walkOffLedge(floorObjectRegistrar(near, physics))).toBeCloseTo(-1, 3);
    expect(near.calls).toBeGreaterThan(0);
  });
});

describe('BUG.loom-invisible-floor - a plate created by the real ServerObjectManager (synthetic)', () => {
  // A plate shaped like Setup 0x02000C2E's panel: a wall quad in its local y = 0.1 plane (normal +y), x -2.5..2.5,
  // z 0..6. Created as loom.sql places it (+90 degrees about X, W = X = 0.707107), it lies flat: normal +z, its
  // top 0.1 m above its origin, spanning y -6..0 from it. A wrong quaternion sign in blockerOf turns it face down.
  const SETUP = 0x02000f02;
  const wall = quad([-2.5, 0.1, 0], [-2.5, 0.1, 6], [2.5, 0.1, 6], [2.5, 0.1, 0]);
  const plateModel: ObjectPhysicsModel = {
    parts: [{ gfx: gfx([wall]), frame: { origin: { x: 0, y: 0, z: 0 }, orientation: IDENTITY } }],
    hasPhysicsBSP: true, cylSpheres: [], spheres: [], sortingSphere: { origin: { x: 0, y: 0.1, z: 3 }, radius: 4 },
  };
  const physics = (id: number) => (id === SETUP ? plateModel : null);
  const STEP_DOWN = 0.6;

  function rig() {
    const smr = {
      createSetupMeshWithOverrides: () => { const g = new THREE.Group(); const p = new THREE.Group(); p.name = 'part_0'; g.add(p); return g; },
      loadSetupModel: () => ({ defaultAnimation: 0, defaultMotionTable: 0, cylSpheres: [], spheres: [], radius: 3, height: 6 }),
    };
    const som = new ServerObjectManager(smr as never, { loadPaletteColors: () => null } as never, new THREE.Scene());
    som.setPlayerGuid(0x50000001);
    const obj = som.createObject(objectData({
      guid: 0x7526af90, name: 'Floor', weenieClassId: 1000060, itemType: 0x80,
      position: { landblock: 0x526a0296, x: 230, y: -60, z: 0, rw: 0.707107, rx: 0.707107, ry: 0, rz: 0 },
      setupId: SETUP, physicsState: PLATE_STATE, objectDescFlags: 0,
    }));
    if (!obj) throw new Error('plate not created');
    return { som, ox: obj.worldX, oy: obj.worldZ, oz: obj.worldY };
  }

  it('a walk across the hole the plate covers stays on its top', () => {
    const { som, ox, oy, oz } = rig();
    expect(som.getBlockersNear(ox, oy, 5).map((b) => b.guid)).toEqual([0x7526af90]);
    // A floor flush with the plate's top (0.1 m over its origin; a higher plate is the movement step's step up,
    // not the floor follow's) with a 4 x 4 m hole under the plate, and a room 3 m below.
    const top = oz + 0.1;
    const dc = new DungeonCollision();
    dc.addGfxObjCollision(1, gfx([
      floor(-5, 5, -1, 5, 0.1), floor(-5, 5, -10, -5, 0.1), floor(-5, -2, -5, -1, 0.1), floor(2, 5, -5, -1, 0.1),
      floor(-5, 5, -10, 5, -2.9),
    ]), { x: ox, y: oy, z: oz }, IDENTITY, 0, 0);
    const walk = (objects: MovementCreatureObstacles | null) => {
      const ys: number[] = [];
      let y = top;
      for (let ay = oy + 2; ay > oy - 7 + 1e-9; ay -= 0.2) {
        y = dungeonBodyGroundY(dc, objects, 0, STEP_DOWN, ox, ay, ox, ay - 0.2, y, y);
        ys.push(y);
      }
      return ys;
    };
    expect(Math.min(...walk(null))).toBeCloseTo(top - 3, 3);
    for (const y of walk(floorObjectRegistrar((x, z, range) => som.getBlockersNear(x, z, range), physics))) {
      expect(y).toBeCloseTo(top, 3);
    }
  });
});

const PORTAL = DAT_PATHS.portal;
const CELL = DAT_PATHS.cell;
const datPresent = existsSync(PORTAL) && existsSync(CELL);

describe.skipIf(!datPresent)('BUG.loom-invisible-floor - the Loom, 0x526A (needs DAT files)', () => {
  const BX = 0x52 * 192;
  const BY = 0x6a * 192;
  const LB = 0x526a0000;
  const STEP_DOWN = 0.6;
  let dc: DungeonCollision;
  let objects: MovementCreatureObstacles & { calls: number };
  let floorObjects: MovementCreatureObstacles;
  let plates: CreatureBlocker[];

  beforeAll(async () => {
    const { EnvCellRenderer } = await import('../packages/renderer/src/world/EnvCellRenderer.js');
    const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
    const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
    const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const { resolveObjectPhysics } = await import('../packages/renderer/src/world/ObjectCollision.js');
    const portalDb = openDat(PORTAL);
    const cellDb = openDat(CELL);
    const materialFactory = new MaterialFactory(portalDb, new TextureManager(portalDb));
    const modelRenderer = new ModelRenderer(portalDb, materialFactory);
    const setupRenderer = new SetupModelRenderer(portalDb, modelRenderer);
    const envRenderer = new EnvCellRenderer(portalDb, cellDb, materialFactory, setupRenderer, modelRenderer);
    dc = new DungeonCollision();
    for (let c = 0x100; c <= 0x3ff; c++) {
      const cellId = (LB | c) >>> 0;
      const coll = envRenderer.getCellCollisionData(cellId);
      if (coll) dc.addCell(cellId, coll.cellStruct, coll.position);
    }
    // The eight plates of ACE Content/realms/loom.sql (weenie 1000060): Setup 0x02000C2E, DefaultScale 0.9167,
    // rotated +90 degrees about X (W = X = 0.707107), the PhysicsState the server sends (PLATE_STATE, derived).
    const at: Array<[number, number]> = [
      [227.70925, -60.001], [227.70925, -54.4988], [234.5825, -60.001], [234.5825, -54.4988],
      [247.70925, -80.001], [247.70925, -74.4988], [254.5825, -80.001], [254.5825, -74.4988],
    ];
    plates = at.map(([x, y], i) => ({
      guid: 0x7526af90 + i, worldX: BX + x, worldY: -23.954165, worldZ: BY + y, collisionRadius: 0, setupId: 0x02000c2e,
      quat: { w: 0.707107, x: 0.707107, y: 0, z: 0 }, scale: 0.9167, physicsState: PLATE_STATE,
    }));
    const sources = { loadSetupModel: (id: number) => setupRenderer.loadSetupModel(id), loadGfxObj: (id: number) => modelRenderer.loadGfxObj(id) };
    const physics = (id: number) => resolveObjectPhysics(id, sources);
    // floorObjectRegistrar keeps only HasPhysicsBSP objects and addCreatureObstacles uses part BSPs only when the
    // Setup has them too: a plate Setup without a physics BSP would leave every walk here without its plates.
    expect(physics(0x02000c2e)?.hasPhysicsBSP).toBe(true);
    objects = registrar(plates, physics);
    floorObjects = floorObjectRegistrar(nearOf(plates), physics);
  }, 120_000);

  it('the holes are open: no cell floor in 0x526A0296 / 0x526A02AC, the room 6 m below under them', () => {
    expect(dc.findCellContaining(BX + 230, BY - 60, -23.5, LB | 0xffff)).toBe(0x526a0296);
    expect(dc.getFloorHeight(BX + 230, BY - 60, -24)).toBeNull();
    expect(dc.getFloorHeight(BX + 250, BY - 80, -24)).toBeNull();
    expect(dc.getFloorHeight(BX + 230, BY - 60, -24, Infinity)).toBeCloseTo(-30, 1);
  });

  /**
   * A keyed walk from (x, y0) toward (x, y1) on the -24 floor, as the frame loop runs it: the movement step
   * (stepPlayerMovement, with the objects as its creatureObstacles) and then the floor follow, searching from the
   * last ground plus the step's lift (floorSearchFromY). `objects` = what the floor follow sees.
   */
  function walk(follow: MovementCreatureObstacles | null, x: number, y0: number, y1: number): number[] {
    const services = {
      dungeonCollision: dc, outdoorCollision: dc,
      terrain: { getHeightAt: () => null, getTriangleNormalAt: () => null, isWalkable: () => true },
      water: { blockWaterTypeAt: () => null },
      creatureObstacles: objects, defaultPlayerRadius: dc.playerRadius, edgeSlide: true, stepDownHeight: STEP_DOWN,
    } as never;
    const ys: number[] = [];
    let ax = BX + x;
    let az = BY + y0;
    let g = -24;
    const dir = Math.sign(y1 - y0);
    for (let i = 0; i < 400 && (az - (BY + y1)) * dir < 0; i++) {
      const r = stepPlayerMovement({ x: ax, z: az, floorY: g, inDungeon: true, airborne: false, jumpVelocityX: 0, jumpVelocityZ: 0 }, 0, 0.1 * dir, 1 / 30, services);
      g = dungeonBodyGroundY(dc, follow, LB | 0xffff, STEP_DOWN, ax, az, r.x, r.z, floorSearchFromY(null, g, dc.lastStepUp), g);
      ax = r.x;
      az = r.z;
      ys.push(g);
    }
    expect((az - (BY + y1)) * dir).toBeGreaterThanOrEqual(0); // the walk got there
    return ys;
  }

  it('without the plates in the floor follow a walk south from 0x526A0295 into the hole falls to the room below (the live failure)', () => {
    expect(walk(null, 232, -50, -62).at(-1)).toBeCloseTo(-30, 1);
  });

  it('with the plates the walk across both holes stays on the Loom floor, on the plates\' tops', () => {
    for (const [x, y0, y1] of [[232, -50, -68], [228, -50, -68], [252, -70, -88], [248, -88, -70]] as const) {
      for (const g of walk(floorObjects, x, y0, y1)) {
        expect(g).toBeGreaterThan(-24.01);
        expect(g).toBeLessThan(-23.8);
      }
    }
  });

  it('the plates are only registered for the query: the collision world holds none of them after it', () => {
    walk(floorObjects, 232, -50, -62);
    expect(dc.getBodyFloorHeight(BX + 232, BY - 60, -23.86, STEP_DOWN)).toBeNull();
  });
});
