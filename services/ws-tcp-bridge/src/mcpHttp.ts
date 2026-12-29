/**
 * AGENT.hosted-mcp-connector — the bridge's MCP endpoint (Streamable HTTP:
 * JSON-RPC over POST /mcp, JSON answers; docs/hosted-agent-connector.md §3).
 * A bearer token names the accounts it plays: from OAuth pairing (oauth.ts), or
 * from the bridge's config in development (BRIDGE_MCP_DEV_TOKENS). The
 * same tool table as the local ac-agent MCP server, less the tools that need
 * the local daemon, each call relayed to the account's own open tab.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { handleHttp, hostedToolNames, hostedToolsVersion, type RpcRequest } from '../../../tools/ac-agent/mcp-server.js';
import { AC_WAIT_HOSTED_MAX_S, TOOL_CALLER, type HostedConnection, type ToolCaller } from '../../../tools/ac-agent/tools.js';
import { RECONNECTING, type AgentRelay } from './relay.js';
import { appIdOf, cleanAppName } from '../../../packages/shared/src/mcp/aiApps.js';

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
 * "still in progress" (relayTab.ts), so the AI is never deaf to the game for longer while it acts. A wait is the
 * exception (hostedCallDeadlineMs): it wakes on what happens, as the local daemon's does (callDeadline.ts).
 */
export const HOSTED_CALL_MS = 22_000;
/**
 * The longest one call may take in an app: Claude documents 240 s per tool call; ChatGPT and others give about 60 s
 * (unofficial), so a call there has to have answered by then, the relay's own margin included.
 */
export function appMaxWaitMs(app: string): number { return /^claude\b/i.test(app) ? HOSTED_MAX_WAIT_MS : 45_000; }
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
export type McpAuth = (token: string) => { keys: string[]; scope: 'any' | string[]; createdAt?: number; /** What the app is called (oauth.ts). */ app?: string; /** Accounts added after pairing: each one's own character scope (oauth.ts attach). */ scopes?: Record<string, 'any' | string[]> } | null;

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
 * AI play on (or the only one of those in the world), else a refusal that lists them.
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
  // Several switched on, one of them in the world: the one with a character to play.
  const inWorld = on.filter((k) => relay.entry(k)?.screen === 'world' || relay.entry(k)?.screen === 'portal-space');
  if (inWorld.length === 1) return { key: inWorld[0] };
  if (!on.length) return { key: keys[0] };
  return { error: `this connection plays several tabs: ${list}. Pass account= (the account, or the character in the world there).` };
}

export interface McpHooks {
  /** An app switched off for now (BRIDGE_MCP_BLOCKED_APPS): what every tool answers, or null. */
  blocked?(app: string): string | null;
  /** An app connected (initialize or server/discover). */
  onConnect?(e: { app: string; client: string; protocol: string }): void;
  /** A tool call answered. */
  onCall?(e: { app: string; key: string; tool: string; ok: boolean; ms: number; why?: string }): void;
}

/**
 * What kind of failure an answer was, as one of these words. The text itself never reaches the log: it can carry
 * players', monsters' and accounts' names. Checked in order, the first that matches.
 */
const FAIL_REASONS: Array<[string, RegExp]> = [
  ['player_playing', /the player has taken control|paused by the player/i],
  ['tab_away', /reconnect|not open|switched off|disconnected|session ended|ended this character's session|way back into the world|no tab|unpaired/i],
  ['bad_argument', /^\s*(?:unknown|missing|pass |refused:)|needs? (?:a|an|the) \w+=/i],
  ['dead', /you are dead|you died/i],
  ['not_in_world', /not in the world/i],
  ['still_going', /still in progress|still (?:walking|going)/i],
  ['timed_out', /timed out|took longer|no (?:reply|answer)/i],
  ['stuck', /\bstuck\b|no (?:way|route|path)\b|only way/i],
  ['stopped_short', /\bstopped\b/i],
  ['out_of_range', /too far|out of (?:range|sight)|can't see|line of (?:sight|fire)/i],
  ['no_target', /nothing (?:here )?(?:matches|called|named)|no \S.{0,40}(?:nearby|in sight|here)\b|not (?:found|nearby)|isn't (?:here|nearby)/i],
  ['server_refused', /\bthe (?:server|game) (?:refused|cancelled|ended|said)/i],
];
export function failReason(text: string): string {
  // A refusal on the way to the tab is thrown, so its words arrive after "error: " (mcp-server.ts).
  const said = text.replace(/^\s*error:\s*/, '');
  return FAIL_REASONS.find(([, re]) => re.test(said))?.[0] ?? 'other';
}

/** Calls per app since the last `take` (the mcp_usage log line). */
export class McpUsage {
  private by = new Map<string, { calls: number; failed: number; ms: number; keys: Set<string>; tools: Map<string, number>; fails: Map<string, number> }>();
  add(e: { app: string; key: string; tool: string; ok: boolean; ms: number; why?: string }): void {
    // An app's name is its own claim: past 50 of them they count together.
    const app = this.by.has(e.app) || this.by.size < 50 ? e.app : 'other';
    const u = this.by.get(app) ?? { calls: 0, failed: 0, ms: 0, keys: new Set<string>(), tools: new Map<string, number>(), fails: new Map<string, number>() };
    this.by.set(app, u);
    u.calls++; u.ms += e.ms; 
    if (!e.ok) {
      u.failed++;
      const k = `${e.tool}/${e.why ?? 'other'}`;
      u.fails.set(k, (u.fails.get(k) ?? 0) + 1);
    }
    u.keys.add(e.key);
    u.tools.set(e.tool, (u.tools.get(e.tool) ?? 0) + 1);
  }
  take(): Array<{ app: string; accounts: number; calls: number; failed: number; avgMs: number; top: string; failedTop?: string }> {
    const most = (m: Map<string, number>, n: number): string => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([t, c]) => `${t}:${c}`).join(' ');
    const out = [...this.by].map(([app, u]) => ({
      app, accounts: u.keys.size, calls: u.calls, failed: u.failed, avgMs: Math.round(u.ms / u.calls), top: most(u.tools, 5),
      ...(u.failed ? { failedTop: most(u.fails, 6) } : {}),
    }));
    this.by.clear();
    return out;
  }
}

export async function handleMcp(
  req: IncomingMessage, res: ServerResponse, auth0: McpAuth, relay: AgentRelay, resourceMetadata: string | null = null,
  /**
   * POLICY.no-automation-worlds: what to answer for an account key whose world forbids automation, or null.
   * Every tool call for that tab is refused with it (nothing reaches the tab), and ac_status says it.
   */
  policy: (key: string) => string | null = () => null,
  hooks: McpHooks = {},
): Promise<void> {
  const send = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };
  const auth = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
  const who = auth ? auth0(auth[1]) : null;
  if (!who) {
    const parts = [...(auth ? ['error="invalid_token"'] : []), ...(resourceMetadata ? [`resource_metadata="${resourceMetadata}"`] : [])];
    send(401, { error: auth ? 'invalid_token' : 'unauthorized' }, { 'www-authenticate': `Bearer${parts.length ? ` ${parts.join(', ')}` : ''}` });
    return;
  }
  const app = who.app ?? 'Claude';
  const maxWaitMs = appMaxWaitMs(app);
  if (req.method !== 'POST') { send(405, { error: 'POST JSON-RPC to /mcp' }, { allow: 'POST' }); return; }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) { size += (c as Buffer).length; if (size > MAX_BODY) { send(413, { error: 'too large' }); return; } chunks.push(c as Buffer); }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); return; }
  const view = (k: string) => { const e = relay.entry(k); const p = policy(k); return { account: accountLabel(k, who.keys), tab: (relay.reconnecting(k) ? 'back-soon' : !e ? 'none' : e.relayOn ? 'on' : 'off') as HostedConnection['tab'], character: e?.character ?? null, screen: e?.screen ?? null, ...(p ? { policy: p } : {}) }; };
  const tabName = (k: string): string => { const c = relay.entry(k)?.character; return `account ${accountLabel(k, who.keys)}${c ? ` (${c})` : ''}`; };
  let keys = who.keys;
  const scopeOf = (k: string): 'any' | string[] => who.scopes?.[k] ?? who.scope;
  // The tool list this session read at its initialize, against the one served now (a bridge deploy since).
  const had = sessionToolsVersion(req.headers['mcp-session-id']);
  const nowVersion = hostedToolsVersion();
  const tools = { version: nowVersion, count: hostedToolNames().length, ...(had && had !== nowVersion ? { changedSince: hostedToolNames() } : {}) };
  const blocked = hooks.blocked?.(app) ?? null;
  const callerFor = (name: string | undefined, patient = false): ToolCaller => {
    const picked = pickTab(who.keys, relay, name);
    return {
    notice: null,
    maxWaitMs,
    patient: () => callerFor(name, true),
    connection: () => ({ ...view('key' in picked ? picked.key : who.keys[0]), characters: scopeOf('key' in picked ? picked.key : who.keys[0]), ...(who.keys.length > 1 ? { linked: who.keys.map(view) } : {}), tools }),
    forTab: (other: string) => callerFor(other, patient),
    call: async <T>(method: string, args?: unknown[], timeoutMs?: number): Promise<T> => {
      if (blocked) throw new Error(blocked);
      // A name nothing answers to, moments after a restart: an account added from its own tab is back on this
      // connection only once that tab reconnects (oauth.ts attached), so wait for it before calling it unknown.
      let now = picked;
      if ('error' in now) {
        await relay.awaitBack(() => { keys = auth0(auth![1])?.keys ?? keys; now = pickTab(keys, relay, name); return 'key' in now; });
        if ('error' in now) throw new Error(relay.reconnecting() ? `${RECONNECTING}. (${now.error})` : now.error);
      }
      const key = now.key;
      // The tab's world forbids automation: refused here, whatever the grant or the tab's switch says.
      const forbidden = policy(key);
      if (forbidden) throw new Error(forbidden);
      // Its unpair time and its character are known only once it has said (the two checks below).
      await relay.ready(key);
      const e = relay.entry(key);
      // The tab unpaired after this grant was made (it remembers across bridge restarts).
      if (who.createdAt !== undefined && e && who.createdAt < e.revokedBefore) throw new Error('this connection was disconnected in the game (/automation unpair); the player connects the webAC connector again to use it');
      const why = scopeRefusal(scopeOf(key), e?.character ?? null, method, args ?? []);
      if (why) throw new Error(why);
      // Every acting call answers within HOSTED_CALL_MS; a longer walk or use keeps going in the game (relayTab.ts). A wait sleeps its own timeout.
      const out = relay.call(key, method, args ?? [], patient ? Math.min(timeoutMs ?? 30_000, maxWaitMs) : hostedCallDeadlineMs(method, timeoutMs), app) as Promise<T>;
      // Several tabs: a failure says whose it is (a "disconnected" from one tab read as the other's, 2026-12-20).
      const whose = tabName(key); // read now: a tab that drops takes its entry with it
      return keys.length > 1 ? out.catch((err: Error) => { throw new Error(`${whose}: ${err?.message ?? err}`); }) : out;
    },
    };
  };
  const caller = callerFor(undefined);
  const one = async (r: unknown): Promise<{ status: number; body: unknown | null }> => {
    const q = r as RpcRequest | null;
    const start = Date.now();
    const out = await TOOL_CALLER.run(caller, () => handleHttp(q as RpcRequest, req.headers));
    if (q?.method === 'initialize' || q?.method === 'server/discover') {
      const info = (q.params?.clientInfo ?? q.params?._meta?.['io.modelcontextprotocol/clientInfo']) as { name?: unknown } | undefined;
      hooks.onConnect?.({ app: appIdOf(app), client: cleanAppName(info?.name), protocol: String((out.body as { result?: { protocolVersion?: unknown } } | null)?.result?.protocolVersion ?? req.headers['mcp-protocol-version'] ?? '').slice(0, 20) });
    } else if (q?.method === 'tools/call' && hostedToolNames().includes(q.params?.name)) {
      const answer = out.body as { result?: { isError?: boolean; content?: Array<{ text?: string }> }; error?: unknown } | null;
      hooks.onCall?.({ app: appIdOf(app), key: who.keys[0], tool: q.params.name, ok: !answer?.error && !answer?.result?.isError, ms: Date.now() - start,
        ...(answer?.error || answer?.result?.isError ? { why: failReason(answer.result?.content?.map((c) => c.text ?? '').join(' ') ?? '') } : {}) });
    }
    return out;
  };
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.slice(0, 50).map(one))).map((x) => x.body).filter((x) => x !== null);
    if (!out.length) send(202); else send(200, out);
    return;
  }
  const r = await one(body);
  // A new session: its id carries the tool list's version (newMcpSessionId).
  if (r.body === null) send(202); else send(r.status, r.body, (body as RpcRequest | null)?.method === 'initialize' ? { 'mcp-session-id': newMcpSessionId(nowVersion) } : {});
}
