/**
 * DreamWeave fork, auto-play: Patrol in a dungeon (design "Patrol": "In a dungeon: tour of the current dungeon"). The
 * tour is a circular route through the part of the dungeon the character can walk to from where Patrol was turned on:
 * the cells the cell graph's own route search reaches from the start cell with no fall at all (maxDrop 0: drops are never
 * taken, so every point can be walked back from) and through body-sized openings only, air cells and outside doorways
 * left out. Cells are visited depth-first from the start, one stand point each (cellPath.cellStandPoint, on the cell's
 * floor); a point near one already kept on the same storey (TOUR_SPACING_M, TOUR_STOREY_DZ_M) adds nothing, and one
 * near a portal (TOUR_PORTAL_CLEAR_M) is left out so the walk never ends inside a portal. Every route leg is walked with
 * no drop and no leap (the controller sets RoutineEngine.routeNoDrops: AgentApi WalkOptions.noDrops).
 *
 * Positions are the cell graph's landblock frame (x east, y north, z up, metres); tourRoute turns them into agent global
 * metres (landblock frame + the landblock's origin, lb byte x 192) as map coordinates, with each point's height in the
 * route's `z` (map units: metres / 240, VirindiTank's), so the walk and the ground markers know which storey it is on.
 */
import type { Route } from '@ac/shared';
import { findRoute, cellStandPoint, type CellDoor, type CellGraph, type Vec3 } from '../../agent/cellPath.js';
import { mapCoordsText } from '../../agent/RoutineEngine.js';
import { AUTO_COPY } from './copy.js';
import { PATROL_ROUTE_NAME } from './patrolRing.js';

/** A cell's stand point within this of an earlier kept point adds nothing (metres). */
export const TOUR_SPACING_M = 8;
/**
 * A point more than this above or below a kept one is on another storey and kept, however near in 3D (metres): a room
 * right over another, 6 m up, is a place of its own to walk to.
 */
export const TOUR_STOREY_DZ_M = 3;
/** The most points a tour has. */
export const TOUR_MAX_POINTS = 200;
/** No tour point within this of a portal (metres): a walk that ends in one teleports the character. */
export const TOUR_PORTAL_CLEAR_M = 4;

/** A goal cell no graph has (cell ids carry the landblock in their high half): the route search never reaches it, so it fills `reached`. */
const NO_CELL = 0;

const dist3 = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/**
 * Whether door `d` of cell `c` is a way on with no fall (cellPath's own rule for maxDrop 0): a wall doorway, a stair up or
 * down through a floor opening, or a floor opening onto a floor at its own height. Only the visiting ORDER uses it; which
 * cells are in the tour is the route search's answer.
 */
function walkableDoor(d: CellDoor, c: number): boolean {
  if (d.b === 0xffff) return false;
  if (d.below === undefined || d.climb) return true;
  if (d.below === c) return false;
  return d.landing !== null && d.landing !== undefined && d.at.z - d.landing <= 0;
}

/**
 * The tour's points from `start` in `startCell` (landblock frame), or why there is none: `incomplete` when the graph was
 * built while a cell file was still streaming (try again), `too-small` when fewer than 2 points are left.
 */
export function dungeonTour(g: CellGraph, startCell: number, start: Vec3, avoid: Vec3[]): Vec3[] | { refused: 'incomplete' | 'too-small' } {
  if (g.complete === false) return { refused: 'incomplete' };
  startCell >>>= 0;
  const reached = new Set<number>();
  findRoute(g, startCell, start, NO_CELL, start, [], { maxDrop: 0, bodyOnly: true, reached });
  reached.add(startCell);
  const inTour = (c: number): boolean => reached.has(c) && !g.airCells?.has(c);

  // Depth-first from the start through each cell's doors in the graph's order; a reached cell the walk gets to only
  // another way (across a bridge over an air cell) starts a further pass, in cell-id order.
  const order: number[] = [];
  const seen = new Set<number>();
  const visitFrom = (root: number): void => {
    if (seen.has(root) || !inTour(root)) return;
    seen.add(root);
    order.push(root);
    const stack: Array<{ cell: number; next: number }> = [{ cell: root, next: 0 }];
    while (stack.length) {
      const top = stack[stack.length - 1];
      const doors = g.doors.get(top.cell) ?? [];
      let pushed = false;
      while (top.next < doors.length) {
        const d = doors[top.next++];
        const to = d.b >>> 0;
        if (seen.has(to) || !inTour(to) || !walkableDoor(d, top.cell)) continue;
        seen.add(to);
        order.push(to);
        stack.push({ cell: to, next: 0 });
        pushed = true;
        break;
      }
      if (!pushed) stack.pop();
    }
  };
  visitFrom(startCell);
  for (const c of [...reached].sort((a, b) => a - b)) visitFrom(c);

  const points: Vec3[] = [];
  for (const c of order) {
    if (points.length >= TOUR_MAX_POINTS) break;
    const p = cellStandPoint(g, c);
    if (!p || ![p.x, p.y, p.z].every(Number.isFinite)) continue;
    if (points.some((q) => dist3(p, q) < TOUR_SPACING_M && Math.abs(p.z - q.z) <= TOUR_STOREY_DZ_M)) continue;
    if (avoid.some((a) => dist3(p, a) < TOUR_PORTAL_CLEAR_M)) continue;
    points.push(p);
  }
  return points.length < 2 ? { refused: 'too-small' } : points;
}

/** The tour as a circular route: map coordinates (landblock frame + `landblock`'s origin) and each point's height in `z` (metres / 240). */
export function tourRoute(points: Vec3[], landblock: number): Route {
  const lbX = ((landblock >>> 24) & 0xff) * 192, lbY = ((landblock >>> 16) & 0xff) * 192;
  return {
    name: PATROL_ROUTE_NAME,
    mode: 'circular',
    points: points.map((p) => mapCoordsText({ x: p.x + lbX, y: p.y + lbY })),
    z: points.map((p) => p.z / 240),
  };
}

/** ObjectDescriptionFlag.Portal (agent/AgentApi.ts classify). */
const ODF_PORTAL = 0x40000;

/** What portalSpots reads of a world object (agent/AgentApi.ts AgentHostObject: cell-local x, y, z). */
export interface PortalCandidate { cell: number | null; x: number; y: number; z: number; objectDescFlags: number; wielderId?: number; containerId?: number }

/** Where the portals in `landblock`'s cells stand, landblock frame: the tour's avoid points. */
export function portalSpots(objects: Iterable<PortalCandidate>, landblock: number): Vec3[] {
  const lb = landblock >>> 16;
  const out: Vec3[] = [];
  for (const o of objects) {
    if (!o.cell || (o.cell >>> 16) !== lb || o.wielderId || o.containerId || !((o.objectDescFlags >>> 0) & ODF_PORTAL)) continue;
    out.push({ x: o.x, y: o.y, z: o.z });
  }
  return out;
}

/**
 * Patrol's plan in a dungeon (main.ts): the tour from where the character stands, no hold anchor (the tour is the area),
 * or the refusal line for the player.
 */
export function dungeonPatrolPlan(g: CellGraph, cell: number, start: Vec3, portals: Vec3[]):
  { route: Route; hold: null; noDrops: true } | { refused: string } {
  const t = dungeonTour(g, cell, start, portals);
  if (!Array.isArray(t)) return { refused: t.refused === 'incomplete' ? AUTO_COPY.patrolTourIncomplete : AUTO_COPY.patrolTourTooSmall };
  return { route: tourRoute(t, cell), hold: null, noDrops: true };
}
