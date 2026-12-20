/**
 * BUG.link-dead-no-resume — what the page does when its own 40 s link check
 * (CPlayerSystem::UseTime's DISCONNECT_TIME, main.ts link tick) finds the
 * session dead while the connection itself has not closed.
 *
 * The connection's 'disconnected' event already resumes an in-world drop
 * (RetryPolicy.RESUME_DELAYS_MS, the named CLAUDE.md exception). The
 * link check went straight to retail's Disconnected screen and ended the
 * resume, so a drop it caught first never came back (2026-10-16 production:
 * a Snowreap world_left with endCause link_dead, then a page that sat on the
 * Disconnected screen for 21 min). It now ends the world the same way and
 * tries the resume first; the Disconnected screen only when there is nothing
 * to resume (not in the world, a deliberate logout) or the budget is spent.
 *
 * The dead socket is closed by scheduleResume's own disconnect(): that close
 * is deliberate ('local'), so the 'disconnected' event it raises neither
 * reports the drop again nor schedules a second resume, and it never marks a
 * logout (only SessionLifecycle.noteLoggedOut does), so the resume stands.
 */
import { THREAD_STALL_MIN_MS, type LinkSample } from '@ac/network';
import { CharacterError } from '@ac/shared';
import type { SessionLifecycle } from './SessionLifecycle.js';
import { deadSessionCause, type LinkDeadCause } from './LinkCheck.js';
import { HIDDEN_CLOSE_HOLD_MS, VISIBLE_GOING_AWAY_HOLD_MS, WS_CLOSE_GOING_AWAY } from './RetryPolicy.js';
import { sessionDropped, type SessionEndEvent } from './SessionLiveness.js';

/**
 * BUG.ac1999-relogin-resume-pingpong — the session ended because the server
 * went silent (the connection's own 'server_silent', or the page's 40 s link
 * check, 'link_dead'), on a server that ends a session silently when its
 * account logs in elsewhere (EraProfile.reloginKillsSilently): the drop may be
 * the account taken over, so a session a resume brought back is not resumed
 * again soon after (SessionLifecycle.nextResumeDelay `silentRelogin`).
 * Everything else keeps the usual resume: a socket close (a bridge drain's hard
 * cut, 1006, a network outage), our own stalled thread ('client_suspended'),
 * a server's own Disconnect or NetError, and every era whose server refuses in
 * words.
 */
export function silentReloginDrop(endCause: string | null | undefined, era: { reloginKillsSilently?: boolean }): boolean {
  return era.reloginKillsSilently === true && (endCause === 'server_silent' || endCause === 'link_dead');
}

/**
 * BUG.sleep-darkwake-resume-loop — the session ended because our own thread
 * stopped ('client_suspended': the machine slept; found by a silence check, or
 * BUG.sleep-close-before-linkcheck a socket close handed over on waking,
 * @ac/network closeFollowsOwnStall): its resume waits while the
 * tab is hidden (SessionLifecycle.holdWhileHidden, ResumeRunner), so a
 * sleeping laptop's dark wakes don't log the character in unattended. Every
 * other cause resumes as before, hidden or not: a socket close (a network
 * blip, a drain's hard cut), a silent server, the 40 s link check's
 * 'link_dead', a server's Disconnect or NetError. A background or occluded
 * window running automation must come back from those on its own.
 */
export function sleepDrop(endCause: string | null | undefined, stoppedMs?: number): boolean {
  return endCause === 'client_suspended' || stoppedAfterDrop(stoppedMs);
}

/**
 * BUG.sleep-close-then-freeze-resume — the page's own thread stopped longer
 * than THREAD_STALL_MIN_MS (the page's 40 s DISCONNECT_TIME, the threshold the
 * connections' ThreadStallClock uses) AFTER the drop, before the page acted on
 * it: one of its own waits ran that much past its time (the worker's end
 * event reaching the page, PageHideClose's hold, ResumeRunner's delays).
 * Production 2026-12-06 (trace d93553dd6cb16f3b, Edge on a Windows laptop in
 * Modern Standby): the socket closed and the page handled the close at once
 * (no stop before it, so 'socket_closed', not 'client_suspended'), then the
 * machine slept; the 5 s hidden-close hold ran 7.6 min later and the resume
 * logged the character in, unattended, from the hidden tab. Such a drop is a
 * sleep drop too: its resume waits while the tab is hidden. A hidden tab's
 * timers run late by about a second at most (they are not chained deeply
 * enough for Chrome's 1-minute intensive throttling), so a background window
 * that never stopped still resumes hidden.
 */
export function stoppedAfterDrop(stoppedMs: number | null | undefined): boolean {
  return typeof stoppedMs === 'number' && stoppedMs > THREAD_STALL_MIN_MS;
}

export interface UnexpectedDropHost {
  lifecycle: SessionLifecycle;
  /** world_left with the drop's cause and diagnostics (WorldReporter.left: once per world session). */
  reportLeft(): void;
  /** Tear the world down: world state, the link tick, the connection indicator. */
  teardownWorld(): void;
  /**
   * The next resume attempt (main.ts scheduleResume: closes what is left of
   * the connection, shows the connecting screen, reconnects after the delay);
   * false when the lifecycle has nothing to resume or the budget is spent.
   */
  scheduleResume(): boolean;
  /** Retail's Disconnected screen (main.ts raiseServerDied). */
  raiseServerDied(): void;
  /**
   * UX.charselect-resume — not in the world and no resume under way: arm the
   * pre-world resume this drop gets (armDropResume), true when one was armed.
   */
  armPreworldResume?(): boolean;
}

/**
 * End a session found dead by the page: resume it from the world when possible, else the Disconnected screen.
 * UX.logout-drop-resume — a logout to character select under way (even one deferred in the world)
 * resumes to character select first (armLogoutResume), never back into the world.
 */
export function handleUnexpectedDrop(host: UnexpectedDropHost): 'resuming' | 'server_died' {
  const { lifecycle } = host;
  if (armLogoutResume(lifecycle) || lifecycle.inWorld || lifecycle.resumingAfterDrop || host.armPreworldResume?.() === true) {
    host.reportLeft();
    lifecycle.noteDisconnected();
    host.teardownWorld();
    if (host.scheduleResume()) return 'resuming';
  }
  host.raiseServerDied();
  return 'server_died';
}

/**
 * UX.charselect-resume — which automatic resume a session's end gets:
 *  - 'world': in the world, or a resume already under way (its next attempt);
 *  - 'chargen': a drop in chargen, its draft kept (UX.chargen-resume);
 *  - 'enter': a drop while character select's Entering World waited for the
 *    server: the resume enters the character the player chose (the world resume);
 *  - 'charselect': a drop at character select: the resume lands back there,
 *    the list and the selection kept, nothing entered;
 *  - 'logout': UX.logout-drop-resume (Jake, 2026-12-08) — a drop while logging
 *    out of the world to character select (the logout asked for and
 *    CharacterLogOff not back, or deferred behind an inventory request): the
 *    character-select resume, landing where the logout was going with that
 *    character selected; nothing entered (armLogoutResume);
 *  - null: nothing to resume (our own close, or a screen with no proven
 *    session: the connecting screen before the list, a drop during Exit
 *    Game's logout to the launcher, the launcher, the Disconnected screen).
 *    The caller shows the Disconnected screen for an unexpected end, as before.
 *
 * Retail had no reconnect: every drop showed the Disconnected screen. The
 * in-world, chargen, char-select and logout resumes are named browser-UX
 * exceptions (CLAUDE.md). A deliberate exit (Exit, leaving for the launcher)
 * and every server refusal close the session from our side first
 * (main.ts endRefusedSession / leaveForLauncher / raiseAccountRefusal), so
 * their end is not `unexpected` (SessionLiveness.sessionDropped) and nothing
 * is armed; a logout's own normal end is CharacterLogOff, not a drop.
 */
export type DropResumeKind = 'world' | 'chargen' | 'enter' | 'charselect' | 'logout';

/**
 * UX.logout-drop-resume — a logout to character select is under way
 * (SessionLifecycle.logoutToCharSelectPending) and no resume is: arm the
 * character-select resume for it (SessionLifecycle.beginLogoutResume). True
 * when armed. Read before noteDisconnected (which clears the logout).
 */
export function armLogoutResume(lifecycle: SessionLifecycle): boolean {
  if (lifecycle.resumingAfterDrop || !lifecycle.logoutToCharSelectPending) return false;
  lifecycle.beginLogoutResume();
  return true;
}

export interface DropResumeState {
  /** The session ended under the player (SessionLiveness.sessionDropped). */
  unexpected: boolean;
  /** In the world at the drop (SessionLifecycle.inWorld, read before noteDisconnected). */
  wasInWorld: boolean;
  /** An enter-world request was waiting at the drop (SessionLifecycle.enterWorldPending, read before noteDisconnected). */
  enterPending: boolean;
  /** The pre-world screen at the drop (PreworldReporter.preworldScreenFor). */
  screen: string;
  /** Chargen is the screen: keep its draft and arm the chargen resume (main.ts keepChargenDraft); false otherwise. */
  keepChargenDraft(): boolean;
  /** The character selected at character select (GameUI.charSelectSelectionId). */
  selection?(): string | undefined;
}

export function armDropResume(lifecycle: SessionLifecycle, s: DropResumeState): DropResumeKind | null {
  if (!s.unexpected) return null;
  // UX.logout-drop-resume — the player was logging out to character select: land there, never in the world.
  if (armLogoutResume(lifecycle)) return 'logout';
  if (s.wasInWorld || lifecycle.resumingAfterDrop) return 'world';
  // BUG.beforeunload-silent-disconnect (sweep) — the 'disconnected' handler runs inside the
  // connection's listener loop, which only console-logs a throw (NetWorkerClient.receive): a
  // draft capture that threw ended the handler before the resume or the Disconnected screen,
  // and the player sat on a dead session with nothing said. A capture that fails keeps no
  // draft; the drop goes on to the next kind (or the Disconnected screen).
  if (attempt(s.keepChargenDraft, false)) return 'chargen';
  // The player chose a character and the server had not answered: the world resume enters it
  // (noteEnterWorldRequested left it the last-entered character, and no logout intent).
  if (s.enterPending && lifecycle.lastEnteredCharacterGuid !== null) return 'enter';
  if (s.screen === 'char-select') {
    lifecycle.beginCharSelectResume(s.selection ? attempt(s.selection, undefined) : undefined);
    return 'charselect';
  }
  return null;
}

function attempt<T>(f: () => T, fallback: T): T {
  try { return f(); } catch (err) {
    console.error('[AC] drop handling: a step threw — going on without it', err);
    return fallback;
  }
}

/**
 * BUG.beforeunload-silent-disconnect — the page closes its session when it is
 * really going away, on `pagehide` (main.ts installUnloadSessionClose). That
 * close is ours (deliberate), so on its own it never resumes. A page the
 * browser keeps in its back/forward cache comes back (`pageshow` with
 * `persisted`) with that session gone, and for the player that is a drop like
 * any other: this turns the close's 'disconnected' event into one, so it goes
 * down path 1 of docs/reconnect.md (armDropResume → scheduleResume /
 * the chargen resume), not a new reconnect.
 *
 * The close's event can arrive at any point: at once (Connection1999 ends
 * in disconnect()), from the socket's close task, or from the network worker,
 * whose reply a frozen page receives only after it is restored. So:
 *  - before `pageshow` (the page may be gone for good) the event is held, and
 *    nothing runs: a real unload reports and schedules nothing;
 *  - `pageshow` runs a held event as a drop;
 *  - an event arriving after `pageshow` is a drop;
 *  - the page's next connect forgets an older close (nothing came of it).
 */
export class PageHideClose {
  private state: 'none' | 'hidden' | 'restored' | 'hiddenDrop' = 'none';
  private held: (() => void) | null = null;
  private holdTimer: unknown = null;
  private heldSince = 0;
  private heldForMs = 0;
  private heldReason = '';

  constructor(
    private readonly env: HiddenCloseEnv = DEFAULT_HIDDEN_CLOSE_ENV,
    private readonly holdMs: number = HIDDEN_CLOSE_HOLD_MS,
    private readonly goingAwayHoldMs: number = VISIBLE_GOING_AWAY_HOLD_MS,
  ) {}

  /** pagehide is closing a live session. Call BEFORE the disconnect: a close can report at once. */
  closing(): void { this.cancelHoldTimer(); this.state = 'hidden'; this.held = null; }

  /**
   * BUG.hidden-tab-close-read-as-drop — pagehide, whether or not a session is
   * live (installUnloadSessionClose `leaving`). A socket close held under the
   * hidden page, or a visible page's 1001 (`ended` with `socketDrop`), was the page going away: it stays
   * held as a pagehide close's end is, so nothing runs unless the page comes
   * back from the back/forward cache (`shown`), where it runs as the drop.
   */
  leaving(): void {
    if (this.state !== 'hiddenDrop') return;
    this.cancelHoldTimer();
    this.state = 'hidden';
    console.log(`[AC] session socket closed${this.heldReason} ${Math.round(this.env.now() - this.heldSince)} ms before pagehide: the page was going, not a drop`);
  }

  /** pageshow: true when the page came back from the back/forward cache. */
  shown(persisted: boolean): void {
    if (!persisted || this.state !== 'hidden') return;
    const run = this.held;
    this.held = null;
    if (run) { this.state = 'none'; run(); } else this.state = 'restored';
  }

  /**
   * The connection's 'disconnected' event: `handle(pageHideDrop)` now, later
   * (held across a pagehide, or under a hidden page), or with `pageHideDrop`
   * true when the close was ours on pagehide and the page has come back.
   *
   * `socketDrop` (BUG.hidden-tab-close-read-as-drop): the session's socket
   * closed under us (endCause 'socket_closed', not our close). While the page
   * is hidden that can be the browser closing the socket of a page it is
   * about to unload (production 2026-11-24, Edge: the bridge saw 1001 "going
   * away", the page 1006, and pagehide came 1.6-2.0 s later), so the end is
   * held for HIDDEN_CLOSE_HOLD_MS. A pagehide inside it wins (`leaving`):
   * nothing resumes and no drop is reported. The page turning visible
   * (`visible`), a send that needs the session (`release`) or the window
   * running out hand it on as the drop it is, so a real network drop on a
   * hidden tab still resumes.
   *
   * BUG.visible-close-1001-read-as-drop — on a VISIBLE page only a close
   * with `closeCode` 1001 ("going away") is held, for
   * VISIBLE_GOING_AWAY_HOLD_MS: Firefox closing a visible tab closes its
   * socket with 1001 about 300 ms before pagehide (production 2026-11-28).
   * Every other code on a visible page (1006: the network) is the drop at
   * once. Our bridge's shutdown also closes with 1001; no pagehide follows,
   * so the window runs out and it resumes as before, that much later.
   *
   * BUG.sleep-close-then-freeze-resume — `handle`'s `stoppedMs`: how far
   * past its window a held close ran (its timer late, or a send / the page
   * turning visible after the window should have ended): the page's thread
   * stopped while it held the drop (stoppedAfterDrop). 0 when nothing was
   * held, or it ran in time.
   */
  ended(handle: (pageHideDrop: boolean, stoppedMs: number) => void, opts: { socketDrop?: boolean; closeCode?: number } = {}): void {
    if (this.state === 'hidden') { this.held = () => handle(true, 0); return; }
    if (this.state === 'none' && opts.socketDrop === true) {
      const hidden = safeHidden(this.env);
      const holdMs = hidden ? this.holdMs : opts.closeCode === WS_CLOSE_GOING_AWAY ? this.goingAwayHoldMs : 0;
      if (holdMs > 0) {
        this.state = 'hiddenDrop';
        this.held = () => handle(false, Math.max(0, this.env.now() - this.heldSince - this.heldForMs));
        this.heldSince = this.env.now();
        this.heldForMs = holdMs;
        this.heldReason = hidden ? ' under the hidden page' : ` with ${WS_CLOSE_GOING_AWAY} on the visible page`;
        this.holdTimer = this.env.setTimeout(() => { this.holdTimer = null; this.release(); }, holdMs);
        return;
      }
    }
    // A later end while one is held (a stale socket's): ordinary, and the held one keeps its place.
    if (this.state === 'hiddenDrop') { handle(false, 0); return; }
    const drop = this.state === 'restored';
    this.state = 'none';
    handle(drop, 0);
  }

  /**
   * The page is visible again: a socket close held under the hidden page is a drop, now. (A visible
   * page's 1001 hold sees this only if the page went hidden and came back: a drop then too.)
   */
  visible(): void { this.release(); }

  /**
   * Run a held socket close (hidden page, or a visible page's 1001) now; true when one ran. A
   * send that finds the session dead (main.ts endDeadSession) calls it first,
   * so the drop is handled once, with the socket's own cause.
   */
  release(): boolean {
    if (this.state !== 'hiddenDrop') return false;
    this.cancelHoldTimer();
    const run = this.held;
    this.held = null;
    this.state = 'none';
    run?.();
    return run !== null;
  }

  /** A socket close is held (under the hidden page, or a visible page's 1001), not yet handled as a drop. */
  get holdingHiddenDrop(): boolean { return this.state === 'hiddenDrop'; }

  /** The page starts a connect: an earlier pagehide close no longer applies. */
  connectAttempt(): void { this.cancelHoldTimer(); this.state = 'none'; this.held = null; }

  private cancelHoldTimer(): void {
    if (this.holdTimer === null) return;
    this.env.clearTimeout(this.holdTimer);
    this.holdTimer = null;
  }
}

/**
 * The connection's 'disconnected' event -> PageHideClose.ended's options (main.ts): `socketDrop` for a
 * session socket that closed under us (endCause 'socket_closed', not our close), with the socket's
 * close code (ClientConnection.handleSocketEnded and Connection1999.ended both put it on the event)
 * so a visible page holds a 1001 (BUG.visible-close-1001-read-as-drop).
 *
 * BUG.sleep-close-before-linkcheck — a socket close across our own thread's stop
 * comes as 'client_suspended' with its close code: still the socket closing under
 * the page, so it is held the same way (a pagehide right after still wins).
 */
export function pageHideCloseOpts(event: SessionEndEvent & { endCause?: string; closeCode?: number }): { socketDrop: boolean; closeCode?: number } {
  const socketClose = event.endCause === 'socket_closed' || (event.endCause === 'client_suspended' && typeof event.closeCode === 'number');
  const socketDrop = socketClose && sessionDropped(event);
  return typeof event.closeCode === 'number' ? { socketDrop, closeCode: event.closeCode } : { socketDrop };
}

/** PageHideClose's view of the page: its visibility, a clock and a timer (tests pass fakes). */
export interface HiddenCloseEnv {
  hidden(): boolean;
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

const DEFAULT_HIDDEN_CLOSE_ENV: HiddenCloseEnv = {
  hidden: () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
};

function safeHidden(env: HiddenCloseEnv): boolean {
  try { return env.hidden(); } catch { return false; }
}

/**
 * BUG.beforeunload-silent-disconnect (inverse sweep) — a request that needs
 * the live session (chargen FINISH's CharacterCreate, the enter-world request,
 * character delete / restore) went out on a connection that was no longer
 * connected and vanished: the player waited out its timeout (FINISH: 20 s,
 * then the catch-all refusal). The send now finds the session dead first and
 * ends it the way the 40 s link check does (handleUnexpectedDrop: the chargen /
 * enter / char-select resume, else the Disconnected screen). True when the
 * session is live and the send may go.
 *
 * BUG.preworld-link-dead-finish — dead also means an open socket whose server
 * has been silent past DISCONNECT_TIME (LinkCheck.deadSessionCause): ACE had
 * dropped a chargen session whose hidden tab stopped acking, the socket stayed
 * open, and FINISH went into it.
 */
export function sessionLiveForSend(
  connection: { readonly isConnected: boolean; getLinkStatus(): LinkSample },
  endDeadSession: (cause: LinkDeadCause) => void,
): boolean {
  const cause = deadSessionCause(connection);
  if (cause === null) return true;
  endDeadSession(cause);
  return false;
}

/**
 * Refusals that end an automatic resume at once instead of spending its next
 * attempt: a server that does not take this client's version will not take
 * it 5 or 10 s later (the Disconnected screen says to reload). Every other
 * failed attempt (no socket, a timeout, "Client logon failed", the account
 * still logged on) can clear and is retried on RESUME_DELAYS_MS. Those are
 * NetErrors; a CharacterError ends a resume unless
 * resumeAttemptRefusalIsRetried names it.
 */
export const RESUME_FINAL_REFUSAL_TOKENS: ReadonlySet<string> = new Set(['ID_ConnectionError_NetVersionMismatch']);

/** A resume attempt failed with `token` (the ConnectionNotice token): stop resuming. */
export function resumeAttemptRefusalIsFinal(token: string | null | undefined): boolean {
  return !!token && RESUME_FINAL_REFUSAL_TOKENS.has(token);
}

/**
 * BUG.levistras-per-ip-session-cap — a resume attempt's CharacterError that
 * is a failed attempt like any other, not the account-level end every other
 * CharacterError is: ACE's LogonServerFull (0x15) refusing the login itself
 * (before the character list) on a world with a per-address session rule
 * (`perIpLimits.sessions > 0`, which every webAC player shares). After a
 * drop the player's own dead session can hold their place for some seconds
 * (prod 2026-12-20, Levistras: a player's own relogs were refused at +0 s
 * and +11 s and got in at +22 s), so the next attempt may pass. Never on a
 * world without the rule (a full world stays full), nor after the list
 * (ACE's closed world or shutdown).
 */
export function resumeAttemptRefusalIsRetried(
  refusal: { readonly characterError?: number; readonly beforeCharacterList?: boolean },
  world: { readonly perIpLimits?: { readonly sessions: number } | null } | null | undefined,
): boolean {
  return refusal.characterError === CharacterError.LogonServerFull && refusal.beforeCharacterList === true
    && (world?.perIpLimits?.sessions ?? 0) > 0;
}

/**
 * What a CharacterError does to the resume under way: 'retrying' (a refusal
 * resumeAttemptRefusalIsRetried names, and `scheduleNext` granted the next
 * attempt on the resume's own schedule, RESUME_DELAYS_MS), 'spent' (such a
 * refusal with no attempt left: the Disconnected screen, with the refusal's
 * text), or 'ends' (no resume under way, or any other CharacterError: handled
 * as before, an account-level one ends the resume at once). `scheduleNext` is
 * only called for a retried refusal of a resume under way.
 */
export function resumeAttemptCharacterError(
  refusal: { readonly characterError?: number; readonly beforeCharacterList?: boolean },
  world: { readonly perIpLimits?: { readonly sessions: number } | null } | null | undefined,
  resuming: boolean,
  scheduleNext: () => boolean,
): 'retrying' | 'spent' | 'ends' {
  if (!resuming || !resumeAttemptRefusalIsRetried(refusal, world)) return 'ends';
  return scheduleNext() ? 'retrying' : 'spent';
}
