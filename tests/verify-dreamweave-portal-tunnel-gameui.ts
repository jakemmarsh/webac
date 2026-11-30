/**
 * DreamWeave perf: GameUI's wiring of the worker-drawn tunnel (happy-dom, the
 * real GameUI, the worker side from tests/_harness/portalTunnelRig.ts).
 *
 * GameUI.mountPortalSpaceTunnel hands the factory two hooks: the teleport
 * animation's snapshot and whether the clock is pinned. Pins: a pinned still
 * (pinPortalSpace) begins the worker on a PINNED clock at the pinned time, a
 * live teleport after hidePortalSpace begins it LIVE, and every view carries
 * GameUI's own TeleportAnimation snapshot.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { TunnelRig } from './_harness/portalTunnelRig.js';
import type { MainToWorker, TunnelBeginMsg, TunnelViewMsg } from '../packages/renderer/src/dreamweave/perf/PortalTunnelProtocol.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent'] as const;

describe('GameUI -> worker tunnel: the clock mode and the animation snapshot', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  let rig: TunnelRig;
  let factory: typeof import('../packages/renderer/src/dreamweave/perf/portalTunnelFactory.js');
  const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};

  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    factory = await import('../packages/renderer/src/dreamweave/perf/portalTunnelFactory.js');
    rig = new TunnelRig({
      makeCanvas: () => {
        const el = domWindow.document.createElement('canvas');
        el.transferControlToOffscreen = () => ({ fakeOffscreen: true });
        return el;
      },
    });
    factory.setPortalTunnelEnvForTest(rig.env());
    expect(factory.primePortalTunnelWorker({ portalDb: {} as never, highResDb: () => null })).toBe(true);
    const { GameUI } = await import('../packages/renderer/src/ui/GameUI.js');
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    ui = new GameUI(container);
  });

  afterAll(() => {
    factory.setPortalTunnelEnvForTest(null);
    restoreDomGlobals(DOM_GLOBALS, saved);
  });

  const sent = (): MainToWorker[] => rig.side.inbox.map((x) => x.msg);
  const last = <T extends MainToWorker['type']>(type: T): Extract<MainToWorker, { type: T }> =>
    sent().filter((m) => m.type === type).at(-1) as Extract<MainToWorker, { type: T }>;

  it('pinPortalSpace: the worker begins on a pinned clock at the pinned time, and views carry GameUI\'s snapshot', () => {
    ui.pinPortalSpace(1.8, 7);
    ui.teleportTick(ui.portalClock());
    expect(domWindow.document.getElementById('portal-space-tunnel')?.contains(rig.canvases[0])).toBe(true);
    const begin = last('begin') as TunnelBeginMsg;
    expect(begin.clock).toEqual({ kind: 'pinned', ms: 1_001_800 });
    expect(begin.animStartMs).toBe(1_001_800);
    const view = last('view') as TunnelViewMsg;
    expect(view.nowMs).toBe(1_001_800);
    expect(view.snapshot).toEqual(ui.teleportAnim.snapshot());
    expect(view.snapshot.state).not.toBe(0); // a running animation, not a fresh one
    ui.teleportTick(ui.portalClock());
    expect((last('view') as TunnelViewMsg).snapshot).toEqual(ui.teleportAnim.snapshot());
    ui.hidePortalSpace();
    expect(sent().at(-1)!.type).toBe('end');
  });

  it('after hidePortalSpace a live teleport begins the worker on the live clock', () => {
    ui.showPortalSpace();
    ui.teleportTick(ui.portalClock());
    const begin = last('begin') as TunnelBeginMsg;
    expect(begin.clock).toEqual({ kind: 'live' });
    expect(Math.abs(begin.animStartMs - performance.now())).toBeLessThan(1000);
    const view = last('view') as TunnelViewMsg;
    expect(view.snapshot).toEqual(ui.teleportAnim.snapshot());
    expect(view.snapshot.state).not.toBe(0);
    ui.hidePortalSpace();
  });
});
