/**
 * Enhanced Graphics Phase 5: per-pixel lighting (gfx-wave-c-plan.md 3.2, as the owner's gate verdict trimmed it:
 * per-pixel lighting only, with the dungeon pool lights per pixel (P-b), and no crease smoothing). High only,
 * `compile: { effect: 'smoothing' }`, so Low and Medium programs are exactly Wave B's.
 *
 * The step replaces the seam's direct share (`dwDirL`, the part of the vertex light the sun or the pool supplies)
 * with the same retail term evaluated per pixel on the shading normal `dwPN`:
 * - landscape and object: the retail sun term, `color * saturate( dot( N, L ) )` over `directionalLights[]`
 *   (AC_SUN_DIFFUSE is 1.0 outside the sky, which never takes a step);
 * - envcell: the pool term `dwPxPool` (below, the "soft pool") over `pointLights[]`, at the fragment's view-space
 *   position `- vViewPosition` (the vertex stage uses `mvPosition`, the same space);
 * - cellobject stays Gouraud: its pool lights pass the per-part sphere gate (`acPartLit`), which needs
 *   `modelViewMatrix` and the part sphere, neither of which the fragment stage has.
 *
 * The normal is the retail one: the seam's `dwPN` is already `normalize( normal ) * DW_FACE_SIGN`, three's own
 * interpolated retail normal (instance matrix, normalMatrix and FLIP_SIDED applied in defaultnormal_vertex,
 * three's back-face flip applied in normal_fragment_begin, retail's side choice applied by DW_FACE_SIGN). So
 * the step reads `dwPN` and writes no varying of its own: a `vertexOnce` copy of the same transformed normal
 * would spend a varying row (13 of WebGL2's 15 are taken) to carry what `vNormal` already carries.
 *
 * Why the pool is not the retail term per pixel (owner's stage test, 2026-12-01: hard-edged circular pools and dark
 * discs on lit walls). Every DAT light carries intensity 100, so the retail static term `min( 1, ( 1 - d / R ) * 100
 * * wrap / d^2 )` is a step function: saturated out to about 0.8 R, then down to 0 within the last metre; and its
 * wrap `( cos + 0.5 ) / 1.5` is a second step where it crosses 0, which for a light behind a wall's plane leaves a
 * black disc (radius sqrt( 3 ) times the light's depth behind the plane) inside a saturated ring. Per vertex,
 * Gouraud spread each step over a whole face, which hid them; per pixel they show at full sharpness. `dwPxPool`
 * keeps the retail shape (the wrap, 1 / d^2, the range, the colour cap) and removes the three steps:
 * - a soft knee `1 - exp( - PX_POOL_KNEE * x )` in place of `min( 1, x )`;
 * - a smooth range window `( 1 - ( d / R )^2 )^2` in place of `1 - d / R` and its cut;
 * - a static light behind the face's plane: within PX_POOL_HOLD[0] of the plane it lights the face evenly at the
 *   grazing wrap (never a hole under it); past PX_POOL_HOLD[1] it takes retail's signed wrap, so a light in the
 *   next room or storey gives no more than retail (review F1, 2026-12-01).
 * Hardware (dynamic) lights keep retail's `N.L / d` (0 on faces turned away) and fade out over the last quarter of
 * their range instead of the cut; under the 1999 rule they keep its signed wrap. The vertex stage is untouched: Classic, Low and Medium still evaluate the retail term per vertex.
 *
 * The 1999 point rule: the uniform `dwPx1999` (set every frame from `pointLightRule.value`) selects the rule's range
 * (falloff, not falloff x 1.3) and its dynamic-light shape (the same wrap and 1 / d^2, no N.L / d), so the
 * per-pixel pool follows the rule the vertex stage compiled with.
 *
 * `dwPxOn` gates the whole per-pixel body (review F2): the step compiles by the CHOSEN effects, so after a shed
 * from High it is still in the program; with the gate down nothing per pixel runs and the vertex share stands.
 * Both uniforms are set from `needsDirect` (the scaffold hook) and reset by this phase's `after`.
 *
 * Writes only `dwDirL` (seam invariant: only Phase 5 assigns it). `dwShadow` is Phase 4's; the seam applies
 * `dwDirL * dwShadow - DW_VERTEX_DIRECT` while `dwDirectOn` is up, which `needsDirect` raises while the effect is on.
 */
import type * as THREE from 'three';
import {
  GLSL_POINT_LIGHT_STRUCT, RETAIL_LIGHT_POINT_RANGE, RETAIL_LIGHT_RANGE_ADJUST, RETAIL_STATIC_RANGE_SCALE, pointLightRule,
} from '../../../models/RetailLighting.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import type { GfxStepKind, RetailShaderStep } from '../shaderRegistry.js';
import { STEP_ORDER } from '../uniforms.js';

export const SMOOTH_STEP_ID = 'smooth';
export const SMOOTH_HOOK_ID = 'smooth';
/** Every kind but cellobject (see the file comment). */
export const SMOOTH_KINDS: readonly GfxStepKind[] = ['landscape', 'object', 'envcell'];

/** The soft knee's gain: `1 - exp( - PX_POOL_KNEE * x )` replaces retail's `min( 1, x )` (x = the static term before its cap). */
export const PX_POOL_KNEE = 0.5;
/** A hardware light fades out from this fraction of its range to its range (retail cuts at the range). */
export const PX_POOL_FADE_START = 0.75;
/**
 * A static light behind the face's plane (metres from the plane, `depth = max( - N.L_unnormalised, 0 )`). Up to
 * PX_POOL_HOLD[0] the signed cosine is held at 0, so the face is lit evenly at the grazing wrap (1/3) with no hole
 * under the light: a sconce sunk into its wall, or the back face of a pillar beside a torch (the owner accepted
 * that case, 2026-12-01; a torch 0.3-0.5 m from a 1 m pillar puts its back face up to 1.5 m behind the light).
 * From PX_POOL_HOLD[0] to PX_POOL_HOLD[1] the hold fades, and past it the signed cosine goes through retail's wrap,
 * which is zero within depth x sqrt( 3 ) of the light's foot: a light in another room or storey (2 m and more
 * behind) gives no more than retail does, instead of lighting the face through the wall (review F1). The depth is
 * constant over a flat face, so the hold never draws a shape on it.
 */
export const PX_POOL_HOLD = [1.5, 2.0] as const;

/** A number as a GLSL float literal (always with a decimal point). */
export const glslFloat = (v: number): string => (Number.isInteger(v) ? `${v}.0` : `${v}`);
/** The retail wrap `( cos + ( 2 LPR - 1 ) ) / ( 2 LPR )` (calc_point_light; the 1999 term's ( 0.5 d + N.D ) * 0.6666667 / d is the same). */
const WRAP_BIAS = 2 * RETAIL_LIGHT_POINT_RANGE - 1;
const WRAP_SCALE = 2 * RETAIL_LIGHT_POINT_RANGE;
/** The static range as a fraction of three's `distance` (= falloff x 1.5): falloff x 1.3 under d3d, falloff under 1999. */
const STATIC_RANGE_D3D = RETAIL_STATIC_RANGE_SCALE;
const RANGE_1999 = 1 / RETAIL_LIGHT_RANGE_ADJUST;

/**
 * The per-pixel pool term (see the file comment), one light: `light` in view space, `p` the fragment's view
 * position, `n` the unit shading normal, `r99` the 1999 rule (> 0.5). Its TS reference is `pxPoolLight`.
 */
export const SMOOTH_POOL_FN = `	vec3 dwPxPool( const in PointLight light, const in vec3 p, const in vec3 n, const in float r99 ) {
		vec3 lv = light.position - p;
		float d = max( length( lv ), 1e-4 );
		float nl = dot( n, lv ) / d;
		if ( light.decay < 0.0 ) {
			float hold = 1.0 - smoothstep( ${glslFloat(PX_POOL_HOLD[0])}, ${glslFloat(PX_POOL_HOLD[1])}, max( - dot( n, lv ), 0.0 ) );
			float c = mix( nl, max( nl, 0.0 ), hold );
			float wrap = max( ( c + ${glslFloat(WRAP_BIAS)} ) / ${glslFloat(WRAP_SCALE)}, 0.0 );
			float I = - light.decay;
			float R = light.distance * ( r99 > 0.5 ? ${glslFloat(RANGE_1999)} : ${glslFloat(STATIC_RANGE_D3D)} );
			if ( d >= R ) return vec3( 0.0 );
			float x = d / R;
			float W = ( 1.0 - x * x ) * ( 1.0 - x * x );
			return ( light.color / I ) * ( 1.0 - exp( - ${glslFloat(PX_POOL_KNEE)} * I * wrap * W / max( d * d, 1.0 ) ) );
		}
		float R = r99 > 0.5 ? light.distance * ${glslFloat(RANGE_1999)} : light.distance;
		if ( d >= R ) return vec3( 0.0 );
		float fade = 1.0 - smoothstep( ${glslFloat(PX_POOL_FADE_START)} * R, R, d );
		return light.color * fade * ( r99 > 0.5 ? max( ( nl + ${glslFloat(WRAP_BIAS)} ) / ${glslFloat(WRAP_SCALE)}, 0.0 ) / max( d * d, 1.0 ) : max( nl, 0.0 ) / d );
	}
`;

/** One light for the TS reference: three's uniform values (view space). */
export interface PxPoolLight {
  readonly position: readonly [number, number, number];
  readonly color: readonly [number, number, number];
  readonly distance: number;
  readonly decay: number;
}

/** TS reference of SMOOTH_POOL_FN, line for line (Math.fround is not applied: the tests compare shapes, not bits). */
export function pxPoolLight(light: PxPoolLight, p: readonly [number, number, number], n: readonly [number, number, number], rule1999 = false): [number, number, number] {
  const lv = [light.position[0] - p[0], light.position[1] - p[1], light.position[2] - p[2]];
  const d = Math.max(Math.hypot(lv[0], lv[1], lv[2]), 1e-4);
  const dotNL = n[0] * lv[0] + n[1] * lv[1] + n[2] * lv[2];
  const nl = dotNL / d;
  const zero: [number, number, number] = [0, 0, 0];
  const smooth = (a: number, b: number, v: number): number => { const t = Math.min(1, Math.max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t); };
  if (light.decay < 0) {
    const hold = 1 - smooth(PX_POOL_HOLD[0], PX_POOL_HOLD[1], Math.max(-dotNL, 0));
    const c = nl + (Math.max(nl, 0) - nl) * hold;
    const wrap = Math.max((c + WRAP_BIAS) / WRAP_SCALE, 0);
    const I = -light.decay;
    const R = light.distance * (rule1999 ? RANGE_1999 : STATIC_RANGE_D3D);
    if (d >= R) return zero;
    const x = d / R;
    const W = (1 - x * x) * (1 - x * x);
    const f = 1 - Math.exp(-PX_POOL_KNEE * I * wrap * W / Math.max(d * d, 1));
    return [light.color[0] / I * f, light.color[1] / I * f, light.color[2] / I * f];
  }
  const R = rule1999 ? light.distance * RANGE_1999 : light.distance;
  if (d >= R) return zero;
  const fade = 1 - smooth(PX_POOL_FADE_START * R, R, d);
  const g = fade * (rule1999 ? Math.max((nl + WRAP_BIAS) / WRAP_SCALE, 0) / Math.max(d * d, 1) : Math.max(nl, 0) / d);
  return [light.color[0] * g, light.color[1] * g, light.color[2] * g];
}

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
${SMOOTH_POOL_FN}	#define DW_PX_POOL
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
		for ( int i = 0; i < NUM_POINT_LIGHTS; i ++ ) dwDirL += dwPxPool( pointLights[ i ], - vViewPosition, dwPN, dwPx1999 );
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
