/**
 * Sample fingerprint of a DAT file: a cheap identity check that reads about 1 MiB of a file instead of all of it.
 * Used at boot to check game files the player keeps in a folder (datSource.ts), against DAT_SAMPLE_PINS in pins.ts.
 * Never a substitute for the full SHA-256 a download or an import computes: it proves the sampled bytes, not the rest.
 *
 * Exact definition (v1; DAT_SAMPLE_PINS were generated with it, so any change here needs new pins):
 *
 *   B = SAMPLE_BLOCK_BYTES = 32768, N = SAMPLE_BLOCK_COUNT = 32, S = the file's size in bytes.
 *   Input to SHA-256 starts with S as an 8-byte unsigned little-endian integer (the size prefix), then:
 *   - S < SAMPLE_WHOLE_BELOW (1 MiB = N * B): the whole file.
 *   - otherwise: N blocks of B bytes, in order, block i (i = 0 .. N-1) starting at
 *       offset(i) = floor(i * (S - B) / (N - 1))
 *     so block 0 is the first B bytes and block N-1 the last B bytes. The offsets depend only on S. Because
 *     S >= N * B, consecutive offsets are at least B apart and blocks never overlap (at exactly S = 1 MiB they
 *     tile the whole file).
 *   The result is the lower-case hex digest.
 *
 * The trade-off: a change to a byte outside every sampled block does not change the fingerprint. The size prefix and
 * the header (inside block 0) still catch truncation and a different file of the same kind.
 */
import { Sha256 } from './sha256.js';

export const SAMPLE_BLOCK_BYTES = 32 * 1024;
export const SAMPLE_BLOCK_COUNT = 32;
/** Files smaller than this are hashed whole (still with the size prefix). */
export const SAMPLE_WHOLE_BELOW = SAMPLE_BLOCK_COUNT * SAMPLE_BLOCK_BYTES;

/** What the fingerprint reads: a Blob or File (browser), or node's fs.openAsBlob. */
export interface SampleableFile {
  readonly size: number;
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

/** The [start, end) byte ranges sampleFingerprint reads for a file of `size` bytes, in hash order. */
export function sampleRanges(size: number): Array<[number, number]> {
  if (!Number.isSafeInteger(size) || size < 0) throw new RangeError(`invalid file size ${size}`);
  if (size < SAMPLE_WHOLE_BELOW) return size === 0 ? [] : [[0, size]];
  const out: Array<[number, number]> = [];
  const span = size - SAMPLE_BLOCK_BYTES;
  // i * span stays far below 2^53 for any file this client handles (32 * 2^47).
  for (let i = 0; i < SAMPLE_BLOCK_COUNT; i++) {
    const start = Math.floor((i * span) / (SAMPLE_BLOCK_COUNT - 1));
    out.push([start, start + SAMPLE_BLOCK_BYTES]);
  }
  return out;
}

function sizePrefix(size: number): Uint8Array {
  const b = new Uint8Array(8);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, size >>> 0, true);
  dv.setUint32(4, Math.floor(size / 0x1_0000_0000), true);
  return b;
}

/** SHA-256 (lower-case hex) over the size prefix and the sampled blocks. Reads at most about 1 MiB, one block at a time. */
export async function sampleFingerprint(file: SampleableFile): Promise<string> {
  const size = file.size;
  const h = new Sha256().update(sizePrefix(size));
  for (const [start, end] of sampleRanges(size)) {
    const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
    if (bytes.byteLength !== end - start) throw new Error(`short read at ${start}: ${bytes.byteLength} of ${end - start} bytes (the file changed while it was read?)`);
    h.update(bytes);
  }
  return h.digestHex();
}
