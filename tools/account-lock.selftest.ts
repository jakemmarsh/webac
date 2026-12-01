/**
 * Self-test for tools/lib/account-lock.ts (pure functions, file IO against a throwaway directory, and two
 * child processes; no browser, no server).
 * Usage: NODE_OPTIONS=--max-old-space-size=3072 npx tsx tools/account-lock.selftest.ts   (exit 1 on a failed check)
 * Mutation-check it in a copy, never the worktree: cp -r tools tsconfig.json package.json <scratch>/ && ln -s "$PWD/node_modules" "$PWD/packages" <scratch>/,
 * edit <scratch>/tools/lib/account-lock.ts, run the line above from <scratch> (an unmutated control run there must pass first).
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ACCOUNT_LOCKED_EXIT, ACCOUNT_USAGE_EXIT, AccountLockDirError, AccountLockedError, CLOCK_PROBE_SWEEP_MS, GUARD_ABANDONED_MS, HEARTBEAT_STALE_MS, MAX_AGE_MS, PERF_ACCOUNT, PERF_CHARACTER, UNREADABLE_GRACE_MS,
  __resetForTests, accountOf, breakStaleLock, claimAccount, decideClaim, defaultAccount, formatHolder, fsNow, heartbeat, lockDirErrorLine, lockDirFor,
  lockFileName, parseHolder, parseWaitSec, readLock, refusalLine, releaseLock, serverTargetOf, sharedDefaultAccount, sideOf, staffSetupProblem,
  staffUnknownLine, staleReason, sweepClockProbes, targetOfHost, tryClaimOnce, type Holder, type Self,
} from './lib/account-lock.ts';
import { gameUrl } from './lib/game-session.ts';
import { ACCOUNT as RETAIL_AB_ACCOUNT } from './retail-ab-scenes.ts';
import { STREAMING_AB_ACCOUNT } from './gpu-queue-lib.mjs';

let fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { fail++; console.error(`FAIL ${name}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); } else console.log(`ok   ${name}`);
};

// --- default accounts ---
const PLATFORMS: NodeJS.Platform[] = ['linux', 'darwin', 'win32'];
for (const platform of PLATFORMS) {
  eq(`perf default differs from the shared default (${platform})`, defaultAccount({ role: 'perf', env: {}, platform }) !== defaultAccount({ role: 'shared', env: {}, platform }), true);
  eq(`perf default is PERF_ACCOUNT (${platform})`, defaultAccount({ role: 'perf', env: {}, platform }), PERF_ACCOUNT);
  eq(`AC_ACCOUNT wins for the perf role (${platform})`, defaultAccount({ role: 'perf', env: { AC_ACCOUNT: 'other1' }, platform }), 'other1');
  eq(`AC_ACCOUNT wins for the shared role (${platform})`, defaultAccount({ role: 'shared', env: { AC_ACCOUNT: 'other1' }, platform }), 'other1');
}
eq('shared default unchanged: testacjs off macOS', defaultAccount({ env: {}, platform: 'linux' }), 'testacjs');
eq('shared default unchanged: testacjs2 on macOS', defaultAccount({ env: {}, platform: 'darwin' }), 'testacjs2');
eq('shared default helper agrees', [sharedDefaultAccount('win32'), sharedDefaultAccount('darwin')], ['testacjs', 'testacjs2']);
const otherDefaults = ['testacjs', 'testacjs2', 'testacjs3', RETAIL_AB_ACCOUNT, STREAMING_AB_ACCOUNT];
eq('PERF_ACCOUNT is none of the other tools\' accounts (harness, macOS, retail-ab, streaming-ab, gpu-queue)', otherDefaults.includes(PERF_ACCOUNT), false);
eq('PERF_ACCOUNT survives ACE lowercasing', PERF_ACCOUNT, PERF_ACCOUNT.toLowerCase());
eq('PERF_CHARACTER is not the testacjs perf character', (PERF_CHARACTER as string) !== 'Perf Tester', true);
eq('gameUrl perf role -> account=PERF_ACCOUNT', accountOf(gameUrl({ role: 'perf', env: {}, platform: 'linux' })), PERF_ACCOUNT);
eq('gameUrl default role -> testacjs (unchanged)', accountOf(gameUrl({ env: {}, platform: 'linux' })), 'testacjs');
eq('gameUrl perf role, AC_ACCOUNT set -> that account', accountOf(gameUrl({ role: 'perf', env: { AC_ACCOUNT: 'Mine7' }, platform: 'linux' })), 'mine7');
eq('gameUrl perf role, AC_URL wins as-is', accountOf(gameUrl({ role: 'perf', env: { AC_URL: 'http://localhost:3000/?ace&bridge=ws://localhost:9090&account=testacjs3&password=x' } })), 'testacjs3');

// --- setup check ---
eq('setup: a staff character needs nothing', staffSetupProblem(PERF_ACCOUNT, true), null);
eq('setup: unknown (older build) is not treated as missing', staffSetupProblem(PERF_ACCOUNT, null), null);
const setup = staffSetupProblem(PERF_ACCOUNT, false) ?? '';
eq('setup: a plain player names the exact console command', [setup.includes(`set-accountaccess ${PERF_ACCOUNT} 4`), setup.includes(`accountcreate ${PERF_ACCOUNT} ${PERF_ACCOUNT} 4`), setup.split('\n').length], [true, true, 1]);
eq('setup: any account, not only the perf default', (staffSetupProblem('testacjs', false) ?? '').includes('set-accountaccess testacjs 4'), true);
eq('setup: unknown staff status is one "could not check" line', [staffUnknownLine('x').split('\n').length, /could not check staff status/.test(staffUnknownLine('x'))], [1, true]);

// --- lock keys ---
eq('target: localhost bridge is local', serverTargetOf('http://localhost:3000/?ace&bridge=ws://localhost:9090&account=a'), 'local');
eq('target: two local bridges share one key', serverTargetOf('http://localhost:3241/?ace&bridge=ws://127.0.0.1:9097&account=a'), 'local');
eq('target: v6 loopback page, no bridge', serverTargetOf('http://[::1]:3000/?ace&account=a'), 'local');
eq('target: remote bridge host, port ignored', serverTargetOf('http://localhost:3000/?ace&bridge=wss://Bridge.Example.com:443/connect&account=a'), 'bridge.example.com');
eq('target: no bridge -> page host', serverTargetOf('https://play.example.com/?account=a'), 'play.example.com');
eq('target: garbage', serverTargetOf('not a url'), 'unknown');
eq('target of a launcher bridge', [targetOfHost('ws://localhost:9090'), targetOfHost('wss://b.example/x')], ['local', 'b.example']);
eq('account: lowercased', accountOf('http://x/?account=TestACJS&password=p'), 'testacjs');
eq('account: none', accountOf('http://x/?ace'), null);
eq('lock file name: sanitized', lockFileName('bridge.example.com', 'A/b c'), 'bridge.example.com--a_b_c.lock');
eq('lock file name: target and account both in it', lockFileName('local', 'testacjs') !== lockFileName('local', PERF_ACCOUNT) && lockFileName('local', 'x') !== lockFileName('remote', 'x'), true);

// --- sides and directories ---
eq('side: WSL by env names the distro', sideOf('linux', { WSL_DISTRO_NAME: 'Ubuntu' }, null), 'wsl:Ubuntu');
eq('side: WSL by /proc/version', sideOf('linux', {}, 'Linux version 6.6.87.2-microsoft-standard-WSL2'), 'wsl');
eq('side: plain linux', sideOf('linux', {}, 'Linux version 6.1.0-debian'), 'linux');
eq('side: windows / mac', [sideOf('win32', {}, null), sideOf('darwin', {}, null)], ['win32', 'darwin']);
const win = lockDirFor('win32', { ProgramData: 'C:\\ProgramData' }, 'C:\\Temp', false);
const wsl = lockDirFor('wsl:Ubuntu', {}, '/tmp', true);
eq('dir: WSL and Windows name the same directory', wsl.dir, '/mnt/c/' + win.dir.slice(3).replace(/\\/g, '/'));
eq('dir: shared flag', [win.sharedAcrossWslAndWindows, wsl.sharedAcrossWslAndWindows, lockDirFor('darwin', {}, '/tmp', false).sharedAcrossWslAndWindows], [true, true, false]);
eq('dir: mac / linux use the temp dir', lockDirFor('linux', {}, '/tmp', false).dir, '/tmp/dreamweave-web-account-locks');
const wslLocal = lockDirFor('wsl', {}, '/tmp', false);
eq('dir: /mnt/c not the Windows drive -> WSL-local, with one line saying so', [wslLocal.dir, wslLocal.sharedAcrossWslAndWindows, /WSL-local only/.test(wslLocal.note ?? ''), (wslLocal.note ?? '').split('\n').length], ['/tmp/dreamweave-web-account-locks', false, true, 1]);
const dirErr = lockDirErrorLine('/mnt/c/ProgramData/dreamweave-web/account-locks', Object.assign(new Error('x'), { code: 'EACCES' }));
eq('dir: an uncreatable directory is one line naming it', [dirErr.split('\n').length, dirErr.includes('/mnt/c/ProgramData/dreamweave-web/account-locks'), dirErr.includes('EACCES')], [1, true, true]);
eq('usage exit is 64, not 2 (2 = budget breached)', ACCOUNT_USAGE_EXIT, 64);

// --- holders and staleness ---
const NOW = Date.parse('2026-12-01T16:00:00Z');
const self: Self = { pid: 1000, side: 'wsl:Ubuntu', host: 'box' };
const holder = (o: Partial<Holder> = {}): Holder => ({ v: 1, nonce: 'n1', pid: 2000, side: 'wsl:Ubuntu', host: 'box', tool: 'tools/hitch-probe.ts', account: 'testacjs', target: 'local', startedAt: new Date(NOW - 60_000).toISOString(), ...o });
const alive = () => true, dead = () => false;
eq('parse: round trip', parseHolder(JSON.stringify(holder())), holder());
eq('parse: empty (being written)', parseHolder(''), null);
eq('parse: wrong version / missing pid / no start', [parseHolder(JSON.stringify({ ...holder(), v: 2 })), parseHolder(JSON.stringify({ ...holder(), pid: 'x' })), parseHolder(JSON.stringify({ ...holder(), startedAt: 5 }))], [null, null, null]);
eq('format: pid, side, tool, start', formatHolder(holder({ startedAt: '2026-12-01T15:43:03.123Z' })), 'pid 2000 (wsl:Ubuntu on box) tools/hitch-probe.ts since 2026-12-01T15:43:03Z');
eq('stale: fresh live holder is honoured', staleReason(holder(), NOW - 1000, NOW, self, alive), null);
eq('stale: heartbeat too old', /no heartbeat/.test(staleReason(holder(), NOW - HEARTBEAT_STALE_MS - 1000, NOW, self, alive) ?? ''), true);
eq('stale: heartbeat just inside the bound is honoured', staleReason(holder(), NOW - HEARTBEAT_STALE_MS + 1000, NOW, self, alive), null);
const old25h = new Date(NOW - 25 * 3600_000).toISOString();
eq('stale: same side, fresh heartbeat, started 25 h ago -> stale (wedged / orphaned tool)', /held for 25\.0 h on this side/.test(staleReason(holder({ startedAt: old25h }), NOW, NOW, self, alive, NOW) ?? ''), true);
eq('stale: other side, same 25 h start -> held (its clock is not ours)', staleReason(holder({ side: 'win32', startedAt: old25h }), NOW, NOW, self, alive, NOW), null);
eq('stale: same side, started just inside the bound -> held', staleReason(holder({ startedAt: new Date(NOW - MAX_AGE_MS + 60_000).toISOString() }), NOW, NOW, self, alive, NOW), null);
eq('decide: the 25 h same-side holder is stale', decideClaim({ holder: holder({ startedAt: old25h }), mtimeMs: NOW }, self, NOW, alive, NOW).kind, 'stale');
eq('stale: same side, pid gone', staleReason(holder(), NOW, NOW, self, dead), 'holder pid 2000 is gone');
eq('stale: other side, pid not checkable -> heartbeat only', staleReason(holder({ side: 'win32' }), NOW, NOW, self, dead), null);
eq('stale: another WSL distro -> heartbeat only (pid spaces differ)', staleReason(holder({ side: 'wsl:Debian' }), NOW, NOW, self, dead), null);
eq('stale: bare wsl vs wsl:Ubuntu is not the same side', staleReason(holder({ side: 'wsl' }), NOW, NOW, self, dead), null);
eq('stale: other host -> heartbeat only', staleReason(holder({ host: 'other' }), NOW, NOW, self, dead), null);
eq('stale: unreadable but young (being written) is honoured', staleReason(null, NOW - 1000, NOW, self, alive), null);
eq('stale: unreadable and old', /unreadable/.test(staleReason(null, NOW - UNREADABLE_GRACE_MS - 1000, NOW, self, alive) ?? ''), true);
eq('decide: none -> free', decideClaim(null, self, NOW, alive), { kind: 'free' });
eq('decide: live -> held', decideClaim({ holder: holder(), mtimeMs: NOW }, self, NOW, alive).kind, 'held');
eq('decide: dead -> stale', decideClaim({ holder: holder(), mtimeMs: NOW }, self, NOW, dead).kind, 'stale');
const line = refusalLine('testacjs', 'local', holder(), '/locks/local--testacjs.lock');
eq('refusal: one line naming pid, tool, start time and how to proceed', [line.split('\n').length, line.includes('pid 2000'), line.includes('tools/hitch-probe.ts'), line.includes('since 2026-12-01T15:59:00Z'), line.includes('AC_ACCOUNT_WAIT')], [1, true, true, true, true]);
eq('refusal: unknown holder still one line', refusalLine('a', 'local', null, '/p').split('\n').length, 1);
eq('wait: unset / number / capped / bad', [parseWaitSec(undefined).sec, parseWaitSec('30').sec, parseWaitSec('99999').sec, !!parseWaitSec('soon').error, !!parseWaitSec('-1').error], [0, 30, 600, true, true]);

// --- file IO in a throwaway directory ---
const dir = mkdtempSync(join(tmpdir(), 'account-lock-selftest-'));
try {
  const path = join(dir, lockFileName('local', 'testacjs'));
  const meA: Self = { pid: 4001, side: 'wsl:Ubuntu', host: 'box' };
  const meB: Self = { pid: 4002, side: 'wsl:Ubuntu', host: 'box' };
  const hA = holder({ pid: 4001, nonce: 'A', startedAt: new Date().toISOString() });
  const hB = holder({ pid: 4002, nonce: 'B', tool: 'tools/retail-ab.ts', startedAt: new Date().toISOString() });
  const hZ = holder({ pid: 4003, nonce: 'Z', tool: 'tools/z.ts', startedAt: new Date().toISOString() });
  const meZ: Self = { pid: 4003, side: 'wsl:Ubuntu', host: 'box' };
  const back = (p: string, ms: number) => { const t = new Date(fsNow(dir) - ms); utimesSync(p, t, t); };
  eq('io: first claim succeeds', tryClaimOnce(path, hA, meA, alive).ok, true);
  const second = tryClaimOnce(path, hB, meB, alive);
  eq('io: a second claimant is refused while the first is alive (lock honoured)', [second.ok, second.ok ? null : second.holder?.pid], [false, 4001]);
  eq('io: the refused claim left the holder\'s file intact', readLock(path)?.holder?.nonce, 'A');
  eq('io: release by a non-holder leaves the file', (releaseLock(path, 'B'), readLock(path)?.holder?.nonce), 'A');
  const third = tryClaimOnce(path, hB, meB, dead);
  eq('io: a dead same-side holder is broken and the claim succeeds', [third.ok, third.broke.length, /holder pid 4001 is gone/.test(third.broke[0] ?? '')], [true, 1, true]);
  eq('io: the new holder owns the file', readLock(path)?.holder?.nonce, 'B');
  // An other-side holder (pid not checkable) whose heartbeat stopped.
  releaseLock(path, 'B');
  const hW = holder({ pid: 9, side: 'win32', nonce: 'W', startedAt: new Date().toISOString() });
  tryClaimOnce(path, hW, { pid: 9, side: 'win32', host: 'box' }, alive);
  eq('io: other-side holder with a live heartbeat is honoured', tryClaimOnce(path, hA, meA, dead).ok, false);
  back(path, HEARTBEAT_STALE_MS + 5000);
  const fourth = tryClaimOnce(path, hA, meA, dead);
  eq('io: other-side holder with a stopped heartbeat is broken', [fourth.ok, /no heartbeat/.test(fourth.broke[0] ?? '')], [true, true]);

  // Heartbeat: rewrites in place; tolerates one missing tick; re-creates its own; never takes another claim's file.
  const beat = { missed: 0 };
  back(path, 60_000);
  eq('heartbeat: the holder refreshes the mtime (filesystem clock)', [heartbeat(path, hA, beat), fsNow(dir) - (readLock(path)?.mtimeMs ?? 0) < 5000], ['ok', true]);
  eq('heartbeat: a file holding another claim is lost', heartbeat(path, hB, { missed: 0 }), 'lost');
  releaseLock(path, 'A');
  eq('heartbeat: a missing file is tolerated once (no re-create yet)', [heartbeat(path, hA, beat), existsSync(path)], ['missing', false]);
  eq('heartbeat: missing again -> re-created with its own holder', [heartbeat(path, hA, beat), readLock(path)?.holder?.nonce], ['recreated', 'A']);
  releaseLock(path, 'A');
  const beat2 = { missed: 0 };
  heartbeat(path, hA, beat2);
  writeFileSync(path, JSON.stringify(hZ));
  eq('heartbeat: missing, then another claim appears -> lost, file untouched', [heartbeat(path, hA, beat2), readLock(path)?.holder?.nonce], ['lost', 'Z']);
  releaseLock(path, 'Z');

  // Clock skew: staleness never uses the process clock. A checker whose clock runs an hour ahead still honours a
  // fresh lock, and a holder whose clock runs an hour behind still leaves a fresh heartbeat.
  const realNow = Date.now;
  tryClaimOnce(path, hW, { pid: 9, side: 'win32', host: 'box' }, alive);
  Date.now = () => realNow() + 3600_000;
  let skewAhead: ReturnType<typeof tryClaimOnce>;
  try { skewAhead = tryClaimOnce(path, hA, meA, dead); } finally { Date.now = realNow; }
  eq('skew: a checker an hour ahead does not break a fresh other-side lock', [skewAhead.ok, skewAhead.broke.length], [false, 0]);
  Date.now = () => realNow() - 3600_000;
  try { heartbeat(path, hW, { missed: 0 }); } finally { Date.now = realNow; }
  eq('skew: a holder an hour behind still leaves a fresh heartbeat', fsNow(dir) - (readLock(path)?.mtimeMs ?? 0) < 5000, true);
  releaseLock(path, 'W');

  // Breaking: guarded, re-checked, never removes a live lock (three contenders, a hook between the steps).
  const fsClock = () => fsNow(dir);
  const staleFor = (me: Self, pidAlive: (pid: number) => boolean) => (cur: { holder: Holder | null; mtimeMs: number }) => staleReason(cur.holder, cur.mtimeMs, fsClock(), me, pidAlive);
  // Y judged a stale lock; before Y breaks it, its holder lets go and X takes the account fresh. Then, between Y's
  // steps, Z tries to claim. X must keep the account and Z must be refused.
  writeFileSync(path, JSON.stringify(holder({ pid: 9, side: 'win32', nonce: 'X', startedAt: new Date().toISOString() })));
  let zDuring: ReturnType<typeof tryClaimOnce> | null = null;
  const yBroke = breakStaleLock(path, staleFor(meB, dead), fsClock, () => { zDuring = tryClaimOnce(path, hZ, meZ, dead); });
  eq('race: Y does not break X\'s fresh lock', yBroke, null);
  eq('race: Z, arriving between Y\'s steps, is refused', (zDuring as ReturnType<typeof tryClaimOnce> | null)?.ok, false);
  eq('race: X still holds the account', readLock(path)?.holder?.nonce, 'X');
  // A really stale lock: Y holds the guard; Z's own break attempt in between does nothing; Y breaks it once.
  back(path, HEARTBEAT_STALE_MS + 5000);
  let zBreak: string | null = 'not run';
  let presentDuring = false;
  const yBroke2 = breakStaleLock(path, staleFor(meB, dead), fsClock, () => { zBreak = breakStaleLock(path, staleFor(meZ, dead), fsClock); presentDuring = existsSync(path); });
  eq('race: a second breaker cannot get the guard and removes nothing', [zBreak, presentDuring], [null, true]);
  eq('race: the guard holder breaks the stale lock', [/no heartbeat/.test(yBroke2 ?? ''), existsSync(path)], [true, false]);
  // An abandoned guard (a breaker died mid-break) is removed after GUARD_ABANDONED_MS, then the break goes through.
  writeFileSync(path, JSON.stringify(hW)); back(path, HEARTBEAT_STALE_MS + 5000);
  writeFileSync(`${path}.breaking`, '1'); back(`${path}.breaking`, GUARD_ABANDONED_MS + 5000);
  const firstTry = breakStaleLock(path, staleFor(meB, dead), fsClock);
  const secondTry = breakStaleLock(path, staleFor(meB, dead), fsClock);
  eq('race: an abandoned guard is cleared, then the stale lock is broken', [firstTry, existsSync(`${path}.breaking`), /no heartbeat/.test(secondTry ?? ''), existsSync(path)], [null, false, true, false]);
  writeFileSync(`${path}.breaking`, '1');
  writeFileSync(path, JSON.stringify(hW)); back(path, HEARTBEAT_STALE_MS + 5000);
  eq('race: a young guard is respected', [breakStaleLock(path, staleFor(meB, dead), fsClock), existsSync(path), existsSync(`${path}.breaking`)], [null, true, true]);
  rmSync(`${path}.breaking`);
  // An abandoned guard replaced by a live breaker between the judgement and the unlink is left alone (nonce re-read).
  writeFileSync(`${path}.breaking`, 'old:G1'); back(`${path}.breaking`, GUARD_ABANDONED_MS + 5000);
  const replaced = breakStaleLock(path, staleFor(meB, dead), fsClock, (step) => { if (step === 'guard-judged-abandoned') writeFileSync(`${path}.breaking`, 'live:G2'); });
  eq('race: a guard replaced after it was judged abandoned is kept (nonce re-read)', [replaced, existsSync(`${path}.breaking`) ? readFileSync(`${path}.breaking`, 'utf8') : null, existsSync(path)], [null, 'live:G2', true]);
  rmSync(`${path}.breaking`); releaseLock(path, 'W');
  // Leftover clock probes are swept by the directory's own clock.
  writeFileSync(join(dir, '.clock-old'), ''); back(join(dir, '.clock-old'), CLOCK_PROBE_SWEEP_MS + 60_000);
  writeFileSync(join(dir, '.clock-young'), '');
  eq('sweep: an old clock probe is removed, a young one kept', [sweepClockProbes(dir, fsNow(dir)), existsSync(join(dir, '.clock-old')), existsSync(join(dir, '.clock-young'))], [1, false, true]);
  rmSync(join(dir, '.clock-young'));
  eq('io: no tombstones, guards or clock probes are left behind', readdirSync(dir).filter((f) => /\.broken-|\.breaking|\.clock-/.test(f)), []);

  // Only mkdir / clock-probe failures are "cannot create the lock directory": a lock path that is a directory fails the
  // read with its own error, not AccountLockDirError (which game-session would report as exit 73).
  const oddDir = join(dir, 'odd'); mkdirSync(join(oddDir, lockFileName('local', 'odd')), { recursive: true });
  let oddErr: unknown = null;
  try { (await claimAccount({ account: 'odd', target: 'local', tool: 't', dir: oddDir, log: () => {} })).release(); } catch (e) { oddErr = e; }
  eq('claim: a non-directory error keeps its own message (not exit 73)', [!!oddErr, oddErr instanceof AccountLockDirError, /EISDIR|illegal operation/i.test(String((oddErr as Error)?.message))], [true, false, true]);
  rmSync(oddDir, { recursive: true, force: true });

  // In-process claims: reentrant, released on the last release.
  __resetForTests();
  const c1 = await claimAccount({ account: 'reent', target: 'local', tool: 'selftest', dir, log: () => {} });
  const c2 = await claimAccount({ account: 'reent', target: 'local', tool: 'selftest', dir, log: () => {} });
  c1.release();
  eq('claim: reentrant within a process; the file stays until the last release', existsSync(c1.path), true);
  c2.release();
  eq('claim: the last release removes the file', existsSync(c1.path), false);

  // Two processes: a child holds the account; this process is refused, then breaks the lock once the child is killed.
  const lib = join(process.cwd(), 'tools', 'lib', 'account-lock.ts');
  const child = join(dir, 'holder.mts');
  writeFileSync(child, `import { claimAccount } from ${JSON.stringify(lib)};\n`
    + `await claimAccount({ account: 'xproc', target: 'local', tool: 'tools/holder-child.ts', dir: ${JSON.stringify(dir)} });\n`
    + `console.log('READY'); setInterval(() => {}, 1000);\n`);
  const proc = spawn(process.execPath, ['--import', 'tsx', child], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('child never became ready')), 60_000);
    proc.stdout.on('data', (b: Buffer) => { if (b.toString().includes('READY')) { clearTimeout(t); resolve(); } });
    proc.on('exit', (c) => { clearTimeout(t); reject(new Error(`child exited ${c}`)); });
  });
  let refused: AccountLockedError | null = null;
  try { (await claimAccount({ account: 'xproc', target: 'local', tool: 'selftest', dir, log: () => {} })).release(); } catch (e) { if (e instanceof AccountLockedError) refused = e; else throw e; }
  eq('xproc: a second process is refused, naming the holder pid and tool', [!!refused, refused?.message.includes(`pid ${proc.pid}`), refused?.message.includes('tools/holder-child.ts')], [true, true, true]);
  // The game-session entry point: one line on stderr and exit ACCOUNT_LOCKED_EXIT, never a login.
  const gs = join(process.cwd(), 'tools', 'lib', 'game-session.ts');
  const refuser = join(dir, 'refuser.mts');
  writeFileSync(refuser, `import { claimAccountOrExit } from ${JSON.stringify(gs)};\n`
    + `await claimAccountOrExit({ url: 'http://localhost:3000/?ace&bridge=ws://127.0.0.1:9097&account=XPROC&password=x', dir: ${JSON.stringify(dir)} });\n`
    + `console.log('LOGGED-IN');\n`);
  const r = spawnSync(process.execPath, ['--import', 'tsx', refuser], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, AC_ACCOUNT_WAIT: '' } });
  eq('xproc: claimAccountOrExit on a held account exits 75 with one stderr line, before any login', [r.status, r.status === ACCOUNT_LOCKED_EXIT, r.stderr.trim().split('\n').length, r.stderr.includes(`pid ${proc.pid}`), r.stdout.includes('LOGGED-IN')], [75, true, 1, true, false]);
  // An uncreatable lock directory: one line naming it and exit 73, no stack trace.
  writeFileSync(join(dir, 'not-a-dir'), '');
  const badDir = join(dir, 'not-a-dir', 'locks');
  const noDir = join(dir, 'nodir.mts');
  writeFileSync(noDir, `import { claimAccountOrExit } from ${JSON.stringify(gs)};\n`
    + `await claimAccountOrExit({ url: 'http://localhost:3000/?ace&bridge=ws://localhost:9090&account=other&password=x', dir: ${JSON.stringify(badDir)} });\n`);
  const nd = spawnSync(process.execPath, ['--import', 'tsx', noDir], { encoding: 'utf8', timeout: 120_000 });
  eq('dir: an uncreatable lock directory exits 73 with one line naming it', [nd.status, nd.stderr.trim().split('\n').length, nd.stderr.includes(badDir), /at \S+:\d+/.test(nd.stderr)], [73, 1, true, false]);
  proc.kill('SIGKILL');
  await new Promise((res) => proc.once('exit', res));
  const logs: string[] = [];
  const after = await claimAccount({ account: 'xproc', target: 'local', tool: 'selftest', dir, log: (s) => logs.push(s) });
  eq('xproc: after the holder dies (no cleanup), its lock is broken with a message', [logs.some((l) => l.includes(`holder pid ${proc.pid} is gone`))], [true]);
  after.release();
  // A holder that exits normally removes its own lock (exit hook).
  const tidy = join(dir, 'tidy.mts');
  writeFileSync(tidy, `import { claimAccount } from ${JSON.stringify(lib)};\nawait claimAccount({ account: 'tidy', target: 'local', tool: 't', dir: ${JSON.stringify(dir)} });\n`);
  const t = spawnSync(process.execPath, ['--import', 'tsx', tidy], { encoding: 'utf8', timeout: 120_000 });
  eq('xproc: a holder that exits normally leaves no lock behind', [t.status, existsSync(join(dir, lockFileName('local', 'tidy')))], [0, false]);
} finally { rmSync(dir, { recursive: true, force: true }); }
process.exit(fail ? 1 : 0);
