/**
 * probe-stuck-spots — OBS.ac1999-blips-after-portal, offline: where does a run hold the player's body completely still
 * against the landscape's statics, and what holds it?
 *
 * Sweeps the shipped movement step (player/OutdoorMovement.ts stepPlayerMovement over world/DungeonCollision.ts, the
 * landblock built from the DATs as the streamer builds it) over a rectangle of a landblock: from every grid point, on
 * every heading, the body runs until it has stood still for a whole second of frames. Each spot is printed with the
 * collision sources touching it, their object ids, the headings held there, and (--to) which of those headings a
 * straight run of --run metres would carry to that land cell. A spot is a place no slide leaves: a single round trunk
 * holds nobody (the body goes round it), a notch between two shapes does.
 *
 *   ACJS_DAT_SETS_DIR=…/dat-sets npx tsx tools/probe-stuck-spots.ts --block da56 --rect 144,168,168,192 \
 *     --set ac1999-retail --run 33.8 --to 3f [--dz -1.1] [--turn 86] [--grid 1] [--step 10] [--speed 9] [--fps 60] [--list]
 *
 * --turn: from each spot, forward goes on while the body turns that many degrees a second, right and left: how long it
 * stays held. The landblock's objects are named by DAT id (DungeonCollision.sourceObjectId).
 *
 * No --set: the end-of-retail DATs (dat/, or ACJS_DAT_DIR). Reads DATs only; no browser, no server.
 */
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';

const arg = (n: string, d = ''): string => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const REPO = resolve(import.meta.dirname, '..');
// The test harness's files read __dirname (vitest supplies it).
(globalThis as unknown as { __dirname: string }).__dirname = resolve(REPO, 'tests/_harness');
const { buildLandblockWorld } = await import('../tests/_harness/a9b4-world.js');
const { dataPath } = await import('../tests/_harness/dat.js');
const { stepPlayerMovement } = await import('../packages/renderer/src/player/OutdoorMovement.js');
const { outdoorGroundY } = await import('../packages/renderer/src/world/outdoorGround.js');
type DungeonCollision = import('../packages/renderer/src/world/DungeonCollision.js').DungeonCollision;

const block = parseInt(arg('block', 'da56'), 16);
const [x0, y0, x1, y1] = arg('rect', '144,168,168,192').split(',').map(Number);
const set = arg('set');
const grid = Number(arg('grid', '1')), headingStep = Number(arg('step', '10'));
const speed = Number(arg('speed', '9')), dt = 1 / Number(arg('fps', '60'));
const run = Number(arg('run', '0')), to = parseInt(arg('to', '0'), 16);
const turn = Number(arg('turn', '0'));
const wantDz = arg('dz') ? Number(arg('dz')) : null;
const BX = block >> 8, BY = block & 0xff, OX = BX * 192, OY = BY * 192;

const ac1999 = set.startsWith('ac1999');
const file = (a: string, b: string): string => { const p = dataPath(`dat-sets/${set}/${a}`); return existsSync(p) ? p : dataPath(`dat-sets/${set}/${b}`); };
const dats = set ? { portal: file('portal.dat', 'client_portal.dat'), cell: file('cell.dat', 'client_cell_1.dat'), ac1999 } : undefined;
const w = (await buildLandblockWorld(BX, BY, { interiors: true, around: 1, dats }))({ slidingNormal: null });
const col = w.outdoorCollision as DungeonCollision;
const raw = col as unknown as {
  cylinders: Map<string, { x: number; z: number; radius: number; bottomY: number; topY: number }>;
  spheres: Map<string, { x: number; y: number; z: number; radius: number }>;
  cells: Map<string | number, { origin: { x: number; y: number; z: number }; blockOffsetX: number; blockOffsetY: number }>;
};
const named = (k: string | number): string => `${k} (0x${(col.sourceObjectId(k) ?? 0).toString(16).padStart(8, '0')})`;
const inRect = (x: number, y: number, pad: number): boolean => x > x0 - pad && x < x1 + pad && y > y0 - pad && y < y1 + pad;
if (process.argv.includes('--list')) {
  for (const [k, c] of raw.cylinders) if (inRect(c.x - OX, c.z - OY, 40)) console.log(`cylinder ${named(k)} (${(c.x - OX).toFixed(2)}, ${(c.z - OY).toFixed(2)}) r ${c.radius.toFixed(3)} z ${c.bottomY.toFixed(2)}..${c.topY.toFixed(2)}`);
  for (const [k, s] of raw.spheres) if (inRect(s.x - OX, s.z - OY, 40)) console.log(`sphere   ${named(k)} (${(s.x - OX).toFixed(2)}, ${(s.z - OY).toFixed(2)}, ${s.y.toFixed(2)}) r ${s.radius.toFixed(3)}`);
  for (const [k, c] of raw.cells) if (inRect(c.origin.x + c.blockOffsetX - OX, c.origin.y + c.blockOffsetY - OY, 40)) console.log(`bsp      ${named(k)} (${(c.origin.x + c.blockOffsetX - OX).toFixed(2)}, ${(c.origin.y + c.blockOffsetY - OY).toFixed(2)}, ${c.origin.z.toFixed(2)})`);
}

const src = {
  terrainHeight: (x: number, z: number) => w.terrain.getHeightAt(x, z),
  floorHeight: (x: number, z: number, fromY: number, maxDrop?: number, feet?: number) => col.getBodyFloorHeight(x, z, fromY, 0.6, maxDrop, feet),
};
const groundAt = (x: number, z: number, fromY: number): number | null => outdoorGroundY(src, x, z, fromY);
interface Body { x: number; z: number; y: number; slide: { slidingNormal: { x: number; z: number } | null } }
/** One frame forward on `deg` (compass degrees); true when the body moved. */
function frame(b: Body, deg: number, touched?: Set<string>): boolean {
  const a = (deg * Math.PI) / 180;
  col.blockedBy = null;
  const r = stepPlayerMovement({ x: b.x, z: b.z, floorY: b.y, inDungeon: false, airborne: false, jumpVelocityX: 0, jumpVelocityZ: 0 },
    Math.sin(a) * speed * dt, Math.cos(a) * speed * dt, dt, { ...w, slide: b.slide, groundAt });
  if (col.blockedBy !== null) touched?.add(String(col.blockedBy));
  const moved = Math.hypot(r.x - b.x, r.z - b.z) > 1e-4;
  b.x = r.x; b.z = r.z;
  b.y = groundAt(b.x, b.z, b.y + (col.lastStepUp || 0)) ?? b.y;
  return moved;
}
const cellAt = (x: number, y: number): number => Math.floor(x / 24) * 8 + Math.floor(y / 24) + 1;

interface Spot { x: number; y: number; z: number; by: Set<string>; headings: Map<number, number>; reach: Set<number> }
const spots: Spot[] = [];
let runs = 0, held = 0;
for (let sx = x0; sx <= x1; sx += grid) for (let sy = y0; sy <= y1; sy += grid) for (let h = 0; h < 360; h += headingStep) {
  const b: Body = { x: OX + sx, z: OY + sy, y: w.terrain.getHeightAt(OX + sx, OY + sy) ?? 0, slide: { slidingNormal: null } };
  if (col.spheresOverlap([{ x: b.x, y: b.z, z: b.y + 0.48, radius: 0.47 }, { x: b.x, y: b.z, z: b.y + 1.355, radius: 0.47 }])) continue;
  runs++;
  let still = 0;
  const by = new Set<string>();
  for (let f = 0; f < 12 / dt && still < 1 / dt; f++) {
    if (frame(b, h, by)) { still = 0; by.clear(); } else still++;
    if (!inRect(b.x - OX, b.z - OY, 4)) break;
  }
  if (still < 1 / dt) continue;
  held++;
  const x = b.x - OX, y = b.z - OY;
  let s = spots.find((q) => Math.hypot(q.x - x, q.y - y) < 0.4);
  if (!s) spots.push(s = { x, y, z: b.y, by: new Set(), headings: new Map(), reach: new Set() });
  for (const k of by) s.by.add(k);
  s.headings.set(h, (s.headings.get(h) ?? 0) + 1);
  if (run > 0) {
    const ex = x + Math.sin((h * Math.PI) / 180) * run, ey = y + Math.cos((h * Math.PI) / 180) * run;
    if (ex >= 0 && ex < 192 && ey >= 0 && ey < 192 && cellAt(ex, ey) === to) {
      const dz = (w.terrain.getHeightAt(OX + ex, OY + ey) ?? NaN) - b.y;
      if (wantDz === null || Math.abs(dz - wantDz) <= 0.1) s.reach.add(h);
    }
  }
}
console.log(`${runs} runs, ${held} ended held still, ${spots.length} spots`);
for (const s of spots.sort((a, b) => b.reach.size - a.reach.size || b.headings.size - a.headings.size)) {
  const hs = [...s.headings.keys()].sort((a, b) => a - b);
  console.log(`(${s.x.toFixed(2)}, ${s.y.toFixed(2)}, ${s.z.toFixed(2)}) cell ${cellAt(s.x, s.y).toString(16)} runs ${[...s.headings.values()].reduce((a, b) => a + b, 0)} headings ${hs.join(' ')} | by ${[...s.by].map(named).join(' + ') || 'terrain'}${run ? ` | ${run} m reaches: ${[...s.reach].sort((a, b) => a - b).join(' ') || '-'}` : ''}`);
}
if (turn > 0) for (const s of spots.filter((q) => run === 0 || q.reach.size > 0)) for (const h of [...s.headings.keys()].sort((a, b) => a - b)) {
  const held = [1, -1].map((side) => {
    const b: Body = { x: OX + s.x, z: OY + s.y, y: s.z, slide: { slidingNormal: null } };
    let f = 0;
    while (f * dt < 6 && Math.hypot(b.x - OX - s.x, b.z - OY - s.y) < 0.5) frame(b, h + side * turn * dt * ++f);
    return f * dt >= 6 ? 'over 6 s' : `${(f * dt).toFixed(1)} s`;
  });
  console.log(`  (${s.x.toFixed(2)}, ${s.y.toFixed(2)}) heading ${h}, turning ${turn}°/s: held ${held[0]} to the right, ${held[1]} to the left`);
}
