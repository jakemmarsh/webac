/**
 * BUG.building-shell-past-its-cell — a building's shell is met only from the one land cell under its frame's origin
 * (CLandBlock::init_buildings @ 0x0052fd80, CSortCell::find_collisions @ 0x005340a0; 1999 client.exe 0x0047a7c0 /
 * 0x0049e370). Prod, AC1999, 2026-12-30: a player stood on the corner landing of the 0x3D31 tower's outside stair where
 * it hangs over the next cell. Ours held the body there; the server's copy fell through it, again and again, until its
 * position was forced on the player.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import * as THREE from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { DungeonCollision, collisionKey } from '../packages/renderer/src/world/DungeonCollision.js';
import type { MovementServices } from '../packages/renderer/src/player/OutdoorMovement.js';
import { buildLandblockWorld } from './_harness/a9b4-world.js';
import { DAT_PATHS, DAT_SETS_DIR } from './_harness/dat.js';
import { surfaceWalk, type SurfaceFrame, type SurfaceWalk } from './_harness/surfaceFrames.js';

type V3 = [number, number, number];
const IDQ = { w: 1, x: 0, y: 0, z: 0 };

/** One BSP leaf holding every polygon, in the DAT's shapes. */
function gfx(polys: V3[][]) {
  const vertices = new Map<number, unknown>(), physicsPolygons = new Map<number, unknown>();
  polys.forEach((p, k) => {
    const vertexIndices = p.map(([x, y, z]) => { const i = vertices.size; vertices.set(i, { origin: { x, y, z }, normal: { x: 0, y: 0, z: 1 }, uvs: [] }); return i; });
    physicsPolygons.set(k, { vertexIndices, numPts: p.length, stippling: 0, sidesType: 0, posSurface: 0, negSurface: 0, posUVIndices: [], negUVIndices: [] });
  });
  const rootNode = { type: 'LEAF', solid: 0, sphere: { origin: { x: 0, y: 0, z: 0 }, radius: 60 }, inPolys: [...physicsPolygons.keys()] };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { physicsBSP: { rootNode }, physicsPolygons, vertexArray: { vertices } } as any;
}

/** A deck at z 10, 40 m square round the frame's origin, with a wall across its east side at x + 18. */
const DECK: V3[][] = [
  [[-20, -20, 0], [20, -20, 0], [20, 20, 0], [-20, 20, 0]],
  [[18, -20, 5], [18, 20, 5], [18, 20, 0], [18, -20, 0]],
];

/** The deck with its origin at (x, y) of the landblock whose corner is (bx, by), as a building or a static. */
function deck(x: number, y: number, bx: number, by: number, building: boolean): DungeonCollision {
  const dc = new DungeonCollision();
  dc.addGfxObjCollision(building ? collisionKey.building(0x3d31, 0, 'p', 0) : 'st:deck', gfx(DECK), { x, y, z: 10 }, IDQ, bx, by, 1, { building });
  return dc;
}

describe('a building shell and its land cell', () => {
  // Origin (36, 36): the cell x 24-48, y 24-48. The deck runs from 16 to 56.
  const held = (dc: DungeonCollision, x: number, y: number): boolean => dc.getFloorHeight(x, y, 10, 0.5) !== null;

  it('holds a body in its cell and as far past it as the body\'s spheres reach (0.48 m)', () => {
    const dc = deck(36, 36, 0, 0, true);
    for (const [x, y] of [[36, 36], [24.1, 47.9], [48.4, 36], [36, 23.6], [23.6, 23.6]]) expect(held(dc, x, y), `${x},${y}`).toBe(true);
    for (const [x, y] of [[48.6, 36], [36, 23.4], [23.4, 36], [36, 48.6], [23.4, 23.6], [52, 52]]) expect(held(dc, x, y), `${x},${y}`).toBe(false);
  });

  it('a wall of it past the cell is no wall; a static\'s is', () => {
    const step = (dc: DungeonCollision): number => dc.getAdjustedMovement(new THREE.Vector3(53.4, 10.02, 36), 0.2, 0)[0];
    expect(step(deck(36, 36, 0, 0, true))).toBeCloseTo(0.2, 9);
    expect(step(deck(36, 36, 0, 0, false))).toBeLessThan(0.2);
  });

  it('a static keeps its whole deck: it stands in every cell it touches', () => {
    const dc = deck(36, 36, 0, 0, false);
    for (const [x, y] of [[36, 36], [52, 36], [18, 18], [52, 52]]) expect(held(dc, x, y)).toBe(true);
  });

  it('the cell is the one under the origin across a landblock edge too', () => {
    // Block corner (192, 384), origin at local (-6, 12): global x 186, the last cell of the block west of it.
    const dc = deck(-6, 12, 192, 384, true);
    for (const [x, y] of [[186, 396], [169, 396], [192.4, 396]]) expect(held(dc, x, y), `${x},${y}`).toBe(true);
    for (const [x, y] of [[192.6, 396], [200, 396], [167.4, 396]]) expect(held(dc, x, y), `${x},${y}`).toBe(false);
  });

  it('a missile flies through the part past the cell and hits the part in it', () => {
    const dc = deck(36, 36, 0, 0, true);
    const drop = (x: number) => dc.sweepSphere({ x, y: 12, z: 36 }, { x, y: 8, z: 36 }, 0.1);
    expect(drop(36)).not.toBeNull();
    expect(drop(53)).toBeNull();
  });
});

const ERAS: [string, { portal: string; cell: string; ac1999?: boolean }][] = [
  ['end of retail', { portal: DAT_PATHS.portal, cell: DAT_PATHS.cell }],
  ['Dark Majesty', { portal: resolve(DAT_SETS_DIR, 'classic-dereth-1.1/client_portal.dat'), cell: resolve(DAT_SETS_DIR, 'classic-dereth-1.1/client_cell_1.dat') }],
  ['AC1999', { portal: resolve(DAT_SETS_DIR, 'ac1999-retail/portal.dat'), cell: resolve(DAT_SETS_DIR, 'ac1999-retail/cell.dat'), ac1999: true }],
];

for (const [era, dats] of ERAS) {
  // The tower (0x010011F3) stands at (156, 60, 250): cell x 144-168, y 48-72. Its stair's corner landing is at z 258 over
  // x 142-148, y 46-52, with the cliff's foot far under the part past the cell.
  describe.skipIf(!existsSync(dats.portal) || !existsSync(dats.cell))(`the 0x3D31 tower's stair, ${era}`, () => {
    let S: MovementServices;
    beforeAll(async () => { S = (await buildLandblockWorld(0x3d, 0x31, { interiors: true, dats }))({ slidingNormal: null }); }, 60_000);
    const run = (w: SurfaceWalk): SurfaceFrame[] => surfaceWalk(S, 0x3d, 0x31, { speed: 7, ...w });
    const past = (f: SurfaceFrame): boolean => f.x < 144 - 0.48 || f.y < 48 - 0.48;

    it('a body at the reported spot falls to the cliff, as the server\'s copy did', () => {
      const f = run({ at: { x: 143.1, y: 46.8, z: 258 }, legs: [[143.1, 60]], speed: 1e-6, seconds: 2.5 });
      // Free fall: 11.6 m down 1.55 s after it began, straight down (prod's echo trail).
      const at = f[Math.round(1.55 * 60)];
      expect(258 - at.feet).toBeGreaterThan(9);
      expect(Math.hypot(at.x - 143.1, at.y - 46.8)).toBeLessThan(0.6);
      expect(f.at(-1)!.feet).toBeLessThan(240);
      for (const p of f) if (p.terrain !== null) expect(p.feet).toBeGreaterThan(p.terrain - 0.6);
    });

    it('a body running off the landing\'s corner never stands past the cell\'s reach', () => {
      for (const to of [[145, 40], [141, 45], [138, 50]] as [number, number][]) {
        const f = run({ at: { x: 146, y: 50.5, z: 258 }, legs: [to], seconds: 4 });
        expect(f.some((p) => past(p) && Math.abs(p.feet - 258) < 0.05), `to ${to}`).toBe(false);
        expect(f.at(-1)!.feet).toBeCloseTo(258, 2);
      }
    });

    it('it is not stuck at that border: it walks back', () => {
      const out = run({ at: { x: 146, y: 50.5, z: 258 }, legs: [[145, 40]], seconds: 2 }).at(-1)!;
      const back = run({ at: { x: out.x, y: out.y, z: out.feet }, legs: [[146, 51]], seconds: 3 }).at(-1)!;
      expect(Math.hypot(back.x - 146, back.y - 51)).toBeLessThan(0.5);
      expect(back.feet).toBeCloseTo(258, 2);
    });

    it('the stair climbs from the ground round the corner and comes down again', () => {
      const up: [number, number][] = [[150, 51], [147, 51], [147, 60], [147, 68.5], [155, 69]];
      const a = run({ at: { x: 158, y: 51, z: 253 }, legs: up, seconds: 12 }).at(-1)!;
      expect(Math.hypot(a.x - 155, a.y - 69)).toBeLessThan(0.5);
      expect(a.feet).toBeGreaterThan(269);
      const b = run({ at: { x: a.x, y: a.y, z: a.feet }, legs: [[147, 69], [147, 60], [147, 51], [152, 51], [163, 51]], seconds: 12 }).at(-1)!;
      expect(Math.hypot(b.x - 163, b.y - 51)).toBeLessThan(0.5);
      expect(b.feet).toBeLessThan(251);
    });
  });
}
