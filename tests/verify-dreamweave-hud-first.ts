/**
 * DreamWeave perf (HUD build split, PR 2): dreamweave/ui/HudFirstBuild, the
 * HUD-first gate hold (off by default).
 *
 * (a) The switch parses like `?arrivalslice=`.
 * (b) No hold when off, in the upstream edition, for an event that is not the
 *     login CreateObject, or when the HUD is already up (a streaming hold
 *     showed it, or an in-world re-creation).
 * (c) The tunnel opens inside gateFor; the build never runs there, only after
 *     the next paint; the hold releases one frame AFTER the build, so the
 *     login dispatch never shares the build's task.
 * (d) With a real GatedEventQueue: later events queue, the CreateObject
 *     dispatches after the build, the order holds, and the dispatch still sees
 *     the gate's tunnel (afterRelease runs after it).
 * (e) A gate clear() or a GameplayUiShow.reset() mid-wait builds nothing and
 *     resolves; a newer hold supersedes an older one; a failed frame
 *     schedule builds at once (the gate is not holding yet).
 * (f) A throwing build still resolves and releases the login.
 * (g) A hidden tab (throttled timers, no animation frames) builds at the
 *     deadline.
 * (h) `__ac.hudBuild` readings: the exact shape, null/0 before any build.
 * (i) holdingLogin / endHold: what main.ts's beforeRelease and afterRelease read.
 *
 * Pure fakes: no DOM, no dats, no renderer.
 */
import { describe, it, expect } from 'vitest';
import { GatedEventQueue } from '../packages/renderer/src/dat/streaming/PortalSpaceGate.js';
import { GameplayUiShow } from '../packages/renderer/src/session/GameplayUiShow.js';
import {
  HudFirstBuild, hudFirstOn, HUD_BUILD_DEADLINE_MS, HUD_FRAME_FALLBACK_MS, HUD_FIRST_DREAMWEAVE_DEFAULT,
  type HudFirstDeps,
} from '../packages/renderer/src/dreamweave/ui/HudFirstBuild.js';

interface Ev { type: string; id: string }
const LOGIN: Ev = { type: 'objectCreate', id: 'player' };
const OTHER_CREATE: Ev = { type: 'objectCreate', id: 'door' };

/** A manual clock: animation frames run only on frame(); timers on advance(). */
class FakeScheduler {
  t = 0;
  frames: Array<{ cb: () => void; live: boolean }> = [];
  timers: Array<{ at: number; cb: () => void; live: boolean }> = [];
  /** Background-tab throttling: no timer fires sooner than this. */
  minTimerMs = 0;
  now = (): number => this.t;
  requestFrame = (cb: () => void): (() => void) => {
    const f = { cb, live: true };
    this.frames.push(f);
    return () => { f.live = false; };
  };
  setTimer = (cb: () => void, ms: number): (() => void) => {
    const tm = { at: this.t + Math.max(ms, this.minTimerMs), cb, live: true };
    this.timers.push(tm);
    return () => { tm.live = false; };
  };
  /** Run one animation frame (the callbacks queued before it). */
  frame(ms = 16): void {
    this.t += ms;
    const due = this.frames;
    this.frames = [];
    for (const f of due) if (f.live) { f.live = false; f.cb(); }
  }
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const next = this.timers.filter((x) => x.live && x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.t = next.at;
      next.live = false;
      next.cb();
    }
    this.t = end;
  }
}

const settle = () => new Promise((r) => setTimeout(r, 0));

function harness(over: Partial<HudFirstDeps<Ev>> = {}) {
  const sched = new FakeScheduler();
  const log: string[] = [];
  let holding = true;
  let shown = false;
  const deps: HudFirstDeps<Ev> = {
    on: () => true,
    isLoginArrival: (e) => e.type === 'objectCreate' && e.id === 'player',
    isShown: () => shown,
    stillWanted: () => holding,
    openTunnel: () => { log.push('tunnel'); },
    build: () => { log.push('build'); shown = true; },
    now: sched.now,
    requestFrame: sched.requestFrame,
    setTimer: sched.setTimer,
    log: () => {},
    warn: () => {},
    ...over,
  };
  const hud = new HudFirstBuild<Ev>(deps);
  return { hud, sched, log, setHolding: (v: boolean) => { holding = v; }, setShown: (v: boolean) => { shown = v; } };
}

/** Whether a promise has settled (after a macrotask). */
async function isSettled(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  void p.then(() => { done = true; });
  await settle();
  return done;
}

describe('HUD-first hold: the switch (a)', () => {
  const base = { search: '', dreamWeave: true, urlOverrides: false };
  it('defaults: DreamWeave off in this PR, upstream off', () => {
    expect(HUD_FIRST_DREAMWEAVE_DEFAULT).toBe(false);
    expect(hudFirstOn(base)).toBe(false);
    expect(hudFirstOn({ ...base, dreamWeave: false })).toBe(false);
    expect(hudFirstOn({ ...base, dreamWeaveDefault: true })).toBe(true);
  });
  it('?hudfirst=0 / false / off / no turn it off on every build, in any case', () => {
    for (const v of ['0', 'false', 'OFF', 'No']) {
      expect(hudFirstOn({ ...base, search: `?hudfirst=${v}`, urlOverrides: true, dreamWeaveDefault: true })).toBe(false);
      expect(hudFirstOn({ ...base, search: `?hudfirst=${v}`, dreamWeaveDefault: true })).toBe(false);
    }
  });
  it('?hudfirst=1 / true / on / yes turn it on only where URL overrides are honoured, in either edition', () => {
    for (const v of ['1', 'true', 'On', 'YES']) {
      expect(hudFirstOn({ ...base, search: `?hudfirst=${v}`, urlOverrides: true })).toBe(true);
      expect(hudFirstOn({ ...base, search: `?hudfirst=${v}`, urlOverrides: true, dreamWeave: false })).toBe(true);
      expect(hudFirstOn({ ...base, search: `?hudfirst=${v}` })).toBe(false);
      expect(hudFirstOn({ ...base, search: `?hudfirst=${v}`, dreamWeave: false })).toBe(false);
    }
  });
  it('an unknown value falls back to the default', () => {
    expect(hudFirstOn({ ...base, search: '?hudfirst=maybe', urlOverrides: true })).toBe(false);
    expect(hudFirstOn({ ...base, search: '?hudfirst=maybe', urlOverrides: true, dreamWeaveDefault: true })).toBe(true);
  });
});

describe('HUD-first hold: when it holds (b)', () => {
  it('off: null, no tunnel, no build', () => {
    const h = harness({ on: () => false });
    expect(h.hud.gateFor(LOGIN)).toBeNull();
    h.sched.frame(); h.sched.frame(); h.sched.advance(5000);
    expect(h.log).toEqual([]);
  });
  it('upstream edition (the switch reads false there): null', () => {
    const on = () => hudFirstOn({ search: '', dreamWeave: false, urlOverrides: false, dreamWeaveDefault: true });
    expect(harness({ on }).hud.gateFor(LOGIN)).toBeNull();
  });
  it('an event that is not the login CreateObject: null', () => {
    const h = harness();
    expect(h.hud.gateFor(OTHER_CREATE)).toBeNull();
    expect(h.hud.gateFor({ type: 'message', id: 'x' })).toBeNull();
    expect(h.log).toEqual([]);
  });
  it('the HUD already up (a streaming hold showed it, or an in-world re-creation): null', () => {
    const h = harness();
    h.setShown(true);
    expect(h.hud.gateFor(LOGIN)).toBeNull();
    expect(h.log).toEqual([]);
  });
  it('a check or the tunnel throwing: null (startGame then opens its own tunnel and builds as before)', () => {
    expect(harness({ isLoginArrival: () => { throw new Error('x'); } }).hud.gateFor(LOGIN)).toBeNull();
    const h = harness({ openTunnel: () => { throw new Error('no tunnel'); } });
    expect(h.hud.gateFor(LOGIN)).toBeNull();
    h.sched.frame(); h.sched.frame(); h.sched.advance(5000);
    expect(h.log).toEqual([]);
  });
  it('the streaming hold keeps priority: the hook is only reached at the gate\'s null exits', async () => {
    // A model of main.ts's gateFor: the streaming branch holds first; its null exits call the hook.
    const h = harness();
    const streamingHolds = true;
    const shows: string[] = [];
    const q = new GatedEventQueue<Ev>({
      dispatch: (e) => shows.push(e.id),
      gateFor: (e) => (streamingHolds && e === LOGIN ? Promise.resolve() : h.hud.gateFor(e) ?? null),
    });
    q.push(LOGIN);
    h.sched.frame(); h.sched.frame();
    await settle();
    expect(h.log).toEqual([]); // the streaming hold held it; the HUD-first hook never ran
    expect(shows).toEqual(['player']);
  });
});

describe('HUD-first hold: ordering (c, d)', () => {
  it('opens the tunnel in gateFor and builds only after the next paint', async () => {
    const h = harness();
    const p = h.hud.gateFor(LOGIN);
    expect(p).not.toBeNull();
    expect(h.log).toEqual(['tunnel']); // nothing built inside gateFor
    h.sched.frame(); // frame 1 paints the tunnel
    expect(h.log).toEqual(['tunnel']);
    expect(await isSettled(p!)).toBe(false);
    h.sched.frame(); // the next frame builds
    expect(h.log).toEqual(['tunnel', 'build']);
    expect(await isSettled(p!)).toBe(false); // never released in the build's own task
    h.sched.frame(); // the frame after it releases
    expect(await isSettled(p!)).toBe(true);
  });

  it('with a real GatedEventQueue: later events queue, the CreateObject dispatches after the build, order kept', async () => {
    const sched = new FakeScheduler();
    const log: string[] = [];
    let tunnelOpenedByGate = false;
    const gameplayUi = new GameplayUiShow(() => { log.push('hud built'); });
    // eslint-disable-next-line prefer-const
    let q: GatedEventQueue<Ev>;
    const hud = new HudFirstBuild<Ev>({
      on: () => true,
      isLoginArrival: (e) => e === LOGIN,
      isShown: () => gameplayUi.isShown,
      stillWanted: () => q.isHolding,
      openTunnel: () => { if (!tunnelOpenedByGate) { log.push('tunnel'); tunnelOpenedByGate = true; } },
      build: () => gameplayUi.enter(),
      now: sched.now, requestFrame: sched.requestFrame, setTimer: sched.setTimer, log: () => {}, warn: () => {},
    });
    q = new GatedEventQueue<Ev>({
      dispatch: (e) => {
        if (e === LOGIN) {
          // startGame: showArrivalTunnel skips (the gate's tunnel), and gameplayUi.enter() is a no-op.
          log.push(`startGame tunnelOpenedByGate=${tunnelOpenedByGate}`);
          gameplayUi.enter();
        } else log.push(`dispatch ${e.id}`);
      },
      passThrough: (e) => e.type === 'connected',
      gateFor: (e) => hud.gateFor(e) ?? null,
      afterRelease: () => { tunnelOpenedByGate = false; log.push('afterRelease'); },
    });
    q.push({ type: 'message', id: 'playerDescription' }); // before the CreateObject: dispatches at once
    q.push(LOGIN);
    q.push({ type: 'message', id: 'a' });
    q.push({ type: 'objectCreate', id: 'door' });
    q.push({ type: 'connected', id: 'lifecycle' }); // passes through the hold
    q.push({ type: 'message', id: 'b' });
    expect(q.isHolding).toBe(true);
    expect(q.queuedCount).toBe(4);
    expect(log).toEqual(['dispatch playerDescription', 'tunnel', 'dispatch lifecycle']);
    await settle();
    sched.frame(); // frame 1 paints the tunnel: still held, nothing built
    await settle();
    expect(log).toEqual(['dispatch playerDescription', 'tunnel', 'dispatch lifecycle']);
    expect(q.isHolding).toBe(true);
    sched.frame(); // frame 2 builds; the login stays held through the rest of this task
    log.push('-- frame 2 ends');
    await settle();
    expect(q.isHolding).toBe(true);
    sched.frame(); // frame 3 releases
    log.push('-- frame 3 callbacks ran');
    await settle();
    expect(log).toEqual([
      'dispatch playerDescription', 'tunnel', 'dispatch lifecycle',
      'hud built',
      '-- frame 2 ends',
      '-- frame 3 callbacks ran',
      'startGame tunnelOpenedByGate=true',
      'afterRelease',
      'dispatch a', 'dispatch door', 'dispatch b',
    ]);
    expect(q.isHolding).toBe(false);
    expect(hud.debugReadings.steps).toBe(1);
  });
});

describe('HUD-first hold: reset, supersede, throw, deadline (e, f, g)', () => {
  it('a gate clear() mid-wait builds nothing and resolves', async () => {
    const h = harness();
    const p = h.hud.gateFor(LOGIN)!;
    h.sched.frame();
    h.setHolding(false); // the session ended: the gate dropped the hold
    h.sched.frame();
    expect(await isSettled(p)).toBe(true);
    h.sched.frame(); h.sched.advance(HUD_BUILD_DEADLINE_MS * 2);
    expect(h.log).toEqual(['tunnel']);
    expect(h.hud.debugReadings.startedAt).toBeNull();
  });

  it('a gate clear() through the real queue: no build, afterRelease once, nothing dispatched', async () => {
    const sched = new FakeScheduler();
    const log: string[] = [];
    // eslint-disable-next-line prefer-const
    let q: GatedEventQueue<Ev>;
    const hud = new HudFirstBuild<Ev>({
      on: () => true, isLoginArrival: (e) => e === LOGIN, isShown: () => false,
      stillWanted: () => q.isHolding, openTunnel: () => {}, build: () => { log.push('build'); },
      now: sched.now, requestFrame: sched.requestFrame, setTimer: sched.setTimer, log: () => {}, warn: () => {},
    });
    q = new GatedEventQueue<Ev>({
      dispatch: (e) => log.push(`dispatch ${e.id}`),
      gateFor: (e) => hud.gateFor(e) ?? null,
      afterRelease: () => log.push('afterRelease'),
    });
    q.push(LOGIN);
    q.push({ type: 'message', id: 'a' });
    q.clear();
    sched.frame(); sched.frame(); sched.advance(HUD_BUILD_DEADLINE_MS * 2);
    await settle();
    expect(log).toEqual(['afterRelease']);
  });

  it('a GameplayUiShow.reset() with no gate clear() (a stalled session resuming) releases the login: never stranded', async () => {
    const sched = new FakeScheduler();
    const log: string[] = [];
    const gameplayUi = new GameplayUiShow(() => { log.push('build'); });
    // eslint-disable-next-line prefer-const
    let q: GatedEventQueue<Ev>;
    const hud = new HudFirstBuild<Ev>({
      on: () => true, isLoginArrival: (e) => e === LOGIN, isShown: () => gameplayUi.isShown,
      stillWanted: () => q.isHolding, session: () => gameplayUi.sessionId,
      openTunnel: () => {}, build: () => gameplayUi.enter(),
      now: sched.now, requestFrame: sched.requestFrame, setTimer: sched.setTimer, log: () => {}, warn: () => {},
    });
    q = new GatedEventQueue<Ev>({
      dispatch: (e) => log.push(`dispatch ${e.id}`),
      gateFor: (e) => hud.gateFor(e) ?? null,
      afterRelease: () => { hud.endHold(); }, // as main.ts
    });
    q.push(LOGIN);
    q.push({ type: 'message', id: 'a' });
    sched.frame();
    gameplayUi.reset(); // endDeadSession's teardown; the old socket's close is later dropped as stale: no clear()
    sched.frame(); sched.frame();
    await settle();
    expect(q.isHolding).toBe(false);
    expect(log).toEqual(['dispatch player', 'dispatch a']); // released, and nothing built for the reset session
  });

  it('a stale driver never releases a newer hold: clear(), a new streaming hold, then the old frames fire', async () => {
    const sched = new FakeScheduler();
    const log: string[] = [];
    // eslint-disable-next-line prefer-const
    let q: GatedEventQueue<Ev>;
    const hud = new HudFirstBuild<Ev>({
      on: () => true, isLoginArrival: (e) => e === LOGIN, isShown: () => false,
      stillWanted: () => q.isHolding, openTunnel: () => {}, build: () => { log.push('build'); },
      now: sched.now, requestFrame: sched.requestFrame, setTimer: sched.setTimer, log: () => {}, warn: () => {},
    });
    const TP: Ev = { type: 'message', id: 'teleport' };
    q = new GatedEventQueue<Ev>({
      dispatch: (e) => log.push(`dispatch ${e.id}`),
      gateFor: (e) => (e === TP ? new Promise<void>(() => {}) : hud.gateFor(e) ?? null), // the streaming hold never ends here
      afterRelease: () => { hud.endHold(); },
    });
    q.push(LOGIN);
    q.clear(); // disconnect: the HUD-first hold is dropped
    q.push(TP); // a new session's streaming hold
    expect(q.isHolding).toBe(true);
    sched.frame(); sched.frame(); sched.frame(); sched.advance(HUD_BUILD_DEADLINE_MS * 2); // the old driver's callbacks
    await settle();
    expect(q.isHolding).toBe(true);
    expect(log).toEqual([]);
  });

  it('a session reset with a newer hold in the gate: the old driver stops without releasing it', async () => {
    const sched = new FakeScheduler();
    const log: string[] = [];
    let session = 1;
    // eslint-disable-next-line prefer-const
    let q: GatedEventQueue<Ev>;
    const hud = new HudFirstBuild<Ev>({
      on: () => true, isLoginArrival: (e) => e === LOGIN, isShown: () => false,
      stillWanted: () => q.isHolding, session: () => session, openTunnel: () => {}, build: () => { log.push('build'); },
      now: sched.now, requestFrame: sched.requestFrame, setTimer: sched.setTimer, log: () => {}, warn: () => {},
    });
    const TP: Ev = { type: 'message', id: 'teleport' };
    q = new GatedEventQueue<Ev>({
      dispatch: (e) => log.push(`dispatch ${e.id}`),
      gateFor: (e) => (e === TP ? new Promise<void>(() => {}) : hud.gateFor(e) ?? null),
      afterRelease: () => { hud.endHold(); }, // as main.ts
    });
    q.push(LOGIN);
    q.clear();
    session = 2; // the link-dead teardown's GameplayUiShow.reset()
    q.push(TP);
    sched.frame(); sched.frame(); sched.frame(); sched.advance(HUD_BUILD_DEADLINE_MS * 2);
    await settle();
    expect(q.isHolding).toBe(true);
    expect(log).toEqual([]);
  });

  it('frame scheduling that throws builds at once and resolves, though the gate is not holding yet', async () => {
    const log: string[] = [];
    const hud = new HudFirstBuild<Ev>({
      on: () => true, isLoginArrival: (e) => e === LOGIN, isShown: () => false,
      stillWanted: () => false, // inside gateFor: the queue sets holding only after it returns
      openTunnel: () => {}, build: () => { log.push('build'); },
      requestFrame: () => { throw new Error('no rAF'); }, setTimer: () => () => {}, log: () => {}, warn: () => {},
    });
    const p = hud.gateFor(LOGIN)!;
    expect(log).toEqual(['build']);
    expect(await isSettled(p)).toBe(true);
  });

  it('a newer hold supersedes an older one: the older never builds', () => {
    const h = harness();
    h.hud.gateFor(LOGIN);
    h.hud.gateFor(LOGIN);
    h.sched.frame(); h.sched.frame(); h.sched.advance(HUD_BUILD_DEADLINE_MS * 2);
    expect(h.log).toEqual(['tunnel', 'tunnel', 'build']);
  });

  it('a throwing build still resolves, and the gate releases the login', async () => {
    const sched = new FakeScheduler();
    const log: string[] = [];
    const warnings: string[] = [];
    // eslint-disable-next-line prefer-const
    let q: GatedEventQueue<Ev>;
    const hud = new HudFirstBuild<Ev>({
      on: () => true, isLoginArrival: (e) => e === LOGIN, isShown: () => false,
      stillWanted: () => q.isHolding, openTunnel: () => {},
      build: () => { throw new Error('renderHUD blew up'); },
      now: sched.now, requestFrame: sched.requestFrame, setTimer: sched.setTimer, log: () => {},
      warn: (m) => { warnings.push(m); },
    });
    q = new GatedEventQueue<Ev>({ dispatch: (e) => log.push(e.id), gateFor: (e) => hud.gateFor(e) ?? null });
    q.push(LOGIN);
    q.push({ type: 'message', id: 'a' });
    sched.frame(); sched.frame(); sched.frame();
    await settle();
    expect(log).toEqual(['player', 'a']);
    expect(q.isHolding).toBe(false);
    expect(warnings.length).toBe(1);
    expect(hud.debugReadings.endedAt).not.toBeNull();
  });

  it('a hidden tab (no frames, timers throttled to 1 s) builds at the deadline', async () => {
    const h = harness();
    h.sched.minTimerMs = 1000;
    const p = h.hud.gateFor(LOGIN)!;
    h.sched.advance(HUD_BUILD_DEADLINE_MS - 1);
    expect(h.log).toEqual(['tunnel']);
    h.sched.advance(1);
    expect(h.log).toEqual(['tunnel', 'build']);
    expect(await isSettled(p)).toBe(false); // the release still waits for the next frame (here: its throttled fallback)
    h.sched.advance(1000);
    expect(await isSettled(p)).toBe(true);
    expect(h.hud.debugReadings.deadlineFired).toBe(true);
  });

  it('a hidden tab with ordinary timers builds through the frame fallback, before the deadline', async () => {
    const h = harness();
    const p = h.hud.gateFor(LOGIN)!;
    h.sched.advance(2 * HUD_FRAME_FALLBACK_MS);
    expect(h.log).toEqual(['tunnel', 'build']);
    h.sched.advance(HUD_FRAME_FALLBACK_MS);
    expect(await isSettled(p)).toBe(true);
    expect(h.hud.debugReadings.deadlineFired).toBe(false);
    h.sched.advance(HUD_BUILD_DEADLINE_MS); // the deadline was cancelled: no second build
    expect(h.log).toEqual(['tunnel', 'build']);
  });
});

describe('HUD-first hold: the gate hooks (i)', () => {
  it('holdingLogin is set while its hold runs; endHold reports and clears it once', () => {
    const h = harness();
    expect(h.hud.holdingLogin).toBe(false);
    expect(h.hud.gateFor(OTHER_CREATE)).toBeNull();
    expect(h.hud.holdingLogin).toBe(false); // not its hold
    h.hud.gateFor(LOGIN);
    expect(h.hud.holdingLogin).toBe(true);
    expect(h.hud.endHold()).toBe(true);
    expect(h.hud.holdingLogin).toBe(false);
    expect(h.hud.endHold()).toBe(false);
  });
});

describe('HUD-first hold: readings (h)', () => {
  const KEYS = ['buildMs', 'deadlineFired', 'endedAt', 'maxSliceMs', 'mode', 'slices', 'startedAt', 'steps'];
  it('before any build: the exact shape, null/0', () => {
    expect(harness({ on: () => false }).hud.debugReadings).toEqual({
      mode: 'off', steps: 0, slices: 0, maxSliceMs: 0, buildMs: 0, deadlineFired: false, startedAt: null, endedAt: null,
    });
    const r = harness().hud.debugReadings;
    expect(Object.keys(r).sort()).toEqual(KEYS);
    expect(r).toEqual({ mode: 'unsliced', steps: 0, slices: 0, maxSliceMs: 0, buildMs: 0, deadlineFired: false, startedAt: null, endedAt: null });
  });
  it('after a build: one step in one slice, timed by the clock', () => {
    const h = harness({ build: () => { h.sched.t += 30; } });
    h.hud.gateFor(LOGIN);
    h.sched.frame(10);
    h.sched.frame(10);
    h.sched.frame(10); // the release frame
    const r = h.hud.debugReadings;
    expect(Object.keys(r).sort()).toEqual(KEYS);
    expect(r).toEqual({ mode: 'unsliced', steps: 1, slices: 1, maxSliceMs: 30, buildMs: 30, deadlineFired: false, startedAt: 20, endedAt: 50 });
  });
});
