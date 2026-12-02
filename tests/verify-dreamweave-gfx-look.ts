/**
 * DreamWeave Enhanced Graphics, Phase 1 (Low preset): dreamweave/gfx/look/* (hemi step, HDR step, grade
 * composite stage, anisotropy boost), TextureSamplerPrefs.setAnisotropyBoost and the look expectation rows.
 * No WebGL here: the shader steps are checked through the registry's real extension on three's lambert
 * sources, the stage through the pipeline's composite uniforms, the boost through real registered textures.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { GfxPipeline, compositeFragment } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import { installEnhancedGraphics, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import {
  NO_EFFECTS, GFX_PRESET_ORDER, type GfxController, type GfxEffects, type GfxPreset, type GfxState,
} from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { createRetailShaderRegistry } from '../packages/renderer/src/dreamweave/gfx/shaderRegistry.js';
import { DW_LIGHT_CEILING_HDR, DW_SOURCE_RAMP, STAGE_ORDER, STEP_ORDER } from '../packages/renderer/src/dreamweave/gfx/uniforms.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import { createLookInstaller, installLook } from '../packages/renderer/src/dreamweave/gfx/look/index.js';
import { createHemiStep, hemiActive, HEMI_STEP_ID } from '../packages/renderer/src/dreamweave/gfx/look/hemi.js';
import { createHdrStep, hdrActive, HDR_STEP_ID } from '../packages/renderer/src/dreamweave/gfx/look/hdr.js';
import { createGradeStage, GRADE_STAGE_ID, GRADE_SATURATION } from '../packages/renderer/src/dreamweave/gfx/look/grade.js';
import type { GfxFrameContext } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import { applyRetailLighting, setRetailShaderExtension, type RetailLightingKind } from '../packages/renderer/src/models/RetailLighting.js';
import {
  TextureSamplerPrefs, TEXTURE_FILTERING, textureSamplerPrefs,
} from '../packages/renderer/src/models/TextureSamplerPrefs.js';
import { LOOK_TABLE } from '../tools/lib/gfx-ab-expect/look.ts';
import { resolveExpect } from '../tools/lib/gfx-ab-expect/index.ts';
import { SCENES } from '../tools/lib/gfx-ab-lib.ts';

afterEach(() => { setRetailShaderExtension(null); vi.restoreAllMocks(); textureSamplerPrefs.setAnisotropyBoost(false); });

const KINDS: readonly Exclude<RetailLightingKind, 'sky'>[] = ['landscape', 'object', 'envcell', 'cellobject'];

function compile(kind: RetailLightingKind) {
  const mat = applyRetailLighting(new THREE.MeshLambertMaterial(), kind);
  const shader = {
    uniforms: {} as Record<string, THREE.IUniform>,
    vertexShader: THREE.ShaderLib.lambert.vertexShader,
    fragmentShader: THREE.ShaderLib.lambert.fragmentShader,
  };
  mat.onBeforeCompile(shader as never, null as never);
  return shader;
}
const count = (s: string, needle: string) => s.split(needle).length - 1;
const sealed = (on: boolean): GfxWorldEnv => ({ ...NULL_ENV, sealedInterior: () => on });
const fx = (patch: Partial<GfxEffects>): GfxEffects => ({ ...NO_EFFECTS, ...patch });
function ctx(effects: Readonly<GfxEffects>, env: GfxWorldEnv = NULL_ENV): GfxFrameContext {
  return { renderer: {} as THREE.WebGLRenderer, scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), effects, env, frame: 1 };
}
/** Balanced brackets: a cheap stand-in for a GLSL compile (no GL here). */
function balanced(s: string): boolean {
  let p = 0, b = 0, c = 0;
  for (const ch of s) {
    if (ch === '(') p++; else if (ch === ')') p--;
    else if (ch === '{') b++; else if (ch === '}') b--;
    else if (ch === '[') c++; else if (ch === ']') c--;
    if (p < 0 || b < 0 || c < 0) return false;
  }
  return p === 0 && b === 0 && c === 0;
}

describe('Phase 1: the ceiling and the light-source ramp', () => {
  it('DW_LIGHT_CEILING_HDR is below DW_SOURCE_RAMP[0], so a lit surface is never restored as a flame', () => {
    expect(DW_LIGHT_CEILING_HDR).toBeLessThan(DW_SOURCE_RAMP[0]);
  });
  it('the HDR step asks for exactly that ceiling, and for nothing above the ramp', () => {
    const step = createHdrStep();
    const c = step.lightCeiling!(ctx(fx({ grade: true })));
    expect(c).toBe(DW_LIGHT_CEILING_HDR);
    expect(c).toBeLessThan(DW_SOURCE_RAMP[0]);
  });
});

describe('Phase 1: the hemisphere step', () => {
  it('its GLSL lands once in the front block and once in the back block, in every kind, and never in the fragment', () => {
    const reg = createRetailShaderRegistry();
    reg.add(createHemiStep().step);
    setRetailShaderExtension(reg.extension(), reg.cacheKey());
    for (const kind of KINDS) {
      const s = compile(kind);
      expect(count(s.vertexShader, `/* dw:${HEMI_STEP_ID} */`), kind).toBe(2);
      expect(count(s.vertexShader, 'dwSum += dwAmb * ( dwHTint - 1.0 ) * dwHemi;'), kind).toBe(2);
      expect(count(s.vertexShader, 'uniform float dwHemi;'), kind).toBe(1);
      expect(s.fragmentShader, kind).not.toContain('dwHemi');
      expect(s.uniforms.dwHemi, kind).toBeDefined();
      expect(s.uniforms.dwHSky, kind).toBeDefined();
      expect(s.uniforms.dwHGround, kind).toBeDefined();
      expect(balanced(s.vertexShader), kind).toBe(true);
    }
  });

  it('the step reads and writes only dwSum, dwAmb and dwN (never the retail names)', () => {
    const { step } = createHemiStep();
    for (const retail of ['acLight', 'acSum', 'acN', 'AC_VERTEX_LIGHT', 'vAcLight', 'acAmbientScale']) {
      expect(step.vertexSum, retail).not.toContain(retail);
    }
    expect(step.fragmentLight).toBeUndefined();
    expect(step.vertexSum).toContain('dwN');
    // the tint follows WORLD up: the view-space normal is rotated back by the view matrix before .y is read
    expect(step.vertexSum).toContain('normalize( ( vec4( dwN, 0.0 ) * viewMatrix ).xyz )');
    expect(step.vertexSum).toContain('dwHWorldN.y');
  });

  it('hemi is on only while the effect is on and the viewer is outdoors (truth table)', () => {
    for (const hemi of [false, true]) for (const seal of [false, true]) {
      const c = ctx(fx({ hemi }), sealed(seal));
      expect(hemiActive(c), `hemi=${hemi} sealed=${seal}`).toBe(hemi && !seal);
      expect(createHemiStep().step.needsRawLight!(c)).toBe(hemi && !seal);
    }
  });

  it('update sets dwHemi to 1 outdoors with the effect on, else 0', () => {
    const h = createHemiStep();
    const u = h.step.uniforms!.dwHemi as THREE.IUniform<number>;
    h.update(ctx(fx({ hemi: true })));
    expect(u.value).toBe(1);
    h.update(ctx(fx({ hemi: true }), sealed(true)));
    expect(u.value).toBe(0);
    h.update(ctx(fx({ hemi: true })));
    h.update(ctx(fx({ hemi: false })));
    expect(u.value).toBe(0);
  });
});

describe('Phase 1: the HDR step and the scaffold (truth tables)', () => {
  it('hdr is active only with grade on and the viewer outdoors', () => {
    for (const grade of [false, true]) for (const seal of [false, true]) {
      expect(hdrActive(ctx(fx({ grade }), sealed(seal))), `grade=${grade} sealed=${seal}`).toBe(grade && !seal);
    }
  });

  it('has no GLSL of its own', () => {
    const s = createHdrStep();
    expect(s.id).toBe(HDR_STEP_ID);
    expect(s.vertexSum ?? s.fragmentLight ?? s.vertexPars ?? s.fragmentPars ?? s.uniforms).toBeUndefined();
  });

  it('with both steps registered, updateScaffold sets (dwRawLight, dwCeiling) as the table says', () => {
    const reg = createRetailShaderRegistry();
    reg.add(createHemiStep().step);
    reg.add(createHdrStep());
    const rows: Array<[string, Partial<GfxEffects>, boolean, number, number]> = [
      ['nothing on', {}, false, 0, 1],
      ['hemi, outdoors', { hemi: true }, false, 1, 1],
      ['grade, outdoors', { grade: true }, false, 1, DW_LIGHT_CEILING_HDR],
      ['hemi + grade, outdoors', { hemi: true, grade: true }, false, 1, DW_LIGHT_CEILING_HDR],
      ['hemi, sealed', { hemi: true }, true, 0, 1],
      ['grade, sealed', { grade: true }, true, 0, 1],
      ['hemi + grade, sealed', { hemi: true, grade: true }, true, 0, 1],
      ['aniso only', { aniso: true }, false, 0, 1],
    ];
    for (const [name, patch, seal, raw, ceil] of rows) {
      reg.updateScaffold(ctx(fx(patch), sealed(seal)));
      expect([name, reg.scaffold.dwRawLight.value, reg.scaffold.dwCeiling.value]).toEqual([name, raw, ceil]);
    }
  });
});

describe('Phase 1: the grade stage', () => {
  it('is an HDR stage in the grade slot, on exactly when grade is on (sealed or not)', () => {
    const st = createGradeStage();
    expect(st.id).toBe(GRADE_STAGE_ID);
    expect(st.order).toBe(STAGE_ORDER.grade);
    expect(st.hdr).toBe(true);
    for (const grade of [false, true]) for (const seal of [false, true]) {
      expect(st.enabled(fx({ grade }), sealed(seal))).toBe(grade);
    }
  });

  it('carries no light-source restore of its own (the composite owns it) and keeps the owner look rulings', () => {
    const st = createGradeStage();
    expect(st.body).not.toMatch(/\bs0\b/); // restore = mix(c, min(s0, 1), wSrc); it lives in the seam
    expect(st.body).not.toContain('min( s0');
    expect(st.pars).toContain('x * ( dwGShoulder1( m ) / m )'); // hue-preserving shoulder: scale by the max channel
    expect(st.body).toContain('dwUv'); // the vignette runs inside the stage, so before the restore
    expect(GRADE_SATURATION).toBe(1.15);
  });

  it('names: every uniform is dwG-prefixed, and the stage composes into the composite once', () => {
    const st = createGradeStage();
    for (const n of Object.keys(st.uniforms!)) expect(n.startsWith('dwG'), n).toBe(true);
    const frag = compositeFragment([st]);
    expect(count(frag, 'if ( dwStage_grade > 0.5 )')).toBe(1);
    expect(count(frag, 'float dwGShoulder1(')).toBe(1);
    expect(count(frag, 'texelFetch( tColor, ivec2( gl_FragCoord.xy ), 0 )')).toBe(1);
    expect(balanced(frag)).toBe(true);
    // the composite's one restore, after the stage body
    expect(frag.indexOf('dwStage_grade > 0.5')).toBeLessThan(frag.indexOf('if ( wSrc > 0.0 ) c = mix( c, min( s0, vec3( 1.0 ) ), wSrc );'));
  });
});

// ---------------------------------------------------------------- install: the full Low frame

function fakeController(chosen: GfxPreset = 'classic'): GfxController {
  const effects = (p: GfxPreset): Readonly<GfxEffects> => (p === 'classic' ? NO_EFFECTS : presetEffects(p));
  let state: GfxState = { chosen, active: chosen, effects: effects(chosen), chosenEffects: effects(chosen) };
  const subs = new Set<(s: GfxState) => void>();
  const set = (s: GfxState) => { state = s; for (const f of [...subs]) f(state); };
  const idx = (p: GfxPreset) => GFX_PRESET_ORDER.indexOf(p);
  return {
    get: () => state,
    subscribe: (f) => { subs.add(f); return () => { subs.delete(f); }; },
    setPreset: (p) => set({ chosen: p, active: p, effects: effects(p), chosenEffects: effects(p) }),
    setEffects: (patch) => set({ ...state, effects: { ...state.effects, ...patch }, chosenEffects: { ...state.chosenEffects, ...patch } }),
    shed: () => { if (state.active === 'classic') return false; const p = GFX_PRESET_ORDER[idx(state.active) - 1]; set({ ...state, active: p, effects: effects(p) }); return true; },
    restore: () => false,
  };
}
function host(): GfxSceneHost & { scene: THREE.Scene } {
  return { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null };
}
function fakeRenderer() {
  const r = {
    info: { autoReset: true, render: { calls: 0, triangles: 0, points: 0, lines: 0, frame: 0 } },
    autoClear: true, toneMapping: THREE.NoToneMapping, target: null as THREE.WebGLRenderTarget | null,
    quad: null as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial> | null,
    getRenderTarget() { return this.target; },
    setRenderTarget(t: THREE.WebGLRenderTarget | null) { this.target = t; },
    clear() {},
    render(o: THREE.Object3D) { if (!(o as THREE.Scene).isScene) this.quad = o as never; },
    getDrawingBufferSize(v: THREE.Vector2) { return v.set(64, 32); },
  };
  return r;
}

describe('Phase 1: installed through the runtime', () => {
  it('registers hemi and hdr steps, the grade stage and one frame hook after the scaffold', () => {
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: fakeController('low'), setShaderExtension: () => {}, features: [installLook] });
    expect(inst.shader.ids).toEqual([HEMI_STEP_ID, HDR_STEP_ID]);
    expect(inst.shader.cacheKey()).toBe('gfx1:hemi.hdr');
    expect(inst.pipeline.stageIds).toEqual([GRADE_STAGE_ID]);
    expect(inst.pipeline.passIds).toEqual([]);
    expect(inst.pipeline.frameHookIds).toEqual(['scaffold', 'look']);
    expect(STEP_ORDER.hemi).toBeLessThan(STEP_ORDER.hdr);
    inst.uninstall();
  });

  it('a Low frame outdoors: raw light on, ceiling 1.3, dwHemi 1, grade stage on, HDR target with the restore on', () => {
    const h = host();
    const inst = installEnhancedGraphics({ sceneManager: h, controller: fakeController('low'), setShaderExtension: () => {}, features: [installLook] });
    const r = fakeRenderer();
    let target: THREE.WebGLRenderTarget | null = null;
    let drawn: number[] = [];
    // The scaffold values the GPU uses are the ones in force during the world draw (inert after it).
    h.frameHook!(r as unknown as THREE.WebGLRenderer, () => {
      target = r.target;
      drawn = [inst.shader.scaffold.dwRawLight.value, inst.shader.scaffold.dwCeiling.value];
    });
    expect(drawn).toEqual([1, DW_LIGHT_CEILING_HDR]);
    const u = r.quad!.material.uniforms;
    expect(u.dwStage_grade.value).toBe(1);
    expect(u.dwSourceRestore.value).toBe(1);
    expect((target as unknown as THREE.WebGLRenderTarget).texture.type).toBe(THREE.HalfFloatType);
    // the hemi uniform really reaches a compiled program
    setRetailShaderExtension(inst.shader.extension(), inst.shader.cacheKey());
    expect(compile('object').uniforms.dwHemi.value).toBe(1);
    inst.uninstall();
  });

  it('after a Low frame the scaffold is inert (raw light 0, ceiling 1): a retail-lit draw outside the world frame takes the retail line', () => {
    const h = host();
    const inst = installEnhancedGraphics({ sceneManager: h, controller: fakeController('low'), setShaderExtension: () => {}, features: [installLook] });
    const r = fakeRenderer();
    let drawn: number[] = [];
    h.frameHook!(r as unknown as THREE.WebGLRenderer, () => { drawn = [inst.shader.scaffold.dwRawLight.value, inst.shader.scaffold.dwCeiling.value]; });
    expect(drawn).toEqual([1, DW_LIGHT_CEILING_HDR]);
    expect([inst.shader.scaffold.dwRawLight.value, inst.shader.scaffold.dwCeiling.value]).toEqual([0, 1]);
    inst.uninstall();
  });

  it('a Low frame underground: no raw light, ceiling 1, dwHemi 0 (hemi is Classic there); grade still runs', () => {
    const h = host();
    const inst = installEnhancedGraphics({ sceneManager: h, controller: fakeController('low'), setShaderExtension: () => {}, features: [installLook], env: sealed(true) });
    const r = fakeRenderer();
    let drawn: number[] = [];
    h.frameHook!(r as unknown as THREE.WebGLRenderer, () => { drawn = [inst.shader.scaffold.dwRawLight.value, inst.shader.scaffold.dwCeiling.value]; });
    expect(drawn).toEqual([0, 1]);
    setRetailShaderExtension(inst.shader.extension(), inst.shader.cacheKey());
    expect(compile('envcell').uniforms.dwHemi.value).toBe(0);
    expect(r.quad!.material.uniforms.dwStage_grade.value).toBe(1);
    inst.uninstall();
  });

  it('an override turning grade off leaves hemi alone: no HDR ceiling, stage off', () => {
    const ctrl = fakeController('low');
    ctrl.setEffects({ grade: false });
    const h = host();
    const inst = installEnhancedGraphics({ sceneManager: h, controller: ctrl, setShaderExtension: () => {}, features: [installLook] });
    const r = fakeRenderer();
    let drawn: number[] = [];
    h.frameHook!(r as unknown as THREE.WebGLRenderer, () => {
      drawn = [inst.shader.scaffold.dwRawLight.value, inst.shader.scaffold.dwCeiling.value];
    });
    expect(drawn).toEqual([1, 1]);
    expect(r.quad?.material.uniforms.dwStage_grade?.value ?? 0).toBe(0);
    inst.uninstall();
  });

  it('uniform names are unique across the steps and the stage, and the registry and pipeline accept them together', () => {
    const names = [
      ...Object.keys(createHemiStep().step.uniforms!), ...Object.keys(createGradeStage().uniforms!),
    ];
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(/^dw[HG]/.test(n), n).toBe(true);
    const reg = createRetailShaderRegistry();
    reg.add(createHemiStep().step); reg.add(createHdrStep());
    const p = new GfxPipeline({ scene: () => new THREE.Scene(), camera: () => new THREE.PerspectiveCamera(), state: () => ({ chosen: 'low', active: 'low', effects: presetEffects('low'), chosenEffects: presetEffects('low') }) });
    expect(() => p.addCompositeStage(createGradeStage())).not.toThrow();
  });
});

// ---------------------------------------------------------------- aniso

function tex(prefs: TextureSamplerPrefs, kind: 'environment' | 'landscape' = 'environment'): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array(4 * 4 * 4), 4, 4, THREE.RGBAFormat);
  prefs.register(t, kind);
  return t;
}
const newPrefs = () => new TextureSamplerPrefs({ value: 0 });

describe('Phase 1: the anisotropy boost (TextureSamplerPrefs)', () => {
  it('while on, every registered texture takes the device maximum; off puts the Config page choice back', () => {
    const p = newPrefs();
    p.setMaxAnisotropy(16);
    p.set({ textureFiltering: TEXTURE_FILTERING.TRILINEAR });
    const a = tex(p), b = tex(p, 'landscape');
    expect([a.anisotropy, b.anisotropy]).toEqual([1, 1]);
    expect(p.setAnisotropyBoost(true)).toBe(true);
    expect([a.anisotropy, b.anisotropy]).toEqual([16, 16]);
    expect(p.setAnisotropyBoost(true)).toBe(false);
    expect(p.setAnisotropyBoost(false)).toBe(true);
    expect([a.anisotropy, b.anisotropy]).toEqual([1, 1]);
  });

  it('changes only tex.anisotropy: filters, mip setting and image stay; the texture is flagged for re-upload', () => {
    const p = newPrefs();
    p.setMaxAnisotropy(8);
    const t = tex(p);
    const before = { min: t.minFilter, mag: t.magFilter, mips: t.generateMipmaps, src: t.source, w: (t.image as { width: number }).width };
    const v = t.version;
    p.setAnisotropyBoost(true);
    expect(t.anisotropy).toBe(8);
    expect({ min: t.minFilter, mag: t.magFilter, mips: t.generateMipmaps, src: t.source, w: (t.image as { width: number }).width }).toEqual(before);
    expect(t.version).toBeGreaterThan(v);
  });

  it('a texture registered while the boost is on is boosted at once; a later device cap re-applies', () => {
    const p = newPrefs();
    p.setAnisotropyBoost(true);
    const t = tex(p);
    expect(t.anisotropy).toBe(1); // cap not known yet
    p.setMaxAnisotropy(16);
    expect(t.anisotropy).toBe(16);
    expect(tex(p).anisotropy).toBe(16);
  });

  it('never lowers: Anisotropic filtering already at the cap stays when the boost goes off', () => {
    const p = newPrefs();
    p.setMaxAnisotropy(16);
    p.set({ textureFiltering: TEXTURE_FILTERING.ANISOTROPIC });
    const t = tex(p);
    expect(t.anisotropy).toBe(16);
    p.setAnisotropyBoost(true);
    expect(t.anisotropy).toBe(16);
    p.setAnisotropyBoost(false);
    expect(t.anisotropy).toBe(16);
  });

  it('is a no-op under the fixed era rule, before or after the boost is set', () => {
    const p = newPrefs();
    p.setMaxAnisotropy(16);
    p.setSamplingRule('bilinearNoMips');
    const t = tex(p);
    const v = t.version;
    expect(p.setAnisotropyBoost(true)).toBe(false);
    expect(t.anisotropy).toBe(1);
    expect(t.version).toBe(v);
    // the other order: boost on, then the era rule arrives
    const q = newPrefs();
    q.setMaxAnisotropy(16);
    const u = tex(q);
    q.setAnisotropyBoost(true);
    expect(u.anisotropy).toBe(16);
    q.setSamplingRule('bilinearNoMips');
    expect(u.anisotropy).toBe(1);
    expect(u.generateMipmaps).toBe(false);
    q.setSamplingRule('prefs');
    expect(u.anisotropy).toBe(16); // the boost is still wanted once the rule lifts
  });

  it('the installer drives it through onEffects: on with Low, off on Classic, an aniso override, and on uninstall', () => {
    const calls: boolean[] = [];
    const ctrl = fakeController('classic');
    const inst = installEnhancedGraphics({
      sceneManager: host(), controller: ctrl, setShaderExtension: () => {},
      features: [createLookInstaller({ setAnisotropyBoost: (on: boolean) => { calls.push(on); return true; } })],
    });
    expect(calls).toEqual([]);
    ctrl.setPreset('low');
    expect(calls.at(-1)).toBe(true);
    ctrl.setEffects({ aniso: false });
    expect(calls.at(-1)).toBe(false);
    ctrl.setEffects({ aniso: true });
    expect(calls.at(-1)).toBe(true);
    ctrl.setPreset('classic');
    expect(calls.at(-1)).toBe(false);
    ctrl.setPreset('low');
    inst.uninstall();
    expect(calls.at(-1)).toBe(false);
  });

  it('the real singleton is boosted by Low and restored by uninstall', () => {
    const ctrl = fakeController('low');
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: ctrl, setShaderExtension: () => {}, features: [installLook] });
    expect(textureSamplerPrefs.anisotropyBoost).toBe(true);
    inst.uninstall();
    expect(textureSamplerPrefs.anisotropyBoost).toBe(false);
  });
});

// ---------------------------------------------------------------- expectation rows

describe('Phase 1: gfx-ab expectation rows', () => {
  const rows = LOOK_TABLE.rows;
  const find = (scene: string, b: string) => rows.find((r) => (r.scene === scene || r.scene === '*') && r.b === b);

  it('hemi: differs at noon, any at midnight, IDENTICAL underground (off there)', () => {
    expect(find('holtburg-noon', 'fx:hemi')?.expect).toBe('differs');
    expect(find('holtburg-midnight', 'fx:hemi')?.expect).toBe('any');
    expect(find('dungeon', 'fx:hemi')?.expect).toBe('identical');
  });
  it('grade differs in every scene; aniso differs at noon (low floor) and is any elsewhere; low differs everywhere', () => {
    for (const s of SCENES) {
      expect(find(s.name, 'fx:grade')?.expect, s.name).toBe('differs');
      expect(find(s.name, 'low')?.expect, s.name).toBe('differs');
    }
    const aniso = find('holtburg-noon', 'fx:aniso')!;
    expect(aniso.expect).toBe('differs');
    expect(aniso.minPctOver).toBeLessThan(find('holtburg-noon', 'fx:hemi')!.minPctOver!);
    expect(find('holtburg-midnight', 'fx:aniso')?.expect).toBe('any');
    expect(find('dungeon', 'fx:aniso')?.expect).toBe('any');
  });
  it('every row names a real scene and only this phase\'s variants; the table resolves into waveb', () => {
    const names = new Set(SCENES.map((s) => s.name));
    for (const r of rows) {
      if (r.scene !== '*') expect(names.has(r.scene), r.scene).toBe(true);
      expect(['fx:hemi', 'fx:grade', 'fx:aniso', 'low']).toContain(r.b);
      if (r.expect === 'differs') expect(r.minPctOver, `${r.scene} ${r.b}`).toBeGreaterThan(0);
    }
    expect(resolveExpect('waveb').rows.filter((r) => r.table === 'look')).toHaveLength(rows.length);
  });
});
