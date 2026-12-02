/**
 * The Veil's star catalog, ported line-for-line from the approved reference renderer (veil variant): the same
 * generator, the same draw order. Pure and deterministic. Directions are REF-frame unit vectors.
 */
import { CONST } from './constellations.js';
import {
  PAL, VEIL_CLUSTER_ALT, VEIL_CLUSTER_AZ, VEIL_CLUSTER_COUNT, VEIL_CLUSTER_SPAN_X, VEIL_CLUSTER_SPAN_Y, VEIL_EXTRA_BRIGHT_COUNT,
  VEIL_FIELD_DENSITY_BOOST, VEIL_FIELD_MAX_TRIES, VEIL_FIELD_STAR_COUNT, VEIL_FIELD_WEIGHT_FLOOR, VEIL_FIELD_WEIGHT_SPAN,
  VEIL_MAG_FAINT, VEIL_MAG_POWER, VEIL_MAG_RANGE, VEIL_SEED, VEIL_SEED_MUL,
} from './constants.js';
import { veilDensity } from './clouds.js';
import { altOf, azOf, dirAzAlt, tangentDir, type Vec3 } from './skyMath.js';

export { dirAzAlt, tangentDir };

/** mulberry32 (the reference's `mulberry`). */
export function mulberry(a: number): () => number {
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** Star colour t in 0..1 along PAL -> linear-ish rgb 0..1. */
export function starColor(t: number): Vec3 {
  const x = t * (PAL.length - 1), i = Math.min(PAL.length - 2, Math.floor(x)), f = x - i;
  return PAL[i].map((v, k) => (v + (PAL[i + 1][k] - v) * f) / 255) as Vec3;
}

/** One constellation figure: where its stars sit in the catalog and which star pairs are joined. */
export interface FigureSpan { readonly name: string; readonly first: number; readonly count: number; readonly lines: readonly (readonly [number, number])[] }

export interface StarCatalog {
  readonly count: number;
  /** x, y, z per star (REF frame, unit length). */
  readonly dir: Float64Array;
  readonly mag: Float64Array;
  /** r, g, b per star, 0..1. */
  readonly rgb: Float64Array;
  /** The figures are the LAST stars of the catalog, in CONST order. */
  readonly figures: readonly FigureSpan[];
}

interface Star { d: Vec3; m: number; c: Vec3 }

export function buildCatalog(): StarCatalog {
  const rnd = mulberry(VEIL_SEED * VEIL_SEED_MUL + 1);
  const stars: Star[] = [];
  // field stars: magnitude ~ power law, density boosted toward the diffuse structure
  let tries = 0;
  while (stars.length < VEIL_FIELD_STAR_COUNT && tries < VEIL_FIELD_MAX_TRIES) {
    tries++;
    const z = rnd() * 2 - 1, t = rnd() * Math.PI * 2, r = Math.sqrt(1 - z * z);
    const d: Vec3 = [r * Math.cos(t), r * Math.sin(t), z];
    const w = VEIL_FIELD_WEIGHT_FLOOR + VEIL_FIELD_WEIGHT_SPAN * Math.min(1, veilDensity(d).core * VEIL_FIELD_DENSITY_BOOST);
    if (rnd() > w) continue;
    const m = VEIL_MAG_FAINT - VEIL_MAG_RANGE * Math.pow(rnd(), VEIL_MAG_POWER); // mostly faint
    stars.push({ d, m, c: starColor(Math.min(1, Math.max(0, 0.45 + (rnd() - 0.5) * 0.9 * (rnd() < 0.3 ? 1.6 : 1)))) });
  }
  // a few non-constellation bright stars so the figures are not the ONLY bright points
  for (let i = 0; i < VEIL_EXTRA_BRIGHT_COUNT; i++) { const z = rnd() * 2 - 1, t = rnd() * Math.PI * 2, r = Math.sqrt(1 - z * z); stars.push({ d: [r * Math.cos(t), r * Math.sin(t), z], m: 2.4 + rnd() * 0.9, c: starColor(rnd()) }); }
  // a tight cluster
  const cl = dirAzAlt(VEIL_CLUSTER_AZ, VEIL_CLUSTER_ALT);
  for (let i = 0; i < VEIL_CLUSTER_COUNT; i++) stars.push({ d: tangentDir(azOf(cl), altOf(cl), (rnd() - 0.5) * VEIL_CLUSTER_SPAN_X, (rnd() - 0.5) * VEIL_CLUSTER_SPAN_Y), m: 3.4 + rnd() * 2.6, c: starColor(0.1 + rnd() * 0.2) });
  const figures: FigureSpan[] = [];
  for (const f of CONST) {
    const first = stars.length;
    for (const p of f.pts) stars.push({ d: tangentDir(f.az, f.alt, p[0], p[1], f.rot), m: p[2], c: starColor(p[3]) });
    figures.push({ name: f.name, first, count: f.pts.length, lines: f.lines });
  }
  const n = stars.length;
  const dir = new Float64Array(n * 3), mag = new Float64Array(n), rgb = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    const s = stars[i];
    dir[i * 3] = s.d[0]; dir[i * 3 + 1] = s.d[1]; dir[i * 3 + 2] = s.d[2];
    mag[i] = s.m;
    rgb[i * 3] = s.c[0]; rgb[i * 3 + 1] = s.c[1]; rgb[i * 3 + 2] = s.c[2];
  }
  return { count: n, dir, mag, rgb, figures };
}
