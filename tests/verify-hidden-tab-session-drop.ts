/**
 * BUG.hidden-tab-session-drop — sessions in a long-hidden tab (2026-10-15
 * production: a 7.5 h and a 5.3 h world session and a 17 min chargen session
 * ended with the bridge logging `ws_close` while the tab was hidden).
 *
 * What these pin, driving the real modules with fake timers:
 *  - The page's 40 s DISCONNECT_TIME check reads the worker's link sample
 *    (NetWorkerClient.getLinkStatus). A page that stopped running (a frozen
 *    background tab, a long main-thread task) while the worker kept hearing
 *    the server no longer reads as a silent server when its timer fires
 *    before the worker's queued samples; a server that really went silent is
 *    still caught.
 *  - The worker's own dead-server drop (ClientConnection, 140 s) and the
 *    AC1999 connection's 60 s timeout measure silence by received data and
 *    skip the tick after their own thread was stopped longer than the limit
 *    (the 1999 one did not: a frozen tab's first tick closed a live session).
 *  - Every 'disconnected' says what ended the session (endCause, closeCode),
 *    the world telemetry carries it with the page's hidden time and freezes,
 *    and the bridge logs the browser socket's close code: the fields that
 *    tell a network/edge drop from the client's own close next time.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import * as dgram from 'dgram';
import { WebSocket as NodeWebSocket } from 'ws';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  hostClientConnection, PacketHeaderFlags, type PacketHeaderData, PACKET_HEADER_SIZE,
  writePacketHeader, fragmentMessage, writeFragment, FRAGMENT_HEADER_SIZE,
  GameMessageGroup, type ConnectionEvent, type NetCommand, type NetReply,
} from '@ac/network';
import { Connection1999 } from '../packages/network/src/era1999/Connection1999.js';
import { buildPacket1999 } from '../packages/network/src/era1999/Packet1999.js';
import { LinkCheck, deadSessionCause } from '../packages/renderer/src/session/LinkCheck.js';
import { PageHideClose, pageHideCloseOpts, sleepDrop } from '../packages/renderer/src/session/UnexpectedDrop.js';
import { RESUME_DELAYS_MS, VISIBLE_GOING_AWAY_HOLD_MS } from '../packages/renderer/src/session/RetryPolicy.js';
import { NetWorkerClient, SNAPSHOT_EXTRAPOLATION_MAX_MS, type NetWorkerEndpoint } from '../packages/renderer/src/network/NetWorkerClient.js';
import { linkDeadCause, linkSampleIsDead, LINK_DEAD_SILENCE_CAP_S } from '../packages/renderer/src/ui/ConnectionNotices.js';
import { ThreadStallClock, silenceIsOwnStall, closeFollowsOwnStall, socketEndCause, THREAD_STALL_MIN_MS, STALE_RECEIVE_GRACE_MS, FROZEN_GAP_MIN_MS } from '../packages/network/src/ThreadStall.js';
import { boundNetDiagnostics } from '../packages/network/src/NetDiagnostics.js';
import { sanitizeNetDiag } from '../services/ws-tcp-bridge/src/netDiag.js';
import { SessionLifecycle } from '../packages/renderer/src/session/SessionLifecycle.js';
import { ResumeRunner, documentVisibilitySource } from '../packages/renderer/src/session/ResumeRunner.js';
import { WorldReporter, type WorldEvent } from '../packages/renderer/src/telemetry/WorldReporter.js';
import { sanitizeClientWorld } from '../services/ws-tcp-bridge/src/clientWorld.js';
import { resolveBridgeConfig } from '../services/ws-tcp-bridge/src/bridgeUtil.js';
import { createBridgeServer } from '../services/ws-tcp-bridge/src/server.js';

// ── An end-of-retail session through the worker pipe (as verify-net-worker.ts) ──

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static last: FakeWebSocket | null = null;
  readyState = FakeWebSocket.CONNECTING;
  binaryType = 'arraybuffer';
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  closedByUs = false;
  /** Every datagram we sent, as sent. */
  sent: Uint8Array[] = [];
  constructor(public url: string) { FakeWebSocket.last = this; }
  send(data: ArrayBufferView | ArrayBuffer): void {
    this.sent.push(data instanceof ArrayBuffer ? new Uint8Array(data.slice(0)) : new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)));
  }
  /** The highest client sequence sent so far (the header's first u32). */
  lastSentSeq(): number {
    return Math.max(0, ...this.sent.map((p) => new DataView(p.buffer, p.byteOffset).getUint32(0, true)));
  }
  /** Our own close(): no code, as the browser reports it (1005). */
  close(): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.closedByUs = true;
    this.readyState = FakeWebSocket.CLOSED;
    setTimeout(() => this.onclose?.({ code: 1005 }), 0);
  }
  /** The other side (bridge, edge, network) ended the connection. */
  remoteClose(code: number): void { this.readyState = FakeWebSocket.CLOSED; this.onclose?.({ code }); }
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
/** ACE's ACK-only packet: stamped with the server's current sequence, acking ours through `ackedSeq`. */
function serverAckOnly(serverSeq: number, ackedSeq: number): Uint8Array {
  const p = new Uint8Array(4);
  new DataView(p.buffer).setUint32(0, ackedSeq, true);
  return packet(serverSeq, PacketHeaderFlags.AckSequence, p);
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

/** Worker ↔ page; `blocked` = the page is not running (its inbox is held). */
function workerSession() {
  const hostListeners: Array<(ev: { data: NetCommand }) => void> = [];
  const pageListeners: Array<(ev: MessageEvent<NetReply>) => void> = [];
  const inbox: NetReply[] = [];
  const state = { blocked: false };
  const deliver = (r: NetReply) => { for (const l of pageListeners) l({ data: r } as MessageEvent<NetReply>); };
  stopHost = hostClientConnection({
    postMessage: (r) => { const copy = structuredClone(r); if (state.blocked) inbox.push(copy); else deliver(copy); },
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
  // In order, as postMessage: what the worker posts meanwhile goes behind what is already waiting.
  const unblock = () => { while (inbox.length) deliver(inbox.shift()!); state.blocked = false; };
  const disconnects = () => events.filter(e => e.type === 'disconnected');
  return { client, ws, state, unblock, events, disconnects };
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
});
afterEach(() => {
  stopHost?.();
  stopHost = null;
  vi.useRealTimers();
  (globalThis as { WebSocket?: unknown }).WebSocket = saved;
  vi.restoreAllMocks();
});

describe('the page link check reads the worker, not the page clock', () => {
  it('a page stopped for 45 s while the server kept talking: its first timer reads a live link', () => {
    const s = workerSession();
    s.state.blocked = true;
    for (let seq = 2; seq <= 16; seq++) {
      vi.advanceTimersByTime(3000);
      s.ws.receive(serverMessage(seq));
    }
    // The page's link tick runs before the worker's queued samples reach it.
    const sample = s.client.getLinkStatus(Date.now());
    expect(sample.connected).toBe(true);
    expect(sample.secondsSinceLastPacket).toBeLessThanOrEqual(SNAPSHOT_EXTRAPOLATION_MAX_MS / 1000 + 0.5);
    expect(linkSampleIsDead(sample)).toBe(false);
    s.unblock();
    expect(linkSampleIsDead(s.client.getLinkStatus(Date.now()))).toBe(false);
    expect(s.disconnects()).toHaveLength(0);
  });

  it('a server that really went silent still reads dead past 40 s (the samples carry the silence)', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    vi.advanceTimersByTime(41_000);
    expect(linkSampleIsDead(s.client.getLinkStatus(Date.now()))).toBe(true);
    expect(linkDeadCause(s.client.getLinkStatus(Date.now()))).toBe('link_dead');
    // And for a page that was stopped through the silence, once its inbox runs:
    // its worker kept running, so the silence was the server's (link_dead).
    const t = workerSession();
    t.ws.receive(serverMessage(2));
    t.state.blocked = true;
    vi.advanceTimersByTime(41_000);
    t.unblock();
    expect(linkSampleIsDead(t.client.getLinkStatus(Date.now()))).toBe(true);
    expect(linkDeadCause(t.client.getLinkStatus(Date.now()))).toBe('link_dead');
  });

  it('a machine asleep 60 s (worker stopped too): the page\'s 40 s check reads client_suspended', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    vi.advanceTimersByTime(1000);
    vi.setSystemTime(Date.now() + 60_000); // asleep: neither thread ran
    vi.advanceTimersByTime(300); // the worker's first tick and snapshot after waking
    const sample = s.client.getLinkStatus(Date.now());
    expect(linkSampleIsDead(sample)).toBe(true);
    expect(sample.stall).toMatchObject({ lengthMs: expect.any(Number) });
    expect(sample.stall!.lengthMs).toBeGreaterThan(60_000);
    expect(linkDeadCause(sample)).toBe('client_suspended');
    // Heard after waking, the server acking the keepalive our first tick sent
    // (it was alive once we woke), then 41 s of real silence: the server's (link_dead).
    s.ws.receive(serverMessage(3));
    s.ws.receive(serverAckOnly(3, s.ws.lastSentSeq()));
    vi.advanceTimersByTime(41_000);
    const later = s.client.getLinkStatus(Date.now());
    expect(linkSampleIsDead(later)).toBe(true);
    expect(linkDeadCause(later)).toBe('link_dead');
  });

  it('ThreadStallClock: a stop counts once it passes 40 s, before the loop ticks again too; silenceIsOwnStall needs it inside the silence', () => {
    const c = new ThreadStallClock();
    c.reset(1000);
    c.tick(2000);
    expect(c.latest(2000)).toBeNull();
    expect(c.latest(2000 + 40_000)).toBeNull(); // 40 s exactly is not a stop
    expect(c.latest(2000 + 50_000)).toEqual({ agoMs: 0, lengthMs: 50_000 }); // still asleep / no tick yet
    c.tick(2000 + 50_000);
    c.tick(2000 + 51_000); // a short gap does not replace it
    expect(c.latest(2000 + 55_000)).toEqual({ agoMs: 5000, lengthMs: 50_000, answered: false });
    // Silence 52 s (last receive before the stop), limit 40 s: ours.
    expect(silenceIsOwnStall(c.latest(57_000), 52_000, 40_000)).toBe(true);
    // A silence within the limit is no drop, and never ours.
    expect(silenceIsOwnStall(c.latest(57_000), 4000, 40_000)).toBe(false);
    // Last receive more than the grace after the stop ended: the server's.
    expect(silenceIsOwnStall({ agoMs: 41_000 + STALE_RECEIVE_GRACE_MS + 1, lengthMs: 600_000 }, 41_000, 40_000)).toBe(false);
    // A stop shorter than the limit explains nothing.
    expect(silenceIsOwnStall({ agoMs: 1000, lengthMs: 50_000 }, 160_000, 140_000)).toBe(false);
    // More than the limit of quiet since waking: the server's.
    expect(silenceIsOwnStall({ agoMs: 45_000, lengthMs: 600_000 }, 700_000, 40_000)).toBe(false);
    // A check that ran late: woke 61 s ago, a held receive 1 s after: more than limit + grace of quiet since waking.
    expect(silenceIsOwnStall({ agoMs: 61_000, lengthMs: 600_000 }, 60_000, 40_000)).toBe(false);
    expect(silenceIsOwnStall(null, 700_000, 40_000)).toBe(false);
    c.reset();
    expect(c.latest(10_000_000)).toBeNull();
  });
});

describe('the worker drop measures silence by received data', () => {
  it('a worker stopped 150 s (frozen tab) whose queued server packets arrive after its first tick keeps the session', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    vi.advanceTimersByTime(1000);
    vi.setSystemTime(Date.now() + 150_000); // no timer ran: the thread was stopped
    vi.advanceTimersByTime(100); // the first tick after the stop
    s.ws.receive(serverMessage(3)); // the packets the browser held for the frozen worker
    vi.advanceTimersByTime(2000);
    expect(s.disconnects()).toHaveLength(0);
    expect(s.ws.closedByUs).toBe(false);
  });

  it('140 s of real silence: the client closes the socket and says why (server_silent)', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    vi.advanceTimersByTime(141_000);
    expect(s.ws.closedByUs).toBe(true);
    expect(s.disconnects()).toEqual([expect.objectContaining({ everOpened: true, deliberate: false, endCause: 'server_silent' })]);
    expect(s.disconnects()[0]).not.toHaveProperty('closeCode');
  });

  it('a laptop asleep 29 min: the drop after waking reads client_suspended, not server_silent', () => {
    // 2026-10-16 production: tickGapMaxMs 1744556, txAgoMs 66 — our thread was
    // stopped, the server was not silent. The drop itself is unchanged.
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    vi.advanceTimersByTime(1000);
    vi.setSystemTime(Date.now() + 1_744_556); // asleep: no timer ran
    vi.advanceTimersByTime(100); // the first tick after waking skips the check
    expect(s.disconnects()).toHaveLength(0);
    vi.advanceTimersByTime(2000); // nothing queued arrived: the next tick drops it
    expect(s.ws.closedByUs).toBe(true);
    expect(s.disconnects()).toEqual([expect.objectContaining({ everOpened: true, deliberate: false, endCause: 'client_suspended' })]);
    expect(s.client.getDiagnostics().tickGapMaxMs).toBeGreaterThan(140_000);
  });

  it('a server that stays silent 140 s after we woke and heard it reads server_silent again', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    vi.advanceTimersByTime(1000);
    vi.setSystemTime(Date.now() + 600_000);
    vi.advanceTimersByTime(100);
    s.ws.receive(serverMessage(3)); // the server was alive across the sleep:
    s.ws.receive(serverAckOnly(3, s.ws.lastSentSeq())); // it acks the keepalive we sent on waking
    vi.advanceTimersByTime(141_000);
    expect(s.disconnects()).toEqual([expect.objectContaining({ deliberate: false, endCause: 'server_silent' })]);
  });

  it('every other end names itself: a remote close with its code, a server Disconnect, our own disconnect()', () => {
    const a = workerSession();
    a.ws.receive(serverMessage(2));
    a.ws.remoteClose(1006);
    expect(a.disconnects()).toEqual([expect.objectContaining({ deliberate: false, endCause: 'socket_closed', closeCode: 1006 })]);

    const b = workerSession();
    b.ws.receive(packet(0, PacketHeaderFlags.Disconnect));
    expect(b.disconnects()).toEqual([expect.objectContaining({ deliberate: false, endCause: 'server_disconnect' })]);
    vi.advanceTimersByTime(10); // the socket's own close that follows reports nothing more
    expect(b.disconnects()).toHaveLength(1);

    const c = workerSession();
    c.client.disconnect();
    vi.advanceTimersByTime(10);
    expect(c.disconnects()).toEqual([expect.objectContaining({ deliberate: true, endCause: 'local' })]);
  });
});

// ── NET.stale-receive-after-wake: 2026-11-02 production, a Safari Mac asleep ~8 h ──

describe('a receive held through a long stop does not make the drop the server\'s', () => {
  // world_left net: tickGapMaxMs 29009725, rxAgoMs 40010, srvAckAdvAgoMs 29052408;
  // bridge: serverQuietMs 28990418 (nothing from the server for 8 h), bytesFromServer = bytesToBrowser.
  const SLEEP_MS = 29_009_725;

  it('the production sample: one packet handed over right after waking, then 40 s: client_suspended at the page check and the worker drop', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    vi.advanceTimersByTime(4000); // our first keepalive goes out
    s.ws.receive(serverAckOnly(2, s.ws.lastSentSeq())); // the server's last ack advance, just before the sleep
    vi.advanceTimersByTime(1000);
    vi.setSystemTime(Date.now() + SLEEP_MS); // asleep: neither thread ran
    vi.advanceTimersByTime(100); // the worker's first tick after waking: its keepalive goes out, unanswered
    // The packet the server sent early in the sleep, handed to the worker now. It
    // came before the worker's next tick (100 ms), or its own 140 s check would
    // have ended the session first, as client_suspended.
    vi.advanceTimersByTime(30);
    s.ws.receive(serverMessage(3));
    vi.advanceTimersByTime(40_010);
    const sample = s.client.getLinkStatus(Date.now());
    expect(linkSampleIsDead(sample)).toBe(true);
    // The old rule's miss: the stop ended before the last receive.
    expect(sample.stall!.agoMs).toBeGreaterThan(sample.secondsSinceLastPacket * 1000);
    expect(sample.stall!.lengthMs).toBeGreaterThan(SLEEP_MS);
    expect(sample.stall!.answered).toBe(false);
    expect(linkDeadCause(sample)).toBe('client_suspended');
    const net = s.client.getDiagnostics();
    expect(net.srvAckAdvAgoMs!).toBeGreaterThan(net.tickGapMaxMs);
    // The worker's own 140 s drop, if the page check had not run, reads the same.
    vi.advanceTimersByTime(101_000);
    expect(s.disconnects()).toEqual([expect.objectContaining({ deliberate: false, endCause: 'client_suspended' })]);
  });

  it('the same receive, but the server acks the keepalive we sent on waking: it was alive, so the silence after is its own (link_dead, server_silent)', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    vi.advanceTimersByTime(1000);
    vi.setSystemTime(Date.now() + SLEEP_MS);
    vi.advanceTimersByTime(100);
    s.ws.receive(serverMessage(3));
    s.ws.receive(serverAckOnly(3, s.ws.lastSentSeq()));
    vi.advanceTimersByTime(40_010);
    const sample = s.client.getLinkStatus(Date.now());
    expect(sample.stall!.answered).toBe(true);
    expect(linkDeadCause(sample)).toBe('link_dead');
    vi.advanceTimersByTime(101_000);
    expect(s.disconnects()).toEqual([expect.objectContaining({ deliberate: false, endCause: 'server_silent' })]);
  });

  it('a held ack of what we sent before the sleep proves nothing', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    vi.advanceTimersByTime(4000); // a keepalive went out before the sleep
    s.ws.receive(serverMessage(3)); // the server still talking
    const beforeSleep = s.ws.lastSentSeq();
    expect(beforeSleep).toBeGreaterThan(0);
    vi.setSystemTime(Date.now() + SLEEP_MS);
    vi.advanceTimersByTime(100);
    expect(s.ws.lastSentSeq()).toBeGreaterThan(beforeSleep); // the post-wake keepalive went out
    s.ws.receive(serverAckOnly(3, beforeSleep)); // stale: acks only the pre-sleep send
    vi.advanceTimersByTime(40_100);
    expect(linkDeadCause(s.client.getLinkStatus(Date.now()))).toBe('client_suspended');
  });

  it('a receive past the grace after waking, then 40 s: the server\'s (link_dead)', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    vi.advanceTimersByTime(1000);
    vi.setSystemTime(Date.now() + 60_000); // under the worker's 140 s limit: it keeps the session
    vi.advanceTimersByTime(100);
    vi.advanceTimersByTime(STALE_RECEIVE_GRACE_MS + 1000);
    s.ws.receive(serverMessage(3));
    vi.advanceTimersByTime(40_100);
    expect(linkDeadCause(s.client.getLinkStatus(Date.now()))).toBe('link_dead');
  });

  it('ThreadStallClock: only an ack beyond what we had sent when the stop ended counts as an answer; a new stop forgets it', () => {
    const c = new ThreadStallClock();
    c.reset(1000);
    c.tick(2000, 10);
    c.serverAcked(50); // no stop yet: nothing to answer
    c.tick(100_000, 12); // a 98 s stop; we had sent through 12
    expect(c.latest(100_000)).toEqual({ agoMs: 0, lengthMs: 98_000, answered: false });
    c.serverAcked(12); // held through the stop
    expect(c.latest(101_000)!.answered).toBe(false);
    c.serverAcked(13); // the keepalive sent on waking
    expect(c.latest(101_000)!.answered).toBe(true);
    c.tick(200_000, 20); // another stop
    expect(c.latest(200_000)!.answered).toBe(false);
    // A connection that does not report its sequence never counts as answered.
    const d = new ThreadStallClock();
    d.reset(1000);
    d.tick(100_000);
    d.serverAcked(1_000_000);
    expect(d.latest(100_000)!.answered).toBe(false);
  });

  it('silenceIsOwnStall on the production numbers', () => {
    const stall = { agoMs: 42_683, lengthMs: SLEEP_MS, answered: false };
    expect(silenceIsOwnStall(stall, 40_010, 40_000)).toBe(true);
    expect(linkDeadCause({ connected: true, secondsSinceLastPacket: 40.01, stall })).toBe('client_suspended');
    expect(silenceIsOwnStall({ ...stall, answered: true }, 40_010, 40_000)).toBe(false);
    expect(linkDeadCause({ connected: true, secondsSinceLastPacket: 40.01, stall: { ...stall, answered: true } })).toBe('link_dead');
  });
});

// ── AC1999: the same timeout, over the real server's recorded traffic ──

const s2c: Uint8Array[] = gunzipSync(readFileSync(resolve(__dirname, 'fixtures', 'ac1999-session-001.jsonl.gz')))
  .toString().trim().split('\n').map((l) => JSON.parse(l))
  .filter((j) => j.d === 's2c').map((j) => new Uint8Array(Buffer.from(j.b, 'base64')));

class FakeSocket1999 {
  static OPEN = 1;
  static last: FakeSocket1999 | null = null;
  readyState = 0;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: ArrayBuffer | string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev?: { code: number }) => void) | null = null;
  closedByUs = false;
  constructor(readonly url: string) { FakeSocket1999.last = this; }
  send(): void { /* not inspected */ }
  close(): void { this.closedByUs = true; this.readyState = 3; this.onclose?.({ code: 1005 }); }
  open(): void { this.readyState = 1; this.onopen?.(); }
  deliver(b: Uint8Array): void { this.onmessage?.({ data: b.slice().buffer }); }
}

function session1999() {
  (globalThis as { WebSocket?: unknown }).WebSocket = FakeSocket1999;
  const conn = new Connection1999('ws://bridge');
  conn.datIterations = { portal: 102, cell: 67, language: 0 };
  const events: ConnectionEvent[] = [];
  conn.on((e) => events.push(e));
  conn.connect('acjsdbja', 'acjsdbja');
  const sock = FakeSocket1999.last!;
  sock.open();
  let i = 0;
  for (; i < s2c.length && !events.some((e) => e.type === 'characterList'); i++) sock.deliver(s2c[i]);
  expect(events.some((e) => e.type === 'characterList')).toBe(true);
  return {
    conn, sock, events, next: s2c[i] ?? s2c[s2c.length - 1], after: s2c[i + 1] ?? s2c[s2c.length - 1],
    disconnects: () => events.filter(e => e.type === 'disconnected'),
  };
}

describe('Connection1999 timeout', () => {
  it('a thread stopped 70 s: the first tick after it does not close a session whose packets are queued', () => {
    const s = session1999();
    vi.advanceTimersByTime(500);
    vi.setSystemTime(Date.now() + 70_000);
    vi.advanceTimersByTime(100);
    s.sock.deliver(s.next);
    vi.advanceTimersByTime(1000);
    expect(s.sock.closedByUs).toBe(false);
    expect(s.disconnects()).toHaveLength(0);
    expect(s.events.some(e => e.type === 'serverTimeout')).toBe(false);
  });

  it('60 s of real silence still ends it, once, as server_silent', () => {
    const s = session1999();
    vi.advanceTimersByTime(61_000);
    expect(s.sock.closedByUs).toBe(true);
    expect(s.events.filter(e => e.type === 'serverTimeout')).toHaveLength(1);
    expect(s.disconnects()).toEqual([expect.objectContaining({ deliberate: false, endCause: 'server_silent' })]);
  });

  it('a thread stopped 70 s with nothing queued: the drop on the next tick reads client_suspended', () => {
    const s = session1999();
    vi.advanceTimersByTime(500);
    vi.setSystemTime(Date.now() + 70_000);
    vi.advanceTimersByTime(100); // the stalled tick skips the timeout
    expect(s.disconnects()).toHaveLength(0);
    // The page's 40 s check, if it runs first, says the same.
    expect(linkDeadCause(s.conn.getLinkStatus(Date.now()))).toBe('client_suspended');
    vi.advanceTimersByTime(1000);
    expect(s.sock.closedByUs).toBe(true);
    expect(s.events.filter(e => e.type === 'serverTimeout')).toHaveLength(1);
    expect(s.disconnects()).toEqual([expect.objectContaining({ deliberate: false, endCause: 'client_suspended' })]);
  });

  it('heard after the stop and still talking past the grace, then 60 s of real silence: server_silent', () => {
    const s = session1999();
    vi.advanceTimersByTime(500);
    vi.setSystemTime(Date.now() + 70_000);
    vi.advanceTimersByTime(100);
    s.sock.deliver(s.next);
    vi.advanceTimersByTime(STALE_RECEIVE_GRACE_MS + 2000);
    s.sock.deliver(s.after); // a live server keeps talking after we woke
    vi.advanceTimersByTime(61_000);
    expect(s.disconnects()).toEqual([expect.objectContaining({ deliberate: false, endCause: 'server_silent' })]);
  });

  it('NET.stale-receive-after-wake — one packet held through a 70 s stop, then nothing: client_suspended', () => {
    const s = session1999();
    vi.advanceTimersByTime(500);
    vi.setSystemTime(Date.now() + 70_000);
    vi.advanceTimersByTime(100);
    s.sock.deliver(s.next); // queued while the thread was stopped, stamped when processed
    vi.advanceTimersByTime(40_500);
    expect(linkDeadCause(s.conn.getLinkStatus(Date.now()))).toBe('client_suspended');
    vi.advanceTimersByTime(21_000);
    expect(s.disconnects()).toEqual([expect.objectContaining({ deliberate: false, endCause: 'client_suspended' })]);
  });

  it('a remote close reports its code; our own disconnect() reads local', () => {
    const a = session1999();
    a.sock.readyState = 3;
    a.sock.onclose?.({ code: 1006 });
    expect(a.disconnects()).toEqual([expect.objectContaining({ deliberate: false, endCause: 'socket_closed', closeCode: 1006 })]);
    const b = session1999();
    b.conn.disconnect();
    expect(b.disconnects()).toEqual([expect.objectContaining({ deliberate: true, endCause: 'local' })]);
  });
});

// ── BUG.visible-close-1001-read-as-drop: both eras' 1001 reaches PageHideClose with its code ──

describe('a visible page holds a 1001 close from either era\'s connection (main.ts wiring: pageHideCloseOpts)', () => {
  /** A visible page over vitest's fake timers. */
  const visiblePage = () => new PageHideClose({
    hidden: () => false, now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  });
  const wire = (p: PageHideClose, ev: ConnectionEvent, handled: string[]) =>
    p.ended(() => handled.push(`drop:${ev.closeCode ?? 'none'}`), pageHideCloseOpts(ev));

  it('end of retail / Dark Majesty (ClientConnection through the worker): 1001 waits for pagehide; 1006 does not', () => {
    const a = workerSession();
    a.ws.receive(serverMessage(2));
    a.ws.remoteClose(1001);
    const [ev] = a.disconnects();
    expect(ev).toMatchObject({ deliberate: false, endCause: 'socket_closed', closeCode: 1001 });
    const p = visiblePage();
    const handled: string[] = [];
    wire(p, ev, handled);
    expect(handled).toEqual([]);
    vi.advanceTimersByTime(300);
    p.leaving(); // pagehide
    vi.advanceTimersByTime(10_000);
    expect(handled).toEqual([]);

    const b = workerSession();
    b.ws.receive(serverMessage(2));
    b.ws.remoteClose(1006);
    const q = visiblePage();
    wire(q, b.disconnects()[0], handled);
    expect(handled).toEqual(['drop:1006']);
  });

  it('AC1999 (Connection1999): 1001 waits for pagehide; with none it is the drop when the window ends', () => {
    const a = session1999();
    a.sock.readyState = 3;
    a.sock.onclose?.({ code: 1001 });
    const [ev] = a.disconnects();
    expect(ev).toMatchObject({ deliberate: false, endCause: 'socket_closed', closeCode: 1001 });
    const p = visiblePage();
    const handled: string[] = [];
    wire(p, ev, handled);
    vi.advanceTimersByTime(300);
    p.leaving();
    vi.advanceTimersByTime(10_000);
    expect(handled).toEqual([]);

    const b = session1999();
    b.sock.readyState = 3;
    b.sock.onclose?.({ code: 1001 }); // our bridge shutting down: no pagehide follows
    const q = visiblePage();
    wire(q, b.disconnects()[0], handled);
    vi.advanceTimersByTime(VISIBLE_GOING_AWAY_HOLD_MS - 1);
    expect(handled).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(handled).toEqual(['drop:1001']);
  });
});

// ── BUG.preworld-link-dead-finish: the page's link check before the world, over each era's connection ──

describe('the link check at character select and in chargen (LinkCheck over the real connections)', () => {
  function linkCheckOn(sample: () => ReturnType<NetWorkerClient['getLinkStatus']>) {
    const dead: string[] = [];
    const lc = new LinkCheck({ sample, show: () => {}, dead: (cause) => dead.push(cause) });
    lc.start();
    return { lc, dead };
  }

  it('end of retail / GDLE (ClientConnection via the worker): a server answering our keepalives for 2 min is never ended', () => {
    const s = workerSession();
    const { dead } = linkCheckOn(() => s.client.getLinkStatus(Date.now()));
    // ACE answers the 3 s EchoRequest and sends TimeSync every 20 s; GDLE answers each EchoRequest.
    for (let seq = 2; seq <= 41; seq++) { vi.advanceTimersByTime(3000); s.ws.receive(serverMessage(seq)); }
    expect(dead).toEqual([]);
    expect(s.disconnects()).toHaveLength(0);
  });

  it('end of retail: a hidden page stopped 45 s while its worker heard the server is not ended', () => {
    const s = workerSession();
    const { dead } = linkCheckOn(() => s.client.getLinkStatus(Date.now()));
    s.state.blocked = true;
    for (let seq = 2; seq <= 16; seq++) { vi.advanceTimersByTime(3000); s.ws.receive(serverMessage(seq)); }
    s.unblock();
    vi.advanceTimersByTime(1000);
    expect(dead).toEqual([]);
  });

  it('end of retail: a server gone silent with the socket open is caught at 40 s, long before the worker\'s 140 s drop', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    const { lc, dead } = linkCheckOn(() => s.client.getLinkStatus(Date.now()));
    vi.advanceTimersByTime(39_000);
    expect(dead).toEqual([]);
    vi.advanceTimersByTime(3_000);
    expect(dead).toEqual(['link_dead']);
    expect(lc.running).toBe(false);
    expect(s.disconnects()).toHaveLength(0); // the connection itself had not noticed
    expect(deadSessionCause(s.client)).toBe('link_dead'); // and FINISH would see it dead too
  });

  it('AC1999: the server\'s 5 s keepalive keeps character select alive; its silence is caught at 40 s', () => {
    const s = session1999();
    const { dead } = linkCheckOn(() => s.conn.getLinkStatus(Date.now()));
    const keepalive = buildPacket1999({ sequence: 0, flags: 0x202, recipient: 0, time: 0 });
    for (let i = 0; i < 24; i++) { vi.advanceTimersByTime(5000); s.sock.deliver(keepalive); }
    expect(dead).toEqual([]);
    vi.advanceTimersByTime(41_000);
    expect(dead).toEqual(['link_dead']);
    expect(s.disconnects()).toHaveLength(0); // before Connection1999's own 60 s
  });
});

// ── Telemetry: what the next drop report will say ──

describe('world telemetry carries the drop detail', () => {
  function reporter() {
    const clock = { t: 0 };
    const events: WorldEvent[] = [];
    const r = new WorldReporter({
      endpoint: 'http://x/client-preworld', build: 'abc1234', trace: 'feedc0de12345678', era: () => 'eor', server: () => 'dreamweave',
      now: () => clock.t, send: (_u, b) => { events.push(JSON.parse(b) as WorldEvent); },
    });
    return { r, clock, events };
  }

  it('world_left after a hidden, frozen session: endCause, closeCode, hiddenMs, freezes; the bridge keeps them', () => {
    const { r, clock, events } = reporter();
    r.enteredWorld();
    clock.t = 61_000;
    r.tick(); // the first minute goes out
    clock.t = 100_000;
    r.hidden();
    clock.t = 200_000;
    r.frozen();
    clock.t = 230_000;
    r.pageResumed();
    clock.t = 400_000;
    r.left('disconnected', { endCause: 'socket_closed', closeCode: 1006 });
    const left = events.find(e => e.outcome === 'world_left')!;
    expect(left).toMatchObject({ exit: 'disconnected', endCause: 'socket_closed', closeCode: 1006, hiddenMs: 300_000, freezes: 1, frozenMs: 30_000 });
    expect(sanitizeClientWorld(left)).toMatchObject({ endCause: 'socket_closed', closeCode: 1006, hiddenMs: 300_000, freezes: 1, frozenMs: 30_000 });
  });

  it('a visible page reads hiddenMs null; the page\'s own 40 s verdict is link_dead; junk is dropped', () => {
    const { r, clock, events } = reporter();
    r.enteredWorld();
    clock.t = 61_000;
    r.tick();
    r.hidden();
    r.visible();
    clock.t = 90_000;
    r.left('disconnected', { endCause: 'link_dead' });
    const left = events.find(e => e.outcome === 'world_left')!;
    expect(left).toMatchObject({ endCause: 'link_dead', closeCode: null, hiddenMs: null, freezes: 0 });
    expect(sanitizeClientWorld({ ...left, endCause: 'because reasons', closeCode: 99, hiddenMs: -1 }))
      .toMatchObject({ endCause: null, closeCode: null, hiddenMs: null });
    // An older page that sends none of them: the fields stay absent.
    const { endCause: _e, closeCode: _c, hiddenMs: _h, freezes: _f, frozenMs: _z, ...old } = left as unknown as Record<string, unknown>;
    expect(sanitizeClientWorld(old)).not.toHaveProperty('endCause');
    expect(sanitizeClientWorld(old)).not.toHaveProperty('hiddenMs');
  });

  it('a drop inside the first minute puts endCause / closeCode on first_minute; a logout carries none', () => {
    const a = reporter();
    a.r.enteredWorld();
    a.clock.t = 10_000;
    a.r.left('disconnected', { endCause: 'server_disconnect' });
    expect(a.events[0]).toMatchObject({ outcome: 'first_minute', exit: 'disconnected', endCause: 'server_disconnect', closeCode: null });
    expect(sanitizeClientWorld(a.events[0])).toMatchObject({ endCause: 'server_disconnect' });
    // Our own stopped thread: the page keeps the cause and the bridge lets it through.
    const c = reporter();
    c.r.enteredWorld();
    c.clock.t = 10_000;
    c.r.left('disconnected', { endCause: 'client_suspended' });
    expect(c.events[0]).toMatchObject({ outcome: 'first_minute', endCause: 'client_suspended' });
    expect(sanitizeClientWorld(c.events[0])).toMatchObject({ endCause: 'client_suspended' });
    const b = reporter();
    b.r.enteredWorld();
    b.clock.t = 10_000;
    b.r.left('logout');
    expect(b.events[0]).not.toHaveProperty('endCause');
  });
});

describe('the bridge logs the browser socket\'s close code', () => {
  it('session_close peerCloseCode: 1005 for the page\'s own close(), 1006 for a dropped connection', async () => {
    vi.useRealTimers();
    const udp = dgram.createSocket('udp4');
    await new Promise<void>(r => udp.bind(0, '127.0.0.1', () => r()));
    const udpPort = (udp.address() as { port: number }).port;
    const logs: Array<[string, Record<string, unknown>]> = [];
    const config = resolveBridgeConfig(['0', '127.0.0.1', String(udpPort)], { BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none' });
    config.wsPort = 0;
    const bridge = createBridgeServer(config, { log: (_level, event, fields) => { logs.push([event, fields ?? {}]); } });
    const port = await bridge.listen();
    const until = async (f: () => boolean) => {
      const end = Date.now() + 3000;
      while (!f()) { if (Date.now() > end) throw new Error('timeout'); await new Promise(r => setTimeout(r, 10)); }
    };
    const closes = () => logs.filter(l => l[0] === 'session_close').map(l => l[1]);
    try {
      const ws = new NodeWebSocket(`ws://127.0.0.1:${port}/`);
      await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
      ws.close();
      await until(() => closes().length === 1);
      expect(closes()[0]).toMatchObject({ reason: 'ws_close', peerCloseCode: 1005 });
      const ws2 = new NodeWebSocket(`ws://127.0.0.1:${port}/`);
      await new Promise<void>((res, rej) => { ws2.once('open', () => res()); ws2.once('error', rej); });
      ws2.terminate();
      await until(() => closes().length === 2);
      expect(closes()[1]).toMatchObject({ reason: 'ws_close', peerCloseCode: 1006 });
    } finally {
      await bridge.shutdown();
      udp.close();
    }
  });
});

describe('session_close says how long the page and the server had been quiet', () => {
  // 2026-10-21 17:29Z: a drain's hard cut closed a session whose page never came back. Protocol
  // pongs come from the browser even while the page's JavaScript is frozen, so only the page's own
  // messages (binary or text) and the server's datagrams tell a frozen tab from a live one.
  it('browserQuietMs / serverQuietMs on a shutdown close; omitted when nothing was ever heard', async () => {
    vi.useRealTimers();
    const server = dgram.createSocket('udp4');
    await new Promise<void>(r => server.bind(0, '127.0.0.1', () => r()));
    const udpPort = (server.address() as { port: number }).port;
    // A game server that answers every datagram with one of its own.
    server.on('message', (_msg, rinfo) => { server.send(Buffer.alloc(24), rinfo.port, rinfo.address); });
    const clock = { t: 1_000_000 };
    const logs: Array<[string, Record<string, unknown>]> = [];
    const config = resolveBridgeConfig(['0', '127.0.0.1', String(udpPort)], { BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none' });
    config.wsPort = 0;
    const bridge = createBridgeServer(config, { now: () => clock.t, log: (_level, event, fields) => { logs.push([event, fields ?? {}]); } });
    const port = await bridge.listen();
    const until = async (f: () => boolean) => {
      const end = Date.now() + 3000;
      while (!f()) { if (Date.now() > end) throw new Error('timeout'); await new Promise(r => setTimeout(r, 10)); }
    };
    const open = async () => {
      const ws = new NodeWebSocket(`ws://127.0.0.1:${port}/`);
      await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
      return ws;
    };
    const opened = () => logs.filter(l => l[0] === 'session_open').map(l => l[1].session as number);
    try {
      // A socket the page never wrote to.
      const silent = await open();
      await until(() => opened().length === 1);
      // A page that played (a game datagram both ways), then sent a text control frame.
      const played = await open();
      await until(() => opened().length === 2);
      const binaryIn: Buffer[] = [];
      const textIn: string[] = [];
      played.on('message', (d: Buffer, isBinary: boolean) => { if (isBinary) binaryIn.push(d); else textIn.push(d.toString('utf8')); });
      played.send(Buffer.alloc(20));
      await until(() => binaryIn.length === 1); // the server's answer came back at t0
      clock.t += 4_000;
      played.send('relayTicket'); // a text frame counts: the page's own code sent it
      await until(() => textIn.length === 1);
      clock.t += 60_000; // the page then went quiet (frozen), and so did the server
      await bridge.shutdown();
      const closes = logs.filter(l => l[0] === 'session_close').map(l => l[1]);
      const silentClose = closes.find(c => c.session === opened()[0])!;
      const playedClose = closes.find(c => c.session === opened()[1])!;
      expect(silentClose).toMatchObject({ reason: 'shutdown' });
      expect(silentClose).not.toHaveProperty('browserQuietMs');
      expect(silentClose).not.toHaveProperty('serverQuietMs');
      expect(playedClose).toMatchObject({ reason: 'shutdown', browserQuietMs: 60_000, serverQuietMs: 64_000, durationMs: 64_000 });
      silent.terminate();
      played.terminate();
    } finally {
      server.close();
    }
  });
});

// ── BUG.linkcheck-verdict-after-freeze ──
//
// Production 2026-11-25 (The Tower, end of retail, trace ccfa9efc0203d258): logout to character
// select, then 45 s later a `dropped` link_dead whose own diagnostics show the worker stopped twice
// inside the 40.7 s silence (txRecent: the 3 s keepalive went out at -47.9 / -44.8 / -41.8 s, then
// nothing until -21.4 s, then -18.2 / -14.8 s, then nothing until 3 ms before the verdict;
// tickGapMaxMs 18669), the verdict 4 ms after it woke, and the bridge had forwarded 29 more packets
// (every ACE ack / echo reply of that window; serverQuietMs 390) than the page had counted.
describe('BUG.linkcheck-verdict-after-freeze: the 40 s counts the time the receiving thread ran', () => {
  function linkCheckOn(sample: () => ReturnType<NetWorkerClient['getLinkStatus']>) {
    const dead: string[] = [];
    const lc = new LinkCheck({ sample, show: () => {}, dead: (cause) => dead.push(cause) });
    lc.start();
    return { lc, dead };
  }
  /** The thread (and the page with it) does not run for `ms`: no timer fires, no packet is handled. */
  const freeze = (ms: number) => vi.setSystemTime(Date.now() + ms);

  /** The production shape: heard, 1 s running, a 18.7 s stop, 6.5 s running, a 14.7 s stop, then the worker's first tick. */
  function productionFreezes() {
    vi.advanceTimersByTime(1000);
    freeze(18_669);
    vi.advanceTimersByTime(6_500);
    freeze(14_700);
    vi.advanceTimersByTime(300); // the worker's first tick and snapshot after waking, then the page's link tick
  }

  it('end of retail at character select: the production freezes do not end a live session; its queued packets then arrive', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    const { lc, dead } = linkCheckOn(() => s.client.getLinkStatus(Date.now()));
    productionFreezes();
    const sample = s.client.getLinkStatus(Date.now());
    expect(sample.secondsSinceLastPacket).toBeGreaterThan(40); // the old verdict: 40 s of wall clock
    expect(linkSampleIsDead({ ...sample, frozenMs: 0 })).toBe(true);
    expect(sample.frozenMs!).toBeGreaterThanOrEqual(18_669 + 14_700);
    expect(linkSampleIsDead(sample)).toBe(false);
    expect(deadSessionCause(s.client)).toBeNull(); // a send (Enter, FINISH) goes too
    expect(dead).toEqual([]);
    expect(lc.running).toBe(true);
    expect(s.client.getDiagnostics().rxFrozenMs!).toBeGreaterThanOrEqual(18_669 + 14_700);
    // The packets the bridge had forwarded reach the worker; the session talks on.
    for (let seq = 3; seq <= 31; seq++) s.ws.receive(serverMessage(seq));
    for (let seq = 32; seq <= 72; seq++) { vi.advanceTimersByTime(3000); s.ws.receive(serverMessage(seq)); }
    vi.advanceTimersByTime(300); // the worker's next snapshot
    expect(dead).toEqual([]);
    expect(s.client.getLinkStatus(Date.now()).frozenMs).toBe(0);
    expect(s.disconnects()).toHaveLength(0);
  });

  it('the same freezes with the server really gone: link_dead once the thread has run 40 s of the silence', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    const { dead } = linkCheckOn(() => s.client.getLinkStatus(Date.now()));
    productionFreezes(); // ~7.8 s of it running
    vi.advanceTimersByTime(31_000);
    expect(dead).toEqual([]);
    vi.advanceTimersByTime(3_000);
    expect(dead).toEqual(['link_dead']);
  });

  it('a machine that keeps freezing in pieces under 40 s, with the server gone, still ends by twice DISCONNECT_TIME (client_suspended)', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    const heardAt = Date.now();
    const { dead } = linkCheckOn(() => s.client.getLinkStatus(Date.now()));
    while (dead.length === 0 && Date.now() - heardAt < 200_000) { freeze(10_000); vi.advanceTimersByTime(1_000); }
    expect(dead).toEqual(['client_suspended']);
    const at = Date.now() - heardAt;
    expect(at).toBeGreaterThan(LINK_DEAD_SILENCE_CAP_S * 1000);
    expect(at).toBeLessThanOrEqual(LINK_DEAD_SILENCE_CAP_S * 1000 + 11_000 + SNAPSHOT_EXTRAPOLATION_MAX_MS);
  });

  it('a running thread is judged as retail: a short stop BEFORE the last receive discounts nothing', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    const { dead } = linkCheckOn(() => s.client.getLinkStatus(Date.now()));
    vi.advanceTimersByTime(1000);
    freeze(20_000);
    s.ws.receive(serverMessage(3)); // handed over on waking, before the worker's first tick
    vi.advanceTimersByTime(300);
    expect(s.client.getLinkStatus(Date.now()).frozenMs).toBe(0);
    vi.advanceTimersByTime(39_000);
    expect(dead).toEqual([]);
    vi.advanceTimersByTime(2_500);
    expect(dead).toEqual(['link_dead']);
  });

  it('a stop longer than DISCONNECT_TIME is not discounted: a 60 s sleep still reads client_suspended at once', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    const { dead } = linkCheckOn(() => s.client.getLinkStatus(Date.now()));
    vi.advanceTimersByTime(1000);
    freeze(60_000);
    vi.advanceTimersByTime(300);
    expect(s.client.getLinkStatus(Date.now()).frozenMs).toBe(0);
    expect(dead).toEqual(['client_suspended']);
  });

  it('AC1999 at character select: the production freezes do not end a live session', () => {
    const s = session1999();
    const keepalive = buildPacket1999({ sequence: 0, flags: 0x202, recipient: 0, time: 0 });
    s.sock.deliver(keepalive);
    const { dead } = linkCheckOn(() => s.conn.getLinkStatus(Date.now()));
    productionFreezes();
    expect(s.conn.getLinkStatus(Date.now()).secondsSinceLastPacket).toBeGreaterThan(40);
    expect(dead).toEqual([]);
    s.sock.deliver(keepalive);
    for (let i = 0; i < 12; i++) { vi.advanceTimersByTime(5000); s.sock.deliver(keepalive); }
    expect(dead).toEqual([]);
    expect(s.disconnects()).toHaveLength(0);
    // Its silence is still caught at 40 s on a running thread.
    vi.advanceTimersByTime(41_000);
    expect(dead).toEqual(['link_dead']);
  });

  it('ThreadStallClock.frozenSinceReceive: sums stops of FROZEN_GAP_MIN_MS..THREAD_STALL_MIN_MS after the last receive', () => {
    const c = new ThreadStallClock();
    c.reset(1000);
    c.received(1000);
    c.tick(1100);
    c.tick(1100 + FROZEN_GAP_MIN_MS); // exactly the minimum: timers, not a stop
    expect(c.frozenSinceReceive(1100 + FROZEN_GAP_MIN_MS)).toBe(0);
    let t = 1100 + FROZEN_GAP_MIN_MS;
    c.tick(t += 18_000);
    expect(c.frozenSinceReceive(t)).toBe(18_000);
    expect(c.frozenSinceReceive(t + 12_000)).toBe(30_000); // one still in progress counts
    c.tick(t += 12_000);
    c.tick(t += 50_000); // longer than THREAD_STALL_MIN_MS: `stall`, not this
    expect(c.frozenSinceReceive(t)).toBe(30_000);
    expect(c.frozenSinceReceive(t + 50_000)).toBe(30_000);
    c.received(t);
    expect(c.frozenSinceReceive(t)).toBe(0);
    // A receive handed over before the first tick after a stop: that stop was before it.
    c.received(t + 20_000);
    c.tick(t + 20_100);
    expect(c.frozenSinceReceive(t + 20_100)).toBe(0);
    c.reset();
    expect(c.frozenSinceReceive(10_000_000)).toBe(0);
  });

  it('linkSampleIsDead / linkDeadCause on the production numbers', () => {
    // rxAgoMs 40734 + the page's 2 s snapshot age; the worker stopped >= 18669 + 11750 of it.
    const prod = { connected: true, secondsSinceLastPacket: 42.7, stall: null, frozenMs: 30_419 };
    expect(linkSampleIsDead(prod)).toBe(false);
    expect(linkSampleIsDead({ ...prod, frozenMs: 0 })).toBe(true);
    expect(linkDeadCause({ ...prod, frozenMs: 0 })).toBe('link_dead');
    // Ran more than 40 s of the silence: the server's.
    expect(linkSampleIsDead({ ...prod, secondsSinceLastPacket: 71 })).toBe(true);
    expect(linkDeadCause({ ...prod, secondsSinceLastPacket: 71 })).toBe('link_dead');
    // Past the cap whatever the stops: ours when the thread ran under 40 s of it.
    expect(linkSampleIsDead({ ...prod, secondsSinceLastPacket: 80.1, frozenMs: 70_000 })).toBe(true);
    expect(linkDeadCause({ ...prod, secondsSinceLastPacket: 80.1, frozenMs: 70_000 })).toBe('client_suspended');
    expect(linkSampleIsDead({ ...prod, secondsSinceLastPacket: 80, frozenMs: 70_000 })).toBe(false);
    // Not connected is dead as before.
    expect(linkSampleIsDead({ connected: false, secondsSinceLastPacket: 0 })).toBe(true);
  });
});

// ── BUG.sleep-close-before-linkcheck: a socket close handed over on waking is the sleep's ──

describe('BUG.sleep-close-before-linkcheck: closeFollowsOwnStall / socketEndCause', () => {
  const L = THREAD_STALL_MIN_MS;
  it('a stop longer than 40 s that ended within 40 s of the close (or is still in progress) is our own', () => {
    expect(closeFollowsOwnStall({ agoMs: 0, lengthMs: 1_008_000 })).toBe(true); // no tick yet since waking
    expect(closeFollowsOwnStall({ agoMs: L, lengthMs: L + 1 })).toBe(true); // both edges, as the silence checks
    expect(closeFollowsOwnStall({ agoMs: 5_000, lengthMs: 60_000, answered: false })).toBe(true);
  });
  it('a short stop, one that ended long before the close, or a server that answered after it is not', () => {
    expect(closeFollowsOwnStall({ agoMs: 0, lengthMs: L })).toBe(false); // exactly DISCONNECT_TIME: not longer
    expect(closeFollowsOwnStall({ agoMs: L + 1, lengthMs: 600_000 })).toBe(false);
    expect(closeFollowsOwnStall({ agoMs: 1_000, lengthMs: 600_000, answered: true })).toBe(false);
    expect(closeFollowsOwnStall(null)).toBe(false);
    expect(closeFollowsOwnStall(undefined)).toBe(false);
  });
  it('socketEndCause: only a socket close is relabelled; our own close stays local; other causes as found', () => {
    const slept = { agoMs: 0, lengthMs: 600_000 };
    expect(socketEndCause(false, 'socket_closed', slept)).toBe('client_suspended');
    expect(socketEndCause(false, 'socket_closed', null)).toBe('socket_closed');
    expect(socketEndCause(true, 'socket_closed', slept)).toBe('local');
    for (const c of ['server_disconnect', 'server_net_error', 'server_silent'] as const) expect(socketEndCause(false, c, slept)).toBe(c);
  });
});

describe('BUG.sleep-close-before-linkcheck: end of retail / Dark Majesty (ClientConnection through the worker)', () => {
  const SLEEP_MS = 1_008_000; // trace d24442605f79ecb4: 1006 at the bridge, reported ~17 min later

  it('the production case: asleep 17 min, the 1006 handed over before the first tick reads client_suspended with its code', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    vi.advanceTimersByTime(1000);
    vi.setSystemTime(Date.now() + SLEEP_MS); // asleep: no timer ran
    s.ws.remoteClose(1006);
    const [ev] = s.disconnects();
    expect(ev).toMatchObject({ everOpened: true, deliberate: false, endCause: 'client_suspended', closeCode: 1006 });
    // The page handles it as the socket's own close (PageHideClose's hold) and as a sleep drop (held while hidden).
    expect(pageHideCloseOpts(ev)).toEqual({ socketDrop: true, closeCode: 1006 });
    expect(sleepDrop(ev.endCause)).toBe(true);
    // The telemetry carries the stop: its length and that it had not ended (no tick yet).
    const net = s.client.getDiagnostics();
    expect(net.stallMs).toBeGreaterThanOrEqual(SLEEP_MS);
    expect(net.stallAgoMs).toBe(0);
    expect(boundNetDiagnostics(net)).toMatchObject({ stallMs: net.stallMs, stallAgoMs: 0 });
    expect(sanitizeNetDiag(net)).toMatchObject({ stallMs: net.stallMs, stallAgoMs: 0 });
    // A send that finds it gone says the same (LinkCheck.deadSessionCause, the stop kept from the end).
    expect(deadSessionCause(s.client)).toBe('client_suspended');
  });

  it('woken, queued server packets processed first, then the close inside 40 s: still the sleep', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    vi.advanceTimersByTime(1000);
    vi.setSystemTime(Date.now() + SLEEP_MS);
    vi.advanceTimersByTime(100); // the first tick after waking
    s.ws.receive(serverMessage(3)); // sent before the network went, handed over on waking
    vi.advanceTimersByTime(30_000);
    s.ws.remoteClose(1006);
    expect(s.disconnects()).toEqual([expect.objectContaining({ endCause: 'client_suspended', closeCode: 1006 })]);
  });

  it('inverse: a plain network blip on a running page stays socket_closed (a background window resumes while hidden)', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    // A hidden window's worker ticking slowly (5 s gaps), well under DISCONNECT_TIME.
    for (let i = 0; i < 20; i++) { vi.setSystemTime(Date.now() + 5_000); vi.advanceTimersByTime(100); }
    s.ws.remoteClose(1006);
    const [ev] = s.disconnects();
    expect(ev).toMatchObject({ deliberate: false, endCause: 'socket_closed', closeCode: 1006 });
    expect(sleepDrop(ev.endCause)).toBe(false);
    expect(s.client.getDiagnostics()).toMatchObject({ stallMs: 0, stallAgoMs: null });
    expect(deadSessionCause(s.client)).toBe('link_dead');
  });

  it('threshold edges through the connection: a 30 s stop, or a close 41 s after waking, stays socket_closed', () => {
    const a = workerSession();
    a.ws.receive(serverMessage(2));
    vi.advanceTimersByTime(1000);
    vi.setSystemTime(Date.now() + 30_000);
    a.ws.remoteClose(1006);
    expect(a.disconnects()).toEqual([expect.objectContaining({ endCause: 'socket_closed' })]);

    const b = workerSession();
    b.ws.receive(serverMessage(2));
    vi.advanceTimersByTime(1000);
    vi.setSystemTime(Date.now() + 60_000);
    vi.advanceTimersByTime(100);
    vi.advanceTimersByTime(THREAD_STALL_MIN_MS + 1000); // running again past DISCONNECT_TIME
    b.ws.remoteClose(1006);
    expect(b.disconnects()).toEqual([expect.objectContaining({ endCause: 'socket_closed' })]);
  });

  it('a server that answered us after waking: a close soon after is a network drop, not the sleep', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    vi.advanceTimersByTime(1000);
    vi.setSystemTime(Date.now() + SLEEP_MS);
    vi.advanceTimersByTime(100);
    s.ws.receive(serverAckOnly(3, s.ws.lastSentSeq())); // acks the keepalive we sent on waking
    vi.advanceTimersByTime(5_000);
    s.ws.remoteClose(1006);
    expect(s.disconnects()).toEqual([expect.objectContaining({ endCause: 'socket_closed' })]);
  });

  it('our own disconnect() after a sleep stays local', () => {
    const s = workerSession();
    s.ws.receive(serverMessage(2));
    vi.setSystemTime(Date.now() + SLEEP_MS);
    s.client.disconnect();
    vi.advanceTimersByTime(10);
    expect(s.disconnects()).toEqual([expect.objectContaining({ deliberate: true, endCause: 'local' })]);
    expect(s.disconnects()[0]).not.toHaveProperty('closeCode');
  });
});

describe('BUG.sleep-close-before-linkcheck: AC1999 (Connection1999)', () => {
  it('asleep 17 min, then the 1006: client_suspended with its code, the stop in the diagnostics', () => {
    const s = session1999();
    vi.advanceTimersByTime(500);
    vi.setSystemTime(Date.now() + 1_008_000);
    s.sock.readyState = 3;
    s.sock.onclose?.({ code: 1006 });
    const [ev] = s.disconnects();
    expect(ev).toMatchObject({ deliberate: false, endCause: 'client_suspended', closeCode: 1006 });
    expect(pageHideCloseOpts(ev)).toEqual({ socketDrop: true, closeCode: 1006 });
    expect(s.conn.getDiagnostics()).toMatchObject({ stallAgoMs: 0 });
    expect(s.conn.getDiagnostics().stallMs).toBeGreaterThanOrEqual(1_008_000);
    expect(deadSessionCause(s.conn)).toBe('client_suspended');
  });

  it('inverse: a close on a running page stays socket_closed; its own silence close is not given a close code', () => {
    const a = session1999();
    vi.advanceTimersByTime(5_000);
    a.sock.readyState = 3;
    a.sock.onclose?.({ code: 1006 });
    expect(a.disconnects()).toEqual([expect.objectContaining({ endCause: 'socket_closed', closeCode: 1006 })]);
    expect(deadSessionCause(a.conn)).toBe('link_dead');

    const b = session1999();
    vi.advanceTimersByTime(500);
    vi.setSystemTime(Date.now() + 70_000);
    vi.advanceTimersByTime(1_100); // the silence check ends it as client_suspended (NET.client-suspended-endcause)
    const [ev] = b.disconnects();
    expect(ev).toMatchObject({ endCause: 'client_suspended' });
    expect(ev).not.toHaveProperty('closeCode'); // our own close of the socket: no socket hold on the page
    expect(pageHideCloseOpts(ev).socketDrop).toBe(false);
  });
});

describe('BUG.sleep-close-before-linkcheck: the sleep-labelled close holds its resume while hidden; a blip does not', () => {
  class Doc {
    visibilityState: 'visible' | 'hidden' = 'hidden';
    private ls = new Set<() => void>();
    addEventListener(_t: 'visibilitychange', fn: () => void): void { this.ls.add(fn); }
    removeEventListener(_t: 'visibilitychange', fn: () => void): void { this.ls.delete(fn); }
    set(v: 'visible' | 'hidden'): void { this.visibilityState = v; for (const l of [...this.ls]) l(); }
  }
  /** main.ts onSessionEnded → scheduleResume, minus the UI, for one connection event. */
  function resumeFor(ev: ConnectionEvent, kind: 'world' | 'charselect') {
    const life = new SessionLifecycle();
    life.noteEnterWorldRequested(0x50000001);
    if (kind === 'world') life.noteWorldEntered(Date.now());
    else { life.noteLoggedOut(); life.beginCharSelectResume('1'); }
    const doc = new Doc();
    const connects: number[] = [];
    const runner = new ResumeRunner({
      lifecycle: life, connect: () => connects.push(Date.now()),
      online: { isOffline: () => false, onOnline: () => () => {} },
      visibility: documentVisibilitySource(doc), onHold: () => {}, now: () => Date.now(),
    });
    life.noteDisconnected();
    const delay = life.nextResumeDelay({ afterSleep: sleepDrop(ev.endCause), now: Date.now() });
    expect(delay).not.toBeNull();
    runner.schedule(delay!);
    return { doc, connects };
  }

  it.each(['world', 'charselect'] as const)('%s: a close after a 17 min sleep waits for the tab; a blip on a running page resumes hidden', (kind) => {
    const slept = workerSession();
    slept.ws.receive(serverMessage(2));
    vi.setSystemTime(Date.now() + 1_008_000);
    slept.ws.remoteClose(1006);
    const held = resumeFor(slept.disconnects()[0], kind);
    vi.advanceTimersByTime(RESUME_DELAYS_MS[0] + 60_000);
    expect(held.connects).toHaveLength(0);
    held.doc.set('visible');
    expect(held.connects).toHaveLength(1);

    const blip = workerSession();
    blip.ws.receive(serverMessage(2));
    vi.advanceTimersByTime(2_000);
    blip.ws.remoteClose(1006);
    const go = resumeFor(blip.disconnects()[0], kind);
    vi.advanceTimersByTime(RESUME_DELAYS_MS[0]);
    expect(go.connects).toHaveLength(1);
  });
});
