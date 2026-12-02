/**
 * The Veil bake, page side: a worker when the page has one, the main thread otherwise (and when the worker errors
 * or answers without what was asked). bakeVeilCube resolves with the six RGBA8 cube faces (clouds.ts bakeFaces);
 * bakeVeil resolves with the faces and the star vertex data (stars.ts prepareStars over catalog.ts buildCatalog),
 * both made in the worker so the main thread pays neither.
 */
import { buildCatalog } from './catalog.js';
import { CUBE_SIZE } from './constants.js';
import { bakeFaces } from './clouds.js';
import { prepareStars, type VeilStars } from './stars.js';
import type { VeilBakeReply, VeilBakeRequest } from './veilBake.worker.js';

/** How long a worker may take before it is terminated and the main thread bakes instead (ms). */
export const VEIL_BAKE_TIMEOUT_MS = 60_000;

/** Where the bake runs; tests replace makeWorker (and may replace the main-thread fallback and the timeout). */
export interface VeilBakeDeps {
  /** A started worker, or null when the page has none. */
  makeWorker(): Worker | null;
  /** The main-thread bake (default: bakeFaces, plus the stars when asked). */
  local?: (req: VeilBakeRequest) => VeilBakeReply;
  /** Default VEIL_BAKE_TIMEOUT_MS. */
  timeoutMs?: number;
}

const defaultDeps: VeilBakeDeps = {
  makeWorker: () => (typeof Worker === 'undefined'
    ? null
    : new Worker(new URL('./veilBake.worker.ts', import.meta.url), { type: 'module', name: 'dw-veil-bake' })),
};

const localBake = (req: VeilBakeRequest): VeilBakeReply => (req.stars
  ? { faces: bakeFaces(req.size), stars: prepareStars(buildCatalog()) }
  : { faces: bakeFaces(req.size) });

/**
 * The bake: the worker's reply, or the main-thread bake when there is no worker, the worker errors (onerror, onmessageerror), answers
 * without what was asked, or stays silent past the timeout (it is then terminated). Settles exactly once; a throwing fallback REJECTS
 * (never a promise that hangs: the installer would wait on it forever and the retail dome would never be replaced or retried).
 */
function run(req: VeilBakeRequest, deps: VeilBakeDeps): Promise<VeilBakeReply> {
  const local = deps.local ?? localBake;
  let worker: Worker | null = null;
  try { worker = deps.makeWorker(); } catch { worker = null; }
  if (!worker) return new Promise<VeilBakeReply>((resolve) => resolve(local(req)));
  const w = worker;
  return new Promise<VeilBakeReply>((resolve, reject) => {
    let done = false;
    const finish = (reply: () => VeilBakeReply): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { w.terminate(); } catch { /* already gone */ }
      try { resolve(reply()); } catch (err) { reject(err); }
    };
    const timer = setTimeout(() => finish(() => local(req)), deps.timeoutMs ?? VEIL_BAKE_TIMEOUT_MS);
    w.onmessage = (e: MessageEvent<VeilBakeReply>) => finish(() => (req.stars && !e.data?.stars ? local(req) : e.data));
    w.onerror = () => finish(() => local(req));
    w.onmessageerror = () => finish(() => local(req));
    try { w.postMessage(req); } catch { finish(() => local(req)); }
  });
}

export function bakeVeilCube(size: number = CUBE_SIZE, deps: VeilBakeDeps = defaultDeps): Promise<Uint8Array[]> {
  return run({ size }, deps).then((r) => r.faces);
}

/** The faces and the stars, from one worker (or the main thread when there is none). */
export function bakeVeil(size: number = CUBE_SIZE, deps: VeilBakeDeps = defaultDeps): Promise<{ faces: Uint8Array[]; stars: VeilStars }> {
  return run({ size, stars: true }, deps)
    .then((r) => ({ faces: r.faces, stars: r.stars! }));
}
