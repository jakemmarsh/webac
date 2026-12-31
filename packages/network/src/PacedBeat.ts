/**
 * A repeating beat a worker sends the page, one at a time: the next goes out only once the page has answered the last,
 * as the browser's own setInterval never queues a second call behind a late one.
 *
 * BUG.hidden-page-runs-minutes-behind (2026-12-27) — the background workers posted every 50 ms whatever the page did. A
 * hidden page whose step took longer (thousands of objects, a covered window's low priority) got a longer line of beats
 * each second, and the server's messages wait in the same line: pages 20 s to 8 min behind the server on every
 * `portal_arrival_held` of a day (`snapAgeMs` = `heldMs`), a character standing in portal space long after it was let in.
 *
 * Every repeating post a worker makes to the page goes through this: the frame ticker, the worker timers and the network
 * worker's link snapshot (NetWorker.ts).
 */
export class PacedBeat {
  private waiting = false;
  /** The timer came round while the last beat was still out. */
  private skipped = false;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(private readonly post: () => void, ms: number) {
    this.timer = setInterval(() => {
      if (this.waiting) this.skipped = true;
      else this.beat();
    }, ms);
  }

  private beat(): void {
    this.waiting = true;
    this.skipped = false;
    this.post();
  }

  /** The page is done with the last beat. `catchUp`: one that came due meanwhile goes at once, not at the next round. */
  done(catchUp = false): void {
    this.waiting = false;
    if (catchUp && this.skipped) this.beat();
  }

  stop(): void { clearInterval(this.timer); }
}

/** The page's answer to the frame ticker's beat, once its step is over. */
export const BEAT_DONE = -1;
