/**
 * The Veil (Enhanced night sky): every tunable in one place. All directions in the sky code are in the REF
 * frame (AC: x east, y north, z up) at T_REF; the only conversion to three.js axes is refToThree in
 * rotation.ts. The numbers are the approved reference renderer's, ported verbatim.
 */

/** Star catalog seed (the catalog's generator is seeded with VEIL_SEED * VEIL_SEED_MUL + 1). */
export const VEIL_SEED = 23;
export const VEIL_SEED_MUL = 7919;
/** Field stars (rejection-sampled against the cloud density) and the draw-attempt ceiling. */
export const VEIL_FIELD_STAR_COUNT = 34000;
export const VEIL_FIELD_MAX_TRIES = 600000;
/** Density-weighted rejection: weight = FLOOR + SPAN * min(1, core * BOOST). */
export const VEIL_FIELD_WEIGHT_FLOOR = 0.22;
export const VEIL_FIELD_WEIGHT_SPAN = 0.78;
export const VEIL_FIELD_DENSITY_BOOST = 1.4;
/** Field star magnitude: MAG_FAINT - MAG_RANGE * u^MAG_POWER (mostly faint). */
export const VEIL_MAG_FAINT = 7.6;
export const VEIL_MAG_RANGE = 4.4;
export const VEIL_MAG_POWER = 3.2;
/** Bright non-constellation stars, so the figures are not the only bright points. */
export const VEIL_EXTRA_BRIGHT_COUNT = 28;
/** The tight cluster: centre (az, alt degrees), star count, extent (deg) and magnitude band. */
export const VEIL_CLUSTER_AZ = 160;
export const VEIL_CLUSTER_ALT = 45;
export const VEIL_CLUSTER_COUNT = 45;
export const VEIL_CLUSTER_SPAN_X = 2.2;
export const VEIL_CLUSTER_SPAN_Y = 1.6;

/** One diffuse cloud: centre (az, alt degrees), angular radius (rad), linear colour, noise seed offset. */
export interface VeilCloud { readonly az: number; readonly alt: number; readonly r: number; readonly col: readonly [number, number, number]; readonly s: number }
export const VEIL_CLOUDS: readonly VeilCloud[] = [
  { az: 118, alt: 40, r: 0.34, col: [0.55, 0.35, 0.95], s: 1 },
  { az: 165, alt: 55, r: 0.24, col: [0.25, 0.8, 0.75], s: 2 },
  { az: 305, alt: 30, r: 0.22, col: [0.85, 0.4, 0.55], s: 3 },
];
/** Cloud density peak (the catalog's density is the max over the clouds of exp(-(a/r)^2) * this). */
export const VEIL_DENSITY_PEAK = 0.8;
/** Glow is summed only inside CLOUD_REACH * r of a cloud centre, and scaled by this. */
export const VEIL_GLOW_REACH = 2.6;
export const VEIL_GLOW_GAIN = 0.27;

/** Star colour ramp (sRGB-ish 0..255 stops, blue-white to orange). */
export const PAL: readonly (readonly [number, number, number])[] = [
  [155, 180, 255], [205, 218, 255], [255, 250, 245], [255, 232, 190], [255, 196, 150],
];

/** Tone map: display = (1 - exp(-v * GAIN)) ^ (1 / GAMMA). */
export const TONE_GAIN = 1.6;
export const TONE_GAMMA = 1.15;

/** Sharp star splat: sigma = BASE + SCALE * flux^POWER (px), halo = HALO_MUL * sigma for flux > HALO_FLUX, then gain. */
export const SPLAT_SIGMA_BASE = 0.45;
export const SPLAT_SIGMA_FLUX_SCALE = 0.5;
export const SPLAT_SIGMA_FLUX_POWER = 0.33;
export const SPLAT_HALO_MUL = 2.4;
export const SPLAT_HALO_FLUX = 0.25;
export const SPLAT_HALO_WEIGHT = 0.035;
export const SPLAT_GAIN = 2.3;
export const SPLAT_CORE_MUL = 1.4;
/** Flux of a magnitude: FLUX_REF * 10^(-FLUX_SLOPE * (m - FLUX_MAG_REF)); below FLUX_CUTOFF a star is dropped. */
export const FLUX_REF = 1.2;
export const FLUX_SLOPE = 0.3;
export const FLUX_MAG_REF = 1.0;
export const FLUX_CUTOFF = 0.006;

/** Per-star display peak, kept under the bloom threshold (0.92, post/bloom.ts) so stars never bloom. */
export const VEIL_STAR_PEAK = 0.88;

/** Baked cloud cube: face edge in texels, and the RGBA8 encoding (g / ENCODE_MAX) ^ (1 / ENCODE_GAMMA). */
export const CUBE_SIZE = 512;
export const GLOW_ENCODE_MAX = 0.3;
export const GLOW_ENCODE_GAMMA = 2.2;

/** Rotation: the sky sits at its REF orientation at T_REF (0 = midnight) and turns TURNS_PER_DAY times a day about The Anchor. */
export const T_REF = 0;
export const TURNS_PER_DAY = 1;
/** The Anchor's pole star (constellation 0, point 0): the rotation axis (az, alt degrees). */
export const ANCHOR_AZ = 0;
export const ANCHOR_ALT = 48;

/** The retail star-dome GfxObj the Veil replaces. */
export const REPLACED_GFX_IDS: readonly number[] = [0x010015EF];

/** Splat footprint: the window reaches SPLAT_RADIUS_MUL halo widths (the reference's R = ceil(halo * 3)). */
export const SPLAT_RADIUS_MUL = 3;
/**
 * Star sigma on the GPU is the reference's sigma (CSS px) times the pixel ratio, floored at this many device
 * pixels so a star never drops below one visible point; under the floor the amplitude is scaled by
 * (sigma * pixelRatio / sigma_dev)^2, which keeps the star's total flux.
 */
export const SPLAT_MIN_SIGMA_DEV = 0.5;
/** Stars below this world altitude (degrees) are not drawn (the reference's altOf(d) < -1 cut). */
export const VEIL_CULL_ALT_DEG = -1;

/** The night base gradient under the clouds (the reference's baseSky): horizon and zenith colour, linear. */
export const BASE_SKY_HORIZON: readonly [number, number, number] = [0.028, 0.038, 0.072];
export const BASE_SKY_ZENITH: readonly [number, number, number] = [0.003, 0.004, 0.011];
/** t = clamp(alt / BASE_SKY_ALT_SPAN, 0, 1); colour = horizon + (zenith - horizon) * t ^ BASE_SKY_POWER. */
export const BASE_SKY_ALT_SPAN = 60;
export const BASE_SKY_POWER = 0.6;

/**
 * Window of a star WITHOUT a halo, in core sigmas (halo stars keep SPLAT_RADIUS_MUL halo widths). At 4 sigma the dropped tail of the
 * brightest halo-less star (flux 0.25) over the darkest sky is under 0.5/255 in display (verify-dreamweave-sky-veil.ts pins it).
 */
export const SPLAT_CORE_RADIUS_MUL = 4;
/** A star fragment adding less than this (display units, every channel) is discarded: it would not move an 8-bit pixel. */
export const SPLAT_DISCARD_BELOW = 0.5 / 255;
/** The point-size ceiling when the GPU's ALIASED_POINT_SIZE_RANGE cannot be read (WebGL2 guarantees at least 1; 64 is common). */
export const POINT_SIZE_FALLBACK_MAX = 64;
