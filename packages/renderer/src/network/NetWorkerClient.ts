/**
 * RELEASE.gdle-30s-idle-drop — the page side of the worker-hosted session
 * connection (@ac/network NetWorker.ts). Same NetConnection surface as
 * ClientConnection; commands are posted to the worker, events come back in
 * order, and the synchronous getters (isConnected, link status, loss) read
 * the worker's latest snapshot.
 */
import {
  probeBridgeHealth, EOR_LOGIN_PROFILE,
  type BridgeHealth, type ConnectionEvent, type ConnectionListener, type GameMessageGroup, type LoginProfile,
  type LinkSample, type NetCommand, type NetConnection, type NetDiagnostics, type NetReply, type NetSnapshot,
} from '@ac/network';

/** The page's end of the worker (a Worker, or a MessagePort in tests). */
export interface NetWorkerEndpoint {
  postMessage(message: NetCommand, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (ev: MessageEvent<NetReply>) => void): void;
}

/**
 * How far the page ages the worker's last link sample by its own clock: a few
 * snapshot intervals (NET_SNAPSHOT_INTERVAL_MS 250 ms; a background worker may
 * tick at 1 Hz). Beyond that, a stale sample means the page was not running,
 * not that the server went quiet.
 */
export const SNAPSHOT_EXTRAPOLATION_MAX_MS = 2000;

/**
 * BUG.linkdead-busy-main-thread — the window over which the page reports its worst delivery lag of
 * the worker's messages (pageLagMaxMs covers the last one to two of these).
 */
export const PAGE_LAG_WINDOW_MS = 30_000;

/**
 * BUG.linkdead-busy-main-thread — the longest the page took to handle a worker message after the
 * worker posted it (now − snap.at on arrival), over the last PAGE_LAG_WINDOW_MS..2× that. The
 * worker stamps receives where packets arrive (ClientConnection.handlePacket), so a busy page
 * cannot age rxAgoMs; but its own copy of the link sample, its events and its link check all wait
 * in the port's queue behind the page's work, and this says how far behind it ran.
 */
export class PageLagWindow {
  private start = 0;
  private cur = 0;
  private prev = 0;

  constructor(private readonly windowMs: number = PAGE_LAG_WINDOW_MS) {}

  private roll(now: number): void {
    if (this.start === 0) { this.start = now; return; }
    const elapsed = now - this.start;
    if (elapsed < this.windowMs) return;
    this.prev = elapsed < 2 * this.windowMs ? this.cur : 0;
    this.cur = 0;
    this.start = now;
  }

  note(now: number, lagMs: number): void {
    this.roll(now);
    if (lagMs > this.cur) this.cur = lagMs;
  }

  max(now: number): number {
    this.roll(now);
    return Math.round(Math.max(this.cur, this.prev));
  }

  reset(): void { this.start = this.cur = this.prev = 0; }
}

/** Before the worker's first snapshot. */
const EMPTY_DIAG: NetDiagnostics = {
  rxAgoMs: null, rxMsgAgoMs: null, rxSeqAgoMs: null, rxFlags: null, rxOpcode: null, rxEvent: null,
  rxAck: 0, rxHigh: 0, rxHeld: 0, rxMissing: 0, fragHeld: 0, nakAgoMs: null, naks: 0,
  txSeq: 0, txUnacked: 0, txAckedBySrv: 0, srvNakAgoMs: null, srvNaks: 0, resent: 0, unsatisfied: 0, srvRejects: 0,
  txAgoMs: null, txSeqAgoMs: null, wsBuffered: 0, tickAgoMs: null, tickGapMaxMs: 0, rxPkts: 0, txPkts: 0, rxBytes: 0,
};

export class NetWorkerClient implements NetConnection {
  private listeners: ConnectionListener[] = [];
  private snap: NetSnapshot = { connected: false, link: { connected: false, secondsSinceLastPacket: 0 }, at: 0, loss: 0 };
  private url: string;
  private _datIterations = { portal: 0, cell: 0, language: 0 };
  private _loginProfile: LoginProfile;
  private readonly pageLag = new PageLagWindow();
  /** Callers of afterQueued, in the order of their markers; one that ran out of time stays, without its callback. */
  private readonly queued: Array<{ cb: (() => void) | null; withinMs: number; due: number | null }> = [];

  constructor(
    private readonly endpoint: NetWorkerEndpoint, url: string, opts: { loginProfile?: LoginProfile } = {},
    private readonly clock: () => number = Date.now,
  ) {
    this.url = url;
    this._loginProfile = opts.loginProfile ?? EOR_LOGIN_PROFILE;
    endpoint.addEventListener('message', (ev) => this.receive(ev.data));
    this.post({ t: 'init', url, loginProfile: opts.loginProfile });
  }

  private post(cmd: NetCommand, transfer?: Transferable[]): void {
    this.endpoint.postMessage(cmd, transfer);
  }

  private receive(reply: NetReply): void {
    // The time allowed starts with the first message handled, so the frame that asked doesn't use it up.
    for (const q of this.queued) q.due ??= this.clock() + q.withinMs;
    this.handle(reply);
    if (this.queued.length === 0) return;
    // A timer cannot keep this limit: the browser queues it behind the messages it is meant to cut short.
    const now = this.clock();
    for (const q of this.queued) if (q.cb && q.due !== null && now >= q.due) { const { cb } = q; q.cb = null; cb(); }
  }

  private handle(reply: NetReply): void {
    const now = this.clock();
    if (reply.snap.at > 0) this.pageLag.note(now, Math.max(0, now - reply.snap.at));
    this.snap = reply.snap;
    if (reply.t === 'marked') { this.queued.shift()?.cb?.(); return; }
    if (reply.t !== 'event') {
      if (reply.beat) this.post({ t: 'seen' }); // the worker holds its next timed snapshot for this
      return;
    }
    for (const listener of this.listeners) {
      try {
        listener(reply.event as ConnectionEvent);
      } catch (err) {
        console.error(`[AC:EMIT] Listener error for ${reply.event.type}:`, err);
      }
    }
  }

  get datIterations(): NetConnection['datIterations'] { return this._datIterations; }
  set datIterations(v: NetConnection['datIterations']) { this._datIterations = v; this.post({ t: 'set', datIterations: { ...v } }); }

  get loginProfile(): LoginProfile { return this._loginProfile; }
  set loginProfile(v: LoginProfile) { this._loginProfile = v; this.post({ t: 'set', loginProfile: v }); }

  get isConnected(): boolean { return this.snap.connected; }
  get bridgeUrl(): string { return this.url; }

  setUrl(url: string): void { this.url = url; this.post({ t: 'setUrl', url }); }
  connect(account: string, password: string): void { this.pageLag.reset(); this.post({ t: 'connect', account, password }); }

  disconnect(): void {
    // The page reads isConnected right after (logout, relaunch): false now,
    // as ClientConnection.disconnect() makes it synchronously.
    this.snap = { ...this.snap, connected: false, link: { connected: false, secondsSinceLastPacket: 0 } };
    this.post({ t: 'disconnect' });
  }

  sendMessage(messageBytes: Uint8Array, queue?: GameMessageGroup): void {
    // Copy only this view (a clone of a subarray would copy its whole buffer)
    // and hand the copy over without another clone.
    const bytes = messageBytes.slice();
    this.post({ t: 'send', bytes, queue }, [bytes.buffer]);
  }

  sendCharacterLogOff(): void { this.post({ t: 'logOff' }); }

  requestRoutinesGrant(): void { this.post({ t: 'routines' }); }

  sendBridgeText(text: string): void { this.post({ t: 'text', text }); }

  handover(): void { this.post({ t: 'handover' }); }

  afterQueued(cb: () => void, withinMs: number): void {
    this.queued.push({ cb, withinMs, due: null });
    this.post({ t: 'mark' });
  }

  /** The bridge's text health probe needs no session: it runs on the page. */
  checkHealth(): Promise<BridgeHealth> { return probeBridgeHealth(this.url); }

  /**
   * The worker's link sample, aged by at most SNAPSHOT_EXTRAPOLATION_MAX_MS.
   *
   * BUG.hidden-tab-session-drop — the worker refreshes the sample every
   * NET_SNAPSHOT_INTERVAL_MS, so a silent server shows up in the samples
   * themselves (secondsSinceLastPacket grows in each). Ageing a sample by the
   * page's own clock only covers the gap between two of them. When the page
   * itself stalled (a frozen background tab, a long main-thread task) its
   * timers can run before the worker's queued samples are delivered, and an
   * unbounded age made a healthy session read as silent for the whole stall:
   * the 40 s DISCONNECT_TIME check (main.ts link tick) then raised ServerDied
   * on a live session. Retail ran its network layer in the same frame as that
   * check, so the check never saw a sample older than the frame.
   * The worker thread's latest stop (NET.client-suspended-endcause) ages by
   * the same amount. A session that has ended keeps its stop as it stood at
   * the end, not aged (BUG.sleep-close-before-linkcheck: LinkCheck.deadSessionCause).
   */
  getLinkStatus(now: number = this.clock()): LinkSample {
    const { link, at } = this.snap;
    if (!link.connected) return { connected: false, secondsSinceLastPacket: 0, ...(link.stall ? { stall: link.stall } : {}) };
    const age = Math.min(Math.max(0, now - at), SNAPSHOT_EXTRAPOLATION_MAX_MS);
    const stall = link.stall ? { ...link.stall, agoMs: link.stall.agoMs + age } : null;
    return { connected: true, secondsSinceLastPacket: link.secondsSinceLastPacket + age / 1000, stall, frozenMs: link.frozenMs ?? 0 };
  }

  getPacketLossPercentage(): number { return this.snap.loss; }

  /**
   * OBS.dm-stall-diagnostics — the worker's diagnostics as last sampled, with
   * how old that sample is by the page's clock (snapAgeMs): a large age means
   * the worker's snapshots stopped reaching the page (a stalled worker or
   * page), not that the values went stale on their own.
   */
  getDiagnostics(now: number = this.clock()): NetDiagnostics {
    const d = this.snap.diag ?? EMPTY_DIAG;
    return {
      ...d,
      snapAgeMs: this.snap.at > 0 ? Math.max(0, Math.round(now - this.snap.at)) : null,
      pageLagMaxMs: this.pageLag.max(now),
    };
  }

  on(listener: ConnectionListener): void { this.listeners.push(listener); }
  off(listener: ConnectionListener): void { this.listeners = this.listeners.filter(l => l !== listener); }
}

/**
 * The session connection for the page: the worker-hosted one, unless the
 * page asks for the in-thread connection (`?networker=0`, debugging and A/B)
 * or the browser cannot start a module worker.
 */
export function createNetConnection(
  url: string,
  opts: { loginProfile?: LoginProfile; search?: string; inThread: (url: string) => NetConnection },
): { connection: NetConnection; inWorker: boolean } {
  const params = new URLSearchParams(opts.search ?? '');
  if (params.get('networker') !== '0' && typeof Worker !== 'undefined') {
    try {
      const worker = new Worker(new URL('./net.worker.ts', import.meta.url), { type: 'module', name: 'acjs-net' });
      return { connection: new NetWorkerClient(worker, url, { loginProfile: opts.loginProfile }), inWorker: true };
    } catch (err) {
      console.warn('[AC] network worker unavailable — running the connection on the page:', err);
    }
  }
  return { connection: opts.inThread(url), inWorker: false };
}
