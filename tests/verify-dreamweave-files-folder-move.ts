/**
 * DreamWeave "Move to a folder" (design step 5): files/folderMove.ts, its worker command and GameFilesClient API.
 *
 * - Success: every finished browser file is streamed into the folder (byte for byte), the sidecar records each with
 *   state.json's sha256, the folder is bound (mode 'dreamweave'), and the browser copy and state.json are untouched.
 * - A file whose bytes in OPFS no longer hash to state.json's sha256 is never committed (nothing under its name).
 * - Cancel stops between slices: nothing half written; the next move keeps what was already committed.
 * - The download's refusals, with the same typed codes: folder-permission, folder-busy, folder-has-game-files. Plus
 *   no-browser-copy. A folder file identical to the browser's is adopted by its hash, not rewritten.
 * - removeBrowserCopy deletes the OPFS files and their state entries only when datSource vouches for the folder.
 * - The worker runs both under the exclusive Web Lock; the client posts the handle as is.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { moveBrowserCopyToFolder, removeBrowserCopy, type MoveDeps, type RemoveCopyDeps } from '../packages/renderer/src/dreamweave/files/folderMove.js';
import { sampleFingerprint } from '../packages/renderer/src/dreamweave/files/sampleFingerprint.js';
import { DAT_FILE_NAMES, OPFS_DATS_DIR, STATE_FILE_NAME, type DatPin, type DatRole } from '../packages/renderer/src/dreamweave/files/pins.js';
import { parseDatState, serializeDatState, type DatFileStateV1, type DatStateV1, type PinTable } from '../packages/renderer/src/dreamweave/files/state.js';
import {
  SIDECAR_FILE_NAME, getFolderBinding, memoryFolderBackend, parseFolderSidecar, serializeFolderSidecar, setFolderBinding, setFolderBindingBackend,
  type FolderBindingV1, type FolderSidecarV1,
} from '../packages/renderer/src/dreamweave/files/folderBinding.js';
import { vouchesForBrowserCopy } from '../packages/renderer/src/dreamweave/files/datSource.js';
import { createWorkerCore, BUSY_MESSAGE, type LockManagerLike } from '../packages/renderer/src/dreamweave/files/workerCore.js';
import { GameFilesClient, WORKER_STOPPED_MESSAGE, type WorkerLike } from '../packages/renderer/src/dreamweave/files/GameFilesClient.js';
import { FOLDER_COPY } from '../packages/renderer/src/dreamweave/files/folderCopy.js';
import type { FromWorker, ToWorker } from '../packages/renderer/src/dreamweave/files/protocol.js';
import type { AcquisitionProgress } from '../packages/renderer/src/dreamweave/files/types.js';
import { fakeWritableFolder } from './_harness/dreamweave-folder-fake.js';
import { MemoryStore, sha256Hex, syntheticDat } from './_harness/dreamweave-files-fixtures.js';

afterEach(() => { setFolderBindingBackend(null); });

const SLICE = 64 * 1024;
const SIZES = { portal: 700_000, cell: 400_000, local: 150_000 } as const;
const REQ = ['portal', 'cell', 'local'] as const;
const datKey = (name: string) => [...OPFS_DATS_DIR, name].join('/');
const domErr = (name: string, msg = name) => new DOMException(msg, name);

/** A browser copy in OPFS: the three files complete in state.json, pinned against a synthetic pin table. */
function browserCopy(o: { skip?: DatRole[]; unpinnedLocal?: boolean } = {}) {
  const dats = Object.fromEntries(REQ.map((r, i) => [r, syntheticDat(r, SIZES[r], 40 + i)])) as Record<(typeof REQ)[number], Uint8Array>;
  const pins: PinTable = {
    portal: { size: dats.portal.length, sha256: sha256Hex(dats.portal) },
    cell: { size: dats.cell.length, sha256: sha256Hex(dats.cell) },
    local: { size: dats.local.length, sha256: sha256Hex(dats.local) },
    highres: null,
  };
  // The player's own unpinned language file (a local import): accepted, and moved as it is.
  if (o.unpinnedLocal) dats.local = syntheticDat('local', SIZES.local, 99);
  const store = new MemoryStore();
  const files: DatStateV1['files'] = {};
  for (const r of REQ) {
    if (o.skip?.includes(r)) continue;
    const sha = sha256Hex(dats[r]);
    const pinned = (pins[r] as DatPin).sha256 === sha;
    files[r] = { name: DAT_FILE_NAMES[r], size: dats[r].length, sha256: sha, pinned, source: pinned ? 'mega' : 'local', complete: true, resume: null, error: null } satisfies DatFileStateV1;
    store.set(datKey(DAT_FILE_NAMES[r]), dats[r]);
  }
  const state: DatStateV1 = { v: 1, updatedAt: '2026-12-01T00:00:00.000Z', storagePersisted: true, files };
  store.set(datKey(STATE_FILE_NAME), new TextEncoder().encode(serializeDatState(state)));
  return { store, dats, pins, state };
}

function setup(o: Parameters<typeof browserCopy>[0] = {}) {
  const b = browserCopy(o);
  const folder = fakeWritableFolder({}, () => b.pins);
  const bindings: FolderBindingV1[] = [];
  const progress: AcquisitionProgress[] = [];
  const deps: MoveDeps = { store: b.store, pins: b.pins, sliceBytes: SLICE, folderWriteBatchBytes: SLICE, progressIntervalMs: 0, saveBinding: async (x) => { bindings.push(x); }, onProgress: (p) => progress.push(p) };
  return { ...b, folder, bindings, progress, deps };
}

const snapshot = (store: MemoryStore) => new Map([...store.files].map(([k, f]) => [k, sha256Hex(f.visible)]));
const datNames = (f: ReturnType<typeof fakeWritableFolder>) => [...f.entries.keys()].filter((k) => k.endsWith('.dat')).sort();
const sidecarOf = (f: ReturnType<typeof fakeWritableFolder>, pins: PinTable): FolderSidecarV1 => {
  const p = parseFolderSidecar(new TextDecoder().decode(f.entries.get(SIDECAR_FILE_NAME)!.bytes), pins);
  if (!p.ok) throw new Error(p.error);
  return p.sidecar;
};
const run = (s: ReturnType<typeof setup>, signal = new AbortController().signal) => moveBrowserCopyToFolder(s.folder.handle, s.deps, signal);
/** A vouch that says yes for `roles`, reading the files from the fake folder (the hash check still runs over them). */
const folderVouch = (s: ReturnType<typeof setup>, roles: DatRole[] = [...REQ]): RemoveCopyDeps['vouch'] => async () => ({
  ok: true, folderName: 'DreamWeave Files', roles,
  fileFor: async (r: DatRole) => (await s.folder.handle.getFileHandle(DAT_FILE_NAMES[r])).getFile() as never,
});
/** Put another file in this browser's copy for `role` (OPFS bytes and its state.json record). */
function replaceBrowserFile(s: ReturnType<typeof setup>, role: DatRole, bytes: Uint8Array, source: 'mega' | 'local' = 'local') {
  const st = parseDatState(new TextDecoder().decode(s.store.get(datKey(STATE_FILE_NAME))!), s.pins);
  if (!st.ok) throw new Error(st.error);
  const sha = sha256Hex(bytes);
  const pin = s.pins[role];
  const pinned = !!pin && pin.size === bytes.length && pin.sha256 === sha;
  st.state.files[role] = { name: DAT_FILE_NAMES[role], size: bytes.length, sha256: sha, pinned, source: pinned ? 'mega' : source, complete: true, resume: null, error: null };
  s.store.set(datKey(DAT_FILE_NAMES[role]), bytes);
  s.store.set(datKey(STATE_FILE_NAME), new TextEncoder().encode(serializeDatState(st.state)));
}
/** A move through the real binding store (memory backend), so the real vouch (datSource) can be used after it. */
async function movedForReal(o: Parameters<typeof browserCopy>[0] = {}) {
  setFolderBindingBackend(memoryFolderBackend());
  const s = setup(o);
  s.deps.saveBinding = undefined;
  const r = await run(s);
  if (!r.ok) throw new Error(r.error);
  return s;
}

describe('moveToFolder: success', () => {
  it('streams every browser file into the folder, records it in the sidecar, binds the folder, and keeps the browser copy', async () => {
    const s = setup();
    const before = snapshot(s.store);
    const r = await run(s);
    expect(r.error).toBeUndefined();
    expect(r).toMatchObject({ ok: true, status: 'complete', kept: [] });
    expect([...r.moved].sort()).toEqual([...REQ].sort());
    expect(r.browserCopyBytes).toBe(SIZES.portal + SIZES.cell + SIZES.local);
    // The folder: the same bytes, each committed once, no swap left open.
    for (const role of REQ) expect(sha256Hex(s.folder.entries.get(DAT_FILE_NAMES[role])!.bytes)).toBe(sha256Hex(s.dats[role]));
    expect(datNames(s.folder)).toEqual(REQ.map((r) => DAT_FILE_NAMES[r]).sort());
    expect(s.folder.log.aborted).toEqual([]);
    expect(s.folder.ctl.openSwaps).toBe(0);
    expect(s.folder.log.writes).toBeGreaterThan(6); // streamed in slices, not one write per file
    // The sidecar: state.json's sha256, the folder's size and lastModified, pinned as the pin table says, no marker left.
    const side = sidecarOf(s.folder, s.pins);
    for (const role of REQ) {
      const f = s.folder.entries.get(DAT_FILE_NAMES[role])!;
      expect(side.files[role]).toMatchObject({ name: DAT_FILE_NAMES[role], size: SIZES[role], lastModified: f.lastModified, sha256: s.state.files[role]!.sha256, pinned: true });
    }
    expect(side.inProgress).toBeUndefined();
    expect(s.folder.log.sidecars.some((x) => x.inProgress)).toBe(true); // the heartbeat marker was there while it ran
    // The binding: a DreamWeave folder, one record per file.
    expect(s.bindings).toHaveLength(1);
    expect(s.bindings[0]).toMatchObject({ v: 1, mode: 'dreamweave', handle: s.folder.handle });
    expect(Object.keys(s.bindings[0].files).sort()).toEqual([...REQ].sort());
    // The browser copy and state.json: byte for byte as before (the owner's default is to keep it).
    expect(snapshot(s.store)).toEqual(before);
  });

  it('reports progress like the download: source move, bytes rising to the total, every file done at the end', async () => {
    const s = setup();
    await run(s);
    expect(s.progress.every((p) => p.source === 'move')).toBe(true);
    const total = SIZES.portal + SIZES.cell + SIZES.local;
    const moving = s.progress.filter((p) => p.status === 'moving');
    expect(moving.length).toBeGreaterThan(5);
    for (let i = 1; i < moving.length; i++) expect(moving[i].bytesDone).toBeGreaterThanOrEqual(moving[i - 1].bytesDone);
    const last = s.progress.at(-1)!;
    expect(last).toMatchObject({ status: 'complete', bytesDone: total, bytesTotal: total, networkBytes: 0 });
    expect(last.perFile.map((f) => f.phase)).toEqual(['done', 'done', 'done']);
  });

  it('an unpinned browser file (the player\'s own) is moved as it is, recorded unpinned', async () => {
    const s = setup({ unpinnedLocal: true });
    const r = await run(s);
    expect(r.ok).toBe(true);
    const side = sidecarOf(s.folder, s.pins);
    expect(side.files.local).toMatchObject({ sha256: sha256Hex(s.dats.local), pinned: false });
    expect(side.files.portal?.pinned).toBe(true);
  });

  it('a folder file identical to the browser\'s is adopted by its hash (not rewritten); a second move copies nothing', async () => {
    const s = setup();
    s.folder.entries.set(DAT_FILE_NAMES.cell, { bytes: s.dats.cell.slice(), lastModified: 1_600_000_000_000 });
    const r = await run(s);
    expect(r.ok).toBe(true);
    expect(r.kept).toEqual(['cell']);
    expect([...r.moved].sort()).toEqual(['local', 'portal']);
    expect(s.folder.log.committed).not.toContain(DAT_FILE_NAMES.cell);
    expect(sidecarOf(s.folder, s.pins).files.cell).toMatchObject({ lastModified: 1_600_000_000_000, sha256: sha256Hex(s.dats.cell) });
    // Again: the sidecar vouches for all three, nothing is written but the sidecar, and the folder is bound again.
    const writesBefore = s.folder.log.committed.filter((n) => n.endsWith('.dat')).length;
    const r2 = await run(s);
    expect(r2).toMatchObject({ ok: true, moved: [] });
    expect([...r2.kept].sort()).toEqual([...REQ].sort());
    expect(s.folder.log.committed.filter((n) => n.endsWith('.dat')).length).toBe(writesBefore);
    expect(s.bindings).toHaveLength(2);
  });
});

describe('moveToFolder: never half done', () => {
  it('a browser file whose bytes no longer match state.json is never committed: nothing under its name, no binding', async () => {
    const s = setup();
    const bad = s.dats.local.slice();
    bad[bad.length - 10] ^= 0xff;
    s.store.set(datKey(DAT_FILE_NAMES.local), bad); // the record still has the good sha256
    const r = await run(s);
    expect(r).toMatchObject({ ok: false, status: 'error', errorCode: 'browser-copy-mismatch' });
    expect(r.error).toMatch(/client_local_English\.dat in this browser's storage does not match its record/);
    expect(s.folder.entries.has(DAT_FILE_NAMES.local)).toBe(false);
    expect(s.folder.log.aborted).toContain(DAT_FILE_NAMES.local);
    expect(s.folder.ctl.openSwaps).toBe(0);
    expect(s.bindings).toEqual([]);
    // The files before it are in the folder and recorded (the next move keeps them); the browser copy is untouched.
    expect(sidecarOf(s.folder, s.pins).files.portal?.sha256).toBe(sha256Hex(s.dats.portal));
    expect(s.store.get(datKey(DAT_FILE_NAMES.local))).toEqual(bad);
    expect(r.perFile.find((f) => f.role === 'local')).toMatchObject({ phase: 'error' });
  });

  it('cancel stops between slices: nothing left under the file\'s name; the next move keeps what was committed', async () => {
    const s = setup();
    const ctl = new AbortController();
    // Cancel once the second file (cell) has two slices in its swap.
    s.folder.ctl.hooks = { onWrite: (name, total) => { if (name === DAT_FILE_NAMES.cell && total >= 2 * SLICE) ctl.abort(); } };
    const r = await run(s, ctl.signal);
    expect(r).toMatchObject({ ok: false, status: 'cancelled' });
    expect(r.errorCode).toBeUndefined();
    expect(s.folder.entries.has(DAT_FILE_NAMES.cell)).toBe(false);
    expect(s.folder.entries.has(DAT_FILE_NAMES.local)).toBe(false);
    expect(s.folder.ctl.openSwaps).toBe(0);
    expect(s.bindings).toEqual([]);
    // The cell file stopped at a slice boundary: at most one more slice after the cancel.
    expect(s.folder.log.aborted).toContain(DAT_FILE_NAMES.cell);
    expect(sidecarOf(s.folder, s.pins).inProgress).toBeUndefined();
    s.folder.ctl.hooks = {};
    const r2 = await run(s);
    expect(r2).toMatchObject({ ok: true, kept: ['portal'] });
    expect([...r2.moved].sort()).toEqual(['cell', 'local']);
  });

  it('a folder write that fails (disk full) names the folder, keeps nothing half written and binds nothing', async () => {
    const s = setup();
    s.folder.ctl.hooks = { failWrite: (name) => (name === DAT_FILE_NAMES.cell ? domErr('QuotaExceededError') : null) };
    const r = await run(s);
    expect(r).toMatchObject({ ok: false, status: 'error' });
    expect(r.error).toMatch(/^Ran out of space while writing client_cell_1\.dat to the folder "DreamWeave Files"/);
    expect(s.folder.entries.has(DAT_FILE_NAMES.cell)).toBe(false);
    expect(s.bindings).toEqual([]);
  });
});

describe('moveToFolder: the download\'s refusals, same typed codes', () => {
  for (const permission of ['prompt', 'denied'] as const) {
    it(`write permission '${permission}' is folder-permission, before anything is written`, async () => {
      const s = setup();
      s.folder.ctl.permission = permission;
      const r = await run(s);
      expect(r).toMatchObject({ ok: false, errorCode: 'folder-permission' });
      expect(s.folder.entries.size).toBe(0);
      expect(s.bindings).toEqual([]);
    });
  }

  it('another browser writing into the folder (fresh marker) is folder-busy; nothing is written', async () => {
    const s = setup();
    const now = Date.now();
    const side = serializeFolderSidecar({ v: 1, updatedAt: new Date(now).toISOString(), files: {}, inProgress: { startedAt: now, heartbeatAt: now, owner: 'another-browser' } });
    s.folder.entries.set(SIDECAR_FILE_NAME, { bytes: new TextEncoder().encode(side), lastModified: now });
    const r = await run(s);
    expect(r).toMatchObject({ ok: false, errorCode: 'folder-busy' });
    expect(datNames(s.folder)).toEqual([]);
    expect(s.folder.log.committed).toEqual([]);
  });

  it('a game file the sidecar does not vouch for (other bytes) is folder-has-game-files and left untouched', async () => {
    const s = setup();
    const theirs = syntheticDat('portal', SIZES.portal, 7);
    s.folder.entries.set(DAT_FILE_NAMES.portal, { bytes: theirs, lastModified: 1_500_000_000_000 });
    const r = await run(s);
    expect(r).toMatchObject({ ok: false, errorCode: 'folder-has-game-files' });
    expect(r.error).toMatch(/already has client_portal\.dat, which DreamWeave did not download there\. .*or choose another folder\./);
    expect(s.folder.entries.get(DAT_FILE_NAMES.portal)).toEqual({ bytes: theirs, lastModified: 1_500_000_000_000 });
    expect(s.folder.log.committed).toEqual([]);
  });

  it('a sidecar entry for a DIFFERENT file (same size, its own hash) does not vouch for the browser\'s: refused, untouched', async () => {
    const s = setup();
    const other = syntheticDat('local', SIZES.local, 77); // another browser's own language file, moved there earlier
    s.folder.entries.set(DAT_FILE_NAMES.local, { bytes: other, lastModified: 1_650_000_000_000 });
    const side: FolderSidecarV1 = { v: 1, updatedAt: '2026-11-30T00:00:00.000Z', files: { local: { name: DAT_FILE_NAMES.local, size: other.length, lastModified: 1_650_000_000_000, sha256: sha256Hex(other), sample: '0'.repeat(64), pinned: false } } };
    s.folder.entries.set(SIDECAR_FILE_NAME, { bytes: new TextEncoder().encode(serializeFolderSidecar(side)), lastModified: 1_650_000_000_000 });
    const r = await run(s);
    expect(r).toMatchObject({ ok: false, errorCode: 'folder-has-game-files' });
    expect(r.kept).toEqual([]);
    expect(s.folder.entries.get(DAT_FILE_NAMES.local)!.bytes).toEqual(other);
    expect(s.bindings).toEqual([]);
  });

  it('a browser without every required file has nothing to move: no-browser-copy, the folder untouched', async () => {
    const s = setup({ skip: ['cell'] });
    const r = await run(s);
    expect(r).toMatchObject({ ok: false, errorCode: 'no-browser-copy' });
    expect(r.error).toMatch(/client_cell_1\.dat is missing/);
    expect(s.folder.entries.size).toBe(0);
  });
});

describe('removeBrowserCopy', () => {
  it('refuses without a vouched folder and deletes nothing; deletes the files and state entries with one', async () => {
    const s = setup();
    const before = snapshot(s.store);
    const no = await removeBrowserCopy(s.store, { vouch: async () => ({ ok: false, reason: 'no game folder is bound' }), pins: s.pins });
    expect(no).toEqual({ ok: false, errorCode: 'not-vouched', error: 'The browser copy was kept: no game folder is bound.' });
    expect(snapshot(s.store)).toEqual(before);
    expect((await run(s)).ok).toBe(true);
    const yes = await removeBrowserCopy(s.store, { vouch: folderVouch(s), pins: s.pins });
    expect(yes.ok).toBe(true);
    expect([...yes.removed!].sort()).toEqual(REQ.map((r) => DAT_FILE_NAMES[r]).sort());
    for (const r of REQ) expect(s.store.get(datKey(DAT_FILE_NAMES[r]))).toBeUndefined();
    const st = parseDatState(new TextDecoder().decode(s.store.get(datKey(STATE_FILE_NAME))!), s.pins);
    expect(st.ok && st.state.files).toEqual({});
    expect(st.ok && st.state.storagePersisted).toBe(true);
  });

  it('end to end with the real vouch: refused before the move, allowed after it, refused again once a folder file changed', async () => {
    setFolderBindingBackend(memoryFolderBackend());
    const s = setup();
    s.deps.saveBinding = undefined; // the real binding store (memory backend)
    const vouchDeps = { pins: s.pins };
    const before = await removeBrowserCopy(s.store, vouchDeps);
    expect(before).toMatchObject({ ok: false, errorCode: 'not-vouched' });
    expect(before.error).toMatch(/no game folder is bound/);
    expect((await run(s)).ok).toBe(true);
    expect((await getFolderBinding())?.mode).toBe('dreamweave');
    const expected = Object.fromEntries(REQ.map((r) => [r, { size: SIZES[r], sha256: sha256Hex(s.dats[r]) }]));
    expect(await vouchesForBrowserCopy(expected, { pins: s.pins })).toMatchObject({ ok: true, folderName: 'DreamWeave Files', roles: ['portal', 'cell', 'local'] });
    // Control: a file touched after the move (same bytes, new lastModified) is no longer the one the sidecar describes.
    const cell = s.folder.entries.get(DAT_FILE_NAMES.cell)!;
    s.folder.entries.set(DAT_FILE_NAMES.cell, { bytes: cell.bytes, lastModified: cell.lastModified + 5 });
    const touched = await removeBrowserCopy(s.store, vouchDeps);
    expect(touched).toMatchObject({ ok: false, errorCode: 'not-vouched' });
    expect(touched.error).toMatch(/client_cell_1\.dat in the folder "DreamWeave Files" is not the file its dreamweave-files\.json entry describes/);
    expect(s.store.get(datKey(DAT_FILE_NAMES.portal))).toBeDefined();
    s.folder.entries.set(DAT_FILE_NAMES.cell, cell);
    const ok = await removeBrowserCopy(s.store, vouchDeps);
    expect(ok.ok).toBe(true);
    for (const r of REQ) expect(s.store.get(datKey(DAT_FILE_NAMES[r]))).toBeUndefined();
  });

  it('an install folder (the player\'s own AC install) never vouches: it has no sidecar and is not ours', async () => {
    setFolderBindingBackend(memoryFolderBackend());
    const s = setup();
    s.deps.saveBinding = undefined;
    expect((await run(s)).ok).toBe(true);
    const b = (await getFolderBinding())!;
    await setFolderBinding({ ...b, mode: 'install' });
    const r = await removeBrowserCopy(s.store, { pins: s.pins });
    expect(r).toMatchObject({ ok: false, errorCode: 'not-vouched' });
    expect(r.error).toMatch(/is an Asheron's Call install, not a DreamWeave folder/);
    expect(s.store.get(datKey(DAT_FILE_NAMES.portal))).toBeDefined();
  });
});

describe('removeBrowserCopy: proof before anything is deleted (review fixes)', () => {
  it('a folder file corrupted at the same size and lastModified (tier 1 trusts it) fails the full hash: kept, OPFS intact', async () => {
    const s = await movedForReal();
    const cell = s.folder.entries.get(DAT_FILE_NAMES.cell)!;
    const bad = cell.bytes.slice();
    bad[bad.length - 3] ^= 0x01;
    s.folder.entries.set(DAT_FILE_NAMES.cell, { bytes: bad, lastModified: cell.lastModified }); // same size, same mtime
    const before = snapshot(s.store);
    const r = await removeBrowserCopy(s.store, { pins: s.pins, sliceBytes: SLICE });
    expect(r).toMatchObject({ ok: false, errorCode: 'not-vouched' });
    expect(r.error).toMatch(/client_cell_1\.dat in the folder "DreamWeave Files" does not match this browser's copy \(SHA-256 /);
    expect(snapshot(s.store)).toEqual(before);
  });

  it('a folder moved from ANOTHER browser does not stand in for this browser\'s different file: kept, nothing deleted', async () => {
    // Browser A moved its own (unpinned) language file there; this browser holds a different one.
    const s = await movedForReal({ unpinnedLocal: true });
    replaceBrowserFile(s, 'local', syntheticDat('local', SIZES.local, 5));
    const before = snapshot(s.store);
    const r = await removeBrowserCopy(s.store, { pins: s.pins });
    expect(r).toMatchObject({ ok: false, errorCode: 'not-vouched' });
    expect(r.error).toMatch(/client_local_English\.dat in the folder "DreamWeave Files" is not this browser's copy of it/);
    expect(snapshot(s.store)).toEqual(before);
  });

  it('a highres file the folder lacks stays in OPFS and state.json; the vouched files are removed', async () => {
    const s = await movedForReal();
    const highres = syntheticDat('highres', 200_000, 3);
    replaceBrowserFile(s, 'highres', highres); // finished in this browser after the move: the folder has none
    const r = await removeBrowserCopy(s.store, { pins: s.pins });
    expect(r.ok).toBe(true);
    expect([...r.removed!].sort()).toEqual(REQ.map((x) => DAT_FILE_NAMES[x]).sort());
    for (const x of REQ) expect(s.store.get(datKey(DAT_FILE_NAMES[x]))).toBeUndefined();
    expect(s.store.get(datKey(DAT_FILE_NAMES.highres))).toEqual(highres);
    const st = parseDatState(new TextDecoder().decode(s.store.get(datKey(STATE_FILE_NAME))!), s.pins);
    expect(st.ok && Object.keys(st.state.files)).toEqual(['highres']);
  });

  it('the sample is compared at tier 2 too: no binding record, same size and mtime, other sampled bytes -> not vouched', async () => {
    const s = await movedForReal();
    const b = (await getFolderBinding())!;
    await setFolderBinding({ ...b, files: {} }); // no record: quickCheck reads the header and the sample now (tier 2)
    const cell = s.folder.entries.get(DAT_FILE_NAMES.cell)!;
    const bad = cell.bytes.slice();
    bad[Math.floor(bad.length / 2)] ^= 0xff;
    // Precondition: the change is inside a sampled slice.
    const asFile = (x: Uint8Array) => ({ size: x.length, lastModified: 1, slice: (a: number, z: number) => ({ arrayBuffer: async () => x.slice(a, z).buffer as ArrayBuffer }), arrayBuffer: async () => x.slice().buffer as ArrayBuffer });
    expect(await sampleFingerprint(asFile(bad))).not.toBe(await sampleFingerprint(asFile(cell.bytes)));
    s.folder.entries.set(DAT_FILE_NAMES.cell, { bytes: bad, lastModified: cell.lastModified });
    const expected = Object.fromEntries(REQ.map((r) => [r, { size: SIZES[r], sha256: sha256Hex(s.dats[r]) }]));
    const v = await vouchesForBrowserCopy(expected, { pins: s.pins });
    expect(v).toEqual({ ok: false, reason: 'client_cell_1.dat in the folder "DreamWeave Files" is not the file its dreamweave-files.json entry describes' });
  });

  it('the hashing reports progress (source move, status verifying) and a cancel deletes nothing', async () => {
    const s = await movedForReal();
    const before = snapshot(s.store);
    const ctl = new AbortController();
    const progress: AcquisitionProgress[] = [];
    const r = await removeBrowserCopy(s.store, { pins: s.pins, sliceBytes: SLICE, signal: ctl.signal, onProgress: (p) => { progress.push(p); if (p.bytesDone >= 2 * SLICE) ctl.abort(); } });
    expect(r).toEqual({ ok: false, cancelled: true, error: 'The check was stopped. The browser copy was kept.' });
    expect(snapshot(s.store)).toEqual(before);
    const verifying = progress.filter((p) => p.status === 'verifying');
    expect(verifying.every((p) => p.source === 'move')).toBe(true);
    expect(verifying.at(-1)!.bytesDone).toBeLessThanOrEqual(3 * SLICE); // stopped at a slice boundary
    expect(verifying[0].bytesTotal).toBe(SIZES.portal + SIZES.cell + SIZES.local);
  });
});

describe('removeBrowserCopy: second review fixes', () => {
  it('a folder file swapped after its own hash (while a later one hashes) is caught right before the delete: kept', async () => {
    const s = await movedForReal();
    const before = snapshot(s.store);
    let swapped = false;
    const progress: AcquisitionProgress[] = [];
    const r = await removeBrowserCopy(s.store, {
      pins: s.pins, sliceBytes: SLICE,
      onProgress: (p) => {
        progress.push(p);
        // portal (hashed first) is done and cell is being hashed: swap portal now (same bytes, new lastModified).
        if (!swapped && p.perFile[0]?.phase === 'done' && p.perFile[1]?.bytesDone > 0) {
          swapped = true;
          const portal = s.folder.entries.get(DAT_FILE_NAMES.portal)!;
          s.folder.entries.set(DAT_FILE_NAMES.portal, { bytes: portal.bytes, lastModified: portal.lastModified + 1 });
        }
      },
    });
    expect(swapped).toBe(true);
    expect(r).toMatchObject({ ok: false, errorCode: 'not-vouched' });
    expect(r.error).toMatch(/client_portal\.dat changed in the folder while it was checked/);
    expect(snapshot(s.store)).toEqual(before);
    expect(progress.at(-1)!.status).toBe('error');
  });

  it('every refusal ends with a final error report, so the client does not stay at verifying', async () => {
    const s = await movedForReal();
    const cell = s.folder.entries.get(DAT_FILE_NAMES.cell)!;
    const bad = cell.bytes.slice();
    bad[5000] ^= 0x01;
    s.folder.entries.set(DAT_FILE_NAMES.cell, { bytes: bad, lastModified: cell.lastModified });
    const progress: AcquisitionProgress[] = [];
    const r = await removeBrowserCopy(s.store, { pins: s.pins, onProgress: (p) => progress.push(p) });
    expect(r.errorCode).toBe('not-vouched');
    expect(progress.some((p) => p.status === 'verifying')).toBe(true);
    expect(progress.at(-1)!.status).toBe('error');
    // And a refusal before any hashing (nothing vouched) reports error too.
    const early: AcquisitionProgress[] = [];
    await removeBrowserCopy(s.store, { pins: s.pins, vouch: async () => ({ ok: false, reason: 'no' }), onProgress: (p) => early.push(p) });
    expect(early.map((p) => p.status)).toEqual(['error']);
  });

  it('a delete that fails part way keeps that file and every later one WITH their records; no record of a removed file', async () => {
    const s = await movedForReal();
    const realRemove = s.store.remove.bind(s.store);
    let datRemoves = 0;
    s.store.remove = async (dir, name) => {
      if (dir.join('/') === OPFS_DATS_DIR.join('/') && name.endsWith('.dat') && ++datRemoves === 2) throw domErr('NoModificationAllowedError');
      return realRemove(dir, name);
    };
    const r = await removeBrowserCopy(s.store, { pins: s.pins });
    expect(r).toMatchObject({ ok: false, errorCode: 'remove-failed', removed: [DAT_FILE_NAMES.portal] });
    expect(r.error).toMatch(/client_cell_1\.dat could not be removed from this browser's storage/);
    const st = parseDatState(new TextDecoder().decode(s.store.get(datKey(STATE_FILE_NAME))!), s.pins);
    if (!st.ok) throw new Error(st.error);
    // The invariant: a record exactly for each game file still in OPFS.
    for (const role of REQ) {
      const has = s.store.get(datKey(DAT_FILE_NAMES[role])) !== undefined;
      expect([role, !!st.state.files[role]]).toEqual([role, has]);
    }
    expect(s.store.get(datKey(DAT_FILE_NAMES.portal))).toBeUndefined();
    expect(s.store.get(datKey(DAT_FILE_NAMES.cell))).toEqual(s.dats.cell);
    expect(s.store.get(datKey(DAT_FILE_NAMES.local))).toEqual(s.dats.local);
  });
});

describe('the worker: move and remove under the exclusive Web Lock', () => {
  function core(s: ReturnType<typeof setup>, lockHeldElsewhere: boolean, vouched = true) {
    const out: FromWorker[] = [];
    const locks: LockManagerLike = { request: (_n, _o, cb) => cb(lockHeldElsewhere ? null : {}) };
    const handle = createWorkerCore({
      openStore: async () => s.store, fetch: async () => new Response(null, { status: 500 }), estimate: async () => null,
      locks, readState: async () => null, post: (m) => out.push(m),
      move: { pins: s.pins, sliceBytes: SLICE, folderWriteBatchBytes: SLICE, progressIntervalMs: 0, saveBinding: async (b) => { s.bindings.push(b); } },
      removeCopy: { pins: s.pins, vouch: vouched ? folderVouch(s) : async () => ({ ok: false, reason: 'not vouched' }) },
    });
    return { handle, out };
  }

  it('move-to-folder runs the move and posts progress and the result', async () => {
    const s = setup();
    const { handle, out } = core(s, false);
    await handle({ type: 'move-to-folder', id: 4, handle: s.folder.handle });
    expect(out.some((m) => m.type === 'progress' && m.progress.source === 'move')).toBe(true);
    expect(out.at(-1)).toMatchObject({ type: 'result', id: 4, result: { ok: true, status: 'complete' } });
    expect(datNames(s.folder)).toHaveLength(3);
  });

  it('both are busy refusals while another tab holds the files; nothing is written or deleted', async () => {
    const s = setup();
    const before = snapshot(s.store);
    const { handle, out } = core(s, true);
    await handle({ type: 'move-to-folder', id: 1, handle: s.folder.handle });
    await handle({ type: 'remove-browser-copy', id: 2 });
    expect(out[0]).toMatchObject({ type: 'result', id: 1, result: { ok: false, busy: true, error: BUSY_MESSAGE } });
    expect(out[1]).toEqual({ type: 'command', id: 2, result: { ok: false, busy: true, error: BUSY_MESSAGE } });
    expect(s.folder.entries.size).toBe(0);
    expect(snapshot(s.store)).toEqual(before);
  });

  it('cancel stops a running move; remove is refused while a move runs', async () => {
    const s = setup();
    const { handle, out } = core(s, false);
    let started!: () => void;
    const inCell = new Promise<void>((r) => { started = r; });
    s.folder.ctl.hooks = { onWrite: (name) => { if (name === DAT_FILE_NAMES.cell) started(); } };
    const moving = handle({ type: 'move-to-folder', id: 1, handle: s.folder.handle });
    await inCell;
    await handle({ type: 'remove-browser-copy', id: 2 });
    await handle({ type: 'cancel', id: 3, discard: false });
    await moving;
    expect(out.find((m) => m.type === 'command' && m.id === 2)).toMatchObject({ result: { ok: false, busy: true } });
    expect(out.find((m) => m.type === 'result' && m.id === 1)).toMatchObject({ result: { ok: false, status: 'cancelled' } });
    expect(s.folder.entries.has(DAT_FILE_NAMES.cell)).toBe(false);
    expect(s.store.get(datKey(DAT_FILE_NAMES.cell))).toBeDefined();
  });

  it('cancel stops remove-browser-copy during its hash check: cancelled, nothing deleted', async () => {
    const s = setup();
    expect((await run(s)).ok).toBe(true);
    const before = snapshot(s.store);
    const out: FromWorker[] = [];
    const locks: LockManagerLike = { request: (_n, _o, cb) => cb({}) };
    let cancelSent = false;
    const handle = createWorkerCore({
      openStore: async () => s.store, fetch: async () => new Response(null, { status: 500 }), estimate: async () => null,
      locks, readState: async () => null,
      post: (m) => {
        out.push(m);
        if (!cancelSent && m.type === 'progress' && m.progress.status === 'verifying' && m.progress.bytesDone > 0) { cancelSent = true; void handle({ type: 'cancel', id: 9, discard: false }); }
      },
      removeCopy: { pins: s.pins, sliceBytes: SLICE, vouch: folderVouch(s) },
    });
    await handle({ type: 'remove-browser-copy', id: 1 });
    expect(cancelSent).toBe(true);
    expect(out.find((m) => m.type === 'command' && m.id === 1)).toMatchObject({ result: { ok: false, cancelled: true } });
    expect(snapshot(s.store)).toEqual(before);
  });

  it('remove-browser-copy deletes only when vouched', async () => {
    const s = setup();
    expect((await run(s)).ok).toBe(true);
    const refused = core(s, false, false);
    await refused.handle({ type: 'remove-browser-copy', id: 1 });
    expect(refused.out.find((m) => m.type === 'command')).toMatchObject({ type: 'command', id: 1, result: { ok: false, errorCode: 'not-vouched' } });
    expect(s.store.get(datKey(DAT_FILE_NAMES.portal))).toBeDefined();
    const allowed = core(s, false, true);
    await allowed.handle({ type: 'remove-browser-copy', id: 2 });
    expect(allowed.out.find((m) => m.type === 'command')).toMatchObject({ type: 'command', id: 2, result: { ok: true } });
    expect(allowed.out.some((m) => m.type === 'progress' && m.progress.status === 'verifying')).toBe(true);
    expect(s.store.get(datKey(DAT_FILE_NAMES.portal))).toBeUndefined();
  });
});

describe('GameFilesClient: moveToFolder and removeBrowserCopy', () => {
  function client() {
    const posted: ToWorker[] = [];
    let listener: ((e: MessageEvent) => void) | null = null;
    let onError: (() => void) | null = null;
    const worker: WorkerLike = {
      postMessage: (m) => {
        posted.push(m);
        if (m.type === 'move-to-folder') queueMicrotask(() => listener?.({ data: { type: 'result', id: m.id, result: { ok: true, status: 'complete', perFile: [], moved: ['portal'], kept: [], browserCopyBytes: 9 } } } as MessageEvent));
        if (m.type === 'remove-browser-copy') queueMicrotask(() => listener?.({ data: { type: 'command', id: m.id, result: { ok: false, errorCode: 'not-vouched', error: 'kept' } } } as MessageEvent));
      },
      addEventListener: ((type: string, cb: (e: MessageEvent) => void) => { if (type === 'message') listener = cb; if (type === 'error') onError = cb as unknown as () => void; }) as WorkerLike['addEventListener'],
      terminate: () => {},
    };
    return { c: new GameFilesClient(() => worker, async () => null), posted, fail: () => onError?.() };
  }

  it('posts the handle as is and resolves with the worker\'s results', async () => {
    const { c, posted } = client();
    const folder = fakeWritableFolder({}, () => ({ portal: null, cell: null, local: null, highres: null }));
    const r = await c.moveToFolder({ handle: folder.handle });
    expect(r).toMatchObject({ ok: true, moved: ['portal'], browserCopyBytes: 9 });
    expect((posted[0] as Extract<ToWorker, { type: 'move-to-folder' }>).handle).toBe(folder.handle);
    expect(c.status).toBe('complete');
    expect(await c.removeBrowserCopy()).toEqual({ ok: false, errorCode: 'not-vouched', error: 'kept' });
    expect(posted[1]).toMatchObject({ type: 'remove-browser-copy' });
  });

  it('a worker that dies mid-move resolves the move as failed instead of hanging', async () => {
    const posted: ToWorker[] = [];
    let onError: (() => void) | null = null;
    const worker: WorkerLike = {
      postMessage: (m) => { posted.push(m); },
      addEventListener: ((type: string, cb: () => void) => { if (type === 'error') onError = cb; }) as WorkerLike['addEventListener'],
      terminate: () => {},
    };
    const c = new GameFilesClient(() => worker, async () => null);
    const p = c.moveToFolder({ handle: fakeWritableFolder({}, () => ({ portal: null, cell: null, local: null, highres: null })).handle });
    await Promise.resolve();
    onError!();
    expect(await p).toEqual({ ok: false, status: 'error', error: WORKER_STOPPED_MESSAGE, perFile: [], moved: [], kept: [], browserCopyBytes: 0 });
  });

  it('the move copy is verbatim (not placed on a screen yet)', () => {
    expect(FOLDER_COPY.moveHeading).toBe('Share with other browsers');
    expect(FOLDER_COPY.moveText).toBe('Move the game files from this browser into a folder, so other browsers on this PC can use them.');
    expect(FOLDER_COPY.moveButton).toBe('Move to a folder');
    expect(FOLDER_COPY.moveProgress).toBe('Moving game files: {percent}%.');
    expect(FOLDER_COPY.moveDone).toBe('Game files moved. This browser still keeps its own copy; you can remove it to free {size}.');
    expect(FOLDER_COPY.removeCopyButton).toBe('Remove browser copy');
  });
});
