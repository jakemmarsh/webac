/**
 * Your own damage lines, as each era's server and client word them (AGENT.zero-damage-stop, 2026-12-20).
 *
 * - A weapon hit is built by the client from the AttackerNotification, the same in every era (CombatDialog
 *   formatAttackerChat, ClientCombatSystem::HandleAttackerNotificationEvent @ 0x0056b420): "You scratch Drudge for 0
 *   points of slashing damage!", after "Critical hit!  " / "Sneak Attack! " / "Recklessness! ".
 * - A spell hit is the server's own text, the same shape on all three families: ACE and ClassicACE
 *   (SpellProjectile.cs DamageTarget: "{Critical hit! }{Overpower! }{Sneak Attack! }You {verb} {target} for {amount}
 *   points with {spell}."), GDLE and the AC1999 server (WeenieObject.cpp: "%sYou %s %s for %d points with %s.").
 * Both are sent for a hit that did 0 (ACE Player_Combat.cs sends the notification for any hit not evaded while the
 * target lives; the spell line has no damage test), so a target immune to an element reads "for 0 points" every time.
 * A resist ("X resists your spell") and an evade are other lines and are not hits.
 *
 * The verb is the damage type's (ACE Strings.GetAttackVerb, GDLE CombatSystem::InqCombatHitAdjectives: one table,
 * shared/CombatDialog), so a spell line names its element by it; a weapon line carries the type word itself.
 */
import { appraisalDamageTypeToString, combatVerbDamageType } from '@ac/shared';

export interface OwnHit {
  verb: string;
  target: string;
  damage: number;
  /** A spell hit: the spell's name as the server wrote it. */
  spell?: string;
  /** The damage type as a lower-case word ("fire", "slashing", "electrical"); '' when the line does not say. */
  element: string;
}

/** A chat line of yours that landed damage (0 included), or null. Takes the event's "(combat) " prefix or none. */
export function parseOwnHitLine(text: string): OwnHit | null {
  const t = text.replace(/^\([a-z]+\) /i, '').trim().replace(/^(?:[A-Z][\w ]*!\s+)+/, '');
  const m = /^you (\w+) (.+?) for ([\d,]+) points? (?:of (?:([\w/]+) )?damage\b|with (.+?)[.!](?:\s|$))/i.exec(t);
  if (!m) return null;
  const verb = m[1].toLowerCase();
  const byVerb = combatVerbDamageType(verb);
  const element = (m[4] ?? (byVerb !== null ? appraisalDamageTypeToString(byVerb) : '')).toLowerCase();
  return { verb, target: m[2], damage: Number(m[3].replace(/,/g, '')), ...(m[5] !== undefined ? { spell: m[5] } : {}), element };
}

/**
 * Hits for 0 in a row on one target (any damage above 0 starts the count again: one 0 among real hits, a weak blow
 * rounded down against heavy armour, is not immunity).
 */
export class ZeroHitRun {
  run = 0;
  /** Hits that did damage since the count began. */
  damaging = 0;
  element = '';
  note(hit: OwnHit): void {
    if (hit.damage > 0) { this.run = 0; this.damaging++; return; }
    this.run++;
    if (hit.element) this.element = hit.element;
  }
}

/** Hits for 0 in a row that end a repeat cast, and that an attack order warns at. */
export const ZERO_HITS_TO_STOP = 2;
/** Weapon hits for 0 in a row, with none that did damage in the order, that end an attack. */
export const ZERO_HITS_TO_STOP_ATTACK = 4;
