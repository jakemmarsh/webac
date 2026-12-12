/**
 * PERF.frame-loop-layout-reads — the frame loop read the canvas rect with
 * getBoundingClientRect twice a frame (the mouse-over find, the target
 * indicator), a forced layout each time. scene/CanvasViewportRect.ts keeps
 * one rect and reads it again only after a resize, a scroll, a canvas box
 * change (ResizeObserver) or a device-pixel-ratio change; the indicator
 * writes its styles only when they change.
 */
import { describe, it, expect } from 'vitest';
import { CanvasViewportRect, type ViewportRectWindow } from '../packages/renderer/src/scene/CanvasViewportRect.js';
import { VividTargetIndicatorView, type RgbaImage } from '../packages/renderer/src/ui/VividTargetIndicator.js';
import { loadDomWindow } from './_harness/dom.js';

/** A canvas whose layout box the test moves, counting the layout reads. */
function layoutCanvas<T extends object>(el: T) {
  const box = { left: 0, top: 0, width: 800, height: 600 };
  let reads = 0;
  (el as { getBoundingClientRect?: unknown }).getBoundingClientRect = () => { reads++; return { ...box }; };
  return { el: el as T & Pick<Element, 'getBoundingClientRect'>, box, reads: () => reads };
}

/** One frame of the loop: the hover find and the indicator each ask for the rect. */
function frame(v: CanvasViewportRect) {
  v.get();
  return v.get();
}

describe('CanvasViewportRect in a real DOM window (happy-dom events)', async () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 800, innerHeight: 600 });

  function mount() {
    const scroller = win.document.createElement('div');
    const canvas = layoutCanvas(win.document.createElement('canvas'));
    scroller.appendChild(canvas.el);
    win.document.body.appendChild(scroller);
    return { ...canvas, scroller, viewport: new CanvasViewportRect(canvas.el, win) };
  }

  it('frames with nothing changed read layout once', () => {
    const { viewport, reads } = mount();
    for (let i = 0; i < 600; i++) frame(viewport);
    expect(reads()).toBe(1);
    expect(viewport.get()).toEqual({ left: 0, top: 0, width: 800, height: 600 });
  });

  it('a window resize is picked up on the next frame', () => {
    const { viewport, box, reads } = mount();
    frame(viewport);
    box.width = 1024; box.height = 700;
    win.dispatchEvent(new win.Event('resize'));
    expect(frame(viewport)).toEqual({ left: 0, top: 0, width: 1024, height: 700 });
    expect(reads()).toBe(2);
    frame(viewport);
    expect(reads()).toBe(2);
  });

  it('a page scroll is picked up on the next frame', () => {
    const { viewport, box, reads } = mount();
    frame(viewport);
    box.top = -40;
    win.document.dispatchEvent(new win.Event('scroll'));
    expect(frame(viewport).top).toBe(-40);
    expect(reads()).toBe(2);
  });

  it('a scroll of an element around the canvas (scroll does not bubble) is picked up too', () => {
    const { viewport, box, scroller, reads } = mount();
    frame(viewport);
    box.left = -15;
    scroller.dispatchEvent(new win.Event('scroll', { bubbles: false }));
    expect(frame(viewport).left).toBe(-15);
    expect(reads()).toBe(2);
  });

  it('without a change the old rect is NOT kept past an invalidate (nothing stale after a manual one)', () => {
    const { viewport, box } = mount();
    frame(viewport);
    box.width = 640;
    expect(frame(viewport).width).toBe(800); // no event: the cached rect
    viewport.invalidate();
    expect(frame(viewport).width).toBe(640);
  });
});

describe('CanvasViewportRect — canvas box and pixel-ratio changes', () => {
  /** A window double holding the ResizeObserver callback and the armed resolution queries. */
  function fakeWindow(dpr: number) {
    const observers: Array<{ cb: () => void; targets: unknown[] }> = [];
    const queries: Array<{ query: string; fire: () => void; once: boolean }> = [];
    const win = {
      devicePixelRatio: dpr,
      addEventListener() {},
      matchMedia(query: string) {
        return {
          addEventListener(_t: 'change', listener: () => void, options?: AddEventListenerOptions) {
            queries.push({ query, fire: listener, once: options?.once === true });
          },
        };
      },
      ResizeObserver: class {
        private readonly entry: { cb: () => void; targets: unknown[] };
        constructor(cb: () => void) { this.entry = { cb, targets: [] }; observers.push(this.entry); }
        observe(target: unknown) { this.entry.targets.push(target); }
      },
    };
    return { win: win as unknown as ViewportRectWindow & { devicePixelRatio: number }, observers, queries };
  }

  it('the canvas changing size (ResizeObserver) is picked up on the next frame', () => {
    const { win, observers } = fakeWindow(1);
    const canvas = layoutCanvas({});
    const viewport = new CanvasViewportRect(canvas.el, win);
    expect(observers).toHaveLength(1);
    expect(observers[0].targets).toEqual([canvas.el]);
    frame(viewport);
    canvas.box.width = 500; canvas.box.left = 150;
    observers[0].cb();
    expect(frame(viewport)).toEqual({ left: 150, top: 0, width: 500, height: 600 });
    expect(canvas.reads()).toBe(2);
  });

  it('a device-pixel-ratio change is picked up, and the next ratio is watched in turn', () => {
    const { win, queries } = fakeWindow(1);
    const canvas = layoutCanvas({});
    const viewport = new CanvasViewportRect(canvas.el, win);
    expect(queries.map((q) => q.query)).toEqual(['(resolution: 1dppx)']);
    expect(queries[0].once).toBe(true);
    frame(viewport);
    // Browser zoom to 150%: the CSS viewport shrinks.
    win.devicePixelRatio = 1.5;
    canvas.box.width = 533; canvas.box.height = 400;
    queries[0].fire();
    expect(frame(viewport)).toEqual({ left: 0, top: 0, width: 533, height: 400 });
    expect(queries.map((q) => q.query)).toEqual(['(resolution: 1dppx)', '(resolution: 1.5dppx)']);
    // …and back.
    win.devicePixelRatio = 1;
    canvas.box.width = 800; canvas.box.height = 600;
    queries[1].fire();
    expect(frame(viewport).width).toBe(800);
    expect(canvas.reads()).toBe(3);
  });

  it('works where ResizeObserver and matchMedia are missing', () => {
    const canvas = layoutCanvas({});
    const viewport = new CanvasViewportRect(canvas.el, { addEventListener() {} });
    expect(frame(viewport).width).toBe(800);
  });
});

describe('VividTargetIndicatorView writes styles only when they change', async () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 800, innerHeight: 600 });
  const src = (): RgbaImage => ({ width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) });
  const white = { r: 1, g: 1, b: 1, a: 1 };

  /** The view with every inline-style assignment on its two layers counted. */
  function watchedView() {
    const view = new VividTargetIndicatorView(win.document.body, '1', src, () => 'data:x');
    const writes: string[] = [];
    const watch = (el: HTMLElement, name: string) => {
      const real = el.style;
      Object.defineProperty(el, 'style', {
        value: new Proxy(real, {
          get: (t, p) => Reflect.get(t, p),
          set: (t, p, v) => { writes.push(`${name}.${String(p)}=${v}`); return Reflect.set(t, p, v); },
        }),
      });
    };
    watch(view.onScreen, 'on');
    watch(view.offScreen, 'off');
    return { view, writes };
  }

  it('a selection standing still on screen writes its placement once', () => {
    const { view, writes } = watchedView();
    const at = { kind: 'onscreen' as const, placement: { x: 10, y: 20, w: 100, h: 50 } };
    view.update(at, white);
    expect(writes.sort()).toEqual(['on.display=block', 'on.height=50px', 'on.left=10px', 'on.top=20px', 'on.width=100px']);
    writes.length = 0;
    for (let i = 0; i < 120; i++) view.update({ kind: 'onscreen', placement: { ...at.placement } }, white);
    expect(writes).toEqual([]);
  });

  it('a move writes only what moved; every state change still lands in the DOM', () => {
    const { view, writes } = watchedView();
    view.update({ kind: 'onscreen', placement: { x: 10, y: 20, w: 100, h: 50 } }, white);
    writes.length = 0;
    view.update({ kind: 'onscreen', placement: { x: 12, y: 20, w: 100, h: 50 } }, white);
    expect(writes).toEqual(['on.left=12px']);
    writes.length = 0;
    view.update({ kind: 'offscreen', image: 5, x: 8, y: 288 }, white);
    expect(view.onScreen.style.display).toBe('none');
    expect(view.offScreen.style.display).toBe('block');
    expect(view.offScreen.style.left).toBe('8px');
    expect(view.offScreen.style.top).toBe('288px');
    writes.length = 0;
    view.update({ kind: 'offscreen', image: 5, x: 8, y: 288 }, white);
    expect(writes).toEqual([]);
    view.update({ kind: 'hidden' }, white);
    expect(view.onScreen.style.display).toBe('none');
    expect(view.offScreen.style.display).toBe('none');
    writes.length = 0;
    for (let i = 0; i < 60; i++) view.update({ kind: 'hidden' }, white);
    expect(writes).toEqual([]);
    // Back on screen at the place it last had: shown again.
    view.update({ kind: 'onscreen', placement: { x: 12, y: 20, w: 100, h: 50 } }, white);
    expect(view.onScreen.style.display).toBe('block');
    expect(writes).toEqual(['on.display=block']);
  });

  it('a style changed from outside is written back (compared with the element, not a private copy)', () => {
    const { view } = watchedView();
    const at = { kind: 'onscreen' as const, placement: { x: 10, y: 20, w: 100, h: 50 } };
    view.update(at, white);
    view.onScreen.style.left = '999px';
    view.update(at, white);
    expect(view.onScreen.style.left).toBe('10px');
  });
});
