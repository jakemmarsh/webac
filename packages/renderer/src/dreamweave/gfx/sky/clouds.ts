/**
 * The Veil's diffuse clouds: value-noise fbm, the cloud density and glow, and the cube bake. Ported verbatim
 * from the approved reference renderer (same arithmetic order, float64). Directions are REF-frame unit vectors.
 */
import {
  CUBE_SIZE, GLOW_ENCODE_GAMMA, GLOW_ENCODE_MAX, VEIL_CLOUDS, VEIL_DENSITY_PEAK, VEIL_GLOW_GAIN, VEIL_GLOW_REACH,
} from './constants.js';
import { dirAzAlt, dot, norm, type Vec3 } from './skyMath.js';

export function hash3(x: number, y: number, z: number): number {
  let h = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(z, 2147483647);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
export const fade = (t: number): number => t * t * (3 - 2 * t);
export function vnoise(x: number, y: number, z: number): number {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const xf = fade(x - xi), yf = fade(y - yi), zf = fade(z - zi);
  const l = (a: number, b: number, t: number): number => a + (b - a) * t;
  const c = (dx: number, dy: number, dz: number): number => hash3(xi + dx, yi + dy, zi + dz);
  return l(l(l(c(0,0,0), c(1,0,0), xf), l(c(0,1,0), c(1,1,0), xf), yf), l(l(c(0,0,1), c(1,0,1), xf), l(c(0,1,1), c(1,1,1), xf), yf), zf);
}
export function fbm(x: number, y: number, z: number, oct = 5): number {
  let s = 0, a = 0.5, f = 1, n = 0;
  for (let i = 0; i < oct; i++) { s += a * vnoise(x * f + i * 17.1, y * f - i * 9.3, z * f + i * 3.7); n += a; a *= 0.5; f *= 2.03; }
  return s / n;
}

interface ResolvedCloud { readonly c: Vec3; readonly r: number; readonly col: readonly [number, number, number]; readonly s: number }
const CLOUDS: readonly ResolvedCloud[] = VEIL_CLOUDS.map((k) => ({ c: norm(dirAzAlt(k.az, k.alt)), r: k.r, col: k.col, s: k.s }));

/** Star-density weight: the max over the clouds of exp(-(a / r)^2) * VEIL_DENSITY_PEAK. */
export function veilDensity(d: readonly number[]): { core: number } {
  let m = 0;
  for (const c of CLOUDS) { const a = Math.acos(Math.min(1, dot(d, c.c))); m = Math.max(m, Math.exp(-(a * a) / (c.r * c.r)) * VEIL_DENSITY_PEAK); }
  return { core: m };
}

/** Linear cloud glow (r, g, b) in direction d. */
export function veilGlow(d: readonly number[]): Vec3 {
  const out: Vec3 = [0, 0, 0];
  for (const c of CLOUDS) {
    const a = Math.acos(Math.min(1, dot(d, c.c)));
    if (a > c.r * VEIL_GLOW_REACH) continue;
    const wx = fbm(d[0] * 3 + c.s, d[1] * 3, d[2] * 3, 3), wy = fbm(d[0] * 3, d[1] * 3 + c.s, d[2] * 3, 3);
    const q = [d[0] + 0.5 * (wx - 0.5), d[1] + 0.5 * (wy - 0.5), d[2]];
    const n = fbm(q[0] * 5 + c.s * 7, q[1] * 5, q[2] * 5, 6);
    const fil = Math.pow(Math.max(0, 1 - Math.abs(fbm(q[0] * 9, q[1] * 9 + c.s, q[2] * 9, 4) - 0.5) * 4), 3);
    const fall = Math.exp(-(a * a) / (c.r * c.r));
    const lum = fall * (Math.pow(n, 2.2) * 1.6 + fil * 0.5);
    for (let k = 0; k < 3; k++) out[k] += c.col[k] * lum * VEIL_GLOW_GAIN;
  }
  return out;
}

/** Cube face indices in the WebGL order: +X, -X, +Y, -Y, +Z, -Z. */
export type CubeFace = 0 | 1 | 2 | 3 | 4 | 5;

/**
 * The direction a cube-map texel looks along: the WebGL cube-face table (GL spec, major axis + sc/tc) applied
 * to the REF components directly, so the cube is indexed by REF direction. s, t in [0,1], t = 0 the first
 * memory row. Unit length.
 */
export function faceDir(face: CubeFace, s: number, t: number): Vec3 {
  const u = 2 * s - 1, v = 2 * t - 1;
  switch (face) {
    case 0: return norm([1, -v, -u]);
    case 1: return norm([-1, -v, u]);
    case 2: return norm([u, 1, v]);
    case 3: return norm([u, -1, -v]);
    case 4: return norm([u, -v, 1]);
    default: return norm([-u, -v, -1]);
  }
}

/** Linear glow -> RGBA8 byte: ((g / GLOW_ENCODE_MAX) clamped to 0..1) ^ (1 / GLOW_ENCODE_GAMMA), rounded. */
export function encodeGlow(g: number): number {
  const x = Math.min(1, Math.max(0, g / GLOW_ENCODE_MAX));
  return Math.round(255 * Math.pow(x, 1 / GLOW_ENCODE_GAMMA));
}
/** The inverse of encodeGlow (to the quantisation step). */
export function decodeGlow(byte: number): number {
  return Math.pow(byte / 255, GLOW_ENCODE_GAMMA) * GLOW_ENCODE_MAX;
}

/** Bake the six cube faces (size x size RGBA8 each, row 0 = t 0), face order as CubeFace. Alpha is 255. */
export function bakeFaces(size: number = CUBE_SIZE): Uint8Array[] {
  const faces: Uint8Array[] = [];
  for (let f = 0; f < 6; f++) {
    const px = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const g = veilGlow(faceDir(f as CubeFace, (x + 0.5) / size, (y + 0.5) / size));
        const i = (y * size + x) * 4;
        px[i] = encodeGlow(g[0]); px[i + 1] = encodeGlow(g[1]); px[i + 2] = encodeGlow(g[2]); px[i + 3] = 255;
      }
    }
    faces.push(px);
  }
  return faces;
}
