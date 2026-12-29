/**
 * The item slots each of your packs has taken, as the server counts them (ACE Container.CountPackItems: the container's
 * own Inventory, packs left out; worn and wielded items are the player's EquippedObjects, in no pack at all). The agent
 * host's packs() (main.ts) answers with these for observe's "pack slots" line, the loot's full-pack warning and the
 * macro's Autostack / Autocram.
 *
 * Worn items stay in the client's inventory list beside the pack items (EquipmentSystem keeps a copy; the record keeps
 * the container it last had, 0 or the player), so a count of "container is the player or 0" took every worn piece for a
 * main-pack item: Bulwark's "main pack 91/102" was 72 pack items and his 19 worn ones, and after selling his stones it
 * read "108/102 FULL" with 89 in it (stream 2026-10-18 12:11:35 and 12:16:28Z).
 */
import { currentBurden } from '@ac/shared';

export interface PackCountItem { id: number; containerId: number }

/**
 * The main pack as every server family counts it before adding an item: item slots taken (ACE Container.cs:203-211 and
 * 525-527, its Inventory without UseBackpackSlot; GDLE / AC1999 Container.cpp m_Items, without RequiresPackSlot) and the
 * packs and foci in it, which take pack slots. Worn and wielded items are in neither.
 */
export function mainPackCounts<T extends PackCountItem>(
  items: ReadonlyArray<T>,
  ctx: { playerGuid: number; worn: ReadonlySet<number>; isPack: (item: T) => boolean },
): { items: number; packs: number } {
  const out = { items: 0, packs: 0 };
  for (const i of items) {
    if (ctx.worn.has(i.id >>> 0) || (i.containerId !== ctx.playerGuid && i.containerId !== 0)) continue;
    if (ctx.isPack(i)) out.packs++; else out.items++;
  }
  return out;
}

export function packSlotCounts<T extends PackCountItem>(
  items: ReadonlyArray<T>,
  ctx: {
    playerGuid: number;
    /** Slot 0 is the main pack (the player); then the side packs, in pack-slot order. */
    sidePackGuids: ReadonlyArray<number>;
    /** Worn and wielded items (the paperdoll). */
    worn: ReadonlySet<number>;
    /** A pack (or a RequiresPackSlot item) sitting in a pack slot, not an item slot. */
    isPack: (item: T) => boolean;
    capacityOf: (slot: number, guid: number) => number;
  },
): Array<{ slot: number; guid: number; capacity: number; count: number }> {
  return ctx.sidePackGuids.flatMap((g, slot) => {
    const guid = slot === 0 ? ctx.playerGuid : g;
    if (!guid) return [];
    const count = slot === 0 ? mainPackCounts(items, ctx).items
      : items.filter((i) => !ctx.worn.has(i.id >>> 0) && i.containerId === guid).length;
    return [{ slot, guid, capacity: ctx.capacityOf(slot, guid), count }];
  });
}

/** A carried item's inventory record: the fields an item-slot row reads (InventoryItem). */
export interface ItemSlotSource extends PackCountItem { name: string; stackSize: number; maxStackSize?: number; weenieClassId?: number; burden?: number; burdenStack?: number }
/** The same facts off a world object (ServerObjectManager), when the client also holds one for that guid. */
export interface ItemSlotWorld { maxStackSize?: number; weenieClassId?: number; stackSize?: number; burden?: number; burdenStack?: number }

/**
 * One row of the agent host's itemSlots() (Autostack / Autocram, ac_merge_stack, a move's full-pack check, Mag-Tools'
 * pack views): the carried item's pack slot, stack, max stack and weenie class.
 *
 * The inventory record is the carried item's own copy, kept current by the server (CreateObject's public description,
 * SetStackSize): an item in your packs has no world object (an own-inventory CreateObject is never registered, and a
 * pick-up deletes the ground object), so a row read from the world object alone gave every pack item max stack 1 and
 * weenie class 0. ac_merge_stack refused all 18 Pyreal merges in a gate character's main pack ("not stacks of the same
 * thing", 2026-12-06) and Autostack skipped every pack stack. The world object is only a fallback.
 */
export function itemSlotRow<T extends ItemSlotSource>(
  i: T,
  world: ItemSlotWorld | null | undefined,
  ctx: { playerGuid: number; sidePackGuids: ReadonlyArray<number>; worn: ReadonlySet<number>; isPack: (item: T) => boolean },
): { guid: number; name: string; packSlot: number; stack: number; maxStack: number; wcid: number; isPack: boolean; equipped: boolean; burden?: number } {
  const container = i.containerId === ctx.playerGuid || i.containerId === 0 ? 0 : ctx.sidePackGuids.indexOf(i.containerId);
  const burden = currentBurden(i) ?? (world ? currentBurden(world) : undefined);
  return {
    guid: i.id >>> 0, name: i.name, packSlot: container < 0 ? -1 : container, stack: i.stackSize || 1,
    maxStack: i.maxStackSize || world?.maxStackSize || 1, wcid: i.weenieClassId || world?.weenieClassId || 0,
    isPack: ctx.isPack(i), equipped: ctx.worn.has(i.id >>> 0), ...(burden !== undefined ? { burden } : {}),
  };
}
