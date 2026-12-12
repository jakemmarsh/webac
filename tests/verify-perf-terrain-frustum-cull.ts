/**
 * PERF.terrain-frustum-cull — the terrain pool meshes (base terrain, blend
 * and road overlays) are frustum-culled by three.js. Their bounding sphere
 * holds every vertex after every path that rebuilds the geometry, so a mesh
 * is rejected only when all of it lies outside one frustum plane.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { openDat, DAT_PATHS } from './_harness/dat.js';
import type { DatReader } from '@ac/dat-parser/DatReader.js';
import { RegionDesc } from '@ac/dat-parser/file-types/RegionDesc.js';
import { CellLandblock } from '@ac/dat-parser/file-types/CellLandblock.js';
import { BaseTerrainPool } from '@ac/renderer/terrain/BaseTerrainPool.js';
import { OverlayMergePool, type PooledOverlayBucket } from '@ac/renderer/terrain/OverlayMergePool.js';
import { LandblockMesh, type LandblockData } from '@ac/renderer/terrain/LandblockMesh.js';
import { TerrainRenderer } from '@ac/renderer/terrain/TerrainRenderer.js';
import { TerrainManager } from '@ac/renderer/terrain/TerrainManager.js';
import { mirrorCameraX } from '@ac/renderer/scene/WorldMirror.js';
import type { TextureManager } from '@ac/renderer/models/TextureManager.js';

const v = new THREE.Vector3();

/** The mesh's vertices in world space, through the matrix it is drawn with (no forced update). */
function worldVertices(mesh: THREE.Mesh): THREE.Vector3[] {
  const pos = mesh.geometry.getAttribute('position');
  const out: THREE.Vector3[] = [];
  for (let i = 0; i < pos.count; i++) out.push(new THREE.Vector3().fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld));
  return out;
}

/** The sphere three's frustum test uses for `mesh` holds every vertex. */
function expectBoundsHoldEveryVertex(mesh: THREE.Mesh): void {
  expect(mesh.frustumCulled).toBe(true);
  const sphere = mesh.geometry.boundingSphere;
  expect(sphere).not.toBeNull();
  const world = sphere!.clone().applyMatrix4(mesh.matrixWorld);
  let worst = 0;
  for (const p of worldVertices(mesh)) worst = Math.max(worst, p.distanceTo(world.center) - world.radius);
  expect(worst).toBeLessThanOrEqual(1e-3);
}

/** The game camera: mirrored projection (WorldMirror), at `eye` looking along a heading. */
function cameraAt(eye: THREE.Vector3, headingRad: number, pitchDown = 0.1): THREE.PerspectiveCamera {
  const cam = mirrorCameraX(new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 4000));
  cam.position.copy(eye);
  cam.lookAt(eye.x + Math.sin(headingRad) * 100, eye.y - pitchDown * 100, eye.z + Math.cos(headingRad) * 100);
  cam.updateMatrixWorld(true);
  return cam;
}

function frustumOf(cam: THREE.Camera): THREE.Frustum {
  return new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
}

/**
 * Both directions of the cull for one view: a mesh with a vertex inside the
 * frustum is drawn, and a rejected mesh has every vertex outside one plane
 * (so none of its triangles can reach the screen). Returns how many were rejected.
 */
function expectCullIsExact(meshes: THREE.Mesh[], frustum: THREE.Frustum): number {
  let culled = 0;
  for (const mesh of meshes) {
    const drawn = frustum.intersectsObject(mesh);
    const verts = worldVertices(mesh);
    if (verts.some(p => frustum.containsPoint(p))) expect(drawn).toBe(true);
    if (!drawn) {
      culled++;
      expect(frustum.planes.some(plane => verts.every(p => plane.distanceToPoint(p) < 0))).toBe(true);
    }
  }
  return culled;
}

function bumpy(id: number): LandblockData {
  const heights: number[] = [];
  for (let x = 0; x < 9; x++) for (let y = 0; y < 9; y++) heights.push((x * 37 + y * 11 + x * y * 5 + (id >>> 16)) % 97);
  return { heights, terrain: new Array(81).fill(1 << 2), landblockId: id };
}

describe('base terrain pool: bounds and frustum cull', () => {
  function rendererOver(cx: number, cy: number, r: number) {
    const blocks = new Map<number, LandblockMesh>();
    const fill = (x0: number, y0: number) => {
      const loaded: number[] = [], unloaded: number[] = [];
      const want = new Set<number>();
      for (let x = x0 - r; x <= x0 + r; x++) for (let y = y0 - r; y <= y0 + r; y++) want.add(TerrainManager.blockToFileId(x, y));
      for (const id of [...blocks.keys()]) if (!want.has(id)) { blocks.delete(id); unloaded.push(id); }
      for (const id of want) if (!blocks.has(id)) { blocks.set(id, new LandblockMesh(bumpy(id))); loaded.push(id); }
      return { loaded, unloaded };
    };
    const manager = {
      clear: () => {},
      getLoadedMeshes: () => blocks,
      getMesh: (id: number) => blocks.get(id),
      update: (wx: number, wz: number) => { const b = TerrainManager.worldToBlock(wx, wz); return fill(b.blockX, b.blockY); },
    } as unknown as TerrainManager;
    const scene = new THREE.Scene();
    const tr = new TerrainRenderer(scene, manager);
    tr.update(cx * 192 + 96, cy * 192 + 96);
    return { tr, scene };
  }

  it('the sphere holds every vertex (heights included) after the first build, a re-LOD, and a move that shifts the mesh origin', () => {
    const { tr } = rendererOver(0x40, 0x40, 3);
    const mesh = tr.baseTerrainPool.meshes[0];
    expectBoundsHoldEveryVertex(mesh);
    // Heights reach the sphere: the tallest vertex is inside it.
    const top = worldVertices(mesh).reduce((a, p) => Math.max(a, p.y), -Infinity);
    expect(top).toBeGreaterThan(0);

    tr.update(0x41 * 192 + 96, 0x40 * 192 + 96); // loads a column, unloads one, re-LODs the rest
    expect(tr.baseTerrainPool.meshes[0]).toBe(mesh);
    expectBoundsHoldEveryVertex(mesh);

    const before = mesh.position.clone();
    tr.update(0x48 * 192 + 96, 0x47 * 192 + 96); // a jump: every block replaced, origin moves
    expect(tr.baseTerrainPool.meshes[0].position.equals(before)).toBe(false);
    expectBoundsHoldEveryVertex(tr.baseTerrainPool.meshes[0]);
  });

  it('removing blocks shrinks the sphere to what is left', () => {
    const scene = new THREE.Scene();
    const pool = new BaseTerrainPool(scene);
    const tr = rendererOver(0x15, 0x10, 5).tr; // one renderer, so one material
    const idA = TerrainManager.blockToFileId(0x10, 0x10), idB = TerrainManager.blockToFileId(0x1a, 0x10);
    pool.addBlock(idA, tr.getMesh(idA)!);
    pool.addBlock(idB, tr.getMesh(idB)!);
    pool.flush();
    const mesh = pool.meshes[0];
    expectBoundsHoldEveryVertex(mesh);
    const wide = mesh.geometry.boundingSphere!.radius;
    pool.removeBlock(idA); pool.flush();
    expectBoundsHoldEveryVertex(mesh);
    expect(mesh.geometry.boundingSphere!.radius).toBeLessThan(wide / 2);
  });

  it('terrain in view is drawn; terrain wholly behind the camera is not', () => {
    const { tr } = rendererOver(0x40, 0x40, 1);
    const mesh = tr.baseTerrainPool.meshes[0];
    // Standing in the middle of the blocks: drawn at every heading.
    const mid = new THREE.Vector3(0x40 * 192 + 96, 120, 0x40 * 192 + 96);
    for (let h = 0; h < 8; h++) expect(frustumOf(cameraAt(mid, h * Math.PI / 4, 0.5)).intersectsObject(mesh)).toBe(true);
    // 1 km east of the blocks: drawn looking west at them, rejected looking east.
    const east = new THREE.Vector3(0x40 * 192 + 1500, 120, 0x40 * 192 + 96);
    expect(frustumOf(cameraAt(east, -Math.PI / 2)).intersectsObject(mesh)).toBe(true);
    expect(frustumOf(cameraAt(east, Math.PI / 2)).intersectsObject(mesh)).toBe(false);
    expect(expectCullIsExact([mesh], frustumOf(cameraAt(east, Math.PI / 2)))).toBe(1);
  });
});

describe('overlay merge pool: bounds and frustum cull', () => {
  const material = new THREE.MeshLambertMaterial({ transparent: true });

  /** One flat-ish quad at world (x, z), height y. */
  function bucket(x: number, y: number, z: number): Map<string, PooledOverlayBucket> {
    return new Map([['k', {
      verts: [x, y, z, x + 24, y + 3, z, x, y + 1, z + 24, x + 24, y + 7, z + 24],
      uvs: [0, 1, 1, 1, 0, 0, 1, 0], indices: [0, 1, 2, 2, 1, 3], quadCount: 1,
      material, layer: 0, rank: 0, name: 'blendmerge',
    }]]);
  }

  it('the sphere holds every vertex after the first build, an added block and a removed block', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.addBlock(1, bucket(32000, 40, 34000)); pool.flush();
    const mesh = pool.meshes[0];
    expectBoundsHoldEveryVertex(mesh);
    const small = mesh.geometry.boundingSphere!.radius;

    pool.addBlock(2, bucket(33500, 210, 34900)); pool.flush();
    expect(pool.meshes[0]).toBe(mesh);
    expectBoundsHoldEveryVertex(mesh);
    expect(mesh.geometry.boundingSphere!.radius).toBeGreaterThan(800);

    pool.removeBlock(2); pool.flush();
    expectBoundsHoldEveryVertex(mesh);
    expect(mesh.geometry.boundingSphere!.radius).toBeCloseTo(small, 3);
  });

  it('an overlay in view is drawn; one wholly behind the camera is not', () => {
    const pool = new OverlayMergePool(new THREE.Scene());
    pool.addBlock(1, bucket(32000, 40, 34000)); pool.flush();
    const mesh = pool.meshes[0];
    const eye = new THREE.Vector3(32012, 45, 33900); // 100 m south of the quad
    expect(frustumOf(cameraAt(eye, 0)).intersectsObject(mesh)).toBe(true);
    expect(frustumOf(cameraAt(eye, Math.PI)).intersectsObject(mesh)).toBe(false);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('real landscape (Holtburg): every pool mesh, every heading', () => {
  const stubTextures = {
    getTexture: () => { const t = new THREE.DataTexture(new Uint8Array([0, 0, 0, 128]), 1, 1, THREE.RGBAFormat); t.needsUpdate = true; return t; },
    getRGBA: () => ({ data: new Uint8Array([0, 0, 0, 128]), width: 1, height: 1 }),
  } as unknown as TextureManager;
  let tr: TerrainRenderer;
  let scene: THREE.Scene;
  const BX = 0xa9, BY = 0xb4;

  beforeAll(() => {
    const region = new RegionDesc(openDat(DAT_PATHS.portal).getReader(0x13000000));
    const tm = new TerrainManager({ loadRadius: 8, landHeightTable: region.landDefs.landHeightTable });
    tm.init(openDat(DAT_PATHS.cell), { read: (r: DatReader) => CellLandblock.read(r) });
    scene = new THREE.Scene();
    tr = new TerrainRenderer(scene, tm);
    const texMerge = region.terrainInfo.landSurfaces.texMerge!;
    tr.buildTerrainMaterials(texMerge.terrainDesc, stubTextures, texMerge.baseTexSize);
    tr.buildTerrainBlendOverlays(texMerge, stubTextures);
    tr.buildRoadOverlays(texMerge, stubTextures);
    tr.update(BX * 192 + 96, BY * 192 + 96);
  });

  const poolMeshes = () => [...tr.baseTerrainPool.meshes, ...tr.overlayMergePool.meshes];

  it('every pool mesh in the scene is frustum-culled with bounds that hold every vertex, before and after crossing a block', () => {
    expect(poolMeshes().length).toBeGreaterThan(100);
    expect(scene.children.filter(c => (c as THREE.Mesh).isMesh).sort((a, b) => a.id - b.id)).toEqual(poolMeshes().sort((a, b) => a.id - b.id));
    for (const m of poolMeshes()) expectBoundsHoldEveryVertex(m);
    tr.update((BX + 1) * 192 + 96, BY * 192 + 96);
    for (const m of poolMeshes()) expectBoundsHoldEveryVertex(m);
    tr.update(BX * 192 + 96, BY * 192 + 96);
    for (const m of poolMeshes()) expectBoundsHoldEveryVertex(m);
  });

  it('at eight headings nothing with a vertex in view is rejected, every rejected mesh is wholly outside one plane, and the cull rejects draws', () => {
    const lb = tr.getMesh(TerrainManager.blockToFileId(BX, BY))!;
    const ground = worldVerticesOfBlock(lb).reduce((a, p) => Math.max(a, p.y), -Infinity);
    const eye = new THREE.Vector3(BX * 192 + 96, ground + 3, BY * 192 + 96);
    let culled = 0;
    for (let h = 0; h < 8; h++) culled += expectCullIsExact(poolMeshes(), frustumOf(cameraAt(eye, h * Math.PI / 4)));
    // Measured 2026-12-12: 24-69 of 156 per heading (mean 48).
    expect(culled / 8).toBeGreaterThan(20);
  });

  function worldVerticesOfBlock(block: THREE.Mesh): THREE.Vector3[] {
    const pos = block.geometry.getAttribute('position');
    const out: THREE.Vector3[] = [];
    for (let i = 0; i < pos.count; i++) out.push(v.fromBufferAttribute(pos, i).clone().add(block.position));
    return out;
  }
});
