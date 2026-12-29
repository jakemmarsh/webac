/**
 * OBS.eor-chaser-dropped-a-floor — how remote monsters move over ledges, stairs and ramps, offline.
 * Every dungeon given is built from its real EnvCells; monsters (Setup 0x02000b4f, the Mosswart) chase and stick to a
 * player who walks between nearby floor points, through the shipped RemotePhysicsObject and remoteTransition.
 *
 *   npx tsx tools/sweep-remote-ledges.ts [--scenes 60] [--secs 12] [--edge-slide] [--ac1999] [--list] 0x013b 0x01e5 ...
 *
 * Counts per dungeon: `snapped` = one frame dropped the body more than its StepDownHeight while it kept contact (never
 * right: retail loses contact and falls); `falls` = it left a floor and fell that far; `void` = it left every cell;
 * `reached` = it came within 1 m of its sticky ring on the player's level; `climbed` = it changed level (over 1 m) on
 * foot, i.e. used stairs or a ramp, which a fix for ledges must not stop.
 */
import { resolve } from 'node:path';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { PhysicsState } from '../packages/shared/src/index.js';
import { RemotePhysicsObject, type RemotePhysicsEnv } from '../packages/renderer/src/world/RemotePhysics.js';
import { remoteBodyShape, remoteFlight, remoteTransition } from '../packages/renderer/src/world/RemoteTransition.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
(globalThis as { __dirname?: string }).__dirname = resolve(import.meta.dirname, '../tests/_harness');
const { DAT_PATHS, openDat } = await import('../tests/_harness/dat.js');
const { dungeonNav, ac1999Dats } = await import('../tests/_harness/dungeonNav.js');

const args = process.argv.slice(2);
const opt = (name: string, d: number) => { const i = args.indexOf(name); return i < 0 ? d : Number(args.splice(i, 2)[1]); };
const flag = (name: string) => { const i = args.indexOf(name); if (i >= 0) args.splice(i, 1); return i >= 0; };
const scenes = opt('--scenes', 60), secs = opt('--secs', 12);
const edgeSlide = flag('--edge-slide'), era1999 = flag('--ac1999'), list = flag('--list');
/** The human player's Setup radius: the sticky ring's. */
const PLAYER_RADIUS = 0.6788225;
const RUN = 5;
let seed = 1;
const rnd = (): number => {
  // mulberry32: 32-bit integer steps. (The usual a * 1103515245 + 12345 passes 2^53 here and falls into a short cycle.)
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const setup = new SetupModel(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x02000b4f)!));
const shape = remoteBodyShape(setup, 1)!;
const total = { bodies: 0, snapped: 0, falls: 0, void: 0, reached: 0, climbed: 0 };

for (const arg of args) {
  seed = 1;
  const block = Number(arg);
  const nav = await dungeonNav((block << 16) >>> 0, { statics: true, ...(era1999 ? { dats: ac1999Dats()! } : {}) });
  const col = nav.col;
  const ox = (block >> 8) * 192, oy = (block & 0xff) * 192;
  const lower = shape.sphereHeights[0];
  const world = {
    outdoor: new DungeonCollision(), dungeon: col,
    terrain: { getHeightAt: () => null, getTriangleNormalAt: () => null, isWalkable: () => true },
    water: { blockWaterTypeAt: () => null }, waterDepthAt: () => 0,
  } as unknown as Parameters<typeof remoteTransition>[0];
  const env = {
    terrainHeight: () => null, holdsSurfaceCell: () => false, surfaceCellAt: () => 0,
    dungeonCellAt: (x: number, y: number, z: number, from: number) => col.findCellContaining(x, y, z + lower, from),
  } as unknown as RemotePhysicsEnv;
  // Floor points: a random column's floors from the dungeon's own extent.
  const spots: { x: number; y: number; z: number }[] = [];
  for (let i = 0; i < 400000 && spots.length < 1500; i++) {
    const x = ox - 40 + rnd() * 400, y = oy - 400 + rnd() * 440, from = 12 - rnd() * 90;
    const z = col.floorBelow(x, y, from);
    if (z !== null && col.findCellContaining(x, y, z + lower)) spots.push({ x, y, z });
  }
  const n = { bodies: 0, snapped: 0, falls: 0, void: 0, reached: 0, climbed: 0 };
  for (let s = 0; s < scenes && spots.length; s++) {
    seed = s * 7919 + 1; // each scene on its own numbers, so two builds run the same scenes
    const home = spots[Math.floor(rnd() * spots.length)];
    const near = spots.filter((p) => Math.hypot(p.x - home.x, p.y - home.y) < 14 && Math.abs(p.z - home.z) < 7);
    if (near.length < 4) continue;
    const pick = () => near[Math.floor(rnd() * near.length)];
    const player = { ...home };
    let goal = home, wait = 2;
    const bodies = [pick(), pick(), pick()].map((p) => {
      const b = new RemotePhysicsObject({
        position: { cell: col.findCellContaining(p.x, p.y, p.z + lower), pos: { ...p }, orient: { w: 1, x: 0, y: 0, z: 0 } },
        state: PhysicsState.ReportCollisions | PhysicsState.Gravity | (edgeSlide ? PhysicsState.EdgeSlide : 0),
      } as ConstructorParameters<typeof RemotePhysicsObject>[0]);
      b.numSphere = 2;
      b.motion = { ...b.motion, maxSpeed: () => RUN, adjustedMaxSpeed: () => RUN, radius: () => setup.radius, height: () => setup.height, targetPosition: () => player };
      const slide = { slidingNormal: null };
      b.transition = (to, o) => remoteTransition(world, {
        shape, cell: b.bodyCell, from: b.pos, to, edgeSlide, slide, wantGround: o.wantGround, obstacles: null,
      });
      b.flight = (from, offset, air) => remoteFlight(world, { shape, cell: b.bodyCell, from, offset, air, edgeSlide, slide, obstacles: null });
      return { b, swing: 0, floor: p.z, reached: false, snapped: false, fell: false, out: false, climbed: false, startZ: p.z };
    });
    const dt = 1 / 60;
    for (let t = 0; t < secs; t += dt) {
      if (t > wait) { goal = pick(); wait = t + 1.5 + rnd() * 2; }
      const gd = Math.hypot(goal.x - player.x, goal.y - player.y);
      if (gd > 0.05) { // the player's own collided step
        const k = Math.min(1, 3 * dt / gd);
        const next = nav.stepBody(player, (goal.x - player.x) * k, (goal.y - player.y) * k, dt, { slidingNormal: null });
        player.x = next.x; player.y = next.y; player.z = next.z;
      }
      for (const m of bodies) {
        const { b } = m;
        const d = Math.hypot(player.x - b.pos.x, player.y - b.pos.y), level = Math.abs(player.z - b.pos.z) < 2;
        const gap = d - setup.radius - PLAYER_RADIUS;
        const offset = { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } };
        if (gap <= 0.6 && level) { if (t >= m.swing) { b.sticky.stickTo(1, PLAYER_RADIUS, t); m.swing = t + 2; } }
        else if (!b.sticky.targetId) {
          b.setHeading((Math.atan2(player.x - b.pos.x, player.y - b.pos.y) * 180 / Math.PI + 360) % 360);
          offset.origin.y = RUN * dt;
        }
        const z = b.pos.z, had = b.contact;
        b.update(dt, offset, env, t);
        if (had && b.contact && z - b.pos.z > shape.stepDownHeight) m.snapped = true;
        if (had && !b.contact) m.floor = z;
        if (!had && b.contact && m.floor - b.pos.z > shape.stepDownHeight) { m.fell = true; m.startZ = b.pos.z; }
        if (b.contact && !m.snapped && Math.abs(b.pos.z - m.startZ) > 1) m.climbed = true;
        if (gap <= 1 && level) m.reached = true;
        if (!col.findCellContaining(b.pos.x, b.pos.y, b.pos.z + lower)) m.out = true;
      }
    }
    if (list) bodies.forEach((m, i) => {
      const p = m.b.pos;
      console.log(`${arg} s${s}.${i} ${m.snapped ? 'snapped ' : ''}${m.fell ? 'fell ' : ''}${m.out ? 'void ' : ''}${m.reached ? 'reached ' : ''}${m.climbed ? 'climbed ' : ''}`
        + `end ${(p.x - ox).toFixed(2)} ${(p.y - oy).toFixed(2)} ${p.z.toFixed(2)} player ${(player.x - ox).toFixed(2)} ${(player.y - oy).toFixed(2)} ${player.z.toFixed(2)}`);
    });
    for (const m of bodies) {
      n.bodies++; n.snapped += +m.snapped; n.falls += +m.fell; n.void += +m.out; n.reached += +m.reached; n.climbed += +m.climbed;
    }
  }
  for (const k of Object.keys(n) as (keyof typeof n)[]) total[k] += n[k];
  console.log(arg, `spots ${spots.length}`, JSON.stringify(n));
}
console.log('TOTAL', JSON.stringify(total));
