/**
 * sweep-land-over-rooms — BUG.hill-over-room-falls-in, offline over the DATs: every place where a body walking on the
 * terrain stands inside a building room's volume that no entrance leads to there, and every building entrance walked in
 * and out again, each with the body's cell as the client told it before the fix (only the room: tests/_harness/
 * surfaceFrames.ts `landCells: false`) and after it.
 *
 *   npx tsx tools/sweep-land-over-rooms.ts [--set ac1999-retail] [--mode land|walk|both] [--shard 0/2] [--block 482e]
 *     [--all-walks] [--out file.jsonl]
 *
 * land: terrain points on a 1 m grid under every registered interior cell: `falls` (outdoorGroundY gives a floor under
 *   the terrain), `walls` (an interior cell's walls overlap a body standing there), and the SeenOutside flag of the rooms.
 * walk: every outside portal of every registered cell, from 3 m outside through it to the cell's middle and on into the
 *   lowest cell next to it, then back out, at 4.5 m/s and 60 Hz and at 10 m/s in 0.2 s frames; a line for each whose end
 *   differs. Without --all-walks a building model's portal is walked at most twice, except where its cell or the next
 *   lies under the terrain.
 * One JSON line a block; blocks are built one at a time. --set names a dat-sets/ directory (default: end of retail).
 */
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';

const arg = (n: string, d = ''): string => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const REPO = resolve(import.meta.dirname, '..');
// The test harness's files read __dirname (vitest supplies it).
(globalThis as unknown as { __dirname: string }).__dirname = resolve(REPO, 'tests/_harness');
const { buildLandblockWorld } = await import('../tests/_harness/a9b4-world.js');
const { surfaceWalk } = await import('../tests/_harness/surfaceFrames.js');
const { DAT_PATHS, DAT_SETS_DIR, openDat } = await import('../tests/_harness/dat.js');
const { ac1999PortalOverlay, ac1999CellOverlay } = await import('../packages/dat-parser/src/era1999/Ac1999Overlay.js');
const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
const { LandblockInfo } = await import('../packages/dat-parser/src/index.js');
const { EnvCellRenderer } = await import('../packages/renderer/src/world/EnvCellRenderer.js');
const { landCellAt } = await import('../packages/renderer/src/world/RemotePhysics.js');
const { outdoorGroundY, standingCell } = await import('../packages/renderer/src/world/outdoorGround.js');

const set = arg('set'), mode = arg('mode', 'both'), only = arg('block'), out = arg('out');
const [shard, shards] = arg('shard', '0/1').split('/').map(Number);
const allWalks = process.argv.includes('--all-walks');
const ac1999 = set.startsWith('ac1999');
const pick = (names: string[]): string => names.map((n) => resolve(DAT_SETS_DIR, set, n)).find((p) => existsSync(p)) ?? names[0];
const dats = set ? { portal: pick(['client_portal.dat', 'portal.dat']), cell: pick(['client_cell_1.dat', 'cell.dat']), ac1999 } : undefined;
const portalDb = openDat(dats?.portal ?? DAT_PATHS.portal), cellDb = openDat(dats?.cell ?? DAT_PATHS.cell);
if (ac1999) { portalDb.setOverlay(ac1999PortalOverlay()); cellDb.setOverlay(ac1999CellOverlay()); }

const rot = (q: { w: number; x: number; y: number; z: number }, v: { x: number; y: number; z: number }) => {
  const tx = 2 * (q.y * v.z - q.z * v.y), ty = 2 * (q.z * v.x - q.x * v.z), tz = 2 * (q.x * v.y - q.y * v.x);
  return { x: v.x + q.w * tx + q.y * tz - q.z * ty, y: v.y + q.w * ty + q.z * tx - q.x * tz, z: v.z + q.w * tz + q.x * ty - q.y * tx };
};
const hex = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
const emit = (o: unknown): void => { const s = JSON.stringify(o); if (out) appendFileSync(out, `${s}\n`); else console.log(s); };
if (out) writeFileSync(out, '');

const infos = cellDb.listFileIds().filter((id) => (id & 0xffff) === 0xfffe && (!only || (id >>> 16) === parseInt(only, 16))).sort((a, b) => a - b);
const walkedModels = new Map<string, number>();
const total = { blocks: 0, cells: 0, points: 0, fallsBefore: 0, fallsAfter: 0, wallsBefore: 0, wallsAfter: 0, roomsBefore: 0, roomsAfter: 0, seenOutside: 0, entrances: 0, walks: 0, waysIn: 0, changed: 0, changedWaysIn: 0, entered: 0, enteredBefore: 0, targetsMissing: 0, inBefore: 0, inAfter: 0 };
let n = 0;
const t0 = Date.now();
for (const infoId of infos) {
  const info = new LandblockInfo(new DatReader(cellDb.getFileData(infoId)!));
  if (!info.numCells || !info.buildings.length) continue;
  if (n++ % shards !== shard) continue;
  const BX = infoId >>> 24, BY = (infoId >>> 16) & 0xff, OX = BX * 192, OY = BY * 192;
  let services;
  try { services = (await buildLandblockWorld(BX, BY, { interiors: true, dats }))({ slidingNormal: null }); } catch (e) { emit({ block: hex(infoId), error: String(e) }); continue; }
  const dc = services.outdoorCollision as DungeonCollision;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cells = (dc as any).envCells as Map<number, { cellBox: any; outsidePlanes?: unknown[] }>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const env = new EnvCellRenderer(portalDb, cellDb, null as any, null as any, null as any);
  const terrain = (x: number, y: number) => services.terrain.getHeightAt(x, y);
  total.blocks++; total.cells += cells.size;
  // Every cell a building portal leads to is one the collision world takes for an entrance (an outside portal of its own).
  for (const b of info.buildings) for (const p of b.portals) {
    const id = ((infoId & 0xffff0000) | p.otherCellId) >>> 0;
    if (p.otherCellId !== 0xffff && cells.has(id) && !cells.get(id)!.outsidePlanes?.length) { total.targetsMissing++; emit({ block: hex(infoId), targetWithoutOutsidePortal: hex(id) }); }
  }
  const boxes = [...cells.keys()].map((id) => {
    const d = env.getCellCollisionData(id)!;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const v of d.cellStruct.vertexArray.vertices.values()) {
      const r = rot(d.position.orientation, v.origin);
      const x = r.x + d.position.origin.x, y = r.y + d.position.origin.y, z = r.z + d.position.origin.z;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); z0 = Math.min(z0, z); z1 = Math.max(z1, z);
    }
    return { id, d, x0, x1, y0, y1, z0, z1 };
  });
  if (mode !== 'walk') {
    const src = {
      terrainHeight: terrain, floorHeight: (x: number, z: number, y: number, drop?: number, f?: number) => dc.getBodyFloorHeight(x, z, y, 1.5, drop, f),
      cellAt: (x: number, z: number, f: number) => dc.findCellContaining(x, z, f + dc.lowerSphereHeight, 0), landReachable: (x: number, z: number, f: number) => dc.reachesLandCells(x, z, f),
    };
    const seen = new Set<string>();
    const rooms = { before: new Map<number, number>(), after: new Map<number, number>() };
    const c = { points: 0, fallsBefore: 0, fallsAfter: 0, wallsBefore: 0, wallsAfter: 0, inBefore: 0, inAfter: 0 };
    for (const b of boxes) for (let x = Math.ceil(b.x0); x <= b.x1; x++) for (let y = Math.ceil(b.y0); y <= b.y1; y++) {
      const key = `${x},${y}`;
      const gx = OX + x, gy = OY + y, h = terrain(gx, gy);
      if (h === null || h > b.z1 + 0.5 || h + 1.8 < b.z0 || seen.has(key)) continue;
      seen.add(key); c.points++;
      const spheres = [0.48, 1.35].map((z) => ({ x: gx, y: gy, z: h + z + 0.005, radius: 0.48 }));
      const land = landCellAt(gx, gy);
      dc.setBodyCell(0);
      const before = dc.nextBodyCell(0, gx, gy, h), gb = outdoorGroundY(src, gx, gy, h);
      dc.setBodyCell(land);
      const after = dc.nextBodyCell(land, gx, gy, h), ga = outdoorGroundY({ ...src, bodyCellAt: (a, d, f) => dc.bodyCellAt(a, d, f) }, gx, gy, h);
      if (before) c.inBefore++;
      if (after) c.inAfter++;
      if (gb !== null && gb < h - 0.05) { c.fallsBefore++; rooms.before.set(before, (rooms.before.get(before) ?? 0) + 1); }
      if (ga !== null && ga < h - 0.05) { c.fallsAfter++; rooms.after.set(after, (rooms.after.get(after) ?? 0) + 1); }
      dc.setBodyCell(0);
      if (!before && dc.spheresOverlap(spheres)) c.wallsBefore++;
      if (!before && dc.spheresOverlap(spheres, land)) c.wallsAfter++;
    }
    const ids = [...rooms.before.keys()].filter((r) => !rooms.after.has(r));
    const seenOutside = ids.filter((r) => r && ((env.loadEnvCell(r)?.flags ?? 0) & 1) !== 0);
    for (const k of Object.keys(c) as (keyof typeof c)[]) total[k] += c[k];
    total.roomsBefore += rooms.before.size; total.roomsAfter += rooms.after.size; total.seenOutside += seenOutside.length;
    if (c.fallsBefore || c.fallsAfter || c.wallsBefore !== c.wallsAfter || c.inBefore !== c.inAfter) {
      emit({ block: hex(infoId), ...c, before: [...rooms.before].map(([r, k]) => `${hex(r)}:${k}`), after: [...rooms.after].map(([r, k]) => `${hex(r)}:${k}`), seenOutside: seenOutside.map(hex) });
    }
  }
  if (mode !== 'land') {
    const byId = new Map(boxes.map((b) => [b.id, b]));
    const mid = (b: (typeof boxes)[number]): [number, number] => [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2];
    for (const b of boxes) {
      const next = b.d.neighborCellIds.map((id) => byId.get(id)).filter((c) => c !== undefined).sort((p, q) => p.z0 - q.z0)[0];
      for (const pid of b.d.outsidePortalPolygonIds) {
        total.entrances++;
        const poly = b.d.cellStruct.polygons.get(pid);
        if (!poly) continue;
        const vs = poly.vertexIndices.map((i) => { const r = rot(b.d.position.orientation, b.d.cellStruct.vertexArray.vertices.get(i)!.origin); return { x: r.x + b.d.position.origin.x, y: r.y + b.d.position.origin.y, z: r.z + b.d.position.origin.z }; });
        const cx = vs.reduce((s, v) => s + v.x, 0) / vs.length, cy = vs.reduce((s, v) => s + v.y, 0) / vs.length, sill = Math.min(...vs.map((v) => v.z)), top = Math.max(...vs.map((v) => v.z));
        const e1 = { x: vs[1].x - vs[0].x, y: vs[1].y - vs[0].y, z: vs[1].z - vs[0].z }, e2 = { x: vs[2].x - vs[0].x, y: vs[2].y - vs[0].y, z: vs[2].z - vs[0].z };
        const nx = e1.y * e2.z - e1.z * e2.y, ny = e1.z * e2.x - e1.x * e2.z, nl = Math.hypot(nx, ny);
        const h = terrain(OX + cx, OY + cy);
        const flat = top - sill < 0.5;
        const below = h !== null && (b.z0 < h - 0.5 || (next !== undefined && next.z0 < h - 0.5));
        const model = `${b.d.cellStruct.polygons.size}/${(b.d.cellStruct.vertexArray.vertices.size)}/${pid}/${Math.round((b.z1 - b.z0) * 10)}`;
        const times = walkedModels.get(model) ?? 0;
        if (!allWalks && !below && times >= 2) continue;
        walkedModels.set(model, times + 1);
        const [mx, my] = mid(b);
        const dirs: [number, number][] = flat ? [[1, 0], [-1, 0], [0, 1], [0, -1]]
          : (() => { const u = nl > 0 ? [nx / nl, ny / nl] : [1, 0]; const s = (mx - cx) * u[0] + (my - cy) * u[1] > 0 ? -1 : 1; return [[u[0] * s, u[1] * s]] as [number, number][]; })();
        for (const [ux, uy] of dirs) {
          const at = { x: cx + ux * 3, y: cy + uy * 3 };
          const start = outdoorGroundY({ terrainHeight: terrain, floorHeight: (x, z, y) => dc.getFloorHeight(x, z, y) }, OX + at.x, OY + at.y, sill + 1);
          if (start === null) continue;
          // A start on another room's floor (a window's "outside" can lie in the house) starts in that room, as the player
          // who walked there would; a sill out of reach over the ground is no way in, only a walk past under it.
          const from = standingCell({
            terrainHeight: terrain, cellAt: (x, y, f) => dc.findCellContaining(x, y, f + dc.lowerSphereHeight, 0), roomFloorAt: (x, y, f) => dc.floorBelow(x, y, f + 0.5),
          }, OX + at.x, OY + at.y, start, 0);
          const wayIn = sill - start < 2;
          if (wayIn) total.waysIn++;
          const legs: [number, number][] = [[cx, cy], [cx - ux, cy - uy], [mx, my]];
          if (next) legs.push(mid(next));
          for (const [speed, dt] of [[4.5, 1 / 60], [10, 0.2]]) {
            const run = (landCells: boolean) => {
              const inn = surfaceWalk(services, BX, BY, { at: { ...at, z: start }, room: from, legs, speed, dt, landCells, seconds: 8, insideShell: () => true });
              const e = inn.at(-1);
              if (!e) return null;
              const back = surfaceWalk(services, BX, BY, { at: { x: e.x, y: e.y, z: e.feet }, room: e.cell, legs: [...legs].reverse().concat([[at.x, at.y]]), speed, dt, landCells, seconds: 8, insideShell: () => true }).at(-1) ?? e;
              return { e, back, reached: inn.some((f) => f.cell !== 0) };
            };
            const x = run(false), y = run(true);
            total.walks++;
            if (!x || !y) continue;
            if (x.reached) total.enteredBefore++;
            if (y.reached) total.entered++;
            const far = (p: { x: number; y: number; feet: number; cell: number }, q: typeof p) => Math.hypot(p.x - q.x, p.y - q.y) > 0.3 || Math.abs(p.feet - q.feet) > 0.1 || (p.cell !== q.cell);
            if (far(x.e, y.e) || far(x.back, y.back) || x.reached !== y.reached) {
              total.changed++;
              if (wayIn) total.changedWaysIn++;
              const s = (f: typeof x.e) => `${f.x.toFixed(1)},${f.y.toFixed(1)},${f.feet.toFixed(2)} ${hex(f.cell)} land ${f.terrain?.toFixed(2)}`;
              emit({ block: hex(infoId), entrance: hex(b.id), wayIn, from: hex(from), poly: pid, at: [at.x, at.y, start].map((v) => +v.toFixed(1)), dir: [ux, uy].map((v) => +v.toFixed(2)), speed, inBefore: s(x.e), inAfter: s(y.e), outBefore: s(x.back), outAfter: s(y.back) });
            }
          }
        }
      }
    }
  }
  if (n % 50 === 0) console.error(`${n} blocks, ${((Date.now() - t0) / 1000).toFixed(0)} s, ${(process.memoryUsage().rss / 1e6).toFixed(0)} MB`);
}
console.log(JSON.stringify({ set: set || 'end of retail', mode, shard: `${shard}/${shards}`, seconds: Math.round((Date.now() - t0) / 1000), ...total }));
if (out) emit({ total });
