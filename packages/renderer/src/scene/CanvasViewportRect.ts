/**
 * PERF.frame-loop-layout-reads — the game canvas's place in the viewport,
 * read once and kept until something can have moved it.
 *
 * The frame loop needs the canvas rect twice a frame (the mouse-over find's
 * pointer → NDC, the target indicator's placement). `getBoundingClientRect`
 * makes the browser bring layout up to date on the spot, so any style the
 * frame had already written (HUD meters, panels, the indicator itself) was
 * laid out synchronously, every frame. The rect only changes when the window
 * or the canvas is resized, something scrolls, or the device pixel ratio
 * changes (browser zoom, a move to another display): each of those marks the
 * cached rect stale and the next `get()` reads it again.
 */
export interface ViewportRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** The parts of `window` this uses (tests pass a double). */
export interface ViewportRectWindow {
  addEventListener(type: string, listener: () => void, options?: AddEventListenerOptions): void;
  readonly devicePixelRatio?: number;
  matchMedia?(query: string): { addEventListener(type: 'change', listener: () => void, options?: AddEventListenerOptions): void };
  ResizeObserver?: new (callback: () => void) => { observe(target: Element): void };
}

export class CanvasViewportRect {
  private rect: ViewportRect | null = null;

  constructor(private readonly canvas: Pick<Element, 'getBoundingClientRect'>, private readonly win: ViewportRectWindow = window as unknown as ViewportRectWindow) {
    const stale = () => this.invalidate();
    win.addEventListener('resize', stale);
    // Scroll events do not bubble: capture hears a scroll of any ancestor.
    win.addEventListener('scroll', stale, { capture: true, passive: true });
    // The canvas's own box (a CSS change, the renderer's setSize).
    if (win.ResizeObserver) new win.ResizeObserver(stale).observe(canvas as Element);
    this.watchPixelRatio();
  }

  /** A `(resolution: N dppx)` query stops matching when the ratio changes; each change arms the next ratio's query. */
  private watchPixelRatio(): void {
    const ratio = this.win.devicePixelRatio;
    if (!this.win.matchMedia || !ratio) return;
    this.win.matchMedia(`(resolution: ${ratio}dppx)`).addEventListener('change', () => {
      this.invalidate();
      this.watchPixelRatio();
    }, { once: true });
  }

  /** The next `get()` reads the rect again. */
  invalidate(): void {
    this.rect = null;
  }

  /** The canvas rect in viewport (client) coordinates. */
  get(): ViewportRect {
    if (!this.rect) {
      const r = this.canvas.getBoundingClientRect();
      this.rect = { left: r.left, top: r.top, width: r.width, height: r.height };
    }
    return this.rect;
  }
}
