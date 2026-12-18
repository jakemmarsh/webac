/**
 * OBS.bridge-origin-logging — `session_open` and the client telemetry lines name the page's origin
 * when it is not our own site (2026-12-14: 245 addresses opened only probe sockets and 91 posted
 * telemetry from `local-<ms>` builds, and no bridge line said which page). Our own site's lines
 * stay as they were, and nobody's admission changes.
 *
 * Drives the real bridge (createBridgeServer) over real sockets, plus the field helper itself for
 * the bytes Node's HTTP parser never lets through (control characters).
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as net from 'net';
import { foreignOriginField, isOriginAllowed, LOG_ORIGIN_MAX, resolveBridgeConfig, type BridgeConfig } from '../services/ws-tcp-bridge/src/bridgeUtil';
import { ServerRegistry } from '../services/ws-tcp-bridge/src/serverList';
import { createBridgeServer, type BridgeServer } from '../services/ws-tcp-bridge/src/server';

type Line = { level: string; event: string; fields: Record<string, unknown> };

const OURS = 'https://playwebac.com';
const ALLOWED = [OURS, 'https://next.playwebac.com'];
const PRINTABLE = /^[\x21-\x7e]+$/;

function config(env: Record<string, string> = {}): BridgeConfig {
  const c = resolveBridgeConfig([], {
    BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none', BRIDGE_MODE: 'multi', BRIDGE_ALLOW_PRIVATE_TARGETS: '1',
    BRIDGE_TRUST_PROXY: '1', BRIDGE_CONNECT_RATE_PER_IP: '1000', BRIDGE_ALLOWED_ORIGINS: ALLOWED.join(','), ...env,
  });
  c.wsPort = 0;
  return c;
}

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting');
    await new Promise(r => setTimeout(r, 10));
  }
}

describe('bridge origin logging (OBS.bridge-origin-logging)', () => {
  let bridge: BridgeServer | null = null;
  const raws: net.Socket[] = [];
  afterEach(async () => {
    for (const s of raws.splice(0)) s.destroy();
    if (bridge) await bridge.shutdown();
    bridge = null;
  });

  async function start(env: Record<string, string> = {}): Promise<{ port: number; lines: Line[] }> {
    const lines: Line[] = [];
    const registry = new ServerRegistry({
      url: null, refreshMs: 0, cachePath: null,
      overlay: { servers: [{ id: 'local', name: 'Local Fake', emu: 'ACE', host: 'fake.example', port: 9000, source: 'overlay' }], deny: [] },
    });
    await registry.start();
    bridge = createBridgeServer(config(env), {
      registry, lookup: async () => ['127.0.0.1'],
      log: (level, event, fields) => { lines.push({ level, event, fields: fields ?? {} }); },
    });
    return { port: await bridge.listen(), lines };
  }

  /** A raw request on a TCP socket (latin1, so a header can carry bytes a client library would refuse); resolves with the status line. */
  function raw(port: number, head: string[], body = ''): Promise<string> {
    return new Promise((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1');
      raws.push(s);
      let got = '';
      s.on('data', (d) => { got += d.toString('latin1'); if (got.includes('\r\n')) resolve(got.split('\r\n')[0]); });
      s.on('error', reject);
      s.on('close', () => resolve(got.split('\r\n')[0]));
      s.write(Buffer.from([...head, '', body].join('\r\n'), 'latin1'));
    });
  }

  let ipN = 0;
  /** One WebSocket upgrade; `origin` undefined sends no Origin header. Returns the status line. */
  function upgrade(port: number, path: string, origin?: string): Promise<string> {
    return raw(port, [
      `GET ${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13', `X-Forwarded-For: 198.51.100.${++ipN}`,
      ...(origin === undefined ? [] : [`Origin: ${origin}`]),
    ]);
  }

  const PREWORLD = { outcome: 'page_left', era: 'eor', trace: 'feedc0de12345678', build: 'local-1765700000000', screen: 'launcher', pageMs: 5, screenMs: 5 };
  function post(port: number, path: string, payload: unknown, origin?: string): Promise<string> {
    const body = JSON.stringify(payload);
    return raw(port, [
      `POST ${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`, 'Content-Type: text/plain', `Content-Length: ${Buffer.byteLength(body)}`, 'Connection: close',
      ...(origin === undefined ? [] : [`Origin: ${origin}`]),
    ], body);
  }

  const opens = (lines: Line[]) => lines.filter(l => l.event === 'session_open');

  it('session_open: our own origin adds no field, on a game session and on a probe-only one', async () => {
    const { port, lines } = await start();
    expect(await upgrade(port, '/connect?server=local', OURS)).toContain('101');
    expect(await upgrade(port, '/connect', 'https://NEXT.playwebac.com/')).toContain('101');
    await until(() => opens(lines).length === 2);
    expect(opens(lines).map(l => l.fields.server)).toEqual(['local', null]);
    for (const l of opens(lines)) expect('origin' in l.fields).toBe(false);
  });

  it('session_open: a page that is not ours (a loopback dev build on a bridge that admits them) is named by scheme and host only', async () => {
    const { port, lines } = await start({ BRIDGE_ALLOW_LOOPBACK_ORIGINS: '1' });
    expect(await upgrade(port, '/connect', 'http://localhost:5173')).toContain('101');
    expect(await upgrade(port, '/connect?server=local', 'http://127.0.0.1:4173')).toContain('101');
    await until(() => opens(lines).length === 2);
    expect(opens(lines)[0].fields).toMatchObject({ server: null, origin: 'http://localhost:5173' });
    expect(opens(lines)[1].fields).toMatchObject({ server: 'local', origin: 'http://127.0.0.1:4173' });
  });

  it('session_open: no Origin header reads origin="none" on a probe-only session, and nothing on a game session', async () => {
    const { port, lines } = await start();
    expect(await upgrade(port, '/connect')).toContain('101');
    expect(await upgrade(port, '/connect?server=local')).toContain('101');
    await until(() => opens(lines).length === 2);
    expect(opens(lines)[0].fields).toMatchObject({ server: null, origin: 'none' });
    expect(opens(lines)[1].fields.server).toBe('local');
    expect('origin' in opens(lines)[1].fields).toBe(false);
  });

  it('admission is unchanged: a foreign origin is still refused, with no session_open', async () => {
    const { port, lines } = await start();
    expect(await upgrade(port, '/connect', 'https://evil.example')).toContain('403');
    expect(await upgrade(port, '/connect?server=local', 'https://evil.example')).toContain('403');
    expect(opens(lines)).toHaveLength(0);
    // One line per origin + route a minute (SEC.bridge-origin-all-routes): the second refusal is counted, not logged.
    expect(lines.filter(l => l.event === 'connect_rejected').map(l => l.fields.reason)).toEqual(['origin']);
    expect(bridge!.metrics.rejects.get('origin')).toBe(2);
  });

  it('a bridge with no allowlist (dev, or "*") names no origin at all', async () => {
    const { port, lines } = await start({ BRIDGE_ALLOWED_ORIGINS: '*' });
    expect(await upgrade(port, '/connect', 'https://anything.example')).toContain('101');
    expect(await upgrade(port, '/connect')).toContain('101');
    expect(await post(port, '/client-preworld', PREWORLD, 'https://anything.example')).toContain('204');
    await until(() => opens(lines).length === 2 && lines.some(l => l.event === 'client_preworld'));
    for (const l of lines) expect('origin' in l.fields).toBe(false);
  });

  it('telemetry: own origin adds nothing; a loopback page is named by host only; no Origin reads "none"; a foreign page is refused and named', async () => {
    const { port, lines } = await start({ BRIDGE_ALLOW_LOOPBACK_ORIGINS: '1' });
    const pre = () => lines.filter(l => l.event === 'client_preworld');
    expect(await post(port, '/client-preworld', { ...PREWORLD, pageMs: 1 }, OURS)).toContain('204');
    expect(await post(port, '/client-preworld', { ...PREWORLD, pageMs: 2 }, 'http://LocalHost:8443')).toContain('204');
    expect(await post(port, '/client-preworld', { ...PREWORLD, pageMs: 3 })).toContain('204');
    // SEC.bridge-origin-all-routes: a page the allowlist refuses posts no telemetry; connect_rejected names it.
    expect(await post(port, '/client-preworld', { ...PREWORLD, pageMs: 4 }, 'https://Fork.Example:8443/path?q=1')).toContain('403');
    await until(() => pre().length === 3 && lines.some(l => l.event === 'connect_rejected'));
    const byMs = (ms: number) => pre().find(l => l.fields.pageMs === ms)!.fields;
    expect('origin' in byMs(1)).toBe(false);
    expect(byMs(2).origin).toBe('http://localhost:8443');
    expect(byMs(3).origin).toBe('none');
    expect(pre().some(l => l.fields.pageMs === 4)).toBe(false);
    expect(lines.find(l => l.event === 'connect_rejected')!.fields).toMatchObject({ reason: 'origin', status: 403, origin: 'https://fork.example:8443', url: '/client-preworld' });

    expect(await post(port, '/client-errors', { kind: 'boot', message: 'a' }, OURS)).toContain('204');
    expect(await post(port, '/client-errors', { kind: 'boot', message: 'b' }, 'http://localhost:5173')).toContain('204');
    await until(() => lines.filter(l => l.event === 'client_error').length === 2);
    const errs = lines.filter(l => l.event === 'client_error');
    expect('origin' in errs.find(l => l.fields.message === 'a')!.fields).toBe(false);
    expect(errs.find(l => l.fields.message === 'b')!.fields.origin).toBe('http://localhost:5173');
  });

  it('a hostile Origin header (2,000 chars, quotes, spaces, high bytes) is logged sanitised and truncated', async () => {
    const { port, lines } = await start();
    const hostile = `x" level="error" event="fake\\ \xff\xe9 ${'A'.repeat(2000)}`;
    expect(await post(port, '/client-preworld', PREWORLD, hostile)).toContain('403');
    await until(() => lines.some(l => l.event === 'connect_rejected'));
    expect(lines.some(l => l.event === 'client_preworld')).toBe(false);
    const origin = lines.find(l => l.event === 'connect_rejected')!.fields.origin as string;
    expect(origin).toHaveLength(LOG_ORIGIN_MAX);
    expect(origin).toMatch(PRINTABLE);
    expect(origin).not.toMatch(/["\\]/);
    expect(origin.startsWith('x??level=?error??event=?fake?????A')).toBe(true);
  });

  it('foreignOriginField: control characters, paths, credentials and odd shapes never reach the log', () => {
    const f = (o: string | string[] | undefined, none = true) => foreignOriginField(o, ALLOWED, none);
    expect(f(OURS)).toEqual({});
    expect(f(` ${OURS.toUpperCase()}/ `)).toEqual({});
    expect(f(undefined)).toEqual({ origin: 'none' });
    expect(f('')).toEqual({ origin: 'none' });
    expect(f(undefined, false)).toEqual({});
    expect(f('https://fork.example/some/path?account=bob#frag')).toEqual({ origin: 'https://fork.example' });
    expect(f('https://user:secret@fork.example')).toEqual({ origin: 'https://fork.example' });
    expect(f('null')).toEqual({ origin: 'null' }); // a sandboxed iframe / file: page
    expect(f('chrome-extension://abcdefghijklmnop')).toEqual({ origin: 'chrome-extension://abcdefghijklmnop' });
    expect(f(['https://a.example', 'https://b.example'])).toEqual({ origin: 'https://a.example' });
    // A look-alike of our host is not ours.
    expect(f('https://playwebac.com.evil.example')).toEqual({ origin: 'https://playwebac.com.evil.example' });

    const control = f(`evil\r\n{"event":"session_open"}\x00\x1b[31m\x7f${'é'.repeat(3000)}`).origin!;
    expect(control).toHaveLength(LOG_ORIGIN_MAX);
    expect(control).toMatch(PRINTABLE);
    expect(control.startsWith('evil??{?event?:?session_open?}??[31m?')).toBe(true);
    const longHost = f(`https://${'a'.repeat(2000)}.example/`).origin!;
    expect(longHost).toHaveLength(LOG_ORIGIN_MAX);
    expect(longHost.startsWith('https://aaaa')).toBe(true);
  });

  it('foreignOriginField never decides admission: the origin rule does (a loopback page is not ours beside a named list)', () => {
    expect(isOriginAllowed(undefined, ALLOWED)).toBe(true);
    expect(isOriginAllowed(OURS, ALLOWED)).toBe(true);
    expect(isOriginAllowed('http://localhost:5173', ALLOWED)).toBe(false);
    expect(isOriginAllowed('https://evil.example', ALLOWED)).toBe(false);
  });
});
