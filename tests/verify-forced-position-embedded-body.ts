/**
 * BUG.forced-position-embedded-body + AGENT.self-is-the-body (2026-12-20).
 *
 * Report (prod, an end-of-retail ACE fork that forces the player's position on stairs; Rithwic's jeweler, landblock
 * 0xC98C): after a sale the character stood in cell 0xC98C0109, 3.3 m from the jeweler (#7C98C010 at local (112.93,
 * 173.36)), 8.5 m from Door #7C98C001 (111.8, 181.41) and 9.1 m from Door #7C98C002 (107.31, 176.46): local
 * (116.14, 174.10), on the shop's staircase (static Setup 0x020001B4 at (115.8, 173.7): treads x 115.25–116.6 rising
 * south from z 22 at y 175 to z 25 at y 172, along the room's east wall at x 116.6). Every walk from there ended "walls
 * within 1.5 m all round". Just before, a walk to that door had answered "arrived (0.9 m from Door)" and the next look
 * had the character back on the stairs: the server had set it down there.
 *
 * Cause (the real cells, below): the snap of a forced position put the body at the server's x / y at the height of the
 * centre-point floor search, the tread's plane under the centre (22.94 at y 174.1). The feet sphere rests 0.21 m above
 * that on a 46° stair (23.15), so the body sat inside the slope; getBodyFloorHeight keeps that height while it stands,
 * and the movement collision refuses every step from it but one straight up the stairs, and that too in the wall's
 * margin (x ≥ 116.14). Under the tread (z 22) it refuses them all.
 *
 * Fix: DungeonCollision.findBodyPlacement (retail's blip placement, CTransition::find_placement_position @ 0x0050c170)
 * through world/ForcedPlacement.ts in applyServerPositionCorrection's snap; and the agent reads its own place from the
 * body this frame (AgentApi.selfNow), not the last position sent.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { planPath, type NavPoint, type NavProbe } from '../packages/renderer/src/agent/navPlanner.ts';
import { placeForcedBody, type BodyPlacer } from '../packages/renderer/src/world/ForcedPlacement.ts';
import type { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { DAT_PATHS } from './_harness/dat.ts';

describe('(no DAT) placeForcedBody: the caller\'s ground rule against the collision\'s placement', () => {
  const rule = (y: number | null) => () => y;
  const placer = (p: ReturnType<BodyPlacer['findBodyPlacement']>): BodyPlacer => ({ findBodyPlacement: () => p });

  it('no collision, or no placement there: the rule\'s ground at the server\'s spot', () => {
    expect(placeForcedBody(null, rule(22), 10, 20, 22.3, 0.6)).toEqual({ x: 10, z: 20, groundY: 22, placed: 'none' });
    expect(placeForcedBody(placer(null), rule(null), 10, 20, 22.3, 0.6)).toEqual({ x: 10, z: 20, groundY: null, placed: 'none' });
  });

  it('the placement is asked from the rule\'s ground (the server\'s height where the rule has none)', () => {
    const asked: number[] = [];
    const p: BodyPlacer = { findBodyPlacement: (_x, _z, feetY) => { asked.push(feetY); return null; } };
    placeForcedBody(p, rule(22.94), 10, 20, 23.15, 0.6);
    placeForcedBody(p, rule(null), 10, 20, 23.15, 0.6);
    expect(asked).toEqual([22.94, 23.15]);
  });

  it('a seat above the rule\'s ground (a slope under the centre) is taken; the same height changes nothing', () => {
    expect(placeForcedBody(placer({ x: 10, z: 20, y: 23.147, moved: false }), rule(22.938), 10, 20, 23.1, 0.6))
      .toEqual({ x: 10, z: 20, groundY: 23.147, placed: 'seat' });
    expect(placeForcedBody(placer({ x: 10, z: 20, y: 22, moved: false }), rule(22), 10, 20, 22, 0.6).placed).toBe('none');
  });

  it('a seat under the rule\'s ground is another floor (a cellar under the lawn): never taken', () => {
    expect(placeForcedBody(placer({ x: 10, z: 20, y: 49.5, moved: false }), rule(50), 10, 20, 50, 0.6)).toEqual({ x: 10, z: 20, groundY: 50, placed: 'none' });
    // …nor a moved one that lands under the rule's ground at its own spot.
    const r = placeForcedBody(placer({ x: 10.4, z: 20, y: 49.5, moved: true }), rule(50), 10, 20, 50, 0.6);
    expect(r).toEqual({ x: 10, z: 20, groundY: 50, placed: 'none' });
  });

  it('a body that did not fit is moved to the placement\'s spot', () => {
    expect(placeForcedBody(placer({ x: 9.6, z: 20.2, y: 22, moved: true }), rule(22), 10, 20, 22, 0.6))
      .toEqual({ x: 9.6, z: 20.2, groundY: 22, placed: 'moved' });
  });
});

/** A host whose self() is the last frame SENT (as main.ts's), the body somewhere else this frame. */
class SentSelfHost extends FakeHost {
  sentAt = { x: this.me.x, y: this.me.y, z: this.me.z };
  constructor() {
    super();
    const base = this.self;
    this.self = () => ({ ...base()!, ...this.sentAt });
    this.bodyPosition = () => ({ cell: this.me.cell, x: this.me.x, y: this.me.y, z: this.me.z });
  }
}

describe('(no DAT) the agent measures from the body this frame, not the last position sent', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it('a look and the collision probe start at the body', () => {
    const host = new SentSelfHost();
    host.wall = () => false;
    host.sentAt = { x: 80, y: 20, z: 94 };
    host.me.x = 86; host.me.y = 28; host.me.z = 95.5;
    const api = new AgentApi(host);
    const me = api.self()!;
    expect(me.pos.z).toBeCloseTo(95.5, 6);
    const from: NavPoint[] = [];
    Object.defineProperty(host, 'navProbe', { value: (f: NavPoint, to: { x: number; y: number }) => { from.push(f); return { x: to.x, y: to.y, z: f.z }; } });
    api.probeFromHere({ x: 0, y: 0 }, true);
    expect(from[0].z).toBeCloseTo(95.5, 6);
    // 6 m east and 8 m north of the sent frame, in global metres.
    const sentProbe: NavPoint[] = [];
    const stale = new FakeHost();
    stale.me.x = 80; stale.me.y = 20;
    Object.defineProperty(stale, 'navProbe', { value: (f: NavPoint, to: { x: number; y: number }) => { sentProbe.push(f); return { x: to.x, y: to.y, z: f.z }; } });
    new AgentApi(stale).probeFromHere({ x: 0, y: 0 }, true);
    expect(from[0].x - sentProbe[0].x).toBeCloseTo(6, 6);
    expect(from[0].y - sentProbe[0].y).toBeCloseTo(8, 6);
  });

  it('"arrived" is the body\'s distance: a body the server set back 8 m is not at the door the last sent frame stood by', async () => {
    const host = new SentSelfHost();
    host.wall = () => false;
    host.add({ guid: 0x7c98c001, name: 'Chest', itemType: 0x200, x: 80, y: 30, z: 94 });
    // The last frame sent: 0.9 m from it. The body: 8.9 m from it.
    host.sentAt = { x: 80, y: 29.1, z: 94 };
    host.me.x = 80; host.me.y = 21.1;
    const api = new AgentApi(host);
    let done: { ok: boolean; message: string } | undefined;
    void api.walkTo('Chest').then((r) => { done = r; });
    await Promise.resolve();
    api.tick();
    await Promise.resolve();
    // Not "arrived" at the first look (the sent frame is within reach): the walk is under way from the body.
    expect(done).toBeUndefined();
    for (let t = 0; t < 30_000 && done === undefined; t += 100) { run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
    expect(done!.ok, done!.message).toBe(true);
    expect(done!.message).toMatch(/^arrived/);
    expect(Math.hypot(host.me.x - 80, host.me.y - 30)).toBeLessThan(2.5);
  });

  it('a host with no bodyPosition: self() is the body, as before', () => {
    const host = new FakeHost();
    host.me.x = 81; host.me.y = 22; host.me.z = 94;
    expect(new AgentApi(host).self()!.pos.z).toBeCloseTo(94, 6);
  });
});

const haveDat = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);

describe.skipIf(!haveDat)('the real Rithwic jeweler\'s shop (0xC98C0109): a body set down on its staircase', () => {
  const BX = 0xc9, BY = 0x8c, OX = BX * 192, OY = BY * 192;
  const SHOP = 0xc98c0109;
  /** The reported spot (3.3 m from the jeweler, 8.5 / 9.1 m from the two doors). */
  const SPOT = { x: 116.14, y: 174.1 };
  /** The tread's plane under the spot's centre, and where the feet sphere rests on it. */
  const PLANE = 22.938, CONTACT = 23.147;
  /** Inside the shop by Door #7C98C001 (111.8, 181.41). */
  const DOOR_AT = { x: OX + 111.8, y: OY + 180.2 };
  let dc: DungeonCollision;
  let ruleGround: (x: number, z: number, fromY: number) => number | null;
  /** main.ts navProbe over the real collision, in `stepLen` sub-steps (a slow character's 60 Hz run frame: 0.07 m). */
  let probeAt: (stepLen: number) => NavProbe;
  let fits: (x: number, y: number, feetY: number) => boolean;
  let api: AgentApi;

  beforeAll(async () => {
    const { buildLandblockWorld } = await import('./_harness/a9b4-world.ts');
    const og = await import('../packages/renderer/src/world/outdoorGround.ts');
    const { stepPlayerMovement } = await import('../packages/renderer/src/player/OutdoorMovement.ts');
    const base = (await buildLandblockWorld(BX, BY, { interiors: true }))({ slidingNormal: null });
    dc = base.outdoorCollision as DungeonCollision;
    const cellAt = (a: number, b: number, f: number): number => dc.findCellContaining(a, b, f + dc.lowerSphereHeight);
    const landReachable = (a: number, b: number, f: number): boolean => dc.reachesLandCells(a, b, f);
    const terrainHeight = (a: number, b: number): number | null => base.terrain.getHeightAt(a, b);
    // main.ts outdoorGroundSources (the snap's rule) and playerGroundSources (the body's floor follow).
    const centre = { terrainHeight, floorHeight: (a: number, b: number, y: number, m?: number, f?: number) => dc.getFloorHeight(a, b, y, m, f), cellAt, landReachable };
    const body = { terrainHeight, floorHeight: (a: number, b: number, y: number, m?: number, f?: number) => dc.getBodyFloorHeight(a, b, y, base.stepDownHeight, m, f), cellAt, landReachable };
    ruleGround = (x, z, fromY) => og.outdoorGroundY(centre, x, z, fromY);
    probeAt = (stepLen) => (from, to) => {
      const services = { ...base, slide: { slidingNormal: null } };
      const n = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / stepLen));
      let x = from.x, z = from.y, floorY = from.z;
      for (let i = 1; i <= n; i++) {
        const tx = from.x + ((to.x - from.x) * i) / n, tz = from.y + ((to.y - from.y) * i) / n;
        const step = stepPlayerMovement({ x, z, floorY, inDungeon: false, airborne: false, slideVelocity: null }, tx - x, tz - z, 1 / 60, services);
        const g = og.traceGroundAlongPath((a, b, y) => og.outdoorGroundY(body, a, b, y, { fallbackY: floorY }), x, z, step.x, step.z, og.floorSearchFromY(null, floorY, dc.lastStepUp ?? 0), dc.transitionSphereRadius);
        if (g === null || floorY - g > base.stepDownHeight + 0.05) break;
        const moved = Math.hypot(step.x - x, step.z - z);
        x = step.x; z = step.z; floorY = g;
        if (moved < stepLen * 0.07) break;
      }
      return { x, y: z, z: floorY };
    };
    fits = (x, y, feetY) => dc.stepDownContact(OX + x, OY + y, feetY + 0.01, base.stepDownHeight)?.fits ?? false;
    api = new AgentApi(new FakeHost());
  }, 180_000);

  const at = (x: number, y: number, z: number): NavPoint => ({ x: OX + x, y: OY + y, z });
  /** How many of the eight compass ways go 1.5 m or more (AgentApi.openWays' own rule and wording). */
  const ways = (stepLen: number, here: NavPoint): string => api.openWays(probeAt(stepLen), here);

  it('the spot is on the staircase in the shop cell: the tread 0.94 m over the floor, the feet sphere resting 0.21 m over the tread', () => {
    expect(dc.findCellContaining(OX + SPOT.x, OY + SPOT.y, CONTACT + dc.lowerSphereHeight)).toBe(SHOP);
    const planes = dc.floorPlanesAt(OX + SPOT.x, OY + SPOT.y).map((p) => p.y).sort((a, b) => a - b);
    expect(planes[0]).toBeCloseTo(22, 2);
    expect(planes[1]).toBeCloseTo(PLANE, 2);
    // The centre-point search from the server's height answers the plane; the body's own step down, the contact.
    expect(ruleGround(OX + SPOT.x, OY + SPOT.y, CONTACT)).toBeCloseTo(PLANE, 2);
    expect(dc.getBodyFloorHeight(OX + 115.9, OY + SPOT.y, CONTACT, 0.6)).toBeCloseTo(CONTACT, 2);
    // …and seated at the plane it stays there, frame after frame.
    expect(dc.getBodyFloorHeight(OX + 115.9, OY + SPOT.y, PLANE, 0.6)).toBeCloseTo(PLANE, 2);
  });

  it('the bug: a body the old snap seated at the tread\'s plane, or under the tread, is all but walled in', () => {
    // In the wall's margin (x 116.2: 0.40 m from the east wall), sunk to the plane: only up the stairs, along the wall.
    // (ACE's port holds that body but for SW, tools/ace-physics-harness `runs`: it pins a wedged start, ours lets it out.)
    expect(ways(0.07, at(116.2, SPOT.y, PLANE))).not.toMatch(/\b(N|NE|NW|W|E) /);
    // Mid-stair, sunk to the plane: only up the stairs (S, SE), nothing toward either door.
    const mid = ways(0.07, at(115.9, SPOT.y, PLANE));
    expect(mid).not.toMatch(/\b(N|NE|NW|W|E|SW) /);
    // Under the tread, on the room's floor: nothing at all.
    for (const x of [115.9, SPOT.x, 116.2]) expect(ways(0.07, at(x, SPOT.y, 22)), `x ${x}`).toBe('none: walls within 1.5 m all round');
    for (const x of [115.9, SPOT.x]) expect(ways(0.15, at(x, SPOT.y, 22)), `x ${x}`).toBe('none: walls within 1.5 m all round');
  });

  it('placement seats a body on the stair at the contact, whatever height under it the server named', () => {
    dc.setBodyCell(SHOP);
    for (const z of [PLANE, PLANE + 0.1, CONTACT]) {
      const p = dc.findBodyPlacement(OX + 115.9, OY + SPOT.y, z, 0.6)!;
      expect(p.moved, `z ${z}`).toBe(false);
      expect(p.y, `z ${z}`).toBeCloseTo(CONTACT, 2);
    }
    // Through the snap's own rule: the server's height → the rule's plane → the contact.
    const seat = placeForcedBody(dc, ruleGround, OX + 115.9, OY + SPOT.y, CONTACT, 0.6);
    expect(seat.placed).toBe('seat');
    expect(seat.groundY!).toBeCloseTo(CONTACT, 2);
    // From there the ways are open, and a way to the door is found.
    const here = at(115.9, SPOT.y, seat.groundY!);
    expect(ways(0.07, here)).toMatch(/\bNW? \d/);
    const plan = planPath(probeAt(0.07), here, DOOR_AT, { spacing: 0.5, margin: 12, maxNodes: 6000, within: 1 });
    expect(plan.status).toBe('found');
  }, 120_000);

  it('placement moves a body out of the wall\'s margin and from under the tread to the nearest spot it fits, in the shop', () => {
    dc.setBodyCell(SHOP);
    for (const [x, z] of [[SPOT.x, CONTACT], [116.2, PLANE], [116.3, CONTACT], [SPOT.x, 22], [115.9, 22], [116.2, 22]] as const) {
      const seat = placeForcedBody(dc, ruleGround, OX + x, OY + SPOT.y, z, 0.6);
      const tag = `(${x}, ${SPOT.y}, ${z})`;
      expect(seat.placed, tag).toBe('moved');
      const lx = seat.x - OX, ly = seat.z - OY;
      expect(Math.hypot(lx - x, ly - SPOT.y), tag).toBeLessThan(1.4);
      expect(dc.findCellContaining(seat.x, seat.z, seat.groundY! + dc.lowerSphereHeight), tag).toBe(SHOP);
      expect(fits(lx, ly, seat.groundY!), tag).toBe(true);
      const here = { x: seat.x, y: seat.z, z: seat.groundY! };
      expect(ways(0.07, here), tag).not.toBe('none: walls within 1.5 m all round');
      const plan = planPath(probeAt(0.07), here, DOOR_AT, { spacing: 0.5, margin: 12, maxNodes: 6000, within: 1 });
      expect(plan.status, tag).toBe('found');
    }
  }, 240_000);

  it('the other way: a body that fits stays where the server put it, and no placement crosses a wall or leaves the building', () => {
    // Open floor in every room of the building, both storeys: unchanged.
    for (const [x, y, z] of [[112, 176, 22], [113.9, 174.1, 22], [109, 177, 22], [107.5, 173.5, 22], [113, 177, 25], [108.8, 172, 25]] as const) {
      const cell = dc.findCellContaining(OX + x, OY + y, z + dc.lowerSphereHeight);
      expect(cell, `(${x}, ${y}, ${z})`).not.toBe(0);
      dc.setBodyCell(cell);
      const seat = placeForcedBody(dc, ruleGround, OX + x, OY + y, z, 0.6);
      expect(seat, `(${x}, ${y}, ${z})`).toEqual({ x: OX + x, z: OY + y, groundY: ruleGround(OX + x, OY + y, z), placed: 'none' });
    }
    // Every spot of the two storeys' floors, 0.3 m apart: a placement ends in the spot's own cell or one its portals
    // lead to, on that storey, where the body fits; a spot outside every room is left alone or stays outside.
    let movedN = 0;
    for (const z of [22, 25]) {
      for (let y = 170.3; y <= 181.3; y += 0.3) {
        for (let x = 106.1; x <= 116.5; x += 0.3) {
          const cell = dc.findCellContaining(OX + x, OY + y, z + dc.lowerSphereHeight);
          dc.setBodyCell(cell);
          const p = dc.findBodyPlacement(OX + x, OY + y, z, 0.6);
          if (!p || !p.moved) continue;
          movedN++;
          const tag = `(${x.toFixed(1)}, ${y.toFixed(1)}, ${z})`;
          const to = dc.findCellContaining(p.x, p.z, p.y + dc.lowerSphereHeight, cell);
          if (cell === 0) { expect(to, tag).toBe(0); continue; }
          const near = [cell, ...(dc.cellNeighbors(cell) ?? [])];
          expect(near, tag).toContain(to);
          expect(Math.hypot(p.x - OX - x, p.z - OY - y), tag).toBeLessThanOrEqual(4 + 1e-6);
          expect(Math.abs(p.y - z), tag).toBeLessThan(0.6 + 0.25);
          expect(fits(p.x - OX, p.z - OY, p.y), tag).toBe(true);
        }
      }
    }
    expect(movedN).toBeGreaterThan(50);
    // On the open terrain outside (no BSP walkable under the body): no placement, the terrain rule stands.
    dc.setBodyCell(0);
    expect(dc.findBodyPlacement(OX + 60, OY + 100, ruleGround(OX + 60, OY + 100, 30) ?? 30, 0.6)).toBeNull();
  }, 240_000);

  it('a walk down the stairs along the wall never sinks: the body\'s own floor follow keeps the contact', () => {
    // The player's own frames (one sliding normal kept), 0.1 m each, heading 20° east of north into the wall.
    const p = probeAt(0.1);
    const end = p(at(115.9, 171.6, 25), { x: OX + 115.9 + Math.sin(20 * Math.PI / 180) * 2.8, y: OY + 171.6 + Math.cos(20 * Math.PI / 180) * 2.8 })!;
    // ACE's port (tools/ace-physics-harness, `runs`) ends these 28 steps at y 173.79. This probe ends at the first held step.
    expect(end.y - OY).toBeGreaterThan(172);
    const plane = dc.floorPlanesAt(end.x, end.y).map((q) => q.y).filter((y) => y > 22.05 && y < 24.95).sort((a, b) => a - b)[0];
    expect(end.z - plane).toBeGreaterThan(0.15);
    expect(ways(0.07, end)).not.toBe('none: walls within 1.5 m all round');
    dc.setBodyCell(SHOP);
    expect(placeForcedBody(dc, ruleGround, end.x, end.y, end.z, 0.6).placed).not.toBe('moved');
  });
});
