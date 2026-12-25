/**
 * BUG.agent-switched-off-during-handover: a bridge that has just adopted a session (docs/bridge-handover.md), read a
 * login's CharacterList or taken a relay link registers the tab before the tab has said whether AI play is on. A call in
 * that gap was answered "AI play is switched off in this tab" (prod 2026-12-24: adopted 22:27:58.591Z, the tab's first
 * frames .619Z). It waits for the tab's first state frame now; a tab that says it is off is off at once. The real relay
 * (services/ws-tcp-bridge/src/relay.ts) and the real /mcp handler.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentRelay, RECONNECTING, RECONNECT_WINDOW_MS, TAB_OFF } from '../services/ws-tcp-bridge/src/relay';
import { handleMcp } from '../services/ws-tcp-bridge/src/mcpHttp';

const KEY = 'w:a';
/** A tab as the bridge registers it: nothing said yet. `say` sends its state frame. */
function adopted(relay: AgentRelay) {
  const calls: string[] = [];
  const peer = { send: (t: string) => { const a = JSON.parse(t).agent; calls.push(a.method); relay.onText(peer, JSON.stringify({ agentResult: { id: a.id, ok: true, result: { ok: true, message: 'done' } } })); } };
  relay.register(peer, KEY);
  const say = (on: boolean, more: Record<string, unknown> = {}) => relay.onText(peer, JSON.stringify({ agentState: { relay: on ? 'on' : 'off', character: 'Someone', screen: 'world', ...more } }), KEY);
  return { peer, calls, say };
}
async function mcp(relay: AgentRelay, name: string, who: Record<string, unknown> = {}): Promise<string> {
  const { PassThrough } = await import('node:stream');
  const req: any = new PassThrough();
  req.method = 'POST'; req.url = '/mcp'; req.headers = { authorization: 'Bearer t', 'content-type': 'application/json' };
  let text = '';
  const done = new Promise<void>((ok) => {
    const res: any = { headersSent: false, setHeader() {}, writeHead() { return res; }, end(d?: string) { text = d ?? ''; ok(); } };
    void handleMcp(req, res, () => ({ keys: [KEY], scope: 'any' as const, app: 'ChatGPT', ...who }), relay);
  });
  req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: name === 'ac_use' ? { target: 'Door' } : {} } }));
  await done;
  return JSON.parse(text).result.content[0].text;
}

describe('a tab the bridge has registered but not heard from', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('a call between the adopt and the tab\'s first frame waits for it and is played', async () => {
    const relay = new AgentRelay();
    const t = adopted(relay);
    const p = relay.call(KEY, 'observe');
    await vi.advanceTimersByTimeAsync(28);
    t.say(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(await p).toMatchObject({ ok: true });
    expect(t.calls).toEqual(['observe']);
  });

  it('a tab that says it is off ends the wait with TAB_OFF, and answers so at once from then on', async () => {
    const relay = new AgentRelay();
    const t = adopted(relay);
    const p = expect(relay.call(KEY, 'observe')).rejects.toThrow(TAB_OFF);
    t.say(false);
    await vi.advanceTimersByTimeAsync(300);
    await p;
    const at = Date.now();
    await expect(relay.call(KEY, 'observe')).rejects.toThrow(TAB_OFF);
    expect(Date.now()).toBe(at);
    expect(t.calls).toEqual([]);
  });

  it('a tab coming back after a drop with its switch off is off without the whole wait', async () => {
    const relay = new AgentRelay();
    const t = adopted(relay);
    t.say(true);
    relay.remove(t.peer);
    let said = '';
    void relay.call(KEY, 'observe').catch((e: Error) => { said = e.message; });
    await vi.advanceTimersByTimeAsync(1000);
    adopted(relay).say(false);
    await vi.advanceTimersByTimeAsync(300);
    expect(said).toBe(TAB_OFF);
  });

  it('one that stays silent is reconnecting, never switched off by the player; so is one that drops again unheard', async () => {
    const relay = new AgentRelay();
    const t = adopted(relay);
    const p = expect(relay.call(KEY, 'observe')).rejects.toThrow(RECONNECTING);
    await vi.advanceTimersByTimeAsync(13_000);
    await p;
    relay.remove(t.peer);
    expect(relay.reconnecting(KEY)).toBe(true);
    await vi.advanceTimersByTimeAsync(RECONNECT_WINDOW_MS);
    expect(relay.reconnecting(KEY)).toBe(false);
  });

  it('ac_status in the gap says reconnecting; off once the tab has said so', async () => {
    const relay = new AgentRelay();
    const t = adopted(relay);
    expect(await mcp(relay, 'ac_status')).toContain('game: reconnecting after a short interruption.');
    t.say(false);
    expect(await mcp(relay, 'ac_status')).toContain('AI play is switched off in that tab');
  });

  it('the unpair time and the character scope are checked after the wait, on what the tab said', async () => {
    for (const [who, more, why] of [
      [{ createdAt: 1 }, { revokedBefore: 5 }, 'this connection was disconnected in the game'],
      [{ scope: ['Another'] }, {}, 'this connection plays only Another'],
    ] as const) {
      const relay = new AgentRelay();
      const t = adopted(relay);
      const p = mcp(relay, 'ac_use', who);
      await vi.advanceTimersByTimeAsync(50);
      t.say(true, more);
      await vi.advanceTimersByTimeAsync(300);
      expect(await p).toContain(why);
      expect(t.calls).not.toContain('use');
    }
  });
});
