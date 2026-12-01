/**
 * Raw-deflate inflation through the platform's DecompressionStream
 * ('deflate-raw': zip method 8 has no zlib wrapper). Pull-driven so memory
 * stays at one input chunk plus the stream's small internal queue.
 */

export interface InflateOptions {
  /** Next compressed chunk, or null at the end of the entry's data. */
  readCompressed: () => Promise<Uint8Array | null>;
  /** Receives every inflated chunk in order (hash and write it here). */
  onOutput: (chunk: Uint8Array) => Promise<void> | void;
  /** The entry's uncompressed size: more output, or less at the end, is an error. */
  expectedSize: number;
}

export async function inflateRaw(opts: InflateOptions): Promise<number> {
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  let produced = 0;
  let failed: unknown = null;

  const feed = (async () => {
    try {
      for (;;) {
        const chunk = await opts.readCompressed();
        if (failed) return;
        if (chunk === null) break;
        if (chunk.length === 0) continue;
        await writer.ready;
        // Not awaited: a write settles only once the readable side drains it,
        // which the drain loop below does concurrently. writer.ready paces us.
        writer.write(chunk as BufferSource).catch(() => {});
      }
      await writer.close();
    } catch (e) {
      failed ??= e;
      await writer.abort(e).catch(() => {});
      throw e;
    }
  })();

  const drain = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        produced += value.length;
        if (produced > opts.expectedSize) throw new Error(`inflated past the expected ${opts.expectedSize} bytes`);
        await opts.onOutput(value);
      }
    } catch (e) {
      failed ??= e;
      await reader.cancel(e).catch(() => {});
      throw e;
    }
  })();

  const results = await Promise.allSettled([feed, drain]);
  if (failed) throw toInflateError(failed);
  for (const r of results) if (r.status === 'rejected') throw toInflateError(r.reason);
  if (produced !== opts.expectedSize) throw new Error(`inflated ${produced} bytes, expected ${opts.expectedSize}`);
  return produced;
}

function toInflateError(e: unknown): Error {
  // Aborts, storage-write failures and a folder refusing writes keep their type: they are not corrupt data.
  if (e instanceof Error && (e.name === 'AbortError' || e.name === 'StorageWriteError' || e.name === 'FolderTargetError')) return e;
  const msg = e instanceof Error ? e.message : String(e);
  return new Error(/inflated|expected/.test(msg) ? msg : `the compressed data is corrupt (${msg})`);
}
