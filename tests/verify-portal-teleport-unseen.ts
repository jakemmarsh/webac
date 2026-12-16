/**
 * OBS.portal-teleport-unseen — a portal failure says where a teleport the server made went.
 *
 * Prod (ACE, end of retail, 2026-12-15): a walk-in and a Use (UseDone 0 in 135 ms) on a portal did nothing on
 * the page for 12 s; the relog 21 s later put the character inside that portal's destination. The server had
 * run Player.Teleport (Player_Location.cs:679-707: PlayerTeleport, then our position at the destination) and
 * the page neither started the tunnel nor moved. Reading found no path that loses the PlayerTeleport, so the
 * failure events now tell the candidates apart:
 *  - the connection's `net`: `rxTeleportAgoMs` (it dispatched a PlayerTeleport), `fragDropped` / `fragSkipped`
 *    / `pktAborts` (messages it received and did not dispatch);
 *  - the page's `tp`: `gateMs` / `gateQueued` (server messages held behind the portal-space gate), `tpIgnored`
 *    (a PlayerTeleport outside a world session), `echoTp` (our own position came with a newer teleport stamp
 *    and no PlayerTeleport before it).
 *
 * Drives the real ClientConnection with packets, the real GatedEventQueue, the real PortalUseReporter +
 * TeleportLedger and the bridge's real whitelists.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  ClientConnection, PacketHeaderFlags, type PacketHeaderData, PACKET_HEADER_SIZE, writePacketHeader,
  fragmentMessage, writeFragment, FRAGMENT_HEADER_SIZE, GameMessageGroup, boundNetDiagnostics, type ConnectionEvent,
} from '@ac/network';
import { GatedEventQueue } from '../packages/renderer/src/dat/streaming/PortalSpaceGate';
import {
  PortalUseReporter, PORTAL_REPLY_MS, serverFramePoint, type PortalEvent, type PortalSnapshot, type PortalUseFailedEvent,
} from '../packages/renderer/src/telemetry/PortalUseReporter';
import { TeleportLedger, TELEPORT_COUNT_MAX, TELEPORT_MS_MAX } from '../packages/renderer/src/telemetry/TeleportLedger';
import { isSequenceNewer } from '../packages/renderer/src/world/ServerObjectManager';
import { sanitizeClientPortal } from '../services/ws-tcp-bridge/src/clientWorld';
import { sanitizeNetDiag } from '../services/ws-tcp-bridge/src/netDiag';

// ── the connection ────────────────────────────────────────────────────────────────────────────────────────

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
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(public url: string) { FakeWebSocket.last = this; }
  send(): void { /* not read here */ }
  close(): void { this.readyState = FakeWebSocket.CLOSED; }
  open(): void { this.readyState = FakeWebSocket.OPEN; this.onopen?.({}); }
  receive(bytes: Uint8Array): void { this.onmessage?.({ data: bytes.slice().buffer }); }
}

const PLAYER_TELEPORT = 0xf751;
const USE_DONE_LIKE = 0xdead; // any other game message
function packet(seq: number, flags: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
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
  return packet(0, PacketHeaderFlags.ConnectRequest, payload);
}
/** One server packet (`seq`) carrying one whole game message with fragment sequence `frag`. */
function serverMessage(seq: number, frag: number, opcode: number, group = GameMessageGroup.SmartboxQueue): Uint8Array {
  const m = new Uint8Array(8);
  new DataView(m.buffer).setUint32(0, opcode, true);
  const [f] = fragmentMessage(m, 0x80000000, group, frag);
  const payload = new Uint8Array(FRAGMENT_HEADER_SIZE + f.data.length);
  writeFragment(f, payload, 0);
  return packet(seq, PacketHeaderFlags.BlobFragments | PacketHeaderFlags.EncryptedChecksum, payload);
}
const opcodes = (events: ConnectionEvent[]): number[] =>
  events.filter((e) => e.type === 'message').map((e) => (e.data as { opcode: number }).opcode >>> 0);

function session() {
  const conn = new ClientConnection('ws://sim');
  const events: ConnectionEvent[] = [];
  conn.on((e) => events.push(e));
  conn.connect('acct', 'pw');
  const ws = FakeWebSocket.last!;
  ws.open();
  ws.receive(connectRequest());
  return { conn, events, ws };
}

describe('OBS.portal-teleport-unseen: the connection counts what it received and did not dispatch', () => {
  let saved: unknown;
  beforeEach(() => {
    saved = (globalThis as { WebSocket?: unknown }).WebSocket;
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    (globalThis as { WebSocket?: unknown }).WebSocket = saved;
    vi.restoreAllMocks();
  });

  it('a dispatched PlayerTeleport is timed; a healthy session counts nothing dropped', () => {
    const s = session();
    s.ws.receive(serverMessage(2, 0, USE_DONE_LIKE, GameMessageGroup.UIQueue));
    expect(s.conn.getDiagnostics()).toMatchObject({ fragDropped: 0, fragSkipped: 0, pktAborts: 0, rxTeleportAgoMs: null });
    s.ws.receive(serverMessage(3, 1, PLAYER_TELEPORT));
    expect(opcodes(s.events)).toEqual([USE_DONE_LIKE, PLAYER_TELEPORT]);
    vi.setSystemTime(1_000_000 + 1500);
    s.ws.receive(serverMessage(4, 2, USE_DONE_LIKE, GameMessageGroup.UIQueue));
    expect(s.conn.getDiagnostics()).toMatchObject({ fragDropped: 0, fragSkipped: 0, pktAborts: 0, rxTeleportAgoMs: 1500, rxOpcode: '0x0000dead' });
  });

  it('a PlayerTeleport whose fragment sequence is at the gate is dropped with no NAK, and now counted', () => {
    const s = session();
    s.ws.receive(serverMessage(2, 0, USE_DONE_LIKE, GameMessageGroup.UIQueue));
    // A second message numbered like the first (the packet itself is new and in order: nothing to NAK).
    s.ws.receive(serverMessage(3, 0, PLAYER_TELEPORT));
    expect(opcodes(s.events)).toEqual([USE_DONE_LIKE]);
    const d = s.conn.getDiagnostics();
    expect(d).toMatchObject({ fragDropped: 1, fragSkipped: 0, rxTeleportAgoMs: null, rxAck: 3, rxMissing: 0, naks: 0 });
  });

  it('the 2 s stall skip gives up a fragment sequence; the message that then arrives late is dropped: both counted', () => {
    const s = session();
    s.ws.receive(serverMessage(2, 0, USE_DONE_LIKE, GameMessageGroup.UIQueue));
    s.ws.receive(serverMessage(3, 2, USE_DONE_LIKE, GameMessageGroup.UIQueue)); // fragment 1 has not come
    expect(opcodes(s.events)).toEqual([USE_DONE_LIKE]);
    vi.advanceTimersByTime(4000); // FRAGMENT_STALL_MS with no packet missing
    expect(opcodes(s.events)).toEqual([USE_DONE_LIKE, USE_DONE_LIKE]);
    expect(s.conn.getDiagnostics()).toMatchObject({ fragSkipped: 1, fragDropped: 0 });
    s.ws.receive(serverMessage(4, 1, PLAYER_TELEPORT)); // fragment 1, late
    expect(opcodes(s.events)).not.toContain(PLAYER_TELEPORT);
    expect(s.conn.getDiagnostics()).toMatchObject({ fragSkipped: 1, fragDropped: 1, rxTeleportAgoMs: null, naks: 0 });
  });

  it('a packet whose fragment walk stops on a bad size is counted', () => {
    const s = session();
    const p = serverMessage(2, 0, PLAYER_TELEPORT);
    new DataView(p.buffer).setUint16(PACKET_HEADER_SIZE + 10, 4, true); // fragment header: sequence u32, id u32, count u16, size u16
    s.ws.receive(p);
    expect(opcodes(s.events)).toEqual([]);
    expect(s.conn.getDiagnostics()).toMatchObject({ pktAborts: 1, rxTeleportAgoMs: null });
  });

  it('telemetry and the bridge keep the new fields, bounded', () => {
    const s = session();
    s.ws.receive(serverMessage(2, 0, PLAYER_TELEPORT));
    s.ws.receive(serverMessage(3, 0, PLAYER_TELEPORT));
    vi.setSystemTime(1_000_000 + 250);
    const bound = boundNetDiagnostics(s.conn.getDiagnostics())!;
    expect(bound).toMatchObject({ fragDropped: 1, fragSkipped: 0, pktAborts: 0, rxTeleportAgoMs: 250 });
    expect(sanitizeNetDiag(JSON.parse(JSON.stringify(bound)))).toMatchObject({ fragDropped: 1, fragSkipped: 0, pktAborts: 0, rxTeleportAgoMs: 250 });
    expect(sanitizeNetDiag({ fragDropped: -1, fragSkipped: 'x', pktAborts: 1.5, rxTeleportAgoMs: 1e15 }))
      .toEqual({ fragDropped: null, fragSkipped: null, pktAborts: null, rxTeleportAgoMs: null });
  });
});

// ── the page ──────────────────────────────────────────────────────────────────────────────────────────────

const PORTAL = 0x7a1b2c3d;
const HUB = 0x018a022a;
const snap = (): PortalSnapshot => ({
  wcid: 30964, itemType: 0x10000, descFlags: 262164, physicsState: 0x0c0c,
  useRadius: 0.75, reach: 1.92, rel: { dx: -0.3, dy: 0.2, dz: -0.1 },
  playerCell: HUB, portalCell: HUB,
});

function rig() {
  const clock = { t: 1000 };
  const events: PortalEvent[] = [];
  const bodies: string[] = [];
  const r = new PortalUseReporter({
    endpoint: 'http://x/client-preworld', build: 'b1', trace: '0123456789abcdef',
    era: () => 'eor', server: () => 'coldeve', now: () => clock.t, snapshot: () => snap(),
    send: (_url, body) => { bodies.push(body); events.push(JSON.parse(body) as PortalEvent); },
  });
  const run = (ms: number): void => { for (let i = 0; i < ms / 100; i++) { clock.t += 100; r.tick({ serverWalking: false, playerMoving: false }); } };
  const failed = (): PortalUseFailedEvent[] => events.filter((e): e is PortalUseFailedEvent => e.outcome === 'portal_use_failed');
  return { r, clock, events, bodies, run, failed };
}

type Ev = { type: 'hold' } | { type: 'useDone' } | { type: 'playerTeleport' } | { type: 'position' };

describe('OBS.portal-teleport-unseen: the page says what stood between a teleport and the handler', () => {
  it('GatedEventQueue reports how long its hold has run', async () => {
    const clock = { t: 0 };
    let open!: () => void;
    const seen: string[] = [];
    const q = new GatedEventQueue<Ev>({
      dispatch: (e) => { seen.push(e.type); },
      gateFor: (e) => (e.type === 'hold' ? new Promise<void>((res) => { open = res; }) : null),
      now: () => clock.t,
    });
    expect(q.heldMs).toBeNull();
    q.push({ type: 'useDone' });
    expect(q.heldMs).toBeNull();
    clock.t = 500;
    q.push({ type: 'hold' });
    q.push({ type: 'playerTeleport' });
    clock.t = 7500;
    expect(q.heldMs).toBe(7000);
    expect(q.queuedCount).toBe(2);
    open();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(q.heldMs).toBeNull();
    expect(seen).toEqual(['useDone', 'hold', 'playerTeleport']);
    // A dropped session ends the hold: nothing is reported as held afterwards.
    q.push({ type: 'hold' });
    expect(q.heldMs).toBe(0);
    q.clear();
    expect(q.heldMs).toBeNull();
  });

  it('a PlayerTeleport queued behind a hold: the failure fires with the gate named, and the teleport is the late reply', async () => {
    const { r, clock, events, run, failed } = rig();
    let open!: () => void;
    const q = new GatedEventQueue<Ev>({
      dispatch: (e) => {
        if (e.type === 'useDone') r.useDone(0);
        if (e.type === 'playerTeleport') r.teleported();
      },
      gateFor: (e) => (e.type === 'hold' ? new Promise<void>((res) => { open = res; }) : null),
      now: () => clock.t,
    });
    r.setEventGate(() => ({ heldMs: q.heldMs, queued: q.queuedCount }));
    r.reset();
    r.loginCompleteSent();
    r.overlaps([]);
    r.overlaps([PORTAL]); // the walk-in
    q.push({ type: 'useDone' }); // dispatched: nothing holds yet
    q.push({ type: 'hold' });
    q.push({ type: 'playerTeleport' });
    q.push({ type: 'position' });
    run(PORTAL_REPLY_MS + 100);
    expect(failed()).toHaveLength(1);
    expect(failed()[0].tp).toMatchObject({ tpRecv: 0, lcOwed: false, gateMs: PORTAL_REPLY_MS, gateQueued: 3, tpIgnored: 0, echoTp: 0 });
    open();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(r.teleportState()).toMatchObject({ tpRecv: 1, gateMs: null, gateQueued: 0 });
    expect(events.some((e) => e.outcome === 'portal_late_reply' && (e as { lateReplyType?: string }).lateReplyType === 'teleport')).toBe(true);
  });

  it('no gate set, or a gate that throws: the fields read "not holding"', () => {
    const { r, run, failed } = rig();
    r.reset();
    expect(r.teleportState()).toMatchObject({ gateMs: null, gateQueued: 0 });
    r.setEventGate(() => { throw new Error('gone'); });
    r.overlaps([]);
    r.overlaps([PORTAL]);
    run(PORTAL_REPLY_MS + 100);
    expect(failed()[0].tp).toMatchObject({ gateMs: null, gateQueued: 0 });
  });

  it('the server moved us and no PlayerTeleport was handled: the position with the newer teleport stamp is counted, and it is far', () => {
    const { r, clock, run, failed } = rig();
    r.reset();
    r.loginCompleteSent();
    r.positionSent(serverFramePoint(HUB, 60, -40, 0));
    // An ordinary echo of where we stand: the stamp did not move.
    r.serverEcho(serverFramePoint(HUB, 60, -40, 0), isSequenceNewer(7, 7));
    expect(r.teleportState()).toMatchObject({ echoTp: 0, echoDist: 0 });
    r.overlaps([]);
    r.overlaps([PORTAL]);
    clock.t += 135;
    r.useDone(0);
    // ACE Player.Teleport: our position at the destination, stamped with the teleport the PlayerTeleport took.
    r.serverEcho(serverFramePoint(0x002b0371, 30, -20, 6), isSequenceNewer(8, 7));
    run(PORTAL_REPLY_MS + 100);
    const tp = failed()[0].tp;
    expect(tp).toMatchObject({ tpRecv: 0, tpPlaced: 0, lcOwed: false, echoTp: 1, tpIgnored: 0 });
    expect(tp.echoDist).toBeGreaterThan(1000);
    // The stamp is a 16-bit clock (CPhysicsObj::newer_event @ 0x00451b10): 0 follows 0xFFFF.
    expect(isSequenceNewer(0, 0xffff)).toBe(true);
    expect(isSequenceNewer(0xffff, 0)).toBe(false);
  });

  it('a PlayerTeleport ignored outside a world session is counted; a world entry starts the counts again', () => {
    const { r } = rig();
    r.reset();
    r.teleportIgnored();
    r.serverEcho(null, true);
    expect(r.teleportState()).toMatchObject({ tpIgnored: 1, echoTp: 1, tpRecv: 0, echoMs: null });
    r.reset();
    expect(r.teleportState()).toMatchObject({ tpIgnored: 0, echoTp: 0 });
  });

  it('the new counts and the hold time are capped', () => {
    const l = new TeleportLedger();
    l.entered();
    for (let i = 0; i < TELEPORT_COUNT_MAX + 5; i++) { l.teleportIgnored(); l.selfEcho(i, null, true); }
    expect(l.state(0, null, { heldMs: 1e12, queued: 1e9 })).toMatchObject({
      tpIgnored: TELEPORT_COUNT_MAX, echoTp: TELEPORT_COUNT_MAX, gateMs: TELEPORT_MS_MAX, gateQueued: TELEPORT_COUNT_MAX,
    });
    expect(l.state(0, null, { heldMs: Number.NaN, queued: Number.NaN })).toMatchObject({ gateMs: null, gateQueued: 0 });
  });

  it('the bridge keeps the new tp fields field by field; an older page without them gets none', () => {
    const { r, bodies, run, failed } = rig();
    r.setEventGate(() => ({ heldMs: 1234, queued: 2 }));
    r.reset();
    r.teleportIgnored();
    r.overlaps([]);
    r.overlaps([PORTAL]);
    run(PORTAL_REPLY_MS + 100);
    const good = JSON.parse(bodies[bodies.length - 1]) as Record<string, unknown> & { tp: Record<string, unknown> };
    const kept = sanitizeClientPortal(good) as unknown as { tp: Record<string, unknown> };
    expect(kept.tp).toEqual(failed()[0].tp);
    expect(kept.tp).toMatchObject({ echoTp: 0, tpIgnored: 1, gateMs: 1234, gateQueued: 2 });
    const junk = sanitizeClientPortal({ ...good, tp: { ...good.tp, echoTp: 'Bob', tpIgnored: -1, gateMs: 1e12, gateQueued: 0.5 } }) as unknown as { tp: Record<string, unknown> };
    expect(junk.tp).toMatchObject({ echoTp: null, tpIgnored: null, gateMs: null, gateQueued: null });
    const { echoTp: _a, tpIgnored: _b, gateMs: _c, gateQueued: _d, ...olderTp } = good.tp;
    const older = sanitizeClientPortal({ ...good, tp: olderTp }) as unknown as { tp: Record<string, unknown> };
    for (const k of ['echoTp', 'tpIgnored', 'gateMs', 'gateQueued']) expect(k in older.tp).toBe(false);
  });
});
