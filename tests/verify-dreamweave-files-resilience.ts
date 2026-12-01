/**
 * DreamWeave game files: failure handling of the mega pipeline. Storage that
 * runs out, tabs that die between a write and its flush or between a flush
 * and the state save (MemoryStore commits only on flush and crash() drops the
 * rest), spool cleanup and the 14-day sweep, permanent mega answers, a host
 * that stalls, and a plan that would read past the forbidden entry.
 */
import { describe, expect, it } from 'vitest';
import { MegaDownload, type MegaDownloadDeps } from '../packages/renderer/src/dreamweave/files/megaDownload.js';
import { sweepWorkDir } from '../packages/renderer/src/dreamweave/files/sweep.js';
import { JOURNAL_FILE_NAME, OPFS_DATS_DIR, OPFS_WORK_DIR, STATE_FILE_NAME, importNameFor, spoolNameFor, type ArchiveEntryPin } from '../packages/renderer/src/dreamweave/files/pins.js';
import { parseDatState, type DatStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';
import { doneBytes } from '../packages/renderer/src/dreamweave/files/rangePlan.js';
import type { AcquisitionProgress } from '../packages/renderer/src/dreamweave/files/types.js';
import { MemoryStore, fakeMega, sha256Hex, syntheticArchive, type FakeMega, type SyntheticArchive } from './_harness/dreamweave-files-fixtures.js';

const RANGE = 64 * 1024;
const dat = (name: string) => [...OPFS_DATS_DIR, name].join('/');
const work = (name: string) => [...OPFS_WORK_DIR, name].join('/');
const DAY = 24 * 60 * 60 * 1000;

function deps(a: SyntheticArchive, store: MemoryStore, mega: FakeMega, extra: Partial<MegaDownloadDeps> = {}): MegaDownloadDeps {
  return {
    store, fetch: mega.fetch, archive: a.config,
    resolveTarget: async () => ({ url: 'https://gfs.example.invalid/dl/test', size: a.cipher.length }),
    progressIntervalMs: 0, retryDelayMs: 1, ...extra,
  };
}
const totalCompressed = (a: SyntheticArchive) => a.config.entries.reduce((n, e) => n + e.compressedSize, 0);
const readState = (store: MemoryStore, a: SyntheticArchive): DatStateV1 => {
  const r = parseDatState(new TextDecoder().decode(store.get(dat(STATE_FILE_NAME))!), a.config.pins);
  if (!r.ok) throw new Error(r.error);
  return r.state;
};
const dataBytes = (a: SyntheticArchive, m: FakeMega) => {
  const headers = new Set(a.config.entries.map((e) => e.localOffset));
  return m.requests.filter((q) => !headers.has(q.start) && q.status === 206).reduce((n, q) => n + (q.end - q.start), 0);
};
/** Compressed bytes state.json says are already safe (complete entries, finished ranges). */
const doneInState = (s: DatStateV1, a: SyntheticArchive, range = RANGE) => a.config.entries.reduce((n, e) => {
  const f = s.files[e.role];
  if (f?.complete) return n + e.compressedSize;
  return n + (f?.resume ? doneBytes(new Set(f.resume.rangesDone), e.compressedSize, range) : 0);
}, 0);
function expectFilesMatch(a: SyntheticArchive, store: MemoryStore) {
  expect(sha256Hex(store.get(dat('client_local_English.dat'))!)).toBe(sha256Hex(a.dats.local));
  expect(sha256Hex(store.get(dat('client_cell_1.dat'))!)).toBe(sha256Hex(a.dats.cell));
  expect(sha256Hex(store.get(dat('client_portal.dat'))!)).toBe(sha256Hex(a.dats.portal));
}

/**
 * The resume invariant, checked against COMMITTED (crash-surviving) bytes at
 * every state.json write: a listed range's bytes are durably in the spool and
 * are the right bytes; a file marked complete is durably whole and correct.
 */
function invariantWatch(a: SyntheticArchive, store: MemoryStore): string[] {
  const violations: string[] = [];
  const byRole = new Map(a.config.entries.map((e) => [e.role, e] as const));
  store.hooks.beforeWriteText = (path, text) => {
    if (path !== dat(STATE_FILE_NAME)) return;
    const parsed = parseDatState(text, a.config.pins);
    if (!parsed.ok) { violations.push(`invalid state: ${parsed.error}`); return; }
    for (const [role, f] of Object.entries(parsed.state.files)) {
      const e = byRole.get(role as ArchiveEntryPin['role']);
      if (!e || !f) continue;
      if (f.complete) {
        const c = store.committed(dat(e.name));
        if (!c || c.length !== e.uncompressedSize || sha256Hex(c) !== a.config.pins[e.role]!.sha256) violations.push(`${e.name} marked complete but not durably whole`);
        continue;
      }
      if (!f.resume) continue;
      const spool = store.committed(work(spoolNameFor(e.name)));
      const start = a.dataStarts[e.name];
      for (const i of f.resume.rangesDone) {
        const s = i * f.resume.rangeSize;
        const t = Math.min(e.compressedSize, s + f.resume.rangeSize);
        const want = a.plainZip.subarray(start + s, start + t);
        if (!spool || spool.length < t || !Buffer.from(spool.subarray(s, t)).equals(Buffer.from(want))) {
          violations.push(`${e.name} range ${i} listed but not durably in the spool`);
        }
      }
    }
  };
  return violations;
}

describe('storage runs out mid-download', () => {
  it('keeps the spool and resume record, says so, and a second run finishes without refetching', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    // Room for every spool plus local and part of cell: the cell output write runs out.
    store.quota = totalCompressed(a) + a.dats.local.length + (a.dats.cell.length >> 1) + 50_000;
    const r1 = await new MegaDownload(deps(a, store, fakeMega(a.cipher)), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    expect(r1.ok).toBe(false);
    expect(r1.error).toMatch(/^Ran out of storage space while writing client_\w+\.dat \(QuotaExceededError\)\. Free up disk space\. Start the download again; it continues where it stopped\.$/);
    const s1 = readState(store, a);
    const failed = Object.values(s1.files).find((f) => f?.error)!;
    expect(failed.error).toMatch(/storage space/);
    expect(failed.resume?.rangesDone.length ?? 0).toBeGreaterThan(0);
    expect(store.get(work(spoolNameFor(failed.name)))!.length).toBeGreaterThan(0);
    expect(store.open_.size).toBe(0);

    store.quota = null; // the player freed space
    const done1 = doneInState(s1, a);
    const mega2 = fakeMega(a.cipher);
    const r2 = await new MegaDownload(deps(a, store, mega2), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    expect(r2.error).toBeUndefined();
    expect(r2.ok).toBe(true);
    expectFilesMatch(a, store);
    expect(dataBytes(a, mega2)).toBe(totalCompressed(a) - done1);
  });
});

describe('other storage write failures', () => {
  it('a write refused for another reason gets the generic storage message with its cause, and keeps the spool', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    let once = true;
    store.hooks.failWrite = (path) => (path === dat('client_cell_1.dat') && once ? ((once = false), new DOMException('locked', 'NoModificationAllowedError')) : null);
    const r1 = await new MegaDownload(deps(a, store, fakeMega(a.cipher)), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    expect(r1.error).toBe("Could not write client_cell_1.dat to this browser's storage (NoModificationAllowedError). Start the download again; it continues where it stopped.");
    const s1 = readState(store, a);
    expect(s1.files.cell?.resume?.rangesDone.length ?? 0).toBeGreaterThan(0);
    expect(store.get(work(spoolNameFor('client_cell_1.dat')))).toBeDefined();
    const r2 = await new MegaDownload(deps(a, store, fakeMega(a.cipher)), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    expect(r2.ok).toBe(true);
    expectFilesMatch(a, store);
  });
});

describe('crash injection (tab dies at the worst moment)', () => {
  for (const when of ['after a spool write, before its flush', 'after a spool flush, before the state save'] as const) {
    it(`${when}: state never lists a range the disk does not have; resume refetches it and the hash passes`, async () => {
      const a = syntheticArchive();
      const store = new MemoryStore();
      const violations = invariantWatch(a, store);
      const kill = new AbortController();
      const target = work(spoolNameFor('client_portal.dat'));
      const crash = (path: string, n: number) => { if (path === target && n === 3 && !store.crashed) { store.crash(); kill.abort(); } };
      if (when.startsWith('after a spool write')) store.hooks.beforeFlush = crash; else store.hooks.afterFlush = crash;
      const r1 = await new MegaDownload(deps(a, store, fakeMega(a.cipher)), { consent: true, rangeSize: RANGE, concurrency: 1 }).run(kill.signal);
      expect(r1.ok).toBe(false);

      const after = store.restarted();
      const v2 = invariantWatch(a, after);
      // Check the surviving state itself, then finish the job in the "new tab".
      after.hooks.beforeWriteText?.(dat(STATE_FILE_NAME), new TextDecoder().decode(after.get(dat(STATE_FILE_NAME))!));
      const portalRanges = readState(after, a).files.portal?.resume?.rangesDone ?? [];
      expect(portalRanges).not.toContain(2); // the third portal range was never safe
      const mega2 = fakeMega(a.cipher);
      const r2 = await new MegaDownload(deps(a, after, mega2), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
      expect(r2.error).toBeUndefined();
      expect(r2.ok).toBe(true);
      expectFilesMatch(a, after);
      const portalStart = a.dataStarts['client_portal.dat'];
      expect(mega2.requests.some((q) => q.start === portalStart + 2 * RANGE)).toBe(true);
      expect([...violations, ...v2]).toEqual([]);
    });
  }

  it('a clean run never violates the invariant at any state write', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    const violations = invariantWatch(a, store);
    const r = await new MegaDownload(deps(a, store, fakeMega(a.cipher)), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    expect(r.ok).toBe(true);
    expect(violations).toEqual([]);
  });

  it('a file marked complete survives a crash right after that save', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    const kill = new AbortController();
    store.hooks.beforeWriteText = (path, text) => {
      if (path === dat(STATE_FILE_NAME) && /"complete": true/.test(text) && !store.crashed) queueMicrotask(() => { store.crash(); kill.abort(); });
    };
    await new MegaDownload(deps(a, store, fakeMega(a.cipher)), { consent: true, rangeSize: RANGE }).run(kill.signal);
    const after = store.restarted();
    const s = readState(after, a);
    for (const e of a.config.entries) {
      if (s.files[e.role]?.complete) expect(sha256Hex(after.get(dat(e.name))!)).toBe(a.config.pins[e.role]!.sha256);
    }
  });
});

describe('spool cleanup', () => {
  it('a spool left beside a complete file is removed on the next run', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    await new MegaDownload(deps(a, store, fakeMega(a.cipher)), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    store.set(work(spoolNameFor('client_portal.dat')), new Uint8Array(1000)); // planted
    const r = await new MegaDownload(deps(a, store, fakeMega(a.cipher)), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    expect(r.ok).toBe(true);
    expect(store.get(work(spoolNameFor('client_portal.dat')))).toBeUndefined();
  });

  it('sweepWorkDir removes spools of complete files and unknown files, keeps the journal and a fresh partial spool, expires a 14-day-old one', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    const kill = new AbortController();
    // Cancel as soon as local has finished: files inflate in order, so portal is still unfinished. (A cancel stops the
    // inflate at once, so a cancel by bytes served does not guarantee local finished first.)
    const onProgress = (p: AcquisitionProgress) => { if (p.perFile.some((f) => f.role === 'local' && f.phase === 'done')) kill.abort(); };
    await new MegaDownload(deps(a, store, fakeMega(a.cipher), { onProgress }), { consent: true, rangeSize: RANGE }).run(kill.signal);
    const before = readState(store, a);
    expect(before.files.local?.complete).toBe(true);
    expect(before.files.portal?.complete).toBe(false);
    store.set(work(spoolNameFor('client_local_English.dat')), new Uint8Array(10)); // complete role
    store.set(work(importNameFor('client_cell_1.dat')), new Uint8Array(10)); // interrupted import copy
    store.set(work('client_portal.dat.part'), new Uint8Array(10)); // unknown name

    const fresh = await sweepWorkDir(store, { archive: a.config, now: () => Date.now() + 1 * DAY });
    expect(fresh.removed.sort()).toEqual([importNameFor('client_cell_1.dat'), 'client_portal.dat.part', spoolNameFor('client_local_English.dat')].sort());
    expect(fresh.expired).toEqual([]);
    expect(store.get(work(spoolNameFor('client_portal.dat')))).toBeDefined();
    expect(store.get(work(JOURNAL_FILE_NAME))).toBeDefined();

    // An old mtime alone is not abandonment: state.json was written recently.
    store.files.get(work(spoolNameFor('client_portal.dat')))!.mtime = Date.now() - 20 * DAY;
    const recent = await sweepWorkDir(store, { archive: a.config, now: () => Date.now() });
    expect(recent.expired).toEqual([]);
    expect(store.get(work(spoolNameFor('client_portal.dat')))).toBeDefined();

    const stale = await sweepWorkDir(store, { archive: a.config, now: () => Date.now() + 15 * DAY });
    expect(stale.expired).toContain('portal');
    expect(store.get(work(spoolNameFor('client_portal.dat')))).toBeUndefined();
    expect(store.get(dat('client_portal.dat'))).toBeUndefined();
    const s = readState(store, a);
    expect(s.files.portal).toBeUndefined();
    expect(s.files.local?.complete).toBe(true);
    expect(store.get(work(JOURNAL_FILE_NAME))).toBeDefined();
  });
});

describe('permanent mega answers', () => {
  it('a removed link is reported in mega\'s own words after ONE g call, not retried as a connection problem', async () => {
    const a = syntheticArchive();
    const mega = fakeMega(a.cipher, { api: () => [-9] });
    const r = await new MegaDownload(deps(a, new MemoryStore(), mega, { resolveTarget: undefined }), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    expect(r.ok).toBe(false);
    expect(r.error).toBe('the archive is no longer on mega (link removed)');
    expect(mega.apiCalls).toBe(1);
    expect(mega.requests).toEqual([]);
  });

  it('a changed archive size is permanent too', async () => {
    const a = syntheticArchive();
    const mega = fakeMega(a.cipher, { api: () => [{ s: 123, g: 'http://gfs.example.invalid/dl/x' }] });
    const r = await new MegaDownload(deps(a, new MemoryStore(), mega, { resolveTarget: undefined }), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    expect(r.error).toMatch(/^the archive on mega is 123 bytes, expected \d+: it has changed, so DreamWeave will not use it$/);
    expect(mega.apiCalls).toBe(1);
  });
});

describe('stall watchdog', () => {
  it('a body that stops sending is abandoned and retried', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    const mega = fakeMega(a.cipher, { stallOn: (_s, _e, n) => n === 5 });
    const r = await new MegaDownload(deps(a, store, mega, { stallTimeoutMs: 100 }), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expectFilesMatch(a, store);
    const stalled = mega.requests[5];
    expect(mega.requests.filter((q) => q.start === stalled.start).length).toBe(2);
  });

  it('time spent paused does not count as a stall', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    const mega = fakeMega(a.cipher, { chunk: 8192 });
    const dl = new MegaDownload(deps(a, store, mega, { stallTimeoutMs: 100 }), { consent: true, rangeSize: RANGE, concurrency: 2 });
    const run = dl.run(new AbortController().signal);
    while (mega.served < 100_000) await new Promise((r) => setTimeout(r, 1));
    dl.pause();
    await new Promise((r) => setTimeout(r, 400));
    dl.resume();
    const r = await run;
    expect(r.ok).toBe(true);
    const starts = mega.requests.map((q) => q.start);
    expect(new Set(starts).size).toBe(starts.length); // no range was retried
  });
});

describe('pause during network waits', () => {
  it('a pause while response headers are pending is not a stall', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    let dl!: MegaDownload;
    const mega = fakeMega(a.cipher, {
      onRequest: (n) => { if (n === 4) { dl.pause(); setTimeout(() => dl.resume(), 500); } },
      headerDelayMs: (n) => (n === 4 ? 300 : 0),
    });
    dl = new MegaDownload(deps(a, store, mega, { stallTimeoutMs: 100 }), { consent: true, rangeSize: RANGE, concurrency: 1 });
    const r = await dl.run(new AbortController().signal);
    expect(r.ok).toBe(true);
    const starts = mega.requests.map((q) => q.start);
    expect(new Set(starts).size).toBe(starts.length);
  });

  it('a pause while a body read is pending is not a stall', async () => {
    const a = syntheticArchive();
    const store = new MemoryStore();
    let dl!: MegaDownload;
    const mega = fakeMega(a.cipher, {
      chunkDelayMs: (n, i) => {
        if (n === 4 && i === 1) { setTimeout(() => dl.pause(), 50); setTimeout(() => dl.resume(), 500); return 300; }
        return 0;
      },
    });
    dl = new MegaDownload(deps(a, store, mega, { stallTimeoutMs: 100 }), { consent: true, rangeSize: RANGE, concurrency: 1 });
    const r = await dl.run(new AbortController().signal);
    expect(r.ok).toBe(true);
    const starts = mega.requests.map((q) => q.start);
    expect(new Set(starts).size).toBe(starts.length);
  });
});

describe('expired download URL', () => {
  it('late 403s from the old URL do not throw away the fresh one', async () => {
    const a = syntheticArchive();
    let resolves = 0;
    const mega = fakeMega(a.cipher, {
      statusForUrl: (url) => (url.endsWith('/dl/1') ? 403 : null),
      headerDelayMs: (n) => (n < 6 ? n * 20 : 0),
    });
    const r = await new MegaDownload(deps(a, new MemoryStore(), mega, {
      resolveTarget: async () => ({ url: `https://gfs.example.invalid/dl/${++resolves}`, size: a.cipher.length }),
    }), { consent: true, rangeSize: RANGE, concurrency: 6 }).run(new AbortController().signal);
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(resolves).toBe(2);
  });
});

describe('forbidden range', () => {
  it('a plan that would read past the forbidden offset is refused and nothing past it is requested', async () => {
    const a = syntheticArchive();
    const forbidden = a.config.forbiddenFromOffset;
    // A (misconfigured) entry whose header probe must grow past the limit.
    const entries: ArchiveEntryPin[] = [{ role: 'local', name: 'client_local_English.dat', localOffset: forbidden, compressedSize: 10, uncompressedSize: 10, method: 8 }];
    const mega = fakeMega(a.cipher);
    const r = await new MegaDownload(deps(a, new MemoryStore(), mega, { archive: { ...a.config, entries, forbiddenFromOffset: forbidden + 40 } }), { consent: true, rangeSize: RANGE }).run(new AbortController().signal);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/refusing to fetch/);
    for (const q of mega.requests) expect(q.end).toBeLessThanOrEqual(forbidden + 40);
  });
});
