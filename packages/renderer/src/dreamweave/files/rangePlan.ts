/**
 * Range planning for the mega download: which archive byte ranges to GET.
 *
 * Each entry's compressed data [dataStart, dataStart + compressedSize) is cut
 * into fixed-size ranges. Range i covers spool offsets [i * rangeSize, ...),
 * i.e. the spool file holds the entry's decrypted compressed bytes at the
 * entry-relative offset. Ranges finish in any order; the inflater consumes
 * the contiguous finished prefix.
 */

export interface PlannedRange {
  /** Index of the range within its entry. */
  index: number;
  /** Absolute archive offsets, end exclusive. */
  start: number;
  end: number;
  /** Where the range's bytes go in the entry's spool file. */
  spoolOffset: number;
}

export function rangeCount(compressedSize: number, rangeSize: number): number {
  if (!(rangeSize > 0)) throw new Error(`bad range size ${rangeSize}`);
  return Math.ceil(compressedSize / rangeSize);
}

/**
 * The ranges still to fetch for one entry, in order.
 * `limit` is the first archive byte that must never be requested
 * (MEGA_ARCHIVE.forbiddenFromOffset: acclient.exe); a plan reaching it throws.
 */
export function planEntryRanges(dataStart: number, compressedSize: number, rangeSize: number, done: ReadonlySet<number>, limit: number): PlannedRange[] {
  const count = rangeCount(compressedSize, rangeSize);
  const out: PlannedRange[] = [];
  for (let i = 0; i < count; i++) {
    if (done.has(i)) continue;
    const spoolOffset = i * rangeSize;
    const start = dataStart + spoolOffset;
    const end = dataStart + Math.min(compressedSize, spoolOffset + rangeSize);
    assertAllowedRange(start, end, limit);
    out.push({ index: i, start, end, spoolOffset });
  }
  return out;
}

export function assertAllowedRange(start: number, end: number, limit: number): void {
  if (!(start >= 0 && end > start)) throw new Error(`bad range ${start}-${end}`);
  if (end > limit) throw new Error(`refusing to fetch archive bytes ${start}-${end - 1}: past ${limit} lies a file DreamWeave never downloads`);
}

/** Bytes from spool offset 0 that are present, given the finished range indices. */
export function contiguousBytes(done: ReadonlySet<number>, compressedSize: number, rangeSize: number): number {
  const count = rangeCount(compressedSize, rangeSize);
  let i = 0;
  while (i < count && done.has(i)) i++;
  return Math.min(compressedSize, i * rangeSize);
}

/** Bytes covered by the finished ranges (any order). */
export function doneBytes(done: ReadonlySet<number>, compressedSize: number, rangeSize: number): number {
  let n = 0;
  for (const i of done) {
    const s = i * rangeSize;
    if (s < compressedSize) n += Math.min(compressedSize, s + rangeSize) - s;
  }
  return n;
}
