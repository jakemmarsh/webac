/**
 * BUG.ace-login-resend-race — a login whose LoginRequest was resent while ACE
 * was slow (a server stall, a slow account lookup) ended in "The server has
 * disconnected." (CharacterError.ServerCrash1) once the server caught up
 * (live, local ACE, 2026-12-08: docker pause during a login, unpause at 6.4 s).
 *
 * ACE runs each LoginRequest's account lookup as a Task
 * (AuthenticationHandler.HandleLoginRequest) and keeps the session in
 * AuthLoginRequest until one finishes, so every queued resend starts another
 * lookup on the same session (one session per endpoint). The first sends the
 * ConnectRequest and discards the seeds; the next finds them gone and
 * terminates the session with ServerCrash1 (AuthenticationHandler.cs:105-110).
 * Retail resent the same way (ClientNet::LogonUseTime @ 00544a10) and met it.
 *
 * Ours logs in once more on a fresh socket (the stale-session retry's path and
 * wait, its own budget of 2), only before the character list and only when
 * this socket resent its LoginRequest. These replay the server's packets
 * through the real ClientConnection, the reporter and the bridge sanitizer.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ClientConnection, PacketHeaderFlags, PACKET_HEADER_SIZE, FRAGMENT_HEADER_SIZE,
  writePacketHeader, fragmentMessage, writeFragment, GameMessageGroup,
  type ConnectionEvent, type PacketHeaderData,
} from '../packages/network/src/index.js';
import { PreworldReporter, type PreworldEvent } from '../packages/renderer/src/telemetry/PreworldReporter.js';
import { sanitizeClientPreworld, LOGIN_RETRY_KINDS } from '../services/ws-tcp-bridge/src/clientPreworld.js';
import { MAX_SERVER_CRASH_RACE_RETRIES, LOGIN_REJECT_RETRY_MS } from '../packages/renderer/src/session/RetryPolicy.js';
import { CharacterError } from '../packages/shared/src/index.js';

const CHARACTER_ERROR = 0xF659;
const CHARACTER_LIST = 0xF658;

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static all: FakeWebSocket[] = [];
  readyState = FakeWebSocket.CONNECTING;
  binaryType = 'arraybuffer';
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  closed = false;
  sent: Uint8Array[] = [];
  constructor(public url: string) { FakeWebSocket.all.push(this); }
  send(data: ArrayBufferView | ArrayBuffer): void {
    if (typeof data === 'string') return;
    this.sent.push(data instanceof ArrayBuffer ? new Uint8Array(data.slice(0)) : new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)));
  }
  close(): void { this.closed = true; this.readyState = FakeWebSocket.CLOSED; }
  open(): void { this.readyState = FakeWebSocket.OPEN; this.onopen?.({}); }
  receive(bytes: Uint8Array): void { this.onmessage?.({ data: bytes.slice().buffer }); }
  /** LoginRequests this socket sent (the first and each resend). */
  loginRequests(): number {
    return this.sent.filter((p) => p.length >= 8 && (new DataView(p.buffer, p.byteOffset).getUint32(4, true) & PacketHeaderFlags.LoginRequest) !== 0).length;
  }
}

beforeAll(() => { (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket; });
afterEach(() => { FakeWebSocket.all = []; vi.useRealTimers(); vi.restoreAllMocks(); });

function packet(seq: number, flags: number, payload: Uint8Array): Uint8Array {
  const buf = new Uint8Array(PACKET_HEADER_SIZE + payload.length);
  const header: PacketHeaderData = { sequence: seq, flags, checksum: 0, id: 0xB, time: 0, size: payload.length, iteration: 1 };
  writePacketHeader(header, buf, 0);
  buf.set(payload, PACKET_HEADER_SIZE);
  return buf;
}
/** ACE's ConnectRequest (PacketOutboundConnectRequest): a cookie per session. */
function connectRequest(cookieByte: number): Uint8Array {
  const payload = new Uint8Array(32);
  const v = new DataView(payload.buffer);
  v.setFloat64(0, 12345.0, true);
  payload.fill(cookieByte, 8, 16);
  v.setUint32(16, 0x0007, true);
  payload.set([1, 2, 3, 4], 20);
  payload.set([5, 6, 7, 8], 24);
  return packet(0, PacketHeaderFlags.ConnectRequest, payload);
}
/** One game message (opcode + u32) in a sequenced server packet. */
function message(seq: number, fragSeq: number, opcode: number, arg = 0): Uint8Array {
  const m = new Uint8Array(8);
  const v = new DataView(m.buffer);
  v.setUint32(0, opcode, true);
  v.setUint32(4, arg, true);
  const [f] = fragmentMessage(m, seq, GameMessageGroup.WeenieQueue, fragSeq);
  const payload = new Uint8Array(FRAGMENT_HEADER_SIZE + f.data.length);
  writeFragment(f, payload, 0);
  return packet(seq, PacketHeaderFlags.BlobFragments | PacketHeaderFlags.EncryptedChecksum, payload);
}

function start(): { conn: ClientConnection; events: ConnectionEvent[] } {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const conn = new ClientConnection('ws://bridge.test');
  const events: ConnectionEvent[] = [];
  conn.on((e) => events.push(e));
  conn.connect('acct', 'pw');
  return { conn, events };
}

/**
 * ACE's answer to a login on `sock`: `resends` LoginRequest resends go out
 * first (2 s apart, the server stalled), then the ConnectRequest and the
 * refusal (or the character list) arrive.
 */
function serverAnswers(sock: FakeWebSocket, resends: number, answer: 'refuse' | 'list', code = CharacterError.ServerCrash1, cookie = 0x11): void {
  sock.open();
  vi.advanceTimersByTime(ClientConnection.LOGIN_RETRY_INTERVAL * resends);
  expect(sock.loginRequests()).toBe(1 + resends);
  sock.receive(connectRequest(cookie));
  // ACE's first sequenced packet after the ConnectRequest is seq 2 (as a captured session).
  sock.receive(answer === 'list' ? message(2, 0, CHARACTER_LIST) : message(2, 0, CHARACTER_ERROR, code));
}

const errors = (events: ConnectionEvent[]) => events.filter((e) => e.type === 'error');
const retries = (events: ConnectionEvent[]) => events.filter((e) => e.type === 'loginRetry');

describe('BUG.ace-login-resend-race — ServerCrash after a resent login', () => {
  it('no resend: retail\'s refusal at once, no fresh login (ACE\'s real "server shutting down")', () => {
    const { events } = start();
    serverAnswers(FakeWebSocket.all[0], 0, 'refuse');
    expect(retries(events)).toHaveLength(0);
    expect(errors(events)).toEqual([expect.objectContaining({ characterError: CharacterError.ServerCrash1, loginRetryScheduled: false })]);
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.all).toHaveLength(1);
  });

  it('a resent login refused: one quiet fresh login on a new socket after LOGIN_REJECT_RETRY_MS, and the list arrives', () => {
    const { events } = start();
    const first = FakeWebSocket.all[0];
    serverAnswers(first, 1, 'refuse');
    expect(retries(events)).toEqual([expect.objectContaining({
      loginRetryReason: 'server_crash_race', characterError: CharacterError.ServerCrash1,
      reconnectAttempt: 1, reconnectMax: 2, reconnectDelaySec: LOGIN_REJECT_RETRY_MS / 1000,
    })]);
    expect(errors(events)).toEqual([expect.objectContaining({ characterError: CharacterError.ServerCrash1, loginRetryScheduled: true })]);
    // The refused socket is let go at once; no 'disconnected' (nothing to resume).
    expect(first.closed).toBe(true);
    expect(events.some((e) => e.type === 'disconnected')).toBe(false);
    // Not before ACE drops the terminated session (2 s after the refusal).
    vi.advanceTimersByTime(LOGIN_REJECT_RETRY_MS - 1);
    expect(FakeWebSocket.all).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.all).toHaveLength(2);
    serverAnswers(FakeWebSocket.all[1], 0, 'list', CharacterError.ServerCrash1, 0x22);
    expect(events.filter((e) => e.type === 'characterList')).toHaveLength(1);
    expect(errors(events)).toHaveLength(1);
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.all).toHaveLength(2);
  });

  it('the fresh login refused again without a resend: retail\'s refusal', () => {
    const { events } = start();
    serverAnswers(FakeWebSocket.all[0], 2, 'refuse');
    vi.advanceTimersByTime(LOGIN_REJECT_RETRY_MS);
    serverAnswers(FakeWebSocket.all[1], 0, 'refuse', CharacterError.ServerCrash1, 0x22);
    expect(retries(events)).toHaveLength(1);
    expect(errors(events).map((e) => e.loginRetryScheduled)).toEqual([true, false]);
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.all).toHaveLength(2);
  });

  it('the budget is two: a third race refusal shows retail\'s refusal', () => {
    const { events } = start();
    for (let i = 0; i <= MAX_SERVER_CRASH_RACE_RETRIES; i++) {
      serverAnswers(FakeWebSocket.all[i], 1, 'refuse', CharacterError.ServerCrash1, 0x11 + i);
      vi.advanceTimersByTime(LOGIN_REJECT_RETRY_MS);
    }
    expect(retries(events).map((e) => e.reconnectAttempt)).toEqual([1, 2]);
    expect(errors(events).map((e) => e.loginRetryScheduled)).toEqual([true, true, false]);
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.all).toHaveLength(MAX_SERVER_CRASH_RACE_RETRIES + 1);
  });

  it('ServerCrash2 (0x08) likewise', () => {
    const { events } = start();
    serverAnswers(FakeWebSocket.all[0], 1, 'refuse', CharacterError.ServerCrash2);
    expect(retries(events)).toEqual([expect.objectContaining({ loginRetryReason: 'server_crash_race', characterError: CharacterError.ServerCrash2 })]);
    vi.advanceTimersByTime(LOGIN_REJECT_RETRY_MS);
    expect(FakeWebSocket.all).toHaveLength(2);
  });

  it('after the character list (a session ACE ended later): no retry, retail\'s refusal', () => {
    const { events } = start();
    const sock = FakeWebSocket.all[0];
    serverAnswers(sock, 1, 'list');
    sock.receive(message(3, 1, CHARACTER_ERROR, CharacterError.ServerCrash1));
    expect(retries(events)).toHaveLength(0);
    expect(errors(events)).toEqual([expect.objectContaining({ characterError: CharacterError.ServerCrash1, loginRetryScheduled: false })]);
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.all).toHaveLength(1);
  });

  it('its own budget: the "account in use" retry\'s budget is untouched, and each page-level login (a resume attempt) gets two', () => {
    const { conn, events } = start();
    const internals = conn as unknown as { loginRejectRetryAttempts: number };
    serverAnswers(FakeWebSocket.all[0], 1, 'refuse');
    vi.advanceTimersByTime(LOGIN_REJECT_RETRY_MS);
    serverAnswers(FakeWebSocket.all[1], 1, 'refuse', CharacterError.ServerCrash1, 0x22);
    expect(internals.loginRejectRetryAttempts).toBe(0);
    // The page's next attempt (a resume's) starts a new login with a whole budget, not the rest of this one.
    vi.advanceTimersByTime(LOGIN_REJECT_RETRY_MS);
    serverAnswers(FakeWebSocket.all[2], 1, 'refuse', CharacterError.ServerCrash1, 0x33);
    expect(errors(events).at(-1)).toMatchObject({ loginRetryScheduled: false });
    conn.connect('acct', 'pw');
    serverAnswers(FakeWebSocket.all[3], 1, 'refuse', CharacterError.ServerCrash1, 0x44);
    expect(retries(events).at(-1)).toMatchObject({ loginRetryReason: 'server_crash_race', reconnectAttempt: 1 });
    // A stale-session refusal on the next socket still has its own 40.
    vi.advanceTimersByTime(LOGIN_REJECT_RETRY_MS);
    serverAnswers(FakeWebSocket.all[4], 0, 'refuse', CharacterError.Logon, 0x55);
    expect(retries(events).at(-1)).toMatchObject({ loginRetryReason: 'stale_session', reconnectAttempt: 1, reconnectMax: ClientConnection.MAX_LOGIN_REJECT_RETRIES });
  });

  it('telemetry: login_retry carries retry=server_crash_race with the code, and the bridge keeps it', () => {
    const sent: PreworldEvent[] = [];
    const r = new PreworldReporter({
      endpoint: 'http://x/client-preworld', build: 'eb3bcb5e', era: () => 'end-of-retail', server: () => '394c58d0-885d-466b-b17f-d7e0b96fe3e2',
      screen: () => 'connecting', chargenStep: () => null, now: () => 10_000, trace: 'feedc0de12345678',
      send: (_u, raw) => { sent.push(JSON.parse(raw) as PreworldEvent); },
    });
    r.loginStarted();
    r.loginRetry({ characterError: CharacterError.ServerCrash1 }, 'ServerCrash1', 1, 'server_crash_race');
    expect(LOGIN_RETRY_KINDS).toContain('server_crash_race');
    expect(sent[0]).toMatchObject({ outcome: 'login_retry', retry: 'server_crash_race', count: 1, code: 4 });
    expect(sanitizeClientPreworld(sent[0])).toMatchObject({ outcome: 'login_retry', retry: 'server_crash_race', count: 1, code: 4, token: 'ServerCrash1' });
  });
});
