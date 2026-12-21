/**
 * AGENT.hosted-mcp-connector — the bridge's MCP endpoint (Streamable HTTP:
 * JSON-RPC over POST /mcp, JSON answers; docs/hosted-agent-connector.md §3).
 * Step 1 of its build plan: a bearer token from the bridge's config names the
 * account it plays (BRIDGE_MCP_DEV_TOKENS); OAuth pairing comes later. The
 * same tool table as the local ac-agent MCP server, less the tools that need
 * the local daemon, each call relayed to the account's own open tab.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { handle, hostedToolNames, hostedToolsVersion, type RpcRequest } from '../../../tools/ac-agent/mcp-server.js';
import { AC_WAIT_HOSTED_MAX_S, TOOL_CALLER, type ToolCaller } from '../../../tools/ac-agent/tools.js';
import type { AgentRelay } from './relay.ts';

/** "token=server:account,token2=server:account2" → token → account key. */
export function parseMcpTokens(spec: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (spec ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    const token = part.slice(0, i).trim();
    const key = part.slice(i + 1).trim();
    const j = key.lastIndexOf(':');
    if (token.length < 16 || j < 1) continue;
    out.set(token, `${key.slice(0, j)}:${key.slice(j + 1).toLowerCase()}`);
  }
  return out;
}

/**
 * The MCP session id this bridge hands out at `initialize` (Streamable HTTP: the client sends it back as
 * `Mcp-Session-Id` on every later request): the tool set's version at that moment, then a random part. The bridge
 * keeps no session table (it restarts on every deploy, and a session outlives it), so the id itself says which tool
 * list the session read; ac_status compares it with the list served now.
 */
export function newMcpSessionId(version: string = hostedToolsVersion()): string { return `t${version}-${randomUUID()}`; }
/** The tool-set version in a session id of ours, or null (no id sent, or not one of ours). */
export function sessionToolsVersion(id: string | string[] | undefined): string | null {
  return /^t([0-9a-f]{8})-/.exec(Array.isArray(id) ? id[0] ?? '' : id ?? '')?.[1] ?? null;
}

const MAX_BODY = 1 << 20;
/** The longest one hosted ac_wait sleeps (tools.ts AC_WAIT_HOSTED_MAX_S: under Claude's documented 240 s per tool call). */
export const HOSTED_MAX_WAIT_MS = AC_WAIT_HOSTED_MAX_S * 1000;
/**
 * The longest any other hosted call runs before answering: a walk or use past it keeps going in the game and says
 * "still in progress" (relayTab.ts), so Claude is never deaf to the game for longer while it acts. A wait is the
 * exception (hostedCallDeadlineMs): it wakes on what happens, as the local daemon's does (callDeadline.ts).
 */
export const HOSTED_CALL_MS = 22_000;
/** A hosted call's deadline: a wait's own timeout plus its margin (up to HOSTED_MAX_WAIT_MS + 5 s), any other call HOSTED_CALL_MS at most. */
export function hostedCallDeadlineMs(method: string, timeoutMs?: number): number {
  const asked = timeoutMs ?? 30_000;
  return method === 'wait' || method === 'waitFor' ? Math.min(asked, HOSTED_MAX_WAIT_MS + 5000) : Math.min(asked, HOSTED_CALL_MS);
}

/**
 * A grant for some characters plays only those: refused while another is in
 * the world, and ac_enter_world may only name one of them. With nobody in the
 * world (character select) the reading tools still answer.
 */
export function scopeRefusal(scope: 'any' | string[], inWorld: string | null, method: string, args: unknown[]): string | null {
  if (scope === 'any') return null;
  const ok = (n: string) => scope.some((c) => c.toLowerCase() === n.trim().toLowerCase());
  if (method === 'enterWorld') return ok(String(args[0] ?? '')) ? null : `this connection plays only ${scope.join(', ')}`;
  if (inWorld && !ok(inWorld)) return `this connection plays only ${scope.join(', ')}; ${inWorld} is in the world`;
  return null;
}

/** Who a bearer token plays: its account keys (several when multiboxing) and, for a paired grant, its character scope. */
export type McpAuth = (token: string) => { keys: string[]; scope: 'any' | string[]; createdAt?: number; /** Accounts added after pairing: each one's own character scope (oauth.ts attach). */ scopes?: Record<string, 'any' | string[]> } | null;

const accountOf = (key: string): string => key.slice(key.lastIndexOf(':') + 1);
/**
 * What a linked account is called (ac_status, account=): its account name, or "server:account" when
 * another account on the connection has the same name on another server.
 */
export function accountLabel(key: string, keys: string[]): string {
  const a = accountOf(key);
  return keys.some((k) => k !== key && accountOf(k) === a) ? key : a;
}

/**
 * Which linked tab a call goes to. One account: that one. Several (multiboxing): the one `name`
 * names (its account, or the character in the world there); with no name, the only tab with
 * Claude on, else a refusal that lists them.
 */
export function pickTab(keys: string[], relay: Pick<AgentRelay, 'entry'>, name?: string): { key: string } | { error: string } {
  const list = keys.map((k) => { const c = relay.entry(k)?.character; return c ? `${accountLabel(k, keys)} (${c})` : accountLabel(k, keys); }).join(', ');
  // A name always has to match: an account unpaired since must not fall through to another tab.
  if (name && name.trim()) {
    const n = name.trim().toLowerCase();
    // "server:account" first (two servers, one account name), then the account, then the character in the world.
    const byKey = keys.find((x) => x.toLowerCase() === n) ?? keys.find((x) => accountOf(x) === n);
    // A character's name picks its tab only when one tab has it in the world: two accounts' characters can share a
    // name (one per server), and the first match took calls meant for the other (prod, 2026-12-20).
    const byChar = byKey ? [] : keys.filter((x) => relay.entry(x)?.character?.toLowerCase() === n);
    if (byChar.length > 1) return { error: `"${name.trim()}" is the character in the world in ${byChar.length} of this connection's tabs (${byChar.map((x) => accountLabel(x, keys)).join(', ')}): pass account=<the account> instead` };
    const k = byKey ?? byChar[0];
    return k ? { key: k } : { error: `no tab on this connection is account or character "${name.trim()}" (it plays ${list}; an account unpaired in the game leaves the connection)` };
  }
  if (keys.length === 1) return { key: keys[0] };
  const on = keys.filter((k) => relay.entry(k)?.relayOn);
  if (on.length === 1) return { key: on[0] };
  if (!on.length) return { key: keys[0] };
  return { error: `this connection plays several tabs: ${list}. Pass account= (the account, or the character in the world there).` };
}

export async function handleMcp(
  req: IncomingMessage, res: ServerResponse, auth0: McpAuth, relay: AgentRelay, resourceMetadata: string | null = null,
  /**
   * POLICY.no-automation-worlds: what to answer for an account key whose world forbids automation, or null.
   * Every tool call for that tab is refused with it (nothing reaches the tab), and ac_status says it.
   */
  policy: (key: string) => string | null = () => null,
): Promise<void> {
  const send = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };
  const auth = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
  const who = auth ? auth0(auth[1]) : null;
  if (!who) { send(401, { error: 'unauthorized' }, { 'www-authenticate': resourceMetadata ? `Bearer resource_metadata="${resourceMetadata}"` : 'Bearer' }); return; }
  if (req.method !== 'POST') { send(405, { error: 'POST JSON-RPC to /mcp' }, { allow: 'POST' }); return; }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) { size += (c as Buffer).length; if (size > MAX_BODY) { send(413, { error: 'too large' }); return; } chunks.push(c as Buffer); }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); return; }
  const view = (k: string) => { const e = relay.entry(k); const p = policy(k); return { account: accountLabel(k, who.keys), tab: (!e ? 'none' : e.relayOn ? 'on' : 'off') as 'none' | 'on' | 'off', character: e?.character ?? null, screen: e?.screen ?? null, ...(p ? { policy: p } : {}) }; };
  const tabName = (k: string): string => { const c = relay.entry(k)?.character; return `account ${accountLabel(k, who.keys)}${c ? ` (${c})` : ''}`; };
  const scopeOf = (k: string): 'any' | string[] => who.scopes?.[k] ?? who.scope;
  // The tool list this session read at its initialize, against the one served now (a bridge deploy since).
  const had = sessionToolsVersion(req.headers['mcp-session-id']);
  const nowVersion = hostedToolsVersion();
  const tools = { version: nowVersion, count: hostedToolNames().length, ...(had && had !== nowVersion ? { changedSince: hostedToolNames() } : {}) };
  const callerFor = (picked: { key: string } | { error: string }): ToolCaller => ({
    notice: null,
    // Below claude.ai's per-call tool timeout (240 s; docs/hosted-agent-connector.md §3).
    maxWaitMs: HOSTED_MAX_WAIT_MS,
    connection: () => ({ ...view('key' in picked ? picked.key : who.keys[0]), characters: scopeOf('key' in picked ? picked.key : who.keys[0]), ...(who.keys.length > 1 ? { linked: who.keys.map(view) } : {}), tools }),
    forTab: (name: string) => callerFor(pickTab(who.keys, relay, name)),
    call: <T>(method: string, args?: unknown[], timeoutMs?: number) => {
      if (!('key' in picked)) return Promise.reject(new Error(picked.error));
      const key = picked.key;
      // The tab's world forbids automation: refused here, whatever the grant or the tab's switch says.
      const forbidden = policy(key);
      if (forbidden) return Promise.reject(new Error(forbidden));
      const e = relay.entry(key);
      // The tab unpaired after this grant was made (it remembers across bridge restarts).
      if (who.createdAt !== undefined && e && who.createdAt < e.revokedBefore) return Promise.reject(new Error('this connection was disconnected in the game (/automation unpair); connect Claude again'));
      const why = scopeRefusal(scopeOf(key), e?.character ?? null, method, args ?? []);
      if (why) return Promise.reject(new Error(why));
      // Every acting call answers within HOSTED_CALL_MS; a longer walk or use keeps going in the game (relayTab.ts). A wait sleeps its own timeout.
      const out = relay.call(key, method, args ?? [], hostedCallDeadlineMs(method, timeoutMs)) as Promise<T>;
      // Several tabs: a failure says whose it is (a "disconnected" from one tab read as the other's, 2026-12-20).
      const whose = tabName(key); // read now: a tab that drops takes its entry with it
      return who.keys.length > 1 ? out.catch((err: Error) => { throw new Error(`${whose}: ${err?.message ?? err}`); }) : out;
    },
  });
  const caller = callerFor(pickTab(who.keys, relay));
  const one = (r: unknown) => TOOL_CALLER.run(caller, () => handle(r as RpcRequest, { hosted: true }));
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map(one))).filter((x) => x !== null);
    if (!out.length) send(202); else send(200, out);
    return;
  }
  const r = await one(body);
  // A new session: its id carries the tool list's version (newMcpSessionId).
  if (r === null) send(202); else send(200, r, (body as RpcRequest | null)?.method === 'initialize' ? { 'mcp-session-id': newMcpSessionId(nowVersion) } : {});
}
