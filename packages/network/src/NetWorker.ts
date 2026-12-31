/**
 * RELEASE.gdle-30s-idle-drop — the session's network connection in a Web
 * Worker.
 *
 * Retail's network layer runs every frame regardless of what the renderer is
 * doing, so ACKs, NAKs and the ~3 s flow keepalive
 * (ClientConnection.FLOW_KEEPALIVE_INTERVAL_MS) never stop. Ours ran on the
 * page's main thread, and a long main-thread task (world entry: terrain, the
 * first object ring, shader links) stopped them all: 84 s under software
 * WebGL, long enough for ACE's 60 s session timeout and GDLE's 30 s idle
 * drop. `hostClientConnection` runs the unchanged ClientConnection inside a
 * worker; the page talks to it through NetWorkerClient (renderer), which
 * implements the same NetConnection surface. Incoming events queue on the
 * page while it is busy and are handled in order once it frees.
 */
import type { BridgeHealth, ConnectionEvent, ConnectionListener } from './ClientConnection.js';
import { createConnection } from './createConnection.js';
import type { GameMessageGroup } from './GameMessageGroup.js';
import type { LoginProfile } from './LoginProfile.js';
import type { NetDiagnostics } from './NetDiagnostics.js';
import { PacedBeat } from './PacedBeat.js';
import type { LinkSample } from './ThreadStall.js';

/** What the page uses of a session connection (ClientConnection or NetWorkerClient). */
export interface NetConnection {
  datIterations: { portal: number; cell: number; language: number };
  loginProfile: LoginProfile;
  readonly isConnected: boolean;
  readonly bridgeUrl: string;
  setUrl(url: string): void;
  connect(account: string, password: string): void;
  disconnect(): void;
  sendMessage(messageBytes: Uint8Array, queue?: GameMessageGroup): void;
  sendCharacterLogOff(): void;
  /** Ask the bridge for the /routines token; answered by a 'routinesGrant' event. */
  requestRoutinesGrant(): void;
  /** A text frame to the bridge (the hosted connector's relay answers and state). */
  sendBridgeText(text: string): void;
  /**
   * Move the live session to the bridge's new deployment (its draining notice said it can;
   * SocketHandover.ts): answered by a 'handover' event (data = HandoverResult).
   */
  handover(): void;
  /**
   * Call back once every message already waiting for the page has been handled (the worker answers a marker in the same
   * line), or, once `withinMs` has passed, as soon as the message being handled is done; once either way. Absent on a
   * connection that runs on the page: it has no such line.
   */
  afterQueued?(cb: () => void, withinMs: number): void;
  checkHealth(): Promise<BridgeHealth>;
  getLinkStatus(now?: number): LinkSample;
  getPacketLossPercentage(): number;
  /** OBS.dm-stall-diagnostics — the connection's sequencing state now (NetDiagnostics.ts). */
  getDiagnostics(now?: number): NetDiagnostics;
  on(listener: ConnectionListener): void;
  off(listener: ConnectionListener): void;
}

/** The worker's view of its connection, sent with every event and on a timer. */
export interface NetSnapshot {
  connected: boolean;
  link: LinkSample;
  /** Date.now() when `link` was sampled. */
  at: number;
  loss: number;
  /** OBS.dm-stall-diagnostics — the connection's diagnostics, sampled with `link`. */
  diag?: NetDiagnostics;
}

export type NetCommand =
  | { t: 'init'; url: string; loginProfile?: LoginProfile }
  | { t: 'set'; datIterations?: NetConnection['datIterations']; loginProfile?: LoginProfile }
  | { t: 'setUrl'; url: string }
  | { t: 'connect'; account: string; password: string }
  | { t: 'disconnect' }
  | { t: 'send'; bytes: Uint8Array; queue?: GameMessageGroup }
  | { t: 'logOff' }
  | { t: 'routines' }
  | { t: 'text'; text: string }
  | { t: 'handover' }
  /** The page handled the last timed snapshot (`beat`): the next may go. Answered by nothing. */
  | { t: 'seen' }
  /** Answered by `marked`, behind every message sent before it (afterQueued). */
  | { t: 'mark' };

export type NetReply =
  | { t: 'event'; event: ConnectionEvent; snap: NetSnapshot }
  /** `beat`: the timed one; the page answers it with `seen`. */
  | { t: 'snap'; snap: NetSnapshot; beat?: true }
  | { t: 'marked'; snap: NetSnapshot };

/** The side of a MessagePort / worker scope the host needs. */
export interface NetPort {
  postMessage(message: NetReply): void;
  addEventListener(type: 'message', listener: (ev: { data: NetCommand }) => void): void;
}

/**
 * How often the worker refreshes the page's snapshot between events, one at a time (PacedBeat): until 2026-12-31 it went
 * out whether or not the page had taken the last, so a page behind on its messages got four more a second in the same
 * line (BUG.net-snapshot-beats-queue). Events are never held back.
 */
export const NET_SNAPSHOT_INTERVAL_MS = 250;

/**
 * Run a ClientConnection behind `port` (a worker's `self`, or one end of a
 * MessageChannel in tests). Returns a stop function (clears the snapshot timer).
 */
export function hostClientConnection(port: NetPort): () => void {
  let conn: NetConnection | null = null;
  let beat: PacedBeat | null = null;
  const snapshot = (): NetSnapshot => {
    const now = Date.now();
    return {
      connected: conn?.isConnected ?? false,
      link: conn ? conn.getLinkStatus(now) : { connected: false, secondsSinceLastPacket: 0 },
      at: now,
      loss: conn?.getPacketLossPercentage() ?? 0,
      ...(conn ? { diag: conn.getDiagnostics(now) } : {}),
    };
  };
  port.addEventListener('message', (ev) => {
    const cmd = ev.data;
    // A page that was stopped took an old one: the current state follows at once.
    if (cmd.t === 'seen') { beat?.done(true); return; }
    if (cmd.t === 'mark') { port.postMessage({ t: 'marked', snap: snapshot() }); return; }
    if (cmd.t === 'init') {
      conn = createConnection(cmd.url, cmd.loginProfile ? { loginProfile: cmd.loginProfile } : {});
      conn.on((event) => port.postMessage({ t: 'event', event, snap: snapshot() }));
      beat?.stop();
      beat = new PacedBeat(() => port.postMessage({ t: 'snap', snap: snapshot(), beat: true }), NET_SNAPSHOT_INTERVAL_MS);
      return;
    }
    if (!conn) return;
    switch (cmd.t) {
      case 'set':
        if (cmd.datIterations) conn.datIterations = cmd.datIterations;
        if (cmd.loginProfile) conn.loginProfile = cmd.loginProfile;
        break;
      case 'setUrl': conn.setUrl(cmd.url); break;
      case 'connect': conn.connect(cmd.account, cmd.password); break;
      case 'disconnect': conn.disconnect(); break;
      case 'send': conn.sendMessage(cmd.bytes, cmd.queue); break;
      case 'logOff': conn.sendCharacterLogOff(); break;
      case 'routines': conn.requestRoutinesGrant(); break;
      case 'text': conn.sendBridgeText(cmd.text); break;
      case 'handover': conn.handover(); break;
    }
    port.postMessage({ t: 'snap', snap: snapshot() });
  });
  return () => beat?.stop();
}
