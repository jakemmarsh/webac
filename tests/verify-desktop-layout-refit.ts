/**
 * BUG.desktop-layout-overlaps-in-small-window: a window layout made in the
 * desktop client on a big screen, drawn in a smaller browser window, must not
 * pile its windows on each other; and nothing changes where it fits.
 *
 * Retail draws each window from raw stored pixels, clamped alone
 * (gmFloatyPanelUI::UpdateFromPlayerModule @ 004d1d20 → MoveTo @ 004d20b0);
 * its display modes made that enough. Ours refits the whole layout.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseMasterProperty, setMasterPropertyTypes } from '@ac/dat-parser';
import { parseGameplayOptions, serializeGameplayOptions, BinaryReader } from '@ac/network';
import type { ChatWindowOptions } from '@ac/network';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { openDat } from './_harness/dat.js';
import {
  floatyLayoutEdit, floatyLayoutView, floatySourceScreen, floatyWindowRect, FLOATY_WINDOW_IDS,
} from '../packages/renderer/src/ui/FloatyWindowPlacement.js';
import type { FloatyWindowState } from '../packages/renderer/src/ui/FloatyWindowModel.js';
import { MAIN_CHAT_WINDOW } from '../packages/renderer/src/ui/FloatyChatModel.js';
import { parseScreenLayout } from '../packages/renderer/src/ui/ScreenLayout.js';

type Rect = { x: number; y: number; w: number; h: number };
type Layout = Map<number, FloatyWindowState>;
const r = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h });

const CHAT1 = 2, CHAT2 = 3, DOCK = 6, EXAMINE = 7, MAIN = 8, PANELS = 9, TOOLBAR = 10, VITALS = 11, INDICATORS = 12, POWER = 13, RADAR = 14, COMBAT = 15;

/** The layout of the live repro, made at 1920x1080. */
const desktop = (): Layout => new Map([
  [PANELS, r(1610, 140, 310, 840)], [RADAR, r(1800, 0, 120, 140)], [TOOLBAR, r(1610, 980, 310, 100)],
  [COMBAT, r(655, 960, 610, 120)], [CHAT1, r(0, 560, 500, 220)], [MAIN, r(0, 780, 500, 300)],
  [EXAMINE, r(1210, 140, 400, 500)], [DOCK, r(560, 640, 800, 300)], [VITALS, r(880, 0, 160, 58)],
  [INDICATORS, r(0, 0, 150, 30)], [POWER, r(555, 900, 810, 25)],
]);

const covers = (p: Rect, q: Rect): boolean => p.x < q.x + q.w && q.x < p.x + p.w && p.y < q.y + q.h && q.y < p.y + p.h;
const overlaps = (rects: ReadonlyMap<number, Rect>): string[] => {
  const e = [...rects];
  return e.flatMap(([i, p], k) => e.slice(k + 1).filter(([, q]) => covers(p, q)).map(([j]) => `${i}/${j}`));
};
const view = (l: Layout, w: number, h: number) => floatyLayoutView(l, w, h, floatySourceScreen(l));
const plain = (l: Layout, w: number, h: number) => new Map([...l].map(([id, g]) => [id, floatyWindowRect(id, g, w, h)!]));
const onScreen = (rects: ReadonlyMap<number, Rect>, w: number, h: number): void => {
  for (const [id, q] of rects) expect(q.x >= 0 && q.y >= 0 && q.x + q.w <= w && q.y + q.h <= h, `window ${id} ${JSON.stringify(q)}`).toBe(true);
};

describe('a 1920x1080 layout in a smaller browser window', () => {
  it('the problem: each window clamped alone piles up', () => {
    expect(overlaps(plain(desktop(), 1920, 1080))).toEqual([]);
    expect(overlaps(plain(desktop(), 1300, 700)).length).toBeGreaterThan(5);
  });

  it.each([[1300, 700], [1300, 600], [1024, 768], [1280, 720], [1600, 900], [1920, 950]])('%i x %i: nothing covers anything, nothing is off screen', (w, h) => {
    const v = view(desktop(), w, h);
    expect(v.refitted).toBe(true);
    expect(overlaps(v.rects)).toEqual([]);
    onScreen(v.rects, w, h);
  });

  it('1300x700: what stood in the corners still does, and only what must shrink does', () => {
    const at = view(desktop(), 1300, 700).rects;
    expect(at.get(RADAR)).toMatchObject({ x: 1180, y: 0 });
    expect(at.get(TOOLBAR)).toMatchObject(r(990, 600, 310, 100));
    expect(at.get(PANELS)).toMatchObject({ x: 990, w: 310 });
    expect(at.get(INDICATORS)).toMatchObject({ x: 0, y: 0 });
    // The left column has room for both chats' full height.
    expect(at.get(MAIN)).toMatchObject({ x: 0, y: 400, h: 300 });
    expect(at.get(CHAT1)).toMatchObject({ x: 0, h: 220 });
  });

  it('the combat window keeps its authored 90 px where it can: a shorter one cuts off the spell name (seen live at 84)', () => {
    for (const [w, h] of [[1300, 700], [1600, 900]] as const) expect(view(desktop(), w, h).rects.get(COMBAT)!.h).toBe(90);
    // 1300x600 has no room for that and everything else: it shrinks rather than cover a window.
    expect(view(desktop(), 1300, 600).rects.get(COMBAT)!.h).toBeLessThan(90);
  });

  it('sizes stay inside the window roots\' limits at every size', () => {
    for (const [w, h] of [[1300, 700], [1024, 768], [800, 600]]) {
      for (const [id, q] of view(desktop(), w, h).rects) {
        const { w: sw, h: sh } = floatyWindowRect(id, { x: 0, y: 0, w: q.w, h: q.h }, 9999, 9999)!;
        expect([id, q.w, q.h]).toEqual([id, sw, sh]);
      }
    }
  });

  it('800x600, too small for the smallest sizes: windows may overlap, never leave the screen', () => {
    const v = view(desktop(), 800, 600);
    onScreen(v.rects, 800, 600);
    expect(overlaps(v.rects).length).toBeLessThan(overlaps(plain(desktop(), 800, 600)).length / 3);
  });

  it('a refitted layout is itself a layout that fits: placing it again changes nothing', () => {
    for (const [w, h] of [[1300, 700], [1300, 600], [1024, 768]]) {
      const once = view(desktop(), w, h).rects;
      const again = view(new Map([...once].map(([id, q]) => [id, r(q.x, q.y, q.w, q.h)])), w, h);
      expect(again.refitted).toBe(false);
      expect(again.rects).toEqual(once);
    }
  });
});

describe('a layout that fits is drawn as before', () => {
  const same = (l: Layout, w: number, h: number): void => {
    const v = view(l, w, h);
    expect(v.refitted).toBe(false);
    expect(v.rects).toEqual(plain(l, w, h));
  };
  it('on the screen it was made on, and any bigger one', () => {
    for (const [w, h] of [[1920, 1080], [2560, 1440], [3440, 1440]]) same(desktop(), w, h);
  });
  it('a fresh character, down to the 800x600 minimum', () => {
    const fresh: Layout = new Map(FLOATY_WINDOW_IDS.map((id) => [id, {}]));
    for (const [w, h] of [[800, 600], [1024, 768], [1300, 700], [1920, 1080]]) same(fresh, w, h);
  });
  it('a HUD scaled below 800x600 has a fractional size: a window flush right there still fits', () => {
    const w = 1066.6667, h = 600.0001;
    const flush = floatyWindowRect(RADAR, {}, w, h)!;
    same(new Map([[RADAR, { x: flush.x, y: 0 }]]), w, h);
    same(new Map([[RADAR, { x: 947, y: 460 }]]), w, h);
  });
  it('windows with no position keep their authored spots beside placed ones that fit', () => {
    same(new Map<number, FloatyWindowState>([[MAIN, { x: 0, y: 400, w: 500, h: 200 }], [TOOLBAR, {}], [COMBAT, {}], [POWER, {}], [VITALS, {}]]), 1300, 700);
  });
});

describe('when the refit must not fire, or must leave things be', () => {
  it('one window far out (moved on a much bigger screen): it alone is clamped', () => {
    const l: Layout = new Map([[MAIN, r(0, 400, 500, 200)], [CHAT1, r(0, 100, 300, 200)], [RADAR, r(4900, 0, 120, 140)]]);
    const v = view(l, 1300, 700);
    expect(v.refitted).toBe(false);
    expect(v.rects).toEqual(plain(l, 1300, 700));
    expect(v.rects.get(RADAR)).toMatchObject({ x: 1180, y: 0 });
  });
  it('one window hanging off the right edge the others end on: that edge is the screen', () => {
    const l = desktop();
    l.set(CHAT2, r(1700, 300, 600, 200));
    expect(floatySourceScreen(l).w).toBe(1920);
  });
  it('a window the player put over another stays over it', () => {
    const l = desktop();
    l.set(CHAT2, r(1560, 400, 300, 200)); // over the panels window
    const at = view(l, 1300, 700).rects;
    expect(covers(at.get(CHAT2)!, at.get(PANELS)!)).toBe(true);
    expect(overlaps(at).filter((p) => !p.split('/').includes(String(CHAT2)))).toEqual([]);
  });
  it('borders overlapping by a few pixels do not count as one over the other', () => {
    const l = desktop();
    l.set(TOOLBAR, r(1610, 975, 310, 100));
    const at = view(l, 1300, 700).rects;
    const p = at.get(PANELS)!, t = at.get(TOOLBAR)!;
    expect(p.y + p.h - t.y).toBeLessThanOrEqual(5);
  });
  it('an ultrawide layout: the wide middle closes up, no window is squeezed', () => {
    const l: Layout = new Map([[MAIN, r(0, 1140, 500, 300)], [PANELS, r(3130, 140, 310, 500)], [TOOLBAR, r(3130, 1340, 310, 100)], [RADAR, r(3320, 0, 120, 140)], [VITALS, r(1640, 0, 160, 58)]]);
    const at = view(l, 1600, 900).rects;
    expect(overlaps(at)).toEqual([]);
    expect(at.get(MAIN)).toMatchObject({ x: 0, y: 600, w: 500, h: 300 });
    expect(at.get(PANELS)).toMatchObject({ x: 1290, h: 500 });
    expect(at.get(VITALS)).toMatchObject({ x: 720, y: 0 });
  });
  it('the toolbar keeps its second shortcut row; the panels window above gives way', () => {
    const l = desktop();
    l.set(TOOLBAR, r(1610, 948, 310, 132));
    l.set(PANELS, r(1610, 140, 310, 808));
    const at = view(l, 1300, 700).rects;
    expect(at.get(TOOLBAR)).toMatchObject({ y: 568, h: 132 });
    expect(overlaps(at)).toEqual([]);
  });
  it('negative stored positions are drawn at the edge', () => {
    const l = desktop();
    l.set(INDICATORS, { x: -40, y: -12 });
    onScreen(view(l, 1300, 700).rects, 1300, 700);
  });
  it('the toolbar height cap of a one-row era holds in a refit', () => {
    const l = desktop();
    l.set(TOOLBAR, r(1610, 948, 310, 132));
    expect(floatyLayoutView(l, 1300, 700, floatySourceScreen(l, 100), 100).rects.get(TOOLBAR)!.h).toBe(100);
    expect(floatyLayoutView(l, 1300, 700, floatySourceScreen(l, 132), 132).rects.get(TOOLBAR)!.h).toBe(132);
  });
});

describe('dragging in a refitted view', () => {
  const drop = (l: Layout, id: number, to: Partial<Rect>, w = 1300, h = 700) => {
    const v = view(l, w, h);
    const before = new Map(v.rects);
    const start = v.rects.get(id)!;
    const end = { ...r(start.x, start.y, start.w, start.h), ...to };
    const edit = floatyLayoutEdit(v, id, l.get(id)!, start, end);
    const after: Layout = new Map(l);
    if (edit) after.set(id, { ...l.get(id), ...edit });
    return { v, before, end, edit, after };
  };

  /** Few windows, much room: the same 1920x1080 screen. */
  const open = (): Layout => new Map([[RADAR, r(1800, 0, 120, 140)], [TOOLBAR, r(1610, 980, 310, 100)], [MAIN, r(0, 780, 500, 300)], [COMBAT, r(655, 990, 610, 90)]]);

  it('a press that moves nothing writes nothing', () => expect(drop(desktop(), MAIN, {}).edit).toBeNull());

  it('the window stays where it was dropped, the others where they were', () => {
    const { v, before, end } = drop(desktop(), RADAR, { x: 700, y: 480 });
    expect(v.rects.get(RADAR)).toEqual({ ...end, placed: true });
    for (const [id, q] of before) if (id !== RADAR) expect(v.rects.get(id)).toEqual(q);
  });

  it('only the changed members are written, as the same spot on the desktop', () => {
    // Down only: x keeps its stored value; 60 of the 560 free px here = 101 of 940 there.
    expect(drop(desktop(), RADAR, { y: 60 }).edit).toMatchObject({ x: 1800 });
    expect(drop(open(), RADAR, { y: 60 }).edit).toEqual({ x: 1800, y: 101 });
    // To the bottom right corner: the corner there.
    const l = open();
    l.delete(TOOLBAR);
    l.set(CHAT1, r(1620, 300, 300, 200));
    expect(drop(l, RADAR, { x: 1180, y: 560 }).edit).toEqual({ x: 1800, y: 940 });
  });

  it('a resize scales the stored size and writes no position', () => {
    const l = desktop();
    const now = view(l, 1300, 700).rects.get(PANELS)!;
    const { edit } = drop(l, PANELS, { h: now.h - 46 });
    expect(edit!.x).toBeUndefined();
    expect(edit!.w).toBe(310);
    expect(edit!.h! / 840).toBeCloseTo((now.h - 46) / now.h, 2);
    // A window drawn at its full size: the new size itself.
    expect(drop(l, CHAT1, { h: 180 }).edit).toMatchObject({ h: 180, w: 500 });
  });

  it('dropped clear of the others here, it is clear of them on the desktop too', () => {
    for (const [x, y] of [[700, 480], [430, 100], [200, 40], [600, 0], [860, 5]]) {
      const { after, v, end } = drop(desktop(), RADAR, { x, y });
      for (const [id, q] of plain(after, 1920, 1080)) {
        if (id !== RADAR && !covers(v.rects.get(id)!, end)) expect(covers(q, plain(after, 1920, 1080).get(RADAR)!), `${x},${y} window ${id}`).toBe(false);
      }
    }
  });

  it('a new page draws an unhindered drop at the same place', () => {
    for (const [x, y] of [[700, 200], [333, 111], [1180, 300], [0, 0]]) {
      const { after, end } = drop(open(), RADAR, { x, y });
      const { placed: _, ...q } = view(after, 1300, 700).rects.get(RADAR)!;
      expect(q).toEqual(end);
    }
  });

  it('in a view that fits, an edit is geometryEdit as before', () => {
    expect(drop(desktop(), RADAR, { x: 1700 }, 1920, 1080).edit).toEqual({ x: 1700, y: 0 });
  });
});

it('300 random layouts: nothing off screen, and refits cover far less than clamping did', () => {
  let seed = 7;
  const rnd = (): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const int = (a: number, b: number): number => Math.floor(a + rnd() * (b - a + 1));
  let clamped = 0, refit = 0;
  for (let t = 0; t < 300; t++) {
    const [SW, SH] = [[1920, 1080], [2560, 1440], [3440, 1440], [1680, 1050]][t % 4];
    const l: Layout = new Map();
    for (const id of [CHAT1, CHAT2, MAIN, EXAMINE, DOCK, PANELS, TOOLBAR, VITALS, INDICATORS, POWER, RADAR, COMBAT]) {
      if (rnd() < 0.35) continue;
      for (let k = 0; k < 30; k++) {
        const { w, h } = floatyWindowRect(id, { x: 0, y: 0, w: int(200, 650), h: int(60, 450) }, 9999, 9999)!;
        const c = r(rnd() < 0.3 ? 0 : rnd() < 0.4 ? SW - w : int(0, SW - w), rnd() < 0.3 ? 0 : rnd() < 0.4 ? SH - h : int(0, SH - h), w, h);
        if ([...l.values()].some((q) => covers(q as Rect, c))) continue;
        l.set(id, c);
        break;
      }
    }
    for (const [w, h] of [[1300, 700], [1024, 768]]) {
      const v = view(l, w, h);
      onScreen(v.rects, w, h);
      if (overlaps(plain(l, w, h)).length) clamped++;
      if (overlaps(v.rects).length) refit++;
    }
  }
  expect(clamped).toBeGreaterThan(300);
  expect(refit).toBeLessThan(clamped / 10);
});

// ─── The real GameUI ────────────────────────────────────────────────────

const PORTAL_DAT = resolve(__dirname, '..', 'dat/client_portal.dat');
const LANG_DAT = resolve(__dirname, '..', 'dat/client_local_English.dat');
const domWindow = await loadDomWindow({ innerWidth: 1300, innerHeight: 700 });
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'requestAnimationFrame'] as const;

describe.skipIf(!existsSync(PORTAL_DAT) || !existsSync(LANG_DAT))('the HUD', () => {
  const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  let sent: Uint8Array[] = [];
  let player = 0;

  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    const portalDb = openDat(PORTAL_DAT);
    const langDb = openDat(LANG_DAT);
    setMasterPropertyTypes(parseMasterProperty(portalDb.getReader(0x39000001)));
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const { UITextureLoader } = await import('../packages/renderer/src/ui/UITextureLoader.js');
    const { LayoutRenderer } = await import('../packages/renderer/src/ui/LayoutRenderer.js');
    const { GameUI } = await import('../packages/renderer/src/ui/GameUI.js');
    const layoutRenderer = new LayoutRenderer(langDb, new UITextureLoader(new TextureManager(portalDb)));
    layoutRenderer.getTextureDataURLWithAlpha = () => null;
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    ui = new GameUI(container, { onSaveChatWindowOptions: (d) => { sent.push(serializeGameplayOptions(d)); } },
      portalDb, undefined, undefined, undefined, null, layoutRenderer);
    ui.setWorldName('TestWorld');
  });
  afterAll(() => restoreDomGlobals(DOM_GLOBALS, saved));
  beforeEach(() => { screen(1300, 700); domWindow.localStorage.clear(); sent = []; });

  const screen = (w: number, h: number): void => { domWindow.happyDOM.setWindowSize({ width: w, height: h }); };
  const resizeTo = (w: number, h: number): void => { screen(w, h); ui.layoutFloatyWindows(); };
  const login = (l: Layout | null, open: number[] = [CHAT1]): void => {
    ui.setChatHistoryScope('acct', `Refit${++player}`);
    ui.showGame();
    const chatWindows = l && new Map<number, ChatWindowOptions>([...l].map(([id, g]) => [id, { ...g, ...(open.includes(id) ? { visible: true } : {}) }]));
    ui.setServerChatWindowOptions(chatWindows && parseGameplayOptions(new BinaryReader(serializeGameplayOptions({ chatWindows }), 0)));
  };
  const save = () => { ui.markChatOptionsDirty(); ui.flushChatOptionsSave(); return parseGameplayOptions(new BinaryReader(sent.at(-1)!, 0))!.chatWindows; };
  const rect = (el: HTMLElement): Rect => {
    const [x, y, w, h] = [el.style.left, el.style.top, el.style.width, el.style.height].map((v) => parseInt(v, 10));
    return { x, y, w, h };
  };
  const chat = (i: number): HTMLElement => ui.floatyChatInstances.find((c: { def: { index: number } }) => c.def.index === i).panelEl;
  const drawn = (): Map<number, Rect> => {
    const toolbar = ui.hudContainer.querySelector('#hud-toolbar-window') as HTMLElement;
    const m = new Map<number, Rect>([[RADAR, rect(ui.radarContainer)], [TOOLBAR, rect(toolbar)], [MAIN, rect(ui.chatContainer)],
      [CHAT1, rect(chat(1))], [VITALS, rect(ui.vitalsContainer)], [INDICATORS, rect(ui.indicatorsContainer)]]);
    if (ui.powerBarContainer) m.set(POWER, rect(ui.powerBarContainer));
    if (ui.inventoryVisible) m.set(PANELS, rect(ui.panelsWindowFrameHandle.root.closest('[data-panels-window-frame]').parentElement));
    const dock = ui.hudContainer.querySelector('[data-dock-panel]') as HTMLElement | null;
    if (dock) m.set(DOCK, rect(dock));
    return m;
  };
  const dragRadar = (dx: number, dy: number): void => {
    const at = (type: string, x: number, y: number) => new domWindow.MouseEvent(type, { clientX: x, clientY: y, bubbles: true });
    ui.radarDragButton.dispatchEvent(at('mousedown', 500, 400));
    (domWindow.document as unknown as Document).dispatchEvent(at('mousemove', 500 + dx, 400 + dy) as never);
    (domWindow.document as unknown as Document).dispatchEvent(at('mouseup', 500 + dx, 400 + dy) as never);
  };

  it('draws every open window clear of the others at login, through live resizes, and back to its own place', () => {
    login(desktop());
    ui.showPowerBar('jump');
    if (!ui.inventoryVisible) ui.toggleInventory();
    ui.showSalvagePanel(0x80006666);
    expect([...drawn().keys()]).toEqual(expect.arrayContaining([PANELS, DOCK, POWER]));
    for (const [w, h] of [[1300, 700], [1024, 768], [1300, 600], [1600, 900]]) {
      resizeTo(w, h);
      expect(overlaps(drawn()), `${w}x${h}`).toEqual([]);
      onScreen(drawn(), w, h);
    }
    resizeTo(1920, 1080);
    const full = plain(desktop(), 1920, 1080);
    for (const [id, q] of drawn()) expect(full.get(id), `window ${id}`).toMatchObject(q);
    ui.toggleInventory();
    ui.flushChatOptionsSave();
    expect(sent, 'looking changes nothing').toHaveLength(0);
  });

  it('a drag stays put, moves nothing else, and saves the desktop equivalent of that window alone', () => {
    login(desktop());
    const before = drawn();
    dragRadar(-400, 200);
    ui.layoutFloatyWindows();
    expect(drawn()).toEqual(new Map(before).set(RADAR, r(780, 200, 120, 140)));
    const after = save();
    for (const [id, g] of desktop()) if (id !== RADAR) expect(after.get(id)).toMatchObject(g);
    expect(after.get(RADAR)).not.toMatchObject({ x: 780 });
    resizeTo(1920, 1080);
    expect(rect(ui.radarContainer)).toMatchObject({ x: after.get(RADAR)!.x, y: after.get(RADAR)!.y });
  });

  it('a reload in the same browser window finds everything where it was left; a layout changed on the desktop is refitted', () => {
    login(desktop());
    dragRadar(-500, 260);
    const left = drawn();
    const again = new Map<number, FloatyWindowState>([...save()].map(([id, { x, y, w, h }]) => [id, { x, y, w, h }]));
    const reload = (l: Layout): void => { player--; ui.floatyLayout = null; login(l); };
    reload(again);
    expect(drawn()).toEqual(left);
    resizeTo(1024, 768);
    expect(drawn()).not.toEqual(left);
    expect(overlaps(drawn())).toEqual([]);
    resizeTo(1300, 700);
    expect(drawn()).toEqual(left);
    domWindow.localStorage.removeItem(`ac_floaty_windows_v1:${ui.floatyChatScope}`);
    reload(desktop());
    expect(drawn().get(RADAR)).toMatchObject({ x: 1180, y: 0 });
  });

  it('dragging the outermost window inwards does not rescale the rest', () => {
    login(new Map([[RADAR, r(1800, 0, 120, 140)], [MAIN, r(0, 780, 500, 300)], [CHAT1, r(700, 500, 300, 200)]]));
    const before = drawn();
    dragRadar(-600, 100);
    ui.layoutFloatyWindows();
    expect(drawn().get(MAIN)).toEqual(before.get(MAIN));
    expect(drawn().get(CHAT1)).toEqual(before.get(CHAT1));
  });

  it('opening a chat window makes room for it', () => {
    const l = desktop();
    l.set(CHAT2, r(0, 330, 500, 230));
    login(l);
    ui.toggleFloatyChatWindow(2, true);
    const at = drawn().set(CHAT2, rect(chat(2)));
    expect(overlaps(at)).toEqual([]);
    ui.toggleFloatyChatWindow(2, false);
  });

  it('switching to side-by-side vitals refits around them', () => {
    const l = desktop();
    l.set(17, r(560, 0, 800, 26));
    login(l);
    ui.optionsSettings.sideBySideVitals = true;
    ui.refreshVitalsCluster();
    try {
      expect(rect(ui.vitalsContainer).h).toBe(26);
      expect(overlaps(drawn())).toEqual([]);
    } finally { ui.optionsSettings.sideBySideVitals = false; ui.refreshVitalsCluster(); }
  });

  it('a chat maximized while the browser is resized comes back to its refitted place, and stores nothing', () => {
    login(desktop());
    const box = ui.chatHandle.elements.get(MAIN_CHAT_WINDOW.maximizeButtonId) as HTMLElement;
    box.click();
    resizeTo(1024, 768);
    onScreen(new Map([[MAIN, rect(ui.chatContainer)]]), 1024, 768);
    expect(ui.isMainChatMaximized()).toBe(true);
    box.click();
    const { placed: _, ...at } = ui.floatyWindowRectNow(MAIN);
    expect(rect(ui.chatContainer)).toEqual(at);
    expect(save().get(MAIN)).toEqual(desktop().get(MAIN));
  });

  it('an automation window stays in reach: opened from a spot saved on a bigger screen, and when the browser shrinks', () => {
    login(null);
    const spot = { x: 1700, y: 900 };
    domWindow.localStorage.setItem('acjs.desktopDialog', JSON.stringify(spot));
    ui.openDesktopDialog('Test', 300, 200, () => {});
    const win = ui.hudContainer.querySelector('[data-desktop]') as HTMLElement;
    try {
      expect(rect(win)).toMatchObject({ x: 1240, y: 670 });
      resizeTo(1000, 640);
      expect(rect(win)).toMatchObject({ x: 940, y: 610 });
      expect(JSON.parse(domWindow.localStorage.getItem('acjs.desktopDialog')!)).toEqual(spot);
    } finally { ui.closeVTankDialog(); }
  });

  it('@saveui in a refitted view writes the stored layout, unplaced windows where the desktop has them', () => {
    const l = desktop();
    l.delete(TOOLBAR);
    login(l);
    ui.saveScreenLayout('work');
    const file = parseScreenLayout(domWindow.localStorage.getItem('ac_ui_layout_v1:work')!);
    expect(file.get('PANS')).toEqual(l.get(PANELS));
    expect(file.get('RADA')).toEqual(l.get(RADAR));
    expect(file.get('TBAR')).toEqual(r(1610, floatySourceScreen(l).h - 100, 310, 100));
    const before = drawn();
    dragRadar(-300, 100);
    ui.loadScreenLayout('work');
    for (const id of [RADAR, MAIN, CHAT1]) expect(drawn().get(id)).toEqual(before.get(id));
  });
});
