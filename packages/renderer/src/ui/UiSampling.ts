/**
 * BUG.ui-text-garbled-zoomed-out (webac#39, 2026-12-17) — how UI pixels are
 * sampled when the browser shows them smaller than they were drawn.
 *
 * The UI is DAT art and DAT bitmap-font text drawn 1:1 into canvases and
 * background images that carry an inline `image-rendering: pixelated`, so an
 * upscaled UI (a high-dpi screen, the pre-world 800x600 frame on a big
 * window) keeps hard pixel edges. With FEWER than one device pixel per UI
 * pixel (the browser zoomed out to 75 %: devicePixelRatio 0.75; a window
 * under 800x600, where the HUD and the pre-world frame scale down),
 * `pixelated` is nearest-neighbour minification: whole pixel columns and
 * rows are dropped, and a glyph's 1-px strokes with them ("ACEmulator" read
 * "ACEmlator"). Retail had no browser zoom and no resolution under 800x600.
 *
 * The rule, in one place: a UI surface whose effective scale (device pixels
 * per UI source pixel = devicePixelRatio x the surface's own CSS scale) is
 * under 1 is sampled smoothly (`image-rendering: auto`); at 1 and above
 * nothing changes.
 *
 * One lever: a class on the surface's root (`ac-ui-smooth`) sets the custom
 * property `--ac-ui-sampling`, and one stylesheet rule gives every element
 * whose inline style says `pixelated` that property's value (`pixelated` when
 * no surface set it). Custom properties inherit, so a surface nested in
 * another (a pre-world frame, upscaled, inside a zoomed-out page) decides for
 * its own subtree (`ac-ui-crisp`). Elements without an inline `pixelated`
 * (the WebGL game canvas, the portal-space canvas, the paperdoll view) are
 * never matched; the game canvas is excluded by id as well.
 */

/** On a surface root: its UI pixels are being minified, sample them smoothly. */
export const UI_SMOOTH_CLASS = 'ac-ui-smooth';
/** On a NESTED surface root that is not minified: keep `pixelated` inside a smooth ancestor. */
export const UI_CRISP_CLASS = 'ac-ui-crisp';
export const UI_SAMPLING_STYLE_ID = 'ac-ui-sampling-style';
export const UI_SAMPLING_PROPERTY = '--ac-ui-sampling';

/** The one stylesheet rule set (installed once per document). */
export const UI_SAMPLING_CSS =
  `.${UI_SMOOTH_CLASS}{${UI_SAMPLING_PROPERTY}:auto}` +
  `.${UI_CRISP_CLASS}{${UI_SAMPLING_PROPERTY}:pixelated}` +
  `[style*="pixelated"]:not(#game-canvas){image-rendering:var(${UI_SAMPLING_PROPERTY},pixelated)!important}`;

/** Float slack: 0.75 x (4 / 3) is a 1:1 surface, not a minified one. */
const MINIFY_EPSILON = 1e-3;

/** Device pixels per UI source pixel: the device pixel ratio times the surface's own CSS scale. */
export function uiEffectiveScale(devicePixelRatio: number | undefined, surfaceScale: number): number {
  const dpr = typeof devicePixelRatio === 'number' && Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const s = Number.isFinite(surfaceScale) && surfaceScale > 0 ? surfaceScale : 1;
  return dpr * s;
}

export type UiSampling = 'pixelated' | 'smooth';

/** `smooth` only while the surface's pixels are minified (effective scale under 1). */
export function uiSamplingFor(devicePixelRatio: number | undefined, surfaceScale: number): UiSampling {
  return uiEffectiveScale(devicePixelRatio, surfaceScale) < 1 - MINIFY_EPSILON ? 'smooth' : 'pixelated';
}

/** The class a surface root carries: none on a top-level surface at scale >= 1 (nothing changes there). */
export function uiSamplingClass(sampling: UiSampling, nested: boolean): string | null {
  if (sampling === 'smooth') return UI_SMOOTH_CLASS;
  return nested ? UI_CRISP_CLASS : null;
}

interface MediaQueryLike {
  addEventListener(type: 'change', listener: () => void, options?: AddEventListenerOptions): void;
  removeEventListener?(type: 'change', listener: () => void): void;
}

/** The parts of `window` this uses (tests pass a double). */
export interface UiSamplingWindow {
  readonly devicePixelRatio?: number;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  matchMedia?(query: string): MediaQueryLike;
}

export interface UiSamplingHandle {
  /** Re-decide now (the surface's own scale changed). */
  update(): void;
  /** Stop watching and take the surface's class off. */
  detach(): void;
}

export interface UiSamplingOptions {
  /** The surface sits inside another surface (a pre-world frame in the page): it marks itself crisp when not minified. */
  nested?: boolean;
  /** False when the caller already follows resizes and calls `update()` from its own handler (default true). */
  followResize?: boolean;
}

/** Put the rule set in the document's head once. */
export function installUiSamplingStyle(doc: Document | null | undefined): void {
  if (!doc || typeof doc.getElementById !== 'function' || doc.getElementById(UI_SAMPLING_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = UI_SAMPLING_STYLE_ID;
  style.textContent = UI_SAMPLING_CSS;
  (doc.head ?? doc.documentElement)?.appendChild(style);
}

/**
 * Keep `root`'s sampling class in step with its effective scale:
 * `surfaceScale()` is the surface's own CSS scale (1 for an unscaled one).
 * Follows window resizes (unless the caller does: `followResize: false`) and
 * device-pixel-ratio changes (browser zoom, a move to another display) until
 * detached.
 */
export function attachUiSampling(
  root: HTMLElement,
  surfaceScale: () => number,
  win: UiSamplingWindow = window as unknown as UiSamplingWindow,
  options: UiSamplingOptions = {},
): UiSamplingHandle {
  const nested = options.nested === true;
  const followResize = options.followResize !== false;
  installUiSamplingStyle(root.ownerDocument);
  let detached = false;
  let armed: { mq: MediaQueryLike; fn: () => void; ratio: number } | null = null;

  const update = (): void => {
    if (detached) return;
    const cls = uiSamplingClass(uiSamplingFor(win.devicePixelRatio, surfaceScale()), nested);
    root.classList.toggle(UI_SMOOTH_CLASS, cls === UI_SMOOTH_CLASS);
    root.classList.toggle(UI_CRISP_CLASS, cls === UI_CRISP_CLASS);
    // A resize that came with a ratio change the query has not reported yet (or cannot: no answer from matchMedia so far).
    if (armed && armed.ratio !== win.devicePixelRatio) watchPixelRatio();
  };
  const disarm = (): void => {
    if (armed) armed.mq.removeEventListener?.('change', armed.fn);
    armed = null;
  };
  // A `(resolution: N dppx)` query stops matching when the ratio changes (some
  // browsers fire no resize for it); each change arms the new ratio's query.
  const watchPixelRatio = (): void => {
    disarm();
    const ratio = win.devicePixelRatio;
    if (detached || typeof win.matchMedia !== 'function' || !ratio) return;
    let mq: MediaQueryLike;
    try { mq = win.matchMedia(`(resolution: ${ratio}dppx)`); } catch { return; }
    if (!mq || typeof mq.addEventListener !== 'function') return;
    const fn = (): void => {
      if (detached) return;
      update();
      watchPixelRatio();
    };
    armed = { mq, fn, ratio };
    mq.addEventListener('change', fn, { once: true });
  };
  update();
  watchPixelRatio();
  if (followResize) win.addEventListener('resize', update);
  return {
    update,
    detach: () => {
      if (detached) return;
      detached = true;
      disarm();
      if (followResize) win.removeEventListener('resize', update);
      root.classList.remove(UI_SMOOTH_CLASS, UI_CRISP_CLASS);
    },
  };
}
