/**
 * Keep a panel's scroll positions across a rebuild of its DOM.
 *
 * Retail updates a list in place: the list box owns its scroll offset and a
 * re-list of the same container leaves it where it was, clamped to the new
 * content.
 *  - End of retail: UIElement_ItemList::ServerSaysMoveItem @ 004e5000 re-lists
 *    the shown container through ItemList_SetParentContainer @ 004e49d0
 *    (ItemList_Flush, then ItemList_AddItem per object). Neither touches the
 *    list box's m_iScrollableY. UIElement_Scrollable::SetScrollableXY
 *    @ 004740c0 clamps the offset to [0, content - view]. Only a click that
 *    opens a different container scrolls the child list home
 *    (UIElement_ItemList::ListenToElementMessage @ 004e4d50, openItemID
 *    changed → UIElement_ListBox::ScrollToHome @ 0048b120).
 *  - 1999: ItemList_SetParentContainer @ 0x0053b330 saves the offset
 *    (+0x138 / +0x130) when the container is the one already shown, re-adds
 *    the items, then puts it back through 0x005d4460, which clamps it
 *    (0x005d4860). A different container starts at 0, 0.
 *
 * Ours tears most panels down and renders them again, so every viewport
 * starts at the top unless its offset is carried over. Mark a rebuilt
 * scroll viewport with `data-scroll-key` (or rely on its `data-element-id`);
 * the key path of keyed ancestors names it, so a key that carries its
 * context (the shown pack, the tab) starts a new context at the top, as
 * retail's ScrollToHome does.
 *
 * The same goes for what the player is typing (captureTyping / restoreTyping,
 * BUG.redraw-wipes-typing): retail's edit fields live through a list update.
 */

import { onNextFrame } from './NextFrame.js';

export interface ScrollOffset { top: number; left: number }
export type ScrollSnapshot = Map<string, ScrollOffset>;

/**
 * Offsets a hidden tab still owes its viewports (BUG.hidden-tab-panel-leak). Setting scrollTop makes the browser queue
 * a scroll event for the next frame, which a hidden tab never runs, and the queue holds the element: every rebuild of
 * a scrolled list kept the list it replaced. A hidden tab's offset waits here, keyed weakly, and goes on at the first
 * drawn frame; every reader below sees it as the viewport's offset meanwhile.
 */
const owed = new WeakMap<HTMLElement, ScrollOffset>();

/** Where a viewport is scrolled to, counting an offset it is still owed. */
export function scrollTopOf(el: HTMLElement): number { return owed.get(el)?.top ?? (el.scrollTop || 0); }
function scrollLeftOf(el: HTMLElement): number { return owed.get(el)?.left ?? (el.scrollLeft || 0); }

/** Put a freshly rebuilt viewport at `top`: at once in a drawn tab, at the first drawn frame in a hidden one. */
export function putScrollTop(el: HTMLElement, top: number): void {
  if (!owe(el, top, el.scrollLeft || 0, () => { el.scrollTop = owed.get(el)?.top ?? top; })) el.scrollTop = top;
}

/** In a hidden tab, note the offset and leave `apply` for the first drawn frame; false = the tab is drawn, apply now. */
function owe(el: HTMLElement, top: number, left: number, apply: () => void): boolean {
  if (el.ownerDocument?.visibilityState !== 'hidden') { owed.delete(el); return false; }
  const waiting = owed.has(el);
  owed.set(el, { top, left });
  if (!waiting) onNextFrame(el, () => { if (owed.has(el)) { apply(); owed.delete(el); } });
  return true;
}

const KEYED = '[data-scroll-key], [data-element-id]';

function keyOf(el: HTMLElement): string {
  return el.dataset.scrollKey !== undefined ? `k:${el.dataset.scrollKey}` : `e:${el.dataset.elementId ?? ''}`;
}

/** The key path from `el` up to (not including) `root`. */
export function scrollKeyPath(el: HTMLElement, root: HTMLElement): string {
  const parts: string[] = [];
  for (let e: HTMLElement | null = el; e && e !== root; e = e.parentElement) {
    if (e.dataset.scrollKey !== undefined || e.dataset.elementId !== undefined) parts.push(keyOf(e));
  }
  return parts.join('<');
}

/** Every keyed viewport under `root` that is scrolled away from its origin. */
export function captureScroll(root: HTMLElement | null | undefined): ScrollSnapshot {
  const out: ScrollSnapshot = new Map();
  if (!root) return out;
  for (const el of root.querySelectorAll<HTMLElement>(KEYED)) {
    const top = scrollTopOf(el);
    const left = scrollLeftOf(el);
    if (top > 0 || left > 0) out.set(scrollKeyPath(el, root), { top, left });
  }
  return out;
}

/**
 * The offset clamped to what `el` can scroll now (SetScrollableXY's clamp).
 * An element with no laid-out size yet keeps the offset as given; the
 * browser clamps a scrollTop it cannot reach on its own.
 */
export function clampScroll(el: HTMLElement, top: number, left: number): ScrollOffset {
  const maxTop = el.scrollHeight > 0 ? Math.max(0, el.scrollHeight - el.clientHeight) : top;
  const maxLeft = el.scrollWidth > 0 ? Math.max(0, el.scrollWidth - el.clientWidth) : left;
  return { top: Math.max(0, Math.min(top, maxTop)), left: Math.max(0, Math.min(left, maxLeft)) };
}

/** Put a viewport at an offset (clamped) and let its DAT scrollbar thumb follow. */
export function applyScroll(el: HTMLElement, top: number, left = 0): void {
  if (scrollTopOf(el) === top && scrollLeftOf(el) === left) return;
  if (owe(el, top, left, () => { const o = owed.get(el)!; owed.delete(el); applyScroll(el, o.top, o.left); })) return;
  const c = clampScroll(el, top, left);
  if (el.scrollTop === c.top && el.scrollLeft === c.left) return;
  el.scrollTop = c.top;
  el.scrollLeft = c.left;
  el.dispatchEvent(new Event('scroll'));
}

/**
 * The key paths under `root` that the snapshot names but that do not sit at
 * their (clamped) offset: a restore the browser did not take, e.g. onto a
 * viewport with no layout box yet. Empty when every match was kept.
 */
export function unrestoredScroll(root: HTMLElement | null | undefined, snap: ScrollSnapshot): string[] {
  if (!root || snap.size === 0) return [];
  const out: string[] = [];
  for (const el of root.querySelectorAll<HTMLElement>(KEYED)) {
    const path = scrollKeyPath(el, root);
    const s = snap.get(path);
    if (!s || owed.has(el)) continue; // an owed offset is on its way
    const want = clampScroll(el, s.top, s.left);
    if (Math.abs((el.scrollTop || 0) - want.top) > 1 || Math.abs((el.scrollLeft || 0) - want.left) > 1) {
      out.push(`${path} (at ${el.scrollTop || 0}, wanted ${want.top})`);
    }
  }
  return out;
}

/** Restore a snapshot onto the rebuilt `root`; returns how many viewports matched. */
export function restoreScroll(root: HTMLElement | null | undefined, snap: ScrollSnapshot): number {
  if (!root || snap.size === 0) return 0;
  let n = 0;
  for (const el of root.querySelectorAll<HTMLElement>(KEYED)) {
    const s = snap.get(scrollKeyPath(el, root));
    if (!s) continue;
    applyScroll(el, s.top, s.left);
    n++;
  }
  return n;
}

type EditField = HTMLInputElement | HTMLTextAreaElement;
const EDIT_FIELDS = 'input[type="text"], textarea';

/** An edit field's text, and its selection when it had the keyboard. */
interface TypedText { value: string; focus: { start: number; end: number } | null }
export type TypingSnapshot = Map<string, TypedText>;

/** The field's own class (its first) and where it sits. Not every class: a DAT field's style class is numbered anew each time it is built. */
function fieldKey(el: EditField, root: HTMLElement): string {
  return `${el.classList[0] ?? ''}<${scrollKeyPath(el, root)}`;
}

/** Every edit field under `root` that holds text or the keyboard. */
export function captureTyping(root: HTMLElement | null | undefined): TypingSnapshot {
  const out: TypingSnapshot = new Map();
  if (!root?.isConnected) return out;
  for (const el of root.querySelectorAll<EditField>(EDIT_FIELDS)) {
    const focused = el.ownerDocument.activeElement === el;
    if (!el.value && !focused) continue;
    out.set(fieldKey(el, root), {
      value: el.value,
      focus: focused ? { start: el.selectionStart ?? el.value.length, end: el.selectionEnd ?? el.value.length } : null,
    });
  }
  return out;
}

/**
 * Put typed text back into the rebuilt fields. The field with the keyboard gets its text, caret and
 * focus back; any other one only when the rebuild left it empty, so a value the panel itself fills
 * in is never overwritten with the one from before. An `input` event lets the painted glyphs and the
 * buttons that depend on the text follow.
 */
export function restoreTyping(root: HTMLElement | null | undefined, snap: TypingSnapshot): void {
  if (!root || snap.size === 0) return;
  for (const el of root.querySelectorAll<EditField>(EDIT_FIELDS)) {
    const s = snap.get(fieldKey(el, root));
    if (!s || (!s.focus && el.value)) continue;
    const changed = el.value !== s.value;
    el.value = s.value;
    if (s.focus) {
      el.focus({ preventScroll: true });
      el.setSelectionRange(s.focus.start, s.focus.end);
    }
    if (changed) el.dispatchEvent(new Event('input'));
  }
}
