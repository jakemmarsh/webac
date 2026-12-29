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
 */
import { FLOATY_CHAT_WINDOWS, FLOATY_MAX_HEIGHT, FLOATY_MAX_WIDTH, FLOATY_MIN_HEIGHT, FLOATY_MIN_WIDTH, MAIN_CHAT_WINDOW, MAIN_CHAT_WINDOW_ID } from './FloatyChatModel.js';
import {
  clampWindowPosition, INDICATORS_WINDOW_ID, POWERBAR_WINDOW_ID, RADAR_WINDOW_ID, TOOLBAR_WINDOW_ID,
  VITALS_SIDE_BY_SIDE_WINDOW_ID, VITALS_STACKED_WINDOW_ID, type FloatyWindowState,
} from './FloatyWindowModel.js';
import { COMBAT_WINDOW, combatWindowPlacement } from './CombatWindow.js';
import { PANELS_WINDOW, panelsWindowPlacement } from './PanelsWindow.js';
import { TRANSACTION_DOCK, transactionDockPlacement } from './TransactionDock.js';
import { EXAMINATION_WINDOW, examinationWindowPlacement } from './examine/ExaminationWindow.js';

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
