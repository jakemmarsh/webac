/**
 * DreamWeave perf: which renderer draws a portal tunnel
 * (dreamweave/perf/portalTunnelFactory.ts selectPortalTunnelPath).
 *
 * The worker path is OFF by default: only `?portalworker=1`, in the DreamWeave
 * edition, with Worker and transferControlToOffscreen, a worker that reported
 * ready and a live context, draws a tunnel off the main thread. Anything else
 * is today's `new PortalSpaceRenderer(...)` with today's five arguments, and
 * with the switch absent no worker is ever created.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  selectPortalTunnelPath, portalWorkerSwitchOn, primePortalTunnelWorker, createPortalSpaceTunnel, portalTunnelHost,
  setPortalTunnelEnvForTest, type PortalTunnelPathInputs,
} from '../packages/renderer/src/dreamweave/perf/portalTunnelFactory.js';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition.js';

const ctorCalls: unknown[][] = [];
vi.mock('../packages/renderer/src/effects/PortalSpaceRenderer.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../packages/renderer/src/effects/PortalSpaceRenderer.js')>();
  class RecordingPortalSpaceRenderer {
    constructor(...args: unknown[]) { ctorCalls.push(args); }
  }
  return { ...real, PortalSpaceRenderer: RecordingPortalSpaceRenderer };
});

const KEYS: Array<keyof PortalTunnelPathInputs> = ['switchOn', 'dreamWeave', 'hasWorker', 'hasOffscreen', 'workerReady', 'contextLost'];
const GOOD: PortalTunnelPathInputs = { switchOn: true, dreamWeave: true, hasWorker: true, hasOffscreen: true, workerReady: true, contextLost: false };

const g = globalThis as Record<string, unknown>;
const SAVED_KEYS = ['location', 'Worker', 'HTMLCanvasElement', 'document', 'window'] as const;
const saved = Object.fromEntries(SAVED_KEYS.map((k) => [k, g[k]]));

/** What the real default host dependencies did on this page. */
const made = {
  workers: [] as Array<{ url: string; opts: unknown; posted: Array<{ msg: { type: string } & Record<string, unknown>; transfer?: unknown[] }> }>,
  transfers: 0,
  canvases: 0,
};

/**
 * A page: its URL, its edition and what the browser has. `document` and
 * `window` always exist (a real page has them), so the switch and the
 * capability checks, not a missing DOM, are what keeps the worker away.
 */
function page(o: { search: string; dreamWeave: boolean; worker: boolean; offscreen: boolean }): void {
  g.location = { search: o.search };
  if (o.dreamWeave) setEdition({ edition: 'dreamweave', features: { automation: false } }); else setEdition({ edition: 'webac', features: { automation: false } });
  g.Worker = o.worker ? class {
    onmessage = null; onerror = null; onmessageerror = null;
    readonly posted: Array<{ msg: { type: string } & Record<string, unknown>; transfer?: unknown[] }> = [];
    constructor(url: URL, opts: unknown) { made.workers.push({ url: String(url), opts, posted: this.posted }); }
    postMessage(msg: { type: string } & Record<string, unknown>, transfer?: unknown[]): void { this.posted.push({ msg, transfer }); }
    terminate(): void {}
  } : undefined;
  g.HTMLCanvasElement = o.offscreen ? class { transferControlToOffscreen(): unknown { return {}; } } : class {};
  g.document = {
    createElement: (tag: string) => {
      made.canvases++;
      return { tag, dataset: {}, style: {}, transferControlToOffscreen: () => { made.transfers++; return { offscreen: true }; } };
    },
  };
  g.window = { innerWidth: 1568, innerHeight: 775, devicePixelRatio: 1.25 };
}

const PORTAL_STUB = { getFileData: () => null, hasFile: () => false, listFileIds: () => [], fileCount: 0, getFileEntry: () => undefined } as never;

afterEach(() => {
  setPortalTunnelEnvForTest(null);
  resetEdition();
  Object.assign(g, saved);
  ctorCalls.length = 0;
  made.workers.length = 0;
  made.transfers = 0;
  made.canvases = 0;
});

describe('selectPortalTunnelPath: the worker only when every condition holds', () => {
  it('truth table over all 64 combinations', () => {
    for (let mask = 0; mask < 64; mask++) {
      const i = Object.fromEntries(KEYS.map((k, b) => [k, (mask & (1 << b)) !== 0])) as unknown as PortalTunnelPathInputs;
      const want = i.switchOn && i.dreamWeave && i.hasWorker && i.hasOffscreen && i.workerReady && !i.contextLost;
      expect(selectPortalTunnelPath(i), JSON.stringify(i)).toBe(want ? 'worker' : 'main');
    }
  });

  it.each([
    ['switch off (the default)', { switchOn: false }],
    ['not the DreamWeave edition', { dreamWeave: false }],
    ['no Worker', { hasWorker: false }],
    ['no OffscreenCanvas transfer', { hasOffscreen: false }],
    ['worker not ready', { workerReady: false }],
    ['context lost', { contextLost: true }],
  ] as const)('%s: main thread', (_name, change) => {
    expect(selectPortalTunnelPath(GOOD)).toBe('worker');
    expect(selectPortalTunnelPath({ ...GOOD, ...change })).toBe('main');
  });

  it('the switch is exactly ?portalworker=1', () => {
    expect(portalWorkerSwitchOn('')).toBe(false);
    expect(portalWorkerSwitchOn('?portalworker=0')).toBe(false);
    expect(portalWorkerSwitchOn('?portalworker=')).toBe(false);
    expect(portalWorkerSwitchOn('?portalworker')).toBe(false);
    expect(portalWorkerSwitchOn('?portalworker=true')).toBe(false);
    expect(portalWorkerSwitchOn('?portalworker=1')).toBe(true);
    expect(portalWorkerSwitchOn('?era=eor&portalworker=1&debug')).toBe(true);
  });
});

describe('the page as it is, through the real default host dependencies', () => {
  const rows: Array<[string, { search: string; dreamWeave: boolean; worker: boolean; offscreen: boolean }]> = [];
  for (let mask = 0; mask < 16; mask++) {
    const p = { search: mask & 1 ? '?portalworker=1' : '', dreamWeave: !!(mask & 2), worker: !!(mask & 4), offscreen: !!(mask & 8) };
    if (mask === 15) continue; // the positive control below
    rows.push([JSON.stringify(p), p]);
  }
  rows.push(['?portalworker=0, everything else present', { search: '?portalworker=0', dreamWeave: true, worker: true, offscreen: true }]);

  it.each(rows)('%s: no worker, no canvas transfer, and today\'s renderer from today\'s arguments', (_n, p) => {
    page(p);
    expect(primePortalTunnelWorker({ portalDb: PORTAL_STUB, highResDb: () => null })).toBe(false);
    expect(portalTunnelHost()).toBeNull();
    const smr = { tag: 'smr' } as never;
    const db = { tag: 'db' } as never;
    const t = createPortalSpaceTunnel(1568, 775, smr, db, 80, { snapshot: () => { throw new Error('not read'); }, pinned: () => false });
    // GameUI's former call: new PortalSpaceRenderer(window.innerWidth, window.innerHeight, psSetupModelRenderer, uiPortalDb, gameFov).
    expect(ctorCalls).toEqual([[1568, 775, smr, db, 80]]);
    expect(t.constructor.name).toBe('RecordingPortalSpaceRenderer');
    expect(made.workers).toHaveLength(0);
    expect(made.transfers).toBe(0);
    expect(made.canvases).toBe(0);
  });

  it('positive control: switch on, DreamWeave, Worker and offscreen present -> one worker, one transfer, init from the page', () => {
    page({ search: '?portalworker=1', dreamWeave: true, worker: true, offscreen: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(primePortalTunnelWorker({ portalDb: PORTAL_STUB, highResDb: () => null })).toBe(true);
      expect(primePortalTunnelWorker({ portalDb: PORTAL_STUB, highResDb: () => null })).toBe(true); // idempotent
    } finally {
      warn.mockRestore();
    }
    expect(made.workers).toHaveLength(1);
    expect(made.transfers).toBe(1);
    expect(made.canvases).toBe(1);
    const w = made.workers[0];
    expect(w.url).toMatch(/portalTunnel\.worker\.ts$/);
    expect(w.opts).toEqual({ type: 'module', name: 'acjs-portal-tunnel' });
    expect(w.posted.map((x) => x.msg.type)).toEqual(['init']); // the stub DAT has no tunnel: no assets
    expect(w.posted[0].transfer).toEqual([{ offscreen: true }]);
    expect(w.posted[0].msg).toMatchObject({ cssW: 1568, cssH: 775, dpr: 1.25, mainTimeOrigin: performance.timeOrigin });
    // Not ready yet: the tunnel is still today's renderer.
    const t = createPortalSpaceTunnel(1568, 775, null, null, undefined, { snapshot: () => { throw new Error('not read'); }, pinned: () => false });
    expect(t.constructor.name).toBe('RecordingPortalSpaceRenderer');
  });
});
