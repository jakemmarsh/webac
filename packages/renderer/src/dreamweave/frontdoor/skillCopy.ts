/**
 * DreamWeave front door: one-sentence skill descriptions for the creator's popover, by skill id.
 *
 * The catalog carries no descriptions. A sentence here is verbatim from the owner-approved design
 * (dw-frontdoor-design Creator1.dc.html); a skill the design does not cover carries its own name as a stand-in and
 * a `TODO(owner copy)` marker, and needs the owner's sentence. Ids are the catalog's `rules.skills[].id` (the
 * retail skill ids); the trailing comment names the skill so a mismatch is visible in review.
 */
export const SKILL_COPY: Readonly<Record<number, string>> = Object.freeze({
  6: 'Dodge and parry melee attacks.', // Melee Defense
  7: 'Dodge arrows and thrown weapons.', // Missile Defense
  14: 'Arcane Lore', // Arcane Lore - TODO(owner copy)
  15: 'Resist hostile spells.', // Magic Defense
  16: 'Spend less mana on every spell.', // Mana Conversion
  18: 'Item Tinkering', // Item Tinkering - TODO(owner copy)
  19: 'Assess Person', // Assess Person - TODO(owner copy)
  20: 'Talk your way past people and lower your threat.', // Deception
  21: 'Use healing kits on yourself and others.', // Healing
  22: 'Jump', // Jump - TODO(owner copy)
  23: 'Open locked chests and doors.', // Lockpick
  24: 'Run', // Run - TODO(owner copy)
  27: 'Assess Creature', // Assess Creature - TODO(owner copy)
  28: 'Weapon Tinkering', // Weapon Tinkering - TODO(owner copy)
  29: 'Armor Tinkering', // Armor Tinkering - TODO(owner copy)
  30: 'Magic Item Tinkering', // Magic Item Tinkering - TODO(owner copy)
  31: 'Buffs your attributes and skills; weakens enemies.', // Creature Enchantment
  32: 'Buffs weapons and armor.', // Item Enchantment
  33: 'Heals, drains, protections and curses.', // Life Magic
  34: 'Damaging spells: bolts, streaks and arcs of every element.', // War Magic
  35: 'Strengthens your allegiance.', // Leadership
  36: 'Loyalty', // Loyalty - TODO(owner copy)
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
  50: 'Recklessness', // Recklessness - TODO(owner copy)
  51: 'Extra damage when attacking from behind.', // Sneak Attack
  52: 'Dirty Fighting', // Dirty Fighting - TODO(owner copy)
  54: 'Call creatures to fight beside you.', // Summoning
});

/** The skills that still carry their own name as a stand-in (the owner writes these). */
export const SKILL_COPY_TODO: readonly number[] = Object.freeze([14, 18, 19, 22, 24, 27, 28, 29, 30, 36, 50, 52]);

/** The popover sentence for a skill: the copy above, else the skill's own name. */
export function skillDescription(id: number, name: string): string {
  return SKILL_COPY[id] ?? name;
}
