/**
 * AGENT.routine-store-auth, the client side: the page asks the bridge for
 * its account's /routines token over the game socket (through the network
 * worker, as in play), then loads and saves routines with it. Real
 * NetWorkerClient ↔ hostClientConnection ↔ ClientConnection over a fake
 * socket, and the real RoutineSync over a fake fetch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hostClientConnection, parseRoutinesGrant, type ConnectionEvent, type NetCommand, type NetReply, type RoutinesGrant } from '@ac/network';
import { NetWorkerClient, type NetWorkerEndpoint } from '../packages/renderer/src/network/NetWorkerClient.js';
import { ROUTINES_BACKING_OFF, RoutineSync, localRoutinesKey, routinesHttpUrl } from '../packages/renderer/src/agent/RoutineSync.js';
import { EXAMPLE_HUNT_PROFILE, emptyRoutineDoc } from '../packages/shared/src/routines/index.js';

class FakeWebSocket {
  static readonly OPEN = 1;
  static last: FakeWebSocket | null = null;
  readyState = 0;
  binaryType = 'arraybuffer';
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: ArrayBuffer | string }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  texts: string[] = [];
  constructor(public url: string) { FakeWebSocket.last = this; }
  send(data: ArrayBuffer | Uint8Array | string): void { if (typeof data === 'string') this.texts.push(data); }
  close(): void { this.readyState = 3; }
  open(): void { this.readyState = FakeWebSocket.OPEN; this.onopen?.({}); }
}

function workerSession() {
  const hostListeners: Array<(ev: { data: NetCommand }) => void> = [];
  const pageListeners: Array<(ev: MessageEvent<NetReply>) => void> = [];
  const stop = hostClientConnection({
    postMessage: (r) => { const c = structuredClone(r); for (const l of pageListeners) l({ data: c } as MessageEvent<NetReply>); },
    addEventListener: (_t, l) => { hostListeners.push(l); },
  });
  const endpoint: NetWorkerEndpoint = {
    postMessage: (cmd) => { const c = structuredClone(cmd); for (const l of hostListeners) l({ data: c }); },
    addEventListener: (_t, l) => { pageListeners.push(l); },
  };
  const client = new NetWorkerClient(endpoint, 'ws://127.0.0.1:9090/?server=x');
  const events: ConnectionEvent[] = [];
  client.on((e) => events.push(e));
  client.connect('acct', 'pw');
  const ws = FakeWebSocket.last!;
  ws.open();
  return { client, events, ws, stop };
}

let saved: unknown;
beforeEach(() => {
  saved = (globalThis as { WebSocket?: unknown }).WebSocket;
  (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  (globalThis as { WebSocket?: unknown }).WebSocket = saved;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the routines grant over the game socket', () => {
  it('reads the bridge\'s answer, and nothing else, as a grant', () => {
    expect(parseRoutinesGrant('{"routines":{"token":"ab","server":"local-eor","account":"agentclaude"}}'))
      .toEqual({ grant: { token: 'ab', server: 'local-eor', account: 'agentclaude' }, reason: null, automation: false, preview: false });
    expect(parseRoutinesGrant('{"routines":null,"reason":"not logged in yet"}')).toEqual({ grant: null, reason: 'not logged in yet', automation: false, preview: false });
    // AGENT.automation-allowlist — the bridge's allowlist answer rides along, with or without a grant.
    expect(parseRoutinesGrant('{"routines":null,"reason":"routines are not kept on this bridge","automation":true}')?.automation).toBe(true);
    // Preview UI (BRIDGE_PREVIEW_ACCOUNTS): off unless the bridge says so.
    expect(parseRoutinesGrant('{"routines":null,"reason":"x","automation":true}')?.preview).toBe(false);
    expect(parseRoutinesGrant('{"routines":null,"reason":"x","preview":true}')?.preview).toBe(true);
    expect(parseRoutinesGrant('{"bridge":"ok"}')).toBeNull();
    expect(parseRoutinesGrant('not json')).toBeNull();
  });

  it('the page asks through the network worker and gets a routinesGrant event back', async () => {
    const s = workerSession();
    s.client.requestRoutinesGrant();
    expect(s.ws.texts).toEqual(['routines']);
    s.ws.onmessage!({ data: '{"routines":{"token":"cd","server":"local-eor","account":"agentclaude"}}' });
    await Promise.resolve();
    const ev = s.events.find((e) => e.type === 'routinesGrant');
    expect(ev?.data).toEqual({ token: 'cd', server: 'local-eor', account: 'agentclaude' });
    expect(s.events.find((e) => e.type === 'automationAccess')?.data).toBe(false);
    s.ws.onmessage!({ data: '{"routines":null,"reason":"routines are not kept on this bridge","automation":true}' });
    await Promise.resolve();
    expect(s.events.filter((e) => e.type === 'automationAccess').map((e) => e.data)).toEqual([false, true]);
    expect(s.events.filter((e) => e.type === 'previewAccess').map((e) => e.data)).toEqual([false, false]);
    // A text frame is never fed to the packet parser (it used to be read as an empty packet).
    expect(s.events.some((e) => e.type === 'error')).toBe(false);
    s.stop();
  });
});

describe('RoutineSync and a refused token (BUG.routines-401-during-drain)', () => {
  /** A bridge whose socket side always grants `state.token` and whose /routines answers `state.status`. */
  function rig(opts: { ttlMs?: number } = {}) {
    const state = { t: 1_000_000, status: 401, token: 'tok-a', grants: 0 };
    const fetched: Array<{ url: string; auth: string }> = [];
    const sync: RoutineSync = new RoutineSync(
      () => ({ bridgeUrl: 'wss://bridge.example/', requestRoutinesGrant: () => { state.grants++; queueMicrotask(() => sync.onGrant({ token: state.token, server: 'coldeve', account: 'someone', ...(opts.ttlMs ? { ttlMs: opts.ttlMs } : {}) })); } }),
      (async (url: string, init: { headers: Record<string, string> }) => {
        fetched.push({ url, auth: init.headers.authorization });
        return state.status === 401
          ? new Response('{"error":"log in to the game first"}', { status: 401 })
          : new Response(JSON.stringify(url.includes('since=') ? { unchanged: true } : emptyRoutineDoc('coldeve', 'someone')), { status: 200 });
      }) as unknown as typeof fetch,
      () => null,
      () => state.t,
    );
    return { sync, state, fetched };
  }
  const SINCE = '2026-12-20T18:00:00.000Z';

  it('the background re-check asks twice (the token, then a new one), then waits 1 / 2 / 5 / 5 min instead of asking every tick', async () => {
    const { sync, state, fetched } = rig();
    const start = state.t;
    expect(await sync.check(SINCE)).toEqual({ ok: false, message: 'the bridge refused the token' });
    expect(fetched).toHaveLength(2); // what prod showed each tick: two requests, the same since
    expect(fetched[0].url).toBe(`https://bridge.example/routines?since=${encodeURIComponent(SINCE)}`);
    expect(fetched[1].url).toBe(fetched[0].url);
    // Every 30 s tick for 20 minutes: when did it ask?
    const askedAt: number[] = [];
    for (let asked = fetched.length; state.t - start < 20 * 60_000;) {
      state.t += 30_000;
      const r = await sync.check(SINCE);
      if (fetched.length > asked) { expect(fetched.length).toBe(asked + 2); asked = fetched.length; askedAt.push((state.t - start) / 60_000); }
      else expect(r).toEqual({ ok: false, message: ROUTINES_BACKING_OFF });
    }
    expect(askedAt).toEqual([1, 3, 8, 13, 18]); // minutes: waits of 1, 2, 5, 5, 5
    // A 15 min drain: 5 pairs (0, 1, 3, 8, 13 min), where asking every 30 s made 30.
    expect(askedAt.filter((m) => m < 15).length + 1).toBe(5);
  });

  it('a load or save the player asks for goes at once during the wait, and a good answer ends it', async () => {
    const { sync, state, fetched } = rig();
    await sync.check(SINCE);
    expect(fetched).toHaveLength(2);
    state.t += 1000;
    expect((await sync.load()).ok).toBe(false); // still refused, but asked
    expect(fetched).toHaveLength(4);
    state.status = 200;
    state.t += 1000;
    expect(await sync.check(SINCE)).toEqual({ ok: false, message: ROUTINES_BACKING_OFF });
    expect((await sync.load()).ok).toBe(true);
    expect(await sync.check(SINCE)).toEqual({ ok: true, unchanged: true });
    // The count starts over: the next refusal waits one minute again, not five.
    state.status = 401;
    await sync.check(SINCE);
    state.t += 60_000;
    const n = fetched.length;
    await sync.check(SINCE);
    expect(fetched.length).toBe(n + 2);
  });

  it('a new token alone does not end the wait (a bridge that seals makes a new one every time); a new session does', async () => {
    const { sync, state, fetched } = rig();
    await sync.check(SINCE);
    state.t += 1000;
    sync.onGrant({ token: 'tok-b', server: 'coldeve', account: 'someone' });
    expect(await sync.check(SINCE)).toEqual({ ok: false, message: ROUTINES_BACKING_OFF });
    expect(fetched).toHaveLength(2);
    sync.reset();
    state.status = 200;
    state.token = 'tok-c';
    expect(await sync.check(SINCE)).toEqual({ ok: true, unchanged: true });
    expect(fetched[fetched.length - 1].auth).toBe('Bearer tok-c');
  });

  it('a sealed token (ttlMs) is renewed past half its life, before the bridge could refuse it for age', async () => {
    const { sync, state, fetched } = rig({ ttlMs: 30 * 60_000 });
    state.status = 200;
    await sync.check(SINCE);
    expect(state.grants).toBe(1);
    state.t += 15 * 60_000;
    await sync.check(SINCE);
    expect(state.grants).toBe(1); // exactly half: still this one
    state.token = 'tok-renewed';
    state.t += 1;
    expect(await sync.check(SINCE)).toEqual({ ok: true, unchanged: true });
    expect(state.grants).toBe(2);
    expect(fetched.map((f) => f.auth)).toEqual(['Bearer tok-a', 'Bearer tok-a', 'Bearer tok-renewed']);
    // Without ttlMs (a token that lives with the session) nothing is renewed by age.
    const plain = rig();
    plain.state.status = 200;
    await plain.sync.check(SINCE);
    plain.state.t += 24 * 3600_000;
    await plain.sync.check(SINCE);
    expect(plain.state.grants).toBe(1);
  });

  it('the grant carries ttlMs only when the bridge sends a usable one', () => {
    expect(parseRoutinesGrant('{"routines":{"token":"rt1.a.b","server":"coldeve","account":"someone","ttlMs":1800000}}')?.grant)
      .toEqual({ token: 'rt1.a.b', server: 'coldeve', account: 'someone', ttlMs: 1_800_000 });
    for (const bad of ['"30m"', '0', '-5', 'null']) {
      expect(parseRoutinesGrant(`{"routines":{"token":"ab","server":"coldeve","account":"someone","ttlMs":${bad}}}`)?.grant)
        .toEqual({ token: 'ab', server: 'coldeve', account: 'someone' });
    }
  });
});

describe('RoutineSync keeps routines in this browser when the bridge keeps none', () => {
  function local() {
    const items = new Map<string, string>();
    const store = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v); } };
    const grant = parseRoutinesGrant('{"routines":null,"reason":"routines are not kept on this bridge","automation":true,"server":"coldeve","account":"Jake"}')!.grant!;
    const fetched: string[] = [];
    const sync: RoutineSync = new RoutineSync(
      () => ({ bridgeUrl: 'wss://bridge.example/', requestRoutinesGrant: () => queueMicrotask(() => sync.onGrant(grant)) }),
      (async (url: string) => { fetched.push(url); return new Response('{}'); }) as unknown as typeof fetch,
      () => store,
    );
    return { sync, items, fetched, grant };
  }

  it('reads the bridge\'s account as a local grant (no token)', () => {
    expect(local().grant).toEqual({ token: '', server: 'coldeve', account: 'Jake', local: true });
  });

  it('loads an empty document, saves a valid one under the server and account, and never calls the bridge', async () => {
    const { sync, items, fetched } = local();
    const first = await sync.load();
    expect(first).toMatchObject({ ok: true, server: 'coldeve', account: 'Jake', doc: { server: 'coldeve', account: 'Jake', profiles: [] } });
    const doc = { ...emptyRoutineDoc('coldeve', 'Jake'), profiles: [EXAMPLE_HUNT_PROFILE] };
    expect((await sync.save(doc)).ok).toBe(true);
    expect(JSON.parse(items.get(localRoutinesKey('coldeve', 'Jake'))!).profiles[0].name).toBe(EXAMPLE_HUNT_PROFILE.name);
    expect(((await sync.load()) as { doc: { profiles: unknown[] } }).doc.profiles).toHaveLength(1);
    expect(fetched).toEqual([]);
  });

  it('turns loot rules an older importer stored switched off (Read, User1–5) into today\'s actions on load', async () => {
    const { sync, items } = local();
    const old = (id: number, label: string) => ({ label, disabled: true, note: `VTClassic action ${id === 4 ? 'Read' : `User${id - 4}`} has no equivalent`, action: 'keep', match: { name: label }, vtc: { action: id } });
    const offByPlayer = { label: 'Off by hand', disabled: true, action: 'keep', match: { name: 'x' } };
    const profile = { ...EXAMPLE_HUNT_PROFILE, loot: [old(4, 'Scrolls'), offByPlayer], lootSets: { Other: [old(6, 'Plugin item')] } };
    items.set(localRoutinesKey('coldeve', 'Jake'), JSON.stringify({ ...emptyRoutineDoc('coldeve', 'Jake'), profiles: [profile] }));
    const r = await sync.load() as { doc: { profiles: Array<{ loot: unknown[]; lootSets: Record<string, unknown[]> }> } };
    const [p] = r.doc.profiles;
    expect(p.loot[0]).toEqual({ label: 'Scrolls', action: 'read', match: { name: 'Scrolls' } });
    expect(p.loot[1]).toEqual(offByPlayer);
    expect(p.lootSets.Other[0]).toEqual({ label: 'Plugin item', note: 'VTClassic action User2: looted and kept', action: 'keep', match: { name: 'Plugin item' }, vtc: { action: 6 } });
  });

  it('check(since) answers unchanged for the same stored document and the newer one after another tab saved', async () => {
    const { sync, items, fetched } = local();
    const doc = { ...emptyRoutineDoc('coldeve', 'Jake'), profiles: [EXAMPLE_HUNT_PROFILE] };
    const saved = await sync.save(doc) as { ok: true; doc: { updatedAt: string } };
    expect(await sync.check(saved.doc.updatedAt)).toEqual({ ok: true, unchanged: true });
    // Another tab of this browser stores a newer document under the same key.
    const newer = { ...doc, updatedAt: '2099-01-01T00:00:00.000Z', profiles: [{ ...EXAMPLE_HUNT_PROFILE, description: 'from the other tab' }] };
    items.set(localRoutinesKey('coldeve', 'Jake'), JSON.stringify(newer));
    expect(await sync.check(saved.doc.updatedAt)).toMatchObject({ ok: true, doc: { updatedAt: newer.updatedAt, profiles: [{ description: 'from the other tab' }] } });
    expect(fetched).toEqual([]);
  });

  it('refuses an invalid document or another account\'s, as the bridge would', async () => {
    const { sync, items } = local();
    const bad = await sync.save({ ...emptyRoutineDoc('coldeve', 'Jake'), profiles: [{ ...EXAMPLE_HUNT_PROFILE, initialState: 'Nowhere' }] });
    expect(bad).toMatchObject({ ok: false, message: 'not saved: the routine has problems' });
    expect(await sync.save(emptyRoutineDoc('coldeve', 'someoneelse'))).toMatchObject({ ok: false });
    expect(items.size).toBe(0);
  });
});

describe('RoutineSync', () => {
  const grant: RoutinesGrant = { token: 'a'.repeat(48), server: 'local-eor', account: 'agentclaude' };
  function setup(responses: Array<{ status: number; body: unknown }>) {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    let asked = 0;
    const sync: RoutineSync = new RoutineSync(
      () => ({ bridgeUrl: 'wss://bridge.example/?server=x', requestRoutinesGrant: () => { asked++; queueMicrotask(() => sync.onGrant(grant)); } }),
      (async (url: string, init: RequestInit) => {
        requests.push({ url, init });
        const r = responses.shift()!;
        return new Response(JSON.stringify(r.body), { status: r.status });
      }) as unknown as typeof fetch,
    );
    return { sync, requests, asked: () => asked };
  }

  it('maps the bridge\'s socket URL to its /routines endpoint', () => {
    expect(routinesHttpUrl('ws://localhost:9127/')).toBe('http://localhost:9127/routines');
    expect(routinesHttpUrl('wss://bridge.playwebac.com/connect?server=abc')).toBe('https://bridge.playwebac.com/routines');
  });

  it('loads with the session\'s token, asking for it once', async () => {
    const s = setup([{ status: 200, body: { profiles: [] } }, { status: 200, body: { profiles: [1] } }]);
    expect(await s.sync.load()).toEqual({ ok: true, doc: { profiles: [] }, account: 'agentclaude', server: 'local-eor' });
    await s.sync.load();
    expect(s.asked()).toBe(1);
    expect(s.requests[0].url).toBe('https://bridge.example/routines');
    expect((s.requests[0].init.headers as Record<string, string>).authorization).toBe(`Bearer ${grant.token}`);
  });

  it('check(since) asks with ?since= and takes {unchanged} as no change; an older bridge\'s whole document is passed on', async () => {
    const at = '2026-10-14T10:00:00.000Z';
    const s = setup([{ status: 200, body: { unchanged: true, updatedAt: at } }, { status: 200, body: { updatedAt: '2026-10-14T10:05:00.000Z', profiles: [] } }]);
    expect(await s.sync.check(at)).toEqual({ ok: true, unchanged: true });
    expect(s.requests[0].url).toBe(`https://bridge.example/routines?since=${encodeURIComponent(at)}`);
    // No new header (an older bridge's CORS preflight would refuse one).
    expect(Object.keys(s.requests[0].init.headers as Record<string, string>)).toEqual(['authorization']);
    expect(await s.sync.check(at)).toMatchObject({ ok: true, doc: { updatedAt: '2026-10-14T10:05:00.000Z' } });
    // A plain load is never answered {unchanged}: it asks without ?since=.
    const l = setup([{ status: 200, body: { profiles: [] } }]);
    await l.sync.load();
    expect(l.requests[0].url).toBe('https://bridge.example/routines');
  });

  it('tells its listeners of every document it stores (the connector\'s set reaches the window), and only those', async () => {
    const stored = { updatedAt: '2026-10-14T10:00:00.000Z', profiles: [] };
    const s = setup([{ status: 200, body: stored }, { status: 422, body: { issues: [{ path: 'x', message: 'bad' }] } }, { status: 200, body: stored }]);
    const heard: unknown[] = [];
    const off = s.sync.onStored((d) => heard.push(d));
    await s.sync.save({ profiles: [] });
    await s.sync.save({ profiles: [] });
    expect(heard).toEqual([stored]);
    off();
    await s.sync.save({ profiles: [] });
    expect(heard).toHaveLength(1);
  });

  it('an expired token is replaced once; a refused save reports the routine\'s problems', async () => {
    const s = setup([{ status: 401, body: { error: 'x' } }, { status: 422, body: { issues: [{ path: 'profiles[0].initialState', message: 'no state named "Nowhere"' }] } }]);
    const r = await s.sync.save({ profiles: [] });
    expect(s.asked()).toBe(2);
    expect(s.requests.map((q) => q.init.method)).toEqual(['PUT', 'PUT']);
    expect(r).toEqual({ ok: false, message: 'not saved: the routine has problems', issues: [{ path: 'profiles[0].initialState', message: 'no state named "Nowhere"' }] });
  });

  it('says why when the bridge grants nothing, and gives up when an old bridge never answers', async () => {
    const refused = new RoutineSync(() => ({ bridgeUrl: 'ws://x/', requestRoutinesGrant: () => queueMicrotask(() => refused.onGrant(null, 'not logged in yet')) }));
    expect(await refused.load()).toEqual({ ok: false, message: 'no routines token: not logged in yet' });
    vi.useFakeTimers();
    const silent = new RoutineSync(() => ({ bridgeUrl: 'ws://x/', requestRoutinesGrant: () => {} }));
    const p = silent.load();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await p).toEqual({ ok: false, message: expect.stringMatching(/did not answer/) });
    expect(await new RoutineSync(() => null).load()).toEqual({ ok: false, message: 'not connected' });
  });
});
