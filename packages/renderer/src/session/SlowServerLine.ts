/**
 * UX.slow-server-waiting-line — a line under the connecting screen's Please
 * Wait when the server is slow to answer a login (Jake, 2026-12-08).
 *
 * Retail's connecting wait (MakePleaseWaitDialog, string 7426468) said
 * nothing more however long the server took. Prod 2026-12-08: two players
 * left after ~8 s on a silent Connecting while Coldeve was down (the login
 * unanswered, `login_held silent_none`); AC1999 first logins wait 15-57 s for
 * the character list while the server pushes its DAT patches; GDLE /
 * ClassicDereth answer slowly now and then. A normal login gets its list in
 * well under 2 s, so a connect attempt with nothing back after
 * SLOW_SERVER_LINE_MS says so, in one of two words:
 *
 * - 'answer': the login has had no answer yet (no ConnectRequest / grant, the
 *   connection resends it): SLOW_ANSWER_TEXT.
 * - 'list': the server answered (handshakeComplete) but the character list
 *   has not come: SLOW_LIST_TEXT. An answer that comes while the 'answer'
 *   line shows turns it into this one at once.
 *
 * Precedence: every other connecting-screen line wins (the stale-session
 * retry, LoginHolder's statuses, the AC1999 DAT push's progress). This line
 * is written only over nothing or itself, and cleared only while it is the
 * line showing, so it never hides or wipes another. The character list ends
 * it; a refusal or a closed session (an 'error' / 'disconnected' event)
 * takes it down with no other change (refusal dialogs and timeouts are
 * untouched: the line only writes the status text). A new connect attempt
 * (a quiet retry, a resume) keeps a showing line, as 'answer' again.
 *
 * One path for every era: both ClientConnection (ACE, ClassicACE, GDL, GDLE)
 * and Connection1999 emit 'connected' / 'handshakeComplete' / the character
 * list; main.ts calls begin() from connect() (reportConnectAttempts) and
 * passes every session event to onConnectionEvent ('connected' also starts
 * an attempt connect() did not, e.g. ClientConnection's stale-session retry).
 */

/** How long a connect attempt goes with nothing back before the line shows (normal logins: < 2 s; prod walk-aways: ~8 s). */
export const SLOW_SERVER_LINE_MS = 4000;
export const SLOW_ANSWER_TEXT = 'Waiting for the server to answer…';
export const SLOW_LIST_TEXT = 'Logged in. Waiting for the server to send your characters…';

export type SlowServerLineKind = 'answer' | 'list';

/** The line's telemetry: which wording and how long it has shown (or showed, for the attempt just ended). */
export interface SlowServerLineReport {
  kind: SlowServerLineKind;
  shownMs: number;
  /** Showing now (false: the attempt ended with it, and no attempt has begun since). */
  showing: boolean;
}

export interface SlowServerLineDeps {
  /** The connecting screen's status line now showing (GameUI.connectingStatusText), null for none. */
  getStatus(): string | null;
  setStatus(text: string | null): void;
  /** The connecting screen is up (GameUI.connectingScreenShown). */
  screenShown(): boolean;
  schedule(fn: () => void, ms: number): () => void;
  now(): number;
}

const OWN_TEXTS: ReadonlySet<string> = new Set([SLOW_ANSWER_TEXT, SLOW_LIST_TEXT]);

export function slowServerLineText(kind: SlowServerLineKind): string {
  return kind === 'answer' ? SLOW_ANSWER_TEXT : SLOW_LIST_TEXT;
}

export class SlowServerLine {
  private active = false;
  private answered = false;
  private shown: SlowServerLineKind | null = null;
  private shownAt = 0;
  private cancelTimer: (() => void) | null = null;
  private last: SlowServerLineReport | null = null;

  constructor(private readonly deps: SlowServerLineDeps) {}

  /** A connect attempt starts (connect() was called): the login is unanswered from here. */
  begin(): void {
    this.active = true;
    this.answered = false;
    this.last = null;
    if (this.shown) {
      // A quiet retry or resume under a line already up: keep it, as unanswered again.
      if (this.ownsStatus()) this.write('answer');
      else this.shown = null;
    }
    if (!this.shown) this.arm();
  }

  /**
   * A session socket opened and its login went out (both connections' 'connected'): an attempt
   * connect() did not start (ClientConnection's own stale-session retry) is timed from here.
   */
  socketOpened(): void {
    if (!this.active) this.begin();
  }

  /** The server answered the login (both connections' 'handshakeComplete'). */
  answer(): void {
    if (!this.active) return;
    this.answered = true;
    if (this.shown === 'answer' && this.ownsStatus()) this.write('list');
  }

  /** The character list arrived: the wait is over. */
  listArrived(): void {
    this.finish();
  }

  /** The attempt ended without a list (a refusal, a timeout, a closed socket): the line goes; nothing else changes. */
  ended(): void {
    this.finish();
  }

  /**
   * The session connection's events, either connection type (main.ts's onSessionEvent): 'connected'
   * starts an attempt connect() did not, 'handshakeComplete' is the answer, the character list ends
   * the wait, and 'error' / 'disconnected' end the attempt.
   */
  onConnectionEvent(e: { type: string }): void {
    switch (e.type) {
      case 'connected': this.socketOpened(); break;
      case 'handshakeComplete': this.answer(); break;
      case 'characterList': this.listArrived(); break;
      case 'error':
      case 'disconnected': this.ended(); break;
    }
  }

  /** The line showing now, or the one the attempt just ended with (until the next attempt), for telemetry. */
  report(): SlowServerLineReport | null {
    if (this.shown) return { kind: this.shown, shownMs: Math.max(0, Math.round(this.deps.now() - this.shownAt)), showing: true };
    return this.last;
  }

  /** The line showing now (tests / probes). */
  get showing(): SlowServerLineKind | null {
    return this.shown;
  }

  private arm(): void {
    this.cancelTimer?.();
    this.cancelTimer = this.deps.schedule(() => {
      this.cancelTimer = null;
      if (!this.active || this.shown || !this.deps.screenShown()) return;
      // Another line (a retry's, an offer's, the DAT push's) is up: it speaks, this one stays out.
      if (this.deps.getStatus() !== null) return;
      this.shownAt = this.deps.now();
      this.write(this.answered ? 'list' : 'answer');
    }, SLOW_SERVER_LINE_MS);
  }

  private write(kind: SlowServerLineKind): void {
    this.shown = kind;
    this.deps.setStatus(slowServerLineText(kind));
  }

  private finish(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
    if (this.shown) {
      this.last = { kind: this.shown, shownMs: Math.max(0, Math.round(this.deps.now() - this.shownAt)), showing: false };
      if (this.ownsStatus()) this.deps.setStatus(null);
    }
    this.shown = null;
    this.active = false;
    this.answered = false;
  }

  private ownsStatus(): boolean {
    const s = this.deps.getStatus();
    return s !== null && OWN_TEXTS.has(s);
  }
}
