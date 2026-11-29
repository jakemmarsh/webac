/**
 * DreamWeave game-file pins: the ONE module that names the end-of-retail DAT
 * files, their pinned sizes and SHA-256s, the community archive they can be
 * downloaded from, and where they live in OPFS. Nothing else in the client may
 * restate any of these values (plan r2 section 5, invariants 3 and 4).
 *
 * Source of every pin: the DreamWeave launcher manifest, `manifest` branch of
 * Awful-Waffle-Rofl/dreamweave-launcher, component `eor-dats` (manifest serial 5,
 * issued 2026-11-15). Zip entry offsets and sizes come from the archive's own
 * central directory (offset 507897836, 254 bytes, no zip64).
 *
 * DreamWeave never hosts these files. The archive is a community archive on
 * mega; the player opts in and the browser fetches it directly from mega.
 */

export type DatRole = 'portal' | 'cell' | 'local' | 'highres';

/** Roles the game cannot start without. highres is optional (retail mounts it only when present). */
export const REQUIRED_ROLES: readonly DatRole[] = ['portal', 'cell', 'local'];
export const ALL_ROLES: readonly DatRole[] = ['portal', 'cell', 'local', 'highres'];

/** Exact file names inside OPFS `dreamweave/dats/v1/` (and the names a player's files must carry). */
export const DAT_FILE_NAMES: Readonly<Record<DatRole, string>> = {
  portal: 'client_portal.dat',
  cell: 'client_cell_1.dat',
  local: 'client_local_English.dat',
  highres: 'client_highres.dat',
};

/** OPFS directory holding exactly the DAT files plus state.json. Boot reads only from here. */
export const OPFS_DATS_DIR: readonly string[] = ['dreamweave', 'dats', 'v1'];
export const STATE_FILE_NAME = 'state.json';
/** Web Lock guarding the files: F2's writers take it exclusively, a boot read takes it shared. */
export const DATS_LOCK_NAME = 'dreamweave-dats-v1';
/**
 * OPFS scratch directory for the downloader: compressed spool files and a
 * journal copy of state.json. Kept OUTSIDE OPFS_DATS_DIR so that directory holds
 * exactly the layout other steps depend on.
 */
export const OPFS_WORK_DIR: readonly string[] = ['dreamweave', 'dats', 'work-v1'];
/** Spool file (decrypted compressed bytes of one archive entry) inside OPFS_WORK_DIR. */
export const spoolNameFor = (fileName: string): string => `${fileName}.deflate`;
/** Journal copy of state.json inside OPFS_WORK_DIR (written first, read when state.json is torn). */
export const JOURNAL_FILE_NAME = 'state.journal.json';
/** A player file being imported is copied here first and moved over the real one only once complete. */
export const importNameFor = (fileName: string): string => `${fileName}.import`;
/** A partial download spool untouched this long is abandoned and swept (orchestrator decision: 14 days). */
export const SPOOL_EXPIRY_MS = 14 * 24 * 60 * 60 * 1000;

/** Pinned identity of one DAT file. null for a role with no pin (highres is not in the archive or the manifest). */
export interface DatPin { size: number; sha256: string }

/** SHA-256s are stored lower-case hex everywhere in this module and in state.json. */
export const DAT_PINS: Readonly<Record<DatRole, DatPin | null>> = {
  cell: { size: 348_127_232, sha256: '6db0abf00fbceed62c3f1ee842ee7c1f423d732bed77a5b7c102ee89a52ab99e' },
  local: { size: 1_048_576, sha256: 'e85c820280c88fac7df6c8043f5e24596e9c8774193af4123d756546f78fb2bb' },
  portal: { size: 926_941_184, sha256: 'dc6e500ba22e6b186db7171e3f3345238b6444c85d798adc85e550973b8d12e4' },
  highres: null,
};

/**
 * The pinned files' DAT iterations (DatDatabase.totalIterations, the file's 0xFFFF0001 iteration record): what a
 * DDD_InterrogationResponse must report for exactly these files. The headless creator session (onboarding/
 * headlessSession.ts) answers ACE's interrogation with them before the player holds any file; ACE ends a session
 * whose iterations differ from its own when DAT patching is off (DDDHandler). Read from the pinned files
 * themselves (SHA-256 equal to DAT_PINS) with webAC's dat-parser, 2026-11-29.
 */
export const DAT_ITERATIONS: Readonly<Record<Exclude<DatRole, 'highres'>, number>> = { portal: 2072, cell: 982, local: 994 };

/** The community archive (a zip of cell, local, portal and acclient.exe, in that order). */
export const MEGA_ARCHIVE = {
  /** The public link, shown to the player before consent. */
  link: 'https://mega.nz/file/Q98n0BiR#p5IugPS8ZkQ7uX2A_LdN3Un2_wMX4gZBHowgs1Qomng',
  /** Public file handle (the part after /file/). */
  handle: 'Q98n0BiR',
  /** 32-byte node key, base64url (the link fragment). */
  key: 'p5IugPS8ZkQ7uX2A_LdN3Un2_wMX4gZBHowgs1Qomng',
  /** Mega's client API endpoint; `a: 'g'` returns the size and a temporary download URL. */
  apiUrl: 'https://g.api.mega.co.nz/cs',
  size: 507_898_112,
  /**
   * SHA-256 of the WHOLE archive. It can NOT be checked by this client: only
   * three entries' byte ranges are fetched, never the whole file. Each entry is
   * verified against its own DAT pin instead. Recorded here for provenance.
   */
  sha256: '66e90236326c8713be014b4cd5b0bf7ac7331970d0d3e9a2552c2e78f92ed3d6',
  centralDirectoryOffset: 507_897_836,
  centralDirectorySize: 254,
  /**
   * Local-header offset of acclient.exe, the archive's fourth entry. The client
   * never fetches it: every planned range must end at or before this offset
   * (rangePlan.ts asserts it). DreamWeave does not distribute a game client.
   */
  forbiddenFromOffset: 506_179_566,
} as const;

/** One zip entry to fetch, from the central directory. */
export interface ArchiveEntryPin {
  role: Exclude<DatRole, 'highres'>;
  /** Entry name in the zip (equals the OPFS file name). */
  name: string;
  /** Offset of the entry's local file header in the archive. */
  localOffset: number;
  compressedSize: number;
  uncompressedSize: number;
  /** Zip compression method; 8 = deflate. */
  method: 8;
}

/**
 * The entries to fetch, in DOWNLOAD order: local, cell, portal.
 *
 * Why this order: the 258 KB language file goes first, so the whole pipeline
 * (mega key, ranged GET, AES-CTR seek, zip local header, inflate, SHA-256 pin)
 * is proven end to end within about a second, and a changed or broken archive
 * fails before the player has spent half a gigabyte. Then smallest to largest
 * (cell 104 MB, portal 402 MB compressed): the player sees files complete
 * early, and with resume a tab closed late in the session has the most work
 * already safely finished. Archive order (cell, local, portal) buys nothing
 * because every range is an independent GET.
 */
export const ARCHIVE_ENTRIES: readonly ArchiveEntryPin[] = [
  { role: 'local', name: 'client_local_English.dat', localOffset: 104_368_129, compressedSize: 258_733, uncompressedSize: 1_048_576, method: 8 },
  { role: 'cell', name: 'client_cell_1.dat', localOffset: 0, compressedSize: 104_368_082, uncompressedSize: 348_127_232, method: 8 },
  { role: 'portal', name: 'client_portal.dat', localOffset: 104_626_916, compressedSize: 401_552_603, uncompressedSize: 926_941_184, method: 8 },
];

/** Bytes the three required DATs occupy once written (about 1.28 GB). */
export const REQUIRED_DAT_BYTES = ARCHIVE_ENTRIES.reduce((n, e) => n + e.uncompressedSize, 0);

/** Free-space headroom on top of the computed need (state files, filesystem overhead, estimate slop). */
export const STORAGE_MARGIN_BYTES = 64 * 1024 * 1024;

/** Default download window: concurrent ranged GETs and the size of each. */
export const DEFAULT_CONCURRENCY = 6;
export const DEFAULT_RANGE_SIZE = 8 * 1024 * 1024;
