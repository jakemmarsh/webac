/**
 * Portals are ethereal, so the movement collision the walk planner probes with walks straight over
 * them, and stepping into one teleports the player (ACE Portal.OnCollideObject). A walk in Banderling
 * Ruin (2026-10-10) planned its first leg over the dungeon's exit portal beside the entry and left the
 * dungeon ("went through a portal on the way"). `avoidDisks` wraps a NavProbe so every portal that is
 * not the walk's own destination stops a probe at its rim, like a wall: the planner then routes round.
 */
import type { NavPoint, NavProbe } from './navPlanner.js';

/** A circle on the floor to keep out of: centre, radius (the body's radius included) and floor height. */
export interface AvoidDisk { x: number; y: number; z: number; r: number;
  /** How far above or below a probe's path the disk still counts (default FLOOR_SPAN_M): a standing body's height. */
  span?: number }

/** Disks more than this far above or below a probe's path are on another floor. */
const FLOOR_SPAN_M = 3;
/** How far short of the rim a stopped probe ends. */
const STOP_SHORT_M = 0.05;

export function avoidDisks(probe: NavProbe, disks: () => AvoidDisk[]): NavProbe {
  const stopped = (from: NavPoint, got: NavPoint | null): NavPoint | null => {
    if (!got) return got;
    const dx = got.x - from.x;
    const dy = got.y - from.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) return got;
    let tStop = Infinity;
    for (const d of disks()) {
      const span = d.span ?? FLOOR_SPAN_M;
      if (Math.abs(from.z - d.z) > span && Math.abs(got.z - d.z) > span) continue;
      const fx = from.x - d.x;
      const fy = from.y - d.y;
      const inside = Math.hypot(fx, fy) < d.r;
      if (inside) {
        // Already at the rim (a walk that starts beside a portal): only heading away from its centre.
        if (fx * dx + fy * dy < 0) tStop = 0;
        continue;
      }
      // |f + t·dir·len − c| = r, for t in [0, 1].
      const a = len * len;
      const b = 2 * (fx * dx + fy * dy);
      const c = fx * fx + fy * fy - d.r * d.r;
      const disc = b * b - 4 * a * c;
      if (disc < 0) continue;
      const t = (-b - Math.sqrt(disc)) / (2 * a);
      if (t >= 0 && t <= 1) tStop = Math.min(tStop, t);
    }
    if (tStop === Infinity) return got;
    const t = Math.max(0, tStop - STOP_SHORT_M / len);
    const p: NavPoint = { x: from.x + dx * t, y: from.y + dy * t, z: from.z + (got.z - from.z) * t };
    return p;
  };
  const avoiding: NavProbe = (from, to, stride, through) => stopped(from, probe(from, to, stride, through));
  const { steps } = probe;
  if (steps) avoiding.steps = function* (from, to, stride, through) { return stopped(from, yield* steps(from, to, stride, through)); };
  return avoiding;
}

/** How far ahead of the body (along its heading) a portal's disk slows the run to a walk. */
export const PORTAL_SLOW_LOOKAHEAD_M = 4;

/**
 * The planner's disks keep the planned way out of every portal, but the body runs metres between two looks of the walk
 * (a slow frame at run speed) and carries on past a waypoint in the direction it was heading. A waypoint the search put
 * 2.8 m from a portal's centre (0.9 m outside its touch) was overrun into it: Bulwark, standing in the ring of seven
 * housing portals SE of Holtburg (landblock 0xABB1), set off north, ran 2 m east to the search's first point and went
 * through the Holtburg Wilderness Settlement Portal (2026-10-16 21:18:33Z, WeenieError ITeleported). So each tick:
 * - `inside`: the body is already within a disk and its heading takes it nearer the portal: let go of forward now.
 * - `near`: the next PORTAL_SLOW_LOOKAHEAD_M along the heading cross a disk: walk, don't run (a walk moves 0.3 m a look).
 * `aim` is where the walk is heading; disks on another floor (span) are ignored, as avoidDisks does.
 */
export function portalGuard<D extends AvoidDisk>(me: NavPoint, aim: { x: number; y: number }, disks: readonly D[], lookahead = PORTAL_SLOW_LOOKAHEAD_M): { kind: 'inside' | 'near'; disk: D } | null {
  const dx = aim.x - me.x;
  const dy = aim.y - me.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return null;
  const ux = dx / len, uy = dy / len;
  let near: D | null = null;
  for (const d of disks) {
    if (Math.abs(me.z - d.z) > (d.span ?? FLOOR_SPAN_M)) continue;
    const fx = me.x - d.x, fy = me.y - d.y;
    const dist = Math.hypot(fx, fy);
    // Heading nearer its centre: the component of the heading toward it.
    const inward = fx * ux + fy * uy < 0;
    if (dist < d.r) { if (inward) return { kind: 'inside', disk: d }; continue; }
    if (!inward || near) continue;
    // Closest approach of the heading's next `lookahead` metres to the centre.
    const t = Math.min(lookahead, Math.max(0, -(fx * ux + fy * uy)));
    if (Math.hypot(fx + ux * t, fy + uy * t) < d.r) near = d;
  }
  return near ? { kind: 'near', disk: near } : null;
}

/** Beyond this far past a portal's disk (m), no straight line the server sweeps between two reports can reach it. */
export const PORTAL_REPORT_NEAR_M = 6;

/**
 * The server moves the player only from the positions the client reports: ACE Player.UpdatePlayerPosition →
 * PhysicsObj.update_object_server sweeps ONE straight transition from the last reported spot to the new one, and a portal
 * teleports whoever that line touches (Portal.OnCollideObject). The client reports when its cell changes and otherwise at
 * most once a second (CommandInterpreter's time_between_position_events, MovementSync.shouldSendPositionEvent), so at a
 * run (~11 m/s) the server's line is a chord across metres of the body's real path. A walk that went round a portal's disk
 * in a corridor never entered the disk itself, and the server's chord from before the detour to after it ran 0.5 m from
 * the portal's middle: Bulwark's walk to 0x029E0122 went round Aerbax Haven #7029e002 in 0x029E0119 and through it
 * (2026-10-18 04:36:02Z, WeenieError ITeleported; reproduced on the cell DAT). So near a portal the walk reports the
 * body's place itself, at each bend: whenever the straight line from the last spot it reported to where the body is about
 * to run (`ahead`) would cross a disk. Returns whether to report now. `reported` null: nothing reported near these disks
 * yet (report on coming near, so the line starts outside them).
 */
export function chordNeedsReport(reported: { x: number; y: number } | null, me: NavPoint, ahead: { x: number; y: number }, disks: readonly AvoidDisk[], margin = 0.3): boolean {
  const near = disks.filter((d) => Math.abs(me.z - d.z) <= (d.span ?? FLOOR_SPAN_M) && Math.hypot(d.x - me.x, d.y - me.y) < d.r + PORTAL_REPORT_NEAR_M);
  if (!near.length) return false;
  if (!reported) return true;
  return near.some((d) => segDist(d, reported, ahead) < d.r + margin || segDist(d, reported, me) < d.r + margin);
}

function segDist(p: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }): number {
  const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
  return Math.hypot(a.x + dx * t - p.x, a.y + dy * t - p.y);
}

/** The player's own sphere (ACE: 0.48 m): a portal teleports whoever's sphere touches its own (Portal.OnCollideObject). */
export const BODY_RADIUS_M = 0.48;
/** How far past that touch the agent's body is kept from a portal it wasn't sent into (portalStepThreat). */
export const STEP_CLEAR_M = 0.15;

/**
 * The one guard every agent movement goes through (AgentApi.enforcePortalSentinel), whatever moves the body: a walk, a
 * follow, a routine's Follow or nav point, a flee, a stay_with, a stall's sidestep, a hand `move` / `jump`, a held motion.
 * The walk steers only at its ticks, and between two of them the body runs on along its heading: a follow's leg ending
 * 4.9 m north of Aerbax Haven #7029e002, run at ~11 m/s, carried the body past its end and into the portal before the next
 * look (Arcanist, 0x029E0119, 2026-10-18 13:11:11Z, 1.4 m from its middle; reproduced on the cell DAT with any look
 * ≥ 0.3 s apart). So the next stride (`stride` m along `dir` from `me`: the pace times the longest recent gap between two
 * looks, with slack) is checked against each disk (`r`: where the body's sphere would touch the portal's, plus
 * STEP_CLEAR_M): the first disk it would come into, nearer than the body stands now, is returned. Moving out of or along
 * a disk the body already stands in is no threat (an arrival beside the exit portal can always leave it).
 */
export function portalStepThreat<D extends AvoidDisk>(me: NavPoint, dir: { x: number; y: number }, stride: number, disks: readonly D[]): { disk: D; dist: number; closest: number } | null {
  const len = Math.hypot(dir.x, dir.y);
  if (len < 1e-6 || stride <= 0) return null;
  const end = { x: me.x + (dir.x / len) * stride, y: me.y + (dir.y / len) * stride };
  let best: { disk: D; dist: number; closest: number } | null = null;
  for (const d of disks) {
    if (Math.abs(me.z - d.z) > (d.span ?? FLOOR_SPAN_M)) continue;
    const dist = Math.hypot(d.x - me.x, d.y - me.y);
    const closest = segDist(d, me, end);
    if (closest >= d.r || closest >= dist - 0.05) continue;
    if (!best || closest - d.r < best.closest - best.disk.r) best = { disk: d, dist, closest };
  }
  return best;
}

/** The grid a cell's floor is looked over with (m), and how far from its middle. */
const CELL_GRID_M = 0.5;
const CELL_SEARCH_M = 15;
/** The walk comes into a cell this near a floor point it can stand on (m): past a door's frame, the first step in. */
const CELL_ENTRY_M = 2;

/**
 * Where to stand in a cell that holds a portal (BUG.agent-walk-to-cell-with-portal): the floor point nearest the cell's
 * middle at least `want` from every portal's centre, else the one farthest from them, never nearer than its disk plus
 * `least`. Null: no such point on the side the walk comes in by. `floor(x, y)`: the height of this cell's own floor there
 * (null: none), `middle` the cell's stand point, `entry` where the walk comes into the cell (the body, when it is in it
 * already; null: not known yet, any side will do). Only floor joined to the entry without crossing a disk counts: the far
 * side of a portal that fills a corridor is no place to send a walk to.
 */
export function clearCellSpot(floor: (x: number, y: number) => number | null, middle: NavPoint, disks: readonly AvoidDisk[], entry: { x: number; y: number } | null, want: number, least: number): NavPoint | null {
  const n = Math.round(CELL_SEARCH_M / CELL_GRID_M);
  const key = (i: number, j: number): number => (i + n) * (2 * n + 1) + (j + n);
  const near = disks.filter((d) => Math.abs(middle.z - d.z) <= (d.span ?? FLOOR_SPAN_M));
  const cache = new Map<number, NavPoint | null>();
  const at = (i: number, j: number): NavPoint | null => {
    if (Math.abs(i) > n || Math.abs(j) > n) return null;
    const k = key(i, j);
    let p = cache.get(k);
    if (p === undefined) {
      const x = middle.x + i * CELL_GRID_M, y = middle.y + j * CELL_GRID_M, z = floor(x, y);
      p = z === null || Math.abs(z - middle.z) > FLOOR_SPAN_M ? null : { x, y, z };
      cache.set(k, p);
    }
    return p;
  };
  const outside = (p: NavPoint): boolean => near.every((d) => Math.hypot(p.x - d.x, p.y - d.y) >= d.r);
  /** Floor under the whole body: this cell's on all four sides of the point. */
  const roomy = (i: number, j: number): boolean => !!at(i + 1, j) && !!at(i - 1, j) && !!at(i, j + 1) && !!at(i, j - 1);
  const queue: Array<[number, number]> = [];
  const seen = new Set<number>();
  for (let i = -n; i <= n; i++) for (let j = -n; j <= n; j++) {
    const x = middle.x + i * CELL_GRID_M, y = middle.y + j * CELL_GRID_M;
    if (entry && Math.hypot(x - entry.x, y - entry.y) > CELL_ENTRY_M) continue;
    const p = at(i, j);
    if (!p || !outside(p) || (entry && near.some((d) => segDist(d, entry, p) < d.r))) continue;
    seen.add(key(i, j));
    queue.push([i, j]);
  }
  let best: NavPoint | null = null, bestClear = -Infinity, bestOff = Infinity;
  while (queue.length) {
    const [i, j] = queue.pop()!;
    const p = at(i, j)!;
    const room = Math.min(...near.map((d) => Math.hypot(p.x - d.x, p.y - d.y) - d.r));
    const clear = Math.min(want, ...near.map((d) => Math.hypot(p.x - d.x, p.y - d.y)));
    // As near the middle as can be, on the side it comes in by: not the far corner of a room with the portal in the middle.
    const off = Math.hypot(p.x - middle.x, p.y - middle.y) + (entry ? 0.9 * Math.hypot(p.x - entry.x, p.y - entry.y) : 0);
    if (room >= least && (clear > bestClear + 1e-6 || (clear > bestClear - 1e-6 && off < bestOff)) && roomy(i, j)) { best = p; bestClear = clear; bestOff = off; }
    for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const q = at(i + a, j + b);
      if (!q || Math.abs(q.z - p.z) > CELL_GRID_M || seen.has(key(i + a, j + b)) || !outside(q)) continue;
      seen.add(key(i + a, j + b));
      queue.push([i + a, j + b]);
    }
  }
  return best;
}

/**
 * The server's own walk to an object (ACE Player.CreateMoveToChain → MoveToObject, Player_Move.cs; GDLE and the AC1999
 * server the same) is one straight line from the body toward the object's middle, ended `stop` metres from it, with no
 * regard for portals; no key is held during it, so the sentinel above has nothing to let go of. The portal that line would
 * carry the body into (portalStepThreat over the whole of it), or null. Nothing when the body already stands within `stop`:
 * the server walks it nowhere then. `disks` at the touch itself (a portal's widest part and the body's sphere, 2.4 m for
 * the stock one, whose sphere meets the body at 1.84): that difference is the margin for the last frame's overrun.
 * BUG.agent-server-walk-through-portal: a pick-up by the Town Network's Portal to Arwic (0x00070163) ended in Arwic.
 */
export function serverWalkThreat<D extends AvoidDisk>(me: NavPoint, target: { x: number; y: number }, stop: number, disks: readonly D[]): { disk: D; dist: number; closest: number } | null {
  const far = Math.hypot(target.x - me.x, target.y - me.y);
  if (far <= stop) return null;
  return portalStepThreat(me, { x: target.x - me.x, y: target.y - me.y }, far - stop, disks);
}

/** How far inside the server's stop a stand spot is picked (m): the walk there ends up to its arrival reach off it. */
const STAND_INSIDE_M = 0.5;
/** Farther than the stop by this much (m) a stand spot may still be, when the server's line from it stays clear. */
const STAND_BEYOND_M = 3;
/** The steps out from the object and round it a stand spot is looked for in. */
const STAND_RING_M = 0.4, STAND_TURNS = 24;
/** A stand spot this much farther past the disks (m) than it must be is preferred over a nearer one. */
const STAND_ROOMY_M = 0.5;

/**
 * Where to stand to act on an object by a portal: a spot outside every disk (`keepOut`: the walk's own, so it can get
 * there) from which the server either reaches `target` with no walk (within `stop` of it) or walks a line clear of every
 * portal (`touch`: where a body meets one). The spots a server walk isn't needed from come first, then those nearest the
 * body, with room to spare before without. `fits`: whether a body can stand there on the object's side of any wall. Null:
 * there is no such spot.
 */
export function standSpot(target: NavPoint, stop: number, me: { x: number; y: number }, keepOut: readonly AvoidDisk[], touch: readonly AvoidDisk[], fits: (p: NavPoint) => boolean): NavPoint | null {
  const near = keepOut.filter((d) => Math.abs(target.z - d.z) <= (d.span ?? FLOOR_SPAN_M));
  const inside = Math.max(stop - STAND_INSIDE_M, stop / 2);
  const spots: Array<{ p: NavPoint; cost: number }> = [];
  for (let r = inside; r <= inside + STAND_INSIDE_M + STAND_BEYOND_M; r += STAND_RING_M) ring(r);
  for (let r = inside - STAND_RING_M; r > BODY_RADIUS_M; r -= STAND_RING_M) ring(r);
  spots.sort((a, b) => a.cost - b.cost);
  return spots.find((s) => fits(s.p))?.p ?? null;
  function ring(r: number): void {
    for (let i = 0; i < STAND_TURNS; i++) {
      const a = (i * 2 * Math.PI) / STAND_TURNS;
      const p = { x: target.x + r * Math.sin(a), y: target.y + r * Math.cos(a), z: target.z };
      const room = Math.min(...near.map((d) => Math.hypot(p.x - d.x, p.y - d.y) - d.r));
      if (room < STOP_SHORT_M || serverWalkThreat(p, target, stop, touch)) continue;
      spots.push({ p, cost: Math.hypot(p.x - me.x, p.y - me.y) + (r > stop ? 10 : r > inside + 1e-6 ? 5 : 0) + (room < STAND_ROOMY_M ? 4 : 0) });
    }
  }
}
