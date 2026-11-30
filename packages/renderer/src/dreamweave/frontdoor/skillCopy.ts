/**
 * DreamWeave front door: one-sentence skill descriptions for the creator's popover, by skill id.
 *
 * The catalog carries no descriptions. A sentence here is verbatim from the owner-approved design
 * (dw-frontdoor-design Creator1.dc.html) or from the owner's skill-copy draft (2026-11-29); a skill with no sentence
 * would carry its own name as a stand-in (none does now). Ids are the catalog's `rules.skills[].id` (the
 * retail skill ids); the trailing comment names the skill so a mismatch is visible in review.
 */
export const SKILL_COPY: Readonly<Record<number, string>> = Object.freeze({
  6: 'Dodge and parry melee attacks.', // Melee Defense
  7: 'Dodge arrows and thrown weapons.', // Missile Defense
  14: 'Lets you use magic items with higher lore requirements.', // Arcane Lore
  15: 'Resist hostile spells.', // Magic Defense
  16: 'Spend less mana on every spell.', // Mana Conversion
  18: 'Improve jewelry and other non-armor items with salvage.', // Item Tinkering
  19: 'See more detail when you examine other players and NPCs.', // Assess Person
  20: 'Talk your way past people and lower your threat.', // Deception
  21: 'Use healing kits on yourself and others.', // Healing
  22: 'Jump higher and farther.', // Jump
  23: 'Open locked chests and doors.', // Lockpick
  24: 'Run faster.', // Run
  27: 'See a monster\'s health, stats and weaknesses when you examine it.', // Assess Creature
  28: 'Improve weapons with salvage.', // Weapon Tinkering
  29: 'Improve armor with salvage.', // Armor Tinkering
  30: 'Improve wands, staves and orbs with salvage.', // Magic Item Tinkering
  31: 'Buffs your attributes and skills; weakens enemies.', // Creature Enchantment
  32: 'Buffs weapons and armor.', // Item Enchantment
  33: 'Heals, drains, protections and curses.', // Life Magic
  34: 'Damaging spells: bolts, streaks and arcs of every element.', // War Magic
  35: 'Strengthens your allegiance.', // Leadership
  36: 'Synergizes with Void/Summon abilities.', // Loyalty
  37: 'Craft arrows and bows.', // Fletching
  38: 'Brew potions and oils.', // Alchemy
  39: 'Cook food that restores you.', // Cooking
  40: 'Break items down for tinkering. Free for everyone.', // Salvaging
  41: 'Big two-handed weapons that hit several foes per swing.', // Two Handed Combat
  43: 'Dark damage-over-time and corruption spells.', // Void Magic
  44: 'Axes, maces and swords: hard-hitting one-handed weapons.', // Heavy Weapons
  45: 'Spears, staves and light blades: fast, steady damage.', // Light Weapons
  46: 'Daggers and quick blades. Rewards Coordination.', // Finesse Weapons
  47: 'Bows, crossbows and thrown weapons.', // Missile Weapons
  48: 'Use a shield to soak more damage.', // Shield
  49: 'Fight with a weapon in each hand.', // Dual Wield
  50: 'Hit harder while your fighting stance leaves you more open to hits.', // Recklessness
  51: 'Extra damage when attacking from behind.', // Sneak Attack
  52: 'Your attacks can blind, bleed or slow the enemy\'s defenses.', // Dirty Fighting
  54: 'Call creatures to fight beside you.', // Summoning
});

/** The skills that still carry their own name as a stand-in (the owner writes these): none now. */
export const SKILL_COPY_TODO: readonly number[] = Object.freeze([]);

/** The popover sentence for a skill: the copy above, else the skill's own name. */
export function skillDescription(id: number, name: string): string {
  return SKILL_COPY[id] ?? name;
}
