/**
 * Enhanced Graphics Phase 4: which meshes cast sun shadows (gfx-wave-c-plan.md 3.1, "Casters").
 *
 * - The rule reads the material only: the retail kind is `object` or `cellobject`, and the surface is opaque, a
 *   clip-map (alpha test with depth write: foliage, fences), or Translucent-only (MaterialFactory
 *   TRANSLUCENT_SURFACE_KEY: no other blend bit, no cut-out texels), unfaded and at least
 *   SH_MIN_TRANSLUCENT_CASTER_OPACITY opaque (the lifestone crystal, 0.75), which casts as opaque. Additive,
 *   alpha-blended, sky, landscape, cell-wall and AC_CULL_NONE (particle, portal tunnel) surfaces never cast. A
 *   mesh with several materials casts only when every one qualifies (three's caster renderer draws every group).
 * - `flagCaster` is O(1) and runs from `surfaceMeshHooks.prepared` at creation, and from one scene traversal
 *   when shadows are first enabled. It sets `castShadow` (read only by three's shadow renderer), the
 *   material's `shadowSide` (DoubleSide: AC meshes are often open, and a single-sided roof facing the sun must
 *   still cast), and, on clip-map casters, an `onBeforeShadow` that honours the `shadowAlphaCasters` debug switch.
 */
import * as THREE from 'three';
import { CULL_NONE_DEFINE, retailLightingKindOf } from '../../../models/RetailLighting.js';
import { TRANSLUCENT_SURFACE_KEY } from '../../../models/MaterialFactory.js';
import { isFadedMaterial } from '../../../models/ObjectTranslucency.js';
import { groupMaterial, shadowAlphaTestFor } from '../foliage/a2c.js';
import { SH_FAR_MIN_CASTER_RADIUS_M, SH_MIN_CASTER_RADIUS_M, SH_MIN_TRANSLUCENT_CASTER_OPACITY } from './constants.js';

/** Debug switches (`__ac.gfxDebug.set('shadowAlphaCasters', on)`): off draws clip-map casters as solid quads (gfx-ab `fx:shadows-opaque`). */
export const casterSwitches = { alphaCasters: true };

export type CasterClass = 'opaque' | 'clip' | null;

/** How one material casts: 'opaque', 'clip' (alpha-tested with depth write), or null (never). */
export function casterClassOf(m: THREE.Material | null | undefined): CasterClass {
  if (!m) return null;
  const kind = retailLightingKindOf(m);
  if (kind !== 'object' && kind !== 'cellobject') return null;
  if (m.blending === THREE.AdditiveBlending) return null;
  // AC_CULL_NONE: particles (ParticleSystem) and the portal tunnel. Particles are object-kind instanced quads,
  // never built by the mesh factories; the retro-fit traversal would otherwise flag them, and a smoke emitter
  // high over a town blacked out the whole near map (GPU, 2026-12-01).
  if ((m as THREE.Material & { defines?: Record<string, unknown> }).defines?.[CULL_NONE_DEFINE] !== undefined) return null;
  if (!m.transparent) return 'opaque';
  if (m.alphaTest > 0 && m.depthWrite) return 'clip';
  // A Translucent-only surface draws its whole shape at one opacity; from SH_MIN_TRANSLUCENT_CASTER_OPACITY up it
  // casts a full shadow (the shadow map has no partial shadow). Owner ruling 2026-12-01: 25%.
  if (m.userData?.[TRANSLUCENT_SURFACE_KEY] === true && m.blending === THREE.NormalBlending
    && m.opacity >= SH_MIN_TRANSLUCENT_CASTER_OPACITY && !isFadedMaterial(m)) return 'opaque';
  return null;
}

/** How a mesh casts: null if any material never casts, 'clip' if any is a clip-map, else 'opaque'. */
export function meshCasterClass(mesh: THREE.Mesh): CasterClass {
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  if (mats.length === 0) return null;
  let cls: CasterClass = 'opaque';
  for (const m of mats) {
    const c = casterClassOf(m);
    if (c === null) return null;
    if (c === 'clip') cls = 'clip';
  }
  return cls;
}

/**
 * The clip-map casters' onBeforeShadow: three's caster renderer hands it the depth material it is about to draw
 * with (a per-material clone carrying `map` and `alphaTest`, reassigned from the source material on every draw),
 * so with the switch off the clone draws this one caster as solid. For a source drawing with alpha-to-coverage
 * (foliage/a2c.ts) three put a fixed 0.5 in place of the retail ref; the hook puts the source's ref back, so the
 * foliage shadow cut-out is the same with or without the `foliage` effect.
 */
function clipShadowHook(
  _renderer: THREE.WebGLRenderer, object: THREE.Object3D, _camera: THREE.Camera, _shadowCamera: THREE.Camera,
  _geometry: THREE.BufferGeometry, depthMaterial: THREE.Material, group?: { materialIndex?: number } | null,
): void {
  const ref = shadowAlphaTestFor(groupMaterial(object, group));
  if (ref !== null) depthMaterial.alphaTest = ref;
  if (casterSwitches.alphaCasters) return;
  depthMaterial.alphaTest = 0;
  (depthMaterial as THREE.MeshDepthMaterial).map = null;
}

/** Exported for tests: the hook a clip-map caster carries. */
export const CLIP_SHADOW_HOOK = clipShadowHook;

/**
 * Casters that cast in the near cascade only (radius below SH_FAR_MIN_CASTER_RADIUS_M, tuning lever b), each with
 * the prune epoch it was added in. The far pass turns them off around its draw (`hideNearOnly` / `showNearOnly`).
 *
 * The map holds the meshes strongly, so it is pruned (`pruneNearOnly`): every SH_PRUNE_EVERY_FRAMES Enhanced frames
 * whatever the gate, a mesh whose ancestor chain no longer reaches the scene root is dropped. Walking up matters:
 * ServerObjectManager removes an object's GROUP, so its part meshes keep their parent. An entry added since the
 * last prune is skipped (a factory flags a mesh before the caller adds it to the scene). `clearNearOnly` empties
 * it when the hook is cleared.
 */
export const nearOnlyCasters = new Map<THREE.Mesh, number>();

/**
 * Every newly flagged caster, each with the epoch it was added in, until `resolveCasters` sees it attached and
 * classifies it: a part of a creature or of the player casts in the near cascade only, whatever its size; anything
 * else keeps the size rule (below SH_MIN_CASTER_RADIUS_M it stays off, and it is off while pending). Pruned and
 * cleared with the near-only set.
 */
export const pendingCasters = new Map<THREE.Mesh, number>();
let nearOnlyEpoch = 0;
const hidden: THREE.Mesh[] = [];

/** Whether `o`'s ancestor chain ends at `root`. */
function attachedTo(o: THREE.Object3D, root: THREE.Object3D): boolean {
  let p: THREE.Object3D = o;
  while (p.parent !== null) p = p.parent;
  return p === root;
}

/** Drop near-only casters no longer under `root` (skipping those added since the last prune). Returns how many went. */
export function pruneNearOnly(root: THREE.Object3D): number {
  const epoch = nearOnlyEpoch++;
  let n = 0;
  for (const [m, at] of nearOnlyCasters) {
    if (at === epoch) continue;
    if (!attachedTo(m, root)) { nearOnlyCasters.delete(m); n++; }
  }
  for (const [m, at] of pendingCasters) {
    if (at === epoch) continue;
    if (!attachedTo(m, root)) { pendingCasters.delete(m); n++; }
  }
  return n;
}

/** ItemType Creature (the same constant UseObject.ts and UIItemDragAccept.ts use). */
const TYPE_CREATURE = 0x10;
const characterRoots = new Set<THREE.Object3D>();
const resolved: THREE.Mesh[] = [];

/** The character roots now: the player's model and every creature's object group. */
function collectCharacterRoots(player: THREE.Object3D | null, objects: Iterable<{ mesh: THREE.Object3D | null; itemType: number }>): void {
  characterRoots.clear();
  if (player) characterRoots.add(player);
  for (const o of objects) if (o.mesh && (o.itemType & TYPE_CREATURE) !== 0) characterRoots.add(o.mesh);
}

export interface CharacterSource {
  playerRoot(): THREE.Object3D | null;
  serverObjects(): Iterable<{ mesh: THREE.Object3D | null; itemType: number }>;
}

/**
 * Classify the pending casters now under `root`: a part of a character casts in the near cascade only (it joins
 * `nearOnlyCasters`) whatever its size; anything else takes the size rule (off below SH_MIN_CASTER_RADIUS_M, near
 * only below SH_FAR_MIN_CASTER_RADIUS_M, else both cascades). Detached ones wait (the prune drops them). The
 * character roots are gathered only when some pending mesh is attached. Returns how many started casting.
 */
export function resolveCasters(root: THREE.Object3D, env: CharacterSource): number {
  if (pendingCasters.size === 0) return 0;
  let haveRoots = false;
  let n = 0;
  resolved.length = 0;
  for (const m of pendingCasters.keys()) {
    let top: THREE.Object3D = m;
    while (top.parent !== null) top = top.parent;
    if (top !== root) continue;
    if (!haveRoots) { collectCharacterRoots(env.playerRoot(), env.serverObjects()); haveRoots = true; }
    resolved.push(m);
    const cls = meshCasterClass(m);
    if (cls === null) continue;
    let character = false;
    for (let a: THREE.Object3D | null = m.parent; a !== null; a = a.parent) if (characterRoots.has(a)) { character = true; break; }
    if (character) {
      nearOnlyCasters.set(m, nearOnlyEpoch); // any size: characters never cast in the far cascade
    } else {
      const radius = casterRadius(m);
      if (radius < SH_MIN_CASTER_RADIUS_M) continue;
      if (radius < SH_FAR_MIN_CASTER_RADIUS_M) nearOnlyCasters.set(m, nearOnlyEpoch);
    }
    applyCaster(m, cls);
    n++;
  }
  for (let i = 0; i < resolved.length; i++) pendingCasters.delete(resolved[i]);
  resolved.length = 0;
  characterRoots.clear();
  return n;
}

/** Empty the near-only set (the caster hook was cleared). */
export function clearNearOnly(): void {
  nearOnlyCasters.clear();
  pendingCasters.clear();
  hidden.length = 0;
}

/** Before the far pass: turn every near-only caster off (into a reused list). */
export function hideNearOnly(): void {
  hidden.length = 0;
  nearOnlyCasters.forEach(hideOne);
}
function hideOne(_epoch: number, m: THREE.Mesh): void {
  if (!m.castShadow) return;
  m.castShadow = false;
  hidden.push(m);
}

/** After the far pass (whatever threw): turn them back on. */
export function showNearOnly(): void {
  for (let i = 0; i < hidden.length; i++) hidden[i].castShadow = true;
  hidden.length = 0;
}

/** Cast with class `cls`: castShadow, DoubleSide shadowSide, and the clip-map hook. */
function applyCaster(mesh: THREE.Mesh, cls: Exclude<CasterClass, null>): void {
  mesh.castShadow = true;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  for (const m of mats) if (m.shadowSide !== THREE.DoubleSide) m.shadowSide = THREE.DoubleSide;
  if (cls === 'clip') mesh.onBeforeShadow = clipShadowHook as THREE.Mesh['onBeforeShadow'];
  else if (mesh.onBeforeShadow === (clipShadowHook as unknown)) delete (mesh as Partial<THREE.Mesh>).onBeforeShadow;
}

/** A mesh's bounding radius (m, local scale); computes at most one bounding sphere per geometry (three caches it). */
function casterRadius(mesh: THREE.Mesh): number {
  const g = mesh.geometry;
  if (g && !g.boundingSphere) g.computeBoundingSphere();
  if (!g?.boundingSphere) return Infinity;
  return g.boundingSphere.radius * Math.max(Math.abs(mesh.scale.x), Math.abs(mesh.scale.y), Math.abs(mesh.scale.z));
}

/**
 * Apply the caster rule to one mesh at creation: it does not cast yet. A mesh that may cast waits in
 * `pendingCasters` for `resolveCasters` (next frame's `before`, ahead of any shadow pass), which decides whether it
 * is a character's part. Returns its class (null: never casts). O(1).
 */
export function flagCaster(mesh: THREE.Mesh): CasterClass {
  const cls = meshCasterClass(mesh);
  nearOnlyCasters.delete(mesh);
  pendingCasters.delete(mesh);
  mesh.castShadow = false;
  if (cls === null) {
    if (mesh.onBeforeShadow === (clipShadowHook as unknown)) delete (mesh as Partial<THREE.Mesh>).onBeforeShadow;
    return null;
  }
  pendingCasters.set(mesh, nearOnlyEpoch);
  return cls;
}

/** One traversal flagging every mesh under `root` (meshes created before the hook was set). Returns how many may cast. */
export function flagScene(root: THREE.Object3D): number {
  let n = 0;
  root.traverse((o) => {
    if ((o as THREE.Mesh).isMesh && flagCaster(o as THREE.Mesh) !== null) n++;
  });
  return n;
}
