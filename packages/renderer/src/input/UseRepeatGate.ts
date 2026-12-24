/**
 * ItemHolder::UseObject's repeat gate (@ 00588a80, m_timeLastUsed): a use within 0.2 s of the last one is ignored, with
 * no line. It stops a player's double press; an agent's or routine's next use is a different one, and was lost to it: a
 * corpse closed by using it, then the scroll it held read at once, stood 10 s for an answer to a use never sent
 * (BUG.agent-use-lost-to-repeat-gate, JawnTide 2026-12-24). So those wait the gate out ({@link whenOpen}).
 */
export const USE_REPEAT_SECONDS = 0.2;

export class UseRepeatGate {
  private last = -Infinity;
  /** When the last use {@link whenOpen} let through or put off is due (s). */
  private due = -Infinity;
  constructor(
    private readonly nowSec: () => number = () => performance.now() / 1000,
    private readonly later: (f: () => void, ms: number) => void = (f, ms) => { setTimeout(f, ms); },
  ) {}

  /** A use now: true and noted when the gate lets it through, false (nothing noted) when it is too soon. */
  pass(): boolean {
    const now = this.nowSec();
    if (now < this.last + USE_REPEAT_SECONDS) return false;
    this.last = now;
    return true;
  }

  /** Send now when the gate is open, else as soon as it opens; uses put off keep their order, a gate apart. */
  whenOpen(send: () => void): void {
    const now = this.nowSec();
    const at = Math.max(now, this.last + USE_REPEAT_SECONDS, this.due + USE_REPEAT_SECONDS);
    this.due = at;
    if (at <= now) { send(); return; }
    // A timer can fire a hair early: 10 ms past the gate.
    this.later(send, Math.ceil((at - now) * 1000) + 10);
  }
}
