/**
 * DreamWeave perf: the tunnel worker's real environment
 * (dreamweave/perf/portalTunnelWorkerEnv.ts), driven with a fake worker scope.
 * portalTunnel.worker.ts is one call to startTunnelWorker(self), so this is
 * the worker entry's whole setup: retail's fog chunks installed once, the
 * message handler, the frame source, and the real build path over the replay
 * (a recording without the tunnel's files fails loudly, it does not draw).
 */
import { describe, it, expect, vi } from 'vitest';
import { createStubGl } from './_harness/stubGl.js';
import type { MainToWorker, WorkerToMain } from '../packages/renderer/src/dreamweave/perf/PortalTunnelProtocol.js';
import { captureTunnelRenderState } from '../packages/renderer/src/dreamweave/perf/PortalTunnelState.js';

const fog = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../packages/renderer/src/effects/RetailFog.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../packages/renderer/src/effects/RetailFog.js')>();
  return { ...real, installRetailFog: () => { fog.calls++; real.installRetailFog(); } };
});

const { startTunnelWorker, createWorkerEnv } = await import('../packages/renderer/src/dreamweave/perf/portalTunnelWorkerEnv.js');

function fakeScope(withRaf: boolean) {
  const posted: WorkerToMain[] = [];
  const frames: Array<(ts: number) => void> = [];
  const scope = {
    posted, frames, closed: 0,
    postMessage: (m: WorkerToMain) => { posted.push(m); },
    onmessage: null as ((e: MessageEvent<MainToWorker>) => void) | null,
    close() { scope.closed++; },
    ...(withRaf ? {
      requestAnimationFrame: (cb: (ts: number) => void) => frames.push(cb),
      cancelAnimationFrame: () => {},
    } : {}),
  };
  return scope;
}

/** A transferred canvas stand-in: the stub GL context, and recorded context-event listeners. */
function stubOffscreen() {
  const stub = createStubGl(64, 64);
  const listeners: Record<string, Array<(e: { preventDefault(): void }) => void>> = {};
  const canvas = Object.assign(stub.canvas, {
    addEventListener: (type: string, fn: (e: { preventDefault(): void }) => void) => { (listeners[type] ??= []).push(fn); },
  }) as unknown as OffscreenCanvas;
  return { canvas, listeners, stub };
}

const EMPTY = { header: { blockSize: 0x400, dataSet: 1, dataSubset: 0, masterMapId: 0 }, files: [], has: [] };

describe('startTunnelWorker (the worker entry\'s setup)', () => {
  it('installs retail fog once, sets the message handler, and returns the core', () => {
    const before = fog.calls;
    const scope = fakeScope(true);
    const core = startTunnelWorker(scope);
    expect(fog.calls - before).toBe(1);
    expect(typeof scope.onmessage).toBe('function');
    expect(core.drawing).toBe(false);
  });

  it('the real build over a replay that lacks the tunnel\'s files: failed with the miss, never ready', () => {
    const scope = fakeScope(true);
    startTunnelWorker(scope);
    const { canvas, listeners } = stubOffscreen();
    const send = (msg: MainToWorker): void => scope.onmessage!({ data: msg } as MessageEvent<MainToWorker>);
    send({ type: 'init', canvas, mainTimeOrigin: performance.timeOrigin, cssW: 64, cssH: 64, dpr: 1, state: captureTunnelRenderState() });
    send({ type: 'assets', assets: { portal: EMPTY, highRes: null } });
    expect(scope.posted.map((m) => m.type)).toEqual(['failed']);
    expect((scope.posted[0] as { reason: string }).reason).toBe('asset miss: get 0x25000010, get 0x02000306, get 0x030005ac');
    // The worker's context listeners are on the canvas (beside three.js's own): a loss is prevented and reported.
    expect(listeners.webglcontextlost.length).toBeGreaterThanOrEqual(2);
    expect(listeners.webglcontextrestored.length).toBeGreaterThanOrEqual(2);
    let prevented = 0;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const fn of listeners.webglcontextlost) fn({ preventDefault: () => { prevented++; } });
    expect(prevented).toBe(listeners.webglcontextlost.length); // three's and the worker's both prevent it
    expect(scope.posted.at(-1)).toEqual({ type: 'lost' });
    for (const fn of listeners.webglcontextrestored) fn({ preventDefault: () => {} });
    expect(scope.posted.at(-1)).toEqual({ type: 'restored' });
    log.mockRestore();
    send({ type: 'dispose' });
    expect(scope.closed).toBe(1);
  });

  it('draws with the scope\'s requestAnimationFrame when it has one, and a timer otherwise', () => {
    vi.useFakeTimers();
    try {
      let n = 0;
      const withRaf = fakeScope(true);
      const envRaf = createWorkerEnv(withRaf, () => { throw new Error('unused'); });
      envRaf.requestFrame(() => { n++; });
      expect(withRaf.frames).toHaveLength(1);
      withRaf.frames[0](0);
      const noRaf = fakeScope(false);
      const envTimer = createWorkerEnv(noRaf, () => { throw new Error('unused'); });
      envTimer.requestFrame(() => { n++; });
      vi.advanceTimersByTime(16);
      expect(n).toBe(2);
      expect(envTimer.timeOrigin).toBe(performance.timeOrigin);
    } finally {
      vi.useRealTimers();
    }
  });
});
