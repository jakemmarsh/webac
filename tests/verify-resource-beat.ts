/**
 * TELEM.resource-beat — the page's live resource counts over a long session
 * (telemetry/WorldReporter.ts `resource_beat` → POST /client-preworld → one
 * `client_world` line, services/ws-tcp-bridge/src/clientWorld.ts).
 *
 * Prod 2026-12: one Chrome / macOS machine lost its WebGL context ~140 min
 * after each page load, and the only resource counts prod had were the
 * first minute's. Drives the real reporter with a fake clock and visibility
 * the way main.ts does (enteredWorld, the 1 s tick, hidden() / visible(),
 * contextLostNow), checks every payload against the bridge's sanitizer and
 * drives the real bridge route. Nothing here is era-specific: the era id
 * comes from the same closure in every era, and each is pinned.
 */
import { describe, it, expect } from 'vitest';
import {
  WorldReporter, pageResourceSources, RESOURCE_BEAT_VISIBLE_MS, RESOURCE_BEATS_PER_HOUR, MAX_WORLD_EVENTS, FIRST_MINUTE_MS,
  RESOURCE_BEAT_WHYS, CANVAS_OWNER_LABEL, type WorldEvent, type ResourceBeatEvent, type WorldLeftEvent,
} from '../packages/renderer/src/telemetry/WorldReporter';
import {
  sanitizeClientWorld, RESOURCE_BEAT_WHYS as BRIDGE_WHYS, type ClientResourceBeatEvent, type ClientWorldLeftEvent,
} from '../services/ws-tcp-bridge/src/clientWorld';
import { CLIENT_PREWORLD_MAX_BODY } from '../services/ws-tcp-bridge/src/clientPreworld';
import { resolveBridgeConfig } from '../services/ws-tcp-bridge/src/bridgeUtil';
import { createBridgeServer } from '../services/ws-tcp-bridge/src/server';

interface Res { textures: number; geometries: number; programs: number; scene: number; server: number; heap: number | null; dom: number; canvases: number; gl: number; landblock: number | null }

function rig(era = 'eor', opts: { resourceBeatMs?: number; endpoint?: string | null } = {}) {
  const events: WorldEvent[] = [];
  const clock = { t: 5000 };
  const state = { hidden: false };
  const res: Res = { textures: 310, geometries: 1200, programs: 41, scene: 5200, server: 140, heap: 412, dom: 2300, canvases: 9, gl: 1, landblock: 0xa9b4 };
  const reads = { sceneObjects: 0, domNodes: 0 };
  type TextWindow = { settledPeak: number; loose: number | null; loosePeak: number | null; burst: number; burstAt: string | null; peakAt: string | null; looseAt?: string | null; looseAtPct?: number | null; collected?: number | null };
  const text: { now: { tracked: number; retired: number; revived: number; backed: number } | null; peak: number; peakReads: number; window: TextWindow | null; windowReads: number } =
    { now: { tracked: 5000, retired: 4700, revived: 12, backed: 180 }, peak: 240, peakReads: 0, window: { settledPeak: 200, loose: 3, loosePeak: 5, burst: 60, burstAt: '#hud-chat:e0x1000004a', peakAt: null }, windowReads: 0 };
  const r = new WorldReporter({
    endpoint: opts.endpoint === undefined ? 'http://x/client-preworld' : opts.endpoint,
    build: 'abc1234', trace: 'feedc0de12345678', era: () => era, server: () => 'coldeve',
    now: () => clock.t, send: (_u, b) => { events.push(JSON.parse(b) as WorldEvent); },
    ...(opts.resourceBeatMs !== undefined ? { resourceBeatMs: opts.resourceBeatMs } : {}),
  });
  r.setSources({
    screen: () => 'world', hidden: () => state.hidden, errors: () => 0, landblock: () => res.landblock,
    rendererState: () => ({ programs: res.programs, geometries: res.geometries, textures: res.textures }),
    sceneObjects: () => { reads.sceneObjects++; return res.scene; },
    serverObjects: () => res.server,
    fxState: () => ({ emitters: 12, scripts: 3, detached: 0 }),
    fxHolders: () => ({ idle: 4, most: 7, mostAt: 'server:320001ffx6' }),
    glContexts: () => res.gl,
    heapMb: () => res.heap,
    domNodes: () => { reads.domNodes++; return res.dom; },
    domCanvases: () => res.canvases,
    canvasPx: () => 1_234_567.2,
    textCanvases: () => text.now,
    textCanvasPeak: () => { const p = text.peak; text.peakReads++; text.peak = text.now?.backed ?? 0; return p; },
    textCanvasWindow: () => { text.windowReads++; return text.window; },
    viewRenders: () => 42, pageLagMs: () => 120_370.4,
    viewCanvases: () => ({ tracked: 77, backed: 6 }),
  });
  /** Run the page's 1 s tick for `ms`. */
  const ticks = (ms: number, every = 1000): void => {
    const end = clock.t + ms;
    while (clock.t < end) { clock.t += every; r.tick(); }
  };
  const hide = (): void => { state.hidden = true; r.hidden(); };
  const show = (): void => { state.hidden = false; r.visible(); };
  const beats = (): ResourceBeatEvent[] => events.filter((e): e is ResourceBeatEvent => e.outcome === 'resource_beat');
  return { r, events, clock, state, res, reads, text, ticks, hide, show, beats };
}

describe('WorldReporter — resource_beat every 15 visible minutes in the world', () => {
  it('sends one beat per 15 min with whole-number counts, the page and session ages, and passes the bridge whole', () => {
    const g = rig();
    g.r.enteredWorld();
    const enterAt = g.clock.t;
    g.ticks(RESOURCE_BEAT_VISIBLE_MS - 1000);
    expect(g.beats()).toEqual([]);
    g.ticks(1000);
    expect(g.beats()).toHaveLength(1);
    const b = g.beats()[0];
    expect(b).toEqual({
      outcome: 'resource_beat', era: 'eor', server: 'coldeve', trace: 'feedc0de12345678', build: 'abc1234', eid: expect.any(String),
      why: 'interval', beat: 1,
      pageMs: enterAt + RESOURCE_BEAT_VISIBLE_MS, sessionMs: RESOURCE_BEAT_VISIBLE_MS, visibleMs: RESOURCE_BEAT_VISIBLE_MS,
      textures: 310, geometries: 1200, programs: 41, sceneObjects: 5200, serverObjects: 140, heapMb: 412,
      domNodes: 2300, domCanvases: 9, canvasPx: 1_234_567, textCanvases: 180, textCanvasPeak: 240, textCanvasesMade: 5000, textCanvasesRetired: 4700, textCanvasesRevived: 12, textCanvasSettledPeak: 200, textCanvasLoose: 3, textCanvasLoosePeak: 5, textCanvasLooseAt: null, textCanvasLooseAtPct: null, textCanvasCollected: null, textCanvasBurst: 60, textCanvasBurstAt: '#hud-chat:e0x1000004a', textCanvasPeakAt: null, viewCanvases: 6, viewCanvasesMade: 77, viewRenders: 42, pageLagMs: 120_370, glContexts: 1, fxEmitters: 12, fxScripts: 3, fxDetached: 0, fxIdle: 4, fxMostOn: 7, fxMostOnAt: 'server:320001ffx6',
      contextLossCount: 0, landblock: 'a9b4', screen: 'world', hidden: false,
      // TELEM.page-behind: the main thread since page load (no meters, no frames here).
      winMs: enterAt + RESOURCE_BEAT_VISIBLE_MS, winFrames: 0, winFrameMs: 0, winSteps: 0, winStepMs: 0, winNetMsgs: 0, winNetMs: 0, winStreamMs: 0, winPhaseMs: {}, winRoutineMs: {}, winAgentMs: {},
    });
    for (const [k, v] of Object.entries(b)) if (typeof v === 'number') expect(Number.isInteger(v), k).toBe(true);
    expect(sanitizeClientWorld(b)).toEqual(b);
    expect(JSON.stringify(b).length).toBeLessThan(CLIENT_PREWORLD_MAX_BODY / 4);

    // Growth shows across beats of the one trace.
    g.res.textures = 480; g.res.heap = 655; g.res.dom = 9100;
    g.ticks(RESOURCE_BEAT_VISIBLE_MS);
    expect(g.beats()).toHaveLength(2);
    expect(g.beats()[1]).toMatchObject({ beat: 2, textures: 480, heapMb: 655, domNodes: 9100, visibleMs: 2 * RESOURCE_BEAT_VISIBLE_MS });
  });

  it('samples only at a beat: the sources are read once per 15 min, never per tick', () => {
    const g = rig();
    g.r.enteredWorld();
    g.ticks(RESOURCE_BEAT_VISIBLE_MS - 1000);
    // (first_minute reads sceneObjects once, at 60 s.)
    expect(g.reads).toEqual({ sceneObjects: 1, domNodes: 0 });
    g.ticks(1000);
    expect(g.reads).toEqual({ sceneObjects: 2, domNodes: 1 });
  });

  it('hidden time never counts as visible, and coming back owes no catch-up beat', () => {
    const g = rig();
    g.r.enteredWorld();
    g.ticks(10 * 60_000);
    g.hide();
    // Just under three hours in the background, ticks throttled to one a minute (each counts as one 5 s stall).
    g.ticks(179 * 60_000, 60_000);
    expect(g.beats()).toEqual([]);
    g.show();
    g.ticks(4 * 60_000);
    expect(g.beats()).toEqual([]);
    g.ticks(60_000 + 5000);
    expect(g.beats()).toHaveLength(1);
    expect(g.beats()[0].why).toBe('interval');
    expect(g.beats()[0].visibleMs).toBeGreaterThanOrEqual(RESOURCE_BEAT_VISIBLE_MS);
    expect(g.beats()[0].visibleMs).toBeLessThanOrEqual(RESOURCE_BEAT_VISIBLE_MS + 10_000);
    expect(g.beats()[0].sessionMs).toBeGreaterThan(179 * 60_000);
  });

  it('a hidden page that keeps running (an agent plays it in the background) beats every 15 min as `hidden`; a frozen one never', () => {
    const g = rig();
    g.r.enteredWorld();
    g.ticks(5 * 60_000);
    g.hide();
    // Four hours hidden with the 1 s tick running: 16 beats, all `hidden`, visibleMs unmoved.
    g.ticks(4 * 3600_000);
    expect(g.beats().map((b) => b.why)).toEqual(Array.from({ length: 16 }, () => 'hidden'));
    expect(g.beats().every((b) => b.hidden === true && b.visibleMs === 5 * 60_000)).toBe(true);
    expect(g.beats()[1].sessionMs - g.beats()[0].sessionMs).toBe(RESOURCE_BEAT_VISIBLE_MS);
    expect(sanitizeClientWorld(g.beats()[0])).toMatchObject({ outcome: 'resource_beat', why: 'hidden', hidden: true });
    // Frozen for eight hours (no tick), then one tick: one stall's worth, no beat.
    const n = g.beats().length;
    g.clock.t += 8 * 3600_000;
    g.r.tick();
    expect(g.beats()).toHaveLength(n);
    // Visible again: the visible count carries on from its 5 minutes; the hidden time bought no `interval` beat.
    g.show();
    g.ticks(10 * 60_000 - 1000);
    expect(g.beats()).toHaveLength(n);
    g.ticks(1000);
    expect(g.beats().at(-1)!.why).toBe('interval');
  });

  it('a tick that ran late (the machine slept with the tab in front) counts as one stall, not as the gap', () => {
    const g = rig();
    g.r.enteredWorld();
    g.ticks(60_000);
    g.clock.t += 8 * 3600_000; // asleep: no tick ran
    g.r.tick();
    expect(g.beats()).toEqual([]);
    g.ticks(RESOURCE_BEAT_VISIBLE_MS - 60_000 - 5000 - 1000);
    expect(g.beats()).toEqual([]);
    g.ticks(1000);
    expect(g.beats()).toHaveLength(1);
  });

  it('the visible clock is the page\'s: a relog does not restart it, and nothing is sent outside the world', () => {
    const g = rig();
    g.r.enteredWorld();
    g.ticks(10 * 60_000);
    g.r.left('logout');
    // An hour at character select: not in the world.
    g.ticks(3600_000);
    expect(g.beats()).toEqual([]);
    g.r.enteredWorld();
    const enterAt = g.clock.t;
    g.ticks(5 * 60_000);
    expect(g.beats()).toHaveLength(1);
    expect(g.beats()[0]).toMatchObject({ beat: 1, sessionMs: 5 * 60_000, visibleMs: RESOURCE_BEAT_VISIBLE_MS, pageMs: enterAt + 5 * 60_000 });
  });

  it('heapMb is left out where the browser has no performance.memory; a missing source reads null', () => {
    const g = rig();
    g.res.heap = null;
    g.res.landblock = null;
    g.r.enteredWorld();
    g.ticks(RESOURCE_BEAT_VISIBLE_MS);
    const b = g.beats()[0];
    expect('heapMb' in b).toBe(false);
    expect(b.landblock).toBeNull();
    expect(sanitizeClientWorld(b)).toEqual({ ...b, heapMb: null });
    const got: WorldEvent[] = [];
    let t = 0;
    const bare = new WorldReporter({ endpoint: 'http://x/y', build: 'b', trace: 'feedc0de12345678', era: () => 'eor', server: () => null, now: () => t, send: (_u, body) => { got.push(JSON.parse(body) as WorldEvent); }, resourceBeatMs: 2000 });
    bare.enteredWorld();
    t = 1000; bare.tick(); t = 2000; bare.tick();
    expect(got[0]).toMatchObject({ outcome: 'resource_beat', textures: null, geometries: null, programs: null, sceneObjects: null, serverObjects: null, domNodes: null, domCanvases: null, canvasPx: null, textCanvases: null, textCanvasPeak: null, textCanvasesMade: null, textCanvasesRetired: null, textCanvasesRevived: null, viewRenders: null, glContexts: null });
  });

  it('has its own budget: 16 beats an hour, none of them spending the world events\' 20', () => {
    const g = rig('eor', { resourceBeatMs: 2000 });
    g.r.enteredWorld();
    g.ticks(3600_000);
    expect(g.beats()).toHaveLength(RESOURCE_BEATS_PER_HOUR);
    // The world events' budget is untouched: 20 of them still go.
    g.r.left('logout');
    for (let i = 0; i < 30; i++) { g.r.enteredWorld(); g.r.left('logout'); }
    expect(g.events.filter((e) => e.outcome !== 'resource_beat')).toHaveLength(MAX_WORLD_EVENTS);
  });

  it('sends nothing without an endpoint', () => {
    const g = rig('eor', { endpoint: null, resourceBeatMs: 2000 });
    g.r.enteredWorld();
    g.ticks(10_000);
    g.r.contextLostNow();
    expect(g.events).toEqual([]);
  });

  it.each(['eor', 'dm', 'ac1999'])('the beat is the same in every era (%s)', (era) => {
    const one = (e: string): Record<string, unknown> => {
      const g = rig(e);
      g.r.enteredWorld();
      g.ticks(RESOURCE_BEAT_VISIBLE_MS);
      const { eid: _eid, ...rest } = g.beats()[0] as unknown as Record<string, unknown>;
      return rest;
    };
    expect(one(era)).toEqual({ ...one('eor'), era });
  });
});

describe('WorldReporter — a WebGL loss carries the page age and the counts at the loss', () => {
  it('a loss sends a context_lost beat at once, and its timeline entry has pageMs (the ~140 min machine)', () => {
    const g = rig();
    g.r.enteredWorld();
    const enterAt = g.clock.t;
    g.ticks(140 * 60_000);
    expect(g.beats()).toHaveLength(9);
    g.res.textures = 2900; g.res.gl = 2;
    g.clock.t += 400;
    const lossAt = g.clock.t;
    g.r.contextLostNow();
    const lossBeat = g.beats()[9];
    expect(lossBeat).toMatchObject({
      why: 'context_lost', beat: 10, pageMs: lossAt, sessionMs: lossAt - enterAt, textures: 2900, glContexts: 2, contextLossCount: 1, heapMb: 412, domNodes: 2300,
    });
    expect(sanitizeClientWorld(lossBeat)).toEqual(lossBeat);
    // A loss does not restart the 15 min clock: the next interval beat comes at 150 min, not 15 min after the loss.
    g.ticks(9 * 60_000);
    expect(g.beats()).toHaveLength(10);
    g.ticks(60_000);
    expect(g.beats()).toHaveLength(11);
    expect(g.beats()[10]).toMatchObject({ why: 'interval', beat: 11, contextLossCount: 1 });
    g.r.left('closed_tab');
    const left = g.events[g.events.length - 1] as WorldLeftEvent;
    expect(left.outcome).toBe('world_left');
    expect(left.contextLosses).toEqual([expect.objectContaining({ atMs: lossAt - enterAt, restoreMs: null, hidden: false, screen: 'world', sinceTeleportMs: null, glContexts: 2, pageMs: lossAt })]);
    expect(sanitizeClientWorld(left)).toEqual(left);
  });

  it('only a session\'s first eight losses send a beat (the 18-losses-in-23-min session)', () => {
    const g = rig();
    g.r.enteredWorld();
    g.ticks(FIRST_MINUTE_MS + 1000);
    for (let i = 0; i < 18; i++) { g.clock.t += 60_000; g.r.contextLostNow(); g.clock.t += 5000; g.r.contextRestoredNow(); }
    const lost = g.beats().filter((b) => b.why === 'context_lost');
    expect(lost).toHaveLength(8);
    expect(lost.map((b) => b.contextLossCount)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('a loss outside the world sends nothing', () => {
    const g = rig();
    g.r.contextLostNow();
    expect(g.events).toEqual([]);
  });
});

describe('TELEM.text-canvas-counts — the text canvases on a beat', () => {
  it('each beat carries the count now and the peak since the previous beat; a loss beat carries them too', () => {
    const g = rig();
    g.r.enteredWorld();
    g.ticks(RESOURCE_BEAT_VISIBLE_MS);
    expect(g.beats()[0]).toMatchObject({ why: 'interval', textCanvases: 180, textCanvasPeak: 240 });
    expect(g.text.peakReads).toBe(1); // read at the beat only, never per tick
    // A rebuild storm between beats: the count is back down by the beat, the peak still shows it.
    g.text.peak = 9000;
    g.text.now = { tracked: 30_000, retired: 29_700, revived: 12, backed: 190 };
    g.r.contextLostNow();
    expect(g.beats()[1]).toMatchObject({ why: 'context_lost', textCanvases: 190, textCanvasPeak: 9000, textCanvasesMade: 30_000, textCanvasesRetired: 29_700 });
    g.ticks(RESOURCE_BEAT_VISIBLE_MS);
    expect(g.beats()[2]).toMatchObject({ textCanvases: 190, textCanvasPeak: 190 });
    for (const b of g.beats()) expect(sanitizeClientWorld(b)).toEqual(b);
  });
  it('no source (or one that throws) reads null', () => {
    const g = rig();
    g.text.now = null;
    g.r.setSources({ textCanvasPeak: () => { throw new Error('x'); } });
    g.r.enteredWorld();
    g.ticks(RESOURCE_BEAT_VISIBLE_MS);
    expect(g.beats()[0]).toMatchObject({ textCanvases: null, textCanvasPeak: null, textCanvasesMade: null, textCanvasesRetired: null, textCanvasesRevived: null });
  });
});

describe('TELEM.text-canvas-peak-source — the settled peak, loose canvases and owners on a beat', () => {
  it('a one-task storm reads as a high raw peak beside a small settled peak, with the burst and its owner', () => {
    const g = rig();
    g.r.enteredWorld();
    g.text.peak = 3328;
    g.text.window = { settledPeak: 290, loose: 0, loosePeak: 2, burst: 3100, burstAt: 'automation-panel:vvs-text', peakAt: null };
    g.ticks(RESOURCE_BEAT_VISIBLE_MS);
    const b = g.beats()[0];
    expect(b).toMatchObject({ textCanvasPeak: 3328, textCanvasSettledPeak: 290, textCanvasLoose: 0, textCanvasLoosePeak: 2, textCanvasBurst: 3100, textCanvasBurstAt: 'automation-panel:vvs-text', textCanvasPeakAt: null });
    expect(g.text.windowReads).toBe(1); // read at the beat only, never per tick or per frame
    expect(sanitizeClientWorld(b)).toEqual(b);
    // A real pile-up: the settled peak is the raw peak, and the holder is named.
    g.text.window = { settledPeak: 3300, loose: 2900, loosePeak: 2950, burst: 4, burstAt: null, peakAt: 'loose', looseAt: 'r:automation-panel:vvs-text', looseAtPct: 88, collected: 0 };
    g.r.contextLostNow();
    expect(g.beats()[1]).toMatchObject({ why: 'context_lost', textCanvasSettledPeak: 3300, textCanvasLoose: 2900, textCanvasLoosePeak: 2950, textCanvasBurst: 4, textCanvasBurstAt: null, textCanvasPeakAt: 'loose' });
    // TELEM.text-canvas-loose-source: who the loose ones were, their share, and how many the collector freed.
    expect(g.beats()[1]).toMatchObject({ textCanvasLooseAt: 'r:automation-panel:vvs-text', textCanvasLooseAtPct: 88, textCanvasCollected: 0 });
    expect(g.beats()[0]).toMatchObject({ textCanvasLooseAt: null, textCanvasLooseAtPct: null, textCanvasCollected: null }); // a window without them
    expect(sanitizeClientWorld(g.beats()[1])).toEqual(g.beats()[1]);
  });
  it('a label that is not an identifier never leaves the page, and never passes the bridge', () => {
    const g = rig();
    g.r.enteredWorld();
    for (const bad of ['two words', 'a'.repeat(41), '', 'x<script>', 'q="1"', 'tab\there']) {
      g.text.window = { settledPeak: 1, loose: null, loosePeak: null, burst: 1, burstAt: bad, peakAt: bad, looseAt: bad, looseAtPct: 250, collected: -4 };
      g.ticks(RESOURCE_BEAT_VISIBLE_MS);
      const b = g.beats()[g.beats().length - 1];
      expect(b, bad).toMatchObject({ textCanvasBurstAt: null, textCanvasPeakAt: null, textCanvasLoose: null, textCanvasLoosePeak: null, textCanvasLooseAt: null, textCanvasLooseAtPct: 100, textCanvasCollected: null });
      expect(sanitizeClientWorld({ ...b, textCanvasBurstAt: bad, textCanvasPeakAt: bad, textCanvasLooseAt: bad, textCanvasLooseAtPct: 101, textCanvasCollected: 1.5 }), bad)
        .toMatchObject({ textCanvasBurstAt: null, textCanvasPeakAt: null, textCanvasLooseAt: null, textCanvasLooseAtPct: null, textCanvasCollected: null });
    }
    for (const ok of ['#hud-chat:e0x1000004a', 'p0x21000031:e0x10000048', 'automation-panel:vvs-text', '.char-slot', 'loose', 'a'.repeat(40), 'n:bare:vvs-text', 'k:l0x2100002e:e0x1000023d', 'r:tree:font-chat']) {
      expect(CANVAS_OWNER_LABEL.test(ok), ok).toBe(true);
      expect(sanitizeClientWorld({ outcome: 'resource_beat', textCanvasBurstAt: ok, textCanvasPeakAt: ok, textCanvasLooseAt: ok, textCanvasLooseAtPct: 64, textCanvasCollected: 12 }), ok)
        .toMatchObject({ textCanvasBurstAt: ok, textCanvasPeakAt: ok, textCanvasLooseAt: ok, textCanvasLooseAtPct: 64, textCanvasCollected: 12 });
    }
  });
  it('no window source (an older wiring, or one that throws) reads null', () => {
    const g = rig();
    g.r.setSources({ textCanvasWindow: () => { throw new Error('x'); } });
    g.r.enteredWorld();
    g.ticks(RESOURCE_BEAT_VISIBLE_MS);
    expect(g.beats()[0]).toMatchObject({ textCanvases: 180, textCanvasSettledPeak: null, textCanvasLoose: null, textCanvasLoosePeak: null, textCanvasBurst: null, textCanvasBurstAt: null, textCanvasPeakAt: null });
  });
});

describe('CanvasBacking — how many text canvases hold a backing', () => {
  it('counts a canvas in when made or revived and out when retired or collected, and keeps the peak until it is taken', async () => {
    const { trackTextCanvas, settleTextCanvases, textCanvasCounts, takeTextCanvasBackedPeak, noteTextCanvasCollected } =
      await import('../packages/renderer/src/ui/CanvasBacking.js');
    const node = (connected: boolean) => ({ nodeType: 1, nodeName: 'CANVAS', isConnected: connected, width: 100, height: 16 });
    takeTextCanvasBackedPeak();
    const base = textCanvasCounts();
    expect(base.backedPeak).toBe(base.backed);
    // Six made and never attached (the old churn: dropped to the collector) all hold a backing.
    const made = Array.from({ length: 6 }, () => trackTextCanvas(node(false), () => {}));
    expect(textCanvasCounts()).toMatchObject({ tracked: base.tracked + 6, backed: base.backed + 6, backedPeak: base.backed + 6 });
    // Registered twice: one canvas.
    trackTextCanvas(made[0], () => {});
    expect(textCanvasCounts().backed).toBe(base.backed + 6);
    // Four are found out of the document: retired, 0 x 0, counted out.
    expect(settleTextCanvases(made.slice(0, 4))).toBe(4);
    expect(made[0]).toMatchObject({ width: 0, height: 0 });
    expect(textCanvasCounts()).toMatchObject({ backed: base.backed + 2, backedPeak: base.backed + 6, retired: base.retired + 4 });
    // One comes back.
    made[1].isConnected = true;
    expect(settleTextCanvases([made[1]])).toBe(1);
    expect(textCanvasCounts()).toMatchObject({ backed: base.backed + 3, revived: base.revived + 1 });
    // The collector takes one that still held its backing (counted out once) and one already retired (no change).
    const live = { retired: false };
    noteTextCanvasCollected(live);
    noteTextCanvasCollected(live);
    noteTextCanvasCollected({ retired: true });
    expect(textCanvasCounts().backed).toBe(base.backed + 2);
    // Taking the peak returns the storm's high and starts the next one from now.
    expect(takeTextCanvasBackedPeak()).toBe(base.backed + 6);
    expect(textCanvasCounts().backedPeak).toBe(base.backed + 2);
    expect(takeTextCanvasBackedPeak()).toBe(base.backed + 2);
  });

  // TELEM.text-canvas-peak-source
  it('the settled peak counts only what is still backed at a settled moment; the raw peak counts the mid-task high', async () => {
    const { trackTextCanvas, settleTextCanvases, textCanvasCounts, takeTextCanvasBackedPeak, takeTextCanvasWindow, noteTextCanvasFrame } =
      await import('../packages/renderer/src/ui/CanvasBacking.js');
    const node = (connected: boolean) => ({ nodeType: 1, nodeName: 'CANVAS', isConnected: connected, width: 100, height: 16 });
    let now = 1_000_000;
    const frame = (): void => { now += 16; noteTextCanvasFrame(now); };
    frame();
    takeTextCanvasBackedPeak();
    const loose = takeTextCanvasWindow().loose!; // what earlier tests left out of the document
    const base = textCanvasCounts().backed;
    // One task: a 30-row panel built 100 times, each build but the last removed again before the task ends.
    let rows: Array<ReturnType<typeof node>> = [];
    const removed: unknown[] = [];
    for (let build = 0; build < 100; build++) {
      for (const r of rows) { r.isConnected = false; removed.push(r); }
      rows = Array.from({ length: 30 }, () => trackTextCanvas(node(true), () => {}));
    }
    expect(textCanvasCounts()).toMatchObject({ backed: base + 3000, backedPeak: base + 3000 });
    // The task ends: the observer settles what it removed (and the build that stays, which changes nothing).
    expect(settleTextCanvases([...removed, ...rows])).toBe(2970);
    frame(); // the next frame's top: the page is settled
    expect(takeTextCanvasBackedPeak()).toBe(base + 3000);
    expect(takeTextCanvasWindow()).toMatchObject({ settledPeak: base + 30, loose, loosePeak: loose });

    // Left attached across frames: the settled peak is the raw peak.
    const kept = Array.from({ length: 50 }, () => trackTextCanvas(node(true), () => {}));
    frame();
    expect(takeTextCanvasBackedPeak()).toBe(base + 80);
    expect(takeTextCanvasWindow()).toMatchObject({ settledPeak: base + 80, loose });
    // Beat reset: the next window starts from the count now, and stays there with nothing new.
    for (const k of kept.slice(0, 40)) k.isConnected = false;
    expect(settleTextCanvases(kept)).toBe(40);
    frame();
    expect(takeTextCanvasWindow()).toMatchObject({ settledPeak: base + 80, burst: 0, burstAt: null, peakAt: null });
    expect(takeTextCanvasWindow()).toMatchObject({ settledPeak: base + 40 });
    for (const r of [...rows, ...kept]) r.isConnected = false;
    settleTextCanvases([...rows, ...kept]);
    expect(textCanvasCounts().backed).toBe(base);
  });

  it('a canvas made and never attached is loose until it is attached or retired; the loose peak is kept per window', async () => {
    const { trackTextCanvas, settleTextCanvases, takeTextCanvasWindow, noteTextCanvasFrame } = await import('../packages/renderer/src/ui/CanvasBacking.js');
    const node = (connected: boolean) => ({ nodeType: 1, nodeName: 'CANVAS', isConnected: connected, width: 100, height: 16 });
    let now = 2_000_000;
    /** The next frame top a second on: the loose count is taken at most once a second. */
    const second = (): void => { now += 1000; noteTextCanvasFrame(now); };
    second();
    const base = takeTextCanvasWindow().loose!;
    const made = Array.from({ length: 8 }, () => trackTextCanvas(node(false), () => {}));
    trackTextCanvas(made[0], () => {}); // drawn again by its owner: still one canvas
    expect(takeTextCanvasWindow()).toMatchObject({ loose: base + 8, loosePeak: base + 8 });
    // Three are attached; two are retired (found out of the document by a settle).
    for (const c of made.slice(0, 3)) c.isConnected = true;
    expect(settleTextCanvases(made.slice(3, 5))).toBe(2);
    second();
    expect(takeTextCanvasWindow()).toMatchObject({ loose: base + 3, loosePeak: base + 8 });
    expect(takeTextCanvasWindow()).toMatchObject({ loose: base + 3, loosePeak: base + 3 });
    // Within a second of the last count a frame does not count again; the beat's own read always does.
    const late = trackTextCanvas(node(false), () => {});
    now += 16; noteTextCanvasFrame(now);
    for (const c of [late, ...made.slice(5)]) c.isConnected = true;
    expect(takeTextCanvasWindow()).toMatchObject({ loose: base, loosePeak: base + 3 });
    // An attached one that leaves the document is retired by the settle, not loose; drawn again while out, it is.
    made[0].isConnected = false;
    expect(settleTextCanvases([made[0]])).toBe(1);
    expect(takeTextCanvasWindow().loose).toBe(base);
    trackTextCanvas(made[0], () => {});
    expect(takeTextCanvasWindow().loose).toBe(base + 1);
    expect(settleTextCanvases([made[0]])).toBe(1);
    expect(takeTextCanvasWindow().loose).toBe(base);
    for (const c of [late, ...made]) c.isConnected = false;
    settleTextCanvases([late, ...made]);
  });

  it('the loose list holds no canvas alive: a dropped one is collected and counted out', async () => {
    const { trackTextCanvas, takeTextCanvasWindow } = await import('../packages/renderer/src/ui/CanvasBacking.js');
    const gc = (globalThis as { gc?: () => void }).gc;
    const base = takeTextCanvasWindow().loose!;
    const refs: Array<WeakRef<object>> = [];
    (() => { for (let i = 0; i < 20; i++) refs.push(new WeakRef(trackTextCanvas({ nodeType: 1, nodeName: 'CANVAS', isConnected: false, width: 9, height: 9 }, () => {}))); })();
    expect(takeTextCanvasWindow().loose).toBe(base + 20);
    if (typeof gc !== 'function') return; // without --expose-gc the hold can't be forced; the list is WeakRefs by type
    for (let i = 0; i < 50 && refs.some((r) => r.deref()); i++) { await new Promise((r) => setTimeout(r, 5)); gc(); }
    expect(refs.filter((r) => r.deref())).toHaveLength(0);
    // Collected while still backed: the window says the collector freed them (a held pile-up reports 0).
    let freed = 0;
    for (let i = 0; i < 50 && freed < 20; i++) { await new Promise((r) => setTimeout(r, 5)); freed += takeTextCanvasWindow().collected!; }
    expect(freed).toBeGreaterThanOrEqual(20);
    expect(takeTextCanvasWindow()).toMatchObject({ loose: base, collected: 0 });
  });

  // TELEM.text-canvas-loose-source
  describe('who the loose canvases are (looseAt)', () => {
    type El = { nodeType: 1; nodeName: string; isConnected: boolean; width: number; height: number; parentNode: El | null; attrs: Record<string, string>;
      getAttribute(n: string): string | null; getAttributeNames(): string[]; removeAttribute(n: string): void; remove(): void; querySelectorAll(sel: string): El[]; kids: El[] };
    const el = (name: string, attrs: Record<string, string> = {}, parent: El | null = null): El => {
      const e: El = {
        nodeType: 1, nodeName: name, isConnected: false, width: 100, height: 16, parentNode: parent, attrs: { ...attrs }, kids: [],
        getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; },
        getAttributeNames() { return Object.keys(this.attrs); },
        removeAttribute(n) { delete this.attrs[n]; },
        remove() { if (this.parentNode) this.parentNode.kids = this.parentNode.kids.filter((k) => k !== this); this.parentNode = null; },
        querySelectorAll() { const out: El[] = []; const walk = (x: El): void => { for (const k of x.kids) { if (k.nodeName === 'CANVAS') out.push(k); walk(k); } }; walk(this); return out; },
      };
      parent?.kids.push(e);
      return e;
    };
    const load = async () => import('../packages/renderer/src/ui/CanvasBacking.js');
    /** Retire everything a test left loose, so the next one starts from the same list. */
    const clear = async (made: El[]): Promise<void> => { const B = await load(); for (const c of made) c.isConnected = false; B.settleTextCanvases(made); B.takeTextCanvasWindow(); };

    it('names the detached window the canvases were built into, with how they came to be loose', async () => {
      const B = await load();
      B.takeTextCanvasWindow();
      // A window redrawn while out of the document: each build's texts go into a tree nobody attached.
      const win = el('DIV', { 'data-vtank-window': '1' });
      const row = el('DIV', {}, win);
      const made = Array.from({ length: 640 }, () => B.trackTextCanvas(el('CANVAS', { 'data-ac-run-text': 'SECRET TEXT', 'data-vvs-text': '10' }, row), () => {}));
      const w = B.takeTextCanvasWindow();
      expect(w.loose).toBeGreaterThanOrEqual(640);
      expect(w.looseAt).toBe('n:vtank-window:vvs-text');
      expect(w.looseAtPct).toBeGreaterThanOrEqual(90);
      expect(JSON.stringify(w)).not.toContain('SECRET');
      // A plateau that sets no new peak in the next window is still named, each window.
      expect(B.takeTextCanvasWindow()).toMatchObject({ looseAt: 'n:vtank-window:vvs-text' });
      // Released (their window left the document) and then drawn again by the owner, still detached: 'r'.
      expect(B.settleTextCanvases(made)).toBe(640);
      expect(B.takeTextCanvasWindow()).toMatchObject({ looseAt: null, looseAtPct: null });
      for (const c of made) B.trackTextCanvas(c, () => {});
      expect(B.takeTextCanvasWindow()).toMatchObject({ looseAt: 'r:vtank-window:vvs-text' });
      await clear(made);
    });

    it('a canvas with no parent is `bare`; one nothing names says what its own tags call it', async () => {
      const B = await load();
      B.takeTextCanvasWindow();
      // A cache of drawn labels that are never placed in a tree (a plugin map's labels).
      const cache = Array.from({ length: 640 }, () => B.trackTextCanvas(el('CANVAS', { 'data-ac-run-text': 'a town', 'data-vvs-text': '10' }), () => {}));
      expect(B.takeTextCanvasWindow()).toMatchObject({ looseAt: 'n:bare:vvs-text' });
      await clear(cache);
      // DAT-font texts in an unnamed detached tree, and with no tree at all.
      const div = el('DIV');
      const inTree = Array.from({ length: 640 }, () => B.trackTextCanvas(el('CANVAS', { 'data-ac-font': 'chat', 'data-ac-chat-text': 'hello there' }, div), () => {}));
      const w = B.takeTextCanvasWindow();
      expect(w.looseAt).toBe('n:tree:font-chat');
      expect(JSON.stringify(w)).not.toContain('hello');
      await clear(inTree);
      const bare = Array.from({ length: 640 }, () => B.trackTextCanvas(el('CANVAS', { 'data-ac-font': '40000001', 'data-ac-desc': 'x' }), () => {}));
      expect(B.takeTextCanvasWindow()).toMatchObject({ looseAt: 'n:bare:font-40000001' });
      await clear(bare);
      const plain = Array.from({ length: 640 }, () => B.trackTextCanvas(el('CANVAS'), () => {}));
      expect(B.takeTextCanvasWindow()).toMatchObject({ looseAt: 'n:bare:canvas' });
      await clear(plain);
    });

    it('a canvas a rebuild kept and never attached is loose, marked `k`; attached, it is not loose', async () => {
      const B = await load();
      B.takeTextCanvasWindow();
      const hud = el('DIV', { id: 'game-hud' });
      const oldPanel = el('DIV', { 'data-layout-id': '0x2100002e' }, hud);
      const list = el('DIV', { 'data-element-id': '0x1000023d' }, oldPanel);
      const made = Array.from({ length: 640 }, (_, i) => {
        const c = B.trackTextCanvas(el('CANVAS', {}, list), () => {});
        c.isConnected = true;
        B.noteTextCanvasSig(c, `sig-${i}`);
        return c;
      });
      const base = B.takeTextCanvasWindow().loose!; // attached: none of them is loose
      // The panel is rebuilt while it is out of the document: every text is kept, into a tree nobody attaches.
      const next = el('DIV', { 'data-layout-id': '0x2100002e' });
      const nextList = el('DIV', { 'data-element-id': '0x1000023d' }, next);
      B.rebuildKeepingTextCanvases(oldPanel, () => {
        for (let i = 0; i < 640; i++) {
          const c = B.keptTextCanvas<El>(`sig-${i}`)!;
          expect(c).toBe(made[i]);
          c.isConnected = false; c.parentNode = nextList; nextList.kids.push(c);
        }
      });
      const w = B.takeTextCanvasWindow();
      expect(w.loose).toBe(base + 640);
      expect(w.looseAt).toBe('k:l0x2100002e:e0x1000023d');
      // The ordinary rebuild attaches what it kept: nothing is loose, nothing is labelled.
      for (const c of made) c.isConnected = true;
      expect(B.takeTextCanvasWindow()).toMatchObject({ loose: base, looseAt: null });
      await clear(made);
    });

    it('below 64 loose there is no label; the label is read when the count grows by a quarter, O(sample)', async () => {
      const B = await load();
      const base = B.takeTextCanvasWindow().loose!;
      const win = el('DIV', { 'data-automation-panel': '1' });
      const few = Array.from({ length: Math.max(0, 63 - base) }, () => B.trackTextCanvas(el('CANVAS', { 'data-vvs-text': '10' }, win), () => {}));
      expect(B.takeTextCanvasWindow()).toMatchObject({ looseAt: null, looseAtPct: null });
      let reads = 0;
      const counted = (c: El): El => { const get = c.getAttributeNames.bind(c); c.getAttributeNames = () => { reads++; return get(); }; return c; };
      const many = Array.from({ length: 6400 }, () => B.trackTextCanvas(counted(el('CANVAS', { 'data-vvs-text': '10' }, win)), () => {}));
      let now = 9_000_000;
      for (let i = 0; i < 20; i++) { now += 1000; B.noteTextCanvasFrame(now); } // 20 scans at the same count: one read
      expect(reads).toBeGreaterThan(0);
      expect(reads).toBeLessThanOrEqual(64);
      const w = B.takeTextCanvasWindow();
      expect(w).toMatchObject({ looseAt: 'n:automation-panel:vvs-text' });
      expect(w.looseAt!.length).toBeLessThanOrEqual(40);
      await clear([...few, ...many]);
    });
  });
});

describe('pageResourceSources — the DOM and heap readers main.ts hands the reporter', () => {
  it('counts elements and canvases and rounds the heap to MiB', () => {
    const asked: string[] = [];
    // Seven canvases: five 100×16 text runs, one released (0×0), one whose size can't be read.
    const canvases = [...Array.from({ length: 5 }, () => ({ width: 100, height: 16 })), { width: 0, height: 0 }, {}];
    const doc = { getElementsByTagName: (n: string): ArrayLike<{ width?: unknown; height?: unknown }> => { asked.push(n); return n === 'canvas' ? canvases : { length: n === '*' ? 4321 : 0 }; } };
    const s = pageResourceSources(doc, { memory: { usedJSHeapSize: 300.4 * 1024 * 1024 } });
    expect(asked).toEqual([]); // nothing is read until a beat asks
    expect(s.domNodes!()).toBe(4321);
    expect(s.domCanvases!()).toBe(7);
    expect(s.heapMb!()).toBe(300);
    expect(asked).toEqual(['*', 'canvas']);
    expect(s.canvasPx!()).toBe(8000); // 5 × 100 × 16: one walk of the canvases, at a beat only
    expect(asked).toEqual(['*', 'canvas', 'canvas']);
    expect(pageResourceSources(null, null).canvasPx!()).toBeNull();
  });
  it('reads null where performance.memory is missing (Firefox, Safari) or not a number, and with no document', () => {
    expect(pageResourceSources(null, {}).heapMb!()).toBeNull();
    expect(pageResourceSources(null, null).heapMb!()).toBeNull();
    expect(pageResourceSources(null, { memory: { usedJSHeapSize: 'lots' } }).heapMb!()).toBeNull();
    expect(pageResourceSources(null, { memory: { usedJSHeapSize: -1 } }).heapMb!()).toBeNull();
    expect(pageResourceSources(null, null).domNodes!()).toBeNull();
    expect(pageResourceSources(undefined, null).domCanvases!()).toBeNull();
  });
});

describe('viewRenderCount — offscreen view renders, for the beat', () => {
  it('counts each renderSceneToCanvas that draws, and none while the context is lost', async () => {
    const THREE = await import('three');
    const { renderSceneToCanvas, viewRenderCount } = await import('../packages/renderer/src/ui/CreatureViewRender.js');
    let lost = false;
    const renderer = {
      getContext: () => ({ isContextLost: () => lost }),
      getRenderTarget: () => null, getClearAlpha: () => 1, setClearAlpha: () => {}, setRenderTarget: () => {},
      clear: () => {}, render: () => {}, readRenderTargetPixels: () => {},
    } as unknown as import('three').WebGLRenderer;
    const put: number[] = [];
    const canvas = {
      width: 4, height: 2,
      getContext: () => ({ createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }), putImageData: () => { put.push(1); } }),
    } as unknown as HTMLCanvasElement;
    const before = viewRenderCount();
    for (let i = 0; i < 3; i++) expect(renderSceneToCanvas(renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), canvas)).toBe(true);
    expect(viewRenderCount()).toBe(before + 3);
    expect(put).toHaveLength(3);
    lost = true;
    expect(renderSceneToCanvas(renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), canvas)).toBe(false);
    expect(viewRenderCount()).toBe(before + 3);
  });
});

describe('the bridge — resource_beat', () => {
  const good = {
    outcome: 'resource_beat', era: 'dm', server: 'seedsow', trace: 'feedc0de12345678', build: 'abc1234', eid: 'abcdef012345',
    why: 'interval', beat: 3, pageMs: 2_700_000, sessionMs: 2_650_000, visibleMs: 2_700_000,
    textures: 310, geometries: 1200, programs: 41, sceneObjects: 5200, serverObjects: 140, heapMb: 412,
    domNodes: 2300, domCanvases: 9, canvasPx: 1_234_567, textCanvases: 180, textCanvasPeak: 240, textCanvasesMade: 5000, textCanvasesRetired: 4700, textCanvasesRevived: 12, textCanvasSettledPeak: 200, textCanvasLoose: 3, textCanvasLoosePeak: 5, textCanvasLooseAt: 'n:bare:vvs-text', textCanvasLooseAtPct: 92, textCanvasCollected: 3, textCanvasBurst: 60, textCanvasBurstAt: '#hud-chat:e0x1000004a', textCanvasPeakAt: null, viewCanvases: 6, viewCanvasesMade: 77, viewRenders: 42, pageLagMs: 120_370, glContexts: 1, fxEmitters: 12, fxScripts: 3, fxDetached: 0, fxIdle: 4, fxMostOn: 7, fxMostOnAt: 'server:320001ffx6',
    contextLossCount: 0, landblock: 'a9b4', screen: 'world', hidden: false,
    winMs: 900_000, winFrames: 27_000, winFrameMs: 500_000, winSteps: 3, winStepMs: 40, winNetMsgs: 9000, winNetMs: 21_000, winStreamMs: 300, winPhaseMs: { render: 300_000, routine: 90_000 }, winRoutineMs: { plan: 60_000, scan: 30_000 }, winAgentMs: { watch: 9000 },
  };

  it('keeps a real payload whole and the closed sets match the page\'s', () => {
    expect(sanitizeClientWorld(good)).toEqual(good);
    expect([...BRIDGE_WHYS]).toEqual([...RESOURCE_BEAT_WHYS]);
  });

  it('numbers only, whole and in bounds: anything else is null, and unknown fields are dropped', () => {
    const bad = sanitizeClientWorld({
      ...good, why: 'because', beat: 1_000_001, pageMs: -1, sessionMs: 1.5, visibleMs: 8 * 24 * 3600_000,
      textures: '310', geometries: 10_000_001, programs: NaN, sceneObjects: Infinity, serverObjects: null, heapMb: 1_000_001,
      domNodes: [2300], domCanvases: { n: 9 }, canvasPx: 2_147_483_648, textCanvases: 10_000_001, textCanvasPeak: '240', textCanvasesMade: -1, textCanvasesRetired: 1.5, textCanvasesRevived: 1_000_000_001, textCanvasSettledPeak: 10_000_001, textCanvasLoose: -3, textCanvasLoosePeak: '5', textCanvasLooseAt: 'has space', textCanvasLooseAtPct: '92', textCanvasCollected: -1, textCanvasBurst: 1.5, textCanvasBurstAt: 'Some Player says hi', textCanvasPeakAt: '#' + 'a'.repeat(40), viewCanvases: 10_000_001, viewCanvasesMade: '77', viewRenders: '7', pageLagMs: -5, glContexts: 65, fxEmitters: -1, fxScripts: 0.5, fxDetached: true, fxIdle: -1, fxMostOn: '7', fxMostOnAt: 'Some Player x3',
      contextLossCount: 100_001, landblock: 'A9B4<script>', screen: 'bank', hidden: 'no',
      winMs: -1, winFrames: '3', winFrameMs: 1.5, winSteps: NaN, winStepMs: 8 * 24 * 3600_000, winNetMsgs: 1_000_000_001, winNetMs: [], winStreamMs: true, winPhaseMs: 'render', winRoutineMs: 7, winAgentMs: { watch: 5, bank: 6, task: -1 },
      account: 'someone', name: 'Player Name', ip: '203.0.113.9', gpuName: 'Apple M1', exit: 'logout', contextLosses: [{ atMs: 1 }],
    }) as ClientResourceBeatEvent;
    expect(bad).toEqual({
      outcome: 'resource_beat', era: 'dm', server: 'seedsow', trace: 'feedc0de12345678', build: 'abc1234', eid: 'abcdef012345',
      why: null, beat: null, pageMs: null, sessionMs: null, visibleMs: null,
      textures: null, geometries: null, programs: null, sceneObjects: null, serverObjects: null, heapMb: null,
      domNodes: null, domCanvases: null, canvasPx: null, textCanvases: null, textCanvasPeak: null, textCanvasesMade: null, textCanvasesRetired: null, textCanvasesRevived: null, textCanvasSettledPeak: null, textCanvasLoose: null, textCanvasLoosePeak: null, textCanvasLooseAt: null, textCanvasLooseAtPct: null, textCanvasCollected: null, textCanvasBurst: null, textCanvasBurstAt: null, textCanvasPeakAt: null, viewCanvases: null, viewCanvasesMade: null, viewRenders: null, pageLagMs: null, glContexts: null, fxEmitters: null, fxScripts: null, fxDetached: null, fxIdle: null, fxMostOn: null, fxMostOnAt: null,
      contextLossCount: null, landblock: null, screen: null, hidden: null,
      winMs: null, winFrames: null, winFrameMs: null, winSteps: null, winStepMs: null, winNetMsgs: null, winNetMs: null, winStreamMs: null, winPhaseMs: null, winRoutineMs: null, winAgentMs: { watch: 5 },
    });
  });

  it('a loss entry\'s pageMs: kept when whole and in bounds, null otherwise, absent from an older page\'s entry', () => {
    const entry = { atMs: 1000, restoreMs: 50, hidden: false, screen: 'world', sinceTeleportMs: 10, glContexts: 2 };
    const out = sanitizeClientWorld({ outcome: 'world_left', exit: 'logout', contextLosses: [entry, { ...entry, pageMs: 8_400_000 }, { ...entry, pageMs: '8400000' }, { ...entry, pageMs: -5 }] }) as ClientWorldLeftEvent;
    expect(out.contextLosses).toEqual([entry, { ...entry, pageMs: 8_400_000 }, { ...entry, pageMs: null }, { ...entry, pageMs: null }]);
  });

  it('the route logs one client_world line (nulls left out) and counts it by outcome', async () => {
    const logs: Array<[string, string, Record<string, unknown>]> = [];
    const c = resolveBridgeConfig([], { BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none' });
    c.wsPort = 0;
    const bridge = createBridgeServer(c, { log: (level, event, fields) => { logs.push([level, event, fields ?? {}]); } });
    const port = await bridge.listen();
    try {
      const post = (body: string) => fetch(`http://127.0.0.1:${port}/client-preworld`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body });
      const g = rig('ac1999');
      g.res.heap = null;
      g.r.enteredWorld();
      g.ticks(RESOURCE_BEAT_VISIBLE_MS);
      const beat = g.beats()[0];
      expect((await post(JSON.stringify(beat))).status).toBe(204);
      const line = logs.find((l) => l[1] === 'client_world' && l[2].outcome === 'resource_beat')!;
      expect(line[0]).toBe('info');
      const { ip, ...fields } = line[2];
      expect(ip).toEqual(expect.any(String));
      expect(fields).toEqual(Object.fromEntries(Object.entries(beat).filter(([, v]) => v !== null)));
      expect(Object.keys(fields)).not.toContain('heapMb');
      expect(bridge.metrics.clientPreworld.get('resource_beat')).toBe(1);
      // The same event resent (the outbox's retry) logs once.
      expect((await post(JSON.stringify(beat))).status).toBe(204);
      expect(logs.filter((l) => l[2].outcome === 'resource_beat')).toHaveLength(1);
    } finally {
      await bridge.shutdown();
    }
  });
});
