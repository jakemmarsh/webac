import * as THREE from 'three';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { GfxObj } from '@ac/dat-parser/file-types/GfxObj.js';
import type { Surface } from '@ac/dat-parser/file-types/Surface.js';
import { buildGfxObjGeometry, type GfxObjGeometry } from './GfxObjMesh.js';
import { prepareSurfaceMesh, type MaterialFactory } from './MaterialFactory.js';
import { LruMap } from '../utils/LruMap.js';
import { DRAWING_SPHERE_KEY } from './RetailLighting.js';
import { isSharedGeometry, markSharedGeometry, unmarkSharedGeometry } from './MaterialOwnership.js';

/** One surface batch of a GfxObj: what createMesh makes a mesh from. The geometry is the cache's (shared). */
interface GfxObjSubmesh {
  surfaceId: number;
  bothFaces: boolean;
  clampUV: boolean;
  /** prepareSurfaceMesh's renderOrder base (RENDER.sidestype2-batch-order). */
  renderOrderBase: number;
  geometry: THREE.BufferGeometry;
}

/** A GfxObj's cached batches, with the listener that ends the sharing if one of its geometries is disposed. */
interface GfxObjSubmeshes {
  list: GfxObjSubmesh[];
  evict: () => void;
}

/**
 * ModelRenderer — converts GfxObj meshes into Three.js objects.
 * Loads GfxObj from portal.dat, builds BufferGeometry, assigns materials,
 * and creates renderable THREE.Mesh or THREE.Group objects.
 */
export class ModelRenderer {
  private portalDb: DatDatabase;
  private materialFactory: MaterialFactory;
  // ASSESS: bounded leak backstop (fresh-eyes audit 2026-06-10). GfxObjGeometry
  // is plain typed arrays that live meshes also reference through their
  // BufferAttributes, so eviction must NOT dispose anything — we just drop the
  // cache reference and GC reclaims orphans. 4096 entries (typically tens of
  // KB each) far exceeds the distinct GfxObjs a session touches.
  private geometryCache = new LruMap<number, GfxObjGeometry>(4096);
  /**
   * PERF.part-geometry-share — one BufferGeometry per (GfxObj, surface batch),
   * drawn by every mesh createMesh makes for that GfxObj: 135 creatures were
   * 3,119 geometries (and as many vertex + index buffers) of 77 distinct by
   * content. Retail's parts share the GfxObj too (CPhysicsPart::
   * LoadGfxObjArray @ 0050dcf0 takes each level's CGfxObj from DBObj::Get,
   * the one cached object, never a copy). The buffers depend on the GfxObj
   * file alone: overrides, palettes and the building pass pick materials and
   * batches, not vertices. The geometries are cache-owned
   * (MaterialOwnership.markSharedGeometry): a mesh's teardown leaves them,
   * sweepGeometries frees the ones nothing drawn uses, and nothing writes one
   * in place (a per-object change takes a clone, as ParticleSystem does).
   */
  private submeshCache = new Map<number, GfxObjSubmeshes>();
  /**
   * PERF.part-geometry-share — debug A/B switch (`__ac.modelRenderer`), not a
   * player setting. Off is the path before the change: every mesh createMesh
   * makes draws its own BufferGeometry (own attributes over the cached
   * arrays, own index), which its teardown disposes. Setting the field
   * changes the meshes built from then on; setGeometrySharing also converts
   * the meshes already under a root (a same-frame A/B).
   */
  shareGeometry = true;
  /** An unshared copy made while the switch is off → the cached geometry it stands for. */
  private unsharedOf = new WeakMap<THREE.BufferGeometry, THREE.BufferGeometry>();

  /** The MaterialFactory this renderer builds with (SetupModelRenderer opens object builds on it). */
  get factory(): MaterialFactory {
    return this.materialFactory;
  }

  constructor(portalDb: DatDatabase, materialFactory: MaterialFactory) {
    this.portalDb = portalDb;
    this.materialFactory = materialFactory;
  }

  /**
   * Load and parse a GfxObj from portal.dat.
   */
  loadGfxObj(gfxObjId: number): GfxObj | null {
    const data = this.portalDb.getFileData(gfxObjId);
    if (!data) return null;
    return new GfxObj(new DatReader(data));
  }

  /**
   * Get or compute the geometry arrays for a GfxObj.
   */
  getGeometry(gfxObjId: number): GfxObjGeometry | null {
    const cached = this.geometryCache.get(gfxObjId);
    if (cached) return cached;

    const gfxObj = this.loadGfxObj(gfxObjId);
    if (!gfxObj) return null;

    const geom = buildGfxObjGeometry(gfxObj);
    this.geometryCache.set(gfxObjId, geom);
    return geom;
  }

  /**
   * Create a Three.js object from a GfxObj ID.
   * Returns a Group with child meshes, one per unique surface.
   * Optionally accepts texture overrides (SurfaceTexture substitutions)
   * and composite palette colors for palette-indexed textures.
   */
  createMesh(
    gfxObjId: number,
    textureOverrides?: Map<number, number>,
    paletteColors?: number[],
    /**
     * RENDER.untextured-skipped-in-buildings-and-cells — drawn as (part of) a
     * LandBlockInfo building: RenderDeviceD3D::DrawBuilding @ 0059f2a0 sets
     * ObjBuildingOrBuildingPart around the building's part draw, and
     * D3DPolyRender::DrawMesh @ 0059d4a0 then skips every subset whose surface
     * is untextured (`(type & 6) == 0`, skipNoTexture = 1 in acclient.exe's
     * .data) — the building's portal / seam faces (all 832 drawing-BSP
     * portal faces in the EoL buildings are untextured). Ordinary objects
     * still draw untextured surfaces.
     */
    buildingPass = false,
  ): THREE.Group | null {
    const submeshes = this.submeshesFor(gfxObjId);
    if (!submeshes) return null;

    const group = new THREE.Group();
    group.name = `gfxobj_${gfxObjId.toString(16).padStart(8, '0')}`;

    // Create a mesh per surface
    for (const sub of submeshes) {
      if (buildingPass && !surfaceIsTextured(this.materialFactory.getSurface(sub.surfaceId))) continue;
      const material = this.materialFactory.getMaterial(sub.surfaceId, undefined, textureOverrides, paletteColors, !sub.bothFaces, sub.clampUV);
      const mesh = new THREE.Mesh(this.shareGeometry ? sub.geometry : this.unsharedCopy(sub.geometry), material);
      // VISUAL.night-sky-vs-retail — the DAT Surface behind this sub-mesh
      // (GameSky reads its luminosity: the D3D material's starting Emissive).
      mesh.userData.surfaceId = sub.surfaceId;
      // RENDER.clip-map-deferral / alpha-ref-follows-bound-texture — the
      // per-mesh half of SetSurface's state; RENDER.sidestype2-batch-order —
      // with a SidesType 2 copy in another batch, the sub-meshes draw in
      // surface-index order (GfxObjGeometry.batchOrdered).
      prepareSurfaceMesh(mesh, sub.renderOrderBase);
      group.add(mesh);
    }

    return group;
  }

  /**
   * The surface batches of a GfxObj with their shared geometries, built once
   * per GfxObj (null: not readable, or no triangles; never cached).
   */
  private submeshesFor(gfxObjId: number): GfxObjSubmesh[] | null {
    const cached = this.submeshCache.get(gfxObjId);
    if (cached) return cached.list;

    const gfxObj = this.loadGfxObj(gfxObjId);
    if (!gfxObj) return null;

    // ASSESS: route through the geometry cache — this path rebuilt the
    // typed arrays from scratch on every call (every appearance rebuild).
    // The cached arrays are immutable; the batches' BufferAttributes share them.
    const geomData = this.getGeometry(gfxObjId);
    if (!geomData || geomData.indices.length === 0) return null;

    // Group triangles by surface ID, sidedness and texture addressing: a
    // SidesType 1 polygon draws both faces, the rest are back-face culled as
    // retail culls them (GfxObjGeometry.doubleSided); a batch with no
    // stippled polygon samples CLAMP (GfxObjGeometry.clampUV).
    // Key: surfaceId * 4 + clampUV * 2 + doubleSided.
    const surfaceGroups = new Map<number, number[]>();
    /** Per group: its lowest surface index (retail's batch / attribute order). */
    const groupBatch = new Map<number, number>();
    const triCount = geomData.surfaceIndices.length;

    for (let tri = 0; tri < triCount; tri++) {
      const surfIdx = geomData.surfaceIndices[tri];
      const surfaceId = gfxObj.surfaces[surfIdx] ?? 0;
      const key = surfaceId * 4 + (geomData.clampUV[tri] ? 2 : 0) + (geomData.doubleSided[tri] ? 1 : 0);
      let list = surfaceGroups.get(key);
      if (!list) {
        list = [];
        surfaceGroups.set(key, list);
      }
      const b = groupBatch.get(key);
      if (b === undefined || surfIdx < b) groupBatch.set(key, surfIdx);
      // Each triangle is 3 indices
      const base = tri * 3;
      list.push(
        geomData.indices[base],
        geomData.indices[base + 1],
        geomData.indices[base + 2],
      );
    }

    // VISUAL.dungeon-lighting-saturation — the drawing-BSP root sphere the
    // cell pass picks this part's lights by (Render::viewconeCheck), in the
    // geometry's axes (AC x, z, y — buildGfxObjGeometry's swizzle).
    const ds = (gfxObj.drawingBSP?.rootNode as { sphere?: { origin: { x: number; y: number; z: number }; radius: number } } | undefined)?.sphere;
    const drawingSphere = ds ? [ds.origin.x, ds.origin.z, ds.origin.y, ds.radius] : undefined;

    const list: GfxObjSubmesh[] = [];
    for (const [key, indices] of surfaceGroups) {
      const bufferGeom = new THREE.BufferGeometry();
      if (drawingSphere) bufferGeom.userData[DRAWING_SPHERE_KEY] = drawingSphere;
      bufferGeom.setAttribute('position', new THREE.BufferAttribute(geomData.positions, 3));
      bufferGeom.setAttribute('normal', new THREE.BufferAttribute(geomData.normals, 3));
      bufferGeom.setAttribute('uv', new THREE.BufferAttribute(geomData.uvs, 2));
      bufferGeom.setIndex(new THREE.BufferAttribute(new Uint16Array(indices), 1));
      list.push({
        surfaceId: Math.floor(key / 4),
        bothFaces: key % 2 === 1,
        clampUV: key % 4 >= 2,
        renderOrderBase: geomData.batchOrdered ? BATCH_ORDER_STEP * (groupBatch.get(key) ?? 0) : 0,
        geometry: markSharedGeometry(bufferGeom),
      });
    }
    // Anything that disposes one of them anyway (a path that never learned the
    // rule) ends the sharing: the entry goes, so the cache never hands out a
    // disposed geometry, and whoever still holds its geometries owns them.
    const entry: GfxObjSubmeshes = { list, evict: () => this.releaseSubmeshes(gfxObjId, entry) };
    for (const sub of list) sub.geometry.addEventListener('dispose', entry.evict);
    this.submeshCache.set(gfxObjId, entry);
    return list;
  }

  /** Drop a GfxObj's cached batches: its geometries stop being cache-owned (their holders own them now). */
  private releaseSubmeshes(gfxObjId: number, entry: GfxObjSubmeshes): void {
    if (this.submeshCache.get(gfxObjId) === entry) this.submeshCache.delete(gfxObjId);
    for (const sub of entry.list) {
      sub.geometry.removeEventListener('dispose', entry.evict);
      unmarkSharedGeometry(sub.geometry);
    }
  }

  /**
   * PERF.part-geometry-share — free the cached geometries of every GfxObj no
   * live mesh draws (models/ResourceSweep.ts; after the instancers' own
   * sweeps, whose templates hold these same geometries). A mesh outside the
   * swept roots that still holds one (the paperdoll, chargen) re-uploads it
   * on its next draw and frees it with its own teardown. Returns the
   * geometries released.
   */
  sweepGeometries(live: ReadonlySet<THREE.BufferGeometry>): number {
    let released = 0;
    for (const [gfxObjId, entry] of [...this.submeshCache]) {
      if (entry.list.some((sub) => live.has(sub.geometry))) continue;
      this.releaseSubmeshes(gfxObjId, entry);
      for (const sub of entry.list) { sub.geometry.dispose(); released++; }
    }
    return released;
  }

  /**
   * The pre-change geometry of a mesh: its own BufferGeometry with its own
   * attributes over the cached typed arrays and its own index array (four GL
   * buffers and a VAO per mesh), owned by the mesh.
   */
  private unsharedCopy(shared: THREE.BufferGeometry): THREE.BufferGeometry {
    const own = new THREE.BufferGeometry();
    Object.assign(own.userData, shared.userData);
    for (const name of ['position', 'normal', 'uv'] as const) {
      const attr = shared.getAttribute(name) as THREE.BufferAttribute;
      own.setAttribute(name, new THREE.BufferAttribute(attr.array, attr.itemSize));
    }
    own.setIndex(new THREE.BufferAttribute(new Uint16Array(shared.index!.array), 1));
    this.unsharedOf.set(own, shared);
    return own;
  }

  /**
   * PERF.part-geometry-share — flip the A/B switch and convert what is
   * already built under `root` (debug: `__ac.modelRenderer.setGeometrySharing(
   * false, __ac.sceneManager.scene)`, tools/lib/perf-toggles.ts
   * `geometry-share`). Off: every plain mesh drawing a cached geometry gets
   * its own copy. On: every mesh drawing such a copy draws the cached
   * geometry again and the copy is freed (a copy whose cached geometry has
   * been swept since stays, owned by its mesh). Instancer and pool output
   * (`userData.sharedResources` subtrees) keeps its templates either way.
   * Returns the meshes changed.
   */
  setGeometrySharing(on: boolean, root?: THREE.Object3D): number {
    this.shareGeometry = on;
    if (!root) return 0;
    let changed = 0;
    const visit = (node: THREE.Object3D): void => {
      if (node.userData.sharedResources) return;
      const mesh = node as THREE.Mesh;
      if (mesh.isMesh && !(mesh as unknown as THREE.InstancedMesh).isInstancedMesh) {
        const geometry = mesh.geometry;
        if (!on && isSharedGeometry(geometry)) {
          mesh.geometry = this.unsharedCopy(geometry);
          changed++;
        } else if (on) {
          const shared = this.unsharedOf.get(geometry);
          if (shared && isSharedGeometry(shared)) {
            mesh.geometry = shared;
            geometry.dispose();
            changed++;
          }
        }
      }
      for (const child of node.children) visit(child);
    };
    visit(root);
    return changed;
  }

  /** Cached shared geometries (debug / tests). */
  get sharedGeometryCount(): number {
    let n = 0;
    for (const entry of this.submeshCache.values()) n += entry.list.length;
    return n;
  }

  /** The parsed DAT Surface (0x08) for an id, or null. */
  getSurface(surfaceId: number): Surface | null {
    return this.materialFactory.getSurface(surfaceId);
  }

  /**
   * Create a Three.js BufferGeometry from a GfxObj (single geometry, no material split).
   * Useful for physics or simple rendering.
   */
  createBufferGeometry(gfxObjId: number): THREE.BufferGeometry | null {
    const geomData = this.getGeometry(gfxObjId);
    if (!geomData || geomData.indices.length === 0) return null;

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(geomData.positions, 3));
    geom.setAttribute('normal', new THREE.BufferAttribute(geomData.normals, 3));
    geom.setAttribute('uv', new THREE.BufferAttribute(geomData.uvs, 2));
    geom.setIndex(new THREE.BufferAttribute(geomData.indices, 1));
    return geom;
  }

  /**
   * Place a model at a world position.
   */
  placeModel(gfxObjId: number, position: { x: number; y: number; z: number }, rotation?: { w: number; x: number; y: number; z: number }): THREE.Group | null {
    const group = this.createMesh(gfxObjId);
    if (!group) return null;

    // AC Z-up → Three.js Y-up: swap Y and Z
    group.position.set(position.x, position.z, position.y);

    if (rotation) {
      group.quaternion.set(-rotation.x, -rotation.z, -rotation.y, rotation.w);
    }

    return group;
  }

  /**
   * Get the number of cached geometries.
   */
  get cacheSize(): number {
    return this.geometryCache.size;
  }

  /**
   * Clear all cached geometry data.
   */
  clear(): void {
    this.geometryCache.clear();
    // The batches go with the data they were built from; meshes still drawing them own them now.
    for (const [gfxObjId, entry] of [...this.submeshCache]) this.releaseSubmeshes(gfxObjId, entry);
  }
}

/**
 * D3DPolyRender::DrawMesh @ 0059d4a0's textured test: `(surface->type & 6) != 0`
 * (Base1Image | Base1ClipMap). An unreadable surface counts as textured, so
 * it still draws (as the magenta fallback) instead of silently vanishing.
 */
/**
 * renderOrder step between a batch-ordered GfxObj's sub-meshes (surface
 * index × step): small enough to stay inside its band (opaque 0, clip
 * CLIP_LIST_RENDER_ORDER) for any GfxObj's surface count.
 */
export const BATCH_ORDER_STEP = 1e-4;

export function surfaceIsTextured(surface: Surface | null): boolean {
  return !surface || (surface.type & 6) !== 0;
}
