/**
 * RELEASE.first-minute — the page reports each world entry's first minute
 * (telemetry/WorldReporter.ts → POST /client-preworld → one `client_world`
 * line, services/ws-tcp-bridge/src/clientWorld.ts), and a longer session's
 * end (world_left).
 *
 * Drives the real reporter with a fake clock and frame source the way
 * main.ts does (enteredWorld at gameStarted, frame() per drawn frame, the
 * 1 s tick, the page's leave events), checks every payload against the
 * bridge's sanitizer (a real payload passes whole), and drives the real
 * bridge route. The era / server ids come from the same closures in every
 * era, so the payload's shape is era-independent; each era's id is pinned.
 */
import { describe, it, expect } from 'vitest';
import {
  WorldReporter, classifyGpu, unmaskedRenderer, FIRST_MINUTE_MS, HIST_MAX_MS, MAX_WORLD_EVENTS,
  type WorldEvent, type FirstMinuteEvent, type WorldLeftEvent, type WorldModal, type WorldScreen,
} from '../packages/renderer/src/telemetry/WorldReporter';
import { ErrorReporter } from '../packages/renderer/src/telemetry/ErrorReporter';
import { sanitizeClientWorld, type ClientFirstMinuteEvent, type ClientWorldLeftEvent } from '../services/ws-tcp-bridge/src/clientWorld';
import { resolveBridgeConfig, type BridgeConfig } from '../services/ws-tcp-bridge/src/bridgeUtil';
import { createBridgeServer } from '../services/ws-tcp-bridge/src/server';
import { renderPrometheus } from '../services/ws-tcp-bridge/src/metrics';
import { CLIENT_PREWORLD_MAX_BODY } from '../services/ws-tcp-bridge/src/clientPreworld';
import { liveWebGlContexts, noteWebGlContext, releasedWebGlContext, webGlContextHistory } from '../packages/renderer/src/ui/ContextHealth';
import { probeWebGl2, canCreateWebGl2 } from '../packages/renderer/src/boot/WebGlDiagnosis';

const FIRST_MINUTE_KEYS = [
  'outcome', 'era', 'server', 'trace', 'build', 'exit', 'leftAfterMs', 'resumed', 'startedHidden', 'frames', 'worldFrames',
  'frameMedianMs', 'frameP95Ms', 'frameMaxMs', 'contextLost', 'gpu', 'dpr', 'canvasW', 'canvasH', 'renderScalePct', 'msaaOff', 'drawDistanceSteps', 'worldDrawnMs', 'screen',
  'unresolvedMisses', 'firstMoveMs', 'firstClickMs', 'keys', 'modal', 'modalMs', 'errors',
  'eid', // BUG.telemetry-duplicate-resend — the outbox's event id (verify-telemetry-duplicate-resend.ts)
  // PERF.slow-first-minute-diagnostics (verify-slow-first-minute-diagnostics.ts); the device fields come only after setDevice.
  'frameMeanMs', 'workMedianMs', 'workP95Ms', 'longTaskMs', 'drawCalls', 'triangles', 'landblock', 'gpuName',
  // Its second pass (verify-first-minute-main-thread-cost.ts): where the main thread went; null when unmeasured.
  'phaseMs', 'phaseMsAfterCover', 'phaseMaxMsAfterCover', 'warmPlayCompiles', 'warmPlayUploads', 'netHandlerMs', 'streamHandlerMs', 'longestHandlerMs', 'longestHandlerOp', 'longTaskMaxMs',
  'programs', 'geometries', 'textures', 'programsCreated', 'compileMs', 'sceneObjects', 'serverObjects',
  // BUG.hud-text-blank-font-sheet (verify-acfont-sheet-health.ts): blank font sheets + lost 2D contexts, null without a source.
  'fontSheetBad', 'canvas2dLost',
  // PERF.slow-minute-power-evidence (verify-slow-minute-power-evidence.ts): battery + the CPU probe, null when unknown.
  'charging', 'batteryLevel', 'cpuProbeMs',
  // BUG.dungeon-login-black (verify-bug-dungeon-login-black.ts): the canvas luma sample + the indoor view, null when unknown.
  'lumaMean', 'lumaDarkPct', 'lumaAtMs', 'viewCell', 'viewCellFound', 'cameraCell', 'visibleCells',
  // TELEMETRY.context-restore: whether a lost WebGL context came back (null fields when there was no loss).
  'contextRestored', 'contextLossCount', 'restoreMs', 'lostForMs',
  // BUG.webgl-lost-no-notice (verify-context-lost-notice.ts): the lost-graphics notice showed / its Reload pressed.
  'lostNoticeShown', 'lostNoticeReload',
  // OBS.context-loss-timeline: the session's first eight losses (empty with none).
  'contextLosses',
  // FX.relog-leak (verify-fx-relog-leak.ts): the fx phase's live emitters / scripts / detached holders, null without a source.
  'fxEmitters', 'fxScripts', 'fxDetached',
  // TELEM.first-minute-cover-split (verify-first-minute-main-thread-cost.ts): KHR_parallel_shader_compile, the cover, after-cover counters.
  'parallelCompile', 'coverMs', 'programsAfterCover', 'compileMsAfterCover', 'longTaskMaxAfterCover', 'longTaskMsAfterCover',
  // TELEM.first-minute-after-cover-programs (verify-first-minute-after-cover-programs.ts): which programs, new vs existing content; null without a source.
  'programsAfterCoverKinds', 'programsAfterCoverNewContent', 'programsAfterCoverExisting',
].sort();
const WORLD_LEFT_BASE_KEYS = ['outcome', 'era', 'server', 'trace', 'build', 'exit', 'sessionMs', 'contextLost', 'errors', 'eid'].sort();
// BUG.hidden-tab-session-drop: the page adds hiddenMs / freezes / frozenMs to every world_left (endCause / closeCode
// on a drop only); the bridge keeps them only when sent, so an older page's event keeps the base keys.
// TELEMETRY.freeze-ending-in-close: lastBeatAgoMs and drainWaitMs (verify-freeze-ending-in-close.ts).
// TELEMETRY.context-restore: contextRestored / contextLossCount / restoreMs / lostForMs.
const WORLD_LEFT_KEYS = [
  ...WORLD_LEFT_BASE_KEYS, 'hiddenMs', 'freezes', 'frozenMs', 'lastBeatAgoMs', 'drainWaitMs',
  'contextRestored', 'contextLossCount', 'restoreMs', 'lostForMs', 'lostNoticeShown', 'lostNoticeReload',
  'contextLosses', // OBS.context-loss-timeline
].sort();

interface Rig {
  r: WorldReporter;
  events: WorldEvent[];
  clock: { t: number };
  state: { screen: WorldScreen; modal: WorldModal | null; moving: boolean; misses: number | null; errors: number; hidden: boolean };
}

function rig(era = 'eor', server: string | null = 'coldeve', endpoint: string | null = 'http://x/client-preworld'): Rig {
  const events: WorldEvent[] = [];
  const clock = { t: 1000 };
  const state: Rig['state'] = { screen: 'portal_space', modal: null, moving: false, misses: 3, errors: 2, hidden: false };
  const r = new WorldReporter({
    endpoint, build: 'abc1234', trace: 'feedc0de12345678', era: () => era, server: () => server,
    now: () => clock.t, send: (_u, b) => { const e = JSON.parse(b) as WorldEvent; if (e.outcome !== 'resource_beat') events.push(e); }, // resource beats (a loss sends one) are tests/verify-resource-beat.ts's
  });
  r.setSources({
    screen: () => state.screen, modal: () => state.modal, moving: () => state.moving,
    unresolvedMisses: () => state.misses, errors: () => state.errors,
    canvas: () => ({ width: 1366, height: 768 }), dpr: () => 1.333, hidden: () => state.hidden,
  });
  r.setGpu('integrated');
  return { r, events, clock, state };
}

/** Advance the clock by `ms` in frames of `step` ms; `drawn` says whether the world is visible. */
function run(g: Rig, ms: number, step: number, drawn: boolean): void {
  const end = g.clock.t + ms;
  while (g.clock.t < end) {
    g.clock.t += step;
    g.r.frame(g.clock.t, drawn);
    if (g.clock.t % 1000 < step) g.r.tick();
  }
}

describe('WorldReporter — first_minute', () => {
  it('a player who closes the tab 25 s in: when the world was drawn, frame times, input, the open popup, misses and errors', () => {
    const g = rig();
    g.r.enteredWorld();
    const enteredAt = g.clock.t;
    // Portal space for 4 s (frames run, the world is not drawn); the server's welcome popup opens at 1 s.
    g.state.modal = null;
    run(g, 1000, 16, false);
    g.state.modal = 'popup';
    g.r.tick();
    run(g, 3000, 16, false);
    g.state.screen = 'world';
    run(g, 6000, 16, true);
    // One 400 ms hitch.
    g.clock.t += 400; g.r.frame(g.clock.t, true);
    g.r.worldClick();
    const clickMs = g.clock.t - enteredAt;
    g.r.keyDown(); g.r.keyDown(); g.r.keyDown();
    g.state.moving = true;
    run(g, 100, 16, true);
    g.state.moving = false;
    g.state.errors = 5;
    run(g, 15_000, 33, true);
    expect(g.events).toHaveLength(0);
    g.r.left('closed_tab');
    expect(g.events).toHaveLength(1);
    const ev = g.events[0] as FirstMinuteEvent;
    expect(Object.keys(ev).sort()).toEqual(FIRST_MINUTE_KEYS);
    expect(ev).toMatchObject({
      outcome: 'first_minute', era: 'eor', server: 'coldeve', trace: 'feedc0de12345678', build: 'abc1234',
      exit: 'closed_tab', resumed: false, startedHidden: false, contextLost: false, gpu: 'integrated',
      dpr: 1.25, canvasW: 1300, canvasH: 700, renderScalePct: 100, msaaOff: false, drawDistanceSteps: 0, screen: 'world', unresolvedMisses: 3, keys: 3, modal: 'popup', errors: 3,
      frameMaxMs: 400,
    });
    // More 16 ms frames than 33 ms ones: the median is 16; the 33 ms frames are >5 %, so p95 is 33.
    expect(ev.frameMedianMs).toBe(16);
    expect(ev.frameP95Ms).toBe(33);
    expect(ev.leftAfterMs).toBeGreaterThan(25_000);
    expect(ev.leftAfterMs).toBeLessThan(26_000);
    expect(ev.worldDrawnMs).toBeGreaterThanOrEqual(4000);
    expect(ev.worldDrawnMs).toBeLessThan(4040);
    expect(ev.firstClickMs).toBe(clickMs);
    expect(ev.firstMoveMs).toBeGreaterThan(ev.firstClickMs!);
    expect(ev.frames).toBeGreaterThan(ev.worldFrames);
    expect(ev.modalMs).toBeGreaterThan(24_000);
    // The bridge keeps a real payload whole.
    expect(sanitizeClientWorld(ev)).toEqual(ev);
    // Leaving again (pagehide after beforeunload) sends nothing more.
    g.r.left('closed_tab');
    g.r.hidden();
    expect(g.events).toHaveLength(1);
  });

  it('still in the world at 60 s: exit still_in, leftAfterMs null; the session end later is one world_left', () => {
    const g = rig('ac1999', 'ac1999');
    g.r.enteredWorld();
    g.state.screen = 'world';
    run(g, FIRST_MINUTE_MS - 100, 16, true);
    expect(g.events).toHaveLength(0);
    run(g, 1200, 16, true);
    expect(g.events).toHaveLength(1);
    const ev = g.events[0] as FirstMinuteEvent;
    expect(ev).toMatchObject({ exit: 'still_in', leftAfterMs: null, era: 'ac1999', server: 'ac1999', modal: null, modalMs: null, firstMoveMs: null, firstClickMs: null, keys: 0 });
    expect(ev.worldDrawnMs).toBe(16);
    expect(ev.frameMedianMs).toBe(16);
    expect(sanitizeClientWorld(ev)).toEqual(ev);
    // After the minute frames and keys are no longer counted; the hidden tab is no exit.
    g.r.keyDown();
    g.r.hidden();
    expect(g.events).toHaveLength(1);
    g.clock.t += 600_000;
    g.r.left('logout');
    const left = g.events[1] as WorldLeftEvent;
    expect(Object.keys(left).sort()).toEqual(WORLD_LEFT_KEYS);
    expect(left).toMatchObject({ outcome: 'world_left', exit: 'logout', era: 'ac1999', contextLost: false, errors: 0 });
    expect(left.sessionMs).toBeGreaterThan(660_000);
    expect(sanitizeClientWorld(left)).toEqual(left);
    g.r.left('disconnected');
    expect(g.events).toHaveLength(2);
  });

  it('a hidden tab ends the first minute (exit hidden); a drop after it sends world_left', () => {
    const g = rig('dm', 'seedsow');
    g.r.enteredWorld();
    run(g, 2000, 16, false);
    g.r.hidden();
    const ev = g.events[0] as FirstMinuteEvent;
    expect(ev).toMatchObject({ exit: 'hidden', screen: 'portal_space', worldDrawnMs: null, worldFrames: 0, era: 'dm', server: 'seedsow' });
    g.r.left('disconnected');
    expect(g.events[1]).toMatchObject({ outcome: 'world_left', exit: 'disconnected' });
  });

  it('each world entry is its own session: a resume after a drop says so; a context loss is flagged', () => {
    const g = rig();
    g.r.enteredWorld();
    run(g, 500, 16, true);
    g.r.contextLostNow();
    g.r.left('disconnected');
    expect(g.events[0]).toMatchObject({ exit: 'disconnected', contextLost: true, resumed: false });
    g.r.contextRestoredNow(); // while out of the world: the next entry starts with its graphics
    g.state.hidden = true;
    g.r.enteredWorld(true);
    run(g, 500, 16, true);
    g.r.left('logout');
    expect(g.events[1]).toMatchObject({ outcome: 'first_minute', exit: 'logout', contextLost: false, resumed: true, startedHidden: true });
    expect((g.events[1] as FirstMinuteEvent).frames).toBeLessThan(40);
  });

  it('frame times: long frames land in the overflow bin; tab stalls over 5 s are not frames; nothing before enteredWorld counts', () => {
    const g = rig();
    g.r.frame(10, true);
    g.r.keyDown();
    g.r.worldClick();
    g.r.left('closed_tab');
    expect(g.events).toHaveLength(0);
    g.r.enteredWorld();
    let t = g.clock.t;
    for (let i = 0; i < 10; i++) { t += HIST_MAX_MS + 300; g.r.frame(t, true); }
    t += 9000; g.r.frame(t, true);
    g.clock.t = t;
    g.r.left('closed_tab');
    const ev = g.events[0] as FirstMinuteEvent;
    expect(ev.frameMedianMs).toBe(HIST_MAX_MS);
    expect(ev.frameMaxMs).toBe(HIST_MAX_MS + 300);
    expect(ev.frames).toBe(11);
    expect(ev.keys).toBe(0);
    expect(ev.firstClickMs).toBeNull();
  });

  it('no endpoint sends nothing; a page sends at most MAX_WORLD_EVENTS; throwing sources never throw out', () => {
    const quiet = rig('eor', null, null);
    quiet.r.enteredWorld();
    quiet.r.left('closed_tab');
    expect(quiet.events).toHaveLength(0);
    const g = rig();
    for (let i = 0; i < MAX_WORLD_EVENTS + 5; i++) { g.r.enteredWorld(); g.r.left('logout'); }
    expect(g.events).toHaveLength(MAX_WORLD_EVENTS);
    const bad = rig();
    bad.r.setSources({
      screen: () => { throw new Error('x'); }, modal: () => { throw new Error('x'); }, moving: () => { throw new Error('x'); },
      unresolvedMisses: () => { throw new Error('x'); }, errors: () => { throw new Error('x'); }, canvas: () => { throw new Error('x'); },
      dpr: () => { throw new Error('x'); }, hidden: () => { throw new Error('x'); },
    });
    bad.r.enteredWorld();
    run(bad, 100, 16, true);
    bad.r.left('closed_tab');
    expect(bad.events[0]).toMatchObject({ screen: 'world', modal: null, unresolvedMisses: null, errors: 0, dpr: null, canvasW: null });
  });

  it('install(): pagehide is a closed tab, visibility hidden ends the minute, keys and canvas presses count, a context loss flags', () => {
    const g = rig();
    const handlers = new Map<string, Array<(e?: unknown) => void>>();
    const target = (prefix: string) => ({
      addEventListener: (type: string, fn: (e?: unknown) => void) => {
        const k = `${prefix}:${type}`;
        handlers.set(k, [...(handlers.get(k) ?? []), fn]);
      },
    });
    let interval: (() => void) | null = null;
    const win = { ...target('win'), setInterval: (fn: () => void) => { interval = fn; return 1; } };
    const doc = { ...target('doc'), visibilityState: 'visible' };
    g.r.install(win as never, doc as never, target('canvas') as never);
    const fire = (k: string, e?: unknown) => handlers.get(k)?.forEach((f) => f(e));
    g.r.enteredWorld();
    fire('doc:keydown', { repeat: false });
    fire('doc:keydown', { repeat: true });
    g.clock.t += 2000;
    fire('canvas:pointerdown');
    fire('canvas:webglcontextlost');
    g.state.modal = 'book';
    interval!();
    g.clock.t += 3000;
    fire('win:pagehide');
    expect(g.events[0]).toMatchObject({ exit: 'closed_tab', keys: 1, firstClickMs: 2000, contextLost: true, modal: 'book', modalMs: 3000 });
    // The loss was never restored: lost for the 3 s up to the pagehide.
    expect(g.events[0]).toMatchObject({ contextRestored: false, contextLossCount: 1, restoreMs: null, lostForMs: 3000 });
    fire('canvas:webglcontextrestored');
    g.r.enteredWorld();
    // The canvas's webglcontextrestored after a loss: restored, with the loss → restore time.
    fire('canvas:webglcontextlost');
    g.clock.t += 700;
    fire('canvas:webglcontextrestored');
    doc.visibilityState = 'hidden';
    fire('doc:visibilitychange');
    expect(g.events[1]).toMatchObject({ exit: 'hidden', contextLost: true, contextRestored: true, contextLossCount: 1, restoreMs: 700, lostForMs: null });
  });
});

describe('WorldReporter — TELEMETRY.context-restore (did a lost WebGL context come back?)', () => {
  it('no loss: contextRestored / restoreMs / lostForMs null, count 0; the bridge leaves the nulls out of the line', () => {
    const g = rig();
    g.r.enteredWorld();
    run(g, 2000, 16, true);
    g.r.left('closed_tab');
    expect(g.events[0]).toMatchObject({ contextLost: false, contextRestored: null, contextLossCount: 0, restoreMs: null, lostForMs: null });
    expect(sanitizeClientWorld(g.events[0])).toEqual(g.events[0]);
  });

  it('loss then restore: contextRestored true and restoreMs; the bridge keeps them', () => {
    const g = rig('dm', 'seedsow');
    g.r.enteredWorld();
    g.state.screen = 'world';
    run(g, 4000, 16, true);
    g.r.contextLostNow();
    run(g, 1500, 16, true);
    g.r.contextRestoredNow();
    run(g, 2000, 16, true);
    // A second restore event changes nothing.
    g.r.contextRestoredNow();
    g.r.left('closed_tab');
    const ev = g.events[0] as FirstMinuteEvent;
    expect(ev).toMatchObject({ contextLost: true, contextRestored: true, contextLossCount: 1, lostForMs: null });
    expect(ev.restoreMs).toBeGreaterThanOrEqual(1500);
    expect(ev.restoreMs).toBeLessThan(1520);
    expect(sanitizeClientWorld(ev)).toEqual(ev);
  });

  it('loss with no restore (the 2026-11-18 black screen): contextRestored false, lostForMs > 0 at the report', () => {
    const g = rig('dm', 'seedsow');
    g.r.enteredWorld();
    g.state.screen = 'world';
    run(g, 4000, 16, true);
    g.r.contextLostNow();
    run(g, 20_000, 16, false);
    g.r.left('closed_tab');
    const ev = g.events[0] as FirstMinuteEvent;
    expect(ev).toMatchObject({ contextLost: true, contextRestored: false, contextLossCount: 1, restoreMs: null });
    expect(ev.lostForMs).toBeGreaterThanOrEqual(20_000);
    expect(ev.lostForMs).toBeLessThan(20_100);
    expect(sanitizeClientWorld(ev)).toEqual(ev);
  });

  it('a second loss after a restore: counted, and the latest loss decides; world_left carries the fields; a new session resets them', () => {
    const g = rig();
    g.r.enteredWorld();
    g.r.contextLostNow();
    g.clock.t += 200;
    g.r.contextRestoredNow();
    run(g, FIRST_MINUTE_MS + 1000, 16, true);
    expect(g.events[0]).toMatchObject({ outcome: 'first_minute', exit: 'still_in', contextRestored: true, restoreMs: 200, contextLossCount: 1 });
    g.r.contextLostNow();
    g.clock.t += 90_000;
    g.r.left('logout');
    const left = g.events[1] as WorldLeftEvent;
    expect(left).toMatchObject({ outcome: 'world_left', contextLost: true, contextRestored: false, contextLossCount: 2, restoreMs: null, lostForMs: 90_000 });
    expect(sanitizeClientWorld(left)).toEqual(left);
    // A restore before any loss, or outside a session, does nothing.
    g.r.contextRestoredNow();
    g.r.enteredWorld();
    g.r.contextRestoredNow();
    g.r.left('logout');
    expect(g.events[2]).toMatchObject({ contextLost: false, contextRestored: null, contextLossCount: 0, restoreMs: null, lostForMs: null });
  });

  it('the bridge bounds the fields and keeps them only when sent (an older page sends none)', () => {
    const old = sanitizeClientWorld({ outcome: 'world_left', exit: 'logout', sessionMs: 90_000, contextLost: true, errors: 1 })!;
    expect(Object.keys(old)).not.toContain('contextRestored');
    expect(Object.keys(old)).not.toContain('lostForMs');
    const bad = sanitizeClientWorld({ outcome: 'first_minute', contextRestored: 'yes', contextLossCount: -1, restoreMs: 1.5, lostForMs: 1e12 })!;
    expect(bad).toMatchObject({ contextRestored: null, contextLossCount: null, restoreMs: null, lostForMs: null });
  });
});

describe('WorldReporter — OBS.context-loss-timeline (when each loss came, and in what state)', () => {
  it('each loss records its time, restore, hidden, screen, ms since the last teleport edge and our live contexts', () => {
    const g = rig();
    let gl = 1;
    g.r.setSources({ glContexts: () => gl });
    g.r.enteredWorld();
    const enterAt = g.clock.t;
    g.state.screen = 'world';
    run(g, FIRST_MINUTE_MS + 1000, 16, true);
    // A portal: the tunnel starts (its own context: 2 live), and the loss lands 2 min after it ends.
    g.r.teleportEdge();
    g.state.screen = 'portal_space'; gl = 2;
    g.clock.t += 3000;
    g.r.teleportEdge();
    g.state.screen = 'world'; gl = 1;
    g.clock.t += 120_000;
    const loss1 = g.clock.t;
    g.r.contextLostNow();
    g.clock.t += 5740;
    g.r.contextRestoredNow();
    // A second loss while hidden, never restored.
    g.clock.t += 60_000;
    g.state.hidden = true;
    const loss2 = g.clock.t;
    g.r.contextLostNow();
    g.clock.t += 1000;
    g.r.left('logout');
    const left = g.events.find((e) => e.outcome === 'world_left') as WorldLeftEvent;
    expect(left.contextLossCount).toBe(2);
    expect(left.contextLosses).toEqual([
      expect.objectContaining({ atMs: loss1 - enterAt, restoreMs: 5740, hidden: false, screen: 'world', sinceTeleportMs: 120_000, glContexts: 1, pageMs: loss1 }),
      expect.objectContaining({ atMs: loss2 - enterAt, restoreMs: null, hidden: true, screen: 'world', sinceTeleportMs: 185_740, glContexts: 1, pageMs: loss2 }),
    ]);
    expect(sanitizeClientWorld(left)).toEqual(left);
    // The first_minute went out at 60 s, before any loss: an empty list.
    expect((g.events[0] as FirstMinuteEvent).contextLosses).toEqual([]);
  });

  it('keeps the first eight of the 18-loss session; the count stays whole; a new session starts empty', () => {
    const g = rig();
    g.r.enteredWorld();
    run(g, FIRST_MINUTE_MS + 1000, 16, true);
    for (let i = 0; i < 18; i++) {
      g.clock.t += 60_000;
      g.r.contextLostNow();
      g.clock.t += 5000;
      g.r.contextRestoredNow();
    }
    g.r.left('logout');
    const left = g.events[g.events.length - 1] as WorldLeftEvent;
    expect(left.contextLossCount).toBe(18);
    expect(left.contextLosses).toHaveLength(8);
    expect(left.contextLosses.every((e) => e.restoreMs === 5000)).toBe(true);
    // No teleport on this page, no glContexts source: null.
    expect(left.contextLosses[0]).toMatchObject({ sinceTeleportMs: null, glContexts: null });
    expect(sanitizeClientWorld(left)).toEqual(left);
    g.r.enteredWorld();
    g.r.left('logout');
    expect((g.events[g.events.length - 1] as FirstMinuteEvent).contextLosses).toEqual([]);
  });

  // OBS.context-loss-reentry — prod 2026-12-21/22: two losses on a page's 2nd / 3rd world entry, 6-7 s after a
  // teleport edge. These fields say which entry, how long after the logout and the tunnel's teardown, whether the
  // whole GPU process went (2D canvases lost with it) and what the renderer was handed in the seconds before.
  it('a loss on a later entry says which entry, ms since the logout and the tunnel teardown, and the upload burst before it', () => {
    const g = rig();
    const info = { programs: 40, geometries: 900, textures: 300 };
    let c2d = 0;
    let released: number | null = null;
    let made = 1;
    g.r.setSources({
      glContexts: () => 1,
      glHistory: () => ({ made, sinceReleaseMs: released === null ? null : g.clock.t - released }),
      rendererState: () => ({ ...info }),
      uiCanvasHealth: () => ({ fontSheetBad: 0, canvas2dLost: c2d }),
    });
    // First entry: a tunnel, then a quiet minute and a logout.
    g.r.teleportEdge(true); made++;
    g.r.enteredWorld();
    run(g, 5000, 16, false);
    released = g.clock.t;
    g.r.teleportEdge(false);
    run(g, 20_000, 16, true);
    g.r.left('logout');
    const leftAt = g.clock.t;
    // Second entry 5 s later: tunnel up, torn down 5.8 s in, finished 1 s after; the world streams in.
    g.clock.t += 5000;
    g.r.teleportEdge(true); made++;
    g.r.enteredWorld();
    run(g, 5800, 16, false);
    released = g.clock.t;
    run(g, 1000, 16, true);
    g.r.teleportEdge(false);
    run(g, 4000, 16, true);
    // A burst in the last two seconds: 12 programs, 400 geometries, 90 textures.
    run(g, 1000, 16, true);
    info.programs += 12; info.geometries += 400; info.textures += 90;
    g.r.setSources({ warmAtLoss: () => ({ phase: 'uploading', sinceStartMs: 412.4 }) });
    g.clock.t += 1200;
    const lossAt = g.clock.t;
    g.r.contextLostNow();
    g.clock.t += 1017;
    g.r.contextRestoredNow();
    g.r.left('closed_tab');
    const ev = g.events[g.events.length - 1] as FirstMinuteEvent;
    expect(ev.contextLosses).toHaveLength(1);
    const e = ev.contextLosses[0];
    expect(e).toMatchObject({
      entry: 2, sinceLeftMs: lossAt - leftAt, tp: false, tunnelMs: lossAt - released, glMade: 3,
      c2dLost: 0, progNew: 12, geoNew: 400, texNew: 90, restoreMs: 1017,
      warm: 'uploading', warmMs: 412,
    });
    expect(e.sinceTeleportMs).toBeLessThan(e.tunnelMs!);
    expect(sanitizeClientWorld(ev)).toEqual(ev);
  });

  it('2D canvases lost around the loss are counted (the GPU process went): just before it, and up to its restore', () => {
    const g = rig();
    let c2d = 4; // older losses on this page: not this loss's
    g.r.setSources({ uiCanvasHealth: () => ({ fontSheetBad: 0, canvas2dLost: c2d }) });
    g.r.enteredWorld();
    run(g, FIRST_MINUTE_MS + 3000, 16, true);
    g.r.tick();
    c2d += 30; // the reset's 2D events that fire ahead of the WebGL one
    g.clock.t += 200;
    g.r.contextLostNow();
    c2d += 50; // and after it
    g.clock.t += 900;
    g.r.contextRestoredNow();
    c2d += 7; // a later, separate loss: not counted
    g.clock.t += 60_000;
    g.r.tick();
    // A second loss of only the WebGL context.
    g.r.contextLostNow();
    g.clock.t += 5000;
    g.r.tick();
    g.r.left('logout');
    const left = g.events[g.events.length - 1] as WorldLeftEvent;
    expect(left.contextLosses.map((e) => e.c2dLost)).toEqual([80, 0]);
    // First entry of the page, no teleport edge with a direction, no history source, no renderer source.
    expect(left.contextLosses[0]).toMatchObject({ entry: 1, sinceLeftMs: null, tp: null, tunnelMs: null, glMade: null, progNew: null, geoNew: null, texNew: null, warm: null, warmMs: null });
    expect(sanitizeClientWorld(left)).toEqual(left);
  });

  it('a loss in the session\'s first two seconds has no growth window; a count that fell reads 0', () => {
    const g = rig();
    const info = { programs: 40, geometries: 900, textures: 300 };
    g.r.setSources({ rendererState: () => ({ ...info }) });
    g.r.enteredWorld();
    run(g, 1500, 16, true);
    g.r.contextLostNow();
    run(g, 4000, 16, true);
    info.geometries -= 500; info.programs += 3;
    g.r.contextLostNow();
    g.r.left('closed_tab');
    const ev = g.events[g.events.length - 1] as FirstMinuteEvent;
    expect(ev.contextLosses[0]).toMatchObject({ progNew: null, geoNew: null, texNew: null, c2dLost: null });
    expect(ev.contextLosses[1]).toMatchObject({ progNew: 3, geoNew: 0, texNew: 0 });
  });

  it('the bridge bounds the re-entry fields and leaves them out for a page that did not send them', () => {
    const base = { atMs: 5, restoreMs: 1, hidden: false, screen: 'world', sinceTeleportMs: 1, glContexts: 1 };
    const ev = sanitizeClientWorld({
      outcome: 'world_left', exit: 'logout',
      contextLosses: [
        { ...base, entry: 3, sinceLeftMs: 5000, tp: false, tunnelMs: 7200, glMade: 9, c2dLost: 0, progNew: 12, geoNew: 400, texNew: 90, warm: 'sweeping', warmMs: 900 },
        { ...base, entry: -1, sinceLeftMs: 1.5, tp: 'yes', tunnelMs: 1e15, glMade: '9', c2dLost: -2, progNew: 1e9, geoNew: null, texNew: {}, warm: 'boom', warmMs: -1 },
        base,
      ],
    }) as ClientWorldLeftEvent;
    expect(ev.contextLosses![0]).toEqual({ ...base, entry: 3, sinceLeftMs: 5000, tp: false, tunnelMs: 7200, glMade: 9, c2dLost: 0, progNew: 12, geoNew: 400, texNew: 90, warm: 'sweeping', warmMs: 900 });
    expect(ev.contextLosses![1]).toEqual({ ...base, entry: null, sinceLeftMs: null, tp: null, tunnelMs: null, glMade: null, c2dLost: null, progNew: null, geoNew: null, texNew: null, warm: null, warmMs: null });
    expect(ev.contextLosses![2]).toEqual(base);
  });

  it('a sent event never changes when a restore lands after it', () => {
    const g = rig();
    g.r.enteredWorld();
    g.r.contextLostNow();
    run(g, FIRST_MINUTE_MS + 1000, 16, false);
    const ev = g.events[0] as FirstMinuteEvent;
    expect(ev.contextLosses).toEqual([expect.objectContaining({ atMs: 0, restoreMs: null, screen: 'portal_space' })]);
    g.r.contextRestoredNow();
    expect(ev.contextLosses[0].restoreMs).toBeNull();
  });

  it('the bridge bounds the list: at most 8, malformed entries skipped, fields nulled, absent when not sent', () => {
    const entry = { atMs: 1000, restoreMs: 50, hidden: false, screen: 'world', sinceTeleportMs: 10, glContexts: 2 };
    const many = sanitizeClientWorld({ outcome: 'world_left', exit: 'logout', contextLosses: Array.from({ length: 20 }, () => entry) }) as ClientWorldLeftEvent;
    expect(many.contextLosses).toHaveLength(8);
    const bad = sanitizeClientWorld({
      outcome: 'first_minute',
      contextLosses: [null, 'x', [], { atMs: -1 }, { atMs: 1.5 },
        { atMs: 5, restoreMs: 1e12, hidden: 'no', screen: '<script>', sinceTeleportMs: -3, glContexts: 999, extra: 'name' }],
    }) as ClientFirstMinuteEvent;
    expect(bad.contextLosses).toEqual([{ atMs: 5, restoreMs: null, hidden: null, screen: null, sinceTeleportMs: null, glContexts: null }]);
    expect((sanitizeClientWorld({ outcome: 'world_left', contextLosses: 'lots' }) as ClientWorldLeftEvent).contextLosses).toBeNull();
    expect(Object.keys(sanitizeClientWorld({ outcome: 'world_left', exit: 'logout' })!)).not.toContain('contextLosses');
  });

  it('a first_minute at its largest with eight full losses still fits the route body limit', () => {
    const g = rig();
    g.r.setSources({ glContexts: () => 64 });
    g.r.setGpu('integrated', 'x'.repeat(96));
    g.r.teleportEdge();
    g.r.enteredWorld();
    for (let i = 0; i < 8; i++) {
      g.state.screen = 'portal_space';
      g.clock.t += 7000;
      g.r.contextLostNow();
      g.clock.t += 999_999;
      g.r.contextRestoredNow();
    }
    g.r.left('logout');
    const ev = g.events[0] as FirstMinuteEvent;
    expect(ev.contextLosses).toHaveLength(8);
    const largest = {
      ...ev, longestHandlerOp: 'x'.repeat(24), programsAfterCoverKinds: Array.from({ length: 12 }, () => `${'x'.repeat(48)}×9999999`),
      phaseMs: Object.fromEntries(['nav', 'tags', 'agent', 'routine', 'ub', 'mag', 'physics', 'sweep', 'anim', 'sync'].map((p) => [p, 4999.9])),
    };
    expect(JSON.stringify(largest).length).toBeLessThan(CLIENT_PREWORLD_MAX_BODY);
  });
});

describe('ContextHealth — our live WebGL context count (the 16-context cap)', () => {
  it('a capability probe counts its context only until it releases it; one with no WEBGL_lose_context stays counted', () => {
    const base = liveWebGlContexts();
    const ctx = (lose: boolean) => {
      const c = { getExtension: (n: string) => (n === 'WEBGL_lose_context' && lose ? { loseContext: () => {} } : null), getParameter: () => null };
      return { getContext: (kind: string) => (kind === '2d' ? {} : c), addEventListener: () => {} };
    };
    expect(probeWebGl2(() => ctx(true)).webgl2).toBe(true);
    expect(liveWebGlContexts()).toBe(base);
    expect(canCreateWebGl2(() => ctx(true))).toBe(true);
    expect(liveWebGlContexts()).toBe(base);
    expect(canCreateWebGl2(() => ctx(false))).toBe(true);
    expect(liveWebGlContexts()).toBe(base + 1);
  });

  it('note / release by key; a second note of the same canvas counts once', () => {
    const base = liveWebGlContexts();
    const a = {}; const b = {};
    noteWebGlContext(a); noteWebGlContext(a); noteWebGlContext(b);
    expect(liveWebGlContexts()).toBe(base + 2);
    releasedWebGlContext(a);
    releasedWebGlContext(a);
    expect(liveWebGlContexts()).toBe(base + 1);
    releasedWebGlContext(b);
    expect(liveWebGlContexts()).toBe(base);
  });

  it('OBS.context-loss-reentry: the history counts each context made once and times the last real release', () => {
    const made = webGlContextHistory(0).made;
    const game = {}; const tunnel1 = {}; const tunnel2 = {};
    noteWebGlContext(game); noteWebGlContext(game);
    noteWebGlContext(tunnel1);
    expect(webGlContextHistory(0).made).toBe(made + 2);
    releasedWebGlContext(tunnel1, 5000);
    expect(webGlContextHistory(12_200).sinceReleaseMs).toBe(7200);
    // A release of a context not held (a second dispose) does not move the time.
    releasedWebGlContext(tunnel1, 9000);
    expect(webGlContextHistory(12_200).sinceReleaseMs).toBe(7200);
    noteWebGlContext(tunnel2);
    releasedWebGlContext(tunnel2, 12_000);
    expect(webGlContextHistory(12_200)).toEqual({ made: made + 3, sinceReleaseMs: 200 });
    releasedWebGlContext(game, 12_000);
  });
});

describe('the error count comes from ErrorReporter.reportCount', () => {
  it('counts every report, repeats and unsent ones included', () => {
    const er = new ErrorReporter({ endpoint: null, build: 'b', screen: () => 'world', send: () => {} });
    er.report('error', 'a');
    er.report('error', 'a');
    er.report('unhandledrejection', 'b');
    expect(er.reportCount).toBe(3);
  });
});

describe('classifyGpu — only the class leaves the page', () => {
  it.each([
    ['ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)', 'discrete'],
    ['ANGLE (AMD, AMD Radeon RX 6700 XT Direct3D11 vs_5_0 ps_5_0, D3D11)', 'discrete'],
    ['ANGLE (Intel, Intel(R) Arc(TM) A770 Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', 'discrete'],
    ['ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)', 'integrated'],
    ['ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', 'integrated'],
    ['ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', 'integrated'],
    ['ANGLE (AMD, Radeon(TM) Vega 8 Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', 'integrated'],
    ['ANGLE (Apple, ANGLE Metal Renderer: Apple M2 Pro, Unspecified Version)', 'integrated'],
    ['Apple GPU', 'integrated'],
    ['Mali-G78', 'integrated'],
    ['Adreno (TM) 650', 'integrated'],
    ['ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)', 'software'],
    ['llvmpipe (LLVM 15.0.7, 256 bits)', 'software'],
    ['ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)', 'software'],
    ['WebKit WebGL', 'unknown'],
    ['', 'unknown'],
  ] as const)('%s → %s', (s, cls) => {
    expect(classifyGpu(s)).toBe(cls);
  });

  it('unmaskedRenderer reads WEBGL_debug_renderer_info, null when hidden or throwing', () => {
    expect(unmaskedRenderer({ getExtension: () => ({ UNMASKED_RENDERER_WEBGL: 0x9246 }), getParameter: (p) => (p === 0x9246 ? 'Apple M1' : p === 0x1f01 ? 'WebKit WebGL' : null) })).toBe('Apple M1');
    // COMPAT.telemetry-browser-unknowns — no extension: the plain RENDERER when it names a GPU
    // (Firefox's sanitized string), never the masked browser name (Safari 'WebKit WebGL', 'Mozilla').
    expect(unmaskedRenderer({ getExtension: () => null, getParameter: (p) => (p === 0x1f01 ? 'WebKit WebGL' : null) })).toBeNull();
    expect(unmaskedRenderer({ getExtension: () => null, getParameter: (p) => (p === 0x1f01 ? 'Mozilla' : null) })).toBeNull();
    expect(unmaskedRenderer({ getExtension: () => null, getParameter: (p) => (p === 0x1f01 ? 'Radeon R9 200 Series, or similar' : null) })).toBe('Radeon R9 200 Series, or similar');
    expect(unmaskedRenderer({ getExtension: () => ({ UNMASKED_RENDERER_WEBGL: 0x9246 }), getParameter: (p) => (p === 0x9246 ? '' : p === 0x1f01 ? 'Apple GPU' : null) })).toBe('Apple GPU');
    expect(unmaskedRenderer({ getExtension: () => { throw new Error('lost'); }, getParameter: () => 'WebKit WebGL' })).toBeNull();
    // Firefox: RENDERER names the GPU, so the deprecated extension is never requested (its console warning).
    let asked = 0;
    expect(unmaskedRenderer({ getExtension: () => { asked++; return null; }, getParameter: (p) => (p === 0x1f01 ? 'Apple M1, or similar' : null) })).toBe('Apple M1, or similar');
    expect(asked).toBe(0);
    expect(unmaskedRenderer(null)).toBeNull();
  });
});

describe('sanitizeClientWorld', () => {
  const real = (): FirstMinuteEvent => {
    const g = rig();
    g.r.enteredWorld();
    run(g, 2000, 16, true);
    g.r.left('closed_tab');
    return g.events[0] as FirstMinuteEvent;
  };

  it('drops unknown fields, free text and out-of-bounds values', () => {
    const ev = sanitizeClientWorld({
      ...real(), name: 'Bob the Great', gpuString: 'NVIDIA GeForce RTX 4090', chat: 'hi there',
      exit: 'rage_quit', gpu: 'NVIDIA GeForce', screen: 'my-house', modal: 'Bob', dpr: 1.3, canvasW: 1366, keys: -1,
      frames: 1e9, frameMedianMs: 3.5, contextLost: 'yes', era: 'eor; drop', trace: 'NOTHEX!',
    })!;
    expect(JSON.stringify(ev)).not.toMatch(/bob|geforce|hi there|rage|house/i);
    expect(Object.keys(ev)).not.toContain('name');
    expect(ev).toMatchObject({
      outcome: 'first_minute', exit: null, gpu: null, screen: null, modal: null, dpr: null, canvasW: null, keys: null,
      frames: null, frameMedianMs: null, contextLost: null, era: null, trace: null,
    });
    expect(sanitizeClientWorld({ outcome: 'nope' })).toBeNull();
    expect(sanitizeClientWorld(null)).toBeNull();
    expect(sanitizeClientWorld([])).toBeNull();
  });

  it("world_left keeps only a real session end and its own fields", () => {
    expect(sanitizeClientWorld({ outcome: 'world_left', exit: 'still_in', sessionMs: 5 })).toMatchObject({ exit: null, sessionMs: 5 });
    expect((sanitizeClientWorld({ outcome: 'world_left', exit: 'hidden' }) as ClientWorldLeftEvent).exit).toBeNull();
    const left = sanitizeClientWorld({ outcome: 'world_left', exit: 'logout', sessionMs: 90_000, keys: 5, frames: 10, gpu: 'discrete', eid: 'abcdef012345' })!;
    expect(left).toMatchObject({ exit: 'logout', sessionMs: 90_000 });
    expect(Object.keys(left).sort()).toEqual(WORLD_LEFT_BASE_KEYS);
  });
});

describe('POST /client-preworld with a world event', () => {
  function baseConfig(): BridgeConfig {
    const c = resolveBridgeConfig([], { BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none' });
    c.wsPort = 0;
    return c;
  }

  it('logs one client_world line (nulls left out), counts it by outcome, refuses junk', async () => {
    const logs: Array<[string, string, Record<string, unknown>]> = [];
    const bridge = createBridgeServer(baseConfig(), { log: (level, event, fields) => { logs.push([level, event, fields ?? {}]); } });
    const port = await bridge.listen();
    try {
      const post = (body: string) => fetch(`http://127.0.0.1:${port}/client-preworld`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body });
      const g = rig();
      g.r.enteredWorld();
      g.state.screen = 'world';
      run(g, 3000, 16, true);
      g.r.left('closed_tab');
      const body = JSON.stringify(g.events[0]);
      expect(body.length).toBeLessThan(CLIENT_PREWORLD_MAX_BODY);
      expect((await post(body)).status).toBe(204);
      const line = logs.find(l => l[1] === 'client_world')!;
      expect(line[0]).toBe('info');
      const { ip, ...fields } = line[2];
      expect(ip).toEqual(expect.any(String));
      expect(fields).toEqual(Object.fromEntries(Object.entries(g.events[0]).filter(([, v]) => v !== null)));
      expect(fields).toMatchObject({ outcome: 'first_minute', exit: 'closed_tab', screen: 'world', trace: 'feedc0de12345678' });
      expect(logs.some(l => l[1] === 'client_preworld')).toBe(false);
      expect(bridge.metrics.clientPreworld.get('first_minute')).toBe(1);
      expect(renderPrometheus(bridge.metrics, { mode: 'pinned', era: null, sessions: 0, perServer: [], serversList: null, uptimeSeconds: 0, draining: false }))
        .toContain('acbridge_client_preworld_total{outcome="first_minute"} 1');
      expect((await post(JSON.stringify({ outcome: 'world_left', exit: 'logout', sessionMs: 120_000 }))).status).toBe(204);
      expect(logs.filter(l => l[1] === 'client_world')[1][2]).toMatchObject({ outcome: 'world_left', exit: 'logout', sessionMs: 120_000 });
      // A pre-world event still logs client_preworld.
      expect((await post(JSON.stringify({ outcome: 'enter_ok', era: 'eor' }))).status).toBe(204);
      expect(logs.some(l => l[1] === 'client_preworld')).toBe(true);
    } finally {
      await bridge.shutdown();
    }
  });
});
