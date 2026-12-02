/**
 * The moon disc bake (effect `skydetail`): the owner-approved "M2 Clean + detail" look, ported faithfully from the
 * look reference (dw-web-sky-samples moons.mjs with its helpers lib.mjs, 2026-12-02). Every helper below keeps the
 * reference's arithmetic and operation order (Float32Array images, the same integer hash, the same fbm and PRNG), so
 * the bake is deterministic and its bytes equal the reference's on the same input (tests pin golden values computed
 * by the reference itself).
 *
 * In LINEAR colour:
 *   src   = dilate(toLin(palette-decoded disc), 8)
 *   sharp = unsharp(opaque(src), sigma 1.4, amount 0.55)
 *   big   = detail(unsharp(upscale2(sharp), sigma 1.0, amount 0.35), fit, seed, craters)
 * then the colour is encoded to sRGB bytes and the alpha is the analytic anti-aliased circle of discFit (the
 * centroid and the radius sqrt(n / pi) of the 1-bit retail alpha), supersampled 6 x 6 per texel at the baked size,
 * so the rim feathers over about one texel. The retail dark-side speckles (Moon A) and green crosshatch (Moon B) are
 * part of the source colour and are kept.
 *
 * Pure (no three.js), so the worker (moonBake.worker.ts) and the main-thread fallback share it.
 */

/** A float image, 4 channels per texel (the reference's {w, h, d}). */
export interface FImage { w: number; h: number; d: Float32Array }

/** One moon's bake parameters (the reference's per-moon seed and crater count). */
export interface MoonBakeParams { seed: number; craters: number }

/** The reference's per-moon parameters: Moon A (GfxObj 0x01001f67) 5 / 900, Moon B (0x01001f6a) 9 / 0. */
export const MOON_BAKE_PARAMS: Readonly<Record<number, MoonBakeParams>> = Object.freeze({
  0x01001f67: Object.freeze({ seed: 5, craters: 900 }),
  0x01001f6a: Object.freeze({ seed: 9, craters: 0 }),
});

/** Dilate iterations, unsharp sigmas and amounts of the M2 path. */
export const MOON_DILATE = 8;
export const MOON_SHARP_SIGMA = 1.4;
export const MOON_SHARP_AMOUNT = 0.55;
export const MOON_BIG_SIGMA = 1.0;
export const MOON_BIG_AMOUNT = 0.35;
/** Supersamples per axis of the anti-aliased rim. */
export const MOON_AA_SS = 6;

/** The disc fit: centre (uv) and radius (fraction of the width). */
export interface DiscFit { cx: number; cy: number; r: number }

/** The bake's output: straight-alpha RGBA8, colour sRGB-encoded, `size` = 2 x the source width. */
export interface MoonBakeResult { width: number; height: number; data: Uint8Array; fit: DiscFit }

function make(w: number, h: number, fill: number[] = [0, 0, 0, 1]): FImage {
  const d = new Float32Array(w * h * 4);
  for (let i = 0; i < w * h; i++) d.set(fill, i * 4);
  return { w, h, d };
}

const s2l = (c: number): number => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const l2s = (c: number): number => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);

/** RGBA8 bytes as the reference's load() reads a PNG: each channel / 255 into a Float32Array. */
export function fromBytes(w: number, h: number, bytes: Uint8Array | Uint8ClampedArray): FImage {
  const n = w * h;
  const f = new Float32Array(n * 4);
  for (let i = 0; i < n * 4; i++) f[i] = bytes[i] / 255;
  return { w, h, d: f };
}

export function toLin(img: FImage): FImage {
  const o = { ...img, d: new Float32Array(img.d) };
  for (let i = 0; i < o.d.length; i++) if (i % 4 !== 3) o.d[i] = s2l(o.d[i]);
  return o;
}

/** Premultiplied bilinear sample, clamp (lib.mjs sample). */
function sample(img: FImage, u: number, v: number, out: number[]): number[] {
  const x = u * img.w - 0.5, y = v * img.h - 0.5;
  const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
  out[0] = out[1] = out[2] = out[3] = 0;
  for (let j = 0; j < 2; j++) {
    for (let i = 0; i < 2; i++) {
      const xx = Math.min(img.w - 1, Math.max(0, x0 + i)), yy = Math.min(img.h - 1, Math.max(0, y0 + j));
      const wgt = (i ? fx : 1 - fx) * (j ? fy : 1 - fy);
      const k = (yy * img.w + xx) * 4;
      const a = img.d[k + 3];
      out[0] += img.d[k] * a * wgt; out[1] += img.d[k + 1] * a * wgt; out[2] += img.d[k + 2] * a * wgt; out[3] += a * wgt;
    }
  }
  return out;
}

/** Separable gaussian on rgb + a (lib.mjs blur). */
function blur(img: FImage, rad: number): FImage {
  const sig = rad, R = Math.ceil(sig * 3), ker: number[] = [];
  let s = 0;
  for (let i = -R; i <= R; i++) { const v = Math.exp(-i * i / (2 * sig * sig)); ker.push(v); s += v; }
  ker.forEach((v, i) => { ker[i] = v / s; });
  const pass = (src: FImage, dx: number, dy: number): FImage => {
    const o = { ...src, d: new Float32Array(src.d.length) };
    for (let y = 0; y < src.h; y++) {
      for (let x = 0; x < src.w; x++) {
        for (let c = 0; c < 4; c++) {
          let acc = 0;
          for (let i = -R; i <= R; i++) {
            const xx = Math.min(src.w - 1, Math.max(0, x + i * dx)), yy = Math.min(src.h - 1, Math.max(0, y + i * dy));
            acc += src.d[(yy * src.w + xx) * 4 + c] * ker[i + R];
          }
          o.d[(y * src.w + x) * 4 + c] = acc;
        }
      }
    }
    return o;
  };
  return pass(pass(img, 1, 0), 0, 1);
}

/* eslint-disable no-bitwise */
/** The reference's integer hash. Deliberately plain `*` and `| 0` (not Math.imul): the bytes must match lib.mjs h2. */
function h2(x: number, y: number, s: number): number {
  let n = (x * 374761393 + y * 668265263 + s * 1442695041) | 0;
  n = (n ^ (n >>> 13)) * 1274126177 | 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

export function vnoise(x: number, y: number, s: number): number {
  const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const a = h2(x0, y0, s), b = h2(x0 + 1, y0, s), c = h2(x0, y0 + 1, s), d = h2(x0 + 1, y0 + 1, s);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

export function fbm(x: number, y: number, s: number, oct = 4): number {
  let v = 0, amp = 0.5, f = 1, t = 0;
  for (let o = 0; o < oct; o++) { v += amp * (vnoise(x * f, y * f, s + o * 17) * 2 - 1); t += amp; amp *= 0.5; f *= 2; }
  return v / t;
}

/** The reference's seeded PRNG (mulberry32). */
export function rand(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/* eslint-enable no-bitwise */

/** Centroid and equal-area radius of the alpha > 0.5 texels (moons.mjs discFit). */
export function discFit(img: FImage): DiscFit {
  let n = 0, sx = 0, sy = 0;
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) if (img.d[(y * img.w + x) * 4 + 3] > 0.5) { n++; sx += x + 0.5; sy += y + 0.5; }
  }
  return { cx: sx / n / img.w, cy: sy / n / img.h, r: Math.sqrt(n / Math.PI) / img.w };
}

/**
 * Fill transparent texels from their opaque neighbours (moons.mjs dilate). The reference marks a filled texel with
 * alpha 1e-6 and its final reset compares the Float32 value with the double 1e-6, which never matches; the M2 path
 * makes the image opaque right after, so that has no effect, and the port keeps it as written.
 */
export function dilate(img: FImage, it = 6): FImage {
  let cur = img;
  for (let n = 0; n < it; n++) {
    const o = { ...cur, d: new Float32Array(cur.d) };
    for (let y = 0; y < cur.h; y++) {
      for (let x = 0; x < cur.w; x++) {
        const k = (y * cur.w + x) * 4;
        if (cur.d[k + 3] > 0) continue;
        let r = 0, g = 0, b = 0, c = 0;
        for (const [dx, dy] of NEIGHBOURS) {
          const X = x + dx, Y = y + dy;
          if (X < 0 || Y < 0 || X >= cur.w || Y >= cur.h) continue;
          const K = (Y * cur.w + X) * 4;
          if (cur.d[K + 3] > 0) { r += cur.d[K]; g += cur.d[K + 1]; b += cur.d[K + 2]; c++; }
        }
        if (c) { o.d[k] = r / c; o.d[k + 1] = g / c; o.d[k + 2] = b / c; o.d[k + 3] = 1e-6; }
      }
    }
    cur = o;
  }
  for (let i = 3; i < cur.d.length; i += 4) if (cur.d[i] === 1e-6) cur.d[i] = 0;
  return cur;
}
const NEIGHBOURS: ReadonlyArray<readonly [number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1]];

export function opaque(img: FImage): FImage {
  const o = { ...img, d: new Float32Array(img.d) };
  for (let i = 3; i < o.d.length; i += 4) o.d[i] = 1;
  return o;
}

export function unsharp(img: FImage, sig: number, amt: number): FImage {
  const b = blur(img, sig);
  const o = { ...img, d: new Float32Array(img.d) };
  for (let i = 0; i < o.d.length; i++) if (i % 4 !== 3) o.d[i] = Math.max(0, img.d[i] + (img.d[i] - b.d[i]) * amt);
  return o;
}

/** 2x bilinear upscale of a square image (moons.mjs upscale2). */
export function upscale2(img: FImage): FImage {
  const W = img.w * 2, o = make(W, W, [0, 0, 0, 1]);
  const t = [0, 0, 0, 0];
  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      sample(img, (x + 0.5) / W, (y + 0.5) / W, t);
      const k = (y * W + x) * 4;
      o.d[k] = t[0] / (t[3] || 1); o.d[k + 1] = t[1] / (t[3] || 1); o.d[k + 2] = t[2] / (t[3] || 1); o.d[k + 3] = 1;
    }
  }
  return o;
}

/** Synthesized fine grain (fbm at 1 / 3.5 texel) and, when `craters` > 0, small craters inside the disc (moons.mjs detail). */
export function detail(img: FImage, fit: DiscFit, seed: number, craters: number): FImage {
  const W = img.w, R = rand(seed);
  const o = { ...img, d: new Float32Array(img.d) };
  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      const k = (y * W + x) * 4;
      const n = fbm(x / 3.5, y / 3.5, seed, 3);
      const m = 1 + 0.16 * n;
      for (let c = 0; c < 3; c++) o.d[k + c] = img.d[k + c] * m;
    }
  }
  if (craters) {
    for (let i = 0; i < craters; i++) {
      const a = R() * Math.PI * 2, rr = Math.sqrt(R()) * fit.r * W * 0.97;
      const cx = fit.cx * W + Math.cos(a) * rr, cy = fit.cy * W + Math.sin(a) * rr;
      const cr = 1.2 + Math.pow(R(), 3) * 7;
      const x0 = Math.floor(cx - cr * 1.6), x1 = Math.ceil(cx + cr * 1.6), y0 = Math.floor(cy - cr * 1.6), y1 = Math.ceil(cy + cr * 1.6);
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          if (x < 0 || y < 0 || x >= W || y >= W) continue;
          const dx = (x + 0.5 - cx) / cr, dy = (y + 0.5 - cy) / cr, d = Math.hypot(dx, dy);
          let m = 1;
          if (d < 1) { m = 1 - 0.28 * (1 - d * d) + 0.22 * dx * (1 - d); } else if (d < 1.5) { const rim = 1 - (d - 1) / 0.5; m = 1 + 0.18 * rim * (dx > 0 ? 1 : 0.4); }
          const k = (y * W + x) * 4;
          for (let c = 0; c < 3; c++) o.d[k + c] *= m;
        }
      }
    }
  }
  return o;
}

/** The anti-aliased circle's coverage at texel (x, y) of an S x S image (moons.mjs aaDisc's alpha). */
export function aaCoverage(fit: DiscFit, S: number, x: number, y: number, ss = MOON_AA_SS): number {
  let c = 0;
  for (let j = 0; j < ss; j++) {
    for (let i = 0; i < ss; i++) {
      const u = (x + (i + 0.5) / ss) / S - fit.cx, v = (y + (j + 0.5) / ss) / S - fit.cy;
      if (u * u + v * v <= fit.r * fit.r) c++;
    }
  }
  return c / (ss * ss);
}

/** The M2 linear image (`big`) and the fit, before encoding. */
export function moonBakeLinear(src8: { width: number; height: number; data: Uint8Array | Uint8ClampedArray }, p: MoonBakeParams): { big: FImage; fit: DiscFit } {
  const raw = toLin(fromBytes(src8.width, src8.height, src8.data));
  const fit = discFit(raw);
  const src = dilate(raw, MOON_DILATE);
  const sharp = unsharp(opaque(src), MOON_SHARP_SIGMA, MOON_SHARP_AMOUNT);
  const big = detail(unsharp(upscale2(sharp), MOON_BIG_SIGMA, MOON_BIG_AMOUNT), fit, p.seed, p.craters);
  return { big, fit };
}

/**
 * The whole bake: palette-decoded RGBA8 disc in (sRGB bytes, 1-bit alpha), RGBA8 out at twice the size: colour as
 * sRGB bytes (the reference's toSrgb then save rounding), alpha the anti-aliased circle. Throws on a non-square or
 * empty-alpha source (there is no disc to fit).
 */
export function bakeMoon(src8: { width: number; height: number; data: Uint8Array | Uint8ClampedArray }, p: MoonBakeParams): MoonBakeResult {
  if (src8.width !== src8.height || src8.width < 2) throw new Error(`skydetail: moon disc must be square (${src8.width}x${src8.height})`);
  if (src8.data.length < src8.width * src8.height * 4) throw new Error('skydetail: moon disc data too short');
  const { big, fit } = moonBakeLinear(src8, p);
  if (!Number.isFinite(fit.cx) || !(fit.r > 0)) throw new Error('skydetail: moon disc has no opaque texels');
  const S = big.w;
  const out = new Uint8Array(S * S * 4);
  // The reference stores toSrgb's result (and aaDisc's alpha) in a Float32Array before save() rounds it: fround both.
  const enc = (v: number): number => Math.max(0, Math.min(255, Math.round(Math.fround(l2s(Math.max(0, v))) * 255)));
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const k = (y * S + x) * 4;
      out[k] = enc(big.d[k]); out[k + 1] = enc(big.d[k + 1]); out[k + 2] = enc(big.d[k + 2]);
      out[k + 3] = Math.max(0, Math.min(255, Math.round(Math.fround(aaCoverage(fit, S, x, y)) * 255)));
    }
  }
  return { width: S, height: S, data: out, fit };
}

/** FNV-1a 32 over bytes (tests and the debug report fingerprint a bake with it). */
export function fnv1a(bytes: Uint8Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) { h ^= bytes[i]; h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}
