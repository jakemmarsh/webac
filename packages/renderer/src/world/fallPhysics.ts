/**
 * GAP.7 — falling physics decisions (client side).
 *
 * ACE computes falling damage entirely server-side
 * (Player_Move.cs:247 HandleFallingDamage, fired from the physics
 * engine's environment collision — WeenieObject.cs:236), but its physics
 * only integrates a fall while the client reports NOT-in-contact
 * (Player.LastContact, set from the AutonomousPosition/MoveToState
 * contact byte). The client therefore has to genuinely fall: keep an
 * absolute feet height while airborne, and lose contact when the ground
 * drops out from underfoot.
 */

/**
 * The human player SetupModel (0x02000001) StepDownHeight from portal.dat.
 * ACE's transition system keeps an object in contact only when a walkable
 * is found within StepDownHeight below the sphere while moving
 * (Transition.cs:462 StepDown; ObjectInfo.cs:47 pulls the value from the
 * Setup). Ground further below than this in one movement step means
 * contact is lost — the player falls rather than snaps down.
 *
 * ACE computes this per-character as `Setup._dat.StepDownHeight * Scale.Z`
 * (PartArray.cs:240) — it genuinely differs by heritage (e.g. Olthoi
 * 0x02001a21 = 0.942, OlthoiAcid 0x02001a20 = 2.0). This human value is
 * only the fallback default for callers that haven't resolved the local
 * player's real SetupModel yet — see BUG.fall-detection-step-down-height-
 * hardcoded-human's fix in main.ts (playerStepDownHeight).
 */
export const PLAYER_STEP_DOWN_HEIGHT = 1.5;

/**
 * BUG.fall-detection-step-down-height-hardcoded-human — the real
 * per-character ground-contact threshold: `Setup.StepDownHeight * Scale.Z`
 * (ACE PartArray.cs:240 GetStepDownHeight), not the human-only
 * PLAYER_STEP_DOWN_HEIGHT constant. Falls back to the human default when
 * the caller hasn't resolved the player's real SetupModel yet (e.g. before
 * the first CreateObject arrives).
 */
export function resolvePlayerStepDownHeight(
  setup: { stepDownHeight: number } | null | undefined,
  scaleZ: number,
): number {
  return setup ? setup.stepDownHeight * scaleZ : PLAYER_STEP_DOWN_HEIGHT;
}

/**
 * TRUE when a grounded player moving onto `groundY` should transition to
 * falling. `prevFeetY` is the feet height of the last frame that had solid
 * ground under it (null right after teleports/corrections — no basis for a
 * delta), `groundY` the ground under the new position (null = not loaded).
 */
export function losesContact(
  prevFeetY: number | null,
  groundY: number | null,
  stepDownHeight: number = PLAYER_STEP_DOWN_HEIGHT,
): boolean {
  return prevFeetY !== null && groundY !== null && prevFeetY - groundY > stepDownHeight;
}

/**
 * AGENT.walk-drops-jumps — where an airborne body's collision and floor search
 * start: its feet, not the ground under it. Retail moves a jumping body's
 * spheres where the body is (every transition, airborne or not, starts from
 * the object's own position: CPhysicsObj::UpdateObjectInternal @ 005156b0), so
 * a jump clears the far side of a gap and the side of a platform once the
 * feet are above them. Placing the spheres on the floor below (the pit's
 * bottom) stopped every gap jump at the pit's far wall, and a floor search
 * from there never found the far ledge.
 */
export function airborneReferenceY(airborne: boolean, airborneBaseY: number, offsetY: number, groundY: number): number {
  return airborne ? airborneBaseY + offsetY : groundY;
}
