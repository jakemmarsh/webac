/**
 * Enhanced Graphics: sky detail (effect `skydetail`, on from Low). Registers through the GfxRuntime only: one frame
 * hook, one debug switch (`skydetailProbe`, for gfx-ab) and one debug report (`skydetail`).
 *
 * The owner-approved look (2026-12-02), nothing more:
 * - Moons (GfxObj 0x01001f67 Moon A, 0x01001f6a Moon B; found by SkyboxRenderer's `skyGfxId` pivot tag): 1.5x
 *   apparent size, and the "M2 Clean + detail" disc (moonBake.ts: anti-aliased round rim, a mild local-contrast
 *   sharpen, a 2x texture with synthesized fine grain and, on Moon A, small craters; the retail speckles and
 *   crosshatch are kept). The size is baked into the GfxObj vertices, and scaling a pivot only moves the moon farther
 *   away, so each moon's sub-meshes are scaled by MOON_SCALE about the DISC quad's centroid through their own local
 *   transform (Moon B's additive halo too, so it stays centred on the disc). The cached geometry arrays are shared and
 *   never written. The disc's map is swapped for the bake, made once per source image (in a worker,
 *   moonBakeRunner.ts) and cached; the halo's texture is unchanged. The disc material already blends with the
 *   texel alpha (SkyboxRenderer: CustomBlending SRC_ALPHA / ONE, no alpha test), so the baked anti-aliased alpha
 *   needs no blend change.
 * - Sun (GfxObj 0x01001348, SUN_GFX_ID): the owner-approved "S3 Rebuilt + crisp" sun (sunBake.ts: a radial profile and
 *   ray modulation measured from the retail texture, a crisped core edge, fine streaks) swapped in as its map, baked
 *   and cached exactly like a moon disc. Same additive material, same size (no scale).
 * - Day dome (the base sky box, SkyboxRenderer's `skyBase` pivot tag): cubic B-spline sampling of the same retail
 *   textures (shader.ts) plus three's output dither (`material.dithering`), which removes the 8-bit banding of the
 *   magnified gradients. No colour change.
 *
 * - before: reads the sky group's dome materials and moons (scanned once per sky build). A material or mesh it has
 *   not seen is patched (the day-group rebuild in SkyboxRenderer makes new ones; they are patched on their first
 *   frame), and one that left the group is restored and forgotten. In a sealed interior `dwSkyOn` is 0 (retail
 *   sampling, no probe); SkyboxRenderer hides the whole sky group there anyway.
 * - Effects without `skydetail` (NO_EFFECTS on the way back to Classic, and an override turning it off): every
 *   patched material gets its own onBeforeCompile, customProgramCacheKey, dithering and map back exactly, every
 *   scaled mesh its own position and scale, and the baked GPU textures are disposed (their bytes stay cached).
 * Classic never attaches the pipeline, so none of this runs there (install.ts).
 */
import * as THREE from 'three';
import type { GfxEffects } from '../contract.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import { fnv1a, MOON_BAKE_PARAMS, type MoonBakeParams } from './moonBake.js';
import type { SkyBakeSpec } from './skyBake.js';
import { defaultMoonBakeDeps, runMoonBake, type MoonBakeDeps } from './moonBakeRunner.js';
import { patchSkyFragment, type SkyPatchKind } from './shader.js';
import { forgetPrograms } from '../programs.js';

export const SKYDETAIL_HOOK_ID = 'skydetail';
/** gfx-ab `fx:skydetail-probe`: every fragment of a patched dome or moon disc draws flat magenta (alpha kept). */
export const SKYDETAIL_DEBUG_PROBE = 'skydetailProbe';
export const SKYDETAIL_DEBUG_INFO = 'skydetail';
/** Program cache key suffixes of the patched materials. */
export const SKYDETAIL_DOME_KEY = '|dwSkyDome';
export const SKYDETAIL_DISC_KEY = '|dwSkyDisc';
/** The sun's GfxObj: rebuilt ("S3 Rebuilt + crisp", sunBake.ts), size unchanged. */
export const SUN_GFX_ID = 0x01001348;
/** Apparent size of the moons relative to retail. */
export const MOON_SCALE = 1.5;

type CompileHook = THREE.Material['onBeforeCompile'];
type KeyFn = THREE.Material['customProgramCacheKey'];
type MapMaterial = THREE.Material & { map: THREE.Texture | null; dithering: boolean };

/**
 * The uniforms one material's patched program reads. three.js runs onBeforeCompile only on a program-cache MISS, so a
 * material patched, restored and patched again keeps the uniform objects of its FIRST compile: these are made once per
 * material (a WeakMap, never per patch) and the installer writes every value into them each frame.
 */
export interface SkyUniforms {
  dwSkyOn: { value: number };
  dwSkyProbe: { value: number };
  dwSkyTexel: { value: THREE.Vector4 };
}

const materialUniforms = new WeakMap<THREE.Material, SkyUniforms>();

/** The material's uniform objects, made on first use and the same objects ever after. */
export function skyUniformsOf(m: THREE.Material): SkyUniforms {
  let u = materialUniforms.get(m);
  if (!u) {
    u = { dwSkyOn: { value: 0 }, dwSkyProbe: { value: 0 }, dwSkyTexel: { value: new THREE.Vector4(1 / 128, 1 / 128, 128, 128) } };
    materialUniforms.set(m, u);
  }
  return u;
}

/** A moon found under the sky group: its disc sub-mesh and the others (Moon B's halo), all under one gfxobj group. */
export interface SkyMoon { gfxId: number; params: MoonBakeParams; disc: THREE.Mesh; others: THREE.Mesh[] }
/** The sun found under the sky group: its textured sub-mesh. */
export interface SkySun { gfxId: number; mesh: THREE.Mesh }
export interface SkyTargets { domes: MapMaterial[]; moons: SkyMoon[]; suns: SkySun[] }

const EMPTY: SkyTargets = Object.freeze({
  domes: Object.freeze([]) as unknown as MapMaterial[], moons: Object.freeze([]) as unknown as SkyMoon[], suns: Object.freeze([]) as unknown as SkySun[],
});
const SUN_SPEC: SkyBakeSpec = Object.freeze({ kind: 'sun' }) as SkyBakeSpec;
const scanCache = new WeakMap<THREE.Object3D, { children: THREE.Object3D[]; targets: SkyTargets }>();

function sameChildren(a: readonly THREE.Object3D[], b: readonly THREE.Object3D[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function materialsOf(o: THREE.Object3D): THREE.Material[] {
  const mat = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
  if (!mat || !(o as THREE.Mesh).isMesh) return [];
  return Array.isArray(mat) ? mat : [mat];
}

/**
 * The dome materials (meshes under pivots tagged skyBase, with a map) and the moons (pivots whose skyGfxId has bake
 * parameters; the disc is the sub-mesh whose surface is not DAT-additive, `skyDatAdditive`) and the sun (the pivot
 * whose skyGfxId is SUN_GFX_ID; its textured sub-mesh). Scanned once per sky build; every other call returns the
 * cached result without allocating.
 */
export function skyDetailTargets(group: THREE.Object3D | null | undefined): SkyTargets {
  if (!group) return EMPTY;
  const hit = scanCache.get(group);
  if (hit && sameChildren(hit.children, group.children)) return hit.targets;
  const domes: MapMaterial[] = [];
  const moons: SkyMoon[] = [];
  const suns: SkySun[] = [];
  for (const pivot of group.children) {
    if (pivot.userData.skyBase === true) {
      pivot.traverse((o) => {
        for (const m of materialsOf(o)) if ((m as MapMaterial).map && !domes.includes(m as MapMaterial)) domes.push(m as MapMaterial);
      });
      continue;
    }
    const gfxId = pivot.userData.skyGfxId;
    if (gfxId === SUN_GFX_ID) {
      let mesh: THREE.Mesh | null = null;
      pivot.traverse((o) => { if (!mesh && (o as THREE.Mesh).isMesh && (materialsOf(o)[0] as MapMaterial | undefined)?.map) mesh = o as THREE.Mesh; });
      if (mesh) suns.push({ gfxId, mesh });
      continue;
    }
    const params = typeof gfxId === 'number' ? MOON_BAKE_PARAMS[gfxId] : undefined;
    if (!params) continue;
    const meshes: THREE.Mesh[] = [];
    pivot.traverse((o) => { if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh); });
    const disc = meshes.find((me) => {
      const m = materialsOf(me)[0] as MapMaterial | undefined;
      return !!m && !!m.map && m.userData.skyDatAdditive !== true;
    });
    if (!disc) continue;
    moons.push({ gfxId, params, disc, others: meshes.filter((me) => me !== disc && me.parent === disc.parent) });
  }
  const targets: SkyTargets = { domes, moons, suns };
  scanCache.set(group, { children: [...group.children], targets });
  return targets;
}

/** Centroid of the vertices the mesh's index references (or all of them), in the mesh's geometry space. */
export function discCentroid(mesh: THREE.Mesh, out = new THREE.Vector3()): THREE.Vector3 {
  const pos = mesh.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  out.set(0, 0, 0);
  if (!pos) return out;
  const index = mesh.geometry.getIndex();
  const seen = new Set<number>();
  if (index) for (let i = 0; i < index.count; i++) seen.add(index.getX(i));
  else for (let i = 0; i < pos.count; i++) seen.add(i);
  for (const i of seen) out.x += pos.getX(i), out.y += pos.getY(i), out.z += pos.getZ(i);
  return seen.size ? out.divideScalar(seen.size) : out;
}

/** What a patched material had before, restored exactly when the effect goes off. */
interface Patched {
  material: MapMaterial;
  kind: SkyPatchKind;
  onBeforeCompile: CompileHook;
  ownCompile: boolean;
  customProgramCacheKey: KeyFn;
  ownKey: boolean;
  dithering: boolean;
  map: THREE.Texture | null;
  uniforms: SkyUniforms;
  seen: number;
}

/** What a scaled moon sub-mesh had before. */
interface Scaled { mesh: THREE.Mesh; position: THREE.Vector3; scale: THREE.Vector3; seen: number }

/** One source image's bake: pending, ready (bytes; the GPU texture made while the effect is on) or failed. */
interface BakeEntry {
  gfxId: number;
  state: 'pending' | 'ready' | 'failed';
  width: number;
  height: number;
  bytes: Uint8Array | null;
  texture: THREE.DataTexture | null;
  ms: number;
  fnv: number;
  error: string | null;
}

export interface SkyDetailFeature {
  /** Patched materials now (domes and discs). */
  readonly patched: ReadonlyArray<THREE.Material>;
  /** Scaled moon sub-meshes now. */
  readonly scaled: ReadonlyArray<THREE.Mesh>;
  /** Whether the effect is wanted (the last effects heard). */
  readonly wanted: boolean;
  /** Settles when every bake started so far has settled (tests). */
  idle(): Promise<void>;
}

export interface SkyDetailOptions {
  onCreated?: (f: SkyDetailFeature) => void;
  bakeDeps?: MoonBakeDeps;
  now?: () => number;
}

export function createSkyDetailInstaller(opts: SkyDetailOptions = {}): GfxFeatureInstaller {
  const bakeDeps = opts.bakeDeps ?? defaultMoonBakeDeps;
  const now = opts.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  return (rt) => {
    let wanted = false;
    let frame = 0;
    let lastError: string | null = null;
    let lastReason = 'off';
    let probe = 0;
    const patched = new Map<THREE.Material, Patched>();
    const scaled = new Map<THREE.Mesh, Scaled>();
    /**
     * Bakes by CONTENT (gfxId, size, source-byte hash), so a TextureManager re-decode of the same disc (a new image
     * object with the same bytes) reuses the bake instead of adding another 1 MB; `byImage` is the per-frame fast
     * path from an image (or, for a map without a usable image, the texture) to its entry.
     */
    const bakesByContent = new Map<string, BakeEntry>();
    const byImage = new WeakMap<object, BakeEntry>();
    const liveBakes = new Set<BakeEntry>();
    const pending = new Set<Promise<void>>();
    const centre = new THREE.Vector3();

    const restoreMaterial = (p: Patched): void => {
      const m = p.material;
      if (p.ownCompile) m.onBeforeCompile = p.onBeforeCompile;
      else delete (m as { onBeforeCompile?: CompileHook }).onBeforeCompile;
      if (p.ownKey) m.customProgramCacheKey = p.customProgramCacheKey;
      else delete (m as { customProgramCacheKey?: KeyFn }).customProgramCacheKey;
      m.dithering = p.dithering;
      m.map = p.map;
      p.uniforms.dwSkyOn.value = 0;
      p.uniforms.dwSkyProbe.value = 0;
      forgetPrograms(m);
    };

    const restoreMesh = (s: Scaled): void => {
      s.mesh.position.copy(s.position);
      s.mesh.scale.copy(s.scale);
      s.mesh.updateMatrix();
    };

    const restoreAll = (): void => {
      for (const p of patched.values()) restoreMaterial(p);
      patched.clear();
      for (const s of scaled.values()) restoreMesh(s);
      scaled.clear();
      for (const e of liveBakes) if (e.texture) { e.texture.dispose(); e.texture = null; }
    };

    const patch = (m: MapMaterial, kind: SkyPatchKind): Patched => {
      const own = (k: string): boolean => Object.prototype.hasOwnProperty.call(m, k);
      const uniforms = skyUniformsOf(m);
      const p: Patched = {
        material: m, kind, onBeforeCompile: m.onBeforeCompile, ownCompile: own('onBeforeCompile'),
        customProgramCacheKey: m.customProgramCacheKey, ownKey: own('customProgramCacheKey'),
        dithering: m.dithering, map: m.map, uniforms, seen: frame,
      };
      const img = m.map?.image as { width?: number; height?: number } | null | undefined;
      const w = img?.width || 128, h = img?.height || 128;
      uniforms.dwSkyTexel.value.set(1 / w, 1 / h, w, h);
      const prevCompile = p.onBeforeCompile;
      const prevKey = p.customProgramCacheKey;
      const suffix = kind === 'dome' ? SKYDETAIL_DOME_KEY : SKYDETAIL_DISC_KEY;
      m.onBeforeCompile = function (this: THREE.Material, shader, renderer) {
        prevCompile.call(this, shader, renderer);
        try {
          shader.fragmentShader = patchSkyFragment(shader.fragmentShader, kind);
          Object.assign(shader.uniforms, uniforms);
        } catch (err) {
          // Unpatched means retail: record why and draw the retail program.
          lastError = err instanceof Error ? err.message : String(err);
        }
      };
      m.customProgramCacheKey = function (this: THREE.Material) { return prevKey.call(this) + suffix; };
      if (kind === 'dome') m.dithering = true;
      m.needsUpdate = true;
      patched.set(m, p);
      return p;
    };

    /** Scale every sub-mesh of the moon by MOON_SCALE about the disc quad's centroid (in the sub-meshes' parent frame). */
    const scaleMoon = (moon: SkyMoon): void => {
      const disc = moon.disc;
      if (scaled.has(disc)) {
        scaled.get(disc)!.seen = frame;
        for (const o of moon.others) { const s = scaled.get(o); if (s) s.seen = frame; }
        return;
      }
      disc.updateMatrix();
      discCentroid(disc, centre).applyMatrix4(disc.matrix);
      for (const mesh of [disc, ...moon.others]) {
        const s: Scaled = { mesh, position: mesh.position.clone(), scale: mesh.scale.clone(), seen: frame };
        // p' = c + k (p - c): about the disc centroid c, with the local scale multiplied by k.
        mesh.position.copy(s.position).multiplyScalar(MOON_SCALE).addScaledVector(centre, 1 - MOON_SCALE);
        mesh.scale.copy(s.scale).multiplyScalar(MOON_SCALE);
        mesh.updateMatrix();
        scaled.set(mesh, s);
      }
    };

    const startBake = (key: object, gfxId: number, spec: SkyBakeSpec, src: { width: number; height: number; data: Uint8Array }): BakeEntry => {
      const content = `${gfxId}:${src.width}x${src.height}:${fnv1a(src.data)}`;
      const known = bakesByContent.get(content);
      if (known) { byImage.set(key, known); return known; }
      const e: BakeEntry = { gfxId, state: 'pending', width: 0, height: 0, bytes: null, texture: null, ms: 0, fnv: 0, error: null };
      bakesByContent.set(content, e);
      byImage.set(key, e);
      liveBakes.add(e);
      const t0 = now();
      let pr: Promise<void>;
      try {
        pr = runMoonBake(src, spec, bakeDeps).then((r) => {
          e.state = 'ready'; e.width = r.width; e.height = r.height; e.bytes = r.data; e.ms = now() - t0; e.fnv = fnv1a(r.data);
        }, (err: unknown) => {
          e.state = 'failed'; e.error = err instanceof Error ? err.message : String(err); lastError = e.error;
        });
      } catch (err) {
        e.state = 'failed'; e.error = err instanceof Error ? err.message : String(err); lastError = e.error;
        pr = Promise.resolve();
      }
      const tracked = pr.finally(() => { pending.delete(tracked); });
      pending.add(tracked);
      return e;
    };

    const textureOf = (e: BakeEntry, like: THREE.Texture): THREE.DataTexture => {
      if (e.texture) return e.texture;
      const t = new THREE.DataTexture(e.bytes!, e.width, e.height, THREE.RGBAFormat);
      t.colorSpace = THREE.SRGBColorSpace;
      t.magFilter = THREE.LinearFilter;
      t.minFilter = THREE.LinearMipmapLinearFilter;
      t.generateMipmaps = true;
      t.wrapS = THREE.ClampToEdgeWrapping;
      t.wrapT = THREE.ClampToEdgeWrapping;
      t.anisotropy = like.anisotropy;
      t.name = `dw-sky-${e.gfxId.toString(16)}`;
      t.needsUpdate = true;
      e.texture = t;
      return t;
    };

    /** A baked map (moon disc or sun), starting the bake on first sight; null until it is ready (the retail map draws meanwhile). */
    const bakedMapFor = (gfxId: number, what: 'moon disc' | 'sun', spec: () => SkyBakeSpec, p: Patched): THREE.Texture | null => {
      const src = p.map;
      if (!src) return null;
      const img = src.image as { width?: number; height?: number; data?: unknown } | null | undefined;
      const hit = byImage.get(img ?? src);
      if (hit) return hit.state === 'ready' ? textureOf(hit, src) : null;
      const usable = !!img && (img.data instanceof Uint8Array || img.data instanceof Uint8ClampedArray) && !!img.width && !!img.height
        && (img.data as Uint8Array).length >= img.width * img.height * 4;
      if (!usable) {
        // Not an RGBA8 image (not TextureManager's decode): say so in the report, once, and keep the retail map.
        const e: BakeEntry = {
          gfxId, state: 'failed', width: 0, height: 0, bytes: null, texture: null, ms: 0, fnv: 0,
          error: `skydetail: ${what} 0x${gfxId.toString(16).padStart(8, '0')} map has no RGBA8 image; drawn retail`,
        };
        byImage.set(img ?? src, e);
        liveBakes.add(e);
        lastError = e.error;
        return null;
      }
      const e = startBake(img!, gfxId, spec(), img as { width: number; height: number; data: Uint8Array });
      return e.state === 'ready' ? textureOf(e, src) : null;
    };

    const before = (ctx: GfxFrameContext): void => {
      frame++;
      if (!wanted || !ctx.effects.skydetail) { lastReason = 'off'; return; }
      const group = ctx.env.skyObjects();
      const { domes, moons, suns } = skyDetailTargets(group);
      const on = ctx.env.sealedInterior() ? 0 : 1;
      for (let i = 0; i < domes.length; i++) {
        const m = domes[i];
        const p = patched.get(m) ?? patch(m, 'dome');
        p.seen = frame;
        p.uniforms.dwSkyOn.value = on;
        p.uniforms.dwSkyProbe.value = probe;
      }
      for (let i = 0; i < moons.length; i++) {
        const moon = moons[i];
        const m = materialsOf(moon.disc)[0] as MapMaterial;
        const p = patched.get(m) ?? patch(m, 'disc');
        p.seen = frame;
        p.uniforms.dwSkyOn.value = on;
        p.uniforms.dwSkyProbe.value = probe;
        const baked = bakedMapFor(moon.gfxId, 'moon disc', () => ({ kind: 'moon', params: moon.params }), p);
        if (baked && m.map !== baked) { m.map = baked; m.needsUpdate = true; }
        scaleMoon(moon);
      }
      for (let i = 0; i < suns.length; i++) {
        const sun = suns[i];
        const m = materialsOf(sun.mesh)[0] as MapMaterial;
        const p = patched.get(m) ?? patch(m, 'disc');
        p.seen = frame;
        p.uniforms.dwSkyOn.value = on;
        p.uniforms.dwSkyProbe.value = probe;
        const baked = bakedMapFor(sun.gfxId, 'sun', () => SUN_SPEC, p);
        if (baked && m.map !== baked) { m.map = baked; m.needsUpdate = true; }
      }
      // A material or mesh that left the group (a day-group rebuild) is restored and forgotten.
      for (const [m, p] of patched) if (p.seen !== frame) { restoreMaterial(p); patched.delete(m); }
      for (const [mesh, s] of scaled) if (s.seen !== frame) { restoreMesh(s); scaled.delete(mesh); }
      lastReason = !group ? 'no-sky' : domes.length + moons.length + suns.length === 0 ? 'no-targets' : on ? 'drawn' : 'sealed';
    };

    rt.pipeline.addFrameHook({ id: SKYDETAIL_HOOK_ID, before });
    rt.onEffects((e: Readonly<GfxEffects>) => {
      wanted = e.skydetail;
      if (!e.skydetail) restoreAll();
    });
    rt.debugSwitch(SKYDETAIL_DEBUG_PROBE, (v) => {
      probe = v ? 1 : 0;
      for (const p of patched.values()) p.uniforms.dwSkyProbe.value = probe;
    });
    rt.debugInfo(SKYDETAIL_DEBUG_INFO, () => ({
      wanted, lastReason, error: lastError, probe: probe === 1,
      // gfx-ab's warm step waits while any report says pending (WARM_PENDING_JS): a capture never shows a half-baked moon.
      pending: wanted && [...liveBakes].some((b) => b.state === 'pending'),
      domes: [...patched.values()].filter((p) => p.kind === 'dome').length,
      discs: [...patched.values()].filter((p) => p.kind === 'disc').length,
      scaled: scaled.size,
      bakes: [...liveBakes].map((b) => ({ gfxId: `0x${b.gfxId.toString(16).padStart(8, '0')}`, state: b.state, ms: Math.round(b.ms), size: b.width, fnv: b.fnv, error: b.error })),
    }));

    opts.onCreated?.({
      get patched() { return [...patched.keys()]; },
      get scaled() { return [...scaled.keys()]; },
      get wanted() { return wanted; },
      idle: async () => { while (pending.size) await Promise.all([...pending]); },
    });
  };
}

export const installSkyDetail: GfxFeatureInstaller = createSkyDetailInstaller();
