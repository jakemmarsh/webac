/**
 * Dedicated worker that owns every write into dreamweave/dats/v1: the mega
 * download and the local-file import both run here, because
 * FileSystemSyncAccessHandle exists only in dedicated workers, and so the
 * page's main thread (and the game, later) never blocks on hashing or disk.
 * The logic is in workerCore.ts; this file only wires the browser in.
 */
import { createWorkerCore, type LockManagerLike } from './workerCore.js';
import { OpfsGameFileStore } from './store.js';
import { browserEstimate } from './storageCheck.js';
import { readDatState } from './state.js';
import type { FromWorker, ToWorker } from './protocol.js';

const handle = createWorkerCore({
  openStore: () => OpfsGameFileStore.open(),
  fetch: (u, i) => fetch(u, i),
  estimate: browserEstimate,
  locks: (navigator as unknown as { locks?: LockManagerLike }).locks ?? null,
  readState: () => readDatState(),
  post: (m: FromWorker) => (self as unknown as Worker).postMessage(m),
});

self.onmessage = (e: MessageEvent<ToWorker>) => { void handle(e.data); };
