/**
 * TELEM.unasked-move-stood-why — why our own body stood while its movement commands asked it to move.
 *
 * OBS.ac1999-blips-after-portal (local repro 2026-12-22): with forward held through a teleport the arrival's
 * MoveToState reports forward, as retail's does (controllers/PlayerTeleported.ts), and the body should run on once
 * the server un-hides it. In the repro it stood for 5 s while the AC1999 server ran its copy 39 m, and nothing sent
 * said why. Each frame main.ts names the one thing that kept the body still (`stoodCause`) or says it moved / was
 * not asked to; a run of such frames is a streak, and the last streak of 300 ms or more travels with
 * `portal_unasked_move` as `stood` / `stoodMs` / `stoodAgo`.
 *
 * The causes, in the order they are tested:
 * - `h` the server has the body Hidden (the portal-space hold);
 * - `g` the portal-space gate holds the frame for the destination's cells;
 * - `q` the frame integrated no physics step (its time was outside the physics quantum: over 2 s, or too short);
 * - `d` dead;
 * - `a` in the air (the jump's momentum moves the body, not the commands);
 * - `m` a server MoveTo drives the body;
 * - `z` the sequence gave no offset (the motion the commands ask for is not the one playing);
 * - `c` collision took the whole step.
 *
 * TELEM.unasked-move-sequence (BUG.forward-held-body-stands): `z` names no culprit, so a `z` streak also keeps what the
 * sequence was playing and had queued (CharacterAnimController.describeMotion), read once, 1 s into the streak, as
 * `stoodSeq`, and again as it stood in the streak's last `z` frame (`stoodSeqEnd`).
 */
export const STOOD_CAUSES = ['h', 'g', 'q', 'd', 'a', 'm', 'z', 'c'] as const;
export type StoodCause = typeof STOOD_CAUSES[number];
/** `stood` on the wire: cause letter + its ms, largest first (the bridge checks the same pattern). */
export const STOOD_CODE = /^(?:[hgqdamzc]\d{1,6}){1,8}$/;
/** A streak shorter than this is a key press's first frames, not a stand. */
export const STOOD_MIN_MS = 300;

/** How long a `z` streak runs before its sequence is read. */
export const STOOD_SEQ_AT_MS = 1000;
/** `stoodSeq` / `stoodSeqEnd` on the wire (the bridge checks the same pattern). */
export const STOOD_SEQ_CODE = /^[-0-9a-z:@,/+*]{1,240}$/;

export interface StoodFrame {
  hidden: boolean;
  gate: boolean;
  /** Physics steps the frame integrated. */
  steps: number;
  dead: boolean;
  airborne: boolean;
  moveTo: boolean;
  /** The commands moved the body before collision in at least one step. */
  inputMoved: boolean;
}

export function stoodCause(f: StoodFrame): StoodCause {
  if (f.hidden) return 'h';
  if (f.gate) return 'g';
  if (f.steps === 0) return 'q';
  if (f.dead) return 'd';
  if (f.airborne) return 'a';
  if (f.moveTo) return 'm';
  return f.inputMoved ? 'c' : 'z';
}

interface Streak { ms: Map<StoodCause, number>; total: number; endedAt: number | null; seq: string | null; seqEnd: string | null }
export interface StoodReading { stood: string | null; stoodMs: number | null; stoodAgo: number | null; stoodSeq: string | null; stoodSeqEnd: string | null }

export class StandLedger {
  private cur: Streak | null = null;
  private kept: Streak | null = null;

  /** One frame: the cause the body stood for though asked to move, or null (it moved, or was not asked to). */
  frame(cause: StoodCause | null, dtMs: number, now: number, sequence?: () => string): void {
    if (cause === null) {
      if (this.cur) {
        if (this.cur.total >= STOOD_MIN_MS) { this.cur.endedAt = now; this.kept = this.cur; }
        this.cur = null;
      }
      return;
    }
    if (!(dtMs > 0) || !Number.isFinite(dtMs)) return;
    this.cur ??= { ms: new Map(), total: 0, endedAt: null, seq: null, seqEnd: null };
    this.cur.ms.set(cause, (this.cur.ms.get(cause) ?? 0) + dtMs);
    this.cur.total += dtMs;
    if (cause !== 'z' || !sequence || this.cur.total < STOOD_SEQ_AT_MS) return;
    this.cur.seqEnd = sequence();
    this.cur.seq ??= this.cur.seqEnd;
  }

  /** The streak running now (once it is long enough), else the last one that ended. */
  read(now: number): StoodReading {
    const s = this.cur && this.cur.total >= STOOD_MIN_MS ? this.cur : this.kept;
    if (!s) return { stood: null, stoodMs: null, stoodAgo: null, stoodSeq: null, stoodSeqEnd: null };
    const cap = (n: number): number => Math.min(999_999, Math.max(0, Math.round(n)));
    const stood = [...s.ms.entries()].sort((a, b) => b[1] - a[1]).map(([c, ms]) => `${c}${cap(ms)}`).join('');
    return { stood, stoodMs: cap(s.total), stoodAgo: s.endedAt === null ? 0 : Math.max(0, Math.round(now - s.endedAt)), stoodSeq: s.seq, stoodSeqEnd: s.seqEnd };
  }
}
