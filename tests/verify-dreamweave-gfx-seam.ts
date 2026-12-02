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
import { EXPECT_TABLES } from '../tools/lib/gfx-ab-expect/index.ts';
import { SHADOWS_TABLE } from '../tools/lib/gfx-ab-expect/shadows.ts';
import { SMOOTH_TABLE } from '../tools/lib/gfx-ab-expect/smooth.ts';
import { SKY_TABLE } from '../tools/lib/gfx-ab-expect/sky.ts';
import { FOLIAGE_TABLE } from '../tools/lib/gfx-ab-expect/foliage.ts';
import { GFX_DEBUG_SWITCHES } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { GfxDebugRegistry } from '../packages/renderer/src/dreamweave/gfx/runtime.js';
import { installShadows } from '../packages/renderer/src/dreamweave/gfx/shadows/index.js';
import { installSmooth } from '../packages/renderer/src/dreamweave/gfx/smooth/index.js';
import { installSky } from '../packages/renderer/src/dreamweave/gfx/sky/index.js';
import { installFoliage } from '../packages/renderer/src/dreamweave/gfx/foliage/index.js';
import { installClouds } from '../packages/renderer/src/dreamweave/gfx/clouds/index.js';
import { installSkyDetail } from '../packages/renderer/src/dreamweave/gfx/skydetail/index.js';
import { installLook } from '../packages/renderer/src/dreamweave/gfx/look/index.js';
import { installPost } from '../packages/renderer/src/dreamweave/gfx/post/index.js';
import { installLights } from '../packages/renderer/src/dreamweave/gfx/lights/index.js';
import { installWater } from '../packages/renderer/src/dreamweave/gfx/water/index.js';
import { createReflectablesSource } from '../packages/renderer/src/dreamweave/gfx/env.js';
import { recordTerrainMaterial, resetWaterMaterialsForTests, waterMaterials } from '../packages/renderer/src/dreamweave/gfx/water/registry.js';
import { WATER_ROLE } from '../packages/renderer/src/dreamweave/gfx/water/contract.js';
import { TerrainRenderer, terrainMaterialHooks, type TerrainMaterialInfo } from '../packages/renderer/src/terrain/TerrainRenderer.js';
import { LandblockMesh } from '../packages/renderer/src/terrain/LandblockMesh.js';
import type { TerrainManager } from '../packages/renderer/src/terrain/TerrainManager.js';
import type { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import type { TMTerrainDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { createLightsStep } from '../packages/renderer/src/dreamweave/gfx/lights/lightSet.js';
import {
  GLSL_AC_POINT_LIGHT_FN, GLSL_POINT_LIGHT_STRUCT, GLSL_RETAIL_POINT_LIGHT, patchLambertVertex,
} from '../packages/renderer/src/models/RetailLighting.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { prepareSurfaceMesh, surfaceMeshHooks, CLIP_LIST_KEY, type MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import type { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { captureGfxGolden, stringifyGfxGolden, WAVE_B_FEATURES, type GfxGolden } from './_harness/gfxGolden.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

afterEach(() => { setRetailShaderExtension(null); vi.restoreAllMocks(); });

const KINDS: readonly RetailLightingKind[] = ['landscape', 'object', 'envcell', 'cellobject', 'sky'];

/** The raw branch's ceiling: retail's 1.0 for any luminous surface, DW_CEIL otherwise (portal-glow fix). */
const DW_LUM_CEIL_LINE = 'float dwCeilE = mix( DW_CEIL, 1.0, dwLumClassic * step( 0.001, max( max( totalEmissiveRadiance.r, totalEmissiveRadiance.g ), totalEmissiveRadiance.b ) ) );';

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
    expect(SCAFFOLD_DEFAULTS).toEqual({ dwRawLight: 0, dwCeiling: 1, dwDirectOn: 0, dwLumClassic: 1 });
    expect(reg.scaffold.dwRawLight.value).toBe(0);
    expect(reg.scaffold.dwCeiling.value).toBe(1);
    expect(reg.scaffold.dwLumClassic.value).toBe(1);
    reg.updateScaffold(frameCtx(presetEffects('high')));
    expect(reg.scaffold.dwRawLight.value).toBe(0);
    expect(reg.scaffold.dwCeiling.value).toBe(1);
    expect(reg.scaffold.dwLumClassic.value).toBe(1);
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
    expect(Object.keys(s.uniforms)).toEqual(['dwRawLight', 'dwCeiling', 'dwLumClassic', 'dwProbe']);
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
      expect(fs).toContain(DW_LUM_CEIL_LINE);
      expect(fs).toContain('acLight = clamp( dwL + totalEmissiveRadiance, 0.0, dwCeilE );');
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
    state: () => ({ chosen: 'high', active: 'high', effects: effects(), chosenEffects: effects() }), env: () => env,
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
  let state: GfxState = { chosen, active: chosen, effects: fx(chosen), chosenEffects: fx(chosen) };
  const subs = new Set<(s: GfxState) => void>();
  const set = (s: GfxState) => { state = s; for (const f of [...subs]) f(state); };
  return {
    get subs() { return subs.size; },
    get: () => state,
    subscribe: (f) => { subs.add(f); return () => { subs.delete(f); }; },
    setPreset: (p) => set({ chosen: p, active: p, effects: fx(p), chosenEffects: fx(p) }),
    setEffects: (patch) => set({ ...state, effects: { ...state.effects, ...patch }, chosenEffects: { ...state.chosenEffects, ...patch } }),
    setActive: (p) => set({ ...state, active: p, effects: fx(p) }),
    shed: () => false,
    restore: () => false,
  };
}

function host(): GfxSceneHost & { scene: THREE.Scene } {
  return { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null };
}

describe('Wave B seam: install, the runtime and onEffects', () => {
  it('the default features are the five phase installers, cloud detail, sky detail, the Veil, the cut-out edges and water, each called once with the runtime', () => {
    expect(GFX_FEATURES).toHaveLength(10);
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
    expect(other).toHaveBeenLastCalledWith(NO_EFFECTS, NULL_ENV, NO_EFFECTS); // the third argument is the chosen set (water seam)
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
  it('base: every scene gets classic vs classic, fx:none, fx:raw, fx:direct and classic@end, all identical; waveb appends the phase tables', () => {
    expect(BASE_TABLE.rows.map((r) => [r.scene, r.a, r.b, r.expect])).toEqual([
      ['*', 'classic', 'classic', 'identical'],
      ['*', 'classic', 'fx:none', 'identical'],
      ['*', 'classic', 'fx:raw', 'identical'],
      ['*', 'classic', 'fx:direct', 'identical'],
      ['*', 'classic', 'classic@end', 'identical'],
    ]);
    // waveb = base first, then each phase's own rows, each tagged with its table.
    const w = resolveExpect('waveb');
    expect(w.rows.slice(0, 5).map((r) => r.table)).toEqual(['base', 'base', 'base', 'base', 'base']);
    const phaseRows = [...LOOK_TABLE.rows, ...POST_TABLE.rows, ...LIGHTS_TABLE.rows].length;
    expect(w.rows.length).toBe(5 + phaseRows);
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

// ================================================================ Wave C seam (gfx-wave-c-plan.md 4.1, section 6 "Seam")

/** Captured at e99b3b1 by tests/_harness/gfxGolden.ts, re-captured for the portal-glow luminous clamp (see its header). */
const GOLDEN = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'gfx-wave-b-medium-golden.json'), 'utf8')) as GfxGolden;
const LIT_KINDS = ['landscape', 'object', 'envcell', 'cellobject'] as const;

/** Compare two goldens entry by entry, so a failure names the program that moved. */
function expectGolden(got: GfxGolden, want: GfxGolden): void {
  expect(got.extensionKey).toBe(want.extensionKey);
  expect(Object.keys(got.medium).sort()).toEqual(Object.keys(want.medium).sort());
  for (const k of Object.keys(want.medium)) {
    const g = got.medium[k], w = want.medium[k];
    expect({ k, vs: g.vertexShader === w.vertexShader, fs: g.fragmentShader === w.fragmentShader }).toEqual({ k, vs: true, fs: true });
    expect([k, g.uniforms, g.cacheKey]).toEqual([k, w.uniforms, w.cacheKey]);
  }
  for (const k of Object.keys(want.patchVertex)) expect([k, got.patchVertex[k] === want.patchVertex[k]]).toEqual([k, true]);
  for (const k of Object.keys(want.patchFragment)) expect([k, got.patchFragment[k] === want.patchFragment[k]]).toEqual([k, true]);
}

describe('Wave C seam: the Medium golden (e99b3b1 plus the portal-glow luminous clamp)', () => {
  it('the fixture covers every kind and point rule, and Medium compiles Wave B\'s steps', () => {
    expect(Object.keys(GOLDEN.medium).sort()).toEqual([
      'cellobject|d3d', 'cellobject|software1999', 'envcell|d3d', 'envcell|software1999', 'landscape|d3d', 'landscape|software1999',
      'object|d3d', 'object|software1999', 'sky|d3d', 'sky|software1999',
    ]);
    expect(GOLDEN.extensionKey).toBe('gfx1:hemi.hdr.lights');
  });

  it('the fixture file is pure ASCII and is exactly stringifyGfxGolden of its contents', () => {
    const text = readFileSync(join(__dirname, 'fixtures', 'gfx-wave-b-medium-golden.json'), 'utf8');
    expect(/[^\x00-\x7f]/.test(text)).toBe(false);
    expect(stringifyGfxGolden(GOLDEN)).toBe(text);
    expect(Object.values(GOLDEN.patchFragment).some((f) => /[^\x00-\x7f]/.test(f)) || Object.values(GOLDEN.patchVertex).some((v) => /[^\x00-\x7f]/.test(v))).toBe(true); // escapes decode back
  });

  it('Wave B\'s steps only, Medium chosen: every program (vertex, fragment, uniforms, key) and patchLambertVertex/Fragment equal the fixture', () => {
    expectGolden(captureGfxGolden(WAVE_B_FEATURES, 'medium'), GOLDEN);
  });

  it('every shipped feature (Wave C stubs included), Medium chosen: still the fixture', () => {
    expectGolden(captureGfxGolden(GFX_FEATURES, 'medium'), GOLDEN);
  });

  it('Low and High with Wave B\'s steps only compile the same text as Medium (every Wave B step is compile: always)', () => {
    for (const p of ['low', 'high'] as const) expectGolden(captureGfxGolden(WAVE_B_FEATURES, p), GOLDEN);
  });

  it('the exported point-light GLSL is the retail vertex stage\'s own text (one struct, one term, in order)', () => {
    expect(GLSL_RETAIL_POINT_LIGHT).toBe(GLSL_POINT_LIGHT_STRUCT + GLSL_AC_POINT_LIGHT_FN);
    expect(GLSL_POINT_LIGHT_STRUCT).toMatch(/^\tstruct PointLight \{[\s\S]*\t\};\n$/);
    expect(GLSL_AC_POINT_LIGHT_FN).toMatch(/^\tvec3 acPointLight\( const in PointLight light, const in vec3 p, const in vec3 n \) \{/);
    for (const kind of LIT_KINDS) {
      const vs = patchLambertVertex(THREE.ShaderLib.lambert.vertexShader, kind, 'd3d');
      expect([kind, count(vs, GLSL_POINT_LIGHT_STRUCT), count(vs, GLSL_AC_POINT_LIGHT_FN)]).toEqual([kind, 1, 1]);
      expect(vs.indexOf(GLSL_POINT_LIGHT_STRUCT)).toBeLessThan(vs.indexOf(GLSL_AC_POINT_LIGHT_FN));
    }
  });
});

const HIGH = presetEffects('high');
const MEDIUM = presetEffects('medium');

/** Extend one kind's program with `reg` and return its sources and uniforms. */
function extended(reg: ReturnType<typeof createRetailShaderRegistry>, kind: RetailLightingKind) {
  setRetailShaderExtension(reg.extension(), reg.cacheKey());
  return compile(kind).shader;
}

describe('Wave C seam: the compile set', () => {
  it('a { effect } step compiles only while the chosen effects have it; always steps always; the key lists compiled ids only', () => {
    const reg = createRetailShaderRegistry();
    reg.add(step('hemi', STEP_ORDER.hemi));
    reg.add(step('shadows', STEP_ORDER.shadows, { compile: { effect: 'shadows' }, fragmentLight: '// SHADOW_PROBE' }));
    reg.add(step('smooth', STEP_ORDER.smooth, { compile: { effect: 'smoothing' }, fragmentLight: '// SMOOTH_PROBE' }));
    expect(reg.ids).toEqual(['hemi', 'smooth', 'shadows']);
    expect(reg.compiledIds).toEqual(['hemi']); // starts at NO_EFFECTS
    expect(reg.cacheKey()).toBe('gfx1:hemi');
    expect(extended(reg, 'object').fragmentShader).not.toContain('_PROBE');
    reg.setCompiled(MEDIUM);
    expect(reg.compiledIds).toEqual(['hemi']);
    expect(extended(reg, 'object').fragmentShader).not.toContain('_PROBE');
    reg.setCompiled({ ...MEDIUM, shadows: true });
    expect(reg.compiledIds).toEqual(['hemi', 'shadows']);
    expect(reg.cacheKey()).toBe('gfx1:hemi.shadows');
    let fs = extended(reg, 'object').fragmentShader;
    expect([count(fs, 'SHADOW_PROBE'), count(fs, 'SMOOTH_PROBE')]).toEqual([1, 0]);
    reg.setCompiled(HIGH);
    expect(reg.cacheKey()).toBe('gfx1:hemi.smooth.shadows');
    fs = extended(reg, 'object').fragmentShader;
    expect([count(fs, 'SHADOW_PROBE'), count(fs, 'SMOOTH_PROBE')]).toEqual([1, 1]);
    reg.setCompiled(NO_EFFECTS);
    expect(reg.cacheKey()).toBe('gfx1:hemi');
  });

  it('a non-compiled step neither drives the scaffold nor is copied into setCompiled\'s caller\'s object', () => {
    const reg = createRetailShaderRegistry();
    reg.add(step('shadows', STEP_ORDER.shadows, { compile: { effect: 'shadows' }, usesDirect: true, needsRawLight: () => true, needsDirect: () => true, lightCeiling: () => 2 }));
    const chosen = { ...MEDIUM };
    reg.setCompiled(chosen);
    reg.updateScaffold(frameCtx(HIGH));
    expect([reg.scaffold.dwRawLight.value, reg.scaffold.dwDirectOn.value, reg.scaffold.dwCeiling.value]).toEqual([0, 0, 1]);
    chosen.shadows = true; // the registry keeps its own copy
    reg.updateScaffold(frameCtx(HIGH));
    expect(reg.scaffold.dwDirectOn.value).toBe(0);
    reg.setCompiled(HIGH);
    reg.updateScaffold(frameCtx(HIGH));
    expect([reg.scaffold.dwRawLight.value, reg.scaffold.dwDirectOn.value, reg.scaffold.dwCeiling.value]).toEqual([1, 1, 2]);
  });

  it('a compile mode that is neither always nor a GfxEffects key throws', () => {
    const reg = createRetailShaderRegistry();
    expect(() => reg.add(step('a', 1, { compile: { effect: 'sunbeams' as never } }))).toThrow(/compile must be/);
    expect(() => reg.add(step('b', 1, { compile: 'sometimes' as never }))).toThrow(/compile must be/);
    expect(reg.ids).toEqual([]);
  });

  it('install: a shed keeps the key (no re-key); an override that changes the chosen effects re-keys once; one that does not, never', () => {
    const ctrl = fakeController('high');
    const setExt = vi.fn();
    const inst = installEnhancedGraphics({
      sceneManager: host(), controller: ctrl, setShaderExtension: setExt,
      features: [(rt) => {
        rt.shader.add(step('hemi', STEP_ORDER.hemi));
        rt.shader.add(step('shadows', STEP_ORDER.shadows, { compile: { effect: 'shadows' } }));
      }],
    });
    expect(setExt.mock.calls).toEqual([[inst.shader.extension(), 'gfx1:hemi.shadows']]);
    ctrl.setActive('medium'); // a shed: active and effects move, chosenEffects does not
    ctrl.setActive('low');
    expect(ctrl.get().effects.shadows).toBe(false);
    expect(setExt).toHaveBeenCalledTimes(1);
    ctrl.setEffects({ shadows: false });
    expect(setExt).toHaveBeenCalledTimes(2);
    expect(setExt).toHaveBeenLastCalledWith(inst.shader.extension(), 'gfx1:hemi');
    ctrl.setEffects({ hemi: false }); // an always step: nothing to compile differently
    expect(setExt).toHaveBeenCalledTimes(2);
    ctrl.setEffects({ shadows: true });
    expect(setExt).toHaveBeenLastCalledWith(inst.shader.extension(), 'gfx1:hemi.shadows');
    expect(setExt).toHaveBeenCalledTimes(3);
    inst.uninstall();
    expect(setExt).toHaveBeenLastCalledWith(null);
  });

  it('install: Classic compiles nothing chosen; a step registered for a chosen effect while attached re-keys, one for an unchosen effect does not', () => {
    const ctrl = fakeController('medium');
    const setExt = vi.fn();
    let rt: GfxRuntime | null = null;
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: ctrl, setShaderExtension: setExt, features: [(r) => { rt = r; }] });
    expect(setExt).toHaveBeenCalledTimes(1);
    const rm = rt!.shader.add(step('shadows', STEP_ORDER.shadows, { compile: { effect: 'shadows' } }));
    expect(setExt).toHaveBeenCalledTimes(1); // medium: not compiled, same key
    rm();
    expect(setExt).toHaveBeenCalledTimes(1);
    rt!.shader.add(step('hemi', STEP_ORDER.hemi, { compile: { effect: 'hemi' } }));
    expect(setExt).toHaveBeenLastCalledWith(inst.shader.extension(), 'gfx1:hemi');
    ctrl.setPreset('classic');
    expect(inst.shader.compiledIds).toEqual([]);
    inst.uninstall();
  });
});

describe('Wave C seam: GLSL placement', () => {
  const DIRECT_TOKENS = ['dwDirect', 'vDwDirect', 'dwDirL', 'dwShadow', 'dwPN', 'DW_FACE_SIGN', 'DW_VERTEX_DIRECT', 'dwDirectOn'];

  it('the direct share is absent (not one token, no uniform) unless a compiled step of the kind usesDirect', () => {
    const reg = createRetailShaderRegistry();
    reg.add(step('plain', 1, { vertexSum: '// V', fragmentLight: '// F' }));
    reg.add(step('outside', 2, { kinds: ['landscape', 'object'], usesDirect: true, compile: { effect: 'shadows' } }));
    reg.setCompiled(MEDIUM); // 'outside' not compiled
    for (const kind of LIT_KINDS) {
      const sh = extended(reg, kind);
      for (const t of DIRECT_TOKENS) expect([kind, t, sh.vertexShader.includes(t) || sh.fragmentShader.includes(t)]).toEqual([kind, t, false]);
      expect('dwDirectOn' in sh.uniforms).toBe(false);
    }
    reg.setCompiled(HIGH); // compiled: only its kinds get the share
    for (const kind of LIT_KINDS) {
      const sh = extended(reg, kind);
      const want = kind === 'landscape' || kind === 'object';
      expect([kind, sh.fragmentShader.includes('dwDirL'), 'dwDirectOn' in sh.uniforms]).toEqual([kind, want, want]);
      if (want) expect(sh.uniforms.dwDirectOn).toBe(reg.scaffold.dwDirectOn);
    }
  });

  it('with the share: dwDirect is taken before the steps and vDwDirect{,Back} written after, on both sides', () => {
    const reg = createRetailShaderRegistry();
    reg.add(step('probe', 1, { usesDirect: true, vertexSum: '\t\tdwSum += dwDirect * 0.0; // PROBE_V' }));
    const vs = extended(reg, 'object').vertexShader;
    const front = vs.indexOf(VERTEX_FRONT_ANCHOR), back = vs.indexOf(VERTEX_BACK_ANCHOR);
    const frontBlock = vs.slice(front, back), backBlock = vs.slice(back, vs.indexOf('#endif', back));
    for (const [block, varying] of [[frontBlock, 'vDwDirect'], [backBlock, 'vDwDirectBack']] as const) {
      const decl = block.indexOf('vec3 dwDirect = dwSum - dwAmb;');
      const probe = block.indexOf('PROBE_V');
      const write = block.indexOf(`${varying} = clamp( dwSum, 0.0, DW_CEIL ) - clamp( dwSum - dwDirect, 0.0, DW_CEIL );`);
      expect([varying, decl >= 0, probe > decl, write > probe]).toEqual([varying, true, true, true]);
      expect(block.indexOf('vec3 dwAmb')).toBeLessThan(decl);
    }
    expect(count(vs, 'vec3 dwDirect = dwSum - dwAmb;')).toBe(2);
    // The varyings are declared once, the back one inside the back-light guard.
    expect(count(vs, 'varying vec3 vDwDirect;')).toBe(1);
    expect(count(vs, 'varying vec3 vDwDirectBack;')).toBe(1);
  });

  it('with the share: the fragment declares dwPN, dwDirL and dwShadow once before the steps and applies the share after them (exactly zero when untouched)', () => {
    const reg = createRetailShaderRegistry();
    reg.add(step('probe', 1, { usesDirect: true, fragmentLight: '\t\tdwL += vec3( 0.0 ); // PROBE_F' }));
    reg.add(step('later', 500, { fragmentLight: '\t\tdwL += vec3( 0.0 ); // LATER_F' }));
    const fs = extended(reg, 'object').fragmentShader;
    const lines = [
      'vec3 dwL = DW_VERTEX_RAW;',
      'vec3 dwPN = normalize( normal ) * DW_FACE_SIGN;',
      'vec3 dwDirL = DW_VERTEX_DIRECT;',
      'float dwShadow = 1.0;',
      'PROBE_F',
      'LATER_F',
      'if ( dwDirectOn > 0.5 ) dwL += dwDirL * dwShadow - DW_VERTEX_DIRECT;',
      DW_LUM_CEIL_LINE,
      'acLight = clamp( dwL + totalEmissiveRadiance, 0.0, dwCeilE );',
    ];
    const at = lines.map((l) => { expect([l, count(fs, l)]).toEqual([l, 1]); return fs.indexOf(l); });
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(fs.indexOf('if ( dwRawLight > 0.5 )')).toBeLessThan(at[0]);
    expect(at.at(-1)).toBeLessThan(fs.indexOf('} else {'));
    // Untouched: dwDirL is the varying and dwShadow 1, and x * 1 - x is exactly 0 in IEEE arithmetic.
    for (const x of [0, 1e-30, 0.1, 0.3333333, 1, 1.2999, 65504]) expect(Math.fround(Math.fround(x) * 1) - Math.fround(x)).toBe(0);
  });

  it('DW_VERTEX_DIRECT mirrors DW_VERTEX_RAW\'s side choice, and DW_FACE_SIGN undoes three\'s back-face flip only where retail keeps the front light', () => {
    const reg = createRetailShaderRegistry();
    reg.add(step('probe', 1, { usesDirect: true }));
    const fs = extended(reg, 'object').fragmentShader;
    expect(fs).toContain('#define DW_VERTEX_DIRECT ( gl_FrontFacing ? vDwDirect : vDwDirectBack )');
    expect(fs).toContain('#define DW_VERTEX_DIRECT vDwDirect\n');
    expect(fs).toContain('#define DW_VERTEX_RAW ( gl_FrontFacing ? vDwRaw : vDwRawBack )');
    const sign = fs.match(/#if (defined\( DOUBLE_SIDED \) && !defined\( FLAT_SHADED \) && !\(.*\))\n\t#define DW_FACE_SIGN \( gl_FrontFacing \? 1\.0 : - 1\.0 \)\n#else\n\t#define DW_FACE_SIGN 1\.0\n#endif/);
    expect(sign).not.toBeNull();
    // The negated condition is exactly the back-light rule (the landscape and AC_CULL_NONE keep the front light).
    expect(sign![1]).toContain('!( defined( DOUBLE_SIDED ) && !defined( AC_LANDSCAPE ) && !defined( AC_CULL_NONE ) )');
  });

  it('vertexOnce is spliced exactly once, after the front block and never in the back block; with no step it is absent', () => {
    const reg = createRetailShaderRegistry();
    reg.add(step('once', 1, { vertexOnce: '\t\t// ONCE_PROBE', vertexSum: '\t\t// SUM_PROBE' }));
    const vs = extended(reg, 'object').vertexShader;
    expect(count(vs, 'ONCE_PROBE')).toBe(1);
    expect(count(vs, 'SUM_PROBE')).toBe(2);
    const o = vs.indexOf('ONCE_PROBE');
    expect(vs.indexOf('vDwRaw = clamp( dwSum, 0.0, DW_CEIL );')).toBeLessThan(o);
    expect(o).toBeLessThan(vs.indexOf(VERTEX_BACK_ANCHOR));
    expect(vs.indexOf('/* dw:once */', vs.indexOf('vDwRaw = clamp'))).toBeLessThan(o);
  });

  it('dwPN is declared once, only with the share, and Phase 3\'s lights read it there (plain normal otherwise)', () => {
    const lights = () => createLightsStep(() => 0);
    const reg = createRetailShaderRegistry();
    reg.add(lights());
    for (const kind of LIT_KINDS) {
      const fs = extended(reg, kind).fragmentShader;
      expect([kind, count(fs, 'dwPN'), count(fs, 'vec3 dwLN = normalize( normal );')]).toEqual([kind, 0, 1]);
    }
    reg.add(step('probe', 1, { usesDirect: true }));
    for (const kind of LIT_KINDS) {
      const fs = extended(reg, kind).fragmentShader;
      expect([kind, count(fs, 'vec3 dwPN ='), count(fs, 'vec3 dwLN = dwPN;'), count(fs, 'normalize( normal ) );')]).toEqual([kind, 1, 1, 0]);
      expect(fs.indexOf('vec3 dwPN =')).toBeLessThan(fs.indexOf('vec3 dwLN = dwPN;'));
      expect(fs.indexOf('/* dw:lights */')).toBeLessThan(fs.indexOf('vec3 dwLN = dwPN;'));
    }
  });

  it('fragmentLightDirect replaces fragmentLight only where the share compiles', () => {
    const reg = createRetailShaderRegistry();
    reg.add(step('two', 2, { fragmentLight: '// PLAIN_F', fragmentLightDirect: '// DIRECT_F' }));
    let fs = extended(reg, 'object').fragmentShader;
    expect([count(fs, 'PLAIN_F'), count(fs, 'DIRECT_F')]).toEqual([1, 0]);
    reg.add(step('share', 1, { usesDirect: true, kinds: ['object'] }));
    fs = extended(reg, 'object').fragmentShader;
    expect([count(fs, 'PLAIN_F'), count(fs, 'DIRECT_F')]).toEqual([0, 1]);
    fs = extended(reg, 'envcell').fragmentShader; // no share in this kind
    expect([count(fs, 'PLAIN_F'), count(fs, 'DIRECT_F')]).toEqual([1, 0]);
  });

  it('debugForceDirect compiles the share into every lit kind, keys it, and turns it on with raw light; reset turns it off', () => {
    const reg = createRetailShaderRegistry();
    reg.add(step('hemi', 1));
    reg.debugForceDirect = true;
    expect(reg.cacheKey()).toBe('gfx1:hemi|direct');
    for (const kind of LIT_KINDS) expect([kind, extended(reg, kind).fragmentShader.includes('dwDirL')]).toEqual([kind, true]);
    reg.updateScaffold(frameCtx());
    expect([reg.scaffold.dwRawLight.value, reg.scaffold.dwDirectOn.value]).toEqual([1, 1]);
    reg.resetScaffold();
    expect([reg.scaffold.dwRawLight.value, reg.scaffold.dwDirectOn.value]).toEqual([0, 0]);
    reg.debugForceDirect = false;
    expect(reg.cacheKey()).toBe('gfx1:hemi');
    reg.updateScaffold(frameCtx());
    expect(reg.scaffold.dwDirectOn.value).toBe(0);
  });

  it('needsDirect turns dwDirectOn on and implies raw light; dwDirectOn is a taken uniform name', () => {
    const reg = createRetailShaderRegistry();
    let on = false;
    reg.add(step('d', 1, { usesDirect: true, needsDirect: () => on }));
    reg.updateScaffold(frameCtx());
    expect([reg.scaffold.dwRawLight.value, reg.scaffold.dwDirectOn.value]).toEqual([0, 0]);
    on = true;
    reg.updateScaffold(frameCtx());
    expect([reg.scaffold.dwRawLight.value, reg.scaffold.dwDirectOn.value]).toEqual([1, 1]);
    expect(() => reg.add(step('x', 1, { uniforms: { dwDirectOn: { value: 0 } } }))).toThrow(/already taken/);
  });

  it('step order: smooth runs before hdr and lights (Phase 3 reads the smoothed normal), shadows after lights', () => {
    expect(STEP_ORDER).toEqual({ hemi: 100, smooth: 150, hdr: 200, lights: 300, shadows: 400 });
  });
});

describe('Wave C seam: debug tools and runtime switches', () => {
  it('set returns true for a registered switch and false for an unknown one (never throws); info has scaffold and shader, and shadows only once registered', () => {
    const bag: Record<string, unknown> = {};
    const flips: boolean[] = [];
    let rt: GfxRuntime | null = null;
    const inst = installEnhancedGraphics({
      sceneManager: host(), controller: fakeController('high'), setShaderExtension: () => {}, debugBag: bag,
      features: [(r) => { rt = r; r.debugSwitch('shadowAlphaCasters', (on) => flips.push(on)); }],
    });
    const dbg = bag[GFX_DEBUG_TOOLS] as GfxDebugTools;
    expect(dbg.set('shadowAlphaCasters', false)).toBe(true);
    expect(dbg.set('shadowAlphaCasters', true)).toBe(true);
    expect(flips).toEqual([false, true]);
    expect(dbg.set('noSuchSwitch', true)).toBe(false);
    expect(() => dbg.set('', true)).not.toThrow();
    const info = dbg.info();
    expect(Object.keys(info).sort()).toEqual(['scaffold', 'shader']);
    expect(info.shadows).toBeUndefined();
    expect(info.scaffold).toEqual({ dwRawLight: 0, dwCeiling: 1, dwDirectOn: 0, dwLumClassic: 1 });
    const rm = rt!.debugInfo('shadows', () => ({ near: { calls: 3, triangles: 12 } }));
    expect(dbg.info().shadows).toEqual({ near: { calls: 3, triangles: 12 } });
    rm();
    expect(dbg.info().shadows).toBeUndefined();
    inst.uninstall();
  });

  it('the built-in switches drive the existing handles: forceRawLight, weaponLights, forceDirect (re-keying while attached)', () => {
    expect([...GFX_DEBUG_SWITCHES]).toEqual(['forceDirect', 'forceRawLight', 'weaponLights', 'luminousClassicCeiling']);
    const bag: Record<string, unknown> = {};
    const setExt = vi.fn();
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: fakeController('high'), setShaderExtension: setExt, debugBag: bag, features: [] });
    const dbg = bag[GFX_DEBUG_TOOLS] as GfxDebugTools;
    expect(dbg.set('forceRawLight', true)).toBe(true);
    expect(inst.shader.debugForceRawLight).toBe(true);
    dbg.forceRawLight(false);
    expect(inst.shader.debugForceRawLight).toBe(false);
    expect(setExt).toHaveBeenCalledTimes(1);
    expect(dbg.set('forceDirect', true)).toBe(true);
    expect(setExt).toHaveBeenLastCalledWith(inst.shader.extension(), 'gfx1|direct');
    dbg.forceDirect(true); // same key: no re-key
    expect(setExt).toHaveBeenCalledTimes(2);
    dbg.forceDirect(false);
    expect(setExt).toHaveBeenLastCalledWith(inst.shader.extension(), 'gfx1');
    expect((dbg.info().shader as { forceDirect: boolean }).forceDirect).toBe(false);
    expect(dbg.set('weaponLights', false)).toBe(true);
    inst.uninstall(); // puts weapon lights back on
  });

  it('luminousClassicCeiling (portal-glow): on by default; off lets luminous surfaces reach the HDR ceiling; the programs read the scaffold uniform', () => {
    const bag: Record<string, unknown> = {};
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: fakeController('high'), setShaderExtension: () => {}, debugBag: bag, features: [] });
    try {
      const dbg = bag[GFX_DEBUG_TOOLS] as GfxDebugTools;
      const reg = inst.shader;
      reg.updateScaffold(frameCtx(presetEffects('high')));
      expect([reg.debugLuminousHdr, reg.scaffold.dwLumClassic.value]).toEqual([false, 1]);
      expect(dbg.set('luminousClassicCeiling', false)).toBe(true);
      expect(reg.debugLuminousHdr).toBe(true);
      reg.updateScaffold(frameCtx(presetEffects('high')));
      expect(reg.scaffold.dwLumClassic.value).toBe(0);
      expect((dbg.info().scaffold as { dwLumClassic: number }).dwLumClassic).toBe(0);
      reg.resetScaffold();
      expect(reg.scaffold.dwLumClassic.value).toBe(1);
      expect(dbg.set('luminousClassicCeiling', true)).toBe(true);
      reg.updateScaffold(frameCtx(presetEffects('high')));
      expect(reg.scaffold.dwLumClassic.value).toBe(1);
      // the consumer: every lit kind's program gets the scaffold's own uniform object and clamps by dwCeilE
      setRetailShaderExtension(reg.extension(), reg.cacheKey());
      for (const kind of LIT_KINDS) {
        const sh = compile(kind).shader;
        expect([kind, sh.uniforms.dwLumClassic === reg.scaffold.dwLumClassic, count(sh.fragmentShader, DW_LUM_CEIL_LINE)]).toEqual([kind, true, 1]);
      }
    } finally {
      setRetailShaderExtension(null);
      inst.uninstall();
    }
  });

  it('GfxDebugRegistry: bad or duplicate names throw; a throwing report reads as its error', () => {
    const d = new GfxDebugRegistry();
    for (const bad of ['', 'Shadow', '1x', 'a-b', 'x'.repeat(33)]) expect(() => d.addSwitch(bad, () => {})).toThrow(/bad switch name/);
    d.addSwitch('a', () => {});
    expect(() => d.addSwitch('a', () => {})).toThrow(/duplicate switch/);
    d.addInfo('a', () => { throw new Error('boom'); });
    expect(() => d.addInfo('a', () => 1)).toThrow(/duplicate info/);
    expect(d.info()).toEqual({ a: { error: 'boom' } });
    expect(d.switchNames).toEqual(['a']);
  });

  it('both Wave C phases are built: shadows and smooth each register one step and one frame hook; GFX_FEATURES is Wave B then shadows then smooth, then cloud detail, sky detail, the Veil, the cut-out edges and water (last)', () => {
    expect(GFX_FEATURES).toEqual([installLook, installPost, installLights, installShadows, installSmooth, installClouds, installSkyDetail, installSky, installFoliage, installWater]);
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: fakeController('high'), setShaderExtension: () => {}, features: [installShadows, installSmooth] });
    try {
      expect([inst.shader.ids, inst.pipeline.passIds, inst.pipeline.stageIds, inst.pipeline.frameHookIds])
        .toEqual([['smooth', 'shadows'], [], [], ['scaffold', 'shadows', 'smooth']]);
    } finally {
      inst.uninstall(); // a failed assertion must not leak a phase's upstream hook into later tests
    }
  });

  it('wavec is base + look + post + lights + shadows + smooth + sky + foliage; both Wave C tables carry rows', () => {
    expect(EXPECT_TABLES.wavec.map((t) => t.id)).toEqual(['base', 'look', 'post', 'lights', 'shadows', 'smooth', 'sky', 'foliage']);
    expect([SHADOWS_TABLE.rows.length > 0, SMOOTH_TABLE.rows.length > 0]).toEqual([true, true]);
    expect(resolveExpect('wavec').rows.length).toBe(resolveExpect('waveb').rows.length + SHADOWS_TABLE.rows.length + SMOOTH_TABLE.rows.length + SKY_TABLE.rows.length + FOLIAGE_TABLE.rows.length);
  });
});

// ---------------------------------------------------------------- upstream hooks

/** A synthetic GfxObj: two triangles on two surfaces (one double-sided), so createMesh builds two sub-meshes. */
function hookGfx(): GfxObj {
  const vertices = new Map<number, unknown>();
  [[0, 0], [1, 0], [0, 1], [1, 1]].forEach(([x, y], i) => vertices.set(i, {
    origin: { x, y, z: 0 }, normal: { x: 0, y: 0, z: 1 }, uvs: [{ u: 0.1 * i, v: 0.2 }],
  }));
  const poly = (vi: number[], posSurface: number, sidesType: number) => ({ vertexIndices: vi, posUVIndices: [0, 0, 0], negUVIndices: [], posSurface, negSurface: 0, sidesType, stippling: 0 });
  const polys = [poly([0, 1, 2], 0, 0), poly([1, 3, 2], 1, 1)];
  return {
    surfaces: [0x08000001, 0x08000002], vertexArray: { vertices }, polygons: polys, polygonMap: new Map(),
    physicsPolygons: new Map(polys.map((p, i) => [i, p])), drawingBSP: null,
  } as unknown as GfxObj;
}

function hookRenderer(): ModelRenderer {
  const factory = {
    getMaterial: () => new THREE.MeshLambertMaterial(),
    getSurface: () => null,
  } as unknown as MaterialFactory;
  const mr = new ModelRenderer({ getFileData: () => null } as unknown as DatDatabase, factory);
  mr.loadGfxObj = () => hookGfx();
  return mr;
}

/** What a built group looks like, as data. */
function shapeOf(g: THREE.Group) {
  return g.children.map((c) => {
    const m = c as THREE.Mesh;
    return { attrs: Object.keys(m.geometry.attributes).sort(), index: Array.from(m.geometry.index!.array), renderOrder: m.renderOrder, userData: { ...m.geometry.userData } };
  });
}

describe('Wave C seam: the upstream surface hook (null by default; called once per sub-mesh when set)', () => {
  afterEach(() => { surfaceMeshHooks.prepared = null; });

  it('the hook starts null', () => {
    expect(surfaceMeshHooks.prepared).toBeNull();
  });

  it('createMesh: with the hook null the plain mesh; set, it sees each sub-mesh once and changes nothing', () => {
    const plain = shapeOf(hookRenderer().createMesh(0x01000001)!);
    expect(plain).toHaveLength(2);
    expect(plain.every((p) => p.attrs.join() === 'normal,position,uv')).toBe(true);
    const prepared: THREE.Mesh[] = [];
    surfaceMeshHooks.prepared = (mesh) => prepared.push(mesh);
    const g = hookRenderer().createMesh(0x01000001)!;
    expect(shapeOf(g)).toEqual(plain);
    expect(prepared).toEqual(g.children as THREE.Mesh[]);
  });

  it('prepareSurfaceMesh: render order unchanged with the hook null or set; the hook is called once per mesh, after the order is set; a throw is swallowed', () => {
    const clip = new THREE.MeshLambertMaterial();
    clip.userData[CLIP_LIST_KEY] = true;
    const mk = (m: THREE.Material) => new THREE.Mesh(new THREE.BufferGeometry(), m);
    const orders = (): number[] => {
      const a = mk(new THREE.MeshLambertMaterial()), b = mk(clip), c = mk(new THREE.MeshLambertMaterial());
      prepareSurfaceMesh(a); prepareSurfaceMesh(b, 5); prepareSurfaceMesh(c, 7);
      return [a.renderOrder, b.renderOrder, c.renderOrder];
    };
    const plain = orders();
    const seen: number[] = [];
    surfaceMeshHooks.prepared = (mesh) => seen.push(mesh.renderOrder);
    expect(orders()).toEqual(plain);
    expect(seen).toEqual(plain);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    surfaceMeshHooks.prepared = () => { throw new Error('hook'); };
    expect(orders()).toEqual(plain);
  });
});

// ---------------------------------------------------------------- review follow-ups (F3, F5, F6)

/** three's include resolution (WebGLProgram's resolveIncludes), applied recursively. */
function resolveChunks(src: string): string {
  return src.replace(/^[ \t]*#include +<([\w.]+)>/gm, (_m, name: string) => {
    const chunk = (THREE.ShaderChunk as Record<string, string>)[name];
    if (chunk === undefined) throw new Error(`no ShaderChunk ${name}`);
    return resolveChunks(chunk);
  });
}

/** A small GLSL preprocessor: #if/#ifdef/#ifndef/#elif/#else/#endif, #define/#undef, defined(). Returns the active lines and the final defines. */
function preprocess(src: string, defines: Record<string, string>): { lines: string[]; defs: Map<string, string> } {
  const defs = new Map(Object.entries(defines));
  const frames: Array<{ cond: boolean; taken: boolean }> = [];
  const live = () => frames.every((f) => f.cond);
  const evalCond = (expr: string): boolean => {
    let e = expr.replace(/\/\/.*$/, '').replace(/defined\s*\(\s*(\w+)\s*\)|defined\s+(\w+)/g, (_m, a?: string, b?: string) => (defs.has((a ?? b)!) ? '1' : '0'));
    for (let i = 0; i < 4; i++) e = e.replace(/\b[A-Za-z_]\w*\b/g, (id) => (defs.has(id) ? `(${defs.get(id) || '1'})` : '0'));
    return Boolean(new Function(`return (${e});`)());
  };
  const lines: string[] = [];
  for (const raw of src.split('\n')) {
    const t = raw.trim();
    let m: RegExpMatchArray | null;
    if ((m = t.match(/^#\s*(ifdef|ifndef)\s+(\w+)/))) { const d = defs.has(m[2]); const c = m[1] === 'ifdef' ? d : !d; frames.push({ cond: c, taken: c }); }
    else if ((m = t.match(/^#\s*if\s+(.*)$/))) { const c = live() ? evalCond(m[1]) : false; frames.push({ cond: c, taken: c }); }
    else if ((m = t.match(/^#\s*elif\s+(.*)$/))) { const f = frames.at(-1)!; if (f.taken) f.cond = false; else { f.cond = evalCond(m[1]); f.taken = f.cond; } }
    else if (/^#\s*else\b/.test(t)) { const f = frames.at(-1)!; f.cond = !f.taken; f.taken = true; }
    else if (/^#\s*endif\b/.test(t)) frames.pop();
    else if (!live()) continue;
    else if ((m = t.match(/^#\s*define\s+(\w+)(?:\s+(.*))?$/))) defs.set(m[1], (m[2] ?? '').trim());
    else if ((m = t.match(/^#\s*undef\s+(\w+)/))) defs.delete(m[1]);
    else lines.push(raw);
  }
  expect(frames).toEqual([]);
  return { lines, defs };
}

describe('Wave C seam: review follow-ups', () => {
  it('F3: DW_FACE_SIGN undoes three\'s back-face flip exactly on double-sided, non-flat landscape and AC_CULL_NONE programs; DW_VERTEX_DIRECT takes the back varying exactly where DW_VERTEX_RAW does', () => {
    const reg = createRetailShaderRegistry();
    reg.add(step('probe', 1, { usesDirect: true }));
    const fs = extended(reg, 'object').fragmentShader;
    const FLIP = '( gl_FrontFacing ? 1.0 : - 1.0 )';
    const rows: string[] = [];
    for (const ds of [false, true]) for (const flat of [false, true]) for (const land of [false, true]) for (const cull of [false, true]) {
      const d: Record<string, string> = {};
      if (ds) d.DOUBLE_SIDED = ''; if (flat) d.FLAT_SHADED = ''; if (land) d.AC_LANDSCAPE = ''; if (cull) d.AC_CULL_NONE = '';
      const { defs } = preprocess(fs, d);
      const back = ds && !land && !cull; // GLSL_BACK_LIGHT
      const wantSign = ds && !flat && (land || cull) ? FLIP : '1.0';
      const got = [defs.get('DW_FACE_SIGN'), defs.get('DW_VERTEX_DIRECT')!.includes('vDwDirectBack'), defs.get('DW_VERTEX_RAW')!.includes('vDwRawBack')];
      if (JSON.stringify(got) !== JSON.stringify([wantSign, back, back])) rows.push(`${JSON.stringify(d)} -> ${JSON.stringify(got)}`);
    }
    expect(rows).toEqual([]);
  });

  it('F5: the worst-case expanded program (double-sided lit object, High, share compiled) declares at most 13 varying rows, leaving 2 of WebGL2\'s 15 for Phases 4 and 5', () => {
    const reg = createRetailShaderRegistry();
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: fakeController('high'), setShaderExtension: () => {}, registry: reg });
    reg.debugForceDirect = true;
    const { vertexShader } = extended(reg, 'object');
    inst.uninstall();
    const defines = {
      DOUBLE_SIDED: '', USE_MAP: '', MAP_UV: 'uv', USE_FOG: '', USE_INSTANCING: '',
      NUM_DIR_LIGHTS: '1', NUM_POINT_LIGHTS: '1', NUM_SPOT_LIGHTS: '0', NUM_RECT_AREA_LIGHTS: '0', NUM_HEMI_LIGHTS: '0',
      NUM_DIR_LIGHT_SHADOWS: '0', NUM_POINT_LIGHT_SHADOWS: '0', NUM_SPOT_LIGHT_SHADOWS: '0', NUM_SPOT_LIGHT_MAPS: '0', NUM_CLIPPING_PLANES: '0',
    };
    const { lines } = preprocess(resolveChunks(vertexShader), defines);
    const ROWS: Record<string, number> = { float: 1, vec2: 1, vec3: 1, vec4: 1, mat3: 3, mat4: 4 };
    const varyings = lines.map((l) => l.match(/^\s*varying\s+(?:(?:highp|mediump|lowp)\s+)?(\w+)\s+(\w+)/)).filter((m) => m !== null).map((m) => [m![2], m![1]]);
    const rows = varyings.reduce((n, [, t]) => n + (ROWS[t] ?? 4), 0);
    const names = varyings.map(([n]) => n);
    for (const n of ['vViewPosition', 'vNormal', 'vMapUv', 'vFogDepth', 'vAcLight', 'vAcLightBack', 'vDwRaw', 'vDwRawBack', 'vDwDirect', 'vDwDirectBack']) expect(names).toContain(n);
    console.info(`[F5] worst-case object varyings: ${rows} rows (${names.join(', ')})`);
    expect(new Set(names).size).toBe(names.length);
    expect(rows).toBeLessThanOrEqual(13);
  });

  it('F6: add() refuses needsDirect without usesDirect', () => {
    const reg = createRetailShaderRegistry();
    expect(() => reg.add(step('bad', 1, { needsDirect: () => true }))).toThrow(/needsDirect without usesDirect/);
    expect(() => reg.add(step('bad2', 1, { needsDirect: () => true, usesDirect: false }))).toThrow(/needsDirect without usesDirect/);
    expect(reg.ids).toEqual([]);
    reg.add(step('ok', 1, { needsDirect: () => true, usesDirect: true }));
    expect(reg.ids).toEqual(['ok']);
  });

  it('F8: the compiled list follows add, remove and setCompiled', () => {
    const reg = createRetailShaderRegistry();
    const rm = reg.add(step('shadows', STEP_ORDER.shadows, { compile: { effect: 'shadows' } }));
    expect(reg.compiledIds).toEqual([]);
    reg.setCompiled(HIGH);
    expect(reg.compiledIds).toEqual(['shadows']);
    reg.add(step('hemi', STEP_ORDER.hemi));
    expect(reg.compiledIds).toEqual(['hemi', 'shadows']);
    rm();
    expect(reg.compiledIds).toEqual(['hemi']);
    expect(() => reg.add(step('x', 1, { compile: { effect: 'toString' as never } }))).toThrow(/compile must be/); // own keys only
  });
});

// ================================================================ Enhanced water seam (enhanced-water plan, section 4, Step 0)

/** A controller whose state the test sets whole, so `effects` and `chosenEffects` can move independently. */
function pushController(first: GfxState): GfxController & { push(s: GfxState): void } {
  let state = first;
  const subs = new Set<(s: GfxState) => void>();
  return {
    get: () => state,
    subscribe: (f) => { subs.add(f); return () => { subs.delete(f); }; },
    push: (s) => { state = s; for (const f of [...subs]) f(state); },
    setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false,
  };
}

describe('Water seam: onEffects hears the chosen effects', () => {
  const HIGH_FX = presetEffects('high'), MED_FX = presetEffects('medium');

  it('a chosen-only change emits, with the same effects in force and the new chosen set; a repeat emits nothing', () => {
    const ctrl = pushController({ chosen: 'high', active: 'medium', effects: MED_FX, chosenEffects: HIGH_FX });
    const env = { ...NULL_ENV };
    const heard: Array<[GfxEffects, GfxWorldEnv, GfxEffects]> = [];
    const inst = installEnhancedGraphics({
      sceneManager: host(), controller: ctrl, setShaderExtension: () => {}, env,
      features: [(rt) => { rt.onEffects((e, en, chosen) => heard.push([{ ...e }, en, { ...chosen }])); }],
    });
    expect(heard).toEqual([[MED_FX, env, HIGH_FX]]);
    // Shed High -> Medium with an override turning the mirror off: `effects` (medium has no watermirror) is unchanged.
    const chosen2 = { ...HIGH_FX, watermirror: false };
    ctrl.push({ chosen: 'high', active: 'medium', effects: MED_FX, chosenEffects: chosen2 });
    expect(heard).toHaveLength(2);
    expect(heard[1]).toEqual([MED_FX, env, chosen2]);
    ctrl.push({ chosen: 'high', active: 'medium', effects: { ...MED_FX }, chosenEffects: { ...chosen2 } }); // same flags, fresh objects
    expect(heard).toHaveLength(2);
    // An effects-only change (a shed) still emits, chosen unchanged.
    ctrl.push({ chosen: 'high', active: 'low', effects: presetEffects('low'), chosenEffects: chosen2 });
    expect(heard[2]).toEqual([presetEffects('low'), env, chosen2]);
    inst.uninstall();
    expect(heard.at(-1)).toEqual([NO_EFFECTS, env, NO_EFFECTS]); // detach: NO_EFFECTS for both
  });

  it('the fanout starts at NO_EFFECTS for both: Classic at install emits nothing, and the first attach carries both sets', () => {
    const ctrl = pushController({ chosen: 'classic', active: 'classic', effects: NO_EFFECTS, chosenEffects: NO_EFFECTS });
    const heard: GfxEffects[][] = [];
    const inst = installEnhancedGraphics({
      sceneManager: host(), controller: ctrl, setShaderExtension: () => {},
      features: [(rt) => { rt.onEffects((e, _en, chosen) => heard.push([{ ...e }, { ...chosen }])); }],
    });
    expect(heard).toEqual([]);
    ctrl.push({ chosen: 'high', active: 'high', effects: HIGH_FX, chosenEffects: HIGH_FX });
    expect(heard).toEqual([[HIGH_FX, HIGH_FX]]);
    inst.uninstall();
  });
});

describe('Water seam: rt.shader.retailOnly', () => {
  function attached() {
    const reg = createRetailShaderRegistry();
    let rt: GfxRuntime | null = null;
    const inst = installEnhancedGraphics({
      sceneManager: host(), controller: fakeController('high'), setShaderExtension: () => {}, registry: reg,
      features: [(r) => { rt = r; }],
    });
    const sc = reg.scaffold;
    const set = (v: [number, number, number, number]) => { [sc.dwRawLight.value, sc.dwCeiling.value, sc.dwDirectOn.value, sc.dwLumClassic.value] = v; };
    const get = () => [sc.dwRawLight.value, sc.dwCeiling.value, sc.dwDirectOn.value, sc.dwLumClassic.value];
    return { rt: rt! as GfxRuntime, inst, set, get };
  }
  const MAIN: [number, number, number, number] = [1, DW_LIGHT_CEILING_HDR, 1, 0];
  const DEFAULTS = [SCAFFOLD_DEFAULTS.dwRawLight, SCAFFOLD_DEFAULTS.dwCeiling, SCAFFOLD_DEFAULTS.dwDirectOn, SCAFFOLD_DEFAULTS.dwLumClassic];

  it('runs fn at the scaffold defaults, returns its value and restores the frame\'s values', () => {
    const r = attached();
    try {
      r.set(MAIN);
      let inside: number[] = [];
      expect(r.rt.shader.retailOnly(() => { inside = r.get(); return 42; })).toBe(42);
      expect(inside).toEqual(DEFAULTS);
      expect(r.get()).toEqual(MAIN);
    } finally { r.inst.uninstall(); }
  });

  it('restores the frame\'s values when fn throws, and rethrows', () => {
    const r = attached();
    try {
      r.set(MAIN);
      expect(() => r.rt.shader.retailOnly(() => { expect(r.get()).toEqual(DEFAULTS); throw new Error('mirror failed'); })).toThrow('mirror failed');
      expect(r.get()).toEqual(MAIN);
    } finally { r.inst.uninstall(); }
  });

  it('nests: an inner call restores the outer call\'s defaults, the outer restores the frame', () => {
    const r = attached();
    try {
      r.set(MAIN);
      r.rt.shader.retailOnly(() => {
        r.rt.shader.retailOnly(() => { expect(r.get()).toEqual(DEFAULTS); });
        expect(r.get()).toEqual(DEFAULTS);
      });
      expect(r.get()).toEqual(MAIN);
    } finally { r.inst.uninstall(); }
  });
});

/** A 512^2 texture per terrain GID (every EoL terrain texture is 512^2). */
function terrainTextures(): TextureManager {
  return {
    getTexture: () => new THREE.DataTexture(new Uint8Array(512 * 512 * 4), 512, 512, THREE.RGBAFormat),
  } as unknown as TextureManager;
}
const terrainDescs = (types: number[]): TMTerrainDesc[] =>
  types.map((terrainType, i) => ({ terrainType, terrainTex: { texGID: 0x05000100 + i, texTiling: 2 } })) as unknown as TMTerrainDesc[];

/** TerrainRenderer's private material builders (the blend and coarse sites run only while blocks stream in). */
interface TerrainRendererPrivates {
  getMergedBlendMaterial(t: number, base: THREE.DataTexture, alphaGID: number, alpha: THREE.DataTexture): THREE.Material;
  getCoarseTerrainMaterial(t: number): THREE.Material;
  getCoarseBlendMaterial(t: number, base: THREE.DataTexture, alphaGID: number, alpha: THREE.DataTexture): THREE.Material;
  getMergedRoadMaterial(alphaGID: number | null, alpha: THREE.DataTexture | null): THREE.Material;
  getCoarseRoadMaterial(alphaGID: number | null, alpha: THREE.DataTexture | null): THREE.Material;
}

/** Build materials at all four creation sites (plus both road sites, which must not report): fine and coarse base for grass 0x01 and running water 0x10, a blend of each, twice over (the second call of each site is a cache hit). */
function buildAllSites(): { tr: TerrainRenderer; made: THREE.Material[] } {
  const tr = new TerrainRenderer(new THREE.Scene(), { getLoadedMeshes: () => new Map(), clear: () => {} } as unknown as TerrainManager);
  tr.buildTerrainMaterials(terrainDescs([0x01, 0x10]), terrainTextures());
  tr.buildTerrainMaterials(terrainDescs([0x01, 0x10]), terrainTextures()); // already built: no new material
  const p = tr as unknown as TerrainRendererPrivates;
  const base = new THREE.DataTexture(new Uint8Array(4), 1, 1);
  const alpha = new THREE.DataTexture(new Uint8Array(4), 1, 1);
  const made: THREE.Material[] = [];
  for (let pass = 0; pass < 2; pass++) {
    for (const t of [0x01, 0x10]) {
      made.push(p.getMergedBlendMaterial(t, base, 0x05000201, alpha));
      made.push(p.getCoarseTerrainMaterial(t));
      made.push(p.getCoarseBlendMaterial(t, base, 0x05000201, alpha));
    }
    made.push(p.getMergedRoadMaterial(0x05000301, alpha), p.getCoarseRoadMaterial(0x05000301, alpha));
  }
  return { tr, made };
}

describe('Water seam: TerrainRenderer.terrainMaterialHooks', () => {
  afterEach(() => { terrainMaterialHooks.created = null; });

  it('is null by default', () => {
    expect(terrainMaterialHooks.created).toBeNull();
  });

  it('reports each created base and blend material exactly once, fine and coarse, with its type and role; roads never', () => {
    const calls: Array<[THREE.Material, TerrainMaterialInfo]> = [];
    terrainMaterialHooks.created = (m, info) => { calls.push([m, { ...info }]); };
    const { made } = buildAllSites();
    expect(calls.map(([, i]) => i)).toEqual([
      { terrainType: 0x01, role: 'base', coarse: false },
      { terrainType: 0x10, role: 'base', coarse: false },
      { terrainType: 0x01, role: 'blend', coarse: false },
      { terrainType: 0x01, role: 'base', coarse: true },
      { terrainType: 0x01, role: 'blend', coarse: true },
      { terrainType: 0x10, role: 'blend', coarse: false },
      { terrainType: 0x10, role: 'base', coarse: true },
      { terrainType: 0x10, role: 'blend', coarse: true },
    ]);
    expect(new Set(calls.map(([m]) => m)).size).toBe(calls.length); // each material once
    // The reported materials are the ones the sites hand out (the road materials are not among them).
    const reported = new Set(calls.map(([m]) => m));
    const roads = [made[6], made[7]];
    for (const m of made) expect(reported.has(m)).toBe(!roads.includes(m));
  });

  it('a null hook changes nothing, and neither does the DreamWeave recorder: the same materials, keys, compile hooks and user data', () => {
    const shape = (m: THREE.Material) => ({
      type: m.type, key: m.customProgramCacheKey(), hook: m.onBeforeCompile.toString(), userData: JSON.stringify(m.userData),
      transparent: m.transparent, depthWrite: m.depthWrite, side: m.side, version: m.version, defines: JSON.stringify((m as THREE.MeshLambertMaterial).defines ?? null),
    });
    const plain = buildAllSites();
    expect(plain.made.length).toBe(16);
    resetWaterMaterialsForTests();
    try {
      terrainMaterialHooks.created = recordTerrainMaterial;
      const recorded = buildAllSites();
      expect(recorded.made.map(shape)).toEqual(plain.made.map(shape));
    } finally { resetWaterMaterialsForTests(); }
  });

  it('recordTerrainMaterial records each material once with its water role (running water flagged)', () => {
    resetWaterMaterialsForTests();
    try {
      terrainMaterialHooks.created = recordTerrainMaterial;
      const v0 = waterMaterials.version;
      buildAllSites();
      const recs = waterMaterials.records();
      expect(recs.map((r) => [r.terrainType, r.kind, r.coarse, r.role, r.running])).toEqual([
        [0x01, 'base', false, WATER_ROLE.none, false],
        [0x10, 'base', false, WATER_ROLE.waterBase, true],
        [0x01, 'blend', false, WATER_ROLE.landOverlay, false],
        [0x01, 'base', true, WATER_ROLE.none, false],
        [0x01, 'blend', true, WATER_ROLE.none, false],
        [0x10, 'blend', false, WATER_ROLE.waterOverlay, true],
        [0x10, 'base', true, WATER_ROLE.waterBase, true],
        [0x10, 'blend', true, WATER_ROLE.waterOverlay, true],
      ]);
      expect(waterMaterials.version - v0).toBe(8);
      recordTerrainMaterial(recs[0].material, { terrainType: 0x14, role: 'base', coarse: false }); // a repeat keeps the first record
      expect(waterMaterials.records()).toHaveLength(8);
      expect(waterMaterials.get(recs[0].material)?.terrainType).toBe(0x01);
    } finally { resetWaterMaterialsForTests(); }
  });
});

describe('Water seam: pool meshes and the reflectables source', () => {
  const LB = 0x7f7fffff, LB2 = 0x7f7effff;
  /** A block: the western 4 vertex columns `water`, the rest grass (0x01). */
  function block(id: number, water: number): LandblockMesh {
    const terrain: number[] = [], heights: number[] = [];
    for (let col = 0; col < 9; col++) for (let row = 0; row < 9; row++) { terrain.push((col < 4 ? water : 0x01) << 2); heights.push(0); }
    return new LandblockMesh({ heights, terrain, landHeightTable: new Float32Array(256), landblockId: id });
  }

  it('poolMeshes is the base pool then the overlay pool; poolVersion moves only when the mesh set changes, a same-size swap included', () => {
    const blocks = new Map([[LB, block(LB, 0x14)], [LB2, block(LB2, 0x10)]]);
    let next: { loaded: number[]; unloaded: number[] } = { loaded: [LB], unloaded: [] };
    const manager = {
      clear: () => {}, getLoadedMeshes: () => new Map(),
      update: () => { const r = next; next = { loaded: [], unloaded: [] }; return r; },
      getMesh: (id: number) => blocks.get(id),
    } as unknown as TerrainManager;
    const tr = new TerrainRenderer(new THREE.Scene(), manager);
    tr.buildTerrainMaterials(terrainDescs([0x01, 0x10, 0x14]), terrainTextures());
    expect([tr.poolMeshes(), tr.poolVersion]).toEqual([[], 0]);
    tr.update(0x7f * 192 + 1, 0x7f * 192 + 1);
    const meshes = tr.poolMeshes();
    expect(meshes).toEqual([...tr.baseTerrainPool.meshes, ...tr.overlayMergePool.meshes]);
    expect(meshes.length).toBe(2); // grass and sea
    const v1 = tr.poolVersion;
    expect(v1).toBe(1);
    expect(tr.poolVersion).toBe(v1); // nothing changed
    // Swap the sea block for a river block: still two pool meshes (grass kept, sea gone, river new).
    next = { loaded: [LB2], unloaded: [LB] };
    tr.update(0x7f * 192 + 1, 0x7f * 192 + 1);
    const swapped = tr.poolMeshes();
    expect(swapped.length).toBe(2);
    expect(swapped).not.toEqual(meshes);
    expect(tr.poolVersion).toBe(v1 + 1);
    tr.clear();
    expect(tr.poolVersion).toBe(v1 + 2);
  });

  it('createReflectablesSource returns one object until a source moves, then a fresh one with the next version', () => {
    const terrainList: THREE.Mesh[] = [new THREE.Mesh()];
    const terrain = { poolMeshes: () => [...terrainList], poolVersion: 3 };
    const set = new Set<THREE.Object3D>([new THREE.Object3D()]);
    const buildings = { meshes: set, version: 0 };
    const src = createReflectablesSource(terrain, buildings);
    const a = src();
    expect([a.version, a.terrain, a.buildings]).toEqual([1, terrainList, [...set]]);
    expect(src()).toBe(a);
    set.add(new THREE.Object3D()); buildings.version++;
    const b = src();
    expect([b.version, b.buildings.length]).toEqual([2, 2]);
    terrainList.push(new THREE.Mesh()); terrain.poolVersion++;
    const c = src();
    expect([c.version, c.terrain.length]).toEqual([3, 2]);
    expect(src()).toBe(c);
  });
});

describe('Water seam: the world env sources', () => {
  it('NULL_ENV: outdoors view, no ambient, no sky colours, no blocks, radius 0, nothing to reflect', () => {
    expect([NULL_ENV.indoorView(), NULL_ENV.ambient(), NULL_ENV.skyColors(), NULL_ENV.terrainBlocks().size, NULL_ENV.terrainLoadRadius()])
      .toEqual([false, null, null, 0, 0]);
    expect(NULL_ENV.reflectables()).toEqual({ version: 0, terrain: [], buildings: [] });
  });

  it('createGfxWorldEnv forwards the indoor view, ambient, sky colours, terrain and reflectables live; absent sources read empty', () => {
    const ambient = new THREE.AmbientLight();
    const horizon = new THREE.Color(0.2, 0.3, 0.4), zenith = new THREE.Color(0.1, 0.1, 0.3);
    const sky = { directionalLight: null, isSealedInterior: false, ambient, horizonColor: horizon, skyColor: zenith };
    let indoor: object | null = null;
    const blocks = new Map([[0x7f7fffff, { cellTerrainTypes: [], cellCornerTerrainTypes: [], geometry: { positions: new Float32Array(0) } }]]);
    let terrain: { getLoadedMeshes(): typeof blocks; getLoadRadius(): number } | null = null;
    const refl = { version: 4, terrain: [], buildings: [] };
    const base = { setupModels: { loadSetupModel: () => null }, serverObjects: () => null, playerRoot: () => null, equipment: () => null };
    const env = createGfxWorldEnv({ ...base, skybox: sky, indoorView: () => indoor, terrain: () => terrain, reflectables: () => refl });
    expect([env.indoorView(), env.ambient(), env.terrainBlocks().size, env.terrainLoadRadius(), env.reflectables()]).toEqual([false, ambient, 0, 0, refl]);
    expect(env.skyColors()).toEqual({ horizon, zenith });
    expect(env.skyColors()!.horizon).toBe(horizon);
    indoor = {};
    terrain = { getLoadedMeshes: () => blocks, getLoadRadius: () => 8 };
    expect([env.indoorView(), env.terrainBlocks(), env.terrainLoadRadius()]).toEqual([true, blocks, 8]);
    const bare = createGfxWorldEnv({ ...base, skybox: { directionalLight: null, isSealedInterior: false } });
    expect([bare.indoorView(), bare.ambient(), bare.skyColors(), bare.terrainBlocks().size, bare.terrainLoadRadius(), bare.reflectables().version])
      .toEqual([false, null, null, 0, 0, 0]);
  });
});

describe('Water seam: the installer', () => {
  it('registers no step, pass or stage: one frame hook (water), one report (water), the probe and three mirror lever switches', () => {
    const bag: Record<string, unknown> = {};
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: fakeController('high'), setShaderExtension: () => {}, features: [installWater], debugBag: bag });
    try {
      expect([inst.shader.ids, inst.pipeline.passIds, inst.pipeline.stageIds, inst.pipeline.frameHookIds]).toEqual([[], [], [], ['scaffold', 'water']]);
      const debug = bag[GFX_DEBUG_TOOLS] as GfxDebugTools;
      expect(Object.keys(debug.info()).sort()).toEqual(['scaffold', 'shader', 'water']);
      expect(['waterProbe', 'waterMirrorQuarterRes', 'waterMirrorHalfRate', 'waterMirrorTerrainOnly', 'waterMirror'].map((n) => debug.set(n, false)))
        .toEqual([true, true, true, true, false]);
    } finally { inst.uninstall(); }
  });
});
