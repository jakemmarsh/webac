/** navigator.storage.estimate() precheck: refuse to start a write that cannot fit. */
import { STORAGE_MARGIN_BYTES } from './pins.js';

export interface StorageEstimateLike { quota?: number; usage?: number }

export type StorageCheck =
  | { ok: true; freeBytes: number | null; needBytes: number }
  | { ok: false; freeBytes: number; needBytes: number; error: string };

const gb = (n: number) => `${(n / 1e9).toFixed(2)} GB`;

/**
 * `needBytes` is the NEW space the job will take (already-present partial
 * files are counted in `usage` and subtracted by the caller). The margin is
 * added here. An estimate the browser cannot give is not a refusal.
 */
export function checkStorage(estimate: StorageEstimateLike | null, needBytes: number): StorageCheck {
  const need = Math.max(0, needBytes) + STORAGE_MARGIN_BYTES;
  if (!estimate || typeof estimate.quota !== 'number') return { ok: true, freeBytes: null, needBytes: need };
  const free = Math.max(0, estimate.quota - (estimate.usage ?? 0));
  if (free >= need) return { ok: true, freeBytes: free, needBytes: need };
  return {
    ok: false, freeBytes: free, needBytes: need,
    error: `Not enough storage space: the game files need ${gb(need)} and this browser allows ${gb(free)} more for this site. Free up disk space and try again.`,
  };
}

export async function browserEstimate(): Promise<StorageEstimateLike | null> {
  try {
    return typeof navigator !== 'undefined' && navigator.storage?.estimate ? await navigator.storage.estimate() : null;
  } catch {
    return null;
  }
}
