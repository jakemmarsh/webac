/**
 * UX.first-open-retry — production 2026-12-28 (Opera on Windows, end of
 * retail): on three page loads in a row the login's first WebSocket failed by
 * itself in 85-101 ms (five in all, `connect_failed` why=open_failed), the
 * bridge saw none of them, and the same login made by hand seconds later got
 * in. Each failure showed the CantSocket dialog.
 *
 * Now a page-level login whose socket failed before it opened logs in again at
 * 2, 5 and 10 s behind the connecting screen (ProvenLoginRetry.onOpenFailed, on
 * the page's one QuietLoginTimer), then shows the same dialog.
 *
 * Drives the real ClientConnection / Connection1999 over fake sockets on fake
 * timers, with the real retry decision, timer, resume, reporter and bridge
 * sanitizer, wired as main.ts's 'error' branch wires them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientConnection, WS_OPEN_TIMEOUT_MS, type ConnectionEvent } from '../packages/network/src/index.js';
import { Connection1999 } from '../packages/network/src/era1999/Connection1999.js';
import { EOR_LOGIN_PROFILE } from '../packages/network/src/LoginProfile.js';
import { ProvenLoginRetry, QuietLoginTimer } from '../packages/renderer/src/session/ProvenLoginRetry.js';
import { OPEN_FAILED_LOGIN_RETRY_DELAYS_MS, RESUME_DELAYS_MS } from '../packages/renderer/src/session/RetryPolicy.js';
import { ResumeRunner, attemptFoundNoNetwork } from '../packages/renderer/src/session/ResumeRunner.js';
import { SessionLifecycle } from '../packages/renderer/src/session/SessionLifecycle.js';
import { connectionFailureNotice } from '../packages/renderer/src/ui/ConnectionNotices.js';
import { parseCustomBridge } from '../packages/renderer/src/launcher/worldDirectory.js';
import { launcherConnectFailedReport } from '../packages/renderer/src/telemetry/WebReport.js';
import { PreworldReporter, type PreworldEvent } from '../packages/renderer/src/telemetry/PreworldReporter.js';
import { sanitizeClientPreworld } from '../services/ws-tcp-bridge/src/clientPreworld.js';

const FAIL_MS = 90;
type Mode = 'fail' | 'up' | 'hang';
/** What each new socket does, in order; the last repeats. */
let plan: Mode[] = ['up'];

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static sockets: FakeSocket[] = [];
  readyState = 0;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: ArrayBuffer | string }) => void) | null = null;
  onclose: ((ev?: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    const mode = plan[Math.min(FakeSocket.sockets.length, plan.length - 1)];
    FakeSocket.sockets.push(this);
    if (mode === 'up') setTimeout(() => { if (this.readyState === 0) { this.readyState = 1; this.onopen?.(); } }, 20);
    if (mode === 'fail') setTimeout(() => { if (this.readyState === 0) this.fail(); }, FAIL_MS);
  }
  private fail(): void {
    this.readyState = 3;
    this.onerror?.();
    this.onclose?.({ code: 1006, reason: '' });
  }
  send(): void { /* the server's side is not needed here */ }
  /** As a browser: closing a socket still CONNECTING fails it, and its error and close come later. */
  close(): void {
    if (this.readyState >= 2) return;
    const connecting = this.readyState === 0;
    this.readyState = 2;
    setTimeout(() => {
      this.readyState = 3;
      if (connecting) this.onerror?.();
      this.onclose?.({ code: connecting ? 1006 : 1000, reason: '' });
    }, 0);
  }
}

const g = globalThis as { WebSocket?: unknown };
let savedWs: unknown;
beforeEach(() => {
  vi.useFakeTimers();
  savedWs = g.WebSocket;
  g.WebSocket = FakeSocket;
  FakeSocket.sockets = [];
  plan = ['up'];
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { g.WebSocket = savedWs; vi.useRealTimers(); vi.restoreAllMocks(); });

type Kind = 'eor' | 'ac1999';
const URL_ = 'wss://bridge.example/?server=w';

/** main.ts's page, minus the DOM. */
function page(kind: Kind, opts: { custom?: boolean; offline?: () => boolean } = {}) {
  const conn = kind === 'eor'
    ? new ClientConnection(URL_)
    : new Connection1999(URL_, { loginProfile: { ...EOR_LOGIN_PROFILE, protocol: 'ac1999' } });
  const s = {
    account: 'acct', password: 'pw', url: URL_, launcherActive: false, gameStarted: false,
    dialogs: [] as Array<string | null>, dialogAt: [] as number[], connected: 0, disconnectedScreen: false, attempts: 0,
  };
  const sent: PreworldEvent[] = [];
  let refusals = 0;
  const reporter = new PreworldReporter({
    endpoint: 'https://bridge.example/client-preworld', build: 'abc1234', era: () => kind, server: () => 'w',
    screen: () => 'connecting', now: () => Date.now(), trace: 'feedc0de12345678', hidden: () => false,
    send: (_u, raw) => { sent.push(JSON.parse(raw) as PreworldEvent); },
    loginRefusals: { refused: () => { refusals++; }, accepted: () => null },
  });
  const life = new SessionLifecycle();
  const offline = opts.offline ?? (() => false);
  const runner = new ResumeRunner({
    lifecycle: life, connect: () => conn.connect(s.account, s.password), online: { isOffline: offline, onOnline: () => () => {} },
  });
  const retry = new ProvenLoginRetry();
  const timer = new QuietLoginTimer({
    current: () => ({ account: s.account, password: s.password, url: s.url }),
    stillWaiting: () => !s.launcherActive && !s.gameStarted,
    ranLate: (ms) => runner.retryRanLate(ms),
    connect: (a, p) => conn.connect(a, p),
  });
  const cancel = () => { timer.cancel(); retry.cancel(); };
  const customWorld = opts.custom === true;
  conn.on((e: ConnectionEvent) => {
    if (e.type === 'connected') { s.connected++; return; }
    if (e.type !== 'error' || !e.netErrorId) return;
    if (life.resumingAfterDrop) {
      reporter.connectionError(e, e.netErrorId);
      const delay = life.nextResumeDelay({ unreachable: attemptFoundNoNetwork(e, offline()), now: Date.now() });
      if (delay === null) { runner.cancel(); s.disconnectedScreen = true; return; }
      conn.disconnect();
      runner.schedule(delay);
      return;
    }
    const notice = connectionFailureNotice(e)!;
    if (e.openFailed && s.launcherActive) return;
    const v = retry.onOpenFailed(e, { offline: offline(), customWorld });
    if (v.retry) {
      reporter.loginRetry(e, notice.token, v.attempt, v.kind);
      timer.schedule(v.delayMs);
      return;
    }
    s.attempts = v.attempts;
    reporter.connectionError(e, notice.token);
    s.dialogs.push(notice.token);
    s.dialogAt.push(Date.now());
    // returnToLauncher → leaveForLauncher
    leave();
  });
  /** leaveForLauncher / endRefusedSession: Exit, the World box, OK on a refusal. */
  const leave = () => { cancel(); conn.disconnect(); s.launcherActive = true; };
  /** A launcher ENTER, a URL login, or the Disconnected screen's relaunch. */
  const login = (account = s.account) => { cancel(); s.launcherActive = false; s.account = account; conn.connect(s.account, s.password); };
  return { conn, s, sent, life, runner, timer, leave, login, refusals: () => refusals };
}

const outcomes = (sent: PreworldEvent[]) => sent.map((e) => [e.outcome, e.retry ?? e.why, e.count]);
const [D1, D2, D3] = OPEN_FAILED_LOGIN_RETRY_DELAYS_MS;

it('the schedule is the resume schedule, 2, 5 and 10 s', () => {
  expect(OPEN_FAILED_LOGIN_RETRY_DELAYS_MS).toEqual([2000, 5000, 10000]);
});

for (const kind of ['eor', 'ac1999'] as const) {
  describe(`a page-level login whose socket fails before it opens (${kind === 'eor' ? 'ClientConnection' : 'Connection1999'})`, () => {
    it('fails once, then gets in: no dialog, one login_retry with openMs, no connect_failed', () => {
      plan = ['fail', 'up'];
      const p = page(kind);
      p.login();
      vi.advanceTimersByTime(FAIL_MS + D1 - 1);
      expect(FakeSocket.sockets).toHaveLength(1);
      vi.advanceTimersByTime(1 + 20);
      expect(FakeSocket.sockets).toHaveLength(2);
      expect(p.s).toMatchObject({ connected: 1, dialogs: [] });
      expect(outcomes(p.sent)).toEqual([['login_retry', 'open_failed', 1]]);
      expect(sanitizeClientPreworld(p.sent[0])).toMatchObject({
        outcome: 'login_retry', retry: 'open_failed', token: 'ID_NetError_CantSocket', count: 1, openMs: FAIL_MS, hidden: false,
      });
      // Not a refusal: a login that gets in after it carries no afterRefusal.
      expect(p.refusals()).toBe(0);
      p.conn.disconnect();
    });

    it('fails four times: one dialog right after the last, then nothing more runs; the next login has every retry again', () => {
      plan = ['fail'];
      const p = page(kind);
      const t0 = Date.now();
      p.login();
      vi.advanceTimersByTime(60_000);
      expect(FakeSocket.sockets).toHaveLength(4);
      expect(p.s.dialogs).toEqual(['ID_NetError_CantSocket']);
      expect(p.s.dialogAt[0] - t0).toBe(4 * FAIL_MS + D1 + D2 + D3);
      expect(p.s.attempts).toBe(4);
      expect(outcomes(p.sent)).toEqual([['login_retry', 'open_failed', 1], ['login_retry', 'open_failed', 2], ['login_retry', 'open_failed', 3], ['connect_failed', 'open_failed', null]]);
      expect(p.timer.pending).toBe(false);
      p.login();
      vi.advanceTimersByTime(60_000);
      expect(FakeSocket.sockets).toHaveLength(8);
      expect(p.s.dialogs).toHaveLength(2);
    });

    it('an open that times out is not retried: the dialog at 15 s, as before', () => {
      plan = ['hang'];
      const p = page(kind);
      p.login();
      vi.advanceTimersByTime(WS_OPEN_TIMEOUT_MS);
      expect(p.s.dialogs).toEqual(['ID_NetError_CantSocket']);
      vi.advanceTimersByTime(60_000);
      expect(FakeSocket.sockets).toHaveLength(1);
      expect(outcomes(p.sent)).toEqual([['connect_failed', 'open_timeout', null]]);
    });

    it('an offline browser and a Custom… bridge are answered at once', () => {
      plan = ['fail'];
      for (const opts of [{ offline: () => true }, { custom: true }]) {
        FakeSocket.sockets = [];
        const p = page(kind, opts);
        p.login();
        vi.advanceTimersByTime(FAIL_MS);
        expect(p.s.dialogs).toEqual(['ID_NetError_CantSocket']);
        vi.advanceTimersByTime(60_000);
        expect(FakeSocket.sockets).toHaveLength(1);
        expect(p.sent.map((e) => e.outcome)).toEqual(['connect_failed']);
      }
    });

    it('Exit while a retry waits: no more sockets, no dialog', () => {
      plan = ['fail'];
      const p = page(kind);
      p.login();
      vi.advanceTimersByTime(FAIL_MS + 500);
      expect(p.timer.pending).toBe(true);
      p.leave();
      expect(p.timer.pending).toBe(false);
      vi.advanceTimersByTime(60_000);
      expect(FakeSocket.sockets).toHaveLength(1);
      expect(p.s.dialogs).toEqual([]);
    });

    it('Exit while the socket is still opening: the browser\'s late error for it is not a failed login', () => {
      plan = ['hang'];
      const p = page(kind);
      p.login();
      vi.advanceTimersByTime(300);
      p.leave();
      p.s.launcherActive = false; // the next ENTER is already under way when the error lands
      vi.advanceTimersByTime(60_000);
      expect(FakeSocket.sockets).toHaveLength(1);
      expect(p.s.dialogs).toEqual([]);
      expect(p.sent).toEqual([]);
    });

    it('a new login while a retry waits replaces it: one socket for the new account, never two', () => {
      plan = ['fail', 'up'];
      const p = page(kind);
      p.login();
      vi.advanceTimersByTime(FAIL_MS + 500);
      p.login('other');
      vi.advanceTimersByTime(D1 + 100);
      expect(FakeSocket.sockets).toHaveLength(2);
      expect(FakeSocket.sockets.filter((x) => x.readyState === 1)).toHaveLength(1);
      p.conn.disconnect();
    });

    it('a resume attempt keeps its own schedule: no login_retry, no second socket beside it', () => {
      plan = ['fail', 'up'];
      const p = page(kind);
      p.life.beginCharSelectResume('1');
      p.life.noteDisconnected();
      p.runner.schedule(p.life.nextResumeDelay({ now: Date.now() })!);
      vi.advanceTimersByTime(RESUME_DELAYS_MS[0] + FAIL_MS);
      expect(p.timer.pending).toBe(false);
      expect(p.sent.map((e) => e.outcome)).toEqual(['connect_failed']);
      vi.advanceTimersByTime(RESUME_DELAYS_MS[0] + 100);
      expect(FakeSocket.sockets).toHaveLength(2);
      expect(p.s).toMatchObject({ connected: 1, dialogs: [], disconnectedScreen: false });
      p.conn.disconnect();
    });
  });
}

describe('the decision and its budget', () => {
  it('a Custom… world is known by its kind', () => {
    const r = parseCustomBridge('wss://my-bridge.example/');
    expect('world' in r && r.world.kind).toBe('custom');
  });

  it('never for a refusal or a login that went unanswered on an open socket', () => {
    const h = new ProvenLoginRetry();
    const o = { offline: false, customWorld: false };
    expect(h.onOpenFailed({}, o)).toEqual({ retry: false, attempts: 1 });
    expect(h.onOpenFailed({ openFailed: true, serverNetError: { stringId: 1, tableId: 8 } }, o).retry).toBe(false);
    expect(h.onOpenFailed({ openFailed: true, bridgeRefusal: 'ip_cap' as never }, o).retry).toBe(false);
  });

  it('is separate from the proven-login budget', async () => {
    const h = new ProvenLoginRetry();
    const creds = { world: URL_, account: 'acct', password: 'pw' };
    const t = 'ID_ConnectionError_ClientLogOnFailed';
    await h.noteAccepted(creds);
    expect(await h.onRefused(creds, t)).toMatchObject({ retry: true, attempt: 1 });
    expect(h.onOpenFailed({ openFailed: true }, { offline: false, customWorld: false })).toMatchObject({ retry: true, attempt: 1, delayMs: D1 });
    expect(await h.onRefused(creds, t)).toMatchObject({ retry: true, attempt: 2 });
    expect(h.onOpenFailed({ openFailed: true }, { offline: false, customWorld: false })).toMatchObject({ retry: true, attempt: 2, delayMs: D2 });
    expect(h.onOpenFailed({ openFailed: true }, { offline: false, customWorld: false })).toMatchObject({ retry: true, attempt: 3, delayMs: D3 });
    expect(h.onOpenFailed({ openFailed: true }, { offline: false, customWorld: false })).toEqual({ retry: false, attempts: 4 });
  });

  it('the web-origin report of a spent login says how many opens failed', () => {
    const f = { netErrorId: 'ID_NetError_CantSocket', connectUrl: URL_, bridgeUrl: 'wss://bridge.example/', sinceLoginMs: 7270, build: 'b' };
    expect(launcherConnectFailedReport({ ...f, attempts: 3 })).toMatchObject({ kind: 'launcher_connect_failed', attempts: 3 });
    expect(launcherConnectFailedReport(f)).toMatchObject({ attempts: 1 });
  });
});
