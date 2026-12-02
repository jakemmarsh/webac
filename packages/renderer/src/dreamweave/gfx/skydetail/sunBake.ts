/**
 * The sun bake (effect `skydetail`): the owner-approved "S3 Rebuilt + crisp" sun, ported faithfully from the look
 * reference (dw-web-sky-samples sun.mjs, its `rebuilt(u, v, sharp = true, detail = true)` path, 2026-12-02). Every
 * step keeps the reference's arithmetic and order, so the bytes equal the reference's on the same input (tests pin
 * golden values computed by the reference itself).
 *
 * From the retail sun texture (GfxObj 0x01001348, texture 0x0600388d, 128 x 128 R8G8B8), working in its sRGB bytes / 255
 * (no linearization, as the reference) and in source-texel units:
 * - centre: the brightness^4-weighted centroid;
 * - a radial profile in 0.25-texel bins (carry-forward fill of empty bins, 7-bin box smooth), sampled linearly;
 * - EDGE: the first bin radius whose profile luminance is under half of bin 0; within +-4 texels of it the radius is
 *   warped (k = 0.5 + 0.5 |d| / 4), which crisps the core's edge;
 * - an angular ray modulation measured from the source in the r 8..40 band (720 bins, 7-bin circular smooth), ramped
 *   in over r 5..11;
 * - 90 thin streaks (seeded rand(3)), amplitude 0.22, falling off as exp(-r / 22).
 * The result is evaluated at the texel centres of a SUN_BAKE_SIZE square, clamped to [0, 1] and stored as bytes with
 * alpha 255 (the sun's surface is additive and its texture has no alpha). Pure (no three.js).
 */
import { rand } from './moonBake.js';

/** Edge of the baked sun texture. */
export const SUN_BAKE_SIZE = 512;
/** Streak amplitude, the streak falloff radius (source texels) and the streak count / seed. */
export const SUN_STREAK_AMP = 0.22;
export const SUN_STREAK_FALL = 22;
export const SUN_STREAKS = 90;
export const SUN_STREAK_SEED = 3;
/** Core-edge warp half-width (source texels). */
export const SUN_EDGE_BAND = 4;
/** Ray-modulation measurement band (source texels). */
export const SUN_RAY_MIN = 8;
export const SUN_RAY_MAX = 40;

export interface SunBakeResult { width: number; height: number; data: Uint8Array; centre: [number, number]; edge: number }

type V3 = number[];

/** The reference's analysis of a source sun, and its `rebuilt` sampler (u, v in 0..1 of the source texture). */
export function sunModel(src8: { width: number; height: number; data: Uint8Array | Uint8ClampedArray }): {
  rebuilt: (u: number, v: number, sharp: boolean, detail: boolean) => V3; cx: number; cy: number; edge: number;
} {
  const N = src8.width;
  const d = new Float32Array(N * N * 4);
  for (let i = 0; i < N * N * 4; i++) d[i] = src8.data[i] / 255;
  // brightness-weighted centroid of the bright core
  let sx = 0, sy = 0, sw = 0;
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const k = (y * N + x) * 4;
      const L = d[k] + d[k + 1] + d[k + 2];
      const w = Math.pow(L, 4);
      sx += (x + 0.5) * w; sy += (y + 0.5) * w; sw += w;
    }
  }
  if (!(sw > 0)) throw new Error('skydetail: sun texture is black');
  const cx = sx / sw, cy = sy / sw;
  // radial profile, 0.25-texel bins, per channel
  const BIN = 4, RMAX = Math.ceil(N * 0.75) * BIN;
  const prof: number[][] = [...Array(RMAX)].map(() => [0, 0, 0, 0]);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const r = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      const b = Math.min(RMAX - 1, Math.floor(r * BIN));
      const k = (y * N + x) * 4;
      for (let c = 0; c < 3; c++) prof[b][c] += d[k + c];
      prof[b][3]++;
    }
  }
  // fill/smooth bins
  let last: V3 = [0, 0, 0];
  const P0 = prof.map((p) => { if (p[3]) { last = [p[0] / p[3], p[1] / p[3], p[2] / p[3]]; } return last.slice(); });
  const Ps = P0.map((_, i) => {
    const a = [0, 0, 0];
    let n = 0;
    for (let j = -3; j <= 3; j++) { const q = P0[Math.min(P0.length - 1, Math.max(0, i + j))]; for (let c = 0; c < 3; c++) a[c] += q[c]; n++; }
    return a.map((v) => v / n);
  });
  const prAt = (r: number): V3 => {
    const f = r * BIN, i = Math.floor(f), t = f - i;
    const a = Ps[Math.min(Ps.length - 1, i)], b = Ps[Math.min(Ps.length - 1, i + 1)];
    return a.map((v, c) => v + (b[c] - v) * t);
  };
  // angular ray modulation measured in the halo band
  const AB = 720, ray = new Float64Array(AB), rc = new Float64Array(AB);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const dx = x + 0.5 - cx, dy = y + 0.5 - cy, r = Math.hypot(dx, dy);
      if (r < SUN_RAY_MIN || r > SUN_RAY_MAX) continue;
      const k = (y * N + x) * 4;
      const L = d[k] + d[k + 1] + d[k + 2];
      const pl = prAt(r);
      const PL = pl[0] + pl[1] + pl[2];
      if (PL < 0.02) continue;
      const a = Math.floor(((Math.atan2(dy, dx) + Math.PI) / (2 * Math.PI)) * AB) % AB;
      ray[a] += L / PL; rc[a]++;
    }
  }
  const rm: number[] = [];
  for (let i = 0; i < AB; i++) rm.push(rc[i] ? ray[i] / rc[i] : 1);
  const rsm = rm.map((_, i) => { let s = 0; for (let j = -3; j <= 3; j++) s += rm[(i + j + AB) % AB]; return s / 7; });
  const rayAt = (th: number): number => {
    const f = ((th + Math.PI) / (2 * Math.PI)) * AB, i = Math.floor(f), t = f - i;
    return rsm[((i % AB) + AB) % AB] * (1 - t) + rsm[(((i + 1) % AB) + AB) % AB] * t;
  };
  let EDGE = 0;
  {
    const L0 = Ps[0][0] + Ps[0][1] + Ps[0][2];
    for (let i = 0; i < Ps.length; i++) { const L = Ps[i][0] + Ps[i][1] + Ps[i][2]; if (L < L0 * 0.5) { EDGE = i / BIN; break; } }
  }
  const R = rand(SUN_STREAK_SEED);
  const streaks = [...Array(SUN_STREAKS)].map(() => ({ a: R() * Math.PI * 2, w: 0.004 + R() * 0.01, s: 0.25 + R() * 0.75 }));
  const rebuilt = (u: number, v: number, sharp: boolean, detail: boolean): V3 => {
    const px = u * N, py = v * N;
    const dx = px - cx, dy = py - cy;
    let r = Math.hypot(dx, dy);
    const th = Math.atan2(dy, dx);
    if (sharp) { const E = EDGE, b = SUN_EDGE_BAND; const dd = r - E; if (Math.abs(dd) < b) { const k = 0.5 + 0.5 * Math.abs(dd) / b; r = E + dd * k; } }
    const p = prAt(r);
    let m = 1 + (rayAt(th) - 1) * Math.min(1, Math.max(0, (r - 5) / 6));
    if (detail) {
      let s = 0;
      for (const q of streaks) { const dd = Math.abs(((th - q.a + Math.PI * 3) % (Math.PI * 2)) - Math.PI); s += q.s * Math.exp(-(dd * dd) / (2 * q.w * q.w)); }
      const fall = Math.exp(-r / SUN_STREAK_FALL) * Math.min(1, Math.max(0, (r - 6) / 5));
      m += SUN_STREAK_AMP * s * fall;
    }
    return p.map((val) => val * m);
  };
  return { rebuilt, cx, cy, edge: EDGE };
}

/** The whole bake: the retail sun's RGBA8 (sRGB bytes) in, SUN_BAKE_SIZE square RGBA8 out (rebuilt + crisp, alpha 255). */
export function bakeSun(src8: { width: number; height: number; data: Uint8Array | Uint8ClampedArray }, size = SUN_BAKE_SIZE): SunBakeResult {
  if (src8.width !== src8.height || src8.width < 2) throw new Error(`skydetail: sun texture must be square (${src8.width}x${src8.height})`);
  if (src8.data.length < src8.width * src8.height * 4) throw new Error('skydetail: sun data too short');
  const model = sunModel(src8);
  const out = new Uint8Array(size * size * 4);
  const q = (v: number): number => Math.round(Math.min(1, Math.max(0, v)) * 255);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const c = model.rebuilt((x + 0.5) / size, (y + 0.5) / size, true, true);
      const k = (y * size + x) * 4;
      out[k] = q(c[0]); out[k + 1] = q(c[1]); out[k + 2] = q(c[2]); out[k + 3] = 255;
    }
  }
  return { width: size, height: size, data: out, centre: [model.cx, model.cy], edge: model.edge };
}
