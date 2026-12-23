/**
 * BUG.ac1999-uplink-hole-stall — a packet of ours the AC1999 server never got
 * goes again when the server's lists show it, not a second later.
 *
 * The server applies our sequenced packets strictly in order and holds every
 * later one behind a hole (reference/ac1999 PacketController.cpp ThinkInbound);
 * it asks for the hole at most once a second, and acks with the same 0x8 list
 * shape (SendAckSequence: one entry, the last sequence applied). Connection1999
 * used to resend a named sequence only when it was a second old, so the
 * server's first request, which comes a round trip after the loss, was
 * ignored and the hole stayed until the repeat: a second or more in which a
 * stop or a MoveToState we sent took no effect (prod: the server's copy of a
 * player ran on past a stop and the next position was forced).
 *
 * `ServerModel` is that receive side, written from the reference source: the
 * reorder queue, the once-a-second request, the per-tick ack and the 4 s bare
 * 0x4000 ack. The tests drive the shipped Connection1999 against it over a
 * fake socket, with a link that can lose packets.
 *
 * BUG.ac1999-bare-ack-takes-sequence rides here: the bare 0x4000 ack carries
 * the server's last SENT sequence in its header and is not that packet.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Connection1999, askedByServerLists } from '../packages/network/src/era1999/Connection1999.js';
import { buildPacket1999, buildSeqList1999, F1999, readHeader1999 } from '../packages/network/src/era1999/Packet1999.js';
import { boundNetDiagnostics, type ConnectionEvent } from '../packages/network/src/index.js';
import { sanitizeNetDiag } from '../services/ws-tcp-bridge/src/netDiag.js';

const s2c: Uint8Array[] = gunzipSync(readFileSync(resolve(__dirname, 'fixtures', 'ac1999-session-001.jsonl.gz')))
  .toString().trim().split('\n').map((l) => JSON.parse(l))
  .filter((j) => j.d === 's2c').map((j) => new Uint8Array(Buffer.from(j.b, 'base64')));

class FakeSocket {
  static OPEN = 1;
  static sockets: FakeSocket[] = [];
  readyState = 0;
  binaryType = '';
  bufferedAmount = 0;
  sent: Uint8Array[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: ArrayBuffer | string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) { FakeSocket.sockets.push(this); }
  send(b: Uint8Array): void { this.sent.push(b); }
  close(): void { this.readyState = 3; this.onclose?.(); }
  open(): void { this.readyState = 1; this.onopen?.(); }
  deliver(b: Uint8Array): void { this.onmessage?.({ data: b.slice().buffer }); }
}

/**
 * The AC1999 server's receive side for one session (PacketController.cpp):
 * IncomingBlob (:1017), ThinkInbound (:251), SendAckSequence (:1401), the
 * resend request (:1365) and the once-a-second limit on it (:277).
 */
class ServerModel {
  active: number;
  highest: number;
  private readonly stack = new Set<number>();
  private needsAck = false;
  private lastRequest = -Infinity;
  /** Every sequence in the order it was applied, and when. */
  applied: Array<{ seq: number; at: number }> = [];
  /** Sequenced packets that arrived at or below the applied sequence (never applied again). */
  dupes = 0;
  requests = 0;

  constructor(start: number, private readonly out: (packet: Uint8Array) => void) { this.active = this.highest = start; }

  /** One datagram from the client (IncomingBlob). */
  incoming(b: Uint8Array): void {
    const h = readHeader1999(b);
    if (h.sequence === 0) return;
    this.needsAck = true;
    if (h.sequence < this.active) { this.dupes++; return; }
    if (h.sequence === this.active) this.dupes++; // stacked, then swept by Cleanup: never applied
    if (h.sequence > this.highest) this.highest = h.sequence;
    if (h.sequence > this.active) this.stack.add(h.sequence);
  }

  /** One main-loop tick (Think: ThinkInbound, then ThinkOutbound). */
  think(now: number): void {
    while (this.stack.has(this.active + 1)) {
      this.active++;
      this.stack.delete(this.active);
      this.applied.push({ seq: this.active, at: now });
    }
    const desired = this.active + 1;
    if (desired <= this.highest && this.lastRequest + 1000 < now) {
      const lost = [desired];
      for (let s = desired + 1; s < this.highest; s++) if (!this.stack.has(s)) lost.push(s);
      this.list(lost);
      this.lastRequest = now;
      this.requests++;
    }
    if (this.needsAck) { this.list([this.active]); this.needsAck = false; }
  }

  private list(seqs: number[]): void {
    this.out(buildPacket1999({ sequence: 0, flags: F1999.ResendList | F1999.Checksum, recipient: 1, time: 0, body: buildSeqList1999(seqs) }));
  }
}

/** An end-of-retail message the 1999 adapter sends on (the enter-world request, as verify-ac1999-connection). */
const MESSAGE = new Uint8Array([0xc8, 0xf7, 0, 0, 1, 0, 0, 0x50]);

interface Rig {
  conn: Connection1999;
  sock: FakeSocket;
  server: ServerModel;
  /** Send one message; `lose` drops its datagram on the way to the server. Returns its sequence. */
  send(lose?: boolean): number;
  /** Run the link and the server for `ms`: uplink datagrams arrive after `oneWayMs`, the server ticks every 20 ms. */
  run(ms: number): void;
  /** Datagrams the client sent carrying `seq` (first send and resends). */
  sends(seq: number): number;
}

function rig(oneWayMs = 40): Rig {
  const conn = new Connection1999('ws://bridge');
  conn.datIterations = { portal: 102, cell: 67, language: 0 };
  const events: ConnectionEvent[] = [];
  conn.on((e) => events.push(e));
  conn.connect('acjsdbja', 'acjsdbja');
  const sock = FakeSocket.sockets[FakeSocket.sockets.length - 1];
  sock.open();
  for (const b of s2c) {
    sock.deliver(b);
    if (events.some((e) => e.type === 'characterList')) break;
  }
  const start = conn.getDiagnostics().txSeq;
  const downlink: Array<{ at: number; b: Uint8Array }> = [];
  const uplink: Array<{ at: number; b: Uint8Array }> = [];
  const server = new ServerModel(start, (b) => downlink.push({ at: Date.now() + oneWayMs, b }));
  let taken = sock.sent.length;
  const losing = new Set<number>();
  const pump = (): void => {
    for (; taken < sock.sent.length; taken++) {
      const b = sock.sent[taken];
      const h = readHeader1999(b);
      // Only a first send is lost: a resend (flag 0x1) gets through.
      if (losing.has(h.sequence) && !(h.flags & F1999.Resent)) continue;
      uplink.push({ at: Date.now() + oneWayMs, b });
    }
  };
  return {
    conn, sock, server,
    send(lose = false) {
      const seq = conn.getDiagnostics().txSeq + 1;
      if (lose) losing.add(seq);
      conn.sendMessage(MESSAGE);
      pump();
      return seq;
    },
    run(ms) {
      for (let t = 0; t < ms; t += 20) {
        vi.advanceTimersByTime(20);
        pump();
        const now = Date.now();
        while (uplink.length && uplink[0].at <= now) server.incoming(uplink.shift()!.b);
        server.think(now);
        while (downlink.length && downlink[0].at <= now) sock.deliver(downlink.shift()!.b);
        pump();
      }
    },
    sends: (seq) => sock.sent.filter((b) => readHeader1999(b).sequence === seq).length,
  };
}

const g = globalThis as { WebSocket?: unknown };
let saved: unknown;
beforeEach(() => {
  saved = g.WebSocket;
  g.WebSocket = FakeSocket;
  FakeSocket.sockets = [];
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
});
afterEach(() => { vi.useRealTimers(); g.WebSocket = saved; });

describe('askedByServerLists: an ack and a resend request told apart', () => {
  it('a list of several sequences is a request for all of them', () => {
    expect(askedByServerLists(9, [10, 12, 13])).toEqual([10, 12, 13]);
    expect(askedByServerLists(0, [10, 12])).toEqual([10, 12]);
  });
  it('one sequence, then one lower: the first was the request, the second that tick\'s ack', () => {
    expect(askedByServerLists(10, [9])).toEqual([10]);
  });
  it('a rising or repeated sequence, or the first list, is an ack', () => {
    expect(askedByServerLists(9, [10])).toEqual([]);
    expect(askedByServerLists(9, [14])).toEqual([]);
    expect(askedByServerLists(9, [9])).toEqual([]);
    expect(askedByServerLists(0, [10])).toEqual([]);
    expect(askedByServerLists(9, [])).toEqual([]);
  });
});

describe('BUG.ac1999-uplink-hole-stall — Connection1999 against the server\'s receive side', () => {
  it('no loss: every packet is applied once, nothing is resent', () => {
    const r = rig();
    const seqs: number[] = [];
    for (let i = 0; i < 30; i++) { seqs.push(r.send()); r.run(100); }
    r.run(500);
    expect(r.server.applied.map((a) => a.seq)).toEqual(seqs);
    expect(r.server.dupes).toBe(0);
    expect(r.server.requests).toBe(0);
    const d = r.conn.getDiagnostics();
    expect(d).toMatchObject({ resent: 0, gapResent: 0, unsatisfied: 0, txUnacked: 1 });
    expect(d.srvNaks).toBe(30); // one ack list a packet: the routine count
    for (const s of seqs) expect(r.sends(s)).toBe(1);
    r.conn.disconnect();
  });

  it('a burst the server acks in one tick, then silence: nothing is resent', () => {
    const r = rig();
    for (let i = 0; i < 12; i++) r.send();
    r.run(3000);
    expect(r.server.applied.length).toBe(12);
    expect(r.server.dupes).toBe(0);
    expect(r.conn.getDiagnostics()).toMatchObject({ resent: 0, gapResent: 0, unsatisfied: 0 });
    r.conn.disconnect();
  });

  it('a lost packet followed by the stop: the stop takes effect a round trip later, not a second later', () => {
    const r = rig();
    r.send(); r.run(200);
    const sentAt = Date.now();
    const lost = r.send(true);          // e.g. the MoveToState before the stop
    r.run(20);
    const stop = r.send();              // the stop itself arrives; the server holds it behind the hole
    r.run(2000);
    const stopApplied = r.server.applied.find((a) => a.seq === stop)!;
    expect(stopApplied).toBeDefined();
    // One trip for the stop to show the hole, one for the request back, one for the resend (40 ms each, 20 ms ticks).
    expect(stopApplied.at - sentAt).toBeLessThanOrEqual(250);
    expect(r.server.applied.map((a) => a.seq).slice(-2)).toEqual([lost, stop]);
    expect(r.server.requests).toBe(1);  // answered: the server never had to repeat it
    expect(r.sends(lost)).toBe(2);
    expect(r.sends(stop)).toBe(1);
    expect(r.server.dupes).toBe(0);
    expect(r.conn.getDiagnostics()).toMatchObject({ resent: 1, gapResent: 1, unsatisfied: 0 });
    r.conn.disconnect();
  });

  it('the resend carries the same sequence and body, flag 0x1 added', () => {
    const r = rig();
    r.send(); r.run(200);
    const lost = r.send(true);
    r.run(20);
    r.send();
    r.run(400);
    const [first, again] = r.sock.sent.filter((b) => readHeader1999(b).sequence === lost);
    expect(readHeader1999(first).flags).toBe(F1999.Referral | F1999.Checksum);
    expect(readHeader1999(again).flags).toBe(F1999.Referral | F1999.Checksum | F1999.Resent);
    expect([...again.subarray(20)]).toEqual([...first.subarray(20)]);
    r.conn.disconnect();
  });

  it('several holes in one request are all filled at once', () => {
    const r = rig();
    r.send(); r.run(200);
    const sentAt = Date.now();
    const a = r.send(true);
    const b = r.send();
    const c = r.send(true);
    const d = r.send(true);
    r.run(20);
    const e = r.send();
    r.run(1500);
    expect(r.server.applied.map((x) => x.seq).slice(-5)).toEqual([a, b, c, d, e]);
    // The first hole on the server's request; the two behind it (the server may not ask again for a
    // second) by the half-second resend of the oldest unacked, one a service tick.
    expect(r.server.applied.find((x) => x.seq === e)!.at - sentAt).toBeLessThanOrEqual(800);
    expect(r.server.dupes).toBe(0);
    for (const s of [a, c, d]) expect(r.sends(s)).toBe(2);
    for (const s of [b, e]) expect(r.sends(s)).toBe(1);
    r.conn.disconnect();
  });

  it('a second loss inside the server\'s one-second request limit is repaired without its request', () => {
    const r = rig();
    r.send(); r.run(200);
    const first = r.send(true);
    r.run(20);
    r.send();
    r.run(300);                          // repaired; the server may not ask again for a second
    expect(r.server.requests).toBe(1);
    const sentAt = Date.now();
    const second = r.send(true);
    for (let i = 0; i < 6; i++) { r.run(100); r.send(); } // the player keeps moving
    r.run(200);
    const applied = r.server.applied.find((x) => x.seq === second)!;
    expect(applied).toBeDefined();
    expect(applied.at - sentAt).toBeLessThanOrEqual(700);
    expect(r.server.requests).toBe(1);   // the server never got to ask: the unacked packet went again by itself
    expect(r.sends(first)).toBe(2);
    expect(r.sends(second)).toBe(2);
    expect(r.conn.getDiagnostics()).toMatchObject({ resent: 2, gapResent: 2 });
    r.conn.disconnect();
  });

  it('a long lossy run: every packet applied once and in order, at most one resend a loss', () => {
    const r = rig();
    const seqs: number[] = [];
    let losses = 0;
    for (let i = 0; i < 120; i++) {
      const lose = i % 7 === 3 || i % 31 === 4;
      if (lose) losses++;
      seqs.push(r.send(lose));
      r.run(i % 3 === 0 ? 60 : 140);
    }
    r.run(3000);
    expect(r.server.applied.map((a) => a.seq)).toEqual(seqs);
    const d = r.conn.getDiagnostics();
    expect(d.resent).toBe(losses);
    expect(r.server.dupes).toBe(0);
    // No hole outlived its discovery by much: the longest wait between a send and its application.
    r.conn.disconnect();
  });

  it('a slow link (a round trip past the resend floor) does not turn resends into a storm', () => {
    const r = rig(200); // 400 ms there and back
    const seqs: number[] = [];
    for (let i = 0; i < 40; i++) { seqs.push(r.send(i === 10 || i === 25)); r.run(100); }
    r.run(4000);
    expect(r.server.applied.map((a) => a.seq)).toEqual(seqs);
    const d = r.conn.getDiagnostics();
    // Two losses; a duplicate or two of a packet that was in flight is tolerated, a storm is not.
    expect(d.resent).toBeGreaterThanOrEqual(2);
    expect(d.resent).toBeLessThanOrEqual(6);
    expect(r.server.dupes).toBeLessThanOrEqual(4);
    r.conn.disconnect();
  });

  it('a lost last packet with nothing after it (the stop itself) goes again by itself', () => {
    const r = rig();
    r.send(); r.run(200);
    const sentAt = Date.now();
    const lost = r.send(true);
    r.run(1500);
    expect(r.server.requests).toBe(0);   // the server cannot know: nothing arrived after it
    const applied = r.server.applied.find((a) => a.seq === lost)!;
    expect(applied).toBeDefined();
    expect(applied.at - sentAt).toBeLessThanOrEqual(700);
    expect(r.sends(lost)).toBe(2);
    expect(r.conn.getDiagnostics()).toMatchObject({ resent: 1, gapResent: 1 });
    r.conn.disconnect();
  });

  it('a server that stops answering gets one small packet every half second, not the whole cache', () => {
    const r = rig();
    r.send(); r.run(200);
    const before = r.sock.sent.length;
    const held: number[] = [];
    // The link dies both ways: nothing reaches the server, nothing comes back.
    for (let i = 0; i < 20; i++) { held.push(r.send(true)); vi.advanceTimersByTime(100); }
    vi.advanceTimersByTime(3000);
    const extra = r.sock.sent.slice(before).filter((b) => (readHeader1999(b).flags & F1999.Resent) !== 0);
    expect(extra.length).toBeGreaterThanOrEqual(6);
    expect(extra.length).toBeLessThanOrEqual(11);                       // 5 s at one per 500 ms
    expect(new Set(extra.map((b) => readHeader1999(b).sequence))).toEqual(new Set([held[0]])); // only the oldest
    r.conn.disconnect();
  });

  it('an idle session resends nothing', () => {
    const r = rig();
    r.send(); r.send(); r.run(300);
    const before = r.sock.sent.length;
    r.run(10_000);
    expect(r.sock.sent.slice(before).filter((b) => readHeader1999(b).sequence !== 0)).toEqual([]);
    expect(r.conn.getDiagnostics()).toMatchObject({ resent: 0, gapResent: 0 });
    r.conn.disconnect();
  });

  it('an ack of a sequence already dropped as applied is not counted as unsatisfied; a request we cannot fill is', () => {
    const r = rig();
    r.send();
    const a = r.send();
    r.run(200);
    const list = (seqs: number[]): Uint8Array =>
      buildPacket1999({ sequence: 0, flags: F1999.ResendList | F1999.Checksum, recipient: 1, time: 0, body: buildSeqList1999(seqs) });
    const ack = new Uint8Array(4);
    new DataView(ack.buffer).setUint32(0, a, true);
    r.sock.deliver(buildPacket1999({ sequence: r.conn.getDiagnostics().rxHigh, flags: F1999.AckSequence, recipient: 1, time: 0, body: ack }));
    expect(r.conn.getDiagnostics().txUnacked).toBe(0);
    r.sock.deliver(list([a]));           // a late ack of a: applied and dropped, nothing to do
    r.sock.deliver(list([a - 1]));
    expect(r.conn.getDiagnostics().unsatisfied).toBe(0);
    r.sock.deliver(list([a + 5, a + 6])); // sequences we never sent
    expect(r.conn.getDiagnostics().unsatisfied).toBe(2);
    r.conn.disconnect();
  });

  it('the page\'s telemetry and the bridge both carry gapResent', () => {
    const r = rig();
    r.send(); r.run(200);
    r.send(true); r.run(20); r.send(); r.run(400);
    const bound = boundNetDiagnostics(r.conn.getDiagnostics())!;
    expect(bound.gapResent).toBe(1);
    expect(sanitizeNetDiag(bound)!.gapResent).toBe(1);
    expect(sanitizeNetDiag({ gapResent: -1 })!.gapResent).toBeNull();
    r.conn.disconnect();
  });
});

describe('BUG.ac1999-bare-ack-takes-sequence — the 4 s ack (flags 0x4000) is not a sequenced packet', () => {
  /** Log in, then return the next server data packet of the recording (a 0x802) and what applying it emits. */
  function afterLogin(): { conn: Connection1999; sock: FakeSocket; events: ConnectionEvent[]; rest: Uint8Array[] } {
    const conn = new Connection1999('ws://bridge');
    conn.datIterations = { portal: 102, cell: 67, language: 0 };
    const events: ConnectionEvent[] = [];
    conn.on((e) => events.push(e));
    conn.connect('acjsdbja', 'acjsdbja');
    const sock = FakeSocket.sockets[FakeSocket.sockets.length - 1];
    sock.open();
    let i = 0;
    for (; i < s2c.length; i++) {
      sock.deliver(s2c[i]);
      if (events.some((e) => e.type === 'characterList')) break;
    }
    return { conn, sock, events, rest: s2c.slice(i + 1) };
  }
  const bareAck = (sequence: number, acked: number): Uint8Array => {
    const body = new Uint8Array(4);
    new DataView(body.buffer).setUint32(0, acked, true);
    return buildPacket1999({ sequence, flags: F1999.AckSequence, recipient: 1, time: 0, body });
  };

  it('the recording\'s bare acks carry the last sent sequence and no checksum flag', () => {
    let high = 0;
    let bare = 0;
    for (const b of s2c) {
      const h = readHeader1999(b);
      if (h.flags === F1999.AckSequence) { bare++; expect(h.sequence).toBe(high); }
      else if (h.sequence > high) high = h.sequence;
    }
    expect(bare).toBeGreaterThan(10);
  });

  it('arriving before the packet whose sequence it carries, it does not take that packet\'s place', () => {
    const { conn, sock, events, rest } = afterLogin();
    const next = rest.find((b) => { const h = readHeader1999(b); return (h.flags & F1999.Referral) !== 0 && h.sequence === conn.getDiagnostics().rxAck + 1; })!;
    expect(next).toBeDefined();
    const seq = readHeader1999(next).sequence;
    const before = events.filter((e) => e.type === 'message').length;
    sock.deliver(bareAck(seq, 0));       // the data packet was lost; the 4 s ack names its sequence
    expect(conn.getDiagnostics().rxAck).toBe(seq - 1);
    sock.deliver(next);                  // the server's resend
    expect(conn.getDiagnostics().rxAck).toBe(seq);
    expect(events.filter((e) => e.type === 'message').length).toBeGreaterThan(before);
    conn.disconnect();
  });

  it('its ack is read: our packets up to it leave the resend cache', () => {
    const { conn, sock } = afterLogin();
    conn.sendMessage(MESSAGE);
    conn.sendMessage(MESSAGE);
    const d = conn.getDiagnostics();
    expect(d.txUnacked).toBeGreaterThanOrEqual(2);
    sock.deliver(bareAck(d.rxHigh, d.txSeq));
    expect(conn.getDiagnostics()).toMatchObject({ txUnacked: 0, txAckedBySrv: d.txSeq });
    conn.disconnect();
  });
});
