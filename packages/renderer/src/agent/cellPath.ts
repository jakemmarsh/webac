/**
 * cellPath — routes through a dungeon landblock's EnvCells: the agent API's
 * indoor walkTo (docs/agent-play.md) and the live probes
 * (HARNESS.first-hour-stairs; tools/lib/cell-path.ts re-exports this).
 *
 * ACE's MoveTo walks a straight line, so a target on another floor (the
 * academy's Outer Courtyard portal at z 12) is never reached by Use alone.
 * This builds the landblock's cell graph from the cell DAT (each EnvCell's
 * CellPortals, OtherCellId 0xFFFF = outside), places a waypoint at every
 * portal polygon's centroid in the landblock frame (Environment CellStruct
 * vertices through the EnvCell's Position frame), and finds the shortest
 * waypoint route between two points with Dijkstra. Walking the route
 * portal-to-portal keeps each straight leg inside one cell.
 */
import { DatReader } from '@ac/dat-parser/DatReader.js';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { CellLandblock } from '@ac/dat-parser/file-types/CellLandblock.js';
import { EnvCell } from '@ac/dat-parser/file-types/EnvCell.js';
import { Environment, type CellStruct } from '@ac/dat-parser/file-types/Environment.js';
import type { Frame } from '@ac/dat-parser/file-types/Frame.js';
import { pointInCell } from '../world/cellContainment.js';
import { GfxObj } from '@ac/dat-parser/file-types/GfxObj.js';
import { LandblockInfo } from '@ac/dat-parser/file-types/LandblockInfo.js';
import { SetupModel } from '@ac/dat-parser/file-types/SetupModel.js';
import { TerrainCollision } from '@ac/shared';
import { placementFrameOf } from '../models/SetupModelGroup.js';

export interface Vec3 { x: number; y: number; z: number }

/**
 * One doorway between two cells (or a cell and the outside, other = 0xFFFF):
 * its polygon's centroid and unit normal (Newell), both in the landblock frame.
 */
/**
 * `height` is the opening's vertical extent; `bottom` is its lowest point (a doorway's floor: where feet go through).
 * A horizontal (floor / ceiling) portal also says which cell is `below` it, whether that cell's walkable floor
 * `climb`s to within CLIMB_REACH_M of it (a stair rising through the opening; else a body only falls through it),
 * and the `landing`: the walkable height in the lower cell under the opening (null = none under it).
 */
/**
 * An outside doorway (b = 0xFFFF) is `grounded` when a body on the landscape can walk up to it: the terrain is at
 * its feet, or the walkable surfaces outside it (the building's own porch, a landblock static's ramp or steps) join
 * up, a step at a time, down to the terrain. false: a door on a ledge with no way up to it (Nanto's scriveners'
 * hall 0xE63D: four doors 5 m up on porches no stair reaches, and a ground door up a ramp static, 2026-10-11).
 * undefined: not known (no terrain to measure against).
 */
/**
 * `landingCell`: the cell whose floor the fall lands on. Under a shaft (the cell below has no floor under the opening:
 * an air cell, or a storey with a hole of its own) it is farther down than `below` (cellPath shaftLanding).
 */
/**
 * `slanted`: a steep split between two cells of one room rather than a hole in a floor or ceiling: a portal leaning past
 * the horizontal test (|normal.z| > 0.7) that is a body's height tall (OPENING_MIN_HEIGHT_M) with its low edge on the
 * lower cell's floor. A body walks through it at that edge, so it is passable both ways (climb) and routed to at its
 * feet. Sand Shallow's corridor south of 0x02A00140 is two cells split by such a plane (0x013E under, 0x013F over, the
 * plane from the doorway's top at z -15 down to the floor at -18 5 m on): read as a ceiling hole, 0x013E led nowhere,
 * the only route was 0x013F's 0.75 m sliver of the doorway at z -15, every walk through there stood ~60 s searching for
 * a point no body stands on ("no way into the doorway at (424.0, 30655.0) (something stands in it)") before a wide
 * search walked straight through (both stream players, ten times in an hour, 2026-10-19 13:46–14:47Z).
 */
export interface CellDoor { a: number; b: number; at: Vec3; normal: Vec3; height?: number; bottom?: number; below?: number; climb?: boolean; slanted?: boolean; landing?: number | null; landingCell?: number; grounded?: boolean;
  /** A floor opening the upper cell's own floor lies right across (a slab, a grate): nothing falls through (no `landing`). */
  covered?: boolean;
  /** The opening's own polygon (landblock frame): what lies in a horizontal one, seen from above (decksOf). */
  outline?: Vec3[] }

/** PhysicsGlobals.FloorZ: the least normal.z a walkable polygon has (ACE ObjectInfo.GetWalkableZ). */
const FLOOR_Z = 0.66417414618662751;

/**
 * How near a horizontal portal the lower cell's walkable floor must rise for a body to go UP through it:
 * the planner's own vertical reach (navPlanner's 1.5 m). The Banderling Ruin atrium (landblock 0x01E0) is a
 * 3 × 3 grid of ground rooms (floor z 0) open to the air cells above them at z 6: no floor rises toward those
 * ceiling portals, so the way up is the corner ramps, never straight up through the hole (2026-10-10).
 */
export const CLIMB_REACH_M = 1.5;
/** A slanted split's low edge within this of the lower cell's floor top is on that floor (m): a body steps through it. */
export const STEP_ONTO_M = 0.5;
/** A slanted split's point stays in a route when the line between the doorways either side passes farther than this from it (m, in plan). */
export const SLANT_OFF_LINE_M = 0.75;

/** A walkable polygon of a cell in the landblock frame: its points and plane (n · p = d). */
export interface FloorPoly { pts: Vec3[]; n: Vec3; d: number }

/** The walkable polygons (normal.z ≥ FloorZ) of a cell's physics polygons, through the cell's frame. */
function walkablePolys(cell: EnvCell, struct: CellStruct): FloorPoly[] {
  const out: FloorPoly[] = [];
  for (const poly of struct.physicsPolygons.values()) {
    if (poly.vertexIndices.length < 3) continue;
    const pts = poly.vertexIndices.map((vi) => frameToParent(cell.position, struct.vertexArray.vertices.get(vi)!.origin));
    const n = newell(pts);
    if (n.z < FLOOR_Z) continue;
    out.push({ pts, n, d: n.x * pts[0].x + n.y * pts[0].y + n.z * pts[0].z });
  }
  return out;
}

/**
 * The walkable polygons of a cell's static object (a Setup's parts at its placement frame, or a lone GfxObj),
 * from their physics polygons, in the landblock frame. A staircase is often a static, not the cell's own
 * geometry: the Holtburg archmage's tower climbs to its upper floor on Setup 0x020001B4 (2026-10-10).
 * `ok` is false when a file wasn't readable yet (a streamed set's miss).
 */
function staticFloors(portalDat: DatDatabase, id: number, at: Frame): { polys: FloorPoly[]; ok: boolean } {
  const polys: FloorPoly[] = [];
  let ok = true;
  const addGfx = (gid: number, part: Frame | null): void => {
    const data = portalDat.getFileData(gid);
    if (!data) { ok = false; return; }
    let gfx: GfxObj;
    try { gfx = new GfxObj(new DatReader(data)); } catch { return; }
    const verts = gfx.vertexArray?.vertices;
    if (!verts) return;
    for (const poly of gfx.physicsPolygons.values()) {
      if (poly.vertexIndices.length < 3) continue;
      const pts = poly.vertexIndices.map((vi) => { const o = verts.get(vi)!.origin; return frameToParent(at, part ? frameToParent(part, o) : o); });
      const n = newell(pts);
      if (n.z < FLOOR_Z) continue;
      polys.push({ pts, n, d: n.x * pts[0].x + n.y * pts[0].y + n.z * pts[0].z });
    }
  };
  const kind = id >>> 24;
  if (kind === 0x01) addGfx(id, null);
  else if (kind === 0x02) {
    const data = portalDat.getFileData(id);
    if (!data) return { polys, ok: false };
    let setup: SetupModel;
    try { setup = new SetupModel(new DatReader(data)); } catch { return { polys, ok }; }
    const placement = placementFrameOf(setup);
    setup.parts.forEach((gid, i) => addGfx(gid, placement?.frames[i] ?? null));
  }
  return { polys, ok };
}

/** The unit normal of a polygon by Newell's method (vertex order: AC's front side). */
function newell(pts: Vec3[]): Vec3 {
  let nx = 0, ny = 0, nz = 0;
  for (let j = 0; j < pts.length; j++) {
    const c = pts[j], n = pts[(j + 1) % pts.length];
    nx += (c.y - n.y) * (c.z + n.z); ny += (c.z - n.z) * (c.x + n.x); nz += (c.x - n.x) * (c.y + n.y);
  }
  const l = Math.hypot(nx, ny, nz) || 1;
  return { x: nx / l, y: ny / l, z: nz / l };
}

/** Point (x, y) inside the polygon's outline seen from above (even-odd). */
function insideXY(pts: Vec3[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i], b = pts[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** How far (seen from above) a shaft's next floor opening may be from the one fallen through: the same shaft. */
const SHAFT_REACH_M = 6;

/**
 * The floor a body falling through horizontal portal `d` lands on when the cell below has no floor under it: down
 * through each cell's own floor opening under the point (at most 16 storeys) to the first floor there. Null when a
 * cell on the way has no floor and no opening under the point (it lands nowhere known).
 */
function shaftLanding(doors: Map<number, CellDoor[]>, floors: Map<number, FloorPoly[]>, d: CellDoor): { z: number; cell: number } | null {
  let cell = d.below!, top = d.at.z;
  // The opening right under the point first, then the nearest.
  const under = (e: CellDoor): boolean => !!e.outline && insideXY(e.outline, d.at.x, d.at.y);
  for (let i = 0; i < 16; i++) {
    const down = (doors.get(cell) ?? [])
      .filter((e) => e.b !== 0xFFFF && Math.abs(e.normal.z) > 0.7 && e.below === e.b && e.at.z < top - 0.01)
      .sort((p, q) => Number(under(q)) - Number(under(p)) || Math.hypot(p.at.x - d.at.x, p.at.y - d.at.y) - Math.hypot(q.at.x - d.at.x, q.at.y - d.at.y))[0];
    if (!down || Math.hypot(down.at.x - d.at.x, down.at.y - d.at.y) > SHAFT_REACH_M) return null;
    const f = floorUnder(floors.get(down.b) ?? [], d.at.x, d.at.y, down.at.z);
    if (f !== null) return { z: f, cell: down.b };
    cell = down.b; top = down.at.z;
  }
  return null;
}

/** The highest walkable height at (x, y) at or under `top` among `floors`, or null. */
function floorUnder(floors: FloorPoly[], x: number, y: number, top: number): number | null {
  let best: number | null = null;
  for (const f of floors) {
    if (!insideXY(f.pts, x, y)) continue;
    const z = (f.d - f.n.x * x - f.n.y * y) / f.n.z;
    if (z <= top + 0.05 && (best === null || z > best)) best = z;
  }
  return best;
}

/** A floor this near an opening's height (m) lies in it: a body over the opening stands on it. */
const COVER_LEVEL_M = 0.5;
/** An opening is looked over for a hole in its cover this finely (m): less than a body's width. */
const COVER_SAMPLE_M = 0.25;

/**
 * Whether the upper cell's own floor (`floors`, its statics' included) lies over the whole of floor opening `d`: nothing
 * falls through it. The pits of 0x8904 (0x890402D9 and 0x890402DF, z 18) have static 0x02000898, a solid 10 × 10 m floor, across
 * an opening as big: a route down through them dropped the body 6 m into a pit with no way out (2026-12-31).
 */
export function floored(floors: FloorPoly[], d: CellDoor): boolean {
  const lid = floors.filter((f) => f.pts.some((q) => Math.abs(q.z - d.at.z) <= COVER_LEVEL_M));
  if (!lid.length || !d.outline) return false;
  const xs = d.outline.map((q) => q.x), ys = d.outline.map((q) => q.y);
  for (let x = Math.min(...xs) + COVER_SAMPLE_M / 2; x < Math.max(...xs); x += COVER_SAMPLE_M) for (let y = Math.min(...ys) + COVER_SAMPLE_M / 2; y < Math.max(...ys); y += COVER_SAMPLE_M) {
    if (insideXY(d.outline, x, y) && !lid.some((f) => insideXY(f.pts, x, y) && Math.abs(zOn(f, x, y) - d.at.z) <= COVER_LEVEL_M)) return false;
  }
  return true;
}

/** A polygon's area (m²). */
function areaOf(pts: Vec3[]): number {
  let x = 0, y = 0, z = 0;
  for (let i = 1; i + 1 < pts.length; i++) {
    const a = { x: pts[i].x - pts[0].x, y: pts[i].y - pts[0].y, z: pts[i].z - pts[0].z };
    const b = { x: pts[i + 1].x - pts[0].x, y: pts[i + 1].y - pts[0].y, z: pts[i + 1].z - pts[0].z };
    x += a.y * b.z - a.z * b.y; y += a.z * b.x - a.x * b.z; z += a.x * b.y - a.y * b.x;
  }
  return Math.hypot(x, y, z) / 2;
}

/**
 * Give each doorway its own opening. One polygon of a cell can carry several portals: Bellig Tower's upper cell
 * 0x01D401BA has one 10 × 10 m floor polygon for its openings into 0x01D40192, 0193 and 0194, and only those cells' own
 * polygons say which part of it is whose. Read off the shared polygon, all three openings had the square's middle for
 * their centre, and what lies under each (landing: 0192's deck at the opening) was looked for in the wrong place. The
 * two sides of a portal name each other (EnvCell CellPortal OtherPortalId, ACE CellPortal.cs), so where the other side's
 * polygon is the smaller, the opening is that one. It is kept as the door's `outline`.
 */
function ownOpenings(copies: Map<CellDoor, { pts: Vec3[]; other: string }>, byPortal: Map<string, CellDoor>): void {
  const area = new Map([...copies].map(([d, c]) => [d, areaOf(c.pts)]));
  const own = new Map([...copies.keys()].map((d) => [d, { at: d.at, height: d.height, bottom: d.bottom }]));
  for (const [d, c] of copies) {
    const o = byPortal.get(c.other);
    const theirs = o && o.b === d.a ? copies.get(o) : undefined;
    const smaller = theirs && area.get(o!)! < area.get(d)! * 0.98;
    if (smaller) Object.assign(d, own.get(o!));
    d.outline = smaller ? theirs.pts : c.pts;
  }
}

export interface CellGraph {
  landblock: number;
  /** Cell id (0xXXYYCCCC) → the doors of that cell. */
  doors: Map<number, CellDoor[]>;
  /** Cell id → the mean of its geometry's vertices (landblock frame): which side of a doorway is inside. */
  centers?: Map<number, Vec3>;
  /**
   * Cells with no walkable floor at all: the air over an atrium or a pit (Banderling Ruin 0x01E00120,
   * open down to 0x01E00105). A body that goes in falls through the cell's floor opening, so a route
   * through one only goes down.
   */
  airCells?: Set<number>;
  /**
   * The walkable surfaces just outside each outside doorway, joined a step at a time (its porch, a ramp up to
   * it): whether a body standing on the landscape is already up there (CellDoor.grounded).
   */
  exitFloors?: Map<CellDoor, FloorPoly[]>;
  /** Cell id → its walkable polygons (its own and its statics'), landblock frame: which cell a point stands in (floorsAt). */
  floors?: Map<number, FloorPoly[]>;
  /** Whether point `p` (landblock frame) is inside cell `cell` (its CellStruct's cell BSP). */
  inCell?: (cell: number, p: Vec3) => boolean;
  /**
   * False when a file it needed was not readable yet (a streamed set's miss: the read returns null and
   * the fetch starts), so the graph may lack doors. Don't keep it; build it again on the next route.
   */
  complete?: boolean;
}

/** Rotate `v` by the unit quaternion (w, x, y, z), then add the origin: the frame's local → parent transform. */
export function frameToParent(f: Frame, v: Vec3): Vec3 {
  const { w, x, y, z } = f.orientation;
  // v' = v + 2w(q×v) + 2q×(q×v)
  const cx = y * v.z - z * v.y, cy = z * v.x - x * v.z, cz = x * v.y - y * v.x;
  const ccx = y * cz - z * cy, ccy = z * cx - x * cz, ccz = x * cy - y * cx;
  return {
    x: v.x + 2 * (w * cx + ccx) + f.origin.x,
    y: v.y + 2 * (w * cy + ccy) + f.origin.y,
    z: v.z + 2 * (w * cz + ccz) + f.origin.z,
  };
}

/**
 * `landHeightTable`: the region's LandDefs.LandHeightTable (RegionDesc 0x13000000), for the terrain under each
 * outside doorway (CellDoor.grounded). Without it no doorway's grounding is known.
 */
export interface CellGraphOptions { landHeightTable?: ArrayLike<number> }

/** The human body (Setup 0x02000001): how high it steps up (StepUpHeight, 0.6 m in the end-of-retail DAT). */
const HUMAN_SETUP = 0x02000001;

/** Read every EnvCell of `landblock` (0xXXYY0000) and its doors. */
export function loadCellGraph(cellDat: DatDatabase, portalDat: DatDatabase, landblock: number, opts: CellGraphOptions = {}): CellGraph {
  const lb = (landblock & 0xFFFF0000) >>> 0;
  const envs = new Map<number, Environment | null>();
  const doors = new Map<number, CellDoor[]>();
  const centers = new Map<number, Vec3>();
  const floors = new Map<number, FloorPoly[]>();
  // Each door's polygon and its other side's copy (that cell's portal OtherPortalId), and every door by cell:portal.
  const copies = new Map<CellDoor, { pts: Vec3[]; other: string }>();
  const byPortal = new Map<string, CellDoor>();
  const bodies = new Map<number, { root: CellStruct['cellBSP']['rootNode']; frame: Frame }>();
  let complete = true;
  // The landblock's LandblockInfo says how many EnvCells it has (NumCells, numbered from 0x0100; any past them are
  // orphans). Without it, read on until the first gap. A streamed store answers a cell still in flight with null:
  // a gap below NumCells is a miss, not the end, so the graph is incomplete (not kept) rather than cut short.
  const infoData = cellDat.getFileData((lb | 0xFFFE) >>> 0);
  let info: LandblockInfo | null = null;
  if (infoData) { try { info = new LandblockInfo(new DatReader(infoData)); } catch { info = null; } }
  const last = info ? 0x0100 + info.numCells - 1 : 0xFFFD;
  for (let n = 0x0100; n <= last; n++) {
    const id = (lb | n) >>> 0;
    const data = cellDat.getFileData(id);
    if (!data) { if (info || n === 0x0100) complete = false; if (info) continue; break; } // none at all may be a bundle still in flight
    const cell = new EnvCell(new DatReader(data));
    if (!envs.has(cell.environmentId)) {
      const e = portalDat.getFileData(cell.environmentId);
      envs.set(cell.environmentId, e ? new Environment(new DatReader(e)) : null);
      if (!e) complete = false;
    }
    const struct = envs.get(cell.environmentId)?.cells.get(cell.cellStructure);
    if (struct) {
      const fl = walkablePolys(cell, struct);
      for (const st of cell.staticObjects) {
        const r = staticFloors(portalDat, st.id, st.frame);
        fl.push(...r.polys);
        if (!r.ok) complete = false;
      }
      floors.set(id, fl);
      bodies.set(id, { root: struct.cellBSP?.rootNode, frame: cell.position });
    }
    if (struct) {
      let cx = 0, cy = 0, cz = 0, k = 0;
      for (const v of struct.vertexArray.vertices.values()) {
        const p = frameToParent(cell.position, v.origin);
        cx += p.x; cy += p.y; cz += p.z; k++;
      }
      if (k) centers.set(id, { x: cx / k, y: cy / k, z: cz / k });
    }
    const list: CellDoor[] = [];
    for (const [index, p] of cell.cellPortals.entries()) {
      const poly = struct?.polygons.get(p.polygonId);
      if (!struct || !poly || poly.vertexIndices.length === 0) continue;
      const pts = poly.vertexIndices.map((vi) => frameToParent(cell.position, struct.vertexArray.vertices.get(vi)!.origin));
      const k = pts.length;
      const at = { x: pts.reduce((t, q) => t + q.x, 0) / k, y: pts.reduce((t, q) => t + q.y, 0) / k, z: pts.reduce((t, q) => t + q.z, 0) / k };
      let nx = 0, ny = 0, nz = 0;
      for (let j = 0; j < k; j++) {
        const c = pts[j], n = pts[(j + 1) % k];
        nx += (c.y - n.y) * (c.z + n.z); ny += (c.z - n.z) * (c.x + n.x); nz += (c.x - n.x) * (c.y + n.y);
      }
      const nl = Math.hypot(nx, ny, nz) || 1;
      const normal = { x: nx / nl, y: ny / nl, z: nz / nl };
      const b = p.otherCellId === 0xFFFF ? 0xFFFF : (lb | p.otherCellId) >>> 0;
      const zs = pts.map((q) => q.z);
      const d: CellDoor = { a: id, b, at, normal, height: Math.max(...zs) - Math.min(...zs), bottom: Math.min(...zs) };
      list.push(d);
      copies.set(d, { pts, other: b === 0xFFFF ? '' : `${b}:${p.otherPortalId}` });
      byPortal.set(`${id}:${index}`, d);
    }
    doors.set(id, list);
  }
  ownOpenings(copies, byPortal);
  // Horizontal portals: which side is below, whether its floor climbs to the opening, and where a fall through it lands.
  for (const list of doors.values()) for (const d of list) {
    if (Math.abs(d.normal.z) <= 0.7 || d.b === 0xFFFF) continue;
    const ca = centers.get(d.a), cb = centers.get(d.b);
    if (!ca || !cb) continue;
    const below = ca.z < cb.z ? d.a : d.b;
    const fl = floors.get(below) ?? [];
    const top = fl.reduce((t, f) => Math.max(t, ...f.pts.map((q) => q.z)), -Infinity);
    d.below = below;
    d.climb = top >= d.at.z - CLIMB_REACH_M;
    // A tall slanted split whose low edge is on the lower cell's floor: walked through at that edge (CellDoor.slanted).
    if (d.height !== undefined && d.height >= OPENING_MIN_HEIGHT_M && d.bottom !== undefined && top >= d.bottom - STEP_ONTO_M && top <= d.bottom + STEP_ONTO_M) {
      d.slanted = true;
      d.climb = true;
    }
    // A deck lying in the opening with nothing of the cell under it leading up onto it is no way up, and no landing.
    const apart = d.climb && !d.slanted ? hungDecks(fl, doors.get(below) ?? [], below, d.at.z) : [];
    // (A cell whose whole floor is the deck is stepped onto and off through its opening: that stays level.)
    const rest = fl.filter((f) => !apart.includes(f));
    if (apart.length && rest.length && rest.every((f) => f.pts.every((q) => q.z < d.at.z - CLIMB_REACH_M))) d.climb = false;
    d.landing = floorUnder(d.climb ? fl : rest, d.at.x, d.at.y, d.at.z);
    if (d.landing !== null) d.landingCell = below;
    if (!d.climb && floored(floors.get(below === d.a ? d.b : d.a) ?? [], d)) { d.covered = true; d.landing = null; delete d.landingCell; }
  }
  // A fall down a shaft: no floor of the cell below lies under the opening (an air cell, or a storey with its own hole
  // there), so the body falls on through that cell's floor opening to the first floor under the point. The doll
  // dungeon's rift 0x029002E7 falls through 0x0298, 0x0235, 0x01EE, the edge slivers of 0x01B6, 0x0155 and 0x012C onto
  // 0x010B's floor 42 m down (2026-10-16); with "no landing" every such shaft was unroutable and its depth unknown.
  for (const list of doors.values()) for (const d of list) {
    if (d.below === undefined || d.climb || d.covered || d.landing !== null || d.b === 0xFFFF) continue;
    const l = shaftLanding(doors, floors, d);
    if (l) { d.landing = l.z; d.landingCell = l.cell; }
  }
  const airCells = new Set([...floors].filter(([, f]) => f.length === 0).map(([c]) => c));
  // A thin floorless cell a stair climbs straight through (the archmage tower's 0.2 m slab 0xA9B4011E between
  // the stair's top at 68.8 and the upper floor at 69): the stair that climbs into it climbs on out of it.
  for (const c of [...airCells]) {
    const list = doors.get(c) ?? [];
    const into = list.filter((d) => d.below !== undefined && d.below !== c && d.climb);
    const out = list.filter((d) => d.below === c && into.some((i) => d.at.z - i.at.z <= CLIMB_REACH_M));
    if (!into.length || !out.length) continue;
    airCells.delete(c);
    for (const d of out) {
      d.climb = true;
      // The upper cell's copy of the same opening.
      for (const e of doors.get(d.b) ?? []) if (e.b === c && samePoint(e.at, d.at)) e.climb = true;
    }
  }
  const inCell = (cell: number, p: Vec3): boolean => {
    const c = bodies.get(cell >>> 0);
    return !c || pointInCell(c.root, c.frame.origin, c.frame.orientation, p);
  };
  const graph: CellGraph = { landblock: lb, doors, centers, airCells, floors, inCell, complete };
  meetDecks(graph);
  if (info && opts.landHeightTable) {
    const r = groundExits(graph, cellDat, portalDat, info, opts.landHeightTable);
    if (!r) graph.complete = false;
  }
  return graph;
}

/**
 * Every floor of the landblock's cells under (x, y) (landblock frame): one entry per cell and floor height, highest
 * first. A map coordinate names a point seen from above (VirindiTank's nav points and Decal's coordinates are a dungeon
 * landblock's own frame / 240, as ACE Position.GetMapCoords), so a point in a dungeon is in the cell whose floor is
 * under it; on a dungeon's stacked floors there is one per storey, and the caller picks the storey (its height).
 */
export function floorsAt(g: CellGraph, x: number, y: number): Array<{ cell: number; z: number }> {
  const out: Array<{ cell: number; z: number }> = [];
  // A deck in a floor opening: a body on it is in the cell over the opening (its spheres are), so that cell comes first.
  for (const [cell, own] of g.floors ?? []) if (!own.length) for (const deck of decksOf(g, cell)) for (const f of deck.polys) {
    if (!insideXY(f.pts, x, y)) continue;
    const z = zOn(f, x, y);
    if (z >= deck.level - BODY_CENTRE_M && !out.some((o) => o.cell === cell && Math.abs(o.z - z) < 0.05)) out.push({ cell, z });
  }
  for (const [cell, fl] of g.floors ?? []) {
    for (const f of fl) {
      if (!insideXY(f.pts, x, y)) continue;
      const z = zOn(f, x, y);
      if (!out.some((o) => o.cell === cell && Math.abs(o.z - z) < 0.05)) out.push({ cell, z });
    }
  }
  return out.sort((a, b) => b.z - a.z);
}

/**
 * Where a body stands in cell `cell` (landblock frame): on its floor under the middle of its geometry when there is
 * floor there, else on the middle of its largest walkable polygon (a ramp's, a ring corridor's). Null for a cell the
 * graph doesn't hold or one with no floor (the air over a pit); a catwalk through such a cell is its floor (decksOf). `walk_to target="0x039C0104"` named a cell, and the
 * walk took the id for an object and answered "target vanished" (Bulwark, Hollow Lair 0x039C, 2026-10-16).
 */
/**
 * The first and last interior cell ids of the graph's landblock (0xXXYY0100 … its last EnvCell): what a cell id of
 * this dungeon can be. Null for a landblock with none. Bulwark noted the Horrible Mu-miyahs' cells as 0x01850248 /
 * 024E / 0214 from the world DB's decimal obj_Cell_Id (25493832 = 0x01850148), cells Daiklos (0x0100–0x0210) has not
 * (2026-10-16).
 */
export function cellIdRange(g: CellGraph): { first: number; last: number } | null {
  let first = Infinity, last = -Infinity;
  for (const c of g.doors.keys()) { if ((c & 0xffff) < 0x100) continue; first = Math.min(first, c >>> 0); last = Math.max(last, c >>> 0); }
  return Number.isFinite(first) ? { first, last } : null;
}

export function cellStandPoint(g: CellGraph, cell: number): Vec3 | null {
  const own = g.floors?.get(cell >>> 0) ?? [];
  if (own.length) return middleStand(g, cell, own);
  // No floor of its own: on a deck through it, or at the top of a stair that comes up into it, where a body's lower
  // sphere is in this cell and not in the one under (or in none: a surface that pokes up past the opening).
  const held = (p: Vec3): boolean => g.inCell?.(cell, { ...p, z: p.z + BODY_CENTRE_M }) ?? true;
  const fl = standingFloors(g, cell);
  const mid = fl.length ? middleStand(g, cell, fl) : null;
  // The one with the most room round it: a stair's opening has its rail in it too, and the rail's flat top is the only
  // surface wholly at the opening's height (0x0120011E: 0.6 m wide at y -41.4, the stair 3.3 m wide beside it at y -43.4),
  // so the walk to that cell was sent onto the rail.
  const decks = decksOf(g, cell);
  const room = (p: Vec3): number => Math.max(0, ...decks.flatMap((d) => d.polys)
    .filter((f) => insideXY(f.pts, p.x, p.y) && Math.abs(zOn(f, p.x, p.y) - p.z) < 0.05).map((f) => edgeRoom(f, p)));
  let best = mid && held(mid) ? { p: mid, r: room(mid) } : null;
  if (best && best.r >= STAND_ROOM_M) return best.p;
  for (const d of decks) for (const f of d.polys) {
    const p = middleOf([f], (q) => q.z >= d.level - BODY_CENTRE_M && held(q));
    if (p && (!best || room(p) > best.r + 0.05)) best = { p, r: room(p) };
  }
  return best?.p ?? null;
}

/** A body's radius (m, the human Setup's 0.48): floor this far round a point all lies under it. */
const STAND_ROOM_M = 0.48;

/** How far `p` (seen from above) is from the nearest edge of `f`. */
function edgeRoom(f: FloorPoly, p: Vec3): number {
  let r = Infinity;
  for (let i = 0, j = f.pts.length - 1; i < f.pts.length; j = i++) {
    const a = f.pts[j], b = f.pts[i], dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
    const t = l2 > 1e-9 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
    r = Math.min(r, Math.hypot(a.x + dx * t - p.x, a.y + dy * t - p.y));
  }
  return r;
}

/** The point of `cell`'s surfaces `fl` under its middle, else the middle of the widest one. */
function middleStand(g: CellGraph, cell: number, fl: FloorPoly[]): Vec3 {
  const c = g.centers?.get(cell >>> 0);
  if (c) {
    const under = fl.filter((f) => insideXY(f.pts, c.x, c.y)).map((f) => zOn(f, c.x, c.y)).sort((a, b) => Math.abs(a - c.z) - Math.abs(b - c.z));
    if (under.length) return { x: c.x, y: c.y, z: under[0] };
  }
  const area = (f: FloorPoly): number => {
    let s = 0;
    for (let i = 0, j = f.pts.length - 1; i < f.pts.length; j = i++) s += (f.pts[j].x + f.pts[i].x) * (f.pts[j].y - f.pts[i].y);
    return Math.abs(s) / 2;
  };
  const big = [...fl].sort((a, b) => area(b) - area(a))[0];
  const x = big.pts.reduce((s, p) => s + p.x, 0) / big.pts.length, y = big.pts.reduce((s, p) => s + p.y, 0) / big.pts.length;
  return { x, y, z: zOn(big, x, y) };
}

/** Height of polygon `f`'s plane at (x, y). */
const zOn =(f: FloorPoly, x: number, y: number): number => (f.d - f.n.x * x - f.n.y * y) / f.n.z;

/** Surfaces farther apart than this seen from above (m, their boxes) have no step between them (hungDecks). */
const HUNG_GAP_M = 0.5;

/**
 * The surfaces of a cell that lie at the opening `top` over it and hang there: none of its other floors, nor a doorway of
 * its own, comes within CLIMB_REACH_M of them or of what they join (boxes, so anything near counts as a way up). A pit
 * cell's catwalk is one: Mountain Keep's 0x01D20124 has its deck at −6 and its floor at −12, and nothing between.
 */
function hungDecks(fl: FloorPoly[], doors: CellDoor[], cell: number, top: number): FloorPoly[] {
  type Box = [number, number, number, number, number, number];
  const box = (pts: Vec3[]): Box => {
    const xs = pts.map((q) => q.x), ys = pts.map((q) => q.y), zs = pts.map((q) => q.z);
    return [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys), Math.min(...zs), Math.max(...zs)];
  };
  const near = (a: Box, b: Box): boolean => a[0] <= b[1] + HUNG_GAP_M && b[0] <= a[1] + HUNG_GAP_M && a[2] <= b[3] + HUNG_GAP_M && b[2] <= a[3] + HUNG_GAP_M
    && a[4] <= b[5] + CLIMB_REACH_M && b[4] <= a[5] + CLIMB_REACH_M;
  const boxes = new Map(fl.map((f) => [f, box(f.pts)]));
  // A shelf under another, no body's height between, is no step up to it: the bookcases of 0x01200116 (boards 0.4 m
  // apart, z 0.4 to 2.8, each right under the next) read as a stair to the cell over them.
  const covers = (t: Box, b: Box): boolean => t[4] > b[5] + 0.3 && t[4] < b[5] + 1.5
    && t[0] <= b[0] + 0.05 && t[1] >= b[1] - 0.05 && t[2] <= b[2] + 0.05 && t[3] >= b[3] - 0.05;
  const shelves = fl.filter((f) => fl.some((o) => covers(boxes.get(o)!, boxes.get(f)!)));
  const steps = fl.filter((f) => !shelves.includes(f));
  // Its doorways a body comes in by: not the openings in its ceiling.
  const ways = doors.filter((d) => !(Math.abs(d.normal.z) > 0.7 && !d.slanted && d.at.z >= top - CLIMB_REACH_M)).map((d) => box(d.outline ?? [d.at]))
    .map((b): Box => [b[0], b[1], b[2], b[3], b[4], b[4]]);
  const left = new Set(steps.filter((f) => boxes.get(f)![5] >= top - CLIMB_REACH_M));
  const out: FloorPoly[] = [];
  while (left.size) {
    const group = [left.values().next().value!];
    left.delete(group[0]);
    let hung = true;
    for (let i = 0; i < group.length; i++) {
      const b = boxes.get(group[i])!;
      if (b[4] < top - CLIMB_REACH_M || ways.some((w) => near(b, w))) hung = false;
      for (const f of steps) if (!group.includes(f) && near(b, boxes.get(f)!)) { group.push(f); left.delete(f); }
    }
    if (hung) out.push(...group);
  }
  return out.length ? [...out, ...shelves] : out;
}

/** How far apart (seen from above) two surfaces' edges may be and still join: a body's foot crosses the seam. */
const SEAM_M = 0.25;

/**
 * Whether a body steps from surface `a` onto surface `b`: a corner of one lies on an edge of the other (within
 * SEAM_M seen from above) no more than a step (`step`) above or below it.
 */
function joins(a: FloorPoly, b: FloorPoly, step: number): boolean {
  const touch = (p: FloorPoly, q: FloorPoly): boolean => {
    for (const v of p.pts) {
      for (let i = 0; i < q.pts.length; i++) {
        const e0 = q.pts[i], e1 = q.pts[(i + 1) % q.pts.length];
        const ex = e1.x - e0.x, ey = e1.y - e0.y;
        const l2 = ex * ex + ey * ey;
        const t = l2 > 0 ? Math.max(0, Math.min(1, ((v.x - e0.x) * ex + (v.y - e0.y) * ey) / l2)) : 0;
        const cx = e0.x + ex * t, cy = e0.y + ey * t;
        if (Math.hypot(v.x - cx, v.y - cy) <= SEAM_M && Math.abs(v.z - (e0.z + (e1.z - e0.z) * t)) <= step) return true;
      }
    }
    return false;
  };
  return touch(a, b) || touch(b, a);
}

/**
 * Mark each outside doorway grounded or not (CellDoor.grounded) and keep the surfaces outside it
 * (CellGraph.exitFloors). The surfaces are the walkable physics polygons of the landblock's buildings and
 * statics (LandblockInfo Buildings and Objects); the ground is the terrain (CellLandblock heights through the
 * LandHeightTable, split as the client splits it). From the surface a body stands on just outside the doorway,
 * the walk spreads to every surface that joins it a step up or down (the human StepUpHeight); it is grounded
 * when one of them meets the terrain. Returns false when a file it needed was not readable yet.
 */
function groundExits(g: CellGraph, cellDat: DatDatabase, portalDat: DatDatabase, info: LandblockInfo, table: ArrayLike<number>): boolean {
  const lbData = cellDat.getFileData((g.landblock | 0xFFFF) >>> 0);
  const humanData = portalDat.getFileData(HUMAN_SETUP);
  if (!lbData || !humanData) return false;
  let land: CellLandblock, step: number;
  try { land = CellLandblock.read(new DatReader(lbData)); step = new SetupModel(new DatReader(humanData)).stepUpHeight; } catch { return true; }
  const heights = land.heights.map((h) => table[h]);
  const bx = (g.landblock >>> 24) & 0xFF, by = (g.landblock >>> 16) & 0xFF;
  const ground = (x: number, y: number): number => TerrainCollision.sampleHeight(heights, x, y, bx, by);
  const polys: FloorPoly[] = [];
  let ok = true;
  for (const b of info.buildings) { const r = staticFloors(portalDat, b.modelId, b.frame); polys.push(...r.polys); ok &&= r.ok; }
  for (const o of info.objects) { const r = staticFloors(portalDat, o.id, o.frame); polys.push(...r.polys); ok &&= r.ok; }
  // A surface meets the terrain where a corner is within a step of it, or its edge passes through it.
  const meetsGround = (f: FloorPoly): boolean => {
    let above = false, below = false;
    for (const v of f.pts) {
      const dz = v.z - ground(v.x, v.y);
      if (Math.abs(dz) <= step) return true;
      if (dz > 0) above = true; else below = true;
    }
    return above && below;
  };
  const exitFloors = new Map<CellDoor, FloorPoly[]>();
  for (const list of g.doors.values()) for (const d of list) {
    if (d.b !== 0xFFFF || !(walkableExit(d) || lowDoorway(d)) || d.bottom === undefined) continue;
    const c = g.centers?.get(d.a);
    const h = Math.hypot(d.normal.x, d.normal.y);
    if (!c) continue;
    const nx = d.normal.x / h, ny = d.normal.y / h;
    const side = (c.x - d.at.x) * nx + (c.y - d.at.y) * ny > 0 ? -1 : 1;
    // Where a body's feet are just through the doorway, on the outside.
    const q = { x: d.at.x + side * nx * 0.3, y: d.at.y + side * ny * 0.3 };
    const feet = d.bottom;
    const seen = new Set<FloorPoly>(polys.filter((f) => insideXY(f.pts, q.x, q.y) && Math.abs(zOn(f, q.x, q.y) - feet) <= step));
    const queue = [...seen];
    let grounded = Math.abs(ground(q.x, q.y) - feet) <= step;
    for (let i = 0; i < queue.length; i++) {
      const f = queue[i];
      if (meetsGround(f)) grounded = true;
      for (const o of polys) if (!seen.has(o) && joins(f, o, step)) { seen.add(o); queue.push(o); }
    }
    d.grounded = grounded;
    exitFloors.set(d, queue);
  }
  g.exitFloors = exitFloors;
  return ok;
}

/** A graph read while a file of it was still on its way is read again after this long (ms). */
export const INCOMPLETE_GRAPH_KEEP_MS = 1000;
/**
 * The landblocks' cell graphs for the agent's routes and map coordinates. One read while a streamed file was still in
 * flight may lack doors or floors: it stands in for INCOMPLETE_GRAPH_KEEP_MS and is then read again, until it is complete.
 * It was read again at every route and floor asked of it, 32-59 ms each at 0x8904 and dozens of them a routine step.
 */
export function cellGraphCache(load: (landblock: number) => CellGraph, now: () => number): (cell: number) => CellGraph {
  const kept = new Map<number, { g: CellGraph; until: number }>();
  return (cell) => {
    const lb = (cell & 0xffff0000) >>> 0;
    const had = kept.get(lb);
    if (had && now() < had.until) return had.g;
    const g = load(lb);
    kept.set(lb, { g, until: g.complete === false ? now() + INCOMPLETE_GRAPH_KEEP_MS : Infinity });
    return g;
  };
}

/** Whether `p` (feet) stands on one of the surfaces outside doorway `d`: already up on its porch. */
function standsOutside(g: CellGraph, d: CellDoor, p: Vec3): boolean {
  return (g.exitFloors?.get(d) ?? []).some((f) => insideXY(f.pts, p.x, p.y) && Math.abs(zOn(f, p.x, p.y) - p.z) <= 0.5);
}

const dist = (p: Vec3, q: Vec3): number => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);

/**
 * A route point: a doorway's centroid (`floor` when it is a horizontal portal, |normal.z| > 0.7) or the target.
 * `feet` is a wall doorway's floor height, where a body's feet pass through it. The centroid is
 * 1.25–1.55 m above that in a 2.5–3.1 m door: the Holtburg tavern, 2026-10-09.
 */
export type RoutePoint = Vec3 & { floor?: boolean; feet?: number; drop?: number; landing?: number;
  /** A wall doorway's opening top (its floor `feet` plus its height): a ramp may cross it well above its floor. */
  top?: number;
  /** The route's end: where a body stands to deal with a goal across a counter or window (counterSpot), not the goal itself. */
  across?: boolean;
  /**
   * Reached by a running jump across a floorless cell (RouteOptions.jumpAcross): the gap's width, metres. The doorway
   * at the near lip is left out of the route: the walk's jump search finds the edge and the leap (navPlanner).
   */
  leap?: number };
const withFeet = (d: CellDoor, p: Vec3): RoutePoint => (d.bottom === undefined ? p : { ...p, feet: d.bottom, ...(d.height !== undefined && d.height > 0 ? { top: d.bottom + d.height } : {}) });

/** Two points within 1 cm: the same doorway (each side's copy of a door shares its centroid). */
export const samePoint = (p: Vec3, q: Vec3): boolean => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z) < 0.01;

/**
 * The shortest route from `from` in cell `fromCell` to `to` in cell `toCell`:
 * the doorway centroids to pass through, then `to`. Doorways at an `avoid`
 * point are left out (a floor portal found to be a drop, not a stair). Nodes are the doors;
 * two doors of one cell are joined by their straight-line distance. A door is
 * shared by the cells on both sides, so its two halves (each cell's own copy)
 * are merged by key a<b. Returns null when no route exists.
 */
export function findRoute(g: CellGraph, fromCell: number, from: Vec3, toCell: number, to: Vec3, avoid: Vec3[] = [], opts: RouteOptions = {}): RoutePoint[] | null {
  // Through body-sized openings when there's a way; any opening beats none.
  const all = opts.avoid?.length ? [...avoid, ...opts.avoid] : avoid;
  return searchRoute(g, fromCell, from, toCell, to, all, true, opts) ?? (opts.bodyOnly ? null : searchRoute(g, fromCell, from, toCell, to, all, false, opts));
}

/**
 * `maxDrop`: the highest fall through a floor opening the route may take (metres; default no limit).
 * The agent sets it from the fall damage the player's health can take (jumpPlan.safeDropHeight).
 */
export interface RouteOptions {
  maxDrop?: number;
  /**
   * Where a door stands that a Use did not open (locked, or opened only by a key or a quest item): every doorway
   * within CLOSED_DOOR_M of one is left out of the route. The Holtburg drudge statue's Pedestal Weak Spot (a Door
   * weenie in the pedestal's opening 0xA9B40178) sent a walk to open it again and again (2026-10-11).
   * `only`: just the doorway at that point (its feet, as a route point gives it), not those beside it.
   */
  closed?: Array<Vec3 & { only?: boolean }>;
  /**
   * Whether the body walks from where it stands to a point (the walk's collision probe). A `closed` door leaves out every
   * doorway near it, the one behind you too: Yanshi Tunnels' locked door 0x01D00107 stands in a cell 0.5 m deep between
   * two doorways, and the Use leaves the body in it, so every walk refused there had "no doorway route" out of the cell
   * and gave up against the door, though 0x01D00100 has an open way round (2026-12-23). A left-out doorway of the start
   * cell counts again, for leaving it, when the body walks to STEP_THROUGH_M past it.
   */
  walksTo?: (p: Vec3) => boolean;
  /**
   * Doorways (their centroids, as a route point gives them) the walk found it can't pass: a fall through a
   * floor opening with a rail round it higher than the player's jump clears. The AC1999 tutorial's balcony
   * fence is 2 m tall: below Jump 65 the way down is the ramp and the key room's locked door (2026-10-11).
   */
  avoid?: Vec3[];
  /** Only openings a body walks through (no window or counter as a last resort). */
  bodyOnly?: boolean;
  /**
   * The widest gap (metres, seen from above) the player's running jump crosses with room to land: a route may go
   * across a floorless cell from one wall doorway to another at the same height (LEAP_RISE_M) no farther apart.
   * The doll dungeon's upper floor (landblock 0x0290) is two halves joined only across the 10 m rift 0x029002E7 over a
   * 42 m shaft; the far half's ramps are the way down to its lower floors (2026-10-16). Unset: no leaps.
   */
  jumpAcross?: number;
  /**
   * Leaps not to take, by where they land (a route point's leap point, LEAP_LAND_M past the far lip): a leap whose landing
   * doorway is within NO_LEAP_NEAR_M of one is left out, in that direction only. The agent fills it with the leaps its
   * own jump failed this session (no take-off found, or came down short). Mountain Keep's 7.1 m corner leap over the pit
   * 0x01D202A7 from 0x02A6 to 0x029D was planned into every walk to 0x01D20340 from the east, 20+ times on 2026-10-17,
   * though no take-off search found it from that side (soldier.log 20:27:33Z: 1566 points) and the one jump came down
   * short (04:22Z); the other way (0x029D → 0x02A6) carries.
   */
  noLeapTo?: Vec3[];
  /**
   * Filled (when given) with every cell a body gets to from the start by the route's own rules when no route reaches the
   * goal: the part of the dungeon you can walk (routeCutOff). Air cells are left out, but for those with a deck you get onto.
   */
  reached?: Set<number>;
}

/** A leap left out (RouteOptions.noLeapTo) lands this near (m, seen from above; within 2 m of height) its landing doorway. */
export const NO_LEAP_NEAR_M = 2.5;
/** Whether a leap landing at doorway `d` is one left out (RouteOptions.noLeapTo). */
const leftOut = (d: CellDoor, noLeapTo: Vec3[] | undefined): boolean => !!noLeapTo?.some((p) => Math.hypot(p.x - d.at.x, p.y - d.at.y) <= NO_LEAP_NEAR_M && Math.abs(p.z - (d.bottom ?? d.at.z)) < 2);
/** A leap's two doorways may differ this much in sill height (m): across, not up onto a ledge. */
export const LEAP_RISE_M = 1;
/** A leap across a gap costs this much extra route length: a walk round up to this much longer is taken instead. */
export const LEAP_PENALTY_M = 20;

/** How near a doorway a door that would not open stands (seen from above; within 3 m of height). */
export const CLOSED_DOOR_M = 2.5;
/** How far past a doorway the body must walk for it to be open from here (RouteOptions.walksTo): clear of its frame. */
export const STEP_THROUGH_M = 0.6;
/** A `closed` point for one doorway only (`only`) is that doorway's own: within this of it (m). */
const SAME_DOORWAY_M = 0.1;
const shutIn = (d: CellDoor, closed: RouteOptions['closed']): boolean => {
  const at = d.slanted ? slantFoot(d) : d.at;
  return !!closed?.some((c) => Math.hypot(c.x - at.x, c.y - at.y) <= (c.only ? SAME_DOORWAY_M : CLOSED_DOOR_M) && Math.abs(c.z - (d.bottom ?? d.at.z)) <= 3);
};

/**
 * Where a slanted split (CellDoor.slanted) meets the lower cell's floor, under its centroid's line of steepest descent:
 * the point a body walks through it at (the plane's low edge, at its bottom). Its centroid is the plane's middle, over
 * the lower floor but up on the upper side's slope: Tusker Habitat's 0x0107 / 0x0108 split centroid (12.8, −60, −10.3)
 * has its low edge at (10, −60, −12), where the sunken strip 0x0108 meets the room's flat floor.
 */
export function slantFoot(d: CellDoor): Vec3 {
  const nz = d.normal.z;
  if (d.bottom === undefined || Math.abs(nz) < 1e-6) return d.at;
  // The plane's height gradient (dz/dx, dz/dy); down it from the centroid to the bottom.
  const gx = -d.normal.x / nz, gy = -d.normal.y / nz, g2 = gx * gx + gy * gy;
  if (g2 < 1e-6) return d.at;
  const k = (d.at.z - d.bottom) / g2;
  return { x: d.at.x - gx * k, y: d.at.y - gy * k, z: d.bottom };
}

/**
 * A fall through an opening costs this much extra route length: a walk round by stairs or a ramp up
 * to this much longer is taken instead (the agent walks when a walk exists, and drops only when not).
 */
export const DROP_PENALTY_M = 30;

/** The highest sill a body walks up onto (m): the human Setup's StepUpHeight (0x02000001), with a little play. */
export const SILL_STEP_M = 0.61;
/**
 * Climbing over a sill higher than that costs this much extra route length: a way round up to this much longer is taken
 * instead. No walk gets over one; at best the walk's jump search finds a hop, after it has stood through the two searches
 * on foot before it (about 17 s, 120 m of running), and most are windows no hop gets through. The inner square of the
 * Abandoned Tumerok Site (0x0284) has a slit in each corner, its sill 1 m over the floor and 2 m tall (0x028401F3 →
 * 0x01F2 → 0x01F1): tall enough to pass for a doorway, so every walk out of that corner stood 56 s at it (2026-12-23).
 */
export const SILL_PENALTY_M = 100;

const insideOf = (pts: Vec3[], x: number, y: number): boolean => {
  let odd = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i], b = pts[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) odd = !odd;
  }
  return odd;
};

const sills = new WeakMap<CellGraph, Map<CellDoor, number | null>>();
/**
 * How far the bottom of upright doorway `d` stands over the floor a body comes to it on from inside cell `c` (m): the
 * least rise over the floors (each cell's own and its statics': a stair, a ledge) just inside it, across its width.
 * Negative or 0: level, or a step down. Null: not an upright doorway, or no floor known there. `d` is `c`'s own copy.
 */
export function sillRise(g: CellGraph, d: CellDoor, c: number): number | null {
  const h = Math.hypot(d.normal.x, d.normal.y), mid = g.centers?.get(c);
  if (h < 0.7 || d.slanted || d.bottom === undefined || !mid || !g.floors) return null;
  let known = sills.get(g);
  if (!known) sills.set(g, known = new Map());
  const was = known.get(d);
  if (was !== undefined) return was;
  const side = (mid.x - d.at.x) * d.normal.x + (mid.y - d.at.y) * d.normal.y > 0 ? 1 / h : -1 / h;
  const nx = d.normal.x * side, ny = d.normal.y * side;
  let least: number | null = null;
  for (const o of [0.15, 0.4, 0.7]) for (const t of [-0.5, 0, 0.5]) {
    const x = d.at.x + nx * o - ny * t, y = d.at.y + ny * o + nx * t;
    for (const cell of [d.a, d.b]) for (const f of g.floors.get(cell >>> 0) ?? []) {
      if (!insideOf(f.pts, x, y)) continue;
      const rise = d.bottom - (f.d - f.n.x * x - f.n.y * y) / f.n.z;
      // A floor well over the sill is another storey's (or a shelf in the doorway), not the one you come on.
      if (rise > -SILL_STEP_M && (least === null || rise < least)) least = rise;
    }
  }
  known.set(d, least);
  return least;
}

/**
 * Passing door `d` from inside cell `c`: up through a floor opening only where a stair climbs to it,
 * down through one by its stair or as a fall onto a floor under it no higher than `maxDrop`.
 */
function passable(d: CellDoor, c: number, maxDrop: number): boolean {
  if (d.below === undefined || d.climb) return true;
  if (d.below === c) return false; // up through a hole in the ceiling: no floor reaches it
  return d.landing !== null && d.landing !== undefined && d.at.z - d.landing <= maxDrop;
}

/** A doorway as the route search reads it: its node (one for both cells' copies of it) and that node's point. */
interface IndexedDoor { d: CellDoor; cell: number; k: string; p: RoutePoint; low: boolean }
const doorIndexes = new WeakMap<CellGraph, { all: IndexedDoor[]; byCell: Map<number, IndexedDoor[]> }>();
/**
 * The graph's doorways with what every search asks of each of them, worked out once per graph. A search built the nodes'
 * names and points for every doorway of the landblock afresh, and named a room's doorways again at each step: 9 ms to find
 * no way through 0x8904's 1,750 doorways, asked of every monster near a melee routine (PERF.routine-nav-plan-stall-in-crowd).
 */
function doorIndex(g: CellGraph): { all: IndexedDoor[]; byCell: Map<number, IndexedDoor[]> } {
  let ix = doorIndexes.get(g);
  if (ix) return ix;
  ix = { all: [], byCell: new Map() };
  for (const [cell, list] of g.doors) {
    const mine = list.map((d): IndexedDoor => {
      const fall = d.below !== undefined && !d.climb && d.landing !== null && d.landing !== undefined;
      const p: RoutePoint = Math.abs(d.normal.z) > 0.7 && !d.slanted ? { ...d.at, floor: true, ...(fall ? { drop: d.at.z - d.landing!, landing: d.landing! } : {}) } : withFeet(d, d.slanted ? slantFoot(d) : d.at);
      return { d, cell, k: d.a < d.b ? `${d.a}:${d.b}` : `${d.b}:${d.a}`, p, low: tooLow(d) };
    });
    ix.byCell.set(cell, mine);
    for (const e of mine) ix.all.push(e);
  }
  doorIndexes.set(g, ix);
  return ix;
}

/** The search's open nodes, nearest first; of two as near, the one opened first. */
class OpenNodes {
  private heap: Array<{ n: string; d: number; seq: number }> = [];
  private seqOf = new Map<string, number>();
  private before(a: { d: number; seq: number }, b: { d: number; seq: number }): boolean { return a.d < b.d || (a.d === b.d && a.seq < b.seq); }
  push(n: string, d: number): void {
    let seq = this.seqOf.get(n);
    if (seq === undefined) this.seqOf.set(n, seq = this.seqOf.size);
    const h = this.heap, e = { n, d, seq };
    let i = h.length;
    for (h.push(e); i > 0;) { const up = (i - 1) >> 1; if (!this.before(e, h[up])) break; h[i] = h[up]; i = up; }
    h[i] = e;
  }
  pop(): { n: string; d: number } | undefined {
    const h = this.heap, top = h[0], e = h.pop();
    if (!e || !h.length) return top;
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= h.length) break;
      if (c + 1 < h.length && this.before(h[c + 1], h[c])) c++;
      if (!this.before(h[c], e)) break;
      h[i] = h[c]; i = c;
    }
    h[i] = e;
    return top;
  }
}

function searchRoute(g: CellGraph, fromCell: number, from: Vec3, toCell: number, to: Vec3, avoid: Vec3[], bodySized: boolean, opts: RouteOptions = {}): RoutePoint[] | null {
  const maxDrop = opts.maxDrop ?? Infinity;
  fromCell >>>= 0; toCell >>>= 0;
  if (fromCell === toCell) return [to];
  const index = doorIndex(g);
  // Node positions: average both sides' centroid copies (they coincide up to float error).
  const pos = new Map<string, RoutePoint>();
  const door = new Map<string, CellDoor>();
  const cellsOf = new Map<string, number[]>();
  // Doorways out of the start cell a shut door leaves out that the body walks out by all the same (walksTo).
  const outBy = new Set<string>();
  const usable = ({ d, k, low }: IndexedDoor): boolean => d.b !== 0xFFFF && !(bodySized && low) && !avoid.some((a) => samePoint(a, d.at)) && (!shutIn(d, opts.closed) || outBy.has(k));
  const mid = opts.walksTo && opts.closed?.length ? g.centers?.get(fromCell) : undefined;
  if (mid) for (const { d, k } of index.byCell.get(fromCell) ?? []) {
    const h = Math.hypot(d.normal.x, d.normal.y);
    if (h < 0.5 || !shutIn(d, opts.closed)) continue;
    const out = ((mid.x - d.at.x) * d.normal.x + (mid.y - d.at.y) * d.normal.y > 0 ? -1 : 1) * STEP_THROUGH_M / h;
    if (opts.walksTo!({ x: d.at.x + d.normal.x * out, y: d.at.y + d.normal.y * out, z: from.z })) outBy.add(k);
  }
  // Each room's doorways this search may use.
  const doorsOf = new Map<number, IndexedDoor[]>();
  for (const e of index.all) {
    if (!usable(e)) continue;
    const { d, cell, k } = e;
    if (!door.has(k)) { door.set(k, d); pos.set(k, e.p); }
    const cs = cellsOf.get(k);
    if (cs) cs.push(cell); else cellsOf.set(k, [cell]);
    const mine = doorsOf.get(cell);
    if (mine) mine.push(e); else doorsOf.set(cell, [e]);
  }
  const START = 'start', GOAL = 'goal';
  const best = new Map<string, number>([[START, 0]]);
  const prev = new Map<string, string>();
  const open = new OpenNodes();
  open.push(START, 0);
  const done = new Set<string>();
  const posOf = (n: string): RoutePoint => (n === START ? from : n === GOAL ? to : pos.get(n)!);
  // Doors reached by a leap across an air cell, and the gap's width.
  const leapTo = new Map<string, number>();
  const floorSide = (n: string, c: number): boolean => (cellsOf.get(n) ?? []).some((x) => x !== c && (!g.airCells?.has(x) || decksAt(g, x, door.get(n)!).length > 0));
  /** From wall doorway `n` into air cell `c` across to wall doorway `m` of it: the gap's width when a jump makes it. */
  const leapAcross = (n: string, m: string, c: number): number | undefined => {
    const reach = opts.jumpAcross;
    if (!reach || n === START || m === GOAL) return undefined;
    const dn = door.get(n), dm = door.get(m);
    if (!dn || !dm || Math.abs(dn.normal.z) > 0.7 || Math.abs(dm.normal.z) > 0.7) return undefined;
    if (Math.abs((dn.bottom ?? dn.at.z) - (dm.bottom ?? dm.at.z)) > LEAP_RISE_M) return undefined;
    const w = Math.hypot(dn.at.x - dm.at.x, dn.at.y - dm.at.y);
    if (leftOut(dm, opts.noLeapTo)) return undefined;
    // Floor on both sides: a leap from a ledge to a ledge, never on into more air.
    return w <= reach && floorSide(n, c) && floorSide(m, c) ? w : undefined;
  };
  /** Whether doorways `n` and `m` of floorless cell `c` stand on one bridge through it (bridgeAcross). */
  const bridged = (n: string, m: string, c: number): boolean => {
    const dn = door.get(n), dm = door.get(m);
    return !!dn && !!dm && bridgeAcross(g, c, dn, dm);
  };
  // Ends on a catwalk through a floorless cell: only what the same deck joins is walked to (or from) there.
  const fromDecks = decksUnder(g, fromCell, from), toDecks = decksUnder(g, toCell, to);
  /** Upright doorway `n` of floorless cell `c` off every one of these decks: open air between. */
  const offDeck = (n: string, c: number, decks: Deck[]): boolean => {
    const d = door.get(n);
    return decks.length > 0 && !!d && (Math.abs(d.normal.z) <= 0.7 || !!d.slanted) && !decksAt(g, c, d).some((k) => decks.includes(k));
  };
  // Cells a node touches: start/goal are inside one cell, a door joins two.
  const cellsAt = (n: string): number[] => (n === START ? [fromCell] : n === GOAL ? [toCell] : cellsOf.get(n) ?? []);
  for (let at = open.pop(); at; at = open.pop()) {
    const { n, d: nd } = at;
    if (done.has(n)) continue; // opened again nearer since, and walked from there
    if (n === GOAL) break;
    done.add(n);
    for (const c of cellsAt(n)) {
      const mine = doorsOf.get(c) ?? [];
      const next = mine.map((e) => e.k);
      if (c === toCell) next.push(GOAL);
      for (const m of next) {
        if (m === n || done.has(m)) continue;
        const dm = door.get(m);
        if (dm && !passable(dm, c, maxDrop)) continue;
        // Through a floor opening nothing climbs to, a body has fallen into the cell below: not on along this one's decks.
        const dn = door.get(n);
        if (dn && dn.below !== undefined && dn.below !== c && !dn.climb && g.airCells?.has(c)) continue;
        if (n === START && m !== GOAL && offDeck(m, c, fromDecks)) continue;
        if (m === GOAL && n !== START && offDeck(n, c, toDecks)) continue;
        // In a cell with no floor the only way on is down through its floor opening (from where we
        // stand, any way: a body reported in one is at its edge, or already falling), or a jump across it.
        let leap: number | undefined;
        if (n !== START && g.airCells?.has(c) && m !== GOAL && !(dm && dm.below !== undefined && dm.below !== c) && !bridged(n, m, c)) {
          leap = leapAcross(n, m, c);
          if (leap === undefined) continue;
        }
        // Up over a sill no step climbs, from this side of it. Two cells can share a doorway and the window over it (0x0002,
        // cells 0x209 / 0x1FB): one node here, and high only when every opening between them is.
        const own = dm && leap === undefined ? mine.filter((x) => x.k === m) : [];
        const high = own.length > 0 && own.every((x) => (sillRise(g, x.d, c) ?? 0) > SILL_STEP_M);
        const d = nd + dist(posOf(n), posOf(m)) + (posOf(m).drop !== undefined ? DROP_PENALTY_M : 0) + (leap !== undefined ? LEAP_PENALTY_M : 0) + (high ? SILL_PENALTY_M : 0);
        if (d < (best.get(m) ?? Infinity)) {
          best.set(m, d); prev.set(m, n); open.push(m, d);
          if (leap !== undefined) leapTo.set(m, leap); else leapTo.delete(m);
        }
      }
    }
  }
  if (!best.has(GOAL)) {
    if (opts.reached) {
      opts.reached.add(fromCell);
      for (const k of best.keys()) for (const c of cellsOf.get(k) ?? []) if (!g.airCells?.has(c) || decksAt(g, c, door.get(k)!).length) opts.reached.add(c);
    }
    return null;
  }
  const nodes: string[] = [];
  for (let n = GOAL; n !== START; n = prev.get(n)!) nodes.unshift(n);
  // A wall doorway into a floorless cell, with the route's next step a fall through that cell's floor
  // opening, is not a point a body stands on: the cell is air, and a rail or fence often stands in the
  // doorway itself. The AC1999 tutorial's balcony 0x017E012E looks into the air over the training pit
  // (0x017E012D) through a doorway whose centre is in the line of its fence (statics 0x020003B3/B4), so the
  // walk to that point never arrived and the drop was never tried (2026-10-11). The walk goes from the
  // doorway before straight to the drop: its search finds the edge (or the rail) to drop or jump from.
  const intoAir = (n: string, m: string): boolean => {
    if (n === START || n === GOAL || m === GOAL || posOf(n).floor || posOf(m).drop === undefined) return false;
    const below = door.get(m)?.below;
    return (cellsOf.get(n) ?? []).some((c) => c !== below && !!g.airCells?.has(c) && (cellsOf.get(m) ?? []).includes(c));
  };
  // The doorway at a leap's near lip is no point to stand on either (a body stops a radius short of it): the walk goes
  // from the doorway before straight for the far side, and its jump search finds the edge and the leap.
  // The leap's point is LEAP_LAND_M past the far lip (on along the leap), not the lip's own doorway: a landing is a
  // radius or so past the edge, and a point on the edge itself is one the walk can't get within reach of.
  const leapPoint = (n: string, i: number): RoutePoint => {
    const lip = posOf(nodes[i - 1] ?? START), far = posOf(n);
    const dx = far.x - lip.x, dy = far.y - lip.y, l = Math.hypot(dx, dy) || 1;
    return { ...far, x: far.x + (dx / l) * LEAP_LAND_M, y: far.y + (dy / l) * LEAP_LAND_M, leap: leapTo.get(n)! };
  };
  // A slanted split inside one room (CellDoor.slanted) is no doorway to aim at when the way from the doorway before to the
  // one after runs through it anyway (a corridor split along its length: its centroid hangs over the floor, mid-room).
  // One off that line is kept: Tusker Habitat's rooms (0x5B47) are a ring of corner ramps (0x0107) round a sunken strip
  // (0x0108) split from them by such a plane, and the straight line from the doorway 0x0109 → 0x0107 (10, −65) to the
  // strip's far doorway (15, −60) cut over the ramp's corner, 1.6 m off the split, where the body climbed it and stuck
  // above the strip (both stream players' walks there, 2026-10-17; replayed on the cell DAT, 2026-10-19).
  const offLine = (i: number): boolean => {
    const p = posOf(nodes[i - 1] ?? START), q = posOf(nodes[i + 1]), m = posOf(nodes[i]);
    const dx = q.x - p.x, dy = q.y - p.y, l2 = dx * dx + dy * dy;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((m.x - p.x) * dx + (m.y - p.y) * dy) / l2)) : 0;
    return Math.hypot(p.x + t * dx - m.x, p.y + t * dy - m.y) > SLANT_OFF_LINE_M;
  };
  return nodes.map((n, i) => (leapTo.has(n) ? leapPoint(n, i) : n === GOAL ? to : { ...posOf(n) })).filter((_, i) => !intoAir(nodes[i], nodes[i + 1]) && !leapTo.has(nodes[i + 1]) && !(nodes[i + 1] !== undefined && door.get(nodes[i])?.slanted && !offLine(i)));
}

/** A doorway's feet within this height of a bridge's deck stands on it (m). */
export const BRIDGE_LEVEL_M = 0.5;
/** …and its doorway this near the deck's edge, seen from above (m): a body's step onto it. */
export const BRIDGE_NEAR_M = 1;

/** How far above its feet a body's lower sphere centre is (m; human Setup 0x02000001): the cell that point is in is the body's. */
const BODY_CENTRE_M = 0.475;
/** Two deck surfaces join where at least this much of their edges run together (m): a body's width, not a shared corner. */
const DECK_SEAM_M = 0.4;

/** Surfaces of the cells under a floorless cell that lie in its floor openings, joined up: a catwalk through it. */
export interface Deck {
  /** What of each surface lies in its opening (seen from above), and the cell under it whose floor it is. */
  polys: Array<FloorPoly & { cell: number }>;
  /** The height of the opening it lies in (the lowest, over several). */
  level: number;
  /** The cells under the openings that its surfaces belong to. */
  from: Set<number>;
}

/** The part of `outline` (seen from above) over convex polygon `f`, at `f`'s height; null when less than a body stands on (DECK_SEAM_M wide). */
function inOpening(outline: Vec3[], f: FloorPoly): FloorPoly | null {
  // Sutherland–Hodgman: the outline (an L for a corner's opening) cut by each edge of the floor polygon.
  let area2 = 0;
  for (let i = 0, j = f.pts.length - 1; i < f.pts.length; j = i++) area2 += f.pts[j].x * f.pts[i].y - f.pts[i].x * f.pts[j].y;
  const turn = area2 >= 0 ? 1 : -1;
  let out = outline.map((q) => ({ x: q.x, y: q.y }));
  for (let i = 0; i < f.pts.length && out.length; i++) {
    const a = f.pts[i], b = f.pts[(i + 1) % f.pts.length];
    const side = (q: { x: number; y: number }): number => turn * ((b.x - a.x) * (q.y - a.y) - (b.y - a.y) * (q.x - a.x));
    const cut: typeof out = [];
    out.forEach((q, k) => {
      const w = out[(k + 1) % out.length], sq = side(q), sw = side(w);
      if (sq >= 0) cut.push(q);
      if ((sq > 0 && sw < 0) || (sq < 0 && sw > 0)) { const t = sq / (sq - sw); cut.push({ x: q.x + (w.x - q.x) * t, y: q.y + (w.y - q.y) * t }); }
    });
    out = cut;
  }
  if (out.length < 3) return null;
  let a = 0, longest = 0;
  for (let i = 0, j = out.length - 1; i < out.length; j = i++) { a += out[j].x * out[i].y - out[i].x * out[j].y; longest = Math.max(longest, Math.hypot(out[i].x - out[j].x, out[i].y - out[j].y)); }
  if (Math.abs(a) / 2 < DECK_SEAM_M * longest / 2) return null;
  return { ...f, pts: out.map((q) => ({ ...q, z: zOn(f, q.x, q.y) })) };
}

/** The point of polygon `f` (seen from above) nearest (x, y), and how far off it is. */
function nearestOn(f: FloorPoly, x: number, y: number): { x: number; y: number; d: number } {
  if (insideXY(f.pts, x, y)) return { x, y, d: 0 };
  let best = { x: f.pts[0].x, y: f.pts[0].y, d: Infinity };
  for (let i = 0; i < f.pts.length; i++) {
    const a = f.pts[i], b = f.pts[(i + 1) % f.pts.length];
    const ex = b.x - a.x, ey = b.y - a.y, l2 = ex * ex + ey * ey;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - a.x) * ex + (y - a.y) * ey) / l2)) : 0;
    const px = a.x + ex * t, py = a.y + ey * t, d = Math.hypot(x - px, y - py);
    if (d < best.d) best = { x: px, y: py, d };
  }
  return best;
}

/** Whether at least DECK_SEAM_M of an edge of `a` or `b` runs along the other at its height: a body walks across. */
function abut(a: FloorPoly, b: FloorPoly): boolean {
  const along = (p: FloorPoly, q: FloorPoly): boolean => p.pts.some((v, i) => {
    const w = p.pts[(i + 1) % p.pts.length];
    const l = Math.hypot(w.x - v.x, w.y - v.y), n = Math.max(1, Math.ceil(l / 0.1));
    let run = 0;
    for (let k = 0; k <= n; k++) {
      const x = v.x + ((w.x - v.x) * k) / n, y = v.y + ((w.y - v.y) * k) / n, z = v.z + ((w.z - v.z) * k) / n;
      const c = nearestOn(q, x, y);
      run = c.d <= 0.05 && Math.abs(zOn(q, c.x, c.y) - z) <= BRIDGE_LEVEL_M ? run + (k ? l / n : 0) : 0;
      if (run >= DECK_SEAM_M) return true;
    }
    return false;
  });
  return along(a, b) || along(b, a);
}

const deckCache = new WeakMap<CellGraph, Map<number, Deck[]>>();
/**
 * The decks of floorless cell `air` (a slab a stair climbs straight through too, not only CellGraph.airCells): the walkable surfaces of the cells under its floor openings that lie in those
 * openings (up to BRIDGE_LEVEL_M under), joined where they abut. A body on one is in the air cell (its spheres are over
 * the opening) but stands on the lower cell's floor. Mountain Keep's pits (landblock 0x01D2) are crossed at −6 by
 * bridges: the deck of 0x01D20124 (x 85–95, y −72 to −68) lies at the floor opening of the air cell 0x01D201FF, between
 * that cell's west doorway to 0x01D201FB and its east one into 0x01D20201 (2026-10-16). Bellig Tower's z 36 catwalk (0x01D4)
 * runs through 0x01BA, 0x01B9, 0x01BF and 0x01BE on the decks of 0x0192, 0x018F, 0x019C and 0x0196 (2026-12-24).
 */
export function decksOf(g: CellGraph, air: number): Deck[] {
  air >>>= 0;
  if (g.floors?.get(air)?.length !== 0) return [];
  let known = deckCache.get(g);
  if (!known) deckCache.set(g, known = new Map());
  const was = known.get(air);
  if (was) return was;
  const parts: Deck[] = [];
  for (const e of g.doors.get(air) ?? []) {
    if (Math.abs(e.normal.z) <= 0.7 || e.slanted || e.b === 0xFFFF || e.below !== e.b >>> 0 || !e.outline) continue;
    for (const f of g.floors?.get(e.b >>> 0) ?? []) {
      const part = inOpening(e.outline, f);
      if (!part || Math.max(...part.pts.map((q) => q.z)) < e.at.z - BRIDGE_LEVEL_M) continue;
      parts.push({ polys: [{ ...part, cell: e.b >>> 0 }], level: e.at.z, from: new Set([e.b >>> 0]) });
    }
  }
  const out: Deck[] = [];
  for (const p of parts) {
    const mine = out.filter((d) => d.polys.some((f) => abut(f, p.polys[0])));
    for (const m of mine) {
      out.splice(out.indexOf(m), 1);
      p.polys.push(...m.polys);
      p.level = Math.min(p.level, m.level);
      for (const c of m.from) p.from.add(c);
    }
    out.push(p);
  }
  known.set(air, out);
  return out;
}

/** Doorways off the middle of what a deck crosses are found along the opening this finely (m). */
const DECK_SAMPLE_M = 0.25;
/** Floor this far past an opening's plane runs on through it (m): more than a body's radius. */
const THROUGH_M = 0.5;

/** The point nearest the middle of what of `polys` `takes` accepts, or null when none of it is. */
function middleOf(polys: FloorPoly[], takes: (p: Vec3) => boolean): Vec3 | null {
  const pts: Vec3[] = [];
  for (const f of polys) {
    const xs = f.pts.map((q) => q.x), ys = f.pts.map((q) => q.y);
    for (let x = Math.min(...xs) + DECK_SAMPLE_M / 2; x < Math.max(...xs); x += DECK_SAMPLE_M) for (let y = Math.min(...ys) + DECK_SAMPLE_M / 2; y < Math.max(...ys); y += DECK_SAMPLE_M) {
      if (!insideXY(f.pts, x, y)) continue;
      const p = { x, y, z: zOn(f, x, y) };
      if (takes(p)) pts.push(p);
    }
  }
  if (!pts.length) return null;
  const mx = pts.reduce((t, q) => t + q.x, 0) / pts.length, my = pts.reduce((t, q) => t + q.y, 0) / pts.length;
  return pts.reduce((b, q) => (Math.hypot(q.x - mx, q.y - my) < Math.hypot(b.x - mx, b.y - my) ? q : b));
}

/**
 * Put the point of an opening where a body goes through it. A stair may come up anywhere in the opening over it: in the
 * castle at 0xDF61 the stair of 0xDF610100 tops out at z 23 at y 34.7, and the middle of the opening over it (78.5, 31.3)
 * is over its landing half way up, 1.8 m under the opening, so a walk that reached that spot had gone up nothing and
 * searched for the next room from there until it gave up (2026-12-24). And a floorless cell's openings are as wide as the
 * cell, a catwalk crossing them anywhere: 0x0174's runs along the wall of its 10 m wide cells, 4 m off the middle of the
 * openings between them (0x0174018C → 0x01740196 at (55, −70), the deck at y −67 to −65). A stair's opening moves to the top
 * of the stair, an upright one of a floorless cell to the middle of the widest stretch of it with floor on both sides; one
 * whose middle has that floor already stays.
 */
function meetDecks(g: CellGraph): void {
  // Both cells' copies of the opening between `a` and `b`.
  const move = (d: CellDoor, to: { x: number; y: number }): void => {
    for (const e of g.doors.get(d.b >>> 0) ?? []) if ((e.b >>> 0) === (d.a >>> 0) && samePoint(e.at, d.at)) e.at = { ...e.at, x: to.x, y: to.y };
    d.at = { ...d.at, x: to.x, y: to.y };
  };
  for (const list of g.doors.values()) for (const d of list) {
    if (Math.abs(d.normal.z) <= 0.7 || d.b === 0xFFFF || d.slanted || !d.climb || d.below !== d.b >>> 0 || !d.outline) continue;
    // The surfaces of the cell under it, or (a slab the stair climbs on through: 0xDF610105 over 0xDF610100) those in it.
    const under = g.floors?.get(d.below) ?? [];
    const own = (under.length ? under : decksOf(g, d.below).flatMap((k) => k.polys)).map((f) => inOpening(d.outline!, f)).filter((f): f is FloorPoly => !!f);
    if (own.some((f) => insideXY(f.pts, d.at.x, d.at.y) && Math.abs(zOn(f, d.at.x, d.at.y) - d.at.z) <= BRIDGE_LEVEL_M)) continue;
    const top = middleOf(own, (q) => Math.abs(q.z - d.at.z) <= BRIDGE_LEVEL_M);
    if (top) move(d, top);
  }
  const moved = new Set<string>();
  for (const air of g.airCells ?? []) {
    const decks = decksOf(g, air);
    if (!decks.length) continue;
    for (const d of g.doors.get(air) ?? []) {
      if (d.b === 0xFFFF || d.slanted || !d.outline || Math.abs(d.normal.z) > 0.7) continue;
      const other = d.b >>> 0;
      const id = [air, other].sort((p, q) => p - q).join(':') + `:${d.at.x.toFixed(2)},${d.at.y.toFixed(2)},${d.at.z.toFixed(2)}`;
      if (moved.has(id)) continue;
      const feet = d.bottom ?? d.at.z;
      const here = decks.flatMap((k) => k.polys), there = g.airCells!.has(other) ? decksOf(g, other).flatMap((k) => k.polys) : g.floors?.get(other) ?? [];
      const held = (fl: FloorPoly[], x: number, y: number): boolean => fl.some((f) => { const c = nearestOn(f, x, y); return c.d <= SEAM_M && Math.abs(zOn(f, c.x, c.y) - feet) <= BRIDGE_LEVEL_M; });
      // The floor under the deck may run on through the opening, into a cell with other floors of its own: 0x33F40269's
      // floor carries the deck of 0x33F402BD on into 0x33F402BE at (130, 46.8), where the cell's own floor is 5 m off.
      const c = g.centers?.get(air), nl = Math.hypot(d.normal.x, d.normal.y);
      const out = c && (c.x - d.at.x) * d.normal.x + (c.y - d.at.y) * d.normal.y > 0 ? -THROUGH_M / nl : THROUGH_M / nl;
      const under = [...new Set(decks.flatMap((k) => [...k.from]))].flatMap((id) => g.floors?.get(id) ?? []);
      const on = (x: number, y: number): boolean => under.some((f) => insideXY(f.pts, x, y) && Math.abs(zOn(f, x, y) - feet) <= BRIDGE_LEVEL_M);
      const both = (x: number, y: number): boolean => held(here, x, y) && (held(there, x, y) || on(x + d.normal.x * out, y + d.normal.y * out));
      if (both(d.at.x, d.at.y)) continue;
      // Along the opening, level: the widest stretch with floor on both sides.
      const h = Math.hypot(d.normal.x, d.normal.y), tx = -d.normal.y / h, ty = d.normal.x / h;
      const ts = d.outline.map((q) => (q.x - d.at.x) * tx + (q.y - d.at.y) * ty);
      const t0 = Math.min(...ts), n = Math.ceil((Math.max(...ts) - t0) / DECK_SAMPLE_M);
      let best = { from: 0, len: 0 }, run = 0;
      for (let i = 0; i <= n; i++) {
        const t = t0 + i * DECK_SAMPLE_M;
        run = both(d.at.x + tx * t, d.at.y + ty * t) ? run + 1 : 0;
        if (run > best.len) best = { from: i - run + 1, len: run };
      }
      if ((best.len - 1) * DECK_SAMPLE_M < DECK_SEAM_M) continue;
      const t = t0 + (best.from + (best.len - 1) / 2) * DECK_SAMPLE_M;
      const to = { x: d.at.x + tx * t, y: d.at.y + ty * t };
      moved.add(id);
      move(d, to);
    }
  }
}

/** The walkable surfaces a body in `cell` stands on: its own, or a floorless cell's decks where they are level with it. */
export function standingFloors(g: CellGraph, cell: number): FloorPoly[] {
  const own = g.floors?.get(cell >>> 0) ?? [];
  if (own.length) return own;
  return decksOf(g, cell).flatMap((d) => d.polys.filter((f) => f.pts.every((q) => q.z >= d.level - BODY_CENTRE_M)));
}

/**
 * The decks of floorless cell `air` that doorway `d` of it gives onto: an upright one with its feet at the deck's height
 * no farther than BRIDGE_NEAR_M from it, a floor opening whose cell the deck belongs to.
 */
export function decksAt(g: CellGraph, air: number, d: CellDoor): Deck[] {
  air >>>= 0;
  const other = (d.a >>> 0) === air ? d.b >>> 0 : d.a >>> 0;
  if (Math.abs(d.normal.z) > 0.7 && !d.slanted) return d.below === other ? decksOf(g, air).filter((k) => k.from.has(other)) : [];
  const feet = d.bottom ?? d.at.z;
  return decksOf(g, air).filter((k) => k.polys.some((f) => {
    const c = nearestOn(f, d.at.x, d.at.y);
    return c.d <= BRIDGE_NEAR_M && Math.abs(zOn(f, c.x, c.y) - feet) <= BRIDGE_LEVEL_M;
  }));
}

/** The decks of floorless cell `air` a body with its feet at `p` stands on. */
function decksUnder(g: CellGraph, air: number, p: Vec3): Deck[] {
  return decksOf(g, air).filter((k) => k.polys.some((f) => {
    const c = nearestOn(f, p.x, p.y);
    return c.d <= SEAM_M && Math.abs(zOn(f, c.x, c.y) - p.z) <= BRIDGE_LEVEL_M;
  }));
}

/** Whether doorways `a` and `b` of floorless cell `air` give onto one deck: a body walks from one to the other. */
export function bridgeAcross(g: CellGraph, air: number, a: CellDoor, b: CellDoor): boolean {
  const on = decksAt(g, air, a);
  return on.length > 0 && decksAt(g, air, b).some((k) => on.includes(k));
}

/** How far past a leap's far lip its route point lies (m): where the body stands after landing. */
export const LEAP_LAND_M = 1.5;

/** A floorless cell between where you are and where you want to be, and the two ways past it a body may have. */
export interface RouteGap {
  /** The floorless cell (a rift, a shaft, a pit's air). */
  air: number;
  /** The doorway into it from your side (its sill: feet height), landblock frame. */
  from: Vec3;
  /** Across: the doorway on the far side at your height, and the open air between the two (seen from above), m. */
  to?: Vec3;
  width?: number;
  /** Whether the far side leads on foot to the goal's cell. */
  acrossToGoal: boolean;
  /** Down: the floor a fall into it lands on, and how far below the sill (null: no floor found under it). */
  landing: number | null;
  depth: number | null;
  /** Whether the floor it lands on leads on foot to the goal's cell. */
  downToGoal: boolean;
}

/**
 * The cells a body gets to from `start` on foot: through every wall doorway a body fits (no window or counter), up or
 * down a floor opening where a stair climbs through it, and down one as a fall no deeper than `maxDrop` onto a known
 * floor (one way); into a cell with no floor only along a deck through it (decksOf).
 */
function onFoot(g: CellGraph, start: number, maxDrop: number): Set<number> {
  const seen = new Set<number>([start >>> 0]);
  const queue: Array<{ cell: number; deck?: Deck }> = [{ cell: start >>> 0 }];
  const decks = new Set<Deck>();
  while (queue.length) {
    const { cell: c, deck } = queue.pop()!;
    for (const d of g.doors.get(c) ?? []) {
      const b = d.b >>> 0;
      if (d.b === 0xFFFF || !g.doors.has(b) || tooLow(d)) continue;
      const falls = d.below === b && !d.climb;
      if (d.below !== undefined && !d.climb && !(falls && d.landing !== null && d.landing !== undefined && d.at.z - d.landing <= maxDrop)) continue;
      // On a deck: along it, or off its edge.
      if (deck && !falls && !decksAt(g, c, d).includes(deck)) continue;
      if (g.airCells?.has(b)) {
        for (const k of falls ? [] : decksAt(g, b, d)) if (!decks.has(k)) { decks.add(k); seen.add(b); queue.push({ cell: b, deck: k }); }
        continue;
      }
      if (seen.has(b)) continue;
      seen.add(b);
      queue.push({ cell: b });
    }
  }
  return seen;
}

/**
 * Why no doorway route joins `fromCell` to `toCell` when a floorless cell stands between: the gaps beside the part
 * of the dungeon you can walk (each air cell a wall doorway of it opens into), with the width across to a floor at
 * your height and the fall into it (its shaft's floor, cellPath shaftLanding). Those leading to the goal come first,
 * then the narrowest. Null when the goal is walkable from here, or no gap borders where you can walk. `maxDrop`: the
 * falls through floor openings that count as walking on (the walk's own, jumpPlan.safeDropHeight; default 12 m).
 * `noLeapTo`: leaps left out of the route (RouteOptions.noLeapTo) are no way across here either.
 * The doll dungeon (0x0290): the entrance half of the upper floor meets the rest only at the 10 m rift 0x029002E7
 * over a 42 m shaft (2026-10-16).
 */
export function routeBarrier(g: CellGraph, fromCell: number, toCell: number, opts: { maxDrop?: number; noLeapTo?: Vec3[] } = {}): RouteGap[] | null {
  fromCell >>>= 0; toCell >>>= 0;
  const maxDrop = opts.maxDrop ?? 12;
  if (!g.doors.has(fromCell)) return null;
  const mine = onFoot(g, fromCell, maxDrop);
  if (mine.has(toCell)) return null;
  const reaches = new Map<number, boolean>();
  const leadsToGoal = (cell: number | undefined): boolean => {
    if (cell === undefined) return false;
    cell >>>= 0;
    if (!reaches.has(cell)) reaches.set(cell, onFoot(g, cell, maxDrop).has(toCell));
    return reaches.get(cell)!;
  };
  const out: RouteGap[] = [];
  for (const [c, list] of g.doors) {
    if (!mine.has(c)) continue;
    for (const d of list) {
      const air = d.b >>> 0;
      if (d.b === 0xFFFF || !g.airCells?.has(air) || Math.abs(d.normal.z) > 0.7 || tooLow(d)) continue;
      if (g.airCells.has(c) && !decksAt(g, c, d).length) continue; // off the deck: no sill to stand at
      const feet = d.bottom ?? d.at.z;
      const gap: RouteGap = { air, from: { x: d.at.x, y: d.at.y, z: feet }, acrossToGoal: false, landing: null, depth: null, downToGoal: false };
      // Across: the nearest doorway of the air cell onto another floor at this height, the goal's side first.
      for (const e of g.doors.get(air) ?? []) {
        const far = e.b >>> 0;
        if (e.b === 0xFFFF || far === c || g.airCells?.has(far) || Math.abs(e.normal.z) > 0.7 || tooLow(e) || mine.has(far)) continue;
        if (Math.abs((e.bottom ?? e.at.z) - feet) > LEAP_RISE_M) continue;
        const w = Math.hypot(e.at.x - d.at.x, e.at.y - d.at.y);
        if (leftOut(e, opts.noLeapTo)) continue;
        const toGoal = leadsToGoal(far);
        if (gap.width === undefined || (toGoal && !gap.acrossToGoal) || (toGoal === gap.acrossToGoal && w < gap.width)) {
          gap.width = w; gap.to = { x: e.at.x, y: e.at.y, z: e.bottom ?? e.at.z }; gap.acrossToGoal = toGoal;
        }
      }
      // Down: its floor opening's landing (a shaft's floor farther down).
      const down = (g.doors.get(air) ?? []).filter((e) => e.b !== 0xFFFF && Math.abs(e.normal.z) > 0.7 && e.below === e.b)
        .sort((p, q) => Math.hypot(p.at.x - d.at.x, p.at.y - d.at.y) - Math.hypot(q.at.x - d.at.x, q.at.y - d.at.y))[0];
      if (down && down.landing !== null && down.landing !== undefined) {
        gap.landing = down.landing;
        gap.depth = feet - down.landing;
        gap.downToGoal = leadsToGoal(down.landingCell);
      }
      if (gap.width === undefined && gap.depth === null) continue;
      const same = out.findIndex((o) => o.air === air);
      if (same < 0) out.push(gap);
      else if ((gap.acrossToGoal && !out[same].acrossToGoal) || (gap.width ?? Infinity) < (out[same].width ?? Infinity)) out[same] = gap;
    }
  }
  if (!out.length) return null;
  const rank = (q: RouteGap): number => (q.acrossToGoal || q.downToGoal ? 0 : 1);
  return out.sort((p, q) => rank(p) - rank(q) || (p.width ?? Infinity) - (q.width ?? Infinity));
}

/**
 * Why no doorway route joins two rooms of one landblock when no floorless gap beside you leads there either
 * (routeBarrier): the part of the dungeon you can walk is joined to the goal's only by openings overhead (a pit you are
 * at the bottom of, a walkway over you), or not at all. Mountain Keep (landblock 0x01D2): the −6 halls under the 0 m
 * walkways (0x01D201D3 / 01D4 under 0x01D201D0, 0x01C0, 0x0192 …) are reached from the Holtburg portal's side only by a
 * 7.1 m leap and a 6 m drop off the walkway, and from the way in (0x01D202F7) by drops; nothing climbs back, so every
 * walk from there to the Holtburg portal, 0x01F6, 0x010C or the Surface portal by the way in ended "walls all round"
 * after minutes of searching (Claude Arcanist, 2026-10-17 04:24–04:45Z). Their way out is up: the doorways climb to
 * z 36 (0x01D203A5, where the world's other Surface portal stands).
 * Null when a route exists, the graph is incomplete, or either end isn't one of the graph's rooms.
 */
export interface RouteCutOff {
  /** From the goal's side a walk does get here: how (its falls through floor openings, its leaps). Null: no way either way. */
  back: { drops: Array<{ depth: number; at: Vec3 }>; leaps: number[] } | null;
  /**
   * The lowest opening overhead that leads on out of the rooms you can walk (into a cell you can't reach, not a dead-end
   * shaft): how far above the floor under it (m). Null: none.
   */
  climb: { cell: number; above: number; height: number; at: Vec3 } | null;
  /** The highest floor among the rooms you can walk to from here, and its cell. */
  top: { cell: number; z: number };
  /** The rooms you can walk to from here (air cells left out). */
  reach: Set<number>;
}

export function routeCutOff(g: CellGraph, fromCell: number, from: Vec3, toCell: number, to: Vec3, opts: { maxDrop?: number; jumpAcross?: number; noLeapTo?: Vec3[] } = {}): RouteCutOff | null {
  fromCell >>>= 0; toCell >>>= 0;
  if (g.complete === false || fromCell === toCell || !g.doors.has(fromCell) || !g.doors.has(toCell)) return null;
  const maxDrop = opts.maxDrop ?? 12;
  const reach = new Set<number>();
  const ro: RouteOptions = { maxDrop, bodyOnly: true, ...(opts.jumpAcross ? { jumpAcross: opts.jumpAcross } : {}), ...(opts.noLeapTo?.length ? { noLeapTo: opts.noLeapTo } : {}), reached: reach };
  if (findRoute(g, fromCell, from, toCell, to, [], ro)) return null;
  if (reach.has(toCell)) return null;
  let climb: RouteCutOff['climb'] = null;
  let top = { cell: fromCell, z: from.z };
  for (const c of reach) {
    const fl = standingFloors(g, c);
    for (const f of fl) for (const q of f.pts) if (q.z > top.z) top = { cell: c, z: q.z };
    for (const d of g.doors.get(c) ?? []) {
      // Up through an opening no stair climbs to, into a cell you can't walk to.
      if (d.b === 0xFFFF || d.below !== c || d.climb || d.covered || reach.has(d.b >>> 0)) continue;
      const above = d.b >>> 0;
      // A dead end overhead (a shaft whose only opening is this one) leads nowhere.
      if (g.airCells?.has(above) && (g.doors.get(above) ?? []).filter((e) => e.b !== 0xFFFF && (e.b >>> 0) !== c && !reach.has(e.b >>> 0)).length === 0) continue;
      const under = floorUnder(fl, d.at.x, d.at.y, d.at.z);
      const floorZ = under ?? fl.reduce((t, f) => Math.max(t, ...f.pts.map((q) => q.z)), -Infinity);
      if (!Number.isFinite(floorZ)) continue;
      const height = d.at.z - floorZ;
      if (!climb || height < climb.height) climb = { cell: c, above, height, at: d.at };
    }
  }
  const back = findRouteViaOutside(g, toCell, to, fromCell, from, { maxDrop: Infinity, ...(opts.jumpAcross ? { jumpAcross: opts.jumpAcross } : {}) });
  return {
    back: back ? { drops: back.filter((p) => p.drop !== undefined).map((p) => ({ depth: p.drop!, at: { x: p.x, y: p.y, z: p.z } })), leaps: back.filter((p) => p.leap !== undefined).map((p) => p.leap!) } : null,
    climb, top, reach,
  };
}

const isInterior = (cell: number): boolean => ((cell >>> 0) & 0xffff) >= 0x100;

/** How far outside an outside doorway the landscape leg aims, so it approaches the door instead of the wall behind it. */
export const DOORSTEP_M = 1.5;

/**
 * The point DOORSTEP_M outside an outside doorway: along the doorway's
 * normal, on the side away from its cell's centre. Without the cell's
 * centre, the doorway itself.
 */
export function doorstep(g: CellGraph, d: CellDoor): RoutePoint {
  const c = g.centers?.get(d.a);
  const h = Math.hypot(d.normal.x, d.normal.y);
  if (!c || h < 0.5) return withFeet(d, d.at); // no centre, or a floor/ceiling portal
  const nx = d.normal.x / h, ny = d.normal.y / h;
  const side = (c.x - d.at.x) * nx + (c.y - d.at.y) * ny > 0 ? -1 : 1;
  return withFeet(d, { x: d.at.x + side * nx * DOORSTEP_M, y: d.at.y + side * ny * DOORSTEP_M, z: d.at.z });
}

/**
 * A route that may start or end outdoors (a landscape cell, index < 0x100):
 * through the building's outside doorway (a CellPortal with OtherCellId
 * 0xFFFF) that makes the whole trip shortest. Interior to interior is
 * findRoute; outdoor to outdoor is a straight line ([to]).
 */
export function findRouteViaOutside(g: CellGraph, fromCell: number, from: Vec3, toCell: number, to: Vec3, opts: RouteOptions = {}): RoutePoint[] | null {
  // A goal behind a counter (a shopkeeper in his booth): no body walks to it; the route goes to where a player stands
  // to deal with it, across the counter. The route used to climb through the counter as "any opening beats none"
  // and the walk stood at it for 45 s (Renald the Elder, behind Holtburg's street window 0xA9B4014F, 2026-10-12).
  let r = isInterior(toCell) && !opts.bodyOnly ? routeViaOutside(g, fromCell, from, toCell, to, { ...opts, bodyOnly: true }) : null;
  if (!r && isInterior(toCell)) {
    const spot = counterSpot(g, toCell, to);
    if (spot) {
      const there = spot.cell === toCell ? null : routeViaOutside(g, fromCell, from, spot.cell, spot.at, { ...opts, bodyOnly: true });
      if (there) r = [...there.slice(0, -1), { ...spot.at, across: true }];
    }
  }
  r ??= routeViaOutside(g, fromCell, from, toCell, to, opts);
  return r && r.filter((p, i) => i === 0 || !samePoint(p, r![i - 1]));
}

/** How far beyond a counter or window's plane a body stands to deal across it (its radius, 0.48 m, and a margin). */
export const COUNTER_STAND_M = 0.8;

/**
 * Where a player stands to deal with someone at `to` in `toCell` when only counters and windows lead there: the cells
 * reached from `toCell` through too-low openings (the booth, the thin cell of a service window) are the far side; each
 * too-low opening out of them onto a cell outside that set, or onto the landscape, has a standing spot COUNTER_STAND_M
 * past its plane. The spot nearest the goal (the service window it stands at). Null when none.
 */
export function counterSpot(g: CellGraph, toCell: number, to: Vec3): { cell: number; at: RoutePoint } | null {
  toCell >>>= 0;
  const behind = new Set<number>([toCell]);
  const queue = [toCell];
  while (queue.length) {
    const c = queue.shift()!;
    for (const d of g.doors.get(c) ?? []) if (d.b !== 0xFFFF && tooLow(d) && !behind.has(d.b >>> 0)) { behind.add(d.b >>> 0); queue.push(d.b >>> 0); }
  }
  let best: { cell: number; at: RoutePoint; d: number } | null = null;
  for (const c of behind) {
    const centre = g.centers?.get(c);
    for (const d of g.doors.get(c) ?? []) {
      if (!tooLow(d) || (d.b !== 0xFFFF && behind.has(d.b >>> 0))) continue;
      const h = Math.hypot(d.normal.x, d.normal.y);
      if (!centre || h < 0.5) continue;
      const nx = d.normal.x / h, ny = d.normal.y / h;
      // Away from the booth's side of the opening.
      const side = (centre.x - d.at.x) * nx + (centre.y - d.at.y) * ny > 0 ? -1 : 1;
      const feet = d.b === 0xFFFF ? undefined : (g.doors.get(d.b >>> 0) ?? []).length ? counterFloor(g, d) : undefined;
      const at: RoutePoint = { x: d.at.x + side * nx * COUNTER_STAND_M, y: d.at.y + side * ny * COUNTER_STAND_M, z: feet ?? to.z };
      const cell = d.b === 0xFFFF ? ((toCell & 0xffff0000) | 0x0001) >>> 0 : d.b >>> 0;
      const dd = Math.hypot(at.x - to.x, at.y - to.y);
      if (!best || dd < best.d) best = { cell, at, d: dd };
    }
  }
  return best && { cell: best.cell, at: best.at };
}

/** The floor a body stands on in front of a counter: the lowest walk-in doorway's sill of the cell on the far side, else the goal's. */
function counterFloor(g: CellGraph, d: CellDoor): number | undefined {
  const sills = (g.doors.get(d.b >>> 0) ?? []).filter((x) => !tooLow(x) && Math.abs(x.normal.z) <= 0.7 && x.bottom !== undefined).map((x) => x.bottom!);
  return sills.length ? Math.min(...sills) : undefined;
}

/**
 * The lowest upright opening a body walks through: the human Setup (0x02000001) is 1.835 m tall.
 * Holtburg's portals split cleanly by height. Doors are 2.49–3.9 m tall. Windows, service counters
 * and the tavern's bar are 1.5–1.8 m, with a sill up to 1 m above the floor. walk_to Sedor went to
 * the blacksmith's counter and a tavern walk to the bar, 2026-10-09.
 */
export const OPENING_MIN_HEIGHT_M = 1.83;

/** An upright portal (|normal.z| ≤ 0.7) too low for a body: a window, a counter, a vent. */
const tooLow = (d: CellDoor): boolean => Math.abs(d.normal.z) <= 0.7 && d.height !== undefined && d.height < OPENING_MIN_HEIGHT_M;

/**
 * The shortest outside opening tried as a way in when no doorway the landscape reaches leads there: a body ducks
 * through a slightly low one, given its sill is on the ground (CellDoor.grounded). The tunnel under Holtburg's drudge
 * statue (A9B4) is entered through cell 0x177's outside portal, 1.79 m tall, its sill on the ramp's top at z 66.21
 * over the town at z 66: the body walks through it (verify-bug-holtburg-statue-tunnel-wall), as players did live.
 * Taken only as a window, the route had nothing but the statue's other opening (0x178's, sill at z 68 over a floorless
 * cell, grounded false), which no walk reaches: every search toward it found no way, minutes of standing in the
 * stream rehearsals of 2026-10-13. House windows (1.68 m) stay below it.
 */
export const LOW_DOOR_MIN_M = 1.75;

/** An upright outside opening a little under a body's height (LOW_DOOR_MIN_M up to OPENING_MIN_HEIGHT_M). */
export function lowDoorway(d: CellDoor): boolean {
  return Math.abs(d.normal.z) <= 0.7 && d.height !== undefined && d.height >= LOW_DOOR_MIN_M && d.height < OPENING_MIN_HEIGHT_M;
}

/** An outside doorway a body can walk through: an upright opening as tall as a body, not a window, counter or roof hole. */
export function walkableExit(d: CellDoor): boolean {
  return Math.abs(d.normal.z) <= 0.7 && !tooLow(d);
}

/**
 * The outside doorways onto a balcony that `p` (feet) stands on: a building's own outdoor surface no stair from the
 * landscape reaches (its doorway not grounded, and `p` on the surfaces outside it, standsOutside). Such a spot is
 * outdoors by cell (the server names the landcell under it) but its only way is through the building. Empty: `p` is
 * on the landscape (or a porch that meets it), as any outdoor point was taken to be.
 */
function perchExits(g: CellGraph, p: Vec3, closed: Vec3[] | undefined): CellDoor[] {
  const out: CellDoor[] = [];
  for (const list of g.doors.values()) for (const d of list) {
    if (d.b === 0xFFFF && d.grounded === false && !shutIn(d, closed) && standsOutside(g, d, p)) out.push(d);
  }
  return out.sort((a, b) => dist(a.at, p) - dist(b.at, p));
}

/**
 * How many of a balcony's doorways a route tries, the nearest to the spot on it first: each is a whole route through the
 * landblock's doorways (a ring balcony in 0x9EE5 has four, ~150 ms a route from the landscape).
 */
export const PERCH_EXITS_MAX = 2;

function routeViaOutside(g: CellGraph, fromCell: number, from: Vec3, toCell: number, to: Vec3, opts: RouteOptions): RoutePoint[] | null {
  const fromIn = isInterior(fromCell), toIn = isInterior(toCell);
  // An outdoor end on a balcony (a building's upper outdoor surface, reached only through its upper doorways): the
  // Master Scrivener of War Magic stands on the 0x49B6 scriveners' balcony at z 243, outdoor cell 0x49B60006 (ACE
  // places a cell-0 landblock_instance on the landcell, Position.SetPosition), 3 m over the room 0x49B60130 under it.
  // As "outdoors" the route left by the ground door 0x0133 and the walk searched under the balcony for 5 minutes
  // (Arcanist, 2026-10-16 18:32Z); the way is up the stair (0x013E) and out by 0x0135 or 0x013F onto it.
  const toPerch = toIn ? [] : perchExits(g, to, opts.closed);
  const fromPerch = fromIn ? [] : perchExits(g, from, opts.closed);
  // On the same balcony (or both on the landscape): a straight line.
  if (!fromIn && !toIn && (toPerch.some((d) => fromPerch.includes(d)) || (!toPerch.length && !fromPerch.length))) return [to];
  if (toPerch.length || fromPerch.length) {
    let best: RoutePoint[] | null = null, bestLen = Infinity;
    const length = (pts: RoutePoint[]): number => pts.reduce((t, p, i) => t + dist(i ? pts[i - 1] : from, p), 0);
    const consider = (r: RoutePoint[] | null): void => { if (r && length(r) < bestLen) { bestLen = length(r); best = r; } };
    if (toPerch.length) {
      // To a doorway onto the goal's balcony (from the landscape, a room of any building, or another balcony), and out.
      for (const b of toPerch.slice(0, PERCH_EXITS_MAX)) {
        const into = routeViaOutside(g, fromCell, from, b.a, withFeet(b, b.at), opts);
        if (into) consider([...into, doorstep(g, b), to]);
      }
    } else {
      // Off a balcony: to its doorway's step, in, then on as from that room.
      for (const b of fromPerch.slice(0, PERCH_EXITS_MAX)) {
        const out = routeViaOutside(g, b.a, b.at, toCell, to, opts);
        if (out) consider([doorstep(g, b), withFeet(b, b.at), ...out]);
      }
    }
    // None through them (a door shut on the way): on as before, the walk's searches and jumps may still find one.
    if (best) return best;
    if (!fromIn && !toIn) return [to];
  }
  if (fromIn && toIn) {
    const inside = findRoute(g, fromCell, from, toCell, to, [], opts);
    if (inside) return inside;
  }
  const all: CellDoor[] = [];
  for (const list of g.doors.values()) for (const d of list) if (d.b === 0xFFFF && !shutIn(d, opts.closed)) all.push(d);
  const doors = all.filter(walkableExit);
  const exits = doors.length ? doors : all; // a building with no door-sized opening: any way out beats none
  // A doorway the landscape walks up to, or one whose porch the outdoor end already stands on, before a door on a
  // ledge no stair reaches: Nanto's scriveners' hall has four doors 5 m up and one up a ramp (2026-10-11). With
  // none of those giving a route, any doorway (the walk's jumps may still get there).
  const reachable = (e: CellDoor, outdoorEnd: Vec3 | null): boolean => e.grounded !== false || (outdoorEnd !== null && standsOutside(g, e, outdoorEnd));
  const outdoorEnd = fromIn ? (toIn ? null : to) : from;
  const preferred = exits.filter((e) => reachable(e, outdoorEnd));
  // Next, a slightly low opening whose sill is on the ground (LOW_DOOR_MIN_M), before a doorway no walk reaches.
  const low = doors.length ? all.filter((e) => lowDoorway(e) && (e.grounded === true || (outdoorEnd !== null && standsOutside(g, e, outdoorEnd)))) : [];
  return (preferred.length ? bestViaExits(g, fromCell, from, toCell, to, preferred, opts) : null)
    ?? (low.length ? bestViaExits(g, fromCell, from, toCell, to, low, opts) : null)
    ?? (preferred.length < exits.length ? bestViaExits(g, fromCell, from, toCell, to, exits, opts) : null);
}

/** The shortest route through one of `exits` (out of one building and into another through two of them). */
function bestViaExits(g: CellGraph, fromCell: number, from: Vec3, toCell: number, to: Vec3, exits: CellDoor[], opts: RouteOptions): RoutePoint[] | null {
  const fromIn = isInterior(fromCell), toIn = isInterior(toCell);
  let best: RoutePoint[] | null = null;
  let bestLen = Infinity;
  const length = (start: Vec3, pts: RoutePoint[]): number => pts.reduce((t, p, i) => t + dist(i ? pts[i - 1] : start, p), 0);
  if (fromIn && toIn) {
    // Two buildings: out through one doorway, across the landscape, in through another.
    for (const out of exits) {
      const leave = findRoute(g, fromCell, from, out.a, withFeet(out, out.at), [], opts);
      if (!leave) continue;
      for (const into of exits) {
        const enter = findRoute(g, into.a, into.at, toCell, to, [], opts);
        if (!enter) continue;
        const route = [...leave, doorstep(g, out), doorstep(g, into), withFeet(into, into.at), ...enter];
        const len = length(from, route);
        if (len < bestLen) { bestLen = len; best = route; }
      }
    }
    return best;
  }
  for (const e of exits) {
    let route: RoutePoint[] | null;
    if (toIn) {
      // Outdoors → the doorway → inside.
      const inside = findRoute(g, e.a, e.at, toCell, to, [], opts);
      route = inside ? [doorstep(g, e), withFeet(e, e.at), ...inside] : null;
    } else {
      // Inside → the doorway → outdoors.
      const inside = findRoute(g, fromCell, from, e.a, withFeet(e, e.at), [], opts);
      route = inside ? [...inside, doorstep(g, e), to] : null;
    }
    if (!route) continue;
    const len = length(from, route);
    if (len < bestLen) { bestLen = len; best = route; }
  }
  return best;
}

/**
 * The client's playerYaw that faces from `from` toward `to` (AC landblock
 * frame). The client moves forward by (−sin yaw, −cos yaw) in Three's (X, Z),
 * and Three X/Z are AC x/y (ServerObjectManager acPositionToWorld).
 */
export function yawToward(from: { x: number; y: number }, to: { x: number; y: number }): number {
  return Math.atan2(-(to.x - from.x), -(to.y - from.y));
}

/**
 * Whether feet height `z` is on the level of route point `p`. A wall doorway's
 * centroid sits 1.5–3 m above its floor; a floor portal's is the floor itself.
 * Off by more means the player stands on a floor stacked above or below it
 * (the academy's stairwells overlap in plan).
 */
export function onLevel(p: RoutePoint, z: number): boolean {
  return p.floor ? Math.abs(z - p.z) < 2 : z > p.z - 4 && z < p.z + 1;
}
