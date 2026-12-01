/**
 * DreamWeave quest status feed: the session glue between the wire (questStatus.ts) and the store
 * (questStatusStore.ts). Pure apart from the injected `send` and `log`; main.ts hands it every connection event.
 *
 *  - subscribeOnce(): sends QuestStatusSubscribe (opcode + buildSubscribe(1)) once per session; reset() re-arms it
 *    (a disconnect or a teardown), so a reconnect or a relog subscribes again.
 *  - onConnectionEvent(): feed it messages IN SESSION ORDER (main.ts calls it from the gated session-event handler,
 *    the same queue as DeleteObject, so a held Delete cannot run after a newer Update); a generic 'message' event with the 0x44570004 opcode is parsed and applied. A parse
 *    error keeps the state and is logged once per session. A disconnect resets.
 *  - forgetObject(): DeleteObject drops the guid.
 */
import { QUEST_STATUS_UPDATE, QUEST_STATUS_VERSION, QUEST_STATUS_SUBSCRIBE, buildSubscribe, parseQuestStatusUpdate } from './questStatus.js';
import type { QuestStatusStore } from './questStatusStore.js';

export interface QuestStatusFeedDeps {
  store: QuestStatusStore;
  /** Sends one whole game message (opcode included). Throwing leaves the feed unsubscribed. */
  send: (bytes: Uint8Array) => void;
  log: (text: string) => void;
}

/** The full C2S message: u32 opcode, then the 8-byte body. */
export function buildSubscribeMessage(version = QUEST_STATUS_VERSION): Uint8Array {
  const body = buildSubscribe(version);
  const b = new Uint8Array(4 + body.length);
  new DataView(b.buffer).setUint32(0, QUEST_STATUS_SUBSCRIBE, true);
  b.set(body, 4);
  return b;
}

/** Connection events that end the session's feed (the next session subscribes again). */
// Only 'disconnected': serverTimeout and error are transient (the session carries on after a stall).
const SESSION_END_EVENTS = new Set(['disconnected']);

export class QuestStatusFeed {
  private subscribed = false;
  private errorLogged = false;

  constructor(private readonly deps: QuestStatusFeedDeps) {}

  get isSubscribed(): boolean { return this.subscribed; }

  /** Whether a Subscribe went out now (false when already subscribed this session, or the send threw). */
  subscribeOnce(): boolean {
    if (this.subscribed) return false;
    try {
      this.deps.send(buildSubscribeMessage());
    } catch (e) {
      this.deps.log(`quest status: subscribe failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
    this.subscribed = true;
    return true;
  }

  /** Feed every connection event here; returns whether it was a quest status update. */
  onConnectionEvent(e: { type: string; data?: unknown }): boolean {
    if (SESSION_END_EVENTS.has(e.type)) { this.reset(); return false; }
    if (e.type !== 'message') return false;
    const m = e.data as { type?: string; opcode?: number; payload?: Uint8Array } | undefined;
    if (!m || m.type !== 'direct' || m.opcode !== QUEST_STATUS_UPDATE) return false;
    if (!this.subscribed) return true; // an update we did not ask for (or from before a reset) is ignored
    const r = parseQuestStatusUpdate(m.payload as Uint8Array);
    if (r.ok) this.deps.store.apply(r.msg);
    else if (!this.errorLogged) {
      this.errorLogged = true;
      this.deps.log(`quest status: update ignored (${r.error.reason}: ${r.error.detail})`);
    }
    return true;
  }

  /** DeleteObject. */
  forgetObject(guid: number): void { this.deps.store.forget(guid); }

  /** The session ended (disconnect, logout, world exit): clear the store and re-arm the subscribe. */
  reset(): void {
    this.subscribed = false;
    this.errorLogged = false;
    this.deps.store.clear();
  }
}
