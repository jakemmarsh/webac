/**
 * The file store the acquisition pipeline writes through. The browser
 * implementation is OPFS with FileSystemSyncAccessHandle (dedicated workers
 * only; it is the one OPFS write path every engine with OPFS supports, see
 * dat/streaming/opfsSyncWrite.ts). Tests use an in-memory store with the same
 * interface.
 *
 * This store is deliberately separate from DatCache's (`<basename>.datcache`
 * plus dat-cache-manifest.v1.json at the OPFS root): DatCache revalidates its
 * entries against an HTTP HEAD and deletes stale ones, which would delete
 * player files that have no HTTP origin.
 */

import { StorageWriteError, guardWrite } from './errors.js';

export interface StoredFile {
  getSize(): Promise<number>;
  /** Read up to dst.length bytes at `at`; returns the count read (less at end of file). */
  read(dst: Uint8Array, at: number): Promise<number>;
  /** Write all of `src` at `at` (throws on a short write, e.g. quota). */
  write(src: Uint8Array, at: number): Promise<void>;
  truncate(size: number): Promise<void>;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export interface GameFileStore {
  /** Open (creating when absent) a file for exclusive read/write. */
  open(dir: readonly string[], name: string): Promise<StoredFile>;
  /** File size, or null when the file does not exist. */
  size(dir: readonly string[], name: string): Promise<number | null>;
  /** Delete a file; absent is fine. */
  remove(dir: readonly string[], name: string): Promise<void>;
  readText(dir: readonly string[], name: string): Promise<string | null>;
  writeText(dir: readonly string[], name: string, text: string): Promise<void>;
  /** Files directly in `dir` (none when it does not exist), with last-modified time in ms since the epoch. */
  list(dir: readonly string[]): Promise<Array<{ name: string; lastModified: number }>>;
  /**
   * True when move() is an atomic rename (FileSystemFileHandle.move). When
   * false, move() must copy: it removes the destination, writes the copy, then
   * removes the source, so it needs room for a second copy of the file.
   */
  readonly canMove: boolean;
  /**
   * Move a closed file over another (replacing it). An atomic rename where
   * canMove is true, else the copy described above.
   */
  move(fromDir: readonly string[], fromName: string, toDir: readonly string[], toName: string): Promise<void>;
}

/** The parts of the OPFS API used here. Methods are awaited: Safari 15.2-16 returned promises. */
interface OpfsDir {
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<OpfsDir>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<OpfsFile>;
  removeEntry(name: string): Promise<void>;
  entries(): AsyncIterable<[string, { kind: string }]>;
}
interface OpfsFile {
  getFile(): Promise<File>;
  createSyncAccessHandle(): Promise<OpfsSyncHandle>;
  move?(dest: OpfsDir, name: string): Promise<void>;
}
interface OpfsSyncHandle {
  read(buf: Uint8Array, opts?: { at?: number }): number | Promise<number>;
  write(buf: Uint8Array, opts?: { at?: number }): number | Promise<number>;
  truncate(size: number): unknown;
  getSize(): number | Promise<number>;
  flush(): unknown;
  close(): unknown;
}

const isNotFound = (e: unknown) => (e as { name?: string })?.name === 'NotFoundError' || (e as { name?: string })?.name === 'TypeMismatchError';

export class OpfsGameFileStore implements GameFileStore {
  private constructor(private readonly root: OpfsDir, readonly canMove: boolean) {}

  /** Requires a dedicated worker (createSyncAccessHandle is not exposed to windows). */
  static async open(): Promise<OpfsGameFileStore> {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) throw new Error('this browser has no private file storage (OPFS)');
    const canMove = typeof FileSystemFileHandle !== 'undefined' && typeof (FileSystemFileHandle.prototype as unknown as OpfsFile).move === 'function';
    return new OpfsGameFileStore(await navigator.storage.getDirectory() as unknown as OpfsDir, canMove);
  }

  /** Over a given OPFS root (tests pass a fake). */
  static fromRoot(root: unknown, canMove: boolean): OpfsGameFileStore {
    return new OpfsGameFileStore(root as OpfsDir, canMove);
  }

  private async dir(path: readonly string[], create: boolean): Promise<OpfsDir> {
    let d = this.root;
    for (const p of path) d = await d.getDirectoryHandle(p, { create });
    return d;
  }

  async open(dir: readonly string[], name: string): Promise<StoredFile> {
    const fh = await (await this.dir(dir, true)).getFileHandle(name, { create: true });
    const h = await fh.createSyncAccessHandle();
    return {
      getSize: async () => Number(await h.getSize()),
      read: async (dst, at) => Number(await h.read(dst, { at })),
      write: (src, at) => guardWrite(name, async () => {
        const n = Number(await h.write(src, { at }));
        if (n !== src.length) throw new StorageWriteError(name, new Error(`short write (${n} of ${src.length} bytes)`), true);
      }),
      truncate: (size) => guardWrite(name, async () => { await h.truncate(size); }),
      flush: (() => guardWrite(name, async () => { await h.flush(); })),
      close: async () => { await h.close(); },
    };
  }

  async size(dir: readonly string[], name: string): Promise<number | null> {
    try {
      return (await (await (await this.dir(dir, false)).getFileHandle(name)).getFile()).size;
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
  }

  async remove(dir: readonly string[], name: string): Promise<void> {
    try {
      await (await this.dir(dir, false)).removeEntry(name);
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
  }

  async readText(dir: readonly string[], name: string): Promise<string | null> {
    try {
      return await (await (await (await this.dir(dir, false)).getFileHandle(name)).getFile()).text();
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
  }

  async list(dir: readonly string[]): Promise<Array<{ name: string; lastModified: number }>> {
    let d: OpfsDir;
    try { d = await this.dir(dir, false); } catch (e) { if (isNotFound(e)) return []; throw e; }
    const out: Array<{ name: string; lastModified: number }> = [];
    for await (const [name, h] of d.entries()) {
      if (h.kind !== 'file') continue;
      // A file another handle has open may refuse getFile(): treat it as fresh (never expired).
      let lastModified = Date.now();
      try { lastModified = (await (await d.getFileHandle(name)).getFile()).lastModified; } catch { /* in use */ }
      out.push({ name, lastModified });
    }
    return out;
  }

  async move(fromDir: readonly string[], fromName: string, toDir: readonly string[], toName: string): Promise<void> {
    const src = await (await this.dir(fromDir, false)).getFileHandle(fromName);
    const dst = await this.dir(toDir, true);
    if (this.canMove && typeof src.move === 'function') {
      try { await src.move(dst, toName); return; } catch { /* some engines refuse an existing destination: clear it and retry */ }
      await this.remove(toDir, toName);
      await src.move(dst, toName);
      return;
    }
    // No rename: the destination is removed (never truncated in place and half
    // rewritten), a fresh file is written, and the source goes last, so the
    // verified source survives any failure in between. Callers reserve room
    // for the second copy (localImport's precheck does, when canMove is false).
    await this.remove(toDir, toName);
    const from = await this.open(fromDir, fromName);
    let to: StoredFile | null = null;
    try {
      to = await this.open(toDir, toName);
      const size = await from.getSize();
      const buf = new Uint8Array(8 * 1024 * 1024);
      for (let at = 0; at < size;) {
        const n = await from.read(buf, at);
        if (n <= 0) throw new Error(`could not read ${fromName} while moving it`);
        await to.write(n === buf.length ? buf : buf.subarray(0, n), at);
        at += n;
      }
      await to.flush();
    } catch (e) {
      if (to) { await to.close().catch(() => {}); to = null; }
      await this.remove(toDir, toName).catch(() => {});
      throw e;
    } finally {
      await from.close().catch(() => {});
      if (to) await to.close().catch(() => {});
    }
    await this.remove(fromDir, fromName);
  }

  async writeText(dir: readonly string[], name: string, text: string): Promise<void> {
    const f = await this.open(dir, name);
    try {
      const bytes = new TextEncoder().encode(text);
      await f.truncate(0);
      await f.write(bytes, 0);
      await f.flush();
    } finally {
      await f.close();
    }
  }
}
