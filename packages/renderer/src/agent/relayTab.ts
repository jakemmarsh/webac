/**
 * AGENT.hosted-mcp-connector — the tab's side of the relay
 * (docs/hosted-agent-connector.md §4.2): a call the bridge sends down the game
 * WebSocket runs on this tab's agent API surface (the same table the local
 * daemon drives through window.__acAgent) and its answer goes back up.
 *
 * - Only while the tab has opted in (`on`); otherwise every call is refused.
 * - Acting calls one at a time, in arrival order; reading calls (READ_METHODS)
 *   answer at once, so an observe never waits behind a long walk (an AI
 *   sends calls in parallel, and a queued one timed out on its side).
 *   A wait (ac_wait) is not in that line either (WAIT_METHOD): it acts on
 *   nothing, and a 60 s wait ahead of an attack sent with it would hold the
 *   attack past the bridge's own deadline for it (deadline + 5 s), which then
 *   answered "no answer from the game" while the attack ran later. It is
 *   still gated as the AI's call (refused while the player has control).
 * - An acting call past its deadline keeps going in the game and answers
 *   "still in progress" (ok): the hosted connector keeps every call under
 *   the AI app's tool timeout, and the task's own task-done event (ac_wait)
 *   reports the end. Stopping it there made a 30 m walk to a vendor a
 *   failure (Jake, 2026-10-10: Claude gave up after "use" failed at 60 s).
 */
import { READ_METHODS, stillInProgressMessage } from './claudeControl.js';

export interface RelayCall { id: number; method: string; args: unknown[]; deadlineMs: number; /** The AI app calling. */ app?: string }

/** The agent surface's wait (ac_wait): it sleeps until an event, so it runs beside the acting calls, not in their line. */
export const WAIT_METHOD = 'wait';

/**
 * The bridge caps one WebSocket message at 64 KB (BRIDGE_MAX_PAYLOAD), sized for game packets; a
 * screenshot answer is bigger, and one past the cap made the bridge close the game's connection
 * (2026-10-10). Answers longer than this go up as {"agentResultPart":{id,i,n,data}} slices of the
 * same JSON text, which the bridge joins back (relay.ts).
 */
export const RESULT_PART_CHARS = 48_000;
/** How long a call waits for a character on its way back into the world (TabRelay.returning), then what it answers. */
export const RETURN_WAIT_MS = 15_000;
export const RETURNING = 'the character is on its way back into the world after a short interruption: try again in a few seconds';
/** The screen named on the last frame before a session the game server ended closes: the bridge expects no reconnect (relay.ts SESSION_ENDED_SCREEN). */
export const SESSION_ENDED_SCREEN = 'session-ended';
type Surface = Record<string, unknown>;

export class TabRelay {
  on = false;
  /** An acting call is running (it, or what it started, came from the AI and not from the player). */
  acting = false;
  /**
   * The tab is reconnecting into the world (an automatic resume, session/SessionLifecycle.ts): its screen and stats are
   * not the character's yet. A call that landed then read "level 1, every attribute 10" (local, 2026-12-24), so every
   * call but `status` waits for the character to be back.
   */
  returning: () => boolean = () => false;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly send: (text: string) => void,
    private readonly surface: () => Surface | null,
    /** The player-and-AI rules (agent/claudeControl.ts): a refusal before a call, the history after. */
    private readonly control: { gate(method: string, args?: unknown[], app?: string): string | null; waitingFor?(): string | null; done(method: string, ok: boolean, ms: number): void } | null = null,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** The tab's relay state, for the bridge (sent on login, on change and every few seconds). */
  sendState(character: string | null, screen: string | null, revokedBefore = 0): void {
    this.send(this.stateFrame(character, screen, revokedBefore));
  }

  /** The state frame itself (also sent up a relay link, relayLink.ts). */
  stateFrame(character: string | null, screen: string | null, revokedBefore = 0): string {
    return JSON.stringify({ agentState: { relay: this.on ? 'on' : 'off', character, screen, ...(revokedBefore ? { revokedBefore } : {}) } });
  }

  /** Run a call; its answer goes back the way it came (`send`: the game socket by default, or a relay link). */
  handle(call: RelayCall, send: (text: string) => void = this.send): Promise<void> {
    if (READ_METHODS.has(call.method) || call.method === WAIT_METHOD) return this.run(call, send).catch(() => {});
    this.chain = this.chain.then(() => this.run(call, send)).catch(() => {});
    return this.chain;
  }

  private reply(id: number, ok: boolean, body: unknown, send: (text: string) => void = this.send): void {
    let text: string;
    try { text = JSON.stringify({ agentResult: ok ? { id, ok: true, result: body } : { id, ok: false, error: String(body) } }); }
    catch { text = JSON.stringify({ agentResult: { id, ok: false, error: 'the answer could not be sent (not serialisable)' } }); }
    if (text.length <= RESULT_PART_CHARS) { send(text); return; }
    const n = Math.ceil(text.length / RESULT_PART_CHARS);
    for (let i = 0; i < n; i++) send(JSON.stringify({ agentResultPart: { id, i, n, data: text.slice(i * RESULT_PART_CHARS, (i + 1) * RESULT_PART_CHARS) } }));
  }

  private async run(call: RelayCall, send: (text: string) => void): Promise<void> {
    const reply = (id: number, ok: boolean, body: unknown) => this.reply(id, ok, body, send);
    const api = this.surface();
    if (!this.on || !api) { reply(call.id, false, 'AI play is switched off in this tab (the player types /automation ai on in the game)'); return; }
    const fn = api[call.method];
    if (typeof fn !== 'function' || call.method.startsWith('_')) { reply(call.id, false, `unknown method ${call.method}`); return; }
    if (call.method !== 'status') {
      const until = this.now() + Math.min(RETURN_WAIT_MS, Math.max(0, call.deadlineMs - 1000));
      while (this.returning() && this.now() < until) await new Promise((r) => setTimeout(r, 200));
      if (this.returning()) { reply(call.id, false, RETURNING); return; }
    }
    const refused = this.control?.gate(call.method, call.args, call.app) ?? null;
    if (refused) { this.control?.done(call.method, false, 0); reply(call.id, false, refused); return; }
    const start = this.now();
    const acts = !READ_METHODS.has(call.method) && call.method !== WAIT_METHOD;
    let ok = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const deadline = new Promise<'deadline'>((ok) => { timer = setTimeout(() => ok('deadline'), Math.max(1000, call.deadlineMs)); });
    try {
      if (acts) this.acting = true;
      const work = (fn as (...a: unknown[]) => unknown)(...call.args);
      const out = await Promise.race([Promise.resolve(work), deadline]);
      if (out === 'deadline') {
        const s = Math.round(call.deadlineMs / 1000);
        if (READ_METHODS.has(call.method)) { reply(call.id, false, `${call.method} took longer than ${s} s`); return; }
        // Still walking / using: it keeps going (the player can always take over); its task-done event says when it ends.
        ok = true;
        // This is the answer the AI reads, so what came meanwhile (attacks, tells) goes on it (AgentApi _stillGoing).
        const message = this.control?.waitingFor?.() ?? stillInProgressMessage(call.method, s);
        reply(call.id, true, typeof api._stillGoing === 'function' ? (api._stillGoing as (p: unknown, m: string) => unknown)(work, message) : { ok: true, message });
        return;
      }
      ok = true;
      reply(call.id, true, out === undefined ? null : out);
    } catch (e) {
      reply(call.id, false, (e as Error)?.message ?? String(e));
    } finally { if (acts) this.acting = false; if (timer) clearTimeout(timer); this.control?.done(call.method, ok, Math.round(this.now() - start)); }
  }
}

/**
 * AGENT.idle-no-agent-work — whether a relay state frame goes to the bridge: always when asked for (`force`: a switch,
 * a pairing, the CharacterList's registration, a relay link), on main.ts's 10 s beat only while AI play is on (the
 * bridge's view of the tab stays fresh for its calls) or when the frame changed since the last one sent. A tab with
 * AI play off sent the same "off" every 10 s for every player.
 */
export function relayStateBeat(force: boolean, relayOn: boolean, frame: string, lastSent: string | null): boolean {
  return force || relayOn || frame !== lastSent;
}

/**
 * The character a relay state frame names: the one whose row was entered, and in the world without it, the name the
 * world itself shows (the agent's own status reads that one). The bridge's view of a tab came from the entered row
 * alone, which a character list arriving after the enter clears: ac_status then listed that tab as just "world" beside
 * a second tab "in the world as <name>", and a call picking its tab by that name went to the other (hosted connector,
 * prod 2026-12-20). Null outside the world: at character select nobody is in it.
 */
export function relayStateCharacter(entered: string | null, screen: string | null, worldName: string | null | undefined): string | null {
  if (entered) return entered;
  const name = (worldName ?? '').trim();
  return (screen === 'world' || screen === 'portal-space') && name ? name : null;
}
