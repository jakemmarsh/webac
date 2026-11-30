/**
 * DreamWeave front door: the on-demand fetcher for the character-creation
 * preview set (format: ../../chargenSet/format.ts, docs/chargen-set.md).
 *
 * It loads pointer.json (no-cache), one heritage + sex pack at a time, and the
 * BIG files (o/<sha256>) a build's root ids need through the pack's index
 * (bigFilesNeeded). Every payload is inflated (DecompressionStream) and
 * checked against its content hash (crypto.subtle when present, the format's
 * pure-TS SHA-256 otherwise) before a byte of it is used. What arrives fills
 * one resident store, served to a DatDatabase through a DatResidentSource, so
 * the renderer's synchronous reads find it.
 *
 * Requests are de-duplicated while in flight and kept in memory by hash once
 * done (names are content hashes, so the HTTP cache handles the rest). A
 * failed request is retried with exponential backoff; a hash mismatch is never
 * retried and never used.
 *
 * Nothing here requests anything on construction: the first request happens
 * on the first pack / ensure call (the caller owns the consent gate).
 */
import type { DatResidentSource } from '@ac/dat-parser/DatDatabase.js';
import { noteDatMiss } from '@ac/dat-parser/streaming/DatMiss.js';
import { EOL_DAT_HEADERS } from '@ac/dat-parser/streaming/DatSetFormat.js';
import {
  ChargenSetError, bigFilesNeeded, gunzip, objectUrl, packFor, packUrl, parsePointer, pointerUrl, readPack, verifyHash,
  type ChargenPack, type ChargenPointer, type PointerPack,
} from '../../chargenSet/format.js';

/** The default base URL: same origin, the set's own root (`<base>/chargen/v1/...`). */
export const DEFAULT_CHARGEN_BASE_URL = '/';

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface ChargenFetcherOptions {
  /** Where `chargen/v1/` lives (runtime config). Default same-origin root. */
  baseUrl?: string;
  /** Injected for tests; default globalThis.fetch. */
  fetch?: FetchFn;
  /** Attempts per request (first try included). Default 4. */
  attempts?: number;
  /** First backoff delay; doubles each retry. Default 250 ms. */
  backoffMs?: number;
  /** Injected for tests; default setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

/** Per-fetcher request accounting (probes, the dev page, tests). */
export interface FetchStats {
  /** HTTP requests made, retries included. */
  requests: number;
  /** Stored (compressed) bytes received. */
  bytes: number;
  /** Requests that failed and were retried. */
  retries: number;
  /** Payloads rejected by the hash check. */
  rejected: number;
}

/** A null read of a file the source did not hold. `known`: an index names it (it exists in the set). */
export interface ResidentMiss { id: number; known: boolean }

/**
 * The resident file map behind the preview's DatDatabase. Reads are
 * synchronous; a read of a file that is not resident returns null and is
 * recorded (and, when an index names the file, counted as a streamed miss
 * so the renderer's caches do not keep a build made without it).
 */
export class ResidentStore {
  private readonly files = new Map<number, Uint8Array>();
  private readonly known = new Map<number, number>(); // id -> uncompressed size
  /** Every null read since the last `takeMisses()`. */
  private misses: ResidentMiss[] = [];

  has(id: number): boolean { return this.files.has(id >>> 0); }
  get size(): number { return this.files.size; }
  ids(): IterableIterator<number> { return this.files.keys(); }
  put(id: number, bytes: Uint8Array): void { this.files.set(id >>> 0, bytes); }
  /**
   * @internal Test-only: drop files again (a coverage walk returning to the
   * first figure). Production code never forgets single files; see
   * ChargenSetFetcher.clear().
   */
  forgetForTest(ids: Iterable<number>): void { for (const id of ids) this.files.delete(id >>> 0); }
  /** Drop every file and every index entry (ChargenSetFetcher.clear). */
  clear(): void { this.files.clear(); this.known.clear(); this.misses = []; }
  /** Record that an index names `id` (it exists in the set, resident or not). */
  know(id: number, size: number): void { this.known.set(id >>> 0, size); }
  isKnown(id: number): boolean { return this.known.has(id >>> 0) || this.files.has(id >>> 0); }

  /** The misses since the last call (and clear them). */
  takeMisses(): ResidentMiss[] { const m = this.misses; this.misses = []; return m; }

  /** The DatResidentSource a DatDatabase reads through. */
  source(): DatResidentSource {
    const self = this;
    return {
      kind: 'resident',
      header: EOL_DAT_HEADERS.portal,
      get(fileId: number): ArrayBuffer | null {
        const id = fileId >>> 0;
        const f = self.files.get(id);
        if (f) return f.slice().buffer as ArrayBuffer;
        const known = self.known.has(id);
        self.misses.push({ id, known });
        if (known) noteDatMiss();
        return null;
      },
      has: (fileId: number) => self.isKnown(fileId),
      listIds(typePrefix?: number): number[] {
        const all = new Set<number>([...self.known.keys(), ...self.files.keys()]);
        const ids = [...all];
        return typePrefix === undefined ? ids : ids.filter((id) => ((id >>> 24) & 0xff) === typePrefix);
      },
      get count(): number { return new Set<number>([...self.known.keys(), ...self.files.keys()]).size; },
      sizeOf: (fileId: number) => self.files.get(fileId >>> 0)?.byteLength ?? self.known.get(fileId >>> 0) ?? -1,
    };
  }
}

const hex = (buf: ArrayBuffer): string => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');

/** sha256(bytes) === hash (and the length is `size`), through crypto.subtle when the platform has it. */
export async function verifyHashAsync(bytes: Uint8Array, hash: string, size: number | undefined, what: string): Promise<void> {
  const subtle = (globalThis.crypto as Crypto | undefined)?.subtle;
  if (!subtle) { verifyHash(bytes, hash, size, what); return; }
  if (size !== undefined && bytes.byteLength !== size) throw new ChargenSetError(`${what}: ${bytes.byteLength} bytes, expected ${size}`);
  const got = hex(await subtle.digest('SHA-256', bytes as BufferSource));
  if (got !== hash) throw new ChargenSetError(`${what}: hash ${got} does not match ${hash}`);
}

/** A response status worth another try (a 404 or 403 will not change). */
const retryableStatus = (s: number): boolean => s === 408 || s === 425 || s === 429 || s >= 500;

/** A request answered with a non-2xx status (after any retries). */
export class ChargenHttpError extends ChargenSetError {
  constructor(readonly status: number, url: string) { super(`${url}: HTTP ${status}`); this.name = 'ChargenHttpError'; }
}

/** A response whose Content-Length is over what the pointer / index allows for it. */
class TooLargeError extends ChargenSetError {}

const is404 = (e: unknown): boolean => e instanceof ChargenHttpError && e.status === 404;

/**
 * The most gzip bytes a payload of `size` bytes can take (deflate's stored-block
 * worst case is 5 bytes per 64 KB, plus the gzip header / trailer): a looser
 * bound than any real object needs, tight enough to stop a hostile body early.
 */
export const maxStoredFor = (size: number): number => size + Math.ceil(size / 1024) + 1024;

/** What one ensure() call did. */
export interface EnsureResult {
  /** Big file ids fetched (or taken from the in-memory cache) by this call. */
  fetched: number[];
  /** Roots no index of this pack names (absent from the set). */
  unknownRoots: number[];
}

export class ChargenSetFetcher {
  readonly resident = new ResidentStore();
  readonly stats: FetchStats = { requests: 0, bytes: 0, retries: 0, rejected: 0 };
  readonly baseUrl: string;
  private readonly fetchFn: FetchFn;
  private readonly attempts: number;
  private readonly backoffMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private pointerP: Promise<ChargenPointer> | null = null;
  /** A pointer re-read in flight: every concurrent 404 shares it. */
  private refreshing: Promise<ChargenPointer> | null = null;
  /** Bumped by clear(): a request that started before it brings nothing back into the caches. */
  private generation = 0;
  /** pack hash -> its pack (in flight or done). */
  private readonly packs = new Map<string, Promise<ChargenPack>>();
  /** object hash -> verified payload (in flight or done). */
  private readonly objects = new Map<string, Promise<Uint8Array>>();

  constructor(opts: ChargenFetcherOptions = {}) {
    this.baseUrl = opts.baseUrl ?? DEFAULT_CHARGEN_BASE_URL;
    const f = opts.fetch ?? (globalThis.fetch ? globalThis.fetch.bind(globalThis) : undefined);
    if (!f) throw new ChargenSetError('no fetch available');
    this.fetchFn = f;
    this.attempts = Math.max(1, opts.attempts ?? 4);
    this.backoffMs = opts.backoffMs ?? 250;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /**
   * Forget everything held in memory: the pointer, packs, objects and the
   * resident files. A request in flight at clear() settles with a
   * ChargenSetError and nothing it brings is kept. The next call starts from pointer.json again; the HTTP
   * cache still has the immutable objects.
   */
  clear(): void {
    this.generation++;
    this.pointerP = null;
    this.refreshing = null;
    this.packs.clear();
    this.objects.clear();
    this.resident.clear();
  }

  /** pointer.json (no-cache), once per fetcher; a failed load is asked again next time. */
  pointer(): Promise<ChargenPointer> {
    if (!this.pointerP) {
      this.pointerP = this.get(pointerUrl(this.baseUrl), { cache: 'no-cache' }).then(parsePointer);
      this.pointerP.catch(() => { this.pointerP = null; });
    }
    return this.pointerP;
  }

  /** Re-read pointer.json (the set may have been replaced); concurrent callers share one read. */
  private refreshPointer(): Promise<ChargenPointer> {
    if (!this.refreshing) {
      this.pointerP = null;
      const r = this.pointer();
      this.refreshing = r;
      const done = (): void => { if (this.refreshing === r) this.refreshing = null; };
      r.then(done, done);
    }
    return this.refreshing;
  }

  private checkGeneration(g: number, what: string): void {
    if (g !== this.generation) throw new ChargenSetError(`${what}: the fetcher was cleared while this request was in flight`);
  }

  /** The pointer entry for a heritage + sex (undefined when the set has none). */
  async entry(heritage: number, gender: number): Promise<PointerPack | undefined> {
    return packFor(await this.pointer(), heritage, gender);
  }

  /** A heritage + sex's pack: fetched, inflated, verified, and its files made resident. */
  async pack(heritage: number, gender: number): Promise<ChargenPack> {
    const e = await this.entry(heritage, gender);
    if (!e) throw new ChargenSetError(`the set has no pack for heritage ${heritage} gender ${gender}`);
    let p = this.packs.get(e.hash);
    if (!p) {
      const g = this.generation;
      const what = `pack ${heritage}:${gender}`;
      p = (async () => {
        let entry = e;
        let stored: Uint8Array;
        try {
          stored = await this.get(packUrl(entry.hash, this.baseUrl), {}, maxStoredFor(entry.stored));
        } catch (err) {
          // A 404: the set may have been replaced under us. Re-read the pointer (one read shared by every
          // concurrent 404) and follow it once.
          if (!is404(err)) throw err;
          const fresh = packFor(await this.refreshPointer(), heritage, gender);
          if (!fresh) throw new ChargenSetError(`the set has no pack for heritage ${heritage} gender ${gender}`);
          entry = fresh;
          stored = await this.get(packUrl(entry.hash, this.baseUrl), {}, maxStoredFor(entry.stored));
        }
        const raw = await this.inflate(stored, entry.hash, entry.size, what);
        const pack = readPack(raw); // also verifies every in-pack file against the index
        if (pack.index.heritage !== heritage || pack.index.gender !== gender) throw new ChargenSetError('pack: index is for another heritage + sex');
        this.checkGeneration(g, what);
        for (const [id, ent] of Object.entries(pack.index.files)) this.resident.know(Number(id), ent.size);
        for (const [id, data] of pack.files) this.resident.put(id, data);
        return pack;
      })();
      this.packs.set(e.hash, p);
      const mine = p;
      p.catch(() => { if (this.packs.get(e.hash) === mine) this.packs.delete(e.hash); });
    }
    return p;
  }

  /**
   * Make every file a read of `roots` needs resident: the pack (its small
   * files), then each root's big file and big deps that are not resident
   * yet, fetched in parallel.
   */
  async ensure(heritage: number, gender: number, roots: Iterable<number>): Promise<EnsureResult> {
    const pack = await this.pack(heritage, gender);
    return this.ensureIn(pack, roots);
  }

  /** ensure() against an already-open pack (the look path knows its pack). */
  async ensureIn(pack: ChargenPack, roots: Iterable<number>): Promise<EnsureResult> {
    const list = [...roots].map((r) => r >>> 0).filter((r) => r !== 0);
    const unknownRoots = list.filter((r) => !pack.index.files[String(r)]);
    const need = bigFilesNeeded(pack.index, list, new Set(this.resident.ids()));
    const g = this.generation;
    await Promise.all(need.map(async (id) => {
      const e = pack.index.files[String(id)];
      const what = `object 0x${id.toString(16)}`;
      const bytes = await this.object(e.hash, e.size, what);
      this.checkGeneration(g, what);
      this.resident.put(id, bytes);
    }));
    return { fetched: need, unknownRoots };
  }

  /** One object by content hash: de-duplicated in flight, kept in memory once verified. */
  object(hash: string, size: number | undefined, what = 'object'): Promise<Uint8Array> {
    let p = this.objects.get(hash);
    if (!p) {
      const cap = size === undefined ? undefined : maxStoredFor(size);
      p = this.get(objectUrl(hash, this.baseUrl), {}, cap)
        .catch((err) => {
          // A 404 (an object published late, a cache that answered too early): the same content-hash URL once
          // more. Objects never change name, so there is nothing to re-read in the pointer for them.
          if (!is404(err)) throw err;
          return this.get(objectUrl(hash, this.baseUrl), {}, cap);
        })
        .then((stored) => this.inflate(stored, hash, size, what));
      this.objects.set(hash, p);
      const mine = p;
      p.catch(() => { if (this.objects.get(hash) === mine) this.objects.delete(hash); });
    }
    return p;
  }

  private async inflate(stored: Uint8Array, hash: string, size: number | undefined, what: string): Promise<Uint8Array> {
    let bytes: Uint8Array;
    // The declared size caps the inflate (a gzip bomb or a wrong object stops at the cap, not at memory).
    try { bytes = await gunzip(stored, size); } catch (e) {
      this.stats.rejected++;
      throw new ChargenSetError(`${what}: ${e instanceof ChargenSetError ? e.message : `not valid gzip (${e instanceof Error ? e.message : String(e)})`}`);
    }
    try { await verifyHashAsync(bytes, hash, size, what); } catch (e) { this.stats.rejected++; throw e; }
    return bytes;
  }

  /** GET with retry and backoff; resolves to the body bytes. `maxStored`: refuse a larger body before reading it. */
  private async get(url: string, init: RequestInit = {}, maxStored?: number): Promise<Uint8Array> {
    let delay = this.backoffMs;
    for (let attempt = 1; ; attempt++) {
      try {
        this.stats.requests++;
        const res = await this.fetchFn(url, { credentials: 'same-origin', ...init });
        if (!res.ok) throw new ChargenHttpError(res.status, url);
        const declared = Number(res.headers?.get('content-length') ?? NaN);
        if (maxStored !== undefined && Number.isFinite(declared) && declared > maxStored) {
          this.stats.rejected++;
          void res.body?.cancel().catch(() => undefined);
          throw new TooLargeError(`${url}: Content-Length ${declared} is over the ${maxStored} bytes allowed`);
        }
        const body = new Uint8Array(await res.arrayBuffer());
        this.stats.bytes += body.byteLength;
        return body;
      } catch (e) {
        const retry = attempt < this.attempts && !(e instanceof TooLargeError) && !(e instanceof ChargenHttpError && !retryableStatus(e.status));
        if (!retry) throw e instanceof ChargenSetError ? e : new ChargenSetError(`${url}: ${e instanceof Error ? e.message : String(e)}`);
        this.stats.retries++;
        await this.sleep(delay);
        delay *= 2;
      }
    }
  }
}
