/**
 * BUG.air-glide-on-steep-foot: a jump that brushed a wall's battered foot (a face too steep to stand on) and then the
 * upright wall over it hung there: at 120 and 144 frames a second the body slid along the wall with no fall. The whole
 * arc is checked, height against time, at every frame rate, against ACE's own (tools/ace-physics-harness `jumps`,
 * TRACE=1; tools/sweep-air-arcs.ts is the sweep).
 *
 * CPhysicsObj::check_contact @ 0050f5b0 (ACE PhysicsObj.cs:2217), asked by get_object_info @ 00511cc0 before every
 * transition: a body moving off the face it touches is not in contact with it. CTransition::adjust_offset @ 0050a370:
 * an offset off a contact plane is snapped onto it.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { PhysicsState } from '../packages/shared/src/index.js';
import { flyBody, type BodyMotion } from '../packages/renderer/src/player/BodyQuantum.js';
import type { MovementServices } from '../packages/renderer/src/player/OutdoorMovement.js';
import { initialSlopeContact } from '../packages/renderer/src/player/SteepSlide.js';
import { airInContact, initialAirCarry } from '../packages/renderer/src/world/AirTransition.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { RemotePhysicsObject, type RemotePhysicsEnv } from '../packages/renderer/src/world/RemotePhysics.js';
import { remoteBodyShape, remoteFlight, remoteTransition } from '../packages/renderer/src/world/RemoteTransition.js';
import { buildLandblockWorld } from './_harness/a9b4-world.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { dungeonNav } from './_harness/dungeonNav.js';
import { liveFramesOver } from './_harness/liveFrames.js';
import { surfaceWalk } from './_harness/surfaceFrames.js';

const at = (p: string): string => resolve(__dirname, '..', p);
const EOR = existsSync(at('dat/client_portal.dat')) && existsSync(at('dat/client_cell_1.dat'));
const DM_DATS = { portal: 'dat-sets/classic-dereth-1.0/client_portal.dat', cell: 'dat-sets/classic-dereth-1.0/client_cell_1.dat' };
const DM = existsSync(at(DM_DATS.portal)) && existsSync(at(DM_DATS.cell));

interface Jump { cell: number; x: number; y: number; z: number; vx: number; vy: number; up: number }
/** "cell x y z heading speed height", the harness's own line. */
const parse = (s: string): Jump => {
  const [cell, x, y, z, heading, speed, height] = s.split(' ');
  const r = Number(heading) * Math.PI / 180;
  return { cell: parseInt(cell, 16), x: +x, y: +y, z: +z, vx: Math.sin(r) * +speed, vy: Math.cos(r) * +speed, up: Math.sqrt(19.6 * +height) };
};
/** The heights over the start at each 0.1 s. */
const tenths = (feet: number[], z: number, fps: number, n: number): number[] =>
  Array.from({ length: n }, (_, i) => feet[Math.min(feet.length, Math.round((i + 1) * fps / 10)) - 1] - z);
function expectArc(feet: number[], z: number, fps: number, ace: number[], air: number): void {
  tenths(feet, z, fps, ace.length).forEach((h, i) => expect(Math.abs(h - ace[i]), `height at ${(i + 1) / 10} s: ${h.toFixed(2)}, ACE ${ace[i]}`).toBeLessThan(0.15));
  expect(Math.abs(feet.length / fps - air), `in the air ${(feet.length / fps).toFixed(2)} s, ACE ${air}`).toBeLessThan(0.06);
}

async function outdoorArc(line: string, fps: number, dats?: { portal: string; cell: string }, legs: [number, number][] = []): Promise<number[]> {
  const j = parse(line), bx = j.cell >>> 24, by = (j.cell >>> 16) & 255;
  const sv = (await buildLandblockWorld(bx, by, { interiors: true, around: 1, ...(dats ? { dats } : {}) }))({ slidingNormal: null });
  const frames = surfaceWalk(sv, bx, by, { at: j, legs, dt: 1 / fps, seconds: 3, jumpUp: j.up, jumpAlong: { x: j.vx, y: j.vy } });
  const landed = frames.findIndex((f, i) => i > 3 && f.feet <= j.z + 1e-3);
  return frames.slice(0, landed < 0 ? undefined : landed + 1).map((f) => f.feet);
}
async function dungeonArc(line: string, fps: number): Promise<number[]> {
  const j = parse(line), lb = (j.cell & 0xffff0000) >>> 0, feet: number[] = [];
  let down = false;
  liveFramesOver(await dungeonNav(lb, { statics: true }), lb, j, {
    jump: { vx: j.vx, vy: j.vy, up: j.up }, dt: 1 / fps, seconds: 3, onFrame: (f) => { if (!down) feet.push(f.z); down ||= f.onGround; },
  });
  return feet;
}

const YARAQ = 'da55001d 72.420 98.800 20 195 6.6 1.24';
const YARAQ_ACE = [0.44, 0.76, 0.99, 1.14, 1.19, 1.15, 1.0, 0.76, 0.42];

describe.skipIf(!EOR)('a jump along a wall with a battered foot keeps its fall at every frame rate', () => {
  it.each([60, 120, 144, 240])('Yaraq, end of retail, %i fps', async (fps) => {
    expectArc(await outdoorArc(YARAQ, fps), 20, fps, YARAQ_ACE, 1.01);
  }, 120_000);

  it('with the run key held through it: the keys move nothing in the air', async () => {
    expect(await outdoorArc(YARAQ, 120, undefined, [[60, 52]])).toEqual(await outdoorArc(YARAQ, 120));
  }, 120_000);

  it.each<[string, string, number[], number]>([
    ['0x02F5', '02f5015d 111.715 -261.612 -48 115 6.02 1.32', [0.45, 0.84, 1.03, 1.08, 1.03, 0.89, 0.63, 0.29], 0.87],
    ['0x0145', '0145012d 54.230 -41.821 0 140 6.72 1.43', [0.51, 0.96, 1.03, 1.0, 0.88, 0.66, 0.32], 0.79],
  ])('a dungeon room, %s, 144 fps', async (_what, line, ace, air) => {
    expectArc(await dungeonArc(line, 144), parse(line).z, 144, ace, air);
  }, 120_000);
});

it.skipIf(!DM)('the same on a Dark Majesty server', async () => {
  expectArc(await outdoorArc('da55003f 171.523 159.652 20 10 5.82 1.23', 144, DM_DATS), 20, 144, [0.44, 0.8, 1.04, 1.2, 1.24, 1.2, 1.05, 0.81, 0.45], 1.01);
}, 120_000);

describe('contact with a steep face (check_contact @ 0050f5b0)', () => {
  const steep = { x: 0.97014, y: 0, z: 0.24254 };
  it('is lost by a body moving off it, kept by one moving into or along it', () => {
    const air = { ...initialAirCarry(), steep, stationary: 1 };
    expect(airInContact(air, { x: 0.085, y: -6, z: 2 })).toEqual({ ...air, steep: null });
    expect(airInContact(air, { x: -1, y: -6, z: 2 })).toBe(air);
    expect(airInContact(air, { x: 0, y: -6, z: 0 })).toBe(air);
    expect(airInContact(null, { x: 1, y: 0, z: 0 })).toBeNull();
  });
});

describe.skipIf(!EOR)('another body in the air', () => {
  /** The shipped remote body flown from `line`; every quantum's place. */
  function fly(line: string, fps: number, world: Parameters<typeof remoteTransition>[0], env: RemotePhysicsEnv, ox: number, oy: number): { x: number; y: number; z: number }[] {
    const j = parse(line);
    const shape = remoteBodyShape(new SetupModel(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x02000001)!)), 1)!;
    const b = new RemotePhysicsObject({
      position: { cell: j.cell, pos: { x: ox + j.x, y: oy + j.y, z: j.z }, orient: { w: 1, x: 0, y: 0, z: 0 } },
      state: PhysicsState.ReportCollisions | PhysicsState.Gravity | PhysicsState.EdgeSlide,
    } as ConstructorParameters<typeof RemotePhysicsObject>[0]);
    const slide = { slidingNormal: null };
    b.numSphere = 2;
    b.transition = (to, o) => remoteTransition(world, { shape, cell: b.bodyCell, from: b.pos, to, edgeSlide: true, slide, wantGround: o.wantGround, obstacles: null });
    b.flight = (from, offset, air) => remoteFlight(world, { shape, cell: b.bodyCell, from, offset, air, edgeSlide: true, slide, obstacles: null });
    b.contact = false;
    b.onWalkable = false;
    b.velocity = { x: j.vx, y: j.vy, z: j.up };
    (b as unknown as { calcAcceleration(): void }).calcAcceleration();
    const out: { x: number; y: number; z: number }[] = [], dt = 1 / fps + 1e-9;
    for (let t = 0; t < 6 && !b.onWalkable; t += dt) {
      b.update(dt, { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, env, t + dt);
      out.push({ x: b.pos.x - ox, y: b.pos.y - oy, z: b.pos.z });
    }
    return out;
  }
  const none = { getHeightAt: () => null, getTriangleNormalAt: () => null, isWalkable: () => true };

  it('falls past a steep foot as ours does (0x0286)', async () => {
    const line = '02860139 153.418 -48.247 -24 335 3.74 0.84';
    const { col } = await dungeonNav(0x02860000, { statics: true });
    const world = { outdoor: new DungeonCollision(), dungeon: col, terrain: none, water: { blockWaterTypeAt: () => null }, waterDepthAt: () => 0 } as unknown as Parameters<typeof remoteTransition>[0];
    const env = { terrainHeight: () => null, holdsSurfaceCell: () => false, surfaceCellAt: () => 0,
      dungeonCellAt: (x: number, y: number, z: number, from: number) => col.findCellContaining(x, y, z + 0.48, from) } as unknown as RemotePhysicsEnv;
    expectArc(fly(line, 30, world, env, 0x02 * 192, 0x86 * 192).map((p) => p.z), -24, 30, [0.32, 0.63, 0.85, 0.97, 0.99, 0.92, 0.75, 0.48, 0.12], 0.93);
  }, 120_000);

  // At 120 fps up to three frames fall between two quanta; each counted as a stationary one, and the third stood the
  // slider up on the cliff (BUG.remote-slide-stuck-high-fps).
  it.each([30, 60, 120, 144, 240])('slides on down a hillside it jumped onto, not stood up on the slope (%i fps)', async (fps) => {
    const sv = (await buildLandblockWorld(0x1d, 0xb6, { interiors: true, around: 1 }))({ slidingNormal: null });
    const col = sv.outdoorCollision as DungeonCollision;
    const world = { outdoor: col, dungeon: null, terrain: sv.terrain, water: sv.water, waterDepthAt: () => 0 } as unknown as Parameters<typeof remoteTransition>[0];
    const env = {
      terrainHeight: (x: number, y: number) => sv.terrain.getHeightAt(x, y),
      terrainNormal: (x: number, y: number) => { const n = sv.terrain.getTriangleNormalAt(x, y); return n && { x: n.x, y: n.z, z: n.y }; },
      holdsSurfaceCell: (c: number) => col.hasCell(c), surfaceCellAt: (x: number, y: number, z: number, from: number) => col.nextBodyCell(from, x, y, z), dungeonCellAt: () => 0,
    } as unknown as RemotePhysicsEnv;
    const path = fly('1db6003b 168.167 49.878 120 155 6.68 1.40', fps, world, env, 0x1d * 192, 0xb6 * 192);
    const end = path[path.length - 1];
    expect(end.z).toBeCloseTo(90, 0); // ACE: at the foot, 177.48 23.81 90.00, after 3.30 s; ours stood up at 103.3
    expect(Math.abs(path.length / fps - 3.3)).toBeLessThan(0.2);
  }, 120_000);
});

describe('a jump onto a creature falls off it at every frame rate', () => {
  const arc = (fps: number, x: number, add: (dc: DungeonCollision) => void): number[] => {
    const dc = new DungeonCollision();
    dc.setTerrainLanding(() => ({ height: 0, normal: { x: 0, y: 1, z: 0 }, waterDepth: 0 }));
    add(dc);
    const sv = {
      dungeonCollision: null, outdoorCollision: dc, creatureObstacles: null, defaultPlayerRadius: dc.playerRadius, edgeSlide: true, stepDownHeight: 1.5, slide: { slidingNormal: null },
      terrain: { getHeightAt: () => 0, getTriangleNormalAt: () => ({ x: 0, y: 1, z: 0 }), isWalkable: () => true }, water: { blockWaterTypeAt: () => null },
    } as unknown as MovementServices;
    const body: BodyMotion = { airborne: true, baseY: 0, offsetY: 0, velocityX: 4, velocityY: Math.sqrt(19.6 * 1.4), velocityZ: 0, groundVelocity: null, slope: initialSlopeContact(), prevFeetY: null };
    let p = { x, z: 10 };
    const feet: number[] = [];
    for (let t = 0; t < 4 && body.airborne; t += 1 / fps) {
      const r = flyBody(body, p, 1 / fps, sv, { inDungeon: false, gravity: -9.8, hitGround: () => {} });
      p = { x: r.x, z: r.z };
      feet.push(body.baseY + body.offsetY);
    }
    return feet;
  };
  /** The longest the feet go without gravity taking speed off them, s. */
  const hung = (feet: number[], fps: number): number => {
    let worst = 0, run = 0;
    for (let i = 2; i < feet.length - 1; i++) {
      const gained = (feet[i] - 2 * feet[i - 1] + feet[i - 2]) * fps * fps;
      run = gained > -0.5 ? run + 1 : 0;
      worst = Math.max(worst, run / fps);
    }
    return worst;
  };
  it.each([30, 60, 120, 144])('%i fps', (fps) => {
    for (const x of [6.5, 7, 7.5, 8, 8.5]) {
      for (const add of [
        (dc: DungeonCollision): void => { dc.addCylinderObstacle('creature:1', 10, 10, 0.4, 0, 1.0); },
        (dc: DungeonCollision): void => { dc.addSphereObstacle('creature:1', 10, 0.6, 10, 0.6); },
      ]) {
        const feet = arc(fps, x, add);
        expect(feet.length / fps, `start ${x}`).toBeLessThan(1.6);
        expect(hung(feet, fps), `start ${x}`).toBeLessThan(0.1);
      }
    }
  });
});
