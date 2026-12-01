/**
 * DreamWeave game files: the whole mega pipeline (ranged GET window, AES-CTR
 * seek, spool, inflate, incremental SHA-256, pin check, state.json) against a
 * synthetic archive served by a fake mega host into an in-memory store.
 * Covers resume after an interruption, the hash-mismatch path, torn
 * state.json, the storage precheck, pause/resume and the forbidden entry.
 */
import { describe, expect, it } from 'vitest';
import { MegaDownload, discardPartialDownloads, type MegaDownloadDeps } from '../packages/renderer/src/dreamweave/files/megaDownload.js';
import { OPFS_DATS_DIR, OPFS_WORK_DIR, STATE_FILE_NAME, spoolNameFor } from '../packages/renderer/src/dreamweave/files/pins.js';
import { bootReadiness, parseDatState } from '../packages/renderer/src/dreamweave/files/state.js';
import { JOURNAL_FILE_NAME } from '../packages/renderer/src/dreamweave/files/stateKeeper.js';
import type { AcquisitionProgress } from '../packages/renderer/src/dreamweave/files/types.js';
import { MemoryStore, fakeMega, sha256Hex, syntheticArchive, type FakeMega, type SyntheticArchive } from './_harness/dreamweave-files-fixtures.js';

const RANGE = 64 * 1024;
const dat = (name: string) => [...OPFS_DATS_DIR, name].join('/');
const work = (name: string) => [...OPFS_WORK_DIR, name].join('/');

function deps(a: SyntheticArchive, store: MemoryStore, mega: FakeMega, extra: Partial<MegaDownloadDeps> = {}): MegaDownloadDeps {
  return {
    store, fetch: mega.fetch, archive: a.config,
    resolveTarget: async () => ({ url: 'https://gfs.example.invalid/dl/test', size: a.cipher.length }),
    progressIntervalMs: 0, retryDelayMs: 1, ...extra,
  };
}

function dataRequests(a: SyntheticArchive, mega: FakeMega) {
  // Header probes start exactly at a local-header offset; everything else is data.
  const headerOffsets = new Set(a.config.entries.map((e) => e.localOffset));
  return mega.requests.filter((r) => !headerOffsets.has(r.start) && r.status === 206);
}

function expectFilesMatch(a: SyntheticArchive, store: MemoryStore) {
  expect(sha256Hex(store.get(dat('client_local_English.dat'))!)).toBe(sha256Hex(a.dats.local));
  expect(sha256Hex(store.get(dat('client_cell_1.dat'))!)).toBe(sha256Hex(a.dats.cell));
  expect(sha256Hex(store.get(dat('client_portal.dat'))!)).toBe(sha256Hex(a.dats.portal));
}

describe('MegaDownload: full run', () => {
  it('downloads, decrypts, inflates and verifies all three files, and writes state.json', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    const mega = fakeMega(a.cipher);
    const progress: AcquisitionProgress[] = [];
    const dl = new MegaDownload(deps(a, store, mega, { onProgress: (p) => progress.push(p) }), { consent: true, rangeSize: RANGE, concurrency: 6 });
    const r = await dl.run(new AbortController().signal, true);
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expectFilesMatch(a, store);

    // state.json validates against the (synthetic) pins and says ready.
    const parsed = parseDatState(new TextDecoder().decode(store.get(dat(STATE_FILE_NAME))!), a.config.pins);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.state.storagePersisted).toBe(true);
    for (const role of ['local', 'cell', 'portal'] as const) {
      expect(parsed.state.files[role]).toMatchObject({ complete: true, pinned: true, source: 'mega', resume: null, sha256: a.config.pins[role]!.sha256 });
    }
    expect(bootReadiness(parsed.state).ready).toBe(true);

    // Spools are gone, no handle is left open, and the dats dir holds exactly the layout.
    for (const e of a.config.entries) expect(store.get(work(spoolNameFor(e.name)))).toBeUndefined();
    expect(store.open_.size).toBe(0);
    const inDats = [...store.files.keys()].filter((k) => k.startsWith(OPFS_DATS_DIR.join('/') + '/')).map((k) => k.split('/').pop()).sort();
    expect(inDats).toEqual(['client_cell_1.dat', 'client_local_English.dat', 'client_portal.dat', 'state.json']);

    // Only the three entries were fetched: nothing at or past acclient.exe, and no byte twice.
    for (const q of mega.requests) expect(q.end).toBeLessThanOrEqual(a.config.forbiddenFromOffset);
    const dataBytes = dataRequests(a, mega).reduce((n, q) => n + (q.end - q.start), 0);
    expect(dataBytes).toBe(a.config.entries.reduce((n, e) => n + e.compressedSize, 0));

    const last = progress.at(-1)!;
    expect(last.status).toBe('complete');
    expect(last.bytesDone).toBe(last.bytesTotal);
    expect(last.perFile.map((f) => f.phase)).toEqual(['done', 'done', 'done']);
  });

  it('keeps no more than `concurrency` ranges in flight', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    let inFlight = 0;
    let peak = 0;
    const base = fakeMega(a.cipher);
    const slow = { ...base, fetch: async (u: string, i?: RequestInit) => {
      inFlight++; peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      try { const res = await base.fetch(u, i); await new Promise((r) => setTimeout(r, 2)); return res; } finally { inFlight--; }
    } };
    const r = await new MegaDownload(deps(a, store, slow as FakeMega), { consent: true, rangeSize: RANGE, concurrency: 3 }).run(new AbortController().signal);
    expect(r.ok).toBe(true);
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
  });

  it('refuses to start without consent', () => {
    const a = syntheticArchive();
    expect(() => new MegaDownload(deps(a, new MemoryStore(), fakeMega(a.cipher)), { consent: false as unknown as true })).toThrow(/consent/);
  });

  it('retries a transient storage-host error and still finishes', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    let failed = 0;
    const mega = fakeMega(a.cipher, { failWith: () => (failed++ < 3 ? 503 : null) });
    const r = await new MegaDownload(deps(a, store, mega), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    expect(r.ok).toBe(true);
    expectFilesMatch(a, store);
  });

  it('stops with a clear error when the host ignores Range (200) or the quota is used up (509)', async () => {
    for (const [status, msg] of [[200, /byte-range/], [509, /quota/]] as const) {
      const a = syntheticArchive();
      const r = await new MegaDownload(deps(a, new MemoryStore(), fakeMega(a.cipher, { failWith: () => status })), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(msg);
    }
  });
});

describe('MegaDownload: resume after interruption', () => {
  it('a killed run resumes from state.json, re-fetching at most the in-flight window', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    const total = a.config.entries.reduce((n, e) => n + e.compressedSize, 0);
    const concurrency = 4;

    // Run 1: "close the tab" once 60% of the data has been served.
    const kill = new AbortController();
    const mega1 = fakeMega(a.cipher, { onServed: (n) => { if (n > total * 0.6) kill.abort(); } });
    const r1 = await new MegaDownload(deps(a, store, mega1), { consent: true, rangeSize: RANGE, concurrency }).run(kill.signal);
    expect(r1.ok).toBe(false);
    expect(r1.status).toBe('cancelled');
    expect(store.open_.size).toBe(0);
    const mid = parseDatState(new TextDecoder().decode(store.get(dat(STATE_FILE_NAME))!), a.config.pins);
    expect(mid.ok).toBe(true);
    if (!mid.ok) return;
    expect(bootReadiness(mid.state).ready).toBe(false);

    // Run 2: a fresh downloader over the same storage.
    const mega2 = fakeMega(a.cipher);
    const prog: AcquisitionProgress[] = [];
    const r2 = await new MegaDownload(deps(a, store, mega2, { onProgress: (p) => prog.push(p) }), { consent: true, rangeSize: RANGE, concurrency }).run(new AbortController().signal);
    expect(r2.error).toBeUndefined();
    expect(r2.ok).toBe(true);
    expectFilesMatch(a, store);

    const run1Data = mega1.served; // body bytes the host sent in run 1, header probes included
    const run2Data = dataRequests(a, mega2).reduce((n, q) => n + (q.end - q.start), 0);
    const refetched = run1Data + run2Data - total;
    expect(refetched).toBeGreaterThanOrEqual(0);
    expect(refetched).toBeLessThanOrEqual(concurrency * RANGE + 1024 * 3); // the window (+ header probes of run 1)
    // Headers were not fetched again: dataStart was persisted.
    expect(mega2.requests.filter((q) => a.config.entries.some((e) => e.localOffset === q.start))).toEqual([]);
    expect(prog.at(-1)!.resumedBytes).toBe(total - run2Data);
  });

  it('falls back to the journal when state.json was torn mid-write', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    const total = a.config.entries.reduce((n, e) => n + e.compressedSize, 0);
    const kill = new AbortController();
    await new MegaDownload(deps(a, store, fakeMega(a.cipher, { onServed: (n) => { if (n > total * 0.5) kill.abort(); } })), { consent: true, rangeSize: RANGE }).run(kill.signal);
    const good = store.get(dat(STATE_FILE_NAME))!;
    store.set(dat(STATE_FILE_NAME), good.slice(0, good.length >> 1)); // torn
    expect(store.get(work(JOURNAL_FILE_NAME))).toBeDefined();
    const mega2 = fakeMega(a.cipher);
    const r = await new MegaDownload(deps(a, store, mega2), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    expect(r.ok).toBe(true);
    expectFilesMatch(a, store);
    expect(mega2.served).toBeLessThan(total * 0.75);
  });

  it('a spool that lost bytes only counts the ranges really on disk', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    const total = a.config.entries.reduce((n, e) => n + e.compressedSize, 0);
    const kill = new AbortController();
    await new MegaDownload(deps(a, store, fakeMega(a.cipher, { onServed: (n) => { if (n > total * 0.9) kill.abort(); } })), { consent: true, rangeSize: RANGE }).run(kill.signal);
    const sp = work(spoolNameFor('client_portal.dat'));
    const before = store.get(sp)!;
    store.set(sp, before.slice(0, RANGE)); // storage trimmed under us
    const r = await new MegaDownload(deps(a, store, fakeMega(a.cipher)), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    expect(r.ok).toBe(true);
    expectFilesMatch(a, store);
  });

  it('a different range size restarts the unfinished entry cleanly', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    const total = a.config.entries.reduce((n, e) => n + e.compressedSize, 0);
    const kill = new AbortController();
    await new MegaDownload(deps(a, store, fakeMega(a.cipher, { onServed: (n) => { if (n > total * 0.5) kill.abort(); } })), { consent: true, rangeSize: RANGE }).run(kill.signal);
    const r = await new MegaDownload(deps(a, store, fakeMega(a.cipher)), { consent: true, rangeSize: RANGE * 2 }).run(new AbortController().signal);
    expect(r.ok).toBe(true);
    expectFilesMatch(a, store);
  });

  it('a second run after completion fetches nothing', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    await new MegaDownload(deps(a, store, fakeMega(a.cipher)), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    const mega2 = fakeMega(a.cipher);
    const r = await new MegaDownload(deps(a, store, mega2), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    expect(r.ok).toBe(true);
    expect(mega2.requests).toEqual([]);
  });
});

describe('MegaDownload: verification failures', () => {
  it('a SHA-256 mismatch deletes the file and its spool and reports which file', async () => {
    const a = syntheticArchive();
    const pins = { ...a.config.pins, cell: { ...a.config.pins.cell!, sha256: '0'.repeat(64) } };
    const store = new MemoryStore();
    const r = await new MegaDownload(deps(a, store, fakeMega(a.cipher), { archive: { ...a.config, pins } }), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    expect(r.ok).toBe(false);
    expect(r.status).toBe('error');
    expect(r.error).toMatch(/client_cell_1\.dat .*does not match the expected file/);
    expect(store.get(dat('client_cell_1.dat'))).toBeUndefined();
    expect(store.get(work(spoolNameFor('client_cell_1.dat')))).toBeUndefined();
    const s = parseDatState(new TextDecoder().decode(store.get(dat(STATE_FILE_NAME))!), pins);
    expect(s.ok).toBe(true);
    if (!s.ok) return;
    expect(s.state.files.cell).toMatchObject({ complete: false, pinned: false, resume: null, sha256: sha256Hex(a.dats.cell) });
    expect(s.state.files.cell!.error).toMatch(/does not match/);
    // local verified before cell failed, and stays.
    expect(s.state.files.local).toMatchObject({ complete: true, pinned: true });
    expect(store.open_.size).toBe(0);
  });

  it('corrupt bytes from the host fail the inflate or the hash, never a "complete" file', async () => {
    const a = syntheticArchive();
    const bad = a.cipher.slice();
    const cell = a.config.entries.find((e) => e.role === 'cell')!;
    for (let i = 0; i < 64; i++) bad[cell.localOffset + 200_000 + i] ^= 0xff;
    const store = new MemoryStore();
    const r = await new MegaDownload(deps(a, store, fakeMega(bad)), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/client_cell_1\.dat/);
    expect(r.state?.files.cell?.complete).toBe(false);
    expect(store.get(dat('client_cell_1.dat'))).toBeUndefined();
  });

  it('an archive whose local header disagrees with the pin is refused before any data is fetched', async () => {
    const a = syntheticArchive();
    const entries = a.config.entries.map((e) => (e.role === 'portal' ? { ...e, compressedSize: e.compressedSize + 1 } : e));
    const mega = fakeMega(a.cipher);
    const r = await new MegaDownload(deps(a, new MemoryStore(), mega, { archive: { ...a.config, entries } }), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/no longer matches/);
    expect(dataRequests(a, mega)).toEqual([]);
  });

  it('the storage precheck refuses with a clear message and writes nothing big', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    const mega = fakeMega(a.cipher);
    const r = await new MegaDownload(deps(a, store, mega, { estimate: async () => ({ quota: 1_000_000, usage: 0 }) }), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Not enough storage space/);
    expect(mega.requests).toEqual([]);
  });
});

describe('MegaDownload: pause, throttle, discard', () => {
  it('pause stops network reads and resume finishes the job', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    const mega = fakeMega(a.cipher, { chunk: 8192 });
    const dl = new MegaDownload(deps(a, store, mega), { consent: true, rangeSize: RANGE, concurrency: 2 });
    const run = dl.run(new AbortController().signal);
    while (mega.served < 100_000) await new Promise((r) => setTimeout(r, 1));
    dl.pause();
    await new Promise((r) => setTimeout(r, 30));
    const atPause = mega.served;
    await new Promise((r) => setTimeout(r, 60));
    // At most one body chunk per open stream after the gate closes.
    expect(mega.served - atPause).toBeLessThanOrEqual(2 * 8192);
    expect(dl.progress().status).toBe('paused');
    dl.resume();
    const r = await run;
    expect(r.ok).toBe(true);
    expectFilesMatch(a, store);
  });

  it('a bandwidth cap slows the transfer', async () => {
    const a = syntheticArchive({ cell: 400_000, local: 100_000, portal: 400_000 });
    const store = new MemoryStore();
    const started = Date.now();
    const dl = new MegaDownload(deps(a, store, fakeMega(a.cipher)), { consent: true, rangeSize: RANGE, maxBytesPerSecond: 2_000_000 });
    const r = await dl.run(new AbortController().signal);
    const secs = (Date.now() - started) / 1000;
    expect(r.ok).toBe(true);
    const compressed = a.config.entries.reduce((n, e) => n + e.compressedSize, 0);
    // burst allowance is rate/4; anything faster than ~the cap would finish far sooner.
    expect(secs).toBeGreaterThan((compressed - 500_000) / 2_000_000 * 0.8);
  });

  it('a cancel while a file is inflating from the spool stops at once (bounded writes and time), and resumes later', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    const kill = new AbortController();
    const portal = dat('client_portal.dat');
    let writesAfterAbort = 0;
    let abortedAt = 0;
    store.hooks = {
      afterWrite: (k) => {
        if (k !== portal) return;
        if (kill.signal.aborted) { writesAfterAbort++; return; }
        abortedAt = Date.now();
        kill.abort();
      },
    };
    const r = await new MegaDownload(deps(a, store, fakeMega(a.cipher)), { consent: true, rangeSize: RANGE }).run(kill.signal);
    const tookMs = Date.now() - abortedAt;
    expect(r.status).toBe('cancelled');
    // Without the check the inflate writes the rest of the 2.6 MB file (dozens of chunks) after the cancel.
    expect(writesAfterAbort).toBeLessThanOrEqual(1);
    expect(tookMs).toBeLessThan(2_000);
    expect(store.get(portal)!.length).toBeLessThan(a.dats.portal.length);
    const s = parseDatState(new TextDecoder().decode(store.get(dat(STATE_FILE_NAME))!), a.config.pins);
    expect(s.ok && s.state.files.portal?.complete).toBe(false);
    store.hooks = {};
    const r2 = await new MegaDownload(deps(a, store, fakeMega(a.cipher)), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    expect(r2.ok).toBe(true);
    expectFilesMatch(a, store);
  });

  it('discardPartialDownloads removes spools and unfinished files but keeps finished ones', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    const kill = new AbortController();
    // Cancel as soon as local has finished: files inflate in order, so cell and portal are still unfinished. (A cancel
    // stops the inflate at once, so a cancel by bytes served does not guarantee local finished first.)
    const onProgress = (p: AcquisitionProgress) => { if (p.perFile.some((f) => f.role === 'local' && f.phase === 'done')) kill.abort(); };
    await new MegaDownload(deps(a, store, fakeMega(a.cipher), { onProgress }), { consent: true, rangeSize: RANGE }).run(kill.signal);
    await discardPartialDownloads(store, a.config);
    for (const e of a.config.entries) expect(store.get(work(spoolNameFor(e.name)))).toBeUndefined();
    const s = parseDatState(new TextDecoder().decode(store.get(dat(STATE_FILE_NAME))!), a.config.pins);
    expect(s.ok).toBe(true);
    if (!s.ok) return;
    expect(s.state.files.local?.complete).toBe(true);
    expect(s.state.files.portal).toBeUndefined();
    expect(store.get(dat('client_portal.dat'))).toBeUndefined();
  });
});
