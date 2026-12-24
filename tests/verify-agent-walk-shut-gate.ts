/**
 * BUG.agent-walk-shut-gate: the Timaru fort (landblocks 0x1DB6 / 0x1EB6, end-of-retail cell DAT) is a closed ring of wall with
 * one gate, in its west wall: door 0x71DB6023 "Gate" (wcid 11700, setup 0x02000A7E), shut by default, not locked. A shut
 * door out on the landscape was tried only near the straight line to the goal, so every walk into the fort (to the Town
 * Network portal, the vendors) ended "walls all round". The far search now looks again with the shut gates taken as open and
 * opens the one its way goes through. The whole AgentApi.walkTo through the landblocks' real collision.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DAT_PATHS, openDat } from './_harness/dat.ts';
import { DungeonHost } from './_harness/dungeonWalk.ts';
import { PathSearch } from '../packages/renderer/src/agent/navPlanner.ts';
import type { DungeonNav } from './_harness/dungeonNav.ts';

const LB = 0x1db60000, OX = 0x1d * 192, OY = 0xb6 * 192, GATE = 0x71db6023;
/** The gate as ace_world landblock_instance places it. */
const gate = { guid: GATE, wcid: 11700, locked: false, name: 'Gate', cell: 0x1db60026, x: 133.273, y: 131.992, z: 120.005, quat: { w: 0.707107, x: 0, y: 0, z: -0.707107 }, setupId: 0x02000a7e, itemType: 0x80, physicsState: 0x8, door: true };
/** Points in 0x1DB6's frame (x past 192 is 0x1EB6). */
const SAFE_HARBOR = [98.5, 98.1] as const; // where the Gate Keeper's spell 2476 lands you
const EAST = [207, 86] as const, EAST_0D = [229, 104] as const; // 0x1EB60004, 0x1EB6000D
const PORTAL = [181.4, 93.59] as const, ARMORER = [210.8, 140.3] as const;
const INSIDE = [181.4, 97] as const;

const cellAt = (p: readonly [number, number]): number => {
  const x = OX + p[0], y = OY + p[1];
  return ((Math.floor(x / 192) << 24) | (Math.floor(y / 192) << 16) | (Math.floor((x % 192) / 24) * 8 + Math.floor((y % 192) / 24) + 1)) >>> 0;
};

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('Timaru: a fort whose only gate is shut', () => {
  let nav: DungeonNav;
  let host: DungeonHost | null = null;
  beforeAll(async () => {
    const { buildLandblockWorld } = await import('./_harness/a9b4-world.ts');
    const { dungeonNav } = await import('./_harness/dungeonNav.ts');
    nav = await dungeonNav(0x1eb60000, { world: (await buildLandblockWorld(0x1e, 0xb6, { interiors: true, around: 2 }))({ slidingNormal: null }), bodySpeed: 8 });
  }, 200_000);
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
  afterEach(() => { host?.dispose(); host = null; vi.useRealTimers(); });

  const make = (over: Record<string, unknown> | null = {}): DungeonHost =>
    (host = new DungeonHost(nav, { portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) }, LB, { fixtures: over ? [{ ...gate, ...over }] : [], serverMoveTo: true }));
  const target = (h: DungeonHost, name: string, p: readonly [number, number], portal = false): void => {
    h.add({ guid: 0x71db6034, name, cell: cellAt(p), x: p[0] % 192, y: p[1], z: 120.2, itemType: portal ? 0x10000 : 0x10, objectDescFlags: portal ? 0x40000 : 0 });
  };
  const walk = (h: DungeonHost, from: readonly [number, number], to: string, sameApi = false) =>
    h.walkTarget(cellAt(from), { x: from[0] % 192, y: from[1], z: nav.kit.floor(OX + from[0], OY + from[1], 121)! }, to, { ownTimeout: true, maxMs: 400_000, sameApi });
  const uses = (h: DungeonHost): string[] => h.sent.filter((s) => s.startsWith('use '));

  it.each([
    ['the Safe Harbor drop, west', SAFE_HARBOR, PORTAL, true],
    ['0x1EB60004, east of the wall', EAST, PORTAL, true],
    ['0x1EB6000D, farther east', EAST_0D, PORTAL, true],
    ['the Safe Harbor drop, to a vendor', SAFE_HARBOR, ARMORER, false],
  ] as const)('from %s: opens the gate once and gets in', async (_n, from, to, portal) => {
    const h = make();
    target(h, 'Goal', to, portal);
    const r = await walk(h, from, 'Goal');
    expect(r, h.traces.join('\n')).toMatchObject({ ok: true });
    expect(h.doorToggles).toEqual([`${GATE.toString(16)} open`]);
  }, 200_000);

  it('out through it too', async () => {
    const h = make();
    target(h, 'Goal', SAFE_HARBOR);
    expect(await walk(h, INSIDE, 'Goal'), h.traces.join('\n')).toMatchObject({ ok: true });
    expect(h.doorToggles).toEqual([`${GATE.toString(16)} open`]);
  }, 200_000);

  it('a gate already open is walked through, not swung shut', async () => {
    const h = make({ physicsState: 0xc });
    target(h, 'Goal', PORTAL, true);
    expect(await walk(h, SAFE_HARBOR, 'Goal'), h.traces.join('\n')).toMatchObject({ ok: true });
    expect(uses(h)).toEqual([]);
  }, 200_000);

  it('left alone when an open way goes there: along the wall outside, and between two places inside', async () => {
    let h = make();
    target(h, 'Goal', EAST);
    expect(await walk(h, SAFE_HARBOR, 'Goal'), h.traces.join('\n')).toMatchObject({ ok: true });
    expect(uses(h)).toEqual([]);
    h.dispose();
    h = make();
    target(h, 'Goal', ARMORER);
    expect(await walk(h, INSIDE, 'Goal'), h.traces.join('\n')).toMatchObject({ ok: true });
    expect(uses(h)).toEqual([]);
  }, 200_000);

  it('a locked gate is tried once, and not again by the next walk', async () => {
    const h = make({ locked: true });
    target(h, 'Goal', PORTAL, true);
    const r = await walk(h, SAFE_HARBOR, 'Goal');
    expect(r.ok, h.traces.join('\n')).toBe(false);
    expect(uses(h)).toHaveLength(1);
    expect((await walk(h, SAFE_HARBOR, 'Goal', true)).ok).toBe(false);
    expect(uses(h)).toHaveLength(1);
  }, 200_000);

  it('a gate only a lever opens is never pressed', async () => {
    const h = make();
    h.object(GATE)!.useability = 1;
    target(h, 'Goal', PORTAL, true);
    expect((await walk(h, SAFE_HARBOR, 'Goal')).ok).toBe(false);
    expect(uses(h)).toEqual([]);
  }, 200_000);

  it('no search finds a way through the wall itself (1 m and 2 m grids, each step up to 0.15 m short)', () => {
    const h = make();
    const goal = { x: OX + INSIDE[0], y: OY + INSIDE[1], z: 120 };
    for (const spacing of [1, 2]) {
      for (const [x, y] of [EAST, EAST_0D, SAFE_HARBOR, [205.7, 89.4], [208.2, 90.7], [156, 80], [192, 82.2], [203.3, 86.5]] as const) {
        const s = new PathSearch(h.navProbe!, { x: OX + x, y: OY + y, z: nav.kit.floor(OX + x, OY + y, 121)! }, goal, { within: 2, spacing, margin: 35, maxNodes: 6000 });
        const r = s.step(Infinity)!;
        expect(r.status, `${spacing} m grid from (${x}, ${y}): ${(r.status === 'found' ? r.path : []).map((p) => `(${(p.x - OX).toFixed(1)}, ${(p.y - OY).toFixed(1)})`).join(' ')}`).toBe('none');
      }
    }
  }, 200_000);
});
