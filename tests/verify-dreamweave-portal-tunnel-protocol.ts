/**
 * DreamWeave perf: the worker-drawn portal tunnel's protocol, proxy and
 * worker logic, over a synchronous stub channel (tests/_harness/portalTunnelRig.ts:
 * the real PortalTunnelHost / PortalTunnelProxy / TunnelWorkerCore, a
 * recording draw target, a hand-stepped worker frame clock).
 *
 * Pins: the message order per mount; the proxy's animFrame and sound hooks are
 * PortalSpaceRenderer's (the golden clock script of verify-portal-space-anim-clock);
 * `end` stops the worker's loop; a pinned clock draws exactly the posted frame;
 * between main ticks the worker draws tunnelViewAt at its own clock; a context
 * loss mid-tunnel swaps to the main-thread renderer with the same animation
 * start; one context for the session; the presented-frame tooling hook.
 * THREE's WebGLRenderer is swapped for a recorder (node has no WebGL).
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AnimationHook } from '../packages/dat-parser/src/file-types/AnimationHook.js';
import { Animation } from '../packages/dat-parser/src/file-types/Animation.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { TeleportAnimation, TeleportAnimState, tunnelViewAt } from '../packages/renderer/src/effects/PortalSpaceModel.js';
import { PortalSpaceRenderer, PortalAnimClock } from '../packages/renderer/src/effects/PortalSpaceRenderer.js';
import {
  createPortalSpaceTunnel, primePortalTunnelWorker, portalTunnelHost, resetPortalTunnelForTest, setPortalTunnelEnvForTest,
  PORTAL_TUNNEL_FRAMES_KEPT, PORTAL_TUNNEL_MAX_REPLACEMENTS, PORTAL_TUNNEL_RECORD_RETRY_MS, type PortalSpaceTunnel,
} from '../packages/renderer/src/dreamweave/perf/portalTunnelFactory.js';
import { PortalTunnelProxy, WATCHDOG_FRAMES, WATCHDOG_MS, WATCHDOG_SWAP_MS } from '../packages/renderer/src/dreamweave/perf/PortalTunnelProxy.js';
import { TUNNEL_STATS_INTERVAL_MS, type MainToWorker, type WorkerToMain } from '../packages/renderer/src/dreamweave/perf/PortalTunnelProtocol.js';
import { setDebugGlobalsEnabledForTest } from '../packages/renderer/src/utils/debugGlobals.js';
import { noteDatMissResolved, DAT_ARRIVAL_COALESCE_MS } from '../packages/dat-parser/src/streaming/DatMiss.js';
import { normalizeTunnelFrames, PORTAL_TUNNEL_FRAMES_JS } from '../tools/lib/perf-measure-lib.js';
import { TunnelRig, MAIN_ORIGIN, WORKER_ORIGIN, seededRand } from './_harness/portalTunnelRig.js';

vi.mock('three', async (importOriginal) => {
  const THREE = await importOriginal<typeof import('three')>();
  class RecordingRenderer {
    domElement = { style: {}, dataset: {} as Record<string, string> } as unknown as HTMLCanvasElement;
    setSize(): void {}
    setPixelRatio(): void {}
    setClearColor(): void {}
    render(): void {}
    dispose(): void {}
    forceContextLoss(): void {}
  }
  return { ...THREE, WebGLRenderer: RecordingRenderer };
});

const ANIM_ID = 0x030005ac;
/** verify-portal-space-anim-clock's synthetic animation: 12 frames; Sound hooks on 0, 2, 11 (Both), 7 (Forward), 5 (Backward). */
function syntheticAnimation(frames: number): ArrayBuffer {
  const words: Array<['u' | 'i', number]> = [['u', ANIM_ID], ['u', 0], ['u', 0], ['u', frames]];
  for (let f = 0; f < frames; f++) {
    const dir = f === 5 ? -1 : f === 7 ? 1 : f === 0 || f === 2 || f === 11 ? 0 : null;
    if (dir === null) { words.push(['u', 0]); continue; }
    words.push(['u', 1], ['u', 1], ['i', dir], ['u', 0x0a000000 + f]);
  }
  const dv = new DataView(new ArrayBuffer(words.length * 4));
  words.forEach(([t, v], i) => { if (t === 'u') dv.setUint32(i * 4, v >>> 0, true); else dv.setInt32(i * 4, v, true); });
  return dv.buffer;
}
const hookFrame = (h: AnimationHook): number => ((h as { soundId?: number }).soundId ?? 0) - 0x0a000000;
const ANIM_BYTES = syntheticAnimation(12);
const ANIM = new Animation(new DatReader(ANIM_BYTES));

type ClockOp = [string, number?];
const GOLDEN = (JSON.parse(readFileSync(resolve(__dirname, 'fixtures/portal-space-tunnel-golden.json'), 'utf-8')) as {
  clock: { clockOps: ClockOp[]; clock: unknown[] };
}).clock;

beforeAll(() => {
  (globalThis as unknown as { window: unknown }).window ??= { devicePixelRatio: 1 };
});

let rig: TunnelRig;
let mainNowMs = 0;
let pinned = false;
let tele: TeleportAnimation;

function setup(opts: ConstructorParameters<typeof TunnelRig>[0] = {}): void {
  rig = new TunnelRig({ anim: ANIM, ...opts });
  rig.mainNow = mainNowMs; // the page and the worker start on the same main-clock time
  setPortalTunnelEnvForTest(rig.env());
  expect(primePortalTunnelWorker({ portalDb: {} as never, highResDb: () => null })).toBe(true);
  tele = new TeleportAnimation(seededRand());
  pinned = false;
}

/** GameUI.mountPortalSpaceTunnel's sequence through the factory. */
function mount(): PortalSpaceTunnel {
  const t = createPortalSpaceTunnel(800, 600, null, null, 75, { snapshot: () => tele.snapshot(), pinned: () => pinned });
  t.clock = () => mainNowMs;
  t.startAnimation();
  return t;
}

/** One GameUI.teleportTick at main-clock `ms`: update, then setView + render. */
function tick(t: PortalSpaceTunnel, ms: number): void {
  mainNowMs = ms;
  rig.mainNow = ms;
  const f = tele.update(ms / 1000, t.animFrame);
  t.setView(f.rollDeg, f.viewDistanceRatio);
  t.render();
}

const types = (msgs: Array<{ msg: MainToWorker }>): string[] => msgs.map((m) => m.msg.type);

/** The current worker as the rig's fake Worker object (its event handlers). */
type FakeWorkerHandlers = {
  onerror: (e: ErrorEvent) => void;
  onmessageerror: (e: MessageEvent) => void;
  onmessage: (e: MessageEvent<WorkerToMain>) => void;
};
const workerOf = (side: TunnelRig['side']): FakeWorkerHandlers => (side as unknown as { worker: FakeWorkerHandlers }).worker;

/** A failure that counts toward the replacement cap: the proxy's watchdog found the current worker silent. */
function failWorker(): void { portalTunnelHost()!.silent(); }

beforeEach(() => { mainNowMs = 10_000; vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { setPortalTunnelEnvForTest(null); setDebugGlobalsEnabledForTest(null); vi.restoreAllMocks(); });

type Tooling = { frames: unknown[]; swaps: Array<{ t: number; why: string }>; state(): string };

/** Run `body` with a debug-enabled window whose __ac bag the test can read. */
function withWindow(body: (win: Record<string, unknown>) => void): void {
  const win = { devicePixelRatio: 1 } as Record<string, unknown>;
  const saved = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = win;
  setDebugGlobalsEnabledForTest(true);
  try { body(win); } finally { (globalThis as { window?: unknown }).window = saved; }
}
const toolingOf = (win: Record<string, unknown>): Tooling | undefined => (win.__ac as { portalTunnel?: Tooling } | undefined)?.portalTunnel;

describe('worker tunnel protocol: message order', () => {
  it('init + assets once, then begin / view / resize / view / end for a mount', () => {
    setup();
    const host = portalTunnelHost()!;
    expect(host.ready).toBe(true);
    tele.begin(TeleportAnimState.Tunnel, mainNowMs / 1000);
    const t = mount();
    expect(t).toBeInstanceOf(PortalTunnelProxy);
    tick(t, 10_016);
    t.resize(1024, 700);
    tick(t, 10_033);
    t.dispose();
    expect(types(rig.side.inbox)).toEqual(['init', 'assets', 'begin', 'view', 'resize', 'view', 'end']);
    const init = rig.side.inbox[0];
    expect(init.transfer).toHaveLength(1);
    expect(init.msg).toMatchObject({ type: 'init', mainTimeOrigin: MAIN_ORIGIN, cssW: 800, cssH: 600, dpr: 1 });
    expect(rig.side.inbox[2].msg).toEqual({
      type: 'begin', animStartMs: 10_000, gameFovDeg: 75, ambientScaleAtMount: 1.25, cssW: 800, cssH: 600, clock: { kind: 'live' },
    });
    const v = rig.side.inbox[3].msg;
    expect(v).toMatchObject({ type: 'view', nowMs: 10_016, ambientScale: 1.25 });
    expect(rig.side.inbox[4].msg).toEqual({ type: 'resize', cssW: 1024, cssH: 700 });
    expect(rig.side.outbox.map((m) => m.type)).toContain('ready');
  });

  it('begin carries the size the tunnel mounts at, and the worker resizes only when it differs', () => {
    setup();
    const t = createPortalSpaceTunnel(640, 480, null, null, undefined, { snapshot: () => tele.snapshot(), pinned: () => pinned });
    t.clock = () => mainNowMs;
    t.startAnimation();
    expect(rig.side.target!.resizes).toEqual([[640, 480]]);
    expect(rig.side.target!.fov).toEqual([undefined]);
    t.dispose();
  });

  it('a prefs change reaches the worker before the next begin (applied in place)', async () => {
    setup();
    const { textureSamplerPrefs } = await import('../packages/renderer/src/models/TextureSamplerPrefs.js');
    const before = textureSamplerPrefs.values.textureFiltering;
    try {
      textureSamplerPrefs.set({ textureFiltering: before === 2 ? 1 : 2 });
      mount().dispose();
      expect(types(rig.side.inbox)).toEqual(['init', 'assets', 'prefs', 'begin', 'end']);
      mount().dispose();
      expect(types(rig.side.inbox).filter((x) => x === 'prefs')).toHaveLength(1);
    } finally {
      textureSamplerPrefs.set({ textureFiltering: before });
    }
  });
});

describe('worker tunnel proxy: the animation clock and its hooks stay on the main thread', () => {
  it('animFrame and the hooks fired per render equal the golden script (PortalSpaceRenderer / PortalAnimClock)', () => {
    setup();
    const t = mount() as PortalTunnelProxy;
    const fired: number[] = [];
    const onHook = (h: AnimationHook): void => { fired.push(hookFrame(h)); };
    t.onHook = onHook;
    const rows: unknown[] = [];
    let now = 500;
    t.clock = () => now;
    for (const [op, v] of GOLDEN.clockOps) {
      if (op === 'now') { now = v!; continue; }
      if (op === 'start') { if (v === undefined) t.startAnimation(); else t.startAnimation(v); rows.push(v === undefined ? { op } : { op, v }); continue; }
      if (op === 'stop') { t.stopAnimation(); rows.push({ op }); continue; }
      if (op === 'hooks') { t.onHook = v ? onHook : null; rows.push({ op, v }); continue; }
      const frameBefore = t.animFrame;
      fired.length = 0;
      t.render();
      rows.push({ op: 'render', now, frameBefore, fired: [...fired], frameAfter: t.animFrame });
    }
    expect(rows).toEqual(GOLDEN.clock);
  });

  it('the same ticks through PortalSpaceRenderer, a bare PortalAnimClock and the proxy fire identical hooks', () => {
    setup();
    const proxy = mount();
    const ref = new PortalSpaceRenderer(800, 600, null, { getFileData: (id: number) => (id === ANIM_ID ? ANIM_BYTES : null) } as never);
    const bare = new PortalAnimClock(ANIM);
    const runs = [proxy, ref].map(() => [] as Array<[number, number[]]>);
    const bareRun: Array<[number, number[]]> = [];
    let now = 2000;
    const fired = [[] as number[], [] as number[], [] as number[]];
    [proxy, ref].forEach((r, i) => { r.clock = () => now; r.onHook = (h) => fired[i].push(hookFrame(h)); r.startAnimation(now); });
    bare.clock = () => now; bare.onHook = (h) => fired[2].push(hookFrame(h)); bare.start(now);
    for (const ms of [2000, 2010, 2030, 2049, 2080, 2200, 2310, 2330, 2600, 9000, 9001, 9026]) {
      now = ms;
      [proxy, ref].forEach((r, i) => { const f = r.animFrame; fired[i].length = 0; r.render(); runs[i].push([f, [...fired[i]]]); });
      const f = bare.frame; fired[2].length = 0; bare.runHooks(); bareRun.push([f, [...fired[2]]]);
    }
    expect(runs[0]).toEqual(runs[1]);
    expect(runs[0]).toEqual(bareRun);
    expect(runs[0].some(([, h]) => h.length === 4)).toBe(true); // the one-loop catch-up after the long gap
  });

  it('the worker never runs hooks (its draw target has no onHook; the proxy fired each once)', () => {
    setup();
    tele.begin(TeleportAnimState.Tunnel, mainNowMs / 1000);
    const t = mount();
    let hooks = 0;
    t.onHook = () => { hooks++; };
    for (let ms = 10_000; ms <= 10_400; ms += 25) tick(t, ms);
    expect(hooks).toBeGreaterThan(0);
    expect('onHook' in rig.side.target!).toBe(false);
    t.dispose();
  });
});

describe('worker tunnel draw loop', () => {
  it('runs only between begin and end; end clears to black once and stops it', () => {
    setup();
    const clearsAfterReady = rig.side.clears;
    expect(clearsAfterReady).toBe(1); // the warm draw's clear
    expect(rig.side.frameQueue.size).toBe(0);
    tele.begin(TeleportAnimState.Tunnel, mainNowMs / 1000);
    const t = mount();
    tick(t, 10_016);
    expect(rig.side.core.drawing).toBe(true);
    expect(rig.side.frameQueue.size).toBe(1);
    rig.mainNow = 10_033; rig.stepFrame();
    rig.mainNow = 10_050; rig.stepFrame();
    const drawsBefore = rig.side.target!.draws.length;
    t.dispose();
    expect(rig.side.core.drawing).toBe(false);
    expect(rig.side.frameQueue.size).toBe(0);
    expect(rig.side.cancelled).toBe(1);
    expect(rig.side.clears).toBe(clearsAfterReady + 1);
    rig.mainNow = 10_066;
    expect(rig.stepFrame()).toBe(false);
    expect(rig.side.target!.draws.length).toBe(drawsBefore);
  });

  it('draws the mount\'s first view at once, then every worker frame', () => {
    setup();
    tele.begin(TeleportAnimState.Tunnel, mainNowMs / 1000);
    const t = mount();
    const warm = rig.side.target!.draws.length;
    tick(t, 10_016);
    expect(rig.side.target!.draws.length).toBe(warm + 1);
    tick(t, 10_033); // a later view alone does not draw
    expect(rig.side.target!.draws.length).toBe(warm + 1);
    rig.stepFrame();
    expect(rig.side.target!.draws.length).toBe(warm + 2);
    t.dispose();
  });

  it('PINNED: draws exactly the posted frame and time, never an extrapolation', () => {
    setup();
    // GameUI.pinPortalSpace: begin at base, then the clock held at base + seconds.
    tele.begin(TeleportAnimState.Tunnel, 1000);
    pinned = true;
    mainNowMs = 1_001_800;
    const t = createPortalSpaceTunnel(800, 600, null, null, 75, { snapshot: () => tele.snapshot(), pinned: () => pinned });
    t.clock = () => mainNowMs;
    t.startAnimation();
    expect(rig.side.inbox.at(-1)!.msg).toMatchObject({ type: 'begin', clock: { kind: 'pinned', ms: 1_001_800 } });
    const f = tele.update(1001.8, t.animFrame);
    t.setView(f.rollDeg, f.viewDistanceRatio);
    t.render();
    const posted = { at: 1_001_800, roll: f.rollDeg, ratio: f.viewDistanceRatio };
    for (const dt of [0, 16, 500, 5000, 60_000]) {
      rig.mainNow = posted.at + dt; // the worker's clock moves on past the pinned time; the pinned draw must not
      rig.stepFrame();
    }
    const drawn = rig.side.target!.draws.slice(-6);
    expect(drawn).toHaveLength(6);
    for (const d of drawn) expect({ at: d.at, roll: d.roll, ratio: d.ratio }).toEqual(posted);
    // Extrapolating would have moved the roll: the segment is still running at the pinned time.
    const extrapolated = tunnelViewAt(tele.snapshot(), (posted.at + 500) / 1000);
    expect(extrapolated.rollDeg).not.toBe(posted.roll);
    t.dispose();
  });

  it('LIVE: between main ticks the worker draws tunnelViewAt(last snapshot) at its own clock, on the main clock', () => {
    setup();
    tele.begin(TeleportAnimState.Tunnel, mainNowMs / 1000);
    const t = mount();
    for (let ms = 10_000; ms <= 12_000; ms += 16) tick(t, ms);
    tele.end(12.0);
    let ms = 12_000;
    while (tele.state !== TeleportAnimState.TunnelFadeOut) { ms += 16; tick(t, ms); }
    tick(t, ms + 100); // inside the fade-out: a view-distance ratio to carry forward
    const snap = tele.snapshot();
    const lastTick = ms + 100;
    rig.side.target!.draws.length = 0;
    // The main thread stalls; the worker keeps drawing.
    for (const dt of [16, 50, 300, 700]) {
      rig.mainNow = lastTick + dt;
      rig.stepFrame();
    }
    const draws = rig.side.target!.draws;
    expect(draws).toHaveLength(4);
    [16, 50, 300, 700].forEach((dt, i) => {
      const want = tunnelViewAt(snap, (lastTick + dt) / 1000);
      expect(draws[i].at).toBe(lastTick + dt);
      expect(draws[i].roll).toBe(want.rollDeg);
      expect(draws[i].ratio).toBe(want.viewDistanceRatio);
    });
    expect(draws[0].ratio).not.toBeNull();
    expect(draws[1].ratio).not.toBe(draws[0].ratio);
    // The clock conversion: worker timeOrigin + performance.now() - main timeOrigin.
    expect(rig.side.core.mainNow()).toBe(rig.workerNow + WORKER_ORIGIN - MAIN_ORIGIN);
    t.dispose();
  });

  it('the live ambient scale rides on each view; the mount-time one is set once at begin', () => {
    setup();
    tele.begin(TeleportAnimState.Tunnel, mainNowMs / 1000);
    const t = mount();
    rig.ambient = 1.9;
    tick(t, 10_016);
    expect(rig.side.target!.ambientAtMount).toEqual([1.25]);
    expect(rig.side.target!.draws.at(-1)!.ambient).toBe(1.9);
    t.dispose();
  });
});

describe('worker tunnel context loss', () => {
  it('lost mid-tunnel: the main-thread renderer takes over with the same animation start, in the same place', () => {
    setup();
    tele.begin(TeleportAnimState.Tunnel, mainNowMs / 1000);
    const t = mount() as PortalTunnelProxy;
    const parent = { replaced: [] as unknown[], replaceChild(n: unknown, o: unknown) { this.replaced.push([n, o]); } };
    const placeholder = t.domElement as unknown as { parentNode: unknown; style: { cssText: string } };
    placeholder.parentNode = parent;
    placeholder.style.cssText = 'position: absolute; width: 100%;';
    let hooks = 0;
    t.onHook = () => { hooks++; };
    tick(t, 10_016);
    rig.side.core.onContextLost();
    expect(rig.side.outbox.at(-1)).toEqual({ type: 'lost' });
    const fb = t.fallback as unknown as import('./_harness/portalTunnelRig.js').FakeFallback;
    expect(fb).toBe(rig.fallbacks[0]);
    expect(fb.started).toEqual([10_000]);
    expect(fb.clock).toBe(t.clock);
    expect(fb.onHook).toBeNull();
    expect(fb.args).toMatchObject({ width: 800, height: 600, gameFovDeg: 75 });
    expect(parent.replaced).toEqual([[fb.domElement, placeholder]]);
    expect((fb.domElement as unknown as { style: { cssText: string } }).style.cssText).toBe('position: absolute; width: 100%;');
    const views = types(rig.side.inbox).filter((x) => x === 'view').length;
    const hooksBefore = hooks;
    for (let ms = 10_033; ms <= 10_600; ms += 16) tick(t, ms);
    expect(fb.renders).toBeGreaterThan(0);
    expect(types(rig.side.inbox).filter((x) => x === 'view').length).toBe(views); // nothing more to the worker
    expect(hooks).toBeGreaterThan(hooksBefore); // the drone keeps running, once (the fallback's own hooks are off)
    expect(rig.health.webglLost).toBe(1);
    t.dispose();
    expect(fb.disposed).toBe(1);
    // While lost, every new tunnel is the main thread's.
    const next = mount();
    expect(next).toBeInstanceOf(PortalSpaceRenderer);
    next.dispose();
    // Restored: health counts it, and the worker serves the next tunnel again.
    rig.side.core.onContextRestored();
    expect(rig.health.webglRestored).toBe(1);
    const again = mount();
    expect(again).toBeInstanceOf(PortalTunnelProxy);
    again.dispose();
    expect(rig.sides).toHaveLength(1);
  });

  it('a failure mid-tunnel (an asset miss) also swaps; the next mount draws on the main thread and starts a new worker', () => {
    let missOnRender = false;
    setup({ onRender: (s) => { if (missOnRender) s.misses.push({ id: 0x06001234, op: 'get' }); } });
    tele.begin(TeleportAnimState.Tunnel, mainNowMs / 1000);
    const t = mount() as PortalTunnelProxy;
    missOnRender = true;
    tick(t, 10_016);
    expect(rig.side.outbox.at(-1)).toEqual({ type: 'failed', reason: 'asset miss: get 0x06001234' });
    expect(t.fallback).not.toBeNull();
    expect(rig.side.core.drawing).toBe(false);
    t.dispose();
    missOnRender = false;
    const first = rig.side;
    const next = mount();
    expect(next).toBeInstanceOf(PortalSpaceRenderer);
    next.dispose();
    expect(rig.sides).toHaveLength(2);
    expect(first.inbox.at(-1)!.msg.type).toBe('dispose');
    expect(rig.canvases[0].dataset.acIntentionalLoss).toBe('1');
    expect(mount()).toBeInstanceOf(PortalTunnelProxy); // the new worker serves from the next mount
  });

  it('a device pixel ratio change (browser zoom) draws on the main thread and primes a worker at the new ratio', () => {
    setup();
    mount().dispose();
    rig.dpr = 1.5;
    const t = mount();
    expect(t).toBeInstanceOf(PortalSpaceRenderer);
    t.dispose();
    expect(rig.sides).toHaveLength(2);
    expect(rig.side.inbox[0].msg).toMatchObject({ type: 'init', dpr: 1.5 });
    expect(mount()).toBeInstanceOf(PortalTunnelProxy);
  });
});

describe('worker tunnel lifetime: one context for the session', () => {
  it('20 teleports: one canvas transfer, one init, no context release; replacing the worker releases it once', () => {
    setup();
    for (let i = 0; i < 20; i++) {
      tele = new TeleportAnimation(seededRand(i));
      tele.begin(TeleportAnimState.Tunnel, mainNowMs / 1000);
      const t = mount();
      expect(t).toBeInstanceOf(PortalTunnelProxy);
      tick(t, mainNowMs + 16);
      t.dispose();
      mainNowMs += 5000;
    }
    const msgTypes = types(rig.side.inbox);
    expect(rig.canvases).toHaveLength(1);
    expect(rig.canvases[0].transfers).toBe(1);
    expect(msgTypes.filter((x) => x === 'init')).toHaveLength(1);
    expect(msgTypes.filter((x) => x === 'begin')).toHaveLength(20);
    expect(msgTypes.filter((x) => x === 'end')).toHaveLength(20);
    expect(msgTypes).not.toContain('dispose');
    expect(rig.side.target!.disposed).toBe(0);
    resetPortalTunnelForTest();
    expect(types(rig.side.inbox).at(-1)).toBe('dispose');
    expect(rig.side.target!.disposed).toBe(1);
    expect(rig.side.closed).toBe(true);
    expect(rig.canvases[0].dataset.acIntentionalLoss).toBe('1');
    // The deliberate release never reaches ContextHealth.
    rig.side.core.onContextLost();
    expect(rig.side.outbox.map((m) => m.type)).not.toContain('lost');
    expect(rig.health.webglLost).toBe(0);
  });
});

describe('worker tunnel tooling hook: window.__ac.portalTunnel.frames', () => {
  it('holds the presented frames on the main clock in the shape perf-measure-lib reads, bounded', () => {
    const win = { devicePixelRatio: 1 } as Record<string, unknown>;
    const saved = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = win;
    setDebugGlobalsEnabledForTest(true);
    try {
      setup();
      tele.begin(TeleportAnimState.Tunnel, mainNowMs / 1000);
      const t = mount();
      const bag = win.__ac as { portalTunnel?: { frames: Array<{ t: number; source: string }> } };
      expect(bag.portalTunnel?.frames).toEqual([]);
      tick(t, 10_016);
      const times: number[] = [];
      for (let ms = 10_033; ms <= 10_016 + TUNNEL_STATS_INTERVAL_MS + 40; ms += 17) { rig.mainNow = ms; rig.stepFrame(); times.push(ms); }
      t.dispose(); // end flushes the rest
      const frames = bag.portalTunnel!.frames;
      expect(frames.map((f) => f.t)).toEqual([10_016, ...times]);
      expect(frames.every((f) => f.source === 'worker')).toBe(true);
      // The page expression and the tool's validator accept it unchanged.
      const viaPage = new Function('window', `return ${PORTAL_TUNNEL_FRAMES_JS};`)(win);
      expect(normalizeTunnelFrames(JSON.parse(JSON.stringify(viaPage)))).toMatchObject({ droppedMalformed: 0, rawFrames: frames.length });
      // Bounded: the newest PORTAL_TUNNEL_FRAMES_KEPT.
      const t2 = mount();
      tick(t2, 20_000);
      for (let i = 0; i < PORTAL_TUNNEL_FRAMES_KEPT + 50; i++) { rig.mainNow = 20_001 + i; rig.stepFrame(); }
      t2.dispose();
      expect(bag.portalTunnel!.frames).toHaveLength(PORTAL_TUNNEL_FRAMES_KEPT);
      expect(bag.portalTunnel!.frames.at(-1)!.t).toBe(20_001 + PORTAL_TUNNEL_FRAMES_KEPT + 49);
    } finally {
      (globalThis as { window?: unknown }).window = saved;
    }
  });

  it('with the switch on it exists from prime even when the worker never draws, and says why', () => {
    withWindow((win) => {
      setup({ incomplete: true }); // assets never complete: the worker is never ready
      const tool = toolingOf(win)!;
      expect(tool.frames).toEqual([]);
      expect(tool.swaps).toEqual([]);
      expect(tool.state()).toBe('incomplete: test: incomplete');
      const t = mount();
      expect(t).toBeInstanceOf(PortalSpaceRenderer);
      t.dispose();
      expect(toolingOf(win)).toBe(tool); // the mount keeps the same object
      expect(tool.frames).toEqual([]);
      expect(types(rig.side.inbox)).toEqual(['init']); // no assets posted from an incomplete recording
      rig.incomplete = false;
      portalTunnelHost()!.tryAssets();
      expect(tool.state()).toBe('ready'); // the rig's channel reports ready at once
    });
  });

  it('with ?portalworker=0 (the off switch) it is not created', () => {
    withWindow((win) => {
      rig = new TunnelRig({ anim: ANIM });
      rig.search = '?portalworker=0';
      setPortalTunnelEnvForTest(rig.env());
      expect(primePortalTunnelWorker({ portalDb: {} as never, highResDb: () => null })).toBe(false);
      const t = createPortalSpaceTunnel(800, 600, null, null, 75, { snapshot: () => tele.snapshot(), pinned: () => false });
      expect(t).toBeInstanceOf(PortalSpaceRenderer);
      t.dispose();
      expect(win.__ac === undefined || !('portalTunnel' in (win.__ac as object))).toBe(true);
    });
  });

  it("state() is 'retired' after the replacement cap", () => {
    withWindow((win) => {
      setup();
      const tool = toolingOf(win)!;
      mount().dispose();
      expect(tool.state()).toBe('ready');
      for (let i = 1; i <= PORTAL_TUNNEL_MAX_REPLACEMENTS; i++) { failWorker(); mount().dispose(); mount().dispose(); }
      expect(tool.state()).toBe('ready');
      failWorker();
      mount().dispose();
      expect(tool.state()).toBe('retired');
    });
  });
});

describe('worker tunnel draw clamp', () => {
  it('a worker vsync stamped before the posted tick draws at the tick, never behind it', () => {
    setup();
    tele.begin(TeleportAnimState.Tunnel, mainNowMs / 1000);
    const t = mount();
    tick(t, 10_016);
    tick(t, 10_100);
    const snap = tele.snapshot();
    rig.mainNow = 10_090; // the worker's frame began 10 ms before the main tick it now has
    rig.stepFrame();
    const d = rig.side.target!.draws.at(-1)!;
    expect(d.at).toBe(10_100);
    expect(d.roll).toBe(tunnelViewAt(snap, 10.1).rollDeg);
    t.dispose();
  });
});

describe('worker tunnel replacement cap', () => {
  it(`after ${PORTAL_TUNNEL_MAX_REPLACEMENTS} replacements, the next stale worker is released and every later tunnel is the main thread's`, () => {
    setup();
    expect(mount()).toBeInstanceOf(PortalTunnelProxy);
    for (let i = 1; i <= PORTAL_TUNNEL_MAX_REPLACEMENTS; i++) {
      failWorker();
      expect(mount(), `failure ${i}`).toBeInstanceOf(PortalSpaceRenderer);
      expect(mount(), `after failure ${i}`).toBeInstanceOf(PortalTunnelProxy);
    }
    expect(rig.sides).toHaveLength(PORTAL_TUNNEL_MAX_REPLACEMENTS + 1);
    failWorker();
    const fourth = mount();
    expect(fourth).toBeInstanceOf(PortalSpaceRenderer);
    fourth.dispose();
    expect(rig.sides).toHaveLength(PORTAL_TUNNEL_MAX_REPLACEMENTS + 1); // no new worker
    expect(rig.side.inbox.at(-1)!.msg.type).toBe('dispose'); // the stale one is released, not left drawing
    expect(mount()).toBeInstanceOf(PortalSpaceRenderer); // it stays off
    expect(rig.sides).toHaveLength(PORTAL_TUNNEL_MAX_REPLACEMENTS + 1);
  });

  it('a worker that fails at the cap is released too', () => {
    setup();
    for (let i = 1; i <= PORTAL_TUNNEL_MAX_REPLACEMENTS; i++) { failWorker(); mount().dispose(); }
    const last = rig.side;
    last.core.handle({ type: 'prefs', sampler: {} as never }); // fine
    last.misses.push({ id: 0x06000001, op: 'get' });
    (last.core as unknown as { checkMisses(): boolean }).checkMisses();
    expect(last.outbox.at(-1)!.type).toBe('failed');
    expect(mount()).toBeInstanceOf(PortalSpaceRenderer);
    expect(last.inbox.at(-1)!.msg.type).toBe('dispose');
    expect(rig.sides).toHaveLength(PORTAL_TUNNEL_MAX_REPLACEMENTS + 1);
  });
});

describe('worker tunnel: a message the page cannot deserialize fails the worker', () => {
  it('messageerror -> failed -> the mounted tunnel swaps to the main thread', () => {
    setup();
    tele.begin(TeleportAnimState.Tunnel, mainNowMs / 1000);
    const t = mount() as PortalTunnelProxy;
    (rig.side as unknown as { worker: { onmessageerror: (e: MessageEvent) => void } }).worker.onmessageerror({} as MessageEvent);
    expect(portalTunnelHost()!.status).toBe('failed');
    expect(portalTunnelHost()!.failureReason).toBe('messageerror');
    expect(t.fallback).toBe(rig.fallbacks[0]);
    t.dispose();
  });
});

describe('worker tunnel watchdog', () => {
  /** Main ticks and page frames every 16 ms for `ms`, the worker drawing (or not) on each. */
  function run(t: PortalSpaceTunnel, ms: number, workerDraws: boolean): void {
    const end = mainNowMs + ms;
    while (mainNowMs < end) {
      tick(t, mainNowMs + 16);
      if (workerDraws) rig.stepFrame();
      rig.stepMainFrame();
    }
  }

  const lastStatsAt = (t: PortalTunnelProxy): number => (t as unknown as { lastStatsAt: number }).lastStatsAt;

  it('a worker that goes silent while the page keeps drawing: the main thread takes over at the same animation start', () => {
    setup();
    tele.begin(TeleportAnimState.Tunnel, mainNowMs / 1000);
    const t = mount() as PortalTunnelProxy;
    run(t, 2000, true);
    expect(t.fallback).toBeNull(); // stats every ~500 ms keep it quiet
    const silentFrom = lastStatsAt(t);
    // Silent for just under WATCHDOG_SWAP_MS: far more than WATCHDOG_FRAMES overdue page frames, still no swap.
    run(t, silentFrom + WATCHDOG_SWAP_MS - 20 - mainNowMs, false);
    expect(mainNowMs - silentFrom).toBeLessThan(WATCHDOG_SWAP_MS);
    expect((mainNowMs - silentFrom - WATCHDOG_MS) / 16).toBeGreaterThan(WATCHDOG_FRAMES * 1.5);
    expect(t.fallback).toBeNull();
    run(t, 40, false);
    const fb = t.fallback as unknown as import('./_harness/portalTunnelRig.js').FakeFallback;
    expect(fb).toBe(rig.fallbacks[0]);
    expect(fb.started).toEqual([10_000]);
    expect(rig.mainFrames.size).toBe(0); // the watchdog stops with the swap
    t.dispose();
  });

  it('a watchdog swap fails the worker: logged once, recorded, and the next mount replaces it', () => {
    withWindow((win) => {
      setup();
      const tool = toolingOf(win)!;
      tele.begin(TeleportAnimState.Tunnel, mainNowMs / 1000);
      const t = mount() as PortalTunnelProxy;
      run(t, 1000, true);
      const warn = vi.mocked(console.warn);
      warn.mockClear();
      run(t, WATCHDOG_SWAP_MS + 600, false);
      expect(t.fallback).toBe(rig.fallbacks[0]);
      expect(rig.fallbacks).toHaveLength(1); // one swap, not two
      expect(tool.swaps).toEqual([{ t: expect.any(Number), why: 'watchdog' }]);
      // The tunnel worker's own warnings (the main-thread renderer below logs its own, unrelated ones).
      const tunnelWarns = (): string[] => warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('portal tunnel worker'));
      expect(tunnelWarns()).toEqual(['[AC] portal tunnel worker failed (silent: no stats); the tunnel draws on the main thread']);
      expect(portalTunnelHost()!.failureReason).toBe('silent: no stats');
      expect(tool.state()).toBe('failed');
      t.dispose();
      const sides = rig.sides.length;
      const next = mount();
      expect(next).toBeInstanceOf(PortalSpaceRenderer);
      expect(rig.sides).toHaveLength(sides + 1); // a new worker
      next.dispose();
      expect(tunnelWarns()).toHaveLength(1); // logged once
      expect(tool.swaps).toHaveLength(1);
    });
  });

  it('records every swap with its reason: lost, failed, miss', () => {
    withWindow((win) => {
      setup();
      const tool = toolingOf(win)!;
      const begin = (): PortalTunnelProxy => { tele.begin(TeleportAnimState.Tunnel, mainNowMs / 1000); const t = mount() as PortalTunnelProxy; tick(t, mainNowMs + 16); return t; };
      let t = begin();
      rig.side.core.onContextLost();
      expect(t.fallback).not.toBeNull();
      t.dispose();
      rig.side.core.onContextRestored(); // restored: the same worker serves again
      t = begin();
      expect(t).toBeInstanceOf(PortalTunnelProxy);
      (rig.side as unknown as { worker: { onmessageerror: (e: MessageEvent) => void } }).worker.onmessageerror({} as MessageEvent);
      t.dispose();
      mount().dispose(); // replaces the failed worker
      t = begin();
      expect(t).toBeInstanceOf(PortalTunnelProxy);
      rig.side.misses.push({ id: 0x06000001, op: 'get' });
      (rig.side.core as unknown as { checkMisses(): boolean }).checkMisses();
      t.dispose();
      expect(tool.swaps.map((s) => s.why)).toEqual(['lost', 'failed', 'miss']);
    });
  });

  it('a main-thread stall that delays the stats does not trip it', () => {
    setup();
    tele.begin(TeleportAnimState.Tunnel, mainNowMs / 1000);
    const t = mount() as PortalTunnelProxy;
    run(t, 1000, true);
    // Main stalls 3 s: no page frames, no ticks; the worker keeps drawing and its stats queue up.
    rig.holdMain = true;
    const stallEnd = mainNowMs + 3000;
    while (rig.mainNow < stallEnd) { rig.mainNow = rig.mainNow + 16; rig.stepFrame(); }
    mainNowMs = rig.mainNow;
    // The first page frames after the stall run before the queued stats are delivered.
    for (let i = 0; i < 29; i++) { rig.mainNow = mainNowMs += 16; rig.stepMainFrame(); } // one short of WATCHDOG_FRAMES (30), literal on purpose
    expect(t.fallback).toBeNull();
    rig.holdMain = false;
    rig.deliverMain();
    run(t, 2000, true);
    expect(t.fallback).toBeNull();
    t.dispose();
  });

  it('a hidden page (both loops stop) never trips it, and it counts afresh when shown', () => {
    setup();
    tele.begin(TeleportAnimState.Tunnel, mainNowMs / 1000);
    const t = mount() as PortalTunnelProxy;
    run(t, 600, true);
    rig.hidden = true;
    run(t, 5000, false);
    expect(t.fallback).toBeNull();
    rig.hidden = false;
    run(t, 600, true);
    expect(t.fallback).toBeNull();
    t.dispose();
  });

  it('stats between silences reset the count: six 1.6 s silences, then a long gap with few frames, never swap', () => {
    setup();
    tele.begin(TeleportAnimState.Tunnel, mainNowMs / 1000);
    const t = mount() as PortalTunnelProxy;
    for (let k = 0; k < 6; k++) {
      run(t, 600, true); // at least one stats message
      run(t, 1600, false); // overdue page frames, never WATCHDOG_SWAP_MS of silence
      expect(t.fallback, `silence ${k + 1}`).toBeNull();
    }
    run(t, 600, true);
    // A main-thread gap past WATCHDOG_SWAP_MS, then a few page frames: too few overdue frames since the last stats.
    rig.mainNow = mainNowMs = lastStatsAt(t) + WATCHDOG_SWAP_MS + 100;
    for (let i = 0; i < 5; i++) { rig.mainNow = mainNowMs += 16; rig.stepMainFrame(); }
    expect(t.fallback).toBeNull();
    t.dispose();
  });

  it('needs both: many frames in under WATCHDOG_MS do not trip it', () => {
    setup();
    tele.begin(TeleportAnimState.Tunnel, mainNowMs / 1000);
    const t = mount() as PortalTunnelProxy;
    for (let i = 0; i < WATCHDOG_FRAMES * 4; i++) { rig.mainNow = mainNowMs += 2; rig.stepMainFrame(); }
    expect(t.fallback).toBeNull();
    t.dispose();
  });
});

describe('streamed arrivals retry an incomplete recording, throttled', () => {
  it(`at most once per ${PORTAL_TUNNEL_RECORD_RETRY_MS} ms, with one trailing retry, and the warning once`, () => {
    vi.useFakeTimers();
    try {
      setup({ incomplete: true });
      const warns: string[] = [];
      const host = portalTunnelHost()!;
      (host as unknown as { deps: { log: { warn(m: string): void } } }).deps.log = { warn: (m: string) => warns.push(m), error: () => {} } as never;
      const base = rig.recordCalls;
      const batch = (): void => { noteDatMissResolved(); vi.advanceTimersByTime(DAT_ARRIVAL_COALESCE_MS + 1); };
      for (let i = 0; i < 20; i++) { rig.mainNow = rig.mainNow + 60; batch(); } // 20 batches over 1.2 s
      expect(rig.recordCalls - base).toBe(1);
      rig.mainNow = rig.mainNow + PORTAL_TUNNEL_RECORD_RETRY_MS;
      expect(rig.runTimers()).toBe(1); // the trailing retry
      expect(rig.recordCalls - base).toBe(2);
      expect(warns).toHaveLength(0); // the first (priming) attempt already warned; retries stay quiet
      rig.incomplete = false;
      rig.mainNow = rig.mainNow + PORTAL_TUNNEL_RECORD_RETRY_MS;
      batch();
      expect(types(rig.side.inbox)).toEqual(['init', 'assets']);
      batch();
      expect(rig.recordCalls - base).toBe(3); // complete: no more recording
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('worker tunnel fallback hardening (on by default)', () => {
  it('a replacement that cannot start retires the worker path: state() is retired, the next mount is the main thread', () => {
    withWindow((win) => {
      setup();
      const tool = toolingOf(win)!;
      expect(mount()).toBeInstanceOf(PortalTunnelProxy);
      failWorker();
      rig.makeWorkerThrows = true;
      expect(mount()).toBeInstanceOf(PortalSpaceRenderer);
      expect(tool.state()).toBe('retired');
      rig.makeWorkerThrows = false;
      expect(mount()).toBeInstanceOf(PortalSpaceRenderer);
      expect(tool.state()).toBe('retired');
      expect(rig.sides).toHaveLength(1); // no worker was started after the throw
    });
  });

  it('a Worker error event before the worker ever reported ready (the script did not load) retires at once', () => {
    withWindow((win) => {
      setup({ incomplete: true }); // no assets posted: the worker has not reported ready
      const tool = toolingOf(win)!;
      expect(portalTunnelHost()!.everReady).toBe(false);
      workerOf(rig.side).onerror({ message: 'test: script failed to load' } as ErrorEvent);
      expect(portalTunnelHost()!.failureReason).toBe('worker error: test: script failed to load');
      expect(mount()).toBeInstanceOf(PortalSpaceRenderer);
      expect(tool.state()).toBe('retired');
      expect(rig.side.inbox.at(-1)!.msg.type).toBe('dispose'); // released
      expect(mount()).toBeInstanceOf(PortalSpaceRenderer);
      expect(rig.sides).toHaveLength(1);
    });
  });

  it('an assets failure the worker posts before ready (no WebGL2 in a worker) retires at once', () => {
    withWindow((win) => {
      setup({ buildThrows: 'test: no WebGL2 in a worker' });
      const tool = toolingOf(win)!;
      expect(rig.side.outbox.at(-1)).toEqual({ type: 'failed', reason: 'assets threw: test: no WebGL2 in a worker' });
      expect(portalTunnelHost()!.status).toBe('failed');
      expect(mount()).toBeInstanceOf(PortalSpaceRenderer);
      expect(tool.state()).toBe('retired');
      expect(rig.sides).toHaveLength(1);
    });
  });

  it('an init failure the worker posts before ready retires at once', () => {
    withWindow((win) => {
      setup({ incomplete: true });
      const tool = toolingOf(win)!;
      workerOf(rig.side).onmessage({ data: { type: 'failed', reason: 'init threw: test' } } as MessageEvent<WorkerToMain>);
      expect(mount()).toBeInstanceOf(PortalSpaceRenderer);
      expect(tool.state()).toBe('retired');
      expect(rig.sides).toHaveLength(1);
    });
  });

  it('a Worker error event after the worker was ready (e.g. uncaught while drawing) is a counted failure: replaced, and it uses exactly one', () => {
    withWindow((win) => {
      setup();
      const tool = toolingOf(win)!;
      expect(mount()).toBeInstanceOf(PortalTunnelProxy);
      expect(portalTunnelHost()!.everReady).toBe(true);
      workerOf(rig.side).onerror({ message: 'test: uncaught while drawing' } as ErrorEvent);
      expect(mount()).toBeInstanceOf(PortalSpaceRenderer);
      expect(rig.sides).toHaveLength(2); // replaced
      expect(tool.state()).toBe('ready');
      expect(mount()).toBeInstanceOf(PortalTunnelProxy);
      // It used one replacement: MAX - 1 more counted failures replace, the next retires.
      for (let i = 2; i <= PORTAL_TUNNEL_MAX_REPLACEMENTS; i++) {
        failWorker();
        expect(mount(), `failure ${i}`).toBeInstanceOf(PortalSpaceRenderer);
        expect(tool.state(), `after failure ${i}`).toBe('ready');
      }
      failWorker();
      mount().dispose();
      expect(tool.state()).toBe('retired');
      expect(rig.sides).toHaveLength(PORTAL_TUNNEL_MAX_REPLACEMENTS + 1);
    });
  });

  /** After one counted replacement: MAX - 1 more counted failures replace, the next retires. */
  function expectOneReplacementUsed(tool: Tooling): void {
    for (let i = 2; i <= PORTAL_TUNNEL_MAX_REPLACEMENTS; i++) {
      failWorker();
      expect(mount(), `failure ${i}`).toBeInstanceOf(PortalSpaceRenderer);
      expect(tool.state(), `after failure ${i}`).not.toBe('retired');
    }
    expect(rig.sides).toHaveLength(PORTAL_TUNNEL_MAX_REPLACEMENTS + 1);
    failWorker();
    mount().dispose();
    expect(tool.state()).toBe('retired');
    expect(rig.sides).toHaveLength(PORTAL_TUNNEL_MAX_REPLACEMENTS + 1);
  }

  it('a messageerror before ready is a counted failure, not fatal: replaced, and it uses exactly one', () => {
    withWindow((win) => {
      setup({ incomplete: true });
      const tool = toolingOf(win)!;
      workerOf(rig.side).onmessageerror({} as MessageEvent);
      expect(portalTunnelHost()!.failureReason).toBe('messageerror');
      expect(portalTunnelHost()!.everReady).toBe(false);
      expect(mount()).toBeInstanceOf(PortalSpaceRenderer);
      expect(rig.sides).toHaveLength(2); // replaced
      expect(tool.state()).not.toBe('retired');
      expectOneReplacementUsed(tool);
    });
  });

  it('an asset miss before ready is a counted failure, not fatal: replaced, and it uses exactly one', () => {
    withWindow((win) => {
      setup({ incomplete: true });
      const tool = toolingOf(win)!;
      workerOf(rig.side).onmessage({ data: { type: 'failed', reason: 'asset miss: get 0x06001234' } } as MessageEvent<WorkerToMain>);
      expect(portalTunnelHost()!.status).toBe('failed');
      expect(portalTunnelHost()!.everReady).toBe(false);
      expect(mount()).toBeInstanceOf(PortalSpaceRenderer);
      expect(rig.sides).toHaveLength(2); // replaced
      expect(tool.state()).not.toBe('retired');
      expectOneReplacementUsed(tool);
    });
  });

  it('posting the assets throws during construction (e.g. a DataCloneError): the worker is terminated, prime returns false, main-thread tunnel', () => {
    rig = new TunnelRig({ anim: ANIM, postThrowsOn: 'assets' });
    setPortalTunnelEnvForTest(rig.env());
    expect(primePortalTunnelWorker({ portalDb: {} as never, highResDb: () => null })).toBe(false);
    expect(rig.sides).toHaveLength(1);
    expect(rig.side.terminated).toBe(true);
    expect(portalTunnelHost()).toBeNull();
    const t = createPortalSpaceTunnel(800, 600, null, null, 75, { snapshot: () => tele.snapshot(), pinned: () => false });
    expect(t).toBeInstanceOf(PortalSpaceRenderer);
    t.dispose();
  });

  it('an incomplete recording (streamed DATs not landed) is retried, never failed or retired', () => {
    withWindow((win) => {
      setup({ incomplete: true });
      const tool = toolingOf(win)!;
      for (let i = 0; i < PORTAL_TUNNEL_MAX_REPLACEMENTS + 2; i++) {
        expect(mount(), `mount ${i}`).toBeInstanceOf(PortalSpaceRenderer);
        expect(tool.state()).toBe('incomplete: test: incomplete');
        portalTunnelHost()!.tryAssets(); // a streamed arrival's retry, still incomplete
      }
      expect(portalTunnelHost()!.status).toBe('priming');
      expect(rig.sides).toHaveLength(1); // no replacement either
      rig.incomplete = false;
      portalTunnelHost()!.tryAssets();
      expect(tool.state()).toBe('ready');
      expect(mount()).toBeInstanceOf(PortalTunnelProxy);
    });
  });

  it('a transient failure (silent) still replaces the worker, as before', () => {
    withWindow((win) => {
      setup();
      const tool = toolingOf(win)!;
      failWorker();
      expect(mount()).toBeInstanceOf(PortalSpaceRenderer);
      expect(rig.sides).toHaveLength(2);
      expect(tool.state()).toBe('ready');
      expect(mount()).toBeInstanceOf(PortalTunnelProxy);
    });
  });

  it('a lost context does not retire or replace: the tunnel draws on the main thread until it is restored', () => {
    withWindow((win) => {
      setup();
      const tool = toolingOf(win)!;
      rig.side.core.onContextLost();
      expect(tool.state()).toBe('lost');
      expect(mount()).toBeInstanceOf(PortalSpaceRenderer);
      expect(rig.sides).toHaveLength(1);
      rig.side.core.onContextRestored();
      expect(tool.state()).toBe('ready');
      expect(mount()).toBeInstanceOf(PortalTunnelProxy);
    });
  });

  it('pixel-ratio-only changes do not count toward the cap: 5 changes and the worker path is still alive', () => {
    withWindow((win) => {
      setup();
      const tool = toolingOf(win)!;
      for (let i = 1; i <= 5; i++) {
        rig.dpr = 1 + i / 4;
        expect(mount(), `zoom ${i}: this mount draws on the main thread`).toBeInstanceOf(PortalSpaceRenderer);
        expect(rig.side.inbox[0].msg, `zoom ${i}: a worker at the new ratio`).toMatchObject({ type: 'init', dpr: 1 + i / 4 });
        expect(mount(), `after zoom ${i}`).toBeInstanceOf(PortalTunnelProxy);
      }
      expect(rig.sides).toHaveLength(6);
      expect(tool.state()).toBe('ready');
      // The cap is still whole: three counted failures replace, the fourth retires.
      for (let i = 1; i <= PORTAL_TUNNEL_MAX_REPLACEMENTS; i++) {
        failWorker();
        expect(mount(), `failure ${i}`).toBeInstanceOf(PortalSpaceRenderer);
        expect(mount(), `after failure ${i}`).toBeInstanceOf(PortalTunnelProxy);
      }
      failWorker();
      expect(mount()).toBeInstanceOf(PortalSpaceRenderer);
      expect(tool.state()).toBe('retired');
      expect(rig.sides).toHaveLength(6 + PORTAL_TUNNEL_MAX_REPLACEMENTS);
    });
  });

  it('4 real failures with no zoom retire as before', () => {
    withWindow((win) => {
      setup();
      const tool = toolingOf(win)!;
      for (let i = 1; i <= PORTAL_TUNNEL_MAX_REPLACEMENTS + 1; i++) { failWorker(); mount().dispose(); mount().dispose(); }
      expect(tool.state()).toBe('retired');
      expect(rig.sides).toHaveLength(PORTAL_TUNNEL_MAX_REPLACEMENTS + 1);
    });
  });
});
