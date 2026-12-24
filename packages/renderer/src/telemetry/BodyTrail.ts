/**
 * TELEM.unasked-move-body-trail (2026-12-23) — where our own body went between the last AutonomousPosition and a
 * forced position, and what it last ran into.
 *
 * OBS.dm-forward-run-snap: on a GDL-family Dark Majesty server a player was forced 10.9 m ahead with no jump. Forward
 * was the last state on the wire, the body stood or slipped ~1.6 m back over ~1 s, the server's copy ran on ~9 m, and
 * our stop then arrived 10 m or more from it, which is that server's force threshold. What held the body is what these
 * two readings are for. Nothing here changes what the body does or what is sent.
 */

/** One entry of `trail`: ms before the snap, m along and to the right of the heading of the last AutonomousPosition, degrees turned right since it. */
export type TrailEntry = [ms: number, along: number, side: number, turned: number];

/** A sample is kept about this often: 40 of them are the last 4 s. */
export const TRAIL_STEP_MS = 100;
const TRAIL_SLOTS = 40;
export const TRAIL_ENTRIES = 5;
const FIELDS = 4; // t, x, y, heading

const r10 = (v: number): number => Math.round(Math.max(-99_999, Math.min(99_999, v)) * 10) / 10 + 0;

/** A fixed ring of body samples (world m, x east / y north; AC heading, radians counter-clockwise from north), measured from the last AutonomousPosition. */
export class BodyTrail {
  private readonly ring = new Float64Array(TRAIL_SLOTS * FIELDS);
  private head = -1;
  private count = 0;
  private refX = 0;
  private refY = 0;
  private refHeading = NaN;

  /** An AutonomousPosition went out with the body here: the trail starts again from it. */
  start(x: number, y: number, heading: number): void {
    this.count = 0;
    this.head = -1;
    this.refX = x;
    this.refY = y;
    this.refHeading = Number.isFinite(x) && Number.isFinite(y) ? heading : NaN;
  }

  /** The body is not where it was measured from any more (an arrival, a placement, another session). */
  clear(): void { this.start(0, 0, NaN); }

  /** Every frame. The newest slot follows the body until it is a step past the one before it. */
  sample(now: number, x: number, y: number, heading: number): void {
    if (!Number.isFinite(this.refHeading) || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(heading)) return;
    const before = this.count > 1 ? this.ring[((this.head + TRAIL_SLOTS - 1) % TRAIL_SLOTS) * FIELDS] : -Infinity;
    if (this.count < 2 || this.ring[this.head * FIELDS] - before >= TRAIL_STEP_MS) {
      this.head = (this.head + 1) % TRAIL_SLOTS;
      if (this.count < TRAIL_SLOTS) this.count++;
    }
    const i = this.head * FIELDS;
    this.ring[i] = now;
    this.ring[i + 1] = x;
    this.ring[i + 2] = y;
    this.ring[i + 3] = heading;
  }

  /** At most TRAIL_ENTRIES of the samples, evenly spread, oldest first, the newest always last. */
  read(now: number): TrailEntry[] {
    const out: TrailEntry[] = [];
    const n = Math.min(TRAIL_ENTRIES, this.count);
    const sin = Math.sin(this.refHeading), cos = Math.cos(this.refHeading);
    for (let k = 0; k < n; k++) {
      const nth = n === 1 ? this.count - 1 : Math.round((k * (this.count - 1)) / (n - 1));
      const i = ((this.head - (this.count - 1) + nth + TRAIL_SLOTS) % TRAIL_SLOTS) * FIELDS;
      const dx = this.ring[i + 1] - this.refX, dy = this.ring[i + 2] - this.refY;
      const left = this.ring[i + 3] - this.refHeading;
      out.push([
        Math.max(0, Math.round(now - this.ring[i])),
        r10(-dx * sin + dy * cos), r10(dx * cos + dy * sin),
        Math.round((Math.atan2(-Math.sin(left), Math.cos(left)) * 180) / Math.PI) + 0,
      ]);
    }
    return out;
  }
}

/**
 * What the body ran into:
 * - `creature` / `player` / `object` (a server object that is neither: a door, a chest);
 * - `static` (scenery, a landblock or room static, a building's shell); `cell` (a room's own walls and floor edges);
 * - `terrain`: outdoors, the step was refused or shortened with nothing hit (a face too steep, open sea, a ledge).
 */
export const HIT_KINDS = ['creature', 'player', 'object', 'static', 'terrain', 'cell'] as const;
export type HitKind = typeof HIT_KINDS[number];
/** `hit`: ms before the snap, kind, the blocker was dying, m from where it blocked us to its last server position, its wcid (never a player's). */
export type HitEntry = [ms: number, kind: HitKind, dying: boolean, offM: number | null, wcid: number | null];

/**
 * TELEM.unasked-move-hit-object (2026-12-24) — `hitAt`, where the body stood at that hit and what it was built from:
 * `[id, x, y]`. `id`: a static's Setup / GfxObj id, a room's EnvCell id, null for a server object or terrain. `x`, `y`:
 * m (0.01) from the origin of the landblock the server last had us in (`fromCell`). A place in the game world only.
 */
export type HitPlace = [objId: number | null, x: number, y: number];

/** What main.ts knows of a server object that blocked us. */
export interface Blocker { kind: 'creature' | 'player' | 'object'; dying: boolean; offM: number | null; wcid: number | null }
export type BlockerLookup = (guid: number) => Blocker | null;

/** A shorter loss is rounding, not a collision. */
const LOST_MIN_M = 0.001;
/** A body pressed on one blocker re-reads it this often. */
const REREAD_MS = 100;
const HIT_MAX_AGE_MS = 10_000;

/** The server object behind a creature obstacle's key (CreatureCollision `creature:<guid>:…`); null: not one. */
export function guidOfBlockerKey(key: number | string): number | null {
  if (typeof key !== 'string' || !key.startsWith('creature:')) return null;
  const guid = parseInt(key.slice(9), 10);
  return Number.isFinite(guid) ? guid >>> 0 : null;
}

export class LastHit {
  private key: number | string | null = null;
  private at = NaN;
  private readAt = NaN;
  private kind: HitKind = 'static';
  private blocker: Blocker | null = null;
  private objId: number | null = null;
  private x = NaN;
  private y = NaN;

  /**
   * One physics step of our own body. `key`: the collision source that stopped or turned it (DungeonCollision.blockedBy;
   * null: none); `lostM`: how much of the asked step it did not make; `sliding`: the step began with a sliding normal
   * from an earlier contact, along which the sweep turns it without testing the blocker again (OutdoorMovement
   * sweepTransition): the same hit goes on. `objId`: the DAT id behind `key` (DungeonCollision.sourceObjectId); `x`, `y`:
   * the body after the step (world m, x east / y north).
   */
  step(now: number, key: number | string | null, lostM: number, sliding: boolean, indoors: boolean, lookup: BlockerLookup | null, objId: number | null = null, x = NaN, y = NaN): void {
    if (key !== null) this.objId = objId;
    if (key !== null || lostM > LOST_MIN_M) { this.x = x; this.y = y; }
    if (key === null) {
      if (!(lostM > LOST_MIN_M)) return;
      if (sliding && this.key !== null) key = this.key;
      else {
        this.key = null;
        this.blocker = null;
        this.objId = null;
        this.kind = indoors ? 'cell' : 'terrain';
        this.at = now;
        return;
      }
    }
    this.at = now;
    if (key === this.key && now - this.readAt < REREAD_MS) return;
    const guid = guidOfBlockerKey(key);
    const seen = guid === null ? null : lookup?.(guid) ?? null;
    if (guid === null) { this.blocker = null; this.kind = typeof key === 'number' ? 'cell' : 'static'; }
    // Deleted since the first contact: keep what was read then.
    else if (seen || key !== this.key) { this.blocker = seen; this.kind = seen?.kind ?? 'object'; }
    this.key = key;
    this.readAt = now;
  }

  clear(): void { this.key = null; this.blocker = null; this.objId = null; this.x = NaN; this.y = NaN; this.at = NaN; this.readAt = NaN; }

  /** `hitAt` of the hit read() gives, in the frame of `cell`'s landblock; null without a hit or a cell. */
  place(now: number, cell: number | null): HitPlace | null {
    if (!(now - this.at <= HIT_MAX_AGE_MS) || cell === null || !Number.isFinite(this.x) || !Number.isFinite(this.y)) return null;
    const r100 = (v: number): number => Math.round(Math.max(-99_999, Math.min(99_999, v)) * 100) / 100 + 0;
    return [this.objId, r100(this.x - ((cell >>> 24) & 0xff) * 192), r100(this.y - ((cell >>> 16) & 0xff) * 192)];
  }

  read(now: number): HitEntry | null {
    if (!(now - this.at <= HIT_MAX_AGE_MS)) return null;
    const b = this.blocker;
    const off = b?.offM ?? null;
    return [
      Math.max(0, Math.round(now - this.at)), this.kind, b?.dying === true,
      off !== null && Number.isFinite(off) ? r10(off) : null,
      this.kind === 'player' || !b || b.wcid === null || !Number.isFinite(b.wcid) ? null : b.wcid >>> 0,
    ];
  }
}
