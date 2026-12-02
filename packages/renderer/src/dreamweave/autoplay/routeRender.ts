/**
 * DreamWeave fork, auto-play: Patrol route points (agent global metres, controller.ts RoutePoint) to the render frame
 * for the ground markers. The math is main.ts agentNav().toWorld: outdoors the render world is global; a dungeon's is the
 * stream-offset local frame (global minus the landblock origin minus the stream offset). A NaN height means "the ground's":
 * terrain height outdoors, the dungeon floor resolver in a dungeon, the character's feet height when none answers.
 */
import type { RoutePoint } from './controller.js';

export interface RouteRenderCtx {
  inDungeon: boolean;
  /** The dungeon landblock's origin in global metres (0 outdoors). */
  lbX: number;
  lbY: number;
  /** dungeonRenderer.worldToLocal(0, 0) (0 outdoors). */
  offX: number;
  offY: number;
  /** Ground height at a render-frame x, z, or null: terrain outdoors, the dungeon floor near `fromY` in a dungeon. */
  groundY(x: number, z: number): number | null;
  /** The character's feet height: the fallback when the ground is unknown. */
  feetY: number;
}

/**
 * Writes the first `out.length` points from `next` (wrapping) in render axes into `out` (reused, no allocation) and
 * returns how many were written. A point whose position or height is not finite is left out, so no NaN reaches a mesh.
 */
export function routePointsToRender(points: ReadonlyArray<RoutePoint>, next: number, ctx: RouteRenderCtx, out: RoutePoint[]): number {
  const n = points.length;
  if (!n) return 0;
  const shown = Math.min(out.length, n);
  const start = ((Math.trunc(Number.isFinite(next) ? next : 0) % n) + n) % n;
  let w = 0;
  for (let i = 0; i < shown; i++) {
    const p = points[(start + i) % n];
    const x = ctx.inDungeon ? p.x - ctx.lbX - ctx.offX : p.x;
    const z = ctx.inDungeon ? p.z - ctx.lbY - ctx.offY : p.z;
    const y = Number.isFinite(p.y) ? p.y : ctx.groundY(x, z) ?? ctx.feetY;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    const o = out[w++];
    o.x = x; o.y = y; o.z = z;
  }
  return w;
}
