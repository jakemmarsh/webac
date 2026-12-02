/**
 * The sky-detail bake (moon discs and the sun, skyBake.ts), page side: a worker when the page has one, the main thread otherwise (and when the worker
 * errors, answers with nothing usable, or stays silent past the timeout). The same shape as the Veil's bake
 * (sky/veilBake.ts). The source bytes are COPIED into the request: they belong to TextureManager's decoded image,
 * which must not be transferred away.
 */
import type { MoonBakeParams } from './moonBake.js';
import type { MoonBakeReply, MoonBakeRequest } from './moonBake.worker.js';
import { bakedSize, bakeRequest, type SkyBakeSpec } from './skyBake.js';

/** How long a worker may take before it is terminated and the main thread bakes instead (ms). */
export const MOON_BAKE_TIMEOUT_MS = 30_000;

export interface MoonBakeDeps {
  /** A started worker, or null when the page has none. */
  makeWorker(): Worker | null;
  /** The main-thread bake (default: skyBake.ts bakeRequest). */
  local?: (req: MoonBakeRequest) => MoonBakeReply;
  /** Default MOON_BAKE_TIMEOUT_MS. */
  timeoutMs?: number;
}

export const defaultMoonBakeDeps: MoonBakeDeps = {
  makeWorker: () => (typeof Worker === 'undefined'
    ? null
    : new Worker(new URL('./moonBake.worker.ts', import.meta.url), { type: 'module', name: 'dw-moon-bake' })),
};

const localBake = (req: MoonBakeRequest): MoonBakeReply => bakeRequest(req);

const usable = (r: MoonBakeReply | undefined, req: MoonBakeRequest): boolean => {
  if (!r || !(r.data instanceof Uint8Array)) return false;
  const want = bakedSize(req);
  return r.width === want.width && r.height === want.height && r.data.length === r.width * r.height * 4;
};

/** Settles exactly once; a throwing fallback rejects (never a promise that hangs). */
export function runMoonBake(
  src: { width: number; height: number; data: Uint8Array | Uint8ClampedArray }, what: MoonBakeParams | SkyBakeSpec, deps: MoonBakeDeps = defaultMoonBakeDeps,
): Promise<MoonBakeReply> {
  // A bare MoonBakeParams is a moon (the original signature).
  const spec: SkyBakeSpec = 'kind' in what ? (what.kind === 'sun' ? { kind: 'sun' } : { kind: 'moon', params: { ...what.params } }) : { kind: 'moon', params: { ...what } };
  const req: MoonBakeRequest = { width: src.width, height: src.height, data: new Uint8Array(src.data), spec };
  const local = deps.local ?? localBake;
  let worker: Worker | null = null;
  try { worker = deps.makeWorker(); } catch { worker = null; }
  if (!worker) return new Promise<MoonBakeReply>((resolve) => resolve(local(req)));
  const w = worker;
  return new Promise<MoonBakeReply>((resolve, reject) => {
    let done = false;
    const finish = (reply: () => MoonBakeReply): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { w.terminate(); } catch { /* already gone */ }
      try { resolve(reply()); } catch (err) { reject(err); }
    };
    const timer = setTimeout(() => finish(() => local(req)), deps.timeoutMs ?? MOON_BAKE_TIMEOUT_MS);
    w.onmessage = (e: MessageEvent<MoonBakeReply>) => finish(() => (usable(e.data, req) ? e.data : local(req)));
    w.onerror = () => finish(() => local(req));
    w.onmessageerror = () => finish(() => local(req));
    // Cloned, not transferred: the main-thread fallback may still need the bytes after a worker failure.
    try { w.postMessage(req); } catch { finish(() => local(req)); }
  });
}
