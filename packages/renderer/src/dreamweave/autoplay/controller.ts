/**
 * DreamWeave fork, auto-play: the Auto Fight switch over the routine engine (design "Auto Fight", "Taking over",
 * "Failures").
 *
 * Turning it on: refused (one line, nothing started) while the server has not said where the character is or says it
 * is inside a Thread; otherwise the headless agent runtime is started, the loadout gathered (examining what is carried
 * can take seconds), and the in-memory auto profile run with the engage filter as the engine's targetFilter. Anything
 * that turns it off during the gather (the player, a takeover, a portal, a Thread) wins: the routine is never started.
 *
 * Patrol (design "Patrol"): turning it on turns Fight on and runs the same profile with the plan's route (patrolRing.ts
 * outdoors) and its hold anchor, so fights stay within the patrol radius; after a fight the route walks on from its
 * nearest point (RoutineEngine.resumeNearestAfterFight). Turning Patrol off keeps Fight on: the run restarts without the
 * route. Turning Fight off turns Patrol off. A change while a run is going restarts it (the engine's module switches and
 * settings are fixed at start), quietly.
 *
 * Turning off: both toggles off, the routine stopped, the filter cleared, and one `[Auto]` line for every reason but the
 * player's own switch and a logout. A portal's line waits for the arrival's zone (PORTAL_LINE_WAIT_MS): a portal into a
 * Thread says the Thread line, not the portal line. Every portal also tells the zone feed its answer is stale
 * (deps.teleported), so a turn-on before the arrival's update is refused as unknown, never let through as outside.
 * The engine's own stops (death, a fault, a logout) arrive through its lifecycle listener, which this chains, never
 * replaces. Of the engine's reports only the allowlisted ones (copy.ts
 * ENGINE_REPORT_COPY) are said, each as its AUTO_COPY line once per run; they are held until the next tick, so nothing
 * the engine reports on its way to stopping goes out beside this controller's own line.
 */
import { generateLoadout, type Loadout, type LoadoutInput } from '../../agent/macro/defaultLoadout.js';
import type { RoutineEngine } from '../../agent/RoutineEngine.js';
import type { Route } from '@ac/shared';
import { parseMapCoords } from '../../agent/AgentApi.js';
import type { MovementEventSource } from '../../scene/CameraController.js';
import type { RoutineLifecycleEvent, RoutineStopReason } from '../../telemetry/AutomationReporter.js';
import { AUTO_COPY, engineReportCopy, type AutoCopyKey } from './copy.js';
import { buildAutoProfile } from './profile.js';
import { isPlayerTakeover } from './takeover.js';
import type { ThreadZoneState } from './threadZone.js';

export type AutoStopReason = 'player' | 'takeover' | 'thread' | 'teleport' | 'died' | 'logout' | 'fault' | 'no-weapon';

export interface AutoPlayDeps {
  /** Task 2's startAutoPlayRuntime: builds the headless agent runtime once. */
  startRuntime(): void;
  /** The runtime's routine engine; null until the runtime exists. */
  routine(): RoutineEngine | null;
  /** What the character carries, examined (gatherLoadout). */
  loadout(): Promise<LoadoutInput>;
  threadState(): ThreadZoneState;
  /** The engage rule (engage.ts createEngageFilter), installed as the engine's targetFilter while running. */
  engage: (o: { guid: number; dist: number }) => boolean;
  /** One System chat line, already prefixed (copy.ts). */
  say(line: string): void;
  /** The largest engage range the loadout can produce (engage.ts loadoutEngageMaxM); unset: melee's. */
  maxEngageM?(input: LoadoutInput, loadout: Loadout): number;
  /**
   * Patrol's route and hold anchor from where the character stands now (main.ts: the ring outdoors, patrolRing.ts
   * outdoorPatrolPlan; the dungeon tour, dungeonTour.ts, with no hold), or why there is none (said as given). Unset: no Patrol.
   */
  patrolPlan?(): Promise<PatrolPlan | { refused: string }>;
  /** A millisecond clock for the waypoint poll (Patrol's markers) and the portal line's wait; unset: performance.now. */
  now?(): number;
  /**
   * Every portal's rising edge, whether or not auto-play is on (main.ts: ThreadZoneFeed.invalidate). The zone said before
   * the portal is stale until the server's update for the arrival comes, which can be held while a cold Thread loads.
   */
  teleported?(): void;
}

/** A Patrol route point for the ground markers: agent global metres (x east, z north); y is the height in metres, NaN when the ground's is wanted. */
export interface RoutePoint { x: number; y: number; z: number }

/** How often the engine's route position is read for the markers. */
export const ROUTE_POLL_MS = 250;

/**
 * How long a portal stop's line waits for the server's zone update for the arrival (design "Failures": one line saying
 * why). Inside a Thread by then: the Thread line is said instead; outside: the portal line. ACE sends the update when the
 * teleport completes, which a cold Thread landblock can hold up to 30 s (MaxPreMaterializeWait), so the wait covers
 * that; past it (no update came) the portal line is said.
 */
export const PORTAL_LINE_WAIT_MS = 35_000;

/** `noDrops`: every leg walked with no drop and no leap (RoutineEngine.routeNoDrops; the dungeon tour's). */
export interface PatrolPlan { route: Route; hold: { x: number; y: number; meters: number } | null; noDrops?: boolean }

/** The line each stop says; none for the player's own switch or a logout. */
const STOP_LINE: Record<AutoStopReason, string | null> = {
  player: null, logout: null, takeover: AUTO_COPY.takeover, thread: AUTO_COPY.thread, teleport: AUTO_COPY.teleport,
  died: AUTO_COPY.died, fault: AUTO_COPY.fault, 'no-weapon': AUTO_COPY.noWeapon,
};

/** The engine's own stop reasons this controller follows; any other one it did not cause turns auto-play off quietly. */
const ENGINE_STOP: Partial<Record<RoutineStopReason, AutoStopReason>> = { died: 'died', logout: 'logout', fault: 'fault', rule: 'fault' };

export class AutoPlayController {
  private fight = false;
  private patrol = false;
  /** Bumped by every stop: a gather begun under an older generation never starts the routine. */
  private gen = 0;
  /** The routine is running a profile this controller started. */
  private running = false;
  /** This controller is stopping the routine itself (its lifecycle stop is ours). */
  private stopping = false;
  private wired: RoutineEngine | null = null;
  private wasTeleporting = false;
  private reported = new Set<AutoCopyKey>();
  /** A portal stop's line, held until the arrival's zone is known (PORTAL_LINE_WAIT_MS): when it was stopped; null: none held. */
  private portalLineSince: number | null = null;
  private pendingReports: AutoCopyKey[] = [];

  onChange: ((s: { fight: boolean; patrol: boolean }) => void) | null = null;
  /**
   * Patrol's ground markers (PatrolMarkerOverlay): the route's points and the next one to walk to, fired when a run with
   * a route starts and at each waypoint change (polled from the engine's status().nav.point every ROUTE_POLL_MS in
   * tick), and with `[]` when the route is gone (any stop, or Patrol off).
   */
  onRouteProgress: ((points: ReadonlyArray<RoutePoint>, next: number) => void) | null = null;
  private routePoints: RoutePoint[] = [];
  private routeNext = -1;
  private routePolledAt = -Infinity;

  constructor(private readonly deps: AutoPlayDeps) {}

  get state(): { fight: boolean; patrol: boolean } { return { fight: this.fight, patrol: this.patrol }; }

  async setFight(on: boolean): Promise<void> {
    if (!on) { this.stop('player'); return; }
    if (this.fight) return;
    this.flushPortalLine();
    if (!this.zoneAllows()) return;
    const gen = ++this.gen;
    this.setState(true, this.patrol);
    await this.launch(gen, null);
  }

  /** Patrol on: Fight on too, the run (re)started with the plan's route and hold. Off: Fight stays on, without the route. */
  async setPatrol(on: boolean): Promise<void> {
    if (!on) {
      if (!this.patrol) return;
      const gen = ++this.gen;
      this.setState(true, false);
      await this.launch(gen, null);
      return;
    }
    if (this.patrol) return;
    const planFor = this.deps.patrolPlan;
    if (!planFor) return;
    this.flushPortalLine();
    if (!this.zoneAllows()) return;
    const gen = ++this.gen;
    const wasFight = this.fight;
    this.setState(true, true);
    let plan: PatrolPlan | { refused: string };
    try {
      plan = await planFor.call(this.deps);
    } catch {
      if (gen === this.gen) this.stop('fault');
      return;
    }
    if (gen !== this.gen || !this.patrol) return;
    if ('refused' in plan) {
      // Nothing changes but Patrol: Fight that was on stays on (its gather, if this bumped it, is begun again).
      if (wasFight) {
        this.setState(true, false);
        this.deps.say(plan.refused);
        if (!this.running) await this.launch(gen, null);
      } else {
        this.stop('player');
        this.deps.say(plan.refused);
      }
      return;
    }
    await this.launch(gen, plan);
  }

  /** The Thread zone lets a toggle turn on; otherwise its one refusal line. */
  private zoneAllows(): boolean {
    const zone = this.deps.threadState();
    if (zone === 'outside') return true;
    this.deps.say(zone === 'inside' ? AUTO_COPY.thread : AUTO_COPY.zoneUnknown);
    return false;
  }

  /**
   * Gathers the loadout and starts the auto profile (with `plan`'s route and hold, for Patrol), replacing a run this
   * controller has going. Anything that turned it off, or a newer start, during the gather wins.
   */
  private async launch(gen: number, plan: PatrolPlan | null): Promise<void> {
    let input: LoadoutInput;
    try {
      this.deps.startRuntime();
      input = await this.deps.loadout();
    } catch {
      if (gen === this.gen) this.stop('fault');
      return;
    }
    // Turned off (or turned off and on again) while the loadout was gathered: that stop or that newer start wins.
    if (gen !== this.gen || !this.fight) return;
    const zoneNow = this.deps.threadState();
    if (zoneNow !== 'outside') {
      if (zoneNow === 'inside') this.stop('thread');
      else { this.stop('player'); this.deps.say(AUTO_COPY.zoneUnknown); }
      return;
    }
    const loadout = generateLoadout(input);
    if (!loadout.items.length) { this.stop('no-weapon'); return; }
    const routine = this.deps.routine();
    if (!routine) { this.stop('fault'); return; }
    let maxEngageM: number | undefined;
    try { maxEngageM = this.deps.maxEngageM?.(input, loadout); } catch { maxEngageM = undefined; }
    // A run of ours already going (Fight, or Patrol before this change) is replaced, quietly: the switch stays on.
    this.halt(routine);
    this.wire(routine);
    this.reported.clear();
    this.pendingReports = [];
    routine.targetFilter = this.deps.engage;
    routine.resumeNearestAfterFight = !!plan;
    // Dungeon tour legs only (a route with heights): outdoors a drop is recoverable, and jumps get over fences and steps.
    routine.routeNoDrops = !!plan?.noDrops;
    const r = routine.start(buildAutoProfile(loadout, plan?.route, maxEngageM === undefined ? {} : { maxEngageM }), 'player');
    if (!r.ok) { routine.targetFilter = null; routine.resumeNearestAfterFight = false; routine.routeNoDrops = false; this.stop('fault'); return; }
    // After start (which releases any hold): the patrol radius round the anchor.
    routine.setHold(plan?.hold ?? null);
    this.running = true;
    this.startRouteProgress(plan?.route ?? null, routine);
  }

  /** The route's points to the markers and the engine's current point; none (and `[]` said) without a route. */
  private startRouteProgress(route: Route | null, routine: RoutineEngine): void {
    this.routePoints = [];
    this.routeNext = -1;
    if (route) {
      // A route's own heights (map units: metres / 240, the dungeon tour's) are the markers' heights; none: the ground's.
      const zs = route.z?.length === route.points.length ? route.z : null;
      route.points.forEach((pt, i) => {
        const g = parseMapCoords(pt);
        const h = zs?.[i];
        if (g) this.routePoints.push({ x: g.x, y: typeof h === 'number' && Number.isFinite(h) ? h * 240 : Number.NaN, z: g.y });
      });
    }
    if (!this.routePoints.length) { this.clearRoute(); return; }
    this.routePolledAt = (this.deps.now ?? (() => performance.now()))();
    this.routeNext = this.routePointNow(routine);
    this.emitRoute(this.routePoints, Math.max(0, this.routeNext));
  }

  private routePointNow(routine: RoutineEngine): number {
    try { return routine.status().nav?.point ?? -1; } catch { return -1; }
  }

  private emitRoute(points: ReadonlyArray<RoutePoint>, next: number): void {
    try { this.onRouteProgress?.(points, next); } catch { /* a listener never breaks the switch */ }
  }

  /** At most every ROUTE_POLL_MS: a changed engine waypoint is said to the markers. */
  private pollRoute(): void {
    if (!this.routePoints.length || !this.running) return;
    const now = (this.deps.now ?? (() => performance.now()))();
    if (now - this.routePolledAt < ROUTE_POLL_MS) return;
    this.routePolledAt = now;
    const routine = this.deps.routine();
    if (!routine) return;
    const point = this.routePointNow(routine);
    if (point < 0 || point === this.routeNext) return;
    this.routeNext = point;
    this.emitRoute(this.routePoints, point);
  }

  private clearRoute(): void {
    const had = this.routePoints.length > 0;
    this.routePoints = [];
    this.routeNext = -1;
    if (had) this.emitRoute([], 0);
  }

  /** Stops a run this controller started without turning anything off (its lifecycle stop is ours). */
  private halt(routine: RoutineEngine): void {
    if (!this.running) return;
    this.running = false;
    this.clearRoute();
    this.stopping = true;
    try { routine.stop('auto-play: restarting', 'player'); } catch { /* stopping never throws into the caller */ } finally { this.stopping = false; }
    // The stop cancelled the attack order (stopMoving): the next run orders it again, not waiting out the old one.
    try { routine.forgetMacroAttack(); } catch { /* never throws into the caller */ }
  }

  /** Both toggles off and the routine stopped; one chat line for every reason but 'player' and 'logout'. */
  stop(reason: AutoStopReason): void {
    if (!this.fight && !this.patrol && !this.running) return;
    this.gen++;
    const routine = this.deps.routine();
    if (this.running && routine) {
      this.stopping = true;
      try { routine.stop(`auto-play off (${reason})`, 'player'); } catch { /* stopping never throws into the caller */ } finally { this.stopping = false; }
      try { routine.forgetMacroAttack(); } catch { /* never throws into the caller */ }
    }
    this.running = false;
    this.clearRoute();
    if (routine) {
      routine.targetFilter = null;
      routine.resumeNearestAfterFight = false;
      routine.routeNoDrops = false;
      try { routine.setHold(null); } catch { /* releasing never throws into the caller */ }
    }
    this.pendingReports = [];
    this.setState(false, false);
    // A portal's line waits for the arrival's zone (onThreadState, tick): entering a Thread says the Thread line instead.
    if (reason === 'teleport') { this.portalLineSince = this.clock(); return; }
    const line = STOP_LINE[reason];
    if (line) this.deps.say(line);
  }

  /** The session ended (main.ts teardownWorldState): a held portal line is dropped (a logout says nothing). */
  sessionEnded(): void {
    this.portalLineSince = null;
  }

  /** A held portal line is said now (a new turn-on, so its own refusal line does not come before it). */
  private flushPortalLine(): void {
    if (this.portalLineSince === null) return;
    this.portalLineSince = null;
    this.deps.say(AUTO_COPY.teleport);
  }

  private clock(): number { return (this.deps.now ?? (() => performance.now()))(); }

  /** The server's Thread zone; inside while on turns everything off. */
  onThreadState(s: ThreadZoneState): void {
    if (this.portalLineSince !== null && s !== 'unknown') {
      // The arrival's zone: the one line for a portal stop says where it led.
      this.portalLineSince = null;
      this.deps.say(s === 'inside' ? AUTO_COPY.thread : AUTO_COPY.teleport);
    }
    if (s === 'inside' && (this.fight || this.patrol)) this.stop('thread');
  }

  /** Every movement event's source (CameraController.recentMovementEventSources' newest). */
  onMovementSource(source: MovementEventSource): void {
    if ((this.fight || this.patrol) && isPlayerTakeover(source)) this.stop('takeover');
  }

  /** Once a frame: a portal's rising edge turns everything off; the engine's held reports are said. */
  tick(frame: { teleporting: boolean }): void {
    const rising = frame.teleporting && !this.wasTeleporting;
    this.wasTeleporting = frame.teleporting;
    this.pollRoute();
    if (rising) { try { this.deps.teleported?.(); } catch { /* a listener never breaks the switch */ } }
    if (rising && (this.fight || this.patrol)) this.stop('teleport');
    if (this.portalLineSince !== null && this.clock() - this.portalLineSince >= PORTAL_LINE_WAIT_MS) this.flushPortalLine();
    if (this.pendingReports.length) {
      const lines = this.pendingReports;
      this.pendingReports = [];
      for (const key of lines) this.deps.say(AUTO_COPY[key]);
    }
  }

  private setState(fight: boolean, patrol: boolean): void {
    if (fight === this.fight && patrol === this.patrol) return;
    this.fight = fight;
    this.patrol = patrol;
    try { this.onChange?.(this.state); } catch { /* a listener never breaks the switch */ }
  }

  /** Chains the engine's lifecycle and report listeners once per engine. */
  private wire(routine: RoutineEngine): void {
    if (this.wired === routine) return;
    this.wired = routine;
    const lifecycle = routine.onLifecycle;
    routine.onLifecycle = (e: RoutineLifecycleEvent) => {
      lifecycle?.(e);
      if (e.type !== 'stop' || this.stopping || !this.running || this.wired !== routine) return;
      // The engine stopped on its own: it is already stopping, so it is not stopped again.
      this.running = false;
      this.stop(ENGINE_STOP[e.reason] ?? 'player');
    };
    const report = routine.onReport;
    routine.onReport = (text, category) => {
      report?.(text, category);
      if (!this.running) return;
      // Only the allowlisted reports (copy.ts ENGINE_REPORT_COPY), each said as its own line once a run.
      const key = engineReportCopy(text);
      if (!key || this.reported.has(key)) return;
      this.reported.add(key);
      this.pendingReports.push(key);
    };
  }
}
