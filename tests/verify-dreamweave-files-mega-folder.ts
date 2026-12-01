/**
 * DreamWeave game files, step 4 (Mode B): the MEGA download writing its finished files into a folder the player chose
 * (files/outputTarget.ts, files/megaDownload.ts), against the synthetic archive and a fake writable folder.
 *
 * - Success: every file and the sidecar are in the folder, the folder is bound (mode 'dreamweave'), and OPFS holds no
 *   game file and no state.json record for them; peak OPFS use is the spools only.
 * - A SHA-256 mismatch never commits the file (nothing under its name); a cancel mid-file leaves nothing either.
 * - A cancelled folder download resumes from the OPFS spools; a file the sidecar vouches for is not downloaded again.
 * - Missing or revoked write permission is a typed error (errorCode 'folder-permission'), and nothing is lost.
 * - A browser copy already in OPFS is refused (errorCode 'folder-has-browser-copy'), untouched.
 * - The sidecar carries an inProgress heartbeat while the run lasts; folderDownloadInProgress reads it (stale after 60 s).
 * - GameFilesClient posts the target (and its handle) to the worker as is.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MegaDownload, type MegaDownloadDeps } from '../packages/renderer/src/dreamweave/files/megaDownload.js';
import { OPFS_DATS_DIR, OPFS_WORK_DIR, STATE_FILE_NAME, STORAGE_MARGIN_BYTES, spoolNameFor } from '../packages/renderer/src/dreamweave/files/pins.js';
import { parseDatState, type DatStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';
import {
  SIDECAR_FILE_NAME, SIDECAR_STALE_MS, parseFolderSidecar, serializeFolderSidecar,
  type FolderBindingV1, type FolderSidecarV1,
} from '../packages/renderer/src/dreamweave/files/folderBinding.js';
import { SESSION_OWNER, folderDownloadInProgress, type FolderTargetHandle } from '../packages/renderer/src/dreamweave/files/outputTarget.js';
import { sampleFingerprint } from '../packages/renderer/src/dreamweave/files/sampleFingerprint.js';
import { GameFilesClient, type WorkerLike } from '../packages/renderer/src/dreamweave/files/GameFilesClient.js';
import type { ToWorker } from '../packages/renderer/src/dreamweave/files/protocol.js';
import { MemoryStore, fakeMega, sha256Hex, syntheticArchive, syntheticDat, type FakeMega, type SyntheticArchive } from './_harness/dreamweave-files-fixtures.js';

afterEach(() => { vi.useRealTimers(); });

const RANGE = 64 * 1024;
const BATCH = 256 * 1024;
const dat = (name: string) => [...OPFS_DATS_DIR, name].join('/');
const work = (name: string) => [...OPFS_WORK_DIR, name].join('/');
const NAMES = { local: 'client_local_English.dat', cell: 'client_cell_1.dat', portal: 'client_portal.dat' } as const;
const domErr = (name: string, msg = name) => new DOMException(msg, name);

// -- a fake writable folder (a FileSystemDirectoryHandle with createWritable's swap-file semantics) --
interface FolderEntry { bytes: Uint8Array; lastModified: number }
interface FolderHooks {
  /** After a createWritable write of `name` landed in its swap (total = swap bytes so far). */
  onWrite?(name: string, total: number): void;
  /** An error to throw from this write of `name` (nothing written). */
  failWrite?(name: string): Error | null;
  /** An error to throw from close() of `name` (nothing committed; the swap is still open for abort). */
  failClose?(name: string): Error | null;
  /** An error to throw from getFile() of `name`. */
  failGetFile?(name: string): Error | null;
  /** An error to throw from reading a slice of `name` (the file opens, its bytes do not read). */
  failRead?(name: string): Error | null;
}

function fakeFolder(init: Record<string, FolderEntry> = {}) {
  const entries = new Map<string, FolderEntry>(Object.entries(init));
  const log = { committed: [] as string[], aborted: [] as string[], removed: [] as string[], sidecars: [] as FolderSidecarV1[], writes: 0 };
  const ctl = { permission: 'granted' as 'granted' | 'prompt' | 'denied', hooks: {} as FolderHooks, openSwaps: 0 };
  let clock = 1_700_000_000_000;
  const fileOf = (name: string) => {
    const e = entries.get(name);
    if (!e) throw domErr('NotFoundError', `${name} not found`);
    const bytes = e.bytes;
    return {
      size: bytes.length, lastModified: e.lastModified,
      slice: (s: number, end: number) => ({
        arrayBuffer: async () => {
          const injected = ctl.hooks.failRead?.(name);
          if (injected) throw injected;
          return bytes.slice(s, end).buffer as ArrayBuffer;
        },
      }),
      arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer,
    };
  };
  const handle: FolderTargetHandle = {
    kind: 'directory',
    name: 'DreamWeave Files',
    queryPermission: async () => ctl.permission,
    async getFileHandle(name: string, o?: { create?: boolean }) {
      if (!entries.has(name)) {
        if (!o?.create) throw domErr('NotFoundError', `${name} not found`);
        if (ctl.permission !== 'granted') throw domErr('NotAllowedError');
        entries.set(name, { bytes: new Uint8Array(0), lastModified: clock++ });
      }
      return {
        getFile: async () => {
          const injected = ctl.hooks.failGetFile?.(name);
          if (injected) throw injected;
          return fileOf(name);
        },
        async createWritable() {
          if (ctl.permission !== 'granted') throw domErr('NotAllowedError');
          const parts: Uint8Array[] = [];
          let total = 0;
          let done = false;
          ctl.openSwaps++;
          const finish = () => { if (!done) { done = true; ctl.openSwaps--; } };
          return {
            async write(data: BufferSource | Blob) {
              if (done) throw new TypeError('closed');
              if (ctl.permission !== 'granted') throw domErr('NotAllowedError');
              const injected = ctl.hooks.failWrite?.(name);
              if (injected) throw injected;
              const b = new Uint8Array(data as Uint8Array).slice();
              parts.push(b);
              total += b.length;
              log.writes++;
              ctl.hooks.onWrite?.(name, total);
            },
            async close() {
              if (done) throw new TypeError('closed');
              if (ctl.permission !== 'granted') throw domErr('NotAllowedError');
              const injected = ctl.hooks.failClose?.(name);
              if (injected) throw injected;
              finish();
              const out = new Uint8Array(total);
              let p = 0;
              for (const x of parts) { out.set(x, p); p += x.length; }
              entries.set(name, { bytes: out, lastModified: clock++ });
              log.committed.push(name);
              if (name === SIDECAR_FILE_NAME) {
                const parsed = parseFolderSidecar(new TextDecoder().decode(out), sidecarPins);
                if (parsed.ok) log.sidecars.push(parsed.sidecar);
              }
            },
            async abort() { finish(); log.aborted.push(name); },
          };
        },
      };
    },
    async removeEntry(name: string) {
      if (ctl.permission !== 'granted') throw domErr('NotAllowedError');
      if (!entries.has(name)) throw domErr('NotFoundError');
      entries.delete(name);
      log.removed.push(name);
    },
  };
  return { handle, entries, log, ctl };
}

// The sidecar validates `pinned` against a pin table: the synthetic archive's, set per test.
let sidecarPins: SyntheticArchive['config']['pins'];

function deps(a: SyntheticArchive, store: MemoryStore, mega: FakeMega, extra: Partial<MegaDownloadDeps> = {}) {
  const bindings: FolderBindingV1[] = [];
  const d: MegaDownloadDeps = {
    store, fetch: mega.fetch, archive: a.config,
    resolveTarget: async () => ({ url: 'https://gfs.example.invalid/dl/test', size: a.cipher.length }),
    progressIntervalMs: 0, retryDelayMs: 1, folderWriteBatchBytes: BATCH,
    saveBinding: async (b) => { bindings.push(b); },
    ...extra,
  };
  return { d, bindings };
}

function setup(sizes?: Parameters<typeof syntheticArchive>[0]) {
  const a = syntheticArchive(sizes);
  sidecarPins = a.config.pins;
  return { a, store: new MemoryStore(), folder: fakeFolder() };
}

const folderTarget = (f: ReturnType<typeof fakeFolder>) => ({ kind: 'folder' as const, handle: f.handle });
const stateOf = (store: MemoryStore, a: SyntheticArchive, pins = a.config.pins): DatStateV1 | null => {
  const b = store.get(dat(STATE_FILE_NAME));
  if (!b) return null;
  const p = parseDatState(new TextDecoder().decode(b), pins);
  return p.ok ? p.state : null;
};
const lastSidecar = (f: ReturnType<typeof fakeFolder>): FolderSidecarV1 => {
  const p = parseFolderSidecar(new TextDecoder().decode(f.entries.get(SIDECAR_FILE_NAME)!.bytes), sidecarPins);
  if (!p.ok) throw new Error(p.error);
  return p.sidecar;
};
const opfsDatKeys = (store: MemoryStore) => [...store.files.keys()].filter((k) => k.startsWith(OPFS_DATS_DIR.join('/') + '/'));
const totalCompressed = (a: SyntheticArchive) => a.config.entries.reduce((n, e) => n + e.compressedSize, 0);
const datNames = (f: ReturnType<typeof fakeFolder>) => [...f.entries.keys()].filter((k) => k.endsWith('.dat')).sort();

describe('MegaDownload into a folder: success', () => {
  it('writes the files and the sidecar into the folder, binds it, and keeps no game file in OPFS', async () => {
    const { a, store, folder } = setup();
    const { d, bindings } = deps(a, store, fakeMega(a.cipher));
    // Peak OPFS use, sampled after every OPFS write and state save.
    let peak = 0;
    const openedInDats: string[] = [];
    store.hooks = {
      afterWrite: (k) => { peak = Math.max(peak, store.usedBytes()); if (k.startsWith(OPFS_DATS_DIR.join('/') + '/')) openedInDats.push(k); },
      beforeWriteText: () => { peak = Math.max(peak, store.usedBytes()); },
    };
    const r = await new MegaDownload(d, { consent: true, rangeSize: RANGE, concurrency: 6, target: folderTarget(folder) }).run(new AbortController().signal, true);
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.status).toBe('complete');

    // The folder holds the three verified files, each committed exactly once, and nothing is left half done.
    for (const role of ['local', 'cell', 'portal'] as const) expect(sha256Hex(folder.entries.get(NAMES[role])!.bytes)).toBe(sha256Hex(a.dats[role]));
    expect(datNames(folder)).toEqual([NAMES.cell, NAMES.local, NAMES.portal].sort());
    expect(folder.log.committed.filter((n) => n.endsWith('.dat')).sort()).toEqual([NAMES.cell, NAMES.local, NAMES.portal].sort());
    expect(folder.log.aborted).toEqual([]);
    expect(folder.ctl.openSwaps).toBe(0);
    // Batched: a multi-MiB file is several writes (BATCH), not one per inflate chunk.
    expect(folder.log.writes).toBeGreaterThan(3);

    // The sidecar: full sha256, size, lastModified and sample of each file as committed; no inProgress marker left.
    const side = lastSidecar(folder);
    expect(side.inProgress).toBeUndefined();
    for (const role of ['local', 'cell', 'portal'] as const) {
      const e = folder.entries.get(NAMES[role])!;
      expect(side.files[role]).toEqual({
        name: NAMES[role], size: e.bytes.length, lastModified: e.lastModified, sha256: a.config.pins[role]!.sha256,
        sample: await sampleFingerprint({ size: e.bytes.length, slice: (s, x) => ({ arrayBuffer: async () => e.bytes.slice(s, x).buffer as ArrayBuffer }) }),
        pinned: true,
      });
    }

    // Bound for boot, with tier-i records that equal the folder files (sample pins: none match the synthetic files).
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({ v: 1, mode: 'dreamweave' });
    expect(bindings[0].handle).toBe(folder.handle);
    for (const role of ['local', 'cell', 'portal'] as const) {
      expect(bindings[0].files[role]).toEqual({ size: side.files[role]!.size, lastModified: side.files[role]!.lastModified, sample: side.files[role]!.sample, pinned: false });
    }

    // OPFS: no game file was ever opened in dats/v1, state.json has no record of them, and every spool is gone.
    expect(openedInDats).toEqual([]);
    expect(opfsDatKeys(store)).toEqual([dat(STATE_FILE_NAME)]);
    expect(stateOf(store, a)!.files).toEqual({});
    for (const e of a.config.entries) expect(store.get(work(spoolNameFor(e.name)))).toBeUndefined();
    expect(store.open_.size).toBe(0);
    // Peak OPFS = the spools (all compressed bytes at most) plus state.json and its journal; never an inflated file.
    expect(peak).toBeLessThanOrEqual(totalCompressed(a) + 16 * 1024);
  });

  it('control: the same archive into OPFS peaks well above the folder run (the peak assertion can fail)', async () => {
    const { a, store } = setup();
    let peak = 0;
    store.hooks = { afterWrite: () => { peak = Math.max(peak, store.usedBytes()); } };
    const r = await new MegaDownload(deps(a, store, fakeMega(a.cipher)).d, { consent: true, rangeSize: RANGE, concurrency: 6 }).run(new AbortController().signal);
    expect(r.ok).toBe(true);
    expect(peak).toBeGreaterThan(totalCompressed(a) + 16 * 1024);
  });

  it('a second start finds every file through the sidecar: no network, binds again', async () => {
    const { a, store, folder } = setup();
    await new MegaDownload(deps(a, store, fakeMega(a.cipher)).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    const mega2 = fakeMega(a.cipher);
    const { d, bindings } = deps(a, store, mega2);
    const r = await new MegaDownload(d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.ok).toBe(true);
    expect(mega2.requests).toEqual([]);
    expect(r.perFile.map((f) => f.phase)).toEqual(['skipped', 'skipped', 'skipped']);
    expect(bindings).toHaveLength(1);
  });

  it('a vouched file only touched since (same bytes, new lastModified) is re-adopted by its hash, with no network', async () => {
    const { a, store, folder } = setup();
    await new MegaDownload(deps(a, store, fakeMega(a.cipher)).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    const cell = folder.entries.get(NAMES.cell)!;
    folder.entries.set(NAMES.cell, { bytes: cell.bytes, lastModified: cell.lastModified + 1 }); // touched by another program
    const mega2 = fakeMega(a.cipher);
    const r = await new MegaDownload(deps(a, store, mega2).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.ok).toBe(true);
    expect(mega2.requests).toEqual([]);
    expect(lastSidecar(folder).files.cell!.lastModified).toBe(cell.lastModified + 1);
  });

  it('a vouched file whose bytes changed since is refused, and downloaded again only with overwrite', async () => {
    const { a, store, folder } = setup();
    await new MegaDownload(deps(a, store, fakeMega(a.cipher)).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    const cell = folder.entries.get(NAMES.cell)!;
    const edited = cell.bytes.slice();
    edited[1000] ^= 0xff;
    folder.entries.set(NAMES.cell, { bytes: edited, lastModified: cell.lastModified + 1 }); // changed by another program
    // Not vouched for any more, so never replaced silently ...
    const refused = await new MegaDownload(deps(a, store, fakeMega(a.cipher)).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(refused.errorCode).toBe('folder-has-game-files');
    expect(folder.entries.get(NAMES.cell)!.bytes).toEqual(edited);
    // ... only with overwrite.
    const mega2 = fakeMega(a.cipher);
    const r = await new MegaDownload(deps(a, store, mega2).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder), overwrite: true }).run(new AbortController().signal);
    expect(r.ok).toBe(true);
    expect(r.perFile.find((f) => f.role === 'cell')!.phase).toBe('done');
    expect(r.perFile.filter((f) => f.phase === 'skipped').map((f) => f.role).sort()).toEqual(['local', 'portal']);
    expect(sha256Hex(folder.entries.get(NAMES.cell)!.bytes)).toBe(sha256Hex(a.dats.cell));
    expect(lastSidecar(folder).files.cell!.lastModified).toBe(folder.entries.get(NAMES.cell)!.lastModified);
  });

  it('with overwrite: true, replaces a stray file of the same name that the sidecar does not vouch for', async () => {
    const { a, store } = setup();
    const folder = fakeFolder({ [NAMES.local]: { bytes: new Uint8Array([1, 2, 3]), lastModified: 5 } });
    const r = await new MegaDownload(deps(a, store, fakeMega(a.cipher)).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder), overwrite: true }).run(new AbortController().signal);
    expect(r.ok).toBe(true);
    expect(sha256Hex(folder.entries.get(NAMES.local)!.bytes)).toBe(sha256Hex(a.dats.local));
  });

  it('without overwrite, a game file the sidecar does not vouch for is refused before any network, and left untouched', async () => {
    const { a, store } = setup();
    const stray = new Uint8Array([9, 8, 7, 6]);
    const folder = fakeFolder({ [NAMES.portal]: { bytes: stray, lastModified: 5 }, [NAMES.local]: { bytes: new Uint8Array(0), lastModified: 6 } });
    const mega = fakeMega(a.cipher);
    const { d, bindings } = deps(a, store, mega);
    const r = await new MegaDownload(d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe('folder-has-game-files');
    // Names the non-empty file only (an empty one is never the player's data).
    expect(r.error).toMatch(/already has client_portal\.dat,/);
    expect(r.error).not.toMatch(/client_local_English/);
    expect(mega.requests).toEqual([]);
    expect(folder.entries.get(NAMES.portal)).toEqual({ bytes: stray, lastModified: 5 });
    expect(folder.log.committed).toEqual([]);
    expect(bindings).toEqual([]);
  });
});

describe('MegaDownload into a folder: failures leave nothing half done', () => {
  it('a SHA-256 mismatch never commits the file: nothing under its name, spool deleted, no binding', async () => {
    const { a, store, folder } = setup();
    const pins = { ...a.config.pins, cell: { ...a.config.pins.cell!, sha256: '0'.repeat(64) } };
    sidecarPins = pins;
    const { d, bindings } = deps(a, store, fakeMega(a.cipher), { archive: { ...a.config, pins } });
    const r = await new MegaDownload(d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/client_cell_1\.dat .*does not match the expected file/);
    expect(r.errorCode).toBeUndefined();
    expect(folder.entries.has(NAMES.cell)).toBe(false);
    expect(folder.log.committed).not.toContain(NAMES.cell);
    expect(folder.log.aborted).toContain(NAMES.cell);
    expect(store.get(work(spoolNameFor(NAMES.cell)))).toBeUndefined();
    expect(bindings).toEqual([]);
    // local verified first and stays, recorded in the sidecar (not in OPFS); the run's marker is cleared.
    expect(sha256Hex(folder.entries.get(NAMES.local)!.bytes)).toBe(sha256Hex(a.dats.local));
    const side = lastSidecar(folder);
    expect(Object.keys(side.files)).toEqual(['local']);
    expect(side.inProgress).toBeUndefined();
    expect(stateOf(store, a, pins)!.files.local).toBeUndefined();
    expect(stateOf(store, a, pins)!.files.cell).toMatchObject({ complete: false, pinned: false, resume: null });
    expect(opfsDatKeys(store)).toEqual([dat(STATE_FILE_NAME)]);
  });

  it('a cancel while a file streams into the folder leaves no file under its name, then resumes from the spools', async () => {
    const { a, store, folder } = setup();
    const kill = new AbortController();
    // Stop once portal has bytes in its swap (several BATCH writes into a 2.6 MB file).
    folder.ctl.hooks = { onWrite: (name, total) => { if (name === NAMES.portal && total >= BATCH * 2) kill.abort(); } };
    const mega1 = fakeMega(a.cipher);
    const r1 = await new MegaDownload(deps(a, store, mega1).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(kill.signal);
    expect(r1.status).toBe('cancelled');
    expect(folder.log.aborted).toContain(NAMES.portal);
    expect(folder.entries.has(NAMES.portal)).toBe(false);
    expect(folder.ctl.openSwaps).toBe(0);
    expect(lastSidecar(folder).inProgress).toBeUndefined();
    // portal's spool and resume record are kept in OPFS.
    expect(store.get(work(spoolNameFor(NAMES.portal)))!.length).toBeGreaterThan(0);
    expect(stateOf(store, a)!.files.portal!.resume!.rangesDone.length).toBeGreaterThan(0);

    // Resume: no header probe again, and at most the unfetched part of the archive.
    folder.ctl.hooks = {};
    const mega2 = fakeMega(a.cipher);
    const { d, bindings } = deps(a, store, mega2);
    const r2 = await new MegaDownload(d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r2.error).toBeUndefined();
    expect(r2.ok).toBe(true);
    for (const role of ['local', 'cell', 'portal'] as const) expect(sha256Hex(folder.entries.get(NAMES[role])!.bytes)).toBe(sha256Hex(a.dats[role]));
    expect(mega2.requests.filter((q) => a.config.entries.some((e) => e.localOffset === q.start))).toEqual([]);
    expect(mega2.served).toBeLessThan(totalCompressed(a) - mega1.served + 6 * RANGE + 1);
    expect(r2.perFile.find((f) => f.role === 'local')!.phase).toBe('skipped');
    expect(bindings).toHaveLength(1);
    expect(stateOf(store, a)!.files).toEqual({});
  });

  it('a close() that throws commits nothing and removes the entry the sink created', async () => {
    const { a, store, folder } = setup();
    folder.ctl.hooks = { failClose: (name) => (name === NAMES.cell ? domErr('QuotaExceededError') : null) };
    const r = await new MegaDownload(deps(a, store, fakeMega(a.cipher)).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Ran out of storage space while writing client_cell_1\.dat/);
    expect(folder.entries.has(NAMES.cell)).toBe(false);
    expect(folder.log.aborted).toContain(NAMES.cell);
    expect(folder.ctl.openSwaps).toBe(0);
    expect(store.get(work(spoolNameFor(NAMES.cell)))!.length).toBeGreaterThan(0);
  });

  for (const how of ['cancel', 'mismatch'] as const) {
    it(`with overwrite, a ${how} mid-file keeps the player's original file: same bytes, same lastModified, nothing removed`, async () => {
      const { a, store } = setup();
      const original = new Uint8Array([4, 4, 4, 4, 4]);
      const folder = fakeFolder({ [NAMES.cell]: { bytes: original, lastModified: 42 } });
      const kill = new AbortController();
      let archive = a.config;
      if (how === 'cancel') folder.ctl.hooks = { onWrite: (name, total) => { if (name === NAMES.cell && total >= BATCH) kill.abort(); } };
      else { archive = { ...a.config, pins: { ...a.config.pins, cell: { ...a.config.pins.cell!, sha256: '0'.repeat(64) } } }; sidecarPins = archive.pins; }
      const r = await new MegaDownload(deps(a, store, fakeMega(a.cipher), { archive }).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder), overwrite: true }).run(kill.signal);
      expect(r.ok).toBe(false);
      expect(r.status).toBe(how === 'cancel' ? 'cancelled' : 'error');
      expect(folder.log.aborted).toContain(NAMES.cell);
      expect(folder.entries.get(NAMES.cell)).toEqual({ bytes: original, lastModified: 42 });
      expect(folder.log.removed).toEqual([]);
    });
  }

  it('a file that cannot be read back after its commit is a typed folder-io error naming the folder; the spool is kept', async () => {
    const { a, store, folder } = setup();
    folder.ctl.hooks = { failGetFile: (name) => (name === NAMES.local && folder.log.committed.includes(NAMES.local) ? domErr('NotReadableError', 'locked') : null) };
    const r = await new MegaDownload(deps(a, store, fakeMega(a.cipher)).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe('folder-io');
    expect(r.error).toMatch(/client_local_English\.dat in the folder "DreamWeave Files" could not be read \(NotReadableError/);
    expect(store.get(work(spoolNameFor(NAMES.local)))!.length).toBeGreaterThan(0);
    expect(stateOf(store, a)!.files.local!.complete).toBe(false);
  });

  it('a sidecar write after a file commits that fails (disk full) names the sidecar, not the game file; the spool is kept', async () => {
    const { a, store, folder } = setup();
    folder.ctl.hooks = { failWrite: (name) => (name === SIDECAR_FILE_NAME && folder.log.committed.includes(NAMES.local) ? domErr('QuotaExceededError') : null) };
    const r = await new MegaDownload(deps(a, store, fakeMega(a.cipher)).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^Ran out of storage space while writing dreamweave-files\.json/);
    expect(store.get(work(spoolNameFor(NAMES.local)))!.length).toBeGreaterThan(0);
  });

  it('a sidecar write that failed after the last commit: the next start adopts that verified file by its hash, no network', async () => {
    const { a, store, folder } = setup();
    // The reviewer's probe, on the LAST file so every other file is done too: the file commits, its sidecar entry does not.
    folder.ctl.hooks = { failWrite: (name) => (name === SIDECAR_FILE_NAME && folder.log.committed.includes(NAMES.portal) ? domErr('QuotaExceededError') : null) };
    const r1 = await new MegaDownload(deps(a, store, fakeMega(a.cipher)).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r1.ok).toBe(false);
    expect(r1.error).toMatch(/dreamweave-files\.json/);
    expect(sha256Hex(folder.entries.get(NAMES.portal)!.bytes)).toBe(sha256Hex(a.dats.portal));
    expect(lastSidecar(folder).files.portal).toBeUndefined();
    folder.ctl.hooks = {};
    const mega2 = fakeMega(a.cipher);
    const { d, bindings } = deps(a, store, mega2);
    const r2 = await new MegaDownload(d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r2.error).toBeUndefined();
    expect(r2.ok).toBe(true);
    expect(mega2.requests).toEqual([]);
    const side = lastSidecar(folder);
    expect(side.files.portal).toMatchObject({ name: NAMES.portal, size: a.dats.portal.length, sha256: a.config.pins.portal!.sha256, pinned: true, lastModified: folder.entries.get(NAMES.portal)!.lastModified });
    expect(bindings).toHaveLength(1);
    expect(stateOf(store, a)!.files).toEqual({});
    expect(store.get(work(spoolNameFor(NAMES.portal)))).toBeUndefined();
  });

  it('adoption records the file that was hashed: a swap after the first read is not vouched for', async () => {
    const { a, store } = setup();
    const folder = fakeFolder({ [NAMES.portal]: { bytes: a.dats.portal, lastModified: 100 } });
    const swapped = syntheticDat('portal', a.dats.portal.length, 999);
    let swappedIn = false;
    // The swap lands after the hash has opened its snapshot and read the first slice.
    folder.ctl.hooks = { failRead: (name) => { if (name === NAMES.portal && !swappedIn) { swappedIn = true; folder.entries.set(NAMES.portal, { bytes: swapped, lastModified: 200 }); } return null; } };
    const { d, bindings } = deps(a, store, fakeMega(a.cipher));
    const r = await new MegaDownload(d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.ok).toBe(true);
    expect(swappedIn).toBe(true);
    const expectedSample = await sampleFingerprint({ size: a.dats.portal.length, slice: (x, y) => ({ arrayBuffer: async () => a.dats.portal.slice(x, y).buffer as ArrayBuffer }) });
    expect(lastSidecar(folder).files.portal).toMatchObject({ lastModified: 100, sample: expectedSample });
    expect(bindings[0].files.portal).toMatchObject({ lastModified: 100, sample: expectedSample });
    // The next check sees the swapped file (lastModified 200, other bytes): not vouched, and refused as the player's.
    folder.ctl.hooks = {};
    const mega2 = fakeMega(a.cipher);
    const r2 = await new MegaDownload(deps(a, store, mega2).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r2.errorCode).toBe('folder-has-game-files');
    expect(mega2.requests).toEqual([]);
  });

  it('a cancel while an adoption hash runs stops it after at most one more slice, cancelled, no network', async () => {
    // Portal over two 4 MiB slices, so there is a slice after the first to skip.
    const { a, store } = setup({ cell: 1_300_000, local: 300_000, portal: 9_000_000 });
    const folder = fakeFolder({ [NAMES.portal]: { bytes: a.dats.portal, lastModified: 100 } });
    const kill = new AbortController();
    let reads = 0;
    folder.ctl.hooks = { failRead: (name) => { if (name === NAMES.portal) { reads++; if (reads === 1) kill.abort(); } return null; } };
    const mega = fakeMega(a.cipher);
    const r = await new MegaDownload(deps(a, store, mega).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(kill.signal);
    expect(r.status).toBe('cancelled');
    expect(reads).toBeLessThanOrEqual(2);
    expect(mega.requests).toEqual([]);
    expect(folder.entries.has(SIDECAR_FILE_NAME)).toBe(false);
  });

  it('a read error while an adoption hash runs is a typed folder-io error naming the file and folder', async () => {
    const { a, store } = setup();
    const folder = fakeFolder({ [NAMES.portal]: { bytes: a.dats.portal, lastModified: 100 } });
    folder.ctl.hooks = { failRead: (name) => (name === NAMES.portal ? domErr('NotReadableError', 'locked') : null) };
    const mega = fakeMega(a.cipher);
    const r = await new MegaDownload(deps(a, store, mega).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.errorCode).toBe('folder-io');
    expect(r.error).toMatch(/client_portal\.dat in the folder "DreamWeave Files" could not be read \(NotReadableError: locked\)/);
    expect(mega.requests).toEqual([]);
    expect(folder.entries.get(NAMES.portal)!.lastModified).toBe(100);
  });

  it('control: an unvouched file of the pinned size but other bytes is still the player\'s file and is refused', async () => {
    const { a, store } = setup();
    const other = syntheticDat('portal', a.dats.portal.length, 999);
    expect(sha256Hex(other)).not.toBe(sha256Hex(a.dats.portal));
    const folder = fakeFolder({ [NAMES.portal]: { bytes: other, lastModified: 7 } });
    const mega = fakeMega(a.cipher);
    const r = await new MegaDownload(deps(a, store, mega).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.errorCode).toBe('folder-has-game-files');
    expect(r.error).toMatch(/client_portal\.dat/);
    expect(mega.requests).toEqual([]);
    expect(folder.entries.get(NAMES.portal)).toEqual({ bytes: other, lastModified: 7 });
    expect(folder.entries.has(SIDECAR_FILE_NAME)).toBe(false);
  });

  it('a folder (directory) named like a game file is folder-io with a rename-or-remove hint, not "close any program"', async () => {
    const { a, store } = setup();
    const folder = fakeFolder({ [NAMES.cell]: { bytes: new Uint8Array([1]), lastModified: 1 } });
    folder.ctl.hooks = { failGetFile: (name) => (name === NAMES.cell ? domErr('TypeMismatchError') : null) };
    const r = await new MegaDownload(deps(a, store, fakeMega(a.cipher)).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.errorCode).toBe('folder-io');
    expect(r.error).toMatch(/The folder "DreamWeave Files" has a folder named client_cell_1\.dat, where the game file goes\. Rename or remove it/);
    expect(r.error).not.toMatch(/Close any program/);
  });

  it('a game file that cannot be read during the pre-start check is a typed folder-io error, before any network', async () => {
    const { a, store } = setup();
    const folder = fakeFolder({ [NAMES.cell]: { bytes: new Uint8Array([1]), lastModified: 1 } });
    folder.ctl.hooks = { failGetFile: (name) => (name === NAMES.cell ? domErr('NotReadableError', 'in use') : null) };
    const mega = fakeMega(a.cipher);
    const r = await new MegaDownload(deps(a, store, mega).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder), overwrite: true }).run(new AbortController().signal);
    expect(r.errorCode).toBe('folder-io');
    expect(r.error).toMatch(/client_cell_1\.dat in the folder "DreamWeave Files" could not be read/);
    expect(mega.requests).toEqual([]);
  });

  it('a committed file whose bytes cannot be read back for its sample is a typed folder-io error', async () => {
    const { a, store, folder } = setup();
    folder.ctl.hooks = { failRead: (name) => (name === NAMES.local ? domErr('NotReadableError', 'locked by antivirus') : null) };
    const r = await new MegaDownload(deps(a, store, fakeMega(a.cipher)).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.errorCode).toBe('folder-io');
    expect(r.error).toMatch(/client_local_English\.dat in the folder "DreamWeave Files" could not be read \(NotReadableError: locked by antivirus\)/);
  });

  it('a sidecar write refused with an I/O error (not quota) names the folder', async () => {
    const { a, store, folder } = setup();
    folder.ctl.hooks = { failWrite: (name) => (name === SIDECAR_FILE_NAME ? domErr('NotReadableError') : null) };
    const r = await new MegaDownload(deps(a, store, fakeMega(a.cipher)).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Could not write dreamweave-files\.json to the folder "DreamWeave Files" \(NotReadableError\)/);
  });

  it('pause then resume finishes into the folder', async () => {
    const { a, store, folder } = setup();
    const mega = fakeMega(a.cipher, { chunk: 8192 });
    const dl = new MegaDownload(deps(a, store, mega).d, { consent: true, rangeSize: RANGE, concurrency: 2, target: folderTarget(folder) });
    const run = dl.run(new AbortController().signal);
    while (mega.served < 100_000) await new Promise((r) => setTimeout(r, 1));
    dl.pause();
    await new Promise((r) => setTimeout(r, 30));
    expect(dl.progress().status).toBe('paused');
    dl.resume();
    const r = await run;
    expect(r.ok).toBe(true);
    expect(datNames(folder)).toEqual([NAMES.cell, NAMES.local, NAMES.portal].sort());
  });

  it('a folder write that fails (disk full) keeps the spool and says the folder, not browser storage', async () => {
    const { a, store, folder } = setup();
    folder.ctl.hooks = { failWrite: (name) => (name === NAMES.cell ? domErr('QuotaExceededError') : null) };
    const r = await new MegaDownload(deps(a, store, fakeMega(a.cipher)).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Ran out of storage space while writing client_cell_1\.dat/);
    expect(folder.entries.has(NAMES.cell)).toBe(false);
    expect(store.get(work(spoolNameFor(NAMES.cell)))!.length).toBeGreaterThan(0);
    folder.ctl.hooks = {};
    const r2 = await new MegaDownload(deps(a, store, fakeMega(a.cipher)).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r2.ok).toBe(true);
  });
});

describe('MegaDownload into a folder: permission and conflicts', () => {
  for (const permission of ['prompt', 'denied'] as const) {
    it(`write permission '${permission}' is a typed error before anything is fetched or written`, async () => {
      const { a, store, folder } = setup();
      folder.ctl.permission = permission;
      const mega = fakeMega(a.cipher);
      const { d, bindings } = deps(a, store, mega);
      const r = await new MegaDownload(d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
      expect(r.ok).toBe(false);
      expect(r.status).toBe('error');
      expect(r.errorCode).toBe('folder-permission');
      expect(r.error).toMatch(/does not allow DreamWeave to write into the folder "DreamWeave Files"/);
      expect(mega.requests).toEqual([]);
      expect(folder.entries.size).toBe(0);
      expect(bindings).toEqual([]);
      // Checked before anything else: OPFS (state.json, spools) is not touched either.
      expect(store.files.size).toBe(0);
    });
  }

  it('permission taken back mid-download is the same typed error, keeps the spools, and a later start completes', async () => {
    const { a, store, folder } = setup();
    folder.ctl.hooks = { onWrite: (name) => { if (name === NAMES.cell) folder.ctl.permission = 'prompt'; } };
    const r = await new MegaDownload(deps(a, store, fakeMega(a.cipher)).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe('folder-permission');
    // Never a partial file: the swap is thrown away. The empty entry the sink created stays only because the browser
    // also refuses removeEntry without permission (a 0-byte file fails the boot check as invalid, never as data).
    expect(folder.log.committed).not.toContain(NAMES.cell);
    expect(folder.entries.get(NAMES.cell)?.bytes.length ?? 0).toBe(0);
    expect(store.get(work(spoolNameFor(NAMES.cell)))!.length).toBeGreaterThan(0);
    expect(stateOf(store, a)!.files.cell!.resume).not.toBeNull();
    folder.ctl.hooks = {};
    folder.ctl.permission = 'granted';
    const mega2 = fakeMega(a.cipher);
    const r2 = await new MegaDownload(deps(a, store, mega2).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r2.error).toBeUndefined();
    expect(r2.ok).toBe(true);
    expect(mega2.served).toBeLessThan(totalCompressed(a));
  });

  it('a finished browser copy in OPFS is refused with a typed error and left untouched', async () => {
    const { a, store, folder } = setup();
    await new MegaDownload(deps(a, store, fakeMega(a.cipher)).d, { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    const before = new Map([...store.files].map(([k, f]) => [k, sha256Hex(f.visible)]));
    const mega = fakeMega(a.cipher);
    const r = await new MegaDownload(deps(a, store, mega).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe('folder-has-browser-copy');
    expect(mega.requests).toEqual([]);
    expect(folder.entries.size).toBe(0);
    for (const [k, h] of before) if (!k.endsWith(STATE_FILE_NAME) && !k.endsWith('.json')) expect(sha256Hex(store.get(k)!)).toBe(h);
    expect(stateOf(store, a)!.files.portal).toMatchObject({ complete: true, pinned: true });
  });

  it('the storage precheck counts only the spools for a folder target (control: the OPFS target needs more)', async () => {
    const { a, store, folder } = setup();
    const inflated = a.dats.local.length + a.dats.cell.length + a.dats.portal.length;
    // Room for every spool (and the fixed safety margin), never for the inflated files as well.
    const estimate = async () => ({ quota: STORAGE_MARGIN_BYTES + totalCompressed(a) + inflated / 2, usage: 0 });
    const r = await new MegaDownload(deps(a, store, fakeMega(a.cipher), { estimate }).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    const opfs = await new MegaDownload(deps(a, new MemoryStore(), fakeMega(a.cipher), { estimate }).d, { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    expect(opfs.ok).toBe(false);
    expect(opfs.error).toMatch(/Not enough storage space/);
  });

  it('a browser copy of only some files is ignored: the folder run proceeds and leaves that copy and its record alone', async () => {
    const { a, store, folder } = setup();
    await new MegaDownload(deps(a, store, fakeMega(a.cipher)).d, { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    // Keep only local finished in OPFS.
    const st = stateOf(store, a)!;
    delete st.files.cell;
    delete st.files.portal;
    store.files.delete(dat(NAMES.cell));
    store.files.delete(dat(NAMES.portal));
    store.set(dat(STATE_FILE_NAME), new TextEncoder().encode(JSON.stringify(st)));
    store.files.delete(work('state.journal.json'));
    for (const k of [...store.files.keys()]) if (k.startsWith(OPFS_WORK_DIR.join('/') + '/')) store.files.delete(k);
    const localBefore = store.get(dat(NAMES.local))!.slice();
    const { d, bindings } = deps(a, store, fakeMega(a.cipher));
    const r = await new MegaDownload(d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    for (const role of ['local', 'cell', 'portal'] as const) expect(sha256Hex(folder.entries.get(NAMES[role])!.bytes)).toBe(sha256Hex(a.dats[role]));
    expect(bindings).toHaveLength(1);
    expect(store.get(dat(NAMES.local))).toEqual(localBefore);
    const after = stateOf(store, a)!;
    expect(after.files.local).toMatchObject({ complete: true, pinned: true, source: 'mega' });
    expect(after.files.cell).toBeUndefined();
    expect(after.files.portal).toBeUndefined();
  });

  it('a role both finished in OPFS and vouched in the folder: the OPFS record and file are left as they are', async () => {
    const { a, store, folder } = setup();
    // The folder already holds all three, vouched by its sidecar (downloaded through another browser's storage).
    await new MegaDownload(deps(a, new MemoryStore(), fakeMega(a.cipher)).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    // This browser holds a finished copy of local only.
    await new MegaDownload(deps(a, store, fakeMega(a.cipher)).d, { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    const st = stateOf(store, a)!;
    delete st.files.cell;
    delete st.files.portal;
    store.files.delete(dat(NAMES.cell));
    store.files.delete(dat(NAMES.portal));
    store.set(dat(STATE_FILE_NAME), new TextEncoder().encode(JSON.stringify(st)));
    for (const k of [...store.files.keys()]) if (k.startsWith(OPFS_WORK_DIR.join('/') + '/')) store.files.delete(k);
    const localBytes = store.get(dat(NAMES.local))!.slice();
    const localRecord = structuredClone(st.files.local);
    const mega = fakeMega(a.cipher);
    const { d, bindings } = deps(a, store, mega);
    const r = await new MegaDownload(d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.ok).toBe(true);
    expect(mega.requests).toEqual([]);
    expect(r.perFile.map((f) => f.phase)).toEqual(['skipped', 'skipped', 'skipped']);
    expect(bindings).toHaveLength(1);
    expect(stateOf(store, a)!.files.local).toEqual(localRecord);
    expect(store.get(dat(NAMES.local))).toEqual(localBytes);
  });

  it('another download writing into the folder (fresh marker) is refused as folder-busy; a stale marker is ignored', async () => {
    const T = 1_900_000_000_000;
    for (const [age, busy] of [[1_000, true], [SIDECAR_STALE_MS + 1, false]] as const) {
      const { a, store, folder } = setup();
      const s: FolderSidecarV1 = { v: 1, updatedAt: 'x', files: {}, inProgress: { startedAt: T - age - 5_000, heartbeatAt: T - age, owner: 'another-browser' } };
      folder.entries.set(SIDECAR_FILE_NAME, { bytes: new TextEncoder().encode(serializeFolderSidecar(s)), lastModified: 1 });
      const mega = fakeMega(a.cipher);
      const r = await new MegaDownload(deps(a, store, mega, { wallNow: () => T }).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
      if (busy) {
        expect(r.ok).toBe(false);
        expect(r.errorCode).toBe('folder-busy');
        expect(mega.requests).toEqual([]);
        expect(folder.log.committed).toEqual([]);
      } else {
        expect(r.error).toBeUndefined();
        expect(r.ok).toBe(true);
      }
    }
  });

  it('this session\'s own fresh marker (a run that lost permission could not clear it) does not make the folder busy', async () => {
    const T = 1_900_000_000_000;
    const { a, store, folder } = setup();
    const s: FolderSidecarV1 = { v: 1, updatedAt: 'x', files: {}, inProgress: { startedAt: T - 2_000, heartbeatAt: T - 1_000, owner: SESSION_OWNER } };
    folder.entries.set(SIDECAR_FILE_NAME, { bytes: new TextEncoder().encode(serializeFolderSidecar(s)), lastModified: 1 });
    expect(await folderDownloadInProgress(folder.handle, { now: () => T })).toBe(true);
    const r = await new MegaDownload(deps(a, store, fakeMega(a.cipher), { wallNow: () => T }).d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
  });

  it('a malformed target is refused at construction', () => {
    const { a, store } = setup();
    expect(() => new MegaDownload(deps(a, store, fakeMega(a.cipher)).d, { consent: true, target: { kind: 'opfs' } as never })).toThrow(/target/);
  });

  it('a binding that cannot be stored is a typed error; the next start binds without downloading', async () => {
    const { a, store, folder } = setup();
    const { d } = deps(a, store, fakeMega(a.cipher), { saveBinding: async () => { throw new Error('IndexedDB is broken'); } });
    const r = await new MegaDownload(d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe('folder-binding');
    expect(r.error).toMatch(/IndexedDB is broken/);
    const mega2 = fakeMega(a.cipher);
    const again = deps(a, store, mega2);
    const r2 = await new MegaDownload(again.d, { consent: true, rangeSize: RANGE, target: folderTarget(folder) }).run(new AbortController().signal);
    expect(r2.ok).toBe(true);
    expect(mega2.requests).toEqual([]);
    expect(again.bindings).toHaveLength(1);
  });
});

describe('MegaDownload into a folder: heartbeat', () => {
  it('the sidecar carries inProgress while the run lasts, refreshed on the heartbeat, and drops it at the end', async () => {
    const { a, store, folder } = setup();
    let wall = 1_800_000_000_000;
    const mega = fakeMega(a.cipher, { chunk: 16 * 1024, chunkDelayMs: () => 1 });
    const seenDuring: boolean[] = [];
    const { d } = deps(a, store, mega, { wallNow: () => (wall += 1000), heartbeatMs: 5 });
    const dl = new MegaDownload(d, { consent: true, rangeSize: RANGE, concurrency: 2, target: folderTarget(folder) });
    const run = dl.run(new AbortController().signal);
    while (mega.served === 0) await new Promise((r) => setTimeout(r, 1));
    while (mega.served < totalCompressed(a) / 2) {
      await new Promise((r) => setTimeout(r, 5));
      seenDuring.push(await folderDownloadInProgress(folder.handle, { now: () => wall }));
    }
    const r = await run;
    expect(r.ok).toBe(true);
    expect(seenDuring.length).toBeGreaterThan(0);
    expect(seenDuring.every(Boolean)).toBe(true);
    const beats = folder.log.sidecars.filter((s) => s.inProgress).map((s) => s.inProgress!.heartbeatAt);
    expect(new Set(beats).size).toBeGreaterThan(2);
    const starts = new Set(folder.log.sidecars.filter((s) => s.inProgress).map((s) => s.inProgress!.startedAt));
    expect(starts.size).toBe(1);
    expect(folder.log.sidecars.at(-1)!.inProgress).toBeUndefined();
    expect(await folderDownloadInProgress(folder.handle, { now: () => wall })).toBe(false);
  });

  it('folderDownloadInProgress: fresh -> true, stale after SIDECAR_STALE_MS -> false (fake clock)', async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const folder = fakeFolder();
    sidecarPins = syntheticArchive().config.pins;
    const t0 = Date.now();
    const s: FolderSidecarV1 = { v: 1, updatedAt: new Date(t0).toISOString(), files: {}, inProgress: { startedAt: t0 - 5_000, heartbeatAt: t0 } };
    folder.entries.set(SIDECAR_FILE_NAME, { bytes: new TextEncoder().encode(serializeFolderSidecar(s)), lastModified: t0 });
    expect(await folderDownloadInProgress(folder.handle)).toBe(true);
    vi.advanceTimersByTime(SIDECAR_STALE_MS - 1);
    expect(await folderDownloadInProgress(folder.handle)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(await folderDownloadInProgress(folder.handle)).toBe(false);
  });

  it('folderDownloadInProgress: a heartbeat more than SIDECAR_STALE_MS in the future is stale (clock skew)', async () => {
    const folder = fakeFolder();
    const T = 1_800_000_000_000;
    const put = (hb: number) => folder.entries.set(SIDECAR_FILE_NAME, { bytes: new TextEncoder().encode(serializeFolderSidecar({ v: 1, updatedAt: 'x', files: {}, inProgress: { startedAt: hb, heartbeatAt: hb } })), lastModified: 1 });
    put(T + SIDECAR_STALE_MS);
    expect(await folderDownloadInProgress(folder.handle, { now: () => T })).toBe(true);
    put(T + SIDECAR_STALE_MS + 1);
    expect(await folderDownloadInProgress(folder.handle, { now: () => T })).toBe(false);
  });

  it('folderDownloadInProgress: no sidecar, no marker, a malformed marker or an unreadable folder -> false', async () => {
    const folder = fakeFolder();
    expect(await folderDownloadInProgress(folder.handle)).toBe(false);
    const put = (v: unknown) => folder.entries.set(SIDECAR_FILE_NAME, { bytes: new TextEncoder().encode(JSON.stringify(v)), lastModified: 1 });
    put({ v: 1, updatedAt: 'x', files: {} });
    expect(await folderDownloadInProgress(folder.handle)).toBe(false);
    put({ v: 1, updatedAt: 'x', files: {}, inProgress: { startedAt: 'soon', heartbeatAt: Date.now() } });
    expect(await folderDownloadInProgress(folder.handle)).toBe(false);
    // ... and a malformed marker does not make the sidecar itself invalid.
    expect(parseFolderSidecar({ v: 1, updatedAt: 'x', files: {}, inProgress: 7 }).ok).toBe(true);
    const broken = { name: 'gone', getFileHandle: async () => { throw domErr('NotAllowedError'); } };
    expect(await folderDownloadInProgress(broken)).toBe(false);
  });
});

describe('GameFilesClient: the folder target', () => {
  it('posts the target with its handle to the worker unchanged; without one the message carries no target', async () => {
    const posted: ToWorker[] = [];
    let listener: ((e: MessageEvent) => void) | null = null;
    const worker: WorkerLike = {
      postMessage: (m) => {
        posted.push(m);
        if (m.type === 'start-mega') queueMicrotask(() => listener?.({ data: { type: 'result', id: m.id, result: { ok: true, status: 'complete', perFile: [], state: null } } } as MessageEvent));
      },
      addEventListener: ((type: string, cb: (e: MessageEvent) => void) => { if (type === 'message') listener = cb; }) as WorkerLike['addEventListener'],
      terminate: () => {},
    };
    const client = new GameFilesClient(() => worker, async () => null);
    const folder = fakeFolder();
    await client.start({ source: 'mega', consent: true, target: { kind: 'folder', handle: folder.handle } });
    await client.start({ source: 'mega', consent: true });
    const starts = posted.filter((m): m is Extract<ToWorker, { type: 'start-mega' }> => m.type === 'start-mega');
    expect(starts[0].options.target?.handle).toBe(folder.handle);
    expect(starts[0].options.target?.kind).toBe('folder');
    expect('target' in starts[1].options).toBe(false);
  });

  it('a real FileSystemDirectoryHandle type-checks as a folder target', () => {
    // Compile-time: the page passes what showDirectoryPicker() returns.
    const asTarget = (h: FileSystemDirectoryHandle): FolderTargetHandle => h;
    expect(typeof asTarget).toBe('function');
  });
});
