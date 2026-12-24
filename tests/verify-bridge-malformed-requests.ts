/**
 * BUG.bridge-crash-bad-path — a request whose target is not a URL (`GET //`) threw in the bridge's request
 * listener and took the whole process down, with every player on it (prod, 2026-12-24 17:51Z).
 *
 * Drives the real bridge server over raw TCP: vitest reports an exception escaping a listener as an
 * unhandled error, and each case checks the same bridge still answers afterwards.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as net from 'net';
import { WebSocket } from 'ws';
import { resolveBridgeConfig } from '../services/ws-tcp-bridge/src/bridgeUtil';
import { createBridgeServer, type BridgeServer } from '../services/ws-tcp-bridge/src/server';
import { ServerRegistry } from '../services/ws-tcp-bridge/src/serverList';
import { requestUrl } from '../services/ws-tcp-bridge/src/protocol';
import { makeHttpHandler } from '../services/ws-tcp-bridge/src/metrics';
import { RoutineTokens, handleRoutines } from '../services/ws-tcp-bridge/src/routines';
import type { RoutineStore } from '../services/ws-tcp-bridge/src/routineStore';
import http from 'http';

/** Targets Node's HTTP parser passes through and `new URL(target, base)` throws on. */
const BAD_TARGETS = ['//', '///', '//?x=1', '//:80', '//[', '//a:99999/', 'http://', 'http://['];

function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1');
    let out = '';
    s.on('data', (d) => { out += d.toString('latin1'); });
    s.on('close', () => resolve(out));
    s.on('error', reject);
    s.write(text);
  });
}
const get = (port: number, target: string, headers: string[] = []) =>
  raw(port, [`GET ${target} HTTP/1.1`, 'Host: x', 'Connection: close', ...headers, '', ''].join('\r\n'));
const post = (port: number, target: string, body: string) =>
  raw(port, [`POST ${target} HTTP/1.1`, 'Host: x', 'Connection: close', `Content-Length: ${Buffer.byteLength(body)}`, '', body].join('\r\n'));
const status = (r: string) => Number(/^HTTP\/1\.1 (\d+)/.exec(r)?.[1]);

describe('bridge: malformed requests (BUG.bridge-crash-bad-path)', () => {
  let bridge: BridgeServer;
  let port = 0;
  beforeEach(async () => {
    const c = resolveBridgeConfig([], {
      BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none', BRIDGE_MODE: 'multi',
      BRIDGE_MCP: 'on', BRIDGE_PUBLIC_URL: 'http://127.0.0.1:1', BRIDGE_CONNECT_RATE_PER_IP: '100000',
    });
    c.wsPort = 0;
    const registry = new ServerRegistry({ url: null, refreshMs: 0, cachePath: null, overlay: { servers: [], deny: [] } });
    await registry.start();
    bridge = createBridgeServer(c, { registry, log: () => {} });
    port = await bridge.listen();
  });
  afterEach(async () => { await bridge.shutdown(); });
  const alive = async () => expect(status(await get(port, '/healthz'))).toBe(200);

  it('requestUrl reads what new URL reads, and null for the rest', () => {
    for (const t of BAD_TARGETS) expect(requestUrl(t), t).toBeNull();
    expect(requestUrl(undefined)!.pathname).toBe('/');
    expect(requestUrl('/servers?server=a')!.searchParams.get('server')).toBe('a');
  });

  it.each(BAD_TARGETS)('GET %s answers 400 and the bridge lives', async (target) => {
    expect(status(await get(port, target))).toBe(400);
    await alive();
  });

  it.each(BAD_TARGETS)('a WebSocket upgrade to %s answers 400 and the bridge lives', async (target) => {
    const r = await raw(port, [`GET ${target} HTTP/1.1`, 'Host: x', 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13', '', ''].join('\r\n'));
    expect(status(r)).toBe(400);
    await alive();
  });

  it('junk bodies on every open POST route never end the bridge', async () => {
    const junk = ['', 'null', '0', '"x"', '[]', '[null]', '{', '{"outcome":null}', '{"outcome":{}}', '{"kind":[],"message":{}}', '{"jsonrpc":2}'];
    const outcomes = ['resource_beat', 'portal_unasked_move', 'dropped', 'char_list', 'attack_repeat_ended', 'automation_summary'];
    const bodies = [...junk, ...outcomes.flatMap((o) => [null, 5, [], {}].map((v) => JSON.stringify({ outcome: o, era: v, server: v, trace: v, build: v, eid: v, net: v, token: v, pageMs: v })))];
    for (const route of ['/client-errors', '/client-preworld', '/oauth/register', '/oauth/token', '/oauth/revoke', '/oauth/authorize/decision', '/mcp']) {
      for (const b of bodies) {
        const s = status(await post(port, route, b));
        expect(s, `${route} ${b}`).toBeGreaterThanOrEqual(200);
      }
    }
    await alive();
  }, 30_000);

  it('junk text and binary frames on a socket never end the bridge', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
    await new Promise<void>((r, j) => { ws.once('open', () => r()); ws.once('error', j); });
    const bad = ['null', '5', '"x"', '[]', '{}'];
    for (const k of ['adopt', 'relayHello', 'pair', 'unpair', 'claudeAttach', 'agentResult', 'agentResultPart', 'agentState']) {
      for (const v of bad) ws.send(`{"${k}":${v}}`);
      ws.send(`{"${k}":`);
    }
    ws.send('relayTicket');
    ws.send('routines');
    ws.send(Buffer.alloc(3));
    ws.send(Buffer.alloc(64, 0xff));
    await new Promise((r) => setTimeout(r, 100));
    expect(ws.readyState).toBe(WebSocket.OPEN); // the session goes on too
    ws.terminate();
    await alive();
  });

  it('a report route that throws answers 500 to that request alone', async () => {
    const failures: unknown[] = [];
    const h = makeHttpHandler({} as never, (() => ({})) as never, { metricsToken: null, clientErrors: () => { throw new Error('boom'); }, failed: (e: unknown) => failures.push(e) } as never);
    const srv = http.createServer(h);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    expect(status(await post((srv.address() as net.AddressInfo).port, '/client-errors', '{}'))).toBe(500);
    expect(failures).toHaveLength(1);
    srv.close();
  });

  it('a routines save that throws (a full disk) answers 500 to that request alone', async () => {
    const failures: unknown[] = [];
    const tokens = new RoutineTokens();
    const token = tokens.issue(1, 'srv', 'acct');
    const store = { put: () => { throw new Error('ENOSPC'); } } as unknown as RoutineStore;
    const srv = http.createServer((req, res) => handleRoutines(req, res, tokens, store, () => null, (e) => failures.push(e)));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const r = await raw((srv.address() as net.AddressInfo).port, ['PUT /routines HTTP/1.1', 'Host: x', 'Connection: close', `Authorization: Bearer ${token}`, 'Content-Length: 2', '', '{}'].join('\r\n'));
    expect(status(r)).toBe(500);
    expect(failures).toHaveLength(1);
    srv.close();
  });
});
