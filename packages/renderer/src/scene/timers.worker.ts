/**
 * The page's timers while Claude plays (workerTimers.ts): a dedicated
 * worker's setTimeout / setInterval, which the browser doesn't throttle the
 * way it does a hidden or covered page's. {op:'set', id, ms, repeat} arms,
 * {op:'clear', id} disarms; the worker posts the id each time one fires.
 * {op:'done', id}: the page has run a repeating one (PacedBeat).
 */
import { PacedBeat } from '@ac/network/PacedBeat.js';

const once = new Map<number, ReturnType<typeof setTimeout>>();
const beats = new Map<number, PacedBeat>();
self.onmessage = (e: MessageEvent<{ op: 'set' | 'clear' | 'done'; id: number; ms?: number; repeat?: boolean }>) => {
  const { op, id, ms = 0, repeat = false } = e.data;
  if (op === 'done') { beats.get(id)?.done(); return; }
  clearTimeout(once.get(id)); once.delete(id);
  beats.get(id)?.stop(); beats.delete(id);
  if (op !== 'set') return;
  const post = () => (self as unknown as Worker).postMessage(id);
  if (repeat) beats.set(id, new PacedBeat(post, Math.max(4, ms)));
  else once.set(id, setTimeout(() => { once.delete(id); post(); }, Math.max(0, ms)));
};
