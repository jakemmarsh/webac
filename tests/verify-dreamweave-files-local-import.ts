/**
 * DreamWeave game files: importing the player's own files. Synthetic DATs
 * with hand-built headers; pins are synthetic so both the pinned and the
 * unpinned (accepted) paths run.
 */
import { describe, expect, it } from 'vitest';
import { importLocalFiles, mapFilesToRoles, type LocalFileLike } from '../packages/renderer/src/dreamweave/files/localImport.js';
import { DAT_PINS, OPFS_DATS_DIR, OPFS_WORK_DIR, STATE_FILE_NAME, STORAGE_MARGIN_BYTES, importNameFor, type DatPin, type DatRole } from '../packages/renderer/src/dreamweave/files/pins.js';
import { bootReadiness, parseDatState } from '../packages/renderer/src/dreamweave/files/state.js';
import { MemoryStore, sha256Hex, syntheticDat } from './_harness/dreamweave-files-fixtures.js';

const dat = (name: string) => [...OPFS_DATS_DIR, name].join('/');
const file = (name: string, bytes: Uint8Array) => new File([bytes as BlobPart], name);

const portal = syntheticDat('portal', 300_000, 1);
const cell = syntheticDat('cell', 200_000, 2);
const local = syntheticDat('local', 50_000, 3);
const highres = syntheticDat('highres', 90_000, 4);
const pins: Record<DatRole, DatPin | null> = {
  portal: { size: portal.length, sha256: sha256Hex(portal) },
  cell: { size: cell.length, sha256: sha256Hex(cell) },
  local: { size: local.length, sha256: sha256Hex(local) },
  highres: null,
};

const readState = (store: MemoryStore, p = pins) => {
  const r = parseDatState(new TextDecoder().decode(store.get(dat(STATE_FILE_NAME))!), p);
  if (!r.ok) throw new Error(r.error);
  return r.state;
};

describe('mapFilesToRoles', () => {
  it('maps by exact name ignoring case, ignores others, flags duplicates', () => {
    const m = mapFilesToRoles([
      { name: 'CLIENT_PORTAL.DAT', size: 1, slice: () => new Blob() },
      { name: 'client_cell_1.dat', size: 1, slice: () => new Blob() },
      { name: 'client_cell_1.dat', size: 1, slice: () => new Blob() },
      { name: 'acclient.exe', size: 1, slice: () => new Blob() },
      { name: 'client_portal (1).dat', size: 1, slice: () => new Blob() },
    ]);
    expect(Object.keys(m.byRole).sort()).toEqual(['cell', 'portal']);
    expect(m.ignored).toEqual(['acclient.exe', 'client_portal (1).dat']);
    expect(m.duplicates).toEqual(['cell']);
  });
});

describe('importLocalFiles', () => {
  it('copies the files, hashes them, and records pinned files and readiness', async () => {
    const store = new MemoryStore();
    const r = await importLocalFiles([file('client_portal.dat', portal), file('client_cell_1.dat', cell), file('client_local_English.dat', local), file('client_highres.dat', highres), file('readme.txt', new Uint8Array(3))], { store, pins }, new AbortController().signal, false);
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.ignored).toEqual(['readme.txt']);
    expect(Buffer.from(store.get(dat('client_portal.dat'))!).equals(Buffer.from(portal))).toBe(true);
    expect(Buffer.from(store.get(dat('client_highres.dat'))!).equals(Buffer.from(highres))).toBe(true);
    const s = readState(store);
    expect(s.storagePersisted).toBe(false);
    expect(s.files.portal).toMatchObject({ source: 'local', complete: true, pinned: true, sha256: sha256Hex(portal) });
    expect(s.files.highres).toMatchObject({ complete: true, pinned: false });
    expect(bootReadiness(s)).toMatchObject({ ready: true, highres: true, unpinned: ['highres'] });
    expect(r.files.find((f) => f.role === 'portal')).toMatchObject({ status: 'imported', pinned: true });
    expect(store.open_.size).toBe(0);
  });

  it('ACCEPTS a valid file whose hash differs from the pin, recorded pinned:false', async () => {
    const store = new MemoryStore();
    const other = syntheticDat('cell', 200_000, 99); // valid header, different bytes
    const r = await importLocalFiles([file('client_portal.dat', portal), file('client_cell_1.dat', other), file('client_local_English.dat', local)], { store, pins }, new AbortController().signal);
    expect(r.ok).toBe(true);
    const s = readState(store);
    expect(s.files.cell).toMatchObject({ complete: true, pinned: false, sha256: sha256Hex(other) });
    expect(bootReadiness(s)).toMatchObject({ ready: true, unpinned: ['cell'] });
  });

  it('the real pins are used by default (synthetic bytes are unpinned)', async () => {
    const store = new MemoryStore();
    const r = await importLocalFiles([file('client_local_English.dat', local)], { store }, new AbortController().signal);
    expect(r.files.find((f) => f.role === 'local')).toMatchObject({ status: 'imported', pinned: false });
    expect(readState(store, DAT_PINS).files.local?.pinned).toBe(false);
  });

  it('gives a per-file error for missing, empty, truncated and mis-named required files', async () => {
    const store = new MemoryStore();
    const truncatedCell = cell.slice(0, 150_000); // header still says 200000
    const r = await importLocalFiles([
      file('client_portal.dat', new Uint8Array(0)),
      file('client_cell_1.dat', truncatedCell),
      // client_local_English.dat not chosen
    ], { store, pins }, new AbortController().signal);
    expect(r.ok).toBe(false);
    const by = Object.fromEntries(r.files.map((f) => [f.role, f]));
    expect(by.portal).toMatchObject({ status: 'invalid', error: expect.stringMatching(/client_portal\.dat: the file is empty/) });
    expect(by.cell).toMatchObject({ status: 'invalid', error: expect.stringMatching(/truncated/) });
    expect(by.local).toMatchObject({ status: 'missing', error: expect.stringMatching(/client_local_English\.dat is required/) });
    expect(by.highres.status).toBe('absent');
    expect(r.error).toMatch(/empty[\s\S]*truncated[\s\S]*required/);
    // Nothing invalid was written.
    expect(store.get(dat('client_portal.dat'))).toBeUndefined();
    expect(store.get(dat('client_cell_1.dat'))).toBeUndefined();
    const wrongRole = await importLocalFiles([file('client_cell_1.dat', portal)], { store, pins }, new AbortController().signal);
    expect(wrongRole.files.find((f) => f.role === 'cell')).toMatchObject({ status: 'invalid', error: expect.stringMatching(/different game data file/) });
  });

  it('does NOT keep a file state.json calls complete but whose size on disk differs: it is reported damaged, so a repair cannot loop', async () => {
    const store = new MemoryStore();
    await importLocalFiles([file('client_portal.dat', portal), file('client_cell_1.dat', cell), file('client_local_English.dat', local)], { store, pins }, new AbortController().signal);
    store.set(dat('client_portal.dat'), portal.slice(0, portal.length - 7)); // truncated behind state.json's back
    const r = await importLocalFiles([file('client_cell_1.dat', cell)], { store, pins }, new AbortController().signal);
    expect(r.ok).toBe(false);
    expect(r.files.find((f) => f.role === 'portal')).toMatchObject({ status: 'missing', error: 'client_portal.dat on this device is damaged; choose it again' });
    expect(r.files.find((f) => f.role === 'local')?.status).toBe('kept');
    // Supplying the damaged file repairs it.
    const fixed = await importLocalFiles([file('client_portal.dat', portal)], { store, pins }, new AbortController().signal);
    expect(fixed.ok).toBe(true);
  });

  it('keeps files imported earlier, so the player can add a missing one later', async () => {
    const store = new MemoryStore();
    const first = await importLocalFiles([file('client_portal.dat', portal), file('client_cell_1.dat', cell)], { store, pins }, new AbortController().signal);
    expect(first.ok).toBe(false);
    const second = await importLocalFiles([file('client_local_English.dat', local)], { store, pins }, new AbortController().signal);
    expect(second.ok).toBe(true);
    expect(second.files.find((f) => f.role === 'portal')?.status).toBe('kept');
    expect(bootReadiness(readState(store)).ready).toBe(true);
  });

  it('a read error mid-copy deletes the partial file and says the file could not be read', async () => {
    const store = new MemoryStore();
    // A file bigger than one 8 MiB copy chunk whose second chunk cannot be read.
    const big = syntheticDat('portal', 9 * 1024 * 1024, 7);
    const flakyBig: LocalFileLike = { name: 'client_portal.dat', size: big.length, slice: (s = 0, e = big.length) => ({ arrayBuffer: async () => { if (s >= 8 * 1024 * 1024) throw new DOMException('gone', 'NotReadableError'); return big.slice(s, e).buffer; } }) };
    const r = await importLocalFiles([flakyBig, file('client_cell_1.dat', cell), file('client_local_English.dat', local)], { store, pins }, new AbortController().signal);
    expect(r.ok).toBe(false);
    expect(r.files.find((f) => f.role === 'portal')).toMatchObject({ status: 'invalid', error: expect.stringMatching(/could not be read/) });
    expect(store.get(dat('client_portal.dat'))).toBeUndefined();
    const s = readState(store);
    expect(s.files.portal).toMatchObject({ complete: false, error: expect.stringMatching(/could not be read/) });
    expect(s.files.cell?.complete).toBe(true);
    expect(store.open_.size).toBe(0);
  });

  it('refuses when storage is short, before writing', async () => {
    const store = new MemoryStore();
    const r = await importLocalFiles([file('client_portal.dat', portal)], { store, pins, estimate: async () => ({ quota: 1000, usage: 0 }) }, new AbortController().signal);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Not enough storage space/);
    expect(store.get(dat('client_portal.dat'))).toBeUndefined();
  });

  it('a failed re-import leaves the previous good file and its record intact', async () => {
    const store = new MemoryStore();
    const good = syntheticDat('portal', 9 * 1024 * 1024, 7);
    const first = await importLocalFiles([file('client_portal.dat', good)], { store, pins }, new AbortController().signal);
    expect(first.files.find((f) => f.role === 'portal')?.status).toBe('imported');
    const goodSha = sha256Hex(good);
    const other = syntheticDat('portal', 9 * 1024 * 1024, 8);
    const flaky: LocalFileLike = { name: 'client_portal.dat', size: other.length, slice: (s = 0, e = other.length) => ({ arrayBuffer: async () => { if (s >= 8 * 1024 * 1024) throw new DOMException('gone', 'NotReadableError'); return other.slice(s, e).buffer; } }) };
    const r = await importLocalFiles([flaky], { store, pins }, new AbortController().signal);
    expect(r.files.find((f) => f.role === 'portal')).toMatchObject({ status: 'invalid', error: expect.stringMatching(/could not be read/) });
    expect(sha256Hex(store.get(dat('client_portal.dat'))!)).toBe(goodSha);
    expect(readState(store).files.portal).toMatchObject({ complete: true, sha256: goodSha, error: null });
    expect(store.get([...OPFS_WORK_DIR, importNameFor('client_portal.dat')].join('/'))).toBeUndefined();
    expect(store.open_.size).toBe(0);
  });

  it('valid files not copied because storage is short say so (not "missing")', async () => {
    const store = new MemoryStore();
    const r = await importLocalFiles([file('client_portal.dat', portal), file('client_cell_1.dat', cell), file('client_local_English.dat', local)], { store, pins, estimate: async () => ({ quota: 1000, usage: 0 }) }, new AbortController().signal);
    expect(r.ok).toBe(false);
    for (const role of ['portal', 'cell', 'local']) {
      expect(r.files.find((f) => f.role === role)).toMatchObject({ status: 'not-copied', error: expect.stringMatching(/was not copied: there is not enough storage space/) });
    }
    expect(r.error).toMatch(/Not enough storage space/);
  });

  it('a cancelled import reports the stopped and the never-started files as not copied, and keeps what is there', async () => {
    const store = new MemoryStore();
    await importLocalFiles([file('client_local_English.dat', local)], { store, pins }, new AbortController().signal);
    const big = syntheticDat('portal', 9 * 1024 * 1024, 9);
    const stop = new AbortController();
    const r = await importLocalFiles([file('client_portal.dat', big), file('client_cell_1.dat', cell)], { store, pins, onProgress: (p) => { if (p.bytesDone > 0) stop.abort(); } }, stop.signal);
    expect(r.ok).toBe(false);
    expect(r.status).toBe('cancelled');
    expect(r.files.find((f) => f.role === 'portal')).toMatchObject({ status: 'not-copied', error: expect.stringMatching(/stopped before it finished/) });
    expect(r.files.find((f) => f.role === 'cell')).toMatchObject({ status: 'not-copied', error: expect.stringMatching(/stopped before this file/) });
    expect(r.files.find((f) => f.role === 'local')?.status).toBe('kept');
    expect(store.get(dat('client_portal.dat'))).toBeUndefined();
    expect(store.get([...OPFS_WORK_DIR, importNameFor('client_portal.dat')].join('/'))).toBeUndefined();
  });

  it('an invalid optional client_highres.dat is reported but does not fail the import', async () => {
    const store = new MemoryStore();
    const r = await importLocalFiles([file('client_portal.dat', portal), file('client_cell_1.dat', cell), file('client_local_English.dat', local), file('client_highres.dat', new Uint8Array(0))], { store, pins }, new AbortController().signal);
    expect(r.ok).toBe(true);
    expect(r.files.find((f) => f.role === 'highres')).toMatchObject({ status: 'invalid', error: expect.stringMatching(/empty/) });
    expect(bootReadiness(readState(store))).toMatchObject({ ready: true, highres: false });
  });

  it('without an atomic rename the precheck reserves a second copy, so a tight quota keeps the old file', async () => {
    for (const canMove of [false, true]) {
      const store = new MemoryStore();
      const good = syntheticDat('portal', 9 * 1024 * 1024, 7);
      await importLocalFiles([file('client_portal.dat', good)], { store, pins }, new AbortController().signal);
      const other = syntheticDat('portal', 9 * 1024 * 1024, 8);
      store.canMove = canMove;
      // Room for the import copy plus the precheck margin, but not for a second copy.
      store.quota = store.usedBytes() + other.length + STORAGE_MARGIN_BYTES + 1024 * 1024;
      const estimate = async () => ({ quota: store.quota!, usage: store.usedBytes() });
      const r = await importLocalFiles([file('client_portal.dat', other)], { store, pins, estimate }, new AbortController().signal);
      const portalOutcome = r.files.find((f) => f.role === 'portal')!;
      if (canMove) {
        expect(portalOutcome.status).toBe('imported'); // control: a rename needs no extra room
        expect(sha256Hex(store.get(dat('client_portal.dat'))!)).toBe(sha256Hex(other));
      } else {
        expect(portalOutcome).toMatchObject({ status: 'not-copied', error: expect.stringMatching(/not enough storage space/) });
        expect(sha256Hex(store.get(dat('client_portal.dat'))!)).toBe(sha256Hex(good));
        expect(readState(store).files.portal).toMatchObject({ complete: true, sha256: sha256Hex(good) });
      }
      expect(store.get([...OPFS_WORK_DIR, importNameFor('client_portal.dat')].join('/'))).toBeUndefined();
    }
  });
});

