/**
 * A plugin window's list of fixed-height rows, drawn only where it is looked at.
 *
 * BUG.goarrow-list-canvas-flood (prod 2026-12-22): GoArrow's Search with no text lists every location of the
 * era (4,463 at end of retail), and each row drew two text canvases, so the window held about 8,900 backed
 * canvases and every redraw (any click in it) made 8,900 more before the old ones were retired: past the
 * machine's 16,384 graphics-surface limit.
 *
 * The list keeps its whole scroll extent (`inner` is `count * rowHeight` tall, so the scrollbar and its thumb
 * are as they were) and holds a row element only for the rows in view plus `overscan` either side. A scroll
 * removes the rows that left and builds the ones that entered; rows that stay are not touched. A row is built
 * by the caller's `row(i)`, with its own listeners, exactly as a full list would build it.
 *
 * Rows in the column's flow sit under a spacer that stands for the rows above them; rows the caller places
 * itself (Splitpea's cards, absolute at `i * rowHeight`) ignore it. One mechanism for every plugin window's
 * long list: GoArrow's location lists, Splitpea's spell cards (which had its own copy), UB's dungeon list.
 */
export const WINDOWED_ROWS_OVERSCAN = 4;

/** The rows `[first, last)` to hold for a viewport `viewHeight` tall scrolled to `scrollTop`. */
export function windowedRange(count: number, rowHeight: number, scrollTop: number, viewHeight: number, overscan: number = WINDOWED_ROWS_OVERSCAN): { first: number; last: number } {
  if (count <= 0 || rowHeight <= 0) return { first: 0, last: 0 };
  // A list scrolled past its (new, shorter) end shows its last page, as the browser clamps the offset.
  const top = Math.max(0, Math.min(Number.isFinite(scrollTop) ? scrollTop : 0, Math.max(0, count * rowHeight - viewHeight)));
  const first = Math.max(0, Math.floor(top / rowHeight) - overscan);
  const last = Math.min(count, Math.ceil((top + Math.max(0, viewHeight)) / rowHeight) + overscan);
  return { first, last: Math.max(first, last) };
}

export interface WindowedRows {
  /** Draw the rows for where the list is scrolled now (the scroll listener calls this). */
  refresh(): void;
  /** The rows held now, `[first, last)`. */
  range(): { first: number; last: number };
  /** Stop following the scroller (before the same scroller is given another list). The rows drawn stay. */
  dispose(): void;
}

/**
 * `inner`: the column the rows go in (a child of `scroller`, the element that scrolls). `viewHeight` stands in
 * while the scroller has no laid-out height (a window drawn before it is attached).
 */
export function windowedRows(o: { inner: HTMLElement; scroller: HTMLElement; count: number; rowHeight: number; viewHeight: number; row: (i: number) => HTMLElement; overscan?: number }): WindowedRows {
  const { inner, scroller, count, rowHeight } = o;
  const spacer = document.createElement('div');
  spacer.dataset.windowedSpacer = '1';
  Object.assign(spacer.style, { height: '0px', flexShrink: '0', pointerEvents: 'none' });
  inner.dataset.windowedRows = String(count);
  Object.assign(inner.style, { height: `${count * rowHeight}px`, flexShrink: '0', boxSizing: 'content-box' });
  inner.appendChild(spacer);
  const held = new Map<number, HTMLElement>();
  let drawn = { first: 0, last: 0 };
  const refresh = (): void => {
    const next = windowedRange(count, rowHeight, scroller.scrollTop, scroller.clientHeight || o.viewHeight, o.overscan);
    if (next.first === drawn.first && next.last === drawn.last && held.size === next.last - next.first) return;
    for (const [i, el] of held) if (i < next.first || i >= next.last) { el.remove(); held.delete(i); }
    spacer.style.height = `${next.first * rowHeight}px`;
    let prev: Element = spacer;
    for (let i = next.first; i < next.last; i++) {
      let el = held.get(i);
      if (!el) { el = o.row(i); el.dataset.windowedRow = String(i); held.set(i, el); }
      if (el.previousElementSibling !== prev || el.parentElement !== inner) prev.after(el);
      prev = el;
    }
    drawn = next;
  };
  scroller.addEventListener('scroll', refresh);
  refresh();
  return { refresh, range: () => ({ ...drawn }), dispose: () => scroller.removeEventListener('scroll', refresh) };
}
