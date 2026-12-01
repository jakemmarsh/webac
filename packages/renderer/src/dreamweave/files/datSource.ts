/**
 * Where this browser's game files come from: the folder the player bound (folderBinding.ts) when there is one and it
 * is usable, otherwise OPFS `dreamweave/dats/v1` exactly as before (localSource.ts, state.json).
 *
 * This module is the ONLY place that decides whether a folder's game files are usable, pinned or complete, and what
 * identity they have. Readers (the boot read, the boot gate, the front door's ready poll, the select doll's own
 * portal.dat) ask resolveActiveSource() and never look at a folder themselves.
 *
 * The check (quickCheck) runs every boot, so it never hashes a whole file:
 * - tier i: the file's size and lastModified equal the binding's record: trusted with no read at all.
 * - tier ii: no record, or size or lastModified moved: the DAT header (datHeader.ts, whose fileSize must equal the
 *   size on disk, so a truncated file fails here) and the sample fingerprint (sampleFingerprint.ts, about 1 MiB) are
 *   read. A sample equal to DAT_SAMPLE_PINS is pinned; any other valid file is accepted unpinned (as an unpinned
 *   import is). The new record is stored for next time.
 *
 * Permission is only QUERIED here. Asking for it (requestPermission) needs a user gesture and belongs to the folder UI;
 * a folder whose permission is 'prompt' or 'denied' is reported as such, and the files come from OPFS meanwhile.
 *
 * An install folder (mode 'install', the player's own game install) is read only: its source type has no write method
 * at all. Only a DreamWeave folder's source offers the directory for writing (step 4's download).
 */
import { DAT_HEADER_PROBE_BYTES, validateDatHeader } from './datHeader.js';
import {
  SIDECAR_FILE_NAME, getFolderBinding, updateFolderFiles,
  type FolderBindingV1, type FolderDirHandle, type FolderFile, type FolderFileRecord, type FolderMode, type FolderSidecarV1,
} from './folderBinding.js';
import { readFolderSidecar } from './outputTarget.js';
import type { PinTable } from './state.js';
import { LocalGameFileError } from './localGameFileError.js';
import { ALL_ROLES, DAT_FILE_NAMES, DAT_SAMPLE_PINS, REQUIRED_ROLES, type DatRole } from './pins.js';
import { sampleFingerprint } from './sampleFingerprint.js';

export type FolderPermission = 'granted' | 'prompt' | 'denied';

/** The outcome of checking one game file in the folder. */
export type RoleCheck =
  /** Usable. tier 1 = trusted from the record, tier 2 = header and sample read now. */
  | { role: DatRole; status: 'ok'; tier: 1 | 2; pinned: boolean; record: FolderFileRecord }
  /** No such file in the folder (or the folder itself is gone). */
  | { role: DatRole; status: 'missing' }
  /** Its header is not this role's end-of-retail DAT. */
  | { role: DatRole; status: 'invalid'; error: string }
  /** It could not be opened or read (locked by another program, permission lost, disk error). */
  | { role: DatRole; status: 'unreadable'; error: string; /** The DOMException name (NotReadableError: locked; NotAllowedError, SecurityError: permission). */ errorName?: string };

export interface QuickCheckResult {
  /** Every required role is 'ok' (highres is optional and never decides this). */
  ok: boolean;
  roles: Record<DatRole, RoleCheck>;
  /** Records computed at tier ii, to store so the next check is tier i. */
  refreshed: Partial<Record<DatRole, FolderFileRecord>>;
}

const errText = (e: unknown): string => (e as Error)?.message || String(e);
const errName = (e: unknown): string => (e as { name?: string })?.name ?? '';

/**
 * The pin decision for a file in a folder: its sample equals the role's sample pin. No separate size test: the
 * fingerprint hashes the size as its prefix, so a file of another size cannot match. A role with no pin (null) is never pinned.
 */
export function samplePinned(role: DatRole, sample: string, pins: Readonly<Record<DatRole, string | null>> = DAT_SAMPLE_PINS): boolean {
  const pin = pins[role];
  return pin !== null && sample === pin;
}

/**
 * The game file's handle in the bound folder: the canonical name first, else an entry whose name differs only in case
 * (a folder picked from a case-sensitive disk may hold `Client_Portal.dat`). Rethrows the original lookup error when
 * nothing matches, so the missing / unreadable verdicts are unchanged.
 */
async function openGameFile(handle: FolderDirHandle, name: string): Promise<{ getFile(): Promise<FolderFile> }> {
  try {
    return await handle.getFileHandle(name);
  } catch (e) {
    if (errName(e) !== 'NotFoundError' || typeof handle.values !== 'function') throw e;
    const found = await scanForName(handle, name.toLowerCase());
    if (found) return found;
    throw e;
  }
}

/** The most entries the case-insensitive scan looks at, and the longest it may take (a stalled share must not hang a boot check). */
export const CASE_SCAN_MAX_ENTRIES = 2_000;
export const CASE_SCAN_TIMEOUT_MS = 2_500;

/** A file entry whose lowercase name is `lower`, or null (not there, over the cap, timed out, or the listing failed: all a miss). */
async function scanForName(handle: FolderDirHandle, lower: string): Promise<{ getFile(): Promise<FolderFile> } | null> {
  let abandoned = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => { timer = setTimeout(() => { abandoned = true; resolve(null); }, CASE_SCAN_TIMEOUT_MS); });
  const scan = (async (): Promise<{ getFile(): Promise<FolderFile> } | null> => {
    let seen = 0;
    try {
      for await (const entry of handle.values!()) {
        if (abandoned || ++seen > CASE_SCAN_MAX_ENTRIES) return null;
        if (entry.kind === 'file' && entry.name.toLowerCase() === lower && typeof entry.getFile === 'function') {
          const getFile = entry.getFile.bind(entry);
          return { getFile };
        }
      }
    } catch { /* the listing failed: a miss */ }
    return null;
  })();
  try { return await Promise.race([scan, timedOut]); } finally { clearTimeout(timer); }
}

async function checkRole(handle: FolderDirHandle, role: DatRole, rec: FolderFileRecord | undefined): Promise<RoleCheck> {
  const name = DAT_FILE_NAMES[role];
  let file: FolderFile;
  try {
    file = await (await openGameFile(handle, name)).getFile();
  } catch (e) {
    if (errName(e) === 'NotFoundError') return { role, status: 'missing' };
    if (errName(e) === 'TypeMismatchError') return { role, status: 'invalid', error: `${name} is a folder, not a file` };
    return { role, status: 'unreadable', error: `${name} could not be opened: ${errText(e)}`, errorName: errName(e) };
  }
  if (rec && rec.size === file.size && rec.lastModified === file.lastModified) return { role, status: 'ok', tier: 1, pinned: rec.pinned, record: rec };
  try {
    const head = new Uint8Array(await file.slice(0, DAT_HEADER_PROBE_BYTES).arrayBuffer());
    const h = validateDatHeader(head, file.size, role);
    if (!h.ok) return { role, status: 'invalid', error: `${name}: ${h.error}` };
    const sample = await sampleFingerprint(file);
    const record: FolderFileRecord = { size: file.size, lastModified: file.lastModified, sample, pinned: samplePinned(role, sample) };
    return { role, status: 'ok', tier: 2, pinned: record.pinned, record };
  } catch (e) {
    return { role, status: 'unreadable', error: `${name} could not be read: ${errText(e)}`, errorName: errName(e) };
  }
}

/**
 * Check every game file in the bound folder (tiers above). Reads nothing for a file whose record still matches, and
 * at most the header plus about 1 MiB for one that does not. Never throws; never writes anything.
 */
export async function quickCheck(binding: Pick<FolderBindingV1, 'handle' | 'files'>): Promise<QuickCheckResult> {
  const checks = await Promise.all(ALL_ROLES.map((role) => checkRole(binding.handle, role, binding.files[role])));
  const roles = Object.fromEntries(checks.map((c) => [c.role, c])) as Record<DatRole, RoleCheck>;
  const refreshed: Partial<Record<DatRole, FolderFileRecord>> = {};
  for (const c of checks) if (c.status === 'ok' && c.tier === 2) refreshed[c.role] = c.record;
  return { ok: REQUIRED_ROLES.every((r) => roles[r].status === 'ok'), roles, refreshed };
}

/** The folder's read permission as the browser reports it now. A handle with no permission model counts as granted. */
export async function folderPermission(handle: FolderDirHandle): Promise<FolderPermission> {
  if (typeof handle.queryPermission !== 'function') return 'granted';
  return handle.queryPermission({ mode: 'read' });
}

// -- sources --------------------------------------------------------------

/** Why a bound folder is not the active source (the files then come from OPFS). */
export type FolderProblem =
  /** The browser needs the player to allow the folder again (a click: the folder UI's "Reconnect"). */
  | { status: 'prompt'; mode: FolderMode; folderName: string }
  /** The player (or the browser's policy) refused the folder. */
  | { status: 'denied'; mode: FolderMode; folderName: string }
  /** Permission is fine but a required file is missing, invalid or unreadable. */
  | { status: 'files'; mode: FolderMode; folderName: string; check: QuickCheckResult }
  /** The permission query itself failed. */
  | { status: 'error'; mode: FolderMode; folderName: string; error: string };

/** One line saying why a bound folder is not used (console, telemetry and LocalGameFileError detail). */
export function folderProblemText(p: FolderProblem): string {
  const why = ((): string => {
    switch (p.status) {
      case 'prompt': return 'the browser needs permission to read it again';
      case 'denied': return 'the browser was refused permission to read it';
      case 'error': return `its permission could not be checked (${p.error})`;
      case 'files': return REQUIRED_ROLES.map((r) => p.check.roles[r]).filter((c) => c.status !== 'ok').map((c) => {
        if (c.status === 'missing') return `${DAT_FILE_NAMES[c.role]} is missing`;
        if (c.status === 'unreadable') return `${c.error} (another program may have it open)`;
        return c.status === 'invalid' ? c.error : '';
      }).join('; ');
    }
  })();
  return `the game folder "${p.folderName}" is not used: ${why}`;
}

/** The files come from OPFS, as before folders existed. `folder` says why a bound folder is not used (null: none bound). */
export interface OpfsSource {
  readonly kind: 'opfs';
  readonly folder: FolderProblem | null;
}

/** What every folder source offers: reading only. */
export interface FolderReadSource {
  readonly kind: 'folder';
  readonly mode: FolderMode;
  /** The folder's own name (for display). */
  readonly folderName: string;
  readonly check: QuickCheckResult;
  /** Whether `role` is usable from this folder. */
  has(role: DatRole): boolean;
  pinned(role: DatRole): boolean;
  /** A stable identity of the role's file as checked (changes when the file does), or null when not usable. */
  identity(role: DatRole): string | null;
  /**
   * The role's file, unread. Throws LocalGameFileError when the role is not usable, cannot be opened, or is no
   * longer the file that was checked (size or lastModified moved since).
   */
  fileFor(role: DatRole): Promise<FolderFile>;
}

/** The player's own game install. Read only: there is deliberately no way to write through this type. */
export interface InstallFolderSource extends FolderReadSource {
  readonly mode: 'install';
}

/** The folder surface a DreamWeave folder's writer needs (a FileSystemDirectoryHandle). */
export interface FolderWritableDir {
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<{
    getFile(): Promise<FolderFile>;
    createWritable(opts?: { keepExistingData?: boolean }): Promise<{ write(data: BufferSource | Blob): Promise<void>; close(): Promise<void>; abort(reason?: unknown): Promise<void> }>;
  }>;
  removeEntry?(name: string): Promise<void>;
}

/** A folder DreamWeave downloads into (step 4). Writing still needs 'readwrite' permission, which the writer asks for. */
export interface DreamWeaveFolderSource extends FolderReadSource {
  readonly mode: 'dreamweave';
  writableDir(): FolderWritableDir;
}

export type FolderSource = InstallFolderSource | DreamWeaveFolderSource;
export type ActiveSource = OpfsSource | FolderSource;

function folderSource(binding: FolderBindingV1, check: QuickCheckResult): FolderSource {
  const handle = binding.handle;
  const ok = (role: DatRole): Extract<RoleCheck, { status: 'ok' }> | null => {
    const c = check.roles[role];
    return c.status === 'ok' ? c : null;
  };
  const read: Omit<FolderReadSource, 'mode'> = {
    kind: 'folder',
    folderName: handle.name,
    check,
    has: (role) => ok(role) !== null,
    pinned: (role) => ok(role)?.pinned ?? false,
    identity: (role) => {
      const c = ok(role);
      return c ? `folder:${binding.mode}:${c.record.size}:${c.record.lastModified}:${c.record.sample}` : null;
    },
    async fileFor(role) {
      const name = DAT_FILE_NAMES[role];
      const c = ok(role);
      if (!c) throw new LocalGameFileError(`${name} is not a usable game file in the folder "${handle.name}"`);
      let file: FolderFile;
      try {
        file = await (await openGameFile(handle, name)).getFile();
      } catch (e) {
        throw new LocalGameFileError(`${name} could not be read: ${errText(e)}`);
      }
      if (file.size !== c.record.size || file.lastModified !== c.record.lastModified) {
        throw new LocalGameFileError(`${name} in the folder "${handle.name}" changed after it was checked`);
      }
      return file;
    },
  };
  // Two separate literals, so an install source never even carries a writableDir property at run time.
  if (binding.mode === 'install') return { ...read, mode: 'install' };
  return { ...read, mode: 'dreamweave', writableDir: () => handle as unknown as FolderWritableDir };
}

export interface ResolveDeps {
  /** The stored binding (default folderBinding.getFolderBinding). */
  getBinding?: () => Promise<FolderBindingV1 | null>;
  /** Store refreshed per-file records (default folderBinding.updateFolderFiles). */
  saveFiles?: (handle: FolderDirHandle, files: Partial<Record<DatRole, FolderFileRecord>>) => Promise<unknown>;
}

/**
 * The active source: the bound folder when its read permission is granted AND every required file passes quickCheck;
 * otherwise OPFS, with the reason the folder is not used. With no folder bound this is `{ kind: 'opfs', folder: null }`
 * and every reader behaves exactly as before folders existed. Never throws.
 */
export async function resolveActiveSource(deps: ResolveDeps = {}): Promise<ActiveSource> {
  let binding: FolderBindingV1 | null;
  try { binding = await (deps.getBinding ?? getFolderBinding)(); } catch { binding = null; }
  if (!binding) return { kind: 'opfs', folder: null };
  const mode = binding.mode;
  const folderName = binding.handle.name;
  let permission: FolderPermission;
  try { permission = await folderPermission(binding.handle); } catch (e) {
    return { kind: 'opfs', folder: { status: 'error', mode, folderName, error: errText(e) } };
  }
  if (permission !== 'granted') return { kind: 'opfs', folder: { status: permission, mode, folderName } };
  const check = await quickCheck(binding);
  if (!check.ok) return { kind: 'opfs', folder: { status: 'files', mode, folderName, check } };
  if (Object.keys(check.refreshed).length) {
    // Best effort: a failed store only means the next boot checks at tier ii again.
    try { await (deps.saveFiles ?? updateFolderFiles)(binding.handle, check.refreshed); } catch { /* next boot re-checks */ }
  }
  return folderSource(binding, check);
}

/**
 * Whether a usable folder is the active source (the boot gate's and the front door's readiness question). Never throws.
 * `warn`: log one console line when a folder is bound but not used (the boot gate; the front door's poll does not, it repeats).
 */
export async function folderFilesReady(deps: ResolveDeps & { warn?: boolean } = {}): Promise<boolean> {
  try {
    const s = await resolveActiveSource(deps);
    if (s.kind === 'opfs' && s.folder && deps.warn) console.warn(`[DreamWeave] ${folderProblemText(s.folder)}; reading the game files from browser storage`);
    return s.kind === 'folder';
  } catch { return false; }
}

/** What this browser's own copy of one game file is (state.json): the folder must hold exactly this to stand in for it. */
export interface ExpectedFile { size: number; sha256: string }

/**
 * Whether the bound folder can stand in for this browser's own copy (vouchesForBrowserCopy). `roles`: the roles whose
 * folder file is this browser's file by the sidecar's word (every required role, plus highres when the folder has it);
 * `fileFor` reads one through the checked source (it refuses a file that changed since the check).
 */
export type FolderVouch =
  | { ok: true; folderName: string; roles: DatRole[]; fileFor(role: DatRole): Promise<FolderFile> }
  | { ok: false; reason: string };

/**
 * Whether the bound folder vouches for THIS browser's copy of the game files, so that copy (OPFS) may be deleted
 * ("Remove browser copy"). Every required role must pass, and an optional role (highres) is included only when it does:
 * - the folder is the active source (resolveActiveSource: read permission granted, every required file passes quickCheck);
 * - it is a DreamWeave folder (mode 'dreamweave'): an install folder carries no sidecar, and is the player's, not ours;
 * - its sidecar (dreamweave-files.json) has an entry for the role whose size, lastModified and sample equal the file as
 *   quickCheck saw it now, i.e. the full SHA-256 a download or a move computed still describes that file;
 * - that entry's size and sha256 equal `expected` (this browser's state.json): the folder holds this browser's file, not
 *   another browser's.
 * This is the sidecar's word only: the caller still hashes each file before deleting anything (folderMove.removeBrowserCopy).
 * Never throws; `reason` says which condition failed.
 */
export async function vouchesForBrowserCopy(
  expected: Partial<Record<DatRole, ExpectedFile>>,
  deps: ResolveDeps & { readSidecar?: (h: FolderDirHandle, pins?: PinTable) => Promise<FolderSidecarV1 | null>; pins?: PinTable } = {},
): Promise<FolderVouch> {
  let s: ActiveSource;
  try { s = await resolveActiveSource(deps); } catch (e) { return { ok: false, reason: errText(e) }; }
  if (s.kind !== 'folder') return { ok: false, reason: s.folder ? folderProblemText(s.folder) : 'no game folder is bound' };
  if (s.mode !== 'dreamweave') return { ok: false, reason: `the game folder "${s.folderName}" is an Asheron's Call install, not a DreamWeave folder` };
  const source = s;
  let side: FolderSidecarV1 | null;
  try { side = await (deps.readSidecar ?? readFolderSidecar)(source.writableDir() as unknown as FolderDirHandle, deps.pins); } catch { side = null; }
  if (!side) return { ok: false, reason: `the folder "${source.folderName}" has no readable ${SIDECAR_FILE_NAME}` };
  const roles: DatRole[] = [];
  for (const role of ALL_ROLES) {
    const required = REQUIRED_ROLES.includes(role);
    const name = DAT_FILE_NAMES[role];
    const exp = expected[role];
    if (!exp) {
      if (required) return { ok: false, reason: `this browser has no finished copy of ${name}` };
      continue;
    }
    const c = source.check.roles[role];
    const e = side.files[role];
    if (c.status !== 'ok' || !e || e.size !== c.record.size || e.lastModified !== c.record.lastModified || e.sample !== c.record.sample) {
      if (required) return { ok: false, reason: `${name} in the folder "${source.folderName}" is not the file its ${SIDECAR_FILE_NAME} entry describes` };
      continue;
    }
    if (e.size !== exp.size || e.sha256 !== exp.sha256) {
      if (required) return { ok: false, reason: `${name} in the folder "${source.folderName}" is not this browser's copy of it` };
      continue;
    }
    roles.push(role);
  }
  return { ok: true, folderName: source.folderName, roles, fileFor: (role) => source.fileFor(role) };
}
