/**
 * A page behind the server's messages (production 2026-12-31: a visible tab on a 4 GB laptop, a routine running for 30 h,
 * 6 → 87 s behind in 15 minutes, and nothing reported since its 16th hour).
 *
 * - BUG.net-snapshot-beats-queue: the network worker's 250 ms link snapshot went out whether or not the page had taken the
 *   last, so a page behind got four more a second in the line the server's messages wait in.
 * - TELEM.long-page-caps: the page's telemetry caps were for good; they are a rate now (telemetry/WindowCap.ts).
 * - TELEM.page-behind: `page_lag` and the beat's `win*` say what the main thread did instead.
 *
 * Everything runs the shipped modules: the real NetWorkerClient and hostClientConnection over a held inbox, the real
 * reporters with a fake clock, and the bridge's own sanitizers.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  hostClientConnection, NET_SNAPSHOT_INTERVAL_MS, PacketHeaderFlags, PACKET_HEADER_SIZE, writePacketHeader,
  fragmentMessage, writeFragment, FRAGMENT_HEADER_SIZE, GameMessageGroup, type ConnectionEvent, type NetCommand, type NetReply, type LoginProfile,
} from '@ac/network';
import { NetWorkerClient } from '../packages/renderer/src/network/NetWorkerClient.js';
import { EOR_LOGIN_PROFILE } from '../packages/network/src/LoginProfile.js';
import { VERSION_1999 } from '../packages/network/src/era1999/Connection1999.js';
import { WindowCap, PAGE_CAP_WINDOW_MS } from '../packages/renderer/src/telemetry/WindowCap.js';
import {
  HandlerMeter, FramePhaseTimer, FRAME_PHASES, PHASE, ROUTINE_PHASES, ROUTINE_PHASE, AGENT_PHASES, timedAgentTick,
} from '../packages/renderer/src/telemetry/MainThreadCost.js';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { ALL_MODULES_OFF } from '../packages/shared/src/routines/index.ts';
import { FakeHost } from './_harness/agentFake.ts';
import { LAG_STEPS, LAG_EPISODES_MAX, LAG_WINDOW_MS } from '../packages/renderer/src/telemetry/PageLoad.js';
import {
  WorldReporter, RESOURCE_BEAT_VISIBLE_MS, RESOURCE_BEATS_PER_HOUR, type PageLagEvent, type ResourceBeatEvent, type WorldEvent,
} from '../packages/renderer/src/telemetry/WorldReporter.js';
import { RefusalReporter, MAX_REFUSAL_EVENTS } from '../packages/renderer/src/telemetry/RefusalReporter.js';
import { sanitizeClientWorld, LAG_STEPS as BRIDGE_LAG_STEPS, ROUTINE_PHASES as BRIDGE_ROUTINE_PHASES, AGENT_PHASES as BRIDGE_AGENT_PHASES } from '../services/ws-tcp-bridge/src/clientWorld.js';

const DAY = 24 * 3600_000;

// ── The worker's snapshot ──

class FakeWebSocket {
  static readonly CONNECTING = 0; static readonly OPEN = 1; static readonly CLOSING = 2; static readonly CLOSED = 3;
  static last: FakeWebSocket | null = null;
  readyState = 0;
  binaryType = 'arraybuffer';
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(public url: string) { FakeWebSocket.last = this; }
  send(): void { /* the server's side is not under test */ }
  close(): void { this.readyState = 3; }
}

function packet(seq: number, flags: number, payload: Uint8Array): Uint8Array {
  const buf = new Uint8Array(PACKET_HEADER_SIZE + payload.length);
  writePacketHeader({ sequence: seq, flags, checksum: 0, id: 0xB, time: 0, size: payload.length, iteration: 1 }, buf, 0);
  buf.set(payload, PACKET_HEADER_SIZE);
  return buf;
}
function serverMessage(seq: number, tag: number): Uint8Array {
  const m = new Uint8Array(8);
  new DataView(m.buffer).setUint32(0, 0xdead, true);
  new DataView(m.buffer).setUint32(4, tag, true);
  const [f] = fragmentMessage(m, 0x80000000, GameMessageGroup.UIQueue, seq);
  const payload = new Uint8Array(FRAGMENT_HEADER_SIZE + f.data.length);
  writeFragment(f, payload, 0);
  return packet(seq, PacketHeaderFlags.BlobFragments | PacketHeaderFlags.EncryptedChecksum, payload);
}

/** The shipped page and worker halves; the page takes from its line only in `take`. */
function halves(loginProfile?: LoginProfile) {
  const toWorker: Array<(ev: { data: NetCommand }) => void> = [];
  const toPage: Array<(ev: MessageEvent<NetReply>) => void> = [];
  const line: NetReply[] = [];
  const stop = hostClientConnection({
    postMessage: (r) => { line.push(structuredClone(r)); },
    addEventListener: (_t, l) => { toWorker.push(l); },
  });
  const client = new NetWorkerClient({
    postMessage: (c) => { const copy = structuredClone(c); for (const l of toWorker) l({ data: copy }); },
    addEventListener: (_t, l) => { toPage.push(l); },
  }, 'ws://sim', loginProfile ? { loginProfile } : {});
  const events: ConnectionEvent[] = [];
  client.on((e) => { events.push(e); });
  const take = (n = Infinity): void => {
    for (let i = 0; i < n && line.length; i++) { const r = line.shift()!; for (const l of toPage) l({ data: r } as MessageEvent<NetReply>); }
  };
  return { line, client, events, take, stop };
}

describe('BUG.net-snapshot-beats-queue — one timed snapshot in the page\'s line at a time', () => {
  let saved: unknown;
  let stop: (() => void) | null = null;
  beforeEach(() => {
    saved = (globalThis as { WebSocket?: unknown }).WebSocket;
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    stop?.(); stop = null;
    vi.useRealTimers();
    (globalThis as { WebSocket?: unknown }).WebSocket = saved;
    vi.restoreAllMocks();
  });

  const PROFILES: Array<[string, LoginProfile | undefined]> = [
    ['end of retail / Dark Majesty (ClientConnection)', undefined],
    ['AC1999 (Connection1999)', { ...EOR_LOGIN_PROFILE, clientVersion: VERSION_1999, protocol: 'ac1999' }],
  ];
  it.each(PROFILES)('%s: 87 s without the page leaves one in line, its age is the whole lag, and they resume', (_name, profile) => {
    const h = halves(profile);
    stop = h.stop;
    h.take();
    vi.advanceTimersByTime(87_000);
    expect(h.line.filter((r) => r.t === 'snap')).toHaveLength(1);
    h.take(1);
    expect(h.client.getDiagnostics().snapAgeMs).toBe(87_000 - NET_SNAPSHOT_INTERVAL_MS);
    // It was old: the current one follows at once, and that is all.
    expect(h.line).toHaveLength(1);
    h.take();
    expect(h.client.getDiagnostics().snapAgeMs).toBe(0);
    expect(h.line).toHaveLength(0);
    // A page that keeps up gets every one.
    let got = 0;
    for (let i = 0; i < 8; i++) { vi.advanceTimersByTime(NET_SNAPSHOT_INTERVAL_MS); got += h.line.length; h.take(); }
    expect(got).toBe(8);
    expect(h.client.getDiagnostics().snapAgeMs).toBe(0);
  });

  it('the server\'s messages are never held: all of them, in order, however long the page takes', () => {
    const h = halves();
    stop = h.stop;
    h.client.connect('acct', 'pw');
    const ws = FakeWebSocket.last!;
    ws.readyState = 1; ws.onopen?.({});
    const cr = new Uint8Array(32);
    new DataView(cr.buffer).setFloat64(0, 12345, true);
    ws.onmessage?.({ data: packet(0, PacketHeaderFlags.ConnectRequest, cr).buffer as ArrayBuffer });
    h.take();
    for (let i = 0; i < 200; i++) {
      ws.onmessage?.({ data: serverMessage(2 + i, i).buffer as ArrayBuffer });
      vi.advanceTimersByTime(100);
      if (i % 10 === 0) h.take(1);
    }
    h.take();
    const tags = h.events.filter((e) => e.type === 'message').map((e) => {
      const p = (e.data as { payload: Uint8Array }).payload;
      return new DataView(p.buffer, p.byteOffset).getUint32(0, true);
    });
    expect(tags).toEqual(Array.from({ length: 200 }, (_, i) => i));
  });
});

// ── The caps ──

describe('TELEM.long-page-caps — a rate, not a count for good', () => {
  it('WindowCap: max in any window, and room again as the old ones pass', () => {
    const c = new WindowCap(2, 1000);
    expect([c.take(0), c.take(500), c.take(900), c.full(999)]).toEqual([true, true, false, true]);
    expect([c.take(1000), c.take(1001), c.take(1500)]).toEqual([true, false, true]);
  });

  it('a page a week in the world still beats every quarter of an hour, and the bridge keeps the numbers', () => {
    const g = rig();
    g.r.enteredWorld();
    g.ticks(7 * DAY);
    const beats = g.of<ResourceBeatEvent>('resource_beat');
    expect(beats).toHaveLength(7 * DAY / RESOURCE_BEAT_VISIBLE_MS);
    const last = beats[beats.length - 1];
    expect(last.beat).toBe(672);
    expect(last.winMs).toBe(RESOURCE_BEAT_VISIBLE_MS);
    expect(sanitizeClientWorld(last)).toMatchObject({ beat: 672, winMs: RESOURCE_BEAT_VISIBLE_MS });
  }, 60_000);

  it('a broken page losing its graphics every second is held to the hour\'s share', () => {
    const g = rig();
    for (let i = 0; i < 100; i++) { g.r.enteredWorld(); g.r.contextLostNow(); g.r.left('logout'); g.clock.t += 1000; }
    expect(g.of('resource_beat')).toHaveLength(RESOURCE_BEATS_PER_HOUR);
  });

  it('refusals: 200 in six hours, and a new code is told again after that', () => {
    const sent: Array<Record<string, unknown>> = [];
    let t = 0;
    const r = new RefusalReporter({
      endpoint: 'http://x/', build: 'abc1234', trace: 'feedc0de12345678', era: () => 'eor', server: () => 'x', now: () => t,
      send: (_u, b) => { sent.push(JSON.parse(b) as Record<string, unknown>); },
    });
    // One code, over and over: its first, then a count a minute, until the cap.
    for (; t < PAGE_CAP_WINDOW_MS - 60_000; t += 20_000) { r.serverCode('weenie_error', 0x1d, 'No.', 'spew'); r.tick(); }
    expect(sent).toHaveLength(MAX_REFUSAL_EVENTS);
    t = PAGE_CAP_WINDOW_MS + 60_000;
    r.serverCode('weenie_error', 0x36, 'No.', 'spew');
    expect(sent.length).toBeGreaterThan(MAX_REFUSAL_EVENTS);
  });
});

// ── What the page did instead ──

function rig(era = 'eor') {
  const events: WorldEvent[] = [];
  const clock = { t: 5000 };
  const state: { lag: number | null } = { lag: 100 };
  const net = new HandlerMeter(() => clock.t), stream = new HandlerMeter(() => clock.t);
  const r = new WorldReporter({
    endpoint: 'http://x/client-preworld', build: 'abc1234', trace: 'feedc0de12345678', era: () => era, server: () => 'coldeve',
    now: () => clock.t, send: (_u, b) => { events.push(JSON.parse(b) as WorldEvent); },
  });
  r.setSources({ screen: () => 'world', hidden: () => false, landblock: () => 0xa9b4, serverObjects: () => 420, heapMb: () => 900, behindMs: () => state.lag });
  r.setHandlerMeters(net, stream);
  const ticks = (ms: number, each?: () => void): void => {
    const end = clock.t + ms;
    while (clock.t < end) { clock.t += 1000; each?.(); r.tick(); }
  };
  return { r, events, clock, state, net, stream, ticks, of: <T extends WorldEvent>(o: string): T[] => events.filter((e) => e.outcome === o) as T[] };
}
const phases = (p: Partial<Record<keyof typeof PHASE, number>>): Float64Array => {
  const a = new Float64Array(FRAME_PHASES.length);
  for (const [k, v] of Object.entries(p)) a[PHASE[k as keyof typeof PHASE]] = v;
  return a;
};

describe('TELEM.page-behind — page_lag', () => {
  const second = (g: ReturnType<typeof rig>, lagUp: number) => (): void => {
    const a = FRAME_PHASES[0], b = FRAME_PHASES[1];
    g.r.step(true, 400, phases({ [a]: 300, [b]: 100 }));
    g.r.step(true, 400, phases({ [a]: 300, [b]: 100 }));
    g.r.step(false, 50, phases({ [a]: 50 }));
    g.net.add(5, 'f74c'); g.net.add(20, 'f745');
    g.state.lag! += lagUp;
  };

  it.each(['eor', 'dm', 'ac1999'])('%s: behind, worse and caught up, each with the main thread since the one before; whole through the bridge', (era) => {
    const g = rig(era);
    g.r.enteredWorld();
    g.ticks(120_000);
    expect(g.of('page_lag')).toEqual([]);
    g.ticks(60_000, second(g, 700));
    g.ticks(2000, () => { g.state.lag = 0; });
    const [behind, worse, up, ...rest] = g.of<PageLagEvent>('page_lag');
    expect(rest).toEqual([]);
    expect([behind.step, worse.step, up.step]).toEqual(['behind', 'worse', 'caught_up']);
    expect(behind).toMatchObject({ era, lagForMs: 0, serverObjects: 420, heapMb: 900, landblock: 'a9b4', screen: 'world', hidden: false });
    expect(behind.lagMs).toBeGreaterThanOrEqual(5000);
    expect(behind.winMs).toBeLessThanOrEqual(2 * LAG_WINDOW_MS);
    // 43 s below 30.1 s: 700 a second from 100. Every second of the window: 2 frames of 400 ms, one 50 ms step, 25 ms of handlers.
    expect(worse.lagMs).toBe(30_200);
    const s = worse.winMs / 1000;
    expect(worse).toMatchObject({
      winFrames: 2 * s, winFrameMs: 800 * s, winSteps: s, winStepMs: 50 * s, winNetMsgs: 2 * s, winNetMs: 25 * s, winStreamMs: 0,
      winPhaseMs: { [FRAME_PHASES[0]]: 650 * s, [FRAME_PHASES[1]]: 200 * s },
      longHandlerMs: 20, longHandlerOp: 'f745',
    });
    // The last message handled was posted 30.2 s ago: 30 whole seconds of two events each came before it.
    expect(worse.lagMsgs).toBe(60);
    expect(up.lagMaxMs).toBe(100 + 60 * 700);
    for (const e of [behind, worse, up]) expect(sanitizeClientWorld(e)).toEqual(e);
  });

  it('one long task, or the first look after a sleep, is not a page behind', () => {
    const g = rig();
    g.r.enteredWorld();
    g.ticks(90_000);
    g.state.lag = 3_600_000; g.ticks(2000);
    g.state.lag = 100; g.ticks(60_000);
    expect(g.of('page_lag')).toEqual([]);
  });

  it('a session that ends behind says so; a connection in-thread (no lag) never reports', () => {
    const g = rig();
    g.r.enteredWorld();
    g.ticks(90_000);
    g.state.lag = 87_000; g.ticks(5000);
    g.r.left('logout');
    expect(g.of<PageLagEvent>('page_lag').map((e) => e.step)).toEqual(['behind', 'worse', 'left']);
    const n = rig();
    n.state.lag = null;
    n.r.enteredWorld(); n.ticks(300_000); n.r.left('logout');
    expect(n.of('page_lag')).toEqual([]);
  });

  it('a page that falls behind again and again is held to its episodes in six hours, then tells again', () => {
    const g = rig();
    g.r.enteredWorld();
    g.ticks(90_000);
    const falls = (n: number): void => { for (let i = 0; i < n; i++) { g.state.lag = 6000; g.ticks(4000); g.state.lag = 0; g.ticks(4000); } };
    falls(30);
    expect(g.of('page_lag')).toHaveLength(2 * LAG_EPISODES_MAX);
    g.ticks(PAGE_CAP_WINDOW_MS);
    falls(1);
    expect(g.of('page_lag')).toHaveLength(2 * LAG_EPISODES_MAX + 2);
  });

  it('the beat carries the same reading of its quarter of an hour', () => {
    const g = rig();
    g.r.enteredWorld();
    g.ticks(2 * RESOURCE_BEAT_VISIBLE_MS, second(g, 0));
    const b = g.of<ResourceBeatEvent>('resource_beat')[1];
    expect(b).toMatchObject({ winMs: 900_000, winFrames: 1800, winFrameMs: 720_000, winSteps: 900, winNetMsgs: 1800, winNetMs: 22_500 });
    expect(sanitizeClientWorld(b)).toEqual(b);
  });

  it('the bridge takes only the known words and whole numbers', () => {
    expect([...BRIDGE_LAG_STEPS]).toEqual([...LAG_STEPS]);
    expect(sanitizeClientWorld({ outcome: 'page_lag', step: 'x', lagMs: '5', winMs: -1, winPhaseMs: { bank: 5, [FRAME_PHASES[0]]: 7 }, longHandlerOp: 'Some Player', name: 'Some Player' }))
      .toMatchObject({ outcome: 'page_lag', step: null, lagMs: null, winMs: null, winPhaseMs: { [FRAME_PHASES[0]]: 7 }, longHandlerOp: null });
    expect(JSON.stringify(sanitizeClientWorld({ outcome: 'page_lag', name: 'Some Player' }))).not.toContain('Some Player');
  });

  // TELEM.window-automation-parts: a routine took 40 % of a laptop's seconds in a camp of 190 and nothing said which part.
  it.each(['eor', 'dm', 'ac1999'])('%s: the routine and the agent tick by part, real tick to bridge', (era) => {
    const g = rig(era);
    const host = new FakeHost() as FakeHost & { agentAttached?: () => boolean };
    host.agentAttached = () => true;
    const api = new AgentApi(host);
    let at = 0;
    api.routine.tickClock = () => (at += 1); // every reading of the clock is 1 ms on
    const timer = new FramePhaseTimer(() => at);
    expect(api.routine.start({
      name: 'T', modules: { ...ALL_MODULES_OFF }, initialState: 'Default', loot: [], buffSets: [], routes: [], states: [{ name: 'Default', rules: [] }],
    }).ok).toBe(true);
    g.r.enteredWorld();
    let routine = 0, agent = 0;
    g.ticks(2 * RESOURCE_BEAT_VISIBLE_MS, () => {
      timer.begin(at);
      timedAgentTick({ agent: api, ubOn: false }, (p) => timer.mark(p), (_p, e) => { throw e; }, (ms) => timer.addRoutine(ms), (ms) => timer.addAgent(ms));
      routine += timer.frameMs[PHASE.routine]; agent += timer.frameMs[PHASE.agent];
      // Each reading is one frame's work, kept from the frame before.
      expect(Array.from(timer.agentMs)).toEqual(AGENT_PHASES.map(() => 1));
      g.r.step(true, 10, timer.frameMs, timer.routineMs, timer.agentMs);
    });
    const [a, b] = g.of<ResourceBeatEvent>('resource_beat');
    for (const e of [a, b]) expect(sanitizeClientWorld(e)).toEqual(e);
    const sum = (o: object): number => Object.values(o).reduce((x: number, y) => x + (y as number), 0);
    expect(Object.keys(b.winAgentMs).sort()).toEqual([...AGENT_PHASES].sort());
    // Nothing counted twice, nothing beyond its phase.
    expect(sum(a.winAgentMs) + sum(b.winAgentMs)).toBeLessThanOrEqual(agent);
    expect(sum(a.winRoutineMs) + sum(b.winRoutineMs)).toBeLessThanOrEqual(routine);
    expect(sum(b.winRoutineMs)).toBeGreaterThan(0);
  });

  it('an idle agent tick has no parts, and a page with no routine says so with empty ones', () => {
    const host = new FakeHost() as FakeHost & { agentAttached?: () => boolean };
    host.agentAttached = () => false;
    const api = new AgentApi(host);
    const said: number[][] = [];
    timedAgentTick({ agent: api, ubOn: false }, () => {}, (_p, e) => { throw e; }, undefined, (ms) => { said.push(Array.from(ms)); });
    expect(said).toEqual([AGENT_PHASES.map(() => 0)]);
    const g = rig();
    g.r.enteredWorld();
    g.ticks(RESOURCE_BEAT_VISIBLE_MS, second(g, 0));
    expect(g.of<ResourceBeatEvent>('resource_beat')[0]).toMatchObject({ winRoutineMs: {}, winAgentMs: {} });
  });

  it('five parts at most, largest first; the bridge knows the same words, drops others, and leaves an older page\'s out', () => {
    const g = rig();
    g.r.enteredWorld();
    const r = new Float64Array(ROUTINE_PHASES.length).map((_, i) => 10 * (i + 1));
    g.ticks(RESOURCE_BEAT_VISIBLE_MS, () => g.r.step(true, 400, phases({ routine: 280 }), r));
    const b = g.of<ResourceBeatEvent>('resource_beat')[0];
    expect(Object.keys(b.winRoutineMs)).toEqual(['other', 'upkeep', 'nav', 'loot', 'plan']);
    expect(ROUTINE_PHASE.other).toBe(ROUTINE_PHASES.length - 1);
    expect([...BRIDGE_ROUTINE_PHASES]).toEqual([...ROUTINE_PHASES]);
    expect([...BRIDGE_AGENT_PHASES]).toEqual([...AGENT_PHASES]);
    expect(sanitizeClientWorld({ outcome: 'page_lag', winRoutineMs: { plan: 5, 'Some Player': 6 }, winAgentMs: [1] })).toMatchObject({ winRoutineMs: { plan: 5 }, winAgentMs: null });
    expect(sanitizeClientWorld({ outcome: 'page_lag' })).not.toHaveProperty('winRoutineMs');
  });
});
