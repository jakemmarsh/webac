/**
 * DreamWeave perf (worker-drawn portal tunnel): the worker's real environment,
 * built from a worker scope. Side-effect free until startTunnelWorker runs, so
 * tests drive the same setup with a fake scope (portalTunnel.worker.ts only
 * calls startTunnelWorker(self)).
 *
 * The build is the real one: replayed DATs -> buildTunnelChain ->
 * PortalSpaceRenderer drawing into the transferred canvas (no window,
 * updateStyle false).
 */
import { PortalSpaceRenderer } from '../../effects/PortalSpaceRenderer.js';
import { installRetailFog } from '../../effects/RetailFog.js';
import { setObjectAmbientScale } from '../../models/RetailLighting.js';
import { buildTunnelChain } from './PortalTunnelAssets.js';
import { ReplayDatSource, type ReplayMiss } from './RecordedDatSource.js';
import { applySamplerState, applyTunnelRenderState } from './PortalTunnelState.js';
import { TunnelWorkerCore, type TunnelWorkerEnv } from './PortalTunnelWorkerCore.js';
import type { MainToWorker, WorkerToMain } from './PortalTunnelProtocol.js';

/** The slice of DedicatedWorkerGlobalScope the tunnel worker uses. */
export interface TunnelWorkerScope {
  postMessage(msg: WorkerToMain): void;
  onmessage: ((e: MessageEvent<MainToWorker>) => void) | null;
  requestAnimationFrame?: (cb: (ts: number) => void) => number;
  cancelAnimationFrame?: (id: number) => void;
  close(): void;
}

/** The worker environment over `scope`; `core` is the core the canvas's context events go to. */
export function createWorkerEnv(scope: TunnelWorkerScope, core: () => TunnelWorkerCore): TunnelWorkerEnv {
  const hasRaf = typeof scope.requestAnimationFrame === 'function';
  return {
    post: (msg) => scope.postMessage(msg),
    now: () => performance.now(),
    timeOrigin: performance.timeOrigin,
    requestFrame: (cb) => (hasRaf ? scope.requestAnimationFrame!(cb) : (setTimeout(() => cb(), 16) as unknown as number)),
    cancelFrame: (id) => { if (hasRaf) scope.cancelAnimationFrame!(id); else clearTimeout(id); },
    applyRenderState: applyTunnelRenderState,
    applySampler: applySamplerState,
    setObjectAmbientScale,
    build: (init, assets) => {
      const misses: ReplayMiss[] = [];
      const portal = new ReplayDatSource(assets.portal, (m) => misses.push(m));
      const highRes = assets.highRes ? new ReplayDatSource(assets.highRes, (m) => misses.push(m)) : null;
      const chain = buildTunnelChain(portal.db, highRes?.db ?? null);
      const canvas = init.canvas;
      canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); core().onContextLost(); });
      canvas.addEventListener('webglcontextrestored', () => core().onContextRestored());
      const target = new PortalSpaceRenderer(init.cssW, init.cssH, chain.setupModelRenderer, portal.db, undefined,
        { canvas, pixelRatio: init.dpr, updateStyle: false });
      return { target, misses: () => misses };
    },
    clearToBlack: (canvas) => {
      const gl = canvas.getContext('webgl2') as WebGL2RenderingContext | null;
      if (!gl || gl.isContextLost()) return;
      // PortalSpaceRenderer's clear colour is already black; three's cached clear state stays true.
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    },
    close: () => scope.close(),
  };
}

/**
 * Start the tunnel worker on `scope`: retail's fog chunks (main.ts installs
 * them at boot, and three's chunks are per realm), the core, the message handler.
 */
export function startTunnelWorker(scope: TunnelWorkerScope): TunnelWorkerCore {
  installRetailFog();
  const core: TunnelWorkerCore = new TunnelWorkerCore(createWorkerEnv(scope, () => core));
  scope.onmessage = (e) => core.handle(e.data);
  return core;
}
