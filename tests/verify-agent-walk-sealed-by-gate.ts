/**
 * BUG.agent-walk-sealed-by-gate: a walk that ends with no way found names the shut door no hand opens that its searches
 * came up to, whichever side of you it is on. Fort Tethana (0x2581, end of retail) is a ring of wall with one gate, door
 * 0x72581042 (wcid 2179 "doorprisonactivated", ItemUseable No), opened by its Sentry (wcid 24493) or a Lever (wcid 2609):
 * walks from inside to 0x24810102, west, wandered for over a minute and never named the gate, in the east wall (2026-12-24).
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DAT_PATHS, openDat } from './_harness/dat.ts';
import { DungeonHost } from './_harness/dungeonWalk.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { USEABLE_NO } from '../packages/renderer/src/input/UseObject.ts';
import type { AgentResult } from '../packages/renderer/src/agent/types.ts';
import { loadCellGraph, cellStandPoint } from '../packages/renderer/src/agent/cellPath.ts';
import { PathSearch, MAX_FLIGHTS, planPath } from '../packages/renderer/src/agent/navPlanner.ts';
import type { DungeonNav } from './_harness/dungeonNav.ts';

const LB = 0x25810000;
const door = (guid: number, x: number, y: number, z: number, w: number, qz: number, cell = 0) => ({ guid, wcid: 412, locked: false, name: 'Door', cell: cell || cellAt(x, y), x, y, z, quat: { w, x: 0, y: 0, z: qz }, setupId: 0x020019ff, itemType: 0x80, physicsState: 0x8, door: true });
const cellAt = (x: number, y: number): number => (LB | (Math.floor(x / 24) * 8 + Math.floor(y / 24) + 1)) >>> 0;
const GATE = 0x72581042;
const gate = { ...door(GATE, 173.712, 83.9432, 220.005, -0.707107, -0.707107), wcid: 2179, setupId: 0x02000281, physicsState: 0x18 };
const HOUSE_DOORS = [
  door(0x72581001, 102.33, 59.66, 220, 0.707107, -0.707107), door(0x72581002, 110.07, 66.22, 220, -0.005235, -0.999986),
  door(0x72581003, 161.01, 56.56, 220.025, 0.707107, 0.707107, 0x25810143), door(0x72581004, 161.01, 63.435, 220, 0.707107, 0.707107, 0x25810143),
  door(0x72581005, 160.485, 60.01, 220, 0.707107, -0.707107, 0x25810144), door(0x72581008, 156, 49.99, 220, 1, 0),
  door(0x72581009, 156, 71.01, 220, 0, -1), door(0x7258100a, 150.985, 60.01, 223.5, 0.707107, -0.707107),
  door(0x7258100b, 84.01, 60, 220, -0.707107, -0.707107, 0x25810159), door(0x7258100e, 72.98, 60, 220, 0.707107, -0.707107),
  door(0x7258102c, 106.034, 83.7555, 220.01, 0.908189, -0.41856), door(0x7258102d, 112.721, 83.557, 219.995, 0.938153, 0.34622),
  door(0x7258102e, 112.805, 85.5363, 222.995, 0.908189, -0.41856), door(0x7258102f, 109.316, 83.9164, 223, 0.938153, 0.34622),
];

const MAY = /the only way on may be through a closed door/;

describe('a walk that found no way, and the shut doors its searches came up to', () => {
  let host: FakeHost;
  let api: AgentApi;
  let lines: string[];
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    lines = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  /** A closed yard x 70–94, y 12–28 round the player at (80, 20). */
  const yard = (): void => { host.wall = (x, y) => x < 70 || x > 94 || y < 12 || y > 28; };
  const addDoor = (guid: number, x: number, y: number, over: Record<string, unknown> = {}) =>
    host.add({ guid, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, useability: USEABLE_NO, x, y, ...over });
  const go = async (target: string, ms = 200_000): Promise<AgentResult> => {
    return settle(api.walkTo(target), ms);
  };
  const settle = async (p: Promise<AgentResult>, ms = 200_000): Promise<AgentResult> => {
    let r: AgentResult | null = null;
    void p.then((x) => { r = x; });
    for (let t = 0; t < ms && !r; t += 500) { run(api, host, 500); await Promise.resolve(); await Promise.resolve(); }
    return r ?? { ok: false, message: 'the walk had not ended' };
  };
  /** Map coordinates 60 m or so west of the player. */
  const goal = (x: number): void => { host.add({ guid: 0x71000001, name: 'Goal', x, y: 20, itemType: 0x80 }); };

  it('closed in: the gate behind you, with what may open it', async () => {
    yard(); goal(20);
    addDoor(0x72581042, 94.5, 20);
    host.add({ guid: 0x72581044, name: 'Lever', x: 92, y: 24, itemType: 0x80 });
    host.add({ guid: 0x72581043, name: 'Sentry', x: 93, y: 16, itemType: 0x10 });
    const r = await go('Goal');
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/^stuck .* closed in \(about/);
    expect(r.message).toMatch(/the only way on may be through a closed door \d+ m E of you: Door #72581042 won't open by hand .*nearby: Lever #72581044.*only a possibility.*Sentry #72581043/);
    expect(r.message.match(/#72581042/g)).toHaveLength(1);
    expect(host.sent.filter((x) => x.startsWith('use '))).toEqual([]);
  });

  it('two at most, the nearest first, the second in a line', async () => {
    yard(); goal(20);
    addDoor(0x72581042, 94.5, 20); addDoor(0x72581050, 80, 11.5); addDoor(0x72581051, 93, 28.5);
    const { message } = await go('Goal');
    expect(message).toMatch(/may be through a closed door \d+ m S of you: Door #72581050 /);
    expect(message).toMatch(/\n {2}or through Door #72581042, \d+ m E of you: shut too, and it won't open by hand either/);
    expect(message).not.toMatch(/#72581051/);
  });

  it('an offset with no way on that way', async () => {
    yard();
    addDoor(0x72581042, 74, 11.5);
    host.me.x = 71;
    const { message } = await go('15m west');
    expect(message).toMatch(/^stopped .* no way on W from here/);
    expect(message).toMatch(MAY);
  });

  it('an offset walked as far as the way goes', async () => {
    yard();
    addDoor(0x72581042, 94.5, 20);
    const { message } = await go('25m west');
    expect(message).toMatch(/^went \d+ m and stopped .* no way on toward it past there/);
    expect(message).toMatch(MAY);
  });

  it('round in circles', async () => {
    bigYard();
    const r = await go('Goal', 400_000);
    expect(r.message, lines.join('\n')).toMatch(/round in circles/);
    expect(r.message).toMatch(/closed door \d+ m E of you: Door #72581042 /);
  });
  /** A yard 70 m long. Doors of rooms beyond it, opened by hand, keep the walk hoping, as Fort Tethana's houses did. */
  const bigYard = (): void => {
    host.wall = (x, y) => x < 40 || x > 110 || y < 4 || y > 70;
    addDoor(0x72581042, 110.5, 20);
    for (const [i, x, y] of [[0, 60, 74], [1, 36, 40], [2, 36, 10], [3, 100, 74]] as const) addDoor(0x72581060 + i, x, y, { useability: 0x20, cell: 0xa9b40105 });
    goal(-100);
  };

  it.each([[true], [false]])('a search with jumps that ran out of flights (%s) is not told as no way at all, nor the door as the only one', async (out) => {
    yard(); goal(20);
    addDoor(0x72581042, 94.5, 20);
    const z = host.me.z;
    host.floors = (x, y) => [x < 70 || x > 94 || y < 12 || y > 28 ? z + 20 : z];
    const step = PathSearch.prototype.step;
    vi.spyOn(PathSearch.prototype, 'step').mockImplementation(function (this: PathSearch, ...a) {
      const r = step.apply(this, a);
      return out && this.hasJumps && r?.status === 'none' ? { ...r, enclosed: false, outOfFlights: true } : r;
    });
    const { ok, message } = await go('Goal');
    expect(ok).toBe(false);
    if (out) {
      expect(message).toMatch(/search for a jump or drop was cut short, so there may be one/);
      expect(message).toMatch(/a way on may be through a closed door \d+ m E of you: Door #72581042 /);
      expect(message).not.toMatch(/closed in|the only way on|walls all round/);
      // Asked again from the same spot, a search that ran to its end is answered from memory, not stood through again.
      expect(lines.join('\n')).toMatch(/the same search from here found no way .* nothing it sees has changed/);
    } else {
      expect(message).toMatch(MAY);
      expect(message).not.toMatch(/cut short/);
    }
  });

  it('a door found locked is said as that, not as one a lever opens', async () => {
    yard(); goal(20);
    addDoor(0x72581042, 94.5, 20, { useability: 0x20 });
    const use = host.use;
    host.use = (g: number) => { const ok = use(g); api.pushChat('The door is locked!'); return ok; };
    host.me.x = 92;
    await settle(api.use(0x72581042));
    host.me.x = 80;
    const { message } = await go('Goal');
    expect(message).toMatch(/closed door \d+ m E of you: Door #72581042, which the walk couldn't open \(locked\)/);
    expect(message).not.toMatch(/won't open by hand/);
  });

  it.each([
    ['no door', () => {}],
    ['an open one', () => addDoor(0x72581042, 94.5, 20, { physicsState: 0x4 })],
    ['one well outside the ground searched', () => addDoor(0x72581042, 110, 20)],
    ['one a storey up', () => addDoor(0x72581042, 94.5, 20, { z: 100 })],
  ] as const)('not named: %s', async (_n, put) => {
    yard(); goal(20); put();
    const r = await go('Goal');
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/closed in/);
    expect(r.message).not.toMatch(MAY);
    expect(r.message).not.toMatch(/#72581042/);
  });

  it('not named: a walk ended by another order, or one that arrives', async () => {
    yard(); goal(72); addDoor(0x72581042, 94.5, 20);
    const ok = await go('Goal');
    expect(ok.ok).toBe(true);
    expect(ok.message).not.toMatch(/#72581042/);
    host.objs.delete(0x71000001);
    bigYard();
    const p = api.walkTo('Goal');
    run(api, host, 25_000);
    expect(lines.some((l) => /walk search none/.test(l))).toBe(true);
    api.stopMoving();
    run(api, host, 500);
    const stopped = await p;
    expect(stopped.ok).toBe(false);
    expect(stopped.message).not.toMatch(/#72581042/);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('Fort Tethana, whose one gate no hand opens', () => {
  let nav: DungeonNav; let host: DungeonHost | null = null;
  beforeAll(async () => {
    const { buildLandblockWorld } = await import('./_harness/a9b4-world.ts');
    const { dungeonNav } = await import('./_harness/dungeonNav.ts');
    nav = await dungeonNav(LB, { world: (await buildLandblockWorld(0x25, 0x81, { interiors: true, around: 2 }))({ slidingNormal: null }), bodySpeed: 8 });
  }, 200_000);
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
  afterEach(() => { host?.dispose(); host = null; vi.useRealTimers(); });

  const walkOut = async (gateState: number, jumps: boolean, at = { x: 110.8, y: 88.1 }) => {
    const dats = { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) };
    const h = host = new DungeonHost(nav, dats, LB, { fixtures: [{ ...gate, physicsState: gateState }, ...HOUSE_DOORS], serverMoveTo: true });
    h.object(GATE)!.useability = USEABLE_NO;
    if (!jumps) Object.defineProperty(h, 'jumpLaunch', { value: undefined });
    h.add({ guid: 0x72581043, name: 'Fort Tethana Sentry', cell: cellAt(176.171, 78.9351), x: 176.171, y: 78.9351, z: 224.005, itemType: 0x10 });
    h.add({ guid: 0x72581044, name: 'Lever', cell: cellAt(175.031, 79.4203), x: 175.031, y: 79.4203, z: 224.005, itemType: 0x80, useability: 48 });
    const p = cellStandPoint(loadCellGraph(dats.cell, dats.portal, 0x24810000), 0x24810102)!;
    h.add({ guid: 0x71000001, name: 'Goal', cell: 0x24810102, x: p.x, y: p.y, z: p.z, itemType: 0x80 });
    return h.walkTarget(0x25810175, { ...at, z: 220 }, 'Goal', { ownTimeout: true, maxMs: 600_000 });
  };

  it('west from inside, the gate shut: names the gate in the east wall, its Sentry and lever', async () => {
    const r = await walkOut(0x18, false);
    expect(r.ok, host!.traces.join('\n')).toBe(false);
    expect(r.message).toMatch(/the only way on may be through a closed door \d+ m E of you: Door #72581042 won't open by hand .*nearby: Lever #72581044.*Fort Tethana Sentry #72581043/);
    expect(host!.sent).not.toContain(`use ${GATE.toString(16)}`);
  }, 300_000);

  it('the gate standing open: the walk goes out by it, and does not name it', async () => {
    const r = await walkOut(0x1c, false);
    expect(r, host!.traces.join('\n')).toMatchObject({ ok: true });
    expect(r.message).not.toMatch(/#72581042/);
  }, 300_000);

  // Each reading of the clock counts the same, so the walk is the same on a slow and a busy machine. At 0.8 and 0.9 ms the
  // searches with jumps start at the tower's foot and in the yard before it, where they spent their 1500 flights.
  // (BUG.agent-jump-search-flight-budget: before, neither those two nor 0.9 ms from 0.3 m aside got out.)
  // At 0.4, 0.5 and 0.6 ms from 0.6 m south the planned leg up the ramp's end runs along its edge itself: walked from the turn,
  // not cut short of it (a 3.3 m fall).
  it.each([[0.8, 0, 0], [0.9, 0, 0], [0.9, 0.3, 0], [0.9, 0.2, -0.45], [0.4, 0, -0.6], [0.5, 0, -0.6], [0.6, 0, -0.6]])(
    'a character that can jump still gets out over the wall: the walk is not ended early for the shut gate (%f ms a reading, set off %f, %f m aside)', async (ms, dx, dy) => {
      let clock = 0;
      const spy = vi.spyOn(performance, 'now').mockImplementation(() => (clock += ms));
      try {
        const r = await walkOut(0x18, true, { x: 110.8 + dx, y: 88.1 + dy });
        expect(r, host!.traces.join('\n')).toMatchObject({ ok: true });
        expect(r.message).toMatch(/dropped off a ledge/);
        expect(r.message).not.toMatch(/where no drop was planned/); // BUG.agent-walk-cuts-ramp-corner
      } finally { spy.mockRestore(); }
    }, 300_000);

  // No clock at all: the search itself, by its points and flights.
  it.each([[7171.0, 24872.9], [7160.9, 24874.4], [7183.7, 24855.4], [7196.6, 24862.0], [7173.5, 24838.5]])(
    'the next 35 m west from (%f, %f) are found with flights to spare', (x, y) => {
      const goal = { x: 6996.3, y: 24899.9 }, d = Math.hypot(goal.x - x, goal.y - y);
      const mid = { x: x + (goal.x - x) * 35 / d, y: y + (goal.y - y) * 35 / d };
      const dats = { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) };
      const h = host = new DungeonHost(nav, dats, LB, { fixtures: [{ ...gate, physicsState: 0x18 }, ...HOUSE_DOORS], serverMoveTo: true });
      let flights = 0;
      const kit = { ...nav.kit, launch: (power: number, walk: boolean) => { flights++; return nav.kit.launch(power, walk); } };
      const r = planPath(h.navProbe!, { x, y, z: 220 }, mid, { within: 4, spacing: 1, margin: 35, maxNodes: 6000, jumps: { kit, maxDamage: 20 } });
      expect(r.status).toBe('found');
      expect(flights).toBeLessThan(MAX_FLIGHTS - 100);
      if (r.status === 'found') for (const q of r.path) expect(q.jump?.damage ?? 0).toBeLessThanOrEqual(20);
    }, 120_000);

  // The searches run on a clock (performance.now), so how far the body had got at each 2 s look, and with it whether the walk
  // "went round in circles" in the yard before it found its way out, changed from run to run (one in five or so gave up).
  // Here the clock moves the same for each reading: at 0.4 ms the walk is back where it set off after 38 s; at 1.2 ms it
  // also stalls beside the ramp up the wall. (On 15ca2716e both gave up, as did five of eight other paces tried.) At 0.4 ms
  // it cut the ramp's corner and fell 3.2 m to the yard (BUG.agent-walk-cuts-ramp-corner). Since the body climbs at any
  // frame rate (BUG.step-up-needs-long-frame) it gets out at 0.4 ms without coming back first.
  it.each([0.4, 1.2])('…also when it is back where it set off before its searches with jumps had their turn (%f ms a reading)', async (ms) => {
    let clock = 0;
    const spy = vi.spyOn(performance, 'now').mockImplementation(() => (clock += ms));
    try {
      const r = await walkOut(0x18, true);
      const log = host!.traces.join('\n');
      expect(r, log).toMatchObject({ ok: true });
      if (ms === 1.2) expect(log).toMatch(/back at .* no nearer; searching the next 35 m with jumps and drops/);
      expect(r.message).toMatch(/dropped off a ledge/);
      expect(r.message).not.toMatch(/where no drop was planned/);
    } finally { spy.mockRestore(); }
  }, 300_000);

  it('…and one that cannot jump is told of no way, never sent round for the drop', async () => {
    let clock = 0;
    const spy = vi.spyOn(performance, 'now').mockImplementation(() => (clock += 0.4));
    try {
      const r = await walkOut(0x18, false);
      expect(r.ok).toBe(false);
      expect(host!.traces.join('\n')).not.toMatch(/with jumps and drops/);
    } finally { spy.mockRestore(); }
  }, 300_000);
});
