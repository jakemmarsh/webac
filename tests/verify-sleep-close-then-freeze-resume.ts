/**
 * BUG.sleep-close-then-freeze-resume — production 2026-12-06 (trace
 * d93553dd6cb16f3b, Edge on a Windows laptop in Modern Standby, end of retail,
 * tab hidden): the session socket closed and the page handled the close at
 * once (rxAgoMs 20, stallMs 0: no stop before it, so endCause 'socket_closed'),
 * then the machine slept. The 5 s hidden-close hold ran 7.6 min later
 * (snapAgeMs 459081), the resume went from the hidden tab, and the character
 * was logged in unattended (first_minute startedHidden, frames 0).
 * BUG.sleep-darkwake-resume-loop only knew a sleep whose stop came BEFORE the
 * close (closeFollowsOwnStall). A stop AFTER the drop, before the page acts on
 * it or while the resume waits, now makes the resume a sleep resume as well:
 * it waits while the tab is hidden.
 *
 * Drives the real PageHideClose (main.ts 'disconnected' wiring), SessionLifecycle,
 * ResumeRunner, UnexpectedDrop.sleepDrop / stoppedAfterDrop, NetWorkerClient's
 * snapshot age, the PreworldReporter and the bridge's sanitizer. A stop is the
 * wall clock jumping (vi.setSystemTime) while no timer runs, which is what the
 * page sees when the machine sleeps.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { THREAD_STALL_MIN_MS } from '@ac/network';
import { SessionLifecycle } from '../packages/renderer/src/session/SessionLifecycle.js';
import { ResumeRunner, documentVisibilitySource, type OnlineSource } from '../packages/renderer/src/session/ResumeRunner.js';
import { PageHideClose, pageHideCloseOpts, sleepDrop, stoppedAfterDrop, type HiddenCloseEnv } from '../packages/renderer/src/session/UnexpectedDrop.js';
import { HIDDEN_CLOSE_HOLD_MS, RESUME_DELAYS_MS, RESUME_ONLINE_SETTLE_MS } from '../packages/renderer/src/session/RetryPolicy.js';
import { NetWorkerClient } from '../packages/renderer/src/network/NetWorkerClient.js';
import { PreworldReporter, type PreworldEvent } from '../packages/renderer/src/telemetry/PreworldReporter.js';
import { sanitizeClientPreworld } from '../services/ws-tcp-bridge/src/clientPreworld.js';

class FakeDoc {
  visibilityState: 'visible' | 'hidden' = 'hidden';
  private listeners = new Set<() => void>();
  addEventListener(_t: 'visibilitychange', fn: () => void): void { this.listeners.add(fn); }
  removeEventListener(_t: 'visibilitychange', fn: () => void): void { this.listeners.delete(fn); }
  set(v: 'visible' | 'hidden'): void { this.visibilityState = v; for (const l of [...this.listeners]) l(); }
}

class FakeNet implements OnlineSource {
  offline = false;
  private fns = new Set<() => void>();
  isOffline(): boolean { return this.offline; }
  onOnline(fn: () => void): () => void { this.fns.add(fn); return () => this.fns.delete(fn); }
  goOnline(): void { this.offline = false; for (const f of [...this.fns]) f(); }
}

/** The machine sleeps for `ms`: the wall clock moves, no timer runs. */
const sleep = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** main.ts minus the UI: the 'disconnected' wiring (PageHideClose) → onSessionEnded → scheduleResume → ResumeRunner. */
function rig(opts: { inWorld?: boolean } = {}) {
  const life = new SessionLifecycle();
  life.noteEnterWorldRequested(0x50000001);
  if (opts.inWorld !== false) life.noteWorldEntered(Date.now());
  const doc = new FakeDoc();
  const net = new FakeNet();
  const connects: number[] = [];
  const holds: Array<[string, number]> = [];
  const runner = new ResumeRunner({
    lifecycle: life, connect: () => connects.push(Date.now()), online: net,
    visibility: documentVisibilitySource(doc), onHold: (p, ms) => holds.push([p, ms]), now: () => Date.now(),
  });
  const env: HiddenCloseEnv = {
    hidden: () => doc.visibilityState === 'hidden', now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  };
  const pageHideClose = new PageHideClose(env);
  doc.addEventListener('visibilitychange', () => { if (doc.visibilityState === 'visible') pageHideClose.visible(); });
  /** main.ts scheduleResume: `afterSleep` from the cause, or from a stop after the drop (reported 'stopped'). */
  const scheduleResume = (endCause: string, stoppedMs = 0): boolean => {
    const stoppedAfter = !sleepDrop(endCause) && stoppedAfterDrop(stoppedMs);
    const delay = life.nextResumeDelay({ afterSleep: sleepDrop(endCause) || stoppedAfter, now: Date.now() });
    if (delay === null) { runner.cancel(); return false; }
    if (stoppedAfter) holds.push(['stopped', stoppedMs]);
    runner.schedule(delay);
    return true;
  };
  /** The connection's 'disconnected' event, `deliveredLateMs` after the connection handled it. */
  const disconnected = (endCause: string, closeCode = 1006, deliveredLateMs = 0) => {
    const event = { type: 'disconnected', endCause, closeCode, everOpened: true, deliberate: false } as const;
    pageHideClose.ended((_pageHideDrop, heldLateMs) => {
      life.noteDisconnected();
      scheduleResume(endCause, Math.max(deliveredLateMs, heldLateMs));
    }, pageHideCloseOpts(event));
  };
  return { life, doc, net, runner, connects, holds, disconnected };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('stoppedAfterDrop: the same 40 s threshold as the connections\' ThreadStallClock', () => {
  it('a stop longer than THREAD_STALL_MIN_MS counts; shorter, none or junk does not', () => {
    expect(stoppedAfterDrop(459_081)).toBe(true);
    expect(stoppedAfterDrop(THREAD_STALL_MIN_MS + 1)).toBe(true);
    expect(stoppedAfterDrop(THREAD_STALL_MIN_MS)).toBe(false);
    expect(stoppedAfterDrop(30_000)).toBe(false);
    for (const v of [0, undefined, null, NaN]) expect(stoppedAfterDrop(v)).toBe(false);
    expect(sleepDrop('socket_closed', 459_081)).toBe(true);
    expect(sleepDrop('socket_closed', 1_000)).toBe(false);
    expect(sleepDrop('client_suspended')).toBe(true);
  });
});

describe('the trace\'s order: close handled at once, then the machine sleeps', () => {
  it('the hidden-close hold runs 7.6 min late: no attempt while hidden (dark wake), one when shown', () => {
    const { life, doc, runner, connects, holds, disconnected } = rig();
    disconnected('socket_closed', 1006);
    sleep(459_081 - HIDDEN_CLOSE_HOLD_MS);
    vi.advanceTimersByTime(HIDDEN_CLOSE_HOLD_MS);
    expect(life.resumingAfterDrop).toBe(true);
    expect(life.holdWhileHidden).toBe(true);
    expect(holds[0][0]).toBe('stopped');
    expect(holds[0][1]).toBeGreaterThan(450_000);
    // Dark wake, still hidden: the attempt is due and waits.
    vi.advanceTimersByTime(RESUME_DELAYS_MS[0]);
    expect(connects).toHaveLength(0);
    expect(runner.heldWhileHidden).toBe(true);
    // Hours of dark wakes later the lid opens.
    for (let i = 0; i < 5; i++) { sleep(17 * 60_000); vi.advanceTimersByTime(1000); }
    expect(connects).toHaveLength(0);
    doc.set('visible');
    expect(connects).toHaveLength(1);
  });

  it('the hold ran in time, then the machine slept through the attempt\'s delay: held too (resume_held stopped)', () => {
    const { life, doc, connects, holds, disconnected } = rig();
    disconnected('socket_closed', 1006);
    vi.advanceTimersByTime(HIDDEN_CLOSE_HOLD_MS);
    expect(life.holdWhileHidden).toBe(false);
    sleep(120_000);
    vi.advanceTimersByTime(RESUME_DELAYS_MS[0]);
    expect(connects).toHaveLength(0);
    expect(life.holdWhileHidden).toBe(true);
    expect(holds.map(([p]) => p)).toEqual(['stopped', 'held']);
    expect(holds[0][1]).toBeGreaterThanOrEqual(120_000);
    doc.set('visible');
    expect(connects).toHaveLength(1);
  });

  it('the end event reaches the page late (worker posted it, then the machine slept): held', () => {
    const { life, connects, disconnected } = rig();
    disconnected('socket_closed', 1006, 459_081);
    vi.advanceTimersByTime(HIDDEN_CLOSE_HOLD_MS + RESUME_DELAYS_MS[0]);
    expect(life.holdWhileHidden).toBe(true);
    expect(connects).toHaveLength(0);
  });

  it('asleep through an offline wait: the \'online\' event after the overdue grace holds the attempt while hidden', () => {
    const { life, doc, net, connects, holds, disconnected } = rig();
    disconnected('socket_closed', 1006);
    vi.advanceTimersByTime(HIDDEN_CLOSE_HOLD_MS);
    net.offline = true;
    vi.advanceTimersByTime(RESUME_DELAYS_MS[0]);
    expect(holds.map(([p]) => p)).toEqual(['offline']);
    sleep(10 * 60_000);
    net.goOnline();
    vi.advanceTimersByTime(RESUME_ONLINE_SETTLE_MS);
    expect(life.holdWhileHidden).toBe(true);
    expect(connects).toHaveLength(0);
    expect(holds.map(([p]) => p)).toEqual(['offline', 'stopped', 'back_online', 'held']);
    doc.set('visible');
    expect(connects).toHaveLength(1);
  });

  it('the same in every resume kind: a char-select drop (and so chargen / enter) holds', () => {
    const { life, doc, connects, disconnected } = rig({ inWorld: false });
    life.noteLoggedOut();
    life.beginCharSelectResume('1');
    disconnected('socket_closed', 1006);
    sleep(300_000);
    vi.advanceTimersByTime(HIDDEN_CLOSE_HOLD_MS + RESUME_DELAYS_MS[0]);
    expect(connects).toHaveLength(0);
    doc.set('visible');
    expect(connects).toHaveLength(1);
  });
});

describe('the inverse: no stop, no hold', () => {
  it('a hidden close with no stop after it still resumes hidden (a blip, a drain cut, a background automation window)', () => {
    const { life, connects, holds, disconnected } = rig();
    disconnected('socket_closed', 1006);
    vi.advanceTimersByTime(HIDDEN_CLOSE_HOLD_MS + RESUME_DELAYS_MS[0]);
    expect(life.holdWhileHidden).toBe(false);
    expect(connects).toHaveLength(1);
    expect(holds).toEqual([]);
  });

  it('a short throttle gap (30 s late, under 40 s) holds nothing', () => {
    const { life, connects, holds, disconnected } = rig();
    disconnected('socket_closed', 1006, 30_000);
    sleep(30_000);
    vi.advanceTimersByTime(HIDDEN_CLOSE_HOLD_MS);
    sleep(30_000);
    vi.advanceTimersByTime(RESUME_DELAYS_MS[0]);
    expect(life.holdWhileHidden).toBe(false);
    expect(connects).toHaveLength(1);
    expect(holds).toEqual([]);
  });

  it('a visible tab is never held, stop or not', () => {
    const { doc, connects, disconnected } = rig();
    doc.visibilityState = 'visible';
    disconnected('socket_closed', 1006);
    sleep(120_000);
    vi.advanceTimersByTime(RESUME_DELAYS_MS[0]);
    expect(connects).toHaveLength(1);
  });

  it('a long offline wait that ends inside its grace is not a stop', () => {
    const { life, net, connects, disconnected } = rig();
    disconnected('socket_closed', 1006);
    vi.advanceTimersByTime(HIDDEN_CLOSE_HOLD_MS);
    net.offline = true;
    vi.advanceTimersByTime(RESUME_DELAYS_MS[0] + 60_000);
    net.goOnline();
    vi.advanceTimersByTime(RESUME_ONLINE_SETTLE_MS);
    expect(life.holdWhileHidden).toBe(false);
    expect(connects).toHaveLength(1);
  });

  it('noteThreadStopped outside a resume changes nothing; the sleep mark ends with the resume', () => {
    const life = new SessionLifecycle();
    life.noteEnterWorldRequested(0x50000001);
    life.noteWorldEntered(Date.now());
    life.noteThreadStopped();
    life.noteDisconnected();
    expect(life.nextResumeDelay({ now: Date.now() })).toBe(RESUME_DELAYS_MS[0]);
    expect(life.holdWhileHidden).toBe(false);
    life.noteThreadStopped();
    expect(life.holdWhileHidden).toBe(true);
    life.noteWorldEntered(Date.now());
    expect(life.holdWhileHidden).toBe(false);
  });

  it('a stop found while the resume already holds reports no second \'stopped\'', () => {
    const { connects, holds, disconnected } = rig();
    disconnected('client_suspended', 1006);
    vi.advanceTimersByTime(HIDDEN_CLOSE_HOLD_MS);
    sleep(120_000);
    vi.advanceTimersByTime(RESUME_DELAYS_MS[0]);
    expect(connects).toHaveLength(0);
    expect(holds.map(([p]) => p)).toEqual(['held']);
  });
});

describe('sweep: a quiet login retry inside a resume attempt (main.ts ProvenLoginRetry / case retry)', () => {
  /** An attempt was let through (the tab was visible), then refused; main.ts scheduled its 3 s retry. */
  function attemptRefused() {
    const r = rig();
    r.doc.visibilityState = 'visible';
    r.disconnected('socket_closed', 1006);
    vi.advanceTimersByTime(RESUME_DELAYS_MS[0]);
    expect(r.connects).toHaveLength(1);
    r.doc.set('hidden');
    return r;
  }

  it('the machine slept through the retry\'s wait, tab hidden: the runner takes it over and holds it until shown', () => {
    const { life, doc, runner, connects, holds } = attemptRefused();
    expect(runner.retryRanLate(5 * 60_000)).toBe(true);
    expect(life.holdWhileHidden).toBe(true);
    vi.advanceTimersByTime(0);
    expect(runner.heldWhileHidden).toBe(true);
    expect(connects).toHaveLength(1);
    expect(holds.map(([p]) => p)).toEqual(['stopped', 'held']);
    doc.set('visible');
    expect(connects).toHaveLength(2);
  });

  it('a retry in time, a visible tab, or no resume: the caller retries as before', () => {
    const a = attemptRefused();
    expect(a.runner.retryRanLate(3_500)).toBe(false);
    expect(a.life.holdWhileHidden).toBe(false);
    const b = attemptRefused();
    b.doc.set('visible');
    expect(b.runner.retryRanLate(5 * 60_000)).toBe(false);
    const c = rig();
    expect(c.runner.retryRanLate(5 * 60_000)).toBe(false);
    expect(c.life.holdWhileHidden).toBe(false);
  });
});

describe('the worker\'s end event carries its own time (NetWorkerClient snapAgeMs)', () => {
  it('an event posted 60 s before the page received it reads snapAgeMs 60000: a stop after the drop', () => {
    let deliver: ((ev: { data: unknown }) => void) | null = null;
    const client = new NetWorkerClient({
      postMessage: () => {},
      addEventListener: (_t: string, fn: (ev: { data: unknown }) => void) => { deliver = fn; },
    } as never, 'wss://bridge.example');
    let ageAtEvent: number | null | undefined;
    client.on(() => { ageAtEvent = client.getDiagnostics().snapAgeMs; });
    const at = Date.now();
    sleep(60_000);
    deliver!({ data: { t: 'event', event: { type: 'disconnected', endCause: 'socket_closed', closeCode: 1006 }, snap: { connected: false, link: { connected: false, secondsSinceLastPacket: 0 }, at, loss: 0 } } });
    expect(ageAtEvent).toBe(60_000);
    expect(stoppedAfterDrop(ageAtEvent ?? 0)).toBe(true);
  });
});

describe('resume_held \'stopped\' telemetry', () => {
  it('carries heldMs = the stop; the bridge keeps it', () => {
    const sent: PreworldEvent[] = [];
    const r = new PreworldReporter({
      endpoint: 'https://bridge.example/client-preworld', build: 'abc1234', era: () => 'eor', server: () => 'frostface',
      screen: () => 'resuming', now: () => 1000, trace: 'd93553dd6cb16f3b',
      send: (_url, raw) => sent.push(JSON.parse(raw) as PreworldEvent),
    });
    r.resumeHeld('stopped', 459_081.4);
    expect(sent[0]).toMatchObject({ outcome: 'resume_held', token: 'stopped', heldMs: 459_081 });
    expect(sanitizeClientPreworld(sent[0])).toMatchObject({ outcome: 'resume_held', token: 'stopped', heldMs: 459_081 });
  });
});

/**
 * BUG.resume-open-timeout-after-sleep — production 2026-12-25 (trace
 * 4c7b6ac0441bc379, Chrome on a Mac, end of retail, tab hidden): an in-world
 * socket_closed drop handled with no stop, resume attempts from the hidden
 * tab, then the machine slept while an attempt's socket opened. Its 15 s open
 * timeout ran at openMs 571751, and the next two attempts went from the hidden
 * tab (no network on those dark wakes, so nothing logged in; with it, the
 * character would have been). The runner now reads a failed attempt's openMs.
 */
describe('a stop while a resume attempt opens its socket', () => {
  /** The attempt in flight fails the way ClientConnection / Connection1999 report it, and main.ts reschedules. */
  const failAttempt = (r: ReturnType<typeof rig>, ev: { openTimedOut?: boolean; openFailed?: boolean; openMs: number }) => {
    r.runner.attemptOpenRanLate(ev);
    const delay = r.life.nextResumeDelay({ afterSleep: false, now: Date.now(), unreachable: true });
    expect(delay).not.toBeNull();
    r.runner.schedule(delay!);
  };

  it('the trace: an open timed out 557 s late, so the next attempt waits while hidden and goes when shown', () => {
    const r = rig();
    r.disconnected('socket_closed', 1006);
    vi.advanceTimersByTime(HIDDEN_CLOSE_HOLD_MS + RESUME_DELAYS_MS[0]);
    expect(r.connects).toHaveLength(1); // hidden, no stop yet: resumes, as designed
    sleep(571_751 - 15_000);
    failAttempt(r, { openTimedOut: true, openMs: 571_751 });
    expect(r.life.holdWhileHidden).toBe(true);
    expect(r.holds[0][0]).toBe('stopped');
    expect(r.holds[0][1]).toBe(571_751 - 15_000);
    for (let i = 0; i < 4; i++) { sleep(17 * 60_000); vi.advanceTimersByTime(20_000); }
    expect(r.connects).toHaveLength(1);
    expect(r.runner.heldWhileHidden).toBe(true);
    r.doc.set('visible');
    expect(r.connects).toHaveLength(2);
  });

  it('an open that timed out on time, or a slow open failure (no timer of ours), holds nothing', () => {
    for (const ev of [{ openTimedOut: true, openMs: 15_002 }, { openTimedOut: true, openMs: 15_000 + THREAD_STALL_MIN_MS }, { openFailed: true, openMs: 571_751 }]) {
      const r = rig();
      r.disconnected('socket_closed', 1006);
      vi.advanceTimersByTime(HIDDEN_CLOSE_HOLD_MS + RESUME_DELAYS_MS[0]);
      failAttempt(r, ev);
      vi.advanceTimersByTime(20_000);
      expect(r.life.holdWhileHidden).toBe(false);
      expect(r.connects).toHaveLength(2);
      expect(r.holds).toEqual([]);
    }
  });

  it('no resume under way: nothing changes', () => {
    const r = rig();
    r.runner.attemptOpenRanLate({ openTimedOut: true, openMs: 600_000 });
    expect(r.life.holdWhileHidden).toBe(false);
    expect(r.holds).toEqual([]);
  });
});
