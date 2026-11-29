/**
 * The game-file worker's message handling, with its browser dependencies
 * injected so it can be tested. gameFiles.worker.ts wires it to OPFS, fetch,
 * navigator.locks and postMessage.
 *
 * Every operation that writes or deletes the files takes the Web Lock
 * `dreamweave-dats-v1` with ifAvailable, and is refused (not queued) when
 * another tab holds it: a download, a local import, cancel with discard,
 * and the work-directory sweep.
 */
import { MegaDownload, discardPartialDownloads } from './megaDownload.js';
import { importLocalFiles } from './localImport.js';
import { sweepWorkDir } from './sweep.js';
import type { GameFileStore } from './store.js';
import type { StorageEstimateLike } from './storageCheck.js';
import type { FetchFn } from './megaApi.js';
import { PauseGate } from './throttle.js';
import { DATS_LOCK_NAME } from './pins.js';
import type { FromWorker, ToWorker } from './protocol.js';
import type { AcquisitionProgress, AcquisitionResult, CommandResult } from './types.js';
import type { DatStateV1 } from './state.js';

export const LOCK_NAME = DATS_LOCK_NAME;
export const BUSY_MESSAGE = 'The game files are already being downloaded or copied in another tab or window.';

export interface LockManagerLike {
  request<T>(name: string, opts: { ifAvailable: boolean }, cb: (lock: unknown) => Promise<T>): Promise<T>;
}

export interface WorkerCoreDeps {
  openStore: () => Promise<GameFileStore>;
  fetch: FetchFn;
  estimate: () => Promise<StorageEstimateLike | null>;
  /** navigator.locks; absent means single-tab (no cross-tab exclusion). */
  locks: LockManagerLike | null;
  readState: () => Promise<DatStateV1 | null>;
  post: (m: FromWorker) => void;
}

const busyJob = (): AcquisitionResult => ({ ok: false, status: 'error', error: BUSY_MESSAGE, perFile: [], state: null, busy: true });

export function createWorkerCore(deps: WorkerCoreDeps): (msg: ToWorker) => Promise<void> {
  let store: Promise<GameFileStore> | null = null;
  let job: { abort: AbortController; mega: MegaDownload | null; gate: PauseGate; done: Promise<void> } | null = null;
  const getStore = () => (store ??= deps.openStore().catch((e) => { store = null; throw e; }));

  /** Run under the lock, or return `refused` when another tab holds it. */
  async function exclusive<T>(run: () => Promise<T>, refused: () => T): Promise<T> {
    if (!deps.locks) return run();
    return deps.locks.request(LOCK_NAME, { ifAvailable: true }, async (lock) => (lock ? run() : refused()));
  }

  return async function handle(msg: ToWorker): Promise<void> {
    switch (msg.type) {
      case 'start-mega':
      case 'import-local': {
        if (job) { deps.post({ type: 'result', id: msg.id, result: busyJob() }); return; }
        const abort = new AbortController();
        const gate = new PauseGate();
        let finished!: () => void;
        job = { abort, mega: null, gate, done: new Promise((r) => { finished = r; }) };
        const mine = job;
        let result: AcquisitionResult;
        try {
          const s = await getStore();
          const onProgress = (progress: AcquisitionProgress) => deps.post({ type: 'progress', progress });
          result = await exclusive<AcquisitionResult>(async () => {
            if (msg.type === 'start-mega') {
              const mega = new MegaDownload({ store: s, fetch: deps.fetch, estimate: deps.estimate, onProgress, gate }, msg.options);
              mine.mega = mega;
              return mega.run(abort.signal, msg.storagePersisted);
            }
            return importLocalFiles(msg.files, { store: s, estimate: deps.estimate, onProgress, gate }, abort.signal, msg.storagePersisted);
          }, busyJob);
        } catch (e) {
          result = { ok: false, status: 'error', error: (e as Error)?.message ?? String(e), perFile: [], state: null };
        } finally {
          job = null;
          finished();
        }
        deps.post({ type: 'result', id: msg.id, result });
        return;
      }
      case 'pause': job?.mega?.pause(); job?.gate.pause(); return;
      case 'resume': job?.mega?.resume(); job?.gate.resume(); return;
      case 'throttle': job?.mega?.setThrottle(msg.throttle); return;
      case 'cancel': {
        const running = job;
        running?.abort.abort();
        let result: CommandResult = { ok: true };
        if (msg.discard) {
          // Our own job releases its handles and the lock first; another tab's job makes us refuse.
          if (running) await running.done;
          try {
            const s = await getStore();
            result = await exclusive<CommandResult>(async () => { await discardPartialDownloads(s); return { ok: true }; }, () => ({ ok: false, busy: true, error: BUSY_MESSAGE }));
          } catch (e) {
            result = { ok: false, error: (e as Error)?.message ?? String(e) };
          }
        }
        deps.post({ type: 'command', id: msg.id, result });
        return;
      }
      case 'sweep': {
        let result: CommandResult;
        if (job) result = { ok: false, busy: true, error: BUSY_MESSAGE };
        else {
          try {
            const s = await getStore();
            result = await exclusive<CommandResult>(async () => ({ ok: true, removed: (await sweepWorkDir(s)).removed }), () => ({ ok: false, busy: true, error: BUSY_MESSAGE }));
          } catch (e) {
            result = { ok: false, error: (e as Error)?.message ?? String(e) };
          }
        }
        deps.post({ type: 'command', id: msg.id, result });
        return;
      }
      case 'read-state': {
        deps.post({ type: 'state', id: msg.id, state: await deps.readState() });
        return;
      }
    }
  };
}
