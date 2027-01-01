/**
 * AGENT.hosted-mcp-connector step 4 — the player and their AI in one tab
 * (docs/hosted-agent-connector.md §5). The player always wins:
 *
 * - **The player takes over** by acting themselves (a moving or fighting key,
 *   a mouse press on the 3D world; isTakeoverInput) while the AI is active. the AI's movement stops, a
 *   routine the AI started pauses, and the AI's acting calls are refused
 *   until the player has been idle 60 s or types `/automation resume`.
 *   Reading calls (observe, status, inventory …) still answer, so the AI
 *   can see what changed. A routine paused that way carries on by itself after the same 60 s
 *   (BUG.takeover-routine-stays-paused), as the player's line says, or at `/automation resume`.
 * - **Pause** (`/automation pause`) refuses every call but `status` until resume.
 * - **History:** the last 100 calls (time, method, ok, ms) for
 *   `/automation ai`, no arguments kept.
 */
/** What the player calls the AI: the app's name, else "Your AI" (`mid`: inside a sentence). */
export const aiName = (app: string | null | undefined, mid = false): string => app || (mid ? 'your AI' : 'Your AI');

export type Control = 'ai' | 'player';

/** Agent-surface methods that only read: answered even while the player has control. */
export const READ_METHODS = new Set([
  'version', 'observe', 'self', 'vitals', 'events', 'waitFor', 'inventory', 'junkChecked', 'bulkInventory', 'packSlots', 'spells', 'spellBars', 'characterSheet', 'corpses', 'allegiance', 'map', 'probe', 'where',
  'itemPalettes', 'keys', 'vendor', 'trace', 'status', 'goal', 'routineStats', 'routineStatus', 'routineDryRun', 'routinePresetPick', 'routinesLoad',
  // Not game actions: the screenshot, the journal and the routine store.
  'screenshot', 'journalLoad', 'journalSave', 'routinesSave',
]);

/**
 * An acting call past the time its caller waits keeps going in the game: what the call answers then (ok). The hosted
 * relay (relayTab.ts) and the local daemon (tools/ac-agent/callDeadline.ts) say the same.
 */
export function stillInProgressMessage(method: string, seconds: number): string {
  return `${method} is still in progress after ${seconds} s and keeps going: ac_wait types=task-done to hear when it finishes, or ac_observe to see where you are`;
}

/**
 * The keys that move or fight with retail's default bindings (KeyMap 0x14000002): walk / turn / strafe /
 * back, jump, the arrow keys, combat mode and the attack-height keys. Typing, opening panels, the camera,
 * clicking chat or the tab itself is not taking over (Jake, 2026-10-10: the takeover was too twitchy).
 */
export const TAKEOVER_KEYS = new Set([
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyZ', 'KeyC', 'KeyX', 'Space',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Backquote',
  'Insert', 'Home', 'PageUp', 'Delete', 'End', 'PageDown',
]);

/** Whether a trusted input is the player acting: a moving / fighting key, or a mouse press on the 3D world. */
export function isTakeoverInput(e: { kind: 'key'; code: string; inTextField: boolean } | { kind: 'mouse'; onWorld: boolean }): boolean {
  return e.kind === 'key' ? !e.inTextField && TAKEOVER_KEYS.has(e.code) : e.onWorld;
}

export const PLAYER_IDLE_RESUME_MS = 60_000;
/** The AI counts as active (so player input takes over) this long after its last acting call. */
export const CLAUDE_ACTIVE_MS = 30_000;
const HISTORY = 100;

export interface ControlHooks {
  /** Stop the AI's movement (the agent API's stopMoving). */
  stopMoving(): void;
  /** Pause the routine the AI started, if it is running. */
  pauseRoutine(): void;
  /** Carry on with the routine pauseRoutine paused; false when there is none, or somebody else paused, resumed or stopped it since. */
  resumeRoutine?(): boolean;
  /** Another app than before is calling (kept for the next page). */
  named?(app: string): void;
  /** The player has a question to answer before the call can go on (agent/playerConsent.ts): what the AI is told. */
  waitingFor?(): string | null;
  /** Tell the player (a chat line). */
  say(text: string): void;
  /**
   * The AI is still acting between calls: its walk / use task is in flight (the agent API's hasTask), or
   * the routine the AI started still runs (`claudeRoutine` says whether the AI started it). Player input
   * takes over then however long ago the AI's last call was: a walk that outlived CLAUDE_ACTIVE_MS kept
   * holding W, so the player's own W press was an auto-repeat (CameraController.pressKey) and moved nothing.
   */
  stillActing?(claudeRoutine: boolean): boolean;
}

export interface HistoryEntry { at: number; method: string; ok: boolean; ms: number }

export class ClaudeControl {
  control: Control = 'ai';
  paused = false;
  private lastActAt = -Infinity;
  private lastPlayerAt = -Infinity;
  private announced = false;
  /** The AI started a routine through the relay (so a take-over pauses it). */
  claudeRoutine = false;
  /** pauseRoutine paused it and nothing has carried it on yet. */
  private routineWaits = false;
  private idleTimer: unknown = null;
  readonly history: HistoryEntry[] = [];
  /** The AI app playing ("ChatGPT"), as the bridge names it; null: not told yet. */
  app: string | null = null;

  constructor(private readonly hooks: ControlHooks, private readonly now: () => number = () => Date.now(),
    private readonly later: (fn: () => void, ms: number) => unknown = (fn, ms) => setTimeout(fn, ms)) {}

  /** Before a relay call runs: why it is refused, or null. */
  gate(method: string, args: unknown[] = [], app?: string): string | null {
    if (app && app !== this.app) { this.app = app; this.announced = false; this.hooks.named?.(app); }
    // Paused: everything is refused but ac_status, so the AI can say why it stopped.
    if (this.paused && method !== 'status') return 'paused by the player (they type /automation resume to hand back)';
    // The player's own switches (who may play, and what is asked) are never the AI's to type.
    if (method === 'say' && typeof args[0] === 'string') {
      if (/^\s*[/@]automation\s+(pair|unpair|ai|claude|pause|resume)\b/i.test(args[0])) return 'refused: /automation commands about the AI connection are the player\'s own; ask them to type it';
      if (/^\s*[/@]ub\s+(give\S*|ig|igp)\b/i.test(args[0]) && !/\bstop\s*$/i.test(args[0])) return 'refused: use ac_give, which asks the player before anything goes to another player';
    }
    const read = READ_METHODS.has(method);
    if (this.control === 'player' && !read) {
      const idle = this.now() - this.lastPlayerAt;
      if (idle < PLAYER_IDLE_RESUME_MS) return `the player has taken control (${Math.round(idle / 1000)} s ago); wait until they have been idle ${PLAYER_IDLE_RESUME_MS / 1000} s, then try again`;
      this.control = 'ai';
    }
    if (!read) {
      this.lastActAt = this.now();
      if (method === 'routineStart') this.claudeRoutine = true;
      if (method === 'routineStop') this.claudeRoutine = false;
      if (method === 'routineStart' || method === 'routineStop') this.routineWaits = false;
      if (!this.announced) { this.announced = true; this.hooks.say(`${aiName(this.app)} is playing this character. Act yourself to take over; /automation pause stops it.`); }
    }
    return null;
  }

  waitingFor(): string | null { return this.hooks.waitingFor?.() ?? null; }

  /** After a relay call answered. */
  done(method: string, ok: boolean, ms: number): void {
    this.history.push({ at: this.now(), method, ok, ms });
    if (this.history.length > HISTORY) this.history.splice(0, this.history.length - HISTORY);
  }

  /** The player acted (trusted input outside chat). Takes control when the AI is active. */
  playerInput(): void {
    const t = this.now();
    this.lastPlayerAt = t;
    if (this.control === 'player' || this.paused) return;
    if (t - this.lastActAt > CLAUDE_ACTIVE_MS && !this.hooks.stillActing?.(this.claudeRoutine)) return;
    this.control = 'player';
    this.hooks.stopMoving();
    this.holdRoutine();
    this.watchIdle();
    this.hooks.say(`You took control; ${aiName(this.app, true)} stopped. It carries on after you've been idle ${PLAYER_IDLE_RESUME_MS / 1000} s, or type /automation resume.`);
  }

  private holdRoutine(): void {
    if (!this.claudeRoutine) return;
    this.hooks.pauseRoutine();
    this.routineWaits = true;
  }

  /** One timer while a taken-over routine waits: it goes off when the player has been idle long enough. */
  private watchIdle(): void {
    if (!this.routineWaits || this.idleTimer !== null) return;
    const left = Math.max(0, this.lastPlayerAt + PLAYER_IDLE_RESUME_MS - this.now());
    this.idleTimer = this.later(() => {
      this.idleTimer = null;
      if (!this.routineWaits || this.paused) return; // carried on or replaced; or `/automation resume` will
      if (this.now() - this.lastPlayerAt < PLAYER_IDLE_RESUME_MS) { this.watchIdle(); return; }
      this.control = 'ai';
      if (this.carryOn()) this.hooks.say(`${aiName(this.app)}'s routine carries on.`);
    }, left);
  }

  private carryOn(): boolean {
    if (!this.routineWaits) return false;
    this.routineWaits = false;
    return this.hooks.resumeRoutine?.() ?? false;
  }

  pause(): string {
    if (this.paused) return `${aiName(this.app)} is already paused. /automation resume hands back.`;
    this.paused = true;
    this.hooks.stopMoving();
    this.holdRoutine();
    return `${aiName(this.app)} is paused: its calls are refused. /automation resume hands back.`;
  }

  resume(): string {
    const was = this.paused || this.control === 'player';
    this.paused = false;
    this.control = 'ai';
    if (this.carryOn()) return `${aiName(this.app)} can play again; its routine carries on.`;
    return was ? `${aiName(this.app)} can play again.` : `${aiName(this.app)} already has control.`;
  }

  /** The state line for /automation ai. */
  summary(goal: string | null): string {
    const last = this.history[this.history.length - 1];
    const parts = [this.paused ? 'paused' : this.control === 'player' ? 'you have control' : `${aiName(this.app)} has control`];
    if (last) parts.push(`last call ${last.method} ${Math.max(0, Math.round((this.now() - last.at) / 1000))} s ago`);
    if (goal) parts.push(`goal: ${goal}`);
    return parts.join(' · ');
  }

  /** The last n calls, newest last, for the player. */
  recent(n = 10): string[] {
    return this.history.slice(-n).map((h) => `${new Date(h.at).toTimeString().slice(0, 8)} ${h.method} ${h.ok ? 'ok' : 'refused/failed'} ${h.ms} ms`);
  }
}
