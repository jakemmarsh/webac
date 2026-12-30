/**
 * Why a routine under attack isn't attacking, when it is busy with something else at every step
 * (BUG.routine-heal-lock-silent, 2026-12-29): a mage under 3-4 monsters with Recharge-Norm-HitP at 88 healed on every
 * pass for about 90 s, never cast a bolt, ran out of mana and died, and neither the log's notices nor ac_routine
 * action=watch said so. Healing before attacking is VirindiTank's order (docs/vtank-macro-behavior.md §2, §3: the
 * recharge and BuffSelfNormal rules stand above Attack), so what the routine does stays; this only counts it.
 *
 * One count for everything that can hold the attack up: recharges, a fellow's, rebuffs, debuffs, weapon and stance
 * changes, orders that were refused, anything else. A stand with nothing done at all is RoutineEngine.watchCombatIdle's.
 */

/** What a step is to the count; `attack`: an attack order (a swing, a shot, a damaging spell). */
export type StarveKind = 'attack' | 'recharge' | 'buff' | 'debuff' | 'switch' | 'refused' | 'other';

/** The setting (or the rule) whose mark a recharge was for. */
export interface RechargeMark {
  vital: 'health' | 'stamina' | 'mana';
  /** The setting's name, or a rule's. */
  setting: string;
  /** Its value (percent). */
  level: number;
  /** What the vital was when this was planned (percent). */
  was?: number;
  /** The fellow recharged (the Helper), by name. */
  fellow?: string;
  /** `setting` is a rule of the profile, not a setting. */
  rule?: boolean;
}

/** A step that ended, as counted. */
export interface StarveStep {
  kind: Exclude<StarveKind, 'attack'>;
  mark?: RechargeMark;
  /** What to do about it, for the kinds without a mark (or what the refusal said). */
  advice: string;
  /** When it began. */
  at: number;
}

/** Said after this many such steps running, over at least STARVE_MIN_MS… */
export const STARVE_STEPS = 6;
export const STARVE_MIN_MS = 10_000;
/** …or after this long, with at least STARVE_FEW of them. */
export const STARVE_MS = 20_000;
export const STARVE_FEW = 3;
/** Not said again within this, however the stretches fall. */
export const STARVE_SAY_MS = 60_000;
/** With none counted for this long (nothing on you, or nothing done) the stretch is over: the next step begins another. */
export const STARVE_GAP_MS = 10_000;

const NOUN: Record<StarveStep['kind'], [one: string, many: string]> = {
  recharge: ['recharge', 'recharges'], buff: ['buff', 'buffs'], debuff: ['debuff', 'debuffs'],
  switch: ['weapon or stance change', 'weapon or stance changes'], refused: ['attack that did not go out', 'attacks that did not go out'], other: ['other step', 'other steps'],
};

/** What stands in the attack's way, and what makes room for it. */
function advice(s: StarveStep): string {
  const m = s.mark;
  if (!m) return s.advice;
  const was = m.was !== undefined ? ` (${m.was}% at the last one)` : '';
  const whose = m.fellow ? `${m.fellow}'s ${m.vital}` : m.vital;
  return m.rule
    ? `Your rule "${m.setting}" comes before attacking while ${whose} is under ${m.level}%${was}. Lower that to make room to attack, or leave the fight.`
    : `Restoring ${whose} comes before attacking while it is under ${m.setting}=${m.level}${was}. Lower that to make room to attack, or leave the fight.`;
}

export class AttackStarve {
  private steps: StarveStep[] = [];
  private last = -Infinity;
  private saidAt = -Infinity;

  /** An attack went out, or the run is held: the stretch is over. */
  end(): void { this.steps = []; }
  /** A new run: nothing said yet. */
  clear(): void { this.end(); this.saidAt = -Infinity; }

  /** A step that was no attack ended at `now`, monsters on you: the notice's text when it is time for it, else null. */
  add(step: StarveStep, now: number, on: string, vitals: string): string | null {
    if (step.at - this.last > STARVE_GAP_MS) this.end();
    this.last = now;
    this.steps.push(step);
    const n = this.steps.length, ms = now - this.steps[0].at;
    if (!((n >= STARVE_STEPS && ms >= STARVE_MIN_MS) || (n >= STARVE_FEW && ms >= STARVE_MS)) || now - this.saidAt < STARVE_SAY_MS) return null;
    this.saidAt = now;
    const count = new Map<StarveStep['kind'], number>();
    for (const s of this.steps) count.set(s.kind, (count.get(s.kind) ?? 0) + 1);
    const did = [...count].sort((a, b) => b[1] - a[1]).map(([k, c]) => `${c} ${NOUN[k][c === 1 ? 0 : 1]}`).join(', ');
    // The commonest cause, as last seen (its value may have been changed on the way).
    const key = (s: StarveStep): string => `${s.kind}|${s.mark?.setting ?? ''}`;
    const by = new Map<string, { n: number; s: StarveStep }>();
    for (const s of this.steps) by.set(key(s), { n: (by.get(key(s))?.n ?? 0) + 1, s });
    const top = [...by.values()].sort((a, b) => b.n - a.n)[0].s;
    return `No attack in ${Math.round(ms / 1000)} s with ${on}: ${did}. ${vitals}. ${advice(top)}`;
  }
}
