/**
 * BUG.outdoor-arrival-stale-feet-height — the feet height a server placement leaves, until a frame has found the
 * ground under it.
 *
 * The frame loop keeps the floor under the body (`lastGroundY`) and every position sent reads it. A placement
 * (world entry, a teleport arrival, a recreate, a mode-changing blip) happens between frames, and an input's
 * MoveToState can go out before the next frame runs, or while the destination's terrain is not there yet. The
 * outdoor arrival left the floor of the place the player came from, so that MoveToState carried the old height at the
 * new x / y; the AC1999 server answers a MoveToState 10 m or more from its copy with a forced position
 * (reference/ac1999/Server/Source/ClientEvents.cpp, the MoveToState handler's distance check), and prod showed it
 * (2026-12-22, `portal_unasked_move via=blip mtsDist=22 mtsDz=-22 mtsVia=event mtsFirst=true`).
 *
 * Retail's body has one position, set by the placement itself, so it has no such gap; ours keeps the height apart
 * from x / y, and this is where the two are kept together across a placement.
 *
 * One rule, for every era: while an outdoor arrival is unresolved (`pendingArrivalZ`, cleared by the first frame that
 * finds ground under it), the body's height is the arrival's own. Interior arrivals seed the floor itself (the
 * server's z) and carry no pending height.
 */

export interface FeetHeightState {
  /** The body is off the ground (a jump or a fall): its height is absolute. */
  airborne: boolean;
  /** Feet height the jump or fall started from. */
  airborneBaseY: number;
  /** Height above the base (airborne) or the ground (0 on the ground). */
  offsetY: number;
  /** The floor under the body as the last frame found it, or as the last placement seeded it. */
  lastGroundY: number;
  /** The server's z of an outdoor arrival no frame has resolved against the ground yet; null = none. */
  pendingArrivalZ: number | null;
}

/** Feet height of a body the server placed at origin height `z` (the origin rests `originRest` above the floor). */
export function arrivalFeetY(z: number, originRest: number): number {
  return z - originRest;
}

/**
 * The body's current absolute feet height: what a position sent now reports (MovementSync adds originRest).
 * In the air the absolute jump / fall height; with an arrival unresolved the arrival's own; else the floor.
 */
export function currentFeetHeight(s: FeetHeightState, originRest: number): number {
  if (s.airborne) return s.airborneBaseY + s.offsetY;
  if (s.pendingArrivalZ !== null) return arrivalFeetY(s.pendingArrivalZ, originRest);
  return s.lastGroundY + s.offsetY;
}

/**
 * The arrival height an arrival leaves pending: outdoors (the landscape or a surface building's cell) the server's
 * z, to be resolved against the ground by a frame; none in interior mode, which stands on the server's height. A
 * placement always replaces the one before it, so an interior arrival also ends an outdoor one still pending.
 */
export function pendingArrivalFor(interiorMode: boolean, z: number): number | null {
  return interiorMode ? null : z;
}

/**
 * The floor an outdoor placement seeds: the ground found under it at placement, else (the terrain is not loaded
 * yet) the arrival's own feet height. Never the floor of the place the body came from.
 */
export function arrivalGroundSeed(groundY: number | null, z: number, originRest: number): number {
  return groundY ?? arrivalFeetY(z, originRest);
}

/**
 * The frame's floor when it found none (outdoors with nothing loaded under the body): the unresolved arrival's
 * height while one is pending, else 0 as before.
 */
export function frameGroundFallback(pendingArrivalZ: number | null, originRest: number): number {
  return pendingArrivalZ !== null ? arrivalFeetY(pendingArrivalZ, originRest) : 0;
}
