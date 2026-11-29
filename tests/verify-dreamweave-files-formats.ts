/**
 * DreamWeave game files: zip local header, range planning, inflate, DAT
 * header validation and the state.json schema. Synthetic fixtures only.
 */
import { describe, expect, it } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { checkLocalHeaderAgainstPin, localHeaderLength, parseLocalHeader } from '../packages/renderer/src/dreamweave/files/zipLocalHeader.js';
import { assertAllowedRange, contiguousBytes, doneBytes, planEntryRanges, rangeCount } from '../packages/renderer/src/dreamweave/files/rangePlan.js';
import { inflateRaw } from '../packages/renderer/src/dreamweave/files/inflate.js';
import { validateDatHeader } from '../packages/renderer/src/dreamweave/files/datHeader.js';
import { bootReadiness, emptyState, parseDatState, serializeDatState, type DatStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';
import { ARCHIVE_ENTRIES, DAT_PINS, MEGA_ARCHIVE, REQUIRED_DAT_BYTES } from '../packages/renderer/src/dreamweave/files/pins.js';
import { checkStorage } from '../packages/renderer/src/dreamweave/files/storageCheck.js';
import { resolveMegaDownload } from '../packages/renderer/src/dreamweave/files/megaApi.js';
import { buildZip, syntheticDat } from './_harness/dreamweave-files-fixtures.js';

describe('pins', () => {
  it('entries never reach acclient.exe and add up to the archive layout', () => {
    for (const e of ARCHIVE_ENTRIES) expect(e.localOffset + 30 + e.name.length + e.compressedSize).toBeLessThanOrEqual(MEGA_ARCHIVE.forbiddenFromOffset);
    expect(ARCHIVE_ENTRIES.map((e) => e.role)).toEqual(['local', 'cell', 'portal']);
    expect(REQUIRED_DAT_BYTES).toBe(1_276_116_992);
    for (const e of ARCHIVE_ENTRIES) expect(DAT_PINS[e.role]!.size).toBe(e.uncompressedSize);
  });
});

describe('zip local header', () => {
  const data = new Uint8Array(randomBytes(5000));
  const { zip, entries } = buildZip([{ name: 'client_local_English.dat', data, extra: new Uint8Array(7) }]);

  it('reads name and extra lengths to find where data starts', () => {
    expect(localHeaderLength(zip.subarray(0, 29))).toBeNull();
    const h = parseLocalHeader(zip);
    expect(h.name).toBe('client_local_English.dat');
    expect(h.extraLength).toBe(7);
    expect(h.dataOffset).toBe(30 + 24 + 7);
    expect(h.dataOffset).toBe(entries[0].dataStart);
    expect(h.method).toBe(8);
    expect(h.uncompressedSize).toBe(5000);
  });

  it('rejects a truncated header and a bad signature', () => {
    expect(() => parseLocalHeader(zip.subarray(0, 40))).toThrow(/truncated/);
    const bad = zip.slice(0, 100);
    bad[0] = 0;
    expect(() => parseLocalHeader(bad)).toThrow(/signature/);
  });

  it('checks the header against its pin', () => {
    const h = parseLocalHeader(zip);
    const pin = { role: 'local' as const, name: 'client_local_English.dat', localOffset: 0, compressedSize: h.compressedSize, uncompressedSize: 5000, method: 8 as const };
    expect(() => checkLocalHeaderAgainstPin(h, pin)).not.toThrow();
    expect(() => checkLocalHeaderAgainstPin(h, { ...pin, compressedSize: 1 })).toThrow(/no longer matches/);
    expect(() => checkLocalHeaderAgainstPin({ ...h, flags: 8 }, pin)).toThrow(/data descriptor/);
    expect(() => checkLocalHeaderAgainstPin({ ...h, name: 'acclient.exe' }, pin)).toThrow(/name/);
  });
});

describe('range planning', () => {
  it('cuts an entry into fixed ranges with the tail short', () => {
    const r = planEntryRanges(1000, 25, 10, new Set(), 10_000);
    expect(r).toEqual([
      { index: 0, start: 1000, end: 1010, spoolOffset: 0 },
      { index: 1, start: 1010, end: 1020, spoolOffset: 10 },
      { index: 2, start: 1020, end: 1025, spoolOffset: 20 },
    ]);
    expect(rangeCount(25, 10)).toBe(3);
  });

  it('skips finished ranges and reports the contiguous prefix', () => {
    const done = new Set([0, 2]);
    expect(planEntryRanges(0, 25, 10, done, 100).map((x) => x.index)).toEqual([1]);
    expect(contiguousBytes(done, 25, 10)).toBe(10);
    expect(contiguousBytes(new Set([0, 1, 2]), 25, 10)).toBe(25);
    expect(doneBytes(done, 25, 10)).toBe(15);
  });

  it('refuses any range that reaches the forbidden offset', () => {
    expect(() => planEntryRanges(90, 20, 8, new Set(), 100)).toThrow(/never downloads/);
    expect(() => assertAllowedRange(0, 101, 100)).toThrow();
    expect(() => assertAllowedRange(0, 100, 100)).not.toThrow();
  });

  it('the real portal plan at 8 MiB is 48 ranges and stops before acclient.exe', () => {
    const portal = ARCHIVE_ENTRIES.find((e) => e.role === 'portal')!;
    const plan = planEntryRanges(portal.localOffset + 30 + portal.name.length, portal.compressedSize, 8 * 1024 * 1024, new Set(), MEGA_ARCHIVE.forbiddenFromOffset);
    expect(plan.length).toBe(48);
    expect(plan.at(-1)!.end).toBeLessThanOrEqual(MEGA_ARCHIVE.forbiddenFromOffset);
  });
});

describe('inflateRaw (DecompressionStream deflate-raw)', () => {
  const plain = syntheticDat('cell', 700_000, 5);
  const comp = new Uint8Array(deflateRawSync(plain));
  const feeder = (bytes: Uint8Array, step: number) => {
    let p = 0;
    return async () => { if (p >= bytes.length) return null; const c = bytes.slice(p, p + step); p += step; return c; };
  };

  it('inflates in arbitrary input chunks and hands output over in order', async () => {
    for (const step of [1 << 20, 4096, 777]) {
      const out: Uint8Array[] = [];
      const n = await inflateRaw({ readCompressed: feeder(comp, step), onOutput: (c) => { out.push(c.slice()); }, expectedSize: plain.length });
      expect(n).toBe(plain.length);
      expect(Buffer.concat(out).equals(Buffer.from(plain))).toBe(true);
    }
  });

  it('reports corrupt data', async () => {
    const bad = comp.slice();
    for (let i = 100; i < 400; i++) bad[i] ^= 0xa5;
    await expect(inflateRaw({ readCompressed: feeder(bad, 4096), onOutput: () => {}, expectedSize: plain.length })).rejects.toThrow();
  });

  it('reports a short stream and a size that disagrees with the pin', async () => {
    await expect(inflateRaw({ readCompressed: feeder(comp.slice(0, comp.length >> 1), 4096), onOutput: () => {}, expectedSize: plain.length })).rejects.toThrow();
    await expect(inflateRaw({ readCompressed: feeder(comp, 4096), onOutput: () => {}, expectedSize: plain.length - 1 })).rejects.toThrow(/expected/);
    await expect(inflateRaw({ readCompressed: feeder(comp, 4096), onOutput: () => {}, expectedSize: plain.length + 1 })).rejects.toThrow(/expected/);
  });
});

describe('DAT header validation (synthetic headers)', () => {
  const ok = (role: Parameters<typeof syntheticDat>[0], b: Uint8Array, size = b.length) => validateDatHeader(b.subarray(0, 0x200), size, role);

  it('accepts a consistent header for each role', () => {
    for (const role of ['portal', 'cell', 'local', 'highres'] as const) {
      const r = ok(role, syntheticDat(role, 8192));
      expect(r.ok, role).toBe(true);
    }
  });

  it('rejects empty, too short and truncated files', () => {
    expect(validateDatHeader(new Uint8Array(0), 0, 'cell')).toMatchObject({ ok: false, error: expect.stringMatching(/empty/) });
    expect(validateDatHeader(new Uint8Array(100), 100, 'cell')).toMatchObject({ ok: false, error: expect.stringMatching(/too short/) });
    const b = syntheticDat('cell', 8192);
    expect(ok('cell', b, 4096)).toMatchObject({ ok: false, error: expect.stringMatching(/truncated/) });
    expect(ok('cell', b, 9000)).toMatchObject({ ok: false, error: expect.stringMatching(/header says/) });
  });

  it('rejects a missing signature and a pre-ToD file', () => {
    expect(ok('cell', syntheticDat('cell', 8192, 1, { fileType: 0 }))).toMatchObject({ ok: false, error: expect.stringMatching(/signature/) });
    const pre = syntheticDat('cell', 8192, 1, { fileType: 0 });
    new DataView(pre.buffer).setUint32(0x12c, 0x5442, true);
    expect(ok('cell', pre)).toMatchObject({ ok: false, error: expect.stringMatching(/older/) });
  });

  it('rejects a bad block size or directory pointer', () => {
    expect(ok('cell', syntheticDat('cell', 8192, 1, { blockSize: 300 })).ok).toBe(false);
    expect(ok('cell', syntheticDat('cell', 8192, 1, { blockSize: 0 })).ok).toBe(false);
    expect(ok('cell', syntheticDat('cell', 8192, 1, { bTreeRoot: 0 })).ok).toBe(false);
    expect(ok('cell', syntheticDat('cell', 8192, 1, { bTreeRoot: 9000 })).ok).toBe(false);
  });

  it('rejects a file renamed to the wrong role', () => {
    expect(ok('cell', syntheticDat('portal', 8192))).toMatchObject({ ok: false, error: expect.stringMatching(/different game data file/) });
    expect(ok('portal', syntheticDat('highres', 8192))).toMatchObject({ ok: false, error: expect.stringMatching(/high-resolution/) });
    expect(ok('highres', syntheticDat('portal', 8192)).ok).toBe(false);
  });
});

describe('state.json schema v1', () => {
  const full = (): DatStateV1 => ({
    v: 1, updatedAt: '2026-11-28T00:00:00.000Z', storagePersisted: true,
    files: {
      portal: { name: 'client_portal.dat', size: DAT_PINS.portal!.size, sha256: DAT_PINS.portal!.sha256, pinned: true, source: 'mega', complete: true, resume: null, error: null },
      cell: { name: 'client_cell_1.dat', size: 5, sha256: 'a'.repeat(64), pinned: false, source: 'local', complete: true, resume: null, error: null },
      local: { name: 'client_local_English.dat', size: DAT_PINS.local!.size, sha256: null, pinned: false, source: 'mega', complete: false, resume: { kind: 'mega', dataStart: 123, compressedSize: 258_733, rangeSize: 65536, rangesDone: [0, 2] }, error: null },
    },
  });

  it('round-trips through serialize and parse', () => {
    const s = full();
    const r = parseDatState(serializeDatState(s));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.state).toEqual(s);
  });

  it('rejects malformed or inconsistent records', () => {
    const cases: Array<[string, (s: any) => void]> = [
      ['bad json', () => {}],
      ['version', (s) => { s.v = 2; }],
      ['role', (s) => { s.files.acclient = s.files.cell; }],
      ['name', (s) => { s.files.cell.name = 'x.dat'; }],
      ['sha case', (s) => { s.files.cell.sha256 = 'A'.repeat(64); }],
      ['complete without sha', (s) => { s.files.cell.sha256 = null; }],
      ['pinned lie', (s) => { s.files.cell.pinned = true; }],
      ['unpinned mega complete', (s) => { s.files.portal.sha256 = 'b'.repeat(64); s.files.portal.pinned = false; }],
      ['range out of bounds', (s) => { s.files.local.resume.rangesDone = [99]; }],
      ['source', (s) => { s.files.cell.source = 'cdn'; }],
    ];
    expect(parseDatState('{not json').ok).toBe(false);
    for (const [label, mutate] of cases.slice(1)) {
      const s = full();
      mutate(s);
      expect(parseDatState(JSON.stringify(s)).ok, label).toBe(false);
    }
  });

  it('bootReadiness needs portal, cell and local complete; reports unpinned and highres', () => {
    expect(bootReadiness(null)).toEqual({ ready: false, missing: ['portal', 'cell', 'local'], unpinned: [], highres: false });
    const s = full();
    expect(bootReadiness(s)).toMatchObject({ ready: false, missing: ['local'], unpinned: ['cell'] });
    s.files.local = { ...s.files.local!, complete: true, sha256: DAT_PINS.local!.sha256, pinned: true, resume: null };
    expect(bootReadiness(s)).toMatchObject({ ready: true, missing: [], highres: false });
    expect(emptyState().files).toEqual({});
  });
});

describe('storage precheck', () => {
  it('passes with room, fails with a clear message without, and never blocks when unknown', () => {
    expect(checkStorage({ quota: 3e9, usage: 0 }, REQUIRED_DAT_BYTES).ok).toBe(true);
    const r = checkStorage({ quota: 1e9, usage: 0 }, REQUIRED_DAT_BYTES);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Not enough storage space: the game files need 1\.3\d GB/);
    expect(checkStorage(null, REQUIRED_DAT_BYTES).ok).toBe(true);
  });
});

describe('resolveMegaDownload (mega g API)', () => {
  const answer = (body: unknown) => async () => new Response(JSON.stringify(body), { status: 200 });

  it('posts the pinned handle and rewrites the http download URL to https', async () => {
    let sent: { url: string; body: string } | null = null;
    const t = await resolveMegaDownload(async (url, init) => { sent = { url, body: String(init?.body) }; return new Response(JSON.stringify([{ s: MEGA_ARCHIVE.size, g: 'http://gfs1.userstorage.mega.co.nz/dl/abc' }])); });
    expect(t).toEqual({ url: 'https://gfs1.userstorage.mega.co.nz/dl/abc', size: MEGA_ARCHIVE.size });
    expect(sent!.url.startsWith(MEGA_ARCHIVE.apiUrl + '?id=')).toBe(true);
    expect(JSON.parse(sent!.body)).toEqual([{ a: 'g', g: 1, p: MEGA_ARCHIVE.handle }]);
  });

  it('refuses an archive of a different size, and reports mega error codes', async () => {
    await expect(resolveMegaDownload(answer([{ s: 123, g: 'http://x/y' }]))).rejects.toThrow(/has changed/);
    await expect(resolveMegaDownload(answer([-9]))).rejects.toThrow(/no longer on mega/);
    await expect(resolveMegaDownload(answer({ e: -16 }))).rejects.toThrow(/taken down/);
  });

  it('retries a busy answer', async () => {
    let n = 0;
    const t = await resolveMegaDownload(async () => new Response(JSON.stringify(n++ === 0 ? [-3] : [{ s: MEGA_ARCHIVE.size, g: 'http://h/d' }])));
    expect(t.url).toBe('https://h/d');
    expect(n).toBe(2);
  });
});
