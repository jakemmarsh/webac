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
 *   varying, runs every step's `fragmentLight` and clamps to DW_CEIL (1.0 in cells, `dwCeiling` elsewhere),
 *   except that while `dwLumClassic` is 1 any luminous surface (emissive at least 0.001 in any channel: a flame, a
 *   portal swirl, lamp glass; emissive = the surface's luminosity) clamps at retail's 1.0. The test is binary on
 *   purpose: a ceiling blended by the emissive share left half-luminous layers between 1.0 and 1.15, and stacked,
 *   they landed under the composite's restore ramp (DW_SOURCE_RAMP), where nothing puts Classic back. So the HDR
 *   ceiling only lifts lit surfaces. Without it every stacked, blended layer of a portal or a flame came out up
 *   to 1.3x Classic and the layers summed far above 1 in the HalfFloat target (GPU, 2026-12-01, gfx-ab
 *   `--expect portal`, scene portal-orange-noon: 48% of the swirl's pixels brighter than Classic by more than
 *   16/255 on High with neither half of the fix, 9% with this clamp alone, 8% with the bloom cap too; the rest is
 *   the bloom's soft halo). Otherwise it runs the retail line itself, character for character.
 *
 * Each frame `updateScaffold` sets `dwRawLight` to 1 when any step's `needsRawLight` says so and `dwCeiling`
 * to the largest `lightCeiling` (never below 1). With no step, or every step saying no, the uniforms keep
 * their defaults (SCAFFOLD_DEFAULTS: 0 and 1), so every retail program takes the retail line: an empty
 * registry renders exactly as Classic.
 *
 * Wave B toggles effects with uniforms only (`compile: 'always'`): a step is compiled into every Enhanced
 * program. Wave C adds `compile: { effect }`: such a step is compiled only while the CHOSEN preset (plus
 * overrides) has that effect (`setCompiled`, called by install.ts with GfxState.chosenEffects), so Low and
 * Medium programs stay exactly Wave B's and a shed never recompiles. The cache key lists the compiled ids.
 *
 * Wave C's direct share (compiled only when a compiled step of the program's kind sets `usesDirect`, or
 * `debugForceDirect` is on; otherwise not one character of it is emitted):
 * - Vertex, each side's block, before the steps: `vec3 dwDirect = dwSum - dwAmb;` (the sun share in the
 *   outdoor kinds, the pool-light share in the cell kinds). After the steps the side's varying
 *   `vDwDirect{,Back}` = the part of the clamped raw light that the direct share supplies.
 * - Fragment, the raw branch: `dwPN` (the shading normal, with retail's side choice: DW_FACE_SIGN mirrors
 *   DW_VERTEX_RAW), `dwDirL` (starts as the interpolated share) and `dwShadow` (starts at 1) before the steps;
 *   after them, while `dwDirectOn` is above 0.5, `dwL += dwDirL * dwShadow - DW_VERTEX_DIRECT`, which is
 *   exactly zero when no step touched either.
 * - `dwDirectOn` is the OR of the compiled steps' `needsDirect` (or `debugForceDirect`), and implies raw light.
 *
 * A step's `vertexOnce` is spliced once, after the front block (never in the back block): it writes only its
 * own varyings.
 *
 * If an anchor is missing (a retail or three.js change), the extension leaves that program untouched.
 */
import type * as THREE from 'three';
import { NO_EFFECTS, type GfxEffects } from './contract.js';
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
  /**
   * 'always' (Wave B): compiled into every Enhanced program, toggled by uniforms only. `{ effect }` (Wave C):
   * compiled only while the chosen preset (plus overrides) has that effect (RetailShaderRegistry.setCompiled).
   */
  readonly compile: 'always' | { readonly effect: keyof GfxEffects };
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
  /**
   * Used INSTEAD of `fragmentLight` in a program where the direct share compiles (so `dwPN`, `dwDirL` and
   * `dwShadow` are in scope). Absent: `fragmentLight` everywhere. Lets a Wave B step read `dwPN` on High
   * while its Low and Medium text stays byte-identical.
   */
  readonly fragmentLightDirect?: string;
  /**
   * Vertex GLSL spliced ONCE, after the front block (never in the back block); writes only its own varyings.
   * `transformedNormal`, `mvPosition` and the front block's results (`vDwRaw`) are in scope.
   */
  readonly vertexOnce?: string;
  /**
   * The step reads or writes the direct share (`dwDirect` in the vertex blocks; `dwDirL`, `dwShadow` and
   * `dwPN` in the fragment). Static: it decides what compiles, never a per-frame state.
   */
  readonly usesDirect?: boolean;
  /** This frame the step needs the raw-light branch. Absent: never. */
  needsRawLight?(ctx: GfxFrameContext): boolean;
  /** This frame the step needs the direct share applied (`dwDirectOn`; implies raw light). Absent: never. */
  needsDirect?(ctx: GfxFrameContext): boolean;
  /** This frame's light ceiling outside cells. Absent: 1. */
  lightCeiling?(ctx: GfxFrameContext): number;
}

export interface RetailShaderRegistry {
  /** Register a step. Throws on a bad or duplicate id, or a bad or duplicate uniform name. Returns its removal. */
  add(step: RetailShaderStep): () => void;
  /** Registered step ids in splice order (compiled or not). */
  readonly ids: readonly string[];
  /** The ids compiled now (every 'always' step, and each `{ effect }` step whose effect is chosen), in splice order. */
  readonly compiledIds: readonly string[];
  /**
   * Which `{ effect }` steps compile: the chosen preset's effects plus overrides (GfxState.chosenEffects).
   * Starts at NO_EFFECTS. Changes only what the NEXT program compile reads; the caller re-keys when
   * `cacheKey()` changed.
   */
  setCompiled(chosen: Readonly<GfxEffects>): void;
  /**
   * The extension's cache key: 'gfx1', or 'gfx1:' + the COMPILED ids joined by '.'; '|direct' is appended
   * while `debugForceDirect` is on.
   */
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
  /**
   * Debug only (gfx-ab `fx:direct`): compile the direct share into every Enhanced program and turn it on
   * every frame (with raw light), with no step contributing. The picture must still equal Classic. Part of
   * the cache key: whoever sets it re-keys (install.ts's `forceDirect` does).
   */
  debugForceDirect: boolean;
  /**
   * Debug only (gfx-ab `+luminousClassicCeiling=0`, through `__ac.gfxDebug`): let luminous surfaces reach the
   * HDR ceiling like lit ones (`dwLumClassic` 0), the look before the portal-glow fix. Read by updateScaffold.
   */
  debugLuminousHdr: boolean;
  /** The scaffold's own uniforms, shared by every Enhanced retail program (`dwDirectOn` only where the share compiles). */
  readonly scaffold: {
    readonly dwRawLight: THREE.IUniform<number>;
    readonly dwCeiling: THREE.IUniform<number>;
    readonly dwDirectOn: THREE.IUniform<number>;
    readonly dwLumClassic: THREE.IUniform<number>;
  };
}

export const SCAFFOLD_CACHE_KEY = 'gfx1';

/** The vertex anchors: retail's clamped varyings (front, and back inside its #ifdef AC_BACK_LIGHT). */
export const VERTEX_FRONT_ANCHOR = `${LIGHT_VARYING} = clamp( acSum, 0.0, 1.0 );`;
export const VERTEX_BACK_ANCHOR = `${LIGHT_VARYING_BACK} = clamp( acSumBack, 0.0, 1.0 );`;
/** Where the scaffold's declarations go, in both stages: just before main. */
export const MAIN_ANCHOR = 'void main() {';

const RAW_VARYING = 'vDwRaw';
const RAW_VARYING_BACK = 'vDwRawBack';
const DIRECT_VARYING = 'vDwDirect';
const DIRECT_VARYING_BACK = 'vDwDirectBack';

const RETAIL_DECL = 'vec3 acLight = ';
if (!RETAIL_LIGHT_LINE.startsWith(RETAIL_DECL)) throw new Error('shaderRegistry: RETAIL_LIGHT_LINE no longer declares acLight');
/** The retail line as an assignment (its declaration moves above the branch): the Classic branch. */
export const RETAIL_LIGHT_ASSIGN = `acLight = ${RETAIL_LIGHT_LINE.slice(RETAIL_DECL.length)}`;

/** The cell kinds keep retail's clamp (cell point lights are Gouraud over big faces). */
export function ceilingFor(kind: GfxStepKind): string {
  return kind === 'envcell' || kind === 'cellobject' ? '1.0' : 'dwCeiling';
}

const marker = (id: string): string => `/* dw:${id} */`;

function vertexBlock(steps: readonly RetailShaderStep[], back: boolean, direct: boolean): string {
  const code = steps.filter((s) => s.vertexSum).map((s) => `\t\t{ ${marker(s.id)}\n${s.vertexSum}\n\t\t}`).join('\n');
  // The direct share's lines are absent (not one character) unless `direct`: the Wave B text is unchanged.
  const directDecl = direct ? '\n\t\tvec3 dwDirect = dwSum - dwAmb;' : '';
  const directWrite = direct
    ? `\n\t\t${back ? DIRECT_VARYING_BACK : DIRECT_VARYING} = clamp( dwSum, 0.0, DW_CEIL ) - clamp( dwSum - dwDirect, 0.0, DW_CEIL );`
    : '';
  return `
	{
		vec3 dwAmb = ambientLightColor * acAmbientScale;
		vec3 dwSum = ${back ? 'acSumBack' : 'acSum'};
		vec3 dwN = ${back ? '- acN' : 'acN'};${directDecl}
${code}
		${back ? RAW_VARYING_BACK : RAW_VARYING} = clamp( dwSum, 0.0, DW_CEIL );${directWrite}
	}`;
}

/** Each step's `vertexOnce`, spliced once after the front block ('' with none). */
function vertexOnceBlock(steps: readonly RetailShaderStep[]): string {
  return steps.filter((s) => s.vertexOnce).map((s) => `\n\t{ ${marker(s.id)}\n${s.vertexOnce}\n\t}`).join('');
}

function vertexPars(steps: readonly RetailShaderStep[], kind: GfxStepKind, direct: boolean): string {
  const directPars = direct ? `varying vec3 ${DIRECT_VARYING};
#if ${GLSL_BACK_LIGHT}
	varying vec3 ${DIRECT_VARYING_BACK};
#endif
` : '';
  return `uniform float dwCeiling;
#define DW_CEIL ${ceilingFor(kind)}
varying vec3 ${RAW_VARYING};
#if ${GLSL_BACK_LIGHT}
	varying vec3 ${RAW_VARYING_BACK};
#endif
${directPars}${steps.map((s) => s.vertexPars ?? '').join('\n')}
`;
}

function fragmentPars(steps: readonly RetailShaderStep[], kind: GfxStepKind, direct: boolean): string {
  return `uniform float dwRawLight;
uniform float dwCeiling;
uniform float dwLumClassic;
varying vec3 ${RAW_VARYING};
#if ${GLSL_BACK_LIGHT}
	varying vec3 ${RAW_VARYING_BACK};
	#define DW_VERTEX_RAW ( gl_FrontFacing ? ${RAW_VARYING} : ${RAW_VARYING_BACK} )
#else
	#define DW_VERTEX_RAW ${RAW_VARYING}
#endif
#define DW_CEIL ${ceilingFor(kind)}
${direct ? fragmentDirectPars() : ''}${steps.map((s) => s.fragmentPars ?? '').join('\n')}
`;
}

/**
 * The direct share's fragment declarations. DW_FACE_SIGN mirrors DW_VERTEX_RAW's side choice: three's
 * fragment `normal` flips on every back face of a DOUBLE_SIDED material, which matches retail where the
 * back copy is lit for -N (GLSL_BACK_LIGHT), but not where retail keeps the front normal's light on back
 * faces (the landscape, AC_CULL_NONE): there the sign undoes three's flip. Flat shading derives `normal`
 * from screen derivatives and never flips.
 */
function fragmentDirectPars(): string {
  return `uniform float dwDirectOn;
varying vec3 ${DIRECT_VARYING};
#if ${GLSL_BACK_LIGHT}
	varying vec3 ${DIRECT_VARYING_BACK};
	#define DW_VERTEX_DIRECT ( gl_FrontFacing ? ${DIRECT_VARYING} : ${DIRECT_VARYING_BACK} )
#else
	#define DW_VERTEX_DIRECT ${DIRECT_VARYING}
#endif
#if defined( DOUBLE_SIDED ) && !defined( FLAT_SHADED ) && !${GLSL_BACK_LIGHT}
	#define DW_FACE_SIGN ( gl_FrontFacing ? 1.0 : - 1.0 )
#else
	#define DW_FACE_SIGN 1.0
#endif
`;
}

function fragmentLight(steps: readonly RetailShaderStep[], direct: boolean): string {
  const glsl = (s: RetailShaderStep): string | undefined => (direct && s.fragmentLightDirect !== undefined ? s.fragmentLightDirect : s.fragmentLight);
  const code = steps.filter((s) => glsl(s)).map((s) => `\t\t{ ${marker(s.id)}\n${glsl(s)}\n\t\t}`).join('\n');
  const directDecl = direct ? `
		vec3 dwPN = normalize( normal ) * DW_FACE_SIGN;
		vec3 dwDirL = DW_VERTEX_DIRECT;
		float dwShadow = 1.0;` : '';
  const directApply = direct ? `
		if ( dwDirectOn > 0.5 ) dwL += dwDirL * dwShadow - DW_VERTEX_DIRECT;` : '';
  return `vec3 acLight;
	if ( dwRawLight > 0.5 ) {
		vec3 dwL = DW_VERTEX_RAW;${directDecl}
${code}${directApply}
		float dwCeilE = mix( DW_CEIL, 1.0, dwLumClassic * step( 0.001, max( max( totalEmissiveRadiance.r, totalEmissiveRadiance.g ), totalEmissiveRadiance.b ) ) );
		acLight = clamp( dwL + totalEmissiveRadiance, 0.0, dwCeilE );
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
    dwDirectOn: { value: SCAFFOLD_DEFAULTS.dwDirectOn as number },
    dwLumClassic: { value: SCAFFOLD_DEFAULTS.dwLumClassic as number },
  };
  /** What the `{ effect }` steps compile by (setCompiled). */
  let chosen: Readonly<GfxEffects> = NO_EFFECTS;
  const isCompiled = (s: RetailShaderStep): boolean => s.compile === 'always' || chosen[s.compile.effect] === true;
  /** The compiled steps in splice order, rebuilt only by add, remove and setCompiled (updateScaffold runs per frame). */
  let compiledCache: readonly RetailShaderStep[] | null = null;
  const compiled = (): readonly RetailShaderStep[] => (compiledCache ??= steps.filter(isCompiled));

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
    const mine = compiled().filter((s) => s.kinds.includes(kind));
    const direct = reg.debugForceDirect || mine.some((s) => s.usesDirect === true);
    shader.uniforms.dwRawLight = scaffold.dwRawLight;
    shader.uniforms.dwCeiling = scaffold.dwCeiling;
    shader.uniforms.dwLumClassic = scaffold.dwLumClassic;
    if (direct) shader.uniforms.dwDirectOn = scaffold.dwDirectOn;
    for (const s of mine) Object.assign(shader.uniforms, s.uniforms);
    // Function replacers: step GLSL is inserted literally (a `$&` or `$1` in it is not a pattern).
    shader.vertexShader = vs
      .replace(MAIN_ANCHOR, () => `${vertexPars(mine, kind, direct)}${MAIN_ANCHOR}`)
      .replace(VERTEX_FRONT_ANCHOR, () => `${VERTEX_FRONT_ANCHOR}${vertexBlock(mine, false, direct)}${vertexOnceBlock(mine)}`)
      .replace(VERTEX_BACK_ANCHOR, () => `${VERTEX_BACK_ANCHOR}${vertexBlock(mine, true, direct)}`);
    shader.fragmentShader = fs
      .replace(MAIN_ANCHOR, () => `${fragmentPars(mine, kind, direct)}${MAIN_ANCHOR}`)
      .replace(RETAIL_LIGHT_LINE, () => fragmentLight(mine, direct));
  };

  const reg: RetailShaderRegistry = {
    add(step) {
      if (!GFX_ID_PATTERN.test(step.id)) throw new Error(`shaderRegistry: bad step id '${step.id}'`);
      if (steps.some((s) => s.id === step.id)) throw new Error(`shaderRegistry: duplicate step id '${step.id}'`);
      if (step.compile !== 'always' && !(typeof step.compile === 'object' && step.compile !== null && Object.hasOwn(NO_EFFECTS, step.compile.effect))) {
        throw new Error(`shaderRegistry: step '${step.id}' compile must be 'always' or { effect } naming a GfxEffects key`);
      }
      if (step.needsDirect && !step.usesDirect) {
        // needsDirect turns on a share this step never compiled: it would never apply. Say so at registration.
        throw new Error(`shaderRegistry: step '${step.id}' has needsDirect without usesDirect`);
      }
      const taken = new Set<string>(Object.keys(scaffold));
      for (const s of steps) for (const n of Object.keys(s.uniforms ?? {})) taken.add(n);
      for (const n of Object.keys(step.uniforms ?? {})) {
        if (!n.startsWith('dw')) throw new Error(`shaderRegistry: step '${step.id}' uniform '${n}' must start with 'dw'`);
        if (taken.has(n)) throw new Error(`shaderRegistry: step '${step.id}' uniform '${n}' is already taken`);
      }
      seq.set(step, registered++);
      steps.push(step);
      steps.sort((a, b) => a.order - b.order || seq.get(a)! - seq.get(b)!);
      compiledCache = null;
      return () => { const i = steps.indexOf(step); if (i >= 0) { steps.splice(i, 1); compiledCache = null; } };
    },
    get ids() { return steps.map((s) => s.id); },
    get compiledIds() { return compiled().map((s) => s.id); },
    setCompiled(effects) { chosen = Object.freeze({ ...effects }); compiledCache = null; },
    cacheKey() {
      const ids = compiled().map((s) => s.id);
      const base = ids.length ? `${SCAFFOLD_CACHE_KEY}:${ids.join('.')}` : SCAFFOLD_CACHE_KEY;
      return reg.debugForceDirect ? `${base}|direct` : base;
    },
    extension() { return extension; },
    updateScaffold(ctx) {
      let raw = reg.debugForceRawLight;
      let direct = reg.debugForceDirect;
      let ceiling: number = SCAFFOLD_DEFAULTS.dwCeiling;
      for (const s of compiled()) {
        if (s.needsRawLight?.(ctx)) raw = true;
        if (s.needsDirect?.(ctx)) direct = true; // add() refuses needsDirect without usesDirect
        const c = s.lightCeiling?.(ctx);
        if (c !== undefined && c > ceiling) ceiling = c;
      }
      scaffold.dwRawLight.value = raw || direct ? 1 : 0;
      scaffold.dwDirectOn.value = direct ? 1 : 0;
      scaffold.dwCeiling.value = ceiling;
      scaffold.dwLumClassic.value = reg.debugLuminousHdr ? 0 : SCAFFOLD_DEFAULTS.dwLumClassic;
    },
    resetScaffold() {
      scaffold.dwRawLight.value = SCAFFOLD_DEFAULTS.dwRawLight;
      scaffold.dwCeiling.value = SCAFFOLD_DEFAULTS.dwCeiling;
      scaffold.dwDirectOn.value = SCAFFOLD_DEFAULTS.dwDirectOn;
      scaffold.dwLumClassic.value = SCAFFOLD_DEFAULTS.dwLumClassic;
    },
    scaffold,
    debugForceRawLight: false,
    debugForceDirect: false,
    debugLuminousHdr: false,
  };
  return reg;
}
