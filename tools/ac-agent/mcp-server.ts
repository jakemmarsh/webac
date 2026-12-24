/**
 * ac-agent MCP server (stdio) — exposes tools.ts to any MCP client, e.g.
 * every Claude Code session opened in this repo (.mcp.json registers it as
 * "ac"). The protocol is newline-delimited JSON-RPC 2.0; it is small enough
 * to speak directly, so there is no SDK dependency.
 *
 *   npx tsx tools/ac-agent/mcp-server.ts
 */
import { HOSTED_INSTRUCTIONS } from './hostedGuide.ts';
import { TOOL_META, toolPresentation } from './toolMeta.ts';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { LOCAL_ONLY_TOOLS, TOOLS, TOOL_BY_NAME, TOOL_CALLER, argAliases, inputSchema, missingRequired, unknownArgs, type ToolOutput } from './tools.ts';

/** The local stdio server (Claude Code in this repo) and the hosted connector, as AI apps list them. */
const LOCAL_INFO = { name: 'acjs-agent', version: '0.1.0' };
const SITE = 'https://playwebac.com';
const HOSTED_INFO = { name: 'webac', title: 'webAC', version: '1.0.0' };
const HOSTED_INFO_FULL = {
  ...HOSTED_INFO,
  description: "Play Asheron's Call with your AI: it plays your own character in the webAC tab you have open.",
  websiteUrl: `${SITE}/play-with-ai/`,
  icons: [{ src: `${SITE}/icon-192.png`, mimeType: 'image/png', sizes: ['192x192'] }, { src: `${SITE}/icon-512.png`, mimeType: 'image/png', sizes: ['512x512'] }],
};
/** The version whose requests carry their own version and capabilities (no initialize). */
export const STATELESS_PROTOCOL = '2026-07-28';
/** The versions served, newest first. */
export const PROTOCOLS = [STATELESS_PROTOCOL, '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
/** The versions an `initialize` can settle on. */
const HANDSHAKE_PROTOCOLS: readonly string[] = PROTOCOLS.filter((v) => v !== STATELESS_PROTOCOL);

/** What `initialize` answers: the client's version when we speak it, else our newest (the client then decides). */
export function negotiateProtocol(asked: unknown): string {
  return typeof asked === 'string' && HANDSHAKE_PROTOCOLS.includes(asked) ? asked : HANDSHAKE_PROTOCOLS[0];
}
/** The server's own card, with only the fields that version defines (an older client can refuse ones it doesn't know). */
export function serverInfo(protocol: string, hosted: boolean): Record<string, unknown> {
  if (!hosted) return LOCAL_INFO;
  if (protocol >= '2025-11-25') return HOSTED_INFO_FULL;
  if (protocol >= '2025-06-18') return HOSTED_INFO;
  return { name: HOSTED_INFO.name, version: HOSTED_INFO.version };
}

export interface RpcRequest { jsonrpc: '2.0'; id?: number | string | null; method: string; params?: any }

export function toolContent(out: ToolOutput): { content: unknown[]; isError?: boolean } {
  const content: unknown[] = [];
  if (out.jpegBase64) content.push({ type: 'image', data: out.jpegBase64, mimeType: 'image/jpeg' });
  if (out.text) content.push({ type: 'text', text: out.text });
  return out.isError ? { content, isError: true } : { content };
}

/** Handle one request; null for notifications (no reply). */
/**
 * With AC_AGENT_ATTACH set (the Claude Desktop setup), ac_start plays the human's OWN character on the live
 * servers by default; without it, the local test server on the profile's own account (Claude Code / probes).
 */
export function serverInstructions(attach: string | undefined): string {
  const loop = 'then loop: ac_observe → decide → act (ac_walk_to / ac_use / ac_attack / ac_cast / ac_say …) → ac_wait. Guide: docs/agent-play.md.';
  return attach
    ? `Play Asheron's Call as the human's own character on a live server (playwebac.com). Call ac_start with no arguments: it opens (or reuses) a Chrome window where the human logs in and enters the world themselves; tell them to, and wait. Do not pass era/base/profile (those are the local test server). This is their real character: play as a normal player, as they ask, and answer people who talk to you. Then ${loop}`
    : `Play Asheron's Call in this repo's browser client. Start with ac_start, ${loop}`;
}

/** The hosted connector's instructions (hostedGuide.ts); the craft is behind ac_guide. */
export { HOSTED_INSTRUCTIONS };

/** The hosted connector's routing argument: which linked tab (multiboxing) a tool acts in. */
export const HOSTED_ACCOUNT_PROP = { type: 'string' as const, description: 'Which tab to act in, when this connection plays several accounts (ac_status lists them): the account, or the character in the world there. Leave it out when there is one.' };

/** An acting call that waits for its own end (mcpHttp.ts ToolCaller.patient). */
export const HOSTED_WAIT_PROP = { type: 'boolean' as const, description: 'true: answer only when it is finished, up to the longest wait your app allows (45 to 60 s), instead of "still in progress" after about 20 s.' };

/**
 * Hosted tools take `account` (a linked tab) where local ones take `profile` (a local session), and the long ones
 * `wait`. An argument's other names (item= for target=) are still taken when a call uses them, but not listed: they
 * doubled the arguments an AI app has to read.
 */
export function hostedInputSchema(t: Parameters<typeof inputSchema>[0]): Record<string, unknown> {
  const aliases = argAliases(t);
  const props = Object.fromEntries(Object.entries(t.props as Record<string, unknown>).filter(([k]) => k !== 'profile' && k !== 'server' && !(k in aliases)));
  return { type: 'object', properties: { ...props, ...(TOOL_META[t.name]?.long ? { wait: HOSTED_WAIT_PROP } : {}), account: HOSTED_ACCOUNT_PROP }, required: t.required ?? [], additionalProperties: false };
}

/** A hosted call's arguments with `account` routed the way the tools read a session (`profile`). */
export function hostedArgs(a: Record<string, unknown>, long = false): Record<string, unknown> {
  const { wait, ...others } = a;
  const rest = long || wait === undefined ? others : a; // elsewhere `wait` is an argument the tool doesn't take, and is told so
  const pick = a.account ?? a.profile;
  return pick === undefined || pick === null || pick === '' ? { ...rest, profile: undefined } : { ...rest, profile: String(pick) };
}

/** The tools the hosted connector serves, by name (tools/list's, in its order). */
export function hostedToolNames(): string[] { return TOOLS.filter((t) => !LOCAL_ONLY_TOOLS.has(t.name)).map((t) => t.name); }

/**
 * The hosted tool set's version: 8 hex digits over what a client can call (each tool's name and argument names), so a
 * reworded description is no new version and an added tool or argument is. An AI app keeps the tool list it
 * read when the connector connected; the bridge has no channel to push `notifications/tools/list_changed` down (POST
 * /mcp answers JSON, there is no GET stream), so the version rides the MCP session id and ac_status says when the
 * session's is older (mcpHttp.ts).
 */
export function hostedToolsVersion(): string {
  const h = createHash('sha256');
  for (const t of TOOLS) if (!LOCAL_ONLY_TOOLS.has(t.name)) h.update(`${t.name}(${Object.keys((hostedInputSchema(t).properties ?? {}) as Record<string, unknown>).sort().join(',')})\n`);
  return h.digest('hex').slice(0, 8);
}

export async function handle(req: RpcRequest, opts: { hosted?: boolean; protocol?: string } = {}): Promise<unknown | null> {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: req.id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: req.id, error: { code, message } });
  if (req.id === undefined || req.id === null) return null;
  switch (req.method) {
    case 'initialize':
      {
        const protocolVersion = negotiateProtocol(req.params?.protocolVersion);
        return reply({
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: serverInfo(protocolVersion, !!opts.hosted),
          instructions: opts.hosted ? HOSTED_INSTRUCTIONS : serverInstructions(process.env.AC_AGENT_ATTACH),
        });
      }
    case 'server/discover':
      return reply({ supportedVersions: PROTOCOLS, capabilities: { tools: {} }, instructions: opts.hosted ? HOSTED_INSTRUCTIONS : serverInstructions(process.env.AC_AGENT_ATTACH) });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS.filter((t) => !opts.hosted || !LOCAL_ONLY_TOOLS.has(t.name)).map((t) => ({ name: t.name, ...toolPresentation(t.name), description: t.description, inputSchema: opts.hosted ? hostedInputSchema(t) : inputSchema(t) })) });
    case 'tools/call': {
      const tool = TOOL_BY_NAME.get(req.params?.name);
      if (!tool || (opts.hosted && LOCAL_ONLY_TOOLS.has(tool.name))) return fail(-32602, `unknown tool: ${req.params?.name}`);
      try {
        const long = !!TOOL_META[tool.name]?.long;
        const args = opts.hosted ? hostedArgs(req.params?.arguments ?? {}, long) : req.params?.arguments ?? {};
        // An argument the tool doesn't take is refused, naming the one it most likely meant ("raise takes stat=, not
        // target="): the schema says additionalProperties false, but a client may send it anyway and it was dropped.
        const unknown = unknownArgs(tool, args, opts.hosted ? ['account', 'server'] : []);
        const caller = opts.hosted && long && String((req.params?.arguments as { wait?: unknown } | undefined)?.wait) === 'true' ? TOOL_CALLER.getStore()?.patient?.() : undefined;
        if (unknown) return reply(toolContent({ text: unknown, isError: true }));
        const missing = missingRequired(tool, args);
        if (missing) return reply(toolContent({ text: missing, isError: true }));
        return reply(toolContent(await (caller ? TOOL_CALLER.run(caller, () => tool.run(args)) : tool.run(args))));
      } catch (e) {
        return reply(toolContent({ text: `error: ${(e as Error)?.message ?? e}`, isError: true }));
      }
    }
    default:
      return fail(-32601, `method not found: ${req.method}`);
  }
}

// ─── The stateless version (2026-07-28): each request says its version and capabilities, headers mirror the body ───
const META = 'io.modelcontextprotocol/';
/** A tool list or the server's card may be kept this long (a deploy can change it). */
const LIST_TTL_MS = 300_000;

/** A header value as sent: plain, or `=?base64?…?=` for text a header can't carry. */
function headerText(v: string | string[] | undefined): string | undefined {
  const s = Array.isArray(v) ? v[0] : v;
  const m = s ? /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(s) : null;
  return m ? Buffer.from(m[1], 'base64').toString('utf8') : s;
}

/**
 * One hosted request of either kind over HTTP: the JSON-RPC answer and its status. An older client's request
 * (`initialize` first) is answered as before; one that carries its version in `_meta` gets the 2026-07-28 rules.
 */
export async function handleHttp(req: RpcRequest, headers: Record<string, string | string[] | undefined>): Promise<{ status: number; body: unknown | null }> {
  const refuse = (status: number, code: number, message: string, data?: unknown) => ({ status, body: { jsonrpc: '2.0', id: req?.id ?? null, error: { code, message, ...(data ? { data } : {}) } } });
  if (!req || typeof req !== 'object' || typeof req.method !== 'string') return refuse(400, -32600, 'not a JSON-RPC request');
  const meta = (req.params?._meta ?? {}) as Record<string, unknown>;
  const asked = meta[`${META}protocolVersion`];
  const header = headerText(headers['mcp-protocol-version']);
  const unsupported = (v: string) => refuse(400, -32022, 'Unsupported protocol version', { supported: PROTOCOLS, requested: v });
  if (asked === undefined && header !== STATELESS_PROTOCOL && req.method !== 'server/discover') {
    // `initialize` settles the version itself, whatever a header says.
    if (header && req.method !== 'initialize' && !HANDSHAKE_PROTOCOLS.includes(header)) return unsupported(header);
    return { status: 200, body: await handle(req, { hosted: true, protocol: header }) };
  }
  if (typeof asked !== 'string' || typeof meta[`${META}clientCapabilities`] !== 'object') return refuse(400, -32602, `params._meta needs ${META}protocolVersion and ${META}clientCapabilities`);
  if (asked !== STATELESS_PROTOCOL) return unsupported(asked);
  if (req.id === undefined || req.id === null) return { status: 200, body: null };
  const mirrored: Array<[string, unknown]> = [['MCP-Protocol-Version', asked], ['Mcp-Method', req.method], ...(req.method === 'tools/call' ? [['Mcp-Name', req.params?.name] as [string, unknown]] : [])];
  for (const [name, want] of mirrored) {
    const got = headerText(headers[name.toLowerCase()]);
    if (got !== want) return refuse(400, -32020, `Header mismatch: ${name} header ${got === undefined ? 'is missing' : `value '${got.slice(0, 80)}' does not match the body`}`);
  }
  if (req.method === 'initialize' || req.method === 'ping') return refuse(404, -32601, `method not found: ${req.method}`);
  const out = await handle(req, { hosted: true, protocol: asked }) as { result?: Record<string, unknown>; error?: { code: number } };
  if (out.error) return { status: out.error.code === -32601 ? 404 : 400, body: out };
  const cached = req.method === 'tools/list' || req.method === 'server/discover' ? { ttlMs: LIST_TTL_MS, cacheScope: 'public' } : {};
  return { status: 200, body: { ...out, result: { resultType: 'complete', ...out.result, ...cached, _meta: { [`${META}serverInfo`]: serverInfo(asked, true) } } } };
}

function main(): void {
  const rl = createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let req: RpcRequest;
    try {
      req = JSON.parse(line);
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) + '\n');
      return;
    }
    // Requests run concurrently: an ac_wait must not block an ac_observe from another turn.
    void handle(req).then((r) => { if (r) process.stdout.write(JSON.stringify(r) + '\n'); });
  });
}

if (process.argv[1] && /mcp-server\.ts$/.test(process.argv[1])) main();
