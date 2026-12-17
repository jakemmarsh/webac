/**
 * Structured one-line JSON logs (RELEASE: public hosting). Every line is a
 * single JSON object — `{"t":"<iso>","level":"info","event":"session_close",...}`
 * — so CloudWatch (tools/aws-logs.sh) and any log shipper can filter on fields.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;
export type Logger = (level: LogLevel, event: string, fields?: LogFields) => void;

/** Serialize one log line. Errors become their message; bigint becomes a string. */
export function formatLogLine(level: LogLevel, event: string, fields: LogFields = {}, now: Date = new Date()): string {
  return JSON.stringify({ t: now.toISOString(), level, event, ...fields }, (_k, v) => {
    if (v instanceof Error) return v.message;
    if (typeof v === 'bigint') return v.toString();
    return v;
  });
}

/** The default logger: info/debug to stdout, warn/error to stderr. Debug lines
 *  only when `debug` is on (per-packet logging is real overhead). */
export function makeLogger(debug: boolean): Logger {
  return (level, event, fields) => {
    if (level === 'debug' && !debug) return;
    const line = formatLogLine(level, event, fields);
    if (level === 'warn' || level === 'error') console.error(line);
    else console.log(line);
  };
}

/** Wrap a logger so a given event logs at most once per intervalMs, adding a
 *  `suppressed` count of the calls swallowed since the last line. */
export function rateLimitedLog(log: Logger, intervalMs: number, now: () => number = Date.now): Logger {
  const keyed = keyedRateLimitedLog(log, intervalMs, now, 1);
  return (level, event, fields) => keyed('', level, event, fields);
}

export type KeyedLogger = (key: string, level: LogLevel, event: string, fields?: LogFields) => void;

/**
 * rateLimitedLog per key: each key logs at most once per intervalMs, and its next line carries the
 * `suppressed` count of the calls swallowed since. At most `maxKeys` keys are tracked (a key can be
 * the client's to choose): when full, keys quiet for a whole interval are forgotten, and if none
 * is, the new key shares one overflow slot, so the log stays bounded whatever the keys are.
 */
export function keyedRateLimitedLog(log: Logger, intervalMs: number, now: () => number = Date.now, maxKeys = 512): KeyedLogger {
  const slots = new Map<string, { last: number; suppressed: number }>();
  const overflow = { last: -Infinity, suppressed: 0 };
  return (key, level, event, fields) => {
    const t = now();
    let slot = slots.get(key);
    if (!slot) {
      if (slots.size >= maxKeys) {
        for (const [k, s] of slots) if (t - s.last >= intervalMs) slots.delete(k);
      }
      if (slots.size >= maxKeys) slot = overflow;
      else { slot = { last: -Infinity, suppressed: 0 }; slots.set(key, slot); }
    }
    if (t - slot.last >= intervalMs) {
      log(level, event, slot.suppressed > 0 ? { ...fields, suppressed: slot.suppressed } : fields);
      slot.last = t;
      slot.suppressed = 0;
    } else {
      slot.suppressed++;
    }
  };
}
