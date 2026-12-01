/** Public types of the game-file acquisition API (shared by the worker and GameFilesClient). */
import type { DatRole } from './pins.js';
import type { DatStateV1 } from './state.js';
import type { FolderTargetErrorCode } from './errors.js';
import type { FolderTargetOption } from './outputTarget.js';

export type AcquisitionStatus =
  | 'idle'
  | 'checking' // storage precheck, reading state, resolving the mega link
  | 'downloading'
  | 'importing' // copying the player's own files
  | 'moving' // copying this browser's files into a folder (folderMove.ts)
  | 'verifying' // hashing the folder's files before the browser copy is removed (folderMove.removeBrowserCopy)
  | 'paused'
  | 'complete'
  | 'error'
  | 'cancelled';

export type FilePhase = 'pending' | 'downloading' | 'inflating' | 'copying' | 'done' | 'error' | 'skipped';

export interface FileProgress {
  role: DatRole;
  name: string;
  phase: FilePhase;
  /** Bytes of the transfer done for this file: compressed bytes for a download, bytes copied for a local file. */
  bytesDone: number;
  bytesTotal: number;
  /** Bytes of the final file written so far, and its final size. */
  written: number;
  writtenTotal: number;
  error?: string;
}

export interface AcquisitionProgress {
  /** mega: the download; local: the player's own files; move: this browser's copy into a folder (moveToFolder). */
  source: 'mega' | 'local' | 'move';
  status: AcquisitionStatus;
  /** Sum over files of bytesDone / bytesTotal (network bytes for mega, copied bytes for local). */
  bytesDone: number;
  bytesTotal: number;
  perFile: FileProgress[];
  /** Smoothed transfer rate in bytes per second (0 while paused or idle). */
  rateBps: number;
  /** Seconds left at the current rate, or null when unknown. */
  etaSeconds: number | null;
  /** Bytes received from the network in this run, including any thrown away by a retry. */
  networkBytes: number;
  /** Bytes this run found already done from an earlier, interrupted run. */
  resumedBytes: number;
}

export interface ThrottleOptions {
  /** Concurrent ranged GETs (default 6). 1-2 leave room for a running game. */
  concurrency?: number;
  /** Cap on download bytes per second; null or 0 = no cap. */
  maxBytesPerSecond?: number | null;
}

export interface MegaStartOptions extends ThrottleOptions {
  /** The player ticked the consent box naming the source. Required: nothing is fetched without it. */
  consent: true;
  /** Bytes per ranged GET (default 8 MiB). */
  rangeSize?: number;
  /**
   * Where the finished files go. Absent: OPFS dreamweave/dats/v1, as always. `{ kind: 'folder', handle }`: into the
   * folder the player chose (Mode B; outputTarget.ts), which must already have 'readwrite' permission (the page asks
   * from a click first). On success the folder is bound (folderBinding.ts, mode 'dreamweave') so the boot reads it.
   */
  target?: FolderTargetOption;
  /**
   * Folder target only: replace game files already in the folder that its sidecar does not vouch for. Without it such
   * files are never overwritten: the start is refused with errorCode 'folder-has-game-files' before anything is fetched.
   */
  overwrite?: boolean;
}

export interface AcquisitionResult {
  ok: boolean;
  status: AcquisitionStatus;
  /** A message for the player when not ok. */
  error?: string;
  perFile: FileProgress[];
  state: DatStateV1 | null;
  /** Set when the job was refused because another job holds the files (this tab or another). */
  busy?: true;
  /** Set when a folder download stopped for a reason the page acts on (errors.ts FolderTargetErrorCode). */
  errorCode?: FolderTargetErrorCode;
}

/** Result of a command that is not a job (cancel with discard, sweep). */
export interface CommandResult {
  ok: boolean;
  error?: string;
  busy?: true;
  /** For sweep: what was removed. */
  removed?: string[];
}

/** Per-file outcome of importing the player's own files. */
export interface LocalFileOutcome {
  role: DatRole;
  /**
   * imported: copied now; kept: already present and not supplied; missing: required, not supplied;
   * invalid: rejected (bad header, unreadable); not-copied: valid but never copied (storage short,
   * the copy was stopped), see `error` for why; absent: optional and not supplied.
   */
  status: 'imported' | 'kept' | 'missing' | 'invalid' | 'not-copied' | 'absent';
  fileName?: string;
  error?: string;
  pinned?: boolean;
  sha256?: string;
}

/**
 * Why "Move to a folder" stopped, for the page to act on: the folder refusals of the download (errors.ts; never
 * 'folder-has-browser-copy'), plus
 * - 'no-browser-copy': this browser does not hold a finished copy of every required game file, so there is nothing to move;
 * - 'browser-copy-mismatch': a file read back from this browser's storage did not hash to its state.json record. It was
 *   not committed into the folder (nothing is left under its name) and the browser copy is left as it is.
 */
export type MoveErrorCode = Exclude<FolderTargetErrorCode, 'folder-has-browser-copy'> | 'no-browser-copy' | 'browser-copy-mismatch';

/** Result of GameFilesClient.moveToFolder. */
export interface MoveResult {
  ok: boolean;
  status: AcquisitionStatus;
  /** A message for the player when not ok. */
  error?: string;
  errorCode?: MoveErrorCode;
  /** Refused because another job holds the files (this tab or another). */
  busy?: true;
  perFile: FileProgress[];
  /** Roles copied into the folder by this run. */
  moved: DatRole[];
  /** Roles the folder already held (vouched by its sidecar, or the identical file adopted by its hash): not copied. */
  kept: DatRole[];
  /** Bytes of the browser copy (still kept in this browser after a move): what "Remove browser copy" would free. */
  browserCopyBytes: number;
}

/** Result of GameFilesClient.removeBrowserCopy. */
export interface RemoveCopyResult extends CommandResult {
  /**
   * 'not-vouched': the folder does not stand in for this browser's copy (no usable DreamWeave folder, its sidecar does
   * not describe the files there, they are not this browser's files, or a full hash disagreed); nothing was deleted.
   * 'remove-failed': deleting a file from this browser's storage failed part way; `removed` lists what was removed (and
   * dropped from state.json), every other file and its record are kept.
   */
  errorCode?: 'not-vouched' | 'remove-failed';
  /** The player cancelled the check; nothing was deleted. */
  cancelled?: true;
}

export interface LocalImportResult extends AcquisitionResult {
  files: LocalFileOutcome[];
  /** Supplied files whose names are not one of the game files (ignored). */
  ignored: string[];
}
