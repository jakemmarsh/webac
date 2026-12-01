/**
 * The DreamWeave pointer drag shim (on by default, ?dragshim=0 disables): item drags that never start a native drag, so the keyboard
 * stays live mid-drag. BEHAVIORAL: real happy-dom events and listeners; the "pointer under the cursor" is the
 * shim's elementFromPoint seam (happy-dom has no layout), and "a trusted native dragstart" is the isTrusted seam.
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import { Window } from 'happy-dom';
import {
  createPointerDragShim, installDragShim, dragShimSwitchOn, isShimDragEvent, isShimDragActive, type PointerDragShim,
} from '../packages/renderer/src/dreamweave/input/PointerDragShim.js';
import { bindHeldInputRelease } from '../packages/renderer/src/input/HeldInputRelease.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { PanelPressGuard } from '../packages/renderer/src/ui/PanelPressGuard.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type W = any;

interface Rig {
  w: W; doc: Document; shim: PointerDragShim; pos: { el: Element | null };
  a: HTMLElement; b: HTMLElement; src: HTMLElement; log: string[];
  nativeDragstart(target?: Element, x?: number, y?: number): DragEvent;
  move(x: number, y: number, el: Element | null): void;
  up(x: number, y: number): void;
}

function rig(opts: { onDragStart?: (e: DragEvent) => void; overMs?: number } = {}): Rig {
  const w = new Window({ width: 800, height: 600 }) as W;
  const doc = w.document as Document;
  const mk = (id: string): HTMLElement => { const e = doc.createElement('div'); e.id = id; doc.body.appendChild(e); return e; };
  const src = mk('src'); const a = mk('a'); const b = mk('b');
  src.setAttribute('draggable', 'true');
  const log: string[] = [];
  const pos: { el: Element | null } = { el: null };
  src.addEventListener('dragstart', (e) => {
    log.push('src:dragstart');
    (e as DragEvent).dataTransfer!.setData('text/plain', 'item-7');
    opts.onDragStart?.(e as DragEvent);
  });
  src.addEventListener('dragend', (e) => log.push(`src:dragend:${(e as DragEvent).dataTransfer!.dropEffect}`));
  doc.addEventListener('dragend', (e) => { if (e.target === doc) log.push('doc:dragend'); });
  for (const t of [a, b]) {
    t.addEventListener('dragenter', () => log.push(`${t.id}:enter`));
    t.addEventListener('dragleave', () => log.push(`${t.id}:leave`));
    t.addEventListener('drop', (e) => { log.push(`${t.id}:drop:${(e as DragEvent).dataTransfer!.getData('text/plain')}`); });
  }
  a.addEventListener('dragover', (e) => { e.preventDefault(); (e as DragEvent).dataTransfer!.dropEffect = 'move'; });
  // b never accepts.
  const shim = createPointerDragShim({ window: w, elementFromPoint: () => pos.el, isTrusted: (e) => !isShimDragEvent(e), overIntervalMs: opts.overMs ?? 50 });
  const ptr = (type: string, x: number, y: number): Event => new w.PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, buttons: type === 'pointerup' ? 0 : 1 });
  return {
    w, doc, shim, pos, a, b, src, log,
    nativeDragstart(target = src, x = 5, y = 5) {
      const ev = new w.DragEvent('dragstart', { bubbles: true, cancelable: true, clientX: x, clientY: y });
      // happy-dom's DragEvent drops the coordinates from its init.
      Object.defineProperty(ev, 'clientX', { value: x }); Object.defineProperty(ev, 'clientY', { value: y });
      pos.el = target;
      target.dispatchEvent(ev);
      return ev;
    },
    move(x, y, el) { pos.el = el; (el ?? w).dispatchEvent(ptr('pointermove', x, y)); },
    up(x, y) { (pos.el ?? w).dispatchEvent(ptr('pointerup', x, y)); },
  };
}

let r: Rig;
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { r?.shim.dispose(); vi.useRealTimers(); });

describe('dragShimSwitchOn', () => {
  it('on unless ?dragshim=0 (the kill switch)', () => {
    for (const s of ['', '?', '?dragshim=1', '?x=2&dragshim=1', '?dragshim=', '?dragshim=true', '?dragshim', '?other=1']) expect(dragShimSwitchOn(s)).toBe(true);
    expect(dragShimSwitchOn('?dragshim=0')).toBe(false);
    expect(dragShimSwitchOn('?x=2&dragshim=0')).toBe(false);
  });
});

describe('start', () => {
  it('only app-owned drags: a Text node, a non-draggable element and a draggable=false element stay native', () => {
    r = rig();
    const p = r.doc.createElement('p'); r.doc.body.appendChild(p);
    const off = r.doc.createElement('div'); off.setAttribute('draggable', 'false'); r.doc.body.appendChild(off);
    const text = r.doc.createTextNode('words'); p.appendChild(text);
    for (const t of [text, p, off]) {
      const ev = new r.w.DragEvent('dragstart', { bubbles: true, cancelable: true });
      expect(() => t.dispatchEvent(ev)).not.toThrow();
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(isShimDragActive()).toBe(false);
  });

  it('cancels the native dragstart and replays one synthetic dragstart on the same source', () => {
    r = rig();
    const native = r.nativeDragstart();
    expect(native.defaultPrevented).toBe(true);
    expect(r.log).toEqual(['src:dragstart']);
    expect(isShimDragActive()).toBe(true);
  });

  it('a source that cancels its own dragstart starts no drag', () => {
    r = rig({ onDragStart: (e) => e.preventDefault() });
    r.nativeDragstart();
    expect(isShimDragActive()).toBe(false);
    r.move(1, 1, r.a); r.up(1, 1);
    expect(r.log).toEqual(['src:dragstart']);
  });

  it('installDragShim: kill switch, or not DreamWeave, installs nothing; otherwise installs', () => {
    const tryIt = (search: string, dw: boolean): boolean => {
      const w = new Window() as W;
      const el = w.document.createElement('div'); el.setAttribute('draggable', 'true'); w.document.body.appendChild(el);
      const shim = installDragShim(w, search, dw, { isTrusted: () => true });
      const ev = new w.DragEvent('dragstart', { bubbles: true, cancelable: true });
      el.dispatchEvent(ev);
      shim?.dispose();
      return ev.defaultPrevented;
    };
    expect(tryIt('', true)).toBe(true);
    expect(tryIt('?dragshim=1', true)).toBe(true);
    expect(tryIt('?dragshim=0', true)).toBe(false);
    expect(tryIt('', false)).toBe(false);
    expect(tryIt('?dragshim=1', false)).toBe(false);
  });

  it('an untrusted (real-isTrusted false) dragstart is left alone by the default listener', () => {
    const w = new Window() as W;
    const s = createPointerDragShim({ window: w });
    const el = w.document.createElement('div'); w.document.body.appendChild(el);
    const ev = new w.DragEvent('dragstart', { bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    s.dispose();
  });
});

describe('sequencing', () => {
  it('enter/leave across two targets, drop only where dragover was prevented, data readable at drop, dragend once', () => {
    r = rig();
    r.nativeDragstart();
    r.log.length = 0;
    r.move(10, 10, r.b);           // b: not accepting
    r.move(20, 20, r.a);           // a: accepting
    r.up(20, 20);
    expect(r.log).toEqual(['b:enter', 'b:leave', 'a:enter', 'a:drop:item-7', 'src:dragend:move']);
    expect(isShimDragActive()).toBe(false);
  });

  it('release over a target whose dragover was not prevented: no drop, dragleave, dropEffect none, dragend once', () => {
    r = rig();
    r.nativeDragstart();
    r.log.length = 0;
    r.move(10, 10, r.b);
    r.up(10, 10);
    expect(r.log).toEqual(['b:enter', 'b:leave', 'src:dragend:none']);
    expect(r.log.filter((l) => l.includes('drop'))).toEqual([]);
  });

  it('dragover repeats on an interval while the pointer is still', () => {
    r = rig({ overMs: 50 });
    let overs = 0;
    r.a.addEventListener('dragover', () => overs++);
    r.nativeDragstart();
    r.move(1, 1, r.a);
    const base = overs;
    vi.advanceTimersByTime(260);
    expect(overs - base).toBeGreaterThanOrEqual(4);
  });

  it('a detached source gets its dragend on the document', () => {
    r = rig();
    r.nativeDragstart();
    r.src.remove();
    r.log.length = 0;
    r.move(1, 1, r.a); r.up(1, 1);
    expect(r.log).toContain('doc:dragend');
    expect(r.log.filter((l) => l.startsWith('src:dragend'))).toEqual([]);
    expect(r.log.filter((l) => l === 'doc:dragend')).toHaveLength(1);
  });

  it('every dispatched drag event is marked; the native one is not', () => {
    r = rig();
    const seen: Array<[string, boolean]> = [];
    for (const t of ['dragstart', 'dragenter', 'dragover', 'drop', 'dragend']) r.w.addEventListener(t, (e: Event) => seen.push([t, isShimDragEvent(e)]), true);
    r.nativeDragstart(); r.move(1, 1, r.a); r.up(1, 1);
    // The native dragstart never reaches a later window listener (stopImmediatePropagation); only marked events do.
    expect([...new Set(seen.map(([t]) => t))]).toEqual(['dragstart', 'dragenter', 'dragover', 'drop', 'dragend']);
    expect(seen.every(([, m]) => m)).toBe(true);
  });
});

describe('cancel', () => {
  it('pointercancel right after the drag begins (Chrome fires one as a drag starts) does not abort it', () => {
    r = rig();
    r.nativeDragstart();
    r.w.dispatchEvent(new r.w.PointerEvent('pointercancel', { bubbles: true, pointerId: 1 }));
    expect(isShimDragActive()).toBe(true);
    r.move(1, 1, r.a); r.up(1, 1);
    expect(r.log).toContain('a:drop:item-7');
  });
  it('pointercancel after a move cancels: no drop, one dragend', () => {
    r = rig();
    r.nativeDragstart(); r.move(1, 1, r.a);
    r.log.length = 0;
    r.w.dispatchEvent(new r.w.PointerEvent('pointercancel', { bubbles: true, pointerId: 1 }));
    expect(r.log).toEqual(['a:leave', 'src:dragend:none']);
    expect(isShimDragActive()).toBe(false);
  });
  it('a second dragstart mid-drag finishes the first drag (one dragend for it) and starts its own', () => {
    r = rig();
    r.nativeDragstart(); r.move(1, 1, r.a);
    r.log.length = 0;
    r.nativeDragstart();
    expect(r.log).toEqual(['a:leave', 'src:dragend:none', 'src:dragstart']);
    expect(isShimDragActive()).toBe(true);
    r.up(1, 1);
    expect(r.log.filter((l) => l.startsWith('src:dragend'))).toHaveLength(2);
  });
  it('a source detached before the first move still ends with one dragend, on the document', () => {
    r = rig();
    r.nativeDragstart();
    r.src.remove();
    r.pos.el = null; // the pointer is over nothing the page owns
    r.log.length = 0;
    r.up(1, 1);
    expect(r.log.filter((l) => l === 'doc:dragend')).toHaveLength(1);
  });
  it('the primary button released while another is held (no pointerup is sent) ends it as a drop, once', () => {
    r = rig();
    r.nativeDragstart();
    r.pos.el = r.a;
    r.log.length = 0;
    r.a.dispatchEvent(new r.w.PointerEvent('pointermove', { bubbles: true, clientX: 2, clientY: 2, pointerId: 1, buttons: 4 }));
    expect(r.log).toEqual(['a:enter', 'a:drop:item-7', 'src:dragend:move']);
    expect(isShimDragActive()).toBe(false);
    const clicks = { n: 0 }; r.w.addEventListener('click', () => { clicks.n++; });
    r.a.dispatchEvent(new r.w.MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(clicks.n).toBe(0);
  });
  it('Escape: no drop, dragend with dropEffect none, listeners gone', () => {
    r = rig();
    r.nativeDragstart(); r.move(1, 1, r.a);
    r.log.length = 0;
    const esc = new r.w.KeyboardEvent('keydown', { code: 'Escape', bubbles: true, cancelable: true });
    r.w.dispatchEvent(esc);
    expect(r.log).toEqual(['a:leave', 'src:dragend:none']);
    r.log.length = 0;
    r.move(2, 2, r.a); r.up(2, 2);
    expect(r.log).toEqual([]);
  });

  it('blur cancels', () => {
    r = rig();
    r.nativeDragstart(); r.move(1, 1, r.a);
    r.log.length = 0;
    r.w.dispatchEvent(new r.w.Event('blur'));
    expect(r.log).toEqual(['a:leave', 'src:dragend:none']);
  });
});

describe('the click after the release', () => {
  const clickCount = (): { n: number } => {
    const c = { n: 0 };
    r.w.addEventListener('click', () => { c.n++; });
    return c;
  };
  it('is eaten once; a later click on the next tick is not', () => {
    r = rig();
    const c = clickCount();
    r.nativeDragstart(); r.move(1, 1, r.a); r.up(1, 1);
    r.a.dispatchEvent(new r.w.MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(c.n).toBe(0);
    vi.advanceTimersByTime(1);
    r.a.dispatchEvent(new r.w.MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(c.n).toBe(1);
  });
  it('a release with no click does not eat the next unrelated click after a tick', () => {
    r = rig();
    const c = clickCount();
    r.nativeDragstart(); r.up(1, 1);
    vi.advanceTimersByTime(1);
    r.a.dispatchEvent(new r.w.MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(c.n).toBe(1);
  });
  it('after Escape the button release still clicks once, which is eaten', () => {
    r = rig();
    const c = clickCount();
    r.nativeDragstart();
    r.w.dispatchEvent(new r.w.KeyboardEvent('keydown', { code: 'Escape', bubbles: true, cancelable: true }));
    r.up(1, 1);
    r.a.dispatchEvent(new r.w.MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(c.n).toBe(0);
  });
});

describe('Escape arm lifetime', () => {
  it('after Escape, a fresh press/release/click is not eaten', () => {
    r = rig();
    const c = { n: 0 }; r.w.addEventListener('click', () => { c.n++; });
    r.nativeDragstart();
    r.w.dispatchEvent(new r.w.KeyboardEvent('keydown', { code: 'Escape', bubbles: true, cancelable: true }));
    // The original button release never came (say, it happened outside the window); the next gesture is fresh.
    r.a.dispatchEvent(new r.w.PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
    r.up(1, 1);
    r.a.dispatchEvent(new r.w.MouseEvent('click', { bubbles: true, cancelable: true })); // the click follows the release in the same task
    expect(c.n).toBe(1);
  });
  it('dispose removes a pending arm', () => {
    r = rig();
    const c = { n: 0 }; r.w.addEventListener('click', () => { c.n++; });
    r.nativeDragstart();
    r.w.dispatchEvent(new r.w.KeyboardEvent('keydown', { code: 'Escape', bubbles: true, cancelable: true }));
    r.shim.dispose();
    r.up(1, 1);
    r.a.dispatchEvent(new r.w.MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(c.n).toBe(1);
  });
});

describe('drag image', () => {
  it('a source that removes itself inside dragstart still gets a ghost sized from before the removal', () => {
    r = rig({ onDragStart: (e) => { (e.target as Element).remove(); } });
    r.src.getBoundingClientRect = () => !r.src.isConnected ? ({ left: 0, top: 0, width: 0, height: 0 }) as DOMRect : ({ left: 10, top: 20, width: 40, height: 30, right: 50, bottom: 50, x: 10, y: 20, toJSON() {} }) as DOMRect;
    r.nativeDragstart(r.src, 30, 35);
    const ghost = r.doc.querySelector('#src') as HTMLElement;
    expect(ghost).not.toBeNull();
    expect(ghost.style.width).toBe('40px');
    expect(ghost.style.left).toBe('10px');
    expect(ghost.style.top).toBe('20px');
  });
  it('copies the canvas synchronously, so the caller removing it on the next tick leaves the ghost', () => {
    let canvas!: HTMLCanvasElement;
    r = rig({
      onDragStart: (e) => {
        canvas = r.doc.createElement('canvas'); canvas.width = 32; canvas.height = 32;
        r.doc.body.appendChild(canvas);
        e.dataTransfer!.setDragImage(canvas, 16, 16);
        setTimeout(() => canvas.remove(), 0);
      },
    });
    r.nativeDragstart(r.src, 100, 80);
    vi.advanceTimersByTime(1);
    expect(canvas.isConnected).toBe(false);
    const ghosts = [...r.doc.body.querySelectorAll('canvas')].filter((c) => c !== canvas) as HTMLElement[];
    expect(ghosts).toHaveLength(1);
    expect(ghosts[0].style.position).toBe('fixed');
    expect(ghosts[0].style.pointerEvents).toBe('none');
    expect(ghosts[0].style.left).toBe('84px');
    expect(ghosts[0].style.top).toBe('64px');
    r.move(200, 200, r.a);
    expect(ghosts[0].style.left).toBe('184px');
    r.up(200, 200);
    expect(ghosts[0].isConnected).toBe(false);
  });

  it('no setDragImage: a clone of the source is the ghost', () => {
    r = rig();
    r.nativeDragstart();
    expect(r.doc.querySelectorAll('#src')).toHaveLength(2);
    r.up(1, 1);
    expect(r.doc.querySelectorAll('#src')).toHaveLength(1);
  });
});

describe('the keyboard stays live mid-drag (the point of the change)', () => {
  it('keydown and keyup dispatched during a drag reach a window listener', () => {
    r = rig();
    const keys: string[] = [];
    r.w.addEventListener('keydown', (e: KeyboardEvent) => keys.push(`down:${e.code}`));
    r.w.addEventListener('keyup', (e: KeyboardEvent) => keys.push(`up:${e.code}`));
    r.nativeDragstart(); r.move(1, 1, r.a);
    r.w.dispatchEvent(new r.w.KeyboardEvent('keydown', { code: 'KeyW', bubbles: true }));
    r.w.dispatchEvent(new r.w.KeyboardEvent('keyup', { code: 'KeyW', bubbles: true }));
    r.w.dispatchEvent(new r.w.KeyboardEvent('keydown', { code: 'Escape', bubbles: true }));
    expect(keys).toEqual(['down:KeyW', 'up:KeyW']); // Escape is the drag's, and stays out of the game
  });
});

describe('HeldInputRelease', () => {
  const bind = (w: W, ignore?: (e: Event) => boolean): string[] => {
    const released: string[] = [];
    bindHeldInputRelease({ window: w, document: w.document }, (why) => released.push(why), ignore);
    return released;
  };
  it('a shim drop and dragend release nothing: the keys are real and still held', () => {
    r = rig();
    const released = bind(r.w, isShimDragEvent);
    r.nativeDragstart(); r.move(1, 1, r.a); r.up(1, 1);
    expect(r.log).toContain('a:drop:item-7');
    expect(released).toEqual([]);
  });
  it('a native drop and dragend (not marked) still release', () => {
    const w = new Window() as W;
    const released = bind(w, isShimDragEvent);
    w.dispatchEvent(new w.DragEvent('drop'));
    w.dispatchEvent(new w.DragEvent('dragend'));
    expect(released).toEqual(['drag_end', 'drag_end']);
  });
  it('without a predicate it behaves as before', () => {
    const w = new Window() as W;
    const released = bind(w);
    w.dispatchEvent(new w.DragEvent('dragend'));
    expect(released).toEqual(['drag_end']);
  });
});

describe('PanelPressGuard under the shim', () => {
  it('a rebuild queued by a press is held through mouse moves mid-drag and runs at the end', () => {
    r = rig();
    const guard = new PanelPressGuard(r.doc);
    r.src.dispatchEvent(new r.w.PointerEvent('pointerdown', { bubbles: true }));
    let rebuilt = 0;
    expect(guard.defer(r.doc.body, () => { rebuilt++; })).toBe(true);
    r.nativeDragstart(); r.move(1, 1, r.a);
    r.a.dispatchEvent(new r.w.MouseEvent('mousemove', { bubbles: true }));
    vi.advanceTimersByTime(5);
    expect(rebuilt).toBe(0);
    r.up(1, 1);
    vi.advanceTimersByTime(1); // the guard runs the held rebuild one tick after the release
    expect(rebuilt).toBe(1);
  });
});

describe('GameUI window drag listeners under the shim', () => {
  let H: GameUIFixture;
  beforeAll(async () => { H = await mountGameUI(); }, 60_000);
  afterAll(() => H?.teardown());

  it('the pick-up, drop and end chimes each fire once per drag, and the canceled native dragstart reaches none', () => {
    const w = H.win as W;
    const calls: string[] = [];
    H.ui.noteIconDrag = (k: string) => { calls.push(k); };
    const src = w.document.createElement('div'); src.setAttribute('draggable', 'true'); w.document.body.appendChild(src);
    const target = w.document.createElement('div'); w.document.body.appendChild(target);
    let starts = 0;
    src.addEventListener('dragstart', () => { starts++; });
    target.addEventListener('dragover', (e: Event) => e.preventDefault());
    // GameUI registered its window listeners first (as in main.ts); the shim comes after them.
    let el: Element | null = src;
    const shim = createPointerDragShim({ window: w, elementFromPoint: () => el, isTrusted: (e) => !isShimDragEvent(e) });
    const native = new w.DragEvent('dragstart', { bubbles: true, cancelable: true });
    src.dispatchEvent(native);
    el = target;
    w.dispatchEvent(new w.PointerEvent('pointermove', { bubbles: true, clientX: 3, clientY: 3, pointerId: 1 }));
    target.dispatchEvent(new w.PointerEvent('pointerup', { bubbles: true, clientX: 3, clientY: 3, pointerId: 1 }));
    expect(native.defaultPrevented).toBe(true);
    expect(starts).toBe(1);
    expect(calls).toEqual(['start', 'drop', 'end']);
    shim.dispose();
  });

  /** Drive a shim drag carrying a spell (or any) payload on the mounted GameUI's real document listeners. */
  function spellDrag(): { w: W; shim: PointerDragShim; el: { v: Element | null }; src: Element; backdrop: HTMLElement; target: Element } {
    const w = H.win as W;
    H.ui.installSpellBarDragScroll();
    H.ui.hudDragInProgress(); // builds the hud tooltip machine and its document listeners
    const backdrop = w.document.createElement('div'); w.document.body.appendChild(backdrop);
    H.ui.spellcastBackgroundEls = [backdrop];
    const src = w.document.createElement('div'); src.setAttribute('draggable', 'true'); w.document.body.appendChild(src);
    src.addEventListener('dragstart', (e: DragEvent) => { e.dataTransfer!.setData('text/spell-id', '42'); });
    const target = w.document.createElement('div'); w.document.body.appendChild(target);
    const el = { v: src as Element | null };
    const shim = createPointerDragShim({ window: w, elementFromPoint: () => el.v, isTrusted: (e) => !isShimDragEvent(e) });
    src.dispatchEvent(new w.DragEvent('dragstart', { bubbles: true, cancelable: true }));
    return { w, shim, el, src, backdrop, target };
  }

  it('a mouse move mid-shim-drag does not end the spell drag (backdrop keeps the pointer) or the hud drag', () => {
    const d = spellDrag();
    expect(d.backdrop.style.pointerEvents).toBe('auto');
    expect(H.ui.hudDragInProgress()).toBe(true);
    d.el.v = d.target;
    d.target.dispatchEvent(new d.w.PointerEvent('pointermove', { bubbles: true, clientX: 2, clientY: 2, pointerId: 1, buttons: 1 }));
    d.target.dispatchEvent(new d.w.MouseEvent('mousemove', { bubbles: true }));
    d.target.dispatchEvent(new d.w.PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
    expect(d.backdrop.style.pointerEvents).toBe('auto');
    expect(H.ui.hudDragInProgress()).toBe(true);
    d.target.dispatchEvent(new d.w.PointerEvent('pointerup', { bubbles: true, clientX: 2, clientY: 2, pointerId: 1 }));
    expect(d.backdrop.style.pointerEvents).toBe('');
    expect(H.ui.hudDragInProgress()).toBe(false);
    d.shim.dispose();
  });

  it('a lost native dragend is still ended by the next mouse move (no shim drag active)', () => {
    const w = H.win as W;
    H.ui.installSpellBarDragScroll();
    H.ui.hudDragInProgress();
    const backdrop = w.document.createElement('div'); w.document.body.appendChild(backdrop);
    H.ui.spellcastBackgroundEls = [backdrop];
    const src = w.document.createElement('div'); w.document.body.appendChild(src);
    src.addEventListener('dragstart', (e: DragEvent) => { e.dataTransfer!.setData('text/spell-id', '42'); });
    src.dispatchEvent(new w.DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: new w.DataTransfer() }));
    backdrop.style.pointerEvents = 'auto';
    src.dispatchEvent(new w.MouseEvent('mousemove', { bubbles: true }));
    expect(H.ui.hudDragInProgress()).toBe(false);
  });
});
