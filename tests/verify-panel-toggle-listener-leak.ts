/**
 * BUG.panel-toggle-listener-leak (2026-12-21) — a closed panel leaves no DOM
 * event listeners behind.
 *
 * tools/perf-soak.ts --surfaces-only measured JS event listeners 1849 → 2859
 * from its start to its end (72 panel opens: F8 Attributes, F9 Skills, F12
 * Inventory), still there after a forced GC. Two ways a closed panel stayed
 * reachable, found by this file's GC check:
 *  - A field left pointing into it. GameUI.paperdollPortraitEl kept the last
 *    closed inventory and GameUI.mapCanvas the last closed map; one node held
 *    keeps its whole detached tree, every cell and every listener on it.
 *  - Its DAT scrollbar's binding. GameUI kept every binding in a Map keyed by
 *    the bar's column, and its sweep ended only a binding it had once seen in
 *    the document. A bar bound while its page was still out of the document
 *    and next looked at after the panel closed (the spellbook's) was never
 *    seen connected: the Map held it, and the panel, for the session, one
 *    more every open.
 *
 * Driven three ways:
 *  - DatScrollbarBindings itself: what a sweep ends, and that a column nothing
 *    else refers to is collected whatever the sweeps saw;
 *  - the real GameUI with a real LayoutRenderer over the local DAT in
 *    happy-dom: each panel opened and closed ten times, then a forced GC. The
 *    listener functions registered in those cycles must all be gone;
 *  - the same cycles counted without a GC: listeners on the window, the
 *    document and elements still in the document do not grow.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { settleTextCanvases } from '../packages/renderer/src/ui/CanvasBacking.js';
import { existsSync } from 'node:fs';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { openDat, DAT_PATHS } from './_harness/dat.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { DatScrollbarBindings } from '../packages/renderer/src/ui/DatScrollbarBindings.ts';

const PLAYER_GUID = 0x50000001;
const PACK_GUID = 0x80001111;
const hasDats = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.local);

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
/** Several full collections with turns of the event loop between (weak refs clear a turn after their target dies). */
async function collect(): Promise<void> {
  for (let i = 0; i < 4; i++) { await new Promise((r) => setTimeout(r, 20)); gc(); }
}

describe('DatScrollbarBindings — a scrollbar binding ends with its column', () => {
  const column = (connected: boolean) => ({ isConnected: connected });
  const bound = (reg: DatScrollbarBindings<{ isConnected: boolean }>, col: { isConnected: boolean }) => {
    const state = { disposed: 0 };
    const { binding, release } = reg.bind(col);
    binding.dispose = () => { state.disposed++; release(); };
    return state;
  };

  it('a sweep ends a binding whose column was in the document and has left it', () => {
    const reg = new DatScrollbarBindings<{ isConnected: boolean }>();
    const col = column(true);
    const b = bound(reg, col);
    reg.sweep();
    expect(b.disposed).toBe(0);
    expect(reg.keys()).toEqual([col]);
    col.isConnected = false;
    reg.sweep();
    expect(b.disposed).toBe(1);
    expect(reg.size).toBe(0);
    reg.sweep();
    expect(b.disposed).toBe(1);   // once
  });

  it('binding a column again ends its previous binding, and only that one', () => {
    const reg = new DatScrollbarBindings<{ isConnected: boolean }>();
    const a = column(true), other = column(true);
    const first = bound(reg, a);
    const others = bound(reg, other);
    const second = bound(reg, a);
    expect(first.disposed).toBe(1);
    expect(second.disposed).toBe(0);
    expect(others.disposed).toBe(0);
    expect(reg.size).toBe(2);
  });

  it('a column bound before it is in the document is kept, then ended once it has been in and left', () => {
    const reg = new DatScrollbarBindings<{ isConnected: boolean }>();
    const col = column(false);   // a floaty chat window: built, bound, appended later
    const b = bound(reg, col);
    reg.sweep(); reg.sweep();
    expect(b.disposed).toBe(0);
    col.isConnected = true;
    reg.sweep();
    col.isConnected = false;
    reg.sweep();
    expect(b.disposed).toBe(1);
  });

  it('a column bound detached, shown and closed between two sweeps is not held: it is collected with its panel', async () => {
    const reg = new DatScrollbarBindings<{ isConnected: boolean }>();
    const refs: Array<WeakRef<object>> = [];
    // The leak's order of events, 20 panel opens: bound while the panel is being built, the panel shown and
    // closed with no sweep in between, then the close's sweep.
    (() => {
      for (let i = 0; i < 20; i++) {
        const col = column(false);
        const listeners = [() => col, () => col];   // the bar's handlers close over its column
        const { binding, release } = reg.bind(col);
        binding.dispose = () => { listeners.length = 0; release(); };
        refs.push(new WeakRef(col));
        col.isConnected = true;    // the panel goes into the document
        col.isConnected = false;   // and is closed
        reg.sweep();
      }
    })();
    await collect();
    expect(refs.filter((r) => r.deref()).length).toBe(0);
    expect(reg.size).toBe(0);
  });
});

interface Live { target: object; type: string; listener: unknown; capture: boolean; stack: string }
type AnyFn = (this: object, ...a: unknown[]) => unknown;
type ListenerProto = { addEventListener: AnyFn; removeEventListener: AnyFn };

/** The prototype every node, the document and the window take addEventListener from (happy-dom's base EventTarget). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function eventTargetProto(win: any): ListenerProto {
  let p = win.document.createElement('div');
  let found: ListenerProto | null = null;
  while (p) { if (Object.prototype.hasOwnProperty.call(p, 'addEventListener')) found = p; p = Object.getPrototypeOf(p); }
  if (!found) throw new Error('no addEventListener on the element prototype chain');
  return found;
}

interface Tracker {
  /** Registered listeners with their targets, held strongly: only for the counts taken without a GC. */
  live: Live[];
  /** A weak ref to every listener function registered while `weakOnly` is on, with where it was registered. */
  added: Array<{ ref: WeakRef<object>; type: string; stack: string }>;
  weakOnly: boolean;
  restore(): void;
}

/** Wrap `proto`'s add/removeEventListener. */
function trackListeners(proto: ListenerProto): Tracker {
  const add = proto.addEventListener;
  const remove = proto.removeEventListener;
  const t: Tracker = { live: [], added: [], weakOnly: false, restore() { proto.addEventListener = add; proto.removeEventListener = remove; } };
  const captureOf = (o: unknown): boolean => typeof o === 'boolean' ? o : !!(o as { capture?: boolean } | undefined)?.capture;
  const find = (target: object, type: unknown, l: unknown, c: boolean): number => t.live.findIndex((e) => e.target === target && e.type === type && e.listener === l && e.capture === c);
  proto.addEventListener = function (this: object, type: unknown, listener: unknown, options?: unknown) {
    if (t.weakOnly) {
      if (typeof listener === 'function') t.added.push({ ref: new WeakRef(listener), type: String(type), stack: new Error().stack ?? '' });
      return add.call(this, type, listener, options);
    }
    const c = captureOf(options);
    if (listener && find(this, type, listener, c) < 0) t.live.push({ target: this, type: String(type), listener, capture: c, stack: new Error().stack ?? '' });
    return add.call(this, type, listener, options);
  };
  proto.removeEventListener = function (this: object, type: unknown, listener: unknown, options?: unknown) {
    const i = find(this, type, listener, captureOf(options));
    if (i >= 0) t.live.splice(i, 1);
    return remove.call(this, type, listener, options);
  };
  return t;
}

const frameOf = (stack: string): string => stack.split('\n').slice(2).find((l) => /packages\/renderer\/src/.test(l))?.trim().replace(/^.*packages\/renderer\/src\//, '').replace(/\)$/, '') ?? '?';
const grouped = (keys: string[]): string => {
  const groups = new Map<string, number>();
  for (const k of keys) groups.set(k, (groups.get(k) ?? 0) + 1);
  return [...groups].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([k, n]) => `${n} x ${k}`).join('\n');
};

describe.skipIf(!hasDats)('panel open / close on the real GameUI leaves no listeners behind', () => {
  let fx: GameUIFixture;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  let tracker: Tracker;

  /** Listeners held now: on the window, the document, or an element in the document. */
  const held = (): Live[] => tracker.live.filter((e) => e.target === fx.win || e.target === fx.win.document || (e.target as { isConnected?: boolean }).isConnected === true);

  beforeAll(async () => {
    fx = await mountGameUI();
    tracker = trackListeners(eventTargetProto(fx.win));
    const dat = await import('@ac/dat-parser');
    const portal = openDat(DAT_PATHS.portal);
    const local = openDat(DAT_PATHS.local);
    dat.setMasterPropertyTypes(dat.parseMasterProperty(portal.getReader(0x39000001)));
    dat.registerStringTable(dat.parseStringTable(local.getReader(0x23000001)));
    const { LayoutRenderer } = await import('../packages/renderer/src/ui/LayoutRenderer.js');
    const tex = { getTextureDataURL: (id: number) => `data:tex-${id.toString(16)}`, getTextureDataURLWithAlpha: (id: number) => `data:tex-${id.toString(16)}` };
    ui = fx.ui;
    ui.layoutRenderer = new LayoutRenderer(local, tex as never, null);
    ui.getTexURL = (id: number) => `tex:${id.toString(16)}`;
    ui.playerGuid = PLAYER_GUID;
    // A character with something in every panel: stats and skills, a pack with items, worn gear.
    const { PlayerState } = await import('../packages/renderer/src/player/PlayerState.js');
    const state = new PlayerState();
    state.xp.setSkillCredits(10, 4);
    ui.syncFromPlayerState(state);
    for (const did of [0x06004c5f, 0x06004c6c, 0x06004c69, 0x06004c60, 0x06004c63, 0x06004c66, 0x06004d20, 0x06001234]) ui.uiTextures.set(did, `data:image/png;base64,tex${did.toString(16)}`);
    const item = (id: number, name: string, containerId: number, itemType = 0, iconDid = 0) => ({ id, weenieClassId: id & 0xffff, name, value: 1, burden: 10, iconDid, stackSize: 1, maxStackSize: 1, stackable: false, containerId, itemType });
    ui.setSidePackGuids([PLAYER_GUID, PACK_GUID]);
    ui.setInventoryData(
      [item(0x8000aaaa, 'Dagger', PLAYER_GUID, 0, 0x06001234), item(PACK_GUID, 'Leather Pack', PLAYER_GUID, 0x200), item(0x8000bbbb, 'Apple', PACK_GUID),
        ...Array.from({ length: 40 }, (_, i) => item(0x80010000 + i, `Trinket ${i}`, PLAYER_GUID, 0, 0x06001234))],
      [{ id: 0x8000cccc, name: 'Wand', slot: 0x1000000 /* Held */, iconDid: 0x06001234, stackSize: 1 }],
      30, 15000,
    );
    ui.showGame();
  });
  afterAll(() => { tracker?.restore(); fx?.teardown(); });

  /** The retail panel keys' commands (KeyMap 0x14000000): what F8, F9, F12, F5, F10, F3 and F11 run. */
  const panels: Array<[string, () => void]> = [
    ['Attributes (F8)', () => ui.toggleCharPage('attributes')],
    ['Skills (F9)', () => ui.toggleCharPage('skills')],
    ['Inventory (F12)', () => ui.toggleInventory()],
    ['Spellbook (F5)', () => ui.toggleMagicPanel()],
    ['Map (F10)', () => ui.toggleMapPanel()],
    ['Social (F3)', () => ui.toggleSocialPanel()],
    ['Options (F11)', () => ui.toggleOptionsPanel()],
    ['Titles', () => ui.toggleCharPage('titles')],
    ['Positive effects', () => ui.togglePositiveEffectsPanel()],
    ['Negative effects', () => ui.toggleNegativeEffectsPanel()],
    ['Link status', () => ui.toggleLinkStatusPanel()],
    ['Mini game', () => ui.toggleMiniGamePanel()],
    ['Contracts', () => ui.toggleContractPanel()],
  ];
  const CYCLES = 10;

  for (const [name, toggle] of panels) {
    it(`${name}: after ${CYCLES} open / close cycles and a GC, none of the panel's listeners are left`, async () => {
      // One warm cycle: first-open work (caches, one-time bindings) is not a leak.
      toggle(); toggle();
      tracker.live.length = 0;   // the strong list would hold every target
      tracker.added.length = 0;
      tracker.weakOnly = true;
      try {
        for (let i = 0; i < CYCLES; i++) { toggle(); toggle(); }
      } finally { tracker.weakOnly = false; }
      const added = tracker.added.slice();
      tracker.added.length = 0;
      expect(added.length, 'the panel registers listeners when it opens').toBeGreaterThan(CYCLES);
      // A closed panel may be held a few seconds by one of its own timers (the contracts page's is): that is
      // not a leak, so wait such a timer out. A leaked panel never goes.
      let alive = added;
      for (let waited = 0; waited <= 8000; waited += 1000) {
        await collect();
        alive = alive.filter((a) => a.ref.deref());
        if (!alive.length) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      const perCycle = Math.ceil(added.length / CYCLES);
      expect(alive.length, `listener functions still alive after ${CYCLES} cycles of ${name} (${added.length} registered, ${perCycle} a cycle):\n${grouped(alive.map((a) => `${a.type} @ ${frameOf(a.stack)}`))}`)
        .toBe(0);
    }, 60_000);
  }

  it('the panel keys in turn (F8, F9, F12 as the soak presses them): nothing added to the window, the document or live elements', () => {
    const round = (): void => {
      ui.toggleCharPage('attributes'); ui.toggleCharPage('attributes');
      ui.toggleCharPage('skills'); ui.toggleCharPage('skills');
      ui.toggleInventory(); ui.toggleInventory();
    };
    round();
    tracker.live.length = 0;
    // Listeners registered from here are tracked with their targets; those on closed panels' elements do not count.
    for (let i = 0; i < CYCLES; i++) round();
    const left = held();
    expect(left.length, grouped(left.map((e) => {
      const t = e.target as { nodeName?: string; id?: string };
      return `${e.target === fx.win ? 'window' : e.target === fx.win.document ? 'document' : `${t.nodeName}#${t.id ?? ''}`} ${e.type} @ ${frameOf(e.stack)}`;
    }))).toBe(0);
    tracker.live.length = 0;
  });

  // AUDIT.canvas2d-other-kinds — the map picture is a kept 2D canvas, a new one per open.
  it('Map (F10): a closed map\'s canvas gives its backing back; each open map\'s canvas is whole', () => {
    const seen: HTMLCanvasElement[] = [];
    for (let i = 0; i < 5; i++) {
      ui.toggleMapPanel();
      const c = ui.mapCanvas as HTMLCanvasElement;
      expect(c.isConnected).toBe(true);
      settleTextCanvases([c]);                   // open: never released
      expect([c.width, c.height]).toEqual([257, 267]);
      seen.push(c);
      ui.toggleMapPanel();
      settleTextCanvases([c]);                   // what the document observer does when the panel leaves
      expect([c.width, c.height]).toEqual([0, 0]);
    }
    expect(new Set(seen).size).toBe(5);
    expect(ui.mapCanvas).toBeNull();
  });

  it('scrollbar bindings do not pile up: after every panel has been opened and closed again and again, no more are left than after once', async () => {
    // The tracker's strong list would itself hold every bar: stop tracking for this one.
    tracker.restore();
    tracker.live.length = 0;
    const round = async (): Promise<number> => {
      for (const [, toggle] of panels) { toggle(); toggle(); }
      await collect();
      ui.sweepDatScrollbarBindings();
      return ui.datScrollbarBindings.size;
    };
    const once = await round();
    for (let i = 0; i < 4; i++) await round();
    expect(await round()).toBeLessThanOrEqual(once);
  }, 60_000);
});
