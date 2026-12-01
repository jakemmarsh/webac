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

/** An error retrying cannot fix (the archive changed, quota, a hash mismatch). Re-exported by megaDownload.ts. */
export class FatalDownloadError extends Error {
  constructor(message: string) { super(message); this.name = 'FatalDownloadError'; }
}

/** Mega answered with something retrying cannot change (link removed, taken down, quota, archive changed). */
export class MegaPermanentError extends Error {
  constructor(message: string) { super(message); this.name = 'MegaPermanentError'; }
}

export const isMegaPermanentError = (e: unknown): e is MegaPermanentError => (e as { name?: string })?.name === 'MegaPermanentError';

/**
 * Why a download into a folder the player chose (Mode B) cannot go on. The worker never asks for permission itself
 * (that needs a click on the page); it reports this and stops, keeping every finished file and the partial download.
 * - 'folder-permission': the browser has not granted 'readwrite' on the folder (or took it back mid-download). The page
 *   asks again (handle.requestPermission({ mode: 'readwrite' }) from a click) and starts again.
 * - 'folder-has-browser-copy': this browser already holds a finished copy of EVERY game file (OPFS). Moving that copy
 *   into a folder is the separate "Move to a folder" step; the download does not touch it. (A browser copy of only
 *   some files is ignored and left as it is: the download fills the folder.)
 * - 'folder-has-game-files': the folder already holds a game file under its own name that the folder's sidecar does
 *   not vouch for (the player's own file, or one that changed). It is never overwritten silently: the page offers to
 *   read those files instead (the install route), or starts again with `overwrite: true`. Empty files are not counted.
 * - 'folder-busy': the folder's sidecar shows another download writing into it now (a heartbeat younger than
 *   SIDECAR_STALE_MS that this run did not write): another browser, or a run that died less than a minute ago.
 * - 'folder-io': a file in the folder could not be read back (another program has it open, a folder of that name, a
 *   disk error). The partial download is kept; starting again continues.
 * - 'folder-binding': every file is in the folder, but this browser could not remember the folder (IndexedDB failed).
 *   Starting again re-checks the folder (no download) and retries.
 * Nothing is fetched before the permission, browser-copy, game-files and busy checks pass.
 */
export type FolderTargetErrorCode =
  | 'folder-permission' | 'folder-has-browser-copy' | 'folder-has-game-files' | 'folder-busy' | 'folder-io' | 'folder-binding';

export class FolderTargetError extends Error {
  constructor(readonly code: FolderTargetErrorCode, message: string) { super(message); this.name = 'FolderTargetError'; }
}

export const isFolderTargetError = (e: unknown): e is FolderTargetError => (e as { name?: string })?.name === 'FolderTargetError';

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
export function storageFailureMessage(fileName: string, e: unknown, where = 'this browser\'s storage'): string {
  const cause = storageCauseName(e);
  return isOutOfSpace(e)
    ? `Ran out of storage space while writing ${fileName} (${cause}). Free up disk space. ${RESTART_HINT}`
    : `Could not write ${fileName} to ${where} (${cause}). ${RESTART_HINT}`;
}

/** Run a storage write and turn any failure (other than an abort) into a StorageWriteError. */
export async function guardWrite<T>(fileName: string, op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (e) {
    if ((e as { name?: string })?.name === 'AbortError' || isStorageWriteError(e) || isFolderTargetError(e)) throw e;
    throw new StorageWriteError(fileName, e);
  }
}
