/**
 * BUG.airborne-hand-made-collision (the class behind webac#44) and BUG.ramp-wall-dead-stop: a moving body is stopped,
 * turned, lifted or landed only by the collided transition. Every expected flight is ACE's own physics for the same
 * start, heading, speed and jump (tools/ace-physics-harness, modes `jumps` and `runs`, TRACE=1 for the frames); the
 * rules are the client's too (CTransition::adjust_offset @ 0050a370, CObjCell / BSPTREE::find_collisions @ 0053a440,
 * CSphere::slide_sphere @ 00537440, CPhysicsObj::handle_all_collisions @ 00514780; the 1999 client @ 00436650 / 00448a70).
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDat } from './_harness/dat.js';
import { ac1999Dats, dungeonNav, type DungeonNav, type DungeonNavOptions } from './_harness/dungeonNav.js';
import { liveFramesOver } from './_harness/liveFrames.js';
import { buildLandblockWorld } from './_harness/a9b4-world.js';
import { surfaceWalk } from './_harness/surfaceFrames.js';
import * as THREE from 'three';
import { airRise, stepAirborne, type MovementServices } from '../packages/renderer/src/player/OutdoorMovement.js';
import { landingGroundVelocity } from '../packages/renderer/src/player/LandingCoast.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { RemotePhysicsObject, type RemotePhysicsEnv } from '../packages/renderer/src/world/RemotePhysics.js';

const at = (p: string): string => resolve(__dirname, '..', p);
const EOR = existsSync(at('dat/client_portal.dat')) && existsSync(at('dat/client_cell_1.dat'));
const DM = existsSync(at('dat-sets/classic-dereth-1.0/client_portal.dat')) && existsSync(at('dat-sets/classic-dereth-1.0/client_cell_1.dat'));
const AC1999 = existsSync(at('dat-sets/ac1999-retail/portal.dat')) && existsSync(at('dat-sets/ac1999-retail/cell.dat'));

/** "cell x y z heading speed jumpHeight" (landblock-local, heading 0 = north), then ACE's peak, and where it lands. */
type Flight = [what: string, start: string, peak: number, x: number, y: number, z: number];

const parse = (s: string): { cell: number; x: number; y: number; z: number; sin: number; cos: number; speed: number; last: number } => {
  const [cell, x, y, z, heading, speed, last] = s.split(' ');
  const r = Number(heading) * Math.PI / 180;
  return { cell: parseInt(cell, 16), x: +x, y: +y, z: +z, sin: Math.sin(r), cos: Math.cos(r), speed: +speed, last: +last };
};

/** One dungeon at a time per DAT set, as the sweeps ran. */
function dungeons(dats?: () => DungeonNavOptions['dats']): (cell: number) => Promise<DungeonNav> {
  const held = new Map<number, Promise<DungeonNav>>();
  return (cell) => {
    const lb = (cell & 0xffff0000) >>> 0;
    if (!held.has(lb)) held.set(lb, dungeonNav(lb, { statics: true, ...(dats ? { dats: dats() } : {}) }));
    return held.get(lb)!;
  };
}

function flights(name: string, present: boolean, dats: (() => DungeonNavOptions['dats']) | undefined, cases: Flight[]): void {
  describe.skipIf(!present)(name, () => {
    const nav = dungeons(dats);
    it.each(cases)('%s (%s)', async (_what, start, peak, x, y, z) => {
      const s = parse(start);
      const run = liveFramesOver(await nav(s.cell), (s.cell & 0xffff0000) >>> 0, s,
        { jump: { vx: s.sin * s.speed, vy: s.cos * s.speed, up: Math.sqrt(19.6 * s.last) }, dt: 1 / 30, seconds: 8 });
      expect(run.landed).toBe(true);
      expect(run.peak - s.z).toBeCloseTo(peak, 1);
      expect(Math.hypot(run.x - x, run.y - y), `landed ${run.x.toFixed(2)} ${run.y.toFixed(2)}`).toBeLessThan(0.1);
      expect(run.z).toBeCloseTo(z, 1);
    }, 120_000);
  });
}

flights('end of retail dungeons', EOR, undefined, [
  ['not carried on past a wall it hit', '01d2011e 92.157 -50.230 -12 285 12 6', 0.86, 89.71, -52.01, -12.00],
  ['not lifted onto the storey beside it', '01d201e5 72.548 -95.348 -6 225 3.12 6', 5.65, 72.71, -100.09, -6.00],
  ['not stepped up onto a block in the air', '01d202a8 87.255 -99.824 0 315 12 6', 1.04, 86.26, -96.76, 0.00],
  ['not landed on a floor while rising past it', '011b01b5 5.817 -21.136 -29.98 135 8 6', 4.04, 13.63, -20.94, -29.98],
  ['slides up under a sloped ceiling', '01d20188 54.982 -120.506 -6 240 12 3.5', 3.20, 46.36, -120.79, -6.00],
  ['comes down out of a steep crease, no hanging', '011a0282 68.190 -364.798 -6 255 12 0.35', 0.94, 68.11, -364.58, -6.00],
]);
flights('Dark Majesty dungeons', DM, () => ({ portal: openDat('dat-sets/classic-dereth-1.0/client_portal.dat'), cell: openDat('dat-sets/classic-dereth-1.0/client_cell_1.dat') }), [
  ['turned back by the shaft wall', '011b0218 52.733 -53.525 -6.0000 45 12 6', 5.67, 53.41, -46.31, -12],
  ['loses its speed at a wall', '02f50239 124.848 -150.024 -12.0000 165 12 6', 1.04, 125.16, -151.18, -12],
  ['comes back down on its own ledge', '011b0259 34.389 -41.263 6.0000 345 12 1.2', 1.08, 37.91, -36.89, 6],
]);
flights('AC1999 dungeons (the same rooms ACE runs on the classic set)', AC1999, () => ac1999Dats()!, [
  ['loses its speed at a wall', '01d2023b 119.371 -125.011 -6.0000 300 8 6', 1.04, 118.68, -124.61, -6],
  ['stops on the ramp it meets', '01d20278 51.507 -131.359 0.0000 15 12 1.2', 1.05, 55.90, -129.30, -0.64],
  ['turned aside by a post', '01d20361 64.572 -128.934 24.0000 315 8 3.5', 0.97, 61.46, -129.09, 24],
]);

describe.skipIf(!EOR)('outdoors, end of retail', () => {
  const worlds = new Map<number, Promise<Awaited<ReturnType<typeof buildLandblockWorld>>>>();
  const world = (lb: number) => {
    if (!worlds.has(lb)) worlds.set(lb, buildLandblockWorld(lb >>> 8, lb & 255, { interiors: true, around: 1 }));
    return worlds.get(lb)!;
  };
  it.each<Flight>([
    ['Yaraq: up past an eave, not stood on it in mid-jump', 'da55001d 73.120 101.737 20.0000 195 12 3.5', 3.32, 72.51, 82.42, 20],
    ['Yaraq: thrown back by a wall', 'da550008 7.372 173.957 20.0000 150 12 6', 5.82, 2.07, 169.59, 20],
    ['Zaikhal: past a roof edge', '7d640035 160.033 101.043 16.0000 45 12 6', 5.64, 178.42, 100.12, 16],
    ['Holtburg: past a roof edge', 'a9b40021 115.596 22.948 94.0000 0 8 6', 5.70, 124.00, 31.88, 94],
  ])('%s (%s)', async (_what, start, peak, x, y, z) => {
    const s = parse(start), lb = s.cell >>> 16;
    const frames = surfaceWalk((await world(lb))({ slidingNormal: null }), lb >>> 8, lb & 255, {
      at: s, legs: [], dt: 1 / 30, seconds: 10, jumpUp: Math.sqrt(19.6 * s.last), jumpAlong: { x: s.sin * s.speed, y: s.cos * s.speed },
    });
    const end = frames[frames.length - 1];
    expect(Math.max(...frames.map((f) => f.feet)) - s.z).toBeCloseTo(peak, 1);
    expect(Math.hypot(end.x - x, end.y - y), `landed ${end.x.toFixed(2)} ${end.y.toFixed(2)}`).toBeLessThan(0.1);
    expect(end.feet).toBeCloseTo(z, 1);
  }, 120_000);

  it('a jump into a steep hillside bounces off it and keeps rising, not stuck to the face at 1.2 m', async () => {
    const s = parse('c6a90008 2.150 176.611 22 225 12 1.2');
    const frames = surfaceWalk((await world(0xc6a9))({ slidingNormal: null }), 0xc6, 0xa9, {
      at: s, legs: [], dt: 1 / 30, seconds: 10, jumpUp: Math.sqrt(19.6 * s.last), jumpAlong: { x: s.sin * s.speed, y: s.cos * s.speed },
    });
    expect(Math.max(...frames.map((f) => f.feet)) - s.z).toBeCloseTo(2.98, 1); // ACE 2.98
    const end = frames[frames.length - 1];
    expect(Math.hypot(end.x - (189.01 - 192), end.y - 167.28)).toBeLessThan(0.8); // ACE's place; its slide there is a chain of small hops
  }, 120_000);
});

describe.skipIf(!EOR)('a run on the ground slides where the client slides', () => {
  const nav = dungeons();
  /** Held run of 45 frames at 30 Hz, `speed` m/s. */
  const run = async (start: string): Promise<{ x: number; y: number; z: number }[]> => {
    const s = parse(start);
    const frames: { x: number; y: number; z: number }[] = [];
    liveFramesOver(await nav(s.cell), (s.cell & 0xffff0000) >>> 0, s,
      { walk: { vx: s.sin * s.speed, vy: s.cos * s.speed }, dt: 1 / 30, seconds: 1.5, onFrame: (f) => frames.push(f) });
    return frames;
  };

  it('up a ramp along its wall: no dead stop where the wall starts to turn the run', async () => {
    const f = await run('01450118 26.339 -20.791 0 300 12 0');
    const last = f[f.length - 1];
    expect(last.z).toBeCloseTo(3, 1); // ACE: at the top, 7.9 m on; stopped at 23.22, z 1.76
    expect(last.x).toBeLessThan(20);
  }, 120_000);

  it('down a slope along a wall that leans', async () => {
    const f = await run('013b01de 13.752 -8.989 -36 120 12 0');
    expect(f[f.length - 1].x).toBeGreaterThan(26); // ACE 27.30, -43.30
    expect(f[f.length - 1].z).toBeLessThan(-42.5);
  }, 120_000);

  it('along a wall, under a ceiling of the next room that the body is not in', async () => {
    const f = await run('011a02ca 90.507 -249.122 -6 60 12 0');
    expect(f[f.length - 1].y).toBeGreaterThan(-243); // ACE -240.1; stopped dead at -248.32
  }, 120_000);

  it('climbs a ramp slower than it runs on the level, by the part of the step that goes into it', async () => {
    const f = await run('01450118 26.339 -20.791 0 300 12 0');
    // 12 m/s at heading 300 = 0.3464 m west a frame; on the 0.9 ramp 0.3464 / (1 + 0.9²) = 0.1914.
    expect(f[0].x - f[1].x).toBeCloseTo(0.3464, 3);
    expect(f[5].x - f[6].x).toBeCloseTo(0.1914, 3);
    expect(f[6].z - f[5].z).toBeCloseTo(0.1914 * 0.9, 2);
  }, 120_000);
});

describe('a landing on a slope loses the speed into the slope (handle_all_collisions @ 00514780, calc_friction @ 0050ee70)', () => {
  // ACE's port, jump `a9b40012 53.247 30.473 84.5680 45 8 3.5` (TRACE=1): in at (5.657, 5.657, -5.437) on the face
  // (-0.5547, 0, 0.8321), out at (1.194, 5.657, 1.257) with the bounce; calc_friction takes the bounce off: 1.406 east.
  const N = { x: -0.5547002, y: 0.83205026, z: 0 };
  const alongFace = (vx: number): number => vx * (1 - N.x * N.x); // adjust_offset @ 0050a370 up the face

  it('up it: 1.4 of the 5.7 m/s is left, and the speed across it is kept', () => {
    const v = landingGroundVelocity(5.656854, 5.656854, { vy: -5.4374907, normal: N })!;
    expect(alongFace(v.x)).toBeCloseTo(1.406, 2);
    expect(v.z).toBeCloseTo(5.657, 3);
  });

  it('down it: the fall adds speed', () => {
    const v = landingGroundVelocity(-5.656854, 0, { vy: -5.4374907, normal: N })!;
    expect(v.x).toBeCloseTo(-5.656854 - 0.5547002 * (5.4374907 * 0.83205026 - 5.656854 * 0.5547002), 5);
    expect(v.x).toBeLessThan(-6);
  });

  it('level ground: kept whole', () => {
    expect(landingGroundVelocity(3, -4, { vy: -9, normal: { x: 0, y: 1, z: 0 } })).toEqual({ x: 3, z: -4 });
  });

  it('another body, the same', () => {
    const body = new RemotePhysicsObject({
      position: { cell: 0xa9b40012, pos: { x: 60, y: 38, z: 100 }, orient: { w: 1, x: 0, y: 0, z: 0 } }, state: 0x400,
    } as ConstructorParameters<typeof RemotePhysicsObject>[0]);
    body.flight = (from, o) => ({
      at: { x: from.x + o.x, y: from.y + o.y, z: from.z + o.z }, landed: { normal: { x: N.x, y: 0, z: N.y }, terrain: true },
      wallNormal: null, stopped: false, air: { stationary: 0 }, rest: null, lost: false,
    } as never);
    body.contact = false; body.onWalkable = false;
    body.velocity = { x: 5.656854, y: 5.656854, z: -5.4374907 + 9.8 / 30 };
    (body as unknown as { calcAcceleration(): void }).calcAcceleration();
    const env = { terrainHeight: () => 0, holdsSurfaceCell: () => false, surfaceCellAt: () => 0, dungeonCellAt: () => 0 } as unknown as RemotePhysicsEnv;
    body.update(1 / 30, { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, env, 1 / 30);
    expect(body.onWalkable).toBe(true);
    expect(alongFace(body.velocity.x)).toBeCloseTo(1.406, 1);
    expect(body.velocity.y).toBeCloseTo(5.657, 2);
  });
});

it('a drawn mesh with no physics of its own stops nobody and is no floor (the raycast stand-in is gone)', () => {
  const dc = new DungeonCollision();
  const group = new THREE.Group();
  group.add(new THREE.Mesh(new THREE.BoxGeometry(1, 4, 4), new THREE.MeshBasicMaterial()));
  group.updateMatrixWorld(true);
  dc.refreshMeshes(group);
  expect(dc.getAdjustedMovement(new THREE.Vector3(-1.1, 0, 0), 0.2, 0)).toEqual([0.2, 0]);
  expect(dc.getFloorHeight(0, 0, 2)).toBeNull();
});

describe('obstacles in the air', () => {
  const world = (): { dc: DungeonCollision; sv: MovementServices } => {
    const dc = new DungeonCollision();
    dc.setTerrainLanding(() => ({ height: 0, normal: { x: 0, y: 1, z: 0 }, waterDepth: 0 }));
    return { dc, sv: {
      dungeonCollision: null, outdoorCollision: dc, creatureObstacles: null, defaultPlayerRadius: dc.playerRadius, edgeSlide: true, stepDownHeight: 1.5,
      terrain: { getHeightAt: () => 0, getTriangleNormalAt: () => ({ x: 0, y: 1, z: 0 }), isWalkable: () => true }, water: { blockWaterTypeAt: () => null },
    } as unknown as MovementServices };
  };

  it('a cylinder overhead stops the rise at the head (the old ceiling sweep saw only polygons)', () => {
    const { dc, sv } = world();
    dc.addCylinderObstacle('beam', 10, 10, 1, 3, 4);
    const top = airRise({ x: 10, z: 10, feetY: 0, inDungeon: false }, 5, sv)!;
    expect(top).toBeGreaterThan(0.8);
    expect(top).toBeLessThan(3 - 1.35);
  });

  it('a creature put against the body holds it neither in place nor off the ground', () => {
    const { dc, sv } = world();
    dc.addCylinderObstacle('drudge', 10.3, 10, 0.4, 0, 1.5);
    const away = stepAirborne({ x: 10, z: 10, feetY: 1, inDungeon: false }, { x: -0.2, y: 0.1, z: 0 }, null, sv);
    expect(away.x).toBeCloseTo(9.8, 6);
    const down = stepAirborne({ x: 10, z: 10, feetY: 0.1, inDungeon: false }, { x: 0, y: -0.3, z: 0 }, null, sv);
    expect(down.landed).not.toBeNull();
  });
});
