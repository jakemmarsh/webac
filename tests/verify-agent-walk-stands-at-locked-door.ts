/**
 * BUG.agent-walk-stands-at-locked-door: Dryreach (0xDA75, end of retail) is walled all round, with four gates, each a
 * "doorprisondryreach" (wcid 2243, locked by default): "The door is locked!" from outside, opened by hand from inside.
 * Outside the east one, #7da75016, walk_to two spots in the town and ac_vendor to Rindelle #7da75023 each stood 70-100 s
 * (JawnTide, 2026-12-24). Offline: a walk to the town stood 72 s over searches before and after its one Use, and one to
 * the vendor went over the same doorway route ten times a second to the end of its time (180 s).
 * And 0xDB77001D: pick_up of something at the top of a watchtower, 15 m up, stood at its foot.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DAT_PATHS, openDat } from './_harness/dat.ts';
import { DungeonHost } from './_harness/dungeonWalk.ts';
import type { DungeonNav } from './_harness/dungeonNav.ts';
import { doorFacing, type AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentResult } from '../packages/renderer/src/agent/types.ts';

const LB = 0xda750000, GATE_WCID = 2243;
const cellAt = (x: number, y: number, lb = LB): number => (lb | (Math.floor(x / 24) * 8 + Math.floor(y / 24) + 1)) >>> 0;
// ACE's landblock_instance rows for the doors of 0xDA75: weenie 412 (a house door) and 2243 (the gates).
const door = (guid: number, x: number, y: number, z: number, w: number, qz: number, cell: number, wcid: number) => ({
  guid, wcid, locked: wcid === GATE_WCID, name: 'Door', cell: cell || cellAt(x, y), x, y, z, quat: { w, x: 0, y: 0, z: qz },
  setupId: wcid === GATE_WCID ? 0x02000281 : 0x020019ff, itemType: 0x80, physicsState: wcid === GATE_WCID ? 0x18 : 0x8, door: true });
const DOORS = [
  door(0x7da75003, 160.626, 107.45, 18.0, 0.707107, 0.707107, 0, 412),
  door(0x7da75004, 151.074, 113.75, 18.0, 0.707107, -0.707107, 0, 412),
  door(0x7da75005, 132.0, 84.01, 18.0, 0.0, -1.0, 0xda750131, 412),
  door(0x7da75008, 132.0, 72.98, 18.0, 1.0, 0.0, 0, 412),
  door(0x7da75009, 161.01, 56.56, 18.025, 0.707107, 0.707107, 0xda750145, 412),
  door(0x7da7500a, 161.01, 63.435, 18.0, 0.707107, 0.707107, 0xda750145, 412),
  door(0x7da7500b, 160.485, 60.01, 18.0, 0.707107, -0.707107, 0xda750146, 412),
  door(0x7da7500c, 156.0, 49.99, 18.0, 1.0, 0.0, 0, 412),
  door(0x7da7500d, 156.0, 71.01, 18.0, 0.0, -1.0, 0, 412),
  door(0x7da7500e, 150.985, 60.01, 21.5, 0.707107, -0.707107, 0, 412),
  door(0x7da75011, 132.682, 39.812, 18.0, 0.006763, -0.999977, 0, 412),
  door(0x7da75012, 136.573, 27.9036, 18.0, 0.711873, -0.702309, 0, 412),
  door(0x7da75033, 160.899, 89.24, 18.0, -0.053426, -0.998572, 0, 412),
  door(0x7da75034, 156.208, 85.5947, 18.0, 0.668319, -0.743875, 0, 412),
  door(0x7da75013, 156.02, 18.5333, 18.005, -0.017293, 0.99985, 0, 2243),
  door(0x7da75014, 114.518, 59.9682, 18.005, -0.718363, -0.695669, 0, 2243),
  door(0x7da75016, 173.522, 60.0406, 18.0, 0.707107, -0.707107, 0, 2243),
  door(0x7da75029, 131.968, 125.458, 18.005, 1.0, 0.0, 0, 2243),
];
const EAST = 0x7da75016, SOUTH = 0x7da75013, WEST = 0x7da75014, NORTH = 0x7da75029, VENDOR = 0x7da75023;
const OUTSIDE = { x: 174.9, y: 60, z: 18.005 };
const haveDat = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const makeNav = async (lbx: number, lby: number, around: number): Promise<DungeonNav> => {
  const { buildLandblockWorld } = await import('./_harness/a9b4-world.ts');
  const { dungeonNav } = await import('./_harness/dungeonNav.ts');
  return dungeonNav(((lbx << 24) | (lby << 16)) >>> 0, { world: (await buildLandblockWorld(lbx, lby, { interiors: true, around }))({ slidingNormal: null }), bodySpeed: 8 });
};
const dats = () => ({ portal: openDat(DAT_PATHS.portal), cell: openDat(DAT_PATHS.cell) });

describe.skipIf(!haveDat)('Dryreach, outside its locked east gate', () => {
  let nav: DungeonNav; let host: DungeonHost | null = null;
  beforeAll(async () => { nav = await makeNav(0xda, 0x75, 2); }, 200_000);
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
  afterEach(() => { host?.dispose(); host = null; vi.useRealTimers(); });

  const make = (unlocked: number[] = []): DungeonHost => {
    const h = host = new DungeonHost(nav, dats(), LB, { fixtures: DOORS.map((d) => ({ ...d, locked: d.locked && !unlocked.includes(d.guid) })), serverMoveTo: true });
    // Their headings, as the client has them (main.ts doorFacing): each faces out of the town, so outside is its front.
    // Only the east one had one until 2026-12-26, which hid the second tour (BUG.agent-walk-locked-door-loop).
    for (const d of DOORS) if (d.wcid === GATE_WCID) h.object(d.guid)!.facing = doorFacing({ rw: d.quat.w, rx: 0, ry: 0, rz: d.quat.z });
    h.add({ guid: VENDOR, name: 'Rindelle the Shopkeeper', cell: 0xda75015d, x: 139.473, y: 39.0418, z: 18.005, itemType: 0x10, objectDescFlags: 0x200, useability: 32 } as never);
    h.add({ guid: 0x71000001, name: 'Square', cell: cellAt(150, 78), x: 150, y: 78, z: 18, itemType: 0x80 });
    h.add({ guid: 0x71000002, name: 'Smithy', cell: cellAt(129.6, 88.8), x: 129.6, y: 88.8, z: 18, itemType: 0x80 });
    return h;
  };
  const walk = async (h: DungeonHost, target: string | number, again = false, from = OUTSIDE) => {
    const t0 = h.t, n = h.sent.length;
    const r = await h.walkTarget(cellAt(from.x, from.y), from, target, { ownTimeout: true, maxMs: 600_000, sameApi: again });
    return { r, s: (h.t - t0) / 1000, uses: h.sent.slice(n).filter((l) => l.startsWith('use ')) };
  };
  const use = (g: number): string => `use ${g.toString(16)}`;

  it('a spot in the town: the gate tried first, then ended within half a minute, naming it, locked, and how it opens; again: at once', async () => {
    const h = make();
    const a = await walk(h, 'Smithy');
    expect(a.r.ok, h.traces.join('\n')).toBe(false);
    expect(a.uses).toEqual([use(EAST)]);
    expect(a.r.message).toMatch(/closed door 1 m W of you: Door #7da75016, which the walk couldn't open \(locked\)/);
    expect(a.r.message).toMatch(/tried from this side only: many locked doors open by hand from the other \(W\) side/);
    // The house doors behind the wall were never got to: not "tried".
    expect(a.r.message).not.toMatch(/tried the door/);
    expect(a.s).toBeLessThan(40);
    expect(h.traces.findIndex((l) => /did not open \(locked\)/.test(l))).toBeLessThan(6);
    const b = await walk(h, 'Smithy', true);
    expect(b.r.message).toMatch(/Door #7da75016, which the walk couldn't open \(locked\)/);
    expect(b.uses).toEqual([]);
    expect(b.s).toBeLessThan(3);
  }, 200_000);

  it('the vendor inside: round by each other gate, then ended naming them; the walk after that ends without the tour', async () => {
    const h = make();
    const a = await walk(h, VENDOR);
    expect(a.r.ok, h.traces.join('\n')).toBe(false);
    expect([...a.uses].sort()).toEqual([EAST, SOUTH, WEST, NORTH].map(use).sort());
    for (const g of [EAST, SOUTH, WEST, NORTH]) expect(a.r.message).toContain(`#${g.toString(16)}`);
    expect(a.r.message).toMatch(/which the walk couldn't open \(locked\)/);
    expect(a.s).toBeLessThan(120);
    const b = await walk(h, VENDOR, true);
    expect(b.r.message).toMatch(/Door #7da75016, which the walk couldn't open \(locked\)/);
    expect(b.uses).toEqual([]);
    expect(b.s).toBeLessThan(30);
  }, 200_000);

  it('another gate stands unlocked: round by it, in, and there', async () => {
    const h = make([SOUTH]);
    const { r, uses } = await walk(h, VENDOR);
    expect(r, h.traces.join('\n')).toMatchObject({ ok: true });
    expect(uses.slice(0, 2)).toEqual([use(EAST), use(SOUTH)]);
  }, 200_000);

  it('the gate unlocked: opened at once, and in', async () => {
    const h = make([EAST]);
    const { r, s, uses } = await walk(h, 'Square');
    expect(r, h.traces.join('\n')).toMatchObject({ ok: true });
    expect(uses).toEqual([use(EAST)]);
    expect(s).toBeLessThan(15);
  }, 200_000);

  it('the gate swings open two seconds after the Use: waited for, and in', async () => {
    const h = make([EAST]);
    const now = h.use;
    h.use = (g: number) => { if (g !== EAST) return now(g); h.sent.push(use(g)); setTimeout(() => { now(g); h.sent.pop(); }, 2000); return true; };
    const { r, uses } = await walk(h, 'Square');
    expect(r, h.traces.join('\n')).toMatchObject({ ok: true });
    expect(uses).toEqual([use(EAST)]);
  }, 200_000);

  it('somebody opens it from inside after it said locked: the walk goes in, now or on the next one', async () => {
    const h = make();
    await walk(h, 'Smithy');
    h.locked.delete(EAST);
    h.use(EAST);
    h.sent.length = 0;
    const { r, s, uses } = await walk(h, 'Square', true);
    expect(r, h.traces.join('\n')).toMatchObject({ ok: true });
    expect(uses).toEqual([]);
    expect(s).toBeLessThan(15);
  }, 200_000);

  // BUG.agent-walk-locked-door-loop: from a camp south of the town (8.7S 73.2E) a buy from the Archmage inside used all
  // four gates and stood at the east one 94 s in; the walk_to after it went round to three of them again.
  const CAMP = { x: 180, y: 108, z: 18 }, CAMP_CELL = cellAt(180, 108, 0xda740000);
  const ALL = [EAST, SOUTH, WEST, NORTH];
  const fromCamp = async (h: DungeonHost, target: string | number, again = false) => {
    const t0 = h.t, n = h.sent.length;
    const r = await h.walkTarget(CAMP_CELL, CAMP, target, { ownTimeout: true, maxMs: 600_000, sameApi: again });
    return { r, s: (h.t - t0) / 1000, uses: h.sent.slice(n).filter((l) => l.startsWith('use ')) };
  };

  it.each([['answered "The door is locked!"', false, 1], ['in silence, as the 1999 server does', true, 2]])('all four refused, %s, no looks: each tried once, and the next walk, from the last gate, uses none again', async (_n, silent, each) => {
    const h = make();
    h.silentLocks = silent;
    if (silent) Object.defineProperty(h, 'fallServer', { value: () => 'gdle' });
    const a = await fromCamp(h, VENDOR);
    expect(a.r.ok, h.traces.join('\n')).toBe(false);
    expect([...a.uses].sort()).toEqual(ALL.flatMap((g) => Array<string>(each).fill(use(g))).sort());
    // In front of the east gate's leaf, where the live body stood: behind the planes of the other three.
    const b = await walk(h, 'Square', true, { x: 174.2, y: 60, z: 18.005 });
    expect(b.uses, h.traces.join('\n')).toEqual([]);
    expect(b.r.message).toMatch(/Door #7da75016.*\(locked/);
    expect(b.s).toBeLessThan(30);
  }, 300_000);

  it('the server answers looks: no gate walked to at all, ended naming every locked one and where', async () => {
    const h = make();
    h.answerLockLooks();
    const a = await fromCamp(h, VENDOR);
    expect(a.r.ok, h.traces.join('\n')).toBe(false);
    expect(a.uses, h.traces.join('\n')).toEqual([]);
    for (const g of ALL) expect(a.r.message).toContain(`#${g.toString(16)}`);
    expect(a.r.message).toMatch(/locked as well: Door #7da750\d\d \(\d+ m [NSEW]+; locked\)/);
    expect(a.r.message).not.toMatch(/tried the door/);
    expect(a.r.message).not.toMatch(/tried from this side only/);
    // 134 s with the round of the gates; what is left is the walk up (12 s) and the searches, the jump one 18 s of them.
    expect(a.s, `${a.r.message}\n${h.traces.join('\n')}`).toBeLessThan(60);
  }, 300_000);

  it('the server answers looks and one gate is not locked: straight to that one, and in', async () => {
    const h = make([NORTH]);
    h.answerLockLooks();
    const { r, uses } = await fromCamp(h, VENDOR);
    expect(r, h.traces.join('\n')).toMatchObject({ ok: true });
    expect(uses[0]).toBe(use(NORTH));
    expect(uses.filter((u) => ALL.slice(0, 3).map(use).includes(u))).toEqual([]);
  }, 300_000);

  it('a key in the pack: a gate looked at and locked is still gone to, the key used on it, and in', async () => {
    const h = make();
    h.answerLockLooks();
    h.inv.push({ guid: 0x80020001, name: 'Dryreach Key', where: 'pack' } as never);
    const { r } = await walk(h, 'Square');
    expect(r, h.traces.join('\n')).toMatchObject({ ok: true });
    expect(h.sent).toContain(`usewith 80020001 ${EAST.toString(16)}`);
  }, 300_000);

  it('two keys, the first of no use: the second one opens it', async () => {
    const h = make();
    h.inv.push({ guid: 0x80020001, name: 'Vault Key', where: 'pack' } as never, { guid: 0x80020002, name: 'Dryreach Key', where: 'pack' } as never);
    const fits = h.useWithTarget;
    h.useWithTarget = (k: number, g: number) => {
      if (k === 0x80020002) return fits(k, g);
      h.sent.push(`usewith ${k.toString(16)} ${g.toString(16)}`);
      setTimeout(() => (h as unknown as { api: AgentApi }).api.pushChat("The key doesn't fit this lock."), 100);
      return true;
    };
    const { r } = await walk(h, 'Square');
    expect(r, h.traces.join('\n')).toMatchObject({ ok: true });
    expect(h.sent.filter((l) => l.startsWith('usewith'))).toEqual([`usewith 80020001 ${EAST.toString(16)}`, `usewith 80020002 ${EAST.toString(16)}`]);
  }, 300_000);

  it.each([['tried from outside', false], ['only looked at', true]])('from inside, a gate known locked (%s) is opened by hand from behind, and out', async (_n, looks) => {
    const h = make();
    if (looks) h.answerLockLooks();
    await walk(h, 'Smithy');
    h.add({ guid: 0x71000003, name: 'Camp', cell: cellAt(188, 60), x: 188, y: 60, z: 18, itemType: 0x80 });
    const { r, uses, s } = await walk(h, 'Camp', true, { x: 168, y: 60, z: 18.005 });
    expect(r, h.traces.join('\n')).toMatchObject({ ok: true });
    expect(uses).toEqual([use(EAST)]);
    expect(s).toBeLessThan(60);
  }, 300_000);

  it('unlocked since (a look says so), or ten minutes gone by: used again, and in', async () => {
    const h = make();
    h.answerLockLooks();
    expect((await walk(h, 'Smithy')).r.ok).toBe(false);
    h.locked.delete(EAST);
    h.t += 60_000;
    const a = await walk(h, 'Square', true);
    expect(a.r, h.traces.join('\n')).toMatchObject({ ok: true });

    host!.dispose();
    const g = make();
    expect((await walk(g, 'Smithy')).r.ok).toBe(false);
    g.locked.delete(EAST);
    g.t += 11 * 60_000;
    const b = await walk(g, 'Square', true);
    expect(b.r, g.traces.join('\n')).toMatchObject({ ok: true });
  }, 300_000);

  /** An action from outside the gate, with the time it took. */
  const act = async (h: DungeonHost, f: (api: AgentApi) => Promise<AgentResult>) => {
    const t0 = h.t;
    const r = await h.run(cellAt(OUTSIDE.x, OUTSIDE.y), OUTSIDE, f, { maxMs: 300_000 });
    return { r, s: (h.t - t0) / 1000 };
  };
  it('use of the vendor (ac_vendor walks so): answered in a use\'s time, naming a locked gate; nothing is sent to her through the wall', async () => {
    const h = make();
    const { r, s } = await act(h, (api) => api.use(VENDOR));
    expect(r.ok).toBe(false);
    expect(r.message, h.traces.join('\n')).toMatch(/Door #7da75016 \(\d+ m [NSEW]+; locked\)/);
    expect(s).toBeLessThan(50); // two gates found locked, and its 45 s: the same on a fast machine and a slow one
    expect(h.sent).not.toContain(use(VENDOR));
  }, 200_000);

  it('pick_up of something inside: the same', async () => {
    const h = make();
    h.add({ guid: 0x80010002, name: 'Ring', itemType: 0x8, cell: cellAt(150, 78), x: 150, y: 78, z: 18 });
    const { r, s } = await act(h, (api) => api.pickUp(0x80010002));
    expect(r.ok).toBe(false);
    expect(r.message, h.traces.join('\n')).toMatch(/Door #7da75016 .*locked/);
    expect(s).toBeLessThan(50);
  }, 200_000);
});

describe.skipIf(!haveDat)('the watchtower at 0xDB77001D', () => {
  let nav: DungeonNav; let host: DungeonHost | null = null;
  beforeAll(async () => { nav = await makeNav(0xdb, 0x77, 1); }, 200_000);
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
  afterEach(() => { host?.dispose(); host = null; vi.useRealTimers(); });

  it.each([['at its foot', 72, 107], ['under it', 80.5, 107]])('something at its top, 15 m up, from %s: climbed to and picked up', async (_n, x, y) => {
    const L = 0xdb770000, RING = 0x80010002, ring = { x: 83, y: 105, z: 47.2 };
    const h = host = new DungeonHost(nav, dats(), L, {});
    h.add({ guid: RING, name: 'Ring', itemType: 0x8, cell: cellAt(ring.x, ring.y, L), ...ring });
    const from: number[] = [];
    h.pickUp = (g: number) => {
      from.push(Math.hypot(ring.x - h.me.x, ring.y - h.me.y, ring.z - h.me.z));
      if (from.at(-1)! < 3) { h.objs.delete(g); h.inv.push({ guid: g, name: 'Ring', where: 'pack' } as never); }
      return true;
    };
    const t0 = h.t;
    const r = await h.run(cellAt(x as number, y as number, L), { x: x as number, y: y as number, z: 32 }, (api) => api.pickUp(RING));
    expect(r.ok, `${r.message}\n${h.traces.join('\n')}`).toBe(true);
    expect(from).toHaveLength(1);
    expect(h.t - t0).toBeLessThan(60_000);
  }, 200_000);
});
