/**
 * Asks the browser for the next drawn frame; when the page is behind the server's messages, only once the ones already
 * waiting have been handled.
 *
 * BUG.slow-page-draws-over-messages (2026-12-31) — each frame asked for the next as it began. Once a frame took longer
 * than the browser's own frame interval another was always due, and Chrome ran it before the queued messages: a crowded
 * fight with the CPU slowed 40 times drew 1.6 frames a second while the messages waited 33 s, then 133 s, and the wait
 * only grew (129 of 189 s in frames, 37 s in messages). A player's 4 GB laptop went from 3 to 87 s behind in 25 minutes and
 * the character died fighting what it had seen a minute before. Retail handled its network messages in the same loop
 * as each frame, so it was never more than one frame behind.
 *
 * A page that keeps up never waits here: its latest message is under FRAME_WAIT_BEHIND_MS old.
 */
export const FRAME_WAIT_BEHIND_MS = 500;
/**
 * The longest a frame waits for the messages: the screen goes on moving however many there are. The message line keeps
 * this limit (afterQueued's withinMs): a timer comes due behind the same waiting messages, and an AC1999 crowd at 40
 * times slower drew one frame in 52 s. The timer here is for a line that has gone quiet.
 *
 * Both count from when the page is free again, not from when the frame began (BUG.frame-wait-spent-by-the-frame): a
 * browser drawing one frame in 4 s had the second used up before its first message, handled one or two a frame and
 * went 11, then 32 s behind (AC1999, 2027-01-01).
 */
export const FRAME_WAIT_MAX_MS = 1000;

export interface FramePacerDeps {
  /** Ask the browser for a frame (requestAnimationFrame of the draw). */
  request: () => void;
  /** Age of the newest server message or link sample the page has handled, ms; null before the first. */
  behindMs: () => number | null;
  /** Call back once the messages already waiting are handled, or `withinMs` has passed (NetConnection.afterQueued); undefined: no such line. */
  afterQueued: () => ((cb: () => void, withinMs: number) => void) | undefined;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
}

export class FramePacer {
  private wait: { timer: unknown } | null = null;

  constructor(private readonly deps: FramePacerDeps) {}

  /** A frame is being held for the messages: no undrawn step in its place (BackgroundTicker). */
  get waiting(): boolean { return this.wait !== null; }

  /** As a frame begins: ask for the one after it. */
  next(): void {
    const { deps } = this;
    const behind = deps.behindMs();
    const after = behind !== null && behind > FRAME_WAIT_BEHIND_MS ? deps.afterQueued() : undefined;
    if (!after) { deps.request(); return; }
    const wait: { timer: unknown } = { timer: null };
    this.wait = wait;
    const go = (): void => {
      if (this.wait !== wait) return; // the other of the two came first
      this.wait = null;
      (deps.clearTimer ?? ((id) => clearTimeout(id as never)))(wait.timer);
      deps.request();
    };
    const setTimer = deps.setTimer ?? setTimeout;
    // The first runs only once this frame is over; the limit starts there.
    wait.timer = setTimer(() => { if (this.wait === wait) wait.timer = setTimer(go, FRAME_WAIT_MAX_MS); }, 0);
    after(go, FRAME_WAIT_MAX_MS);
  }
}
