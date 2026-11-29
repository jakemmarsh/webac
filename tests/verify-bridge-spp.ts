/**
 * Simple Proxy Protocol (services/ws-tcp-bridge/src/spp.ts): a server that
 * trusts the bridge learns each player's real address from a 38-byte header
 * on every datagram and echoes it on its replies. Header encoding against the
 * Cloudflare spec, then a real bridge, real WebSockets and a UDP server
 * standing in for a patched ACE.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as dgram from 'dgram';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import type { AddressInfo } from 'net';
import WebSocket from 'ws';
import { resolveBridgeConfig } from '../services/ws-tcp-bridge/src/bridgeUtil';
import { clientIp, trustedClientIpHeader } from '../services/ws-tcp-bridge/src/limits';
import { createBridgeServer } from '../services/ws-tcp-bridge/src/server';
import {
  SPP_HEADER_SIZE, SPP_MAGIC, encodeSppHeader, sppAddressBytes, stripSppHeader,
} from '../services/ws-tcp-bridge/src/spp';

const here = path.dirname(fileURLToPath(import.meta.url));
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

const hex = (b: Buffer) => b.toString('hex');

describe('SPP header encoding', () => {
  it('lays out magic, client, proxy, ports in network byte order (38 bytes)', () => {
    const h = encodeSppHeader({ address: '203.0.113.7', port: 51000 }, { address: '10.0.0.2', port: 9090 });
    expect(h.length).toBe(SPP_HEADER_SIZE);
    expect(h.readUInt16BE(0)).toBe(SPP_MAGIC);
    expect(hex(h.subarray(2, 18))).toBe('00000000000000000000ffffcb007107');
    expect(hex(h.subarray(18, 34))).toBe('00000000000000000000ffff0a000002');
    expect(h.readUInt16BE(34)).toBe(51000);
    expect(h.readUInt16BE(36)).toBe(9090);
  });

  it('encodes IPv4-mapped, full and compressed IPv6 addresses', () => {
    expect(hex(sppAddressBytes('::ffff:198.51.100.4'))).toBe('00000000000000000000ffffc6336404');
    expect(hex(sppAddressBytes('2001:db8::1'))).toBe('20010db8000000000000000000000001');
    expect(hex(sppAddressBytes('2001:db8:0:0:1:2:3:4'))).toBe('20010db8000000000001000200030004');
    expect(hex(sppAddressBytes('::1'))).toBe('00000000000000000000000000000001');
    expect(hex(sppAddressBytes('fe80::1%eth0'))).toBe('fe800000000000000000000000000001');
    expect(hex(sppAddressBytes('not an ip'))).toBe('0'.repeat(32));
  });

  it('strips a reply\'s header and refuses a reply without one', () => {
    const payload = Buffer.from('payload!');
    const h = encodeSppHeader({ address: '203.0.113.7', port: 0 }, { address: '10.0.0.2', port: 9090 });
    expect(stripSppHeader(Buffer.concat([h, payload]))?.toString()).toBe('payload!');
    expect(stripSppHeader(payload)).toBeNull();
    expect(stripSppHeader(Buffer.alloc(SPP_HEADER_SIZE + 4))).toBeNull(); // wrong magic
    expect(stripSppHeader(h.subarray(0, 20))).toBeNull(); // short
  });
});

/** The settings an SPP relay needs next to BRIDGE_SPP (guard A, the metrics token, no automation). */
const RELAY = {
  BRIDGE_TRUST_PROXY: '1', BRIDGE_CLIENT_IP_HEADER: 'x-real-ip',
  BRIDGE_METRICS_TOKEN: 'm'.repeat(32), BRIDGE_ROUTINES_DIR: 'none',
};

describe('resolveBridgeConfig: SPP opt-in', () => {
  it('is off unless BRIDGE_SPP / BRIDGE_SPP_SERVERS say so', () => {
    expect(resolveBridgeConfig([], {}).spp).toEqual({ pinned: false, servers: new Set() });
    const cfg = resolveBridgeConfig([], { ...RELAY, BRIDGE_SPP: '1', BRIDGE_SPP_SERVERS: ' PortalStorm-ID , other ,' });
    expect(cfg.spp.pinned).toBe(true);
    expect([...cfg.spp.servers]).toEqual(['portalstorm-id', 'other']);
  });
  it('reads 1/true/yes/0/false/no (any case, trimmed) and throws on anything else', () => {
    for (const v of ['1', 'true', ' YES ', 'True']) expect(resolveBridgeConfig([], { ...RELAY, BRIDGE_SPP: v }).spp.pinned, v).toBe(true);
    for (const v of ['0', 'false', 'No', '']) expect(resolveBridgeConfig([], { BRIDGE_SPP: v }).spp.pinned, v).toBe(false);
    for (const v of ['on', 'enabled', '2', 'y', 'ture']) expect(() => resolveBridgeConfig([], { ...RELAY, BRIDGE_SPP: v }), v).toThrow(/BRIDGE_SPP must be/);
  });
});

describe('guard A: SPP needs a trusted proxy and its client-IP header, whatever NODE_ENV is', () => {
  for (const env of [{ NODE_ENV: 'production' }, {}, { NODE_ENV: 'development' }, { NODE_ENV: 'Production' }]) {
    const base = { ...RELAY, ...env, BRIDGE_SPP: '1' };
    const label = JSON.stringify(env);
    it(`refuses a missing proxy, a missing header, and multi-mode servers (${label})`, () => {
      const { BRIDGE_TRUST_PROXY: _t, ...noProxy } = base;
      const { BRIDGE_CLIENT_IP_HEADER: _h, ...noHeader } = base;
      expect(() => resolveBridgeConfig([], noProxy)).toThrow(/no trusted proxy client-IP header/);
      expect(() => resolveBridgeConfig([], noHeader)).toThrow(/no trusted proxy client-IP header/);
      expect(() => resolveBridgeConfig([], { ...noProxy, BRIDGE_SPP: '', BRIDGE_SPP_SERVERS: 'dw' })).toThrow(/no trusted proxy client-IP header/);
      expect(() => resolveBridgeConfig([], { ...base, BRIDGE_TRUST_PROXY: '0' })).toThrow(/no trusted proxy client-IP header/);
    });
    it(`starts with the pair set (${label})`, () => {
      expect(resolveBridgeConfig([], base).spp.pinned).toBe(true);
    });
  }
  it('leaves a bridge with SPP off alone', () => {
    expect(resolveBridgeConfig([], { NODE_ENV: 'production' }).spp.pinned).toBe(false);
  });
  it('the image sets NODE_ENV=production anyway', () => {
    const dockerfile = fs.readFileSync(path.join(here, '..', 'services', 'ws-tcp-bridge', 'Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/^ENV NODE_ENV=production\b/m);
  });
});

describe('SPP relay: token, placeholders, automation-free, ambiguous values', () => {
  const on = { ...RELAY, BRIDGE_SPP: '1' };
  it('needs a metrics token of at least 32 characters', () => {
    expect(() => resolveBridgeConfig([], { ...on, BRIDGE_METRICS_TOKEN: undefined })).toThrow(/at least 32/);
    expect(() => resolveBridgeConfig([], { ...on, BRIDGE_METRICS_TOKEN: '' })).toThrow(/at least 32/);
    expect(() => resolveBridgeConfig([], { ...on, BRIDGE_METRICS_TOKEN: 'x'.repeat(31) })).toThrow(/at least 32/);
    expect(resolveBridgeConfig([], { ...on, BRIDGE_METRICS_TOKEN: 'x'.repeat(32) }).metricsToken).toHaveLength(32);
    // SPP off: no length rule.
    expect(resolveBridgeConfig([], { BRIDGE_METRICS_TOKEN: 'short' }).metricsToken).toBe('short');
  });
  it('refuses an unfilled placeholder in the token or the target', () => {
    expect(() => resolveBridgeConfig([], { ...on, BRIDGE_METRICS_TOKEN: '<random-token>'.padEnd(40, 'x') })).toThrow(/placeholder/);
    expect(() => resolveBridgeConfig([], { ...on, BRIDGE_TARGET: '<ace-host>:9000' })).toThrow(/placeholder/);
    expect(() => resolveBridgeConfig([], { BRIDGE_TARGET: '<ace-host>:9000' })).toThrow(/placeholder/);
    expect(() => resolveBridgeConfig([], { ...on, BRIDGE_ALLOWED_ORIGINS: '<https://web.example.com>' })).toThrow(/BRIDGE_ALLOWED_ORIGINS still holds/);
    expect(() => resolveBridgeConfig([], { BRIDGE_ALLOWED_ORIGINS: 'https://<client-domain>' })).toThrow(/BRIDGE_ALLOWED_ORIGINS still holds/);
  });
  it.each([
    ['BRIDGE_MCP', 'on'], ['BRIDGE_MCP_DEV_TOKENS', 'tok=local-eor:acct'], ['BRIDGE_MCP_ACCOUNTS', 'a'],
    ['BRIDGE_AUTOMATION_ACCOUNTS', '*'], ['BRIDGE_PREVIEW_ACCOUNTS', 'a'], ['BRIDGE_HANDOVER_SECRET', 's'.repeat(32)],
    ['BRIDGE_MCP_SECRET', 's'.repeat(32)], ['BRIDGE_EGRESS_SERVERS', 'pinned:2'],
  ])('refuses %s=%s while SPP is on', (k, v) => {
    expect(() => resolveBridgeConfig([], { ...on, [k]: v })).toThrow(new RegExp(`${k} must be empty`));
    expect(() => resolveBridgeConfig([], { ...on, [k]: '  ' })).not.toThrow(); // blank is empty
  });
  it.each([undefined, '', '/var/lib/routines', 'None', ' none2'])('refuses BRIDGE_ROUTINES_DIR=%s while SPP is on', (v) => {
    expect(() => resolveBridgeConfig([], { ...on, BRIDGE_ROUTINES_DIR: v })).toThrow(/ROUTINES_DIR/);
  });
  it('the same automation values are fine on a bridge with SPP off', () => {
    expect(resolveBridgeConfig([], { BRIDGE_MCP: 'on', BRIDGE_AUTOMATION_ACCOUNTS: '*', BRIDGE_EGRESS_SERVERS: '' }).mcpOAuth).toBe(true);
  });
  it.each(['1', 'true', 'yes', 'enabled', 'ON!'])('BRIDGE_MCP=%s is ambiguous and throws', (v) => {
    expect(() => resolveBridgeConfig([], { BRIDGE_MCP: v })).toThrow(/BRIDGE_MCP must be/);
  });
  it('BRIDGE_MCP is trimmed: " on " turns the connector on, like "on"', () => {
    expect(resolveBridgeConfig([], { BRIDGE_MCP: ' on ' }).mcpOAuth).toBe(true);
    expect(resolveBridgeConfig([], { BRIDGE_MCP: ' OFF ' }).mcpOAuth).toBe(false);
  });
  it('BRIDGE_MCP accepts on, off and empty', () => {
    for (const v of ['on', 'ON', 'off', '', undefined]) expect(() => resolveBridgeConfig([], { BRIDGE_MCP: v })).not.toThrow();
  });
  it.each(['None', 'NONE', 'off', 'false', '0', 'disabled', ' null '])('BRIDGE_ROUTINES_DIR=%s would be read as a path and throws, SPP or not', (v) => {
    expect(() => resolveBridgeConfig([], { BRIDGE_ROUTINES_DIR: v })).toThrow(/use exactly "none"/);
  });
  it('BRIDGE_ROUTINES_DIR accepts none and a real path', () => {
    expect(resolveBridgeConfig([], { BRIDGE_ROUTINES_DIR: 'none' }).routinesDir).toBeNull();
    expect(resolveBridgeConfig([], { BRIDGE_ROUTINES_DIR: '/data/routines' }).routinesDir).toBe('/data/routines');
  });
});

interface Received { header: Buffer; payload: Buffer; port: number }

/** A UDP server standing in for ACE; `reply` decides what goes back. */
async function gameServer(reply: (d: Buffer) => Buffer | null): Promise<{ port: number; got: Received[] }> {
  const got: Received[] = [];
  const sock = dgram.createSocket('udp4');
  sock.on('message', (d, rinfo) => {
    got.push({ header: d.subarray(0, SPP_HEADER_SIZE), payload: d.subarray(SPP_HEADER_SIZE), port: rinfo.port });
    const out = reply(d);
    if (out) sock.send(out, rinfo.port, rinfo.address);
  });
  await new Promise<void>((r) => sock.bind(0, '127.0.0.1', () => r()));
  cleanups.push(() => sock.close());
  return { port: (sock.address() as AddressInfo).port, got };
}

async function bridgeTo(port: number, env: Record<string, string>): Promise<string> {
  const config = resolveBridgeConfig(['0', '127.0.0.1', String(port)], {
    BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none',
    ...RELAY, ...env,
  });
  config.wsPort = 0;
  const bridge = createBridgeServer(config, { log: () => {} });
  const bound = await bridge.listen();
  cleanups.push(() => bridge.shutdown());
  return `ws://127.0.0.1:${bound}`;
}

function open(url: string, realIp: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { 'x-real-ip': realIp } });
    ws.once('open', () => { cleanups.push(() => ws.close()); resolve(ws); });
    ws.once('error', reject);
  });
}

/** Sends a 24-byte packet (fill bytes without the ConnectResponse flag, so it goes to the login port); resolves with what came back through the bridge, or null after 1 s. */
function send(ws: WebSocket, fill: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const t = setTimeout(() => { ws.off('message', on); resolve(null); }, 1000);
    const on = (m: Buffer) => { clearTimeout(t); resolve(Buffer.from(m)); };
    ws.once('message', on);
    ws.send(Buffer.alloc(24, fill));
  });
}

describe('bridge with SPP on', () => {
  it('prepends each player\'s own address, and hands the browser the reply without the header', async () => {
    // A trusting server echoes the header it got (the spec), then its payload.
    const server = await gameServer((d) => Buffer.concat([d.subarray(0, SPP_HEADER_SIZE), Buffer.from('reply:'), d.subarray(SPP_HEADER_SIZE)]));
    const url = await bridgeTo(server.port, { BRIDGE_SPP: '1' });
    const a = await open(url, '203.0.113.7');
    const b = await open(url, '2001:db8::42');

    const ra = await send(a, 0x11);
    const rb = await send(b, 0x22);
    expect(ra?.toString('latin1').startsWith('reply:')).toBe(true);
    expect(ra?.subarray(6)).toEqual(Buffer.alloc(24, 0x11));
    expect(rb?.subarray(6)).toEqual(Buffer.alloc(24, 0x22));

    expect(server.got).toHaveLength(2);
    const [ga, gb] = server.got;
    expect(ga.header.readUInt16BE(0)).toBe(SPP_MAGIC);
    expect(hex(ga.header.subarray(2, 18))).toBe(hex(sppAddressBytes('203.0.113.7')));
    expect(hex(gb.header.subarray(2, 18))).toBe(hex(sppAddressBytes('2001:db8::42')));
    expect(ga.payload).toEqual(Buffer.alloc(24, 0x11));
    // Each player keeps its own UDP source port, as the server keys sessions by it.
    expect(ga.port).not.toBe(gb.port);
  });

  it('drops a reply that lacks the header instead of passing junk to the client', async () => {
    const server = await gameServer((d) => d.subarray(SPP_HEADER_SIZE)); // forgets to echo
    const url = await bridgeTo(server.port, { BRIDGE_SPP: '1' });
    expect(await send(await open(url, '203.0.113.7'), 1)).toBeNull();
  });
});

describe('clientIp keeps upstream behaviour; only guard B is strict', () => {
  it('a loopback x-real-ip is still taken as the client address (no SPP), while guard B refuses it', () => {
    const headers = { 'x-real-ip': '127.0.0.1', 'x-forwarded-for': '9.9.9.9' };
    expect(clientIp('172.18.0.2', headers, 1, 'x-real-ip')).toBe('127.0.0.1');
    expect(trustedClientIpHeader(headers, 'x-real-ip')).toBeNull();
    expect(trustedClientIpHeader({ 'x-real-ip': '203.0.113.7' }, 'x-real-ip')).toBe('203.0.113.7');
  });
});

describe('guard B: with SPP and a trusted proxy, an upgrade without the client-IP header is refused', () => {
  const noHeader = (url: string, headers: Record<string, string> = {}) => new Promise<string>((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.once('open', () => { cleanups.push(() => ws.close()); resolve('open'); });
    ws.once('unexpected-response', (_req, res) => { resolve(`http ${res.statusCode}`); res.resume(); });
    ws.once('error', (e) => resolve(`error ${e.message}`));
  });

  it('answers 400 and never sends a datagram, instead of using the peer address', async () => {
    const server = await gameServer((d) => d);
    const url = await bridgeTo(server.port, { BRIDGE_SPP: '1' });
    expect(await noHeader(url)).toBe('http 400');
    for (const bad of ['not an address', 'dead', '1', '999.1.1.1', '::::', '0.0.0.0', '::', '224.0.0.1', 'ff02::1', '127.0.0.1', '::1', '::ffff:127.0.0.1', '0:0:0:0:0:0:0:1', '::0001', '0000::1', '::0', '::ffff:7f00:1', '::ffff:0:0', '255.255.255.255', '::ffff:255.255.255.255', '::ffff:0.0.0.0', '::ffff:224.0.0.1', 'ff00::', 'FF02::1']) {
      expect(await noHeader(url, { 'x-real-ip': bad }), bad).toBe('http 400');
    }
    expect(await noHeader(url, { 'x-forwarded-for': '203.0.113.7' })).toBe('http 400'); // XFF is no substitute
    expect(server.got).toHaveLength(0);
    // The same bridge still admits a request that carries the header.
    expect(await send(await open(url, '203.0.113.7'), 3)).toEqual(Buffer.alloc(24, 3));
  });

  it('does not fire in pinned mode when only BRIDGE_SPP_SERVERS is set', async () => {
    const server = await gameServer((d) => d);
    const url = await bridgeTo(server.port, { BRIDGE_SPP: '', BRIDGE_SPP_SERVERS: 'dw' });
    expect(await noHeader(url)).toBe('open');
  });

  it('does not apply when SPP is off (an ordinary proxied bridge keeps its fallback)', async () => {
    const server = await gameServer((d) => d);
    const url = await bridgeTo(server.port, {});
    expect(await noHeader(url)).toBe('open');
  });
});

describe('bridge with SPP off (every server today)', () => {
  it('sends and receives the datagrams byte for byte, with no header', async () => {
    const server = await gameServer((d) => d);
    const url = await bridgeTo(server.port, {});
    const r = await send(await open(url, '203.0.113.7'), 0x56);
    expect(r).toEqual(Buffer.alloc(24, 0x56));
    expect(Buffer.concat([server.got[0].header, server.got[0].payload])).toEqual(Buffer.alloc(24, 0x56));
  });
});
