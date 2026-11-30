/**
 * perf-measure-lib - shared guards and a pure helper for the Phase 0 measurement tools
 * (perf-login-hitch, perf-material-census, perf-park, perf-profile-full).
 *
 * - refuseAttach: these tools launch their own muted Chromium; the CDP attach path
 *   (tools/lib/game-session.ts openSession) does not add --mute-audio, so attach is refused.
 * - assertLocalTarget: the page URL host and its bridge= value must be loopback, so a measurement
 *   tool (which sends admin commands) can never be pointed at a hosted or live environment by an
 *   AC_URL / AC_BASE / AC_BRIDGE environment override. AC_ALLOW_REMOTE=1 overrides.
 * - tagLongFrames: pairs each long frame with the portal-space state before and after it.
 */

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Exit non-zero when --attach or AC_ATTACH is present (unmuted CDP path). */
export function refuseAttach(tool: string, argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): void {
  if (argv.includes('--attach') || env.AC_ATTACH) {
    console.error(`[${tool}] --attach / AC_ATTACH is not supported: an attached Chrome is not launched with --mute-audio. This tool launches its own muted Chromium.`);
    process.exit(1);
  }
}

/** Returns an error message when the URL or its bridge= value is not loopback, else null. Pure. */
export function localTargetError(url: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return `unparseable URL: ${url.replace(/password=[^&]*/, 'password=...')}`; }
  if (!LOOPBACK.has(u.hostname)) return `page host ${u.hostname} is not localhost / 127.0.0.1 / [::1]`;
  const bridge = u.searchParams.get('bridge');
  if (bridge) {
    let b: URL;
    try { b = new URL(bridge); } catch { return `unparseable bridge= value: ${bridge}`; }
    if (!LOOPBACK.has(b.hostname)) return `bridge host ${b.hostname} is not localhost / 127.0.0.1 / [::1]`;
  }
  return null;
}

/** Exit 2 unless the target is local (override: AC_ALLOW_REMOTE=1). Call before any navigation. */
export function assertLocalTarget(tool: string, url: string, env: NodeJS.ProcessEnv = process.env): void {
  const err = localTargetError(url);
  if (err && env.AC_ALLOW_REMOTE !== '1') {
    console.error(`[${tool}] refusing non-local target: ${err}. These tools send admin commands; set AC_ALLOW_REMOTE=1 only if you mean it.`);
    process.exit(2);
  }
}

export interface StateRecord { t: number; tunnel: boolean }
export type TunnelTransition = 'in' | 'out' | 'inside' | 'none';
export interface FrameTag { before: boolean; after: boolean; tunnel: boolean; transition: TunnelTransition }

/**
 * Tag a long frame [start, end] (page ms) with the portal-space state BEFORE it and AFTER it.
 * `records` are per-rAF-tick samples sorted by t; the record at tick t_k holds the state after the
 * work of the frame that ended at t_k. before = last record with t <= start; after = first record
 * with t >= end (the last record when none is later). A frame is tunnel when before || after.
 * With no earlier record, `before` is false.
 */
export function tagLongFrame(records: StateRecord[], start: number, end: number): FrameTag {
  let before = false;
  for (let i = records.length - 1; i >= 0; i--) if (records[i].t <= start) { before = records[i].tunnel; break; }
  const next = records.find((r) => r.t >= end) ?? records[records.length - 1];
  const after = !!next && next.tunnel;
  const transition: TunnelTransition = before && after ? 'inside' : after ? 'in' : before ? 'out' : 'none';
  return { before, after, tunnel: before || after, transition };
}
