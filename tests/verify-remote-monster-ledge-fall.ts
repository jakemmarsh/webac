/**
 * OBS.eor-chaser-dropped-a-floor — a monster held to a player by the stick was put on the floor below in one frame.
 *
 * Production (end of retail, dungeon 0x013B, cells 013b0218 and 013b0222): a Mosswart drawn 10 m under the player its
 * server copy stood beside and hit. ACE sends creatures without EdgeSlide (state 0x408), so nothing slides them along
 * an edge. CTransition::step_down @ 0050b2a0 then stands them on the floor's plane as far out as the lowered sphere
 * touches it, and past that the transition ends with no contact plane (validate_transition @ 0050aa70) and the body
 * falls. Ours sank down the edge from r / 2 out, and past the edge snapped to the floor below, still in contact.
 *
 * Drives the shipped remoteFlight, remoteTransition, DungeonCollision and RemotePhysicsObject, over a synthetic ledge and over the
 * real 0x013B shaft. The distances in the shaft are those ACE's own physics gives at the same spots.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { makePlane, PhysicsState, type PhysicsPolygon } from '@ac/shared';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { remoteFlight, remoteTransition, type RemoteBodyShape, type RemoteTransitionWorld } from '../packages/renderer/src/world/RemoteTransition.js';
import { RemotePhysicsObject, type RemotePhysicsEnv } from '../packages/renderer/src/world/RemotePhysics.js';
import { AC1999_WORLD_RULES } from '../packages/renderer/src/era/EraWorldRules.js';
import { DAT_PATHS } from './_harness/dat.js';
import { dungeonNav } from './_harness/dungeonNav.js';

/** Setup 0x02000b4f (Mosswart, end of retail portal.dat). */
const MOSSWART: RemoteBodyShape = {
  radius: 0.6619, height: 1.601, stepUpHeight: 0.6504, stepDownHeight: 1.3, sphereRadius: 0.468, sphereHeights: [0.4625, 1.1275],
};
const CREATURE = PhysicsState.ReportCollisions | PhysicsState.Gravity; // 0x408, as ACE sends one

type V = { x: number; y: number; z: number };

function worldOf(dungeon: DungeonCollision): RemoteTransitionWorld {
  return {
    outdoor: new DungeonCollision(), dungeon,
    terrain: { getHeightAt: () => null, getTriangleNormalAt: () => null, isWalkable: () => true },
    water: { blockWaterTypeAt: () => null }, waterDepthAt: () => 0,
  } as unknown as RemoteTransitionWorld;
}

/** A body in `dungeon` that walks (vx, vy) m/s, or is held where it stands; `frames` of 1/60 s. */
function mover(dungeon: DungeonCollision, start: V, state: number, cellAt: (x: number, y: number, z: number, from: number) => number) {
  const world = worldOf(dungeon);
  const log = { left: 0, hit: 0 };
  const body = new RemotePhysicsObject({
    position: { cell: cellAt(start.x, start.y, start.z, 0), pos: { ...start }, orient: { w: 1, x: 0, y: 0, z: 0 } }, state,
  } as ConstructorParameters<typeof RemotePhysicsObject>[0]);
  body.numSphere = 2;
  body.motion = { ...body.motion, leaveGround: () => { log.left++; }, hitGround: () => { log.hit++; } };
  const slide = { slidingNormal: null };
  body.transition = (to, o) => remoteTransition(world, {
    shape: MOSSWART, cell: body.bodyCell, from: body.pos, to,
    edgeSlide: (body.state & PhysicsState.EdgeSlide) !== 0, slide, wantGround: o.wantGround, obstacles: null,
  });
  body.flight = (from, offset, air) => remoteFlight(world, {
    shape: MOSSWART, cell: body.bodyCell, from, offset, air,
    edgeSlide: (body.state & PhysicsState.EdgeSlide) !== 0, slide, obstacles: null,
  });
  const env = {
    terrainHeight: () => null, holdsSurfaceCell: () => false, surfaceCellAt: () => 0, dungeonCellAt: cellAt,
  } as unknown as RemotePhysicsEnv;
  let now = 0;
  const drops: number[] = [];
  const step = (vx: number, vy: number, frames: number) => {
    for (let i = 0; i < frames; i++) {
      const z = body.pos.z, had = body.contact;
      const dt = 1 / 60;
      body.update(dt, { origin: { x: had ? vx * dt : 0, y: had ? vy * dt : 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, env, now += dt);
      if (had && body.contact) drops.push(z - body.pos.z);
    }
  };
  return { body, step, log, drops };
}

function quad(...v: [number, number, number][]): PhysicsPolygon {
  const vertices = v.map(([x, y, z]) => ({ x, y, z }));
  return { vertices, plane: makePlane(vertices), numPts: 4 };
}
const CELL = 0x01d90105;
/** Floors x0..x1 (normal +z) over y −10..10 as one dungeon cell, and the rock face under a ledge (normal +x at `x`). */
function dungeonOf(floors: { x0: number; x1: number; z: number }[], face?: { x: number; from: number; to: number }): DungeonCollision {
  const dc = new DungeonCollision();
  const vertices = new Map<number, unknown>();
  const polys = new Map<number, unknown>();
  const quads = floors.map((f) => quad([f.x0, -10, f.z], [f.x1, -10, f.z], [f.x1, 10, f.z], [f.x0, 10, f.z]));
  if (face) quads.push(quad([face.x, -10, face.from], [face.x, 10, face.from], [face.x, 10, face.to], [face.x, -10, face.to]));
  quads.forEach((q, i) => {
    q.vertices.forEach((o, k) => vertices.set(i * 4 + k, { origin: o, normal: { x: 0, y: 0, z: 1 }, uvs: [] }));
    polys.set(i, { vertexIndices: [0, 1, 2, 3].map((k) => i * 4 + k), numVertices: 4, stippling: 0, sidesType: 0, portalIndex: -1, polyId: i });
  });
  dc.addGfxObjCollision(CELL, {
    physicsBSP: { rootNode: { type: 'LEAF', solid: 0, sphere: { origin: { x: 0, y: 0, z: 0 }, radius: 60 }, inPolys: [...polys.keys()] } },
    physicsPolygons: polys, vertexArray: { vertices },
  } as never, { x: 0, y: 0, z: 0 }, { w: 1, x: 0, y: 0, z: 0 }, 0, 0);
  return dc;
}

describe('a synthetic ledge, 4 m over the floor below', () => {
  const ledge = () => dungeonOf([{ x0: -10, x1: 0, z: 0 }, { x0: -10, x1: 20, z: -4 }]);

  it('a creature walking off it loses contact and falls; it is never put on the floor below in a frame', () => {
    const m = mover(ledge(), { x: -2, y: 0, z: 0 }, CREATURE, () => CELL);
    m.step(4, 0, 40); // 2.67 m: past the 0.43 m it may stand out
    expect(m.body.contact).toBe(false);
    expect(m.log.left).toBe(1);
    expect(m.body.pos.z).toBeGreaterThan(-1);
    m.step(4, 0, 120);
    expect(m.body.contact).toBe(true);
    expect(m.body.pos.z).toBeCloseTo(-4, 3);
    expect(Math.max(...m.drops)).toBeLessThan(MOSSWART.stepDownHeight);
  });

  it('a drop within the step down is walked down, in contact', () => {
    const m = mover(dungeonOf([{ x0: -10, x1: 0, z: 0 }, { x0: 0, x1: 20, z: -1 }]), { x: -2, y: 0, z: 0 }, CREATURE, () => CELL);
    m.step(4, 0, 90);
    expect(m.body.contact).toBe(true);
    expect(m.log.left).toBe(0);
    expect(m.body.pos.x).toBeGreaterThan(3);
    expect(m.body.pos.z).toBeCloseTo(-1, 3);
  });

  it('an EdgeSlide body (every player, a few creatures) is still held at the edge', () => {
    const m = mover(ledge(), { x: -2, y: 0, z: 0 }, CREATURE | PhysicsState.EdgeSlide, () => CELL);
    m.step(4, 0, 180);
    expect(m.body.contact).toBe(true);
    expect(m.log.left).toBe(0);
    expect(m.body.pos.x).toBeLessThan(MOSSWART.sphereRadius);
    expect(m.body.pos.z).toBeCloseTo(0, 3);
  });
});

/**
 * Production, AC1999 cell 01ef0433 (a Grey Rat, wcid 219, drawn 6 m under the player its server copy stood beside). The
 * AC1999 server sends it, as most creatures, with PhysicsState 0x408 (its weenie's 1032): no EdgeSlide. The 1999
 * client then lets the stick (0x004a5160, 20 m/s, over the interpolation: 0x00483120) carry it off an edge
 * (edge_slide 0x004497b0 returns before any slide), and holds it below for as long as it is stuck.
 */
describe('an AC1999 monster stuck to a player at a ledge', () => {
  /** The rat (Setup 0x0200003D x 2.5) stands between the ledge's edge (x = 0) and a player who walks up to it. */
  const pushed = (state: number) => {
    const player = { x: -2.4, y: 0, z: 0 };
    const m = mover(dungeonOf([{ x0: -10, x1: 0, z: 0 }, { x0: -10, x1: 20, z: -4 }], { x: 0, from: -4, to: 0 }), { x: -0.7, y: 0, z: 0 }, state, () => CELL);
    m.body.motion = {
      ...m.body.motion, radius: () => 0.6965, height: () => 0.985, stickyRules: () => AC1999_WORLD_RULES.sticky, targetPosition: () => player,
    };
    m.body.sticky.stickTo(1, 0.6788, 0, 1.835);
    for (let i = 0; i < 30; i++) { player.x = Math.min(-1, player.x + 4 / 60); m.step(0, 0, 1); }
    return m;
  };

  it('falls without EdgeSlide, and a level server place does not lift it while it is stuck', () => {
    const m = pushed(CREATURE);
    expect(m.log.left).toBe(1);
    m.step(0, 0, 90);
    expect(m.body.contact).toBe(true);
    expect(m.body.pos.z).toBeCloseTo(-4, 2);
    m.body.receivePosition({ cell: CELL, pos: { x: -0.2, y: 0, z: 0 }, orient: { w: 1, x: 0, y: 0, z: 0 }, contact: true }, 1);
    m.step(0, 0, 60);
    expect(m.body.sticky.targetId).toBe(1);
    expect(m.body.pos.z).toBeCloseTo(-4, 2);
  });

  it('once the stick ends, the server place brings it back up', () => {
    const m = pushed(CREATURE);
    m.step(0, 0, 90);
    m.body.receivePosition({ cell: CELL, pos: { x: -0.2, y: 0, z: 0 }, orient: { w: 1, x: 0, y: 0, z: 0 }, contact: true }, 1);
    m.body.sticky.unStick();
    m.step(0, 0, 120);
    expect(m.body.pos.z).toBeCloseTo(0, 1);
  });

  it('stays up with EdgeSlide', () => {
    const m = pushed(CREATURE | PhysicsState.EdgeSlide);
    expect(m.log.left).toBe(0);
    expect(m.body.pos.z).toBeCloseTo(0, 1);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('the 0x013B shaft (end of retail DATs)', () => {
  const X0 = 192, Y0 = 0x3b * 192;
  let col: DungeonCollision;
  beforeAll(async () => { col = (await dungeonNav(0x013b0000, { statics: true })).col; }, 120_000);
  const cellAt = (x: number, y: number, z: number, from: number) => col.findCellContaining(x, y, z + MOSSWART.sphereHeights[0], from);

  it('stands at the balcony\'s height 0.41 m past its edge, as ACE\'s copy does (it sank from 0.23 m)', () => {
    for (const past of [0.1, 0.25, 0.32, 0.41]) {
      const m = mover(col, { x: X0 + 40, y: Y0 - 35.5, z: -24 }, CREATURE, cellAt);
      m.step(0, (0.5 + past) * 4, 15); // 0.25 s
      expect(m.body.pos.y - Y0).toBeCloseTo(-35 + past, 2);
      expect(m.body.pos.z).toBeCloseTo(-24, 2);
      expect(m.body.contact).toBe(true);
    }
  });

  it('past the edge it falls to the pit instead of being drawn there at once', () => {
    const m = mover(col, { x: X0 + 40, y: Y0 - 35.5, z: -24 }, CREATURE, cellAt);
    m.step(0, 4, 20); // 0.8 m past
    expect(m.body.contact).toBe(false);
    expect(m.body.pos.z).toBeGreaterThan(-25);
    expect(Math.abs(m.body.leftEdge!.z + 24)).toBeLessThan(MOSSWART.stepDownHeight); // attacker_far's fellM
    m.step(0, 4, 120);
    expect(m.body.contact).toBe(true);
    expect(m.body.pos.z).toBeLessThan(-32);
    expect(m.body.pos.z).toBeGreaterThan(-36.01);
    expect(Math.max(...m.drops)).toBeLessThan(MOSSWART.stepDownHeight);
  });
});
