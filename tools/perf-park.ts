/**
 * perf-park - log in, @teleloc to a location (or @telepoi), wait for arrival and the scene to settle,
 * print the resulting collisionState, then close the browser so the character's saved position is that
 * location. Phase 0 uses it to put the test character in a dungeon before
 * `measure-perf.ts --no-reset` (measure-perf's own reset always re-parks at Holtburg).
 *
 * Re-park before EVERY measuring cycle (`@exitinstance`, then the teleloc through this tool): another session can move the parked character, and
 * perf-login-hitch --expect-models N refuses a run whose settled scene differs.
 * Exits 3 when arrival (LoginComplete) was not seen. Refuses --attach and non-local targets (exit 2; AC_ALLOW_REMOTE=1 overrides).
 * Usage: npx tsx tools/perf-park.ts --cmd "@teleloc 0x005E029C [29.9 -70.2 -18] 1 0 0 0" [--gpu] [--settle-ms 20000]
 * Local stack only; AC_ACCOUNT default PERF_ACCOUNT (tools/lib/account-lock.ts; needs Developer or Admin).
 * Exits (tools/lib/game-session.ts header): 75 = the account is held by another tool, 78 = the account is not
 * Developer / Admin (the line names the console command), 73 = the lock directory cannot be created, 64 = bad AC_ACCOUNT_WAIT.
 */
import { adminCommand, enterWorld, gameUrl, sessionArgs } from './lib/game-session.ts';
import { assertLocalTarget, refuseAttach } from './lib/perf-measure-lib.ts';

const args = process.argv.slice(2);
const arg = (n: string) => { const i = args.indexOf(`--${n}`); return i > -1 ? args[i + 1] : undefined; };
refuseAttach('perf-park', args);
const CMD = arg('cmd');
if (!CMD) { console.error('--cmd required'); process.exit(1); }
const SETTLE = Number(arg('settle-ms') ?? 20000);
const TARGET_URL = gameUrl({ role: 'perf' });
assertLocalTarget('perf-park', TARGET_URL);
const { browser, page } = await enterWorld({ gpu: sessionArgs(args).gpu, url: TARGET_URL, timeoutMs: 420000, role: 'perf', needsStaff: true });
let done = false;
page.on('console', (m) => { if (/Sent LoginComplete/.test(m.text())) done = true; });
await adminCommand(page, CMD);
for (let i = 0; i < 120 && !done; i++) await page.waitForTimeout(500);
await page.waitForTimeout(SETTLE);
console.log(JSON.stringify({ arrived: done, state: await page.evaluate('window.acDebug.collisionState()') }));
await browser.close();
if (!done) { console.error('[perf-park] LoginComplete was not seen within 60 s: the park did not complete'); process.exit(3); }
