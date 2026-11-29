/**
 * Clean the downloader's work directory (dreamweave/dats/work-v1). Intended
 * for the step 6 boot gate, and run by the worker's `sweep` command under the
 * same Web Lock as downloads (call it directly only while holding that lock,
 * or a running job's files could be removed under it).
 *
 * Removes:
 * - the spool of every role whose file is complete (left behind by a run that
 *   stopped between marking complete and deleting the spool);
 * - any file that is neither a current pin's spool nor the journal (an
 *   interrupted local import's `.import` copy, names from older versions);
 * - a partial spool when neither it nor state.json has been written for
 *   SPOOL_EXPIRY_MS (14 days): the download is treated as abandoned, so its
 *   spool, its partial file and its state record go, and the next start
 *   begins that file again. state.json's updatedAt counts too, because a
 *   spool's mtime can look old (copied profile, clock change, an engine that
 *   does not update it on every write) while the job is still in use.
 */
import { JOURNAL_FILE_NAME, OPFS_DATS_DIR, OPFS_WORK_DIR, SPOOL_EXPIRY_MS, spoolNameFor } from './pins.js';
import { PINNED_ARCHIVE, type ArchiveConfig } from './megaDownload.js';
import { StateKeeper } from './stateKeeper.js';
import type { GameFileStore } from './store.js';

export interface SweepOptions {
  archive?: ArchiveConfig;
  now?: () => number;
  expiryMs?: number;
}

export interface SweepResult {
  /** Work-directory files removed. */
  removed: string[];
  /** Roles whose abandoned partial download was reset. */
  expired: string[];
}

export async function sweepWorkDir(store: GameFileStore, opts: SweepOptions = {}): Promise<SweepResult> {
  const archive = opts.archive ?? PINNED_ARCHIVE;
  const now = (opts.now ?? Date.now)();
  const expiry = opts.expiryMs ?? SPOOL_EXPIRY_MS;
  const keeper = await StateKeeper.load(store, archive.pins);
  const bySpool = new Map(archive.entries.map((e) => [spoolNameFor(e.name), e] as const));
  const removed: string[] = [];
  const expired: string[] = [];
  let changed = false;
  const stateTouched = Date.parse(keeper.state.updatedAt);
  for (const { name, lastModified } of await store.list(OPFS_WORK_DIR)) {
    if (name === JOURNAL_FILE_NAME) continue;
    const pin = bySpool.get(name);
    if (!pin) {
      await store.remove(OPFS_WORK_DIR, name);
      removed.push(name);
      continue;
    }
    const f = keeper.state.files[pin.role];
    if (f?.complete) {
      await store.remove(OPFS_WORK_DIR, name);
      removed.push(name);
    } else if (now - Math.max(lastModified, Number.isFinite(stateTouched) ? stateTouched : 0) > expiry) {
      await store.remove(OPFS_WORK_DIR, name);
      removed.push(name);
      expired.push(pin.role);
      if (f && f.source === 'mega') {
        await store.remove(OPFS_DATS_DIR, pin.name);
        delete keeper.state.files[pin.role];
        changed = true;
      }
    }
  }
  if (changed) await keeper.save();
  return { removed, expired };
}
