/**
 * perf-login-hitch - long frames during the FIRST login (the "In Portal Space" tunnel
 * the client shows while entering the world), attributed to code. tools/hitch-probe.ts
 * starts its CPU profile only after enterWorld() has returned, so it never sees the
 * first login; this tool installs the observers before the page loads and starts the
 * profile right after the page's first navigation.
 *
 * Per frame it records the game's portal-space state (gameUI.portalSpaceState /
 * portalSpaceCovering / worldHiddenByPortalSpace). The record at a tick holds the state
 * AFTER that tick's frame work, so a long frame is tagged with the state BEFORE it (last
 * record at or before its start) and AFTER it (first record at or after its end):
 * tunnel = before || after, and transition = in / out / inside / none (tagLongFrame in
 * tools/lib/perf-measure-lib.ts). A frame that starts the tunnel is an "in" frame.
 * NOTE "tunnel" here means the teleport animation is active (isTunnelVisible), which includes the
 * world-fade states where the world is still drawn. `covered` = { before, after } is isWorldCovered = the TUNNEL is
 * on screen (a stall freezes the tunnel); `shows` = { before, after } is shownPlane ('tunnel' | 'world' | 'unknown').
 * coverSplit counts long frames covered (tunnel on screen) / visible (world on screen) / edge / unknown (no game UI yet).
 * DreamWeave edition (AC_DW_FILES_DIR set): the first-run file import runs before the profiler starts; when it ran (`dwImport: 'imported'`) the
 * long frames, rAF records, long tasks, state sequence and cadences keep only what started at or after the profiler start. Such runs are NOT
 * comparable with default-edition baselines for boot-time measures (the edition boots a different gate, and the import itself is excluded).
 * Refuses --attach (unmuted) and any non-local target (exit 2; AC_ALLOW_REMOTE=1 overrides).
 * Long frames = Long Animation Frames >= --min-ms (default 50) and rAF deltas >= --min-ms.
 * Attribution = CPU-profile self / inclusive time inside each LoAF window (same method as
 * hitch-probe's attribute()).
 *
 * Usage: npx tsx tools/perf-login-hitch.ts [--gpu] [--throttle N] [--min-ms 50] [--tag name] [--restore-loc '<teleloc args>'] [--expect-models N] [--param k=v ...]
 * --param k=v (repeatable): appends k=v to the game URL (e.g. --param arrivalslice=1), for every tool that builds its URL with gameUrl.
 * The result also carries contentSize.atState5 (state 5's first frame, with shownBlocks / shownModels) and contentSize.settled (SETTLED_OFFSET_MS
 * after state 0): the rows `perf-compare --gate arrival` gates on.
 * --restore-loc (PERF.p1-warm-timeline): after the measurement, sends `@teleloc <args>` (the test account is an admin on the local
 * stack) and waits RESTORE_SETTLE_MS before closing, so the character logs out - and the NEXT run logs in - at the same spot, e.g.
 *   --restore-loc '0xA9B3001D [84 100.6 103] 0 0 0 1'
 * The teleport happens after every sample is taken, so it never lands in the measured window. Place the character there once by hand
 * before the first run. The JSON records `restoreLoc` (the args, and whether the command was sent).
 * Writes verification/perf/login-hitch-<utc>[-tag].json. Local stack only; AC_ACCOUNT default PERF_ACCOUNT (tools/lib/account-lock.ts), claimed
 * before the login (a held account exits 75); a fresh perf account gets PERF_CHARACTER created on its first login.
 * Profile samples are mapped to page time with the exact clock offset (page ms = profile us / 1000 - NavigationStart * 1000, CDP
 * Performance.getMetrics read just before Profiler.stop): `profileMapping: 'navstart'`, `profileClockOffsetMs`, `endTimeInBracket: true`.
 * Older files used the Profiler.start bracket midpoint. The stop bracket is only a check; if the derived endTime is outside it the tool
 * anchors endTime at the bracket's `before` (`profileMapping: 'stop-before'`). Out-of-profile samples are clamped and counted in
 * `profileSamplesClamped`. `startBracket`, `stopBracket`, `profilerStartMs`, `profileStartAnchorDeltaMs` are in the JSON.
 * NOTE the login flow navigates: NavigationStart is read at stop time for the document that is current THEN, so samples from before
 * the last navigation map onto the final document's clock (as they did with the start bracket); they are mis-timed, not dropped.
 * Session guard (PERF.p1-tools-session-end): `startedAt` is the run's START wall-clock time (ISO; the file name carries the END time).
 * `sessionEvents` lists the page console lines about the session (LoginComplete, world teardown, session end, account boot;
 * sessionEventKind in tools/lib/perf-measure-lib.ts) with `wallMs` and page time `t` (the final document's clock, as above);
 * `measureWindow` { start, end } (ISO) is the profiler start to the profiler stop (the last sample; the dump reads after it do not count). A run whose world was torn down, whose session ended
 * or was booted inside that window, or that never got in (waitForWorld waits for LoginComplete) is written with `invalid: { reason }`,
 * prints one `INVALID RUN:` line and exits 4 (exit 2 stays the usage error). Another client logging into the same account does exactly
 * this. tools/perf-compare.ts refuses a file marked invalid. The --restore-loc teleport is after the window, so it never invalidates a run.
 * --expect-models <n>: the park guard. The run is written with `invalid: { reason }` (exit 4, like a session problem) unless
 * content.landblockModelsPlaced@settled is exactly n (a missing settled sample is invalid too). Take n from a first run at the parked
 * spot. Another session moving the parked character changes the scene, which perf-compare would only catch as "content differs"
 * (exit 3) after the whole batch; this catches it per run.
 * RE-PARK BEFORE EVERY CYCLE: a measuring batch must put the character back at the same spot before each run (`@exitinstance`, then the
 * `@teleloc`, e.g. tools/perf-park.ts --cmd '@teleloc ...'), or pass --restore-loc, and pass --expect-models so a run that was moved anyway
 * is refused. Do not assume the park survives between runs or cycles: any other client or session on the account can move it.
 * Also records window.__ac.hudPrewarm (rows hudPrewarm.*) and a HUD panel existence check (rows hud.panelsPresent / hud.panelsMissing; the
 * ids are HUD_PANEL_IDS, not the on-demand power bar; `hudPanelsMissing` lists them). tunnelTotalMs runs from the first tunnel state seen
 * (state 3 + 4, or state 4 alone when HUD-first is off); loaf.state3WorstMs is the worst covered frame in state 3 (null with no state 3).
 * Exits (tools/lib/game-session.ts header): 75 = the account is held by another tool, 73 = the lock directory
 * cannot be created, 64 = bad AC_ACCOUNT_WAIT. A plain-player account only skips --restore-loc (no exit 78).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PERF_CHARACTER, REPO, adminCommand, createCharacterIfNeeded, readStaff, gameUrl, importDreamWeaveFilesIfRequested, openSession, sessionArgs, waitForWorld, watchSessionEvents } from './lib/game-session.ts';
import { PERF_ACCOUNT, accountOf, staffSetupProblem, staffUnknownLine } from './lib/account-lock.ts';
import { profileArea } from './lib/profile-area.ts';
import { FIRST_DRAW_UPLOADS_JS, HUD_PRESENCE_JS, hudPanels, expectModelsArg, parkMismatch, INVALID_RUN_EXIT, RESTORE_SETTLE_MS, SETTLED_WAIT_MS, classifySession, measureWindowOf, loginHitchInitScript, restoreLocArg, WARM_TIMELINE_JS, contentSizeInWindow, firstStateStart, overlapsContentRead, worstVisibleExcludingReads, tagArg, timelineDropped, warmTimelineSummary, type ContentSizeSample, type WarmTimelineDump } from './lib/perf-measure-lib.ts';
import { PORTAL_TUNNEL_FRAMES_JS, STALL_PROBE_JS, assertLocalTarget, coverFields, coverSplit, coveredCadence, longFrameStates, chooseProfileClock, mapProfileSamples, normalizeTunnelFrames, profileTimeToPage, refuseAttach, stateRecordOf, tagLongFrame, tunnelCadence, type StateRecord } from './lib/perf-measure-lib.ts';

const STARTED_AT = new Date().toISOString();
const args = process.argv.slice(2);
const arg = (n: string) => { const i = args.indexOf(`--${n}`); return i > -1 ? args[i + 1] : undefined; };
const MIN_MS = Number(arg('min-ms') ?? 50);
const THROTTLE = Number(arg('throttle') ?? 1);
const tagged = tagArg(args);
if (tagged.error) { console.error(`[perf-login-hitch] ${tagged.error}`); process.exit(2); }
const TAG = tagged.tag;
const expectModels = expectModelsArg(args);
if (expectModels.error) { console.error(`[perf-login-hitch] ${expectModels.error}`); process.exit(2); }
const restore = restoreLocArg(args);
if (restore.error) { console.error(`[perf-login-hitch] ${restore.error}`); process.exit(2); }
refuseAttach('perf-login-hitch', args);
const sess = sessionArgs(args);
const TARGET_URL = gameUrl({ cb: 'loginhitch', role: 'perf' });
const ACCOUNT = accountOf(TARGET_URL) ?? '';
assertLocalTarget('perf-login-hitch', TARGET_URL);

// Long Animation Frames, long tasks, the per-rAF portal state and the content-size samples: joined with `;` (loginHitchInitScript).
const INIT = loginHitchInitScript();

const { browser, page } = await openSession({ gpu: sess.gpu, attach: sess.attach, timeoutMs: 420000, initScript: INIT });
let navs = 0;
page.on('framenavigated', (f) => { if (f === page.mainFrame()) navs++; });
const session = watchSessionEvents(page);
const cdp = await page.context().newCDPSession(page);
await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });
// DreamWeave edition + AC_DW_FILES_DIR: import the operator's local game files through the first-run screen BEFORE the profile starts (the import is not part of the login).
const dwImport = await importDreamWeaveFilesIfRequested(page).catch(async (e) => { await browser.close().catch(() => {}); throw e; });
await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
const t0Page = await page.evaluate('performance.now()') as number;
const measureStartWall = Date.now();
await cdp.send('Profiler.start');
const t1Page = await page.evaluate('performance.now()') as number;
if (THROTTLE > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: THROTTLE });
const navsAtStart = navs;
// A fresh perf account has no character yet: create PERF_CHARACTER (that first run's numbers include the creation).
const entered = await waitForWorld(page, { reloadEveryMs: 0, timeoutMs: 360_000, ...(ACCOUNT === PERF_ACCOUNT ? { onPoll: createCharacterIfNeeded(PERF_CHARACTER) } : {}) });
await page.waitForTimeout(8000);
// The 'settled' content sample (the arrival gate) is taken SETTLED_OFFSET_MS after state 0 begins. A run whose tunnel ended late in the
// 8 s above would stop before it fires: wait for it, bounded, but only when the arrival reached state 4 or 5 and the sample is still missing
// (a run that already has it, or never reached the arrival, waits no longer). The wait is recorded as settledWaitMs.
let settledWaitMs = 0;
const csHas = (which: string) => page.evaluate(`(window.__cs || []).some((s) => s.which === '${which}')`).catch(() => true) as Promise<boolean>;
if (!(await csHas('settled')) && ((await csHas('state4-first')) || (await csHas('state5-first')))) {
  for (; settledWaitMs < SETTLED_WAIT_MS; settledWaitMs += 250) {
    if (await csHas('settled')) break;
    await page.waitForTimeout(250);
  }
}
if (THROTTLE > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
type PN = { id: number; children?: number[]; callFrame: { functionName: string; url: string; lineNumber: number } };
await cdp.send('Performance.enable');
const navStartSec = await cdp.send('Performance.getMetrics').then((r) => (r as { metrics: Array<{ name: string; value: number }> }).metrics.find((m) => m.name === 'NavigationStart')?.value ?? null).catch(() => null);
const stopBefore = await page.evaluate('performance.now()') as number;
const { profile } = await cdp.send('Profiler.stop') as { profile: { startTime: number; endTime: number; nodes: PN[]; samples: number[]; timeDeltas: number[] } };
const stopAfter = await page.evaluate('performance.now()') as number;
// The window ends with the last sample: a teardown during the dump reads below cannot invalidate the run (measureWindowOf).
const profilerStopWall = Date.now();
const loafAll = await page.evaluate('window.__loaf') as Array<{ start: number; dur: number; block: number; scripts: Array<{ inv: string; type: string; fn: string; url: string; dur: number }> }>;
const frAll = await page.evaluate('window.__fr') as Array<{ t: number; d: number; st: unknown; cover: boolean | null; hid: boolean | null }>;
const ltAll = await page.evaluate('window.__lt') as Array<{ start: number; dur: number }>;
// The recorders run from document start, so after a first-run file import they also hold the minutes-long import: keep only what STARTED
// at or after the profiler start. With no import (the default) nothing is dropped and the output is unchanged.
const keepFrom = dwImport === 'imported' ? t0Page : -Infinity;
const loaf = loafAll.filter((e) => e.start >= keepFrom);
const fr = frAll.filter((f) => f.t - f.d >= keepFrom);
const lt = ltAll.filter((e) => e.start >= keepFrom);
// Shader-stall attribution (Phase 1 plan): which frames created programs, the warm-up's state, and whether the
// driver can link in parallel. compileTrace keeps only the last 80 frames that were long (>= 250 ms) or created programs.
const stall = await page.evaluate(STALL_PROBE_JS) as { compileTrace: unknown[] | null; warmupStats: Record<string, number> | null; warmupPhase: string | null; parallelShaderCompile: boolean | null } | null;
// window.__ac.portalTunnel.frames: the worker tunnel's frames (on by default in the DreamWeave edition); null when it is off.
// To measure the main-thread tunnel, put portalworker=0 in AC_URL; an AC_URL without it measures the worker.
const tunnelFrames = normalizeTunnelFrames(await page.evaluate(PORTAL_TUNNEL_FRAMES_JS));
// PERF.p1-warm-timeline (additive; null on a build or page without debug globals): the warm-up timeline, content size, first-draw uploads.
const warmDump = await page.evaluate(WARM_TIMELINE_JS) as WarmTimelineDump | null;
const contentSamples = await page.evaluate('window.__cs || null') as ContentSizeSample[] | null;
const firstDrawUploads = await page.evaluate(FIRST_DRAW_UPLOADS_JS) as { totals: Record<string, number>; frames: unknown[] } | null;
// window.__ac.hudPrewarm (state, layouts, textures, fontSheets, workMs, slices) and an existence check of the HUD panels (HUD_PANEL_IDS), read after login; null when absent.
const hudPrewarm = await page.evaluate('(() => { try { const a = window.__ac; return a && a.hudPrewarm ? JSON.parse(JSON.stringify(a.hudPrewarm)) : null; } catch (e) { return null; } })()').catch(() => null);
const hudPresence = await page.evaluate(HUD_PRESENCE_JS).catch(() => null) as Record<string, boolean> | null;
const endT = await page.evaluate('performance.now()') as number;
const readsDoneWall = Date.now();
let restoreSent = false;
// A plain-player account ignores @teleloc: say what to run once, and skip the restore. Not fatal here: the samples are
// already taken and are kept (the one exception to exit 78 among the perf tools).
const staff = restore.loc && entered ? await readStaff(page) : true;
if (staff === null) console.error(staffUnknownLine(ACCOUNT));
const setupProblem = staffSetupProblem(ACCOUNT, staff);
if (setupProblem) console.error(`[perf-login-hitch] --restore-loc skipped. ${setupProblem}`);
if (restore.loc && entered && !setupProblem) {
  await adminCommand(page, `@teleloc ${restore.loc}`).then(() => { restoreSent = true; }).catch((e) => console.warn(`[perf-login-hitch] --restore-loc failed: ${(e as Error).message}`));
  if (restoreSent) await page.waitForTimeout(RESTORE_SETTLE_MS);
}
const sessionEvents = await session.finish(page);
const loginCompleteTimeouts = entered ? [] : ['the login (waitForWorld)'];
const measureWindow = measureWindowOf({ startWall: measureStartWall, profilerStopWall, readsDoneWall });
const measureEndWall = measureWindow.endWallMs;
const sessionInvalid = classifySession(sessionEvents, measureWindow, loginCompleteTimeouts);
await browser.close();

const parent = new Map<number, number>();
for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
const byId = new Map(profile.nodes.map((n) => [n.id, n]));
const label = (id: number) => { const f = byId.get(id)!.callFrame; return `${f.functionName || '(anon)'} ${f.url.replace(/^.*\/(src|deps)\//, '$1/').replace(/\?.*$/, '')}:${f.lineNumber + 1}`; };
// Profile time -> page time: exact NavigationStart offset, stop bracket only as check / fallback (chooseProfileClock).
const stopBracket = { before: stopBefore, after: stopAfter };
const clock = chooseProfileClock(profile, stopBracket, navStartSec);
const { times, clamped: profileSamplesClamped } = mapProfileSamples(profile, clock);
if (profileSamplesClamped > 0) console.warn(`[perf-login-hitch] WARNING: ${profileSamplesClamped} profile samples fell outside [startTime, endTime] and were clamped.`);
if (clock.mapping !== 'navstart') console.warn(`[perf-login-hitch] WARNING: profile clock fell back to '${clock.mapping}'; attribution is good to the stop-bracket width only.`);
const profileStartAnchorDeltaMs = profileTimeToPage(profile, clock, profile.startTime).pageMs - (t0Page + t1Page) / 2;
const sampleMs = (i: number) => (profile.timeDeltas[i + 1] ?? 500) / 1000;
function attribute(start: number, dur: number) {
  const incl = new Map<string, number>(); const self = new Map<string, number>(); const area = new Map<string, number>();
  for (let i = 0; i < profile.samples.length; i++) {
    const t = times[i]; if (t < start || t > start + dur) continue;
    const dt = sampleMs(i); const leaf = profile.samples[i];
    self.set(label(leaf), (self.get(label(leaf)) ?? 0) + dt);
    const a = profileArea(byId.get(leaf)!.callFrame); area.set(a, (area.get(a) ?? 0) + dt);
    const seen = new Set<string>();
    for (let id: number | undefined = leaf; id !== undefined; id = parent.get(id)) { const l = label(id); if (seen.has(l)) continue; seen.add(l); incl.set(l, (incl.get(l) ?? 0) + dt); }
  }
  const top = (m: Map<string, number>, n: number) => [...m.entries()].filter(([k]) => !/^\(root\)|^\(program\)|^\(idle\)/.test(k)).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${v.toFixed(0)} ms  ${k}`);
  return { self: top(self, 8), incl: top(incl, 14), area: Object.fromEntries([...area.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, Math.round(v)])) };
}
/** Per-tick state records: the record at tick t holds the state after the frame that ended at t (pure pairing in tools/lib/perf-measure-lib.ts). */
const records: StateRecord[] = fr.map(stateRecordOf); // tunnel = isTunnelVisible (teleport animation active, NOT world covered); state kept for isWorldCovered
const stateSeq: Array<{ t: number; st: unknown; cover: boolean | null; hid: boolean | null }> = [];
for (const f of fr) { const l = stateSeq[stateSeq.length - 1]; if (!l || l.st !== f.st || l.cover !== f.cover || l.hid !== f.hid) stateSeq.push({ t: Math.round(f.t), st: f.st, cover: f.cover, hid: f.hid }); }

const warmTimeline = warmDump ? warmDump.records.filter((r) => r.t >= keepFrom) : null;
const state4Start = firstStateStart(fr, 4, keepFrom === -Infinity ? -Infinity : keepFrom);
const contentWin = contentSizeInWindow(contentSamples, keepFrom, Infinity);
// --expect-models: a run whose settled landblockModelsPlaced differs was not parked where the cycle expects (parkMismatch). A session problem is reported first.
const invalid = sessionInvalid ?? parkMismatch(expectModels.n, contentWin?.settled?.size?.landblockModelsPlaced);
const longLoaf = loaf.filter((e) => e.dur >= MIN_MS).map((e) => ({
  start: Math.round(e.start), dur: Math.round(e.dur), block: Math.round(e.block),
  ...tagLongFrame(records, e.start, e.start + e.dur),
  ...coverFields(longFrameStates(records, e.start, e.start + e.dur)),
  contentRead: overlapsContentRead(contentSamples, e.start, e.start + e.dur),
  scripts: e.scripts.filter((s) => s.dur > 5).map((s) => `${Math.round(s.dur)}ms ${s.type} ${s.inv} ${s.fn} ${s.url}`),
  ...attribute(e.start, e.dur),
}));
const longRaf = fr.filter((f) => f.d >= MIN_MS).map((f) => ({ t: Math.round(f.t), d: Math.round(f.d), ...tagLongFrame(records, f.t - f.d, f.t), ...coverFields(longFrameStates(records, f.t - f.d, f.t)), contentRead: overlapsContentRead(contentSamples, f.t - f.d, f.t), st: f.st, cover: f.cover, hid: f.hid }));
const summary = (rows: Array<{ tunnel: boolean; transition: string }>) => ({ n: rows.length, tunnel: rows.filter((r) => r.tunnel).length, other: rows.filter((r) => !r.tunnel).length, in: rows.filter((r) => r.transition === 'in').length, out: rows.filter((r) => r.transition === 'out').length, inside: rows.filter((r) => r.transition === 'inside').length });
const out = {
  tool: 'tools/perf-login-hitch.ts', startedAt: STARTED_AT, invalid,
  measureWindow: { start: new Date(measureStartWall).toISOString(), end: new Date(measureEndWall).toISOString() }, sessionEvents, args, profileMapping: clock.mapping, profileClockOffsetMs: +clock.offsetMs.toFixed(3), endTimeInBracket: clock.endTimeInBracket, profileSamplesClamped, startBracket: { t0Page, t1Page }, stopBracket, profilerStartMs: +(t1Page - t0Page).toFixed(1), profileStartAnchorDeltaMs: +profileStartAnchorDeltaMs.toFixed(1), throttle: THROTTLE, minMs: MIN_MS, gpu: sess.gpu, entered, dwImport, navigationsAfterProfilerStart: navs - navsAtStart,
  windowMs: Math.round(endT - t0Page), tunnelFrames: records.filter((r) => r.tunnel).length, totalFrames: fr.length,
  loafSummary: summary(longLoaf), rafSummary: summary(longRaf),
  worstLoafMs: Math.max(0, ...longLoaf.map((e) => e.dur)), worstRafMs: Math.max(0, ...longRaf.map((e) => e.d)),
  longTasksGE100: lt.filter((e) => e.dur >= 100).length,
  stateSequence: stateSeq, longLoaf, longRaf,
  // Additive (Phase 1 measurement tools). tunnelCadence.main = main-thread rAF ticks while the tunnel is visible
  // (isTunnelVisible); .portalTunnel = window.__ac.portalTunnel.frames (null until the page exposes it).
  tunnelCadence: tunnelCadence(records, tunnelFrames),
  // Additive: the same cadence over covered-only spans (isWorldCovered: the tunnel is on screen), and the long frames split by what
  // the player is looking at: covered (tunnel before and after: a stall freezes the tunnel) / visible (world before and after: a
  // stall freezes the world) / edge (mixed) / unknown (no record or no game UI yet). Each bucket has n, over100, over250, worstMs.
  coveredCadence: coveredCadence(records, tunnelFrames),
  coverSplit: { loaf: coverSplit(longLoaf), raf: coverSplit(longRaf.map((e) => ({ ...e, dur: e.d }))) },
  compileTraceFrames: stall?.compileTrace ?? null,
  rendererWarmup: stall ? { phase: stall.warmupPhase, stats: stall.warmupStats } : null,
  parallelShaderCompile: stall?.parallelShaderCompile ?? null,
  restoreLoc: restore.loc ? { loc: restore.loc, sent: restoreSent } : null,
  // Additive (PERF.p1-warm-timeline). contentSize = window.__ac.contentSize at the first frame of state 4 and of state 0 after it;
  // warmTimeline = window.__ac.rendererWarmup.timeline() (the ring keeps the last 512 ticks that did work; t = the frame's rAF time);
  // warmTimelineSummary: covered / uncovered warm ms by step, the first warm start's delay after state 4 began and its why, the scene
  // it traversed; firstDrawUploads = textures / geometries the world's own draw uploaded first. All null without debug globals.
  contentSize: contentWin ? { ...contentWin, samples: contentSamples } : null,
  state4StartMs: state4Start === null ? null : Math.round(state4Start),
  // longFramesOverlappingContentRead: long LoAF frames that include a content-size read (a full scene walk the measurement itself adds);
  // each long frame carries `contentRead`. The state-0 read is on the SECOND frame of state 0 (see CONTENT_SIZE_RECORDER_JS).
  longFramesOverlappingContentRead: longLoaf.filter((e) => e.contentRead).length,
  // The worst visible long frame (coverSplit's `visible`) that includes no content-size read: compare it next to coverSplit.loaf.visible.worstMs.
  worstVisibleLoafMsExcludingReadFrames: worstVisibleExcludingReads(longLoaf),
  warmTimelineSummary: warmTimeline ? warmTimelineSummary(warmTimeline, state4Start, { dropped: timelineDropped(warmDump), windowStart: t0Page }) : null,
  warmTimeline,
  warmTimelineRing: warmDump ? { committed: warmDump.committed, capacity: warmDump.capacity, faults: warmDump.faults, dropped: timelineDropped(warmDump) } : null,
  firstDrawUploads,
  // The arrival controller's readings (window.__ac.arrival: active, ringCount, syncCount, pendingCount, flushFired, flushCount, holdMs,
  // continueDelayMs; holdMs counts from the arrival call, continueDelayMs to CONTINUE's start, so CONTINUE's hold is their difference) as read
  // at the FIRST frame of state 5. That is the snapshot the arrival.* measures use. When a tunnel hold was armed, the hold (state 4) has ended
  // by then: holdMs is set, the deadline flush has run or not, and pendingCount is final. That is NOT true of every arrival: a sealed-interior
  // arrival (begin(..., hold=false)) has no hold, so holdMs stays null and ring blocks can still drain after state 5. `arrivalAtSettled` is
  // the same object read at the settled sample: compare the two to see whether anything moved after the fade. Both null on a build without
  // window.__ac.arrival (or a run that missed that sample).
  arrival: contentWin?.atState5?.arrival ?? null,
  arrivalAtSettled: contentWin?.settled?.arrival ?? null,
  // window.__ac.hudBuild (mode, steps, slices, maxSliceMs, buildMs, deadlineFired, startedAt, endedAt) copied at the FIRST frame of state 5, the
  // snapshot the hud.* measures use. Null on a build without it (absent on main until the HUD-first build lands).
  hudBuild: contentWin?.atState5?.hudBuild ?? null,
  // window.__ac.drain (mode, events, slices, maxSliceMs, totalMs, deadlineFired, startedAt, endedAt) copied at the same moment (rows drain.*); null on a build without it.
  drain: contentWin?.atState5?.drain ?? null,
  // window.__ac.hudPrewarm after login (rows hudPrewarm.*), the HUD panel existence reading (rows hud.panelsPresent / hud.panelsMissing) and the missing ids.
  hudPrewarm,
  hudPresence,
  hudPanelsMissing: hudPanels(hudPresence)?.missing ?? null,
  expectModels: expectModels.n ?? null,
  // How long past the fixed post-login wait the run waited for the settled content sample (0 = it was already there).
  settledWaitMs,
};
console.log(JSON.stringify({ ...out, stateSequence: out.stateSequence.slice(0, 20), longLoaf: out.longLoaf.map((e) => ({ ...e, incl: e.incl.slice(0, 5) })), warmTimeline: out.warmTimeline ? `${out.warmTimeline.length} records` : null, contentSize: out.contentSize ? { atState4: out.contentSize.atState4, atState0: out.contentSize.atState0, atState5: out.contentSize.atState5, settled: out.contentSize.settled } : null, firstDrawUploads: out.firstDrawUploads?.totals ?? null }, null, 1));
mkdirSync(resolve(REPO, 'verification/perf'), { recursive: true });
const file = resolve(REPO, `verification/perf/login-hitch-${new Date().toISOString().replace(/[:.]/g, '-')}${TAG ? '-' + TAG : ''}.json`);
writeFileSync(file, JSON.stringify(out, null, 1) + '\n');
console.log('wrote', file);
if (invalid) {
  const advice = sessionInvalid ? 'rerun it on an account nothing else uses' : 'the park moved: re-park (@exitinstance, then the teleloc) and rerun';
  console.error(`[perf-login-hitch] INVALID RUN: ${invalid.reason} (${file}; not a measurement, ${advice})`);
  process.exit(INVALID_RUN_EXIT);
}
