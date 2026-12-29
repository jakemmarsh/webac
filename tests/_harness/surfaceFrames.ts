/**
 * main.ts's frame loop for the player's body over the LANDSCAPE's real collision, offline: the shipped pieces in the
 * live frame's order (stepPlayerMovement, traceBodyGround over outdoorGroundY, settleContact; flyBody in the air), then the
 * frame's room tracking as updateSurfaceCellVisibility does it (surfaceCellScanDue, nextBodyCell, the two-frame
 * debounce) and the collision world's body cell (surfaceBodyCell). BUG.hill-over-room-falls-in.
 *
 * `landCells: false` = the client before it: the collision world was told only the room, never that the body is on the
 * land. Landblock-local metres in and out, AC axes. World: buildLandblockWorld(…, { interiors: true }).
 */
import { smartBoxPhysicsSteps } from '../../packages/shared/src/physics/PhysicsQuantum.js';
import { airborneReferenceY } from '../../packages/renderer/src/world/fallPhysics.js';
import { flyBody, heldGroundY, runBodyQuanta, settleContact, type BodyMotion, type FlownQuantum } from '../../packages/renderer/src/player/BodyQuantum.js';
import { initialSlopeContact, noteSlideStep } from '../../packages/renderer/src/player/SteepSlide.js';
import { floorSearchFromY, outdoorGroundY, traceBodyGround, unwalkableTerrainNormal, type OutdoorGroundSources } from '../../packages/renderer/src/world/outdoorGround.js';
import { stepPlayerMovement, type MovementServices } from '../../packages/renderer/src/player/OutdoorMovement.js';
import { surfaceBodyCell, surfaceCellScanDue } from '../../packages/renderer/src/world/SurfaceCellScan.js';
import type { DungeonCollision } from '../../packages/renderer/src/world/DungeonCollision.js';

const STEP_DOWN = 1.5; // the player's (Setup 0x02000001)

export interface SurfaceFrame { x: number; y: number; feet: number; cell: number; terrain: number | null }

export interface SurfaceWalk {
  /** Start, landblock-local; `z` = the feet (default: the terrain). */
  at: { x: number; y: number; z?: number };
  /** Waypoints to run to in turn. */
  legs: readonly (readonly [number, number])[];
  /** The room the body starts in (0: none), and whether where it is is known (surfaceBodyCell). */
  room?: number;
  unknown?: boolean;
  speed?: number;
  /** The frame's seconds. */
  dt?: number;
  seconds?: number;
  landCells?: boolean;
  jumpUp?: number;
  /** With jumpUp: the jump's sideways velocity, m/s (x east, y north). */
  jumpAlong?: { x: number; y: number };
  /** The body is inside a building shell's box there. */
  insideShell?: (x: number, y: number) => boolean;
}

export function surfaceWalk(services: MovementServices, BX: number, BY: number, w: SurfaceWalk): SurfaceFrame[] {
  const dc = services.outdoorCollision as DungeonCollision;
  const OX = BX * 192, OY = BY * 192;
  const { speed = 4.5, dt = 1 / 60, seconds = 20, landCells = true } = w;
  const terrainAt = (x: number, z: number): number | null => services.terrain.getHeightAt(x, z);
  let room = w.room ?? 0, unknown = w.unknown ?? false, zero = 0;
  const sync = (x: number, z: number, feet: number): void => {
    dc.setBodyCell(landCells ? surfaceBodyCell(zero > 0 ? 0 : room, unknown, x, z, feet, terrainAt(x, z)) : room);
  };
  const probe: OutdoorGroundSources = {
    terrainHeight: terrainAt,
    floorHeight: (x, z, y, drop, feet) => dc.getFloorHeight(x, z, y, drop, feet),
    cellAt: (x, z, footY) => dc.findCellContaining(x, z, footY + dc.lowerSphereHeight, room),
    landReachable: (x, z, footY) => dc.reachesLandCells(x, z, footY),
    ...(landCells ? { bodyCellAt: (x: number, z: number, footY: number) => dc.bodyCellAt(x, z, footY) } : {}),
  };
  const bodySrc: OutdoorGroundSources = { ...probe, floorHeight: (x, z, y, drop, feet) => dc.getBodyFloorHeight(x, z, y, STEP_DOWN, drop, feet) };
  const sv: MovementServices = {
    ...services, stepDownHeight: STEP_DOWN, creatureObstacles: null, slide: { slidingNormal: null },
    groundAt: (x: number, z: number, y: number) => outdoorGroundY(probe, x, z, y),
  } as MovementServices;
  let x = OX + w.at.x, z = OY + w.at.y;
  const feet0 = w.at.z ?? terrainAt(x, z) ?? 0;
  sync(x, z, feet0);
  let last = outdoorGroundY(bodySrc, x, z, feet0) ?? feet0;
  const body: BodyMotion = {
    airborne: !!w.jumpUp || feet0 - last > STEP_DOWN, baseY: feet0, offsetY: 0, velocityX: w.jumpAlong?.x ?? 0, velocityY: w.jumpUp ?? 0, velocityZ: w.jumpAlong?.y ?? 0,
    groundVelocity: null, slope: initialSlopeContact(), prevFeetY: null,
  };
  if (!body.airborne) body.prevFeetY = last;
  const ref = (): number => airborneReferenceY(body.airborne, body.baseY, body.offsetY, last);
  const frames: SurfaceFrame[] = [];
  let leg = 0;
  for (let t = 0; t < seconds; t += dt) {
    while (leg < w.legs.length && Math.hypot(OX + w.legs[leg][0] - x, OY + w.legs[leg][1] - z) < 0.3) leg++;
    if (leg >= w.legs.length && !body.airborne && !body.slope.velocity) break;
    const to = w.legs[Math.min(leg, w.legs.length - 1)] ?? [x - OX, z - OY];
    let px = x, pz = z;
    const steep = (g: number) => unwalkableTerrainNormal({ ...bodySrc, terrainNormal: (a: number, b: number) => services.terrain.getTriangleNormalAt(a, b) }, x, z, g, 0.66417414);
    let flown: FlownQuantum | null = null;
    const search = (feet: number, bias: number): number | null =>
      traceBodyGround(dc, (a, b, y) => outdoorGroundY(bodySrc, a, b, y, { fallbackY: last }), px, pz, x, z,
        floorSearchFromY(null, feet, bias), dc.transitionSphereRadius, feet, STEP_DOWN);
    const fly = (q: number, launch: boolean): void => {
      flown = flyBody(body, { x, z }, q, sv, { inDungeon: false, gravity: -9.8, launch, lostGround: (_x, _z, feet) => search(feet, 0), hitGround: () => {} });
      x = flown.x; z = flown.z;
    };
    const move = (q: number): void => {
      if (body.airborne) { fly(q, false); return; }
      const dx = OX + to[0] - x, dz = OY + to[1] - z, d = Math.hypot(dx, dz) || 1;
      const len = Math.min(speed * q, d);
      const s = stepPlayerMovement({ x, z, floorY: ref(), inDungeon: false, slideVelocity: body.slope.velocity, groundVelocity: null }, (dx / d) * len, (dz / d) * len, q, sv);
      x = s.x; z = s.z;
      if (s.slide) body.slope = noteSlideStep(body.slope, s.slide);
    };
    const settle = (steps: readonly number[]): void => {
      const q = steps.reduce((a, b) => a + b, 0) || 1;
      if (!flown) {
        const g = heldGroundY(body, x, z) ?? search(ref(), dc.lastStepUp);
        last = g ?? 0;
        settleContact(body, {
          inDungeon: false, foundY: g, groundY: last, moved: x !== px || z !== pz, stepDownHeight: STEP_DOWN,
          unwalkable: () => steep(last) !== null, slideVelocity: () => ({ x: 0, y: 0, z: 0 }),
          walkOffVelocity: () => ({ x: (x - px) / q, z: (z - pz) / q }), leaveGround: () => {}, hitGround: () => {},
        });
        if (body.airborne) fly(q, true);
      }
      const done = flown as FlownQuantum | null;
      if (done && !body.airborne) {
        last = (done.walkedOn ? search(done.landedY!, 0) : null) ?? done.landedY!;
        body.prevFeetY = last;
        body.groundVelocity = null;
      }
      flown = null;
      px = x; pz = z;
    };
    settle(runBodyQuanta(smartBoxPhysicsSteps(dt, false), move, (q) => settle([q])).steps);
    const feet = ref();
    // updateSurfaceCellVisibility
    const home = landCells ? dc.bodyCellId || (zero > 0 ? 0 : room) : room;
    const shell = w.insideShell?.(x - OX, z - OY) ?? false;
    let found = 0;
    if (surfaceCellScanDue(home, shell || unknown, feet, () => terrainAt(x, z))) {
      found = dc.nextBodyCell(home, x, z, feet);
      unknown = false;
    }
    if (found) { room = found; zero = 0; } else if (room && ++zero >= 2) { room = 0; zero = 0; }
    sync(x, z, feet);
    frames.push({ x: x - OX, y: z - OY, feet, cell: room, terrain: terrainAt(x, z) });
  }
  return frames;
}
