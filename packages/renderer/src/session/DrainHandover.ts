/**
 * The page's side of a bridge deploy (docs/bridge-handover.md).
 *
 * A deploy drains the old bridge: it keeps its sessions until they end, or
 * until BRIDGE_DRAIN_SECONDS (15 min) when it cuts them. Now it tells every tab
 * as the drain starts ({"bridgeDraining":true,"handover":true,"leftMs":N}), and the tab
 * moves its live session to the new deployment (NetConnection.handover:
 * same session, same character, only the WebSocket changes), at a safe
 * moment only. Safe means nothing a lost packet or a stall could turn into a
 * death: not in a combat stance, no fight on either side for
 * HANDOVER_COMBAT_QUIET_MS, no creature chasing or stuck to the character,
 * not dead, not in portal space or a teleport, no trade, vendor or blocking
 * dialog, no enter-world under way; and all of that for HANDOVER_SAFE_HOLD_MS
 * in a row, so a lull inside a fight doesn't count.
 *
 * The last chance (BUG.handover-hard-cut-in-combat): a session always fighting
 * (a macro, an AI-driven character) never found one and was cut, which means
 * about a minute offline mid-fight and, on some servers, waking up at the
 * lifestone. The swap takes about a second at most and loses nothing, so near
 * the cut it is the better of the two. When the notice says how long is left
 * (`leftMs`), the last stretch before the cut drops the rules that only guard
 * against a stall: first with health at half or more (HANDOVER_LAST_CHANCE_MS),
 * then at any health (HANDOVER_ANY_MOMENT_MS), with no hold time. Entering,
 * portal space and death still wait: each is over in seconds. A bridge that
 * doesn't say (an older one) leaves everything as it was, and a session that
 * still doesn't move takes the drain's hard cut: the page's automatic resume
 * brings it back (reported as 'hard_cut'). A connection that ends well before the
 * cut the notice named (HANDOVER_CUT_SLACK_MS) went for its own reasons: 'dropped'.
 *
 * Telemetry: one 'handover' preworld outcome per move, with how long it took,
 * why ('safe' / 'last_chance' / 'hard_cut' / 'dropped'), what stood in the way of a safe
 * moment (`blockers`, the last two) and how ('adopt': the socket moved; 'relogin':
 * the resume logged back in), and `yieldedMs` when a running macro held for it.
 *
 * A running macro (agent/RoutineEngine.ts) is always fighting, so it never
 * found a safe moment and always took the hard cut (Coldeve, 2026-11-07 22:41Z
 * and 00:26Z: three macro tabs each deploy). While a handover is wanted
 * (yieldWanted: draining, the bridge can hand over, and no more than
 * HANDOVER_YIELD_MAX_MS since the notice) the macro yields: it finishes its
 * fight, starts nothing new, goes to peace and holds still, so the safe moment
 * comes; it tells this class so (noteYield). None of the safety rules above
 * change for it. A last-chance move asks nothing of it: no yield, no pause.
 */
import type { HandoverResult } from '@ac/network';
import type { HandoverPath, HandoverReason } from '../telemetry/PreworldReporter.js';
import { HANDOVER_RETRY_MS } from './RetryPolicy.js';

/** A drop this near the cut the bridge named (ms) is the cut: `leftMs` was minutes ago, and the close takes a moment to arrive. */
export const HANDOVER_CUT_SLACK_MS = 10_000;

/** What the page knows about the character's situation right now. */
export interface HandoverSafety {
  /** In the world (false: at character select, where there's nothing to lose). */
  inWorld: boolean;
  /** An enter-world request or an automatic resume is under way. */
  entering: boolean;
  /** A combat stance (melee, missile, magic) rather than peace. */
  combatStance: boolean;
  dead: boolean;
  /** Portal space is up, or the server announced a teleport that hasn't landed. */
  portalSpace: boolean;
  trade: boolean;
  vendor: boolean;
  /** A blocking window (a confirmation, a popup, a message, a book), or null. */
  dialog: string | null;
  /** When the character last attacked or was attacked (either notification), on the host's clock; null: never. */
  lastCombatAt: number | null;
  /** Creatures chasing, facing to attack, or stuck to the character. */
  hostilesSeeking: number;
  /** Health as a fraction of its maximum; null: not known. Read only for the last chance. */
  healthFraction: number | null;
}

/** No attack either way for this long before a handover. */
export const HANDOVER_COMBAT_QUIET_MS = 15_000;
/** Safe this long in a row before the handover starts. */
export const HANDOVER_SAFE_HOLD_MS = 2_000;
/** How often the page looks. */
export const HANDOVER_POLL_MS = 500;
/**
 * A running macro holds for the handover for at most this long after the drain notice; after that it carries on, and
 * a session that still finds no safe moment takes the drain's hard cut as before. A calm macro needs the quiet period
 * plus the hold (about 17 s) after its last fight.
 */
export const HANDOVER_YIELD_MAX_MS = 120_000;
/**
 * With this long or less until the bridge's cut, a fight, a trade, a shop or a dialog no longer holds the move, if
 * health is at HANDOVER_HEALTHY or more. A failed try has room for the first four HANDOVER_RETRY_MS waits (110 s).
 */
export const HANDOVER_LAST_CHANCE_MS = 150_000;
/**
 * With this long or less, not at low health either. Less HANDOVER_SPREAD_MS that is still 60 s before the cut, so a
 * hidden tab whose timers the browser runs once a minute looks at least once.
 */
export const HANDOVER_ANY_MOMENT_MS = 90_000;
/** Each page starts both up to this much later, at random, so a deploy's sessions don't all move in the same second. */
export const HANDOVER_SPREAD_MS = 30_000;
/** Health at or above this fraction can take a second's delay. */
export const HANDOVER_HEALTHY = 0.5;

export type HandoverBlocker =
  | 'entering' | 'dead' | 'portal_space' | 'combat_stance' | 'recent_combat' | 'hostile' | 'trade' | 'vendor' | 'dialog';

/** The blockers the last chance keeps: the session is between two states, for seconds only. */
const ALWAYS_BLOCKS: ReadonlySet<HandoverBlocker> = new Set<HandoverBlocker>(['entering', 'portal_space', 'dead']);

/** Everything that makes now unsafe, the weightiest first; empty when it is safe. */
export function handoverBlockers(s: HandoverSafety, now: number): HandoverBlocker[] {
  const out: HandoverBlocker[] = [];
  if (s.entering) out.push('entering');
  // Before the world (a login's tunnel) as much as in it.
  if (s.portalSpace) out.push('portal_space');
  if (!s.inWorld) return out;
  if (s.dead) out.push('dead');
  if (s.combatStance) out.push('combat_stance');
  if (s.lastCombatAt !== null && now - s.lastCombatAt < HANDOVER_COMBAT_QUIET_MS) out.push('recent_combat');
  if (s.hostilesSeeking > 0) out.push('hostile');
  if (s.trade) out.push('trade');
  if (s.vendor) out.push('vendor');
  if (s.dialog) out.push('dialog');
  return out;
}

/** Why now isn't safe, or null when it is. */
export function handoverBlocker(s: HandoverSafety, now: number): HandoverBlocker | null {
  return handoverBlockers(s, now)[0] ?? null;
}

export interface DrainHandoverHost {
  safety(): HandoverSafety;
  /** NetConnection.handover(): answered through onResult. */
  handover(): void;
  /** `yieldedMs`: a running macro held this long for the move (absent: none held). `blockers`: what made it unsafe. */
  report(r: { reason: HandoverReason; path: HandoverPath; ms: number; token?: string | null; yieldedMs?: number; blockers?: HandoverBlocker[] }): void;
  now(): number;
  /** 0 to 1, for HANDOVER_SPREAD_MS (Math.random). */
  random?(): number;
  setInterval?(fn: () => void, ms: number): unknown;
  clearInterval?(t: unknown): void;
  log?(text: string): void;
}

export class DrainHandover {
  /** The session's bridge is draining (a deploy). */
  private draining = false;
  /** When the drain notice arrived (host clock). */
  private drainingAt = 0;
  /** It can hand sessions over (it said so). */
  private capable = false;
  /** When the bridge cuts what is left (host clock); null: it didn't say. */
  private cutAt: number | null = null;
  /** This page's share of HANDOVER_SPREAD_MS. */
  private spreadMs = 0;
  /** The last chance began: the retry schedule started over for it. */
  private lastChance = false;
  private inFlight = false;
  private startedAt = 0;
  /** What was in the way when the attempt began (empty: a safe moment), and at the last look. */
  private overrode: HandoverBlocker[] = [];
  private lastBlockers: HandoverBlocker[] = [];
  private safeSince: number | null = null;
  private failures = 0;
  private nextTryAt = 0;
  private timer: unknown = null;
  /** The session ended while its bridge drained: the resume's arrival is reported (why, and since when). */
  private dropped: { at: number; reason: HandoverReason; yieldedMs: number | null; blockers: HandoverBlocker[] } | null = null;
  /** A running macro started holding for this drain's handover at (host clock), and stopped (or the handover began) at. */
  private yieldFrom: number | null = null;
  private yieldTo: number | null = null;

  constructor(private readonly host: DrainHandoverHost) {}

  /** A handover is under way. */
  get busy(): boolean { return this.inFlight; }
  get isDraining(): boolean { return this.draining; }
  /**
   * How long the bridge has been draining with the session still on it, or null when it isn't.
   * Read by the world_left report (WorldReporter drainWaitMs), so a session that never found a safe
   * moment and then closed or was cut still says how long it waited (TELEMETRY.freeze-ending-in-close).
   */
  drainingForMs(): number | null {
    return this.draining ? Math.max(0, this.host.now() - this.drainingAt) : null;
  }

  /**
   * A running macro should hold for the handover now: the bridge drains and can hand the session over, and it is no
   * more than HANDOVER_YIELD_MAX_MS since the notice (or a safe moment's attempt is under way). Players not running one are
   * never held: nothing else reads this.
   */
  yieldWanted(): boolean {
    if (!this.draining || !this.capable) return false;
    // A last-chance move goes on under the fight: the macro doesn't stop for it.
    if (this.inFlight) return this.overrode.length === 0;
    return this.host.now() - this.drainingAt < HANDOVER_YIELD_MAX_MS;
  }

  /** The running macro started (true) or stopped (false) holding for the handover: reported as `yieldedMs`. */
  noteYield(on: boolean): void {
    const now = this.host.now();
    if (on) {
      if (!this.draining || this.yieldFrom !== null) return;
      this.yieldFrom = now;
      this.host.log?.('the running macro is holding for the handover');
    } else if (this.yieldFrom !== null && this.yieldTo === null) {
      this.yieldTo = now;
    }
  }

  /** How long a running macro held for this drain's handover, up to the attempt (or until now); null: none did. */
  private yieldedMs(): number | null {
    if (this.yieldFrom === null) return null;
    // Never past the cap: a macro mid-step there lets go at its next step, but the yield ended at the cap.
    const end = Math.min(this.yieldTo ?? this.host.now(), this.drainingAt + HANDOVER_YIELD_MAX_MS);
    return Math.max(0, end - this.yieldFrom);
  }

  /**
   * The session's bridge started draining (`handover`: it can hand the session over; `leftMs`: how long until it cuts
   * what is left, null when it didn't say). A notice read late (a frozen tab) puts the cut later than it is, never sooner.
   */
  onDraining(handover: boolean, leftMs: number | null = null): void {
    if (leftMs !== null) this.cutAt = this.host.now() + leftMs;
    if (this.draining && this.capable === handover) return;
    if (!this.draining) {
      this.drainingAt = this.host.now();
      this.yieldFrom = null;
      this.yieldTo = null;
      this.spreadMs = Math.min(1, Math.max(0, (this.host.random ?? Math.random)())) * HANDOVER_SPREAD_MS;
    }
    this.draining = true;
    this.capable = handover;
    this.safeSince = null;
    this.failures = 0;
    this.nextTryAt = 0;
    this.lastChance = false;
    this.lastBlockers = [];
    this.host.log?.(handover ? 'the bridge is draining: handing the session over at the next safe moment'
      : 'the bridge is draining and can\'t hand sessions over: staying until it closes');
    if (handover && this.timer === null) {
      this.timer = (this.host.setInterval ?? ((fn, ms) => setInterval(fn, ms)))(() => this.tick(), HANDOVER_POLL_MS);
    }
  }

  /**
   * How far the last chance goes now: 'healthy' = whatever is going on, with health at HANDOVER_HEALTHY or more;
   * 'any' = at any health; null = not near the cut. Past the cut (a computer that slept through it) it is null again:
   * the old bridge has closed the socket and the page's resume has the session.
   */
  private lastChanceNow(now: number): 'healthy' | 'any' | null {
    if (this.cutAt === null) return null;
    const left = this.cutAt - now;
    if (left <= 0) return null;
    if (left + this.spreadMs <= HANDOVER_ANY_MOMENT_MS) return 'any';
    return left + this.spreadMs <= HANDOVER_LAST_CHANCE_MS ? 'healthy' : null;
  }

  /** One look: hand over once it has been safe for HANDOVER_SAFE_HOLD_MS, or as the last chance allows. */
  tick(): void {
    if (!this.draining || !this.capable || this.inFlight) return;
    const now = this.host.now();
    const last = this.lastChanceNow(now);
    if (last && !this.lastChance) {
      // Earlier failures (or giving up on them) don't keep the last chance waiting.
      this.lastChance = true;
      this.failures = 0;
      this.nextTryAt = 0;
    }
    if (now < this.nextTryAt) return;
    const safety = this.host.safety();
    const blockers = handoverBlockers(safety, now);
    this.lastBlockers = blockers;
    if (blockers.length) this.safeSince = null;
    else this.safeSince ??= now;
    if (last) {
      if (blockers.some((b) => ALWAYS_BLOCKS.has(b))) return;
      if (blockers.length && last === 'healthy' && (safety.healthFraction ?? 0) < HANDOVER_HEALTHY) return;
    } else if (this.safeSince === null || now - this.safeSince < HANDOVER_SAFE_HOLD_MS) return;
    this.inFlight = true;
    this.overrode = blockers;
    this.startedAt = now;
    // A macro's hold counts up to here: what follows is the move itself.
    if (this.yieldFrom !== null && this.yieldTo === null) this.yieldTo = now;
    this.host.log?.(blockers.length ? `the old bridge closes in ${Math.round((this.cutAt! - now) / 1000)} s: handing the session over now (${blockers.join(', ')})`
      : 'safe moment: handing the session over to the new bridge');
    this.host.handover();
  }

  /** The connection's answer ('handover' event). */
  onResult(r: HandoverResult): void {
    if (!this.inFlight) return;
    this.inFlight = false;
    this.safeSince = null;
    const yielded = this.yieldedMs();
    const y = yielded !== null ? { yieldedMs: yielded } : {};
    const reason: HandoverReason = this.overrode.length ? 'last_chance' : 'safe';
    const b = this.overrode.length ? { blockers: this.overrode } : {};
    if (r.ok) {
      this.host.log?.(`handed over in ${r.ms} ms${yielded !== null ? ` (the macro held ${Math.round(yielded / 1000)} s for it)` : ''}`);
      this.host.report({ reason, path: 'adopt', ms: r.ms, ...y, ...b });
      this.stop();
      return;
    }
    const token = `${r.stage}_${r.reason}`.replace(/[^A-Za-z0-9_]/g, '_');
    this.host.log?.(`handover failed at ${r.stage}: ${r.reason}${r.released ? ' (the session ended: resuming)' : ''}`);
    this.host.report({ reason, path: 'adopt', ms: r.ms, token, ...y, ...b });
    if (r.released) {
      // The session is gone; the resume brings it back and is reported from where this began.
      const blockers = this.overrode;
      this.stop();
      this.dropped = { at: this.startedAt, reason, yieldedMs: yielded, blockers };
      return;
    }
    if (this.failures >= HANDOVER_RETRY_MS.length) {
      if (this.cutAt !== null) {
        this.host.log?.('the handover keeps failing: trying again shortly before this bridge closes');
        this.nextTryAt = Infinity;
        return;
      }
      this.host.log?.('giving up on the handover: staying on this bridge until it closes');
      this.stop();
      return;
    }
    this.nextTryAt = this.host.now() + HANDOVER_RETRY_MS[this.failures++];
  }

  /**
   * The session ended (not deliberately) while draining, and the resume follows: the hard cut, unless the notice said when
   * that comes and this is well before it (the player's network, a sleeping laptop, the game server: 'dropped').
   */
  onSessionDropped(): void {
    const early = this.cutAt !== null && this.cutAt - this.host.now() > HANDOVER_CUT_SLACK_MS;
    if (this.draining && !this.dropped) this.dropped = { at: this.host.now(), reason: early ? 'dropped' : 'hard_cut', yieldedMs: this.yieldedMs(), blockers: this.lastBlockers };
    this.stop();
  }

  /** Back in the world after a resume: report a move that came by re-login. */
  onEnteredWorld(): void {
    const d = this.dropped;
    this.dropped = null;
    if (d) this.host.report({ reason: d.reason, path: 'relogin', ms: this.host.now() - d.at, ...(d.yieldedMs !== null ? { yieldedMs: d.yieldedMs } : {}), ...(d.blockers.length ? { blockers: d.blockers } : {}) });
  }

  /** A deliberate logout, a launcher return, giving up: nothing to report. */
  reset(): void {
    this.dropped = null;
    this.stop();
  }

  private stop(): void {
    this.draining = false;
    this.capable = false;
    this.cutAt = null;
    this.lastChance = false;
    this.overrode = [];
    this.lastBlockers = [];
    this.inFlight = false;
    this.safeSince = null;
    this.yieldFrom = null;
    this.yieldTo = null;
    if (this.timer !== null) (this.host.clearInterval ?? ((t) => clearInterval(t as ReturnType<typeof setInterval>)))(this.timer);
    this.timer = null;
  }
}
