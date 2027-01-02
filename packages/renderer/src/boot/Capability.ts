/**
 * RELEASE.capability-check — can this browser run the client?
 *
 * Retail had a minimum-spec list on the box; a browser needs the check at
 * boot, before the patch screen starts downloading. A hard problem (no WebGL
 * 2, no WebSocket) stops with an explanation; a soft one (little memory, no
 * mouse) explains and lets the player continue. This screen is browser UX,
 * not a retail screen (CLAUDE.md, browser-UX exception). It draws before any
 * DAT is loaded, on the boot notice plate (boot/BootNotice.ts): the retail OK
 * dialog's look reproduced in CSS from its DAT values.
 */
import { classifyGpu } from '../telemetry/WorldReporter.js';
import {
  probeWebGl2, canCreateWebGl2, detectHelpPlatform, webgl2HelpText, pageBlockEvidence,
  crashBlockWaitText, crashBlockGaveUpText,
  type WebGlFailure, type HelpPlatform, type PageBlockWindow,
} from './WebGlDiagnosis.js';
import { renderAdaptConfigFor, type RenderAdaptConfig } from '../scene/RenderScale.js';
import { showBootNotice } from './BootNotice.js';
import { hidesSoftwareGraphics, slowDrawMs, SLOW_DRAW_MS } from './SlowGraphicsProbe.js';

export interface CapabilityProblem {
  id: 'webgl2' | 'websocket' | 'decompression' | 'memory' | 'pointer';
  hard: boolean;
  text: string;
}

export interface CapabilityEnv {
  /** A WebGL 2 context can be created. */
  webgl2: boolean;
  websocket: boolean;
  /**
   * COMPAT.decompression-stream-gate — DecompressionStream exists (the streamed DAT objects are
   * gzip, inflated by it: dat/streaming/DatStore.ts). Safari only from 16.4, Firefox from 113
   * (https://caniuse.com/mdn-api_decompressionstream). Absent = true.
   */
  decompressionStream?: boolean;
  /** navigator.deviceMemory in GB (Chromium; capped at 8), or null when the browser doesn't say. */
  deviceMemoryGb: number | null;
  /** A mouse or trackpad is present (`(pointer: fine)` or `(any-pointer: fine)`). */
  finePointer: boolean;
  /**
   * PERF.render-adapt — the probe context draws without the graphics card
   * (classifyGpu 'software': SwiftShader / llvmpipe / Basic Render Driver).
   * Not a problem shown to the player (some have no GPU at all): the client
   * adapts instead (scene/RenderScale.ts) and reports it. Absent = false.
   */
  softwareGpu?: boolean;
  /** navigator.webdriver (an automated browser). Absent = false. */
  webdriver?: boolean;
  /** `?renderAdapt=` from the page URL, or null. */
  renderAdapt?: string | null;
  /** BOOT.webgl2-diagnosis — why WebGL 2 failed (null / absent when it worked or wasn't probed). */
  webgl2Failure?: WebGlFailure | null;
  /** OS + browser family, for the fix the message gives. Absent = unknown. */
  platform?: HelpPlatform;
  /** BUG.webgl-blocked-in-page — this page's hostname, named in the "allow WebGL for …" advice. Absent = "this site". */
  site?: string | null;
}

/** The render adaptation this browser gets (scene/RenderScale.ts). */
export function renderAdaptFor(env: CapabilityEnv): RenderAdaptConfig {
  return renderAdaptConfigFor({ software: env.softwareGpu === true, webdriver: env.webdriver === true, override: env.renderAdapt ?? null });
}

/** Below this the streamed client (~1–2 GB in world) is likely to be killed by the browser. */
export const MIN_DEVICE_MEMORY_GB = 4;

export function capabilityProblems(env: CapabilityEnv): CapabilityProblem[] {
  const out: CapabilityProblem[] = [];
  if (!env.webgl2) {
    // BOOT.webgl2-diagnosis: the text names the fix for the cause the probe found, on this OS and browser
    // (boot/WebGlDiagnosis.ts). Unknown cause: the general advice, including the restart after a graphics
    // crash (live 2026-10-13: Chrome 155 on Windows, minutes after playing).
    out.push({ id: 'webgl2', hard: true, text: webgl2HelpText(env.webgl2Failure ?? null, env.platform ?? { os: 'other', browser: 'other' }, env.site || undefined) });
  }
  if (!env.websocket) {
    out.push({ id: 'websocket', hard: true, text: 'This browser cannot open the connection the game uses (WebSocket). Use a current desktop browser.' });
  }
  if (env.decompressionStream === false) {
    out.push({ id: 'decompression', hard: true, text: 'This browser is too old to load the game\'s data. Update to a current Chrome, Edge, Firefox or Safari (16.4 or later).' });
  }
  if (env.deviceMemoryGb !== null && env.deviceMemoryGb < MIN_DEVICE_MEMORY_GB) {
    out.push({
      id: 'memory', hard: false,
      text: `This device reports ${env.deviceMemoryGb} GB of memory. The game needs about ${MIN_DEVICE_MEMORY_GB} GB and may close or run slowly.`,
    });
  }
  if (!env.finePointer) {
    out.push({
      id: 'pointer', hard: false,
      text: 'Asheron\'s Call is played with a keyboard and mouse. Phones and tablets are not supported.',
    });
  }
  return out;
}

/** Probe the real browser. */
export function probeCapabilities(win: Window & typeof globalThis): CapabilityEnv {
  // BUG.webgl-blocked-in-page: on failure, look for an extension's getContext override (WebGlDiagnosis.ts).
  const probe = probeWebGl2(() => win.document.createElement('canvas'), () => pageBlockEvidence(win as unknown as PageBlockWindow));
  const webgl2 = probe.webgl2;
  const rendererString = probe.renderer;
  let site: string | null = null;
  try { site = win.location?.hostname || null; } catch { site = null; }
  let renderAdapt: string | null = null;
  try { renderAdapt = new URLSearchParams(win.location?.search ?? '').get('renderAdapt'); } catch { renderAdapt = null; }
  const mem = (win.navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  const mq = (q: string) => { try { return win.matchMedia(q).matches; } catch { return true; } };
  const platform = detectHelpPlatform(win.navigator as Navigator & { userAgentData?: { platform?: string; brands?: Array<{ brand: string }> } });
  // UX.slow-webkitgtk-browser — only the browser family whose renderer name says nothing is timed; every other
  // one is read by name. Slow counts as software graphics (the adaptation), and like them it is never shown.
  const drawMs = webgl2 && hidesSoftwareGraphics(platform, rendererString) ? slowDrawMs(() => win.document.createElement('canvas')) : null;
  const slowBrowser = drawMs !== null && drawMs >= SLOW_DRAW_MS;
  return {
    webgl2,
    websocket: typeof win.WebSocket === 'function',
    decompressionStream: typeof (win as unknown as { DecompressionStream?: unknown }).DecompressionStream === 'function',
    deviceMemoryGb: typeof mem === 'number' && mem > 0 ? mem : null,
    finePointer: mq('(pointer: fine)') || mq('(any-pointer: fine)'),
    softwareGpu: webgl2 && (slowBrowser || classifyGpu(rendererString) === 'software'),
    webdriver: win.navigator.webdriver === true,
    renderAdapt,
    webgl2Failure: probe.failure,
    site,
    platform,
  };
}

/**
 * Show the problems over the page on the boot notice plate (boot/BootNotice.ts,
 * the retail OK dialog's look in CSS), above the boot loading overlay
 * (ZLayer.BOOT_NOTICE over #loading-overlay's DEBUG_OVERLAY), which stays up
 * underneath and is what the page shows again after a soft prompt's Continue.
 * Resolves when the player chooses to continue (soft problems only); never
 * resolves when a problem is hard — that plate's only button reloads the page,
 * for after the player has fixed the cause (hardware acceleration, a newer
 * browser) the text names. The one exception is the crash-block wait
 * (`wait`, from runCapabilityGate; UX.webgl-crash-wait-screen): while it runs
 * the plate is a wait, not a failure (crashWaitPlate below: no Reload, a line
 * that counts down), it closes and resolves when the wait recovered, and it
 * becomes the failure plate with Reload when the wait gave up.
 */
export function showCapabilityScreen(
  doc: Document, problems: CapabilityProblem[], reload: () => void = () => doc.defaultView?.location.reload(),
  wait?: CrashBlockWaitView,
): Promise<void> {
  const hard = problems.some(p => p.hard);
  const title = hard ? CAPABILITY_HARD_TITLE : 'Before you continue';
  const paragraphsOf = (shown: CapabilityProblem[]) => shown.map(p => ({ text: p.text, className: `capability-problem capability-${p.id}` }));
  const failurePlate = (shown: CapabilityProblem[]): void => {
    showBootNotice(doc, {
      id: 'capability-screen', title, paragraphs: paragraphsOf(shown),
      buttons: [{ label: 'Reload', className: 'capability-reload', onClick: reload }],
    });
  };
  if (hard && wait) {
    const close = crashWaitPlate(doc, wait);
    return new Promise((resolve) => {
      void wait.result.then((r) => {
        close();
        if (r.recovered) { resolve(); return; }
        // Gave up: the failure it is, with Reload. The page has stopped trying, so the text says so.
        failurePlate(problems.map(p => (p.id === 'webgl2' ? { ...p, text: wait.gaveUpText } : p)));
      }, () => { /* a wait never rejects */ });
    });
  }
  if (hard) {
    failurePlate(problems);
    return new Promise(() => { /* stays until Reload */ });
  }
  return new Promise((resolve) => {
    const notice = showBootNotice(doc, {
      id: 'capability-screen', title, paragraphs: paragraphsOf(problems),
      buttons: [{ label: 'Continue anyway', className: 'capability-continue', onClick: () => { notice.close(); resolve(); } }],
    });
  });
}

/** The hard screen's heading (every cause; a running crash-block wait has CRASH_WAIT_TITLE instead). */
export const CAPABILITY_HARD_TITLE = 'This browser can\'t run the game';

// ── BUG.webgl-crash-block-wait ────────────────────────────────────────
//
// Prod 2026-11-16: a GPU reset took both of a player's webAC tabs' contexts at once, and every reload
// for ~75 s stopped on this screen ("Web page caused context loss and was blocked") until one worked.
// Chromium blocks 3D for a site with two or more recorded context losses, and each loss expires after
// kBlockedDomainExpirationPeriod = base::Minutes(2) (content/browser/gpu/gpu_data_manager_impl_private.cc,
// Are3DAPIsBlockedAtTime, checked when a context is created). So for that cause alone the screen stays
// up while the page quietly tries a WebGL 2 context every WEBGL_CRASH_BLOCK_PROBE_MS for
// WEBGL_CRASH_BLOCK_WAIT_MS (the 2 minutes plus margin), and the boot carries on when one works.
// A browser-UX exception (CLAUDE.md): retail had no such screen.

/** How often the page tries WebGL 2 again while a crash block holds. */
export const WEBGL_CRASH_BLOCK_PROBE_MS = 10_000;
/**
 * How long it keeps trying, from the tab's first sight of the block: Chromium's 2 minutes plus margin.
 * Then the screen becomes the failure plate with Reload (UX.webgl-crash-wait-screen).
 */
export const WEBGL_CRASH_BLOCK_WAIT_MS = 150_000;

export interface WaitTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  now(): number;
}

export interface WebGlWaitResult { recovered: boolean; waitedMs: number }

/** Whether the page waits this failure out: the crash block, with no other hard problem. */
export function crashBlockWaitable(env: CapabilityEnv, problems: readonly CapabilityProblem[]): boolean {
  return !env.webgl2 && env.webgl2Failure?.cause === 'context_lost_after_crash'
    && problems.every(p => !p.hard || p.id === 'webgl2');
}

/**
 * Try `probe` every `probeMs` until it works (recovered) or the next try would pass `maxMs` since the
 * start (gave up). Resolves once, with the time waited.
 */
export function waitForWebGl2(probe: () => boolean, timers: WaitTimers,
  probeMs = WEBGL_CRASH_BLOCK_PROBE_MS, maxMs = WEBGL_CRASH_BLOCK_WAIT_MS): Promise<WebGlWaitResult> {
  const start = timers.now();
  return new Promise((resolve) => {
    const tick = (): void => {
      let ok = false;
      try { ok = probe(); } catch { ok = false; }
      const waitedMs = Math.max(0, timers.now() - start);
      if (ok) { resolve({ recovered: true, waitedMs }); return; }
      if (waitedMs + probeMs > maxMs) { resolve({ recovered: false, waitedMs }); return; }
      timers.setTimeout(tick, probeMs);
    };
    timers.setTimeout(tick, probeMs);
  });
}

// ── UX.webgl-crash-wait-screen ────────────────────────────────────────
//
// Prod, 14 days to 2026-12-12: every browser that met the crash block (3 of 3, and an earlier Opera)
// reloaded 3-5 times within 10-30 s and left; none ever reported `webgl_wait`. The screen during the
// wait was the failure plate ("This browser can't run the game", a Reload button, nothing moving), and
// Reload never helps: the block is timed from the crash. So while the wait runs the plate is a wait:
// its own heading, no Reload, and a line that counts down to each try. The wait's budget is kept per
// tab across reloads (sessionStorage), so a reload restarts neither the count nor the 150 s.

/** The wait plate's heading. */
export const CRASH_WAIT_TITLE = 'Waiting for graphics to come back';
/** How often the wait plate's live line is redrawn. */
export const CRASH_WAIT_LINE_MS = 1000;
/** sessionStorage key: `{ firstSeenAt, reloads }` of this tab's running crash-block wait. */
export const CRASH_WAIT_STORAGE_KEY = 'acjs.webglCrashWait.v1';

/** This tab's storage for the wait (sessionStorage); any call may throw. */
export interface CrashWaitStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface CrashWaitEpisode {
  /** Page loads of this tab that landed on the wait before this one, while it was still running. */
  reloads: number;
  /** What is left of WEBGL_CRASH_BLOCK_WAIT_MS, counted from the tab's first sight of the wait, in whole tries. */
  budgetMs: number;
}

/**
 * Start (or carry on) this tab's wait. A tab that reloaded during a wait keeps that wait's start: the
 * budget left is what remains of `maxMs` since then, rounded up to a whole try (never less than one).
 * A record that is unreadable, from the future, or older than `maxMs` starts a new wait. `wallNow` is
 * Date.now(): performance.now() starts again with each page.
 */
export function beginCrashWaitEpisode(store: CrashWaitStore | null | undefined, wallNow: number,
  probeMs = WEBGL_CRASH_BLOCK_PROBE_MS, maxMs = WEBGL_CRASH_BLOCK_WAIT_MS): CrashWaitEpisode {
  let firstSeenAt = wallNow;
  let reloads = 0;
  try {
    const raw = store?.getItem(CRASH_WAIT_STORAGE_KEY);
    const rec = raw ? JSON.parse(raw) as { firstSeenAt?: unknown; reloads?: unknown } | null : null;
    if (rec && typeof rec.firstSeenAt === 'number' && Number.isFinite(rec.firstSeenAt)
      && wallNow >= rec.firstSeenAt && wallNow - rec.firstSeenAt < maxMs) {
      firstSeenAt = rec.firstSeenAt;
      reloads = (typeof rec.reloads === 'number' && rec.reloads >= 0 ? Math.min(999, Math.trunc(rec.reloads)) : 0) + 1;
    }
  } catch { /* no storage, or not ours: a new wait */ }
  try { store?.setItem(CRASH_WAIT_STORAGE_KEY, JSON.stringify({ firstSeenAt, reloads })); } catch { /* the wait still runs */ }
  const left = maxMs - (wallNow - firstSeenAt);
  return { reloads, budgetMs: Math.max(probeMs, Math.ceil(left / probeMs) * probeMs) };
}

/** The wait ended with graphics back: the next crash is a new wait. */
export function endCrashWaitEpisode(store: CrashWaitStore | null | undefined): void {
  try { store?.removeItem(CRASH_WAIT_STORAGE_KEY); } catch { /* nothing to forget */ }
}

/**
 * The wait plate's live line, `elapsedMs` into a wait of `budgetMs` that tries every `probeMs`:
 * seconds to the next try, and the most that can be left. It promises nothing about the outcome.
 */
export function crashWaitLiveLine(elapsedMs: number, budgetMs: number, probeMs = WEBGL_CRASH_BLOCK_PROBE_MS): string {
  const e = Math.max(0, elapsedMs);
  const nextS = Math.max(1, Math.ceil((probeMs - (e % probeMs)) / 1000));
  const leftS = Math.ceil((budgetMs - e) / 1000);
  return leftS > nextS ? `Trying again in ${nextS} s. At most about ${leftS} s left.` : `Trying again in ${nextS} s.`;
}

/** What the screen needs of a running wait (runCapabilityGate makes it). */
export interface CrashBlockWaitView {
  result: Promise<WebGlWaitResult>;
  /** `timers.now()` when the wait began. */
  startedAt: number;
  budgetMs: number;
  probeMs: number;
  timers: WaitTimers;
  /** The wait plate's sentences (WebGlDiagnosis.crashBlockWaitText). */
  waitText: string[];
  /** The webgl2 problem's text once the wait gave up (WebGlDiagnosis.crashBlockGaveUpText). */
  gaveUpText: string;
}

/**
 * The wait plate: the boot notice plate (the same DAT look) with the wait heading, the sentences, the
 * live line and no button. The line is redrawn every CRASH_WAIT_LINE_MS until the plate closes.
 */
function crashWaitPlate(doc: Document, wait: CrashBlockWaitView): () => void {
  const line = (): string => crashWaitLiveLine(wait.timers.now() - wait.startedAt, wait.budgetMs, wait.probeMs);
  const notice = showBootNotice(doc, {
    id: 'capability-screen', title: CRASH_WAIT_TITLE,
    paragraphs: [
      ...wait.waitText.map(text => ({ text, className: 'capability-problem capability-webgl2 capability-wait' })),
      { text: line(), className: 'capability-wait-live' },
    ],
    buttons: [],
  });
  // Not an alert asking for an answer: there is nothing to press.
  notice.root.setAttribute('role', 'status');
  notice.root.dataset.state = 'waiting';
  const live = notice.root.querySelector('.capability-wait-live');
  let open = true;
  const tick = (): void => {
    if (!open) return;
    if (live) live.textContent = line();
    wait.timers.setTimeout(tick, CRASH_WAIT_LINE_MS);
  };
  wait.timers.setTimeout(tick, CRASH_WAIT_LINE_MS);
  return () => { open = false; notice.close(); };
}

export interface CapabilityGateDeps {
  /** Probe the browser (probeCapabilities). */
  probe(): CapabilityEnv;
  /** Every probe's result: render adaptation and the reporter's capability list. */
  probed(env: CapabilityEnv, problems: CapabilityProblem[]): void;
  /** Problems are about to be shown (console line, boot error report, boot stage). */
  showing(env: CapabilityEnv, problems: CapabilityProblem[]): void;
  /** showCapabilityScreen, with the running wait when there is one. */
  show(problems: CapabilityProblem[], wait?: CrashBlockWaitView): Promise<void>;
  /** One quiet WebGL 2 attempt (browserCanCreateWebGl2). */
  canCreateWebGl2(): boolean;
  timers: WaitTimers;
  /** The wait screen is about to show (telemetry). */
  waitStarted?(episode: CrashWaitEpisode): void;
  /** The wait ended, recovered or not (telemetry). */
  waited(result: WebGlWaitResult, episode: CrashWaitEpisode): void;
  /** This tab's sessionStorage, so a reload during the wait carries it on. Absent: every page starts a new wait. */
  store?: CrashWaitStore | null;
  /** Date.now(). */
  wallNow?(): number;
}

/**
 * The boot's capability step: probe, and show the screen when something is wrong. Resolves with the
 * env the boot goes on with: at once when nothing is wrong, on Continue for soft problems, and after a
 * crash block lifted (probing again from the top, so a soft problem still asks; one wait per page).
 * Never resolves for any other hard problem: that screen's Reload is the way on.
 */
export async function runCapabilityGate(deps: CapabilityGateDeps): Promise<CapabilityEnv> {
  let waited = false;
  for (;;) {
    const env = deps.probe();
    const problems = capabilityProblems(env);
    deps.probed(env, problems);
    if (problems.length === 0) return env;
    deps.showing(env, problems);
    let wait: CrashBlockWaitView | undefined;
    if (!waited && crashBlockWaitable(env, problems)) {
      waited = true;
      const episode = beginCrashWaitEpisode(deps.store, (deps.wallNow ?? Date.now)());
      const platform = env.platform ?? { os: 'other', browser: 'other' };
      wait = {
        startedAt: deps.timers.now(),
        result: waitForWebGl2(() => deps.canCreateWebGl2(), deps.timers, WEBGL_CRASH_BLOCK_PROBE_MS, episode.budgetMs),
        budgetMs: episode.budgetMs, probeMs: WEBGL_CRASH_BLOCK_PROBE_MS, timers: deps.timers,
        waitText: crashBlockWaitText(platform), gaveUpText: crashBlockGaveUpText(platform),
      };
      try { deps.waitStarted?.(episode); } catch { /* reporting must never throw */ }
      void wait.result.then((r) => {
        if (r.recovered) endCrashWaitEpisode(deps.store);
        try { deps.waited(r, episode); } catch { /* reporting must never throw */ }
      });
    }
    await deps.show(problems, wait);
    if (!wait) return env;
  }
}

/** The real page's quiet WebGL 2 attempt. */
export function browserCanCreateWebGl2(doc: Document): boolean {
  return canCreateWebGl2(() => doc.createElement('canvas'));
}
