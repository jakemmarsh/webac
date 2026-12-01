/**
 * Where the MEGA download puts each finished game file (design "read game files in place", decision 4 and step 4).
 *
 * The inflate stage (megaDownload.ts) writes every finished file strictly in order, from byte 0 to the end, through an
 * OutputSink, and commits it only after its SHA-256 equals the pin. Two targets:
 *
 * - OPFS (the default, and the only target before folders): `dreamweave/dats/v1/<name>` through the GameFileStore,
 *   exactly as before (open, truncate to 0, positioned writes, flush and close on commit; a failed file stays where it
 *   is until the downloader deletes it).
 * - folder (Mode B): `<name>` in a folder the player chose, through createWritable(). The browser writes into a swap
 *   file and replaces `<name>` only on close(), so the final name never shows half a file; abort() throws the swap
 *   away. Only the finished, sequentially inflated file goes to the folder: the spools (random-order writes) stay in
 *   OPFS `dreamweave/dats/work-v1`, so OPFS holds at most the compressed bytes while a folder download runs.
 *
 * The folder also carries the sidecar `dreamweave-files.json` (schema in folderBinding.ts), written here after every
 * file commits and refreshed as a heartbeat while a download runs (folderDownloadInProgress reads it).
 */
import { OPFS_DATS_DIR } from './pins.js';
import type { GameFileStore, StoredFile } from './store.js';
import { FolderTargetError, guardWrite } from './errors.js';
import {
  SIDECAR_FILE_NAME, SIDECAR_STALE_MS, parseFolderSidecar, parseSidecarInProgress, serializeFolderSidecar, sidecarInProgress,
  type FolderDirHandle, type FolderFile, type FolderSidecarV1,
} from './folderBinding.js';
import type { FolderWritableDir } from './datSource.js';
import type { PinTable } from './state.js';

/** One finished file being written, in order. */
export interface OutputSink {
  /** Write `chunk` at byte `at`. Every call continues where the last one ended (at === bytes written so far). */
  write(chunk: Uint8Array, at: number): Promise<void>;
  /** Make every written byte durable and the file visible under its final name. */
  commit(): Promise<void>;
  /**
   * Stop without committing. OPFS: close (the bytes so far stay until the downloader removes the file, as before).
   * Folder: nothing becomes visible under the final name, and a file this sink created is removed. Never throws.
   */
  abort(): Promise<void>;
}

export interface OutputTarget {
  readonly kind: 'opfs' | 'folder';
  /** The finished file's size, or null when absent. */
  size(name: string): Promise<number | null>;
  /** Open `name` for writing from byte 0, replacing what is there on commit. */
  openSink(name: string): Promise<OutputSink>;
  /** After a decode error or a hash mismatch (the sink was already aborted): delete what is left of `name`. */
  discardFailed(name: string): Promise<void>;
}

// -- OPFS ---------------------------------------------------------------

/** Today's target: dreamweave/dats/v1 in OPFS, byte for byte as before targets existed. */
export function opfsOutputTarget(store: GameFileStore): OutputTarget {
  return {
    kind: 'opfs',
    size: (name) => store.size(OPFS_DATS_DIR, name),
    async openSink(name) {
      const out: StoredFile = await store.open(OPFS_DATS_DIR, name);
      let open = true;
      const close = async () => { if (open) { open = false; await out.close().catch(() => {}); } };
      try {
        await guardWrite(name, () => out.truncate(0));
      } catch (e) {
        await close();
        throw e;
      }
      return {
        write: (chunk, at) => guardWrite(name, () => out.write(chunk, at)),
        async commit() {
          try { await guardWrite(name, () => out.flush()); } finally { await close(); }
        },
        abort: close,
      };
    },
    discardFailed: (name) => store.remove(OPFS_DATS_DIR, name).catch(() => {}),
  };
}

// -- folder -------------------------------------------------------------

/**
 * The folder handle a Mode B download writes through: a FileSystemDirectoryHandle the page got from
 * showDirectoryPicker() (structured-cloneable, so it is posted to the worker as is). Tests pass fakes.
 */
export type FolderTargetHandle = FolderWritableDir & {
  readonly kind?: 'directory';
  readonly name: string;
  queryPermission?(d: { mode: 'read' | 'readwrite' }): Promise<'granted' | 'prompt' | 'denied'>;
};

/** The start option that sends the download into a folder. Without it the files go to OPFS as before. */
export interface FolderTargetOption {
  kind: 'folder';
  handle: FolderTargetHandle;
}

const errName = (e: unknown): string => (e as { name?: string })?.name ?? '';
const errText = (e: unknown): string => (e as Error)?.message || String(e);

/** The browser refused to write into the folder: permission was never granted, or was taken back. */
const isPermissionError = (e: unknown) => errName(e) === 'NotAllowedError' || errName(e) === 'SecurityError';

function permissionError(folderName: string, cause?: unknown): FolderTargetError {
  const why = cause === undefined ? '' : ` (${errName(cause) || errText(cause)})`;
  return new FolderTargetError('folder-permission', `The browser does not allow DreamWeave to write into the folder "${folderName}"${why}. Allow it, then start again; nothing is lost.`);
}

/** A file in the folder could not be read (not a refusal, not absent): FolderTargetError('folder-io'), naming both. */
export function folderIoError(name: string, folderName: string, cause: unknown): FolderTargetError {
  if (errName(cause) === 'TypeMismatchError') {
    return new FolderTargetError('folder-io', `The folder "${folderName}" has a folder named ${name}, where the game file goes. Rename or remove it, then start again; the download continues.`);
  }
  return new FolderTargetError('folder-io', `${name} in the folder "${folderName}" could not be read (${errName(cause) || 'Error'}: ${errText(cause)}). Close any program using it and start again; the download continues.`);
}

/** Map a permission refusal to FolderTargetError('folder-permission'); anything else is rethrown as is. */
async function mapPermission<T>(folderName: string, op: () => Promise<T>): Promise<T> {
  try { return await op(); } catch (e) {
    if (isPermissionError(e)) throw permissionError(folderName, e);
    throw e;
  }
}

/**
 * Throws FolderTargetError('folder-permission') unless the browser reports 'readwrite' as granted. Only queries: asking
 * (requestPermission) needs a click and is the page's job. A handle with no permission model counts as granted.
 */
export async function assertFolderWritable(handle: FolderTargetHandle): Promise<void> {
  if (typeof handle.queryPermission !== 'function') return;
  let p: string;
  try { p = await handle.queryPermission({ mode: 'readwrite' }); } catch (e) { throw permissionError(handle.name, e); }
  if (p !== 'granted') throw permissionError(handle.name);
}

/** Bytes buffered before one createWritable write (each write is a round trip to the browser's file process). */
const FOLDER_WRITE_BATCH = 4 * 1024 * 1024;

export interface FolderOutputTarget extends OutputTarget {
  readonly kind: 'folder';
  readonly handle: FolderTargetHandle;
  /** The committed file as the folder shows it now, or null when absent. */
  file(name: string): Promise<FolderFile | null>;
}

export function folderOutputTarget(handle: FolderTargetHandle, writeBatchBytes: number = FOLDER_WRITE_BATCH): FolderOutputTarget {
  const where = handle.name;
  const file = async (name: string): Promise<FolderFile | null> => {
    try {
      return await (await handle.getFileHandle(name)).getFile();
    } catch (e) {
      if (errName(e) === 'NotFoundError') return null;
      if (isPermissionError(e)) throw permissionError(where, e);
      throw folderIoError(name, where, e);
    }
  };
  return {
    kind: 'folder',
    handle,
    file,
    size: async (name) => (await file(name))?.size ?? null,
    async openSink(name) {
      // Whether the name exists before this sink: an abort removes only an entry the sink itself created.
      const existed = (await file(name)) !== null;
      const fh = await mapPermission(where, () => handle.getFileHandle(name, { create: true }));
      let w: Awaited<ReturnType<typeof fh.createWritable>>;
      try {
        w = await mapPermission(where, () => fh.createWritable({ keepExistingData: false }));
      } catch (e) {
        if (!existed) await handle.removeEntry?.(name).catch(() => {});
        throw e;
      }
      // 'closing': close() was called and has not resolved. An abort then still discards the swap and removes an
      // entry this sink created (a close that throws, e.g. QuotaExceededError, commits nothing).
      let state: 'open' | 'closing' | 'committed' | 'aborted' = 'open';
      let written = 0;
      let buf = new Uint8Array(writeBatchBytes);
      let fill = 0;
      const flushBuf = async () => {
        if (fill === 0) return;
        const out = buf.subarray(0, fill);
        await guardWrite(name, () => mapPermission(where, () => w.write(out)));
        // The browser may still hold `out`: never refill an array it was given.
        buf = new Uint8Array(writeBatchBytes);
        fill = 0;
      };
      return {
        async write(chunk, at) {
          if (state !== 'open') throw new Error(`${name} written after it was closed`);
          if (at !== written) throw new Error(`${name} must be written in order (write at ${at}, ${written} written)`);
          let off = 0;
          while (off < chunk.length) {
            const n = Math.min(chunk.length - off, buf.length - fill);
            buf.set(chunk.subarray(off, off + n), fill);
            fill += n;
            off += n;
            if (fill === buf.length) await flushBuf();
          }
          written += chunk.length;
        },
        async commit() {
          if (state !== 'open') throw new Error(`${name} committed after it was closed`);
          await flushBuf();
          state = 'closing';
          await guardWrite(name, () => mapPermission(where, () => w.close()));
          state = 'committed';
        },
        async abort() {
          if (state !== 'open' && state !== 'closing') return;
          state = 'aborted';
          await w.abort().catch(() => {});
          if (!existed) await handle.removeEntry?.(name).catch(() => {});
        },
      };
    },
    // The sink's abort already removed what it created; a file that was in the folder before is the player's.
    discardFailed: async () => {},
  };
}

// -- the sidecar ----------------------------------------------------------

/** The folder's sidecar, or null when it is absent, unreadable or invalid. Never throws. */
export async function readFolderSidecar(handle: FolderDirHandle, pins?: PinTable): Promise<FolderSidecarV1 | null> {
  try {
    const f = await (await handle.getFileHandle(SIDECAR_FILE_NAME)).getFile();
    const parsed = parseFolderSidecar(new TextDecoder().decode(await f.arrayBuffer()), pins);
    return parsed.ok ? parsed.sidecar : null;
  } catch {
    return null;
  }
}

/**
 * Replace the sidecar (createWritable: the old one stays whole until the new one is closed). A refused permission is
 * FolderTargetError('folder-permission'); any other failure (a full disk, a locked file) is a StorageWriteError.
 */
export async function writeFolderSidecar(handle: FolderTargetHandle, s: FolderSidecarV1): Promise<void> {
  await guardWrite(SIDECAR_FILE_NAME, () => mapPermission(handle.name, async () => {
    const fh = await handle.getFileHandle(SIDECAR_FILE_NAME, { create: true });
    const w = await fh.createWritable({ keepExistingData: false });
    try {
      await w.write(new TextEncoder().encode(serializeFolderSidecar(s)));
      await w.close();
    } catch (e) {
      await w.abort().catch(() => {});
      throw e;
    }
  }));
}

/**
 * This browser session's id for the sidecar's `inProgress.owner` (one per worker, i.e. per page). Not secret and not
 * random-for-security: it only has to differ between browsers.
 */
export const SESSION_OWNER: string = (() => {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  return `s-${Date.now().toString(36)}-${Math.floor(performance.now() * 1000).toString(36)}`;
})();

/**
 * Whether a download is writing into this folder now, from this or another browser: the sidecar carries an
 * `inProgress` marker whose heartbeat is younger than SIDECAR_STALE_MS. For the folder UI ("this folder is being
 * downloaded into in another browser"). Reads one small file; never throws (an unreadable folder answers false).
 * Call it BEFORE starting a download: while this page's own download runs, it answers true for that download too.
 */
export async function folderDownloadInProgress(
  handle: FolderDirHandle,
  opts: { now?: () => number; staleMs?: number; exceptOwner?: string } = {},
): Promise<boolean> {
  let inProgress;
  try {
    const f = await (await handle.getFileHandle(SIDECAR_FILE_NAME)).getFile();
    inProgress = parseSidecarInProgress(new TextDecoder().decode(await f.arrayBuffer()));
  } catch {
    return false;
  }
  if (!inProgress) return false;
  if (opts.exceptOwner !== undefined && inProgress.owner === opts.exceptOwner) return false;
  return sidecarInProgress({ v: 1, updatedAt: '', files: {}, inProgress }, (opts.now ?? Date.now)(), opts.staleMs ?? SIDECAR_STALE_MS);
}
