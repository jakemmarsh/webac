/**
 * DreamWeave fork: the sky follows the viewer smoothly (every preset, Classic included; owner ruling 2026-12-02).
 *
 * Retail `GameSky::UpdatePosition` @ 00506dd0 anchors every non-weather sky object at (0, 0, 0) of the VIEWER's
 * 192 m landblock (SkyboxRenderer.skyObjectFrame). Crossing a landblock line therefore moves the whole sky set 192 m
 * in one frame: the cloud layers jump, and a third-person camera swinging across a line makes them jump back and forth.
 *
 * In the DreamWeave edition, SkyboxRenderer calls two hooks instead:
 *
 * - followViewerFrame: a non-weather sky object takes the viewer's horizontal position (three.js x / z) as its
 *   anchor. The vertical anchor stays world 0, exactly as retail, so a viewer on a high plateau still looks down at
 *   the dome's rim. Weather objects (props & 0x4) already follow the viewer and are left alone. The same frame drives
 *   the Setup sky objects' particle emitters, so their new particles are born around the viewer, not around a
 *   landblock corner that jumps.
 * - applyCloudParallax: a dome that follows the viewer would carry its clouds along with the walker. So the cloud
 *   layers (texVelocity != 0, not weather) add a texture offset that cancels the dome's horizontal motion: the cloud
 *   pattern stays fixed over the world as you walk under it, as it did inside one landblock in retail. The mapping
 *   from metres to texture units is fitted from the dome mesh's own vertex positions and UVs (never assumed); a mesh
 *   whose UVs are not a planar projection of its horizontal position gets no parallax. Sun, moons, the star dome and
 *   the base sky box get none: they are at infinity.
 *
 * The sky set is drawn scaled by SKY_OBJ_SCALE (1/4) about the camera, which keeps every view direction exactly as
 * an unscaled dome would: one dome-local unit is one world metre of retail's sky. applyCloudParallax maps the viewer's
 * world position into the mesh's local frame through `skyScale` and the actual node transforms between the sky
 * group and the textured mesh (the 1/4 mesh scale, and any pivot rotation), so the factor follows the scene, not a
 * constant.
 */
import * as THREE from 'three';

/** SkyboxRenderer.SkyObjectFrame, structurally (this module must not import SkyboxRenderer: it imports this one). */
export interface FollowFrame {
  local: THREE.Vector3;
  cell: THREE.Vector3;
}

/** SkyObject.properties bit 0x4: a weather object (already on the viewer). */
const WEATHER = 0x4;

/** Whether a sky object with these properties follows the viewer here (every non-weather object). */
export function followsViewer(properties: number): boolean {
  return ((properties >>> 0) & WEATHER) === 0;
}

/**
 * Overwrite a retail frame (skyObjectFrame's output) so a non-weather object sits under the viewer horizontally:
 * cell = (viewer.x, 0, viewer.z), local = 0. Weather objects keep the retail frame. Returns the frame.
 */
export function followViewerFrame<F extends FollowFrame>(properties: number, viewer: THREE.Vector3, frame: F): F {
  if (!followsViewer(properties)) return frame;
  frame.cell.set(viewer.x, 0, viewer.z);
  frame.local.set(0, 0, 0);
  return frame;
}

/**
 * A planar texture projection: u = ux * x + uz * z + u0 and v = vx * x + vz * z + v0, over a geometry's own
 * three.js-local x / z (dome-local metres).
 */
export interface PlanarUv {
  ux: number; uz: number; u0: number;
  vx: number; vz: number; v0: number;
  /** Largest |fit - actual| over the vertices, texture units. */
  maxResidual: number;
}

/** A fit worse than this is not a planar projection (a texel is 1/256 of a unit on the 256 px cloud maps). */
export const PLANAR_UV_TOLERANCE = 1e-3;

/** Least-squares fit of u and v against local x / z; null when the geometry has no usable position or uv data. */
export function fitPlanarUv(geometry: THREE.BufferGeometry): PlanarUv | null {
  const pos = geometry.getAttribute('position');
  const uv = geometry.getAttribute('uv');
  if (!pos || !uv || pos.count < 3 || uv.count !== pos.count) return null;
  let sxx = 0, sxz = 0, szz = 0, sx = 0, sz = 0, n = 0;
  let sxu = 0, szu = 0, su = 0, sxv = 0, szv = 0, sv = 0;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i), u = uv.getX(i), v = uv.getY(i);
    sxx += x * x; sxz += x * z; szz += z * z; sx += x; sz += z; n++;
    sxu += x * u; szu += z * u; su += u;
    sxv += x * v; szv += z * v; sv += v;
  }
  const m = new THREE.Matrix3().set(sxx, sxz, sx, sxz, szz, sz, sx, sz, n);
  if (Math.abs(m.determinant()) < 1e-9) return null;
  const inv = m.clone().invert();
  const solve = (b0: number, b1: number, b2: number): THREE.Vector3 => new THREE.Vector3(b0, b1, b2).applyMatrix3(inv);
  const cu = solve(sxu, szu, su);
  const cv = solve(sxv, szv, sv);
  let maxResidual = 0;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i);
    maxResidual = Math.max(maxResidual,
      Math.abs(cu.x * x + cu.y * z + cu.z - uv.getX(i)),
      Math.abs(cv.x * x + cv.y * z + cv.z - uv.getY(i)));
  }
  return { ux: cu.x, uz: cu.y, u0: cu.z, vx: cv.x, vz: cv.y, v0: cv.z, maxResidual };
}

/** Fits are per geometry (a day-group rebuild makes new geometries, which are fitted again). */
const fits = new WeakMap<THREE.BufferGeometry, PlanarUv | null>();

function planarUvOf(geometry: THREE.BufferGeometry): PlanarUv | null {
  if (fits.has(geometry)) return fits.get(geometry) ?? null;
  const f = fitPlanarUv(geometry);
  const ok = f && f.maxResidual <= PLANAR_UV_TOLERANCE ? f : null;
  fits.set(geometry, ok);
  return ok;
}

/** The sky entry fields applyCloudParallax reads (SkyboxRenderer's SkyObjectEntry, structurally). */
export interface CloudParallaxEntry {
  mesh: THREE.Object3D;
  skyObj: { texVelocityX: number; texVelocityY: number; properties?: number };
  isWeather: boolean;
}

/** Whether an entry is a cloud layer: it scrolls its texture and is not weather. */
export function isCloudLayer(e: CloudParallaxEntry): boolean {
  return !e.isWeather && (e.skyObj.texVelocityX !== 0 || e.skyObj.texVelocityY !== 0);
}

/** Keep an offset in [0, 1): far from the origin the parallax term is large, and the GPU sees float32. */
export function wrapUnit(x: number): number {
  const r = x % 1;
  return r < 0 ? r + 1 : r;
}

const tmpM = new THREE.Matrix4();
const tmpNode = new THREE.Matrix4();
const tmpV = new THREE.Vector3();
const ZERO = new THREE.Vector3();

/**
 * The linear part of the transform from `node`'s local frame up to (not including) `stop`, built from each node's
 * position-free rotation and scale (a translation never changes a displacement). Read from quaternion / scale
 * directly, so it is current even before the next updateMatrixWorld.
 */
function linearToAncestor(node: THREE.Object3D, stop: THREE.Object3D | null, out: THREE.Matrix4): THREE.Matrix4 {
  out.identity();
  for (let o: THREE.Object3D | null = node; o && o !== stop; o = o.parent) {
    tmpNode.compose(ZERO, o.quaternion, o.scale);
    out.premultiply(tmpNode);
  }
  return out;
}

/**
 * Retail's cloud scroll for one axis: CPhysics::UpdateTexVelocity advances the offset by texVelocity per second, kept
 * as (cloudUvTime * texVelocity) mod 1. The one copy of the formula: SkyboxRenderer.updateSkyMotion and
 * applyCloudParallax both call it.
 */
export function cloudScroll(cloudUvTime: number, texVelocity: number): number {
  return (cloudUvTime * texVelocity) % 1.0;
}

type ParallaxEntry = CloudParallaxEntry & { litMaterials: ReadonlyArray<{ material: THREE.Material & { map?: THREE.Texture | null } }> };

/** One textured cloud mesh: its entry, the node the sky group holds, the maps it scrolls and its UV fit. */
interface CloudLayerMesh {
  entry: ParallaxEntry;
  mesh: THREE.Mesh;
  top: THREE.Object3D | null;
  maps: THREE.Texture[];
  fit: PlanarUv | null;
}

/** The cloud meshes of one entry list, found once per sky build (rebuilt when the list's length changes). */
const layerCache = new WeakMap<readonly ParallaxEntry[], { length: number; layers: CloudLayerMesh[] }>();

function cloudLayersOf(entries: readonly ParallaxEntry[]): CloudLayerMesh[] {
  const hit = layerCache.get(entries);
  if (hit && hit.length === entries.length) return hit.layers;
  const layers: CloudLayerMesh[] = [];
  for (const e of entries) {
    if (!isCloudLayer(e)) continue;
    e.mesh.traverse((child) => {
      const mesh = child as THREE.Mesh;
      if (!mesh.isMesh || !mesh.geometry) return;
      const maps: THREE.Texture[] = [];
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
        const map = (m as { map?: THREE.Texture | null }).map;
        if (map && e.litMaterials.some((l) => l.material === m)) maps.push(map);
      }
      if (maps.length) layers.push({ entry: e, mesh, top: e.mesh.parent, maps, fit: planarUvOf(mesh.geometry) });
    });
  }
  layerCache.set(entries, { length: entries.length, layers });
  return layers;
}

/**
 * Set every cloud layer's texture offset to its retail scroll plus the parallax that keeps its clouds fixed over the
 * world: offset = wrap(cloudScroll(cloudUvTime, texVelocity) + J * viewer), J from the mesh's planar UV fit, mapped
 * through the nodes between the sky group and the mesh and the sky set's `skyScale`. Assigns (never adds), so it is
 * idempotent and may run any number of times per frame. The mesh list is found once per sky build (no per-frame
 * allocation).
 */
export function applyCloudParallax(entries: readonly ParallaxEntry[], cloudUvTime: number, viewer: THREE.Vector3, skyScale: number): void {
  const layers = cloudLayersOf(entries);
  for (let i = 0; i < layers.length; i++) {
    const l = layers[i];
    const sx = cloudScroll(cloudUvTime, l.entry.skyObj.texVelocityX);
    const sy = cloudScroll(cloudUvTime, l.entry.skyObj.texVelocityY);
    const fit = l.fit;
    let pu = 0, pv = 0;
    if (fit) {
      // World metres -> sky-group units (x skyScale) -> the mesh's local frame (inverse of the nodes' linear part).
      linearToAncestor(l.mesh, l.top, tmpM).invert();
      tmpV.set(viewer.x * skyScale, 0, viewer.z * skyScale).applyMatrix4(tmpM);
      // The texel under a fixed world point must not change: the dome moved by +d, so sample +J*d further along.
      pu = fit.ux * tmpV.x + fit.uz * tmpV.z;
      pv = fit.vx * tmpV.x + fit.vz * tmpV.z;
    }
    for (let k = 0; k < l.maps.length; k++) {
      if (fit) l.maps[k].offset.set(wrapUnit(sx + pu), wrapUnit(sy + pv));
      else l.maps[k].offset.set(sx, sy);
    }
  }
}
