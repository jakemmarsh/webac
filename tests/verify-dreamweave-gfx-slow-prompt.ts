/**
 * DreamWeave graphics tiers: the once-only slow prompt (runSlowPrompt), its driver (createSlowPromptDriver:
 * the world-time accumulator, the forced path and the one-time chat line) and the TipsHost notice it shows.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { loadTipsState } from '../packages/renderer/src/dreamweave/tips/store.js';
import { loadTierMeta, saveTierMeta, type TierMeta } from '../packages/renderer/src/dreamweave/gfx/tierMeta.js';
import { DOWN_MS } from '../packages/renderer/src/scene/DynamicResolution.js';
import { SLOW_CHECK } from '../packages/renderer/src/dreamweave/gfx/slowCheck.js';
import type { GfxPreset } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import {
  SLOW_PROMPT_COPY, createSlowPromptDriver, recommendBelow, runSlowPrompt, tierChatLine,
} from '../packages/renderer/src/dreamweave/gfx/slowPrompt.js';
import { ANCHOR_SELECTORS } from '../packages/renderer/src/dreamweave/tips/catalog.js';
import { WORLD_ENTRY_DELAY_MS } from '../packages/renderer/src/dreamweave/tips/engine.js';
import { TIPS_ROOT_ID } from '../packages/renderer/src/dreamweave/tips/view.js';
import { configureTips, notify, resetTipsHost, showTipsNotice, type TipsHost } from '../packages/renderer/src/dreamweave/tips/index.js';

afterEach(() => resetTipsHost());

class MemStorage implements Storage {
  private m = new Map<string, string>();
  get length(): number { return this.m.size; }
  clear(): void { this.m.clear(); }
  getItem(k: string): string | null { return this.m.get(k) ?? null; }
  key(i: number): string | null { return [...this.m.keys()][i] ?? null; }
  removeItem(k: string): void { this.m.delete(k); }
  setItem(k: string, v: string): void { this.m.set(k, v); }
}

const BODY = 'The game is running slowly on this computer. Choosing a lower setting here should make it smoother.';

describe('copy and recommendation', () => {
  it('uses the owner-approved wording verbatim', () => {
    expect(SLOW_PROMPT_COPY.title).toBe('Graphics');
    expect(SLOW_PROMPT_COPY.body).toBe(BODY);
    expect(tierChatLine('low')).toBe('Graphics set to Low for this computer. You can change it in Options, under Graphics Options.');
    expect(tierChatLine('classic')).toBe('Graphics set to Classic for this computer. You can change it in Options, under Graphics Options.');
    expect(tierChatLine('high')).toBe('Graphics set to High for this computer. You can change it in Options, under Graphics Options.');
  });
  it('recommends one tier below, never below classic', () => {
    expect(recommendBelow('high')).toBe('medium');
    expect(recommendBelow('medium')).toBe('low');
    expect(recommendBelow('low')).toBe('classic');
    expect(recommendBelow('classic')).toBe('classic');
  });
});

describe('runSlowPrompt', () => {
  function fixture(o: { current?: GfxPreset; forced?: boolean } = {}) {
    const storage = new MemStorage();
    const calls: string[] = [];
    let notice: Parameters<typeof showTipsNotice>[0] | null = null;
    let recommend: GfxPreset | null = null;
    runSlowPrompt({
      openConfigPage: (persistTab) => calls.push(persistTab ? 'open' : 'open-nopersist'),
      scrollGraphicsIntoView: () => calls.push('scroll'),
      setRecommend: (t) => { recommend = t; calls.push('recommend'); },
      showNotice: (n) => { notice = n; calls.push('notice'); return true; },
      current: o.current ?? 'medium', storage: () => storage, forced: o.forced ?? false,
    });
    return { storage, calls, notice: () => notice!, recommend: () => recommend };
  }
  it('recommends one tier lower, opens the Config page, scrolls and shows the verbatim notice on the tier buttons', () => {
    const f = fixture({ current: 'medium' });
    expect(f.calls).toEqual(['recommend', 'open', 'scroll', 'notice']);
    expect(f.recommend()).toBe('low');
    expect(f.notice().title).toBe('Graphics');
    expect(f.notice().body).toBe(BODY);
    expect(f.notice().anchor).toBe('gfxTiers');
    expect(ANCHOR_SELECTORS.gfxTiers).toBe('[data-dw-gfx-tiers]');
  });
  it('marks the prompt shown only once the notice actually renders', () => {
    const f = fixture();
    expect(loadTierMeta(() => f.storage).slowPromptShown).toBe(false);
    f.notice().onShown();
    expect(loadTierMeta(() => f.storage).slowPromptShown).toBe(true);
  });
  it('a forced run opens Config without persisting the Options tab; a normal run persists it', () => {
    expect(fixture({ forced: true }).calls).toContain('open-nopersist');
    expect(fixture({ forced: false }).calls).toContain('open');
  });
  it('a forced run writes nothing', () => {
    const f = fixture({ forced: true });
    f.notice().onShown();
    expect(f.storage.length).toBe(0);
    expect(loadTierMeta(() => f.storage).slowPromptShown).toBe(false);
  });
  it('keeps the other meta fields when it sets the flag', () => {
    const storage = new MemStorage();
    const m: TierMeta = { v: 1, detectedTier: 'low', detectedAt: 5, slowPromptShown: false, pendingChatNotice: 'low' };
    saveTierMeta(() => storage, m);
    let n: Parameters<typeof showTipsNotice>[0] | null = null;
    runSlowPrompt({ openConfigPage() {}, scrollGraphicsIntoView() {}, setRecommend() {}, showNotice: (x) => { n = x; return true; }, current: 'low', storage: () => storage, forced: false });
    n!.onShown();
    expect(loadTierMeta(() => storage)).toEqual({ ...m, slowPromptShown: true });
  });
});

describe('createSlowPromptDriver', () => {
  function driver(o: { armed?: boolean; forced?: boolean; slow?: boolean; storage?: MemStorage; runResult?: () => boolean; clear?: () => boolean; chosen?: () => GfxPreset } = {}) {
    const storage = o.storage ?? new MemStorage();
    const runs: boolean[] = [];
    const counts = { handOvers: 0 };
    const chat: string[] = [];
    const d = createSlowPromptDriver({
      armed: o.armed ?? true, forced: o.forced ?? false,
      sample: () => ({ windowMedianMs: o.slow === false ? 1 : DOWN_MS + 10, ratioAtFloor: true, activePreset: 'low' }),
      clear: o.clear ?? (() => true),
      chosen: o.chosen ?? (() => 'low'),
      start: (forced) => { runs.push(forced); return () => { counts.handOvers++; return o.runResult?.() ?? true; }; },
      postChat: (t) => chat.push(t),
      storage: () => storage,
    });
    return { d, runs, chat, storage, counts };
  }
  /** One-second frames. */
  const frames = (d: ReturnType<typeof driver>['d'], n: number, eligible = true): void => { for (let i = 0; i < n; i++) d.onFrame(1000, eligible); };

  it('fires the prompt once after settle + sustain of slow drawn-world time', () => {
    const f = driver();
    frames(f.d, SLOW_CHECK.settleMs / 1000);
    expect(f.runs).toEqual([]);
    frames(f.d, SLOW_CHECK.sustainMs / 1000 + 2);
    expect(f.runs).toEqual([false]);
    frames(f.d, 100);
    expect(f.runs).toEqual([false]);
  });
  it('counts only eligible frames toward world time', () => {
    const f = driver();
    frames(f.d, 500, false);
    expect(f.d.worldMs).toBe(0);
    frames(f.d, 3);
    expect(f.d.worldMs).toBe(3000);
    expect(f.runs).toEqual([]);
  });
  it('a frame gap is clamped, so a hidden tab does not count as drawn time', () => {
    const f = driver();
    f.d.onFrame(10 * 60_000, true);
    expect(f.d.worldMs).toBeLessThanOrEqual(1000);
  });
  it('frameAt turns clock readings into frame deltas and ignores the time between ineligible frames', () => {
    const f = driver();
    f.d.frameAt(0, true);
    f.d.frameAt(16, true);
    f.d.frameAt(32, true);
    expect(f.d.worldMs).toBe(32 - 0);
    f.d.frameAt(10_000, false);
    f.d.frameAt(10_016, true);
    expect(f.d.worldMs).toBe(32 + 16);
  });
  it('never fires when not armed', () => {
    const f = driver({ armed: false });
    frames(f.d, 400);
    expect(f.runs).toEqual([]);
  });
  it('does not fire when the machine is not slow', () => {
    const f = driver({ slow: false });
    frames(f.d, 400);
    expect(f.runs).toEqual([]);
  });
  it('forced: runs on the first eligible frame, once, even when not armed, and writes nothing', () => {
    const f = driver({ forced: true, armed: false });
    frames(f.d, 5, false);
    expect(f.runs).toEqual([]);
    frames(f.d, 5);
    expect(f.runs).toEqual([true]);
    expect(f.storage.length).toBe(0);
  });
  it('a failed hand-over is retried at most once per second of world time and 5 times, with the side effects done once', () => {
    const f = driver({ runResult: () => false });
    frames(f.d, SLOW_CHECK.settleMs / 1000 + SLOW_CHECK.sustainMs / 1000 + 2);
    expect(f.runs).toEqual([false]);
    expect(f.counts.handOvers).toBeGreaterThanOrEqual(1);
    frames(f.d, 100);
    expect(f.runs).toEqual([false]);
    expect(f.counts.handOvers).toBe(5);
    frames(f.d, 100, false);
    expect(f.counts.handOvers).toBe(5);
  });
  it('retries no faster than every 1000 ms of world time', () => {
    const f = driver({ forced: true, runResult: () => false });
    for (let i = 0; i < 10; i++) f.d.onFrame(100, true);
    expect(f.counts.handOvers).toBe(1);
    for (let i = 0; i < 10; i++) f.d.onFrame(100, true);
    expect(f.counts.handOvers).toBe(2);
  });
  it('stops retrying once the hand-over succeeds', () => {
    let ok = false;
    const f = driver({ forced: true, runResult: () => ok });
    frames(f.d, 2);
    ok = true;
    frames(f.d, 2);
    const n = f.counts.handOvers;
    frames(f.d, 20);
    expect(f.counts.handOvers).toBe(n);
    expect(f.runs).toEqual([true]);
  });
  it('a fired trigger waits while clear() is false, then starts exactly once', () => {
    let clear = false;
    const f = driver({ clear: () => clear });
    frames(f.d, SLOW_CHECK.settleMs / 1000 + SLOW_CHECK.sustainMs / 1000 + 2);
    frames(f.d, 30);
    expect(f.runs).toEqual([]);
    clear = true;
    frames(f.d, 1);
    expect(f.runs).toEqual([false]);
    frames(f.d, 50);
    expect(f.runs).toEqual([false]);
  });
  it('the forced path waits for clear() too', () => {
    let clear = false;
    const f = driver({ forced: true, armed: false, clear: () => clear });
    frames(f.d, 20);
    expect(f.runs).toEqual([]);
    clear = true;
    frames(f.d, 3);
    expect(f.runs).toEqual([true]);
  });
  it('a player who switched to Classic mid-session gets no prompt, and the trigger is not consumed', () => {
    let chosen: GfxPreset = 'classic';
    const f = driver({ chosen: () => chosen });
    frames(f.d, SLOW_CHECK.settleMs / 1000 + SLOW_CHECK.sustainMs / 1000 + 2);
    frames(f.d, 20);
    expect(f.runs).toEqual([]);
    chosen = 'medium';
    frames(f.d, 1);
    expect(f.runs).toEqual([false]);
  });
  it('posts the detection chat line once on world entry, then clears the pending flag', () => {
    const storage = new MemStorage();
    saveTierMeta(() => storage, { v: 1, detectedTier: 'medium', detectedAt: 1, slowPromptShown: false, pendingChatNotice: 'medium' });
    const f = driver({ storage });
    f.d.onWorldEntered();
    expect(f.chat).toEqual(['Graphics set to Medium for this computer. You can change it in Options, under Graphics Options.']);
    expect(loadTierMeta(() => storage).pendingChatNotice).toBeNull();
    expect(loadTierMeta(() => storage).detectedTier).toBe('medium');
    f.d.onWorldEntered();
    expect(f.chat).toHaveLength(1);
  });
  it('posts nothing when no notice is pending', () => {
    const f = driver();
    f.d.onWorldEntered();
    expect(f.chat).toEqual([]);
  });
});

// -- the TipsHost notice ------------------------------------------------------------------------------------

async function hostFixture(o: { targetMode?: () => boolean; storage?: MemStorage } = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1000, innerHeight: 700 });
  const doc = win.document as Document;
  let now = 0;
  const intervals = new Map<number, () => void>();
  let n = 0;
  const host: TipsHost = configureTips({
    doc, storage: () => o.storage ?? new MemStorage(), now: () => now,
    timers: {
      setInterval: (cb) => { intervals.set(++n, cb); return n; }, clearInterval: (h) => { intervals.delete(h); },
      raf: () => 0, caf: () => {},
    },
    targetModeActive: o.targetMode,
  });
  const anchor = doc.createElement('div');
  anchor.setAttribute('data-dw-gfx-tiers', '');
  anchor.getBoundingClientRect = () => ({ left: 100, top: 100, width: 200, height: 30, right: 300, bottom: 130, x: 100, y: 100, toJSON: () => ({}) }) as DOMRect;
  doc.body.appendChild(anchor);
  const card = (): HTMLElement | null => doc.querySelector(`#${TIPS_ROOT_ID} .dwtip-card`);
  return { host, doc, card, setNow: (t: number) => { now = t; }, tick: () => { for (const f of [...intervals.values()]) f(); }, intervals };
}
const notice = (onShown: () => void) => ({ title: 'Graphics', body: BODY, anchor: 'gfxTiers' as const, onShown });

describe('TipsHost notice', () => {
  it('waits behind a showing catalog tip, then renders once after it is dismissed', async () => {
    const f = await hostFixture();
    f.host.notify({ type: 'worldEntered' });
    f.setNow(WORLD_ENTRY_DELAY_MS);
    f.host.pump();
    expect(f.card()!.textContent).toContain('Moving');
    let shown = 0;
    f.host.showNotice(notice(() => { shown++; }));
    expect(f.card()!.textContent).toContain('Moving');
    expect(shown).toBe(0);
    f.host.dismiss();
    expect(f.card()!.textContent).toContain('Graphics');
    expect(f.card()!.textContent).toContain(BODY);
    expect(shown).toBe(1);
    f.host.pump();
    f.tick();
    expect(shown).toBe(1);
  });
  it('shows with tips disabled and without the disable checkbox, and Got it removes it', async () => {
    const f = await hostFixture();
    f.host.engine.setDisabled(true, 0);
    let shown = 0;
    f.host.showNotice(notice(() => { shown++; }));
    expect(shown).toBe(1);
    expect(f.card()!.textContent).toContain('Graphics');
    expect(f.card()!.querySelector('input[type="checkbox"]')).toBeNull();
    expect(f.card()!.textContent).toContain('Got it');
    (f.card()!.querySelector('button') as HTMLButtonElement).click();
    expect(f.card()).toBeNull();
    f.host.pump();
    expect(f.card()).toBeNull();
  });
  it('catalog tips keep their disable checkbox', async () => {
    const f = await hostFixture();
    f.host.notify({ type: 'worldEntered' });
    f.setNow(WORLD_ENTRY_DELAY_MS);
    f.host.pump();
    expect(f.card()!.querySelector('input[type="checkbox"]')).not.toBeNull();
  });
  it('waits while target mode is armed', async () => {
    let target = true;
    const f = await hostFixture({ targetMode: () => target });
    let shown = 0;
    f.host.showNotice(notice(() => { shown++; }));
    expect(shown).toBe(0);
    target = false;
    f.tick();
    expect(shown).toBe(1);
  });
  it('waits while a dialog plate is up, and is not blocked by a panel that is not a plate', async () => {
    const f = await hostFixture();
    const panel = f.doc.createElement('div');
    panel.className = 'options-panel';
    panel.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 400, right: 300, bottom: 400, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    f.doc.body.appendChild(panel);
    const plate = f.doc.createElement('div');
    plate.className = 'ac-dialog-plate';
    plate.getBoundingClientRect = panel.getBoundingClientRect;
    f.doc.body.appendChild(plate);
    let shown = 0;
    f.host.showNotice(notice(() => { shown++; }));
    expect(shown).toBe(0);
    plate.remove();
    f.tick();
    expect(shown).toBe(1);
  });
  it('waits for its anchor to be on screen', async () => {
    const f = await hostFixture();
    f.doc.querySelector('[data-dw-gfx-tiers]')!.remove();
    let shown = 0;
    f.host.showNotice(notice(() => { shown++; }));
    expect(shown).toBe(0);
    expect(f.intervals.size).toBe(1);
  });
  it('the module-level showTipsNotice reaches the configured host', async () => {
    const f = await hostFixture();
    let shown = 0;
    showTipsNotice(notice(() => { shown++; }));
    expect(shown).toBe(1);
    expect(f.card()!.textContent).toContain('Graphics');
  });
});

describe('TipsHost notice: queueing, lifetime and the engine', () => {
  it('stays queued past 30 s behind a showing tip and renders once when it is dismissed', async () => {
    const f = await hostFixture();
    f.host.notify({ type: 'worldEntered' });
    f.setNow(WORLD_ENTRY_DELAY_MS);
    f.host.pump();
    let shown = 0;
    f.host.showNotice(notice(() => { shown++; }));
    f.setNow(WORLD_ENTRY_DELAY_MS + 31_000);
    f.tick();
    expect(shown).toBe(0);
    expect(f.card()!.textContent).toContain('Moving');
    f.host.dismiss();
    expect(shown).toBe(1);
    expect(f.card()!.textContent).toContain('Graphics');
    f.tick();
    expect(shown).toBe(1);
  });
  it('dismissing the notice leaves the tip engine state unchanged', async () => {
    const storage = new MemStorage();
    const f = await hostFixture({ storage });
    f.host.notify({ type: 'worldEntered' });
    const before = { saved: loadTipsState(() => storage), snap: f.host.engine.snapshot(), queued: f.host.engine.queuedIds(), disabled: f.host.engine.isDisabled };
    f.host.showNotice(notice(() => {}));
    expect(f.card()!.textContent).toContain('Graphics');
    f.host.dismiss();
    expect(f.card()).toBeNull();
    expect({ saved: loadTipsState(() => storage), snap: f.host.engine.snapshot(), queued: f.host.engine.queuedIds(), disabled: f.host.engine.isDisabled }).toEqual(before);
    expect(f.host.engine.isSeen('welcome')).toBe(false);
  });
  it('a worldEntered while the notice shows does not disturb it, and Moving renders after the notice is dismissed', async () => {
    const f = await hostFixture();
    f.host.showNotice(notice(() => {}));
    expect(f.card()!.textContent).toContain('Graphics');
    f.host.notify({ type: 'worldEntered' });
    f.setNow(WORLD_ENTRY_DELAY_MS + 1);
    f.host.pump();
    expect(f.card()!.textContent).toContain('Graphics');
    f.host.dismiss();
    expect(f.card()!.textContent).toContain('Moving');
  });
  it('setDisabled and resetSeen do not remove a showing notice', async () => {
    const f = await hostFixture();
    f.host.showNotice(notice(() => {}));
    f.host.setDisabled(true);
    expect(f.card()!.textContent).toContain('Graphics');
    f.host.resetSeen();
    expect(f.card()!.textContent).toContain('Graphics');
  });
  it('a worldLeft while the notice is queued drops it without calling onShown', async () => {
    const f = await hostFixture();
    f.host.notify({ type: 'worldEntered' });
    f.setNow(WORLD_ENTRY_DELAY_MS);
    f.host.pump();
    let shown = 0;
    f.host.showNotice(notice(() => { shown++; }));
    f.host.notify({ type: 'worldLeft' });
    f.setNow(WORLD_ENTRY_DELAY_MS + 60_000);
    f.host.pump();
    f.tick();
    expect(shown).toBe(0);
    expect(f.card()).toBeNull();
    expect(f.intervals.size).toBe(0);
  });
});

describe('showNotice idempotence', () => {
  it('a pump that throws once, then a second showNotice, renders one card and fires onShown once', async () => {
    const f = await hostFixture();
    let shown = 0;
    const real = f.host.pump.bind(f.host);
    let throwOnce = true;
    f.host.pump = () => { if (throwOnce) { throwOnce = false; throw new Error('boom'); } real(); };
    expect(() => f.host.showNotice(notice(() => { shown++; }))).toThrow('boom');
    f.host.showNotice(notice(() => { shown++; }));
    f.host.pump();
    f.tick();
    expect(shown).toBe(1);
    expect(f.doc.querySelectorAll(`#${TIPS_ROOT_ID} .dwtip-card`)).toHaveLength(1);
    f.host.dismiss();
    expect(f.card()).toBeNull();
    expect(shown).toBe(1);
  });
  it('a view.show that throws once keeps the notice queued and polled; a later pump renders one card and fires onShown once', async () => {
    const f = await hostFixture();
    const doc = f.doc;
    const real = doc.createElement.bind(doc);
    let throwOnce = true;
    doc.createElement = ((tag: string, o?: ElementCreationOptions) => {
      if (throwOnce && tag === 'h2') { throwOnce = false; throw new Error('boom'); }
      return real(tag, o);
    }) as typeof doc.createElement;
    let shown = 0;
    expect(() => f.host.showNotice(notice(() => { shown++; }))).toThrow('boom');
    expect(shown).toBe(0);
    expect(f.card()).toBeNull();
    expect(f.intervals.size).toBe(1);
    f.tick();
    expect(shown).toBe(1);
    expect(f.doc.querySelectorAll(`#${TIPS_ROOT_ID} .dwtip-card`)).toHaveLength(1);
    f.tick();
    expect(shown).toBe(1);
    f.host.dismiss();
    expect(f.card()).toBeNull();
  });
  it('showTipsNotice returns true once the notice is queued even if pump threw', async () => {
    const f = await hostFixture();
    f.host.pump = () => { throw new Error('boom'); };
    let shown = 0;
    expect(showTipsNotice(notice(() => { shown++; }))).toBe(true);
    expect(shown).toBe(0);
  });
});

describe('showTipsNotice without a host', () => {
  it('returns false when no host can be built (no document)', () => {
    resetTipsHost();
    expect(showTipsNotice(notice(() => {}))).toBe(false);
  });
  it('builds the host lazily through the notify path when there is a document', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1000, innerHeight: 700 });
    const g = globalThis as unknown as Record<string, unknown>;
    const saved = { document: g.document, window: g.window, localStorage: g.localStorage };
    g.document = win.document; g.window = win; g.localStorage = new MemStorage();
    try {
      resetTipsHost();
      const anchor = win.document.createElement('div');
      anchor.setAttribute('data-dw-gfx-tiers', '');
      anchor.getBoundingClientRect = () => ({ left: 100, top: 100, width: 200, height: 30, right: 300, bottom: 130, x: 100, y: 100, toJSON: () => ({}) });
      win.document.body.appendChild(anchor);
      let shown = 0;
      expect(showTipsNotice(notice(() => { shown++; }))).toBe(true);
      expect(shown).toBe(1);
      expect(win.document.querySelector(`#${TIPS_ROOT_ID} .dwtip-card`).textContent).toContain('Graphics');
      notify({ type: 'worldLeft' });
    } finally {
      resetTipsHost();
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete g[k]; else g[k] = v; }
    }
  });
});
