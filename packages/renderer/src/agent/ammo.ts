/**
 * AGENT.ammo-next-stack (2026-12-20) — the ammunition a missile attack is on, and the next stack of it in the pack.
 *
 * An archer's attack ended "out of ammunition" with other Arrow stacks in the pack and a monster closing (AC1999 prod,
 * 2026-12-20): the ammunition slot holds one stack, and a player drags the next one on. Which pack stack a launcher
 * fires is read from the items' own data, in every era:
 * - AmmoType (public description: arrow 1, quarrel 2, atlatl dart 4) on the launcher and on the stack, when both carry
 *   it (ACE Player_Missile / the AC1999 server's FireMissile compare exactly these): equal means it fires;
 * - where a row carries no AmmoType, the stack must have the name of the one that ran out and go in the ammunition
 *   slot (EquipMask MissileAmmo 0x800000): the same ammunition the launcher was firing a moment ago.
 * Nothing is guessed across kinds: a quarrel is never put on a bow, and with no launcher wielded nothing is picked.
 * A thrown weapon is its own ammunition (the missile-weapon slot, 0x400000): the next stack of the same name.
 *
 * Wielding a stack onto an ammunition slot that still holds some of the same kind merges it into the slot's stack up
 * to the stack limit (the server's stackable merge), which is why "equip the other Arrow stack" read as one stack.
 */
import type { AgentItem } from './types.ts';

export const AMMO_SLOT = 0x800000;
export const MISSILE_SLOT = 0x400000;
/** At or under this many left in the ammunition slot, the attack and observe lines say so. */
export const AMMO_LOW = 5;

/** What the attack was firing when it began: enough to find more of it once the stack is gone. */
export interface AmmoInUse { name: string; ammoType?: number; thrown?: boolean }

const isWorn = (i: AgentItem): boolean => i.where === 'equipped';
/** Worn on that slot: by its EquipMask, or, for a row that carries only the slot's name, by the name. */
const onSlot = (i: AgentItem, bit: number): boolean => isWorn(i)
  && (i.mask !== undefined ? (i.mask & bit) !== 0 : (bit === AMMO_SLOT ? /ammo/i : /missile\s*weapon/i).test(i.slot ?? ''));
const goesOn = (i: AgentItem, bit: number): boolean => (i.validLocations !== undefined ? (i.validLocations & bit) !== 0 : (i.stack ?? 0) > 0);

/** The wielded launcher (missile-weapon slot) and the stack in the ammunition slot. */
export function wieldedMissile(rows: readonly AgentItem[]): { launcher: AgentItem | null; ammo: AgentItem | null } {
  return { launcher: rows.find((i) => onSlot(i, MISSILE_SLOT)) ?? null, ammo: rows.find((i) => onSlot(i, AMMO_SLOT)) ?? null };
}

/** What a missile attack is firing now, for {@link spareAmmo} later; null with no launcher or thrown weapon wielded. */
export function ammoInUse(rows: readonly AgentItem[]): AmmoInUse | null {
  const { launcher, ammo } = wieldedMissile(rows);
  if (ammo) return { name: ammo.name, ...(ammo.ammoType ? { ammoType: ammo.ammoType } : {}) };
  // A thrown weapon: a stack in the missile-weapon slot with no ammunition kind of its own.
  if (launcher && !launcher.ammoType && (launcher.stack ?? 0) > 0) return { name: launcher.name, thrown: true };
  return null;
}

/**
 * The pack stacks the wielded launcher fires (or, for a thrown weapon that ran out, more of it), the best first: the
 * same name as what was in use, then the biggest stack. Empty when nothing carried is known to fit.
 */
export function spareAmmo(rows: readonly AgentItem[], was: AmmoInUse | null): AgentItem[] {
  const pack = rows.filter((i) => !isWorn(i));
  const { launcher, ammo } = wieldedMissile(rows);
  const rank = (list: AgentItem[]): AgentItem[] => {
    const name = (ammo?.name ?? was?.name ?? '').toLowerCase();
    return [...list].sort((a, b) => Number(b.name.toLowerCase() === name) - Number(a.name.toLowerCase() === name) || (b.stack ?? 1) - (a.stack ?? 1));
  };
  if (was?.thrown) {
    // The thrown stack is gone (or low): only more of the very same weapon, and only when nothing else took the slot.
    if (launcher && launcher.name.toLowerCase() !== was.name.toLowerCase()) return [];
    return rank(pack.filter((i) => i.name.toLowerCase() === was.name.toLowerCase() && goesOn(i, MISSILE_SLOT)));
  }
  if (!launcher) return [];
  const kind = launcher.ammoType || ammo?.ammoType || was?.ammoType || 0;
  const name = (ammo?.name ?? was?.name ?? '').toLowerCase();
  return rank(pack.filter((i) => {
    if (!goesOn(i, AMMO_SLOT) || goesOn(i, MISSILE_SLOT) && i.validLocations !== undefined && (i.validLocations & AMMO_SLOT) === 0) return false;
    // By kind when both say; else only the ammunition that was on the string.
    if (kind && i.ammoType) return i.ammoType === kind;
    return !!name && i.name.toLowerCase() === name;
  }));
}

const tag = (i: AgentItem): string => `${i.stack ?? 1} ${i.name} #${i.guid.toString(16)}`;

/**
 * "AMMUNITION LOW: 3 Arrow left on the bow; in your pack for it: 144 Arrow #…, 60 Fire Arrow #… (the attack wields
 * the next stack itself when these run out)" / "… and nothing else in your pack fits it". Null above {@link AMMO_LOW}
 * or with no missile weapon wielded.
 */
export function ammoLowText(rows: readonly AgentItem[]): string | null {
  const { launcher, ammo } = wieldedMissile(rows);
  const use = ammoInUse(rows);
  if (!use) return null;
  const left = use.thrown ? launcher!.stack ?? 1 : ammo!.stack ?? 1;
  if (left > AMMO_LOW) return null;
  const more = spareAmmo(rows, use);
  const on = use.thrown ? 'in your hand' : `on your ${launcher?.name ?? 'launcher'}`;
  return `AMMUNITION LOW: ${left} ${use.name} left ${on}; ${more.length
    ? `in your pack for it: ${more.slice(0, 4).map(tag).join(', ')}${more.length > 4 ? ` +${more.length - 4} more` : ''} (an attack wields the next stack itself when these run out; ac_equip one now adds it to the slot)`
    : 'nothing else in your pack fits it: when these are gone the attack ends (buy or loot more, or switch weapon)'}`;
}
