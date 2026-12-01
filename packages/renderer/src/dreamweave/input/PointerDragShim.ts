/**
 * DreamWeave input: the pointer drag shim (on by default in the DreamWeave edition; `?dragshim=0` turns it off).
 *
 * Every item drag in the client is a native HTML drag (`draggable = true`, `dragstart`, `dataTransfer`). The
 * HTML drag-and-drop processing model suppresses device input for the whole operation (see
 * input/HeldInputRelease.ts), so WASD is dead while an item is dragged. A plain mouse-button hold does not
 * block the keyboard, so this module never lets a native drag start:
 *
 *  1. One window capture `dragstart` listener cancels every trusted native dragstart (no OS drag loop).
 *  2. It replays a synthetic `dragstart` on the same target with a fresh `DataTransfer`, so every existing
 *     source handler runs unchanged and writes into it.
 *  3. It then drives `dragenter` / `dragover` / `dragleave` / `drop` / `dragend` from pointer input, all
 *     carrying that DataTransfer, so every existing target handler runs unchanged.
 *
 * Differences from a native drag that handlers can observe: the synthetic DataTransfer has no protected mode
 * (getData works during dragover), and `dragend`/`drop` carry the pointer position of the last pointer event.
 * Drags that do not start in the page (desktop files dropped on the page) never fire `dragstart`, so they stay
 * native and are untouched.
 */

/** On unless the URL has `?dragshim=0` (the kill switch); absent, empty or any other value is on. */
export function dragShimSwitchOn(search: string): boolean {
  return new URLSearchParams(search).get('dragshim') !== '0';
}

const dispatched = new WeakSet<Event>();
let activeCount = 0;

/** True for every drag event this module dispatched (dragstart, dragenter, dragover, dragleave, drop, dragend). */
export function isShimDragEvent(e: Event): boolean {
  return dispatched.has(e);
}

/** True while a shim drag is in flight (a native drag sends no mouse events; a shim drag does). */
export function isShimDragActive(): boolean {
  return activeCount > 0;
}

/** The page surface the shim reads: the real window in the browser, a happy-dom window in tests. */
export interface PointerDragShimEnv {
  window: Window & typeof globalThis;
  /** Test seam: the element under a point (default `document.elementFromPoint`). */
  elementFromPoint?: (x: number, y: number) => Element | null;
  /** Test seam: whether a dragstart is a real user drag (default `e.isTrusted`; a constructed event never is). */
  isTrusted?: (e: Event) => boolean;
  /** The dragover cadence in ms (native: about 50). */
  overIntervalMs?: number;
}

export interface PointerDragShim {
  /**
   * The core entry: begin a shim drag from a native dragstart event. The window listener calls it for trusted
   * events only; tests call it with a constructed event. Returns false when no drag started.
   */
  begin(native: DragEvent): boolean;
  /** Cancel a drag in flight (dragleave + dragend, dropEffect none). */
  cancel(): void;
  /** Remove the listener and any drag in flight. */
  dispose(): void;
}

interface Ghost { el: HTMLElement; hx: number; hy: number }

interface Mods { ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean; button: number; buttons: number }

const GHOST_Z = '2147483647';

export function createPointerDragShim(env: PointerDragShimEnv): PointerDragShim {
  const win = env.window;
  const doc = win.document;
  const overMs = env.overIntervalMs ?? 50;
  const under = (x: number, y: number): Element | null => (env.elementFromPoint ?? ((px, py) => doc.elementFromPoint(px, py)))(x, y);

  interface Drag {
    dt: DataTransfer; source: Element; x: number; y: number; mods: Mods;
    over: Element | null; accepted: boolean; timer: ReturnType<typeof setInterval> | 0;
    ghost: Ghost | null; captured: boolean; ended: boolean; moved: boolean;
  }
  let drag: Drag | null = null;

  const fire = (d: Drag, target: Element | Document, type: string, extra: { relatedTarget?: EventTarget | null } = {}): DragEvent => {
    const init: DragEventInit = {
      bubbles: true, cancelable: true, composed: true, dataTransfer: d.dt,
      clientX: d.x, clientY: d.y, screenX: d.x, screenY: d.y,
      ctrlKey: d.mods.ctrlKey, shiftKey: d.mods.shiftKey, altKey: d.mods.altKey, metaKey: d.mods.metaKey,
      button: d.mods.button, buttons: d.mods.buttons, relatedTarget: extra.relatedTarget ?? null,
    };
    const ev = new win.DragEvent(type, init);
    // Browsers honour dataTransfer in the init; a DOM that does not (happy-dom) gets it set directly.
    if (ev.dataTransfer !== d.dt) Object.defineProperty(ev, 'dataTransfer', { value: d.dt });
    dispatched.add(ev);
    target.dispatchEvent(ev);
    return ev;
  };

  const readMods = (d: Drag, e: { ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean; metaKey?: boolean; button?: number; buttons?: number }): void => {
    d.mods = { ctrlKey: !!e.ctrlKey, shiftKey: !!e.shiftKey, altKey: !!e.altKey, metaKey: !!e.metaKey, button: e.button ?? d.mods.button, buttons: e.buttons ?? d.mods.buttons };
  };

  const placeGhost = (d: Drag): void => {
    if (!d.ghost) return;
    d.ghost.el.style.left = `${d.x - d.ghost.hx}px`;
    d.ghost.el.style.top = `${d.y - d.ghost.hy}px`;
  };

  const makeGhost = (copy: HTMLElement, hx: number, hy: number): Ghost | null => {
    if (!copy.style) return null;
    copy.style.cssText += `;position:fixed;pointer-events:none;z-index:${GHOST_Z};margin:0;left:0;top:0;`;
    return { el: copy, hx, hy };
  };

  /** Copy now: callers (GameUI.setItemDragImage) remove their canvas on the next tick. */
  const copyImage = (el: Element): HTMLElement | null => {
    if (typeof (el as { cloneNode?: unknown }).cloneNode !== 'function') return null;
    if ((el as HTMLElement).tagName === 'CANVAS') {
      const src = el as HTMLCanvasElement;
      const c = doc.createElement('canvas');
      c.width = src.width; c.height = src.height;
      try { c.getContext('2d')?.drawImage(src, 0, 0); } catch { /* an unpaintable canvas ghosts blank */ }
      return c;
    }
    return el.cloneNode(true) as HTMLElement;
  };

  /** Dispatch dragenter/dragleave on a target change, then dragover on the current target. */
  const tick = (): void => {
    const d = drag;
    if (!d || d.ended) return;
    const now = under(d.x, d.y);
    if (now !== d.over) {
      const old = d.over;
      if (old && old.isConnected) fire(d, old, 'dragleave', { relatedTarget: now });
      if (now) fire(d, now, 'dragenter', { relatedTarget: old });
      d.over = now;
    }
    d.dt.dropEffect = 'none';
    d.accepted = d.over ? fire(d, d.over, 'dragover').defaultPrevented : false;
  };

  let eatClick: ((c: Event) => void) | null = null;
  /** Native DnD never delivers the click that follows the release; neither may the shim. */
  const armClickEater = (): void => {
    if (eatClick) win.removeEventListener('click', eatClick, true);
    const eat = (c: Event): void => { c.stopPropagation(); c.preventDefault(); win.removeEventListener('click', eat, true); if (eatClick === eat) eatClick = null; };
    eatClick = eat;
    win.addEventListener('click', eat, true);
    setTimeout(() => { win.removeEventListener('click', eat, true); if (eatClick === eat) eatClick = null; }, 0);
  };

  /** The Escape path's pending "eat the release's click": ends at the release, the next press, a new drag or dispose. */
  let escapeArm: (() => void) | null = null;
  function disarmEscape(): void {
    if (!escapeArm) return;
    win.removeEventListener('pointerup', escapeArm, true);
    win.removeEventListener('pointerdown', disarmEscape, true);
    escapeArm = null;
  }

  const removeDragListeners = (): void => {
    win.removeEventListener('pointermove', onMove, true);
    win.removeEventListener('pointerup', onUp, true);
    win.removeEventListener('pointercancel', onPointerCancel, true);
    win.removeEventListener('keydown', onKey, true);
    win.removeEventListener('blur', onAbort);
  };

  /** End the drag: drop or leave, then dragend on the source (on the document when it was removed). */
  const finish = (d: Drag, drop: boolean): void => {
    if (d.ended) return;
    d.ended = true;
    if (d.timer) clearInterval(d.timer);
    removeDragListeners();
    try {
      if (drop && d.accepted && d.over) fire(d, d.over, 'drop');
      else {
        if (d.over && d.over.isConnected) fire(d, d.over, 'dragleave');
        d.dt.dropEffect = 'none';
      }
      fire(d, d.source.isConnected ? d.source : doc, 'dragend');
    } finally {
      d.ghost?.el.remove();
      if (d.captured) { try { (d.source as Element).releasePointerCapture?.(lastPointerId); } catch { /* already released */ } }
      if (drag === d) { drag = null; activeCount = Math.max(0, activeCount - 1); }
    }
  };

  let lastPointerId = 0;
  function track(d: Drag, p: PointerEvent): void {
    d.x = p.clientX; d.y = p.clientY; readMods(d, p);
    lastPointerId = p.pointerId ?? lastPointerId;
    if (!d.captured) {
      d.captured = true;
      // Keeps pointer events flowing when the drag leaves the window; optional.
      try { (d.source as Element).setPointerCapture?.(lastPointerId); } catch { d.captured = false; }
    }
    placeGhost(d);
  }
  function onMove(e: Event): void {
    const d = drag; const p = e as PointerEvent;
    if (!d) return;
    track(d, p);
    d.moved = true;
    tick();
    // Releasing the primary button while another is held sends no pointerup (Pointer Events): end it as one.
    if (typeof p.buttons === 'number' && (p.buttons & 1) === 0) { armClickEater(); finish(d, true); }
  }
  function onUp(e: Event): void {
    const d = drag;
    if (!d) return;
    track(d, e as PointerEvent);
    tick();
    armClickEater();
    finish(d, true);
  }
  /** pointercancel: Chrome/Edge may fire one as the drag starts (PanelPressGuard), so only one after a move counts. */
  function onPointerCancel(): void { if (drag && drag.moved) finish(drag, false); }
  function onAbort(): void { if (drag) finish(drag, false); }
  function onKey(e: Event): void {
    const k = e as KeyboardEvent;
    if (!drag || k.code !== 'Escape') return;
    k.stopPropagation(); k.preventDefault();
    const d = drag;
    finish(d, false);
    // The button is still down: its release will click, which a cancelled native drag never delivers either.
    disarmEscape();
    const arm = (): void => { disarmEscape(); armClickEater(); };
    escapeArm = arm;
    win.addEventListener('pointerup', arm, true);
    win.addEventListener('pointerdown', disarmEscape, true);
  }

  const begin = (native: DragEvent): boolean => {
    if (drag) finish(drag, false);
    disarmEscape();
    native.preventDefault();
    native.stopImmediatePropagation();
    const source = native.target as Element | null;
    if (!source || typeof source.dispatchEvent !== 'function') return false;
    const dt = new win.DataTransfer();
    const d: Drag = {
      dt, source, x: native.clientX, y: native.clientY,
      mods: { ctrlKey: native.ctrlKey, shiftKey: native.shiftKey, altKey: native.altKey, metaKey: native.metaKey, button: native.button ?? 0, buttons: native.buttons ?? 1 },
      over: null, accepted: false, timer: 0, ghost: null, captured: false, ended: false, moved: false,
    };
    let image: Ghost | null = null;
    dt.setDragImage = (el: Element, hx: number, hy: number): void => {
      const copy = copyImage(el);
      const g = copy ? makeGhost(copy, hx, hy) : null;
      if (g) image = g;
    };
    // Measured first: salvage and house payment remove their source inside dragstart.
    const rect = typeof source.getBoundingClientRect === 'function' ? source.getBoundingClientRect() : null;
    const start = fire(d, source, 'dragstart');
    if (start.defaultPrevented) return false;
    if (!image) {
      // Native fallback: a snapshot of the source, held where it was grabbed.
      const copy = copyImage(source);
      if (copy) {
        const r = rect;
        copy.style.opacity = '0.7';
        if (r) { copy.style.width = `${r.width}px`; copy.style.height = `${r.height}px`; }
        image = makeGhost(copy, r ? d.x - r.left : 0, r ? d.y - r.top : 0);
      }
    }
    drag = d; activeCount++;
    if (image) { d.ghost = image; doc.body.appendChild(image.el); placeGhost(d); }
    win.addEventListener('pointermove', onMove, true);
    win.addEventListener('pointerup', onUp, true);
    win.addEventListener('pointercancel', onPointerCancel, true);
    win.addEventListener('keydown', onKey, true);
    win.addEventListener('blur', onAbort);
    tick();
    d.timer = setInterval(tick, overMs);
    return true;
  };

  const onDragStart = (e: Event): void => {
    if (!(env.isTrusted ? env.isTrusted(e) : e.isTrusted) || dispatched.has(e)) return;
    // Only app-owned drags: text selections, images and links (no draggable attribute) stay native.
    const t = e.target;
    if (!(t instanceof win.HTMLElement) || t.getAttribute('draggable') !== 'true') return;
    begin(e as DragEvent);
  };
  win.addEventListener('dragstart', onDragStart, true);

  return {
    begin,
    cancel: () => { if (drag) finish(drag, false); },
    dispose: () => {
      if (drag) finish(drag, false);
      disarmEscape();
      win.removeEventListener('dragstart', onDragStart, true);
    },
  };
}

/**
 * The ONE install point (main.ts): the shim exists only in the DreamWeave edition, and `?dragshim=0` turns it
 * off. Anything else installs nothing, so the page's drags are exactly what they were.
 */
export function installDragShim(
  win: Window & typeof globalThis,
  search: string,
  dreamWeave: boolean,
  extra: Partial<Omit<PointerDragShimEnv, 'window'>> = {},
): PointerDragShim | null {
  if (!dreamWeave || !dragShimSwitchOn(search)) return null;
  return createPointerDragShim({ window: win, ...extra });
}
