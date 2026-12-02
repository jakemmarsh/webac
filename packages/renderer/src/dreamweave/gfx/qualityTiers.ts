/**
 * Graphics quality tiers (Classic / Low / Medium / High): the pure model. The tier table, tier derivation
 * from live settings, first-run hardware detection and the "untouched profile" eligibility test.
 * No UI imports: GameUI hands its option defaults in as plain data.
 */
import { GFX_PRESET_ORDER, type GfxPreset } from './contract.js';
import { landscapeDetailTexturesOption, landscapeDrawDistanceOption, textureFilteringOption, type EraWorldRules } from '../../era/EraWorldRules.js';

export type TierRowKey =
  | 'landscapeTextureDetail' | 'environmentTextureDetail' | 'textureFiltering' | 'landscapeDrawDistance'
  | 'buildingDetailTextures' | 'landscapeDetailTextures' | 'adaptiveDegrade' | 'adaptiveDegradeBias' | 'degradeDistance';

export const TIER_ROW_KEYS: readonly TierRowKey[] = [
  'landscapeTextureDetail', 'environmentTextureDetail', 'textureFiltering', 'landscapeDrawDistance',
  'buildingDetailTextures', 'landscapeDetailTextures', 'adaptiveDegrade', 'adaptiveDegradeBias', 'degradeDistance',
];

export const TIER_ROWS: Readonly<Record<GfxPreset, Readonly<Record<TierRowKey, number | boolean>>>> = {
  classic: { landscapeTextureDetail: 3, environmentTextureDetail: 2, textureFiltering: 0, landscapeDrawDistance: 5, buildingDetailTextures: false, landscapeDetailTextures: false, adaptiveDegrade: true, adaptiveDegradeBias: -0.5, degradeDistance: 25 },
  low: { landscapeTextureDetail: 2, environmentTextureDetail: 1, textureFiltering: 1, landscapeDrawDistance: 8, buildingDetailTextures: true, landscapeDetailTextures: false, adaptiveDegrade: true, adaptiveDegradeBias: 0, degradeDistance: 50 },
  medium: { landscapeTextureDetail: 1, environmentTextureDetail: 1, textureFiltering: 3, landscapeDrawDistance: 11, buildingDetailTextures: true, landscapeDetailTextures: true, adaptiveDegrade: true, adaptiveDegradeBias: 0.5, degradeDistance: 75 },
  high: { landscapeTextureDetail: 0, environmentTextureDetail: 0, textureFiltering: 3, landscapeDrawDistance: 15, buildingDetailTextures: true, landscapeDetailTextures: true, adaptiveDegrade: true, adaptiveDegradeBias: 1, degradeDistance: 100 },
};

/** The tier's values for the rows the player can currently see. */
export function tierRowValues(tier: GfxPreset, visible: ReadonlySet<TierRowKey>): Record<string, number | boolean> {
  const out: Record<string, number | boolean> = {};
  for (const k of TIER_ROW_KEYS) if (visible.has(k)) out[k] = TIER_ROWS[tier][k];
  return out;
}

function same(a: unknown, b: number | boolean): boolean {
  if (typeof b === 'number') return typeof a === 'number' && Math.abs(a - b) < 1e-6;
  return a === b;
}

/** The tier whose preset is `gfxChosen` and whose visible rows all equal `settings`, else 'custom'. */
export function deriveTier(settings: Readonly<Record<string, unknown>>, gfxChosen: GfxPreset, visible: ReadonlySet<TierRowKey>): GfxPreset | 'custom' {
  if (!GFX_PRESET_ORDER.includes(gfxChosen)) return 'custom';
  for (const k of TIER_ROW_KEYS) {
    if (visible.has(k) && !same(settings[k], TIER_ROWS[gfxChosen][k])) return 'custom';
  }
  return gfxChosen;
}

export interface DetectProbe {
  software: boolean;
  gpuClass: 'software' | 'integrated' | 'discrete' | 'unknown';
  deviceMemoryGb: number | null;
}

export function detectTier(p: DetectProbe): GfxPreset {
  if (p.software || p.gpuClass === 'software' || (p.deviceMemoryGb !== null && p.deviceMemoryGb < 4)) return 'classic';
  if (p.gpuClass === 'integrated') return 'low';
  if (p.gpuClass === 'unknown') return 'medium';
  return 'high';
}

/** Eligible for first-run detection: no stored gfx choice and every tier row in the saved blob still at an untouched value. */
export function detectionEligible(
  blob: Readonly<Record<string, unknown>> | null,
  gfxStoreRaw: string | null,
  untouched: Readonly<Record<TierRowKey, readonly (number | boolean)[]>>,
): { eligible: boolean; existingPlayer: boolean } {
  const existingPlayer = blob !== null;
  if (gfxStoreRaw !== null) return { eligible: false, existingPlayer };
  if (blob) {
    for (const k of TIER_ROW_KEYS) {
      if (k in blob && !untouched[k].some((u) => same(blob[k], u))) return { eligible: false, existingPlayer };
    }
  }
  return { eligible: true, existingPlayer };
}

/**
 * Per row, every value an untouched saved profile can hold: the option default plus the fresh-profile override
 * (a saved blob is the whole merged dict). landscapeDrawDistance also allows 3, the interim default shipped
 * 2026-09-10 to 2026-09-26 (world/LandscapeDrawDistance.ts header).
 */
export function untouchedValues(
  optionsDefaults: Readonly<Record<string, boolean | number | string>>,
  freshProfileOverrides: Readonly<Record<string, boolean | number | string>>,
): Record<TierRowKey, (number | boolean)[]> {
  const out = {} as Record<TierRowKey, (number | boolean)[]>;
  for (const k of TIER_ROW_KEYS) {
    const vals: (number | boolean)[] = [];
    for (const v of [optionsDefaults[k], freshProfileOverrides[k]]) {
      if ((typeof v === 'number' || typeof v === 'boolean') && !vals.includes(v)) vals.push(v);
    }
    if (k === 'landscapeDrawDistance' && !vals.includes(3)) vals.push(3);
    out[k] = vals;
  }
  return out;
}

/** The tier rows this era's Config page offers (rows the era lacks are neither written nor compared). */
export function visibleTierRows(world: EraWorldRules): Set<TierRowKey> {
  const rows = new Set<TierRowKey>(TIER_ROW_KEYS);
  if (!textureFilteringOption(world)) rows.delete('textureFiltering');
  if (!landscapeDrawDistanceOption(world)) rows.delete('landscapeDrawDistance');
  if (!world.degradeDistanceShift) rows.delete('degradeDistance');
  if (!landscapeDetailTexturesOption(world)) rows.delete('landscapeDetailTextures');
  return rows;
}
