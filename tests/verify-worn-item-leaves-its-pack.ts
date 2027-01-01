/**
 * BUG.worn-item-keeps-its-pack: an item worn straight out of a side pack is in no pack any more. Retail's
 * ACCWeenieObject::ServerSaysMoveItem @ 0x0058dbb0 sets _containerID to 0 on the server's WieldObject. Ours kept the
 * pack, so the pack counted the worn gear ("completely full!" with slots free) and took it along when it was dropped.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { PlayerState } from '../packages/renderer/src/player/PlayerState.js';
import { removeItemLeavingPlayer } from '../packages/renderer/src/player/containInLeavesPlayer.js';
import { willItemFitInContainer, type PlacementObject, type PlacementWorld } from '../packages/renderer/src/inventory/ItemHolderPlacement.js';

const ME = 0x50000001, SACK = 0x80000010, CAP = 0x80000020, GLOVES = 0x80000021, WAND = 0x80000030, LOOT = 0x80000040;
const HEAD = 0x1;
const row = (name: string, containerId: number) => ({
  weenieClassId: 1, name, value: 1, burden: 1, stackSize: 1, maxStackSize: 1, stackable: false, containerId, itemType: 2,
});

describe('an item worn out of a side pack', () => {
  let ps: PlayerState;
  let sidePacks: number[];
  /** What the server's WieldObject does in main.ts onWieldObject. */
  const serverWields = (guid: number, slot: number): void => {
    ps.inventory.leaveContainer(guid);
    ps.equipment.equipItem(ps.inventory.getItem(guid)!, slot, false);
  };
  /** The placement world main.ts builds, for a sack of `capacity`. */
  const fits = (guid: number, capacity: number): boolean => {
    const object = (id: number): PlacementObject => ({
      id, name: 'x', weenieClassId: 1, stackSize: 1, maxStackSize: 1, itemsCapacity: id === SACK ? capacity : 0, containersCapacity: 0,
      isContainer: id === SACK, holder: id === SACK, inTrade: false, isPlayer: false, contained: true, ownedByPlayer: true,
    } as PlacementObject);
    return willItemFitInContainer(guid, SACK, {
      playerId: ME, object, itemsOf: (h: number) => ps.inventory.getByContainer(h).map((i) => i.id), containersOf: () => [SACK],
      splitSize: 1, maxSplitSize: 1,
    } as unknown as PlacementWorld);
  };

  beforeEach(() => {
    ps = new PlayerState();
    sidePacks = [ME, SACK];
    ps.inventory.addItem(row('Sack', ME) as never, SACK);
    for (const [g, n] of [[CAP, 'Cap'], [GLOVES, 'Gloves'], [WAND, 'Wand']] as const) ps.inventory.addItem(row(n, SACK) as never, g);
    ps.inventory.addItem(row('Loot', ME) as never, LOOT);
  });

  it('frees its slot there: a full sack takes an item once one of its pieces is worn', () => {
    expect(fits(LOOT, 3)).toBe(false);
    serverWields(CAP, HEAD);
    expect(ps.inventory.getItem(CAP)?.containerId).toBe(0);
    expect(ps.inventory.getByContainer(SACK).map((i) => i.id).sort()).toEqual([GLOVES, WAND].sort());
    expect(fits(LOOT, 3)).toBe(true);
    expect(fits(LOOT, 2)).toBe(false); // the two still inside count
  });

  it('stays worn when the sack is dropped; what is inside goes with it', () => {
    serverWields(CAP, HEAD);
    const gone = removeItemLeavingPlayer(ps, SACK, sidePacks).map((i) => i.id);
    expect(gone.sort()).toEqual([SACK, GLOVES, WAND].sort());
    expect(ps.equipment.getAll().map((e) => e.id)).toEqual([CAP]);
    expect(ps.inventory.getItem(CAP)).toBeDefined();
  });

  it('an unknown item is ignored', () => {
    expect(() => ps.inventory.leaveContainer(0x80009999)).not.toThrow();
  });
});
