/**
 * perf-chat-layout - how much layout / style recalculation a chat burst costs per animation frame.
 * Logs in (tools/lib/game-session.ts enterWorld), sends N chat lines the way tools/perf-soak.ts does
 * (`@soak chat <i> <text>` through acDebug.sendChat, which the server echoes into the chat window) and
 * samples the browser's CDP Performance.getMetrics LayoutCount and RecalcStyleCount once per animation
 * frame. Each sample waits for the next tick of a page-side rAF counter (window.__rafN), then reads
 * counter, getMetrics, counter again; a sample whose counter moved across the round trip is discarded
 * (keepConsistentSamples; discardedSamples in the JSON), so the metrics belong to the frame the counter
 * names. When a kept pair of samples is k > 1 frames apart, the delta is spread over the k frames
 * (perFrameDeltas; maxFramesSpanned says how often). A sample that waits more than 5 s for a frame
 * (throttled or hidden tab) ends the run with exit 1.
 *
 * Phases: idle (--idle-ms of nothing, the baseline) and burst (the sends plus --tail-ms for the echoes).
 * The run proves it produced chat lines: chatElementsBefore / chatElementsAfter count `#hud-chat *` and
 * chatTextBefore / chatTextAfter its text length; exit 3 (no result file) when #hud-chat is missing or
 * fewer than half as many element nodes were ADDED under it as lines sent (chatBurstProduced; a MutationObserver count, because net growth is masked by the log cap). chatElementsAdded is the proof field. chatTextBefore / After are
 * kept so old and new JSONs compare, but they are NOT evidence: chat lines are drawn into canvases, so the
 * text length never moves (68 -> 68 while 60 lines added 120 elements).
 * --gap-ms defaults to 80 ms between lines, as perf-soak and hitch-probe send them; --gap-ms 0 is the
 * opt-in stress case (every line in one burst). Refuses --attach (unmuted) and any non-local target
 * (exit 2; AC_ALLOW_REMOTE=1 overrides); the browser is launched with --mute-audio by launchBrowser.
 *
 * Usage: npx tsx tools/perf-chat-layout.ts [--lines 60] [--gap-ms 80] [--idle-ms 3000] [--tail-ms 3000] [--gpu] [--tag name]
 * Writes verification/perf/chat-layout-<utc>[-tag].json. Local stack only; AC_ACCOUNT default PERF_ACCOUNT (tools/lib/account-lock.ts).
 * Exits (tools/lib/game-session.ts header): 75 = the account is held by another tool, 73 = the lock directory
 * cannot be created, 64 = bad AC_ACCOUNT_WAIT.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { REPO, adminCommand, enterWorld, gameUrl, sessionArgs } from './lib/game-session.ts';
import { assertLocalTarget, chatBurstProduced, keepConsistentSamples, perFrameDeltas, refuseAttach, type BracketedSample } from './lib/perf-measure-lib.ts';

const args = process.argv.slice(2);
const arg = (n: string) => { const i = args.indexOf(`--${n}`); return i > -1 ? args[i + 1] : undefined; };
const LINES = Number(arg('lines') ?? 60);
const GAP_MS = Number(arg('gap-ms') ?? 80);
const IDLE_MS = Number(arg('idle-ms') ?? 3000);
const TAIL_MS = Number(arg('tail-ms') ?? 3000);
const TAG = arg('tag');
const FRAME_WAIT_MS = 5000;
refuseAttach('perf-chat-layout', args);
if (!Number.isFinite(LINES) || LINES <= 0) { console.error(`[perf-chat-layout] --lines must be a positive number, got ${arg('lines')}`); process.exit(1); }
const sess = sessionArgs(args);
const TARGET_URL = gameUrl({ cb: 'chatlayout', role: 'perf' });
assertLocalTarget('perf-chat-layout', TARGET_URL);

interface Sample extends BracketedSample { layoutS: number; styleS: number }
const chatProbe = (page: import('playwright').Page) => page.evaluate(`(() => { const c = document.querySelector('#hud-chat'); return c ? { present: true, elements: c.querySelectorAll('*').length, text: (c.textContent || '').length } : { present: false, elements: 0, text: 0 }; })()`) as Promise<{ present: boolean; elements: number; text: number }>;

const { browser, page } = await enterWorld({ gpu: sess.gpu, url: TARGET_URL, role: 'perf' });
let sending = true;
let sampler: Promise<void> = Promise.resolve();
let exitCode = 0;
try {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  // A page-side frame counter (window.__rafN, plainly readable) and a "next frame" wait.
  await page.evaluate(`(() => { window.__rafN = 0; const w = []; window.__rafWait = () => new Promise((r) => w.push(r));
    requestAnimationFrame(function tick() { window.__rafN++; for (const r of w.splice(0)) r(window.__rafN); requestAnimationFrame(tick); }); })()`);

  async function sampleOnce(): Promise<Sample> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`no animation frame within ${FRAME_WAIT_MS} ms (throttled or hidden tab?)`)), FRAME_WAIT_MS); });
    try { await Promise.race([page.evaluate('window.__rafWait()'), timeout]); } finally { clearTimeout(timer); }
    const frameBefore = await page.evaluate('window.__rafN') as number;
    const m = (await cdp.send('Performance.getMetrics')).metrics as Array<{ name: string; value: number }>;
    const frameAfter = await page.evaluate('window.__rafN') as number;
    const v = (n: string) => m.find((x) => x.name === n)?.value ?? 0;
    return { frameBefore, frameAfter, layout: v('LayoutCount'), style: v('RecalcStyleCount'), layoutS: v('LayoutDuration'), styleS: v('RecalcStyleDuration') };
  }
  const summarize = (raw: Sample[]) => {
    const { kept, discarded } = keepConsistentSamples(raw);
    return {
      discardedSamples: discarded, ...perFrameDeltas(kept),
      layoutMs: Math.round(((kept[kept.length - 1]?.layoutS ?? 0) - (kept[0]?.layoutS ?? 0)) * 1000),
      styleMs: Math.round(((kept[kept.length - 1]?.styleS ?? 0) - (kept[0]?.styleS ?? 0)) * 1000),
    };
  };

  const idle: Sample[] = [];
  for (const end = Date.now() + IDLE_MS; Date.now() < end;) idle.push(await sampleOnce());

  const before = await chatProbe(page);
  // Count element nodes ADDED under #hud-chat (descendants of added subtrees included): net growth is masked by the log's trim-on-append cap.
  await page.evaluate(`(() => { const c = document.querySelector('#hud-chat'); window.__chatAdded = 0; if (!c) return;
    const count = (n) => n.nodeType === 1 ? 1 + n.querySelectorAll('*').length : 0;
    new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) window.__chatAdded += count(n); }).observe(c, { subtree: true, childList: true }); })()`);
  const burst: Sample[] = [];
  sampler = (async () => { while (sending) burst.push(await sampleOnce()); })();
  sampler.catch(() => {}); // a failure is rethrown by `await sampler`; this only stops it surfacing as unhandled meanwhile
  const sendStart = Date.now();
  for (let i = 0; i < LINES; i++) {
    await adminCommand(page, `soak chat ${i} the quick brown fox jumps over the lazy dog`);
    if (GAP_MS > 0) await page.waitForTimeout(GAP_MS);
  }
  const sendMs = Date.now() - sendStart;
  await page.waitForTimeout(TAIL_MS); // the echoes land and the chat window re-lays out
  sending = false;
  await sampler;
  const after = await chatProbe(page);
  const chatElementsAdded = await page.evaluate('window.__chatAdded') as number;

  const grew = chatBurstProduced(after.present, chatElementsAdded, LINES);
  if (!grew.ok) {
    console.error(`[perf-chat-layout] the burst produced no chat lines (#hud-chat present=${after.present}, element nodes added ${chatElementsAdded}, needed >= ${grew.required}; net elements ${before.elements} -> ${after.elements}; text chars ${before.text} -> ${after.text} is not evidence). Not writing a result.`);
    exitCode = 3;
  } else {
    const out = {
      tool: 'tools/perf-chat-layout.ts', args, lines: LINES, gapMs: GAP_MS, sendMs, hudChatPresent: after.present,
      chatElementsBefore: before.elements, chatElementsAfter: after.elements, chatElementsAdded, chatTextBefore: before.text, chatTextAfter: after.text,
      idle: summarize(idle), burst: summarize(burst),
    };
    console.log(JSON.stringify(out, null, 1));
    mkdirSync(resolve(REPO, 'verification/perf'), { recursive: true });
    const file = resolve(REPO, `verification/perf/chat-layout-${new Date().toISOString().replace(/[:.]/g, '-')}${TAG ? '-' + TAG : ''}.json`);
    writeFileSync(file, JSON.stringify(out, null, 1) + '\n');
    console.log('wrote', file);
  }
} catch (e) {
  console.error(`[perf-chat-layout] failed: ${e instanceof Error ? e.message : String(e)}`);
  exitCode = 1;
} finally {
  sending = false;
  await sampler.catch(() => {});
  await browser.close().catch(() => {});
}
process.exit(exitCode);
