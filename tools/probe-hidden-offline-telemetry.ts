/**
 * probe-hidden-offline-telemetry (BUG.hidden-offline-telemetry-lost): a hidden world tab loses its
 * network (Playwright offline + the session relay killed) for OUT_S seconds (30). The drop's reports
 * (world_left, resume_held, connect_failed) must be held while offline and go by fetch once the network
 * is back, retried with the same eid and a growing lateMs while refused. Never by beacon into nothing.
 * Prints every report request the page starts, finishes or fails. Production 2026-11-29 (trace
 * 71e0a7bc05ddb632): a hidden page beaconed its world_left into a dead network and it never arrived.
 *   AC_BASE=http://localhost:<vite>/ AC_ACCOUNT=testacjs3 npx tsx tools/probe-hidden-offline-telemetry.ts
 * The local bridge logs only client_error, so the page's own requests are the evidence.
 */
import { spawn } from 'node:child_process';
import { openSession, gameUrl, waitForWorld } from './lib/game-session.js';

const BRIDGE_PORT = 9090;
const RELAY_PORT = 9497;
const RELAY_JS = `const net=require('net');net.createServer(c=>{const u=net.connect(${BRIDGE_PORT},'127.0.0.1');c.pipe(u);u.pipe(c);const e=()=>{c.destroy();u.destroy()};c.on('error',e);u.on('error',e);c.on('close',e);u.on('close',e)}).listen(${RELAY_PORT},'127.0.0.1')`;
const OUT_S = Number(process.env.OUT_S ?? 30);

async function main(): Promise<void> {
  let relay = spawn(process.execPath, ['-e', RELAY_JS], { stdio: 'ignore' });
  process.env.AC_BRIDGE = `ws://localhost:${RELAY_PORT}`;
  await new Promise((r) => setTimeout(r, 500));
  const { browser, page } = await openSession({});
  const t0 = Date.now();
  const s = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(6);
  const rows: string[] = [];
  const desc = (req: import('playwright').Request) => {
    let b: Record<string, unknown> = {};
    try { b = JSON.parse(req.postData() ?? '{}'); } catch { /* not json */ }
    return `${req.resourceType()} ${String(b.event ?? '')}/${String(b.outcome ?? '')} token=${String(b.token ?? b.endCause ?? '')} eid=${String(b.eid ?? '')} lateMs=${String(b.lateMs ?? '-')}`;
  };
  const watch = (u: string) => /client-(preworld|world)/.test(u);
  page.on('request', (r) => { if (watch(r.url())) rows.push(`${s()} START  ${desc(r)} ${r.url().replace(/\?.*/, '')}`); });
  page.on('requestfinished', (r) => { if (watch(r.url())) rows.push(`${s()} OK     ${desc(r)}`); });
  page.on('requestfailed', (r) => { if (watch(r.url())) rows.push(`${s()} FAILED ${desc(r)} (${r.failure()?.errorText})`); });
  try {
    await page.goto(gameUrl({ cb: 'hidden-offline' }), { waitUntil: 'load' });
    if (!(await waitForWorld(page, { timeoutMs: 240_000 }))) throw new Error('never entered the world');
    await page.waitForTimeout(8000);
    const endpoint = await page.evaluate(() => performance.getEntriesByType('resource').map((e) => e.name).find((n) => /client-(preworld|world)/.test(n)) ?? 'none yet');
    console.log(`report endpoint: ${endpoint}`);
    await page.evaluate(`(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); })()`);
    rows.push(`${s()} -- hidden; network off (offline + relay killed) for ${OUT_S} s`);
    await page.context().setOffline(true);
    relay.kill('SIGKILL');
    await page.waitForTimeout(OUT_S * 1000);
    relay = spawn(process.execPath, ['-e', RELAY_JS], { stdio: 'ignore' });
    await page.context().setOffline(false);
    rows.push(`${s()} -- network back`);
    await page.waitForTimeout(40_000);
    console.log(rows.join('\n'));
  } finally {
    await browser.close();
    relay.kill();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
