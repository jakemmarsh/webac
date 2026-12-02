/**
 * Enhanced Graphics Phase 5 (dreamweave/gfx/smooth): per-pixel lighting on High, with the dungeon pool lights per
 * pixel (P-b) and no crease smoothing (the owner's gate verdict). Every assertion calls the shipped functions
 * (captureGfxGolden compiles each kind and point rule through applyRetailLighting and the installed extension);
 * no source text is read.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as THREE from 'three';
import { captureGfxGolden, type GfxGolden } from './_harness/gfxGolden.ts';
import { GFX_FEATURES, installEnhancedGraphics, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxEffects, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxFrameContext } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import {
  createSmoothStep, installSmooth, SMOOTH_FRAGMENT, SMOOTH_FRAGMENT_PARS, SMOOTH_KINDS, SMOOTH_STEP_ID,
} from '../packages/renderer/src/dreamweave/gfx/smooth/index.js';
import { applyRetailLighting, pointLightRule, setRetailShaderExtension } from '../packages/renderer/src/models/RetailLighting.js';
import { createRetailShaderRegistry } from '../packages/renderer/src/dreamweave/gfx/shaderRegistry.js';
import { STEP_ORDER } from '../packages/renderer/src/dreamweave/gfx/uniforms.js';
import { SMOOTH_TABLE } from '../tools/lib/gfx-ab-expect/smooth.ts';

const GOLDEN = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'gfx-wave-b-medium-golden.json'), 'utf8')) as GfxGolden;
const marker = '/* dw:smooth */';

function controller(p: GfxPreset, patch: Partial<GfxEffects> = {}): GfxController {
  const base = p === 'classic' ? NO_EFFECTS : presetEffects(p);
  const effects = { ...base, ...patch };
  const state = { chosen: p, active: p, effects, chosenEffects: effects } as GfxState;
  return { get: () => state, subscribe: () => () => {}, setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false };
}
const host = (): GfxSceneHost => ({ scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null });
const ctx = (effects: Readonly<GfxEffects>): GfxFrameContext => ({
  renderer: {} as THREE.WebGLRenderer, scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), effects, env: NULL_ENV, frame: 1,
});

/** A small GLSL preprocessor (#if/#ifdef/#ifndef/#elif/#else/#endif, #define/#undef, defined()): the live lines and final defines. */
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
    if ((m = t.match(/^#\s*(ifdef|ifndef)\s+(\w+)/))) { const d = defs.has(m[2]); const c = live() && (m[1] === 'ifdef' ? d : !d); frames.push({ cond: c, taken: c }); }
    else if ((m = t.match(/^#\s*if\s+(.*)$/))) { const c = live() ? evalCond(m[1]) : false; frames.push({ cond: c, taken: c }); }
    else if ((m = t.match(/^#\s*elif\s+(.*)$/))) { const f = frames.at(-1)!; if (f.taken) f.cond = false; else { f.cond = evalCond(m[1]); f.taken = f.cond; } }
    else if (/^#\s*else\b/.test(t)) { const f = frames.at(-1)!; f.cond = !f.taken; f.taken = true; }
    else if (/^#\s*endif\b/.test(t)) frames.pop();
    else if (!live()) continue;
    else if ((m = t.match(/^#\s*define\s+(\w+)(?:\s+(.*))?$/))) defs.set(m[1], (m[2] ?? '').trim());
    else if ((m = t.match(/^#\s*undef\s+(\w+)/))) defs.delete(m[1]);
    else lines.push(raw);
  }
  return { lines, defs };
}

/** The body of a GLSL function from the live lines (from its declaration to the closing brace at its indent). */
function fnBody(lines: string[], name: string): string {
  const i = lines.findIndex((l) => l.includes(`vec3 ${name}(`));
  if (i < 0) return '';
  const j = lines.findIndex((l, k) => k > i && /^\t}\s*$/.test(l));
  return lines.slice(i, j + 1).join('\n');
}

const HIGH = captureGfxGolden(GFX_FEATURES, 'high');

describe('Phase 5: the step', () => {
  it('one step, id smooth, at STEP_ORDER.smooth, compiled under the smoothing effect, using the direct share, on every kind but cellobject', () => {
    const { step } = createSmoothStep();
    expect([step.id, step.order, step.compile, step.usesDirect, [...step.kinds]]).toEqual([SMOOTH_STEP_ID, STEP_ORDER.smooth, { effect: 'smoothing' }, true, ['landscape', 'object', 'envcell']]);
    expect(SMOOTH_KINDS).not.toContain('cellobject');
    expect(step.needsDirect!(ctx({ ...NO_EFFECTS, smoothing: true }))).toBe(true);
    expect(step.needsDirect!(ctx(presetEffects('medium')))).toBe(false);
  });

  it('installs one step and one frame hook', () => {
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: controller('high'), setShaderExtension: () => {}, features: [installSmooth] });
    expect([inst.shader.ids, inst.pipeline.frameHookIds]).toEqual([['smooth'], ['scaffold', 'smooth']]);
    inst.uninstall();
  });
});

describe('Phase 5: the dwPxOn gate (review F2) and where the uniforms are set (F6a)', () => {
  it('every dwDirL write is inside the dwPxOn gate, so with the gate down dwDirL keeps the vertex share', () => {
    const body = SMOOTH_FRAGMENT.trim();
    expect(body.startsWith('if ( dwPxOn > 0.5 ) {')).toBe(true);
    expect(body.endsWith('}')).toBe(true);
    const inner = body.slice('if ( dwPxOn > 0.5 ) {'.length, -1);
    expect(inner.split('{').length).toBe(inner.split('}').length); // the gate closes at the very end
    expect(SMOOTH_FRAGMENT_PARS.split('\n')[0]).toBe('uniform float dwPxOn;'); // declared in every kind
  });

  it('dwPxOn follows effects.smoothing (shadows alone, or a shed to Medium, keeps it 0) and both uniforms reset after the frame', () => {
    const saved = pointLightRule.value;
    try {
      const s = createSmoothStep();
      const on = s.step.uniforms!.dwPxOn, r99 = s.step.uniforms!.dwPx1999;
      pointLightRule.value = 'software1999';
      expect(s.step.needsDirect!(ctx({ ...NO_EFFECTS, smoothing: true }))).toBe(true);
      expect([on.value, r99.value]).toEqual([1, 1]);
      expect(s.step.needsDirect!(ctx({ ...NO_EFFECTS, shadows: true }))).toBe(false);
      expect(on.value).toBe(0);
      expect(s.step.needsDirect!(ctx(presetEffects('medium')))).toBe(false);
      expect(on.value).toBe(0);
      s.step.needsDirect!(ctx(presetEffects('high')));
      s.reset();
      expect([on.value, r99.value]).toEqual([0, 0]);
    } finally { pointLightRule.value = saved; }
  });

  it('the scaffold hook sets them (it runs first), so a phase hook that throws in before cannot leave them stale', () => {
    const saved = pointLightRule.value;
    const reg = createRetailShaderRegistry();
    const thrower = (rt: Parameters<typeof installSmooth>[0]) => { rt.pipeline.addFrameHook({ id: 'boom', before: () => { throw new Error('boom'); } }); };
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: controller('high'), setShaderExtension: () => {}, registry: reg, features: [thrower, installSmooth] });
    try {
      setRetailShaderExtension(reg.extension(), reg.cacheKey());
      const mat = applyRetailLighting(new THREE.MeshLambertMaterial(), 'envcell');
      const shader = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader: THREE.ShaderLib.lambert.vertexShader, fragmentShader: THREE.ShaderLib.lambert.fragmentShader };
      mat.onBeforeCompile(shader as never, null as never);
      pointLightRule.value = 'software1999';
      // Only the scaffold's before runs (as when 'boom' throws right after it): the step's uniforms are already set.
      reg.updateScaffold(ctx(presetEffects('high')));
      expect([shader.uniforms.dwPxOn.value, shader.uniforms.dwPx1999.value, reg.scaffold.dwDirectOn.value]).toEqual([1, 1, 1]);
      reg.updateScaffold(ctx(presetEffects('medium'))); // a shed: the program keeps the step, the gate drops
      expect([shader.uniforms.dwPxOn.value, reg.scaffold.dwDirectOn.value]).toEqual([0, 0]);
    } finally {
      pointLightRule.value = saved;
      setRetailShaderExtension(null);
      inst.uninstall();
    }
  });
});

describe('Phase 5: what compiles', () => {
  it('Medium is still the Wave B golden with every feature installed (the step does not compile)', () => {
    const got = captureGfxGolden(GFX_FEATURES, 'medium');
    expect(got.extensionKey).toBe(GOLDEN.extensionKey);
    for (const k of Object.keys(GOLDEN.medium)) {
      expect([k, got.medium[k].vertexShader === GOLDEN.medium[k].vertexShader, got.medium[k].fragmentShader === GOLDEN.medium[k].fragmentShader, got.medium[k].cacheKey]).toEqual([k, true, true, GOLDEN.medium[k].cacheKey]);
    }
  });

  it('High compiles the step (the key lists smooth); Medium with smoothing chosen as an override compiles it too', () => {
    expect(HIGH.extensionKey).toContain('smooth');
    expect(captureGfxGolden(GFX_FEATURES, 'medium').extensionKey).not.toContain('smooth');
    const reg = installEnhancedGraphics({ sceneManager: host(), controller: controller('medium', { smoothing: true }), setShaderExtension: () => {} });
    expect(reg.shader.compiledIds).toContain('smooth');
    reg.uninstall();
  });

  it('on High the step is in landscape, object and envcell programs, and cellobject is exactly Medium (Gouraud)', () => {
    for (const rule of ['d3d', 'software1999']) {
      for (const kind of ['landscape', 'object', 'envcell']) expect([kind, rule, HIGH.medium[`${kind}|${rule}`].fragmentShader.includes(marker)]).toEqual([kind, rule, true]);
      const cell = HIGH.medium[`cellobject|${rule}`], med = GOLDEN.medium[`cellobject|${rule}`];
      expect([rule, cell.fragmentShader.includes(marker), cell.vertexShader === med.vertexShader, cell.fragmentShader === med.fragmentShader]).toEqual([rule, false, true, true]);
    }
  });
});

describe('Phase 5: the per-pixel terms', () => {
  it('dwPN is the retail normal: the step never assigns dwPN and adds no varying; the seam declares it from three\'s interpolated normal', () => {
    const { step } = createSmoothStep();
    expect([step.vertexOnce, step.vertexPars, step.vertexSum]).toEqual([undefined, undefined, undefined]);
    expect(/\bdwPN\s*=[^=]/.test(SMOOTH_FRAGMENT + SMOOTH_FRAGMENT_PARS)).toBe(false);
    const fs = HIGH.medium['object|d3d'].fragmentShader;
    expect(fs).toContain('vec3 dwPN = normalize( normal ) * DW_FACE_SIGN;');
    const vsHigh = HIGH.medium['object|d3d'].vertexShader.match(/^\s*varying\s+\w+\s+\w+/gm) ?? [];
    const vsMed = GOLDEN.medium['object|d3d'].vertexShader.match(/^\s*varying\s+\w+\s+\w+/gm) ?? [];
    // High adds only the seam's direct-share varyings over Medium, nothing of Phase 5's own.
    expect(vsHigh.map((v) => v.trim()).filter((v) => !vsMed.map((m) => m.trim()).includes(v))).toEqual(['varying vec3 vDwDirect', 'varying vec3 vDwDirectBack']);
  });

  it('object: the sun per pixel on dwPN; envcell: the pool per pixel at - vViewPosition; neither path in the other kind', () => {
    const base = { NUM_DIR_LIGHTS: '1', NUM_POINT_LIGHTS: '2' };
    const obj = preprocess(HIGH.medium['object|d3d'].fragmentShader, base).lines.join('\n');
    expect(obj).toContain('dwDirL += directionalLights[ i ].color * saturate( dot( dwPN, directionalLights[ i ].direction ) );');
    expect(obj).not.toContain('dwPxPointD3d( pointLights[ i ]');
    const cell = preprocess(HIGH.medium['envcell|d3d'].fragmentShader, base).lines.join('\n');
    expect(cell).toContain('dwDirL += dwPxPointD3d( pointLights[ i ], - vViewPosition, dwPN );');
    expect(cell).toContain('dwDirL += dwPxPoint99( pointLights[ i ], - vViewPosition, dwPN );');
    expect(cell).not.toContain('directionalLights[ i ].direction');
  });

  it('the lights step reads the same dwPN, after this step', () => {
    const fs = HIGH.medium['object|d3d'].fragmentShader;
    expect(fs).toContain('vec3 dwLN = dwPN;');
    expect(fs.indexOf(marker)).toBeGreaterThan(0);
    expect(fs.indexOf(marker)).toBeLessThan(fs.indexOf('/* dw:lights */'));
  });
});

describe('Phase 5: the 1999 point rule', () => {
  it('the fragment carries the retail term compiled both ways: dwPxPoint99 with AC_POINT_1999, dwPxPointD3d without, and leaves no define behind', () => {
    const { lines, defs } = preprocess(HIGH.medium['envcell|software1999'].fragmentShader, { NUM_DIR_LIGHTS: '0', NUM_POINT_LIGHTS: '1' });
    const p99 = fnBody(lines, 'dwPxPoint99'), d3d = fnBody(lines, 'dwPxPointD3d');
    expect(p99).toContain('float f99 =');
    expect(d3d).not.toContain('float f99 =');
    expect(d3d).toContain('calc_point_light');
    expect(defs.has('AC_POINT_1999')).toBe(false);
  });

  it('dwPx1999 follows pointLightRule every frame and goes back to 0 after it', () => {
    const saved = pointLightRule.value;
    try {
      const s = createSmoothStep();
      const u = s.step.uniforms!.dwPx1999;
      const fx = { effects: presetEffects('high') };
      pointLightRule.value = 'software1999'; s.update(fx);
      expect(u.value).toBe(1);
      pointLightRule.value = 'd3d'; s.update(fx);
      expect(u.value).toBe(0);
      pointLightRule.value = 'software1999'; s.update(fx); s.reset();
      expect(u.value).toBe(0);
    } finally { pointLightRule.value = saved; }
  });
});

describe('Phase 5: gfx-ab rows', () => {
  it('noon and the dungeon must differ from Classic, midnight is reported only, and Medium vs High differs in the dungeon', () => {
    const rows = SMOOTH_TABLE.rows.map((r) => [r.scene, r.a ?? 'classic', r.b, r.expect]);
    expect(rows).toEqual([
      ['holtburg-noon', 'classic', 'fx:smoothing', 'differs'],
      ['holtburg-midnight', 'classic', 'fx:smoothing', 'any'],
      ['dungeon', 'classic', 'fx:smoothing', 'differs'],
      ['dungeon', 'medium', 'high', 'differs'],
    ]);
    for (const r of SMOOTH_TABLE.rows) if (r.expect === 'differs') expect(r.minPctOver).toBeGreaterThan(0);
  });
});
