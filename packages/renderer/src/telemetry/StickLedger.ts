/**
 * TELEM.unasked-move-stick (2026-12-29) — was our body being pulled to a target, or running on a key the server never
 * heard of again, when the server forced a position?
 *
 * AC1999, trace 7f66595cfc9217a2: a body went ~12 m at 20 m/s in the second after a server's charge arrived. That is
 * the sticky hold's speed (controllers/PlayerSticky.ts), but nothing sent said the hold was on, or where its target
 * was. Nothing here changes what the body does or what is sent to the game server.
 */

/** What began the hold: a MoveTo with the Sticky flag that arrived, or a melee swing's type 0 movement. */
export const STICK_SOURCES = ['arrival', 'swing'] as const;
export type StickSource = typeof STICK_SOURCES[number];
/**
 * What let go: the era's timeout; a finished action; the server's next movement of our body; a new MoveTo / TurnTo;
 * the target gone from the world, or teleported; our own teleport; death; leaving the world.
 */
export const STICK_ENDS = ['timeout', 'action_done', 'server_motion', 'new_move', 'target_gone', 'target_teleported', 'teleport', 'death', 'left_world'] as const;
export type StickEnd = typeof STICK_ENDS[number];

/** `[source, ms since it began, ms since it ended, why, m our body moved in it, m body to our copy of the target, m that copy to the target's last server place, ms since that place]`. */
export type StickEntry = [
  source: StickSource, ms: number, endMs: number | null, end: StickEnd | null, movedM: number,
  targetM: number | null, targetOffM: number | null, targetMs: number | null,
];
/** `[ms, m]`: a run resumed by itself after a server motion. */
export type ResumeEntry = [ms: number, movedM: number];

/** Our copy of an object and the last place the server gave for it (ServerObjectManager.placesOf; x east, y north, m). */
export interface TargetPlaces { x: number; y: number; server: { x: number; y: number; at: number } | null }

const AGE_MAX = 86_400_000;
const age = (now: number, t: number): number => Math.min(AGE_MAX, Math.max(0, Math.round(now - t)));
const r10 = (v: number): number => Math.round(Math.min(99_999, v) * 10) / 10;

export class StickLedger {
  private source: StickSource | null = null;
  private guid = 0;
  private began = 0;
  private endedAt: number | null = null;
  private end: StickEnd | null = null;
  private stickM = 0;
  private resumedAt: number | null = null;
  private resumeM = 0;
  /** The body at the last frame; NaN: not known, or placed since. */
  private x = NaN;
  private y = NaN;

  stick(source: StickSource, guid: number, now: number): void {
    this.source = source;
    this.guid = guid;
    this.began = now;
    this.endedAt = null;
    this.end = null;
    this.stickM = 0;
  }
  unstick(why: StickEnd, now: number): void {
    if (this.source === null || this.end !== null) return;
    this.end = why;
    this.endedAt = now;
  }
  resume(now: number): void { this.resumedAt = now; this.resumeM = 0; }
  resumeOver(): void { this.resumedAt = null; }

  /** Every frame, after the body moved: numbers only, nothing allocated. */
  bodyAt(x: number, y: number): void {
    const m = Math.hypot(x - this.x, y - this.y);
    if (m > 0) { // false for NaN
      if (this.source !== null && this.end === null) this.stickM += m;
      if (this.resumedAt !== null) this.resumeM += m;
    }
    this.x = x;
    this.y = y;
  }
  /** The server placed the body: the jump is not a move of its own. */
  placed(): void { this.x = NaN; this.y = NaN; }
  clear(): void { this.source = null; this.end = null; this.resumedAt = null; this.placed(); }

  readResume(now: number): ResumeEntry | null {
    return this.resumedAt === null ? null : [age(now, this.resumedAt), r10(this.resumeM)];
  }
  readStick(now: number, places: ((guid: number) => TargetPlaces | null) | undefined): StickEntry | null {
    if (this.source === null) return null;
    let t: TargetPlaces | null = null;
    try { t = places?.(this.guid) ?? null; } catch { /* telemetry only */ }
    const m = (ax: number, ay: number, bx: number, by: number): number | null => {
      const d = Math.hypot(ax - bx, ay - by);
      return Number.isFinite(d) ? r10(d) : null;
    };
    return [
      this.source, age(now, this.began), this.endedAt === null ? null : age(now, this.endedAt), this.end, r10(this.stickM),
      t ? m(this.x, this.y, t.x, t.y) : null, t?.server ? m(t.x, t.y, t.server.x, t.server.y) : null, t?.server ? age(now, t.server.at) : null,
    ];
  }
}
