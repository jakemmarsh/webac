/**
 * The AC1999 seed's unattended refresh (tools/ac1999-seed-autosync.ts; BUG.ac1999-seed-stale). The decisions
 * live in tools/lib/ac1999-seed-autosync.ts and are driven here with fakes: no browser, no keychain, no network.
 *  - the patches line ("N of N", partial, absent) and what the capture does with each;
 *  - preflight: every miss stops the run before a login, with its fix;
 *  - credentials: a fake account / password never reaches any log line, thrown message or the capture file;
 *  - one login per run: a refusal ends the run, the login is not submitted again;
 *  - the lock: one run at a time, a dead owner's lock is taken over.
 */
import { describe, expect, it } from 'vitest';
import {
  EXIT, KEYCHAIN_SERVICE, KEYCHAIN_SETUP, MIN_FREE_BYTES, NeedsJake, REDACTED,
  acquireLock, captureFileText, captureFlow, classifyRefresh, isKeptConsoleLine, keychainItemPresent, makeRedactor, parseKeychainAccount,
  parsePatchesLine, preflight, pushVerdict, readCredentials, refreshArgs, runAutosync, safeError,
  type AutosyncDeps, type CaptureTimeouts, type Credentials, type Exec, type FreshnessRead, type LockFs, type PageDriver, type PreflightDeps,
} from '../tools/lib/ac1999-seed-autosync.js';
import { AC1999_AUTOSYNC_LOG, seedFreshness, upstreamLevelFromMigrations } from '../tools/lib/ac1999-seed-freshness.mjs';

const FAKE: Credentials = { account: 'Zz-Fake.Acct_77', password: 'pW!fake+secret/9 9' };
const leaks = (text: string): boolean => {
  const t = text.toLowerCase();
  return [FAKE.account, FAKE.password, encodeURIComponent(FAKE.password), encodeURIComponent(FAKE.account)].some((s) => t.includes(s.toLowerCase()));
};
const BOOT = '[AC:Era] booting 1999 launch era (login "1999", account:password)';
const line = (a: number, n: number, p = 10013, c = 10013): string => `[AC:1999] server DAT patches: ${a} of ${n} file(s) applied (portal ${p}, cell ${c})`;
const FAST: CaptureTimeouts = { charSelectMs: 50_000, pushLineMs: 5_000, storeMs: 5_000, pollMs: 1000 };

describe('the patches line', () => {
  it('reads N of N with both iterations', () => {
    expect(parsePatchesLine(line(1310, 1310, 10012, 10011))).toEqual({ applied: 1310, total: 1310, portal: 10012, cell: 10011 });
  });
  it('is null for anything else', () => {
    expect(parsePatchesLine('[AC:1999] 262 stored server DAT patch file(s) applied')).toBeNull();
    expect(parsePatchesLine(`x ${line(1, 1)}`)).toBeNull();
    expect(parsePatchesLine('')).toBeNull();
  });
  it('complete only when every file sent was applied', () => {
    expect(pushVerdict([BOOT, line(5, 5)]).kind).toBe('complete');
    expect(pushVerdict([line(4, 5)]).kind).toBe('partial');
    expect(pushVerdict([BOOT, 'something else']).kind).toBe('absent');
  });
  it('"0 of 0" is an empty push (the server sent nothing), not a partial one', () => {
    // Production, 2026-12-09, live seed current: the client printed exactly this line.
    expect(pushVerdict([BOOT, '[AC:1999] server DAT patches: 0 of 0 file(s) applied (portal 10012, cell 10012)'])).toEqual({ kind: 'empty', line: { applied: 0, total: 0, portal: 10012, cell: 10012 } });
    expect(pushVerdict([line(0, 3)]).kind).toBe('partial');
    expect(pushVerdict([line(0, 0), line(4, 4)]).kind).toBe('complete');
    expect(pushVerdict([BOOT, 'something else']).kind).toBe('absent');
    expect(pushVerdict([]).kind).toBe('absent');
  });
  it('the last line decides', () => {
    expect(pushVerdict([line(5, 5), line(2, 3)]).kind).toBe('partial');
  });
  it('only the patches line and the 1999 boot line are kept from the console', () => {
    expect(isKeptConsoleLine(line(1, 1))).toBe(true);
    expect(isKeptConsoleLine(BOOT)).toBe(true);
    expect(isKeptConsoleLine('[AC:Era] booting End of Retail')).toBe(false);
    expect(isKeptConsoleLine(`logging in as ${FAKE.account}`)).toBe(false);
  });
});

describe('redaction', () => {
  const redact = makeRedactor([FAKE.account, FAKE.password]);
  it('removes a secret as given, in any case, URL-encoded and JSON-escaped', () => {
    const quoted = makeRedactor(['a"b\\c']);
    expect(quoted(JSON.stringify({ p: 'a"b\\c' }))).toBe(`{"p":"${REDACTED}"}`);
    for (const form of [FAKE.password, FAKE.password.toUpperCase(), encodeURIComponent(FAKE.password), FAKE.account.toLowerCase()]) {
      const out = redact(`keyboard.type: typing "${form}" failed`);
      expect(leaks(out)).toBe(false);
      expect(out).toContain(REDACTED);
    }
  });
  it('leaves other text alone and skips empty secrets', () => {
    expect(redact('nothing here')).toBe('nothing here');
    expect(makeRedactor(['', ''])('abc')).toBe('abc');
  });
  it('safeError is one bounded redacted line', () => {
    const out = safeError(new Error(`locator.fill("${FAKE.password}") timed out\n  call log: ${FAKE.account}`), redact);
    expect(leaks(out)).toBe(false);
    expect(out).not.toContain('\n');
  });
  it('a capture holding a credential is not written, and the error names nothing', () => {
    expect(captureFileText({ format: 'x', servers: {} }, FAKE)).toBe('{"format":"x","servers":{}}');
    let msg = '';
    try { captureFileText({ note: `user ${FAKE.account.toUpperCase()}` }, FAKE); } catch (e) { msg = (e as Error).message; }
    expect(msg).toMatch(/holds a credential/);
    expect(leaks(msg)).toBe(false);
  });
});

describe('the keychain item (a fake reader, never the real one)', () => {
  const calls: Array<readonly string[]> = [];
  const keychain = (attrs: string, secret: string, code = 0): Exec => async (file, args) => {
    calls.push([file, ...args]);
    return { code, out: args.includes('-w') ? secret : attrs };
  };
  const ATTRS = `keychain: "/Users/x/Library/Keychains/login.keychain-db"\nclass: "genp"\nattributes:\n    "acct"<blob>="${FAKE.account}"\n    "svce"<blob>="${KEYCHAIN_SERVICE}"\n`;

  it('reads the account from the attributes and the password from -w, trailing newline dropped', async () => {
    calls.length = 0;
    expect(await readCredentials(keychain(ATTRS, `${FAKE.password}\n`))).toEqual(FAKE);
    expect(calls).toEqual([
      ['security', 'find-generic-password', '-s', KEYCHAIN_SERVICE],
      ['security', 'find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'],
    ]);
  });
  it('reads a non-ASCII account from its hex form', () => {
    expect(parseKeychainAccount(`    "acct"<blob>=0x${Buffer.from('jäke', 'utf8').toString('hex').toUpperCase()}  "j\\303\\244ke"\n`)).toBe('jäke');
    expect(parseKeychainAccount('    "svce"<blob>="x"\n')).toBeNull();
  });
  it('the presence check never asks for the secret', async () => {
    calls.length = 0;
    expect(await keychainItemPresent(keychain(ATTRS, 'never'))).toBe(true);
    expect(await keychainItemPresent(keychain('', '', 44))).toBe(false);
    expect(await keychainItemPresent(async () => { throw new Error('spawn failed'); })).toBe(false);
    expect(calls.every((c) => !c.includes('-w') && !c.includes('-g'))).toBe(true);
  });
  it('a missing, empty or "-U" item needs Jake, with the setup command and no value', async () => {
    for (const exec of [keychain('', '', 44), keychain(ATTRS, '\n'), keychain(ATTRS, '-U\n'), keychain('attributes:\n', `${FAKE.password}\n`)]) {
      const err = await readCredentials(exec).then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(NeedsJake);
      expect((err as Error).message).toContain(KEYCHAIN_SETUP);
      expect(leaks((err as Error).message)).toBe(false);
    }
    expect(KEYCHAIN_SETUP.endsWith(' -U -w')).toBe(true); // -w last, or "-U" becomes the password
  });
});

describe('preflight', () => {
  const ok: PreflightDeps = { keychainPresent: async () => true, wranglerLoggedIn: async () => true, freeBytes: () => MIN_FREE_BYTES * 2, pristineDatsPresent: () => true, chromiumPresent: () => true };
  it('passes when everything is there', async () => {
    expect(await preflight(ok, { upload: true })).toEqual([]);
  });
  it('names each miss with its fix; the keychain and wrangler ones need Jake', async () => {
    const p = await preflight({ keychainPresent: async () => false, wranglerLoggedIn: async () => false, freeBytes: () => 1024 ** 3, pristineDatsPresent: () => false, chromiumPresent: () => false }, { upload: true });
    expect(p.map((x) => x.needsJake)).toEqual([true, true, false, false, false]);
    expect(p[0].fix).toBe(KEYCHAIN_SETUP);
    expect(p[1].fix).toBe('npx wrangler@4 login');
    expect(p[2].what).toMatch(/1\.0 GB free/);
    expect(p[4].fix).toBe('npx playwright install chromium');
  });
  it('--no-upload does not ask wrangler; an unreadable disk is not a miss', async () => {
    let asked = false;
    const p = await preflight({ ...ok, wranglerLoggedIn: async () => { asked = true; return false; }, freeBytes: () => null }, { upload: false });
    expect(p).toEqual([]);
    expect(asked).toBe(false);
  });
});

describe('the lock', () => {
  const memFs = (files: Map<string, string>): LockFs => ({
    createExclusive: (p, c) => { if (files.has(p)) return false; files.set(p, c); return true; },
    read: (p) => files.get(p) ?? null,
    remove: (p) => { files.delete(p); },
  });
  const P = '/x/autosync.lock';
  it('the first run takes it, a second is refused while the owner lives, release frees it', () => {
    const files = new Map<string, string>();
    const a = acquireLock(P, 100, memFs(files), () => true);
    expect(a.ok).toBe(true);
    expect(JSON.parse(files.get(P)!).pid).toBe(100);
    expect(acquireLock(P, 200, memFs(files), (pid) => pid === 100)).toEqual({ ok: false, ownerPid: 100 });
    if (a.ok) a.release();
    expect(files.has(P)).toBe(false);
    expect(acquireLock(P, 200, memFs(files), () => true).ok).toBe(true);
  });
  it('a dead owner\'s lock, or an unreadable one, is taken over', () => {
    const files = new Map([[P, JSON.stringify({ pid: 100 })]]);
    expect(acquireLock(P, 200, memFs(files), () => false).ok).toBe(true);
    expect(JSON.parse(files.get(P)!).pid).toBe(200);
    const junk = new Map([[P, 'not json']]);
    expect(acquireLock(P, 300, memFs(junk), () => true).ok).toBe(true);
  });
  it('release leaves a lock that is no longer ours', () => {
    const files = new Map<string, string>();
    const a = acquireLock(P, 100, memFs(files), () => true);
    files.set(P, JSON.stringify({ pid: 999 }));
    if (a.ok) a.release();
    expect(files.has(P)).toBe(true);
  });
});

/** A scripted page: `script` gives each status poll; time moves only through sleep. */
function fakePage(over: Partial<PageDriver> & { statuses?: Array<{ atCharSelect: boolean; refusalText: string | null }>; lines?: string[]; stored?: { portal: number; cell: number } | null } = {}) {
  let t = 0;
  const calls = { submit: 0, leave: 0, capture: 0, submitted: [] as Credentials[] };
  const statuses = [...(over.statuses ?? [{ atCharSelect: true, refusalText: null }])];
  const page: PageDriver = {
    openLauncher: async () => true,
    selectWorld: async () => 'selected',
    submitLogin: async (c) => { calls.submit++; calls.submitted.push(c); },
    status: async () => (statuses.length > 1 ? statuses.shift()! : statuses[0]),
    consoleLines: () => over.lines ?? [BOOT, line(7, 7)],
    storedLevel: async () => (over.stored === undefined ? { portal: 10013, cell: 10013 } : over.stored),
    capture: async () => { calls.capture++; return { format: 'acjs-ac1999-patch-capture', version: 1, servers: {} }; },
    leave: async () => { calls.leave++; },
    sleep: async (ms) => { t += ms; },
    now: () => t,
    ...Object.fromEntries(Object.entries(over).filter(([k]) => !['statuses', 'lines', 'stored'].includes(k))),
  };
  return { page, calls };
}
const redactFake = makeRedactor([FAKE.account, FAKE.password]);

describe('the one login (captureFlow)', () => {
  it('captures after N of N and the stored manifest at that level, then leaves', async () => {
    const { page, calls } = fakePage({ statuses: [{ atCharSelect: false, refusalText: null }, { atCharSelect: false, refusalText: null }, { atCharSelect: true, refusalText: null }] });
    const r = await captureFlow(page, FAKE, redactFake, FAST);
    expect(r).toMatchObject({ kind: 'captured', level: { portal: 10013, cell: 10013 }, files: 7 });
    expect(calls).toMatchObject({ submit: 1, leave: 1, capture: 1 });
    expect(calls.submitted[0]).toEqual(FAKE);
  });
  it('a refusal ends the run: the login is submitted once and never again, and the text is redacted', async () => {
    const { page, calls } = fakePage({ statuses: [{ atCharSelect: false, refusalText: null }, { atCharSelect: false, refusalText: `Client logon failed for ${FAKE.account}\n(${FAKE.password})` }] });
    const r = await captureFlow(page, FAKE, redactFake, FAST);
    expect(r.kind).toBe('refused');
    expect(calls).toMatchObject({ submit: 1, leave: 1, capture: 0 });
    expect(leaks(JSON.stringify(r))).toBe(false);
    expect(JSON.stringify(r)).toContain('Client logon failed');
  });
  it('a refusal showing together with character select is still a refusal', async () => {
    const { page, calls } = fakePage({ statuses: [{ atCharSelect: true, refusalText: 'Player already logged on' }] });
    expect((await captureFlow(page, FAKE, redactFake, FAST)).kind).toBe('refused');
    expect(calls.submit).toBe(1);
  });
  it('character select with no patches line: the server pushed nothing', async () => {
    const { page, calls } = fakePage({ lines: [BOOT] });
    expect(await captureFlow(page, FAKE, redactFake, FAST)).toEqual({ kind: 'nothing-pushed' });
    expect(calls).toMatchObject({ submit: 1, capture: 0, leave: 1 });
  });
  it('"0 of 0" at character select: nothing pushed, no capture, no wait for a manifest', async () => {
    let asked = 0;
    const { page, calls } = fakePage({ lines: [BOOT, line(0, 0, 10012, 10012)], storedLevel: async () => { asked++; return null; } });
    expect(await captureFlow(page, FAKE, redactFake, FAST)).toEqual({ kind: 'nothing-pushed' });
    expect(calls).toMatchObject({ submit: 1, capture: 0, leave: 1 });
    expect(asked).toBe(0);
  });
  it('a line that arrives just after character select is waited for', async () => {
    const lines = [BOOT];
    const { page } = fakePage({ lines });
    let slept = 0;
    page.sleep = async () => { if (++slept === 2) lines.push(line(3, 3, 10013, 10013)); };
    let t = 0;
    page.now = () => (t += 100);
    expect((await captureFlow(page, FAKE, redactFake, FAST)).kind).toBe('captured');
  });
  it('a partial push (fewer applied than sent) is a failure, not a capture', async () => {
    const { page, calls } = fakePage({ lines: [BOOT, line(6, 7)] });
    const r = await captureFlow(page, FAKE, redactFake, FAST);
    expect(r).toMatchObject({ kind: 'failed' });
    expect((r as { reason: string }).reason).toMatch(/6 of 7/);
    expect(calls.capture).toBe(0);
  });
  it('a manifest that never reaches the line\'s level is a failure', async () => {
    const { page, calls } = fakePage({ stored: { portal: 10012, cell: 10012 } });
    const r = await captureFlow(page, FAKE, redactFake, FAST);
    expect(r).toMatchObject({ kind: 'failed' });
    expect((r as { reason: string }).reason).toMatch(/not stored/);
    expect(calls).toMatchObject({ capture: 0, leave: 1 });
  });
  it('never reaching character select times out after one login', async () => {
    const { page, calls } = fakePage({ statuses: [{ atCharSelect: false, refusalText: null }] });
    const r = await captureFlow(page, FAKE, redactFake, FAST);
    expect(r).toMatchObject({ kind: 'failed' });
    expect(calls).toMatchObject({ submit: 1, leave: 1 });
  });
  it('character select without the 1999 era booting is not the AC1999 world', async () => {
    const { page, calls } = fakePage({ lines: [line(7, 7)] });
    expect(await captureFlow(page, FAKE, redactFake, FAST)).toMatchObject({ kind: 'failed' });
    expect(calls.capture).toBe(0);
  });
  it('no login when the world is not listed, blocked or not the selected row', async () => {
    for (const sel of ['not-listed', 'blocked', 'not-selected'] as const) {
      const { page, calls } = fakePage({ selectWorld: async () => sel });
      expect((await captureFlow(page, FAKE, redactFake, FAST)).kind).toBe('failed');
      expect(calls).toMatchObject({ submit: 0, leave: 1 });
    }
    const { page, calls } = fakePage({ openLauncher: async () => false });
    expect((await captureFlow(page, FAKE, redactFake, FAST)).kind).toBe('failed');
    expect(calls.submit).toBe(0);
  });
  it('a throw that quotes the credentials comes back redacted, and the session is still left', async () => {
    const { page, calls } = fakePage({ submitLogin: async () => { throw new Error(`keyboard.type("${FAKE.password}") for ${FAKE.account}: target closed`); } });
    const r = await captureFlow(page, FAKE, redactFake, FAST);
    expect(r.kind).toBe('failed');
    expect(leaks(JSON.stringify(r))).toBe(false);
    expect(calls.leave).toBe(1);
  });
});

describe('the refresh script\'s result', () => {
  it('reads its endings', () => {
    expect(classifyRefresh(0, '== upload\nv1/sets/x.json: verified through the CDN (live)\n== after\n')).toBe('refreshed');
    expect(classifyRefresh(0, 'the live seed is already this one: nothing to do\n')).toBe('already-live');
    expect(classifyRefresh(0, 'STOPPED before the upload: no --upload. Then: …')).toBe('staged');
    expect(classifyRefresh(1, 'wrangler is not logged in to Cloudflare. Run: npx wrangler@4 login\nSTOP: log in first')).toBe('needs-login');
    expect(classifyRefresh(1, 'STOP: the new seed 10007 / 10007 is older than the live one')).toBe('failed');
    expect(classifyRefresh(0, 'no known ending')).toBe('failed');
  });
  it('its arguments', () => {
    expect(refreshArgs('/t/c.json', { upload: true, behindUpstream: false })).toEqual(['--capture', '/t/c.json', '--upload']);
    expect(refreshArgs('/t/c.json', { upload: false, behindUpstream: true })).toEqual(['--capture', '/t/c.json', '--allow-behind']);
  });
});

describe('a whole run (runAutosync)', () => {
  const STALE: FreshnessRead = { state: 'stale', line: 'FINDING ac1999 seed stale: live seed 10012 / 10012, upstream ships 10013', liveLevel: 10012, upstreamLevel: 10013 };
  const CURRENT: FreshnessRead = { state: 'current', line: 'ac1999 seed: live 10013 / 10013 matches upstream 0013-x.py', liveLevel: 10013, upstreamLevel: 10013 };
  function harness(over: Partial<AutosyncDeps> & { fresh?: FreshnessRead; page?: PageDriver } = {}) {
    const out: string[] = [];
    const seen = { creds: 0, opened: 0, refresh: [] as string[][], written: [] as string[], released: 0, cleaned: 0 };
    const deps: AutosyncDeps = {
      log: (l) => out.push(l),
      lock: () => ({ ok: true, release: () => { seen.released++; } }),
      freshness: async () => over.fresh ?? STALE,
      preflight: { keychainPresent: async () => true, wranglerLoggedIn: async () => true, freeBytes: () => MIN_FREE_BYTES * 2, pristineDatsPresent: () => true, chromiumPresent: () => true },
      readCredentials: async () => { seen.creds++; return FAKE; },
      openPage: async () => { seen.opened++; return over.page ?? fakePage().page; },
      writeCapture: (text) => { seen.written.push(text); return '/tmp/cap/ac1999-push-capture.json'; },
      refresh: async (args) => { seen.refresh.push([...args]); return { code: 0, out: 'new seed: 10013 / 10013\nv1/sets/x.json: verified through the CDN (live)\n' }; },
      cleanup: () => { seen.cleaned++; },
      timeouts: FAST,
      ...Object.fromEntries(Object.entries(over).filter(([k]) => !['fresh', 'page'].includes(k))),
    };
    return { deps, out, seen };
  }
  const RUN = { force: false, dryRun: false, upload: true };

  it('a current seed ends at the freshness check: no keychain read, no browser', async () => {
    const h = harness({ fresh: CURRENT });
    expect(await runAutosync(RUN, h.deps)).toBe(EXIT.current);
    expect(h.seen).toMatchObject({ creds: 0, opened: 0, refresh: [], released: 1 });
  });
  it('a stale seed: one login, the capture goes to the refresh with --upload, exit "refreshed"', async () => {
    const h = harness();
    expect(await runAutosync(RUN, h.deps)).toBe(EXIT.refreshed);
    expect(h.seen).toMatchObject({ creds: 1, opened: 1, released: 1, cleaned: 1 });
    expect(h.seen.refresh).toEqual([['--capture', '/tmp/cap/ac1999-push-capture.json', '--upload']]);
    expect(h.out.join('\n')).toMatch(/REFRESHED: the seed is live at 10013/);
    expect(leaks(h.out.join('\n') + h.seen.written.join('\n'))).toBe(false);
  });
  it('a capture below upstream (the server deployed only part) still goes live, with --allow-behind', async () => {
    const h = harness({ fresh: { ...STALE, upstreamLevel: 10015 } });
    expect(await runAutosync(RUN, h.deps)).toBe(EXIT.refreshed);
    expect(h.seen.refresh[0]).toContain('--allow-behind');
  });
  it('--no-upload stops before the upload', async () => {
    const h = harness({ refresh: async () => ({ code: 0, out: 'STOPPED before the upload: no --upload.' }) });
    expect(await runAutosync({ ...RUN, upload: false }, h.deps)).toBe(EXIT.current);
    expect(h.out.join('\n')).toMatch(/STAGED/);
  });
  it('--dry-run runs the preflight and stops before the keychain secret and the browser, even with a current seed', async () => {
    for (const fresh of [STALE, CURRENT]) {
      const h = harness({ fresh });
      expect(await runAutosync({ ...RUN, dryRun: true }, h.deps)).toBe(EXIT.current);
      expect(h.seen).toMatchObject({ creds: 0, opened: 0, refresh: [] });
      expect(h.out.join('\n')).toMatch(/DRY RUN: preflight passed/);
    }
  });
  it('a failed preflight stops before any login: needs Jake for the keychain / wrangler, failed for the rest', async () => {
    const base = harness().deps.preflight;
    const a = harness({ preflight: { ...base, wranglerLoggedIn: async () => false } });
    expect(await runAutosync(RUN, a.deps)).toBe(EXIT.needsJake);
    expect(a.out.join('\n')).toMatch(/npx wrangler@4 login/);
    const b = harness({ preflight: { ...base, freeBytes: () => 1 } });
    expect(await runAutosync(RUN, b.deps)).toBe(EXIT.failed);
    const c = harness({ preflight: { ...base, keychainPresent: async () => false } });
    expect(await runAutosync({ ...RUN, dryRun: true }, c.deps)).toBe(EXIT.needsJake);
    for (const h of [a, b, c]) expect(h.seen).toMatchObject({ creds: 0, opened: 0, released: 1 });
  });
  it('a refused login: needs Jake, no retry, no refresh, and nothing printed holds a credential', async () => {
    const { page, calls } = fakePage({ statuses: [{ atCharSelect: false, refusalText: `Client logon failed. (${FAKE.account} / ${FAKE.password})` }] });
    const h = harness({ page });
    expect(await runAutosync(RUN, h.deps)).toBe(EXIT.needsJake);
    expect(calls.submit).toBe(1);
    expect(h.seen).toMatchObject({ opened: 1, refresh: [], released: 1 });
    const text = h.out.join('\n');
    expect(text).toMatch(/refused and was not retried/);
    expect(leaks(text)).toBe(false);
  });
  it('nothing pushed while behind upstream: waiting on the server; with --force on a current seed: current', async () => {
    const a = harness({ page: fakePage({ lines: [BOOT] }).page });
    expect(await runAutosync(RUN, a.deps)).toBe(EXIT.waiting);
    expect(a.seen.refresh).toEqual([]);
    const b = harness({ fresh: CURRENT, page: fakePage({ lines: [BOOT] }).page });
    expect(await runAutosync({ ...RUN, force: true }, b.deps)).toBe(EXIT.current);
    expect(b.seen.opened).toBe(1);
  });
  it('the "0 of 0" line: --force on a current seed is CURRENT (exit 0); behind upstream it is waiting; never a refresh', async () => {
    const zero = (): PageDriver => fakePage({ lines: [BOOT, line(0, 0, 10013, 10013)] }).page;
    const a = harness({ fresh: CURRENT, page: zero() });
    expect(await runAutosync({ ...RUN, force: true, upload: false }, a.deps)).toBe(EXIT.current);
    expect(a.out.join('\n')).toMatch(/CURRENT: the server sent nothing past the live seed/);
    expect(a.out.join('\n')).not.toMatch(/FAILED/);
    const b = harness({ page: zero() });
    expect(await runAutosync(RUN, b.deps)).toBe(EXIT.waiting);
    for (const h of [a, b]) expect(h.seen).toMatchObject({ refresh: [], written: [], released: 1 });
  });
  it('a missing keychain secret at read time needs Jake; a browser that will not start fails; both without a leak', async () => {
    const a = harness({ readCredentials: async () => { throw new NeedsJake(`no usable keychain item. ${KEYCHAIN_SETUP}`); } });
    expect(await runAutosync(RUN, a.deps)).toBe(EXIT.needsJake);
    expect(a.seen.opened).toBe(0);
    const b = harness({ openPage: async () => { throw new Error(`launch failed near ${FAKE.password}`); } });
    expect(await runAutosync(RUN, b.deps)).toBe(EXIT.failed);
    expect(leaks(b.out.join('\n'))).toBe(false);
    expect(b.seen.released).toBe(1);
  });
  it('refresh output is passed on redacted; a stopped refresh fails, a logged-out wrangler needs Jake', async () => {
    const a = harness({ refresh: async () => ({ code: 1, out: `STOP: the new seed is older (${FAKE.account})` }) });
    expect(await runAutosync(RUN, a.deps)).toBe(EXIT.failed);
    expect(leaks(a.out.join('\n'))).toBe(false);
    const b = harness({ refresh: async () => ({ code: 1, out: 'STOP: log in first (npx wrangler@4 login), then rerun' }) });
    expect(await runAutosync(RUN, b.deps)).toBe(EXIT.needsJake);
  });
  it('a held lock: busy, nothing else runs', async () => {
    let asked = false;
    const h = harness({ lock: () => ({ ok: false, ownerPid: 4242 }), freshness: async () => { asked = true; return STALE; } });
    expect(await runAutosync(RUN, h.deps)).toBe(EXIT.busy);
    expect(asked).toBe(false);
    expect(h.out.join('\n')).toMatch(/pid 4242/);
  });
  it('an unreadable freshness check fails without a login', async () => {
    const h = harness({ freshness: async () => { throw new Error('GitLab adamplumb/ac1999 tree: HTTP 503'); } });
    expect(await runAutosync(RUN, h.deps)).toBe(EXIT.failed);
    expect(h.seen).toMatchObject({ creds: 0, opened: 0, released: 1 });
  });
});

describe('the monitor\'s finding', () => {
  const upstream = upstreamLevelFromMigrations(['0013-new.py'])!;
  it('says the autosync handles it and where to look after a day, not a manual refresh', () => {
    const stale = seedFreshness({ serverSeeds: { ac1999: { iterations: { portal: 10012, cell: 10012 } } } }, upstream);
    expect(stale.state).toBe('stale');
    expect(stale.line).toMatch(/^FINDING ac1999 seed stale/);
    expect(stale.line).toContain('autosync');
    expect(stale.line).toContain(AC1999_AUTOSYNC_LOG);
    expect(stale.line).not.toContain('--capture');
    expect(stale.live).toEqual({ portal: 10012, cell: 10012 });
    const missing = seedFreshness({}, upstream);
    expect(missing.line).toContain(AC1999_AUTOSYNC_LOG);
    expect(missing.live).toBeNull();
  });
});
