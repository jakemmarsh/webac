/**
 * DreamWeave front door preview: the select doll's local gear source (preview/localPortal.ts) and its fallback, with
 * no dats. Owner invariant I-1: a returning player whose own files are absent, downloading, in a bad state, locked
 * by another tab, or failing to read partway sees the select doll exactly as before - the hosted figure, status
 * ready or partial, never 'unavailable', never a hang, and no request beyond the hosted `chargen/v1/` set.
 *
 * The figure path is the real one (PreviewFigures.prepareLook over a real ChargenSetFetcher, a synthetic set served
 * by a fake fetch, and the real PreviewController); only the WebGL-side build is stubbed (buildLook returns a group
 * and records the filtered look it was given). The local source is either a fake LocalPortalLike (rejecting,
 * throwing, never settling) or the real createLocalPortal over a fake OPFS root holding a small synthetic DAT
 * (its own B-tree and sector chains, read by RangedDat through File.slice) and a fake lock manager.
 * The real-dat counterpart is verify-frontdoor-preview-local-gear.ts (local only).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { gzipSync } from 'node:zlib';
import { hashBytes, objectPath, packPath, pointerPath, writePack, writePointer, type ChargenPackIndex } from '../packages/renderer/src/dreamweave/chargenSet/format.js';
import { ChargenSetFetcher, type FetchFn } from '../packages/renderer/src/dreamweave/frontdoor/preview/fetcher.js';
import { PreviewController, type ControllerEnv, type PreviewStatus } from '../packages/renderer/src/dreamweave/frontdoor/preview/controller.js';
import { PreviewFigures, type BuiltFigure, type CharacterLook, type PreviewFiguresOptions } from '../packages/renderer/src/dreamweave/frontdoor/preview/figure.js';
import { createLocalPortal, type LocalPortalDir, type LocalPortalFile, type LocalPortalLike, type LocalPortalLocks } from '../packages/renderer/src/dreamweave/frontdoor/preview/localPortal.js';
import { DAT_FILE_NAMES, DATS_LOCK_NAME, OPFS_DATS_DIR, STATE_FILE_NAME } from '../packages/renderer/src/dreamweave/files/pins.js';
import { emptyState, serializeDatState, type DatFileStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';

afterEach(() => { vi.restoreAllMocks(); });

const bytes = (n: number, seed: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);

// -- the hosted set: one heritage + sex carrying the base piece A (small) with its big dep X, and the base palette P --

const A = 0x01000001, X = 0x06000001, P = 0x0400007e;
function hostedSet() {
  const payload = new Map<number, Uint8Array>([[A, bytes(100, 1)], [X, bytes(9000, 3)], [P, bytes(64, 4)]]);
  const e = (id: number) => ({ hash: hashBytes(payload.get(id)!), size: payload.get(id)!.byteLength });
  const index: ChargenPackIndex = { v: 1, heritage: 1, gender: 1, files: { [A]: { ...e(A), deps: [X] }, [X]: { ...e(X), big: true }, [P]: e(P) } };
  const raw = writePack(index, [{ id: A, data: payload.get(A)! }, { id: P, data: payload.get(P)! }]);
  const packHash = hashBytes(raw);
  const packStored = new Uint8Array(gzipSync(raw));
  const { bytes: pointerBytes } = writePointer({ portal: 'a'.repeat(64), chargen: 'b'.repeat(64), packs: [{ heritage: 1, gender: 1, hash: packHash, size: raw.byteLength, stored: packStored.byteLength }] });
  const tree = new Map<string, Uint8Array>([[pointerPath(), pointerBytes], [packPath(packHash), packStored], [objectPath(e(X).hash), new Uint8Array(gzipSync(payload.get(X)!))]]);
  const paths: string[] = [];
  const fetch: FetchFn = async (url) => {
    const path = url.replace(/^\//, '');
    paths.push(path);
    const b = tree.get(path);
    return b ? new Response(b.slice() as BlobPart) : new Response('', { status: 404 });
  };
  return { fetch, paths };
}

// -- the player's portal.dat: a synthetic DAT holding the three pieces the set lacks -----------------------------

/** Local-only pieces: palettes (0x04), which the closure walk does not descend into, so each root is one file. */
const L1 = 0x04000101, L2 = 0x04000102, L3 = 0x04000103;
const LOCAL_FILES = new Map<number, Uint8Array>([[L1, bytes(700, 11)], [L2, bytes(130, 12)], [L3, bytes(2000, 13)]]);

/** A worn look: one piece the set carries (A), three only the player's own portal.dat has. */
const LOOK: CharacterLook = {
  setup: 0, motion: 0, palette: P,
  sub_palettes: [{ id: L1, offset: 0, length: 8 }],
  texture_changes: [{ part: 0, old: 0x05000001, new: L2 }],
  anim_parts: [{ part: 1, model: A }, { part: 2, model: L3 }],
};
const OWNER = { heritage: 1, gender: 1 };

const BS = 64;
const NODE_SIZE = 62 * 4 + 4 + 61 * 24;

/** A one-node DAT (blockSize 64): header at 0x140, the root leaf, one sector chain per file (RangedDat's layout). */
function syntheticDat(files: ReadonlyMap<number, Uint8Array>): Uint8Array {
  const sectors: Uint8Array[] = [];
  for (let i = 0; i < 6; i++) sectors.push(new Uint8Array(BS)); // the header region
  const chain = (data: Uint8Array): number => {
    const n = Math.max(1, Math.ceil(data.length / (BS - 4)));
    const first = sectors.length;
    for (let i = 0; i < n; i++) {
      const s = new Uint8Array(BS);
      new DataView(s.buffer).setUint32(0, i + 1 < n ? (first + i + 1) * BS : 0, true);
      s.set(data.subarray(i * (BS - 4), (i + 1) * (BS - 4)), 4);
      sectors.push(s);
    }
    return first * BS;
  };
  const entries = [...files].sort((a, b) => a[0] - b[0]).map(([id, data]) => ({ id, offset: chain(data), size: data.length }));
  const node = new Uint8Array(NODE_SIZE);
  const nv = new DataView(node.buffer);
  nv.setUint32(62 * 4, entries.length, true);
  entries.forEach((e, i) => { const o = 62 * 4 + 4 + i * 24; nv.setUint32(o + 4, e.id, true); nv.setUint32(o + 8, e.offset, true); nv.setUint32(o + 12, e.size, true); });
  const root = chain(node);
  const out = new Uint8Array(sectors.length * BS);
  sectors.forEach((s, i) => out.set(s, i * BS));
  const dv = new DataView(out.buffer);
  dv.setUint32(0x140, 0x5442, true);
  dv.setUint32(0x144, BS, true);
  dv.setUint32(0x148, out.length, true);
  dv.setUint32(0x160, root, true);
  return out;
}
const DAT = syntheticDat(LOCAL_FILES);

const portalRecord = (over: Partial<DatFileStateV1> = {}): DatFileStateV1 => ({
  name: DAT_FILE_NAMES.portal, size: DAT.length, sha256: 'c'.repeat(64), pinned: false, source: 'local', complete: true, resume: null, error: null, ...over,
});

interface OpfsOptions {
  /** state.json text; null = absent. */
  state?: string | null;
  /** The portal.dat bytes on disk; null = absent. */
  dat?: Uint8Array | null;
  /** Range reads that succeed before every later one rejects. */
  failAfterReads?: number;
  /** Range reads hang forever. */
  hangReads?: boolean;
  /** Range reads wait for this first. */
  gate?: Promise<void>;
  /** Another DAT's files (its own size in state.json); default the LOCAL_FILES DAT. */
  files?: ReadonlyMap<number, Uint8Array>;
}

/** A fake OPFS root: dreamweave/dats/v1/{state.json, client_portal.dat}. Counts range reads. */
function fakeOpfs(o: OpfsOptions = {}) {
  const stats = { reads: 0, bytes: 0, getFiles: 0, stateReads: 0 };
  const own = o.files ? syntheticDat(o.files) : null;
  const stateText = o.state === undefined ? serializeDatState({ ...emptyState(), files: { portal: portalRecord(own ? { size: own.length } : {}) } }) : o.state;
  const dat = o.dat === undefined ? own ?? DAT : o.dat;
  const fileOf = (b: Uint8Array): LocalPortalFile & { text(): Promise<string> } => ({
    size: b.length,
    text: async () => new TextDecoder().decode(b),
    slice: (start, end) => ({
      arrayBuffer: async () => {
        stats.reads++;
        if (o.gate) await o.gate;
        if (o.hangReads) return new Promise<ArrayBuffer>(() => undefined);
        if (o.failAfterReads !== undefined && stats.reads > o.failAfterReads) throw new DOMException('the file could not be read', 'NotReadableError');
        const s = b.slice(start, end);
        stats.bytes += s.length;
        return s.buffer as ArrayBuffer;
      },
    }),
  });
  const notFound = () => new DOMException('not found', 'NotFoundError');
  const leaf: LocalPortalDir = {
    getDirectoryHandle: async () => { throw notFound(); },
    getFileHandle: async (name) => {
      if (name === STATE_FILE_NAME && stateText !== null) return { getFile: async () => { stats.stateReads++; return fileOf(new TextEncoder().encode(stateText)); } };
      if (name === DAT_FILE_NAMES.portal && dat) return { getFile: async () => { stats.getFiles++; return fileOf(dat); } };
      throw notFound();
    },
  };
  const dirAt = (depth: number): LocalPortalDir => ({
    getDirectoryHandle: async (name) => {
      if (name !== OPFS_DATS_DIR[depth]) throw notFound();
      return depth + 1 === OPFS_DATS_DIR.length ? leaf : dirAt(depth + 1);
    },
    getFileHandle: async () => { throw notFound(); },
  });
  return { root: dirAt(0), stats };
}

/** navigator.locks: grants (or, `held`, refuses) the shared if-available request; records every request and whether one is held. */
function fakeLocks(held = false) {
  const requests: Array<{ name: string; mode: string; ifAvailable: boolean }> = [];
  let holding = 0;
  const locks: LocalPortalLocks = {
    async request(name, opts, cb) {
      requests.push({ name, mode: opts.mode, ifAvailable: opts.ifAvailable });
      if (held) return cb(null);
      holding++;
      try { return await cb({ name }); } finally { holding--; }
    },
  };
  return { locks, requests, holding: () => holding };
}

/** Manual timers: fire() runs every pending callback whose delay is `ms`. */
function manualTimers() {
  const pending = new Map<number, { fn: () => void; ms: number }>();
  let next = 1;
  return {
    setTimer: (fn: () => void, ms: number) => { const h = next++; pending.set(h, { fn, ms }); return h; },
    clearTimer: (h: unknown) => { pending.delete(h as number); },
    fire(ms: number) { for (const [h, t] of [...pending]) if (t.ms === ms) { pending.delete(h); t.fn(); } },
    count: (ms: number) => [...pending.values()].filter((t) => t.ms === ms).length,
  };
}

/** The real figure path with the WebGL build stubbed: buildLook records the look it was given and returns a group. */
class StubBuildFigures extends PreviewFigures {
  built: CharacterLook[] = [];
  /** Throw on a look holding any of these ids (a local file that decodes but does not build). */
  throwOn: ReadonlySet<number> = new Set();
  /** Per build: whether a local-only file was readable through the figure's DAT while it ran. */
  sawLocal: boolean[] = [];
  override buildLook(look: CharacterLook, opts: { local?: boolean } = {}): BuiltFigure {
    return this.withLocalReads(opts.local === true, () => {
      this.fetcher.resident.takeMisses();
      const ids = [look.setup, look.palette, ...look.sub_palettes.map((x) => x.id), ...look.texture_changes.map((x) => x.new), ...look.anim_parts.map((x) => x.model)];
      if (ids.some((id) => this.throwOn.has(id))) throw new Error('a damaged local file');
      this.sawLocal.push(this.db.getFileData(L3) !== null);
      this.fetcher.resident.takeMisses();
      this.built.push(look);
      return { group: new THREE.Group(), misses: [], unknownReads: [] };
    });
  }
  override sex(): null { return null; }
}

const flush = async (n = 20): Promise<void> => { for (let i = 0; i < n; i++) await new Promise<void>((r) => setTimeout(r, 0)); };

function rig(local: LocalPortalLike | null, figOpts: Omit<PreviewFiguresOptions, 'local'> = {}) {
  const set = hostedSet();
  const fetcher = new ChargenSetFetcher({ fetch: set.fetch, sleep: async () => undefined });
  const figures = new StubBuildFigures(fetcher, { local, ...figOpts });
  const env: ControllerEnv = { setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>), intentAllowed: () => false };
  const c = new PreviewController(figures, () => undefined, env);
  const statuses: PreviewStatus[] = [];
  c.onStatus((s) => statuses.push(s));
  // Nothing outside the hosted set may be requested: the global fetch is never called at all.
  const globalFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('no request outside chargen/v1/'); });
  const final = (): PreviewStatus | undefined => statuses.filter((s) => s.state !== 'loading').at(-1);
  const assertI1 = (): void => {
    expect(statuses.some((s) => s.state === 'unavailable'), JSON.stringify(statuses)).toBe(false);
    expect(['ready', 'partial']).toContain(final()?.state);
    expect(set.paths.length).toBeGreaterThan(0);
    for (const p of set.paths) expect(p.startsWith('chargen/v1/'), p).toBe(true);
    expect(globalFetch).not.toHaveBeenCalled();
    // The hosted store never holds a piece that came from the player's files.
    for (const id of LOCAL_FILES.keys()) expect(fetcher.resident.has(id)).toBe(false);
  };
  return { set, fetcher, figures, c, statuses, final, assertI1 };
}

const HOSTED_ONLY = { state: 'partial', dropped: 3 } as const;

// -------------------------------------------------------------------------
describe('select doll: the player\'s own portal.dat supplies the pieces the set lacks', () => {
  it('with the files complete and readable: the look is ready (dropped 0), read in byte ranges through a shared, if-available lock', async () => {
    const opfs = fakeOpfs();
    const lk = fakeLocks();
    const local = createLocalPortal({ root: opfs.root, locks: lk.locks });
    const r = rig(local);
    await r.c.setLook(LOOK, OWNER, { useLocal: true });
    r.assertI1();
    expect(r.final()).toEqual({ state: 'ready' });
    expect(r.figures.built.at(-1)).toEqual(LOOK); // nothing dropped
    expect(lk.requests).toEqual([{ name: DATS_LOCK_NAME, mode: 'shared', ifAvailable: true }]);
    expect(lk.holding()).toBe(0); // released after the call: never held while idle
    // Byte ranges, never the whole file.
    expect(opfs.stats.bytes).toBeLessThan(DAT.length);
    // The layered DAT serves the local bytes to the synchronous build.
    expect(new Uint8Array(r.figures.db.getFileData(L3)!)).toEqual(LOCAL_FILES.get(L3));
    // A second look over the same pieces reads nothing more.
    const reads = opfs.stats.reads;
    await r.c.setLook(LOOK, OWNER, { useLocal: true });
    expect(r.final()).toEqual({ state: 'ready' });
    expect(opfs.stats.reads).toBe(reads);
    r.figures.dispose();
    expect(local.has(L1)).toBe(false); // dispose drops the local files
  });

  it('useLocal false (the files not ready) never asks the local source', async () => {
    const ensureRoots = vi.fn(async () => new Set<number>());
    const r = rig({ ensureRoots, peek: () => null, has: () => false, ids: () => [], clear: () => undefined });
    await r.c.setLook(LOOK, OWNER);
    await r.c.setLook(LOOK, OWNER, { useLocal: false });
    expect(ensureRoots).not.toHaveBeenCalled();
    r.assertI1();
    expect(r.final()).toEqual(HOSTED_ONLY);
  });

  it('a look the set carries whole never asks the local source, even with useLocal', async () => {
    const ensureRoots = vi.fn(async () => new Set<number>());
    const r = rig({ ensureRoots, peek: () => null, has: () => false, ids: () => [], clear: () => undefined });
    await r.c.setLook({ ...LOOK, sub_palettes: [], texture_changes: [], anim_parts: [{ part: 1, model: A }] }, OWNER, { useLocal: true });
    expect(ensureRoots).not.toHaveBeenCalled();
    expect(r.final()).toEqual({ state: 'ready' });
  });
});

// -------------------------------------------------------------------------
describe('I-1: every local failure draws the hosted figure (ready or partial, never unavailable, never a hang)', () => {
  it('(a) no local source at all', async () => {
    const r = rig(null);
    await r.c.setLook(LOOK, OWNER, { useLocal: true });
    r.assertI1();
    expect(r.final()).toEqual(HOSTED_ONLY);
  });

  it('(b) ensureRoots rejects, or throws synchronously', async () => {
    for (const ensureRoots of [async () => { throw new Error('boom'); }, () => { throw new Error('sync boom'); }]) {
      const r = rig({ ensureRoots: ensureRoots as never, peek: () => null, has: () => false, ids: () => [], clear: () => undefined });
      await r.c.setLook(LOOK, OWNER, { useLocal: true });
      r.assertI1();
      expect(r.final()).toEqual(HOSTED_ONLY);
    }
  });

  it('(b2) local files that are read but do not build (damaged, another version): the look is rebuilt hosted-only', async () => {
    const fake: LocalPortalLike = {
      ensureRoots: async (ids) => new Set(ids.filter((id) => LOCAL_FILES.has(id))),
      peek: (id) => LOCAL_FILES.get(id) ?? null, has: (id) => LOCAL_FILES.has(id), ids: () => LOCAL_FILES.keys(), clear: () => undefined,
    };
    const r = rig(fake);
    r.figures.throwOn = new Set(LOCAL_FILES.keys());
    await r.c.setLook(LOOK, OWNER, { useLocal: true });
    r.assertI1();
    expect(r.final()).toEqual(HOSTED_ONLY);
    expect(r.figures.readsLocal).toBe(false);
    expect(r.figures.db.getFileData(L1)).toBeNull(); // the overlay is out of the hosted-only build's DAT
    // The same source with builds that work: the local look again.
    r.figures.throwOn = new Set();
    await r.c.setLook(LOOK, OWNER, { useLocal: true });
    expect(r.final()).toEqual({ state: 'ready' });
  });

  it('a slower look failing late does not close the overlay under a newer one; the default figure never reads it', async () => {
    const fake: LocalPortalLike = {
      ensureRoots: async (ids) => new Set(ids.filter((id) => LOCAL_FILES.has(id))),
      peek: (id) => LOCAL_FILES.get(id) ?? null, has: (id) => LOCAL_FILES.has(id), ids: () => LOCAL_FILES.keys(), clear: () => undefined,
    };
    // The hosted big file X (look A needs it, look B does not) fails, but only once released.
    const set = hostedSet();
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const fetch: FetchFn = async (url, init) => (url.includes('/o/') ? gate.then(() => new Response('', { status: 503 })) : set.fetch(url, init));
    const fetcher = new ChargenSetFetcher({ fetch, sleep: async () => undefined, attempts: 1 });
    const figures = new StubBuildFigures(fetcher, { local: fake });
    const lookB: CharacterLook = { ...LOOK, anim_parts: [{ part: 2, model: L3 }] };
    const pA = figures.prepareLook(LOOK, OWNER, true);
    const b = await figures.prepareLook(lookB, OWNER, true);
    expect(b.local?.length).toBeGreaterThan(0);
    release();
    await expect(pA).rejects.toThrow();
    figures.buildLook(b.look, { local: true });
    expect(figures.sawLocal.at(-1)).toBe(true);
    expect(figures.readsLocal).toBe(false); // only inside the build
    // Through the controller: the shown local figure keeps the overlay; a null look (the default figure) closes it.
    const r = rig(fake);
    await r.c.setLook(LOOK, OWNER, { useLocal: true });
    expect(r.final()).toEqual({ state: 'ready' });
    expect(r.figures.db.getFileData(L1)).not.toBeNull();
    await r.c.setLook(null, OWNER);
    expect(r.figures.readsLocal).toBe(false);
    expect(r.figures.db.getFileData(L1)).toBeNull();
  });

  it('(c) the local read fails partway: the roots read before it are drawn, the rest fall back', async () => {
    // Header + root node + L1's chain read fine; every later range read rejects.
    const probe = fakeOpfs();
    const counting = createLocalPortal({ root: probe.root, locks: fakeLocks().locks });
    await counting.ensureRoots([L1]);
    const opfs = fakeOpfs({ failAfterReads: probe.stats.reads });
    const local = createLocalPortal({ root: opfs.root, locks: fakeLocks().locks });
    const got = await local.ensureRoots([L1]); // the same reads as the probe: all succeed
    expect([...got]).toEqual([L1]);
    const r = rig(local);
    await r.c.setLook(LOOK, OWNER, { useLocal: true });
    r.assertI1();
    expect(r.final()).toEqual({ state: 'partial', dropped: 2 }); // L1 local, L2 and L3 dropped
    expect(local.has(L2) || local.has(L3)).toBe(false);
  });

  it('(d) the local source never settles: after the wait cap the hosted figure, no hang', async () => {
    const t = manualTimers();
    const r = rig({ ensureRoots: () => new Promise(() => undefined), peek: () => null, has: () => false, ids: () => [], clear: () => undefined },
      { localWaitMs: 1234, setTimer: t.setTimer, clearTimer: t.clearTimer });
    let settled = false;
    const p = r.c.setLook(LOOK, OWNER, { useLocal: true }).then(() => { settled = true; });
    await flush();
    expect(settled).toBe(false);
    expect(t.count(1234)).toBe(1);
    t.fire(1234);
    await p;
    r.assertI1();
    expect(r.final()).toEqual(HOSTED_ONLY);
  });

  it('(d2) the real local source on a read that hangs: its own timeout ends the call and releases the lock', async () => {
    const t = manualTimers();
    const opfs = fakeOpfs({ hangReads: true });
    const lk = fakeLocks();
    const local = createLocalPortal({ root: opfs.root, locks: lk.locks, timeoutMs: 777, setTimer: t.setTimer, clearTimer: t.clearTimer });
    const r = rig(local);
    let settled = false;
    const p = r.c.setLook(LOOK, OWNER, { useLocal: true }).then(() => { settled = true; });
    for (let i = 0; i < 50 && t.count(777) === 0; i++) await flush(2);
    await flush();
    expect(settled).toBe(false);
    expect(lk.holding()).toBe(1);
    t.fire(777);
    await p;
    r.assertI1();
    expect(r.final()).toEqual(HOSTED_ONLY);
    expect(lk.holding()).toBe(0);
  });

  it('(e) no lock manager, or the lock held by another tab (a download or an import): nothing is read', async () => {
    const opfs = fakeOpfs();
    const none = rig(createLocalPortal({ root: opfs.root, locks: null }));
    await none.c.setLook(LOOK, OWNER, { useLocal: true });
    none.assertI1();
    expect(none.final()).toEqual(HOSTED_ONLY);
    const lk = fakeLocks(true);
    const held = rig(createLocalPortal({ root: opfs.root, locks: lk.locks }));
    await held.c.setLook(LOOK, OWNER, { useLocal: true });
    held.assertI1();
    expect(held.final()).toEqual(HOSTED_ONLY);
    expect(lk.requests).toEqual([{ name: DATS_LOCK_NAME, mode: 'shared', ifAvailable: true }]);
    expect(opfs.stats.getFiles + opfs.stats.reads).toBe(0);
  });

  const badStates: Array<[string, OpfsOptions]> = [
    ['no state.json (fresh browser, cleared storage)', { state: null }],
    ['state.json not valid', { state: '{"v":1' }],
    ['portal.dat still downloading', { state: serializeDatState({ ...emptyState(), files: { portal: portalRecord({ complete: false, sha256: null, source: 'mega', resume: { kind: 'mega', dataStart: null, compressedSize: 10, rangeSize: 5, rangesDone: [] } }) } }) }],
    ['portal.dat failed its check (error recorded)', { state: serializeDatState({ ...emptyState(), files: { portal: portalRecord({ complete: false, sha256: null, error: 'hash mismatch' }) } }) }],
    ['no portal record (only another file)', { state: serializeDatState({ ...emptyState(), files: {} }) }],
    ['portal.dat missing on disk', { dat: null }],
  ];
  for (const [name, o] of badStates) {
    it(`(f) ${name}`, async () => {
      const opfs = fakeOpfs(o);
      const r = rig(createLocalPortal({ root: opfs.root, locks: fakeLocks().locks }));
      await r.c.setLook(LOOK, OWNER, { useLocal: true });
      r.assertI1();
      expect(r.final()).toEqual(HOSTED_ONLY);
      expect(opfs.stats.reads).toBe(0);
    });
  }

  it('(g) portal.dat on disk is not the size state.json recorded: nothing is read from it', async () => {
    const opfs = fakeOpfs({ dat: DAT.subarray(0, DAT.length - BS) });
    const r = rig(createLocalPortal({ root: opfs.root, locks: fakeLocks().locks }));
    await r.c.setLook(LOOK, OWNER, { useLocal: true });
    r.assertI1();
    expect(r.final()).toEqual(HOSTED_ONLY);
    expect(opfs.stats.reads).toBe(0);
  });
});

// -------------------------------------------------------------------------
describe('createLocalPortal on its own', () => {
  it('never rejects: every failure resolves to fewer roots', async () => {
    const cases: LocalPortalLike[] = [
      createLocalPortal({ root: fakeOpfs({ failAfterReads: 0 }).root, locks: fakeLocks().locks }),
      createLocalPortal({ root: { getDirectoryHandle: async () => { throw new Error('opfs gone'); }, getFileHandle: async () => { throw new Error('x'); } }, locks: fakeLocks().locks }),
      createLocalPortal({ root: fakeOpfs().root, locks: { request: async () => { throw new Error('locks broken'); } } }),
      createLocalPortal({ root: fakeOpfs({ dat: bytes(DAT.length, 9) }).root, locks: fakeLocks().locks }), // not a DAT
    ];
    for (const l of cases) expect([...await l.ensureRoots([L1, L2])]).toEqual([]);
  });

  it('a root the DAT does not hold is not reported, and 0 is never asked for', async () => {
    const opfs = fakeOpfs();
    const local = createLocalPortal({ root: opfs.root, locks: fakeLocks().locks });
    expect([...await local.ensureRoots([0, 0x04000999, L2])]).toEqual([L2]);
    expect([...await local.ensureRoots([0])]).toEqual([]);
  });

  it('calls run one at a time (one lock hold each), and a different file on disk drops what the old one supplied', async () => {
    const opfs = fakeOpfs();
    const lk = fakeLocks();
    let maxHeld = 0;
    const locks: LocalPortalLocks = { request: (n, o, cb) => lk.locks.request(n, o, async (l) => { maxHeld = Math.max(maxHeld, lk.holding()); return cb(l); }) };
    const local = createLocalPortal({ root: opfs.root, locks });
    const [a, b] = await Promise.all([local.ensureRoots([L1]), local.ensureRoots([L3])]);
    expect([...a, ...b]).toEqual([L1, L3]);
    expect(maxHeld).toBe(1);
    expect(lk.requests.length).toBe(2);
    expect(opfs.stats.getFiles).toBe(2); // a fresh File per call
    expect(local.has(L1) && local.has(L3)).toBe(true);
  });

  it('a different file on disk (the player picked other files: another sha256) drops what the old one supplied', async () => {
    let at = fakeOpfs();
    const root: LocalPortalDir = { getDirectoryHandle: (n, o) => at.root.getDirectoryHandle(n, o), getFileHandle: (n, o) => at.root.getFileHandle(n, o) };
    const local = createLocalPortal({ root, locks: fakeLocks().locks });
    await local.ensureRoots([L1, L3]);
    expect(local.has(L1) && local.has(L3)).toBe(true);
    at = fakeOpfs({ state: serializeDatState({ ...emptyState(), files: { portal: portalRecord({ sha256: 'd'.repeat(64) }) } }) });
    expect([...await local.ensureRoots([L2])]).toEqual([L2]);
    expect([local.has(L1), local.has(L2), local.has(L3)]).toEqual([false, true, false]);
    // The same file again keeps what it holds.
    expect([...await local.ensureRoots([L1])]).toEqual([L1]);
    expect(local.has(L2)).toBe(true);
  });

  // A paletted texture naming its palette: the closure walk reads both.
  const PAL = 0x04000301, T1 = 0x06000201, T2 = 0x06000202;
  const texture = (id: number, n: number): Uint8Array => {
    const b = new Uint8Array(28 + n);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, id, true); dv.setInt32(8, n, true); dv.setInt32(12, 1, true); dv.setUint32(16, 41, true); dv.setInt32(20, n, true); // PFID_P8, n x 1
    dv.setUint32(24 + n, PAL, true);
    return b;
  };
  const TEX_FILES = new Map<number, Uint8Array>([[PAL, bytes(2048, 21)], [T1, texture(T1, 300)], [T2, texture(T2, 200)]]);
  const size = (id: number) => TEX_FILES.get(id)!.length;

  it('a file an earlier look read and a newer look also uses survives trimming the earlier look', async () => {
    const local = createLocalPortal({ root: fakeOpfs({ files: TEX_FILES }).root, locks: fakeLocks().locks, capBytes: size(PAL) + size(T1) - 1 });
    expect([...await local.ensureRoots([T1])]).toEqual([T1]);
    expect(local.has(PAL)).toBe(true); // walked through the texture
    expect([...await local.ensureRoots([T2])]).toEqual([T2]);
    expect([local.has(T1), local.has(PAL), local.has(T2)]).toEqual([false, true, true]);
  });

  it('two roots sharing an unread child count its bytes once', async () => {
    const total = size(PAL) + size(T1) + size(T2);
    const local = createLocalPortal({ root: fakeOpfs({ files: TEX_FILES }).root, locks: fakeLocks().locks, capBytes: total });
    expect([...await local.ensureRoots([T1, T2])].sort()).toEqual([T1, T2].sort());
    await local.ensureRoots([T1]); // a newer look over held files: at the cap, nothing may go
    expect([local.has(PAL), local.has(T1), local.has(T2)]).toEqual([true, true, true]);
  });

  it('a caller that gives up while its call is queued: that call never takes the lock or reads', async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    const opfs = fakeOpfs({ gate });
    const lk = fakeLocks();
    const local = createLocalPortal({ root: opfs.root, locks: lk.locks });
    const first = local.ensureRoots([L1]);
    const ac = new AbortController();
    const second = local.ensureRoots([L3], { signal: ac.signal });
    await flush();
    ac.abort();
    open();
    expect([...await first]).toEqual([L1]);
    expect([...await second]).toEqual([]);
    expect(lk.requests.length).toBe(1);
    expect(local.has(L3)).toBe(false);
    const gone = new AbortController();
    gone.abort();
    expect([...await local.ensureRoots([L3], { signal: gone.signal })]).toEqual([]);
    expect(lk.requests.length).toBe(1);
  });

  it('a caller that gives up between the lock request and its grant: not even state.json is read', async () => {
    const opfs = fakeOpfs();
    const ac = new AbortController();
    const locks: LocalPortalLocks = { request: async (_n, _o, cb) => { ac.abort(); return cb({}); } };
    const local = createLocalPortal({ root: opfs.root, locks });
    expect([...await local.ensureRoots([L1], { signal: ac.signal })]).toEqual([]);
    expect(opfs.stats.stateReads + opfs.stats.getFiles + opfs.stats.reads).toBe(0);
  });

  it('files no longer vouched for (record not complete, or another size on disk): what they supplied is dropped', async () => {
    let at = fakeOpfs();
    const root: LocalPortalDir = { getDirectoryHandle: (n, o) => at.root.getDirectoryHandle(n, o), getFileHandle: (n, o) => at.root.getFileHandle(n, o) };
    const local = createLocalPortal({ root, locks: fakeLocks().locks });
    await local.ensureRoots([L1]);
    expect(local.has(L1)).toBe(true);
    at = fakeOpfs({ state: serializeDatState({ ...emptyState(), files: { portal: portalRecord({ complete: false, sha256: null }) } }) });
    expect([...await local.ensureRoots([L2])]).toEqual([]);
    expect(local.has(L1)).toBe(false);
    at = fakeOpfs();
    await local.ensureRoots([L1]);
    at = fakeOpfs({ dat: DAT.subarray(0, DAT.length - BS) });
    expect([...await local.ensureRoots([L2])]).toEqual([]);
    expect(local.has(L1)).toBe(false);
  });

  it('the overlay cap drops the oldest look\'s files first, never the newest', async () => {
    const local = createLocalPortal({ root: fakeOpfs().root, locks: fakeLocks().locks, capBytes: 2500 });
    await local.ensureRoots([L1]); // 700
    await local.ensureRoots([L2]); // 130
    await local.ensureRoots([L3]); // 2000: over the cap, L1's look goes first
    expect([local.has(L1), local.has(L2), local.has(L3)]).toEqual([false, true, true]);
    const big = createLocalPortal({ root: fakeOpfs().root, locks: fakeLocks().locks, capBytes: 10 });
    expect([...await big.ensureRoots([L3])]).toEqual([L3]); // a single look over the cap is still drawn
  });
});
