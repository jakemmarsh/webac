/**
 * BUG.step-up-needs-long-frame — a step up is decided over retail's update, not over our frame.
 *
 * Retail moves every object, the player included, once 1/30 s or more has built up: CPhysics::UseTime @ 00509950
 * compares the time since its last run with MIN_QUANTUM, then update_object @ 00515d10 integrates all of it (up to
 * MAX_QUANTUM 0.2 s a step; nothing over HUGE_QUANTUM 2 s) as ONE transition, and nothing is drawn in between. The 1999
 * client does the same (0x00443d60, 0x004342d0). A step up needs the body to reach far enough over the ledge in that one
 * transition to stand on it, so its length decides: 0.13 m climbs a 0.8 m plinth that 0.07 m does not, in retail's own
 * code. We move once a frame (PhysicsQuantum.ts), so at 120 Hz the body stood before ledges retail climbs.
 *
 * The body still moves every frame. When a frame's move is held, and 1/30 s has built up since this quantum began, the
 * transition retail would have made is made as well: from where the body was when the quantum began, over the whole of
 * what the commands asked for since. It is kept only when it climbs and gets farther that way than the frames did. So
 * the body never gains distance (at most the asked distance from the quantum's start), an unheld move is untouched, and
 * nothing passes that retail's own step of that length would not.
 *
 * Why not retail's quantum itself: drawn at 30 Hz it judders on a 60-144 Hz screen, and drawn between two updates it
 * lags the keys by one. Redoing the quantum from its start each frame pushes the body at a wall and pulls it back 30
 * times a second, since a transition that ends in a head-on hit gives up its whole length.
 */
import { MIN_QUANTUM } from '@ac/shared';

/** The quantum the body is in: where it began and what was asked since. One per mover, kept across frames. */
export interface QuantumState {
  open: QuantumStart | null;
}

interface QuantumStart {
  x: number; z: number; floorY: number; inDungeon: boolean;
  slidingNormal: { x: number; z: number } | null;
  /** Asked for since (m), and the time it took (s). */
  askX: number; askZ: number; seconds: number;
  /** Where the last frame left the body: anything else that moves it starts a new quantum. */
  atX: number; atZ: number;
}

export const newQuantum = (): QuantumState => ({ open: null });

/** What a transition leaves on its collider and mover; put back when the quantum's step is not kept. */
interface MoveMarks {
  lastStepUp?: number;
  collisionNormal?: { x: number; z: number } | null;
  blockedBy?: unknown;
  lastShellCell?: unknown;
}

type Slide = { slidingNormal: { x: number; z: number } | null };

/** A move this much shorter than asked was held, m. */
const HELD_M = 0.001;

/**
 * One grounded frame of (dx, dz) from `at`. `move` is the body's transition: it returns where it ends and leaves its
 * marks on `marks` and `slide`.
 */
export function moveInQuantum<R extends { x: number; z: number }>(
  q: QuantumState, slide: Slide, marks: MoveMarks,
  at: { x: number; z: number; floorY: number; inDungeon: boolean }, dx: number, dz: number, dt: number,
  move: (from: { x: number; z: number; floorY: number }, dx: number, dz: number) => R,
): R {
  let o = q.open;
  if (!o || o.atX !== at.x || o.atZ !== at.z || o.inDungeon !== at.inDungeon) {
    o = { x: at.x, z: at.z, floorY: at.floorY, inDungeon: at.inDungeon, slidingNormal: slide.slidingNormal, askX: 0, askZ: 0, seconds: 0, atX: at.x, atZ: at.z };
  }
  const single = o.seconds === 0;
  let r = move(at, dx, dz);
  o.askX += dx; o.askZ += dz; o.seconds += dt;
  if (o.seconds < MIN_QUANTUM) {
    o.atX = r.x; o.atZ = r.z;
    q.open = o;
    return r;
  }
  q.open = null; // the next frame begins a new one
  if (single) return r; // a frame this long is retail's update already
  const ask = Math.hypot(o.askX, o.askZ);
  if (ask === 0) return r;
  const along = (p: { x: number; z: number }): number => ((p.x - o.x) * o.askX + (p.z - o.z) * o.askZ) / ask;
  const got = along(r);
  if (ask - got <= HELD_M) return r;
  const after = { lastStepUp: marks.lastStepUp, collisionNormal: marks.collisionNormal, blockedBy: marks.blockedBy, lastShellCell: marks.lastShellCell, sliding: slide.slidingNormal };
  slide.slidingNormal = o.slidingNormal;
  marks.lastStepUp = 0;
  const whole = move(o, o.askX, o.askZ);
  if ((marks.lastStepUp ?? 0) > 0 && along(whole) > got + HELD_M) return whole;
  slide.slidingNormal = after.sliding;
  marks.lastStepUp = after.lastStepUp;
  marks.collisionNormal = after.collisionNormal;
  if ('blockedBy' in marks) marks.blockedBy = after.blockedBy;
  if ('lastShellCell' in marks) marks.lastShellCell = after.lastShellCell;
  return r;
}
