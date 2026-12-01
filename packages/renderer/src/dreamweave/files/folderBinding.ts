/**
 * DreamWeave game files kept in a folder on the player's PC (design "read game files in place", step 2): the record
 * of WHICH folder this browser reads them from, and the sidecar format a DreamWeave folder carries.
 *
 * The binding is one IndexedDB record (database DREAMWEAVE_FILES_DB_NAME, store FOLDER_BINDING_STORE, key
 * FOLDER_BINDING_KEY): the folder's FileSystemDirectoryHandle (structured-cloneable, so IndexedDB keeps it across
 * visits), its mode, and per game file the size, lastModified and sample fingerprint seen at the last check, with
 * whether that file was pinned. state.json v1 (state.ts) is NOT touched: an older client drops unknown fields there.
 *
 * Modes:
 * - 'install': the player's own Asheron's Call install. Read only; DreamWeave never writes to it.
 * - 'dreamweave': a folder DreamWeave downloads into (step 4). It also carries the sidecar below.
 *
 * This module only stores and validates. Whether a bound folder's files are usable, pinned or complete is decided in
 * ONE place, datSource.ts.
 */
import { ALL_ROLES, DAT_FILE_NAMES, DAT_PINS, type DatRole } from './pins.js';
import { matchesPin, type PinTable } from './state.js';

export type FolderMode = 'install' | 'dreamweave';

/** What the last check saw of one game file in the folder. */
export interface FolderFileRecord {
  size: number;
  /** File.lastModified (ms since the epoch) at the last check. */
  lastModified: number;
  /** sampleFingerprint() of the file, lower-case hex. */
  sample: string;
  /** Whether the sample equalled DAT_SAMPLE_PINS for the role (at the pinned size) at that check. */
  pinned: boolean;
}

/**
 * The surface of a folder handle this client reads (a FileSystemDirectoryHandle; tests pass fakes).
 * queryPermission is absent in browsers whose handles have no permission model; such a handle counts as granted.
 */
export interface FolderDirHandle {
  readonly kind?: 'directory';
  readonly name: string;
  queryPermission?(d: { mode: 'read' | 'readwrite' }): Promise<'granted' | 'prompt' | 'denied'>;
  /** Read lookup only: no `create` option, so the read surface (all an install folder offers) cannot make a file. */
  getFileHandle(name: string): Promise<{ getFile(): Promise<FolderFile> }>;
  /** Lists the folder's entries; used only to find a game file whose name differs from the canonical one in case. */
  values?(): AsyncIterable<{ kind?: string; name: string; getFile?(): Promise<FolderFile> }>;
  /** Ask the player for read access again. Needs a user gesture; only the folder UI's click handler calls it. */
  requestPermission?(d: { mode: 'read' | 'readwrite' }): Promise<'granted' | 'prompt' | 'denied'>;
}

/** A game file as read from the folder (a File). */
export interface FolderFile {
  readonly size: number;
  readonly lastModified: number;
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface FolderBindingV1 {
  v: 1;
  mode: FolderMode;
  handle: FolderDirHandle;
  /** When the player bound the folder (ms since the epoch). */
  boundAt: number;
  files: Partial<Record<DatRole, FolderFileRecord>>;
}

const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const isTime = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0;
const HEX64 = /^[0-9a-f]{64}$/;

function parseFileRecord(raw: unknown): FolderFileRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!isInt(r.size) || !isTime(r.lastModified) || typeof r.sample !== 'string' || !HEX64.test(r.sample) || typeof r.pinned !== 'boolean') return null;
  return { size: r.size, lastModified: r.lastModified, sample: r.sample, pinned: r.pinned };
}

/** Validate a stored binding. A malformed per-file record is dropped (that file is then checked from scratch); anything else malformed is null. */
export function parseFolderBinding(input: unknown): FolderBindingV1 | null {
  if (!input || typeof input !== 'object') return null;
  const o = input as Record<string, unknown>;
  if (o.v !== 1 || (o.mode !== 'install' && o.mode !== 'dreamweave') || !isTime(o.boundAt)) return null;
  const h = o.handle as FolderDirHandle | undefined;
  if (!h || typeof h !== 'object' || typeof h.getFileHandle !== 'function') return null;
  const files: Partial<Record<DatRole, FolderFileRecord>> = {};
  if (o.files && typeof o.files === 'object') {
    for (const role of ALL_ROLES) {
      const rec = parseFileRecord((o.files as Record<string, unknown>)[role]);
      if (rec) files[role] = rec;
    }
  }
  return { v: 1, mode: o.mode, handle: h, boundAt: o.boundAt, files };
}

// -- storage ------------------------------------------------------------

export const DREAMWEAVE_FILES_DB_NAME = 'dreamweave-files';
export const DREAMWEAVE_FILES_DB_VERSION = 1;
export const FOLDER_BINDING_STORE = 'folder-binding';
export const FOLDER_BINDING_KEY = 'active';
/**
 * The longest a binding read or write (database open included) may take. Every boot reads the binding, so an
 * IndexedDB open that never answers (blocked by another connection, a stuck browser profile) must not hang the boot:
 * after this long the read answers "no binding" and the files come from OPFS as before.
 */
export const FOLDER_BINDING_TIMEOUT_MS = 2_500;

/** `p`, or a rejection after `ms` (setTimeout, so fake timers drive it in tests). */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

export interface FolderBindingBackend {
  get(key: string): Promise<unknown>;
  /** Resolves only once the write is durable (the IndexedDB transaction completed). */
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

function committed(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted'));
  });
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB request failed'));
  });
}

/** The browser backend (same shape as onboarding/accountStore.ts's, in its own database so neither versions the other). */
export function indexedDbFolderBackend(factory: IDBFactory | undefined = (globalThis as { indexedDB?: IDBFactory }).indexedDB): FolderBindingBackend {
  let db: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> => {
    if (!factory) return Promise.reject(new Error('this browser has no IndexedDB'));
    db ??= new Promise<IDBDatabase>((resolve, reject) => {
      let settled = false;
      const fail = (e: unknown): void => { if (settled) return; settled = true; clearTimeout(timer); reject(e); };
      // Unlike the account store, a blocked or slow open is given up: the boot reads this every time (FOLDER_BINDING_TIMEOUT_MS).
      const timer = setTimeout(() => fail(new Error('IndexedDB open timed out')), FOLDER_BINDING_TIMEOUT_MS);
      const r = factory.open(DREAMWEAVE_FILES_DB_NAME, DREAMWEAVE_FILES_DB_VERSION);
      r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(FOLDER_BINDING_STORE)) r.result.createObjectStore(FOLDER_BINDING_STORE); };
      r.onsuccess = () => {
        const d = r.result;
        // Opened after it was given up: nobody holds this connection, so close it (the next call opens again).
        if (settled) { d.close(); return; }
        settled = true;
        clearTimeout(timer);
        d.onversionchange = () => { d.close(); db = null; };
        d.onclose = () => { db = null; };
        resolve(d);
      };
      r.onerror = () => fail(r.error ?? new Error('IndexedDB open failed'));
      r.onblocked = () => fail(new Error('IndexedDB open blocked by another connection'));
    }).catch((e) => { db = null; throw e; });
    return db;
  };
  return {
    async get(key) {
      const d = await open();
      return req(d.transaction(FOLDER_BINDING_STORE, 'readonly').objectStore(FOLDER_BINDING_STORE).get(key));
    },
    async put(key, value) {
      const d = await open();
      const tx = d.transaction(FOLDER_BINDING_STORE, 'readwrite');
      const done = committed(tx);
      tx.objectStore(FOLDER_BINDING_STORE).put(value, key);
      await done;
    },
    async delete(key) {
      const d = await open();
      const tx = d.transaction(FOLDER_BINDING_STORE, 'readwrite');
      const done = committed(tx);
      tx.objectStore(FOLDER_BINDING_STORE).delete(key);
      await done;
    },
  };
}

/**
 * In-memory backend (tests, and a session-only binding where a handle cannot be stored). The handle is kept by
 * reference (a fake handle's methods cannot be structured-cloned); everything else is copied.
 */
export function memoryFolderBackend(): FolderBindingBackend & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  const copy = (v: unknown): unknown => {
    if (!v || typeof v !== 'object' || !('handle' in v)) return structuredClone(v);
    const { handle, ...rest } = v as { handle: unknown };
    return { ...structuredClone(rest), handle };
  };
  return {
    data,
    async get(key) { return data.has(key) ? copy(data.get(key)) : undefined; },
    async put(key, value) { data.set(key, copy(value)); },
    async delete(key) { data.delete(key); },
  };
}

let backend: FolderBindingBackend | null = null;
const store = (): FolderBindingBackend => (backend ??= indexedDbFolderBackend());

/** Test hook (and step 3's session-only binding): route the store to another backend (null = IndexedDB on next use). */
export function setFolderBindingBackend(b: FolderBindingBackend | null): void { backend = b; }

/**
 * A session-only binding (a folder read through `<input webkitdirectory>`, which yields no storable handle): kept in
 * memory for this page's life, never written to IndexedDB, so a reload forgets it. It wins over a stored binding.
 */
let sessionBinding: FolderBindingV1 | null = null;
export function setSessionFolderBinding(b: FolderBindingV1 | null): void { sessionBinding = b; }

/** The bound folder, or null (none, unreadable, no IndexedDB, too slow, or not a v1 record). Never throws. */
export async function getFolderBinding(): Promise<FolderBindingV1 | null> {
  if (sessionBinding) return sessionBinding;
  try { return parseFolderBinding(await withTimeout(store().get(FOLDER_BINDING_KEY), FOLDER_BINDING_TIMEOUT_MS, 'reading the folder binding')); } catch { return null; }
}

export async function setFolderBinding(b: FolderBindingV1): Promise<void> {
  await store().put(FOLDER_BINDING_KEY, b);
  sessionBinding = null; // a remembered folder replaces a session-only one
}

export async function clearFolderBinding(): Promise<void> {
  sessionBinding = null;
  await store().delete(FOLDER_BINDING_KEY);
}

/**
 * Replace the per-file records of the CURRENT binding, only while it is still the one bound to `handle` (the player
 * may have bound another folder meanwhile). Best effort: false when nothing was written.
 */
export async function updateFolderFiles(handle: FolderDirHandle, files: Partial<Record<DatRole, FolderFileRecord>>): Promise<boolean> {
  try {
    if (sessionBinding && sessionBinding.handle === handle) { sessionBinding = { ...sessionBinding, files: { ...sessionBinding.files, ...files } }; return true; }
    const cur = await getFolderBinding();
    if (!cur) return false;
    if (cur.handle !== handle && !(await sameEntry(cur.handle, handle))) return false;
    await withTimeout(store().put(FOLDER_BINDING_KEY, { ...cur, files: { ...cur.files, ...files } }), FOLDER_BINDING_TIMEOUT_MS, 'storing the folder binding');
    return true;
  } catch {
    return false;
  }
}

async function sameEntry(a: FolderDirHandle, b: FolderDirHandle): Promise<boolean> {
  const f = (a as { isSameEntry?: (o: unknown) => Promise<boolean> }).isSameEntry;
  if (typeof f !== 'function') return false;
  try { return await f.call(a, b); } catch { return false; }
}

// -- the DreamWeave folder's sidecar (Mode B) ----------------------------

/**
 * `dreamweave-files.json`, written by step 4 into a DreamWeave folder after each file's download commits. It carries
 * the FULL SHA-256 the download computed, so another browser (or a fresh incognito session) that binds the same
 * folder can rely on that hash instead of re-hashing 1.28 GB: an entry applies to a file only while the file's size
 * and lastModified equal the entry's AND its sample fingerprint equals the entry's `sample`.
 *
 *   { "v": 1, "updatedAt": "<ISO-8601>",
 *     "files": { "<role>": { "name": "<DAT_FILE_NAMES[role]>", "size": <int>, "lastModified": <ms>,
 *                            "sha256": "<64 lower-case hex>", "sample": "<64 lower-case hex>", "pinned": <bool> } },
 *     "inProgress": { "startedAt": <ms>, "heartbeatAt": <ms>, "owner": "<opaque id>" } }
 *
 * `inProgress` (optional) is present only while a download is writing into the folder: the downloader refreshes
 * `heartbeatAt` every SIDECAR_HEARTBEAT_MS and removes the marker when it stops. A marker whose heartbeat is older
 * than SIDECAR_STALE_MS belongs to a download that died (tab closed, crash) and means nothing. A malformed marker is
 * dropped, never a reason to refuse the sidecar. Readers that predate it drop it as an unknown field.
 *
 * `pinned` must agree with DAT_PINS for (size, sha256), as in state.json. Unknown roles are refused; unknown fields
 * are dropped. Install folders (Mode A) never get one: DreamWeave does not write there.
 */
export const SIDECAR_FILE_NAME = 'dreamweave-files.json';

export interface SidecarFileV1 {
  name: string;
  size: number;
  lastModified: number;
  sha256: string;
  sample: string;
  pinned: boolean;
}

/** A download writing into the folder right now (see the sidecar comment above). */
export interface SidecarInProgressV1 {
  /** When this download started writing into the folder (ms since the epoch). */
  startedAt: number;
  /** Its last heartbeat (ms since the epoch). */
  heartbeatAt: number;
  /**
   * Opaque id of the browser session (the game-file worker) that wrote it, so that session can tell its own marker
   * from another browser's (a run that lost permission cannot clear its marker, and must not then lock itself out).
   */
  owner?: string;
}

export interface FolderSidecarV1 {
  v: 1;
  updatedAt: string;
  files: Partial<Record<DatRole, SidecarFileV1>>;
  inProgress?: SidecarInProgressV1;
}

/** How often a running download refreshes the sidecar's `inProgress.heartbeatAt`. */
export const SIDECAR_HEARTBEAT_MS = 10_000;
/** A heartbeat older than this is a download that died; the folder is not being written. */
export const SIDECAR_STALE_MS = 60_000;

function parseInProgress(raw: unknown): SidecarInProgressV1 | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (!isTime(r.startedAt) || !isTime(r.heartbeatAt)) return undefined;
  const owner = typeof r.owner === 'string' && r.owner.length > 0 && r.owner.length <= 64 ? r.owner : undefined;
  return { startedAt: r.startedAt, heartbeatAt: r.heartbeatAt, ...(owner ? { owner } : {}) };
}

/**
 * Only the `inProgress` marker of a sidecar (or its text), without validating its file entries: a reader asking "is a
 * download writing here" must not depend on the pin table the entries are checked against. Never throws.
 */
export function parseSidecarInProgress(input: unknown): SidecarInProgressV1 | null {
  let v: unknown = input;
  if (typeof input === 'string') {
    try { v = JSON.parse(input); } catch { return null; }
  }
  if (!v || typeof v !== 'object' || (v as { v?: unknown }).v !== 1) return null;
  return parseInProgress((v as { inProgress?: unknown }).inProgress) ?? null;
}

/**
 * Whether a sidecar says a download is writing into its folder now: a marker whose heartbeat is within `staleMs` of
 * `now`. A heartbeat more than `staleMs` in the FUTURE is stale too (a clock far ahead, on this or another PC, must not
 * block the folder until our clock catches up).
 */
export function sidecarInProgress(s: FolderSidecarV1 | null, now: number, staleMs: number = SIDECAR_STALE_MS): boolean {
  const p = s?.inProgress;
  if (!p) return false;
  const age = now - p.heartbeatAt;
  return age < staleMs && -age <= staleMs;
}

export type SidecarParse = { ok: true; sidecar: FolderSidecarV1 } | { ok: false; error: string };

/** Validate a sidecar value (or its text). Never throws. */
export function parseFolderSidecar(input: unknown, pins: PinTable = DAT_PINS): SidecarParse {
  let v: unknown = input;
  if (typeof input === 'string') {
    try { v = JSON.parse(input); } catch { return { ok: false, error: `${SIDECAR_FILE_NAME} is not valid JSON` }; }
  }
  if (!v || typeof v !== 'object') return { ok: false, error: `${SIDECAR_FILE_NAME} is not an object` };
  const o = v as Record<string, unknown>;
  if (o.v !== 1) return { ok: false, error: `unsupported ${SIDECAR_FILE_NAME} version ${String(o.v)}` };
  if (typeof o.updatedAt !== 'string') return { ok: false, error: 'updatedAt missing' };
  if (!o.files || typeof o.files !== 'object') return { ok: false, error: 'files missing' };
  const files: Partial<Record<DatRole, SidecarFileV1>> = {};
  for (const [key, raw] of Object.entries(o.files as Record<string, unknown>)) {
    if (!(ALL_ROLES as readonly string[]).includes(key)) return { ok: false, error: `unknown file role "${key}"` };
    const role = key as DatRole;
    const err = (m: string): SidecarParse => ({ ok: false, error: `files.${role}: ${m}` });
    if (!raw || typeof raw !== 'object') return err('not an object');
    const f = raw as Record<string, unknown>;
    if (f.name !== DAT_FILE_NAMES[role]) return err(`name must be ${DAT_FILE_NAMES[role]}`);
    if (!isInt(f.size)) return err('size must be a non-negative integer');
    if (!isTime(f.lastModified)) return err('lastModified must be a non-negative number');
    if (typeof f.sha256 !== 'string' || !HEX64.test(f.sha256)) return err('sha256 must be lower-case hex');
    if (typeof f.sample !== 'string' || !HEX64.test(f.sample)) return err('sample must be lower-case hex');
    if (typeof f.pinned !== 'boolean') return err('pinned must be boolean');
    if (f.pinned !== matchesPin(role, f.size, f.sha256, pins)) return err('pinned does not agree with the pin for this file');
    files[role] = { name: f.name, size: f.size, lastModified: f.lastModified, sha256: f.sha256, sample: f.sample, pinned: f.pinned };
  }
  const inProgress = parseInProgress(o.inProgress);
  return { ok: true, sidecar: { v: 1, updatedAt: o.updatedAt, files, ...(inProgress ? { inProgress } : {}) } };
}

export function serializeFolderSidecar(s: FolderSidecarV1): string {
  return JSON.stringify(s, null, 2);
}
