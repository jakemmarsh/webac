/**
 * A reporter's cap: at most `max` events in any `windowMs`. The bridge bounds each address as well.
 *
 * TELEM.long-page-caps (2026-12-31): the caps used to be per page for good. A page left playing for 42 h had spent its 64
 * resource beats at 16 h and its 200 refusals, and said nothing for the 19 h in which it fell 87 s behind the server and
 * its character died. A broken page is bounded by the rate; a long one keeps reporting.
 */
export class WindowCap {
  private readonly times: number[] = [];
  constructor(private readonly max: number, private readonly windowMs: number = PAGE_CAP_WINDOW_MS) {}

  /** No room for another event at `now`. */
  full(now: number): boolean {
    while (this.times.length && now - this.times[0] >= this.windowMs) this.times.shift();
    return this.times.length >= this.max;
  }

  /** Take a place for one event; false when there is none. */
  take(now: number): boolean {
    if (this.full(now)) return false;
    this.times.push(now);
    return true;
  }
}

/** The window of the page's sparse events: what a fresh page may send, every six hours. */
export const PAGE_CAP_WINDOW_MS = 6 * 3600_000;
