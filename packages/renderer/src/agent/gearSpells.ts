/**
 * Whether a worn item's own spells are at work, read from the item (its appraisal) and from you (your enchantments), as
 * a player reads the examine window against the effects windows (BUG.agent-gear-spells-off-unsaid). The server's "Your X
 * is out of Mana." line is one moment in the chat; what it did lasts until the item is wielded again.
 *
 * Facts it stands on:
 * - ACE and the GDL family turn an item's spells on together, on a wield (Player_Inventory.TryActivateSpells), and off
 *   together when its mana is gone (Player_Tick.HandleManaDepleted). So one spell surely from the item means they are on.
 * - Creature and life spells go on the wearer with no time limit (duration -1); item spells go on the item, or on the
 *   wearer for the weapon auras (Creature_Magic.CreateItemSpell, Spell.HasItemCategory).
 * - The appraisal's spell book also holds the item's cast-on-use spell (SpellDID) and its proc (ProcSpell), which are
 *   never "on" (AppraiseInfo.BuildSpells), and only an armor piece's or a weapon's lists the spells on the item
 *   (AppraiseInfo.BuildArmor / BuildWeapon → AddEnchantments), the strongest of each category alone.
 * - The GDL family lists none on the item, only which figures are enchanted (ownFigures.spellsOnItem); AC1999 sends
 *   spell names with no ids, so nothing can be told there.
 */
import { PropertyDataId } from '@ac/shared';
import { itemSpellMarked, spellsOnItem, type FigureSource } from './ownFigures.ts';

/** What of an appraisal the reading needs (itemRecord.ts AgentAppraisal). */
export type SpellExam = FigureSource & { int: Record<number, number>; did?: Record<number, number>; failed?: boolean };
/** One of your enchantments: `remaining` below 0 has no time limit (an item's). */
export interface OnYou { spellId?: number; remaining: number }
export type SpellRows = { spells: ReadonlyMap<number, { category: number; school: number; bitfield: number; power: number; duration?: number }> } | null | undefined;

/** ACE SpellFlags.Beneficial, MagicSchool.ItemEnchantment, ItemMaxMana, ResistMagic (9999: unenchantable). */
const BENEFICIAL = 0x4, ITEM_SCHOOL = 3, ITEM_MAX_MANA = 108, RESIST_MAGIC = 36, UNENCHANTABLE = 9999;
/** ItemTypes whose appraisal lists the spells on them (melee weapon, armor, clothing, missile weapon, caster). */
const LISTS_ITS_SPELLS = 0x1 | 0x2 | 0x4 | 0x100 | 0x8000;

/** The item's spells a wield turns on, and which of them show nowhere: not on it, not on you, and no equal or stronger of the category. */
export function itemSpells(d: SpellExam, you: readonly OnYou[], table: SpellRows): { own: number[]; off: number[] } {
  const notWorn = new Set([d.did?.[PropertyDataId.Spell], d.did?.[PropertyDataId.ProcSpell]]);
  const own = [...new Set(d.spellIds ?? [])].filter((id) => !notWorn.has(id));
  const at = new Set([...spellsOnItem(d), ...you.map((e) => e.spellId).filter((x): x is number => x !== undefined)]);
  // The server lists only the strongest spell of each category (ACE EnchantmentManager.GetEnchantments, top layer): the
  // item's own Bane under your stronger one is on, and unlisted.
  const over = (id: number): boolean => {
    const s = table?.spells.get(id);
    return !!s && [...at].some((x) => { const o = table!.spells.get(x); return !!o && o.category === s.category && o.power >= s.power; });
  };
  return { own, off: own.filter((id) => !at.has(id) && !over(id)) };
}

/**
 * Are the worn item's spells on? 'unknown' whenever the appraisal can't tell: no mana pool, a failed roll, a spell the
 * table does not know, only procs or harmful spells, or every missing one covered by a spell as strong. `elsewhere`: the
 * spell is another worn item's too, so its being on you says nothing of this one. `yours`: you cast
 * that spell on the item, so its being there says nothing either. `lists`: the server lists the spells
 * on an item (ACE), against marking its figures (the GDL family).
 */
export function gearSpellState(o: { d: SpellExam; itemType: number; you: readonly OnYou[]; table: SpellRows; elsewhere: (id: number) => boolean; yours?: (id: number) => boolean; lists: boolean }): { state: 'on' | 'off' | 'unknown'; off: number[] } {
  const unknown = { state: 'unknown' as const, off: [] };
  const { d, table } = o;
  if (!table || d.failed || !((d.int[ITEM_MAX_MANA] ?? 0) > 0)) return unknown;
  const { own, off } = itemSpells(d, o.you, table);
  if (!own.length || own.some((id) => !table.spells.has(id))) return unknown;
  const worn = new Set(own.filter((id) => { const s = table.spells.get(id)!; return (s.bitfield & BENEFICIAL) !== 0 && (s.duration ?? 0) > 0; }));
  const onItem = new Set(spellsOnItem(d));
  const lasting = new Set(o.you.filter((e) => e.remaining < 0).map((e) => e.spellId));
  if ([...worn].some((id) => (onItem.has(id) && !o.yours?.(id)) || (lasting.has(id) && !o.elsewhere(id)))) return { state: 'on', off: [] };
  const sure = off.filter((id) => {
    if (!worn.has(id)) return false;
    if (table.spells.get(id)!.school !== ITEM_SCHOOL) return true;
    if ((d.int[RESIST_MAGIC] ?? 0) >= UNENCHANTABLE) return false;
    return o.lists ? (o.itemType & LISTS_ITS_SPELLS) !== 0 : itemSpellMarked(d, id) === false;
  });
  return sure.length ? { state: 'off', off: sure } : unknown;
}
