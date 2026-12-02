/**
 * Enhanced water: the patch lifecycle over the recorded terrain materials (plan 3.3, "Lifecycle").
 *
 * - The COMPILED level (waterLevel of the chosen effects) decides the patch: when it changes, every recorded water
 *   material is restored and patched again with that tier's defines and cache suffix (`|dwWater:<role><tier><r?>`).
 *   Level 0 restores every material exactly (its own onBeforeCompile and customProgramCacheKey back, own-property
 *   aware) and drops its programs (forgetPrograms), so Classic and the restored state are retail.
 * - The ACTIVE level (waterLevel of the effects in force) only writes uniforms (`dwWaLevel`): a shed never touches a
 *   material, sets no needsUpdate and compiles nothing.
 * - Materials recorded later (a terrain rebuild, a coarse block's first material) are patched by the next `sync`
 *   (the frame hook's `before`).
 * - Role 3 (land overlays) draws foam only, a Medium term, so it is patched only at tiers 2 and 3: at Low its program
 *   would equal retail's.
 *
 * Each patched program gets every shared uniform (uniforms.ts singletons) plus its own `dwWaTint` and `dwWaFoam` (1 on
 * fine role 2 and role 3 materials, 0 on coarse ones: foam is fine-only), in every tier, so a
 * later program-cache hit on any of the material's programs still finds every name it reads.
 *
 * If an anchor is not present exactly once (a retail or three.js change), patchWaterFragment throws inside the
 * chained onBeforeCompile: the material compiles retail (under its suffixed key) and the error is recorded per
 * material and as `lastError`.
 *
 * Restore safety: forgetPrograms calls material.dispose(); terrain materials have no dispose listener (plan section 7).
 */
import type * as THREE from 'three';
import type { GfxEffects } from '../contract.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import { forgetPrograms } from '../programs.js';
import { WATER_ROLE, waterCacheSuffix, waterLevel, type WaterLevel } from './contract.js';
import { patchWaterFragment, type WaterPatchOptions, type WaterPatchRole, type WaterPatchTier } from './patch.js';
import { waterMaterials, type WaterMaterialRecord, type WaterMaterialRegistry } from './registry.js';
import {
  waterFoamUniformOf, waterTintUniformOf, waterUniforms, waterUniformsOff, writeWaterFrameUniforms, type WaterSharedUniforms,
} from './uniforms.js';

type CompileHook = THREE.Material['onBeforeCompile'];
type KeyFn = THREE.Material['customProgramCacheKey'];

/** What became of one patched material's last compile. */
export type WaterCompileStatus = 'pending' | 'patched' | 'failed';

/** One patched material, as the lifecycle reports it. */
export interface WaterPatchEntry {
  readonly material: THREE.Material;
  readonly role: WaterPatchRole;
  readonly tier: WaterPatchTier;
  readonly running: boolean;
  /** The cache-key suffix its programs carry. */
  readonly suffix: string;
  /** 'pending' until three.js compiles it; 'failed' means an anchor was missing and it draws retail. */
  readonly status: WaterCompileStatus;
  readonly error: string | null;
}

interface Patched {
  material: THREE.Material;
  onBeforeCompile: CompileHook;
  ownCompile: boolean;
  customProgramCacheKey: KeyFn;
  ownKey: boolean;
  entry: { -readonly [K in keyof WaterPatchEntry]: WaterPatchEntry[K] };
}

export interface WaterPatchLifecycle {
  /** The compiled level now (0: nothing patched). */
  readonly compiled: WaterLevel;
  /** Patch by a new compiled level: a change restores and re-patches every material; the same level does nothing. */
  setCompiled(level: WaterLevel): void;
  /** Patch the materials recorded since the last look (at the compiled level). Returns how many were patched. */
  sync(): number;
  /** Every patched material now. */
  entries(): readonly WaterPatchEntry[];
  /** The last anchor error, or null. */
  readonly lastError: string | null;
}

/** Whether a record is patched at a compiled tier. */
export function patchesAt(rec: Pick<WaterMaterialRecord, 'role'>, tier: WaterLevel): rec is Pick<WaterMaterialRecord, 'role'> & { role: WaterPatchRole } {
  if (tier === 0 || rec.role === WATER_ROLE.none) return false;
  return rec.role !== WATER_ROLE.landOverlay || tier >= 2;
}

export function createWaterPatchLifecycle(
  registry: WaterMaterialRegistry = waterMaterials,
  shared: Readonly<WaterSharedUniforms> = waterUniforms,
): WaterPatchLifecycle {
  let compiled: WaterLevel = 0;
  /**
   * Patched materials, held weakly like the registry: the entry is its material's WeakMap value, and the iteration list
   * holds WeakRefs (pruned as it is read), so a material TerrainRenderer dropped is collected while still "patched".
   */
  let patched = new WeakMap<THREE.Material, Patched>();
  let patchedList: WeakRef<Patched>[] = [];
  /** The registry version last looked at: sync does nothing until a new record arrives. */
  let seenVersion = -1;
  let lastError: string | null = null;

  const live = (): Patched[] => {
    const out: Patched[] = [];
    let w = 0;
    for (const ref of patchedList) {
      const p = ref.deref();
      if (p) { out.push(p); patchedList[w++] = ref; }
    }
    patchedList.length = w;
    return out;
  };

  const restore = (p: Patched): void => {
    const m = p.material;
    if (p.ownCompile) m.onBeforeCompile = p.onBeforeCompile;
    else delete (m as { onBeforeCompile?: CompileHook }).onBeforeCompile;
    if (p.ownKey) m.customProgramCacheKey = p.customProgramCacheKey;
    else delete (m as { customProgramCacheKey?: KeyFn }).customProgramCacheKey;
    forgetPrograms(m); // not just needsUpdate: the next patch must be a program-cache miss (programs.ts)
  };

  const restoreAll = (): void => {
    for (const p of live()) restore(p);
    patched = new WeakMap();
    patchedList = [];
  };

  const patch = (rec: WaterMaterialRecord & { role: WaterPatchRole }, tier: WaterPatchTier): void => {
    const m = rec.material;
    const own = (k: string): boolean => Object.prototype.hasOwnProperty.call(m, k);
    const opts: WaterPatchOptions = { role: rec.role, tier, running: rec.running };
    const suffix = waterCacheSuffix(rec.role, tier, rec.running);
    const tint = waterTintUniformOf(m, rec.terrainType);
    const foam = waterFoamUniformOf(m);
    foam.value = rec.role !== WATER_ROLE.waterBase && !rec.coarse ? 1 : 0;
    const p: Patched = {
      material: m, onBeforeCompile: m.onBeforeCompile, ownCompile: own('onBeforeCompile'),
      customProgramCacheKey: m.customProgramCacheKey, ownKey: own('customProgramCacheKey'),
      entry: { material: m, role: rec.role, tier, running: rec.running, suffix, status: 'pending', error: null },
    };
    const prevCompile = p.onBeforeCompile;
    const prevKey = p.customProgramCacheKey;
    m.onBeforeCompile = function (this: THREE.Material, shader, renderer) {
      prevCompile.call(this, shader, renderer);
      try {
        shader.fragmentShader = patchWaterFragment(shader.fragmentShader, opts);
        Object.assign(shader.uniforms, shared);
        shader.uniforms.dwWaTint = tint;
        shader.uniforms.dwWaFoam = foam;
        p.entry.status = 'patched';
        p.entry.error = null;
      } catch (err) {
        // Unpatched means retail: record why and let the retail program compile.
        p.entry.status = 'failed';
        p.entry.error = lastError = err instanceof Error ? err.message : String(err);
      }
    };
    m.customProgramCacheKey = function (this: THREE.Material) { return prevKey.call(this) + suffix; };
    m.needsUpdate = true;
    patched.set(m, p);
    patchedList.push(new WeakRef(p));
  };

  /** Patch every live record not patched yet, once per registry version (a frame with no new record costs one compare). */
  const patchNew = (): number => {
    if (registry.version === seenVersion) return 0;
    seenVersion = registry.version;
    let n = 0;
    if (compiled !== 0) {
      for (const rec of registry.records()) {
        if (!patched.has(rec.material) && patchesAt(rec, compiled)) { patch(rec as WaterMaterialRecord & { role: WaterPatchRole }, compiled); n++; }
      }
    }
    return n;
  };

  return {
    get compiled() { return compiled; },
    get lastError() { return lastError; },
    setCompiled(level) {
      if (level === compiled) return;
      restoreAll();
      compiled = level;
      seenVersion = -1;
      patchNew();
    },
    sync: patchNew,
    entries: () => live().map((p) => ({ ...p.entry })),
  };
}

// ------------------------------------------------------------------------------------------------ feature

/** The patch side of the `water` feature, for water/index.ts to wire (and tests to drive without the installer). */
export interface WaterPatchFeature {
  readonly lifecycle: WaterPatchLifecycle;
  /** The ACTIVE level last heard. */
  readonly active: WaterLevel;
  /** rt.onEffects: patch by `chosen`, uniforms by `e`. */
  onEffects(e: Readonly<GfxEffects>, chosen: Readonly<GfxEffects> | undefined): void;
  /** The frame hook's `before` part: patch late materials, write the uniforms. A throw leaves the uniforms off. */
  before(ctx: GfxFrameContext): void;
  /** The `waterProbe` debug switch. */
  setProbe(on: boolean): void;
  /** The patch part of `__ac.gfxDebug.info().water`. */
  info(): { level: WaterLevel; compiled: WaterLevel; patched: number; failed: number; suffixes: string[]; error: string | null; probe: boolean };
}

export function createWaterPatchFeature(
  lifecycle: WaterPatchLifecycle = createWaterPatchLifecycle(),
  shared: Readonly<WaterSharedUniforms> = waterUniforms,
): WaterPatchFeature {
  let active: WaterLevel = 0;
  return {
    lifecycle,
    get active() { return active; },
    onEffects(e, chosen) {
      active = waterLevel(e);
      lifecycle.setCompiled(waterLevel(chosen ?? e));
      // Uniforms only: a shed (active below compiled) takes effect here, with no recompile.
      if (lifecycle.compiled === 0 || active === 0) waterUniformsOff(shared);
      else shared.dwWaLevel.value = active;
    },
    before(ctx) {
      try {
        lifecycle.sync();
        if (lifecycle.compiled === 0) { waterUniformsOff(shared); return; }
        const cam = ctx.camera;
        cam.updateMatrixWorld();
        const e = cam.matrixWorld.elements;
        writeWaterFrameUniforms({
          time: ctx.env.cloudTime(), activeLevel: active,
          cameraX: e[12], cameraY: e[13], cameraZ: e[14],
          sky: ctx.env.skyColors(), sun: ctx.env.sun(),
        }, shared);
      } catch (err) {
        waterUniformsOff(shared);
        throw err;
      }
    },
    setProbe(on) { shared.dwWaProbe.value = on ? 1 : 0; },
    info() {
      const es = lifecycle.entries();
      return {
        level: active, compiled: lifecycle.compiled, patched: es.length,
        failed: es.filter((x) => x.status === 'failed').length,
        suffixes: [...new Set(es.map((x) => x.suffix))].sort(),
        error: lifecycle.lastError, probe: shared.dwWaProbe.value === 1,
      };
    },
  };
}
