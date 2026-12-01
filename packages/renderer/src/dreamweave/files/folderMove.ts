/**
 * "Move to a folder" (design step 5): copy this browser's finished game files (OPFS dreamweave/dats/v1, the complete
 * files state.json records) into a folder the player chose, so other browsers on this PC can read them there.
 *
 * Every rule of the download into a folder applies, because both run through the same code: the folder output target
 * (outputTarget.ts: createWritable, committed only on close, an abort leaves nothing under the name) and FolderSession
 * (folderSession.ts: busy check, sidecar, files the sidecar vouches for are kept, an identical file is adopted by its
 * hash, any other game file in the folder is never overwritten, the heartbeat, the 'dreamweave' binding).
 *
 * Each file is read from OPFS in slices and hashed as it is written; the hash must equal state.json's sha256 or the
 * file is aborted before it commits (nothing is left under its name). After each commit the sidecar records it. When
 * every file is in the folder, the folder is bound, so the next boot reads the files from it. The browser copy is kept
 * (owner default); removeBrowserCopy deletes it, and only when datSource vouches for the folder.
 *
 * Both run in the game-file worker under the exclusive Web Lock (workerCore.ts).
 */
import { FatalDownloadError, isFolderTargetError, isOutOfSpace, isStorageWriteError, storageCauseName } from './errors.js';
import { assertFolderWritable, folderOutputTarget, type FolderTargetHandle, type OutputSink } from './outputTarget.js';
import { SIDECAR_FILE_NAME, SIDECAR_HEARTBEAT_MS, type FolderBindingV1 } from './folderBinding.js';
import { FolderSession, hashFolderFile, type FolderFileSpec } from './folderSession.js';
import { vouchesForBrowserCopy, type ExpectedFile, type FolderVouch } from './datSource.js';
import { ALL_ROLES, DAT_FILE_NAMES, DAT_PINS, OPFS_DATS_DIR, REQUIRED_ROLES, type DatRole } from './pins.js';
import { Sha256 } from './sha256.js';
import { StateKeeper } from './stateKeeper.js';
import { AbortedError, PauseGate } from './throttle.js';
import type { PinTable } from './state.js';
import type { GameFileStore, StoredFile } from './store.js';
import type { AcquisitionProgress, AcquisitionStatus, FileProgress, MoveErrorCode, MoveResult, RemoveCopyResult } from './types.js';

export interface MoveDeps {
  store: GameFileStore;
  /** The pin table state.json and the sidecar are checked against (default DAT_PINS). */
  pins?: PinTable;
  onProgress?: (p: AcquisitionProgress) => void;
  /** Shared pause gate (the worker's pause/resume). */
  gate?: PauseGate;
  /** Monotonic clock for the rate (default performance.now). */
  now?: () => number;
  /** Progress cadence; 0 sends only the reports at each file's start and end. */
  progressIntervalMs?: number;
  /** Wall-clock time for the sidecar and the binding (default Date.now). */
  wallNow?: () => number;
  heartbeatMs?: number;
  saveBinding?: (b: FolderBindingV1) => Promise<void>;
  samplePins?: Readonly<Record<DatRole, string | null>>;
  /** Bytes buffered per createWritable write (default 4 MiB). */
  folderWriteBatchBytes?: number;
  /** Bytes read from OPFS per slice (default 4 MiB). A cancel stops between slices. */
  sliceBytes?: number;
}

/** A typed stop of the move (MoveResult.errorCode) that is not one of the folder target's own. */
class MoveError extends Error {
  constructor(readonly code: MoveErrorCode, message: string) { super(message); this.name = 'MoveError'; }
}

const DEFAULT_SLICE = 4 * 1024 * 1024;
const RATE_WINDOW_MS = 5000;
const isAbort = (e: unknown) => (e as { name?: string })?.name === 'AbortError';

interface Item { spec: FolderFileSpec; progress: FileProgress }

class FolderMove {
  private status: AcquisitionStatus = 'idle';
  private items: Item[] = [];
  private copied = 0;
  private samples: Array<[number, number]> = [];
  private lastEmit = -Infinity;
  private readonly now: () => number;
  private readonly pins: PinTable;

  constructor(private readonly handle: FolderTargetHandle, private readonly deps: MoveDeps) {
    this.now = deps.now ?? (() => performance.now());
    this.pins = deps.pins ?? DAT_PINS;
  }

  async run(signal: AbortSignal): Promise<MoveResult> {
    const gate = this.deps.gate ?? new PauseGate();
    let session: FolderSession | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let kept: DatRole[] = [];
    try {
      this.setStatus('checking');
      const h = this.handle;
      if (!h || typeof h.getFileHandle !== 'function') throw new Error('the move needs a folder handle');
      const folder = folderOutputTarget(h, this.deps.folderWriteBatchBytes);
      await assertFolderWritable(h);
      const specs = await this.browserCopy();
      session = new FolderSession(folder, { pins: this.pins, wallNow: this.deps.wallNow, saveBinding: this.deps.saveBinding, samplePins: this.deps.samplePins });
      await session.prepare(specs, { signal, overwrite: false, replaceHint: 'choose another folder' });
      kept = specs.filter((s) => session!.vouched.has(s.role)).map((s) => s.role);
      this.items = specs.map((spec) => {
        const done = session!.vouched.has(spec.role);
        return { spec, progress: { role: spec.role, name: spec.name, phase: done ? 'skipped' : 'pending', bytesDone: done ? spec.size : 0, bytesTotal: spec.size, written: done ? spec.size : 0, writtenTotal: spec.size } };
      });
      const todo = this.items.filter((i) => i.progress.phase === 'pending');
      if (todo.length) {
        await session.startHeartbeat();
        const s = session;
        heartbeat = setInterval(() => { void s.beat(); }, this.deps.heartbeatMs ?? SIDECAR_HEARTBEAT_MS);
      }
      this.setStatus(gate.paused ? 'paused' : 'moving');
      for (const item of todo) await this.copy(item, folder, session, gate, signal);
      await session.bind();
      this.setStatus('complete');
      return this.result(true, kept);
    } catch (e) {
      if ((isAbort(e) || e instanceof AbortedError) && signal.aborted) {
        this.status = 'cancelled';
        return this.result(false, kept, 'The move was stopped. This browser still has its game files; the files already moved stay in the folder.');
      }
      this.status = 'error';
      const code = e instanceof MoveError ? e.code : isFolderTargetError(e) ? e.code : undefined;
      return this.result(false, kept, (e as Error)?.message ?? String(e), code as MoveErrorCode | undefined);
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      if (heartbeat) await session!.endHeartbeat();
      this.emit(true);
    }
  }

  /** Every finished file of the browser copy (state.json says complete AND the file in OPFS has its size). */
  private async browserCopy(): Promise<FolderFileSpec[]> {
    const { store } = this.deps;
    const state = (await StateKeeper.load(store, this.pins)).state; // read only: the move never changes state.json
    const specs: FolderFileSpec[] = [];
    for (const role of ALL_ROLES) {
      const f = state.files[role];
      if (f?.complete && f.sha256 && (await store.size(OPFS_DATS_DIR, f.name)) === f.size) specs.push({ role, name: f.name, size: f.size, sha256: f.sha256 });
    }
    const missing = REQUIRED_ROLES.filter((r) => !specs.some((s) => s.role === r)).map((r) => DAT_FILE_NAMES[r]);
    if (missing.length) {
      throw new MoveError('no-browser-copy', `This browser does not have every game file to move (${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} missing). Get the game files first.`);
    }
    return specs;
  }

  /** Stream one file from OPFS into the folder, hashing as it goes; commit only when the hash is state.json's. */
  private async copy(item: Item, folder: ReturnType<typeof folderOutputTarget>, session: FolderSession, gate: PauseGate, signal: AbortSignal): Promise<void> {
    const { spec, progress } = item;
    const where = `the folder "${this.handle.name}"`;
    const slice = this.deps.sliceBytes ?? DEFAULT_SLICE;
    progress.phase = 'copying';
    this.emit(true);
    let src: StoredFile | null = null;
    let sink: OutputSink | null = null;
    let sha: string;
    try {
      src = await this.deps.store.open(OPFS_DATS_DIR, spec.name);
      sink = await folder.openSink(spec.name);
      const hasher = new Sha256();
      for (let at = 0; at < spec.size;) {
        if (signal.aborted) throw new AbortedError();
        await gate.wait(signal);
        const n = Math.min(slice, spec.size - at);
        const buf = new Uint8Array(n);
        const got = await src.read(buf, at);
        if (got !== n) throw new MoveError('browser-copy-mismatch', `${spec.name} in this browser's storage could not be read (read ${got} of ${n} bytes at ${at}). It was not moved.`);
        hasher.update(buf);
        await sink.write(buf, at);
        at += n;
        progress.bytesDone = progress.written = at;
        this.copied += n;
        this.emit(false);
      }
      sha = hasher.digestHex();
      if (sha !== spec.sha256) {
        throw new MoveError('browser-copy-mismatch', `${spec.name} in this browser's storage does not match its record (SHA-256 ${sha}), so it was not moved. Nothing was written to the folder under its name.`);
      }
      await sink.commit();
      sink = null;
    } catch (e) {
      // Never committed: the folder shows nothing under this name that this move created.
      await sink?.abort();
      progress.phase = 'error';
      if (isStorageWriteError(e)) {
        progress.error = isOutOfSpace(e)
          ? `Ran out of space while writing ${spec.name} to ${where} (${storageCauseName(e)}). Free up disk space, then move again.`
          : `Could not write ${spec.name} to ${where} (${storageCauseName(e)}). Close any program using the folder, then move again.`;
        throw new FatalDownloadError(progress.error);
      }
      if (!isAbort(e) && !(e instanceof AbortedError)) progress.error = (e as Error)?.message ?? String(e);
      throw e;
    } finally {
      await src?.close().catch(() => {});
    }
    await session.entry(spec, spec.size, sha);
    try {
      await session.saveSidecar();
    } catch (e) {
      if (isStorageWriteError(e)) throw new FatalDownloadError(`Could not write ${SIDECAR_FILE_NAME} to ${where} (${storageCauseName(e)}). Move again; the files already in the folder are not copied again.`);
      throw e;
    }
    progress.phase = 'done';
    this.emit(true);
  }

  private setStatus(s: AcquisitionStatus): void { this.status = s; this.emit(true); }

  private result(ok: boolean, kept: DatRole[], error?: string, errorCode?: MoveErrorCode): MoveResult {
    return {
      ok, status: this.status, perFile: this.items.map((i) => ({ ...i.progress })),
      moved: this.items.filter((i) => i.progress.phase === 'done').map((i) => i.spec.role),
      kept,
      browserCopyBytes: this.items.reduce((n, i) => n + i.spec.size, 0),
      ...(error !== undefined ? { error } : {}),
      ...(errorCode ? { errorCode } : {}),
    };
  }

  private progress(): AcquisitionProgress {
    const perFile = this.items.map((i) => ({ ...i.progress }));
    const bytesDone = perFile.reduce((n, f) => n + f.bytesDone, 0);
    const bytesTotal = perFile.reduce((n, f) => n + f.bytesTotal, 0);
    const t = this.now();
    this.samples.push([t, this.copied]);
    while (this.samples.length > 2 && t - this.samples[0][0] > RATE_WINDOW_MS) this.samples.shift();
    const [t0, b0] = this.samples[0];
    const rateBps = t - t0 > 0 && this.status === 'moving' ? ((this.copied - b0) / (t - t0)) * 1000 : 0;
    const remaining = bytesTotal - bytesDone;
    const kept = this.items.filter((i) => i.progress.phase === 'skipped').reduce((n, i) => n + i.spec.size, 0);
    return {
      source: 'move', status: this.status, bytesDone, bytesTotal, perFile, rateBps,
      etaSeconds: remaining === 0 ? 0 : rateBps > 0 ? remaining / rateBps : null,
      networkBytes: 0, resumedBytes: kept,
    };
  }

  /** Report progress: always when `force`, else at most every progressIntervalMs (default 250 ms). */
  private emit(force: boolean): void {
    const t = this.now();
    const every = this.deps.progressIntervalMs ?? 250;
    if (!force && (every === 0 || t - this.lastEmit < every)) return;
    this.lastEmit = t;
    try { this.deps.onProgress?.(this.progress()); } catch { /* a listener's bug must not stop the move */ }
  }
}

/** Copy this browser's game files into the folder (see the module comment). Never rejects; the result says what happened. */
export function moveBrowserCopyToFolder(handle: FolderTargetHandle, deps: MoveDeps, signal: AbortSignal): Promise<MoveResult> {
  return new FolderMove(handle, deps).run(signal);
}

export interface RemoveCopyDeps {
  /** Default datSource.vouchesForBrowserCopy (with `pins`). */
  vouch?: (expected: Partial<Record<DatRole, ExpectedFile>>) => Promise<FolderVouch>;
  pins?: PinTable;
  /** Stops the hashing between slices: nothing is deleted. */
  signal?: AbortSignal;
  gate?: PauseGate;
  /** Progress of the hashing (source 'move', status 'verifying'). */
  onProgress?: (p: AcquisitionProgress) => void;
  /** Bytes read per hash slice (default 4 MiB). */
  sliceBytes?: number;
}

/**
 * "Remove browser copy": delete this browser's game files (OPFS dreamweave/dats/v1) and their state.json entries, ONLY
 * for the roles the bound folder holds as THIS browser's files, and only after proving it:
 * 1. datSource.vouchesForBrowserCopy: a usable DreamWeave folder whose sidecar describes its files as they are now, with
 *    the same size and sha256 as this browser's state.json (every required role must pass);
 * 2. each of those files, read through the checked source, hashes in full to state.json's sha256 at state.json's size.
 * Any failure deletes nothing (errorCode 'not-vouched'); a cancel during the hashing deletes nothing (cancelled). A role
 * the folder does not vouch for (a highres file the folder lacks) stays in OPFS and in state.json. state.json is saved
 * before any file is removed, so a stop half way never leaves a record that claims a deleted file. The caller holds the
 * exclusive Web Lock.
 */
export async function removeBrowserCopy(store: GameFileStore, deps: RemoveCopyDeps = {}): Promise<RemoveCopyResult> {
  const pins = deps.pins ?? DAT_PINS;
  const signal = deps.signal ?? new AbortController().signal;
  let perFile: FileProgress[] = [];
  const emit = (status: AcquisitionStatus): void => {
    const bytesDone = perFile.reduce((n, f) => n + f.bytesDone, 0);
    const bytesTotal = perFile.reduce((n, f) => n + f.bytesTotal, 0);
    try {
      deps.onProgress?.({ source: 'move', status, bytesDone, bytesTotal, perFile: perFile.map((f) => ({ ...f })), rateBps: 0, etaSeconds: null, networkBytes: 0, resumedBytes: 0 });
    } catch { /* a listener's bug must not stop the check */ }
  };
  // Every refusal ends with a final 'error' report, so a client that saw 'verifying' does not stay there.
  const kept = (reason: string): RemoveCopyResult => {
    emit('error');
    return { ok: false, errorCode: 'not-vouched', error: `The browser copy was kept: ${reason}.` };
  };
  const cancelled = (): RemoveCopyResult => {
    emit('cancelled');
    return { ok: false, cancelled: true, error: 'The check was stopped. The browser copy was kept.' };
  };
  const keeper = await StateKeeper.load(store, pins);
  const expected: Partial<Record<DatRole, ExpectedFile>> = {};
  for (const role of ALL_ROLES) {
    const f = keeper.state.files[role];
    if (f?.complete && f.sha256) expected[role] = { size: f.size, sha256: f.sha256 };
  }
  let v: FolderVouch;
  try { v = await (deps.vouch ?? ((e) => vouchesForBrowserCopy(e, { pins })))(expected); } catch (e) { v = { ok: false, reason: (e as Error)?.message ?? String(e) }; }
  if (!v.ok) return kept(v.reason);
  const vouch = v;
  if (REQUIRED_ROLES.some((r) => !vouch.roles.includes(r))) return kept('the folder does not hold every game file');

  // Prove each file by its full hash before anything is deleted.
  perFile = vouch.roles.map((role) => ({ role, name: DAT_FILE_NAMES[role], phase: 'pending', bytesDone: 0, bytesTotal: expected[role]!.size, written: 0, writtenTotal: 0 }));
  emit('verifying');
  for (const item of perFile) {
    const exp = expected[item.role]!;
    item.phase = 'copying';
    let sha: string;
    try {
      const file = await vouch.fileFor(item.role);
      if (file.size !== exp.size) return kept(`${item.name} in the folder "${vouch.folderName}" is ${file.size} bytes, not ${exp.size}`);
      sha = await hashFolderFile(item.name, file, vouch.folderName, signal, {
        sliceBytes: deps.sliceBytes, gate: deps.gate,
        onBytes: (n) => { item.bytesDone += n; emit('verifying'); },
      });
    } catch (e) {
      if (isAbort(e) && signal.aborted) return cancelled();
      return kept((e as Error)?.message ?? String(e));
    }
    if (sha !== exp.sha256) return kept(`${item.name} in the folder "${vouch.folderName}" does not match this browser's copy (SHA-256 ${sha})`);
    item.phase = 'done';
  }
  if (signal.aborted) return cancelled();
  // A file hashed early may have changed while a later one hashed: every vouched file must still be the one that was
  // checked (fileFor refuses a size or lastModified change) right before anything is deleted.
  for (const role of vouch.roles) {
    try { await vouch.fileFor(role); } catch (e) { return kept(`${DAT_FILE_NAMES[role]} changed in the folder while it was checked (${(e as Error)?.message ?? String(e)})`); }
  }

  // Per role: remove the file, then drop its record and save. A remove that fails keeps that role's record (and every
  // later role's file and record), so state.json never claims a removed file and no file is left unrecorded.
  const removed: string[] = [];
  for (const role of vouch.roles) {
    const name = DAT_FILE_NAMES[role];
    try {
      await store.remove(OPFS_DATS_DIR, name);
    } catch (e) {
      emit('error');
      return {
        ok: false, errorCode: 'remove-failed', removed,
        error: `${name} could not be removed from this browser's storage (${(e as Error)?.message ?? String(e)}). It and the files after it are kept; try again.`,
      };
    }
    if (keeper.state.files[role]) delete keeper.state.files[role];
    removed.push(name);
    await keeper.save();
  }
  emit('complete');
  return { ok: true, removed };
}
