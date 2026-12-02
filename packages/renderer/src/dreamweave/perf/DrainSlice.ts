/**
 * DreamWeave perf (release-frame split, candidate 1): the session gate's
 * backlog drains in budgeted frame slices after a release (`?drainslice=`,
 * dreamweave/perf/perfSwitch.ts; off by default until measured).
 *
 * Without it, a gate release dispatches the held event AND every event
 * queued behind it in one task. After a HUD-first hold that is the login
 * CreateObject (startGame) plus the ~38 objects the server created
 * meanwhile, one long frame. With it, GatedEventQueue (PortalSpaceGate.ts)
 * dispatches only the gating event in the release task; the backlog then
 * dispatches one slice per frame, at least one event per slice, until
 * DRAIN_SLICE_BUDGET_MS has passed. gateFor is still evaluated just before
 * each dispatch, so a queued event can start a new hold.
 *
 * Safety (never strand a login):
 *   - DRAIN_DEADLINE_MS after the release, whatever is left dispatches in
 *     one go;
 *   - every frame wait races a DRAIN_FRAME_FALLBACK_MS timer, so a hidden
 *     tab (no animation frames) still advances;
 *   - a throwing handler is reported and slicing goes on;
 *   - the gate's clear() (a disconnect) cancels the backlog;
 *   - the tunnel never waits for the backlog (owner ruling 2026-12-02).
 *
 * The HUD-first hold (dreamweave/ui/HudFirstBuild.ts) is on by default only
 * when this switch is (so the unsliced burst can never ship by default).
 */
import type { DrainSlicer, DrainSliceStats } from '../../dat/streaming/PortalSpaceGate.js';

/** Events dispatch in a slice until this much time has passed (at least one per slice), ms. */
export const DRAIN_SLICE_BUDGET_MS = 40;
/** From the release, whatever is left of the backlog dispatches in one go after this long, ms. */
export const DRAIN_DEADLINE_MS = 3000;
/** A frame wait gives up on requestAnimationFrame after this long (a hidden tab), ms. */
export const DRAIN_FRAME_FALLBACK_MS = 250;

/**
 * What `window.__ac.drain` reports about the last backlog (the perf tools read
 * this exact shape). Times are performance.now() ms. Before any backlog:
 * events / slices / maxSliceMs / totalMs 0, deadlineFired false, startedAt /
 * endedAt null.
 */
export interface DrainReadings {
  /** 'off': the switch is off (no slicer); 'sliced': the backlog drains in frame slices. */
  mode: 'off' | 'sliced';
  /** Backlog events dispatched (the gating event is not one). */
  events: number;
  /** Slices the backlog ran in (the deadline's drain is part of the slice it fired in). */
  slices: number;
  /** The longest slice, ms. */
  maxSliceMs: number;
  /** From the release to the last slice's end, ms (so far, while it drains). */
  totalMs: number;
  /** The deadline dispatched what was left in one go. */
  deadlineFired: boolean;
  /** The release that started the backlog, or null. */
  startedAt: number | null;
  /**
   * When the backlog ended (the queue emptied, or a queued event began a new
   * hold), or null: none yet, still draining, or dropped by the gate's clear().
   * A release with nothing queued sets startedAt = endedAt (events 0).
   */
  endedAt: number | null;
}

export function emptyDrainReadings(mode: DrainReadings['mode']): DrainReadings {
  return { mode, events: 0, slices: 0, maxSliceMs: 0, totalMs: 0, deadlineFired: false, startedAt: null, endedAt: null };
}

export interface DrainSlicerDeps {
  /** Clock, ms (performance.now). */
  now?: () => number;
  /** requestAnimationFrame; returns a cancel function. */
  requestFrame?: (cb: () => void) => () => void;
  /** setTimeout; returns a cancel function. */
  setTimer?: (cb: () => void, ms: number) => () => void;
  log?: (msg: string) => void;
  /** A backlog handler threw (default console.error). */
  error?: (msg: string, err: unknown) => void;
  budgetMs?: number;
  deadlineMs?: number;
}

/** The slicer GatedEventQueue takes, plus its readings. */
export interface PageDrainSlicer extends DrainSlicer {
  /** `window.__ac.drain`: the last backlog's readings (a copy). */
  readonly readings: DrainReadings;
}

const defaultNow = (): number => performance.now();
const defaultSetTimer = (cb: () => void, ms: number): (() => void) => {
  const id = setTimeout(cb, ms);
  return () => clearTimeout(id);
};
const defaultRequestFrame = (cb: () => void): (() => void) => {
  if (typeof requestAnimationFrame !== 'function') return defaultSetTimer(cb, 16);
  const id = requestAnimationFrame(() => cb());
  return () => cancelAnimationFrame(id);
};

/** The page's slicer (main.ts, when drainSliceOn()). */
export function createDrainSlicer(deps: DrainSlicerDeps = {}): PageDrainSlicer {
  const now = deps.now ?? defaultNow;
  const requestFrame = deps.requestFrame ?? defaultRequestFrame;
  const setTimer = deps.setTimer ?? defaultSetTimer;
  const log = deps.log ?? ((msg: string) => console.log(msg));
  const error = deps.error ?? ((msg: string, err: unknown) => console.error(msg, err));
  let r = emptyDrainReadings('sliced');
  return {
    budgetMs: deps.budgetMs ?? DRAIN_SLICE_BUDGET_MS,
    deadlineMs: deps.deadlineMs ?? DRAIN_DEADLINE_MS,
    now,
    /** One frame wait: requestAnimationFrame, or the fallback timer in a hidden tab (whichever first), as HudFirstBuild's. */
    schedule(cb: () => void): () => void {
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
      cancelRaf = requestFrame(once);
      try {
        cancelTimer = setTimer(once, DRAIN_FRAME_FALLBACK_MS);
      } catch (err) {
        try { cancelRaf(); } catch { /* ignore */ }
        throw err;
      }
      return () => {
        fired = true;
        try { cancelRaf(); } catch { /* ignore */ }
        try { cancelTimer(); } catch { /* ignore */ }
      };
    },
    onSlice(st: DrainSliceStats): void {
      if (st.empty) {
        // Nothing was queued: a backlog of 0 events that ended at its release.
        r = { ...emptyDrainReadings('sliced'), startedAt: st.backlogStartedAt, endedAt: st.endedAt };
        return;
      }
      if (st.first || r.startedAt === null) r = { ...emptyDrainReadings('sliced'), startedAt: st.backlogStartedAt };
      r.events += st.events;
      r.slices++;
      r.maxSliceMs = Math.max(r.maxSliceMs, st.endedAt - st.startedAt);
      r.totalMs = st.endedAt - st.backlogStartedAt;
      if (st.deadline) r.deadlineFired = true;
      if (st.done) {
        r.endedAt = st.endedAt;
        try {
          log(`[AC] session gate backlog: ${r.events} events in ${Math.round(r.totalMs)} ms (${r.slices} slices, max ${Math.round(r.maxSliceMs)} ms${r.deadlineFired ? ', deadline' : ''})`);
        } catch { /* ignore */ }
      }
    },
    onDispatchError(err: unknown): void {
      try { error('[AC] session gate backlog: a handler threw; the backlog goes on', err); } catch { /* ignore */ }
    },
    get readings(): DrainReadings { return { ...r }; },
  };
}

/** `window.__ac.drain` for main.ts's slicer, or the 'off' shape when the switch is off. */
export function drainDebugReadings(slicer: PageDrainSlicer | undefined): DrainReadings {
  return slicer ? slicer.readings : emptyDrainReadings('off');
}
