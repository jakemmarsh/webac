/**
 * AGENT.archer-hour-2 (2026-12-20), the hosted connector's half (the in-page half:
 * tests/verify-agent-archer-hour-second-2026-12-20.ts):
 *
 * 1. A Claude session that connected before a bridge deploy never saw the tools added since. /mcp answers each POST
 *    with JSON and holds no stream, so it has no channel for notifications/tools/list_changed and declares no
 *    listChanged. What it can do: the session id it issues at initialize carries the tool set's version, and ac_status
 *    says when the set served now is another one, and what the player does about it.
 * 10. Two tabs on one connection: each ac_status row names its own character; a tab in the world whose name the bridge
 *    does not have is never the bare word "world"; the tab's state frame names the character in the world even after a
 *    later character list cleared the entered name.
 * 11. A tab that registers again (or a second tab joining) never fails the calls in flight on the tab it replaces; a
 *    character name two tabs share never routes a call by guess; with several tabs a failure names its account.
 * 12. ac_logout is in the hosted tool set.
 *
 * The real relay, MCP handler and tool table, with fake peers.
 */
import { describe, expect, it } from 'vitest';
import { Readable } from 'stream';
import type { IncomingMessage, ServerResponse } from 'http';
import { AgentRelay, DISCONNECTED, accountKey } from '../services/ws-tcp-bridge/src/relay';
import { handleMcp, newMcpSessionId, pickTab, sessionToolsVersion, type McpAuth } from '../services/ws-tcp-bridge/src/mcpHttp';
import { hostedToolNames, hostedToolsVersion, handle } from '../tools/ac-agent/mcp-server';
import { formatStatus, LOCAL_ONLY_TOOLS } from '../tools/ac-agent/tools';
import { relayStateCharacter } from '../packages/renderer/src/agent/relayTab';

type Sent = { agent: { id: number; method: string; args: unknown[] } };
function tabPeer() {
  const sent: string[] = [];
  return { peer: { send: (t: string) => { sent.push(t); } }, sent, last: (): Sent['agent'] => (JSON.parse(sent.at(-1)!) as Sent).agent };
}
const state = (character: string | null, screen = 'world'): string => JSON.stringify({ agentState: { relay: 'on', character, screen } });
const answer = (id: number, result: unknown): string => JSON.stringify({ agentResult: { id, ok: true, result } });

async function post(relay: AgentRelay, auth: McpAuth, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; headers: Record<string, string>; body: any }> {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST', headers: { authorization: 'Bearer token0123456789', ...headers } }) as unknown as IncomingMessage;
  const out = { status: 0, headers: {} as Record<string, string>, body: undefined as unknown };
  const res = { writeHead: (s: number, h: Record<string, string>) => { out.status = s; out.headers = h; }, end: (t: string) => { out.body = t ? JSON.parse(t) : undefined; } } as unknown as ServerResponse;
  await handleMcp(req, res, auth, relay);
  return out;
}
const call = (name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } });
const textOf = (r: { body: any }): string => r.body.result.content.map((c: { text?: string }) => c.text ?? '').join('\n');

describe('1. the tool list a session holds, against the one served now', () => {
  const auth: McpAuth = () => ({ keys: [accountKey('local-eor', 'first')], scope: 'any' });

  it('the endpoint declares no listChanged and holds no stream: nothing it could notify on', async () => {
    const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { hosted: true });
    expect((init as { result: { capabilities: unknown } }).result.capabilities).toEqual({ tools: {} });
    const relay = new AgentRelay();
    const get = Object.assign(Readable.from([]), { method: 'GET', headers: { authorization: 'Bearer token0123456789' } }) as unknown as IncomingMessage;
    let status = 0;
    await handleMcp(get, { writeHead: (s: number) => { status = s; }, end: () => {} } as unknown as ServerResponse, auth, relay);
    expect(status).toBe(405);
  });

  it('the version is the hosted tool names and their arguments; a session id carries it and gives it back', () => {
    const v = hostedToolsVersion();
    expect(v).toMatch(/^[0-9a-f]{8}$/);
    expect(hostedToolsVersion()).toBe(v);
    const id = newMcpSessionId(v);
    expect(id).toMatch(new RegExp(`^t${v}-[0-9a-f-]{36}$`));
    expect(newMcpSessionId(v)).not.toBe(id);
    expect(sessionToolsVersion(id)).toBe(v);
    for (const other of [undefined, '', 'abc', ['x'], 'tZZZZZZZZ-1', '0123-4567']) expect(sessionToolsVersion(other as never)).toBeNull();
  });

  it('12. ac_logout, ac_hunt and ac_heal are hosted tools; the local-only ones are not', () => {
    const names = hostedToolNames();
    for (const n of ['ac_logout', 'ac_hunt', 'ac_heal', 'ac_wait', 'ac_status']) expect(names).toContain(n);
    for (const n of LOCAL_ONLY_TOOLS) expect(names).not.toContain(n);
  });

  it('initialize issues the session id; ac_status with it says the set is current, with an older one that it changed and what to do', async () => {
    const relay = new AgentRelay();
    const init = await post(relay, auth, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const sid = init.headers['mcp-session-id'];
    expect(sessionToolsVersion(sid)).toBe(hostedToolsVersion());
    // Only initialize issues one.
    expect((await post(relay, auth, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).headers['mcp-session-id']).toBeUndefined();
    const current = textOf(await post(relay, auth, call('ac_status'), { 'mcp-session-id': sid }));
    expect(current).toContain(`tools: ${hostedToolNames().length} in this connector (set ${hostedToolsVersion()})`);
    expect(current).not.toMatch(/bridge was updated/);
    // A session from before a deploy: its id names another set.
    const stale = textOf(await post(relay, auth, call('ac_status'), { 'mcp-session-id': newMcpSessionId('0badc0de') }));
    expect(stale).toMatch(/tools: the bridge was updated after this Claude session connected, and its tool set changed \(set [0-9a-f]{8}, \d+ tools now: .*ac_logout.*\)/);
    expect(stale).toMatch(/ask the player to disconnect and reconnect the WebAC connector in Claude \(Settings → Connectors\), or to start a new conversation; the game tab needs nothing/);
    // A client that sends no session id: nothing is claimed either way beyond the set served.
    expect(textOf(await post(relay, auth, call('ac_status')))).not.toMatch(/bridge was updated/);
  });
});

describe('10. each tab\'s row names its own character', () => {
  it('the tab\'s state frame: the entered name; in the world without one (a later character list cleared it), the world\'s own', () => {
    expect(relayStateCharacter('Aluvian One', 'world', 'ignored')).toBe('Aluvian One');
    expect(relayStateCharacter(null, 'world', 'Aluvian One')).toBe('Aluvian One');
    expect(relayStateCharacter(null, 'portal-space', 'Aluvian One')).toBe('Aluvian One');
    // Not in the world: the last character's name is not one "in the world".
    expect(relayStateCharacter(null, 'character-select', 'Aluvian One')).toBeNull();
    expect(relayStateCharacter(null, 'world', '')).toBeNull();
    expect(relayStateCharacter(null, 'world', null)).toBeNull();
  });

  const linked = (a: string | null, b: string | null) => ({
    account: 'first', characters: 'any' as const, tab: 'on' as const, character: a, screen: 'world',
    linked: [{ account: 'first', tab: 'on' as const, character: a, screen: 'world' }, { account: 'second', tab: 'on' as const, character: b, screen: 'world' }],
  });

  it('distinct names: each row its own', () => {
    const text = formatStatus(linked('Archer One', 'Mage Two'), null, null);
    expect(text).toContain('  first: in the world as Archer One\n  second: in the world as Mage Two');
    expect(text).not.toMatch(/share a name/);
  });

  it('the same name on two accounts: both rows named, and the note to pick by account', () => {
    const text = formatStatus(linked('Twin', 'Twin'), null, null);
    expect(text).toContain('  first: in the world as Twin\n  second: in the world as Twin\n  (two of these characters share a name: pick with account=<the account>, not the character)');
  });

  it('a tab in the world whose name has not reached the bridge is said as that, never the bare screen name', () => {
    const text = formatStatus(linked(null, 'Twin'), null, null);
    expect(text).toMatch(/ {2}first: in the world \(its character's name has not reached the bridge yet/);
    expect(text).not.toMatch(/first: world$/m);
    const at = formatStatus({ ...linked(null, 'Twin'), linked: [{ account: 'first', tab: 'on', character: null, screen: 'character-select' }, { account: 'second', tab: 'off', character: null, screen: null }] }, null, null);
    expect(at).toContain('  first: at character select\n  second: open, Claude switched off');
  });

  it('through the bridge: two tabs\' state frames give two rows, never crossed', async () => {
    const relay = new AgentRelay();
    const k1 = accountKey('local-eor', 'first'), k2 = accountKey('local-eor', 'second');
    const a = tabPeer(), b = tabPeer();
    relay.register(a.peer, k1); relay.onText(a.peer, state('Archer One'));
    relay.register(b.peer, k2); relay.onText(b.peer, state('Mage Two'));
    const auth: McpAuth = () => ({ keys: [k1, k2], scope: 'any' });
    const p = post(relay, auth, call('ac_status', { account: 'second' }));
    await new Promise((r) => setTimeout(r, 10));
    expect(a.sent).toEqual([]); // the call went to the second tab only
    relay.onText(b.peer, answer(b.last().id, { screen: 'world', character: 'Mage Two', characters: [], goal: null }));
    const text = textOf(await p);
    expect(text).toContain('  first: in the world as Archer One\n  second: in the world as Mage Two');
    expect(text).toContain('screen: world; in the world: Mage Two');
  });
});

describe('11. a tab joining or registering again never breaks calls in flight', () => {
  const k1 = accountKey('local-eor', 'first'), k2 = accountKey('local-eor', 'second');

  it('a second tab on another account joining: the first tab\'s wait in flight is answered by the first tab', async () => {
    const relay = new AgentRelay();
    const a = tabPeer(), b = tabPeer();
    relay.register(a.peer, k1); relay.onText(a.peer, state('Twin'));
    const wait = relay.call(k1, 'wait', [null, 60_000], 70_000);
    const id = a.last().id;
    relay.register(b.peer, k2); relay.onText(b.peer, state('Twin'));
    expect(b.sent).toEqual([]);
    relay.onText(a.peer, answer(id, [{ type: 'target-died', text: 'done' }]));
    await expect(wait).resolves.toEqual([{ type: 'target-died', text: 'done' }]);
  });

  it('the same account registering again (a relink, a second socket): the call in flight on the old socket still gets its answer', async () => {
    const relay = new AgentRelay();
    const a = tabPeer(), a2 = tabPeer();
    relay.register(a.peer, k1); relay.onText(a.peer, state('Archer One'));
    const wait = relay.call(k1, 'wait', [null, 60_000], 70_000);
    const id = a.last().id;
    relay.register(a2.peer, k1); relay.onText(a2.peer, state('Archer One'));
    expect(relay.holds(a.peer)).toBe(false);
    expect(relay.holds(a2.peer)).toBe(true);
    // New calls go to the new socket; the old one answers what it was asked.
    const next = relay.call(k1, 'observe', [], 5000);
    expect(a2.last().method).toBe('observe');
    relay.onText(a.peer, answer(id, ['late but whole']));
    await expect(wait).resolves.toEqual(['late but whole']);
    relay.onText(a2.peer, answer(a2.last().id, { ok: true }));
    await expect(next).resolves.toEqual({ ok: true });
    // The replaced socket's state frames no longer speak for the account.
    relay.onText(a.peer, state('Someone Else', 'character-select'));
    expect(relay.entry(k1)).toMatchObject({ character: 'Archer One', screen: 'world' });
  });

  it('the other way: a socket that really closes still fails its calls as disconnected, and the replaced socket\'s close fails only its own', async () => {
    const relay = new AgentRelay();
    const a = tabPeer(), a2 = tabPeer();
    relay.register(a.peer, k1); relay.onText(a.peer, state('Archer One'));
    const onOld = relay.call(k1, 'wait', [], 70_000);
    relay.register(a2.peer, k1); relay.onText(a2.peer, state('Archer One'));
    const onNew = relay.call(k1, 'wait', [], 70_000);
    relay.remove(a.peer);
    await expect(onOld).rejects.toThrow(DISCONNECTED);
    expect(relay.entry(k1)?.relayOn).toBe(true); // the account's tab is still the new socket
    relay.onText(a2.peer, answer(a2.last().id, 'fine'));
    await expect(onNew).resolves.toBe('fine');
    const gone = relay.call(k1, 'wait', [], 70_000);
    relay.remove(a2.peer);
    await expect(gone).rejects.toThrow(DISCONNECTED);
    expect(relay.entry(k1)).toBeUndefined();
  });

  it('a character name two tabs share never picks a tab: the refusal names both accounts; the account picks', () => {
    const entries: Record<string, { relayOn: boolean; character: string | null; screen: string }> = { [k1]: { relayOn: true, character: 'Twin', screen: 'world' }, [k2]: { relayOn: true, character: 'Twin', screen: 'world' } };
    const relay = { entry: (k: string) => entries[k] as never };
    expect(pickTab([k1, k2], relay, 'twin')).toEqual({ error: '"twin" is the character in the world in 2 of this connection\'s tabs (first, second): pass account=<the account> instead' });
    expect(pickTab([k1, k2], relay, 'second')).toEqual({ key: k2 });
    expect(pickTab([k1, k2], relay, 'FIRST')).toEqual({ key: k1 });
    // An account named as the other tab's character: the account wins.
    entries[k2].character = 'first';
    expect(pickTab([k1, k2], relay, 'first')).toEqual({ key: k1 });
    // Distinct names pick as before.
    entries[k1].character = 'Archer One'; entries[k2].character = 'Mage Two';
    expect(pickTab([k1, k2], relay, 'mage two')).toEqual({ key: k2 });
  });

  it('with several tabs a failure names the account it came from; with one tab the text is as it was', async () => {
    const relay = new AgentRelay();
    const a = tabPeer(), b = tabPeer();
    relay.register(a.peer, k1); relay.onText(a.peer, state('Archer One'));
    relay.register(b.peer, k2); relay.onText(b.peer, state('Mage Two'));
    const two: McpAuth = () => ({ keys: [k1, k2], scope: 'any' });
    const p = post(relay, two, call('ac_observe', { account: 'Mage Two' }));
    await new Promise((r) => setTimeout(r, 10));
    expect(a.sent).toEqual([]);
    relay.remove(b.peer); // the second tab's socket drops with the call in flight
    const text = textOf(await p);
    expect(text).toContain(`account second (Mage Two): ${DISCONNECTED}`);
    // The first tab is untouched and answers.
    const q = post(relay, two, call('ac_goal', { account: 'first', text: 'hold' }));
    await new Promise((r) => setTimeout(r, 10));
    relay.onText(a.peer, answer(a.last().id, { ok: true, message: 'goal: hold' }));
    expect(textOf(await q)).toContain('goal: hold');
    // One tab on the connection: no prefix.
    const one: McpAuth = () => ({ keys: [k1], scope: 'any' });
    const r = post(relay, one, call('ac_observe'));
    await new Promise((res) => setTimeout(res, 10));
    relay.remove(a.peer);
    const single = textOf(await r);
    expect(single).toContain(DISCONNECTED);
    expect(single).not.toMatch(/account first/);
  });
});
