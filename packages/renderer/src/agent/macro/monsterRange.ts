/**
 * How far off a monster is to a routine's ranges (Monster Range, Approach, Ring Range, Custom Pet Range, a rule's "within
 * N m") and to "nearest": the straight line, height counted. AgentObject.dist is horizontal, so a Drudge Servant 24 m down
 * an open shaft read 2 m off, ahead of one 8 m away on the player's floor, and bolts went down the shaft at it (Arwic
 * Mines, 0x01E301B7, 2026-12-30, BUG.routine-range-ignores-height). VirindiTank's text calls these plain ranges and its
 * navigation approach 3-D (docs/vtank-macro-behavior.md). The engine and the planners ask here, both of them: a monster
 * one counts in range and the other doesn't leaves the routine standing.
 *
 * A place worked out from a bearing (routeNodes.objectAt) needs the horizontal `dist`, not this.
 */

/** Straight-line metres to an object: `dist` along the ground, `dz` up or down (left out: level, or `dist` has it already). */
export function straightDist(o: { dist: number; dz?: number }): number {
  return o.dz ? Math.hypot(o.dist, o.dz) : o.dist;
}

/**
 * Whether a monster is within a range of yours. One attacking you is in range by its horizontal distance alone: an archer
 * on a ledge over you is never left alone for its height.
 */
export function inMonsterRange(o: { dist: number; dz?: number; attackingYou?: number; castingAtYou?: unknown }, range: number): boolean {
  return straightDist(o) <= range || ((!!o.attackingYou || !!o.castingAtYou) && o.dist <= range);
}
