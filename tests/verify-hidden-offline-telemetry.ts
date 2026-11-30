/**
 * BUG.hidden-offline-telemetry-lost — production, trace 71e0a7bc05ddb632 (end
 * of retail, build 4eb418e90146, 2026-11-29): a hidden tab's network went
 * away, the bridge's ping check ended the session, and every resume attempt
 * failed to open a socket. resume_ended and one connect_failed arrived after
 * the network came back; the drop's world_left and the earlier connect_failed
 * reports never did. A hidden page sent by sendBeacon, never retried.
 *
 * These tests drive the real reporters over the real browser transport
 * (TelemetryOutbox.defaultTelemetrySend), with `navigator` / `fetch` /
 * `document` stubbed: a hidden page sends by fetch and keeps what is refused,
 * offline it sends nothing and waits for 'online' (or the tick), and only an
 * unloading page (pagehide, a reload the page starts) uses the beacon.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  TelemetryOutbox, defaultTelemetrySend, watchPageLifecycle, markPageLeaving, pageLeaving,
  OUTBOX_MAX, KEPT_OUTCOMES, LEAVE_MARK_MS, RETRY_MS,
} from '../packages/renderer/src/telemetry/TelemetryOutbox';
import { WorldReporter } from '../packages/renderer/src/telemetry/WorldReporter';
import { PreworldReporter } from '../packages/renderer/src/telemetry/PreworldReporter';
import { sanitizeClientWorld } from '../services/ws-tcp-bridge/src/clientWorld';
import { sanitizeClientPreworld } from '../services/ws-tcp-bridge/src/clientPreworld';
import { RecentEventIds } from '../services/ws-tcp-bridge/src/eventIds';

const ERAS = ['eor', 'dark-majesty', 'ac1999-retail'] as const;
const flush = () => new Promise<void>(r => setTimeout(r, 0));

/**
 * A browser: hidden or visible, onLine true/false, and a network that may be
 * down while onLine still says true (fetch rejects, as ERR_INTERNET_DISCONNECTED
 * does). Beacons the dead network takes are lost, as in production.
 */
function browser(o: { hidden: boolean; onLine: boolean; netUp: boolean }) {
  const state = { ...o };
  const fetched: Array<Record<string, unknown>> = [];
  const beaconed: Array<Record<string, unknown>> = [];
  let fetchCalls = 0;
  let beaconCalls = 0;
  vi.stubGlobal('document', { get visibilityState() { return state.hidden ? 'hidden' : 'visible'; } });
  vi.stubGlobal('navigator', {
    get onLine() { return state.onLine; },
    sendBeacon: (_u: string, b: Blob) => {
      beaconCalls++;
      if (state.netUp) void b.text().then(t => beaconed.push(JSON.parse(t) as Record<string, unknown>));
      return true; // queued: its fate is unknown
    },
  });
  vi.stubGlobal('fetch', (_u: string, init: RequestInit) => {
    fetchCalls++;
    if (!state.netUp) return Promise.reject(new TypeError('Failed to fetch'));
    fetched.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return Promise.resolve(new Response(null));
  });
  return { state, fetched, beaconed, calls: () => ({ fetch: fetchCalls, beacon: beaconCalls }) };
}

/** A window / document pair whose listeners keep every registration (the real lifecycle watcher among them). */
function page() {
  const winL = new Map<string, Array<() => void>>();
  const docL = new Map<string, Array<() => void>>();
  const ticks: Array<() => void> = [];
  const add = (m: Map<string, Array<() => void>>) => (t: string, l: () => void) => { m.set(t, [...(m.get(t) ?? []), l]); };
  const win = { addEventListener: add(winL), setInterval: (f: () => void) => { ticks.push(f); return 1; } };
  const doc = { get visibilityState() { return (globalThis.document as { visibilityState?: string } | undefined)?.visibilityState ?? 'visible'; }, addEventListener: add(docL) };
  // The lifecycle watcher registers first, as the module's load does on the real window.
  watchPageLifecycle(win as never);
  return {
    win, doc,
    fire: (t: string) => (winL.get(t) ?? []).forEach(f => f()),
    fireDoc: (t: string) => (docL.get(t) ?? []).forEach(f => f()),
    tick: () => ticks.forEach(f => f()),
  };
}

afterEach(() => {
  // A pageshow clears the leaving state for the next test.
  const p = page();
  p.fire('pageshow');
  vi.unstubAllGlobals();
});

describe('the browser transport on a hidden page', () => {
  it('hidden + online: sent by fetch (keepalive), not beacon', () => {
    const b = browser({ hidden: true, onLine: true, netUp: true });
    expect(defaultTelemetrySend('http://b/c', '{"outcome":"page_hidden"}')).toBeInstanceOf(Promise);
    expect(b.calls()).toEqual({ fetch: 1, beacon: 0 });
  });

  it('offline (navigator.onLine false), hidden or visible: nothing is sent; the promise rejects so the event waits', async () => {
    for (const hidden of [true, false]) {
      const b = browser({ hidden, onLine: false, netUp: false });
      const r = defaultTelemetrySend('http://b/c', '{}') as Promise<unknown>;
      await expect(r).rejects.toThrow('offline');
      expect(b.calls()).toEqual({ fetch: 0, beacon: 0 });
      vi.unstubAllGlobals();
    }
  });

  it('pagehide: beacon (refused beacon → fetch); offline it still beacons, best effort, and rejects so a bfcache restore can resend', async () => {
    const p = page();
    const b = browser({ hidden: true, onLine: true, netUp: true });
    p.fire('pagehide');
    expect(pageLeaving()).toBe(true);
    expect(defaultTelemetrySend('http://b/c', '{}')).toBeUndefined();
    expect(b.calls()).toEqual({ fetch: 0, beacon: 1 });
    b.state.onLine = false;
    await expect(defaultTelemetrySend('http://b/c', '{}') as Promise<unknown>).rejects.toThrow('offline');
    expect(b.calls()).toEqual({ fetch: 0, beacon: 2 });
    p.fire('pageshow');
    expect(pageLeaving()).toBe(false);
  });

  it(`a reload the page starts (markPageLeaving) beacons for ${LEAVE_MARK_MS / 1000} s; a page still here after that was not leaving`, () => {
    vi.useFakeTimers();
    try {
      const b = browser({ hidden: false, onLine: true, netUp: true });
      markPageLeaving();
      defaultTelemetrySend('http://b/c', '{}');
      expect(b.calls()).toEqual({ fetch: 0, beacon: 1 });
      vi.advanceTimersByTime(LEAVE_MARK_MS + 1);
      expect(pageLeaving()).toBe(false);
      defaultTelemetrySend('http://b/c', '{}');
      expect(b.calls()).toEqual({ fetch: 1, beacon: 1 });
    } finally { vi.useRealTimers(); }
  });

  it('PreworldReporter.leavingForReload (the epilogue, an update, an era switch) marks the page leaving', () => {
    vi.useFakeTimers();
    try {
      const b = browser({ hidden: false, onLine: true, netUp: true });
      const r = new PreworldReporter({ endpoint: 'http://b/c', build: 'b', era: () => 'eor', server: () => null, screen: () => 'char-select' });
      r.leavingForReload('epilogue');
      expect(pageLeaving()).toBe(true);
      expect(b.calls()).toEqual({ fetch: 0, beacon: 1 }); // the page_reload itself
    } finally { vi.useRealTimers(); }
  });
});

describe('the production case: a hidden tab loses its network, its session and every resume', () => {
  for (const era of ERAS) {
    it(`${era}: world_left and every connect_failed are held while offline and arrive, once each with the same eid, on 'online'`, async () => {
      const p = page();
      const b = browser({ hidden: true, onLine: true, netUp: true });
      const clock = { t: 0 };
      const w = new WorldReporter({ endpoint: 'http://b/client-world', build: '4eb418e90146', trace: '71e0a7bc05ddb632', era: () => era, server: () => 'srv', now: () => clock.t });
      const pre = new PreworldReporter({ endpoint: 'http://b/client-preworld', build: '4eb418e90146', trace: '71e0a7bc05ddb632', era: () => era, server: () => 'srv', screen: () => 'resuming', now: () => clock.t, hidden: () => true });
      w.install(p.win as never, p.doc as never);
      pre.install(p.win as never, p.doc as never);
      w.enteredWorld();
      clock.t = 60_000;
      p.tick(); // first_minute still_in, delivered (hidden, by fetch)
      await flush();
      expect(b.fetched.map(e => [e.outcome, e.exit])).toEqual([['first_minute', 'still_in']]);
      b.fetched.length = 0;
      const before = b.calls();
      // The machine's network goes away.
      b.state.onLine = false; b.state.netUp = false;
      clock.t = 600_000;
      w.left('disconnected'); // the ping check ended it
      await flush();
      for (let i = 0; i < 4; i++) {
        clock.t += 20_000;
        pre.connectionError({ netErrorId: 'ID_NetError_CantSocket', openFailed: true, openMs: 11_605 });
        p.tick();
        await flush();
      }
      pre.resumeEnded('budget_spent', 4);
      await flush();
      expect(b.calls()).toEqual(before); // nothing into the void
      expect(w.pendingSends).toBeGreaterThanOrEqual(1);
      // The network is back while the tab is still hidden.
      b.state.onLine = true; b.state.netUp = true;
      clock.t += 5_000;
      p.fire('online');
      await flush();
      expect(b.calls().beacon).toBe(0);
      const outcomes = b.fetched.map(e => e.outcome);
      expect(outcomes.filter(o => o === 'world_left')).toHaveLength(1);
      expect(outcomes.filter(o => o === 'connect_failed')).toHaveLength(4);
      expect(outcomes).toContain('resume_ended');
      const left = b.fetched.find(e => e.outcome === 'world_left')!;
      expect(left).toMatchObject({ exit: 'disconnected', lateMs: 85_000 });
      expect(sanitizeClientWorld(left)).toMatchObject({ outcome: 'world_left', lateMs: 85_000, eid: left.eid });
      expect(b.calls().beacon).toBe(0);
      const cf = b.fetched.find(e => e.outcome === 'connect_failed')!;
      expect(sanitizeClientPreworld(cf)).toMatchObject({ outcome: 'connect_failed', why: 'offline', hidden: true, eid: cf.eid });
      expect(new Set(b.fetched.map(e => e.eid)).size).toBe(b.fetched.length);
    });
  }

  it('onLine true but the network down (fetch rejects): held, and sent again with the same eid on the tick', async () => {
    const p = page();
    const b = browser({ hidden: true, onLine: true, netUp: false });
    const clock = { t: 0 };
    const pre = new PreworldReporter({ endpoint: 'http://b/c', build: 'b', era: () => 'eor', server: () => null, screen: () => 'resuming', now: () => clock.t, hidden: () => true });
    pre.install(p.win as never, p.doc as never);
    pre.connectionError({ netErrorId: 'ID_NetError_CantSocket', openFailed: true, openMs: 400 });
    await flush();
    expect(b.calls()).toEqual({ fetch: 1, beacon: 0 });
    b.state.netUp = true;
    clock.t = RETRY_MS;
    p.tick();
    await flush();
    expect(b.fetched).toHaveLength(1);
    expect(b.fetched[0]).toMatchObject({ outcome: 'connect_failed', why: 'open_failed', lateMs: RETRY_MS });
    expect(b.calls().beacon).toBe(0);
  });

  it('the hide flush sends what waits by fetch, keeping it if refused; the pagehide sends it by beacon', async () => {
    const p = page();
    const b = browser({ hidden: false, onLine: true, netUp: false });
    const clock = { t: 0 };
    const w = new WorldReporter({ endpoint: 'http://b/c', build: 'b', trace: 'feedc0de12345678', era: () => 'eor', server: () => null, now: () => clock.t });
    w.install(p.win as never, p.doc as never);
    w.enteredWorld();
    clock.t = 60_000;
    b.state.netUp = true;
    p.tick(); // first_minute still_in goes
    await flush();
    b.fetched.length = 0;
    b.state.netUp = false;
    w.left('disconnected');
    await flush();
    expect(w.pendingSends).toBe(1);
    b.state.hidden = true;
    p.fireDoc('visibilitychange');
    await flush();
    expect(b.calls().beacon).toBe(0);
    expect(w.pendingSends).toBe(1); // refused again: still held, not beaconed away
    b.state.netUp = true;
    p.fire('pagehide');
    await flush();
    expect(b.beaconed.map(e => e.outcome)).toContain('world_left');
    expect(b.fetched).toHaveLength(0);
    expect(b.calls().beacon).toBe(b.beaconed.length);
  });

  it('a page that really unloads still gets its final events out by beacon (pagehide world_left)', async () => {
    const p = page();
    const b = browser({ hidden: false, onLine: true, netUp: true });
    const clock = { t: 0 };
    const w = new WorldReporter({ endpoint: 'http://b/c', build: 'b', trace: 'feedc0de12345678', era: () => 'eor', server: () => null, now: () => clock.t });
    w.install(p.win as never, p.doc as never);
    w.enteredWorld();
    clock.t = 60_000;
    p.tick();
    await flush();
    const fetchedBefore = b.calls().fetch;
    p.fire('pagehide');
    await flush();
    expect(b.calls().fetch).toBe(fetchedBefore);
    expect(b.beaconed.map(e => [e.outcome, e.exit])).toContainEqual(['world_left', 'closed_tab']);
  });

  it('a resend that duplicates a delivered event carries the same eid, which the bridge logs once', async () => {
    let n = 0;
    const got: string[] = [];
    // Delivered, then rejected (a keepalive request outliving a reload): the outbox resends.
    const box = new TelemetryOutbox((_u, body) => { got.push(body); return ++n === 1 ? Promise.reject(new Error('aborted')) : Promise.resolve(); }, () => 0, true);
    box.post('u', JSON.stringify({ outcome: 'world_left' }));
    await flush();
    box.retry(true);
    await flush();
    const ids = got.map(g => (JSON.parse(g) as { eid: string }).eid);
    expect(ids[0]).toBe(ids[1]);
    const recent = new RecentEventIds(() => 0);
    expect(ids.map(id => recent.repeat(id))).toEqual([false, true]);
  });
});

describe('the outbox bound', () => {
  it(`OUTBOX_MAX (${OUTBOX_MAX}) holds a long outage's world_left, dropped and resume_ended over later connect_failed repeats`, async () => {
    const net = { up: false };
    const sent: Array<{ outcome: string; i?: number }> = [];
    const box = new TelemetryOutbox((_u, b) => {
      if (!net.up) return Promise.reject(new Error('down'));
      sent.push(JSON.parse(b) as { outcome: string; i?: number });
      return Promise.resolve();
    }, () => 0);
    box.post('u', JSON.stringify({ outcome: 'world_left' }));
    box.post('u', JSON.stringify({ outcome: 'dropped' }));
    for (let i = 0; i < OUTBOX_MAX * 2; i++) box.post('u', JSON.stringify({ outcome: 'connect_failed', i }));
    box.post('u', JSON.stringify({ outcome: 'resume_ended' }));
    await flush();
    expect(box.pending).toBe(OUTBOX_MAX);
    net.up = true;
    box.retry(true);
    await flush();
    expect(sent.filter(e => KEPT_OUTCOMES.has(e.outcome)).map(e => e.outcome)).toEqual(['world_left', 'dropped', 'resume_ended']);
    // The most recent connect_failed rows fill the rest, in order.
    const cf = sent.filter(e => e.outcome === 'connect_failed').map(e => e.i);
    expect(cf).toEqual(Array.from({ length: OUTBOX_MAX - 3 }, (_, k) => OUTBOX_MAX * 2 - (OUTBOX_MAX - 3) + k));
  });

  it('when every held event is a kept one, the newest goes: the first world_left stays', async () => {
    const net = { up: false };
    const sent: number[] = [];
    const box = new TelemetryOutbox((_u, b) => {
      if (!net.up) return Promise.reject(new Error('down'));
      sent.push((JSON.parse(b) as { i: number }).i);
      return Promise.resolve();
    }, () => 0);
    for (let i = 0; i < OUTBOX_MAX + 2; i++) box.post('u', JSON.stringify({ outcome: i === 0 ? 'world_left' : 'dropped', i }));
    await flush();
    expect(box.pending).toBe(OUTBOX_MAX);
    net.up = true;
    box.retry(true);
    await flush();
    expect(sent).toEqual(Array.from({ length: OUTBOX_MAX }, (_, k) => k));
  });
});
