/**
 * Enhanced Graphics Phase 1: the hemisphere step. Retail lights a surface with one flat ambient colour; this
 * tints that ambient by the surface's world-up facing (cool sky above, warm ground below), per vertex, on the
 * raw (unclamped) light the seam's scaffold carries. Off underground: a sealed interior has no sky.
 * Port of spike EnhancedGraphics.ts:109-113 (VERT_SUM) and :71-72 (colours).
 *
 * Step GLSL touches only dwSum, dwAmb and dwN (seam invariant); `viewMatrix` is three's own vertex uniform.
 */
import * as THREE from 'three';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { RetailShaderStep } from '../shaderRegistry.js';
import { STEP_ORDER } from '../uniforms.js';

export const HEMI_STEP_ID = 'hemi';
/** Ambient multiplier looking straight up / straight down (spike :71-72). */
export const HEMI_SKY: readonly [number, number, number] = [1.02, 1.08, 1.28];
export const HEMI_GROUND: readonly [number, number, number] = [0.80, 0.68, 0.55];

/** The hemisphere runs while its effect is on and the viewer is not in a sealed interior. */
export function hemiActive(ctx: Pick<GfxFrameContext, 'effects' | 'env'>): boolean {
  return ctx.effects.hemi && !ctx.env.sealedInterior();
}

export interface HemiStep {
  readonly step: RetailShaderStep;
  /** Per frame: set dwHemi (the frame hook calls this). */
  update(ctx: GfxFrameContext): void;
}

export function createHemiStep(): HemiStep {
  const uniforms = {
    dwHemi: { value: 0 },
    dwHSky: { value: new THREE.Color(HEMI_SKY[0], HEMI_SKY[1], HEMI_SKY[2]) },
    dwHGround: { value: new THREE.Color(HEMI_GROUND[0], HEMI_GROUND[1], HEMI_GROUND[2]) },
  };
  const step: RetailShaderStep = {
    id: HEMI_STEP_ID,
    order: STEP_ORDER.hemi,
    kinds: ['landscape', 'object', 'envcell', 'cellobject'],
    compile: 'always',
    uniforms,
    vertexPars: `uniform float dwHemi;
uniform vec3 dwHSky;
uniform vec3 dwHGround;`,
    vertexSum: `		vec3 dwHWorldN = normalize( ( vec4( dwN, 0.0 ) * viewMatrix ).xyz );
		vec3 dwHTint = mix( dwHGround, dwHSky, clamp( dwHWorldN.y * 0.5 + 0.5, 0.0, 1.0 ) );
		dwSum += dwAmb * ( dwHTint - 1.0 ) * dwHemi;`,
    needsRawLight: (ctx) => hemiActive(ctx),
  };
  return {
    step,
    update(ctx) { uniforms.dwHemi.value = hemiActive(ctx) ? 1 : 0; },
  };
}
