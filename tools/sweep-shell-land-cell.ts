/**
 * sweep-shell-land-cell — BUG.building-shell-past-its-cell, offline over the DATs: every building whose shell reaches
 * past the one land cell that holds it, with the shell met everywhere (before) and only from that cell (after), and
 * bodies dropped on random steep terrain.
 *
 *   npx tsx tools/sweep-shell-land-cell.ts [--set ac1999-retail] [--mode shells|control|steep] [--count 60] [--seed 1] [--shard 0/2]
 *
 * shells: a 0.5 m grid over each such shell. `past` = floor points no body sphere reaches the cell from: `held` = the
 *   shell still holds a body there (must be 0), `heldByOther` = another shell or a static does, `dropped` = a body set
 *   there and left alone for 12 s, `sunk` = it went under the terrain. `within` = floor points in reach: `lost` = the
 *   floor changed. Runs of 6 m from points within, in eight headings: `endPast` = a run that ends up high on the shell
 *   past its reach (after: `onOther` = on another shell or a static there, `onNothing` = held by no floor, must be 0), `ends` = one that ends elsewhere than before, `endsWithin` = of those, the ones that stayed in the cell
 *   of every shell beside them (must be 0).
 * control: the same runs round `--count` random buildings that stay in their cell: `ends` must be 0.
 * steep: `--count` random blocks, 6 bodies each set on terrain too steep to stand on: `rest` = at rest there after 12 s,
 *   `restOpen` = of those, the ones with ground 0.5 m lower within 1 m downhill, `sunk` = under the terrain,
 *   `changed` = ends elsewhere than before.
 * --set names a dat-sets/ directory (default: end of retail); --list prints every run whose end changed.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';

const arg = (n: string, d = ''): string => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
// The test harness's files read __dirname (vitest supplies it).
(globalThis as unknown as { __dirname: string }).__dirname = resolve(import.meta.dirname, '../tests/_harness');
const { buildLandblockWorld } = await import('../tests/_harness/a9b4-world.js');
const { surfaceWalk } = await import('../tests/_harness/surfaceFrames.js');
const { DAT_PATHS, DAT_SETS_DIR, openDat } = await import('../tests/_harness/dat.js');
const { ac1999PortalOverlay, ac1999CellOverlay } = await import('../packages/dat-parser/src/era1999/Ac1999Overlay.js');
const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
const { LandblockInfo } = await import('../packages/dat-parser/src/index.js');

const set = arg('set'), mode = arg('mode', 'shells'), count = Number(arg('count', '60'));
const [shard, shards] = arg('shard', '0/1').split('/').map(Number);
let seed = Number(arg('seed', '1'));
const rnd = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
const ac1999 = set.startsWith('ac1999');
const pick = (names: string[]): string => names.map((n) => resolve(DAT_SETS_DIR, set, n)).find((p) => existsSync(p)) ?? names[0];
const dats = set ? { portal: pick(['client_portal.dat', 'portal.dat']), cell: pick(['client_cell_1.dat', 'cell.dat']), ac1999 } : undefined;
const portalDb = openDat(dats?.portal ?? DAT_PATHS.portal), cellDb = openDat(dats?.cell ?? DAT_PATHS.cell);
if (ac1999) { portalDb.setOverlay(ac1999PortalOverlay()); cellDb.setOverlay(ac1999CellOverlay()); }

const R = 0.48, FLOOR_Z = 0.66417414;
interface Shell { building: boolean; shellCell?: { x: number; y: number }; bsp: Node; origin: V; quat: Q; blockOffsetX: number; blockOffsetY: number; floorBounds: { minX: number; maxX: number; minY: number; maxY: number } | null }
interface V { x: number; y: number; z: number }
interface Q extends V { w: number }
interface Node { polygons?: { vertices?: V[] }[]; posNode?: Node; negNode?: Node; pos?: Node; neg?: Node; [k: string]: unknown }
const rot = (q: Q, v: V): V => {
  const tx = 2 * (q.y * v.z - q.z * v.y), ty = 2 * (q.z * v.x - q.x * v.z), tz = 2 * (q.x * v.y - q.y * v.x);
  return { x: v.x + q.w * tx + q.y * tz - q.z * ty, y: v.y + q.w * ty + q.z * tx - q.x * tz, z: v.z + q.w * tz + q.x * ty - q.y * tx };
};
/** Every polygon vertex in a shell's BSP, landblock-global. */
function shellPoints(s: Shell): V[] {
  const out: V[] = [], seen = new Set<unknown>();
  const walk = (n: unknown): void => {
    if (!n || typeof n !== 'object' || seen.has(n)) return;
    seen.add(n);
    const vs = (n as { vertices?: unknown }).vertices;
    if (Array.isArray(vs) && vs.length > 2 && typeof (vs[0] as V)?.x === 'number') {
      for (const v of vs as V[]) { const g = rot(s.quat, v); out.push({ x: g.x + s.origin.x + s.blockOffsetX, y: g.y + s.origin.y + s.blockOffsetY, z: g.z + s.origin.z }); }
      return;
    }
    for (const v of Object.values(n)) walk(v);
  };
  walk(s.bsp);
  return out;
}

const blocks = cellDb.listFileIds().filter((id) => (id & 0xffff) === (mode === 'steep' ? 0xffff : 0xfffe) && id !== 0xffff0001).sort((a, b) => a - b);
const total: Record<string, number> = {};
const add = (k: string, n = 1): void => { total[k] = (total[k] ?? 0) + n; };
/** A body with no input, for `seconds`. */
const still = (services: Parameters<typeof surfaceWalk>[0], BX: number, BY: number, x: number, y: number, z: number | undefined, seconds: number) =>
  surfaceWalk(services, BX, BY, { at: { x, y, z }, legs: [[x + 500, y]], speed: 1e-7, seconds });

if (mode === 'steep') {
  for (let done = 0, tries = 0; done < count && tries < count * 40; tries++) {
    const id = blocks[Math.floor(rnd() * blocks.length)], BX = id >>> 24, BY = (id >>> 16) & 0xff;
    const spots = Array.from({ length: 80 }, () => [24 + rnd() * 144, 24 + rnd() * 144]);
    const services = (await buildLandblockWorld(BX, BY, { interiors: true, dats }))({ slidingNormal: null });
    const t = services.terrain, dc = services.outdoorCollision as DungeonCollision, OX = BX * 192, OY = BY * 192;
    const steep = spots.filter(([x, y]) => { const n = t.getTriangleNormalAt(OX + x, OY + y); return n && n.y < FLOOR_Z; }).slice(0, 6);
    if (steep.length < 6) continue;
    done++;
    const shells = [...(dc as unknown as { cells: Map<unknown, Shell> }).cells.values()].filter((c) => c.shellCell).map((c) => [c, c.shellCell] as const);
    for (const [x, y] of steep) {
      let last = '';
      for (const when of ['before', 'after']) {
        for (const [c, sq] of shells) c.shellCell = when === 'before' ? undefined : sq;
        const f = still(services, BX, BY, x, y, undefined, 12), e = f[f.length - 1], p = f[Math.max(0, f.length - 61)];
        add(`${when}.bodies`);
        const h = e.x > 0 && e.x < 191.9 && e.y > 0 && e.y < 191.9 ? t.getHeightAt(OX + e.x, OY + e.y) : null;
        if (h === null) { add(`${when}.leftBlock`); continue; }
        if (e.feet < h - 1) add(`${when}.sunk`);
        const n = t.getTriangleNormalAt(OX + e.x, OY + e.y)!;
        if (Math.hypot(e.x - p.x, e.y - p.y, e.feet - p.feet) < 0.05 && n.y < FLOOR_Z && e.feet < h + 0.05) {
          add(`${when}.rest`);
          const nh = Math.hypot(n.x, n.z), lower = t.getHeightAt(OX + e.x + n.x / nh, OY + e.y + n.z / nh);
          if (lower !== null && lower < h - 0.5) { add(`${when}.restOpen`); console.log(`  rest ${(id >>> 16).toString(16)} ${x.toFixed(2)},${y.toFixed(2)} -> ${e.x.toFixed(2)},${e.y.toFixed(2)},${e.feet.toFixed(2)} ${when}`); }
        }
        const key = `${e.x},${e.y},${e.feet}`;
        if (when === 'after' && key !== last) add('changed');
        last = key;
      }
    }
  }
} else {
  const want: { id: number; ids: number[] }[] = [];
  const overhang = new Map<string, boolean>();
  let n = 0;
  const list = mode === 'control' ? Array.from({ length: count }, () => blocks[Math.floor(rnd() * blocks.length)]) : blocks;
  const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
  const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
  const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
  const mr = new ModelRenderer(portalDb, new MaterialFactory(portalDb, new TextureManager(portalDb)));
  const past = (id: number, b: { modelId: number; frame: { origin: V; orientation: Q } }): boolean => {
    const o = b.frame.origin, q = b.frame.orientation, cx = Math.floor(o.x / 24) * 24, cy = Math.floor(o.y / 24) * 24;
    const key = `${b.modelId}/${o.x - cx}/${o.y - cy}/${q.w}/${q.z}`;
    let over = overhang.get(key);
    if (over === undefined) {
      const g = b.modelId >>> 24 === 1 ? mr.loadGfxObj(b.modelId) : null;
      over = false;
      if (g) for (const p of g.physicsPolygons.values()) for (const i of p.vertexIndices) {
        const v = rot(q, g.vertexArray!.vertices.get(i)!.origin as V), x = v.x + o.x - cx, y = v.y + o.y - cy;
        if (x < -R || y < -R || x > 24 + R || y > 24 + R) over = true;
      }
      overhang.set(key, over);
    }
    return over;
  };
  for (const id of list) {
    const info = new LandblockInfo(new DatReader(cellDb.getFileData(id)!));
    const ids = info.buildings.map((b, i) => [i, past(id, b)] as const).filter(([, o]) => o === (mode === 'shells')).map(([i]) => i);
    if (ids.length && (mode === 'shells' || ids.length === info.buildings.length) && n++ % shards === shard) want.push({ id, ids: mode === 'control' ? ids.slice(0, 1) : ids });
  }
  for (const { id, ids } of want) {
    const BX = id >>> 24, BY = (id >>> 16) & 0xff, OX = BX * 192, OY = BY * 192;
    const services = (await buildLandblockWorld(BX, BY, { interiors: true, dats, around: 1 }))({ slidingNormal: null });
    const dc = services.outdoorCollision as DungeonCollision;
    const cells = (dc as unknown as { cells: Map<string | number, Shell> }).cells, all = [...cells.values()].filter((c) => c.shellCell).map((c) => [c, c.shellCell!] as const);
    const use = (on: boolean): void => { for (const [c, sq] of all) c.shellCell = on ? sq : undefined; dc.setBodyCell(1); dc.setBodyCell(0); };
    for (const i of ids) {
      const shell = [...cells].find(([k]) => String(k).startsWith(`bl:${(BX << 8) | BY}:${i}:`))?.[1];
      if (!shell) continue;
      add('buildings');
      use(true);
      const sq = shell.shellCell!, pts = shellPoints(shell);
      const lo = (f: (v: V) => number): number => pts.reduce((m, v) => Math.min(m, f(v)), Infinity), hi = (f: (v: V) => number): number => pts.reduce((m, v) => Math.max(m, f(v)), -Infinity);
      const x0 = lo((v) => v.x), x1 = hi((v) => v.x), y0 = lo((v) => v.y), y1 = hi((v) => v.y);
      const reachOf = (q: { x: number; y: number }, x: number, y: number, r = 0): boolean => x > q.x - r && x < q.x + 24 + r && y > q.y - r && y < q.y + 24 + r;
      const reach = (x: number, y: number, r = R): boolean => reachOf(sq, x, y, r);
      const nearShell = (c: Shell, x: number, y: number): boolean => {
        const b = c.floorBounds;
        return !!b && x > c.blockOffsetX + b.minX - R && x < c.blockOffsetX + b.maxX + R && y > c.blockOffsetY + b.minY - R && y < c.blockOffsetY + b.maxY + R;
      };
      const starts: [number, number, number][] = [];
      const drops: [number, number, number][] = [];
      for (let x = x0 + 0.25; x < x1; x += 0.5) for (let y = y0 + 0.25; y < y1; y += 0.5) {
        const h = services.terrain.getHeightAt(x, y);
        if (h === null) continue;
        use(false);
        const floors = dc.floorPlanesAt(x, y, FLOOR_Z).map((f) => f.y).filter((f) => f > h + 0.05);
        for (const f of floors) {
          const before = dc.getFloorHeight(x, y, f, 0.3);
          if (before === null || !dc.reachesLandCells(x, y, f)) continue;
          const stands = !dc.stepDownBlocked(x, y, x, y, f, 1.5);
          use(true);
          const after = dc.getFloorHeight(x, y, f, 0.3);
          if (reach(x, y)) { add('within'); if (after !== before) add('within.lost'); if (stands) starts.push([x, y, f]); }
          else { add('past'); if (after !== null) {
              // Whose floor is it: with this shell nowhere at all, is it still there?
              shell.shellCell = { x: -1e6, y: -1e6 };
              add(dc.getFloorHeight(x, y, f, 0.3) === after ? 'past.heldByOther' : 'past.held');
            } else if (stands) drops.push([x, y, f]); }
          use(false);
        }
      }
      use(true);
      for (let k = 0; k < Math.min(12, drops.length); k++) {
        const [x, y, f] = drops[Math.floor(rnd() * drops.length)];
        const fr = still(services, BX, BY, x - OX, y - OY, f + 0.02, 12), e = fr[fr.length - 1];
        add('past.dropped');
        const gone = e.x < -191 || e.y < -191 || e.x > 383 || e.y > 383;
        if (!gone && e.terrain !== null && e.feet < e.terrain - 1 && !e.cell) { add('past.sunk'); console.log('sunk', (id >>> 16).toString(16), x - OX, y - OY, f, e); }
      }
      // Runs on the ground round it and on its floors near the border.
      for (let k = 0; k < 40; k++) { const x = x0 - 4 + rnd() * (x1 - x0 + 8), y = y0 - 4 + rnd() * (y1 - y0 + 8), h = services.terrain.getHeightAt(x, y); if (h !== null) starts.push([x, y, h]); }
      for (let k = 0; k < 48; k++) {
        const near = starts.filter(([x, y]) => !reach(x, y, -3));
        const from = k % 2 && near.length ? near : starts;
        const [x, y, f] = from[Math.floor(rnd() * from.length)], a = (k % 8) * Math.PI / 4;
        const run = (on: boolean) => { use(on); return surfaceWalk(services, BX, BY, { at: { x: x - OX, y: y - OY, z: f }, legs: [[x - OX + Math.sin(a) * 6, y - OY + Math.cos(a) * 6]], speed: 6, seconds: 3 }); };
        const b = run(false), c = run(true), be = b[b.length - 1], ce = c[c.length - 1];
        if (!be || !ce) continue;
        add('runs');
        // Up on the shell, past its reach.
        const onShell = (e: typeof be): boolean => e.terrain !== null && e.feet > e.terrain + 1.5 && !reach(OX + e.x, OY + e.y)
          && OX + e.x > x0 - 0.3 && OX + e.x < x1 + 0.3 && OY + e.y > y0 - 0.3 && OY + e.y < y1 + 0.3;
        if (onShell(be)) add('runs.endPast.before');
        if (onShell(ce) && c.length > 10 && c[c.length - 11].feet === ce.feet) { // not one still falling
          // What holds it: with every shell met only from its cell, does a floor hold the body's sphere?
          use(true);
          const g = dc.getBodyFloorHeight(OX + ce.x, OY + ce.y, ce.feet, 1.5, 0.3);
          const held = g !== null && Math.abs(g - ce.feet) < 0.05;
          add(held ? 'runs.endPast.onOther' : 'runs.endPast.onNothing');
          if (!held) console.log('nothing', (id >>> 16).toString(16), i, x - OX, y - OY, f, k, ce, g);
        }
        if (Math.hypot(be.x - ce.x, be.y - ce.y, be.feet - ce.feet) > 1e-6) {
          add('runs.ends');
          if (process.argv.includes('--list')) console.log('end', (id >>> 16).toString(16), i, [x - OX, y - OY, f].map((v) => v.toFixed(2)).join(), `heading ${(k % 8) * 45}`, [be, ce].map((e) => `${e.x.toFixed(2)},${e.y.toFixed(2)},${e.feet.toFixed(2)}`).join(' -> '), `cell ${sq.x - OX},${sq.y - OY}`);
          if (b.every((e) => reach(OX + e.x, OY + e.y, 0) && all.every(([c, o]) => c === shell || !nearShell(c, OX + e.x, OY + e.y) || reachOf(o, OX + e.x, OY + e.y)))) { add('runs.endsWithin'); console.log('within', (id >>> 16).toString(16), i, x - OX, y - OY, f, k, be, ce); }
        }
      }
    }
  }
}
console.log(set || 'end-of-retail', mode, JSON.stringify(total));
