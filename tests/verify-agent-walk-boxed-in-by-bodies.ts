/**
 * BUG.agent-walk-boxed-in-by-monsters: a walk out of the Tumerok building at 8.9S 73.2E (end of retail, landblock 0xDA74,
 * cell 0xDA740102) said "no way out of here on foot … closed in (about 1 m²)" from open floor. Bodies and other things
 * that come and go must be named and never called walls; a place walls really close in still says so.
 * The room is the real one (cell DAT, its chests and doors); the walk is the whole AgentApi.walkTo.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DAT_PATHS, openDat } from './_harness/dat.ts';
import { DungeonHost } from './_harness/dungeonWalk.ts';
import type { DungeonNav } from './_harness/dungeonNav.ts';
import type { Ac1999Fixture } from './_harness/ac1999Fixtures.ts';
import { FakeHost, HOLTBURG, run } from './_harness/agentFake.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';

const LB = 0xda740000, ROOM = 0xda740102, SPOT = { x: 177.7, y: 64, z: 18 }, GOAL = '8.8S, 73.2E';
const TUMEROK = 0x02001410; // wcid 227's Setup: two spheres of 0.46 m
const fixture = (guid: number, name: string, setupId: number, itemType: number, physicsState: number, x: number, y: number, z: number, w = 1, qz = 0, door = false): Ac1999Fixture =>
  ({ guid, wcid: 0, name, cell: ROOM, x, y, z, quat: { w, x: 0, y: 0, z: qz }, setupId, itemType, physicsState, locked: false, door });
/** landblock_instance of 0xDA74: the front door (open), the side door, the chest upstairs. */
const BUILDING = [
  fixture(0x7da74001, 'Door', 0x020019ff, 0x80, 0xc, 179.66, 65.67, 18, 0, -1, true),
  fixture(0x7da74002, 'Door', 0x020019ff, 0x80, 0x8, 186.22, 57.93, 18, -0.710799, -0.703395, true),
  fixture(0x7da74000, 'Chest', 0x0200007c, 0x200, 0x418, 179.467, 61.4825, 21.04, 0.994245, 0.107132),
];
/** Six bodies shoulder to shoulder round the spot, `r` m off. */
const ring = (name: string, r = 0.98): Ac1999Fixture[] => Array.from({ length: 6 }, (_, i) =>
  fixture(0x80100000 + i, name, TUMEROK, 0x10, 0x408, SPOT.x + r * Math.cos(i * Math.PI / 3), SPOT.y + r * Math.sin(i * Math.PI / 3), 18));

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('boxed in on the open floor of 0xDA740102', () => {
  let nav: DungeonNav;
  let host: DungeonHost | null = null;
  beforeAll(async () => {
    const { buildLandblockWorld } = await import('./_harness/a9b4-world.ts');
    const { dungeonNav } = await import('./_harness/dungeonNav.ts');
    nav = await dungeonNav(LB, { world: (await buildLandblockWorld(0xda, 0x74, { interiors: true, around: 1 }))({ slidingNormal: null }), bodySpeed: 8 });
  }, 200_000);
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
  afterEach(() => { host?.dispose(); host = null; vi.useRealTimers(); });

  const make = (more: Ac1999Fixture[], monsters = false): DungeonHost => {
    host = new DungeonHost(nav, { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) }, LB, { fixtures: [...BUILDING, ...more], creatures: true });
    host.objectReach = (g) => ((host!.object(g)?.itemType ?? 0) & 0x10 ? 0.46 : 0);
    if (monsters) for (const f of more) host.objs.get(f.guid)!.objectDescFlags = 0x10; // Attackable
    return host;
  };
  const go = (h: DungeonHost, each?: () => void, sameApi = false) =>
    h.run(ROOM, SPOT, (api) => api.walkTo(GOAL, { flee: true, avoidMonsters: false }), { maxMs: 200_000, each, sameApi });
  const DEAD_END = /closed in|\(walls|finds walls|no way out|trapped/;

  it('with nobody there it walks out', async () => {
    const h = make([]);
    expect(await go(h), h.traces.join('\n')).toMatchObject({ ok: true });
  }, 60_000);

  it.each([['monsters', true], ['pets or townspeople', false]] as const)('ringed by %s: names them and what helps, never a dead end', async (_n, monsters) => {
    const h = make(ring('Tumerok Gladiator'), monsters);
    const t0 = h.t;
    const r = await go(h);
    expect(r.ok).toBe(false);
    expect(r.message, h.traces.join('\n')).toMatch(/hemmed in, .*Tumerok Gladiator/);
    expect(r.message).toMatch(/wait/);
    expect(r.message).not.toMatch(DEAD_END);
    expect(h.t - t0).toBeLessThan(40_000);
  }, 60_000);

  it.each([['monsters', true], ['pets or townspeople', false]] as const)('ringed by %s that move off after 3 s: the same walk gets out', async (_n, monsters) => {
    const h = make(ring('Tumerok Gladiator'), monsters);
    const t0 = h.t;
    const r = await go(h, () => { if (h.t - t0 > 3000) for (let i = 0; i < 3; i++) h.leave(0x80100000 + i); });
    expect(r, h.traces.join('\n')).toMatchObject({ ok: true });
  }, 60_000);
});

describe('a place walls close in', () => {
  let host: FakeHost, api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    // A 4 m closet round (80, 20).
    host.wall = (x, y) => Math.max(Math.abs(x - 80), Math.abs(y - 20)) > 2 && Math.max(Math.abs(x - 80), Math.abs(y - 20)) < 3;
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  const go = async (): Promise<{ ok: boolean; message: string }> => {
    let r: { ok: boolean; message: string } | null = null;
    host.add({ guid: 0x7abb3009, name: 'Well', itemType: 0x80, cell: HOLTBURG, x: 80, y: 50 });
    void api.walkTo(0x7abb3009).then((x) => { r = x; });
    for (let t = 0; t < 120_000 && !r; t += 100) { run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
    return r!;
  };
  it('still says so', async () => {
    expect((await go()).message).toMatch(/no way out of here on foot.*closed in \(about \d+ m²\)/);
  });
  it('a spot held for a moment (ground still loading, an object going away) is looked at again, and the walk goes', async () => {
    const t0 = Date.now();
    host.wall = (x, y) => Date.now() - t0 < 1500 && Math.hypot(x - 80, y - 20) > 0.1;
    expect(await go()).toMatchObject({ ok: true });
  });
  it('and a dead end of one step is not remembered: the next walk goes', async () => {
    let held = true;
    host.wall = (x, y) => held && Math.hypot(x - 80, y - 20) > 0.1;
    expect((await go()).ok).toBe(false);
    held = false;
    expect(await go()).toMatchObject({ ok: true });
  });
  it('a townsman filling a passage is named, not called walls', async () => {
    // 1.6 m wide, north from (80, 20); he stands 3.5 m up it.
    host.wall = (x, y) => Math.abs(x - 80) > 0.8 || y < 19.2;
    host.add({ guid: 0x7abb3001, name: 'Town Crier', itemType: 0x10, x: 80, y: 23.5 });
    let r: { ok: boolean; message: string } | null = null;
    void api.walkTo('5m north').then((x) => { r = x; });
    for (let t = 0; t < 60_000 && !r; t += 100) { run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
    expect(r!.message).toMatch(/Town Crier #7abb3001 stands in the way/);
    expect(r!.message).not.toMatch(/\(walls/);
  });
  it('and still does with somebody in there with you', async () => {
    host.add({ guid: 0x7abb3001, name: 'Town Crier', itemType: 0x10, x: 81.2, y: 20 });
    expect((await go()).message).toMatch(/no way out of here on foot.*closed in \(about \d+ m²\)/);
  });
});

describe('a target, or a body, on another floor', () => {
  const UPPER = 0xa9b40150, WHO = 0x7abb4001;
  let host: FakeHost, api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    // An upper floor at z 100 (x 60 to 80), the ground 6 m under it and beyond its open edges.
    Object.assign(host.me, { cell: UPPER, x: 70, y: 20, z: 100 });
    host.floors = (x, y) => (x < 50 || x > 110 || y < 0 || y > 40 ? [] : x >= 60 && x <= 80 ? [94, 100] : [94]);
    host.wall = (x) => x > 80.5 || x < 59.5;
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  const walk = async (p: Promise<{ ok: boolean; message: string }>, ms = 60_000): Promise<{ r: { ok: boolean; message: string }; ms: number }> => {
    let r: { ok: boolean; message: string } | null = null, t = 0;
    void p.then((x) => { r = x; });
    for (; t < ms && !r; t += 100) { run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
    return { r: r!, ms: t };
  };

  it.each([
    ['a player', { itemType: 0x10, objectDescFlags: 0x8 }],
    ['a townsman or pet', { itemType: 0x10 }],
    ['a monster', { itemType: 0x10, objectDescFlags: 0x10 }],
    ['an object', { itemType: 0x80 }],
  ])('%s under the floor you stand on: down the drop to it, at every range', async (_n, what) => {
    for (const within of [1, 3, 5]) {
      Object.assign(host.me, { x: 70, y: 20, z: 100 });
      host.add({ guid: WHO, name: 'Below', cell: UPPER, x: 73, y: 20, z: 94, ...what });
      const { r } = await walk(api.walkTo(WHO, { within }));
      expect(r?.message, `within ${within}`).toMatch(/^arrived/);
      expect(host.me.z, `within ${within}`).toBeCloseTo(94, 1);
    }
  });

  it('a body a floor below a dead end is not what stands in the way', async () => {
    host.wall = (x, y) => Math.abs(x - 70) > 0.8 || y < 19.2 || y > 22;
    host.add({ guid: WHO, name: 'Town Crier', itemType: 0x10, cell: UPPER, x: 70, y: 22.8, z: 94 });
    const { r } = await walk(api.walkTo('5m north'));
    expect(r.message).toMatch(/\(walls/);
    expect(r.message).not.toMatch(/Town Crier/);
  });

  it('off a pillar no step leads off: the drop at once, with no second look first', async () => {
    host.wall = () => false;
    host.floors = (x, y) => (x < 50 || x > 110 || y < 0 || y > 40 ? [] : Math.hypot(x - 70, y - 20) < 0.45 ? [94, 97] : [94]);
    host.me.z = 97;
    host.add({ guid: WHO, name: 'Well', itemType: 0x80, cell: UPPER, x: 78, y: 20, z: 94 });
    const again = vi.spyOn(api as unknown as { trace(m: string): void }, 'trace');
    const { r } = await walk(api.walkTo(WHO));
    expect(r.message).toMatch(/^arrived/);
    expect(again.mock.calls.filter(([m]) => /looking again/.test(m))).toEqual([]);
  });
});
