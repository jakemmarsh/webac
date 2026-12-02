/**
 * Enhanced Graphics: antialiased cut-out edges (effect `foliage`). Alpha-to-coverage with a sharpened alpha on the
 * surfaces retail alpha-tests: tree and bush leaves, fences, grilles.
 *
 * What it changes, per material, only while it is on:
 * - `alphaToCoverage = true`. three.js then compiles its alphatest chunk's ALPHA_TO_COVERAGE form
 *   (`a = smoothstep( ref, ref + fwidth( a ), a ); if ( a == 0.0 ) discard;`) and enables SAMPLE_ALPHA_TO_COVERAGE
 *   for the draw, so an edge texel covers part of the pixel's MSAA samples instead of all or none. With the define
 *   DW_A2C_CENTERED (ramp.ts; debug switch `foliageAACentered`, default on) the ramp is centred on the ref instead, so
 *   the edge stays where the hard test puts it.
 * - Its cut-out textures take coverage-preserving mips (mipCoverage.ts; debug switch `foliageAAMips`, default on).
 * - `blendDst = ZeroFactor` (the clip list's retail blend is ONE / INVSRCALPHA). Under alpha-to-coverage the same
 *   fragment alpha picks the covered samples AND weights the blend, so ONE / INVSRCALPHA would add the background
 *   twice at an edge (covered samples keep `dst * ( 1 - a )`, uncovered ones keep all of `dst`). Inside the leaf
 *   the sharpened alpha is 1 and INVSRCALPHA is already 0, so ZERO changes only the edge. Debug switch
 *   `foliageAABlend` keeps the retail factor for a side-by-side capture.
 *
 * Which materials (cutoutA2cEligible): a retail clip-list surface (CLIP_LIST_KEY) still alpha-tested (alphaTest > 0)
 * and writing depth. A part fade (ObjectTranslucency) sets alphaTest 0 and depthWrite false, so a faded copy is never
 * eligible and goes back to the plain blend at once; blended, additive and Translucent surfaces never carry the clip
 * tag. Particles and the portal tunnel (AC_CULL_NONE) are left alone.
 *
 * Where: only into a multisampled target. With one sample GL skips alpha-to-coverage altogether, and the shader's
 * soft edge would then blend as a half-transparent fringe, so a draw into a single-sampled target (the creature view,
 * a software context with no MSAA) keeps the hard alpha test.
 *
 * When: the sync runs per draw (Material.prototype.onBeforeRender, through MaterialFactory's surfaceMaterialHooks),
 * so every copy of a surface material follows, whoever cloned it. A change bumps the material's version: three.js
 * keeps each material's programs by cache key, so going back to a variant a material already used costs a
 * parameter lookup, not a compile.
 */
import * as THREE from 'three';
import { CLIP_LIST_KEY, CULL_NONE_DEFINE } from '../../../models/RetailLighting.js';
import { syncCutoutMips } from './mipCoverage.js';
import { setCenteredDefine } from './ramp.js';

/** userData key: the blendDst a material had before this effect set ZeroFactor (restored when it turns off). */
export const A2C_SAVED_BLEND_DST_KEY = 'dwA2cBlendDst';
/** userData key: this effect turned the material's alphaToCoverage on (only such a flag is ever cleared here). */
export const A2C_OWNED_KEY = 'dwA2c';

/** The effect's live state (the feature writes it; the per-draw sync reads it). */
export interface CutoutA2cState {
  /** The `foliage` effect is in force (Enhanced, and not overridden off). */
  effect: boolean;
  /** Debug switch `foliageAA` (default on): off forces every material back to the plain alpha test. */
  debugOn: boolean;
  /** Debug switch `foliageAABlend` (default off): on keeps the retail ONE / INVSRCALPHA blend under alpha-to-coverage. */
  keepRetailBlend: boolean;
  /** Debug switch `foliageAACentered` (default on): the coverage ramp centred on the ref (ramp.ts); off = three's ramp. */
  centered: boolean;
  /** Debug switch `foliageAAMips` (default on): cut-out textures take coverage-preserving mips (mipCoverage.ts). */
  mipsOn: boolean;
  /** Whether the last canvas a draw went to was multisampled (the creation-time sync assumes it). */
  canvasMultisampled: boolean;
}

/** The state at install: effect off, debug switches at their defaults, the canvas assumed multisampled. */
export const CUTOUT_A2C_DEFAULTS: Readonly<CutoutA2cState> = Object.freeze({
  effect: false, debugOn: true, keepRetailBlend: false, centered: true, mipsOn: true, canvasMultisampled: true,
});

export const cutoutA2cState: CutoutA2cState = { ...CUTOUT_A2C_DEFAULTS };

/** Put the live state back to CUTOUT_A2C_DEFAULTS (installFoliage: a reinstall does not inherit an old debug switch). */
export function resetCutoutA2cState(s: CutoutA2cState = cutoutA2cState): void {
  Object.assign(s, CUTOUT_A2C_DEFAULTS);
}

/** Whether the effect is on at all (effect in force and the debug switch not off). */
export function cutoutA2cActive(s: Readonly<CutoutA2cState>): boolean {
  return s.effect && s.debugOn;
}

/** A retail cut-out surface that may take alpha-to-coverage: clip list, still alpha-tested, depth-writing, not AC_CULL_NONE. */
export function cutoutA2cEligible(m: THREE.Material): boolean {
  if (m.userData?.[CLIP_LIST_KEY] !== true) return false;
  if (!(m.alphaTest > 0) || !m.depthWrite) return false;
  const defines = (m as THREE.Material & { defines?: Record<string, unknown> }).defines;
  return defines?.[CULL_NONE_DEFINE] === undefined;
}

type ContextOwner = { getContext?: () => { getContextAttributes?: () => { antialias?: boolean } | null } };
const canvasMsaa = new WeakMap<object, boolean>();

/**
 * Whether the target `renderer` draws into now is multisampled: a render target by its `samples`, the canvas by the
 * context's `antialias` attribute (read once per renderer). Null (the creation-time sync, no draw yet) answers
 * `assumeCanvas`.
 */
export function drawTargetMultisampled(renderer: THREE.WebGLRenderer | null, assumeCanvas: boolean): boolean {
  if (!renderer) return assumeCanvas;
  const target = renderer.getRenderTarget();
  if (target) return target.samples > 0;
  let ms = canvasMsaa.get(renderer);
  if (ms === undefined) {
    const attrs = (renderer as unknown as ContextOwner).getContext?.()?.getContextAttributes?.();
    ms = attrs ? attrs.antialias === true : false;
    canvasMsaa.set(renderer, ms);
  }
  return ms;
}

/** Whether `m` should draw with alpha-to-coverage now. */
export function cutoutA2cWanted(m: THREE.Material, s: Readonly<CutoutA2cState>, multisampled: boolean): boolean {
  return cutoutA2cActive(s) && multisampled && cutoutA2cEligible(m);
}

/**
 * Bring one material in line with `want`: set or clear alphaToCoverage (bumping the version when it changes, so three
 * picks the other program variant), swap the blend's destination factor (see the header), and set the centred-ramp
 * define while alpha-to-coverage is on and `centered` (ramp.ts). Returns whether anything changed.
 */
export function applyCutoutA2c(m: THREE.Material, want: boolean, keepRetailBlend: boolean, centered = true): boolean {
  let changed = setCenteredDefine(m, want && centered);
  const owned = m.userData?.[A2C_OWNED_KEY] === true;
  if (want) {
    if (!m.alphaToCoverage) {
      m.alphaToCoverage = true;
      m.needsUpdate = true;
      changed = true;
    }
    if (!owned) m.userData[A2C_OWNED_KEY] = true;
  } else if (owned) {
    // Only a flag this effect set is cleared: a material something else gave alphaToCoverage keeps it.
    if (m.alphaToCoverage) {
      m.alphaToCoverage = false;
      m.needsUpdate = true;
      changed = true;
    }
    delete m.userData[A2C_OWNED_KEY];
  }
  const saved = m.userData?.[A2C_SAVED_BLEND_DST_KEY] as THREE.BlendingDstFactor | undefined;
  if (want && !keepRetailBlend && m.blending === THREE.CustomBlending) {
    if (saved === undefined) {
      m.userData[A2C_SAVED_BLEND_DST_KEY] = m.blendDst;
      m.blendDst = THREE.ZeroFactor;
      changed = true;
    }
  } else if (saved !== undefined) {
    m.blendDst = saved;
    delete m.userData[A2C_SAVED_BLEND_DST_KEY];
    changed = true;
  }
  return changed;
}

/**
 * The per-draw (and creation-time, `renderer` null) sync. A material that is not clip-tagged and carries neither of
 * this effect's keys returns at the first test. A clip-tagged one syncs its map's mips (one lookup when there is
 * nothing to do: mipCoverage.ts), for every clip material alike, so a faded copy and its shared original never
 * disagree about the texture they share; then, with the effect off and none of this effect's keys, it returns.
 */
export function syncCutoutA2c(m: THREE.Material, renderer: THREE.WebGLRenderer | null, s: CutoutA2cState = cutoutA2cState): void {
  const ud = m.userData;
  const ours = ud?.[A2C_OWNED_KEY] === true || ud?.[A2C_SAVED_BLEND_DST_KEY] !== undefined;
  const clip = ud?.[CLIP_LIST_KEY] === true;
  if (!ours && !clip) return;
  const on = cutoutA2cActive(s);
  if (clip) {
    const map = (m as THREE.MeshLambertMaterial).map;
    if (map) syncCutoutMips(map, on && s.mipsOn);
  }
  if (!ours && !on) return;
  let ms = s.canvasMultisampled;
  if (renderer) {
    ms = drawTargetMultisampled(renderer, s.canvasMultisampled);
    if (!renderer.getRenderTarget()) s.canvasMultisampled = ms;
  }
  applyCutoutA2c(m, on && ms && cutoutA2cEligible(m), s.keepRetailBlend, s.centered);
}

/**
 * The alpha test a shadow depth material should use for `source`. three's caster renderer replaces the ref with a fixed
 * 0.5 for an alpha-to-coverage material (WebGLShadowMap getDepthMaterial); the retail refs are 100/255 and 200/255,
 * so without this the foliage shadow cut-out would move. Returns null when three left the source's own ref.
 */
export function shadowAlphaTestFor(source: THREE.Material | null | undefined): number | null {
  if (!source || source.alphaToCoverage !== true) return null;
  return source.alphaTest;
}

/** The material a mesh draws for `group` (three's shadow hook passes the group, or null for a single material). */
export function groupMaterial(object: THREE.Object3D, group: { materialIndex?: number } | null | undefined): THREE.Material | null {
  const mat = (object as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
  if (!mat) return null;
  if (Array.isArray(mat)) return group && group.materialIndex !== undefined ? mat[group.materialIndex] ?? null : null;
  return mat;
}
