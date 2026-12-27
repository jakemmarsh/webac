/**
 * BUG.hidden-page-runs-minutes-behind — a hidden page's step is driven by a worker's beat. Beats posted whatever the page
 * did lined up in front of the server's messages once a step took longer than the beat (prod 2026-12-27: pages up to
 * 8 min behind, "held" in portal space by an UnHide waiting in line). The shipped worker files run here against a page
 * with one queue, as a browser's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackgroundTicker } from '../packages/renderer/src/scene/BackgroundTicker';
import { installWorkerTimers, type TimerHost } from '../packages/renderer/src/scene/workerTimers';

beforeEach(() => { vi.useFakeTimers(); vi.resetModules(); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

/** A page: tasks run one at a time, first come first served, each costing time. */
function page() {
  const queue: Array<{ at: number; run: () => void }> = [];
  let maxWait = 0;
  let maxQueue = 0;
  return {
    enqueue: (run: () => void): void => { queue.push({ at: Date.now(), run }); maxQueue = Math.max(maxQueue, queue.length); },
    async run(ms: number): Promise<void> {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const task = queue.shift();
        if (!task) { await vi.advanceTimersByTimeAsync(1); continue; }
        maxWait = Math.max(maxWait, Date.now() - task.at);
        task.run();
        await vi.advanceTimersByTimeAsync(cost);
        cost = 0;
      }
    },
    get maxWait() { return maxWait; },
    get maxQueue() { return maxQueue; },
  };
}
let cost = 0;

/** The shipped worker file behind a Worker-shaped port whose messages wait in the page's queue. */
async function worker(file: string, p: ReturnType<typeof page>) {
  const self: { onmessage: ((e: { data: unknown }) => void) | null; postMessage: (m: unknown) => void } = { onmessage: null, postMessage: () => {} };
  vi.stubGlobal('self', self);
  await import(file);
  const port = { onmessage: null as ((e: MessageEvent) => void) | null, terminate() {},
    // The page's answer leaves when its task is over.
    postMessage(m: unknown) { if (cost) setTimeout(() => self.onmessage?.({ data: m }), cost); else self.onmessage?.({ data: m }); } };
  self.postMessage = (m) => p.enqueue(() => port.onmessage?.({ data: m } as MessageEvent));
  return port;
}

const STEP_MS = 120; // more than the 50 ms beat

describe('a hidden page whose step takes longer than the beat', () => {
  it('handles a server message within a step or two, ten minutes on', async () => {
    const p = page();
    const w = await worker('../packages/renderer/src/scene/frameTicker.worker.ts', p);
    let steps = 0;
    new BackgroundTicker(() => { steps++; cost = STEP_MS; }, () => Date.now(), () => w as never).start();
    let late = 0;
    const server = setInterval(() => { const at = Date.now(); p.enqueue(() => { late = Math.max(late, Date.now() - at); }); }, 200);
    await p.run(600_000);
    clearInterval(server);
    expect(steps).toBeGreaterThan(3000); // still played, at the pace the page can keep
    expect(late).toBeLessThan(2 * STEP_MS + 50);
    expect(p.maxQueue).toBeLessThan(8);
  });

  it('a quick page still steps on every beat', async () => {
    const p = page();
    const w = await worker('../packages/renderer/src/scene/frameTicker.worker.ts', p);
    let steps = 0;
    new BackgroundTicker(() => { steps++; cost = 5; }, () => Date.now(), () => w as never).start();
    await p.run(10_000);
    expect(steps).toBeGreaterThan(180);
  });

  it('a step that throws does not stop the beat', async () => {
    const p = page();
    const w = await worker('../packages/renderer/src/scene/frameTicker.worker.ts', p);
    let steps = 0;
    new BackgroundTicker(() => { steps++; throw new Error('one bad frame'); }, () => Date.now(), () => w as never).start();
    const enqueue = p.enqueue;
    p.enqueue = (run) => enqueue(() => { try { run(); } catch { /* the browser reports it and goes on */ } });
    await p.run(5000);
    expect(steps).toBeGreaterThan(50);
  });
});

describe('the page timers of a tab Claude plays', () => {
  it('a slow repeating timer does not line up behind itself; timeouts and clear work as before', async () => {
    const p = page();
    const w = await worker('../packages/renderer/src/scene/timers.worker.ts', p);
    const native = () => 1 as never;
    const h = { setTimeout: native, setInterval: native, clearTimeout: () => {}, clearInterval: () => {} } as unknown as TimerHost;
    expect(installWorkerTimers(h, () => w as never)).toBe(true);
    let runs = 0, fired = 0;
    const id = h.setInterval(() => { runs++; cost = STEP_MS; }, 50);
    await p.run(60_000);
    expect(runs).toBeGreaterThan(300);
    expect(p.maxWait).toBeLessThan(2 * STEP_MS);
    h.setTimeout(() => { fired++; }, 100);
    h.clearInterval(id as never);
    await p.run(1000);
    const after = runs;
    await p.run(1000);
    expect([fired, runs - after]).toEqual([1, 0]);
  });
});
