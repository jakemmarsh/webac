/**
 * A worker-drawn portal tunnel with no worker and no GPU: the main thread's
 * host and proxy (dreamweave/perf/) talk to a real TunnelWorkerCore through a
 * synchronous message stub, the core drives a recording draw target, and the
 * worker's frame clock is stepped by hand. The fallback renderer is a recorder.
 *
 * Clocks: the page's timeOrigin is MAIN_ORIGIN and the worker's WORKER_ORIGIN,
 * so a worker performance.now() of w is the main-clock time w + WORKER_ORIGIN - MAIN_ORIGIN.
 */
import type { AnimationHook } from '../../packages/dat-parser/src/file-types/AnimationHook.js';
import type { Animation } from '../../packages/dat-parser/src/file-types/Animation.js';
import type { ContextHealth } from '../../packages/renderer/src/ui/ContextHealth.js';
import { TunnelWorkerCore, type TunnelDrawTarget } from '../../packages/renderer/src/dreamweave/perf/PortalTunnelWorkerCore.js';
import type { MainToWorker, WorkerToMain } from '../../packages/renderer/src/dreamweave/perf/PortalTunnelProtocol.js';
import type { ReplayMiss } from '../../packages/renderer/src/dreamweave/perf/RecordedDatSource.js';
import type { TunnelRenderState, TunnelSamplerState } from '../../packages/renderer/src/dreamweave/perf/PortalTunnelState.js';
import type { PortalSpaceTunnel, PortalTunnelMountArgs } from '../../packages/renderer/src/dreamweave/perf/PortalTunnelProxy.js';
import type { PortalTunnelEnv } from '../../packages/renderer/src/dreamweave/perf/portalTunnelFactory.js';

export const MAIN_ORIGIN = 1000;
export const WORKER_ORIGIN = 5000;

export interface Draw { at: number; roll: number; ratio: number | null; ambient: number }

/** The draw target the core drives: records every call. */
export class FakeTarget implements TunnelDrawTarget {
  clock: () => number = () => 0;
  draws: Draw[] = [];
  started: number[] = [];
  fov: Array<number | undefined> = [];
  ambientAtMount: number[] = [];
  resizes: Array<[number, number]> = [];
  disposed = 0;
  private roll = 0;
  private ratio: number | null = null;
  constructor(private readonly ambient: () => number, private readonly onRender: () => void = () => {}) {}
  startAnimation(nowMs?: number): void { this.started.push(nowMs ?? this.clock()); }
  setGameFov(f: number | undefined): void { this.fov.push(f); }
  setAmbientScale(a: number): void { this.ambientAtMount.push(a); }
  setView(r: number, v: number | null): void { this.roll = r; this.ratio = v; }
  render(): void { this.onRender(); this.draws.push({ at: this.clock(), roll: this.roll, ratio: this.ratio, ambient: this.ambient() }); }
  resize(w: number, h: number): void { this.resizes.push([w, h]); }
  dispose(): void { this.disposed++; }
}

/** The main-thread fallback (today's PortalSpaceRenderer), as a recorder. */
export class FakeFallback implements PortalSpaceTunnel {
  clock: () => number = () => 0;
  onHook: ((hook: AnimationHook) => void) | null = null;
  readonly domElement = { style: { cssText: '' } } as unknown as HTMLCanvasElement;
  started: number[] = [];
  views: Array<[number, number | null]> = [];
  renders = 0;
  resizes: Array<[number, number]> = [];
  disposed = 0;
  constructor(readonly args: PortalTunnelMountArgs) {}
  get animFrame(): number { return 0; }
  startAnimation(nowMs?: number): void { this.started.push(nowMs ?? this.clock()); }
  setView(r: number, v: number | null): void { this.views.push([r, v]); }
  render(): void { this.renders++; }
  resize(w: number, h: number): void { this.resizes.push([w, h]); }
  rebuildIfIncomplete(): boolean { return false; }
  dispose(): void { this.disposed++; }
}

/** One fake worker: the stub channel plus the core and its target. */
export interface FakeWorkerSide {
  core: TunnelWorkerCore;
  target: FakeTarget | null;
  /** Every main -> worker message, with its transfer list. */
  inbox: Array<{ msg: MainToWorker; transfer?: Transferable[] }>;
  /** Every worker -> main message. */
  outbox: WorkerToMain[];
  /** Pending frame callbacks (requestFrame). */
  frameQueue: Map<number, (ts?: number) => void>;
  cancelled: number;
  clears: number;
  closed: boolean;
  terminated: boolean;
  ambient: number;
  renderState: TunnelRenderState | null;
  samplers: TunnelSamplerState[];
  misses: ReplayMiss[];
}

export interface RigOptions {
  /** Called on every target render (e.g. to push a replay miss). */
  onRender?: (side: FakeWorkerSide) => void;
  /** The recording is incomplete (the host must not post assets). */
  incomplete?: boolean;
  anim?: Animation | null;
  /** The fake Worker's postMessage throws for this message type (e.g. 'assets': a DataCloneError). */
  postThrowsOn?: MainToWorker['type'];
  /** The worker's build throws this message (e.g. no WebGL2 in a worker): the core posts 'assets threw: ...'. */
  buildThrows?: string;
  /** The placeholder canvas (default: a plain object); a DOM test passes a real element. */
  makeCanvas?: () => { transferControlToOffscreen(): OffscreenCanvas; dataset: DOMStringMap };
}

export class TunnelRig {
  workerNow = 0;
  dpr = 1;
  ambient = 1.25;
  /** The page URL's search: none, as a player's page has (the worker path is on by default). */
  search = '';
  dreamWeave = true;
  /** The next makeWorker() throws (a replacement that cannot start). */
  makeWorkerThrows = false;
  sides: FakeWorkerSide[] = [];
  canvases: Array<{ transfers: number; dataset: Record<string, string>; style: { cssText: string }; parentNode: unknown }> = [];
  fallbacks: FakeFallback[] = [];
  health: ContextHealth = { webglLost: 0, webglRestored: 0, canvas2dLost: 0, canvas2dRestored: 0, fontSheetBad: 0, events: [] };
  recordCalls = 0;
  incomplete: boolean;
  /** document.hidden for the proxy's watchdog. */
  hidden = false;
  /** Queue worker -> main messages instead of delivering them (a stalled main thread); deliverMain() flushes. */
  holdMain = false;
  private heldMain: Array<() => void> = [];
  /** The page's requestAnimationFrame queue (the proxy's watchdog). */
  mainFrames = new Map<number, () => void>();
  private nextMainFrame = 1;
  /** env.later timers: [due main-clock ms, fn]. */
  timers: Array<[number, () => void]> = [];

  constructor(private readonly opts: RigOptions = {}) {
    this.incomplete = opts.incomplete ?? false;
  }

  get side(): FakeWorkerSide { return this.sides[this.sides.length - 1]; }

  /** The main clock now (ms) for the current worker time. */
  get mainNow(): number { return this.workerNow + WORKER_ORIGIN - MAIN_ORIGIN; }
  set mainNow(ms: number) { this.workerNow = ms - WORKER_ORIGIN + MAIN_ORIGIN; }

  /** Deliver the worker -> main messages held while holdMain was set. */
  deliverMain(): void {
    const held = this.heldMain;
    this.heldMain = [];
    for (const f of held) f();
  }

  /** Run one page animation frame (the proxy's watchdog) at the current main time. */
  stepMainFrame(): boolean {
    const first = this.mainFrames.entries().next();
    if (first.done) return false;
    const [id, cb] = first.value;
    this.mainFrames.delete(id);
    cb();
    return true;
  }

  /** Run env.later timers due by the current main time. */
  runTimers(): number {
    const due = this.timers.filter(([at]) => at <= this.mainNow);
    this.timers = this.timers.filter(([at]) => at > this.mainNow);
    for (const [, fn] of due) fn();
    return due.length;
  }

  /** Run the core's pending frame callback at the current worker time (as a vsync timestamp). */
  stepFrame(): boolean {
    const s = this.side;
    const first = s.frameQueue.entries().next();
    if (first.done) return false;
    const [id, cb] = first.value;
    s.frameQueue.delete(id);
    cb(this.workerNow);
    return true;
  }

  private makeSide(): FakeWorkerSide {
    let nextId = 1;
    const side = {
      target: null, inbox: [], outbox: [], frameQueue: new Map(), cancelled: 0, clears: 0, closed: false, terminated: false,
      ambient: 1, renderState: null, samplers: [], misses: [],
    } as unknown as FakeWorkerSide;
    let onmessage: ((e: MessageEvent<WorkerToMain>) => void) | null = null;
    side.core = new TunnelWorkerCore({
      post: (msg) => {
        side.outbox.push(msg);
        const deliver = (): void => { onmessage?.({ data: msg } as MessageEvent<WorkerToMain>); };
        if (this.holdMain) this.heldMain.push(deliver); else deliver();
      },
      now: () => this.workerNow,
      timeOrigin: WORKER_ORIGIN,
      requestFrame: (cb) => { const id = nextId++; side.frameQueue.set(id, cb); return id; },
      cancelFrame: (id) => { if (side.frameQueue.delete(id)) side.cancelled++; },
      applyRenderState: (s) => { side.renderState = s; },
      applySampler: (s) => { side.samplers.push(s); },
      setObjectAmbientScale: (a) => { side.ambient = a; },
      build: () => {
        if (this.opts.buildThrows) throw new Error(this.opts.buildThrows);
        side.target = new FakeTarget(() => side.ambient, () => this.opts.onRender?.(side));
        return { target: side.target, misses: () => side.misses };
      },
      clearToBlack: () => { side.clears++; },
      close: () => { side.closed = true; },
    });
    const worker = {
      postMessage: (msg: MainToWorker, transfer?: Transferable[]) => {
        if (msg.type === this.opts.postThrowsOn) throw new Error(`test: postMessage(${msg.type}) threw`);
        side.inbox.push({ msg, transfer }); side.core.handle(msg); },
      get onmessage() { return onmessage; },
      set onmessage(fn) { onmessage = fn; },
      onerror: null as ((e: ErrorEvent) => void) | null,
      onmessageerror: null as ((e: MessageEvent) => void) | null,
      terminate: () => { side.terminated = true; },
    };
    (side as unknown as { worker: unknown }).worker = worker;
    this.sides.push(side);
    return side;
  }

  /** The factory's page facts and dependencies, all fakes. */
  env(): Partial<PortalTunnelEnv> {
    return {
      search: () => this.search,
      dreamWeave: () => this.dreamWeave,
      hasWorker: () => true,
      hasOffscreen: () => true,
      hostDeps: (_record, onFrames) => ({
        makeWorker: () => {
          if (this.makeWorkerThrows) throw new Error('test: makeWorker threw');
          return (this.makeSide() as unknown as { worker: never }).worker;
        },
        makeCanvas: () => {
          if (this.opts.makeCanvas) {
            const el = this.opts.makeCanvas();
            this.canvases.push(el as never);
            return el as never;
          }
          const c = {
            transfers: 0, dataset: {} as Record<string, string>, style: { cssText: '' }, parentNode: null as unknown,
            transferControlToOffscreen() { c.transfers++; return { fakeOffscreen: true } as unknown as OffscreenCanvas; },
          };
          this.canvases.push(c);
          return c as never;
        },
        record: () => {
          this.recordCalls++;
          return {
            assets: { portal: { header: { blockSize: 0, dataSet: 0, dataSubset: 0, masterMapId: 0 }, files: [], has: [] }, highRes: null },
            anim: this.opts.anim ?? null,
            complete: !this.incomplete,
            reason: this.incomplete ? 'test: incomplete' : null,
          };
        },
        timeOrigin: MAIN_ORIGIN,
        cssSize: () => ({ w: 800, h: 600 }),
        dpr: () => this.dpr,
        onFrames,
        health: () => this.health,
        log: { warn: (m: string) => console.warn(m), error: (m: string) => console.error(m) },
      }),
      proxyDeps: () => ({
        ambientScale: () => this.ambient,
        createFallback: (a) => { const f = new FakeFallback(a); this.fallbacks.push(f); return f; },
        now: () => this.mainNow,
        hidden: () => this.hidden,
        requestFrame: (cb) => { const id = this.nextMainFrame++; this.mainFrames.set(id, cb); return id; },
        cancelFrame: (id) => { this.mainFrames.delete(id); },
      }),
      now: () => this.mainNow,
      later: (fn, ms) => { this.timers.push([this.mainNow + ms, fn]); },
    };
  }
}

/** A seeded RandDouble source for TeleportAnimation (deterministic rolls; mulberry32). */
export function seededRand(seed = 7): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
