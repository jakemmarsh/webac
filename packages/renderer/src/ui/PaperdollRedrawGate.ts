/**
 * PERF.inventory-equip-rebuild - when the inventory's paperdoll portrait needs drawing again.
 *
 * ACE sends the player's ObjDescEvent on EVERY wield and unwield, a weapon's included
 * (Creature_Equipment.cs TryEquipObjectWithBroadcasting), and each one redrew the portrait. Owner ruling
 * (2026-12-01): the portrait redraws for a change of the ARMOR or CLOTHING worn (EquipMask HeadWear ..
 * LowerLegArmor, 0x7FFF) and for a look change that is not an equip at all (the barber, Show Helm, a dye or a
 * tailor, a new appearance from the server). Jewelry, the cloak, sigils, weapons, the shield, ammunition and held
 * items never redraw it.
 *
 * Which worn items can change the ObjDesc at all (ACE origin/master): Creature.CalculateObjDesc draws a worn item
 * only when SuppressesBiotaObjDesc(its location) holds (Source/ACE.Server/WorldObjects/Creature_Networking.cs:54-57,
 * applied at :186), i.e. a location in EquipMask.Clothing | Armor | Cloak (Source/ACE.Entity/Enum/EquipMask.cs:43-44,
 * :39). Clothing and Armor lie inside HeadWear..LowerLegArmor (0x7FFF; Clothing's 0x80000000 bit is no wield slot),
 * so outside 0x7FFF only the Cloak slot (0x08000000) changes the look. A ring, a weapon or a shield never does. Streamed files landing, a context restore and the part-selection blink redraw it as
 * before: those callers bypass this gate.
 */
import { EquipMask } from '@ac/shared';

/** HeadWear (0x1) through LowerLegArmor (0x4000), = 0x7FFF: the slots whose items the portrait shows. */
export const PAPERDOLL_ARMOR_MASK = (EquipMask.LowerLegArmor << 1) - EquipMask.HeadWear;

/** The worn-item fields the gate reads. */
export interface WornItemLike {
  id: number;
  slot: number;
}

/** The worn armor / clothing and cloak, and the look, as of the last ObjDescEvent the gate decided. */
export interface PaperdollLookState {
  /** Worn armor and clothing (slots in PAPERDOLL_ARMOR_MASK): id and slot, sorted. */
  armorSig: string;
  /** The worn cloak (EquipMask.Cloak): the only other slot whose item changes the ObjDesc. */
  cloakSig: string;
  /** The ObjDesc content (palettes, texture and part changes), or null when not known. */
  lookKey: string | null;
}

function wornSig(items: readonly WornItemLike[]): string {
  return items.map((e) => `${e.id >>> 0}@${e.slot >>> 0}`).sort().join(',');
}

/** The armor / clothing and cloak parts of the worn list (other worn items never change the look). */
export function wornLookSigs(equipped: readonly WornItemLike[]): { armorSig: string; cloakSig: string } {
  return {
    armorSig: wornSig(equipped.filter((e) => (e.slot & PAPERDOLL_ARMOR_MASK) !== 0)),
    cloakSig: wornSig(equipped.filter((e) => (e.slot & EquipMask.Cloak) !== 0)),
  };
}

/** The ObjDesc content that decides the figure's look; its sequence numbers are left out. */
export interface AppearanceLike {
  basePalette: number;
  subPalettes: ReadonlyArray<{ paletteId: number; offset: number; length: number }>;
  textureChanges: ReadonlyArray<{ partIndex: number; oldTexture: number; newTexture: number }>;
  animPartChanges: ReadonlyArray<{ partIndex: number; partId: number }>;
}

export function appearanceLookKey(a: AppearanceLike): string {
  return JSON.stringify([
    a.basePalette,
    a.subPalettes.map((p) => [p.paletteId, p.offset, p.length]),
    a.textureChanges.map((t) => [t.partIndex, t.oldTexture, t.newTexture]),
    a.animPartChanges.map((p) => [p.partIndex, p.partId]),
  ]);
}

/** What an own ObjDescEvent means for the portrait (paperdollRedrawVerdict). */
export type PaperdollVerdict = 'redraw' | 'skip' | 'unsettled';

/**
 * How long a look change with no armor or cloak change waits for the inventory update that may explain it before
 * it is taken for a non-equip look change and redrawn (GameUI.onPlayerObjDescChanged). ACE broadcasts the
 * ObjDescEvent before the wield's own messages (Creature_Equipment.cs TryEquipObjectWithBroadcasting, then
 * Player_Inventory.cs TryEquipObjectWithNetworking), and a wield the client did not predict (a ground wield, a
 * server-side equip) reaches the equipment model only with them, then GameUI on the next frame's inventory sync:
 * normally the same frame or the next. 400 ms covers several frames even at a 4x-throttled frame rate (about
 * 100 ms a frame); the barber or Show Helm redraw lands at most that late.
 */
export const PAPERDOLL_LOOK_SETTLE_MS = 400;

/**
 * What an ObjDescEvent bringing `now` means, against `basis`: the worn list and look of the last ObjDescEvent
 * decided (null = none since this figure appeared). Judged per EVENT, not per draw, so a redraw for another
 * reason (streamed files, a context restore) never hides the armor change the next event brings.
 *  - same ObjDesc content: the figure looks the same (a weapon, a ring, a sigil): skip.
 *  - the worn armor / clothing changed: redraw.
 *  - the worn cloak changed: skip, by the owner's ruling.
 *  - neither changed: unsettled. Either a look change that is not an equip (barber, Show Helm, dye), which
 *    redraws, or an armor or cloak equip whose inventory update has not reached the worn list yet. The caller
 *    waits for that update (PAPERDOLL_LOOK_SETTLE_MS at most).
 */
export function paperdollRedrawVerdict(basis: PaperdollLookState | null, now: PaperdollLookState): PaperdollVerdict {
  if (!basis) return 'redraw';
  if (now.lookKey !== null && basis.lookKey !== null && now.lookKey === basis.lookKey) return 'skip';
  if (now.armorSig !== basis.armorSig) return 'redraw';
  if (now.cloakSig !== basis.cloakSig) return 'skip';
  return 'unsettled';
}
