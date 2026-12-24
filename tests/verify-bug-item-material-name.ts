/**
 * BUG.item-material-name (webac#41): the client names an object with its material in front
 * ("Brass Salvage (60)", "Ivory Cestus"), as ACCWeenieObject::GetObjectName @ 0x0058e6e0 does,
 * wherever it shows a name, and the stored name stays the server's raw text.
 *
 * The material reaches the UI from the wire (CreateObject, a vendor's wares), through the stores
 * (world objects, inventory entries, a chest's contents, trade rows), and is put in front only when
 * the name is drawn. The 1999 client has no such rule and its server sends no material: unchanged.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { getMaterialName, getObjectName, inqMaterialName, MATERIAL_NAMES, MaterialType, type InventoryItem } from '@ac/shared';
import { BinaryWriter, parseApproachVendor, parseCreateObject } from '../packages/network/src/MessageSerializer.js';
import { Adapter1999 } from '../packages/network/src/era1999/Adapter1999.js';
import { codecs1999 } from '../packages/network/src/era1999/codecs/index.js';
import { Writer1999 } from '../packages/network/src/era1999/Wire1999.js';
import { BinaryReader, deserializeMessage, parseCreateObjectFromReader } from '../packages/network/src/MessageSerializer.js';
import { buildInventoryEntry } from '../packages/renderer/src/network/objectSubjectRouting.js';
import { ItemShortcutRestorer } from '../packages/renderer/src/network/itemShortcutRestore.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { OpenContainerTracker } from '../packages/renderer/src/world/OpenContainerTracker.js';
import { examineHeldItem, resolveExamineHeader } from '../packages/renderer/src/ui/examineHeader.js';
import { examineTitle } from '../packages/renderer/src/ui/examine/ExaminationWindow.js';
import { itemHoverText, itemTooltipText } from '../packages/renderer/src/ui/HudTooltips.js';
import { worldHoverTooltipText } from '../packages/renderer/src/ui/WorldHoverTooltip.js';
import { tradeItemEntryFor } from '../packages/renderer/src/ui/tradeItemEntry.js';
import { tradeSplitNotice } from '../packages/renderer/src/ui/SecureTradePanel.js';
import { buildVendorSellRows } from '../packages/renderer/src/ui/VendorSellDrag.js';
import { ownedUseSubject, containedUseSubject } from '../packages/renderer/src/input/UseObject.js';
import { placementObjectFromRecords } from '../packages/renderer/src/inventory/PlacementObjectOf.js';
import { knownObjectNames } from '../packages/renderer/src/telemetry/RefusalTemplates.js';
import { lootRuleFor } from '../packages/renderer/src/agent/RoutineEngine.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { DUAL_DID_MATERIALS, readDualDidMapper } from '../packages/dat-parser/src/file-types/DualDidMapper.js';
import { openDat } from './_harness/dat.js';

const IVORY = MaterialType.Ivory;
const BRASS = MaterialType.Brass;

/* ── GetObjectName ────────────────────────────────────────────────────── */

describe('getObjectName: GetObjectName @ 0x0058e6e0', () => {
  it('puts the material in front of the name', () => {
    expect(getObjectName({ name: 'Salvage (60)', materialType: BRASS })).toBe('Brass Salvage (60)');
    expect(getObjectName({ name: 'Cestus', materialType: IVORY, stackSize: 1 })).toBe('Ivory Cestus');
  });
  it('a stack is named plural first: the server plural, else the fallback', () => {
    expect(getObjectName({ name: 'Bead', pluralName: 'Beads', stackSize: 5, materialType: IVORY })).toBe('Ivory Beads');
    expect(getObjectName({ name: 'Cestus', stackSize: 2, materialType: IVORY })).toBe('Ivory Cestuses');
    expect(getObjectName({ name: 'Bead', pluralName: 'Beads', stackSize: 5, materialType: IVORY }, 'singular')).toBe('Ivory Bead');
    expect(getObjectName({ name: 'Bead', materialType: IVORY }, 'plural')).toBe('Ivory Beads');
  });
  it('a name that already has its material shows it once, in front', () => {
    expect(getObjectName({ name: 'Ivory Cestus', materialType: IVORY })).toBe('Ivory Cestus');
    expect(getObjectName({ name: 'Salvaged Brass', materialType: BRASS })).toBe('Brass Salvaged');
    expect(getObjectName({ name: 'Ivory Box of Ivory', materialType: IVORY })).toBe('Ivory Box of');
  });
  it('the match is case-sensitive (strstr), and an untouched name is not trimmed', () => {
    expect(getObjectName({ name: 'ivory Cestus', materialType: IVORY })).toBe('Ivory ivory Cestus');
    expect(getObjectName({ name: 'Cestus ', materialType: IVORY })).toBe('Ivory Cestus ');
  });
  it('a name that is only its material keeps the space of "%s %s"', () => {
    expect(getObjectName({ name: 'Emerald', materialType: MaterialType.Emerald })).toBe('Emerald ');
  });
  it('no material, or an id the DAT has no name for: the name alone', () => {
    for (const materialType of [undefined, 0, -1, 78, 999]) expect(getObjectName({ name: 'Cestus', materialType })).toBe('Cestus');
    expect(getObjectName({ name: '', materialType: IVORY })).toBe('');
  });
  it('a hidden admin loses the "+"; anyone else keeps it', () => {
    expect(getObjectName({ name: '+Ann', objectDescFlags: 0x48 })).toBe('Ann');
    expect(getObjectName({ name: '+Ann', objectDescFlags: 0x8 })).toBe('+Ann');
  });
  it('never touches the object it names', () => {
    const o = Object.freeze({ name: 'Cestus', materialType: IVORY, stackSize: 1 });
    getObjectName(o);
    expect(o.name).toBe('Cestus');
  });
});

describe('material names', () => {
  it('the client spells 40 "Smoky Quartz"; the loot-rule table keeps the plugins\' spelling', () => {
    expect(inqMaterialName(40)).toBe('Smoky Quartz');
    expect(getMaterialName(40)).toBe('Smoky Quartz');
    expect(MATERIAL_NAMES[40]).toBe('Smokey Quartz');
    expect(inqMaterialName(999)).toBeNull();
  });
  const PORTAL = resolve(__dirname, '../dat/client_portal.dat');
  describe.skipIf(!existsSync(PORTAL))('against portal.dat 0x27000000', () => {
    let names: Map<number, string>;
    beforeAll(() => {
      names = readDualDidMapper(new DatReader(openDat(PORTAL).getFileData(DUAL_DID_MATERIALS)!)).client.enumToName;
    });
    it('every id but 0 has the DAT\'s text', () => {
      expect(names.size).toBeGreaterThan(70);
      for (const [id, raw] of names) if (id !== 0) expect([id, inqMaterialName(id)]).toEqual([id, raw.replace(/_/g, ' ')]);
    });
  });
});

/* ── the wire and the stores ──────────────────────────────────────────── */

const CESTUS = 0x80000c01;
const F_VALUE = 0x8;
const F_MATERIAL = 0x80000000;

function pad(w: BinaryWriter): void { while (w.position % 4) w.writeUInt8(0); }
/** SerializeCreateObject's weenie block: a value and (last) the material. */
function weenie(w: BinaryWriter, name: string, material: number): void {
  w.writeUInt32((F_VALUE | (material ? F_MATERIAL : 0)) >>> 0);
  w.writeString16(name);
  w.writeUInt16(0x0123); w.writeUInt16(0x01a4);
  w.writeUInt32(1); w.writeUInt32(0); // MeleeWeapon, no bitfield
  pad(w);
  w.writeUInt32(250);
  if (material) w.writeUInt32(material);
  pad(w);
}
function createObject(name: string, material: number): Uint8Array {
  const w = new BinaryWriter(256);
  w.writeUInt32(CESTUS);
  w.writeUInt8(0x11); w.writeUInt8(0); w.writeUInt8(0); w.writeUInt8(0);
  w.writeUInt32(0); w.writeUInt32(0);
  for (let i = 0; i < 9; i++) w.writeUInt16(0);
  pad(w);
  weenie(w, name, material);
  return w.toBuffer();
}

describe('the material reaches every store with the raw name', () => {
  const data = parseCreateObject(createObject('Cestus', IVORY))!;

  it('CreateObject and the inventory entry', () => {
    expect([data.name, data.materialType]).toEqual(['Cestus', IVORY]);
    const entry = buildInventoryEntry(data);
    expect([entry.name, entry.materialType]).toEqual(['Cestus', IVORY]);
    expect(getObjectName(entry)).toBe('Ivory Cestus');
  });

  it('a vendor\'s wares, and the ware after one with a material', () => {
    const w = new BinaryWriter(512);
    w.writeUInt32(0x70110001); w.writeUInt32(0x3fffffff); w.writeUInt32(0); w.writeUInt32(1000000); w.writeUInt32(1);
    w.writeFloat32(1); w.writeFloat32(1);
    w.writeUInt32(0); w.writeUInt32(0);
    w.writeString16('');
    w.writeUInt32(2);
    w.writeUInt32(0xff000001); w.writeUInt32(CESTUS);
    weenie(w, 'Cestus', IVORY);
    w.writeUInt32(0xff000001); w.writeUInt32(CESTUS + 1);
    weenie(w, 'Torch', 0);
    const items = parseApproachVendor(w.toBuffer())!.items;
    expect(items.map((i) => [i.name, i.materialType])).toEqual([['Cestus', IVORY], ['Torch', undefined]]);
  });

  it('a world object, on its create and when an update changes it', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const som = new ServerObjectManager({} as any, {} as any, { add: () => {}, remove: () => {} } as any);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (som as any).buildMesh = () => new THREE.Group();
    const obj = som.createObject(data)!;
    expect([obj.name, obj.materialType]).toEqual(['Cestus', IVORY]);
    expect(worldHoverTooltipText(obj, true)).toBe('Ivory Cestus');
    som.createObject({ ...data, materialType: 0 });
    expect(getObjectName(som.getObject(CESTUS)!)).toBe('Cestus');
  });

  it('a chest\'s contents: sent by the server, and stored from the pack', () => {
    const t = new OpenContainerTracker();
    t.viewContents(0x600, [{ guid: CESTUS, containerType: 0 }]);
    t.trackCreateObject({ guid: CESTUS, containerId: 0x600, name: 'Cestus', iconDid: 1, stackSize: 1, itemType: 1, materialType: IVORY });
    t.trackStoredItem(0x602, { name: 'Salvage (60)', iconDid: 1, stackSize: 1, materialType: BRASS });
    t.trackStoredItem(0x603, { name: 'Torch', iconDid: 1, stackSize: 1 });
    expect(t.items().map((i) => getObjectName(i))).toEqual(['Ivory Cestus', 'Brass Salvage (60)', 'Torch']);
    expect(t.items().map((i) => i.name)).toEqual(['Cestus', 'Salvage (60)', 'Torch']);
  });

  it('a trade row and a sell row', () => {
    const row = tradeItemEntryFor(CESTUS, { name: 'Cestus', materialType: IVORY, stackSize: 1 }, false);
    expect([row.name, itemTooltipText(row)]).toEqual(['Cestus', 'Ivory Cestus']);
    expect(tradeSplitNotice(row)).toContain('Ivory Cestus');
    const [sell] = buildVendorSellRows([item(CESTUS, 'Cestus', { materialType: IVORY })], 0x3fffffff, 1);
    expect([sell.name, sell.materialType]).toEqual(['Cestus', IVORY]);
  });
});

/* ── the lines and titles ─────────────────────────────────────────────── */

function item(id: number, name: string, over: Partial<InventoryItem> = {}): InventoryItem {
  return { id, weenieClassId: 1, name, value: 100, burden: 10, stackSize: 1, maxStackSize: 1, stackable: false, containerId: 0x50000001, iconDid: 0x06001234, itemType: 1, ...over };
}

describe('titles, tooltips and status lines', () => {
  const cestus = item(CESTUS, 'Cestus', { materialType: IVORY });

  it('the examine title, for a world object, a held item and a chest\'s; the raw name stays beside it', () => {
    const world = resolveExamineHeader(CESTUS, { name: 'Cestus', materialType: IVORY }, null, undefined);
    expect([world.name, world.displayName]).toEqual(['Cestus', 'Ivory Cestus']);
    expect(examineTitle(world.displayName, 1)).toBe('Ivory Cestus');
    const held = resolveExamineHeader(CESTUS, null, examineHeldItem(CESTUS, cestus, []), undefined);
    expect([held.name, held.displayName]).toEqual(['Cestus', 'Ivory Cestus']);
    const chest = examineHeldItem(CESTUS, null, [{ guid: CESTUS, name: 'Cestus', materialType: IVORY }]);
    expect(resolveExamineHeader(CESTUS, null, chest, undefined).displayName).toBe('Ivory Cestus');
    // An unknown object: only the appraisal's own name, as the server composed it.
    expect(resolveExamineHeader(CESTUS, null, null, new Map([[1, 'Cestus']])).displayName).toBe('Cestus');
  });

  it('item tooltips, with the 1999 hint only where the era has one', () => {
    expect(itemHoverText(cestus, 'pack', null)).toBe('Ivory Cestus');
    expect(itemTooltipText({ name: 'Bead', pluralName: 'Beads', stackSize: 5, materialType: IVORY })).toBe('5 Ivory Beads');
  });

  it('use lines and placement refusals name the material; owned, contained or on the ground', () => {
    expect(ownedUseSubject(CESTUS, cestus).name).toBe('Ivory Cestus');
    expect(containedUseSubject(CESTUS, cestus, 0x600).name).toBe('Ivory Cestus');
    const ground = placementObjectFromRecords(CESTUS, { world: { name: 'Cestus', materialType: IVORY } }, { inTrade: false, inOpenContainer: false });
    expect(ground!.name).toBe('Ivory Cestus');
  });

  it('a toolbar shortcut\'s tooltip and its refusal', () => {
    const titles: string[] = [];
    const r = new ItemShortcutRestorer((_i, _d, title) => { if (title) titles.push(title); });
    expect(r.createShortcutToItem(CESTUS, 0, { owned: true, item: cestus }, false, false)).toBeNull();
    expect(titles).toEqual(['Ivory Cestus']);
    expect(r.createShortcutToItem(CESTUS, 1, { owned: false, item: cestus }, false, false)).toBe('You cannot make a shortcut to the Ivory Cestus');
  });

  it('the refusal report\'s scrub knows the shown name too', () => {
    expect(knownObjectNames('Tester', [cestus])).toEqual(expect.arrayContaining(['Cestus', 'Ivory Cestus']));
  });
});

/* ── matching stays on the raw name ───────────────────────────────────── */

describe('loot rules match the server\'s name', () => {
  it('an exact-name rule still takes the item, and the shown name is not what it sees', () => {
    const entry = buildInventoryEntry(parseCreateObject(createObject('Cestus', IVORY))!);
    const rule = (name: string) => [{ label: 'r', action: 'keep' as const, match: { name } }];
    expect(lootRuleFor(rule('^Cestus$'), entry)?.label).toBe('r');
    expect(lootRuleFor(rule('^Ivory Cestus$'), entry)).toBeNull();
  });
});

/* ── 1999 ─────────────────────────────────────────────────────────────── */

describe('AC1999: no material, names unchanged (GetObjectName_Instance @ 0x004e04f0)', () => {
  function create1999(extraHeader: number): Uint8Array {
    const w = new Writer1999().u32(0xf745).u32(CESTUS);
    w.u8(0x11).u8(1).u8(0).u8(1).u16(0x007e).u16(0x8123).u8(0).u8(0).u8(2).u16(0x9001).align4();
    w.u32(0x1 | 0x2 | 0x20000 | 0x8000).u32(0x14).u32(0x65);
    w.u32(0xa9b40019).f32(10).f32(20).f32(30).f32(1).f32(0).f32(0).f32(0);
    w.u32(0x09000001).u32(0x020000c4);
    for (let i = 0; i < 9; i++) w.u16(i + 1);
    w.align4();
    w.u32((0x8 | extraHeader) >>> 0).acString('Ivory Cestus').u16(0x11ea).u16(0x1aa5).u32(1).u32(0x10);
    w.u32(10);
    if (extraHeader) w.u32(IVORY);
    return w.align4().toBytes();
  }
  const adapter = () => new Adapter1999(codecs1999(), { account: 'acjs', log: () => {} });

  it('an object through the 1999 codec carries no material and shows the server\'s name', () => {
    const msg = deserializeMessage(adapter().inbound(create1999(0), 3)[0]);
    if (msg.type !== 'direct') throw new Error('not a direct message');
    const obj = parseCreateObjectFromReader(new BinaryReader(msg.payload));
    expect(obj.materialType || 0).toBe(0);
    expect(getObjectName(obj)).toBe('Ivory Cestus');
    expect(getObjectName(buildInventoryEntry(obj))).toBe('Ivory Cestus');
  });
  it('the end-of-retail material bit is no part of the 1999 header: such an object is not let through', () => {
    const out: Uint8Array[] = [];
    try { out.push(...adapter().inbound(create1999(F_MATERIAL), 3)); } catch { /* refused */ }
    expect(out).toEqual([]);
  });
});

/* ── the real GameUI ──────────────────────────────────────────────────── */

const PLAYER = 0x50000001;
const PACK = 0x80000b01;
const WORN = 0x80000b02;
const SALVAGE = 0x80000b03;
const BEADS = 0x80000b04;

describe('GameUI shows the material', () => {
  let H: GameUIFixture;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  let texts: string[] = [];
  let notices: string[] = [];

  const INVENTORY = [
    item(CESTUS, 'Cestus', { materialType: IVORY, containerId: PLAYER }),
    item(SALVAGE, 'Salvage (60)', { materialType: BRASS, containerId: PLAYER, itemType: 0x40000000, structure: 60, maxStructure: 100 }),
    item(BEADS, 'Bead', { pluralName: 'Beads', materialType: IVORY, containerId: PLAYER, stackSize: 5, maxStackSize: 10 }),
    item(PACK, 'Sack', { materialType: MaterialType.Leather, containerId: PLAYER, itemType: 0x200, itemsCapacity: 24 }),
  ];
  const WORN_ITEMS = [{ ...item(WORN, 'Bracelet', { materialType: BRASS }), slot: 0x10000, validLocations: 0x30000 }];
  const tips = (): (string | undefined)[] =>
    ([...H.win.document.querySelectorAll('[data-ac-tooltip-text]')] as HTMLElement[]).map((e) => e.dataset.acTooltipText);

  beforeAll(async () => {
    H = await mountGameUI();
    ui = H.ui;
    const make = (_layout: number, parent: HTMLElement) => {
      const root = H.win.document.createElement('div');
      parent.appendChild(root);
      const elements = new Map<number, HTMLElement>();
      const get = elements.get.bind(elements);
      // Every element a panel asks for exists, so its real render path runs.
      elements.get = (id: number) => {
        let el = get(id);
        if (!el) { el = H.win.document.createElement('div') as HTMLElement; root.appendChild(el); elements.set(id, el); }
        return el;
      };
      return {
        root, elements, descs: new Map(), setText: (_id: number, t: string) => { texts.push(t); }, setState: () => {}, setInteractive: () => {},
        setVisible: () => {}, setTexture: () => {}, close: () => { root.remove(); }, destroy: () => { root.remove(); },
      };
    };
    ui.layoutRenderer = { render: make, renderPanel: make };
    ui.displayErrorText = (t: string) => { notices.push(t); };
    ui.setInventoryOwner('Tester', 0);
    ui.setSidePackGuids([PLAYER, PACK]);
    ui.setInventoryData(INVENTORY, WORN_ITEMS, 30, 15000);
    ui.uiManager.setScreen('game');
    ui.renderHUD();
  }, 60_000);
  afterAll(() => H?.teardown());
  beforeEach(() => { texts = []; notices = []; });

  const select = (t: Record<string, unknown>): string => {
    ui.hud.setTarget({ level: 0, healthFraction: 0, distance: 0, type: 'item', ...t });
    ui.updateHUD();
    return ui.targetNameHost.textContent;
  };

  it('the selection bar: one item, a stack, and a new material on the same name', () => {
    expect(select({ id: CESTUS, name: 'Cestus', materialType: IVORY, stackSize: 1 })).toBe('Ivory Cestus');
    expect(select({ id: BEADS, name: 'Bead', pluralName: 'Beads', materialType: IVORY, stackSize: 5 })).toBe('5 Ivory Beads');
    expect(select({ id: CESTUS, name: 'Cestus', materialType: IVORY, stackSize: 1 })).toBe('Ivory Cestus');
    expect(select({ id: CESTUS + 1, name: 'Cestus', materialType: BRASS, stackSize: 1 })).toBe('Brass Cestus');
    expect(select({ id: CESTUS + 2, name: 'Cestus', stackSize: 1 })).toBe('Cestus');
    expect(ui.hud.target.name).toBe('Cestus');
  });

  it('an item selected in the pack carries its material to the bar', () => {
    ui.selectHeldItem(INVENTORY[1]);
    expect(ui.targetNameHost.textContent).toBe('Brass Salvage (60)');
    expect(ui.hud.target.name).toBe('Salvage (60)');
  });

  it('the inventory: pack cells, the side pack, the paperdoll', () => {
    if (!ui.inventoryVisible) ui.toggleInventory(); else ui.renderInventoryPanel();
    const shown = tips();
    for (const t of ['Ivory Cestus', 'Brass Salvage (60)', '5 Ivory Beads', 'Leather Sack']) expect(shown).toContain(t);
    expect(shown.some((t) => t?.includes('Brass Bracelet'))).toBe(true);
    expect(shown).not.toContain('Cestus');
  });

  it('a chest\'s row', () => {
    ui.showContainerPanel(0x600, [{ guid: CESTUS + 9, name: 'Cestus', materialType: BRASS, iconDid: 1, stackSize: 1, containerId: 0x600, itemType: 1 }], -1, { name: 'Chest' });
    ui.renderContainerPanel();
    expect(tips()).toContain('Brass Cestus');
    ui.hideContainerPanel();
  });

  it('a vendor: the selected ware\'s name line, one and several', () => {
    const ware = { guid: CESTUS + 20, weenieClassId: 1, name: 'Cestus', materialType: IVORY, price: 10, burden: 1, stackSize: 1, itemType: 1, descStackSize: 1, maxStackSize: 1 };
    ui.showVendorWindow('Shopkeeper', [ware], [], undefined, undefined, undefined, undefined, 0x70110001,
      { itemTypes: 0x3fffffff, minValue: 0, maxValue: 1000000 });
    ui.seedVendorSelection(ware, true);
    texts = [];
    ui.renderVendorPanel();
    expect(texts).toContain('Ivory Cestus');
    expect(texts).not.toContain('Cestus');
    expect(ui.targetNameHost.textContent).toBe('Ivory Cestus');
    ui.hideVendorWindow();
  });

  it('the salvage list and a trade list', () => {
    ui.showSalvagePanel(0x8000c001);
    ui.salvageItems = [INVENTORY[0]];
    ui.renderSalvagePanel();
    const salvage = H.win.document.querySelector('[data-ac-salvage-cell="item"]') as HTMLElement;
    expect(salvage.dataset.acTooltipText).toBe('Ivory Cestus');
    ui.salvageItems = [];
    ui.hideSalvagePanel();

    ui.showTradeWindow('Bo');
    ui.setTradeData({ ...ui.tradeData, partnerGuid: 0x50000002, partnerName: 'Bo', yourItems: [], theirItems: [tradeItemEntryFor(CESTUS + 30, { name: 'Cestus', materialType: BRASS, stackSize: 1, iconId: 1 }, false)] });
    const cell = H.win.document.querySelector('[data-ac-trade-cell="item"]') as HTMLElement | null;
    expect(cell?.dataset.acTooltipText).toBe('Brass Cestus');
  });
});
