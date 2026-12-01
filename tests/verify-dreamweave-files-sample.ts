/**
 * DreamWeave folder game files, step 1: the sample fingerprint (files/sampleFingerprint.ts) and DAT_SAMPLE_PINS.
 *
 * - The sampled offsets are fixed by the file size alone (first and last block included, no overlap).
 * - The digest equals node:crypto's SHA-256 over the documented input (size prefix + blocks).
 * - A byte flip inside a sampled block changes it; a flip outside every block does NOT (the documented trade-off);
 *   a size change changes it.
 * - The pin tool refuses files that are not the DAT_PINS files.
 * - LOCAL ONLY (skips without the DATs; ACJS_DAT_DIR=<dir>): DAT_SAMPLE_PINS equals the fingerprint of the real files.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, openAsBlob, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SAMPLE_BLOCK_BYTES, SAMPLE_BLOCK_COUNT, SAMPLE_WHOLE_BELOW, sampleFingerprint, sampleRanges,
} from '../packages/renderer/src/dreamweave/files/sampleFingerprint.js';
import { DAT_FILE_NAMES, DAT_PINS, DAT_SAMPLE_PINS } from '../packages/renderer/src/dreamweave/files/pins.js';
import { computeSamplePins } from '../tools/dreamweave-sample-pins.js';
import { DAT_PATHS } from './_harness/dat.js';

const B = SAMPLE_BLOCK_BYTES;
const MiB = 1024 * 1024;

/** Deterministic filler (a xorshift stream), so every block differs from every other. */
function bytesOf(size: number, seed = 1): Uint8Array {
  const out = new Uint8Array(size);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < size; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; out[i] = x & 0xff; }
  return out;
}

const blob = (b: Uint8Array): Blob => new Blob([b as Uint8Array<ArrayBuffer>]);
const flipped = (b: Uint8Array, at: number): Uint8Array => { const c = b.slice(); c[at] ^= 0x01; return c; };

/** Reference digest straight from the documented definition, with node:crypto. */
function reference(b: Uint8Array): string {
  const prefix = Buffer.alloc(8);
  prefix.writeBigUInt64LE(BigInt(b.length));
  const h = createHash('sha256').update(prefix);
  if (b.length < SAMPLE_WHOLE_BELOW) h.update(b);
  else for (let i = 0; i < SAMPLE_BLOCK_COUNT; i++) {
    const s = Math.floor((i * (b.length - B)) / (SAMPLE_BLOCK_COUNT - 1));
    h.update(b.subarray(s, s + B));
  }
  return h.digest('hex');
}

describe('sampleRanges: offsets fixed by the size alone', () => {
  it('a 10 MiB file: 32 blocks of 32 KiB, first at 0, last ending at the size, evenly spread, no overlap', () => {
    const size = 10 * MiB;
    const r = sampleRanges(size);
    expect(r).toHaveLength(32);
    expect(r[0]).toEqual([0, B]);
    expect(r[31]).toEqual([size - B, size]);
    // floor(i * (10 MiB - 32 KiB) / 31): pinned values, so a changed formula is caught here, not only in the real pins.
    expect(r[1]).toEqual([337193, 337193 + B]);
    expect(r[15]).toEqual([5057899, 5057899 + B]);
    for (let i = 1; i < r.length; i++) expect(r[i][0]).toBeGreaterThanOrEqual(r[i - 1][1]);
  });

  it('exactly 1 MiB: the blocks tile the whole file', () => {
    const r = sampleRanges(MiB);
    expect(r).toHaveLength(32);
    r.forEach(([s, e], i) => { expect(s).toBe(i * B); expect(e).toBe((i + 1) * B); });
  });

  it('below 1 MiB the whole file is one range; an empty file has none', () => {
    expect(sampleRanges(MiB - 1)).toEqual([[0, MiB - 1]]);
    expect(sampleRanges(5)).toEqual([[0, 5]]);
    expect(sampleRanges(0)).toEqual([]);
  });

  it('refuses a size that is not a non-negative integer', () => {
    expect(() => sampleRanges(-1)).toThrow(RangeError);
    expect(() => sampleRanges(1.5)).toThrow(RangeError);
  });
});

describe('sampleFingerprint', () => {
  const big = bytesOf(3 * MiB + 12345, 7);

  it('equals SHA-256 over the 8-byte little-endian size prefix and the sampled blocks', async () => {
    expect(await sampleFingerprint(blob(big))).toBe(reference(big));
    const small = bytesOf(1000, 3);
    expect(await sampleFingerprint(blob(small))).toBe(reference(small));
  });

  it('a one-byte flip inside a sampled block changes it', async () => {
    const base = await sampleFingerprint(blob(big));
    const [s] = sampleRanges(big.length)[17];
    expect(await sampleFingerprint(blob(flipped(big, s + 100)))).not.toBe(base);
    expect(await sampleFingerprint(blob(flipped(big, 0)))).not.toBe(base); // the header block
    expect(await sampleFingerprint(blob(flipped(big, big.length - 1)))).not.toBe(base); // the last byte
  });

  it('a one-byte flip OUTSIDE every sampled block does not change it (the trade-off a sample accepts)', async () => {
    const r = sampleRanges(big.length);
    const gap = r[4][1] + 10; // just past block 4, before block 5
    expect(gap).toBeLessThan(r[5][0]);
    expect(await sampleFingerprint(blob(flipped(big, gap)))).toBe(await sampleFingerprint(blob(big)));
  });

  it('a size change changes it, even when every sampled byte would be the same', async () => {
    const base = await sampleFingerprint(blob(big));
    expect(await sampleFingerprint(blob(big.subarray(0, big.length - 1)))).not.toBe(base);
    const grown = new Uint8Array(big.length + 1); grown.set(big);
    expect(await sampleFingerprint(blob(grown))).not.toBe(base);
    // Same bytes, different size prefix: an all-zero file of two sizes.
    expect(await sampleFingerprint(blob(new Uint8Array(10)))).not.toBe(await sampleFingerprint(blob(new Uint8Array(11))));
  });

  it('a small file is hashed whole: a flip anywhere changes it', async () => {
    const small = bytesOf(MiB - 1, 9);
    const base = await sampleFingerprint(blob(small));
    expect(await sampleFingerprint(blob(flipped(small, 500_000)))).not.toBe(base);
  });

  it('a short read (the file changed while it was read) throws rather than fingerprinting fewer bytes', async () => {
    const shrinking = { size: 2 * MiB, slice: () => ({ arrayBuffer: async () => new ArrayBuffer(10) }) };
    await expect(sampleFingerprint(shrinking)).rejects.toThrow(/short read/);
  });
});

describe('the sample pin tool', () => {
  it('refuses a directory whose files are not the DAT_PINS files, and prints no pin for them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dw-sample-pins-'));
    try {
      writeFileSync(join(dir, DAT_FILE_NAMES.local), bytesOf(DAT_PINS.local!.size, 5)); // the pinned size, other bytes
      const { pins, refusals } = await computeSamplePins(dir);
      expect(refusals.some((r) => r.startsWith(`${DAT_FILE_NAMES.local}: sha256`))).toBe(true);
      expect(refusals.some((r) => r === `${DAT_FILE_NAMES.portal}: missing`)).toBe(true);
      expect(pins.local).toBeUndefined();
      expect(pins.highres).toBeNull(); // no DAT_PINS entry, so never a sample pin
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('DAT_SAMPLE_PINS has a pin exactly for the roles DAT_PINS pins', () => {
    for (const role of Object.keys(DAT_PINS) as Array<keyof typeof DAT_PINS>) {
      expect(DAT_SAMPLE_PINS[role] === null).toBe(DAT_PINS[role] === null);
      if (DAT_SAMPLE_PINS[role] !== null) expect(DAT_SAMPLE_PINS[role]).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});

const realPresent = (['portal', 'cell', 'local'] as const).every((r) => existsSync(DAT_PATHS[r]));

describe.skipIf(!realPresent)('DAT_SAMPLE_PINS against the real pinned files (local only)', () => {
  it('each pinned file fingerprints to its sample pin (read through a file-backed Blob, about 1 MiB each)', async () => {
    for (const role of ['portal', 'cell', 'local'] as const) {
      const f = await openAsBlob(DAT_PATHS[role]);
      if (f.size !== DAT_PINS[role]!.size) continue; // not the pinned file: the tool, not this test, decides pins
      expect(await sampleFingerprint(f)).toBe(DAT_SAMPLE_PINS[role]);
    }
  });
});
