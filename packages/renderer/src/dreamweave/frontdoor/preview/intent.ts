/**
 * DreamWeave front door preview: intent prefetch (owner-approved policy).
 *
 * When the pointer or the keyboard focus RESTS on an option control for
 * INTENT_REST_MS, that one option's pieces are fetched, so the click finds
 * them resident. Moving on before the rest elapses cancels it. Never a
 * blanket prefetch, and off entirely on a constrained connection: Save-Data
 * on, or an effectiveType of slow-2g / 2g / 3g.
 */

export const INTENT_REST_MS = 150;

/** The slice of `navigator` the policy reads. */
export interface NavigatorLike {
  connection?: { saveData?: boolean; effectiveType?: string } | null;
}

const SLOW_TYPES = new Set(['slow-2g', '2g', '3g']);

/** Whether intent prefetch may run on this connection. */
export function intentPrefetchAllowed(nav: NavigatorLike | undefined = globalThis.navigator as NavigatorLike | undefined): boolean {
  const c = nav?.connection;
  if (!c) return true;
  if (c.saveData === true) return false;
  return !(c.effectiveType !== undefined && SLOW_TYPES.has(c.effectiveType));
}

export interface IntentTimers {
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

const defaultTimers: IntentTimers = {
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/**
 * A rest detector: `rest(key, run)` arms one timer (replacing any armed one);
 * `run` fires after INTENT_REST_MS unless `leave()` or another `rest` came
 * first. The same key resting again keeps the armed timer.
 */
export class IntentRest {
  private handle: unknown = null;
  private key: string | null = null;
  /** Fired intents, for probes. */
  fired = 0;

  constructor(
    private readonly allowed: () => boolean = () => intentPrefetchAllowed(),
    private readonly timers: IntentTimers = defaultTimers,
    private readonly restMs = INTENT_REST_MS,
  ) {}

  rest(key: string, run: () => void): void {
    if (!this.allowed()) { this.leave(); return; }
    if (this.handle !== null && key === this.key) return;
    this.leave();
    this.key = key;
    this.handle = this.timers.setTimer(() => {
      this.handle = null;
      this.key = null;
      this.fired++;
      run();
    }, this.restMs);
  }

  leave(): void {
    if (this.handle !== null) this.timers.clearTimer(this.handle);
    this.handle = null;
    this.key = null;
  }
}
