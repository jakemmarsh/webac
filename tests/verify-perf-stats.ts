/**
 * tools/lib/perf-stats — the statistics behind tools/perf-toggle-ab.ts:
 * order statistics, the seeded PRNG, the bootstrap CI over rounds and the
 * real-or-noise verdict. Deterministic: every random draw is seeded.
 */
import { describe, it, expect } from 'vitest';
import { bootstrapCI, mean, median, pairedDiffs, percentile, seededRandom, shuffled, verdict } from '../tools/lib/perf-stats.js';

describe('order statistics', () => {
  it('median of odd and even counts, unsorted input left untouched', () => {
    const v = [5, 1, 3];
    expect(median(v)).toBe(3);
    expect(v).toEqual([5, 1, 3]);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
  it('percentile interpolates between ranks and clamps p', () => {
    const v = [10, 20, 30, 40, 50];
    expect(percentile(v, 0)).toBe(10);
    expect(percentile(v, 100)).toBe(50);
    expect(percentile(v, 95)).toBeCloseTo(48, 10);
    expect(percentile(v, 25)).toBe(20);
    expect(percentile(v, 150)).toBe(50);
    expect(percentile([7], 95)).toBe(7);
  });
  it('empty input gives NaN, not a throw', () => {
    expect(median([])).toBeNaN();
    expect(percentile([], 95)).toBeNaN();
    expect(mean([])).toBeNaN();
  });
});

describe('seeded PRNG and shuffle', () => {
  it('the same seed gives the same stream, another seed a different one, all in [0, 1)', () => {
    const a = seededRandom(42), b = seededRandom(42), c = seededRandom(43);
    const sa = Array.from({ length: 50 }, a), sb = Array.from({ length: 50 }, b), sc = Array.from({ length: 50 }, c);
    expect(sa).toEqual(sb);
    expect(sa).not.toEqual(sc);
    expect(sa.every((x) => x >= 0 && x < 1)).toBe(true);
  });
  it('shuffled keeps the items, copies, and is reproducible; every order of three turns up', () => {
    const items = ['A', "A'", 'B'];
    const r1 = seededRandom(7), r2 = seededRandom(7);
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const s = shuffled(items, r1);
      expect(s).toEqual(shuffled(items, r2));
      expect(s.slice().sort()).toEqual(items.slice().sort());
      seen.add(s.join(' '));
    }
    expect(items).toEqual(['A', "A'", 'B']);
    expect(seen.size).toBe(6);
  });
});

describe('bootstrap CI over rounds', () => {
  it('is reproducible for a seed and brackets the mean', () => {
    const d = [-1.2, -0.8, -1.1, -0.9, -1.3, -1.0];
    const a = bootstrapCI(d, seededRandom(1)), b = bootstrapCI(d, seededRandom(1));
    expect(a).toEqual(b);
    expect(a.estimate).toBeCloseTo(-1.05, 10);
    expect(a.lo).toBeLessThanOrEqual(a.estimate);
    expect(a.hi).toBeGreaterThanOrEqual(a.estimate);
    expect(a.lo).toBeGreaterThanOrEqual(-1.3);
    expect(a.hi).toBeLessThanOrEqual(-0.8);
  });
  it('identical rounds give a zero-width interval', () => {
    expect(bootstrapCI([2, 2, 2, 2], seededRandom(3))).toEqual({ estimate: 2, lo: 2, hi: 2 });
  });
  it('a wider spread gives a wider interval', () => {
    const tight = bootstrapCI([0.9, 1.0, 1.1, 1.0, 0.95, 1.05], seededRandom(5));
    const wide = bootstrapCI([-2, 4, 1, -1, 3, 1], seededRandom(5));
    expect(wide.hi - wide.lo).toBeGreaterThan(tight.hi - tight.lo);
  });
  it('drops non-finite rounds; nothing left gives NaNs', () => {
    expect(bootstrapCI([NaN, 3, 3], seededRandom(1))).toEqual({ estimate: 3, lo: 3, hi: 3 });
    const none = bootstrapCI([NaN], seededRandom(1));
    expect(none.estimate).toBeNaN();
    expect(none.lo).toBeNaN();
  });
  it('pairedDiffs is b − a over the rounds both have', () => {
    expect(pairedDiffs([1, 2, 3], [2, 2, 1])).toEqual([1, 0, -2]);
    expect(pairedDiffs([1, 2, 3], [5])).toEqual([4]);
  });
});

describe('verdict', () => {
  const noise = { estimate: 0.02, lo: -0.1, hi: 0.1 }; // half-width 0.1
  it('a clear drop in a time is faster, a clear rise slower', () => {
    expect(verdict({ estimate: -1, lo: -1.2, hi: -0.8 }, noise)).toBe('faster');
    expect(verdict({ estimate: 1, lo: 0.8, hi: 1.2 }, noise)).toBe('slower');
  });
  it('frames per second read the other way round', () => {
    expect(verdict({ estimate: 5, lo: 3, hi: 7 }, noise, false)).toBe('faster');
    expect(verdict({ estimate: -5, lo: -7, hi: -3 }, noise, false)).toBe('slower');
  });
  it('a CI that includes 0 is noise however large the estimate', () => {
    expect(verdict({ estimate: -1, lo: -2.5, hi: 0.01 }, noise)).toBe('noise');
    expect(verdict({ estimate: 0, lo: 0, hi: 0 }, noise)).toBe('noise');
  });
  it('an effect no larger than the noise half-width is noise even when its CI excludes 0', () => {
    expect(verdict({ estimate: -0.05, lo: -0.06, hi: -0.04 }, noise)).toBe('noise');
    expect(verdict({ estimate: -0.1, lo: -0.11, hi: -0.09 }, noise)).toBe('noise');
    expect(verdict({ estimate: -0.11, lo: -0.12, hi: -0.1 }, noise)).toBe('faster');
  });
  it('missing numbers are noise', () => {
    expect(verdict({ estimate: NaN, lo: NaN, hi: NaN }, noise)).toBe('noise');
    expect(verdict({ estimate: -1, lo: -1.2, hi: -0.8 }, { estimate: NaN, lo: NaN, hi: NaN })).toBe('noise');
  });
  it('end to end on seeded rounds: a 10% render-time drop beats A/A noise, and A against itself does not', () => {
    const rand = seededRandom(2026);
    const jitter = () => (rand() - 0.5) * 0.2;
    const a = Array.from({ length: 6 }, () => 10 + jitter());
    const a2 = Array.from({ length: 6 }, () => 10 + jitter());
    const b = Array.from({ length: 6 }, () => 9 + jitter());
    const floor = bootstrapCI(pairedDiffs(a, a2), rand);
    expect(verdict(bootstrapCI(pairedDiffs(a, b), rand), floor)).toBe('faster');
    expect(verdict(bootstrapCI(pairedDiffs(b, a), rand), floor)).toBe('slower');
    expect(verdict(floor, floor)).toBe('noise');
  });
});
