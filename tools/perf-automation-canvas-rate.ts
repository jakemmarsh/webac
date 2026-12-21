/**
 * perf-automation-canvas-rate — text canvases made per second while a VirindiTank macro runs
 * with its window open (BUG.automation-window-canvas-churn). One build per run (the page it is
 * pointed at); compare two builds by serving each from its own checkout.
 *
 * Logs in (tools/lib/game-session.ts env: AC_BASE, AC_ACCOUNT, AC_BRIDGE …; the bridge must offer
 * the account automation), types /automation (the window) and /vt start, then reads
 * acDebug.textCanvases() and the document's canvas count every 10 s for RUN_MS.
 *   LABEL=new RUN_MS=60000 AC_BASE=http://localhost:5391/ AC_BRIDGE=ws://localhost:9391 npx tsx tools/perf-automation-canvas-rate.ts
 * Prints one JSON line starting with RESULT.
 */
import { enterWorld } from './lib/game-session.ts';

const runMs = Number(process.env.RUN_MS ?? 60000);
const label = process.env.LABEL ?? 'run';
const READ = `(() => { const d = window.acDebug; const t = d && d.textCanvases ? d.textCanvases() : null;
  return { t, dom: document.querySelectorAll('canvas').length,
    win: document.querySelectorAll('[data-vtank-window] canvas, [data-vtank-aux] canvas').length,
    chat: document.querySelectorAll('#hud-chat canvas').length,
    open: !!document.querySelector('[data-vtank-window]') }; })()`;

const { browser, page } = await enterWorld({ gpu: true, timeoutMs: 420000 });
try {
  await page.waitForTimeout(8000);
  const say = async (line: string): Promise<void> => {
    await page.keyboard.press('Enter');
    await page.keyboard.type(line, { delay: 15 });
    await page.keyboard.press('Enter');
    await page.waitForTimeout(1500);
  };
  await say('/automation');
  await say('/vt start');
  await page.waitForTimeout(3000);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  const samples: unknown[] = [];
  const t0 = Date.now();
  for (;;) {
    samples.push({ atMs: Date.now() - t0, ...(await page.evaluate(READ) as object) });
    if (Date.now() - t0 >= runMs) break;
    await page.waitForTimeout(10000);
  }
  await say('/vt stop');
  const made = (s: any): number | null => s?.t?.made ?? s?.t?.tracked ?? null;
  const a = samples[0] as any, b = samples[samples.length - 1] as any;
  const perSec = made(a) !== null && made(b) !== null ? Math.round(((made(b)! - made(a)!) / ((b.atMs - a.atMs) / 1000)) * 10) / 10 : null;
  console.log('RESULT ' + JSON.stringify({ label, runMs, madePerSec: perSec, first: a, last: b }));
} finally {
  await browser.close();
}
