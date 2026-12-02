/**
 * DreamWeave graphics quality tiers: one-time flags (detected tier, slow-frame prompt shown, pending chat notice).
 * Its own key so the settings blob stays untouched. Every access is wrapped: blocked or corrupt storage means a fresh
 * meta and never throws into the game.
 */
import { GFX_PRESET_ORDER, type GfxPreset } from './contract.js';

export const TIER_META_KEY = 'dw.gfx.tierMeta.v1';

export interface TierMeta {
  v: 1;
  detectedTier: GfxPreset | null;
  detectedAt: number | null;
  slowPromptShown: boolean;
  pendingChatNotice: GfxPreset | null;
}

function freshTierMeta(): TierMeta {
  return { v: 1, detectedTier: null, detectedAt: null, slowPromptShown: false, pendingChatNotice: null };
}

function asPreset(x: unknown): GfxPreset | null {
  return typeof x === 'string' && (GFX_PRESET_ORDER as readonly string[]).includes(x) ? (x as GfxPreset) : null;
}

/** The stored meta, or the fresh one when storage is missing, blocked, corrupt or of another version. */
export function loadTierMeta(storage: () => Storage | null): TierMeta {
  try {
    const raw = storage()?.getItem(TIER_META_KEY);
    if (!raw) return freshTierMeta();
    const o: unknown = JSON.parse(raw);
    if (typeof o !== 'object' || o === null) return freshTierMeta();
    const r = o as Record<string, unknown>;
    if (r.v !== 1) return freshTierMeta();
    return {
      v: 1,
      detectedTier: asPreset(r.detectedTier),
      detectedAt: typeof r.detectedAt === 'number' && Number.isFinite(r.detectedAt) ? r.detectedAt : null,
      slowPromptShown: r.slowPromptShown === true,
      pendingChatNotice: asPreset(r.pendingChatNotice),
    };
  } catch {
    return freshTierMeta();
  }
}

/** Keep `m`. A failed write leaves it for this page only. */
export function saveTierMeta(storage: () => Storage | null, m: TierMeta): void {
  try {
    storage()?.setItem(TIER_META_KEY, JSON.stringify({
      v: 1, detectedTier: m.detectedTier, detectedAt: m.detectedAt, slowPromptShown: m.slowPromptShown, pendingChatNotice: m.pendingChatNotice,
    }));
  } catch { /* storage blocked */ }
}
