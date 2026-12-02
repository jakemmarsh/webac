/**
 * DreamWeave fork, auto-play: Patrol outdoors (design "Patrol"). The anchor is where the character stood when Patrol
 * was turned on; the route is a circular ring of points around it, walked clockwise from due north, and the engine's
 * hold-position anchor (RoutineEngine.setHold) keeps every fight within PATROL_RADIUS_M of it. Points the walk cannot
 * reach are skipped by the engine (RoutineEngine.visitPoint: a failed walk advances the route).
 *
 * Positions are agent global metres (x east, y north), the frame of AgentApi.self().pos and parseMapCoords.
 */
import type { Route } from '@ac/shared';
import { mapCoordsText } from '../../agent/RoutineEngine.js';
import { AUTO_COPY } from './copy.js';

/** How far from the anchor a monster may be fought (the hold anchor's metres). */
export const PATROL_RADIUS_M = 40;
/** The ring's radius: inside PATROL_RADIUS_M, so a monster met on the ring is mostly within the hold. */
export const RING_RADIUS_M = 28;
export const RING_POINTS = 8;
export const PATROL_ROUTE_NAME = 'DreamWeave Patrol';

/** RING_POINTS points on a RING_RADIUS_M circle around `anchor`: the first due north, then clockwise (north, east, south, west). */
export function patrolRing(anchor: { x: number; y: number }): Array<{ x: number; y: number }> {
  const out: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < RING_POINTS; i++) {
    const bearing = (2 * Math.PI * i) / RING_POINTS;
    out.push({ x: anchor.x + RING_RADIUS_M * Math.sin(bearing), y: anchor.y + RING_RADIUS_M * Math.cos(bearing) });
  }
  return out;
}

/** The ring as a circular route (map coordinates, no heights: outdoors the walk takes the ground's). */
export function ringRoute(anchor: { x: number; y: number }): Route {
  return { name: PATROL_ROUTE_NAME, mode: 'circular', points: patrolRing(anchor).map(mapCoordsText) };
}

/** The plan main.ts gives the controller for outdoors: the ring and a PATROL_RADIUS_M hold at the anchor. */
export function outdoorPatrolPlan(anchor: { x: number; y: number }): { route: Route; hold: { x: number; y: number; meters: number } } {
  return { route: ringRoute(anchor), hold: { x: anchor.x, y: anchor.y, meters: PATROL_RADIUS_M } };
}

/**
 * Patrol's plan where the character stands when it is turned on (main.ts's AutoPlayDeps.patrolPlan): outdoors (not a
 * sealed interior: a house's rooms count as outdoors) the ring; in a dungeon, `dungeon`'s plan (dungeonTour.ts
 * dungeonPatrolPlan, null while the runtime has no position or graph); with no position yet, refused.
 */
export function patrolPlanAt(where: {
  inDungeon: boolean;
  pos: { x: number; y: number } | null;
  dungeon?: () => { route: Route; hold: null; noDrops: true } | { refused: string } | null;
}): { route: Route; hold: { x: number; y: number; meters: number } | null; noDrops?: boolean } | { refused: string } {
  if (where.inDungeon) return (where.pos ? where.dungeon?.() : null) ?? { refused: AUTO_COPY.patrolNoPosition };
  if (!where.pos) return { refused: AUTO_COPY.patrolNoPosition };
  return outdoorPatrolPlan(where.pos);
}
