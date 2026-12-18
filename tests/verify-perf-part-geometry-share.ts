/**
 * PERF.part-geometry-share — ModelRenderer hands one cached BufferGeometry
 * per (GfxObj, surface batch) to every mesh drawing it; the cache owns it.
 * 135 creatures were 3,119 geometries of 77 distinct by content
 * (tools/probe-crowd-perf.ts SHARE_CEILING, 2026-12-12).
 *
 * Driven through the real ModelRenderer / SetupModelRenderer / DegradeLod /
 * disposeObjectTree / SceneryInstancer with hand-built GfxObjs.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import { DegradeLod } from '../packages/renderer/src/models/DegradeLod.js';
import { disposeObjectTree, isSharedGeometry } from '../packages/renderer/src/models/MaterialOwnership.js';
import { collectLiveResources } from '../packages/renderer/src/models/ResourceSweep.js';
import { SceneryInstancer } from '../packages/renderer/src/terrain/SceneryInstancer.js';
import { TerrainRenderer } from '../packages/renderer/src/terrain/TerrainRenderer.js';
import { DRAWING_SPHERE_KEY } from '../packages/renderer/src/models/RetailLighting.js';
import { Surface } from '../packages/dat-parser/src/file-types/Surface.js';
import type { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';

const GFX_A = 0x01000a01;
const GFX_B = 0x01000b02;
const GFX_LOD = 0x01000a02;
const SURF_TEX = 0x08000001;
const SURF_SOLID = 0x080006fd;

/** Two quads on two surfaces; `shift` moves the vertices so two GfxObjs differ by content. */
function fakeGfxObj(shift: number) {
  const vertices = new Map<number, unknown>();
  [[0, 0], [1, 0], [1, 1], [0, 1], [2, 0], [3, 0], [3, 1], [2, 1]].forEach(([x, y], i) =>
    vertices.set(i, { origin: { x: x + shift, y, z: 0 }, normal: { x: 0, y: 0, z: 1 }, uvs: [{ u: 0, v: 0 }] }));
  const a = { vertexIndices: [0, 1, 2, 3], posUVIndices: [0, 0, 0, 0], negUVIndices: [], posSurface: 0, negSurface: -1, sidesType: 0, stippling: 0 };
  const b = { vertexIndices: [4, 5, 6, 7], posUVIndices: [], negUVIndices: [], posSurface: 1, negSurface: -1, sidesType: 0, stippling: 4 };
  return {
    surfaces: [SURF_TEX, SURF_SOLID], vertexArray: { vertices }, polygons: [a, b], polygonMap: new Map(), physicsPolygons: new Map(),
    drawingBSP: { rootNode: { sphere: { origin: { x: 1 + shift, y: 2, z: 3 }, radius: 4 } } },
  };
}

/** A real ModelRenderer over hand-built GfxObjs; every getMaterial call makes a new material (as an override would). */
function renderer(): { models: ModelRenderer; loads: number[] } {
  const types = new Map<number, number>([[SURF_TEX, 0x2], [SURF_SOLID, 0x1]]);
  const factory = {
    getSurface: (id: number) => { const s = new Surface(); s.type = types.get(id) ?? 0x2; return s; },
    getMaterial: () => new THREE.MeshBasicMaterial(),
    beginObjectBuild: () => undefined,
    endObjectBuild: () => undefined,
  } as unknown as MaterialFactory;
  const models = new ModelRenderer({ getFileData: () => null } as unknown as DatDatabase, factory);
  const gfx = new Map<number, unknown>([[GFX_A, fakeGfxObj(0)], [GFX_B, fakeGfxObj(10)], [GFX_LOD, fakeGfxObj(20)]]);
  const loads: number[] = [];
  models.loadGfxObj = (id: number) => { loads.push(id); return (gfx.get(id) ?? null) as never; };
  return { models, loads };
}

const geometriesOf = (g: THREE.Object3D | null): THREE.BufferGeometry[] => {
  const out: THREE.BufferGeometry[] = [];
  g?.traverse((o) => { if ((o as THREE.Mesh).isMesh) out.push((o as THREE.Mesh).geometry); });
  return out;
};
const bySurface = (g: THREE.Group, surfaceId: number): THREE.Mesh =>
  g.children.find((c) => c.userData.surfaceId === surfaceId) as THREE.Mesh;
const watchDispose = (g: THREE.BufferGeometry): { disposed: number } => {
  const rec = { disposed: 0 };
  g.addEventListener('dispose', () => { rec.disposed++; });
  return rec;
};

describe('PERF.part-geometry-share: same content, same geometry', () => {
  it('two builds of one GfxObj share each batch geometry; the materials stay per call', () => {
    const { models, loads } = renderer();
    const a = models.createMesh(GFX_A)!;
    const b = models.createMesh(GFX_A, new Map([[1, 2]]), [0xff00ff])!;
    expect(a.children.length).toBe(2);
    expect(bySurface(b, SURF_TEX).geometry).toBe(bySurface(a, SURF_TEX).geometry);
    expect(bySurface(b, SURF_SOLID).geometry).toBe(bySurface(a, SURF_SOLID).geometry);
    expect(bySurface(b, SURF_TEX).material).not.toBe(bySurface(a, SURF_TEX).material);
    expect(geometriesOf(a).every(isSharedGeometry)).toBe(true);
    expect(models.sharedGeometryCount).toBe(2);
    // The second build parsed nothing: the batches are cached with their geometries.
    expect(loads.filter((id) => id === GFX_A).length).toBeLessThanOrEqual(2);
    const before = loads.length;
    models.createMesh(GFX_A);
    expect(loads.length).toBe(before);
  });

  it('the two batches of one GfxObj, and two GfxObjs, do not share', () => {
    const { models } = renderer();
    const a = models.createMesh(GFX_A)!;
    const b = models.createMesh(GFX_B)!;
    const all = [...geometriesOf(a), ...geometriesOf(b)];
    expect(new Set(all).size).toBe(4);
    // Each batch draws its own triangles, and each GfxObj its own vertices and drawing sphere.
    expect(bySurface(a, SURF_TEX).geometry.index!.count).toBe(6);
    expect(Array.from(bySurface(a, SURF_TEX).geometry.index!.array)).not.toEqual(Array.from(bySurface(a, SURF_SOLID).geometry.index!.array));
    expect(bySurface(a, SURF_TEX).geometry.attributes.position.array).not.toBe(bySurface(b, SURF_TEX).geometry.attributes.position.array);
    expect(bySurface(a, SURF_TEX).geometry.userData[DRAWING_SPHERE_KEY]).toEqual([1, 3, 2, 4]);
    expect(bySurface(b, SURF_TEX).geometry.userData[DRAWING_SPHERE_KEY]).toEqual([11, 3, 2, 4]);
  });

  it('the building pass draws fewer batches from the same geometries', () => {
    const { models } = renderer();
    const object = models.createMesh(GFX_A)!;
    const building = models.createMesh(GFX_A, undefined, undefined, true)!;
    expect(building.children.map((c) => c.userData.surfaceId)).toEqual([SURF_TEX]);
    expect(bySurface(building, SURF_TEX).geometry).toBe(bySurface(object, SURF_TEX).geometry);
  });

  it('what a mesh gets is what the old per-mesh build made: attributes, index, renderOrder', () => {
    const { models } = renderer();
    const m = bySurface(models.createMesh(GFX_A)!, SURF_TEX);
    expect(Object.keys(m.geometry.attributes).sort()).toEqual(['normal', 'position', 'uv']);
    expect(m.geometry.attributes.position.count).toBe(8);
    expect(m.geometry.index!.array).toBeInstanceOf(Uint16Array);
    expect(m.renderOrder).toBe(0);
  });

  it('a setup built twice shares every part geometry, degrade levels included', () => {
    const { models } = renderer();
    const setups = new SetupModelRenderer({ getFileData: () => null } as unknown as DatDatabase, models);
    const frame = { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } };
    setups.loadSetupModel = () => ({
      parts: [GFX_A, GFX_B], parentIndex: [], defaultScale: [],
      placementFrames: new Map([[0, { frames: [frame, frame], hooks: [] }]]),
    }) as never;
    const lod = new DegradeLod(null);
    lod.setChain(GFX_A, {
      infoId: 0x11000001, levelIds: [GFX_A, GFX_LOD],
      degrades: [{ gfxObjId: GFX_A, degradeMode: 1, minDist: 0, idealDist: 10, maxDist: 20 }, { gfxObjId: GFX_LOD, degradeMode: 1, minDist: 0, idealDist: 1e9, maxDist: 1e9 }],
      sortCenter: new THREE.Vector3(),
    } as never);
    lod.setChain(GFX_B, null);
    lod.setChain(GFX_LOD, null);
    setups.setDegradeLod(lod);
    const scene = new THREE.Scene();
    const one = setups.createSetupMesh(0x02000001)!;
    const two = setups.createSetupMesh(0x02000001)!;
    two.position.set(5, 0, 0);
    scene.add(one, two);
    expect(geometriesOf(two)).toEqual(geometriesOf(one));
    // Far away: GFX_A's parts swap to the level GfxObj, built per object but from one cached geometry set.
    scene.updateMatrixWorld(true);
    lod.updateParts(new THREE.Vector3(0, 0, 500), scene);
    const lodGeo = (root: THREE.Object3D) => geometriesOf(root.getObjectByName('lod_1') ?? null);
    expect(lodGeo(one).length).toBe(2);
    expect(lodGeo(two)).toEqual(lodGeo(one));
    expect(lodGeo(one)[0]).not.toBe(geometriesOf(one)[0]);
  });
});

describe('PERF.part-geometry-share: ownership', () => {
  it('disposing one object leaves the geometry another still draws; the sweep frees it when the last goes', () => {
    const { models } = renderer();
    const scene = new THREE.Scene();
    const a = models.createMesh(GFX_A)!;
    const b = models.createMesh(GFX_A)!;
    const other = models.createMesh(GFX_B)!;
    scene.add(a, b, other);
    const geos = geometriesOf(a);
    const watched = geos.map(watchDispose);

    scene.remove(a);
    disposeObjectTree(a);
    expect(watched.every((w) => w.disposed === 0)).toBe(true);
    expect(models.sweepGeometries(collectLiveResources([scene]).geometries)).toBe(0);
    expect(watched.every((w) => w.disposed === 0)).toBe(true);
    expect(geometriesOf(b)).toEqual(geos);

    scene.remove(b);
    disposeObjectTree(b);
    expect(watched.every((w) => w.disposed === 0)).toBe(true); // cache-owned until the sweep
    expect(models.sweepGeometries(collectLiveResources([scene]).geometries)).toBe(2);
    expect(watched.map((w) => w.disposed)).toEqual([1, 1]);
    expect(geos.some(isSharedGeometry)).toBe(false);
    expect(models.sharedGeometryCount).toBe(2); // GFX_B's, still drawn
    expect(geometriesOf(other).every(isSharedGeometry)).toBe(true);

    // The next build makes new geometries: never one the sweep disposed.
    const again = models.createMesh(GFX_A)!;
    expect(geometriesOf(again).some((g) => geos.includes(g))).toBe(false);
    expect(geometriesOf(again).every(isSharedGeometry)).toBe(true);
  });

  it('a mesh outside the swept roots keeps drawing a swept geometry and frees it with its own teardown', () => {
    const { models } = renderer();
    const scene = new THREE.Scene();
    const paperdoll = models.createMesh(GFX_A)!; // never added to the world scene
    const geos = geometriesOf(paperdoll);
    expect(models.sweepGeometries(collectLiveResources([scene]).geometries)).toBe(2);
    const watched = geos.map(watchDispose);
    expect(geometriesOf(paperdoll)).toEqual(geos);
    expect(geos[0].attributes.position.count).toBe(8); // CPU data intact: three re-uploads on the next draw
    disposeObjectTree(paperdoll);
    expect(watched.map((w) => w.disposed)).toEqual([1, 1]); // owned now: no leak
  });

  it('a geometry disposed by a path that does not know the rule ends the sharing for its GfxObj', () => {
    const { models } = renderer();
    const a = models.createMesh(GFX_A)!;
    const geos = geometriesOf(a);
    geos[0].dispose();
    expect(geos.some(isSharedGeometry)).toBe(false);
    expect(models.sharedGeometryCount).toBe(0);
    const b = models.createMesh(GFX_A)!;
    expect(geometriesOf(b).some((g) => geos.includes(g))).toBe(false);
    // The old holder owns what it holds; the new entry is untouched by its teardown.
    const watched = geometriesOf(b).map(watchDispose);
    disposeObjectTree(a);
    expect(watched.every((w) => w.disposed === 0)).toBe(true);
    expect(geometriesOf(b).every(isSharedGeometry)).toBe(true);
  });

  it('a landblock attachment and an owned geometry: only the owned one is disposed', () => {
    const { models } = renderer();
    const shared = bySurface(models.createMesh(GFX_A)!, SURF_TEX);
    const sharedWatch = watchDispose(shared.geometry);
    TerrainRenderer.disposeAttachment(shared);
    expect(sharedWatch.disposed).toBe(0);
    const own = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    const ownWatch = watchDispose(own.geometry);
    TerrainRenderer.disposeAttachment(own);
    disposeObjectTree(new THREE.Mesh(own.geometry, own.material));
    expect(ownWatch.disposed).toBe(2);
  });

  it('clear() hands the geometries to their holders', () => {
    const { models } = renderer();
    const a = models.createMesh(GFX_A)!;
    const watched = geometriesOf(a).map(watchDispose);
    models.clear();
    expect(models.sharedGeometryCount).toBe(0);
    expect(watched.every((w) => w.disposed === 0)).toBe(true);
    disposeObjectTree(a);
    expect(watched.map((w) => w.disposed)).toEqual([1, 1]);
  });

  it('the instancers and server objects draw the same geometry; an instancer sweep keeps one a mesh still draws', () => {
    const { models } = renderer();
    const scene = new THREE.Scene();
    const instancer = new SceneryInstancer(models, { loadSetupModel: () => null });
    const templates = instancer.templatesFor(GFX_A)!;
    const creature = models.createMesh(GFX_A)!;
    scene.add(creature);
    expect(templates.map((t) => t.geometry)).toEqual(geometriesOf(creature));
    const watched = geometriesOf(creature).map(watchDispose);
    const live = collectLiveResources([scene]).geometries;
    expect(instancer.sweep(live)).toBe(0);
    expect(models.sweepGeometries(live)).toBe(0);
    expect(watched.every((w) => w.disposed === 0)).toBe(true);
  });
});

describe('PERF.part-geometry-share: a per-object writer does not bleed', () => {
  it('a per-object vertex change takes a clone (ParticleSystem\'s rule); the shared geometry and its other users are untouched', () => {
    const { models } = renderer();
    const a = bySurface(models.createMesh(GFX_A)!, SURF_TEX);
    const b = bySurface(models.createMesh(GFX_A)!, SURF_TEX);
    const before = Array.from(b.geometry.attributes.position.array);
    const own = a.geometry.clone();
    own.setAttribute('instanceAlpha', new THREE.BufferAttribute(new Float32Array(8), 1));
    (own.attributes.position.array as Float32Array)[0] = 99;
    a.geometry = own;
    expect(isSharedGeometry(own)).toBe(false);
    expect(b.geometry.attributes.instanceAlpha).toBeUndefined();
    expect(Array.from(b.geometry.attributes.position.array)).toEqual(before);
    // The clone is the mesh's own: its teardown frees it and leaves the shared one.
    const ownWatch = watchDispose(own);
    const sharedWatch = watchDispose(b.geometry);
    disposeObjectTree(a);
    expect(ownWatch.disposed).toBe(1);
    expect(sharedWatch.disposed).toBe(0);
  });

  it('per-object material and transform state stays per mesh on a shared geometry', () => {
    const { models } = renderer();
    const a = bySurface(models.createMesh(GFX_A)!, SURF_TEX);
    const b = bySurface(models.createMesh(GFX_A)!, SURF_TEX);
    a.visible = false;
    a.renderOrder = 7;
    (a.material as THREE.MeshBasicMaterial).opacity = 0.25;
    expect(b.visible).toBe(true);
    expect(b.renderOrder).toBe(0);
    expect((b.material as THREE.MeshBasicMaterial).opacity).toBe(1);
    // The lazily computed bounds are a function of the content alone, so sharing them is the same value.
    a.geometry.computeBoundingSphere();
    const fresh = a.geometry.clone();
    fresh.boundingSphere = null;
    fresh.computeBoundingSphere();
    expect(b.geometry.boundingSphere!.radius).toBe(fresh.boundingSphere!.radius);
    expect(b.geometry.boundingSphere!.center.toArray()).toEqual(fresh.boundingSphere!.center.toArray());
  });
});

describe('PERF.part-geometry-share: the A/B switch back to per-mesh geometry', () => {
  it('off: every mesh built gets its own geometry over the same arrays, which its teardown frees', () => {
    const { models } = renderer();
    const shared = bySurface(models.createMesh(GFX_A)!, SURF_TEX).geometry;
    models.shareGeometry = false;
    const groupA = models.createMesh(GFX_A)!;
    const a = bySurface(groupA, SURF_TEX);
    const b = bySurface(models.createMesh(GFX_A)!, SURF_TEX);
    expect(a.geometry).not.toBe(b.geometry);
    expect(a.geometry).not.toBe(shared);
    expect(isSharedGeometry(a.geometry)).toBe(false);
    // The old build: own attributes over the cached arrays, an own index array, the drawing sphere.
    expect(a.geometry.attributes.position).not.toBe(shared.attributes.position);
    expect(a.geometry.attributes.position.array).toBe(shared.attributes.position.array);
    expect(a.geometry.attributes.normal.array).toBe(shared.attributes.normal.array);
    expect(a.geometry.attributes.uv.array).toBe(shared.attributes.uv.array);
    expect(a.geometry.index!.array).not.toBe(shared.index!.array);
    expect(Array.from(a.geometry.index!.array)).toEqual(Array.from(shared.index!.array));
    expect(a.geometry.userData[DRAWING_SPHERE_KEY]).toEqual(shared.userData[DRAWING_SPHERE_KEY]);
    expect(a.renderOrder).toBe(0);
    const own = watchDispose(a.geometry);
    const cache = watchDispose(shared);
    disposeObjectTree(groupA);
    expect(own.disposed).toBe(1);
    expect(cache.disposed).toBe(0);
    // Back on: the cached geometry again.
    models.shareGeometry = true;
    expect(bySurface(models.createMesh(GFX_A)!, SURF_TEX).geometry).toBe(shared);
  });

  it('setGeometrySharing converts the meshes under a root both ways and leaves pool output alone', () => {
    const { models } = renderer();
    const scene = new THREE.Scene();
    const one = models.createMesh(GFX_A)!;
    const two = models.createMesh(GFX_A)!;
    const pool = new THREE.Group();
    pool.userData.sharedResources = true;
    const shared = bySurface(one, SURF_TEX).geometry;
    const pooled = new THREE.InstancedMesh(shared, new THREE.MeshBasicMaterial(), 2);
    pool.add(pooled);
    scene.add(one, two, pool);

    expect(models.setGeometrySharing(false, scene)).toBe(4);
    expect(models.shareGeometry).toBe(false);
    const copies = [...geometriesOf(one), ...geometriesOf(two)];
    expect(new Set(copies).size).toBe(4);
    expect(copies.some(isSharedGeometry)).toBe(false);
    expect(pooled.geometry).toBe(shared);
    expect(Array.from(bySurface(one, SURF_TEX).geometry.index!.array)).toEqual(Array.from(shared.index!.array));
    // A second "off" finds nothing left to convert.
    expect(models.setGeometrySharing(false, scene)).toBe(0);

    const watches = copies.map(watchDispose);
    expect(models.setGeometrySharing(true, scene)).toBe(4);
    expect(bySurface(one, SURF_TEX).geometry).toBe(shared);
    expect(bySurface(two, SURF_TEX).geometry).toBe(shared);
    expect(bySurface(two, SURF_SOLID).geometry).toBe(bySurface(one, SURF_SOLID).geometry);
    expect(watches.map((w) => w.disposed)).toEqual([1, 1, 1, 1]);
    expect(models.setGeometrySharing(true, scene)).toBe(0);
  });

  it('a copy whose cached geometry was swept meanwhile stays the mesh\'s own', () => {
    const { models } = renderer();
    const scene = new THREE.Scene();
    const one = models.createMesh(GFX_A)!;
    scene.add(one);
    models.setGeometrySharing(false, scene);
    // Nothing drawn holds the cached geometries now: the sweep frees them.
    expect(models.sweepGeometries(collectLiveResources([scene]).geometries)).toBe(2);
    const copy = bySurface(one, SURF_TEX).geometry;
    const watch = watchDispose(copy);
    expect(models.setGeometrySharing(true, scene)).toBe(0);
    expect(bySurface(one, SURF_TEX).geometry).toBe(copy);
    disposeObjectTree(one);
    expect(watch.disposed).toBe(1);
    // New builds share again.
    const a = models.createMesh(GFX_A)!;
    const b = models.createMesh(GFX_A)!;
    expect(bySurface(a, SURF_TEX).geometry).toBe(bySurface(b, SURF_TEX).geometry);
  });
});
