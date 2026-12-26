/**
 * UX.slow-server-waiting-line — a server slow to answer a login gets a line
 * under the connecting screen's Please Wait (session/SlowServerLine.ts), in
 * every era, driven by the real connections (ClientConnection for ACE /
 * ClassicACE / GDL / GDLE, Connection1999 for AC1999) and shown through the
 * real GameUI wait dialog. Other lines win; refusals and timeouts are untouched.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import {
  ClientConnection, PacketHeaderFlags, type PacketHeaderData, PACKET_HEADER_SIZE, writePacketHeader,
  fragmentMessage, writeFragment, FRAGMENT_HEADER_SIZE, GameMessageGroup, type ConnectionEvent,
} from '@ac/network';
import { Connection1999, VERSION_1999 } from '../packages/network/src/era1999/Connection1999.js';
import { buildPacket1999, F1999 } from '../packages/network/src/era1999/Packet1999.js';
import {
  SlowServerLine, SLOW_SERVER_LINE_MS, SLOW_ANSWER_TEXT, SLOW_LIST_TEXT, SLOW_ELSEWHERE_MS, SLOW_ELSEWHERE_TEXT,
} from '../packages/renderer/src/session/SlowServerLine.js';
import { Ac1999PatchProgress } from '../packages/renderer/src/era/Ac1999PatchProgress.js';
import { staleSessionWaitText } from '../packages/renderer/src/session/RefusalRoute.js';
import { LoginHolderWait, LOGIN_HOLDER_LEAVING_STATUS } from '../packages/renderer/src/session/LoginHolder.js';
import {
  accountLikelyOnlineElsewhere, loginFailureText, ACCOUNT_ONLINE_ELSEWHERE_HINT, type World,
} from '../packages/renderer/src/launcher/worldDirectory.js';
import { netErrorNotice } from '../packages/renderer/src/ui/ConnectionNotices.js';
import { PreworldReporter } from '../packages/renderer/src/telemetry/PreworldReporter.js';
import { sanitizeClientPreworld } from '../services/ws-tcp-bridge/src/clientPreworld.js';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';

// ── fakes ────────────────────────────────────────────────────────────────────

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static sockets: FakeSocket[] = [];
  readyState = 0;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: ArrayBuffer | string }) => void) | null = null;
  onclose: ((ev?: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) { FakeSocket.sockets.push(this); }
  send(): void { /* scripted server */ }
  close(): void { this.readyState = 3; }
  open(): void { this.readyState = 1; this.onopen?.(); }
  deliver(b: Uint8Array): void { this.onmessage?.({ data: b.slice().buffer }); }
}
const lastSocket = (): FakeSocket => FakeSocket.sockets[FakeSocket.sockets.length - 1];

function packet(seq: number, flags: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const buf = new Uint8Array(PACKET_HEADER_SIZE + payload.length);
  const header: PacketHeaderData = { sequence: seq, flags, checksum: 0, id: 0xB, time: 0, size: payload.length, iteration: 1 };
  writePacketHeader(header, buf, 0);
  buf.set(payload, PACKET_HEADER_SIZE);
  return buf;
}
/** ACE's ConnectRequest: the server answered the login. */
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
function opcodePacket(seq: number, opcode: number): Uint8Array {
  const msg = new Uint8Array(8);
  new DataView(msg.buffer).setUint32(0, opcode, true);
  const [frag] = fragmentMessage(msg, seq, GameMessageGroup.WeenieQueue, 0);
  const payload = new Uint8Array(FRAGMENT_HEADER_SIZE + frag.data.length);
  writeFragment(frag, payload, 0);
  return packet(seq, PacketHeaderFlags.BlobFragments, payload);
}
/** The AC1999 connect grant (0x202): the server answered the login. */
function grant1999(): Uint8Array {
  const vb = new TextEncoder().encode(VERSION_1999);
  const body = new Uint8Array(16 + 4 + 4 + vb.length + 8);
  const v = new DataView(body.buffer);
  v.setUint32(16, 3, true);
  v.setUint32(20, vb.length, true);
  body.set(vb, 24);
  return buildPacket1999({ sequence: 0, flags: F1999.Connect | F1999.Checksum, recipient: 0x0b, time: 0, body });
}
/** The real AC1999 server's side of a login (tests/fixtures/ac1999-session-001.jsonl.gz, as verify-ac1999-connection.ts). */
const s2c1999: Uint8Array[] = gunzipSync(readFileSync(resolve(__dirname, 'fixtures', 'ac1999-session-001.jsonl.gz')))
  .toString().trim().split('\n').map((l) => JSON.parse(l))
  .filter((j) => j.d === 's2c').map((j) => new Uint8Array(Buffer.from(j.b, 'base64')));

/** The connecting screen's status line, as GameUI keeps it, with main.ts's wiring. */
interface Screen { status: string | null; shown: boolean }
function wire(screen: Screen, accountLikelyElsewhere: () => boolean = () => false): SlowServerLine {
  return new SlowServerLine({
    getStatus: () => (screen.shown ? screen.status : null),
    setStatus: (t) => { screen.status = t; },
    screenShown: () => screen.shown,
    accountLikelyElsewhere,
    schedule: (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    now: () => Date.now(),
  });
}
/** main.ts: connect() goes through reportConnectAttempts → begin(); every session event → onConnectionEvent. */
function attach<C extends { connect(a: string, p: string): void; on(l: (e: ConnectionEvent) => void): unknown }>(conn: C, line: SlowServerLine): ConnectionEvent[] {
  const events: ConnectionEvent[] = [];
  const raw = conn.connect.bind(conn);
  conn.connect = (a, p) => { line.begin(); raw(a, p); };
  conn.on((e) => { events.push(e); line.onConnectionEvent(e); });
  return events;
}

const g = globalThis as { WebSocket?: unknown };
let savedWs: unknown;
beforeAll(() => { savedWs = g.WebSocket; g.WebSocket = FakeSocket; });
afterAll(() => { g.WebSocket = savedWs; });
afterEach(() => { FakeSocket.sockets = []; vi.useRealTimers(); vi.restoreAllMocks(); });
const quiet = (): void => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
};

// ── the line's rules ─────────────────────────────────────────────────────────

describe('SlowServerLine — when it shows and what it says', () => {
  it('nothing for a normal login; the answer line after 4 s of silence; the list line once answered; gone on the list', () => {
    vi.useFakeTimers();
    const screen: Screen = { status: null, shown: true };
    const line = wire(screen);

    // A normal login: answered and listed inside the threshold, nothing ever shows.
    line.begin();
    vi.advanceTimersByTime(300);
    line.onConnectionEvent({ type: 'handshakeComplete' });
    vi.advanceTimersByTime(400);
    line.onConnectionEvent({ type: 'characterList' });
    vi.advanceTimersByTime(10_000);
    expect(screen.status).toBeNull();
    expect(line.report()).toBeNull();

    // A silent server.
    line.begin();
    vi.advanceTimersByTime(SLOW_SERVER_LINE_MS - 1);
    expect(screen.status).toBeNull();
    vi.advanceTimersByTime(1);
    expect(screen.status).toBe(SLOW_ANSWER_TEXT);
    expect(line.showing).toBe('answer');
    // It answers: the line says so at once.
    vi.advanceTimersByTime(2000);
    line.onConnectionEvent({ type: 'handshakeComplete' });
    expect(screen.status).toBe(SLOW_LIST_TEXT);
    vi.advanceTimersByTime(1000);
    expect(line.report()).toEqual({ kind: 'list', shownMs: 3000, showing: true });
    line.onConnectionEvent({ type: 'characterList' });
    expect(screen.status).toBeNull();
    expect(line.report()).toEqual({ kind: 'list', shownMs: 3000, showing: false });
    // The next attempt starts clean.
    line.begin();
    expect(line.report()).toBeNull();
  });

  it('answered quickly, list late (an AC1999 or slow GDLE list): the list line at 4 s', () => {
    vi.useFakeTimers();
    const screen: Screen = { status: null, shown: true };
    const line = wire(screen);
    line.begin();
    vi.advanceTimersByTime(200);
    line.onConnectionEvent({ type: 'handshakeComplete' });
    vi.advanceTimersByTime(SLOW_SERVER_LINE_MS);
    expect(screen.status).toBe(SLOW_LIST_TEXT);
  });

  it('a refusal or a closed session takes it down and nothing else (the dialog / timeout is the connection\'s, unchanged)', () => {
    vi.useFakeTimers();
    for (const end of ['error', 'disconnected']) {
      const screen: Screen = { status: null, shown: true };
      const line = wire(screen);
      line.begin();
      vi.advanceTimersByTime(SLOW_SERVER_LINE_MS + 500);
      expect(screen.status).toBe(SLOW_ANSWER_TEXT);
      line.onConnectionEvent({ type: end });
      expect(screen.status).toBeNull();
      expect(line.report()).toEqual({ kind: 'answer', shownMs: 500, showing: false });
      // An ended attempt never brings the line back.
      vi.advanceTimersByTime(60_000);
      expect(screen.status).toBeNull();
    }
  });

  it('a quiet retry under the line keeps it (as unanswered again) instead of blinking it out', () => {
    vi.useFakeTimers();
    const screen: Screen = { status: null, shown: true };
    const line = wire(screen);
    line.begin();
    vi.advanceTimersByTime(SLOW_SERVER_LINE_MS);
    line.onConnectionEvent({ type: 'handshakeComplete' });
    expect(screen.status).toBe(SLOW_LIST_TEXT);
    // A resume's next attempt: connect() again with the line up.
    line.begin();
    expect(screen.status).toBe(SLOW_ANSWER_TEXT);
    expect(line.report()?.showing).toBe(true);
  });

  it('not on the connecting screen (a resume waiting its delay off it, the launcher): nothing is written', () => {
    vi.useFakeTimers();
    const screen: Screen = { status: null, shown: false };
    const line = wire(screen);
    line.begin();
    vi.advanceTimersByTime(30_000);
    expect(screen.status).toBeNull();
  });
});

describe('SlowServerLine — precedence: every other connecting-screen line wins', () => {
  it('the stale-session retry line up first: this one stays out, and never clears it', () => {
    vi.useFakeTimers();
    const screen: Screen = { status: null, shown: true };
    const line = wire(screen);
    line.begin();
    screen.status = staleSessionWaitText(1, 40);
    vi.advanceTimersByTime(SLOW_SERVER_LINE_MS * 3);
    expect(screen.status).toBe(staleSessionWaitText(1, 40));
    line.onConnectionEvent({ type: 'characterList' });
    expect(screen.status).toBe(staleSessionWaitText(1, 40));
  });

  it('a LoginHolder status (or any line) written over it: answer / list / end never touch that line', () => {
    vi.useFakeTimers();
    const screen: Screen = { status: null, shown: true };
    const line = wire(screen);
    line.begin();
    vi.advanceTimersByTime(SLOW_SERVER_LINE_MS);
    expect(screen.status).toBe(SLOW_ANSWER_TEXT);
    screen.status = 'Logging out the other tab…';
    line.onConnectionEvent({ type: 'handshakeComplete' });
    expect(screen.status).toBe('Logging out the other tab…');
    line.begin();
    expect(screen.status).toBe('Logging out the other tab…');
    line.onConnectionEvent({ type: 'error' });
    expect(screen.status).toBe('Logging out the other tab…');
  });

  it('AC1999 DAT push: its progress line replaces the list line, and the list does not clear "Patching Done!"', () => {
    vi.useFakeTimers();
    const screen: Screen = { status: null, shown: true };
    const line = wire(screen);
    const push = new Ac1999PatchProgress();
    line.begin();
    line.onConnectionEvent({ type: 'handshakeComplete' });
    vi.advanceTimersByTime(SLOW_SERVER_LINE_MS);
    expect(screen.status).toBe(SLOW_LIST_TEXT);
    screen.status = push.onProgress({ files: 3, filesDone: 0, bytes: 700 * 1024, bytesDone: 0 });
    expect(screen.status).toBe('Patching data...');
    screen.status = push.onProgress({ files: 3, filesDone: 1, bytes: 700 * 1024, bytesDone: 175 * 1024 });
    screen.status = push.onFinished();
    line.onConnectionEvent({ type: 'characterList' });
    expect(screen.status).toBe('Patching Done!');
  });
});

// ── each era's connection ────────────────────────────────────────────────────

describe('SlowServerLine — driven by each era\'s real connection', () => {
  it('ClientConnection (ACE / ClassicACE / GDL / GDLE): unanswered login → answer line; ConnectRequest → list line; CharacterList clears', () => {
    vi.useFakeTimers();
    quiet();
    const screen: Screen = { status: null, shown: true };
    const line = wire(screen);
    const conn = new ClientConnection('wss://bridge.example/connect?server=coldeve');
    const events = attach(conn, line);
    conn.connect('jake', 'pw');
    lastSocket().open();
    vi.advanceTimersByTime(SLOW_SERVER_LINE_MS);
    expect(screen.status).toBe(SLOW_ANSWER_TEXT);
    // The login resends keep going and the silent-login signal still fires, as before.
    vi.advanceTimersByTime(2000);
    expect(events.some((e) => e.type === 'loginUnanswered')).toBe(true);
    expect(screen.status).toBe(SLOW_ANSWER_TEXT);
    lastSocket().deliver(connectRequest());
    expect(screen.status).toBe(SLOW_LIST_TEXT);
    lastSocket().deliver(opcodePacket(2, 0xF658));
    expect(events.some((e) => e.type === 'characterList')).toBe(true);
    expect(screen.status).toBeNull();
    conn.disconnect();
  });

  it('ClientConnection: a server that never answers still ends in ClientTimedOutServer, and the line goes with it', () => {
    vi.useFakeTimers();
    quiet();
    const screen: Screen = { status: null, shown: true };
    const line = wire(screen);
    const conn = new ClientConnection('wss://bridge.example/connect?server=coldeve');
    const events = attach(conn, line);
    conn.connect('jake', 'pw');
    lastSocket().open();
    vi.advanceTimersByTime(SLOW_SERVER_LINE_MS);
    expect(screen.status).toBe(SLOW_ANSWER_TEXT);
    vi.advanceTimersByTime(120_000);
    const err = events.find((e) => e.type === 'error');
    expect(err?.netErrorId).toBe('ID_ConnectionError_ClientTimedOutServer');
    expect(screen.status).toBeNull();
    expect(line.report()).toMatchObject({ kind: 'answer', showing: false });
    conn.disconnect();
  });

  it('ClientConnection: a bridge socket that never opens shows the line, then the CantSocket error as before', () => {
    vi.useFakeTimers();
    quiet();
    const screen: Screen = { status: null, shown: true };
    const line = wire(screen);
    const conn = new ClientConnection('wss://bridge.example/connect?server=coldeve');
    const events = attach(conn, line);
    conn.connect('jake', 'pw');
    vi.advanceTimersByTime(SLOW_SERVER_LINE_MS);
    expect(screen.status).toBe(SLOW_ANSWER_TEXT);
    vi.advanceTimersByTime(20_000);
    expect(events.find((e) => e.type === 'error')?.netErrorId).toBe('ID_NetError_CantSocket');
    expect(screen.status).toBeNull();
    conn.disconnect();
  });

  it('Connection1999 (AC1999, the real server\'s recorded login): unanswered → answer line; the grant → list line; the list clears', () => {
    vi.useFakeTimers();
    quiet();
    const screen: Screen = { status: null, shown: true };
    const line = wire(screen);
    const conn = new Connection1999('ws://bridge');
    conn.datIterations = { portal: 102, cell: 67, language: 0 };
    const events = attach(conn, line);
    conn.connect('acjsdbja', 'acjsdbja');
    const sock = lastSocket();
    sock.open();
    vi.advanceTimersByTime(SLOW_SERVER_LINE_MS);
    expect(screen.status).toBe(SLOW_ANSWER_TEXT);
    let sawListLine = false;
    for (const b of s2c1999) {
      sock.deliver(b);
      if (events.some((e) => e.type === 'handshakeComplete') && !events.some((e) => e.type === 'characterList')) {
        if (screen.status === SLOW_LIST_TEXT) sawListLine = true;
      }
      if (events.some((e) => e.type === 'characterList')) break;
    }
    expect(sawListLine).toBe(true);
    expect(events.some((e) => e.type === 'characterList')).toBe(true);
    expect(screen.status).toBeNull();
    conn.disconnect();
  });

  it('Connection1999: granted at once, list held by the DAT push: the list line at 4 s', () => {
    vi.useFakeTimers();
    quiet();
    const screen: Screen = { status: null, shown: true };
    const line = wire(screen);
    const conn = new Connection1999('wss://bridge.example/connect?server=ac1999');
    attach(conn, line);
    conn.connect('jake', 'pw');
    lastSocket().open();
    lastSocket().deliver(grant1999());
    expect(screen.status).toBeNull();
    vi.advanceTimersByTime(SLOW_SERVER_LINE_MS);
    expect(screen.status).toBe(SLOW_LIST_TEXT);
    conn.disconnect();
  });
});

// ── UX.gdl-silent-login-line ─────────────────────────────────────────────────

function world(emu: string | null, extra: Partial<World> = {}): World {
  return {
    id: 'w', name: 'Seedsow', emu, type: null, description: '', website: null, discord: null,
    online: true, population: null, compat: 'ok', compatNote: null, compatReason: null,
    registration: null, registrationUrl: null, kind: 'listed', era: 'classic-dereth-1-0', ...extra,
  };
}

/** main.ts's wiring: the real connection, the real LoginHolderWait, the real decision, a server that never answers. */
function silentLogin(w: World | null, opts: { resuming?: boolean; holder?: boolean; conn?: 'ac1999' } = {}) {
  vi.useFakeTimers();
  quiet();
  const screen: Screen = { status: null, shown: true };
  const conn = opts.conn === 'ac1999' ? new Connection1999('wss://bridge.example/c') : new ClientConnection('wss://bridge.example/c');
  const wait = new LoginHolderWait({
    resuming: () => !!opts.resuming,
    queryHolders: () => Promise.resolve(opts.holder ? [{ tab: 'a', character: 'Alt', sameAccount: true }] : []),
    requestLogout: () => true, confirm: () => () => {}, login: () => {},
    schedule: (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    setStatus: (t) => { screen.status = t; }, refuse: () => {}, stillWaiting: () => true,
  });
  const context = () => ({ silentUnansweredNoTab: wait.silentUnansweredNoTab });
  const line = wire(screen, () => accountLikelyOnlineElsewhere(w, context()));
  const events = attach(conn as ClientConnection, line);
  conn.on((e: ConnectionEvent) => { if (e.type === 'loginUnanswered') wait.onUnanswered('Player already logged on'); });
  conn.connect('jake', 'pw');
  /** What the timeout dialog would say for this login now (main.ts raiseNetError). */
  const dialog = (): string => loginFailureText(netErrorNotice('ID_ConnectionError_ClientTimedOutServer'), w, false, 'jake', null, context());
  return { screen, conn, line, events, dialog };
}

describe('SlowServerLine — a GDL / GDLE login left in silence names the account online elsewhere', () => {
  for (const emu of ['GDL', 'GDLE']) {
    it(`${emu}, no tab holds it: the answer line, the longer one 12 s after the login went out, gone at the 40 s timeout`, async () => {
      const { screen, conn, line, events, dialog } = silentLogin(world(emu));
      lastSocket().open();
      await vi.advanceTimersByTimeAsync(SLOW_ELSEWHERE_MS - 1);
      expect(screen.status).toBe(SLOW_ANSWER_TEXT);
      await vi.advanceTimersByTimeAsync(1);
      expect(screen.status).toBe(SLOW_ELSEWHERE_TEXT);
      // Shown since 4 s: the time covers both wordings.
      expect(line.report()).toEqual({ kind: 'elsewhere', shownMs: SLOW_ELSEWHERE_MS - SLOW_SERVER_LINE_MS, showing: true });
      expect(dialog()).toContain(ACCOUNT_ONLINE_ELSEWHERE_HINT);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(events.find((e) => e.type === 'error')?.netErrorId).toBe('ID_ConnectionError_ClientTimedOutServer');
      expect(screen.status).toBeNull();
      expect(line.report()).toMatchObject({ kind: 'elsewhere', showing: false });
      conn.disconnect();
    });
  }

  it('the server answers after it: the list line, then nothing', async () => {
    const { screen, conn } = silentLogin(world('GDL'));
    lastSocket().open();
    await vi.advanceTimersByTimeAsync(SLOW_ELSEWHERE_MS + 1000);
    expect(screen.status).toBe(SLOW_ELSEWHERE_TEXT);
    lastSocket().deliver(connectRequest());
    expect(screen.status).toBe(SLOW_LIST_TEXT);
    lastSocket().deliver(opcodePacket(2, 0xF658));
    expect(screen.status).toBeNull();
    conn.disconnect();
  });

  it('answered before 12 s, the list late: never the longer line', async () => {
    const { screen, conn } = silentLogin(world('GDL'));
    lastSocket().open();
    await vi.advanceTimersByTimeAsync(6000);
    lastSocket().deliver(connectRequest());
    await vi.advanceTimersByTimeAsync(SLOW_ELSEWHERE_MS);
    expect(screen.status).toBe(SLOW_LIST_TEXT);
    conn.disconnect();
  });

  it('a socket slow to open is not the server\'s silence: 12 s run from the login going out', async () => {
    const { screen, conn } = silentLogin(world('GDL'));
    await vi.advanceTimersByTimeAsync(10_000);
    lastSocket().open();
    await vi.advanceTimersByTimeAsync(SLOW_ELSEWHERE_MS - 1);
    expect(screen.status).toBe(SLOW_ANSWER_TEXT);
    await vi.advanceTimersByTimeAsync(1);
    expect(screen.status).toBe(SLOW_ELSEWHERE_TEXT);
    conn.disconnect();
  });

  // Everywhere the timeout dialog has no such hint, the line stays as it was.
  const unchanged: [string, World | null, Parameters<typeof silentLogin>[1]?][] = [
    ['ACE', world('ACE')],
    ['ClassicACE', world('ClassicACE')],
    ['AC1999', world('AC1999', { era: 'ac1999-retail' }), { conn: 'ac1999' }],
    ['a URL login (no launcher world)', null],
    ['a Custom… world', world(null, { kind: 'custom' })],
    ['a register-first GDLE world', world('GDLE', { registrationUrl: 'https://reefcull.example/register' })],
    ['a GDL world the directory knows is down', world('GDL', { online: false })],
    ['a resume of our own dropped session on GDL', world('GDL'), { resuming: true }],
    ['a tab of this browser holding the account on GDL (it gets the offer)', world('GDL'), { holder: true }],
  ];
  for (const [name, w, opts] of unchanged) {
    it(`${name}: "${SLOW_ANSWER_TEXT}" for the whole wait, as the dialog has no such hint`, async () => {
      const { screen, conn, dialog } = silentLogin(w, opts);
      lastSocket().open();
      await vi.advanceTimersByTimeAsync(SLOW_SERVER_LINE_MS);
      for (let s = 0; s < 34; s++) {
        expect(screen.status).toBe(SLOW_ANSWER_TEXT);
        await vi.advanceTimersByTimeAsync(1000);
      }
      expect(dialog()).not.toContain(ACCOUNT_ONLINE_ELSEWHERE_HINT);
      conn.disconnect();
    });
  }

  it('a quiet retry starts its own 12 s: back to the answer line, then the longer one again', () => {
    vi.useFakeTimers();
    const screen: Screen = { status: null, shown: true };
    const line = wire(screen, () => true);
    line.begin();
    line.onConnectionEvent({ type: 'connected' });
    vi.advanceTimersByTime(SLOW_ELSEWHERE_MS);
    expect(screen.status).toBe(SLOW_ELSEWHERE_TEXT);
    line.begin();
    expect(screen.status).toBe(SLOW_ANSWER_TEXT);
    line.onConnectionEvent({ type: 'connected' });
    vi.advanceTimersByTime(SLOW_ELSEWHERE_MS - 1);
    expect(screen.status).toBe(SLOW_ANSWER_TEXT);
    vi.advanceTimersByTime(1);
    expect(screen.status).toBe(SLOW_ELSEWHERE_TEXT);
  });

  it('another line up at 12 s keeps its place, and an ended attempt never brings the longer line', () => {
    vi.useFakeTimers();
    const screen: Screen = { status: null, shown: true };
    const line = wire(screen, () => true);
    line.begin();
    line.onConnectionEvent({ type: 'connected' });
    vi.advanceTimersByTime(SLOW_SERVER_LINE_MS);
    screen.status = LOGIN_HOLDER_LEAVING_STATUS;
    vi.advanceTimersByTime(30_000);
    expect(screen.status).toBe(LOGIN_HOLDER_LEAVING_STATUS);
    screen.status = null;
    line.begin();
    line.onConnectionEvent({ type: 'connected' });
    vi.advanceTimersByTime(SLOW_SERVER_LINE_MS + 1000);
    line.onConnectionEvent({ type: 'error' });
    vi.advanceTimersByTime(60_000);
    expect(screen.status).toBeNull();
  });
});

// ── telemetry ────────────────────────────────────────────────────────────────

describe('SlowServerLine — telemetry on the pre-world events', () => {
  it('page_left while it shows, char_list / login_refused after; the bridge keeps the fields; none without the line', () => {
    let now = 50_000;
    const sent: unknown[] = [];
    let screenName: 'connecting' | 'char-select' = 'connecting';
    const r = new PreworldReporter({
      endpoint: 'https://bridge.example/client-preworld', build: 'abc1234', era: () => 'eor', server: () => 'coldeve',
      screen: () => screenName, now: () => now, trace: 'feedc0de12345678', send: (_u, raw) => sent.push(JSON.parse(raw)),
    });
    let read: { kind: 'answer' | 'elsewhere' | 'list'; shownMs: number; showing: boolean } | null = null;
    r.setSlowServerLine(() => read);

    r.pageHidden();
    expect(sanitizeClientPreworld(sent.pop())).not.toHaveProperty('slowLine');

    read = { kind: 'answer', shownMs: 4200, showing: true };
    r.connectionError({ netErrorId: 'ID_ConnectionError_ClientTimedOutServer' }, 'ID_ConnectionError_ClientTimedOutServer');
    expect(sanitizeClientPreworld(sent.pop())).toMatchObject({ outcome: 'connect_failed', slowLine: 'answer', slowLineShownMs: 4200 });
    // UX.gdl-silent-login-line — the longer wording has its own value.
    read = { kind: 'elsewhere', shownMs: 36_000, showing: false };
    r.connectionError({ netErrorId: 'ID_ConnectionError_ClientTimedOutServer' }, 'ID_ConnectionError_ClientTimedOutServer');
    expect(sanitizeClientPreworld(sent.pop())).toMatchObject({ outcome: 'connect_failed', slowLine: 'elsewhere', slowLineShownMs: 36_000 });

    read = { kind: 'list', shownMs: 9000, showing: false };
    screenName = 'char-select';
    now += 1000;
    r.characterList(2);
    expect(sanitizeClientPreworld(sent.pop())).toMatchObject({ outcome: 'char_list', slowLine: 'list', slowLineShownMs: 9000 });
    // After the list, leaving the page does not claim a line that is no longer up.
    r.pageHidden();
    expect(sanitizeClientPreworld(sent.pop())).not.toHaveProperty('slowLine');

    // Leaving while it shows.
    screenName = 'connecting';
    read = { kind: 'answer', shownMs: 8100, showing: true };
    r.pageLeft();
    expect(sanitizeClientPreworld(sent.pop())).toMatchObject({ outcome: 'page_left', slowLine: 'answer', slowLineShownMs: 8100 });
  });

  it('the bridge drops a malformed field and keeps it off outcomes that do not carry it', () => {
    expect(sanitizeClientPreworld({ outcome: 'char_list', slowLine: 'nope', slowLineShownMs: 10 })).not.toHaveProperty('slowLine');
    expect(sanitizeClientPreworld({ outcome: 'char_list', slowLine: 'answer', slowLineShownMs: -1 })).not.toHaveProperty('slowLine');
    expect(sanitizeClientPreworld({ outcome: 'enter_ok', slowLine: 'answer', slowLineShownMs: 10 })).not.toHaveProperty('slowLine');
    expect(sanitizeClientPreworld({ outcome: 'dropped', slowLine: 'answer', slowLineShownMs: 10 })).toMatchObject({ slowLine: 'answer', slowLineShownMs: 10 });
  });
});

// ── the real wait dialog ─────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1920, innerHeight: 1080 });
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'requestAnimationFrame'] as const;

describe('SlowServerLine — under the real GameUI Please Wait', () => {
  const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};
  beforeAll(() => { installDomGlobals(domWindow, DOM_GLOBALS, saved, 'functions'); });
  afterAll(() => { restoreDomGlobals(DOM_GLOBALS, saved); });

  it('appears in the one wait dialog under Please Wait, changes wording in place, and the character list removes it', async () => {
    vi.useFakeTimers();
    const mod = await import('../packages/renderer/src/ui/GameUI.js');
    domWindow.document.body.innerHTML = '';
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const ui = new mod.GameUI(container);
    const waitText = (): string => (domWindow.document.querySelector('#charsel-pleasewait') as HTMLElement | null)?.innerHTML ?? '';
    const line = new SlowServerLine({
      getStatus: () => ui.connectingStatusText,
      setStatus: (t) => ui.setConnectingStatus(t),
      screenShown: () => ui.connectingScreenShown,
      accountLikelyElsewhere: () => true,
      schedule: (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
      now: () => Date.now(),
    });
    ui.showConnectingScreen();
    line.begin();
    expect(waitText()).toContain('Please Wait');
    expect(waitText()).not.toContain('Waiting for the server');
    vi.advanceTimersByTime(SLOW_SERVER_LINE_MS);
    expect(domWindow.document.querySelectorAll('#charsel-pleasewait').length).toBe(1);
    expect(waitText()).toContain('Please Wait');
    expect(waitText()).toContain('Waiting for the server to answer');
    // UX.gdl-silent-login-line — the longer wording replaces it in the same dialog.
    line.onConnectionEvent({ type: 'connected' });
    vi.advanceTimersByTime(SLOW_ELSEWHERE_MS);
    expect(domWindow.document.querySelectorAll('#charsel-pleasewait').length).toBe(1);
    expect(waitText()).toContain('Please Wait');
    expect(waitText()).toContain('logged in somewhere else');
    line.onConnectionEvent({ type: 'handshakeComplete' });
    expect(waitText()).toContain('send your characters');
    line.onConnectionEvent({ type: 'characterList' });
    ui.showCharacterSelect([{ id: '1', name: 'Alpha', level: 1, heritage: 1, gender: 1, location: '', lastPlayed: 0 }], 11);
    expect(domWindow.document.querySelector('#charsel-pleasewait')).toBeNull();
    expect(ui.connectingStatusText).toBeNull();
  });
});
