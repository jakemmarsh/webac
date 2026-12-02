/**
 * DreamWeave tutorial tips: the card. One small DOM card over the game, on the TUTORIAL z tier, with a pointer
 * toward the element it explains. Non-blocking: the full-screen container ignores the mouse, only the card takes it.
 *
 * Panels are dragged and the HUD rescales with the window, and neither fires an event, so while a card is visible
 * its anchor is re-measured on every animation frame (and never otherwise). If the anchor goes away the card hides
 * and `onAnchorLost` tells the host, which re-queues the tip.
 *
 * The look is the front door's (kit.ts tokens: surface, gold, Inter / Cinzel), copied into a stylesheet scoped to
 * #dreamweave-tips, because the kit's own CSS is scoped to the front door, which is hidden in the world.
 */
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import { ANCHOR_SELECTORS, type AnchorKey } from './catalog.js';
import { button, checkbox, h } from '../frontdoor/kit.js';

export const TIPS_ROOT_ID = 'dreamweave-tips';
export const TIPS_STYLE_ID = 'dreamweave-tips-style';
export const CARD_MAX_WIDTH = 320;
const MARGIN = 8;
const ARROW = 10;
const POINTER_GAP = 14;

export const TIPS_COPY = {
  gotIt: 'Got it',
  disable: 'Do not show any more tips',
} as const;

export interface Rect { left: number; top: number; width: number; height: number }
export type Side = 'above' | 'below' | 'left' | 'right';
export interface Placement { left: number; top: number; side: Side | null; arrow: number }

/**
 * Where a card of `cw` x `ch` goes for an anchor rect (null: the game view, no pointer) in a `vw` x `vh` viewport.
 * The card takes the first side of the anchor (above, below, left, right) with room for it, else the roomiest side,
 * is clamped inside the viewport, and `arrow` is the pointer's offset along the card edge facing the anchor
 * (clamped inside the card).
 */
export function placeCard(anchor: Rect | null, cw: number, ch: number, vw: number, vh: number): Placement {
  const clampX = (x: number): number => Math.max(MARGIN, Math.min(x, vw - cw - MARGIN));
  const clampY = (y: number): number => Math.max(MARGIN, Math.min(y, vh - ch - MARGIN));
  if (!anchor) {
    // The lower third of the game view, centred.
    return { left: clampX((vw - cw) / 2), top: clampY(vh * (2 / 3) + (vh / 3 - ch) / 2), side: null, arrow: 0 };
  }
  const need = POINTER_GAP;
  const room: Record<Side, number> = {
    above: anchor.top - MARGIN - ch - need,
    below: vh - (anchor.top + anchor.height) - MARGIN - ch - need,
    left: anchor.left - MARGIN - cw - need,
    right: vw - (anchor.left + anchor.width) - MARGIN - cw - need,
  };
  const order: Side[] = ['above', 'below', 'left', 'right'];
  let side = order.find((s) => room[s] >= 0);
  if (!side) side = order.reduce((a, b) => (room[b] > room[a] ? b : a));
  const cx = anchor.left + anchor.width / 2;
  const cy = anchor.top + anchor.height / 2;
  let left: number;
  let top: number;
  if (side === 'above') { left = clampX(cx - cw / 2); top = clampY(anchor.top - ch - need); }
  else if (side === 'below') { left = clampX(cx - cw / 2); top = clampY(anchor.top + anchor.height + need); }
  else if (side === 'left') { left = clampX(anchor.left - cw - need); top = clampY(cy - ch / 2); }
  else { left = clampX(anchor.left + anchor.width + need); top = clampY(cy - ch / 2); }
  const vertical = side === 'above' || side === 'below';
  const arrow = vertical
    ? Math.max(ARROW + 6, Math.min(cx - left, cw - ARROW - 6))
    : Math.max(ARROW + 6, Math.min(cy - top, ch - ARROW - 6));
  return { left, top, side, arrow };
}

function tipsCss(): string {
  return `
#${TIPS_ROOT_ID}{
  --dw-surface:#101a2c;--dw-border-tip:#3a5283;--dw-gold:#e3b660;--dw-gold-light:#f2cd7f;--dw-on-gold:#1a1408;
  --dw-text:#edf0f6;--dw-text-2:#c9d1e0;--dw-text-4:#a7b2c6;
  --dw-font-display:Cinzel,'Trajan Pro',Georgia,serif;--dw-font-ui:Inter,system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;
  position:fixed;inset:0;pointer-events:none;font-family:var(--dw-font-ui);font-size:14px;line-height:1.4;text-align:left;color:var(--dw-text);
}
#${TIPS_ROOT_ID}[hidden]{display:none}
#${TIPS_ROOT_ID} .dwtip-card{position:absolute;box-sizing:border-box;width:${CARD_MAX_WIDTH}px;max-width:calc(100vw - ${MARGIN * 2}px);padding:14px 16px;pointer-events:auto;
  background:var(--dw-surface);border:1px solid var(--dw-border-tip);border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.55)}
#${TIPS_ROOT_ID} .dwtip-title{margin:0 0 6px;font-family:var(--dw-font-display);font-weight:700;font-size:16px;letter-spacing:.04em;color:var(--dw-gold-light)}
#${TIPS_ROOT_ID} .dwtip-art{margin:2px 0 10px}
#${TIPS_ROOT_ID} .dwtip-art svg{display:block;max-width:100%;height:auto}
#${TIPS_ROOT_ID} .dwtip-body{margin:0 0 12px;color:var(--dw-text-2)}
#${TIPS_ROOT_ID} .dwtip-actions{display:flex;flex-direction:column;gap:10px;align-items:flex-start}
#${TIPS_ROOT_ID} .dwtip-btn{font:inherit;font-weight:600;padding:6px 16px;border-radius:8px;border:1px solid var(--dw-gold);background:var(--dw-gold);color:var(--dw-on-gold)}
#${TIPS_ROOT_ID} .dwtip-check{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--dw-text-4)}
#${TIPS_ROOT_ID} .dwtip-check input{margin:0;accent-color:var(--dw-gold)}
#${TIPS_ROOT_ID} .dwtip-arrow{position:absolute;width:${ARROW * 2}px;height:${ARROW * 2}px;box-sizing:border-box;background:var(--dw-surface);border:1px solid var(--dw-border-tip);transform:rotate(45deg)}
#${TIPS_ROOT_ID} .dwtip-arrow[data-side="above"]{bottom:-${ARROW + 1}px;border-top:0;border-left:0}
#${TIPS_ROOT_ID} .dwtip-arrow[data-side="below"]{top:-${ARROW + 1}px;border-bottom:0;border-right:0}
#${TIPS_ROOT_ID} .dwtip-arrow[data-side="left"]{right:-${ARROW + 1}px;border-bottom:0;border-left:0}
#${TIPS_ROOT_ID} .dwtip-arrow[data-side="right"]{left:-${ARROW + 1}px;border-top:0;border-right:0}
/* The engine's window-wide cursor (ui/GlobalCursor.ts) is "html * {cursor: ... !important}"; a hand over the controls wins by specificity. */
html #${TIPS_ROOT_ID} button,html #${TIPS_ROOT_ID} label,html #${TIPS_ROOT_ID} input{cursor:pointer!important}
`;
}

export interface ViewCallbacks {
  onGotIt(): void;
  onDisable(checked: boolean): void;
  /** The shown card's anchor is gone. */
  onAnchorLost(): void;
}

export interface ViewTimers {
  raf(cb: () => void): number;
  caf(handle: number): void;
}

export interface TipsView {
  /** The anchor's rect, or null when it is not on screen (absent, hidden or zero-sized). `none` is always on screen. */
  anchorRect(anchor: AnchorKey): Rect | null;
  show(o: { title: string; body: string; anchor: AnchorKey; art?: string; hideDisable?: boolean }): void;
  hide(): void;
  isVisible(): boolean;
  destroy(): void;
}

export function createTipsView(doc: Document, cb: ViewCallbacks, timers: ViewTimers): TipsView {
  const win = doc.defaultView;
  let root: HTMLElement | null = null;
  let card: HTMLElement | null = null;
  let arrow: HTMLElement | null = null;
  let shownAnchor: AnchorKey | null = null;
  let frame: number | null = null;

  const viewport = (): { w: number; h: number } => ({ w: win?.innerWidth ?? 1024, h: win?.innerHeight ?? 768 });

  function anchorRect(anchor: AnchorKey): Rect | null {
    if (anchor === 'none') return { left: 0, top: 0, width: 0, height: 0 };
    const el = doc.querySelector(ANCHOR_SELECTORS[anchor]);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return null;
    const { w, h: vh } = viewport();
    // Wholly outside the window: as good as absent.
    if (r.right <= 0 || r.bottom <= 0 || r.left >= w || r.top >= vh) return null;
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }

  function ensureRoot(): HTMLElement {
    if (root && root.isConnected) return root;
    if (!doc.getElementById(TIPS_STYLE_ID)) {
      const style = doc.createElement('style');
      style.id = TIPS_STYLE_ID;
      style.textContent = tipsCss();
      (doc.head ?? doc.body).appendChild(style);
    }
    root = h(doc, 'div');
    root.id = TIPS_ROOT_ID;
    root.hidden = true;
    root.style.zIndex = zLayer(ZLayer.TUTORIAL);
    doc.body.appendChild(root);
    return root;
  }

  function stopTracking(): void {
    if (frame !== null) { timers.caf(frame); frame = null; }
  }

  function place(): void {
    if (!card || !arrow || shownAnchor === null) return;
    const rect = anchorRect(shownAnchor);
    if (!rect) { stopTracking(); cb.onAnchorLost(); return; }
    const { w, h: vh } = viewport();
    const cw = Math.min(CARD_MAX_WIDTH, w - MARGIN * 2);
    const ch = card.offsetHeight || 120;
    const p = placeCard(shownAnchor === 'none' ? null : rect, cw, ch, w, vh);
    card.style.left = `${Math.round(p.left)}px`;
    card.style.top = `${Math.round(p.top)}px`;
    if (p.side === null) { arrow.hidden = true; return; }
    arrow.hidden = false;
    arrow.dataset.side = p.side;
    const vertical = p.side === 'above' || p.side === 'below';
    arrow.style.left = vertical ? `${Math.round(p.arrow - ARROW)}px` : '';
    arrow.style.top = vertical ? '' : `${Math.round(p.arrow - ARROW)}px`;
  }

  function track(): void {
    frame = null;
    if (!card) return;
    place();
    // place() may have lost the anchor, and the host may then have shown the NEXT card, which scheduled its own
    // frame: only schedule when none is pending, so there is never a second loop.
    if (frame === null && card && shownAnchor !== null) frame = timers.raf(track);
  }

  function hide(): void {
    stopTracking();
    shownAnchor = null;
    card?.remove();
    card = null;
    arrow = null;
    if (root) root.hidden = true;
  }

  function show(o: { title: string; body: string; anchor: AnchorKey; art?: string; hideDisable?: boolean }): void {
    hide();
    const r = ensureRoot();
    const title = h(doc, 'h2', 'dwtip-title', o.title);
    const body = h(doc, 'p', 'dwtip-body', o.body);
    let art: HTMLElement | null = null;
    if (o.art) {
      // The markup is ours (art.ts escapes every label); innerHTML on this one div only.
      art = h(doc, 'div', 'dwtip-art');
      const tpl = doc.createElement('template');
      tpl.innerHTML = o.art;
      art.append(tpl.content);
    }
    const got = button(doc, TIPS_COPY.gotIt, { onClick: () => { got.blur(); cb.onGotIt(); } });
    got.className = 'dwtip-btn';
    const box = checkbox(doc, TIPS_COPY.disable, {
      onChange: (checked) => {
        // A focused checkbox counts as a text field to the game's keyboard handler (input/BrowserDefaults.ts
        // isKeyboardField), so movement keys would stop until focus left it.
        box.input.blur();
        cb.onDisable(checked);
      },
    });
    box.label.className = 'dwtip-check';
    // A press on the box that never becomes a change (released elsewhere) would leave focus on an INPUT, which the
    // game's keyboard handler treats as a text field: never keep focus there.
    box.input.addEventListener('focus', () => box.input.blur());
    const actions = o.hideDisable ? h(doc, 'div', 'dwtip-actions', got) : h(doc, 'div', 'dwtip-actions', got, box.label);
    arrow = h(doc, 'div', 'dwtip-arrow');
    card = h(doc, 'div', 'dwtip-card', arrow, title, art, body, actions);
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', o.title);
    // The card is on top of the world and the panels but must not act on them: presses and clicks end here.
    // Escape is a key event and is left alone, so the game's own Escape handling is unchanged.
    // Releases (mouseup, pointerup) are NOT stopped: a panel drag ends on a bubble-phase document mouseup, and a
    // drag released over the card would otherwise leave the panel stuck to the cursor.
    for (const type of ['mousedown', 'pointerdown', 'click', 'dblclick', 'wheel'] as const) {
      card.addEventListener(type, (e) => e.stopPropagation());
    }
    // The game's context-menu suppressor is bubble-phase on the document, so stopping the event here would let the
    // native menu open on the card: cancel it as well.
    card.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); });
    r.appendChild(card);
    r.hidden = false;
    shownAnchor = o.anchor;
    place();
    if (frame === null && card && shownAnchor !== null) frame = timers.raf(track);
  }

  return {
    anchorRect,
    show,
    hide,
    isVisible: () => card !== null,
    destroy() { hide(); root?.remove(); root = null; },
  };
}
