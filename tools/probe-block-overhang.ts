/**
 * DreamWeave perf (arrival ring): how far a landblock's collision reaches
 * past its own 192 m square. Sets ArrivalRing's MARGIN_M (the ring builds a
 * block synchronously when the player is closer than MARGIN_M to its square,
 * so no collision the player can touch is missing).
 *
 * Drives the shipped LandblockObjectStreamer (statics, interior cells and
 * their statics, building shells, landscape scenery through
 * LandblockScenery) over the real cell.dat / portal.dat with the real
 * physics models (resolveObjectPhysics, as main.ts's objectPhysics), then
 * reads every collision source the block registered back out of the
 * DungeonCollision it filled. Mesh builders are stubs; nothing is drawn.
 * DATs are read on demand (FileDatBytes), never whole.
 *
 * A source's reach, in the AC ground plane (x east, y north):
 *   - part BSPs and cell BSPs: the axis-aligned box of every physics polygon
 *     vertex after the part's frame and scale (DungeonCollision floorBounds);
 *   - CylSphere and Sphere obstacles: their disk (centre, radius).
 * Its overhang is the largest distance from any point of that shape to the
 * block's square (0 when it stays inside).
 *
 * Two groups are reported apart. OUTDOOR sources (landblock statics `st`,
 * building shells `bl`, scenery `sc`) stand on the land a surface player
 * walks. INTERIOR sources (interior cells `cell` and their statics `cs`,
 * registered for the cells walkable from a building's doorways) are a
 * building's rooms and the dungeons behind them: a player only stands in
 * one after walking in through that block's own building. The overhang is
 * measured in the ground plane. An outdoor body still meets an interior
 * source that overlaps it (DungeonCollision.inScope: land scope sees every
 * env-cell source), so each interior source reaching past the margin's
 * overhang allowance (OVERHANG_ALLOWANCE_M; MARGIN_M adds body and movement) also gets
 * a HEIGHT check: its highest point against the lowest terrain vertex of the
 * neighbouring blocks its box reaches into (`clearance`, metres below ground;
 * negative = above the lowest ground there).
 *
 * Local only (needs DATs). Usage:
 *   npx tsx tools/probe-block-overhang.ts [--dat-dir DIR] [--all | --sample N --seed S] [0xXXYY ...]
 * Default: every landblock (--all). Results to stdout as JSON plus a summary.
 *   --emit-interior-list   print packages/renderer/src/dreamweave/world/groundInteriorBlocks.ts
 *                          (the blocks with ground-level interior sources) instead of the JSON
 *   --check-interior-list  compare that committed file with what this run emits; exit 1 when they differ
 * Both need the whole world (no block list, no --sample). Neither runs in CI (no DATs there).
 */
import { resolve } from 'node:path';
import * as THREE from 'three';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { LandblockInfo } from '../packages/dat-parser/src/file-types/LandblockInfo.js';
import { EnvCellRenderer } from '../packages/renderer/src/world/EnvCellRenderer.js';
import { DungeonCollision, type CollisionKey } from '../packages/renderer/src/world/DungeonCollision.js';
import { LandblockObjectStreamer, type LandblockObjectStreamerDeps } from '../packages/renderer/src/world/LandblockObjectStreamer.js';
import { createLandblockSceneryBuilder, type LandblockSceneryResult } from '../packages/renderer/src/world/LandblockScenery.js';
import { resolveObjectPhysics, type ObjectPhysicsModel } from '../packages/renderer/src/world/ObjectCollision.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import { distanceToBlock, MARGIN_M, OVERHANG_ALLOWANCE_M } from '../packages/renderer/src/dreamweave/world/ArrivalRing.js';
import { CellLandblock } from '../packages/dat-parser/src/file-types/CellLandblock.js';
import { readFileSync } from 'node:fs';

const BLOCK_M = 192;

/** Overhang (m) of an axis-aligned box past block (bx, by)'s square: the farthest corner's distance to it. */
export function boxOverhang(bx: number, by: number, minX: number, minY: number, maxX: number, maxY: number): number {
  return Math.max(
    distanceToBlock(bx, by, minX, minY), distanceToBlock(bx, by, maxX, minY),
    distanceToBlock(bx, by, minX, maxY), distanceToBlock(bx, by, maxX, maxY),
  );
}

/** Overhang (m) of a disk past block (bx, by)'s square (the distance is convex, so its maximum lies on the rim). */
export function diskOverhang(bx: number, by: number, cx: number, cy: number, r: number): number {
  let m = distanceToBlock(bx, by, cx, cy);
  for (let i = 0; i < 360; i++) {
    const a = (i * Math.PI) / 180;
    m = Math.max(m, distanceToBlock(bx, by, cx + r * Math.cos(a), cy + r * Math.sin(a)));
  }
  return m;
}

export interface OverhangSource {
  block: number; key: string; kind: string; objId: number | null; overhang: number;
  /** Interior sources reaching past MARGIN_M: highest point (AC z), the lowest terrain vertex of the blocks it reaches into, and the gap. */
  height?: {
    maxZ: number; minZ: number; terrainMin: number; clearance: number; intoBlocks: number;
    localTerrainMin: number; localTerrainMax: number; localClearance: number;
    /** buried: top 3 m or more under the lowest ground there; floating: bottom 5 m or more over the highest ground there; else ground. */
    verdict: 'buried' | 'floating' | 'ground';
  };
}

type Vec3 = { x: number; y: number; z: number };
type Quat = { w: number; x: number; y: number; z: number };
interface BspNodeLike { polygons?: { vertices: Vec3[] }[]; posNode?: BspNodeLike; negNode?: BspNodeLike }

/** v rotated by unit quaternion q (AC Z-up), z only. */
function rotatedZ(q: Quat, v: Vec3): number {
  // t = 2 (q.xyz x v); v' = v + w t + q.xyz x t
  const tx = 2 * (q.y * v.z - q.z * v.y), ty = 2 * (q.z * v.x - q.x * v.z);
  return v.z + q.w * 2 * (q.x * v.y - q.y * v.x) + (q.x * ty - q.y * tx);
}

/** Lowest and highest point (AC z) of a registered BSP source: every physics polygon vertex after its frame and scale. */
export function bspZRange(root: BspNodeLike, origin: Vec3, quat: Quat, scale: number): { min: number; max: number } {
  let m = -Infinity;
  let lo = Infinity;
  const seen = new Set<object>();
  const stack: BspNodeLike[] = [root];
  while (stack.length > 0) {
    const n = stack.pop()!;
    for (const poly of n.polygons ?? []) {
      if (seen.has(poly)) continue;
      seen.add(poly);
      for (const v of poly.vertices) {
        const z = rotatedZ(quat, { x: v.x * scale, y: v.y * scale, z: v.z * scale }) + origin.z;
        m = Math.max(m, z);
        lo = Math.min(lo, z);
      }
    }
    if (n.posNode) stack.push(n.posNode);
    if (n.negNode) stack.push(n.negNode);
  }
  return { min: lo, max: m };
}

interface CollisionInternals {
  cells: Map<CollisionKey, { floorBounds: { minX: number; maxX: number; minY: number; maxY: number } | null; blockOffsetX: number; blockOffsetY: number; bsp: BspNodeLike; origin: Vec3; quat: Quat; scale: number }>;
  cylinders: Map<CollisionKey, { x: number; z: number; radius: number; topY: number; bottomY: number }>;
  spheres: Map<CollisionKey, { x: number; y: number; z: number; radius: number }>;
}

/** Opens the DATs and builds the shared (cached) object physics + scenery deps. */
export function openProbeDats(datDir: string) {
  const portalDb = new DatDatabase(new FileDatBytes(resolve(datDir, 'client_portal.dat')));
  const cellDb = new DatDatabase(new FileDatBytes(resolve(datDir, 'client_cell_1.dat')));
  const regionDesc = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
  const mf = new MaterialFactory(portalDb, new TextureManager(portalDb));
  const mr = new ModelRenderer(portalDb, mf);
  const sr = new SetupModelRenderer(portalDb, mr);
  const env = new EnvCellRenderer(portalDb, cellDb, mf, sr, mr);
  const src = { loadSetupModel: (id: number) => sr.loadSetupModel(id), loadGfxObj: (id: number) => mr.loadGfxObj(id) };
  const physicsCache = new Map<number, ObjectPhysicsModel | null>();
  let physicsFailures = 0;
  // As main.ts's objectPhysics (cached per id; an unreadable model is null).
  const objectPhysics = (objId: number): ObjectPhysicsModel | null => {
    let m = physicsCache.get(objId);
    if (m === undefined) {
      try { m = resolveObjectPhysics(objId, src); } catch { m = null; physicsFailures++; }
      physicsCache.set(objId, m);
    }
    return m;
  };
  const terrainMinCache = new Map<number, number | null>();
  /** Lowest terrain vertex height (AC z) of block (bx, by), null off the map or without data. */
  const terrainMin = (bx: number, by: number): number | null => {
    if (bx < 0 || bx > 0xff || by < 0 || by > 0xff) return null;
    const k = (bx << 8) | by;
    let v = terrainMinCache.get(k);
    if (v === undefined) {
      const data = cellDb.getFileData(((bx << 24) | (by << 16) | 0xffff) >>> 0);
      const table = regionDesc.landDefs.landHeightTable;
      v = data ? Math.min(...CellLandblock.read(new DatReader(data)).heights.map(h => table[h])) : null;
      terrainMinCache.set(k, v);
    }
    return v;
  };
  const heightsCache = new Map<number, number[] | null>();
  /** Block (bx, by)'s 9x9 terrain vertex heights (AC z), x-major (TerrainCollision's col * 9 + row), null without data. */
  const terrainHeights = (bx: number, by: number): number[] | null => {
    if (bx < 0 || bx > 0xff || by < 0 || by > 0xff) return null;
    const k = (bx << 8) | by;
    let v = heightsCache.get(k);
    if (v === undefined) {
      const data = cellDb.getFileData(((bx << 24) | (by << 16) | 0xffff) >>> 0);
      const table = regionDesc.landDefs.landHeightTable;
      v = data ? CellLandblock.read(new DatReader(data)).heights.map(h => table[h]) : null;
      heightsCache.set(k, v);
    }
    return v;
  };
  return { portalDb, cellDb, regionDesc, env, objectPhysics, terrainMin, terrainHeights, failures: () => physicsFailures };
}

/** A fresh shipped streamer + collision world over the probe's DATs; the last scenery result per block is kept for object ids. */
export function makeProbeStreamer(d: ReturnType<typeof openProbeDats>) {
  const collision = new DungeonCollision();
  let warnings = 0;
  const warn = { warn: () => { warnings++; } };
  const pool = { addBlock: () => {}, removeBlock: () => {}, setVisible: () => {} };
  const scenery = new Map<number, LandblockSceneryResult | null>();
  const build = createLandblockSceneryBuilder({
    cellDb: d.cellDb, portalDb: d.portalDb, regionDesc: d.regionDesc,
    // Every placement counts as drawable (main.ts asks the instancer; a model it cannot build is skipped there): an upper bound.
    hasModel: () => true,
    objectPhysics: d.objectPhysics, collision, warn,
  });
  const deps: LandblockObjectStreamerDeps = {
    cellDb: d.cellDb,
    addToScene: () => {}, removeFromScene: () => {}, setTerrainVisible: () => {},
    instancer: {
      hasModel: () => true,
      getWorldBBox: (_id, m) => new THREE.Box3(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 1, 1)).applyMatrix4(m),
    },
    sceneryPool: pool, staticsPool: pool, buildingsPool: pool,
    envCells: {
      createCellMesh: () => new THREE.Group(),
      getCellCollisionData: (id) => d.env.getCellCollisionData(id),
      loadEnvCell: (id) => d.env.loadEnvCell(id),
    },
    setupModels: { createSetupMesh: () => new THREE.Group(), loadSetupModel: () => null },
    models: { createMesh: () => new THREE.Group(), loadGfxObj: () => null },
    degradeLod: { attachPart: () => {} } as unknown as LandblockObjectStreamerDeps['degradeLod'],
    collision,
    objectPhysics: d.objectPhysics,
    buildScenery: (bx, by) => { const r = build(bx, by); scenery.set((bx << 8) | by, r); return r; },
    warn,
    onCollisionMeshesChanged: () => {},
    loadRadius: 1,
    budgetMs: 1e9,
  };
  return { streamer: new LandblockObjectStreamer(deps), collision, scenery, warnings: () => warnings };
}

/** Build block (bx, by) with the shipped streamer and return every collision source's overhang past its square. */
export function probeBlock(d: ReturnType<typeof openProbeDats>, s: ReturnType<typeof makeProbeStreamer>, bx: number, by: number): OverhangSource[] {
  const blockKey = (bx << 8) | by;
  s.streamer.loadNow(bx, by);
  const keys = s.streamer.blockCollisionKeys(blockKey) ?? [];
  const c = s.collision as unknown as CollisionInternals;
  let info: LandblockInfo | null | undefined;
  const infoOf = (): LandblockInfo | null => {
    if (info !== undefined) return info;
    const data = d.cellDb.getFileData((((bx & 0xff) << 24) | ((by & 0xff) << 16) | 0xfffe) >>> 0);
    info = data ? new LandblockInfo(new DatReader(data)) : null;
    return info;
  };
  const out: OverhangSource[] = [];
  for (const key of keys) {
    const ks = String(key);
    const parts = ks.split(':');
    const kind = typeof key === 'number' ? 'cell' : parts[0];
    let objId: number | null = null;
    if (kind === 'st') objId = infoOf()?.objects[Number(parts[2])]?.id ?? null;
    else if (kind === 'bl') objId = infoOf()?.buildings[Number(parts[2])]?.modelId ?? null;
    else if (kind === 'sc') objId = s.scenery.get(blockKey)?.entries[Number(parts[2]) - 1]?.objId ?? null;
    else if (kind === 'cs') objId = d.env.loadEnvCell(Number(parts[1]))?.staticObjects[Number(parts[2])]?.id ?? null;
    else if (kind === 'cell') objId = key as number;
    let overhang: number | null = null;
    let box: { minX: number; minY: number; maxX: number; maxY: number } | null = null;
    let maxZ = -Infinity;
    const cell = c.cells.get(key);
    if (cell?.floorBounds) {
      const b = cell.floorBounds;
      box = { minX: cell.blockOffsetX + b.minX, minY: cell.blockOffsetY + b.minY, maxX: cell.blockOffsetX + b.maxX, maxY: cell.blockOffsetY + b.maxY };
      overhang = boxOverhang(bx, by, box.minX, box.minY, box.maxX, box.maxY);
    }
    const cyl = c.cylinders.get(key);
    const sph = c.spheres.get(key);
    const disk = cyl ?? sph;
    if (disk) {
      overhang = Math.max(overhang ?? 0, diskOverhang(bx, by, disk.x, disk.z, disk.radius));
      box = { minX: disk.x - disk.radius, minY: disk.z - disk.radius, maxX: disk.x + disk.radius, maxY: disk.z + disk.radius };
    }
    if (overhang === null) continue;
    const src: OverhangSource = { block: blockKey, key: ks, kind, objId, overhang };
    if ((kind === 'cell' || kind === 'cs') && overhang > OVERHANG_ALLOWANCE_M && box) {
      let minZ = Infinity;
      if (cell) { const zr = bspZRange(cell.bsp, cell.origin, cell.quat, cell.scale); maxZ = zr.max; minZ = zr.min; }
      if (cyl) {
        maxZ = Math.max(maxZ, Number.isFinite(cyl.topY) ? cyl.topY : Infinity);
        minZ = Math.min(minZ, Number.isFinite(cyl.bottomY) ? cyl.bottomY : -Infinity);
      }
      if (sph) { maxZ = Math.max(maxZ, sph.y + sph.radius); minZ = Math.min(minZ, sph.y - sph.radius); }
      let terrainMin = Infinity;
      let intoBlocks = 0;
      for (let x = Math.floor(box.minX / BLOCK_M); x <= Math.floor(box.maxX / BLOCK_M); x++) {
        for (let y = Math.floor(box.minY / BLOCK_M); y <= Math.floor(box.maxY / BLOCK_M); y++) {
          if (x === bx && y === by) continue;
          const t = d.terrainMin(x, y);
          if (t === null) continue;
          intoBlocks++;
          terrainMin = Math.min(terrainMin, t);
        }
      }
      // The terrain under the overhang itself: the lowest vertex of the neighbouring blocks within one
      // vertex spacing (24 m) of the box (the surface between vertices never dips below the lowest of them).
      let localTerrainMin = Infinity;
      let localTerrainMax = -Infinity;
      for (let x = Math.floor(box.minX / BLOCK_M); x <= Math.floor(box.maxX / BLOCK_M); x++) {
        for (let y = Math.floor(box.minY / BLOCK_M); y <= Math.floor(box.maxY / BLOCK_M); y++) {
          if (x === bx && y === by) continue;
          const hs = d.terrainHeights(x, y);
          if (!hs) continue;
          for (let i = 0; i < 9; i++) {
            const vx = x * BLOCK_M + i * 24;
            if (vx < box.minX - 24 || vx > box.maxX + 24) continue;
            for (let j = 0; j < 9; j++) {
              const vy = y * BLOCK_M + j * 24;
              if (vy < box.minY - 24 || vy > box.maxY + 24) continue;
              localTerrainMin = Math.min(localTerrainMin, hs[i * 9 + j]);
              localTerrainMax = Math.max(localTerrainMax, hs[i * 9 + j]);
            }
          }
        }
      }
      const verdict = heightVerdict(minZ, maxZ, localTerrainMin, localTerrainMax);
      src.height = {
        maxZ, minZ, terrainMin, clearance: terrainMin - maxZ, intoBlocks,
        localTerrainMin, localTerrainMax, localClearance: localTerrainMin - maxZ, verdict,
      };
    }
    out.push(src);
  }
  return out;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

/**
 * Whether an interior source can meet an outdoor body over the terrain under its overhang: 'buried' when its
 * top is 3 m or more under the lowest terrain vertex there, 'floating' when its bottom is 5 m or more over the
 * highest, else 'ground'. No terrain under it (off the map / no data) counts as 'ground' (erring safe).
 */
export function heightVerdict(minZ: number, maxZ: number, terrainMin: number, terrainMax: number): 'buried' | 'floating' | 'ground' {
  if (!Number.isFinite(terrainMin) || !Number.isFinite(terrainMax)) return 'ground';
  if (maxZ <= terrainMin - 3) return 'buried';
  if (minZ >= terrainMax + 5) return 'floating';
  return 'ground';
}

/** A reach (m) rounded UP to the centimetre, so the committed value never understates the probe's. */
export function reachCeil(m: number): number {
  return Math.ceil(m * 100 - 1e-9) / 100;
}

/** The committed ground-level interior list, relative to the repo root. */
export const GROUND_INTERIOR_FILE = 'packages/renderer/src/dreamweave/world/groundInteriorBlocks.ts';

/** groundInteriorBlocks.ts's text for these blocks (block -> ground-level sources and their largest overhang), ids ascending. */
export function renderGroundInteriorList(blocks: Map<number, { sources: number; maxOverhang: number }>): string {
  const rows = [...blocks].sort((a, b) => a[0] - b[0]).map(([k, v]) =>
    `  [0x${k.toString(16).toUpperCase().padStart(4, '0')}, ${reachCeil(v.maxOverhang).toFixed(2)}], // ${v.sources} ground-level interior source${v.sources === 1 ? '' : 's'}`);
  return [
    '/**',
    ' * DreamWeave perf (arrival ring): landblocks whose INTERIOR collision (building rooms, basements, dungeons',
    ' * walkable from a doorway) reaches more than OVERHANG_ALLOWANCE_M past the block AT GROUND LEVEL. An outdoor',
    ' * body collides with every env-cell source it overlaps (DungeonCollision.inScope: land scope sees every env',
    ' * cell), so MARGIN_M does not cover these. Each entry is [block id, reach]: the farthest (m) its ground-level',
    ' * interior collision reaches past the block, rounded up. An arrival ring that contains one builds the whole',
    ' * ring at once; one outside the ring is built at the arrival, and is mandatory while ring blocks are pending,',
    ' * when its square grown by its reach comes within MARGIN_M of the arrival / the player.',
    ' *',
    ' * GENERATED by `npx tsx tools/probe-block-overhang.ts --emit-interior-list` from the end-of-retail cell.dat /',
    ' * portal.dat; `--check-interior-list` compares it (local only: needs DATs). Block ids only, no game data.',
    ' * A source counts as ground level unless its top is 3 m or more under the lowest terrain vertex near its',
    ' * overhang (buried) or its bottom 5 m or more over the highest (floating): shallow rooms count, erring safe.',
    ' */',
    'export const GROUND_INTERIOR_BLOCKS: ReadonlyMap<number, number> = new Map([',
    ...rows,
    ']);',
    '',
  ].join('\n');
}

const isMain = process.argv[1]?.endsWith('probe-block-overhang.ts');
if (isMain) {
  const args = process.argv.slice(2);
  const opt = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const datDir = opt('--dat-dir') ?? process.env.ACJS_DAT_DIR ?? 'dat';
  const explicit = args.filter((a, i) => a.startsWith('0x') && !['--sample', '--seed', '--dat-dir'].includes(args[i - 1] ?? ''));
  const sampleN = opt('--sample') ? Number(opt('--sample')) : null;
  let seed = Number(opt('--seed') ?? 1) >>> 0;
  const lcg = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
  const blocks: number[] = explicit.map(a => parseInt(a, 16) & 0xffff);
  if (sampleN !== null) {
    const seen = new Set(blocks);
    while (seen.size < blocks.length + sampleN) seen.add(Math.floor(lcg() * 0x10000));
    blocks.splice(0, blocks.length, ...seen);
  } else if (explicit.length === 0) {
    for (let k = 0; k < 0x10000; k++) blocks.push(k);
  }
  const d = openProbeDats(datDir);
  const t0 = Date.now();
  const groupOf = (kind: string): 'outdoor' | 'interior' => (kind === 'cell' || kind === 'cs' ? 'interior' : 'outdoor');
  const perBlock: { block: number; max: number; outdoor: number; interior: number }[] = [];
  const tops = { outdoor: [] as OverhangSource[], interior: [] as OverhangSource[] };
  const kindMax = new Map<string, number>();
  const heightChecked: OverhangSource[] = [];
  let s = makeProbeStreamer(d);
  let warnings = 0;
  let sources = 0;
  let withData = 0;
  for (let i = 0; i < blocks.length; i++) {
    if (i % 64 === 0) { warnings += s.warnings(); s = makeProbeStreamer(d); }
    const k = blocks[i];
    const bx = (k >> 8) & 0xff, by = k & 0xff;
    if (!d.cellDb.getFileData((((bx << 24) | (by << 16)) | 0xffff) >>> 0)) continue;
    withData++;
    const src = probeBlock(d, s, bx, by);
    sources += src.length;
    const m = { outdoor: 0, interior: 0 };
    for (const o of src) {
      const g = groupOf(o.kind);
      if (o.height) heightChecked.push(o);
      m[g] = Math.max(m[g], o.overhang);
      kindMax.set(o.kind, Math.max(kindMax.get(o.kind) ?? 0, o.overhang));
      if (o.overhang > 0) {
        const top = tops[g];
        top.push(o);
        if (top.length > 400) { top.sort((a, b) => b.overhang - a.overhang); top.length = 100; }
      }
    }
    perBlock.push({ block: k, max: Math.max(m.outdoor, m.interior), outdoor: m.outdoor, interior: m.interior });
    if (i % 4096 === 0) console.error(`[probe] ${i}/${blocks.length} blocks, ${((Date.now() - t0) / 1000).toFixed(0)} s, rss ${(process.memoryUsage().rss / 2 ** 20).toFixed(0)} MB`);
  }
  warnings += s.warnings();
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const hex = (v: number, w: number) => `0x${(v >>> 0).toString(16).padStart(w, '0')}`;
  // One row per (block, object): the worst source of each.
  const offendersOf = (top: OverhangSource[]) => {
    top.sort((a, b) => b.overhang - a.overhang);
    const seen = new Set<string>();
    return top.filter(o => { const id = `${o.block}:${o.objId}`; if (seen.has(id)) return false; seen.add(id); return true; }).slice(0, 10)
      .map(o => ({ block: hex(o.block, 4), objId: o.objId === null ? null : hex(o.objId, 8), kind: o.kind, key: o.key, overhang: r2(o.overhang) }));
  };
  const stats = (vals: number[]) => {
    const all = [...vals].sort((a, b) => a - b);
    const over = all.filter(v => v > 0);
    return {
      overAllBlocks: { max: r2(all[all.length - 1] ?? 0), p99: r2(percentile(all, 99)), p95: r2(percentile(all, 95)) },
      blocksOver0: over.length,
      overOverhangingBlocks: { p99: r2(percentile(over, 99)), p95: r2(percentile(over, 95)), p50: r2(percentile(over, 50)) },
      blocksOver: Object.fromEntries([1, 2, 5, 10, 20, 50].map(t => [`${t}m`, all.filter(v => v > t).length])),
    };
  };
  const groundBlocks = new Map<number, { sources: number; maxOverhang: number }>();
  for (const o of heightChecked) {
    if (o.height!.verdict !== 'ground') continue;
    const g = groundBlocks.get(o.block) ?? { sources: 0, maxOverhang: 0 };
    g.sources++;
    g.maxOverhang = Math.max(g.maxOverhang, o.overhang);
    groundBlocks.set(o.block, g);
  }
  const listMode = args.includes('--emit-interior-list') ? 'emit' : args.includes('--check-interior-list') ? 'check' : null;
  if (listMode && (explicit.length > 0 || sampleN !== null)) {
    console.error('[probe] --emit-interior-list / --check-interior-list need the whole world (no block list, no --sample)');
    process.exit(2);
  }
  if (listMode === 'emit') { process.stdout.write(renderGroundInteriorList(groundBlocks)); process.exit(0); }
  if (listMode === 'check') {
    const want = renderGroundInteriorList(groundBlocks);
    const got = readFileSync(GROUND_INTERIOR_FILE, 'utf8').replace(/\r\n/g, '\n');
    if (got === want) { console.log(`[probe] ${GROUND_INTERIOR_FILE} matches (${groundBlocks.size} blocks)`); process.exit(0); }
    console.error(`[probe] ${GROUND_INTERIOR_FILE} differs from this run. Expected:\n${want}`);
    process.exit(1);
  }
  console.log(JSON.stringify({
    blocksRequested: blocks.length, blocksWithData: withData, sources, warnings, physicsFailures: d.failures(),
    seconds: Math.round((Date.now() - t0) / 1000), peakRssMB: Math.round(process.resourceUsage().maxRSS / 1024),
    outdoor: { ...stats(perBlock.map(b => b.outdoor)), top10: offendersOf(tops.outdoor) },
    interior: { ...stats(perBlock.map(b => b.interior)), top10: offendersOf(tops.interior) },
    interiorHeightCheck: (() => {
      const by = [...heightChecked].sort((a, b) => a.height!.localClearance - b.height!.localClearance);
      return {
        marginM: MARGIN_M,
        thresholdM: OVERHANG_ALLOWANCE_M,
        sourcesPastMarginItself: by.filter(o => o.overhang > MARGIN_M).length,
        groundPastMarginItself: by.filter(o => o.overhang > MARGIN_M && o.height!.verdict === 'ground').length,
        sourcesPastMargin: by.length,
        blocks: new Set(by.map(o => o.block)).size,
        clearanceUnder3m: by.filter(o => o.height!.clearance < 3).length,
        aboveLowestGround: by.filter(o => o.height!.clearance < 0).length,
        noTerrainNeighbour: by.filter(o => o.height!.intoBlocks === 0).length,
        localClearanceUnder3m: by.filter(o => o.height!.localClearance < 3).length,
        localAboveGround: by.filter(o => o.height!.localClearance < 0).length,
        localUnder3mBlocks: [...new Set(by.filter(o => o.height!.localClearance < 3).map(o => hex(o.block, 4)))],
        verdicts: Object.fromEntries((['buried', 'floating', 'ground'] as const).map(v => [v, by.filter(o => o.height!.verdict === v).length])),
        groundBlocks: Object.fromEntries([...new Set(by.filter(o => o.height!.verdict === 'ground').map(o => o.block))].map(b => [hex(b, 4), {
          sources: by.filter(o => o.block === b && o.height!.verdict === 'ground').length,
          maxOverhang: r2(Math.max(...by.filter(o => o.block === b && o.height!.verdict === 'ground').map(o => o.overhang))),
        }])),
        groundTop10: by.filter(o => o.height!.verdict === 'ground').sort((a, b) => b.overhang - a.overhang).slice(0, 10).map(o => ({
          block: hex(o.block, 4), key: o.key, kind: o.kind, objId: o.objId === null ? null : hex(o.objId, 8), overhang: r2(o.overhang),
          minZ: r2(o.height!.minZ), maxZ: r2(o.height!.maxZ), localTerrainMin: r2(o.height!.localTerrainMin), localTerrainMax: r2(o.height!.localTerrainMax),
        })),
        lowestClearance10: by.slice(0, 10).map(o => ({
          block: hex(o.block, 4), key: o.key, kind: o.kind, objId: o.objId === null ? null : hex(o.objId, 8), overhang: r2(o.overhang),
          maxZ: r2(o.height!.maxZ), terrainMin: r2(o.height!.terrainMin), clearance: r2(o.height!.clearance), intoBlocks: o.height!.intoBlocks,
          minZ: r2(o.height!.minZ), localTerrainMin: r2(o.height!.localTerrainMin), localTerrainMax: r2(o.height!.localTerrainMax),
          localClearance: r2(o.height!.localClearance), verdict: o.height!.verdict,
        })),
      };
    })(),
    all: stats(perBlock.map(b => b.max)),
    maxByKind: Object.fromEntries([...kindMax].map(([k, v]) => [k, r2(v)])),
  }, null, 2));
}
