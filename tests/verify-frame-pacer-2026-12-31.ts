/**
 * BUG.slow-page-draws-over-messages: a page behind the server's messages asks for its next frame only once the messages
 * already waiting are handled; a page that keeps up asks at once, as before.
 */
import { describe, it, expect, vi } from 'vitest';
import { hostClientConnection, type NetCommand, type NetReply } from '@ac/network';
import { FramePacer, FRAME_WAIT_BEHIND_MS, FRAME_WAIT_MAX_MS } from '../packages/renderer/src/scene/FramePacer.js';
import { NetWorkerClient, type NetWorkerEndpoint } from '../packages/renderer/src/network/NetWorkerClient.js';

function rig(behind: number | null, line = true) {
  const queued: Array<() => void> = [];
  const timers: Array<{ cb: () => void; ms: number; on: boolean }> = [];
  const request = vi.fn();
  const pacer = new FramePacer({
    request, behindMs: () => behind,
    afterQueued: () => (line ? (cb) => { queued.push(cb); } : undefined),
    setTimer: (cb, ms) => { const t = { cb, ms, on: true }; timers.push(t); return t; },
    clearTimer: (t) => { (t as { on: boolean }).on = false; },
  });
  return { pacer, request, queued, timers };
}

describe('FramePacer', () => {
  it.each([[null], [0], [FRAME_WAIT_BEHIND_MS]])('asks at once when the page keeps up (behind %s)', (behind) => {
    const r = rig(behind);
    r.pacer.next();
    expect(r.request).toHaveBeenCalledTimes(1);
    expect(r.queued).toHaveLength(0);
    expect(r.pacer.waiting).toBe(false);
  });

  it('asks at once on a connection with no line of its own', () => {
    const r = rig(60_000, false);
    r.pacer.next();
    expect(r.request).toHaveBeenCalledTimes(1);
  });

  it('waits for the messages when behind, then asks exactly once', () => {
    const r = rig(FRAME_WAIT_BEHIND_MS + 1);
    r.pacer.next();
    expect(r.request).not.toHaveBeenCalled();
    expect(r.pacer.waiting).toBe(true);
    r.queued[0]!();
    expect(r.request).toHaveBeenCalledTimes(1);
    expect(r.pacer.waiting).toBe(false);
    for (const t of r.timers) t.cb();
    expect(r.timers.filter((t) => t.ms > 0)).toHaveLength(0);
    expect(r.request).toHaveBeenCalledTimes(1);
  });

  it('draws anyway after the longest wait, and a late answer does not ask twice', () => {
    const r = rig(60_000);
    r.pacer.next();
    expect(r.timers[0]!.ms).toBe(0); // due when this frame is over, however long it takes
    r.timers[0]!.cb();
    expect(r.request).not.toHaveBeenCalled();
    expect(r.timers[1]!.ms).toBe(FRAME_WAIT_MAX_MS);
    r.timers[1]!.cb();
    expect(r.request).toHaveBeenCalledTimes(1);
    r.pacer.next(); // the next frame holds again; the first marker's late answer must not release it
    r.queued[0]!();
    expect(r.request).toHaveBeenCalledTimes(1);
    r.queued[1]!();
    expect(r.request).toHaveBeenCalledTimes(2);
  });
});

describe('NetWorkerClient.afterQueued', () => {
  it('calls back behind every message the worker had already sent, in order', () => {
    const toPage: NetReply[] = [];
    let page: ((ev: { data: NetReply }) => void) | null = null;
    let worker: ((ev: { data: NetCommand }) => void) | null = null;
    const stop = hostClientConnection({
      postMessage: (m) => { toPage.push(m); },
      addEventListener: (_t, l) => { worker = l; },
    });
    const client = new NetWorkerClient({
      postMessage: (m: NetCommand) => { worker!({ data: m }); },
      addEventListener: (_t: string, l: (ev: { data: NetReply }) => void) => { page = l; },
    } as unknown as NetWorkerEndpoint, 'ws://x');
    const seen: string[] = [];
    client.on((e) => seen.push(e.type));
    toPage.push({ t: 'event', event: { type: 'status' } as never, snap: { connected: true, link: { connected: true, secondsSinceLastPacket: 0 }, at: 1, loss: 0 } });
    client.afterQueued(() => seen.push('first'), 1000);
    client.afterQueued(() => seen.push('second'), 1000);
    expect(seen).toEqual([]);
    for (const m of toPage.splice(0)) page!({ data: m });
    expect(seen).toEqual(['status', 'first', 'second']);
    stop();
  });

  it('a frame longer than the limit does not use it up: the waiting messages are still handled before the next one', () => {
    let now = 0;
    let page: ((ev: { data: NetReply }) => void) | null = null;
    const client = new NetWorkerClient({
      postMessage: () => {},
      addEventListener: (_t: string, l: (ev: { data: NetReply }) => void) => { page = l; },
    } as unknown as NetWorkerEndpoint, 'ws://x', {}, () => now);
    const snap = { connected: true, link: { connected: true, secondsSinceLastPacket: 0 }, at: 1, loss: 0 };
    const seen: string[] = [];
    client.on(() => { seen.push('message'); now += 1; });
    client.afterQueued(() => seen.push('held frame'), 1000); // as the frame begins
    now += 4000; // and it takes 4 s to draw
    for (let i = 0; i < 5; i++) page!({ data: { t: 'event', event: { type: 'status' } as never, snap } });
    page!({ data: { t: 'marked', snap } });
    expect(seen).toEqual(['message', 'message', 'message', 'message', 'message', 'held frame']);
  });

  it('calls back in the middle of a long line once the time is up, and never twice', () => {
    let now = 0;
    let page: ((ev: { data: NetReply }) => void) | null = null;
    const client = new NetWorkerClient({
      postMessage: () => {},
      addEventListener: (_t: string, l: (ev: { data: NetReply }) => void) => { page = l; },
    } as unknown as NetWorkerEndpoint, 'ws://x', {}, () => now);
    const snap = { connected: true, link: { connected: true, secondsSinceLastPacket: 0 }, at: 1, loss: 0 };
    const seen: string[] = [];
    client.on(() => { seen.push('message'); now += 400; }); // no timer can run between these
    client.afterQueued(() => seen.push('held frame'), 1000);
    client.afterQueued(() => seen.push('later'), 60_000);
    for (let i = 0; i < 4; i++) page!({ data: { t: 'event', event: { type: 'status' } as never, snap } });
    expect(seen).toEqual(['message', 'message', 'message', 'held frame', 'message']);
    page!({ data: { t: 'marked', snap } }); // the first one's own answer
    expect(seen).toHaveLength(5);
    page!({ data: { t: 'marked', snap } });
    expect(seen).toEqual(['message', 'message', 'message', 'held frame', 'message', 'later']);
  });
});
