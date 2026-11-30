/**
 * DreamWeave perf (worker-drawn portal tunnel): the messages between the
 * main thread (PortalTunnelHost / PortalTunnelProxy) and the worker
 * (portalTunnel.worker.ts / PortalTunnelWorkerCore).
 *
 * The state machine stays on the main thread: TeleportAnimation, the hold,
 * LoginComplete, the notice, the sounds, the world zoom and every DOM fade.
 * The worker only draws, and never runs animation hooks (the drone plays from
 * the main thread's PortalAnimClock, on the same ticks as before).
 *
 * Times: `*Ms` fields are main-clock milliseconds (the page's
 * performance.now()), the clock GameUI's portalClock reads (seconds there).
 * The worker converts its own clock with the main thread's timeOrigin.
 *
 * main -> worker, in order:
 *   init    once per worker: the transferred OffscreenCanvas, the main
 *           timeOrigin, the CSS size and device pixel ratio, the render state.
 *   assets  once per worker: the recorded DAT reads; the worker builds the
 *           tunnel, warms its programs, clears to black, answers ready/failed.
 *   begin   per tunnel mount: the animation start, FOV, ambient at mount,
 *           size, and whether the clock is live or pinned.
 *   view    every main tick while the tunnel is up: the snapshot the worker
 *           extrapolates from, the frame main drew, the live ambient scale.
 *   resize  the page resized while the tunnel is up.
 *   prefs   texture sampler preferences changed (applied in place).
 *   end     the tunnel unmounted: one black clear, then the draw loop stops.
 *   dispose the worker is being replaced: release the context and close.
 * worker -> main:
 *   ready / failed(reason)   after assets (failed may also follow a later miss).
 *   stats                    about every 500 ms while drawing: presented frame
 *                            times on the main clock.
 *   lost / restored          the worker's WebGL context (never sent for the
 *                            deliberate release on dispose).
 */
import type { TunnelViewSnapshot, TunnelView } from '../../effects/PortalSpaceModel.js';
import type { TunnelRenderState, TunnelSamplerState } from './PortalTunnelState.js';
import type { PortalTunnelAssets } from './PortalTunnelAssets.js';

export interface TunnelInitMsg {
  type: 'init';
  canvas: OffscreenCanvas;
  /** The page's performance.timeOrigin (the worker's differs). */
  mainTimeOrigin: number;
  cssW: number;
  cssH: number;
  dpr: number;
  state: TunnelRenderState;
}

export interface TunnelAssetsMsg { type: 'assets'; assets: PortalTunnelAssets }

/** The clock GameUI drives the tunnel with: wall time, or pinned by capture tooling (GameUI.pinPortalSpace). */
export type TunnelClockMode = { kind: 'live' } | { kind: 'pinned'; ms: number };

export interface TunnelBeginMsg {
  type: 'begin';
  /** set_sequence_animation's start (main-clock ms): PortalAnimClock.start's argument. */
  animStartMs: number;
  /** The game FOV preference the main thread's renderer would be built with (undefined = retail's 90). */
  gameFovDeg: number | undefined;
  /** RetailLighting's object ambient scale when the tunnel mounted (PortalSpaceRenderer reads it at construction). */
  ambientScaleAtMount: number;
  cssW: number;
  cssH: number;
  clock: TunnelClockMode;
}

export interface TunnelViewMsg {
  type: 'view';
  /** The main tick's clock (main-clock ms; the pinned value when pinned). */
  nowMs: number;
  /** TeleportAnimation.snapshot() after this tick's update. */
  snapshot: TunnelViewSnapshot;
  /** What the main thread's renderer would draw this tick (setView's arguments). */
  frame: TunnelView;
  /** RetailLighting's object ambient scale now (the materials' shared uniform). */
  ambientScale: number;
}

/** The pixel ratio is fixed per worker (a change replaces the worker), so only the CSS size travels. */
export interface TunnelResizeMsg { type: 'resize'; cssW: number; cssH: number }
export interface TunnelPrefsMsg { type: 'prefs'; sampler: TunnelSamplerState }
export interface TunnelEndMsg { type: 'end' }
export interface TunnelDisposeMsg { type: 'dispose' }

export type MainToWorker =
  | TunnelInitMsg | TunnelAssetsMsg | TunnelBeginMsg | TunnelViewMsg
  | TunnelResizeMsg | TunnelPrefsMsg | TunnelEndMsg | TunnelDisposeMsg;

export interface TunnelReadyMsg { type: 'ready' }
export interface TunnelFailedMsg { type: 'failed'; reason: string }
export interface TunnelStatsMsg { type: 'stats'; frames: number[] }
export interface TunnelLostMsg { type: 'lost' }
export interface TunnelRestoredMsg { type: 'restored' }

export type WorkerToMain = TunnelReadyMsg | TunnelFailedMsg | TunnelStatsMsg | TunnelLostMsg | TunnelRestoredMsg;

/** How often the worker posts its presented frames while drawing (ms). */
export const TUNNEL_STATS_INTERVAL_MS = 500;
