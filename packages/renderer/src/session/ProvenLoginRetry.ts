/**
 * BUG.gdle-transient-login-failed — a quiet retry of a refused login whose
 * credentials already got in to this world earlier in this page's lifetime.
 *
 * GDLE / ClassicDereth (the Dark Majesty worlds) and the AC1999 server answer
 * a refused LoginRequest with the STR_LOGIN_FAILED NetError
 * (ID_ConnectionError_ClientLogOnFailed, 0x04DF9C54 in table 8) whenever
 * `AuthenticateUserQuery::PerformQuery` sees `VerifyAccount` fail
 * (reference/classic/ClassicDereth/Source/Network.cpp; reference/ac1999
 * Server/Source/Network.cpp). That is a wrong password, and also the
 * server's own account query failing. Production 2026-10-17 (Seedsow): a
 * player logged out at 16:52:31, was refused at 16:52:35 and got in at
 * 16:52:43 with the same credentials; another was refused twice, then got in
 * a minute later, several times overnight. Most likely the database was busy
 * saving the logout.
 *
 * Retail showed the error at once. Ours retries on its own, behind the
 * connecting screen, at 3 s and then 6 s, but ONLY when this exact world +
 * account + password already logged in successfully on this page: a
 * first-time login (a typo) gets today's error immediately. A named
 * browser-UX exception (CLAUDE.md), like the automatic reconnect.
 *
 * Privacy: the page already holds the password it logs in with (main.ts
 * acePassword). This module keeps only a salted SHA-256 of world, account and
 * password, in memory, per page; nothing is persisted. Without WebCrypto (an
 * insecure context) nothing is ever proven and every refusal is shown at once.
 *
 * ACE (end of retail) never sends this NetError (its wrong password is an
 * AccountBoot, its account-in-use a CharacterError ClientConnection already
 * retries), so the same decision simply never fires there.
 *
 * UX.gdle-first-login-retry — on a GDL / GDLE world (the launcher world's
 * `emu`) a FIRST-TIME login refused this way is retried the same way too
 * (firstTimeLoginRetryAllowed). Production 2026-10-26 (Seedsow): one player
 * was refused four times and got in on the fifth with the same LoginRequest
 * each time; nothing was proven yet on that page, so each refusal was shown.
 * A typo there now waits about 9 s for today's error; Jake accepted that
 * ("add retry to seedsow if it'd help real users"). Not on:
 *  - register-first worlds (a `registration` note or link): a first-time
 *    refusal there is most often an account not registered yet, and the
 *    registration hint is the answer, so it shows at once;
 *  - worlds with per-address caps (perIpLimits): the refusal can be the
 *    account cap, which no retry passes;
 *  - the AC1999 server (emu "AC1999"): its refusal is a wrong password or its
 *    per-IP caps, handled on their own (perIpLogonFailedText);
 *  - ACE, Custom… and URL logins (no world, or no emu): unchanged.
 *
 * BUG.gdl-account-name-rule — nor a first-time login whose account name the
 * world's auto-create never takes (letters, digits, - and _, up to 32:
 * autoCreateNameProblem): every retry is refused the same way, so the
 * refusal and its name hint show at once. Production 2026-10-30 / 11-04: 0
 * of 6 first-time retry rounds on Seedsow got anyone in; each eventual
 * success came after the player changed the name or password.
 *
 * UX.first-open-retry — the same path also retries a page-level login whose
 * session socket failed by itself before it ever opened (onOpenFailed, 2 /
 * 5 / 10 s, its own count): no server or bridge answered, so no credential
 * is involved and nothing has to be proven. Every retry here, and the
 * password-case one, runs on the page's one QuietLoginTimer.
 */
import type { ConnectionEvent } from '@ac/network';
import { autoCreateNameProblem } from '../launcher/worldDirectory.js';
import { OPEN_FAILED_LOGIN_RETRY_DELAYS_MS, PROVEN_LOGIN_RETRY_DELAYS_MS } from './RetryPolicy.js';

/**
 * Login refusals a proven login retries. Only the server's catch-all "Client
 * logon failed": never the account-in-use refusals (retail behaviour, the
 * account really is in use), the server-full or version refusals, or the
 * client's own give-ups (no socket, a timed-out login that already resent
 * for 40 s / 150 s).
 */
export const RETRYABLE_LOGIN_REFUSAL_TOKENS: ReadonlySet<string> = new Set([
  'ID_ConnectionError_ClientLogOnFailed',
]);

/** What a launcher world says about itself that decides a first-time retry (launcher/worldDirectory.ts World). */
export interface FirstTimeRetryWorld {
  readonly emu: string | null;
  readonly registration: string | null;
  readonly registrationUrl: string | null;
  readonly perIpLimits?: { readonly accounts: number; readonly sessions: number; readonly characters?: number } | null;
}

/** Emulators whose "Client logon failed" can be their own account query failing (GDLE Network.cpp AuthenticateUserQuery::PerformQuery). */
export const FIRST_TIME_RETRY_EMUS: ReadonlySet<string> = new Set(['GDL', 'GDLE']);

/**
 * UX.gdle-first-login-retry — whether a first-time login to `world` is
 * retried quietly too: a GDL / GDLE world that is not register-first and has
 * no per-address caps. null (a URL or Custom… login) never.
 * BUG.gdl-account-name-rule — `account` given: never for a name the world's
 * auto-create refuses every time (autoCreateNameProblem).
 */
export function firstTimeLoginRetryAllowed(world: FirstTimeRetryWorld | null | undefined, account?: string | null): boolean {
  if (!world?.emu || !FIRST_TIME_RETRY_EMUS.has(world.emu.toUpperCase())) return false;
  if (world.registration || world.registrationUrl) return false;
  const caps = world.perIpLimits;
  if (caps && (caps.accounts > 0 || caps.sessions > 0)) return false;
  if (autoCreateNameProblem(world, account)) return false;
  return true;
}

/**
 * Why a refusal is retried: the credentials got in earlier on this page, or a first-time login on a GDLE world
 * (and the case retries). BUG.ace-login-resend-race adds 'server_crash_race': the connection's own fresh login
 * after ACE's resent-login race (ClientConnection.scheduleLoginRetryAfterReject). UX.first-open-retry adds
 * 'open_failed': no refusal at all, the login's socket failed before it opened.
 */
export type LoginRetryKind = 'proven' | 'first_time' | 'case_verbatim' | 'case_lower' | 'server_crash_race' | 'open_failed';

/** What a login was made with. `world` is the bridge URL naming the server (main.ts connectUrl). */
export interface LoginCredentials {
  readonly world: string;
  readonly account: string;
  readonly password: string;
}

/**
 * The pure decision: the delay before the next automatic retry, or null to
 * show the refusal now. `retriesSoFar` counts this refusal's earlier
 * automatic retries (0 for the player's own attempt).
 */
export function provenLoginRetryDelay(input: {
  token: string | null | undefined;
  proven: boolean;
  retriesSoFar: number;
  delays?: readonly number[];
  /** A first-time login on a world where firstTimeLoginRetryAllowed. */
  firstTimeAllowed?: boolean;
}): number | null {
  const delays = input.delays ?? PROVEN_LOGIN_RETRY_DELAYS_MS;
  if (!input.proven && !input.firstTimeAllowed) return null;
  if (!input.token || !RETRYABLE_LOGIN_REFUSAL_TOKENS.has(input.token)) return null;
  if (input.retriesSoFar < 0 || input.retriesSoFar >= delays.length) return null;
  return delays[input.retriesSoFar];
}

export type ProvenLoginRefusalVerdict =
  | { readonly retry: true; readonly attempt: number; readonly delayMs: number; readonly kind: 'proven' | 'first_time' }
  | { readonly retry: false };

/** onOpenFailed's answer; `attempts` = the opens this connect cycle made that failed, for the report of a spent one. */
export type OpenFailedVerdict =
  | { readonly retry: true; readonly attempt: number; readonly delayMs: number; readonly kind: 'open_failed' }
  | { readonly retry: false; readonly attempts: number };

/** A salted digest of `text`, or null when the platform has no WebCrypto. */
export type CredentialDigest = (text: string) => Promise<string | null>;

function randomSalt(): string {
  const c = globalThis.crypto;
  if (!c?.getRandomValues) return '';
  const bytes = c.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** SHA-256 (WebCrypto) of a per-page salt + `text`; null without crypto.subtle. */
export function webCryptoDigest(salt: string = randomSalt()): CredentialDigest {
  return async (text) => {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle || !salt) return null;
    try {
      const hash = await subtle.digest('SHA-256', new TextEncoder().encode(`${salt}\u0000${text}`));
      return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
      return null;
    }
  };
}

function credentialText(c: LoginCredentials): string {
  return `${c.world}\u0000${c.account}\u0000${c.password}`;
}

/**
 * The page's proven logins and the retry count of the refusal under way.
 * main.ts calls noteAccepted on each character list, onRefused on each
 * login-phase NetError refusal, and cancel when the player (or another tab)
 * ends the connect cycle while a retry is pending.
 */
export class ProvenLoginRetry {
  private readonly digest: CredentialDigest;
  private readonly delays: readonly number[];
  private readonly proven = new Set<string>();
  private pendingNote: Promise<void> = Promise.resolve();
  private retries = 0;
  /** UX.first-open-retry — this connect cycle's retries of a socket that never opened; its own budget. */
  private openRetries = 0;

  constructor(opts: { digest?: CredentialDigest; delays?: readonly number[] } = {}) {
    this.digest = opts.digest ?? webCryptoDigest();
    this.delays = opts.delays ?? PROVEN_LOGIN_RETRY_DELAYS_MS;
  }

  /** Retries already made for the refusal under way (0 when none is). */
  get retriesSoFar(): number {
    return this.retries;
  }

  /** The server accepted a login (its character list arrived): these credentials are proven for this world. */
  noteAccepted(creds: LoginCredentials): Promise<void> {
    this.cancel();
    if (!creds.account || !creds.password) return this.pendingNote;
    const text = credentialText(creds);
    this.pendingNote = this.pendingNote.then(async () => {
      const d = await this.digest(text);
      if (d) this.proven.add(d);
    });
    return this.pendingNote;
  }

  /**
   * A login was refused with `token`: retry (the attempt number, 1-based,
   * and its delay) or show the refusal. Giving up resets the count and
   * forgets these credentials, so the player's own next try is shown at once
   * if it fails too (a password changed elsewhere stops being delayed).
   * `firstTime`: the world retries first-time logins too
   * (firstTimeLoginRetryAllowed), so each of the player's own attempts gets
   * the retries, proven or not.
   */
  async onRefused(
    creds: LoginCredentials, token: string | null | undefined, opts: { firstTime?: boolean } = {},
  ): Promise<ProvenLoginRefusalVerdict> {
    if (!token || !RETRYABLE_LOGIN_REFUSAL_TOKENS.has(token) || !creds.account || !creds.password) {
      this.retries = 0;
      return { retry: false };
    }
    await this.pendingNote;
    const d = this.proven.size ? await this.digest(credentialText(creds)) : null;
    const isProven = d !== null && this.proven.has(d);
    const delayMs = provenLoginRetryDelay({
      token, proven: isProven, retriesSoFar: this.retries, delays: this.delays, firstTimeAllowed: opts.firstTime === true,
    });
    if (delayMs === null) {
      if (isProven && d) this.proven.delete(d);
      this.retries = 0;
      return { retry: false };
    }
    this.retries++;
    return { retry: true, attempt: this.retries, delayMs, kind: isProven ? 'proven' : 'first_time' };
  }

  /**
   * UX.first-open-retry — a page-level login ended with a client-side
   * connection failure: log in again quietly, or show it. Only a socket that
   * failed by itself before opening is retried. `customWorld`: the player
   * typed this bridge's address (a launcher Custom… world), so a typo is
   * answered at once. The caller keeps resume attempts away: the resume has
   * its own schedule. Giving up starts the count afresh, as onRefused does.
   */
  onOpenFailed(
    event: Pick<ConnectionEvent, 'openFailed' | 'openTimedOut' | 'serverNetError' | 'bridgeRefusal'>,
    opts: { offline: boolean; customWorld: boolean },
  ): OpenFailedVerdict {
    const eligible = event.openFailed === true && !event.openTimedOut && !event.serverNetError && !event.bridgeRefusal
      && !opts.offline && !opts.customWorld;
    if (!eligible || this.openRetries >= OPEN_FAILED_LOGIN_RETRY_DELAYS_MS.length) {
      const attempts = this.openRetries + 1;
      this.openRetries = 0;
      return { retry: false, attempts };
    }
    const delayMs = OPEN_FAILED_LOGIN_RETRY_DELAYS_MS[this.openRetries];
    this.openRetries++;
    return { retry: true, attempt: this.openRetries, delayMs, kind: 'open_failed' };
  }

  /** The connect cycle ended some other way (the launcher, another tab, the Disconnected screen): start counting afresh. */
  cancel(): void {
    this.retries = 0;
    this.openRetries = 0;
  }
}

/** The login a quiet retry repeats: the credentials as typed, and the bridge URL naming the world. */
export interface QuietLogin {
  readonly account: string;
  readonly password: string;
  readonly url: string;
}

export interface QuietLoginTimerDeps {
  /** The page's login now. */
  current(): QuietLogin;
  /** The page still waits on this login (not gone to the launcher or into the game). */
  stillWaiting(): boolean;
  /** ResumeRunner.retryRanLate: true when the resume took over a retry the machine slept through. */
  ranLate(lateMs: number): boolean;
  connect(account: string, password: string): void;
}

/**
 * The one pending quiet login retry of the page (proven / first-time, the
 * password's other case, a socket that never opened): scheduling replaces a
 * pending one, and cancel() drops it when the connect cycle ends another way.
 * When it fires, nothing connects if the player left or the login changed.
 */
export class QuietLoginTimer {
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: QuietLoginTimerDeps) {}

  get pending(): boolean {
    return this.timer !== null;
  }

  /** Log in again as `login` (default: the page's login now) after `delayMs`. */
  schedule(delayMs: number, login: QuietLogin = this.deps.current()): void {
    this.cancel();
    const dueAt = Date.now() + delayMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      const now = this.deps.current();
      // Gone to the launcher, another tab, or new credentials meanwhile: nothing to retry.
      if (!this.deps.stillWaiting() || now.account !== login.account || now.password !== login.password || now.url !== login.url) return;
      // BUG.sleep-close-then-freeze-resume — a resume's retry the machine slept through waits for the tab.
      if (this.deps.ranLate(Date.now() - dueAt)) return;
      this.deps.connect(login.account, login.password);
    }, delayMs);
  }

  cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}
