/**
 * Enhanced Graphics: antialiased cut-out edges (effect `foliage`; packages/renderer/src/dreamweave/gfx/foliage/).
 *
 * Which materials take alpha-to-coverage (retail clip-list cut-outs only), under which presets (every non-classic
 * one), where (a multisampled target only), the fade round trip, the per-draw and creation-time wiring through
 * MaterialFactory's hook slot, the shadow ref fix, and that the retail programs still carry three's alphatest chunk.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { SurfaceType } from '@ac/dat-parser/file-types/Surface.js';
import {
  A2C_OWNED_KEY, A2C_SAVED_BLEND_DST_KEY, applyCutoutA2c, cutoutA2cEligible, cutoutA2cState, cutoutA2cWanted, drawTargetMultisampled,
  groupMaterial, shadowAlphaTestFor, syncCutoutA2c, type CutoutA2cState,
} from '../packages/renderer/src/dreamweave/gfx/foliage/a2c.js';
import { CUTOUT_A2C_HOOK, installFoliage } from '../packages/renderer/src/dreamweave/gfx/foliage/index.js';
import { CLIP_SHADOW_HOOK } from '../packages/renderer/src/dreamweave/gfx/shadows/casters.js';
import { GFX_PRESET_ORDER, NO_EFFECTS, type GfxController, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { GFX_DEBUG_TOOLS, GFX_FEATURES, installEnhancedGraphics, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import type { RetailShaderExtension } from '../packages/renderer/src/models/RetailLighting.js';
import { applyRetailLighting, CULL_NONE_DEFINE, setRetailShaderExtension, type RetailLightingKind } from '../packages/renderer/src/models/RetailLighting.js';
import {
  ALPHA_TEST_REF_256, ALPHA_TEST_REF_DDS, applySurfaceMaterialState, prepareSurfaceMesh, surfaceMaterialHooks, surfaceMaterialState,
} from '../packages/renderer/src/models/MaterialFactory.js';
import { fadedMaterialVariant, setPartTranslucency } from '../packages/renderer/src/models/ObjectTranslucency.js';
import { FOLIAGE_TABLE, HOLTBURG_NOON_SOUTHEAST } from '../tools/lib/gfx-ab-expect/foliage.ts';
import { EXPECT_TABLES, resolveExpect } from '../tools/lib/gfx-ab-expect/index.ts';
import { SCENES } from '../tools/lib/gfx-ab-lib.ts';

const CLIP = SurfaceType.Base1Image | SurfaceType.Base1ClipMap;

function tex(paletted = false): THREE.Texture {
  const t = new THREE.DataTexture(new Uint8Array(16).fill(255), 2, 2, THREE.RGBAFormat);
  t.userData.acPaletted = paletted;
  return t;
}

/** A surface material built through the real factory path (the tags the rule reads are the ones the factory writes). */
function surf(type: number, opts: { paletted?: boolean; fade?: boolean; kind?: RetailLightingKind } = {}): THREE.MeshLambertMaterial {
  const t = tex(opts.paletted);
  const m = new THREE.MeshLambertMaterial({ map: t });
  applySurfaceMaterialState(m, surfaceMaterialState(type, 0, t, opts.fade ?? false));
  return applyRetailLighting(m, opts.kind ?? 'object');
}

type FakeRenderer = THREE.WebGLRenderer & { target: THREE.WebGLRenderTarget | null };
/** A renderer stub: the bound target, and the context's antialias attribute (each stub is a fresh WeakMap key). */
function renderer(antialias: boolean, target: THREE.WebGLRenderTarget | null = null): FakeRenderer {
  const r = {
    target,
    getRenderTarget() { return r.target; },
    getContext: () => ({ getContextAttributes: () => ({ antialias }) }),
  };
  return r as unknown as FakeRenderer;
}

function state(p: Partial<CutoutA2cState> = {}): CutoutA2cState {
  return { effect: true, debugOn: true, keepRetailBlend: false, centered: true, mipsOn: true, canvasMultisampled: true, ...p };
}

const saved = { ...cutoutA2cState };
let savedHook: typeof surfaceMaterialHooks.sync;
beforeEach(() => { savedHook = surfaceMaterialHooks.sync; });
afterEach(() => {
  Object.assign(cutoutA2cState, saved);
  surfaceMaterialHooks.sync = savedHook;
});

describe('cut-out edges: which materials', () => {
  it('a retail clip-map surface is eligible, at either alpha-test ref', () => {
    const dds = surf(CLIP);
    const pal = surf(CLIP, { paletted: true });
    expect([dds.alphaTest, pal.alphaTest]).toEqual([ALPHA_TEST_REF_DDS / 255, ALPHA_TEST_REF_256 / 255]);
    expect([cutoutA2cEligible(dds), cutoutA2cEligible(pal)]).toEqual([true, true]);
  });

  it('opaque, alpha-blended, additive, translucent and faded (has_alpha) surfaces are not', () => {
    const rows: Array<[string, THREE.Material]> = [
      ['opaque image', surf(SurfaceType.Base1Image)],
      ['alpha', surf(SurfaceType.Base1Image | SurfaceType.Alpha)],
      ['clip + alpha (alpha list)', surf(CLIP | SurfaceType.Alpha)],
      ['additive', surf(SurfaceType.Base1Image | SurfaceType.Additive)],
      ['clip + additive', surf(CLIP | SurfaceType.Additive)],
      ['clip + translucent (alpha test off)', surf(CLIP | SurfaceType.Translucent)],
      ['clip, material alpha below 1', surf(CLIP, { fade: true })],
    ];
    expect(rows.filter(([, m]) => cutoutA2cEligible(m)).map(([n]) => n)).toEqual([]);
  });

  it('AC_CULL_NONE (particles, portal tunnel) is left alone; so is a clip material with its depth write off', () => {
    const p = surf(CLIP);
    p.defines = { ...p.defines, [CULL_NONE_DEFINE]: '' };
    const d = surf(CLIP);
    d.depthWrite = false;
    expect([cutoutA2cEligible(p), cutoutA2cEligible(d)]).toEqual([false, false]);
  });
});

describe('cut-out edges: which presets', () => {
  it('every non-classic preset has the effect, Classic does not; NO_EFFECTS carries the key off', () => {
    const on = GFX_PRESET_ORDER.map((p: GfxPreset) => [p, presetEffects(p).foliage]);
    expect(on).toEqual([['classic', false], ['low', true], ['medium', true], ['high', true]]);
    expect(NO_EFFECTS.foliage).toBe(false);
  });
});

describe('cut-out edges: where (multisampled targets only)', () => {
  it('the canvas by its antialias attribute, a render target by its samples', () => {
    expect(drawTargetMultisampled(renderer(true), false)).toBe(true);
    expect(drawTargetMultisampled(renderer(false), true)).toBe(false);
    const ms = new THREE.WebGLRenderTarget(4, 4, { samples: 4 });
    const single = new THREE.WebGLRenderTarget(4, 4);
    expect(drawTargetMultisampled(renderer(false, ms), false)).toBe(true);
    expect(drawTargetMultisampled(renderer(true, single), true)).toBe(false);
    expect([drawTargetMultisampled(null, true), drawTargetMultisampled(null, false)]).toEqual([true, false]);
  });

  it('wanted = effect on AND debug switch on AND multisampled AND eligible', () => {
    const m = surf(CLIP);
    expect(cutoutA2cWanted(m, state(), true)).toBe(true);
    expect(cutoutA2cWanted(m, state({ effect: false }), true)).toBe(false);
    expect(cutoutA2cWanted(m, state({ debugOn: false }), true)).toBe(false);
    expect(cutoutA2cWanted(m, state(), false)).toBe(false);
    expect(cutoutA2cWanted(surf(SurfaceType.Base1Image | SurfaceType.Alpha), state(), true)).toBe(false);
  });
});

describe('cut-out edges: the per-material sync', () => {
  it('on: alphaToCoverage set, version bumped, the clip blend destination ZERO (retail factor kept to restore)', () => {
    const m = surf(CLIP);
    expect([m.blending, m.blendSrc, m.blendDst]).toEqual([THREE.CustomBlending, THREE.OneFactor, THREE.OneMinusSrcAlphaFactor]);
    const v = m.version;
    syncCutoutA2c(m, renderer(true), state());
    expect([m.alphaToCoverage, m.version > v, m.blendDst, m.userData[A2C_SAVED_BLEND_DST_KEY]])
      .toEqual([true, true, THREE.ZeroFactor, THREE.OneMinusSrcAlphaFactor]);
    // Idempotent: a second draw changes nothing (no version bump, so no program lookup).
    const v2 = m.version;
    syncCutoutA2c(m, renderer(true), state());
    expect(m.version).toBe(v2);
  });

  it('off again: every field back to exactly what it was, and the key removed', () => {
    const m = surf(CLIP);
    const before = { a2c: m.alphaToCoverage, dst: m.blendDst, src: m.blendSrc, blending: m.blending, alphaTest: m.alphaTest, ud: JSON.stringify(m.userData) };
    syncCutoutA2c(m, renderer(true), state());
    syncCutoutA2c(m, renderer(true), state({ effect: false }));
    expect({ a2c: m.alphaToCoverage, dst: m.blendDst, src: m.blendSrc, blending: m.blending, alphaTest: m.alphaTest, ud: JSON.stringify(m.userData) }).toEqual(before);
  });

  it('effect off: a material never touched is left untouched (no version bump)', () => {
    const m = surf(CLIP);
    const v = m.version;
    syncCutoutA2c(m, renderer(true), state({ effect: false }));
    expect([m.alphaToCoverage, m.version, m.blendDst]).toEqual([false, v, THREE.OneMinusSrcAlphaFactor]);
  });

  it('no MSAA: the canvas of a context without antialias, or a single-sampled target, keeps the hard alpha test', () => {
    const a = surf(CLIP);
    syncCutoutA2c(a, renderer(false), state());
    const b = surf(CLIP);
    syncCutoutA2c(b, renderer(true, new THREE.WebGLRenderTarget(2, 2)), state());
    expect([a.alphaToCoverage, a.blendDst, b.alphaToCoverage, b.blendDst]).toEqual([false, THREE.OneMinusSrcAlphaFactor, false, THREE.OneMinusSrcAlphaFactor]);
    // A material flagged for the canvas, then drawn into a single-sampled target (the creature view), drops it there.
    const c = surf(CLIP);
    syncCutoutA2c(c, renderer(true), state());
    syncCutoutA2c(c, renderer(true, new THREE.WebGLRenderTarget(2, 2)), state());
    expect([c.alphaToCoverage, c.blendDst]).toEqual([false, THREE.OneMinusSrcAlphaFactor]);
  });

  it('the creation-time sync (renderer null) follows the last canvas a draw saw', () => {
    const s = state();
    syncCutoutA2c(surf(CLIP), renderer(false), s);
    expect(s.canvasMultisampled).toBe(false);
    const m = surf(CLIP);
    syncCutoutA2c(m, null, s);
    expect(m.alphaToCoverage).toBe(false);
    s.canvasMultisampled = true;
    syncCutoutA2c(m, null, s);
    expect(m.alphaToCoverage).toBe(true);
  });

  it('foliageAABlend keeps the retail destination factor under alpha-to-coverage', () => {
    const m = surf(CLIP);
    syncCutoutA2c(m, renderer(true), state({ keepRetailBlend: true }));
    expect([m.alphaToCoverage, m.blendDst]).toEqual([true, THREE.OneMinusSrcAlphaFactor]);
    syncCutoutA2c(m, renderer(true), state());
    expect(m.blendDst).toBe(THREE.ZeroFactor);
    syncCutoutA2c(m, renderer(true), state({ keepRetailBlend: true }));
    expect(m.blendDst).toBe(THREE.OneMinusSrcAlphaFactor);
  });

  it('a material this effect never touched returns before the render-target lookup, effect on or off', () => {
    let lookups = 0;
    const r = renderer(true);
    const counted = { ...r, getRenderTarget() { lookups++; return null; } } as unknown as THREE.WebGLRenderer;
    syncCutoutA2c(surf(SurfaceType.Base1Image), counted, state());
    syncCutoutA2c(surf(CLIP), counted, state({ effect: false }));
    expect(lookups).toBe(0);
    syncCutoutA2c(surf(CLIP), counted, state()); // a clip surface with the effect on does look
    expect(lookups).toBeGreaterThan(0);
  });

  it('alphaToCoverage set by someone else on a non-clip material survives the sync, effect on or off', () => {
    const m = surf(SurfaceType.Base1Image);
    m.alphaToCoverage = true;
    const v = m.version;
    syncCutoutA2c(m, renderer(true), state());
    syncCutoutA2c(m, renderer(true), state({ effect: false }));
    expect([m.alphaToCoverage, m.version, m.userData[A2C_OWNED_KEY]]).toEqual([true, v, undefined]);
    // Even through applyCutoutA2c directly: only a flag this effect set is cleared.
    applyCutoutA2c(m, false, false);
    expect(m.alphaToCoverage).toBe(true);
  });

  it('applyCutoutA2c never swaps the factor of a material that is not custom-blended', () => {
    const m = new THREE.MeshBasicMaterial();
    applyCutoutA2c(m, true, false);
    expect([m.alphaToCoverage, m.blendDst, m.userData[A2C_SAVED_BLEND_DST_KEY]]).toEqual([true, THREE.OneMinusSrcAlphaFactor, undefined]);
  });
});

describe('cut-out edges: a part fade round trip (ObjectTranslucency)', () => {
  it('faded: the part draws with the plain blend and no alpha-to-coverage; restored: the shared material is back on', () => {
    const shared = surf(CLIP);
    const r = renderer(true);
    syncCutoutA2c(shared, r, state());
    expect(shared.alphaToCoverage).toBe(true);
    const part = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), shared);
    part.add(mesh);

    setPartTranslucency(part, 0.5);
    const faded = mesh.material as THREE.Material; // the shared material itself or the part's own copy (MaterialOwnership decides)
    // The fade itself clears the flag (so the warm's faded variant is the program the fade uses) ...
    expect([faded.alphaToCoverage, faded.alphaTest, faded.depthWrite, faded.blending]).toEqual([false, 0, false, THREE.NormalBlending]);
    syncCutoutA2c(faded, r, state());
    // ... and the per-draw sync keeps it off and puts the retail factor back on the copy.
    expect([faded.alphaToCoverage, faded.blendDst, faded.userData[A2C_SAVED_BLEND_DST_KEY]]).toEqual([false, THREE.OneMinusSrcAlphaFactor, undefined]);

    setPartTranslucency(part, 0);
    const back = mesh.material as THREE.Material;
    syncCutoutA2c(back, r, state());
    expect([back.alphaToCoverage, back.alphaTest, back.depthWrite, back.blending, back.blendDst])
      .toEqual([true, ALPHA_TEST_REF_DDS / 255, true, THREE.CustomBlending, THREE.ZeroFactor]);
  });

  it('the warm\'s faded variant of a flagged material compiles without alpha-to-coverage', () => {
    const m = surf(CLIP);
    syncCutoutA2c(m, renderer(true), state());
    expect(m.alphaToCoverage).toBe(true);
    expect(fadedMaterialVariant(m).alphaToCoverage).toBe(false);
  });
});

describe('cut-out edges: wiring through MaterialFactory', () => {
  it('every material draw runs the hook (Material.prototype.onBeforeRender) with the renderer', () => {
    surfaceMaterialHooks.sync = CUTOUT_A2C_HOOK;
    Object.assign(cutoutA2cState, state());
    const m = surf(CLIP);
    const r = renderer(true);
    m.onBeforeRender(r, new THREE.Scene(), new THREE.PerspectiveCamera(), new THREE.BufferGeometry(), new THREE.Mesh(), null as never);
    expect(m.alphaToCoverage).toBe(true);
    cutoutA2cState.effect = false;
    m.onBeforeRender(r, new THREE.Scene(), new THREE.PerspectiveCamera(), new THREE.BufferGeometry(), new THREE.Mesh(), null as never);
    expect(m.alphaToCoverage).toBe(false);
  });

  it('prepareSurfaceMesh syncs each of a mesh\'s materials at creation', () => {
    surfaceMaterialHooks.sync = CUTOUT_A2C_HOOK;
    Object.assign(cutoutA2cState, state());
    const a = surf(CLIP);
    const b = surf(SurfaceType.Base1Image);
    prepareSurfaceMesh(new THREE.Mesh(new THREE.BoxGeometry(), [a, b]));
    expect([a.alphaToCoverage, b.alphaToCoverage]).toEqual([true, false]);
  });

  it('upstream (no hook set) a draw never flags anything', () => {
    surfaceMaterialHooks.sync = null;
    Object.assign(cutoutA2cState, state());
    const m = surf(CLIP);
    m.onBeforeRender(renderer(true), new THREE.Scene(), new THREE.PerspectiveCamera(), new THREE.BufferGeometry(), new THREE.Mesh(), null as never);
    expect(m.alphaToCoverage).toBe(false);
  });
});

function fakeController(preset: GfxPreset): GfxController & { set(p: GfxPreset): void } {
  const subs = new Set<(s: GfxState) => void>();
  let s: GfxState;
  const make = (p: GfxPreset): GfxState => ({ chosen: p, active: p, effects: presetEffects(p), chosenEffects: presetEffects(p) });
  s = make(preset);
  return {
    get: () => s,
    subscribe: (fn) => { subs.add(fn); return () => { subs.delete(fn); }; },
    setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false,
    set(p) { s = make(p); for (const fn of subs) fn(s); },
  };
}

function host(): GfxSceneHost {
  return { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null };
}

describe('cut-out edges: the feature', () => {
  it('is a default feature; it sets the hook, follows the effects in force, and Classic turns it off', () => {
    expect(GFX_FEATURES).toContain(installFoliage);
    surfaceMaterialHooks.sync = null;
    const c = fakeController('low');
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: c, setShaderExtension: () => {}, features: [installFoliage] });
    try {
      expect([surfaceMaterialHooks.sync === CUTOUT_A2C_HOOK, cutoutA2cState.effect]).toEqual([true, true]);
      c.set('classic');
      expect(cutoutA2cState.effect).toBe(false);
      // The hook stays: a material flagged before Classic is cleared on its next draw.
      expect(surfaceMaterialHooks.sync).toBe(CUTOUT_A2C_HOOK);
      c.set('high');
      expect(cutoutA2cState.effect).toBe(true);
    } finally {
      inst.uninstall();
    }
    expect(cutoutA2cState.effect).toBe(false);
  });

  it('a reinstall starts from the default debug switches (foliageAA=0 does not carry over)', () => {
    const bag: Record<string, unknown> = {};
    const first = installEnhancedGraphics({ sceneManager: host(), controller: fakeController('medium'), setShaderExtension: () => {}, features: [installFoliage], debugBag: bag });
    (bag[GFX_DEBUG_TOOLS] as GfxDebugTools).set('foliageAA', false);
    (bag[GFX_DEBUG_TOOLS] as GfxDebugTools).set('foliageAABlend', true);
    cutoutA2cState.canvasMultisampled = false;
    first.uninstall();
    expect(cutoutA2cState.debugOn).toBe(false);
    const second = installEnhancedGraphics({ sceneManager: host(), controller: fakeController('medium'), setShaderExtension: () => {}, features: [installFoliage] });
    try {
      expect([cutoutA2cState.debugOn, cutoutA2cState.keepRetailBlend, cutoutA2cState.canvasMultisampled, cutoutA2cState.effect]).toEqual([true, false, true, true]);
    } finally {
      second.uninstall();
    }
  });

  it('debug switches foliageAA and foliageAABlend, and the foliage report', () => {
    const bag: Record<string, unknown> = {};
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: fakeController('medium'), setShaderExtension: () => {}, features: [installFoliage], debugBag: bag });
    try {
      const dbg = bag[GFX_DEBUG_TOOLS] as GfxDebugTools;
      expect((dbg.info().foliage as { active: boolean }).active).toBe(true);
      expect(dbg.set('foliageAA', false)).toBe(true);
      expect([cutoutA2cState.debugOn, (dbg.info().foliage as { active: boolean }).active]).toEqual([false, false]);
      expect(dbg.set('foliageAA', true)).toBe(true);
      expect(dbg.set('foliageAABlend', true)).toBe(true);
      expect(cutoutA2cState.keepRetailBlend).toBe(true);
      expect(dbg.set('foliageAABlend', false)).toBe(true);
      expect(cutoutA2cState.keepRetailBlend).toBe(false);
    } finally {
      inst.uninstall();
    }
  });
});

describe('cut-out edges: shadows keep the retail cut-out', () => {
  it('three\'s fixed 0.5 for an alpha-to-coverage source is put back to the source\'s ref; other sources are untouched', () => {
    const src = surf(CLIP);
    syncCutoutA2c(src, renderer(true), state());
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), src);
    const depth = new THREE.MeshDepthMaterial();
    depth.alphaTest = 0.5; // what WebGLShadowMap.getDepthMaterial writes for alphaToCoverage
    CLIP_SHADOW_HOOK(null as never, mesh, null as never, null as never, null as never, depth, null);
    expect(depth.alphaTest).toBe(ALPHA_TEST_REF_DDS / 255);

    const plain = surf(CLIP);
    const d2 = new THREE.MeshDepthMaterial();
    d2.alphaTest = 0.3;
    CLIP_SHADOW_HOOK(null as never, new THREE.Mesh(new THREE.BoxGeometry(), plain), null as never, null as never, null as never, d2, null);
    expect(d2.alphaTest).toBe(0.3);
  });

  it('a multi-material mesh reads the group\'s material', () => {
    const a = surf(SurfaceType.Base1Image);
    const b = surf(CLIP, { paletted: true });
    syncCutoutA2c(b, renderer(true), state());
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), [a, b]);
    expect([groupMaterial(mesh, { materialIndex: 1 }), groupMaterial(mesh, null)]).toEqual([b, null]);
    const depth = new THREE.MeshDepthMaterial();
    depth.alphaTest = 0.5;
    CLIP_SHADOW_HOOK(null as never, mesh, null as never, null as never, null as never, depth, { materialIndex: 1 });
    expect(depth.alphaTest).toBe(ALPHA_TEST_REF_256 / 255);
    expect([shadowAlphaTestFor(a), shadowAlphaTestFor(null)]).toEqual([null, null]);
  });
});

describe('cut-out edges: the retail programs carry three\'s alphatest chunk', () => {
  function fragmentOf(kind: RetailLightingKind): string {
    const m = applyRetailLighting(new THREE.MeshLambertMaterial(), kind);
    const shader = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader: THREE.ShaderLib.lambert.vertexShader, fragmentShader: THREE.ShaderLib.lambert.fragmentShader };
    m.onBeforeCompile(shader as never, null as never);
    return shader.fragmentShader;
  }

  it('object and cellobject programs keep #include <alphatest_fragment>, in Classic and under the High extension', () => {
    expect(THREE.ShaderChunk.alphatest_fragment).toContain('ALPHA_TO_COVERAGE');
    const classic = (['object', 'cellobject'] as const).map((k) => fragmentOf(k).includes('#include <alphatest_fragment>'));
    let ext: RetailShaderExtension | null = null;
    let key = '';
    const inst = installEnhancedGraphics({
      sceneManager: host(), controller: fakeController('high'), features: GFX_FEATURES,
      setShaderExtension: (fn, k) => { ext = fn; key = k ?? ''; },
    });
    let enhanced: boolean[] = [];
    try {
      expect(ext).not.toBeNull();
      setRetailShaderExtension(ext, key);
      enhanced = (['object', 'cellobject'] as const).map((k) => fragmentOf(k).includes('#include <alphatest_fragment>'));
    } finally {
      setRetailShaderExtension(null);
      inst.uninstall();
    }
    expect([classic, enhanced]).toEqual([[true, true], [true, true]]);
  });
});

describe('cut-out edges: the gfx-ab scene', () => {
  it('the judged rows look southeast from the stock Holtburg noon drop point, in a scene of their own', () => {
    const noon = SCENES.find((x) => x.name === 'holtburg-noon')!;
    expect([HOLTBURG_NOON_SOUTHEAST.teleport, HOLTBURG_NOON_SOUTHEAST.timeOfDay]).toEqual([noon.teleport, noon.timeOfDay]);
    expect(HOLTBURG_NOON_SOUTHEAST.look).toEqual({ az: 135, alt: 0, hfov: 80 });
    expect(noon.look).toBeUndefined(); // the shared scene, and so every other table's capture, keeps the game's own view
    expect(FOLIAGE_TABLE.scenes).toEqual([HOLTBURG_NOON_SOUTHEAST]);
    expect(FOLIAGE_TABLE.rows.filter((r) => r.expect === 'differs').map((r) => r.scene)).toEqual(['holtburg-noon-southeast', 'holtburg-noon-southeast', 'holtburg-noon-southeast']);
    expect(EXPECT_TABLES.foliage.map((t) => t.id)).toEqual(['base', 'foliage']);
    expect(resolveExpect('wavec').scenes.map((x) => x.name)).toContain('holtburg-noon-southeast');
  });
});
