/**
 * Yanshi's walls (landblock 0xB470, end of retail; an agent's report, 2026-12-23): walk_to a place outside them from the
 * lifestone ran into the wall. The town is walled 98 × 128 m with one gate, in the south wall. A goal over 60 m off is
 * walked in straight 35 m stretches, and every stretch north, east and west ends inside the walls: the walk went as far as
 * each reached, turned aside, and gave up 80–170 s later. The far search that finds the gate came last, and from the north
 * wall the gate (127 m off) lay outside its 80 m box. Now a straight stretch with no way asks for the far search first.
 *
 * Measured from the lifestone on the real DATs, 8 directions at 120 and 250 m: 7 of 16 walks arrived before, 16 after.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { PathSearch, planPath, type NavPoint, type NavProbe } from '../packages/renderer/src/agent/navPlanner.ts';
import { avoidDisks } from '../packages/renderer/src/agent/portalAvoid.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';
import type { DungeonNav } from './_harness/dungeonNav.ts';
import { DungeonHost } from './_harness/dungeonWalk.ts';

/** A flat world with walls: the step from a to b stops at the first wall on it (sampled every 0.1 m). */
const flat = (wall: (x: number, y: number) => boolean, onProbe: (stride?: number) => void = () => {}): NavProbe => (a, b, stride) => {
  onProbe(stride);
  const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 0.1));
  let p: NavPoint = a;
  for (let i = 1; i <= n; i++) {
    const q = { x: a.x + ((b.x - a.x) * i) / n, y: a.y + ((b.y - a.y) * i) / n, z: 0 };
    if (wall(q.x, q.y)) return p;
    p = q;
  }
  return p;
};
const length = (from: NavPoint, path: NavPoint[]): number => path.reduce((t, p, i) => t + Math.hypot(p.x - (i ? path[i - 1] : from).x, p.y - (i ? path[i - 1] : from).y), 0);

describe('PathSearch: cheaper and shared between frames, the same ways', () => {
  // Three staggered walls between start and goal.
  const maze = (x: number, y: number): boolean => (Math.abs(x - 6) < 0.3 && y < 8) || (Math.abs(x - 12) < 0.3 && y > -8) || (Math.abs(x - 18) < 0.3 && y < 5);
  const from = { x: 0, y: 0, z: 0 }, goal = { x: 24, y: 0 };

  it('finds a way no longer than the grid\'s shortest, with fewer than half the probes of every edge from both ends', () => {
    let probes = 0;
    const r = planPath(flat(maze, () => probes++), from, goal, { spacing: 1, margin: 12, maxNodes: 20_000 });
    expect(r.status).toBe('found');
    if (r.status !== 'found') return;
    // The grid's shortest way, by brute force over the same edges.
    const plain = flat(maze), D = new Map<string, number>([['0,0', 0]]), done = new Set<string>();
    for (;;) {
      let k = '', d = Infinity;
      for (const [q, v] of D) if (!done.has(q) && v < d) { k = q; d = v; }
      if (!k || k === '24,0') break;
      done.add(k);
      const [i, j] = k.split(',').map(Number);
      for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
        const x = i + di, y = j + dj;
        if ((!di && !dj) || x < -12 || x > 36 || Math.abs(y) > 12) continue;
        const e = plain({ x: i, y: j, z: 0 }, { x, y })!;
        if (Math.hypot(e.x - x, e.y - y) < 0.15) D.set(`${x},${y}`, Math.min(D.get(`${x},${y}`) ?? Infinity, d + Math.hypot(di, dj)));
      }
    }
    expect(length(from, r.path)).toBeLessThanOrEqual(D.get('24,0')! + 0.01);
    expect(probes).toBeLessThan(r.expanded * 4 + 400);
  });

  it('probes another floor at the same spot again (a step to it is not "known beside")', () => {
    // A ramp climbs to a floor 1.2 m up that runs back over the start's: the goal is on the upper one.
    const probe: NavProbe = (a, b) => {
      const up = a.z > 0.6 ? 1.2 : 0;
      const z = b.x >= 8 ? 1.2 : b.x > 4 && a.z < 1.2 ? (b.x - 4) * 0.3 : up;
      return Math.abs(z - a.z) > 0.7 ? a : { x: b.x, y: b.y, z };
    };
    const r = planPath(probe, from, { x: 3, y: 3, z: 1.9 }, { spacing: 1, margin: 12, maxNodes: 5000, within: 1 });
    expect(r.status).toBe('found');
  });

  it('smooths a long way within the step\'s budget, not in one frame', () => {
    let t = 0, probes = 0;
    const s = new PathSearch(flat(maze, () => { t += 1; probes++; }), from, goal, { spacing: 0.6, margin: 12, maxNodes: 20_000 });
    let r = null, worst = 0;
    while (!r) { const was = probes; r = s.step(10, () => t); worst = Math.max(worst, probes - was); }
    expect(r.status).toBe('found');
    // 10 ms of 1 ms probes, and at most the point in hand (8 neighbours).
    expect(worst).toBeLessThanOrEqual(20);
  });

  it('a search given a stride passes it to every probe, through the portal disks too; one without leaves the probe its own', () => {
    const seen = new Set<number | undefined>();
    const probe = avoidDisks(flat(maze, (st) => seen.add(st)), () => []);
    planPath(probe, from, goal, { spacing: 1, stride: 0.5 });
    expect([...seen]).toEqual([0.5]);
    seen.clear();
    planPath(probe, from, goal, { spacing: 1 });
    expect([...seen]).toEqual([undefined]);
  });
});

const haveDat = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);

describe.skipIf(!haveDat)('the real Yanshi (0xB470): walks from the lifestone out of the walls', () => {
  const LB = 0xb4700000, OX = 0xb4 * 192, OY = 0x70 * 192, START = { x: 84, y: 60 };
  let nav: DungeonNav;
  beforeAll(async () => {
    const { buildLandblockWorld } = await import('./_harness/a9b4-world.ts');
    const { dungeonNav } = await import('./_harness/dungeonNav.ts');
    const world = (await buildLandblockWorld(0xb4, 0x70, { interiors: true, around: 2 }))({ slidingNormal: null });
    nav = await dungeonNav(LB, { world, bodySpeed: 8 });
  }, 120_000);
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  const coords = (x: number, y: number): string => {
    const e = ((OX + x) / 24 - 1019.5) / 10, n = ((OY + y) / 24 - 1019.5) / 10;
    return `${Math.abs(n).toFixed(2)}${n < 0 ? 'S' : 'N'}, ${Math.abs(e).toFixed(2)}${e < 0 ? 'W' : 'E'}`;
  };
  // The searches' clock counts their work, not this machine's seconds: `cost` ms a metre probed at the run's own frames, a
  // third of that at the far search's stride. By the real clock a busy machine's walk ran out of time (2026-12-24).
  let cost = 0.35, clock = 0, spent = 0;
  let realProbe: DungeonNav['probe'];
  beforeEach(() => {
    cost = 0.35; clock = 0; spent = 0; realProbe = nav.probe;
    nav.probe = (a, b, stride) => { const d = Math.hypot(b.x - a.x, b.y - a.y) * cost * (stride ? 1 / 3 : 1); clock += d; spent += d; return realProbe(a, b, stride); };
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
  });
  afterEach(() => { nav.probe = realProbe; vi.restoreAllMocks(); });
  async function walk(x: number, y: number, from = START): Promise<{ ok: boolean; message: string; off: number; walked: number; traces: string }> {
    const host = new DungeonHost(nav, { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) }, LB, {});
    const at = (): [number, number] => [((host.me.cell >>> 24) & 255) * 192 + host.me.x - OX, ((host.me.cell >>> 16) & 255) * 192 + host.me.y - OY];
    const physics = host.physics.bind(host);
    let walked = 0;
    host.physics = (dt: number) => { const p = at(); physics(dt); const q = at(); walked += Math.hypot(q[0] - p[0], q[1] - p[1]); };
    const cell = (LB | (Math.floor(from.x / 24) * 8 + Math.floor(from.y / 24) + 1)) >>> 0;
    const r = await host.walkTarget(cell, { ...from, z: nav.kit.floor(OX + from.x, OY + from.y, 400)! }, coords(x, y), { ownTimeout: true, maxMs: 400_000 });
    const [ex, ey] = at();
    return { ...r, off: Math.hypot(ex - x, ey - y), walked, traces: host.traces.join('\n') };
  }

  // [goal, the longest walk that is no absurd detour: out by the south gate and round is the only way]
  it.each([
    ['120 m north', 84, 180, 440],
    ['120 m north-east', 169, 145, 350],
    ['120 m east', 204, 60, 210],
    ['120 m west', -36, 60, 260],
    ['250 m north', 84, 310, 560],
  ] as const)('%s: out by the south gate and round', async (_n, x, y, most) => {
    const r = await walk(x, y);
    expect(r.ok, `${r.message}\n${r.traces}`).toBe(true);
    expect(r.off).toBeLessThan(4);
    expect(r.walked).toBeLessThan(most);
  }, 180_000);

  it('a page seven times slower finds the gate too: a search out of time is no proof of walls', async () => {
    cost *= 7; // (three was enough while a walk planned in the ticks only: AgentApi.planOn)
    const r = await walk(169, 145);
    expect(r.traces).toMatch(/the search ran out of time; searching 150 m round/);
    expect(r.traces).toMatch(/the way round is \d+ m/);
    // Out by the gate and on: there, or still on its way when the walk's own time ends (its searches stand that much longer).
    expect(r.ok || /still on the way/.test(r.message), r.message).toBe(true);
    expect(r.walked).toBeGreaterThan(100);
  }, 180_000);

  it('a page far too slow for any search says it ran out of time, not that walls are all round', async () => {
    cost *= 60;
    const r = await walk(169, 145);
    expect(r.ok).toBe(false);
    expect(r.message).not.toMatch(/walls all round/);
  }, 180_000);

  it('from under the north wall, 127 m from the gate (outside the old 80 m box), too', async () => {
    const r = await walk(84, 180, { x: 87, y: 144 });
    expect(r.ok, `${r.message}\n${r.traces}`).toBe(true);
    expect(r.walked).toBeLessThan(480);
  }, 180_000);

  it('a goal the gate opens toward needs no far search and no detour', async () => {
    for (const [x, y] of [[84, -60], [84, -190]]) {
      const r = await walk(x, y);
      expect(r.ok, r.message).toBe(true);
      expect(r.walked).toBeLessThan(Math.hypot(x - START.x, y - START.y) * 1.05 + 2);
      expect(r.traces).not.toMatch(/on a 2 m grid/);
    }
  }, 120_000);

  it('the far search holds a frame no longer than its budget and a few probes', async () => {
    const at = (x: number, y: number): NavPoint => ({ x: OX + x, y: OY + y, z: nav.kit.floor(OX + x, OY + y, 60)! });
    let probes = 0, t = 0;
    const s = new PathSearch((a, b, st) => { probes++; t += 1; return nav.probe(a, b, st); }, at(84, 60), { x: OX + 84, y: OY + 180 },
      { spacing: AgentApi.FAR_SPACING_M, margin: AgentApi.FAR_MARGIN_M, maxNodes: AgentApi.FAR_MAX_NODES, stride: AgentApi.FAR_STRIDE_M, weight: AgentApi.FAR_WEIGHT, within: 2 });
    let r = null, worst = 0;
    while (!r) { const was = probes; r = s.step(10, () => t); worst = Math.max(worst, probes - was); }
    expect(r.status).toBe('found');
    expect(worst).toBeLessThanOrEqual(20);
  }, 120_000);
});

describe.skipIf(!haveDat)('Holtburg (0xA9B4): a way the walk found through a building\'s porch is walked, not planned again on the porch', () => {
  it('arrives; it used to go out and in for its whole 10 minutes (4.7 km), 7 m from the goal', async () => {
    const { buildLandblockWorld } = await import('./_harness/a9b4-world.ts');
    const { dungeonNav } = await import('./_harness/dungeonNav.ts');
    const LB = 0xa9b40000, OX = 0xa9 * 192, OY = 0xb4 * 192;
    const nav = await dungeonNav(LB, { world: (await buildLandblockWorld(0xa9, 0xb4, { interiors: true }))({ slidingNormal: null }), bodySpeed: 8 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    try {
      const host = new DungeonHost(nav, { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) }, LB, {});
      const r = await host.walkTarget(0xa9b40019, { x: 84, y: 14, z: nav.kit.floor(OX + 84, OY + 14, 400)! }, '42.70N, 33.81E', { ownTimeout: true, maxMs: 200_000 });
      expect(r.ok, `${r.message}\n${host.traces.slice(0, 40).join('\n')}`).toBe(true);
      expect(host.t).toBeLessThan(90_000);
    } finally { vi.useRealTimers(); }
  }, 180_000);
});
