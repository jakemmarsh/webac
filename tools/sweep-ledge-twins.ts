/**
 * OBS.eor-chaser-dropped-a-floor — does our copy of a monster fall off a ledge the server's copy stays on, and would the
 * reference client's rules have dropped it too? Offline, over a dungeon's real EnvCells.
 *
 * Each scene: a player walks and stands about, three monsters chase and stick to it. A "server" copy runs on the player's
 * place `--lag` s late, in 1/30 s steps, unconstrained; it sends its place every 0.2 s while it moves (AC1999
 * Movement_Think, creature_position_interval) and its stick with each swing. Our copies get those late and run at 60 fps:
 *   ours   the shipped RemotePhysicsObject;
 *   order  the same with AC1999's manager order (constraint, interpolation, sticky: 0x00483120) and its constraint
 *          without a contact test (0x004a5690);
 *   ref    `order`, and the interpolated steps collided and grounded like any other (UpdateObjectInternal 0x004345d0).
 * `alone` = that copy left the ground while the server's stood for 2 s more. All of them share our transition.
 *
 *   npx tsx tools/sweep-ledge-twins.ts [--scenes 200] [--lag 0.08] [--eor] [--edge-slide] [--setup 0x0200003d]
 *     [--scale 2.5] [--list] [--at x y z] 0x01ef ...
 *
 * --at = every scene's player starts at that place (landblock-local) and stays within 3 m of it.
 *
 * Default AC1999 (its DATs, 5 s / 20 m/s / height-aware stick) and the Grey Rat (wcid 219); --eor = end of retail's.
 */
import { resolve } from 'node:path';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { PhysicsState } from '../packages/shared/src/index.js';
import { AC1999_WORLD_RULES, EOR_WORLD_RULES } from '../packages/renderer/src/era/EraWorldRules.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { RemotePhysicsObject, type RemotePhysicsEnv } from '../packages/renderer/src/world/RemotePhysics.js';
import { remoteBodyShape, remoteFlight, remoteTransition } from '../packages/renderer/src/world/RemoteTransition.js';
(globalThis as { __dirname?: string }).__dirname = resolve(import.meta.dirname, '../tests/_harness');
const { DAT_PATHS, openDat } = await import('../tests/_harness/dat.js');
const { dungeonNav, ac1999Dats } = await import('../tests/_harness/dungeonNav.js');

const args = process.argv.slice(2);
const opt = (name: string, d: number) => { const i = args.indexOf(name); return i < 0 ? d : Number(args.splice(i, 2)[1]); };
const flag = (name: string) => { const i = args.indexOf(name); if (i >= 0) args.splice(i, 1); return i >= 0; };
const scenes = opt('--scenes', 200), lag = opt('--lag', 0.08), scale = opt('--scale', 2.5), setupId = opt('--setup', 0x0200003d);
const at = args.includes('--at') ? args.splice(args.indexOf('--at'), 4).slice(1).map(Number) : null;
const eor = flag('--eor'), edgeSlide = flag('--edge-slide'), list = flag('--list');
const dats = eor ? { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) } : ac1999Dats();
if (!dats) throw new Error('no AC1999 DATs (ACJS_DAT_SETS_DIR)');
const sticky = (eor ? EOR_WORLD_RULES : AC1999_WORLD_RULES).sticky;
const shape = remoteBodyShape(new SetupModel(new DatReader(dats.portal.getFileData(setupId)!)), scale)!;
const lower = shape.sphereHeights[0];
/** The human player (Setup 0x02000001). */
const PLAYER = { radius: 0.6788225, height: 1.835 };
const RUN = 4.5, SECS = 14, DT = 1 / 60, MONSTERS = 3;
const MODES = ['ours', 'order', 'ref'] as const;
type V = { x: number; y: number; z: number };
type Body = RemotePhysicsObject;
let seed = 1;
const rnd = (): number => {
  // mulberry32: 32-bit integer steps. (The usual a * 1103515245 + 12345 passes 2^53 here and falls into a short cycle.)
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const still = () => ({ origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } });
const bearing = (from: V, to: V) => (Math.atan2(to.x - from.x, to.y - from.y) * 180 / Math.PI + 360) % 360;
const flatGap = (b: Body, p: V) => Math.hypot(p.x - b.pos.x, p.y - b.pos.y) - shape.radius - PLAYER.radius;

for (const arg of args) {
  const block = Number(arg), ox = (block >> 8) * 192, oy = (block & 0xff) * 192;
  seed = 1;
  const nav = await dungeonNav((block << 16) >>> 0, { statics: true, dats }), col = nav.col;
  const world = {
    outdoor: new DungeonCollision(), dungeon: col, water: { blockWaterTypeAt: () => null }, waterDepthAt: () => 0,
    terrain: { getHeightAt: () => null, getTriangleNormalAt: () => null, isWalkable: () => true },
  } as unknown as Parameters<typeof remoteTransition>[0];
  const env = {
    terrainHeight: () => null, holdsSurfaceCell: () => false, surfaceCellAt: () => 0,
    dungeonCellAt: (x: number, y: number, z: number, from: number) => col.findCellContaining(x, y, z + lower, from),
  } as unknown as RemotePhysicsEnv;
  const obstacles = (spheres: () => { x: number; y: number; z: number; r: number }[]) => () => {
    const keys = spheres().map((o, i) => { const k = `creature:t${i}`; col.addSphereObstacle(k, o.x, o.z, o.y, o.r); return k; });
    return () => { for (const k of keys) col.removeKey(k); };
  };
  const sphere = (b: Body) => ({ ...b.pos, z: b.pos.z + lower, r: shape.sphereRadius });
  /** Three monsters in one world with the player as that world has it. */
  const pack = (starts: V[], player: V, mode: 'server' | (typeof MODES)[number]): Body[] => {
    const all: Body[] = starts.map((p) => new RemotePhysicsObject({
      position: { cell: col.findCellContaining(p.x, p.y, p.z + lower), pos: { ...p }, orient: { w: 1, x: 0, y: 0, z: 0 } },
      state: PhysicsState.ReportCollisions | PhysicsState.Gravity | (edgeSlide ? PhysicsState.EdgeSlide : 0),
    } as ConstructorParameters<typeof RemotePhysicsObject>[0]));
    for (const b of all) {
      b.numSphere = 1;
      b.motion = {
        ...b.motion, maxSpeed: () => RUN, adjustedMaxSpeed: () => RUN, radius: () => shape.radius, height: () => shape.height,
        stickyRules: () => sticky, targetPosition: () => player,
      };
      const slide = { slidingNormal: null };
      const stops = obstacles(() => [
        { ...player, z: player.z + 0.475, r: 0.48 }, { ...player, z: player.z + 1.35, r: 0.48 },
        ...all.filter((o) => o !== b).map(sphere),
      ]);
      b.transition = (to, o) => remoteTransition(world, {
        shape, cell: b.bodyCell, from: b.pos, to, edgeSlide, slide, wantGround: o.wantGround, obstacles: stops,
      });
      b.flight = (from, offset, air) => remoteFlight(world, { shape, cell: b.bodyCell, from, offset, air, edgeSlide, slide, obstacles: stops });
      if (mode === 'ours') continue;
      const { constraint, interp } = b;
      const constrain = constraint.adjustOffset.bind(constraint), interpolate = interp.adjustOffset.bind(interp);
      constraint.adjustOffset = () => {};
      if (mode === 'server') continue;
      (constraint as unknown as { host: { hasContact(): boolean } }).host = { hasContact: () => true };
      interp.adjustOffset = (offset, quantum) => { constrain(offset); return interpolate(offset, quantum) && mode === 'order'; };
    }
    return all;
  };

  const spots: V[] = [];
  for (let i = 0; i < 400000 && spots.length < 1500; i++) {
    const x = ox - 40 + rnd() * 400, y = oy - 400 + rnd() * 440, z = col.floorBelow(x, y, 12 - rnd() * 90);
    if (z !== null && col.findCellContaining(x, y, z + lower)) spots.push({ x, y, z });
  }
  // Scenes start where the floor ends over a drop of 2 m or more within 2.5 m.
  const brinks = spots.filter((p) => [0, 1, 2, 3, 4, 5, 6, 7].some((k) => {
    const under = col.floorBelow(p.x + Math.sin(k * Math.PI / 4) * 2.5, p.y + Math.cos(k * Math.PI / 4) * 2.5, p.z + 0.5);
    return under !== null && under < p.z - 2;
  }));
  const n = { monsters: 0, server: 0, ours: 0, order: 0, ref: 0, oursAlone: 0, orderAlone: 0, refAlone: 0 };
  const lines: string[] = [];
  for (let s = 0; s < scenes && brinks.length; s++) {
    seed = s * 7919 + 1;
    const home = at ? { x: ox + at[0], y: oy + at[1], z: at[2] } : brinks[Math.floor(rnd() * brinks.length)];
    const near: V[] = [home];
    for (let i = 0; i < 400 && near.length < 40; i++) {
      const x = home.x + rnd() * 24 - 12, y = home.y + rnd() * 24 - 12, z = col.floorBelow(x, y, home.z + 1);
      if (z !== null && Math.abs(z - home.z) < 0.5 && col.findCellContaining(x, y, z + lower)) near.push({ x, y, z });
    }
    if (near.length < 8) continue;
    const pick = () => near[Math.floor(rnd() * near.length)];
    const beside = near.filter((p) => !at || Math.hypot(p.x - home.x, p.y - home.y) < 3);
    const stroll = () => beside[Math.floor(rnd() * beside.length)];
    const player = { ...home }, seen = { ...home }, trail: { t: number; p: V }[] = [];
    const starts = Array.from({ length: MONSTERS }, pick);
    const server = pack(starts, seen, 'server');
    const copies = MODES.map((m) => pack(starts, player, m));
    const st = server.map((b) => ({ swing: rnd() * 1.5, think: rnd() * 0.2, sent: { ...b.pos }, chasing: true, fell: Infinity }));
    const cs = copies.map((g) => g.map(() => ({ stuck: false, fell: Infinity, note: '' })));
    const mail: { t: number; run(now: number): void }[] = [];
    const send = (t: number, run: (now: number) => void) => mail.push({ t: Math.max(t + lag + rnd() * 0.05, mail.at(-1)?.t ?? 0), run });
    const slide = { slidingNormal: null };
    let goal: V = home, wait = 1, carry = 0;
    for (let t = 0; t < SECS; t += DT) {
      if (t > wait) { goal = rnd() < 0.35 ? { ...player } : stroll(); wait = t + 0.7 + rnd() * 3; }
      const gd = Math.hypot(goal.x - player.x, goal.y - player.y);
      if (gd > 0.05) { // the player's own collided step, on its level
        const k = Math.min(1, 4 * DT / gd), release = obstacles(() => copies[0].map(sphere))();
        const next = nav.stepBody(player, (goal.x - player.x) * k, (goal.y - player.y) * k, DT, slide);
        release();
        if (Math.abs(next.z - player.z) < 1) Object.assign(player, next);
      }
      trail.push({ t, p: { ...player } });
      while (trail.length > 1 && trail[1].t <= t - lag) trail.shift();
      Object.assign(seen, trail[0].p);
      carry += DT;
      if (carry >= 1 / 30) {
        const h = carry; carry = 0;
        server.forEach((b, i) => {
          const w = st[i], gap = flatGap(b, seen), offset = still();
          if (t >= w.swing) {
            if (gap <= 0.7 && Math.abs(seen.z - b.pos.z) < 1.5) {
              b.sticky.stickTo(1, PLAYER.radius, t, PLAYER.height);
              w.swing = t + 2.2; w.chasing = false;
              send(t, (now) => copies.forEach((g, m) => { g[i].sticky.stickTo(1, PLAYER.radius, now, PLAYER.height); cs[m][i].stuck = true; }));
            } else if (!w.chasing) {
              w.chasing = true; b.sticky.unStick();
              send(t, () => copies.forEach((g, m) => { g[i].sticky.unStick(); cs[m][i].stuck = false; }));
            }
          }
          if (w.chasing && gap > 0.1) { b.setHeading(bearing(b.pos, seen)); offset.origin.y = RUN * h; }
          const had = b.contact;
          b.update(h, offset, env, t);
          if (had && !b.contact) w.fell = Math.min(w.fell, t);
          if (t > w.think + 0.2) {
            w.think = t;
            if (w.chasing || Math.hypot(w.sent.x - b.pos.x, w.sent.y - b.pos.y, w.sent.z - b.pos.z) > 1e-4) {
              const at = { cell: b.cell, pos: { ...b.pos }, orient: { ...b.orient }, contact: b.contact };
              w.sent = at.pos;
              send(t, () => copies.forEach((g) => g[i].receivePosition({ ...at, pos: { ...at.pos }, orient: { ...at.orient } }, 5)));
            }
          }
        });
      }
      while (mail.length && mail[0].t <= t) mail.shift()!.run(t);
      copies.forEach((g, m) => g.forEach((b, i) => {
        const c = cs[m][i], offset = still(), from = { ...b.pos }, had = b.contact;
        b.motion.isMovingTo = () => !c.stuck;
        if (!c.stuck && flatGap(b, player) > 0.1) { b.setHeading(bearing(b.pos, player)); offset.origin.y = RUN * DT; }
        b.update(DT, offset, env, t);
        if (!had || b.contact || c.fell < Infinity) return;
        c.fell = t;
        const at = (p: V) => `${(p.x - ox).toFixed(2)} ${(p.y - oy).toFixed(2)} ${p.z.toFixed(2)}`;
        c.note = `${arg} s${s}.${i} ${MODES[m]} t ${t.toFixed(2)} left ${at(from)} player ${at(player)} server ${at(server[i].pos)}${c.stuck ? ' stuck' : ''}`;
      }));
    }
    st.forEach((w, i) => {
      n.monsters++; n.server += +(w.fell < Infinity);
      MODES.forEach((m, k) => {
        const c = cs[k][i];
        if (c.fell === Infinity) return;
        n[m]++;
        if (w.fell > c.fell + 2) { n[`${m}Alone`]++; lines.push(c.note); }
      });
    });
  }
  console.log(arg, `brinks ${brinks.length}`, JSON.stringify(n));
  if (list) console.log(lines.join('\n'));
}
