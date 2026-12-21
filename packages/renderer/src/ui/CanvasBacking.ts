/**
 * BUG.ui-text-blank-iosurface-exhaustion (2026-10-03): 2D canvases default to
 * CPU backing (`willReadFrequently: true`).
 *
 * Chrome on macOS backs each accelerated 2D canvas with an IOSurface. The UI
 * draws its bitmap-font text into many small canvases and makes new ones as
 * text changes (vitals tick every few seconds; raising stats re-renders rows),
 * so live and not-yet-collected canvases pile up. When the GPU process runs out
 * of IOSurfaces ("Failed to allocate IOSurface of size 18x16" in chrome://gpu),
 * new canvases get no backing ("ProduceSkia … non-existent mailbox"): every
 * label goes blank, and the compositor starves until the 3D view greys out.
 * CPU-backed canvases were meant never to take an IOSurface. Prod 2026-12-20
 * says they still do while they are drawn and alive (the same small sizes fail
 * to allocate, and they get contextlost at a GPU reset), so the count of live
 * canvases is bounded too: see releaseCanvas / trackTextCanvas below, and each
 * is drawn again after such a loss (installCanvasRestore, at the end). These
 * are small, so software raster costs nothing visible, and getImageData /
 * texture uploads get faster.
 *
 * A caller that really wants an accelerated canvas passes
 * `{ willReadFrequently: false }` explicitly.
 */
type GetContext = (this: HTMLCanvasElement, id: string, options?: unknown) => unknown;

const INSTALLED = Symbol.for('acjs.cpuBacked2dCanvases');

/** Make '2d' contexts on `proto` default to willReadFrequently: true. Idempotent. Returns false if already installed. */
type Patchable = { getContext: GetContext } & Record<symbol, unknown>;
export function installCpuBacked2dCanvases(proto: Patchable =
  ((globalThis as unknown as { HTMLCanvasElement?: { prototype: unknown } }).HTMLCanvasElement?.prototype ?? {}) as Patchable): boolean {
  if (typeof proto.getContext !== 'function' || proto[INSTALLED]) return false;
  const original = proto.getContext;
  proto.getContext = function (this: HTMLCanvasElement, id: string, options?: unknown) {
    if (id === '2d') {
      const o = (options && typeof options === 'object') ? options as Record<string, unknown> : {};
      if (!('willReadFrequently' in o)) return original.call(this, id, { ...o, willReadFrequently: true });
    }
    return original.call(this, id, options);
  };
  proto[INSTALLED] = true;
  return true;
}

/**
 * BUG.text-canvas-backing-churn (2026-12-20) — a canvas the page is done with
 * gives its backing back at once.
 *
 * CPU-backed or not, Chrome on macOS still gives a drawn 2D canvas a GPU
 * shared image (an IOSurface) while GPU compositing is on: prod's chrome://gpu
 * logs "Failed to allocate IOSurface of size 7x18 / 115x16 / 364x16 …" by the
 * hundred right before the GPU process dies, sizes that are this UI's
 * bitmap-font labels. The UI replaces text by making a new canvas and dropping
 * the old one, and rebuilds whole panels the same way, so the dropped canvases
 * kept their backing until a garbage collection, which a hidden tab rarely
 * runs. A 0 x 0 canvas holds none.
 */
type Sizable = { width: number; height: number };

/** Drop `canvas`'s backing store now (0 x 0). For a canvas nothing will draw from or show again. */
export function releaseCanvas(canvas: Sizable | null | undefined): void {
  if (!canvas) return;
  try { canvas.width = 0; canvas.height = 0; } catch { /* a canvas that cannot resize keeps its backing */ }
}

/** What the page knows of one text canvas without holding it: the collection callback gets this, never the canvas. */
interface TextCanvasState { retired: boolean }
/** Draws a canvas again. Returning false says "not drawn yet" (its font is rebuilding): retryUnfinishedCanvasRedraws runs it again. */
export type CanvasRedraw = () => void | boolean;
interface TextCanvas { redraw: CanvasRedraw; state: TextCanvasState; /** lossEpoch when it was last drawn. */ epoch: number }
const textCanvases = new WeakMap<object, TextCanvas>();
const counts = { tracked: 0, retired: 0, revived: 0 };
/**
 * TELEM.text-canvas-counts — text canvases that hold a backing now: made and
 * neither retired nor collected, in the document or not. Each is one GPU
 * shared image on Chrome for macOS, so this is the number that climbed to the
 * GPU process's surface limit. Kept by counting (a canvas made, retired,
 * revived, collected); nothing walks the DOM for it.
 */
let backed = 0;
let backedPeak = 0;

/** A tracked canvas was garbage-collected (the FinalizationRegistry's callback; exported for tests). */
export function noteTextCanvasCollected(state: { retired: boolean }): void {
  if (state.retired) return;
  state.retired = true; // counted out once
  if (backed > 0) backed--;
}
type Registry = { register(target: object, held: TextCanvasState): void };
const collected: Registry | null = (() => {
  const Ctor = (globalThis as { FinalizationRegistry?: new (cb: (held: TextCanvasState) => void) => Registry }).FinalizationRegistry;
  return typeof Ctor === 'function' ? new Ctor(noteTextCanvasCollected) : null;
})();

function nowBacked(): void {
  backed++;
  if (backed > backedPeak) backedPeak = backed;
}

/**
 * Register a text canvas with the one function that sizes and draws it.
 * While the canvas is out of the document its backing is released
 * (retireRemovedTextCanvases); `redraw` draws it again if it comes back.
 */
export function trackTextCanvas<T extends object>(canvas: T, redraw: CanvasRedraw): T {
  const had = textCanvases.get(canvas);
  if (had) {
    // Registered again (drawn afresh by its owner): it holds a backing again.
    if (had.state.retired) { had.state.retired = false; nowBacked(); }
    had.redraw = redraw;
    had.epoch = lossEpoch;
    return canvas;
  }
  counts.tracked++;
  const state: TextCanvasState = { retired: false };
  textCanvases.set(canvas, { redraw, state, epoch: lossEpoch });
  nowBacked();
  // `state` never refers to the canvas, so the registry does not keep it alive.
  collected?.register(canvas, state);
  return canvas;
}

/**
 * Text canvases registered, retired (backing released on leaving the document) and revived (redrawn on coming
 * back), all running totals; `backed` = those holding a backing now, attached or not (without a
 * FinalizationRegistry, a collected canvas stays counted); `backedPeak` = its highest value since the last
 * takeTextCanvasBackedPeak. Probes, tests and the resource beat.
 */
export function textCanvasCounts(): { tracked: number; retired: number; revived: number; backed: number; backedPeak: number } {
  return { ...counts, backed, backedPeak };
}

/** The highest `backed` since the last call (or page load); the next peak starts from the count now. One reader: the resource beat. */
export function takeTextCanvasBackedPeak(): number {
  const peak = backedPeak;
  backedPeak = backed;
  return peak;
}

type NodeLike = { nodeType?: number; nodeName?: string; isConnected?: boolean; querySelectorAll?: (sel: string) => Iterable<unknown> };

function collectTextCanvases(node: NodeLike, into: Set<object>): void {
  if (!node || node.nodeType !== 1) return;
  if (textCanvases.has(node)) into.add(node);
  if (typeof node.querySelectorAll !== 'function' || String(node.nodeName).toUpperCase() === 'CANVAS') return;
  for (const c of node.querySelectorAll('canvas')) if (textCanvases.has(c as object)) into.add(c as object);
}

/**
 * Settle every registered text canvas under `nodes` (subtrees just added to
 * or removed from the document) by where it is NOW: out of the document, its
 * backing is released; back in after that, it is drawn again. A subtree only
 * moved (removed and re-added) is left alone. Returns how many changed.
 */
export function settleTextCanvases(nodes: Iterable<unknown>): number {
  const touched = new Set<object>();
  for (const n of nodes) collectTextCanvases(n as NodeLike, touched);
  let changed = 0;
  for (const canvas of touched) {
    const entry = textCanvases.get(canvas)!;
    const connected = (canvas as NodeLike).isConnected === true;
    if (!connected && !entry.state.retired) {
      entry.state.retired = true;
      if (backed > 0) backed--;
      // Out of the document its restore event never reaches the window: coming back draws it anyway.
      forgetLoss(canvas);
      releaseCanvas(canvas as Sizable);
      counts.retired++;
      changed++;
    } else if (connected && entry.state.retired) {
      entry.state.retired = false;
      nowBacked();
      redrawCanvas(canvas);
      counts.revived++;
      changed++;
    } else if (connected && entry.epoch !== lossEpoch && !lostCanvases.has(canvas)) {
      // Drawn before a 2D context loss it sat out of the document for (so neither event was seen here), and
      // never retired: it comes in blank. One redraw.
      redrawCanvas(canvas);
      restoreCounts.redrawn++;
      changed++;
    }
  }
  return changed;
}

type ObserverCtor = new (cb: (records: Array<{ addedNodes: Iterable<unknown>; removedNodes: Iterable<unknown> }>) => void) => { observe(target: unknown, opts: unknown): void };
const RETIRING = Symbol.for('acjs.textCanvasRetirement');

/**
 * Watch `doc` for subtrees leaving and entering it and settle their text
 * canvases (settleTextCanvases). A MutationObserver runs right after the
 * script that changed the DOM, hidden tab or not, so a panel rebuilt five
 * times in one burst never holds more than one build's canvases. Idempotent
 * per document; false where there is no MutationObserver or it is installed.
 */
export function installTextCanvasRetirement(
  doc: unknown = (globalThis as { document?: unknown }).document,
  Observer: ObserverCtor | undefined = (globalThis as { MutationObserver?: ObserverCtor }).MutationObserver,
): boolean {
  const d = doc as (Record<symbol, unknown> & { documentElement?: unknown }) | undefined;
  if (!d || !d.documentElement || typeof Observer !== 'function' || d[RETIRING]) return false;
  const observer = new Observer((records) => {
    const nodes: unknown[] = [];
    for (const r of records) {
      for (const n of r.removedNodes) nodes.push(n);
      for (const n of r.addedNodes) nodes.push(n);
    }
    settleTextCanvases(nodes);
  });
  observer.observe(d.documentElement, { childList: true, subtree: true });
  d[RETIRING] = true;
  return true;
}

/**
 * BUG.text-blank-after-gpu-crash (2026-12-21; OBS.canvas2d-lost-despite-cpu-backing) — a 2D canvas whose context
 * was lost and restored is drawn again.
 *
 * A GPU-process crash on Chrome for macOS sends `contextlost` to every drawn 2D canvas, CPU-backed or not, and
 * `contextrestored` when its context is usable again; the canvas comes back cleared. Labels the font heal repaints
 * (LayoutRenderer.repaintAllLabels, the chat logs) were fine because the heal makes new canvases. Every other
 * canvas that is drawn once and kept stayed blank: text runs GameUI places itself, the radar's coordinates, the
 * map, the offscreen figure views (measured: 97 inked before the crash, 90 after, the rest blank for good).
 *
 * One path for all of them: two capture-phase listeners on the window (the events do not bubble, but they are
 * captured), and the redraw each canvas was registered with: a text canvas's own (trackTextCanvas), or
 * onCanvasRestored's for a canvas that is not text. A canvas is redrawn once per loss, on ITS restore; a canvas
 * that was never lost is not touched, a retired (0 x 0) or detached one is not revived. A canvas out of the
 * document gets neither event here: a text canvas is redrawn when it comes back in (settleTextCanvases).
 */
const restoreRedraws = new WeakMap<object, CanvasRedraw>();
/** Canvases that got contextlost and no contextrestored yet. */
const lostCanvases = new WeakSet<object>();
/** Bumped at every 2D contextlost seen: a text canvas last drawn in an older epoch may have lost its pixels unseen. */
let lossEpoch = 0;
const restoreCounts = { lost: 0, redrawn: 0, unrestored: 0 };
/** Canvases whose redraw said "not yet" (false), for retryUnfinishedCanvasRedraws. */
let unfinished: Array<WeakRef<object>> = [];
const isUnfinished = new WeakSet<object>();

/** Counts the 2D context losses the page has seen: a canvas kept out of the document compares it to know its pixels may be gone. */
export function canvasLossEpoch(): number { return lossEpoch; }

/** Register the redraw of a kept canvas that is not a text canvas (a map, a figure view): run when its 2D context is restored. */
export function onCanvasRestored<T extends object>(canvas: T, redraw: CanvasRedraw): T {
  restoreRedraws.set(canvas, redraw);
  return canvas;
}

function forgetLoss(canvas: object): void {
  if (!lostCanvases.delete(canvas)) return;
  if (restoreCounts.unrestored > 0) restoreCounts.unrestored--;
}

/** Run `canvas`'s registered redraw if it is in the document and not retired. True when it ran. */
function redrawCanvas(canvas: object): boolean {
  const text = textCanvases.get(canvas);
  const redraw = text ? text.redraw : restoreRedraws.get(canvas);
  if (!redraw || text?.state.retired || (canvas as NodeLike).isConnected !== true) return false;
  if (text) text.epoch = lossEpoch;
  let done: void | boolean = true;
  try { done = redraw(); } catch (e) { console.warn('[AC] canvas redraw failed:', e); }
  if (done === false && !isUnfinished.has(canvas) && typeof WeakRef === 'function') {
    isUnfinished.add(canvas);
    unfinished.push(new WeakRef(canvas));
  }
  return true;
}

/**
 * One 2D context event on `target` (the window's capture listeners; exported for tests). `contextlost` on a
 * registered canvas is remembered; its `contextrestored` redraws it, once. Returns true when a redraw ran.
 */
export function canvasContextEvent(type: string, target: unknown): boolean {
  const canvas = target as object | null;
  if (!canvas || typeof canvas !== 'object') return false;
  if (type === 'contextlost') {
    lossEpoch++;
    if ((textCanvases.has(canvas) || restoreRedraws.has(canvas)) && !lostCanvases.has(canvas)) {
      lostCanvases.add(canvas);
      restoreCounts.lost++;
      restoreCounts.unrestored++;
    }
    return false;
  }
  if (type !== 'contextrestored' || !lostCanvases.has(canvas)) return false;
  forgetLoss(canvas);
  if (!redrawCanvas(canvas)) return false;
  restoreCounts.redrawn++;
  return true;
}

/**
 * Run again the redraws that answered "not yet" (a text canvas restored while its font's sheets were still
 * rebuilding). ACFontRenderer calls this when a font heals. Returns how many ran.
 */
export function retryUnfinishedCanvasRedraws(): number {
  if (!unfinished.length) return 0;
  const again = unfinished;
  unfinished = [];
  let n = 0;
  for (const ref of again) {
    const canvas = ref.deref();
    if (!canvas) continue;
    isUnfinished.delete(canvas);
    if (redrawCanvas(canvas)) n++;
  }
  return n;
}

/**
 * Registered canvases that lost a 2D context (`lost`), redraws run for a restore (`redrawn`), canvases lost with
 * no restore seen yet (`unrestored`: above 0 long after a loss means the browser never restored them, or they
 * left the document untracked) and redraws waiting on a font (`unfinished`). Running totals; probes and tests.
 */
export function canvasRestoreCounts(): { lost: number; redrawn: number; unrestored: number; unfinished: number } {
  return { ...restoreCounts, unfinished: unfinished.length };
}

type EventWindow = { addEventListener(type: string, listener: (e: { target: unknown }) => void, capture: boolean): void } & Record<symbol, unknown>;
const RESTORING = Symbol.for('acjs.canvasRestore');

/** Listen on `win` (capture) for 2D context losses and restores of registered canvases. Idempotent per window. */
export function installCanvasRestore(win: unknown = (globalThis as { window?: unknown }).window): boolean {
  const w = win as EventWindow | undefined;
  if (!w || typeof w.addEventListener !== 'function' || w[RESTORING]) return false;
  for (const type of ['contextlost', 'contextrestored']) w.addEventListener(type, (e) => { canvasContextEvent(type, e.target); }, true);
  w[RESTORING] = true;
  return true;
}
