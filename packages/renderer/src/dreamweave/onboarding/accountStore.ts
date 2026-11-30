/**
 * DreamWeave onboarding (plan r2 step 8, invariant 6): the generated account, kept in this browser.
 *
 * Interface pinned for step 9 (one-click return and claim), which builds against it:
 *   DreamWeaveAccountRecord { v: 1, server, username, password, createdAt, claimed, characters: [{ name, createdAt }] }
 *   getAccount(server), markClaimed(server)
 * Timestamps are epoch milliseconds. `server` is the edition id. Storage: IndexedDB database "dreamweave", object
 * store "accounts", key = server (record name `dreamweave.account.v1`, v = 1).
 *
 * The account does not exist on the server until its first login: ACE creates an unknown account on a
 * password login (AuthenticationHandler.DoLoginCore, Config.js Server.Accounts.AllowAutoAccountCreation AND the
 * account_creation_enabled server setting) with that first password. So the record is written (and read back)
 * BEFORE the first login attempt; a crash after the server made the account can never lose its password.
 *
 * The password is never logged, and leaves this module only for the login packet.
 */

export interface DreamWeaveCharacterRecord { name: string; createdAt: number }
export interface DreamWeaveAccountRecord {
  v: 1;
  server: string;
  username: string;
  password: string;
  createdAt: number;
  claimed: boolean;
  characters: DreamWeaveCharacterRecord[];
}

/** Returned by a `modify` callback to delete the stored entry. */
export const REMOVE_RECORD = Symbol('remove-record');

export const ACCOUNT_RECORD_NAME = 'dreamweave.account.v1';
export const ACCOUNT_DB_NAME = 'dreamweave';
export const ACCOUNT_DB_VERSION = 1;
export const ACCOUNT_STORE = 'accounts';

/** The key-value backend (IndexedDB in the browser; an in-memory one in tests), keyed by server. */
export interface AccountBackend {
  get(server: string): Promise<unknown>;
  /** Resolves only once the write is durable (the IndexedDB transaction completed). */
  put(server: string, value: unknown): Promise<void>;
  /**
   * Write `value` only when nothing is stored under `server`, check and write in ONE readwrite transaction, so
   * two tabs creating at once end with one account. Resolves after the commit with what was stored before
   * (undefined when `value` was written).
   */
  putIfAbsent(server: string, value: unknown): Promise<unknown>;
  /**
   * Read-modify-write in ONE readwrite transaction: `fn` gets the stored value and returns the value to write,
   * undefined to write nothing, or REMOVE_RECORD to delete the entry. Resolves after the commit with what `fn` returned.
   */
  modify(server: string, fn: (current: unknown) => unknown): Promise<unknown>;
}

// -- generation ---------------------------------------------------------

/** RFC 4648 base32, lower-case: ACE stores account names lower-cased (AuthenticationDatabase.CreateAccount gets ToLower()). */
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const PASSWORD_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
export const USERNAME_PREFIX = 'dw';
export const USERNAME_RANDOM_CHARS = 10;
export const PASSWORD_LENGTH = 24;

export type RandomFill = (buf: Uint8Array) => Uint8Array;
function cryptoFill(): RandomFill {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (!c?.getRandomValues) throw new Error('this browser has no secure random source');
  return (buf) => c.getRandomValues(buf);
}

/** Unbiased picks from `alphabet` (rejection sampling over random bytes). */
function randomString(alphabet: string, length: number, fill: RandomFill): string {
  const limit = 256 - (256 % alphabet.length);
  let out = '';
  const buf = new Uint8Array(length * 2);
  while (out.length < length) {
    fill(buf);
    for (const b of buf) {
      if (b >= limit) continue;
      out += alphabet[b % alphabet.length];
      if (out.length === length) break;
    }
  }
  return out;
}

/** "dw" + 10 base32 characters: 12 characters of [a-z2-7], well inside ACE's 50-character account limit. */
export function generateUsername(fill: RandomFill = cryptoFill()): string {
  return USERNAME_PREFIX + randomString(BASE32, USERNAME_RANDOM_CHARS, fill);
}

/** 24 characters of [A-Za-z0-9] (about 143 bits). No NUL, colon or space, so every login encoding carries it intact. */
export function generatePassword(fill: RandomFill = cryptoFill()): string {
  return randomString(PASSWORD_ALPHABET, PASSWORD_LENGTH, fill);
}

/** The shape of an account name the creator GENERATES (generateUsername): lower case letters and digits, 1-50. Generation only. */
export function validGeneratedUsername(name: string): boolean {
  return /^[a-z0-9]{1,50}$/.test(name);
}

/**
 * Any account name ACE accepts at login: 1-50 characters (AuthenticationHandler.HandleLoginRequest rejects only
 * Length > 50; the account column is varchar(50)), here without control characters or leading / trailing space.
 */
export function validAccountName(name: string): boolean {
  return name.length >= 1 && name.length <= 50 && name === name.trim() && !/[\x00-\x1f\x7f]/.test(name);
}

// -- the record ---------------------------------------------------------

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** Validate a stored value as a v1 record for `server`; anything else reads as no record. */
export function parseAccountRecord(v: unknown, server?: string): DreamWeaveAccountRecord | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (r.v !== 1 || typeof r.server !== 'string' || typeof r.username !== 'string' || typeof r.password !== 'string') return null;
  if (server !== undefined && r.server !== server) return null;
  if (!validAccountName(r.username) || r.password.length === 0 || !isTime(r.createdAt) || typeof r.claimed !== 'boolean') return null;
  if (!Array.isArray(r.characters)) return null;
  const characters: DreamWeaveCharacterRecord[] = [];
  for (const c of r.characters) {
    const ch = c as DreamWeaveCharacterRecord;
    if (!ch || typeof ch !== 'object' || typeof ch.name !== 'string' || !isTime(ch.createdAt)) return null;
    characters.push({ name: ch.name, createdAt: ch.createdAt });
  }
  return { v: 1, server: r.server, username: r.username, password: r.password, createdAt: r.createdAt, claimed: r.claimed, characters };
}

export function newAccountRecord(server: string, now: number = Date.now(), fill?: RandomFill): DreamWeaveAccountRecord {
  return { v: 1, server, username: generateUsername(fill), password: generatePassword(fill), createdAt: now, claimed: false, characters: [] };
}

// -- IndexedDB ----------------------------------------------------------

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

/** The browser backend: database "dreamweave", object store "accounts", out-of-line key = server. */
export function indexedDbBackend(factory: IDBFactory | undefined = (globalThis as { indexedDB?: IDBFactory }).indexedDB): AccountBackend {
  let db: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> => {
    if (!factory) return Promise.reject(new Error('this browser has no IndexedDB'));
    db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const r = factory.open(ACCOUNT_DB_NAME, ACCOUNT_DB_VERSION);
      r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(ACCOUNT_STORE)) r.result.createObjectStore(ACCOUNT_STORE); };
      r.onsuccess = () => {
        const d = r.result;
        // Another tab (or a later build) wants a new version: let it go, and reopen on the next call.
        d.onversionchange = () => { d.close(); db = null; };
        // The browser closed the connection (storage cleared, ...): reopen on the next call.
        d.onclose = () => { db = null; };
        resolve(d);
      };
      r.onerror = () => reject(r.error ?? new Error('IndexedDB open failed'));
      // Blocked: an older connection elsewhere has not closed yet. Not an error: the request stays pending and
      // succeeds once that connection closes (its own onversionchange closes it).
      r.onblocked = () => undefined;
    }).catch((e) => { db = null; throw e; });
    return db;
  };
  return {
    async get(server) {
      const d = await open();
      return req(d.transaction(ACCOUNT_STORE, 'readonly').objectStore(ACCOUNT_STORE).get(server));
    },
    async put(server, value) {
      const d = await open();
      const tx = d.transaction(ACCOUNT_STORE, 'readwrite');
      const done = committed(tx);
      tx.objectStore(ACCOUNT_STORE).put(value, server);
      // Resolved only once the transaction COMMITS: the login must not start before the password is durable.
      await done;
    },
    async putIfAbsent(server, value) {
      const d = await open();
      const tx = d.transaction(ACCOUNT_STORE, 'readwrite');
      const done = committed(tx);
      const os = tx.objectStore(ACCOUNT_STORE);
      let before: unknown;
      // The read and the conditional write share the transaction: IndexedDB runs overlapping readwrite
      // transactions on one store one after another, so a second tab's check sees this tab's write.
      const g = os.get(server);
      g.onsuccess = () => {
        before = g.result;
        if (before === undefined) os.put(value, server);
      };
      await done;
      return before;
    },
    async modify(server, fn) {
      const d = await open();
      const tx = d.transaction(ACCOUNT_STORE, 'readwrite');
      const done = committed(tx);
      const os = tx.objectStore(ACCOUNT_STORE);
      let out: unknown;
      let refused: unknown;
      const g = os.get(server);
      g.onsuccess = () => {
        // A throwing fn aborts the transaction (nothing written); the call rejects with fn's own error.
        try { out = fn(g.result); } catch (e) { refused = e ?? new Error('refused'); tx.abort(); return; }
        if (out === REMOVE_RECORD) os.delete(server);
        else if (out !== undefined) os.put(out, server);
      };
      try { await done; } catch (e) { throw refused ?? e; }
      if (refused) throw refused;
      return out;
    },
  };
}

export function memoryBackend(): AccountBackend & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    async get(key) { return data.has(key) ? structuredClone(data.get(key)) : undefined; },
    async put(key, value) { data.set(key, structuredClone(value)); },
    async putIfAbsent(key, value) {
      if (data.has(key)) return structuredClone(data.get(key));
      data.set(key, structuredClone(value));
      return undefined;
    },
    async modify(key, fn) {
      const out = fn(structuredClone(data.get(key)));
      if (out === REMOVE_RECORD) data.delete(key);
      else if (out !== undefined) data.set(key, structuredClone(out));
      return out;
    },
  };
}

let backend: AccountBackend | null = null;
const store = (): AccountBackend => (backend ??= indexedDbBackend());

/** Test hook: route the store to another backend (null = back to IndexedDB on next use). */
export function setAccountBackend(b: AccountBackend | null): void { backend = b; }

// -- the pinned API (step 9) --------------------------------------------

/** The stored account for `server`, or null (none, unreadable, or not a v1 record). Never throws. */
export async function getAccount(server: string): Promise<DreamWeaveAccountRecord | null> {
  try { return parseAccountRecord(await store().get(server), server); } catch { return null; }
}

/** Mark the account claimed (the player saved the credentials elsewhere). No record: nothing happens. */
export async function markClaimed(server: string): Promise<void> {
  await store().modify(server, (v) => {
    const r = parseAccountRecord(v, server);
    return !r || r.claimed ? undefined : { ...r, claimed: true };
  });
}

/**
 * Step 9: repair a stale stored password after the player logged in by hand. Updates the password only when a
 * readable record exists for `server` AND its username equals `username` (case-insensitive: ACE lowercases
 * account names); otherwise a no-op. One transaction; an unreadable record is never overwritten.
 */
export async function updatePassword(server: string, username: string, password: string): Promise<void> {
  await store().modify(server, (v) => {
    const r = parseAccountRecord(v, server);
    if (!r || r.username.toLowerCase() !== username.toLowerCase() || r.password === password) return undefined;
    return { ...r, password };
  });
}

// -- step 8's writers ---------------------------------------------------

export const UNREADABLE_ACCOUNT_MESSAGE = 'stored account is unreadable';

/**
 * The account to log in with: the stored one for `server`, else a new one WRITTEN FIRST (check and write in one
 * transaction) and read back. Rejects, and writes nothing, when a stored value exists but is not a readable v1
 * record: it may hold the password of an account the server already made. Rejects when the new record could
 * not be saved or read back, so no login is attempted with credentials the browser does not hold.
 */
export async function saveNewAccountIfMissing(server: string, now?: number, fill?: RandomFill): Promise<DreamWeaveAccountRecord> {
  const s = store();
  const rec = newAccountRecord(server, now, fill);
  const before = await s.putIfAbsent(server, rec);
  let expected = rec;
  if (before !== undefined) {
    const existing = parseAccountRecord(before, server);
    if (!existing) throw new Error(UNREADABLE_ACCOUNT_MESSAGE);
    expected = existing;
  }
  const back = parseAccountRecord(await s.get(server), server);
  if (!back || back.username !== expected.username || back.password !== expected.password) throw new Error('the account could not be saved in this browser');
  return back;
}

/**
 * Start over (the server refused the stored credentials): replace the record with a fresh account, but ONLY
 * while the stored one has no character. A record with characters is never replaced. Read back like a new one.
 */
export async function replaceAccountWithoutCharacters(server: string, now?: number, fill?: RandomFill): Promise<DreamWeaveAccountRecord> {
  const s = store();
  const rec = newAccountRecord(server, now, fill);
  // Checked and replaced in one transaction: a character another tab added meanwhile is never lost.
  await s.modify(server, (v) => {
    const current = parseAccountRecord(v, server);
    if (!current) throw new Error(UNREADABLE_ACCOUNT_MESSAGE);
    if (current.characters.length > 0) throw new Error('the stored account has characters and is never replaced');
    return rec;
  });
  const back = parseAccountRecord(await s.get(server), server);
  if (!back || back.username !== rec.username || back.password !== rec.password) throw new Error('the account could not be saved in this browser');
  return back;
}

/** Add a created character to the record (idempotent by name, case-insensitive). */
export async function addCharacter(server: string, name: string, now: number = Date.now()): Promise<DreamWeaveAccountRecord | null> {
  let result: DreamWeaveAccountRecord | null = null;
  await store().modify(server, (v) => {
    const r = parseAccountRecord(v, server);
    if (!r) return undefined;
    if (r.characters.some((c) => c.name.toLowerCase() === name.toLowerCase())) { result = r; return undefined; }
    result = { ...r, characters: [...r.characters, { name, createdAt: now }] };
    return result;
  });
  return result;
}

export const ACCOUNT_RECORD_KEPT = 'the stored account is kept';

/**
 * Front door (Remember me): keep the account the player typed and signed in with, under the same v1 record. Typed
 * credentials are the player's own, so the record is written `claimed: true`.
 *  - no stored value: written;
 *  - a readable record for this username: its createdAt and characters are kept, the password is updated;
 *  - a readable record for ANOTHER username that has characters or is unclaimed: nothing is written and this
 *    throws ACCOUNT_RECORD_KEPT (that record may be the only copy of a generated account's password);
 *  - a readable record for another username that is claimed and has no characters: replaced;
 *  - an unreadable stored value: nothing is written (UNREADABLE_ACCOUNT_MESSAGE).
 * Resolves with what is stored, read back after the commit.
 */
export async function saveSignedInAccount(server: string, username: string, password: string, now: number = Date.now()): Promise<DreamWeaveAccountRecord> {
  if (!validAccountName(username) || password.length === 0) throw new Error('the account could not be saved in this browser');
  const s = store();
  await s.modify(server, (v) => {
    if (v === undefined) return { v: 1, server, username, password, createdAt: now, claimed: true, characters: [] } satisfies DreamWeaveAccountRecord;
    const cur = parseAccountRecord(v, server);
    if (!cur) throw new Error(UNREADABLE_ACCOUNT_MESSAGE);
    if (cur.username === username) return cur.password === password && cur.claimed ? undefined : { ...cur, password, claimed: true };
    if (cur.characters.length > 0 || !cur.claimed) throw new Error(ACCOUNT_RECORD_KEPT);
    return { v: 1, server, username, password, createdAt: now, claimed: true, characters: [] } satisfies DreamWeaveAccountRecord;
  });
  const back = parseAccountRecord(await s.get(server), server);
  if (!back || back.username !== username || back.password !== password) throw new Error('the account could not be saved in this browser');
  return back;
}

/**
 * Sign out of a remembered account: delete the record, but ONLY when it is this username's, claimed, and has no
 * characters. Anything else (another name, characters, unclaimed, unreadable) is left exactly as it is.
 * Resolves true when a record was deleted.
 */
export async function forgetSignedInAccount(server: string, username: string): Promise<boolean> {
  const out = await store().modify(server, (v) => {
    const cur = parseAccountRecord(v, server);
    if (!cur || cur.username !== username || cur.characters.length > 0 || !cur.claimed) return undefined;
    return REMOVE_RECORD;
  });
  return out === REMOVE_RECORD;
}
