/**
 * The DreamWeave relay: services/ws-tcp-bridge/dreamweave.env.template, parsed and run. The bridge is
 * pinned to a local UDP server standing in for ACE with TrustedProxyAddresses (ACE PR #2412), behind the
 * reverse proxy's X-Real-IP header. Checks the SPP wire contract on every datagram, the header-less
 * reply drop, guard B, and that no automation surface (/mcp, /oauth/*, /routines) is served.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as dgram from 'dgram';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { fileURLToPath } from 'url';
import type { AddressInfo } from 'net';
import WebSocket from 'ws';
import { FLAG_CONNECT_REQUEST, FLAG_DISCONNECT, readConnectRequestClientId, readPacketFlags, readPacketId, resolveBridgeConfig } from '../services/ws-tcp-bridge/src/bridgeUtil';
import { createBridgeServer } from '../services/ws-tcp-bridge/src/server';
import { SPP_HEADER_SIZE, SPP_MAGIC, sppAddressBytes } from '../services/ws-tcp-bridge/src/spp';

const here = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE = path.join(here, '..', 'services', 'ws-tcp-bridge', 'dreamweave.env.template');
const ORIGIN = 'https://web.acdreamweave.com';
const PLAYER_IP = '203.0.113.7';
const TOKEN = 'test-metrics-token-0123456789abcdef-xyz';

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

/** The template's KEY=VALUE lines, as `docker --env-file` reads them. */
function templateEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of fs.readFileSync(TEMPLATE, 'utf8').split(/\r?\n/)) {
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (m) env[m[1]] = m[2];
  }
  return env;
}

/** The template with its placeholders filled, as an operator would, pointed at a local UDP server. */
function relayEnv(port: number, over: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...templateEnv(), NODE_ENV: 'production', BRIDGE_TARGET: `127.0.0.1:${port}`, BRIDGE_METRICS_TOKEN: TOKEN, ...over };
  return env;
}

interface Received { header: Buffer; payload: Buffer }

async function aceStandIn(reply: (d: Buffer) => Buffer | null): Promise<{ port: number; got: Received[] }> {
  const got: Received[] = [];
  const sock = dgram.createSocket('udp4');
  sock.on('message', (d, rinfo) => {
    got.push({ header: Buffer.from(d.subarray(0, SPP_HEADER_SIZE)), payload: Buffer.from(d.subarray(SPP_HEADER_SIZE)) });
    const out = reply(d);
    if (out) sock.send(out, rinfo.port, rinfo.address);
  });
  await new Promise<void>((r) => sock.bind(0, '127.0.0.1', () => r()));
  cleanups.push(() => sock.close());
  return { port: (sock.address() as AddressInfo).port, got };
}

async function relayWithBridge(port: number, over: Record<string, string | undefined> = {}) {
  const config = resolveBridgeConfig([], relayEnv(port, over));
  config.wsPort = 0;
  const bridge = createBridgeServer(config, { log: () => {} });
  const bound = await bridge.listen();
  cleanups.push(() => bridge.shutdown());
  return { bridge, port: bound };
}

async function relay(port: number, over: Record<string, string | undefined> = {}): Promise<number> {
  return (await relayWithBridge(port, over)).port;
}

function connect(wsPort: number, headers: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/connect`, { headers: { origin: ORIGIN, ...headers } });
    ws.once('open', () => { cleanups.push(() => ws.close()); resolve(ws); });
    ws.once('unexpected-response', (_q, res) => { res.resume(); reject(new Error(`http ${res.statusCode}`)); });
    ws.once('error', reject);
  });
}

function sendOnce(ws: WebSocket, fill: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const t = setTimeout(() => { ws.off('message', on); resolve(null); }, 800);
    const on = (m: Buffer) => { clearTimeout(t); resolve(Buffer.from(m)); };
    ws.once('message', on);
    ws.send(Buffer.alloc(24, fill)); // no ConnectResponse flag: goes to the login port
  });
}

function httpStatus(port: number, method: string, urlPath: string, headers: Record<string, string> = {}, body?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers, agent: false }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on('error', reject);
    req.end(body);
  });
}

describe('dreamweave.env.template', () => {
  const env = templateEnv();
  it('pins the target, turns SPP and the trusted proxy header on, and names the production origin', () => {
    expect(env.BRIDGE_TARGET).toMatch(/:9000$/);
    expect(env.BRIDGE_SPP).toBe('1');
    expect(env.BRIDGE_TRUST_PROXY).toBe('1');
    expect(env.BRIDGE_CLIENT_IP_HEADER).toBe('x-real-ip');
    expect(env.BRIDGE_ALLOWED_ORIGINS).toBe(ORIGIN);
    expect(env.BRIDGE_ROUTINES_DIR).toBe('none');
  });
  it('leaves every automation variable empty', () => {
    for (const k of ['BRIDGE_MCP', 'BRIDGE_MCP_DEV_TOKENS', 'BRIDGE_AUTOMATION_ACCOUNTS', 'BRIDGE_PREVIEW_ACCOUNTS']) expect(env[k], k).toBe('');
  });
  it('has placeholders only for the target and the metrics token, and no multi-mode or egress switch', () => {
    expect(Object.entries(env).filter(([, v]) => v.includes('<')).map(([k]) => k).sort()).toEqual(['BRIDGE_METRICS_TOKEN', 'BRIDGE_TARGET']);
    for (const k of ['BRIDGE_MODE', 'BRIDGE_EGRESS_SERVERS', 'BRIDGE_CAPTURE', 'BRIDGE_HANDOVER_SECRET', 'BRIDGE_MCP_SECRET', 'BRIDGE_ALLOW_ANY_UDP_SOURCE', 'BRIDGE_ALLOW_PRIVATE_TARGETS']) expect(env[k], k).toBeUndefined();
  });
  it('resolves to a pinned, SPP, trusted-proxy config with no automation', () => {
    const c = resolveBridgeConfig([], relayEnv(9000));
    expect(c.mode).toBe('pinned');
    expect(c.spp.pinned).toBe(true);
    expect(c.trustProxyHops).toBe(1);
    expect(c.clientIpHeader).toBe('x-real-ip');
    expect(c.allowedOrigins).toEqual([ORIGIN]);
    expect(c.routinesDir).toBeNull();
    expect(c.mcpOAuth).toBe(false);
    expect(c.mcpTokens).toBe('');
    expect(c.automationAccounts).toEqual([]);
    expect(c.previewAccounts).toEqual([]);
    expect(c.egress).toBeNull();
    expect(c.handoverSecret).toBeNull();
    expect(c.serverList.url).toBeNull();
  });
  it('refuses to start with the template placeholders unfilled', () => {
    const raw = { ...templateEnv(), NODE_ENV: 'production' };
    expect(() => resolveBridgeConfig([], raw)).toThrow(/placeholder/);
    expect(() => resolveBridgeConfig([], { ...raw, BRIDGE_TARGET: '127.0.0.1:9000' })).toThrow(/placeholder/); // token still unfilled
    expect(() => resolveBridgeConfig([], { ...raw, BRIDGE_METRICS_TOKEN: TOKEN })).toThrow(/placeholder/); // target still unfilled
    expect(() => resolveBridgeConfig([], { ...raw, BRIDGE_TARGET: '127.0.0.1:9000', BRIDGE_METRICS_TOKEN: TOKEN })).not.toThrow();
  });
  it('guard A trips when the proxy settings are removed from the template (any NODE_ENV)', () => {
    expect(() => resolveBridgeConfig([], relayEnv(9000, { NODE_ENV: undefined, BRIDGE_TRUST_PROXY: undefined }))).toThrow(/no trusted proxy/);
    expect(() => resolveBridgeConfig([], relayEnv(9000, { BRIDGE_TRUST_PROXY: undefined }))).toThrow(/no trusted proxy/);
    expect(() => resolveBridgeConfig([], relayEnv(9000, { BRIDGE_CLIENT_IP_HEADER: undefined }))).toThrow(/no trusted proxy/);
  });
});

describe('DreamWeave relay pinned to a trusting ACE stand-in', () => {
  it('puts the 38-byte SPP header on every datagram (client = x-real-ip, port 0) and strips the echoed one', async () => {
    const ace = await aceStandIn((d) => Buffer.concat([d.subarray(0, SPP_HEADER_SIZE), Buffer.from('ack:'), d.subarray(SPP_HEADER_SIZE)]));
    const ws = await connect(await relay(ace.port), { 'x-real-ip': PLAYER_IP });
    for (const fill of [0x11, 0x22, 0x33]) {
      const r = await sendOnce(ws, fill);
      expect(r?.subarray(0, 4).toString('latin1')).toBe('ack:');
      expect(r?.subarray(4)).toEqual(Buffer.alloc(24, fill));
    }
    expect(ace.got).toHaveLength(3);
    for (const g of ace.got) {
      expect(g.header).toHaveLength(SPP_HEADER_SIZE);
      expect(g.header.readUInt16BE(0)).toBe(SPP_MAGIC);
      expect(g.header.subarray(2, 18).toString('hex')).toBe(sppAddressBytes(PLAYER_IP).toString('hex'));
      expect(g.header.readUInt16BE(34)).toBe(0); // client port is always 0
      expect(g.payload).toEqual(Buffer.alloc(24, g.payload[0]));
    }
  });

  it('keys each player by their own x-real-ip, never by the proxy peer address', async () => {
    const ace = await aceStandIn((d) => d);
    const port = await relay(ace.port);
    await sendOnce(await connect(port, { 'x-real-ip': '198.51.100.9' }), 1);
    await sendOnce(await connect(port, { 'x-real-ip': '2001:db8::5' }), 2);
    expect(ace.got.map((g) => g.header.subarray(2, 18).toString('hex'))).toEqual([
      sppAddressBytes('198.51.100.9').toString('hex'), sppAddressBytes('2001:db8::5').toString('hex'),
    ]);
  });

  it('puts the SPP header on the Disconnect the bridge sends at shutdown (SIGTERM path)', async () => {
    // ACE answers the first datagram with a ConnectRequest naming the client's session id; the bridge
    // remembers it and aims its Disconnect there, wrapped in the stored header like every other datagram.
    const CLIENT_ID = 0x2a;
    const ace = await aceStandIn((d) => {
      const cr = Buffer.alloc(20 + 32);
      cr.writeUInt32LE(FLAG_CONNECT_REQUEST, 4);
      cr.writeUInt16LE(0xb, 12);
      cr.writeUInt32LE(CLIENT_ID, 20 + 16);
      return Buffer.concat([d.subarray(0, SPP_HEADER_SIZE), cr]);
    });
    const { bridge, port } = await relayWithBridge(ace.port);
    const ws = await connect(port, { 'x-real-ip': PLAYER_IP });
    const reply = await sendOnce(ws, 0x11); // fill bytes without the ConnectResponse flag: login port
    expect(reply && readConnectRequestClientId(reply)).toBe(CLIENT_ID);
    expect(ace.got).toHaveLength(1);
    await bridge.shutdown();
    await new Promise((r) => setTimeout(r, 200));
    expect(ace.got).toHaveLength(2);
    const last = ace.got[ace.got.length - 1];
    expect(last.header.readUInt16BE(0)).toBe(SPP_MAGIC);
    expect(last.header.subarray(2, 18).toString('hex')).toBe(sppAddressBytes(PLAYER_IP).toString('hex'));
    expect(last.header.readUInt16BE(34)).toBe(0);
    expect(readPacketFlags(last.payload) & FLAG_DISCONNECT).toBe(FLAG_DISCONNECT);
    expect(readPacketId(last.payload)).toBe(CLIENT_ID);
  });

  it('drops a reply that has no SPP header', async () => {
    const ace = await aceStandIn((d) => d.subarray(SPP_HEADER_SIZE));
    const ws = await connect(await relay(ace.port), { 'x-real-ip': PLAYER_IP });
    expect(await sendOnce(ws, 7)).toBeNull();
    expect(ace.got).toHaveLength(1);
  });

  it('guard B: refuses an upgrade without x-real-ip (400) and sends nothing to ACE', async () => {
    const ace = await aceStandIn((d) => d);
    const port = await relay(ace.port);
    await expect(connect(port, {})).rejects.toThrow('http 400');
    await expect(connect(port, { 'x-forwarded-for': PLAYER_IP })).rejects.toThrow('http 400');
    expect(ace.got).toHaveLength(0);
  });

  it('still refuses a foreign Origin', async () => {
    const ace = await aceStandIn((d) => d);
    const port = await relay(ace.port);
    await expect(connect(port, { 'x-real-ip': PLAYER_IP, origin: 'https://evil.example' })).rejects.toThrow('http 403');
  });

  it('serves no automation endpoint: /mcp, /oauth/*, /.well-known/oauth*, /routines all answer 404 (405 to a non-GET)', async () => {
    const ace = await aceStandIn((d) => d);
    const port = await relay(ace.port);
    const bearer = { authorization: 'Bearer ' + 'a'.repeat(48) };
    for (const [method, p] of [
      ['GET', '/mcp'], ['POST', '/mcp'], ['DELETE', '/mcp'],
      ['GET', '/oauth/authorize'], ['POST', '/oauth/token'], ['POST', '/oauth/register'], ['GET', '/oauth/anything'],
      ['GET', '/.well-known/oauth-authorization-server'], ['GET', '/.well-known/oauth-protected-resource'],
      ['GET', '/routines'], ['PUT', '/routines'],
    ] as const) {
      // The fallback handler answers 404 to a GET and 405 to other methods; either way nothing is served
      // (a live /mcp or /oauth would answer 401, 400 or 200).
      const status = await httpStatus(port, method, p, bearer, method === 'GET' ? undefined : '{}').catch((e) => { throw new Error(`${method} ${p}: ${e.message}`); });
      expect(status, `${method} ${p}`).toBe(method === 'GET' || p === '/routines' ? 404 : 405);
    }
    // Ordinary endpoints stay up, and /metrics keeps its token.
    expect(await httpStatus(port, 'GET', '/healthz')).toBe(200);
    expect(await httpStatus(port, 'GET', '/metrics')).toBe(401);
    expect(await httpStatus(port, 'GET', '/metrics', { authorization: `Bearer ${TOKEN}` })).toBe(200);
  });

  it('answers the in-band `routines` request with no token and the automation and preview flags off', async () => {
    const ace = await aceStandIn((d) => d);
    const ws = await connect(await relay(ace.port), { 'x-real-ip': PLAYER_IP });
    const reply = await new Promise<{ routines: unknown; automation: boolean; preview: boolean; reason: string }>((resolve) => {
      ws.once('message', (m) => resolve(JSON.parse(m.toString())));
      ws.send('routines');
    });
    expect(reply.routines).toBeNull();
    expect(reply.automation).toBe(false);
    expect(reply.preview).toBe(false);
    expect(reply.reason).toMatch(/not kept/);
  });
});
