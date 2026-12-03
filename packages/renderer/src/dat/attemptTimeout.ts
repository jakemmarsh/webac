/**
 * PERF.warm-boot-slow-breakdown / OBS.boot-stall-open-step — one boot request
 * attempt, time-limited: a request with no answer in `timeoutMs` is aborted
 * and the attempt rejects ("<what>: no answer in N ms"), so a stalled request
 * never holds the boot without limit. Shared by the set pointer
 * (DatStore fetchPointerRetried) and the era's hosted-file probes
 * (EraBoot headLooksLikeDat).
 */

/** One boot request attempt's limit (a healthy cold-edge pointer or HEAD is ≤ ~2 s). */
export const BOOT_REQUEST_ATTEMPT_TIMEOUT_MS = 8000;

/** Run one attempt; `signal` (when the runtime has AbortController) is aborted when it times out. */
export async function withAttemptTimeout<T>(
  run: (signal: AbortSignal | undefined) => Promise<T>, timeoutMs: number, what: string,
): Promise<T> {
  const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      run(ac?.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { ac?.abort(); reject(new Error(`${what}: no answer in ${timeoutMs} ms`)); }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
