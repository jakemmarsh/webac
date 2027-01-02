/**
 * TELEM.page-behind — where a page's main thread went while it fell behind the server's messages.
 *
 * Production 2026-12-31 (end of retail, a 4 GB laptop with Intel UHD 600, a visible tab running a routine): `pageLagMs`
 * went 6, 21, 69, 87 s in 15 minutes and the character died fighting on old information. The lag alone does not say what
 * the page was doing instead: drawing, the routine, the messages themselves, or something outside our frame. These are
 * running totals (a few additions a frame); a report carries the difference since the last one.
 */
import { AGENT_PHASES, FRAME_PHASES, ROUTINE_PHASES, type AgentPhase, type FramePhase, type RoutinePhase } from './MainThreadCost.js';
import { WindowCap } from './WindowCap.js';

/** The part of a HandlerMeter this reads: running totals, never reset. */
export interface PageCostMeter {
  readonly pageMs: number;
  readonly pageCalls: number;
  takePeak(): { ms: number; op: string } | null;
}

/** What the main thread did over a window. What the four times leave of `winMs` ran outside them: timers, promises, the browser. */
export interface WindowLoad {
  winMs: number;
  /** Frames drawn, and frameStep's time in them. */
  winFrames: number;
  winFrameMs: number;
  /** Steps run without drawing (BackgroundTicker), and their time. */
  winSteps: number;
  winStepMs: number;
  /** Session events handled (main.ts onSessionEvent; a game message is one or two) and the handlers' time. */
  winNetMsgs: number;
  winNetMs: number;
  /** Streamed-DAT landings. */
  winStreamMs: number;
  /** The window's largest frame phases, whole ms in all (MainThreadCost FRAME_PHASES). */
  winPhaseMs: Partial<Record<FramePhase, number>>;
  /** TELEM.window-automation-parts: the routine's and the agent tick's time in the window by part, whole ms, largest first. */
  winRoutineMs: Partial<Record<RoutinePhase, number>>;
  winAgentMs: Partial<Record<AgentPhase, number>>;
}
export const WINDOW_PHASES_MAX = 5;

interface Totals { at: number; frames: number; frameMs: number; steps: number; stepMs: number; msgs: number; netMs: number; streamMs: number; phases: Float64Array; routine: Float64Array; agent: Float64Array }

export class PageLoad {
  private frames = 0;
  private frameMs = 0;
  private steps = 0;
  private stepMs = 0;
  private readonly phases = new Float64Array(FRAME_PHASES.length);
  private readonly routine = new Float64Array(ROUTINE_PHASES.length);
  private readonly agent = new Float64Array(AGENT_PHASES.length);
  private net: PageCostMeter | null = null;
  private stream: PageCostMeter | null = null;

  setMeters(net: PageCostMeter, stream: PageCostMeter): void { this.net = net; this.stream = stream; }

  /**
   * frameStep ended: `drawn` or the background beat's, its ms, and its ms per phase (FRAME_PHASES order), the routine's
   * per part (ROUTINE_PHASES) and the agent tick's (AGENT_PHASES).
   */
  step(drawn: boolean, ms: number, phaseMs: ArrayLike<number>, routineMs?: ArrayLike<number>, agentMs?: ArrayLike<number>): void {
    if (drawn) { this.frames++; this.frameMs += ms; } else { this.steps++; this.stepMs += ms; }
    for (let i = 0; i < this.phases.length; i++) this.phases[i] += phaseMs[i];
    if (routineMs) for (let i = 0; i < this.routine.length; i++) this.routine[i] += routineMs[i];
    if (agentMs) for (let i = 0; i < this.agent.length; i++) this.agent[i] += agentMs[i];
  }

  get messages(): number { return this.net?.pageCalls ?? 0; }

  /** The longest handler since this was last asked. */
  takePeak(): { ms: number; op: string } | null {
    const a = this.net?.takePeak() ?? null, b = this.stream?.takePeak() ?? null;
    return a && b ? (b.ms > a.ms ? { ms: b.ms, op: `s:${b.op}` } : a) : a ?? (b ? { ms: b.ms, op: `s:${b.op}` } : null);
  }

  mark(at: number): Totals {
    return {
      at, frames: this.frames, frameMs: this.frameMs, steps: this.steps, stepMs: this.stepMs,
      msgs: this.messages, netMs: this.net?.pageMs ?? 0, streamMs: this.stream?.pageMs ?? 0, phases: this.phases.slice(),
      routine: this.routine.slice(), agent: this.agent.slice(),
    };
  }

  since(m: Totals, at: number): WindowLoad {
    const r = (v: number): number => Math.max(0, Math.round(v));
    const largest = <K extends string>(names: readonly K[], now: Float64Array, then: Float64Array): Partial<Record<K, number>> =>
      Object.fromEntries(names.map((p, i) => [p, r(now[i] - then[i])] as const)
        .filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, WINDOW_PHASES_MAX)) as Partial<Record<K, number>>;
    return {
      winMs: r(at - m.at),
      winFrames: this.frames - m.frames, winFrameMs: r(this.frameMs - m.frameMs),
      winSteps: this.steps - m.steps, winStepMs: r(this.stepMs - m.stepMs),
      winNetMsgs: this.messages - m.msgs, winNetMs: r((this.net?.pageMs ?? 0) - m.netMs),
      winStreamMs: r((this.stream?.pageMs ?? 0) - m.streamMs),
      winPhaseMs: largest(FRAME_PHASES, this.phases, m.phases),
      winRoutineMs: largest(ROUTINE_PHASES, this.routine, m.routine),
      winAgentMs: largest(AGENT_PHASES, this.agent, m.agent),
    };
  }
}
export type PageLoadMark = Totals;

/**
 * `behind`: the page is LAG_BEHIND_MS behind; `worse`: LAG_WORSE_MS; `caught_up`: under LAG_CAUGHT_UP_MS again; `left`:
 * the session ended first.
 */
export const LAG_STEPS = ['behind', 'worse', 'caught_up', 'left'] as const;
export type LagStep = typeof LAG_STEPS[number];
export const LAG_BEHIND_MS = 5_000;
export const LAG_WORSE_MS = 30_000;
export const LAG_CAUGHT_UP_MS = 1_000;
/** Looks (one a second) in a row over the threshold: one long task, or the first look after a sleep, is not a page behind. */
export const LAG_LOOKS = 3;
/** Before it falls behind, the window it reports starts at most this long before (twice this at the most). */
export const LAG_WINDOW_MS = 30_000;
/** Times a page may say it fell behind, in any six hours; `worse` and the end follow only a `behind` that went out. */
export const LAG_EPISODES_MAX = 8;
/** One second apart: how far back the count of messages in line can look. */
const LAG_SAMPLES = 600;

export interface LagReport extends WindowLoad {
  step: LagStep;
  /** How old the last message the page handled is now, the most it was since it fell behind, and how long ago that was. */
  lagMs: number;
  lagMaxMs: number;
  lagForMs: number;
  /** Session events handled since the last one handled was posted: how many stood in line before it. */
  lagMsgs: number;
  /** The longest single handler of the window, and its op (`s:` = a streamed-DAT landing). */
  longHandlerMs: number | null;
  longHandlerOp: string | null;
}

/** Watches how far the page is behind, once a second. */
export class LagWatch {
  private base: PageLoadMark;
  private looks = 0;
  private behindAt: number | null = null;
  private worse = false;
  private maxMs = 0;
  private lastMs = 0;
  private readonly samples: Array<{ at: number; msgs: number }> = [];

  constructor(
    private readonly load: PageLoad, at: number, private readonly cap: WindowCap,
    private readonly say: (r: LagReport) => void,
  ) { this.base = load.mark(at); load.takePeak(); }

  look(at: number, lagMs: number | null): void {
    if (lagMs === null) return;
    this.samples.push({ at, msgs: this.load.messages });
    if (this.samples.length > LAG_SAMPLES) this.samples.shift();
    this.lastMs = lagMs;
    if (this.behindAt === null) {
      this.looks = lagMs >= LAG_BEHIND_MS ? this.looks + 1 : 0;
      if (this.looks >= LAG_LOOKS && this.cap.take(at)) {
        this.behindAt = at;
        this.maxMs = lagMs;
        this.worse = false;
        this.report('behind', at);
      } else if (this.looks === 0 && at - this.base.at >= LAG_WINDOW_MS) this.restart(at);
      return;
    }
    if (lagMs > this.maxMs) this.maxMs = lagMs;
    if (!this.worse && lagMs >= LAG_WORSE_MS) { this.worse = true; this.report('worse', at); }
    if (lagMs < LAG_CAUGHT_UP_MS) this.end('caught_up', at);
  }

  /** The session ended: a page still behind says so. */
  left(at: number): void { if (this.behindAt !== null) this.end('left', at); }

  private end(step: 'caught_up' | 'left', at: number): void {
    this.report(step, at);
    this.behindAt = null;
    this.looks = 0;
  }

  private restart(at: number): void { this.base = this.load.mark(at); this.load.takePeak(); }

  private report(step: LagStep, at: number): void {
    const posted = at - this.lastMs;
    const then = this.samples.find((s) => s.at >= posted) ?? this.samples[0];
    const peak = this.load.takePeak();
    this.say({
      step, lagMs: Math.round(this.lastMs), lagMaxMs: Math.round(this.maxMs), lagForMs: Math.round(at - this.behindAt!),
      lagMsgs: then ? this.load.messages - then.msgs : 0,
      ...this.load.since(this.base, at),
      longHandlerMs: peak ? Math.round(peak.ms) : null, longHandlerOp: peak ? peak.op : null,
    });
    this.base = this.load.mark(at);
  }
}
