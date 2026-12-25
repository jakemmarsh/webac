/**
 * BUG.agent-stack-burden-stale — "Prismatic Taper x204, burden 4,197" where 204 tapers weigh 2,040 (ACE, 2026-12-25).
 *
 * A count change (0x0197) carries the new count and value and no burden (ACE GameMessageSetStackSize.cs; GDLE and
 * AC1999 NotifyStackSizeUpdated; retail ServerSaysSetStackSize @ 0058cc40). The agent API paired a burden with the count
 * it first happened to look at, so a merge or a cast before the first look left the weight of one taper wrong for good:
 * 1,440 told for 144, first seen at 70, is 20.6 each. The record now keeps the count its burden was told for.
 *
 * Driven through the real message handler, inventory, equipment, kept records and AgentApi.
 */
import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
import * as THREE from 'three';
import { currentBurden, applyStackPropertyInt, EquipmentSystem, InventoryManager, PropertyInt, STACK_FIGURE_INTS, type EquipMask, type InventoryItem, type StackFigures } from '@ac/shared';
import { BinaryWriter, GameMessageOpcode, deserializeMessage, type CreateObjectData } from '@ac/network';
import { Adapter1999, emptyCodecs } from '../packages/network/src/era1999/Adapter1999.js';
import { registerInventory1999 } from '../packages/network/src/era1999/codecs/Inventory1999.js';
import type { Player1999State } from '../packages/network/src/era1999/codecs/Player1999.js';
import { ServerMessageHandler } from '../packages/renderer/src/network/ServerMessageHandler.js';
import { applySetStackSize, type SetStackSizeDeps } from '../packages/renderer/src/network/applySetStackSize.js';
import { buildInventoryEntry, WorldObjectRecords } from '../packages/renderer/src/network/objectSubjectRouting.js';
import { NonWorldObjectRecords } from '../packages/renderer/src/world/NonWorldObjectRecords.js';
import { applyPublicUpdatePropertyInt, ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { updateRecordFigures } from '../packages/renderer/src/world/recordFigures.js';
import { publicDescFields } from '../packages/renderer/src/agent/inventoryRow.js';
import { itemSlotRow } from '../packages/renderer/src/agent/packCounts.js';
import { withPublicDescription, type AgentAppraisal } from '../packages/renderer/src/agent/itemRecord.js';
import { lootRuleFor } from '../packages/renderer/src/agent/RoutineEngine.js';
import { buildVendorSellRows } from '../packages/renderer/src/ui/VendorSellDrag.js';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.js';
import { FakeHost } from './_harness/agentFake.js';
import { objectData } from './_harness/doorFixture.js';

const ME = 0x50000001, TAPERS = 0x80000a01, ARROWS = 0x80000a02, CHEST = 0x70000001;
const AMMO = 0x800000 as EquipMask;

const tapers = (stack: number, over: Partial<CreateObjectData> = {}): CreateObjectData => objectData({
  guid: TAPERS, name: 'Prismatic Taper', weenieClassId: 20631, itemType: 0x1000, containerId: ME,
  stackSize: stack, maxStackSize: 1000, value: stack * 10, burden: stack * 10, ...over,
});

/** main.ts's wiring of the pieces under test. */
function client() {
  const inv = new InventoryManager();
  const equipment = new EquipmentSystem();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const som = new ServerObjectManager({} as any, {} as any, { add: () => {}, remove: () => {} } as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (som as any).buildMesh = () => new THREE.Group();
  const ground = new WorldObjectRecords();
  const carried = new NonWorldObjectRecords();
  const stash = new Map<number, InventoryItem>();
  const updateKept = (guid: number, change: (rec: StackFigures) => void): void => {
    ground.updateFigures(guid, change);
    carried.updateFigures(guid, change);
    updateRecordFigures(stash, guid, change);
  };
  const deps: SetStackSizeDeps = {
    equipmentUpdateStackSize: (g, n, v) => equipment.updateStackSize(g, n, v),
    getInventoryItem: (g) => inv.getItem(g),
    openContainerUpdateStackSize: () => false,
    getWorldObject: (g) => som.getObject(g),
    updateKeptRecords: updateKept,
    getToolbarTarget: () => null, getOpenContainerGuid: () => 0,
    syncInventoryUI: () => {}, syncOpenContainerUI: () => {}, updateHUD: () => {},
  };
  const h = new ServerMessageHandler();
  h.setHandlers({
    onSetStackSize: (d) => applySetStackSize(deps, d),
    onPublicUpdatePropertyInt: (d) => {
      const val = d.value as number;
      const obj = som.getObject(d.guid);
      if (obj) applyPublicUpdatePropertyInt(obj, d.key, val);
      if (d.key === PropertyInt.StackSize) applySetStackSize(deps, { guid: d.guid, stackSize: val });
      else if (STACK_FIGURE_INTS.has(d.key)) updateKept(d.guid, (rec) => { applyStackPropertyInt(rec, d.key, val); });
      if (inv.applyPublicPropertyInt(d.guid, d.key, val)) equipment.syncFrom(inv.getItem(d.guid)!);
    },
  });
  const send = (opcode: number, body: (w: BinaryWriter) => void): void => {
    const w = new BinaryWriter(32);
    w.writeUInt32(opcode);
    body(w);
    h.handleMessage(deserializeMessage(w.toBuffer()));
  };
  const host = new FakeHost();
  const worn = (): Set<number> => new Set(equipment.getAll().map((e) => e.id));
  host.inventory = () => inv.getAll().map((i) => ({
    guid: i.id, name: i.name, where: worn().has(i.id) ? 'equipped' : 'main pack', ...(i.stackSize > 1 ? { stack: i.stackSize } : {}),
    value: i.value, burden: currentBurden(i), ...publicDescFields(i),
  }));
  const api = new AgentApi(host);
  return {
    inv, equipment, som, ground, carried, stash, api, h,
    /** An own-inventory CreateObject / UpdateObject. */
    create: (d: CreateObjectData) => { inv.addItem(buildInventoryEntry(d), d.guid); carried.remember(d); },
    /** 0x0197 as ACE writes it. */
    count: (guid: number, n: number, value: number) => send(GameMessageOpcode.SetStackSize, (w) => { w.writeUInt8(1); w.writeUInt32(guid); w.writeUInt32(n); w.writeUInt32(value); }),
    /** 0x02CE. */
    int: (guid: number, key: number, value: number) => send(GameMessageOpcode.PublicUpdatePropertyInt, (w) => { w.writeUInt8(1); w.writeUInt32(guid); w.writeUInt32(key); w.writeInt32(value); }),
    row: (guid = TAPERS) => { const r = api.inventory().find((i) => i.guid === guid)!; return { stack: r.stack, value: r.value, burden: r.burden }; },
  };
}

beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

describe('ac_inventory: a stack weighs what its count now weighs', () => {
  it('casts before the first look, then a merge: 144 told, 70 at the first look, 204 after (was 4,197)', () => {
    const c = client();
    c.create(tapers(144));
    c.count(TAPERS, 70, 700);
    expect(c.row()).toEqual({ stack: 70, value: 700, burden: 700 });
    c.count(TAPERS, 204, 2040);
    expect(c.row()).toEqual({ stack: 204, value: 2040, burden: 2040 });
  });

  it('one taper burned before the first look (was 1,457 at 145)', () => {
    const c = client();
    c.create(tapers(211));
    c.count(TAPERS, 210, 2100);
    c.row();
    c.count(TAPERS, 145, 1450);
    expect(c.row().burden).toBe(1450);
  });

  it('a change after the first look, and many without one', () => {
    const c = client();
    c.create(tapers(144));
    expect(c.row().burden).toBe(1440);
    for (let n = 143; n >= 60; n--) c.count(TAPERS, n, n * 10);
    expect(c.row()).toEqual({ stack: 60, value: 600, burden: 600 });
  });

  it('a new description starts the pair again, at the same burden too', () => {
    const c = client();
    c.create(tapers(100));
    c.count(TAPERS, 50, 500);
    c.create(tapers(50, { burden: 1000 })); // heavier each now, the same total as first told
    expect(c.row().burden).toBe(1000);
    c.count(TAPERS, 25, 250);
    expect(c.row().burden).toBe(500);
  });

  it('a stack down to one, and one the server says is 0', () => {
    const c = client();
    c.create(tapers(3));
    c.count(TAPERS, 1, 10);
    expect(c.row()).toEqual({ stack: undefined, value: 10, burden: 10 });
    c.count(TAPERS, 0, 0);
    expect(c.row()).toMatchObject({ value: 0, burden: 0 });
  });

  it('a stack now worth nothing is worth nothing', () => {
    const c = client();
    c.create(tapers(5));
    c.count(TAPERS, 4, 0);
    expect(c.row().value).toBe(0);
  });

  it('AC1999: its 0x197 (no sequence byte) takes the same path; its CreateObject tells no burden, so none is made up', () => {
    const c = client();
    const codecs = emptyCodecs();
    registerInventory1999(codecs, { player: () => ({ guid: ME, eventSequence: 1 }) as Player1999State });
    const a = new Adapter1999(codecs, { account: 'acjs', log: () => {} });
    c.create(tapers(20, { burden: 0 }));
    const w = new BinaryWriter(16);
    for (const v of [0x197, TAPERS, 12, 120]) w.writeUInt32(v);
    for (const m of a.inbound(w.toBuffer(), 3)) c.h.handleMessage(deserializeMessage(m));
    const r = c.row();
    expect([r.stack, r.value, r.burden ?? 0]).toEqual([12, 120, 0]);
  });
});

describe('a server that sends the burden itself is not scaled twice', () => {
  it('after the count', () => {
    const c = client();
    c.create(tapers(145));
    c.count(TAPERS, 204, 2040);
    c.int(TAPERS, PropertyInt.EncumbranceVal, 2040);
    expect(c.row().burden).toBe(2040);
    c.count(TAPERS, 102, 1020);
    expect(c.row().burden).toBe(1020);
  });

  it('as properties in GDLE\'s order (StackSize, EncumbranceVal, Value), then the 0x197', () => {
    const c = client();
    c.create(tapers(145));
    c.int(TAPERS, PropertyInt.StackSize, 204);
    c.int(TAPERS, PropertyInt.EncumbranceVal, 2040);
    c.int(TAPERS, PropertyInt.Value, 2040);
    expect(c.row()).toEqual({ stack: 204, value: 2040, burden: 2040 });
    c.count(TAPERS, 204, 2040);
    expect(c.row()).toEqual({ stack: 204, value: 2040, burden: 2040 });
  });
});

describe('every other copy of the stack', () => {
  it('worn ammunition: its copy has the count, value and burden, and unwielding it keeps them', () => {
    const c = client();
    c.create(tapers(144, { guid: ARROWS, name: 'Arrow', itemType: 0x100, containerId: 0, wielderId: ME }));
    c.equipment.equipItem(c.inv.getItem(ARROWS)!, AMMO, false);
    c.count(ARROWS, 60, 600);
    const copy = c.equipment.getSlot(AMMO)!;
    expect([copy.stackSize, copy.value, currentBurden(copy)]).toEqual([60, 600, 600]);
    expect(c.row(ARROWS)).toEqual({ stack: 60, value: 600, burden: 600 });
    c.int(ARROWS, PropertyInt.EncumbranceVal, 1200);
    expect(currentBurden(copy)).toBe(1200);
  });

  it('a ground or chest stack partly taken, the rest picked up: the count left, not the one it was created with', () => {
    const c = client();
    const d = tapers(100, { containerId: CHEST });
    c.ground.remember(TAPERS, d);
    c.count(TAPERS, 60, 600);
    c.inv.addItem(c.ground.containIn(TAPERS, ME)!, TAPERS);
    expect(c.row()).toEqual({ stack: 60, value: 600, burden: 600 });
    expect(d.stackSize, 'the shared CreateObject is not written').toBe(100);
  });

  it('a world stack picked up and dropped again keeps its figures through both records', () => {
    const c = client();
    const at = { landblock: 0xa9b40019, x: 80, y: 20, z: 94, rw: 1, rx: 0, ry: 0, rz: 0 };
    c.som.createObject(tapers(100, { containerId: 0, position: at }));
    c.count(TAPERS, 60, 600);
    const obj = c.som.getObject(TAPERS)!;
    expect([obj.stackSize, obj.value, currentBurden(obj)]).toEqual([60, 600, 600]);
    c.carried.carryFromWorld(obj.createData!, ME);
    c.som.deleteObject(TAPERS);
    c.count(TAPERS, 30, 300);
    c.som.createObject(c.carried.placeAt({ guid: TAPERS, ...at, instanceSequence: 1, positionSequence: 1, teleportSequence: 1 })!);
    const again = c.som.getObject(TAPERS)!;
    expect([again.stackSize, again.value, currentBurden(again)]).toEqual([30, 300, 300]);
  });

  it('a stack stored in a chest, changed there and taken back', () => {
    const c = client();
    c.create(tapers(100));
    c.stash.set(TAPERS, { ...c.inv.removeItem(TAPERS)! });
    c.count(TAPERS, 40, 400);
    c.inv.addItem(c.stash.get(TAPERS)!, TAPERS);
    expect(c.row()).toEqual({ stack: 40, value: 400, burden: 400 });
  });

  it('the pack rows (Autostack, Autocram) and the vendor\'s selling rows', () => {
    const c = client();
    c.create(tapers(144));
    c.count(TAPERS, 70, 700);
    const item = c.inv.getItem(TAPERS)!;
    expect(itemSlotRow(item, null, { playerGuid: ME, sidePackGuids: [0], worn: new Set(), isPack: () => false })).toMatchObject({ stack: 70, burden: 700 });
    expect(buildVendorSellRows([item], 0x1000, 1)[0]).toMatchObject({ stackSize: 70, burden: 700, price: 700 });
  });
});

describe('an appraisal of a stack is for the count it had', () => {
  const appraisal = (int: Record<number, number>, stack?: number): AgentAppraisal =>
    ({ int, float: {}, string: {}, bool: {}, did: {}, spells: [], spellIds: [], activeSpellIds: [], ...(stack !== undefined ? { stack } : {}) });
  const rec = (d: CreateObjectData, now: number): InventoryItem => {
    const c = client();
    c.create(d);
    c.count(TAPERS, now, now * 10);
    return c.inv.getItem(TAPERS)!;
  };

  it('its value and burden give way to the description\'s once the count changed (a rule on burden read the old one)', () => {
    const r = withPublicDescription(appraisal({ 5: 2110, 19: 2110 }, 211), rec(tapers(211), 60));
    expect([r.int[5], r.int[12], r.int[19]]).toEqual([600, 60, 600]);
    const rule = { action: 'keep', match: { burdenAtMost: 1000 } } as unknown as Parameters<typeof lootRuleFor>[0][number];
    expect(lootRuleFor([rule], { name: 'Prismatic Taper', burden: r.int[5] })).toBe(rule);
  });

  it('AC1999, whose description has no burden: the appraisal\'s, for the count now', () => {
    const r = withPublicDescription(appraisal({ 5: 200, 19: 200 }, 20), rec(tapers(20, { burden: 0 }), 12));
    expect(r.int[5]).toBe(120);
  });

  it('an unstackable item keeps its appraised figures', () => {
    const r = withPublicDescription(appraisal({ 5: 450, 19: 90 }, 1), { stackSize: 1, maxStackSize: 1, value: 80, burden: 400 });
    expect([r.int[5], r.int[19]]).toEqual([450, 90]);
  });
});
