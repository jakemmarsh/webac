/**
 * Enhanced Graphics Phase 1: the HDR step. It has no GLSL: it only asks the scaffold for the raw light and
 * for a ceiling above 1, so a lit surface can exceed 1.0 for the grade's shoulder to roll off (sunlit stone
 * keeps its hue instead of clipping per channel). It runs while grade is on and the viewer is outdoors; cells
 * keep retail's 1.0 whatever this says (shaderRegistry's DW_CEIL).
 *
 * The ceiling is DW_LIGHT_CEILING_HDR (1.3), below the composite's light-source ramp (DW_SOURCE_RAMP[0],
 * 1.32), so a lit surface is never restored as a flame. The ceiling lifts LIT surfaces only: a luminous one
 * (any emissive: a flame's or a portal swirl's particles, lamp glass) has its light clamped at retail's 1.0 in
 * the scaffold (shaderRegistry.ts, `dwCeilE`), as Classic clamps it. The stacked result is still not exactly
 * Classic: the HalfFloat target does not clip between layers, so layers summing between 1.0 and the ramp keep
 * their overshoot (the restore only acts above DW_SOURCE_RAMP[0]), and alpha layers blended over such a
 * destination come out brighter than over Classic's clipped one.
 */
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { RetailShaderStep } from '../shaderRegistry.js';
import { DW_LIGHT_CEILING_HDR, STEP_ORDER } from '../uniforms.js';

export const HDR_STEP_ID = 'hdr';

export function hdrActive(ctx: Pick<GfxFrameContext, 'effects' | 'env'>): boolean {
  return ctx.effects.grade && !ctx.env.sealedInterior();
}

export function createHdrStep(): RetailShaderStep {
  return {
    id: HDR_STEP_ID,
    order: STEP_ORDER.hdr,
    kinds: ['landscape', 'object', 'envcell', 'cellobject'],
    compile: 'always',
    needsRawLight: (ctx) => hdrActive(ctx),
    lightCeiling: (ctx) => (hdrActive(ctx) ? DW_LIGHT_CEILING_HDR : 1),
  };
}
