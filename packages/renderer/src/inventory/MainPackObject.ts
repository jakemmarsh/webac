/**
 * BUG.vendor-main-pack-drop — the main pack as a dragged object, and what any carried object contains.
 *
 * The main-pack cell of the inventory holds the player itself (gmInventoryUI::RecvNotice_SetDisplayInventory
 * @ 004a6750), so dragging it drags the player's own ACCWeenieObject. The panels' rules then ask it what they
 * ask any object:
 *  - IsOwnedByPlayer @ 0058d160 → IsOwnedByObject @ 0058ceb0: true for the player's own id;
 *  - GetNumContainedItems @ 0058beb0 / GetContainedItemsList @ 0058bef0: `_itemsList` alone. The side packs
 *    are in `_containersList` (GetNumContainedContainers), which no panel walks;
 *  - a worn item is in neither list (ServerSaysMoveItem @ 0058dbb0: container 0, wielder = the player). Our
 *    record keeps its old containerId, so the equipment decides.
 * One answer for the drag-over art and the drops of every panel (GameUI, main.ts).
 */
import { ItemType, ObjectDescriptionFlag, type InventoryItem } from '@ac/shared';
import { isRetailContainer } from './RetailIsContainer.js';

/** The carried objects, as the inventory model lists them. */
export interface CarriedObjects {
  playerId: number;
  items: readonly InventoryItem[];
  /** The ids of the worn and wielded items. */
  worn: ReadonlySet<number>;
}

/** The player as an item: a creature with no stack and no value, never Openable (PublicWeenieDesc `_bitfield`). */
export function mainPackItem(playerId: number, name: string): InventoryItem {
  return {
    id: playerId, weenieClassId: 0, name, value: 0, burden: 0, stackSize: 0, maxStackSize: 0, stackable: false,
    containerId: 0, itemType: ItemType.Creature, objectDescFlags: ObjectDescriptionFlag.Player,
  };
}

/** Everything directly inside `holderId`: `_itemsList` and `_containersList` together. A container id of 0 is the player. */
export function carriedContents(holderId: number, c: CarriedObjects): InventoryItem[] {
  if (!holderId) return [];
  return c.items.filter((i) => i.id !== holderId && !c.worn.has(i.id)
    && (i.containerId === holderId || (i.containerId === 0 && holderId === c.playerId)));
}

/** GetContainedItemsList @ 0058bef0: `_itemsList`, the contents that are not containers themselves. */
export function carriedItemsList(holderId: number, c: CarriedObjects): InventoryItem[] {
  return carriedContents(holderId, c).filter((i) => !isRetailContainer(i));
}
