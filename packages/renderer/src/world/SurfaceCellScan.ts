/**
 * When the player's surface room (the EnvCell of a building or walk-in complex they are in, on the landscape) is looked
 * for: main.ts updateSurfaceCellVisibility → DungeonCollision.nextBodyCell.
 *
 * BUG.surface-cell-never-found-again (prod 2026-12-26, end of retail, Count Phainor's Tomb portal, wcid 48778): the scan
 * ran only from a known room or inside a building shell's bounding box. A walk-in complex reaches far past its shell
 * (0x482E's pavilion is 8 m wide, its portal room 0x482E0131 lies 5-23 m east of it under the hill), so a room lost there
 * (its block rebuilt, two frames in no room's volume) was never found again: every position named the land cell
 * on the hill above, and ACE, which takes the client's cell (Player_Tick.cs UpdatePlayerPosition), never touched the
 * portal. Retail cannot lose it: the body's cell only changes through portals (CEnvCell::find_transit_cells @ 0x0052c820).
 */

import { landCellAt } from './RemotePhysics.js';

/** Feet this far (m) under the terrain are in a room, not on the ground: outdoorGroundY's own margin. */
export const UNDER_TERRAIN_M = 0.5;

/**
 * BUG.hill-over-room-falls-in — the player's own cell for the collision world (DungeonCollision.setBodyCell): the room
 * they are in, else the land cell under them, from which a room is entered only through a building's portals
 * (CObjCell::find_cell_list @ 0x0052b4e0). 0 = not known, so whichever room holds the body counts: before the terrain
 * is loaded, with the feet under it, or while `unknown` (a room lost with its block, a room proved stale).
 */
export function surfaceBodyCell(
  room: number, unknown: boolean, x: number, y: number, feetY: number, terrainY: number | null,
): number {
  if (room !== 0) return room;
  if (unknown || terrainY === null || feetY < terrainY - UNDER_TERRAIN_M) return 0;
  return landCellAt(x, y);
}

/**
 * Whether to look for the room the body is in this frame. `bodyCell` = the player's own cell (surfaceBodyCell): from a
 * room or a land cell the search follows the portals, so it is always safe. A body whose cell is not known is looked
 * for by volume, and only in a shell or under the terrain: a room's volume can come up through the hillside
 * (0x482E0131's reaches z 9.2 under ground at 7), and a player walking there is not in it.
 */
export function surfaceCellScanDue(bodyCell: number, insideShell: boolean, feetY: number, terrainY: () => number | null): boolean {
  if (bodyCell !== 0 || insideShell) return true;
  const ground = terrainY();
  return ground !== null && feetY < ground - UNDER_TERRAIN_M;
}

export interface SurfaceCellLoss { cell: number; registered: boolean; at: number }

/** One line for a room found again without a doorway: which was lost, how, and how long ago. Null = an ordinary entry (`entered`: in a shell, or from a land cell through a building's portal). */
export function surfaceCellRecovery(found: number, entered: boolean, loss: SurfaceCellLoss | null, now: number): string | null {
  if (found === 0 || entered) return null;
  const hex = (n: number): string => (n >>> 0).toString(16).padStart(8, '0');
  if (!loss) return `surface room ${hex(found)} found under the terrain (none lost)`;
  const s = (now - loss.at) / 1000;
  const ago = s < 1 ? '<1 s' : s < 10 ? '<10 s' : s < 60 ? '<1 min' : '1 min+';
  return `surface room ${hex(found)} found again under the terrain (lost ${hex(loss.cell)}, ${loss.registered ? 'left its volume' : 'not registered'}, ${ago})`;
}
