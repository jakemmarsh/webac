/**
 * Enhanced Graphics Phase 4: the receiver step `shadows` (gfx-wave-c-plan.md 3.1, "Receiver").
 *
 * - Kinds `landscape` and `object` only: retail sums the sun only there, and the sun never reaches cells.
 * - `compile: { effect: 'shadows' }`: compiled only while the chosen preset has shadows (High), so Low and Medium
 *   programs stay Wave B's. `usesDirect`: the program carries the direct share, and this step only multiplies
 *   `dwShadow` (the scaffold then replaces the sun share with `dwDirL * dwShadow`). It touches nothing else.
 * - The cascade is chosen by view depth, blended over SH_BLEND_BAND_M before the split, and faded to fully lit
 *   over the last SH_FAR_FADE_FRACTION of the far cascade.
 * - Each map is read at the view position plus a normal offset toward the sun (`dwPN`, flipped to face the sun:
 *   a double-sided surface is lit from either side), with four hardware-compare taps (2x2 PCF each).
 * - `dwShOn` is 1 only inside an Enhanced frame whose maps were drawn; the portal-space renderer reads 0.
 */
import * as THREE from 'three';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { RetailShaderStep } from '../shaderRegistry.js';
import { STEP_ORDER } from '../uniforms.js';
import { SH_FAR_FADE_FRACTION, SH_PCF_OFFSET_TEXELS } from './constants.js';
import type { ShadowUniforms } from './pass.js';

const f = (n: number): string => (Number.isInteger(n) ? `${n}.0` : String(n));

export const SHADOWS_FRAGMENT_PARS = `uniform float dwShOn;
uniform float dwShStrength;
uniform mat4 dwShMat[ 2 ];
uniform vec3 dwShSunView;
uniform vec2 dwShOffset;
uniform vec2 dwShBias;
uniform vec2 dwShTexel;
uniform vec3 dwShSplit;
uniform sampler2DShadow dwShMap0;
uniform sampler2DShadow dwShMap1;
float dwShPcf( sampler2DShadow m, vec3 c, float t ) {
	float o = t * ${f(SH_PCF_OFFSET_TEXELS)};
	return 0.25 * ( texture( m, vec3( c.xy + vec2( - o, - o ), c.z ) ) + texture( m, vec3( c.xy + vec2( o, - o ), c.z ) )
		+ texture( m, vec3( c.xy + vec2( - o, o ), c.z ) ) + texture( m, vec3( c.xy + vec2( o, o ), c.z ) ) );
}
bool dwShInside( vec3 c ) {
	return all( greaterThanEqual( c, vec3( 0.0 ) ) ) && all( lessThanEqual( c, vec3( 1.0 ) ) );
}
float dwShNear( vec3 p, vec3 n ) {
	vec3 c = ( dwShMat[ 0 ] * vec4( p + n * dwShOffset.x, 1.0 ) ).xyz;
	c.z -= dwShBias.x;
	return dwShInside( c ) ? dwShPcf( dwShMap0, c, dwShTexel.x ) : 1.0;
}
float dwShFar( vec3 p, vec3 n ) {
	vec3 c = ( dwShMat[ 1 ] * vec4( p + n * dwShOffset.y, 1.0 ) ).xyz;
	c.z -= dwShBias.y;
	return dwShInside( c ) ? dwShPcf( dwShMap1, c, dwShTexel.y ) : 1.0;
}
`;

export const SHADOWS_FRAGMENT_LIGHT = `		if ( dwShOn > 0.5 ) {
			vec3 dwShP = - vViewPosition;
			float dwShD = vViewPosition.z;
			vec3 dwShN = dot( dwPN, dwShSunView ) >= 0.0 ? dwPN : - dwPN;
			float dwShW = smoothstep( dwShSplit.x - dwShSplit.y, dwShSplit.x, dwShD );
			float dwShVis = 1.0;
			if ( dwShD < dwShSplit.z ) {
				float dwShA = dwShW < 1.0 ? dwShNear( dwShP, dwShN ) : 1.0;
				float dwShB = dwShW > 0.0 ? dwShFar( dwShP, dwShN ) : 1.0;
				dwShVis = mix( dwShA, dwShB, dwShW );
				dwShVis = mix( dwShVis, 1.0, smoothstep( dwShSplit.z * ${f(1 - SH_FAR_FADE_FRACTION)}, dwShSplit.z, dwShD ) );
			}
			dwShadow *= mix( 1.0, dwShVis, dwShStrength );
		}`;

/** The receiver step. `active` is this frame's gate (ShadowFrame.gate). */
export function createShadowsStep(uniforms: ShadowUniforms, active: (ctx: GfxFrameContext) => boolean): RetailShaderStep {
  return {
    id: 'shadows',
    order: STEP_ORDER.shadows,
    kinds: ['landscape', 'object'],
    compile: { effect: 'shadows' },
    usesDirect: true,
    uniforms: uniforms as unknown as RetailShaderStep['uniforms'],
    fragmentPars: SHADOWS_FRAGMENT_PARS,
    fragmentLight: SHADOWS_FRAGMENT_LIGHT,
    needsDirect: active,
  };
}

// ---------------------------------------------------------------- the TS reference of the receiver GLSL

/** One shadow-map lookup: the hardware compare (1 lit, 0 shadowed) of cascade `i` at map uv (x, y), reference depth z. */
export type ShadowTap = (i: 0 | 1, x: number, y: number, z: number) => number;

/** The receiver's inputs, as the uniforms and varyings give them (view space). */
export interface ReceiverInput {
  /** The view-space position (`- vViewPosition`). */
  p: THREE.Vector3;
  /** The shading normal (`dwPN`), unit, view space. */
  n: THREE.Vector3;
  u: ShadowUniforms;
}

const _rv = new THREE.Vector3();
const _rc = new THREE.Vector4();

function refSmoothstep(a: number, b: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** `dwShPcf`: four taps SH_PCF_OFFSET_TEXELS texels off on each axis, averaged. */
function refPcf(i: 0 | 1, x: number, y: number, z: number, texel: number, tap: ShadowTap): number {
  const o = texel * SH_PCF_OFFSET_TEXELS;
  return 0.25 * (tap(i, x - o, y - o, z) + tap(i, x + o, y - o, z) + tap(i, x - o, y + o, z) + tap(i, x + o, y + o, z));
}

/** `dwShNear` / `dwShFar`: the offset position through the cascade matrix, the bias subtracted, lit outside the map. */
function refCascade(i: 0 | 1, inp: ReceiverInput, nSun: THREE.Vector3, tap: ShadowTap): number {
  const u = inp.u;
  const off = i === 0 ? u.dwShOffset.value.x : u.dwShOffset.value.y;
  const bias = i === 0 ? u.dwShBias.value.x : u.dwShBias.value.y;
  const texel = i === 0 ? u.dwShTexel.value.x : u.dwShTexel.value.y;
  _rv.copy(inp.p).addScaledVector(nSun, off);
  _rc.set(_rv.x, _rv.y, _rv.z, 1).applyMatrix4(u.dwShMat.value[i]);
  const z = _rc.z - bias;
  const inside = _rc.x >= 0 && _rc.x <= 1 && _rc.y >= 0 && _rc.y <= 1 && z >= 0 && z <= 1;
  return inside ? refPcf(i, _rc.x, _rc.y, z, texel, tap) : 1;
}

/**
 * The receiver's `dwShadow` factor for one fragment, line for line with SHADOWS_FRAGMENT_LIGHT (1 when `dwShOn` is
 * off). Tests drive it with a synthetic tap, and pin the GLSL text it mirrors.
 */
export function receiverShadow(inp: ReceiverInput, tap: ShadowTap): number {
  const u = inp.u;
  if (!(u.dwShOn.value > 0.5)) return 1;
  const d = -inp.p.z;
  const nSun = inp.n.dot(u.dwShSunView.value) >= 0 ? inp.n.clone() : inp.n.clone().negate();
  const split = u.dwShSplit.value;
  const w = refSmoothstep(split.x - split.y, split.x, d);
  let vis = 1;
  if (d < split.z) {
    const a = w < 1 ? refCascade(0, inp, nSun, tap) : 1;
    const b = w > 0 ? refCascade(1, inp, nSun, tap) : 1;
    vis = a + (b - a) * w;
    vis = vis + (1 - vis) * refSmoothstep(split.z * (1 - SH_FAR_FADE_FRACTION), split.z, d);
  }
  return 1 + (vis - 1) * u.dwShStrength.value;
}
