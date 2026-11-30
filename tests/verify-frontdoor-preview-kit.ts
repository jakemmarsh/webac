/**
 * DreamWeave front door preview: the kit's DOM / GPU lifecycle through its
 * seams (renderer factory, frame scheduler, ResizeObserver, devicePixelRatio)
 * with no WebGL: listeners, the frame loop (a frame only when something
 * changes), context loss / restore, dispose, the resize echo guard and cap,
 * and the no-WebGL status. Nothing is fetched (no set calls are made).
 */
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import {
  ANIMATION_RETRY_MS, createCharacterPreview, createLookPreview, MAX_BUFFER_SIDE, type FrameScheduler, type PreviewAnimator, type PreviewRenderer,
} from '../packages/renderer/src/dreamweave/frontdoor/preview/kit.js';
import { PreviewController, type PreviewStatus, type ShownFigure } from '../packages/renderer/src/dreamweave/frontdoor/preview/controller.js';

/** A canvas stand-in: an EventTarget that counts its live listeners. */
class FakeCanvas extends EventTarget {
  width = 300;
  height = 150;
  clientWidth = 300;
  clientHeight = 150;
  style: Record<string, string> = {};
  parentElement: { clientWidth: number; clientHeight: number } | null = null;
  readonly live = new Map<string, number>();
  override addEventListener(type: string, fn: EventListenerOrEventListenerObject | null, opts?: AddEventListenerOptions | boolean): void {
    this.live.set(type, (this.live.get(type) ?? 0) + 1);
    super.addEventListener(type, fn, opts);
  }
  override removeEventListener(type: string, fn: EventListenerOrEventListenerObject | null, opts?: EventListenerOptions | boolean): void {
    this.live.set(type, (this.live.get(type) ?? 0) - 1);
    super.removeEventListener(type, fn, opts);
  }
  setPointerCapture(): void { /* no-op */ }
  get listenerCount(): number { return [...this.live.values()].reduce((a, b) => a + b, 0); }
}

function fakeRenderer(canvas: FakeCanvas) {
  const r = {
    renders: 0, disposed: 0, sizes: [] as Array<[number, number]>,
    setClearColor: vi.fn(),
    setSize(w: number, h: number) { canvas.width = w; canvas.height = h; r.sizes.push([w, h]); },
    render() { r.renders++; },
    dispose() { r.disposed++; },
  };
  return r;
}

function fakeFrames() {
  const pending = new Map<number, (now: number) => void>();
  let next = 1, now = 0;
  const sched: FrameScheduler = {
    request: (cb) => { const id = next++; pending.set(id, cb); return id; },
    cancel: (id) => { pending.delete(id); },
  };
  return {
    sched, pending,
    /** Run every pending frame once (16 ms apart). */
    step() { now += 16; const cbs = [...pending.values()]; pending.clear(); for (const cb of cbs) cb(now); },
  };
}

class FakeRO {
  static last: FakeRO | null = null;
  disconnected = false;
  observed: unknown[] = [];
  constructor(readonly cb: (entries: ReadonlyArray<ResizeObserverEntry>) => void) { FakeRO.last = this; }
  observe(t: unknown): void { this.observed.push(t); }
  disconnect(): void { this.disconnected = true; }
  /** Report a CSS content size. */
  fire(w: number, h: number): void { this.cb([{ contentBoxSize: [{ inlineSize: w, blockSize: h }] } as unknown as ResizeObserverEntry]); }
}

const noTimers = { setTimer: () => 0, clearTimer: () => undefined, intentAllowed: () => false };

function make(opts: { dpr?: number } = {}) {
  const canvas = new FakeCanvas();
  const renderer = fakeRenderer(canvas);
  const frames = fakeFrames();
  const fetch = vi.fn(async () => new Response('', { status: 500 }));
  const kit = createCharacterPreview(canvas as unknown as HTMLCanvasElement, {
    fetch, env: noTimers, frames: frames.sched, ResizeObserver: FakeRO as never, devicePixelRatio: () => opts.dpr ?? 1,
    createRenderer: () => renderer as unknown as PreviewRenderer,
  });
  return { canvas, renderer, frames, fetch, kit, ro: FakeRO.last! };
}

describe('front door preview kit input', () => {
  const ptr = (type: string, x: number, id = 1): Event => Object.assign(new Event(type), { pointerId: id, clientX: x });

  it('dragging right turns the figure counter-clockwise seen from above (negative heading), dragging left the other way; both views share the kit', () => {
    const { canvas, kit } = make();
    const h0 = kit.debug.heading();
    canvas.dispatchEvent(ptr('pointerdown', 100));
    canvas.dispatchEvent(ptr('pointermove', 150)); // 50 px right
    const right = kit.debug.heading() - h0;
    expect(right).toBeCloseTo(-50 * 0.01 * (180 / Math.PI), 6);
    canvas.dispatchEvent(ptr('pointermove', 100)); // back to the start: net zero
    expect(kit.debug.heading()).toBeCloseTo(h0, 6);
    canvas.dispatchEvent(ptr('pointermove', 70)); // 30 px left of the start
    expect(kit.debug.heading() - h0).toBeCloseTo(30 * 0.01 * (180 / Math.PI), 6);
    canvas.dispatchEvent(ptr('pointerup', 70));
    canvas.dispatchEvent(ptr('pointermove', 400)); // no drag in progress: no turn
    expect(kit.debug.heading() - h0).toBeCloseTo(30 * 0.01 * (180 / Math.PI), 6);
    kit.dispose();
  });

  it('the turn buttons\' rotate() is unchanged: positive is clockwise from above', () => {
    const { kit } = make();
    const h0 = kit.debug.heading();
    kit.rotate(Math.PI / 8);
    expect(kit.debug.heading() - h0).toBeCloseTo(22.5, 6);
    kit.dispose();
  });
});

describe('front door preview kit lifecycle', () => {
  it('draws only when something changed, and idles the frame loop otherwise', () => {
    const { renderer, frames, kit } = make();
    expect(frames.pending.size).toBe(1); // the first draw
    frames.step();
    expect(renderer.renders).toBe(1);
    expect(frames.pending.size).toBe(0); // nothing moves: no frame requested
    kit.rotate(0.5);
    expect(frames.pending.size).toBe(1);
    frames.step();
    expect(renderer.renders).toBe(2);
    expect(frames.pending.size).toBe(0);
    kit.rotate(0); // no change, no frame
    expect(frames.pending.size).toBe(0);
    kit.zoom(1); // the zoom eases in over several frames, then the loop idles again
    let n = 0;
    while (frames.pending.size && n < 200) { frames.step(); n++; }
    expect(n).toBeGreaterThan(2);
    expect(n).toBeLessThan(200);
    kit.dispose();
  });

  it('context loss stops the loop; restore starts it again with a redraw', () => {
    const { canvas, renderer, frames, kit } = make();
    frames.step();
    const lost = new Event('webglcontextlost', { cancelable: true });
    canvas.dispatchEvent(lost);
    expect(lost.defaultPrevented).toBe(true); // the browser may restore the context
    kit.rotate(1);
    expect(frames.pending.size).toBe(0);
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(frames.pending.size).toBe(1);
    const before = renderer.renders;
    frames.step();
    expect(renderer.renders).toBe(before + 1);
    kit.dispose();
  });

  it('dispose() removes every listener, disposes the renderer once, disconnects the observer, leaves no frame; twice is a no-op', () => {
    const { canvas, renderer, frames, kit, ro } = make();
    expect(canvas.listenerCount).toBeGreaterThan(0);
    expect(ro.observed).toEqual([canvas]);
    kit.rotate(1);
    expect(frames.pending.size).toBe(1);
    kit.dispose();
    expect(canvas.listenerCount).toBe(0);
    expect([...canvas.live.values()].every((v) => v === 0)).toBe(true);
    expect(renderer.disposed).toBe(1);
    expect(ro.disconnected).toBe(true);
    expect(frames.pending.size).toBe(0);
    kit.dispose();
    expect(renderer.disposed).toBe(1);
    kit.rotate(1); kit.zoom(1);
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(frames.pending.size).toBe(0);
  });

  it('the look entry has the same lifecycle', () => {
    const canvas = new FakeCanvas();
    const renderer = fakeRenderer(canvas);
    const frames = fakeFrames();
    const kit = createLookPreview(canvas as unknown as HTMLCanvasElement, {
      fetch: vi.fn(), env: noTimers, frames: frames.sched, ResizeObserver: FakeRO as never, createRenderer: () => renderer as unknown as PreviewRenderer,
    });
    kit.dispose();
    expect(canvas.listenerCount).toBe(0);
    expect(renderer.disposed).toBe(1);
    expect(FakeRO.last!.disconnected).toBe(true);
  });
});

describe('front door preview kit sizing', () => {
  it('sizes the buffer to CSS x devicePixelRatio and ignores the echo of an unsized canvas', () => {
    const { canvas, renderer, ro, kit } = make({ dpr: 2 });
    expect([canvas.width, canvas.height]).toEqual([600, 300]);
    // An unsized canvas: its CSS box follows its own attributes. A ResizeObserver fires only when that box
    // changes, so report it each time it differs from the last report (as the browser would).
    let reported = [300, 150];
    for (let i = 0; i < 6; i++) {
      if (canvas.width === reported[0] && canvas.height === reported[1]) break;
      reported = [canvas.width, canvas.height];
      ro.fire(reported[0], reported[1]);
    }
    expect([canvas.width, canvas.height]).toEqual([600, 300]);
    // A real layout change still resizes.
    ro.fire(400, 200);
    expect([canvas.width, canvas.height]).toEqual([800, 400]);
    // Same size again: no setSize call at all.
    const calls = renderer.sizes.length;
    ro.fire(400, 200);
    expect(renderer.sizes.length).toBe(calls);
    kit.dispose();
  });

  it('honours a real resize to exactly devicePixelRatio x the buffer (only the callback right after our own resize can be an echo)', () => {
    const { canvas, ro, kit } = make({ dpr: 2 });
    expect([canvas.width, canvas.height]).toEqual([600, 300]);
    ro.fire(300, 150); // the observer's first report: the real CSS box, not an echo
    expect([canvas.width, canvas.height]).toEqual([600, 300]);
    ro.fire(600, 300); // a layout change to exactly the old buffer size
    expect([canvas.width, canvas.height]).toEqual([1200, 600]);
    kit.dispose();
  });

  it('caps each side at MAX_BUFFER_SIDE', () => {
    const { canvas, ro, kit } = make({ dpr: 3 });
    ro.fire(5000, 100);
    expect([canvas.width, canvas.height]).toEqual([MAX_BUFFER_SIDE, 300]);
    kit.dispose();
  });

  it('falls back to the parent when the canvas has no box yet', () => {
    const canvas = new FakeCanvas();
    canvas.clientWidth = 0; canvas.clientHeight = 0;
    canvas.parentElement = { clientWidth: 320, clientHeight: 480 };
    const renderer = fakeRenderer(canvas);
    const kit = createCharacterPreview(canvas as unknown as HTMLCanvasElement, {
      fetch: vi.fn(), env: noTimers, frames: fakeFrames().sched, ResizeObserver: null, devicePixelRatio: () => 1,
      createRenderer: () => renderer as unknown as PreviewRenderer,
    });
    expect([canvas.width, canvas.height]).toEqual([320, 480]);
    kit.dispose();
  });
});

describe('front door preview kit without WebGL', () => {
  it('reports unavailable to every subscriber, fetches nothing, and stays inert', async () => {
    const canvas = new FakeCanvas();
    const fetch = vi.fn();
    const frames = fakeFrames();
    const kit = createCharacterPreview(canvas as unknown as HTMLCanvasElement, {
      fetch, env: noTimers, frames: frames.sched, ResizeObserver: FakeRO as never,
      createRenderer: () => { throw new Error('Error creating WebGL context.'); },
    });
    const seen: PreviewStatus[] = [];
    kit.onStatus((s) => seen.push(s));
    expect(seen).toEqual([{ state: 'unavailable', reason: 'WebGL is not available (Error creating WebGL context.)' }]);
    await kit.setAppearance(1, 1, {} as never);
    kit.prefetchIntent({ shirtStyle: 1 });
    kit.rotate(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(frames.pending.size).toBe(0);
    expect(canvas.listenerCount).toBe(0);
    expect(kit.debug.renderer).toBeNull();
    kit.dispose();
  });
});

/** An animator stand-in: `start` succeeds once `startable` is true; while playing, every update poses. */
function fakeAnimator() {
  const a = {
    startable: true, starts: 0, mode: null as 'idle' | 'rest' | null,
    bind() { /* the clock survives a rebind */ },
    start() { a.starts++; if (!a.startable) return false; a.mode = 'idle'; return true; },
    stop() { a.mode = 'rest'; return true; },
    update(dt: number) { return a.mode === 'idle' && dt > 0; },
    get playing() { return a.mode === 'idle'; },
    get currentMode() { return a.mode; },
    dispose() { a.mode = null; },
  };
  return a;
}

function manualTimers() {
  let now = 0, next = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    timers,
    setTimer: (fn: () => void, ms: number) => { const id = next++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimer: (h: unknown) => { timers.delete(h as number); },
    advance(ms: number) { now += ms; for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.fn(); } },
  };
}

/** A kit with a fake animator, and a handle on the controller's `show` (how a built figure reaches the view). */
function makeWithFigure(animator = fakeAnimator()) {
  const canvas = new FakeCanvas();
  const renderer = fakeRenderer(canvas);
  const frames = fakeFrames();
  const t = manualTimers();
  let show!: (f: ShownFigure) => void;
  const kit = createCharacterPreview(canvas as unknown as HTMLCanvasElement, {
    fetch: vi.fn(), env: { ...t, intentAllowed: () => false }, frames: frames.sched, ResizeObserver: null, devicePixelRatio: () => 1,
    createRenderer: () => renderer as unknown as PreviewRenderer,
    createAnimator: () => animator as unknown as PreviewAnimator,
    createController: (figures, s, env) => { show = s; return new PreviewController(figures, s, env); },
  });
  frames.step(); // the first draw, then idle
  const showFigure = () => show({ group: new THREE.Group(), heritage: 1, kind: 'appearance' });
  return { canvas, renderer, frames, t, kit, animator, showFigure };
}

describe('front door preview kit animation', () => {
  it('keeps requesting frames while the idle animation plays, and stops in the rest pose', () => {
    const { renderer, frames, kit, showFigure } = makeWithFigure();
    expect(frames.pending.size).toBe(0);
    showFigure();
    for (let i = 0; i < 30; i++) {
      expect(frames.pending.size, `frame ${i}`).toBe(1);
      frames.step();
    }
    expect(renderer.renders).toBeGreaterThanOrEqual(30); // each idle frame is drawn
    kit.zoom(4); // past half zoom: the rest pose
    let n = 0;
    while (frames.pending.size && n < 200) { frames.step(); n++; }
    expect(frames.pending.size).toBe(0);
    expect(n).toBeLessThan(200);
    kit.zoom(-4); // back out: the idle loop resumes
    for (let i = 0; i < 60; i++) frames.step();
    expect(frames.pending.size).toBe(1);
    kit.dispose();
    expect(frames.pending.size).toBe(0);
  });

  it('an animation that cannot start yet is tried again on a timer until it plays', () => {
    const animator = fakeAnimator();
    animator.startable = false;
    const { frames, t, kit, showFigure } = makeWithFigure(animator);
    showFigure();
    frames.step();
    expect(frames.pending.size).toBe(0); // nothing plays, nothing moves
    const tried = animator.starts;
    expect(tried).toBeGreaterThanOrEqual(1);
    t.advance(ANIMATION_RETRY_MS);
    expect(animator.starts).toBeGreaterThan(tried); // tried again on the timer, still not startable
    expect(animator.playing).toBe(false);
    animator.startable = true; // its file arrived
    t.advance(ANIMATION_RETRY_MS);
    expect(animator.playing).toBe(true);
    expect(frames.pending.size).toBe(1);
    frames.step();
    expect(frames.pending.size).toBe(1); // playing: the loop keeps going
    kit.dispose();
    expect(t.timers.size).toBe(0);
  });

  it('dispose() cancels a pending animation retry', () => {
    const animator = fakeAnimator();
    animator.startable = false;
    const { t, kit, showFigure } = makeWithFigure(animator);
    showFigure();
    expect([...t.timers.values()].length).toBeGreaterThan(0);
    const tried = animator.starts;
    kit.dispose();
    t.advance(10_000);
    expect(animator.starts).toBe(tried);
  });
});
