/**
 * DreamWeave fork, auto-play: whether the character is inside a Thread, as the server says (ACE's AutoPlayZone wire).
 *
 * A Thread is a private instance of public landblocks and nothing else on the wire names the instance, so ACE says it:
 *  - C2S 0x44570005 AutoPlayZoneSubscribe: u32 version (1), u32 flags (0);
 *  - S2C 0x44570006 AutoPlayZoneUpdate: u32 version (1), u32 flags (bit 0 = in a Thread), sent once on subscribe and
 *    after every teleport completes.
 * ClientConnection hands an unknown message over as { type: 'direct', opcode, payload } with the opcode consumed (as
 * for the quest status feed, quests/questStatus.ts), so `parseZoneUpdate` takes the body only.
 *
 * The state is 'unknown' at session start, after a disconnect, and from a portal's start until the arrival's update
 * (invalidate): auto-play refuses to start until the server has answered (fail closed). Pure apart from the injected `send` and `log`.
 */
export const AUTO_PLAY_ZONE_SUBSCRIBE = 0x44570005;
export const AUTO_PLAY_ZONE_UPDATE = 0x44570006;
export const AUTO_PLAY_ZONE_VERSION = 1;
const FLAG_IN_THREAD = 1;
const BODY_BYTES = 8;

export type ThreadZoneState = 'unknown' | 'outside' | 'inside';

/** The whole C2S message: u32 opcode, u32 version 1, u32 flags 0, little-endian. */
export function buildZoneSubscribeMessage(): Uint8Array {
  const b = new Uint8Array(4 + BODY_BYTES);
  const v = new DataView(b.buffer);
  v.setUint32(0, AUTO_PLAY_ZONE_SUBSCRIBE, true);
  v.setUint32(4, AUTO_PLAY_ZONE_VERSION, true);
  v.setUint32(8, 0, true);
  return b;
}

/** An S2C update body (after the opcode); null when it is short or another version. Never throws. */
export function parseZoneUpdate(payload: Uint8Array): { inThread: boolean } | null {
  if (!(payload instanceof Uint8Array) || payload.length < BODY_BYTES) return null;
  const v = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  if (v.getUint32(0, true) !== AUTO_PLAY_ZONE_VERSION) return null;
  return { inThread: (v.getUint32(4, true) & FLAG_IN_THREAD) !== 0 };
}

export interface ThreadZoneFeedDeps {
  /** Sends one whole game message (opcode included). Throwing leaves the feed unsubscribed. */
  send: (bytes: Uint8Array) => void;
  log: (text: string) => void;
}

/** Connection events that end the session (the next one subscribes again); as the quest status feed. */
const SESSION_END_EVENTS = new Set(['disconnected']);

export class ThreadZoneFeed {
  private subscribed = false;
  private errorLogged = false;
  private current: ThreadZoneState = 'unknown';
  /** Called on every change of state. */
  onChange: ((s: ThreadZoneState) => void) | null = null;

  constructor(private readonly deps: ThreadZoneFeedDeps) {}

  get state(): ThreadZoneState { return this.current; }
  get isSubscribed(): boolean { return this.subscribed; }

  /** Whether a Subscribe went out now (false when already subscribed this session, or the send threw). */
  subscribeOnce(): boolean {
    if (this.subscribed) return false;
    try {
      this.deps.send(buildZoneSubscribeMessage());
    } catch (e) {
      this.deps.log(`auto-play zone: subscribe failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
    this.subscribed = true;
    return true;
  }

  /** Feed every connection event here; returns whether it was a zone update. */
  onConnectionEvent(e: { type: string; data?: unknown }): boolean {
    if (SESSION_END_EVENTS.has(e.type)) { this.reset(); return false; }
    if (e.type !== 'message') return false;
    const m = e.data as { type?: string; opcode?: number; payload?: Uint8Array } | undefined;
    if (!m || m.type !== 'direct' || m.opcode !== AUTO_PLAY_ZONE_UPDATE) return false;
    if (!this.subscribed) return true; // not asked for (or from before a reset): ignored
    const r = parseZoneUpdate(m.payload as Uint8Array);
    if (!r) {
      if (!this.errorLogged) { this.errorLogged = true; this.deps.log(`auto-play zone: update ignored (${m.payload?.length ?? 0} bytes)`); }
      return true;
    }
    this.set(r.inThread ? 'inside' : 'outside');
    return true;
  }

  /**
   * A portal began: the zone said for the place left is stale until the server's update for the arrival (sent on every
   * completed teleport while subscribed), so unknown until then. The subscription stays.
   */
  invalidate(): void { this.set('unknown'); }

  /** The session ended: unknown again, and the subscribe re-armed. */
  reset(): void {
    this.subscribed = false;
    this.errorLogged = false;
    this.set('unknown');
  }

  private set(s: ThreadZoneState): void {
    if (s === this.current) return;
    this.current = s;
    try { this.onChange?.(s); } catch (e) { this.deps.log(`auto-play zone: listener failed: ${e instanceof Error ? e.message : String(e)}`); }
  }
}
