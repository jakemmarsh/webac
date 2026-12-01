/**
 * perf-profile-full - where the main thread's time and the browser's memory go
 * while the game runs (real GPU). Records a CDP CPU profile of N seconds of
 * running + turning outdoors, prints the top self-time functions (by source
 * file:function), and a per-process RSS breakdown of the launched Chromium
 * (browser / GPU / renderer), plus the renderer's JS heap and ArrayBuffer
 * external memory. Writes verification/perf/profilefull-<utc>.json.
 * Usage: npx tsx tools/perf-profile-full.ts [--secs 6] [--swiftshader] [--throttle N] [--yaw DEG] [--idle]
 *   --throttle N  CDP CPU throttling (Nx slower main thread) - a stand-in
 *                 for the low-end laptops behind PERF.integrated-gpu-cpu-bound.
 *   --yaw DEG     face this heading before profiling (Holtburg: 180-240 looks
 *                 into town, the draw-heaviest view; 0 looks out of it).
 *   --idle        stand still instead of running + turning.
 * Phase 0 variant of perf-profile.ts: same flow, but the JSON keeps the top 300 functions
 * with self ms and pct (perf-profile keeps 25, pct only), looks up syncFromPlayerState / pickAtScreenPos /
 * updateMatrixWorld by name, and reads per-process working set on Windows (tools/lib/win-playwright-rss.ps1,
 * limited to descendants of this node process) because perf-profile reads RSS through `ps`.
 * Refuses --attach (unmuted) and non-local targets (exit 2; AC_ALLOW_REMOTE=1 overrides).
 * The output also groups self time by area (three.js renderer, game code,
 * GC, idle) so the draw-submission share is one number.
 * Exits (tools/lib/game-session.ts header): 75 = the account is held by another tool, 78 = the account is not
 * Developer / Admin (the line names the console command), 73 = the lock directory cannot be created, 64 = bad AC_ACCOUNT_WAIT.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { REPO, adminCommand, enterWorld, gameUrl } from './lib/game-session.ts';
import { assertLocalTarget, refuseAttach } from './lib/perf-measure-lib.ts';
import { profileArea } from './lib/profile-area.ts';
const args = process.argv.slice(2);
const SECS = Number(args[args.indexOf('--secs') + 1]) || 6;
const THROTTLE = args.includes('--throttle') ? Number(args[args.indexOf('--throttle') + 1]) || 1 : 1;
const YAW = args.includes('--yaw') ? Number(args[args.indexOf('--yaw') + 1]) : null;
const IDLE = args.includes('--idle');
refuseAttach('perf-profile-full', args);
const TARGET_URL = gameUrl({ role: 'perf' });
assertLocalTarget('perf-profile-full', TARGET_URL);
const { browser, page } = await enterWorld({ gpu: !args.includes('--swiftshader'), url: TARGET_URL, role: 'perf', needsStaff: true });
let done = false; page.on('console', (m) => { if (/Sent LoginComplete/.test(m.text())) done = true; });
await adminCommand(page, '@telepoi Holtburg'); for (let i = 0; i < 90 && !done; i++) await page.waitForTimeout(500); await page.waitForTimeout(5000);
const cdp = await page.context().newCDPSession(page);
await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
await page.mouse.click(780, 250);
if (YAW !== null && Number.isFinite(YAW)) { await page.evaluate(`window.acDebug.setPlayerYaw(${(YAW * Math.PI) / 180})`); await page.waitForTimeout(3000); }
if (THROTTLE > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: THROTTLE });
await page.evaluate(`(() => { window.__profFrames = 0; const t = () => { window.__profFrames++; requestAnimationFrame(t); }; requestAnimationFrame(t); })()`);
await cdp.send('Profiler.start');
if (!IDLE) { await page.keyboard.down('KeyW'); await page.keyboard.down('KeyD'); }
await page.waitForTimeout(SECS * 1000);
if (!IDLE) { await page.keyboard.up('KeyD'); await page.keyboard.up('KeyW'); }
const { profile } = await cdp.send('Profiler.stop') as { profile: { nodes: Array<{ id: number; callFrame: { functionName: string; url: string; lineNumber: number } }>; samples: number[]; timeDeltas: number[] } };
const self = new Map<number, number>();
profile.samples.forEach((id, i) => self.set(id, (self.get(id) ?? 0) + (profile.timeDeltas[i] ?? 0)));
const total = [...self.values()].reduce((a, b) => a + b, 0);
const byFn = new Map<string, number>();
for (const n of profile.nodes) {
  const t = self.get(n.id); if (!t) continue;
  const f = n.callFrame; const file = f.url.replace(/^.*\/(src|deps)\//, '$1/').replace(/\?.*$/, '');
  const key = `${f.functionName || '(anon)'}  ${file}:${f.lineNumber + 1}`;
  byFn.set(key, (byFn.get(key) ?? 0) + t);
}
const fps = +((await page.evaluate('window.__profFrames') as number) / SECS).toFixed(1);
if (THROTTLE > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
const byArea = new Map<string, number>();
for (const n of profile.nodes) {
  const t = self.get(n.id); if (!t) continue;
  byArea.set(profileArea(n.callFrame), (byArea.get(profileArea(n.callFrame)) ?? 0) + t);
}
const areas = Object.fromEntries([...byArea.entries()].sort((a, b) => b[1] - a[1]).map(([k, t]) => [k, +(100 * t / total).toFixed(1)]));
const top = [...byFn.entries()].sort((a, b) => b[1] - a[1]).slice(0, 300).map(([k, t]) => ({ fn: k, selfMs: +(t / 1000).toFixed(1), pct: +(100 * t / total).toFixed(2) }));
const named = Object.fromEntries(['syncFromPlayerState', 'pickAtScreenPos', 'updateMatrixWorld'].map((n) => {
  const hits = [...byFn.entries()].filter(([k]) => k.startsWith(n + ' ') || k.includes('.' + n + ' '));
  const sum = hits.reduce((a, [, t]) => a + t, 0);
  return [n, { selfMsTotal: +(sum / 1000).toFixed(1), pctTotal: +(100 * sum / total).toFixed(2), entries: hits.map(([k, t]) => ({ fn: k, selfMs: +(t / 1000).toFixed(1) })) }];
}));
const profiledMs = +(total / 1000).toFixed(0);
const heap = await cdp.send('Runtime.getHeapUsage') as { usedSize: number; totalSize: number; embedderHeapUsedSize?: number; backingStorageSize?: number };
const procs = (() => { try {
  const rows = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolve(REPO, 'tools/lib/win-playwright-rss.ps1'), '-RootPid', String(process.pid)], { encoding: 'utf8' }).trim().split(/\r?\n/).filter(Boolean).map((l) => l.split(','));
  return rows.map((r) => ({ pid: Number(r[0]), type: r[1], rssMB: Number(r[2]) })).sort((a, b) => b.rssMB - a.rssMB);
} catch (e) { return [{ error: String(e).slice(0, 200) }]; } })();
const out = { tool: 'tools/perf-profile-full.ts', args, profiledMs, named, secs: SECS, throttle: THROTTLE, yaw: YAW, idle: IDLE, fps, areas, top, heapMB: { used: +(heap.usedSize / 1048576).toFixed(0), total: +(heap.totalSize / 1048576).toFixed(0), backingStore: heap.backingStorageSize ? +(heap.backingStorageSize / 1048576).toFixed(0) : null }, processes: procs };
mkdirSync(resolve(REPO, 'verification/perf'), { recursive: true });
const file = resolve(REPO, `verification/perf/profilefull-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
writeFileSync(file, JSON.stringify(out, null, 1) + '\n');
console.log(JSON.stringify(out, null, 1)); console.log('wrote', file);
await browser.close();
