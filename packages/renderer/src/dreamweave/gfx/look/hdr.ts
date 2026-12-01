/**
 * Enhanced Graphics Phase 1: the HDR step. It has no GLSL: it only asks the scaffold for the raw light and
 * for a ceiling above 1, so a lit surface can exceed 1.0 for the grade's shoulder to roll off (sunlit stone
 * keeps its hue instead of clipping per channel). It runs while grade is on and the viewer is outdoors; cells
 * keep retail's 1.0 whatever this says (shaderRegistry's DW_CEIL).
 *
 * The ceiling is DW_LIGHT_CEILING_HDR (1.3), below the composite's light-source ramp (DW_SOURCE_RAMP[0],
 * 1.32), so a lit surface is never restored as a flame; flames and light sources render exactly as Classic.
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
