/**
 * Enhanced Graphics Wave C seam: the Medium golden (gfx-wave-c-plan.md section 6, "Golden").
 *
 * `captureGfxGolden()` renders, by calling the shipped functions only (never reading source text):
 * - for every retail kind and point rule, the retail Lambert program as `applyRetailLighting` +
 *   onBeforeCompile hands it to three.js, with the Enhanced extension a Medium install sets (vertex,
 *   fragment, uniform names, program cache key);
 * - `patchLambertVertex` and `patchLambertFragment` for every kind and point rule (Classic's text).
 *
 * The fixture `tests/fixtures/gfx-wave-b-medium-golden.json` was written by this same function run against
 * e99b3b1 (Wave B, before any Wave C change), then re-captured once on purpose by the portal-glow fix (2026-12-01),
 * which changed only the fragment's raw-branch clamp (any luminous surface clamps at retail's 1.0: `dwCeilE`) and added the
 * `dwLumClassic` uniform; every vertex shader and every patchLambertVertex/Fragment text is still e99b3b1's.
 * verify-dreamweave-gfx-seam.ts compares a fresh capture with it, so Wave C cannot change what Low and Medium compile.
 * Write it with `stringifyGfxGolden` (ASCII only).
 *
 * `features` picks the phase installers; the default is Wave B's three (look, post, lights).
 */
import * as THREE from 'three';
import { installEnhancedGraphics, type GfxSceneHost } from '../../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxPreset, type GfxState } from '../../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import type { GfxFeatureInstaller } from '../../packages/renderer/src/dreamweave/gfx/runtime.js';
import { installLook } from '../../packages/renderer/src/dreamweave/gfx/look/index.js';
import { installPost } from '../../packages/renderer/src/dreamweave/gfx/post/index.js';
import { installLights } from '../../packages/renderer/src/dreamweave/gfx/lights/index.js';
import {
  applyRetailLighting, patchLambertFragment, patchLambertVertex, pointLightRule, setRetailShaderExtension,
  type PointLightRule, type RetailLightingKind, type RetailShaderExtension,
} from '../../packages/renderer/src/models/RetailLighting.js';

export const GOLDEN_KINDS: readonly RetailLightingKind[] = ['landscape', 'object', 'envcell', 'cellobject', 'sky'];
export const GOLDEN_POINT_RULES: readonly PointLightRule[] = ['d3d', 'software1999'];
export const WAVE_B_FEATURES: readonly GfxFeatureInstaller[] = [installLook, installPost, installLights];

export interface GfxGoldenProgram { vertexShader: string; fragmentShader: string; uniforms: string[]; cacheKey: string }

export interface GfxGolden {
  /** The registry cache key Medium installs. */
  extensionKey: string;
  /** `<kind>|<rule>` -> the Enhanced program at Medium. */
  medium: Record<string, GfxGoldenProgram>;
  /** `<kind>|<rule>` -> patchLambertVertex( lambert vertex, kind, rule ). */
  patchVertex: Record<string, string>;
  /** `<kind>` -> patchLambertFragment( lambert fragment, kind ). */
  patchFragment: Record<string, string>;
}

/** A controller fixed at one preset (chosenEffects included, for code that reads it; older code ignores it). */
function fixedController(p: GfxPreset): GfxController {
  const effects = p === 'classic' ? NO_EFFECTS : presetEffects(p);
  const state = { chosen: p, active: p, effects, chosenEffects: effects } as GfxState;
  return {
    get: () => state, subscribe: () => () => {}, setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false,
  };
}

function compileWith(kind: RetailLightingKind): GfxGoldenProgram {
  const mat = applyRetailLighting(new THREE.MeshLambertMaterial(), kind);
  const shader = {
    uniforms: {} as Record<string, THREE.IUniform>,
    vertexShader: THREE.ShaderLib.lambert.vertexShader,
    fragmentShader: THREE.ShaderLib.lambert.fragmentShader,
  };
  mat.onBeforeCompile(shader as never, null as never);
  return { vertexShader: shader.vertexShader, fragmentShader: shader.fragmentShader, uniforms: Object.keys(shader.uniforms).sort(), cacheKey: mat.customProgramCacheKey() };
}

/**
 * The fixture's text: JSON with every character above 0x7F written as a backslash-u escape, so the file is
 * pure ASCII (JSON.parse gives back the same strings; the GLSL itself keeps upstream's em dash comment).
 */
export function stringifyGfxGolden(g: GfxGolden): string {
  return `${JSON.stringify(g, null, 1).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}\n`;
}

export function captureGfxGolden(features: readonly GfxFeatureInstaller[] = WAVE_B_FEATURES, preset: GfxPreset = 'medium'): GfxGolden {
  const savedRule = pointLightRule.value;
  let ext: RetailShaderExtension | null = null;
  let key = '';
  const host: GfxSceneHost = { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null };
  const inst = installEnhancedGraphics({
    sceneManager: host, controller: fixedController(preset), features,
    setShaderExtension: (fn, k) => { ext = fn; key = k ?? ''; },
  });
  const out: GfxGolden = { extensionKey: key, medium: {}, patchVertex: {}, patchFragment: {} };
  try {
    if (!ext) throw new Error('captureGfxGolden: the install set no extension');
    setRetailShaderExtension(ext, key);
    for (const rule of GOLDEN_POINT_RULES) {
      pointLightRule.value = rule;
      for (const kind of GOLDEN_KINDS) {
        out.medium[`${kind}|${rule}`] = compileWith(kind);
        out.patchVertex[`${kind}|${rule}`] = patchLambertVertex(THREE.ShaderLib.lambert.vertexShader, kind, rule);
      }
    }
    for (const kind of GOLDEN_KINDS) out.patchFragment[kind] = patchLambertFragment(THREE.ShaderLib.lambert.fragmentShader, kind);
  } finally {
    pointLightRule.value = savedRule;
    setRetailShaderExtension(null);
    inst.uninstall();
  }
  return out;
}
