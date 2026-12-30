/**
 * FloatyWindowPlacement: where each floaty HUD window is drawn, from the
 * geometry stored for it (chat-window options 0x10000086-89 under its
 * WindowID) and the current HUD size. One function for every window, used at
 * render, at login, after `@loadui`, on a browser resize and by `@saveui`.
 *
 * BUG.ui-layout-save-and-clobber (2026-12-28): the result is DISPLAY ONLY.
 * The PlayerModule is shared with the player's desktop client, so a layout
 * made at 2560x1440 must survive being shown in a 1280x700 browser window.
 * Nothing here is ever written back; only a drag, a resize or `@loadui`
 * writes geometry (geometryEdit below, ui/ScreenLayout.ts).
 *
 * Retail's UpdateFromPlayerModule moves, then resizes: MoveTo clamps the
 * position to [0, screen - size] and ResizeTo (UIElement::ResizeTo @
 * 00463c30) holds the size to the root's DAT min / max (p63 / p62 / p61 /
 * p60). It never holds the size to the screen. Ours does, for drawing: a
 * browser window is routinely smaller than the screen a layout was made on,
 * and a chat box taller than it would put its entry row out of reach (the
 * browser-UX exception, like the position clamp).
 *
 * BUG.desktop-layout-overlaps-in-small-window (2026-12-29): clamping each
 * window alone piled a desktop layout up in a smaller browser window. So the
 * windows are placed together: floatyLayoutView below is the one entry the HUD
 * uses. On a HUD the layout fits it is floatyWindowRect for every window,
 * unchanged; on a smaller one the whole layout is refitted
 * (FloatyLayoutRefit.ts), and floatyLayoutEdit turns a drag made there back
 * into the layout's own screen.
 */
import { FLOATY_CHAT_WINDOWS, FLOATY_MAX_HEIGHT, FLOATY_MAX_WIDTH, FLOATY_MIN_HEIGHT, FLOATY_MIN_WIDTH, MAIN_CHAT_WINDOW, MAIN_CHAT_WINDOW_ID } from './FloatyChatModel.js';
import {
  clampWindowPosition, INDICATORS_WINDOW_ID, POWERBAR_WINDOW_ID, RADAR_WINDOW_ID, TOOLBAR_WINDOW_ID,
  VITALS_SIDE_BY_SIDE_WINDOW_ID, VITALS_STACKED_WINDOW_ID, type FloatyWindowState,
} from './FloatyWindowModel.js';
import { COMBAT_WINDOW, COMBAT_WINDOW_LIMITS, combatWindowPlacement } from './CombatWindow.js';
import { PANELS_WINDOW, panelsWindowPlacement } from './PanelsWindow.js';
import { TRANSACTION_DOCK, transactionDockPlacement } from './TransactionDock.js';
import { EXAMINATION_WINDOW, examinationWindowPlacement } from './examine/ExaminationWindow.js';
import { clearOfNeighbours, refitLayout, type RefitRect, type RefitWindow } from './FloatyLayoutRefit.js';

export interface FloatyWindowRect {
  x: number; y: number; w: number; h: number;
  /** A position is stored; false: x / y are where the window's authored edges put it. */
  placed: boolean;
}

interface FloatyWindowSpec {
  /** Authored size; `w` null = L1 / R1 edges stretch it between 95 px margins (the power bar). */
  w: number | null; h: number;
  minW: number; maxW: number; minH: number; maxH: number;
  /** The authored edges' position for a `w` x `h` window. */
  at: (sw: number, sh: number, w: number, h: number) => { x: number; y: number };
}

const fixed = (x: number, y: number) => () => ({ x, y });
const topCentre = (sw: number, _sh: number, w: number) => ({ x: (sw - w) / 2, y: 0 });

/** The windows with no placement function of their own (root props of the layouts in 0x21000005). */
const SPECS: ReadonlyMap<number, FloatyWindowSpec> = new Map<number, FloatyWindowSpec>([
  ...FLOATY_CHAT_WINDOWS.map((d): [number, FloatyWindowSpec] => [d.windowId, {
    w: d.defaultRect.w, h: d.defaultRect.h,
    minW: FLOATY_MIN_WIDTH, maxW: FLOATY_MAX_WIDTH, minH: FLOATY_MIN_HEIGHT, maxH: FLOATY_MAX_HEIGHT,
    at: fixed(d.defaultRect.x, d.defaultRect.y),
  }]),
  [MAIN_CHAT_WINDOW_ID, {
    w: MAIN_CHAT_WINDOW.width, h: MAIN_CHAT_WINDOW.height,
    minW: MAIN_CHAT_WINDOW.minWidth, maxW: MAIN_CHAT_WINDOW.maxWidth,
    minH: MAIN_CHAT_WINDOW.minHeight, maxH: MAIN_CHAT_WINDOW.maxHeight,
    at: (_sw, sh, _w, h) => ({ x: 0, y: sh - h }),
  }],
  [TOOLBAR_WINDOW_ID, { w: 310, h: 100, minW: 310, maxW: 310, minH: 100, maxH: 132, at: (sw, sh, w, h) => ({ x: sw - w, y: sh - h }) }],
  [VITALS_STACKED_WINDOW_ID, { w: 160, h: 58, minW: 160, maxW: 610, minH: 58, maxH: 58, at: topCentre }],
  [VITALS_SIDE_BY_SIDE_WINDOW_ID, { w: 460, h: 26, minW: 360, maxW: 3000, minH: 26, maxH: 26, at: topCentre }],
  [INDICATORS_WINDOW_ID, { w: 150, h: 30, minW: 150, maxW: 150, minH: 30, maxH: 30, at: fixed(0, 0) }],
  [POWERBAR_WINDOW_ID, { w: null, h: 25, minW: 50, maxW: 810, minH: 25, maxH: 25, at: fixed(95, 400) }],
  [RADAR_WINDOW_ID, { w: 120, h: 140, minW: 120, maxW: 120, minH: 140, maxH: 140, at: (sw, _sh, w) => ({ x: sw - w, y: 0 }) }],
]);

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** A stored size within the root's limits, then drawn no larger than the screen. */
export function fitWindowSize(stored: number, min: number, max: number, screen: number): number {
  return Math.round(Math.min(Math.max(min, Math.min(max, stored)), Math.max(min, screen)));
}

/**
 * The rect `windowId` is drawn at on a `sw` x `sh` HUD; null for an id we do
 * not draw. `toolbarMaxH` caps the toolbar for an era with fewer shortcut rows.
 */
export function floatyWindowRect(
  windowId: number, geo: Readonly<FloatyWindowState>, sw: number, sh: number, toolbarMaxH?: number,
): FloatyWindowRect | null {
  const placed = finite(geo.x) && finite(geo.y);
  switch (windowId) {
    case COMBAT_WINDOW.windowId: {
      const p = combatWindowPlacement(geo, sw, sh);
      return { x: p.x ?? Math.round((sw - p.w) / 2), y: p.y ?? Math.round(sh - COMBAT_WINDOW.bottom - p.h), w: p.w, h: p.h, placed };
    }
    case TRANSACTION_DOCK.windowId: {
      const p = transactionDockPlacement(geo, sw, sh);
      return { x: p.x ?? Math.round((sw - p.w) / 2), y: p.y ?? Math.round(sh - TRANSACTION_DOCK.bottom - p.h), w: p.w, h: p.h, placed };
    }
    case PANELS_WINDOW.windowId: {
      const { x, y, w, h } = panelsWindowPlacement(geo, sw, sh);
      return { x, y, w, h, placed };
    }
    case EXAMINATION_WINDOW.windowId:
      return { ...examinationWindowPlacement(geo, sw, sh), placed };
  }
  const s = SPECS.get(windowId);
  if (!s) return null;
  const maxH = windowId === TOOLBAR_WINDOW_ID && toolbarMaxH !== undefined ? Math.max(s.minH, Math.min(s.maxH, toolbarMaxH)) : s.maxH;
  const w = finite(geo.w) ? fitWindowSize(geo.w, s.minW, s.maxW, sw) : Math.round(s.w ?? Math.max(s.minW, sw - 2 * 95));
  const h = finite(geo.h) ? fitWindowSize(geo.h, s.minH, maxH, sh) : s.h;
  const at = placed ? { x: geo.x!, y: geo.y! } : s.at(sw, sh, w, h);
  return { ...clampWindowPosition(at.x, at.y, w, h, sw, sh), w, h, placed };
}

/**
 * What a finished drag or resize writes: only the members the player changed.
 * A window drawn at x 970 because its stored 1800 does not fit keeps 1800
 * when it is dragged up or made narrower from the right.
 *
 * Retail reads x / y and w / h as pairs, so a changed member brings its
 * partner along when nothing is stored for it, and a resize pins a position
 * that was only the authored edges' (its MoveTo follows its ResizeTo).
 * Null: nothing changed (a press that never moved), nothing to write.
 */
export function geometryEdit(
  stored: Readonly<FloatyWindowState>,
  start: Readonly<{ x: number; y: number; w: number; h: number }>,
  end: Readonly<{ x: number; y: number; w: number; h: number }>,
): FloatyWindowState | null {
  const moved = end.x !== start.x || end.y !== start.y;
  const sized = end.w !== start.w || end.h !== start.h;
  if (!moved && !sized) return null;
  const pick = (k: 'x' | 'y' | 'w' | 'h'): number => (end[k] !== start[k] ? end[k] : stored[k] ?? end[k]);
  const out: FloatyWindowState = {};
  if (moved || !finite(stored.x) || !finite(stored.y)) { out.x = pick('x'); out.y = pick('y'); }
  if (sized) { out.w = pick('w'); out.h = pick('h'); }
  return out;
}

// ─── The whole layout ───────────────────────────────────────────────────

export interface ScreenSize { w: number; h: number }
export type StoredLayout = ReadonlyMap<number, Readonly<FloatyWindowState>>;

/** Every window's rect on one HUD size, and what an edit made there needs to be stored. */
export interface FloatyLayoutView {
  /** The HUD size drawn on. */
  screen: ScreenSize;
  /** The screen the layout is taken to be made on; never smaller than `screen`. */
  source: ScreenSize;
  /** False: the layout fits, every window is where floatyWindowRect puts it. */
  refitted: boolean;
  rects: Map<number, FloatyWindowRect>;
  /** Where the windows stand on `source` (refitted only). */
  sourceRects: Map<number, RefitRect>;
  toolbarMaxH: number | undefined;
}

/** The root's own size limits (p63 / p62 min, p61 / p60 max) of every window we draw. */
function sizeLimits(windowId: number, toolbarMaxH?: number): { minW: number; maxW: number; minH: number; maxH: number } | null {
  const P = PANELS_WINDOW, D = TRANSACTION_DOCK, E = EXAMINATION_WINDOW;
  switch (windowId) {
    case COMBAT_WINDOW.windowId: return COMBAT_WINDOW_LIMITS;
    case D.windowId: return { minW: D.minWidth, maxW: D.maxWidth, minH: D.height, maxH: D.height };
    case P.windowId: return { minW: P.width, maxW: P.width, minH: P.minHeight, maxH: P.maxHeight };
    case E.windowId: return { minW: E.minW, maxW: E.maxW, minH: E.minH, maxH: E.maxH };
  }
  const s = SPECS.get(windowId);
  if (!s) return null;
  if (windowId !== TOOLBAR_WINDOW_ID || toolbarMaxH === undefined) return s;
  return { minW: s.minW, maxW: s.maxW, minH: s.minH, maxH: Math.max(s.minH, Math.min(s.maxH, toolbarMaxH)) };
}

/** Every window floatyWindowRect knows. */
export const FLOATY_WINDOW_IDS: readonly number[] = [
  ...SPECS.keys(), COMBAT_WINDOW.windowId, TRANSACTION_DOCK.windowId, PANELS_WINDOW.windowId, EXAMINATION_WINDOW.windowId,
];

const HUGE = 1e6;

/** One axis of the source screen, from each placed window's start and end (biggest unplaced size: `least`). */
function sourceLength(spans: ReadonlyArray<{ start: number; end: number }>, least: number): number {
  const byEnd = [...spans].sort((a, b) => b.end - a.end);
  if (byEnd.length === 0) return least;
  const last = byEnd[0];
  const rest = byEnd[1]?.end ?? 0;
  // One window far beyond all the others (left on a second monitor, a much
  // bigger screen) says nothing about where the rest was arranged: it is
  // clamped on screen, as retail's MoveTo does, and the rest stays put.
  if (last.start >= rest && last.start - rest > rest / 2) return Math.max(least, rest);
  // Two or more windows end on one line and a single one sticks out past it: that line is the screen's edge.
  if (last.start < rest && byEnd.length > 2 && byEnd[2].end === rest) return Math.max(least, rest);
  return Math.max(least, last.end);
}

/**
 * The screen a stored layout was made on. Nothing records it, so it is as big
 * as the stored windows reach at their real sizes. (An @saveui file's SBOX
 * line is not used: ours writes the browser window it was saved in, which can
 * be smaller than the layout it holds.) Taken when a layout is loaded and kept
 * while windows are dragged, so a drag moves one window and not all.
 */
export function floatySourceScreen(stored: StoredLayout, toolbarMaxH?: number): ScreenSize {
  const xs: Array<{ start: number; end: number }> = [], ys: typeof xs = [];
  let leastW = 0, leastH = 0;
  for (const [id, geo] of stored) {
    const lim = sizeLimits(id, toolbarMaxH);
    const full = floatyWindowRect(id, geo, HUGE, HUGE, toolbarMaxH);
    if (!lim || !full) continue;
    // The power bar with no stored width follows the screen: only its minimum counts.
    const w = finite(geo.w) || full.w < HUGE / 2 ? full.w : lim.minW;
    if (full.placed) {
      const x = Math.max(0, geo.x!), y = Math.max(0, geo.y!);
      xs.push({ start: x, end: x + w });
      ys.push({ start: y, end: y + full.h });
    } else { leastW = Math.max(leastW, w); leastH = Math.max(leastH, full.h); }
  }
  return { w: sourceLength(xs, leastW), h: sourceLength(ys, leastH) };
}

/** Whether two windows that stood apart cover each other in `drawn`. */
function coversNew(ws: readonly RefitWindow[], drawn: ReadonlyMap<number, RefitRect>): boolean {
  const covers = (p: RefitRect, q: RefitRect): boolean => p.x < q.x + q.w && q.x < p.x + p.w && p.y < q.y + q.h && q.y < p.y + p.h;
  return ws.some((p, i) => ws.slice(i + 1).some((q) => !covers(p, q) && covers(drawn.get(p.id)!, drawn.get(q.id)!)));
}

/**
 * Every window of `stored` on a `sw` x `sh` HUD. `source` is what
 * floatySourceScreen said when the layout was loaded.
 *
 * Retail draws each window alone (gmFloatyPanelUI::UpdateFromPlayerModule @
 * 004d1d20 → MoveTo @ 004d20b0 clamps to the screen), and so does this
 * whenever `source` fits.
 */
export function floatyLayoutView(
  stored: StoredLayout, sw: number, sh: number, source: Readonly<ScreenSize>, toolbarMaxH?: number,
): FloatyLayoutView {
  const view: FloatyLayoutView = {
    screen: { w: sw, h: sh }, source: { w: Math.max(sw, source.w), h: Math.max(sh, source.h) },
    // A HUD under 800x600 is scaled, so its size can be a fraction and a flush window's end rounds past it.
    refitted: source.w > Math.ceil(sw) || source.h > Math.ceil(sh), rects: new Map(), sourceRects: new Map(), toolbarMaxH,
  };
  for (const [id, geo] of stored) {
    const r = floatyWindowRect(id, geo, sw, sh, toolbarMaxH);
    if (r) view.rects.set(id, r);
  }
  if (!view.refitted) return view;

  const S = view.source;
  const windows: RefitWindow[] = [];
  for (const [id, plain] of view.rects) {
    const geo = stored.get(id)!;
    const lim = sizeLimits(id, toolbarMaxH)!;
    // A placed window stands where it is stored, even past the source screen's
    // edge; one with no position at its authored edges.
    const src = plain.placed ? floatyWindowRect(id, geo, HUGE, HUGE, toolbarMaxH)! : floatyWindowRect(id, geo, S.w, S.h, toolbarMaxH)!;
    if (src.w > HUGE / 2) src.w = floatyWindowRect(id, geo, S.w, S.h, toolbarMaxH)!.w;
    view.sourceRects.set(id, { x: src.x, y: src.y, w: src.w, h: src.h });
    const spot = (at: number, size: number, from: number, now: number, to: number): number => (from > size
      ? Math.min(1, at / (from - size)) * (to - now) : 0);
    windows.push({
      id, x: src.x, y: src.y, w: src.w, h: src.h,
      fullW: finite(geo.w) ? src.w : Math.min(src.w, plain.w), fullH: src.h, minW: lim.minW,
      // The toolbar never gives up its second row: that hides nine shortcuts.
      minH: id === TOOLBAR_WINDOW_ID ? src.h : lim.minH,
      want: (w, h) => (plain.placed
        ? { x: spot(src.x, src.w, S.w, w, sw), y: spot(src.y, src.h, S.h, h, sh) }
        : floatyWindowRect(id, { w, h }, sw, sh, toolbarMaxH)!),
    });
  }
  // Under its authored height the combat window cuts off the spell's name (seen live at 84 px), so it gives
  // that up only where windows that stood apart would cover each other otherwise.
  const legible = refitLayout(windows.map((v) => (v.id === COMBAT_WINDOW.windowId ? { ...v, minH: Math.min(v.h, COMBAT_WINDOW.height) } : v)), S.w, S.h, sw, sh);
  const drawn = coversNew(windows, legible) ? refitLayout(windows, S.w, S.h, sw, sh) : legible;
  for (const [id, r] of drawn) {
    const plain = view.rects.get(id)!;
    // An unplaced window nothing pushed keeps its authored edges (and its CSS anchor).
    const same = r.x === plain.x && r.y === plain.y && r.w === plain.w && r.h === plain.h;
    view.rects.set(id, { ...r, placed: plain.placed || !same });
  }
  return view;
}

/**
 * A finished drag or resize of `windowId` in `view`: what to store (null:
 * nothing changed), and `view` updated so the window stays exactly where it
 * was dropped and no other window moves.
 *
 * geometryEdit decides which members are written; in a refitted view the
 * changed ones are first taken back to the source screen: the same relative
 * spot, a size changed by the same factor, and clear of the windows it was
 * dropped clear of.
 */
export function floatyLayoutEdit(
  view: FloatyLayoutView, windowId: number, stored: Readonly<FloatyWindowState>,
  start: Readonly<RefitRect>, end: Readonly<RefitRect>,
): FloatyWindowState | null {
  const edit = geometryEdit(stored, start, end);
  if (!edit) return null;
  const lim = sizeLimits(windowId, view.toolbarMaxH);
  const src = view.sourceRects.get(windowId);
  if (view.refitted && lim && src) {
    const changed = {
      x: edit.x !== undefined && (end.x !== start.x || !finite(stored.x)), y: edit.y !== undefined && (end.y !== start.y || !finite(stored.y)),
      w: end.w !== start.w, h: end.h !== start.h,
    };
    const size = (now: number, was: number, from: number, min: number, max: number): number => Math.max(min, Math.min(max, Math.round(from * now / was)));
    const spot = (at: number, now: number, to: number, own: number, from: number): number => (to > now ? Math.round(Math.max(0, from - own) * at / (to - now)) : 0);
    const { screen: T, source: S } = view;
    const guess = { ...src };
    if (changed.w) guess.w = size(end.w, start.w, src.w, lim.minW, Math.min(lim.maxW, S.w));
    if (changed.h) guess.h = size(end.h, start.h, src.h, lim.minH, Math.min(lim.maxH, S.h));
    if (changed.x) guess.x = spot(end.x, end.w, T.w, guess.w, S.w);
    if (changed.y) guess.y = spot(end.y, end.h, T.h, guess.h, S.h);
    const others = [...view.sourceRects].filter(([id]) => id !== windowId).map(([id, source]) => ({ source, drawn: view.rects.get(id)! }));
    const to = clearOfNeighbours(guess, { ...end }, others, changed, { w: lim.minW, h: lim.minH }, S.w, S.h);
    for (const k of ['x', 'y', 'w', 'h'] as const) if (edit[k] !== undefined && changed[k]) edit[k] = to[k];
    if (edit.w !== undefined && !changed.w) edit.w = stored.w ?? src.w;
    if (edit.h !== undefined && !changed.h) edit.h = stored.h ?? src.h;
    view.sourceRects.set(windowId, to);
  }
  view.rects.set(windowId, { ...end, placed: true });
  return edit;
}

/** A view and what it was made from: the stored geometry, and the HUD size + windows in use, as text. */
export interface PlacedFloatyLayout { stored: string; on: string; source: ScreenSize; view: FloatyLayoutView }

const arrangedKey = (scope: string): string => `ac_ui_arranged_v1:${scope}`;

/**
 * Keep the refitted view the player last dragged a window in. The stored
 * layout is the desktop's, and refitting it afresh puts a dropped window near
 * its spot, not always on it (its new neighbours count); after a reload in the
 * same browser window everything must be where it was left. Only a view of
 * exactly this stored geometry, HUD size and set of windows is ever used
 * again, so a layout changed in the desktop client is refitted from scratch.
 */
export function saveArrangedView(storage: Pick<Storage, 'setItem'>, scope: string, layout: PlacedFloatyLayout): void {
  const { view } = layout;
  try {
    storage.setItem(arrangedKey(scope), JSON.stringify({ ...layout, view: { ...view, rects: [...view.rects], sourceRects: [...view.sourceRects] } }));
  } catch { /* storage full or blocked: refitted afresh next time */ }
}

export function loadArrangedView(storage: Pick<Storage, 'getItem'>, scope: string, stored: string, on: string): PlacedFloatyLayout | null {
  try {
    const saved = JSON.parse(storage.getItem(arrangedKey(scope)) ?? 'null');
    if (saved?.stored !== stored || saved.on !== on) return null;
    return { ...saved, view: { ...saved.view, rects: new Map(saved.view.rects), sourceRects: new Map(saved.view.sourceRects) } };
  } catch { return null; }
}
