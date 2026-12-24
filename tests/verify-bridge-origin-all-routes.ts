/**
 * SEC.bridge-origin-all-routes — every browser-facing bridge entry point applies the game socket's
 * origin allowlist (2026-12-17: a re-hosted copy of the client on another origin was refused its
 * game socket, but the bridge still took its telemetry posts and answered its world-list fetches).
 *
 * Both directions, per route, on the real bridge (createBridgeServer) over real sockets:
 *   - an Origin the allowlist refuses gets 403 everywhere a page calls, and one connect_rejected line;
 *   - an allowed origin and (while BRIDGE_REQUIRE_ORIGIN is the default `observe`) a request with NO
 *     Origin header get exactly the answer they got before.
 * SEC.bridge-own-sites-only (tests/verify-bridge-own-sites-only.ts) made the rule strict beside a named
 * list: a loopback origin is refused there, and `enforce` refuses a missing Origin.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as http from 'http';
import { isOriginAllowed, originCheckExempt, resolveBridgeConfig, type BridgeConfig } from '../services/ws-tcp-bridge/src/bridgeUtil';
import { keyedRateLimitedLog, rateLimitedLog, type LogFields } from '../services/ws-tcp-bridge/src/log';
import { ServerRegistry } from '../services/ws-tcp-bridge/src/serverList';
import { createBridgeServer, ORIGIN_REJECT_LOG_MS, type BridgeServer } from '../services/ws-tcp-bridge/src/server';

type Line = { level: string; event: string; fields: Record<string, unknown> };

const OURS = 'https://playwebac.com';
const FOREIGN = 'https://copy.rehost.example';
const LOCAL = 'http://localhost:5173';
/** The callers that must keep working on a production-shaped bridge: our site, its staging host, and (in observe mode) no Origin at all. */
const LEGIT: (string | undefined)[] = [OURS, 'https://next.playwebac.com', undefined];

function config(env: Record<string, string> = {}): BridgeConfig {
  const c = resolveBridgeConfig([], {
    BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none', BRIDGE_MODE: 'multi', BRIDGE_ALLOW_PRIVATE_TARGETS: '1',
    BRIDGE_TRUST_PROXY: '1', BRIDGE_CONNECT_RATE_PER_IP: '1000', BRIDGE_ROUTINES_DIR: 'none',
    BRIDGE_ALLOWED_ORIGINS: `${OURS},https://next.playwebac.com`, ...env,
  });
  c.wsPort = 0;
  return c;
}

type Reply = { status: number; cors: string | undefined; body: string };

describe('the origin allowlist covers every browser-facing bridge route (SEC.bridge-origin-all-routes)', () => {
  let bridge: BridgeServer | null = null;
  afterEach(async () => {
    if (bridge) await bridge.shutdown();
    bridge = null;
  });

  let clock = 1_000_000;
  async function start(env: Record<string, string> = {}): Promise<{ port: number; lines: Line[] }> {
    const lines: Line[] = [];
    const registry = new ServerRegistry({
      url: null, refreshMs: 0, cachePath: null,
      overlay: { servers: [{ id: 'local', name: 'Local Fake', emu: 'ACE', host: 'fake.example', port: 9000, source: 'overlay' }], deny: [] },
    });
    await registry.start();
    bridge = createBridgeServer(config(env), {
      registry, lookup: async () => ['127.0.0.1'], now: () => clock,
      log: (level, event, fields) => { lines.push({ level, event, fields: fields ?? {} }); },
    });
    return { port: await bridge.listen(), lines };
  }

  let ipN = 0;
  /** One request; `origin` undefined sends no Origin header. An upgrade resolves with the handshake's status. */
  function call(port: number, method: string, path: string, origin: string | undefined, opts: { body?: string; upgrade?: boolean; headers?: Record<string, string> } = {}): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, method, path, agent: false,
        headers: {
          'x-forwarded-for': `198.51.100.${(++ipN % 250) + 1}`,
          ...(origin === undefined ? {} : { origin }),
          ...(opts.body !== undefined ? { 'content-type': 'text/plain', 'content-length': String(Buffer.byteLength(opts.body)) } : {}),
          ...(opts.upgrade ? { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } : {}),
          ...opts.headers,
        },
      });
      req.on('upgrade', (res, socket) => { socket.destroy(); resolve({ status: res.statusCode ?? 0, cors: undefined, body: '' }); });
      req.on('response', (res) => {
        let body = '';
        res.on('data', (d) => { body += String(d); });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, cors: res.headers['access-control-allow-origin'] as string | undefined, body }));
      });
      req.on('error', reject);
      req.end(opts.body);
    });
  }

  const PREWORLD = JSON.stringify({ outcome: 'page_left', era: 'eor', trace: 'feedc0de12345678', build: 'local-1765700000000', screen: 'launcher', pageMs: 5, screenMs: 5 });
  const CLIENT_ERROR = JSON.stringify({ kind: 'boot', message: 'x' });
  const PREFLIGHT = { 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' };

  /** Every route a page calls: [name, method, path, options, the status a legitimate caller gets]. */
  const PAGE_ROUTES: [string, string, string, Parameters<typeof call>[4], number][] = [
    ['telemetry: client errors', 'POST', '/client-errors', { body: CLIENT_ERROR }, 204],
    ['telemetry: pre-world / world events', 'POST', '/client-preworld', { body: PREWORLD }, 204],
    ['telemetry preflight (errors)', 'OPTIONS', '/client-errors', { headers: PREFLIGHT }, 204],
    ['telemetry preflight (pre-world)', 'OPTIONS', '/client-preworld', { headers: PREFLIGHT }, 204],
    ['world list', 'GET', '/servers', {}, 200],
    ['bridge mode / era probe', 'GET', '/healthz', {}, 200],
    ['metrics', 'GET', '/metrics', {}, 200],
    ['routines (none kept on this bridge)', 'GET', '/routines', {}, 404],
    ['routines preflight', 'OPTIONS', '/routines', { headers: { 'access-control-request-method': 'PUT' } }, 204],
    ['plain GET of the socket path', 'GET', '/connect', {}, 426],
    ['an unknown path', 'GET', '/anything-else', {}, 404],
    ['pairing status (connect screen)', 'GET', '/oauth/authorize/status?req=nope', {}, 200],
    ['pairing decision (connect screen)', 'POST', '/oauth/authorize/decision', { body: '{}' }, 200],
    ['game socket', 'GET', '/connect?server=local', { upgrade: true }, 101],
    ['probe-only socket (era detection, world probes)', 'GET', '/connect', { upgrade: true }, 101],
    ['socket on the root path', 'GET', '/', { upgrade: true }, 101],
  ];
  const HOSTED = { BRIDGE_MCP: 'on', BRIDGE_CONNECT_PAGE: `${OURS}/` };

  it.each(PAGE_ROUTES)('%s: allowed and absent Origins get the usual answer', async (_name, method, path, opts, usual) => {
    const { port, lines } = await start(HOSTED);
    for (const origin of LEGIT) {
      const r = await call(port, method, path, origin, opts);
      expect(r.status, `Origin ${origin ?? '(none)'}`).toBe(usual);
    }
    expect(lines.filter(l => l.event === 'connect_rejected')).toHaveLength(0);
    expect(bridge!.metrics.rejects.get('origin')).toBeUndefined();
  });

  it.each(PAGE_ROUTES)('%s: a foreign Origin is refused with 403 and one connect_rejected line', async (_name, method, path, opts) => {
    const { port, lines } = await start(HOSTED);
    const r = await call(port, method, path, FOREIGN, opts);
    expect(r.status).toBe(403);
    // No CORS grant: the copy's page cannot read the answer, and its preflights fail.
    expect(r.cors).toBeUndefined();
    expect(r.body).not.toContain('servers');
    const rejected = lines.filter(l => l.event === 'connect_rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0].level).toBe('warn');
    expect(rejected[0].fields).toMatchObject({ reason: 'origin', status: 403, origin: FOREIGN, url: path });
    expect(typeof rejected[0].fields.ip).toBe('string');
    expect(bridge!.metrics.rejects.get('origin')).toBe(1);
    // Nothing the route does happened.
    expect(lines.some(l => ['client_error', 'client_preworld', 'client_world', 'session_open'].includes(l.event))).toBe(false);
    expect(bridge!.snapshot().sessions).toBe(0);
  });

  it('other refused origins: a look-alike host, "null" (a sandboxed frame or file: page), an extension, another scheme', async () => {
    const { port, lines } = await start();
    for (const origin of ['https://playwebac.com.evil.example', 'https://evil-playwebac.com', 'null', 'chrome-extension://abcdefghijklmnop', 'ftp://localhost', 'http://localhost.evil.example']) {
      expect((await call(port, 'POST', '/client-preworld', origin, { body: PREWORLD })).status, origin).toBe(403);
      expect((await call(port, 'GET', '/servers', origin)).status, origin).toBe(403);
    }
    expect(lines.some(l => l.event === 'client_preworld')).toBe(false);
  });

  it('legitimate telemetry is logged as before, and the world list still carries its CORS grant', async () => {
    const { port, lines } = await start();
    expect((await call(port, 'POST', '/client-errors', OURS, { body: CLIENT_ERROR })).status).toBe(204);
    expect((await call(port, 'POST', '/client-preworld', undefined, { body: PREWORLD })).status).toBe(204);
    expect(lines.filter(l => l.event === 'client_error')).toHaveLength(1);
    expect(lines.filter(l => l.event === 'client_preworld')).toHaveLength(1);
    const list = await call(port, 'GET', '/servers', OURS);
    expect(list.cors).toBe('*');
    expect(JSON.parse(list.body)).toMatchObject({ mode: 'multi', servers: [] });
    // No Origin (tools/site/build-site.mjs, tools/monitor/check.sh, curl): the same list.
    expect((await call(port, 'GET', '/servers', undefined)).body).toBe(list.body);
    expect(JSON.parse((await call(port, 'GET', '/healthz', undefined)).body)).toMatchObject({ mode: 'multi' });
  });

  it('routes MCP clients call stay open to any origin: connector discovery, token exchange and /mcp', async () => {
    const { port, lines } = await start(HOSTED);
    expect((await call(port, 'GET', '/.well-known/oauth-authorization-server', FOREIGN)).status).toBe(200);
    expect((await call(port, 'GET', '/.well-known/oauth-protected-resource', FOREIGN)).status).toBe(200);
    expect((await call(port, 'OPTIONS', '/oauth/token', FOREIGN)).status).toBe(204);
    expect((await call(port, 'POST', '/oauth/register', FOREIGN, { body: '{' })).status).toBe(400); // answered by the route itself
    expect((await call(port, 'POST', '/mcp', FOREIGN, { body: '{}' })).status).toBe(401); // its bearer token is the gate
    expect(lines.filter(l => l.event === 'connect_rejected')).toHaveLength(0);
  });

  it('a bridge serving its own pairing page (no BRIDGE_CONNECT_PAGE) takes that page\'s same-origin calls', async () => {
    const { port } = await start({ BRIDGE_MCP: 'on' });
    expect((await call(port, 'POST', '/oauth/authorize/decision', 'https://bridge.hosted.example', { body: '{}' })).status).toBe(200);
    expect((await call(port, 'GET', '/oauth/authorize/status?req=x', 'https://bridge.hosted.example')).status).toBe(200);
    // ...and nothing else opens with it.
    expect((await call(port, 'GET', '/servers', 'https://bridge.hosted.example')).status).toBe(403);
  });

  it.each(PAGE_ROUTES)('%s: a dev bridge (no allowlist) takes a loopback page and a request with no Origin', async (_name, method, path, opts, usual) => {
    const { port, lines } = await start({ ...HOSTED, BRIDGE_ALLOWED_ORIGINS: '', BRIDGE_CONNECT_PAGE: `${LOCAL}/` });
    for (const origin of [LOCAL, 'http://127.0.0.1:4173', undefined]) {
      expect((await call(port, method, path, origin, opts)).status, `Origin ${origin ?? '(none)'}`).toBe(usual);
    }
    expect(lines.filter(l => l.event === 'connect_rejected' || l.event === 'origin_missing')).toHaveLength(0);
  });

  it('BRIDGE_ALLOWED_ORIGINS=* (a dev bridge) refuses nobody, as for the game socket', async () => {
    const { port, lines } = await start({ BRIDGE_ALLOWED_ORIGINS: '*' });
    expect((await call(port, 'GET', '/servers', FOREIGN)).status).toBe(200);
    expect((await call(port, 'POST', '/client-preworld', FOREIGN, { body: PREWORLD })).status).toBe(204);
    expect((await call(port, 'GET', '/connect', FOREIGN, { upgrade: true })).status).toBe(101);
    expect(lines.filter(l => l.event === 'connect_rejected')).toHaveLength(0);
  });

  it('refusal lines: one a minute per origin + route, the next carrying the suppressed count', async () => {
    const { port, lines } = await start();
    const rejected = () => lines.filter(l => l.event === 'connect_rejected');
    for (let i = 0; i < 5; i++) expect((await call(port, 'POST', '/client-preworld', FOREIGN, { body: PREWORLD })).status).toBe(403);
    expect(rejected()).toHaveLength(1);
    expect('suppressed' in rejected()[0].fields).toBe(false);
    // Another route, another origin, and the socket on the same path each have their own line.
    expect((await call(port, 'GET', '/servers?x=1', FOREIGN)).status).toBe(403);
    expect((await call(port, 'GET', '/servers?x=2', FOREIGN)).status).toBe(403);
    expect((await call(port, 'POST', '/client-preworld', 'https://second.example', { body: PREWORLD })).status).toBe(403);
    expect((await call(port, 'GET', '/connect', FOREIGN)).status).toBe(403);
    expect((await call(port, 'GET', '/connect', FOREIGN, { upgrade: true })).status).toBe(403);
    expect((await call(port, 'GET', '/connect?server=local', FOREIGN, { upgrade: true })).status).toBe(403);
    expect(rejected().map(l => [l.fields.origin, l.fields.url])).toEqual([
      [FOREIGN, '/client-preworld'], [FOREIGN, '/servers?x=1'], ['https://second.example', '/client-preworld'], [FOREIGN, '/connect'], [FOREIGN, '/connect'],
    ]);
    // Every refusal is counted, logged or not.
    expect(bridge!.metrics.rejects.get('origin')).toBe(11);

    clock += ORIGIN_REJECT_LOG_MS - 1;
    expect((await call(port, 'POST', '/client-preworld', FOREIGN, { body: PREWORLD })).status).toBe(403);
    expect(rejected()).toHaveLength(5);
    clock += 1;
    expect((await call(port, 'POST', '/client-preworld', FOREIGN, { body: PREWORLD })).status).toBe(403);
    expect(rejected()).toHaveLength(6);
    expect(rejected()[5].fields).toMatchObject({ origin: FOREIGN, url: '/client-preworld', suppressed: 5 });
    // A legitimate caller is never slowed or counted by any of it.
    expect((await call(port, 'POST', '/client-preworld', OURS, { body: PREWORLD })).status).toBe(204);
  });

  it('a long query never reaches the log whole', async () => {
    const { port, lines } = await start();
    expect((await call(port, 'GET', `/servers?${'a'.repeat(4000)}`, FOREIGN)).status).toBe(403);
    expect((lines.find(l => l.event === 'connect_rejected')!.fields.url as string).length).toBe(300);
  });
});

describe('originCheckExempt', () => {
  it('covers every path but the MCP connector\'s own', () => {
    for (const p of ['/', '/connect', '/servers', '/healthz', '/metrics', '/routines', '/client-errors', '/client-preworld', '/mcp/', '/mcpx', '/oauth', '/.well-known/other', '/nope']) {
      expect(originCheckExempt(p, false), p).toBe(false);
      expect(originCheckExempt(p, true), p).toBe(false);
    }
    for (const p of ['/mcp', '/favicon.ico', '/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource/mcp', '/oauth/register', '/oauth/token', '/oauth/revoke', '/oauth/authorize']) {
      expect(originCheckExempt(p, false), p).toBe(true);
    }
    for (const p of ['/oauth/authorize/status', '/oauth/authorize/decision']) {
      expect(originCheckExempt(p, false), p).toBe(false);
      expect(originCheckExempt(p, true), p).toBe(true);
    }
  });

  it('the rule itself is the game socket\'s: isOriginAllowed', () => {
    const allowed = [OURS];
    expect(isOriginAllowed(undefined, allowed)).toBe(true);
    expect(isOriginAllowed('', allowed)).toBe(true);
    expect(isOriginAllowed(`${OURS.toUpperCase()}/`, allowed)).toBe(true);
    // Beside a named list a loopback page is not our site; with no list (dev) it is admitted.
    expect(isOriginAllowed('http://localhost:5173', allowed)).toBe(false);
    expect(isOriginAllowed('https://127.0.0.1:8443', allowed)).toBe(false);
    expect(isOriginAllowed('http://[::1]:5173', allowed)).toBe(false);
    expect(isOriginAllowed('http://localhost:5173', [])).toBe(true);
    expect(isOriginAllowed('http://[::1]:5173', [])).toBe(true);
    expect(isOriginAllowed(FOREIGN, allowed)).toBe(false);
    expect(isOriginAllowed(FOREIGN, [])).toBe(false);
    expect(isOriginAllowed(FOREIGN, '*')).toBe(true);
  });
});

describe('keyedRateLimitedLog', () => {
  const setup = (maxKeys?: number) => {
    const out: { event: string; fields: LogFields | undefined }[] = [];
    const t = { now: 0 };
    const keyed = keyedRateLimitedLog((_l, event, fields) => { out.push({ event, fields }); }, 1000, () => t.now, maxKeys);
    return { out, t, keyed };
  };

  it('limits each key on its own and reports what it swallowed', () => {
    const { out, t, keyed } = setup();
    keyed('a', 'warn', 'e', { n: 1 });
    keyed('a', 'warn', 'e', { n: 2 });
    keyed('b', 'warn', 'e', { n: 3 });
    keyed('a', 'warn', 'e', { n: 4 });
    expect(out.map(o => o.fields)).toEqual([{ n: 1 }, { n: 3 }]);
    t.now = 1000;
    keyed('a', 'warn', 'e', { n: 5 });
    keyed('b', 'warn', 'e', { n: 6 });
    expect(out.slice(2).map(o => o.fields)).toEqual([{ n: 5, suppressed: 2 }, { n: 6 }]);
  });

  it('stays bounded when every call brings a new key', () => {
    const { out, t, keyed } = setup(3);
    for (let i = 0; i < 100; i++) keyed(`k${i}`, 'warn', 'e', { i });
    // Three keys of their own, then one shared overflow slot: 4 lines for 100 distinct keys.
    expect(out).toHaveLength(4);
    t.now = 1000;
    // The quiet keys are forgotten, so new ones get slots again; the overflow reports its count once it is used.
    for (let i = 100; i < 104; i++) keyed(`k${i}`, 'warn', 'e', { i });
    expect(out).toHaveLength(8);
    expect(out[7].fields).toEqual({ i: 103, suppressed: 96 });
  });

  it('rateLimitedLog (one key) behaves as it always did', () => {
    const out: (LogFields | undefined)[] = [];
    let now = 0;
    const one = rateLimitedLog((_l, _e, fields) => { out.push(fields); }, 1000, () => now);
    one('warn', 'e', { n: 1 });
    one('warn', 'e', { n: 2 });
    one('warn', 'e');
    now = 999;
    one('warn', 'e', { n: 3 });
    now = 1000;
    one('warn', 'e', { n: 4 });
    one('warn', 'e', { n: 5 });
    now = 2500;
    one('warn', 'e', { n: 6 });
    expect(out).toEqual([{ n: 1 }, { n: 4, suppressed: 3 }, { n: 6, suppressed: 1 }]);
  });
});
