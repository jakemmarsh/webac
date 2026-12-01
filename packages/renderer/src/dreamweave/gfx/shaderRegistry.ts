/**
 * Enhanced Graphics (Wave B seam): the retail shader scaffold and the registry of shader steps.
 *
 * The registry's extension is the one RetailShaderExtension install.ts sets while Enhanced is on. It owns
 * the retail anchors, so no phase edits the retail lines:
 *
 * - Vertex: after the clamped front varying (`vAcLight = clamp( acSum, 0.0, 1.0 );`) one block computes
 *   the Enhanced vertex light into `vDwRaw`, clamped PER VERTEX to DW_CEIL as retail clamps `vAcLight`
 *   (D3D saturates the vertex colour before Gouraud interpolation). Interpolating the unclamped sum and
 *   clamping per pixel is not the same picture: a point light close to a model gives vertex sums far
 *   above 1, and each triangle then saturates over most of its area with a hard edge (GPU, 2026-12-01,
 *   gfx-ab `fx:raw` in the dungeon, max diff 157/255). With no step and DW_CEIL 1 the expression is
 *   retail's own, `clamp( acSum, 0.0, 1.0 )`. After the back varying (inside retail's own
 *   `#ifdef AC_BACK_LIGHT`) a second block computes `vDwRawBack` for the back normal. Each block declares
 *   `dwAmb` (the ambient term), `dwSum` (the retail sum for that side) and `dwN` (that side's view-space
 *   normal), then runs every step's `vertexSum` in order, so a step lights back faces exactly as it lights
 *   front faces.
 * - Fragment: RETAIL_LIGHT_LINE becomes a branch on `dwRawLight`. Above 0.5 it starts `dwL` from the raw
 *   varying, runs every step's `fragmentLight` and clamps to DW_CEIL (1.0 in cells, `dwCeiling` elsewhere).
 *   Otherwise it runs the retail line itself, character for character.
 *
 * Each frame `updateScaffold` sets `dwRawLight` to 1 when any step's `needsRawLight` says so and `dwCeiling`
 * to the largest `lightCeiling` (never below 1). With no step, or every step saying no, the uniforms keep
 * their defaults (SCAFFOLD_DEFAULTS: 0 and 1), so every retail program takes the retail line: an empty
 * registry renders exactly as Classic.
 *
 * Wave B toggles effects with uniforms only (`compile: 'always'`): a step is compiled into every Enhanced
 * program, and the cache key changes only when the registered set does.
 *
 * If an anchor is missing (a retail or three.js change), the extension leaves that program untouched.
 */
import type * as THREE from 'three';
import {
  GLSL_BACK_LIGHT, LIGHT_VARYING, LIGHT_VARYING_BACK, RETAIL_LIGHT_LINE,
  type RetailLightingKind, type RetailShaderExtension,
} from '../../models/RetailLighting.js';
import type { GfxFrameContext } from './GfxPipeline.js';
import { GFX_ID_PATTERN, SCAFFOLD_DEFAULTS } from './uniforms.js';

/** The kinds a step can apply to (the sky never takes Enhanced lighting). */
export type GfxStepKind = Exclude<RetailLightingKind, 'sky'>;

export interface RetailShaderStep {
  /** GFX_ID_PATTERN, unique; part of the cache key. */
  readonly id: string;
  /** STEP_ORDER (uniforms.ts); ties by registration order. */
  readonly order: number;
  readonly kinds: readonly GfxStepKind[];
  /** Wave B: compiled into every Enhanced program, toggled by uniforms only. */
  readonly compile: 'always';
  /** Uniforms the step's GLSL reads; names start with `dw`, unique across the registry. */
  readonly uniforms?: Readonly<Record<string, THREE.IUniform>>;
  /** File-scope vertex GLSL (uniform declarations, functions). */
  readonly vertexPars?: string;
  /** File-scope fragment GLSL. */
  readonly fragmentPars?: string;
  /** Vertex GLSL that may modify `dwSum`; reads `dwN`, `dwAmb`, `mvPosition`. Spliced once per side. */
  readonly vertexSum?: string;
  /** Fragment GLSL that may add to `dwL`; `normal` and `vViewPosition` are in scope. */
  readonly fragmentLight?: string;
  /** This frame the step needs the raw-light branch. Absent: never. */
  needsRawLight?(ctx: GfxFrameContext): boolean;
  /** This frame's light ceiling outside cells. Absent: 1. */
  lightCeiling?(ctx: GfxFrameContext): number;
}

export interface RetailShaderRegistry {
  /** Register a step. Throws on a bad or duplicate id, or a bad or duplicate uniform name. Returns its removal. */
  add(step: RetailShaderStep): () => void;
  /** Registered step ids in splice order. */
  readonly ids: readonly string[];
  /** The extension's cache key: 'gfx1', or 'gfx1:' + ids joined by '.'. */
  cacheKey(): string;
  /** The extension to install (one function for the registry's lifetime; it reads the steps at compile time). */
  extension(): RetailShaderExtension;
  /** Per frame (the pipeline's first frame hook): set the scaffold uniforms from the steps. */
  updateScaffold(ctx: GfxFrameContext): void;
  /** Put the scaffold uniforms back to SCAFFOLD_DEFAULTS (on the way back to Classic). */
  resetScaffold(): void;
  /**
   * Debug only (gfx-ab's `fx:raw` capture, through `__ac.gfxDebug`): take the raw-light branch every frame
   * whatever the steps say. With every step contributing nothing, the picture must still equal Classic.
   */
  debugForceRawLight: boolean;
  /** The scaffold's own uniforms, shared by every Enhanced retail program. */
  readonly scaffold: { readonly dwRawLight: THREE.IUniform<number>; readonly dwCeiling: THREE.IUniform<number> };
}

export const SCAFFOLD_CACHE_KEY = 'gfx1';

/** The vertex anchors: retail's clamped varyings (front, and back inside its #ifdef AC_BACK_LIGHT). */
export const VERTEX_FRONT_ANCHOR = `${LIGHT_VARYING} = clamp( acSum, 0.0, 1.0 );`;
export const VERTEX_BACK_ANCHOR = `${LIGHT_VARYING_BACK} = clamp( acSumBack, 0.0, 1.0 );`;
/** Where the scaffold's declarations go, in both stages: just before main. */
export const MAIN_ANCHOR = 'void main() {';

const RAW_VARYING = 'vDwRaw';
const RAW_VARYING_BACK = 'vDwRawBack';

const RETAIL_DECL = 'vec3 acLight = ';
if (!RETAIL_LIGHT_LINE.startsWith(RETAIL_DECL)) throw new Error('shaderRegistry: RETAIL_LIGHT_LINE no longer declares acLight');
/** The retail line as an assignment (its declaration moves above the branch): the Classic branch. */
export const RETAIL_LIGHT_ASSIGN = `acLight = ${RETAIL_LIGHT_LINE.slice(RETAIL_DECL.length)}`;

/** The cell kinds keep retail's clamp (cell point lights are Gouraud over big faces). */
export function ceilingFor(kind: GfxStepKind): string {
  return kind === 'envcell' || kind === 'cellobject' ? '1.0' : 'dwCeiling';
}

const marker = (id: string): string => `/* dw:${id} */`;

function vertexBlock(steps: readonly RetailShaderStep[], back: boolean): string {
  const code = steps.filter((s) => s.vertexSum).map((s) => `\t\t{ ${marker(s.id)}\n${s.vertexSum}\n\t\t}`).join('\n');
  return `
	{
		vec3 dwAmb = ambientLightColor * acAmbientScale;
		vec3 dwSum = ${back ? 'acSumBack' : 'acSum'};
		vec3 dwN = ${back ? '- acN' : 'acN'};
${code}
		${back ? RAW_VARYING_BACK : RAW_VARYING} = clamp( dwSum, 0.0, DW_CEIL );
	}`;
}

function vertexPars(steps: readonly RetailShaderStep[], kind: GfxStepKind): string {
  return `uniform float dwCeiling;
#define DW_CEIL ${ceilingFor(kind)}
varying vec3 ${RAW_VARYING};
#if ${GLSL_BACK_LIGHT}
	varying vec3 ${RAW_VARYING_BACK};
#endif
${steps.map((s) => s.vertexPars ?? '').join('\n')}
`;
}

function fragmentPars(steps: readonly RetailShaderStep[], kind: GfxStepKind): string {
  return `uniform float dwRawLight;
uniform float dwCeiling;
varying vec3 ${RAW_VARYING};
#if ${GLSL_BACK_LIGHT}
	varying vec3 ${RAW_VARYING_BACK};
	#define DW_VERTEX_RAW ( gl_FrontFacing ? ${RAW_VARYING} : ${RAW_VARYING_BACK} )
#else
	#define DW_VERTEX_RAW ${RAW_VARYING}
#endif
#define DW_CEIL ${ceilingFor(kind)}
${steps.map((s) => s.fragmentPars ?? '').join('\n')}
`;
}

function fragmentLight(steps: readonly RetailShaderStep[]): string {
  const code = steps.filter((s) => s.fragmentLight).map((s) => `\t\t{ ${marker(s.id)}\n${s.fragmentLight}\n\t\t}`).join('\n');
  return `vec3 acLight;
	if ( dwRawLight > 0.5 ) {
		vec3 dwL = DW_VERTEX_RAW;
${code}
		acLight = clamp( dwL + totalEmissiveRadiance, 0.0, DW_CEIL );
	} else {
		${RETAIL_LIGHT_ASSIGN}
	}`;
}

const once = (s: string, anchor: string): boolean => {
  const i = s.indexOf(anchor);
  return i >= 0 && s.indexOf(anchor, i + 1) < 0;
};

/** The first anchor that is not present exactly once, or null. */
function missingAnchor(vs: string, fs: string): string | null {
  if (!once(vs, VERTEX_FRONT_ANCHOR)) return `vertex: ${VERTEX_FRONT_ANCHOR}`;
  if (!once(vs, VERTEX_BACK_ANCHOR)) return `vertex: ${VERTEX_BACK_ANCHOR}`;
  if (!once(vs, MAIN_ANCHOR)) return `vertex: ${MAIN_ANCHOR}`;
  if (!once(fs, RETAIL_LIGHT_LINE)) return `fragment: ${RETAIL_LIGHT_LINE}`;
  if (!once(fs, MAIN_ANCHOR)) return `fragment: ${MAIN_ANCHOR}`;
  return null;
}

export function createRetailShaderRegistry(): RetailShaderRegistry {
  const steps: RetailShaderStep[] = [];
  const seq = new WeakMap<RetailShaderStep, number>();
  let registered = 0;
  /** Anchors already reported missing (one warning each per registry, and main.ts makes one). */
  const warnedAnchors = new Set<string>();
  const scaffold = {
    dwRawLight: { value: SCAFFOLD_DEFAULTS.dwRawLight as number },
    dwCeiling: { value: SCAFFOLD_DEFAULTS.dwCeiling as number },
  };

  const extension: RetailShaderExtension = (shader, kind) => {
    if (kind === 'sky') return;
    const vs = shader.vertexShader, fs = shader.fragmentShader;
    const missing = missingAnchor(vs, fs);
    if (missing) { // an anchor moved (or the program was already extended): stay retail
      if (!warnedAnchors.has(missing)) {
        warnedAnchors.add(missing);
        console.warn(`[gfx] retail shader anchor not found once, Enhanced lighting skipped: ${missing}`);
      }
      return;
    }
    const mine = steps.filter((s) => s.kinds.includes(kind));
    Object.assign(shader.uniforms, scaffold);
    for (const s of mine) Object.assign(shader.uniforms, s.uniforms);
    // Function replacers: step GLSL is inserted literally (a `$&` or `$1` in it is not a pattern).
    shader.vertexShader = vs
      .replace(MAIN_ANCHOR, () => `${vertexPars(mine, kind)}${MAIN_ANCHOR}`)
      .replace(VERTEX_FRONT_ANCHOR, () => `${VERTEX_FRONT_ANCHOR}${vertexBlock(mine, false)}`)
      .replace(VERTEX_BACK_ANCHOR, () => `${VERTEX_BACK_ANCHOR}${vertexBlock(mine, true)}`);
    shader.fragmentShader = fs
      .replace(MAIN_ANCHOR, () => `${fragmentPars(mine, kind)}${MAIN_ANCHOR}`)
      .replace(RETAIL_LIGHT_LINE, () => fragmentLight(mine));
  };

  const reg: RetailShaderRegistry = {
    add(step) {
      if (!GFX_ID_PATTERN.test(step.id)) throw new Error(`shaderRegistry: bad step id '${step.id}'`);
      if (steps.some((s) => s.id === step.id)) throw new Error(`shaderRegistry: duplicate step id '${step.id}'`);
      const taken = new Set<string>(Object.keys(scaffold));
      for (const s of steps) for (const n of Object.keys(s.uniforms ?? {})) taken.add(n);
      for (const n of Object.keys(step.uniforms ?? {})) {
        if (!n.startsWith('dw')) throw new Error(`shaderRegistry: step '${step.id}' uniform '${n}' must start with 'dw'`);
        if (taken.has(n)) throw new Error(`shaderRegistry: step '${step.id}' uniform '${n}' is already taken`);
      }
      seq.set(step, registered++);
      steps.push(step);
      steps.sort((a, b) => a.order - b.order || seq.get(a)! - seq.get(b)!);
      return () => { const i = steps.indexOf(step); if (i >= 0) steps.splice(i, 1); };
    },
    get ids() { return steps.map((s) => s.id); },
    cacheKey() { return steps.length ? `${SCAFFOLD_CACHE_KEY}:${steps.map((s) => s.id).join('.')}` : SCAFFOLD_CACHE_KEY; },
    extension() { return extension; },
    updateScaffold(ctx) {
      let raw = reg.debugForceRawLight;
      let ceiling: number = SCAFFOLD_DEFAULTS.dwCeiling;
      for (const s of steps) {
        if (s.needsRawLight?.(ctx)) raw = true;
        const c = s.lightCeiling?.(ctx);
        if (c !== undefined && c > ceiling) ceiling = c;
      }
      scaffold.dwRawLight.value = raw ? 1 : 0;
      scaffold.dwCeiling.value = ceiling;
    },
    resetScaffold() {
      scaffold.dwRawLight.value = SCAFFOLD_DEFAULTS.dwRawLight;
      scaffold.dwCeiling.value = SCAFFOLD_DEFAULTS.dwCeiling;
    },
    scaffold,
    debugForceRawLight: false,
  };
  return reg;
}
