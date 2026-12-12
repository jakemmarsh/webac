/**
 * BUG.webgl-crash-block-wait — prod 2026-11-16 15:06Z: a GPU reset took both of a player's webAC
 * tabs' WebGL contexts, and each reload for ~75 s stopped on the capability screen with
 * webglCause "context_lost_after_crash" ("Web page caused context loss and was blocked"), whose
 * text said to quit the browser. Chromium's block lifts by itself after
 * kBlockedDomainExpirationPeriod = base::Minutes(2), so for that cause the screen now tries WebGL 2
 * quietly every 10 s for 150 s and the boot goes on when one works.
 *
 * Drives the real gate (boot/Capability.ts runCapabilityGate) with the real probes
 * (probeCapabilities, browserCanCreateWebGl2) over a fake browser whose block lifts on the Nth
 * WebGL 2 attempt, under fake timers; the real screen in happy-dom; and the telemetry through the
 * real reporter and the bridge's sanitizer.
 *
 * UX.webgl-crash-wait-screen (2026-12-12) — prod: every browser that met the block reloaded 3-5 times
 * in 10-30 s and left, none reporting webgl_wait; the screen during the wait was the failure plate
 * with Reload. While the wait runs the plate is now a wait (its own heading, no Reload, a line that
 * counts down), the 150 s are kept per tab across reloads, and `started` is reported.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import {
  runCapabilityGate, waitForWebGl2, crashBlockWaitable, capabilityProblems, probeCapabilities, browserCanCreateWebGl2,
  WEBGL_CRASH_BLOCK_PROBE_MS, WEBGL_CRASH_BLOCK_WAIT_MS, type CapabilityEnv, type CapabilityProblem, type WebGlWaitResult,
  beginCrashWaitEpisode, endCrashWaitEpisode, crashWaitLiveLine, showCapabilityScreen as showScreen,
  CRASH_WAIT_TITLE, CRASH_WAIT_STORAGE_KEY, CAPABILITY_HARD_TITLE, type CrashBlockWaitView, type CrashWaitEpisode, type CrashWaitStore,
} from '../packages/renderer/src/boot/Capability.js';
import { canCreateWebGl2, crashBlockWaitText, crashBlockGaveUpText, webgl2HelpText, WEBGL_FAILURE_CAUSES } from '../packages/renderer/src/boot/WebGlDiagnosis.js';
import { MemoryStorage } from '../packages/renderer/src/utils/pageStorage.js';
import { PreworldReporter, type PreworldEvent } from '../packages/renderer/src/telemetry/PreworldReporter.js';
import { sanitizeClientPreworld, PREWORLD_OUTCOMES } from '../services/ws-tcp-bridge/src/clientPreworld.js';

const CHROMIUM_BLOCKED = 'Web page caused context loss and was blocked';
const CHROME_WIN = { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36', userAgentData: { platform: 'Windows', brands: [{ brand: 'Google Chrome' }, { brand: 'Chromium' }] } };

/**
 * A Chromium-like browser: WebGL (1 and 2) refused with `status` until `liftAfter` WebGL 2 attempts
 * have failed; every created context counts its WEBGL_lose_context release.
 */
function fakeBrowser(opts: { status: string; liftAfter: number; finePointer?: boolean }) {
  const s = { webgl2Attempts: 0, contexts: 0, released: 0 };
  const createElement = () => {
    const listeners: Array<(ev: Event) => void> = [];
    return {
      addEventListener(type: string, l: (ev: Event) => void) { if (type === 'webglcontextcreationerror') listeners.push(l); },
      getContext(kind: string) {
        if (kind === '2d') return {};
        if (kind === 'webgl2') s.webgl2Attempts++;
        if (s.webgl2Attempts > opts.liftAfter) {
          s.contexts++;
          return {
            getExtension: (n: string) => (n === 'WEBGL_lose_context' ? { loseContext: () => { s.released++; } } : null),
            getParameter: () => 'ANGLE (NVIDIA GeForce RTX 3060)',
          };
        }
        for (const l of listeners) l({ type: 'webglcontextcreationerror', statusMessage: opts.status } as unknown as Event);
        return null;
      },
    };
  };
  const win = {
    document: { createElement },
    navigator: { ...CHROME_WIN, webdriver: false },
    WebSocket: function WebSocket() {},
    DecompressionStream: function DecompressionStream() {},
    matchMedia: () => ({ matches: opts.finePointer ?? true }),
    location: { search: '' },
  } as unknown as Parameters<typeof probeCapabilities>[0];
  return { s, win };
}

const timers = { setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), now: () => Date.now() };

/** The gate over a fake browser, with the screen and telemetry recorded. */
function gate(b: ReturnType<typeof fakeBrowser>, store?: CrashWaitStore) {
  const shows: Array<{ ids: string[]; waiting: boolean }> = [];
  const waits: WebGlWaitResult[] = [];
  const started: CrashWaitEpisode[] = [];
  const ended: CrashWaitEpisode[] = [];
  let done: CapabilityEnv | null = null;
  const p = runCapabilityGate({
    probe: () => probeCapabilities(b.win),
    probed: () => {},
    showing: () => {},
    show: (problems: CapabilityProblem[], wait?: CrashBlockWaitView) => {
      shows.push({ ids: problems.map(x => x.id), waiting: !!wait });
      if (!problems.some(x => x.hard)) return Promise.resolve();
      return new Promise<void>((resolve) => { void wait?.result.then(r => { if (r.recovered) resolve(); }); });
    },
    canCreateWebGl2: () => browserCanCreateWebGl2(b.win.document),
    timers,
    store,
    wallNow: () => Date.now(),
    waitStarted: (e) => started.push(e),
    waited: (r, e) => { waits.push(r); ended.push(e); },
  }).then((env) => { done = env; });
  return { p, shows, waits, started, ended, done: () => done };
}

describe('BUG.webgl-crash-block-wait — the quiet WebGL 2 wait', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('the window covers Chromium\'s 2-minute block with margin, one try every 10 s', () => {
    expect(WEBGL_CRASH_BLOCK_PROBE_MS).toBe(10_000);
    expect(WEBGL_CRASH_BLOCK_WAIT_MS).toBe(150_000);
    expect(WEBGL_CRASH_BLOCK_WAIT_MS).toBeGreaterThan(2 * 60_000);
  });

  it('the block lifts on the 4th quiet try: the screen goes, the boot goes on with WebGL 2, recovered at 40 s', async () => {
    // Boot's probe = attempt 1; quiet tries 2..4; the 4th quiet try (attempt 5) works.
    const b = fakeBrowser({ status: CHROMIUM_BLOCKED, liftAfter: 4 });
    const g = gate(b);
    await vi.advanceTimersByTimeAsync(0);
    expect(g.shows).toEqual([{ ids: ['webgl2'], waiting: true }]);
    await vi.advanceTimersByTimeAsync(39_999);
    expect(g.done()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await g.p;
    expect(g.waits).toEqual([{ recovered: true, waitedMs: 40_000 }]);
    expect(g.done()!.webgl2).toBe(true);
    // Every context made (the working quiet try and the boot's re-probe) was released.
    expect(b.s.released).toBe(b.s.contexts);
    expect(b.s.contexts).toBe(2);
    expect(g.shows).toHaveLength(1);
  });

  it('a soft problem still asks after the block lifts (the boot probes again from the top)', async () => {
    const b = fakeBrowser({ status: CHROMIUM_BLOCKED, liftAfter: 1, finePointer: false });
    const g = gate(b);
    await vi.advanceTimersByTimeAsync(10_000);
    await g.p;
    expect(g.shows).toEqual([{ ids: ['webgl2', 'pointer'], waiting: true }, { ids: ['pointer'], waiting: false }]);
    expect(g.done()!.webgl2).toBe(true);
  });

  it('never lifts: 15 quiet tries, gives up at 150 s, the screen stays and the boot never goes on', async () => {
    const b = fakeBrowser({ status: CHROMIUM_BLOCKED, liftAfter: Infinity });
    const g = gate(b);
    await vi.advanceTimersByTimeAsync(WEBGL_CRASH_BLOCK_WAIT_MS);
    expect(g.waits).toEqual([{ recovered: false, waitedMs: 150_000 }]);
    const attempts = b.s.webgl2Attempts;
    expect(attempts).toBe(1 + 15);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(b.s.webgl2Attempts).toBe(attempts);
    expect(g.done()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('any other WebGL cause: no quiet tries at all (the screen waits for Reload, as before)', async () => {
    const b = fakeBrowser({ status: 'disabled by enterprise policy or commandline switch', liftAfter: Infinity });
    const g = gate(b);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(g.shows).toEqual([{ ids: ['webgl2'], waiting: false }]);
    expect(b.s.webgl2Attempts).toBe(1);
    expect(g.waits).toEqual([]);
    expect(g.done()).toBeNull();
  });

  it('only the crash block, and only when nothing else hard is wrong, is waited out', () => {
    const base: CapabilityEnv = { webgl2: false, websocket: true, deviceMemoryGb: 8, finePointer: true,
      webgl2Failure: { cause: 'context_lost_after_crash', status: CHROMIUM_BLOCKED } };
    expect(crashBlockWaitable(base, capabilityProblems(base))).toBe(true);
    const noWs = { ...base, websocket: false };
    expect(crashBlockWaitable(noWs, capabilityProblems(noWs))).toBe(false);
    for (const cause of ['blocklisted', 'gpu_process_unavailable', 'unknown', 'acceleration_disabled'] as const) {
      const e = { ...base, webgl2Failure: { cause, status: null } };
      expect(crashBlockWaitable(e, capabilityProblems(e))).toBe(false);
    }
  });

  it('waitForWebGl2: a probe that throws counts as a failed try', async () => {
    let n = 0;
    const p = waitForWebGl2(() => { n++; if (n < 3) throw new Error('lost'); return true; }, timers);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(p).resolves.toEqual({ recovered: true, waitedMs: 30_000 });
  });

  it('canCreateWebGl2 releases the context it made and makes nothing else', () => {
    const b = fakeBrowser({ status: CHROMIUM_BLOCKED, liftAfter: 0 });
    expect(canCreateWebGl2(() => b.win.document.createElement('canvas') as never)).toBe(true);
    expect(b.s).toEqual({ webgl2Attempts: 1, contexts: 1, released: 1 });
    const blocked = fakeBrowser({ status: CHROMIUM_BLOCKED, liftAfter: Infinity });
    expect(canCreateWebGl2(() => blocked.win.document.createElement('canvas') as never)).toBe(false);
    expect(blocked.s).toEqual({ webgl2Attempts: 1, contexts: 0, released: 0 });
  });
});

describe('UX.webgl-crash-wait-screen — the wait is carried across this tab\'s reloads', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_800_000_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  it('a first wait has the whole 150 s and no reloads; started is reported once, before the result', async () => {
    const store = new MemoryStorage();
    const g = gate(fakeBrowser({ status: CHROMIUM_BLOCKED, liftAfter: Infinity }), store);
    await vi.advanceTimersByTimeAsync(0);
    expect(g.started).toEqual([{ reloads: 0, budgetMs: 150_000 }]);
    expect(g.waits).toEqual([]);
    await vi.advanceTimersByTimeAsync(WEBGL_CRASH_BLOCK_WAIT_MS);
    expect(g.started).toHaveLength(1);
    expect(g.waits).toEqual([{ recovered: false, waitedMs: 150_000 }]);
    expect(g.ended).toEqual([{ reloads: 0, budgetMs: 150_000 }]);
  });

  it('a reload 18 s into the wait carries on: 140 s left (whole tries), reloads 1, then 2; gives up when the budget is spent', async () => {
    const store = new MemoryStorage();
    const first = gate(fakeBrowser({ status: CHROMIUM_BLOCKED, liftAfter: Infinity }), store);
    await vi.advanceTimersByTimeAsync(18_000);
    expect(first.started).toEqual([{ reloads: 0, budgetMs: 150_000 }]);
    // The page reloads: a new gate over the same tab's storage. (The old gates keep ticking here, which a
    // real reload would end; they touch only their own fake browsers.)
    const second = gate(fakeBrowser({ status: CHROMIUM_BLOCKED, liftAfter: Infinity }), store);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(second.started).toEqual([{ reloads: 1, budgetMs: 140_000 }]);
    const b3 = fakeBrowser({ status: CHROMIUM_BLOCKED, liftAfter: Infinity });
    const third = gate(b3, store);
    await vi.advanceTimersByTimeAsync(0);
    expect(third.started).toEqual([{ reloads: 2, budgetMs: 130_000 }]);
    await vi.advanceTimersByTimeAsync(129_999);
    expect(third.waits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(third.waits).toEqual([{ recovered: false, waitedMs: 130_000 }]);
    expect(third.ended).toEqual([{ reloads: 2, budgetMs: 130_000 }]);
    expect(b3.s.webgl2Attempts).toBe(1 + 13);
  });

  it('recovered forgets the wait (the next crash starts at 150 s); gave up keeps it until it is 150 s old', async () => {
    const store = new MemoryStorage();
    const g = gate(fakeBrowser({ status: CHROMIUM_BLOCKED, liftAfter: 2 }), store);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.getItem(CRASH_WAIT_STORAGE_KEY)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(15_000);
    await g.p;
    expect(g.waits).toEqual([{ recovered: true, waitedMs: 20_000 }]);
    expect(store.getItem(CRASH_WAIT_STORAGE_KEY)).toBeNull();

    const gaveUp = gate(fakeBrowser({ status: CHROMIUM_BLOCKED, liftAfter: Infinity }), store);
    await vi.advanceTimersByTimeAsync(WEBGL_CRASH_BLOCK_WAIT_MS);
    expect(gaveUp.waits).toEqual([{ recovered: false, waitedMs: 150_000 }]);
    // A reload after it gave up (the plate's Reload) is a new wait with its own 150 s.
    expect(beginCrashWaitEpisode(store, Date.now())).toEqual({ reloads: 0, budgetMs: 150_000 });
  });

  it('beginCrashWaitEpisode: junk, a clock that went backwards, a stale record and a store that throws all start a new wait', () => {
    const now = 1_800_000_000_000;
    const withRaw = (raw: string): CrashWaitStore => { const m = new MemoryStorage(); m.setItem(CRASH_WAIT_STORAGE_KEY, raw); return m; };
    const fresh = { reloads: 0, budgetMs: 150_000 };
    expect(beginCrashWaitEpisode(withRaw('not json'), now)).toEqual(fresh);
    expect(beginCrashWaitEpisode(withRaw('null'), now)).toEqual(fresh);
    expect(beginCrashWaitEpisode(withRaw(JSON.stringify({ firstSeenAt: 'x', reloads: 3 })), now)).toEqual(fresh);
    expect(beginCrashWaitEpisode(withRaw(JSON.stringify({ firstSeenAt: now + 5_000, reloads: 3 })), now)).toEqual(fresh);
    expect(beginCrashWaitEpisode(withRaw(JSON.stringify({ firstSeenAt: now - 150_000, reloads: 3 })), now)).toEqual(fresh);
    expect(beginCrashWaitEpisode(null, now)).toEqual(fresh);
    const throwing: CrashWaitStore = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); } };
    expect(beginCrashWaitEpisode(throwing, now)).toEqual(fresh);
    expect(() => endCrashWaitEpisode(throwing)).not.toThrow();
    // Carried: the rest of the 150 s in whole tries, never less than one try.
    expect(beginCrashWaitEpisode(withRaw(JSON.stringify({ firstSeenAt: now - 61_000, reloads: 3 })), now)).toEqual({ reloads: 4, budgetMs: 90_000 });
    expect(beginCrashWaitEpisode(withRaw(JSON.stringify({ firstSeenAt: now - 149_000, reloads: 0 })), now)).toEqual({ reloads: 1, budgetMs: 10_000 });
    // The start does not move on a reload.
    const m = withRaw(JSON.stringify({ firstSeenAt: now - 30_000, reloads: 1 }));
    beginCrashWaitEpisode(m, now);
    expect(JSON.parse(m.getItem(CRASH_WAIT_STORAGE_KEY)!)).toEqual({ firstSeenAt: now - 30_000, reloads: 2 });
  });

  it('the live line counts down to each try and to the end of the budget', () => {
    expect(crashWaitLiveLine(0, 150_000)).toBe('Trying again in 10 s. At most about 150 s left.');
    expect(crashWaitLiveLine(3_000, 150_000)).toBe('Trying again in 7 s. At most about 147 s left.');
    expect(crashWaitLiveLine(9_400, 150_000)).toBe('Trying again in 1 s. At most about 141 s left.');
    expect(crashWaitLiveLine(10_000, 150_000)).toBe('Trying again in 10 s. At most about 140 s left.');
    expect(crashWaitLiveLine(64_000, 90_000)).toBe('Trying again in 6 s. At most about 26 s left.');
    // The last try: the two numbers are the same, so it is said once.
    expect(crashWaitLiveLine(143_000, 150_000)).toBe('Trying again in 7 s.');
    expect(crashWaitLiveLine(-5, 150_000)).toBe('Trying again in 10 s. At most about 150 s left.');
  });
});

describe('UX.webgl-crash-wait-screen — the real screen', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let domWindow: any;
  const saved: Record<string, unknown> = {};
  const DOM_GLOBALS = ['window', 'document', 'HTMLElement', 'Node'] as const;
  beforeAll(async () => {
    domWindow = await loadDomWindow({ innerWidth: 1280, innerHeight: 720 });
    installDomGlobals(domWindow, DOM_GLOBALS, saved, 'functions');
  });
  afterAll(() => restoreDomGlobals(DOM_GLOBALS, saved));
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); domWindow.document.body.innerHTML = ''; });

  const platform = { os: 'windows', browser: 'chrome' } as const;
  const env: CapabilityEnv = { webgl2: false, websocket: true, deviceMemoryGb: 8, finePointer: true,
    webgl2Failure: { cause: 'context_lost_after_crash', status: CHROMIUM_BLOCKED }, platform };
  const text = (el: Element | null) => (el?.textContent ?? '');

  /** The real gate and the real screen over a fake browser. */
  function boot(b: ReturnType<typeof fakeBrowser>, reloads: number[] = []) {
    const doc = domWindow.document as Document;
    const tokens: string[] = [];
    let done = false;
    const p = runCapabilityGate({
      probe: () => probeCapabilities(b.win),
      probed: () => {},
      showing: () => {},
      show: (problems, wait) => showScreen(doc, problems, () => reloads.push(1), wait),
      canCreateWebGl2: () => browserCanCreateWebGl2(b.win.document),
      timers,
      store: new MemoryStorage(),
      wallNow: () => Date.now(),
      waitStarted: () => tokens.push('started'),
      waited: (r) => tokens.push(r.recovered ? 'recovered' : 'gave_up'),
    }).then(() => { done = true; });
    return { doc, p, tokens, done: () => done };
  }

  it('while the wait runs: the wait heading, no Reload or any button, and a line that changes with time', async () => {
    const g = boot(fakeBrowser({ status: CHROMIUM_BLOCKED, liftAfter: Infinity }));
    await vi.advanceTimersByTimeAsync(0);
    const screen = g.doc.getElementById('capability-screen')!;
    expect(text(screen.querySelector('.boot-notice-title'))).toBe(CRASH_WAIT_TITLE);
    expect(CRASH_WAIT_TITLE).toBe('Waiting for graphics to come back');
    expect(text(screen)).not.toContain(CAPABILITY_HARD_TITLE);
    expect(screen.querySelectorAll('button')).toHaveLength(0);
    expect(screen.dataset.state).toBe('waiting');
    expect(screen.getAttribute('role')).toBe('status');
    const body = [...screen.querySelectorAll('.capability-wait')].map(text);
    expect(body).toEqual([
      'After a graphics crash, Chrome turns graphics off for this site for up to two minutes.',
      'The game keeps trying and starts by itself when they come back. Reloading the page won\'t make it faster.',
    ]);
    expect(body).toEqual(crashBlockWaitText(platform));
    expect(text(screen)).not.toMatch(/press Reload|can't run|could not start WebGL/i);
    const live = screen.querySelector('.capability-wait-live')!;
    expect(text(live)).toBe('Trying again in 10 s. At most about 150 s left.');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(text(live)).toBe('Trying again in 7 s. At most about 147 s left.');
    await vi.advanceTimersByTimeAsync(8_000);
    expect(text(live)).toBe('Trying again in 9 s. At most about 139 s left.');
    expect(g.tokens).toEqual(['started']);
    expect(g.done()).toBe(false);
  });

  it('graphics come back: the plate closes by itself, the boot goes on, and the line stops ticking', async () => {
    const g = boot(fakeBrowser({ status: CHROMIUM_BLOCKED, liftAfter: 3 }));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(g.doc.getElementById('capability-screen')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await g.p;
    expect(g.done()).toBe(true);
    expect(g.doc.getElementById('capability-screen')).toBeNull();
    expect(g.tokens).toEqual(['started', 'recovered']);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gave up at 150 s: the failure plate, with the failure heading, a focused Reload that reloads, and no wait line', async () => {
    const reloads: number[] = [];
    const g = boot(fakeBrowser({ status: CHROMIUM_BLOCKED, liftAfter: Infinity }), reloads);
    await vi.advanceTimersByTimeAsync(WEBGL_CRASH_BLOCK_WAIT_MS - 1);
    expect(g.doc.querySelectorAll('#capability-screen button')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    const screens = g.doc.querySelectorAll('#capability-screen');
    expect(screens).toHaveLength(1);
    const screen = screens[0] as HTMLElement;
    expect(text(screen.querySelector('.boot-notice-title'))).toBe('This browser can\'t run the game');
    expect(screen.dataset.state).toBeUndefined();
    expect(screen.getAttribute('role')).toBe('alertdialog');
    expect(screen.querySelector('.capability-wait-live')).toBeNull();
    expect(text(screen.querySelector('.capability-webgl2'))).toBe(
      'This browser could not start WebGL 2, which the game needs to draw the world. '
      + 'After a graphics crash, Chrome turns graphics off for this site, usually for up to two minutes. '
      + 'They have not come back yet. Press Reload to try again. If it keeps happening, update your graphics driver.');
    expect(text(screen)).not.toContain('continue by itself');
    const buttons = [...screen.querySelectorAll('button')] as HTMLButtonElement[];
    expect(buttons.map(b => b.textContent)).toEqual(['Reload']);
    expect(g.doc.activeElement).toBe(buttons[0]);
    buttons[0].click();
    expect(reloads).toEqual([1]);
    expect(g.tokens).toEqual(['started', 'gave_up']);
    expect(g.done()).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gave up on a phone: the advice is the phone\'s; the wait names the browser', () => {
    expect(crashBlockGaveUpText({ os: 'android', browser: 'chrome' })).toBe(
      'This browser could not start WebGL 2, which the game needs to draw the world. '
      + 'After a graphics crash, Chrome turns graphics off for this site, usually for up to two minutes. '
      + 'They have not come back yet. Press Reload to try again. '
      + 'If it keeps happening, close the browser completely and open it again, or restart the phone or tablet.');
    expect(crashBlockWaitText({ os: 'windows', browser: 'edge' })[0]).toContain('Edge turns graphics off');
    expect(crashBlockWaitText({ os: 'other', browser: 'other' })[0]).toContain('the browser turns graphics off');
  });

  it('every other cause, through the real gate: the failure heading, its own text and Reload at once, no wait, nothing reported', async () => {
    const statuses = [
      'disabled by enterprise policy or commandline switch',
      'WebGL is currently disabled.',
      'Could not create a WebGL context, VENDOR = 0x8086, DEVICE = 0x0116, GL_VENDOR = Disabled',
      '',
    ];
    for (const status of statuses) {
      const reloads: number[] = [];
      const b = fakeBrowser({ status, liftAfter: Infinity });
      const g = boot(b, reloads);
      await vi.advanceTimersByTimeAsync(0);
      const screen = g.doc.getElementById('capability-screen')!;
      const failure = probeCapabilities(b.win).webgl2Failure!;
      expect(failure.cause).not.toBe('context_lost_after_crash');
      expect(text(screen.querySelector('.boot-notice-title'))).toBe('This browser can\'t run the game');
      expect(text(screen.querySelector('.capability-webgl2'))).toBe(webgl2HelpText(failure, platform));
      expect(screen.querySelector('.capability-wait-live')).toBeNull();
      const buttons = [...screen.querySelectorAll('button')] as HTMLButtonElement[];
      expect(buttons.map(x => x.textContent)).toEqual(['Reload']);
      buttons[0].click();
      expect(reloads).toEqual([1]);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(g.tokens).toEqual([]);
      expect(g.doc.querySelectorAll('#capability-screen button')).toHaveLength(1);
      g.doc.body.innerHTML = '';
    }
  });

  it('every hard cause shown directly keeps the failure heading and Reload: each WebGL cause (WebGL 1 only and policy-disabled among them), no WebSocket, no DecompressionStream', () => {
    const doc = domWindow.document as Document;
    const envs: CapabilityEnv[] = [
      ...WEBGL_FAILURE_CAUSES.map(cause => ({ ...env, webgl2Failure: { cause, status: null } })),
      { ...env, webgl2Failure: null },
      { ...env, webgl2: true, webgl2Failure: null, websocket: false },
      { ...env, webgl2: true, webgl2Failure: null, decompressionStream: false },
      // The crash block beside another hard problem is not waited out: the failure plate.
      { ...env, websocket: false },
    ];
    expect(WEBGL_FAILURE_CAUSES).toContain('webgl1_only');
    expect(WEBGL_FAILURE_CAUSES).toContain('disabled_by_policy');
    for (const e of envs) {
      void showScreen(doc, capabilityProblems(e), () => {});
      const screen = doc.getElementById('capability-screen')!;
      expect(text(screen.querySelector('.boot-notice-title'))).toBe('This browser can\'t run the game');
      expect([...screen.querySelectorAll('button')].map(x => x.textContent)).toEqual(['Reload']);
      expect(screen.querySelector('.capability-wait-live')).toBeNull();
      doc.body.innerHTML = '';
    }
  });

  it('the crash-block text outside a wait is unchanged', () => {
    expect(webgl2HelpText(env.webgl2Failure!, platform)).toBe(
      'This browser could not start WebGL 2, which the game needs to draw the world. '
      + 'After a graphics crash, Chrome turns graphics off for this site for up to two minutes. '
      + 'The game will continue by itself when they come back. If it doesn\'t, press Reload. '
      + 'If it keeps happening, update your graphics driver.');
  });

  it('a soft problem beside the block: the wait plate alone while waiting, then the soft prompt asks', async () => {
    const g = boot(fakeBrowser({ status: CHROMIUM_BLOCKED, liftAfter: 1, finePointer: false }));
    await vi.advanceTimersByTimeAsync(0);
    const waiting = g.doc.getElementById('capability-screen')!;
    expect(text(waiting.querySelector('.boot-notice-title'))).toBe(CRASH_WAIT_TITLE);
    expect(waiting.querySelector('.capability-pointer')).toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    const prompt = g.doc.querySelectorAll('#capability-screen');
    expect(prompt).toHaveLength(1);
    expect(text(prompt[0].querySelector('.boot-notice-title'))).toBe('Before you continue');
    expect(prompt[0].querySelector('.capability-pointer')).not.toBeNull();
    (prompt[0].querySelector('.capability-continue') as HTMLButtonElement).click();
    await g.p;
    expect(g.done()).toBe(true);
  });
});

describe('BUG.webgl-crash-block-wait — webgl_wait telemetry', () => {
  it('started (no heldMs) / recovered / gave_up with heldMs, each with the tab\'s reload count, kept by the bridge', () => {
    const sent: PreworldEvent[] = [];
    const r = new PreworldReporter({
      endpoint: 'https://bridge.example/client-preworld', build: 'abc1234', era: () => 'eor', server: () => null,
      screen: () => 'boot', now: () => 1000, trace: 'feedc0de12345678',
      send: (_url, raw) => sent.push(JSON.parse(raw) as PreworldEvent),
    });
    r.bootStage('capability_prompt');
    r.webglWait('started', 0, 2);
    r.webglWait('recovered', 40_000.4, 2);
    r.webglWait('gave_up', 150_000);
    expect(PREWORLD_OUTCOMES).toContain('webgl_wait');
    expect(sent[0]).toMatchObject({ outcome: 'webgl_wait', token: 'started', count: 2, stage: 'capability_prompt' });
    expect(sent[0]).not.toHaveProperty('heldMs');
    expect(sent[1]).toMatchObject({ outcome: 'webgl_wait', token: 'recovered', heldMs: 40_000, count: 2, stage: 'capability_prompt' });
    // The bridge's sanitizer (unchanged: a token is any identifier, count any whole number to 1000) keeps all three.
    const started = sanitizeClientPreworld(sent[0])!;
    expect(started).toMatchObject({ outcome: 'webgl_wait', token: 'started', count: 2 });
    expect(started).not.toHaveProperty('heldMs');
    expect(sanitizeClientPreworld(sent[1])).toMatchObject({ outcome: 'webgl_wait', token: 'recovered', heldMs: 40_000, count: 2 });
    expect(sanitizeClientPreworld(sent[2])).toMatchObject({ outcome: 'webgl_wait', token: 'gave_up', heldMs: 150_000, count: 0 });
  });
});
