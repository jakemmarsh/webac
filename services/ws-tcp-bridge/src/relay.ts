/**
 * AGENT.hosted-mcp-connector — the relay between the bridge's /mcp endpoint
 * and the player's own game tab (docs/hosted-agent-connector.md §4). Calls go
 * down the account's existing game WebSocket as JSON text frames (game data
 * stays binary); the tab runs them on its agent API (window.__acAgent) and
 * answers. The bridge is the only party that knows which tab belongs to which
 * account: it read the account from the server's CharacterList (routines.ts).
 *
 *   bridge → tab  {"agent":{"id":17,"method":"observe","args":[{…}],"deadlineMs":30000,"app":"ChatGPT"}}
 *   tab → bridge  {"agentResult":{"id":17,"ok":true,"result":…}} | {"agentResult":{"id":17,"ok":false,"error":"…"}}
 *   tab → bridge  {"agentState":{"relay":"on"|"off","character":"Name"|null,"screen":"world"}}
 *
 * A tab runs relay calls only after it has opted in (relay "on"). No password
 * passes through here: the AI plays the tab the player logged in themselves.
 */

export interface RelayPeer {
  /** The game WebSocket's text send. */
  send(text: string): void;
}

export interface RelayEntry {
  peer: RelayPeer;
  /** server key + account (routinesServer + the CharacterList's account). */
  key: string;
  relayOn: boolean;
  /**
   * The tab has said whether its switch is on (a state frame). False from the registration (a handover's adopt, a login's
   * CharacterList, a relay link) until its first one, moments later: until then `relayOn` false means "not known yet".
   */
  announced: boolean;
  registeredAt: number;
  /** The tab's last unpair (ms): grants made before it are refused (oauth.ts header). */
  revokedBefore: number;
  character: string | null;
  screen: string | null;
  pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>;
  /** The grants (OwnerOffer.id) whose owner token this connection was already sent. */
  ownerSent: Set<string>;
  /** Slices of big answers still arriving, by call id. */
  parts: Map<number, { n: number; slices: Array<string | undefined> }>;
  updatedAt: number;
}

export const accountKey = (server: string, account: string): string => `${server}:${account.toLowerCase()}`;

/** A tab's text frame, if it is one of the relay's. */
/** A big answer arrives in slices of its JSON text (relayTab.ts RESULT_PART_CHARS); at most this many. */
export const MAX_RESULT_PARTS = 64;

export function parseRelayFrame(text: string): { kind: 'result'; id: number; ok: boolean; result?: unknown; error?: string } | { kind: 'state'; relay: boolean; character: string | null; screen: string | null; revokedBefore: number } | { kind: 'part'; id: number; i: number; n: number; data: string } | null {
  if (!text.startsWith('{')) return null;
  let o: unknown;
  try { o = JSON.parse(text); } catch { return null; }
  if (!o || typeof o !== 'object') return null;
  const part = (o as { agentResultPart?: { id?: unknown; i?: unknown; n?: unknown; data?: unknown } }).agentResultPart;
  if (part) {
    const { id, i, n, data } = part;
    if (typeof id !== 'number' || typeof data !== 'string' || !Number.isInteger(i) || !Number.isInteger(n) || (n as number) < 1 || (n as number) > MAX_RESULT_PARTS || (i as number) < 0 || (i as number) >= (n as number)) return null;
    return { kind: 'part', id, i: i as number, n: n as number, data };
  }
  const r = (o as { agentResult?: { id?: unknown; ok?: unknown; result?: unknown; error?: unknown } }).agentResult;
  if (r && typeof r.id === 'number') return { kind: 'result', id: r.id, ok: r.ok === true, ...(r.ok === true ? { result: r.result } : { error: typeof r.error === 'string' ? r.error : 'the tab refused the call' }) };
  const st = (o as { agentState?: { relay?: unknown; character?: unknown; screen?: unknown; revokedBefore?: unknown } }).agentState;
  if (st) return { kind: 'state', relay: st.relay === 'on', character: typeof st.character === 'string' ? st.character : null, screen: typeof st.screen === 'string' ? st.screen : null, revokedBefore: typeof st.revokedBefore === 'number' && Number.isFinite(st.revokedBefore) ? st.revokedBefore : 0 };
  return null;
}

/** Calls per account (docs/hosted-agent-connector.md §6): a 20-call burst, 10/s sustained, 50,000 a day. */
export const RATE = { burst: 20, perSec: 10, perDay: 50_000 };

/** No tab is logged in on the account the call names (ac_status says the same: tools/ac-agent/tools.ts). */
export const OTHER_TAB_HINT = 'If the game is open on another server or account, the player types /automation ai on in that tab.';
export const NOT_OPEN = `your game is not open: log in on playwebac.com in a browser tab, then try again. ${OTHER_TAB_HINT}`;

export const DISCONNECTED = 'the game disconnected; it reconnects on its own. Call ac_status, then retry';
/** The screen a tab names just before it closes because the game server ended its session: it does not come back by itself. */
export const SESSION_ENDED_SCREEN = 'session-ended';
export const SESSION_ENDED = 'the game server ended this character\'s session (it may be restarting, or the account logged in elsewhere). It does not reconnect on its own: the player logs in again on playwebac.com';
export const TAB_OFF = 'AI play is switched off in this tab (the player types /automation ai on in the game)';
/** The tab dropped, or the bridge restarted, moments ago: nothing is wrong with the pairing. */
export const RECONNECTING = 'the player\'s game tab is reconnecting after a short interruption on our side or theirs. The pairing is fine: wait 10 seconds and try again. If it lasts more than two minutes, ask the player whether the game is still open';
/** How long after a restart, or after a tab dropped, a missing tab is taken for one on its way back. */
export const RECONNECT_WINDOW_MS = 120_000;
/** How long a call waits for such a tab before answering RECONNECTING (nothing was sent yet, so waiting is safe). */
export const RECONNECT_HOLD_MS = 12_000;

export class AgentRelay {
  private byKey = new Map<string, RelayEntry>();
  private byPeer = new Map<RelayPeer, RelayEntry>();
  private nextId = 1;
  private buckets = new Map<string, { tokens: number; at: number; day: number; dayCount: number }>();

  /** When a tab with AI play on last dropped, by account (RECONNECT_WINDOW_MS). */
  private droppedAt = new Map<string, number>();
  private readonly startedAt: number;

  /**
   * `resumed`: tabs from before this process may be on their way back (the bridge's pairings outlive it), so for
   * RECONNECT_WINDOW_MS a missing one is waited for.
   */
  constructor(private readonly now: () => number = () => Date.now(), private readonly resumed = false, private readonly holdMs = RECONNECT_HOLD_MS) { this.startedAt = now(); }

  /** Whether this account's missing tab (any account's, with no key) is likely on its way back, or just is and hasn't said if its switch is on. */
  reconnecting(key: string | null = null): boolean {
    const e = key ? this.byKey.get(key) : undefined;
    if (e) return !e.announced && this.now() - e.registeredAt < RECONNECT_WINDOW_MS;
    if (this.resumed && this.now() - this.startedAt < RECONNECT_WINDOW_MS) return true;
    const at = key ? this.droppedAt.get(key) : undefined;
    return at !== undefined && this.now() - at < RECONNECT_WINDOW_MS;
  }

  /** Wait for `there` while tabs are coming back; false when they didn't in time (or none is expected). */
  async awaitBack(there: () => boolean, key: string | null = null): Promise<boolean> {
    if (there()) return true;
    if (!this.reconnecting(key)) return false;
    for (let left = this.holdMs; left > 0; left -= 250) {
      await new Promise((r) => setTimeout(r, Math.min(250, left)));
      if (there()) return true;
    }
    return false;
  }

  /**
   * Wait for the account's tab when it is on its way back, until it has said whether its switch is on; RECONNECTING when
   * it doesn't in time. A registered tab that hadn't said yet was answered TAB_OFF: in prod a new bridge adopted a
   * session at 22:27:58.591Z, the tab's first frames came 28 ms later, and a call between the two was told that the
   * player had switched AI play off (2026-12-24). A tab that says it is off is off at once.
   */
  async ready(key: string): Promise<void> {
    if (this.reconnecting(key) && !(await this.awaitBack(() => !!this.byKey.get(key)?.announced, key)) && this.reconnecting(key)) throw new Error(RECONNECTING);
  }

  /** A logged-in session's tab (the latest login of an account replaces the earlier one, as the server does). */
  register(peer: RelayPeer, key: string): RelayEntry {
    const old = this.byKey.get(key);
    if (old && old.peer !== peer) this.supersede(old);
    const existing = this.byPeer.get(peer);
    // (A superseded entry of this same socket, still answering old calls, becomes the account's again.)
    if (existing) { if (existing.key !== key) { existing.relayOn = false; existing.announced = false; existing.registeredAt = this.now(); } existing.key = key; this.byKey.set(key, existing); return existing; }
    const e: RelayEntry = { peer, key, relayOn: false, announced: false, registeredAt: this.now(), revokedBefore: 0, ownerSent: new Set(), parts: new Map(), character: null, screen: null, pending: new Map(), updatedAt: this.now() };
    this.byKey.set(key, e);
    this.byPeer.set(peer, e);
    return e;
  }

  /**
   * Another socket now carries the account's relay (the tab's relay link to a new deployment, a handover, or a newer
   * login): new calls go there, and the calls already sent down this one keep waiting for its answer. The tab answers
   * on the socket a call came down (relayTab.ts handle's `send`), so a wait in flight when the tab linked afresh was
   * failed as "the game disconnected" by a game that never left (hosted connector, prod 2026-12-20). The entry goes
   * with its last pending call, or when the socket closes (`remove`: then they do fail, as before).
   */
  private supersede(e: RelayEntry): void {
    if (this.byKey.get(e.key) === e) this.byKey.delete(e.key);
    if (!e.pending.size) this.byPeer.delete(e.peer);
  }

  /** A superseded entry (no longer its account's) with nothing left to answer is let go. */
  private settle(e: RelayEntry): void {
    if (!e.pending.size && this.byKey.get(e.key) !== e && this.byPeer.get(e.peer) === e) this.byPeer.delete(e.peer);
  }

  /** The session closed: its calls fail with the reconnect advice. */
  remove(peer: RelayPeer): void {
    const e = this.byPeer.get(peer);
    if (!e) return;
    this.byPeer.delete(peer);
    if (this.byKey.get(e.key) === e) {
      this.byKey.delete(e.key);
      if (e.screen !== SESSION_ENDED_SCREEN && (e.relayOn || !e.announced)) {
        this.droppedAt.set(e.key, this.now());
        if (this.droppedAt.size > 1000) for (const [k, at] of this.droppedAt) if (this.now() - at > RECONNECT_WINDOW_MS) this.droppedAt.delete(k);
      }
    }
    for (const [, p] of e.pending) { clearTimeout(p.timer); p.reject(new Error(e.screen === SESSION_ENDED_SCREEN ? SESSION_ENDED : DISCONNECTED)); }
    e.pending.clear();
  }

  /**
   * A text frame from a session; true when it was the relay's. `ownKey` is the account the session is logged
   * in as (or linked for): a state frame from a session the relay has lost (no entry for it, and none for the
   * account) registers it again, so `/automation ai on` (which sends the state) always relinks the tab.
   */
  onText(peer: RelayPeer, text: string, ownKey: string | null = null): boolean {
    const f = parseRelayFrame(text);
    if (!f) return false;
    if (f.kind === 'state' && ownKey && !this.byPeer.has(peer) && !this.byKey.has(ownKey)) this.register(peer, ownKey);
    const e = this.byPeer.get(peer);
    if (!e) return true;
    e.updatedAt = this.now();
    // A superseded socket only answers the calls it was sent: the account's state is the newer socket's. With the
    // newer one gone (it closed first), this one is the account's again.
    if (f.kind === 'state' && this.byKey.get(e.key) !== e) { if (this.byKey.has(e.key)) return true; this.byKey.set(e.key, e); }
    if (f.kind === 'state') { e.relayOn = f.relay; e.announced = true; e.character = f.character; e.screen = f.screen; e.revokedBefore = f.revokedBefore; return true; }
    if (f.kind === 'part') {
      // Only for a call still waiting; the slices join back into the agentResult text.
      if (!e.pending.has(f.id)) return true;
      const got = e.parts.get(f.id) ?? { n: f.n, slices: Array.from({ length: f.n }, (): string | undefined => undefined) };
      if (got.n !== f.n) { e.parts.delete(f.id); return true; }
      got.slices[f.i] = f.data;
      e.parts.set(f.id, got);
      if (got.slices.some((x) => x === undefined)) return true;
      e.parts.delete(f.id);
      const whole = parseRelayFrame(got.slices.join(''));
      if (!whole || whole.kind !== 'result' || whole.id !== f.id) return true;
      return this.onResult(e, whole);
    }
    return this.onResult(e, f);
  }

  private onResult(e: RelayEntry, f: { id: number; ok: boolean; result?: unknown; error?: string }): boolean {
    const p = e.pending.get(f.id);
    if (!p) return true;
    e.pending.delete(f.id);
    clearTimeout(p.timer);
    this.settle(e);
    if (f.ok) p.resolve(f.result); else p.reject(new Error(f.error ?? 'the call failed'));
    return true;
  }

  entry(key: string): RelayEntry | undefined { return this.byKey.get(key); }

  /** This session's own entry (not another session's that holds the same account). */
  entryOf(peer: RelayPeer): RelayEntry | undefined { return this.byPeer.get(peer); }

  /** Whether this session is the one the relay calls for its account. */
  holds(peer: RelayPeer): boolean { const e = this.byPeer.get(peer); return !!e && this.byKey.get(e.key) === e; }

  /** Why this account's next call must wait, or null (and the call is counted). */
  overLimit(key: string): string | null {
    const t = this.now();
    const day = Math.floor(t / 86_400_000);
    const b = this.buckets.get(key) ?? { tokens: RATE.burst, at: t, day, dayCount: 0 };
    b.tokens = Math.min(RATE.burst, b.tokens + ((t - b.at) / 1000) * RATE.perSec);
    b.at = t;
    if (b.day !== day) { b.day = day; b.dayCount = 0; }
    this.buckets.set(key, b);
    if (b.dayCount >= RATE.perDay) return `the daily limit of ${RATE.perDay} calls is used up; it resets at 00:00 UTC`;
    if (b.tokens < 1) return `too many calls: wait ${Math.max(0.1, (1 - b.tokens) / RATE.perSec).toFixed(1)} s`;
    b.tokens -= 1;
    b.dayCount += 1;
    return null;
  }

  /**
   * Call the tab's agent API (`method` on window.__acAgent); rejects with why when it can't. `app` is who calls, for
   * the tab's own lines ("[ChatGPT] …"). A tab that just dropped is waited for a while (awaitBack).
   */
  async call(key: string, method: string, args: unknown[] = [], deadlineMs = 30_000, app: string | null = null): Promise<unknown> {
    if (this.reconnecting(key)) await this.ready(key); // a call to a tab that is here goes out at once
    const e = this.byKey.get(key);
    if (!e) throw new Error(NOT_OPEN);
    if (!e.relayOn) throw new Error(TAB_OFF);
    const limited = this.overLimit(key);
    if (limited) throw new Error(limited);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      // The tab enforces the deadline on its side too; this one covers a tab that went quiet.
      const timer = setTimeout(() => { e.pending.delete(id); e.parts.delete(id); this.settle(e); reject(new Error(`no answer from the game in ${Math.round((deadlineMs + 5000) / 1000)} s`)); }, deadlineMs + 5000);
      e.pending.set(id, { resolve, reject, timer });
      try { e.peer.send(JSON.stringify({ agent: { id, method, args, deadlineMs, ...(app ? { app } : {}) } })); } catch (err) { clearTimeout(timer); e.pending.delete(id); reject(err as Error); }
    });
  }
}
