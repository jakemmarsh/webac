/**
 * DreamWeave graphics quality tiers: the pure tier model (table, derivation, detection, eligibility).
 */
import { describe, expect, it } from 'vitest';
import { GFX_PRESET_ORDER, type GfxPreset } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { loadTierMeta, saveTierMeta, TIER_META_KEY, type TierMeta } from '../packages/renderer/src/dreamweave/gfx/tierMeta.js';
import {
  deriveTier, detectionEligible, detectTier, tierRowValues, TIER_ROWS, untouchedValues,
  type TierRowKey,
} from '../packages/renderer/src/dreamweave/gfx/qualityTiers.js';

const ALL: ReadonlySet<TierRowKey> = new Set(Object.keys(TIER_ROWS.classic) as TierRowKey[]);

const RETAIL_DEFAULTS: Record<TierRowKey, (number | boolean)[]> = {
  landscapeTextureDetail: [3], environmentTextureDetail: [2], textureFiltering: [0], landscapeDrawDistance: [8, 3],
  buildingDetailTextures: [false], landscapeDetailTextures: [false], adaptiveDegrade: [false, true],
  adaptiveDegradeBias: [0], degradeDistance: [50],
};

describe('graphics quality tiers', () => {
  it('tier table matches the spec', () => {
    expect(TIER_ROWS.classic).toEqual({ landscapeTextureDetail: 3, environmentTextureDetail: 2, textureFiltering: 0, landscapeDrawDistance: 5, buildingDetailTextures: false, landscapeDetailTextures: false, adaptiveDegrade: true, adaptiveDegradeBias: -0.5, degradeDistance: 25 });
    expect(TIER_ROWS.low).toEqual({ landscapeTextureDetail: 2, environmentTextureDetail: 1, textureFiltering: 1, landscapeDrawDistance: 8, buildingDetailTextures: true, landscapeDetailTextures: false, adaptiveDegrade: true, adaptiveDegradeBias: 0, degradeDistance: 50 });
    expect(TIER_ROWS.medium).toEqual({ landscapeTextureDetail: 1, environmentTextureDetail: 1, textureFiltering: 3, landscapeDrawDistance: 11, buildingDetailTextures: true, landscapeDetailTextures: true, adaptiveDegrade: true, adaptiveDegradeBias: 0.5, degradeDistance: 75 });
    expect(TIER_ROWS.high).toEqual({ landscapeTextureDetail: 0, environmentTextureDetail: 0, textureFiltering: 3, landscapeDrawDistance: 15, buildingDetailTextures: true, landscapeDetailTextures: true, adaptiveDegrade: true, adaptiveDegradeBias: 1, degradeDistance: 100 });
  });

  it('tierRowValues skips hidden rows', () => {
    const visible = new Set(ALL);
    for (const k of ['textureFiltering', 'landscapeDrawDistance', 'degradeDistance'] as const) visible.delete(k);
    const v = tierRowValues('high', visible);
    for (const k of ['textureFiltering', 'landscapeDrawDistance', 'degradeDistance']) expect(k in v).toBe(false);
    expect(v.landscapeTextureDetail).toBe(0);
    expect(Object.keys(v).length).toBe(ALL.size - 3);
  });

  it('deriveTier finds each tier', () => {
    for (const t of GFX_PRESET_ORDER) expect(deriveTier({ ...TIER_ROWS[t] }, t, ALL)).toBe(t);
  });

  it('deriveTier is custom on an off-table value', () => {
    expect(deriveTier({ ...TIER_ROWS.high, landscapeDrawDistance: 25 }, 'high', ALL)).toBe('custom');
  });

  it('deriveTier is custom when preset disagrees', () => {
    expect(deriveTier({ ...TIER_ROWS.low }, 'high', ALL)).toBe('custom');
  });

  it('deriveTier ignores hidden rows', () => {
    const visible = new Set(ALL);
    visible.delete('textureFiltering');
    expect(deriveTier({ ...TIER_ROWS.medium, textureFiltering: 0 }, 'medium', visible)).toBe('medium');
  });

  it('detectTier mapping', () => {
    const t = (software: boolean, gpuClass: 'software' | 'integrated' | 'discrete' | 'unknown', deviceMemoryGb: number | null): GfxPreset =>
      detectTier({ software, gpuClass, deviceMemoryGb });
    expect(t(true, 'discrete', 16)).toBe('classic');
    expect(t(false, 'discrete', 2)).toBe('classic');
    expect(t(false, 'integrated', 8)).toBe('low');
    expect(t(false, 'unknown', 8)).toBe('medium');
    expect(t(false, 'discrete', null)).toBe('high');
  });

  it('detectionEligible', () => {
    expect(detectionEligible(null, null, RETAIL_DEFAULTS)).toEqual({ eligible: true, existingPlayer: false });
    expect(detectionEligible({ adaptiveDegrade: true, landscapeDrawDistance: 8 }, null, RETAIL_DEFAULTS)).toEqual({ eligible: true, existingPlayer: true });
    expect(detectionEligible({ landscapeDrawDistance: 3 }, null, RETAIL_DEFAULTS)).toEqual({ eligible: true, existingPlayer: true });
    expect(detectionEligible({ landscapeTextureDetail: 0 }, null, RETAIL_DEFAULTS).eligible).toBe(false);
    expect(detectionEligible(null, '{"preset":"high"}', RETAIL_DEFAULTS).eligible).toBe(false);
    expect(detectionEligible({ chatFontSize: 3 }, null, RETAIL_DEFAULTS).eligible).toBe(true);
  });

  it('untouchedValues merges defaults, fresh overrides and the interim draw distance', () => {
    const u = untouchedValues({ landscapeDrawDistance: 8, adaptiveDegrade: false }, { landscapeDrawDistance: 8, adaptiveDegrade: true });
    expect(u.adaptiveDegrade).toContain(false);
    expect(u.adaptiveDegrade).toContain(true);
    expect(u.landscapeDrawDistance).toContain(8);
    expect(u.landscapeDrawDistance).toContain(3);
    expect(u.landscapeDrawDistance).toEqual([8, 3]);
    expect(u.adaptiveDegrade).toEqual([false, true]);
    expect(u.textureFiltering).toEqual([]);
  });

  it('deriveTier is custom for an empty settings dict', () => {
    expect(deriveTier({}, 'high', ALL)).toBe('custom');
  });
});

describe('tier meta store', () => {
  const memory = (): Storage => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } } as unknown as Storage;
  };
  const fresh: TierMeta = { v: 1, detectedTier: null, detectedAt: null, slowPromptShown: false, pendingChatNotice: null };
  const throwing = (): Storage => ({
    getItem: () => { throw new Error('blocked'); },
    setItem: () => { throw new Error('blocked'); },
  } as unknown as Storage);

  it('round-trips', () => {
    const s = memory();
    const m: TierMeta = { v: 1, detectedTier: 'medium', detectedAt: 1234, slowPromptShown: true, pendingChatNotice: 'low' };
    saveTierMeta(() => s, m);
    expect(loadTierMeta(() => s)).toEqual(m);
  });

  it('absent, corrupt or wrong-version storage gives the fresh meta', () => {
    const s = memory();
    expect(loadTierMeta(() => s)).toEqual(fresh);
    s.setItem(TIER_META_KEY, '{not json');
    expect(loadTierMeta(() => s)).toEqual(fresh);
    s.setItem(TIER_META_KEY, JSON.stringify({ v: 2, detectedTier: 'high' }));
    expect(loadTierMeta(() => s)).toEqual(fresh);
    s.setItem(TIER_META_KEY, JSON.stringify({ v: 1, detectedTier: 'bogus', detectedAt: 'x', slowPromptShown: 'y', pendingChatNotice: 7 }));
    expect(loadTierMeta(() => s)).toEqual(fresh);
  });

  it('blocked storage loads fresh and saves without throwing', () => {
    expect(loadTierMeta(() => throwing())).toEqual(fresh);
    expect(loadTierMeta(() => null)).toEqual(fresh);
    expect(() => saveTierMeta(() => throwing(), fresh)).not.toThrow();
    expect(() => saveTierMeta(() => null, fresh)).not.toThrow();
    expect(() => saveTierMeta(() => { throw new Error('x'); }, fresh)).not.toThrow();
  });
});
