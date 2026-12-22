/**
 * Graphics-context health (2026-10-03 resource sweep, proposal 3): count every
 * GPU context loss in the page and expose it, so a broken session is noticed
 * instead of silently rendering grey frames or blank text.
 *
 * - WebGL `webglcontextlost` / `webglcontextrestored` and 2D-canvas
 *   `contextlost` / `contextrestored` events are caught in the capture phase
 *   on the window (they don't bubble), whatever canvas they hit.
 * - A canvas marked `data-ac-intentional-loss` is skipped: PortalSpaceRenderer
 *   releases its own context on teardown (forceContextLoss) on purpose.
 * - `window.__acHealth` holds the counters for tooling (tools/lib/game-session.ts
 *   `healthSignals` / `assertHealthy`), and each loss is logged once.
 *
 * Recovery: THREE's WebGLRenderer prevents the default on loss and rebuilds on
 * restore. UI 2D canvases are CPU-backed (CanvasBacking.ts), but a GPU-process
 * crash still loses and clears them: each is drawn again on its own restore
 * (CanvasBacking installCanvasRestore). When the browser never restores the game canvas,
 * ContextLostNotice.ts tells the player and offers Reload (BUG.webgl-lost-no-notice).
 */
export interface ContextHealth {
  webglLost: number;
  webglRestored: number;
  canvas2dLost: number;
  canvas2dRestored: number;
  /**
   * BUG.hud-text-blank-font-sheet — bitmap-font glyph sheets (or tinted
   * copies) that read back blank after they were built (ACFontRenderer's
   * health check): the canvas got no backing, or lost it. Each is dropped
   * and rebuilt; text draws with the fallback until it heals.
   */
  fontSheetBad: number;
  /** The most recent events, newest last (bounded). */
  events: Array<{ type: string; canvas: string; at: number }>;
}

const MAX_EVENTS = 50;

/** Font sheets found blank since the page loaded (also on `__acHealth.fontSheetBad` once installed). */
let fontSheetBadTotal = 0;

/** Count one blank glyph sheet (ACFontRenderer's readback check). */
export function noteFontSheetBad(): void {
  fontSheetBadTotal++;
  const h = (globalThis as { window?: { __acHealth?: ContextHealth } }).window?.__acHealth;
  if (h) h.fontSheetBad = fontSheetBadTotal;
}

/** The page's font-sheet and 2D-canvas health, for telemetry (first_minute). */
export function uiCanvasHealth(): { fontSheetBad: number; canvas2dLost: number } {
  const h = (globalThis as { window?: { __acHealth?: ContextHealth } }).window?.__acHealth;
  return { fontSheetBad: fontSheetBadTotal, canvas2dLost: h?.canvas2dLost ?? 0 };
}

/**
 * OBS.context-loss-timeline — the WebGL contexts our own code holds: added where one is made (SceneManager's
 * game canvas, each PortalSpaceRenderer, the capability probe's), removed where we release one
 * (forceContextLoss / WEBGL_lose_context). A context the browser lost stays counted: it is still ours and
 * comes back on restore. Chrome keeps 16 live contexts a page and drops the oldest past that, so this count
 * at a game-canvas loss says whether our own contexts could have pushed it out.
 */
const liveGl = new Set<object>();
/** OBS.context-loss-reentry — every WebGL context our code made on this page, and when it last released one. */
let glMade = 0;
let glLastReleaseAt: number | null = null;
const pageNow = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** One WebGL context made (key: its canvas or context object). */
export function noteWebGlContext(key: object): void {
  if (!liveGl.has(key)) glMade++;
  liveGl.add(key);
}

/** One of our WebGL contexts released on purpose. */
export function releasedWebGlContext(key: object, now: number = pageNow()): void {
  if (liveGl.delete(key)) glLastReleaseAt = now;
}

/**
 * OBS.context-loss-reentry — the WebGL contexts our code has made since the page loaded (the game canvas's, one
 * per portal-space tunnel, the capability probe's) and the ms since it last released one on purpose (the
 * tunnel's forceContextLoss at its teardown; null: none yet). Read at a game-canvas loss: a loss a few ms after
 * a release points at the release, one seconds later does not.
 */
export function webGlContextHistory(now: number = pageNow()): { made: number; sinceReleaseMs: number | null } {
  return { made: glMade, sinceReleaseMs: glLastReleaseAt === null ? null : Math.max(0, Math.round(now - glLastReleaseAt)) };
}

/** The WebGL contexts our code holds now. */
export function liveWebGlContexts(): number { return liveGl.size; }

/** A short description of a canvas for logs: id, classes, size. */
export function describeCanvas(el: unknown): string {
  const c = el as { id?: string; className?: string; width?: number; height?: number } | null;
  if (!c) return '?';
  const id = c.id ? `#${c.id}` : '';
  const cls = typeof c.className === 'string' && c.className ? `.${c.className.split(/\s+/)[0]}` : '';
  return `canvas${id}${cls} ${c.width ?? 0}x${c.height ?? 0}`;
}

/** A canvas whose context loss is deliberate (`data-ac-intentional-loss`: PortalSpaceRenderer's teardown). */
export function isIntentionalLoss(target: unknown): boolean {
  const ds = (target as { dataset?: Record<string, string | undefined> } | null)?.dataset;
  return !!ds && ds.acIntentionalLoss !== undefined;
}

/** Record one context event into `h` (pure; exported for tests). Returns false when it is skipped. */
export function recordContextEvent(h: ContextHealth, type: string, target: unknown, now = Date.now()): boolean {
  if (isIntentionalLoss(target)) return false;
  if (type === 'webglcontextlost') h.webglLost++;
  else if (type === 'webglcontextrestored') h.webglRestored++;
  else if (type === 'contextlost') h.canvas2dLost++;
  else if (type === 'contextrestored') h.canvas2dRestored++;
  else return false;
  h.events.push({ type, canvas: describeCanvas(target), at: now });
  if (h.events.length > MAX_EVENTS) h.events.splice(0, h.events.length - MAX_EVENTS);
  return true;
}

/** Install the listeners on `win` (default: window). Idempotent; returns the shared counters. */
export function installContextHealth(win: (Window & { __acHealth?: ContextHealth }) | undefined =
  (globalThis as { window?: Window & { __acHealth?: ContextHealth } }).window): ContextHealth | null {
  if (!win) return null;
  if (win.__acHealth) return win.__acHealth;
  const h: ContextHealth = { webglLost: 0, webglRestored: 0, canvas2dLost: 0, canvas2dRestored: 0, fontSheetBad: fontSheetBadTotal, events: [] };
  win.__acHealth = h;
  for (const type of ['webglcontextlost', 'webglcontextrestored', 'contextlost', 'contextrestored']) {
    win.addEventListener(type, (e: Event) => {
      if (recordContextEvent(h, type, e.target)) {
        const msg = `[AC] graphics context ${type.replace('context', ' context ')} on ${describeCanvas(e.target)}`;
        if (type.endsWith('lost')) console.error(msg); else console.warn(msg);
      }
    }, true);
  }
  return h;
}
