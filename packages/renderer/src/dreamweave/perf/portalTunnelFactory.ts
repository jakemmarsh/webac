/**
 * DreamWeave perf (worker-drawn portal tunnel): which renderer draws a tunnel.
 *
 * The tunnel shown while logging in or teleporting is drawn from the main
 * thread's requestAnimationFrame, so every main-thread stall while the world
 * loads froze it (worst gap 433-450 ms unthrottled, about 1.9 s at a 4x CPU
 * throttle). In the DreamWeave edition a Web Worker draws it on an
 * OffscreenCanvas from the same DAT bytes with the same code, so a stall of
 * the main thread's JavaScript no longer stops it. It does not hide a
 * synchronous shader compile or a very large texture upload.
 *
 * ON BY DEFAULT in the DreamWeave edition; `?portalworker=0` (or `false`,
 * `off`, `no`, any case) turns it off: a kill switch read from the page URL on
 * every build, not only where URL overrides are honoured. With it off, in the upstream edition, or on a
 * browser without Worker or transferControlToOffscreen, nothing is primed, no
 * worker exists, and every tunnel is the main thread's
 * `new PortalSpaceRenderer(...)` with the same arguments as before.
 *
 * selectPortalTunnelPath is the one decision, made once per tunnel at mount.
 */
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { onDatMissResolved } from '@ac/dat-parser/streaming/DatMiss.js';
import { PortalSpaceRenderer } from '../../effects/PortalSpaceRenderer.js';
import { currentObjectAmbientScale } from '../../models/RetailLighting.js';
import type { SetupModelRenderer } from '../../models/SetupModelRenderer.js';
import type { ContextHealth } from '../../ui/ContextHealth.js';
import { debugBag } from '../../utils/debugGlobals.js';
import { isDreamWeave } from '../edition.js';
import { recordPortalTunnelAssets } from './PortalTunnelAssets.js';
import { PortalTunnelHost, type TunnelHostDeps, type TunnelSwapReason } from './PortalTunnelHost.js';
import {
  PortalTunnelProxy, type PortalSpaceTunnel, type PortalTunnelGameHooks, type PortalTunnelMountArgs, type PortalTunnelProxyDeps,
} from './PortalTunnelProxy.js';

export type { PortalSpaceTunnel, PortalTunnelGameHooks } from './PortalTunnelProxy.js';

/** Every condition the worker path needs; any false one means today's main-thread renderer. */
export interface PortalTunnelPathInputs {
  /** The page URL does not turn it off (portalWorkerSwitchOn). */
  switchOn: boolean;
  /** isDreamWeave(). */
  dreamWeave: boolean;
  /** `Worker` exists. */
  hasWorker: boolean;
  /** HTMLCanvasElement.prototype.transferControlToOffscreen exists. */
  hasOffscreen: boolean;
  /** The worker reported `ready` (its tunnel built from complete assets). */
  workerReady: boolean;
  /** The worker's WebGL context is lost and not restored. */
  contextLost: boolean;
}

/** THE selection: the worker draws this tunnel only if every condition holds. */
export function selectPortalTunnelPath(i: PortalTunnelPathInputs): 'worker' | 'main' {
  return i.switchOn && i.dreamWeave && i.hasWorker && i.hasOffscreen && i.workerReady && !i.contextLost ? 'worker' : 'main';
}

/** The values of `?portalworker=` that turn the worker path off (compared lower-cased). */
const PORTAL_WORKER_OFF = new Set(['0', 'false', 'off', 'no']);

/** On unless the page URL says `?portalworker=` 0, false, off or no (any case); absent or any other value is on. */
export function portalWorkerSwitchOn(search: string): boolean {
  const v = new URLSearchParams(search).get('portalworker');
  return v === null || !PORTAL_WORKER_OFF.has(v.toLowerCase());
}

/** The page facts the selection and the worker read; tests replace them (setPortalTunnelEnvForTest). */
export interface PortalTunnelEnv {
  search(): string;
  dreamWeave(): boolean;
  hasWorker(): boolean;
  hasOffscreen(): boolean;
  hostDeps(record: () => ReturnType<typeof recordPortalTunnelAssets>, onFrames: (t: number[]) => void): TunnelHostDeps;
  proxyDeps(): Omit<PortalTunnelProxyDeps, 'onSwap'>;
  /** The page's performance.now() (the streamed-arrival retry throttle). */
  now(): number;
  /** setTimeout (the trailing streamed-arrival retry). */
  later(fn: () => void, ms: number): void;
}

const defaultEnv: PortalTunnelEnv = {
  search: () => (typeof location !== 'undefined' ? location.search : ''),
  dreamWeave: () => isDreamWeave(),
  hasWorker: () => typeof Worker !== 'undefined',
  hasOffscreen: () => typeof HTMLCanvasElement !== 'undefined'
    && typeof (HTMLCanvasElement.prototype as Partial<HTMLCanvasElement>).transferControlToOffscreen === 'function',
  hostDeps: (record, onFrames) => ({
    makeWorker: () => new Worker(new URL('./portalTunnel.worker.ts', import.meta.url), { type: 'module', name: 'acjs-portal-tunnel' }),
    makeCanvas: () => document.createElement('canvas'),
    record,
    timeOrigin: performance.timeOrigin,
    cssSize: () => ({ w: window.innerWidth, h: window.innerHeight }),
    dpr: () => window.devicePixelRatio,
    onFrames,
    health: () => (window as unknown as { __acHealth?: ContextHealth }).__acHealth ?? null,
    log: console,
  }),
  proxyDeps: () => ({
    ambientScale: currentObjectAmbientScale,
    createFallback: (a) => new PortalSpaceRenderer(a.width, a.height, a.setupModelRenderer, a.portalDb, a.gameFovDeg),
    now: () => performance.now(),
    hidden: () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
    requestFrame: (cb) => requestAnimationFrame(cb),
    cancelFrame: (id) => cancelAnimationFrame(id),
  }),
  now: () => performance.now(),
  later: (fn, ms) => { setTimeout(fn, ms); },
};

let env: PortalTunnelEnv = defaultEnv;

/** Tests: replace page facts (null restores the real ones) and forget any primed worker. */
export function setPortalTunnelEnvForTest(e: Partial<PortalTunnelEnv> | null): void {
  resetPortalTunnelForTest();
  env = e ? { ...defaultEnv, ...e } : defaultEnv;
}

/** One frame the tunnel worker presented, on the page's performance.now() clock (tools/lib/perf-measure-lib.ts TunnelFrame). */
export interface PortalTunnelFrame { t: number; source: 'worker' }

/** A mounted tunnel that left the worker for the main thread, at page time `t` (ms). */
export interface PortalTunnelSwap { t: number; why: TunnelSwapReason }

/**
 * Where the worker path stands: 'ready' (the next tunnel is the worker's),
 * 'priming' (waiting for the worker), 'incomplete: <reason>' (the recording is
 * waiting for streamed files), 'failed' (the next mount replaces the worker),
 * 'lost' (its context is lost), 'retired' (past the replacement cap: off for
 * the session).
 */
export type PortalTunnelState = 'priming' | 'ready' | 'failed' | 'lost' | 'retired' | `incomplete: ${string}`;

/**
 * window.__ac.portalTunnel, created only when a worker is primed (switch on,
 * DreamWeave, Worker and offscreen present) and debug globals are enabled:
 * frames the worker presented (tools/lib/perf-measure-lib.ts reads only
 * `frames`), every swap to the main thread, and the state now.
 */
export interface PortalTunnelTooling {
  frames: PortalTunnelFrame[];
  swaps: PortalTunnelSwap[];
  state(): PortalTunnelState;
}

/** How many presented frames window.__ac.portalTunnel.frames keeps (the newest). */
export const PORTAL_TUNNEL_FRAMES_KEPT = 4000;
/**
 * A worker that failed or no longer fits the page's context-level state is
 * replaced at most this many times a session. A pixel-ratio-only change
 * (browser zoom, another monitor) replaces it without counting. A worker
 * that failed before it ever reported ready, from its error event or an
 * init / assets failure (isFatalBeforeReady), retires at once; a worker that
 * was ready and then failed is a counted failure.
 */
export const PORTAL_TUNNEL_MAX_REPLACEMENTS = 3;
/** Streamed arrivals retry an incomplete recording at most this often (ms); a trailing retry catches the last batch. */
export const PORTAL_TUNNEL_RECORD_RETRY_MS = 1000;

export interface PortalTunnelPrimeArgs {
  /** The interface portal (the DAT GameUI's tunnel is built from). */
  portalDb: DatDatabase;
  /** client_highres.dat as the interface TextureManager has it now (mounted late when streamed). */
  highResDb: () => DatDatabase | null;
}

interface Session {
  args: PortalTunnelPrimeArgs;
  host: PortalTunnelHost;
  replacements: number;
  /** Past the replacement cap: the worker path is off for the rest of the session. */
  retired: boolean;
  readonly frames: PortalTunnelFrame[];
  readonly swaps: PortalTunnelSwap[];
  readonly tooling: PortalTunnelTooling;
  unsubscribe: () => void;
  lastRetryAt: number;
  retryPending: boolean;
}

let session: Session | null = null;

function staticInputs(): Pick<PortalTunnelPathInputs, 'switchOn' | 'dreamWeave' | 'hasWorker' | 'hasOffscreen'> {
  return { switchOn: portalWorkerSwitchOn(env.search()), dreamWeave: env.dreamWeave(), hasWorker: env.hasWorker(), hasOffscreen: env.hasOffscreen() };
}

function newHost(s: Pick<Session, 'args' | 'frames'>): PortalTunnelHost {
  const onFrames = (times: number[]): void => {
    for (const t of times) s.frames.push({ t, source: 'worker' });
    if (s.frames.length > PORTAL_TUNNEL_FRAMES_KEPT) s.frames.splice(0, s.frames.length - PORTAL_TUNNEL_FRAMES_KEPT);
  };
  return new PortalTunnelHost(env.hostDeps(() => recordPortalTunnelAssets(s.args.portalDb, s.args.highResDb()), onFrames));
}

/**
 * Start the tunnel worker early (main.ts, once the interface portal is known)
 * so the first login's tunnel is already the worker's. Does nothing unless the
 * switch is on and the page can run it: with the switch off no worker is created.
 * Returns whether a worker is primed.
 */
export function primePortalTunnelWorker(args: PortalTunnelPrimeArgs): boolean {
  if (session) return true;
  const st = staticInputs();
  if (!(st.switchOn && st.dreamWeave && st.hasWorker && st.hasOffscreen)) return false;
  try {
    const frames: PortalTunnelFrame[] = [];
    const host = newHost({ args, frames });
    const swaps: PortalTunnelSwap[] = [];
    const s: Session = {
      args, host, replacements: 0, retired: false, frames, swaps, unsubscribe: () => {}, lastRetryAt: env.now(), retryPending: false,
      tooling: { frames, swaps, state: () => sessionState(s) },
    };
    exposeTooling(s);
    // Streamed files landed: a recording that missed them can complete now (throttled; batches arrive every ~50 ms).
    s.unsubscribe = onDatMissResolved(() => retryAssets(s));
    session = s;
    return true;
  } catch (e) {
    console.warn('[AC] portal tunnel worker could not start; the tunnel draws on the main thread', e);
    return false;
  }
}

/** The worker path's state now (PortalTunnelTooling.state). */
function sessionState(s: Session): PortalTunnelState {
  if (s.retired) return 'retired';
  const h = s.host;
  if (h.lost) return 'lost';
  if (h.status === 'ready') return 'ready';
  if (h.status === 'failed' || h.status === 'disposed') return 'failed';
  const why = h.incompleteReason;
  return why ? `incomplete: ${why}` : 'priming';
}

/** Put the tooling object on window.__ac (debug pages only); again at each mount, since main.ts may replace window.__ac. */
function exposeTooling(s: Session): void {
  const bag = debugBag();
  if (bag.portalTunnel !== s.tooling) bag.portalTunnel = s.tooling;
}

/** Re-record an incomplete recording, at most once per PORTAL_TUNNEL_RECORD_RETRY_MS, with one trailing retry. */
function retryAssets(s: Session): void {
  if (session !== s || s.retired || !s.host.awaitingAssets) return;
  const wait = s.lastRetryAt + PORTAL_TUNNEL_RECORD_RETRY_MS - env.now();
  if (wait > 0) {
    if (!s.retryPending) {
      s.retryPending = true;
      env.later(() => { s.retryPending = false; retryAssets(s); }, wait);
    }
    return;
  }
  s.lastRetryAt = env.now();
  s.host.tryAssets();
}

/**
 * Decide, once per mount, whether the session's worker can serve it:
 * 'ok' as it is; 'replaced' when it failed or no longer fits the page (pixel
 * ratio, context-level state) and a new worker was started (not ready until it
 * answers, so this mount draws on the main thread); 'retired' when the stale
 * or failed worker is released and every later tunnel draws on the main
 * thread: past the replacement cap, after a failure before the worker ever
 * reported ready (PortalTunnelHost.failedFatally), or when a replacement
 * could not be started.
 */
function refreshSession(s: Session): 'ok' | 'replaced' | 'retired' {
  if (s.retired) return 'retired';
  const h = s.host;
  const failed = h.status === 'failed';
  const mismatch = failed || h.status === 'disposed' || h.lost ? 'none' : h.pageMismatch();
  if (!failed && mismatch === 'none') return 'ok';
  const fatal = h.failedFatally; // read before dispose(), which leaves 'failed'
  h.dispose();
  if (fatal) {
    return retire(s, `portal tunnel worker could not start (${h.failureReason}); the tunnel draws on the main thread from now on`);
  }
  // A pixel-ratio-only change (zoom, another monitor) is not a failure: replace without counting it.
  const counts = mismatch !== 'dpr';
  if (counts && s.replacements >= PORTAL_TUNNEL_MAX_REPLACEMENTS) {
    return retire(s, `portal tunnel worker replaced ${s.replacements} times this session; the tunnel draws on the main thread from now on`);
  }
  if (counts) s.replacements++;
  try {
    s.host = newHost(s);
  } catch (e) {
    console.warn('[AC] portal tunnel worker could not restart', e);
    return retire(s, 'portal tunnel worker could not restart; the tunnel draws on the main thread from now on');
  }
  return 'replaced';
}

/** Turn the worker path off for the rest of the session (the host is already released). */
function retire(s: Session, why: string): 'retired' {
  s.retired = true;
  console.warn(`[AC] ${why}`);
  return 'retired';
}

/** The primed worker's host (tests and probes). */
export function portalTunnelHost(): PortalTunnelHost | null { return session?.host ?? null; }

/**
 * GameUI.mountPortalSpaceTunnel's renderer: the worker's proxy when
 * selectPortalTunnelPath says so, else today's PortalSpaceRenderer built
 * from exactly today's arguments.
 */
export function createPortalSpaceTunnel(
  width: number,
  height: number,
  setupModelRenderer: SetupModelRenderer | null | undefined,
  portalDb: DatDatabase | null | undefined,
  gameFovDeg: number | undefined,
  game: PortalTunnelGameHooks,
): PortalSpaceTunnel {
  const s = session;
  if (s) exposeTooling(s);
  const fit = s ? refreshSession(s) : 'retired';
  const host = s?.host ?? null;
  const path = selectPortalTunnelPath({
    ...staticInputs(),
    workerReady: fit === 'ok' && (host?.ready ?? false),
    contextLost: host?.lost ?? false,
  });
  if (path === 'worker' && s && host) {
    host.syncPrefs();
    const args: PortalTunnelMountArgs = { width, height, setupModelRenderer, portalDb, gameFovDeg };
    const onSwap = (why: TunnelSwapReason): void => { s.swaps.push({ t: env.now(), why }); };
    return new PortalTunnelProxy(host, args, game, { ...env.proxyDeps(), onSwap });
  }
  return new PortalSpaceRenderer(width, height, setupModelRenderer, portalDb, gameFovDeg);
}

/** Tests: drop the primed worker (disposed) and its listener. */
export function resetPortalTunnelForTest(): void {
  if (!session) return;
  session.unsubscribe();
  session.host.dispose();
  session = null;
}
