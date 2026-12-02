/**
 * Enhanced water: the plan's numbers (docs/superpowers/plans/2026-12-02-enhanced-water.md, sections 3.2-3.4 and 8), in
 * one place so the tracks agree. The look values (Fresnel, glint, foam band) are starting points the orchestrator tunes
 * with the owner after integration; the names are fixed.
 */

/** Field drain budget per frame, milliseconds (3.2). */
export const FIELD_DRAIN_BUDGET_MS = 1;
/** Shore distance is computed with this many vertices of margin from loaded neighbours (3.2). */
export const FIELD_MARGIN_VERTS = 4;

/** Low: the sky tint's strength, times Fresnel (3.3 L1; stronger turns the sea milky grey). */
export const WATER_L1_SKY_MIX = 0.2;
/** Medium: the Schlick Fresnel sky reflection's cap (3.3 L2). */
export const WATER_FRESNEL_MAX = 0.5;
/** Medium: the sun glint exponent, pow(max(dot(r, L), 0), WATER_GLINT_POWER) (3.3 L2). */
export const WATER_GLINT_POWER = 200;
/** Medium: foam draws where the filtered water weight is within this band (3.3 L2). */
export const WATER_FOAM_BAND: readonly [number, number] = Object.freeze([0.35, 0.8]) as readonly [number, number];

/** High: the mirror target is this fraction of the drawing buffer on each axis, capped at WATER_MIRROR_MAX (3.4). */
export const WATER_MIRROR_SCALE = 0.5;
export const WATER_MIRROR_MAX: readonly [number, number] = Object.freeze([1280, 720]) as readonly [number, number];
/** High: the mirror target is freed this long after `watermirror` turns off, milliseconds (3.4). */
export const WATER_MIRROR_FREE_AFTER_MS = 5000;
/** High: the mirror renders only while the camera is above H by more than this, metres (3.4). */
export const WATER_MIRROR_MIN_CLEARANCE_M = 0.05;
/** High: H scoring, cells / max(d, WATER_MIRROR_SCORE_MIN_D_M)^2 summed per height (3.4). */
export const WATER_MIRROR_SCORE_MIN_D_M = 48;
/** High: another height replaces the current H only when its score beats it by this factor (3.4). */
export const WATER_MIRROR_HYSTERESIS = 1.5;
/** High: render-CPU budget at river-noon, milliseconds (owner ruling, section 8). */
export const WATER_MIRROR_CPU_BUDGET_MS = 0.5;
