/**
 * BUG.egress-cap-own-resume (prod 2026-12-03, an end-of-retail egress world of one session per real
 * address, trace 8c361060fdf2d9fb): a page's socket died (1006 after a 26 s inbound stall), the page
 * resumed at once with the same trace, and the bridge still held the page's own old session (its ws
 * close came 4 s later). The world's per-address cap refused the resume (egress_ip_cap, close 4429),
 * which the client treats as final, and the player lost the session.
 *
 * A connect from the same page (trace), real IP and server now supersedes the page's own old
 * session: closed, every place it held released, before any cap counts. Both directions are pinned:
 * a second tab (another trace), another network (another real IP), another server, a missing or
 * malformed trace and a planned handover's socket supersede nothing and are refused exactly as
 * before. Real modules: the bridge server over real WebSockets, the EgressManager on a real state dir
 * (two managers on one dir stand for a draining bridge and its successor).
 */
import { describe, it, expect, afterAll, afterEach, beforeEach } from 'vitest';
import * as dgram from 'dgram';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebSocket } from 'ws';
import { resolveBridgeConfig, parseEgressServers, type BridgeConfig } from '../services/ws-tcp-bridge/src/bridgeUtil';
import { EgressManager, StaticEgressProvider, SESSION_STALE_MS } from '../services/ws-tcp-bridge/src/egress';
import { createBridgeServer, supersedesHolder, CLOSE_IP_CAP, type BridgeServer } from '../services/ws-tcp-bridge/src/server';
import type { LogFields } from '../services/ws-tcp-bridge/src/log';

const tmpDirs: string[] = [];
function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'acjs-supersede-'));
  tmpDirs.push(d);
  return d;
}
afterAll(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

interface LogLine { event: string; fields: LogFields }
function capture(): { lines: LogLine[]; log: (level: 'debug' | 'info' | 'warn' | 'error', event: string, fields?: LogFields) => void } {
  const lines: LogLine[] = [];
  return { lines, log: (_l, event, fields = {}) => { lines.push({ event, fields }); } };
}

function fakeClock(start = Date.now()): { now: () => number; advance(ms: number): void } {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

async function manager(dir: string, servers: string, slots: string[], clock = fakeClock(), log = capture().log): Promise<EgressManager> {
  const m = new EgressManager({
    config: { worlds: parseEgressServers(servers), provider: 'static', dir, slots, graceMs: 120_000 },
    provider: new StaticEgressProvider(slots), now: clock.now, timers: false, log,
  });
  await m.start();
  return m;
}

const TRACE_A = '8c361060fdf2d9fb';
const TRACE_B = '1f069f0d22aa33bb';

describe('supersedesHolder: only the same page, real IP and server', () => {
  const holder = { ip: '203.0.113.1', server: 'dw', trace: TRACE_A, handoverPending: false, closed: false };
  const newcomer = { ip: '203.0.113.1', server: 'dw', trace: TRACE_A, handover: false };
  it('the same trace, real IP and server: superseded (server ids compare case-blind)', () => {
    expect(supersedesHolder(newcomer, holder)).toBe(true);
    expect(supersedesHolder({ ...newcomer, server: 'DW' }, holder)).toBe(true);
  });
  it('a second tab (another trace), another network, another server: never', () => {
    expect(supersedesHolder({ ...newcomer, trace: TRACE_B }, holder)).toBe(false);
    expect(supersedesHolder({ ...newcomer, ip: '203.0.113.2' }, holder)).toBe(false);
    expect(supersedesHolder({ ...newcomer, server: 'other' }, holder)).toBe(false);
  });
  it('no trace, a malformed one, or none on the holder: never (a missing trace matches nothing)', () => {
    expect(supersedesHolder({ ...newcomer, trace: null }, { ...holder, trace: null })).toBe(false);
    expect(supersedesHolder({ ...newcomer, trace: '' }, { ...holder, trace: '' })).toBe(false);
    expect(supersedesHolder({ ...newcomer, trace: 'abc' }, { ...holder, trace: 'abc' })).toBe(false);
    expect(supersedesHolder({ ...newcomer, trace: 'NOT-A-TRACE!' }, { ...holder, trace: 'NOT-A-TRACE!' })).toBe(false);
    expect(supersedesHolder(newcomer, { ...holder, trace: null })).toBe(false);
  });
  it('a planned handover\'s socket neither supersedes nor, before it adopts its session, is superseded; probes and closed sessions are left alone', () => {
    expect(supersedesHolder({ ...newcomer, handover: true }, holder)).toBe(false);
    expect(supersedesHolder(newcomer, { ...holder, handoverPending: true })).toBe(false);
    expect(supersedesHolder({ ...newcomer, server: null }, { ...holder, server: null })).toBe(false);
    expect(supersedesHolder(newcomer, { ...holder, closed: true })).toBe(false);
  });
});

describe('EgressManager: a page\'s own record on the world never counts against its resume', () => {
  it('another process\'s record (a draining bridge) is superseded: tombstoned at once, its owner closes it within a poll', async () => {
    const dir = tempDir();
    const clock = fakeClock();
    const oldLog = capture();
    const newLog = capture();
    const oldBridge = await manager(dir, 'dw:1', ['10.0.0.1', '10.0.0.2'], clock, oldLog.log);
    const newBridge = await manager(dir, 'dw:1', ['10.0.0.1', '10.0.0.2'], clock, newLog.log);
    const closed: string[] = [];
    oldBridge.onSuperseded((id) => closed.push(id));
    const a = await oldBridge.acquire('dw', '203.0.113.1', null, TRACE_A);
    expect(a.ok).toBe(true);
    // A second tab (another trace) and a trace-less connect are refused as before.
    expect(await newBridge.acquire('dw', '203.0.113.1', null, TRACE_B)).toMatchObject({ ok: false, refusal: 'ip_cap', perAddress: 1 });
    expect(await newBridge.acquire('dw', '203.0.113.1', null, null)).toMatchObject({ ok: false, refusal: 'ip_cap' });
    expect(await newBridge.acquire('dw', '203.0.113.1')).toMatchObject({ ok: false, refusal: 'ip_cap' });
    // The same page from the same network: admitted, the old record no longer counts.
    const b = await newBridge.acquire('dw', '203.0.113.1', null, TRACE_A);
    expect(b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(newBridge.liveSessions().map((r) => r.sessionId)).toEqual([b.lease.sessionId]);
    expect(newLog.lines.find((l) => l.event === 'egress_superseded')?.fields).toMatchObject({ egressSession: a.lease.sessionId, world: 'dw', owner: 'other_process' });
    // The owner collects it: the lease is dropped (its release later is a no-op) and the bridge told.
    expect(oldBridge.collectSuperseded()).toEqual([a.lease.sessionId]);
    expect(closed).toEqual([a.lease.sessionId]);
    expect(oldLog.lines.find((l) => l.event === 'egress_session_end')?.fields).toMatchObject({ egressSession: a.lease.sessionId, reason: 'superseded' });
    a.lease.release();
    expect(oldBridge.collectSuperseded()).toEqual([]);
    expect(newBridge.liveSessions()).toHaveLength(1);
    expect(fs.readdirSync(path.join(dir, 'sessions')).filter((n) => n.endsWith('.superseded'))).toEqual([]);
    // Still one per address for the new page: a second tab now meets the new session's place.
    expect(await oldBridge.acquire('dw', '203.0.113.1', null, TRACE_B)).toMatchObject({ ok: false, refusal: 'ip_cap' });
    await oldBridge.stop(); await newBridge.stop();
  });

  it('the trace never reaches the disk in clear, and an uncollected tombstone (its owner died) is swept after the stale time', async () => {
    const dir = tempDir();
    const clock = fakeClock();
    const dead = await manager(dir, 'dw:1', ['10.0.0.1'], clock);
    const live = await manager(dir, 'dw:1', ['10.0.0.1'], clock);
    expect((await dead.acquire('dw', '203.0.113.1', null, TRACE_A)).ok).toBe(true);
    const files = fs.readdirSync(path.join(dir, 'sessions'));
    expect(files.map((f) => fs.readFileSync(path.join(dir, 'sessions', f), 'utf8')).join('')).not.toContain(TRACE_A);
    expect((await live.acquire('dw', '203.0.113.1', null, TRACE_A)).ok).toBe(true);
    expect(fs.readdirSync(path.join(dir, 'sessions')).filter((n) => n.endsWith('.superseded'))).toHaveLength(1);
    clock.advance(SESSION_STALE_MS + 1);
    live.refresh();
    live.liveSessions();
    expect(fs.readdirSync(path.join(dir, 'sessions')).filter((n) => n.endsWith('.superseded'))).toEqual([]);
    await live.stop();
  });

  it('only the same world and real IP: the same trace on another world or from another network is counted as before', async () => {
    const dir = tempDir();
    const m = await manager(dir, 'dw:1,other:1', ['10.0.0.1']);
    expect((await m.acquire('dw', '203.0.113.1', null, TRACE_A)).ok).toBe(true);
    // Another world: its own count, nothing superseded on dw.
    expect((await m.acquire('other', '203.0.113.1', null, TRACE_A)).ok).toBe(true);
    // Another real IP naming the same trace (a spoof) cannot take dw's session: the one slot is full.
    expect(await m.acquire('dw', '203.0.113.9', null, TRACE_A)).toMatchObject({ ok: false, refusal: 'full' });
    expect(m.liveSessions()).toHaveLength(2);
    await m.stop();
  });

  it('AC1999 (two per address): only the resuming page\'s own session goes; the other tab keeps its place', async () => {
    const dir = tempDir();
    const m = await manager(dir, 'ac1999:2:2:2', ['10.0.0.1', '10.0.0.2']);
    const gone: string[] = [];
    m.onSuperseded((id) => gone.push(id));
    const a = await m.acquire('ac1999', '198.51.100.1', null, TRACE_A);
    const b = await m.acquire('ac1999', '198.51.100.1', null, TRACE_B);
    expect(a.ok && b.ok).toBe(true);
    expect(await m.acquire('ac1999', '198.51.100.1', null, '0011223344556677')).toMatchObject({ ok: false, refusal: 'ip_cap', perAddress: 2 });
    const again = await m.acquire('ac1999', '198.51.100.1', null, TRACE_A);
    expect(again.ok).toBe(true);
    // A lease of this process is dropped and handed to the bridge at once.
    if (a.ok && b.ok) {
      expect(gone).toEqual([a.lease.sessionId]);
      expect(m.liveSessions().map((r) => r.sessionId).sort()).toEqual([b.lease.sessionId, again.ok ? again.lease.sessionId : ''].sort());
    }
    await m.stop();
  });
});

// ─── The bridge end to end ─────────────────────────────

interface FakeServer { port: number; close(): void }
async function fakeServer(): Promise<FakeServer> {
  const sock = dgram.createSocket('udp4');
  await new Promise<void>((r) => sock.bind(0, '127.0.0.1', () => r()));
  return { port: sock.address().port, close: () => { try { sock.close(); } catch { /* */ } } };
}

function bridgeConfig(env: Record<string, string>, port: number): BridgeConfig {
  const c = resolveBridgeConfig(['0', '127.0.0.1', String(port)], {
    BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none', BRIDGE_TRUST_PROXY: '1', BRIDGE_ROUTINES_DIR: 'none', ...env,
  });
  c.wsPort = 0;
  return c;
}

/** Opens as `realIp`; resolves on open, or on a refusal's close (code + reason). */
function openAs(url: string, realIp: string): Promise<{ ws: WebSocket; opened: boolean; closed: Promise<[number, string]> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { 'x-forwarded-for': realIp } });
    let opened = false;
    const closed = new Promise<[number, string]>((r) => ws.once('close', (code, why) => r([code, why.toString()])));
    ws.once('open', () => {
      opened = true;
      // A refusal is accepted only to be closed at once: give it a moment to say so.
      setTimeout(() => resolve({ ws, opened: ws.readyState === WebSocket.OPEN, closed }), 50);
    });
    ws.once('unexpected-response', (_q, res) => reject(new Error(`status ${res.statusCode}`)));
    ws.once('error', (e) => { if (!opened) reject(e); });
  });
}

describe('bridge: a resume is never refused by its own dying session', () => {
  let server: FakeServer;
  let bridge: BridgeServer | null = null;
  let mgr: EgressManager | null = null;
  const sockets: WebSocket[] = [];
  let logs = capture();
  beforeEach(async () => { server = await fakeServer(); logs = capture(); });
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.terminate();
    if (bridge) await bridge.shutdown();
    bridge = null;
    if (mgr) await mgr.stop();
    mgr = null;
    server.close();
  });

  /** `egress`: the egress worlds (the manager the bridge is handed, one slot on 127.0.0.1), or null. */
  async function start(env: Record<string, string>, egress: string | null, dir = tempDir()): Promise<string> {
    const config = bridgeConfig(env, server.port);
    if (egress) mgr = await manager(dir, egress, ['127.0.0.1']);
    bridge = createBridgeServer(config, { log: logs.log, egress: mgr });
    return `ws://127.0.0.1:${await bridge.listen()}/`;
  }
  async function open(url: string, ip: string) {
    const s = await openAs(url, ip);
    sockets.push(s.ws);
    return s;
  }
  const withTrace = (url: string, trace: string) => `${url}?trace=${trace}`;

  it('prod 2026-12-03: one session per address, the same page reconnects while its old socket is still open: admitted, the old one closed', async () => {
    const url = await start({}, 'pinned:1');
    const first = await open(withTrace(url, TRACE_A), '203.0.113.1');
    expect(first.opened).toBe(true);
    // The page's resume (its old socket not yet closed at the bridge).
    const resume = await open(withTrace(url, TRACE_A), '203.0.113.1');
    expect(resume.opened).toBe(true);
    expect((await first.closed)[0]).toBe(1000);
    expect(bridge!.snapshot().sessions).toBe(1);
    expect(bridge!.metrics.rejects.get('egress_ip_cap')).toBeUndefined();
    const sup = logs.lines.find((l) => l.event === 'session_superseded')!;
    expect(sup.fields).toMatchObject({ session: 1, server: 'pinned', trace: TRACE_A, by: 'same_trace' });
    expect(sup.fields.egressSession).toEqual(expect.any(String));
    expect(logs.lines.find((l) => l.event === 'session_close' && l.fields.session === 1)?.fields.reason).toBe('superseded');
    expect(logs.lines.find((l) => l.event === 'session_open' && l.fields.session === 2)?.fields.supersedes).toEqual([1]);
    expect(mgr!.liveSessions()).toHaveLength(1);
  });

  it('a second tab (another trace) is still refused with the server\'s rule, the holders logged; the first session untouched', async () => {
    const url = await start({}, 'pinned:1');
    const first = await open(withTrace(url, TRACE_A), '203.0.113.1');
    const second = await open(withTrace(url, TRACE_B), '203.0.113.1');
    expect(second.opened).toBe(false);
    expect(await second.closed).toEqual([CLOSE_IP_CAP, 'server_ip_cap:1']);
    expect(first.ws.readyState).toBe(WebSocket.OPEN);
    const rej = logs.lines.find((l) => l.event === 'connect_rejected')!;
    expect(rej.fields.reason).toBe('egress_ip_cap');
    expect(rej.fields.holders).toEqual([{ session: 1, sameTrace: false, ageMs: expect.any(Number), browserQuietMs: null }]);
    expect(logs.lines.some((l) => l.event === 'session_superseded')).toBe(false);
  });

  it('no trace: nothing is superseded (a trace-less page is refused as before)', async () => {
    const url = await start({}, 'pinned:1');
    const first = await open(url, '203.0.113.1');
    const second = await open(url, '203.0.113.1');
    expect(second.opened).toBe(false);
    expect((await second.closed)[0]).toBe(CLOSE_IP_CAP);
    expect(first.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('the same trace from another network (a spoof) neither takes the session nor gets past the cap', async () => {
    const url = await start({}, 'pinned:1');
    const first = await open(withTrace(url, TRACE_A), '203.0.113.1');
    const spoof = await open(withTrace(url, TRACE_A), '198.51.100.66');
    // The one slot carries the world's one session: world full for anyone else.
    expect(spoof.opened).toBe(false);
    expect(first.ws.readyState).toBe(WebSocket.OPEN);
    expect(logs.lines.some((l) => l.event === 'session_superseded')).toBe(false);
  });

  it('a planned handover\'s socket from the same page never closes the session it is taking over', async () => {
    const url = await start({}, 'pinned:1');
    const first = await open(withTrace(url, TRACE_A), '203.0.113.1');
    const handover = await open(`${withTrace(url, TRACE_A)}&handover=1`, '203.0.113.1');
    expect(handover.opened).toBe(true);
    expect(first.ws.readyState).toBe(WebSocket.OPEN);
    expect(logs.lines.some((l) => l.event === 'session_superseded')).toBe(false);
  });

  it('the bridge\'s own per-address cap (no egress world): a page\'s resume takes its own place, a further tab is refused', async () => {
    const url = await start({ BRIDGE_MAX_SESSIONS_PER_IP: '2' }, null);
    const a = await open(withTrace(url, TRACE_A), '203.0.113.1');
    const b = await open(withTrace(url, TRACE_B), '203.0.113.1');
    expect(a.opened && b.opened).toBe(true);
    const resumeA = await open(withTrace(url, TRACE_A), '203.0.113.1');
    expect(resumeA.opened).toBe(true);
    expect((await a.closed)[0]).toBe(1000);
    expect(b.ws.readyState).toBe(WebSocket.OPEN);
    const third = await open(withTrace(url, '0011223344556677'), '203.0.113.1');
    expect(third.opened).toBe(false);
    expect((await third.closed)[0]).toBe(CLOSE_IP_CAP);
    expect(logs.lines.find((l) => l.event === 'connect_rejected')?.fields.reason).toBe('ip_cap');
  });

  it('a draining bridge\'s session: the successor supersedes its record and the old bridge closes the session', async () => {
    const dir = tempDir();
    const url = await start({}, 'pinned:1', dir);
    const first = await open(withTrace(url, TRACE_A), '203.0.113.1');
    // The successor bridge (its own process) admits the page's resume on the shared state dir.
    const successor = await manager(dir, 'pinned:1', ['127.0.0.1']);
    expect((await successor.acquire('pinned', '203.0.113.1', null, TRACE_A)).ok).toBe(true);
    // The old bridge's poll finds the tombstone and closes the session it held.
    expect(mgr!.collectSuperseded()).toHaveLength(1);
    expect((await first.closed)[0]).toBe(1000);
    expect(logs.lines.find((l) => l.event === 'session_superseded')?.fields).toMatchObject({ session: 1, by: 'egress_record' });
    expect(successor.liveSessions()).toHaveLength(1);
    await successor.stop();
  });
});
