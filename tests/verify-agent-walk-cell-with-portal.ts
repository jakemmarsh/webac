/**
 * BUG.agent-walk-to-cell-with-portal: walk_to 0xB070010C (a mine room under the Yanshi quarry, end-of-retail cell DAT) went
 * through Yanshi Lower Undermine #7b0703ef, which stands 3 m from the room's middle, on an ACE server (JawnTide, 2026-12-31).
 * The walk slowed to a walk short of the portal and the server never heard: the client sends no MoveToState for the hold-run
 * key alone (retail's SetHoldRun @ 006b3370), so the server's own copy of a PK's body ran on at 15 m/s into the portal, our
 * body still 11 m from it (recorded live). The agent now asks for that message (AgentHost.reportPace), and only the agent.
 * The server's copy and what the client sends: tests/_harness/serverCopy.ts, the real MovementSync.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { cellIdRange, cellStandPoint, floorsAt, type CellGraph } from '../packages/renderer/src/agent/cellPath.ts';
import { clearCellSpot, type AvoidDisk } from '../packages/renderer/src/agent/portalAvoid.ts';
import type { AgentResult } from '../packages/renderer/src/agent/types.ts';
import { MovementSync, type MovementState, type PlayerPosition } from '../packages/renderer/src/network/MovementSync.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';
import type { DungeonNav } from './_harness/dungeonNav.ts';
import { DungeonHost } from './_harness/dungeonWalk.ts';
import { ServerCopy } from './_harness/serverCopy.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const PORTAL_BITS = { itemType: 0x10000, objectDescFlags: 0x40000 };

describe('clearCellSpot: where to stand in a cell with a portal in it', () => {
  // A corridor cell 10 m long and 4 m wide.
  const corridor = (x: number, y: number): number | null => (x >= 0 && x <= 10 && Math.abs(y) <= 2 ? 0 : null);
  const mid = { x: 5, y: 0, z: 0 };
  const at = (x: number, y = 0, z = 0): AvoidDisk => ({ x, y, z, r: 2.72 });

  it('the near side, as far off as asked and no farther from the middle than it has to be', () => {
    const p = clearCellSpot(corridor, mid, [at(8)], { x: 0, y: 0 }, 5.5, 1)!;
    expect(p.x).toBeCloseTo(2.5, 5);
    expect(p.y).toBeCloseTo(0, 5);
  });
  it('no point 5.5 m off: the farthest there is', () => {
    const p = clearCellSpot(corridor, mid, [at(5)], { x: 0, y: 0 }, 5.5, 1)!;
    expect(p.x).toBeLessThan(1);
    expect(Math.hypot(p.x - 5, p.y)).toBeGreaterThan(3.72);
  });
  it('the side the walk comes in by, though the other has more room', () => {
    const p = clearCellSpot(corridor, mid, [at(6)], { x: 10, y: 0 }, 5.5, 1);
    expect(p === null || p.x > 6).toBe(true);
  });
  it('none: the portal by the door, or too little room beside it', () => {
    expect(clearCellSpot(corridor, mid, [at(1)], { x: 0, y: 0 }, 5.5, 1)).toBeNull();
    expect(clearCellSpot(corridor, mid, [at(3.2)], { x: 0, y: 0 }, 5.5, 1)).toBeNull();
  });
  it('a portal on another floor takes no room', () => {
    expect(clearCellSpot(corridor, mid, [at(5, 0, 6)], { x: 0, y: 0 }, 5.5, 1)).toEqual(mid);
  });
});

describe('a turn short of a portal is told to the server at once', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => { vi.useFakeTimers(); host = new FakeHost(); api = new AgentApi(host); });
  afterEach(() => vi.useRealTimers());
  const P = 0x7a9b3001;
  // North up a hall 3 m wide with a portal at its end, and out of it east by a side passage at y 33–36.
  const walls = (x: number, y: number): boolean => !((x > 78.5 && x < 81.5 && y > 8 && y < 90) || (x >= 81.5 && x < 110 && y > 33 && y < 36));
  /** Metres the server's copy (serverCopy.ts: the real MovementSync's messages, 60 to 120 ms late) comes from the portal. */
  const walkPast = async (portalY: number, speed: number, y0 = 12): Promise<{ r: AgentResult | null; closest: number; reports: number }> => {
    host.wall = walls;
    host.me.x = 80; host.me.y = y0;
    const bx = 0xa9 * 192, by = 0xb4 * 192;
    const nav = {
      runSpeed: speed,
      stepBody: (p: { x: number; y: number; z: number }, dx: number, dy: number) => {
        const x = walls(p.x + dx - bx, p.y - by) ? p.x : p.x + dx; // slides along a wall
        return { x, y: walls(x - bx, p.y + dy - by) ? p.y : p.y + dy, z: p.z };
      },
    } as unknown as DungeonNav;
    Object.assign(host, { bx, by, updateCell: () => { host.me.cell = (0xa9b40000 | (Math.floor(host.me.x / 24) * 8 + Math.floor(host.me.y / 24) + 1)) >>> 0; } });
    host.add({ guid: P, name: 'Exit Portal', ...PORTAL_BITS, x: 80, y: portalY });
    host.add({ guid: 0x80000042, name: 'Chest', itemType: 0x200, x: 104, y: 34.5 });
    let seed = 7, reports = 0, r: AgentResult | null = null;
    const copy = new ServerCopy(host as unknown as DungeonHost, nav, { x: bx + 80, y: by + portalY, z: host.me.z, touch: 0, to: { cell: 0, x: 0, y: 0, z: 0 } },
      () => { seed = (seed * 16807) % 2147483647; return 60 + (seed / 2147483647) * 60; });
    const report = host.reportPosition!;
    host.reportPosition = () => { reports++; report(); };
    void api.walkTo('Chest').then((x) => { r = x; });
    for (let t = 0; t < 60_000 && !r; t += 100) {
      run(api, host, 100);
      await vi.advanceTimersByTimeAsync(0);
    }
    return { r, closest: copy.copyMin, reports };
  };

  it.each([[40, 8, 14], [40, 11, 10], [42, 8, 12]])('the copy does not run on up the hall into it (portal at y %d, %d m/s, from y %d)', async (portalY, speed, y0) => {
    const { r, closest } = await walkPast(portalY, speed, y0);
    expect(r?.message).toMatch(/^arrived/);
    expect(closest).toBeGreaterThan(2.72);
  });
  it('a portal far up the hall costs no extra message', async () => {
    const { r, reports } = await walkPast(75, 8);
    expect(r?.message).toMatch(/^arrived/);
    expect(reports).toBe(0);
  });
});

describe('the other walks whose goal lies by a portal', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => { vi.useFakeTimers(); host = new FakeHost(); api = new AgentApi(host); });
  afterEach(() => vi.useRealTimers());
  const P = 0x7a9b3001, GOAL = 0x80000042;
  /** From (80, 60) north with a portal at (80, 90), at 8 m/s: the walk's end and the nearest the body came to the portal. */
  const go = async (start: () => Promise<AgentResult>, maxMs = 40_000): Promise<{ r: AgentResult | null; closest: number; ranLast: boolean }> => {
    host.me.x = 80; host.me.y = 60;
    host.wall = () => false; // the collision probe answers: open ground
    host.physics = (ms) => {
      if (!host.keys.has('KeyW')) return;
      const m = ((host.keys.has('ShiftLeft') ? 3.12 : 8) * ms) / 1000;
      host.me.x -= Math.sin(host.me.yaw) * m; host.me.y -= Math.cos(host.me.yaw) * m;
    };
    host.add({ guid: P, name: 'Exit Portal', ...PORTAL_BITS, x: 80, y: 90 });
    let r: AgentResult | null = null, closest = Infinity, ranLast = true;
    void start().then((x) => { r = x; });
    for (let t = 0; t < maxMs && !r; t += 100) {
      run(api, host, 100);
      closest = Math.min(closest, Math.hypot(host.me.x - 80, host.me.y - 90));
      if (host.keys.has('ShiftLeft')) ranLast = false;
      await vi.advanceTimersByTimeAsync(0);
    }
    return { r, closest, ranLast };
  };
  const add = (o: { itemType: number; objectDescFlags?: number; x: number; y: number }): void => { host.add({ guid: GOAL, name: 'Goal', ...o }); };

  it('a place on the portal (map point): stops outside and names it', async () => {
    const { r, closest } = await go(() => api.walkTo('30m N', { within: 1 }));
    expect(closest).toBeGreaterThan(2.72);
    expect(r?.message).toMatch(/Exit Portal #7a9b3001, a portal, so the walk stopped outside its edge/);
  });
  it.each([
    ['a chest', { itemType: 0x200 }], ['a corpse', { itemType: 0x200, objectDescFlags: 0x2000 }], ['a creature or NPC', { itemType: 0x10 }], ['a player', { itemType: 0x10, objectDescFlags: 0x8 }],
  ] as const)('%s 1 m from it: outside the portal', async (_n, o) => {
    const { r, closest } = await go(() => { add({ ...o, x: 80, y: 91 }); return api.walkTo(GOAL, { within: 1 }); });
    expect(closest).toBeGreaterThan(2.72);
    expect(r?.message).toMatch(/Exit Portal #7a9b3001, a portal/);
  });
  it('follow, the leader standing in it', async () => {
    const { closest } = await go(() => { add({ itemType: 0x10, objectDescFlags: 0x8, x: 80, y: 90 }); return api.follow(GOAL, { within: 1, durationMs: 15_000 } as Parameters<AgentApi['follow']>[1]); }, 16_000);
    expect(closest).toBeGreaterThan(2.72);
    expect(closest).toBeLessThan(12); // it did follow
  });
  it('the inverse: a goal 6 m beside the portal is reached, at a run, with no word of it', async () => {
    const { r, ranLast } = await go(() => { add({ itemType: 0x200, x: 87, y: 90 }); return api.walkTo(GOAL, { within: 1 }); });
    expect(r).toMatchObject({ ok: true });
    expect(r?.message).not.toMatch(/portal/i);
    expect(Math.hypot(host.me.x - 87, host.me.y - 90)).toBeLessThan(2);
    expect(ranLast).toBe(true);
  });
  it('the inverse: a goal beyond the portal is reached round it', async () => {
    const { r, closest } = await go(() => { add({ itemType: 0x200, x: 80, y: 100 }); return api.walkTo(GOAL, { within: 1 }); });
    expect(r).toMatchObject({ ok: true });
    expect(closest).toBeGreaterThan(2.72);
    expect(Math.hypot(host.me.x - 80, host.me.y - 100)).toBeLessThan(2);
  });
});

const LB = 0xb0700000, OX = 0xb0 * 192, OY = 0x70 * 192, MINE = 0xb070010c, P = 0x7b0703ef;
const FLOOR = -1.6;
/** 0xB070010C runs x 61 to 71; 010B opens into it at x 61, the dead end 010D at x 71. */
const FROM_010B = [0xb070010b, 56, 115] as const, FROM_0107 = [0xb0700107, 46, 124.7] as const, FROM_010D = [0xb070010d, 73, 115] as const;

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('walk_to 0xB070010C, on a server that runs the body itself', () => {
  let world: unknown;
  let host: DungeonHost | null = null;
  beforeAll(async () => {
    const { buildLandblockWorld } = await import('./_harness/a9b4-world.ts');
    world = (await buildLandblockWorld(0xb0, 0x70, { interiors: true, around: 1 }))({ slidingNormal: null });
  }, 200_000);
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
  afterEach(() => { host?.dispose(); host = null; vi.useRealTimers(); });

  const addPortal = (h: DungeonHost): void => {
    if (!h.object(P)) h.add({ guid: P, name: 'Yanshi Lower Undermine', cell: MINE, x: 69, y: 115, z: -1.663, ...PORTAL_BITS });
  };
  /** `delay`: least and most ms a message takes; `seenIn`: the portal comes into view only that near (m). `sendPace` off: a host that never sends the agent's run / walk change. */
  const make = async (speed: number, delay: readonly [number, number], seenIn: number | null = null, sendPace = true): Promise<{ h: DungeonHost; copy: ServerCopy }> => {
    const { dungeonNav } = await import('./_harness/dungeonNav.ts');
    const nav: DungeonNav = await dungeonNav(LB, { world, bodySpeed: speed } as Parameters<typeof dungeonNav>[1]);
    const h = host = new DungeonHost(nav, { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) }, LB, { serverMoveTo: true });
    h.objectReach = (g) => (g === P ? 1.919 : 0);
    // The rooms under the quarry, as main.ts's host answers for any landblock.
    const graph = (c: number): CellGraph => (h as unknown as { graphOf(c: number): CellGraph }).graphOf(c);
    h.cellPoint = (c) => cellStandPoint(graph(c), c);
    h.cellRange = (c) => cellIdRange(graph(c));
    h.floorsAt = (lb, x, y) => floorsAt(graph(lb), x, y);
    let seed = 7;
    const uneven = (): number => { seed = (seed * 16807) % 2147483647; return delay[0] + (seed / 2147483647) * (delay[1] - delay[0]); };
    const copy = new ServerCopy(h, nav, { x: OX + 69, y: OY + 115, z: FLOOR, touch: 2.04, to: { cell: 0x0046010e, x: 10, y: -270, z: 0 } }, uneven, sendPace);
    if (seenIn === null) addPortal(h);
    else copy.onLook = () => { if ((h.me.cell & 0xffff) >= 0x10b && Math.hypot(h.me.x - 69, h.me.y - 115) < seenIn) addPortal(h); };
    return { h, copy };
  };
  const place = (p: readonly [number, number, number]): [number, { x: number; y: number; z: number }] => [p[0], { x: p[1], y: p[2], z: FLOOR }];
  /** The page has been looking about for a while before the walk (it knows how far apart its looks are). */
  const walk = (h: DungeonHost, from: readonly [number, number, number], target: number, tickMs = 100): Promise<AgentResult> => {
    const [cell, at] = place(from);
    const w = h as unknown as { bx: number; by: number; api: AgentApi | null };
    Object.assign(h.me, { cell, ...at }); w.bx = OX; w.by = OY;
    w.api = new AgentApi(h);
    for (let i = 0; i < 4; i++) { h.t += tickMs; vi.advanceTimersByTime(tickMs); w.api.tick(); }
    return h.walkTarget(cell, at, target, { ownTimeout: true, maxMs: 120_000, tickMs, sameApi: true });
  };

  const inTheRoom = (h: DungeonHost, r: AgentResult, copy: ServerCopy): void => {
    expect(copy.teleported, `${r.message}\n${h.traces.join('\n')}`).toBe(false);
    expect(r).toMatchObject({ ok: true });
    expect(r.message).toMatch(/^arrived \([\d.]+ m from the middle of cell 0xB070010C.*\); that point is 3\.0 m from Yanshi Lower Undermine #7b0703ef, a portal, .*ac_use it to go through/);
    expect(h.me.cell >>> 0).toBe(MINE);
    expect(Math.hypot(h.me.x - 69, h.me.y - 115)).toBeGreaterThan(3.5);
  };

  /** The live check's one way latency (60 to 120 ms), and a far or uneven line's. */
  const LIVE = [60, 120] as const, FAR = [100, 250] as const;
  it.each([
    ['0x010B', FROM_010B, 8, 100, LIVE], ['0x010B', FROM_010B, 15, 50, LIVE], ['0x010B', FROM_010B, 15, 200, FAR], ['0x010B', FROM_010B, 18, 400, FAR],
    ['0x0107', FROM_0107, 11, 100, LIVE], ['0x0107', FROM_0107, 15, 100, LIVE], ['0x0107', FROM_0107, 18, 200, FAR],
  ] as const)('from %s: ends in the room, clear of the portal (case %#)', async (_n, from, speed, tick, delay) => {
    const { h, copy } = await make(speed, delay);
    inTheRoom(h, await walk(h, from, MINE, tick), copy);
    // A few MoveToStates in all (`fr` a run, `f` a walk), the last one a stop.
    const moves = copy.sent.filter((m) => m.kind === 'mts').map((m) => m.motion);
    expect(moves[0]).toBe('fr');
    expect(moves[moves.length - 1]).not.toContain('f');
    expect(moves.length).toBeLessThan(8);
  }, 200_000);

  it('the mechanism: the run / walk change never sent, the copy runs on through the portal and our body stands short of it', async () => {
    const { h, copy } = await make(15, LIVE, null, false);
    await walk(h, FROM_010B, MINE);
    expect(copy.teleported).toBe(true);
    expect(copy.bodyMin).toBeGreaterThan(4);
    expect(copy.sent.filter((m) => m.kind === 'mts').map((m) => m.motion)).not.toContain('f');
  }, 200_000);

  it.each([[5, 8, 200], [8, 11, 50], [12, 8, 100]] as const)('a portal that comes into view %d m away, at %d m/s', async (seenIn, speed, tick) => {
    const { h, copy } = await make(speed, LIVE, seenIn);
    const r = await walk(h, FROM_010B, MINE, tick);
    expect(copy.teleported, h.traces.join('\n')).toBe(false);
    expect(r.message).toMatch(/that point is 3\.0 m from Yanshi Lower Undermine #7b0703ef, a portal/);
    expect(Math.hypot(h.me.x - 69, h.me.y - 115)).toBeGreaterThan(3.5);
  }, 200_000);

  it('from the dead end behind the portal: no way in clear of it, stops outside and says so', async () => {
    const { h, copy } = await make(8, FAR);
    const r = await walk(h, FROM_010D, MINE);
    expect(copy.teleported).toBe(false);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/^stopped short of cell 0xB070010C: Yanshi Lower Undermine #7b0703ef \([\d.]+ m W of you\), a portal, stands in it and leaves nowhere clear of it to stand on this side\..*ac_use it to go through/);
  }, 200_000);

  it('the room before it: its middle as ever, the portal not mentioned', async () => {
    const { h } = await make(8, FAR);
    const r = await walk(h, FROM_0107, 0xb070010b);
    expect(r.message).toMatch(/^arrived \(0\.\d m from the middle of cell 0xB070010B\)$/);
  }, 200_000);

  it.each([[8, 100], [15, 100], [15, 50]] as const)('walk_to the portal itself: at its edge (%d m/s, looks %d ms apart)', async (speed, tick) => {
    const { h, copy } = await make(speed, FAR);
    const r = await walk(h, FROM_0107, P, tick);
    expect(copy.teleported).toBe(false);
    expect(r).toMatchObject({ ok: true });
    expect(r.message).toMatch(/^arrived \([\d.]+ m from Yanshi Lower Undermine/);
    expect(Math.hypot(h.me.x - 69, h.me.y - 115)).toBeLessThan(5.6);
  }, 200_000);

  it('a walk sent into the portal goes through it', async () => {
    const { h, copy } = await make(8, FAR);
    const [cell, at] = place(FROM_0107);
    await h.run(cell, at, (api) => api.walkTo(P, { enterPortal: true, within: 0.5 }), { maxMs: 60_000 });
    expect(copy.teleported, h.traces.join('\n')).toBe(true);
  }, 200_000);
});

describe('the run / walk message (MovementSync.sendPaceChange, AgentHost.reportPace)', () => {
  const still: MovementState = { forward: false, backward: false, turnLeft: false, turnRight: false, strafeLeft: false, strafeRight: false, running: true, runToggle: true, movementEvent: 0 };
  const at: PlayerPosition = { worldX: 33000, worldZ: 34600, groundY: 94, playerYaw: 0, landblock: 0, localX: 0, localY: 0, localZ: 0, inDungeon: false };
  const make = (): { sync: MovementSync; sent: string[] } => {
    let seq = 0;
    const sync = new MovementSync({ sendMessage: () => {} } as never, () => ++seq, () => seq), sent: string[] = [];
    sync.onPositionSent = (f) => { if (f.kind === 'mts') sent.push(f.motion!); };
    return { sync, sent };
  };
  const run1: MovementState = { ...still, forward: true, movementEvent: 1 }, walk1: MovementState = { ...run1, running: false };

  it("a player's Shift during a run sends nothing, as retail's does", () => {
    const { sync, sent } = make();
    sync.update(still, at, 0);
    sync.update(run1, at, 16);
    for (let t = 32; t < 900; t += 16) sync.update(t % 160 < 80 ? walk1 : run1, at, t);
    expect(sent).toEqual(['fr']);
  });
  it("the agent's sends one MoveToState per change, and the frame after it none", () => {
    const { sync, sent } = make();
    sync.update(still, at, 0);
    sync.update(run1, at, 16);
    sync.sendPaceChange(walk1, at, 32);
    sync.sendPaceChange(walk1, at, 33);
    sync.update(walk1, at, 48);
    sync.sendPaceChange(run1, at, 64);
    expect(sent).toEqual(['fr', 'f', 'fr']);
  });
  it('nothing with no movement key held, nor while the server moves the body (it would end the MoveTo of a use)', () => {
    const { sync, sent } = make();
    sync.update(still, at, 0);
    sync.update(run1, at, 16);
    sync.sendPaceChange({ ...still, running: false }, at, 32);
    sync.sendPaceChange({ ...walk1, serverControlled: true }, at, 48);
    expect(sent).toEqual(['fr']);
  });

  describe('AgentApi', () => {
    let host: FakeHost, api: AgentApi, told: string[];
    beforeEach(() => {
      vi.useFakeTimers();
      host = new FakeHost(); api = new AgentApi(host); told = [];
      host.reportPace = () => { told.push(host.keys.has('ShiftLeft') ? 'walk' : 'run'); };
    });
    afterEach(() => vi.useRealTimers());

    it('a held motion turned into a walk and back is told at once; Shift with nothing held is not', () => {
      api.holdMotion('Walk', true); api.holdMotion('Walk', false);
      expect(told).toEqual([]);
      api.holdMotion('Forward', true);
      api.holdMotion('Walk', true); api.holdMotion('Walk', false);
      expect(told).toEqual(['walk', 'run']);
    });
    it('strafing and walking back count as movement too', () => {
      api.holdMotion('StrafeLeft', true); api.holdMotion('Walk', true);
      expect(told).toEqual(['walk']);
    });
    it('a use in flight holds it back (on ACE a MoveToState ends the walk to what you used); then it goes out', () => {
      api.holdMotion('Forward', true);
      run(api, host, 300);
      let inFlight: number | null = 100;
      host.useInFlightMs = () => inFlight;
      api.holdMotion('Walk', true);
      run(api, host, 300);
      expect(told).toEqual([]);
      inFlight = null;
      run(api, host, 100);
      expect(told).toEqual(['walk']);
    });
    it('a movement key pressed after the use has ended that walk already: told at once', () => {
      run(api, host, 1000);
      host.useInFlightMs = () => 500;
      api.holdMotion('Forward', true); api.holdMotion('Walk', true);
      expect(told).toEqual(['walk']);
    });
    it("a slow arrival at a player is told once, not at every look", async () => {
      host.add({ guid: 0x50000007, name: 'Someone', itemType: 0x10, objectDescFlags: 0x8, x: host.me.x, y: host.me.y + 30 });
      let done = false;
      void api.walkTo(0x50000007).then(() => { done = true; });
      for (let t = 0; t < 30_000 && !done; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(0); }
      expect(done).toBe(true);
      expect(told.filter((x) => x === 'walk').length).toBeGreaterThan(0);
      expect(told.filter((x, i) => x === 'walk' && told[i - 1] !== 'walk')).toHaveLength(1);
    });
  });
});
