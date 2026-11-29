/**
 * Import the player's own game files (from `<input type=file multiple>` or
 * showOpenFilePicker) into dreamweave/dats/v1.
 *
 * Owner decision (plan r2 Q6): a file whose hash differs from the pin is
 * ACCEPTED and recorded `pinned: false`; there is no allowlist. A required
 * file (portal, cell, local) that is missing, empty, truncated or unreadable
 * gets a clear per-file error. highres is optional.
 */
import { ALL_ROLES, DAT_FILE_NAMES, DAT_PINS, OPFS_DATS_DIR, OPFS_WORK_DIR, REQUIRED_ROLES, importNameFor, spoolNameFor, type DatRole } from './pins.js';
import { DAT_HEADER_PROBE_BYTES, validateDatHeader } from './datHeader.js';
import { Sha256 } from './sha256.js';
import { matchesPin, type PinTable } from './state.js';
import { StateKeeper } from './stateKeeper.js';
import type { GameFileStore } from './store.js';
import { checkStorage, type StorageEstimateLike } from './storageCheck.js';
import { AbortedError, PauseGate } from './throttle.js';
import { guardWrite, isOutOfSpace, storageCauseName } from './errors.js';
import type { AcquisitionProgress, AcquisitionStatus, FileProgress, LocalFileOutcome, LocalImportResult } from './types.js';

/** The File surface used (a DOM File satisfies it). */
export interface LocalFileLike {
  readonly name: string;
  readonly size: number;
  slice(start?: number, end?: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

const COPY_CHUNK = 8 * 1024 * 1024;

export interface RoleMapping<F extends LocalFileLike = LocalFileLike> {
  byRole: Partial<Record<DatRole, F>>;
  /** Files whose names are not a game file. */
  ignored: string[];
  /** Roles supplied more than once (the first file is kept). */
  duplicates: DatRole[];
}

/** Map files to roles by exact file name, ignoring case. */
export function mapFilesToRoles<F extends LocalFileLike>(files: readonly F[]): RoleMapping<F> {
  const byName = new Map(ALL_ROLES.map((r) => [DAT_FILE_NAMES[r].toLowerCase(), r] as const));
  const byRole: Partial<Record<DatRole, F>> = {};
  const ignored: string[] = [];
  const duplicates: DatRole[] = [];
  for (const f of files) {
    const base = f.name.replace(/^.*[\\/]/, '').toLowerCase();
    const role = byName.get(base);
    if (!role) { ignored.push(f.name); continue; }
    if (byRole[role]) { if (!duplicates.includes(role)) duplicates.push(role); continue; }
    byRole[role] = f;
  }
  return { byRole, ignored, duplicates };
}

export interface LocalImportDeps {
  store: GameFileStore;
  pins?: PinTable;
  estimate?: () => Promise<StorageEstimateLike | null>;
  onProgress?: (p: AcquisitionProgress) => void;
  gate?: PauseGate;
  now?: () => number;
}

const describeReadError = (e: unknown) => `the file could not be read (${(e as Error)?.message ?? e}); it may have been moved or changed while copying`;

export async function importLocalFiles(files: readonly LocalFileLike[], deps: LocalImportDeps, signal: AbortSignal, storagePersisted?: boolean | null): Promise<LocalImportResult> {
  const pins = deps.pins ?? DAT_PINS;
  const now = deps.now ?? (() => performance.now());
  const { store } = deps;
  const keeper = await StateKeeper.load(store, pins);
  if (storagePersisted !== undefined) keeper.state.storagePersisted = storagePersisted;
  const { byRole, ignored, duplicates } = mapFilesToRoles(files);
  const outcomes = new Map<DatRole, LocalFileOutcome>();
  const valid: Array<{ role: DatRole; file: LocalFileLike }> = [];

  // 1. Validate every supplied file's header before touching storage.
  for (const role of ALL_ROLES) {
    const file = byRole[role];
    if (!file) continue;
    if (duplicates.includes(role)) {
      outcomes.set(role, { role, status: 'invalid', fileName: file.name, error: `more than one ${DAT_FILE_NAMES[role]} was chosen; choose it once` });
      continue;
    }
    let head: Uint8Array;
    try {
      head = new Uint8Array(await file.slice(0, DAT_HEADER_PROBE_BYTES).arrayBuffer());
    } catch (e) {
      outcomes.set(role, { role, status: 'invalid', fileName: file.name, error: describeReadError(e) });
      continue;
    }
    const check = validateDatHeader(head, file.size, role);
    if (!check.ok) {
      outcomes.set(role, { role, status: 'invalid', fileName: file.name, error: `${DAT_FILE_NAMES[role]}: ${check.error}` });
      continue;
    }
    valid.push({ role, file });
  }

  // 2. Free space. Each file is copied beside the one it replaces and swapped in
  // only once complete, so the largest replaced file is counted twice at the peak.
  // Without an atomic rename (store.canMove false) the swap writes a second copy
  // of the file being moved, so the largest new file is counted once more.
  let replacing = 0;
  let largestReplaced = 0;
  for (const v of valid) {
    const old = (await store.size(OPFS_DATS_DIR, DAT_FILE_NAMES[v.role])) ?? 0;
    replacing += old;
    largestReplaced = Math.max(largestReplaced, old);
  }
  const total = valid.reduce((n, v) => n + v.file.size, 0);
  const largestNew = valid.reduce((n, v) => Math.max(n, v.file.size), 0);
  const space = checkStorage(deps.estimate ? await deps.estimate() : null, total - replacing + largestReplaced + (store.canMove ? 0 : largestNew));
  const perFile: FileProgress[] = valid.map((v) => ({ role: v.role, name: DAT_FILE_NAMES[v.role], phase: 'pending', bytesDone: 0, bytesTotal: v.file.size, written: 0, writtenTotal: v.file.size }));
  let status: AcquisitionStatus = 'importing';
  const started = now();
  const progress = (): AcquisitionProgress => {
    const bytesDone = perFile.reduce((n, f) => n + f.bytesDone, 0);
    const bytesTotal = perFile.reduce((n, f) => n + f.bytesTotal, 0);
    const secs = (now() - started) / 1000;
    const rateBps = secs > 0 ? bytesDone / secs : 0;
    return { source: 'local', status, bytesDone, bytesTotal, perFile, rateBps, etaSeconds: rateBps > 0 ? (bytesTotal - bytesDone) / rateBps : null, networkBytes: 0, resumedBytes: 0 };
  };
  const emit = () => { try { deps.onProgress?.(progress()); } catch { /* listener bug */ } };

  // A file state.json calls complete but whose size on disk is not the recorded one is NOT kept: a repair
  // that supplies only the other files must not report success over a damaged file (the boot gate would loop).
  const intact = new Set<DatRole>();
  for (const role of ALL_ROLES) {
    const f = keeper.state.files[role];
    if (f?.complete && (await store.size(OPFS_DATS_DIR, DAT_FILE_NAMES[role])) === f.size) intact.add(role);
  }

  /** `notCopiedReason`: why valid files that were never copied were not (storage short, stopped). */
  const finish = (ok: boolean, error?: string, notCopiedReason?: string): LocalImportResult => {
    for (const { role, file } of valid) {
      if (!outcomes.has(role)) outcomes.set(role, { role, status: 'not-copied', fileName: file.name, error: `${DAT_FILE_NAMES[role]} was not copied: ${notCopiedReason ?? 'the import stopped first'}` });
    }
    for (const role of REQUIRED_ROLES) {
      if (outcomes.has(role)) continue;
      const f = keeper.state.files[role];
      outcomes.set(role, f?.complete && intact.has(role)
        ? { role, status: 'kept', pinned: f.pinned, sha256: f.sha256 ?? undefined }
        : { role, status: 'missing', error: f?.complete ? `${DAT_FILE_NAMES[role]} on this device is damaged; choose it again` : `${DAT_FILE_NAMES[role]} is required and was not chosen` });
    }
    if (!outcomes.has('highres')) {
      const f = keeper.state.files.highres;
      outcomes.set('highres', f?.complete && intact.has('highres') ? { role: 'highres', status: 'kept', pinned: f.pinned, sha256: f.sha256 ?? undefined } : { role: 'highres', status: 'absent' });
    }
    const list = ALL_ROLES.map((r) => outcomes.get(r)!);
    // Every outcome is reported per file, but only a required file's problem fails the import:
    // a bad optional client_highres.dat is skipped and the game runs without it.
    const problems = list.filter((o) => (o.status === 'missing' || o.status === 'invalid' || o.status === 'not-copied') && REQUIRED_ROLES.includes(o.role));
    const allOk = ok && problems.length === 0;
    status = allOk ? 'complete' : (status === 'cancelled' ? 'cancelled' : 'error');
    emit();
    return {
      ok: allOk, status, files: list, ignored, perFile, state: keeper.state,
      error: allOk ? undefined : error ?? problems.map((p) => p.error).join('\n'),
    };
  };

  if (!space.ok) return finish(false, space.error, 'there is not enough storage space');

  // 3. Copy each valid file into the work directory, verify it, then move it over
  // the real one. A failed or stopped copy leaves the previous file and its state record intact.
  for (const [i, { role, file }] of valid.entries()) {
    const name = DAT_FILE_NAMES[role];
    const tmp = importNameFor(name);
    const fp = perFile[i];
    fp.phase = 'copying';
    await store.remove(OPFS_WORK_DIR, tmp).catch(() => {});
    const out = await store.open(OPFS_WORK_DIR, tmp);
    const hasher = new Sha256();
    let pos = 0;
    let failure: string | null = null;
    let stopped = false;
    try {
      await guardWrite(tmp, () => out.truncate(0));
      while (pos < file.size) {
        if (signal.aborted) throw new AbortedError();
        await deps.gate?.wait(signal);
        const end = Math.min(file.size, pos + COPY_CHUNK);
        let chunk: Uint8Array;
        try {
          chunk = new Uint8Array(await file.slice(pos, end).arrayBuffer());
        } catch (e) {
          failure = describeReadError(e);
          break;
        }
        if (chunk.length !== end - pos) { failure = 'the file changed size while copying (truncated?)'; break; }
        hasher.update(chunk);
        await guardWrite(tmp, () => out.write(chunk, pos));
        pos = end;
        fp.bytesDone = fp.written = pos;
        emit();
      }
      if (!failure) await guardWrite(tmp, () => out.flush());
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') stopped = true;
      else failure = isOutOfSpace(e) ? `there is not enough storage space to save it (${storageCauseName(e)})` : `could not save the file (${storageCauseName(e)}: ${(e as Error)?.message ?? e})`;
    }
    await out.close().catch(() => {});
    if (stopped || failure) {
      await store.remove(OPFS_WORK_DIR, tmp).catch(() => {});
      fp.phase = stopped ? 'pending' : 'error';
      if (stopped) {
        status = 'cancelled';
        outcomes.set(role, { role, status: 'not-copied', fileName: file.name, error: `${name} was not copied: the copy was stopped before it finished` });
        return finish(false, 'The copy was stopped. Files already present were kept.', 'the copy was stopped before this file');
      }
      fp.error = failure!;
      // A previous good copy (and its record) stays as it was; otherwise record why there is none.
      if (!keeper.state.files[role]?.complete) {
        keeper.state.files[role] = { name, size: file.size, sha256: null, pinned: false, source: 'local', complete: false, resume: null, error: failure };
        await keeper.save();
      }
      outcomes.set(role, { role, status: 'invalid', fileName: file.name, error: `${name}: ${failure}` });
      continue;
    }
    const sha = hasher.digestHex();
    const pinned = matchesPin(role, file.size, sha, pins);
    try {
      if ((await store.size(OPFS_WORK_DIR, tmp)) !== file.size) throw new Error('the copy is incomplete');
      // Incomplete while the swap runs, so a crash mid-swap never leaves "complete" over a missing file.
      keeper.state.files[role] = { name, size: file.size, sha256: null, pinned: false, source: 'local', complete: false, resume: null, error: null };
      await keeper.save();
      await store.remove(OPFS_WORK_DIR, spoolNameFor(name)).catch(() => {});
      await store.move(OPFS_WORK_DIR, tmp, OPFS_DATS_DIR, name);
    } catch (e) {
      await store.remove(OPFS_WORK_DIR, tmp).catch(() => {});
      const msg = isOutOfSpace(e) ? `there is not enough storage space to save it (${storageCauseName(e)})` : `could not save the file (${storageCauseName(e)}: ${(e as Error)?.message ?? e})`;
      fp.phase = 'error';
      fp.error = msg;
      keeper.state.files[role] = { name, size: file.size, sha256: null, pinned: false, source: 'local', complete: false, resume: null, error: msg };
      await keeper.save();
      outcomes.set(role, { role, status: 'invalid', fileName: file.name, error: `${name}: ${msg}` });
      continue;
    }
    keeper.state.files[role] = { name, size: file.size, sha256: sha, pinned, source: 'local', complete: true, resume: null, error: null };
    await keeper.save();
    fp.phase = 'done';
    outcomes.set(role, { role, status: 'imported', fileName: file.name, pinned, sha256: sha });
    emit();
  }
  return finish(true);
}
