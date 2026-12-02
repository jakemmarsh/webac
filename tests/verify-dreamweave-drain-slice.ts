/**
 * DreamWeave perf (release-frame split, candidate 1): GatedEventQueue's
 * optional slicer and dreamweave/perf/DrainSlice, the budgeted backlog drain
 * after a gate release (`?drainslice=`, off by default).
 *
 * (a) No slicer: the queue's dispatch log equals a golden list captured from
 *     origin/main's (f2ca99e) GatedEventQueue on the same scenario.
 * (b) The release task dispatches only the gating event (then afterRelease);
 *     the backlog starts on the next frame.
 * (c) FIFO across slices, at least one event per slice, the budget honoured.
 * (d) Pushes mid-backlog queue behind it; lifecycle events pass through; a
 *     `disconnected` clears the backlog and cancels its slice.
 * (e) A backlog event that gates starts a hold (isHolding, not isDraining);
 *     its release dispatches it alone and slicing resumes.
 * (f) Past the deadline the rest dispatches in one go and backlog mode ends.
 * (g) A throwing dispatch is reported and slicing goes on.
 * (h) With no animation frames (a hidden tab) the fallback timer advances.
 * (i) End to end with a real HudFirstBuild: the login dispatches alone one
 *     frame after the last HUD step; 38 creates follow over many frames.
 * (j) The switch parser and the HUD-first default rule; `__ac.drain` shapes,
 *     including a dropped backlog (endedAt null) and an empty one.
 * (k) A push re-entrant to the gating dispatch queues (never drains inline).
 *
 * Every queue here carries main.ts's four hooks (gateFor, passThrough,
 * beforeRelease, afterRelease calling a real HudFirstBuild.endHold).
 * Pure fakes: no DOM, no dats, no renderer.
 */
import { describe, it, expect } from 'vitest';
import { GatedEventQueue, type GatedEventQueueOptions } from '../packages/renderer/src/dat/streaming/PortalSpaceGate.js';
import { GameplayUiShow } from '../packages/renderer/src/session/GameplayUiShow.js';
import { HudFirstBuild, hudFirstOn, hudFirstDreamWeaveDefault } from '../packages/renderer/src/dreamweave/ui/HudFirstBuild.js';
import {
  createDrainSlicer, drainDebugReadings, DRAIN_DEADLINE_MS, DRAIN_FRAME_FALLBACK_MS, DRAIN_SLICE_BUDGET_MS,
} from '../packages/renderer/src/dreamweave/perf/DrainSlice.js';
import { perfSwitchOn, DRAIN_SLICE_DREAMWEAVE_DEFAULT } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';

interface Ev { type: string; id: string }
const LOGIN: Ev = { type: 'objectCreate', id: 'player' };
const LIFECYCLE = new Set(['connected', 'disconnected', 'error', 'serverTimeout', 'loginRetry']);

/** A manual clock: animation frames run only on frame(); timers on advance(). */
class FakeScheduler {
  t = 0;
  frames: Array<{ cb: () => void; live: boolean }> = [];
  timers: Array<{ at: number; cb: () => void; live: boolean }> = [];
  /** requestAnimationFrame is paused (a hidden tab). */
  hidden = false;
  now = (): number => this.t;
  requestFrame = (cb: () => void): (() => void) => {
    const f = { cb, live: true };
    this.frames.push(f);
    return () => { f.live = false; };
  };
  setTimer = (cb: () => void, ms: number): (() => void) => {
    const tm = { at: this.t + ms, cb, live: true };
    this.timers.push(tm);
    return () => { tm.live = false; };
  };
  /** Run one animation frame (the callbacks queued before it). */
  frame(ms = 16): void {
    this.t += ms;
    if (this.hidden) return;
    const due = this.frames;
    this.frames = [];
    for (const f of due) if (f.live) { f.live = false; f.cb(); }
  }
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const next = this.timers.filter((x) => x.live && x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.t = Math.max(this.t, next.at);
      next.live = false;
      next.cb();
    }
    this.t = Math.max(this.t, end);
  }
  get pendingFrames(): number { return this.frames.filter((f) => f.live).length; }
  get pendingTimers(): number { return this.timers.filter((x) => x.live).length; }
}

const settle = () => new Promise((r) => setTimeout(r, 0));

/** Run `fn` with the process's unhandledRejection listeners swapped for a recorder (restored after). */
async function captureUnhandledRejections(fn: () => Promise<void>): Promise<unknown[]> {
  const caught: unknown[] = [];
  const saved = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  const record = (reason: unknown): void => { caught.push(reason); };
  process.on('unhandledRejection', record);
  try {
    await fn();
    await settle();
    await settle();
  } finally {
    process.removeListener('unhandledRejection', record);
    for (const l of saved) process.on('unhandledRejection', l);
  }
  return caught;
}
function deferred() { let resolve!: () => void; const p = new Promise<void>((r) => { resolve = r; }); return { p, resolve }; }

// ---------------------------------------------------------------------------------------------------------------
// (a) The golden scenario. Its expected log was captured by running this exact function against origin/main's
// (f2ca99e) GatedEventQueue, before the slicer existed. Never regenerate it from the current code.
// ---------------------------------------------------------------------------------------------------------------
async function goldenScenario(extra: Partial<GatedEventQueueOptions<Ev>> = {}): Promise<string[]> {
  const log: string[] = [];
  const gates = new Map<string, Promise<void>>();
  let before: Promise<void> | null = null;
  const q = new GatedEventQueue<Ev>({
    dispatch: (e) => { log.push(`dispatch ${e.id}`); if (e.id === 'THROW') throw new Error('handler'); },
    passThrough: (e) => { const p = e.type === 'lifecycle'; if (p) log.push(`pass ${e.id}`); return p; },
    gateFor: (e) => { log.push(`gate? ${e.id}`); if (e.id === 'GTHROW') throw new Error('gate'); return gates.get(e.id) ?? null; },
    beforeRelease: (queued) => { log.push(`before [${queued().map((e) => e.id).join(',')}]`); const b = before; before = null; return b; },
    afterRelease: () => { log.push('after'); },
    ...extra,
  });
  const ev = (id: string, type = 'message'): Ev => ({ type, id });
  const state = (tag: string) => log.push(`${tag} holding=${q.isHolding} queued=${q.queuedCount} holds=${q.holds}`);
  q.push(ev('A'));
  const d1 = deferred(); gates.set('G1', d1.p);
  q.push(ev('G1', 'objectCreate'));
  q.push(ev('B')); q.push(ev('C')); q.push(ev('LIFE', 'lifecycle'));
  state('s1');
  d1.resolve(); await settle();
  state('s2');
  q.push(ev('D'));
  const d2 = deferred(); gates.set('G2', d2.p);
  q.push(ev('G2')); q.push(ev('E'));
  q.clear();
  state('s3');
  d2.resolve(); await settle();
  q.push(ev('F'));
  const d3 = deferred(); gates.set('G3', d3.p);
  const d4 = deferred(); before = d4.p;
  q.push(ev('G3')); q.push(ev('H'));
  d3.resolve(); await settle();
  q.push(ev('I'));
  state('s4');
  d4.resolve(); await settle();
  state('s5');
  try { q.push(ev('THROW')); } catch { log.push('caught'); }
  q.push(ev('J'));
  q.push(ev('GTHROW'));
  state('s6');
  return log;
}

const GOLDEN_ORIGIN_MAIN = [
  'gate? A', 'dispatch A', 'gate? G1', 'pass LIFE', 'dispatch LIFE', 's1 holding=true queued=3 holds=1',
  'before [B,C]', 'dispatch G1', 'after', 'gate? B', 'dispatch B', 'gate? C', 'dispatch C',
  's2 holding=false queued=0 holds=1', 'gate? D', 'dispatch D', 'gate? G2', 'after',
  's3 holding=false queued=0 holds=2', 'gate? F', 'dispatch F', 'gate? G3', 'before [H]',
  's4 holding=true queued=3 holds=3', 'dispatch G3', 'after', 'gate? H', 'dispatch H', 'gate? I', 'dispatch I',
  's5 holding=false queued=0 holds=3', 'gate? THROW', 'dispatch THROW', 'caught', 'gate? J', 'dispatch J',
  'gate? GTHROW', 'dispatch GTHROW', 's6 holding=false queued=0 holds=3',
];

// ---------------------------------------------------------------------------------------------------------------
// The main.ts-shaped harness: a real GatedEventQueue with the slicer, a real HudFirstBuild, main.ts's four hooks.
// ---------------------------------------------------------------------------------------------------------------
interface HarnessOpts {
  /** Clock ms a dispatch costs (the handler's synchronous work). */
  cost?: (e: Ev) => number;
  /** Extra holds for backlog events (main.ts: the streaming gate), by event id. */
  gates?: Map<string, Promise<unknown>>;
  /** HUD build steps (each costs stepMs). */
  hudSteps?: number;
  stepMs?: number;
  /** Runs inside a dispatch, after it is logged (re-entrant pushes). */
  during?: (e: Ev, q: GatedEventQueue<Ev>) => void;
}

function harness(o: HarnessOpts = {}) {
  const sched = new FakeScheduler();
  const log: string[] = [];
  /** gateFor evaluations and dispatches, interleaved, by event id. */
  const trace: string[] = [];
  const errors: unknown[] = [];
  let gameStarted = false;
  let tunnelOpenedByGate = false;
  const hudSteps = o.hudSteps ?? 1;
  const stepMs = o.stepMs ?? 10;
  const gameplayUi = new GameplayUiShow(function* () {
    for (let i = 0; i < hudSteps; i++) { sched.t += stepMs; log.push(`hud step ${i + 1}`); if (i < hudSteps - 1) yield; }
  });
  // eslint-disable-next-line prefer-const
  let q: GatedEventQueue<Ev>;
  const hud = new HudFirstBuild<Ev>({
    on: () => true,
    isLoginArrival: (e) => e === LOGIN,
    isShown: () => gameplayUi.isShown,
    stillWanted: () => q.isHolding,
    session: () => gameplayUi.sessionId,
    openTunnel: () => { if (!tunnelOpenedByGate) { log.push('tunnel'); tunnelOpenedByGate = true; } },
    build: () => gameplayUi.enterSteps(),
    now: sched.now, requestFrame: sched.requestFrame, setTimer: sched.setTimer, log: () => {}, warn: () => {},
  });
  const slicer = createDrainSlicer({
    now: sched.now, requestFrame: sched.requestFrame, setTimer: sched.setTimer,
    log: () => {}, error: (_m, err) => { errors.push(err); },
  });
  const beforeReleaseCalls: string[][] = [];
  q = new GatedEventQueue<Ev>({
    slicer,
    dispatch: (e) => {
      sched.t += o.cost?.(e) ?? 1;
      log.push(e === LOGIN ? 'startGame' : `dispatch ${e.id}`);
      trace.push(`dispatch ${e.id}`);
      o.during?.(e, q);
      if (e === LOGIN) { gameStarted = true; gameplayUi.enter(); tunnelOpenedByGate = false; }
      if (e.id.startsWith('throw')) throw new Error(`handler ${e.id}`);
    },
    passThrough: (e) => {
      if (e.type === 'disconnected') q.clear();
      return LIFECYCLE.has(e.type);
    },
    gateFor: (e) => { trace.push(`gate? ${e.id}`); return (o.gates?.get(e.id) ?? null) ?? hud.gateFor(e) ?? null; },
    beforeRelease: (queued) => {
      beforeReleaseCalls.push(queued().map((e) => e.id));
      // main.ts: `if (!sd || hudFirst.holdingLogin) return null` - DreamWeave has no streaming DATs, so always null.
      return null;
    },
    afterRelease: () => {
      if (hud.endHold() && !gameStarted) log.push('hidePortalSpace');
      tunnelOpenedByGate = false;
      log.push('afterRelease');
    },
  });
  /** One animation frame, then the microtasks (the gate's release chain) settle. */
  const frame = async (ms = 16): Promise<void> => { sched.frame(ms); await settle(); };
  const creates = (n: number, prefix = 'c'): Ev[] => Array.from({ length: n }, (_, i) => ({ type: 'objectCreate', id: `${prefix}${i + 1}` }));
  const dispatched = (): string[] => log.filter((l) => l.startsWith('dispatch ')).map((l) => l.slice('dispatch '.length));
  /** Hold the login with events queued behind it, and release it (the HUD build: frame 1 paints, frame 2 builds, frame 3 releases). */
  const loginWithBacklog = async (backlog: Ev[]): Promise<void> => {
    q.push(LOGIN);
    for (const e of backlog) q.push(e);
    expect(q.isHolding).toBe(true);
    await frame(); await frame(); await frame();
    expect(log).toContain('startGame');
    expect(q.isHolding).toBe(false);
  };
  return { sched, log, trace, errors, q, hud, slicer, frame, creates, dispatched, loginWithBacklog, beforeReleaseCalls };
}

describe('drain slice: no slicer (a)', () => {
  it('the dispatch log equals the golden list captured from origin/main', async () => {
    expect(await goldenScenario()).toEqual(GOLDEN_ORIGIN_MAIN);
  });

  it('a slicer present but never reached (no hold) changes nothing before the first release', async () => {
    const log: string[] = [];
    const sched = new FakeScheduler();
    const q = new GatedEventQueue<Ev>({
      slicer: createDrainSlicer({ now: sched.now, requestFrame: sched.requestFrame, setTimer: sched.setTimer, log: () => {} }),
      dispatch: (e) => log.push(e.id),
      gateFor: () => null,
    });
    q.push({ type: 'm', id: 'a' }); q.push({ type: 'm', id: 'b' });
    expect(log).toEqual(['a', 'b']);
    expect(q.isDraining).toBe(false);
    expect(sched.pendingFrames).toBe(0);
  });
});

describe('drain slice: the release task (b)', () => {
  it('dispatches only the gating event, then afterRelease; the backlog starts on the next frame', async () => {
    const h = harness();
    const backlog = h.creates(5);
    await h.loginWithBacklog(backlog);
    // The release task: the login alone, then afterRelease. No backlog event.
    expect(h.log).toEqual(['tunnel', 'hud step 1', 'startGame', 'afterRelease']);
    expect(h.q.isDraining).toBe(true);
    expect(h.q.isHolding).toBe(false);
    expect(h.q.queuedCount).toBe(5);
    expect(h.dispatched()).toEqual([]);
    await h.frame();
    expect(h.dispatched().length).toBeGreaterThan(0);
    expect(h.beforeReleaseCalls).toEqual([['c1', 'c2', 'c3', 'c4', 'c5']]);
  });
});

describe('drain slice: slices (c)', () => {
  it('FIFO across slices; the budget honoured (15 ms events: 3 per 40 ms slice)', async () => {
    const h = harness({ cost: (e) => (e === LOGIN ? 100 : 15) });
    await h.loginWithBacklog(h.creates(10));
    const perFrame: number[] = [];
    while (h.q.isDraining) {
      const before = h.dispatched().length;
      await h.frame();
      perFrame.push(h.dispatched().length - before);
    }
    expect(perFrame).toEqual([3, 3, 3, 1]);
    expect(h.dispatched()).toEqual(h.creates(10).map((e) => e.id));
    // gateFor runs for each event just before its own dispatch, never ahead of an earlier one's.
    const fromRelease = h.trace.slice(h.trace.indexOf('dispatch player') + 1);
    expect(fromRelease).toEqual(h.creates(10).flatMap((e) => [`gate? ${e.id}`, `dispatch ${e.id}`]));
    expect(h.q.queuedCount).toBe(0);
    const r = h.slicer.readings;
    expect(r.events).toBe(10);
    expect(r.slices).toBe(4);
    expect(r.maxSliceMs).toBe(45);
    expect(r.deadlineFired).toBe(false);
    expect(r.endedAt).not.toBeNull();
  });

  it('at least one event per slice, even one costing more than the budget', async () => {
    const h = harness({ cost: (e) => (e === LOGIN ? 1 : DRAIN_SLICE_BUDGET_MS * 2) });
    await h.loginWithBacklog(h.creates(4));
    const perFrame: number[] = [];
    while (h.q.isDraining) {
      const before = h.dispatched().length;
      await h.frame();
      perFrame.push(h.dispatched().length - before);
    }
    expect(perFrame).toEqual([1, 1, 1, 1]);
  });

  it('once the backlog is gone, later events dispatch at once, as before', async () => {
    const h = harness();
    await h.loginWithBacklog(h.creates(2));
    await h.frame();
    expect(h.q.isDraining).toBe(false);
    h.q.push({ type: 'message', id: 'late' });
    expect(h.dispatched()).toEqual(['c1', 'c2', 'late']);
    expect(h.sched.pendingFrames).toBe(0);
  });
});

describe('drain slice: pushes, lifecycle, disconnect (d)', () => {
  it('pushes mid-backlog queue behind it; lifecycle passes through', async () => {
    const h = harness({ cost: () => 25 });
    await h.loginWithBacklog(h.creates(4));
    h.q.push({ type: 'message', id: 'mid1' });
    h.q.push({ type: 'connected', id: 'life' });
    expect(h.dispatched()).toEqual(['life']);
    await h.frame();
    h.q.push({ type: 'message', id: 'mid2' });
    expect(h.dispatched()).toEqual(['life', 'c1', 'c2']);
    while (h.q.isDraining) await h.frame();
    expect(h.dispatched()).toEqual(['life', 'c1', 'c2', 'c3', 'c4', 'mid1', 'mid2']);
  });

  it('disconnected clears the backlog, cancels its slice, and never runs afterRelease again', async () => {
    const h = harness({ cost: () => 25 });
    await h.loginWithBacklog(h.creates(6));
    await h.frame();
    expect(h.dispatched()).toEqual(['c1', 'c2']);
    const afterReleases = h.log.filter((l) => l === 'afterRelease').length;
    h.q.push({ type: 'disconnected', id: 'dc' });
    expect(h.q.isDraining).toBe(false);
    expect(h.q.queuedCount).toBe(0);
    expect(h.sched.pendingFrames).toBe(0);
    expect(h.sched.pendingTimers).toBe(0);
    for (let i = 0; i < 5; i++) await h.frame();
    h.sched.advance(DRAIN_DEADLINE_MS * 2);
    expect(h.dispatched()).toEqual(['c1', 'c2', 'dc']);
    expect(h.log.filter((l) => l === 'afterRelease').length).toBe(afterReleases);
    h.q.push({ type: 'message', id: 'next' });
    expect(h.dispatched()).toEqual(['c1', 'c2', 'dc', 'next']);
  });
});

describe('drain slice: a backlog event that gates (e)', () => {
  it('starts a hold; its release dispatches it alone, and slicing resumes on the next frame', async () => {
    const tele = deferred();
    const h = harness({ cost: () => 25, gates: new Map([['c3', tele.p]]) });
    await h.loginWithBacklog(h.creates(6));
    await h.frame(); // c1, c2
    await h.frame(); // c3 gates
    expect(h.dispatched()).toEqual(['c1', 'c2']);
    expect(h.q.isHolding).toBe(true);
    expect(h.q.isDraining).toBe(false);
    expect(h.q.queuedCount).toBe(4);
    const held = h.log.length;
    for (let i = 0; i < 3; i++) await h.frame();
    expect(h.log.length).toBe(held);
    tele.resolve();
    await settle();
    // The release task: c3 alone, then afterRelease.
    expect(h.log.slice(held)).toEqual(['dispatch c3', 'afterRelease']);
    expect(h.q.isDraining).toBe(true);
    await h.frame();
    expect(h.dispatched()).toEqual(['c1', 'c2', 'c3', 'c4', 'c5']);
    while (h.q.isDraining) await h.frame();
    expect(h.dispatched()).toEqual(['c1', 'c2', 'c3', 'c4', 'c5', 'c6']);
    // c3 is evaluated once (it gated), and its release dispatches it without asking again.
    expect(h.trace.slice(h.trace.indexOf('dispatch player') + 1)).toEqual([
      'gate? c1', 'dispatch c1', 'gate? c2', 'dispatch c2', 'gate? c3', 'dispatch c3',
      'gate? c4', 'dispatch c4', 'gate? c5', 'dispatch c5', 'gate? c6', 'dispatch c6',
    ]);
  });
});

describe('drain slice: the deadline (f)', () => {
  it('past the deadline the rest dispatches in one go and backlog mode ends', async () => {
    const h = harness({ cost: () => 30 });
    await h.loginWithBacklog(h.creates(40));
    // Long frames (a 1 s jank each): two slices of 2 events, then the deadline.
    let frames = 0;
    while (h.q.isDraining && frames < 10) { await h.frame(1000); frames++; }
    expect(h.q.isDraining).toBe(false);
    expect(h.q.queuedCount).toBe(0);
    expect(h.dispatched()).toEqual(h.creates(40).map((e) => e.id));
    expect(frames).toBe(3);
    const r = h.slicer.readings;
    expect(r.deadlineFired).toBe(true);
    expect(r.slices).toBe(3);
    expect(r.events).toBe(40);
    expect(r.endedAt).not.toBeNull();
    expect(h.sched.pendingFrames).toBe(0);
    expect(h.sched.pendingTimers).toBe(0);
  });

  it('within the deadline, nothing fires it', async () => {
    const h = harness({ cost: () => 30 });
    await h.loginWithBacklog(h.creates(4));
    while (h.q.isDraining) await h.frame();
    expect(h.slicer.readings.deadlineFired).toBe(false);
  });
});

describe('drain slice: a throwing dispatch (g)', () => {
  it('is reported, and slicing goes on (in the same slice and the next)', async () => {
    const h = harness({ cost: () => 10 });
    const backlog: Ev[] = [
      { type: 'message', id: 'c1' }, { type: 'message', id: 'throw1' }, { type: 'message', id: 'c2' },
      { type: 'message', id: 'c3' }, { type: 'message', id: 'throw2' }, { type: 'message', id: 'c4' },
      { type: 'message', id: 'c5' }, { type: 'message', id: 'c6' },
    ];
    await h.loginWithBacklog(backlog);
    await h.frame();
    expect(h.dispatched()).toEqual(['c1', 'throw1', 'c2', 'c3']);
    while (h.q.isDraining) await h.frame();
    expect(h.dispatched()).toEqual(backlog.map((e) => e.id));
    expect(h.errors.map((e) => (e as Error).message)).toEqual(['handler throw1', 'handler throw2']);
  });

  it('a throwing gating event still starts the backlog', async () => {
    const throwingLogin = deferred();
    const gates = new Map<string, Promise<unknown>>([['throwGate', throwingLogin.p]]);
    const g = harness({ gates });
    g.q.push({ type: 'message', id: 'throwGate' });
    g.q.push({ type: 'message', id: 'after1' });
    expect(g.q.isHolding).toBe(true);
    // The handler's error still escapes as an unhandled rejection (the error reporter's), as without a slicer.
    const rejections = await captureUnhandledRejections(async () => {
      throwingLogin.resolve();
      await settle();
    });
    expect(rejections.map((e) => (e as Error).message)).toEqual(['handler throwGate']);
    expect(g.errors).toEqual([]);
    expect(g.q.isDraining).toBe(true);
    expect(g.log).toEqual(['dispatch throwGate', 'afterRelease']);
    await g.frame();
    expect(g.dispatched()).toEqual(['throwGate', 'after1']);
    expect(g.q.isDraining).toBe(false);
  });
});

describe('drain slice: a hidden tab (h)', () => {
  it('with no animation frames, the fallback timer advances the backlog', async () => {
    const h = harness({ cost: () => 25 });
    await h.loginWithBacklog(h.creates(6));
    h.sched.hidden = true;
    h.sched.advance(DRAIN_FRAME_FALLBACK_MS - 1);
    expect(h.dispatched()).toEqual([]);
    h.sched.advance(1);
    expect(h.dispatched()).toEqual(['c1', 'c2']);
    h.sched.advance(DRAIN_FRAME_FALLBACK_MS);
    expect(h.dispatched()).toEqual(['c1', 'c2', 'c3', 'c4']);
    h.sched.advance(DRAIN_FRAME_FALLBACK_MS);
    expect(h.q.isDraining).toBe(false);
    expect(h.dispatched().length).toBe(6);
  });

  it('a frame and its fallback never both run a slice', async () => {
    const h = harness({ cost: () => 25 });
    await h.loginWithBacklog(h.creates(6));
    await h.frame();
    expect(h.dispatched()).toEqual(['c1', 'c2']);
    h.sched.advance(DRAIN_FRAME_FALLBACK_MS - 20); // the first slice's fallback timer was cancelled
    expect(h.dispatched()).toEqual(['c1', 'c2']);
  });
});

describe('drain slice: end to end with HudFirstBuild (i)', () => {
  it('the login dispatches alone one frame after the last HUD step; 38 creates follow over many frames', async () => {
    const h = harness({ hudSteps: 6, stepMs: 15, cost: (e) => (e === LOGIN ? 300 : 20) });
    h.q.push({ type: 'message', id: 'playerDescription' });
    h.q.push(LOGIN);
    const backlog = h.creates(30);
    for (const e of backlog) h.q.push(e);
    h.q.push({ type: 'connected', id: 'lifecycle' });
    const frameOf = new Map<string, number>();
    let f = 0;
    const note = (): void => { for (const l of h.log) if (!frameOf.has(l)) frameOf.set(l, f); };
    note();
    while (!h.log.includes('startGame')) {
      f++;
      await h.frame();
      if (f === 2) { for (const e of h.creates(8, 'late')) h.q.push(e); } // more arrive while the HUD builds
      note();
      expect(f).toBeLessThan(20);
    }
    const lastStep = frameOf.get('hud step 6')!;
    expect(frameOf.get('startGame')).toBe(lastStep + 1);
    // The release frame dispatched the login and nothing else from the backlog.
    const releaseFrame = frameOf.get('startGame')!;
    expect([...frameOf].filter(([l, n]) => n === releaseFrame && l.startsWith('dispatch ')).map(([l]) => l)).toEqual([]);
    expect(h.q.queuedCount).toBe(38);
    const perFrame: number[] = [];
    while (h.q.isDraining) {
      const before = h.dispatched().length;
      f++;
      await h.frame();
      perFrame.push(h.dispatched().length - before);
      expect(f).toBeLessThan(200);
    }
    const all = [...backlog, ...h.creates(8, 'late')].map((e) => e.id);
    expect(h.dispatched()).toEqual(['playerDescription', 'lifecycle', ...all]);
    expect(perFrame.length).toBeGreaterThanOrEqual(15);
    expect(Math.max(...perFrame)).toBe(2);
    const r = h.slicer.readings;
    expect(r).toMatchObject({ mode: 'sliced', events: 38, slices: perFrame.length, deadlineFired: false });
    expect(r.maxSliceMs).toBe(40);
    expect(r.endedAt! - r.startedAt!).toBe(r.totalMs);
    expect(h.log.filter((l) => l === 'afterRelease').length).toBe(1);
    expect(h.log).not.toContain('hidePortalSpace');
  });
});

describe('drain slice: switches and readings (j)', () => {
  const base = { search: '', dreamWeave: true, urlOverrides: true, dreamWeaveDefault: DRAIN_SLICE_DREAMWEAVE_DEFAULT };

  it('defaults: DreamWeave off in this PR, upstream off', () => {
    expect(DRAIN_SLICE_DREAMWEAVE_DEFAULT).toBe(false);
    expect(perfSwitchOn('drainslice', base)).toBe(false);
    expect(perfSwitchOn('drainslice', { ...base, dreamWeave: false, dreamWeaveDefault: true })).toBe(false);
    expect(perfSwitchOn('drainslice', { ...base, dreamWeaveDefault: true })).toBe(true);
  });

  it('0/false/off/no turn it off on every build; 1/true/on/yes on only with URL overrides', () => {
    for (const v of ['0', 'false', 'OFF', 'no']) {
      expect(perfSwitchOn('drainslice', { ...base, search: `?drainslice=${v}`, dreamWeaveDefault: true })).toBe(false);
    }
    for (const v of ['1', 'true', 'On', 'yes']) {
      expect(perfSwitchOn('drainslice', { ...base, search: `?drainslice=${v}` })).toBe(true);
      expect(perfSwitchOn('drainslice', { ...base, search: `?drainslice=${v}`, dreamWeave: false })).toBe(true);
      expect(perfSwitchOn('drainslice', { ...base, search: `?drainslice=${v}`, urlOverrides: false })).toBe(false);
    }
    expect(perfSwitchOn('drainslice', { ...base, search: '?drainslice=maybe', dreamWeaveDefault: true })).toBe(true);
    expect(perfSwitchOn('drainslice', { ...base, search: '?hudfirst=1' })).toBe(false);
  });

  it('HUD-first\'s DreamWeave default holds only with drainslice on; ?hudfirst=0 still turns it off', () => {
    expect(hudFirstDreamWeaveDefault(true, true)).toBe(true);
    expect(hudFirstDreamWeaveDefault(false, true)).toBe(false);
    expect(hudFirstDreamWeaveDefault(true, false)).toBe(false);
    expect(hudFirstDreamWeaveDefault(true)).toBe(false); // HUD_FIRST_DREAMWEAVE_DEFAULT is still false
    const hf = { search: '', dreamWeave: true, urlOverrides: true };
    expect(hudFirstOn({ ...hf, dreamWeaveDefault: hudFirstDreamWeaveDefault(false, true) })).toBe(false);
    expect(hudFirstOn({ ...hf, dreamWeaveDefault: hudFirstDreamWeaveDefault(true, true) })).toBe(true);
    expect(hudFirstOn({ ...hf, search: '?hudfirst=0', dreamWeaveDefault: hudFirstDreamWeaveDefault(true, true) })).toBe(false);
  });

  it('__ac.drain: the exact shapes, off and before any backlog', () => {
    expect(drainDebugReadings(undefined)).toEqual({
      mode: 'off', events: 0, slices: 0, maxSliceMs: 0, totalMs: 0, deadlineFired: false, startedAt: null, endedAt: null,
    });
    const s = createDrainSlicer({ now: () => 0, log: () => {} });
    expect(drainDebugReadings(s)).toEqual({
      mode: 'sliced', events: 0, slices: 0, maxSliceMs: 0, totalMs: 0, deadlineFired: false, startedAt: null, endedAt: null,
    });
    expect(s.budgetMs).toBe(DRAIN_SLICE_BUDGET_MS);
    expect(s.deadlineMs).toBe(DRAIN_DEADLINE_MS);
    expect([DRAIN_SLICE_BUDGET_MS, DRAIN_DEADLINE_MS, DRAIN_FRAME_FALLBACK_MS]).toEqual([40, 3000, 250]);
  });

  it('a new backlog resets the readings; a copy is returned', async () => {
    const h = harness({ cost: () => 25 });
    await h.loginWithBacklog(h.creates(2));
    while (h.q.isDraining) await h.frame();
    const first = h.slicer.readings;
    first.events = 99;
    expect(h.slicer.readings.events).toBe(2);
    const tele = deferred();
    const g = new Map<string, Promise<unknown>>([['x', tele.p]]);
    // A second hold through a queue sharing this slicer: the readings describe the newer backlog.
    const q2 = new GatedEventQueue<Ev>({ slicer: h.slicer, dispatch: () => { h.sched.t += 5; }, gateFor: (e) => g.get(e.id) ?? null });
    q2.push({ type: 'm', id: 'x' }); q2.push({ type: 'm', id: 'y' });
    tele.resolve(); await settle();
    while (q2.isDraining) await h.frame();
    expect(h.slicer.readings).toMatchObject({ events: 1, slices: 1 });
  });
});

describe('drain slice: readings edge cases (j)', () => {
  it('a backlog dropped mid-slice by a pushed disconnected keeps endedAt null', async () => {
    const h = harness({
      cost: () => 5,
      during: (e, q) => { if (e.id === 'c2') q.push({ type: 'disconnected', id: 'dc' }); },
    });
    await h.loginWithBacklog(h.creates(5));
    await h.frame();
    expect(h.dispatched()).toEqual(['c1', 'c2', 'dc']);
    expect(h.q.isDraining).toBe(false);
    const r = h.slicer.readings;
    expect(r.events).toBe(2);
    expect(r.startedAt).not.toBeNull();
    expect(r.endedAt).toBeNull();
  });

  it('a release with nothing queued: events 0, startedAt = endedAt = the release, no slice', async () => {
    const h = harness({ cost: () => 5 });
    h.q.push(LOGIN);
    await h.frame(); await h.frame(); await h.frame();
    expect(h.log).toContain('startGame');
    expect(h.q.isDraining).toBe(false);
    expect(h.sched.pendingFrames).toBe(0);
    const r = h.slicer.readings;
    expect(r).toMatchObject({ mode: 'sliced', events: 0, slices: 0, maxSliceMs: 0, totalMs: 0, deadlineFired: false });
    expect(r.startedAt).toBe(h.sched.t);
    expect(r.endedAt).toBe(r.startedAt);
  });
});

describe('drain slice: a push re-entrant to the gating dispatch (k)', () => {
  it('queues behind the backlog instead of draining it inline', async () => {
    const h = harness({
      cost: () => 5,
      during: (e, q) => { if (e === LOGIN) { q.push({ type: 'message', id: 'inner' }); q.push({ type: 'connected', id: 'life' }); } },
    });
    await h.loginWithBacklog(h.creates(3));
    // The release task: the login, the lifecycle event (passes through), afterRelease. Nothing from the backlog.
    expect(h.dispatched()).toEqual(['life']);
    expect(h.q.queuedCount).toBe(4);
    expect(h.q.isDraining).toBe(true);
    while (h.q.isDraining) await h.frame();
    expect(h.dispatched()).toEqual(['life', 'c1', 'c2', 'c3', 'inner']);
  });
});
