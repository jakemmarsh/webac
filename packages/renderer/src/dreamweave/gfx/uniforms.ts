/**
 * Enhanced Graphics (Wave B seam): the shared numbers every phase builds against. Order numbers come from
 * here only, so no two phases pick the same slot; the HDR ceiling and the composite's light-source ramp are
 * coupled (a lit surface must never be classified as a light source) and live side by side.
 */

/**
 * The highest light a retail-lit surface may reach outside cells while an HDR step asks for it
 * (`lightCeiling`). Cells keep retail's 1.0 (see shaderRegistry.ts, DW_CEIL). A luminous surface (any
 * emissive: flames, portal swirls, lamp glass) has its light clamped at retail's 1.0 instead (`dwLumClassic`),
 * though its blended layers can still stack above 1 in the HalfFloat target. The bloom scales its high-pass
 * input so its luminance is at most this value too (post/bloom.ts BLOOM_INPUT_CAP).
 */
export const DW_LIGHT_CEILING_HDR = 1.3;

/**
 * The composite's light-source ramp over the SCENE's brightest channel (smoothstep lo..hi): at and above
 * `hi` a pixel shows Classic's exact clipped colour. `lo` must exceed DW_LIGHT_CEILING_HDR, or lit
 * surfaces would be restored as if they were flames.
 */
export const DW_SOURCE_RAMP = [1.32, 1.6] as const;

/** Retail shader steps (shaderRegistry.ts), lowest first. */
export const STEP_ORDER = { hemi: 100, smooth: 150, hdr: 200, lights: 300, shadows: 400 } as const;
/** Post passes (GfxPipeline.addPass), lowest first. */
export const PASS_ORDER = { ao: 100, bloom: 200 } as const;
/** Composite stages (GfxPipeline.addCompositeStage), lowest first. */
export const STAGE_ORDER = { grade: 100 } as const;

/**
 * The scaffold uniforms' values when no step asks for anything: `dwRawLight` 0 takes the retail light line,
 * `dwCeiling` 1 is retail's clamp, `dwDirectOn` 0 leaves the direct share (Wave C) untouched, `dwLumClassic` 1
 * keeps luminous surfaces at retail's clamp whatever `dwCeiling` says (0 only under the debug switch
 * `luminousClassicCeiling` off). Each registry owns its own uniform objects, starting at these values.
 */
export const SCAFFOLD_DEFAULTS = Object.freeze({ dwRawLight: 0, dwCeiling: 1, dwDirectOn: 0, dwLumClassic: 1 });

/** Ids of steps and composite stages: a lower-case letter then up to 11 lower-case letters or digits (a GLSL and cache-key token). */
export const GFX_ID_PATTERN = /^[a-z][a-z0-9]{0,11}$/;
