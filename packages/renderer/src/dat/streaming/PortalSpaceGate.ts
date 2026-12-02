/**
 * RELEASE.portal-space-cell-gate — the retail portal-space loading gate.
 *
 * Retail (reference/client-eol/decomp/acclient-decompiled.annotated.c):
 *  - SmartBox::HandlePlayerTeleport @ 00452150 clears position_update_complete
 *    and sets waiting_for_teleport;
 *  - SmartBox::UseTime @ 00455410 does nothing but CellManager::CheckPrefetchStatus
 *    while cell_manager->blocking_for_cells is set (object maintenance, physics
 *    and LScape stop), and only after it clears runs ChangePosition and sets
 *    position_update_complete / has_been_teleported;
 *  - gmSmartBoxUI::UseTime @ 004d6e30 keeps TAS_TUNNEL running while
 *    SmartBox::teleport_in_progress() (player && !position_update_complete);
 *  - CellManager::PreFetchCells @ 00455820 prefetches the destination (outdoors
 *    LScape::PreFetchCells over the landblock grid around it, indoors the cell
 *    and its visible cells), blocks when anything is missing and emits
 *    ECM_DDD::SendNotice_RuntimeDDDStatus(true, done, total) progress;
 *    CheckPrefetchStatus @ 00455be0 re-polls every 5.0 s (PrefetchStatus).
 *
 * Ours: the session's event stream is the SmartBox. When an event would place
 * our player (login CreateObject, teleport arrival) at a destination whose
 * gate set is not resident, the CellGate prefetches it while
 * GatedEventQueue holds that event and everything after it, in order — the
 * blocking_for_cells stop. The tunnel keeps running (LoginComplete goes out
 * only when the tunnel finishes, so ACE keeps the loading player hidden).
 * When the set is resident the queue drains synchronously and the existing
 * position code runs exactly as it does with whole DATs.
 *
 * With whole-file DATs (local dev, no streaming store) every destination is
 * satisfied and events pass straight through: no behavior change.
 *
 * Safety valve: a gate that has made no progress for `timeoutMs` (or whose
 * fetch failed after retries) releases the hold anyway and reports an error,
 * so a dead DAT host can never trap a player in portal space. Whatever is
 * still missing then streams in through the miss/rebuild path.
 *
 * Progress, not total time: a fixed 90 s from the start released a player on
 * a slow link while the destination was still arriving (a cold Holtburg
 * login gate is ~7 MB: 90 s is ~80 KB/s), into a half-built world with a
 * "data failed" notice. Retail had no limit at all. The valve now fires after
 * `timeoutMs` with nothing landing (a landblock finishing, or the `progress`
 * counter moving: the stores' landed bytes), and at the latest `maxHoldMs`
 * after the hold began: ACE logs off a player still teleporting 5 minutes
 * after the teleport (or login) began (Player_Tick.cs MaximumTeleportTime),
 * and the tunnel's own tail still runs after the release.
 */
import type { DatClosure } from './DatClosure.js';
import { type FileKey, FetchPriority } from './DatStore.js';

/** Retail CheckPrefetchStatus re-poll interval: 5.0 s (___real_4014000000000000). */
export const PREFETCH_STATUS_POLL_MS = 5000;
/** How long a gate may hold portal space with no progress before releasing with an error. */
export const DEFAULT_GATE_TIMEOUT_MS = 90_000;
/**
 * The longest a gate holds at all, from when the hold began: a minute under
 * ACE's MaximumTeleportTime (5 min, Player_Tick.cs), which logs off a player
 * whose teleport or login has not completed.
 */
export const DEFAULT_GATE_MAX_HOLD_MS = 240_000;
/** How often a holding gate looks for progress. */
export const GATE_PROGRESS_POLL_MS = 1000;

export interface GateProgress {
  /** RuntimeDDDStatus(blocking, done, total). */
  blocking: boolean;
  done: number;
  total: number;
}

export type GateOutcome = { ok: true; ms: number } | { ok: false; ms: number; error: Error };

export interface CellGateOptions {
  /** Landblock radius of the outdoor object ring the gate covers (LandblockObjectStreamer.objectRadius). */
  objectRadius: () => number;
  /**
   * Whether a destination is a sealed interior: an EnvCell without
   * SeenOutside (a dungeon). True → the gate holds for its own landblock
   * only, as CellManager::PreFetchCells @ 00455820 sends an EnvCell to
   * CEnvCell::PreFetchCells (the cell and the cells it can see) and only an
   * outdoor cell to LScape::PreFetchCells (the landblock grid). Null while
   * the cell's bundle is not resident (the ring is assumed until it is).
   */
  sealedInterior?: (cellId: number) => boolean | null;
  /** No progress for this long releases the hold (DEFAULT_GATE_TIMEOUT_MS). */
  timeoutMs?: number;
  /** The hold releases this long after it began, progress or not (DEFAULT_GATE_MAX_HOLD_MS). */
  maxHoldMs?: number;
  /**
   * A counter that grows while the gate's downloads land (the stores' landed
   * bytes). Any change counts as progress; without it only finished
   * landblocks / root sets do.
   */
  progress?: () => number;
  now?: () => number;
  /**
   * The interface set's closure when it is not the world's (an era whose
   * world is its own DATs: AC1999 under the streamed end-of-retail
   * interface). The gate's `interfaceRoots` (the HUD's layout art) close over
   * it; without it they close over the world closure with the extra roots.
   */
  interfaceClosure?: DatClosure | null;
}

const landblockOf = (cellId: number) => (cellId >>> 16) & 0xffff;

/**
 * The destination prefetch (CellManager::PreFetchCells). `closure` null = the
 * world DATs are whole and resident: every destination is satisfied (the
 * interface roots still wait for `interfaceClosure` when there is one).
 */
export class CellGate {
  constructor(private readonly closure: DatClosure | null, private readonly opts: CellGateOptions) {}

  /** The gate set's landblocks for a destination cell (object ring around its landblock). */
  landblocksFor(cellId: number): number[] {
    const lb = landblockOf(cellId);
    const cx = lb >>> 8, cy = lb & 0xff;
    const r = Math.max(1, this.opts.objectRadius());
    const out: number[] = [];
    for (let dx = -r; dx <= r; dx++) {
      for (let dy = -r; dy <= r; dy++) {
        const bx = cx + dx, by = cy + dy;
        if (bx < 0 || bx > 0xff || by < 0 || by > 0xff) continue;
        out.push((bx << 8) | by);
      }
    }
    return out;
  }

  /** Where `interfaceRoots` close: the interface closure, else the world's (one set serves both). */
  private interfaceSplit(extraRoots: readonly FileKey[], interfaceRoots: readonly FileKey[]): { world: readonly FileKey[]; ui: readonly FileKey[]; uc: DatClosure | null } {
    const uc = this.opts.interfaceClosure ?? null;
    if (uc && uc !== this.closure) return { world: extraRoots, ui: interfaceRoots, uc };
    return { world: interfaceRoots.length ? [...extraRoots, ...interfaceRoots] : extraRoots, ui: [], uc: null };
  }

  /** Synchronous: is the destination's gate set resident (blocking_for_cells would stay false)? */
  isSatisfied(cellId: number, extraRoots: readonly FileKey[] = [], interfaceRoots: readonly FileKey[] = []): boolean {
    const { world, ui, uc } = this.interfaceSplit(extraRoots, interfaceRoots);
    if (uc && !ui.every((k) => uc.isClosed(k))) return false;
    const c = this.closure;
    if (!c) return true;
    const blocks = this.opts.sealedInterior?.(cellId) === true ? [landblockOf(cellId)] : this.landblocksFor(cellId);
    if (!blocks.every((lb) => c.isLandblockReady(lb))) return false;
    return world.every((k) => c.isClosed(k));
  }

  /**
   * Prefetch the destination's gate set (+ extra roots: our player's model,
   * objects already created there). Never rejects: a timeout or failed fetch
   * resolves { ok: false } so the caller releases the hold and reports it.
   */
  async prefetch(
    cellId: number, extraRoots: readonly FileKey[] = [], interfaceRoots: readonly FileKey[] = [],
    hold: { since?: number } = {},
  ): Promise<GateOutcome> {
    const now = this.opts.now ?? (() => performance.now());
    const t0 = now();
    const c = this.closure;
    if (this.isSatisfied(cellId, extraRoots, interfaceRoots)) return { ok: true, ms: 0 };
    const { world, ui, uc } = this.interfaceSplit(extraRoots, interfaceRoots);
    const blocks = c ? this.landblocksFor(cellId) : [];
    let done = 0;
    const total = blocks.length + (c && world.length > 0 ? 1 : 0) + (uc && ui.length > 0 ? 1 : 0);
    // The destination's own landblock first, then the ring, then the extras.
    const work = Promise.all([
      (async () => {
        if (!c) return;
        const own = landblockOf(cellId);
        await c.ensureLandblock(own, FetchPriority.Critical);
        done++;
        // A sealed interior (a dungeon) needs no landblock ring: its neighbours are other dungeons.
        // (A new character's training academy pulled three unrelated dungeon tiles, 21.8 MB, 2026-10-09.)
        if (this.opts.sealedInterior?.(cellId) !== true) await Promise.all(blocks.filter((lb) => lb !== own).map((lb) => c.ensureLandblock(lb, FetchPriority.Critical).then(() => { done++; })));
        if (world.length > 0) { await c.ensure(world, FetchPriority.Critical); done++; }
      })(),
      uc && ui.length > 0 ? uc.ensure(ui, FetchPriority.Critical).then(() => { done++; }) : undefined,
    ]);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutMs = this.opts.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS;
    const maxHoldMs = this.opts.maxHoldMs ?? DEFAULT_GATE_MAX_HOLD_MS;
    const holdStart = Math.min(hold.since ?? t0, t0);
    const counter = this.opts.progress;
    let seen = counter ? counter() : 0;
    let seenDone = done;
    let progressAt = t0;
    const timeout = new Promise<never>((_, reject) => {
      const check = () => {
        timer = null;
        const t = now();
        const p = counter ? counter() : 0;
        if (p !== seen || done !== seenDone) { seen = p; seenDone = done; progressAt = t; }
        if (t - holdStart >= maxHoldMs) {
          reject(new Error(`portal-space gate timed out: held ${Math.round(t - holdStart)} ms, the most it may (${done}/${total} done)`));
          return;
        }
        if (t - progressAt >= timeoutMs) {
          reject(new Error(`portal-space gate timed out after ${timeoutMs} ms without progress (${done}/${total} done)`));
          return;
        }
        const next = Math.min(GATE_PROGRESS_POLL_MS, timeoutMs - (t - progressAt), maxHoldMs - (t - holdStart));
        timer = setTimeout(check, Math.max(1, next));
      };
      timer = setTimeout(check, Math.max(1, Math.min(GATE_PROGRESS_POLL_MS, timeoutMs, maxHoldMs - (t0 - holdStart))));
    });
    try {
      await Promise.race([work, timeout]);
      return { ok: true, ms: now() - t0 };
    } catch (err) {
      work.catch(() => { /* keep streaming in the background; misses rebuild on arrival */ });
      return { ok: false, ms: now() - t0, error: err instanceof Error ? err : new Error(String(err)) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

/**
 * The power bar's download count while portal space holds
 * (RELEASE.streaming-memory-and-progress; retail CellManager's DDD status):
 *
 * - CellManager::PreFetchCells @ 00455820, while blocking_for_cells: with
 *   `missing` cells still to come (only when non-zero), the first report sets
 *   total_num_cells_waiting = missing and sends (true, 0, total); later ones
 *   raise the total if more is missing and send (true, total − missing, total).
 * - CheckPrefetchStatus @ 00455be0 runs that check once 5.0 s have passed
 *   since the last (___real_4014000000000000 = 5.0).
 * - Clearing blocking_for_cells (PreFetchCells, CellManager::Reset @ 00455930)
 *   sends (false, 0, 0) and zeroes both counters.
 *
 * Retail's unit was the cell files missing from the install; ours is the
 * object downloads the hold is waiting on (`waiting`: DatStore.activeLoads).
 * It spans the whole hold: the world packs a cold login waits for, the
 * destination's landblocks and models, and the objects the server created
 * there, so the bar never vanishes while the tunnel keeps running.
 */
export class PrefetchStatus {
  private blocking = false;
  private total = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly opts: {
    /** Downloads the hold is waiting on right now. */
    waiting: () => number;
    /** ECM_DDD::SendNotice_RuntimeDDDStatus(blocking, done, total). */
    onProgress: (p: GateProgress) => void;
    /** Re-check interval (retail 5 s). */
    pollMs?: number;
  }) {}

  get isBlocking(): boolean { return this.blocking; }

  /** blocking_for_cells set: check now, then every pollMs. */
  begin(): void {
    if (this.blocking) return;
    this.blocking = true;
    this.check();
    this.timer = setInterval(() => this.check(), this.opts.pollMs ?? PREFETCH_STATUS_POLL_MS);
  }

  /** PreFetchCells' report (also right after a prefetch is issued, as retail's first call counts at once). */
  check(): void {
    if (!this.blocking) return;
    const missing = Math.max(0, Math.floor(this.opts.waiting()));
    if (missing === 0) return;
    let done = 0;
    if (this.total === 0) this.total = missing;
    else {
      if (missing > this.total) this.total = missing;
      done = this.total - missing;
    }
    this.opts.onProgress({ blocking: true, done, total: this.total });
  }

  /** blocking_for_cells cleared: (false, 0, 0), counters zeroed. */
  end(): void {
    if (!this.blocking) return;
    this.blocking = false;
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.total = 0;
    this.opts.onProgress({ blocking: false, done: 0, total: 0 });
  }
}

export interface GatedEventQueueOptions<E> {
  /** The real event handler (main.ts's session listener). */
  dispatch: (event: E) => void;
  /**
   * Called for each event about to be dispatched (live or from the queue).
   * Returns a promise to hold this event and everything after it until it
   * settles, or null to dispatch now. Evaluated just before dispatch, so it
   * sees the state every earlier event left behind.
   */
  gateFor: (event: E) => Promise<unknown> | null;
  /** Events dispatched immediately even while holding (connection lifecycle). */
  passThrough?: (event: E) => boolean;
  /**
   * Before a hold releases: one more prefetch over the queued events (the
   * objects the server created at the destination meanwhile), or null.
   * `queued()` is live: events keep queuing while the promise runs.
   */
  beforeRelease?: (queued: () => readonly E[]) => Promise<unknown> | null;
  /**
   * After a hold ends: its gating event has been dispatched, or clear()
   * dropped it (the session ended mid-hold). Whatever the hold set up (the
   * tunnel it opened) is undone here either way.
   */
  afterRelease?: () => void;
  /**
   * DreamWeave perf (release-frame split): with a slicer, a release
   * dispatches only its gating event (and runs afterRelease); the events
   * queued behind it then dispatch in budgeted slices, one per frame
   * (dreamweave/perf/DrainSlice.ts). Absent: the whole backlog drains in
   * the release's own task, as before.
   */
  slicer?: DrainSlicer;
}

/** One backlog slice, reported to DrainSlicer.onSlice. Times are slicer.now() ms. */
export interface DrainSliceStats {
  /** The first slice of this backlog (a release started it). */
  first: boolean;
  /** When this backlog began (its release). */
  backlogStartedAt: number;
  startedAt: number;
  endedAt: number;
  /** Events this slice dispatched. */
  events: number;
  /** Past the deadline: this slice dispatched everything left. */
  deadline: boolean;
  /**
   * The backlog ended with this slice (the queue emptied, or a queued event
   * began a hold). False when clear() dropped it (a disconnect).
   */
  done: boolean;
  /** The release found nothing queued: no slice ran (events 0; startedAt = endedAt = the release). */
  empty: boolean;
}

/** How a release's backlog drains when GatedEventQueueOptions.slicer is set. */
export interface DrainSlicer {
  /** Events dispatch in a slice until this much time has passed (at least one per slice), ms. */
  readonly budgetMs: number;
  /** From the release, whatever is left then dispatches in one go, ms. */
  readonly deadlineMs: number;
  now(): number;
  /** Run `cb` once, later (the next frame, or a fallback timer); returns a cancel function. */
  schedule(cb: () => void): () => void;
  onSlice?(stats: DrainSliceStats): void;
  /** A backlog dispatch, or schedule(), threw (slicing goes on). */
  onDispatchError?(err: unknown): void;
}

/** The blocking_for_cells stop: holds the session's events while a gate prefetches. */
export class GatedEventQueue<E> {
  private readonly queue: E[] = [];
  private holding = false;
  /** Holds started (tests / probes). */
  holds = 0;
  /** Slicer only: a release's backlog is draining in slices. */
  private backlog = false;
  private backlogStartedAt = 0;
  private backlogDeadline = 0;
  private firstSlice = false;
  /** Set from a sliced release's gating dispatch until its backlog starts: a re-entrant push queues. */
  private releasing = false;
  /** The current slice's backlog ended in a new hold (a queued event gated). */
  private sliceGated = false;
  private cancelSlice: (() => void) | null = null;

  constructor(private readonly opts: GatedEventQueueOptions<E>) {}

  get isHolding(): boolean { return this.holding; }
  get queuedCount(): number { return this.queue.length; }
  /** A release's backlog is draining in slices (slicer only; isHolding is false meanwhile). */
  get isDraining(): boolean { return this.backlog; }

  /** The listener to register on the session. */
  readonly push = (event: E): void => {
    if (this.holding || this.backlog || this.releasing) {
      if (this.opts.passThrough?.(event)) this.opts.dispatch(event);
      else this.queue.push(event);
      return;
    }
    this.queue.push(event);
    this.drain();
  };

  /**
   * Drop everything held (the session ended). A hold in progress still ends
   * through afterRelease: skipped, main.ts kept "the gate opened the tunnel"
   * set across the drop, the next login skipped its own tunnel, the
   * animation never finished, LoginComplete never went out, and ACE kept the
   * player Teleporting: Hidden, too busy for every action, no attacks, no
   * movement (Coldeve, 2026-10-12, a resume after a network change).
   */
  clear(): void {
    const wasHolding = this.holding;
    this.queue.length = 0;
    this.holding = false;
    this.endBacklog(); // afterRelease already ran at the backlog's release
    if (wasHolding) this.opts.afterRelease?.();
  }

  private drain(): void {
    while (this.queue.length > 0 && !this.holding) {
      const event = this.queue[0];
      let gate: Promise<unknown> | null = null;
      try { gate = this.opts.gateFor(event); } catch { gate = null; }
      if (gate) {
        this.hold(gate);
        return;
      }
      this.queue.shift();
      this.opts.dispatch(event);
    }
  }

  private hold(gate: Promise<unknown>): void {
    this.holding = true;
    this.holds++;
    const release = () => {
      if (!this.holding) return; // cleared meanwhile
      this.holding = false;
      // The gating event itself dispatches now (its gate is satisfied or gave up).
      const event = this.queue.shift();
      if (this.opts.slicer) { this.releaseSliced(event); return; }
      try {
        if (event !== undefined) this.opts.dispatch(event);
      } finally {
        this.opts.afterRelease?.();
      }
      this.drain();
    };
    gate
      .catch(() => undefined)
      .then(() => {
        if (!this.holding) return undefined;
        const extra = this.opts.beforeRelease?.(() => this.queue.slice(1)) ?? null;
        return extra ? extra.catch(() => undefined) : undefined;
      })
      .then(release, release);
  }

  /** Slicer: the gating event alone, afterRelease, then the backlog from the next slice on. */
  private releaseSliced(event: E | undefined): void {
    this.releasing = true;
    let threw = false;
    let error: unknown;
    try {
      if (event !== undefined) this.opts.dispatch(event);
    } catch (err) {
      threw = true;
      error = err;
    } finally {
      try { this.opts.afterRelease?.(); } finally { this.startBacklog(); }
    }
    // The backlog is scheduled; the handler's error still escapes as before (an unhandled rejection the error reporter sees).
    if (threw) throw error;
  }

  private startBacklog(): void {
    const s = this.opts.slicer!;
    this.releasing = false;
    if (this.holding || this.backlog) return;
    if (this.queue.length === 0) {
      const at = s.now();
      try {
        s.onSlice?.({ first: true, backlogStartedAt: at, startedAt: at, endedAt: at, events: 0, deadline: false, done: true, empty: true });
      } catch { /* readings only */ }
      return;
    }
    this.backlog = true;
    this.firstSlice = true;
    this.backlogStartedAt = s.now();
    this.backlogDeadline = this.backlogStartedAt + s.deadlineMs;
    this.armSlice();
  }

  private endBacklog(): void {
    if (!this.backlog) return;
    this.backlog = false;
    const cancel = this.cancelSlice;
    this.cancelSlice = null;
    try { cancel?.(); } catch { /* ignore */ }
  }

  private armSlice(): void {
    try {
      this.cancelSlice = this.opts.slicer!.schedule(() => {
        if (!this.backlog) return;
        this.cancelSlice = null;
        this.slice();
      });
    } catch (err) {
      // No later slice can be scheduled: everything left dispatches now.
      this.cancelSlice = null;
      this.reportBacklogError(err);
      this.backlogDeadline = Number.NEGATIVE_INFINITY;
      this.slice();
    }
  }

  /** One slice: at least one event, until budgetMs has passed; past the deadline, everything left. */
  private slice(): void {
    const s = this.opts.slicer!;
    const t0 = s.now();
    const first = this.firstSlice;
    this.firstSlice = false;
    let events = 0;
    let deadline = false;
    this.sliceGated = false;
    try {
      events += this.dispatchQueued(t0, s.budgetMs);
      if (this.backlog && this.queue.length > 0 && s.now() >= this.backlogDeadline) {
        deadline = true;
        events += this.dispatchQueued(t0, Number.POSITIVE_INFINITY);
      }
    } finally {
      // Done: the queue emptied while the backlog was still on, or a queued event began a hold. A clear() (disconnect) is not.
      const emptied = this.backlog && this.queue.length === 0;
      if (emptied) this.endBacklog();
      const done = emptied || this.sliceGated;
      try {
        s.onSlice?.({ first, backlogStartedAt: this.backlogStartedAt, startedAt: t0, endedAt: s.now(), events, deadline, done, empty: false });
      } catch { /* readings only */ }
      if (this.backlog) this.armSlice();
    }
  }

  /** The backlog's guarded drain: gateFor just before each dispatch; a gated event starts a hold. */
  private dispatchQueued(t0: number, budgetMs: number): number {
    const s = this.opts.slicer!;
    let n = 0;
    while (this.backlog && this.queue.length > 0) {
      if (n > 0 && s.now() - t0 >= budgetMs) break;
      const event = this.queue[0];
      let gate: Promise<unknown> | null = null;
      try { gate = this.opts.gateFor(event); } catch { gate = null; }
      if (gate) {
        // Its release dispatches it, runs afterRelease and starts a new backlog for the rest.
        this.sliceGated = true;
        this.endBacklog();
        this.hold(gate);
        break;
      }
      this.queue.shift();
      n++;
      try { this.opts.dispatch(event); } catch (err) { this.reportBacklogError(err); }
    }
    return n;
  }

  private reportBacklogError(err: unknown): void {
    try {
      const report = this.opts.slicer?.onDispatchError;
      if (report) report(err);
      else console.error('[AC] session gate backlog: a handler or the slice schedule threw', err);
    } catch { /* ignore */ }
  }
}

/**
 * Resolve once `count()` has not changed for `quietMs`, or after `maxMs`.
 * The gate uses it to let the server's CreateObject burst for a destination
 * (it follows the arrival position) queue up before prefetching those
 * objects' models, so they build once, complete, instead of building
 * incomplete and rebuilding on arrival.
 */
export async function settleBurst(
  count: () => number,
  opts: { quietMs: number; maxMs: number; pollMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> },
): Promise<number> {
  const now = opts.now ?? (() => performance.now());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const t0 = now();
  let last = count();
  let quietSince = t0;
  while (now() - t0 < opts.maxMs && now() - quietSince < opts.quietMs) {
    await sleep(opts.pollMs ?? 50);
    const n = count();
    if (n !== last) { last = n; quietSince = now(); }
  }
  return last;
}
