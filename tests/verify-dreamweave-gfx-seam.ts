/**
 * DreamWeave Enhanced Graphics, Wave B seam (dreamweave/gfx/shaderRegistry.ts, runtime.ts, env.ts,
 * uniforms.ts, the GfxPipeline frame hooks and composite stages, install.ts's runtime and effects fan-out,
 * tools/lib/gfx-ab-expect). The hard requirement pinned here: with no phase registered and the scaffold
 * uniforms at their defaults, every retail program takes the retail light line verbatim and the
 * composite never writes the copied colour, so every preset renders as Classic.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { GfxPipeline, compositeFragment, type GfxCompositeStage, type GfxFrameContext } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import { installEnhancedGraphics, GFX_FEATURES, GFX_DEBUG_TOOLS, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxEffects, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import {
  createRetailShaderRegistry, ceilingFor, MAIN_ANCHOR, RETAIL_LIGHT_ASSIGN, SCAFFOLD_CACHE_KEY,
  VERTEX_BACK_ANCHOR, VERTEX_FRONT_ANCHOR, type RetailShaderStep,
} from '../packages/renderer/src/dreamweave/gfx/shaderRegistry.js';
import { DW_LIGHT_CEILING_HDR, DW_SOURCE_RAMP, SCAFFOLD_DEFAULTS, STAGE_ORDER, STEP_ORDER } from '../packages/renderer/src/dreamweave/gfx/uniforms.js';
import { createGfxWorldEnv, NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxRuntime } from '../packages/renderer/src/dreamweave/gfx/runtime.js';
import {
  applyRetailLighting, RETAIL_LIGHT_LINE, setRetailShaderExtension, type RetailLightingKind,
} from '../packages/renderer/src/models/RetailLighting.js';
import { BASE_TABLE } from '../tools/lib/gfx-ab-expect/base.ts';
import { LOOK_TABLE } from '../tools/lib/gfx-ab-expect/look.ts';
import { POST_TABLE } from '../tools/lib/gfx-ab-expect/post.ts';
import { LIGHTS_TABLE } from '../tools/lib/gfx-ab-expect/lights.ts';
import { resolveExpect } from '../tools/lib/gfx-ab-expect/index.ts';

afterEach(() => { setRetailShaderExtension(null); vi.restoreAllMocks(); });

const KINDS: readonly RetailLightingKind[] = ['landscape', 'object', 'envcell', 'cellobject', 'sky'];

/** Compile a retail Lambert program's sources the way three.js would hand them to onBeforeCompile. */
function compile(kind: RetailLightingKind) {
  const mat = applyRetailLighting(new THREE.MeshLambertMaterial(), kind);
  const shader = {
    uniforms: {} as Record<string, THREE.IUniform>,
    vertexShader: THREE.ShaderLib.lambert.vertexShader,
    fragmentShader: THREE.ShaderLib.lambert.fragmentShader,
  };
  mat.onBeforeCompile(shader as never, null as never);
  return { mat, shader };
}

const count = (s: string, needle: string) => s.split(needle).length - 1;

const step = (id: string, order: number, extra: Partial<RetailShaderStep> = {}): RetailShaderStep => ({
  id, order, kinds: ['landscape', 'object', 'envcell', 'cellobject'], compile: 'always', ...extra,
});

function frameCtx(effects: Readonly<GfxEffects> = NO_EFFECTS, env: GfxWorldEnv = NULL_ENV): GfxFrameContext {
  return { renderer: {} as THREE.WebGLRenderer, scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), effects, env, frame: 1 };
}

describe('Wave B seam: the identity (empty registry = Classic)', () => {
  it('the HDR ceiling sits below the light-source ramp (a lit surface is never restored as a flame)', () => {
    expect(DW_SOURCE_RAMP[0]).toBeGreaterThan(DW_LIGHT_CEILING_HDR);
    expect(DW_SOURCE_RAMP[1]).toBeGreaterThan(DW_SOURCE_RAMP[0]);
  });

  it('the Classic branch is the retail light line itself, as an assignment', () => {
    expect(RETAIL_LIGHT_LINE.startsWith('vec3 acLight = ')).toBe(true);
    expect(RETAIL_LIGHT_ASSIGN).toBe(RETAIL_LIGHT_LINE.slice('vec3 '.length));
    expect(RETAIL_LIGHT_ASSIGN).toBe('acLight = clamp( AC_VERTEX_LIGHT + totalEmissiveRadiance, 0.0, 1.0 );');
  });

  it('a fresh registry starts at the defaults, which select the retail branch; with no step updateScaffold keeps them', () => {
    const reg = createRetailShaderRegistry();
    expect(SCAFFOLD_DEFAULTS).toEqual({ dwRawLight: 0, dwCeiling: 1 });
    expect(reg.scaffold.dwRawLight.value).toBe(0);
    expect(reg.scaffold.dwCeiling.value).toBe(1);
    reg.updateScaffold(frameCtx(presetEffects('high')));
    expect(reg.scaffold.dwRawLight.value).toBe(0);
    expect(reg.scaffold.dwCeiling.value).toBe(1);
  });

  for (const kind of KINDS.filter((k) => k !== 'sky')) {
    it(`${kind}: the empty scaffold only splices around the retail anchors; the retail line runs whenever dwRawLight <= 0.5`, () => {
      const plain = compile(kind).shader;
      const reg = createRetailShaderRegistry();
      setRetailShaderExtension(reg.extension(), reg.cacheKey());
      const { shader } = compile(kind);
      const fs = shader.fragmentShader, vs = shader.vertexShader;
      // Fragment: the retail text before main, between main and the line, and after the line, all unchanged.
      const [pre, rest] = splitOnce(plain.fragmentShader, MAIN_ANCHOR);
      const [mid, post] = splitOnce(rest, RETAIL_LIGHT_LINE);
      expect(fs.startsWith(pre)).toBe(true);
      expect(fs).toContain(MAIN_ANCHOR + mid);
      expect(fs.endsWith(post)).toBe(true);
      expect(fs).not.toContain(RETAIL_LIGHT_LINE);
      const branch = fs.slice(fs.indexOf(MAIN_ANCHOR + mid) + (MAIN_ANCHOR + mid).length, fs.length - post.length);
      expect(branch).toMatch(/^vec3 acLight;\s*if \( dwRawLight > 0\.5 \) \{[\s\S]*\} else \{\s*acLight = clamp\( AC_VERTEX_LIGHT \+ totalEmissiveRadiance, 0\.0, 1\.0 \);\s*\}$/);
      // Vertex: the retail text is intact around the inserted blocks, and both varyings are still written as retail writes them.
      const [vpre, vrest] = splitOnce(plain.vertexShader, MAIN_ANCHOR);
      const [vmid, vpost] = splitOnce(vrest, VERTEX_FRONT_ANCHOR);
      expect(vs.startsWith(vpre)).toBe(true);
      expect(vs).toContain(MAIN_ANCHOR + vmid + VERTEX_FRONT_ANCHOR);
      const [between, vtail] = splitOnce(vpost, VERTEX_BACK_ANCHOR);
      expect(vs).toContain(between + VERTEX_BACK_ANCHOR);
      expect(vs.endsWith(vtail)).toBe(true);
      // The scaffold uniforms reach the program at their defaults.
      expect(shader.uniforms.dwRawLight.value).toBe(0);
      expect(shader.uniforms.dwCeiling.value).toBe(1);
    });
  }

  it('the sky is never extended', () => {
    const plain = compile('sky').shader;
    const reg = createRetailShaderRegistry();
    reg.add(step('probe', 1, { vertexSum: 'dwSum += vec3( 1.0 );' }));
    setRetailShaderExtension(reg.extension(), reg.cacheKey());
    const { shader } = compile('sky');
    expect(shader.vertexShader).toBe(plain.vertexShader);
    expect(shader.fragmentShader).toBe(plain.fragmentShader);
    expect(shader.uniforms.dwRawLight).toBeUndefined();
  });

  it('with no phase installed (features: []), install registers no step, pass or stage: only the scaffold hook', () => {
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: fakeController('high'), setShaderExtension: () => {}, features: [] });
    expect(inst.shader.ids).toEqual([]);
    expect(inst.shader.cacheKey()).toBe(SCAFFOLD_CACHE_KEY);
    expect(inst.pipeline.passIds).toEqual([]);
    expect(inst.pipeline.stageIds).toEqual([]);
    expect(inst.pipeline.frameHookIds).toEqual(['scaffold']);
    inst.uninstall();
  });

  it('a High frame with no phases (features: []) leaves the scaffold at its defaults and the composite restore off', () => {
    const h = host();
    const inst = installEnhancedGraphics({ sceneManager: h, controller: fakeController('high'), setShaderExtension: () => {}, features: [] });
    const r = fakeRenderer();
    const quad = captureQuad(r);
    h.frameHook!(asRenderer(r), () => r.render(h.scene, h.camera));
    expect(inst.shader.scaffold.dwRawLight.value).toBe(0);
    expect(inst.shader.scaffold.dwCeiling.value).toBe(1);
    expect(quad()!.material.uniforms.dwSourceRestore.value).toBe(0);
    inst.uninstall();
  });
});

function splitOnce(s: string, anchor: string): [string, string] {
  const i = s.indexOf(anchor);
  expect(i).toBeGreaterThanOrEqual(0);
  expect(s.indexOf(anchor, i + 1)).toBe(-1);
  return [s.slice(0, i), s.slice(i + anchor.length)];
}

describe('Wave B seam: the shader registry', () => {
  it('orders steps by order, then registration; removal drops one', () => {
    const reg = createRetailShaderRegistry();
    reg.add(step('lights', STEP_ORDER.lights));
    const rmHemi = reg.add(step('hemi', STEP_ORDER.hemi));
    reg.add(step('hdr', STEP_ORDER.hdr));
    reg.add(step('hdrb', STEP_ORDER.hdr));
    expect(reg.ids).toEqual(['hemi', 'hdr', 'hdrb', 'lights']);
    rmHemi();
    expect(reg.ids).toEqual(['hdr', 'hdrb', 'lights']);
  });

  it('throws on a duplicate or malformed id', () => {
    const reg = createRetailShaderRegistry();
    reg.add(step('hemi', 1));
    expect(() => reg.add(step('hemi', 2))).toThrow(/duplicate step id/);
    for (const bad of ['', 'Hemi', '1hemi', 'he-mi', 'abcdefghijklm']) expect(() => reg.add(step(bad, 1))).toThrow(/bad step id/);
    expect(reg.ids).toEqual(['hemi']);
  });

  it('throws on a uniform name without the dw prefix, taken by another step, or by the scaffold', () => {
    const reg = createRetailShaderRegistry();
    reg.add(step('hemi', 1, { uniforms: { dwHemi: { value: 0 } } }));
    expect(() => reg.add(step('a', 1, { uniforms: { hemi: { value: 0 } } }))).toThrow(/must start with 'dw'/);
    expect(() => reg.add(step('b', 1, { uniforms: { dwHemi: { value: 0 } } }))).toThrow(/already taken/);
    expect(() => reg.add(step('c', 1, { uniforms: { dwRawLight: { value: 0 } } }))).toThrow(/already taken/);
    expect(() => reg.add(step('d', 1, { uniforms: { dwCeiling: { value: 0 } } }))).toThrow(/already taken/);
    expect(reg.ids).toEqual(['hemi']);
  });

  it('cache key: gfx1 empty, gfx1:<ids in order> otherwise; it suffixes every retail material key', () => {
    const reg = createRetailShaderRegistry();
    expect(reg.cacheKey()).toBe('gfx1');
    reg.add(step('lights', STEP_ORDER.lights));
    reg.add(step('hemi', STEP_ORDER.hemi));
    expect(reg.cacheKey()).toBe('gfx1:hemi.lights');
    const mat = applyRetailLighting(new THREE.MeshLambertMaterial(), 'object');
    const base = mat.customProgramCacheKey();
    setRetailShaderExtension(reg.extension(), reg.cacheKey());
    expect(mat.customProgramCacheKey()).toBe(`${base}|dw:gfx1:hemi.lights`);
    expect(reg.extension()).toBe(reg.extension()); // one function: re-setting the same key is a no-op
  });

  it('a missing anchor leaves the program untouched (fragment line, front varying, back varying or main)', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reg = createRetailShaderRegistry();
    reg.add(step('probe', 1, { vertexSum: 'dwSum += vec3( 1.0 );', fragmentLight: 'dwL += vec3( 1.0 );', uniforms: { dwProbe: { value: 1 } } }));
    const ext = reg.extension();
    const plainSrc = compile('object').shader;
    const cases: Array<[string, (s: { vertexShader: string; fragmentShader: string }) => void]> = [
      ['retail light line', (s) => { s.fragmentShader = s.fragmentShader.replace(RETAIL_LIGHT_LINE, 'vec3 acLight = vec3( 1.0 );'); }],
      ['front varying', (s) => { s.vertexShader = s.vertexShader.replace(VERTEX_FRONT_ANCHOR, 'vAcLight = acSum;'); }],
      ['back varying', (s) => { s.vertexShader = s.vertexShader.replace(VERTEX_BACK_ANCHOR, 'vAcLightBack = acSumBack;'); }],
      ['fragment main', (s) => { s.fragmentShader = s.fragmentShader.replace(MAIN_ANCHOR, 'void main(){'); }],
      ['vertex main', (s) => { s.vertexShader = s.vertexShader.replace(MAIN_ANCHOR, 'void main(){'); }],
    ];
    for (const [what, damage] of cases) {
      const s = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader: plainSrc.vertexShader, fragmentShader: plainSrc.fragmentShader };
      damage(s);
      const before = { vs: s.vertexShader, fs: s.fragmentShader };
      ext(s as never, 'object');
      expect({ what, vs: s.vertexShader, fs: s.fragmentShader, u: Object.keys(s.uniforms) }).toEqual({ what, vs: before.vs, fs: before.fs, u: [] });
    }
    // Control: the undamaged source is extended.
    const s = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader: plainSrc.vertexShader, fragmentShader: plainSrc.fragmentShader };
    ext(s as never, 'object');
    expect(s.fragmentShader).not.toBe(plainSrc.fragmentShader);
    expect(Object.keys(s.uniforms)).toEqual(['dwRawLight', 'dwCeiling', 'dwProbe']);
  });

  it('a missing anchor warns once, naming it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ext = createRetailShaderRegistry().extension();
    const plainSrc = compile('object').shader;
    const damaged = () => ({ uniforms: {}, vertexShader: plainSrc.vertexShader, fragmentShader: plainSrc.fragmentShader.replace(RETAIL_LIGHT_LINE, '// gone-moved-anchor') });
    ext(damaged() as never, 'object');
    ext(damaged() as never, 'object');
    const calls = warn.mock.calls.filter((c) => String(c[0]).includes(RETAIL_LIGHT_LINE));
    expect(calls).toHaveLength(1);
    expect(String(calls[0][0])).toContain('fragment:');
  });

  it('a second extension run leaves the shader unchanged', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reg = createRetailShaderRegistry();
    reg.add(step('probe', 1, { vertexSum: 'dwSum += vec3( 0.0 );', fragmentLight: 'dwL += vec3( 0.0 );', uniforms: { dwProbe: { value: 1 } } }));
    const ext = reg.extension();
    const plainSrc = compile('object').shader;
    const s = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader: plainSrc.vertexShader, fragmentShader: plainSrc.fragmentShader };
    ext(s as never, 'object');
    const once1 = { vs: s.vertexShader, fs: s.fragmentShader, u: Object.keys(s.uniforms) };
    ext(s as never, 'object');
    expect({ vs: s.vertexShader, fs: s.fragmentShader, u: Object.keys(s.uniforms) }).toEqual(once1);
  });

  it('step GLSL containing replacement patterns ($&, $1, $$) is inserted literally', () => {
    const reg = createRetailShaderRegistry();
    const v = '// V $& $1 $$ $` $\' end', f = '// F $& $1 $$ end', pv = '// PV $& end', pf = '// PF $& end';
    reg.add(step('probe', 1, { vertexSum: v, fragmentLight: f, vertexPars: pv, fragmentPars: pf }));
    setRetailShaderExtension(reg.extension(), reg.cacheKey());
    const { vertexShader: vs, fragmentShader: fs } = compile('object').shader;
    expect(count(vs, v)).toBe(2);
    expect(count(vs, pv)).toBe(1);
    expect(count(fs, f)).toBe(1);
    expect(count(fs, pf)).toBe(1);
  });

  it('a step\'s vertex code is spliced on both sides (front after vAcLight, back inside retail\'s AC_BACK_LIGHT block), its fragment code once', () => {
    const reg = createRetailShaderRegistry();
    reg.add(step('probe', 1, { vertexSum: 'dwSum += dwN * 0.0; // PROBE_V', fragmentLight: 'dwL += vec3( 0.0 ); // PROBE_F', vertexPars: '// PARS_V', fragmentPars: '// PARS_F' }));
    setRetailShaderExtension(reg.extension(), reg.cacheKey());
    const { vertexShader: vs, fragmentShader: fs } = compile('object').shader;
    expect(count(vs, 'PROBE_V')).toBe(2);
    expect(count(vs, 'PARS_V')).toBe(1);
    expect(count(fs, 'PROBE_F')).toBe(1);
    expect(count(fs, 'PARS_F')).toBe(1);
    const front = vs.indexOf(VERTEX_FRONT_ANCHOR), back = vs.indexOf(VERTEX_BACK_ANCHOR);
    const p1 = vs.indexOf('PROBE_V'), p2 = vs.lastIndexOf('PROBE_V');
    expect(front).toBeLessThan(p1);
    expect(p1).toBeLessThan(back);
    expect(back).toBeLessThan(p2);
    // The front block reads the front sum and normal; the back block the back ones and writes the back varying.
    const frontBlock = vs.slice(front, back), backBlock = vs.slice(back, vs.indexOf('#endif', back));
    expect(frontBlock).toContain('vec3 dwSum = acSum;');
    expect(frontBlock).toContain('vec3 dwN = acN;');
    expect(frontBlock).toContain('vDwRaw = clamp( dwSum, 0.0, DW_CEIL );');
    expect(backBlock).toContain('vec3 dwSum = acSumBack;');
    expect(backBlock).toContain('vec3 dwN = - acN;');
    expect(backBlock).toContain('vDwRawBack = clamp( dwSum, 0.0, DW_CEIL );');
    expect(backBlock).toContain('PROBE_V');
    // The step's fragment code sits inside the raw branch.
    expect(fs.indexOf('if ( dwRawLight > 0.5 )')).toBeLessThan(fs.indexOf('PROBE_F'));
    expect(fs.indexOf('PROBE_F')).toBeLessThan(fs.indexOf('} else {'));
  });

  it('a step reaches only its kinds', () => {
    const reg = createRetailShaderRegistry();
    reg.add(step('outside', 1, { kinds: ['landscape', 'object'], fragmentLight: '// ONLY_OUT', uniforms: { dwOut: { value: 0 } } }));
    setRetailShaderExtension(reg.extension(), reg.cacheKey());
    for (const kind of ['landscape', 'object', 'envcell', 'cellobject'] as const) {
      const { shader } = compile(kind);
      const want = kind === 'landscape' || kind === 'object';
      expect([kind, shader.fragmentShader.includes('ONLY_OUT'), 'dwOut' in shader.uniforms]).toEqual([kind, want, want]);
      expect(shader.fragmentShader).toContain('if ( dwRawLight > 0.5 )'); // the scaffold itself is everywhere
    }
  });

  it('the raw varyings are clamped per vertex, and with no step and DW_CEIL 1 the expression is retail\'s own (GPU regression: interpolating the unclamped sum faceted models near a point light)', () => {
    const reg = createRetailShaderRegistry();
    setRetailShaderExtension(reg.extension(), reg.cacheKey());
    for (const kind of ['landscape', 'object', 'envcell', 'cellobject'] as const) {
      const vs = compile(kind).shader.vertexShader;
      expect([kind, vs.match(/#define DW_CEIL (\S+)/)?.[1]]).toEqual([kind, ceilingFor(kind)]);
      expect(vs).toMatch(/uniform float dwCeiling;/);
      for (const [anchor, varying, sum] of [[VERTEX_FRONT_ANCHOR, 'vDwRaw', 'acSum'], [VERTEX_BACK_ANCHOR, 'vDwRawBack', 'acSumBack']] as const) {
        const block = vs.slice(vs.indexOf(anchor) + anchor.length);
        const write = block.match(new RegExp(`${varying} = (clamp\\( dwSum, 0\\.0, DW_CEIL \\));`));
        expect(write).not.toBeNull();
        expect(block).toMatch(new RegExp(`vec3 dwSum = ${sum};`));
        // With no step dwSum is the retail sum; with DW_CEIL at 1 (cells, or dwCeiling at its default) the write is the retail varying's.
        const asRetail = write![1].replace('dwSum', sum).replace('DW_CEIL', '1.0');
        expect(anchor).toBe(`${anchor.split(' = ')[0]} = ${asRetail};`);
      }
    }
  });

  it('DW_CEIL is 1.0 in cells (envcell, cellobject) and dwCeiling elsewhere', () => {
    expect(ceilingFor('envcell')).toBe('1.0');
    expect(ceilingFor('cellobject')).toBe('1.0');
    expect(ceilingFor('landscape')).toBe('dwCeiling');
    expect(ceilingFor('object')).toBe('dwCeiling');
    const reg = createRetailShaderRegistry();
    setRetailShaderExtension(reg.extension(), reg.cacheKey());
    for (const kind of ['landscape', 'object', 'envcell', 'cellobject'] as const) {
      const fs = compile(kind).shader.fragmentShader;
      expect([kind, fs.match(/#define DW_CEIL (\S+)/)?.[1]]).toEqual([kind, ceilingFor(kind)]);
      expect(fs).toContain('acLight = clamp( dwL + totalEmissiveRadiance, 0.0, DW_CEIL );');
    }
  });

  it('updateScaffold: dwRawLight is the OR of needsRawLight, dwCeiling the max of lightCeiling (never below 1); reset restores the defaults', () => {
    const reg = createRetailShaderRegistry();
    let a = false, b = false, ca = 1, cb: number | undefined;
    reg.add(step('a', 1, { needsRawLight: () => a, lightCeiling: () => ca }));
    reg.add(step('b', 2, { needsRawLight: () => b, lightCeiling: () => cb as number }));
    reg.add(step('c', 3)); // neither hook
    const run = () => { reg.updateScaffold(frameCtx()); return [reg.scaffold.dwRawLight.value, reg.scaffold.dwCeiling.value]; };
    expect(run()).toEqual([0, 1]);
    a = true; expect(run()).toEqual([1, 1]);
    a = false; b = true; expect(run()).toEqual([1, 1]);
    b = false; ca = 1.3; expect(run()).toEqual([0, 1.3]);
    cb = 1.2; expect(run()).toEqual([0, 1.3]);
    cb = 1.5; expect(run()).toEqual([0, 1.5]);
    ca = 0.5; cb = 0.7; expect(run()).toEqual([0, 1]);
    a = true; ca = 1.3;
    run();
    reg.resetScaffold();
    expect([reg.scaffold.dwRawLight.value, reg.scaffold.dwCeiling.value]).toEqual([0, 1]);
  });

  it('updateScaffold passes the frame context to the steps', () => {
    const reg = createRetailShaderRegistry();
    const seen: GfxFrameContext[] = [];
    reg.add(step('a', 1, { needsRawLight: (ctx) => { seen.push(ctx); return ctx.effects.hemi; } }));
    const ctx = frameCtx(presetEffects('low'));
    reg.updateScaffold(ctx);
    expect(seen).toEqual([ctx]);
    expect(reg.scaffold.dwRawLight.value).toBe(1);
  });
});

// ---------------------------------------------------------------- pipeline: frame hooks and composite stages

interface FakeRenderer {
  info: { autoReset: boolean; render: { calls: number; triangles: number; points: number; lines: number; frame: number } };
  autoClear: boolean;
  toneMapping: THREE.ToneMapping;
  target: THREE.WebGLRenderTarget | null;
  log: string[];
  getRenderTarget(): THREE.WebGLRenderTarget | null;
  setRenderTarget(t: THREE.WebGLRenderTarget | null): void;
  clear(): void;
  render(scene: THREE.Object3D, camera: THREE.Camera): void;
  getDrawingBufferSize(v: THREE.Vector2): THREE.Vector2;
}

function fakeRenderer(): FakeRenderer {
  return {
    info: { autoReset: true, render: { calls: 0, triangles: 0, points: 0, lines: 0, frame: 0 } },
    autoClear: true, toneMapping: THREE.NoToneMapping, target: null, log: [],
    getRenderTarget() { return this.target; },
    setRenderTarget(t) { this.target = t; },
    clear() { this.log.push('clear'); },
    render(scene) { this.log.push((scene as THREE.Scene).isScene ? 'world' : 'quad'); },
    getDrawingBufferSize(v) { return v.set(64, 32); },
  };
}
const asRenderer = (r: FakeRenderer) => r as unknown as THREE.WebGLRenderer;

/** The last composite quad drawn. */
function captureQuad(r: FakeRenderer): () => THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial> | null {
  let last: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial> | null = null;
  const render = r.render.bind(r);
  r.render = (o, c) => { if (!(o as THREE.Scene).isScene) last = o as never; render(o, c); };
  return () => last;
}

function pipeline(effects: () => Readonly<GfxEffects> = () => NO_EFFECTS, env: GfxWorldEnv = NULL_ENV) {
  return new GfxPipeline({
    scene: () => new THREE.Scene(), camera: () => new THREE.PerspectiveCamera(),
    state: () => ({ chosen: 'high', active: 'high', effects: effects() }), env: () => env,
  });
}

const stage = (id: string, order: number, extra: Partial<GfxCompositeStage> = {}): GfxCompositeStage => ({
  id, order, enabled: () => true, body: `\t\tc = c; // BODY_${id}`, ...extra,
});

describe('Wave B seam: frame hooks', () => {
  it('before runs in registration order ahead of the world draw; after runs in reverse once the frame is done', () => {
    const p = pipeline();
    const r = fakeRenderer();
    const log: string[] = [];
    const render = r.render.bind(r);
    r.render = (o, c) => { log.push((o as THREE.Scene).isScene ? 'world' : 'composite'); render(o, c); };
    p.addFrameHook({ id: 'a', before: (ctx) => log.push(`a.before:${ctx.frame}`), after: () => log.push('a.after') });
    p.addFrameHook({ id: 'b', before: () => log.push('b.before'), after: () => log.push('b.after') });
    p.renderFrame(asRenderer(r), () => r.render(new THREE.Scene(), new THREE.PerspectiveCamera()));
    expect(log).toEqual(['a.before:1', 'b.before', 'world', 'composite', 'b.after', 'a.after']);
    expect(() => p.addFrameHook({ id: 'a' })).toThrow(/duplicate frame hook/);
    expect(p.frameHookIds).toEqual(['a', 'b']);
  });

  it('after A throws: B\'s after still runs, the renderer is restored, and A\'s error is rethrown', () => {
    const p = pipeline();
    const r = fakeRenderer();
    const outer = new THREE.WebGLRenderTarget(4, 4);
    r.target = outer;
    const bAfter = vi.fn();
    p.addFrameHook({ id: 'b', after: bAfter });
    p.addFrameHook({ id: 'a', after: () => { throw new Error('a.after'); } }); // runs first (reverse order)
    p.addFrameHook({ id: 'c', after: () => { throw new Error('c.after'); } });
    expect(() => p.renderFrame(asRenderer(r), () => {})).toThrow('c.after'); // the first error, from c (last registered, first after)
    expect(bAfter).toHaveBeenCalledTimes(1);
    expect(r.target).toBe(outer);
  });

  it('before B throws: B is logged once, C\'s before and after never run, A and B unwind, and the world still draws and composites once', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const p = pipeline();
    const r = fakeRenderer();
    const log: string[] = [];
    p.addFrameHook({ id: 'a', before: () => log.push('a.before'), after: () => log.push('a.after') });
    p.addFrameHook({ id: 'b', before: () => { throw new Error('b'); }, after: () => log.push('b.after') });
    p.addFrameHook({ id: 'c', before: () => log.push('c.before'), after: () => log.push('c.after') });
    const quad = captureQuad(r);
    let draws = 0;
    p.renderFrame(asRenderer(r), () => { draws++; });
    expect(draws).toBe(1);
    expect(quad()).not.toBeNull();
    expect(log).toEqual(['a.before', 'b.after', 'a.after']);
    p.renderFrame(asRenderer(r), () => { draws++; });
    expect(draws).toBe(2);
    expect(err).toHaveBeenCalledTimes(1); // once per hook id
  });

  it('after runs, and the renderer is restored, when the draw throws', () => {
    const p = pipeline();
    const r = fakeRenderer();
    const outer = new THREE.WebGLRenderTarget(4, 4);
    r.target = outer;
    const after = vi.fn();
    p.addFrameHook({ id: 'sun', after });
    expect(() => p.renderFrame(asRenderer(r), () => { throw new Error('draw'); })).toThrow('draw');
    expect(after).toHaveBeenCalledTimes(1);
    expect(r.target).toBe(outer);
  });

  it('the context carries the effects, the env and a frame counter', () => {
    const env = { ...NULL_ENV, sealedInterior: () => true };
    const p = pipeline(() => presetEffects('medium'), env);
    const seen: GfxFrameContext[] = [];
    p.addFrameHook({ id: 'x', before: (ctx) => seen.push(ctx) });
    const r = fakeRenderer();
    p.renderFrame(asRenderer(r), () => {});
    p.renderFrame(asRenderer(r), () => {});
    expect(seen.map((c) => c.frame)).toEqual([1, 2]);
    expect(seen[0].env).toBe(env);
    expect(seen[0].effects).toEqual(presetEffects('medium'));
  });

  it('passes get the env in enabled() and in their context', () => {
    const env = { ...NULL_ENV, sealedInterior: () => true };
    const p = pipeline(() => presetEffects('medium'), env);
    const enabled = vi.fn((_e: Readonly<GfxEffects>, en: GfxWorldEnv) => !en.sealedInterior());
    p.addPass({ id: 'bloom', order: 1, enabled, render: () => { throw new Error('must not run sealed'); } });
    p.renderFrame(asRenderer(fakeRenderer()), () => {});
    expect(enabled).toHaveBeenCalledWith(presetEffects('medium'), env);
  });
});

describe('Wave B seam: composite stages', () => {
  it('no stage: the copied colour is only written by the restore, which is gated on dwSourceRestore and wSrc; tScene is fetched only under the gate', () => {
    const fs = compositeFragment([]);
    expect(fs).toContain('vec3 c = texelFetch( tColor, ivec2( gl_FragCoord.xy ), 0 ).rgb;');
    expect(fs).toContain('float wSrc = 0.0;');
    expect(fs).toContain('if ( dwSourceRestore > 0.5 ) { s0 = texelFetch( tScene, ivec2( gl_FragCoord.xy ), 0 ).rgb; wSrc = smoothstep( 1.32, 1.6, max( max( s0.r, s0.g ), s0.b ) ); }');
    expect(count(fs, 'texelFetch( tScene')).toBe(1);
    expect(fs).not.toContain('dwUv');
    expect(fs).toContain('if ( wSrc > 0.0 ) c = mix( c, min( s0, vec3( 1.0 ) ), wSrc );');
    expect(fs).toContain('pc_fragColor = vec4( c, 1.0 );');
    // `c =` appears exactly in the copy and the gated restore.
    expect(fs.match(/\bc = /g)).toHaveLength(2);
    expect(fs).not.toMatch(/texture2?D?\s*\(/);
  });

  it('stages are spliced lowest order first (ties by registration), each behind its own enable uniform', () => {
    const p = pipeline();
    p.addCompositeStage(stage('late', 300));
    p.addCompositeStage(stage('grade', STAGE_ORDER.grade));
    p.addCompositeStage(stage('gradeb', STAGE_ORDER.grade));
    expect(p.stageIds).toEqual(['grade', 'gradeb', 'late']);
    const r = fakeRenderer();
    const quad = captureQuad(r);
    p.renderFrame(asRenderer(r), () => {});
    const fs = quad()!.material.fragmentShader;
    const at = (id: string) => fs.indexOf(`BODY_${id}`);
    expect(at('grade')).toBeLessThan(at('gradeb'));
    expect(at('gradeb')).toBeLessThan(at('late'));
    expect(fs.indexOf('if ( dwStage_grade > 0.5 ) {')).toBeLessThan(at('grade'));
    // Every stage runs before the restore; with stages, s0 and dwUv are set before the first body.
    expect(at('late')).toBeLessThan(fs.indexOf('if ( wSrc > 0.0 )'));
    expect(fs.indexOf('vec3 s0 = texelFetch( tScene')).toBeLessThan(at('grade'));
    expect(fs.indexOf('vec2 dwUv = ')).toBeLessThan(at('grade'));
  });

  it('enabled() decides each stage\'s uniform per frame, with the env; adding a stage rebuilds the composite once', () => {
    let on = false;
    const env = { ...NULL_ENV };
    const enabled = vi.fn(() => on);
    const p = pipeline(() => presetEffects('low'), env);
    p.addCompositeStage(stage('grade', 1, { enabled }));
    const r = fakeRenderer();
    const quad = captureQuad(r);
    p.renderFrame(asRenderer(r), () => {});
    const q1 = quad()!;
    expect(q1.material.uniforms.dwStage_grade.value).toBe(0);
    expect(enabled).toHaveBeenLastCalledWith(presetEffects('low'), env);
    on = true;
    p.renderFrame(asRenderer(r), () => {});
    expect(quad()).toBe(q1); // no rebuild between frames
    expect(q1.material.uniforms.dwStage_grade.value).toBe(1);
    const dispose = vi.spyOn(q1.material, 'dispose');
    const remove = p.addCompositeStage(stage('vig', 2));
    p.renderFrame(asRenderer(r), () => {});
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(quad()).not.toBe(q1);
    expect(quad()!.material.fragmentShader).toContain('BODY_vig');
    remove();
    p.renderFrame(asRenderer(r), () => {});
    expect(quad()!.material.fragmentShader).not.toContain('BODY_vig');
    expect(p.stageIds).toEqual(['grade']);
  });

  it('stage uniforms reach the material; bad or duplicate ids and uniform names throw', () => {
    const p = pipeline();
    const dwGExposure = { value: 1 };
    p.addCompositeStage(stage('grade', 1, { uniforms: { dwGExposure } }));
    expect(() => p.addCompositeStage(stage('grade', 2))).toThrow(/duplicate composite stage/);
    expect(() => p.addCompositeStage(stage('Bad', 2))).toThrow(/bad composite stage id/);
    expect(() => p.addCompositeStage(stage('a', 2, { uniforms: { exposure: { value: 1 } } }))).toThrow(/must start with 'dw'/);
    expect(() => p.addCompositeStage(stage('b', 2, { uniforms: { dwGExposure: { value: 1 } } }))).toThrow(/already taken/);
    expect(() => p.addCompositeStage(stage('c', 2, { uniforms: { dwSourceRestore: { value: 1 } } }))).toThrow(/already taken/);
    expect(() => p.addCompositeStage(stage('d', 2, { uniforms: { dwStage_grade: { value: 1 } } }))).toThrow(/already taken/);
    expect(() => p.addCompositeStage(stage('e', 2, { uniforms: { dwUv: { value: 1 } } }))).toThrow(/already taken/);
    expect(p.stageIds).toEqual(['grade']);
    const r = fakeRenderer();
    const quad = captureQuad(r);
    p.renderFrame(asRenderer(r), () => {});
    expect(quad()!.material.uniforms.dwGExposure).toBe(dwGExposure);
  });

  it('the source restore is on only while the scene target is HDR (an enabled hdr pass or stage)', () => {
    const p = pipeline();
    let passOn = false, stageOn = false;
    p.addPass({ id: 'bloom', order: 1, hdr: true, enabled: () => passOn, render: () => {} });
    p.addCompositeStage(stage('grade', 1, { hdr: true, enabled: () => stageOn }));
    p.addCompositeStage(stage('ldr', 2)); // enabled, not hdr
    const r = fakeRenderer();
    const quad = captureQuad(r);
    const run = () => {
      let target: THREE.WebGLRenderTarget | null = null;
      p.renderFrame(asRenderer(r), () => { target = r.target; });
      const u = quad()!.material.uniforms;
      return { hdr: (target as unknown as THREE.WebGLRenderTarget).texture.type === THREE.HalfFloatType, restore: u.dwSourceRestore.value, scene: u.tScene.value === (target as unknown as THREE.WebGLRenderTarget).texture };
    };
    expect(run()).toEqual({ hdr: false, restore: 0, scene: true });
    passOn = true;
    expect(run()).toEqual({ hdr: true, restore: 1, scene: true });
    passOn = false; stageOn = true;
    expect(run()).toEqual({ hdr: true, restore: 1, scene: true });
    stageOn = false;
    expect(run()).toEqual({ hdr: false, restore: 0, scene: true });
  });
});

// ---------------------------------------------------------------- install: runtime and effects fan-out

function fakeController(chosen: GfxPreset = 'classic'): GfxController & { subs: number; setActive(p: GfxPreset): void } {
  const fx = (p: GfxPreset) => (p === 'classic' ? NO_EFFECTS : presetEffects(p));
  let state: GfxState = { chosen, active: chosen, effects: fx(chosen) };
  const subs = new Set<(s: GfxState) => void>();
  const set = (s: GfxState) => { state = s; for (const f of [...subs]) f(state); };
  return {
    get subs() { return subs.size; },
    get: () => state,
    subscribe: (f) => { subs.add(f); return () => { subs.delete(f); }; },
    setPreset: (p) => set({ chosen: p, active: p, effects: fx(p) }),
    setEffects: (patch) => set({ ...state, effects: { ...state.effects, ...patch } }),
    setActive: (p) => set({ ...state, active: p, effects: fx(p) }),
    shed: () => false,
    restore: () => false,
  };
}

function host(): GfxSceneHost & { scene: THREE.Scene } {
  return { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null };
}

describe('Wave B seam: install, the runtime and onEffects', () => {
  it('the default features are the three phase installers, each called once with the runtime', () => {
    expect(GFX_FEATURES).toHaveLength(3);
    const features = [vi.fn(), vi.fn(), vi.fn()];
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: fakeController(), setShaderExtension: () => {}, features });
    for (const f of features) { expect(f).toHaveBeenCalledTimes(1); expect(f).toHaveBeenCalledWith(inst.runtime); }
    inst.uninstall();
  });

  it('onEffects: nothing at Classic, the effects on attach and on change, NO_EFFECTS on detach', () => {
    const ctrl = fakeController('classic');
    const env = { ...NULL_ENV };
    const heard: Array<[GfxEffects, GfxWorldEnv]> = [];
    const inst = installEnhancedGraphics({
      sceneManager: host(), controller: ctrl, setShaderExtension: () => {}, env,
      features: [(rt) => { rt.onEffects((e, en) => heard.push([{ ...e }, en])); }],
    });
    expect(heard).toEqual([]);
    ctrl.setPreset('low');
    expect(heard.at(-1)).toEqual([presetEffects('low'), env]);
    ctrl.setEffects({ aniso: false });
    expect(heard.at(-1)![0]).toEqual({ ...presetEffects('low'), aniso: false });
    const n = heard.length;
    ctrl.setEffects({ aniso: false }); // same flags: no repeat
    expect(heard).toHaveLength(n);
    ctrl.setPreset('classic');
    expect(heard.at(-1)![0]).toEqual(NO_EFFECTS);
    expect(heard).toHaveLength(n + 1);
    inst.uninstall();
    expect(heard).toHaveLength(n + 1); // already Classic: nothing more
  });

  it('onEffects: uninstall while attached fires NO_EFFECTS', () => {
    const ctrl = fakeController('medium');
    const heard: GfxEffects[] = [];
    const inst = installEnhancedGraphics({
      sceneManager: host(), controller: ctrl, setShaderExtension: () => {},
      features: [(rt) => { rt.onEffects((e) => heard.push({ ...e })); }],
    });
    expect(heard).toEqual([presetEffects('medium')]);
    inst.uninstall();
    expect(heard).toEqual([presetEffects('medium'), NO_EFFECTS]);
    expect(ctrl.subs).toBe(0);
  });

  it('a throwing listener does not stop the others or the detach', () => {
    const ctrl = fakeController('low');
    const other = vi.fn();
    const h = host();
    const inst = installEnhancedGraphics({
      sceneManager: h, controller: ctrl, setShaderExtension: () => {},
      features: [(rt) => { rt.onEffects((e) => { if (e === NO_EFFECTS || !e.hemi) throw new Error('boom'); }); rt.onEffects(other); }],
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => ctrl.setPreset('classic')).toThrow('boom');
    expect(err).toHaveBeenCalledWith('[gfx] effects listener failed', expect.any(Error));
    expect(other).toHaveBeenLastCalledWith(NO_EFFECTS, NULL_ENV);
    expect(h.frameHook).toBeNull();
    expect(inst.attached).toBe(false);
  });

  it('attach installs the registry\'s extension and key; a step added while attached re-keys; detach clears and resets the scaffold', () => {
    const ctrl = fakeController('classic');
    const setExt = vi.fn();
    let rt: GfxRuntime | null = null;
    const inst = installEnhancedGraphics({
      sceneManager: host(), controller: ctrl, setShaderExtension: setExt,
      features: [(r) => { rt = r; r.shader.add(step('hemi', STEP_ORDER.hemi)); }],
    });
    expect(setExt).not.toHaveBeenCalled(); // classic: nothing, even with a step registered
    ctrl.setPreset('low');
    expect(setExt).toHaveBeenLastCalledWith(inst.shader.extension(), 'gfx1:hemi');
    const remove = rt!.shader.add(step('lights', STEP_ORDER.lights));
    expect(setExt).toHaveBeenLastCalledWith(inst.shader.extension(), 'gfx1:hemi.lights');
    remove();
    expect(setExt).toHaveBeenLastCalledWith(inst.shader.extension(), 'gfx1:hemi');
    inst.shader.scaffold.dwRawLight.value = 1;
    inst.shader.scaffold.dwCeiling.value = 1.3;
    ctrl.setPreset('classic');
    expect(setExt).toHaveBeenLastCalledWith(null);
    expect([inst.shader.scaffold.dwRawLight.value, inst.shader.scaffold.dwCeiling.value]).toEqual([0, 1]);
    inst.uninstall();
  });

  it('the scaffold hook is the first frame hook, so phase hooks see this frame\'s scaffold', () => {
    const ctrl = fakeController('low');
    const order: string[] = [];
    const h = host();
    const reg = createRetailShaderRegistry();
    reg.add(step('hemi', 1, { needsRawLight: (ctx) => { order.push('scaffold'); return ctx.effects.hemi; } }));
    installEnhancedGraphics({
      sceneManager: h, controller: ctrl, setShaderExtension: () => {}, registry: reg,
      features: [(rt) => { rt.pipeline.addFrameHook({ id: 'phase', before: () => order.push(`phase:${reg.scaffold.dwRawLight.value}`) }); }],
    });
    const r = fakeRenderer();
    h.frameHook!(asRenderer(r), () => {});
    expect(order).toEqual(['scaffold', 'phase:1']);
  });
});

describe('Wave B seam: the world env', () => {
  it('NULL_ENV is empty', () => {
    expect([NULL_ENV.sun(), NULL_ENV.sealedInterior(), NULL_ENV.loadSetupModel(1), [...NULL_ENV.serverObjects()], NULL_ENV.playerRoot(), NULL_ENV.ownItemUiEffects(1)])
      .toEqual([null, false, null, [], null, undefined]);
  });

  it('createGfxWorldEnv reads main\'s objects live, including the ones created late', () => {
    const sun = new THREE.DirectionalLight();
    const sky = { directionalLight: sun, isSealedInterior: false };
    let som: { getAllObjects(): Map<number, never> } | null = null;
    let player: THREE.Object3D | null = null;
    const items = [{ id: 7, uiEffects: 0x20 }, { id: 8 }];
    const env = createGfxWorldEnv({
      skybox: sky, setupModels: { loadSetupModel: (id) => (id === 5 ? ({ id } as never) : null) },
      serverObjects: () => som, playerRoot: () => player, equipment: () => ({ getAll: () => items }),
    });
    expect(env.sun()).toBe(sun);
    expect(env.sealedInterior()).toBe(false);
    sky.isSealedInterior = true;
    expect(env.sealedInterior()).toBe(true);
    expect(env.loadSetupModel(5)).toEqual({ id: 5 });
    expect([...env.serverObjects()]).toEqual([]);
    som = { getAllObjects: () => new Map([[1, 'obj' as never]]) };
    expect([...env.serverObjects()]).toEqual(['obj']);
    expect(env.playerRoot()).toBeNull();
    player = new THREE.Group();
    expect(env.playerRoot()).toBe(player);
    expect([env.ownItemUiEffects(7), env.ownItemUiEffects(8), env.ownItemUiEffects(9)]).toEqual([0x20, undefined, undefined]);
  });
});

describe('Wave B seam: gfx-ab expectation tables', () => {
  it('base: every scene gets classic vs classic, fx:none, fx:raw and classic@end, all identical; waveb appends the phase tables', () => {
    expect(BASE_TABLE.rows.map((r) => [r.scene, r.a, r.b, r.expect])).toEqual([
      ['*', 'classic', 'classic', 'identical'],
      ['*', 'classic', 'fx:none', 'identical'],
      ['*', 'classic', 'fx:raw', 'identical'],
      ['*', 'classic', 'classic@end', 'identical'],
    ]);
    // waveb = base first, then each phase's own rows, each tagged with its table.
    const w = resolveExpect('waveb');
    expect(w.rows.slice(0, 4).map((r) => r.table)).toEqual(['base', 'base', 'base', 'base']);
    const phaseRows = [...LOOK_TABLE.rows, ...POST_TABLE.rows, ...LIGHTS_TABLE.rows].length;
    expect(w.rows.length).toBe(4 + phaseRows);
  });

  it('the fx:raw debug handle forces the raw branch through updateScaffold, and install exposes it on the debug bag only', () => {
    const reg = createRetailShaderRegistry();
    reg.updateScaffold(frameCtx());
    expect(reg.scaffold.dwRawLight.value).toBe(0);
    const bag: Record<string, unknown> = {};
    const h = host();
    const inst = installEnhancedGraphics({ sceneManager: h, controller: fakeController('high'), setShaderExtension: () => {}, registry: reg, features: [], debugBag: bag });
    const dbg = bag[GFX_DEBUG_TOOLS] as GfxDebugTools;
    const r = fakeRenderer();
    // What the world draw sees (the scaffold is back at its defaults after every frame).
    const drawn = (): { dwRawLight: number; dwCeiling: number } => {
      let seen = { dwRawLight: -1, dwCeiling: -1 };
      h.frameHook!(asRenderer(r), () => { seen = dbg.scaffold(); });
      return seen;
    };
    dbg.forceRawLight(true);
    expect(drawn()).toEqual({ dwRawLight: 1, dwCeiling: 1 });
    expect(dbg.scaffold()).toEqual({ dwRawLight: 0, dwCeiling: 1 }); // inert after the frame
    dbg.forceRawLight(false);
    expect(drawn()).toEqual({ dwRawLight: 0, dwCeiling: 1 });
    inst.uninstall();
    expect(bag[GFX_DEBUG_TOOLS]).toBeUndefined();
  });
});
