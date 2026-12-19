/**
 * SEC.bridge-own-sites-enforce-ready — every one of our own non-browser callers of the production
 * bridge sends the tool key, so BRIDGE_REQUIRE_ORIGIN=enforce can be switched on without locking
 * us out. The callers share three small readers of one key (WEBAC_TOOL_KEY, else the owner-only file
 * ~/.webac/tool-key): tools/lib/tool-key.mjs (Node: fetch headers; tools/lib/keyed-websocket.ts for
 * sockets), tools/bridge-curl.sh (shell) and tools/player-traffic.py `tool_key()` (Python).
 *
 * Each is run for real against a real bridge (createBridgeServer) that enforces Origins: keyed it
 * gets the route's usual answer, unkeyed it is refused, and the key never reaches a log, stdout or
 * stderr. The key file is only ever read: never created, never changed.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveBridgeConfig, TOOL_KEY_HEADER } from '../services/ws-tcp-bridge/src/bridgeUtil';
import { ServerRegistry } from '../services/ws-tcp-bridge/src/serverList';
import { createBridgeServer, type BridgeServer } from '../services/ws-tcp-bridge/src/server';
import { isOwnBridge, readToolKey, toolKeyFilePath, toolKeyHeaders } from '../tools/lib/tool-key.mjs';
import { bridgeSocketHeaders, installKeyedWebSocket, keyedWebSocketClass } from '../tools/lib/keyed-websocket';

type Line = { level: string; event: string; fields: Record<string, unknown> };

const REPO = path.join(__dirname, '..');
const OURS = 'https://playwebac.com';
/** Made-up keys for these tests only (never a real one). */
const TEST_KEY = 'test-only-key-0123456789-abcdefghij';
const OTHER_KEY = 'test-only-key-9876543210-zyxwvutsrq';
const PROD = 'https://bridge.playwebac.com/servers';

let home = '';
beforeEach(() => { home = mkdtempSync(path.join(tmpdir(), 'acjs-tool-key-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

/** Write a key file under the temp home (the tests' stand-in for the owner's ~/.webac/tool-key). */
function keyFile(content: string, mode = 0o600, dir = '.webac', name = 'tool-key'): string {
  mkdirSync(path.join(home, dir), { recursive: true });
  const file = path.join(home, dir, name);
  writeFileSync(file, content);
  chmodSync(file, mode);
  return file;
}

describe('tools/lib/tool-key.mjs: where the key comes from', () => {
  it('WEBAC_TOOL_KEY first; else the first line of ~/.webac/tool-key; else nothing', () => {
    expect(toolKeyFilePath({ HOME: home })).toBe(path.join(home, '.webac', 'tool-key'));
    expect(toolKeyFilePath({})).toBeNull();
    // Neither: no header, as before the key existed.
    expect(readToolKey({ HOME: home })).toBe('');
    expect(toolKeyHeaders(PROD, { HOME: home })).toEqual({});
    expect(toolKeyHeaders(PROD, {})).toEqual({});
    // The file alone.
    keyFile(`  ${TEST_KEY}  \nnot the key\n`);
    expect(readToolKey({ HOME: home })).toBe(TEST_KEY);
    expect(toolKeyHeaders(PROD, { HOME: home })).toEqual({ [TOOL_KEY_HEADER]: TEST_KEY });
    expect(toolKeyHeaders('wss://bridge.playwebac.com/connect?server=x', { HOME: home })).toEqual({ [TOOL_KEY_HEADER]: TEST_KEY });
    // The environment wins (a cloud session, or a one-off override), and a blank one does not.
    expect(readToolKey({ HOME: home, WEBAC_TOOL_KEY: OTHER_KEY })).toBe(OTHER_KEY);
    expect(readToolKey({ HOME: home, WEBAC_TOOL_KEY: '   ' })).toBe(TEST_KEY);
    // WEBAC_TOOL_KEY_FILE names another file.
    const elsewhere = keyFile(`${OTHER_KEY}\n`, 0o400, 'elsewhere', 'k');
    expect(toolKeyFilePath({ HOME: home, WEBAC_TOOL_KEY_FILE: elsewhere })).toBe(elsewhere);
    expect(readToolKey({ HOME: home, WEBAC_TOOL_KEY_FILE: elsewhere })).toBe(OTHER_KEY);
    expect(readToolKey({ HOME: home, WEBAC_TOOL_KEY_FILE: path.join(home, 'missing') })).toBe('');
    // An empty file is no key.
    keyFile('\n');
    expect(toolKeyHeaders(PROD, { HOME: home })).toEqual({});
  });

  it.skipIf(process.platform === 'win32')('a key file others can read is ignored, with one warning that names the path and never the key', () => {
    const file = keyFile(`${TEST_KEY}\n`, 0o644);
    const warnings: string[] = [];
    const warn = (line: string): void => { warnings.push(line); };
    for (let i = 0; i < 3; i++) expect(toolKeyHeaders(PROD, { HOME: home }, warn)).toEqual({});
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(file);
    expect(warnings[0]).toContain('chmod 600');
    expect(warnings[0]).not.toContain(TEST_KEY);
    for (const mode of [0o640, 0o604, 0o660, 0o666, 0o755]) {
      chmodSync(file, mode);
      expect(readToolKey({ HOME: home }, warn), mode.toString(8)).toBe('');
    }
    for (const mode of [0o600, 0o400, 0o700]) {
      chmodSync(file, mode);
      expect(readToolKey({ HOME: home }, warn), mode.toString(8)).toBe(TEST_KEY);
    }
    // A directory in its place is not a key file either.
    rmSync(file);
    mkdirSync(file, { mode: 0o700 });
    expect(readToolKey({ HOME: home }, warn)).toBe('');
    expect(warnings.join('\n')).not.toContain(TEST_KEY);
  });

  it('the key goes only to our own bridge, and a tool pointed elsewhere never even reads the file', () => {
    keyFile(`${TEST_KEY}\n`, 0o644);
    const warn = vi.fn();
    for (const url of ['wss://bridge.someone-else.example', 'https://bridge.playwebac.com.evil.example/servers', 'https://evil.example/?h=bridge.playwebac.com', 'https://playwebac.com/version.json', 'not a url']) {
      expect(isOwnBridge(url, {}), url).toBe(false);
      expect(toolKeyHeaders(url, { HOME: home, WEBAC_TOOL_KEY: TEST_KEY }, warn), url).toEqual({});
      expect(toolKeyHeaders(url, { HOME: home }, warn), url).toEqual({});
    }
    expect(warn).not.toHaveBeenCalled();
    for (const url of [PROD, 'wss://BRIDGE.playwebac.com', 'ws://localhost:9090', 'http://127.0.0.1:9090/metrics', 'http://[::1]:9090/servers']) expect(isOwnBridge(url, {}), url).toBe(true);
    expect(isOwnBridge('wss://bridge.staging.example', { WEBAC_TOOL_KEY_HOSTS: 'x.example, Bridge.Staging.example' })).toBe(true);
  });

  it('only ever reads: no file or directory is created, the file is not changed, and nothing is printed', () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    try {
      // No key anywhere: nothing appears under the home directory.
      expect(toolKeyHeaders(PROD, { HOME: home })).toEqual({});
      expect(existsSync(path.join(home, '.webac'))).toBe(false);
      const file = keyFile(`${TEST_KEY}\n`);
      const before = statSync(file);
      expect(toolKeyHeaders(PROD, { HOME: home })).toEqual({ [TOOL_KEY_HEADER]: TEST_KEY });
      expect(toolKeyHeaders(PROD, { HOME: home, WEBAC_TOOL_KEY: OTHER_KEY })).toEqual({ [TOOL_KEY_HEADER]: OTHER_KEY });
      const after = statSync(file);
      expect([after.mode, after.size, after.mtimeMs]).toEqual([before.mode, before.size, before.mtimeMs]);
      expect(readFileSync(file, 'utf8')).toBe(`${TEST_KEY}\n`);
      const printed = JSON.stringify([out, err, ...logs].flatMap((s) => s.mock.calls));
      expect(printed).not.toContain(TEST_KEY);
      expect(printed).not.toContain(OTHER_KEY);
      expect(out).not.toHaveBeenCalled();
      expect(err).not.toHaveBeenCalled();
    } finally {
      for (const s of [out, err, ...logs]) s.mockRestore();
    }
  });
});

describe('our non-browser callers against a bridge that enforces Origins', () => {
  let bridge: BridgeServer | null = null;
  const savedWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
  afterEach(async () => {
    (globalThis as { WebSocket?: unknown }).WebSocket = savedWebSocket;
    if (bridge) await bridge.shutdown();
    bridge = null;
  });

  async function start(env: Record<string, string> = {}): Promise<{ port: number; lines: Line[] }> {
    const lines: Line[] = [];
    const config = resolveBridgeConfig([], {
      BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none', BRIDGE_MODE: 'multi', BRIDGE_ALLOW_PRIVATE_TARGETS: '1',
      BRIDGE_CONNECT_RATE_PER_IP: '1000', BRIDGE_ROUTINES_DIR: 'none', BRIDGE_ALLOWED_ORIGINS: OURS,
      BRIDGE_REQUIRE_ORIGIN: 'enforce', BRIDGE_TOOL_KEY: TEST_KEY, ...env,
    });
    config.wsPort = 0;
    const registry = new ServerRegistry({
      url: null, refreshMs: 0, cachePath: null,
      overlay: { servers: [{ id: 'local', name: 'Local Fake', emu: 'ACE', host: 'fake.example', port: 9000, source: 'overlay' }], deny: [] },
    });
    await registry.start();
    bridge = createBridgeServer(config, {
      registry, lookup: async () => ['127.0.0.1'],
      log: (level, event, fields) => { lines.push({ level, event, fields: fields ?? {} }); },
    });
    return { port: await bridge.listen(), lines };
  }

  /** Run a command without blocking the bridge in this process. */
  function run(cmd: string, args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      execFile(cmd, args, { env: { PATH: process.env.PATH ?? '', ...env }, cwd: REPO, timeout: 20_000 }, (error, stdout, stderr) => {
        resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
      });
    });
  }

  it('Node fetch with toolKeyHeaders (build-site --refresh, measure-bandwidth, probe-world-access): 200 keyed from the environment or the file, 403 without', async () => {
    const { port, lines } = await start();
    const base = `http://127.0.0.1:${port}`;
    const get = async (p: string, env: Record<string, string>): Promise<number> => (await fetch(`${base}${p}`, { headers: toolKeyHeaders(base, env) })).status;
    expect(await get('/servers', { HOME: home })).toBe(403);
    expect(await get('/servers', { HOME: home, WEBAC_TOOL_KEY: TEST_KEY })).toBe(200);
    expect(await get('/metrics?format=json', { HOME: home, WEBAC_TOOL_KEY: TEST_KEY })).toBe(200);
    keyFile(`${TEST_KEY}\n`);
    expect(await get('/servers', { HOME: home })).toBe(200);
    // A stale key (the bridge's was rotated) is refused, named as the tool key's doing.
    expect(await get('/servers', { HOME: home, WEBAC_TOOL_KEY: OTHER_KEY })).toBe(403);
    expect(lines.filter((l) => l.event === 'connect_rejected').map((l) => l.fields.rule)).toEqual(['none', 'tool_key']);
    // /healthz needs neither.
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect(JSON.stringify(lines)).not.toContain(TEST_KEY);
    expect(JSON.stringify(lines)).not.toContain(OTHER_KEY);
  });

  /** Open one socket of class `WS`; resolves 'open' or the refusal's HTTP status. */
  function open(WS: new (url: string) => import('ws').WebSocket, url: string): Promise<'open' | number> {
    return new Promise((resolve) => {
      const ws = new WS(url);
      ws.on('open', () => { ws.close(); resolve('open'); });
      ws.on('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode ?? 0); });
      ws.on('error', () => resolve(-1));
    });
  }

  it('Node-side game sockets (probe-gdl-chargen, probe-login-version, ac1999/probe-connection): the keyed WebSocket opens game and probe sockets, an unkeyed one is refused', async () => {
    const { port, lines } = await start();
    const url = `ws://127.0.0.1:${port}`;
    expect(await open(keyedWebSocketClass(undefined, { HOME: home }), `${url}/connect?server=local`)).toBe(403);
    expect(await open(keyedWebSocketClass(undefined, { HOME: home, WEBAC_TOOL_KEY: TEST_KEY }), `${url}/connect?server=local`)).toBe('open');
    expect(await open(keyedWebSocketClass(undefined, { HOME: home, WEBAC_TOOL_KEY: TEST_KEY }), `${url}/connect`)).toBe('open');
    keyFile(`${TEST_KEY}\n`);
    expect(await open(keyedWebSocketClass(undefined, { HOME: home }), `${url}/`)).toBe('open');
    // A probe that stands in for the deployed page sends its Origin (probe-gdl-chargen --origin): ours passes with no key, another site's does not.
    rmSync(path.join(home, '.webac'), { recursive: true });
    expect(await open(keyedWebSocketClass(OURS, { HOME: home }), `${url}/connect?server=local`)).toBe('open');
    expect(await open(keyedWebSocketClass('https://copy.rehost.example', { HOME: home }), `${url}/connect?server=local`)).toBe(403);
    expect(bridgeSocketHeaders(url, OURS, { HOME: home, WEBAC_TOOL_KEY: TEST_KEY })).toEqual({ Origin: OURS, [TOOL_KEY_HEADER]: TEST_KEY });
    expect(bridgeSocketHeaders('wss://bridge.someone-else.example', undefined, { HOME: home, WEBAC_TOOL_KEY: TEST_KEY })).toEqual({});
    // Four sockets were admitted (two keyed from the environment, one from the file, one with our Origin).
    expect(lines.filter((l) => l.event === 'session_open')).toHaveLength(4);
    expect(JSON.stringify(lines)).not.toContain(TEST_KEY);
  });

  it('installKeyedWebSocket: what the network package\'s `new WebSocket(url)` gets in a Node tool', async () => {
    const { port } = await start();
    installKeyedWebSocket(undefined, { HOME: home, WEBAC_TOOL_KEY: TEST_KEY });
    const Global = (globalThis as unknown as { WebSocket: new (url: string) => import('ws').WebSocket }).WebSocket;
    expect(await open(Global, `ws://127.0.0.1:${port}/connect?server=local`)).toBe('open');
    installKeyedWebSocket(undefined, { HOME: home });
    const Unkeyed = (globalThis as unknown as { WebSocket: new (url: string) => import('ws').WebSocket }).WebSocket;
    expect(await open(Unkeyed, `ws://127.0.0.1:${port}/connect?server=local`)).toBe(403);
  });

  it('tools/bridge-curl.sh (the runbook\'s shell lookups): keyed from the environment or the file, refused without, and silent about the key', async () => {
    const { port, lines } = await start();
    const BRIDGE_HTTP = `http://127.0.0.1:${port}`;
    const sh = (args: string[], env: Record<string, string>) => run('bash', ['tools/bridge-curl.sh', ...args], { HOME: home, BRIDGE_HTTP, ...env });
    const code = ['-o', '/dev/null', '-w', '%{http_code}'];

    const keyed = await sh(['/servers'], { WEBAC_TOOL_KEY: TEST_KEY });
    expect(keyed.code).toBe(0);
    expect(Array.isArray(JSON.parse(keyed.stdout).servers)).toBe(true);
    expect((await sh(['/servers', ...code], {})).stdout).toBe('403');
    expect((await sh(['/healthz', ...code], {})).stdout).toBe('200');
    // The owner's Mac: the file, owner-only.
    const file = keyFile(`${TEST_KEY}\n`);
    expect((await sh(['/servers', ...code], {})).stdout).toBe('200');
    expect((await sh(['/servers', ...code], { WEBAC_TOOL_KEY_FILE: file, HOME: path.join(home, 'nowhere') })).stdout).toBe('200');
    // --no-key: what an outsider's script gets.
    expect((await sh(['--no-key', '/servers', ...code], { WEBAC_TOOL_KEY: TEST_KEY })).stdout).toBe('403');
    // A file others can read is ignored, and says so without the key.
    chmodSync(file, 0o644);
    const loose = await sh(['/servers', ...code], {});
    expect(loose.stdout).toBe('403');
    expect(loose.stderr).toContain('chmod 600');
    expect(loose.stderr).not.toContain(TEST_KEY);
    chmodSync(file, 0o600);
    // Anyone else's host never gets the key (the request is steered back here to see what it carried).
    const other = await sh(['/servers', ...code, '--connect-to', `other.example:${port}:127.0.0.1:${port}`], { BRIDGE_HTTP: `http://other.example:${port}`, WEBAC_TOOL_KEY: TEST_KEY });
    expect(other.stdout).toBe('403');
    // A key with characters no key has is not sent (nothing can break out of curl's config line).
    const odd = await sh(['/servers', ...code], { WEBAC_TOOL_KEY: `${TEST_KEY}"\nurl = "http://127.0.0.1:1/` });
    expect(odd.stdout).toBe('403');
    // No path: usage, no request.
    expect((await sh([], {})).code).toBe(2);
    expect((await sh(['servers'], {})).code).toBe(2);
    // The refusals above were for a missing key, never a wrong one; and nothing printed or logged the key.
    expect(lines.filter((l) => l.event === 'connect_rejected').every((l) => l.fields.rule === 'none')).toBe(true);
    expect(JSON.stringify([keyed.stderr, loose, other, odd, lines])).not.toContain(TEST_KEY);
    expect(readFileSync(file, 'utf8')).toBe(`${TEST_KEY}\n`);
  });

  it('tools/player-traffic.py tool_key(): the same key from the environment or the owner-only file, and it opens /servers', async () => {
    const { port } = await start();
    // Prints only whether the key it found opens the bridge, never the key.
    const script = [
      'import importlib.util, sys, urllib.request, urllib.error',
      'spec = importlib.util.spec_from_file_location("pt", "tools/player-traffic.py")',
      'pt = importlib.util.module_from_spec(spec); spec.loader.exec_module(pt)',
      'key = pt.tool_key()',
      'req = urllib.request.Request(sys.argv[1], headers={"x-webac-tool-key": key} if key else {})',
      'try:',
      '    print(urllib.request.urlopen(req, timeout=10).status)',
      'except urllib.error.HTTPError as e:',
      '    print(e.code)',
    ].join('\n');
    const py = async (env: Record<string, string>): Promise<string> => {
      const r = await run('python3', ['-c', script, `http://127.0.0.1:${port}/servers`], { HOME: home, PYTHONDONTWRITEBYTECODE: '1', ...env });
      expect(`${r.stdout}${r.stderr}`).not.toContain(TEST_KEY);
      return r.stdout.trim();
    };
    expect(await py({})).toBe('403');
    expect(await py({ WEBAC_TOOL_KEY: TEST_KEY })).toBe('200');
    const file = keyFile(`${TEST_KEY}\nsecond line\n`);
    expect(await py({})).toBe('200');
    chmodSync(file, 0o644);
    expect(await py({})).toBe('403');
    chmodSync(file, 0o600);
    expect(await py({ WEBAC_TOOL_KEY_FILE: path.join(home, 'missing') })).toBe('403');
    expect(existsSync(path.join(home, 'missing'))).toBe(false);
  });
});
