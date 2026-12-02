/**
 * DreamWeave perf (HUD build split, PRs 2-3): build the gameplay UI (the
 * HUD) before startGame instead of inside it, across frames.
 *
 * Today the login's player CreateObject runs startGame as one synchronous
 * task, and inside it `gameplayUi.enter()` > GameUI.showGame > renderHUD
 * builds the whole HUD (a median 481 ms profiled at a 4x CPU throttle, 28-35%
 * of that frame). With the switch on, the session gate (GatedEventQueue)
 * holds that CreateObject, and every event after it, for a short time:
 *
 *   1. `gateFor` opens the login tunnel the way the streaming gate does
 *      (main.ts: showPortalSpace + tunnelOpenedByGate), so startGame's
 *      showArrivalTunnel skips its own;
 *   2. the build starts after the next paint (never synchronously inside
 *      gateFor, so the tunnel's first frame is drawn before the HUD's cost);
 *   3. the build runs in slices, one per animation frame: its steps (the
 *      `yield`s of GameUI.showGameSteps and main.ts's gameplay UI callback)
 *      run in source order until HUD_SLICE_BUDGET_MS has passed, at least one
 *      step per slice. Each panel appears over the tunnel as its step ends
 *      (the HUD paints above the tunnel layer, as retail's does; owner
 *      ruling 2026-12-01: panel by panel, no hide-until-complete);
 *   4. the hold resolves on the frame AFTER the last step, so the
 *      gate's release (microtasks) dispatches the CreateObject in a task of
 *      its own: startGame never shares a frame with the HUD build. startGame
 *      then runs, and its `gameplayUi.enter()` is a no-op.
 *
 * The hook sits at the two `return null` exits of main.ts's gateFor (no
 * streamed DATs; destination already resident), so the streaming hold keeps
 * priority: when it holds, its own `gameplayUi.enterWhen` shows the HUD.
 *
 * Safety (the arrival ring's #64 lesson: never strand the player in portal
 * space):
 *   - HUD_BUILD_DEADLINE_MS after the hold began, whatever is left of the
 *     build runs synchronously, and the hold resolves on the next frame
 *     (at most HUD_FRAME_FALLBACK_MS later, or the browser's throttled
 *     timer in a hidden tab). Every frame wait races a setTimeout of
 *     HUD_FRAME_FALLBACK_MS, so a hidden tab, where requestAnimationFrame
 *     pauses, still moves on.
 *   - A throw in any step is logged, `onBuildFailed` runs (main.ts: picks up
 *     the chat log and runs the show callback's tail, each part guarded),
 *     and the hold still resolves, with the panels built so far on screen
 *     (a generator cannot resume after a throw).
 *   - A gate clear() (disconnect; endHold from afterRelease), a
 *     GameplayUiShow.reset() (`session` changed) or a newer hold stops the
 *     build before its next slice: no further step runs for a dropped
 *     session. A reset releases the hold only while it is still this
 *     class's (no endHold yet, so no newer hold can exist); a stopped driver
 *     never resolves later, so it cannot release a newer hold.
 *   - If the frame scheduling itself throws, the build runs at once and the
 *     hold resolves (no frame to wait for).
 *
 * OFF BY DEFAULT (HUD_FIRST_DREAMWEAVE_DEFAULT) until the measurement PR.
 * `?hudfirst=0` turns it off on every build; `?hudfirst=1` turns it on only
 * where URL overrides are honoured, in either edition.
 */
import { isDreamWeave } from '../edition.js';
import { urlOverridesEnabled } from '../../config/urlOverrides.js';
import { drainSliceOn } from '../perf/perfSwitch.js';

/** The DreamWeave edition's default: off until measured (design PR 4). `?hudfirst=0` is the kill switch. */
export const HUD_FIRST_DREAMWEAVE_DEFAULT = false;

/**
 * The page's DreamWeave default: HUD_FIRST_DREAMWEAVE_DEFAULT, and only while
 * the gate's backlog drains in slices (`?drainslice=`), so the release's
 * unsliced backlog burst (hud-gpu run 1) can never ship by default.
 */
export function hudFirstDreamWeaveDefault(drainSlice: boolean, hudFirstDefault: boolean = HUD_FIRST_DREAMWEAVE_DEFAULT): boolean {
  return hudFirstDefault && drainSlice;
}

/** From the hold's start, the build is finished synchronously at the latest after this long, ms. */
export const HUD_BUILD_DEADLINE_MS = 1500;
/** A frame wait gives up on requestAnimationFrame after this long (a hidden tab), ms. */
export const HUD_FRAME_FALLBACK_MS = 250;
/** Steps run per frame slice until this much time has passed, ms (as ArrivalRing's ARRIVAL_BUDGET_MS). */
export const HUD_SLICE_BUDGET_MS = 40;

/** The values of `?hudfirst=` that turn it off / on (compared lower-cased). */
const SWITCH_OFF = new Set(['0', 'false', 'off', 'no']);
const SWITCH_ON = new Set(['1', 'true', 'on', 'yes']);

export interface HudFirstInputs {
  /** The page URL's query string. */
  search: string;
  /** isDreamWeave(). */
  dreamWeave: boolean;
  /** urlOverridesEnabled(): a dev server or a VITE_ACJS_URL_OVERRIDES=1 build. */
  urlOverrides: boolean;
  /** The DreamWeave edition's default (HUD_FIRST_DREAMWEAVE_DEFAULT). */
  dreamWeaveDefault?: boolean;
}

/**
 * The switch (the same shape as ArrivalRing's arrivalSliceOn). `?hudfirst=0`
 * (or false/off/no) turns it off on every build. `?hudfirst=1` (or
 * true/on/yes) turns it on only where URL overrides are honoured (either
 * edition). Otherwise: the DreamWeave edition's default, and off upstream.
 */
export function hudFirstOn(i: HudFirstInputs): boolean {
  const raw = new URLSearchParams(i.search).get('hudfirst');
  const v = raw === null ? null : raw.toLowerCase();
  if (v !== null && SWITCH_OFF.has(v)) return false;
  if (v !== null && SWITCH_ON.has(v) && i.urlOverrides) return true;
  return i.dreamWeave ? (i.dreamWeaveDefault ?? HUD_FIRST_DREAMWEAVE_DEFAULT) : false;
}

/**
 * What `window.__ac.hudBuild` reports about the last HUD-first build (the
 * perf tools read this exact shape). Times are performance.now() ms. Before
 * any build: steps / slices / maxSliceMs / buildMs 0, deadlineFired false,
 * startedAt / endedAt null.
 */
export interface HudBuildReadings {
  /** 'off': the switch is off; 'unsliced': the build runs in one task; 'sliced': in budgeted frame slices. */
  mode: 'off' | 'unsliced' | 'sliced';
  /** Build steps run (a step is the code between two yields; an unsliced build is 1). */
  steps: number;
  /** Tasks the steps ran in (frame slices, plus the deadline's drain if it fired). */
  slices: number;
  /** The longest slice, ms. */
  maxSliceMs: number;
  /** From the first step's start to the last step's end, ms (frames between slices included). */
  buildMs: number;
  /** The deadline ran what was left of the build synchronously. */
  deadlineFired: boolean;
  /** When the first step started, or null. */
  startedAt: number | null;
  /** When the build ended (done, or stopped by a throw), or null. */
  endedAt: number | null;
}

export interface HudFirstDeps<E> {
  /** The switch, read once per hold (hudFirstOn in main.ts). */
  on: () => boolean;
  /** `e` is our player's login CreateObject (objectCreate and arrivalCellOf(...) !== null). */
  isLoginArrival: (e: E) => boolean;
  /** gameplayUi.isShown: the HUD is already up (an in-world re-creation, or a streaming hold showed it). */
  isShown: () => boolean;
  /** The gate still holds this event (sessionEventGate.isHolding): false after a clear(). */
  stillWanted: () => boolean;
  /**
   * The gameplay UI's session (GameplayUiShow.sessionId): read when the hold
   * begins; a different value later (a reset: logout, link-dead teardown)
   * ends the build.
   */
  session?: () => number;
  /** Open the login tunnel as the gate does (showPortalSpace; tunnelOpenedByGate = true). */
  openTunnel: () => void;
  /**
   * Start the HUD build (gameplayUi.enterSteps()): its steps, run one per
   * next() call. Anything else (void, null) is a build already done in the call.
   */
  build: () => Iterator<unknown> | null | void;
  /** After a step threw: a guarded recovery (main.ts: the chat log and the show callback's tail). */
  onBuildFailed?: () => void;
  /** Clock, ms (performance.now). */
  now?: () => number;
  /** requestAnimationFrame; returns a cancel function. */
  requestFrame?: (cb: () => void) => () => void;
  /** setTimeout; returns a cancel function. */
  setTimer?: (cb: () => void, ms: number) => () => void;
  log?: (msg: string) => void;
  warn?: (msg: string, err: unknown) => void;
}

const defaultNow = (): number => performance.now();
const defaultRequestFrame = (cb: () => void): (() => void) => {
  if (typeof requestAnimationFrame !== 'function') return defaultSetTimer(cb, 16);
  const id = requestAnimationFrame(() => cb());
  return () => cancelAnimationFrame(id);
};
const defaultSetTimer = (cb: () => void, ms: number): (() => void) => {
  const id = setTimeout(cb, ms);
  return () => clearTimeout(id);
};

/** What a hold's build is, with the switch on (PR 3: budgeted frame slices). */
const MODE_ON: HudBuildReadings['mode'] = 'sliced';

function emptyReadings(mode: HudBuildReadings['mode']): HudBuildReadings {
  return { mode, steps: 0, slices: 0, maxSliceMs: 0, buildMs: 0, deadlineFired: false, startedAt: null, endedAt: null };
}

/** The HUD-first hold (see the file comment). One per page; main.ts's gateFor calls `gateFor`. */
export class HudFirstBuild<E> {
  /** Bumped by every hold: a callback from an older hold does nothing. */
  private generation = 0;
  private readings: HudBuildReadings | null = null;
  /** The gate's current hold is this class's (set by gateFor, cleared by endHold in the gate's afterRelease). */
  private ownHold = false;
  /** Stops the running build at once (endHold): set by run(). */
  private abortRun: (() => void) | null = null;
  private readonly now: () => number;
  private readonly requestFrame: (cb: () => void) => () => void;
  private readonly setTimer: (cb: () => void, ms: number) => () => void;

  constructor(private readonly deps: HudFirstDeps<E>) {
    this.now = deps.now ?? defaultNow;
    this.requestFrame = deps.requestFrame ?? defaultRequestFrame;
    this.setTimer = deps.setTimer ?? defaultSetTimer;
  }

  /** `window.__ac.hudBuild`: the last build's readings (a copy). */
  get debugReadings(): HudBuildReadings {
    if (this.readings) return { ...this.readings };
    let on = false;
    try { on = this.deps.on(); } catch { /* off */ }
    return emptyReadings(on ? MODE_ON : 'off');
  }

  /** The gate is holding for this class (not for the streaming prefetch): its beforeRelease has nothing to fetch. */
  get holdingLogin(): boolean { return this.ownHold; }

  /**
   * The gate's afterRelease: the hold ended (released, or dropped by clear()).
   * Stops a build still running, so a frame callback it left behind can never
   * resolve its promise later, while the gate holds a newer, unrelated event
   * (the queue's release checks only that it is holding). True when the hold
   * was this class's.
   */
  endHold(): boolean {
    const was = this.ownHold;
    this.ownHold = false;
    const abort = this.abortRun;
    this.abortRun = null;
    try { abort?.(); } catch { /* ignore */ }
    return was;
  }

  /**
   * The gate hook: a promise to hold `e` (and everything after it) until the
   * HUD is built, or null. Never throws, and never builds synchronously
   * (unless frame scheduling itself fails).
   */
  gateFor(e: E): Promise<void> | null {
    let session: number | null = null;
    try {
      if (!this.deps.on() || this.deps.isShown() || !this.deps.isLoginArrival(e)) return null;
      session = this.deps.session?.() ?? null;
      // No tunnel, no hold: startGame then opens its own and builds the HUD as before.
      this.deps.openTunnel();
    } catch (err) {
      this.warn('HUD-first hold: not holding (the check or the tunnel threw)', err);
      return null;
    }
    const generation = ++this.generation;
    this.readings = emptyReadings(MODE_ON);
    this.ownHold = true;
    this.log('[AC] HUD-first hold: building the gameplay UI under the login tunnel');
    return new Promise<void>((resolve) => this.run(generation, session, resolve));
  }

  private run(generation: number, session: number | null, resolve: () => void): void {
    let settled = false;
    let cancelFrame: (() => void) | null = null;
    let cancelDeadline: (() => void) | null = null;
    const r = this.readings!;
    const stop = (): void => {
      settled = true;
      try { cancelFrame?.(); } catch { /* ignore */ }
      try { cancelDeadline?.(); } catch { /* ignore */ }
      cancelFrame = cancelDeadline = null;
    };
    const finish = (): void => {
      if (settled) return;
      stop();
      resolve();
    };
    // endHold (the gate's afterRelease, also after a clear()): stop now, and never resolve. The gate has
    // already let go of this promise; resolving it would queue a release in microtasks, and a newer hold
    // started in the same task (clear(), then the next event gated) would be released by it.
    this.abortRun = () => { stop(); };
    /** False (and stops) when this hold is gone: a newer hold, the gate dropped it, or the UI session reset. */
    const current = (): boolean => {
      if (settled) return false;
      if (generation !== this.generation) { stop(); return false; } // superseded: the gate holds a newer event
      let gateHolds = false;
      let sameSession = true;
      try {
        sameSession = session === null || this.deps.session?.() === session;
        gateHolds = this.deps.stillWanted();
      } catch { gateHolds = false; }
      if (!sameSession) {
        // A reset (logout, link-dead teardown): no further step. While the gate's current hold is still this
        // class's (endHold has not run), no newer hold can exist, so release it: a reset need not be followed by
        // a clear() (a stalled session's resume connects before the old socket's close, which is then dropped as
        // stale), and the login must never stay held with no driver. After a clear(), endHold already stopped us.
        this.log('[AC] HUD-first hold: the gameplay UI session was reset; no further build step runs');
        if (this.ownHold) finish(); else stop();
        return false;
      }
      if (!gateHolds) { this.log('[AC] HUD-first hold: dropped (the session ended); no further build step runs'); finish(); return false; }
      return true;
    };
    /** One frame wait: requestAnimationFrame, or the fallback timer in a hidden tab (whichever first). */
    const nextFrame = (cb: () => void): void => {
      let fired = false;
      let cancelRaf: () => void = () => {};
      let cancelTimer: () => void = () => {};
      const once = (): void => {
        if (fired) return;
        fired = true;
        try { cancelRaf(); } catch { /* ignore */ }
        try { cancelTimer(); } catch { /* ignore */ }
        cb();
      };
      cancelRaf = this.requestFrame(once);
      cancelTimer = this.setTimer(once, HUD_FRAME_FALLBACK_MS);
      cancelFrame = () => { fired = true; cancelRaf(); cancelTimer(); };
    };
    /** The build is over: the hold resolves on the next frame, never in the build's own task. */
    const release = (): void => {
      if (settled) return;
      try { cancelDeadline?.(); } catch { /* ignore */ }
      cancelDeadline = null;
      try {
        nextFrame(() => { if (current()) finish(); });
      } catch (err) {
        this.warn('HUD-first hold: could not wait a frame; releasing now', err);
        finish();
      }
    };
    let begun = false;
    let done = false;
    let steps: Iterator<unknown> | null = null;
    /** One step: the build's start (a void build is its only step), else the iterator's next segment. */
    const step = (): void => {
      if (!begun) {
        begun = true;
        const out = this.deps.build();
        if (out && typeof (out as Iterator<unknown>).next === 'function') steps = out as Iterator<unknown>;
        else { r.steps++; done = true; return; }
      }
      const res = steps!.next();
      r.steps++;
      if (res.done) done = true;
    };
    /** One slice: steps until `budgetMs` has passed (at least one), or all of them. */
    const slice = (budgetMs: number): void => {
      const t0 = this.now();
      const startedAt = r.startedAt ?? t0;
      r.startedAt = startedAt;
      r.slices++;
      try {
        do step(); while (!done && this.now() - t0 < budgetMs);
      } catch (err) {
        done = true;
        this.failed(err);
      } finally {
        const t1 = this.now();
        r.maxSliceMs = Math.max(r.maxSliceMs, t1 - t0);
        if (done) {
          r.endedAt = t1;
          r.buildMs = t1 - startedAt;
          this.log(`[AC] HUD-first hold: built in ${Math.round(r.buildMs)} ms (${r.steps} steps, ${r.slices} slices, max ${Math.round(r.maxSliceMs)} ms${r.deadlineFired ? ', deadline' : ''})`);
        }
      }
    };
    const tick = (): void => {
      if (done || !current()) return;
      slice(HUD_SLICE_BUDGET_MS);
      if (done) release();
      else nextFrame(tick);
    };
    const atDeadline = (): void => {
      cancelDeadline = null;
      if (done || !current()) return;
      r.deadlineFired = true;
      try { cancelFrame?.(); } catch { /* ignore */ }
      slice(Number.POSITIVE_INFINITY);
      release();
    };
    try {
      cancelDeadline = this.setTimer(atDeadline, HUD_BUILD_DEADLINE_MS);
      // Frame 1 paints the tunnel; the slices start in the next frame's callback; the release one frame after the last.
      nextFrame(() => { if (current()) nextFrame(tick); });
    } catch (err) {
      // Scheduling itself failed: build now (the gate is not holding yet, so no current() check) and release.
      this.warn('HUD-first hold: could not schedule the build; building now', err);
      stop();
      if (!done) slice(Number.POSITIVE_INFINITY);
      resolve();
    }
  }

  /** A step threw: log it, then the guarded recovery (the hold still releases). */
  private failed(err: unknown): void {
    this.warn('HUD-first hold: a HUD build step threw; releasing the login with what was built', err);
    try { this.deps.onBuildFailed?.(); } catch (e) { this.warn('HUD-first hold: the recovery after a failed build threw', e); }
  }

  private log(msg: string): void {
    try { (this.deps.log ?? console.log)(msg); } catch { /* ignore */ }
  }

  private warn(msg: string, err: unknown): void {
    try { (this.deps.warn ?? console.warn)(`[AC] ${msg}`, err); } catch { /* ignore */ }
  }
}

/** The page's instance (main.ts): the switch read from the URL and edition once. */
export function createHudFirstBuild<E>(deps: Omit<HudFirstDeps<E>, 'on'>): HudFirstBuild<E> {
  let on: boolean | null = null;
  return new HudFirstBuild<E>({
    ...deps,
    on: () => {
      on ??= hudFirstOn({
        search: typeof location !== 'undefined' ? location.search : '',
        dreamWeave: isDreamWeave(),
        urlOverrides: urlOverridesEnabled(),
        dreamWeaveDefault: hudFirstDreamWeaveDefault(drainSliceOn()),
      });
      return on;
    },
  });
}
