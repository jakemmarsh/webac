/**
 * BUG.jump-through-ceiling — a high jump rose through the room's ceiling, flew over its wall and came down outside
 * every cell, where the floor search finds nothing and the body hung at its take-off height (z 0 over open air).
 *
 * Live evidence: Mountain Keep (landblock 0x01D2), end-of-retail local ACE, 2026-10-17 02:25–02:39Z, Claude Bulwark
 * (soldier.log): a drop planned from the corridor 0x01D202A2 at (86.6, −46.1, z 0) facing west "landed off the plan at
 * (75.8, −46.2, z 0.0)" — 10 m west of the corridor's west wall, in no cell — and every walk from there "landed" at
 * z 0 again: 9 of the session's 16 off-plan landings. The corridor is 3 m tall; the character's jump (Jump 400+,
 * about 4.9 m up) carried the head sphere through the ceiling because the airborne step moved the body spheres only
 * sideways at the feet height (OutdoorMovement airborne branch) and the only overhead check then, headroomClamp (removed
 * by BUG.jump-cut-under-storey), looked for a
 * storey's FLOOR above the head, which a plain ceiling is not. Above z 3 the corridor's walls end, so the sideways
 * step went over them. Retail sweeps every body sphere along the whole offset, vertical included
 * (CPhysicsObj::UpdateObjectInternal @ 005156b0 → CTransition::find_valid_position; ACE Physics/Animation/
 * Transition.cs FindTransitionalPosition), so the head hits the ceiling and the jump stops rising
 * (handle_all_collisions).
 *
 * Why offline differed: the agent's harness (tests/_harness/dungeonNav.ts) and the planner find the floor under a
 * point with getFloorHeight(…, Infinity) — any floor anywhere below — so the same flight "landed" on the closed room
 * 0x01D201F7 / the hall under 0x01D20293 at −6. The live frame's ground is interiorGroundY: a floor within 5 m, else
 * (only inside a registered cell) the nearest below, else the floor the body stood on (no geometry yet / a doorway
 * seam) — so outside every cell the body kept z 0.
 *
 * The live-frame driver (tests/_harness/liveFrames.ts) runs the shipped pieces in main.ts's frame order. The ceiling is
 * now the body's own 3-D transition (world/AirTransition.ts, BUG.airborne-hand-made-collision), as retail's.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { getJumpVelocity } from '@ac/shared';
import { simulateFlight } from '../packages/renderer/src/agent/jumpPlan.ts';
import type { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.ts';
import { DAT_PATHS } from './_harness/dat.ts';
import { dungeonNav, type DungeonNav } from './_harness/dungeonNav.ts';
import { liveFramesOver } from './_harness/liveFrames.ts';

const DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);

describe.skipIf(!DATS)('BUG.jump-through-ceiling — Mountain Keep (0x01D2), the live frame over the real cells (needs DAT files)', () => {
  const LB = 0x01d20000;
  const BX = 0x01 * 192, BY = 0xd2 * 192;
  const C = (c: number) => (LB | c) >>> 0;
  let nav: DungeonNav;
  let col: DungeonCollision;

  beforeAll(async () => {
    nav = await dungeonNav(LB, { statics: true, jumpSkill: 450 });
    col = nav.col;
  }, 120_000);
  const liveFrames = (at: Parameters<typeof liveFramesOver>[2], opts: Parameters<typeof liveFramesOver>[3]) => liveFramesOver(nav, LB, at, opts);

  // The 02:25:02Z drop: from (86.6, −46.1, z 0) in the 3 m corridor 0x01D202A2, facing west, running, power 0.85.
  const TAKE_OFF = { x: 86.6, y: -46.1, z: 0 };
  // A heading a degree off due west, as a live turn lands it (an exactly axial push straight into the wall keeps the
  // sliding normal from the first contact for the whole flight: OutdoorMovement.sweepTransition's adjust_offset).
  const HEADING = (269 * Math.PI) / 180;
  const westJump = () => ({ vx: 6 * Math.sin(HEADING), vy: 6 * Math.cos(HEADING), up: getJumpVelocity(0, 450, 0.85) });

  it('the corridor really is 3 m tall with nothing over it, and no cell west of its wall at z 0 (the void the body hung in)', () => {
    expect(col.findCellContaining(BX + TAKE_OFF.x, BY + TAKE_OFF.y, 0.48) >>> 0).toBe(C(0x2a2));
    expect(col.findCellContaining(BX + TAKE_OFF.x, BY + TAKE_OFF.y, 3.5)).toBe(0);
    expect(col.findCellContaining(BX + 75.8, BY - 46.2, 0.48)).toBe(0);
    // The head sphere (1.35 + 0.48 over the feet) meets the 3 m ceiling with the feet at 1.15.
    expect(nav.kit.ceiling!(BX + 86.5, BY + TAKE_OFF.y, 0, 5)).toBeCloseTo(1.15, 1);
    // A wall beside the body is no ceiling: pressed against the corridor's west wall, the rise is still 1.15.
    expect(nav.kit.ceiling!(BX + 86.07, BY + TAKE_OFF.y, 0, 5)).toBeCloseTo(1.15, 1);
    // Under the corridor's up portal (to 0x01D202A3) the rise goes on into the room above.
    expect(nav.kit.ceiling!(BX + 88, BY - 50, 0, 5) ?? 5).toBeGreaterThan(3);
  });

  it('with the ceiling: the head stops under it, the wall holds, and the body lands back on the corridor floor', () => {
    const r = liveFrames(TAKE_OFF, { jump: westJump() });
    expect(r.peak).toBeLessThan(1.2);
    expect(r.minX).toBeGreaterThan(85.4); // never past the corridor's west wall
    expect(r.landed).toBe(true);
    expect(r.z).toBeCloseTo(0, 2);
    expect(r.cell).toBe(C(0x2a2));
  });

  it('a gentle walking jump off the pit\'s ledge (0x01D202A6 → the air cell 0x01D202A7) falls to the floor below, not hanging at the ledge', () => {
    // (Walking off it is refused: an EdgeSlide body is held at a dungeon ledge, CTransition::edge_slide; it jumps off.)
    expect(col.findCellContaining(BX + 90, BY - 64.5, 0.48) >>> 0).toBe(C(0x2a6));
    const r = liveFrames({ x: 90, y: -64.5, z: 0 }, { jump: { vx: 0.05, vy: -3.12, up: getJumpVelocity(0, 450, 0.15) }, seconds: 5 });
    expect(r.landed).toBe(true);
    expect(r.z).toBeLessThan(-5.5); // down at least a storey
    const floor = col.getFloorHeight(BX + r.x, BY + r.y, r.z + 0.05, 0.2);
    expect(floor).not.toBeNull();
    expect(r.z).toBeCloseTo(floor!, 1); // standing on a real floor
    expect(r.cell).not.toBe(0);
  });

  it('a high jump off that ledge into the pit falls to the floor below too (the ceiling check never holds a falling body)', () => {
    const r = liveFrames({ x: 90, y: -62, z: 0 }, { jump: { vx: 0.1, vy: -8, up: getJumpVelocity(0, 450, 0.85) }, seconds: 5 });
    expect(r.landed).toBe(true);
    expect(r.z).toBeLessThan(-5.5);
    expect(r.cell).not.toBe(0);
  });

  it('the planner flies the same jump with the ceiling: it lands back in the corridor, not on the −6 floor 14 m west', () => {
    const l = westJump();
    const from = { x: BX + TAKE_OFF.x, y: BY + TAKE_OFF.y, z: 0 };
    const withCeiling = simulateFlight(nav.kit, from, l.vx, l.vy, l.up)!;
    expect(withCeiling.x - BX).toBeGreaterThan(85.4);
    expect(withCeiling.z).toBeCloseTo(0, 2);
    const live = liveFrames(TAKE_OFF, { jump: westJump(), coast: true });
    expect(Math.hypot(withCeiling.x - BX - live.x, withCeiling.y - BY - live.y)).toBeLessThan(0.05);
  });
});

