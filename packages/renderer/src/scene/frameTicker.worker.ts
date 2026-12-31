/**
 * The background frame ticker (BackgroundTicker.ts): a steady beat from a
 * dedicated worker, whose timers the browser does not throttle the way it
 * stops a hidden or covered page's requestAnimationFrame and timers.
 * Message `ms` > 0 starts (or retimes) the beat; 0 stops it; BEAT_DONE says
 * the page has finished the last one (PacedBeat).
 */
import { BEAT_DONE, PacedBeat } from '@ac/network/PacedBeat.js';

let beat: PacedBeat | null = null;
self.onmessage = (e: MessageEvent<number>) => {
  if (e.data === BEAT_DONE) { beat?.done(); return; }
  beat?.stop();
  beat = e.data > 0 ? new PacedBeat(() => (self as unknown as Worker).postMessage(0), e.data) : null;
};
