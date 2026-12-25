/**
 * TELEM.attacker-unheld (2026-12-23) — one `attacker_unheld` client_world event when something hits (or misses) the
 * player and the client holds no live creature of the attacker's name. A connector agent in Yanshi Tunnels (JawnTide,
 * 0x01D0010A) was hit by drudges its client had no object for. An attack notification carries only a name, so the event
 * says what the table knows of that name (ServerObjectManager.attackerCensus): held in a room out of sight, let go by
 * ObjectMaint, or how and how long ago the last one left, plus the messages parked for objects the client lacks. That
 * tells a client that dropped the object from a server that stopped speaking of it (docs/monitoring.md).
 *
 * Counts, a hex cell and the wcid. The attacker can be a player, so its name is sent only when the era's own monster
 * table lists it (`monster`; MON.attacker-unheld-named, 2026-12-25: named attackers the client never held).
 */
import { TelemetryOutbox, defaultTelemetrySend, type TelemetrySend } from './TelemetryOutbox.js';
import type { AttackerCensus } from '../world/ServerObjectManager.js';

/** One event per name in this long. */
export const UNHELD_REPEAT_MS = 60_000;
export const MAX_UNHELD_EVENTS = 10;
/**
 * A name that left the table this recently is its last blow still arriving (a swing's or an arrow's), not an unseen
 * attacker. So is any blow this soon after a teleport edge or the world entry: the attacker stayed behind
 * (MON.attacker-unheld-portal-blow, prod 2026-12-24: 128 ms after a walk through the Tusker Armory portal). An unseen
 * attacker at the new place is reported by its next blow.
 */
export const UNHELD_SETTLE_MS = 2_000;

/**
 * MON.attacker-unheld-wcid0-classic (2026-12-25) — what the GDL family and the AC1999 server call an attacker they
 * cannot name (WeenieObject.cpp, DamageEventData.source null): a server constant, no creature the client could hold.
 */
export const NAMELESS_ATTACKER = 'a mysterious source';

export interface UnheldAttackerEvent {
  outcome: 'attacker_unheld';
  era: string; server: string | null; trace: string; build: string;
  cell: string | null;
  wcid: number;
  lost: number;
  released: number;
  creatures: number;
  goneMs: number | null;
  goneBy: AttackerCensus['goneBy'];
  /** Messages waiting for an object the client does not hold (CObjectMaint::QueueBlobForObject's queue). */
  parked: number;
  /** Released objects re-made this page. */
  revived: number;
  /** The server named no attacker (NAMELESS_ATTACKER): not a creature the client lost. */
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
  context: () => { cell: number | null; parked: number; revived: number; sincePortalMs: number | null };
  now?: () => number;
  send?: TelemetrySend;
}

export class UnheldAttackerReporter {
  private readonly outbox: TelemetryOutbox;
  private readonly now: () => number;
  private readonly saidAt = new Map<string, number>();
  private sent = 0;

  constructor(private readonly opts: UnheldAttackerReporterOptions) {
    this.now = opts.now ?? (() => performance.now());
    this.outbox = new TelemetryOutbox(opts.send ?? defaultTelemetrySend, this.now, true);
  }

  /** `name` attacked the player (DefenderNotification / EvasionDefender). Returns whether it reported. */
  attacked(name: string, by: 'hit' | 'evade'): boolean {
    if (!name || this.sent >= MAX_UNHELD_EVENTS) return false;
    const key = name.toLowerCase();
    const now = this.now();
    const said = this.saidAt.get(key);
    if (said !== undefined && now - said < UNHELD_REPEAT_MS) return false;
    try {
      const c = this.opts.census(name);
      if (!c || c.live > 0 || c.dying > 0 || (c.goneMs !== null && c.goneMs < UNHELD_SETTLE_MS)) return false;
      const x = this.opts.context();
      if (x.sincePortalMs !== null && x.sincePortalMs < UNHELD_SETTLE_MS) return false;
      this.saidAt.set(key, now);
      this.sent++;
      const ev: UnheldAttackerEvent = {
        outcome: 'attacker_unheld',
        era: this.opts.era(), server: this.opts.server(), trace: this.opts.trace, build: this.opts.build,
        cell: x.cell ? (x.cell >>> 0).toString(16).padStart(8, '0') : null,
        wcid: c.wcid, lost: c.lost, released: c.released, creatures: c.creatures, goneMs: c.goneMs, goneBy: c.goneBy,
        parked: x.parked, revived: x.revived,
        nameless: key.trim() === NAMELESS_ATTACKER,
        by, others: c.others, loose: c.loose, monster: null,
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
