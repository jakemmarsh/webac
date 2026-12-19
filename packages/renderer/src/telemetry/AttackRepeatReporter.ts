/**
 * TELEM.attack-repeat-ended (2026-12-18) — two `client_world` events about a Repeat Attacks chain that ended on the
 * client. Prod AC1999, a bow, Repeat Attacks on: "first shot worked, second shot froze [mid-animation] til i restarted
 * the loop". The code read found the end state (the client's repeat over while the server's Aim / Reload still holds
 * the body: CharacterAnimController.forwardHeldByServer, nothing ends it until the next attack press or movement key)
 * but not which path ended the repeat, and two local repros did not stall. Telemetry only: nothing here changes what
 * the attack does.
 *
 *   attack_repeat_ended — a running repeat (AttackRequestController.repeatAttacking, so at least one attack went out
 *     with the option on) ended for a reason other than its target dying: the path (`reason`, AttackRequest.ts
 *     REPEAT_END_REASONS), the AttackDone / WeenieError code, the mode, the AttackDone {0} count, the count of
 *     CommenceAttacks that came with the one before unanswered (`recommences`, BUG.commence-twice-busy-pin), the ms since the
 *     repeat's last AttackDone / CommenceAttack / send, and the body at that moment (interpreted forward command,
 *     held by the server, motions pending, server control, a MoveTo running). Posted TARGET_DEATH_GRACE_MS later, so
 *     a kill whose AttackDone arrives a moment before the death is not reported.
 *   attack_repeat_stuck — STUCK_CHECK_MS after a repeat ended the body is still in the server's Aim / Reload
 *     (`endedBy: none_yet`), or an attack press / movement key released it after STUCK_RELEASE_MIN_MS
 *     (`endedBy: attack_press | move_key`, `stuckMs` = how long it had been held). The same fields, the body read at
 *     that moment. This is the event that names the bug; the target dying does not suppress it.
 *
 * Closed vocabularies, numbers and booleans only: no names, no object ids (the bridge checks each field:
 * clientWorld.ts sanitizeClientAttackRepeat). At most ENDED_PER_WINDOW + STUCK_PER_WINDOW per CAP_WINDOW_MS per page
 * (the bridge's shared in-world budget is 40 per 10 min per address; portal_used and move_limiter spend it too).
 */
import { TelemetryOutbox, defaultTelemetrySend, type TelemetrySend } from './TelemetryOutbox.js';
import type { RepeatEndInfo, RepeatEndReason } from '../controllers/AttackRequest.js';

/** How long an ended repeat waits for its target's death before it is reported. */
export const TARGET_DEATH_GRACE_MS = 1000;
/** How long after a repeat ended the body is checked for a server-held Aim / Reload. */
export const STUCK_CHECK_MS = 2000;
/** An attack press / movement key that releases a held body sooner than this is a normal reload finishing. */
export const STUCK_RELEASE_MIN_MS = 1000;
export const CAP_WINDOW_MS = 10 * 60_000;
export const ENDED_PER_WINDOW = 6;
export const STUCK_PER_WINDOW = 4;

export const STUCK_ENDED_BY = ['attack_press', 'move_key', 'none_yet'] as const;
export type StuckEndedBy = typeof STUCK_ENDED_BY[number];

/** The player's body, as window.__attackAnimState reads it. */
export interface AttackBodyState {
  /** InterpretedMotionState::forward_command. */
  forward: number | null;
  /** CharacterAnimController.forwardHeldByServer: a server-applied Aim / Reload holds the forward command. */
  heldByServer: boolean | null;
  motionsPending: boolean | null;
  controlledByServer: boolean | null;
  moveToActive: boolean | null;
}

interface Ids { era: string; server: string | null; trace: string; build: string }

export interface AttackRepeatEvent extends Ids {
  outcome: 'attack_repeat_ended' | 'attack_repeat_stuck';
  reason: RepeatEndReason;
  error: number | null;
  mode: 'melee' | 'missile' | 'none';
  shots: number;
  /** CommenceAttacks that arrived with the one before unanswered (RepeatEndInfo.recommences). */
  recommences: number;
  sinceDoneMs: number | null;
  sinceCommenceMs: number | null;
  sinceSentMs: number | null;
  /** The interpreted forward command, lowercase hex. */
  forward: string | null;
  heldByServer: boolean | null;
  motionsPending: boolean | null;
  controlledByServer: boolean | null;
  moveToActive: boolean | null;
  /** attack_repeat_stuck only: ms since the repeat ended, and what released the body (none_yet: still held). */
  stuckMs?: number;
  endedBy?: StuckEndedBy;
}

export interface AttackRepeatReporterOptions {
  endpoint: string | null;
  build: string;
  trace: string;
  era: () => string;
  server: () => string | null;
  /** The body now. */
  body: () => AttackBodyState;
  /** The object is present and not dying (the "did the target die" test). */
  targetAlive: (guid: number) => boolean;
  now?: () => number;
  send?: TelemetrySend;
}

function safe<T>(f: () => T, fallback: T): T {
  try { return f(); } catch { return fallback; }
}

const NO_BODY: AttackBodyState = { forward: null, heldByServer: null, motionsPending: null, controlledByServer: null, moveToActive: null };

interface Ended { at: number; info: RepeatEndInfo; body: AttackBodyState }

export class AttackRepeatReporter {
  private readonly outbox: TelemetryOutbox;
  private readonly now: () => number;
  /** The ended repeat waiting out TARGET_DEATH_GRACE_MS. */
  private pendingEnd: Ended | null = null;
  /** The ended repeat whose body is watched until STUCK_CHECK_MS. */
  private watch: Ended | null = null;
  private readonly endedPosts: number[] = [];
  private readonly stuckPosts: number[] = [];
  /** Events posted / held back by the caps (tests, debugging). */
  posted = 0;
  capped = 0;

  constructor(private readonly opts: AttackRepeatReporterOptions) {
    this.now = opts.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.outbox = new TelemetryOutbox(opts.send ?? defaultTelemetrySend, this.now, true);
  }

  /** A world session began: nothing waits from the last one. */
  sessionStarted(): void {
    this.pendingEnd = null;
    this.watch = null;
  }

  /** AttackRequestDeps.onRepeatEnded: a running repeat ended. */
  ended(info: RepeatEndInfo): void {
    if (this.pendingEnd) this.settleEnd(this.pendingEnd);
    const e: Ended = { at: this.now(), info: { ...info }, body: { ...safe(this.opts.body, NO_BODY) } };
    this.pendingEnd = e;
    this.watch = e;
  }

  /**
   * An attack press or a movement key is about to stand the body still (call before it does). A body the server
   * still held STUCK_RELEASE_MIN_MS after the repeat ended is the stall, released by hand.
   */
  releasing(by: 'attack_press' | 'move_key'): void {
    const w = this.watch;
    if (!w) return;
    const held = this.now() - w.at;
    if (held < STUCK_RELEASE_MIN_MS) {
      // An attack press starts a new attack: its own Aim is not this repeat's. A movement key leaves the pose.
      this.watch = null;
      return;
    }
    const body = safe(this.opts.body, NO_BODY);
    this.watch = null;
    if (body.heldByServer === true) this.postStuck(w, body, held, by);
  }

  /** Once per frame. */
  tick(): void {
    const now = this.now();
    const p = this.pendingEnd;
    if (p && now - p.at >= TARGET_DEATH_GRACE_MS) this.settleEnd(p);
    const w = this.watch;
    if (w && now - w.at >= STUCK_CHECK_MS) {
      this.watch = null;
      const body = safe(this.opts.body, NO_BODY);
      if (body.heldByServer === true) this.postStuck(w, body, now - w.at, 'none_yet');
    }
  }

  /** The grace is over (or another repeat ended): report unless the target died. */
  private settleEnd(e: Ended): void {
    if (this.pendingEnd === e) this.pendingEnd = null;
    if (e.info.target !== 0 && !safe(() => this.opts.targetAlive(e.info.target), true)) return;
    if (!this.allow(this.endedPosts, ENDED_PER_WINDOW)) return;
    this.post({ outcome: 'attack_repeat_ended', ...this.ids(), ...this.fields(e.info, e.body) });
  }

  private postStuck(e: Ended, body: AttackBodyState, heldMs: number, by: StuckEndedBy): void {
    if (!this.allow(this.stuckPosts, STUCK_PER_WINDOW)) return;
    this.post({ outcome: 'attack_repeat_stuck', ...this.ids(), ...this.fields(e.info, body), stuckMs: Math.max(0, Math.round(heldMs)), endedBy: by });
  }

  private ids(): Ids {
    return { era: safe(this.opts.era, 'unknown'), server: safe(this.opts.server, null), trace: this.opts.trace, build: this.opts.build };
  }

  private fields(info: RepeatEndInfo, body: AttackBodyState): Omit<AttackRepeatEvent, 'outcome' | keyof Ids | 'stuckMs' | 'endedBy'> {
    return {
      reason: info.reason,
      error: typeof info.error === 'number' && Number.isInteger(info.error) && info.error >= 0 ? info.error : null,
      mode: info.mode ?? 'none',
      shots: Math.max(0, Math.round(info.shots)),
      recommences: Math.max(0, Math.round(info.recommences ?? 0)),
      sinceDoneMs: info.sinceDoneMs,
      sinceCommenceMs: info.sinceCommenceMs,
      sinceSentMs: info.sinceSentMs,
      forward: typeof body.forward === 'number' ? (body.forward >>> 0).toString(16) : null,
      heldByServer: body.heldByServer,
      motionsPending: body.motionsPending,
      controlledByServer: body.controlledByServer,
      moveToActive: body.moveToActive,
    };
  }

  /** A sliding CAP_WINDOW_MS cap. */
  private allow(times: number[], max: number): boolean {
    const now = this.now();
    while (times.length && now - times[0] >= CAP_WINDOW_MS) times.shift();
    if (times.length >= max) { this.capped++; return false; }
    times.push(now);
    return true;
  }

  private post(ev: AttackRepeatEvent): void {
    this.posted++;
    if (!this.opts.endpoint) return;
    this.outbox.retry();
    this.outbox.post(this.opts.endpoint, JSON.stringify(ev));
  }

  /** online → retry; a hidden page sends what waits (keepalive fetch), a leaving one by beacon. */
  install(win: Pick<Window, 'addEventListener'>, doc: Pick<Document, 'addEventListener'> & { visibilityState?: string }): void {
    this.outbox.install(win);
    win.addEventListener('pagehide', () => this.outbox.retry(true));
    doc.addEventListener('visibilitychange', () => { if (doc.visibilityState === 'hidden') this.outbox.retry(true); });
  }
}
