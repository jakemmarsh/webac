/**
 * BUG.forced-position-embedded-body — where the player's body stands after the server forces its position (a blip:
 * the ObjectForcePosition stamp advanced; main.ts applyServerPositionCorrection's snap).
 *
 * Report (prod, an end-of-retail ACE fork that forces positions on stairs; Rithwic's jeweler, cell 0xC98C0109,
 * 2026-12-20): an agent's walk to the door answered "arrived", the next look had the character back on the shop's
 * staircase (Setup 0x020001B4, rising south along the east wall), and from there every walk ended "walls within 1.5 m
 * all round". The snap put the body at the server's x / y and at the height of the centre-point floor search: on a 46°
 * stair that is the tread's plane under the centre, 0.21 m below where the feet sphere rests on it, so the sphere sat
 * inside the slope and the movement collision refused every step but one straight up the stairs (and that one too
 * within 0.48 m of the wall); under a tread, or inside a wall's margin, it refused all of them.
 *
 * Retail never leaves a blipped body like that: SmartBox::BlipPlayer @ 0x00453940 → CPhysicsObj::SetPositionSimple
 * @ 0x005162b0 (Teleport | Slide) → CTransition::find_placement_position @ 0x0050c170 seats the spheres on the contact
 * plane, at the nearest spot round the server's where they fit (DungeonCollision.findBodyPlacement).
 */

/** The collision world's part (DungeonCollision.findBodyPlacement). */
export interface BodyPlacer {
  findBodyPlacement(worldX: number, worldZ: number, feetY: number, stepDownHeight: number): { x: number; z: number; y: number; moved: boolean } | null;
}

export interface ForcedPlacement {
  x: number;
  z: number;
  /** The ground under the body (its feet), or null when the caller's rule found none. */
  groundY: number | null;
  /** The placement changed the caller's rule: `seat` = the height alone, `moved` = the spot too. */
  placed: 'none' | 'seat' | 'moved';
}

/** A seat this far under the caller's own ground is another floor (a cellar under the lawn), never the body's. */
const PLACEMENT_BELOW_SLACK = 0.05;

/**
 * The spot and ground of a body the server set down at (worldX, worldZ, serverZ). `ruleGroundY(x, z, fromY)` is the
 * caller's ground rule (outdoors: outdoorGroundY, the terrain against the BSP floors; a dungeon: the server's height),
 * which stands wherever the collision has no placement, and a placement never puts the body below it.
 */
export function placeForcedBody(
  placer: BodyPlacer | null,
  ruleGroundY: (worldX: number, worldZ: number, fromY: number) => number | null,
  worldX: number, worldZ: number, serverZ: number, stepDownHeight: number,
): ForcedPlacement {
  const rule = ruleGroundY(worldX, worldZ, serverZ);
  const stay: ForcedPlacement = { x: worldX, z: worldZ, groundY: rule, placed: 'none' };
  const p = placer?.findBodyPlacement(worldX, worldZ, rule ?? serverZ, stepDownHeight) ?? null;
  if (!p) return stay;
  if (!p.moved) {
    if (rule !== null && p.y < rule - PLACEMENT_BELOW_SLACK) return stay;
    return rule !== null && Math.abs(p.y - rule) < 1e-6 ? stay : { x: worldX, z: worldZ, groundY: p.y, placed: 'seat' };
  }
  const there = ruleGroundY(p.x, p.z, p.y);
  if (there !== null && p.y < there - PLACEMENT_BELOW_SLACK) return stay;
  return { x: p.x, z: p.z, groundY: p.y, placed: 'moved' };
}
