/**
 * PERF.inventory-equip-rebuild - with the inventory open, an equip or unequip rebuilt the whole panel (DAT chrome,
 * ~102 grid cells, the pack column, every wear slot and a fresh paperdoll render) and the ObjDescEvent that every
 * wield brings redrew the paperdoll again. Live (RTX 4080, perfacjs, 4x CPU throttle): 170-290 ms of main-thread
 * work per toggle.
 *
 *  - An inventory-data change now updates the open panel in place (GameUI.updateInventoryPanelInPlace): only the
 *    cells whose builder inputs changed are built again, by the same builders; a structure change (another pack,
 *    the cell count, the Slots view) still takes the full build.
 *  - The paperdoll redraws on an ObjDescEvent only for an armor / clothing change or a look change that is not an
 *    equip (PaperdollRedrawGate, owner ruling 2026-12-01); a full panel build shows the last portrait again while
 *    the look is unchanged.
 *
 * Real GameUI in happy-dom, a stub layout renderer and a fake WebGL renderer that counts doll draws.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as THREE from 'three';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { reconcileKeyedChildren, replaceIfChanged } from '../packages/renderer/src/ui/InventoryPanelInPlace.js';
import {
  PAPERDOLL_ARMOR_MASK, appearanceLookKey, gatePaperdollRedraw, paperdollNeedsRedraw, wornLookSigs,
} from '../packages/renderer/src/ui/PaperdollRedrawGate.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1600, innerHeight: 900 });
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'HTMLCanvasElement', 'Node', 'Event', 'MouseEvent'] as const;
class NoopObserver { observe(): void {} unobserve(): void {} disconnect(): void {} takeRecords(): unknown[] { return []; } }

const BOOTS = 0x100; // EquipMask.FootWear
const WEAPON = 0x100000; // EquipMask.MeleeWeapon
const RING = 0x40000; // EquipMask.FingerWearLeft
const CLOAK = 0x8000000; // EquipMask.Cloak
const NECK = 0x8000; // EquipMask.NeckWear

describe('PERF.inventory-equip-rebuild - reconcileKeyedChildren', () => {
  const saved: Record<string, unknown> = {};
  beforeAll(() => { installDomGlobals(domWindow, DOM_GLOBALS, saved); });
  afterAll(() => { restoreDomGlobals(DOM_GLOBALS, saved); });

  function list(keys: string[]) {
    const parent = domWindow.document.createElement('div') as HTMLElement;
    const current = keys.map((key) => { const el = domWindow.document.createElement('div') as HTMLElement; el.dataset.k = key; parent.appendChild(el); return { key, el }; });
    return { parent, current };
  }
  const build = (keys: string[]) => (i: number) => { const el = domWindow.document.createElement('div') as HTMLElement; el.dataset.k = keys[i]; el.dataset.built = '1'; return el; };
  const order = (parent: HTMLElement) => [...parent.children].map((c) => (c as HTMLElement).dataset.k);

  it('removing one item keeps every other element and builds only the new empty cell', () => {
    const { parent, current } = list(['a', 'b', 'c', 'e', 'e']);
    const wanted = ['a', 'c', 'e', 'e', 'e'];
    const r = reconcileKeyedChildren(parent, current, wanted, build(wanted));
    expect(order(parent)).toEqual(wanted);
    expect(r).toMatchObject({ built: 1, reused: 4, removed: 1 });
    expect(r.next[0].el).toBe(current[0].el);
    expect(r.next[1].el).toBe(current[2].el);
    expect(r.next[2].el).toBe(current[3].el);
    expect(r.next[4].el.dataset.built).toBe('1');
  });

  it('inserting at the front and changing a key rebuilds only those; onReuse sees each kept element at its new index', () => {
    const { parent, current } = list(['a', 'b', 'e']);
    const wanted = ['x', 'a', 'b2'];
    const seen: Array<[string | undefined, number]> = [];
    const r = reconcileKeyedChildren(parent, current, wanted, build(wanted), (el, i) => seen.push([el.dataset.k, i]));
    expect(order(parent)).toEqual(['x', 'a', 'b2']);
    expect(r).toMatchObject({ built: 2, reused: 1, removed: 2 });
    expect(seen).toEqual([['a', 1]]);
  });

  it('replaceIfChanged swaps the element only when its key changed', () => {
    const { parent, current } = list(['s1', 's2']);
    const same = replaceIfChanged(current[0], 's1', () => { throw new Error('built'); });
    expect(same.rebuilt).toBe(false);
    const changed = replaceIfChanged(current[1], 's2b', () => { const el = domWindow.document.createElement('div'); el.dataset.k = 's2b'; return el; });
    expect(changed.rebuilt).toBe(true);
    expect(order(parent)).toEqual(['s1', 's2b']);
  });
});

describe('PERF.inventory-equip-rebuild - PaperdollRedrawGate (owner ruling: armor and clothing only)', () => {
  const look = (n: number) => appearanceLookKey({ basePalette: 0x7e, subPalettes: [{ paletteId: n, offset: 0, length: 8 }], textureChanges: [], animPartChanges: [{ partIndex: 1, partId: n }] });
  const state = (equipped: Array<{ id: number; slot: number }>, lookKey: string | null) => ({ ...wornLookSigs(equipped), lookKey });
  const base = [{ id: 1, slot: BOOTS }];

  it('the armor mask is HeadWear..LowerLegArmor (0x7FFF)', () => {
    expect(PAPERDOLL_ARMOR_MASK).toBe(0x7fff);
  });
  it('the look key leaves the sequence numbers out', () => {
    const a = { basePalette: 1, subPalettes: [], textureChanges: [], animPartChanges: [] };
    expect(appearanceLookKey({ ...a, visualDescSequence: 3 } as never)).toBe(appearanceLookKey({ ...a, visualDescSequence: 4 } as never));
  });
  it('never drawn: draw', () => {
    expect(paperdollNeedsRedraw(null, state(base, look(1)))).toBe(true);
  });
  it('a weapon, a ring, a necklace or a sigil (the same ObjDesc): no redraw', () => {
    const drawn = state(base, look(1));
    for (const slot of [WEAPON, RING, NECK, 0x10000000]) {
      expect(paperdollNeedsRedraw(drawn, state([...base, { id: 9, slot }], look(1)))).toBe(false);
    }
  });
  it('armor or clothing put on or taken off: redraw', () => {
    const drawn = state(base, look(1));
    expect(paperdollNeedsRedraw(drawn, state([...base, { id: 2, slot: 0x200 }], look(2)))).toBe(true);
    expect(paperdollNeedsRedraw(drawn, state([], look(3)))).toBe(true);
    // A look key not known (null) still redraws on an armor change.
    expect(paperdollNeedsRedraw(state(base, null), state([], null))).toBe(true);
  });
  it('a cloak changes the ObjDesc but not the portrait (ruling): no redraw', () => {
    expect(paperdollNeedsRedraw(state(base, look(1)), state([...base, { id: 7, slot: CLOAK }], look(4)))).toBe(false);
  });
  it('a look change with no worn change (barber, Show Helm, dye): redraw', () => {
    expect(paperdollNeedsRedraw(state(base, look(1)), state(base, look(5)))).toBe(true);
  });
  it('the barber after a skipped cloak still redraws (the skipped look is absorbed)', () => {
    let drawn: ReturnType<typeof state> | null = state(base, look(1));
    const cloak = [...base, { id: 7, slot: CLOAK }];
    let g = gatePaperdollRedraw(drawn, state(cloak, look(4)));
    expect(g.redraw).toBe(false);
    drawn = g.drawn;
    g = gatePaperdollRedraw(drawn, state(cloak, look(6)));
    expect(g.redraw).toBe(true);
  });
});

/** A player figure with one retail-like part. */
function playerFigure(): THREE.Group {
  const g = new THREE.Group();
  g.add(new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshLambertMaterial()));
  return g;
}

describe('PERF.inventory-equip-rebuild - the open inventory updates in place (real GameUI)', () => {
  const saved: Record<string, unknown> = {};
  let savedGetContext: unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  let fresh = 0;
  let dollDraws = 0;
  // The stub layout's elements of the latest build: the paperdoll area, the pack strip and the grid area.
  let sections: Map<number, HTMLElement> = new Map();
  const ME = 0x50000003;
  const item = (id: number, name: string, extra: Record<string, unknown> = {}) => ({ id, weenieClassId: 1000 + (id & 0xff), name, value: 5, burden: 50, stackSize: 1, maxStackSize: 1, stackable: false, containerId: ME, ...extra });
  const dirk = item(0x80000f4f, 'Rusted Dirk', { validLocations: WEAPON });
  const apple = item(0x800009e4, 'Apple');
  const boots = item(0x80000a01, 'Leather Boots', { validLocations: BOOTS });
  const ring = item(0x80000a02, 'Ring', { validLocations: 0xc0000 });
  const cloak = item(0x80000a03, 'Cloak', { validLocations: CLOAK });
  const bread = item(0x80000a04, 'Bread', { stackable: true, maxStackSize: 100, stackSize: 3 });
  const carried = [dirk, apple, boots, ring, cloak, bread];
  const cellOf = (guid: number): HTMLElement | null => domWindow.document.querySelector(`[data-inv-guid="${guid}"]`);
  const gridCells = (): HTMLElement[] => [...(sections.get(0x100001cf)?.querySelectorAll('[data-scroll-key^="inv-grid:"] > div > div') ?? [])] as HTMLElement[];
  const snapshot = () => [0x100001cd, 0x100001ce, 0x100001cf].map((id) => sections.get(id)?.innerHTML ?? '');
  const set = (equipped: Array<Record<string, unknown>>, items: Array<Record<string, unknown>> = carried, capacity?: number) =>
    ui.setInventoryData(items, equipped, 100, 15000, capacity);

  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    const g = globalThis as Record<string, unknown>;
    saved.MutationObserver = g.MutationObserver; saved.ResizeObserver = g.ResizeObserver;
    g.MutationObserver = NoopObserver; g.ResizeObserver = NoopObserver;
    const proto = domWindow.HTMLCanvasElement.prototype;
    savedGetContext = proto.getContext;
    proto.getContext = () => ({ createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }), putImageData: () => {} });
    const mod = await import('../packages/renderer/src/ui/GameUI.js');
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    ui = new mod.GameUI(container);
    ui.layoutRenderer = {
      renderPanel: (_id: number, parent: HTMLElement) => {
        const root = domWindow.document.createElement('div');
        parent.appendChild(root);
        const elements = new Map<number, HTMLElement>();
        for (const id of [0x100001d0, 0x100001cd, 0x100001ce, 0x100001cf]) { const el = domWindow.document.createElement('div'); root.appendChild(el); elements.set(id, el); }
        sections = elements;
        return { root, elements, setText: () => {}, close: () => { root.remove(); } };
      },
    };
    const renderer = {
      getRenderTarget: () => null, setRenderTarget: () => {}, getClearAlpha: () => 1, setClearAlpha: () => {},
      clear: () => {}, readRenderTargetPixels: () => {}, info: { programs: [] },
      render: () => { dollDraws++; },
    };
    ui.setUIHost({ renderer, playerModel: playerFigure() } as never);
    const freshBuild = ui.renderInventoryPanelFresh;
    ui.renderInventoryPanelFresh = function (this: unknown) { fresh++; return freshBuild.call(this); };
    ui.setSidePackGuids([ME]);
    set([{ ...boots, slot: BOOTS }]);
    ui.toggleInventory();
  });
  afterAll(() => {
    domWindow.HTMLCanvasElement.prototype.getContext = savedGetContext;
    const g = globalThis as Record<string, unknown>;
    for (const key of ['MutationObserver', 'ResizeObserver']) { if (saved[key] === undefined) delete g[key]; else g[key] = saved[key]; }
    restoreDomGlobals(DOM_GLOBALS, saved);
  });

  it('an equip and an unequip change the open panel without a full build, keeping the cells that did not change', () => {
    set([{ ...boots, slot: BOOTS }]);
    const before = fresh;
    const appleCell = cellOf(apple.id);
    const cellCount = gridCells().length;
    expect(appleCell).not.toBeNull();
    expect(cellOf(dirk.id)).not.toBeNull();

    set([{ ...boots, slot: BOOTS }, { ...dirk, slot: WEAPON }]);
    expect(fresh).toBe(before);
    expect(cellOf(dirk.id)).toBeNull();
    expect(cellOf(apple.id)).toBe(appleCell);
    expect(gridCells().length).toBe(cellCount);
    expect(domWindow.document.querySelector(`[data-equip-guid="${dirk.id}"]`)?.dataset.equipSlot).toBe('Weapon');

    set([{ ...boots, slot: BOOTS }]);
    expect(fresh).toBe(before);
    expect(cellOf(dirk.id)).not.toBeNull();
    expect(cellOf(apple.id)).toBe(appleCell);
    expect(domWindow.document.querySelector(`[data-equip-guid="${dirk.id}"]`)).toBeNull();
  });

  it('after each in-place change the panel is exactly what a full build of the same state makes', () => {
    const steps: Array<() => void> = [
      () => set([{ ...boots, slot: BOOTS }, { ...dirk, slot: WEAPON }]),
      () => set([{ ...boots, slot: BOOTS }]),
      // The first item leaves the grid: every later cell moves up one (their invCellIndex / invSlot follow).
      () => set([{ ...boots, slot: BOOTS }, { ...dirk, slot: WEAPON }, { ...ring, slot: RING }], [apple, bread, dirk, boots, ring, cloak]),
      () => set([{ ...ring, slot: RING }, { ...cloak, slot: CLOAK }], [apple, bread, dirk, boots, ring, cloak]),
      // A stack size and a new item.
      () => set([{ ...ring, slot: RING }], [apple, { ...bread, stackSize: 7 }, dirk, boots, ring, cloak, item(0x80000a05, 'Pyreal')]),
      // The selection moves to a carried item.
      () => { ui.hud.setTarget({ id: apple.id, name: 'Apple', level: 0, healthFraction: 0, distance: 0, type: 'item' }); set([{ ...ring, slot: RING }]); },
    ];
    for (const step of steps) {
      const before = fresh;
      step();
      expect(fresh).toBe(before);
      const inPlace = snapshot();
      ui.renderInventoryPanel();
      expect(fresh).toBe(before + 1);
      expect(snapshot()).toEqual(inPlace);
    }
  });

  it('a structure change takes the full build: the cell count, the Slots view', () => {
    set([{ ...boots, slot: BOOTS }]);
    let before = fresh;
    set([{ ...boots, slot: BOOTS }], carried, 24); // ItemsCapacity 102 -> 24 cells
    expect(fresh).toBe(before + 1);
    expect(gridCells().length).toBe(24);
    set([{ ...boots, slot: BOOTS }], carried, 102);
    before = fresh;
    ui.inventorySlotsView = true;
    set([{ ...boots, slot: BOOTS }]);
    expect(fresh).toBe(before + 1);
    ui.inventorySlotsView = false;
    set([{ ...boots, slot: BOOTS }]);
  });

  it('the portrait: an equip toggle draws nothing; ObjDescEvents redraw only for armor / clothing or a look change', () => {
    const look = (n: number) => `look-${n}`;
    const worn = (...e: Array<Record<string, unknown>>) => e as never[];
    set([{ ...boots, slot: BOOTS }]);
    ui.onPlayerObjDescChanged({ lookKey: look(1), equipped: worn({ ...boots, slot: BOOTS }) });
    let draws = dollDraws;
    // The inventory-data side of a wield never draws the doll.
    set([{ ...boots, slot: BOOTS }, { ...dirk, slot: WEAPON }]);
    set([{ ...boots, slot: BOOTS }]);
    expect(dollDraws).toBe(draws);
    // Weapon, ring: the same look. Cloak: a new look, not shown.
    ui.onPlayerObjDescChanged({ lookKey: look(1), equipped: worn({ ...boots, slot: BOOTS }, { ...dirk, slot: WEAPON }) });
    ui.onPlayerObjDescChanged({ lookKey: look(1), equipped: worn({ ...boots, slot: BOOTS }, { ...dirk, slot: WEAPON }, { ...ring, slot: RING }) });
    ui.onPlayerObjDescChanged({ lookKey: look(2), equipped: worn({ ...boots, slot: BOOTS }, { ...dirk, slot: WEAPON }, { ...ring, slot: RING }, { ...cloak, slot: CLOAK }) });
    expect(dollDraws).toBe(draws);
    // Boots off: armor.
    ui.onPlayerObjDescChanged({ lookKey: look(3), equipped: worn({ ...dirk, slot: WEAPON }, { ...ring, slot: RING }, { ...cloak, slot: CLOAK }) });
    expect(dollDraws).toBe(++draws);
    // The barber: no worn change.
    ui.onPlayerObjDescChanged({ lookKey: look(4), equipped: worn({ ...dirk, slot: WEAPON }, { ...ring, slot: RING }, { ...cloak, slot: CLOAK }) });
    expect(dollDraws).toBe(++draws);
    // Streamed files / a context restore (no event): always.
    ui.onPlayerObjDescChanged();
    expect(dollDraws).toBe(++draws);
    // A full panel build with the look unchanged shows the same portrait canvas again.
    const canvas = sections.get(0x100001cd)?.querySelector('canvas[data-paperdoll-portrait]');
    expect(canvas).toBeTruthy();
    ui.renderInventoryPanel();
    expect(dollDraws).toBe(draws);
    expect(sections.get(0x100001cd)?.querySelector('canvas[data-paperdoll-portrait]')).toBe(canvas);
    // An armor change while the panel is closed: the next open draws it.
    ui.toggleInventory();
    ui.onPlayerObjDescChanged({ lookKey: look(5), equipped: worn({ ...boots, slot: BOOTS }, { ...dirk, slot: WEAPON }) });
    expect(dollDraws).toBe(draws);
    ui.toggleInventory();
    expect(dollDraws).toBe(++draws);
  });
});
