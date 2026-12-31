/**
 * BUG.movetostate-burst-abuse-close — one `move_limiter` client_world event the first time in a world session that an
 * outgoing limiter engages: MovementSync's MoveToState budget or identical-repeat cap, or the connection's SendPacer.
 * Normal play never engages any of them; the 2026-11-10 flood (about one MoveToState per frame for ~1.9 s, an agent's
 * macro running) did, and its source was not found from the code. The event carries what was sending: the MoveToStates
 * in the last 500 ms, the movement-state fields that kept changing between consecutive sends, the MovementSync paths
 * that sent them, the inputs the recent movement events came from, the frame rate, and whether a routine ran.
 * Closed vocabularies and counts only: no text, no names (the bridge checks each field: clientWorld.ts
 * sanitizeClientMoveLimiter).
 *
 * BUG.pacer-burst-telemetry (2026-11-16) — a pacer engagement on Seedsow (trace 4b166f6470f68817, txPaced=129) carried
 * an empty movement snapshot: movement was not the burst, and nothing said what was. A pacer event now names what the
 * pacer held (SendPacer.pacedStats: the most-held message labels, the largest synchronous burst, the drain time, what
 * still waits) and whether an agent was attached to the tab (Claude on for it, or the ?agent API).
 *
 * TELEM.move-limiter-stall-context (2026-12-18) — two of three prod `budget` events read fps=1 with alternating
 * key_down / key_up sources, one 31 s after a portal. The reading (a page drawing about one frame a second let queued
 * key events out in a burst) could not be told from a throttled background tab or a real key flood. The event now
 * carries the frame times around it (RecentFrames: the last interval and the longest of the last 2 s, the gap still
 * open counted), whether the page was hidden, the ms since the last teleport edge or the world entry, and the span of
 * the `recent` sends (a burst let out in one task spans ~0 ms; a real 40/s flood spans most of the 500 ms window).
 * Telemetry only: no limiter changes.
 */
import { WindowCap } from './WindowCap.js';
import { TelemetryOutbox, defaultTelemetrySend, type TelemetrySend } from './TelemetryOutbox.js';
import type { MoveLimiterSnapshot } from '../network/MovementSync.js';
import type { MovementEventSource } from '../scene/CameraController.js';
import type { RoutineDriver, RoutineKind } from './AutomationReporter.js';
import type { PacedStats } from '@ac/network';

export const MOVE_LIMITERS = ['budget', 'repeat', 'pacer'] as const;
export type MoveLimiter = typeof MOVE_LIMITERS[number];

interface Ids { era: string; server: string | null; trace: string; build: string }

export interface MoveLimiterEvent extends Ids {
  outcome: 'move_limiter';
  limiter: MoveLimiter;
  /** MoveToStates sent in the last 500 ms. */
  recent: number;
  /** MovementState fields that differed between consecutive recent MoveToStates. */
  fields: string[];
  /** The MovementSync paths that sent the recent MoveToStates, oldest first. */
  origins: string[];
  /** The inputs the recent movement events came from, oldest first. */
  sources: string[];
  /** BUG.agent-stop-moving-repeat-after-keyup — why each recent agent Stop Moving went out (AgentApi AGENT_STOP_REASONS), oldest first. */
  agentStops: string[];
  fps: number;
  /** The routine running, if any. */
  driver: RoutineDriver | null;
  kind: RoutineKind | null;
  /** Game-message sends the connection's pacer held back so far. */
  txPaced: number | null;
  /** What the pacer held this session: message labels ("f7b1:<action>" / opcode hex) with counts, most first. */
  pacedTop: Array<{ op: string; n: number }> | null;
  /** The most messages submitted in one synchronous run that had a send held. */
  pacedBurst: number | null;
  /** The longest a held queue took to empty (ms; one still emptying counts its time so far), and what still waits. */
  pacedDrainMs: number | null;
  pacedPending: number | null;
  /** An agent attached to the tab (Claude on for it, or the ?agent API). */
  agent: boolean | null;
  /** ms since the last teleport start / end, or since entering the world when there was none (null: unknown). */
  sincePortalMs: number | null;
  /** The last whole frame interval, and the longest of the last FRAME_WINDOW_MS (the gap still open counts), ms. */
  lastFrameMs: number | null;
  maxFrameMs: number | null;
  /** document.visibilityState was 'hidden' (a throttled background tab also reads fps 1). */
  hidden: boolean | null;
  /** ms between the first and the last of the `recent` sends. */
  burstSpanMs: number | null;
}

/** The frame times RecentFrames keeps: intervals that ended in the last 2 s. */
export const FRAME_WINDOW_MS = 2000;

export interface RecentFrameTimes { lastFrameMs: number | null; maxFrameMs: number | null }

/**
 * TELEM.move-limiter-stall-context — the page's recent frame times, for the move_limiter event. main.ts frameStep
 * notes every frame (the background beat too); WorldReporter's own frame histogram stops after the first minute.
 */
export class RecentFrames {
  /** Frame times, oldest first: the start of the oldest interval kept, then every frame since. */
  private readonly at: number[] = [];

  note(now: number): void {
    if (!Number.isFinite(now)) return;
    const a = this.at;
    if (a.length && now < a[a.length - 1]) a.length = 0; // the clock went back: start over
    a.push(now);
    this.trim(now);
  }

  /** Forget the frames (a new world session). */
  reset(): void { this.at.length = 0; }

  /** Drop intervals that ended FRAME_WINDOW_MS or more ago; the last interval stays whatever its age. */
  private trim(now: number): void {
    const a = this.at;
    while (a.length > 2 && now - a[1] >= FRAME_WINDOW_MS) a.shift();
  }

  /**
   * The last whole interval and the longest in the window, the gap since the last frame included (a page that has
   * not drawn for 900 ms reads at least 900). Nulls before the first frame; lastFrameMs null before the second.
   */
  read(now: number): RecentFrameTimes {
    const a = this.at;
    if (!a.length || !Number.isFinite(now)) return { lastFrameMs: null, maxFrameMs: null };
    this.trim(now);
    const n = a.length;
    let max = Math.max(0, now - a[n - 1]);
    for (let i = 1; i < n; i++) max = Math.max(max, a[i] - a[i - 1]);
    return { lastFrameMs: n >= 2 ? Math.round(a[n - 1] - a[n - 2]) : null, maxFrameMs: Math.round(max) };
  }
}

/** A whole non-negative count of ms, or null. */
function ms(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
}

export interface MoveLimiterContext {
  sources: readonly MovementEventSource[];
  /** Why each recent agent Stop Moving went out (CameraController.recentAgentStopReasons); absent: none. */
  agentStops?: readonly string[];
  fps: number;
  routine: { driver: RoutineDriver; kind: RoutineKind } | null;
  txPaced: number | null;
  /** The connection's SendPacer.pacedStats (absent / null: it held nothing). */
  paced?: PacedStats | null;
  agent?: boolean | null;
  /** ms since the last teleport edge or the world entry (WorldReporter.sinceTeleportOrEnterMs); absent / null: unknown. */
  sincePortalMs?: number | null;
  /** The page's recent frame times (RecentFrames.read). */
  frames?: RecentFrameTimes | null;
  hidden?: boolean | null;
}

export interface MoveLimiterReporterOptions {
  endpoint: string | null;
  build: string;
  trace: string;
  era: () => string;
  server: () => string | null;
  /** What else the event says, read when it fires. */
  context: () => MoveLimiterContext;
  now?: () => number;
  send?: TelemetrySend;
}

function safe<T>(f: () => T, fallback: T): T {
  try { return f(); } catch { return fallback; }
}

export class MoveLimiterReporter {
  private readonly outbox: TelemetryOutbox;
  /** One a world session, and again in a session that goes on for hours. */
  private cap = new WindowCap(1);
  private readonly now: () => number;
  /** Limiter engagements this world session (the first is reported). */
  engaged = 0;

  constructor(private readonly opts: MoveLimiterReporterOptions) {
    this.now = opts.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.outbox = new TelemetryOutbox(opts.send ?? defaultTelemetrySend, this.now, true);
  }

  /** A world session began: the next engagement is reported again. */
  sessionStarted(): void {
    this.cap = new WindowCap(1);
    this.engaged = 0;
  }

  /** A limiter engaged; the session's first is posted (and the first after each six hours). Returns whether it posted. */
  engage(limiter: MoveLimiter, snap: MoveLimiterSnapshot): boolean {
    this.engaged++;
    if (!this.cap.take(this.now())) return false;
    const c: MoveLimiterContext = safe(this.opts.context, { sources: [], fps: 0, routine: null, txPaced: null });
    const p = c.paced ?? null;
    const ev: MoveLimiterEvent = {
      outcome: 'move_limiter',
      era: safe(this.opts.era, 'unknown'), server: safe(this.opts.server, null), trace: this.opts.trace, build: this.opts.build,
      limiter,
      recent: snap.recent,
      fields: [...snap.fields],
      origins: [...snap.origins],
      sources: [...c.sources],
      agentStops: [...(c.agentStops ?? [])],
      fps: Math.max(0, Math.round(c.fps)),
      driver: c.routine?.driver ?? null,
      kind: c.routine?.kind ?? null,
      txPaced: c.txPaced,
      pacedTop: p ? p.top.map(({ op, n }) => ({ op, n })) : null,
      pacedBurst: p?.burstMax ?? null,
      pacedDrainMs: p?.drainMaxMs ?? null,
      pacedPending: p?.pending ?? null,
      agent: c.agent ?? null,
      sincePortalMs: ms(c.sincePortalMs),
      lastFrameMs: ms(c.frames?.lastFrameMs),
      maxFrameMs: ms(c.frames?.maxFrameMs),
      hidden: typeof c.hidden === 'boolean' ? c.hidden : null,
      burstSpanMs: ms(snap.spanMs),
    };
    if (!this.opts.endpoint) return true;
    this.outbox.retry();
    this.outbox.post(this.opts.endpoint, JSON.stringify(ev));
    return true;
  }

  /** online → retry; a hidden page sends what waits (keepalive fetch), a leaving one by beacon. */
  install(win: Pick<Window, 'addEventListener'>, doc: Pick<Document, 'addEventListener'> & { visibilityState?: string }): void {
    this.outbox.install(win);
    win.addEventListener('pagehide', () => this.outbox.retry(true));
    doc.addEventListener('visibilitychange', () => { if (doc.visibilityState === 'hidden') this.outbox.retry(true); });
  }
}
