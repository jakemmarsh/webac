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
 *     (`endedBy: attack_press | move_key`). In both the body must have been in the pose WITHOUT A BREAK for
 *     STUCK_RELEASE_MIN_MS (TELEM.attack-repeat-stuck-unbroken-hold, below). `stuckMs` = ms since the repeat ended
 *     (not the hold's length: that is `heldMs`). The same fields, the body read at
 *     that moment. This is the event that names the bug; the target dying does not suppress it. It also says what
 *     happened since the repeat ended: the server motions applied to the player (`serverMotionsSinceEnd`, the last
 *     one's forward command and movement type, `sinceServerMotionMs`), attacks sent (`attacksSentSinceEnd`), attack
 *     presses and movement-key events (`attackPresses`, `moveKeys`).
 *   attack_repeat_stuck_end — TELEM.attack-repeat-stuck-early-check (2026-12-19): after a `none_yet` the body is
 *     watched on (STUCK_END_WATCH_MS) and how the hold ended is posted once: `server_ready` (a server motion took the
 *     body out of the pose), `attack_press` / `move_key` (the body left the pose within INPUT_RELEASE_WINDOW_MS of
 *     one), `other` (it left the pose with none of those, or another repeat ended first), `still_held` (the watch
 *     ran out), `page_left` (the page was hidden or closed with the body still held). `stuckMs` = ms since the
 *     repeat ended. The same fields and counters, read at that moment.
 *   TELEM.attack-repeat-stuck-trail (2026-12-19): the first new-build stuck event read the body at two moments
 *     only, and the server had sent four motions between them (a Reload 12 ms before the second read), so "held"
 *     was never shown to be one hold. Both stuck events now say so: `heldMs` (how long the body has been in the
 *     server's Aim / Reload without a break, read every frame since the repeat ended), `releases` (times it left
 *     the pose since the end), and `trail`: the last TRAIL_MAX things the server and this client did from
 *     TRAIL_BEFORE_MS before the end until now, oldest first, each `<ms from the end>:<what>` with what =
 *     `m<style>.<forward>.<movement type>` a server motion applied to the player (hex style index and forward
 *     command as sent, 0 = left out), `d<code>` an AttackDone (hex code), `c` a CommenceAttack, `a` an attack
 *     request sent, `x` a CancelAttack sent (and j / q / g / l, below).
 *   TELEM.attack-repeat-stuck-jump-net (2026-12-20): a `reason=jump` stuck event (the server's next shot began
 *     60 ms after the CancelAttack, then no Ready for 873 ms) could not say whether the player ever left the ground
 *     (a server motion drops a jump charge: CommandInterpreter::LoseControlToServer @ 006b3170) or whether the
 *     server's messages had stopped arriving. Every event now carries `airborne` (the body is off the ground at the
 *     read); the stuck events `airMs` (ms off the ground since the repeat ended, read every frame) and `net` (the
 *     connection's bounded diagnostics at the read, as portal_use_failed carries them: rxAgoMs, rxHeld, rxMissing,
 *     stallMs...); and the trail four more marks, read once a frame: `j` a jump charge began, `q` it ended without
 *     the body leaving the ground (dropped or refused), `g` the body left the ground, `l` it landed.
 *   TELEM.attack-repeat-stuck-unbroken-hold (2026-12-20): the stuck rule measured the time since the repeat ENDED,
 *     not how long the body had been held. Prod: a bow repeat ended with the body Ready, the player went to peace
 *     and back, the server's fresh Reload arrived at +1736 and an attack press 18 ms later posted `attack_press
 *     stuckMs=1754 heldMs=0`: a 19 ms hold, no stall. Now a stuck event needs one unbroken hold of
 *     STUCK_RELEASE_MIN_MS (the hold `heldMs` already tracked, read every frame): a press / key that finds a
 *     younger hold posts nothing, and at STUCK_CHECK_MS a body held for less is watched on until that hold is
 *     STUCK_RELEASE_MIN_MS old (then `none_yet`, so at most STUCK_RELEASE_MIN_MS late) or breaks (nothing). A body
 *     held from the end, or from within STUCK_CHECK_MS - STUCK_RELEASE_MIN_MS of it, posts when it did before.
 *   TELEM.attack-repeat-stuck-death (2026-12-21): every recent prod `reason=selection selection=none endedBy=other`
 *     stuck pair of ~5 s had the death motion (`m3d.11.0`: NonCombat 0x3d + Dead 0x40000011) within ~100 ms of the
 *     repeat's end. The player died with the server's Reload applied: death clears the selection (which ends the
 *     repeat), the animation controller stops while dead so the Reload substate stays, and the revive releases it
 *     ~5 s later (ACE's death sequence, Player_Death.cs). Not a combat stall. Both stuck events now carry `dead`
 *     (the player was dead at any read of the body during the watch: CharacterAnimController.dead, the one death
 *     flag), and a `attack_repeat_stuck_end` whose body left the pose on the read where `dead` went from true to
 *     false says `endedBy: revived`. The events are still posted: a stall while alive reads `dead: false`.
 *   Every event also carries `selection` (the kind of object selected when the repeat ended: the NEW selection for
 *   `reason=selection`) and `weapon` / `style` (the combat style's weapon class and its id).
 *
 * Closed vocabularies, numbers and booleans only: no names, no object ids (the bridge checks each field:
 * clientWorld.ts sanitizeClientAttackRepeat). At most ENDED_PER_WINDOW + STUCK_PER_WINDOW per CAP_WINDOW_MS per page
 * (the bridge's shared in-world budget is 40 per 10 min per address; portal_used and move_limiter spend it too).
 */
import { TelemetryOutbox, defaultTelemetrySend, type TelemetrySend } from './TelemetryOutbox.js';
import type { RepeatEndInfo, RepeatEndReason } from '../controllers/AttackRequest.js';
import { boundNetDiagnostics } from '@ac/network';

/** How long an ended repeat waits for its target's death before it is reported. */
export const TARGET_DEATH_GRACE_MS = 1000;
/** How long after a repeat ended the body is checked for a server-held Aim / Reload. */
export const STUCK_CHECK_MS = 2000;
/**
 * A body in the server's Aim / Reload for less than this, without a break, is a normal shot / reload finishing: an
 * attack press / movement key that releases it sooner posts nothing, and neither does the STUCK_CHECK_MS read.
 */
export const STUCK_RELEASE_MIN_MS = 1000;
export const CAP_WINDOW_MS = 10 * 60_000;
export const ENDED_PER_WINDOW = 6;
export const STUCK_PER_WINDOW = 4;
/** How long after a `none_yet` the held body is watched for how the hold ends. */
export const STUCK_END_WATCH_MS = 30_000;
/** A body that leaves the pose this soon after an attack press / movement key was released by it. */
export const INPUT_RELEASE_WINDOW_MS = 250;
/** TELEM.attack-repeat-stuck-trail — how many trail entries a stuck event carries, and how far before the end they reach. */
export const TRAIL_MAX = 20;
export const TRAIL_BEFORE_MS = 4000;
const TRAIL_KEEP = 48;

export const STUCK_ENDED_BY = ['attack_press', 'move_key', 'none_yet', 'server_ready', 'still_held', 'page_left', 'other', 'revived'] as const;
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
  /** TELEM.attack-repeat-stuck-death — CharacterAnimController.dead (left out / null: not known). */
  dead?: boolean | null;
}

/** The jump state now (CharacterAnimController.jumpCharging / .airborne). */
export interface AttackJumpState {
  charging: boolean;
  airborne: boolean;
}

/** The kind of object selected (never which one). */
export const SELECTION_KINDS = ['creature', 'item', 'other', 'none'] as const;
export type SelectionKind = typeof SELECTION_KINDS[number];
/** The weapon class of a combat style (MotionStance, ACE.Entity/Enum/MotionStance.cs). */
export const WEAPON_CLASSES = ['bow', 'crossbow', 'atlatl', 'thrown', 'melee', 'magic', 'peace', 'other'] as const;
export type WeaponClass = typeof WEAPON_CLASSES[number];

/** MotionStance → weapon class: Bow 0x3f, Crossbow 0x41, Atlatl 0x13b, Sling 0x43 / ThrownWeapon 0x47 / ThrownShield 0x13c. */
export function weaponClassOfStyle(style: number | null): WeaponClass | null {
  if (typeof style !== 'number' || !Number.isFinite(style) || style === 0) return null;
  switch (style & 0xffff) {
    case 0x3f: return 'bow';
    case 0x41: return 'crossbow';
    case 0x13b: return 'atlatl';
    case 0x43: case 0x47: case 0x13c: return 'thrown';
    case 0x3c: case 0x3e: case 0x40: case 0x44: case 0x45: case 0x46: return 'melee';
    case 0x49: return 'magic';
    case 0x3d: return 'peace';
    default: return 'other';
  }
}

/** One live non-autonomous server movement applied to the player (ServerObjectManager.onLocalPlayerServerMotion). */
export interface ServerMotionNote {
  /** MovementType: 0 an interpreted state, 6-9 a MoveTo / TurnTo. */
  movementType: number;
  /** The interpreted state's forward command as sent (low 16 bits; 0 = left out, which reads as Ready). */
  forwardCommand: number;
  /** The movement's style index as sent (low 16 bits of the MotionStance; 0 = none). */
  style?: number;
}

interface Ids { era: string; server: string | null; trace: string; build: string }

export interface AttackRepeatEvent extends Ids {
  outcome: 'attack_repeat_ended' | 'attack_repeat_stuck' | 'attack_repeat_stuck_end';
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
  /** The kind of object selected when the repeat ended (the new selection, for reason `selection`). */
  selection: SelectionKind | null;
  /** The combat style when the repeat ended: its weapon class, and its id (lowercase hex of the low 16 bits). */
  weapon: WeaponClass | null;
  style: string | null;
  /** TELEM.attack-repeat-stuck-jump-net: the body is off the ground at the read (null: not known). */
  airborne: boolean | null;
  /** attack_repeat_stuck / _stuck_end only: ms since the repeat ended, and what released the body (none_yet: still held). */
  stuckMs?: number;
  endedBy?: StuckEndedBy;
  /** attack_repeat_stuck / _stuck_end only, all counted since the repeat ended. */
  serverMotionsSinceEnd?: number;
  /** ms since the last server motion applied to the player, before or after the end (null: none this session). */
  sinceServerMotionMs?: number | null;
  /** That motion's forward command as sent (hex; 0 = left out = Ready) and movement type (0 state, 6-9 MoveTo / TurnTo). */
  lastServerForward?: string | null;
  lastServerMoveType?: number | null;
  attacksSentSinceEnd?: number;
  attackPresses?: number;
  moveKeys?: number;
  /** TELEM.attack-repeat-stuck-trail: ms the body has been held without a break, times it left the pose since the end, and the trail. */
  heldMs?: number;
  releases?: number;
  trail?: string;
  /** TELEM.attack-repeat-stuck-jump-net: ms the body was off the ground since the repeat ended, and the connection at the read. */
  airMs?: number;
  /** TELEM.attack-repeat-stuck-death: the player was dead at any read of the body since the repeat ended. */
  dead?: boolean;
  net?: NonNullable<ReturnType<typeof boundNetDiagnostics>>;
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
  /** The kind of the object selected now. */
  selectionKind?: () => SelectionKind;
  /** The player's combat style now (MotionStance id). */
  combatStyle?: () => number | null;
  /** The jump state now, read once a frame (the trail's j / q / g / l marks, `airborne`, `airMs`). */
  jump?: () => AttackJumpState;
  now?: () => number;
  send?: TelemetrySend;
}

function safe<T>(f: () => T, fallback: T): T {
  try { return f(); } catch { return fallback; }
}

const NO_BODY: AttackBodyState = { forward: null, heldByServer: null, motionsPending: null, controlledByServer: null, moveToActive: null };

interface Ended {
  at: number; info: RepeatEndInfo; body: AttackBodyState;
  selection: SelectionKind | null; style: number | null;
  /** Since the repeat ended. */
  serverMotions: number; attacksSent: number; attackPresses: number; moveKeys: number;
  /** The last attack press / movement key since the end. */
  lastInput: { by: 'attack_press' | 'move_key'; at: number } | null;
  /** The last server motion since the end. */
  lastServerAt: number | null;
  /** `none_yet` was posted: the hold's end is still owed (attack_repeat_stuck_end). */
  afterNoneYet: boolean;
  /** The last tick that read the body still held (after `none_yet`). */
  heldSeenAt: number;
  /** When the body's current unbroken hold began (null: not held at the last read), and the times it left the pose. */
  heldFrom: number | null;
  releases: number;
  /** ms the body was off the ground since the end, and the last frame that read it. */
  airMs: number;
  airReadAt: number;
  /** The body read dead at any read since the end, and at the last read. */
  deadSeen: boolean;
  deadLast: boolean;
}

export class AttackRepeatReporter {
  private readonly outbox: TelemetryOutbox;
  private readonly now: () => number;
  /** The ended repeat waiting out TARGET_DEATH_GRACE_MS. */
  private pendingEnd: Ended | null = null;
  /** The ended repeat whose body is watched until STUCK_CHECK_MS (longer while a hold younger than STUCK_RELEASE_MIN_MS runs, and after `none_yet`). */
  private watch: Ended | null = null;
  private readonly endedPosts: number[] = [];
  private readonly stuckPosts: number[] = [];
  private readonly stuckEndPosts: number[] = [];
  /** The last server motion applied to the player this session. */
  private lastServer: { at: number; note: ServerMotionNote } | null = null;
  /** TELEM.attack-repeat-stuck-trail — the last TRAIL_KEEP server motions, attack events and sends this session. */
  private trail: { at: number; what: string }[] = [];
  /** The jump state at the last frame (null: not read yet this session). */
  private lastJump: AttackJumpState | null = null;
  /** The session connection's getDiagnostics (setNetDiagnostics). */
  private netDiagnostics: (() => unknown) | null = null;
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
    this.lastServer = null;
    this.trail = [];
    this.lastJump = null;
  }

  /** The session connection's diagnostics (made after the reporter, again on each connect). Telemetry only. */
  setNetDiagnostics(read: (() => unknown) | null): void {
    this.netDiagnostics = read;
  }

  /** `{ net }` with the connection's bounded diagnostics now, else nothing. */
  private netField(): { net?: AttackRepeatEvent['net'] } {
    if (!this.netDiagnostics) return {};
    try {
      const net = boundNetDiagnostics(this.netDiagnostics());
      return net ? { net } : {};
    } catch { return {}; }
  }

  /** Once a frame: the jump state's changes go on the trail, and a watched end counts its time off the ground. */
  private readJump(): void {
    if (!this.opts.jump) return;
    const j = safe<AttackJumpState | null>(this.opts.jump, null);
    if (!j) return;
    const now = { charging: j.charging === true, airborne: j.airborne === true };
    const was = this.lastJump;
    this.lastJump = now;
    const w = this.watch;
    if (w) {
      const t = this.now();
      if (was?.airborne && now.airborne) w.airMs += Math.max(0, t - w.airReadAt);
      w.airReadAt = t;
    }
    if (!was) return;
    if (!was.charging && now.charging) this.note('j');
    if (!was.airborne && now.airborne) this.note('g');
    else if (was.charging && !now.charging) this.note('q'); // the charge ended with the body still on the ground
    if (was.airborne && !now.airborne) this.note('l');
  }

  private note(what: string): void {
    this.trail.push({ at: this.now(), what });
    if (this.trail.length > TRAIL_KEEP) this.trail.shift();
  }

  /** The server's AttackDone (its code) or CommenceAttack (code null) arrived. Telemetry only. */
  attackEvent(kind: 'done' | 'commence', code: number | null = null): void {
    if (kind === 'commence') this.note('c');
    else this.note(`d${typeof code === 'number' && Number.isInteger(code) && code >= 0 ? (code & 0xffff).toString(16) : '0'}`);
  }

  /** A CancelAttack went out. Telemetry only. */
  cancelSent(): void {
    this.note('x');
  }

  /** A live non-autonomous server movement was applied to the player. Telemetry only. */
  serverMotion(note: ServerMotionNote): void {
    const at = this.now();
    this.lastServer = { at, note: { movementType: note.movementType, forwardCommand: note.forwardCommand } };
    const hex = (v: number | undefined): string => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? (v & 0xffff).toString(16) : '0');
    this.note(`m${hex(note.style)}.${hex(note.forwardCommand)}.${hex(note.movementType & 0xff)}`);
    if (this.watch) { this.watch.serverMotions++; this.watch.lastServerAt = at; }
  }

  /** A TargetedMelee / MissileAttack went out. Telemetry only. */
  attackSent(): void {
    this.note('a');
    if (this.watch) this.watch.attacksSent++;
  }

  /** AttackRequestDeps.onRepeatEnded: a running repeat ended. */
  ended(info: RepeatEndInfo): void {
    if (this.pendingEnd) this.settleEnd(this.pendingEnd);
    this.endHold('other'); // a hold still watched when another repeat ends: its end is not lost
    const e: Ended = {
      at: this.now(), info: { ...info }, body: { ...safe(this.opts.body, NO_BODY) },
      selection: this.opts.selectionKind ? safe<SelectionKind | null>(this.opts.selectionKind, null) : null,
      style: this.opts.combatStyle ? safe(this.opts.combatStyle, null) : null,
      serverMotions: 0, attacksSent: 0, attackPresses: 0, moveKeys: 0, lastInput: null, lastServerAt: null, afterNoneYet: false, heldSeenAt: 0,
      heldFrom: null, releases: 0, airMs: 0, airReadAt: this.now(), deadSeen: false, deadLast: false,
    };
    if (e.body.heldByServer === true) e.heldFrom = e.at;
    if (e.body.dead === true) { e.deadSeen = true; e.deadLast = true; }
    this.pendingEnd = e;
    this.watch = e;
  }

  /**
   * An attack press or a movement key is about to stand the body still (call before it does). A body the server
   * has held without a break for STUCK_RELEASE_MIN_MS since the repeat ended is the stall, released by hand.
   */
  releasing(by: 'attack_press' | 'move_key'): void {
    const w = this.watch;
    if (!w) return;
    if (by === 'attack_press') w.attackPresses++; else w.moveKeys++;
    const sinceEnd = this.now() - w.at;
    if (w.afterNoneYet) {
      // Already reported as stuck: whether this input frees the body is read from the body (tick). At end of retail
      // an attack press under server control does not (MaybeStopCompletely @ 006b3b90).
      w.lastInput = { by, at: this.now() };
      return;
    }
    // An attack press starts a new attack: its own Aim is not this repeat's. A movement key leaves the pose.
    this.watch = null;
    if (sinceEnd < STUCK_RELEASE_MIN_MS) return;
    const body = safe(this.opts.body, NO_BODY);
    this.readHold(w, body);
    // A hold younger than the threshold (a Reload the server sent a moment ago) is not the stall.
    if (this.unbrokenHoldMs(w) >= STUCK_RELEASE_MIN_MS) this.postStuck(w, body, sinceEnd, by);
  }

  /** Once per frame. */
  tick(): void {
    const now = this.now();
    this.readJump();
    const p = this.pendingEnd;
    if (p && now - p.at >= TARGET_DEATH_GRACE_MS) this.settleEnd(p);
    const w = this.watch;
    // TELEM.attack-repeat-stuck-trail — the hold is read every frame while a repeat's end is watched.
    const read = w ? safe(this.opts.body, NO_BODY) : NO_BODY;
    const wasDead = w ? w.deadLast : false;
    if (w) this.readHold(w, read);
    if (w && w.afterNoneYet) {
      const body = read;
      if (body.heldByServer !== true) {
        // TELEM.attack-repeat-stuck-death — dead at the last read and alive at this one: the revive released the body.
        const revived = wasDead && body.dead === false;
        const input = revived ? 'revived' : w.lastInput && now - w.lastInput.at <= INPUT_RELEASE_WINDOW_MS ? w.lastInput.by : null;
        // A server motion since the last read that saw the body held took it out of the pose.
        const byServer = w.lastServerAt !== null && w.lastServerAt >= w.heldSeenAt;
        this.watch = null;
        this.postStuckEnd(w, body, now - w.at, input ?? (byServer ? 'server_ready' : 'other'));
      } else if (now - w.at >= STUCK_CHECK_MS + STUCK_END_WATCH_MS) {
        this.watch = null;
        this.postStuckEnd(w, body, now - w.at, 'still_held');
      } else {
        w.heldSeenAt = now;
      }
    } else if (w && now - w.at >= STUCK_CHECK_MS) {
      const body = read;
      if (body.heldByServer !== true) {
        this.watch = null;
      } else if (this.unbrokenHoldMs(w) < STUCK_RELEASE_MIN_MS) {
        // Held, but only since a moment ago: watched on until this hold is old enough to be the stall, or breaks.
      } else if (this.postStuck(w, body, now - w.at, 'none_yet')) {
        w.afterNoneYet = true;
        w.heldSeenAt = now;
      } else {
        this.watch = null;
      }
    }
  }

  /** How long the body has been in the server's pose without a break, as of the last readHold (0: not held). */
  private unbrokenHoldMs(w: Ended): number {
    return w.heldFrom === null ? 0 : Math.max(0, this.now() - w.heldFrom);
  }

  /** One read of the body for the watched end: the unbroken hold's start, and each time the body left the pose. */
  private readHold(w: Ended, body: AttackBodyState): void {
    this.readDead(w, body);
    if (body.heldByServer === true) {
      if (w.heldFrom === null) w.heldFrom = this.now();
    } else if (w.heldFrom !== null) {
      w.heldFrom = null;
      w.releases++;
    }
  }

  /** TELEM.attack-repeat-stuck-death — one read of the body's dead flag for the watched end. */
  private readDead(w: Ended, body: AttackBodyState): void {
    w.deadLast = body.dead === true;
    if (w.deadLast) w.deadSeen = true;
  }

  /** The page is hidden or leaving, or another repeat ended: a hold still watched after `none_yet` ends here. */
  private endHold(by: 'page_left' | 'other'): void {
    const w = this.watch;
    if (!w || !w.afterNoneYet) return;
    this.watch = null;
    const body = safe(this.opts.body, NO_BODY);
    this.readDead(w, body);
    this.postStuckEnd(w, body, this.now() - w.at, body.heldByServer === true ? by : 'other');
  }

  /** The grace is over (or another repeat ended): report unless the target died. */
  private settleEnd(e: Ended): void {
    if (this.pendingEnd === e) this.pendingEnd = null;
    if (e.info.target !== 0 && !safe(() => this.opts.targetAlive(e.info.target), true)) return;
    if (!this.allow(this.endedPosts, ENDED_PER_WINDOW)) return;
    this.post({ outcome: 'attack_repeat_ended', ...this.ids(), ...this.fields(e, e.body) });
  }

  private postStuck(e: Ended, body: AttackBodyState, sinceEndMs: number, by: StuckEndedBy): boolean {
    if (!this.allow(this.stuckPosts, STUCK_PER_WINDOW)) return false;
    this.post({ outcome: 'attack_repeat_stuck', ...this.ids(), ...this.fields(e, body), ...this.since(e), stuckMs: Math.max(0, Math.round(sinceEndMs)), endedBy: by, ...this.netField() });
    return true;
  }

  /** One per posted `none_yet` (so at most STUCK_PER_WINDOW per window as well). */
  private postStuckEnd(e: Ended, body: AttackBodyState, sinceEndMs: number, by: StuckEndedBy): void {
    if (!this.allow(this.stuckEndPosts, STUCK_PER_WINDOW)) return;
    this.post({ outcome: 'attack_repeat_stuck_end', ...this.ids(), ...this.fields(e, body), ...this.since(e), stuckMs: Math.max(0, Math.round(sinceEndMs)), endedBy: by, ...this.netField() });
  }

  /** What happened since the repeat ended. */
  private since(e: Ended): Pick<AttackRepeatEvent, 'serverMotionsSinceEnd' | 'sinceServerMotionMs' | 'lastServerForward' | 'lastServerMoveType' | 'attacksSentSinceEnd' | 'attackPresses' | 'moveKeys' | 'heldMs' | 'releases' | 'trail' | 'airMs' | 'dead'> {
    const s = this.lastServer;
    const trail = this.trail.filter((t) => t.at >= e.at - TRAIL_BEFORE_MS).slice(-TRAIL_MAX);
    return {
      heldMs: e.heldFrom === null ? 0 : Math.max(0, Math.round(this.now() - e.heldFrom)),
      releases: e.releases,
      airMs: Math.max(0, Math.round(e.airMs)),
      dead: e.deadSeen,
      trail: trail.map((t) => `${Math.round(t.at - e.at)}:${t.what}`).join(','),
      serverMotionsSinceEnd: e.serverMotions,
      sinceServerMotionMs: s ? Math.max(0, Math.round(this.now() - s.at)) : null,
      lastServerForward: s && Number.isInteger(s.note.forwardCommand) && s.note.forwardCommand >= 0 ? (s.note.forwardCommand & 0xffff).toString(16) : null,
      lastServerMoveType: s && Number.isInteger(s.note.movementType) && s.note.movementType >= 0 && s.note.movementType <= 255 ? s.note.movementType : null,
      attacksSentSinceEnd: e.attacksSent,
      attackPresses: e.attackPresses,
      moveKeys: e.moveKeys,
    };
  }

  private ids(): Ids {
    return { era: safe(this.opts.era, 'unknown'), server: safe(this.opts.server, null), trace: this.opts.trace, build: this.opts.build };
  }

  private fields(e: Ended, body: AttackBodyState): Pick<AttackRepeatEvent, 'reason' | 'error' | 'mode' | 'shots' | 'recommences' | 'sinceDoneMs' | 'sinceCommenceMs' | 'sinceSentMs' | 'forward' | 'heldByServer' | 'motionsPending' | 'controlledByServer' | 'moveToActive' | 'airborne' | 'selection' | 'weapon' | 'style'> {
    const info = e.info;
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
      airborne: this.opts.jump ? (safe<AttackJumpState | null>(this.opts.jump, null)?.airborne ?? null) : null,
      selection: e.selection && (SELECTION_KINDS as readonly string[]).includes(e.selection) ? e.selection : null,
      weapon: weaponClassOfStyle(e.style),
      style: typeof e.style === 'number' && Number.isFinite(e.style) && e.style !== 0 ? (e.style & 0xffff).toString(16) : null,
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
    win.addEventListener('pagehide', () => { this.endHold('page_left'); this.outbox.retry(true); });
    doc.addEventListener('visibilitychange', () => { if (doc.visibilityState === 'hidden') { this.endHold('page_left'); this.outbox.retry(true); } });
  }
}
