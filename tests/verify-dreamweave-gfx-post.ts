/**
 * DreamWeave Enhanced Graphics, Phase 2 (dreamweave/gfx/post: AO and bloom passes, and the gfx-ab rows
 * tools/lib/gfx-ab-expect/post.ts). No WebGL here: render targets and materials are plain objects until
 * drawn, and a recording fake renderer stands in for the GPU. Pinned: the enablement truth table (bloom
 * is outdoors only), the pass order and `hdr` flags, the half-resolution AO targets and their
 * resize/dispose lifecycle, what the draws actually receive (the scene's depth texture, the camera's
 * projection, strength 0.9, the 70 m fade, the target chain), and that a throwing bloom draw leaves the
 * renderer's clear colour and autoClear as they were.
 */
import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { GfxPipeline } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import { NO_EFFECTS, type GfxEffects } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxRuntime } from '../packages/renderer/src/dreamweave/gfx/runtime.js';
import { DW_LIGHT_CEILING_HDR, PASS_ORDER } from '../packages/renderer/src/dreamweave/gfx/uniforms.js';
import { installPost } from '../packages/renderer/src/dreamweave/gfx/post/index.js';
import {
  AO_MAX_DIST, AO_RADIUS, AO_RANGE_FADE, AO_STRENGTH, SSAO_FRAG, BLUR_FRAG, APPLY_AO_FRAG, aoHalfSize, aoRangeWeight, createAoPass, glslFloat,
} from '../packages/renderer/src/dreamweave/gfx/post/ao.js';
import {
  BLOOM_INPUT_CAP, BLOOM_RADIUS, BLOOM_STRENGTH, BLOOM_THRESHOLD, HIGH_PASS_PARS, HIGH_PASS_TEXEL, HIGH_PASS_TEXEL_CAPPED, BLOOM_LUMA, capHighPass, capTexel, createBloomPass,
  type BloomPass,
} from '../packages/renderer/src/dreamweave/gfx/post/bloom.js';
import { POST_TABLE } from '../tools/lib/gfx-ab-expect/post.ts';
import { resolveExpect } from '../tools/lib/gfx-ab-expect/index.ts';

const fx = (patch: Partial<GfxEffects>): GfxEffects => ({ ...NO_EFFECTS, ...patch });
const env = (sealed: boolean): GfxWorldEnv => ({ ...NULL_ENV, sealedInterior: () => sealed });

/** Install Phase 2 into a real pipeline through a minimal runtime. */
function installed() {
  const pipeline = new GfxPipeline({
    scene: () => new THREE.Scene(), camera: () => camera, state: () => ({ chosen: 'medium', active: 'medium', effects, chosenEffects: effects }),
    env: () => curEnv,
  });
  const rt: GfxRuntime = {
    pipeline, shader: { add: () => () => {}, retailOnly: (fn) => fn() }, env: () => curEnv, onEffects: () => () => {}, debugSwitch: () => () => {}, debugInfo: () => () => {},
  };
  installPost(rt);
  return pipeline;
}

let camera = new THREE.PerspectiveCamera(60, 800 / 600, 0.1, 400);
let effects: GfxEffects = fx({});
let curEnv: GfxWorldEnv = NULL_ENV;

describe('Phase 2: registration', () => {
  it('registers ao then bloom, in PASS_ORDER, both hdr', () => {
    const p = installed();
    expect(p.passIds).toEqual(['ao', 'bloom']);
    expect(PASS_ORDER.ao).toBeLessThan(PASS_ORDER.bloom);
    expect(createAoPass().order).toBe(PASS_ORDER.ao);
    expect(createBloomPass().order).toBe(PASS_ORDER.bloom);
    expect(createAoPass().hdr).toBe(true);
    expect(createBloomPass().hdr).toBe(true);
    expect(installed().passIds).toEqual(['ao', 'bloom']); // nothing global: a second install is independent
  });

  it('registers no composite stage, frame hook or shader step; one debug switch, bloomInputCap, which drives the installed bloom', () => {
    const add = vi.fn(), hook = vi.fn(), stage = vi.fn(), debugSwitch = vi.fn((_name: string, _fn: (on: boolean) => void) => () => {});
    const addPass = vi.fn((_p: unknown) => () => {});
    installPost({
      pipeline: { addPass, addFrameHook: hook, addCompositeStage: stage },
      shader: { add }, env: () => NULL_ENV, onEffects: () => () => {}, debugSwitch,
    } as unknown as GfxRuntime);
    expect([add, hook, stage].map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);
    expect(debugSwitch.mock.calls.map((c) => c[0])).toEqual(['bloomInputCap']);
    // the switch's callback reaches the bloom pass that was installed (not a copy): off lifts the cap, on restores it
    const bloom = addPass.mock.calls.map((c) => c[0] as BloomPass).find((p) => p.id === 'bloom')!;
    bloom.enabled(fx({ bloom: true }), env(false));
    bloom.resize!(800, 600);
    const cap = bloom.bloom!.materialHighPassFilter.uniforms.dwBCap;
    const onSwitch = debugSwitch.mock.calls[0][1];
    onSwitch(false);
    expect(cap.value).toBe(65504);
    onSwitch(true);
    expect(cap.value).toBe(1.3);
    bloom.dispose!();
  });
});

describe('Phase 2: enablement truth table', () => {
  const ao = createAoPass(), bloom = createBloomPass();
  for (const aoOn of [false, true]) for (const bloomOn of [false, true]) for (const sealed of [false, true]) {
    it(`ao=${aoOn} bloom=${bloomOn} sealed=${sealed}: ao ${aoOn}, bloom ${bloomOn && !sealed}`, () => {
      const e = fx({ ao: aoOn, bloom: bloomOn }), en = env(sealed);
      expect(ao.enabled(e, en)).toBe(aoOn);
      expect(bloom.enabled(e, en)).toBe(bloomOn && !sealed);
    });
  }

  it('the presets: Classic and Low enable neither, Medium and High enable both outdoors, bloom is off sealed', () => {
    for (const p of ['classic', 'low'] as const) {
      expect([ao.enabled(presetEffects(p), env(false)), bloom.enabled(presetEffects(p), env(false))]).toEqual([false, false]);
    }
    for (const p of ['medium', 'high'] as const) {
      expect([ao.enabled(presetEffects(p), env(false)), bloom.enabled(presetEffects(p), env(false))]).toEqual([true, true]);
      expect([ao.enabled(presetEffects(p), env(true)), bloom.enabled(presetEffects(p), env(true))]).toEqual([true, false]);
    }
  });

  it('bloom reads sealed state through env each call (no caching)', () => {
    let sealed = false;
    const en: GfxWorldEnv = { ...NULL_ENV, sealedInterior: () => sealed };
    const e = fx({ bloom: true });
    expect(bloom.enabled(e, en)).toBe(true);
    sealed = true;
    expect(bloom.enabled(e, en)).toBe(false);
    sealed = false;
    expect(bloom.enabled(e, en)).toBe(true);
  });
});

describe('Phase 2: AO targets (half resolution, resize, dispose)', () => {
  it('aoHalfSize halves, floors, never below one pixel', () => {
    expect(aoHalfSize(800, 600)).toEqual({ width: 400, height: 300 });
    expect(aoHalfSize(801, 601)).toEqual({ width: 400, height: 300 });
    expect(aoHalfSize(1, 1)).toEqual({ width: 1, height: 1 });
    expect(aoHalfSize(3, 2)).toEqual({ width: 1, height: 1 });
  });

  it('nothing is allocated before resize; resize allocates two 8-bit half-size targets with no depth', () => {
    const ao = createAoPass();
    expect(ao.targets).toBeNull();
    ao.enabled(fx({ ao: true }), NULL_ENV);
    ao.resize!(1601, 901);
    const t = ao.targets!;
    expect([t.ao.width, t.ao.height, t.blur.width, t.blur.height]).toEqual([800, 450, 800, 450]);
    expect(t.ao).not.toBe(t.blur);
    for (const rt of [t.ao, t.blur]) {
      expect(rt.texture.type).toBe(THREE.UnsignedByteType);
      expect(rt.depthBuffer).toBe(false);
    }
  });

  it('resize to the same size keeps the targets; a new size frees the old ones and allocates new', () => {
    const ao = createAoPass();
    ao.enabled(fx({ ao: true }), NULL_ENV);
    ao.resize!(800, 600);
    const first = ao.targets!;
    ao.resize!(800, 600);
    expect(ao.targets).toBe(first);
    const freed: string[] = [];
    first.ao.addEventListener('dispose', () => freed.push('ao'));
    first.blur.addEventListener('dispose', () => freed.push('blur'));
    ao.resize!(1000, 500);
    expect(freed.sort()).toEqual(['ao', 'blur']);
    expect(ao.targets).not.toBe(first);
    expect([ao.targets!.ao.width, ao.targets!.ao.height]).toEqual([500, 250]);
  });

  it('dispose frees both targets and clears them; a later resize allocates again', () => {
    const ao = createAoPass();
    ao.enabled(fx({ ao: true }), NULL_ENV);
    ao.resize!(800, 600);
    const t = ao.targets!;
    const freed: string[] = [];
    t.ao.addEventListener('dispose', () => freed.push('ao'));
    t.blur.addEventListener('dispose', () => freed.push('blur'));
    ao.dispose!();
    expect(freed.sort()).toEqual(['ao', 'blur']);
    expect(ao.targets).toBeNull();
    ao.dispose!(); // idempotent
    expect(freed).toHaveLength(2);
    ao.resize!(640, 480);
    expect(ao.targets).not.toBeNull();
    expect(ao.targets!.ao.width).toBe(320);
  });

  it('the pipeline drives it: the first enabled frame allocates; a new frame size resizes on a new size; pipeline.dispose frees', () => {
    effects = fx({ ao: true });
    curEnv = NULL_ENV;
    camera = new THREE.PerspectiveCamera(60, 800 / 600, 0.1, 400);
    const r = fakeRenderer();
    const pipeline = new GfxPipeline({ scene: () => new THREE.Scene(), camera: () => camera, state: () => ({ chosen: 'medium', active: 'medium', effects, chosenEffects: effects }), env: () => curEnv });
    pipeline.renderFrame(r.asRenderer(), () => {});
    const ao = createAoPass();
    expect(ao.targets).toBeNull();
    pipeline.addPass(ao);
    expect(ao.targets).toBeNull(); // registered while not yet asked: nothing allocated
    pipeline.renderFrame(r.asRenderer(), () => {});
    expect([ao.targets!.ao.width, ao.targets!.ao.height]).toEqual([400, 300]);
    r.w = 1000; r.h = 700;
    pipeline.renderFrame(r.asRenderer(), () => {});
    expect([ao.targets!.ao.width, ao.targets!.ao.height]).toEqual([500, 350]);
    const t = ao.targets!;
    const freed: string[] = [];
    t.ao.addEventListener('dispose', () => freed.push('ao'));
    pipeline.dispose();
    expect(freed).toEqual(['ao']);
    expect(ao.targets).toBeNull();
  });

  it('a pass that is off allocates nothing on resize (Low pays nothing); render allocates on first use; a held target follows the size even once off', () => {
    const ao = createAoPass(), bloom = createBloomPass();
    ao.enabled(fx({}), NULL_ENV); bloom.enabled(fx({ bloom: true }), env(true)); // off, and bloom sealed
    ao.resize!(800, 600); bloom.resize!(800, 600);
    expect([ao.targets, bloom.bloom]).toEqual([null, null]);
    ao.enabled(fx({ ao: true }), NULL_ENV); bloom.enabled(fx({ bloom: true }), env(false));
    ao.resize!(800, 600); bloom.resize!(800, 600);
    expect([ao.targets!.ao.width, bloom.bloom!.renderTargetBright.width]).toEqual([400, 400]);
    ao.enabled(fx({}), NULL_ENV); bloom.enabled(fx({}), env(false)); // shed to Low: kept, not reallocated per frame
    const held = [ao.targets, bloom.bloom];
    ao.resize!(1000, 600); bloom.resize!(1000, 600);
    expect([ao.targets!.ao.width, bloom.bloom!.renderTargetBright.width]).toEqual([500, 500]);
    expect(bloom.bloom).toBe(held[1]);
  });

  it('through the pipeline: a Low frame allocates no AO or bloom target; a Medium frame does, at the frame size', () => {
    camera = new THREE.PerspectiveCamera(60, 800 / 600, 0.1, 400);
    const r = fakeRenderer();
    const ao = createAoPass(), bloom = createBloomPass();
    const pipeline = new GfxPipeline({ scene: () => new THREE.Scene(), camera: () => camera, state: () => ({ chosen: 'medium', active: 'medium', effects, chosenEffects: effects }), env: () => curEnv });
    pipeline.addPass(ao);
    pipeline.addPass(bloom);
    curEnv = NULL_ENV;
    effects = presetEffects('low');
    pipeline.renderFrame(r.asRenderer(), () => {});
    expect([ao.targets, bloom.bloom]).toEqual([null, null]);
    expect(r.draws.filter((d) => !isComposite(d))).toEqual([]);
    effects = presetEffects('medium');
    pipeline.renderFrame(r.asRenderer(), () => {});
    expect([ao.targets!.ao.width, bloom.bloom!.renderTargetBright.width]).toEqual([400, 400]);
    expect(drawsOf(r, APPLY_AO_FRAG)).toHaveLength(1);
  });

  it('removing the pass frees its targets', () => {
    const pipeline = installed();
    const ao = createAoPass();
    const remove = pipeline.addPass(ao);
    ao.enabled(fx({ ao: true }), NULL_ENV);
    ao.resize!(100, 100);
    remove();
    expect(ao.targets).toBeNull();
  });
});

describe('Phase 2: bloom allocation and constants', () => {
  it('portal-glow: the high pass scales its input to a luminance of at most BLOOM_INPUT_CAP (the outdoor lit-surface ceiling), through one uniform the switch drives', () => {
    expect(BLOOM_INPUT_CAP).toBe(DW_LIGHT_CEILING_HDR);
    expect(BLOOM_INPUT_CAP).toBe(1.3);
    const b = createBloomPass();
    b.enabled(fx({ bloom: true }), env(false));
    b.resize!(800, 600);
    const m = b.bloom!.materialHighPassFilter;
    const fs = m.fragmentShader;
    const count = (needle: string): number => fs.split(needle).length - 1;
    // the capped line starts with three's own texel read, so that read appears once (inside it), followed by the scale
    expect([count(HIGH_PASS_TEXEL_CAPPED), count(HIGH_PASS_TEXEL), count('texel.rgb *= min( 1.0, dwBCap /'), count('uniform float dwBCap;')]).toEqual([1, 1, 1, 1]);
    expect(fs.indexOf('uniform float dwBCap;')).toBeLessThan(fs.indexOf(HIGH_PASS_TEXEL_CAPPED));
    expect(m.uniforms.dwBCap.value).toBe(1.3);
    b.setDebugCap(false); // bloomInputCap off: no cap (the largest half float)
    expect(m.uniforms.dwBCap.value).toBe(65504);
    b.setDebugCap(true);
    expect(m.uniforms.dwBCap.value).toBe(1.3);
    b.dispose!();
  });

  it('portal-glow: the cap scales the texel to a luminance of at most the cap; a saturated source stays above the bloom threshold', () => {
    // the shader line is exactly the model's formula: scale = min( 1.0, cap / Rec. 709 luminance ), floor 0.0001
    expect(HIGH_PASS_TEXEL_CAPPED).toBe('vec4 texel = texture2D( tDiffuse, vUv ); texel.rgb = min( texel.rgb, vec3( 65504.0 ) ); texel.rgb *= min( 1.0, dwBCap / max( dot( texel.rgb, vec3( 0.2126, 0.7152, 0.0722 ) ), 0.0001 ) );');
    expect([...BLOOM_LUMA]).toEqual([0.2126, 0.7152, 0.0722]);
    const luma = (c: readonly number[]): number => c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722;
    const orange = [4, 1.5, 0.2] as const;
    const capped = capTexel(orange, 1.3);
    // luminance cap: the capped luminance is the cap (a brightest-channel cap gives 0.63, a per-channel min 1.22)
    expect(luma(capped)).toBeCloseTo(1.3, 10);
    expect(luma(capped)).toBeGreaterThan(BLOOM_THRESHOLD); // still blooms: the soft halo survives
    expect(capped[0]).toBeGreaterThan(1.3); // the dominant channel may exceed the cap
    expect(capTexel([2, 2, 2], 1.3).map((v) => +v.toFixed(10))).toEqual([1.3, 1.3, 1.3]); // white: every channel at the cap
    expect(capTexel([0.9, 0.5, 0.1], 1.3)).toEqual([0.9, 0.5, 0.1]); // under the cap: untouched
    expect(capTexel([0, 0, 0], 1.3)).toEqual([0, 0, 0]); // black: no division by zero
    expect(capTexel([4, 1.5, 0.2], 65504)).toEqual([4, 1.5, 0.2]); // switch off: no cap
    // an infinite channel is clamped to the largest half float first: the result is finite, never NaN
    const inf = capTexel([Infinity, 1, 0], 1.3);
    expect(inf.every((v) => Number.isFinite(v))).toBe(true);
    expect(luma(inf)).toBeCloseTo(1.3, 10);
  });

  it('portal-glow: the capped texel keeps the source hue (channel ratios), never clamps channels apart', () => {
    const ratio = (c: readonly number[]): number[] => [1, c[1] / c[0], c[2] / c[0]].map((v) => +v.toFixed(10));
    for (const src of [[4, 1.5, 0.2], [6, 0.5, 2], [1.4, 3, 0.9]] as const) {
      // a per-channel min would turn (4, 1.5, 0.2) into (1.3, 1.3, 0.2): yellow, not orange
      expect([src, ratio(capTexel(src, 1.3))]).toEqual([src, ratio(src)]);
    }
  });

  it('portal-glow: the switch set before the bloom exists still applies once it is allocated', () => {
    const b = createBloomPass();
    b.setDebugCap(false);
    b.enabled(fx({ bloom: true }), env(false));
    b.resize!(800, 600);
    expect(b.bloom!.materialHighPassFilter.uniforms.dwBCap.value).toBe(65504);
    b.dispose!();
  });

  it('capHighPass leaves a shader without exactly one of each anchor untouched and says so', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cap = { value: 1.3 };
    for (const fragmentShader of [`${HIGH_PASS_PARS}\nvoid main() {}`, `void main() { ${HIGH_PASS_TEXEL} }`, `${HIGH_PASS_PARS}\n${HIGH_PASS_TEXEL}\n${HIGH_PASS_TEXEL}`]) {
      const m = new THREE.ShaderMaterial({ fragmentShader, uniforms: {} });
      expect([capHighPass(m, cap), m.fragmentShader === fragmentShader, 'dwBCap' in m.uniforms]).toEqual([false, true, false]);
    }
    expect(warn).toHaveBeenCalledTimes(3);
    const ok = new THREE.ShaderMaterial({ fragmentShader: `${HIGH_PASS_PARS}\nvoid main() { ${HIGH_PASS_TEXEL} }`, uniforms: {} });
    expect([capHighPass(ok, cap), ok.uniforms.dwBCap === cap, ok.fragmentShader.includes(HIGH_PASS_TEXEL_CAPPED)]).toEqual([true, true, true]);
  });

  it('capHighPass is idempotent: a second call on a capped shader changes nothing and returns false', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    warn.mockClear(); // an earlier test's spy on console.warn may still be counting
    const cap = { value: 1.3 };
    const m = new THREE.ShaderMaterial({ fragmentShader: `${HIGH_PASS_PARS}\nvoid main() { ${HIGH_PASS_TEXEL} }`, uniforms: {} });
    expect(capHighPass(m, cap)).toBe(true);
    const once = m.fragmentShader;
    expect(capHighPass(m, { value: 2 })).toBe(false);
    expect(m.fragmentShader).toBe(once);
    expect([once.split('uniform float dwBCap;').length - 1, once.split('texel.rgb *=').length - 1, m.uniforms.dwBCap]).toEqual([1, 1, cap]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('resize creates the UnrealBloomPass with the tuned values; a second resize resizes it; dispose frees it', () => {
    const b = createBloomPass();
    expect(b.bloom).toBeNull();
    b.enabled(fx({ bloom: true }), env(false));
    b.resize!(800, 600);
    const bp = b.bloom!;
    expect([bp.strength, bp.radius, bp.threshold]).toEqual([0.22, 0.3, 0.92]);
    expect([BLOOM_STRENGTH, BLOOM_RADIUS, BLOOM_THRESHOLD]).toEqual([0.22, 0.3, 0.92]);
    expect([bp.renderTargetBright.width, bp.renderTargetBright.height]).toEqual([400, 300]); // the bloom works at half size
    b.resize!(1000, 500);
    expect(b.bloom).toBe(bp);
    expect([bp.renderTargetBright.width, bp.renderTargetBright.height]).toEqual([500, 250]);
    const disposed = vi.spyOn(bp, 'dispose');
    b.dispose!();
    expect(disposed).toHaveBeenCalledTimes(1);
    expect(b.bloom).toBeNull();
    b.dispose!();
    expect(disposed).toHaveBeenCalledTimes(1);
    b.resize!(640, 480);
    expect(b.bloom).not.toBe(bp);
  });
});

// ---------------------------------------------------------------- the draws

interface Draw { target: THREE.WebGLRenderTarget | null; mat: THREE.ShaderMaterial; uniforms: Record<string, unknown> }

function fakeRenderer() {
  const r = {
    w: 800, h: 600,
    target: null as THREE.WebGLRenderTarget | null,
    autoClear: true,
    clearColor: new THREE.Color(0x123456),
    clearAlpha: 0.5,
    draws: [] as Draw[],
    /** Throw on the nth draw whose target is `throwOn.target` when set. */
    throwAfterDraws: -1,
    info: { autoReset: true, render: { calls: 0, triangles: 0, points: 0, lines: 0, frame: 0 } },
    toneMapping: THREE.NoToneMapping,
    getRenderTarget() { return this.target; },
    setRenderTarget(t: THREE.WebGLRenderTarget | null) { this.target = t; },
    clear() {},
    getClearColor(c: THREE.Color) { return c.copy(this.clearColor); },
    getClearAlpha() { return this.clearAlpha; },
    setClearColor(c: THREE.Color, a = 1) { this.clearColor.copy(c); this.clearAlpha = a; },
    getDrawingBufferSize(v: THREE.Vector2) { return v.set(this.w, this.h); },
    render(obj: THREE.Object3D) {
      const m = (obj as THREE.Mesh).material as THREE.ShaderMaterial | undefined;
      if (!m || !m.uniforms) return; // the world draw
      if (this.throwAfterDraws === 0) throw new Error('draw failed');
      if (this.throwAfterDraws > 0) this.throwAfterDraws--;
      const snap: Record<string, unknown> = {};
      for (const [k, u] of Object.entries(m.uniforms)) {
        const v = (u as THREE.IUniform).value as unknown;
        snap[k] = v && typeof (v as { clone?: unknown }).clone === 'function' && !(v as { isTexture?: boolean }).isTexture ? (v as { clone(): unknown }).clone() : v;
      }
      this.draws.push({ target: this.target, mat: m, uniforms: snap });
    },
    asRenderer() { return this as unknown as THREE.WebGLRenderer; },
  };
  return r;
}

const drawsOf = (r: ReturnType<typeof fakeRenderer>, frag: string) => r.draws.filter((d) => d.mat.fragmentShader === frag);
const isComposite = (d: Draw) => 'tColor' in d.uniforms && 'tScene' in d.uniforms;
const isCopy = (d: Draw) => 'dwBTex' in d.uniforms;

function frame(eff: GfxEffects, e: GfxWorldEnv, r = fakeRenderer()) {
  effects = eff;
  curEnv = e;
  camera = new THREE.PerspectiveCamera(50, r.w / r.h, 0.3, 300);
  camera.position.set(1, 2, 3);
  camera.updateMatrixWorld();
  const pipeline = installed();
  let err: unknown = null;
  try { pipeline.renderFrame(r.asRenderer(), () => {}); } catch (x) { err = x; }
  return { r, pipeline, err };
}

describe('Phase 2: what the draws receive', () => {
  it('AO only: depth -> half AO -> half blur -> apply into the first pass target; the composite reads the apply output', () => {
    const { r, err } = frame(fx({ ao: true }), NULL_ENV);
    expect(err).toBeNull();
    const [ssao] = drawsOf(r, SSAO_FRAG), [blur] = drawsOf(r, BLUR_FRAG), [apply] = drawsOf(r, APPLY_AO_FRAG);
    expect(ssao && blur && apply).toBeTruthy();
    expect(r.draws.filter(isCopy)).toHaveLength(0);
    expect([ssao.target!.width, ssao.target!.height]).toEqual([400, 300]);
    expect([blur.target!.width, blur.target!.height]).toEqual([400, 300]);
    expect([apply.target!.width, apply.target!.height]).toEqual([800, 600]);
    // blur reads what the AO draw wrote; apply reads the blur's result
    expect((blur.uniforms.dwAoTex as THREE.Texture)).toBe(ssao.target!.texture);
    expect((apply.uniforms.dwAoTex as THREE.Texture)).toBe(blur.target!.texture);
    // the composite reads the apply output (the last pass's target)
    const comp = r.draws.find(isComposite)!;
    expect(comp.uniforms.tColor).toBe(apply.target!.texture);
    expect(comp.target).toBeNull();
  });

  it('AO reads the scene target depth and the camera projection, with the tuned constants', () => {
    const { r } = frame(fx({ ao: true }), NULL_ENV);
    const [ssao] = drawsOf(r, SSAO_FRAG), [apply] = drawsOf(r, APPLY_AO_FRAG);
    const comp = r.draws.find(isComposite)!;
    const sceneTex = comp.uniforms.tScene as THREE.Texture;
    expect(sceneTex).toBeTruthy();
    const depth = ssao.uniforms.dwAoDepth as THREE.DepthTexture;
    expect(depth.isDepthTexture).toBe(true);
    expect([depth.image.width, depth.image.height]).toEqual([800, 600]);
    expect((apply.uniforms.dwAoColor as THREE.Texture)).toBe(sceneTex); // AO is the first pass: it reads the scene
    const cam = new THREE.PerspectiveCamera(50, 800 / 600, 0.3, 300);
    expect((ssao.uniforms.dwAoProj as THREE.Matrix4).elements).toEqual(cam.projectionMatrix.elements);
    expect((ssao.uniforms.dwAoProjInv as THREE.Matrix4).elements).toEqual(cam.projectionMatrixInverse.elements);
    expect((ssao.uniforms.dwAoTexel as THREE.Vector2).toArray()).toEqual([1 / 800, 1 / 600]);
    expect(ssao.uniforms.dwAoMaxDist).toBe(70);
    expect(AO_MAX_DIST).toBe(70);
    expect(ssao.uniforms.dwAoRadius).toBe(AO_RADIUS);
    expect(apply.uniforms.dwAoStrength).toBe(0.9);
    expect(AO_STRENGTH).toBe(0.9);
    const [blur] = drawsOf(r, BLUR_FRAG);
    expect((blur.uniforms.dwAoTexel as THREE.Vector2).toArray()).toEqual([1 / 400, 1 / 300]);
  });

  it('the AO shaders keep the camera-facing normal flip and the distance fade', () => {
    expect(SSAO_FRAG).toContain('if ( dot( n, p ) > 0.0 ) n = -n;');
    expect(SSAO_FRAG).toContain('if ( dist > dwAoMaxDist )');
    expect(SSAO_FRAG).toContain('smoothstep( dwAoMaxDist * 0.6, dwAoMaxDist, dist )');
    expect(APPLY_AO_FRAG).toContain('mix( 1.0, texture2D( dwAoTex, vUv ).r, dwAoStrength )');
  });

  it('the range check (aoRangeWeight is its TS reference): an occluder more than one radius away in depth counts for nothing', () => {
    expect(SSAO_FRAG).toContain(`float range = 1.0 - smoothstep( ${glslFloat(AO_RANGE_FADE[0])} * r, ${glslFloat(AO_RANGE_FADE[1])} * r, abs( p.z - sz ) );`);
    expect(AO_RANGE_FADE).toEqual([0.5, 1]);
    // Contact (feet on the floor, the floor-wall crease): full weight.
    expect(aoRangeWeight(AO_RADIUS, 0)).toBe(1);
    expect(aoRangeWeight(AO_RADIUS, 0.5 * AO_RADIUS)).toBe(1);
    // The player 1.5 m in front of the ground or wall behind it on screen: nothing (the old check gave about 0.7,
    // the halo the owner saw following the player, 2026-12-01).
    expect(aoRangeWeight(AO_RADIUS, 1.5)).toBe(0);
    expect(aoRangeWeight(AO_RADIUS, -1.5)).toBe(0);
    let prev = 1;
    for (let dz = 0; dz <= 2; dz += 0.01) { const w = aoRangeWeight(AO_RADIUS, dz); expect(w).toBeLessThanOrEqual(prev); prev = w; }
  });

  it('bloom only: copy input into the first pass target, bloom blends onto that same target, the composite reads it', () => {
    const { r, err } = frame(fx({ bloom: true }), env(false));
    expect(err).toBeNull();
    expect(drawsOf(r, SSAO_FRAG)).toHaveLength(0);
    const [copy] = r.draws.filter(isCopy);
    expect(copy).toBeTruthy();
    const comp = r.draws.find(isComposite)!;
    expect(copy.uniforms.dwBTex).toBe(comp.uniforms.tScene); // the input was the scene
    expect(copy.target).not.toBeNull();
    const iCopy = r.draws.indexOf(copy), iComp = r.draws.indexOf(comp);
    expect(iComp).toBeGreaterThan(iCopy + 5); // the bloom's own draws sit between
    expect(r.draws[iComp - 1].target).toBe(copy.target); // the last bloom draw blends onto the copy target
    expect(comp.uniforms.tColor).toBe(copy.target!.texture);
  });

  it('AO then bloom: bloom copies the AO output into the other pass target; the composite reads that', () => {
    const { r } = frame(fx({ ao: true, bloom: true }), env(false));
    const [apply] = drawsOf(r, APPLY_AO_FRAG);
    const [copy] = r.draws.filter(isCopy);
    expect(copy.uniforms.dwBTex).toBe(apply.target!.texture);
    expect(copy.target).not.toBe(apply.target);
    expect(r.draws.find(isComposite)!.uniforms.tColor).toBe(copy.target!.texture);
  });

  it('sealed interior: no bloom draws, AO still runs', () => {
    const { r } = frame(fx({ ao: true, bloom: true }), env(true));
    expect(r.draws.filter(isCopy)).toHaveLength(0);
    expect(drawsOf(r, APPLY_AO_FRAG)).toHaveLength(1);
    const comp = r.draws.find(isComposite)!;
    expect(comp.uniforms.tColor).toBe(drawsOf(r, APPLY_AO_FRAG)[0].target!.texture);
    expect(r.draws.indexOf(comp)).toBe(r.draws.length - 1);
  });

  it('neither effect: no pass draws at all, only the composite', () => {
    const { r } = frame(fx({}), NULL_ENV);
    expect(r.draws.filter((d) => !isComposite(d))).toEqual([]);
  });

  it('the pipeline keeps HalfFloat storage while either pass is on (hdr), 8-bit with neither', () => {
    for (const [e, hdr] of [[fx({ ao: true }), true], [fx({ bloom: true }), true], [fx({}), false]] as const) {
      const { r } = frame(e, NULL_ENV);
      const comp = r.draws.find(isComposite)!;
      expect((comp.uniforms.tScene as THREE.Texture).type).toBe(hdr ? THREE.HalfFloatType : THREE.UnsignedByteType);
    }
  });

  it('renderer state: clear colour, clear alpha and autoClear are what they were after a full frame', () => {
    const r = fakeRenderer();
    r.autoClear = false;
    frame(fx({ ao: true, bloom: true }), env(false), r);
    expect(r.clearColor.getHex()).toBe(0x123456);
    expect(r.clearAlpha).toBe(0.5);
    expect(r.autoClear).toBe(false);
  });

  it('a draw that throws inside the bloom pass still leaves clear colour, alpha and autoClear as they were', () => {
    for (const after of [0, 1, 3, 8]) {
      const r = fakeRenderer();
      r.autoClear = false;
      r.throwAfterDraws = after; // draws that succeed before the throw
      const { err } = frame(fx({ bloom: true }), env(false), r);
      expect(err).toBeInstanceOf(Error);
      expect(r.clearColor.getHex()).toBe(0x123456);
      expect(r.clearAlpha).toBe(0.5);
      expect(r.autoClear).toBe(false);
    }
  });
});

describe('Phase 2: the passes alone', () => {
  it('AO reads the previous pass output, not the scene, when an earlier pass is enabled', () => {
    effects = fx({ ao: true });
    curEnv = NULL_ENV;
    camera = new THREE.PerspectiveCamera(50, 800 / 600, 0.3, 300);
    const r = fakeRenderer();
    const pipeline = installed();
    let seen: THREE.Texture | null = null;
    pipeline.addPass({
      id: 'early', order: PASS_ORDER.ao - 50, enabled: () => true, hdr: true,
      render: (_ctx, input, output) => { seen = input; r.setRenderTarget(output); r.render(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.ShaderMaterial({ uniforms: { dwEarly: { value: 1 } } }))); },
    });
    pipeline.renderFrame(r.asRenderer(), () => {});
    const early = r.draws.find((d) => 'dwEarly' in d.uniforms)!;
    const [apply] = drawsOf(r, APPLY_AO_FRAG);
    expect(seen).not.toBeNull();
    expect(apply.uniforms.dwAoColor).toBe(early.target!.texture);
    expect(apply.uniforms.dwAoColor).not.toBe(seen);
    expect(apply.target).not.toBe(early.target);
  });

  it('bloom restores clear colour, alpha and autoClear itself when its draw throws (called without the pipeline)', () => {
    const r = fakeRenderer();
    r.autoClear = true; // UnrealBloomPass sets it false while drawing and does not restore it on a throw
    const bloom = createBloomPass();
    bloom.resize!(64, 64);
    const target = new THREE.WebGLRenderTarget(64, 64, { type: THREE.HalfFloatType });
    const ctx = { renderer: r.asRenderer(), width: 64, height: 64 } as never;
    r.throwAfterDraws = 3;
    expect(() => bloom.render(ctx, new THREE.Texture(), target)).toThrow('draw failed');
    expect(r.clearColor.getHex()).toBe(0x123456);
    expect(r.clearAlpha).toBe(0.5);
    expect(r.autoClear).toBe(true);
  });

  it('bloom renders without a prior resize (lazy allocation) and then owns a pass', () => {
    const r = fakeRenderer();
    const bloom = createBloomPass();
    expect(bloom.bloom).toBeNull();
    bloom.render({ renderer: r.asRenderer(), width: 64, height: 64 } as never, new THREE.Texture(), new THREE.WebGLRenderTarget(64, 64));
    expect(bloom.bloom).not.toBeNull();
    expect(r.draws.some(isCopy)).toBe(true);
  });
});

describe('Phase 2: gfx-ab expectation rows', () => {
  const rows = POST_TABLE.rows;
  const find = (scene: string, b: string) => rows.filter((r) => r.scene === scene && r.b === b);

  it('ao differs at noon and in the dungeon', () => {
    for (const scene of ['holtburg-noon', 'dungeon']) {
      const [row] = find(scene, 'fx:ao');
      expect(row).toMatchObject({ expect: 'differs', minPctOver: 1 });
      expect(row.a ?? 'classic').toBe('classic');
    }
  });

  it('bloom differs at midnight and is identical in the dungeon', () => {
    expect(find('holtburg-midnight', 'fx:bloom')[0]).toMatchObject({ expect: 'any' });
    expect(find('dungeon', 'fx:bloom')[0]).toMatchObject({ expect: 'identical' });
    expect(find('holtburg-noon', 'fx:bloom')).toEqual([]); // not claimed: daylight bloom is the GPU's call
  });

  it('medium differs everywhere, with the 10 percent floor', () => {
    expect(find('*', 'medium')).toHaveLength(1);
    expect(find('*', 'medium')[0]).toMatchObject({ expect: 'differs', minPctOver: 10 });
  });

  it('the table has exactly those five rows and resolves into waveb with its id', () => {
    expect(rows).toHaveLength(5);
    expect(POST_TABLE.id).toBe('post');
    const resolved = resolveExpect('waveb').rows.filter((r) => r.table === 'post');
    expect(resolved).toHaveLength(5);
  });

  it('every row names real captures and scenes; every differs row has a floor', () => {
    const scenes = ['*', 'holtburg-noon', 'holtburg-midnight', 'dungeon'];
    for (const r of rows) {
      expect(scenes).toContain(r.scene);
      expect(r.b === 'medium' || r.b === 'fx:ao' || r.b === 'fx:bloom').toBe(true);
      if (r.expect === 'differs') expect(r.minPctOver).toBeGreaterThan(0);
      expect(r.note).toBeTruthy();
    }
  });
});
