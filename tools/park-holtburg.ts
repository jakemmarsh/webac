/**
 * Park the perf account's character (PERF_ACCOUNT, tools/lib/account-lock.ts) at the Holtburg POI - the perf-baseline
 * location (0xA9B4 32532,34567). Run before measure-perf: its running
 * phase moves the character, so ratchet comparisons need a re-park.
 * Exits (tools/lib/game-session.ts header): 75 = the account is held by another tool, 78 = the account is not
 * Developer / Admin (the line names the console command), 73 = the lock directory cannot be created, 64 = bad AC_ACCOUNT_WAIT.
 */
import { chromium, type Page } from 'playwright';
import { assertStaffAccount, claimAccountOrExit, gameUrl } from './lib/game-session.ts';
import { accountOf } from './lib/account-lock.ts';
import { existsSync } from 'node:fs';

// The perf tools' own account (PERF_ACCOUNT; AC_ACCOUNT overrides), claimed before the login (claimAccountOrExit).
const URL = gameUrl({ role: 'perf', cb: 'park' });

async function inWorld(page: Page): Promise<boolean> {
  return page.evaluate(`(() => {
    const dbg = window.acDebug; const cs = dbg && dbg.collisionState && dbg.collisionState();
    return !!(cs && cs.x > 0);
  })()`) as Promise<boolean>;
}

async function main() {
  await claimAccountOrExit({ url: URL });
  const browser = await chromium.launch({
    headless: true,
    args: ['--enable-unsafe-swiftshader'],
    ...(existsSync('/opt/pw-browsers/chromium') ? { executablePath: '/opt/pw-browsers/chromium' } : {}),
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page.setDefaultTimeout(120000);
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  const deadline = Date.now() + 300_000;
  let lastReload = Date.now();
  while (Date.now() < deadline) {
    if (await inWorld(page)) break;
    if (Date.now() - lastReload > 60_000) {
      try { await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 }); } catch { /* retry */ }
      lastReload = Date.now();
    }
    await page.waitForTimeout(3000);
  }
  if (!(await inWorld(page))) { await browser.close(); throw new Error('never entered world'); }
  await assertStaffAccount(page, accountOf(URL) ?? '', browser); // @telepoi needs Developer: exit 78 with the console command
  await page.waitForTimeout(5_000);
  await page.evaluate(`window.acDebug.admin('@telepoi holtburg')`);
  await page.waitForTimeout(20_000);
  const loc = await page.evaluate(`window.acDebug.collisionState()`) as { x: number; y: number };
  console.log(`[park] at (${loc.x.toFixed(1)}, ${loc.y.toFixed(1)})`);
  await browser.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
