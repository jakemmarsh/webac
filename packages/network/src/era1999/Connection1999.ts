/**
 * Connection1999 — a session with a 1999-protocol server (AC1999), behind the
 * same NetConnection surface and ConnectionEvents as ClientConnection, so the
 * page cannot tell the two apart (docs/ac1999-support-scope.md Phase 3). It
 * runs the 1999 transport (Packet1999, Login1999) over the same WebSocket
 * bridge, and the Adapter1999 translates every message both ways, so the page
 * only ever sees end-of-retail messages.
 *
 * Session, measured against the real client (tests/fixtures/ac1999-session-001.jsonl.gz):
 *  1. LoginRequest (seq 1, flags 0x2, recipient 0), resent until answered.
 *  2. Grant 0x202 + body → our slot (the recipient we stamp), version check, ack with a bare 0x202.
 *  3. ServerSwitch 0x102 → answer a bare 0x102 (its 8-byte body is ignored).
 *  4. Sequenced server packets: options (0x4000 ack, 0x1000000 time) and 0x800 fragments, applied in
 *     sequence order; holes are asked for with 0x8 lists at most every 250 ms.
 *  5. The server's bare 0x202 keepalive (every 5 s) is answered with a bare 0x202.
 *  6. Our data: 0x802, a flow word, fragments (group 6 login / 5 actions), ISAAC-keyed checksum.
 *
 * Resends. The AC1999 server answers our data with a 0x8 list naming the last
 * sequence it processed (it uses "resend these" as its ack, PacketController.cpp
 * SendAckSequence), and the same list shape for a real gap (ThinkInbound: the
 * first sequence it is missing, then the other holes). So every sequence below
 * the lowest named is received (dropped from our cache), and which packet the
 * server is asking for is read from the lists themselves (askedByServerLists):
 * those go again at once. The server applies our packets strictly in order and
 * asks for a hole at most once a second, so a request left unanswered costs a
 * second in which nothing we send takes effect (BUG.ac1999-uplink-hole-stall).
 * A named sequence with no such evidence (an ack) is resent only once it is a
 * second old, and our oldest unacked packet goes again every half second
 * (UNACKED_RESEND_MS). The real client resends everything every frame instead
 * (LoginComplete ×872 in one session); we don't copy that.
 */
import { characterErrorMessage } from '@ac/shared';
import {
  parseAgentCall, parsePairingReply, parseRelayLinkNotice, parseRoutinesGrant, probeBridgeHealth, routinesAnswerEvents, type BridgeHealth, type ConnectionEvent, type ConnectionListener,
} from '../ClientConnection.js';
import type { GameMessageGroup } from '../GameMessageGroup.js';
import { EOR_LOGIN_PROFILE, loginWireCredentials, type LoginProfile } from '../LoginProfile.js';
import {
  buildCharacterLogOff, deserializeMessage, parseCharacterCreateResponse, parseCharacterRestoreResponse, parseCreateObject, parseServerName,
} from '../MessageSerializer.js';
import { GameMessageOpcode } from '../GameMessageOpcode.js';
import { ISAAC } from '../ISAAC.js';
import type { NetConnection } from '../NetWorker.js';
import { type NetDiagnostics, TxRing, hex32, messageLabel, msAgo, stallDiagnostics } from '../NetDiagnostics.js';
import type { DisconnectCause } from '../ClientConnection.js';
import { bridgeRefusalFromClose, bridgeRefusalPerAddress } from '../BridgeRefusal.js';
import { SocketHandover, HandoverHold, type HandoverResult, type HandoverSocket } from '../SocketHandover.js';
import { armOpenTimeout, WS_OPEN_TIMEOUT_MS } from '../WsOpenTimeout.js';
import { Adapter1999, Group1999 } from './Adapter1999.js';
import { codecs1999 } from './codecs/index.js';
import { parseCharSelectNews } from './codecs/CharSelect1999.js';
import { buildLoginBody1999, readGrant1999 } from './Login1999.js';
import { ThreadStallClock, silenceIsOwnStall, socketEndCause, type LinkSample, type ThreadStall } from '../ThreadStall.js';
import { SendPacer } from '../SendPacer.js';
import {
  buildPacket1999, buildSeqList1999, checksum1999, F1999, fragmentMessage1999, HEADER_SIZE_1999, Isaac1999Keys,
  MAX_DATAGRAM_1999, optionBytes1999, readFragments1999, readHeader1999, readSeqList1999, type Fragment1999,
} from './Packet1999.js';

/** The 1999 release client's version string; the server requires it exactly. */
export const VERSION_1999 = '4.35752';

/**
 * A server DAT file pushed during login (0xF7B7): which DAT, the file id, and
 * its 1999-format bytes, zlib-compressed: the AC1999 server always compresses
 * (the page inflates them, as the browser's inflate is async, and still
 * accepts a stored file of rawLength bytes).
 */
export interface DatPatch1999 { dat: 'portal' | 'cell'; fileId: number; compressed: Uint8Array; rawLength: number }

/** What Connection1999 adds to the ConnectionEvent stream (the page ignores types it doesn't know). */
export interface DatPatchEvent { type: 'datPatch1999'; patches: DatPatch1999[]; portalIteration: number; cellIteration: number }

/**
 * How far a login's DAT push has come (BUG.ac1999-slow-login-ddd-push). The
 * 0xF7B8 begin arms it with the file count (D1 + D3) and the raw byte total
 * (D4 + D5); every 0xF7B7 adds one file and its raw length. The 1999 client
 * drew the same fraction on its loading screen (LoadingScreen_Tick @
 * 0x57a3d0: bytesDone / totalBytes, armed by DDD_HandleBegin @ 0x41dff0,
 * advanced by DDD_HandleDataChunk @ 0x41dd20). Emitted only when the server
 * has files to send: an up-to-date login (0 files) emits none.
 */
export interface DatPatchProgressEvent { type: 'datPatchProgress1999'; files: number; filesDone: number; bytes: number; bytesDone: number }

/**
 * The 1999 client's connect-request retry, from its own client.exe
 * (dat-sets/ac1999-retail/client.exe, md5 aef6b20d, the release "4.35752"
 * build). Net_Connect @ 0x004187c0 loops: send the login (Net_SendPacket @
 * 0x00417ca0, called every pass at 0x004188f9), then Net_ConnectAwaitResponse
 * @ 0x00418050, which polls select() until `time(NULL) + 6` (0x004180d0-
 * 0x004180df) and returns 2 when nothing came (0x0041824a). Case 2 spends a
 * budget of 0x18 = 24 retries (`[ebp-8]` at 0x004188a7, decremented at
 * 0x00418980); once spent it returns -12 (0x00418988), which
 * Client_ConnectToServer @ 0x004030d0 shows as "Failed to establish connection
 * to the server.\nPlease try again in a few minutes." (0x005f4bd0). So 25
 * sends, 6 s apart, and the give-up 6 s after the last: 150 s. (time() has
 * whole-second ticks, so each real wait was 5-6 s; 6 s is the bound.)
 * This lane used to give up after 6 sends 2 s apart (12 s), which cut off a
 * live login the server answered 0.4 s later (2026-10-16).
 */
const LOGIN_RESEND_MS = 6000;
const LOGIN_MAX_SENDS = 25;
const NAK_MIN_MS = 250;
const OUR_RESEND_MIN_MS = 1000;
/**
 * A packet the server asked for goes again at most this often (the server's
 * own comment gives the 1999 client's resend cadence as ~250 ms,
 * PacketController.cpp ThinkOutbound).
 */
const GAP_RESEND_MIN_MS = 250;
/**
 * Our oldest packet the server has not acked goes again once it is this old,
 * and every this often until it is acked (service): the server learns of a
 * hole only from a later packet, so a lost last packet (a stop, with nothing
 * sent after it) is otherwise never asked for. One packet per interval, never
 * the whole cache: in-order delivery needs only the lowest, and a silent
 * server gets two small packets a second, not a storm.
 */
const UNACKED_RESEND_MS = 500;

/**
 * BUG.ac1999-uplink-hole-stall — which of our sequences the AC1999 server is
 * asking for, read from its 0x8 lists. An ack and a resend request have the
 * same shape (file comment), and they differ by one: the ack names the last
 * sequence the server applied (PacketController.cpp SendAckSequence,
 * m_in.activesequence), a request the one after it (ThinkInbound, dwDesired).
 * The applied sequence never goes down, and the server acks once per tick in
 * which a sequenced packet of ours arrived, after any request it sends that
 * tick (Think: ThinkInbound, then ThinkOutbound). So, with `prevLow` the
 * lowest sequence of the list before this one (0: none):
 *  - more than one sequence: a request for all of them (an ack carries one);
 *  - one sequence below `prevLow`: the earlier list was the request (that
 *    tick's ack follows it, one lower), so `prevLow` is asked for.
 * Anything else reads as an ack: nothing is asked for.
 */
export function askedByServerLists(prevLow: number, seqs: readonly number[]): number[] {
  if (seqs.length > 1) return [...seqs];
  return seqs.length === 1 && prevLow !== 0 && seqs[0] < prevLow ? [prevLow] : [];
}
const SERVICE_MS = 100;
const SERVER_TIMEOUT_MS = 60_000;
/**
 * After the grant the AC1999 server answers our 0x202 ack within milliseconds:
 * its next main-loop tick sends the 0x102 ServerSwitch (connect progress), then
 * the DDD begins and the character list (CClient::UpdateLoginScreen). If
 * nothing follows, the ack is resent this often (a lost ack leaves the server
 * waiting on bConnectAcked forever; a repeat is harmless, OnConnectAck is
 * idempotent) ...
 */
const POST_GRANT_ACK_RESEND_MS = 2000;
/**
 * ... and after this long with nothing at all the session is over: the
 * server killed it right after the grant. Measured: a banned account (the
 * accounts.banned column) gets the grant, then CNetwork::AcceptClientLogin's
 * ban check calls KickBannedClient, whose 0xF7C1 can't flush before the ack
 * marks the peer alive, and Kill drops the session within milliseconds; the
 * ack that follows is discarded as "[NET-DROP] no matching session"
 * (reference/ac1999 Network.cpp:768-782, reproduced on the local server
 * 2026-10-13). The page used to sit on the connecting screen until the 60 s
 * server timeout (live 2026-10-13: three attempts, 59 bytes from the server
 * each, the player gave up after 6 s).
 */
const POST_GRANT_WAIT_MS = 8000;
/** A server data packet's body budget (the 484-byte datagram less the header and our flow word). */
const MAX_DATA_BODY = MAX_DATAGRAM_1999 - HEADER_SIZE_1999 - 4;

/** The bridge URL with `proto=ac1999` added (kept if already present). */
export function withProto1999(url: string): string {
  if (/[?&]proto=/.test(url)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}proto=ac1999`;
}

export class Connection1999 implements NetConnection {
  datIterations = { portal: 0, cell: 0, language: 0 };
  loginProfile: LoginProfile;

  private ws: WebSocket | null = null;
  private url: string;
  private listeners: ConnectionListener[] = [];
  private adapter: Adapter1999 | null = null;
  private account = '';
  private password = '';

  private recipient = 0;
  private granted = false;
  /** When the grant arrived, our last ack after it, and whether the server has sent anything since. */
  private grantedAt = 0;
  private lastAckAt = 0;
  private sessionAnswered = false;
  private serverTime = 0;
  private loginSends = 0;
  private loginTimer: ReturnType<typeof setInterval> | null = null;
  private serviceTimer: ReturnType<typeof setInterval> | null = null;

  // Receive side
  private serverKeys!: Isaac1999Keys;
  private readonly held = new Map<number, Uint8Array>();
  private nextServerSeq = 1;
  private highestServerSeq = 0;
  private lastNakAt = 0;
  private readonly partial = new Map<number, Map<number, Uint8Array>>();
  private lastPacketAt = 0;
  /**
   * BUG.hidden-tab-session-drop — when the service tick last ran. A tick that
   * comes more than SERVER_TIMEOUT_MS after the previous one means this
   * thread itself was stopped (a frozen background tab, a sleeping machine):
   * the silence it measured was ours, and the server's queued packets may
   * still be waiting behind this tick, so that tick skips the timeout (as
   * ClientConnection's clockStalled, retail ClientNet::ProcessConnection).
   */
  private lastServiceAt = 0;
  /**
   * NET.client-suspended-endcause — this thread's own stops, fed by the
   * service tick: a timeout whose silence they explain ends as
   * 'client_suspended', not 'server_silent' (as ClientConnection.checkServerDead).
   */
  private readonly stallClock = new ThreadStallClock();
  /** BUG.sleep-close-before-linkcheck — the latest stop as it stood when the session ended (as ClientConnection.stallAtEnd). */
  private stallAtEnd: ThreadStall | null = null;
  /** What ended the session, set before we close the socket ourselves (ConnectionEvent.endCause). */
  private endCause: DisconnectCause | null = null;
  private checksumFailures = 0;
  private received = 0;
  private lost = 0;

  // Send side
  private clientKeys!: Isaac1999Keys;
  private sequence = 1; // the login is sequence 1; our first data is 2 (as the real client's)
  private fragmentSequence = 2;
  private flowBytes = 0;
  private readonly resendCache = new Map<number, { packet: Uint8Array; lastSent: number; resends: number }>();
  /** The lowest sequence the server's last 0x8 list named (askedByServerLists); 0: none yet. */
  private lastListLow = 0;
  /** The highest of our sequences the server is known to have applied (its acks, and one below every list's lowest). */
  private serverApplied = 0;
  /** BUG.movetostate-burst-abuse-close — data sends past the bridge's message rate wait their turn (SendPacer.ts). */
  private readonly sendPacer = new SendPacer();
  private awaitingCreate = false;
  /**
   * The server answered our enter-world request (0xF7C7) and has not left the
   * world since (0xF653). The AC1999 server sets bInWorld on the request
   * (CClient::EnterWorld) and clears it only in ExitWorld, so after a refused
   * enter ("One of your characters is still in the world") it ignores every
   * further 0xF7C8: the retry and a second ENTER waited for a ready reply
   * that never came (BUG.ac1999-enter-world-retry-hangs). The 1999 client
   * keeps the same flag (char screen +0x290, set by 0xF7C7), so its next
   * Enter sends 0xF657 straight away; a request while it is set is answered
   * here as ready.
   */
  private enterWorldGranted = false;
  private deliberate = false;
  private everOpened = false;
  /** When connect() created the current socket (Date.now()): an open failure's openMs counts from it. */
  private socketCreatedAt = 0;
  private dddFiles: DatPatch1999[] = [];
  private dddExpected = 0;
  private dddBytes = 0;
  private dddBytesDone = 0;
  private dddIterations = { portal: 0, cell: 0 };
  private dddFinished = false;

  // OBS.dm-stall-diagnostics — what getDiagnostics() reports (this session).
  private diag = Connection1999.freshDiag();
  /** OBS.dm-stall-tx-ring — our last sequenced packets and the server's ACKs of them. */
  private readonly diagTx = new TxRing();
  private static freshDiag() {
    return {
      rxMsgAt: 0, rxSeqAt: 0, rxFlags: -1, rxOpcode: -1, nakAt: 0, naks: 0, srvAck: 0, srvNakAt: 0, srvNaks: 0,
      resent: 0, gapResent: 0, unsatisfied: 0, txAt: 0, txSeqAt: 0, tickGapMax: 0, rxPkts: 0, txPkts: 0, rxBytes: 0,
    };
  }

  constructor(url: string, opts: { loginProfile?: LoginProfile } = {}) {
    this.url = url;
    this.loginProfile = opts.loginProfile ?? { ...EOR_LOGIN_PROFILE, clientVersion: VERSION_1999, protocol: 'ac1999' };
    this.resetSession();
  }

  /**
   * Fresh per-session state: every login is a new 1999 session (sequences and
   * both ISAAC streams restart, the grant and DAT sync happen again). The
   * page's auto-resume calls disconnect() then connect() on this same object
   * (SessionLifecycle), so connect() must not inherit the dropped session.
   */
  private resetSession(): void {
    const s = new ISAAC(new Uint8Array(4));
    const c = new ISAAC(new Uint8Array(4));
    this.serverKeys = new Isaac1999Keys(() => s.next());
    this.clientKeys = new Isaac1999Keys(() => c.next());
    this.recipient = 0;
    this.granted = false;
    this.grantedAt = 0;
    this.lastAckAt = 0;
    this.sessionAnswered = false;
    this.serverTime = 0;
    this.loginSends = 0;
    this.held.clear();
    this.nextServerSeq = 1;
    this.highestServerSeq = 0;
    this.lastNakAt = 0;
    this.partial.clear();
    this.lastPacketAt = 0;
    this.lastServiceAt = 0;
    this.stallClock.reset();
    this.stallAtEnd = null;
    this.endCause = null;
    this.sequence = 1;
    this.fragmentSequence = 2;
    this.flowBytes = 0;
    this.resendCache.clear();
    this.lastListLow = 0;
    this.serverApplied = 0;
    this.handoverHold.clear();
    this.sendPacer.clear();
    this.awaitingCreate = false;
    this.enterWorldGranted = false;
    this.dddFiles = [];
    this.dddExpected = 0;
    this.dddBytes = 0;
    this.dddBytesDone = 0;
    this.dddIterations = { portal: 0, cell: 0 };
    this.dddFinished = false;
    this.diag = Connection1999.freshDiag();
    this.diagTx.reset();
  }

  get bridgeUrl(): string { return this.url; }
  /** As ClientConnection.isConnected: a planned handover between its two sockets is still the live session. */
  get isConnected(): boolean { return this.granted && (this.ws?.readyState === WebSocket.OPEN || this.handoverRun?.holding === true); }
  /** Server packets whose checksum didn't verify (should stay 0). */
  get badChecksums(): number { return this.checksumFailures; }

  setUrl(url: string): void { this.url = url; }
  checkHealth(): Promise<BridgeHealth> { return probeBridgeHealth(this.url); }
  getLinkStatus(now = Date.now()): LinkSample {
    return {
      connected: this.isConnected,
      secondsSinceLastPacket: this.lastPacketAt ? (now - this.lastPacketAt) / 1000 : 0,
      // BUG.sleep-close-before-linkcheck — once the session ended: its stop as it stood at the end.
      stall: this.isConnected ? this.stallClock.latest(now) : this.stallAtEnd,
      frozenMs: this.isConnected ? this.stallClock.frozenSinceReceive(now) : 0,
    };
  }
  getPacketLossPercentage(): number { return this.received ? (100 * this.lost) / (this.received + this.lost) : 0; }

  /** OBS.dm-stall-diagnostics — this session's sequencing state now (NetDiagnostics.ts). */
  getDiagnostics(now = Date.now()): NetDiagnostics {
    const d = this.diag;
    let missing = 0;
    for (let s = this.nextServerSeq; s < this.highestServerSeq && missing < 0x71; s++) if (!this.held.has(s)) missing++;
    return {
      rxAgoMs: msAgo(now, this.lastPacketAt),
      rxMsgAgoMs: msAgo(now, d.rxMsgAt),
      rxSeqAgoMs: msAgo(now, d.rxSeqAt),
      rxFlags: hex32(d.rxFlags),
      rxOpcode: hex32(d.rxOpcode),
      rxEvent: null,
      rxAck: Math.max(0, this.nextServerSeq - 1),
      rxHigh: this.highestServerSeq,
      rxHeld: this.held.size,
      rxMissing: missing,
      fragHeld: this.partial.size,
      nakAgoMs: msAgo(now, d.nakAt),
      naks: d.naks,
      txSeq: this.sequence,
      txUnacked: this.resendCache.size,
      txPaced: this.sendPacer.deferred,
      ...(this.sendPacer.deferred > 0 ? { txPacedStats: this.sendPacer.pacedStats() } : {}),
      txAckedBySrv: d.srvAck,
      srvNakAgoMs: msAgo(now, d.srvNakAt),
      srvNaks: d.srvNaks,
      resent: d.resent,
      gapResent: d.gapResent,
      unsatisfied: d.unsatisfied,
      srvRejects: 0,
      txAgoMs: msAgo(now, d.txAt),
      txSeqAgoMs: msAgo(now, d.txSeqAt),
      wsBuffered: this.ws?.bufferedAmount ?? 0,
      tickAgoMs: this.serviceTimer ? msAgo(now, this.lastServiceAt) : null,
      tickGapMaxMs: Math.round(d.tickGapMax),
      rxFrozenMs: Math.round(this.stallClock.frozenSinceReceive(now)),
      ...this.stallClock.receiveGaps(),
      ...stallDiagnostics(this.serviceTimer ? this.stallClock.latest(now) : this.stallAtEnd),
      rxPkts: d.rxPkts,
      txPkts: d.txPkts,
      rxBytes: d.rxBytes,
      ...this.diagTx.snapshot(now),
    };
  }
  on(l: ConnectionListener): void { this.listeners.push(l); }
  off(l: ConnectionListener): void { this.listeners = this.listeners.filter((x) => x !== l); }
  private emit(e: ConnectionEvent | DatPatchEvent | DatPatchProgressEvent): void {
    for (const l of [...this.listeners]) {
      try { l(e as ConnectionEvent); } catch (err) { console.error('[1999] listener threw', err); }
    }
  }

  /** BUG.resume-hung-socket — disarms the open timeout of the socket connect() opened (WsOpenTimeout.ts). */
  private disarmOpenTimeout: (() => void) | null = null;
  private stopOpenTimeout(): void {
    this.disarmOpenTimeout?.();
    this.disarmOpenTimeout = null;
  }

  connect(account: string, password: string): void {
    this.cancelHandover();
    this.stopOpenTimeout();
    if (this.ws) { this.ws.onclose = null; this.ws.close(); this.ws = null; }
    this.stopLoginTimer();
    if (this.serviceTimer) clearInterval(this.serviceTimer);
    this.serviceTimer = null;
    this.resetSession();
    this.account = account;
    this.password = password;
    this.deliberate = false;
    // Per socket, as ClientConnection's wsEverOpened: the last session's open
    // must not make this socket's failure read as a dropped session (a
    // never-opened socket after leaving char select for the launcher raised
    // the Disconnected screen instead of CantSocket, 2026-10-13).
    this.everOpened = false;
    this.adapter = new Adapter1999(codecs1999(), { account, log: (m) => console.log(m) });
    // ?proto=ac1999 tells the bridge this session speaks the 1999 protocol (one port, its own
    // disconnect) even where it can't tell from the world (a Custom… bridge pinned to end of retail).
    const ws = new WebSocket(withProto1999(this.url));
    this.socketCreatedAt = Date.now();
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    // BUG.resume-hung-socket — as ClientConnection: a socket still CONNECTING after
    // WS_OPEN_TIMEOUT_MS is reported as one that failed to open (CantSocket, then 'disconnected').
    this.disarmOpenTimeout = armOpenTimeout(ws, () => {
      this.disarmOpenTimeout = null;
      if (ws !== this.ws) return;
      console.warn(`[1999] The bridge socket did not open in ${WS_OPEN_TIMEOUT_MS / 1000} s — giving up on it`);
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      try { ws.close(); } catch { /* still connecting */ }
      this.emit({ type: 'error', error: 'Bridge connection timed out', netErrorId: 'ID_NetError_CantSocket', openTimedOut: true, openMs: Date.now() - this.socketCreatedAt });
      // The page may have left the socket from the error (disconnect(), which reported the end itself).
      if (ws === this.ws) this.ended();
    });
    ws.onopen = () => {
      if (ws !== this.ws) return;
      this.stopOpenTimeout();
      this.everOpened = true;
      this.emit({ type: 'connected' });
      this.sendLogin();
      this.loginTimer = setInterval(() => {
        if (this.granted) { this.stopLoginTimer(); return; }
        if (this.loginSends >= LOGIN_MAX_SENDS) { this.loginTimedOut(); return; }
        // BUG.second-tab-login-refusal — as ClientConnection: unanswered at the first resend (6 s).
        // The AC1999 server answers a second login on an account (it admits it, dropping the old
        // session: Network.cpp:665-680), so this is only a slow or silent server here.
        if (this.loginSends === 1) this.emit({ type: 'loginUnanswered' });
        this.sendLogin();
      }, LOGIN_RESEND_MS);
      this.serviceTimer = setInterval(() => this.service(), SERVICE_MS);
    };
    this.attach(ws, false);
  }

  /**
   * A session socket's frame, close and error handlers: the one connect()
   * opened, or the one a planned handover moved the session to
   * (`serverReached`: the server already answered this session).
   */
  private attach(ws: WebSocket, serverReached: boolean): void {
    ws.onmessage = (ev) => {
      // A closed session's socket can still deliver queued frames; only the current one counts.
      if (ws !== this.ws) return;
      // BUG.multi-tab-login-pingpong — as ClientConnection: the page's tab guard claims the account here.
      if (typeof ev.data !== 'string' && !serverReached) { serverReached = true; this.emit({ type: 'serverReached' }); }
      if (typeof ev.data === 'string') {
        if (this.handoverRun?.onOldText(ev.data)) return;
        // Bridge text: the routines grant (AGENT.routine-store-auth); health answers are ignored.
        const grant = parseRoutinesGrant(ev.data);
        if (grant) for (const e of routinesAnswerEvents(grant)) this.emit(e);
        const call = grant ? null : parseAgentCall(ev.data);
        if (call) this.emit({ type: 'agentCall', data: call });
        const pairing = grant || call ? null : parsePairingReply(ev.data);
        if (pairing) this.emit({ type: 'agentPairing', data: pairing });
        const link = grant || call || pairing ? null : parseRelayLinkNotice(ev.data);
        if (link) this.emit({ type: 'relayLink', data: link });
        return;
      }
      this.handleDatagram(new Uint8Array(ev.data as ArrayBuffer));
    };
    ws.onerror = () => {
      if (ws !== this.ws) return;
      this.stopOpenTimeout();
      // A socket that never opened is retail ClientNet::InitAddresses' ID_NetError_CantSocket, as on
      // ClientConnection: without it the page kept "Please Wait" up forever (an unreachable Custom… bridge).
      if (!this.everOpened) { this.emit({ type: 'error', error: 'Bridge connection error', netErrorId: 'ID_NetError_CantSocket', openFailed: true, openMs: Date.now() - this.socketCreatedAt }); return; }
      this.emit({ type: 'error', error: 'Bridge connection error' });
    };
    ws.onclose = (ev: CloseEvent) => {
      if (ws !== this.ws) return;
      // BUG.multi-tab-login-pingpong — the bridge refused the connection (BridgeRefusal.ts):
      // no session existed, so no 'disconnected'; the page shows why.
      const refusal = bridgeRefusalFromClose(ev?.code, ev?.reason);
      if (refusal) {
        this.deliberate = true;
        this.ws = null;
        this.ended();
        const perAddress = bridgeRefusalPerAddress(ev?.code, ev?.reason);
        this.emit({
          type: 'error', error: `Bridge refused the connection (${refusal})`, bridgeRefusal: refusal,
          ...(perAddress !== null ? { bridgeRefusalPerAddress: perAddress } : {}),
        });
        return;
      }
      this.ended(ev?.code);
    };
  }

  /** A planned handover under way (SocketHandover.ts). */
  private handoverRun: SocketHandover | null = null;

  /** As ClientConnection.handover: move this live session to the bridge's new deployment. */
  handover(): void {
    if (this.handoverRun?.active) return;
    const old = this.ws;
    if (!old || old.readyState !== WebSocket.OPEN) {
      this.emit({ type: 'handover', data: { ok: false, stage: 'ticket', reason: 'not_connected', released: false, ms: 0 } satisfies HandoverResult });
      return;
    }
    const run = new SocketHandover({
      old: old as unknown as HandoverSocket,
      // The 1999 marker rides along, as on the session's own socket (the new bridge picks the protocol from it).
      url: withProto1999(this.url),
      open: (url) => new WebSocket(url) as unknown as HandoverSocket,
      switchTo: (ws, early) => {
        const socket = ws as unknown as WebSocket;
        this.ws = socket;
        this.attach(socket, true);
        this.flushHandoverHold();
        for (const frame of early) this.handleDatagram(new Uint8Array(frame as ArrayBuffer));
      },
      done: (r) => {
        if (this.handoverRun === run) this.handoverRun = null;
        if (!r.ok) this.handoverHold.clear();
        this.emit({ type: 'handover', data: r });
        // The old bridge let go of the session's socket and the new one never took it: the session is gone.
        if (!r.ok && r.released && this.ws === old) {
          this.endCause ??= 'socket_closed';
          try { old.close(); } catch { /* closing */ }
          this.ended();
        }
      },
    });
    this.handoverRun = run;
    run.start();
  }

  private cancelHandover(): void {
    const run = this.handoverRun;
    this.handoverRun = null;
    this.handoverHold.clear();
    run?.cancel();
  }

  /** As ClientConnection.handoverHold: the data packets built while the handover was holding (BUG.handover-window-send-dropped). */
  private readonly handoverHold = new HandoverHold();

  /** The handover moved the session to the new socket: write what was held, oldest first (first sends, not resends). */
  private flushHandoverHold(): void {
    const now = Date.now();
    for (const seq of this.handoverHold.take()) {
      const entry = this.resendCache.get(seq);
      if (!entry) continue;
      entry.lastSent = now;
      this.raw(entry.packet);
      this.diag.txSeqAt = this.diag.txAt;
    }
  }

  private stopLoginTimer(): void {
    if (this.loginTimer) clearInterval(this.loginTimer);
    this.loginTimer = null;
  }

  private ended(closeCode?: number): void {
    this.cancelHandover();
    this.stopOpenTimeout();
    this.stopLoginTimer();
    // BUG.sleep-close-before-linkcheck — the thread's latest stop at the end, read while the
    // service tick still runs (as ClientConnection.handleSocketEnded).
    this.stallAtEnd = this.serviceTimer ? this.stallClock.latest(Date.now()) : null;
    if (this.serviceTimer) clearInterval(this.serviceTimer);
    this.serviceTimer = null;
    const wasOpen = this.ws !== null;
    this.ws = null;
    this.granted = false;
    const cause: DisconnectCause = this.endCause ?? 'socket_closed';
    const endCause = socketEndCause(this.deliberate, cause, this.stallAtEnd);
    this.endCause = null;
    if (wasOpen) {
      this.emit({
        type: 'disconnected', everOpened: this.everOpened, deliberate: this.deliberate, endCause,
        ...(cause === 'socket_closed' && endCause !== 'local' && typeof closeCode === 'number' ? { closeCode } : {}),
      });
    }
  }

  /** The server ended the session (or went silent): close our socket; its onclose reports `cause`. */
  private closeFromServer(cause: DisconnectCause): void {
    if (!this.ws) return;
    this.endCause ??= cause;
    this.ws.close();
  }

  disconnect(): void {
    this.cancelHandover();
    this.deliberate = true;
    if (this.granted) this.sendControl(F1999.Disconnect | F1999.Checksum);
    this.ws?.close();
    this.ended();
  }

  sendCharacterLogOff(): void {
    this.sendMessage(buildCharacterLogOff(0)); // the adapter names the character (Player1999.ts)
  }

  /** AGENT.hosted-mcp-connector — as ClientConnection.sendBridgeText. */
  sendBridgeText(text: string): void {
    if (this.ws && this.ws.readyState === 1) this.ws.send(text);
  }

  /** AGENT.routine-store-auth — as ClientConnection.requestRoutinesGrant. */
  requestRoutinesGrant(): void {
    if (this.ws && this.ws.readyState === 1) this.ws.send('routines');
    else this.emit({ type: 'routinesGrant', data: null, error: 'not connected' });
  }

  private raw(packet: Uint8Array): void {
    // Nothing reaches the server while a handover holds (SocketHandover.holding): acks and resend lists
    // go again on their own timers, and data packets are held for the new socket (sendData).
    if (this.ws?.readyState !== WebSocket.OPEN || this.handoverRun?.holding) return;
    this.ws.send(packet);
    this.diag.txAt = Date.now();
    this.diag.txPkts++;
  }

  private sendLogin(): void {
    this.loginSends++;
    // Credentials past the 20-byte field are truncated, as the retail client did (Login1999.ts).
    // BUG.login-credential-case — and lowercased as it did its `-a` (loginWireCredentials).
    const wire = loginWireCredentials(this.account, this.password, this.loginProfile);
    const body = buildLoginBody1999({
      version: this.loginProfile.clientVersion || VERSION_1999,
      account: wire.account, password: wire.password,
      portalIteration: this.datIterations.portal, cellIteration: this.datIterations.cell,
    });
    this.raw(buildPacket1999({ sequence: 1, flags: F1999.Checksum, recipient: 0, time: 0, body }));
  }

  private sendControl(flags: number, body?: Uint8Array): void {
    this.raw(buildPacket1999({ sequence: 0, flags, recipient: this.recipient, time: this.serverTime, body }));
  }

  // ── Receive ─────────────────────────────────────────────

  private handleDatagram(b: Uint8Array): void {
    if (b.length < HEADER_SIZE_1999) return;
    const h = readHeader1999(b);
    this.lastPacketAt = Date.now();
    this.stallClock.received(this.lastPacketAt);
    this.serverTime = h.time;
    this.diag.rxFlags = h.flags;
    this.diag.rxPkts++;
    this.diag.rxBytes += b.length;
    if (h.flags & F1999.Checksum) {
      const xor = h.sequence >= 2 ? this.serverKeys.forSequence(h.sequence) : 0;
      if (checksum1999(b, xor) !== h.checksum) {
        this.checksumFailures++;
        if (this.checksumFailures <= 5) console.warn(`[1999] checksum mismatch seq ${h.sequence} flags 0x${h.flags.toString(16)}`);
      }
    }
    if (h.flags & F1999.NetError) { this.onNetError(b); return; }
    if (h.flags & F1999.Disconnect) { this.closeFromServer('server_disconnect'); return; }
    const body = b.subarray(HEADER_SIZE_1999);

    const connect = (h.flags & F1999.Connect) !== 0 && h.sequence === 0;
    if (connect && body.length >= 24) {
      if (!this.granted) this.onGrant(body);
      return; // a repeated grant is not the session answering our ack
    }
    // Anything else after the grant (ServerSwitch, keepalive, data) means the session is live.
    if (this.granted) this.sessionAnswered = true;
    if (connect && body.length === 0) { this.sendControl(F1999.Connect | F1999.Checksum); return; }
    if ((h.flags & F1999.ServerSwitch) && h.sequence === 0) { this.sendControl(F1999.ServerSwitch | F1999.Checksum); return; }
    if ((h.flags & F1999.ResendList) && h.sequence === 0) {
      const list = readSeqList1999(body);
      if (list) this.onServerResendList(list);
      return;
    }
    if (h.sequence === 0) return;
    // BUG.ac1999-bare-ack-takes-sequence — the server's 4 s ack (flags exactly 0x4000) is not a
    // sequenced packet: it takes a new sequence only with a checksum (PacketController.cpp
    // UpdatePeerTime: GetNextSequence under BT_USES_CRC, else the header carries the last sequence
    // SENT). Held as that sequence while the real packet was still missing, it took the packet's
    // place and the resend was then dropped as a duplicate: a server message lost for good.
    if (!(h.flags & F1999.Checksum)) {
      if ((h.flags & F1999.AckSequence) && body.length >= 4) this.onServerAck(new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(HEADER_SIZE_1999, true));
      return;
    }

    // Sequenced: apply in order.
    if (h.sequence < this.nextServerSeq || this.held.has(h.sequence)) return;
    this.received++;
    this.held.set(h.sequence, b);
    if (h.sequence > this.highestServerSeq) this.highestServerSeq = h.sequence;
    while (this.held.has(this.nextServerSeq)) {
      const p = this.held.get(this.nextServerSeq)!;
      this.held.delete(this.nextServerSeq);
      this.nextServerSeq++;
      this.applySequenced(p);
    }
  }

  private onGrant(body: Uint8Array): void {
    const grant = readGrant1999(body);
    if (!grant) return;
    const expected = this.loginProfile.clientVersion || VERSION_1999;
    if (parseFloat(grant.version) !== parseFloat(expected)) {
      // The AC1999 server's answer to a build it doesn't serve (Network.cpp:576 SendVersionRejectGrant):
      // a grant carrying its own version, which the 1999 client's exact check refuses with "You do not
      // have the current version of Asheron's Call installed." (Net_RecvLogonAccept @ 0x418550). This
      // used to raise no notice at all.
      this.emit({
        type: 'error', error: `Server version ${grant.version} does not match this client (${expected})`,
        netErrorId: 'ID_ConnectionError_NetVersionMismatch',
      });
      this.disconnect();
      return;
    }
    this.recipient = grant.adoptRecipient;
    this.granted = true;
    this.grantedAt = this.lastAckAt = Date.now();
    this.stopLoginTimer();
    this.sendControl(F1999.Connect | F1999.Checksum);
    // The world clock (PW-1): GameTime_UseTime @ 0x4aedb0 runs worldTime = Timer::cur_time +
    // clock_offset + time_zero_start_delta, the delta being this grant's second f64
    // (Net_RecvLogonAccept @ 0x418550; the AC1999 server writes time(NULL) − its world epoch,
    // GameTime::WorldClockDelta). The zero-payload ServerSwitch parks clock_offset at −cur_time,
    // so the clock is the delta plus the time since now. An anchor: it replaces any earlier value.
    this.emit({ type: 'timeSync', data: grant.worldClockDelta, clockAnchor: true });
    this.emit({ type: 'handshakeComplete' });
  }

  /**
   * A NetError packet (flag 0x100000, connectionless): the AC1999 server's
   * login refusal. CNetwork::SendConnectLoginFailure (reference/ac1999/
   * Server/Source/Network.cpp:555) sends 28 bytes: the 20-byte header (seq
   * 0, flags exactly 0x100000) and {u32 error, u32 ST_SERVER_ERRORS = 8},
   * the error one of NetworkDefs.h:139-142, each the compute_str_hash of an
   * ID_ConnectionError_* token in table 0x23000010:
   *   STR_LOGIN_FAILED 0x04DF9C54 (ClientLogOnFailed): a wrong password for an
   *     existing account, a failed account query, or a failed auto-create
   *     (AuthenticateUserQuery::PerformQuery, Network.cpp:1222-1237);
   *   STR_LOGIN_SERVER_FULL 0x00F9982C (ServerFull, Network.cpp:692);
   *   STR_LOGIN_ACCOUNT_ONLINE 0x0C559B1E (PlayerAlreadyLoggedOn, Network.cpp:661);
   *   STR_LOGIN_INVALID_AUTH 0x082E3779 (BadCryptoKey): no "account:password"
   *     credential in the request (Network.cpp:1216).
   * The page shows it as it shows GDLE's refusal (serverNetError →
   * serverNetErrorNotice). It used to be CharacterError.AccountDoesntExist
   * for every reason: "The account you specified doesn't exist." for a
   * wrong password too (2026-10-12, live). The 1999 client itself ignored a
   * NetError at login and sat waiting (reference/ac1999/knowledge/kb/
   * networking/connection-handshake.md); the server's string ids name the
   * reason, so they are shown.
   * After the grant (the server never sends one there: SendCriticalError has
   * no caller) it ends the session like a server Disconnect.
   */
  private onNetError(b: Uint8Array): void {
    if (this.granted) { this.closeFromServer('server_net_error'); return; }
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const stringId = b.length >= HEADER_SIZE_1999 + 4 ? v.getUint32(HEADER_SIZE_1999, true) : 0;
    const tableId = b.length >= HEADER_SIZE_1999 + 8 ? v.getUint32(HEADER_SIZE_1999 + 4, true) : 0;
    if (stringId === 0 && tableId === 0) return; // ID_NetError_None
    console.warn(`[1999] login refused by the server: NetError 0x${stringId.toString(16)} (table ${tableId})`);
    this.emit({
      type: 'error',
      error: `Login refused by the server (NetError 0x${stringId.toString(16)}, table ${tableId})`,
      serverNetError: { stringId, tableId },
    });
    this.disconnect();
  }

  /**
   * Every LoginRequest went unanswered (LOGIN_MAX_SENDS, LOGIN_RESEND_MS
   * apart, see the constants): the end-of-retail lane's ClientTimedOutServer.
   * The 1999 client gave up there too, with "Failed to establish connection to
   * the server." (Net_Connect's -12); this lane used to stop resending and
   * leave the connecting screen up with nothing said.
   */
  private loginTimedOut(): void {
    this.stopLoginTimer();
    this.emit({ type: 'error', error: 'Login timed out', netErrorId: 'ID_ConnectionError_ClientTimedOutServer' });
    this.disconnect();
  }

  /**
   * The grant came but the server has sent nothing since, ack resends
   * included, for POST_GRANT_WAIT_MS: it dropped the session (see the
   * constant). Retail's ID_ConnectionError_ServerClosedConnection, "Server
   * has closed this connection", instead of the connecting screen until the
   * 60 s timeout.
   */
  private sessionNeverStarted(): void {
    console.warn(`[1999] the server granted the connection, then sent nothing for ${POST_GRANT_WAIT_MS / 1000} s`);
    this.emit({ type: 'error', error: 'Server closed the connection after the grant', netErrorId: 'ID_ConnectionError_ServerClosedConnection' });
    this.disconnect();
  }

  private applySequenced(b: Uint8Array): void {
    const h = readHeader1999(b);
    this.diag.rxSeqAt = Date.now();
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    // Option headers lead the body in a fixed order (Packet1999 optionBytes1999); fragments follow.
    let o = HEADER_SIZE_1999;
    if (h.flags & F1999.AckSequence) this.onServerAck(v.getUint32(o, true));
    // The 0x1000000 TimeUpdate header (GDLE's time(0) − 936144000 clock, every 20 s) is skipped, not
    // a clock: the 1999 dispatcher has no branch for it (Server NetworkDefs.h BT_TIMEUPDATE); the
    // world clock is the grant's (onGrant). Feeding it put the sky 310 game-years and 0.685 of a
    // day off the 1999 client's (PW-1).
    o += optionBytes1999(h.flags);
    if (h.flags & F1999.Referral) {
      for (const f of readFragments1999(b.subarray(o))) this.onFragment(f);
    }
  }

  private onFragment(f: Fragment1999): void {
    let data: Uint8Array | null = f.data;
    if (f.count > 1) {
      const parts = this.partial.get(f.sequence) ?? new Map<number, Uint8Array>();
      parts.set(f.index, f.data);
      this.partial.set(f.sequence, parts);
      if (parts.size < f.count) return;
      const total = [...parts.values()].reduce((n, p) => n + p.length, 0);
      data = new Uint8Array(total);
      let at = 0;
      for (let i = 0; i < f.count; i++) { const p = parts.get(i)!; data.set(p, at); at += p.length; }
      this.partial.delete(f.sequence);
    }
    this.onMessage1999(data, f.group);
  }

  private onMessage1999(message: Uint8Array, group: number): void {
    const opcode = message.length >= 4 ? new DataView(message.buffer, message.byteOffset).getUint32(0, true) : 0;
    this.diag.rxMsgAt = Date.now();
    this.diag.rxOpcode = opcode;
    if (opcode === 0xf7b8) { this.onDddBegin(message); return; }
    if (opcode === 0xf7b7) { this.onDddFile(message); return; }
    for (const m of this.adapter?.inbound(message, group) ?? []) this.dispatchEoL(m);
  }

  /** 0xF7B8: {portalIteration, portalFiles, cellIteration, cellFiles, portalBytes, cellBytes}; sent twice (the first is sacrificial). */
  private onDddBegin(m: Uint8Array): void {
    if (m.length < 28 || this.dddFinished) return;
    const v = new DataView(m.buffer, m.byteOffset);
    this.dddIterations = { portal: v.getUint32(4, true), cell: v.getUint32(12, true) };
    const expected = v.getUint32(8, true) + v.getUint32(16, true);
    const bytes = v.getUint32(20, true) + v.getUint32(24, true);
    const changed = expected !== this.dddExpected || bytes !== this.dddBytes;
    this.dddExpected = expected;
    this.dddBytes = bytes;
    if (this.dddExpected === 0) { this.finishDdd(); return; }
    // The server sends the begin three times (Client.cpp UpdateLoginScreen); report the arming once.
    if (changed) this.emitDddProgress();
  }

  private emitDddProgress(): void {
    this.emit({
      type: 'datPatchProgress1999', files: this.dddExpected, filesDone: this.dddFiles.length,
      bytes: this.dddBytes, bytesDone: this.dddBytesDone,
    });
  }

  /** 0xF7B7: {u32 fileId, u32 dbType, u32 compressedLength, u32 rawLength, zlib data}; dbType 0–2 cell, 3+ portal. */
  private onDddFile(m: Uint8Array): void {
    // UpdateLoginScreen runs again on a logout to character select and after a delete (Client.cpp:473-485, 611), and pushes
    // the whole set again while the stamp it took at login is stale: those files are held already (BUG.ac1999-ddd-repush-held).
    if (this.dddFinished) return;
    const v = new DataView(m.buffer, m.byteOffset, m.byteLength);
    const fileId = v.getUint32(4, true);
    const dbType = v.getUint32(8, true);
    const compressed = v.getUint32(12, true);
    const rawLength = v.getUint32(16, true);
    this.dddFiles.push({ dat: dbType <= 2 ? 'cell' : 'portal', fileId, compressed: m.slice(20, 20 + compressed), rawLength });
    this.dddBytesDone += rawLength;
    if (this.dddExpected > 0) this.emitDddProgress();
    if (this.dddFiles.length >= this.dddExpected) this.finishDdd();
  }

  private finishDdd(): void {
    if (this.dddFinished) return;
    this.dddFinished = true;
    const patches = this.dddFiles;
    this.dddFiles = []; // handed over: the connection keeps no copy of its own
    this.emit({ type: 'datPatch1999', patches, portalIteration: this.dddIterations.portal, cellIteration: this.dddIterations.cell });
  }

  /** Emit what ClientConnection.processMessage emits for the same end-of-retail message. */
  private dispatchEoL(data: Uint8Array): void {
    try {
      this.dispatchEoLUnchecked(data);
    } catch (err) {
      console.warn(`[1999] translated message 0x${new DataView(data.buffer, data.byteOffset).getUint32(0, true).toString(16)} did not parse: ${(err as Error).message}`);
    }
  }

  private dispatchEoLUnchecked(data: Uint8Array): void {
    const msg = deserializeMessage(data);
    if (msg.type === 'event') this.emit({ type: 'gameEvent', data: msg });
    if (msg.type === 'direct') {
      switch (msg.opcode) {
        case GameMessageOpcode.CharacterList: this.emit({ type: 'characterList', data: msg.payload }); break;
        case GameMessageOpcode.CharSelectNews: this.emit({ type: 'charSelectNews', data: parseCharSelectNews(msg.payload) }); break;
        // The world name the 0xF65A codec lifts out of the news (BUG.ac1999-charsel-world-name).
        case GameMessageOpcode.ServerName: this.emit({ type: 'serverName', data: parseServerName(msg.payload) }); break;
        case GameMessageOpcode.CharacterError: {
          const code = msg.payload.length >= 4 ? new DataView(msg.payload.buffer, msg.payload.byteOffset).getUint32(0, true) : 0;
          this.emit({ type: 'error', error: `Server: ${characterErrorMessage(code)}`, characterError: code, loginRetryScheduled: false });
          break;
        }
        case GameMessageOpcode.CharacterCreateResponse:
          if (this.awaitingCreate) {
            this.awaitingCreate = false;
            this.emit({ type: 'characterCreateResponse', data: parseCharacterCreateResponse(msg.payload) });
          } else {
            this.emit({ type: 'characterRestoreResponse', data: parseCharacterRestoreResponse(msg.payload) });
          }
          break;
        case GameMessageOpcode.CharacterEnterWorldServerReady: this.enterWorldGranted = true; this.emit({ type: 'enterWorldReady' }); break;
        case GameMessageOpcode.CharacterLogOff: this.enterWorldGranted = false; break;
        case GameMessageOpcode.PlayerCreate: this.emit({ type: 'playerCreate', data: msg.payload }); break;
        case GameMessageOpcode.ObjectCreate: {
          const obj = parseCreateObject(msg.payload);
          if (obj) this.emit({ type: 'objectCreate', data: obj });
          break;
        }
        default: break;
      }
    }
    this.emit({ type: 'message', data: msg });
  }

  // ── Send ────────────────────────────────────────────────

  /** `queue` is the end-of-retail group; 1999 picks its own (5 actions / 6 login) per message. */
  sendMessage(messageBytes: Uint8Array, _queue?: GameMessageGroup): void {
    if (!this.adapter) return;
    const opcode = messageBytes.length >= 4 ? new DataView(messageBytes.buffer, messageBytes.byteOffset).getUint32(0, true) : 0;
    if (opcode === GameMessageOpcode.CharacterEnterWorldRequest && this.enterWorldGranted) {
      setTimeout(() => this.emit({ type: 'enterWorldReady' }), 0);
      return;
    }
    const out = this.adapter.outbound(messageBytes);
    if (!out) return;
    if (opcode === GameMessageOpcode.CharacterCreate) this.awaitingCreate = true;
    // What a held send was, in the same words every era uses (the page's own message, not the 1999 rewrite).
    const pacedLabel = messageLabel(messageBytes);
    for (const { message, group } of out) {
      const frags = fragmentMessage1999(message, this.fragmentSequence++, group);
      // One fragment per packet keeps every packet under the 484-byte datagram.
      const label = messageLabel(message);
      frags.forEach((f, i) => {
        if (f.length > MAX_DATA_BODY) throw new Error('1999 fragment over the datagram limit');
        // BUG.movetostate-burst-abuse-close: a burst past the bridge's message rate waits its turn (SendPacer.ts);
        // the sequence and key are taken when the packet goes, so order holds.
        this.sendPacer.submit(() => this.sendData(f, i === 0 ? label : 'cont'), pacedLabel);
      });
    }
  }

  private sendData(fragment: Uint8Array, what = 'data'): void {
    const seq = ++this.sequence;
    this.flowBytes += fragment.length;
    const packet = buildPacket1999({
      sequence: seq, flags: F1999.Referral | F1999.Checksum, recipient: this.recipient, time: this.serverTime,
      flowWord: this.flowBytes, body: fragment, xor: this.clientKeys.forSequence(seq),
    });
    this.resendCache.set(seq, { packet, lastSent: Date.now(), resends: 0 });
    // BUG.handover-window-send-dropped — cached and never written, it waited for a resend list that only
    // a later data packet could provoke: held, it goes on the new socket at the swap.
    if (this.handoverRun?.holding) this.handoverHold.add(seq);
    else { this.raw(packet); this.diag.txSeqAt = this.diag.txAt; }
    this.diagTx.sent(seq, F1999.Referral | F1999.Checksum, what, Date.now());
  }

  private onServerAck(seq: number): void {
    if (seq > this.diag.srvAck) this.diag.srvAck = seq;
    this.diagTx.serverAck(seq, Date.now());
    this.stallClock.serverAcked(seq); // NET.stale-receive-after-wake: alive since we woke?
    if (seq > this.serverApplied) this.serverApplied = seq;
    for (const k of [...this.resendCache.keys()]) if (k <= seq) this.resendCache.delete(k);
  }

  /**
   * The server's 0x8 list (file comment). Everything below its lowest sequence
   * is applied. What the lists show the server to be asking for goes again now
   * (askedByServerLists), and again every GAP_RESEND_MIN_MS while it asks. A
   * named sequence with no such evidence is an ack, resent only when
   * OUR_RESEND_MIN_MS old (the server's repeat of a request that could not be
   * read as one).
   */
  private onServerResendList(seqs: number[]): void {
    if (!seqs.length) return;
    const now = Date.now();
    this.diag.srvNakAt = now;
    this.diag.srvNaks += seqs.length;
    const low = Math.min(...seqs);
    const asked = new Set(askedByServerLists(this.lastListLow, seqs));
    this.lastListLow = low;
    if (low - 1 > this.serverApplied) this.serverApplied = low - 1;
    for (const k of [...this.resendCache.keys()]) if (k < low) this.resendCache.delete(k);
    for (const s of asked) {
      const entry = this.resendCache.get(s);
      if (entry && (entry.resends === 0 || now - entry.lastSent >= GAP_RESEND_MIN_MS)) this.resend(s, entry, now, true);
    }
    for (const s of seqs) {
      const entry = this.resendCache.get(s);
      // Not held: an ack of a sequence already dropped as applied, or one we cannot send again.
      if (!entry) { if (s > this.serverApplied) this.diag.unsatisfied++; continue; }
      if (asked.has(s) || now - entry.lastSent < OUR_RESEND_MIN_MS) continue;
      this.resend(s, entry, now, false);
    }
  }

  /**
   * Our oldest packet above the sequence the server last named, when it has
   * waited UNACKED_RESEND_MS (see the constant). The named one itself is the
   * server's ack in the usual case, so it is left to onServerResendList.
   */
  private resendOldestUnacked(now: number): void {
    if (this.ws?.readyState !== WebSocket.OPEN || this.handoverRun?.holding) return;
    let oldest = 0;
    for (const k of this.resendCache.keys()) if (k > this.lastListLow && (oldest === 0 || k < oldest)) oldest = k;
    const entry = oldest ? this.resendCache.get(oldest) : undefined;
    if (entry && now - entry.lastSent >= UNACKED_RESEND_MS) this.resend(oldest, entry, now, true);
  }

  private resend(seq: number, entry: { packet: Uint8Array; lastSent: number; resends: number }, now: number, gap: boolean): void {
    this.diag.resent++;
    if (gap) this.diag.gapResent++;
    entry.lastSent = now;
    entry.resends++;
    const p = entry.packet.slice();
    const v = new DataView(p.buffer);
    v.setUint32(4, (v.getUint32(4, true) | F1999.Resent) >>> 0, true);
    v.setUint32(12, checksum1999(p, this.clientKeys.forSequence(seq), 4), true);
    this.raw(p);
  }

  // ── Service ─────────────────────────────────────────────

  private service(now = Date.now()): void {
    const clockStalled = this.lastServiceAt !== 0 && now - this.lastServiceAt > SERVER_TIMEOUT_MS;
    if (this.lastServiceAt !== 0 && now - this.lastServiceAt > this.diag.tickGapMax) this.diag.tickGapMax = now - this.lastServiceAt;
    this.lastServiceAt = now;
    this.stallClock.tick(now, this.sequence);
    if (!this.granted) return;
    if (!this.sessionAnswered) {
      if (now - this.grantedAt >= POST_GRANT_WAIT_MS) { this.sessionNeverStarted(); return; }
      if (now - this.lastAckAt >= POST_GRANT_ACK_RESEND_MS) {
        this.lastAckAt = now;
        this.sendControl(F1999.Connect | F1999.Checksum);
      }
      return;
    }
    this.resendOldestUnacked(now);
    if (this.highestServerSeq >= this.nextServerSeq && now - this.lastNakAt >= NAK_MIN_MS) {
      const missing: number[] = [];
      for (let s = this.nextServerSeq; s < this.highestServerSeq && missing.length < 0x71; s++) {
        if (!this.held.has(s)) missing.push(s);
      }
      if (missing.length) {
        this.lastNakAt = now;
        this.diag.nakAt = now;
        this.diag.naks++;
        this.lost += missing.length;
        this.sendControl(F1999.ResendList | F1999.Checksum, buildSeqList1999(missing));
      }
    }
    if (!clockStalled && this.endCause === null && this.lastPacketAt && now - this.lastPacketAt > SERVER_TIMEOUT_MS) {
      this.emit({ type: 'serverTimeout' });
      const suspended = silenceIsOwnStall(this.stallClock.latest(now), now - this.lastPacketAt, SERVER_TIMEOUT_MS);
      this.closeFromServer(suspended ? 'client_suspended' : 'server_silent');
    }
  }
}

export { Group1999 };
