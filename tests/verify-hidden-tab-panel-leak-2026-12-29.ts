/**
 * BUG.hidden-tab-panel-leak (every era: shared UI) — a hidden tab runs no
 * requestAnimationFrame, and each panel rebuild queued a callback holding the
 * whole panel, plus (for a scrolled list) a browser scroll event holding the
 * list. Live 2026-12-29, 200 inventory rebuilds in a hidden Chromium tab:
 * 96,069 nodes before, 1,743 after.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { nextFrameOwners, onNextFrame } from '../packages/renderer/src/ui/NextFrame.js';
import { applyScroll, captureScroll, putScrollTop, restoreScroll, scrollTopOf, unrestoredScroll } from '../packages/renderer/src/ui/ScrollKeep.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const win: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
const el = (): HTMLElement => win.document.createElement('div');

let queued: Array<() => void>;
const frame = (): void => { const q = queued; queued = []; for (const f of q) f(); };
const setHidden = (hidden: boolean): void => {
  Object.defineProperty(win.document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
};

beforeEach(() => {
  queued = [];
  vi.stubGlobal('requestAnimationFrame', (f: () => void) => queued.push(f));
  vi.stubGlobal('Event', win.Event);
});
afterEach(() => { frame(); setHidden(false); vi.unstubAllGlobals(); });

describe('BUG.hidden-tab-panel-leak — one-shot frame work', () => {
  it('queues one browser callback however many panels wait, and runs each job once', () => {
    const ran: number[] = [];
    const panels = Array.from({ length: 200 }, el);
    panels.forEach((p, i) => { onNextFrame(p, () => ran.push(i)); });
    onNextFrame(panels[0], () => ran.push(1000));
    expect(queued).toHaveLength(1);
    expect(nextFrameOwners()).toBe(200);
    frame();
    expect(ran).toHaveLength(201);
    expect(ran.slice(0, 2)).toEqual([0, 1000]);
    expect(nextFrameOwners()).toBe(0);
    frame();
    expect(ran).toHaveLength(201);
  });

  it('work asked for during a frame waits for the next one', () => {
    const p = el();
    const ran: string[] = [];
    onNextFrame(p, () => { ran.push('a'); onNextFrame(p, () => ran.push('b')); });
    frame();
    expect(ran).toEqual(['a']);
    frame();
    expect(ran).toEqual(['a', 'b']);
  });

  it('a failing job does not stop the others', () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const a = el(), b = el();
      const ran = vi.fn();
      onNextFrame(a, () => { throw new Error('boom'); });
      onNextFrame(b, ran);
      frame();
      expect(ran).toHaveBeenCalledOnce();
      expect(() => vi.runAllTimers()).toThrow('boom');
    } finally { vi.useRealTimers(); }
  });
});

describe('BUG.hidden-tab-panel-leak — a rebuilt list\'s scroll in a hidden tab', () => {
  const list = (): { root: HTMLElement; view: HTMLElement } => {
    const root = el(), view = el();
    view.dataset.scrollKey = 'grid';
    root.appendChild(view);
    return { root, view };
  };

  it('does not touch scrollTop while hidden, carries the offset through rebuilds, and applies it when shown', () => {
    let cur = list();
    cur.view.scrollTop = 40;
    setHidden(true);
    for (let i = 0; i < 5; i++) {
      const kept = captureScroll(cur.root);
      cur = list();
      expect(restoreScroll(cur.root, kept)).toBe(1);
      expect(cur.view.scrollTop).toBe(0);
      expect(scrollTopOf(cur.view)).toBe(40);
      expect(unrestoredScroll(cur.root, kept)).toEqual([]);
    }
    const heard = vi.fn();
    cur.view.addEventListener('scroll', heard);
    setHidden(false);
    frame();
    expect(cur.view.scrollTop).toBe(40);
    expect(scrollTopOf(cur.view)).toBe(40);
    expect(heard).toHaveBeenCalled(); // the DAT scrollbar thumb follows
  });

  it('the last offset asked for wins, and 0 counts', () => {
    const v = el();
    v.scrollTop = 30;
    setHidden(true);
    putScrollTop(v, 10);
    putScrollTop(v, 0);
    expect(scrollTopOf(v)).toBe(0);
    setHidden(false);
    frame();
    expect(v.scrollTop).toBe(0);
  });

  it('a drawn tab scrolls at once, as before, and drops anything owed', () => {
    const v = el();
    setHidden(true);
    putScrollTop(v, 10);
    setHidden(false);
    applyScroll(v, 25);
    expect(v.scrollTop).toBe(25);
    frame();
    expect(v.scrollTop).toBe(25);
  });
});
