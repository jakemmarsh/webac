/**
 * A fake writable folder for the DreamWeave folder tests (Mode B): a FileSystemDirectoryHandle with createWritable's
 * swap-file semantics (writes land in a swap, close() replaces the file, abort() throws the swap away), a permission
 * state, and injectable failures. Shared by verify-dreamweave-files-mega-folder.ts and verify-dreamweave-files-folder-move.ts.
 */
import { SIDECAR_FILE_NAME, parseFolderSidecar, type FolderSidecarV1 } from '../../packages/renderer/src/dreamweave/files/folderBinding.js';
import type { FolderTargetHandle } from '../../packages/renderer/src/dreamweave/files/outputTarget.js';
import type { PinTable } from '../../packages/renderer/src/dreamweave/files/state.js';

const domErr = (name: string, msg = name) => new DOMException(msg, name);

export interface FolderEntry { bytes: Uint8Array; lastModified: number }
export interface FolderHooks {
  /** After a createWritable write of `name` landed in its swap (total = swap bytes so far). */
  onWrite?(name: string, total: number): void;
  /** An error to throw from this write of `name` (nothing written). */
  failWrite?(name: string): Error | null;
  /** An error to throw from close() of `name` (nothing committed; the swap is still open for abort). */
  failClose?(name: string): Error | null;
  /** An error to throw from getFile() of `name`. */
  failGetFile?(name: string): Error | null;
  /** An error to throw from reading a slice of `name` (the file opens, its bytes do not read). */
  failRead?(name: string): Error | null;
}

/** `sidecarPins`: the pin table the logged sidecars (log.sidecars) are parsed against, read at each commit. */
export function fakeWritableFolder(init: Record<string, FolderEntry> = {}, sidecarPins: () => PinTable) {
  const entries = new Map<string, FolderEntry>(Object.entries(init));
  const log = { committed: [] as string[], aborted: [] as string[], removed: [] as string[], sidecars: [] as FolderSidecarV1[], writes: 0 };
  const ctl = { permission: 'granted' as 'granted' | 'prompt' | 'denied', hooks: {} as FolderHooks, openSwaps: 0 };
  let clock = 1_700_000_000_000;
  const fileOf = (name: string) => {
    const e = entries.get(name);
    if (!e) throw domErr('NotFoundError', `${name} not found`);
    const bytes = e.bytes;
    return {
      size: bytes.length, lastModified: e.lastModified,
      slice: (s: number, end: number) => ({
        arrayBuffer: async () => {
          const injected = ctl.hooks.failRead?.(name);
          if (injected) throw injected;
          return bytes.slice(s, end).buffer as ArrayBuffer;
        },
      }),
      arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer,
    };
  };
  const handle: FolderTargetHandle = {
    kind: 'directory',
    name: 'DreamWeave Files',
    queryPermission: async () => ctl.permission,
    async getFileHandle(name: string, o?: { create?: boolean }) {
      if (!entries.has(name)) {
        if (!o?.create) throw domErr('NotFoundError', `${name} not found`);
        if (ctl.permission !== 'granted') throw domErr('NotAllowedError');
        entries.set(name, { bytes: new Uint8Array(0), lastModified: clock++ });
      }
      return {
        getFile: async () => {
          const injected = ctl.hooks.failGetFile?.(name);
          if (injected) throw injected;
          return fileOf(name);
        },
        async createWritable() {
          if (ctl.permission !== 'granted') throw domErr('NotAllowedError');
          const parts: Uint8Array[] = [];
          let total = 0;
          let done = false;
          ctl.openSwaps++;
          const finish = () => { if (!done) { done = true; ctl.openSwaps--; } };
          return {
            async write(data: BufferSource | Blob) {
              if (done) throw new TypeError('closed');
              if (ctl.permission !== 'granted') throw domErr('NotAllowedError');
              const injected = ctl.hooks.failWrite?.(name);
              if (injected) throw injected;
              const b = new Uint8Array(data as Uint8Array).slice();
              parts.push(b);
              total += b.length;
              log.writes++;
              ctl.hooks.onWrite?.(name, total);
            },
            async close() {
              if (done) throw new TypeError('closed');
              if (ctl.permission !== 'granted') throw domErr('NotAllowedError');
              const injected = ctl.hooks.failClose?.(name);
              if (injected) throw injected;
              finish();
              const out = new Uint8Array(total);
              let p = 0;
              for (const x of parts) { out.set(x, p); p += x.length; }
              entries.set(name, { bytes: out, lastModified: clock++ });
              log.committed.push(name);
              if (name === SIDECAR_FILE_NAME) {
                const parsed = parseFolderSidecar(new TextDecoder().decode(out), sidecarPins());
                if (parsed.ok) log.sidecars.push(parsed.sidecar);
              }
            },
            async abort() { finish(); log.aborted.push(name); },
          };
        },
      };
    },
    async removeEntry(name: string) {
      if (ctl.permission !== 'granted') throw domErr('NotAllowedError');
      if (!entries.has(name)) throw domErr('NotFoundError');
      entries.delete(name);
      log.removed.push(name);
    },
  };
  return { handle, entries, log, ctl };
}
