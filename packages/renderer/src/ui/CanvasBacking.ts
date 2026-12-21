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
 * canvases is bounded too: see releaseCanvas / trackTextCanvas below. These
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

interface TextCanvas { redraw: () => void; retired: boolean }
const textCanvases = new WeakMap<object, TextCanvas>();
const counts = { tracked: 0, retired: 0, revived: 0 };

/**
 * Register a text canvas with the one function that sizes and draws it.
 * While the canvas is out of the document its backing is released
 * (retireRemovedTextCanvases); `redraw` draws it again if it comes back.
 */
export function trackTextCanvas<T extends object>(canvas: T, redraw: () => void): T {
  if (!textCanvases.has(canvas)) counts.tracked++;
  textCanvases.set(canvas, { redraw, retired: false });
  return canvas;
}

/** Text canvases registered, retired (backing released on leaving the document) and revived (redrawn on coming back): probes and tests. */
export function textCanvasCounts(): { tracked: number; retired: number; revived: number } {
  return { ...counts };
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
    if (!connected && !entry.retired) {
      entry.retired = true;
      releaseCanvas(canvas as Sizable);
      counts.retired++;
      changed++;
    } else if (connected && entry.retired) {
      entry.retired = false;
      try { entry.redraw(); } catch (e) { console.warn('[AC] text canvas redraw failed:', e); }
      counts.revived++;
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
