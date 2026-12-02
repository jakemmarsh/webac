/**
 * Enhanced Graphics Phase 5: per-pixel lighting (gfx-wave-c-plan.md 3.2, as the owner's gate verdict trimmed it:
 * per-pixel lighting only, with the dungeon pool lights per pixel (P-b), and no crease smoothing). High only,
 * `compile: { effect: 'smoothing' }`, so Low and Medium programs are exactly Wave B's.
 *
 * The step replaces the seam's direct share (`dwDirL`, the part of the vertex light the sun or the pool supplies)
 * with the same retail term evaluated per pixel on the shading normal `dwPN`:
 * - landscape and object: the retail sun term, `color * saturate( dot( N, L ) )` over `directionalLights[]`
 *   (AC_SUN_DIFFUSE is 1.0 outside the sky, which never takes a step);
 * - envcell: the retail pool term `acPointLight` (RetailLighting's exported GLSL) over `pointLights[]`, at the
 *   fragment's view-space position `- vViewPosition` (the vertex stage uses `mvPosition`, the same space);
 * - cellobject stays Gouraud: its pool lights pass the per-part sphere gate (`acPartLit`), which needs
 *   `modelViewMatrix` and the part sphere, neither of which the fragment stage has.
 *
 * The normal is the retail one: the seam's `dwPN` is already `normalize( normal ) * DW_FACE_SIGN`, three's own
 * interpolated retail normal (instance matrix, normalMatrix and FLIP_SIDED applied in defaultnormal_vertex,
 * three's back-face flip applied in normal_fragment_begin, retail's side choice applied by DW_FACE_SIGN). So
 * the step reads `dwPN` and writes no varying of its own: a `vertexOnce` copy of the same transformed normal
 * would spend a varying row (13 of WebGL2's 15 are taken) to carry what `vNormal` already carries.
 *
 * The 1999 point rule: the vertex stage gets `#define AC_POINT_1999` from patchLambertVertex, the fragment stage
 * does not (patchLambertFragment prepends the kind's define only; see the GLSL_AC_POINT_LIGHT_FN doc comment).
 * The fragment therefore carries the term twice, `dwPxPoint99` compiled with AC_POINT_1999 and `dwPxPointD3d`
 * without, and the uniform `dwPx1999` (set every frame from `pointLightRule.value`) picks one, so the per-pixel
 * pool always matches the rule the vertex stage compiled with.
 *
 * `dwPxOn` gates the whole per-pixel body (review F2): the step compiles by the CHOSEN effects, so after a shed
 * from High it is still in the program; with the gate down nothing per pixel runs and the vertex share stands.
 * Both uniforms are set from `needsDirect` (the scaffold hook) and reset by this phase's `after`.
 *
 * Writes only `dwDirL` (seam invariant: only Phase 5 assigns it). `dwShadow` is Phase 4's; the seam applies
 * `dwDirL * dwShadow - DW_VERTEX_DIRECT` while `dwDirectOn` is up, which `needsDirect` raises while the effect is on.
 */
import type * as THREE from 'three';
import { GLSL_AC_POINT_LIGHT_FN, GLSL_POINT_LIGHT_STRUCT, POINT_1999_DEFINE, pointLightRule } from '../../../models/RetailLighting.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import type { GfxStepKind, RetailShaderStep } from '../shaderRegistry.js';
import { STEP_ORDER } from '../uniforms.js';

export const SMOOTH_STEP_ID = 'smooth';
export const SMOOTH_HOOK_ID = 'smooth';
/** Every kind but cellobject (see the file comment). */
export const SMOOTH_KINDS: readonly GfxStepKind[] = ['landscape', 'object', 'envcell'];

const RETAIL_FN_DECL = 'vec3 acPointLight(';
if (GLSL_AC_POINT_LIGHT_FN.split(RETAIL_FN_DECL).length !== 2) throw new Error('smooth: GLSL_AC_POINT_LIGHT_FN no longer declares acPointLight exactly once');
const renamed = (name: string): string => GLSL_AC_POINT_LIGHT_FN.replace(RETAIL_FN_DECL, () => `vec3 ${name}(`);

/** The retail pool term under both point rules (see the file comment). An AC_POINT_1999 already defined is left alone. */
export const SMOOTH_POINT_FNS = `#ifndef ${POINT_1999_DEFINE}
	#define ${POINT_1999_DEFINE}
	#define DW_PX_UNDEF_1999
#endif
${renamed('dwPxPoint99')}#ifdef DW_PX_UNDEF_1999
	#undef ${POINT_1999_DEFINE}
	#undef DW_PX_UNDEF_1999
#endif
${renamed('dwPxPointD3d')}`;

/** Fragment declarations: the sun in the outdoor kinds, the pool in envcell (three uploads both by name, program-wide). */
export const SMOOTH_FRAGMENT_PARS = `uniform float dwPxOn;
#if ( NUM_DIR_LIGHTS > 0 ) && !( defined( AC_ENVCELL ) || defined( AC_CELLOBJECT ) )
	struct DirectionalLight {
		vec3 direction;
		vec3 color;
	};
	uniform DirectionalLight directionalLights[ NUM_DIR_LIGHTS ];
	#define DW_PX_SUN
#endif
#if ( NUM_POINT_LIGHTS > 0 ) && defined( AC_ENVCELL )
	uniform float dwPx1999;
${GLSL_POINT_LIGHT_STRUCT}	uniform PointLight pointLights[ NUM_POINT_LIGHTS ];
${SMOOTH_POINT_FNS}	#define DW_PX_POOL
#endif`;

/**
 * The per-pixel direct share, behind `dwPxOn` (the smoothing effect in force this frame): a program compiled for a
 * chosen High keeps the step after a shed to Medium, and with the gate down it neither runs the loops nor touches
 * `dwDirL`, which keeps the interpolated share (DW_VERTEX_DIRECT; Phase 4's `dwShadow` may still apply to it).
 * Without a sun (or a pool) `dwDirL` is also left alone.
 */
export const SMOOTH_FRAGMENT = `		if ( dwPxOn > 0.5 ) {
		#if defined( DW_PX_SUN )
		dwDirL = vec3( 0.0 );
		#pragma unroll_loop_start
		for ( int i = 0; i < NUM_DIR_LIGHTS; i ++ ) {
			dwDirL += directionalLights[ i ].color * saturate( dot( dwPN, directionalLights[ i ].direction ) );
		}
		#pragma unroll_loop_end
		#elif defined( DW_PX_POOL )
		dwDirL = vec3( 0.0 );
		if ( dwPx1999 > 0.5 ) {
			for ( int i = 0; i < NUM_POINT_LIGHTS; i ++ ) dwDirL += dwPxPoint99( pointLights[ i ], - vViewPosition, dwPN );
		} else {
			for ( int i = 0; i < NUM_POINT_LIGHTS; i ++ ) dwDirL += dwPxPointD3d( pointLights[ i ], - vViewPosition, dwPN );
		}
		#endif
		}`;

export interface SmoothStep {
  readonly step: RetailShaderStep;
  /** Per frame: dwPxOn from the effects in force, dwPx1999 from the point rule now in force. */
  update(ctx: Pick<GfxFrameContext, 'effects'>): void;
  /** After the frame: both back to 0. */
  reset(): void;
}

export function createSmoothStep(): SmoothStep {
  const uniforms = { dwPxOn: { value: 0 } as THREE.IUniform<number>, dwPx1999: { value: 0 } as THREE.IUniform<number> };
  const update = (ctx: Pick<GfxFrameContext, 'effects'>): void => {
    uniforms.dwPxOn.value = ctx.effects.smoothing ? 1 : 0;
    uniforms.dwPx1999.value = pointLightRule.value === 'software1999' ? 1 : 0;
  };
  const step: RetailShaderStep = {
    id: SMOOTH_STEP_ID,
    order: STEP_ORDER.smooth,
    kinds: SMOOTH_KINDS,
    compile: { effect: 'smoothing' },
    uniforms,
    usesDirect: true,
    fragmentPars: SMOOTH_FRAGMENT_PARS,
    fragmentLight: SMOOTH_FRAGMENT,
    // The registry asks this once per frame from the scaffold hook, which runs before every phase's hook, so the
    // step's uniforms are set even when a later hook's `before` throws and skips the rest (review F6a).
    needsDirect: (ctx: GfxFrameContext) => { update(ctx); return ctx.effects.smoothing; },
  };
  return {
    step,
    update,
    reset() { uniforms.dwPxOn.value = 0; uniforms.dwPx1999.value = 0; },
  };
}

export const installSmooth: GfxFeatureInstaller = (rt) => {
  const s = createSmoothStep();
  rt.shader.add(s.step);
  rt.pipeline.addFrameHook({ id: SMOOTH_HOOK_ID, after: () => s.reset() });
};
