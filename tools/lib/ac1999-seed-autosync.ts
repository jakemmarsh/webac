/**
 * The AC1999 server seed's unattended refresh (tools/ac1999-seed-autosync.ts; docs/ac1999-support.md,
 * "The seed refreshes itself"). Everything that decides is here, as functions with injected
 * dependencies (tests/verify-ac1999-seed-autosync.ts); the tool file only wires the real browser,
 * keychain, file system and child processes.
 *
 * Rules this file holds (each has a test):
 *  - the account and password come from the macOS keychain at run time and reach only the page:
 *    every line written, every thrown message and the capture file go through a redactor first;
 *  - one login per run: the login is submitted once, and a refusal ends the run (never a retry:
 *    the AC1999 server allows 2 accounts / 2 sessions per address and bans abuse);
 *  - character select is as far as it goes (no character is entered or created);
 *  - one run at a time (a lock file naming its owner's pid; a dead owner's lock is taken over).
 */

// ─── Exit codes ─────────────────────────────────────────

export const EXIT = {
  /** Nothing to do: the live seed is upstream's (or this was a --dry-run / --no-upload that went through). */
  current: 0,
  /** Something broke (a read, the browser, the refresh script). The log's last lines say what. */
  failed: 1,
  /** A new seed is live. */
  refreshed: 10,
  /** Upstream ships a migration the public server has not deployed: nothing to capture yet. */
  waiting: 11,
  /** Another run holds the lock. */
  busy: 12,
  /** Jake has to do something first: the login was refused, wrangler is logged out, the keychain item is missing. */
  needsJake: 20,
} as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export const KEYCHAIN_SERVICE = 'webac-ac1999-sync';
/** `-w` LAST: before `-U` it would store the literal "-U" as the password, without a word. */
export const KEYCHAIN_SETUP = `security add-generic-password -s ${KEYCHAIN_SERVICE} -a "<account>" -U -w`;
export const AC1999_WORLD_ID = 'ac1999';
export const SITE_URL = 'https://playwebac.com/';
/** A run's profile holds the end-of-retail boot's cache and the 1999 set (OPFS, up to ~2.4 GB) for its few minutes. */
export const MIN_FREE_BYTES = 6 * 1024 ** 3;

// ─── The patches line ───────────────────────────────────

export interface PatchesLine { applied: number; total: number; portal: number; cell: number }

/**
 * main.ts's line once a login push is applied:
 * "[AC:1999] server DAT patches: 1310 of 1310 file(s) applied (portal 10012, cell 10012)".
 * Null for any other line.
 */
export function parsePatchesLine(text: string): PatchesLine | null {
  const m = /^\[AC:1999\] server DAT patches: (\d+) of (\d+) file\(s\) applied \(portal (\d+), cell (\d+)\)/.exec(text);
  return m ? { applied: Number(m[1]), total: Number(m[2]), portal: Number(m[3]), cell: Number(m[4]) } : null;
}

export type PushVerdict =
  | { kind: 'absent' }
  /**
   * "0 of 0": the server's sync answer carried no files (it holds nothing past what the client reported, i.e.
   * the live seed). main.ts prints the line for every datPatch1999 event, an empty one too (Ac1999World.applyEvent
   * counts an empty list as complete and persist writes a manifest with no new files).
   */
  | { kind: 'empty'; line: PatchesLine }
  /** Fewer files applied than sent: the client does not store such a push. */
  | { kind: 'partial'; line: PatchesLine }
  | { kind: 'complete'; line: PatchesLine };

/** What the page's console says about the login push: the last patches line decides. */
export function pushVerdict(consoleLines: readonly string[]): PushVerdict {
  let last: PatchesLine | null = null;
  for (const l of consoleLines) last = parsePatchesLine(l) ?? last;
  if (!last) return { kind: 'absent' };
  if (last.total === 0) return { kind: 'empty', line: last };
  return last.applied === last.total ? { kind: 'complete', line: last } : { kind: 'partial', line: last };
}

/** "[AC:Era] booting 1999 launch era (…)": the page reloaded into the 1999 era for this world. */
export const is1999BootLine = (text: string): boolean => /^\[AC:Era\] booting 1999 launch era/.test(text);

/** The only console lines the tool keeps (numbers and the era's name: nothing a player typed). */
export const isKeptConsoleLine = (text: string): boolean => parsePatchesLine(text) !== null || is1999BootLine(text);

// ─── Redaction ──────────────────────────────────────────

export const REDACTED = '[redacted]';
export type Redact = (text: string) => string;

/**
 * A function that removes every form of the given secrets from a text: as given, any letter case,
 * URL-encoded and JSON-escaped. Empty secrets are skipped. Longer forms go first so a secret that
 * contains another is removed whole.
 */
export function makeRedactor(secrets: readonly string[]): Redact {
  const forms = new Set<string>();
  for (const s of secrets) {
    if (!s) continue;
    for (const f of [s, encodeURIComponent(s), JSON.stringify(s).slice(1, -1)]) if (f) forms.add(f.toLowerCase());
  }
  const ordered = [...forms].sort((a, b) => b.length - a.length);
  if (!ordered.length) return (t) => t;
  const re = new RegExp(ordered.map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
  return (text) => text.replace(re, REDACTED);
}

/** An error's text for a log, redacted, one line, bounded. */
export function safeError(err: unknown, redact: Redact): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redact(raw).split('\n')[0].slice(0, 300);
}

// ─── Keychain ───────────────────────────────────────────

/** Run a command with its output captured (never inherited): { code, out }. */
export type Exec = (file: string, args: readonly string[], opts?: { env?: Record<string, string | undefined>; cwd?: string }) => Promise<{ code: number; out: string }>;

export interface Credentials { account: string; password: string }

/** The account attribute in `security find-generic-password -s <service>` output ("acct"<blob>="name", or hex for non-ASCII). */
export function parseKeychainAccount(attributes: string): string | null {
  const m = /^\s*"acct"<blob>=(?:0x([0-9A-Fa-f]+)\s+)?"((?:[^"\\]|\\.)*)"\s*$/m.exec(attributes);
  if (!m) return null;
  if (m[1]) return Buffer.from(m[1], 'hex').toString('utf8');
  return m[2];
}

/** Is the item there? Reads attributes only (no -w); the output is dropped. */
export async function keychainItemPresent(exec: Exec): Promise<boolean> {
  try { return (await exec('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE])).code === 0; } catch { return false; }
}

export class NeedsJake extends Error {}

/**
 * The account (the item's account attribute) and the password (its secret), read in this process.
 * Throws NeedsJake with a fix and no value in it.
 */
export async function readCredentials(exec: Exec): Promise<Credentials> {
  const missing = `no usable keychain item "${KEYCHAIN_SERVICE}". One-time setup (prompts for the password): ${KEYCHAIN_SETUP}`;
  let attrs: { code: number; out: string }, secret: { code: number; out: string };
  try {
    attrs = await exec('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE]);
    secret = await exec('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w']);
  } catch { throw new NeedsJake(missing); }
  if (attrs.code !== 0 || secret.code !== 0) throw new NeedsJake(missing);
  const account = parseKeychainAccount(attrs.out);
  const password = secret.out.replace(/\r?\n$/, '');
  if (!account) throw new NeedsJake(`the keychain item "${KEYCHAIN_SERVICE}" has no account name. Store it again: ${KEYCHAIN_SETUP}`);
  if (!password) throw new NeedsJake(`the keychain item "${KEYCHAIN_SERVICE}" has an empty password. Store it again: ${KEYCHAIN_SETUP}`);
  // `-w` before `-U` stores the next argument as the password. That literal is no secret, so it may be named.
  if (password === '-U') throw new NeedsJake(`the keychain item "${KEYCHAIN_SERVICE}" holds "-U" as its password (-w was not last when it was stored). Store it again: ${KEYCHAIN_SETUP}`);
  return { account, password };
}

// ─── Preflight ──────────────────────────────────────────

export interface PreflightDeps {
  keychainPresent(): Promise<boolean>;
  wranglerLoggedIn(): Promise<boolean>;
  freeBytes(): number | null;
  pristineDatsPresent(): boolean;
  chromiumPresent(): boolean;
}
export interface PreflightProblem { what: string; fix: string; needsJake: boolean }

/** Everything that must hold before the one login is spent. Each problem carries its exact fix. */
export async function preflight(deps: PreflightDeps, opts: { upload: boolean }): Promise<PreflightProblem[]> {
  const problems: PreflightProblem[] = [];
  if (!(await deps.keychainPresent())) {
    problems.push({ what: `no keychain item "${KEYCHAIN_SERVICE}" (the AC1999 account this logs in with)`, fix: KEYCHAIN_SETUP, needsJake: true });
  }
  if (opts.upload && !(await deps.wranglerLoggedIn())) {
    problems.push({ what: 'wrangler is not logged in to Cloudflare (the upload needs it)', fix: 'npx wrangler@4 login', needsJake: true });
  }
  const free = deps.freeBytes();
  if (free !== null && free < MIN_FREE_BYTES) {
    problems.push({ what: `only ${(free / 1024 ** 3).toFixed(1)} GB free where the run's browser profile goes (needs ${MIN_FREE_BYTES / 1024 ** 3} GB)`, fix: 'free disk space (docs/verification-workflows.md, "Temp profiles and disk hygiene"), then rerun', needsJake: false });
  }
  if (!deps.pristineDatsPresent()) {
    problems.push({ what: 'no pristine 1999 DATs (dat-sets/ac1999-retail/portal.dat + cell.dat here or in the main checkout): the seed cannot be built', fix: 'restore dat-sets/ac1999-retail, then rerun', needsJake: false });
  }
  if (!deps.chromiumPresent()) {
    problems.push({ what: "Playwright's Chromium is not installed", fix: 'npx playwright install chromium', needsJake: false });
  }
  return problems;
}

// ─── Lock ───────────────────────────────────────────────

export interface LockFs {
  /** Create the file with this content only if it does not exist; false when it does. */
  createExclusive(path: string, content: string): boolean;
  read(path: string): string | null;
  remove(path: string): void;
}
export type LockResult = { ok: true; release(): void } | { ok: false; ownerPid: number };

/**
 * One run at a time. The lock file holds its owner's pid; a lock whose owner is dead (or that
 * cannot be read) is removed and taken, once. Release removes it only while it is still ours.
 */
export function acquireLock(path: string, pid: number, fs: LockFs, isAlive: (pid: number) => boolean, now: () => Date = () => new Date()): LockResult {
  const content = (): string => JSON.stringify({ pid, startedAt: now().toISOString() }) + '\n';
  const ownerOf = (): number | null => {
    try { const p = (JSON.parse(fs.read(path) ?? '') as { pid?: unknown }).pid; return typeof p === 'number' && p > 0 ? p : null; } catch { return null; }
  };
  const mine = { ok: true as const, release: (): void => { if (ownerOf() === pid) fs.remove(path); } };
  if (fs.createExclusive(path, content())) return mine;
  const owner = ownerOf();
  if (owner !== null && owner !== pid && isAlive(owner)) return { ok: false, ownerPid: owner };
  fs.remove(path);
  if (fs.createExclusive(path, content())) return mine;
  return { ok: false, ownerPid: ownerOf() ?? 0 };
}

// ─── The one login ──────────────────────────────────────

/** What the capture needs from a browser page. The real one is in tools/ac1999-seed-autosync.ts. */
export interface PageDriver {
  /** Open the site and wait for the launcher's world list. False when it never came. */
  openLauncher(): Promise<boolean>;
  /** Select the world's row with the mouse. 'selected' only when that row, and no other, is the selected one. */
  selectWorld(worldId: string): Promise<'selected' | 'not-listed' | 'blocked' | 'not-selected'>;
  /** Type the account and password into the launcher's fields and press ENTER. Called at most once per run. */
  submitLogin(creds: Credentials): Promise<void>;
  /** Where the page is now. `refusalText` is the text of a refusal dialog / the Disconnected screen, when one shows. */
  status(): Promise<{ atCharSelect: boolean; refusalText: string | null }>;
  /** The kept console lines so far (isKeptConsoleLine). */
  consoleLines(): readonly string[];
  /** The stored push's manifest levels for the one server stored on this origin, or null while none is stored. */
  storedLevel(): Promise<{ portal: number; cell: number } | null>;
  /** Run the capture snippet (tools/lib/ac1999-seed.ts CAPTURE_SNIPPET) and return its object. */
  capture(): Promise<unknown>;
  /** Leave the session: the page lets go of its connection, then the browser closes. Safe to call twice. */
  leave(): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export interface CaptureTimeouts {
  /** From ENTER to character select: the era reload, the 1999 set's download and the server's paced push. */
  charSelectMs: number;
  /** After character select, for the patches line (the push comes before the list; the line just after it). */
  pushLineMs: number;
  /** After the patches line, for the stored manifest at that level. */
  storeMs: number;
  pollMs: number;
}
export const DEFAULT_CAPTURE_TIMEOUTS: CaptureTimeouts = { charSelectMs: 15 * 60_000, pushLineMs: 60_000, storeMs: 120_000, pollMs: 1000 };

export type CaptureOutcome =
  | { kind: 'captured'; capture: unknown; level: { portal: number; cell: number }; files: number }
  /** Character select came with no push (no patches line, or "0 of 0"): the server holds nothing past the live seed. */
  | { kind: 'nothing-pushed' }
  | { kind: 'refused'; text: string }
  | { kind: 'failed'; reason: string };

/**
 * The whole browser part: launcher → the AC1999 world → ONE login → character select → the push
 * applied (N of N) and stored at that level → capture → leave. Every ending leaves the session.
 * The credentials go to submitLogin and nowhere else; every text that comes back is redacted.
 */
export async function captureFlow(page: PageDriver, creds: Credentials, redact: Redact, t: CaptureTimeouts = DEFAULT_CAPTURE_TIMEOUTS, worldId = AC1999_WORLD_ID): Promise<CaptureOutcome> {
  let submitted = false;
  const run = async (): Promise<CaptureOutcome> => {
    if (!(await page.openLauncher())) return { kind: 'failed', reason: 'the launcher never listed its worlds' };
    const sel = await page.selectWorld(worldId);
    if (sel === 'not-listed') return { kind: 'failed', reason: `the launcher lists no world "${worldId}"` };
    if (sel === 'blocked') return { kind: 'failed', reason: `the launcher shows world "${worldId}" as offline or blocked: no login attempted` };
    if (sel !== 'selected') return { kind: 'failed', reason: `could not select world "${worldId}" (another row stayed selected): no login attempted` };
    // The one login. Nothing below calls this again, whatever the server answers.
    submitted = true;
    await page.submitLogin(creds);
    const deadline = page.now() + t.charSelectMs;
    for (;;) {
      const s = await page.status();
      if (s.refusalText !== null) return { kind: 'refused', text: redact(s.refusalText).replace(/\s+/g, ' ').trim().slice(0, 300) };
      if (s.atCharSelect) break;
      if (page.now() >= deadline) return { kind: 'failed', reason: `no character select within ${Math.round(t.charSelectMs / 60_000)} min of ENTER` };
      await page.sleep(t.pollMs);
    }
    if (!page.consoleLines().some(is1999BootLine)) return { kind: 'failed', reason: 'character select came without the 1999 era booting: not the AC1999 world' };
    // The push precedes the list; its line is written once the files are applied.
    const lineDeadline = page.now() + t.pushLineMs;
    let verdict = pushVerdict(page.consoleLines());
    while (verdict.kind === 'absent' && page.now() < lineDeadline) {
      await page.sleep(t.pollMs);
      verdict = pushVerdict(page.consoleLines());
    }
    if (verdict.kind === 'absent' || verdict.kind === 'empty') return { kind: 'nothing-pushed' };
    if (verdict.kind === 'partial') {
      return { kind: 'failed', reason: `the push was applied in part (${verdict.line.applied} of ${verdict.line.total} files): the client does not store it` };
    }
    const want = { portal: verdict.line.portal, cell: verdict.line.cell };
    const storeDeadline = page.now() + t.storeMs;
    for (;;) {
      const got = await page.storedLevel();
      if (got && got.portal === want.portal && got.cell === want.cell) break;
      if (page.now() >= storeDeadline) return { kind: 'failed', reason: `the push (${want.portal} / ${want.cell}) was not stored within ${Math.round(t.storeMs / 1000)} s` };
      await page.sleep(t.pollMs);
    }
    return { kind: 'captured', capture: await page.capture(), level: want, files: verdict.line.total };
  };
  try {
    return await run();
  } catch (err) {
    return { kind: 'failed', reason: `${submitted ? 'after the login was sent' : 'before any login'}: ${safeError(err, redact)}` };
  } finally {
    await page.leave().catch(() => {});
  }
}

/** The capture as the file the refresh reads. Throws (naming nothing) if a credential is anywhere in it. */
export function captureFileText(capture: unknown, creds: Credentials): string {
  const text = JSON.stringify(capture);
  if (makeRedactor([creds.account, creds.password])(text) !== text) throw new Error('the capture holds a credential: not written');
  return text;
}

// ─── The refresh script's result ────────────────────────

export type RefreshResult = 'refreshed' | 'already-live' | 'staged' | 'needs-login' | 'failed';

/** Read tools/ac1999-seed-refresh.sh's exit code and output. */
export function classifyRefresh(code: number, out: string): RefreshResult {
  if (/wrangler is not logged in|STOP: log in first/.test(out)) return 'needs-login';
  if (code !== 0) return 'failed';
  if (/the live seed is already this one: nothing to do/.test(out)) return 'already-live';
  if (/STOPPED before the upload/.test(out)) return 'staged';
  // r2-direct-upload's last line once the pointer reads back through the CDN.
  if (/verified through the CDN \(live\)/.test(out)) return 'refreshed';
  return 'failed';
}

// ─── The run ────────────────────────────────────────────

export interface AutosyncOptions { force: boolean; dryRun: boolean; upload: boolean }

export interface FreshnessRead {
  state: 'current' | 'stale' | 'missing' | 'ahead';
  line: string;
  /** The live seed's level (the higher of portal / cell), 0 when the pointer lists none. */
  liveLevel: number;
  /** The iteration upstream ships. */
  upstreamLevel: number;
}

export interface AutosyncDeps {
  log(line: string): void;
  /** Take the lock, or say who holds it. */
  lock(): LockResult;
  /** The freshness check (GitLab + the live pointer, no login). Throws when either cannot be read. */
  freshness(): Promise<FreshnessRead>;
  preflight: PreflightDeps;
  readCredentials(): Promise<Credentials>;
  /** Open a browser page on a fresh profile. Called once, after the preflight. */
  openPage(): Promise<PageDriver>;
  /** Write the capture where the refresh can read it; returns the path. */
  writeCapture(text: string): string;
  /** `bash tools/ac1999-seed-refresh.sh <args>` with AC1999_SEED_KEEP_ACK=1, output captured. */
  refresh(args: readonly string[]): Promise<{ code: number; out: string }>;
  /** Remove the capture's temp dir. */
  cleanup(): void;
  timeouts?: CaptureTimeouts;
}

/** The arguments the refresh gets. A capture below upstream's level (the server deployed only part) still goes live. */
export function refreshArgs(captureFile: string, opts: { upload: boolean; behindUpstream: boolean }): string[] {
  return ['--capture', captureFile, ...(opts.upload ? ['--upload'] : []), ...(opts.behindUpstream ? ['--allow-behind'] : [])];
}

/**
 * One autosync run. Returns the exit code; everything it says goes through deps.log, and from the
 * moment the credentials are read every line is redacted.
 */
export async function runAutosync(opts: AutosyncOptions, deps: AutosyncDeps): Promise<ExitCode> {
  let redact: Redact = (t) => t;
  const log = (line: string): void => deps.log(redact(line));
  const lock = deps.lock();
  if (!lock.ok) { log(`BUSY: another autosync run holds the lock (pid ${lock.ownerPid}); nothing done`); return EXIT.busy; }
  try {
    // 0. Cheap and browser-free: is there anything to do?
    let fresh: FreshnessRead;
    try { fresh = await deps.freshness(); } catch (err) {
      log(`FAILED: could not read the seed's freshness: ${safeError(err, redact)}`);
      return EXIT.failed;
    }
    log(fresh.line.replace(/^FINDING /, ''));
    const behind = fresh.state === 'stale' || fresh.state === 'missing';
    if (!behind && !opts.force && !opts.dryRun) { log('CURRENT: the live seed is upstream\'s; no login, nothing to do'); return EXIT.current; }

    // 1. Everything that could waste the login.
    const problems = await preflight(deps.preflight, { upload: opts.upload });
    if (problems.length) {
      for (const p of problems) log(`PREFLIGHT: ${p.what}. Fix: ${p.fix}`);
      const jake = problems.some((p) => p.needsJake);
      log(`${jake ? 'NEEDS JAKE' : 'FAILED'}: preflight stopped the run before any login`);
      return jake ? EXIT.needsJake : EXIT.failed;
    }
    if (opts.dryRun) {
      if (!behind && !opts.force) log('DRY RUN: the live seed is upstream\'s, so a real run would stop here (exit 0) without a login; with --force it would go on:');
      log(`DRY RUN: preflight passed. A real run would now: open ${SITE_URL} in headless Chromium on a fresh profile, select the "${AC1999_WORLD_ID}" world, `
        + `log in once with the keychain item "${KEYCHAIN_SERVICE}", wait at character select for the server's push to be applied and stored, capture it, leave, `
        + `then run: bash tools/ac1999-seed-refresh.sh ${refreshArgs('<capture.json>', { upload: opts.upload, behindUpstream: false }).join(' ')}`);
      return EXIT.current;
    }

    // 2. The credentials, then the one login.
    let creds: Credentials;
    try { creds = await deps.readCredentials(); } catch (err) {
      const jake = err instanceof NeedsJake;
      log(`${jake ? 'NEEDS JAKE' : 'FAILED'}: ${jake ? (err as Error).message : 'could not read the keychain item'}`);
      return jake ? EXIT.needsJake : EXIT.failed;
    }
    redact = makeRedactor([creds.account, creds.password]);
    let outcome: CaptureOutcome;
    try {
      log(`login: one attempt on ${SITE_URL} ("${AC1999_WORLD_ID}" world), to character select only`);
      const page = await deps.openPage();
      outcome = await captureFlow(page, creds, redact, deps.timeouts);
    } catch (err) {
      outcome = { kind: 'failed', reason: `the browser did not start: ${safeError(err, redact)}` };
    }
    if (outcome.kind === 'refused') {
      log(`NEEDS JAKE: the login was refused and was not retried. The server said: "${outcome.text}". Check the account in the keychain item "${KEYCHAIN_SERVICE}" (${KEYCHAIN_SETUP}) and that it is not logged in elsewhere, then run again by hand`);
      return EXIT.needsJake;
    }
    if (outcome.kind === 'failed') { log(`FAILED: ${outcome.reason}`); return EXIT.failed; }
    if (outcome.kind === 'nothing-pushed') {
      if (!behind) { log('CURRENT: the server sent nothing past the live seed'); return EXIT.current; }
      log(`WAITING: the server sent nothing past the live seed (${fresh.liveLevel}), so it has not deployed upstream's ${fresh.upstreamLevel} yet; the next run tries again`);
      return EXIT.waiting;
    }
    const level = Math.max(outcome.level.portal, outcome.level.cell);
    log(`captured the push: ${outcome.files} file(s), server at ${outcome.level.portal} / ${outcome.level.cell}`);

    // 3. Build, check, compare, stage, upload: the refresh script's own rules.
    let file: string;
    try { file = deps.writeCapture(captureFileText(outcome.capture, creds)); } catch (err) {
      log(`FAILED: ${safeError(err, redact)}`);
      return EXIT.failed;
    }
    const args = refreshArgs(file, { upload: opts.upload, behindUpstream: level < fresh.upstreamLevel });
    log(`refresh: bash tools/ac1999-seed-refresh.sh ${args.map((a) => (a === file ? '<capture>' : a)).join(' ')}`);
    const r = await deps.refresh(args);
    for (const l of r.out.split('\n')) if (l.trim()) log(`  ${l}`);
    switch (classifyRefresh(r.code, r.out)) {
      case 'refreshed':
        log(level < fresh.upstreamLevel
          ? `REFRESHED: the seed is live at ${level}; upstream ships ${fresh.upstreamLevel}, which the server has not deployed (the next run tries again)`
          : `REFRESHED: the seed is live at ${level}`);
        return EXIT.refreshed;
      case 'already-live': log('CURRENT: the captured push is the live seed already'); return EXIT.current;
      case 'staged': log('STAGED: the new seed is built and staged, not uploaded (--no-upload)'); return EXIT.current;
      case 'needs-login': log('NEEDS JAKE: wrangler is not logged in to Cloudflare. Run: npx wrangler@4 login'); return EXIT.needsJake;
      default: log(`FAILED: the refresh stopped (exit ${r.code}); its output is above`); return EXIT.failed;
    }
  } finally {
    try { deps.cleanup(); } catch { /* best effort */ }
    lock.release();
  }
}
