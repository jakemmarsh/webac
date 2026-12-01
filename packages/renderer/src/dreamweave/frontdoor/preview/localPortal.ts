/**
 * DreamWeave front door preview: the select doll's second source, the player's OWN portal.dat in OPFS.
 *
 * The hosted character-creation set carries only starter pieces, so a returning character's worn gear would drop
 * back to the base figure. When the player's game files are complete, this reads the pieces the set lacks out of
 * their own `dreamweave/dats/v1/client_portal.dat`, in byte ranges (RangedDat over File.slice: the directory nodes
 * on the path to each id and each file's sector chain, never the whole 900 MB file), together with everything a
 * synchronous build of them reads (DatClosure: Setup -> GfxObj -> Surface -> SurfaceTexture -> Texture -> Palette,
 * DegradeInfo, DefaultScript). Nothing here is hosted or fetched: no network request at all.
 *
 * Every call is best effort and never throws (owner invariant I-1): no state.json, a portal.dat that is not
 * complete, a size on disk that is not the recorded size, the files' Web Lock held by another tab (a download or an
 * import), a read failing partway or not finishing within `timeoutMs` all answer with fewer (or no) roots, and the
 * doll draws the hosted figure.
 *
 * The lock (pins.ts DATS_LOCK_NAME) is taken SHARED and ifAvailable, only for the duration of one ensureRoots
 * call and never while idle, so this never makes a download or an import wait or be refused as busy for longer
 * than one short read (I-3).
 *
 * A usable game folder the player bound (files/datSource.ts) is read instead of OPFS when there is one: its portal.dat
 * and identity come from datSource, never from state.json. With no folder bound, nothing here changed.
 */
import { RangedDat } from '@ac/dat-parser/RangedDat.js';
import type { DatName } from '@ac/dat-parser/streaming/DatSetFormat.js';
import { DatClosure, type ClosureStore } from '../../../dat/streaming/DatClosure.js';
import { fileKey, splitFileKey, type FileKey } from '../../../dat/streaming/DatStore.js';
import { DAT_FILE_NAMES, DATS_LOCK_NAME, OPFS_DATS_DIR } from '../../files/pins.js';
import { readDatState, type ReadableDir } from '../../files/state.js';
import { resolveActiveSource, type ActiveSource } from '../../files/datSource.js';

/** One ensureRoots call's options. */
export interface EnsureRootsOptions {
  /** The caller gave up (a newer look, its own wait cap): a queued call is skipped, a running one stops. */
  signal?: AbortSignal;
}

/** What the figure path needs from a local source (figure.ts PreviewFigures). Tests pass fakes. */
export interface LocalPortalLike {
  /**
   * Make each root and its whole build closure resident, as far as the player's files allow. Resolves to the roots
   * whose FULL closure is now resident (a root that failed partway is left out). Never rejects.
   */
  ensureRoots(ids: readonly number[], opts?: EnsureRootsOptions): Promise<ReadonlySet<number>>;
  /** A resident file's bytes (the caller must not modify them), or null. */
  peek(id: number): Uint8Array | null;
  /** Whether a file is resident. */
  has(id: number): boolean;
  /** Every resident file id. */
  ids(): Iterable<number>;
  /** Drop everything held. */
  clear(): void;
}

/** One OPFS file, as far as the ranged read needs it. */
export interface LocalPortalFile {
  readonly size: number;
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

/** The OPFS directory surface this needs (a window getDirectory() root; tests pass a fake). */
export interface LocalPortalDir {
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<LocalPortalDir>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<{ getFile(): Promise<LocalPortalFile & { text(): Promise<string> }> }>;
}

/** navigator.locks, as far as a shared, if-available request needs it. */
export interface LocalPortalLocks {
  request<T>(name: string, opts: { mode: 'shared'; ifAvailable: true }, cb: (lock: unknown) => Promise<T>): Promise<T>;
}

export interface LocalPortalOptions {
  /** OPFS root (default navigator.storage.getDirectory()). */
  root?: LocalPortalDir;
  /** navigator.locks (default the global one). null = no lock manager: nothing is read. */
  locks?: LocalPortalLocks | null;
  /** The longest one ensureRoots call may take, lock held included (default LOCAL_PORTAL_TIMEOUT_MS). */
  timeoutMs?: number;
  /** The most file bytes held at once (default LOCAL_PORTAL_CAP_BYTES); older looks' files are dropped first. */
  capBytes?: number;
  /** Where the files come from (default files/datSource.resolveActiveSource: a usable bound folder, else OPFS). */
  source?: () => Promise<ActiveSource>;
  /** Timers (tests). */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}

export const LOCAL_PORTAL_TIMEOUT_MS = 5_000;
export const LOCAL_PORTAL_CAP_BYTES = 48 * 1024 * 1024;

const EMPTY: ReadonlySet<number> = new Set();

function defaultLocks(): LocalPortalLocks | null {
  const l = typeof navigator !== 'undefined' ? (navigator as { locks?: LocalPortalLocks }).locks : undefined;
  return l ?? null;
}

async function defaultRoot(): Promise<LocalPortalDir> {
  return await navigator.storage.getDirectory() as unknown as LocalPortalDir;
}

/** The read of one call was given up (timeout): its range reads stop. */
class LocalPortalStopped extends Error {}

/** One ensureRoots call: the file it reads, and whether it was given up (its reads then stop counting). */
interface Call { file: LocalPortalFile | null; stopped: boolean }

export function createLocalPortal(opts: LocalPortalOptions = {}): LocalPortalLike {
  const locks = opts.locks === undefined ? defaultLocks() : opts.locks;
  const timeoutMs = opts.timeoutMs ?? LOCAL_PORTAL_TIMEOUT_MS;
  const capBytes = opts.capBytes ?? LOCAL_PORTAL_CAP_BYTES;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));

  /** Resident files, and which call (look) brought each in, oldest first. */
  const files = new Map<number, Uint8Array>();
  const groups: Array<Set<number>> = [];
  let bytes = 0;
  /** The file the resident bytes came from (size + sha256, or datSource's folder identity); another file clears them. */
  let identity: string | null = null;
  /** The RangedDat over that file (its directory nodes are kept between calls); its reads go to `current`'s File. */
  let ranged: Promise<RangedDat> | null = null;
  let current: Call | null = null;
  /** One call at a time: each holds the lock and owns `current` for its duration. */
  let chain: Promise<unknown> = Promise.resolve();

  const dropAll = (): void => { files.clear(); groups.length = 0; bytes = 0; };
  const forget = (): void => { dropAll(); identity = null; ranged = null; };

  const fetchRange = async (offset: number, length: number): Promise<Uint8Array> => {
    const c = current;
    if (!c?.file || c.stopped) throw new LocalPortalStopped('the local read was given up');
    const end = Math.min(c.file.size, offset + length);
    if (offset < 0 || offset >= end) return new Uint8Array(0);
    return new Uint8Array(await c.file.slice(offset, end).arrayBuffer());
  };

  /** The walk's view of the local file for one call: the overlay is what is resident; every portal id is worth asking for. */
  const storeFor = (call: Call, rd: RangedDat, group: Set<number>): ClosureStore => ({
    onEvict: () => () => undefined, // one walk per call: nothing it caches outlives the call
    isResident: (dat: DatName, id: number) => dat === 'portal' && files.has(id >>> 0),
    exists: (dat: DatName) => dat === 'portal',
    peek: (dat: DatName, id: number) => (dat === 'portal' ? files.get(id >>> 0) ?? null : null),
    bundleIds: () => [],
    isBundleResident: () => true,
    ensureBundle: async () => undefined,
    ensure: async (keys: Iterable<FileKey>) => {
      await Promise.all([...keys].map(async (k) => {
        const { dat, id } = splitFileKey(k);
        if (dat !== 'portal') return;
        // Held already (an earlier look's): this look claims it too, so trimming that look keeps it.
        if (files.has(id)) { group.add(id); return; }
        if (call.stopped) throw new LocalPortalStopped('the local read was given up');
        const data = await rd.getFileData(id);
        // A read that finished after the call was given up is not kept (the file may have changed since).
        if (call.stopped) throw new LocalPortalStopped('the local read was given up');
        if (!data) return; // the DAT has no such file: nothing to walk (the build reads null, as it would anyway)
        // Two roots of this call may share a child read in parallel: the second read is not counted again.
        if (files.has(id)) { group.add(id); return; }
        const b = new Uint8Array(data);
        files.set(id, b);
        bytes += b.byteLength;
        group.add(id);
      }));
    },
  });

  /** Drop the oldest looks' files until the overlay is under the cap (never the newest look's, nor a file a later look claims). */
  const trim = (): void => {
    for (let i = groups.length - 1; i >= 0; i--) if (groups[i].size === 0) groups.splice(i, 1);
    while (bytes > capBytes && groups.length > 1) {
      for (const id of groups.shift()!) {
        if (groups.some((g) => g.has(id))) continue;
        const b = files.get(id);
        if (!b) continue;
        files.delete(id);
        bytes -= b.byteLength;
      }
    }
  };

  /** The portal.dat to read and its identity, from OPFS (state.json vouches for it); null when it is not vouched for. */
  const opfsPortal = async (call: Call): Promise<{ file: LocalPortalFile; id: string } | null> => {
    const base = opts.root ?? await defaultRoot();
    const state = await readDatState(base as unknown as ReadableDir);
    const rec = state?.files.portal;
    if (call.stopped) return null;
    // The files are not (or no longer) vouched for: nothing held from them is kept.
    if (!rec?.complete || !rec.sha256) return null;
    let dir = base;
    for (const part of OPFS_DATS_DIR) dir = await dir.getDirectoryHandle(part);
    // A fresh File each call: a File taken earlier stops reading once the file is written again.
    const file = await (await dir.getFileHandle(DAT_FILE_NAMES.portal)).getFile();
    if (call.stopped) return null;
    if (file.size !== rec.size) return null;
    return { file, id: `${rec.size}:${rec.sha256}` };
  };

  /** One call, lock held: read the record, check the file, walk each root's closure. */
  const readUnderLock = async (roots: readonly number[], call: Call): Promise<ReadonlySet<number>> => {
    let active: ActiveSource | null = null;
    try { active = await (opts.source ?? resolveActiveSource)(); } catch { /* no folder decision: OPFS, as before */ }
    if (call.stopped) return EMPTY;
    let picked: { file: LocalPortalFile; id: string } | null;
    if (active?.kind === 'folder') {
      const id = active.identity('portal');
      // A fresh File each call, checked by datSource against what it checked (fileFor throws when it moved).
      picked = id ? { file: await active.fileFor('portal'), id } : null;
    } else {
      picked = await opfsPortal(call);
    }
    if (call.stopped) return EMPTY;
    if (!picked) { forget(); return EMPTY; }
    const { file, id } = picked;
    if (id !== identity) {
      // Another file (the player picked different files): nothing held from the old one is used again.
      dropAll();
      identity = id;
      ranged = null;
    }
    call.file = file;
    current = call;
    if (!ranged) {
      const r = RangedDat.open(fetchRange);
      ranged = r;
      r.catch(() => { if (ranged === r) ranged = null; });
    }
    const rd = await ranged;
    const group = new Set<number>();
    groups.push(group);
    const walk = new DatClosure(storeFor(call, rd, group));
    const settled = await Promise.allSettled(roots.map((r) => walk.ensure([fileKey('portal', r)])));
    // The walk skips files already held, so claim every file each finished closure visited for this look.
    for (const s of settled) {
      if (s.status !== 'fulfilled') continue;
      for (const k of s.value.keys) { const { dat, id } = splitFileKey(k); if (dat === 'portal' && files.has(id)) group.add(id); }
    }
    trim();
    if (call.stopped) return EMPTY;
    const ok = new Set<number>();
    roots.forEach((r, i) => { if (settled[i].status === 'fulfilled' && files.has(r)) ok.add(r); });
    return ok;
  };

  const run = async (roots: readonly number[], signal?: AbortSignal): Promise<ReadonlySet<number>> => {
    // A caller that gave up while this call was queued: no lock, no read.
    if (!locks || signal?.aborted) return EMPTY;
    const call: Call = { file: null, stopped: false };
    let timer: unknown = null;
    let onAbort: (() => void) | null = null;
    const timedOut = new Promise<ReadonlySet<number>>((res) => {
      timer = setTimer(() => { call.stopped = true; res(EMPTY); }, timeoutMs);
      onAbort = () => { call.stopped = true; res(EMPTY); };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const work = locks.request(DATS_LOCK_NAME, { mode: 'shared', ifAvailable: true }, async (lock) => {
        if (!lock) return EMPTY; // another tab is downloading or importing: the hosted figure
        if (call.stopped) return EMPTY; // given up between the request and the grant: read nothing
        // The lock goes when this callback settles: on a timeout that is at once (the call's reads then stop).
        return Promise.race([readUnderLock(roots, call).catch(() => EMPTY), timedOut]);
      });
      work.catch(() => undefined);
      return await Promise.race([work, timedOut]);
    } catch {
      return EMPTY;
    } finally {
      call.stopped = true;
      if (timer !== null) clearTimer(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      if (current === call) current = null;
    }
  };

  return {
    ensureRoots(ids, o) {
      let roots: number[];
      try { roots = [...new Set([...ids].map((i) => i >>> 0).filter((i) => i !== 0))]; } catch { return Promise.resolve(EMPTY); }
      if (!roots.length) return Promise.resolve(EMPTY);
      const signal = o?.signal;
      const p = chain.then(() => run(roots, signal), () => run(roots, signal)).catch(() => EMPTY);
      chain = p;
      return p;
    },
    peek: (id) => files.get(id >>> 0) ?? null,
    has: (id) => files.has(id >>> 0),
    ids: () => files.keys(),
    clear: () => forget(),
  };
}
