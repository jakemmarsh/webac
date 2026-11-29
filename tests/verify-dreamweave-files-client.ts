/**
 * DreamWeave game files: the page-side GameFilesClient against a fake worker,
 * the worker core's Web Lock handling (cancel with discard, sweep), the native
 * picker's cancel, and readDatState's retry and journal fallback.
 */
import { describe, expect, it } from 'vitest';
import { GameFilesClient, WORKER_STOPPED_MESSAGE, pickGameFiles, type WorkerLike } from '../packages/renderer/src/dreamweave/files/GameFilesClient.js';
import { createWorkerCore, BUSY_MESSAGE, type LockManagerLike } from '../packages/renderer/src/dreamweave/files/workerCore.js';
import { readDatState, serializeDatState, type DatStateV1, type ReadableDir } from '../packages/renderer/src/dreamweave/files/state.js';
import { ARCHIVE_ENTRIES, DAT_PINS, JOURNAL_FILE_NAME, OPFS_DATS_DIR, OPFS_WORK_DIR, STATE_FILE_NAME, spoolNameFor } from '../packages/renderer/src/dreamweave/files/pins.js';
import type { FromWorker, ToWorker } from '../packages/renderer/src/dreamweave/files/protocol.js';
import { MemoryStore } from './_harness/dreamweave-files-fixtures.js';
import { OpfsGameFileStore } from '../packages/renderer/src/dreamweave/files/store.js';
import { isOutOfSpace, isStorageWriteError, storageCauseName, storageFailureMessage } from '../packages/renderer/src/dreamweave/files/errors.js';

class FakeWorker implements WorkerLike {
  readonly posted: ToWorker[] = [];
  terminated = false;
  private handlers: Record<string, Array<(e: never) => void>> = {};
  postMessage(m: ToWorker): void { this.posted.push(m); }
  addEventListener(type: string, cb: (e: never) => void): void { (this.handlers[type] ??= []).push(cb); }
  terminate(): void { this.terminated = true; }
  emit(m: FromWorker): void { for (const cb of this.handlers.message ?? []) cb({ data: m } as never); }
  fail(type: 'error' | 'messageerror' = 'error'): void { for (const cb of this.handlers[type] ?? []) cb(new Event(type) as never); }
  lastId(): number { return (this.posted.at(-1) as { id: number }).id; }
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function harness() {
  const workers: FakeWorker[] = [];
  const client = new GameFilesClient(() => { const w = new FakeWorker(); workers.push(w); return w; }, async () => true);
  return { client, workers };
}

describe('GameFilesClient', () => {
  it('refuses a mega start without consent and posts nothing', async () => {
    const { client, workers } = harness();
    const r = await client.start({ source: 'mega', consent: false as unknown as true });
    expect(r.ok).toBe(false);
    expect(workers).toEqual([]);
  });

  it('posts start-mega with the options and the persist() result, and resolves on the result', async () => {
    const { client, workers } = harness();
    const p = client.start({ source: 'mega', consent: true, concurrency: 2 });
    await tick();
    const msg = workers[0].posted[0];
    expect(msg).toMatchObject({ type: 'start-mega', options: { consent: true, concurrency: 2 }, storagePersisted: true });
    workers[0].emit({ type: 'result', id: workers[0].lastId(), result: { ok: true, status: 'complete', perFile: [], state: null } });
    expect((await p).ok).toBe(true);
    expect(client.status).toBe('complete');
  });

  it('a dead worker fails every pending call with a clear message and is respawned on the next start', async () => {
    for (const kind of ['error', 'messageerror'] as const) {
      const { client, workers } = harness();
      const job = client.start({ source: 'mega', consent: true });
      await tick();
      const state = client.readState();
      const cancel = client.cancel({ discard: true });
      workers[0].fail(kind);
      expect(await job).toMatchObject({ ok: false, status: 'error', error: WORKER_STOPPED_MESSAGE });
      expect(await state).toBeNull();
      expect(await cancel).toMatchObject({ ok: false, error: WORKER_STOPPED_MESSAGE });
      expect(workers[0].terminated).toBe(true);
      expect(client.status).toBe('error');
      void client.start({ source: 'mega', consent: true });
      await tick();
      expect(workers.length).toBe(2);
      expect(workers[1].posted[0].type).toBe('start-mega');
    }
  });

  it('a busy refusal does not overwrite the live status of the running job', async () => {
    const { client, workers } = harness();
    void client.start({ source: 'mega', consent: true });
    await tick();
    const w = workers[0];
    w.emit({ type: 'progress', progress: { source: 'mega', status: 'downloading', bytesDone: 1, bytesTotal: 2, perFile: [], rateBps: 1, etaSeconds: 1, networkBytes: 1, resumedBytes: 0 } });
    const second = client.start({ source: 'mega', consent: true });
    await tick();
    w.emit({ type: 'result', id: w.lastId(), result: { ok: false, status: 'error', error: BUSY_MESSAGE, perFile: [], state: null, busy: true } });
    expect((await second).busy).toBe(true);
    expect(client.status).toBe('downloading');
  });
});

describe('GameFilesClient.dispose', () => {
  it('resolves pending calls instead of leaving them hanging', async () => {
    const { client, workers } = harness();
    const job = client.start({ source: 'mega', consent: true });
    await tick();
    const state = client.readState();
    client.dispose();
    expect(await job).toMatchObject({ ok: false, error: WORKER_STOPPED_MESSAGE });
    expect(await state).toBeNull();
    expect(workers[0].terminated).toBe(true);
  });
});

describe('pickGameFiles', () => {
  it('returns null without a native picker, [] when the player cancels, the files otherwise', async () => {
    expect(await pickGameFiles({})).toBeNull();
    expect(await pickGameFiles({ showOpenFilePicker: async () => { throw new DOMException('cancelled', 'AbortError'); } })).toEqual([]);
    const f = new File([new Uint8Array(1)], 'client_portal.dat');
    expect(await pickGameFiles({ showOpenFilePicker: async () => [{ getFile: async () => f }] })).toEqual([f]);
    await expect(pickGameFiles({ showOpenFilePicker: async () => { throw new DOMException('no', 'SecurityError'); } })).rejects.toThrow();
  });
});

/** A partial portal download in the real-pin layout: spool, partial file, state record. */
function partialStore(): MemoryStore {
  const store = new MemoryStore();
  const portal = ARCHIVE_ENTRIES.find((e) => e.role === 'portal')!;
  const state: DatStateV1 = {
    v: 1, updatedAt: new Date().toISOString(), storagePersisted: null,
    files: {
      portal: { name: portal.name, size: portal.uncompressedSize, sha256: null, pinned: false, source: 'mega', complete: false, error: null, resume: { kind: 'mega', dataStart: portal.localOffset + 47, compressedSize: portal.compressedSize, rangeSize: 8 * 1024 * 1024, rangesDone: [0] } },
      local: { name: 'client_local_English.dat', size: DAT_PINS.local!.size, sha256: DAT_PINS.local!.sha256, pinned: true, source: 'mega', complete: true, resume: null, error: null },
    },
  };
  store.set([...OPFS_DATS_DIR, STATE_FILE_NAME].join('/'), new TextEncoder().encode(serializeDatState(state)));
  store.set([...OPFS_WORK_DIR, spoolNameFor(portal.name)].join('/'), new Uint8Array(1000));
  store.set([...OPFS_DATS_DIR, portal.name].join('/'), new Uint8Array(500));
  return store;
}

function core(store: MemoryStore, lockHeldElsewhere: boolean) {
  const out: FromWorker[] = [];
  const locks: LockManagerLike = { request: (_n, _o, cb) => cb(lockHeldElsewhere ? null : {}) };
  const handle = createWorkerCore({
    openStore: async () => store, fetch: async () => new Response(null, { status: 500 }), estimate: async () => null,
    locks, readState: async () => null, post: (m) => out.push(m),
  });
  return { handle, out };
}

describe('worker core: Web Lock', () => {
  it('cancel with discard is refused while another tab holds the files, and deletes nothing', async () => {
    const store = partialStore();
    const { handle, out } = core(store, true);
    await handle({ type: 'cancel', id: 1, discard: true });
    expect(out).toEqual([{ type: 'command', id: 1, result: { ok: false, busy: true, error: BUSY_MESSAGE } }]);
    expect(store.get([...OPFS_WORK_DIR, 'client_portal.dat.deflate'].join('/'))).toBeDefined();
    expect(store.get([...OPFS_DATS_DIR, 'client_portal.dat'].join('/'))).toBeDefined();
  });

  it('cancel with discard under the lock deletes the unfinished work and keeps complete files', async () => {
    const store = partialStore();
    const { handle, out } = core(store, false);
    await handle({ type: 'cancel', id: 1, discard: true });
    expect(out).toEqual([{ type: 'command', id: 1, result: { ok: true } }]);
    expect(store.get([...OPFS_WORK_DIR, 'client_portal.dat.deflate'].join('/'))).toBeUndefined();
    expect(store.get([...OPFS_DATS_DIR, 'client_portal.dat'].join('/'))).toBeUndefined();
    const s = JSON.parse(new TextDecoder().decode(store.get([...OPFS_DATS_DIR, STATE_FILE_NAME].join('/'))!));
    expect(s.files.portal).toBeUndefined();
    expect(s.files.local.complete).toBe(true);
  });

  it('sweep is refused while another tab holds the files', async () => {
    const store = partialStore();
    store.set([...OPFS_WORK_DIR, 'junk.tmp'].join('/'), new Uint8Array(3));
    const { handle, out } = core(store, true);
    await handle({ type: 'sweep', id: 7 });
    expect(out[0]).toMatchObject({ type: 'command', id: 7, result: { ok: false, busy: true } });
    expect(store.get([...OPFS_WORK_DIR, 'junk.tmp'].join('/'))).toBeDefined();
    const free = core(store, false);
    await free.handle({ type: 'sweep', id: 8 });
    expect(free.out[0]).toMatchObject({ type: 'command', id: 8, result: { ok: true, removed: ['junk.tmp'] } });
  });

  it('a start while another tab holds the lock is a busy refusal', async () => {
    const { handle, out } = core(new MemoryStore(), true);
    await handle({ type: 'start-mega', id: 3, options: { consent: true }, storagePersisted: null });
    expect(out.at(-1)).toMatchObject({ type: 'result', id: 3, result: { ok: false, busy: true, error: BUSY_MESSAGE } });
  });
});

describe('readDatState', () => {
  const valid = serializeDatState({ v: 1, updatedAt: '2026-11-28T00:00:00.000Z', storagePersisted: null, files: {} });
  /** A fake OPFS root whose file reads return the next value from a script. */
  function root(files: Record<string, string[]>): { dir: ReadableDir; reads: string[] } {
    const reads: string[] = [];
    const dirAt = (path: string[]): ReadableDir => ({
      getDirectoryHandle: async (name) => dirAt([...path, name]),
      getFileHandle: async (name) => {
        const key = [...path, name].join('/');
        if (!files[key]) throw new DOMException('nf', 'NotFoundError');
        return { getFile: async () => ({ text: async () => { reads.push(key); return files[key].length > 1 ? files[key].shift()! : files[key][0]; } }) };
      },
    });
    return { dir: dirAt([]), reads };
  }
  const statePath = [...OPFS_DATS_DIR, STATE_FILE_NAME].join('/');
  const journalPath = [...OPFS_WORK_DIR, JOURNAL_FILE_NAME].join('/');

  it('retries a torn read once', async () => {
    const { dir, reads } = root({ [statePath]: ['{"v":1,"upd', valid] });
    expect(await readDatState(dir, 5)).not.toBeNull();
    expect(reads).toEqual([statePath, statePath]);
  });

  it('falls back to the journal when state.json stays empty or torn', async () => {
    const { dir, reads } = root({ [statePath]: [''], [journalPath]: [valid] });
    expect(await readDatState(dir, 5)).not.toBeNull();
    expect(reads).toEqual([statePath, statePath, journalPath]);
  });

  it('returns null when neither validates or nothing exists', async () => {
    expect(await readDatState(root({ [statePath]: ['x'], [journalPath]: ['y'] }).dir, 5)).toBeNull();
    expect(await readDatState(root({}).dir, 5)).toBeNull();
  });
});

/* A small fake of the OPFS surface OpfsGameFileStore uses (directory handles, sync access handles). */
class FakeOpfsFile {
  data = new Uint8Array(0);
  lastModified = 1000;
  shortWrites = false;
  writeError: Error | null = null;
  moved: Array<[FakeOpfsDir, string]> = [];
  constructor(public dir: FakeOpfsDir, public name: string, withMove: boolean) { if (!withMove) (this as { move?: unknown }).move = undefined; }
  async getFile() { const d = this.data; return { size: d.length, lastModified: this.lastModified, text: async () => new TextDecoder().decode(d) }; }
  async createSyncAccessHandle() {
    return {
      read: (buf: Uint8Array, o?: { at?: number }) => { const at = o?.at ?? 0; const n = Math.max(0, Math.min(buf.length, this.data.length - at)); buf.set(this.data.subarray(at, at + n)); return n; },
      write: (buf: Uint8Array, o?: { at?: number }) => {
        if (this.writeError) throw this.writeError;
        const at = o?.at ?? 0;
        const len = this.shortWrites ? buf.length >> 1 : buf.length;
        if (at + len > this.data.length) { const d = new Uint8Array(at + len); d.set(this.data); this.data = d; }
        this.data.set(buf.subarray(0, len), at);
        return len;
      },
      truncate: (n: number) => { const d = new Uint8Array(n); d.set(this.data.subarray(0, n)); this.data = d; },
      getSize: () => this.data.length,
      flush: () => {},
      close: () => {},
    };
  }
  async move(dest: FakeOpfsDir, name: string) {
    if (dest.files.has(name)) throw new DOMException('exists', 'InvalidModificationError');
    this.dir.files.delete(this.name);
    this.dir = dest; this.name = name;
    dest.files.set(name, this);
    this.moved.push([dest, name]);
  }
}
class FakeOpfsDir {
  files = new Map<string, FakeOpfsFile>();
  dirs = new Map<string, FakeOpfsDir>();
  constructor(private withMove = true) {}
  async getDirectoryHandle(name: string, o?: { create?: boolean }) {
    let d = this.dirs.get(name);
    if (!d) { if (!o?.create) throw new DOMException('nf', 'NotFoundError'); d = new FakeOpfsDir(this.withMove); this.dirs.set(name, d); }
    return d;
  }
  async getFileHandle(name: string, o?: { create?: boolean }) {
    let f = this.files.get(name);
    if (!f) { if (!o?.create) throw new DOMException('nf', 'NotFoundError'); f = new FakeOpfsFile(this, name, this.withMove); this.files.set(name, f); }
    return f;
  }
  async removeEntry(name: string) { if (!this.files.delete(name) && !this.dirs.delete(name)) throw new DOMException('nf', 'NotFoundError'); }
  async *entries() { for (const k of this.files.keys()) yield [k, { kind: 'file' }] as [string, { kind: string }]; for (const k of this.dirs.keys()) yield [k, { kind: 'directory' }] as [string, { kind: string }]; }
}

describe('OpfsGameFileStore over a fake OPFS', () => {
  it('lists files (not directories) with their modification time', async () => {
    const root = new FakeOpfsDir();
    const store = OpfsGameFileStore.fromRoot(root, true);
    await store.writeText(['a'], 'x.json', '{}');
    await store.writeText(['a', 'sub'], 'y.json', '{}');
    (await (await root.getDirectoryHandle('a')).getFileHandle('x.json')).lastModified = 4242;
    expect(await store.list(['a'])).toEqual([{ name: 'x.json', lastModified: 4242 }]);
    expect(await store.list(['missing'])).toEqual([]);
  });

  it('move renames with FileSystemFileHandle.move when it can, replacing the destination', async () => {
    const root = new FakeOpfsDir();
    const store = OpfsGameFileStore.fromRoot(root, true);
    await store.writeText(['w'], 'new.import', 'NEW');
    await store.writeText(['v'], 'f.dat', 'OLD');
    await store.move(['w'], 'new.import', ['v'], 'f.dat');
    expect(await store.readText(['v'], 'f.dat')).toBe('NEW');
    expect(await store.size(['w'], 'new.import')).toBeNull();
    expect(store.canMove).toBe(true);
  });

  it('without move() it copies into a fresh destination, never a half-rewritten old file, then removes the source', async () => {
    const root = new FakeOpfsDir(false);
    const store = OpfsGameFileStore.fromRoot(root, false);
    await store.writeText(['w'], 'new.import', 'NEW CONTENT');
    await store.writeText(['v'], 'f.dat', 'OLD');
    const oldHandle = (await root.getDirectoryHandle('v')).files.get('f.dat')!;
    await store.move(['w'], 'new.import', ['v'], 'f.dat');
    expect(await store.readText(['v'], 'f.dat')).toBe('NEW CONTENT');
    expect((await root.getDirectoryHandle('v')).files.get('f.dat')).not.toBe(oldHandle);
    expect(new TextDecoder().decode(oldHandle.data)).toBe('OLD'); // the old file object was never truncated in place
    expect(await store.size(['w'], 'new.import')).toBeNull();
  });

  it('turns a short write and a thrown quota error into StorageWriteError, out of space; other errors stay generic', async () => {
    const root = new FakeOpfsDir();
    const store = OpfsGameFileStore.fromRoot(root, true);
    const f = await store.open(['d'], 'x.dat');
    const fake = (await root.getDirectoryHandle('d')).files.get('x.dat')!;
    fake.shortWrites = true;
    const short = await f.write(new Uint8Array(10), 0).catch((e) => e);
    expect(isStorageWriteError(short) && short.shortWrite).toBe(true);
    expect(storageFailureMessage('x.dat', short)).toMatch(/^Ran out of storage space while writing x\.dat \(short write\)\./);
    fake.shortWrites = false;
    fake.writeError = new DOMException('full', 'QuotaExceededError');
    const quota = await f.write(new Uint8Array(10), 0).catch((e) => e);
    expect(isStorageWriteError(quota) && isOutOfSpace(quota) && storageCauseName(quota)).toBe('QuotaExceededError');
    fake.writeError = new DOMException('busy', 'NoModificationAllowedError');
    const locked = await f.write(new Uint8Array(10), 0).catch((e) => e);
    expect(isStorageWriteError(locked) && !isOutOfSpace(locked)).toBe(true);
    expect(storageFailureMessage('x.dat', locked)).toBe("Could not write x.dat to this browser's storage (NoModificationAllowedError). Start the download again; it continues where it stopped.");
    await f.close();
  });
});
