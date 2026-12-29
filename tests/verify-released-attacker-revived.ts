/**
 * BUG.released-object-never-revived — a creature the client let go (ObjectMaint, 25 s out of the cell's sight) that the
 * server still counts as known comes back on the server's next message about it. ServerObjectManager kept the record
 * for that (2026-10-17), but the SmartBox gate (ObjectBlobGate) queued every such message before the handler that
 * re-made the object ran, so it never did: the drudge chased and hit the player with no object on the client.
 *
 * Real bytes through the real ServerMessageHandler, gate, queue and ServerObjectManager, wired as main.ts wires them.
 * Yanshi Tunnels (0x01D0) stab lists from the end-of-retail cell DAT: 0x010A sees 0x0101 / 0x0109 / 0x010B; 0x0144
 * sees 0x0142 / 0x0145 and none of those.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { GameMessageOpcode } from '../packages/network/src/GameMessageOpcode.js';
import type { CreateObjectData } from '../packages/network/src/MessageSerializer.js';
import { ServerMessageHandler } from '../packages/renderer/src/network/ServerMessageHandler.js';
import { createObjectBlobGate, gateObjectHandlers, worldTableDeps } from '../packages/renderer/src/world/ObjectBlobGate.js';
import { PendingPlayScripts } from '../packages/renderer/src/effects/PlayScriptResolve.js';
import { ServerObjectManager, isSequenceNewer } from '../packages/renderer/src/world/ServerObjectManager.js';
import { isCellLoaded } from '../packages/renderer/src/world/ObjectMaint.js';
import { UnheldAttackerReporter, UNHELD_REPEAT_MS, UNHELD_SETTLE_MS, type UnheldAttackerEvent } from '../packages/renderer/src/telemetry/UnheldAttackerReporter.js';
import { OBJECT_REMOVAL_REASONS, sanitizeClientUnheldAttacker } from '../services/ws-tcp-bridge/src/clientWorld.js';
import { resolveBridgeConfig } from '../services/ws-tcp-bridge/src/bridgeUtil.js';
import { createBridgeServer } from '../services/ws-tcp-bridge/src/server.js';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.js';
import { FakeHost } from './_harness/agentFake.js';

const c = (i: number) => (0x01D00000 | i) >>> 0;
const STABS: Record<number, number[]> = {
  [c(0x010A)]: [0x0101, 0x0109, 0x010B], [c(0x0144)]: [0x0142, 0x0145], [c(0x0145)]: [0x0144],
};
const DRUDGE = 0x80001d01;

class Bytes {
  private b: number[] = [];
  u32(v: number): this { this.b.push(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255); return this; }
  u16(v: number): this { this.b.push(v & 255, (v >>> 8) & 255); return this; }
  f32(v: number): this { const a = new Uint8Array(4); new DataView(a.buffer).setFloat32(0, v, true); this.b.push(...a); return this; }
  raw(xs: Iterable<number>): this { this.b.push(...xs); return this; }
  align(): this { while (this.b.length % 4) this.b.push(0); return this; }
  done(): Uint8Array { return new Uint8Array(this.b); }
}

/** main.ts's wiring over a toy scene. */
function client(over: { released?: boolean } = {}) {
  const som = new ServerObjectManager(
    { createSetupMeshWithOverrides: () => new THREE.Group(), loadSetupModel: () => null, posePlacement: () => true } as never,
    { loadPaletteColors: () => null } as never, new THREE.Scene());
  const queue = new PendingPlayScripts();
  let viewer = c(0x010A), now = 0;
  const create = (d: CreateObjectData): void => { som.createObject(d); queue.replayFor(d.guid, now * 1000); };
  const table = worldTableDeps(() => som, create);
  const gate = createObjectBlobGate({
    queue, worldInstance: table.worldInstance, ...(over.released === false ? {} : { released: table.released }),
    knownWithoutWorldRecord: () => false, isNewer: isSequenceNewer, now: () => now * 1000,
  });
  const h = new ServerMessageHandler();
  h.setHandlers(gateObjectHandlers({
    onObjectCreate: create,
    onObjectDelete: (d) => som.deleteObject(d.guid),
    onUpdatePosition: (d) => som.updatePosition(d),
    onMovementEvent: (d) => som.handleMovementEvent(d),
    onSetState: (d) => som.setPhysicsState(d.guid, d.physicsState, d.stateSequence),
  }, gate));
  const send = (opcode: number, w: Bytes) => h.handleMessage({ type: 'direct', opcode, payload: w.done() } as never);
  const maint = (t: number, cell = viewer) => {
    now = t; viewer = cell;
    som.updateObjectMaint((id) => isCellLoaded(id, { viewerCellId: viewer, sealed: true, midRadius: 8, isSeenOutside: () => false, visibleCells: (v) => STABS[v] ?? null }), t, viewer);
  };
  return {
    som, queue, maint,
    /** CreateObject 0xF745 (ACE SerializeCreateObject): a Creature with a Setup and a Position. */
    create: (cell: number, instance = 1, guid = DRUDGE, name = 'Drudge Slave') => {
      const w = new Bytes().u32(guid).raw([0x11, 0, 0, 0]).u32(0x1 | 0x8000).u32(0x408).u32(cell);
      for (const f of [10, -50, 0, 1, 0, 0, 0]) w.f32(f);
      w.u32(0x02000001);
      for (const t of [1, 0, 0, 0, 0, 0, 0, 0, instance]) w.u16(t);
      w.align().u32(0).u16(name.length).raw(new TextEncoder().encode(name)).align().u16(940).u16(0x10).u32(0x10).u32(0x10).align();
      send(GameMessageOpcode.ObjectCreate, w);
    },
    /** UpdatePosition 0xF748, grounded, full quaternion. */
    position: (cell: number, x: number, seq: number, instance = 1, guid = DRUDGE) => {
      const w = new Bytes().u32(guid).u32(0x4).u32(cell);
      for (const f of [x, -50, 0, 1, 0, 0, 0]) w.f32(f);
      send(GameMessageOpcode.UpdatePosition, w.u16(instance).u16(seq).u16(0).u16(0));
    },
    /** MovementEvent 0xF74C: a stance-only InterpretedMotionState (ACE MovementData). */
    motion: (instance = 1) => send(GameMessageOpcode.MovementEvent, new Bytes().u32(DRUDGE).u16(instance).u16(1).u16(1).u16(0).raw([0, 0]).u16(0x3c).u32(0x1).u16(0x3c).align()),
    remove: (instance = 1) => send(GameMessageOpcode.ObjectDelete, new Bytes().u32(DRUDGE).u16(instance).align()),
  };
}

/** The pull: seen in 0x0101, left behind for 0x0144, let go at the next cell change past its 25 s. */
function letGo(over = {}) {
  const k = client(over);
  k.create(c(0x0101));
  k.maint(0);
  expect(k.som.getObject(DRUDGE)?.name).toBe('Drudge Slave');
  k.maint(1, c(0x0144));
  k.maint(40, c(0x0145));
  expect(k.som.getObject(DRUDGE)).toBeUndefined();
  expect(k.som.releasedRecordCount).toBe(1);
  return k;
}

beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('a released creature the server speaks of again', () => {
  it('its next position re-makes it at the server\'s place, and it shows in a room yours sees', () => {
    const k = letGo();
    k.position(c(0x0144), 78, 2);
    k.maint(41);
    const o = k.som.getObject(DRUDGE)!;
    expect(o.objCellId).toBe(c(0x0144));
    expect(o.lostCell).toBeFalsy();
    expect(o.mesh!.visible).toBe(true);
    expect(k.queue.size).toBe(0);
    expect(k.som.revivedCount).toBe(1);
  });

  it('without the gate\'s released step the same bytes are parked and it stays unseen (the bug)', () => {
    const k = letGo({ released: false });
    k.position(c(0x0144), 78, 2);
    k.motion();
    expect(k.som.getObject(DRUDGE)).toBeUndefined();
    expect(k.queue.size).toBe(2);
  });

  it('a swing alone (its MovementEvent) brings it back too; what was parked for it plays', () => {
    const k = letGo();
    const played: string[] = [];
    k.queue.queue(DRUDGE, () => played.push('sound'), 40_000);
    k.motion();
    expect(k.som.getObject(DRUDGE)).toBeDefined();
    expect(played).toEqual(['sound']);
  });
});

describe('no ghosts (the other direction)', () => {
  it('a DeleteObject drops the record and makes nothing; later messages bring nothing back', () => {
    const k = letGo();
    k.remove();
    expect(k.som.releasedRecordCount).toBe(0);
    expect(k.queue.size).toBe(0);
    k.position(c(0x0144), 78, 3);
    expect(k.som.getObject(DRUDGE)).toBeUndefined();
  });

  it('a message of a newer instance waits for its own CreateObject; one of an older makes nothing', () => {
    const k = letGo();
    k.position(c(0x0144), 78, 2, 0); // older
    k.position(c(0x0144), 78, 2, 2); // newer: a re-minted guid
    expect(k.som.getObject(DRUDGE)).toBeUndefined();
    k.create(c(0x0145), 2);
    expect(k.som.getObject(DRUDGE)!.instanceSequence).toBe(2);
    expect(k.som.getObject(DRUDGE)!.objCellId).toBe(c(0x0144));
    expect(k.som.releasedRecordCount).toBe(0);
  });

  it('re-made in a room still out of sight it stays hidden, and is let go again after its 25 s', () => {
    const k = letGo();
    k.position(c(0x0109), 20, 2);
    k.maint(41);
    expect(k.som.getObject(DRUDGE)!.lostCell).toBe(true);
    expect(k.som.getObject(DRUDGE)!.mesh!.visible).toBe(false);
    k.maint(80, c(0x0144));
    expect(k.som.getObject(DRUDGE)).toBeUndefined();
  });

  it('one never spoken of again stays gone; an unknown guid is still parked', () => {
    const k = letGo();
    k.maint(60, c(0x010A));
    expect(k.som.getObject(DRUDGE)).toBeUndefined();
    k.position(c(0x0145), 5, 1, 1, 0x80009999);
    expect(k.som.getObject(0x80009999)).toBeUndefined();
    expect(k.queue.size).toBe(1);
  });

  it('a new object held by a released holder re-makes the holder (deferUntilKnown)', () => {
    const k = letGo();
    const made: number[] = [];
    const t = worldTableDeps(() => k.som, (d) => { made.push(d.guid); k.som.createObject(d); });
    const gate = createObjectBlobGate({ queue: k.queue, ...t, knownWithoutWorldRecord: () => false, isNewer: isSequenceNewer, now: () => 0 });
    expect(gate.deferUntilKnown(DRUDGE, () => {})).toBe(false);
    expect(made).toEqual([DRUDGE]);
    expect(gate.deferUntilKnown(0x80009999, () => {})).toBe(true);
  });
});

describe('the agent\'s "you can\'t see" line', () => {
  it('names a creature the client holds but took out of the world with its cell, not "your client holds none"', () => {
    const host = new FakeHost();
    host.t = 100_000;
    host.me.cell = c(0x0144);
    host.add({ guid: DRUDGE, name: 'Drudge Slave', itemType: 0x10, objectDescFlags: 0x10, cell: c(0x0141), x: 80, y: 26, lost: true, heardAt: 80_000 });
    const api = new AgentApi(host);
    api.pushChat('Drudge Slave nicks your chest for 1 point of piercing damage!', 0x15);
    expect(api.attackersUnplaced()).toEqual([{ name: 'Drudge Slave', count: 1, unseen: { dist: 6, bearing: 0, dz: expect.any(Number) } }]);
    expect(api.observe().nearby.some((o) => o.guid === DRUDGE)).toBe(false);
  });

  it('not one in another landblock', () => {
    const host = new FakeHost();
    host.t = 100_000;
    host.me.cell = c(0x0144);
    host.add({ guid: DRUDGE, name: 'Drudge Slave', itemType: 0x10, objectDescFlags: 0x10, cell: 0x01D10141, x: 80, y: 26, lost: true, heardAt: 80_000 });
    const api = new AgentApi(host);
    api.pushChat('Drudge Slave nicks your chest for 1 point of piercing damage!', 0x15);
    expect(api.attackersUnplaced()).toEqual([{ name: 'Drudge Slave', count: 1 }]);
  });
});

describe('TELEM.attacker-unheld', () => {
  function reporter(k: ReturnType<typeof client>, sincePortalMs: () => number | null = () => null) {
    const events: UnheldAttackerEvent[] = [];
    const r = new UnheldAttackerReporter({
      endpoint: 'http://x/client-preworld', build: 'b1', trace: '0123456789abcdef', era: () => 'eor', server: () => 'jawntide',
      census: (n) => k.som.attackerCensus(n), context: () => ({ cell: c(0x010A), parked: k.queue.size, revived: k.som.revivedCount, sincePortalMs: sincePortalMs() }),
      send: (_u, body) => { events.push(JSON.parse(body) as UnheldAttackerEvent); },
    });
    return { r, events };
  }

  it('nothing while one of the name is live, or as the last one\'s final blow lands', () => {
    vi.useFakeTimers();
    const k = client();
    k.create(c(0x010A));
    k.maint(0);
    const { r, events } = reporter(k);
    expect(r.attacked('Drudge Slave', 'hit')).toBe(false);
    k.remove();
    vi.advanceTimersByTime(UNHELD_SETTLE_MS - 100);
    expect(r.attacked('Drudge Slave', 'hit')).toBe(false);
    vi.advanceTimersByTime(200);
    expect(r.attacked('Drudge Slave', 'hit')).toBe(true);
    expect(events[0]).toMatchObject({ outcome: 'attacker_unheld', cell: '01d0010a', wcid: 940, goneBy: 'server', lost: 0, released: 0, parked: 0 });
    expect(r.attacked('Drudge Slave', 'hit')).toBe(false);
    vi.advanceTimersByTime(UNHELD_REPEAT_MS);
    expect(r.attacked('Drudge Slave', 'hit')).toBe(true);
  });

  it('a blow landing as the player goes through a portal is the one left behind; the next, 2 s on, is reported', () => {
    vi.useFakeTimers();
    const k = letGo();
    vi.advanceTimersByTime(5000);
    let since = 128;
    const { r, events } = reporter(k, () => since);
    expect(r.attacked('Drudge Slave', 'hit')).toBe(false);
    since = UNHELD_SETTLE_MS;
    expect(r.attacked('Drudge Slave', 'hit')).toBe(true);
    expect(events).toHaveLength(1);
  });

  it('says released / maint for one the client let go, and never the name', () => {
    vi.useFakeTimers();
    const k = letGo();
    vi.advanceTimersByTime(5000);
    const { r, events } = reporter(k);
    expect(r.attacked('Drudge Slave', 'hit')).toBe(true);
    expect(events[0]).toMatchObject({ released: 1, goneBy: 'maint', goneMs: 5000 });
    expect(r.attacked('Some Player', 'hit')).toBe(true);
    expect(events[1]).toMatchObject({ wcid: 0, goneMs: null, goneBy: null });
    expect(JSON.stringify(events)).not.toMatch(/Drudge|Some Player/);
  });

  it('a page behind the server gives the last blow that much longer, for a name the server deleted only', () => {
    vi.useFakeTimers();
    let pageLagMs = 5000;
    const make = (k: ReturnType<typeof client>) => new UnheldAttackerReporter({
      endpoint: null, build: 'b1', trace: '0123456789abcdef', era: () => 'eor', server: () => 'coldeve', census: (n) => k.som.attackerCensus(n),
      context: () => ({ cell: 1, parked: 0, revived: 0, sincePortalMs: null, pace: { hidden: false, lastFrameMs: 16, maxFrameMs: 40, pageLagMs } }),
    });
    const k = client();
    k.create(c(0x010A));
    k.maint(0);
    k.remove();
    const r = make(k);
    vi.advanceTimersByTime(6100);
    expect(r.attacked('Drudge Slave', 'hit')).toBe(false);
    pageLagMs = 20;
    expect(r.attacked('Drudge Slave', 'hit')).toBe(true);
    // One the client let go by itself: a blow of its is the finding, lag or not.
    pageLagMs = 5000;
    const own = letGo();
    vi.advanceTimersByTime(UNHELD_SETTLE_MS + 100);
    expect(make(own).attacked('Drudge Slave', 'hit')).toBe(true);
  });

  // OBS.attacker-unheld-ace-released — Coldeve 2026-12-29: two Tumeroks let go, hits still coming, no word of how near they were.
  it('says how near the released one was and how long ago it was let go, and how far behind the page ran', () => {
    vi.useFakeTimers();
    const k = letGo();
    vi.advanceTimersByTime(5000);
    const rec = [...k.som.releasedRecords()][0]!;
    const at = { x: 0x01 * 192 + rec.position!.x, y: rec.position!.z, z: 0xd0 * 192 + rec.position!.y };
    k.som.localPlayerPosition = () => ({ x: at.x + 3, y: at.y, z: at.z + 4 }) as never;
    expect(k.som.attackerCensus('Drudge Slave').nearestReleased).toEqual({ dist: expect.closeTo(5, 5), agoMs: 5000 });
    expect(k.som.attackerCensus('Drudge').nearestReleased).toBeUndefined();
    const events: UnheldAttackerEvent[] = [];
    const r = new UnheldAttackerReporter({
      endpoint: 'http://x/client-preworld', build: 'b1', trace: '0123456789abcdef', era: () => 'eor', server: () => 'coldeve', census: (n) => k.som.attackerCensus(n),
      context: () => ({ cell: 1, parked: 0, revived: 0, sincePortalMs: null, pace: { hidden: false, lastFrameMs: 16, maxFrameMs: 40, pageLagMs: 6186 } }),
      send: (_u, body) => { events.push(JSON.parse(body) as UnheldAttackerEvent); },
    });
    r.attacked('Drudge Slave', 'hit');
    expect(sanitizeClientUnheldAttacker(events[0])).toMatchObject({ released: 1, relM: 5, relMs: 5000, pageLagMs: 6186 });
    r.attacked('Some Player', 'hit');
    expect(sanitizeClientUnheldAttacker(events[1])).toMatchObject({ released: 0, relM: null, relMs: null });
  });

  // MON.attacker-unheld-named — Seedsow 2026-12-25 17:04:44Z: a named attacker the client never held.
  it('names the attacker only when the era\'s own monster table lists it, with near names and same-named things counted', async () => {
    const k = client();
    k.create(c(0x010A));
    k.maint(0);
    const events: UnheldAttackerEvent[] = [];
    const make = (monsterNames: () => Promise<string[]>) => new UnheldAttackerReporter({
      endpoint: 'http://x/client-preworld', build: 'b1', trace: '0123456789abcdef', era: () => 'dm', server: () => 'local',
      census: (n) => k.som.attackerCensus(n), monsterNames, context: () => ({ cell: 1, parked: 0, revived: 0, sincePortalMs: null }),
      send: (_u, body) => { events.push(JSON.parse(body) as UnheldAttackerEvent); },
    });
    const { loadMonsterTable } = await import('../packages/renderer/src/agent/macro/monsterTables.js');
    for (const era of ['eol', 'dm', 'ac1999'] as const) expect((await loadMonsterTable(era)).length).toBeGreaterThan(100);
    const listed = async () => (await loadMonsterTable('dm')).map((r) => r[0]);
    const said = async (r: UnheldAttackerReporter, name: string, by: 'hit' | 'evade') => { const n = events.length; expect(r.attacked(name, by)).toBe(true); await vi.waitFor(() => expect(events).toHaveLength(n + 1)); return events[n]; };
    const r = make(listed);
    const known = (await listed()).find((n) => /^[A-Za-z ]+$/.test(n) && !/drudge/i.test(n))!;
    const hit = await said(r, known, 'hit');
    expect(hit).toMatchObject({ monster: known, by: 'hit', wcid: 0, others: 0, loose: 0 });
    expect(sanitizeClientUnheldAttacker(hit)).toEqual(hit);
    // One creature under two spellings: held as "Drudge Slave".
    expect(await said(r, 'Granite Drudge Slave', 'evade')).toMatchObject({ monster: null, by: 'evade', loose: 1 });
    // A player: counted, never named. A table that will not load: the event goes without.
    const player = await said(r, 'Some Player', 'hit');
    expect(JSON.stringify(player)).not.toMatch(/Some Player/i);
    expect(await said(make(() => Promise.reject(new Error('chunk'))), known, 'hit')).toMatchObject({ monster: null });
    const { by: _b, others: _o, loose: _l, monster: _m, ...old } = hit;
    expect(sanitizeClientUnheldAttacker(old)).not.toHaveProperty('monster');
    expect(sanitizeClientUnheldAttacker({ ...hit, monster: 'x\n1.2.3.4' })).toMatchObject({ monster: null });
  });

  it('the bridge logs it as client_world, field by field', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const k = letGo();
    vi.advanceTimersByTime(5000);
    const { r, events } = reporter(k);
    r.attacked('Drudge Slave', 'hit');
    vi.useRealTimers();
    expect(sanitizeClientUnheldAttacker({ ...events[0], name: 'x', goneBy: 'nope', cell: 'zz' })).toMatchObject({ goneBy: null, cell: null });
    expect(sanitizeClientUnheldAttacker({ ...events[0], name: 'x' })).not.toHaveProperty('name');
    expect(OBJECT_REMOVAL_REASONS).toContain(events[0].goneBy);
    const cfg = resolveBridgeConfig([], { BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none' });
    cfg.wsPort = 0;
    const logs: Array<[string, Record<string, unknown>]> = [];
    const bridge = createBridgeServer(cfg, { log: (_l, event, f) => { logs.push([event, f ?? {}]); } });
    const port = await bridge.listen();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/client-preworld`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(events[0]) });
      expect(res.status).toBe(204);
      expect(logs.find((l) => l[0] === 'client_world')?.[1]).toMatchObject({ outcome: 'attacker_unheld', released: 1, goneBy: 'maint', wcid: 940 });
    } finally { await bridge.shutdown(); }
  });
});
