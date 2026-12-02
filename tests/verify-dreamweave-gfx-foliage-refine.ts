/**
 * Enhanced Graphics: antialiased cut-out edges (effect `foliage`), the follow-ups to #96.
 *
 * - The "lod2 material without alpha-to-coverage" reading of the 2026-12-02 GPU diagnostic: the per-draw sync only
 *   moves a material when it draws, so a material that has not drawn since the effect came on still reads its Classic
 *   state; its first draw syncs it before three chooses the program.
 * - The centred coverage ramp (ramp.ts): the chunk patch, which programs it reaches (alpha-to-coverage materials the
 *   effect owns, nothing else), and the debug switch.
 * - Coverage-preserving alpha mips (mipCoverage.ts): the coverage rule on a synthetic image, the texture state
 *   machine (Classic gets its own mips back), and the wiring through the per-material sync.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { SurfaceType } from '@ac/dat-parser/file-types/Surface.js';
import { A2C_OWNED_KEY, cutoutA2cState, syncCutoutA2c, type CutoutA2cState } from '../packages/renderer/src/dreamweave/gfx/foliage/a2c.js';
import { CUTOUT_A2C_HOOK, installFoliage } from '../packages/renderer/src/dreamweave/gfx/foliage/index.js';
import {
  alphaCoverage, boxDownsample, buildCoverageMipChain, estimateBuildMs, hasCoverageMips, MIP_BUILD_BUDGET, mipStats, syncCutoutMips, type MipLevel,
} from '../packages/renderer/src/dreamweave/gfx/foliage/mipCoverage.js';
import {
  A2C_CENTERED_DEFINE, CENTERED_A2C_RAMP, centeredRampInstalled, hasCenteredDefine, installCenteredRamp, patchAlphaTestChunk, THREE_A2C_RAMP,
} from '../packages/renderer/src/dreamweave/gfx/foliage/ramp.js';
import { GFX_DEBUG_TOOLS, installEnhancedGraphics, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import type { GfxController, GfxPreset, GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { applyRetailLighting } from '../packages/renderer/src/models/RetailLighting.js';
import { applySurfaceMaterialState, prepareSurfaceMesh, surfaceMaterialHooks, surfaceMaterialState } from '../packages/renderer/src/models/MaterialFactory.js';
import { setPartTranslucency } from '../packages/renderer/src/models/ObjectTranslucency.js';
// three's own texture uploader (r186), driven with a recording fake context for the GL-level test.
import { WebGLTextures } from 'three/src/renderers/webgl/WebGLTextures.js';
import { WebGLProperties } from 'three/src/renderers/webgl/WebGLProperties.js';

const CLIP = SurfaceType.Base1Image | SurfaceType.Base1ClipMap;
/** The DXT ref (200/255) as the byte the test compares against. */
const REF = 200;

/** A mipmapped RGBA DataTexture as TextureManager makes one (LinearMipmapLinear, generateMipmaps on). */
function rgbaTex(w = 8, h = 8, fill?: (x: number, y: number) => number): THREE.DataTexture {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 4;
    data[o] = 90; data[o + 1] = 140; data[o + 2] = 60;
    data[o + 3] = fill ? fill(x, y) : ((x + y) % 3 === 0 ? 255 : 0);
  }
  const t = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  t.colorSpace = THREE.SRGBColorSpace;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = true;
  t.userData.acPaletted = false;
  return t;
}

/** A clip-map surface material built through the real factory path, on `map`. */
function surf(map: THREE.Texture = rgbaTex(), type = CLIP): THREE.MeshLambertMaterial {
  const m = new THREE.MeshLambertMaterial({ map });
  applySurfaceMaterialState(m, surfaceMaterialState(type, 0, map, false));
  return applyRetailLighting(m, 'object');
}

function renderer(antialias = true): THREE.WebGLRenderer {
  const r = { getRenderTarget: () => null, getContext: () => ({ getContextAttributes: () => ({ antialias }) }) };
  return r as unknown as THREE.WebGLRenderer;
}

function state(p: Partial<CutoutA2cState> = {}): CutoutA2cState {
  return { effect: true, debugOn: true, keepRetailBlend: false, centered: true, mipsOn: true, canvasMultisampled: true, ...p };
}

/** A draw as three makes one: WebGLRenderer.renderObject calls material.onBeforeRender before it picks the program. */
function draw(m: THREE.Material, r = renderer()): void {
  m.onBeforeRender(r, new THREE.Scene(), new THREE.PerspectiveCamera(), new THREE.BufferGeometry(), new THREE.Mesh(), null as never);
}

const savedState = { ...cutoutA2cState };
const savedBudget = { ...MIP_BUILD_BUDGET };
let savedHook: typeof surfaceMaterialHooks.sync;
beforeEach(() => {
  savedHook = surfaceMaterialHooks.sync;
  MIP_BUILD_BUDGET.start = -Infinity;
  MIP_BUILD_BUDGET.spent = 0;
});
afterEach(() => {
  Object.assign(cutoutA2cState, savedState);
  Object.assign(MIP_BUILD_BUDGET, savedBudget);
  surfaceMaterialHooks.sync = savedHook;
});

// ------------------------------------------------------------------ 1. the diagnostic's lod2 reading

describe('cut-out edges: a material that has not drawn since the switch', () => {
  it('reads its Classic state until its first draw (the diagnostic\'s lod2 census); the draw syncs it before the program is chosen', () => {
    surfaceMaterialHooks.sync = CUTOUT_A2C_HOOK;
    Object.assign(cutoutA2cState, state({ effect: false }));
    // A degrade-level InstancedMesh as SceneryInstancePool.createMesh builds one (prepareSurfaceMesh on the shared
    // MaterialFactory material), in Classic.
    const lodMaterial = surf();
    prepareSurfaceMesh(new THREE.InstancedMesh(new THREE.BoxGeometry(), lodMaterial, 4));
    expect([lodMaterial.alphaToCoverage, lodMaterial.blendDst]).toEqual([false, THREE.OneMinusSrcAlphaFactor]);

    // Classic -> High. Nothing walks the materials: the census read here is exactly the diagnostic's row for
    // 0x05002b86 (alphaToCoverage false, blendDst 205), with the effect fully on.
    cutoutA2cState.effect = true;
    expect([lodMaterial.alphaToCoverage, lodMaterial.blendDst, lodMaterial.blendDst === 205]).toEqual([false, THREE.OneMinusSrcAlphaFactor, true]);

    // Its first draw (three: material.onBeforeRender, then renderBufferDirect -> setProgram) flips it first.
    draw(lodMaterial);
    expect([lodMaterial.alphaToCoverage, lodMaterial.blendDst, hasCenteredDefine(lodMaterial)]).toEqual([true, THREE.ZeroFactor, true]);
  });

  it('a degrade level built after the switch is on at creation (prepareSurfaceMesh), before any draw', () => {
    surfaceMaterialHooks.sync = CUTOUT_A2C_HOOK;
    Object.assign(cutoutA2cState, state());
    const lodMaterial = surf();
    prepareSurfaceMesh(new THREE.InstancedMesh(new THREE.BoxGeometry(), lodMaterial, 4));
    expect([lodMaterial.alphaToCoverage, lodMaterial.blendDst]).toEqual([true, THREE.ZeroFactor]);
  });
});

// ------------------------------------------------------------------ 2. the centred ramp

/** The live lines of a chunk for a set of defines (the chunk uses only #ifdef / #else / #endif). */
function liveLines(chunk: string, defines: readonly string[]): string[] {
  const stack: boolean[] = [];
  const out: string[] = [];
  for (const raw of chunk.split('\n')) {
    const line = raw.trim();
    const m = /^#ifdef\s+(\w+)/.exec(line);
    if (m) { stack.push(defines.includes(m[1])); continue; }
    if (line === '#else') { stack.push(!stack.pop()); continue; }
    if (line === '#endif') { stack.pop(); continue; }
    if (line && stack.every(Boolean)) out.push(line);
  }
  return out;
}

/** three's own chunk, read before anything in this file installs the feature. */
const THREE_ALPHATEST = THREE.ShaderChunk.alphatest_fragment;

describe('cut-out edges: the centred ramp (chunk patch)', () => {
  it('three r186 carries the line it patches exactly once; the patch is idempotent; an unknown chunk is left alone', () => {
    expect(THREE_ALPHATEST.includes(A2C_CENTERED_DEFINE)).toBe(false);
    expect(THREE_ALPHATEST.split(THREE_A2C_RAMP).length).toBe(2);
    const once = patchAlphaTestChunk(THREE_ALPHATEST)!;
    expect(patchAlphaTestChunk(once)).toBe(once);
    expect(patchAlphaTestChunk('if ( diffuseColor.a < alphaTest ) discard;')).toBeNull();
    const chunks = { alphatest_fragment: 'something else' };
    expect([installCenteredRamp(chunks), chunks.alphatest_fragment]).toEqual([false, 'something else']);
  });

  it('only alpha-to-coverage WITH the define takes the centred line; every other program is three\'s text (Classic, shadow depth)', () => {
    const chunks = { alphatest_fragment: THREE_ALPHATEST };
    expect(installCenteredRamp(chunks)).toBe(true);
    const p = chunks.alphatest_fragment;
    const hard = ['if ( diffuseColor.a < alphaTest ) discard;'];
    expect(liveLines(p, ['USE_ALPHATEST'])).toEqual(hard);
    expect(liveLines(p, ['USE_ALPHATEST', A2C_CENTERED_DEFINE])).toEqual(hard); // the define alone changes nothing
    expect(liveLines(p, ['USE_ALPHATEST', 'ALPHA_TO_COVERAGE'])).toEqual([THREE_A2C_RAMP, 'if ( diffuseColor.a == 0.0 ) discard;']);
    expect(liveLines(p, ['USE_ALPHATEST', 'ALPHA_TO_COVERAGE', A2C_CENTERED_DEFINE])).toEqual([CENTERED_A2C_RAMP, 'if ( diffuseColor.a == 0.0 ) discard;']);
    // The shadow caster's depth material is three's own (WebGLShadowMap.getDepthMaterial clones a MeshDepthMaterial):
    // no defines, no alpha-to-coverage, so the hard branch with the source's ref (casters.ts restores it).
    const depth = new THREE.MeshDepthMaterial().clone();
    expect([(depth as THREE.Material & { defines?: unknown }).defines, depth.alphaToCoverage]).toEqual([undefined, false]);
  });

  it('the centred line puts half coverage at the ref, three\'s puts none (the formula, evaluated)', () => {
    const fw = 0.1, ref = 200 / 255;
    const centred = (a: number) => Math.min(1, Math.max(0, (a - ref) / Math.max(fw, 1e-4) + 0.5));
    const threeRamp = (a: number) => { const t = Math.min(1, Math.max(0, (a - ref) / fw)); return t * t * (3 - 2 * t); };
    expect([centred(ref), threeRamp(ref), centred(ref - fw / 2), centred(ref + fw / 2)]).toEqual([0.5, 0, 0, 1]);
    expect(CENTERED_A2C_RAMP).toContain('/ max( fwidth( diffuseColor.a ), 1e-4 ) + 0.5, 0.0, 1.0 )');
  });

  it('installFoliage patches the live chunk', () => {
    const c = fakeController('high');
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: c, setShaderExtension: () => {}, features: [installFoliage] });
    try {
      expect(centeredRampInstalled()).toBe(true);
    } finally { inst.uninstall(); }
  });
});

describe('cut-out edges: the centred ramp reaches only the materials the effect owns', () => {
  it('owned (alpha-to-coverage set by the effect): the define is set, the version bumped; off again: removed', () => {
    const m = surf();
    const v = m.version;
    syncCutoutA2c(m, renderer(), state());
    expect([m.userData[A2C_OWNED_KEY], m.alphaToCoverage, hasCenteredDefine(m), m.version > v]).toEqual([true, true, true, true]);
    syncCutoutA2c(m, renderer(), state({ effect: false }));
    expect([m.alphaToCoverage, hasCenteredDefine(m), (m as THREE.Material & { defines?: unknown }).defines]).toEqual([false, false, undefined]);
  });

  it('never on a material the effect does not own: non-clip, no MSAA, a fade copy, alphaToCoverage someone else set', () => {
    const plain = surf(rgbaTex(), SurfaceType.Base1Image);
    syncCutoutA2c(plain, renderer(), state());
    const noMsaa = surf();
    syncCutoutA2c(noMsaa, renderer(false), state());
    const other = surf(rgbaTex(), SurfaceType.Base1Image);
    other.alphaToCoverage = true;
    syncCutoutA2c(other, renderer(), state());
    const shared = surf();
    syncCutoutA2c(shared, renderer(), state());
    const part = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), shared);
    part.add(mesh);
    setPartTranslucency(part, 0.5);
    const faded = mesh.material as THREE.Material;
    syncCutoutA2c(faded, renderer(), state());
    expect([plain, noMsaa, other, faded].map(hasCenteredDefine)).toEqual([false, false, false, false]);
  });

  it('foliageAACentered off: alpha-to-coverage stays, the define goes (three\'s ramp); a clone regains the define on its next draw', () => {
    const m = surf();
    syncCutoutA2c(m, renderer(), state());
    syncCutoutA2c(m, renderer(), state({ centered: false }));
    expect([m.alphaToCoverage, hasCenteredDefine(m)]).toEqual([true, false]);
    syncCutoutA2c(m, renderer(), state());
    const copy = m.clone(); // three's Material.copy drops `defines`, keeps alphaToCoverage and userData
    expect([copy.alphaToCoverage, hasCenteredDefine(copy)]).toEqual([true, false]);
    syncCutoutA2c(copy, renderer(), state());
    expect(hasCenteredDefine(copy)).toBe(true);
  });

  it('the define is copy-on-write: a defines object shared with another material is never mutated', () => {
    const m = surf();
    const shared = { OTHER: '1' };
    (m as THREE.Material & { defines?: Record<string, unknown> }).defines = shared;
    syncCutoutA2c(m, renderer(), state());
    syncCutoutA2c(m, renderer(), state({ effect: false }));
    expect([shared, (m as THREE.Material & { defines?: Record<string, unknown> }).defines]).toEqual([{ OTHER: '1' }, { OTHER: '1' }]);
  });
});

// ------------------------------------------------------------------ 3. coverage-preserving mips

/** A 256x256 needle mask: thin 1-2 texel strokes of full alpha on a soft falloff, mostly binary as the DXT trees are. */
function needles(size = 256): MipLevel {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const o = (y * size + x) * 4;
    const stroke = ((x + 2 * y) % 7 === 0) || ((3 * x + y) % 11 === 0 && y % 3 !== 0);
    const dx = x - size / 2, dy = y - size / 2;
    const r = Math.sqrt(dx * dx + dy * dy) / (size / 2);
    const a = stroke ? 255 : r < 0.35 ? 255 : Math.max(0, Math.round(255 * (1 - r) * 0.6));
    data[o] = 70; data[o + 1] = 120; data[o + 2] = 50; data[o + 3] = a;
  }
  return { data, width: size, height: size };
}

describe('cut-out edges: coverage-preserving mips (the rule)', () => {
  it('every level keeps level 0\'s share of texels at or above the ref, within 1 point (16x16 and up); the box chain does not', () => {
    const img = needles();
    const c0 = alphaCoverage(img, REF);
    expect(c0).toBeGreaterThan(0.2);
    expect(c0).toBeLessThan(0.6);
    const chain = buildCoverageMipChain(img, REF);
    expect(chain.map((l) => l.width)).toEqual([256, 128, 64, 32, 16, 8, 4, 2, 1]);
    expect(chain[0]).toBe(img);
    const big = chain.filter((l) => l.width >= 16);
    for (const l of big) expect({ w: l.width, off: Math.abs(alphaCoverage(l, REF) - c0) <= 0.01 }).toEqual({ w: l.width, off: true });
    // Discriminating: the plain box chain erodes (the needles fall under the ref).
    let box = img;
    const boxCov: number[] = [];
    while (box.width > 16) { box = boxDownsample(box); boxCov.push(alphaCoverage(box, REF)); }
    expect(Math.min(...boxCov)).toBeLessThan(c0 - 0.05);
  });

  it('a hand-computed golden: a 2x2 level 0 to its 1x1 level (RGB mean in linear light, alpha scaled to keep coverage)', () => {
    // Level 0: red, green, blue, white; alpha 255, 255, 255, 0. Coverage at 200: 3 of 4 = 0.75.
    const img: MipLevel = {
      data: new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 0]), width: 2, height: 2,
    };
    const before = img.data.slice();
    const chain = buildCoverageMipChain(img, REF);
    // RGB: each channel's linear values are {1, 0, 0, 1} -> mean 0.5 -> sRGB 188 (1.055 * 0.5^(1/2.4) - 0.055 = 0.7354 -> 187.5 -> 188).
    // Alpha: box mean (255 * 3 + 0) / 4 = 191.25 -> 191, under the ref: the 1x1 level would keep 0 of 1 (off by 0.75),
    // so it is scaled until it passes (off by 0.25): the least scaled value at or above 200 is 200.
    expect(chain.map((l) => [l.width, l.height])).toEqual([[2, 2], [1, 1]]);
    expect(Array.from(chain[1].data)).toEqual([188, 188, 188, 200]);
    expect(chain[0]).toBe(img);
    expect(Array.from(img.data)).toEqual(Array.from(before)); // level 0 never changed
  });

  it('a mask with nothing above the ref keeps the plain box chain', () => {
    const img = needles(32);
    for (let i = 3; i < img.data.length; i += 4) img.data[i] = Math.min(img.data[i], 150);
    const chain = buildCoverageMipChain(img, REF);
    expect(chain[1].data).toEqual(boxDownsample(img).data);
  });
});

describe('cut-out edges: coverage-preserving mips (the texture)', () => {
  it('on: the full chain (level 0 = the texture\'s own image), generateMipmaps off, a re-upload; off: Classic\'s own mips back', () => {
    const t = rgbaTex(8, 8);
    const v = t.version;
    expect(syncCutoutMips(t, true)).toBe(true);
    expect([t.mipmaps.length, (t.mipmaps[0] as MipLevel).data === (t.image as MipLevel).data, t.generateMipmaps, t.version > v, hasCoverageMips(t)])
      .toEqual([4, true, false, true, true]);
    expect(syncCutoutMips(t, true)).toBe(false); // up to date: nothing
    const v2 = t.version;
    expect(syncCutoutMips(t, false)).toBe(true);
    expect([t.mipmaps.length, t.generateMipmaps, t.version > v2, hasCoverageMips(t)]).toEqual([0, true, true, false]);
  });

  it('never touched: a texture with no mip chain (the era\'s bilinearNoMips rule), a non-mip filter, a non-RGBA image', () => {
    const noMips = rgbaTex(); noMips.generateMipmaps = false; noMips.minFilter = THREE.LinearFilter;
    const linear = rgbaTex(); linear.minFilter = THREE.LinearFilter;
    const odd = rgbaTex(); (odd.image as { data: unknown }).data = new Float32Array(8 * 8 * 4);
    const v = [noMips.version, linear.version, odd.version];
    expect([syncCutoutMips(noMips, true), syncCutoutMips(linear, true), syncCutoutMips(odd, true)]).toEqual([false, false, false]);
    expect([noMips.version, linear.version, odd.version, noMips.mipmaps.length, noMips.generateMipmaps]).toEqual([...v, 0, false]);
  });

  it('a re-imaged texture (a new Source: detail level or highres swap) or a moved ref is rebuilt', () => {
    const t = rgbaTex(8, 8);
    syncCutoutMips(t, true);
    const first = t.mipmaps;
    t.source = new THREE.Source({ data: new Uint8Array(4 * 4 * 4).fill(255), width: 4, height: 4 });
    expect(syncCutoutMips(t, true)).toBe(true);
    expect([t.mipmaps !== first, (t.mipmaps[0] as MipLevel).width, t.mipmaps.length]).toEqual([true, 4, 3]);
    t.userData.acPaletted = true; // 100/255
    expect(syncCutoutMips(t, true)).toBe(true);
    syncCutoutMips(t, false);
    expect(t.generateMipmaps).toBe(true);
  });

  it('the budget defers a build whose estimate does not fit what is left of the window', () => {
    let clock = 1000;
    MIP_BUILD_BUDGET.now = () => clock;
    MIP_BUILD_BUDGET.maxMs = 4;
    MIP_BUILD_BUDGET.windowMs = 16;
    const a = rgbaTex(8, 8), b = rgbaTex(512, 512); // b's estimate: 512 * 512 * 10.5 ns = 2.75 ms
    expect(estimateBuildMs(512, 512)).toBeCloseTo(2.75, 2);
    const deferred = mipStats.deferred;
    expect(syncCutoutMips(a, true)).toBe(true); // opens the window
    MIP_BUILD_BUDGET.spent = 2; // 2 ms already spent: 2 left, under b's 2.75
    clock += 1;
    expect(syncCutoutMips(b, true)).toBe(false);
    expect([hasCoverageMips(b), mipStats.deferred - deferred]).toEqual([false, 1]);
    clock += 20; // the next frame
    expect(syncCutoutMips(b, true)).toBe(true);
    syncCutoutMips(a, false); syncCutoutMips(b, false);
  });

  it('a texture whose estimate alone exceeds the budget keeps the box chain, counted once (1024x1024 at 4 ms)', () => {
    let clock = 5000;
    MIP_BUILD_BUDGET.now = () => clock;
    MIP_BUILD_BUDGET.maxMs = 4;
    const big = rgbaTex(1024, 1024);
    const tooBig = mipStats.tooBig, deferred = mipStats.deferred;
    expect([syncCutoutMips(big, true), syncCutoutMips(big, true)]).toEqual([false, false]);
    expect([hasCoverageMips(big), big.generateMipmaps, big.mipmaps.length, mipStats.tooBig - tooBig, mipStats.deferred - deferred])
      .toEqual([false, true, 0, 1, 0]);
    clock += 100;
  });

  it('dispose drops the chain at once, with no upload (TextureSamplerPrefs.applyTo re-images through dispose + a new Source)', () => {
    const t = rgbaTex(8, 8);
    syncCutoutMips(t, true);
    expect(t.mipmaps.length).toBe(4);
    const v = t.version;
    t.dispose();
    t.source = new THREE.Source({ data: new Uint8Array(4 * 4 * 4).fill(255), width: 4, height: 4 });
    // Before any sync: whoever uploads next (the shadow pass) sees no stale chain.
    expect([t.mipmaps.length, t.generateMipmaps, hasCoverageMips(t), t.version]).toEqual([0, true, false, v]);
    // The listener is gone with the chain: a second dispose changes nothing.
    const restored = mipStats.restored;
    t.dispose();
    expect(mipStats.restored).toBe(restored);
  });

  it('going off after the era rule took the mip filter away generates no mips', () => {
    const t = rgbaTex(8, 8);
    syncCutoutMips(t, true);
    t.minFilter = THREE.LinearFilter; // TextureSamplerPrefs bilinearNoMips
    expect(syncCutoutMips(t, false)).toBe(true);
    expect([t.generateMipmaps, t.mipmaps.length]).toEqual([false, 0]);
  });

  it('a clone carries the mark with the chain (PhysicsScriptPlayer\'s UV copy) and is cleared like the original; disposing it releases it', () => {
    const t = rgbaTex(8, 8);
    syncCutoutMips(t, true);
    const c = t.clone();
    expect([c.mipmaps.length, c.generateMipmaps, hasCoverageMips(c)]).toEqual([4, false, true]);
    expect(syncCutoutMips(c, false)).toBe(true);
    expect([c.mipmaps.length, c.generateMipmaps, hasCoverageMips(c)]).toEqual([0, true, false]);
    // A clone synced while on adopts the chain without a rebuild, and its dispose releases it.
    const c2 = t.clone();
    const built = mipStats.built;
    expect(syncCutoutMips(c2, true)).toBe(false);
    expect(mipStats.built).toBe(built);
    c2.dispose();
    expect([c2.mipmaps.length, hasCoverageMips(c2)]).toEqual([0, false]);
    syncCutoutMips(t, false);
  });

  it('GL level: after applyTo\'s dispose + new Source, the next upload (before any sync) allocates the NEW size', () => {
    const allocs: Array<{ levels: number; w: number; h: number }> = [];
    const subs: Array<{ level: number; w: number; h: number }> = [];
    const names = new Map<string, number>();
    const constant = (p: string) => { if (!names.has(p)) names.set(p, 0x1000 + names.size); return names.get(p)!; };
    const gl = new Proxy({}, {
      get: (_t, p) => (typeof p !== 'string' ? undefined : /^[A-Z][A-Z0-9_]*$/.test(p) ? constant(p) : () => ({})),
    });
    const state = new Proxy({}, {
      get: (_t, p) => {
        if (p === 'texStorage2D') return (_tg: number, levels: number, _f: number, w: number, h: number) => { allocs.push({ levels, w, h }); };
        if (p === 'texSubImage2D') return (_tg: number, level: number, _x: number, _y: number, w: number, h: number) => { subs.push({ level, w, h }); };
        return () => {};
      },
    });
    const textures = new (WebGLTextures as unknown as new (...a: unknown[]) => { setTexture2D(t: THREE.Texture, slot: number): void })(
      gl, { has: () => false, get: () => null }, state, new (WebGLProperties as unknown as new () => object)(),
      { maxTextures: 16, maxTextureSize: 4096, getMaxAnisotropy: () => 1 }, { convert: () => constant('RGBA') }, { memory: { textures: 0 } },
    );
    const t = rgbaTex(8, 8);
    syncCutoutMips(t, true);
    textures.setTexture2D(t, 0);
    expect(allocs.at(-1)).toEqual({ levels: 4, w: 8, h: 8 });
    // TextureSamplerPrefs.applyTo's re-image, then the shadow pass's upload before any material sync.
    t.dispose();
    t.source = new THREE.Source({ data: new Uint8Array(4 * 4 * 4).fill(255), width: 4, height: 4 });
    t.needsUpdate = true;
    subs.length = 0;
    textures.setTexture2D(t, 0);
    expect(allocs.at(-1)).toEqual({ levels: 3, w: 4, h: 4 });
    expect(subs.every((x) => x.w <= 4 && x.h <= 4)).toBe(true);
  });
});

describe('cut-out edges: coverage-preserving mips (wiring through the per-material sync)', () => {
  it('a clip material\'s draw builds its map\'s chain while the effect is on; foliageAAMips off and Classic put the box mips back', () => {
    surfaceMaterialHooks.sync = CUTOUT_A2C_HOOK;
    Object.assign(cutoutA2cState, state());
    const t = rgbaTex();
    const m = surf(t);
    draw(m);
    expect(hasCoverageMips(t)).toBe(true);
    cutoutA2cState.mipsOn = false;
    draw(m);
    expect([hasCoverageMips(t), m.alphaToCoverage]).toEqual([false, true]);
    cutoutA2cState.mipsOn = true;
    draw(m);
    cutoutA2cState.effect = false; // Classic
    draw(m);
    expect([hasCoverageMips(t), t.generateMipmaps, t.mipmaps.length, m.alphaToCoverage]).toEqual([false, true, 0, false]);
  });

  it('a clip material the effect does not own (no MSAA, a fade copy) still keeps the shared texture in step, on and off', () => {
    surfaceMaterialHooks.sync = CUTOUT_A2C_HOOK;
    Object.assign(cutoutA2cState, state());
    const t = rgbaTex();
    const m = surf(t);
    draw(m, renderer(false)); // a software context: never owned
    expect([m.alphaToCoverage, hasCoverageMips(t)]).toEqual([false, true]);
    cutoutA2cState.effect = false;
    draw(m, renderer(false));
    expect(hasCoverageMips(t)).toBe(false);
  });

  it('a non-clip material never touches its map, and foliageAA=0 is Classic for the textures too', () => {
    surfaceMaterialHooks.sync = CUTOUT_A2C_HOOK;
    Object.assign(cutoutA2cState, state());
    const t = rgbaTex();
    draw(surf(t, SurfaceType.Base1Image));
    expect(hasCoverageMips(t)).toBe(false);
    const t2 = rgbaTex();
    const m = surf(t2);
    draw(m);
    cutoutA2cState.debugOn = false;
    draw(m);
    expect([hasCoverageMips(t2), t2.generateMipmaps]).toEqual([false, true]);
  });
});

// ------------------------------------------------------------------ the debug switches

function fakeController(preset: GfxPreset): GfxController & { set(p: GfxPreset): void } {
  const subs = new Set<(s: GfxState) => void>();
  const make = (p: GfxPreset): GfxState => ({ chosen: p, active: p, effects: presetEffects(p), chosenEffects: presetEffects(p) });
  let s = make(preset);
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

describe('cut-out edges: the new debug switches', () => {
  it('foliageAACentered and foliageAAMips move the state and show in the report; a reinstall resets them', () => {
    const bag: Record<string, unknown> = {};
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: fakeController('high'), setShaderExtension: () => {}, features: [installFoliage], debugBag: bag });
    try {
      const dbg = bag[GFX_DEBUG_TOOLS] as GfxDebugTools;
      const info = () => dbg.info().foliage as { centered: boolean; centeredRamp: boolean; mipsOn: boolean };
      expect([info().centered, info().centeredRamp, info().mipsOn]).toEqual([true, true, true]);
      expect([dbg.set('foliageAACentered', false), dbg.set('foliageAAMips', false)]).toEqual([true, true]);
      expect([cutoutA2cState.centered, cutoutA2cState.mipsOn, info().centered, info().mipsOn]).toEqual([false, false, false, false]);
    } finally {
      inst.uninstall();
    }
    const again = installEnhancedGraphics({ sceneManager: host(), controller: fakeController('high'), setShaderExtension: () => {}, features: [installFoliage] });
    try {
      expect([cutoutA2cState.centered, cutoutA2cState.mipsOn]).toEqual([true, true]);
    } finally { again.uninstall(); }
  });
});
