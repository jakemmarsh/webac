/**
 * The Veil's per-star vertex data, three.js-free so the bake worker can build it (veilBake.worker.ts) along with the
 * cloud cube. Stars under FLUX_CUTOFF are dropped, as the reference does.
 */
import type { StarCatalog } from './catalog.js';
import {
  FLUX_CUTOFF, FLUX_MAG_REF, FLUX_REF, FLUX_SLOPE, SPLAT_CORE_MUL, SPLAT_GAIN, SPLAT_HALO_FLUX, SPLAT_SIGMA_BASE,
  SPLAT_SIGMA_FLUX_POWER, SPLAT_SIGMA_FLUX_SCALE,
} from './constants.js';

/** A star's flux from its magnitude (the reference). */
export function starFlux(mag: number): number {
  return FLUX_REF * Math.pow(10, -FLUX_SLOPE * (mag - FLUX_MAG_REF));
}

/** The reference's sharp-splat sigma (CSS px) for a flux. */
export function splatSigma(flux: number): number {
  return SPLAT_SIGMA_BASE + SPLAT_SIGMA_FLUX_SCALE * Math.pow(flux, SPLAT_SIGMA_FLUX_POWER);
}

/** The per-star vertex data (stars under FLUX_CUTOFF dropped, as the reference does). */
export interface VeilStars {
  readonly count: number;
  /** REF direction per star. */
  readonly dir: Float32Array;
  /** colour * flux * SPLAT_CORE_MUL * SPLAT_GAIN per star (the splat's peak before the footprint). */
  readonly color: Float32Array;
  /** sigma in CSS px. */
  readonly sigma: Float32Array;
  /** 1 when the star has a halo (flux > SPLAT_HALO_FLUX). */
  readonly halo: Float32Array;
}

export function prepareStars(cat: StarCatalog): VeilStars {
  const keep: number[] = [];
  for (let i = 0; i < cat.count; i++) if (starFlux(cat.mag[i]) >= FLUX_CUTOFF) keep.push(i);
  const n = keep.length;
  const dir = new Float32Array(n * 3), color = new Float32Array(n * 3), sigma = new Float32Array(n), halo = new Float32Array(n);
  for (let j = 0; j < n; j++) {
    const i = keep[j];
    const flux = starFlux(cat.mag[i]);
    const k = flux * SPLAT_CORE_MUL * SPLAT_GAIN;
    for (let c = 0; c < 3; c++) { dir[j * 3 + c] = cat.dir[i * 3 + c]; color[j * 3 + c] = cat.rgb[i * 3 + c] * k; }
    sigma[j] = splatSigma(flux);
    halo[j] = flux > SPLAT_HALO_FLUX ? 1 : 0;
  }
  return { count: n, dir, color, sigma, halo };
}
