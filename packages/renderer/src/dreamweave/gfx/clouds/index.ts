/**
 * Enhanced Graphics: cloud detail (effect `clouds`, on from Low). Registers through the GfxRuntime only: one frame
 * hook, one debug switch (`cloudsProbe`, for gfx-ab) and one debug report (`clouds`).
 *
 * The retail cloud layers (sky objects that scroll their texture and are not weather; SkyboxRenderer tags their pivots
 * `userData.skyCloud`) keep their retail material, colour, coverage and lighting. While `clouds` is on, each of their
 * materials gets a second onBeforeCompile on top of its own (shader.ts: smooth B-spline sampling, noise-eroded edges,
 * a faint forward scatter toward the sun) and its cloned map gets the device's maximum anisotropy. Nothing else in the
 * sky is touched: the aniso effect's boost reaches only the textures registered with TextureSamplerPrefs, and these
 * per-layer clones are not.
 *
 * - before: reads the cloud materials of the sky group (scanned once per sky build). A material it has not seen is patched (the day
 *   group rebuild in SkyboxRenderer makes new ones; they are patched on their first frame), and one that left the
 *   group is restored and forgotten. Per material, `dwCloudOn` is 0 (the retail sampling line) while the viewer is in a
 *   sealed interior or the server fog override fogs the material (retail hides those layers under the override; the
 *   Veil stands down the same way), so neither rule needs a recompile.
 * - Effects without `clouds` (NO_EFFECTS on the way back to Classic, and an override turning it off): every patched
 *   material gets its own onBeforeCompile, customProgramCacheKey and map anisotropy back exactly, recompiles, and the
 *   noise texture is disposed.
 * Classic never attaches the pipeline, so none of this runs there (install.ts).
 */
import * as THREE from 'three';
import type { GfxEffects } from '../contract.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import { createCloudNoiseTexture } from './noise.js';
import { patchCloudFragment } from './shader.js';
import { forgetPrograms } from '../programs.js';

export const CLOUDS_HOOK_ID = 'clouds';
/** gfx-ab `fx:clouds-probe`: every fragment of a patched cloud layer draws flat magenta (alpha kept). */
export const CLOUDS_DEBUG_PROBE = 'cloudsProbe';
export const CLOUDS_DEBUG_INFO = 'clouds';
/** Program cache key suffix of a patched material. */
export const CLOUDS_CACHE_KEY = '|dwClouds';
/** Noise drift, noise-texture units per second of the sky's cloud clock (the noise is sampled at 8x the cloud uv). */
export const CLOUD_NOISE_DRIFT: readonly [number, number] = [0.011, 0.007];

type CompileHook = THREE.Material['onBeforeCompile'];
type KeyFn = THREE.Material['customProgramCacheKey'];

/**
 * The uniforms one material's patched program reads. three.js runs onBeforeCompile only on a program-cache MISS: a
 * material patched, restored and patched again finds its `|dwClouds` program still cached and keeps the uniform
 * objects of its FIRST compile. So these objects are made once per material and kept for its lifetime (a WeakMap,
 * never per patch), and the installer writes every value into them each frame; a fresh object per patch would be
 * written while the GPU went on reading the first one.
 */
export interface CloudUniforms {
  dwCloudOn: { value: number };
  dwCloudProbe: { value: number };
  dwCloudTexel: { value: THREE.Vector4 };
  dwCloudNoise: { value: THREE.Texture | null };
  dwCloudDrift: { value: THREE.Vector2 };
  dwCloudSunDir: { value: THREE.Vector3 };
  dwCloudSun: { value: number };
}

const materialUniforms = new WeakMap<THREE.Material, CloudUniforms>();

/** The material's uniform objects, made on first use and the same objects ever after. */
export function cloudUniformsOf(m: THREE.Material): CloudUniforms {
  let u = materialUniforms.get(m);
  if (!u) {
    u = {
      dwCloudOn: { value: 0 }, dwCloudProbe: { value: 0 }, dwCloudTexel: { value: new THREE.Vector4(1 / 256, 1 / 256, 256, 256) },
      dwCloudNoise: { value: null }, dwCloudDrift: { value: new THREE.Vector2() }, dwCloudSunDir: { value: new THREE.Vector3(0, 1, 0) },
      dwCloudSun: { value: 0 },
    };
    materialUniforms.set(m, u);
  }
  return u;
}

/** What a patched material had before, restored exactly when the effect goes off. */
interface Patched {
  material: THREE.Material & { map?: THREE.Texture | null; fog?: boolean };
  onBeforeCompile: CompileHook;
  ownCompile: boolean;
  customProgramCacheKey: KeyFn;
  ownKey: boolean;
  map: THREE.Texture | null;
  anisotropy: number;
  uniforms: CloudUniforms;
  seen: number;
}

export interface CloudsFeature {
  /** Patched materials now. */
  readonly patched: ReadonlyArray<THREE.Material>;
  /** Whether the effect is wanted (the last effects heard). */
  readonly wanted: boolean;
}

type CloudMaterial = THREE.Material & { map: THREE.Texture };

/** The last scan of a sky group: its children then, and the cloud materials found under them. */
const scanCache = new WeakMap<THREE.Object3D, { children: THREE.Object3D[]; mats: CloudMaterial[] }>();

function sameChildren(a: readonly THREE.Object3D[], b: readonly THREE.Object3D[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const EMPTY: readonly CloudMaterial[] = Object.freeze([]);

/**
 * The cloud-layer materials under the sky group: meshes under pivots tagged skyCloud, with a map. Scanned once per
 * sky build (SkyboxRenderer makes a new group, or new children, on a day-group change); every other call returns the
 * cached list without allocating.
 */
export function cloudMaterials(group: THREE.Object3D | null | undefined): readonly CloudMaterial[] {
  if (!group) return EMPTY;
  const hit = scanCache.get(group);
  if (hit && sameChildren(hit.children, group.children)) return hit.mats;
  const mats: CloudMaterial[] = [];
  for (const pivot of group.children) {
    if (pivot.userData.skyCloud !== true) continue;
    pivot.traverse((o) => {
      const mat = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
      if (!mat || !(o as THREE.Mesh).isMesh) return;
      for (const m of Array.isArray(mat) ? mat : [mat]) {
        const map = (m as { map?: THREE.Texture | null }).map;
        if (map && !mats.includes(m as CloudMaterial)) mats.push(m as CloudMaterial);
      }
    });
  }
  scanCache.set(group, { children: [...group.children], mats });
  return mats;
}

export function createCloudsInstaller(onCreated?: (f: CloudsFeature) => void): GfxFeatureInstaller {
  return (rt) => {
    let wanted = false;
    let frame = 0;
    let lastError: string | null = null;
    let lastReason = 'off';
    let maxAniso = 1;
    let probe = 0;
    const patched = new Map<THREE.Material, Patched>();
    let noise: THREE.DataTexture | null = null;
    const drift = new THREE.Vector2();
    const sunDir = new THREE.Vector3(0, 1, 0);
    let sunStrength = 0;
    const tmpInv = new THREE.Matrix4();

    const restore = (p: Patched): void => {
      const m = p.material;
      if (p.ownCompile) m.onBeforeCompile = p.onBeforeCompile;
      else delete (m as { onBeforeCompile?: CompileHook }).onBeforeCompile;
      if (p.ownKey) m.customProgramCacheKey = p.customProgramCacheKey;
      else delete (m as { customProgramCacheKey?: KeyFn }).customProgramCacheKey;
      if (p.map && p.map.anisotropy !== p.anisotropy) { p.map.anisotropy = p.anisotropy; p.map.needsUpdate = true; }
      p.uniforms.dwCloudOn.value = 0;
      forgetPrograms(m); // not just needsUpdate: see programs.ts (the next patch must be a program-cache miss)
    };

    const restoreAll = (): void => {
      for (const p of patched.values()) restore(p);
      patched.clear();
      if (noise) { noise.dispose(); noise = null; }
    };

    const patch = (m: CloudMaterial): Patched => {
      const own = (k: string): boolean => Object.prototype.hasOwnProperty.call(m, k);
      const map = m.map;
      const img = map.image as { width?: number; height?: number } | null;
      const w = img?.width || 256, h = img?.height || 256;
      const uniforms = cloudUniformsOf(m);
      uniforms.dwCloudTexel.value.set(1 / w, 1 / h, w, h);
      const p: Patched = {
        material: m, onBeforeCompile: m.onBeforeCompile, ownCompile: own('onBeforeCompile'),
        customProgramCacheKey: m.customProgramCacheKey, ownKey: own('customProgramCacheKey'),
        map, anisotropy: map.anisotropy, uniforms, seen: frame,
      };
      const prevCompile = p.onBeforeCompile;
      const prevKey = p.customProgramCacheKey;
      m.onBeforeCompile = function (this: THREE.Material, shader, renderer) {
        prevCompile.call(this, shader, renderer);
        try {
          shader.fragmentShader = patchCloudFragment(shader.fragmentShader);
          Object.assign(shader.uniforms, uniforms);
        } catch (err) {
          // Unpatched means retail: record why and draw the retail program.
          lastError = err instanceof Error ? err.message : String(err);
        }
      };
      m.customProgramCacheKey = function (this: THREE.Material) { return prevKey.call(this) + CLOUDS_CACHE_KEY; };
      m.needsUpdate = true;
      if (maxAniso > map.anisotropy) { map.anisotropy = maxAniso; map.needsUpdate = true; }
      patched.set(m, p);
      return p;
    };

    const before = (ctx: GfxFrameContext): void => {
      frame++;
      if (!wanted || !ctx.effects.clouds) { lastReason = 'off'; return; }
      const group = ctx.env.skyObjects();
      const mats = cloudMaterials(group);
      if (!noise) noise = createCloudNoiseTexture();
      try { maxAniso = Math.max(1, ctx.renderer.capabilities?.getMaxAnisotropy?.() ?? 1); } catch { maxAniso = 1; }
      const sealed = ctx.env.sealedInterior();
      // Values every patched program reads: the noise drift (by the sky's own cloud clock, so freezeTimeOfDay pins
      // it), and the sun in view space (the fragment's vViewPosition frame).
      const t = ctx.env.cloudTime();
      drift.set((t * CLOUD_NOISE_DRIFT[0]) % 1, (t * CLOUD_NOISE_DRIFT[1]) % 1);
      const sun = ctx.env.sun();
      if (sun) {
        sunDir.copy(sun.position).sub(sun.target.position);
        if (sunDir.lengthSq() > 0) sunDir.normalize();
        sunStrength = Math.min(1, Math.max(0, sunDir.y * 5));
        ctx.camera.updateMatrixWorld();
        tmpInv.copy(ctx.camera.matrixWorld).invert();
        sunDir.transformDirection(tmpInv);
      } else {
        sunStrength = 0;
      }
      for (let i = 0; i < mats.length; i++) {
        const m = mats[i];
        const p = patched.get(m) ?? patch(m);
        p.seen = frame;
        const u = p.uniforms;
        u.dwCloudOn.value = sealed || (m as { fog?: boolean }).fog === true ? 0 : 1;
        u.dwCloudProbe.value = probe;
        u.dwCloudNoise.value = noise;
        u.dwCloudDrift.value.copy(drift);
        u.dwCloudSunDir.value.copy(sunDir);
        u.dwCloudSun.value = sunStrength;
      }
      // A material that left the group (a day-group rebuild) is restored and forgotten.
      for (const [m, p] of patched) if (p.seen !== frame) { restore(p); patched.delete(m); }
      lastReason = mats.length === 0 ? (group ? 'no-clouds' : 'no-sky') : sealed ? 'sealed' : 'drawn';
    };

    rt.pipeline.addFrameHook({ id: CLOUDS_HOOK_ID, before });
    rt.onEffects((e: Readonly<GfxEffects>) => {
      wanted = e.clouds;
      if (!e.clouds) restoreAll();
    });
    rt.debugSwitch(CLOUDS_DEBUG_PROBE, (on) => {
      probe = on ? 1 : 0;
      for (const p of patched.values()) p.uniforms.dwCloudProbe.value = probe;
    });
    rt.debugInfo(CLOUDS_DEBUG_INFO, () => ({
      wanted, lastReason, patched: patched.size, error: lastError, maxAnisotropy: maxAniso, probe: probe === 1,
    }));

    onCreated?.({
      get patched() { return [...patched.keys()]; },
      get wanted() { return wanted; },
    });
  };
}

export const installClouds: GfxFeatureInstaller = createCloudsInstaller();
