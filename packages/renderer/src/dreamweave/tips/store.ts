/**
 * DreamWeave tutorial tips: persistence. One browser-local key shared by every character in this browser.
 * Every access is wrapped: corrupt or unavailable storage means "enabled, none seen" and never throws into the game.
 */
export const TIPS_STORE_KEY = 'dreamweave.tips.v1';

export interface TipsState { v: 1; disabled: boolean; seen: string[] }

export function freshTipsState(): TipsState {
  return { v: 1, disabled: false, seen: [] };
}

/** The stored state, or the fresh one when storage is missing, blocked, corrupt or of another version. */
export function loadTipsState(storage: () => Storage | null): TipsState {
  try {
    const raw = storage()?.getItem(TIPS_STORE_KEY);
    if (!raw) return freshTipsState();
    const o: unknown = JSON.parse(raw);
    if (typeof o !== 'object' || o === null) return freshTipsState();
    const r = o as { v?: unknown; disabled?: unknown; seen?: unknown };
    if (r.v !== 1 || typeof r.disabled !== 'boolean' || !Array.isArray(r.seen)) return freshTipsState();
    return { v: 1, disabled: r.disabled, seen: r.seen.filter((s): s is string => typeof s === 'string') };
  } catch {
    return freshTipsState();
  }
}

/** Keep `state`. A failed write leaves it for this page only. */
export function saveTipsState(storage: () => Storage | null, state: TipsState): void {
  try { storage()?.setItem(TIPS_STORE_KEY, JSON.stringify({ v: 1, disabled: state.disabled, seen: state.seen })); } catch { /* storage blocked */ }
}
