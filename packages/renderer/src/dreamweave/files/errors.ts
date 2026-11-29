/** Typed errors of the game-file pipeline, so each failure keeps its meaning to the top. */

/**
 * A write, flush or truncate into the player's storage failed (quota, a short
 * write, another tab holding the file). The data written so far is still good:
 * nothing is deleted, and the job can resume once space is freed.
 */
export class StorageWriteError extends Error {
  constructor(readonly fileName: string, readonly cause?: unknown, readonly shortWrite = false) {
    super(`could not write ${fileName}: ${(cause as Error)?.message ?? String(cause)}`);
    this.name = 'StorageWriteError';
  }
}

export const isStorageWriteError = (e: unknown): e is StorageWriteError => (e as { name?: string })?.name === 'StorageWriteError';

/** Mega answered with something retrying cannot change (link removed, taken down, quota, archive changed). */
export class MegaPermanentError extends Error {
  constructor(message: string) { super(message); this.name = 'MegaPermanentError'; }
}

export const isMegaPermanentError = (e: unknown): e is MegaPermanentError => (e as { name?: string })?.name === 'MegaPermanentError';

/** The DOMException/Error name behind a storage failure, for the message ("QuotaExceededError"). */
export function storageCauseName(e: unknown): string {
  if (isStorageWriteError(e)) return e.shortWrite ? 'short write' : storageCauseName(e.cause);
  return (e as { name?: string })?.name || 'Error';
}

/** True when the failure means the disk or the site's quota is full. */
export function isOutOfSpace(e: unknown): boolean {
  if (isStorageWriteError(e)) return e.shortWrite || isOutOfSpace(e.cause);
  return (e as { name?: string })?.name === 'QuotaExceededError';
}

const RESTART_HINT = 'Start the download again; it continues where it stopped.';

/**
 * Player message for a storage failure during a download. Free-space wording
 * only when space really ran out (QuotaExceededError or a short write); any
 * other cause gets a generic storage message. The cause name is kept for support.
 */
export function storageFailureMessage(fileName: string, e: unknown): string {
  const cause = storageCauseName(e);
  return isOutOfSpace(e)
    ? `Ran out of storage space while writing ${fileName} (${cause}). Free up disk space. ${RESTART_HINT}`
    : `Could not write ${fileName} to this browser's storage (${cause}). ${RESTART_HINT}`;
}

/** Run a storage write and turn any failure (other than an abort) into a StorageWriteError. */
export async function guardWrite<T>(fileName: string, op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (e) {
    if ((e as { name?: string })?.name === 'AbortError' || isStorageWriteError(e)) throw e;
    throw new StorageWriteError(fileName, e);
  }
}
