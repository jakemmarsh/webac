/**
 * Enhanced Graphics Phase 4 (sun shadows): every tunable in one place (gfx-wave-c-plan.md 3.1).
 * Only High turns shadows on (GfxSettings HIGH); Low and Medium have no map at all.
 */

/** View depth (m) where the near cascade ends and the far cascade begins. */
export const SH_NEAR_SPLIT_M = 18;
/** View depth (m) where the far cascade ends (capped at the camera's far plane). */
export const SH_FAR_END_M = 120;
/** Width (m) of the blend between the cascades, ending at the split. */
export const SH_BLEND_BAND_M = 2;
/** The last fraction of the far cascade over which shadows fade to fully lit. */
export const SH_FAR_FADE_FRACTION = 0.15;
/** How far (m) each cascade's depth range reaches toward the sun beyond its sphere, so tall casters outside the slice still cast. */
export const SH_PULLBACK_M = 150;

/** Shadow map sizes (texels per side) on High. */
export const SH_MAP_SIZE = Object.freeze({ near: 2048, far: 1024 });

/**
 * The far cascade renders on every Nth frame (and on the first frame after enabling, a map reallocation or a
 * sun-step change). Lever 1 of the S1 cost probe raised it from 2 to 3; tuning lever (a) to 4.
 */
export const SH_FAR_EVERY = 4;

/**
 * Lever 2 of the S1 cost probe: casters whose bounding radius (m) is below this never cast. 0 = off (no
 * bounding sphere is computed at creation).
 */
export const SH_MIN_CASTER_RADIUS_M = 0.5;

/**
 * A Translucent-only surface (no Alpha / InvAlpha / Additive / clip-map) casts a full shadow when its opacity
 * (1 - Surface.translucency) is at least this. Owner ruling 2026-12-01: 25% (the lifestone crystal, 0x080011DE,
 * is 75%). In the end-of-retail portal.dat 174 of the 229 Translucent-only surfaces qualify.
 */
export const SH_MIN_TRANSLUCENT_CASTER_OPACITY = 0.25;

/*
 * Character parts (meshes under a creature or the player's root) are exempt from both size cutoffs in the NEAR cascade
 * and never cast in the far one. AC humanoid parts are 0.2-0.25 m each (GPU, 2026-12-01: the player's 63 part meshes
 * and 1429 of 1457 creature part meshes are under 0.5 m), so without the exemption no character casts. Past
 * SH_NEAR_SPLIT_M a far texel is about 52 cm, so a character's far shadow is barely visible while its parts were
 * about 450 of the 629 far draw calls at Holtburg noon.
 */

/**
 * Tuning lever (b): casters whose bounding radius (m) is below this still cast in the near cascade but are left out
 * of the far one (toggled off for the far pass only). At or below SH_MIN_CASTER_RADIUS_M it does nothing.
 */
export const SH_FAR_MIN_CASTER_RADIUS_M = 1.0;

/** The shadow basis follows the sun in steps of this many degrees (azimuth and elevation), so edges do not crawl. */
export const SH_SUN_STEP_DEG = 0.25;

/** How dark a fully shadowed surface's direct (sun) share gets: 0.72 removes 72% of it (the spike's approved value). */
export const SH_STRENGTH = 0.72;
/** The dusk fade: strength ramps with the sun's elevation (the y of its unit direction) over this range. */
export const SH_SUN_Y_FADE: readonly [number, number] = [0.02, 0.15];
/** A strength below this counts as off (no map at all): the last minutes of dusk are not worth a caster pass. */
export const SH_STRENGTH_FLOOR = 0.04;
/** Sun intensity (DAT dir_bright) at and above which the strength is full. */
export const SH_FULL_INTENSITY = 0.75;

/** Maps are freed this long (ms) after the shadows effect turns off, so a shed flipping back and forth does not churn them. */
export const SH_FREE_AFTER_MS = 5000;

/** The near-only caster set is pruned of meshes no longer in the scene every this many Enhanced frames, whatever the gate. */
export const SH_PRUNE_EVERY_FRAMES = 120;

/** The receiver's normal offset toward the sun, in texels of the cascade being sampled. */
export const SH_NORMAL_OFFSET_TEXELS = 1.5;
/** The receiver's constant depth bias (m along the sun direction). */
export const SH_DEPTH_BIAS_M = 0.03;
/** The receiver's four PCF taps sit this many texels off the sample point on each axis (each tap is a hardware 2x2 compare). */
export const SH_PCF_OFFSET_TEXELS = 0.75;
