/**
 * BUG.vendor-main-pack-drop (webac#40) — dragging the main-pack cell (the player itself) onto a list.
 *
 * End of retail (acclient decomp), Dark Majesty the same client:
 *  - VendorSellUI::AcceptDragObject @ 004c4f00 → DragItemAcceptable @ 004c20c0 (IsOwnedByObject @ 0058ceb0 is
 *    true for the player's own id; GetNumContainedItems > 0) → gmVendorUI::AddItem @ 004c14b0 walks
 *    GetContainedItemsList @ 0058bef0: the main pack's items, not its side packs, their contents or worn items.
 *  - gmSecureTradeUI @ 004caa40, gmSalvageUI @ 004cb790 and gmSlumlordUI @ 004c87c0 walk the same list.
 *  - UIElement_ItemList::AcceptDragObject @ 004e4250, PlaceInBackpack @ 0055d8c0 and AttemptPlaceIn3D
 *    @ 00588600 answer the player with a line.
 * AC1999: ShopList_DragItemAcceptable @ 0x005aa1f0 also asks for the Openable bit (0x004e5530), which a
 * player never has, so the sell list refuses it.
 *
 * Before: the drag-over art accepted the main pack and every drop ignored it.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { EquipMask, type InventoryItem } from '@ac/shared';
import { carriedContents, carriedItemsList, mainPackItem } from '../packages/renderer/src/inventory/MainPackObject.js';
import { attemptPlaceIn3D, WorldDropHandoff, type PlaceIn3DContext, type PlaceIn3DTarget } from '../packages/renderer/src/inventory/AttemptPlaceIn3D.js';
import { acceptItemListDrop, attemptToPlaceInContainer, type PlacementObject, type PlacementWorld } from '../packages/renderer/src/inventory/ItemHolderPlacement.js';
import { buildVendorSellRows, vendorSellDragItemAcceptable } from '../packages/renderer/src/ui/VendorSellDrag.js';
import { DRAG_ACCEPT_STATE } from '../packages/renderer/src/ui/UIItemDragAccept.js';
import { SECURE_TRADE_EL } from '../packages/renderer/src/ui/SecureTradePanel.js';
import { SALVAGE_SLOT_EL } from '../packages/renderer/src/ui/SalvagePanel.js';
import { SLUMLORD_EL } from '../packages/renderer/src/ui/SlumlordPanel.js';
import { eraClientRules } from '../packages/renderer/src/era/EraFeatures.js';
import { eraProfile } from '../packages/renderer/src/era/EraProfiles.js';
import { mountGameUI, stubLayoutRenderer, type GameUIFixture } from './_harness/gameui.js';

const PLAYER = 0x50000001;
const SWORD = 0x80000001;
const LOOSE_AXE = 0x80000002;
const ROBE = 0x80000003;
const RETAINED = 0x80000004;
const WORN_MACE = 0x80000005;
const PACK = 0x80000010;
const EMPTY_PACK = 0x80000011;
const PACKED_BOW = 0x80000012;
const CHEST = 0x70112233;
const WEAPON = 0x1;
const CONTAINER = 0x200;

const item = (id: number, name: string, over: Partial<InventoryItem> = {}): InventoryItem => ({
  id, weenieClassId: id & 0xffff, name, value: 500, burden: 10, stackSize: 1, maxStackSize: 1, stackable: false,
  containerId: PLAYER, itemType: WEAPON, materialType: 59, objectDescFlags: 0x2, ...over,
} as InventoryItem);
const INVENTORY: InventoryItem[] = [
  item(SWORD, 'Long Sword'),
  item(LOOSE_AXE, 'Axe', { containerId: 0 }), // 0 = the player root
  item(ROBE, 'Robe', { itemType: 0x4, materialType: 0 }), // not the vendor's type; not salvageable
  item(RETAINED, 'Kept Sword', { objectDescFlags: 0x01000000 }),
  item(WORN_MACE, 'Mace'), // worn: its record keeps the old container id
  item(PACK, 'Pack', { itemType: CONTAINER, itemsCapacity: 24, objectDescFlags: 0x1, materialType: 0 }),
  item(EMPTY_PACK, 'Empty Pack', { itemType: CONTAINER, itemsCapacity: 24, objectDescFlags: 0x1, materialType: 0 }),
  item(PACKED_BOW, 'Bow', { containerId: PACK }),
];
const EQUIPPED = [{ ...INVENTORY[4], slot: EquipMask.MeleeWeapon }];
/** Takes weapons and packs, so an empty side pack would be acceptable if the walk reached it. */
const STORE = { itemTypes: WEAPON | CONTAINER, minValue: 0, maxValue: 25000 };

describe('the main pack as an object (MainPackObject)', () => {
  const carried = { playerId: PLAYER, items: INVENTORY, worn: new Set([WORN_MACE]) };
  it('holds its items and side packs, never a worn item or what a side pack holds', () => {
    expect(carriedContents(PLAYER, carried).map((i) => i.id)).toEqual([SWORD, LOOSE_AXE, ROBE, RETAINED, PACK, EMPTY_PACK]);
    expect(carriedItemsList(PLAYER, carried).map((i) => i.id)).toEqual([SWORD, LOOSE_AXE, ROBE, RETAINED]);
    expect(carriedItemsList(PACK, carried).map((i) => i.id)).toEqual([PACKED_BOW]);
    expect(carriedContents(0, carried)).toEqual([]);
  });
  it('sell list: contents pass at end of retail; 1999 asks for Openable, so a side pack passes and the player does not', () => {
    const contents = [{ guid: 1, name: 'x', weenieClassId: 1, stackSize: 1, itemType: WEAPON, value: 5 }];
    const self = { ...mainPackItem(PLAYER, 'Tester'), guid: PLAYER, contents };
    const pack = { guid: PACK, name: 'Pack', weenieClassId: 1, stackSize: 1, itemType: CONTAINER, value: 0, contents };
    expect(vendorSellDragItemAcceptable(self, STORE, false, 'eor').acceptable).toBe(true);
    expect(vendorSellDragItemAcceptable(self, STORE, false, 'ac1999')).toEqual({ acceptable: false, notice: 'That item cannot be sold here' });
    expect(vendorSellDragItemAcceptable({ ...pack, objectDescFlags: 0x1 }, STORE, false, 'ac1999').acceptable).toBe(true);
    expect(vendorSellDragItemAcceptable(pack, STORE, false, 'ac1999').acceptable).toBe(true); // no bitfield on the record
  });
});

describe('the item lists, a container and the 3D view answer the player with a line; nothing is sent', () => {
  const objects = new Map<number, PlacementObject>([PLAYER, PACK, CHEST].map((id) => [id, {
    id, name: id === PLAYER ? 'Tester' : id === PACK ? 'Pack' : 'Chest', weenieClassId: 0, stackSize: 0, maxStackSize: 0,
    itemsCapacity: 24, containersCapacity: id === PACK ? 0 : 7, isContainer: true, holder: true, inTrade: false, isPlayer: id === PLAYER,
  }]));
  const world = (rule: 'eor' | 'ac1999'): PlacementWorld => ({
    playerId: PLAYER, object: (id) => objects.get(id), itemsOf: () => [], containersOf: () => [],
    splitSize: 1, maxSplitSize: 1, objectSplitSize: () => 1, dragSplit: () => ({ amount: 1, partial: false }), rule,
  });
  const drop = { itemId: PLAYER, cellItemId: 0, cellPlacement: 0 };
  for (const rule of ['eor', 'ac1999'] as const) {
    it(`${rule}: the own lists, then an open side pack or chest`, () => {
      const own = { kind: 'refused', notice: 'You cannot place yourself in your inventory!' };
      expect(acceptItemListDrop({ ...drop, listContainerId: PLAYER, containerList: false }, world(rule))).toEqual(own);
      expect(acceptItemListDrop({ ...drop, cellItemId: PACK, listContainerId: PLAYER, containerList: true }, world(rule))).toEqual(own);
      for (const list of [PACK, CHEST]) {
        expect(acceptItemListDrop({ ...drop, listContainerId: list, containerList: false }, world(rule)))
          .toEqual({ kind: 'refused', notice: 'Cannot place container in item list' });
      }
    });
  }
  it('the backpack button and an open container', () => {
    expect(attemptToPlaceInContainer(PLAYER, PLAYER, 0, true, 0, world('eor'))).toEqual({ kind: 'refused', notice: 'You cannot place yourself within a container!' });
    expect(attemptToPlaceInContainer(PLAYER, CHEST, 0, true, 0, world('eor'))).toEqual({ kind: 'refused', notice: 'You cannot place yourself within a container!' });
    expect(attemptToPlaceInContainer(PLAYER, CHEST, 0, true, 0, world('ac1999'))).toEqual({ kind: 'refused', notice: "Can't place yourself within the Chest" });
  });

  const self = { id: PLAYER, name: 'Tester', ownedByPlayer: true, inTrade: false, in3DView: true, itemType: 0x10, weenieClassId: 0, stackSize: 0, maxStackSize: 0 };
  const ctx = (order: 'eor' | 'ac1999'): PlaceIn3DContext => ({
    playerId: PLAYER, ready: true, dragAmount: 1, splitPartial: false, dragItemOnPlayerOpensSecureTrade: true,
    playerOnGround: true, groundObjectId: 0, order,
  });
  const target = (over: Partial<PlaceIn3DTarget>): PlaceIn3DTarget => ({
    id: 0x70000001, name: 'Drudge', weenieClassId: 1, itemType: 0x10, objectDescFlags: 0x10, stackSize: 0, maxStackSize: 0, inTrade: false, ...over,
  });
  it('the ground: "Move cancelled"; a vendor: the sale; another player: the trade', () => {
    for (const order of ['eor', 'ac1999'] as const) {
      expect(attemptPlaceIn3D(self, null, true, ctx(order))).toEqual({ action: { kind: 'none' }, notices: ['Move cancelled'] });
      expect(attemptPlaceIn3D(self, target({ objectDescFlags: 0x210 }), true, ctx(order)).action).toEqual({ kind: 'sell' });
    }
    expect(attemptPlaceIn3D(self, target({ objectDescFlags: 0x18 }), true, ctx('eor')).action).toEqual({ kind: 'trade' });
  });
  it('a creature: the player is never given away; a carried item still is', () => {
    expect(attemptPlaceIn3D(self, target({}), true, ctx('eor'))).toEqual({ action: { kind: 'none' }, notices: [] });
    expect(attemptPlaceIn3D(self, target({}), true, ctx('ac1999'))).toEqual({ action: { kind: 'none' }, notices: ['You cannot give the Tester'] });
    expect(attemptPlaceIn3D({ ...self, id: SWORD, itemType: WEAPON, in3DView: false }, target({}), true, ctx('eor')).action).toEqual({ kind: 'give', amount: 1 });
  });
});

for (const era of ['eor', 'classic-dereth', 'ac1999-retail'] as const) {
  const is1999 = era === 'ac1999-retail';
  describe(`GameUI, the main-pack drag dropped, era ${era}`, () => {
    let H: GameUIFixture;
    let ui: any; // eslint-disable-line @typescript-eslint/no-explicit-any
    let notices: string[] = [];
    let sent: unknown[][] = [];
    const log = (name: string) => (...a: unknown[]) => { sent.push([name, ...a]); return true; };
    const fire = (el: Element, type: string): Event => {
      const e = new H.win.Event(type, { bubbles: true, cancelable: true });
      el.dispatchEvent(e);
      return e;
    };
    const mainCell = (): HTMLElement =>
      [...ui.inventoryPanelHandle.elements.get(0x100001ce).children].find((c: HTMLElement) => c.draggable === true) as HTMLElement;
    /** Drag the main-pack cell over `el` and release it there; whether the browser would deliver the drop. */
    const dragMainPackTo = (el: () => Element): boolean => {
      const main = mainCell();
      fire(main, 'dragstart');
      const taken = fire(el(), 'dragover').defaultPrevented;
      if (taken) fire(el(), 'drop');
      fire(main, 'dragend');
      ui.settleItemDragWaiting();
      return taken;
    };

    beforeAll(async () => {
      H = await mountGameUI();
      ui = H.ui;
      ui.layoutRenderer = stubLayoutRenderer(H);
      ui.setClientRules(eraClientRules(eraProfile(era === 'eor' ? null : era)));
      ui.displayErrorText = (t: string) => { notices.push(t); };
      ui.onSelectObject = () => { ui.toolbarSplitSize = 1; ui.toolbarMaxSplitSize = 1; };
      ui.setInventoryOwner('Tester', 0);
      ui.setSidePackGuids([PLAYER, PACK, EMPTY_PACK]);
      ui.setInventoryData(INVENTORY, EQUIPPED, 30, 15000);
      ui.uiManager.setScreen('game');
      ui.renderHUD();
      if (!ui.inventoryVisible) ui.toggleInventory();
    }, 60_000);
    afterAll(() => H?.teardown());
    beforeEach(() => { notices = []; sent = []; });

    describe('an open vendor', () => {
      beforeEach(() => {
        ui.hideVendorWindow();
        ui.showVendorWindow('Shopkeeper', [], buildVendorSellRows([...INVENTORY, ...EQUIPPED], STORE.itemTypes, 1),
          undefined, undefined, undefined, undefined, 0x70110001, STORE);
        ui.setVendorCallbacks({ onBuy: log('buy'), onSell: log('sell'), onSellList: log('sellList'), onBuyList: log('buyList'), onSplitForSell: log('split') });
      });
      const listed = (): number[] => ui.vendorData.sellList.map((e: { guid: number }) => e.guid);

      it(is1999 ? 'refuses the main pack, as its art says' : 'lists the main pack\'s own items that the vendor takes, and sends nothing', () => {
        fire(mainCell(), 'dragstart');
        const art = ui.vendorSellDragAcceptStateForCurrentDrag();
        ui.settleItemDragWaiting();
        expect(art).toBe(is1999 ? DRAG_ACCEPT_STATE.refuse : DRAG_ACCEPT_STATE.accept);
        expect(dragMainPackTo(() => ui.vendorWrapper)).toBe(true);
        expect(ui.vendorData.tab).toBe(2);
        expect(listed()).toEqual(is1999 ? [] : [SWORD, LOOSE_AXE]);
        expect(notices).toEqual([is1999 ? 'That item cannot be sold here' : 'Selling contents of Tester']);
        expect(sent).toEqual([]);
        expect(ui.worldDropSource()).toBeNull();
      });

      it('a closed window is no open vendor: a drop on it in the world approaches it again (0x00564010, 0x00564070)', () => {
        const h = new WorldDropHandoff();
        expect(h.attemptSellToVendor(ui.openVendorGuid, 0x70110001, PLAYER)).toBe('add');
        ui.hideVendorWindow();
        expect(ui.openVendorGuid).toBe(0);
        expect(h.attemptSellToVendor(ui.openVendorGuid, 0x70110001, PLAYER)).toBe('use');
        expect(h.vendorOpened(0x70110001)).toEqual({ sellMode: true, objectId: PLAYER });
      });

      it('a stack selected before the drag leaves no split behind', () => {
        ui.toolbarSplitSize = 3;
        ui.toolbarMaxSplitSize = 10;
        dragMainPackTo(() => ui.vendorWrapper);
        expect(sent).toEqual([]);
        expect(listed()).toEqual(is1999 ? [] : [SWORD, LOOSE_AXE]);
      });

      it('dropped on the vendor in the world (addItemToSellById): the same list', () => {
        expect(ui.addItemToSellById(PLAYER)).toBe(!is1999);
        expect(listed()).toEqual(is1999 ? [] : [SWORD, LOOSE_AXE]);
        expect(sent).toEqual([]);
      });

      it('with nothing but packs in the main pack it is refused, never listed itself', () => {
        ui.setInventoryData(INVENTORY.filter((i) => i.id >= PACK), [], 30, 15000);
        try {
          dragMainPackTo(() => ui.vendorWrapper);
          expect(listed()).toEqual([]);
          expect(notices).toEqual(['That item cannot be sold here']);
        } finally {
          ui.setInventoryData(INVENTORY, EQUIPPED, 30, 15000);
        }
      });

      it('unchanged: a side pack lists its contents, a single item itself', () => {
        ui.dragItemGuid = PACK;
        fire(ui.vendorWrapper, 'drop');
        expect(listed()).toEqual([PACKED_BOW]);
        expect(notices).toEqual(['Selling contents of Pack']);
        ui.dragItemGuid = SWORD;
        fire(ui.vendorWrapper, 'drop');
        expect(listed()).toEqual([PACKED_BOW, SWORD]);
        expect(sent).toEqual([]);
      });
    });

    it('the inventory cells, the chest row, the backpack button and the 3D view hand the player to the placement rules', () => {
      ui.setDragCallbacks({
        onItemListDrop: log('list'), onPlaceInBackpack: log('backpack'), onDropIn3D: (s: unknown) => { sent.push(['3d', s]); },
      });
      const source = { kind: 'player', guid: PLAYER };
      const sidePack = (): Element => [...ui.inventoryPanelHandle.elements.get(0x100001ce).children].filter((c: any) => c.draggable)[1] as Element; // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(dragMainPackTo(sidePack)).toBe(true);
      expect(dragMainPackTo(() => H.win.document.getElementById('tb-inv'))).toBe(true);
      const canvas = H.win.document.createElement('div');
      ui.attachWorldDropTarget(canvas);
      expect(dragMainPackTo(() => canvas)).toBe(true);
      expect(sent).toEqual([['list', source, { list: 'packs', packSlot: 1 }], ['backpack', PLAYER], ['3d', source]]);
      sent = [];
      ui.showContainerPanel(CHEST, [], -1, { name: 'Chest' });
      ui.setContainerPackGuids([CHEST]);
      ui.renderContainerPanel();
      ui.setContainerCallbacks({ onStoreItem: log('store') });
      expect(dragMainPackTo(() => ui.containerPanelHandle.root.querySelector('[data-ac-container-row]').parentElement)).toBe(true);
      expect(sent).toEqual([['store', PLAYER, 0, undefined]]);
      ui.hideContainerPanel?.();
    });

    // The trade, salvage and housing panels are end of retail's (1999 has none).
    if (!is1999) {
      it('salvage: the main pack\'s suitable items, not worn, retained or packed ones', () => {
        ui.showSalvagePanel(0x8000c001);
        expect(dragMainPackTo(() => ui.salvagePanelHandle.elements.get(SALVAGE_SLOT_EL.list))).toBe(true);
        expect(ui.getSalvageQueue()).toEqual([SWORD, LOOSE_AXE]);
        expect(notices).toEqual(['Adding contents of Tester']);
        ui.hideSalvagePanel();
      });

      it('secure trade: the drop hands the player over; the housing list too', () => {
        ui.setDragCallbacks({ onDropToTrade: log('trade'), onDropToHousePayment: log('house') });
        ui.showTradeWindow('Og');
        ui.setTradeData({ ...ui.tradeData, partnerGuid: 0x50000002, yourItems: [], theirItems: [] });
        expect(dragMainPackTo(() => ui.tradePanelHandle.elements.get(SECURE_TRADE_EL.selfList))).toBe(true);
        ui.showSlumlordPanel();
        expect(dragMainPackTo(() => ui.slumlordSurface.el(SLUMLORD_EL.buyList))).toBe(true);
        expect(sent).toEqual([['trade', PLAYER], ['house', PLAYER, 'buy']]);
      });
    }
  });
}
