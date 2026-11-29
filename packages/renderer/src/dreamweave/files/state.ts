/**
 * `dreamweave/dats/v1/state.json`: the shared record of which game files are
 * on disk (plan r2 invariant 3). Steps 5 (acquisition), 6 (boot) and 9
 * (one-click return) all use THIS type and THIS reader; do not re-declare it.
 *
 * Boot must decide from state.json, never from file presence: a file with its
 * final name can exist while still being written or after a failed verify.
 * Use bootReadiness() (or readDatState + bootReadiness).
 */
import { ALL_ROLES, DAT_FILE_NAMES, DAT_PINS, JOURNAL_FILE_NAME, OPFS_DATS_DIR, OPFS_WORK_DIR, REQUIRED_ROLES, STATE_FILE_NAME, type DatPin, type DatRole } from './pins.js';

/** The pin table state is checked against (DAT_PINS; tests pass synthetic pins). */
export type PinTable = Readonly<Record<DatRole, DatPin | null>>;

export type DatSourceKind = 'mega' | 'local';

/** Mega-download progress for one entry (null once the file is complete, and for local files). */
export interface MegaResumeV1 {
  kind: 'mega';
  /** Absolute archive offset of the entry's compressed data (from its local header); null until read. */
  dataStart: number | null;
  compressedSize: number;
  /** Range size the indices below refer to. A different configured size restarts the entry. */
  rangeSize: number;
  /** Indices of ranges decrypted and flushed into the spool file, ascending. */
  rangesDone: number[];
}

export interface DatFileStateV1 {
  /** File name inside dreamweave/dats/v1 (always DAT_FILE_NAMES[role]). */
  name: string;
  /** Size in bytes the finished file has (the pin for a mega download, the file's size for a local one). */
  size: number;
  /** SHA-256 actually observed over the written bytes, lower-case hex; null until the file is complete. */
  sha256: string | null;
  /** True when size and sha256 equal the pin in pins.ts. Local files may be unpinned (owner decision). */
  pinned: boolean;
  source: DatSourceKind;
  /** True only after every byte is written, flushed and hashed. */
  complete: boolean;
  resume: MegaResumeV1 | null;
  /** Last error for this file, for display; null when none. */
  error: string | null;
}

export interface DatStateV1 {
  v: 1;
  /** ISO-8601 time of the last write. */
  updatedAt: string;
  /** Result of navigator.storage.persist() after consent; null when never asked or unavailable. */
  storagePersisted: boolean | null;
  files: Partial<Record<DatRole, DatFileStateV1>>;
}

export function emptyState(now: Date = new Date()): DatStateV1 {
  return { v: 1, updatedAt: now.toISOString(), storagePersisted: null, files: {} };
}

/** Whether (size, sha256) equals the role's pin. */
export function matchesPin(role: DatRole, size: number, sha256: string | null, pins: PinTable = DAT_PINS): boolean {
  const pin = pins[role];
  return !!pin && sha256 !== null && pin.size === size && pin.sha256 === sha256.toLowerCase();
}

export type ParseResult = { ok: true; state: DatStateV1 } | { ok: false; error: string };

const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const HEX64 = /^[0-9a-f]{64}$/;

/** Validate a parsed state.json value (or its text). Never throws. */
export function parseDatState(input: unknown, pins: PinTable = DAT_PINS): ParseResult {
  let v: unknown = input;
  if (typeof input === 'string') {
    try { v = JSON.parse(input); } catch { return { ok: false, error: 'state.json is not valid JSON' }; }
  }
  if (!v || typeof v !== 'object') return { ok: false, error: 'state.json is not an object' };
  const o = v as Record<string, unknown>;
  if (o.v !== 1) return { ok: false, error: `unsupported state.json version ${String(o.v)}` };
  if (typeof o.updatedAt !== 'string') return { ok: false, error: 'updatedAt missing' };
  if (o.storagePersisted !== null && typeof o.storagePersisted !== 'boolean') return { ok: false, error: 'storagePersisted must be boolean or null' };
  if (!o.files || typeof o.files !== 'object') return { ok: false, error: 'files missing' };
  const files: Partial<Record<DatRole, DatFileStateV1>> = {};
  for (const [key, raw] of Object.entries(o.files as Record<string, unknown>)) {
    if (!(ALL_ROLES as readonly string[]).includes(key)) return { ok: false, error: `unknown file role "${key}"` };
    const role = key as DatRole;
    const err = (m: string): ParseResult => ({ ok: false, error: `files.${role}: ${m}` });
    if (!raw || typeof raw !== 'object') return err('not an object');
    const f = raw as Record<string, unknown>;
    if (f.name !== DAT_FILE_NAMES[role]) return err(`name must be ${DAT_FILE_NAMES[role]}`);
    if (!isInt(f.size)) return err('size must be a non-negative integer');
    if (f.sha256 !== null && !(typeof f.sha256 === 'string' && HEX64.test(f.sha256))) return err('sha256 must be lower-case hex or null');
    if (typeof f.pinned !== 'boolean') return err('pinned must be boolean');
    if (f.source !== 'mega' && f.source !== 'local') return err('source must be mega or local');
    if (typeof f.complete !== 'boolean') return err('complete must be boolean');
    if (f.error !== null && typeof f.error !== 'string') return err('error must be string or null');
    if (f.complete && f.sha256 === null) return err('a complete file must record its sha256');
    if (f.pinned !== matchesPin(role, f.size, f.sha256 as string | null, pins)) return err('pinned does not agree with the pin for this file');
    if (f.source === 'mega' && f.complete && !f.pinned) return err('a downloaded file is only complete when it matches its pin');
    let resume: MegaResumeV1 | null = null;
    if (f.resume !== null && f.resume !== undefined) {
      const r = f.resume as Record<string, unknown>;
      if (r.kind !== 'mega') return err('resume.kind must be mega');
      if (r.dataStart !== null && !isInt(r.dataStart)) return err('resume.dataStart invalid');
      if (!isInt(r.compressedSize) || !isInt(r.rangeSize) || r.rangeSize === 0) return err('resume sizes invalid');
      if (!Array.isArray(r.rangesDone) || !r.rangesDone.every(isInt)) return err('resume.rangesDone invalid');
      const max = Math.ceil(r.compressedSize / r.rangeSize);
      if (r.rangesDone.some((i) => i >= max)) return err('resume.rangesDone out of range');
      resume = {
        kind: 'mega', dataStart: r.dataStart as number | null, compressedSize: r.compressedSize, rangeSize: r.rangeSize,
        rangesDone: [...new Set(r.rangesDone as number[])].sort((a, b) => a - b),
      };
    }
    files[role] = {
      name: f.name, size: f.size, sha256: f.sha256 as string | null, pinned: f.pinned, source: f.source,
      complete: f.complete, resume, error: f.error as string | null,
    };
  }
  return { ok: true, state: { v: 1, updatedAt: o.updatedAt, storagePersisted: o.storagePersisted as boolean | null, files } };
}

export function serializeDatState(state: DatStateV1): string {
  return JSON.stringify(state, null, 2);
}

export interface BootReadiness {
  /** Every required file complete. */
  ready: boolean;
  /** Required roles not complete. */
  missing: DatRole[];
  /** Complete files whose hash is not the pin (local imports only); telemetry should record these. */
  unpinned: DatRole[];
  /** client_highres.dat is complete and may be mounted. */
  highres: boolean;
}

export function bootReadiness(state: DatStateV1 | null): BootReadiness {
  const files = state?.files ?? {};
  const missing = REQUIRED_ROLES.filter((r) => !files[r]?.complete);
  const unpinned = ALL_ROLES.filter((r) => files[r]?.complete && !files[r]?.pinned);
  return { ready: missing.length === 0, missing, unpinned, highres: !!files.highres?.complete };
}

/** The OPFS directory surface the reader needs (a window or worker getDirectory() root). */
export interface ReadableDir {
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<ReadableDir>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<{ getFile(): Promise<{ text(): Promise<string> }> }>;
}

/**
 * Read and validate state.json from OPFS. A read that comes back empty, torn
 * or unreadable (the worker may be mid-write) is retried once after
 * `retryDelayMs`; if it still does not validate, the journal copy in the work
 * directory is used. Returns null when neither validates or there is no state
 * yet (the caller then treats the files as absent). Works in a window and in a worker.
 */
export async function readDatState(root?: ReadableDir, retryDelayMs = 50): Promise<DatStateV1 | null> {
  let base: ReadableDir;
  try {
    base = root ?? (await navigator.storage.getDirectory() as unknown as ReadableDir);
  } catch {
    return null;
  }
  const read = async (dirPath: readonly string[], name: string): Promise<DatStateV1 | null> => {
    try {
      let dir = base;
      for (const part of dirPath) dir = await dir.getDirectoryHandle(part);
      const parsed = parseDatState(await (await (await dir.getFileHandle(name)).getFile()).text());
      return parsed.ok ? parsed.state : null;
    } catch {
      return null;
    }
  };
  const first = await read(OPFS_DATS_DIR, STATE_FILE_NAME);
  if (first) return first;
  await new Promise((r) => setTimeout(r, retryDelayMs));
  return (await read(OPFS_DATS_DIR, STATE_FILE_NAME)) ?? (await read(OPFS_WORK_DIR, JOURNAL_FILE_NAME));
}
