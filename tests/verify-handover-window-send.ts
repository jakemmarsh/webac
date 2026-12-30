/**
 * BUG.handover-window-send-dropped — a game action sent while a planned bridge handover has no socket to
 * the server (docs/bridge-handover.md, steps 5-6: the old bridge was told to let go, the new one has not
 * answered `adopted`) reaches the server on the new socket.
 *
 * Before: ClientConnection.sendFragmentPacket returned on the old socket's closed state before taking a
 * sequence number or caching the packet, so the action was gone and the server saw no gap to ask about (a
 * LoginComplete or a Use lost until the next login). While the old socket was still open the packet went to
 * a bridge that had already closed the session's UDP socket. Connection1999 cached the packet and never
 * wrote it, so it waited for a resend list only a later data packet could provoke.
 *
 * Drives the real ClientConnection and Connection1999 over fake sockets that play both bridges.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ClientConnection, HandoverHold, PacketHeaderFlags, type PacketHeaderData, PACKET_HEADER_SIZE, writePacketHeader,
  readPacketHeader, FRAGMENT_HEADER_SIZE, type ConnectionEvent, type HandoverResult,
} from '@ac/network';
import { SendPacer } from '../packages/network/src/SendPacer.js';
import { Connection1999 } from '../packages/network/src/era1999/Connection1999.js';
import { readHeader1999 } from '../packages/network/src/era1999/Packet1999.js';
import { EOR_LOGIN_PROFILE } from '../packages/network/src/LoginProfile.js';

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static sockets: FakeSocket[] = [];
  readyState = 0;
  binaryType = '';
  bufferedAmount = 0;
  texts: string[] = [];
  /** Binary frames written while open (what the bridge behind this socket received). */
  binaries: Uint8Array[] = [];
  /** Binary frames written after the socket closed (a browser throws those away). */
  discarded = 0;
  closed = false;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: ArrayBuffer | string }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) { FakeSocket.sockets.push(this); }
  send(d: Uint8Array | ArrayBuffer | string): void {
    if (typeof d === 'string') { this.texts.push(d); return; }
    if (this.readyState !== FakeSocket.OPEN) { this.discarded++; return; }
    this.binaries.push(d instanceof Uint8Array ? d.slice() : new Uint8Array(d.slice(0)));
  }
  close(): void { this.closed = true; this.readyState = 3; }
  open(): void { this.readyState = 1; this.onopen?.({}); }
  text(t: string): void { this.onmessage?.({ data: t }); }
  receive(bytes: Uint8Array): void { this.onmessage?.({ data: bytes.slice().buffer }); }
  /** The bridge closed it. */
  drop(code = 1000): void { this.readyState = 3; this.onclose?.({ code }); }
}

const g = globalThis as { WebSocket?: unknown };
let saved: unknown;
beforeEach(() => {
  saved = g.WebSocket;
  g.WebSocket = FakeSocket;
  FakeSocket.sockets = [];
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  g.WebSocket = saved;
  vi.restoreAllMocks();
});

const results = (events: ConnectionEvent[]) => events.filter((e) => e.type === 'handover').map((e) => e.data as HandoverResult);
const drops = (events: ConnectionEvent[]) => events.filter((e) => e.type === 'disconnected');
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** The old bridge gave a ticket, the new one took it, and the tab told the old one to let go: the hold begins. */
function toRelease(conn: { handover(): void }, old: FakeSocket): FakeSocket {
  conn.handover();
  old.text(JSON.stringify({ handoverTicket: { ticket: 'h1.T' } }));
  const next = FakeSocket.sockets.at(-1)!;
  next.open();
  next.text(JSON.stringify({ adopt: { ok: true } }));
  expect(old.texts).toContain('handoverRelease');
  return next;
}
const adopted = (next: FakeSocket) => next.text(JSON.stringify({ adopted: { ok: true, ms: 3 } }));

// ── End of retail and Dark Majesty (ClientConnection) ─────────────────────────────────────────────────────

function serverPacket(seq: number, flags: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const buf = new Uint8Array(PACKET_HEADER_SIZE + payload.length);
  const header: PacketHeaderData = { sequence: seq, flags, checksum: 0, id: 0xb, time: 0, size: payload.length, iteration: 1 };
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
  return serverPacket(0, PacketHeaderFlags.ConnectRequest, payload);
}
/** The server asks for our sequences again (a cleartext RequestRetransmit). */
function serverNak(seqs: number[]): Uint8Array {
  const payload = new Uint8Array(4 + seqs.length * 4);
  const v = new DataView(payload.buffer);
  v.setUint32(0, seqs.length, true);
  seqs.forEach((s, i) => v.setUint32(4 + i * 4, s, true));
  return serverPacket(0, PacketHeaderFlags.RequestRetransmit, payload);
}

/** A game action (0xF7B1) whose last word is `tag`: Use, LoginComplete, anything the player does. */
function action(tag: number): Uint8Array {
  const m = new Uint8Array(16);
  const v = new DataView(m.buffer);
  v.setUint32(0, 0xf7b1, true);
  v.setUint32(4, tag, true);
  v.setUint32(8, 0x36, true);
  v.setUint32(12, 0xac000000 + tag, true);
  return m;
}
/** The sequenced game-message packets a socket carried: sequence, the action tag, the whole packet's bytes. */
function sequenced(s: FakeSocket): Array<{ seq: number; tag: number; bytes: string }> {
  const out: Array<{ seq: number; tag: number; bytes: string }> = [];
  for (const b of s.binaries) {
    const h = readPacketHeader(b);
    if (!(h.flags & PacketHeaderFlags.BlobFragments)) continue;
    const data = b.subarray(PACKET_HEADER_SIZE + FRAGMENT_HEADER_SIZE);
    out.push({ seq: h.sequence, tag: data.length >= 8 ? new DataView(data.buffer, data.byteOffset).getUint32(4, true) : 0, bytes: hex(b) });
  }
  return out;
}

function keyed(): { conn: ClientConnection; events: ConnectionEvent[]; old: FakeSocket } {
  const conn = new ClientConnection('ws://bridge/?server=w');
  const events: ConnectionEvent[] = [];
  conn.on((e) => events.push(e));
  conn.connect('enkarta', 'pw');
  const old = FakeSocket.sockets.at(-1)!;
  old.open();
  old.receive(connectRequest());
  return { conn, events, old };
}

describe('BUG.handover-window-send-dropped: ClientConnection (end of retail, Dark Majesty)', () => {
  it('a game action sent after the old socket closed and before `adopted` reaches the new socket with the next sequence', () => {
    const { conn, events, old } = keyed();
    conn.sendMessage(action(1));
    const before = sequenced(old);
    expect(before.map((p) => p.tag)).toEqual([1]);
    const next = toRelease(conn, old);
    old.drop(); // the old bridge closed its socket (cleanup('handover'))
    conn.sendMessage(action(2)); // e.g. a Use, or LoginComplete
    conn.sendCharacterLogOff(); // a logout pressed in the window had the same early return
    expect(conn.isConnected).toBe(true); // the session is live between its two sockets
    expect(next.binaries).toHaveLength(0); // a handover socket carries nothing before `adopted`
    adopted(next);
    expect(results(events)).toEqual([expect.objectContaining({ ok: true })]);
    // Before the fix: nothing here, no sequence taken, nothing cached to resend.
    const got = sequenced(next);
    expect(got.map((p) => p.seq)).toEqual([before[0].seq + 1, before[0].seq + 2]);
    expect(got[0].tag).toBe(2);
    expect(got[1].bytes.endsWith('53f6000000000000')).toBe(true); // CharacterLogOff, no character entered
    expect(old.discarded).toBe(0);
    expect(drops(events)).toEqual([]);
  });

  it('while the old socket is still open after the release, the action is not written to it (its bridge has let go) and goes on the new one', () => {
    const { conn, old } = keyed();
    const next = toRelease(conn, old);
    const oldCount = old.binaries.length;
    conn.sendMessage(action(7));
    vi.advanceTimersByTime(4000); // acks and the flow keepalive tick meanwhile
    expect(old.binaries).toHaveLength(oldCount);
    adopted(next);
    expect(sequenced(next).map((p) => p.tag)).toEqual([7]);
  });

  it('sequence numbers and ISAAC keys stay in order: the wire is byte for byte what a session with no handover sends', () => {
    const plain = keyed();
    for (const t of [1, 2, 3, 4, 5]) plain.conn.sendMessage(action(t));
    const want = sequenced(plain.old);
    expect(want.map((p) => p.tag)).toEqual([1, 2, 3, 4, 5]);

    const moved = keyed();
    moved.conn.sendMessage(action(1));
    const next = toRelease(moved.conn, moved.old);
    moved.conn.sendMessage(action(2)); // old socket open, bridge released
    moved.old.drop();
    moved.conn.sendMessage(action(3)); // old socket closed
    moved.conn.sendMessage(action(4));
    adopted(next);
    moved.conn.sendMessage(action(5)); // after the swap
    expect([...sequenced(moved.old), ...sequenced(next)]).toEqual(want);
    expect(sequenced(moved.old).map((p) => p.tag)).toEqual([1]);
  });

  it('nothing goes twice: the swap writes each held packet once, and a later send only itself', () => {
    const { conn, old } = keyed();
    const next = toRelease(conn, old);
    old.drop();
    conn.sendMessage(action(2));
    conn.sendMessage(action(3));
    adopted(next);
    conn.sendMessage(action(4));
    vi.advanceTimersByTime(2000);
    expect(sequenced(next).map((p) => p.tag)).toEqual([2, 3, 4]);
    // The server asking again for one of them gets the same bytes from the cache, once.
    const first = sequenced(next)[0];
    next.receive(serverNak([first.seq]));
    expect(sequenced(next).filter((p) => p.seq === first.seq).map((p) => p.bytes)).toEqual([first.bytes, first.bytes]);
  });

  it('before the release nothing is held: sends go to the old socket at once, and after a refusal too', () => {
    const { conn, events, old } = keyed();
    conn.handover();
    conn.sendMessage(action(1));
    old.text(JSON.stringify({ handoverTicket: { ticket: 'h1.T' } }));
    const next = FakeSocket.sockets.at(-1)!;
    conn.sendMessage(action(2));
    next.open();
    conn.sendMessage(action(3));
    next.text(JSON.stringify({ adopt: { ok: false, reason: 'other_host' } }));
    conn.sendMessage(action(4));
    expect(results(events)).toEqual([expect.objectContaining({ ok: false, released: false })]);
    expect(sequenced(old).map((p) => p.tag)).toEqual([1, 2, 3, 4]);
    expect(next.binaries).toHaveLength(0);
  });

  it('a handover that fails after the release ends the session, and nothing held reaches the next login', () => {
    const { conn, events, old } = keyed();
    const next = toRelease(conn, old);
    old.drop();
    conn.sendMessage(action(0x51));
    conn.sendMessage(action(0x52));
    next.text(JSON.stringify({ adopted: { ok: false, reason: 'port_busy' } }));
    expect(results(events)).toEqual([expect.objectContaining({ ok: false, stage: 'bind', released: true })]);
    expect(drops(events)).toHaveLength(1);
    expect(next.binaries).toHaveLength(0);
    expect(conn.isConnected).toBe(false);
    // A send after the session ended is dropped, as on any closed session.
    conn.sendMessage(action(0x53));
    // The resume's login: a new session on a new socket.
    conn.connect('enkarta', 'pw');
    const again = FakeSocket.sockets.at(-1)!;
    expect(again).not.toBe(next);
    again.open();
    again.receive(connectRequest());
    conn.sendMessage(action(0x61));
    vi.advanceTimersByTime(5000);
    const sent = sequenced(again).filter((p) => p.tag !== 0);
    expect(sent.map((p) => p.tag).filter((t) => t >= 0x51 && t <= 0x53)).toEqual([]);
    expect(sent.map((p) => p.tag)).toContain(0x61);
    expect(Math.min(...sequenced(again).map((p) => p.seq))).toBe(2); // the new session's first sequence
  });

  it('a disconnect during the hold drops what was held', () => {
    const { conn, events, old } = keyed();
    const next = toRelease(conn, old);
    conn.sendMessage(action(9));
    conn.disconnect();
    next.text(JSON.stringify({ adopted: { ok: true } }));
    expect(next.binaries).toHaveLength(0);
    expect(results(events)).toEqual([]);
  });

  it(`the hold is capped at ${HandoverHold.MAX} packets: the rest stay in the retransmit cache and go when the server asks`, () => {
    const { conn, old } = keyed();
    const next = toRelease(conn, old);
    old.drop();
    const total = HandoverHold.MAX + 30;
    expect(total).toBeGreaterThan(SendPacer.BURST);
    for (let i = 0; i < total; i++) conn.sendMessage(action(1000 + i));
    vi.advanceTimersByTime(1500); // the pacer lets the rest of the burst through, still inside the hold
    adopted(next);
    const first = sequenced(next);
    expect(first.map((p) => p.tag)).toEqual(Array.from({ length: HandoverHold.MAX }, (_, i) => 1000 + i));
    expect(first.map((p) => p.seq)).toEqual(Array.from({ length: HandoverHold.MAX }, (_, i) => first[0].seq + i));
    // The next send shows the server the gap; it asks for the missing ones and gets them from the cache.
    conn.sendMessage(action(5000));
    const top = sequenced(next).at(-1)!;
    expect(top.seq).toBe(first[0].seq + total);
    const missing = Array.from({ length: 30 }, (_, i) => first[0].seq + HandoverHold.MAX + i);
    next.receive(serverNak(missing));
    vi.advanceTimersByTime(2000);
    const tags = sequenced(next).map((p) => p.tag);
    for (let i = 0; i < total; i++) expect(tags.filter((t) => t === 1000 + i)).toHaveLength(1);
  });
});

// ── AC1999 (Connection1999) ───────────────────────────────────────────────────────────────────────────────

function session1999(): { conn: Connection1999; events: ConnectionEvent[]; old: FakeSocket } {
  const conn = new Connection1999('ws://bridge/?server=w', { loginProfile: { ...EOR_LOGIN_PROFILE, protocol: 'ac1999' } });
  const events: ConnectionEvent[] = [];
  conn.on((e) => events.push(e));
  conn.connect('enkarta', 'pw');
  const old = FakeSocket.sockets.at(-1)!;
  old.open();
  return { conn, events, old };
}
/** The sequenced data packets a socket carried (the login is sequence 1). */
function data1999(s: FakeSocket): Array<{ seq: number; bytes: string }> {
  return s.binaries.map((b) => ({ seq: readHeader1999(b).sequence, bytes: hex(b) })).filter((p) => p.seq >= 2);
}

describe('BUG.handover-window-send-dropped: Connection1999 (AC1999)', () => {
  it('a message sent during the hold goes on the new socket at the swap, in order, byte for byte as with no handover', () => {
    const plain = session1999();
    for (let i = 0; i < 4; i++) plain.conn.sendCharacterLogOff();
    const want = data1999(plain.old);
    expect(want.map((p) => p.seq)).toEqual([2, 3, 4, 5]);

    const moved = session1999();
    moved.conn.sendCharacterLogOff();
    const next = toRelease(moved.conn, moved.old);
    const oldCount = moved.old.binaries.length;
    moved.conn.sendCharacterLogOff(); // old socket open, bridge released
    moved.old.drop();
    moved.conn.sendCharacterLogOff(); // old socket closed
    vi.advanceTimersByTime(2000);
    expect(moved.old.binaries).toHaveLength(oldCount);
    expect(moved.old.discarded).toBe(0);
    expect(next.binaries).toHaveLength(0);
    adopted(next);
    // Before the fix: nothing until a later data packet made the server send a resend list.
    expect(data1999(next).map((p) => p.seq)).toEqual([3, 4]);
    moved.conn.sendCharacterLogOff();
    expect([...data1999(moved.old), ...data1999(next)]).toEqual(want);
    expect(drops(moved.events)).toEqual([]);
  });

  it('a handover that fails after the release ends the session, and nothing held reaches the next login', () => {
    const { conn, events, old } = session1999();
    const next = toRelease(conn, old);
    old.drop();
    conn.sendCharacterLogOff();
    next.text(JSON.stringify({ adopted: { ok: false, reason: 'port_busy' } }));
    expect(drops(events)).toHaveLength(1);
    expect(next.binaries).toHaveLength(0);
    conn.connect('enkarta', 'pw');
    const again = FakeSocket.sockets.at(-1)!;
    again.open();
    vi.advanceTimersByTime(1000);
    expect(data1999(again)).toEqual([]);
    conn.sendCharacterLogOff();
    expect(data1999(again).map((p) => p.seq)).toEqual([2]);
  });

  it('before the release, and after a refusal, sends go to the old socket at once', () => {
    const { conn, old } = session1999();
    conn.handover();
    conn.sendCharacterLogOff();
    old.text(JSON.stringify({ handoverTicket: { ticket: 'h1.T' } }));
    const next = FakeSocket.sockets.at(-1)!;
    next.open();
    conn.sendCharacterLogOff();
    next.text(JSON.stringify({ adopt: { ok: false, reason: 'other_host' } }));
    conn.sendCharacterLogOff();
    expect(data1999(old).map((p) => p.seq)).toEqual([2, 3, 4]);
  });
});

describe('HandoverHold', () => {
  it('keeps order, empties on take, and counts what it left to the resend path past the cap', () => {
    const h = new HandoverHold();
    for (let i = 1; i <= HandoverHold.MAX + 5; i++) h.add(i);
    expect(h.size).toBe(HandoverHold.MAX);
    expect(h.overflowed).toBe(5);
    const taken = h.take();
    expect(taken[0]).toBe(1);
    expect(taken.at(-1)).toBe(HandoverHold.MAX);
    expect(h.take()).toEqual([]);
    h.add(9);
    h.clear();
    expect(h.size).toBe(0);
  });
});
