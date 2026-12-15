/**
 * A landblock's buildings as the outdoor cell rule sees them (gates, flood
 * data, cell meshes, shells, terrain), built from real DATs the way
 * LandblockObjectStreamer builds them, plus a whole-image sweep: at each
 * pose the old rule's drawn set is rasterised (tests/_harness/soft-raster.ts)
 * and no cell the narrowing hid may own a pixel of it.
 */
import { resolve } from 'node:path';
import * as THREE from 'three';
import { DatReader } from '../../packages/dat-parser/src/DatReader.js';
import { LandblockInfo } from '../../packages/dat-parser/src/file-types/LandblockInfo.js';
import { buildGateFlood, cameraGateView, cellReachBox, PortalViewNarrowing, type CellPortalView } from '../../packages/renderer/src/scene/IndoorView.js';
import {
  applySurfaceCellVisibility, buildBuildingGates, gateOpen,
  type BuildingGate, type SurfaceCellBlock, type SurfaceView,
} from '../../packages/renderer/src/world/buildingCells.js';
import { registerCellLights, resolveBuildingGatePolys } from '../../packages/renderer/src/world/LandblockObjectStreamer.js';
import { bakeObject, SoftRaster, type RasterObject } from './soft-raster.js';

const REPO = resolve(__dirname, '../..');

export interface SceneBuilding { model: number; centre: THREE.Vector3; cells: Set<number>; gates: BuildingGate[] }

export interface BuildingScene {
  blockId: number;
  prefix: number;
  block: SurfaceCellBlock<THREE.Object3D>;
  registry: Map<number, SurfaceCellBlock<THREE.Object3D>>;
  gates: BuildingGate[];
  buildings: SceneBuilding[];
  shells: RasterObject[];
  cells: Map<number, RasterObject>;
  terrain: RasterObject;
  /** Each gate's punch polygons (the ones retail's DrawPortalPolyInternal draws), three world coordinates. */
  punch: Map<BuildingGate, THREE.Vector3[][]>;
}

export interface SceneLoader {
  /** `shellLevel`: the degrade level every shell is drawn at (0 = the full model; a level a shell lacks falls back to its last). */
  load(blockId: number, shellLevel?: number): BuildingScene;
}

const TERRAIN_ID = -3;
const SHELL_ID = -2;

export async function openSceneLoader(portal: string, cell: string, ac1999 = false): Promise<SceneLoader> {
  const { DatDatabase } = await import('../../packages/dat-parser/src/DatDatabase.js');
  const { FileDatBytes } = await import('../../packages/dat-parser/src/node/FileDatBytes.js');
  const { ac1999CellOverlay, ac1999PortalOverlay } = await import('../../packages/dat-parser/src/era1999/Ac1999Overlay.js');
  const { TextureManager } = await import('../../packages/renderer/src/models/TextureManager.js');
  const { MaterialFactory } = await import('../../packages/renderer/src/models/MaterialFactory.js');
  const { ModelRenderer } = await import('../../packages/renderer/src/models/ModelRenderer.js');
  const { SetupModelRenderer } = await import('../../packages/renderer/src/models/SetupModelRenderer.js');
  const { EnvCellRenderer } = await import('../../packages/renderer/src/world/EnvCellRenderer.js');
  const { DegradeLod } = await import('../../packages/renderer/src/models/DegradeLod.js');
  const { CellLandblock } = await import('../../packages/dat-parser/src/file-types/CellLandblock.js');
  const { RegionDesc } = await import('../../packages/dat-parser/src/file-types/RegionDesc.js');
  const { LandblockMesh } = await import('../../packages/renderer/src/terrain/LandblockMesh.js');
  const portalDb = new DatDatabase(new FileDatBytes(resolve(REPO, portal)));
  const cellDb = new DatDatabase(new FileDatBytes(resolve(REPO, cell)));
  if (ac1999) { portalDb.setOverlay(ac1999PortalOverlay()); cellDb.setOverlay(ac1999CellOverlay()); }
  const mf = new MaterialFactory(portalDb, new TextureManager(portalDb));
  const mr = new ModelRenderer(portalDb, mf);
  const sr = new SetupModelRenderer(portalDb, mr);
  const env = new EnvCellRenderer(portalDb, cellDb, mf, sr, mr);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const degradeLod = new (DegradeLod as any)(portalDb);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const region: any = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
  const landHeightTable = region.landDefs?.landHeightTable ?? region.landHeightTable;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const deps = { setupModels: sr, models: mr, warn: { warn: () => {} }, degradeLod, envCells: env } as any;

  return {
    load(blockId: number, shellLevel = 0): BuildingScene {
      const prefix = (blockId << 16) >>> 0;
      const info = new LandblockInfo(new DatReader(cellDb.getFileData((prefix | 0xfffe) >>> 0)!));
      const offX = ((blockId >> 8) & 0xff) * 192, offY = (blockId & 0xff) * 192;
      // The terrain of the 5 x 5 landblocks round it (far viewpoints stand on it), either side solid.
      const land = new THREE.Group();
      const landMat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
      const bx = (blockId >> 8) & 0xff, by = blockId & 0xff;
      for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) {
        const x = bx + dx, y = by + dy;
        if (x < 0 || x > 0xff || y < 0 || y > 0xff) continue;
        const id = (((x << 24) | (y << 16) | 0xffff) >>> 0);
        const data = cellDb.getFileData(id);
        if (!data) continue;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const lb: any = (CellLandblock as any).read(new DatReader(data));
        const lm = new LandblockMesh({ heights: lb.heights, terrain: lb.terrain, landHeightTable, landblockId: id });
        const tg = new THREE.BufferGeometry();
        tg.setAttribute('position', new THREE.BufferAttribute(lm.geometry.positions, 3));
        tg.setIndex(new THREE.BufferAttribute(lm.geometry.indices, 1));
        const terrainMesh = new THREE.Mesh(tg, landMat);
        terrainMesh.position.set(x * 192, 0, y * 192);
        land.add(terrainMesh);
      }
      const terrain = bakeObject(land, TERRAIN_ID);
      const gates: BuildingGate[] = [];
      const shells: RasterObject[] = [];
      const buildings: SceneBuilding[] = [];
      const cache = new Map<number, CellPortalView[] | null>();
      const punch = new Map<BuildingGate, THREE.Vector3[][]>();
      const punchOrder: THREE.Vector3[][][] = [];
      for (const b of info.buildings) {
        const levels: number[] = (degradeLod.chainFor(b.modelId)?.levelIds ?? []).filter((id: number) => id !== 0);
        const shellId = shellLevel > 0 && levels.length ? levels[Math.min(shellLevel, levels.length - 1)] : b.modelId;
        const shell = ((shellId >> 24) & 0xff) === 0x02 ? sr.createSetupMesh(shellId, undefined, true) : mr.createMesh(shellId, undefined, undefined, true);
        if (shell) {
          shell.position.set(offX + b.frame.origin.x, b.frame.origin.z, offY + b.frame.origin.y);
          shell.quaternion.set(-b.frame.orientation.x, -b.frame.orientation.z, -b.frame.orientation.y, b.frame.orientation.w);
          shells.push(bakeObject(shell, SHELL_ID));
        }
        const { gatePolys, punchPolys } = resolveBuildingGatePolys(b, offX, offY, deps);
        const gs = buildBuildingGates(b.portals, gatePolys, info.numCells, (portalIndex) => {
          punchOrder.push((punchPolys.get(portalIndex) ?? []).map((poly) => poly.map((v) => new THREE.Vector3(v.x, v.z, v.y))));
          return null;
        });
        for (const g of gs) punch.set(g, punchOrder.shift() ?? []);
        punchOrder.length = 0;
        SCENE_HOOKS.floodBuilding(gs, b, prefix, offX, offY, deps, cache);
        gates.push(...gs);
        if (gs.length) {
          buildings.push({
            model: b.modelId, gates: gs, cells: new Set(gs.flatMap((g) => g.cells)),
            centre: new THREE.Vector3(offX + b.frame.origin.x, b.frame.origin.z + 2, offY + b.frame.origin.y),
          });
        }
      }
      const meshes = new Map<number, THREE.Object3D>();
      const cells = new Map<number, RasterObject>();
      const reach = new Map<number, Float64Array>();
      const stabSet = new Set<number>();
      for (const g of gates) for (const c of g.cells) stabSet.add(c);
      for (const c of stabSet) {
        const m = env.createCellMesh((prefix | c) >>> 0);
        if (!m) continue;
        m.updateMatrixWorld(true);
        meshes.set(c, m);
        reach.set(c, cellReachBox(m)); // as LandblockObjectStreamer.buildCellMesh registers it
        cells.set(c, bakeObject(m, c));
      }
      const block: SurfaceCellBlock<THREE.Object3D> = { meshes, stabSet, gates, reach };
      for (const [c, m] of meshes) registerCellLights(block, c, m); // as buildCellMesh does
      return { blockId, prefix, block, registry: new Map([[blockId, block]]), gates, buildings, shells, cells, terrain, punch };
    },
  };
}

/** How each building's gates get their flood data; the streamer's call, swappable while the rule is being worked on. */
export const SCENE_HOOKS = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  floodBuilding(gs: BuildingGate[], _building: any, prefix: number, _offX: number, _offY: number, deps: any, cache: Map<number, CellPortalView[] | null>): void {
    for (const g of gs) g.flood = buildGateFlood(g, prefix, (id) => deps.envCells.getCellCollisionData(id), cache);
  },
};

export interface ImageSweepCounts {
  poses: number;
  /** Cells drawn, summed over the poses: the old rule's and the narrowed rule's. */
  oldCells: number; newCells: number;
  /** Cells the narrowed rule drew that the old one did not (must be 0). */
  extra: number;
  /** (pose, cell) pairs where a cell the narrowing hid owns a pixel of the old rule's image. */
  leaks: number;
  /** (pose, light) pairs: lights under the cells, and those three would collect under one rule and not the other (must be 0). */
  lights: number; lightDiff: number;
  leakCells: Map<number, { poses: number; maxPx: number; example: string; eye?: THREE.Vector3; pixel?: number; cam?: THREE.PerspectiveCamera }>;
}

export function newImageSweepCounts(): ImageSweepCounts {
  return { poses: 0, oldCells: 0, newCells: 0, extra: 0, leaks: 0, lights: 0, lightDiff: 0, leakCells: new Map() };
}

const view: SurfaceView = { viewpoints: [{ x: 0, y: 0, z: 0 }], frustum: Array.from({ length: 6 }, () => ({ nx: 0, ny: 0, nz: 0, d: 0 })) };

/** One pose: both rules, then the old rule's image; a hidden cell owning a pixel is a leak. */
export function sweepPose(scene: BuildingScene, cam: THREE.PerspectiveCamera, raster: SoftRaster, narrow: PortalViewNarrowing, counts: ImageSweepCounts, label: string): void {
  const meshes = scene.block.meshes;
  cameraGateView(cam, view);
  view.narrow = narrow.setCamera(cam);
  applySurfaceCellVisibility(scene.registry, -1, new Set(), view);
  const on = new Set<number>();
  for (const [c, m] of meshes) if (m.visible) on.add(c);
  view.narrow = undefined;
  applySurfaceCellVisibility(scene.registry, -1, new Set(), view);
  const off: number[] = [];
  for (const [c, m] of meshes) if (m.visible) off.push(c);
  counts.poses++;
  counts.oldCells += off.length;
  counts.newCells += on.size;
  const offSet = new Set(off);
  for (const c of on) if (!offSet.has(c)) counts.extra++;
  // A light is collected when every node above it is visible: the same lights under both rules.
  for (const [c, m] of meshes) {
    m.traverse((o) => {
      if (!(o as THREE.Light).isLight) return;
      counts.lights++;
      if (on.has(c) !== offSet.has(c)) counts.lightDiff++;
    });
  }
  const hidden = off.filter((c) => !on.has(c));
  if (hidden.length === 0) return;
  raster.begin(cam);
  raster.draw(scene.terrain);
  // The portal punch takes the terrain off an open gate's polygon (world/PortalPunch.ts).
  for (const g of scene.gates) if (gateOpen(g, view)) for (const poly of scene.punch.get(g) ?? []) raster.erase(poly, TERRAIN_ID);
  for (const s of scene.shells) raster.draw(s);
  for (const c of off) raster.draw(scene.cells.get(c)!);
  const px = new Map<number, number>();
  const first = new Map<number, number>();
  const ids = raster.ids;
  for (let i = 0; i < ids.length; i++) { const id = ids[i]; if (id >= 0 && !on.has(id)) { px.set(id, (px.get(id) ?? 0) + 1); if (!first.has(id)) first.set(id, i); } }
  for (const c of hidden) { const n = raster.passing(scene.cells.get(c)!); if (n) px.set(c, (px.get(c) ?? 0) + n); }
  for (const [c, n] of px) {
    counts.leaks++;
    const L = counts.leakCells.get(c) ?? { poses: 0, maxPx: 0, example: '' };
    L.poses++;
    if (n > L.maxPx) { L.maxPx = n; L.example = label; L.pixel = first.get(c); L.cam = cam; }
    counts.leakCells.set(c, L);
  }
}

/** The live check's camera: 1568 x 775, 46.8 degrees vertical. */
export function liveCamera(eye: THREE.Vector3, target: THREE.Vector3): THREE.PerspectiveCamera {
  const cam = new THREE.PerspectiveCamera(46.8, 1568 / 775, 0.1, 5000);
  cam.position.copy(eye);
  cam.lookAt(target);
  cam.updateMatrixWorld(true);
  return cam;
}

/** The terrain's height under (x, z), three world coordinates; null off the loaded terrain. */
export function terrainHeight(scene: BuildingScene, x: number, z: number): number | null {
  const t = scene.terrain.solidDouble;
  for (let i = 0; i < t.length; i += 9) {
    const ax = t[i], az = t[i + 2], bx = t[i + 3], bz = t[i + 5], cx = t[i + 6], cz = t[i + 8];
    const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
    if (d === 0) continue;
    const u = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d;
    const v = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d;
    if (u < 0 || v < 0 || u + v > 1) continue;
    return u * t[i + 1] + v * t[i + 4] + (1 - u - v) * t[i + 7];
  }
  return null;
}

/** Whether the eye is inside (or within half a metre of) the box of any gate cell. */
export function eyeAmongCells(scene: BuildingScene, eye: THREE.Vector3): boolean {
  for (const g of scene.gates) {
    for (const b of g.flood?.boxes.values() ?? []) {
      if (eye.x > b[0] - 0.5 && eye.x < b[3] + 0.5 && eye.y > b[1] - 0.5 && eye.y < b[4] + 0.5 && eye.z > b[2] - 0.5 && eye.z < b[5] + 0.5) return true;
    }
  }
  return false;
}

/** Every surface a ray crosses, nearest first: which object, how far, and whether it faces the ray's origin. */
export function rayCrossings(scene: BuildingScene, o: THREE.Vector3, d: THREE.Vector3): { id: number; t: number; front: boolean; kind: string; at: THREE.Vector3 }[] {
  const out: { id: number; t: number; front: boolean; kind: string; at: THREE.Vector3 }[] = [];
  const objs = [scene.terrain, ...scene.shells, ...scene.cells.values()];
  for (const ob of objs) for (const [kind, t] of [['solid', ob.solid], ['double', ob.solidDouble], ['soft', ob.soft]] as const) {
    for (let i = 0; i < t.length; i += 9) {
      const ax = t[i], ay = t[i + 1], az = t[i + 2];
      const e1x = t[i + 3] - ax, e1y = t[i + 4] - ay, e1z = t[i + 5] - az;
      const e2x = t[i + 6] - ax, e2y = t[i + 7] - ay, e2z = t[i + 8] - az;
      const px = d.y * e2z - d.z * e2y, py = d.z * e2x - d.x * e2z, pz = d.x * e2y - d.y * e2x;
      const det = e1x * px + e1y * py + e1z * pz;
      if (Math.abs(det) < 1e-12) continue;
      const inv = 1 / det;
      const tx = o.x - ax, ty = o.y - ay, tz = o.z - az;
      const u = (tx * px + ty * py + tz * pz) * inv;
      if (u < 0 || u > 1) continue;
      const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
      const v = (d.x * qx + d.y * qy + d.z * qz) * inv;
      if (v < 0 || u + v > 1) continue;
      const tt = (e2x * qx + e2y * qy + e2z * qz) * inv;
      if (tt <= 0) continue;
      out.push({ id: ob.id, t: tt, front: det > 0, kind, at: o.clone().addScaledVector(d, tt) });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Rings round every building of the block: near and far, low and raised, the building centred and off to a side. */
export function sweepScene(scene: BuildingScene, raster: SoftRaster, counts: ImageSweepCounts, distances: readonly number[] = [12, 30, 60, 100, 150, 240]): void {
  const narrow = new PortalViewNarrowing();
  const target = new THREE.Vector3();
  for (const bld of scene.buildings) {
    for (const dist of distances) for (let az = 0; az < 8; az++) for (const up of [2, 9]) {
      const a = (az + (dist % 7) / 7) * Math.PI / 4;
      const eye = new THREE.Vector3(bld.centre.x + Math.cos(a) * dist, 0, bld.centre.z + Math.sin(a) * dist);
      // A viewer stands on the ground.
      const ground = terrainHeight(scene, eye.x, eye.z);
      if (ground === null) continue;
      eye.y = ground + up;
      if (eyeAmongCells(scene, eye)) continue; // main.ts narrows only with the camera outdoors
      // looking at it, and with it toward a screen edge
      const side = (az % 2 === 0 ? 0.3 : -0.3) * dist * (up === 2 ? 1 : 0);
      target.set(bld.centre.x - Math.sin(a) * side, bld.centre.y, bld.centre.z + Math.cos(a) * side);
      sweepPose(scene, liveCamera(eye, target), raster, narrow, counts, `building 0x${bld.model.toString(16)} dist ${dist} az ${az} up ${up}`);
    }
  }
}
