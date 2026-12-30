/**
 * RECON.object-is-attackable-port — ClientCombatSystem::ObjectIsAttackable
 * @ 0056a600, every branch: creature gate, FreePK on either side, the
 * non-player Attackable bit unless a pet owner is set, and the player-vs-
 * player PK / PK-lite pairing (ACCWeenieObject::IsPlayer bit 0x8, IsPK 0x20,
 * IsPKLite 0x2000000).
 */
import { describe, it, expect } from 'vitest';
import { ItemType, ObjectDescriptionFlag as F, CombatMode, PlayerKillerStatus as PK, PropertyInt } from '@ac/shared';
import { isObjectAttackable, tracksCombatTarget } from '../packages/renderer/src/input/InteractionSystem.js';
import { applyPublicUpdatePropertyInt, descFlagsForPkStatus, type ServerObject } from '../packages/renderer/src/world/ServerObjectManager.js';

const C = ItemType.Creature;

describe('ObjectIsAttackable (RECON.object-is-attackable-port)', () => {
  it('only creatures', () => {
    expect(isObjectAttackable({ itemType: 0x1, objectDescFlags: F.Attackable })).toBe(false);
  });

  it('monsters: the Attackable bit; vendors / NPCs without it are not', () => {
    expect(isObjectAttackable({ itemType: C, objectDescFlags: F.Attackable })).toBe(true);
    expect(isObjectAttackable({ itemType: C, objectDescFlags: F.Vendor | F.Stuck })).toBe(false);
  });

  it('an owned pet is never attackable, even with the Attackable bit', () => {
    expect(isObjectAttackable({ itemType: C, objectDescFlags: F.Attackable, petOwner: 0x50000001 })).toBe(false);
    expect(isObjectAttackable({ itemType: C, objectDescFlags: F.Attackable, petOwner: 0 })).toBe(true);
  });

  it('FreePK on the target or on the player makes any creature attackable (pets included)', () => {
    expect(isObjectAttackable({ itemType: C, objectDescFlags: F.FreePkStatus, petOwner: 7 })).toBe(true);
    expect(isObjectAttackable({ itemType: C, objectDescFlags: F.Player }, F.FreePkStatus)).toBe(true);
  });

  it('players: only PK vs PK or PK-lite vs PK-lite; Attackable alone is not enough', () => {
    const player = (bits: number) => ({ itemType: C, objectDescFlags: F.Player | F.Attackable | bits });
    expect(isObjectAttackable(player(0), F.Player)).toBe(false);
    expect(isObjectAttackable(player(F.PlayerKiller), F.Player)).toBe(false);
    expect(isObjectAttackable(player(0), F.Player | F.PlayerKiller)).toBe(false);
    expect(isObjectAttackable(player(F.PlayerKiller), F.Player | F.PlayerKiller)).toBe(true);
    expect(isObjectAttackable(player(F.PkLiteStatus), F.Player | F.PkLiteStatus)).toBe(true);
    expect(isObjectAttackable(player(F.PkLiteStatus), F.Player | F.PlayerKiller)).toBe(false);
  });

  it('the double-click and target-tracking gates use the same rule with the player flags', () => {
    const pkTarget = { itemType: C, objectDescFlags: F.Player | F.PlayerKiller };
    // (the double-click's UseObject takes ObjectIsAttackable with these flags — input/UseObject.ts)
    expect(isObjectAttackable(pkTarget, F.Player)).toBe(false);
    expect(isObjectAttackable(pkTarget, F.Player | F.PlayerKiller)).toBe(true);
    const pet = { itemType: C, objectDescFlags: F.Attackable, petOwner: 9, inWorld: true };
    expect(tracksCombatTarget(true, CombatMode.Melee, pet, F.Player)).toBe(false);
    expect(tracksCombatTarget(true, CombatMode.Melee, { ...pet, petOwner: 0 }, F.Player)).toBe(true);
  });
});

describe('a PK change in the session (BUG.pk-change-needs-relog; SetPlayerKillerStatus @ 005ac7c0)', () => {
  const base = F.Player | F.Attackable;
  const other = (flags = base): ServerObject => ({ itemType: C, objectDescFlags: flags, radarBehavior: 1, usable: 0 }) as unknown as ServerObject;
  const told = (o: ServerObject, status: number): ServerObject => { applyPublicUpdatePropertyInt(o, PropertyInt.PlayerKillerStatus, status); return o; };

  it('sets one of the three bits and clears the others, the rest kept', () => {
    const all = base | F.PlayerKiller | F.PkLiteStatus | F.FreePkStatus;
    expect(descFlagsForPkStatus(all, PK.PK)).toBe(base | F.PlayerKiller);
    expect(descFlagsForPkStatus(all, PK.PKLite)).toBe((base | F.PkLiteStatus) >>> 0);
    expect(descFlagsForPkStatus(all, PK.Free)).toBe(base | F.FreePkStatus);
    for (const none of [PK.NPK, PK.Undef, PK.Protected]) expect(descFlagsForPkStatus(all, none)).toBe(base);
  });

  it('both turned PK, or both PKLite: attackable with no relog; one of each: not', () => {
    for (const st of [PK.PK, PK.PKLite]) expect(isObjectAttackable(told(other(), st), descFlagsForPkStatus(base, st))).toBe(true);
    expect(isObjectAttackable(told(other(), PK.PK), descFlagsForPkStatus(base, PK.PKLite))).toBe(false);
    expect(isObjectAttackable(told(other(), PK.PK), base)).toBe(false);
  });

  it('a PK who died (the server says NPK) is no target until the server says PK again', () => {
    const me = base | F.PlayerKiller, o = other(base | F.PlayerKiller);
    expect(isObjectAttackable(told(o, PK.NPK), me)).toBe(false);
    expect(isObjectAttackable(told(o, PK.PK), me)).toBe(true);
    expect(o.playerKillerStatus).toBe(PK.PK);
  });

  it('the item type, useability and radar visibility follow their updates too (OnStatUpdated @ 0058df20)', () => {
    const o = other();
    applyPublicUpdatePropertyInt(o, PropertyInt.ShowableOnRadar, 4);
    applyPublicUpdatePropertyInt(o, PropertyInt.ItemUseable, 0x20);
    applyPublicUpdatePropertyInt(o, PropertyInt.ItemType, ItemType.Misc);
    expect([o.radarBehavior, o.usable, o.itemType]).toEqual([4, 0x20, ItemType.Misc]);
  });
});
