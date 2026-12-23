/**
 * Yanshi Tunnels (landblock 0x01D0, end of retail; an agent's report, 2026-12-23): walk_to a cell ended pressed against a
 * door, and toward 0x01D00105 / 0x01D00100 against a locked one. Offline, on the real cells with the server's doors:
 *  - Every shut door, locked or not, cost 20–30 s pressed on it. Its leaf hangs 0.8 m to one side of its origin, so the
 *    body stands no nearer than 1.42 m from that side, up to 2.02 m on the search's 0.6 m grid; the search wanted 1.6 m.
 *  - Once a door answered "locked", every doorway within 2.5 m of it was left out, the one behind the walker too: the
 *    door stands in a cell 0.5 m deep, so there was no route out of it, and the walk stalled there to its end.
 *  - A route round it leads back past where the walk has been, and that ended it as "went round in circles".
 * Room 0x0105 is shut by two locked doors (0x0107, 0x0108); 0x0100 has an open way round.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findRoute, type CellDoor, type CellGraph } from '../packages/renderer/src/agent/cellPath.ts';
import type { Ac1999Fixture } from './_harness/ac1999Fixtures.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';
import type { DungeonNav } from './_harness/dungeonNav.ts';
import { DungeonHost } from './_harness/dungeonWalk.ts';

describe('findRoute: a shut door leaves out the doorway behind you only when you can\'t walk back through it', () => {
  // Hall 1 | the door's 0.5 m cell 2 | room 3, in a row north to south, and a way round 1–4–3.
  const door = (a: number, b: number, x: number, y: number, nx: number, ny: number): CellDoor => ({ a, b, at: { x, y, z: 1.5 }, normal: { x: nx, y: ny, z: 0 }, height: 3, bottom: 0 }) as CellDoor;
  const pair = (a: number, b: number, x: number, y: number, nx: number, ny: number): Array<[number, CellDoor]> => [[a, door(a, b, x, y, nx, ny)], [b, door(b, a, x, y, nx, ny)]];
  const c = (n: number): number => 0x01d00100 + n;
  const doors = new Map<number, CellDoor[]>();
  for (const [k, d] of [...pair(c(1), c(2), 0, 0, 0, 1), ...pair(c(2), c(3), 0, -0.5, 0, 1), ...pair(c(1), c(4), 5, 5, 1, 0), ...pair(c(4), c(3), 5, -5, 1, 0)]) doors.set(k, [...(doors.get(k) ?? []), d]);
  const g = { doors, centers: new Map([[c(1), { x: 0, y: 5, z: 0 }], [c(2), { x: 0, y: -0.25, z: 0 }], [c(3), { x: 0, y: -5, z: 0 }], [c(4), { x: 8, y: 0, z: 0 }]]) } as unknown as CellGraph;
  const closed = [{ x: 0, y: -0.25, z: 0 }];
  const from = { x: 0, y: -0.2, z: 0 }, to = { x: 0, y: -6, z: 0 };

  it('out by the open side and round; never on through the shut one', () => {
    const asked: number[] = [];
    // The leaf stands across y −0.3: the body walks north, not south.
    const r = findRoute(g, c(2), from, c(3), to, [], { closed, walksTo: (p) => { asked.push(p.y); return p.y > -0.3; } });
    expect(r?.map((p) => [p.x, p.y])).toEqual([[0, 0], [5, 5], [5, -5], [0, -6]]);
    // Asked a step past each doorway, not at its plane (the leaf can stand past it).
    expect(asked.some((y) => y > 0.5)).toBe(true);
    expect(asked.some((y) => y < -1)).toBe(true);
  });
  it('none when the body walks neither way, or the probe can\'t say', () => {
    expect(findRoute(g, c(2), from, c(3), to, [], { closed, walksTo: () => false })).toBeNull();
    expect(findRoute(g, c(2), from, c(3), to, [], { closed })).toBeNull();
  });
  it('a shut door elsewhere on the route is still shut: the probe is asked only about the start cell\'s doorways', () => {
    const r = findRoute(g, c(1), { x: 0, y: 6, z: 0 }, c(3), to, [], { closed, walksTo: (p) => p.y > 5 });
    expect(r?.map((p) => [p.x, p.y])).toEqual([[5, 5], [5, -5], [0, -6]]);
  });
});

const haveDat = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);

describe.skipIf(!haveDat)('Yanshi Tunnels (0x01D0): walks to cells by shut and locked doors', () => {
  const LB = 0x01d00000, H = Math.SQRT1_2;
  const LOCKED_N = 0x701d0006, LOCKED_S = 0x701d0007;
  // ACE's landblock_instance rows: the doors (Locked per their weenie) of the landblock.
  const row = (guid: number, cell: number, x: number, y: number, quat: [number, number], setupId: number, locked: boolean): Ac1999Fixture => ({
    guid, wcid: 0, name: 'Door', cell: LB + cell, x, y, z: 0, quat: { w: quat[0], x: 0, y: 0, z: quat[1] }, setupId, itemType: 0x80, physicsState: 24, locked, door: true });
  const DOORS = [
    row(LOCKED_N, 0x107, 10, -25.25, [-1, 0], 0x02000281, true), row(LOCKED_S, 0x108, 10, -34.75, [0, -1], 0x02000281, true),
    row(0x701d000e, 0x116, 20, -65.25, [1, 0], 0x02000281, true), row(0x701d000f, 0x119, 34.75, -20, [H, -H], 0x0200024f, false),
    row(0x701d0016, 0x126, 45.25, 0, [-H, -H], 0x02000281, false), row(0x701d0019, 0x12e, 50, -45.25, [1, 0], 0x0200024f, false),
    row(0x701d001c, 0x133, 64.75, -30, [H, -H], 0x02000281, true), row(0x701d001d, 0x134, 64.75, -40, [H, -H], 0x0200024f, false),
    row(0x701d001e, 0x135, 64.75, -60, [H, -H], 0x0200024f, false),
  ];
  let nav: DungeonNav;
  let host: DungeonHost | null = null;
  beforeAll(async () => { nav = await (await import('./_harness/dungeonNav.ts')).dungeonNav(LB, { statics: true }); }, 120_000);
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
  afterEach(() => { host?.dispose(); host = null; vi.useRealTimers(); });

  const make = (doors = DOORS): DungeonHost => (host = new DungeonHost(nav, { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) }, LB, { fixtures: doors, rooms: true, serverMoveTo: true }));
  /** From beside the exit portal (0x0124). */
  const walk = async (h: DungeonHost, cell: number, again = false) => {
    const t0 = h.t, sent = h.sent.length;
    const r = await h.walkTarget(LB + 0x124, { x: 50, y: 0, z: 0 }, `0x${(LB + cell).toString(16).padStart(8, '0')}`, { sameApi: again });
    return { ...r, s: (h.t - t0) / 1000, uses: h.sent.slice(sent).filter((l) => l.startsWith('use ')) };
  };
  const fromDoor = (h: DungeonHost, g: number): number => { const d = DOORS.find((o) => o.guid === g)!; return Math.hypot(h.me.x - d.x, h.me.y - d.y); };

  it('0x0100, whose near way is a locked door: tries it once, walks back out and round, and arrives on the first walk', async () => {
    const h = make();
    const r = await walk(h, 0x100);
    expect(r.ok, `${r.message}\n${h.traces.join('\n')}`).toBe(true);
    expect(h.me.cell).toBe(LB + 0x100);
    expect(r.uses.filter((u) => u.endsWith(LOCKED_N.toString(16)))).toHaveLength(1);
    expect(r.s).toBeLessThan(120);
  }, 120_000);

  it('0x0105, shut in by two locked doors: says so, naming the door, and stands clear of it; the next walk says so at once', async () => {
    const h = make();
    const r = await walk(h, 0x105);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/the only doorway route there goes through Door #701d000[67] \(\d+ m [NSEW]+; locked\)/);
    expect(Math.min(fromDoor(h, LOCKED_N), fromDoor(h, LOCKED_S))).toBeGreaterThan(1.6);
    const again = await walk(h, 0x105, true);
    expect(again.ok).toBe(false);
    expect(again.message).toMatch(/found locked this session/);
    expect(again.s).toBeLessThan(3);
    expect(again.uses).toEqual([]);
  }, 120_000);

  it('a door nobody has tried is not known to be locked: the first walk goes to it and uses it', async () => {
    const h = make();
    await walk(h, 0x105);
    expect(h.sent).toContain(`use ${LOCKED_N.toString(16)}`);
  }, 120_000);

  it('unlocked, the same door is opened in passing and the walk goes straight through it (each door used once)', async () => {
    const h = make(DOORS.map((d) => (d.guid === LOCKED_N ? { ...d, locked: false } : d)));
    const r = await walk(h, 0x105);
    expect(r.ok, `${r.message}\n${h.traces.join('\n')}`).toBe(true);
    expect(h.me.cell).toBe(LB + 0x105);
    expect(h.doorToggles).toEqual(['701d0016 open', '701d000f open', '701d0006 open']);
    // 20–30 s went on each door before.
    expect(r.s).toBeLessThan(45);
  }, 120_000);

  it('0x0131, whose locked door the Use walks the body into the frame of: ends a step back from it, not pressed on it', async () => {
    const h = make();
    const r = await walk(h, 0x131);
    expect(r.message).toMatch(/the only doorway route there goes through Door #701d001c/);
    expect(roomRound(h)).toBeGreaterThan(0.5);
  }, 120_000);

  /** The least a body walks from where it ended, over 16 directions, up to 1 m. */
  const roomRound = (h: DungeonHost): number => {
    const f = { x: 192 + h.me.x, y: 0xd0 * 192 + h.me.y, z: h.me.z };
    return Math.min(...Array.from({ length: 16 }, (_, i) => {
      const e = nav.probe(f, { x: f.x + Math.cos((i * Math.PI) / 8), y: f.y + Math.sin((i * Math.PI) / 8) });
      return e ? Math.hypot(e.x - f.x, e.y - f.y) : 0;
    }));
  };

  it.each([[0x12a, 0.8], [0x12d, 0.8], [0x142, 0.8]])('cell 0x01D0%s: ends in that cell near its middle with room round it, not in the doorway before it', async (cell, room) => {
    const h = make();
    const r = await walk(h, cell);
    expect(r.ok, r.message).toBe(true);
    expect(h.me.cell).toBe(LB + cell);
    expect(roomRound(h)).toBeGreaterThan(room);
  }, 120_000);

  it('a cell whose middle can\'t be stood on is still reached, from near it, as before', async () => {
    const h = make();
    const point = h.cellPoint!.bind(h);
    // Its "middle" 1 m inside the wall.
    h.cellPoint = (c) => (c === LB + 0x117 ? { x: 30, y: 5.6, z: 0 } : point(c));
    const r = await walk(h, 0x117);
    expect(r.ok, `${r.message}\n${h.traces.join('\n')}`).toBe(true);
    expect(r.s).toBeLessThan(30);
  }, 120_000);

  it('a distance asked for is kept: within=2 stops 2 m off', async () => {
    const h = make();
    const r = await h.walkTarget(LB + 0x124, { x: 50, y: 0, z: 0 }, '0x01D00117', { within: 2 });
    expect(r.ok, r.message).toBe(true);
    expect(Math.hypot(h.me.x - 30, h.me.y)).toBeGreaterThan(1);
  }, 120_000);
});
