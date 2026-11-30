/**
 * DreamWeave front door, step 5: the hand-off between the DOM front door and the game engine (main.ts).
 *
 * One instance per page (`frontDoorHandoff`). bootEntry.ts attaches the mounted door and passes `onPlay` to it; main.ts
 * asks it, at a few hook points, whether the door is in charge of this page's login. The decisions main.ts makes from
 * those answers are the pure functions at the bottom of this file (`hook*`), so they are tested here and main.ts only
 * acts on them.
 *
 *  - `takeLogin()` stands in for the launcher (main.ts runLauncher). Coming back from the engine (logout, Exit Game, a
 *    failed enter) it shows the door again on the select screen for the same account, then resolves with the
 *    credentials and the character the player pressed Play on. main.ts logs in with them, as a launcher login.
 *  - `characterList()` is asked on every CharacterList: enter the chosen character (`enter`), it is gone (`missing`),
 *    go back to the door (`door`), drop it (`ignore`), or null: not ours (the door is off, or the engine's own resume
 *    of a drop in the world, for a character still on the list).
 *  - `worldEntered()`: the world is up; the door (on "Entering Dereth..." until now) is hidden and its views disposed.
 *  - `leaving(refusal)`: main.ts is leaving for the launcher; the refusal, if any, becomes the door's banner.
 *  - `holdsScreen()`: the door is up and the engine has no session (late events of the session just closed are dropped).
 *
 * ACE keeps a session for 2 s after its connection ends (Session.Terminate sets TerminationEndTicks to now + 2 s, and
 * NetworkManager.Find still returns it), so a login inside that window is answered "account still logged on". Every
 * ACE session is therefore spaced by `ACE_RELEASE_MS`: the door's idle() waits that long after its own last headless
 * session, the hand-off waits that long after the engine left, and the re-list after a return starts no sooner.
 *
 * Nothing here runs unless a door was attached: with the front door off (or failed to mount) every call is inert and
 * main.ts behaves exactly as before. This module imports no DOM, engine or copy module, so main.ts loads it statically
 * at no cost to the flag-off bundle.
 */
import type { CharacterSlot, Session } from './state.js';

/**
 * The hand-off's player-facing text (re-exported by copy.ts, the index of every front door string). It lives here so
 * main.ts does not pull copy.ts into the main bundle.
 */
export const HANDOFF_COPY = {
  // TODO(owner copy): the chosen character is not on the account's list any more (deleted elsewhere, say).
  characterMissing: 'That character is no longer on this account.',
  // TODO(owner copy): Play was pressed but the world never came up.
  enterTimedOut: 'Entering the world took too long. Please try again.',
} as const;

/** The part of the front door (frontDoor.ts) the hand-off drives. */
export interface HandoffDoor {
  /** Hide the door and dispose its views (the engine owns the screen). */
  suspend(): void;
  /** Show the door again on the select screen of the signed-in account (Start when signed out). */
  resume(o: { notice: string | null; engineEnded?: boolean }): void;
  /** List the signed-in account again (with summaries). */
  refresh(): Promise<void>;
  /** Resolves when no headless session of the door is running and the last one is `ACE_RELEASE_MS` behind. */
  idle(): Promise<void>;
  dispose(): void;
}

export interface HandoffLogin { username: string; password: string; guid: number; name: string }

/** The engine's CharacterList slot, as main.ts builds it (id is the guid in decimal). */
export interface EngineSlot { id: string; name: string; deleteTime?: number }

export type ListDecision =
  | { kind: 'enter'; slot: EngineSlot }
  | { kind: 'missing'; message: string }
  | { kind: 'door' }
  | { kind: 'ignore' }
  | null;

export type HandoffPhase = 'door' | 'pending' | 'connecting' | 'entering' | 'world';

/** What main.ts leaveForLauncher does: its old path, the door takes over, or nothing (the door is already up). */
export type LeaveDecision = 'old' | 'door' | 'already';

export interface HandoffDeps {
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  now?: () => number;
  /** Play to world with no progress (a list, the server's enter-ready, PlayerCreate, a retry): the door comes back. */
  enterTimeoutMs?: number;
  /** Coming back: wait this long after the engine left before the door lists the account again. */
  refreshDelayMs?: number;
  /** The gap between two ACE sessions of this account (ACE's termination window plus a margin). */
  releaseMs?: number;
}

/** ACE's 2 s session termination window plus a margin. */
export const ACE_RELEASE_MS = 3_000;
export const ENTER_TIMEOUT_MS = 120_000;
export const REFRESH_DELAY_MS = ACE_RELEASE_MS;

export class FrontDoorHandoff {
  private door: HandoffDoor | null = null;
  private phase: HandoffPhase = 'door';
  private pending: HandoffLogin | null = null;
  private target: number | null = null;
  private entered: number | null = null;
  private waiter: ((l: HandoffLogin) => void) | null = null;
  private gen = 0;
  private deliveringGen = -1;
  private notice: string | null = null;
  private leftAt = Number.NEGATIVE_INFINITY;
  private enterTimer: unknown = null;
  private refreshTimer: unknown = null;
  private abortFn: ((message: string) => void) | null = null;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;
  private readonly now: () => number;
  private readonly enterTimeoutMs: number;
  private readonly refreshDelayMs: number;
  private readonly releaseMs: number;

  constructor(deps: HandoffDeps = {}) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
    this.now = deps.now ?? (() => Date.now());
    this.enterTimeoutMs = deps.enterTimeoutMs ?? ENTER_TIMEOUT_MS;
    this.releaseMs = deps.releaseMs ?? ACE_RELEASE_MS;
    this.refreshDelayMs = Math.max(deps.refreshDelayMs ?? REFRESH_DELAY_MS, this.releaseMs);
  }

  /** bootEntry.ts: the door is mounted; from now on it, not the launcher, signs the player in. */
  attach(door: HandoffDoor): void { this.door = door; this.phase = 'door'; }
  inCharge(): boolean { return this.door !== null; }
  state(): HandoffPhase { return this.phase; }
  /** Play was taken by the engine and the world is not up yet. */
  preWorld(): boolean { return this.door !== null && (this.phase === 'connecting' || this.phase === 'entering'); }
  /** The door is on screen and the engine has no session (Play not taken yet): late session events are not ours. */
  holdsScreen(): boolean { return this.door !== null && (this.phase === 'door' || this.phase === 'pending'); }

  /** main.ts: what an enter that stopped making progress does (leaveForLauncher with the message). */
  onAbort(fn: (message: string) => void): void { this.abortFn = fn; }

  /** The door's `onPlay`: once per press (the door locks itself on "Entering Dereth..."). */
  readonly onPlay = (slot: CharacterSlot, session: Readonly<Session>): void => {
    if (!this.door || this.phase !== 'door') return;
    this.cancelRefresh(); // a re-list starting now would be a headless login beside the engine's
    this.pending = { username: session.username, password: session.password, guid: slot.guid, name: slot.name };
    this.phase = 'pending';
    this.gen++;
    this.armEnterTimer();
    this.deliver();
  };

  /**
   * main.ts runLauncher: the login to use. Coming back from the engine (a session was handed over before), the door is
   * shown on the select screen and the account listed again. Null when the door is not in charge.
   */
  takeLogin(): Promise<HandoffLogin> | null {
    const door = this.door;
    if (!door) return null;
    if (this.phase !== 'door' && this.phase !== 'pending') this.backToDoor(this.notice, true);
    this.notice = null;
    return new Promise<HandoffLogin>((resolve) => { this.waiter = resolve; this.deliver(); });
  }

  /** Engine progress toward the world (the server's enter-ready, PlayerCreate, an enter retry): the timeout restarts. */
  progress(): void { if (this.door && (this.phase === 'pending' || this.preWorld())) this.armEnterTimer(); }

  /** main.ts, on every CharacterList. `resuming`: the engine's automatic resume of a drop, read before takeListResume. */
  characterList(slots: readonly EngineSlot[], o: { resuming: boolean }): ListDecision {
    if (!this.door) return null;
    const find = (guid: number | null): EngineSlot | null => {
      const s = slots.find((x) => parseInt(x.id, 10) === guid);
      return s && (s.deleteTime ?? 0) === 0 ? s : null;
    };
    switch (this.phase) {
      case 'entering':
        // Entering: a second list is dropped (as before), unless it is the list of the engine's resume of a drop
        // before the world, which enters the chosen character again.
        if (!o.resuming) return { kind: 'ignore' };
      // falls through
      case 'connecting': {
        this.phase = 'entering';
        this.armEnterTimer();
        const slot = find(this.target);
        return slot ? { kind: 'enter', slot } : { kind: 'missing', message: HANDOFF_COPY.characterMissing };
      }
      case 'world':
        // The engine resumes a drop on its own; when the character is gone that resume would end on the old select.
        if (o.resuming && find(this.entered)) return null;
        return { kind: 'door' };
      default: return { kind: 'ignore' }; // the door is up: a late list from the session just closed
    }
  }

  /** main.ts: the world is shown. The door goes away until the player comes back. */
  worldEntered(): void {
    // Only an enter of ours that is still under way: a late game start after an abort must not hide the door over a
    // dead session.
    if (!this.preWorld()) return;
    this.cancelEnterTimer();
    this.phase = 'world';
    this.entered = this.target;
    this.target = null;
    this.door!.suspend();
  }

  /**
   * main.ts leaveForLauncher. 'old': no door, the old path. 'door': the door takes over (the refusal, if any, is its
   * banner). 'already': the door is up with no engine session, so this leave has nothing to do (no second runLauncher).
   */
  leaving(refusal?: string): LeaveDecision {
    if (!this.door) return 'old';
    if (this.holdsScreen()) return 'already';
    if (refusal !== undefined) this.notice = refusal;
    this.leftAt = this.now();
    return 'door';
  }

  /** A login that does not go through the launcher (URL login, era reload): the door steps aside for the page. */
  abandon(): void {
    this.cancelEnterTimer();
    this.cancelRefresh();
    const d = this.door;
    this.door = null;
    this.pending = null;
    this.waiter = null;
    d?.dispose();
  }

  // -- internals ---------------------------------------------------------------------------------------------

  /** `engineEnded`: an engine session existed and just ended (the door's next session waits ACE_RELEASE_MS after it). */
  private backToDoor(notice: string | null, engineEnded: boolean): void {
    const door = this.door!;
    this.cancelEnterTimer();
    this.cancelRefresh();
    this.phase = 'door';
    this.target = null;
    this.pending = null;
    this.gen++;
    door.resume({ notice, engineEnded });
    // The account is listed again once the server has let go of the engine's session (ACE_RELEASE_MS).
    const wait = Math.max(this.refreshDelayMs, this.leftAt + this.releaseMs - this.now());
    this.refreshTimer = this.setTimer(() => {
      this.refreshTimer = null;
      if (this.door === door && this.phase === 'door') void door.refresh();
    }, wait);
  }

  /** Hand a pressed Play to a waiting runLauncher: after the door's headless sessions and the engine's last session. */
  private deliver(): void {
    const door = this.door;
    const gen = this.gen;
    if (!door || !this.pending || !this.waiter || this.deliveringGen === gen) return;
    this.deliveringGen = gen;
    const stale = (): boolean => this.door !== door || this.gen !== gen || this.phase !== 'pending';
    void door.idle().catch(() => undefined).then(async () => {
      const wait = this.leftAt + this.releaseMs - this.now();
      if (wait > 0 && !stale()) await new Promise<void>((r) => { this.setTimer(r, wait); });
      if (stale()) return;
      const login = this.pending;
      const resolve = this.waiter;
      if (!login || !resolve) return;
      this.cancelRefresh();
      this.pending = null;
      this.waiter = null;
      this.target = login.guid;
      this.phase = 'connecting';
      this.armEnterTimer();
      resolve(login);
    });
  }

  private armEnterTimer(): void {
    this.cancelEnterTimer();
    this.enterTimer = this.setTimer(() => {
      this.enterTimer = null;
      if (!this.door) return;
      // Still waiting for our own sessions: nothing of the engine's to end, the door comes back by itself.
      if (this.phase === 'pending') { this.backToDoor(HANDOFF_COPY.enterTimedOut, false); return; }
      if (this.preWorld()) this.abortFn?.(HANDOFF_COPY.enterTimedOut);
    }, this.enterTimeoutMs);
  }

  private cancelEnterTimer(): void { if (this.enterTimer !== null) { this.clearTimer(this.enterTimer); this.enterTimer = null; } }
  private cancelRefresh(): void { if (this.refreshTimer !== null) { this.clearTimer(this.refreshTimer); this.refreshTimer = null; } }
}

/** The page's one instance. */
export const frontDoorHandoff = new FrontDoorHandoff();

// ---------------------------------------------------------------------------------------------------------------
// main.ts's decisions at each hook, as pure functions of the controller's answers. With no door attached every one
// returns the value that leaves main.ts on its old path.

type Controller = Pick<FrontDoorHandoff, 'inCharge' | 'preWorld' | 'holdsScreen'>;

/** case 'characterList' / 'serverName': drop an event of the session that just closed (launcher up, or the door up). */
export function hookDropSessionEvent(launcherActive: boolean, h: Controller): boolean {
  return launcherActive || h.holdsScreen();
}

/** CharacterLogOff: leave for the launcher (Exit Game's logoff, or any logoff while the door is in charge). */
export function hookLogOffLeaves(exitToLauncherAfterLogOff: boolean, h: Controller): boolean {
  return exitToLauncherAfterLogOff || h.inCharge();
}

/** A pre-world ServerDied or char-select CharacterError: back to the door instead of the engine's own screen. */
export function hookPreWorldFailureToDoor(h: Controller): boolean {
  return h.preWorld();
}

/** The login skips the launcher (URL login, era reload): the door is abandoned. */
export function hookSkipsDoor(pendingEraLogin: boolean, urlAutoLogin: boolean, h: Controller): boolean {
  return h.inCharge() && (pendingEraLogin || urlAutoLogin);
}
