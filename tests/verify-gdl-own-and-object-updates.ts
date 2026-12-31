/**
 * webac#46 follow-up sweep — updates the GDL family (and, for the first group, ACE) sends in a form
 * our handlers did not apply. Bytes go through the real ServerMessageHandler.
 *
 *   BUG.own-public-property-dropped  a public update naming ourselves is a private one
 *                                    (retail @ 00558fd0 → the public path @ 00558d60)
 *   BUG.gdl-health-loss-not-combat   0x02E7 with key Health, never 0x02E9
 *   BUG.own-monarch-lost-on-relog    our own CreateObject's monarch (@ 0058c630)
 *   BUG.public-bool-iid-not-applied  Locked → Openable (@ 0058c680), a hook's house owner (@ 0058e220)
 *   BUG.tailored-slots-stale         a reduced armor piece's slots and coverage (@ 0058df20)
 */
import { describe, it, expect } from 'vitest';
import { BinaryWriter, GameMessageOpcode, type CreateObjectData } from '@ac/network';
import {
  EquipMask, InventoryManager, ItemType, ObjectDescriptionFlag, PropertyBool, PropertyInstanceId, PropertyInt, PropertyInt64, VitalId, VitalKey,
} from '@ac/shared';
import { ServerMessageHandler, type ServerMessageHandlers } from '../packages/renderer/src/network/ServerMessageHandler.js';
import { routeOwnPublicProperties } from '../packages/renderer/src/network/OwnPublicProperties.js';
import { applySelfSubject } from '../packages/renderer/src/network/objectSubjectRouting.js';
import { applyCurrentVital, type CurrentVitalChange } from '../packages/renderer/src/player/CurrentVital.js';
import { PlayerState } from '../packages/renderer/src/player/PlayerState.js';
import { allegianceMember } from '../packages/renderer/src/ui/RadarBlips.js';
import { itemListCapacity } from '../packages/renderer/src/world/OpenContainerTracker.js';
import { checkHookStatus } from '../packages/renderer/src/inventory/ItemHolderPlacement.js';
import {
  applyPublicUpdatePropertyBool, applyPublicUpdatePropertyInstanceId, type ServerObject,
} from '../packages/renderer/src/world/ServerObjectManager.js';

const ME = 0x50000010;
const OTHER = 0x50000011;

function send(handlers: ServerMessageHandlers, opcode: number, write: (w: BinaryWriter) => void): void {
  const h = new ServerMessageHandler();
  h.setHandlers(handlers);
  const w = new BinaryWriter(64);
  w.writeUInt8(1); // the sequence byte
  write(w);
  h.handleMessage({ type: 'direct', opcode, payload: w.toBuffer() } as never);
}

describe('BUG.own-public-property-dropped', () => {
  const run = (guid: number, own: number | null, removed = false) => {
    const player = new PlayerState();
    player.applyServerIntProp(PropertyInt.LumAugDamageRating, 1);
    const seen: string[] = [];
    const handlers = routeOwnPublicProperties({
      onPrivateUpdatePropertyInt: (d) => { seen.push('private'); player.applyServerIntProp(d.key, d.value as number, d.removed); },
      onPublicUpdatePropertyInt: () => { seen.push('public'); },
      onPrivateUpdatePropertyInt64: (d) => { if (d.key === PropertyInt64.AvailableLuminance) player.availableLuminance = d.value as bigint; },
    }, () => own);
    if (removed) send(handlers, GameMessageOpcode.PublicRemovePropertyInt, (w) => { w.writeUInt32(guid); w.writeUInt32(PropertyInt.LumAugDamageRating); });
    else send(handlers, GameMessageOpcode.PublicUpdatePropertyInt, (w) => { w.writeUInt32(guid); w.writeUInt32(PropertyInt.LumAugDamageRating); w.writeInt32(5); });
    send(handlers, GameMessageOpcode.PublicUpdatePropertyInt64, (w) => {
      w.writeUInt32(guid); w.writeUInt32(PropertyInt64.AvailableLuminance); w.writeUInt32(900); w.writeUInt32(0);
    });
    return { player, seen };
  };

  it('a quest stat and a luminance spend broadcast about ourselves reach our own state', () => {
    const { player, seen } = run(ME, ME);
    expect(seen).toEqual(['public', 'private']);
    expect(player.serverIntProps.get(PropertyInt.LumAugDamageRating)).toBe(5);
    expect(player.availableLuminance).toBe(900n);
  });

  it('the same broadcast about another player leaves ours alone', () => {
    const { player, seen } = run(OTHER, ME);
    expect(seen).toEqual(['public']);
    expect(player.serverIntProps.get(PropertyInt.LumAugDamageRating)).toBe(1);
  });

  it('before we are in the world nothing is ours', () => {
    expect(run(ME, null).seen).toEqual(['public']);
  });

  it('a public remove of our own quality removes it', () => {
    expect(run(ME, ME, true).player.serverIntProps.has(PropertyInt.LumAugDamageRating)).toBe(false);
  });
});

describe('BUG.gdl-health-loss-not-combat', () => {
  const deliver = (player: PlayerState, opcode: number, key: number, current: number): CurrentVitalChange | null => {
    let out: CurrentVitalChange | null = null;
    const apply = (d: { key: number; value: number }): void => { out = applyCurrentVital(player, d.key, d.value); };
    send({ onPrivateUpdateVital: apply, onPrivateUpdateAttribute2ndLevel: apply }, opcode, (w) => {
      w.writeUInt32(key);
      if (opcode === GameMessageOpcode.PrivateUpdateVital) { w.writeUInt32(0); w.writeUInt32(0); w.writeUInt32(0); }
      w.writeUInt32(current);
    });
    return out;
  };
  const hurt = (): PlayerState => {
    const p = new PlayerState();
    p.vitals.setStartingValue(VitalId.Health, 100);
    p.vitals.setCurrent(VitalId.Health, 80, p.attributes);
    return p;
  };

  for (const [name, opcode] of [
    ["the GDL family's whole record (0x02E7)", GameMessageOpcode.PrivateUpdateVital],
    ["ACE's short one (0x02E9)", GameMessageOpcode.PrivateUpdateAttribute2ndLevel],
  ] as const) {
    it(`${name}: health going down is a loss, going up is not`, () => {
      const p = hurt();
      expect(deliver(p, opcode, VitalKey.Health, 60)).toMatchObject({ vital: VitalId.Health, healthLost: true });
      expect(p.vitals.getCurrent(VitalId.Health)).toBe(60);
      expect(deliver(p, opcode, VitalKey.Health, 70)).toMatchObject({ healthLost: false });
    });
  }

  it('stamina spent is not a health loss, and a max key is not a current vital', () => {
    expect(deliver(hurt(), GameMessageOpcode.PrivateUpdateVital, VitalKey.Stamina, 0)).toMatchObject({ vital: VitalId.Stamina, healthLost: false });
    expect(deliver(hurt(), GameMessageOpcode.PrivateUpdateVital, VitalKey.MaxHealth, 0)).toBeNull();
  });
});

describe('BUG.own-monarch-lost-on-relog', () => {
  it('our own CreateObject says who our monarch is, so a fellow member shows as one after a login', () => {
    const player = new PlayerState();
    expect(allegianceMember(0x50000099, player.monarchGuid)).toBe(false);
    applySelfSubject({ guid: ME, monarchGuid: 0x50000099 } as Partial<CreateObjectData>, player, null);
    expect(allegianceMember(0x50000099, player.monarchGuid)).toBe(true);
    applySelfSubject({ guid: ME } as Partial<CreateObjectData>, player, null);
    expect(player.monarchGuid).toBe(0);
  });
});

describe('BUG.public-bool-iid-not-applied', () => {
  const object = (over: Partial<ServerObject>): ServerObject => ({ guid: 0x80000001, objectDescFlags: 0, ...over }) as ServerObject;

  it('unlocking a chest makes it openable (its cells, its drops), locking it again does not', () => {
    const chest = object({ objectDescFlags: ObjectDescriptionFlag.Stuck, isLocked: true });
    const locked = (on: boolean): void => send({ onPublicUpdatePropertyBool: (d) => applyPublicUpdatePropertyBool(chest, d.key, d.value as boolean) },
      GameMessageOpcode.PublicUpdatePropertyBool, (w) => { w.writeUInt32(chest.guid); w.writeUInt32(PropertyBool.Locked); w.writeUInt32(on ? 1 : 0); });
    expect(itemListCapacity(chest.objectDescFlags, 24)).toBe(0);
    locked(false);
    expect(chest.isLocked).toBe(false);
    expect(chest.objectDescFlags).toBe(ObjectDescriptionFlag.Stuck | ObjectDescriptionFlag.Openable);
    expect(itemListCapacity(chest.objectDescFlags, 24)).toBe(24);
    locked(true);
    expect(chest.objectDescFlags).toBe(ObjectDescriptionFlag.Stuck);
  });

  it('a hook told its new house owner takes items', () => {
    const hook = object({ hookType: 1, hookItemTypes: ItemType.Armor, houseOwnerId: 0 });
    const shield = { hookType: 1, itemType: ItemType.Armor };
    expect(checkHookStatus(shield as never, hook as never)).toEqual({ ok: false, noOwner: true });
    send({ onPublicUpdatePropertyInstanceID: (d) => applyPublicUpdatePropertyInstanceId(hook, d.key, d.value as number) },
      GameMessageOpcode.PublicUpdateInstanceId,
      (w) => { w.writeUInt32(hook.guid); w.writeUInt32(PropertyInstanceId.HouseOwner); w.writeUInt32(ME); });
    expect(checkHookStatus(shield as never, hook as never)).toEqual({ ok: true, noOwner: false });
  });
});

describe('BUG.tailored-slots-stale', () => {
  it('a reduced coat covers only the chest', () => {
    const inv = new InventoryManager();
    const coat = 0x80000002;
    inv.addItem({
      weenieClassId: 1, name: 'Coat', value: 1, burden: 1, stackSize: 1, maxStackSize: 1, stackable: false, containerId: 0,
      validLocations: EquipMask.ChestArmor | EquipMask.UpperArmArmor | EquipMask.LowerArmArmor, clothingPriority: 0x7000,
    } as never, coat);
    for (const [key, value] of [[PropertyInt.ValidLocations, EquipMask.ChestArmor], [PropertyInt.ClothingPriority, 0x400]] as const) {
      let changed = false;
      send({ onPublicUpdatePropertyInt: (d) => { changed = inv.applyPublicPropertyInt(d.guid, d.key, d.value as number); } },
        GameMessageOpcode.PublicUpdatePropertyInt, (w) => { w.writeUInt32(coat); w.writeUInt32(key); w.writeInt32(value); });
      expect(changed).toBe(true);
    }
    expect(inv.getItem(coat)).toMatchObject({ validLocations: EquipMask.ChestArmor, clothingPriority: 0x400 });
  });
});
