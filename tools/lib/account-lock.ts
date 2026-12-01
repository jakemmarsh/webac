/**
 * account-lock - one game account, one tool at a time, across processes.
 *
 * ACE allows one session per account: a second login drops the first. Several automated sessions on one
 * workstation drive the same local server through these tools, and two of them on one account silently
 * break each other (2026-12-01: a hitch-probe run on testacjs was dropped 10 s in by another tool's login
 * on the same account). tools/lib/game-session.ts takes this lock before a tool logs in, and a second tool
 * asking for a locked account gets a one-line refusal naming the holder and exits ACCOUNT_LOCKED_EXIT
 * instead of logging in.
 *
 * The lock is a file per (server target, account), created with O_EXCL ('wx'), holding the holder's pid,
 * side (wsl:<distro> / win32 / darwin / linux), host, tool and start time. The holder rewrites the file in
 * place every HEARTBEAT_EVERY_MS, so its mtime is stamped by the FILESYSTEM's clock, never the holder's.
 * A lock is stale when its mtime is older than HEARTBEAT_STALE_MS by the filesystem's clock (fsNow: the
 * mtime of a probe file the checker writes in the same directory, so WSL / Windows clock skew does not
 * count), or when its holder ran on exactly this side of this host and that pid is gone, or when its holder ran on
 * exactly this side of this host and started more than MAX_AGE_MS ago even with a fresh heartbeat (a wedged or
 * orphaned tool must not hold an account forever; on the same side the two clocks are the same clock). A holder on
 * another side (Windows vs WSL, another distro or host) is judged by its heartbeat alone.
 *
 * Breaking a stale lock (breakStaleLock) takes `<lock>.breaking` exclusively first; only that winner re-reads
 * the lock, re-checks it is still stale, and unlinks it. Each guard carries a nonce; a guard older than
 * GUARD_ABANDONED_MS is abandoned, and is removed only if a re-read finds the same nonce. Nothing is renamed aside,
 * so no tombstone files are produced. Clock probe files (`.clock-*`) older than CLOCK_PROBE_SWEEP_MS by the
 * directory's own clock are swept whenever a claim enters the directory.
 *
 * Where the lock lives (lockDirFor): Windows uses C:\ProgramData\dreamweave-web\account-locks and WSL uses
 * /mnt/c/ProgramData/dreamweave-web/account-locks, the same directory seen from both sides, so a WSL tool and
 * a Windows tool exclude each other, but only when /mnt/c really is the Windows drive (/mnt/c/Windows exists);
 * otherwise WSL locks are WSL-local and the tool says so. A pid cannot be checked across that boundary, so a
 * holder on the other side is judged by its heartbeat alone. macOS and plain Linux use the OS temp dir.
 *
 * The pure functions here are self-tested by tools/account-lock.selftest.ts. The IO functions take the
 * directory explicitly, so the self-test runs them against a throwaway directory.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';

// -- Accounts --------------------------------------------------------------

/** Which default account a tool logs in as when AC_ACCOUNT is unset. */
export type AccountRole = 'shared' | 'perf';

/**
 * The perf and measurement tools' own account (tools/hitch-probe.ts, tools/perf-login-hitch.ts,
 * tools/measure-perf.ts and the other perf-* tools). Distinct from the shared harness default, so a
 * measurement never shares a session with a probe, a capture or a retail A/B.
 */
export const PERF_ACCOUNT = 'perfacjs';
/** The character the perf tools create on PERF_ACCOUNT when it has none (character names are unique per server). */
export const PERF_CHARACTER = 'Perf Bench';

/** The harness default for every non-perf tool (unchanged): testacjs2 on macOS, testacjs elsewhere. */
export function sharedDefaultAccount(platform: NodeJS.Platform): string {
  return platform === 'darwin' ? 'testacjs2' : 'testacjs';
}

/** The account a tool logs in as: AC_ACCOUNT when set, else the role's default. */
export function defaultAccount(opts: { role?: AccountRole; env: NodeJS.ProcessEnv; platform: NodeJS.Platform }): string {
  if (opts.env.AC_ACCOUNT !== undefined) return opts.env.AC_ACCOUNT;
  return opts.role === 'perf' ? PERF_ACCOUNT : sharedDefaultAccount(opts.platform);
}

/**
 * The one-time setup an account needs before a tool can use its admin commands, as a message, or null when nothing
 * is missing. `staff` is the page's own reading of the login description (STAFF_CHECK_JS): false = a plain player,
 * whose @telepoi / @teleloc / @ci (Developer commands) the server ignores without a reply; null = the page could not
 * say (staffUnknownLine), which is not treated as missing.
 */
export function staffSetupProblem(account: string, staff: boolean | null): string | null {
  if (staff !== false) return null;
  return `account-setup: account '${account}' is not Developer or Admin on this server, so its admin commands `
    + `(@telepoi, @teleloc, @ci) would be ignored. Run once in the ACE server console: set-accountaccess ${account} 4 `
    + `(an account that does not exist yet: accountcreate ${account} ${account} 4), then run the tool again. `
    + `AC_ACCOUNT=<account> runs on another account instead.`;
}

/** The line printed when the page cannot report staff status (an older build without the hook). */
export function staffUnknownLine(account: string): string {
  return `account-setup: could not check staff status for '${account}' (no gameUI.mapTeleportAllowed on this build); continuing. Admin commands are ignored silently if it is a plain player.`;
}

/**
 * Page-side source: whether the logged-in character carries staff flags (window.__ac.gameUI.mapTeleportAllowed,
 * true for IsAdmin / IsArch, which ACE sets from the account's Admin / Developer access level when
 * Server.Accounts.OverrideCharacterPermissions is on, or for a PSR advocate). null when the hook is absent.
 */
export const STAFF_CHECK_JS = "(() => { const ui = window.__ac && window.__ac.gameUI; return ui && typeof ui.mapTeleportAllowed === 'function' ? !!ui.mapTeleportAllowed() : null; })()";

// -- Exit codes --------------------------------------------------------------

/** A tool refused a locked account (EX_TEMPFAIL). */
export const ACCOUNT_LOCKED_EXIT = 75;
/** The account lacks its one-time setup (EX_CONFIG). */
export const ACCOUNT_SETUP_EXIT = 78;
/** The lock directory could not be created (EX_CANTCREAT). */
export const ACCOUNT_LOCK_DIR_EXIT = 73;
/** A bad AC_ACCOUNT_WAIT (EX_USAGE; exit 2 means a breached budget in measure-perf / perf-soak). */
export const ACCOUNT_USAGE_EXIT = 64;

// -- Lock keys -------------------------------------------------------------

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|::1|0\.0\.0\.0|0:0:0:0:0:0:0:1)$/i;

/**
 * The server a game URL logs into, as a lock key: the bridge's host (the `bridge=` parameter), or the page's own
 * host when there is none. Every loopback host is 'local': two local bridges (ws://localhost:9090 and :9097) reach
 * the same local ACE, so they must share one lock. Ports are ignored for the same reason.
 */
export function serverTargetOf(gameUrl: string): string {
  let u: URL;
  try { u = new URL(gameUrl); } catch { return 'unknown'; }
  let host = u.hostname;
  const bridge = u.searchParams.get('bridge');
  if (bridge) { try { host = new URL(bridge).hostname; } catch { /* keep the page host */ } }
  return targetOfHost(host);
}

/** A bridge URL or bare host as a lock key (see serverTargetOf). */
export function targetOfHost(hostOrUrl: string): string {
  let host = hostOrUrl;
  if (/^[a-z]+:\/\//i.test(hostOrUrl)) { try { host = new URL(hostOrUrl).hostname; } catch { /* as given */ } }
  host = host.replace(/^\[|\]$/g, '').toLowerCase();
  return LOOPBACK.test(host) ? 'local' : (host || 'unknown');
}

/** The account a game URL logs in as (lowercased: ACE lowercases account names), or null when the URL names none. */
export function accountOf(gameUrl: string): string | null {
  try {
    const a = new URL(gameUrl).searchParams.get('account');
    return a ? a.toLowerCase() : null;
  } catch { return null; }
}

const safe = (s: string): string => s.toLowerCase().replace(/[^a-z0-9._-]/g, '_');

/** The lock file's name for (target, account). */
export function lockFileName(target: string, account: string): string {
  return `${safe(target)}--${safe(account)}.lock`;
}

// -- Where the lock lives --------------------------------------------------

/** 'wsl:<distro>' (or 'wsl' when the distro is unknown), 'win32', 'darwin', 'linux', ... */
export type Side = string;

export const isWslSide = (side: Side): boolean => side === 'wsl' || side.startsWith('wsl:');

/** Which side of the workstation this process runs on. `procVersion` is /proc/version's text (Linux only). */
export function sideOf(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, procVersion: string | null): Side {
  if (platform === 'linux' && env.WSL_DISTRO_NAME) return `wsl:${env.WSL_DISTRO_NAME}`;
  if (platform === 'linux' && /microsoft/i.test(procVersion ?? '')) return 'wsl';
  return platform;
}

export interface LockDir {
  dir: string;
  sharedAcrossWslAndWindows: boolean;
  /** A line to print once when the lock is less shared than it could be. */
  note?: string;
}

/**
 * The lock directory, and whether WSL and Windows see the same one. WSL maps C:\ProgramData to /mnt/c/ProgramData,
 * trusted only when `windowsDriveMounted` (/mnt/c/Windows exists); a Windows ProgramData on another drive would break
 * that mapping (not the case on this workstation).
 */
export function lockDirFor(side: Side, env: NodeJS.ProcessEnv, osTmp: string, windowsDriveMounted: boolean): LockDir {
  if (side === 'win32') return { dir: win32.join(env.ProgramData || 'C:\\ProgramData', 'dreamweave-web', 'account-locks'), sharedAcrossWslAndWindows: true };
  if (isWslSide(side)) {
    if (windowsDriveMounted) return { dir: '/mnt/c/ProgramData/dreamweave-web/account-locks', sharedAcrossWslAndWindows: true };
    const dir = posix.join(osTmp, 'dreamweave-web-account-locks');
    return { dir, sharedAcrossWslAndWindows: false, note: `account-lock: /mnt/c/Windows not found, so /mnt/c is not the Windows drive; account locks are WSL-local only (${dir}) and do not exclude Windows tools` };
  }
  return { dir: posix.join(osTmp, 'dreamweave-web-account-locks'), sharedAcrossWslAndWindows: false };
}

/** The one-line message for a lock directory that cannot be created. */
export function lockDirErrorLine(dir: string, err: NodeJS.ErrnoException): string {
  return `account-lock: cannot create the lock directory ${dir} (${err.code ?? err.message}); not logging in without the account lock. Fix the directory's permissions or mount, then rerun.`;
}

// -- Holders and staleness -------------------------------------------------

export interface Holder {
  v: 1;
  /** Unique per claim: tells this claim's file from a newer one with the same pid. */
  nonce: string;
  pid: number;
  side: Side;
  host: string;
  /** The tool's script, relative to the repo when possible. */
  tool: string;
  account: string;
  target: string;
  /** ISO start time on the holder's clock: compared (MAX_AGE_MS) only by a checker on exactly the same side and host. */
  startedAt: string;
}

export interface Self { pid: number; side: Side; host: string }

/** Heartbeat period, and how old a heartbeat may get (filesystem clock) before the lock is stale (long synchronous work must fit). */
export const HEARTBEAT_EVERY_MS = 15_000;
export const HEARTBEAT_STALE_MS = 5 * 60_000;
/** An unreadable lock (a holder caught between creating and writing it) is only stale after this long. */
export const UNREADABLE_GRACE_MS = 10_000;
/** A `.breaking` guard older than this belongs to a breaker that died mid-break. */
export const GUARD_ABANDONED_MS = 30_000;
/** A claim held longer than this by a holder on exactly this side of this host is stale, heartbeat or not. */
export const MAX_AGE_MS = 24 * 3600_000;
/** Leftover `.clock-*` probe files older than this (directory clock) are swept. */
export const CLOCK_PROBE_SWEEP_MS = 10 * 60_000;
/** AC_ACCOUNT_WAIT is capped here. */
export const MAX_WAIT_SEC = 600;

/** A lock file's text as a Holder, or null when it is not one (empty, partly written, foreign). */
export function parseHolder(text: string): Holder | null {
  let o: unknown;
  try { o = JSON.parse(text); } catch { return null; }
  if (!o || typeof o !== 'object') return null;
  const h = o as Record<string, unknown>;
  if (h.v !== 1 || typeof h.nonce !== 'string' || typeof h.pid !== 'number' || !Number.isInteger(h.pid) || h.pid <= 0
    || typeof h.side !== 'string' || typeof h.host !== 'string' || typeof h.tool !== 'string'
    || typeof h.account !== 'string' || typeof h.target !== 'string' || typeof h.startedAt !== 'string') return null;
  return h as unknown as Holder;
}

/** "pid 4432 (wsl:Ubuntu on box) tools/hitch-probe.ts since 2026-12-01T15:43:03Z". */
export function formatHolder(h: Holder): string {
  return `pid ${h.pid} (${h.side}${h.host ? ` on ${h.host}` : ''}) ${h.tool} since ${h.startedAt.replace(/\.\d{3}Z$/, 'Z')}`;
}

/**
 * Why an existing lock is stale, or null when it must be honoured. `heartbeatMs` is the lock file's mtime and
 * `fsNowMs` the same filesystem's current time (fsNow), so the two come from one clock. `pidAlive` is only asked
 * about a holder on exactly this side of this host, and only such a holder's startedAt is compared with `procNowMs`
 * (this process's clock, the same clock the holder stamped it with).
 */
export function staleReason(holder: Holder | null, heartbeatMs: number, fsNowMs: number, self: Self, pidAlive: (pid: number) => boolean, procNowMs: number = Date.now()): string | null {
  const beatAge = fsNowMs - heartbeatMs;
  if (!holder) return beatAge > UNREADABLE_GRACE_MS ? `unreadable lock file, last written ${Math.round(beatAge / 1000)} s ago` : null;
  if (beatAge > HEARTBEAT_STALE_MS) return `no heartbeat for ${Math.round(beatAge / 1000)} s (bound ${HEARTBEAT_STALE_MS / 1000} s)`;
  const sameSide = holder.side === self.side && holder.host === self.host;
  if (sameSide && holder.pid !== self.pid && !pidAlive(holder.pid)) return `holder pid ${holder.pid} is gone`;
  const age = procNowMs - Date.parse(holder.startedAt);
  if (sameSide && Number.isFinite(age) && age > MAX_AGE_MS) return `held for ${(age / 3600_000).toFixed(1)} h on this side (bound ${MAX_AGE_MS / 3600_000} h)`;
  return null;
}

export type ClaimDecision =
  | { kind: 'free' }
  | { kind: 'stale'; reason: string }
  | { kind: 'held'; holder: Holder | null };

/** What to do about the lock file found on disk (null = none). */
export function decideClaim(existing: { holder: Holder | null; mtimeMs: number } | null, self: Self, fsNowMs: number, pidAlive: (pid: number) => boolean, procNowMs: number = Date.now()): ClaimDecision {
  if (!existing) return { kind: 'free' };
  const reason = staleReason(existing.holder, existing.mtimeMs, fsNowMs, self, pidAlive, procNowMs);
  return reason ? { kind: 'stale', reason } : { kind: 'held', holder: existing.holder };
}

/** The one-line refusal. */
export function refusalLine(account: string, target: string, holder: Holder | null, lockPath: string): string {
  const who = holder ? formatHolder(holder) : 'a holder whose lock file is still being written';
  return `account-lock: account '${account}' on ${target} is in use by ${who}; not logging in (it would drop that session). `
    + `Use another account (AC_ACCOUNT=<name>) or wait for it (AC_ACCOUNT_WAIT=<seconds>, at most ${MAX_WAIT_SEC}). Lock: ${lockPath}`;
}

/** AC_ACCOUNT_WAIT as whole seconds (0 when unset), or an error. */
export function parseWaitSec(raw: string | undefined): { sec: number; error?: string } {
  if (raw === undefined || raw === '') return { sec: 0 };
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return { sec: 0, error: `AC_ACCOUNT_WAIT must be a number of seconds >= 0 (got '${raw}')` };
  return { sec: Math.min(Math.round(n), MAX_WAIT_SEC) };
}

/** Whether a pid is alive on this side (EPERM = alive but not ours). */
export function pidAliveHere(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

// -- File IO ---------------------------------------------------------------

/** The lock file on disk: its raw text, parsed holder and mtime; null when there is none. */
export function readLock(path: string): { raw: string; holder: Holder | null; mtimeMs: number } | null {
  try {
    const mtimeMs = statSync(path).mtimeMs;
    const raw = readFileSync(path, 'utf8');
    return { raw, holder: parseHolder(raw), mtimeMs };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * The filesystem's current time in `dir`: write a probe file there and read its mtime. Comparing a lock's mtime
 * with this uses one clock (the filesystem's) on both sides, so a skewed process clock cannot make a live lock look
 * stale or a dead one look live.
 */
export function fsNow(dir: string): number {
  const probe = join(dir, `.clock-${process.pid}-${randomUUID()}`);
  writeFileSync(probe, '');
  try { return statSync(probe).mtimeMs; } finally { try { unlinkSync(probe); } catch { /* ignore */ } }
}

/** Steps of breakStaleLock a self-test can hook into. */
export type BreakStep = 'guarded' | 'guard-judged-abandoned';

/**
 * Break a stale lock safely against any number of contenders. Takes `<lock>.breaking` exclusively; only that winner
 * re-reads the lock, asks `stillStale` about what it finds now, and unlinks it; then removes the guard. A guard older
 * than GUARD_ABANDONED_MS (filesystem clock) is removed as abandoned, and the caller retries. Returns the reason the
 * lock was broken, or null when it was not (another breaker holds the guard, or the lock is no longer stale).
 */
export function breakStaleLock(path: string, stillStale: (cur: { holder: Holder | null; mtimeMs: number }) => string | null, clock: () => number, hook?: (step: BreakStep) => void): string | null {
  const guard = `${path}.breaking`;
  let fd: number;
  try { fd = openSync(guard, 'wx'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    try {
      const seen = readFileSync(guard, 'utf8');
      if (clock() - statSync(guard).mtimeMs > GUARD_ABANDONED_MS) {
        hook?.('guard-judged-abandoned');
        // Only the guard judged abandoned: a breaker that replaced it in between has a new nonce.
        if (readFileSync(guard, 'utf8') === seen) unlinkSync(guard);
      }
    } catch { /* gone or busy: retry later */ }
    return null;
  }
  const mine = `${process.pid}:${randomUUID()}`;
  try {
    try { writeSync(fd, mine); } finally { closeSync(fd); }
    hook?.('guarded');
    const cur = readLock(path);
    if (!cur) return 'already gone';
    const reason = stillStale(cur);
    if (!reason) return null;
    try { unlinkSync(path); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return null; }
    return reason;
  } finally {
    try { if (readFileSync(guard, 'utf8') === mine) unlinkSync(guard); } catch { /* ignore */ }
  }
}

/** Remove `.clock-*` probe files older than CLOCK_PROBE_SWEEP_MS by the directory's own clock (`fsNowMs`). Returns how many. */
export function sweepClockProbes(dir: string, fsNowMs: number): number {
  let n = 0;
  for (const f of readdirSync(dir)) {
    if (!f.startsWith('.clock-')) continue;
    const p = join(dir, f);
    try { if (fsNowMs - statSync(p).mtimeMs > CLOCK_PROBE_SWEEP_MS) { unlinkSync(p); n++; } } catch { /* gone or busy */ }
  }
  return n;
}

export type TryClaimResult =
  | { ok: true; broke: string[] }
  | { ok: false; holder: Holder | null; broke: string[] };

/** One attempt: create the lock, or report who holds it, breaking stale locks on the way. `clock` = fsNow of the lock's directory. */
export function tryClaimOnce(path: string, holder: Holder, self: Self, pidAlive: (pid: number) => boolean,
  clock: () => number = () => fsNow(dirname(path)), hook?: (step: BreakStep) => void): TryClaimResult {
  const broke: string[] = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      try { writeSync(fd, JSON.stringify(holder)); } finally { closeSync(fd); }
      return { ok: true, broke };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const existing = readLock(path);
    const d = decideClaim(existing, self, clock(), pidAlive, Date.now());
    if (d.kind === 'free') continue;
    if (d.kind === 'held') return { ok: false, holder: d.holder, broke };
    const was = existing?.holder ? formatHolder(existing.holder) : 'unknown holder';
    const reason = breakStaleLock(path, (cur) => staleReason(cur.holder, cur.mtimeMs, clock(), self, pidAlive), clock, hook);
    if (reason) broke.push(`account-lock: broke a stale lock on '${holder.account}' (${was}): ${reason}`);
  }
  const last = readLock(path);
  return { ok: false, holder: last?.holder ?? null, broke };
}

/** Release a claim: delete the file only when it is still this claim's. */
export function releaseLock(path: string, nonce: string): void {
  const cur = readLock(path);
  if (cur?.holder?.nonce === nonce) { try { unlinkSync(path); } catch { /* already gone */ } }
}

export type HeartbeatResult = 'ok' | 'missing' | 'recreated' | 'lost';

/**
 * Refresh the heartbeat by rewriting the file's own bytes in place (the filesystem stamps the mtime with its clock).
 * A missing file is tolerated once ('missing': a breaker may be between steps); missing again, it is re-created with
 * this claim's own holder (its nonce is this claim's alone) unless someone else created one first ('lost').
 * 'lost' also means the file now holds another claim.
 */
export function heartbeat(path: string, holder: Holder, state: { missed: number }): HeartbeatResult {
  const cur = readLock(path);
  if (cur && cur.holder?.nonce === holder.nonce) {
    state.missed = 0;
    try { writeFileSync(path, cur.raw, { flag: 'r+' }); return 'ok'; } catch { return 'missing'; }
  }
  if (cur) return 'lost';
  if (state.missed === 0) { state.missed = 1; return 'missing'; }
  try {
    writeFileSync(path, JSON.stringify(holder), { flag: 'wx' });
    state.missed = 0;
    return 'recreated';
  } catch {
    return readLock(path)?.holder?.nonce === holder.nonce ? 'ok' : 'lost';
  }
}

// -- Process-level claims --------------------------------------------------

export class AccountLockedError extends Error {
  // A plain field, not a constructor parameter property: Node's type stripping (a Windows node running this file
  // directly) rejects parameter properties.
  readonly holder: Holder | null;
  constructor(message: string, holder: Holder | null) { super(message); this.holder = holder; }
}

/** The lock directory could not be created: `message` is the one line to print. */
export class AccountLockDirError extends Error {}

export interface ClaimOptions {
  account: string;
  target: string;
  tool: string;
  /** Lock directory (default: lockDirFor this side). */
  dir?: string;
  /** Seconds to wait for a held lock (default 0). */
  waitSec?: number;
  log?: (line: string) => void;
}

export interface AccountClaim { path: string; account: string; target: string; release(): void }

interface Held { holder: Holder; path: string; count: number; timer: ReturnType<typeof setInterval> }
const HELD = new Map<string, Held>();
let hooksInstalled = false;
let noteShown = false;

function readProcVersion(): string | null {
  try { return readFileSync('/proc/version', 'utf8'); } catch { return null; }
}

export function thisSide(): Side {
  return sideOf(process.platform, process.env, process.platform === 'linux' ? readProcVersion() : null);
}

export function defaultLockDir(): LockDir {
  const side = thisSide();
  return lockDirFor(side, process.env, tmpdir(), isWslSide(side) && existsSync('/mnt/c/Windows'));
}

function releaseAllNow(): void {
  for (const h of HELD.values()) { clearInterval(h.timer); releaseLock(h.path, h.holder.nonce); }
  HELD.clear();
}

function installHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;
  process.on('exit', releaseAllNow);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    const onSig = (): void => {
      releaseAllNow();
      // Only ours: keep the default (terminate) behaviour. With other listeners the tool owns its shutdown.
      if (process.listenerCount(sig) === 1) { process.removeListener(sig, onSig); process.kill(process.pid, sig); }
    };
    try { process.on(sig, onSig); } catch { /* signal not supported here (SIGHUP on Windows) */ }
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Claim (target, account) for this process, waiting up to `waitSec` for a holder to let go. Reentrant within a
 * process (a tool that logs the same account in twice on purpose, or relogs). Throws AccountLockedError with the
 * one-line refusal when the account stays held, and AccountLockDirError when the directory cannot be created.
 */
export async function claimAccount(opts: ClaimOptions): Promise<AccountClaim> {
  const log = opts.log ?? ((s: string) => console.error(s));
  let dir = opts.dir;
  if (!dir) {
    const d = defaultLockDir();
    dir = d.dir;
    if (d.note && !noteShown) { log(d.note); noteShown = true; }
  }
  const path = join(dir, lockFileName(opts.target, opts.account));
  const held = HELD.get(path);
  let released = false;
  const handle = (h: Held): AccountClaim => ({
    path, account: opts.account, target: opts.target,
    release() {
      if (released) return;
      released = true;
      h.count--;
      if (h.count <= 0) { clearInterval(h.timer); HELD.delete(path); releaseLock(path, h.holder.nonce); }
    },
  });
  if (held) { held.count++; return handle(held); }
  try { mkdirSync(dir, { recursive: true }); } catch (e) { throw new AccountLockDirError(lockDirErrorLine(dir, e as NodeJS.ErrnoException)); }
  const lockDir = dir;
  // Only a failed mkdir or clock-probe write is "cannot create the lock directory" (exit 73); any other error from a
  // claim attempt keeps its own message.
  const clock = (): number => { try { return fsNow(lockDir); } catch (e) { throw new AccountLockDirError(lockDirErrorLine(lockDir, e as NodeJS.ErrnoException)); } };
  try { sweepClockProbes(lockDir, clock()); } catch (e) { if (e instanceof AccountLockDirError) throw e; /* a sweep failure is not fatal */ }
  const self: Self = { pid: process.pid, side: thisSide(), host: hostname() };
  const holder: Holder = {
    v: 1, nonce: randomUUID(), pid: self.pid, side: self.side, host: self.host,
    tool: opts.tool, account: opts.account, target: opts.target, startedAt: new Date().toISOString(),
  };
  const waitSec = opts.waitSec ?? 0;
  const deadline = Date.now() + waitSec * 1000;
  let announced = false;
  for (;;) {
    let r: TryClaimResult;
    r = tryClaimOnce(path, holder, self, pidAliveHere, clock);
    for (const line of r.broke) log(line);
    if (r.ok) break;
    if (Date.now() >= deadline) throw new AccountLockedError(refusalLine(opts.account, opts.target, r.holder, path), r.holder);
    if (!announced) { log(`account-lock: '${opts.account}' on ${opts.target} is held by ${r.holder ? formatHolder(r.holder) : 'another tool'}; waiting up to ${waitSec} s (AC_ACCOUNT_WAIT)`); announced = true; }
    await sleep(2000);
  }
  installHooks();
  const beat = { missed: 0 };
  const h: Held = { holder, path, count: 1, timer: setInterval(() => {
    // Never let an I/O error here (EBUSY / EPERM from a scanner on /mnt/c) kill the tool: retry next tick.
    let res: HeartbeatResult;
    try { res = heartbeat(path, holder, beat); } catch { return; }
    if (res === 'recreated') log(`account-lock: the lock on '${opts.account}' had vanished; re-created it`);
    if (res === 'lost') { log(`account-lock: the lock on '${opts.account}' now belongs to another claim; another tool may log in on it`); clearInterval(h.timer); }
  }, HEARTBEAT_EVERY_MS) };
  h.timer.unref?.();
  HELD.set(path, h);
  return handle(h);
}

/** Test hook: forget in-process claims without touching files. */
export function __resetForTests(): void {
  for (const h of HELD.values()) clearInterval(h.timer);
  HELD.clear();
}
