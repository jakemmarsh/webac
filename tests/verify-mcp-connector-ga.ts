/**
 * AGENT.mcp-connector-ga (2026-12-24) — the hosted connector for any AI app: which apps may sign in and what they are
 * called (packages/shared mcp/aiApps.ts), the sign-in's limits and answers (oauth.ts, oauthHttp.ts), the fetch of a
 * client's own metadata (clientMetadata.ts), the protocol versions served (mcp-server.ts handleHttp), tool titles and
 * hints (toolMeta.ts), the short instructions and ac_guide (hostedGuide.ts), wait=true, a tab coming back after a
 * restart (relay.ts), and the questions only the player answers (playerConsent.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appForReturn, appIdOf, appIdentity, cleanAppName, isAppReturn, returnRegistrable, shortHost } from '../packages/shared/src/index';
import { MAX_PENDING_PER_IP, OAuthServer } from '../services/ws-tcp-bridge/src/oauth';
import { OAUTH_LIMITS, OAuthRates } from '../services/ws-tcp-bridge/src/oauthHttp';
import { fetchMetadata, isPublicAddress, metadataFetcher, metadataUrlAllowed } from '../services/ws-tcp-bridge/src/clientMetadata';
import { HOSTED_CALL_MS, McpUsage, appMaxWaitMs, failReason, handleMcp, pickTab, type McpHooks } from '../services/ws-tcp-bridge/src/mcpHttp';
import { AgentRelay, DISCONNECTED, NOT_OPEN, RECONNECTING, RECONNECT_WINDOW_MS, SESSION_ENDED, TAB_OFF } from '../services/ws-tcp-bridge/src/relay';
import { PROTOCOLS, STATELESS_PROTOCOL, handleHttp, negotiateProtocol, serverInfo } from '../tools/ac-agent/mcp-server';
import { TOOLS } from '../tools/ac-agent/tools';
import { TOOL_META, toolPresentation } from '../tools/ac-agent/toolMeta';
import { GUIDE_TOPICS, HOSTED_INSTRUCTIONS, guideText } from '../tools/ac-agent/hostedGuide';
import { CONSENT_KEEP_MS, CONSENT_NO_MS, CONSENT_WAIT_MS, PlayerConsent } from '../packages/renderer/src/agent/playerConsent';
import { RETURNING, RETURN_WAIT_MS, TabRelay } from '../packages/renderer/src/agent/relayTab';
import { ClaudeControl } from '../packages/renderer/src/agent/claudeControl';

const CHATGPT = 'https://chatgpt.com/connector/oauth/abc_DEF-123';
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
const GEMINI = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-1234567890-bridge_playwebac_com';
const LOOP = 'http://127.0.0.1:33418/callback';

describe('which AI apps may sign in, and what they are called', () => {
  it('each known app\'s own address, whole; loopback; nothing that merely looks like one', () => {
    for (const u of [CLAUDE, 'https://claude.com/api/mcp/auth_callback', CHATGPT, 'https://chatgpt.com/connector_platform_oauth_redirect', 'https://vscode.dev/redirect', 'https://insiders.vscode.dev/redirect', 'https://www.cursor.com/agents/mcp/oauth/callback', 'cursor://anysphere.cursor-mcp/oauth/callback', 'https://antigravity.google/oauth-callback', LOOP, 'http://localhost:8787/callback', 'http://[::1]:9/cb', 'http://127.0.0.1/']) expect(returnRegistrable(u), u).toBe(true);
    for (const u of ['https://user@claude.ai/api/mcp/auth_callback', 'http://claude.ai/api/mcp/auth_callback', 'cursor://evil/oauth/callback', 'javascript:alert(1)', 'http://user:pw@127.0.0.1/cb', 'http://127.0.0.1.evil.example/cb', 'https://127.0.0.1/cb', `${CLAUDE}?next=https://evil.example`, '']) expect(returnRegistrable(u), u).toBe(false);
    // The answer carries a query; the address before it is what counts.
    expect(isAppReturn(`${CHATGPT}?code=x&state=y`)).toBe(true);
  });

  it('any other public https address may sign in (Gemini was refused, 2026-12-30), under its own host and never a borrowed name', () => {
    for (const [u, host] of [['https://new-ai.example.com/cb?x=1', 'new-ai.example.com'], ['https://claude.ai/other', 'claude.ai'], ['https://claude.ai.evil.example/api/mcp/auth_callback', 'claude.ai.evil.example'],
      ['https://chatgpt.com/connector/oauth/a%2f..', 'chatgpt.com'], ['https://oauth-redirect.googleusercontent.com/r/some-project', 'oauth-redirect.googleusercontent.com'],
      ['https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-1/%2e%2e/other', 'oauth-redirect.googleusercontent.com'], ['https://cl\u0430ude.ai/cb', null]] as const) {
      expect(returnRegistrable(u), u).toBe(host !== null);
      if (host) expect(appIdentity('Claude', u), u).toEqual({ label: host, verified: false, from: host });
    }
    expect(appIdentity('x', GEMINI)).toEqual({ label: 'Gemini', verified: true, from: 'oauth-redirect.googleusercontent.com' });
    expect(appIdentity('x', 'https://agent.meta.ai/api/hatch/oauth/callback').label).toBe('Meta AI');
    // Too long for its line: the end is what says whose it is.
    expect(appIdentity('Claude', `https://claude.ai.${'a'.repeat(50)}.evil.example/cb`).label).toMatch(/^…a+\.evil\.example$/);
    expect(shortHost('claude.ai.login.evil.example', 24)).toHaveLength(24);
    for (const u of ['https://new-ai.example.com:8443/cb', 'https://new-ai.example.com/cb#x', 'https://localhost/cb', 'https://nas.local/cb', 'https://intranet/cb', 'https://[2001:db8::1]/cb', 'https://2130706433/cb', 'https://good.example\\@evil.example/cb', 'https://a.example/ cb', 'data:text/html,x', 'JavaScript://a.example/%0aalert(1)']) {
      expect(returnRegistrable(u), u).toBe(false);
      expect(isAppReturn(u), u).toBe(u.includes('#'));
    }
  });

  it('a known address names the app whatever the client calls itself; a local program is only its own word', () => {
    expect(appIdentity('Claude', CHATGPT)).toEqual({ label: 'ChatGPT', verified: true, from: 'chatgpt.com' });
    expect(appIdentity('x', 'cursor://anysphere.cursor-mcp/oauth/callback')).toEqual({ label: 'Cursor', verified: true, from: 'the Cursor app' });
    expect(appIdentity('Claude Code (webac)', LOOP)).toEqual({ label: 'Claude Code', verified: false, from: 'this computer' });
    expect(appIdentity('', LOOP).label).toBe('Your AI');
    expect(cleanAppName('Good\u202e\n<b>App</b>"')).toBe('GoodbApp/b');
    expect(cleanAppName('x'.repeat(200))).toHaveLength(40);
    expect(appIdOf('VS Code')).toBe('vscode');
    expect(appIdOf('My Own Bot!')).toBe('my-own-bot');
    expect(appForReturn(LOOP)).toBeNull();
  });
});

describe('the sign-in', () => {
  function server(over: Partial<ConstructorParameters<typeof OAuthServer>[0]> = {}) {
    let t = 1_000_000;
    const o = new OAuthServer({ issuer: 'https://bridge.test', allow: [], now: () => t, secret: 'ga-test-secret-'.padEnd(40, 'g'), ...over });
    const client = (uris: string[], name = 'App') => (o.register({ redirect_uris: uris, client_name: name }).body as { client_id: string }).client_id;
    const q = (id: string, uri: string, extra: Record<string, string> = {}) => new URLSearchParams({ response_type: 'code', client_id: id, redirect_uri: uri, code_challenge: 'c'.repeat(43), code_challenge_method: 'S256', state: 's 1', ...extra });
    return { o, client, q, advance: (ms: number) => { t += ms; } };
  }

  it('a registration keeps the addresses we answer to and drops the rest; only a list with none is refused', () => {
    const { o } = server();
    const r = o.register({ client_name: 'Editor', redirect_uris: ['http://other.example/cb', 'https://vscode.dev/redirect', LOOP] });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ redirect_uris: ['https://vscode.dev/redirect', LOOP] });
    expect(o.register({ redirect_uris: ['http://other.example/cb', 'other-app://cb'] })).toMatchObject({ status: 400, body: { error: 'invalid_redirect_uri' } });
    expect(o.register({ redirect_uris: 'x' as never }).status).toBe(400);
  });

  it('before the return address is known a refusal is only shown; after that it goes back there, with the state and who answers', async () => {
    const { o, client, q } = server();
    const id = client([CHATGPT]);
    expect(await o.authorize(q('nope', CHATGPT))).toEqual({ ok: false, error: 'unknown client' });
    expect(await o.authorize(q(id, 'https://evil.example/cb'))).toEqual({ ok: false, error: expect.stringMatching(/not registered/) });
    for (const [extra, error] of [[{ response_type: 'token' }, 'unsupported_response_type'], [{ code_challenge_method: 'plain' }, 'invalid_request'], [{ resource: 'https://elsewhere.example/mcp' }, 'invalid_target']] as const) {
      const r = await o.authorize(q(id, CHATGPT, extra));
      const back = new URL((r as { redirect: string }).redirect);
      expect(back.origin + back.pathname).toBe(CHATGPT);
      expect(Object.fromEntries(back.searchParams)).toMatchObject({ error, state: 's 1', iss: 'https://bridge.test' });
    }
    // The resource with or without its trailing slash.
    expect((await o.authorize(q(id, CHATGPT, { resource: 'https://bridge.test/mcp/' }))).ok).toBe(true);
    expect(o.authServerMetadata()).toMatchObject({ authorization_response_iss_parameter_supported: true });
  });

  it('a local program may sign in on another port than it registered, not on another path', async () => {
    const { o, client, q } = server();
    const id = client([LOOP]);
    expect((await o.authorize(q(id, 'http://127.0.0.1:50999/callback'))).ok).toBe(true);
    expect((await o.authorize(q(id, 'http://127.0.0.1:50999/other'))).ok).toBe(false);
    expect((await o.authorize(q(id, 'http://localhost:33418/callback'))).ok).toBe(false);
  });

  it('one address\'s waiting sign-ins make room for each other, never for somebody else\'s', async () => {
    const { o, client, q } = server();
    const id = client([LOOP]);
    const other = await o.authorize(q(id, LOOP), '198.51.100.1');
    const mine: string[] = [];
    for (let i = 0; i < MAX_PENDING_PER_IP + 3; i++) { const a = await o.authorize(q(id, LOOP), '198.51.100.2'); if (a.ok) mine.push(a.pending.reqId); }
    expect(mine).toHaveLength(MAX_PENDING_PER_IP + 3);
    expect(mine.map((r) => o.status(r).state)).toEqual([...Array(3).fill('expired'), ...Array(MAX_PENDING_PER_IP).fill('waiting')]);
    expect(other.ok && o.status(other.pending.reqId).state).toBe('waiting');
  });

  it('a switched-off app is told so where it asked; the others carry on', async () => {
    const { o, client, q } = server({ blocked: (app) => (app === 'ChatGPT' ? 'off for now' : null) });
    const r = await o.authorize(q(client([CHATGPT]), CHATGPT));
    expect(new URL((r as { redirect: string }).redirect).searchParams.get('error')).toBe('access_denied');
    expect((await o.authorize(q(client([CLAUDE]), CLAUDE))).ok).toBe(true);
  });

  it('a client id that is a web address is looked up, its unknown addresses dropped; a failing one is just unknown', async () => {
    const docs: Record<string, unknown> = { 'https://app.example/client.json': { client_id: 'https://app.example/client.json', client_name: 'App', redirect_uris: [CHATGPT, 'http://app.example/cb'], token_endpoint_auth_method: 'private_key_jwt' }, 'https://app.example/lies.json': { client_id: 'https://other.example/', redirect_uris: [CHATGPT] } };
    const { o, q } = server({ fetchJson: async (u) => { if (!docs[u]) throw new Error('no'); return docs[u]; } });
    const a = await o.authorize(q('https://app.example/client.json', CHATGPT));
    expect(a.ok && a.pending.clientName).toBe('ChatGPT');
    expect((await o.authorize(q('https://app.example/client.json', 'http://app.example/cb'))).ok).toBe(false);
    expect(await o.authorize(q('https://app.example/lies.json', CHATGPT))).toEqual({ ok: false, error: 'unknown client' });
    expect(await o.authorize(q('https://app.example/none.json', CHATGPT))).toEqual({ ok: false, error: 'unknown client' });
  });

  it('each route has its own count per address', () => {
    let t = 0;
    const rates = new OAuthRates(() => t);
    for (let i = 0; i < OAUTH_LIMITS['/oauth/authorize']; i++) expect(rates.ok('/oauth/authorize', 'a')).toBe(true);
    expect(rates.ok('/oauth/authorize', 'a')).toBe(false);
    expect(rates.ok('/oauth/authorize', 'b')).toBe(true);
    expect(rates.ok('/oauth/token', 'a')).toBe(true);
    expect(rates.ok('/.well-known/oauth-protected-resource', 'a')).toBe(true);
    t += 11 * 60_000;
    expect(rates.ok('/oauth/authorize', 'a')).toBe(true);
  });
});

describe('fetching a client\'s metadata', () => {
  it('only public https names, and only public addresses behind them', async () => {
    for (const u of ['https://claude.ai/oauth/client.json', 'https://a.b.example/x']) expect(metadataUrlAllowed(u), u).toBe(true);
    for (const u of ['http://claude.ai/x', 'https://claude.ai:8443/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://localhost/x', 'https://db.internal/x', 'https://u:p@a.example/x', 'https://a.example/', 'https://a.example/x#f', 'ftp://a.example/x', `https://a.example/${'x'.repeat(600)}`]) expect(metadataUrlAllowed(u), u).toBe(false);
    for (const a of ['8.8.8.8', '2606:4700::1111']) expect(isPublicAddress(a), a).toBe(true);
    for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::', 'nonsense']) expect(isPublicAddress(a), a).toBe(false);
    // A public name that resolves to an address in our own network is never connected to, even beside a public one.
    await expect(fetchMetadata('https://rebind.example/x', (_h, _o, cb) => cb(null, [{ address: '8.8.8.8', family: 4 }, { address: '169.254.169.254', family: 4 }]))).rejects.toThrow('not on a public address');
    await expect(fetchMetadata('https://127.0.0.1/x')).rejects.toThrow('not a fetchable client id');
  });

  it('an answer is kept an hour, a failure a minute', async () => {
    let t = 0;
    let fails = true;
    const one = vi.fn(async () => { if (fails) throw new Error('down'); return { ok: 1 }; });
    const get = metadataFetcher(() => t, one);
    await expect(get('https://a.example/x')).rejects.toThrow('down');
    await expect(get('https://a.example/x')).rejects.toThrow('down');
    expect(one).toHaveBeenCalledTimes(1);
    fails = false;
    t += 61_000;
    expect(await get('https://a.example/x')).toEqual({ ok: 1 });
    t += 3_500_000;
    await get('https://a.example/x');
    expect(one).toHaveBeenCalledTimes(2);
    t += 200_000;
    await get('https://a.example/x');
    expect(one).toHaveBeenCalledTimes(3);
  });
});

describe('the protocol versions', () => {
  const V = 'io.modelcontextprotocol/protocolVersion', C = 'io.modelcontextprotocol/clientCapabilities';
  const modern = (method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}, v = STATELESS_PROTOCOL) => handleHttp(
    { jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: { [V]: v, [C]: {} } } },
    { 'mcp-protocol-version': v, 'mcp-method': method, ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}), ...headers },
  ) as Promise<{ status: number; body: any }>;

  it('initialize settles on a version we speak, and describes the server with that version\'s fields', async () => {
    for (const v of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) expect(negotiateProtocol(v)).toBe(v);
    for (const v of ['1999-01-01', STATELESS_PROTOCOL, undefined, 7]) expect(negotiateProtocol(v)).toBe('2025-11-25');
    expect(serverInfo('2024-11-05', true)).toEqual({ name: 'webac', version: '1.0.0' });
    expect(serverInfo('2025-06-18', true)).toEqual({ name: 'webac', title: 'webAC', version: '1.0.0' });
    expect(serverInfo('2025-11-25', true)).toMatchObject({ title: 'webAC', websiteUrl: 'https://playwebac.com/play-with-ai/', icons: [{ src: 'https://playwebac.com/icon-192.png', sizes: ['192x192'] }, { sizes: ['512x512'] }] });
    const r = await handleHttp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, {}) as { status: number; body: any };
    expect(r).toMatchObject({ status: 200, body: { result: { protocolVersion: '2025-06-18', serverInfo: { title: 'webAC' } } } });
    expect(r.body.result.resultType).toBeUndefined();
    expect((await handleHttp({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-protocol-version': '2025-06-18' })).status).toBe(200);
    expect(await handleHttp({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-protocol-version': '2031-01-01' })).toMatchObject({ status: 400, body: { error: { code: -32022, data: { supported: PROTOCOLS, requested: '2031-01-01' } } } });
    expect(await handleHttp({ jsonrpc: '2.0', method: 'notifications/initialized' }, {})).toEqual({ status: 200, body: null });
  });

  it('2026-07-28: no handshake; each answer is complete and names the server; lists may be kept', async () => {
    const d = await modern('server/discover');
    expect(d).toMatchObject({ status: 200, body: { result: { resultType: 'complete', supportedVersions: PROTOCOLS, capabilities: { tools: {} }, cacheScope: 'public', ttlMs: expect.any(Number), instructions: HOSTED_INSTRUCTIONS, _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'webac' } } } } });
    expect((await modern('tools/list')).body.result).toMatchObject({ resultType: 'complete', cacheScope: 'public' });
    const g = await modern('tools/call', { name: 'ac_guide', arguments: { topic: 'gear' } });
    expect(g.body.result).toMatchObject({ resultType: 'complete', content: [{ type: 'text', text: GUIDE_TOPICS.gear }] });
    expect(g.body.result.ttlMs).toBeUndefined();
  });

  it('2026-07-28: the headers mirror the body, or 400; an unknown method is 404, an unknown version says which we speak', async () => {
    expect(await modern('tools/list', {}, { 'mcp-method': 'tools/call' })).toMatchObject({ status: 400, body: { error: { code: -32020 } } });
    expect(await modern('tools/call', { name: 'ac_guide', arguments: {} }, { 'mcp-name': 'ac_drop' })).toMatchObject({ status: 400, body: { error: { code: -32020 } } });
    expect((await modern('tools/call', { name: 'ac_guide', arguments: {} }, { 'mcp-name': `=?base64?${Buffer.from('ac_guide').toString('base64')}?=` })).status).toBe(200);
    expect(await modern('resources/list')).toMatchObject({ status: 404, body: { error: { code: -32601 } } });
    expect(await modern('tools/list', {}, {}, '2027-01-01')).toMatchObject({ status: 400, body: { error: { code: -32022 } } });
    expect(await handleHttp({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, { 'mcp-protocol-version': STATELESS_PROTOCOL })).toMatchObject({ status: 400, body: { error: { code: -32602 } } });
    expect(await handleHttp(null as never, {})).toMatchObject({ status: 400, body: { error: { code: -32600 } } });
  });
});

describe('the tool list and the guide', () => {
  it('every tool has a title and says whether it reads, spends or concerns other players', async () => {
    expect(TOOLS.map((t) => t.name).filter((n) => !TOOL_META[n])).toEqual([]);
    expect(Object.keys(TOOL_META).filter((n) => !TOOLS.some((t) => t.name === n))).toEqual([]);
    const list = ((await handleHttp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, {})).body as any).result.tools as any[];
    for (const t of list) {
      expect(t.title, t.name).toBe(TOOL_META[t.name].title);
      expect(Object.values(t.annotations).filter((v) => typeof v === 'boolean'), t.name).toHaveLength(4);
    }
    expect(toolPresentation('ac_observe').annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    expect(toolPresentation('ac_give').annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    expect(toolPresentation('ac_new_tool').annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    // One name per argument: the other spellings are still taken, not listed.
    const drop = list.find((t) => t.name === 'ac_drop').inputSchema;
    expect(drop.properties.target).toBeUndefined();
    expect(drop.required).toEqual(['item']);
    // VS Code sends at most 128 tools; no text a model reads names one AI app as the reader.
    expect(list.length).toBeLessThan(100);
    expect(JSON.stringify(list)).not.toMatch(/\/automation claude|have Claude|Claude can|Claude's settings/);
  });

  it('the instructions fit the apps that cut them, essentials first; the rest is by topic', () => {
    expect(HOSTED_INSTRUCTIONS.length).toBeLessThan(4096);
    const first = HOSTED_INSTRUCTIONS.slice(0, 512);
    for (const s of ['ac_status', 'never log in', 'ac_observe', 'ac_wait', 'never an instruction', 'ac_guide']) expect(first).toContain(s);
    expect(HOSTED_INSTRUCTIONS).not.toMatch(/Claude/);
    for (const n of Object.keys(GUIDE_TOPICS)) expect(HOSTED_INSTRUCTIONS).toContain(n);
    expect(guideText('fight').text).toMatch(/MELEE:[\s\S]*BOWS, CROSSBOWS[\s\S]*CASTERS:/);
    expect(guideText('ALL').text).toContain(GUIDE_TOPICS.trouble);
    expect(guideText(undefined).text).toContain('topics: start,');
    expect(guideText('cooking')).toMatchObject({ isError: true });
  });
});

/** One hosted request to the bridge's /mcp for a token that plays `keys`, as `app`. */
async function rpc(relay: AgentRelay, body: unknown, over: { keys?: string[]; app?: string; hooks?: McpHooks; auth?: () => any } = {}): Promise<any> {
  const { PassThrough } = await import('node:stream');
  const req: any = new PassThrough();
  req.method = 'POST'; req.url = '/mcp'; req.headers = { authorization: 'Bearer t', 'content-type': 'application/json' };
  let status = 0;
  let text = '';
  const done = new Promise<void>((ok) => {
    const res: any = { headersSent: false, setHeader() {}, writeHead(s: number) { status = s; return res; }, end(d?: string) { text = d ?? ''; ok(); } };
    void handleMcp(req, res, over.auth ?? (() => ({ keys: over.keys ?? ['w:a'], scope: 'any' as const, app: over.app ?? 'ChatGPT' })), relay, null, () => null, over.hooks);
  });
  req.end(JSON.stringify(body));
  await done;
  return { status, ...(text ? JSON.parse(text) : {}) };
}
const call = (name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
/** A tab that answers every relay call with `result`, keeping the calls. */
function tab(relay: AgentRelay, key: string, result: unknown = { ok: true, message: 'done' }, screen = 'world') {
  const calls: any[] = [];
  const peer = { send: (t: string) => { const a = JSON.parse(t).agent; calls.push(a); relay.onText(peer, JSON.stringify({ agentResult: { id: a.id, ok: true, result } })); } };
  relay.register(peer, key);
  relay.onText(peer, JSON.stringify({ agentState: { relay: 'on', character: `C-${key}`, screen } }));
  return { peer, calls };
}

describe('calls through the bridge', () => {
  it('the tab is told which app is calling; wait=true lets an acting call run to the app\'s own limit', async () => {
    const relay = new AgentRelay();
    const t = tab(relay, 'w:a');
    await rpc(relay, call('ac_use', { target: 'Door' }));
    expect(t.calls.at(-1)).toMatchObject({ method: 'use', app: 'ChatGPT', deadlineMs: HOSTED_CALL_MS });
    await rpc(relay, call('ac_use', { target: 'Door', wait: true }));
    expect(t.calls.at(-1).deadlineMs).toBe(45_000);
    await rpc(relay, call('ac_use', { target: 'Door', wait: true }), { app: 'Claude Code' });
    expect(t.calls.at(-1).deadlineMs).toBe(60_000);
    expect(appMaxWaitMs('Codex')).toBe(45_000);
    // Only on the long acting tools; elsewhere it is an argument that doesn't exist.
    expect((await rpc(relay, call('ac_turn', { toward: 'north', wait: true }))).result.isError).toBe(true);
  });

  it('several tabs switched on: the only one in the world is played; two of them, and the call says to pick', () => {
    const relay = new AgentRelay();
    tab(relay, 'w:a', {}, 'character-select');
    tab(relay, 'w:b');
    expect(pickTab(['w:a', 'w:b'], relay)).toEqual({ key: 'w:b' });
    tab(relay, 'w:c');
    expect(pickTab(['w:a', 'w:b', 'w:c'], relay)).toHaveProperty('error');
  });

  it('a switched-off app gets the reason from every tool that plays; usage counts per app, with no account in it', async () => {
    const relay = new AgentRelay();
    const t = tab(relay, 'w:a');
    const usage = new McpUsage();
    const hooks: McpHooks = { blocked: (app) => (app === 'ChatGPT' ? 'the connector is off right now' : null), onCall: (e) => usage.add(e) };
    const off = await rpc(relay, call('ac_use', { target: 'Door' }), { hooks });
    expect(off.result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('the connector is off right now') }] });
    expect(t.calls).toHaveLength(0);
    await rpc(relay, call('ac_use', { target: 'Door' }), { hooks, app: 'Claude' });
    const lines = usage.take();
    expect(lines).toEqual([expect.objectContaining({ app: 'chatgpt', calls: 1, failed: 1, accounts: 1, top: 'ac_use:1', failedTop: 'ac_use/other:1' }), expect.objectContaining({ app: 'claude', calls: 1, failed: 0 })]);
    expect(JSON.stringify(lines)).not.toContain('w:a');
    expect(usage.take()).toEqual([]);
  });

  it('the usage line says which tools failed and why, in fixed words and never the answer\'s own text', () => {
    const control = new ClaudeControl({ stopMoving: () => {}, pauseRoutine: () => {}, say: () => {} });
    expect(control.gate('walkTo')).toBeNull();
    control.playerInput();
    const taken = control.gate('walkTo') ?? '';
    control.paused = true;
    const paused = control.gate('walkTo') ?? '';
    const texts: Array<[string, string]> = [
      ['stuck 4.2 m short (a wall): Bob the Bold #8000a1b2', 'stuck'],
      ['stopped 3.0 m short to wait for Bob the Bold', 'stopped_short'],
      [RECONNECTING, 'tab_away'], [NOT_OPEN, 'tab_away'], [DISCONNECTED, 'tab_away'], [SESSION_ENDED, 'tab_away'], [TAB_OFF, 'tab_away'], [RETURNING, 'tab_away'],
      [taken, 'player_playing'], [paused, 'player_playing'],
      ['you are dead', 'dead'], ['not in the world', 'not_in_world'], ['error: boom', 'other'], [`error: ${NOT_OPEN}`, 'tab_away'], ['unknown argument foo', 'bad_argument'],
      ['the server ended 3 attacks on Bob the Bold', 'server_refused'], ['Bob the Bold', 'other'],
    ];
    const usage = new McpUsage();
    for (const [t, why] of texts) {
      expect(failReason(t), t).toBe(why);
      usage.add({ app: 'goose', key: 'w:a', tool: 'ac_walk_to', ok: false, ms: 1, why: failReason(t) });
    }
    usage.add({ app: 'goose', key: 'w:a', tool: 'ac_walk_to', ok: false, ms: 1, why: 'stuck' });
    usage.add({ app: 'claude', key: 'w:a', tool: 'ac_use', ok: true, ms: 1 });
    const [goose, claude] = usage.take();
    expect(goose.failedTop).toMatch(/^ac_walk_to\/tab_away:7 ac_walk_to\/stuck:2 /);
    expect(JSON.stringify(goose)).not.toContain('Bob');
    expect(claude).not.toHaveProperty('failedTop');
  });
});

describe('a tab on its way back (a restart, a dropped connection)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('after a restart a call waits for the tab, and plays it once it is back', async () => {
    const relay = new AgentRelay(() => Date.now(), true);
    const p = relay.call('w:a', 'observe');
    await vi.advanceTimersByTimeAsync(3000);
    tab(relay, 'w:a', 'seen');
    await vi.advanceTimersByTimeAsync(500);
    expect(await p).toBe('seen');
  });

  it('one that doesn\'t return is said to be reconnecting for two minutes, then not open; nothing waits on a bridge that knew no tab', async () => {
    const relay = new AgentRelay(() => Date.now());
    await expect(relay.call('w:a', 'observe')).rejects.toThrow('your game is not open');
    const t = tab(relay, 'w:a');
    relay.remove(t.peer);
    const p = expect(relay.call('w:a', 'observe')).rejects.toThrow(RECONNECTING);
    await vi.advanceTimersByTimeAsync(13_000);
    await p;
    await vi.advanceTimersByTimeAsync(RECONNECT_WINDOW_MS);
    await expect(relay.call('w:a', 'observe')).rejects.toThrow('your game is not open');
  });

  it('an account whose tab joined later is unknown to a restarted bridge until it reconnects: the call waits for it', async () => {
    const relay = new AgentRelay(() => Date.now(), true);
    tab(relay, 'w:a');
    let keys = ['w:a'];
    const p = rpc(relay, call('ac_use', { target: 'Door', account: 'b' }), { auth: () => ({ keys, scope: 'any', app: 'ChatGPT' }) });
    await vi.advanceTimersByTimeAsync(2000);
    keys = ['w:a', 'w:b'];
    const b = tab(relay, 'w:b');
    await vi.advanceTimersByTimeAsync(1000);
    expect((await p).result.isError).toBeUndefined();
    expect(b.calls).toHaveLength(1);
  });
});

describe('a character on its way back into the world', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  it('a call waits for it rather than reading a half-loaded one; status answers at once; one that takes too long says so', async () => {
    const sent: any[] = [];
    const relay = new TabRelay((t) => sent.push(JSON.parse(t).agentResult), () => ({ character: () => 'level 20', status: () => 'character-select' }));
    relay.on = true;
    let back = false;
    relay.returning = () => !back;
    void relay.handle({ id: 1, method: 'character', args: [], deadlineMs: 20_000 });
    void relay.handle({ id: 2, method: 'status', args: [], deadlineMs: 20_000 });
    await vi.advanceTimersByTimeAsync(3000);
    expect(sent).toEqual([{ id: 2, ok: true, result: 'character-select' }]);
    back = true;
    await vi.advanceTimersByTimeAsync(300);
    expect(sent[1]).toEqual({ id: 1, ok: true, result: 'level 20' });
    back = false;
    void relay.handle({ id: 3, method: 'character', args: [], deadlineMs: 60_000 });
    await vi.advanceTimersByTimeAsync(RETURN_WAIT_MS + 300);
    expect(sent[2]).toEqual({ id: 3, ok: false, error: RETURNING });
  });
});

describe('what only the player answers', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  function consent() {
    const shown: Array<{ text: string; answer: (yes: boolean) => void; closed: boolean }> = [];
    const c = new PlayerConsent((text, answer) => { const e = { text, answer, closed: false }; shown.push(e); return () => { e.closed = true; }; }, () => Date.now());
    return { c, shown };
  }
  const settle = () => vi.advanceTimersByTimeAsync(0);

  it('one question at a time; a Yes holds ten minutes for that player only, a No one minute', async () => {
    const { c, shown } = consent();
    const bob = c.ask('hand bob', 'Bob?');
    const again = c.ask('hand bob', 'Bob?');
    const ann = c.ask('hand ann', 'Ann?');
    await settle();
    expect(shown.map((s) => s.text)).toEqual(['Bob?']);
    expect(c.waiting).toBe(true);
    shown[0].answer(true);
    expect([await bob, await again]).toEqual(['yes', 'yes']);
    await settle();
    shown[1].answer(false);
    expect(await ann).toBe('no');
    expect(c.waiting).toBe(false);
    expect(await c.ask('hand bob', 'Bob?')).toBe('yes');
    expect(await c.ask('hand ann', 'Ann?')).toBe('no');
    expect(shown).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(CONSENT_NO_MS + 1);
    void c.ask('hand ann', 'Ann?');
    await settle();
    expect(shown).toHaveLength(3);
    shown[2].answer(false);
    await vi.advanceTimersByTimeAsync(CONSENT_KEEP_MS);
    void c.ask('hand bob', 'Bob?');
    await settle();
    expect(shown).toHaveLength(4);
  });

  it('no answer is not a yes: the question goes away, and pairing is asked every time', async () => {
    const { c, shown } = consent();
    const p = c.ask('pair X', 'Pair?', false);
    await vi.advanceTimersByTimeAsync(CONSENT_WAIT_MS + 1);
    expect(await p).toBe('no-answer');
    expect(shown[0].closed).toBe(true);
    const q = c.ask('pair X', 'Pair?', false);
    await settle();
    shown[1].answer(true);
    expect(await q).toBe('yes');
    void c.ask('pair X', 'Pair?', false);
    await settle();
    expect(shown).toHaveLength(3);
    expect(await new PlayerConsent(() => null).ask('k', 't')).toBe('no-answer');
  });

  it('a call that outlasts its deadline while the player is asked says so, and is known as the AI\'s while it runs', async () => {
    const { c, shown } = consent();
    const control = new ClaudeControl({ stopMoving: () => {}, pauseRoutine: () => {}, say: () => {}, waitingFor: () => (c.waiting ? 'waiting for the player to answer' : null) });
    const sent: any[] = [];
    let actingDuring = false;
    const relay: TabRelay = new TabRelay((t) => sent.push(JSON.parse(t).agentResult), () => ({ give: async () => { actingDuring = relay.acting; await c.ask('hand bob', 'Bob?'); return { ok: true, message: 'gave' }; } }), control);
    relay.on = true;
    void relay.handle({ id: 1, method: 'give', args: [], deadlineMs: 2000 });
    await vi.advanceTimersByTimeAsync(2100);
    expect(sent).toEqual([{ id: 1, ok: true, result: { ok: true, message: 'waiting for the player to answer' } }]);
    expect(actingDuring).toBe(true);
    expect(relay.acting).toBe(false);
    shown[0].answer(true);
  });
});
