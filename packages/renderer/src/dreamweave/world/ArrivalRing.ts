/**
 * DreamWeave perf (arrival world-load split): build the arrival's object ring
 * across frames under the portal tunnel instead of in one synchronous call.
 *
 * Today an arrival (login, outdoor teleport, SeenOutside teleport) calls
 * LandblockObjectStreamer.loadAround, which builds all 9 blocks of the object
 * ring in one frame: 0.5-0.8 s at normal speed, 2.6-3.4 s at a 4x CPU
 * throttle. With the switch on, an arrival instead:
 *
 *   1. captures the ring: the in-map blocks within objectRadius of the
 *      arrival block (at most 9 keys, fixed for this arrival);
 *   2. re-centres the streamer (streamAround: queues the prefetch window and
 *      retires the old area);
 *   3. builds the SYNC SET at once (loadNow): the arrival block plus every
 *      ring block whose rectangle lies within MARGIN_M of the arrival point,
 *      so seedSurfaceArrival / outdoorGroundY see complete collision;
 *   4. arms the tunnel hold. Its deadline is CONTINUE's start (the arrival
 *      site's endPortalSpace, `continueBegan`) + ARRIVAL_DEADLINE_MS, so the
 *      rest of startGame / the teleport does not eat the window; until that
 *      call, and at the latest, it is the arrival + ARRIVAL_SAFETY_CAP_MS.
 *
 * While ring blocks are pending, each pump passes `pumpPolicy`: blocks within
 * MARGIN_M of the player's CURRENT position finish at once (walking is
 * covered), only ring blocks may start, and the budget is ARRIVAL_BUDGET_MS
 * (the DreamWeave tunnel is drawn by a worker, so a 40 ms slice does not
 * stutter it). Partial builds stay owned by the scheduler: this class never
 * drives a block's steps itself. loadNow on a block the scheduler half-built
 * finishes that build first (LandblockLoadScheduler.complete), so the
 * deadline flush cannot leave a block half-built.
 *
 * The tunnel hold (`holdTunnel`) stays true until every ring block is SHOWN
 * (isBlockShown: built and drawn; isBlockLoaded is already true when a build
 * starts), and never past the deadline: at the deadline each remaining block
 * is built with one loadNow and the hold ends. The set never grows - only a
 * new arrival (`begin`) re-arms it - and the predicate reads nothing else
 * (no queue length, no server objects, no warm-up state), so it cannot refill.
 *
 * ON BY DEFAULT in the DreamWeave edition (ARRIVAL_SLICE_DREAMWEAVE_DEFAULT,
 * flipped 2026-12-01 after GPU run 3: 4x frozen arrival frame -32%, no
 * deadline flush, full ring shown at state 5). `?arrivalslice=0` turns it off
 * on every build. With the switch off, or in the upstream edition without
 * `?arrivalslice=1`, `arrive` calls loadAround exactly as before, the policy
 * is undefined and the hold is always false.
 */
import { HUGE_QUANTUM, RUN_ANIM_SPEED, getClientRunRate } from '@ac/shared';
import { isDreamWeave } from '../edition.js';
import { GROUND_INTERIOR_BLOCKS } from './groundInteriorBlocks.js';
import { urlOverridesEnabled } from '../../config/urlOverrides.js';
import { pagePerfSwitch } from '../perf/perfSwitch.js';
import type { LoadPolicy } from '../../world/LandblockLoadScheduler.js';

/** Landblock edge, metres. */
const BLOCK_M = 192;
/**
 * The farthest a player can run in one frame's physics (metres): the client's
 * fastest run rate (MovementSystem getClientRunRate: 18/4 at Run exactly 800,
 * below 15/4 anywhere else, unburdened) x RUN_ANIM_SPEED = 18 m/s, for
 * HUGE_QUANTUM (2 s), the longest frame physics still integrates
 * (PhysicsQuantum: a longer one simulates nothing). ceil(2 x 18) = 36.
 */
export const ONE_FRAME_RUN_M = Math.ceil(HUGE_QUANTUM * getClientRunRate(0, 800) * RUN_ANIM_SPEED);
/** The collision overhang the margin allows for (metres): the probe's outdoor maximum, 9.77 m, rounded up. */
export const OVERHANG_ALLOWANCE_M = 10;
/** The player's body (metres): DungeonCollision.PLAYER_RADIUS is 0.68 m for a human; the rest is headroom for larger bodies. */
export const BODY_ALLOWANCE_M = 2;
/**
 * How close (metres, from the arrival point / the player) a ring block's
 * rectangle must be to build synchronously: a player-collision safety margin.
 * The rule is checked once per pump, against the player's position then.
 *
 * tools/probe-block-overhang.ts over all 65,025 landblocks of the end-of-retail
 * cell.dat (2026-12-01): the farthest any OUTDOOR collision (landblock statics,
 * building shells, scenery) reaches past its block's square is 9.77 m (scenery
 * 0x0200129a in 0x25E2; 0 blocks over 10 m, 34 over 5 m). The margin is
 *   10 m  that overhang, rounded up;
 * +  2 m  the player's body (DungeonCollision.PLAYER_RADIUS is 0.68 m for a
 *         human; the rest is headroom for larger bodies);
 * + 36 m  ONE_FRAME_RUN_M: movement between two pumps;
 * = 48 m.
 * Interior cells reached from a building (rooms, basements, dungeons) reach
 * much farther in the ground plane (930 m) and are NOT covered by this
 * margin. An outdoor body collides with every env-cell source it overlaps
 * (DungeonCollision.inScope: land scope sees every env cell), so the ones
 * at ground level matter: the probe's height check (2026-12-01) found 614
 * past 10 m in 10 blocks (GROUND_INTERIOR_BLOCKS). A ring containing one of
 * those builds every block at once (begin), as loadAround did.
 */
export const MARGIN_M = OVERHANG_ALLOWANCE_M + BODY_ALLOWANCE_M + ONE_FRAME_RUN_M;
/** Per-pump budget while ring blocks are pending, ms (tuned in the measurement PR). */
export const ARRIVAL_BUDGET_MS = 40;
/** The tunnel waits for the ring at most this long after CONTINUE begins (continueBegan), ms. */
export const ARRIVAL_DEADLINE_MS = 4500;
/**
 * ...and never longer than this after the arrival itself, ms: a missing
 * continueBegan call cannot hold the ring's policy (and the tunnel) forever.
 * Well above an arrival's measured startGame (about 1.5-2 s at a 4x CPU
 * throttle) + ARRIVAL_DEADLINE_MS, so it only acts when the hook is missing.
 */
export const ARRIVAL_SAFETY_CAP_MS = 15000;
/** The DreamWeave edition's default: on (GPU run 3, 2026-12-01). `?arrivalslice=0` is the kill switch. */
export const ARRIVAL_SLICE_DREAMWEAVE_DEFAULT = true;

/** Release-frame split, candidate 4 (`?firstpumpskip=`): the DreamWeave default, on in DreamWeave since the 2026-12-02 world-only GPU run (L4 worst login frame -28%, PR #112). `?firstpumpskip=0` is the kill switch. */
export const FIRST_PUMP_SKIP_DREAMWEAVE_DEFAULT = true;
/**
 * `?firstpumpskip=`: the first pump after an arrival gets a zero budget, so no
 * budgeted ring step runs in the arrival frame. The mandatory step still runs
 * (the sync set is already built, so collision is untouched). It acts only
 * inside an active ring, so `?arrivalslice=0` turns it off too.
 */
export const firstPumpSkipOn: () => boolean = pagePerfSwitch('firstpumpskip', FIRST_PUMP_SKIP_DREAMWEAVE_DEFAULT);

/** Release-frame split, candidate 2 (`?collisionfirst=`): the DreamWeave default, on in DreamWeave since the 2026-12-02 world-only GPU run (L4 worst login frame -28%, PR #112). `?collisionfirst=0` is the kill switch. */
export const COLLISION_FIRST_DREAMWEAVE_DEFAULT = true;
/**
 * `?collisionfirst=` (v1): a held arrival builds its sync set with loadCollisionNow. Every collision
 * key registers at once, exactly as loadNow's; only the stab-cell render meshes and the show step wait
 * for a visual job, which the tunnel hold waits for. Acts only inside an active ring (`?arrivalslice=0`
 * turns it off too), and never for a whole-ring, sealed or listed-outside-the-ring build.
 */
export const collisionFirstOn: () => boolean = pagePerfSwitch('collisionfirst', COLLISION_FIRST_DREAMWEAVE_DEFAULT);

/** Release-frame split, candidate 3 (`?terrainslice=`): the DreamWeave default, on in DreamWeave since the 2026-12-02 world-only GPU run (L4 worst login frame -28%, PR #112). `?terrainslice=0` is the kill switch. */
export const TERRAIN_SLICE_DREAMWEAVE_DEFAULT = true;
/**
 * `?terrainslice=`: a held arrival's terrain visuals (TerrainRenderer meshes, overlays, the pool flush)
 * build in budgeted slices under the tunnel; heights (and so terrain collision) stay synchronous. The
 * hold also waits for them, and the deadline flush finishes them. Acts only with the ring on.
 */
export const terrainSliceOn: () => boolean = pagePerfSwitch('terrainslice', TERRAIN_SLICE_DREAMWEAVE_DEFAULT);
/** Per-pump budget for deferred terrain visuals, ms (est; tuned in measurement). */
export const TERRAIN_SLICE_BUDGET_MS = 24;

/** The deferred terrain visuals the ring waits for (TerrainRenderer through createArrivalRing; tests pass fakes). */
export interface ArrivalTerrain {
  /** Deferred blocks (or their pool flush) remain. */
  pending(): boolean;
  /** Build some, within `budgetMs` (at least one step). */
  pump(budgetMs: number): void;
  /** Build the rest now, then flush. */
  finish(): void;
}

/** The TerrainRenderer surface createArrivalRing adapts. */
export interface DeferredTerrainRenderer {
  readonly pendingVisualCount: number;
  pumpDeferredVisuals(budgetMs: number): void;
  finishDeferredVisuals(): void;
}

/** The release-frame split's per-arrival switches (each asked at every arrival; createArrivalRing passes the page's). */
export interface ArrivalRingOptions {
  /** Candidate 4 (`?firstpumpskip=`): the first pumpPolicy after `begin` has budgetMs 0. */
  firstPumpSkip?: () => boolean;
  /** Candidate 2 (`?collisionfirst=`): a held arrival's sync set builds with the streamer's loadCollisionNow. */
  collisionFirst?: () => boolean;
  /** Candidate 3 (`?terrainslice=`): an arrival's terrain update defers its visuals (terrainUpdateOptions). */
  terrainSlice?: () => boolean;
  /** The deferred terrain the hold waits for (needed for terrainSlice). */
  terrain?: ArrivalTerrain;
}

/** The streamer surface ArrivalRing uses (LandblockObjectStreamer; tests pass fakes). */
export interface ArrivalRingStreamer {
  readonly objectRadius: number;
  /** Blocks are built (hidden beyond objectRadius) within this many blocks. */
  readonly prefetchRadius: number;
  loadAround(cx: number, cy: number): void;
  streamAround(cx: number, cy: number): void;
  loadNow(blockX: number, blockY: number): void;
  /**
   * Collision-first loadNow (`?collisionfirst=`): collision now, render-only work in a scheduler job;
   * the block is not shown until that job ends. Returns whether a job was queued. Absent: never used.
   */
  loadCollisionNow?(blockX: number, blockY: number): boolean;
  isBlockShown(blockX: number, blockY: number): boolean;
}

/** What the debug bag reports about the last arrival (null fields before any arrival). */
export interface ArrivalReadings {
  /** The switch was on for the last arrival. */
  active: boolean;
  /** Ring blocks captured (at most 9). */
  ringCount: number;
  /** Blocks built synchronously at the arrival (the sync set, plus listed blocks outside the ring whose reach covers it). */
  syncCount: number;
  /** Ring blocks still pending. */
  pendingCount: number;
  /** The deadline flush ran. */
  flushFired: boolean;
  /** Blocks the flush built (loadNow calls). */
  flushCount: number;
  /**
   * How long the tunnel hold lasted, ms, counted from the ARRIVAL (null while it holds or with the hold off).
   * The part of it inside CONTINUE is holdMs - continueDelayMs.
   */
  holdMs: number | null;
  /** From the arrival to CONTINUE's start (continueBegan), ms (null until then, or with the hold off). */
  continueDelayMs: number | null;
  /** The first pump after the arrival ran with a zero budget (`?firstpumpskip=`). */
  firstPumpSkipped: boolean;
  /** The sync set was built collision-first (`?collisionfirst=`). */
  collisionFirst: boolean;
  /** Visual jobs the collision-first sync set queued. */
  visualJobs: number;
  /** The arrival's terrain visuals were deferred under the hold (`?terrainslice=`). */
  terrainDeferred: boolean;
  /** Pumps that built deferred terrain for this arrival. */
  terrainSlices: number;
  /** The deadline flush had to finish the terrain. */
  terrainFlushFired: boolean;
}

/** The values of `?arrivalslice=` that turn it off / on (compared lower-cased). */
const SWITCH_OFF = new Set(['0', 'false', 'off', 'no']);
const SWITCH_ON = new Set(['1', 'true', 'on', 'yes']);

export interface ArrivalSliceInputs {
  /** The page URL's query string. */
  search: string;
  /** isDreamWeave(). */
  dreamWeave: boolean;
  /** urlOverridesEnabled(): a dev server or a VITE_ACJS_URL_OVERRIDES=1 build. */
  urlOverrides: boolean;
  /** The DreamWeave edition's default (ARRIVAL_SLICE_DREAMWEAVE_DEFAULT). */
  dreamWeaveDefault?: boolean;
}

/**
 * The switch. `?arrivalslice=0` (or false/off/no) turns it off on every
 * build. `?arrivalslice=1` (or true/on/yes) turns it on only where URL
 * overrides are honoured (either edition). Otherwise: the DreamWeave edition's
 * default, and off in the upstream edition.
 */
export function arrivalSliceOn(i: ArrivalSliceInputs): boolean {
  const raw = new URLSearchParams(i.search).get('arrivalslice');
  const v = raw === null ? null : raw.toLowerCase();
  if (v !== null && SWITCH_OFF.has(v)) return false;
  if (v !== null && SWITCH_ON.has(v) && i.urlOverrides) return true;
  return i.dreamWeave ? (i.dreamWeaveDefault ?? ARRIVAL_SLICE_DREAMWEAVE_DEFAULT) : false;
}

/** Distance (m) from (x, z) to block (bx, by)'s rectangle; 0 inside it. */
export function distanceToBlock(bx: number, by: number, x: number, z: number): number {
  const x0 = bx * BLOCK_M, z0 = by * BLOCK_M;
  const ex = x < x0 ? x0 - x : x > x0 + BLOCK_M ? x - (x0 + BLOCK_M) : 0;
  const ez = z < z0 ? z0 - z : z > z0 + BLOCK_M ? z - (z0 + BLOCK_M) : 0;
  return Math.sqrt(ex * ex + ez * ez);
}

/**
 * Distance (m) from (x, z) to block (bx, by)'s square grown by `reach` on every side; 0 inside it. A listed
 * block's ground-level interior collision (GROUND_INTERIOR_BLOCKS) lies within that grown square.
 */
export function distanceToReach(bx: number, by: number, reach: number, x: number, z: number): number {
  const x0 = bx * BLOCK_M - reach, z0 = by * BLOCK_M - reach, x1 = (bx + 1) * BLOCK_M + reach, z1 = (by + 1) * BLOCK_M + reach;
  const ex = x < x0 ? x0 - x : x > x1 ? x - x1 : 0;
  const ez = z < z0 ? z0 - z : z > z1 ? z - z1 : 0;
  return Math.sqrt(ex * ex + ez * ez);
}

/**
 * The listed blocks (GROUND_INTERIOR_BLOCKS) within the streamer's prefetch window around (bx, by) whose
 * reach comes within MARGIN_M of (x, z). Farther ones are not built by the streamer at all (with or without
 * the ring), so they are out of this rule's scope.
 */
export function listedBlocksReaching(bx: number, by: number, window: number, x: number, z: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const [key, reach] of GROUND_INTERIOR_BLOCKS) {
    const lx = (key >> 8) & 0xff, ly = key & 0xff;
    if (Math.abs(lx - bx) > window || Math.abs(ly - by) > window) continue;
    if (distanceToReach(lx, ly, reach, x, z) < MARGIN_M) out.push([lx, ly]);
  }
  return out;
}

function keyOf(bx: number, by: number): number {
  return ((bx & 0xff) << 8) | (by & 0xff);
}

export class ArrivalRing {
  /** blockKey -> [bx, by]: ring blocks not shown yet. Only shrinks; `begin` replaces it. */
  private readonly pending = new Map<number, [number, number]>();
  private ring = new Set<number>();
  private holding = false;
  private deadline: number | null = null;
  private beganAt = 0;
  private readings: ArrivalReadings = {
    active: false, ringCount: 0, syncCount: 0, pendingCount: 0, flushFired: false, flushCount: 0, holdMs: null, continueDelayMs: null,
    firstPumpSkipped: false, collisionFirst: false, visualJobs: 0, terrainDeferred: false, terrainSlices: 0, terrainFlushFired: false,
  };
  /** When CONTINUE began for this arrival (null until continueBegan). */
  private continueAt: number | null = null;
  /** The next pumpPolicy is this arrival's first: budget 0 (`?firstpumpskip=`). */
  private firstPumpPending = false;

  /**
   * `enabled` is asked at each arrival; createArrivalRing's caches its answer for the page's lifetime (the edition is set after boot).
   * `options`: the release-frame split's switches; absent ones are off.
   */
  constructor(
    private readonly streamer: ArrivalRingStreamer,
    private readonly enabled: () => boolean,
    private readonly options: ArrivalRingOptions = {},
  ) {}

  /**
   * The arrival hook main.ts calls where it called loadAround. `sealed`: a
   * sealed-interior arrival (no loadAround upstream): switch off, nothing
   * happens; switch on, the same ring with the hold and the deadline off.
   */
  arrive(bx: number, by: number, worldX: number, worldZ: number, now: number, sealed = false): void {
    if (!this.enabled()) {
      this.end();
      this.readings = { ...this.readings, active: false };
      if (!sealed) this.streamer.loadAround(bx, by);
      return;
    }
    this.begin(bx, by, worldX, worldZ, now, !sealed);
  }

  /**
   * The options main.ts passes to the arrival sites' terrainRenderer.update (before `arrive`):
   * defer the visuals when the ring and `?terrainslice=` are on. The ring finishes them at once
   * when the arrival turns out not to hold (whole ring).
   */
  terrainUpdateOptions(): { deferVisuals: true } | undefined {
    return this.options.terrain && this.enabled() && (this.options.terrainSlice?.() ?? false) ? { deferVisuals: true } : undefined;
  }

  /** The game loop's per-frame step for deferred terrain (after the object pump). */
  pumpTerrain(): void {
    const t = this.options.terrain;
    if (!t || !this.terrainPendingSafe()) return;
    try {
      t.pump(TERRAIN_SLICE_BUDGET_MS);
    } catch (err) {
      console.warn('[AC] arrival ring: terrain slice failed', err);
    }
    this.readings.terrainSlices++;
  }

  /** Steps 1-4 of an arrival (switch on). `hold` false: no tunnel hold, no deadline. */
  begin(bx: number, by: number, worldX: number, worldZ: number, now: number, hold = true): void {
    const s = this.streamer;
    // The previous arrival's hold and deadline never outlive this one, even if a step below throws.
    this.end();
    const r = s.objectRadius;
    for (let dx = -r; dx <= r; dx++) {
      for (let dy = -r; dy <= r; dy++) {
        const x = bx + dx, y = by + dy;
        if (x < 0 || x > 0xff || y < 0 || y > 0xff) continue;
        this.pending.set(keyOf(x, y), [x, y]);
      }
    }
    this.ring = new Set(this.pending.keys());
    s.streamAround(bx, by);
    // Safety fallback: a ring holding a block whose interior collision reaches past it at ground level
    // (GROUND_INTERIOR_BLOCKS) builds every block now, as loadAround did; nothing is left pending, no hold.
    const wholeRing = [...this.ring].some(k => GROUND_INTERIOR_BLOCKS.has(k));
    // Collision-first (v1) only under a hold that waits for the visual jobs; whole-ring and sealed arrivals keep loadNow.
    const collisionFirst = hold && !wholeRing && s.loadCollisionNow !== undefined && (this.options.collisionFirst?.() ?? false);
    let syncCount = 0;
    let visualJobs = 0;
    for (const [x, y] of this.pending.values()) {
      if (wholeRing || (x === bx && y === by) || distanceToBlock(x, y, worldX, worldZ) < MARGIN_M) {
        if (collisionFirst) {
          if (this.safeLoadCollisionNow(x, y)) visualJobs++;
        } else {
          this.safeLoadNow(x, y);
        }
        syncCount++;
      }
    }
    if (wholeRing) {
      this.pending.clear();
      hold = false;
    }
    // A listed block outside the ring whose interior reach covers the arrival is built now too (the base
    // built it within a few frames; the ring's eligibility filter would hold it until the hold ends).
    for (const [x, y] of listedBlocksReaching(bx, by, s.prefetchRadius, worldX, worldZ)) {
      if (this.ring.has(keyOf(x, y))) continue;
      this.safeLoadNow(x, y);
      syncCount++;
    }
    this.holding = hold;
    this.deadline = hold ? now + ARRIVAL_SAFETY_CAP_MS : null;
    this.beganAt = now;
    this.firstPumpPending = this.options.firstPumpSkip?.() ?? false;
    // Deferred terrain exists only while the ring holds: an arrival without a hold finishes it now.
    const terrainDeferred = hold && this.terrainPendingSafe();
    if (!hold) this.finishTerrain();
    this.readings = {
      active: true, ringCount: this.ring.size, syncCount, pendingCount: this.pending.size,
      flushFired: false, flushCount: 0, holdMs: null, continueDelayMs: null, firstPumpSkipped: false,
      collisionFirst, visualJobs, terrainDeferred, terrainSlices: 0, terrainFlushFired: false,
    };
    this.prune(now);
  }

  /**
   * The scheduler policy for this frame, or undefined (the scheduler's own
   * rule) when no ring block is pending. Ring blocks the player has moved
   * out of the object ring of can no longer be shown and leave the set.
   * With `?firstpumpskip=` the first call after `begin` returns the same
   * policy with budgetMs 0 (the mandatory step still runs), once.
   */
  pumpPolicy(playerX: number, playerZ: number): LoadPolicy | undefined {
    const skip = this.firstPumpPending;
    this.firstPumpPending = false;
    if (this.pending.size === 0) return undefined;
    const pbx = Math.floor(playerX / BLOCK_M), pby = Math.floor(playerZ / BLOCK_M);
    const r = this.streamer.objectRadius;
    for (const [key, [x, y]] of this.pending) {
      if (Math.abs(x - pbx) > r || Math.abs(y - pby) > r) this.pending.delete(key);
    }
    this.readings.pendingCount = this.pending.size;
    if (this.pending.size === 0) return undefined;
    if (skip) this.readings.firstPumpSkipped = true;
    const ring = this.ring;
    return {
      mandatory: (x, y) => {
        if (distanceToBlock(x, y, playerX, playerZ) < MARGIN_M) return true;
        const reach = GROUND_INTERIOR_BLOCKS.get(keyOf(x, y));
        return reach !== undefined && distanceToReach(x, y, reach, playerX, playerZ) < MARGIN_M;
      },
      eligible: (x, y) => ring.has(keyOf(x, y)),
      budgetMs: skip ? 0 : ARRIVAL_BUDGET_MS,
    };
  }

  /**
   * The arrival site's endPortalSpace (CONTINUE begins): the deadline becomes
   * `now` + ARRIVAL_DEADLINE_MS, never later than the safety cap. Only the
   * first call per arrival counts; with no hold (switch off, sealed interior,
   * ring already shown) it does nothing.
   */
  continueBegan(now: number): void {
    if (!this.holding || this.continueAt !== null) return;
    this.continueAt = now;
    this.readings.continueDelayMs = now - this.beganAt;
    this.deadline = Math.min(this.deadline ?? Infinity, now + ARRIVAL_DEADLINE_MS);
  }

  /**
   * main.ts's EndTeleportAnimation at both arrival sites: arm the deadline
   * (continueBegan) and THEN end the portal space, so the tunnel's first
   * CONTINUE tick already sees it. `endPortalSpace` runs exactly once, also
   * with the switch off or no hold.
   */
  endArrival(now: number, endPortalSpace: () => void): void {
    this.continueBegan(now);
    endPortalSpace();
  }

  /** The portal tunnel's hold (GameUI portalTunnelHold): true while ring blocks are pending, never past the deadline. */
  holdTunnel(now: number): boolean {
    if (!this.holding) return false;
    this.prune(now);
    if (!this.holding) return false;
    if (this.deadline !== null && now >= this.deadline) {
      this.flush(now);
      return false;
    }
    return true;
  }

  /** The game loop's pass: the same deadline, so a hidden tab or a missed tunnel tick cannot skip it. */
  tick(now: number): void {
    this.prune(now);
    if (this.holding && this.deadline !== null && now >= this.deadline) this.flush(now);
  }

  /** Debug-only: the last arrival's captured ring (block keys), or null when it was not a ring arrival (switch off, or none yet). */
  get debugRingKeys(): ReadonlySet<number> | null {
    return this.readings.active ? this.ring : null;
  }

  /** Debug-only: what the last arrival did. */
  get debugReadings(): Readonly<ArrivalReadings> {
    return { ...this.readings, pendingCount: this.pending.size };
  }

  /** Drop shown blocks; an empty set ends the hold. */
  private prune(now: number): void {
    for (const [key, [x, y]] of this.pending) {
      if (this.streamer.isBlockShown(x, y)) this.pending.delete(key);
    }
    this.readings.pendingCount = this.pending.size;
    if (this.pending.size === 0 && this.holding && !this.terrainPendingSafe()) this.endHold(now);
  }

  /** The deadline: build every remaining ring block once, end the hold and the policy. */
  private flush(now: number): void {
    const left = [...this.pending.values()];
    this.pending.clear();
    this.readings.flushFired = true;
    try {
      for (const [x, y] of left) {
        this.safeLoadNow(x, y);
        this.readings.flushCount++;
      }
      if (this.terrainPendingSafe()) {
        this.readings.terrainFlushFired = true;
        this.finishTerrain();
      }
    } finally {
      // Reached from GameUI.teleportTick: a throw here must never keep the player in portal space.
      this.readings.pendingCount = 0;
      this.endHold(now);
    }
  }

  /** loadNow that never throws: a block that fails to build is reported and the arrival carries on. */
  private safeLoadNow(x: number, y: number): void {
    try {
      this.streamer.loadNow(x, y);
    } catch (err) {
      console.warn(`[AC] arrival ring: landblock ${x},${y} failed to build`, err);
    }
  }

  /** Deferred terrain remains (false without a terrain dependency, or when asking throws). */
  private terrainPendingSafe(): boolean {
    try {
      return this.options.terrain?.pending() ?? false;
    } catch (err) {
      console.warn('[AC] arrival ring: terrain state unreadable', err);
      return false;
    }
  }

  /** Finish deferred terrain now; a throw is reported (the hold still ends). */
  private finishTerrain(): void {
    try {
      this.options.terrain?.finish();
    } catch (err) {
      console.warn('[AC] arrival ring: terrain finish failed', err);
    }
  }

  /** loadCollisionNow that never throws (a throw counts as no visual job; the hold's flush loadNow covers the block). */
  private safeLoadCollisionNow(x: number, y: number): boolean {
    try {
      return this.streamer.loadCollisionNow!(x, y);
    } catch (err) {
      console.warn(`[AC] arrival ring: landblock ${x},${y} failed to build`, err);
      return false;
    }
  }

  private endHold(now: number): void {
    if (this.holding) this.readings.holdMs = now - this.beganAt;
    this.holding = false;
    this.deadline = null;
  }

  private end(): void {
    this.pending.clear();
    this.holding = false;
    this.deadline = null;
    this.continueAt = null;
    this.firstPumpPending = false;
  }
}

/**
 * main.ts's one constructor call: the real switch (URL, edition, URL-override gate), read once and kept,
 * the release-frame split's page switches, and the TerrainRenderer for `?terrainslice=`.
 */
export function createArrivalRing(streamer: ArrivalRingStreamer, terrain?: DeferredTerrainRenderer): ArrivalRing {
  let on: boolean | null = null;
  return new ArrivalRing(streamer, () => {
    on ??= arrivalSliceOn({
      search: typeof location !== 'undefined' ? location.search : '',
      dreamWeave: isDreamWeave(),
      urlOverrides: urlOverridesEnabled(),
    });
    return on;
  }, {
    firstPumpSkip: firstPumpSkipOn,
    collisionFirst: collisionFirstOn,
    terrainSlice: terrainSliceOn,
    ...(terrain ? { terrain: arrivalTerrainFrom(terrain) } : {}),
  });
}

/** The ring's view of a TerrainRenderer's deferred visuals (createArrivalRing's adapter). */
export function arrivalTerrainFrom(t: DeferredTerrainRenderer): ArrivalTerrain {
  return {
    pending: () => t.pendingVisualCount > 0,
    pump: (ms: number) => t.pumpDeferredVisuals(ms),
    finish: () => t.finishDeferredVisuals(),
  };
}
