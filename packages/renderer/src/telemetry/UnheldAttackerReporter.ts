/**
 * TELEM.attacker-unheld (2026-12-23) — one `attacker_unheld` client_world event when something hits (or misses) the
 * player and the client holds no live creature of the attacker's name. A connector agent in Yanshi Tunnels (JawnTide,
 * 0x01D0010A) was hit by drudges its client had no object for. An attack notification carries only a name, so the event
 * says what the table knows of that name (ServerObjectManager.attackerCensus): held in a room out of sight, let go by
 * ObjectMaint, or how and how long ago the last one left, plus the messages parked for objects the client lacks. That
 * tells a client that dropped the object from a server that stopped speaking of it (docs/monitoring.md).
 *
 * TELEM.attacker-far (2026-12-26) — `attacker_far`, the same event when the client does hold live ones of the name but
 * none near enough to have landed the blow (the agent's own reach, world/AttackReach.ts: a swing's, or a missile's for
 * one that shoots or throws; a spell comes as chat, never through these
 * notifications). Same caps and settle windows. The likeliest one's drawn and server places, its chase, the
 * constraint that stops it and the placements it had tell a server that places its chasers rarely from a client that
 * drops the placements (BUG.charging-monster-stops-50m).
 *
 * Counts, metres, a hex cell and the wcid. The attacker can be a player, so its name is sent only when the era's own monster
 * table lists it (`monster`; MON.attacker-unheld-named, 2026-12-25: named attackers the client never held).
 */
import { WindowCap } from './WindowCap.js';
import type { FramePhase } from './MainThreadCost.js';
import { TelemetryOutbox, defaultTelemetrySend, type TelemetrySend } from './TelemetryOutbox.js';
import type { AttackerCensus, FarAttacker } from '../world/ServerObjectManager.js';

/** One event per name in this long. */
export const UNHELD_REPEAT_MS = 60_000;
export const MAX_UNHELD_EVENTS = 10;
/**
 * A name that left the table this recently is its last blow still arriving (a swing's or an arrow's), not an unseen
 * attacker. So is any blow this soon after a teleport edge or the world entry: the attacker stayed behind
 * (MON.attacker-unheld-portal-blow, prod 2026-12-24: 128 ms after a walk through the Tusker Armory portal). An unseen
 * attacker at the new place is reported by its next blow.
 * The page reads both messages on its own clock, so one running behind the server can stall between the delete and the
 * blow: a name the server deleted gets that lag on top (OBS.attacker-unheld-ace-released, Coldeve 2026-12-29: four hits
 * 2.1-6.1 s after the delete, on a page stalling 2-7 s). A blow after a teleport gets the same lag (Coldeve 2026-12-30:
 * an Olthoi's swing 2.56 s after its last placement, 37 km off, on a page 0.65 s behind).
 */
export const UNHELD_SETTLE_MS = 2_000;

/**
 * MON.attacker-unheld-wcid0-classic (2026-12-25) — what the GDL family and the AC1999 server call an attacker they
 * cannot name (WeenieObject.cpp, DamageEventData.source null): a server constant, no creature the client could hold.
 * "Unknown" is the evade line's (Ammunition.cpp DoCollision: the missile's shooter is gone; MON.evaded-unknown-shooter).
 */
export const NAMELESS_ATTACKERS: ReadonlySet<string> = new Set(['a mysterious source', 'unknown']);

/** The far attacker's figures: metres to a tenth, whole ms. */
export interface FarAttackerFields {
  /** Live creatures of the name. */
  live: number;
  drawnM: number; dzM: number; strayedM: number;
  serverM: number | null; placedMs: number | null;
  evidence: FarAttacker['evidence'];
  moving: boolean; aims: boolean; aimMs: number | null; swungMs: number | null;
  chaseMs: number | null; placements: number | null; orderMs: number | null; placementsSinceOrder: number | null;
  heldM: number | null; holdStartM: number | null; holdMaxM: number | null;
  /** Its server motion style's wire index (MotionStance's low 16 bits); 0 = none came. */
  style: number;
  contact: boolean; queue: number; stuck: boolean;
  /** The nearest place the server was lately told the player is at: how far off, its age, and how far from it they are drawn. */
  sentM: number | null; sentMs: number | null; movedM: number | null;
  /** The server's place for it above (+) or below the player; our copy's last walk off an edge: metres it is drawn under that edge, and its age. */
  serverDzM: number | null; fellM: number | null; fellMs: number | null;
  /** Since its last server MoveTo / TurnTo at someone else (null: the last was at the player, or none), and since it last stood in a missile style (0: now; null: never). */
  otherAimMs: number | null; missileStyleMs: number | null;
}

/** Whether the page could keep up: a hidden tab, the last frame's interval and the longest of the last 2 s (RecentFrames). */
export interface PagePace {
  hidden: boolean; lastFrameMs: number | null; maxFrameMs: number | null;
  /** The slowest recent frame's largest phase (FramePhaseTimer.slowFrame). */
  slowPart?: FramePhase | null; slowPartMs?: number | null;
  /** How far behind the server's messages the page ran, worst of the last 30-60 s (NetWorkerClient pageLagMaxMs). */
  pageLagMs?: number | null;
}

export interface UnheldAttackerEvent extends Partial<FarAttackerFields>, Partial<PagePace> {
  outcome: 'attacker_unheld' | 'attacker_far';
  era: string; server: string | null; trace: string; build: string;
  cell: string | null;
  wcid: number;
  lost: number;
  /** TELEM.attacker-lost-place — the nearest lost one: metres off (`lostDzM` up or down), its cell, ms since the server placed it; null = none lost. */
  lostM: number | null; lostDzM: number | null; lostCell: string | null; lostPlacedMs: number | null;
  /** That one shoots or throws: its missile can land after the player has left its sight. */
  lostShoots: boolean | null;
  released: number;
  /** TELEM.attacker-released-place — the nearest released one: metres off where it was last placed, ms since we let it go; null = none. */
  relM: number | null; relMs: number | null;
  creatures: number;
  goneMs: number | null;
  goneBy: AttackerCensus['goneBy'];
  /** Messages waiting for an object the client does not hold (CObjectMaint::QueueBlobForObject's queue). */
  parked: number;
  /** Released objects re-made this page. */
  revived: number;
  /** The server named no attacker (NAMELESS_ATTACKERS): not a creature the client lost. */
  nameless: boolean;
  /** Which notification told of it. */
  by: 'hit' | 'evade';
  others: number;
  loose: number;
  /** The name, only when the era's monster table lists it; null = it doesn't (a player, or a creature we have no row for), or no table loaded. */
  monster: string | null;
}

export interface UnheldAttackerReporterOptions {
  endpoint: string | null;
  build: string;
  trace: string;
  era: () => string;
  server: () => string | null;
  /** The table's view of the name; null outside the world. */
  census: (name: string) => AttackerCensus | null;
  /** The era's monster names (its table's chunk, loaded on the first report). */
  monsterNames?: () => Promise<string[]>;
  /** `sincePortalMs`: WorldReporter.sinceTeleportOrEnterMs; null = unknown. */
  context: () => { cell: number | null; parked: number; revived: number; sincePortalMs: number | null; pace?: PagePace };
  now?: () => number;
  send?: TelemetrySend;
}

const tenth = (v: number): number => Math.round(v * 10) / 10;
const ms = (v: number | null): number | null => (v === null ? null : Math.round(v));
const count = (v: number | null): number | null => (v === null ? null : Math.min(v, 9999));
export function farAttackerFields(f: FarAttacker, live: number): FarAttackerFields {
  return {
    live, drawnM: tenth(f.drawn), dzM: tenth(f.dz), strayedM: tenth(f.strayed),
    serverM: f.server === null ? null : tenth(f.server), placedMs: ms(f.placedAgoMs),
    evidence: f.evidence, moving: f.moving, aims: f.aims, aimMs: ms(f.aimAgoMs), swungMs: ms(f.swungAgoMs),
    chaseMs: ms(f.chaseMs), placements: count(f.placements), orderMs: ms(f.orderMs), placementsSinceOrder: count(f.placementsSinceOrder),
    heldM: f.constraint ? tenth(f.constraint.offset) : null, holdStartM: f.constraint ? tenth(f.constraint.start) : null, holdMaxM: f.constraint ? tenth(f.constraint.max) : null,
    style: f.style, contact: f.contact, queue: f.queue, stuck: f.stuck,
    sentM: f.sent ? tenth(f.sent.dist) : null, sentMs: ms(f.sent?.agoMs ?? null), movedM: f.sent ? tenth(f.sent.moved) : null,
    serverDzM: f.serverDz === null ? null : tenth(f.serverDz), fellM: f.fell ? tenth(f.fell.m) : null, fellMs: ms(f.fell?.agoMs ?? null),
    otherAimMs: ms(f.otherAimAgoMs), missileStyleMs: ms(f.missileStyleAgoMs),
  };
}

export class UnheldAttackerReporter {
  private readonly outbox: TelemetryOutbox;
  private readonly now: () => number;
  private readonly saidAt = new Map<string, number>();
  private readonly cap = new WindowCap(MAX_UNHELD_EVENTS);

  constructor(private readonly opts: UnheldAttackerReporterOptions) {
    this.now = opts.now ?? (() => performance.now());
    this.outbox = new TelemetryOutbox(opts.send ?? defaultTelemetrySend, this.now, true);
  }

  /** `name` attacked the player (DefenderNotification / EvasionDefender). Returns whether it reported. */
  attacked(name: string, by: 'hit' | 'evade'): boolean {
    const now = this.now();
    if (!name || this.cap.full(now)) return false;
    const key = name.toLowerCase();
    const said = this.saidAt.get(key);
    if (said !== undefined && now - said < UNHELD_REPEAT_MS) return false;
    try {
      const c = this.opts.census(name);
      const far = c && c.live > 0 ? c.far ?? null : null;
      if (!c || (c.live > 0 && !far) || c.dying > 0) return false;
      const x = this.opts.context(), at = c.nearestLost;
      const settle = UNHELD_SETTLE_MS + (c.goneBy === 'server' ? x.pace?.pageLagMs ?? 0 : 0);
      if (c.goneMs !== null && c.goneMs < settle) return false;
      if (x.sincePortalMs !== null && x.sincePortalMs < UNHELD_SETTLE_MS + (x.pace?.pageLagMs ?? 0)) return false;
      this.saidAt.set(key, now);
      this.cap.take(now);
      const ev: UnheldAttackerEvent = {
        outcome: far ? 'attacker_far' : 'attacker_unheld',
        era: this.opts.era(), server: this.opts.server(), trace: this.opts.trace, build: this.opts.build,
        cell: x.cell ? (x.cell >>> 0).toString(16).padStart(8, '0') : null,
        wcid: c.wcid, lost: c.lost,
        lostM: at ? tenth(at.dist) : null, lostDzM: at ? tenth(at.dz) : null, lostPlacedMs: ms(at?.placedAgoMs ?? null),
        lostCell: at ? at.cell.toString(16).padStart(8, '0') : null,
        lostShoots: at ? at.shoots : null,
        released: c.released,
        relM: c.nearestReleased ? tenth(c.nearestReleased.dist) : null, relMs: ms(c.nearestReleased?.agoMs ?? null),
        creatures: c.creatures, goneMs: c.goneMs, goneBy: c.goneBy,
        parked: x.parked, revived: x.revived,
        nameless: NAMELESS_ATTACKERS.has(key.trim()),
        by, others: c.others, loose: c.loose, monster: null,
        ...(far ? { ...farAttackerFields(far, c.live), ...x.pace } : { pageLagMs: x.pace?.pageLagMs ?? null }),
      };
      const post = (monster: string | null): void => {
        if (!this.opts.endpoint) return;
        this.outbox.retry();
        this.outbox.post(this.opts.endpoint, JSON.stringify({ ...ev, monster }));
      };
      if (ev.nameless || !this.opts.monsterNames) post(null);
      else void this.opts.monsterNames().then((all) => all.find((n) => n.toLowerCase() === key.trim()) ?? null, () => null).then(post).catch(() => undefined);
      return true;
    } catch { return false; } // telemetry never breaks the combat line
  }

  /** online → retry; a hidden page sends what waits (keepalive fetch), a leaving one by beacon. */
  install(win: Pick<Window, 'addEventListener'>, doc: Pick<Document, 'addEventListener'> & { visibilityState?: string }): void {
    this.outbox.install(win);
    win.addEventListener('pagehide', () => this.outbox.retry(true));
    doc.addEventListener('visibilitychange', () => { if (doc.visibilityState === 'hidden') this.outbox.retry(true); });
  }
}
