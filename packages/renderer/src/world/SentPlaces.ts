/**
 * Where the server was lately told the player is (BUG.attacker-reach-while-running, 2026-12-26). A run tells it about
 * once a second (MovementSync shouldSendPositionEvent), and between two messages ACE keeps a player who is no PK at the
 * last one: AutonomousPosition and MoveToState both set RequestedLocation (GameActionAutonomousPosition.cs,
 * GameActionMoveToState.cs), and only a PK's body is run on (Player_Tick.cs FastTick). So the monsters after a runner
 * stand beside a place the runner has left.
 *
 * Server frame metres: landblock × 192 + the cell-local offset, x east, y north, z up, so a landblock line changes
 * nothing. A placement by the server (a teleport, a forced position) forgets what was sent before it: a dungeon's frame
 * can lie over the land it was entered from.
 */
export interface SentPlace { x: number; y: number; z: number; agoMs: number }

/**
 * A place counts for this long (ms), newer ones or not. The swing was judged against one when it began; its motion, its
 * line and the newer positions cross on the way, and a monster stuck to its target moves on without a word (ACE
 * Monster_Tick.cs UpdatePosition(false)). Measured on a local ACE at 14 m/s: at the swing motion the rat stood 1 to 2 m
 * from a place 0.5 to 2 s old, and its line comes up to 0.4 s after that.
 */
export const SENT_PLACE_MS = 3_000;

export class SentPlaces {
  private places: Array<{ x: number; y: number; z: number; at: number }> = [];

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** A position went out, in an AutonomousPosition or a MoveToState (MovementSync.onPositionSent). */
  sent(p: { x: number; y: number; z: number }): void {
    this.places.push({ x: p.x, y: p.y, z: p.z, at: this.now() });
    this.drop();
  }

  /** The server put the player at `p`: it has them there until the next position goes out. */
  placed(p: { x: number; y: number; z: number }): void {
    this.places = [];
    this.sent(p);
  }

  /** A new session. */
  clear(): void { this.places = []; }

  /** The places of the last SENT_PLACE_MS, newest first; the newest one whatever its age. */
  recent(): SentPlace[] {
    this.drop();
    const now = this.now();
    return this.places.map((p) => ({ x: p.x, y: p.y, z: p.z, agoMs: Math.max(0, now - p.at) })).reverse();
  }

  private drop(): void {
    const now = this.now();
    while (this.places.length > 1 && now - this.places[0].at > SENT_PLACE_MS) this.places.shift();
  }
}
