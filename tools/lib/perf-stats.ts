/**
 * Statistics for the perf A/B tools (tools/perf-toggle-ab.ts): order
 * statistics, a seeded PRNG, a bootstrap confidence interval over rounds, and
 * the verdict that says whether a difference is real or noise. Pure functions.
 */

/** mulberry32: a small seeded PRNG, uniform in [0, 1). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates shuffle of a copy, driven by `rand`. */
export function shuffled<T>(items: readonly T[], rand: () => number): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** The p-th percentile (0..100), linear interpolation between ranks. NaN when empty. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return NaN;
  const s = values.slice().sort((a, b) => a - b);
  const rank = (Math.min(100, Math.max(0, p)) / 100) * (s.length - 1);
  const lo = Math.floor(rank), hi = Math.ceil(rank);
  return s[lo] + (s[hi] - s[lo]) * (rank - lo);
}

export const median = (values: readonly number[]): number => percentile(values, 50);

export const mean = (values: readonly number[]): number =>
  values.length === 0 ? NaN : values.reduce((a, b) => a + b, 0) / values.length;

export interface Interval { estimate: number; lo: number; hi: number }

/**
 * Bootstrap 95% CI (percentile method) of the mean of `values`, one value per
 * round (here: a per-round difference). Rounds are resampled with replacement
 * `resamples` times. Non-finite values are dropped; none left gives NaNs.
 */
export function bootstrapCI(values: readonly number[], rand: () => number, resamples = 1000, level = 0.95): Interval {
  const v = values.filter((x) => Number.isFinite(x));
  if (v.length === 0) return { estimate: NaN, lo: NaN, hi: NaN };
  const means: number[] = [];
  for (let r = 0; r < resamples; r++) {
    let sum = 0;
    for (let i = 0; i < v.length; i++) sum += v[Math.floor(rand() * v.length)];
    means.push(sum / v.length);
  }
  const tail = ((1 - level) / 2) * 100;
  return { estimate: mean(v), lo: percentile(means, tail), hi: percentile(means, 100 - tail) };
}

export type Verdict = 'faster' | 'slower' | 'noise';

/**
 * `effect` is B − A, `noise` is A' − A (two slices of the same side). The
 * effect is real only when its CI excludes 0 AND its size exceeds the half-width
 * of the noise floor's CI; otherwise 'noise'. `lowerIsBetter` is true for times
 * (a negative effect is faster) and false for frames per second.
 */
export function verdict(effect: Interval, noise: Interval, lowerIsBetter = true): Verdict {
  if (![effect.estimate, effect.lo, effect.hi, noise.lo, noise.hi].every(Number.isFinite)) return 'noise';
  const excludesZero = effect.lo > 0 || effect.hi < 0;
  const noiseHalfWidth = (noise.hi - noise.lo) / 2;
  if (!excludesZero || Math.abs(effect.estimate) <= noiseHalfWidth) return 'noise';
  return (effect.estimate < 0) === lowerIsBetter ? 'faster' : 'slower';
}

/** Per-round differences of two per-round series (b[i] − a[i]), over the rounds both have. */
export function pairedDiffs(a: readonly number[], b: readonly number[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < Math.min(a.length, b.length); i++) out.push(b[i] - a[i]);
  return out;
}
