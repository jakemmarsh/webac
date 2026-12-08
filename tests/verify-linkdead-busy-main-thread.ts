/**
 * BUG.linkdead-busy-main-thread — production 2026-12-08 (end of retail, ACE, trace 57e170820aa5dd45):
 * a Windows Edge Snapdragon laptop on battery with a VTank-style macro pegging the page's main thread
 * (frames 186 ms mean, up to 1.26 s; long tasks 64 s per 60 s) ended a resumed session with the 40 s
 * link check (world_left link_dead: rxAgoMs 39776, txAgoMs 998, srvAckAgoMs 41210, frozenMs 0,
 * tickGapMaxMs 157), while the bridge saw the server still sending (serverQuietMs 206) and
 * bytesFromServer − bytesToBrowser ≈ 19 KB.
 *
 * The question was whether a busy-but-not-frozen page can age the receive stamp while packets sit
 * queued. It cannot: the session socket lives in the network worker and every packet is stamped
 * where it reaches the connection (ClientConnection.handlePacket / Connection1999), in the worker's
 * own event loop, which ran with ≤157 ms gaps all session; there is no budgeted or rAF-gated drain
 * of inbound packets on either thread. A backlogged page holds an old link sample, but the page ages
 * it by at most SNAPSHOT_EXTRAPOLATION_MAX_MS, so it reads as alive, not dead. The cause is between
 * the bridge's ws.send and the worker's WebSocket (nginx, the network, the browser's socket), so
 * this change adds telemetry, not behaviour (the project rule when the cause is unproven):
 *  - page: `pageLagMaxMs`, the worst worker→page delivery lag over the last 30-60 s (NetWorkerClient);
 *  - both connections: `rxGapMaxMs` / `rxGaps`, the receive silences that ended this session
 *    (ThreadStallClock.receiveGaps), so a fatal silence reads as alone or one of a run;
 *  - bridge session_close: `wsBuffered` / `wsBufferedMax` and the to-browser drops
 *    (backpressure / socket no longer open), which account for bytesFromServer − bytesToBrowser.
 *
 * Everything drives the shipped modules: ClientConnection behind hostClientConnection, the page's
 * NetWorkerClient and LinkCheck, Connection1999 on recorded traffic, the bridge's sanitizer and server.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import * as dgram from 'dgram';
import { WebSocket as NodeWebSocket } from 'ws';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  ClientConnection, hostClientConnection, PacketHeaderFlags, type PacketHeaderData, PACKET_HEADER_SIZE,
  writePacketHeader, fragmentMessage, writeFragment, FRAGMENT_HEADER_SIZE,
  GameMessageGroup, type ConnectionEvent, type NetCommand, type NetReply,
} from '@ac/network';
import { Connection1999 } from '../packages/network/src/era1999/Connection1999.js';
import { ThreadStallClock, FROZEN_GAP_MIN_MS } from '../packages/network/src/ThreadStall.js';
import { boundNetDiagnostics } from '../packages/network/src/NetDiagnostics.js';
import { LinkCheck } from '../packages/renderer/src/session/LinkCheck.js';
import {
  NetWorkerClient, PageLagWindow, PAGE_LAG_WINDOW_MS, SNAPSHOT_EXTRAPOLATION_MAX_MS, type NetWorkerEndpoint,
} from '../packages/renderer/src/network/NetWorkerClient.js';
import { linkSampleIsDead, DISCONNECT_TIME_S } from '../packages/renderer/src/ui/ConnectionNotices.js';
import { sanitizeNetDiag } from '../services/ws-tcp-bridge/src/netDiag.js';
import { resolveBridgeConfig, toBrowserCloseFields } from '../services/ws-tcp-bridge/src/bridgeUtil.js';
import { createBridgeServer } from '../services/ws-tcp-bridge/src/server.js';

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static last: FakeWebSocket | null = null;
  readyState = FakeWebSocket.CONNECTING;
  binaryType = 'arraybuffer';
  bufferedAmount = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  sent: Uint8Array[] = [];
  constructor(public url: string) { FakeWebSocket.last = this; }
  send(data: ArrayBufferView | ArrayBuffer): void {
    this.sent.push(data instanceof ArrayBuffer ? new Uint8Array(data.slice(0)) : new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)));
  }
  close(): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    setTimeout(() => this.onclose?.({ code: 1005 }), 0);
  }
  open(): void { this.readyState = FakeWebSocket.OPEN; this.onopen?.({}); }
  receive(bytes: Uint8Array): void { this.onmessage?.({ data: bytes.slice().buffer }); }
}

function packet(seq: number, flags: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const buf = new Uint8Array(PACKET_HEADER_SIZE + payload.length);
  const header: PacketHeaderData = { sequence: seq, flags, checksum: 0, id: 0xB, time: 0, size: payload.length, iteration: 1 };
  writePacketHeader(header, buf, 0);
  buf.set(payload, PACKET_HEADER_SIZE);
  return buf;
}
function connectRequest(): Uint8Array {
  const payload = new Uint8Array(32);
  const v = new DataView(payload.buffer);
  v.setFloat64(0, 12345.0, true);
  payload.fill(0x11, 8, 16);
  v.setUint32(16, 0x0007, true);
  payload.set([1, 2, 3, 4], 20);
  payload.set([5, 6, 7, 8], 24);
  return packet(0, PacketHeaderFlags.ConnectRequest, payload);
}
let fragSeq = 0;
function serverMessage(seq: number): Uint8Array {
  const m = new Uint8Array(8);
  new DataView(m.buffer).setUint32(0, 0xdead, true);
  const [f] = fragmentMessage(m, 0x80000000, GameMessageGroup.UIQueue, fragSeq++);
  const payload = new Uint8Array(FRAGMENT_HEADER_SIZE + f.data.length);
  writeFragment(f, payload, 0);
  return packet(seq, PacketHeaderFlags.BlobFragments | PacketHeaderFlags.EncryptedChecksum, payload);
}

/**
 * Worker ↔ page. `busy`: the page is running its own long tasks, so the worker's messages queue in
 * the port (the worker itself and its socket run on); `catchUp` hands the queue over in order.
 */
function workerSession() {
  const hostListeners: Array<(ev: { data: NetCommand }) => void> = [];
  const pageListeners: Array<(ev: MessageEvent<NetReply>) => void> = [];
  const queue: NetReply[] = [];
  const state = { busy: false };
  const deliver = (r: NetReply) => { for (const l of pageListeners) l({ data: r } as MessageEvent<NetReply>); };
  stopHost = hostClientConnection({
    postMessage: (r) => { const copy = structuredClone(r); if (state.busy) queue.push(copy); else deliver(copy); },
    addEventListener: (_t, l) => { hostListeners.push(l); },
  });
  const endpoint: NetWorkerEndpoint = {
    postMessage: (cmd) => { const copy = structuredClone(cmd); for (const l of hostListeners) l({ data: copy }); },
    addEventListener: (_t, l) => { pageListeners.push(l); },
  };
  const client = new NetWorkerClient(endpoint, 'ws://sim');
  const events: ConnectionEvent[] = [];
  client.on((e) => events.push(e));
  client.connect('acct', 'pw');
  const ws = FakeWebSocket.last!;
  ws.open();
  ws.receive(connectRequest());
  const catchUp = () => { state.busy = false; for (const r of queue.splice(0)) deliver(r); };
  return { client, ws, state, queue, catchUp, events };
}

function linkCheckOn(sample: () => ReturnType<NetWorkerClient['getLinkStatus']>) {
  const dead: string[] = [];
  const lc = new LinkCheck({ sample, show: () => {}, dead: (cause) => dead.push(cause) });
  lc.start();
  return { lc, dead };
}

let saved: unknown;
let stopHost: (() => void) | null = null;
beforeEach(() => {
  saved = (globalThis as { WebSocket?: unknown }).WebSocket;
  (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fragSeq = 0;
});
afterEach(() => {
  stopHost?.();
  stopHost = null;
  vi.useRealTimers();
  (globalThis as { WebSocket?: unknown }).WebSocket = saved;
  vi.restoreAllMocks();
});

describe('BUG.linkdead-busy-main-thread: a busy page cannot age the receive stamp', () => {
  it('the page 45 s behind the worker at ~47 packets/s: the link reads alive throughout, rxAgoMs stays fresh, pageLagMaxMs names the backlog', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    vi.advanceTimersByTime(300);
    const { dead } = linkCheckOn(() => s.client.getLinkStatus());
    s.state.busy = true;
    // 45 s of the server talking at the production rate (299,500 packets in 107 min ≈ 47/s; one per ~21 ms).
    let seq = 3;
    for (let t = 0; t < 45_000; t += 21) { s.ws.receive(serverMessage(seq++)); vi.advanceTimersByTime(21); }
    // While behind, the page's sample is the last one it handled, aged by at most SNAPSHOT_EXTRAPOLATION_MAX_MS.
    const behind = s.client.getLinkStatus();
    expect(behind.secondsSinceLastPacket).toBeLessThanOrEqual(0.3 + SNAPSHOT_EXTRAPOLATION_MAX_MS / 1000);
    expect(linkSampleIsDead(behind)).toBe(false);
    expect(dead).toEqual([]);
    expect(s.queue.length).toBeGreaterThan(2_000); // the backlog: an event per message plus a snapshot each 250 ms
    s.catchUp();
    const d = s.client.getDiagnostics();
    expect(d.rxAgoMs).toBeLessThanOrEqual(21); // stamped in the worker when each packet arrived
    expect(d.rxPkts).toBe(seq - 1); // every packet (from seq 2, and the ConnectRequest) counted on arrival
    expect(d.rxGaps).toBe(0);
    expect(d.pageLagMaxMs!).toBeGreaterThanOrEqual(44_000);
    expect(dead).toEqual([]);
    expect(s.events.filter(e => e.type === 'message').length).toBe(seq - 2);
  });

  it('the production shape is a silence at the worker itself: its tick ran (tickGapMaxMs small), keepalives went out, nothing came in → link_dead at 40 s', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    // A downstream that stalls twice for 6 s and recovers, then for good.
    vi.advanceTimersByTime(6_000);
    s.ws.receive(serverMessage(3));
    vi.advanceTimersByTime(6_500);
    s.ws.receive(serverMessage(4));
    vi.advanceTimersByTime(300);
    const { dead } = linkCheckOn(() => s.client.getLinkStatus());
    vi.advanceTimersByTime(DISCONNECT_TIME_S * 1000 - 1_000);
    expect(dead).toEqual([]);
    vi.advanceTimersByTime(2_000);
    expect(dead).toEqual(['link_dead']);
    const d = s.client.getDiagnostics();
    expect(d.rxAgoMs!).toBeGreaterThan(40_000);
    expect(d.txAgoMs!).toBeLessThan(3_100); // the keepalives kept going (txRecent: ts+echo every ~3 s)
    expect(d.tickGapMaxMs).toBeLessThan(200);
    expect(d.rxFrozenMs).toBe(0);
    expect(d).toMatchObject({ rxGaps: 2, rxGapMaxMs: 6_500 });
    expect(d.pageLagMaxMs).toBe(0); // the page kept up: a worker-side silence, not a page backlog
  });

  it('a page behind AND a server really gone: still dead once the page catches up (no backlog hides a silence)', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    vi.advanceTimersByTime(300);
    const { dead } = linkCheckOn(() => s.client.getLinkStatus());
    s.state.busy = true;
    vi.advanceTimersByTime(45_000); // the server sent nothing
    s.catchUp();
    vi.advanceTimersByTime(1_000);
    expect(dead).toEqual(['link_dead']);
    expect(s.client.getDiagnostics().rxAgoMs!).toBeGreaterThan(45_000);
  });
});

describe('BUG.linkdead-busy-main-thread: rxGapMaxMs / rxGaps', () => {
  it('ThreadStallClock counts the receive silences that ended; a reset starts over', () => {
    const c = new ThreadStallClock();
    c.received(1_000);
    c.received(1_000 + FROZEN_GAP_MIN_MS); // exactly the threshold: not a gap
    c.received(1_000 + FROZEN_GAP_MIN_MS + 12_345);
    c.received(1_000 + FROZEN_GAP_MIN_MS + 12_345 + 100);
    expect(c.receiveGaps()).toEqual({ rxGapMaxMs: 12_345, rxGaps: 1 });
    c.reset();
    expect(c.receiveGaps()).toEqual({ rxGapMaxMs: 0, rxGaps: 0 });
    c.received(50_000); // the first receive of a session ends no silence
    expect(c.receiveGaps()).toEqual({ rxGapMaxMs: 0, rxGaps: 0 });
  });

  it('end of retail / Dark Majesty (ClientConnection): reported in getDiagnostics; a new connect() starts over', () => {
    const conn = new ClientConnection('ws://sim');
    conn.connect('acct', 'pw');
    let ws = FakeWebSocket.last!;
    ws.open();
    ws.receive(connectRequest());
    ws.receive(serverMessage(2));
    vi.advanceTimersByTime(7_000);
    ws.receive(serverMessage(3));
    expect(conn.getDiagnostics()).toMatchObject({ rxGaps: 1 });
    expect(conn.getDiagnostics().rxGapMaxMs).toBeGreaterThanOrEqual(7_000);
    conn.disconnect();
    conn.connect('acct', 'pw');
    ws = FakeWebSocket.last!;
    ws.open();
    ws.receive(connectRequest());
    expect(conn.getDiagnostics()).toMatchObject({ rxGaps: 0, rxGapMaxMs: 0 });
    conn.disconnect();
  });

  it('AC1999 (Connection1999, recorded traffic): a 6 s hole in the server\'s packets is one gap', () => {
    class FakeSocket1999 {
      static OPEN = 1;
      static sockets: FakeSocket1999[] = [];
      readyState = 0;
      binaryType = '';
      bufferedAmount = 0;
      sent: Uint8Array[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: ArrayBuffer | string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(readonly url: string) { FakeSocket1999.sockets.push(this); }
      send(b: Uint8Array): void { this.sent.push(b); }
      close(): void { this.readyState = 3; this.onclose?.(); }
      open(): void { this.readyState = 1; this.onopen?.(); }
      deliver(b: Uint8Array): void { this.onmessage?.({ data: b.slice().buffer }); }
    }
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeSocket1999;
    const s2c: Uint8Array[] = gunzipSync(readFileSync(resolve(__dirname, 'fixtures', 'ac1999-session-001.jsonl.gz')))
      .toString().trim().split('\n').map((l) => JSON.parse(l))
      .filter((j) => j.d === 's2c').map((j) => new Uint8Array(Buffer.from(j.b, 'base64')));
    const conn = new Connection1999('ws://bridge');
    conn.datIterations = { portal: 102, cell: 67, language: 0 };
    const events: ConnectionEvent[] = [];
    conn.on((e) => events.push(e));
    conn.connect('acjsdbja', 'acjsdbja');
    const sock = FakeSocket1999.sockets[FakeSocket1999.sockets.length - 1];
    sock.open();
    let i = 0;
    for (; i < s2c.length && !events.some((e) => e.type === 'characterList'); i++) sock.deliver(s2c[i]);
    expect(conn.getDiagnostics()).toMatchObject({ rxGaps: 0 });
    vi.advanceTimersByTime(6_000);
    sock.deliver(s2c[i]);
    const d = conn.getDiagnostics();
    expect(d.rxGaps).toBe(1);
    expect(d.rxGapMaxMs).toBeGreaterThanOrEqual(6_000);
    conn.disconnect();
  });
});

describe('BUG.linkdead-busy-main-thread: PageLagWindow', () => {
  it('reports the worst lag of the last one to two windows, then forgets it', () => {
    const w = new PageLagWindow(PAGE_LAG_WINDOW_MS);
    w.note(0 + 1, 5); // the first note opens the window
    w.note(1_000, 1_300);
    expect(w.max(2_000)).toBe(1_300);
    w.note(PAGE_LAG_WINDOW_MS + 10, 40); // a new window: the last one's worst is kept
    expect(w.max(PAGE_LAG_WINDOW_MS + 20)).toBe(1_300);
    expect(w.max(2 * PAGE_LAG_WINDOW_MS + 20)).toBe(40); // two windows on: only the newer one's
    expect(w.max(5 * PAGE_LAG_WINDOW_MS)).toBe(0);
    w.note(5 * PAGE_LAG_WINDOW_MS + 1, 900);
    w.reset();
    expect(w.max(5 * PAGE_LAG_WINDOW_MS + 2)).toBe(0);
  });
});

describe('BUG.linkdead-busy-main-thread: the new fields reach the log', () => {
  it('page bounds and bridge sanitizer agree on rxGapMaxMs / rxGaps / pageLagMaxMs', () => {
    const net = { rxAgoMs: 39_776, rxGapMaxMs: 12_345, rxGaps: 3, pageLagMaxMs: 1_295 };
    expect(boundNetDiagnostics(net)).toEqual(net);
    expect(sanitizeNetDiag(net)).toEqual(net);
    expect(sanitizeNetDiag({ rxGapMaxMs: -1, rxGaps: 1.5, pageLagMaxMs: 'x' })).toEqual({ rxGapMaxMs: null, rxGaps: null, pageLagMaxMs: null });
  });

  it('toBrowserCloseFields: the socket\'s queue always; drops only when any', () => {
    expect(toBrowserCloseFields({ backpressureDrops: 0, closedDrops: 0, closedDropBytes: 0, bufferedMax: 0 }, 0))
      .toEqual({ wsBuffered: 0, wsBufferedMax: 0 });
    expect(toBrowserCloseFields({ backpressureDrops: 4, closedDrops: 17, closedDropBytes: 19_289, bufferedMax: 1_100_000 }, 420_000))
      .toEqual({ wsBuffered: 420_000, wsBufferedMax: 1_100_000, backpressureDrops: 4, closedDrops: 17, closedDropBytes: 19_289 });
    expect(toBrowserCloseFields({ backpressureDrops: 0, closedDrops: 0, closedDropBytes: 0, bufferedMax: 10 }, 500).wsBufferedMax).toBe(500);
  });

  it('a real bridge session: session_close carries wsBuffered / wsBufferedMax, and bytesFromServer = bytesToBrowser with no drops', async () => {
    vi.useRealTimers();
    const server = dgram.createSocket('udp4');
    await new Promise<void>(r => server.bind(0, '127.0.0.1', () => r()));
    const udpPort = (server.address() as { port: number }).port;
    server.on('message', (_msg, rinfo) => { server.send(Buffer.alloc(24), rinfo.port, rinfo.address); });
    const logs: Array<[string, Record<string, unknown>]> = [];
    const config = resolveBridgeConfig(['0', '127.0.0.1', String(udpPort)], { BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none' });
    config.wsPort = 0;
    const bridge = createBridgeServer(config, { log: (_level, event, fields) => { logs.push([event, fields ?? {}]); } });
    const port = await bridge.listen();
    const until = async (f: () => boolean) => {
      const end = Date.now() + 3000;
      while (!f()) { if (Date.now() > end) throw new Error('timeout'); await new Promise(r => setTimeout(r, 10)); }
    };
    try {
      const ws = new NodeWebSocket(`ws://127.0.0.1:${port}/`);
      await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
      const got: Buffer[] = [];
      ws.on('message', (d: Buffer, isBinary: boolean) => { if (isBinary) got.push(d); });
      for (let k = 0; k < 3; k++) ws.send(Buffer.alloc(20));
      await until(() => got.length === 3);
      await bridge.shutdown();
      const close = logs.find(l => l[0] === 'session_close')![1];
      expect(close).toMatchObject({ reason: 'shutdown', wsBuffered: 0, bytesFromServer: 72, bytesToBrowser: 72 });
      expect(typeof close.wsBufferedMax).toBe('number');
      expect(close).not.toHaveProperty('backpressureDrops');
      expect(close).not.toHaveProperty('closedDrops');
      ws.terminate();
    } finally {
      server.close();
    }
  });
});
