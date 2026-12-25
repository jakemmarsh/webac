/**
 * Something straight overhead is not beside you (BUG.agent-loot-other-floor-hangs, 2026-12-24). In a castle of stacked
 * floors on the landscape (0xDF61, live ACE), ac_loot of a corpse 0.3 m off across the ground and 6 m up stood for most
 * of a minute: the check for "the server's own straight walk gets there" (AgentApi.ownWalkFirst) measured across the
 * ground only, so the loot sent its Use from under the corpse and waited out the server's 15 s MoveTo, a second Use and
 * the opening's 20 s. Now the walk goes up by the stairs first, for every action that goes by that rule (loot, pick_up,
 * use, use_on, give), and a melee swing counts the height as ACE's sticky reach does; with no way up the answer comes
 * soon and says how far up it is. Pinned the other way: a table, a ledge or a step a metre or two up or down is taken from
 * where you stand, as before. Driven through the real AgentApi on the fake host's world of floors.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { cellStandPoint, loadCellGraph } from '../packages/renderer/src/agent/cellPath.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';
import type { DungeonNav } from './_harness/dungeonNav.ts';

const GROUND = 0xa9b40150, UPPER = 0xa9b40151;
const CORPSE = 0x80010001, RING = 0x80010002, NPC = 0x7a9b4001, KIT = 0x80006002, FOE = 0x80010003;

describe('a target on the floor above', () => {
  let host: FakeHost;
  let api: AgentApi;
  /** Every request to the server that needs you beside the target: what, and how far (all three axes) you stood. */
  let sent: Array<{ what: string; from: number }>;
  const away = (g: number): number => { const o = host.objs.get(g)!; return Math.hypot(o.x - host.me.x, o.y - host.me.y, o.z - host.me.z); };
  const note = (what: string, g: number): boolean => { sent.push({ what, from: away(g) }); return away(g) < 3; };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    api = new AgentApi(host);
    sent = [];
    // A hall at 94 (x 60–100, y 40–100), a storey over part of it at 100 (x 70–90, y 60–80), a stair up its east side
    // (x 90–94, from y 80 at 94 up to y 64 at 100, a landing to y 60).
    host.floors = (x, y) => {
      if (x <= 60 || x >= 100 || y <= 40 || y >= 100) return [];
      if (x >= 90 && x < 94 && y >= 60 && y <= 80) return y < 64 ? [94, 100] : [94 + (6 * (80 - y)) / 16];
      return x >= 70 && x < 90 && y >= 60 && y <= 80 ? [94, 100] : [94];
    };
    host.me.cell = GROUND; host.me.x = 80; host.me.y = 70.3; host.me.z = 94;
    host.routeTo = [{ x: 92, y: 81, z: 94 }, { x: 92, y: 62, z: 100 }];
    host.use = (g: number) => {
      if (note('use', g) && g === CORPSE) host.container = { guid: CORPSE, name: 'Corpse', items: [] } as never;
      return true;
    };
    host.pickUp = (g: number) => {
      if (note('pickup', g)) { host.objs.delete(g); host.inv.push({ guid: g, name: 'Ring', where: 'pack' } as never); }
      return true;
    };
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  async function settle<T>(p: Promise<T>, ms = 120_000): Promise<{ r: T; took: number }> {
    let out: T | undefined, done = false;
    const t0 = host.t;
    void p.then((x) => { out = x; done = true; });
    for (let t = 0; t < ms && !done; t += 100) { run(api, host, 100); for (let i = 0; i < 6; i++) await Promise.resolve(); }
    expect(done, 'still waiting').toBe(true);
    return { r: out as T, took: host.t - t0 };
  }
  const corpse = (z: number, o: Record<string, unknown> = {}) => host.add({ guid: CORPSE, name: 'Corpse of Guard', itemType: 0x200, objectDescFlags: 0x2000, cell: z > 97 ? UPPER : GROUND, x: 80, y: 70, z, ...o });

  it('loot: up the stairs to the corpse, then opened from beside it', async () => {
    corpse(100);
    const { r } = await settle(api.loot(CORPSE, null));
    expect(r.ok, r.message).toBe(true);
    expect(host.me.z).toBeCloseTo(100, 1);
    expect(sent.every((s) => s.from < 3), JSON.stringify(sent)).toBe(true);
  });

  it('loot with no way up: answered soon, with how far up it is, and nothing sent from under it', async () => {
    corpse(100);
    host.floors = (x, y) => (x <= 60 || x >= 100 || y <= 40 || y >= 100 ? [] : x >= 70 && x < 90 && y >= 60 && y <= 80 ? [94, 100] : [94]);
    host.routeTo = null;
    const { r, took } = await settle(api.loot(CORPSE, null));
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/^couldn't reach Corpse of Guard: .*6 m (above|up)/);
    expect(sent).toEqual([]);
    expect(took).toBeLessThan(30_000);
  });

  it('pick_up: up the stairs first', async () => {
    host.add({ guid: RING, name: 'Ring', itemType: 0x8, cell: UPPER, x: 80, y: 70, z: 100 });
    const { r } = await settle(api.pickUp(RING));
    expect(r.ok, r.message).toBe(true);
    expect(sent.map((s) => s.from < 3)).toEqual([true]);
  });

  it('use, use_on and give: up the stairs first; with no way up, nothing is sent from under it', async () => {
    host.add({ guid: NPC, name: 'Castellan', itemType: 0x10, useability: 32, cell: UPPER, x: 80, y: 70, z: 100 });
    host.inv.push({ guid: KIT, name: 'Healing Kit', where: 'pack', itemType: 0x80, useability: 0x220008 } as never);
    host.useWithTarget = (_i: number, t: number) => { note('useOn', t); return true; };
    host.give = (t: number) => { note('give', t); return true; };
    for (const act of [(): Promise<unknown> => api.use(NPC), () => api.useOnReported(KIT, NPC), () => api.give(KIT, NPC, null)]) {
      Object.assign(host.me, { x: 80, y: 70.3, z: 94 });
      sent.length = 0;
      const { r } = await settle(act() as Promise<{ message: string }>);
      expect(sent.length, `${act.toString()} ${r.message}`).toBeGreaterThan(0);
      expect(sent.every((s) => s.from < 3), `${act.toString()} ${JSON.stringify(sent)}`).toBe(true);
      host.routeTo = null;
      const floors = host.floors!;
      host.floors = (x, y) => floors(x, y).filter((z) => z === 94 || z === 100);
      Object.assign(host.me, { x: 80, y: 70.3, z: 94 });
      sent.length = 0;
      const none = await settle(act() as Promise<{ ok: boolean; message: string }>);
      expect(none.r.ok, none.r.message).toBe(false);
      expect(none.r.message).toMatch(/6 m above you/);
      expect(sent, act.toString()).toEqual([]);
      host.floors = floors;
      host.routeTo = [{ x: 92, y: 81, z: 94 }, { x: 92, y: 62, z: 100 }];
    }
  });

  it('attack: 6 m up in an open hall is out of a swing\'s reach: the run-up goes there first', async () => {
    host.me.combatMode = 'melee';
    host.add({ guid: FOE, name: 'Guard', itemType: 0x10, objectDescFlags: 0x10, cell: UPPER, x: 80, y: 70, z: 100 });
    host.lineOfFire = (() => ({ blockedAt: null })) as never;
    expect(api.attack(FOE).message).toMatch(/^running up to Guard/);
    // A step-down's worth is still a swing from here (ACE's cylinder reach: Player_Melee StickyDistance 4 m).
    Object.assign(host.objs.get(FOE)!, { cell: GROUND, x: 82, z: 95.7 });
    expect(api.attack(FOE).message).toMatch(/^attacking Guard/);
  });

  it.each([[95, 'on a table'], [96.2, 'on a ledge 2.2 m up'], [92.5, 'on a step 1.5 m down']])('at %f (%s): taken from where you stand, as before', async (z) => {
    corpse(z as number);
    host.use = (g: number) => { note('use', g); host.container = { guid: CORPSE, name: 'Corpse', items: [] } as never; return true; };
    const at = { ...host.me };
    expect((await settle(api.loot(CORPSE, null))).r.ok).toBe(true);
    host.add({ guid: RING, name: 'Ring', itemType: 0x8, cell: GROUND, x: 80, y: 70, z: z as number });
    host.pickUp = (g: number) => { note('pickup', g); host.objs.delete(g); host.inv.push({ guid: g, name: 'Ring', where: 'pack' } as never); return true; };
    expect((await settle(api.pickUp(RING))).r.ok).toBe(true);
    expect({ x: host.me.x, y: host.me.y, z: host.me.z }).toEqual({ x: at.x, y: at.y, z: at.z });
    expect(sent.map((s) => s.what)).toEqual(['use', 'pickup']);
  });

  it('up a slope: 5 m higher at the top of the stair is left to the server\'s straight walk, which climbs it', async () => {
    Object.assign(host.me, { x: 92, y: 79.5, z: 94 + (6 * 0.5) / 16 });
    corpse(99.25, { cell: GROUND, x: 92, y: 66 });
    host.use = (g: number) => { note('use', g); host.container = { guid: CORPSE, name: 'Corpse', items: [] } as never; return true; };
    expect((await settle(api.loot(CORPSE, null))).r.ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].from).toBeGreaterThan(10);
  });
});

/**
 * The castle itself, on the end-of-retail DATs, walked through its real collision. Its stair (0xDF610100, z 18 to 23) goes
 * on up through the slab 0xDF610105, and the route's point in each opening was the opening's middle, over the stair's
 * landing half way up: a walk that came there under it had gone up nothing, and searched on from below until it gave up.
 * From beside the stair (0xDF610100 at (83.9, 32.8)) the turn onto its foot counted as reached from half a metre off, and
 * the body walked in under the stair's open side, at every try (AgentApi walkTo `passed`). From the keep's room 0xDF610116 to 0xDF610117 over it the way is outdoors: by the west door
 * onto the wall walk and up the stair static 0x0200038B, so the world here has the landblock's statics and terrain.
 */
describe.skipIf(!existsSync(DAT_PATHS.cell) || !existsSync(DAT_PATHS.portal))('the castle at 0xDF61', () => {
  const L = 0xdf610000;
  const navs = new Map<number, DungeonNav>();
  beforeAll(async () => {
    const { dungeonNav } = await import('./_harness/dungeonNav.ts');
    const world = (await (await import('./_harness/a9b4-world.ts')).buildLandblockWorld(0xdf, 0x61, { interiors: true }))({ slidingNormal: null });
    for (const bodySpeed of [4, 8]) navs.set(bodySpeed, await dungeonNav(L, { world, bodySpeed }));
  }, 120_000);
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  // At 60 Hz, and at 120 and 240, where a frame is too short to climb the stair by itself (BUG.step-up-needs-long-frame).
  it.each([60, 120, 240].flatMap((hz) => [4, 8].flatMap((speed) => [[0x100, 0x10c, 23], [0x105, 0x10f, 26.36], [0x106, 0x10c, 23], [0x10d, 0x107, 23], [0x10e, 0x108, 23], [0x116, 0x117, 28]].map((p) => [...p, speed, hz]))))('a corpse over your head (cell %i to %i, z %f, at %i m/s, %i Hz): up the stair to it, then looted', async (a, b, z, speed, hz) => {
    const { DungeonHost } = await import('./_harness/dungeonWalk.ts');
    const dats = { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) };
    const h = new DungeonHost(navs.get(speed)!, dats, L, { frameMs: [1000 / hz] });
    const from = cellStandPoint(loadCellGraph(dats.cell, dats.portal, L), L + a)!;
    const at = { x: from.x + 0.3, y: from.y, z };
    h.add({ guid: CORPSE, name: 'Corpse', itemType: 0x200, objectDescFlags: 0x2000, cell: L + b, ...at });
    const sentFrom: number[] = [];
    h.use = (g: number) => {
      sentFrom.push(Math.hypot(at.x - h.me.x, at.y - h.me.y, at.z - h.me.z));
      if (sentFrom.at(-1)! < 3) h.container = { guid: g, name: 'Corpse', items: [] } as never;
      return true;
    };
    const t0 = h.t;
    const r = await h.run(L + a, from, (x) => x.loot(CORPSE, null));
    expect(r.ok, `${r.message}\n${h.traces.slice(-15).join('\n')}`).toBe(true);
    expect(sentFrom).toHaveLength(1);
    expect(h.t - t0).toBeLessThan(40_000);
  }, 60_000);
});

/** The same turn at the foot of stairs with rails, in dungeon rooms many landblocks share: every leg started on the rail's end. */
describe.skipIf(!existsSync(DAT_PATHS.cell) || !existsSync(DAT_PATHS.portal))('a turn onto a stair\'s foot is taken on the turn, not half a metre off it', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  it.each([[0x01200108, 0x0120011e], [0x5ba20115, 0x5ba20114], [0xda750108, 0xda75010b]])('cell %i up to cell %i', async (a, b) => {
    const { dungeonNav } = await import('./_harness/dungeonNav.ts');
    const { DungeonHost } = await import('./_harness/dungeonWalk.ts');
    const dats = { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) };
    const L = (a & 0xffff0000) >>> 0;
    const h = new DungeonHost(await dungeonNav(L, { statics: true }), dats, L, { rooms: true });
    const g = loadCellGraph(dats.cell, dats.portal, L);
    const r = await h.walkTarget(a, cellStandPoint(g, a)!, `0x${(b >>> 0).toString(16).padStart(8, '0')}`, { maxMs: 45_000, timeoutMs: 30_000 });
    expect(r.ok, `${r.message}\n${h.traces.slice(-15).join('\n')}`).toBe(true);
    expect(h.me.z).toBeGreaterThan(cellStandPoint(g, b)!.z - 0.6);
  }, 120_000);
});

/**
 * Stairs the walk started up by the rail's end or the open side, 0.5 to 1 m up in one step, where the body stood until it
 * gave up (BUG.agent-stair-rail-clamber, 2026-12-24); and floors no body gets up to from the room under them (a flood of the
 * body's own movement over the room finds none), where it searched twice over and pushed at a wall for 24 to 46 s before it said so.
 */
describe.skipIf(!existsSync(DAT_PATHS.cell) || !existsSync(DAT_PATHS.portal))('stairs by their foot, and no stairs at all', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const walk = async (a: number, b: number) => {
    const { dungeonNav } = await import('./_harness/dungeonNav.ts');
    const { DungeonHost } = await import('./_harness/dungeonWalk.ts');
    const dats = { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) };
    const L = (a & 0xffff0000) >>> 0;
    const world = L === 0xd1640000 ? (await (await import('./_harness/a9b4-world.ts')).buildLandblockWorld(0xd1, 0x64, { interiors: true }))({ slidingNormal: null }) : undefined;
    const h = new DungeonHost(await dungeonNav(L, world ? { world } : { statics: true }), dats, L, { rooms: true });
    const g = loadCellGraph(dats.cell, dats.portal, L), t0 = h.t;
    const r = await h.walkTarget(a, cellStandPoint(g, a)!, `0x${(b >>> 0).toString(16).padStart(8, '0')}`, { maxMs: 60_000, timeoutMs: 50_000 });
    return { r, s: (h.t - t0) / 1000, up: h.me.z - cellStandPoint(g, b)!.z, traces: h.traces.slice(-15).join('\n') };
  };

  it.each([[0x01200113, 0x0120012d], [0x0115012b, 0x01150179], [0x02a902b9, 0x02a90333], [0xd1640105, 0xd1640106], [0x02ed0105, 0x02ed0113], [0x7a0301b6, 0x7a0302e6]])('cell %i up to cell %i', async (a, b) => {
    const { r, s, up, traces } = await walk(a, b);
    expect(r.ok, `${r.message}\n${traces}`).toBe(true);
    expect(up).toBeGreaterThan(-0.6);
    expect(s).toBeLessThan(25);
  }, 120_000);

  // The cheapest of them: a jump search over a big room is tens of seconds of probing (0x01AE0193: 48 s).
  it('no way from cell 0x00C10220 up to 0x00C10281: said after one jump search, not pushed at', async () => {
    const { r, s, traces } = await walk(0x00c10220, 0x00c10281);
    expect(r.ok, traces).toBe(false);
    expect(r.message).toMatch(/above you, on another floor, and no way up to that floor was found from here/);
    expect(s, traces).toBeLessThan(5); // the searches cost the fake clock nothing: this is the time spent pushing
    expect(traces).not.toMatch(/walk stall/);
    expect(traces.match(/jumps and drops/g)).toHaveLength(1);
  }, 120_000);
});
