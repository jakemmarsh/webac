/**
 * AGENT navigation: paths around walls, door frames, pillars and furniture,
 * found with the client's OWN movement collision. `probe(from, to)` walks the
 * player's body from `from` toward `to` exactly as held movement keys would
 * (OutdoorMovement.stepPlayerMovement through the same collision services)
 * and returns where it stops, or null when there is no ground to stand on. An
 * edge between two grid points is open only when the body arrives, so a path
 * found here is one the player can actually walk; nothing about the geometry
 * is guessed.
 *
 * Coordinates are the agent's global metres (x east, y north; z = feet).
 * The search is A* over a square grid anchored at the start, bounded by a box
 * around start and goal, and runs incrementally (`step(budgetMs)`) so it can
 * share frames with rendering.
 */

import { GRAVITY, dropDamage, jumpOptions, jumpOptionSteps, runFor, type JumpKit, type JumpSpec } from './jumpPlan.js';

export interface NavPoint { x: number; y: number; z: number }
/**
 * `stride`: the length of the body's sub-steps (m) when the probe need not go frame by frame (the far search: hundreds of
 * metres of open ground). The transition still sweeps the body along each one; only a step-up judged by the step's length
 * can differ, and every leg is probed again at the run's own frames before it is walked. Absent: one frame of the run.
 * `through`: guids of server-placed objects taken as not there (shut gates, for a search of the way with them open).
 */
export interface NavProbe {
  (from: NavPoint, to: { x: number; y: number }, stride?: number, through?: ReadonlySet<number>): NavPoint | null;
  /** The same probe, yielding after every sub-step: one of many metres pressed along a wall takes longer than a frame has. */
  steps?(from: NavPoint, to: { x: number; y: number }, stride?: number, through?: ReadonlySet<number>): Generator<void, NavPoint | null, void>;
}
/** A path point; `jump` when it is reached by jumping (or dropping) from the point before it. */
export type NavStep = NavPoint & { jump?: JumpSpec };

/**
 * Jumps and drops the search may take (AGENT.walk-drops-jumps): where the body can't walk on (a
 * ledge, a gap, a platform's side) it tries the jumps the client's own physics would fly
 * (jumpPlan.jumpOptions), landing no harder than `maxDamage`. Each one costs `penalty` metres of
 * extra path, so a walk round is taken when it is not much longer.
 */
export interface JumpSearch {
  kit: JumpKit;
  /** The fall damage a landing may deal (jumpPlan.fallBudget of the player's health). */
  maxDamage: number;
  /** Extra path cost of one jump, metres (default 8). */
  penalty?: number;
  /** Most flights simulated before jumps stop being tried (default MAX_FLIGHTS). */
  maxFlights?: number;
  /**
   * Floor circles no jump or drop may land in or fly across (a portal's disk: portalAvoid.AvoidDisk, `span` the height
   * it counts over, default 3 m). The probe stops a walk at a portal's rim, but a flight was never probed: a jump onto
   * the Mountain Keep portal's platform landed 1.2 m from its centre, inside its reach, and took Bulwark through it on a
   * walk_to the portal itself (A8C3, 2026-10-17 05:28:40Z, WeenieError ITeleported).
   */
  avoid?: () => ReadonlyArray<{ x: number; y: number; z: number; r: number; span?: number }>;
  /**
   * Take-offs a jump or drop already came down on itself from (the body went up and landed where it left, live): no
   * jump is tried from within SKIP_TAKEOFF_M of one, so the search takes off from another spot along the edge. Two drops
   * from Arcanist's spot on the Shreth camp ledge's lip landed back on it and the walk gave up; the next walk's drop from
   * 0.3 m further along went down (0x5779, 2026-10-17 11:28:41–11:29:30Z).
   */
  skipFrom?: () => ReadonlyArray<NavPoint>;
}

/** Flights a search simulates by default. The Fort Tethana yard's widest needs 1574 (tests/verify-agent-walk-sealed-by-gate.ts). */
export const MAX_FLIGHTS = 1800;

/** A take-off this near (m, horizontal; within half a metre of height) one in JumpSearch.skipFrom is not jumped from. */
export const SKIP_TAKEOFF_M = 0.3;

/** Whether a flight from `a` to `b` lands in, or passes over, one of `disks` (horizontal, within each one's height span). */
export function flightCrossesDisk(a: NavPoint, b: NavPoint, disks: ReadonlyArray<{ x: number; y: number; z: number; r: number; span?: number }>): boolean {
  const dx = b.x - a.x, dy = b.y - a.y, len2 = dx * dx + dy * dy;
  for (const d of disks) {
    const span = d.span ?? 3;
    if (Math.abs(a.z - d.z) > span && Math.abs(b.z - d.z) > span) continue;
    const t = len2 > 1e-9 ? Math.max(0, Math.min(1, ((d.x - a.x) * dx + (d.y - a.y) * dy) / len2)) : 0;
    const near = Math.hypot(a.x + dx * t - d.x, a.y + dy * t - d.y);
    // Taking off inside one already (pressed against an NPC's body): only a flight that goes no deeper in, as avoidDisks
    // lets a step from inside head away only.
    const from = Math.hypot(a.x - d.x, a.y - d.y);
    if (from < d.r ? near < from - 0.05 : near < d.r) return true;
  }
  return false;
}

/**
 * A goal point, with its floor height `z` (feet) when known. `zTop`: the top of a doorway's opening whose floor is `z`
 * (cellPath RoutePoint.top): a body is in that doorway with its feet anywhere from its floor up to a body's height under
 * its top. The Facility Hub's doorway 0x8A0201C9 → 0x8A0201C8 at (60, −75) is 6 m tall (floor 0) with the ramp down
 * from the arrival crossing it at z 3: the probe reached it there and every leg and search toward it called it "blocked"
 * by the 3 m (Bulwark and Arcanist, 2026-10-17 15:18:28–15:19:10Z), and the use timed out 30 m short.
 */
export type NavGoal = { x: number; y: number; z?: number; zTop?: number };

/** Feet this far above or below a goal's floor are on it (m): a step or a sloped floor, never a storey. */
export const GOAL_LEVEL_M = 1.5;
/** A turn of a planned way stands at its own height (m): a walk under it, or beside the ramp it is on, is not on it. */
export const TURN_LEVEL_M = 0.4;
/** What a straight walk has to keep to besides arriving on the floor (the smoothing's shortcuts, and a walk past a turn). */
export interface LegRule {
  /** It ends within this of its end's own height (m), as {@link TURN_LEVEL_M}; else anywhere on that floor. */
  level?: number;
  /** It goes up nothing by a clamber (a stair's side, its rail's end). */
  noClamber?: boolean;
  /** Given instead of `noClamber`: a clamber is noted here and the walk goes on, so one walk answers with and without. */
  clambered?: { at: boolean };
}
/** A standing body's height, for the feet that fit under a doorway's top (m; the human Setup is 1.8 tall). */
export const BODY_HEIGHT_M = 1.8;

/** Feet at height `z` are on the goal's level: within GOAL_LEVEL_M of its floor, or anywhere up its doorway's opening. */
export function onGoalLevel(goal: NavGoal, z: number): boolean {
  if (goal.z === undefined) return true;
  const hi = goal.zTop !== undefined ? Math.max(goal.z + GOAL_LEVEL_M, goal.zTop - BODY_HEIGHT_M) : goal.z + GOAL_LEVEL_M;
  return z >= goal.z - GOAL_LEVEL_M && z <= hi;
}

export interface PlanOptions {
  /** Grid spacing in metres (default 0.6: under the body's diameter, so door gaps aren't skipped). */
  spacing?: number;
  /** How far beyond the start→goal box the search may wander, metres (default 12). */
  margin?: number;
  /** Close enough to the goal to stop, metres (default the spacing). */
  within?: number;
  /** Most grid points expanded before giving up (default 6000). */
  maxNodes?: number;
  /** An edge is open when the probe ends this close to its end (default 0.15 m). */
  tolerance?: number;
  /** Jumps and drops it may take; none without. */
  jumps?: JumpSearch;
  /**
   * How much the distance left counts against the way walked so far (default 1: the shortest way). Above 1 the search
   * heads for the goal once it is past what blocks it, for fewer points, and its way is at most that much longer.
   */
  weight?: number;
  /** The probe's sub-step for this search's edges (NavProbe `stride`); default the run's own frames. */
  stride?: number;
  /** Tells apart searches whose probes see the world differently (gates taken as open), in {@link PathSearch.signature}. */
  tag?: string;
}

/**
 * `boxed`: the search met the edge of its box (start → goal plus the margin) somewhere, so a wider
 * one may find a way it could not (the Banderling Ruin ramp lay 2 m past a 12 m margin, 2026-10-10).
 * `enclosed`: it walked every point reachable from the start (never met its box, never ran out of
 * points): the floor you stand on is closed in, so no search from here, however wide, finds a way on
 * foot (with this search's jumps, if it had any). `area`: that floor, square metres. `outOfTime`, `outOfFlights`: it
 * ended for want of time, or with edges a jump might lead on from left untried, so "none" proves nothing.
 */
export type PlanResult =
  | { status: 'found'; path: NavStep[]; expanded: number; jumps: number }
  | { status: 'none'; expanded: number; nearest: NavPoint | null; boxed: boolean; enclosed: boolean; area: number; outOfTime?: boolean; outOfFlights?: boolean };

const DIRS: ReadonlyArray<[number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
/** The way back of each of DIRS. */
const BACK = [1, 0, 3, 2, 7, 6, 5, 4];

/**
 * A grid point already reached this near your own height (m) is the floor beside you: the step to it is not probed again
 * when a way at least as short got there (PathSearch.step). A floor further up or down may be another one: probed.
 */
export const SAME_FLOOR_STEP_M = 0.5;

/** A rise more than this (m) within half a grid step is a clamber. A stair of the DATs rises about 0.3 m in that. */
const CLAMBER_RISE_M = 0.5;
/** A leg up or down holds with the body this far (m) to either side of its line, or it runs along an edge. */
export const LEG_FIRM_M = 0.1;
/** A 1 m step rising or falling this much (m) climbs something with sides. */
const CLIMB_FIRM_FROM_M = 0.3;
/** What a clamber costs over its length (m): the way round by the stair's foot is taken when it is no longer than this. */
const CLAMBER_PENALTY_M = 2;
/** A climbing shortcut is walked this far (m) to either side too: on a stair's very edge a body a little off it hangs. */
const CLIMB_BESIDE_M = 0.1;
/** The climb (m) from which a shortcut is tried beside itself. */
const CLIMB_BESIDE_FROM_M = 0.5;

/**
 * Whether the walked step p → got goes up the side of something instead of its foot: the end of a stair's rail (0.9 m, in
 * 0x01200113), a stair's open side (1 m, in 0xD1640105). The probe rides its sphere up such an edge from one spot and
 * heading in a few, and the body that comes at it a hand's breadth off stands against it. A stair, however steep, rises
 * less than this in half a step.
 */
function clambers(probe: NavProbe, p: NavPoint, got: NavPoint, stride?: number): boolean {
  if (got.z - p.z <= CLAMBER_RISE_M) return false;
  const mid = probe(p, { x: (p.x + got.x) / 2, y: (p.y + got.y) / 2 }, stride);
  return !mid || Math.max(mid.z - p.z, got.z - mid.z) > CLAMBER_RISE_M;
}

/** Two goals this near one another (m) are searched for over the same ground (the wide box reaches 35 m past either). */
const SAME_GROUND_M = 5;

/** How many grid points ahead the smoothing tries a straight walk to (a longer straight gets a point on it every so often). */
const SMOOTH_AHEAD = 60;

/**
 * How much a search with jumps counts the distance left (PlanOptions.weight), unless told. At 1 it went over every edge of
 * Fort Tethana's yard and a tower's roof on its way to one that led on: 5966 points of its 6000 against 524, for a way at
 * most half longer.
 */
const JUMP_WEIGHT = 1.5;
/** The farthest a landing is looked for along a jump (m). */
const LEAP_LOOK_M = 30;
/** ...and for how long (s): a fall no character lives through is over by then. */
const LEAP_LOOK_S = 3;
/** Ground this much (m) higher or lower than a reached point a grid step off is that ground (a slope or a step, no storey). */
const LANDS_BESIDE_M = 0.65;

/** A binary min-heap of node keys by f-score. */
class Heap {
  private keys: number[] = [];
  private f: number[] = [];
  get size(): number { return this.keys.length; }
  /** The least f-score in it (Infinity when empty). */
  get least(): number { return this.f.length ? this.f[0] : Infinity; }
  push(key: number, f: number): void {
    this.keys.push(key); this.f.push(f);
    let i = this.keys.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.f[p] <= this.f[i]) break;
      this.swap(i, p); i = p;
    }
  }
  pop(): number {
    const top = this.keys[0];
    const lastK = this.keys.pop()!; const lastF = this.f.pop()!;
    if (this.keys.length) {
      this.keys[0] = lastK; this.f[0] = lastF;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < this.f.length && this.f[l] < this.f[m]) m = l;
        if (r < this.f.length && this.f[r] < this.f[m]) m = r;
        if (m === i) break;
        this.swap(i, m); i = m;
      }
    }
    return top;
  }
  private swap(a: number, b: number): void {
    [this.keys[a], this.keys[b]] = [this.keys[b], this.keys[a]];
    [this.f[a], this.f[b]] = [this.f[b], this.f[a]];
  }
}

/**
 * An incremental A* from `start` to `goal`. Call `step(ms)` until it returns
 * a result; each call spends about `ms` of probing.
 */
export class PathSearch {
  private readonly spacing: number;
  private readonly within: number;
  private readonly maxNodes: number;
  private readonly tolerance: number;
  private readonly weight: number;
  private readonly stride: number | undefined;
  private readonly tag: string;
  private readonly margin: number;
  private readonly minI: number; private readonly maxI: number;
  private readonly minJ: number; private readonly maxJ: number;
  private readonly open = new Heap();
  private readonly g = new Map<number, number>();
  private readonly at = new Map<number, NavPoint>();
  private readonly from = new Map<number, number>();
  /** The jump that reaches a node (its edge from `from`). */
  private readonly via = new Map<number, JumpSpec>();
  private readonly closed = new Set<number>();
  private readonly jumps: JumpSearch | null;
  private flights = 0;
  /** Edges a jump may leave from (a point's steps that stopped short), tried in turn of what a landing would cost. */
  private readonly edges = new Heap();
  private readonly edgeAt: Array<{ k: number; p: NavPoint; stuck: Array<[number, number]> }> = [];
  /** With jumps: the directions (bits, as DIRS) a point was walked to from, which its own steps leave out. */
  private readonly walkedFrom = new Map<number, number>();
  private boxed = false;
  /** An edge that might have led on was left untried: the flights were spent. */
  private outOfFlights = false;
  /** The weakest and the strongest jump, walking and running (the last is the longest there is), as landsAnew looks along them. */
  private looks: Array<{ forward: number; up: number }> | null = null;
  private expanded = 0;
  private bestKey: number;
  private bestH: number;
  private done: PlanResult | null = null;
  /** The search itself, wherever `step` left it: between two points, two probes of one or along a planned flight. */
  private work: Generator<void, PlanResult, void> | null = null;
  /** A way is found; what is left is its smoothing. */
  private arrived = false;
  /** It went to its own end (`abandon` cuts it off with a point half walked from or an edge half jumped from). */
  private ended = false;

  /**
   * `goal.z` (feet height) when the goal is on a known floor: a walkway over a hall reaches the
   * hall only down its stairs, so nodes are kept apart by floor (2 m bands of height) as well as by
   * position, and the goal counts as reached on its own floor only.
   */
  constructor(private readonly probe: NavProbe, private readonly start: NavPoint, private readonly goal: NavGoal, opts: PlanOptions = {}) {
    this.spacing = opts.spacing ?? 0.6;
    this.within = opts.within ?? this.spacing;
    this.maxNodes = opts.maxNodes ?? 6000;
    this.tolerance = opts.tolerance ?? 0.15;
    this.jumps = opts.jumps ?? null;
    this.weight = opts.weight ?? (opts.jumps ? JUMP_WEIGHT : 1);
    this.stride = opts.stride;
    this.tag = opts.tag ?? '';
    const margin = this.margin = opts.margin ?? 12;
    const gi = (goal.x - start.x) / this.spacing, gj = (goal.y - start.y) / this.spacing;
    const m = Math.ceil(margin / this.spacing);
    this.minI = Math.floor(Math.min(0, gi)) - m; this.maxI = Math.ceil(Math.max(0, gi)) + m;
    this.minJ = Math.floor(Math.min(0, gj)) - m; this.maxJ = Math.ceil(Math.max(0, gj)) + m;
    const k = this.key(0, 0, 0);
    this.g.set(k, 0);
    this.at.set(k, start);
    this.bestKey = k;
    this.bestH = this.h(start);
    this.open.push(k, this.weight * this.bestH);
  }

  /** A grid point on a floor band (2 m of height, relative to the start; ±62 m). */
  private key(i: number, j: number, b: number): number { return ((i - this.minI) * 100_003 + (j - this.minJ)) * 64 + (Math.max(-32, Math.min(31, b)) + 32); }
  private ijb(k: number): [number, number, number] {
    const b = (k % 64) - 32, ij = Math.floor(k / 64);
    return [Math.floor(ij / 100_003) + this.minI, (ij % 100_003) + this.minJ, b];
  }
  private band(z: number): number { return Math.round((z - this.start.z) / 2); }
  private h(p: { x: number; y: number; z?: number }): number {
    return Math.hypot(this.goal.x - p.x, this.goal.y - p.y) + (this.goal.z !== undefined && p.z !== undefined ? Math.abs(this.goal.z - p.z) : 0);
  }
  private reached(p: NavPoint): boolean {
    return Math.hypot(this.goal.x - p.x, this.goal.y - p.y) <= this.within && onGoalLevel(this.goal, p.z);
  }

  /** Whether this search may take jumps and drops. */
  get hasJumps(): boolean { return !!this.jumps; }

  /** How near the goal counts as reached (m). */
  get reach(): number { return this.within; }

  /**
   * What decides this search's answer besides `reach` and the world the probe sees: the start and goal (to a quarter
   * metre, height to half a metre), the grid, the box, the budgets and the jump rules. Two searches from one spot with
   * the same signature over the same world expand the same points in the same order (the heap orders by cost and
   * distance to the goal, never by `within`), so one that found no way says the same of any with that signature and a
   * reach no bigger: `within` only decides which point counts as arrived.
   */
  get signature(): string {
    const q = (v: number, s = 4): number => Math.round(v * s);
    const js = this.jumps;
    return [
      q(this.start.x), q(this.start.y), q(this.start.z, 2),
      q(this.goal.x), q(this.goal.y), this.goal.z === undefined ? '-' : q(this.goal.z, 2), this.goal.zTop === undefined ? '-' : q(this.goal.zTop, 2),
      this.spacing, this.maxI - this.minI, this.maxJ - this.minJ, this.maxNodes, this.tolerance, this.weight, this.stride ?? 0, this.tag,
      js ? `j${Math.round(js.maxDamage)},${js.penalty ?? 8},${js.maxFlights ?? MAX_FLIGHTS}` : '-',
    ].join(',');
  }

  /**
   * Whether this search, ended with no way, answers for a search from the same start with the same options to `goal` too:
   * a goal this near its own (m) is looked for over the same ground, and nothing reached is within `within` of it.
   */
  answersFor(goal: NavGoal, within: number): boolean {
    if (this.done?.status !== 'none' || Math.hypot(goal.x - this.goal.x, goal.y - this.goal.y) > SAME_GROUND_M) return false;
    for (const p of this.at.values()) if (Math.hypot(goal.x - p.x, goal.y - p.y) <= within && onGoalLevel(goal, p.z)) return false;
    return true;
  }

  /** Probe for about `budgetMs`; the result once the search ends, else null. */
  step(budgetMs = 8, now: () => number = () => performance.now()): PlanResult | null {
    if (this.done) return this.done;
    const end = runFor(this.work ??= this.search(), budgetMs, now);
    if (!end) return null;
    this.ended = true;
    return (this.done = end.value);
  }

  /**
   * The search, yielding at every point and along every jump and smoothed leg, whose work no edge bounds: one edge's jumps
   * held a frame for 0.7–1.3 s, a found way of hundreds of metres smoothed in one go for 1–1.6 s.
   */
  private *search(): Generator<void, PlanResult, void> {
    for (;;) {
      yield;
      if (this.edges.least <= this.open.least && this.edges.size) {
        const e = this.edgeAt[this.edges.pop()];
        yield* this.tryJumps(e.k, e.p, e.stuck);
        continue;
      }
      if (!this.open.size) break;
      const k = this.open.pop();
      if (this.closed.has(k)) continue;
      this.closed.add(k);
      const p = this.at.get(k)!;
      const hp = this.h(p);
      if (hp < this.bestH) { this.bestH = hp; this.bestKey = k; }
      if (this.reached(p)) {
        this.arrived = true;
        const path = yield* this.smooth(this.trace(k));
        return { status: 'found', path, expanded: this.expanded, jumps: path.filter((q) => q.jump).length };
      }
      if (++this.expanded > this.maxNodes) break;
      const [i, j] = this.ijb(k);
      const stuck: Array<[number, number]> = [];
      const back = this.jumps ? this.walkedFrom.get(k) ?? 0 : 0;
      for (const [d, [di, dj]] of DIRS.entries()) {
        const ni = i + di, nj = j + dj;
        if (ni < this.minI || ni > this.maxI || nj < this.minJ || nj > this.maxJ) { this.boxed = true; continue; }
        // Reached already by a way no longer than through here, on the floor beside this one: the probe could change
        // nothing (its result is only ever a shorter way to that point). Most of a search's probes were these: each
        // edge from both its ends, each point from all eight sides. Not with jumps, where a blocked step is a take-off.
        // (There only the step back to a point on the same floor that this one was walked to from.)
        if (back & (1 << d)) continue;
        if (!this.jumps && this.knownBeside(ni, nj, p, this.g.get(k)! + Math.hypot(di, dj) * this.spacing)) continue;
        const target = { x: this.start.x + ni * this.spacing, y: this.start.y + nj * this.spacing };
        const got = this.probe(p, target, this.stride);
        if (!got || Math.hypot(got.x - target.x, got.y - target.y) > this.tolerance) { stuck.push([di, dj]); continue; }
        // The point is where the body came to, not the grid's: up to `tolerance` short, step after step, the grid's points
        // crept through the Timaru fort's wall (a "way" from (207, 86) of 0x1DB6 no body can walk).
        const nk = this.key(ni, nj, this.band(got.z)), len = Math.hypot(di, dj) * this.spacing;
        if (this.jumps && Math.abs(got.z - p.z) < SAME_FLOOR_STEP_M) this.walkedFrom.set(nk, (this.walkedFrom.get(nk) ?? 0) | (1 << BACK[d]));
        // (A step no shorter than the way there already is asks nothing more of the probe.)
        const known = (this.g.get(nk) ?? Infinity) <= this.g.get(k)! + len;
        const awkward = !known && (this.spacing < 1 ? clambers(this.probe, p, got, this.stride) : this.jumps && !this.firmStep(p, got));
        this.relax(k, nk, got, len + (awkward ? CLAMBER_PENALTY_M : 0));
      }
      // Not flown at once: the ground a walk round reaches for less than a jump costs is walked first (see landsAnew).
      if (this.jumps && stuck.length) this.edges.push(this.edgeAt.push({ k, p, stuck }) - 1, this.g.get(k)! + (this.jumps.penalty ?? 8) + this.weight * hp);
    }
    // The open set ran dry inside the box, within the node budget and (with jumps) the flight budget: closed in.
    const exhausted = !this.open.size && this.expanded <= this.maxNodes && !this.boxed && !this.outOfFlights;
    return this.none(exhausted);
  }

  /** Grid point (i, j) is already reached at a cost of `cost` or less, at about `p`'s height. */
  private knownBeside(i: number, j: number, p: NavPoint, cost: number): boolean {
    const k = this.key(i, j, this.band(p.z)), q = this.at.get(k);
    return !!q && Math.abs(q.z - p.z) < SAME_FLOOR_STEP_M && (this.closed.has(k) || this.g.get(k)! <= cost);
  }

  private none(enclosed: boolean): PlanResult {
    return { status: 'none', expanded: this.expanded, nearest: this.bestKey === this.key(0, 0, 0) ? null : this.at.get(this.bestKey) ?? null, boxed: this.boxed, enclosed, area: Math.round(this.closed.size * this.spacing * this.spacing), ...(this.outOfFlights ? { outOfFlights: true } : {}) };
  }

  /** The point searched for. */
  get goalPoint(): NavGoal { return this.goal; }

  /**
   * Whether it ended for want of ground, not of points or time, over a box reaching at least `m` metres round: it saw all
   * the ground there is to get to, with jumps by every edge that might lead on.
   */
  sawAllWithin(m: number): boolean {
    return this.ended && !!this.done && this.done.status === 'none' && !this.done.outOfTime && !this.done.outOfFlights && !this.open.size && this.expanded <= this.maxNodes
      && this.margin >= m;
  }

  /** Whether a point the search reached is within `m` metres of `p`, on its storey (2 m of height). */
  cameNear(p: NavPoint, m: number): boolean {
    for (const q of this.at.values()) if (Math.abs(q.z - p.z) < 2 && Math.hypot(q.x - p.x, q.y - p.y) <= m) return true;
    return false;
  }

  /** End the search now, as if it had found no way. `outOfTime`: the walk stood its whole time for it, so "none" proves nothing. */
  abandon(outOfTime = false): PlanResult {
    // A way already found is taken.
    if (this.arrived && !this.done) return this.step(Infinity)!;
    return this.done ?? (this.done = { ...this.none(false), ...(outOfTime ? { outOfTime } : {}) });
  }

  private relax(k: number, nk: number, at: NavPoint, cost: number, jump?: JumpSpec): void {
    if (this.closed.has(nk)) return;
    const ng = this.g.get(k)! + cost;
    if (ng >= (this.g.get(nk) ?? Infinity)) return;
    this.g.set(nk, ng);
    this.at.set(nk, at);
    this.from.set(nk, k);
    if (jump) this.via.set(nk, jump); else this.via.delete(nk);
    this.open.push(nk, ng + this.weight * this.h(at));
  }

  /**
   * A step up or down goes a hand's width to either side of its line too. One that does not runs along the edge of what it
   * climbs, where a body beside the line slides off: round the inner corner of 0x02A9013C's stair a walk fell 5 m each time.
   */
  private firmStep(a: NavPoint, b: NavPoint): boolean {
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    if (Math.abs(b.z - a.z) < CLIMB_FIRM_FROM_M || d < 0.01) return true;
    const ox = -(b.y - a.y) / d * LEG_FIRM_M, oy = (b.x - a.x) / d * LEG_FIRM_M;
    return [1, -1].every((s) => {
      const got = this.probe({ x: a.x + ox * s, y: a.y + oy * s, z: a.z }, { x: b.x + ox * s, y: b.y + oy * s }, this.stride);
      return !!got && Math.hypot(got.x - b.x - ox * s, got.y - b.y - oy * s) <= this.tolerance;
    });
  }

  /**
   * Where the walk from `p` stopped short (a ledge, a gap, a wall), the jumps that way land
   * somewhere: each landing is a node, reached by that jump. A way the body can't go even in the
   * air (a wall that stands higher than a jump) is skipped before any flight is simulated.
   */
  private *tryJumps(k: number, p: NavPoint, stuck: Array<[number, number]>): Generator<void, void, void> {
    const js = this.jumps!;
    const max = js.maxFlights ?? MAX_FLIGHTS;
    if (js.skipFrom?.().some((q) => Math.hypot(q.x - p.x, q.y - p.y) < SKIP_TAKEOFF_M && Math.abs(q.z - p.z) < 0.5)) return;
    for (const [di, dj] of stuck) {
      const n = Math.hypot(di, dj);
      const u = { x: di / n, y: dj / n };
      // Open air that way: a 1.2 m move at knee or head height above the floor, or at the top of a full jump, goes through.
      const top = this.jumpTop(p, u);
      yield;
      const open = [0.8, 1.6, top - p.z - 0.05].some((h) => {
        const to = js.kit.airStep({ x: p.x, y: p.y, z: p.z + h }, u.x * 1.2, u.y * 1.2);
        return Math.hypot(to.x - p.x, to.y - p.y) > 0.9;
      });
      yield;
      if (!open || !(yield* this.landsAnew(k, p, u, top))) continue;
      // Against a parapet's foot the jump comes down on its top; from a step back it clears it (Fort Tethana's 1 m one).
      // Whether a grid point stood that step back was luck: the step before this edge is one, so it is tried there too.
      const [i, j] = this.ijb(k);
      const from = [[k, p] as const];
      const back = this.near(i - di, j - dj, p.z, LANDS_BESIDE_M);
      if (back !== null) from.push([back, this.at.get(back)!]);
      for (const [fk, f] of from) {
        if (this.flights >= max) { this.outOfFlights = true; return; }
        if (yield* this.flyFrom(fk, f, u)) break;
      }
    }
  }

  /** The jumps from the point `k` along `u` that land somewhere worth it, taken into the search. Whether there were any. */
  private *flyFrom(k: number, p: NavPoint, u: { x: number; y: number }): Generator<void, boolean, void> {
    const js = this.jumps!;
    const kit: typeof js.kit = { ...js.kit, launch: (power, walk) => { this.flights++; return js.kit.launch(power, walk); } };
    const avoid = js.avoid?.() ?? [];
    const accept = (to: NavPoint, via: NavPoint): boolean => !flightCrossesDisk(via, to, avoid) && (via === p || this.worthLanding(k, p, to));
    const options = yield* jumpOptionSteps(kit, p, u, { maxDamage: js.maxDamage, max: 2, accept });
    for (const o of options) {
      const ni = Math.round((o.to.x - this.start.x) / this.spacing), nj = Math.round((o.to.y - this.start.y) / this.spacing);
      if (ni < this.minI || ni > this.maxI || nj < this.minJ || nj > this.maxJ) { this.boxed = true; continue; }
      const nk = this.key(ni, nj, this.band(o.to.z));
      if (nk === k) continue;
      this.relax(k, nk, o.to, Math.hypot(o.to.x - p.x, o.to.y - p.y) + (js.penalty ?? 8), o);
    }
    return options.length > 0;
  }

  /** The gentlest and the full jump, walking then running. */
  private jumpLooks(): { forward: number; up: number }[] {
    const { kit } = this.jumps!;
    return this.looks ??= [kit.launch(0.15, true), kit.launch(1, true), kit.launch(0.15, false), kit.launch(1, false)];
  }

  /** How high the feet get in a full jump at `p`, or from the step back tryJumps takes off from: against a fence its own rail stops the rise. */
  private jumpTop(p: NavPoint, u: { x: number; y: number }): number {
    const { kit } = this.jumps!;
    const { up } = this.jumpLooks()[3];
    const full = p.z + (up * up) / (2 * GRAVITY);
    const at = (x: number, y: number): number => kit.ceiling?.(x, y, p.z, full) ?? full;
    const here = at(p.x, p.y);
    return here >= full ? here : Math.max(here, at(p.x - u.x * this.spacing, p.y - u.y * this.spacing));
  }

  /**
   * Whether a jump from `p` along `u` could come down on ground not reached yet: a floor under some point of its way, in
   * its reach, no harder a fall than allowed, with no reached point beside it. One look at the floor there against up to
   * 41 flights an edge: in Fort Tethana's yard half the flights hopped along a wall to ground a step away, and the 1500
   * allowed then were spent on 95 of its 1700 edges.
   */
  private *landsAnew(k: number, p: NavPoint, u: { x: number; y: number }, top: number): Generator<void, boolean, void> {
    const { kit, maxDamage } = this.jumps!;
    const looks = this.jumpLooks();
    const { forward, up } = looks[3];
    const been: { at: NavPoint | null } = { at: null };
    // The body's own way through the air, sliding along the walls it meets: at a hop's height, then over what only a full
    // jump clears (falling from higher than the hop, which did not get there).
    const low = Math.min(top, p.z + 0.8);
    for (const [z0, from] of low < top ? [[low, p.z], [top, low]] : [[low, p.z]]) {
      let q = { x: p.x, y: p.y, z: z0 };
      for (let d = 1; d <= LEAP_LOOK_M; d++) {
        const to = kit.airStep(q, u.x, u.y);
        yield;
        const got = Math.hypot(to.x - q.x, to.y - q.y);
        q = { x: to.x, y: to.y, z: z0 };
        const z = kit.floor(q.x, q.y, z0);
        const down = z === null ? LEAP_LOOK_M : Math.max(0, p.z - z);
        if (d > (forward * (up + Math.sqrt(up * up + 2 * GRAVITY * down))) / GRAVITY + 1) break;
        if (z !== null && dropDamage(from - z, kit.fall) <= maxDamage && this.worthLanding(k, p, { x: q.x, y: q.y, z }) && !(yield* this.walksTo(p, { x: q.x, y: q.y, z }, been))) return true;
        if (got < 0.1) break;
      }
    }
    // Down a wall to an opening in it a storey below (0x02ED0126's shaft: along the wall above it there is only the pit):
    // the weakest and the strongest jump, in tenths of a second.
    for (const jump of looks) {
      let q = { x: p.x, y: p.y, z: p.z };
      for (let t = 0.1; t < LEAP_LOOK_S; t += 0.1) {
        const z1 = p.z + jump.up * t - (GRAVITY * t * t) / 2;
        const to = kit.airStep({ ...q, z: Math.max(q.z, z1) }, u.x * jump.forward * 0.1, u.y * jump.forward * 0.1);
        yield;
        const z = z1 < q.z ? kit.floor(to.x, to.y, q.z) : null;
        if (z !== null && z >= z1) {
          if (dropDamage(p.z - z, kit.fall) <= maxDamage && this.worthLanding(k, p, { x: to.x, y: to.y, z }) && !(yield* this.walksTo(p, { x: to.x, y: to.y, z }, been))) return true;
          break;
        }
        q = { x: to.x, y: to.y, z: z1 };
      }
    }
    return false;
  }

  /**
   * Ground on `p`'s own level a straight walk gets to: the search walks there yet (a tower's roof, along its battlement).
   * `been`: where the last such walk from `p` came to. A point further along that line is walked to from there, and from
   * `p` only when that fails: every metre of an open hall was walked to all the way from `p` again, most of a jump
   * search's time in dungeon 0x8904.
   */
  private *walksTo(p: NavPoint, to: NavPoint, been: { at: NavPoint | null }): Generator<void, boolean, void> {
    if (Math.abs(to.z - p.z) >= LANDS_BESIDE_M) return false;
    const d = Math.hypot(to.x - p.x, to.y - p.y);
    const on = (q: NavPoint): boolean => {
      const along = ((q.x - p.x) * (to.x - p.x) + (q.y - p.y) * (to.y - p.y)) / d;
      return along > 0 && along < d && Math.abs((q.x - p.x) * (to.y - p.y) - (q.y - p.y) * (to.x - p.x)) / d <= this.tolerance;
    };
    for (const from of been.at && on(been.at) ? [been.at, p] : [p]) {
      const got = this.probe.steps ? yield* this.probe.steps(from, to, this.stride) : this.probe(from, to, this.stride);
      yield;
      if (!got || Math.hypot(got.x - to.x, got.y - to.y) > this.tolerance || Math.abs(got.z - to.z) >= LANDS_BESIDE_M) continue;
      been.at = got;
      return true;
    }
    return false;
  }

  /** A jump from `k` (at `p`) to `to` reaches ground not reached yet, or sooner than the walk so far. */
  private worthLanding(k: number, p: NavPoint, to: NavPoint): boolean {
    const i = Math.round((to.x - this.start.x) / this.spacing), j = Math.round((to.y - this.start.y) / this.spacing);
    const cost = this.g.get(k)! + Math.hypot(to.x - p.x, to.y - p.y) + (this.jumps!.penalty ?? 8);
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
      const q = this.near(i + di, j + dj, to.z, LANDS_BESIDE_M);
      if (q !== null && (this.closed.has(q) || this.g.get(q)! <= cost)) return false;
    }
    return true;
  }

  /** The reached point at grid (i, j) within `dz` of the height `z`, or null. */
  private near(i: number, j: number, z: number, dz: number): number | null {
    const b = this.band(z);
    for (let db = -1; db <= 1; db++) {
      const k = this.key(i, j, b + db), q = this.at.get(k);
      if (q && Math.abs(q.z - z) < dz) return k;
    }
    return null;
  }

  private trace(k: number): NavStep[] {
    const out: NavStep[] = [];
    for (let c: number | undefined = k; c !== undefined; c = this.from.get(c)) {
      const j = this.via.get(c);
      out.push(j ? { ...this.at.get(c)!, jump: j } : this.at.get(c)!);
    }
    return out.reverse();
  }

  /**
   * Drop grid points a straight walk can skip (the probe decides), so the body steers in long legs.
   * A jump's take-off and landing stay: the walk is smoothed between them. Yields after every probe.
   */
  private *smooth(path: NavStep[]): Generator<void, NavStep[], void> {
    if (path.length <= 1) return [];
    const out: NavStep[] = [];
    let a = 0;
    while (a < path.length - 1) {
      if (path[a + 1].jump) { out.push(path[a + 1]); a = a + 1; continue; }
      // The run of walking steps from a: up to the next jump's take-off.
      let end = a + 1;
      while (end + 1 < path.length && !path[end + 1].jump) end++;
      let b = Math.min(end, a + SMOOTH_AHEAD);
      // Up to where the way itself last clambers from here (a plinth it has to be got up on), a shortcut may too.
      let up = a;
      if (this.spacing < 1) for (let k = a; k < b; k++) if (clambers(this.probe, path[k], path[k + 1], this.stride)) up = k + 1;
      for (; b > a + 1; b--) if (yield* this.straight(path[a], path[b], this.spacing < 1 && !(up > a && b >= up))) break;
      out.push(path[b]);
      a = b;
    }
    return out;
  }

  /**
   * A straight walk from a to b arrives at b's own height, checked in grid-sized legs. A floor's 1.5 m let a walk along the
   * ground stand for the way up a ramp to a turn 1.4 m over it: Fort Tethana's (0x25810014) rampart, whose ramp the walk
   * went in beside, to stand under the wall it was to drop from. With no clamber, a climb's sides must hold too.
   */
  private *straight(a: NavPoint, b: NavPoint, noClamber = false): Generator<void, boolean, void> {
    const rule: LegRule = { level: TURN_LEVEL_M, noClamber };
    if (!(yield* straightLegs(this.probe, a, b, this.spacing, this.tolerance, this.stride, rule))) return false;
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    if (!noClamber || b.z - a.z < CLIMB_BESIDE_FROM_M || d < 0.01) return true;
    for (const s of [CLIMB_BESIDE_M, -CLIMB_BESIDE_M]) {
      const ox = -(b.y - a.y) / d * s, oy = (b.x - a.x) / d * s;
      const from = this.probe(a, { x: a.x + ox, y: a.y + oy }, this.stride);
      if (!from || Math.hypot(from.x - a.x - ox, from.y - a.y - oy) > 0.03) continue;
      if (!(yield* straightLegs(this.probe, from, { x: b.x + ox, y: b.y + oy, z: b.z }, this.spacing, this.tolerance, this.stride, rule))) return false;
    }
    return true;
  }
}

/**
 * A straight walk from a to b arrives (the probe, in legs of `spacing`), and on b's floor when b
 * has a height: overhead on a walkway is not at a point in the hall below. A {@link LegRule} asks more of it.
 */
export function straightWalk(probe: NavProbe, a: NavPoint, b: NavGoal, spacing = 0.6, tolerance = 0.15, rule?: LegRule): boolean {
  const legs = straightLegs(probe, a, b, spacing, tolerance, undefined, rule);
  for (;;) { const s = legs.next(); if (s.done) return s.value; }
}

/**
 * Where a straight walk from a to b stops: b, or the last point its legs of `spacing` came to on the line. One probe over
 * the whole way is no cheap way to ask: it goes on along whatever stops it, each sub-step asking for all of the way not yet
 * made (probeWalk), 0.5 s for 44 m at Crystalline dungeon 0x8904 (PERF.routine-nav-plan-stall-in-crowd).
 */
export function straightStop(probe: NavProbe, a: NavPoint, b: { x: number; y: number }, spacing = 0.6, tolerance = 0.15): NavPoint {
  const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / spacing));
  let p = a;
  for (let s = 1; s <= n; s++) {
    const t = { x: a.x + ((b.x - a.x) * s) / n, y: a.y + ((b.y - a.y) * s) / n };
    const got = probe(p, t);
    if (!got) return p;
    if (Math.hypot(got.x - t.x, got.y - t.y) > tolerance) return got;
    p = got;
  }
  return p;
}

/** straightWalk, yielding after each leg's probe (the search's smoothing shares frames with rendering). */
function* straightLegs(probe: NavProbe, a: NavPoint, b: NavGoal, spacing: number, tolerance: number, stride?: number, rule: LegRule = {}): Generator<void, boolean, void> {
  const d = Math.hypot(b.x - a.x, b.y - a.y);
  const n = Math.max(1, Math.ceil(d / spacing));
  let p = a;
  for (let s = 1; s <= n; s++) {
    const t = { x: a.x + ((b.x - a.x) * s) / n, y: a.y + ((b.y - a.y) * s) / n };
    const got = probe(p, t, stride);
    yield;
    if (!got || Math.hypot(got.x - t.x, got.y - t.y) > tolerance) return false;
    // A shortcut never goes up the side the way itself went round.
    if (rule.noClamber && clambers(probe, p, got, stride)) return false;
    if (rule.clambered && !rule.clambered.at && clambers(probe, p, got, stride)) rule.clambered.at = true;
    p = got;
  }
  return rule.level !== undefined && b.z !== undefined ? Math.abs(p.z - b.z) <= rule.level : onGoalLevel(b, p.z);
}

/** Run a search to the end (tests, small plans). */
export function planPath(probe: NavProbe, start: NavPoint, goal: NavGoal, opts: PlanOptions = {}): PlanResult {
  const s = new PathSearch(probe, start, goal, opts);
  for (;;) { const r = s.step(Infinity); if (r) return r; }
}

/**
 * A text floor plan around `center` for an agent: the floor the body can
 * reach from there (flood fill with the same probe), walls and drops as
 * blanks, objects as letters. North is up. Returns the lines and a legend.
 */
export function floorPlan(
  probe: NavProbe, center: NavPoint,
  marks: ReadonlyArray<{ x: number; y: number; ch: string; label: string }>,
  opts: { radius?: number; spacing?: number; maxProbes?: number; jumps?: JumpSearch } = {},
): { lines: string[]; legend: string[]; reached: number; drops: number; deadly: number; jumpSpots: number } {
  const spacing = opts.spacing ?? 1;
  const r = Math.round((opts.radius ?? 15) / spacing);
  const maxProbes = opts.maxProbes ?? 6000;
  const size = 2 * r + 1;
  const reach: Array<NavPoint | null> = new Array(size * size).fill(null);
  const idx = (i: number, j: number): number => (j + r) * size + (i + r);
  reach[idx(0, 0)] = center;
  const queue: Array<[number, number]> = [[0, 0]];
  let probes = 0;
  while (queue.length && probes < maxProbes) {
    const [i, j] = queue.shift()!;
    const p = reach[idx(i, j)]!;
    for (const [di, dj] of DIRS.slice(0, 4)) {
      const ni = i + di, nj = j + dj;
      if (Math.abs(ni) > r || Math.abs(nj) > r || reach[idx(ni, nj)]) continue;
      const t = { x: center.x + ni * spacing, y: center.y + nj * spacing };
      probes++;
      const got = probe(p, t);
      if (!got || Math.hypot(got.x - t.x, got.y - t.y) > 0.25 * spacing) continue;
      reach[idx(ni, nj)] = got;
      queue.push([ni, nj]);
    }
  }
  const grid: string[][] = [];
  for (let j = r; j >= -r; j--) {
    const row: string[] = [];
    for (let i = -r; i <= r; i++) {
      const p = reach[idx(i, j)];
      // Floor you can reach: '.', a step up or down of more than 1 m: ':' — else a wall, a drop or out of reach: '#'.
      row.push(p ? (Math.abs(p.z - center.z) > 1 ? ':' : '.') : '#');
    }
    grid.push(row);
  }
  // AGENT.walk-drops-jumps — the edges a body can drop off ('v', or '!' where the fall would hurt more
  // than you can take), and the floor only a jump reaches ('J'), from the client's own jump physics.
  let drops = 0, deadly = 0, jumpSpots = 0;
  const js = opts.jumps;
  if (js) {
    const cellAt = (i: number, j: number): string => grid[r - j][i + r];
    const setAt = (i: number, j: number, ch: string): void => { grid[r - j][i + r] = ch; };
    const edges: Array<{ p: NavPoint; i: number; j: number; di: number; dj: number }> = [];
    for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) {
      const p = reach[idx(i, j)];
      // Edges of the floor you stand on (the plan shows one floor per square: yours where it reaches).
      if (!p || Math.abs(p.z - center.z) > 1) continue;
      for (const [di, dj] of DIRS.slice(0, 4)) {
        const ni = i + di, nj = j + dj;
        if (Math.abs(ni) > r || Math.abs(nj) > r) continue;
        const n = reach[idx(ni, nj)];
        if (n && n.z > p.z - 1) continue; // walked on to, on this floor
        const f = js.kit.floor(center.x + ni * spacing, center.y + nj * spacing, p.z);
        if (f === null || p.z - f <= 1) continue;
        // Open air that way, at knee or head height (as the walk's jump search asks): a floor far below behind a wall
        // or solid rock is no ledge. The doll dungeon's balcony 0x029002E2 and the rock beside its rift showed rows of
        // 'v' over the halls 18–24 m down that no body gets over (2026-10-16).
        const out = (h: number): boolean => {
          const to = js.kit.airStep({ x: p.x, y: p.y, z: p.z + h }, di * spacing * 0.8, dj * spacing * 0.8);
          return Math.hypot(to.x - p.x, to.y - p.y) > 0.5 * spacing;
        };
        if (!out(0.8) && !out(1.6)) continue;
        edges.push({ p, i, j, di, dj });
        if (cellAt(ni, nj) !== '#' && cellAt(ni, nj) !== ':') continue;
        const safe = dropDamage(p.z - f, js.kit.fall) <= js.maxDamage;
        setAt(ni, nj, safe ? 'v' : '!');
        if (safe) drops++; else deadly++;
      }
    }
    // Jumps from the edges, a flight budget's worth, spread over them.
    let flights = 0;
    const maxFlights = js.maxFlights ?? 600;
    const stride = Math.max(1, Math.ceil(edges.length / 40));
    for (let e = 0; e < edges.length && flights < maxFlights; e += stride) {
      const { p, di, dj } = edges[e];
      const kit: JumpKit = { ...js.kit, launch: (power, walk) => { flights++; return js.kit.launch(power, walk); } };
      for (const o of jumpOptions(kit, p, { x: di, y: dj }, { maxDamage: js.maxDamage, max: 2 })) {
        if (o.to.z < p.z - 1) continue; // a drop's landing: the 'v' beside it says so
        // Where the jump comes down (its coast then carries the body on, o.to).
        const at = o.touch ?? o.to;
        const ni = Math.round((at.x - center.x) / spacing), nj = Math.round((at.y - center.y) / spacing);
        const n = Math.abs(ni) <= r && Math.abs(nj) <= r ? reach[idx(ni, nj)] : undefined;
        if (n === undefined || (n && Math.abs(n.z - at.z) < 1)) continue; // off the plan, or floor you walk to
        if (cellAt(ni, nj) !== 'J') jumpSpots++;
        setAt(ni, nj, 'J');
      }
    }
  }
  const legend: string[] = [];
  for (const m of marks) {
    const i = Math.round((m.x - center.x) / spacing), j = Math.round((m.y - center.y) / spacing);
    if (Math.abs(i) > r || Math.abs(j) > r) continue;
    grid[r - j][i + r] = m.ch;
    legend.push(`${m.ch} ${m.label}`);
  }
  grid[r][r] = '@';
  return { lines: grid.map((row) => row.join('')), legend, reached: reach.filter(Boolean).length, drops, deadly, jumpSpots };
}
