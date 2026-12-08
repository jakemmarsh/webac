/**
 * PERF.warm-boot-slow-breakdown / OBS.boot-stall-open-step — one boot request
 * attempt, time-limited: a request with no answer in `timeoutMs` is aborted
 * and the attempt rejects ("<what>: no answer in N ms"), so a stalled request
 * never holds the boot without limit. Shared by the set pointer
 * (DatStore fetchPointerRetried) and the era's hosted-file probes
 * (EraBoot headLooksLikeDat).
 *
 * BUG.boot-pointer-stall-hedge (2026-12-08): an attempt may be hedged. Prod
 * 2026-12-08 00:12Z: an end-of-retail boot's pointer (a ~1 KB JSON, normally
 * 100-500 ms, a healthy cold edge ≤ ~2 s) had no answer on attempt 1 or 2,
 * each waiting the full 8 s, and the player reloaded 3 s into attempt 3 (19 s
 * on the loading screen); the reloaded page got it at once. A stalled request
 * (a dead connection the browser keeps waiting on) is the shape, and a fresh
 * request gets through. So with `hedge`, a request still unanswered after
 * `hedgeAfterMs` gets ONE more request beside it; the first to answer wins and
 * the other is aborted. The first is never aborted for being slow (only the
 * attempt's `timeoutMs`, unchanged, aborts anything), so a slow but alive
 * request still lands.
 */

/** One boot request attempt's limit (a healthy cold-edge pointer or HEAD is ≤ ~2 s). */
export const BOOT_REQUEST_ATTEMPT_TIMEOUT_MS = 8000;

/**
 * A boot request with no answer this long gets one more request beside it
 * (BUG.boot-pointer-stall-hedge): above a healthy cold edge's ~2 s, so a
 * healthy boot never sends the second, and well inside the 8 s attempt.
 */
export const BOOT_REQUEST_HEDGE_MS = 3000;

export interface AttemptHedge {
  /** Start one more request when the first has no answer after this long (>= timeoutMs: never). */
  hedgeAfterMs: number;
  /** The hedge request is starting (count it as a request). A reporting hook: what it throws is ignored. */
  onHedge?: () => void;
}

/**
 * Run one attempt; each request's `signal` (when the runtime has
 * AbortController) is aborted when the attempt times out, or when another
 * request of the attempt answered first. With `hedge`, at most one extra
 * request starts, and only while the first is still unanswered. The attempt
 * rejects at the limit, or once no request it started is still running
 * (the last error; a first request that fails before the hedge delay
 * rejects at once, as without a hedge).
 */
export function withAttemptTimeout<T>(
  run: (signal: AbortSignal | undefined) => Promise<T>, timeoutMs: number, what: string, hedge?: AttemptHedge,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const controllers: Array<AbortController | null> = [];
    let settled = false;
    let running = 0;
    let hedgeTimer: ReturnType<typeof setTimeout> | null = null;
    let limitTimer: ReturnType<typeof setTimeout> | null = null;
    /** Settle: stop both timers and abort every request but the winner (-1: all). */
    const finish = (winner: number): void => {
      settled = true;
      if (hedgeTimer !== null) clearTimeout(hedgeTimer);
      if (limitTimer !== null) clearTimeout(limitTimer);
      hedgeTimer = limitTimer = null;
      controllers.forEach((ac, i) => { if (i !== winner) ac?.abort(); });
    };
    const start = (): void => {
      const i = controllers.length;
      const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
      controllers.push(ac);
      running++;
      let p: Promise<T>;
      try { p = run(ac?.signal); } catch (err) { p = Promise.reject(err); }
      p.then((v) => {
        running--;
        if (settled) return;
        finish(i);
        resolve(v);
      }, (err) => {
        running--;
        if (settled) return; // a loser's rejection (aborted, or failed after the winner) ends here
        if (running > 0) return; // the other request may still answer
        finish(-1);
        reject(err);
      });
    };
    limitTimer = setTimeout(() => {
      if (settled) return;
      finish(-1);
      reject(new Error(`${what}: no answer in ${timeoutMs} ms`));
    }, timeoutMs);
    if (hedge && hedge.hedgeAfterMs >= 0 && hedge.hedgeAfterMs < timeoutMs) {
      hedgeTimer = setTimeout(() => {
        hedgeTimer = null;
        if (settled) return;
        try { hedge.onHedge?.(); } catch { /* a reporting hook never blocks the request */ }
        start();
      }, hedge.hedgeAfterMs);
    }
    start();
  });
}
