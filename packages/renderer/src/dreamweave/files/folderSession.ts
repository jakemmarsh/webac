/**
 * One run writing game files into a DreamWeave folder (Mode B): the checks before anything is written, the folder's
 * sidecar, the in-progress heartbeat, and the binding at the end. The MEGA download (megaDownload.ts) and "Move to a
 * folder" (folderMove.ts) both run through it, so they follow the same rules:
 *
 * - another download or move writing into the folder now (a fresh sidecar `inProgress` marker another browser session
 *   wrote; this session's own, left by a run that could not clear it, does not count): FolderTargetError 'folder-busy';
 * - a game file the sidecar vouches for (its size and full SHA-256 equal what the run would write, and the file still
 *   has the size and lastModified the sidecar recorded) is kept as it is and not written again;
 * - a non-empty game file the sidecar does not vouch for, whose bytes hash to exactly what the run would write, is
 *   adopted (recorded from the snapshot that was hashed, never from a fresh look);
 * - any other non-empty game file is the player's: never overwritten unless the run allows it (`overwrite`, the
 *   download only): 'folder-has-game-files'.
 *
 * Every file written goes through the folder output target (outputTarget.ts: createWritable, committed only on close,
 * an abort leaves nothing under the name). The sidecar records each committed file; bind() saves the 'dreamweave'
 * binding (folderBinding.ts) so the boot reads the folder (datSource.ts).
 */
import { FatalDownloadError, FolderTargetError, isFolderTargetError, isStorageWriteError, storageFailureMessage } from './errors.js';
import {
  SESSION_OWNER, folderDownloadInProgress, folderIoError, readFolderSidecar, writeFolderSidecar, type FolderOutputTarget,
} from './outputTarget.js';
import {
  FOLDER_BINDING_TIMEOUT_MS, SIDECAR_FILE_NAME, setFolderBinding, withTimeout,
  type FolderBindingV1, type FolderDirHandle, type FolderFile, type FolderFileRecord, type FolderSidecarV1,
} from './folderBinding.js';
import { samplePinned } from './datSource.js';
import { sampleFingerprint } from './sampleFingerprint.js';
import { Sha256 } from './sha256.js';
import { AbortedError } from './throttle.js';
import { matchesPin, type PinTable } from './state.js';
import type { DatRole } from './pins.js';

/** One game file a run would put into the folder: what the folder's copy must be to count as that file. */
export interface FolderFileSpec {
  role: DatRole;
  name: string;
  size: number;
  /** Its full SHA-256 (lower-case hex). null: nothing in the folder can stand for it (never vouched, never adopted). */
  sha256: string | null;
}

export interface FolderSessionDeps {
  /** The pin table the sidecar's `pinned` flags are checked against. */
  pins: PinTable;
  /** Wall-clock time for the sidecar and the binding (default Date.now). */
  wallNow?: () => number;
  /** Store the binding (default folderBinding.setFolderBinding). */
  saveBinding?: (b: FolderBindingV1) => Promise<void>;
  /** The sample pins a file is checked against for the binding (default DAT_SAMPLE_PINS). */
  samplePins?: Readonly<Record<DatRole, string | null>>;
}

/** Bytes read per slice when a file in the folder is hashed. */
export const FOLDER_HASH_SLICE = 4 * 1024 * 1024;

/**
 * SHA-256 (lower-case hex) of a file in a folder, read in slices (default FOLDER_HASH_SLICE). A read failure is
 * FolderTargetError 'folder-io' naming the file and folder; a cancel stops it between slices (AbortedError). `onBytes`
 * sees each slice's length after it is hashed; `gate` pauses between slices.
 */
export async function hashFolderFile(
  name: string, file: FolderFile, folderName: string, signal: AbortSignal,
  o: { sliceBytes?: number; onBytes?: (n: number) => void; gate?: { wait(signal?: AbortSignal): Promise<void> } } = {},
): Promise<string> {
  const slice = o.sliceBytes ?? FOLDER_HASH_SLICE;
  const h = new Sha256();
  for (let at = 0; at < file.size; at += slice) {
    if (signal.aborted) throw new AbortedError();
    await o.gate?.wait(signal);
    const end = Math.min(file.size, at + slice);
    let b: Uint8Array;
    try {
      b = new Uint8Array(await file.slice(at, end).arrayBuffer());
      if (b.byteLength !== end - at) throw new Error(`short read at ${at}: ${b.byteLength} of ${end - at} bytes`);
    } catch (e) {
      throw folderIoError(name, folderName, e);
    }
    h.update(b);
    o.onBytes?.(b.byteLength);
  }
  return h.digestHex();
}

export class FolderSession {
  private sidecar: FolderSidecarV1 | null = null;
  private sidecarChain: Promise<void> = Promise.resolve();
  /** Roles whose file in the folder the sidecar vouches for (or that were adopted): the run does not write them. */
  readonly vouched = new Set<DatRole>();

  constructor(readonly folder: FolderOutputTarget, private readonly deps: FolderSessionDeps) {}

  wallNow(): number { return (this.deps.wallNow ?? Date.now)(); }

  /**
   * The checks before anything is written into the folder, and the folder's sidecar (an unreadable or invalid one
   * starts empty and is replaced). Fills `vouched`. Throws FolderTargetError 'folder-busy' or 'folder-has-game-files'
   * (unless `overwrite`), 'folder-io' for a file that cannot be read, AbortedError on a cancel during an adoption hash.
   * `replaceHint`: how the has-game-files message ends ("choose to replace them" only where the run can).
   */
  async prepare(files: readonly FolderFileSpec[], o: { signal: AbortSignal; overwrite: boolean; replaceHint: string }): Promise<void> {
    const folder = this.folder;
    if (await folderDownloadInProgress(folder.handle, { now: () => this.wallNow(), exceptOwner: SESSION_OWNER })) {
      throw new FolderTargetError('folder-busy', `Another browser is downloading the game files into the folder "${folder.handle.name}" right now. Wait for it to finish, or try again in a minute if it was closed.`);
    }
    const s = await readFolderSidecar(folder.handle, this.deps.pins);
    this.sidecar = { v: 1, updatedAt: new Date(this.wallNow()).toISOString(), files: { ...(s?.files ?? {}) } };
    const strays: string[] = [];
    let recovered = false;
    for (const spec of files) {
      if (await this.folderHas(spec)) { this.vouched.add(spec.role); continue; }
      // An empty file is never the player's data (it is what an interrupted download of ours can leave behind).
      const f = await folder.file(spec.name);
      if (!f || f.size === 0) continue;
      // The very file the run would write (ours, when a run stopped between its commit and its sidecar entry, or an
      // identical copy the player put there): hash it here and adopt it. Anything else is the player's file.
      if (spec.sha256 !== null && f.size === spec.size && (await this.hashFile(spec.name, f, o.signal)) === spec.sha256) {
        // The snapshot that was hashed, never a fresh look: a file swapped in after the hash must not be vouched for.
        await this.entry(spec, f.size, spec.sha256, f);
        this.vouched.add(spec.role);
        recovered = true;
        continue;
      }
      strays.push(spec.name);
    }
    if (recovered) {
      try {
        await this.saveSidecar();
      } catch (e) {
        if (isStorageWriteError(e)) throw new FatalDownloadError(storageFailureMessage(SIDECAR_FILE_NAME, e, `the folder "${folder.handle.name}"`));
        throw e;
      }
    }
    if (strays.length && !o.overwrite) {
      throw new FolderTargetError('folder-has-game-files', `The folder "${folder.handle.name}" already has ${strays.join(', ')}, which DreamWeave did not download there. They are left as they are: use them as your game files, or ${o.replaceHint}.`);
    }
  }

  /** The sidecar vouches for this file and the file in the folder is still the one it describes. */
  private async folderHas(spec: FolderFileSpec): Promise<boolean> {
    const side = this.sidecar!.files[spec.role];
    if (!side) return false;
    const file = await this.folder.file(spec.name);
    if (spec.sha256 !== null && side.size === spec.size && side.sha256 === spec.sha256 && file && file.size === side.size && file.lastModified === side.lastModified) return true;
    // Stale (the file changed, vanished or is not this one): the run replaces it, and the sidecar forgets it now.
    delete this.sidecar!.files[spec.role];
    return false;
  }

  /** Queue a sidecar write (one at a time, in order). A failure rejects this call only, not later ones. */
  saveSidecar(): Promise<void> {
    const handle = this.folder.handle;
    const run = async () => {
      const s = this.sidecar!;
      s.updatedAt = new Date(this.wallNow()).toISOString();
      await writeFolderSidecar(handle, { ...s, files: { ...s.files }, ...(s.inProgress ? { inProgress: { ...s.inProgress } } : {}) });
    };
    const next = this.sidecarChain.then(run, run);
    this.sidecarChain = next.catch(() => {});
    return next;
  }

  /** Mark the folder as being written by this session (the sidecar's `inProgress`). A storage failure is fatal. */
  async startHeartbeat(): Promise<void> {
    const t = this.wallNow();
    this.sidecar!.inProgress = { startedAt: t, heartbeatAt: t, owner: SESSION_OWNER };
    try {
      await this.saveSidecar();
    } catch (e) {
      if (isStorageWriteError(e)) throw new FatalDownloadError(storageFailureMessage(SIDECAR_FILE_NAME, e, `the folder "${this.folder.handle.name}"`));
      throw e;
    }
  }

  /** Refresh the marker's heartbeat. Best effort: a missed beat only lets the marker age. */
  async beat(): Promise<void> {
    if (!this.sidecar?.inProgress) return;
    this.sidecar.inProgress.heartbeatAt = this.wallNow();
    await this.saveSidecar().catch(() => {});
  }

  /** Drop the marker (best effort: a run that lost permission cannot, and its marker then goes stale). */
  async endHeartbeat(): Promise<void> {
    if (!this.sidecar?.inProgress) return;
    delete this.sidecar.inProgress;
    await this.saveSidecar().catch(() => {});
  }

  /**
   * Put `spec`'s file, as the folder shows it now (or `snapshot`, the File whose bytes produced `sha`), into the
   * in-memory sidecar with `sha` (already verified by the caller) and its sample fingerprint. The caller saves the sidecar.
   */
  async entry(spec: FolderFileSpec, expectedSize: number, sha: string, snapshot?: FolderFile): Promise<void> {
    const where = this.folder.handle.name;
    let file: FolderFile | null;
    let sample: string;
    try {
      file = snapshot ?? await this.folder.file(spec.name);
      if (!file || file.size !== expectedSize) throw new Error(`it is ${file ? `${file.size} bytes, not ${expectedSize}` : 'not there'}`);
      sample = await sampleFingerprint(file);
    } catch (e) {
      throw isFolderTargetError(e) ? e : folderIoError(spec.name, where, e);
    }
    this.sidecar!.files[spec.role] = { name: spec.name, size: file.size, lastModified: file.lastModified, sha256: sha, sample, pinned: matchesPin(spec.role, file.size, sha, this.deps.pins) };
  }

  /**
   * SHA-256 (lower-case hex) of a file in the folder, read in FOLDER_HASH_SLICE slices. A read failure is 'folder-io'; a
   * cancel stops it between slices (AbortedError).
   */
  hashFile(name: string, file: FolderFile, signal: AbortSignal): Promise<string> {
    return hashFolderFile(name, file, this.folder.handle.name, signal);
  }

  /** Every file is in the folder: bind it (mode 'dreamweave'), so the boot reads the files from it (datSource.ts). */
  async bind(): Promise<void> {
    const files: Partial<Record<DatRole, FolderFileRecord>> = {};
    for (const [role, f] of Object.entries(this.sidecar!.files) as Array<[DatRole, NonNullable<FolderSidecarV1['files'][DatRole]>]>) {
      files[role] = { size: f.size, lastModified: f.lastModified, sample: f.sample, pinned: samplePinned(role, f.sample, this.deps.samplePins) };
    }
    const binding: FolderBindingV1 = { v: 1, mode: 'dreamweave', handle: this.folder.handle as FolderDirHandle, boundAt: this.wallNow(), files };
    try {
      await withTimeout((this.deps.saveBinding ?? setFolderBinding)(binding), FOLDER_BINDING_TIMEOUT_MS, 'storing the folder binding');
    } catch (e) {
      throw new FolderTargetError('folder-binding', `The game files are in the folder "${this.folder.handle.name}", but this browser could not remember the folder (${(e as Error)?.message ?? String(e)}). Start again to retry; nothing is downloaded again.`);
    }
  }
}
