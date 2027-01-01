/**
 * The agent's whole walk (AgentApi.walkTo) through a dungeon landblock's real collision, offline: a
 * FakeHost whose body moves by the client's own movement probe (dungeonNav: stepPlayerMovement through
 * the cells' and statics' collision), whose jumps fly by the client's jump physics (jumpPlan.simulateFlight
 * with the same kit), and whose doorway route is the cell DAT's (cellPath.loadCellGraph +
 * findRouteViaOutside), as main.ts wires the live host. Creatures are not in it. Server-placed fixtures
 * (signs, doors, a lifestone: ac1999Fixtures.ts) are when given: they collide as main.ts's agentNav
 * fixtures do (CreatureCollision.addCreatureObstacles), are objects the walk sees, and a door's Use opens it
 * (Ethereal, no collision) unless it is locked ("The door is locked!", as ACE Door.ActOnUse answers).
 *
 * Use with vi.useFakeTimers() (the jump key's charge runs on the host clock); call `walk` inside a test.
 */
import { newQuantum, type QuantumState } from '../../packages/renderer/src/player/RetailQuantum.js';
import { vi } from 'vitest';
import { AgentApi, compassToYaw, type AgentHost } from '../../packages/renderer/src/agent/AgentApi.ts';
import type { AgentResult } from '../../packages/renderer/src/agent/types.ts';
import { cellIdRange, cellStandPoint, findRouteViaOutside, floorsAt, loadCellGraph, routeBarrier, routeCutOff } from '../../packages/renderer/src/agent/cellPath.ts';
import { simulateFlight } from '../../packages/renderer/src/agent/jumpPlan.ts';
import type { DatDatabase } from '../../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../../packages/dat-parser/src/file-types/RegionDesc.js';
import { GfxObj } from '../../packages/dat-parser/src/file-types/GfxObj.js';
import { SetupModel } from '../../packages/dat-parser/src/file-types/SetupModel.js';
import { addCreatureObstacles } from '../../packages/renderer/src/world/CreatureCollision.ts';
import type { CollisionKey } from '../../packages/renderer/src/world/DungeonCollision.ts';
import { resolveObjectPhysics } from '../../packages/renderer/src/world/ObjectCollision.ts';
import { FakeHost } from './agentFake.ts';
import type { Ac1999Fixture } from './ac1999Fixtures.ts';
import type { DungeonNav } from './dungeonNav.js';

export interface DungeonWalkTarget { cell: number; x: number; y: number; z: number; name: string; itemType?: number }

/**
 * The route search spends a budget of real ms a frame (PathSearch.step), so on a loaded machine it takes more frames of
 * the game's clock: one walk took 45 s alone and 54 s with six runs at once, and failed its time limit in a gate
 * (2026-12-29). While a walk runs, each look at performance.now costs the same instead. Returns the undo; a test's own
 * mock is left alone.
 */
function steadyClock(): () => void {
  if (vi.isMockFunction(performance.now)) return () => {};
  let looks = performance.now() / 0.05;
  const spy = vi.spyOn(performance, 'now').mockImplementation(() => (looks += 1) * 0.05);
  return () => spy.mockRestore();
}

/** The frames between two ticks at 60 a second, as main.ts's frameStep: a walk standing to plan plans on. */
function frames(api: AgentApi, tickMs: number): void {
  for (let i = 1; i < Math.round(tickMs * 0.06); i++) api.planOn(1000 / 60);
}

/**
 * The body moves by its animation sequence (player/LocalSequenceStep): one run-cycle frame's root offset, 4 m/s over 30
 * frames a second, at a time, and the run rate plays them faster. At 60 Hz a 4 m/s run is 0, 0.133, 0, 0.133 m a frame.
 */
const ANIM_FRAME_M = 4 / 30;

export class DungeonHost extends FakeHost {
  /** Every trace line of the walk ([AC:Agent] …), for a failing test's message. */
  readonly traces: string[] = [];
  private flight: { until: number; to: { x: number; y: number; z: number } } | null = null;
  private chargeT: number | null = null;
  /** The body's sliding normal, kept across frames as main.ts's movementServices.slide and .quantum are. */
  private readonly slide: { slidingNormal: unknown; quantum: QuantumState } = { slidingNormal: null, quantum: newQuantum() };
  private bx: number;
  private by: number;
  private readonly graph: ReturnType<typeof loadCellGraph>;
  /** A town walk's other landblocks' rooms, loaded as it comes to them (main.ts agentCellGraph). */
  private readonly graphOf: (cell: number) => ReturnType<typeof loadCellGraph>;

  private api: AgentApi | null = null;
  /** A locked door says nothing (the 1999 server: only its sound, Door.cpp Activate). */
  silentLocks = false;
  private fx = 0;
  private fy = 0;
  /** A quiet look at a door answers Locked (PropertyBool 3) 300 ms later, as ACE's and GDLE's appraisals do. */
  answerLockLooks(): void {
    this.appraise = (g: number, quiet?: boolean): void => {
      this.appraiseCalls.push({ guid: g, quiet: !!quiet });
      setTimeout(() => {
        this.appraised.push(g);
        this.appraisalDatas.set(g, { int: {}, float: {}, string: {}, bool: { 3: this.locked.has(g) }, did: {}, spells: [], at: this.t } as never);
      }, 300);
    };
  }
  /** Each fixture's collision keys (removed when a door opens), and which doors are locked. */
  private readonly fixtureKeys = new Map<number, CollisionKey[]>();
  readonly locked = new Set<number>();

  /** Each door's collision, to put back when a Use swings it shut again (ACE Door.ActOnUse toggles). */
  private readonly doorShapes = new Map<number, () => CollisionKey[]>();
  /** Creature fixtures (opts.creatures): in the collision only for the body's own step. */
  private readonly creatureShapes: Array<() => CollisionKey[]> = [];

  /**
   * `creatures`: creature fixtures collide too (by their Setup's shapes), as the live client's body meets an NPC
   * standing in the way; the probe the walk plans with still leaves them out (main.ts navProbe). Default off.
   */
  /**
   * `frameMs`: the body's frame lengths, in turn (default an even 60 Hz). The client moves the body once a render frame
   * (BUG.step-up-needs-long-frame: a step up is decided over retail's 1/30 s update whatever they are).
   */
  private readonly frameMs: readonly number[];
  /** How far into its next animation frame the run is, as metres (ANIM_FRAME_M). */
  private owed = 0;
  private frameAt = 0;
  /**
   * `serverMoveTo`: a door's Use works as ACE's does (Player.HandleActionUseItem → CreateMoveToChain): it waits until the
   * body is within the door's UseRadius (2 m, weenie 412) on its storey, and only then does Door.ActOnUse toggle it. A
   * movement key while it waits cancels it (UseDone, the door untouched), as does ACE's 15 s MoveTo timeout. Without it a
   * Use toggles the door at once from anywhere.
   */
  private readonly serverMoveTo: boolean;
  private pendingUse: { guid: number; at: number } | null = null;
  /** Every door Use the server carried out (toggled the door), in order: `guid open|shut`. */
  readonly doorToggles: string[] = [];
  /** Uses ACE cancelled before they reached the door (moved away, timed out, another Use). */
  readonly usesCancelled: number[] = [];

  constructor(private readonly nav: DungeonNav, dats: { portal: DatDatabase; cell: DatDatabase }, landblock: number, opts: { fixtures?: Ac1999Fixture[]; rooms?: boolean; creatures?: boolean; serverMoveTo?: boolean; frameMs?: readonly number[] } = {}) {
    super();
    this.frameMs = opts.frameMs ?? [];
    this.serverMoveTo = !!opts.serverMoveTo;
    this.busy = () => this.pendingUse !== null;
    this.bx = ((landblock >>> 24) & 0xff) * 192;
    this.by = ((landblock >>> 16) & 0xff) * 192;
    // A town landblock's graph knows its terrain, as main.ts's does: which outside doorways the landscape walks up to.
    const graphOpts = nav.surface ? { landHeightTable: new RegionDesc(new DatReader(dats.portal.getFileData(0x13000000)!)).landDefs.landHeightTable } : {};
    this.graph = loadCellGraph(dats.cell, dats.portal, landblock, graphOpts);
    const graphs = new Map([[landblock >>> 16, this.graph]]);
    this.graphOf = (cell) => {
      if (!nav.town) return this.graph;
      let g = graphs.get(cell >>> 16);
      if (!g) graphs.set(cell >>> 16, g = loadCellGraph(dats.cell, dats.portal, (cell & 0xffff0000) >>> 0, graphOpts));
      return g;
    };
    if (opts.rooms) {
      // The rooms as main.ts answers them: a dungeon's cells (sealed), the floors under a point, where to stand in a cell.
      this.cellSealed = () => true;
      this.floorsAt = (_lb, x, y) => floorsAt(this.graph, x, y);
      this.cellPoint = (c) => cellStandPoint(this.graph, c);
      this.cellRange = () => cellIdRange(this.graph);
      // main.ts's answers when no doorway route joins two rooms: the gaps between, and the part of the dungeon you can walk.
      this.routeBarrier = (fc, tc, o) => routeBarrier(this.graph, fc, tc, o);
      this.routeCutOff = (fc, f, tc, t, o) => routeCutOff(this.graph, fc, f, tc, t, o);
    }
    const sources = {
      loadSetupModel: (id: number) => { const d = dats.portal.getFileData(id); return d ? new SetupModel(new DatReader(d)) : null; },
      loadGfxObj: (id: number) => { const d = dats.portal.getFileData(id); return d ? new GfxObj(new DatReader(d)) : null; },
    };
    const ODF_DOOR = 0x1000, ODF_LIFESTONE = 0x4000, ODF_PORTAL = 0x40000, HAS_PHYSICS_BSP = 0x10000, ETHEREAL = 0x4;
    // Fixtures stand in the constructor's landblock, wherever the body has gone by the time a door's shape is put back.
    const fx = this.fx = this.bx, fy = this.fy = this.by;
    for (const f of opts.fixtures ?? []) {
      if ((f.itemType & 0x10) && !opts.creatures) continue; // creatures: the live fixtures leave them out
      const model = resolveObjectPhysics(f.setupId, sources);
      // The server's PhysicsState, with HasPhysicsBSP where the Setup's parts carry a physics BSP (ACE PhysicsObj).
      const physicsState = (f.physicsState | (model?.hasPhysicsBSP ? HAS_PHYSICS_BSP : 0)) >>> 0;
      const flags = f.door ? ODF_DOOR : f.itemType === 0x10000000 ? ODF_LIFESTONE : f.itemType === 0x10000 ? ODF_PORTAL : 0;
      this.add({ guid: f.guid, name: f.name, cell: f.cell, x: f.x, y: f.y, z: f.z, itemType: f.itemType, objectDescFlags: flags, physicsState });
      if (f.locked) this.locked.add(f.guid);
      const shape = (): CollisionKey[] => addCreatureObstacles(nav.col, [{
        guid: f.guid, worldX: fx + f.x, worldY: f.z, worldZ: fy + f.y, collisionRadius: 0,
        setupId: f.setupId, quat: f.quat, scale: 1, physicsState: physicsState & ~ETHEREAL,
      }], () => model);
      if (f.door) this.doorShapes.set(f.guid, shape);
      if (physicsState & ETHEREAL) continue;
      // A creature blocks the body only while it moves (physics, below): the walk's probe leaves creatures out, as live.
      // (One that has left, taken out of `objs` by the test, blocks nothing any more.)
      if (f.itemType & 0x10) { this.creatureShapes.push(() => (this.objs.has(f.guid) ? shape() : [])); continue; }
      this.fixtureKeys.set(f.guid, shape());
    }
  }

  /**
   * Using a shut door opens it (it turns Ethereal and stops colliding) unless it is locked; using an open one swings it
   * shut again (ACE Door.ActOnUse: IsOpen ? Close : Open), from any floor (the server measures no storey), unless
   * `serverMoveTo` makes it wait for the body to come within reach first.
   */
  override use = (g: number): boolean => {
    this.sent.push(`use ${g.toString(16)}`);
    const o = this.objs.get(g);
    if (this.serverMoveTo && o && (o.objectDescFlags & 0x1000)) {
      if (this.pendingUse) this.usesCancelled.push(this.pendingUse.guid);
      this.pendingUse = { guid: g, at: this.t };
      this.serverUseStep();
      return true;
    }
    this.actOnUse(g);
    return true;
  };

  /** ACE's MoveTo for a pending door Use: arrived (within UseRadius, on the door's storey) → ActOnUse; moved → cancelled. */
  private serverUseStep(): void {
    const p = this.pendingUse;
    if (!p) return;
    const o = this.objs.get(p.guid);
    if (!o) { this.pendingUse = null; return; }
    if (this.t - p.at > 15_000) {
      this.usesCancelled.push(p.guid);
      this.pendingUse = null;
      return;
    }
    const reach = Math.hypot(o.x - this.me.x, o.y - this.me.y) - 0.48 <= 2 && this.me.z > o.z - 1.8 && this.me.z < o.z + 2;
    if (!reach) return;
    this.pendingUse = null;
    this.actOnUse(p.guid);
  }

  private actOnUse(g: number): void {
    const o = this.objs.get(g);
    if (o && (o.objectDescFlags & 0x1000)) {
      // ACE Door.ActOnUse opens a locked door used from behind (GetRelativeDir: its heading, `facing`). Judged only past
      // 0.4 m: a body pressed on a recessed leaf (Dryreach's gates) ends 0.07–0.21 m past the origin from the front, and
      // live those answered locked.
      const behind = !!o.facing && (this.bx + this.me.x - this.fx - o.x) * o.facing.x + (this.by + this.me.y - this.fy - o.y) * o.facing.y < -0.4;
      const barred = this.locked.has(g) && !behind;
      if (!barred) this.doorToggles.push(`${g.toString(16)} ${(o.physicsState ?? 0) & 0x4 ? 'shut' : 'open'}`);
      if (barred) { if (!this.silentLocks) this.api?.pushChat('The door is locked!'); }
      else if ((o.physicsState ?? 0) & 0x4) {
        o.physicsState = ((o.physicsState ?? 0) & ~0x4) >>> 0;
        const shape = this.doorShapes.get(g);
        if (shape) this.fixtureKeys.set(g, shape());
      } else {
        for (const k of this.fixtureKeys.get(g) ?? []) this.nav.col.removeKey(k);
        this.fixtureKeys.delete(g);
        o.physicsState = ((o.physicsState ?? 0) | 0x4) >>> 0;
      }
    }
  }

  /** A key from the pack used on a locked door unlocks it (ACE Key.UseWithTarget; the tutorial's LockCode fits). */
  override useWithTarget = (src: number, target: number): boolean => {
    this.sent.push(`usewith ${src.toString(16)} ${target.toString(16)}`);
    const key = this.inv.find((i) => i.guid === src);
    if (key && /\bkey\b/i.test(key.name) && this.locked.has(target)) this.locked.delete(target);
    return true;
  };

  /** A server object goes (deleted, decayed): out of the world and the collision. */
  leave(guid: number): void {
    this.objs.delete(guid);
    for (const k of this.fixtureKeys.get(guid) ?? []) this.nav.col.removeKey(k);
    this.fixtureKeys.delete(guid);
  }

  /** Take the fixtures out of the shared collision again (the DungeonNav outlives this host). */
  dispose(): void {
    for (const keys of this.fixtureKeys.values()) for (const k of keys) this.nav.col.removeKey(k);
    this.fixtureKeys.clear();
  }

  override get navProbe(): AgentHost['navProbe'] {
    return (from, to, stride, through) => {
      // main.ts agentNav(through): those fixtures are left out of the probe's collision.
      const out = [...through ?? []].filter((g) => this.fixtureKeys.has(g));
      for (const g of out) for (const k of this.fixtureKeys.get(g)!) this.nav.col.removeKey(k);
      const got = this.nav.probe(from, to, stride);
      for (const g of out) this.fixtureKeys.set(g, this.doorShapes.get(g)!());
      return got;
    };
  }
  get navProbeSteps(): AgentHost['navProbeSteps'] {
    const { steps } = this.nav.probe;
    return steps && ((from, to, stride) => steps(from, to, stride));
  }
  override get navFloor(): AgentHost['navFloor'] { return (x, y, z) => this.nav.kit.floor(x, y, z); }
  override get navAirStep(): AgentHost['navAirStep'] { return (f, dx, dy) => this.nav.kit.airStep(f, dx, dy); }
  override get navCeiling(): AgentHost['navCeiling'] { return (x, y, a, b) => this.nav.kit.ceiling?.(x, y, a, b) ?? null; }
  /** The live client always gives the planner its frame's own flight. */
  get navFlight(): AgentHost['navFlight'] { return () => this.nav.kit.flight!(); }
  override get jumpLaunch(): AgentHost['jumpLaunch'] { return (p, w) => ({ ...this.nav.kit.launch(p, w), chargeSeconds: this.nav.kit.chargeSeconds }); }
  override route = (fc: number, f: unknown, tc: number, t: { x: number; y: number; z: number }, o?: Parameters<AgentHost['route']>[4]): ReturnType<AgentHost['route']> =>
    findRouteViaOutside(this.graphOf(fc), fc, f as { x: number; y: number; z: number }, tc, t, o);

  /** Space: the charge runs while it is held; its release flies a standing long jump with the keys held then. */
  override key = (code: string, down: boolean): void => {
    // A movement key pressed while ACE walks you to a door's Use: the client's own motion cancels the server's MoveTo.
    if (down && !this.keys.has(code) && this.pendingUse && ['KeyW', 'KeyS', 'KeyZ', 'KeyC', 'Space'].includes(code)) {
      this.usesCancelled.push(this.pendingUse.guid);
      this.pendingUse = null;
    }
    if (code === 'Space') {
      // The charge is timed by the (fake) clock the key timers run on, to the millisecond as the client's is, not by the
      // 100 ms page tick: a 625 ms hold read as 700 ms flew a charge the planner never checked (BUG.planner-live-jump-gap).
      if (down && !this.keys.has('Space') && !this.flight) this.chargeT = Date.now();
      if (!down && this.keys.has('Space') && this.chargeT !== null) {
        const power = Math.min(1, Math.max(0.001, (Date.now() - this.chargeT) / (this.nav.kit.chargeSeconds * 1000)));
        this.chargeT = null;
        const walk = this.keys.has('ShiftLeft');
        const l = this.nav.kit.launch(power, walk);
        const forward = this.keys.has('KeyW') ? l.forward : 0;
        this.launches.push({ power, forward, walk, x: this.me.x, y: this.me.y, z: this.me.z });
        // The NPCs' bodies stop a jump as they stop a step (the live body's flight meets them as walls): a hop planned
        // through the Holtburg scriveners' Apprentice of Creature Magic landed back on its take-off (2026-10-18 10:05Z).
        const bodies = this.creatureShapes.flatMap((sh) => sh());
        let land: ReturnType<typeof simulateFlight>;
        try {
          land = simulateFlight(this.nav.kit, { x: this.bx + this.me.x, y: this.by + this.me.y, z: this.me.z },
            -Math.sin(this.me.yaw) * forward, -Math.cos(this.me.yaw) * forward, l.up);
        } finally {
          for (const k of bodies) this.nav.col.removeKey(k);
        }
        if (land) {
          this.flight = { until: this.t + land.t * 1000, to: { x: land.x - this.bx, y: land.y - this.by, z: land.z } };
          this.landings.push({ ...this.flight.to, vz: land.vz });
        }
      }
    }
    if (down) this.keys.add(code); else this.keys.delete(code);
  };

  /** W held: the body moves along its facing at run (walk with Shift) speed through the real collision. */
  override physics(dtMs: number): void {
    this.serverUseStep();
    if (this.flight) {
      if (this.t >= this.flight.until) { Object.assign(this.me, this.flight.to); this.flight = null; this.updateCell(); }
      return;
    }
    if (this.chargeT !== null) return;
    // Forward (W, run; walk with Shift), back (S) and the sidesteps (Z left, C right) a stall's recovery uses.
    const fx = -Math.sin(this.me.yaw), fy = -Math.cos(this.me.yaw);
    let vx = 0, vy = 0;
    if (this.keys.has('KeyW')) { const s = this.keys.has('ShiftLeft') ? 3.12 : this.nav.runSpeed; vx += fx * s; vy += fy * s; }
    if (this.keys.has('KeyS')) { vx -= fx * 2; vy -= fy * 2; }
    if (this.keys.has('KeyC')) { vx += fy * 2; vy -= fx * 2; }
    if (this.keys.has('KeyZ')) { vx -= fy * 2; vy += fx * 2; }
    // ACE's MoveTo for a pending door Use walks the body straight at the door, sliding along what it meets (the Timaru
    // gate's leaf is 5 m wide: from 2.6 m off its middle the server takes you the last step).
    const to = !vx && !vy && this.pendingUse ? this.objs.get(this.pendingUse.guid) : null;
    if (to) {
      const dx = to.x - this.me.x, dy = to.y - this.me.y, m = Math.hypot(dx, dy);
      if (m > 0.1) { vx = (dx / m) * this.nav.runSpeed; vy = (dy / m) * this.nav.runSpeed; }
    }
    if (!vx && !vy) return;
    // The live frame loop's move (BUG.planner-live-jump-gap): 60 Hz frames (or `frameMs`), the body's one sliding normal kept from
    // frame to frame, the frame's ground. A 100 ms planner probe per tick (a fresh sliding normal, a stop at the first
    // blocked sub-step) left the body against the Scrivener of War Magic where the live body slid past him.
    const bodies = this.creatureShapes.flatMap((s) => s());
    try {
      let p = { x: this.bx + this.me.x, y: this.by + this.me.y, z: this.me.z };
      const speed = Math.hypot(vx, vy);
      const even = dtMs / Math.max(1, Math.round((dtMs / 1000) * 60));
      for (let left = dtMs; left > 1e-6;) {
        const ms = this.frameMs.length ? Math.min(left, this.frameMs[this.frameAt++ % this.frameMs.length]!) : even;
        left -= ms;
        this.owed += speed * ms / 1000;
        const m = Math.floor(this.owed / ANIM_FRAME_M + 1e-9) * ANIM_FRAME_M;
        this.owed = Math.max(0, this.owed - m);
        p = this.nav.stepBody(p, vx / speed * m, vy / speed * m, ms / 1000, this.slide);
      }
      this.me.x = p.x - this.bx; this.me.y = p.y - this.by; this.me.z = p.z;
    } finally {
      for (const k of bodies) this.nav.col.removeKey(k);
    }
    this.updateCell();
  }

  private updateCell(): void {
    const c = this.nav.col.findCellContaining(this.bx + this.me.x, this.by + this.me.y, this.me.z + 0.5, this.me.cell);
    if (c) this.me.cell = c >>> 0;
    else if (this.nav.town) {
      // Out on the landscape: the outdoor cell under the body, in whichever landblock it has walked into.
      const gx = this.bx + this.me.x, gy = this.by + this.me.y;
      const lx = Math.floor(gx / 192), ly = Math.floor(gy / 192);
      this.me.cell = ((lx << 24) | (ly << 16) | (Math.floor((gx - lx * 192) / 24) * 8 + Math.floor((gy - ly * 192) / 24) + 1)) >>> 0;
    }
    if (!this.nav.town) return;
    // The place is told in the cell's own landblock, as the server's frame is.
    const nx = ((this.me.cell >>> 24) & 0xff) * 192, ny = ((this.me.cell >>> 16) & 0xff) * 192;
    this.me.x += this.bx - nx; this.me.y += this.by - ny;
    this.bx = nx; this.by = ny;
  }

  /**
   * Stand at (cell, x, y, z) and walk_to `target` as given (an offset "20m east", a cell id, map coordinates), the page
   * ticking every `tickMs` (a slow frame rate moves the body metres between ticks), until the walk ends. `ownTimeout`: no
   * timeout given, as ac_walk_to without timeout_s (the walk sets its own, longer for a long way round).
   */
  async walkTarget(cell: number, at: { x: number; y: number; z: number }, target: number | string, opts: { within?: number; maxMs?: number; timeoutMs?: number; tickMs?: number; sameApi?: boolean; ownTimeout?: boolean } = {}): Promise<AgentResult> {
    this.me = { ...this.me, cell: cell >>> 0, ...at, yaw: compassToYaw(0) };
    if (this.nav.town) { this.bx = (cell >>> 24) * 192; this.by = ((cell >>> 16) & 0xff) * 192; }
    // `sameApi`: the page's agent from the last walk or run (what it learned this session kept), else a fresh one.
    const api = opts.sameApi && this.api ? this.api : new AgentApi(this);
    this.api = api;
    const log = console.log;
    console.log = (...a: unknown[]) => { this.traces.push(a.join(' ')); };
    const clock = steadyClock();
    try {
      let r: AgentResult | null = null;
      void api.walkTo(target, { ...(opts.within !== undefined ? { within: opts.within } : {}), ...(opts.ownTimeout ? {} : { timeoutMs: opts.timeoutMs ?? 180_000 }) }).then((x) => { r = x; });
      const maxMs = opts.maxMs ?? 300_000, tick = opts.tickMs ?? 100;
      for (let t = 0; t < maxMs && !r; t += tick) {
        this.t += tick;
        vi.advanceTimersByTime(tick);
        this.physics(tick);
        frames(api, tick);
        api.tick();
        await Promise.resolve();
      }
      return r ?? { ok: false, message: 'the walk had not ended' };
    } finally {
      clock();
      console.log = log;
    }
  }

  /**
   * Stand at (cell, x, y, z) and run whatever `start` sets going on the agent (a follow, a stay_with walk), the page ticking
   * every 100 ms and `each` called before every tick (to move a fellow, say), until it ends. Other objects (a fellow) are
   * added to the host before this.
   */
  async run(cell: number, at: { x: number; y: number; z: number }, start: (api: AgentApi) => Promise<AgentResult>, opts: { maxMs?: number; each?: (api: AgentApi) => void; sameApi?: boolean } = {}): Promise<AgentResult> {
    this.me = { ...this.me, cell: cell >>> 0, ...at, yaw: compassToYaw(0) };
    if (this.nav.town) { this.bx = (cell >>> 24) * 192; this.by = ((cell >>> 16) & 0xff) * 192; }
    const api = opts.sameApi && this.api ? this.api : new AgentApi(this);
    this.api = api;
    const log = console.log;
    console.log = (...a: unknown[]) => { this.traces.push(a.join(' ')); };
    const clock = steadyClock();
    try {
      let r: AgentResult | null = null;
      void start(api).then((x) => { r = x; });
      const maxMs = opts.maxMs ?? 300_000;
      for (let t = 0; t < maxMs && !r; t += 100) {
        opts.each?.(api);
        this.t += 100;
        vi.advanceTimersByTime(100);
        this.physics(100);
        frames(api, 100);
        api.tick();
        await Promise.resolve();
        await Promise.resolve();
      }
      return r ?? { ok: false, message: 'it had not ended' };
    } finally {
      clock();
      console.log = log;
    }
  }

  /** Stand at (cell, x, y, z), walk to `target` (an object placed there), and run the clock until the walk ends. */
  async walk(cell: number, at: { x: number; y: number; z: number }, target: DungeonWalkTarget, opts: { within?: number; maxMs?: number; timeoutMs?: number } = {}): Promise<AgentResult> {
    this.me = { ...this.me, cell: cell >>> 0, ...at, yaw: compassToYaw(0) };
    if (this.nav.town) { this.bx = (cell >>> 24) * 192; this.by = ((cell >>> 16) & 0xff) * 192; }
    const guid = 0x7f000001;
    this.add({ guid, cell: target.cell >>> 0, x: target.x, y: target.y, z: target.z, name: target.name, itemType: target.itemType ?? 0 });
    const api = new AgentApi(this);
    this.api = api;
    const log = console.log;
    console.log = (...a: unknown[]) => { this.traces.push(a.join(' ')); };
    const clock = steadyClock();
    try {
      let r: AgentResult | null = null;
      void api.walkTo(guid, { within: opts.within ?? 2, timeoutMs: opts.timeoutMs ?? 180_000 }).then((x) => { r = x; });
      const maxMs = opts.maxMs ?? 300_000;
      for (let t = 0; t < maxMs && !r; t += 100) {
        this.t += 100;
        vi.advanceTimersByTime(100);
        this.physics(100);
        frames(api, 100);
        api.tick();
        await Promise.resolve();
      }
      return r ?? { ok: false, message: 'the walk had not ended' };
    } finally {
      clock();
      console.log = log;
    }
  }
}
