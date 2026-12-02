/**
 * Enhanced Graphics cloud detail (effect `clouds`, dreamweave/gfx/clouds): the noise, the erosion's fixed points,
 * the fragment patch, and the feature's lifecycle on real retail sky materials (patched only while on, restored
 * exactly when off). Every assertion calls the shipped functions (no source text is read).
 */
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { installEnhancedGraphics, GFX_DEBUG_TOOLS, GFX_FEATURES, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxFrameContext, GfxFrameHook } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../packages/renderer/src/dreamweave/gfx/runtime.js';
import { applyRetailLighting } from '../packages/renderer/src/models/RetailLighting.js';
import {
  CLOUD_NOISE_DRIFT, CLOUDS_CACHE_KEY, CLOUDS_DEBUG_INFO, CLOUDS_DEBUG_PROBE, CLOUDS_HOOK_ID, cloudMaterials, cloudUniformsOf, createCloudsInstaller, installClouds, type CloudsFeature,
} from '../packages/renderer/src/dreamweave/gfx/clouds/index.js';
import { buildCloudNoise, cloudNoiseAt, CLOUD_NOISE_SIZE, createCloudNoiseTexture } from '../packages/renderer/src/dreamweave/gfx/clouds/noise.js';
import { bsplineWeights, CLOUD_PATCH_MARK, erodeAlpha, patchCloudFragment } from '../packages/renderer/src/dreamweave/gfx/clouds/shader.js';
import { CLOUDS_PROBE_MIN_PCT, CLOUDS_TABLE, HOLTBURG_NOON_CLOUDS } from '../tools/lib/gfx-ab-expect/clouds.ts';
import { EXPECT_TABLES } from '../tools/lib/gfx-ab-expect/index.ts';
import { variantSpec } from '../tools/lib/gfx-ab-lib.ts';

// ---------------------------------------------------------------- fixtures

function fakeController(chosen: GfxPreset = 'classic'): GfxController {
  const fx = (p: GfxPreset) => (p === 'classic' ? NO_EFFECTS : presetEffects(p));
  let state: GfxState = { chosen, active: chosen, effects: fx(chosen), chosenEffects: fx(chosen) };
  const subs = new Set<(s: GfxState) => void>();
  const set = (s: GfxState) => { state = s; for (const f of [...subs]) f(state); };
  return {
    get: () => state,
    subscribe: (f) => { subs.add(f); return () => { subs.delete(f); }; },
    setPreset: (p) => set({ chosen: p, active: p, effects: fx(p), chosenEffects: fx(p) }),
    setEffects: (patch) => set({ ...state, effects: { ...state.effects, ...patch }, chosenEffects: { ...state.chosenEffects, ...patch } }),
    shed: () => false,
    restore: () => false,
  };
}

/** A retail-lit sky material over a cloned 256 x 256 map, as SkyboxRenderer builds a cloud layer's. */
function skyMaterial(opts: { fog?: boolean; anisotropy?: number } = {}): THREE.MeshLambertMaterial & { map: THREE.DataTexture } {
  const map = new THREE.DataTexture(new Uint8Array(256 * 256 * 4), 256, 256);
  map.anisotropy = opts.anisotropy ?? 1;
  const m = applyRetailLighting(new THREE.MeshLambertMaterial({ map, fog: opts.fog ?? false, transparent: false }), 'sky');
  return m as THREE.MeshLambertMaterial & { map: THREE.DataTexture };
}

function pivotWith(mat: THREE.Material, cloud: boolean): THREE.Group {
  const pivot = new THREE.Group();
  pivot.userData.skyCloud = cloud;
  const inner = new THREE.Group();
  inner.add(new THREE.Mesh(new THREE.BufferGeometry(), mat));
  pivot.add(inner);
  return pivot;
}

/** Compile a material's sources the way three.js hands them to onBeforeCompile. */
function compile(m: THREE.Material) {
  const shader = {
    uniforms: {} as Record<string, THREE.IUniform>,
    vertexShader: THREE.ShaderLib.lambert.vertexShader,
    fragmentShader: THREE.ShaderLib.lambert.fragmentShader,
  };
  m.onBeforeCompile(shader as never, null as never);
  return shader;
}

/**
 * three.js's per-material program cache (WebGLRenderer getProgram, three.module.js ~18260-18290): one program per
 * cache key; onBeforeCompile runs and the uniform set is installed only on a MISS, so the set in use is the last
 * miss's; the material's `dispose` event forgets all of it. Returns a draw(m) giving the uniform set in use.
 */
function programSim(): (m: THREE.Material) => Record<string, THREE.IUniform> {
  const state = new WeakMap<THREE.Material, { programs: Set<string>; active: Record<string, THREE.IUniform> | null }>();
  return (m) => {
    let st = state.get(m);
    if (!st) {
      st = { programs: new Set(), active: null };
      state.set(m, st);
      const onDispose = (): void => { m.removeEventListener('dispose', onDispose); state.delete(m); };
      m.addEventListener('dispose', onDispose);
    }
    const key = m.customProgramCacheKey();
    if (!st.programs.has(key)) { st.active = compile(m).uniforms; st.programs.add(key); }
    return st.active!;
  };
}

interface Rig {
  ctrl: GfxController;
  inst: ReturnType<typeof installEnhancedGraphics>;
  group: THREE.Group;
  cloud: ReturnType<typeof skyMaterial>;
  other: ReturnType<typeof skyMaterial>;
  env: GfxWorldEnv & { sealed: boolean; cloudT: number };
  debug: GfxDebugTools;
  feature: () => CloudsFeature;
  frame(): void;
}

function rig(preset: GfxPreset = 'classic', opts: { fog?: boolean } = {}): Rig {
  const host = { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null } as GfxSceneHost & { scene: THREE.Scene };
  const ctrl = fakeController(preset);
  const cloud = skyMaterial({ fog: opts.fog });
  const other = skyMaterial();
  const group = new THREE.Group();
  group.add(pivotWith(other, false), pivotWith(cloud, true));
  const sun = new THREE.DirectionalLight();
  sun.position.set(0, 200, 50);
  const env = { ...NULL_ENV, sealed: false, cloudT: 0, skyObjects: () => group, sealedInterior: () => env.sealed, sun: () => sun, cloudTime: () => env.cloudT } as Rig['env'];
  let hook: GfxFrameHook | null = null;
  let feature: CloudsFeature | null = null;
  const installer = createCloudsInstaller((f) => { feature = f; });
  const capture: GfxFeatureInstaller = (rt) => installer({
    ...rt,
    pipeline: {
      addPass: (p) => rt.pipeline.addPass(p),
      addCompositeStage: (s) => rt.pipeline.addCompositeStage(s),
      addFrameHook: (h) => { hook = h; return rt.pipeline.addFrameHook(h); },
    },
  });
  const bag: Record<string, unknown> = {};
  const inst = installEnhancedGraphics({ sceneManager: host, controller: ctrl, setShaderExtension: () => {}, env, features: [capture], debugBag: bag });
  const renderer = { capabilities: { getMaxAnisotropy: () => 16 } } as unknown as THREE.WebGLRenderer;
  return {
    ctrl, inst, group, cloud, other, env,
    debug: bag[GFX_DEBUG_TOOLS] as GfxDebugTools,
    feature: () => feature!,
    frame: () => {
      const ctx: GfxFrameContext = { renderer, scene: host.scene, camera: host.camera, effects: ctrl.get().effects, env, frame: 1 };
      hook!.before!(ctx);
    },
  };
}

/** Everything about a material and its map that the effect may touch. */
function snapshot(m: THREE.MeshLambertMaterial & { map: THREE.Texture }) {
  return {
    onBeforeCompile: m.onBeforeCompile,
    ownCompile: Object.prototype.hasOwnProperty.call(m, 'onBeforeCompile'),
    customProgramCacheKey: m.customProgramCacheKey,
    ownKey: Object.prototype.hasOwnProperty.call(m, 'customProgramCacheKey'),
    key: m.customProgramCacheKey(),
    map: m.map,
    anisotropy: m.map.anisotropy,
    fragment: compile(m).fragmentShader,
  };
}

// ---------------------------------------------------------------- noise and math

describe('clouds: the noise', () => {
  it('is deterministic: two builds are byte-identical', () => {
    const a = buildCloudNoise();
    const b = buildCloudNoise();
    expect(a.length).toBe(CLOUD_NOISE_SIZE * CLOUD_NOISE_SIZE * 4);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });

  it('tiles: the value one period past an edge is the value at the edge', () => {
    for (const y of [0, 17, 64, 127]) {
      expect(cloudNoiseAt(CLOUD_NOISE_SIZE, y)).toBeCloseTo(cloudNoiseAt(0, y), 12);
      expect(cloudNoiseAt(y, CLOUD_NOISE_SIZE)).toBeCloseTo(cloudNoiseAt(y, 0), 12);
    }
  });

  it('spans most of 0..255 (the erosion sees thin and thick noise)', () => {
    const a = buildCloudNoise();
    let lo = 255, hi = 0;
    for (let i = 0; i < a.length; i += 4) { lo = Math.min(lo, a[i]); hi = Math.max(hi, a[i]); }
    expect(lo).toBeLessThan(40);
    expect(hi).toBeGreaterThan(215);
  });

  it('the texture is repeat-wrapped data (no colour-space conversion)', () => {
    const t = createCloudNoiseTexture();
    expect([t.wrapS, t.wrapT, t.colorSpace]).toEqual([THREE.RepeatWrapping, THREE.RepeatWrapping, THREE.NoColorSpace]);
    t.dispose();
  });
});

describe('clouds: erosion and sampling math', () => {
  it('leaves alpha 0 (clear sky) and alpha 1 (dense cloud) exactly unchanged for every noise value', () => {
    for (let n = 0; n <= 1.0001; n += 0.05) {
      expect(erodeAlpha(0, n)).toBe(0);
      expect(erodeAlpha(1, n)).toBe(1);
    }
  });

  it('changes the partial band, thinning it where the noise is high', () => {
    expect(erodeAlpha(0.5, 1)).toBeLessThan(0.5);
    expect(erodeAlpha(0.5, 0)).toBeGreaterThan(0.5);
    for (let a = 0; a <= 1; a += 0.1) for (let n = 0; n <= 1; n += 0.1) {
      const e = erodeAlpha(a, n);
      expect(e).toBeGreaterThanOrEqual(0);
      expect(e).toBeLessThanOrEqual(1);
    }
  });

  it('over the shipped noise the erosion is coverage-neutral: the mean alpha of the partial band stays retail', () => {
    const noise = buildCloudNoise();
    for (const a of [0.25, 0.5, 0.75]) {
      let sum = 0, n = 0;
      for (let i = 0; i < noise.length; i += 4) { sum += erodeAlpha(a, noise[i] / 255); n++; }
      expect(Math.abs(sum / n - a)).toBeLessThan(0.01);
    }
  });

  it('the B-spline weights sum to 1 and are non-negative (a smoothing filter: no ringing)', () => {
    for (let f = 0; f <= 1; f += 0.125) {
      const w = bsplineWeights(f);
      expect(w.reduce((s, x) => s + x, 0)).toBeCloseTo(1, 12);
      for (const x of w) expect(x).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('clouds: the fragment patch', () => {
  it('patches the retail sky program (after RetailLighting and the sampler bias), keeping the retail line for dwCloudOn 0', () => {
    const fs = compile(skyMaterial()).fragmentShader;
    const p = patchCloudFragment(fs);
    expect(p).toContain(CLOUD_PATCH_MARK);
    expect(p).toContain('dwCloudBicubic( map, vMapUv )');
    expect(p).toContain('sampledDiffuseColor = texture2D( map, vMapUv, acMipBias );');
    expect(p).toContain('exp2( acMipBias )');
    expect(p.indexOf(CLOUD_PATCH_MARK)).toBeLessThan(p.indexOf('void main() {'));
    expect(patchCloudFragment(p)).toBe(p); // idempotent
  });

  it('throws when an anchor is missing (a three.js upgrade must not silently draw retail)', () => {
    expect(() => patchCloudFragment('void main() { gl_FragColor = vec4(1.0); }')).toThrow(/anchor/);
  });
});

// ---------------------------------------------------------------- the feature

describe('clouds: wiring', () => {
  it('clouds is an effect flag, off in Classic, on from Low', () => {
    expect(NO_EFFECTS.clouds).toBe(false);
    expect(presetEffects('classic').clouds).toBe(false);
    for (const p of ['low', 'medium', 'high'] as const) expect(presetEffects(p).clouds).toBe(true);
  });

  it('is a default feature and registers one hook, the probe switch and the clouds report', () => {
    expect(GFX_FEATURES).toContain(installClouds);
    const r = rig('low');
    try {
      expect(r.inst.pipeline.frameHookIds).toEqual(['scaffold', CLOUDS_HOOK_ID]);
      expect(Object.keys(r.debug.info())).toContain(CLOUDS_DEBUG_INFO);
      expect(r.debug.set(CLOUDS_DEBUG_PROBE, true)).toBe(true);
      expect(r.debug.set(CLOUDS_DEBUG_PROBE, false)).toBe(true);
    } finally { r.inst.uninstall(); }
  });

  it('cloudMaterials finds only the tagged cloud layers', () => {
    const r = rig();
    expect(cloudMaterials(r.group)).toEqual([r.cloud]);
    expect(cloudMaterials(null)).toEqual([]);
  });
});

describe('clouds: lifecycle', () => {
  it('patches the cloud layer (and only it) while on, and Classic restores the exact original state', () => {
    const r = rig('classic');
    const cloudBefore = snapshot(r.cloud);
    const otherBefore = snapshot(r.other);
    r.ctrl.setPreset('low');
    r.frame();
    // What the GPU gets while on: a patched program, its own cache key, the uniforms bound, max anisotropy.
    expect(r.feature().patched).toEqual([r.cloud]);
    expect(r.cloud.customProgramCacheKey()).toBe(cloudBefore.key + CLOUDS_CACHE_KEY);
    const on = compile(r.cloud);
    expect(on.fragmentShader).toContain(CLOUD_PATCH_MARK);
    expect(on.uniforms.dwCloudOn.value).toBe(1);
    expect(on.uniforms.dwCloudNoise.value).toBeInstanceOf(THREE.DataTexture);
    expect(on.uniforms.dwCloudTexel.value.toArray()).toEqual([1 / 256, 1 / 256, 256, 256]);
    expect(on.uniforms.acMipBias).toBeDefined(); // the retail patch still ran first
    expect(r.cloud.map.anisotropy).toBe(16);
    expect(snapshot(r.other)).toEqual(otherBefore); // the non-cloud sky material is untouched
    // Back to Classic: exactly as before.
    r.ctrl.setPreset('classic');
    expect(snapshot(r.cloud)).toEqual(cloudBefore);
    expect(r.feature().patched).toEqual([]);
    r.inst.uninstall();
  });

  it('an override turning clouds off restores too, and turning it back on patches again', () => {
    const r = rig('high');
    const before = snapshot(r.cloud);
    r.frame();
    expect(r.cloud.customProgramCacheKey()).toBe(before.key + CLOUDS_CACHE_KEY);
    r.ctrl.setEffects({ clouds: false });
    expect(snapshot(r.cloud)).toEqual(before);
    r.frame(); // off: nothing is patched
    expect(snapshot(r.cloud)).toEqual(before);
    r.ctrl.setEffects({ clouds: true });
    r.frame();
    expect(r.cloud.customProgramCacheKey()).toBe(before.key + CLOUDS_CACHE_KEY);
    r.inst.uninstall();
    expect(snapshot(r.cloud)).toEqual(before);
  });

  it('survives a day-group rebuild: a new cloud material is patched, the old one restored and forgotten', () => {
    const r = rig('low');
    r.frame();
    const old = r.cloud;
    const oldKeyFn = (() => { const m = skyMaterial(); return m.customProgramCacheKey(); })();
    const fresh = skyMaterial();
    const freshBefore = snapshot(fresh);
    r.group.clear();
    r.group.add(pivotWith(fresh, true));
    r.frame();
    expect(r.feature().patched).toEqual([fresh]);
    expect(fresh.customProgramCacheKey()).toBe(freshBefore.key + CLOUDS_CACHE_KEY);
    expect(old.customProgramCacheKey()).toBe(oldKeyFn); // restored
    r.ctrl.setPreset('classic');
    expect(snapshot(fresh)).toEqual(freshBefore);
    r.inst.uninstall();
  });

  it('stands down (retail sampling, no recompile) in a sealed interior and under the server fog override', () => {
    const r = rig('low');
    r.frame();
    const u = compile(r.cloud).uniforms;
    expect(u.dwCloudOn.value).toBe(1);
    r.env.sealed = true;
    r.frame();
    expect(u.dwCloudOn.value).toBe(0);
    r.env.sealed = false;
    r.cloud.fog = true;
    r.frame();
    expect(u.dwCloudOn.value).toBe(0);
    r.cloud.fog = false;
    r.frame();
    expect(u.dwCloudOn.value).toBe(1);
    r.inst.uninstall();
  });

  it('first compile patched -> Classic -> on again: the program in use carries the cloud uniforms, and the stand-down drives them', () => {
    // three.js installs a program's uniform set only on a program-cache MISS (per material); a HIT keeps the last
    // miss's set. Patched (miss) -> retail (miss) -> patched would be a HIT with the RETAIL set unless the restore
    // drops the material's programs (programs.ts forgetPrograms).
    const draw = programSim();
    const r = rig('low');
    r.frame();
    expect(draw(r.cloud).dwCloudOn).toBe(cloudUniformsOf(r.cloud).dwCloudOn); // miss 1: patched
    r.ctrl.setPreset('classic');
    expect(draw(r.cloud).dwCloudOn).toBeUndefined(); // miss 2: retail
    r.ctrl.setPreset('low');
    r.frame();
    const active = draw(r.cloud);
    expect(active.dwCloudOn).toBe(cloudUniformsOf(r.cloud).dwCloudOn);
    expect(active.dwCloudNoise).toBe(cloudUniformsOf(r.cloud).dwCloudNoise);
    r.env.sealed = true;
    r.frame();
    expect(active.dwCloudOn.value).toBe(0);
    r.env.sealed = false;
    r.frame();
    expect(active.dwCloudOn.value).toBe(1);
    r.debug.set(CLOUDS_DEBUG_PROBE, true);
    expect(active.dwCloudProbe.value).toBe(1);
    r.debug.set(CLOUDS_DEBUG_PROBE, false);
    r.inst.uninstall();
  });

  it('the noise drift follows the sky\'s cloud clock, not the wall clock (freezeTimeOfDay pins it)', () => {
    const r = rig('low');
    const spy = vi.spyOn(performance, 'now');
    try {
      r.env.cloudT = 40;
      spy.mockReturnValue(1000);
      r.frame();
      const u = compile(r.cloud).uniforms;
      const a = (u.dwCloudDrift.value as THREE.Vector2).clone();
      spy.mockReturnValue(987654);
      r.frame();
      expect((u.dwCloudDrift.value as THREE.Vector2).toArray()).toEqual(a.toArray());
      expect(a.x).toBeCloseTo((40 * CLOUD_NOISE_DRIFT[0]) % 1, 12);
      r.env.cloudT = 41;
      r.frame();
      expect((u.dwCloudDrift.value as THREE.Vector2).x).not.toBeCloseTo(a.x, 6);
    } finally { spy.mockRestore(); r.inst.uninstall(); }
  });

  it('the probe switch reaches the compiled uniform', () => {
    const r = rig('low');
    r.frame();
    const u = compile(r.cloud).uniforms;
    expect(u.dwCloudProbe.value).toBe(0);
    r.debug.set(CLOUDS_DEBUG_PROBE, true);
    expect(u.dwCloudProbe.value).toBe(1);
    r.debug.set(CLOUDS_DEBUG_PROBE, false);
    r.inst.uninstall();
  });

  it('the sun reaches the shader in view space, faded out below the horizon', () => {
    const r = rig('low');
    r.frame();
    const u = compile(r.cloud).uniforms;
    // The default camera looks down -z with y up: a sun high in the sky reads mostly +y in view space.
    expect(u.dwCloudSun.value).toBe(1);
    expect((u.dwCloudSunDir.value as THREE.Vector3).y).toBeGreaterThan(0.9);
    (r.env.sun() as THREE.DirectionalLight).position.set(0, -50, 200);
    r.frame();
    expect(u.dwCloudSun.value).toBe(0);
    r.inst.uninstall();
  });
});

describe('clouds: gfx-ab rows', () => {
  it('the clouds table is the base rows plus the cloud rows, with a probe row that must differ', () => {
    expect(EXPECT_TABLES.clouds.map((t) => t.id)).toEqual(['base', 'clouds']);
    const probe = CLOUDS_TABLE.rows.find((x) => x.b === 'fx:clouds-probe' && x.scene === HOLTBURG_NOON_CLOUDS.name)!;
    expect([probe.a, probe.expect, probe.minPctOver]).toEqual(['fx:clouds', 'differs', CLOUDS_PROBE_MIN_PCT]);
    expect(CLOUDS_TABLE.rows.find((x) => x.scene === 'dungeon' && x.b === 'fx:clouds')?.expect).toBe('identical');
    expect(variantSpec('fx:clouds-probe')).toEqual({ preset: 'high', effects: { ...NO_EFFECTS, clouds: true }, debug: { cloudsProbe: true } });
  });
});
