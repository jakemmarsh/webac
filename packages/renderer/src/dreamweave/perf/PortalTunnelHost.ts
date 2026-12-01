/**
 * DreamWeave perf (worker-drawn portal tunnel): the main thread's side of one
 * tunnel worker. Owns the worker, the placeholder canvas whose control it
 * transferred (ONE WebGL context for the worker's life, never released per
 * teleport), the recorded assets and the tunnel Animation the main thread's
 * PortalAnimClock runs. One proxy at a time (PortalTunnelProxy) draws through it.
 *
 * Health: the worker's context events never reach the page's window, so the
 * host feeds ContextHealth itself; a deliberate release (dispose) is never
 * reported by the worker, and the canvas is marked data-ac-intentional-loss.
 */
import type { Animation } from '@ac/dat-parser/file-types/Animation.js';
import { describeCanvas, recordContextEvent, type ContextHealth } from '../../ui/ContextHealth.js';
import type { RecordedTunnel } from './PortalTunnelAssets.js';
import {
  captureContextState, captureSamplerState, sameState,
  type TunnelContextState, type TunnelSamplerState,
} from './PortalTunnelState.js';
import type { MainToWorker, WorkerToMain } from './PortalTunnelProtocol.js';

/** The slice of Worker the host uses. */
export interface TunnelWorkerLike {
  postMessage(msg: MainToWorker, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<WorkerToMain>) => void) | null;
  onmessageerror: ((e: MessageEvent) => void) | null;
  onerror: ((e: ErrorEvent) => void) | null;
  terminate(): void;
}

/** The placeholder canvas: an element whose control moves to the worker. */
export interface TunnelCanvasLike {
  transferControlToOffscreen(): OffscreenCanvas;
  readonly dataset: DOMStringMap;
}

/** What one proxy hears from the host while it is attached. */
export interface TunnelHostListener {
  /** The worker's context was lost, it reported a failure (an asset miss or another), or it went silent: draw on the main thread now. */
  onWorkerUnusable(why: TunnelSwapReason): void;
  /** The worker posted presented frames (it is drawing). */
  onStats(): void;
}

export interface TunnelHostDeps {
  makeWorker(): TunnelWorkerLike;
  makeCanvas(): HTMLCanvasElement & TunnelCanvasLike;
  /** Record the tunnel's DAT reads now (recordPortalTunnelAssets over the interface portal). */
  record(): RecordedTunnel;
  /** The page's performance.timeOrigin. */
  timeOrigin: number;
  cssSize(): { w: number; h: number };
  dpr(): number;
  /** Presented worker frames (main-clock ms), in arrival order. */
  onFrames(times: number[]): void;
  /** The page's ContextHealth counters, when installed. */
  health(): ContextHealth | null;
  log?: Pick<Console, 'warn' | 'error'>;
}

export type TunnelHostStatus = 'priming' | 'ready' | 'failed' | 'disposed';

/** Why a mounted tunnel left the worker for the main thread (window.__ac.portalTunnel.swaps). */
export type TunnelSwapReason = 'watchdog' | 'lost' | 'failed' | 'miss';

/** The failure reason the proxy's watchdog reports (PortalTunnelHost.silent). */
export const SILENT_REASON = 'silent: no stats';

/** The prefix of the failure reason for the Worker's own error event (a script that failed to load or threw uncaught). */
export const WORKER_ERROR_PREFIX = 'worker error';

/**
 * Failure reasons that will not get better with a new worker when they come
 * before the worker ever reported ready: its error event (the script did not
 * load), or an init / assets failure it posted (e.g. no WebGL2 in a worker:
 * 'assets threw: ...'). Not 'asset miss', 'record threw' (the page's
 * recording), 'messageerror' or the watchdog's silence, which stay counted.
 * An incomplete recording is never one of these: the host posts no assets
 * until the recording is complete (tryAssets), so it fails nothing.
 */
export function isFatalBeforeReady(reason: string | null): boolean {
  return reason !== null && (reason.startsWith(`${WORKER_ERROR_PREFIX}:`) || /^(init|assets) /.test(reason));
}

/** How the page differs from what a worker was started for: nothing, only the pixel ratio, or the context-level state. */
export type TunnelPageMismatch = 'none' | 'dpr' | 'state';

export class PortalTunnelHost {
  readonly canvas: HTMLCanvasElement & TunnelCanvasLike;
  private readonly worker: TunnelWorkerLike;
  private statusValue: TunnelHostStatus = 'priming';
  private everReadyValue = false;
  private failReason: string | null = null;
  private lostValue = false;
  private assetsPosted = false;
  private animValue: Animation | null = null;
  private warnedIncomplete = false;
  private incompleteReasonValue: string | null = null;
  private listener: TunnelHostListener | null = null;
  /** What init carried: a change to either needs a new worker. */
  readonly contextState: TunnelContextState;
  readonly dpr: number;
  private sampler: TunnelSamplerState;

  constructor(private readonly deps: TunnelHostDeps) {
    this.contextState = captureContextState();
    this.sampler = captureSamplerState();
    this.dpr = deps.dpr();
    this.canvas = deps.makeCanvas();
    this.worker = deps.makeWorker();
    try {
      this.worker.onmessage = (e) => this.onMessage(e.data);
      this.worker.onerror = (e) => this.markFailed(`${WORKER_ERROR_PREFIX}: ${e.message}`);
      this.worker.onmessageerror = () => this.markFailed('messageerror');
      const offscreen = this.canvas.transferControlToOffscreen();
      const { w, h } = deps.cssSize();
      this.worker.postMessage({
        type: 'init', canvas: offscreen, mainTimeOrigin: deps.timeOrigin, cssW: w, cssH: h, dpr: this.dpr,
        state: { context: this.contextState, sampler: this.sampler },
      }, [offscreen]);
      this.tryAssets();
    } catch (e) {
      // No host will own this worker: stop it now rather than leave it running.
      this.worker.terminate();
      throw e;
    }
  }

  get status(): TunnelHostStatus { return this.statusValue; }
  get failureReason(): string | null { return this.failReason; }
  /** The worker's context is lost (and not restored yet). */
  get lost(): boolean { return this.lostValue; }
  /** The worker built the tunnel from complete assets and is drawing-ready. */
  get ready(): boolean { return this.statusValue === 'ready'; }
  /** The worker reported ready at least once. */
  get everReady(): boolean { return this.everReadyValue; }
  /** It failed before it ever reported ready, for a reason a new worker would hit again (isFatalBeforeReady). */
  get failedFatally(): boolean { return this.statusValue === 'failed' && !this.everReadyValue && isFatalBeforeReady(this.failReason); }
  /** The tunnel Animation (main thread's PortalAnimClock), parsed from the recorded bytes. */
  get anim(): Animation | null { return this.animValue; }
  /** Assets are still waiting for streamed files. */
  get awaitingAssets(): boolean { return !this.assetsPosted && this.statusValue === 'priming'; }

  /** Record and post the assets once they are complete (call again when streamed files land). */
  tryAssets(): void {
    if (this.assetsPosted || this.statusValue !== 'priming') return;
    let rec: RecordedTunnel;
    try {
      rec = this.deps.record();
    } catch (e) {
      this.markFailed(`record threw: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (!rec.complete) {
      this.incompleteReasonValue = rec.reason ?? 'incomplete';
      if (this.warnedIncomplete) return;
      this.warnedIncomplete = true;
      this.deps.log?.warn(`[AC] portal tunnel worker: assets not ready (${rec.reason ?? 'incomplete'}); the tunnel draws on the main thread until they are`);
      return;
    }
    this.animValue = rec.anim;
    this.incompleteReasonValue = null;
    this.assetsPosted = true;
    this.worker.postMessage({ type: 'assets', assets: rec.assets });
  }

  /** Why the last recording was incomplete (assets not posted yet), or null. */
  get incompleteReason(): string | null { return this.incompleteReasonValue; }

  /**
   * The proxy's watchdog saw no stats while the worker should have been
   * drawing: fail this worker (logged once), so the next mount replaces it
   * and the replacement counts toward the cap.
   */
  silent(): void {
    this.markFailed(SILENT_REASON);
  }

  /** Whether this worker can still serve the page as it is now (same context state and pixel ratio). */
  matchesPage(): boolean {
    return this.pageMismatch() === 'none';
  }

  /** Which part of the page no longer matches this worker ('state' wins when both changed). */
  pageMismatch(): TunnelPageMismatch {
    if (!sameState(captureContextState(), this.contextState)) return 'state';
    return this.deps.dpr() === this.dpr ? 'none' : 'dpr';
  }

  /** Post the sampler preferences if they changed since the worker last had them (applied there in place). */
  syncPrefs(): void {
    const now = captureSamplerState();
    if (sameState(now, this.sampler)) return;
    this.sampler = now;
    this.post({ type: 'prefs', sampler: now });
  }

  attach(listener: TunnelHostListener): void { this.listener = listener; }
  detach(listener: TunnelHostListener): void { if (this.listener === listener) this.listener = null; }

  post(msg: MainToWorker): void {
    if (this.statusValue === 'disposed') return;
    this.worker.postMessage(msg);
  }

  private onMessage(msg: WorkerToMain): void {
    if (this.statusValue === 'disposed') return;
    switch (msg.type) {
      case 'ready':
        if (this.statusValue === 'priming') { this.statusValue = 'ready'; this.everReadyValue = true; }
        return;
      case 'failed':
        this.markFailed(msg.reason);
        return;
      case 'stats':
        this.deps.onFrames(msg.frames);
        this.listener?.onStats();
        return;
      case 'lost':
        this.lostValue = true;
        this.noteHealth('webglcontextlost');
        this.listener?.onWorkerUnusable('lost');
        return;
      case 'restored':
        this.lostValue = false;
        this.noteHealth('webglcontextrestored');
        return;
    }
  }

  private markFailed(reason: string): void {
    if (this.statusValue === 'failed' || this.statusValue === 'disposed') return;
    this.statusValue = 'failed';
    this.failReason = reason;
    this.deps.log?.warn(`[AC] portal tunnel worker failed (${reason}); the tunnel draws on the main thread`);
    this.listener?.onWorkerUnusable(reason === SILENT_REASON ? 'watchdog' : reason.startsWith('asset miss') ? 'miss' : 'failed');
  }

  /** ContextHealth's own record and log line, as its window listener would write them for a page canvas. */
  private noteHealth(type: 'webglcontextlost' | 'webglcontextrestored'): void {
    const h = this.deps.health();
    if (!h || !recordContextEvent(h, type, this.canvas)) return;
    const msg = `[AC] graphics context ${type.replace('context', ' context ')} on ${describeCanvas(this.canvas)} (portal tunnel worker)`;
    if (type === 'webglcontextlost') this.deps.log?.error(msg); else this.deps.log?.warn(msg);
  }

  /** Release the worker: it frees its context (deliberately) and closes; terminated as a backstop. */
  dispose(): void {
    if (this.statusValue === 'disposed') return;
    this.canvas.dataset.acIntentionalLoss = '1';
    this.worker.postMessage({ type: 'dispose' });
    this.statusValue = 'disposed';
    this.listener = null;
    const w = this.worker;
    setTimeout(() => w.terminate(), 2000);
  }
}
