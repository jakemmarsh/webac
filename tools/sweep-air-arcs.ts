/**
 * Ordinary jumps along and into walls, ours against ACE's own physics, the whole arc: height and place at every frame,
 * at 30, 60, 120 and 144 frames a second (BUG.air-glide-on-steep-foot: a sweep that compared only peaks and landings
 * at 30 fps missed a jump that hung on a wall at 120).
 *
 *   npx tsx tools/sweep-air-arcs.ts gen  [--set classic-dereth-1.0] [--n 60] out.txt 0x01d2 0xda55 …
 *     --steep: only jumps that touch a face too steep to stand on (a wall's battered foot, a roof, a sloped rock, a round
 *     object), started 0.7-3 m from it: random jumps hardly ever do, and passed with that bug in.
 *   TRACE=1 ACE_HARNESS_DIR=… [ACE_DAT_SET=…] tools/ace-physics-harness/run.sh jumps /work/out.txt > ace.txt
 *   npx tsx tools/sweep-air-arcs.ts cmp  [--set …] [--remote] [--off 0.15] [--list 20] out.txt ace.txt
 *     --trace: each frame's place, ACE's and ours.
 *     No ace.txt: against our own arc at 30 fps (AC1999, whose DATs the ACE harness doesn't run; its landblocks only, no dungeons).
 *
 * `gen` writes the harness's jump lines: heights 0.3-1.7 m, speeds 2.6-7 m/s, most of them touching a wall, ceiling or
 * object on the way. `cmp` flies each through the live frame (surfaceWalk outdoors, liveFramesOver in a dungeon;
 * --remote: the shipped RemotePhysicsObject, which runs 1/30 s quanta whatever the frame) and lists the arcs that part from ACE's by
 * more than --off metres in height at the same moment, or in place, and those whose fall stalls: over 0.1 s in the air
 * in which gravity takes no speed off the body and nothing holds it up in ACE's.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { PhysicsState } from '../packages/shared/src/index.js';
import { RemotePhysicsObject, type RemotePhysicsEnv } from '../packages/renderer/src/world/RemotePhysics.js';
import { remoteBodyShape, remoteFlight, remoteTransition } from '../packages/renderer/src/world/RemoteTransition.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import type { MovementServices } from '../packages/renderer/src/player/OutdoorMovement.js';
(globalThis as { __dirname?: string }).__dirname = resolve(import.meta.dirname, '../tests/_harness');
const { DAT_PATHS, openDat } = await import('../tests/_harness/dat.js');
const { dungeonNav } = await import('../tests/_harness/dungeonNav.js');
const { liveFramesOver } = await import('../tests/_harness/liveFrames.js');
const { buildLandblockWorld } = await import('../tests/_harness/a9b4-world.js');
const { surfaceWalk } = await import('../tests/_harness/surfaceFrames.js');

const args = process.argv.slice(2);
const opt = (name: string, d: string): string => { const i = args.indexOf(name); return i < 0 ? d : args.splice(i, 2)[1]; };
const flag = (name: string): boolean => { const i = args.indexOf(name); if (i >= 0) args.splice(i, 1); return i >= 0; };
const set = opt('--set', ''), perBlock = Number(opt('--n', '60')), off = Number(opt('--off', '0.15')), list = Number(opt('--list', '12'));
const remote = flag('--remote'), steep = flag('--steep'), trace = flag('--trace');
const [mode, file, ...rest] = args;
const ac1999 = set.startsWith('ac1999');
const paths = ac1999 ? { portal: `dat-sets/${set}/portal.dat`, cell: `dat-sets/${set}/cell.dat`, ac1999 }
  : set ? { portal: `dat-sets/${set}/client_portal.dat`, cell: `dat-sets/${set}/client_cell_1.dat` } : { portal: DAT_PATHS.portal, cell: DAT_PATHS.cell };
const FPS = [30, 60, 120, 144];
/** The rate a remote body's quanta run at: whole frames of at least MIN_QUANTUM (144 fps: five frames, 28.8 a second). */
const quantumRate = (fps: number): number => fps / Math.ceil(fps / 30 - 1e-6);
const RATES = [...new Set([...FPS, ...FPS.map(quantumRate)])];

interface Jump { cell: number; x: number; y: number; z: number; heading: number; speed: number; height: number; fps: number }
type Arc = { x: number; y: number; z: number }[];
interface Place { dungeon: boolean; col: DungeonCollision; fly(j: Jump): Arc; floor(x: number, y: number, from: number): number | null }

const setup = new SetupModel(new DatReader(openDat(ac1999 ? DAT_PATHS.portal : paths.portal).getFileData(0x02000001)!));
const shape = remoteBodyShape(setup, 1)!;

function remoteArc(j: Jump, ox: number, oy: number, world: Parameters<typeof remoteTransition>[0], env: RemotePhysicsEnv): Arc {
  const r = j.heading * Math.PI / 180;
  const b = new RemotePhysicsObject({
    position: { cell: j.cell, pos: { x: ox + j.x, y: oy + j.y, z: j.z }, orient: { w: 1, x: 0, y: 0, z: 0 } },
    state: PhysicsState.ReportCollisions | PhysicsState.Gravity | PhysicsState.EdgeSlide,
  } as ConstructorParameters<typeof RemotePhysicsObject>[0]);
  b.numSphere = 2;
  const slide = { slidingNormal: null };
  b.transition = (to, o) => remoteTransition(world, { shape, cell: b.bodyCell, from: b.pos, to, edgeSlide: true, slide, wantGround: o.wantGround, obstacles: null });
  b.flight = (from, offset, air) => remoteFlight(world, { shape, cell: b.bodyCell, from, offset, air, edgeSlide: true, slide, obstacles: null });
  b.contact = false;
  b.onWalkable = false;
  b.velocity = { x: Math.sin(r) * j.speed, y: Math.cos(r) * j.speed, z: Math.sqrt(19.6 * j.height) };
  (b as unknown as { calcAcceleration(): void }).calcAcceleration();
  const arc: Arc = [], dt = 1 / j.fps + 1e-9;
  let frames = 0;
  for (let t = 0; t < 6; t += dt) {
    b.update(dt, { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, env, t + dt);
    // One entry a quantum, as ACE's run at that rate.
    if (++frames % (j.fps / quantumRate(j.fps)) === 0) arc.push({ x: b.pos.x - ox, y: b.pos.y - oy, z: b.pos.z });
    if (b.onWalkable) break;
  }
  return arc;
}

const places = new Map<number, Promise<Place>>();
function place(lb: number): Promise<Place> {
  let p = places.get(lb);
  if (!p) places.set(lb, p = build(lb));
  return p;
}
async function build(lb: number): Promise<Place> {
  const ox = (lb >>> 8) * 192, oy = (lb & 255) * 192;
  const lower = shape.sphereHeights[0];
  const none = { getHeightAt: () => null, getTriangleNormalAt: () => null, isWalkable: () => true };
  const dungeon = lb >>> 8 < 4;
  if (dungeon) {
    const nav = await dungeonNav((lb << 16) >>> 0, { statics: true, dats: { portal: openDat(paths.portal), cell: openDat(paths.cell) } });
    const col = nav.col;
    const world = { outdoor: new DungeonCollision(), dungeon: col, terrain: none, water: { blockWaterTypeAt: () => null }, waterDepthAt: () => 0 } as unknown as Parameters<typeof remoteTransition>[0];
    const env = { terrainHeight: () => null, holdsSurfaceCell: () => false, surfaceCellAt: () => 0, dungeonCellAt: (x: number, y: number, z: number, from: number) => col.findCellContaining(x, y, z + lower, from) } as unknown as RemotePhysicsEnv;
    return {
      dungeon, col, floor: (x, y, from) => col.floorBelow(x, y, from),
      fly: (j) => {
        if (remote) return remoteArc(j, ox, oy, world, env);
        const arc: Arc = [], r = j.heading * Math.PI / 180;
        let down = false;
        liveFramesOver(nav, (lb << 16) >>> 0, j, {
          jump: { vx: Math.sin(r) * j.speed, vy: Math.cos(r) * j.speed, up: Math.sqrt(19.6 * j.height) }, dt: 1 / j.fps, seconds: 6,
          onFrame: (f) => { if (!down) arc.push({ x: f.x, y: f.y, z: f.z }); down ||= f.onGround; },
        });
        return arc;
      },
    };
  }
  const sv: MovementServices = (await buildLandblockWorld(lb >>> 8, lb & 255, { interiors: true, around: 1, dats: paths }))({ slidingNormal: null });
  const col = sv.outdoorCollision as DungeonCollision;
  const world = { outdoor: col, dungeon: null, terrain: sv.terrain, water: sv.water, waterDepthAt: (x: number, y: number) => (sv.water as unknown as { waterDepthAt(x: number, y: number): number }).waterDepthAt(x, y) } as unknown as Parameters<typeof remoteTransition>[0];
  const env = {
    terrainHeight: (x: number, y: number) => sv.terrain.getHeightAt(x, y),
    terrainNormal: (x: number, y: number) => { const n = sv.terrain.getTriangleNormalAt(x, y); return n && { x: n.x, y: n.z, z: n.y }; },
    holdsSurfaceCell: (c: number) => col.hasCell(c), surfaceCellAt: (x: number, y: number, z: number, from: number) => col.nextBodyCell(from, x, y, z), dungeonCellAt: () => 0,
  } as unknown as RemotePhysicsEnv;
  return {
    dungeon, col, floor: (x, y, from) => col.getFloorHeight(x, y, from, 6) ?? sv.terrain.getHeightAt(x, y),
    fly: (j) => {
      if (remote) return remoteArc(j, ox, oy, world, env);
      const r = j.heading * Math.PI / 180;
      return surfaceWalk(sv, lb >>> 8, lb & 255, {
        at: j, room: (j.cell & 0xffff) >= 0x100 ? j.cell : 0, legs: [], dt: 1 / j.fps, seconds: 6,
        jumpUp: Math.sqrt(19.6 * j.height), jumpAlong: { x: Math.sin(r) * j.speed, y: Math.cos(r) * j.speed },
      }).map((f) => ({ x: f.x, y: f.y, z: f.feet }));
    },
  };
}

const fits = (col: DungeonCollision, x: number, y: number, z: number): boolean => (col as unknown as { bodyFitsAt(x: number, y: number, z: number): boolean }).bodyFitsAt(x, y, z);
let seed = 4711;
const rnd = (): number => {
  // mulberry32: 32-bit integer steps. (The usual a * 1103515245 + 12345 passes 2^53 here and falls into a short cycle.)
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const parse = (l: string): Jump => {
  const f = l.trim().split(/\s+/);
  return { cell: parseInt(f[0], 16), x: +f[1], y: +f[2], z: +f[3], heading: +f[4], speed: +f[5], height: +f[6], fps: +(f[7] ?? 30) };
};

if (mode === 'gen') {
  const out: string[] = [];
  for (const a of rest) {
    const lb = Number(a), p = await place(lb), ox = (lb >>> 8) * 192, oy = (lb & 255) * 192;
    let kept = 0, plain = 0, brushed = false;
    const run = p.col.airTransition.bind(p.col);
    p.col.airTransition = (...a) => { const m = run(...a); brushed ||= m.carry.steep !== null; return m; };
    for (let i = 0; i < 400000 && kept < perBlock; i++) {
      const x = p.dungeon ? -40 + rnd() * 400 : 3 + rnd() * 186, y = p.dungeon ? -400 + rnd() * 440 : 3 + rnd() * 186;
      const z = p.floor(ox + x, oy + y, p.dungeon ? 12 - rnd() * 90 : (p.floor(ox + x, oy + y, -100) ?? 0) + rnd() * 12);
      if (z === null || !fits(p.col, ox + x, oy + y, z + 0.02)) continue;
      // The live frame starts the body in the room its sphere is in; ACE needs the same cell named.
      const room = p.col.findCellContaining(ox + x, oy + y, z + shape.sphereHeights[0]);
      if (p.dungeon && (!room || !p.col.cellNeighbors(room)?.length)) continue;
      const cell = room || ((lb << 16) >>> 0) + Math.floor(x / 24) * 8 + Math.floor(y / 24) + 1;
      const near = p.floor(ox + x + 0.2, oy + y, z + 0.3);
      if (near === null || Math.abs(near - z) > 0.2) continue;
      const line = `${cell.toString(16).padStart(8, '0')} ${x.toFixed(3)} ${y.toFixed(3)} ${z.toFixed(4)} ${Math.floor(rnd() * 72) * 5} ${(2.6 + rnd() * 4.4).toFixed(2)} ${(0.3 + rnd() * 1.4).toFixed(2)}`;
      if (steep) {
        // Cheap look first: something stands within reach of the run.
        const h0 = Number(line.split(' ')[4]) * Math.PI / 180;
        if (![1, 2, 3].some((d) => !fits(p.col, ox + x + Math.sin(h0) * d, oy + y + Math.cos(h0) * d, z + 0.6))) continue;
      }
      brushed = false;
      const j = parse(steep ? `${line} 120` : line), arc = p.fly(j), end = arc[arc.length - 1], t = arc.length / j.fps, r = j.heading * Math.PI / 180;
      const touched = Math.hypot(end.x - x - Math.sin(r) * j.speed * t, end.y - y - Math.cos(r) * j.speed * t) > 0.05 || Math.max(...arc.map((q) => q.z)) - z < j.height - 0.05;
      if (steep && !brushed) continue;
      if (!touched && plain * 6 >= kept + 6) continue;
      if (!touched) plain++;
      kept++;
      for (const f of RATES) out.push(`${line} ${f}`);
    }
    p.col.airTransition = run;
    console.log(a, 'jumps', kept, 'untouched', plain);
  }
  writeFileSync(file, out.join('\n') + '\n');
} else if (mode === 'cmp') {
  const ace = new Map<string, Arc>();
  let arc: Arc = [];
  for (const l of rest[0] ? readFileSync(rest[0], 'utf8').split('\n') : []) {
    const f = /^\s+\d+: \(([-\d.]+), ([-\d.]+), ([-\d.]+)\)/.exec(l);
    if (f) arc.push({ x: +f[1], y: +f[2], z: +f[3] - 0.005 });
    else if (/^\s+\d+: null/.test(l)) arc.push(arc[arc.length - 1] ?? { x: NaN, y: NaN, z: NaN });
    else if (l.startsWith('JUMP ')) { ace.set(l.slice(5, l.indexOf(' =>')).trim(), arc); arc = []; }
  }
  const sum = new Map<number, Record<string, number>>();
  const bad: { d: number; text: string }[] = [];
  /** The longest stretch, s, in which a body in the air falls no faster than a twentieth of gravity asks. */
  const stall = (a: Arc, fps: number): number => {
    let worst = 0, from = -1;
    const w = Math.max(1, Math.round(fps / 30));
    for (let i = 2 * w; i < a.length - w; i++) {
      const v1 = (a[i - w].z - a[i - 2 * w].z) * fps / w, v2 = (a[i].z - a[i - w].z) * fps / w;
      if (v2 - v1 > -9.8 * w / fps * 0.05 && Math.abs(v2) < 3) { if (from < 0) from = i; worst = Math.max(worst, (i - from + 1) / fps); } else from = -1;
    }
    return worst;
  };
  for (const l of readFileSync(file, 'utf8').split('\n')) {
    const j = parse(l), rate = remote ? quantumRate(j.fps) : j.fps;
    if (!l.trim() || !FPS.includes(j.fps)) continue;
    let a = ace.get(l.trim().replace(/\S+$/, String(rate)));
    if (!rest[0]) {
      const own = [{ x: j.x, y: j.y, z: j.z }, ...(await place(j.cell >>> 16)).fly({ ...j, fps: 30 })];
      a = Array.from({ length: Math.round((own.length - 1) * rate / 30) }, (_, i) => {
        const t = (i + 1) * 30 / rate, k = Math.min(own.length - 2, Math.floor(t)), f = t - k, p = own[k], q = own[k + 1];
        return { x: p.x + (q.x - p.x) * f, y: p.y + (q.y - p.y) * f, z: p.z + (q.z - p.z) * f };
      });
    }
    if (!a || a.length === 0) continue;
    const s = sum.get(j.fps) ?? { jumps: 0, 'unplayable in ACE': 0, height: 0, place: 0, 'air time': 0, stalls: 0, "as ACE's at another rate": 0 };
    sum.set(j.fps, s);
    s.jumps++;
    // Never moved, or fell for good: a start inside something or outside every cell.
    if (a.length >= 599 || Math.max(...a.map((q) => Math.hypot(q.x - j.x, q.y - j.y, q.z - j.z))) < 0.05 || a.some((q) => Number.isNaN(q.x))) { s['unplayable in ACE']++; continue; }
    const o = (await place(j.cell >>> 16)).fly(j);
    if (trace) for (let i = 0; i < Math.max(a.length, o.length); i++) console.log(String(i).padStart(4), ...[a[i], o[i]].map((q) => (q ? [q.x, q.y, q.z].map((v) => v.toFixed(3)).join(' ') : '-').padEnd(28)));
    let dz = 0, dp = 0;
    for (let i = 0; i < Math.max(a.length, o.length); i++) {
      const p = a[Math.min(i, a.length - 1)], q = o[Math.min(i, o.length - 1)];
      dz = Math.max(dz, Math.abs(p.z - q.z));
      // ACE's place is within the block it has crossed into.
      const wrap = (d: number): number => d - 192 * Math.round(d / 192);
      dp = Math.max(dp, Math.hypot(wrap(p.x - q.x), wrap(p.y - q.y)));
    }
    const air = Math.abs(a.length - o.length) / rate, hung = stall(o, rate) - stall(a, rate);
    // A knife edge: ACE itself ends this jump in two places, by its rate, and ours is one of them. (Retail runs no quantum under 1/30 s.)
    const u0 = o[o.length - 1], end = a[a.length - 1];
    const from = (b: { x: number; y: number; z: number }): number => Math.hypot(b.x - u0.x, b.y - u0.y, b.z - u0.z);
    if (hung <= 0.1 && from(end) > 0.1 && RATES.some((f) => {
      const b = f === rate ? undefined : ace.get(l.trim().replace(/\S+$/, String(f)))?.at(-1);
      return b && from(b) < Math.min(0.25, from(end) / 2);
    })) { s["as ACE's at another rate"]++; continue; }
    if (dz > off) s.height++;
    if (dp > off * 2) s.place++;
    if (air > 0.1) s['air time']++;
    if (hung > 0.1) s.stalls++;
    if (dz > off || dp > off * 2 || air > 0.1 || hung > 0.1) {
      const e = a[a.length - 1], u = o[o.length - 1], f = (q: { x: number; y: number; z: number }): string => `${q.x.toFixed(2)} ${q.y.toFixed(2)} ${q.z.toFixed(2)}`;
      bad.push({ d: dz + dp / 4 + Math.max(0, hung), text: `${l.trim()} | dz ${dz.toFixed(2)} dp ${dp.toFixed(2)} air ${(a.length / rate).toFixed(2)}/${(o.length / rate).toFixed(2)} stall +${Math.max(0, hung).toFixed(2)} | ACE peak ${(Math.max(...a.map((q) => q.z)) - j.z).toFixed(2)} at ${f(e)} | ours ${(Math.max(...o.map((q) => q.z)) - j.z).toFixed(2)} at ${f(u)}` });
    }
  }
  for (const [fps, s] of [...sum].sort((p, q) => p[0] - q[0])) console.log(`${fps} fps`, JSON.stringify(s));
  bad.sort((p, q) => q.d - p.d);
  for (const b of bad.slice(0, list)) console.log('  ' + b.text);
} else console.error('gen | cmp');
