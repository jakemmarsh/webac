/**
 * BUG.swinging-monster-left-behind (2026-12-26): a monster that swung at a moving player stood drawn where the swing
 * began, up to 19 m behind, while the server's copy ran along hitting them. Retail sticks ANY object to the target of a
 * StickToObject movement (MovementManager::unpack_movement @ 0x00524440 case 0, StickyManager @ 0x00555430), and ACE
 * relies on it: Monster_Tick.cs moves a sticking monster with UpdatePosition(false), so no position is sent.
 *
 * The shipped ServerObjectManager and RemotePhysicsObject, on ACE's movement bytes.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { DAT_PATHS, openDat } from './_harness/dat.ts';
import { AC1999_WORLD_RULES, CLASSIC_WORLD_RULES, EOR_WORLD_RULES } from '../packages/renderer/src/era/EraWorldRules.js';
import { ME, MOB, OTHER, X0, Y0, creatureWorld } from './_harness/creatureWorld.ts';

afterEach(() => vi.restoreAllMocks());

/** Contact: both radii (0.5 of the creature, 0.45 of the player) + STICKY_RADIUS. */
const HELD = 0.5 + 0.45 + 0.3;
function rig(rules = EOR_WORLD_RULES.sticky) {
  const w = creatureWorld();
  w.som.stickyRules = rules;
  const mob = w.spawn(MOB, 90 - HELD);
  const gap = (): number => Math.hypot(mob.physics!.pos.x - w.me.x, mob.physics!.pos.y - w.me.y);
  /** The player runs north, `v` m/s. */
  const run = (seconds: number, v = 7): void => { for (let i = 0; i < Math.round(seconds * 30); i++) { w.me.y += v / 30; w.tick(1 / 30); } };
  return { ...w, mob, gap, run };
}

describe('a swing holds the monster to a runner', () => {
  it('stays at their heels with no position from the server, facing them', () => {
    const r = rig();
    r.swing(ME);
    r.run(0.9);
    expect(r.gap()).toBeLessThan(HELD + 0.3);
    expect(r.mob.physics!.heading).toBeCloseTo(0, 1);
  });
  it('for a second, then stands until the next swing or chase', () => {
    const r = rig();
    r.swing(ME);
    r.run(3);
    expect(r.gap()).toBeGreaterThan(12);
    r.swing(ME);
    r.run(0.95, 1); // 20 m/s: its run rate 1 × 4 × 5
    expect(r.gap()).toBeLessThan(HELD + 0.3);
  });
  it('a movement without the flag lets go at once', () => {
    const r = rig();
    r.swing(ME);
    r.run(0.2);
    r.face(ME);
    expect(r.mob.physics!.stickyObjectId()).toBe(0);
  });
  it('and it follows another player or creature the same way, but nothing we do not know', () => {
    const r = rig();
    const other = r.spawn(OTHER, 96);
    r.swing(OTHER);
    r.tick(0.9);
    expect(other.physics!.pos.y - r.mob.physics!.pos.y).toBeCloseTo(0.5 + 0.5 + 0.3, 2);
    r.swing(0x80009999);
    expect(r.mob.physics!.stickyObjectId()).toBe(0);
  });
  it('a standing player is not moved in on: nothing changes', () => {
    const r = rig();
    r.swing(ME);
    r.tick(0.9);
    expect(r.gap()).toBeCloseTo(HELD, 3);
  });
});

describe('the pull is a step on the ground', () => {
  it('up a slope the monster stays on the land', () => {
    const r = rig();
    const land = (y: number): number => 10 + (y - (Y0 + 90)) * 0.4;
    r.som.setTerrainCollision({ getHeightAt: (_x: number, y: number) => land(y) } as never);
    r.mob.physics!.pos.z = land(r.mob.physics!.pos.y);
    r.swing(ME);
    r.run(0.9);
    expect(r.mob.physics!.pos.y).toBeGreaterThan(Y0 + 92);
    expect(r.mob.physics!.pos.z).toBeCloseTo(land(r.mob.physics!.pos.y), 2);
  });
  it('a wall in the way holds it', () => {
    const r = rig();
    const wall = Y0 + 91;
    r.mob.physics!.transition = (to) => (to.y > wall ? { x: to.x, y: wall, blocked: true, groundZ: null, onTerrain: true } as never : { x: to.x, y: to.y, blocked: false, groundZ: null, onTerrain: true } as never);
    r.swing(ME);
    r.run(0.9);
    expect(r.mob.physics!.pos.y).toBeLessThanOrEqual(wall + 1e-6);
  });
});

describe('nobody is dragged through a teleport', () => {
  it('the player teleports: whoever was stuck to them stays', () => {
    const r = rig();
    r.swing(ME);
    r.tick(0.1);
    r.me.y += 60;
    r.som.targetTeleported();
    const y = r.mob.physics!.pos.y;
    r.tick(0.9);
    expect(r.mob.physics!.pos.y).toBeCloseTo(y, 3);
  });
  it('another player teleports in sight: the same; and a monster that teleports itself lets go', () => {
    const r = rig();
    r.spawn(OTHER, 96);
    const jump = (guid: number, y: number): void => r.som.updatePosition({ guid, landblock: 0xA9B40017, x: 100, y, z: 10, rw: 1, rx: 0, ry: 0, rz: 0,
      velocityX: 0, velocityY: 0, velocityZ: 0, flags: 0x4, isGrounded: true, instanceSequence: 1, positionSequence: 9, teleportSequence: 2, forcePositionSequence: 1 } as never);
    r.swing(OTHER);
    jump(OTHER, 150);
    expect(r.mob.physics!.stickyObjectId()).toBe(0);
    r.swing(ME);
    expect(r.mob.physics!.stickyObjectId()).toBe(ME);
    jump(MOB, 20);
    expect(r.mob.physics!.stickyObjectId()).toBe(0);
    expect(r.mob.physics!.pos).toMatchObject({ x: X0 + 100, y: Y0 + 20 });
  });
});

describe('each era\'s own figures', () => {
  it('1 s at end of retail and Dark Majesty; 5 s at 20 m/s in 1999', () => {
    for (const [rules, seconds] of [[EOR_WORLD_RULES, 1], [CLASSIC_WORLD_RULES, 1], [AC1999_WORLD_RULES, 5]] as const) {
      const r = rig(rules.sticky);
      r.swing(ME);
      r.run(seconds - 0.1);
      expect(r.gap(), String(seconds)).toBeLessThan(HELD + 0.3);
      r.run(0.3);
      expect(r.mob.physics!.stickyObjectId()).toBe(0);
      vi.restoreAllMocks();
    }
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('a creature\'s own animation', () => {
  let portal: ReturnType<typeof openDat>;
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); });
  it('lets go when its swing ends (CMotionInterp::MotionDone @ 0x00527ec0)', () => {
    const r = rig();
    const som = r.som as unknown as { portalDb: unknown; tryInitAnimation(o: unknown): void; animatedObjects: Map<number, { motionManager: { onActionDone: (() => void) | null } }> };
    som.portalDb = portal;
    r.mob.motionTableId = 0x09000001;
    som.tryInitAnimation(r.mob);
    r.swing(ME);
    expect(r.mob.physics!.stickyObjectId()).toBe(ME);
    som.animatedObjects.get(MOB)!.motionManager.onActionDone!();
    expect(r.mob.physics!.stickyObjectId()).toBe(0);
  });
});
