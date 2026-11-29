/**
 * Zip local file header (APPNOTE 4.3.7). The entry's data starts right after
 * the header's variable-length name and extra field, and the LOCAL extra field
 * may differ from the central directory's, so the downloader reads the local
 * header itself to find where the compressed bytes begin.
 */
import type { ArchiveEntryPin } from './pins.js';

export const LOCAL_HEADER_SIG = 0x04034b50;
export const LOCAL_HEADER_FIXED = 30;

export interface LocalHeader {
  versionNeeded: number;
  flags: number;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  nameLength: number;
  extraLength: number;
  name: string;
  /** Offset of the compressed data from the start of the header. */
  dataOffset: number;
}

/** Bytes needed to parse the header, or null when `bytes` is too short to know yet. */
export function localHeaderLength(bytes: Uint8Array): number | null {
  if (bytes.length < LOCAL_HEADER_FIXED) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return LOCAL_HEADER_FIXED + dv.getUint16(26, true) + dv.getUint16(28, true);
}

export function parseLocalHeader(bytes: Uint8Array): LocalHeader {
  const need = localHeaderLength(bytes);
  if (need === null || bytes.length < need) throw new Error('zip local header truncated');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sig = dv.getUint32(0, true);
  if (sig !== LOCAL_HEADER_SIG) throw new Error(`not a zip local header (signature 0x${sig.toString(16)})`);
  const nameLength = dv.getUint16(26, true);
  const extraLength = dv.getUint16(28, true);
  const name = new TextDecoder().decode(bytes.subarray(LOCAL_HEADER_FIXED, LOCAL_HEADER_FIXED + nameLength));
  return {
    versionNeeded: dv.getUint16(4, true),
    flags: dv.getUint16(6, true),
    method: dv.getUint16(8, true),
    crc32: dv.getUint32(14, true),
    compressedSize: dv.getUint32(18, true),
    uncompressedSize: dv.getUint32(22, true),
    nameLength,
    extraLength,
    name,
    dataOffset: LOCAL_HEADER_FIXED + nameLength + extraLength,
  };
}

/**
 * Check a parsed header against its pin. Flag bit 0 (encrypted) and bit 3
 * (sizes in a trailing data descriptor) are refused: the pinned archive uses
 * neither, so seeing one means the archive changed under the link.
 */
export function checkLocalHeaderAgainstPin(h: LocalHeader, pin: ArchiveEntryPin): void {
  const bad = (what: string) => { throw new Error(`archive entry ${pin.name}: ${what} - the archive at the link no longer matches the pinned one`); };
  if (h.name !== pin.name) bad(`name is "${h.name}"`);
  if (h.method !== pin.method) bad(`compression method ${h.method}, expected ${pin.method}`);
  if (h.flags & 0x0001) bad('entry is encrypted');
  if (h.flags & 0x0008) bad('entry uses a data descriptor');
  if (h.compressedSize !== pin.compressedSize) bad(`compressed size ${h.compressedSize}, expected ${pin.compressedSize}`);
  if (h.uncompressedSize !== pin.uncompressedSize) bad(`size ${h.uncompressedSize}, expected ${pin.uncompressedSize}`);
}
