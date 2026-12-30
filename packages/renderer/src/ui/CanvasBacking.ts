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

/**
 * Drop `canvas`'s backing store now (0 x 0). For a canvas nothing will draw from or show again. A registered
 * canvas (trackTextCanvas / trackViewCanvas) is counted out as retired, and is drawn again by its own function
 * if it ever comes back into the document.
 */
export function releaseCanvas(canvas: Sizable | null | undefined): void {
  if (!canvas) return;
  const entry = textCanvases.get(canvas);
  if (entry && !entry.state.retired) {
    if (!entry.state.text && (canvas.width > 0 || canvas.height > 0)) entry.size = { width: canvas.width, height: canvas.height };
    entry.state.retired = true;
    backedLess(entry.state.text);
    (entry.state.text ? counts : viewCounts).retired++;
    forgetLoss(canvas);
  }
  try { canvas.width = 0; canvas.height = 0; } catch { /* a canvas that cannot resize keeps its backing */ }
}

/**
 * What the page knows of one registered canvas without holding it: the collection callback gets this, never the
 * canvas. `text`: a DAT-font or VVS text canvas (trackTextCanvas); false: a view (trackViewCanvas).
 */
interface TextCanvasState { retired: boolean; text: boolean }
/** Draws a canvas again. Returning false says "not drawn yet" (its font is rebuilding): retryUnfinishedCanvasRedraws runs it again. */
export type CanvasRedraw = () => void | boolean;
interface TextCanvas {
  redraw: CanvasRedraw; state: TextCanvasState; /** lossEpoch when it was last drawn. */ epoch: number;
  /** A view canvas's size when its backing was released: put back before its redraw (a text canvas's redraw sizes it). */
  size?: { width: number; height: number };
  /** TELEM.text-canvas-loose-source — how it last came to hold a backing: made ('n'), drawn again by its owner while retired ('r'), or handed to a rebuild by keptTextCanvas ('k'). */
  how?: 'n' | 'r' | 'k';
}
/** Every registered canvas, text and view. */
const textCanvases = new WeakMap<object, TextCanvas>();
const counts = { tracked: 0, retired: 0, revived: 0 };
/** AUDIT.canvas2d-other-kinds — the same three totals for view canvases (trackViewCanvas), and those backed now. */
const viewCounts = { tracked: 0, retired: 0, revived: 0 };
let viewBacked = 0;
/**
 * TELEM.text-canvas-counts — text canvases that hold a backing now: made and
 * neither retired nor collected, in the document or not. Each is one GPU
 * shared image on Chrome for macOS, so this is the number that climbed to the
 * GPU process's surface limit. Kept by counting (a canvas made, retired,
 * revived, collected); nothing walks the DOM for it.
 */
let backed = 0;
let backedPeak = 0;
/** Text canvases collected while still backed since the last takeTextCanvasWindow (the window's `collected`). */
let collectedBacked = 0;

/** A tracked canvas was garbage-collected (the FinalizationRegistry's callback; exported for tests). */
export function noteTextCanvasCollected(state: { retired: boolean; text?: boolean }): void {
  if (state.retired) return;
  state.retired = true; // counted out once
  backedLess(state.text !== false);
  if (state.text !== false) collectedBacked++;
}
type Registry = { register(target: object, held: TextCanvasState): void };
const collected: Registry | null = (() => {
  const Ctor = (globalThis as { FinalizationRegistry?: new (cb: (held: TextCanvasState) => void) => Registry }).FinalizationRegistry;
  return typeof Ctor === 'function' ? new Ctor(noteTextCanvasCollected) : null;
})();

function nowBacked(text = true): void {
  if (!text) { viewBacked++; return; }
  backed++;
  if (backed > backedPeak) backedPeak = backed;
}

function backedLess(text: boolean): void {
  if (!text) { if (viewBacked > 0) viewBacked--; return; }
  if (backed > 0) backed--;
}

/**
 * Register a text canvas with the one function that sizes and draws it.
 * While the canvas is out of the document its backing is released
 * (retireRemovedTextCanvases); `redraw` draws it again if it comes back.
 */
export function trackTextCanvas<T extends object>(canvas: T, redraw: CanvasRedraw): T {
  return track(canvas, redraw, true);
}

/**
 * AUDIT.canvas2d-other-kinds (2026-12-21) — the same for a kept canvas that is not text: a 3D view copied into
 * a 2D canvas (examine, paperdoll, chargen, barber), the map, a plugin's map, the radar. These were dropped
 * to the garbage collector still backed, one per examine / panel open / chargen click, as the text canvases
 * were. Out of the document its backing is released; if it comes back it gets the size it had and `redraw`,
 * which must draw the whole canvas (it also runs when the canvas's 2D context is restored after a loss, as
 * onCanvasRestored's). Registering again (each render of a view does) only replaces the redraw.
 * Not counted with the text canvases: viewCanvasCounts.
 */
export function trackViewCanvas<T extends object>(canvas: T, redraw: CanvasRedraw): T {
  return track(canvas, redraw, false);
}

function track<T extends object>(canvas: T, redraw: CanvasRedraw, text: boolean): T {
  const had = textCanvases.get(canvas);
  if (had) {
    // Registered again (drawn afresh by its owner): it holds a backing again. A view's owner does not size it,
    // so a released view registered again while still 0 x 0 stays retired (settleTextCanvases revives it).
    if (had.state.retired && (text || (canvas as Partial<Sizable>).width !== 0 || (canvas as Partial<Sizable>).height !== 0)) {
      had.state.retired = false;
      had.size = undefined;
      had.how = 'r';
      nowBacked(had.state.text);
      if (had.state.text) noteUnattached(canvas);
    }
    had.redraw = redraw;
    had.epoch = lossEpoch;
    return canvas;
  }
  (text ? counts : viewCounts).tracked++;
  const state: TextCanvasState = { retired: false, text };
  textCanvases.set(canvas, { redraw, state, epoch: lossEpoch, how: 'n' });
  nowBacked(text);
  if (text) noteUnattached(canvas);
  // `state` never refers to the canvas, so the registry does not keep it alive.
  collected?.register(canvas, state);
  return canvas;
}

/**
 * BUG.automation-window-canvas-churn (2026-12-21) — the one way to change a text that is already drawn: keep the
 * canvas when it shows the same thing, else put a new one in its place.
 *
 * `sig` names everything the drawing depends on (the text, its colour, its font and wrap width). With `old`
 * drawn for the same `sig`, `old` comes back untouched: no canvas is made, and its tracking, its backing and
 * its own redraw (a 2D context restore, a font heal) stay as they were. Otherwise `make()` draws the new one;
 * it takes `old`'s place in the tree, its inline position and whatever data-* tags the caller had put on it,
 * and `old`'s backing is released at once (counted as retired). With no `old` it only makes and remembers.
 * A window that redraws on a timer draws its changing texts through this, so a second in which nothing it
 * shows changed makes nothing.
 */
const drawnAs = new WeakMap<object, string>();
type Replaceable = {
  style: Record<string, string>; dataset: Record<string, string | undefined>;
  replaceWith?: (next: never) => void; parentNode?: unknown;
};
const PLACE_STYLES = ['position', 'left', 'top', 'right', 'bottom'] as const;
export function keepOrReplaceTextCanvas<T extends object>(old: T | null | undefined, sig: string, make: () => T): T {
  if (old && drawnAs.get(old) === sig) return old;
  const next = make();
  drawnAs.set(next, sig);
  if (!old || (old as unknown) === next) return next;
  const from = old as unknown as Replaceable;
  const to = next as unknown as Replaceable;
  for (const p of PLACE_STYLES) if (from.style?.[p] && !to.style[p]) to.style[p] = from.style[p]!;
  for (const [k, v] of Object.entries(from.dataset ?? {})) if (v !== undefined && to.dataset[k] === undefined) to.dataset[k] = v;
  if (from.parentNode && typeof from.replaceWith === 'function') from.replaceWith(next as never);
  if (typeof (old as { getContext?: unknown }).getContext === 'function') releaseCanvas(old as unknown as Sizable);
  return next;
}

/**
 * PERF.char-panel-rebuilds (2026-12-21) — the same rule for a subtree that is rebuilt whole: a canvas of the old
 * build is kept wherever the new build draws the same thing.
 *
 * Prod's resource beat named the character panel (`l0x2100002e:e0x1000023d`) as the top text-canvas source of
 * ordinary play: it is rebuilt from nothing on every vital tick and twice per kill, and each rebuild drew every
 * one of its 80-122 texts into a new canvas though one or two had changed.
 *
 * `rebuildKeepingTextCanvases(old, build)` runs `build` (which removes `old` from the document and makes its
 * replacement) with `old`'s text canvases on offer, by the signature each was drawn for. The drawing code asks
 * `keptTextCanvas(sig)` before it makes a canvas and records what it made with `noteTextCanvasSig`: the same
 * `sig` (drawnAs, as keepOrReplaceTextCanvas) means the same pixels, so the old canvas is handed over as it was
 * made (its width and height attributes only: the style, class and data-* tags its last owner put on it are
 * taken off, and the new owner puts on its own) and no canvas is made. Everything else of the rebuild (the
 * tree, the listeners, the placement) is built as before, so nothing can go stale: a text that changed has a
 * different `sig` and is drawn anew.
 *
 * Never handed over: a canvas that is retired, one drawn before a 2D context loss (CanvasBacking's lossEpoch),
 * one that lost its context and was not restored and redrawn yet, one whose last redraw is still waiting on its
 * font, and one a keepOrReplaceTextCanvas slot owns (that call's `sig` replaces the drawing code's). For those
 * the rebuild draws a new canvas, as it always did. A kept canvas keeps its tracking: its own redraw (the same
 * drawing, by the same `sig`) runs on a context restore or on coming back into the document, as before.
 * Scopes nest; an inner scope's miss looks in the outer ones.
 */
const offered: Array<Map<string, object[]>> = [];
const keptCounts = { kept: 0 };

/** Whether `canvas` still shows what it was drawn for (see above). */
function stillDrawn(canvas: object): boolean {
  const entry = textCanvases.get(canvas);
  return !!entry && entry.state.text && !entry.state.retired && entry.epoch === lossEpoch
    && !lostCanvases.has(canvas) && !isUnfinished.has(canvas);
}

/**
 * Run `build` with the text canvases under `old` (a node, several, or none) on offer to keptTextCanvas.
 * `build` is the whole synchronous rebuild, the removal of `old` included; its result is returned.
 */
export function rebuildKeepingTextCanvases<R>(old: unknown, build: () => R): R {
  const pool = new Map<string, object[]>();
  const found = new Set<object>();
  const roots = old && typeof (old as Iterable<unknown>)[Symbol.iterator] === 'function' && (old as NodeLike).nodeType === undefined
    ? old as Iterable<unknown> : [old];
  for (const root of roots) if (root) collectTextCanvases(root as NodeLike, found);
  for (const canvas of found) {
    const sig = drawnAs.get(canvas);
    if (sig === undefined || !stillDrawn(canvas)) continue;
    const same = pool.get(sig);
    if (same) same.push(canvas); else pool.set(sig, [canvas]);
  }
  offered.push(pool);
  try { return build(); } finally { offered.splice(offered.lastIndexOf(pool), 1); }
}

type Adoptable = { getAttributeNames?: () => string[]; removeAttribute?: (name: string) => void; remove?: () => void };

/**
 * A canvas of the subtree being rebuilt that was drawn for `sig`, as its maker left it (out of the tree, no
 * attribute but its size), or null: then the caller makes one and records it with noteTextCanvasSig. Null
 * outside rebuildKeepingTextCanvases. Each canvas is handed over once.
 */
export function keptTextCanvas<T extends object>(sig: string): T | null {
  for (let i = offered.length - 1; i >= 0; i--) {
    const same = offered[i].get(sig);
    while (same && same.length > 0) {
      const canvas = same.shift()!;
      // Checked again: an earlier step of this rebuild may have released it, or a context loss come between.
      if (drawnAs.get(canvas) !== sig || !stillDrawn(canvas)) continue;
      const el = canvas as Adoptable;
      if (typeof el.getAttributeNames === 'function' && typeof el.removeAttribute === 'function') {
        for (const name of el.getAttributeNames()) if (name !== 'width' && name !== 'height') el.removeAttribute(name);
      }
      if (typeof el.remove === 'function') el.remove();
      // Out of the tree until its new owner attaches it: watched like a new canvas, so a rebuild that is never
      // attached (a window redrawn while detached) shows in the loose count, marked 'k'.
      textCanvases.get(canvas)!.how = 'k';
      noteUnattached(canvas);
      keptCounts.kept++;
      return canvas as T;
    }
  }
  return null;
}

/** Record that `canvas` was just made and drawn for `sig` by the drawing code (what keptTextCanvas matches). */
export function noteTextCanvasSig(canvas: object, sig: string): void {
  drawnAs.set(canvas, sig);
}

/** Text canvases a rebuild kept in place of making one (a running total). Probes and tests. */
export function keptTextCanvasCount(): number { return keptCounts.kept; }

/**
 * View canvases registered, retired and revived (running totals) and those holding a backing now, in the
 * document or not. The resource beat's `viewCanvases`; probes and tests.
 */
export function viewCanvasCounts(): { tracked: number; retired: number; revived: number; backed: number } {
  return { ...viewCounts, backed: viewBacked };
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
 * `retiredInto` (the observer's burst count) gets the canvases this call retired.
 */
export function settleTextCanvases(nodes: Iterable<unknown>, retiredInto?: object[]): number {
  const touched = new Set<object>();
  for (const n of nodes) collectTextCanvases(n as NodeLike, touched);
  let changed = 0;
  for (const canvas of touched) {
    const entry = textCanvases.get(canvas)!;
    const connected = (canvas as NodeLike).isConnected === true;
    const text = entry.state.text;
    if (!connected && !entry.state.retired) {
      // Counts it out, remembers a view's size, and forgets a loss (out of the document its restore event never
      // reaches the window: coming back draws it anyway).
      releaseCanvas(canvas as Sizable);
      if (text) retiredInto?.push(canvas);
      changed++;
    } else if (connected && entry.state.retired) {
      entry.state.retired = false;
      nowBacked(text);
      const size = entry.size;
      if (size) { entry.size = undefined; (canvas as Sizable).width = size.width; (canvas as Sizable).height = size.height; }
      redrawCanvas(canvas);
      (text ? counts : viewCounts).revived++;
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

/**
 * TELEM.text-canvas-peak-source (2026-12-21; telemetry only) — where a high text-canvas count comes from.
 *
 * `backedPeak` is bumped as each canvas is made, so a panel rebuilt 100 times inside one script task reads as
 * 100 builds held, though the observer retires 99 of them before the browser can paint. Three more readings
 * tell a one-task burst from a pile-up and say whose canvases they were:
 *  - the SETTLED peak: the highest `backed` at a moment nothing is left to retire: right after the observer
 *    settled a delivery, at the top of an animation frame (noteTextCanvasFrame: every earlier task's removals
 *    are delivered by then) and at the beat's own read;
 *  - LOOSE canvases: backed and not in the document at such a moment (made and never attached, or drawn again
 *    by their owner while detached). No removal record ever names them, so only a garbage collection frees
 *    their backing: the shape of BUG.text-canvas-backing-churn. Held as WeakRefs from when they are made until
 *    they are first seen attached, retired or collected; counted at most once a second, at a frame's top, and
 *    at the beat (sampled, so a loose peak between two samples is missed);
 *  - the largest single settle of the window (canvases retired by one observer delivery) and the UI that
 *    owned them, and the UI holding the most backed canvases when the settled peak was set.
 * A label is built from element ids, data-panel / data-layout-id / data-element-id values, data-* attribute
 * names and class names only (ownerLabel): never text content. Nothing here holds a canvas strongly past the
 * call that reads it.
 */
let settledPeak = 0;
/** The settled count `peakAt` was read at: it is read again only once the peak has grown by a quarter. */
let peakAtCount = 0;
let peakAt: string | null = null;
let burst = 0;
let burstAt: string | null = null;
/** Canvases made (or backed again while retired) and not yet seen attached, retired or collected. */
let unattached: Array<WeakRef<object>> = [];
let compactAt = 4096;
let loose = 0;
let loosePeak = 0;
/** TELEM.text-canvas-loose-source — who the loose canvases were at the scan that set `loosePeak` (looseOwner). */
let looseAt: string | null = null;
let looseAtPct: number | null = null;
/** The loose count `looseAt` was read at: it is read again only once the count has grown by a quarter. */
let looseAtCount = 0;
let looseScanAt = -Infinity;
let watchedDoc: { querySelectorAll?: (sel: string) => Iterable<unknown> } | null = null;
/** A settled peak below this carries no `peakAt`; a settle below TEXT_CANVAS_BURST_LABEL_FLOOR no `burstAt`. */
export const TEXT_CANVAS_PEAK_LABEL_FLOOR = 500;
export const TEXT_CANVAS_BURST_LABEL_FLOOR = 32;
/** A loose count below this carries no `looseAt`. */
export const TEXT_CANVAS_LOOSE_LABEL_FLOOR = 64;
const LOOSE_SCAN_MS = 1000;
const LABEL_SAMPLE = 64;
const LABEL_MAX = 40;

function noteUnattached(canvas: object): void {
  if (typeof WeakRef !== 'function') return;
  unattached.push(new WeakRef(canvas));
  // No frame for a long time (a hidden tab): drop the attached and retired ones so the list stays bounded.
  if (unattached.length >= compactAt) scanLoose(false);
}

/** Count the loose canvases and forget every other entry. O(canvases made since the last scan + loose ones). */
function scanLoose(settled: boolean): void {
  const keep: Array<WeakRef<object>> = [];
  const seen = new Set<object>(); // this call only
  for (const ref of unattached) {
    const canvas = ref.deref();
    if (!canvas || seen.has(canvas)) continue;
    const entry = textCanvases.get(canvas);
    if (!entry || !entry.state.text || entry.state.retired || (canvas as NodeLike).isConnected === true) continue;
    seen.add(canvas);
    keep.push(ref);
  }
  unattached = keep;
  compactAt = Math.max(4096, keep.length * 2 + 1024);
  loose = keep.length;
  if (settled && loose > loosePeak) {
    loosePeak = loose;
    if (loose >= TEXT_CANVAS_LOOSE_LABEL_FLOOR && loose >= looseAtCount * 1.25) readLooseOwner();
  }
}

/**
 * TELEM.text-canvas-loose-source (2026-12-22; telemetry only) — WHO the loose canvases are. Prod's beats gave a
 * count (one macro player's page went 12 -> 492 -> 1,332 loose in two beats; others sat at 450-490 for hours)
 * and nothing that named the code making them.
 *
 * The label of the commonest group among up to LABEL_SAMPLE of the loose canvases, evenly spaced over the list
 * scanLoose just rebuilt (oldest first), as `<how>:<where>`, at most LABEL_MAX characters:
 *  - how: `n` made and never attached, `r` drawn again by its owner after its backing was released (a redraw of
 *    a tree that is out of the document), `k` handed to a rebuild by keptTextCanvas and not attached since;
 *  - where: ownerLabel over the canvas's DETACHED ancestors (the window, panel or layout element it was built
 *    into, else `top-` and its highest named one), prefixed `bare:` when the canvas has no parent at all (a
 *    canvas kept in a cache or a variable and drawn from, never placed in a tree); when no ancestor names it, `tree:` or `bare:` and what the canvas's
 *    own tags say it is (`vvs-10` = automation text at 10 px, `font-<DAT font id>` / `font-chat`, `wrap`,
 *    `acfont`, else `canvas`).
 * Identifiers the code wrote only, never text content. Each canvas is dereferenced inside this call and no
 * reference outlives it. O(sample).
 */
function readLooseOwner(): void {
  looseAtCount = loose;
  try {
    const stride = Math.max(1, Math.ceil(unattached.length / LABEL_SAMPLE));
    const tally = new Map<string, number>();
    let sampled = 0;
    let best: string | null = null;
    let bestN = 0;
    for (let i = 0; i < unattached.length; i += stride) {
      const canvas = unattached[i].deref();
      if (!canvas) continue;
      sampled++;
      const label = looseLabel(canvas);
      const n = (tally.get(label) ?? 0) + 1;
      tally.set(label, n);
      if (n > bestN) { best = label; bestN = n; }
    }
    looseAt = best;
    looseAtPct = best ? Math.round((bestN * 100) / sampled) : null;
  } catch { looseAt = null; looseAtPct = null; }
}

function looseLabel(canvas: object): string {
  const node = canvas as OwnerNode;
  const how = textCanvases.get(canvas)?.how ?? 'n';
  const bare = !node.parentNode;
  const owner = ownerLabel(canvas, undefined, true);
  let where: string;
  if (owner) where = bare ? `bare:${owner}` : owner;
  else {
    const attr = (name: string): string | null => (typeof node.getAttribute === 'function' ? node.getAttribute(name) : null);
    const vvs = attr('data-vvs-text');
    const font = attr('data-ac-font');
    const own = vvs !== null ? `vvs-${vvs}` : font !== null ? `font-${font}`
      : attr('data-ac-wrap-text') !== null ? 'wrap' : attr('data-ac-run-text') !== null ? 'acfont' : 'canvas';
    where = `${bare ? 'bare' : 'tree'}:${own}`;
  }
  return `${how}:${where}`.replace(/[^A-Za-z0-9_#.:-]/g, '_').slice(0, LABEL_MAX);
}

type OwnerNode = {
  nodeType?: number; parentNode?: unknown;
  getAttribute?: (name: string) => string | null; getAttributeNames?: () => string[];
};

/** The other plugin windows' root attributes, by name only (a meta view's value is the player's text). */
const WINDOW_ATTRS = new Set(['data-vtank-window', 'data-vtank-dialog', 'data-meta-view', 'data-ub-map-window', 'data-ub-map-bare']);

/**
 * A short name for the UI a canvas sits in, from identifiers the code wrote: the nearest ancestor with an id
 * (`#hud-chat`), a panel or layout root (`p0x21000031`, `l0x…`) or an automation window (`automation-panel`,
 * `vtank-window`, `vtank-aux-history`, `floaty-chat-2`: the attribute's name, and for the last two its key),
 * then what is nearest the canvas: a layout element id (`e0x1000004a`), else a data-* attribute's NAME, else a
 * class. `resume` carries a removed subtree's root on to the parent it was removed from. `looseTree` (a canvas
 * out of the document): a tree with none of those roots, as an old build cut out of its window is, goes by its
 * highest named ancestor, `top-<attribute>`; a cache that marks its canvases (data-text-cache) is `cache-<its
 * name>`. Null when nothing names it.
 */
function ownerLabel(canvas: object, resume?: Map<unknown, unknown>, looseTree = false): string | null {
  let root: string | null = null;
  let top: string | null = null;
  let nearEl: string | null = null;
  let nearData: string | null = null;
  let nearCls: string | null = null;
  let node: OwnerNode | null = canvas as OwnerNode;
  for (let depth = 0; depth < 48 && node && !root; depth++) {
    if (node.nodeType === 1 && typeof node.getAttribute === 'function') {
      const above = depth > 0;
      const id = above ? node.getAttribute('id') : null;
      const panel = above && !id ? node.getAttribute('data-panel') : null;
      const layout = above && !id && !panel ? node.getAttribute('data-layout-id') : null;
      if (id) root = `#${id}`;
      else if (panel) root = `p${panel}`;
      else if (layout) root = `l${layout}`;
      else {
        for (const name of node.getAttributeNames?.() ?? []) {
          if (!name.startsWith('data-') || name.startsWith('data-ac-') || name === 'data-element-id') continue;
          if (above && (name.startsWith('data-automation-') || WINDOW_ATTRS.has(name))) { root = name.slice(5); break; }
          // The two window attributes whose VALUE is a key the code wrote (openVTankAux's key, the floaty chat's index).
          if (above && (name === 'data-vtank-aux' || name === 'data-floaty-chat')) { root = `${name.slice(5)}-${node.getAttribute(name) ?? ''}`; break; }
          if (!above && name === 'data-text-cache') { root = `cache-${node.getAttribute(name) ?? ''}`; continue; }
          nearData ??= name.slice(5);
        }
        // The highest named ancestor so far. data-vtank's value is a part's name the code wrote (`window`); no other value is read.
        const own = above && looseTree ? (node.getAttributeNames?.() ?? []).find((n) => n.startsWith('data-') && !n.startsWith('data-ac-') && n !== 'data-element-id') : undefined;
        if (own) top = own === 'data-vtank' ? `vtank-${node.getAttribute(own) ?? ''}` : own.slice(5);
        if (above && !nearEl) { const e = node.getAttribute('data-element-id'); if (e) nearEl = `e${e}`; }
        if (above && !nearCls) {
          const cls = (node.getAttribute('class') ?? '').split(/\s+/).find((c) => c && c !== 'layout-text');
          if (cls) nearCls = `.${cls}`;
        }
      }
    }
    node = ((node.parentNode ?? resume?.get(node)) as OwnerNode | null | undefined) ?? null;
  }
  if (!root && top) root = `top-${top}`;
  const near = nearEl ?? nearData ?? nearCls;
  const label = root && near ? `${root}:${near}` : root ?? near;
  return label ? label.replace(/[^A-Za-z0-9_#.:-]/g, '_').slice(0, LABEL_MAX) : null;
}

/** The commonest ownerLabel among up to LABEL_SAMPLE of `canvases`, evenly spaced. */
function commonestOwner(canvases: object[], resume?: Map<unknown, unknown>): string | null {
  const stride = Math.max(1, Math.ceil(canvases.length / LABEL_SAMPLE));
  const tally = new Map<string, number>();
  let best: string | null = null;
  let bestN = 0;
  for (let i = 0; i < canvases.length; i += stride) {
    const label = ownerLabel(canvases[i], resume);
    if (!label) continue;
    const n = (tally.get(label) ?? 0) + 1;
    tally.set(label, n);
    if (n > bestN) { best = label; bestN = n; }
  }
  return best;
}

/** Who holds the backed canvases now: `loose` when most are out of the document, else the commonest owner in it. */
function backedOwner(): string | null {
  scanLoose(false);
  const inDoc: object[] = [];
  if (typeof watchedDoc?.querySelectorAll === 'function') {
    for (const c of watchedDoc.querySelectorAll('canvas')) {
      const entry = textCanvases.get(c as object);
      if (entry && entry.state.text && !entry.state.retired) inDoc.push(c as object);
    }
  }
  return loose > inDoc.length ? 'loose' : commonestOwner(inDoc);
}

/** A moment with nothing left to retire: `backed` now is what the page really holds. One comparison, almost always. */
function noteSettled(): void {
  if (backed <= settledPeak) return;
  settledPeak = backed;
  if (backed < TEXT_CANVAS_PEAK_LABEL_FLOOR || backed < peakAtCount * 1.25) return;
  peakAtCount = backed;
  try { peakAt = backedOwner(); } catch { peakAt = null; }
}

/**
 * The top of an animation frame (main.ts animate, before anything else runs): every earlier task's DOM changes
 * have been settled, so the count is a settled one. Also counts the loose canvases, at most once a second.
 * Cost per frame: two comparisons; the loose count is O(canvases made since the last one + loose ones).
 */
export function noteTextCanvasFrame(now: number): void {
  noteSettled();
  if (now >= looseScanAt && now - looseScanAt < LOOSE_SCAN_MS) return;
  looseScanAt = now;
  scanLoose(true);
}

export interface TextCanvasWindow {
  /** The highest settled `backed` since the last take (never below `backed` now). */
  settledPeak: number;
  /** Backed canvases out of the document now, and the most counted at once since the last take; null without WeakRef. */
  loose: number | null;
  loosePeak: number | null;
  /** The most canvases one observer delivery retired since the last take, and their owner (null below the floor). */
  burst: number;
  burstAt: string | null;
  /** The owner of most backed canvases when the settled peak was set (null below the floor). */
  peakAt: string | null;
  /**
   * TELEM.text-canvas-loose-source — the commonest group of loose canvases at the scan that set `loosePeak`, as
   * `<how>:<where>` (readLooseOwner), and its share of the sample in percent. Null below TEXT_CANVAS_LOOSE_LABEL_FLOOR.
   */
  looseAt: string | null;
  looseAtPct: number | null;
  /** Text canvases the garbage collector took while still backed since the last take (loose ones it freed); null without a FinalizationRegistry. */
  collected: number | null;
}

/**
 * The window's readings, and the start of the next window. The caller is at a settled moment itself (the
 * resource beat: a timer's or an event's own task), so the count now is one more settled sample.
 */
export function takeTextCanvasWindow(): TextCanvasWindow {
  noteSettled();
  scanLoose(true);
  const weak = typeof WeakRef === 'function';
  // A plateau that never set a new peak in this window is named too.
  if (weak && looseAt === null && loose >= TEXT_CANVAS_LOOSE_LABEL_FLOOR) readLooseOwner();
  const out: TextCanvasWindow = {
    settledPeak, loose: weak ? loose : null, loosePeak: weak ? loosePeak : null, burst, burstAt, peakAt,
    looseAt: weak ? looseAt : null, looseAtPct: weak ? looseAtPct : null, collected: collected ? collectedBacked : null,
  };
  looseAt = null;
  looseAtPct = null;
  looseAtCount = 0;
  collectedBacked = 0;
  settledPeak = backed;
  peakAtCount = 0;
  peakAt = null;
  burst = 0;
  burstAt = null;
  loosePeak = loose;
  return out;
}

type MutationLike = { addedNodes: Iterable<unknown>; removedNodes: Iterable<unknown>; target?: unknown };
type ObserverCtor = new (cb: (records: MutationLike[]) => void) => { observe(target: unknown, opts: unknown): void };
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
    const retiredNow: object[] = []; // this delivery only
    settleTextCanvases(nodes, retiredNow);
    // TELEM.text-canvas-peak-source — counters only from here on.
    if (retiredNow.length > burst) {
      burst = retiredNow.length;
      burstAt = null;
      if (burst >= TEXT_CANVAS_BURST_LABEL_FLOOR) {
        try {
          const from = new Map<unknown, unknown>();
          for (const r of records) for (const n of r.removedNodes) from.set(n, r.target);
          burstAt = commonestOwner(retiredNow, from);
        } catch { burstAt = null; }
      }
    }
    noteSettled();
  });
  observer.observe(d.documentElement, { childList: true, subtree: true });
  d[RETIRING] = true;
  watchedDoc = d as { querySelectorAll?: (sel: string) => Iterable<unknown> };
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
