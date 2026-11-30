/**
 * DreamWeave perf (worker-drawn portal tunnel): the worker's logic, with its
 * environment injected so tests drive it without a worker or a GPU
 * (portalTunnel.worker.ts wires the real one).
 *
 * The worker draws and nothing else. Between main ticks it carries the last
 * TeleportAnimation snapshot forward with tunnelViewAt at its own clock,
 * converted to the main clock (worker timeOrigin + performance.now() - main
 * timeOrigin, in ms; GameUI's clock is that over 1000), so the tunnel keeps
 * moving while the main thread is stalled. With a PINNED clock (capture
 * tooling) it draws exactly the frame the main thread posted, never an
 * extrapolation, so pinned screenshots are deterministic.
 *
 * The draw loop runs only between `begin` and `end`; `end` clears to black
 * once so the next mount never shows the last tunnel's frame.
 */
import { tunnelViewAt } from '../../effects/PortalSpaceModel.js';
import type { PortalTunnelAssets } from './PortalTunnelAssets.js';
import type { ReplayMiss } from './RecordedDatSource.js';
import { describeMiss } from './RecordedDatSource.js';
import type { TunnelRenderState, TunnelSamplerState } from './PortalTunnelState.js';
import {
  TUNNEL_STATS_INTERVAL_MS,
  type MainToWorker, type TunnelBeginMsg, type TunnelInitMsg, type TunnelViewMsg, type WorkerToMain,
} from './PortalTunnelProtocol.js';

/** The slice of PortalSpaceRenderer the worker drives. */
export interface TunnelDrawTarget {
  clock: () => number;
  startAnimation(nowMs?: number): void;
  setGameFov(gameFovDeg: number | undefined): void;
  setAmbientScale(ambientScale: number): void;
  setView(rollDeg: number, viewDistanceRatio: number | null): void;
  render(): void;
  resize(width: number, height: number): void;
  dispose(): void;
}

export interface TunnelWorkerEnv {
  post(msg: WorkerToMain): void;
  /** The worker's performance.now(). */
  now(): number;
  /** The worker's performance.timeOrigin. */
  readonly timeOrigin: number;
  /** requestAnimationFrame (its timestamp is on the worker's clock), or a timer fallback. */
  requestFrame(cb: (timestamp?: number) => void): number;
  cancelFrame(id: number): void;
  applyRenderState(state: TunnelRenderState): void;
  applySampler(state: TunnelSamplerState): void;
  /** RetailLighting.setObjectAmbientScale in this realm. */
  setObjectAmbientScale(scale: number): void;
  /** Build the tunnel over the recorded assets; `misses` lists every read the recording could not answer, then and later. */
  build(init: TunnelInitMsg, assets: PortalTunnelAssets): { target: TunnelDrawTarget; misses: () => readonly ReplayMiss[] };
  /** One black clear of the canvas's current drawing buffer. */
  clearToBlack(canvas: OffscreenCanvas): void;
  /** Close the worker (self.close). */
  close(): void;
}

export class TunnelWorkerCore {
  private init: TunnelInitMsg | null = null;
  private target: TunnelDrawTarget | null = null;
  private misses: () => readonly ReplayMiss[] = () => [];
  private reportedMisses = 0;
  /** A miss or build error: never draw again (the main thread falls back). */
  private broken = false;
  private running = false;
  private pinned = false;
  private view: TunnelViewMsg | null = null;
  private firstViewPending = false;
  private frameId: number | null = null;
  private pendingFrames: number[] = [];
  private lastStatsAt = 0;
  private lost = false;
  private disposing = false;
  private cssW = 0;
  private cssH = 0;
  /** The main-clock ms the current draw is for: the renderer's animation clock reads it. */
  private drawNowMs = 0;

  constructor(private readonly env: TunnelWorkerEnv) {}

  /** The renderer the worker built (tests and probes). */
  get drawTarget(): TunnelDrawTarget | null { return this.target; }

  /** The draw loop is running (between begin and end, context live). */
  get drawing(): boolean { return this.running && !this.lost && !this.broken; }

  /** The worker's clock now, on the main clock (ms). */
  mainNow(): number {
    return this.toMain(this.env.now());
  }

  private toMain(workerMs: number): number {
    return this.env.timeOrigin + workerMs - (this.init?.mainTimeOrigin ?? this.env.timeOrigin);
  }

  handle(msg: MainToWorker): void {
    try {
      switch (msg.type) {
        case 'init': return this.onInit(msg);
        case 'assets': return this.onAssets(msg.assets);
        case 'begin': return this.onBegin(msg);
        case 'view': return this.onView(msg);
        case 'resize': return this.onResize(msg.cssW, msg.cssH);
        case 'prefs': this.env.applySampler(msg.sampler); this.checkMisses(); return;
        case 'end': return this.onEnd();
        case 'dispose': return this.onDispose();
      }
    } catch (e) {
      this.fail(`${msg.type} threw: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private fail(reason: string): void {
    if (this.broken) return;
    this.broken = true;
    this.stopLoop();
    this.env.post({ type: 'failed', reason });
  }

  private onInit(msg: TunnelInitMsg): void {
    if (this.init) { this.fail('init twice'); return; }
    this.init = msg;
    this.cssW = msg.cssW;
    this.cssH = msg.cssH;
    this.env.applyRenderState(msg.state);
  }

  private onAssets(assets: PortalTunnelAssets): void {
    if (!this.init) { this.fail('assets before init'); return; }
    if (this.target) { this.fail('assets twice'); return; }
    const built = this.env.build(this.init, assets);
    this.target = built.target;
    this.misses = built.misses;
    if (this.checkMisses()) return;
    // Warm: the first draw compiles the tunnel's programs now, not at the first teleport.
    this.target.render();
    if (this.checkMisses()) return;
    this.env.clearToBlack(this.init.canvas);
    this.env.post({ type: 'ready' });
  }

  /** Report new misses (once); true when the tunnel is broken. */
  private checkMisses(): boolean {
    const m = this.misses();
    if (m.length > this.reportedMisses) {
      this.reportedMisses = m.length;
      this.fail(`asset miss: ${m.slice(0, 4).map(describeMiss).join(', ')}${m.length > 4 ? ` (+${m.length - 4})` : ''}`);
    }
    return this.broken;
  }

  private onBegin(msg: TunnelBeginMsg): void {
    const t = this.target;
    if (!t || this.broken) return;
    this.pinned = msg.clock.kind === 'pinned';
    this.drawNowMs = msg.clock.kind === 'pinned' ? msg.clock.ms : msg.animStartMs;
    t.clock = () => this.drawNowMs;
    t.setGameFov(msg.gameFovDeg);
    t.setAmbientScale(msg.ambientScaleAtMount);
    if (msg.cssW !== this.cssW || msg.cssH !== this.cssH) this.onResize(msg.cssW, msg.cssH);
    t.startAnimation(msg.animStartMs);
    this.view = null;
    this.firstViewPending = true;
    this.running = true;
    this.pendingFrames = [];
    this.lastStatsAt = this.mainNow();
    this.schedule();
  }

  private onView(msg: TunnelViewMsg): void {
    if (!this.running) return;
    this.view = msg;
    // The mount's first frame is drawn at once, not a vsync later.
    if (this.firstViewPending && !this.lost && !this.broken) {
      this.firstViewPending = false;
      this.draw(this.mainNow());
    }
  }

  private onResize(cssW: number, cssH: number): void {
    this.cssW = cssW;
    this.cssH = cssH;
    this.target?.resize(cssW, cssH);
  }

  private onEnd(): void {
    this.running = false;
    this.stopLoop();
    this.flushStats();
    this.view = null;
    if (this.init && !this.lost && !this.broken) this.env.clearToBlack(this.init.canvas);
  }

  private onDispose(): void {
    this.disposing = true;
    this.running = false;
    this.stopLoop();
    this.flushStats();
    // PortalSpaceRenderer.dispose releases the context (forceContextLoss); deliberate, never reported.
    this.target?.dispose();
    this.target = null;
    this.env.close();
  }

  /** The canvas's webglcontextlost (the entry calls preventDefault). */
  onContextLost(): void {
    if (this.disposing || this.lost) return;
    this.lost = true;
    this.stopLoop();
    this.env.post({ type: 'lost' });
  }

  /** The canvas's webglcontextrestored: three re-creates its GL state and re-uploads on the next draw. */
  onContextRestored(): void {
    if (this.disposing || !this.lost) return;
    this.lost = false;
    this.env.post({ type: 'restored' });
    if (this.running) this.schedule();
    else if (this.init && !this.broken) this.env.clearToBlack(this.init.canvas);
  }

  private schedule(): void {
    if (this.frameId !== null || !this.drawing) return;
    this.frameId = this.env.requestFrame((ts) => this.onFrame(ts));
  }

  private stopLoop(): void {
    if (this.frameId !== null) { this.env.cancelFrame(this.frameId); this.frameId = null; }
  }

  private onFrame(timestamp?: number): void {
    this.frameId = null;
    if (!this.drawing) return;
    this.draw(timestamp !== undefined ? this.toMain(timestamp) : this.mainNow());
    this.schedule();
  }

  /** Draw at main-clock `tMain`: the posted frame when pinned, else the snapshot carried forward. */
  private draw(tMain: number): void {
    const v = this.view;
    const t = this.target;
    if (!v || !t) return;
    let at: number;
    let roll: number;
    let ratio: number | null;
    if (this.pinned) {
      at = v.nowMs;
      roll = v.frame.rollDeg;
      ratio = v.frame.viewDistanceRatio;
    } else {
      // Never behind the tick the main thread posted (a vsync timestamp can precede it).
      at = Math.max(tMain, v.nowMs);
      const f = tunnelViewAt(v.snapshot, at / 1000);
      roll = f.rollDeg;
      ratio = f.viewDistanceRatio;
    }
    this.drawNowMs = at;
    this.env.setObjectAmbientScale(v.ambientScale);
    t.setView(roll, ratio);
    t.render();
    if (this.checkMisses()) return;
    this.pendingFrames.push(tMain);
    if (tMain - this.lastStatsAt >= TUNNEL_STATS_INTERVAL_MS) this.flushStats(tMain);
  }

  private flushStats(at: number = this.mainNow()): void {
    this.lastStatsAt = at;
    if (this.pendingFrames.length === 0) return;
    const frames = this.pendingFrames;
    this.pendingFrames = [];
    this.env.post({ type: 'stats', frames });
  }
}
