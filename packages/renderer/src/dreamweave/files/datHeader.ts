/**
 * Validate a player-supplied DAT's container header before copying it.
 *
 * Layout (packages/dat-parser/src/DatDatabase.ts readHeader): at 0x140, little
 * endian u32s FileType (0x5442 "BT"), BlockSize, FileSize, DataSet,
 * DataSubset, FreeHead, FreeTail, FreeCount, BTreeRoot. End-of-retail files
 * use this Throne-of-Destiny layout; a pre-ToD file (header at 0x12C, the
 * 1999-2005 CDs) is a different game era and is refused.
 *
 * DataSet per role in the end-of-retail files: portal 1, cell 2, local 3,
 * highres 1 with DataSubset "HiFi" (0x69466948).
 */
import type { DatRole } from './pins.js';

export const DAT_HEADER_OFFSET = 0x140;
const PRE_TOD_HEADER_OFFSET = 0x12c;
export const DAT_FILE_TYPE = 0x5442;
export const HIFI_SUBSET = 0x69466948;
/** Bytes a validator reads: everything up to and including BTreeRoot. */
export const DAT_HEADER_PROBE_BYTES = DAT_HEADER_OFFSET + 9 * 4;

const EXPECTED_DATASET: Record<DatRole, number> = { portal: 1, cell: 2, local: 3, highres: 1 };

export interface DatHeaderInfo {
  blockSize: number;
  fileSize: number;
  dataSet: number;
  dataSubset: number;
  bTreeRoot: number;
}

export type DatHeaderCheck = { ok: true; header: DatHeaderInfo } | { ok: false; error: string };

/**
 * `head` is the first DAT_HEADER_PROBE_BYTES (or more) of the file and
 * `sizeOnDisk` its real length. Pure: no IO.
 */
export function validateDatHeader(head: Uint8Array, sizeOnDisk: number, role: DatRole): DatHeaderCheck {
  const fail = (error: string): DatHeaderCheck => ({ ok: false, error });
  if (sizeOnDisk === 0) return fail('the file is empty');
  if (head.length < DAT_HEADER_PROBE_BYTES || sizeOnDisk < DAT_HEADER_PROBE_BYTES) return fail('the file is too short to be a game data file (truncated?)');
  const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const u32 = (o: number) => dv.getUint32(o, true);
  if (u32(DAT_HEADER_OFFSET) !== DAT_FILE_TYPE) {
    if (u32(PRE_TOD_HEADER_OFFSET) === DAT_FILE_TYPE) return fail('this is an older (pre-Throne of Destiny) game data file; the end-of-retail files are needed');
    return fail('this is not an Asheron\'s Call game data file (header signature missing)');
  }
  const header: DatHeaderInfo = {
    blockSize: u32(DAT_HEADER_OFFSET + 4),
    fileSize: u32(DAT_HEADER_OFFSET + 8),
    dataSet: u32(DAT_HEADER_OFFSET + 12),
    dataSubset: u32(DAT_HEADER_OFFSET + 16),
    bTreeRoot: u32(DAT_HEADER_OFFSET + 32),
  };
  const bs = header.blockSize;
  if (bs < 64 || bs > 65536 || (bs & (bs - 1)) !== 0) return fail(`the header block size (${bs}) is invalid`);
  if (header.fileSize !== sizeOnDisk) {
    return sizeOnDisk < header.fileSize
      ? fail(`the file is truncated: ${sizeOnDisk} bytes on disk, the header says ${header.fileSize}`)
      : fail(`the file is ${sizeOnDisk} bytes but its header says ${header.fileSize}`);
  }
  if (header.bTreeRoot === 0 || header.bTreeRoot >= header.fileSize) return fail('the header directory pointer is invalid');
  if (header.dataSet !== EXPECTED_DATASET[role]) return fail(`this file's header says it is a different game data file (data set ${header.dataSet}); check the file name`);
  const hifi = header.dataSubset === HIFI_SUBSET;
  if (role === 'portal' && hifi) return fail('this is the high-resolution data file, not client_portal.dat');
  if (role === 'highres' && !hifi) return fail('this is not the high-resolution data file');
  return { ok: true, header };
}
