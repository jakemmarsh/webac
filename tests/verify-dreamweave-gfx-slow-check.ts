/** DreamWeave graphics tiers: the slow-machine check (SlowCheck) and DynamicResolution's read-only state. */
import { describe, expect, it } from 'vitest';
import { SLOW_CHECK, SlowCheck } from '../packages/renderer/src/dreamweave/gfx/slowCheck.js';
import { DynamicResolution, DOWN_MS } from '../packages/renderer/src/scene/DynamicResolution.js';
import type { GfxPreset } from '../packages/renderer/src/dreamweave/gfx/contract.js';

const SLOW = DOWN_MS + 10;
function s(worldMs: number, o: Partial<{ windowMedianMs: number | null; ratioAtFloor: boolean; activePreset: GfxPreset }> = {}) {
  return { worldMs, windowMedianMs: SLOW, ratioAtFloor: true, activePreset: 'low' as GfxPreset, ...o };
}
/** Slow samples every 2 s from `from` through `to` (ms), returning the results. */
function run(c: SlowCheck, from: number, to: number, o: Parameters<typeof s>[1] = {}): string[] {
  const out: string[] = [];
  for (let t = from; t <= to; t += 2000) out.push(c.sample(s(t, o)));
  return out;
}

describe('SlowCheck', () => {
  it('takes its slow threshold from DynamicResolution', () => {
    expect(SLOW_CHECK.slowMedianMs).toBe(DOWN_MS);
    expect(SLOW_CHECK.settleMs).toBe(60_000);
    expect(SLOW_CHECK.sustainMs).toBe(30_000);
    expect(SLOW_CHECK.giveUpMs).toBe(300_000);
  });
  it('never fires before the settle time, even when slow', () => {
    const c = new SlowCheck(true);
    expect(run(c, 0, 58_000)).not.toContain('fire');
    expect(c.done).toBe(false);
  });
  it('fires exactly once after 30 s of slow exhausted samples past settle', () => {
    const c = new SlowCheck(true);
    const r = run(c, 62_000, 130_000);
    expect(r.filter(x => x === 'fire')).toHaveLength(1);
    // slow run starts at the first sample (62 s); 30 s later (92 s) is sample index 15
    expect(r.indexOf('fire')).toBe(15);
    expect(run(c, 132_000, 250_000)).not.toContain('fire');
    expect(c.done).toBe(true);
  });
  it('does not fire when the ratio is not at its floor', () => {
    expect(run(new SlowCheck(true), 62_000, 200_000, { ratioAtFloor: false })).not.toContain('fire');
  });
  it('does not fire on the medium or high preset', () => {
    expect(run(new SlowCheck(true), 62_000, 200_000, { activePreset: 'medium' })).not.toContain('fire');
    expect(run(new SlowCheck(true), 62_000, 200_000, { activePreset: 'high' })).not.toContain('fire');
  });
  it('slow samples straddling the settle time do not fire until 30 s after it', () => {
    const c = new SlowCheck(true);
    expect(run(c, 50_000, 88_000)).not.toContain('fire');
    expect(c.sample(s(90_000))).toBe('fire');
  });
  it('fires on the classic preset too', () => {
    expect(run(new SlowCheck(true), 62_000, 130_000, { activePreset: 'classic' })).toContain('fire');
  });
  it('a fast sample after 20 s of slow resets the count', () => {
    const c = new SlowCheck(true);
    expect(run(c, 62_000, 82_000)).not.toContain('fire');
    expect(c.sample(s(84_000, { windowMedianMs: 20 }))).toBe('idle');
    // 20 s more of slow would have crossed 30 s without the reset
    expect(run(c, 86_000, 104_000)).not.toContain('fire');
    expect(run(c, 106_000, 130_000)).toContain('fire');
  });
  it('a null window median is not slow', () => {
    expect(run(new SlowCheck(true), 62_000, 200_000, { windowMedianMs: null })).not.toContain('fire');
  });
  it('never fires after the give-up time, and is then done', () => {
    const c = new SlowCheck(true);
    expect(c.sample(s(301_000))).toBe('idle');
    expect(run(c, 303_000, 400_000)).not.toContain('fire');
    expect(c.done).toBe(true);
  });
  it('an unarmed check is always idle', () => {
    const c = new SlowCheck(false);
    expect(run(c, 0, 400_000)).not.toContain('fire');
  });
});

describe('DynamicResolution read-only state', () => {
  it('reports the ratio floor and the last window median', () => {
    const dr = new DynamicResolution({ min: 0.5, max: 1 });
    expect(dr.lastWindowMedianMs).toBeNull();
    expect(dr.atRatioFloor).toBe(false);
    // Frame time scales with the ratio, so each step down helps and the controller keeps going to the floor.
    let t = 100_000;
    for (let i = 0; i < 40; i++) { t += 60; dr.frame(t, true); }
    for (let i = 0; i < 400; i++) { t += 60; dr.frame(t, true); }
    expect(dr.lastWindowMedianMs).toBeGreaterThan(0);
    for (let i = 0; i < 20_000 && !dr.atRatioFloor; i++) { t += 120 * dr.ratio; dr.frame(t, true); }
    expect(dr.atRatioFloor).toBe(true);
    // A further full window where no step is possible: the median is recorded anyway, the ratio holds.
    const floorRatio = dr.ratio;
    for (let i = 0; i < 300; i++) { t += 10; dr.frame(t, true); }
    expect(dr.lastWindowMedianMs).toBeCloseTo(10, 5);
    expect(dr.ratio).toBe(floorRatio);
  });
  it('atRatioFloor follows setBounds', () => {
    const dr = new DynamicResolution({ min: 0.5, max: 1 });
    let t = 100_000;
    for (let i = 0; i < 20_000 && !dr.atRatioFloor; i++) { t += 120 * dr.ratio; dr.frame(t, true); }
    expect(dr.atRatioFloor).toBe(true);
    dr.setBounds(0.6, 1);
    expect(dr.atRatioFloor).toBe(true);
    dr.setBounds(0.3, 1);
    expect(dr.atRatioFloor).toBe(false);
  });
});
