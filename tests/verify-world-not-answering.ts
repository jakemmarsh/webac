/**
 * BUG.launcher-online-world-answers-no-login — TreeStats listed FrostfACE online for days while it
 * answered no login, so the launcher sent players into a silent Connecting screen. The bridge now
 * keeps its own answer (worldProbe.ts WorldAnswers) from the sessions players open and the probes
 * it already sends, and the world's /servers row says `notAnswering`.
 *
 * Drives the real modules: WorldAnswers, the era detector, the reachability probe, the directory,
 * loginProbe over UDP, and the bridge server against fake UDP worlds. The launcher's side is in
 * verify-launcher-client.ts.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as dgram from 'dgram';
import type { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import {
  WorldAnswers, WorldReachability, OWN_NETWORK_FRESH_MS, SILENT_EXPIRY_MS, SILENT_MIN_SPAN_MS, SILENT_MISSES, SILENT_PROBE_GAPS_MS,
} from '../services/ws-tcp-bridge/src/worldProbe';
import { EraDetector, DETECTION_TTL_MS } from '../services/ws-tcp-bridge/src/eraDetect';
import { buildProbeLoginRequest, udpProbeLogin, type LoginVerdict } from '../services/ws-tcp-bridge/src/loginProbe';
import { ServerDirectory, TREESTATS_STATUS_URL, buildDirectory } from '../services/ws-tcp-bridge/src/serverDirectory';
import { ServerRegistry, ac1999Overlay, type ServerEntry } from '../services/ws-tcp-bridge/src/serverList';
import { createBridgeServer, type BridgeServer } from '../services/ws-tcp-bridge/src/server';
import { FLAG_CONNECT_REQUEST, resolveBridgeConfig } from '../services/ws-tcp-bridge/src/bridgeUtil';

const MIN = 60_000;
const REFRESH = 5 * MIN;
const srv = (id: string, emu = 'ACE', over: Partial<ServerEntry> = {}): ServerEntry => ({ id, name: id, emu, host: `${id}.example.org`, port: 9000, source: 'list', ...over });

function world(opts: { egressWorlds?: ReadonlySet<string> } = {}) {
  let t = Date.parse('2026-12-29T18:00:00Z');
  const lines: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const answers = new WorldAnswers({ now: () => t, log: (_l, event, fields = {}) => { lines.push({ event, fields }); }, ...opts });
  return {
    answers, lines, now: () => t,
    /** Time passes; another world keeps talking to the bridge unless `alone`. */
    wait(ms: number, alone = false) { t += ms; if (!alone) answers.replied('busy'); },
  };
}

describe('WorldAnswers: when a world counts as not answering', () => {
  it('one silent player plus the probes that follow marks it; any reply clears it at once; both are logged without the player', () => {
    const w = world();
    w.wait(0);
    w.answers.sessionUnanswered('Frost', '203.0.113.7');
    expect(w.answers.silent('frost')).toBe(false);
    expect(w.answers.suspect('frost')).toBe(true);
    w.wait(3 * MIN); w.answers.probeUnanswered('frost');
    expect(w.answers.silent('frost')).toBe(false);
    w.wait(REFRESH); w.answers.probeUnanswered('frost');
    expect(w.answers.silent('FROST')).toBe(true);
    w.wait(MIN); w.answers.replied('frost');
    expect(w.answers.silent('frost')).toBe(false);
    expect(w.answers.suspect('frost')).toBe(false);
    expect(w.lines).toEqual([
      { event: 'world_answering', fields: { server: 'frost', answering: false, misses: 3, players: 1, probed: true, silentMs: 8 * MIN } },
      { event: 'world_answering', fields: { server: 'frost', answering: true, silentMs: 9 * MIN } },
    ]);
    expect(JSON.stringify(w.lines)).not.toContain('203.0.113.7');
  });

  it('a reply to anyone between the misses starts the count again', () => {
    const w = world();
    for (let i = 0; i < 10; i++) {
      w.wait(REFRESH); w.answers.sessionUnanswered('x', `203.0.113.${i}`);
      w.wait(MIN); w.answers.sessionUnanswered('x', `198.51.100.${i}`);
      w.answers.replied('x');
      expect(w.answers.silent('x')).toBe(false);
    }
  });

  it('one player alone never marks a world (a GDL server ignores a login for an account online elsewhere); a second one does', () => {
    const w = world();
    for (let i = 0; i < 8; i++) { w.wait(MIN); w.answers.sessionUnanswered('seedsow', '203.0.113.7'); }
    expect(w.answers.silent('seedsow')).toBe(false);
    w.wait(MIN); w.answers.sessionUnanswered('seedsow', '203.0.113.8');
    expect(w.answers.silent('seedsow')).toBe(true);
  });

  it('a short restart does not mark it, however many players meet it', () => {
    const w = world();
    w.wait(0);
    for (let i = 0; i < 20; i++) { w.answers.sessionUnanswered('x', `203.0.113.${i}`); w.wait((SILENT_MIN_SPAN_MS - 1000) / 20); }
    expect(w.answers.silent('x')).toBe(false);
  });

  it("the bridge's own network failing marks nothing, however long it lasts, and nothing after it comes back", () => {
    const w = world();
    const ids = ['a', 'b', 'c', 'd'];
    for (const id of ids) w.answers.replied(id);
    // Every world goes silent at once: players retry and every probe misses.
    for (let t = 0; t < 40 * MIN; t += 30_000) {
      w.wait(30_000, true);
      for (const id of ids) { w.answers.sessionUnanswered(id, `203.0.113.${t % 5}`); w.answers.probeUnanswered(id); }
    }
    expect(ids.map((id) => w.answers.silent(id))).toEqual([false, false, false, false]);
    w.answers.replied('a');
    expect(ids.map((id) => w.answers.silent(id))).toEqual([false, false, false, false]);
    expect(w.lines).toEqual([]);
    // What can count of an outage's start is shorter than the span a mark needs.
    expect(OWN_NETWORK_FRESH_MS).toBeLessThan(SILENT_MIN_SPAN_MS);
  });

  it('on a per-session egress world an unanswered probe says nothing (another address); two silent players do, and a probe reply clears it', () => {
    const w = world({ egressWorlds: new Set(['jawn']) });
    for (let i = 0; i < 6; i++) { w.wait(REFRESH); w.answers.probeUnanswered('jawn'); }
    w.answers.sessionUnanswered('jawn', '203.0.113.7');
    expect(w.answers.silent('jawn')).toBe(false);
    w.wait(REFRESH); w.answers.sessionUnanswered('jawn', '203.0.113.7');
    w.wait(MIN); w.answers.sessionUnanswered('jawn', '203.0.113.8');
    expect(w.answers.silent('jawn')).toBe(true);
    w.answers.replied('jawn');
    expect(w.answers.silent('jawn')).toBe(false);
  });

  it('with no new miss the finding lapses, so a world nothing may probe is not marked for good', () => {
    const w = world();
    for (let i = 0; i < SILENT_MISSES; i++) { w.wait(3 * MIN); w.answers.sessionUnanswered('gdl', `203.0.113.${i}`); }
    expect(w.answers.silent('gdl')).toBe(true);
    w.wait(SILENT_EXPIRY_MS); expect(w.answers.silent('gdl')).toBe(true);
    w.wait(1); expect(w.answers.silent('gdl')).toBe(false);
    // The next miss starts a new count.
    w.answers.sessionUnanswered('gdl', '203.0.113.9');
    expect(w.answers.silent('gdl')).toBe(false);
  });
});

describe('the era probe feeds it', () => {
  function rig(down: Set<string>, literal: Record<string, string> = {}) {
    const w = world();
    const calls: string[] = [];
    const d = new EraDetector({
      now: w.now, sleep: async () => {}, resolve: async (h) => h.split('.')[0], answers: w.answers,
      probe: async (id, _p, version): Promise<LoginVerdict> => {
        calls.push(`${id}:${version}`);
        if (down.has(id)) return { kind: 'timeout' };
        return version === (literal[id] ?? '1802') ? { kind: 'accepted' } : { kind: 'version-rejected', classicAce: true, reason: 'x' };
      },
    });
    const sweep = async (ids: string[], emu = 'ACE') => { await d.sweep(ids.map((i) => srv(i, emu)), () => true); };
    return { ...w, calls, d, sweep };
  }

  it('a world that answers costs no extra login; one silent session has it asked at the next sweep, once, with the version it takes', async () => {
    const r = rig(new Set(), { inf: 'i104' });
    await r.sweep(['a', 'inf']);
    expect(r.calls).toEqual(['a:1802', 'inf:1802', 'inf:i104']);
    for (let i = 0; i < 5; i++) { r.wait(REFRESH); await r.sweep(['a', 'inf']); }
    expect(r.calls).toHaveLength(3);
    r.answers.sessionUnanswered('inf', '203.0.113.7');
    r.wait(REFRESH); await r.sweep(['a', 'inf']);
    expect(r.calls.slice(3)).toEqual(['inf:i104']);
    // It answered: no longer a suspect, and its era stands.
    r.wait(REFRESH); await r.sweep(['a', 'inf']);
    expect(r.calls).toHaveLength(4);
    expect(r.d.get('inf')).toMatchObject({ kind: 'era', version: 'i104' });
  });

  it('a world that went silent is marked within three sweeps of one player meeting it, then asked at most every 15 min, and cleared by the first answer', async () => {
    const down = new Set<string>();
    const r = rig(down);
    await r.sweep(['frost']);
    r.wait(60 * MIN);
    down.add('frost');
    r.answers.sessionUnanswered('frost', '203.0.113.7');
    let sweeps = 0;
    while (!r.answers.silent('frost') && sweeps < 10) { r.wait(REFRESH); await r.sweep(['frost']); sweeps++; }
    expect(sweeps).toBeLessThanOrEqual(3);
    // A day of it: far fewer logins than one per refresh, and the mark holds between them.
    r.calls.length = 0;
    for (let i = 0; i < 288; i++) { r.wait(REFRESH); await r.sweep(['frost']); expect(r.answers.silent('frost')).toBe(true); }
    expect(r.calls.length).toBeLessThanOrEqual(100);
    down.clear();
    for (let i = 0; i < 3; i++) { r.wait(REFRESH); await r.sweep(['frost']); }
    expect(r.answers.silent('frost')).toBe(false);
    expect(DETECTION_TTL_MS).toBeGreaterThan(SILENT_PROBE_GAPS_MS[2]);
  });

  it('GDL worlds are never asked, suspect or not (an empty password is not known to be safe there)', async () => {
    const r = rig(new Set());
    r.wait(0);
    r.answers.sessionUnanswered('seedsow', '203.0.113.7');
    r.wait(REFRESH); await r.sweep(['seedsow'], 'GDL');
    expect(r.calls).toEqual([]);
  });

  it('a refusal (server full, a boot) is an answer', async () => {
    const w = world();
    const d = new EraDetector({
      now: w.now, sleep: async () => {}, resolve: async (h) => h, answers: w.answers,
      probe: async () => ({ kind: 'other', detail: 'CharacterError 0x15' }),
    });
    w.wait(0);
    w.answers.sessionUnanswered('full', '203.0.113.7');
    await d.sweep([srv('full')], () => true);
    expect(w.answers.suspect('full')).toBe(false);
  });
});

describe('the AC1999 tracker probe feeds it', () => {
  const AC1999 = ac1999Overlay({}).servers[0];
  it('silence marks the world on a shared address, a reply clears it, and an address that does not resolve says nothing', async () => {
    const w = world();
    let up = false;
    let address: string | null = '203.0.113.9';
    const r = new WorldReachability({ probe: async () => up, resolve: async () => address, now: w.now, answers: w.answers });
    for (let i = 0; i < SILENT_MISSES; i++) { w.wait(REFRESH); await r.sweep([AC1999]); }
    expect(w.answers.silent('ac1999')).toBe(true);
    up = true;
    w.wait(REFRESH); await r.sweep([AC1999]);
    expect(w.answers.silent('ac1999')).toBe(false);
    // Silent players outweigh a tracker's reply (it is not a login like theirs); a session's reply does not.
    w.answers.sessionUnanswered('ac1999', '203.0.113.7');
    w.wait(3 * MIN); w.answers.sessionUnanswered('ac1999', '203.0.113.7');
    w.wait(3 * MIN); await r.sweep([AC1999]);
    expect(w.answers.suspect('ac1999')).toBe(true);
    w.answers.sessionUnanswered('ac1999', '203.0.113.8');
    expect(w.answers.silent('ac1999')).toBe(true);
    w.wait(REFRESH); await r.sweep([AC1999]);
    expect(w.answers.silent('ac1999')).toBe(true);
    w.answers.replied('ac1999');
    expect(w.answers.silent('ac1999')).toBe(false);
    address = null;
    for (let i = 0; i < 5; i++) { w.wait(REFRESH); await r.sweep([AC1999]); }
    expect(w.answers.suspect('ac1999')).toBe(false);
  });
});

describe('the /servers row', () => {
  const status = (m: Record<string, boolean>) => new Map(Object.entries(m).map(([k, online]) => [k, { online, lastSeen: null }]));
  it('says notAnswering, below the worlds that answer or are unknown and above the offline ones; other rows carry no field', () => {
    const rows = buildDirectory([srv('down'), srv('frost'), srv('mine'), srv('a')], status({ down: false, frost: true, a: true }),
      new Map([['frost', { count: 90, at: null }], ['a', { count: 1, at: null }]]), { now: 0, silent: (id) => id === 'frost' || id === 'down' });
    expect(rows.map((r) => r.name)).toEqual(['a', 'mine', 'frost', 'down']);
    expect(rows.map((r) => r.notAnswering)).toEqual([undefined, undefined, true, undefined]);
    expect('notAnswering' in rows[0]).toBe(false);
    // Still what TreeStats says otherwise: ENTER stays possible.
    expect(rows[2]).toMatchObject({ online: true, population: 90 });
  });

  it('a world nobody can enter from webAC keeps its own reason', () => {
    const [row] = buildDirectory([srv('x')], new Map(), new Map(), {
      now: 0, silent: () => true, compat: { byId: { x: { compat: 'incompatible', note: 'Blocks webAC', reason: 'R.' } }, byEmu: {} } as never,
    });
    expect(row.compat).toBe('incompatible');
    expect('notAnswering' in row).toBe(false);
  });
});

// ─── Real UDP ─────────────────────────────────────────

const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of closers.splice(0).reverse()) await c(); });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(ok: () => boolean, ms = 3000): Promise<void> {
  for (const end = Date.now() + ms; !ok();) { if (Date.now() > end) throw new Error('timed out'); await sleep(5); }
}

/** An ACE-shaped world: `reply()` null = silent. */
async function fakeWorld(reply: () => Buffer | null): Promise<{ port: number; got: number }> {
  const s = dgram.createSocket('udp4');
  const w = { port: 0, got: 0 };
  s.on('message', (_m, r) => { w.got++; const b = reply(); if (b) s.send(b, r.port, r.address); });
  await new Promise<void>((res) => s.bind(0, '127.0.0.1', () => res()));
  w.port = (s.address() as AddressInfo).port;
  closers.push(() => { s.close(); });
  return w;
}
function connectRequest(): Buffer {
  const b = Buffer.alloc(52);
  b.writeUInt32LE(FLAG_CONNECT_REQUEST, 4);
  b.writeUInt32LE(0x2a, 36);
  return b;
}
function loginPacket(): Buffer { const b = Buffer.alloc(24); b.writeUInt32LE(0x00010000, 4); return b; }

describe('udpProbeLogin', () => {
  it('tells a world that sent something without a verdict from one that sent nothing', async () => {
    const talks = await fakeWorld(connectRequest);
    const silent = await fakeWorld(() => null);
    expect(await udpProbeLogin(150)('127.0.0.1', talks.port, '1802')).toEqual({ kind: 'timeout', replied: true });
    expect(await udpProbeLogin(150)('127.0.0.1', silent.port, '1802')).toEqual({ kind: 'timeout' });
  });
});

describe('a world that answers a tracker but no player (FrostfACE, measured 2026-12-29)', () => {
  it('auth type 1 answered, type 2 ignored: the era probe sends type 2 and the world is marked and stays so', async () => {
    const s = dgram.createSocket('udp4');
    const types: number[] = [];
    let answerPlayers = false;
    s.on('message', (m, r) => {
      // LoginRequest payload: version String16L padded to 4, u32 length, u32 auth type.
      const type = m.readUInt32LE(20 + Math.ceil((2 + m.readUInt16LE(20)) / 4) * 4 + 4);
      types.push(type);
      if (type === 1 || answerPlayers) s.send(connectRequest(), r.port, r.address);
    });
    await new Promise<void>((res) => s.bind(0, '127.0.0.1', () => res()));
    closers.push(() => { s.close(); });
    const port = (s.address() as AddressInfo).port;
    // The fake does answer a tracker's type 1 login.
    const tracker = buildProbeLoginRequest('1802', 'tracker');
    tracker.writeUInt32LE(1, 20 + 8 + 4);
    const c = dgram.createSocket('udp4');
    closers.push(() => { c.close(); });
    const reply = new Promise<Buffer>((res) => c.once('message', (m) => res(m)));
    c.send(tracker, port, '127.0.0.1');
    expect((await reply).equals(connectRequest())).toBe(true);
    expect(types.splice(0)).toEqual([1]);

    const w = world();
    const d = new EraDetector({ now: w.now, sleep: async () => {}, resolve: async (h) => h, answers: w.answers, probe: udpProbeLogin(60) });
    const frost = srv('frost', 'ACE', { host: '127.0.0.1', port });
    for (let i = 0; i < 12; i++) { w.wait(REFRESH); await d.sweep([frost], () => true); expect(w.answers.silent('frost')).toBe(i >= 2); }
    expect(new Set(types)).toEqual(new Set([2]));
    answerPlayers = true;
    for (let i = 0; i < 3; i++) { w.wait(REFRESH); await d.sweep([frost], () => true); }
    expect(w.answers.silent('frost')).toBe(false);
  });
});

describe('the bridge end to end', () => {
  it("players' silent logins mark the world on /servers; its first datagram to anyone clears it; no address reaches the row or the log line", async () => {
    let up = false;
    const frost = await fakeWorld(() => (up ? connectRequest() : null));
    const busy = await fakeWorld(connectRequest);
    const servers = [srv('frost', 'ACE', { host: '127.0.0.1', port: frost.port }), srv('busy', 'ACE', { host: '127.0.0.1', port: busy.port })];
    const registry = new ServerRegistry({ url: null, refreshMs: 0, cachePath: null, overlay: { servers, deny: [] } });
    await registry.start();
    let t = Date.now();
    const lines: Array<Record<string, unknown>> = [];
    const answers = new WorldAnswers({ now: () => t, log: (_l, event, f = {}) => { lines.push({ event, ...f }); } });
    const directory = new ServerDirectory({
      servers: () => registry.all(), refreshMs: 0, countsUrl: null, answers,
      fetchText: async (u) => JSON.stringify(u === TREESTATS_STATUS_URL ? { servers: servers.map((s) => ({ guid: s.id, status: { online: true } })) } : []),
    });
    await directory.refresh();
    const config = resolveBridgeConfig([], { BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none', BRIDGE_MODE: 'multi', BRIDGE_ALLOW_PRIVATE_TARGETS: '1', BRIDGE_TRUST_PROXY: '1' });
    config.wsPort = 0;
    config.trustProxyHops = 1;
    const bridge: BridgeServer = createBridgeServer(config, { registry, directory, log: () => {}, silentLoginMs: 60 });
    closers.push(() => bridge.shutdown());
    const base = `127.0.0.1:${await bridge.listen()}`;
    const login = async (id: string, player: string, sends = 2): Promise<WebSocket> => {
      const ws = new WebSocket(`ws://${base}/connect?server=${id}`, { headers: { 'x-forwarded-for': player } });
      await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
      for (let i = 0; i < sends; i++) ws.send(loginPacket());
      closers.push(() => { ws.terminate(); });
      return ws;
    };
    const row = async (id: string) => ((await (await fetch(`http://${base}/servers`)).json()) as { servers: Array<{ id: string; notAnswering?: boolean }> }).servers.find((s) => s.id === id)!;

    // A page that sent one datagram, and one that left early, prove nothing.
    await login('busy', '203.0.113.1');
    await until(() => busy.got > 0);
    await login('frost', '203.0.113.2', 1);
    (await login('frost', '203.0.113.3')).close();
    await sleep(150);
    expect(answers.suspect('frost')).toBe(false);

    for (const player of ['203.0.113.4', '203.0.113.5', '203.0.113.6']) {
      t += 3 * MIN;
      const heard = busy.got;
      await login('busy', '203.0.113.1');
      await until(() => busy.got >= heard + 2);
      await sleep(20);
      const before = frost.got;
      await login('frost', player);
      await until(() => frost.got >= before + 2);
      await sleep(120);
    }
    expect((await row('frost')).notAnswering).toBe(true);
    expect((await row('busy')).notAnswering).toBeUndefined();
    const body = await (await fetch(`http://${base}/servers`)).text();
    expect(body + JSON.stringify(lines)).not.toContain('203.0.113.');

    up = true;
    await login('frost', '203.0.113.7');
    await until(() => !answers.silent('frost'));
    expect((await row('frost')).notAnswering).toBeUndefined();
    expect(lines.map((l) => [l.event, l.server, l.answering])).toEqual([['world_answering', 'frost', false], ['world_answering', 'frost', true]]);
  });
});
