/**
 * Enhanced water, track 1S (dreamweave/gfx/water/patch.ts, materials.ts, uniforms.ts, index.ts): the fragment patch
 * on real retail-lit landscape materials (with and without the landscape detail pass and the Enhanced scaffold), the
 * patch lifecycle (chosen level patches, active level writes uniforms only, level 0 restores exactly), the shared
 * uniforms, role 3's compositing and the output clamp. Every assertion calls the shipped functions or inspects the
 * GLSL they generate; no source text is read.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { installEnhancedGraphics, GFX_DEBUG_TOOLS, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxEffects, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxFrameContext, GfxFrameHook } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../packages/renderer/src/dreamweave/gfx/runtime.js';
import { createRetailShaderRegistry } from '../packages/renderer/src/dreamweave/gfx/shaderRegistry.js';
import { DW_LIGHT_CEILING_HDR, DW_SOURCE_RAMP } from '../packages/renderer/src/dreamweave/gfx/uniforms.js';
import { applyRetailLighting, setRetailShaderExtension } from '../packages/renderer/src/models/RetailLighting.js';
import { detailTexturing } from '../packages/renderer/src/models/DetailTexturing.js';
import {
  WATER_CACHE_PREFIX, WATER_DEBUG_INFO, WATER_DEBUG_PROBE, WATER_HOOK_ID, WATER_ROLE, WATER_UNIFORMS, waterCacheSuffix,
  type WaterLevel, type WaterUniformName,
} from '../packages/renderer/src/dreamweave/gfx/water/contract.js';
import { recordTerrainMaterial, resetWaterMaterialsForTests, waterMaterials } from '../packages/renderer/src/dreamweave/gfx/water/registry.js';
import {
  countAnchor, GLSL_WA_CLAMP_OUT, GLSL_WA_FOAM_ALPHA, GLSL_WA_FOAM_RGB, landFoamComposite, patchWaterFragment,
  WATER_MAP_ANCHOR, WATER_MAP_CALL, waterFragmentPars, WATER_PARS_ANCHOR, WATER_SHADE_ANCHOR, WATER_SHADE_CALL, WaterAnchorError,
  waterAnchorsFor, waterClampOut, type WaterPatchOptions,
} from '../packages/renderer/src/dreamweave/gfx/water/patch.js';
import { createWaterPatchFeature, createWaterPatchLifecycle, patchesAt } from '../packages/renderer/src/dreamweave/gfx/water/materials.js';
import {
  positiveMod, setWaterFieldSource, WATER_CELLS_DUMMY, WATER_FIELD_DUMMY, WATER_MIRROR_DUMMY, WATER_TINTS,
  waterFieldSource, waterFoamUniformOf, waterTintUniformOf, waterUniforms, writeWaterFrameUniforms,
} from '../packages/renderer/src/dreamweave/gfx/water/uniforms.js';
import { createWaterInstaller, WATER_MIRROR_SWITCHES, type WaterFeature } from '../packages/renderer/src/dreamweave/gfx/water/index.js';
import { WATER_MIRROR_QUARTER_SCALE } from '../packages/renderer/src/dreamweave/gfx/water/mirror.js';
import { WATER_MIRROR_SCALE } from '../packages/renderer/src/dreamweave/gfx/water/constants.js';
import type { GfxTerrainBlock } from '../packages/renderer/src/dreamweave/gfx/env.js';
import { glslFunction } from './_harness/glslEval.ts';
import { createStubRenderer } from './_harness/stubGl.ts';

// ---------------------------------------------------------------- fixtures

const tex = (): THREE.DataTexture => new THREE.DataTexture(new Uint8Array(4 * 4 * 4), 4, 4);

type Info = { terrainType: number; role: 'base' | 'blend'; coarse: boolean };

/** A terrain material as TerrainRenderer makes it (retail lit, 'landscape'), recorded with the registry. */
function terrainMaterial(info: Info, record = true): THREE.MeshLambertMaterial {
  const m = info.role === 'base'
    ? new THREE.MeshLambertMaterial({ map: tex(), side: THREE.DoubleSide })
    : new THREE.MeshLambertMaterial({ map: tex(), alphaMap: tex(), transparent: true, depthWrite: false, side: THREE.DoubleSide });
  applyRetailLighting(m, 'landscape');
  if (record) recordTerrainMaterial(m, info);
  return m;
}

const RUNNING_BASE: Info = { terrainType: 0x10, role: 'base', coarse: false };
const SEA_BASE: Info = { terrainType: 0x14, role: 'base', coarse: false };
const FRESH_OVERLAY: Info = { terrainType: 0x11, role: 'blend', coarse: false };
const LAND_OVERLAY: Info = { terrainType: 0x01, role: 'blend', coarse: false };
const LAND_BASE: Info = { terrainType: 0x01, role: 'base', coarse: false };
const COARSE_LAND_OVERLAY: Info = { terrainType: 0x02, role: 'blend', coarse: true };

/** Compile a material's sources the way three.js hands them to onBeforeCompile. */
function compile(m: THREE.Material) {
  const shader = {
    uniforms: {} as Record<string, THREE.IUniform>,
    defines: {},
    vertexShader: THREE.ShaderLib.lambert.vertexShader,
    fragmentShader: THREE.ShaderLib.lambert.fragmentShader,
  };
  m.onBeforeCompile(shader as never, null as never);
  return shader;
}

const EFFECTS: Record<WaterLevel, Readonly<GfxEffects>> = {
  0: NO_EFFECTS,
  1: { ...NO_EFFECTS, water: true },
  2: { ...NO_EFFECTS, water: true, waterdetail: true },
  3: { ...NO_EFFECTS, water: true, waterdetail: true, watermirror: true },
};

/** Own-property snapshot of what the patch may touch. */
function snapshot(m: THREE.Material) {
  const own = (k: string) => Object.prototype.hasOwnProperty.call(m, k);
  return {
    onBeforeCompile: m.onBeforeCompile, ownCompile: own('onBeforeCompile'),
    customProgramCacheKey: m.customProgramCacheKey, ownKey: own('customProgramCacheKey'),
    key: m.customProgramCacheKey(), keys: Object.keys(m).sort(),
  };
}

function disposeCounter(m: THREE.Material): { n: number } {
  const c = { n: 0 };
  m.addEventListener('dispose', () => { c.n++; });
  return c;
}

function resetShared(): void {
  waterUniforms.dwWaLevel.value = 0;
  waterUniforms.dwWaProbe.value = 0;
  waterUniforms.dwWaSun.value.set(0, 0, 0);
  setWaterFieldSource(null);
}

beforeEach(() => { resetWaterMaterialsForTests(); resetShared(); });
afterEach(() => { resetWaterMaterialsForTests(); resetShared(); });

// ---------------------------------------------------------------- anchors

describe('water patch: anchors on real retail landscape shaders', () => {
  const variants: Array<{ name: string; setup: () => () => void }> = [
    { name: 'retail', setup: () => () => {} },
    {
      name: 'landscape detail pass',
      setup: () => { detailTexturing.setLandscapeRule({ fadeMinZ: 20, fadeMaxZ: 80 }); return () => detailTexturing.setLandscapeRule(null); },
    },
    {
      name: 'Enhanced scaffold extension',
      setup: () => {
        const reg = createRetailShaderRegistry();
        setRetailShaderExtension(reg.extension(), reg.cacheKey());
        return () => setRetailShaderExtension(null);
      },
    },
  ];
  for (const v of variants) {
    it(`each anchor is present exactly once and spliced exactly once (${v.name})`, () => {
      const undo = v.setup();
      try {
        for (const [info, role] of [[SEA_BASE, 1], [FRESH_OVERLAY, 2], [LAND_OVERLAY, 3]] as const) {
          const m = terrainMaterial(info, false);
          const retailFs = compile(m).fragmentShader;
          if (v.name === 'landscape detail pass') expect(retailFs).toContain('acLandDetail');
          if (v.name === 'Enhanced scaffold extension') expect(retailFs).toContain('dwRawLight');
          for (const a of waterAnchorsFor(role)) expect(countAnchor(retailFs, a)).toBe(1);
          for (const tier of [1, 2, 3] as const) {
            const fs = patchWaterFragment(retailFs, { role, tier, running: false });
            expect(countAnchor(fs, WATER_SHADE_CALL + WATER_SHADE_ANCHOR)).toBe(1);
            expect(countAnchor(fs, WATER_PARS_ANCHOR)).toBe(1);
            expect(countAnchor(fs, 'void dwWaShade(')).toBe(1);
            expect(fs.startsWith(`#define DW_WA_ROLE ${role}\n#define DW_WA_TIER ${tier}\n`)).toBe(true);
            if (role === 3) {
              expect([countAnchor(fs, WATER_MAP_ANCHOR), countAnchor(fs, WATER_MAP_CALL)]).toEqual([1, 0]);
            } else {
              // The only map sample left is inside dwWaMap itself (retail fallback at level 0, plus the flow taps).
              expect(countAnchor(fs, WATER_MAP_CALL)).toBe(1);
              expect(countAnchor(fs.slice(fs.indexOf(WATER_PARS_ANCHOR)), WATER_MAP_ANCHOR)).toBe(0);
            }
          }
        }
      } finally { undo(); }
    });
  }

  it('a missing or repeated anchor throws WaterAnchorError naming it, before changing anything', () => {
    const fs = compile(terrainMaterial(SEA_BASE, false)).fragmentShader;
    const o: WaterPatchOptions = { role: 1, tier: 2, running: false };
    for (const a of waterAnchorsFor(1)) {
      const missing = fs.split(a).join('/* gone */');
      const doubled = fs.replace(a, `${a}\n${a}`);
      for (const [src, n] of [[missing, 0], [doubled, 2]] as const) {
        let err: unknown = null;
        try { patchWaterFragment(src, o); } catch (e) { err = e; }
        expect(err).toBeInstanceOf(WaterAnchorError);
        expect([(err as WaterAnchorError).anchor, (err as WaterAnchorError).count]).toEqual([a, n]);
      }
    }
  });

  it('DW_WA_RUNNING is defined exactly for running materials', () => {
    const fs = compile(terrainMaterial(RUNNING_BASE, false)).fragmentShader;
    expect(patchWaterFragment(fs, { role: 1, tier: 1, running: true })).toContain('#define DW_WA_RUNNING\n');
    expect(patchWaterFragment(fs, { role: 1, tier: 1, running: false })).not.toContain('#define DW_WA_RUNNING');
  });
});

// ---------------------------------------------------------------- lifecycle

describe('water patch: lifecycle', () => {
  it('a material whose anchor is missing stays retail and records the error', () => {
    // Not retail lit: no sampler-bias map sample, so the map anchor is absent.
    const plain = new THREE.MeshLambertMaterial({ map: tex() });
    recordTerrainMaterial(plain, SEA_BASE);
    const twin = new THREE.MeshLambertMaterial({ map: tex() });
    const life = createWaterPatchLifecycle();
    life.setCompiled(2);
    const sh = compile(plain);
    expect(sh.fragmentShader).toBe(compile(twin).fragmentShader);
    expect(Object.keys(sh.uniforms).some((k) => k.startsWith('dwWa'))).toBe(false);
    expect(life.entries()[0].status).toBe('failed');
    expect(life.entries()[0].error).toContain(WATER_MAP_ANCHOR);
    expect(life.lastError).toContain(WATER_MAP_ANCHOR);
  });

  it('patches roles 1-3 with the suffix of their role and the compiled tier; role 3 only from Medium; never role 0', () => {
    const run = terrainMaterial(RUNNING_BASE);
    const sea = terrainMaterial(SEA_BASE);
    const ov = terrainMaterial(FRESH_OVERLAY);
    const land = terrainMaterial(LAND_OVERLAY);
    const landBase = terrainMaterial(LAND_BASE);
    const coarseLand = terrainMaterial(COARSE_LAND_OVERLAY);
    const retailKey = landBase.customProgramCacheKey();
    const life = createWaterPatchLifecycle();
    for (const tier of [1, 2, 3] as const) {
      life.setCompiled(tier);
      expect(run.customProgramCacheKey()).toBe(retailKey + waterCacheSuffix(1, tier, true));
      expect(sea.customProgramCacheKey()).toBe(retailKey + waterCacheSuffix(1, tier, false));
      expect(ov.customProgramCacheKey()).toBe(retailKey + waterCacheSuffix(2, tier, false));
      expect(land.customProgramCacheKey()).toBe(tier >= 2 ? retailKey + waterCacheSuffix(3, tier, false) : retailKey);
      expect(landBase.customProgramCacheKey()).toBe(retailKey);
      expect(coarseLand.customProgramCacheKey()).toBe(retailKey);
      expect(life.entries().map((e) => e.suffix).sort()).toEqual([
        `${WATER_CACHE_PREFIX}1${tier}`, `${WATER_CACHE_PREFIX}1${tier}r`, `${WATER_CACHE_PREFIX}2${tier}`,
        ...(tier >= 2 ? [`${WATER_CACHE_PREFIX}3${tier}`] : []),
      ].sort());
    }
    expect([patchesAt({ role: WATER_ROLE.landOverlay }, 1), patchesAt({ role: WATER_ROLE.none }, 3), patchesAt({ role: 1 }, 0)]).toEqual([false, false, false]);
  });

  it('a chosen change re-patches (new program); a shed changes uniforms only (no needsUpdate, no hook or key change)', () => {
    const sea = terrainMaterial(SEA_BASE);
    const f = createWaterPatchFeature();
    f.onEffects(EFFECTS[3], EFFECTS[3]);
    const v0 = sea.version;
    const hook = sea.onBeforeCompile, key = sea.customProgramCacheKey();
    expect(waterUniforms.dwWaLevel.value).toBe(3);
    // Shed High -> Medium: chosen stays High.
    f.onEffects(EFFECTS[2], EFFECTS[3]);
    expect([sea.version, sea.onBeforeCompile, sea.customProgramCacheKey(), f.lifecycle.compiled]).toEqual([v0, hook, key, 3]);
    expect(waterUniforms.dwWaLevel.value).toBe(2);
    // Shed Medium -> Low.
    f.onEffects(EFFECTS[1], EFFECTS[3]);
    expect([sea.version, sea.customProgramCacheKey()]).toEqual([v0, key]);
    expect(waterUniforms.dwWaLevel.value).toBe(1);
    // Chosen High -> Medium: re-patched.
    const disposed = disposeCounter(sea);
    f.onEffects(EFFECTS[2], EFFECTS[2]);
    expect(sea.version).toBeGreaterThan(v0);
    expect(disposed.n).toBe(1);
    expect(sea.customProgramCacheKey().endsWith(waterCacheSuffix(1, 2, false))).toBe(true);
    expect(f.lifecycle.compiled).toBe(2);
  });

  it('NO_EFFECTS restores every material own-property-exact and forgets its programs', () => {
    const sea = terrainMaterial(SEA_BASE);
    const land = terrainMaterial(LAND_OVERLAY);
    // A material with inherited (prototype) hooks only: the restore must delete, not assign.
    const proto = new THREE.MeshLambertMaterial({ map: tex() });
    recordTerrainMaterial(proto, { terrainType: 0x12, role: 'base', coarse: true });
    const counters = [sea, land, proto].map(disposeCounter);
    const before = [sea, land, proto].map(snapshot);
    expect(before[2].ownCompile).toBe(false);
    const f = createWaterPatchFeature();
    f.onEffects(EFFECTS[3], EFFECTS[3]);
    expect([sea, land, proto].map((m) => m.customProgramCacheKey().includes(WATER_CACHE_PREFIX))).toEqual([true, true, true]);
    f.onEffects(NO_EFFECTS, NO_EFFECTS);
    expect([sea, land, proto].map(snapshot)).toEqual(before);
    expect(counters.map((c) => c.n)).toEqual([1, 1, 1]);
    expect(f.lifecycle.entries()).toEqual([]);
    expect(waterUniforms.dwWaLevel.value).toBe(0);
  });

  it('the uniform objects are identical across patch cycles (shared singletons and the per-material tint)', () => {
    const ov = terrainMaterial(FRESH_OVERLAY);
    const f = createWaterPatchFeature();
    const cycles: Array<Record<string, THREE.IUniform>> = [];
    for (const lvl of [2, 0, 3, 1, 0, 2] as const) {
      f.onEffects(EFFECTS[lvl], EFFECTS[lvl]);
      if (lvl !== 0) cycles.push(compile(ov).uniforms);
    }
    const names = Object.keys(WATER_UNIFORMS) as WaterUniformName[];
    for (const u of cycles) {
      for (const n of names) {
        expect(u[n], n).toBeDefined();
        const want = n === 'dwWaTint' ? waterTintUniformOf(ov, 0x11) : n === 'dwWaFoam' ? waterFoamUniformOf(ov)
          : waterUniforms[n as Exclude<WaterUniformName, 'dwWaTint' | 'dwWaFoam'>];
        expect(u[n], n).toBe(want);
      }
    }
    expect(waterTintUniformOf(ov, 0x11).value.toArray()).toEqual([...WATER_TINTS.fresh]);
  });

  it('dwWaFoam is 1 on fine role 2 and role 3 materials and 0 on coarse ones and on role 1; the GLSL gates both foam terms by it', () => {
    const mats = [
      terrainMaterial(SEA_BASE), terrainMaterial(FRESH_OVERLAY), terrainMaterial({ ...FRESH_OVERLAY, coarse: true }),
      terrainMaterial(LAND_OVERLAY), terrainMaterial({ terrainType: 0x11, role: 'base', coarse: true }),
    ];
    const life = createWaterPatchLifecycle();
    life.setCompiled(2);
    const us = mats.map((m) => compile(m).uniforms);
    expect(us.map((u) => (u.dwWaFoam as { value: number }).value)).toEqual([0, 1, 0, 1, 0]);
    us.forEach((u, i) => expect(u.dwWaFoam).toBe(waterFoamUniformOf(mats[i])));
    const fs0 = compile(terrainMaterial(SEA_BASE, false)).fragmentShader;
    for (const role of [2, 3] as const) {
      const fs = patchWaterFragment(fs0, { role, tier: 2, running: false });
      const lines = fs.split('\n').filter((l) => /float fw = dwWaFoamWeight\(/.test(l));
      expect(lines.length).toBe(2); // one per role branch; the preprocessor keeps one
      expect(lines.every((l) => l.trim().endsWith('* dwWaFoam;'))).toBe(true);
    }
  });

  it('a material recorded later is patched on the next before', () => {
    const f = createWaterPatchFeature();
    f.onEffects(EFFECTS[2], EFFECTS[2]);
    const late = terrainMaterial(SEA_BASE);
    expect(late.customProgramCacheKey().includes(WATER_CACHE_PREFIX)).toBe(false);
    f.before(frameCtx());
    expect(late.customProgramCacheKey().endsWith(waterCacheSuffix(1, 2, false))).toBe(true);
    expect(f.lifecycle.entries().map((e) => e.material)).toEqual([late]);
  });

  it('a throw in before leaves the uniforms off', () => {
    terrainMaterial(SEA_BASE);
    const f = createWaterPatchFeature();
    f.onEffects(EFFECTS[2], EFFECTS[2]);
    expect(waterUniforms.dwWaLevel.value).toBe(2);
    const env = { ...NULL_ENV, cloudTime: () => { throw new Error('boom'); } };
    expect(() => f.before(frameCtx(env))).toThrow('boom');
    expect(waterUniforms.dwWaLevel.value).toBe(0);
  });
});

// ---------------------------------------------------------------- uniforms

function frameCtx(env: GfxWorldEnv = NULL_ENV, camPos: [number, number, number] = [0, 0, 0]): GfxFrameContext {
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(...camPos);
  return { renderer: null as never, scene: new THREE.Scene(), camera, effects: NO_EFFECTS, env, frame: 1 };
}

describe('water patch: per-frame uniforms', () => {
  it('writes time, level, camera y, noise offset (camera x/z mod 384, double precision), sky and the sun glint', () => {
    const sun = new THREE.DirectionalLight(new THREE.Color(1, 0.9, 0.8), 1);
    sun.position.set(0, 1, 0);
    sun.target.position.set(0, 0, 0);
    const sky = { horizon: new THREE.Color(0.5, 0.6, 0.7), zenith: new THREE.Color(0.2, 0.3, 0.4) };
    writeWaterFrameUniforms({ time: 123.5, activeLevel: 2, cameraX: 31104.25, cameraY: 57, cameraZ: -10.5, sky, sun });
    const u = waterUniforms;
    expect([u.dwWaTime.value, u.dwWaLevel.value, u.dwWaCamY.value]).toEqual([123.5, 2, 57]);
    expect(u.dwWaNoiseOff.value.x).toBeCloseTo(31104.25 - 81 * 384, 9);
    expect(u.dwWaNoiseOff.value.y).toBeCloseTo(384 - 10.5, 9);
    expect(positiveMod(-768, 384)).toBe(0);
    expect(u.dwWaSkyH.value.toArray()).toEqual([0.5, 0.6, 0.7]);
    expect(u.dwWaSkyZ.value.toArray()).toEqual([0.2, 0.3, 0.4]);
    expect(u.dwWaSunDir.value.toArray()).toEqual([0, 1, 0]);
    expect(u.dwWaSun.value.toArray().map((x) => +x.toFixed(6))).toEqual([1, 0.9, 0.8]);
    // Sun at the horizon: no glint.
    sun.position.set(1, 0, 0);
    writeWaterFrameUniforms({ time: 0, activeLevel: 2, cameraX: 0, cameraY: 0, cameraZ: 0, sky: null, sun });
    expect(u.dwWaSun.value.toArray()).toEqual([0, 0, 0]);
    expect(u.dwWaSkyH.value.toArray()).toEqual([0.5, 0.6, 0.7]); // null sky keeps the last values
  });

  it('binds the field source (textures and xf at the camera) and falls back to the dummies without one', () => {
    const vertex = tex(), cell = tex();
    const calls: Array<[number, number]> = [];
    setWaterFieldSource({ vertex, cell, xf: (x, z) => { calls.push([x, z]); return [1, 2, 1 / 424, 0.5]; } });
    expect(waterFieldSource()?.vertex).toBe(vertex);
    writeWaterFrameUniforms({ time: 0, activeLevel: 1, cameraX: 10, cameraY: 0, cameraZ: 20, sky: null, sun: null });
    expect(calls).toEqual([[10, 20]]);
    expect([waterUniforms.dwWaField.value, waterUniforms.dwWaCells.value]).toEqual([vertex, cell]);
    expect(waterUniforms.dwWaFieldXf.value.toArray()).toEqual([1, 2, 1 / 424, 0.5]);
    setWaterFieldSource(null);
    writeWaterFrameUniforms({ time: 0, activeLevel: 1, cameraX: 10, cameraY: 0, cameraZ: 20, sky: null, sun: null });
    expect(waterUniforms.dwWaField.value).toBe(WATER_FIELD_DUMMY);
    expect(waterUniforms.dwWaCells.value).toBe(WATER_CELLS_DUMMY);
    expect(waterUniforms.dwWaMirror.value).toBe(WATER_MIRROR_DUMMY);
    // The dummies: still water, no shore distance; a cell value that neither foam gate accepts; a transparent mirror.
    expect([...(WATER_FIELD_DUMMY.image.data as Uint8Array)]).toEqual([0, 0, 128, 128]);
    expect([...(WATER_CELLS_DUMMY.image.data as Uint8Array)]).toEqual([128]);
    expect([...(WATER_MIRROR_DUMMY.image.data as Uint8Array)]).toEqual([0, 0, 0, 0]);
  });

  it('the frame hook writes from the env and the camera world position', () => {
    terrainMaterial(SEA_BASE);
    const f = createWaterPatchFeature();
    f.onEffects(EFFECTS[1], EFFECTS[2]);
    const env = { ...NULL_ENV, cloudTime: () => 42 };
    f.before(frameCtx(env, [400, 12, -1]));
    expect([waterUniforms.dwWaTime.value, waterUniforms.dwWaLevel.value, waterUniforms.dwWaCamY.value]).toEqual([42, 1, 12]);
    expect(waterUniforms.dwWaNoiseOff.value.toArray()).toEqual([16, 383]);
  });
});

// ---------------------------------------------------------------- role 3 compositing and the clamp

describe('water patch: role 3 compositing and the output clamp', () => {
  const rgb = glslFunction(GLSL_WA_FOAM_RGB);
  const alpha = glslFunction(GLSL_WA_FOAM_ALPHA);

  it('the JS mirror gives the plan formula on unit values', () => {
    const r = (x: { rgb: number[]; alpha: number }) => ({ rgb: x.rgb.map((v) => +v.toFixed(9)), alpha: +x.alpha.toFixed(9) });
    // f' = 1 * (1 - 0.5) = 0.5; rgb = (land * 0.5 + foam * 0.5) / 1; alpha = 1.
    expect(r(landFoamComposite([0.2, 0.4, 0.6], 0.5, [1, 1, 1], 1))).toEqual({ rgb: [0.6, 0.7, 0.8], alpha: 1 });
    // Land fully transparent: pure foam at the foam weight.
    expect(r(landFoamComposite([0.2, 0.4, 0.6], 0, [1, 1, 1], 0.5))).toEqual({ rgb: [1, 1, 1], alpha: 0.5 });
    // Land opaque: foam has no room.
    expect(r(landFoamComposite([0.2, 0.4, 0.6], 1, [1, 1, 1], 1))).toEqual({ rgb: [0.2, 0.4, 0.6], alpha: 1 });
    // No foam: retail.
    expect(r(landFoamComposite([0.2, 0.4, 0.6], 0.3, [1, 1, 1], 0))).toEqual({ rgb: [0.2, 0.4, 0.6], alpha: 0.3 });
    // a = 0.25, f = 0.5: f' = 0.375, alpha = 0.625, rgb = (0.25 * land + 0.375 * foam) / 0.625.
    expect(r(landFoamComposite([0, 0.5, 1], 0.25, [1, 0, 0.5], 0.5))).toEqual({ rgb: [0.6, 0.2, 0.7], alpha: 0.625 });
  });

  it('the shipped GLSL computes exactly the JS mirror', () => {
    for (const [land, a, foam, fw] of [
      [[0.2, 0.4, 0.6], 0.5, [1, 1, 1], 1], [[0, 0.5, 1], 0.25, [1, 0, 0.5], 0.5], [[0.3, 0.3, 0.3], 0, [0.9, 0.9, 0.9], 0],
      [[0.7, 0.1, 0.2], 0.9, [0.8, 0.8, 0.8], 0.3], [[0.1, 0.2, 0.3], 0.6, [1, 1, 1], 0.75],
    ] as Array<[[number, number, number], number, [number, number, number], number]>) {
      const js = landFoamComposite(land, a, foam, fw);
      const g = rgb(land, a, foam, fw) as number[];
      g.forEach((v, i) => expect(v).toBeCloseTo(js.rgb[i], 12));
      expect(alpha(a, fw) as number).toBeCloseTo(js.alpha, 12);
    }
  });

  it('the output is clamped to dwWaCeil = DW_LIGHT_CEILING_HDR (1.3), below the composite restore ramp', () => {
    const clamp = glslFunction(GLSL_WA_CLAMP_OUT);
    const hi = waterUniforms.dwWaCeil.value;
    expect(hi).toBe(DW_LIGHT_CEILING_HDR);
    expect(hi).toBeLessThanOrEqual(1.3);
    expect(hi).toBeLessThan(DW_SOURCE_RAMP[0]);
    expect(clamp([2, 0.5, 1.31], hi)).toEqual([1.3, 0.5, 1.3]);
    expect(waterClampOut([2, 0.5, 1.31], hi)).toEqual([1.3, 0.5, 1.3]);
    // In the generated shader the clamp is the last write to the outgoing colour, for every role and tier.
    const fs0 = compile(terrainMaterial(SEA_BASE, false)).fragmentShader;
    for (const role of [1, 2, 3] as const) {
      for (const tier of [1, 2, 3] as const) {
        const fs = patchWaterFragment(fs0, { role, tier, running: false });
        const body = fs.slice(fs.indexOf('void dwWaShade('), fs.indexOf(WATER_PARS_ANCHOR));
        const writes = [...body.matchAll(/\boutgoing\s*[*+\-/]?=/g)].map((m) => m.index!);
        const CLAMPED = 'outgoing = acSRGBToLinear( dwWaClampOut( d, dwWaCeil ) );';
        // Every plain assignment is the clamped one (the depth tint's `*=` runs before the display-space shading).
        for (const m of body.matchAll(/\boutgoing\s*=[^;]*;/g)) expect(m[0]).toBe(CLAMPED);
        const last = body.lastIndexOf(CLAMPED);
        expect(last).toBeGreaterThan(0);
        expect(Math.max(...writes)).toBe(last);
      }
    }
  });
});

// ---------------------------------------------------------------- real three.js programs (stub GL)

/** Render one mesh with `m` on a real WebGLRenderer over the stub context; returns the shader sources three uploaded. */
function stubRig() {
  const { renderer, stub } = createStubRenderer(64, 64);
  const sources: string[] = [];
  (stub.gl as unknown as { shaderSource: (s: unknown, src: string) => void }).shaderSource = (_s, src) => { sources.push(src); };
  const scene = new THREE.Scene();
  scene.add(new THREE.DirectionalLight());
  scene.add(new THREE.AmbientLight());
  const geo = new THREE.PlaneGeometry(10, 10);
  geo.setAttribute('uv1', geo.getAttribute('uv'));
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(0, 5, 10);
  camera.lookAt(0, 0, 0);
  return {
    stub, sources,
    draw(m: THREE.Material) {
      const mesh = new THREE.Mesh(geo, m);
      scene.add(mesh);
      renderer.render(scene, camera);
      scene.remove(mesh);
    },
  };
}

/** The identifiers a fragment source declares (uniforms, functions, locals) and uses, for the dwWa* family. */
function undeclaredDwWa(fs: string): string[] {
  const code = fs.replace(/\/\/.*$/gm, '');
  const used = new Set([...code.matchAll(/\bdwWa\w*/g)].map((m) => m[0]));
  const declared = new Set<string>();
  for (const m of code.matchAll(/\b(?:uniform\s+)?(?:float|vec[234]|mat[34]|sampler2D|void|int)\s+(dwWa\w*)/g)) declared.add(m[1]);
  return [...used].filter((n) => !declared.has(n)).sort();
}

describe('water patch: real three.js programs (stub GL)', () => {
  it('three compiles the patched source; every dwWa identifier the patch uses is declared', () => {
    const rig = stubRig();
    for (const info of [RUNNING_BASE, FRESH_OVERLAY, LAND_OVERLAY]) terrainMaterial(info);
    const life = createWaterPatchLifecycle();
    for (const tier of [1, 2, 3] as const) {
      life.setCompiled(tier);
      for (const rec of waterMaterials.records()) {
        rig.sources.length = 0;
        rig.draw(rec.material);
        const fs = rig.sources.find((s) => s.includes('gl_FragColor') || s.includes('pc_fragColor'))!;
        expect(fs, `role ${rec.role} tier ${tier}`).toBeDefined();
        if (rec.role === 3 && tier === 1) { expect(fs).not.toContain('dwWaShade'); continue; }
        expect(fs).toContain(`#define DW_WA_ROLE ${rec.role}`);
        expect(undeclaredDwWa(fs), `role ${rec.role} tier ${tier}`).toEqual([]);
      }
      expect(life.entries().every((e) => e.status === 'patched')).toBe(true);
    }
  });

  it('a shed creates no program; a chosen change does', () => {
    const rig = stubRig();
    const sea = terrainMaterial(SEA_BASE);
    const f = createWaterPatchFeature();
    f.onEffects(EFFECTS[3], EFFECTS[3]);
    rig.draw(sea);
    rig.draw(sea);
    const created = rig.stub.log.programsCreated;
    f.onEffects(EFFECTS[2], EFFECTS[3]);
    rig.draw(sea);
    f.onEffects(EFFECTS[1], EFFECTS[3]);
    rig.draw(sea);
    expect(rig.stub.log.programsCreated).toBe(created);
    f.onEffects(EFFECTS[2], EFFECTS[2]);
    rig.draw(sea);
    expect(rig.stub.log.programsCreated).toBe(created + 1);
  });
});

// ---------------------------------------------------------------- the installer

function fakeController(chosen: GfxPreset) {
  const fx = (p: GfxPreset) => (p === 'classic' ? NO_EFFECTS : presetEffects(p));
  let state: GfxState = { chosen, active: chosen, effects: fx(chosen), chosenEffects: fx(chosen) };
  const subs = new Set<(s: GfxState) => void>();
  const set = (s: GfxState) => { state = s; for (const g of [...subs]) g(state); };
  const ctrl: GfxController & { shedTo(p: GfxPreset): void } = {
    get: () => state,
    subscribe: (g) => { subs.add(g); return () => { subs.delete(g); }; },
    setPreset: (p) => set({ chosen: p, active: p, effects: fx(p), chosenEffects: fx(p) }),
    setEffects: (patch) => set({ ...state, effects: { ...state.effects, ...patch }, chosenEffects: { ...state.chosenEffects, ...patch } }),
    shed: () => false,
    restore: () => false,
    shedTo: (p) => set({ ...state, active: p, effects: fx(p) }),
  };
  return ctrl;
}

describe('water installer', () => {
  it('registers the water hook, report and probe switch; patches by the chosen preset; uninstall restores', () => {
    const sea = terrainMaterial(SEA_BASE);
    const before = snapshot(sea);
    const host = { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null } as GfxSceneHost;
    const ctrl = fakeController('classic');
    let hook: GfxFrameHook | null = null;
    const installer = createWaterInstaller();
    const capture: GfxFeatureInstaller = (rt) => installer({
      ...rt,
      pipeline: { ...rt.pipeline, addFrameHook: (h) => { hook = h; return rt.pipeline.addFrameHook(h); } },
    });
    const bag: Record<string, unknown> = {};
    const inst = installEnhancedGraphics({ sceneManager: host, controller: ctrl, setShaderExtension: () => {}, features: [capture], debugBag: bag });
    try {
      const debug = bag[GFX_DEBUG_TOOLS] as GfxDebugTools;
      expect(inst.pipeline.frameHookIds).toContain(WATER_HOOK_ID);
      expect(snapshot(sea)).toEqual(before); // Classic: nothing patched
      ctrl.setPreset('high');
      expect(sea.customProgramCacheKey().endsWith(waterCacheSuffix(1, 3, false))).toBe(true);
      const key = sea.customProgramCacheKey();
      ctrl.shedTo('medium');
      expect(sea.customProgramCacheKey()).toBe(key);
      hook!.before!(frameCtx());
      expect(waterUniforms.dwWaLevel.value).toBe(2);
      expect(debug.set(WATER_DEBUG_PROBE, true)).toBe(true);
      expect(waterUniforms.dwWaProbe.value).toBe(1);
      expect(debug.info()[WATER_DEBUG_INFO]).toMatchObject({ level: 2, compiled: 3, patched: 1, probe: true, suffixes: [waterCacheSuffix(1, 3, false)] });
      debug.set(WATER_DEBUG_PROBE, false);
      ctrl.setPreset('classic');
      expect(snapshot(sea)).toEqual(before);
    } finally { inst.uninstall(); }
    expect(snapshot(sea)).toEqual(before);
  });
});

// ---------------------------------------------------------------- integration wiring (Step 3a)

/** A landblock whose every corner and cell is still fresh water at height 10. */
function lakeBlock(): GfxTerrainBlock {
  const positions = new Float32Array(81 * 3);
  for (let col = 0; col < 9; col++) for (let row = 0; row < 9; row++) positions.set([col * 24, 10, row * 24], (col * 9 + row) * 3);
  return { cellTerrainTypes: new Array(64).fill(0x11), cellCornerTerrainTypes: new Array(256).fill(0x11), geometry: { positions } };
}

describe('water installer: the field, the patch and the mirror wired together', () => {
  function wiredRig() {
    const host = { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null } as GfxSceneHost;
    const ctrl = fakeController('classic');
    const env = { ...NULL_ENV, radius: 1, blocks: new Map<number, GfxTerrainBlock>([[0x7f7fffff, lakeBlock()]]),
      terrainBlocks: () => env.blocks, terrainLoadRadius: () => env.radius } as GfxWorldEnv & { radius: number; blocks: Map<number, GfxTerrainBlock> };
    let hook: GfxFrameHook | null = null;
    let feature: WaterFeature | null = null;
    const installer = createWaterInstaller((f) => { feature = f; });
    const capture: GfxFeatureInstaller = (rt) => installer({
      ...rt,
      pipeline: { ...rt.pipeline, addFrameHook: (h) => { hook = h; return rt.pipeline.addFrameHook(h); } },
    });
    const bag: Record<string, unknown> = {};
    const inst = installEnhancedGraphics({ sceneManager: host, controller: ctrl, setShaderExtension: () => {}, env, features: [capture], debugBag: bag });
    return { ctrl, env, inst, hook: () => hook!, feature: () => feature!, debug: bag[GFX_DEBUG_TOOLS] as GfxDebugTools };
  }

  it('binds the field only while water is compiled, drains it in before, and follows a texture reallocation', () => {
    const r = wiredRig();
    try {
      expect(waterFieldSource()).toBeNull();
      r.ctrl.setPreset('medium');
      expect(waterFieldSource()).not.toBeNull();
      r.hook().before!(frameCtx(r.env));
      const f = r.feature().field!;
      expect(f.field.blockCount()).toBe(1);
      expect([waterUniforms.dwWaField.value, waterUniforms.dwWaCells.value]).toEqual([f.vertexTexture, f.cellTexture]);
      const first = f.vertexTexture, gen = f.generation;
      r.env.radius = 2; // a load-radius change reallocates the textures
      r.hook().before!(frameCtx(r.env));
      expect(f.generation).toBe(gen + 1);
      expect(f.vertexTexture).not.toBe(first);
      expect(waterUniforms.dwWaField.value).toBe(f.vertexTexture);
      expect(waterUniforms.dwWaFieldXf.value.z).toBe(1 / f.size);
      const info = r.debug.info()[WATER_DEBUG_INFO] as Record<string, unknown>;
      expect(Object.keys(info).sort()).toEqual(['compiled', 'error', 'failed', 'field', 'level', 'mirror', 'patched', 'probe', 'suffixes']);
      expect(info.field).toMatchObject({ blocks: 1, size: f.size, generation: gen + 1 });
      expect(info.mirror).toMatchObject({ rendered: false });
      r.ctrl.setPreset('classic');
      expect(waterFieldSource()).toBeNull();
    } finally { r.inst.uninstall(); }
  });

  it('the mirror writes the patch singletons: its after unbinds them to the shared dummy', () => {
    const r = wiredRig();
    try {
      r.ctrl.setPreset('high');
      const m = r.feature().mirror!;
      expect(m.dummy).toBe(WATER_MIRROR_DUMMY);
      waterUniforms.dwWaMirrorOn.value = 1;
      waterUniforms.dwWaMirror.value = tex();
      r.hook().after!(frameCtx(r.env));
      expect([waterUniforms.dwWaMirrorOn.value, waterUniforms.dwWaMirror.value]).toEqual([0, WATER_MIRROR_DUMMY]);
    } finally { r.inst.uninstall(); }
  });

  it('the three lever switches reach the mirror, turn back off, and outlive a Classic round trip', () => {
    const r = wiredRig();
    try {
      // Set before any mirror exists (Classic): applied when it is made.
      expect(r.debug.set(WATER_MIRROR_SWITCHES.quarterRes, true)).toBe(true);
      r.ctrl.setPreset('high');
      expect({ ...r.feature().mirror!.levers }).toEqual({ scale: WATER_MIRROR_QUARTER_SCALE, renderEvery: 1, buildings: true });
      expect(r.debug.set(WATER_MIRROR_SWITCHES.halfRate, true)).toBe(true);
      expect(r.debug.set(WATER_MIRROR_SWITCHES.terrainOnly, true)).toBe(true);
      expect({ ...r.feature().mirror!.levers }).toEqual({ scale: WATER_MIRROR_QUARTER_SCALE, renderEvery: 2, buildings: false });
      r.debug.set(WATER_MIRROR_SWITCHES.quarterRes, false);
      expect(r.feature().mirror!.levers.scale).toBe(WATER_MIRROR_SCALE);
      r.ctrl.setPreset('classic');
      r.ctrl.setPreset('high');
      expect({ ...r.feature().mirror!.levers }).toEqual({ scale: WATER_MIRROR_SCALE, renderEvery: 2, buildings: false });
    } finally { r.inst.uninstall(); }
  });

  it('Classic allocates nothing: no field (no N-sized texture) and no mirror until water is compiled; both go at level 0 and on uninstall', () => {
    const r = wiredRig();
    let radiusReads = 0;
    const read = r.env.terrainLoadRadius;
    r.env.terrainLoadRadius = () => { radiusReads++; return read(); };
    let uninstalled = false;
    try {
      r.hook().before!(frameCtx(r.env)); // a Classic-state frame (the pipeline never runs one, but it must stay cheap)
      expect([r.feature().field, r.feature().mirror, radiusReads, waterFieldSource()]).toEqual([null, null, 0, null]);
      expect((r.debug.info()[WATER_DEBUG_INFO] as Record<string, unknown>).field).toBeNull();
      r.ctrl.setPreset('low');
      const f = r.feature().field!;
      expect(radiusReads).toBeGreaterThan(0); // the field sized itself from the env
      const gone: string[] = [];
      f.vertexTexture.addEventListener('dispose', () => gone.push('vertex'));
      f.cellTexture.addEventListener('dispose', () => gone.push('cell'));
      r.ctrl.setPreset('classic');
      expect([r.feature().field, r.feature().mirror, waterFieldSource()]).toEqual([null, null, null]);
      expect(gone.sort()).toEqual(['cell', 'vertex']);
      r.ctrl.setPreset('high');
      const f2 = r.feature().field!;
      expect(f2).not.toBe(f);
      const gone2: string[] = [];
      f2.vertexTexture.addEventListener('dispose', () => gone2.push('vertex'));
      r.inst.uninstall();
      uninstalled = true;
      expect([r.feature().field, r.feature().mirror, gone2]).toEqual([null, null, ['vertex']]);
    } finally { if (!uninstalled) r.inst.uninstall(); }
  });
});

// ---------------------------------------------------------------- Step 3b review findings

describe('water patch: the program cache across patch cycles (per-material model)', () => {
  /**
   * three.js's per-material program cache (WebGLRenderer getProgram, three/src/renderers/WebGLRenderer.js:2187-2262):
   * one program per cache key; onBeforeCompile runs and the uniform set is installed only on a MISS, so the set in use
   * is the last miss's; the material's `dispose` event forgets all of it. draw(m) returns the uniform set in use.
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
  const live = (u: Record<string, THREE.IUniform>) => u.dwWaLevel === waterUniforms.dwWaLevel && u.dwWaTint !== undefined && u.dwWaFoam !== undefined;

  it('first compile patched -> NO_EFFECTS -> patched again: the patched uniforms are live at every patched step', () => {
    const draw = programSim();
    const ov = terrainMaterial(FRESH_OVERLAY);
    const f = createWaterPatchFeature();
    f.onEffects(EFFECTS[2], EFFECTS[2]);
    expect(live(draw(ov))).toBe(true); // the material's FIRST compile is patched
    f.onEffects(NO_EFFECTS, NO_EFFECTS);
    expect(live(draw(ov))).toBe(false); // retail
    f.onEffects(EFFECTS[2], EFFECTS[2]);
    expect(live(draw(ov))).toBe(true);
    f.onEffects(EFFECTS[3], EFFECTS[3]);
    expect(live(draw(ov))).toBe(true);
    f.onEffects(EFFECTS[2], EFFECTS[2]); // back to a key compiled before
    expect(live(draw(ov))).toBe(true);
  });

  it('a late-recorded material drawn retail first is patched live on the next before', () => {
    const draw = programSim();
    const f = createWaterPatchFeature();
    f.onEffects(EFFECTS[2], EFFECTS[2]);
    const late = terrainMaterial(SEA_BASE);
    expect(live(draw(late))).toBe(false); // drawn before the frame hook saw it
    f.before(frameCtx());
    expect(live(draw(late))).toBe(true);
    f.onEffects(NO_EFFECTS, NO_EFFECTS);
    expect(live(draw(late))).toBe(false);
    f.onEffects(EFFECTS[1], EFFECTS[1]);
    expect(live(draw(late))).toBe(true);
  });
});

describe('water patch: the registry and the lifecycle hold materials weakly', () => {
  it('a dropped material leaves records() and the patched list once collected (no dispose listener)', async () => {
    const v8 = await import('node:v8');
    const vm = await import('node:vm');
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const keep = terrainMaterial(SEA_BASE);
    const life = createWaterPatchLifecycle();
    life.setCompiled(2);
    (() => {
      const dropped = terrainMaterial(FRESH_OVERLAY);
      life.sync();
      expect(dropped.hasEventListener('dispose', () => {})).toBe(false);
    })();
    expect(waterMaterials.records()).toHaveLength(2);
    expect(life.entries()).toHaveLength(2);
    // WeakRef targets are kept to the end of the job that made or read them: yield, then collect.
    for (let i = 0; i < 5 && waterMaterials.records().length > 1; i++) { await new Promise((res) => setTimeout(res, 0)); gc(); }
    expect(waterMaterials.records().map((r) => r.material)).toEqual([keep]);
    expect(life.entries().map((e) => e.material)).toEqual([keep]);
  });
});

describe('water patch: review fixes in the GLSL', () => {
  it('role 3 samples the cell first and does every foam step (noise, OETF round trip, clamp) inside that one branch', () => {
    const pars = waterFragmentPars();
    const body = pars.slice(pars.indexOf('void dwWaShade('));
    const role3 = body.slice(body.indexOf('#if DW_WA_ROLE == 3'), body.indexOf('\t#else\n\tvec3 rel = dwWaRel();'));
    const branch = role3.indexOf('if ( dwWaCellAt( rel ) > 0.75 ) {');
    expect(branch).toBeGreaterThan(0);
    const close = role3.indexOf('\n\t}\n', branch);
    for (const step of ['dwWaFoamWeight(', 'sRGBTransferOETF(', 'dwWaFoamAlpha(', 'dwWaClampOut(', 'length( rel )']) {
      const at = role3.indexOf(step);
      expect(at, step).toBeGreaterThan(branch);
      expect(at, step).toBeLessThan(close);
    }
    // Before the branch: only the cheap gates and the offset.
    expect(role3.slice(0, branch)).not.toMatch(/dwWaNoised|dwWaFoamWeight|sRGBTransferOETF|outgoing\s*=/);
  });

  it('the mirror colour is un-premultiplied by its coverage before the mix (no silhouette halo)', () => {
    const pars = waterFragmentPars();
    expect(countAnchor(pars, 'refl = mix( refl, m.rgb / max( m.a, 0.001 ), mw );')).toBe(1);
    expect(pars).not.toContain('mix( refl, m.rgb, mw )');
  });
});

describe('water mirror: program lookups of shared materials (stub GL)', () => {
  it('a material drawn by the main scene and the carrier is looked up again in each render of a mirrored frame', () => {
    // The carrier's lights differ from the main scene's, and each scene keeps its own lights.state.version, so a
    // material shared by both takes the needsProgramChange path (three WebGLRenderer.js:2428) in each render.
    const { renderer } = createStubRenderer(64, 64);
    const main = new THREE.Scene();
    main.add(new THREE.DirectionalLight(), new THREE.AmbientLight(), new THREE.PointLight());
    const carrier = new THREE.Scene();
    carrier.add(new THREE.DirectionalLight(), new THREE.AmbientLight());
    const land = terrainMaterial(LAND_BASE, false);
    const geo = new THREE.PlaneGeometry(4, 4);
    main.add(new THREE.Mesh(geo, land));
    carrier.add(new THREE.Mesh(geo, land));
    const cam = new THREE.PerspectiveCamera();
    cam.position.set(0, 5, 10); cam.lookAt(0, 0, 0);
    const key = land.customProgramCacheKey;
    let lookups = 0;
    land.customProgramCacheKey = function (this: THREE.Material) { lookups++; return key.call(this); };
    const frame = (mirrored: boolean): number => {
      lookups = 0;
      if (mirrored) renderer.render(carrier, cam);
      renderer.render(main, cam);
      return lookups;
    };
    frame(true); frame(true); // warm: both programs compiled
    expect([frame(false), frame(false)]).toEqual([0, 0]); // main scene alone: no lookup
    const mirrored = [frame(true), frame(true), frame(true)];
    expect(mirrored).toEqual([2, 2, 2]); // one lookup per render, every mirrored frame
  });
});
