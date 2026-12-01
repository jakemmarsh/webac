/**
 * Enhanced Graphics Phase 1: the colour grade, a composite stage. A hue-preserving highlight shoulder, a
 * little saturation, a gentle S-curve, warm highlights and cool shadows, and a vignette. Port of spike
 * EnhancedGraphics.ts:261-307 with its final "restore light sources" mix REMOVED: the seam's composite owns
 * that restore (`wSrc`) and applies it after every stage, so flames and light sources stay exactly Classic,
 * edge flames included (the vignette runs before the restore).
 *
 * The stage declares `hdr: true`, so the scene target is HalfFloat whenever grade is on.
 */
import type { GfxCompositeStage } from '../GfxPipeline.js';
import { STAGE_ORDER } from '../uniforms.js';

export const GRADE_STAGE_ID = 'grade';
export const GRADE_EXPOSURE = 1.0;
export const GRADE_SATURATION = 1.15;

const PARS = `uniform float dwGExposure;
uniform float dwGSaturation;
float dwGShoulder1( float x ) {
	const float k = 0.75;
	return x <= k ? x : k + ( 1.0 - k ) * ( 1.0 - exp( - ( x - k ) / ( 1.0 - k ) ) );
}
vec3 dwGShoulder( vec3 x, float w ) {
	x = min( x, vec3( 6.0e4 ) );
	float m = max( max( x.r, x.g ), x.b );
	vec3 hue = m <= 0.75 ? x : x * ( dwGShoulder1( m ) / m );
	return mix( hue, min( x, vec3( 1.0 ) ), w );
}`;

const BODY = `		c *= dwGExposure;
		c = dwGShoulder( c, wSrc );
		float dwGLum = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
		c = max( mix( vec3( dwGLum ), c, dwGSaturation ), 0.0 );
		c = clamp( c, 0.0, 1.0 );
		c = mix( c, c * c * ( 3.0 - 2.0 * c ), 0.22 );
		float dwGLw = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
		c *= mix( vec3( 0.97, 0.99, 1.04 ), vec3( 1.025, 1.01, 0.98 ), smoothstep( 0.15, 0.75, dwGLw ) );
		vec2 dwGQ = dwUv - 0.5;
		c *= 1.0 - 0.22 * dot( dwGQ, dwGQ );
		c = clamp( c, 0.0, 1.0 );`;

export function createGradeStage(): GfxCompositeStage {
  return {
    id: GRADE_STAGE_ID,
    order: STAGE_ORDER.grade,
    hdr: true,
    enabled: (effects) => effects.grade,
    pars: PARS,
    body: BODY,
    uniforms: {
      dwGExposure: { value: GRADE_EXPOSURE },
      dwGSaturation: { value: GRADE_SATURATION },
    },
  };
}
