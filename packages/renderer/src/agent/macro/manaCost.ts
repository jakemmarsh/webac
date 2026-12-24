/**
 * What a cast takes from your mana: the one rule the automation judges mana by (a list of casts, a repeat, the restore
 * hints, the macro's wait after a refusal and its Stamina to Mana). The spell table's cost is only the most a cast takes;
 * both server families roll Mana Conversion against it at each cast and refuse one whose roll comes out over your mana:
 *  - ACE: Creature_Magic.cs CalculateManaUsage / GetManaCost, difficulty max(power, 25) (SpellProperties.PowerMod). A bane
 *    or Impenetrability on yourself adds the spell's ManaMod per worn piece, a fellowship spell per fellow, before the roll.
 *  - The GDLE family (AC1999 included): SpellcastingManager.cpp GenerateManaCost, SkillChecks.cpp GetManaCost, difficulty
 *    50 + power; the pieces after a bane's first are charged as they go on and never refuse the cast.
 * The roll: chances p1 (against half the difficulty) and p2 (the whole), one luck l for both; each roll r under its p
 * multiplies the cost by 1 - (p - r*l).
 */
import { skillChance, type ServerFamily } from './rechargePlan.js';

/** ACE SpellFlags.IgnoresManaConversion. */
const IGNORES_MANA_CONVERSION = 0x800;
/** ACE SpellFlags.FellowshipSpell. */
const FELLOWSHIP_SPELL = 0x2000;
/** ACE MagicSchool.ItemEnchantment, and SpellCategory ArmorValueRaising .. AcidicResistanceLowering. */
const ITEM_SCHOOL = 3, ARMOR_CATEGORY_FIRST = 160, ARMOR_CATEGORY_LAST = 189;

export interface ManaCost {
  /** The most it can take (no Mana Conversion roll made). */
  most: number;
  /** What it takes on average. */
  expected: number;
  /** The least it can take: with less mana than this the server always refuses it. */
  least: number;
}

export interface ManaCostInput {
  spell: { baseMana?: number; manaMod?: number; power: number; bitfield: number; school: number; category: number };
  /** Your buffed Mana Conversion; 0 untrained (neither family lets an untrained one save mana). */
  manaConversion: number;
  server: ServerFamily;
  /** Cast on yourself: the armor, clothing and shield pieces you wear. */
  wornPieces?: number;
  /** Fellows in your fellowship, you included. */
  fellows?: number;
}

/** The cost of one cast, or null when the spell table gives none. */
export function manaCost(i: ManaCostInput): ManaCost | null {
  const { spell } = i;
  if (spell.baseMana === undefined) return null;
  let most = spell.baseMana;
  if (i.server === 'ace') {
    if (spell.school === ITEM_SCHOOL && spell.category >= ARMOR_CATEGORY_FIRST && spell.category <= ARMOR_CATEGORY_LAST) most += (spell.manaMod ?? 0) * (i.wornPieces ?? 0);
    else if (spell.bitfield & FELLOWSHIP_SPELL) most += (spell.manaMod ?? 0) * (i.fellows ?? 1);
  }
  if (i.manaConversion <= 0 || most <= 1 || (i.server === 'ace' && spell.bitfield & IGNORES_MANA_CONVERSION)) return { most, expected: most, least: most };
  const difficulty = i.server === 'ace' ? Math.max(spell.power, 25) : 50 + spell.power;
  const p1 = skillChance(i.manaConversion, Math.trunc(difficulty / 2)), p2 = skillChance(i.manaConversion, difficulty);
  // One roll leaves 1 - p²(1 - l/2) of the cost on average; the mean over l of the two multiplied.
  const a = p1 * p1, b = p2 * p2;
  return {
    most,
    expected: Math.max(1, Math.round(most * (1 - 0.75 * (a + b) + (7 / 12) * a * b))),
    least: Math.max(1, Math.floor(most * (1 - p1) * (1 - p2))),
  };
}
