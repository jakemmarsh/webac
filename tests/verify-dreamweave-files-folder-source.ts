/**
 * DreamWeave folder game files, step 2: the binding store (files/folderBinding.ts) and the source resolver
 * (files/datSource.ts), with fake folder handles.
 *
 * - No binding: every reader takes the OPFS path exactly as before.
 * - Permission granted / prompt / denied (and a failing query) are distinct results; only granted reads the folder.
 * - quickCheck tiers: a matching record reads nothing; a moved lastModified re-reads header + sample (tier ii);
 *   so does a changed size (a truncated file fails the header); a missing file, a bad header and an unreadable file
 *   each fail as themselves.
 * - A binding read that never answers gives up after FOLDER_BINDING_TIMEOUT_MS: the boot goes on from OPFS.
 * - A bound folder that is not usable is named, with the reason, in the refusal when OPFS has no copy either.
 * - A read error while the boot reads the file is a LocalGameFileError; so is a file that changed after its check.
 * - An install folder's source has no write method at all.
 * - The readers are routed: readLocalDat, the boot gate, the front door's ready poll and the select doll's portal.dat.
 * - The binding record and the Mode B sidecar validate.
 */
import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FOLDER_BINDING_TIMEOUT_MS, getFolderBinding, indexedDbFolderBackend, memoryFolderBackend, parseFolderBinding, parseFolderSidecar, serializeFolderSidecar, setFolderBinding,
  setFolderBindingBackend, updateFolderFiles, FOLDER_BINDING_KEY, SIDECAR_FILE_NAME,
  type FolderBindingV1, type FolderDirHandle, type FolderFileRecord, type FolderSidecarV1,
} from '../packages/renderer/src/dreamweave/files/folderBinding.js';
import { folderFilesReady, quickCheck, resolveActiveSource, samplePinned, type FolderSource } from '../packages/renderer/src/dreamweave/files/datSource.js';
import { LocalGameFileError, readLocalDat, type LocalDatDir, type SharedLockManager } from '../packages/renderer/src/dreamweave/files/localSource.js';
import { runBootGate } from '../packages/renderer/src/dreamweave/files/bootGate.js';
import { dreamweaveBootGate } from '../packages/renderer/src/dreamweave/files/bootEntry.js';
import { createLocalPortal } from '../packages/renderer/src/dreamweave/frontdoor/preview/localPortal.js';
import { FilesFlow, type FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import { createStore } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import { DAT_FILE_NAMES, DAT_PINS, DAT_SAMPLE_PINS, DATS_LOCK_NAME, OPFS_DATS_DIR, STATE_FILE_NAME, type DatRole } from '../packages/renderer/src/dreamweave/files/pins.js';
import { emptyState, serializeDatState, type DatStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';
import { sampleFingerprint } from '../packages/renderer/src/dreamweave/files/sampleFingerprint.js';
import { DAT_HEADER_PROBE_BYTES } from '../packages/renderer/src/dreamweave/files/datHeader.js';
import { syntheticDat } from './_harness/dreamweave-files-fixtures.js';
import { DAT_PATHS } from './_harness/dat.js';

afterEach(() => { setFolderBindingBackend(null); vi.useRealTimers(); vi.restoreAllMocks(); });
const tick = () => new Promise((r) => setTimeout(r, 0));

// -- a fake folder --
interface Entry { bytes: Uint8Array; lastModified: number; readError?: Error }
type Permission = 'granted' | 'prompt' | 'denied';

const domErr = (name: string, msg = name) => new DOMException(msg, name);

function fakeFolder<E extends Record<string, Entry | Error>>(entries: E, permission?: Permission | Error) {
  const log = { opened: [] as string[], bytesRead: 0, permissionModes: [] as string[] };
  const fileOf = (e: Entry) => ({
    size: e.bytes.length,
    lastModified: e.lastModified,
    slice: (s: number, end: number) => ({
      arrayBuffer: async () => {
        if (e.readError) throw e.readError;
        const b = e.bytes.slice(s, end);
        log.bytesRead += b.length;
        return b.buffer as ArrayBuffer;
      },
    }),
    arrayBuffer: async () => {
      if (e.readError) throw e.readError;
      log.bytesRead += e.bytes.length;
      return e.bytes.slice().buffer as ArrayBuffer;
    },
  });
  const handle: FolderDirHandle = {
    kind: 'directory',
    name: 'Asheron\'s Call',
    ...(permission === undefined ? {} : {
      queryPermission: async ({ mode }: { mode: 'read' | 'readwrite' }) => {
        log.permissionModes.push(mode);
        if (permission instanceof Error) throw permission;
        return permission;
      },
    }),
    async getFileHandle(name: string) {
      const e = entries[name];
      if (e instanceof Error) throw e;
      if (!e) throw domErr('NotFoundError', `${name} not found`);
      return { getFile: async () => { log.opened.push(name); return fileOf(e); } };
    },
  };
  return { handle, log, entries };
}

const SIZES: Record<DatRole, number> = { portal: 2 * 1024 * 1024 + 4096, cell: 1536 * 1024, local: 300_000, highres: 1024 * 1024 };
const datEntry = (role: DatRole, lastModified = 1_700_000_000_000): Entry => ({ bytes: syntheticDat(role, SIZES[role], 11), lastModified });
const requiredEntries = (): Record<string, Entry> => ({
  [DAT_FILE_NAMES.portal]: datEntry('portal'),
  [DAT_FILE_NAMES.cell]: datEntry('cell'),
  [DAT_FILE_NAMES.local]: datEntry('local'),
});

const bindingOf = (handle: FolderDirHandle, mode: 'install' | 'dreamweave' = 'install', files: FolderBindingV1['files'] = {}): FolderBindingV1 =>
  ({ v: 1, mode, handle, boundAt: 1_700_000_000_000, files });

async function bound(binding: FolderBindingV1) {
  const backend = memoryFolderBackend();
  setFolderBindingBackend(backend);
  await setFolderBinding(binding);
  return backend;
}

// -- a fake OPFS (the layout F2 writes), for "no binding: unchanged" --
function fakeOpfs(state: DatStateV1, files: Record<string, Uint8Array>) {
  const log = { touched: 0 };
  const mk = (name: string) => {
    if (name === STATE_FILE_NAME) { const t = serializeDatState(state); return { size: t.length, text: async () => t, arrayBuffer: async () => new TextEncoder().encode(t).buffer as ArrayBuffer }; }
    const b = files[name];
    if (!b) return null;
    return { size: b.length, text: async () => '', arrayBuffer: async () => b.slice().buffer as ArrayBuffer, slice: (s: number, e: number) => ({ arrayBuffer: async () => b.slice(s, e).buffer as ArrayBuffer }) };
  };
  const dir = (depth: number): LocalDatDir => ({
    async getDirectoryHandle(name) { log.touched++; if (name !== OPFS_DATS_DIR[depth]) throw domErr('NotFoundError'); return dir(depth + 1); },
    async getFileHandle(name) {
      log.touched++;
      if (depth !== OPFS_DATS_DIR.length) throw domErr('NotFoundError');
      const f = mk(name);
      if (!f) throw domErr('NotFoundError');
      return { getFile: async () => f as never };
    },
  });
  return { root: dir(0), log };
}
const localOnlyState = (size: number): DatStateV1 => ({
  ...emptyState(),
  files: { local: { name: DAT_FILE_NAMES.local, size, sha256: 'b'.repeat(64), pinned: false, source: 'local', complete: true, resume: null, error: null } },
});

const noLocks: SharedLockManager | null = null;

/** An OPFS root with the directory but no state.json and no files (OPFS does not vouch for anything). */
function emptyOpfs(): LocalDatDir {
  const dir = (depth: number): LocalDatDir => ({
    async getDirectoryHandle(name) { if (name !== OPFS_DATS_DIR[depth]) throw domErr('NotFoundError'); return dir(depth + 1); },
    async getFileHandle() { throw domErr('NotFoundError'); },
  });
  return dir(0);
}

describe('no binding: every reader behaves as before', () => {
  it('resolveActiveSource is OPFS with no folder; folderFilesReady is false', async () => {
    setFolderBindingBackend(memoryFolderBackend());
    expect(await resolveActiveSource()).toEqual({ kind: 'opfs', folder: null });
    expect(await folderFilesReady()).toBe(false);
  });

  it('no IndexedDB at all (this test process) is also "no binding", never a throw', async () => {
    setFolderBindingBackend(null); // the default backend, over a globalThis without indexedDB
    expect(await getFolderBinding()).toBeNull();
    expect(await resolveActiveSource()).toEqual({ kind: 'opfs', folder: null });
  });

  it('readLocalDat reads OPFS under the shared lock, exactly as before', async () => {
    setFolderBindingBackend(memoryFolderBackend());
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const opfs = fakeOpfs(localOnlyState(bytes.length), { [DAT_FILE_NAMES.local]: bytes });
    const request = vi.fn(async (_n: string, _o: unknown, cb: (l: unknown) => Promise<ArrayBuffer>) => cb(null));
    const got = await readLocalDat('local', opfs.root, { request } as unknown as SharedLockManager);
    expect(new Uint8Array(got)).toEqual(bytes);
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('permission states are distinct results', () => {
  for (const p of ['prompt', 'denied'] as const) {
    it(`${p}: the files come from OPFS, the folder is reported as ${p}, and no file in it is opened`, async () => {
      const f = fakeFolder(requiredEntries(), p);
      await bound(bindingOf(f.handle));
      expect(await resolveActiveSource()).toEqual({ kind: 'opfs', folder: { status: p, mode: 'install', folderName: 'Asheron\'s Call' } });
      expect(f.log.opened).toEqual([]);
      expect(f.log.permissionModes).toEqual(['read']); // queried only: requestPermission needs a gesture (step 3)
      expect(await folderFilesReady()).toBe(false);
    });
  }

  it('a permission query that throws is its own result', async () => {
    const f = fakeFolder(requiredEntries(), new Error('the handle is no longer valid'));
    await bound(bindingOf(f.handle));
    expect(await resolveActiveSource()).toEqual({ kind: 'opfs', folder: { status: 'error', mode: 'install', folderName: 'Asheron\'s Call', error: 'the handle is no longer valid' } });
  });

  it('granted: the folder is the active source', async () => {
    const f = fakeFolder(requiredEntries(), 'granted');
    await bound(bindingOf(f.handle));
    const s = await resolveActiveSource();
    expect(s.kind).toBe('folder');
    expect(s.kind === 'folder' && s.mode).toBe('install');
    expect(await folderFilesReady()).toBe(true);
  });

  it('a handle with no permission model (no queryPermission) counts as granted', async () => {
    const f = fakeFolder(requiredEntries());
    await bound(bindingOf(f.handle));
    expect((await resolveActiveSource()).kind).toBe('folder');
  });
});

describe('quickCheck tiers', () => {
  it('no record: tier ii reads only the header and the sample, and the records are stored so the next check is tier i (zero bytes)', async () => {
    const f = fakeFolder(requiredEntries(), 'granted');
    const backend = await bound(bindingOf(f.handle));
    const s = await resolveActiveSource();
    if (s.kind !== 'folder') throw new Error('expected the folder');
    for (const r of ['portal', 'cell', 'local'] as const) expect(s.check.roles[r]).toMatchObject({ status: 'ok', tier: 2, pinned: false });
    expect(s.check.roles.highres).toEqual({ role: 'highres', status: 'missing' });
    // portal and cell: header + 32 blocks of 32 KiB each; local (< 1 MiB) whole. Never a whole large file.
    expect(f.log.bytesRead).toBe(2 * (DAT_HEADER_PROBE_BYTES + 1024 * 1024) + DAT_HEADER_PROBE_BYTES + SIZES.local);
    const stored = (backend.data.get(FOLDER_BINDING_KEY) as FolderBindingV1).files;
    expect(stored.portal).toEqual({ size: SIZES.portal, lastModified: 1_700_000_000_000, sample: await sampleFingerprint(new Blob([f.entries[DAT_FILE_NAMES.portal].bytes as Uint8Array<ArrayBuffer>])), pinned: false });

    f.log.bytesRead = 0;
    const again = await resolveActiveSource();
    if (again.kind !== 'folder') throw new Error('expected the folder');
    for (const r of ['portal', 'cell', 'local'] as const) expect(again.check.roles[r]).toMatchObject({ status: 'ok', tier: 1 });
    expect(again.check.refreshed).toEqual({});
    expect(f.log.bytesRead).toBe(0);
  });

  it('lastModified changed: falls to tier ii, still usable, and the record is refreshed', async () => {
    const f = fakeFolder(requiredEntries(), 'granted');
    const backend = await bound(bindingOf(f.handle));
    await resolveActiveSource();
    f.entries[DAT_FILE_NAMES.cell].lastModified += 5000;
    f.log.bytesRead = 0;
    const s = await resolveActiveSource();
    if (s.kind !== 'folder') throw new Error('expected the folder');
    expect(s.check.roles.cell).toMatchObject({ status: 'ok', tier: 2 });
    expect(s.check.roles.portal).toMatchObject({ status: 'ok', tier: 1 });
    expect(f.log.bytesRead).toBe(DAT_HEADER_PROBE_BYTES + 1024 * 1024);
    expect((backend.data.get(FOLDER_BINDING_KEY) as FolderBindingV1).files.cell!.lastModified).toBe(1_700_000_005_000);
  });

  it('size changed against the record (same lastModified): falls to tier ii, usable, unpinned, and the record is refreshed', async () => {
    const f = fakeFolder(requiredEntries(), 'granted');
    const backend = await bound(bindingOf(f.handle));
    await resolveActiveSource();
    const grown = syntheticDat('portal', SIZES.portal + 1024, 11); // a valid header for its own size
    f.entries[DAT_FILE_NAMES.portal] = { bytes: grown, lastModified: 1_700_000_000_000 };
    const s = await resolveActiveSource();
    if (s.kind !== 'folder') throw new Error(`expected the folder, got ${JSON.stringify(s)}`);
    expect(s.check.roles.portal).toMatchObject({ status: 'ok', tier: 2, pinned: false });
    expect(s.check.refreshed.portal).toMatchObject({ size: SIZES.portal + 1024, pinned: false });
    expect((backend.data.get(FOLDER_BINDING_KEY) as FolderBindingV1).files.portal!.size).toBe(SIZES.portal + 1024);
  });

  it('a truncated file (size below its header\'s) is invalid at tier ii, never trusted', async () => {
    const f = fakeFolder(requiredEntries(), 'granted');
    await bound(bindingOf(f.handle));
    await resolveActiveSource();
    f.entries[DAT_FILE_NAMES.portal] = { bytes: f.entries[DAT_FILE_NAMES.portal].bytes.slice(0, SIZES.portal - 4096), lastModified: 1_700_000_000_000 };
    const r = await quickCheck((await getFolderBinding())!);
    expect(r.roles.portal).toMatchObject({ status: 'invalid', error: expect.stringContaining('truncated') });
  });

  it('NotFoundError for a required file: missing, not usable; a missing highres alone is fine', async () => {
    const e = requiredEntries();
    delete e[DAT_FILE_NAMES.cell];
    const f = fakeFolder(e, 'granted');
    await bound(bindingOf(f.handle));
    const s = await resolveActiveSource();
    expect(s.kind).toBe('opfs');
    expect((s as { folder: { check: { roles: Record<string, unknown> } } }).folder.check.roles.cell).toEqual({ role: 'cell', status: 'missing' });
  });

  it('a bad header is invalid; an unreadable file (another program has it locked) is unreadable', async () => {
    const e = requiredEntries();
    e[DAT_FILE_NAMES.local] = { bytes: syntheticDat('local', SIZES.local, 11, { dataSet: 1 }), lastModified: 1 };
    e[DAT_FILE_NAMES.cell] = { ...e[DAT_FILE_NAMES.cell], readError: domErr('NotReadableError', 'the file is locked') };
    const r = await quickCheck(bindingOf(fakeFolder(e, 'granted').handle));
    expect(r.ok).toBe(false);
    expect(r.roles.local).toMatchObject({ status: 'invalid' });
    expect(r.roles.cell).toMatchObject({ status: 'unreadable', error: expect.stringContaining('the file is locked') });
    expect(r.roles.portal).toMatchObject({ status: 'ok' });
  });

  it('a name that is a folder is invalid, a handle that refuses access is unreadable', async () => {
    const e: Record<string, Entry | Error> = requiredEntries();
    e[DAT_FILE_NAMES.portal] = domErr('TypeMismatchError');
    e[DAT_FILE_NAMES.cell] = domErr('NotAllowedError', 'permission was revoked');
    const r = await quickCheck(bindingOf(fakeFolder(e, 'granted').handle));
    expect(r.roles.portal).toMatchObject({ status: 'invalid' });
    expect(r.roles.cell).toMatchObject({ status: 'unreadable', error: expect.stringContaining('permission was revoked') });
  });

  it('a stored record whose size matches and lastModified matches is trusted as stored (its pinned flag included)', async () => {
    const f = fakeFolder(requiredEntries(), 'granted');
    const rec = (role: DatRole): FolderFileRecord => ({ size: SIZES[role], lastModified: 1_700_000_000_000, sample: 'c'.repeat(64), pinned: true });
    const r = await quickCheck(bindingOf(f.handle, 'install', { portal: rec('portal'), cell: rec('cell'), local: rec('local') }));
    expect(r.ok).toBe(true);
    expect(r.roles.portal).toMatchObject({ status: 'ok', tier: 1, pinned: true });
    expect(f.log.bytesRead).toBe(0);
  });
});

describe('reading from the folder', () => {
  it('readLocalDat returns the folder file\'s bytes, never touching OPFS or the OPFS lock', async () => {
    const f = fakeFolder(requiredEntries(), 'granted');
    await bound(bindingOf(f.handle));
    const opfs = fakeOpfs(localOnlyState(5), {});
    const request = vi.fn();
    const got = await readLocalDat('portal', opfs.root, { request } as unknown as SharedLockManager);
    // Buffer.equals, not toEqual: a deep compare of 2 MiB element by element takes seconds.
    expect(Buffer.from(got).equals(Buffer.from(f.entries[DAT_FILE_NAMES.portal].bytes))).toBe(true);
    expect(got.byteLength).toBe(SIZES.portal);
    expect(request).not.toHaveBeenCalled();
    expect(opfs.log.touched).toBe(0);
  });

  it('NotReadableError while reading the whole file is a LocalGameFileError (the boot failure screen words it)', async () => {
    const f = fakeFolder(requiredEntries(), 'granted');
    await bound(bindingOf(f.handle));
    await resolveActiveSource(); // checked and recorded while readable
    f.entries[DAT_FILE_NAMES.portal].readError = domErr('NotReadableError', 'the file is in use');
    const err = await readLocalDat('portal', undefined, noLocks).catch((e) => e);
    expect(err).toBeInstanceOf(LocalGameFileError);
    expect(err.kind).toBe('damaged');
    expect(err.message).toMatch(/client_portal\.dat could not be read: the file is in use/);
  });

  it('a file that changed between the check and the read is refused, not read', async () => {
    const f = fakeFolder(requiredEntries(), 'granted');
    await bound(bindingOf(f.handle));
    const s = await resolveActiveSource() as FolderSource;
    f.entries[DAT_FILE_NAMES.local].lastModified += 1;
    await expect(s.fileFor('local')).rejects.toBeInstanceOf(LocalGameFileError);
  });

  it('highres absent from the folder: its read is a LocalGameFileError (ensureHighResDat catches it), the boot is not blocked', async () => {
    const f = fakeFolder(requiredEntries(), 'granted');
    await bound(bindingOf(f.handle));
    expect(await folderFilesReady()).toBe(true);
    await expect(readLocalDat('highres', undefined, noLocks)).rejects.toBeInstanceOf(LocalGameFileError);
  });

  it('identity follows the checked file: a new lastModified (same bytes) is a new identity', async () => {
    const f = fakeFolder(requiredEntries(), 'granted');
    await bound(bindingOf(f.handle));
    const a = (await resolveActiveSource() as FolderSource).identity('portal');
    f.entries[DAT_FILE_NAMES.portal].lastModified += 1;
    const b = (await resolveActiveSource() as FolderSource).identity('portal');
    expect(a).toMatch(/^folder:install:/);
    expect(b).not.toBe(a);
    expect((await resolveActiveSource() as FolderSource).identity('highres')).toBeNull();
  });
});

describe('an install folder cannot be written through', () => {
  it('its source has no write method; a DreamWeave folder\'s does', async () => {
    const f = fakeFolder(requiredEntries(), 'granted');
    await bound(bindingOf(f.handle, 'install'));
    const install = await resolveActiveSource();
    if (install.kind !== 'folder' || install.mode !== 'install') throw new Error('expected an install folder');
    expect('writableDir' in install).toBe(false);
    // @ts-expect-error an InstallFolderSource has no writableDir (a compile error, checked by `npm run build`)
    expect(install.writableDir).toBeUndefined();

    await bound(bindingOf(f.handle, 'dreamweave'));
    const dw = await resolveActiveSource();
    if (dw.kind !== 'folder' || dw.mode !== 'dreamweave') throw new Error('expected a DreamWeave folder');
    expect(dw.writableDir()).toBe(f.handle);
  });
});

describe('the readers are routed through the resolver', () => {
  const READY_NEVER = async (): Promise<DatStateV1 | null> => null;

  it('the boot gate: a usable folder is ready without state.json; folderReady false or throwing leaves it to OPFS', async () => {
    const readState = vi.fn(READY_NEVER);
    expect(await runBootGate({ sweep: async () => ({ ok: true }), readState, verifyFiles: async () => [], showFirstRun: async () => { throw new Error('no'); }, folderReady: async () => true }))
      .toEqual({ firstRun: false });
    expect(readState).not.toHaveBeenCalled();
    for (const folderReady of [async () => false, async () => { throw new Error('x'); }]) {
      let shown = 0;
      await runBootGate({ sweep: async () => ({ ok: true }), readState: READY_NEVER, verifyFiles: async () => [], showFirstRun: async () => { shown++; throw new Error('stop'); }, folderReady }).catch(() => undefined);
      expect(shown).toBe(1);
    }
  });

  it('dreamweaveBootGate: a bound, usable folder needs no first-run even with no state.json (default resolver)', async () => {
    const f = fakeFolder(requiredEntries(), 'granted');
    await bound(bindingOf(f.handle));
    const showFirstRun = vi.fn(async () => undefined);
    const r = await dreamweaveBootGate({ makeClient: () => ({ sweep: async () => ({ ok: true }), readState: READY_NEVER, dispose: () => undefined }), showFirstRun });
    expect(r).toEqual({ firstRun: false });
    expect(showFirstRun).not.toHaveBeenCalled();
  });

  it('dreamweaveBootGate: a folder awaiting permission does not count; the first-run screen shows as today', async () => {
    const f = fakeFolder(requiredEntries(), 'prompt');
    await bound(bindingOf(f.handle));
    let calls = 0;
    const r = dreamweaveBootGate({
      makeClient: () => ({ sweep: async () => ({ ok: true }), readState: READY_NEVER, dispose: () => undefined }),
      showFirstRun: async () => { calls++; throw new Error('stop'); },
    });
    await expect(r).rejects.toThrow('stop');
    expect(calls).toBe(1);
  });

  it('the front door\'s busy poll: a usable folder ends the wait as ready', async () => {
    const store = createStore();
    let settle!: (r: unknown) => void;
    const client = {
      start: vi.fn(() => new Promise((r) => { settle = r; })),
      cancel: vi.fn(async () => ({ ok: true })),
      readState: vi.fn(READY_NEVER),
      onProgress: () => () => undefined,
    };
    let folder = false;
    const flow = new FilesFlow(store, { client: () => client as unknown as FilesClientLike, pick: async () => [], busyPollMs: 5, lockHeld: async () => true, folderReady: async () => folder });
    flow.setConsent(true);
    const done = flow.startDownload();
    await tick();
    settle({ ok: false, status: 'error', error: 'busy', busy: true, perFile: [], state: null });
    await done;
    await new Promise((r) => setTimeout(r, 20));
    expect(store.get().files.kind).toBe('choose');
    folder = true;
    await new Promise((r) => setTimeout(r, 20));
    expect(store.get().files).toEqual({ kind: 'ready', persistWarning: false });
    flow.dispose();
  });

  it('the select doll\'s portal.dat: a folder source is read through datSource, OPFS is never opened', async () => {
    const f = fakeFolder(requiredEntries(), 'granted');
    await bound(bindingOf(f.handle));
    const src = await resolveActiveSource() as FolderSource;
    const fileFor = vi.spyOn(src, 'fileFor');
    const opfs = fakeOpfs(localOnlyState(5), {});
    const locks = { request: async <T>(_n: string, _o: unknown, cb: (l: unknown) => Promise<T>) => cb({}) };
    const portal = createLocalPortal({ root: opfs.root as never, locks, source: async () => src });
    await portal.ensureRoots([0x02000001]); // a synthetic DAT has no directory: no root resolves, and that is fine
    expect(fileFor).toHaveBeenCalledWith('portal');
    expect(opfs.log.touched).toBe(0);
  });

  it('the select doll\'s portal.dat: OPFS as before when the source is OPFS', async () => {
    const opfs = fakeOpfs(localOnlyState(5), {});
    const locks = { request: async <T>(_n: string, _o: unknown, cb: (l: unknown) => Promise<T>) => cb({}) };
    const portal = createLocalPortal({ root: opfs.root as never, locks, source: async () => ({ kind: 'opfs', folder: null }) });
    expect((await portal.ensureRoots([0x02000001])).size).toBe(0);
    expect(opfs.log.touched).toBeGreaterThan(0); // state.json was read from OPFS
  });
});

describe('samplePinned', () => {
  const pins = { portal: 'a'.repeat(64), cell: 'b'.repeat(64), local: 'c'.repeat(64), highres: null };
  it('a matching sample is pinned, any other is not, and a role with no pin never is', () => {
    expect(samplePinned('portal', 'a'.repeat(64), pins)).toBe(true);
    expect(samplePinned('portal', 'b'.repeat(64), pins)).toBe(false);
    expect(samplePinned('highres', 'a'.repeat(64), pins)).toBe(false);
    expect(samplePinned('local', DAT_SAMPLE_PINS.local!)).toBe(true); // the real table by default
    expect(samplePinned('highres', DAT_SAMPLE_PINS.local!)).toBe(false);
  });
});

describe('a binding read that never answers does not hang the boot', () => {
  const hung = () => ({ get: () => new Promise<unknown>(() => undefined), put: () => new Promise<void>(() => undefined), delete: async () => undefined });

  it(`resolveActiveSource answers OPFS once FOLDER_BINDING_TIMEOUT_MS (${FOLDER_BINDING_TIMEOUT_MS} ms) passes`, async () => {
    vi.useFakeTimers();
    setFolderBindingBackend(hung());
    let out: unknown = 'pending';
    void resolveActiveSource().then((s) => { out = s; });
    await vi.advanceTimersByTimeAsync(FOLDER_BINDING_TIMEOUT_MS - 1);
    expect(out).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(out).toEqual({ kind: 'opfs', folder: null });
  });

  it('readLocalDat then reads OPFS, asking the lock exactly once with the same arguments as before folders existed', async () => {
    vi.useFakeTimers();
    setFolderBindingBackend(hung());
    const bytes = new Uint8Array([9, 8, 7]);
    const opfs = fakeOpfs(localOnlyState(bytes.length), { [DAT_FILE_NAMES.local]: bytes });
    const request = vi.fn(async (_n: string, _o: unknown, cb: (l: unknown) => Promise<ArrayBuffer>) => cb(null));
    let got: ArrayBuffer | null = null;
    void readLocalDat('local', opfs.root, { request } as unknown as SharedLockManager).then((b) => { got = b; });
    await vi.advanceTimersByTimeAsync(FOLDER_BINDING_TIMEOUT_MS + 100);
    expect(got).not.toBeNull();
    expect(new Uint8Array(got!)).toEqual(bytes);
    expect(request).toHaveBeenCalledTimes(1);
    const [name, o, cb] = request.mock.calls[0];
    expect(name).toBe(DATS_LOCK_NAME);
    expect(Object.keys(o as object).sort()).toEqual(['mode', 'signal']);
    expect((o as { mode: string }).mode).toBe('shared');
    expect((o as { signal: unknown }).signal).toBeInstanceOf(AbortSignal); // origin/main: lockWaitSignal(opts), the 30 s wait
    expect(typeof cb).toBe('function');
  });
});

describe('the IndexedDB open itself gives up', () => {
  /** An IDBFactory whose open request never fires on its own; the test fires its handlers. */
  const fakeFactory = () => {
    const reqs: Array<Record<string, unknown>> = [];
    return { reqs, factory: { open: () => { const r: Record<string, unknown> = {}; reqs.push(r); return r; } } as unknown as IDBFactory };
  };

  it('an open that never answers rejects after FOLDER_BINDING_TIMEOUT_MS', async () => {
    vi.useFakeTimers();
    const { factory } = fakeFactory();
    const p = indexedDbFolderBackend(factory).get(FOLDER_BINDING_KEY);
    const seen = p.then(() => 'resolved', (e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(FOLDER_BINDING_TIMEOUT_MS);
    expect(await seen).toBe('IndexedDB open timed out');
  });

  it('a blocked open rejects at once, and the next call opens again', async () => {
    const { factory, reqs } = fakeFactory();
    const backend = indexedDbFolderBackend(factory);
    const p = backend.get(FOLDER_BINDING_KEY);
    (reqs[0].onblocked as () => void)();
    await expect(p).rejects.toThrow(/blocked/);
    void backend.get(FOLDER_BINDING_KEY).catch(() => undefined);
    await tick();
    expect(reqs).toHaveLength(2);
  });
});

describe('a bound folder that is not usable is not silent', () => {

  it('prompt + no OPFS copy: the refusal names the folder and says permission is needed again', async () => {
    const f = fakeFolder(requiredEntries(), 'prompt');
    await bound(bindingOf(f.handle));
    const err = await readLocalDat('portal', emptyOpfs(), noLocks).catch((e) => e);
    expect(err).toBeInstanceOf(LocalGameFileError);
    expect(err.message).toBe('client_portal.dat is not a complete game file; the game folder "Asheron\'s Call" is not used: the browser needs permission to read it again');
  });

  it('a missing and a locked file are each named', async () => {
    const e: Record<string, Entry | Error> = requiredEntries();
    delete e[DAT_FILE_NAMES.cell];
    (e[DAT_FILE_NAMES.local] as Entry).readError = domErr('NotReadableError', 'locked');
    await bound(bindingOf(fakeFolder(e, 'granted').handle));
    const err = await readLocalDat('portal', emptyOpfs(), noLocks).catch((x) => x);
    expect(err.message).toMatch(/the game folder "Asheron's Call" is not used: client_cell_1\.dat is missing; client_local_English\.dat could not be read: locked \(another program may have it open\)$/);
  });

  it('no binding: the refusal text is byte-identical to before folders existed', async () => {
    setFolderBindingBackend(memoryFolderBackend());
    const err = await readLocalDat('portal', emptyOpfs(), noLocks).catch((e) => e);
    expect(err.message).toBe('client_portal.dat is not a complete game file');
  });

  it('the boot gate logs one line naming the folder and the reason', async () => {
    await bound(bindingOf(fakeFolder(requiredEntries(), 'denied').handle));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await folderFilesReady({ warn: true })).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('the game folder "Asheron\'s Call" is not used: the browser was refused permission to read it');
    warn.mockClear();
    expect(await folderFilesReady()).toBe(false); // the front door's repeating poll stays quiet
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('the binding record', () => {
  it('parses a valid record, drops a malformed per-file record, refuses the rest', () => {
    const h = fakeFolder({}).handle;
    const good = { v: 1, mode: 'dreamweave', handle: h, boundAt: 5, files: { portal: { size: 1, lastModified: 2, sample: 'a'.repeat(64), pinned: false }, cell: { size: -1 } } };
    const p = parseFolderBinding(good);
    expect(p?.mode).toBe('dreamweave');
    expect(p?.handle).toBe(h);
    expect(Object.keys(p!.files)).toEqual(['portal']);
    for (const bad of [null, {}, { ...good, v: 2 }, { ...good, mode: 'other' }, { ...good, handle: {} }, { ...good, boundAt: 'x' }]) expect(parseFolderBinding(bad)).toBeNull();
  });

  it('updateFolderFiles only writes into the binding of the same folder', async () => {
    const a = fakeFolder({}).handle;
    const b = fakeFolder({}).handle;
    await bound(bindingOf(a));
    const rec: FolderFileRecord = { size: 1, lastModified: 2, sample: 'd'.repeat(64), pinned: false };
    expect(await updateFolderFiles(b, { local: rec })).toBe(false);
    expect(await updateFolderFiles(a, { local: rec })).toBe(true);
    expect((await getFolderBinding())?.files.local).toEqual(rec);
  });
});

describe(`the Mode B sidecar (${SIDECAR_FILE_NAME})`, () => {
  const entry = (role: DatRole) => {
    const pin = DAT_PINS[role]!;
    return { name: DAT_FILE_NAMES[role], size: pin.size, lastModified: 1, sha256: pin.sha256, sample: DAT_SAMPLE_PINS[role]!, pinned: true };
  };
  const good: FolderSidecarV1 = { v: 1, updatedAt: '2026-12-01T00:00:00.000Z', files: { portal: entry('portal'), local: entry('local') } };

  it('round-trips through its text', () => {
    expect(parseFolderSidecar(serializeFolderSidecar(good))).toEqual({ ok: true, sidecar: good });
  });

  it('refuses a pinned flag that disagrees with DAT_PINS, an unknown role, a wrong name, bad hex, and other versions', () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ ...good, files: { portal: { ...entry('portal'), pinned: false } } }, /pinned does not agree/],
      [{ ...good, files: { portal: { ...entry('portal'), sha256: 'e'.repeat(64) } } }, /pinned does not agree/],
      [{ ...good, files: { acclient: entry('portal') } }, /unknown file role/],
      [{ ...good, files: { portal: { ...entry('portal'), name: 'CLIENT_PORTAL.DAT' } } }, /name must be/],
      [{ ...good, files: { portal: { ...entry('portal'), sample: 'XYZ' } } }, /sample must be/],
      [{ ...good, v: 2 }, /unsupported/],
      ['{', /not valid JSON/],
    ];
    for (const [input, re] of cases) {
      const r = parseFolderSidecar(input);
      expect(r.ok, String(re)).toBe(false);
      expect(!r.ok && r.error).toMatch(re);
    }
  });
});

describe.skipIf(!existsSync(DAT_PATHS.local))('pinned decision on the real language file (local only)', () => {
  it('the real client_local_English.dat in a folder checks as pinned at tier ii; the synthetic one does not', async () => {
    const bytes = new Uint8Array(readFileSync(DAT_PATHS.local)); // 1 MiB
    if (bytes.length !== DAT_PINS.local!.size) return;
    const e = requiredEntries();
    e[DAT_FILE_NAMES.local] = { bytes, lastModified: 3 };
    const r = await quickCheck(bindingOf(fakeFolder(e, 'granted').handle));
    expect(r.roles.local).toMatchObject({ status: 'ok', tier: 2, pinned: true });
    expect(r.roles.portal).toMatchObject({ status: 'ok', tier: 2, pinned: false });
  });
});
