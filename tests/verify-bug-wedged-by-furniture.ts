/**
 * BUG.wedged-by-furniture — a body between a wall and a round obstacle (a
 * barrel, a table lamp, a creature) crept along the wall into it, a few
 * centimetres a frame, and then was held or let through by the overlap.
 *
 * CTransition::transitional_insert(3) @ 0050b6f0 inserts a slid position
 * again, against every cell and object, up to three times; what met nothing
 * is kept and validate_transition @ 0050aa70 puts any other back.
 * DungeonCollision tested the slide along a wall against the BSPs only.
 *
 * The dungeon walks' expected ends are ACE's port of the retail transition
 * (tools/ace-physics-harness, `runs`) from the same start, headings and
 * 0.1 m steps.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';
import { DAT_PATHS, dataPath } from './_harness/dat.js';
import type { DungeonNav } from './_harness/dungeonNav.js';

/** A wall through x = 2 (AC y −20..20, z 0..3) facing −x. */
function wall(): never {
  const pts = [[2, 20, 0], [2, -20, 0], [2, -20, 3], [2, 20, 3]];
  const vertices = new Map(pts.map(([x, y, z], i) => [i, { origin: { x, y, z }, normal: { x: 0, y: 0, z: 1 }, uvs: [] }]));
  const physicsPolygons = new Map([[0, { vertexIndices: [0, 1, 2, 3], numVertices: 4, stippling: 0, sidesType: 0, portalIndex: -1, polyId: 0 }]]);
  const rootNode = { type: 'LEAF', solid: 0, sphere: { origin: { x: 0, y: 0, z: 0 }, radius: 100 }, inPolys: [0] };
  return { physicsBSP: { rootNode }, physicsPolygons, vertexArray: { vertices } } as never;
}

function world(): DungeonCollision {
  const dc = new DungeonCollision();
  dc.addGfxObjCollision(1, wall(), { x: 0, y: 0, z: 0 }, { w: 1, x: 0, y: 0, z: 0 }, 0, 0);
  return dc;
}

function walk(dc: DungeonCollision, pos: THREE.Vector3, dx: number, dz: number, n: number, each?: () => void): void {
  for (let i = 0; i < n; i++) {
    const [ax, az] = dc.getAdjustedMovement(pos, dx, dz);
    pos.x += ax;
    pos.z += az;
    each?.();
  }
}

describe('the slide along a wall meets the obstacles too (transitional_insert)', () => {
  for (const kind of ['cylinder', 'sphere'] as const) {
    it(`a body pressed to a wall stops at a ${kind} beside it, never inside it`, () => {
      const dc = world();
      const R = 0.5, ox = 1, oy = 0;
      if (kind === 'cylinder') dc.addCylinderObstacle('creature', ox, oy, R, 0, 1.8);
      else dc.addSphereObstacle('creature', ox, dc.lowerSphereHeight, oy, R);
      const body = dc.bodySphereLayout.radius;
      const pos = new THREE.Vector3(1.5, 0, -2);
      let nearest = Infinity;
      // Into the wall and along it, 0.1 m a frame.
      walk(dc, pos, 0.08, 0.06, 60, () => { nearest = Math.min(nearest, Math.hypot(pos.x - ox, pos.z - oy)); });
      expect(pos.z).toBeGreaterThan(-1.2); // it did walk up to it
      expect(nearest).toBeGreaterThan(R + body - 0.005);
      expect(pos.z).toBeLessThan(0);
      // And back out the way it came.
      const z = pos.z;
      walk(dc, pos, 0, -0.1, 10);
      expect(pos.z).toBeCloseTo(z - 1, 3);
    });
  }
});

/** Landblock, start (landblock-local), [heading, 0.1 m frames] legs, and where the oracle ends. */
type Walk = { lb: number; from: [number, number, number]; legs: [number, number][]; end: [number, number] };
const LIMIT = 0.05;

function runWalks(dats: () => { portal: DatDatabase; cell: DatDatabase }, walks: Walk[]): void {
  const navs = new Map<number, DungeonNav>();
  beforeAll(async () => {
    const { dungeonNav } = await import('./_harness/dungeonNav.js');
    const d = dats();
    for (const w of walks) if (!navs.has(w.lb)) navs.set(w.lb, await dungeonNav(w.lb, { dats: d, statics: true }));
  }, 120_000);
  for (const w of walks) {
    it(`0x${(w.lb >>> 16).toString(16).padStart(4, '0')} from (${w.from.join(', ')}) along ${w.legs.map((l) => l[0]).join(', ')} ends where the retail transition does`, () => {
      const OX = (w.lb >>> 24) * 192, OY = ((w.lb >>> 16) & 0xff) * 192;
      const slide = { slidingNormal: null };
      let p = { x: OX + w.from[0], y: OY + w.from[1], z: w.from[2] };
      for (const [h, n] of w.legs) {
        const a = (h * Math.PI) / 180;
        for (let i = 0; i < n; i++) p = navs.get(w.lb)!.stepBody(p, Math.sin(a) * 0.1, Math.cos(a) * 0.1, 0.1 / 6, slide);
      }
      expect(Math.hypot(p.x - OX - w.end[0], p.y - OY - w.end[1])).toBeLessThan(LIMIT);
    });
  }
}

const EOL = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
describe.skipIf(!EOL)('walks among dungeon furniture, end of retail', () => {
  runWalks(() => ({ portal: new DatDatabase(new FileDatBytes(DAT_PATHS.portal)), cell: new DatDatabase(new FileDatBytes(DAT_PATHS.cell)) }), [
    { lb: 0x02ba0000, from: [122.8925, -44.4935, -18], legs: [[90, 19], [165, 16]], end: [124.5184, -45.0664] },
    { lb: 0x02ba0000, from: [124.0645, -44.7322, -18], legs: [[150, 20]], end: [124.5144, -45.0586] },
  ]);
});

const DM = dataPath('dat-sets/classic-dereth-1.0/client_portal.dat'), DMC = dataPath('dat-sets/classic-dereth-1.0/client_cell_1.dat');
// The first two are the reported spot: a pocket between a wall and the furniture 0x02000267. The retail transition is
// held there too (at 0-45 and 135-345 degrees); the old slide let ours creep 0.6 and 0.9 m through the overlap.
describe.skipIf(!existsSync(DM) || !existsSync(DMC))('walks among dungeon furniture, Dark Majesty', () => {
  runWalks(() => ({ portal: new DatDatabase(new FileDatBytes(DM)), cell: new DatDatabase(new FileDatBytes(DMC)) }), [
    { lb: 0x03650000, from: [55.6, -92.88, 0], legs: [[15, 32]], end: [55.6, -92.88] },
    { lb: 0x03650000, from: [55.6, -92.88, 0], legs: [[195, 32]], end: [55.6, -92.88] },
    { lb: 0x03650000, from: [84.3111, -74.0616, 5.05], legs: [[15, 16], [330, 9]], end: [84.5153, -73.8593] },
    { lb: 0x03650000, from: [7.9853, -44.5124, 6.9571], legs: [[105, 12]], end: [8.0819, -44.5124] },
    // The old slide went on into the furniture and ended on top of it, 0.81 m up.
    { lb: 0x03650000, from: [5.5096, -105.5097, 0], legs: [[120, 20]], end: [6.5954, -106.1846] },
  ]);
});
