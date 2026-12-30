/**
 * BUG.ui-layout-save-and-clobber: a player who uses webAC away and the
 * retail client at home has ONE PlayerModule. A webAC session must hand every
 * window back exactly as it was stored unless the player changed it here, and
 * /saveui + /loadui must keep window geometry.
 *
 * Decomp (end-of-retail client): PlayerModule::SetChatWindowOption @ 005d5570
 * writes one option of one window; gmFloatyMainChatUI::MoveTo @ 004d2d10 /
 * ResizeTo @ 004d2c00 write nothing while m_Maximized; gmGamePlayUI::
 * SaveScreenLayout @ 004ead50, LoadScreenLayout @ 004ea8f0,
 * CreateScreenLayoutPath @ 004ea690, RecvNotice_PlayerDescReceived @ 004eb660
 * ("#auto" at login), ListenToGlobalMessage @ 004eb5a0 ("#auto" on a display
 * mode change, message 0xe from Device::ChangePresentation @ 0043a2d0).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseMasterProperty, setMasterPropertyTypes } from '@ac/dat-parser';
import { parseGameplayOptions, serializeGameplayOptions, BinaryReader } from '@ac/network';
import type { ChatWindowOptions, GameplayOptionsData } from '@ac/network';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { openDat } from './_harness/dat.js';
import { floatyWindowRect, geometryEdit } from '../packages/renderer/src/ui/FloatyWindowPlacement.js';
import { formatScreenLayout, LAYOUT_TAGS, parseScreenLayout, screenLayoutKey } from '../packages/renderer/src/ui/ScreenLayout.js';
import { chatFilterOption, FLOATY_CHAT_WINDOWS, FLOATY_TITLE_BAR_ID, MAIN_CHAT_WINDOW } from '../packages/renderer/src/ui/FloatyChatModel.js';

const REPO = resolve(__dirname, '..');
const PORTAL_DAT = resolve(REPO, 'dat/client_portal.dat');
const LANG_DAT = resolve(REPO, 'dat/client_local_English.dat');
const hasDats = existsSync(PORTAL_DAT) && existsSync(LANG_DAT);
const DRAWN_IDS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 17];

// ─── Pure rules (run everywhere) ────────────────────────────────────────

describe('window placement is display only', () => {
  it('every window stored for 2560x1440 is drawn wholly inside a 1280x700 browser window', () => {
    for (const id of DRAWN_IDS) {
      const r = floatyWindowRect(id, { x: 2400, y: 1380, w: 1900, h: 1300 }, 1280, 700)!;
      expect(r.x, `window ${id}`).toBeGreaterThanOrEqual(0);
      expect(r.y, `window ${id}`).toBeGreaterThanOrEqual(0);
      expect(r.x + r.w, `window ${id}`).toBeLessThanOrEqual(1280);
      expect(r.y + r.h, `window ${id}`).toBeLessThanOrEqual(700);
    }
  });

  it('on a screen it fits, a stored rect is drawn as stored (nothing shrunk or moved)', () => {
    for (const id of [2, 3, 4, 5, 8, 7]) {
      expect(floatyWindowRect(id, { x: 1500, y: 700, w: 900, h: 600 }, 2560, 1440), `window ${id}`)
        .toEqual({ x: 1500, y: 700, w: 900, h: 600, placed: true });
    }
  });

  it('nothing stored: the authored spots', () => {
    const at = (id: number) => { const { x, y, w, h } = floatyWindowRect(id, {}, 1280, 700)!; return [x, y, w, h]; };
    expect(at(8)).toEqual([0, 600, 410, 100]);
    expect(at(10)).toEqual([970, 600, 310, 100]);
    expect(at(14)).toEqual([1160, 0, 120, 140]);
    expect(at(11)).toEqual([560, 0, 160, 58]);
    expect(at(13)).toEqual([95, 400, 1090, 25]);
    expect(at(6)).toEqual([335, 500, 610, 120]);
  });

  it('a one-row era caps the toolbar height; the others keep the DAT 132', () => {
    expect(floatyWindowRect(10, { h: 132 }, 1280, 700, 100)!.h).toBe(100);
    expect(floatyWindowRect(10, { h: 132 }, 1280, 700, 132)!.h).toBe(132);
  });
});

describe('geometryEdit: only what the player changed', () => {
  const start = { x: 970, y: 596, w: 250, h: 104 };
  const stored = { x: 1800, y: 1000, w: 250, h: 104 };
  it('a press that never moved writes nothing', () => expect(geometryEdit(stored, start, start)).toBeNull());
  it('dragged up: y changes, the off-screen stored x stays', () => {
    expect(geometryEdit(stored, start, { ...start, y: 300 })).toEqual({ x: 1800, y: 300 });
  });
  it('resized: w / h only', () => {
    expect(geometryEdit(stored, start, { ...start, w: 300 })).toEqual({ w: 300, h: 104 });
  });
  it('nothing stored: a pair is written whole, and a resize pins the authored position', () => {
    expect(geometryEdit({}, start, { ...start, x: 10 })).toEqual({ x: 10, y: 596 });
    expect(geometryEdit({}, start, { ...start, h: 200 })).toEqual({ x: 970, y: 596, w: 250, h: 200 });
  });
});

describe('the @saveui file', () => {
  it("is retail's text: 16 tags in order, one line each", () => {
    const rects = new Map(LAYOUT_TAGS.map(({ tag }, i) => [tag, { x: i, y: 0 - i, w: 100 + i, h: 50 }]));
    const text = formatScreenLayout(rects);
    expect(text.split('\n').slice(0, 2)).toEqual(['<SBOX> X:0 Y: 0 W: 100 H: 50', '<CHAT> X:1 Y: -1 W: 101 H: 50']);
    expect(text.trim().split('\n').map((l) => l.slice(1, 5)))
      .toEqual(['SBOX', 'CHAT', 'FCH1', 'FCH2', 'FCH3', 'FCH4', 'EXAM', 'VITS', 'SVIT', 'ENVP', 'PANS', 'TBAR', 'INDI', 'PBAR', 'COMB', 'RADA']);
    expect(parseScreenLayout(text)).toEqual(rects);
  });
  it('skips what it does not know', () => {
    expect(parseScreenLayout('{"inventoryVisible":true}').size).toBe(0);
    expect([...parseScreenLayout('<NOPE> X:1 Y: 2 W: 3 H: 4\n<CHAT> X:1 Y: 2\n<RADA> X:5 Y: 6 W: 120 H: 140\n').keys()]).toEqual(['RADA']);
  });
  it('names files as CreateScreenLayoutPath does, never under the old open-panels keys', () => {
    const who = { world: 'Coldeve', character: 'Alpha' }, screen = { width: 1920, height: 1080 };
    expect(screenLayoutKey('', who, screen)).toBe('ac_ui_layout_v1:ui-default');
    expect(screenLayoutKey('UI-Default', who, screen)).toBe(screenLayoutKey('', who, screen));
    expect(screenLayoutKey('Work', who, screen)).toBe(screenLayoutKey('work', { world: 'x', character: 'y' }, screen));
    expect(screenLayoutKey('#auto', who, screen)).toBe('ac_ui_layout_v1:ui-coldeve-alpha-1920-1080');
  });
});

it('chatFilterOption: which window and bits a Chat Options checkbox controls', () => {
  expect(chatFilterOption('chatMainWindowCombat')).toMatchObject({ windowId: 8, window: 'main' });
  expect(chatFilterOption('chatWindow3Gameplay')).toMatchObject({ windowId: 4, window: 3 });
  expect(chatFilterOption('chatInactiveOpacity')).toBeNull();
  expect(chatFilterOption('showTooltips')).toBeNull();
});

// ─── The real GameUI ────────────────────────────────────────────────────

const domWindow = await loadDomWindow({ innerWidth: 1280, innerHeight: 700 });
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'requestAnimationFrame'] as const;

/** A desktop layout at 2560x1440, as the retail client stores it. */
function desktopModule(): GameplayOptionsData {
  const titleRaw = new Uint8Array([0, 0x25, 0xAF, 0x97, 0x09, 1, 0, 0, 0x23, 1, 0, 0, 0, 0, 0]);
  const windows = new Map<number, ChatWindowOptions>([
    [1, { x: 0, y: 0, w: 2560, h: 1440 }],
    [2, { x: 2300, y: 1300, w: 900, h: 800, visible: true, filter: 0x1234567890n, title: 'Tells' }],
    [3, { x: -40, y: -12, w: 1000, h: 900, visible: true, titleRaw }],
    [4, { x: 1900, y: 1100 }],
    [5, { visible: false, filter: 0x78000001n }],
    [6, { x: 1700, y: 1290, w: 1000, h: 120 }],
    [7, { x: 2100, y: 1000, w: 700, h: 1200 }],
    [8, { x: 0, y: 1100, w: 1500, h: 1300, filter: 0xfbffff7fn }],
    [9, { x: 2250, y: 300, w: 310, h: 640 }],
    [10, { x: 2250, y: 1308, w: 310, h: 132 }],
    [11, { x: 1200, y: 1380, w: 600, h: 58 }],
    [12, { x: 2410, y: 1410 }],
    [13, { x: 1700, y: 1200, w: 800, h: 25 }],
    [14, { x: 2440, y: 700 }],
    [15, { x: 1900, y: 1200, w: 2400, h: 90 }],
    [16, { x: 2000, y: 1000, w: 300, h: 600 }],
    [17, { x: 1800, y: 1400, w: 2600, h: 26 }],
  ]);
  return { defaultOpacity: 0.333, activeOpacity: 0.777, chatWindows: windows };
}

describe.skipIf(!hasDats)('a webAC session and the shared PlayerModule', () => {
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

  const screen = (w: number, h: number) => { domWindow.happyDOM.setWindowSize({ width: w, height: h }); };
  /** A fresh login: PlayerDescription's blob parsed from bytes, as the server echoes it. */
  const login = (blob: Uint8Array | null, name?: string): void => {
    ui.setChatHistoryScope('acct', name ?? `Char${++player}`);
    ui.showGame();
    ui.setServerChatWindowOptions(blob ? parseGameplayOptions(new BinaryReader(blob, 0)) : null);
  };
  /** What the server holds after this session's save (forced, like a repair re-save). */
  const save = (): Uint8Array => { ui.markChatOptionsDirty(); ui.flushChatOptionsSave(); return sent.at(-1)!; };
  const windowsOf = (b: Uint8Array) => parseGameplayOptions(new BinaryReader(b, 0))!.chatWindows;
  const press = (el: HTMLElement, dx: number, dy: number): void => {
    const at = (type: string, x: number, y: number) => new domWindow.MouseEvent(type, { clientX: x, clientY: y, bubbles: true });
    el.dispatchEvent(at('mousedown', 500, 400) as never);
    if (dx || dy) (domWindow.document as unknown as Document).dispatchEvent(at('mousemove', 500 + dx, 400 + dy) as never);
    (domWindow.document as unknown as Document).dispatchEvent(at('mouseup', 500 + dx, 400 + dy) as never);
  };
  /** The first DAT bar of `type` (2 Dragbar, 9 Resizebar) with the given direction prop. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const bar = (handle: any, type: number, dir?: number): HTMLElement => {
    for (const [id, d] of handle.descs) {
      if (d.type !== type) continue;
      const has = (p: number) => d.properties?.get(p)?.valueBool === true || [...d.states.values()].some((s: { properties?: Map<number, { valueBool?: boolean }> }) => s.properties?.get(p)?.valueBool === true);
      if (dir !== undefined && (!has(dir) || [42, 43, 44, 45].some((p) => p !== dir && has(p)))) continue;
      return handle.elements.get(id);
    }
    throw new Error(`no bar ${type}/${dir}`);
  };
  const chat = (i: number) => ui.floatyChatInstances.find((c: { def: { index: number } }) => c.def.index === i);
  const chatBar = (i: number): HTMLElement => chat(i).panelEl.querySelector(`[data-element-id="0x${FLOATY_TITLE_BAR_ID.toString(16)}"]`);
  const rect = (el: HTMLElement) => [el.style.left, el.style.top, el.style.width, el.style.height].map((v) => parseInt(v, 10));

  beforeEach(() => { screen(1280, 700); domWindow.localStorage.clear(); sent = []; });

  it('the size limits used are the DAT roots\' own (p63 / p62 / p61 / p60)', () => {
    login(null);
    const roots: Array<[number, number, number]> = [[8, 0x2100006f, 0x10000600], [10, 0x21000070, 0x10000602], [11, 0x2100006c, 0x100005f9],
      [17, 0x21000075, 0x100006d4], [12, 0x21000071, 0x10000610], [13, 0x21000072, 0x10000612]];
    for (const [id, layout, root] of roots) {
      const p = ui.layoutRenderer.render(layout, domWindow.document.createElement('div'), { subtreeElementId: root }).descs.get(root).properties;
      const v = (k: number) => p.get(k).valueInt;
      const small = floatyWindowRect(id, { w: 1, h: 1 }, 9000, 9000)!, big = floatyWindowRect(id, { w: 8000, h: 8000 }, 9000, 9000)!;
      expect([small.w, small.h, big.w, big.h], `window ${id}`).toEqual([v(63), v(62), v(61), v(60)]);
    }
  });

  it('a save after looking at everything on a small screen is byte for byte what was stored', () => {
    const stored = serializeGameplayOptions(desktopModule());
    login(stored);
    ui.renderHUD();
    ui.showPowerBar('jump');
    ui.toggleInventory(); ui.toggleOptionsPanel(); ui.toggleOptionsPanel();
    for (const [w, h] of [[1000, 640], [700, 500], [2560, 1440], [1280, 700]] as const) { screen(w, h); ui.layoutFloatyWindows(); }
    ui.renderFloatyChatWindows();
    ui.refreshVitalsCluster();
    ui.optionsSettings.sideBySideVitals = true; ui.refreshVitalsCluster();
    ui.optionsSettings.sideBySideVitals = false; ui.refreshVitalsCluster();
    ui.rerenderCombatWindowPage();
    const box = ui.chatHandle.elements.get(MAIN_CHAT_WINDOW.maximizeButtonId) as HTMLElement;
    box.click(); box.click();
    for (const i of [1, 2, 3, 4]) press(chatBar(i), 0, 0);
    press(ui.radarDragButton, 0, 0);
    press(bar(ui.chatHandle, 9, 44), 0, 0);
    expect(Buffer.from(save()).toString('hex')).toBe(Buffer.from(stored).toString('hex'));
  });

  it('nothing the player did → nothing is sent at all', () => {
    login(serializeGameplayOptions(desktopModule()));
    ui.flushChatOptionsSave();
    expect(sent).toHaveLength(0);
  });

  it('a character with nothing stored: a move sends that window alone, no other defaults', () => {
    login(null);
    press(chatBar(1), 60, 40);
    expect([...windowsOf(save())]).toEqual([[2, { x: 60, y: 75 }]]);
  });

  /** Each window: how to move it, and what its bar belongs to. */
  const movers: Array<[string, number, () => HTMLElement]> = [
    ['chat 1', 2, () => chatBar(1)], ['chat 2', 3, () => chatBar(2)], ['chat 3', 4, () => chatBar(3)], ['chat 4', 5, () => chatBar(4)],
    ['main chat', 8, () => bar(ui.chatHandle, 2)], ['toolbar', 10, () => bar(ui.toolbarHandle, 2)],
    ['vitals', 11, () => bar(ui.vitalsHandle, 2)], ['indicators', 12, () => bar(ui.indicatorsHandle, 2)],
    ['power bar', 13, () => { ui.showPowerBar('jump'); return bar(ui.powerBarHandle, 2); }], ['radar', 14, () => ui.radarDragButton],
    ['panels', 9, () => { if (!ui.inventoryVisible) ui.toggleInventory(); return bar(ui.panelsWindowFrameHandle, 2); }],
    ['dock', 6, () => { ui.showSalvagePanel(0x80006666); return bar(ui.transactionDockHandle, 2); }],
  ];
  it.each(movers)('moving the %s (window %i) saves its new spot, keeps the rest, and comes back after a relog', (_n, id, grip) => {
    const module = desktopModule();
    // Short enough to have room to move in a 700-high window (a taller one is drawn edge to edge).
    for (const tall of [2, 3, 8]) module.chatWindows.get(tall)!.h = 400;
    const before = module.chatWindows;
    login(serializeGameplayOptions(module), `Mover${id}`);
    const drawn = ui.floatyWindowRectNow(id);
    // Up by 30: only y changed (and x for a window with no stored position).
    const dy = drawn.y >= 30 ? -30 : 30;
    press(grip(), 0, dy);
    const out = save();
    const after = windowsOf(out);
    const was = before.get(id) ?? {};
    const y = Math.max(0, Math.min(700 - drawn.h, drawn.y + dy));
    const moved = y !== drawn.y;
    // The layout is refitted to this window (verify-desktop-layout-refit.ts), so y is stored as the same
    // spot on the desktop's screen; a closed chat is not part of the refit and stores what was drawn.
    const refit = ui.floatyLayoutNow().rects.has(id);
    expect(after.get(id)).toEqual({ ...was, x: was.x ?? drawn.x, y: refit ? expect.any(Number) : y });
    expect(after.get(id)!.y).not.toBe(was.y);
    expect(ui.floatyWindowRectNow(id)).toEqual({ ...drawn, y, placed: true });
    expect(moved, 'the window could move').toBe(true);
    for (const [other, opts] of before) if (other !== id) expect(after.get(other), `window ${other}`).toEqual(opts);
    login(out, `Mover${id}`);
    expect(ui.floatyWindowRectNow(id)).toEqual({ ...drawn, y, placed: true });
  });

  it('resizing the main chat saves w / h, and only what changed', () => {
    login(serializeGameplayOptions({ chatWindows: new Map([[8, { x: 100, y: 1200, w: 600, h: 300 }]]) }));
    press(bar(ui.chatHandle, 9, 44), 50, 0);
    expect(windowsOf(save()).get(8)).toEqual({ x: 100, y: 1200, w: 650, h: 300 });
  });

  it('opening, retitling and filtering a chat each write that option alone', () => {
    const w3 = { x: 1900, y: 1100, w: 1000, h: 900, filter: 0x10_0000_0001n };
    login(serializeGameplayOptions({ chatWindows: new Map([[4, w3]]) }));
    ui.toggleFloatyChatWindow(3, true);
    expect(windowsOf(save()).get(4)).toEqual({ ...w3, visible: true });
    chat(3).setTitle('Fellows');
    expect(windowsOf(save()).get(4)).toEqual({ ...w3, visible: true, title: 'Fellows' });
    const key = 'chatWindow3Allegiance';
    ui.optionsSettings[key] = true;
    ui.persistChatFilterOption(key);
    const { mask } = chatFilterOption(key)!;
    expect(windowsOf(save()).get(4)).toEqual({ ...w3, visible: true, title: 'Fellows', filter: w3.filter | mask });
    expect([...windowsOf(save()).keys()]).toEqual([4]);
  });

  it('Reset / Defaults on the Chat page write the filters they change', () => {
    login(null);
    ui.optionsSettings.chatMainWindowCombat = true;
    ui.applyOptionsBulk({ chatMainWindowCombat: false });
    const { mask } = chatFilterOption('chatMainWindowCombat')!;
    const f = windowsOf(save()).get(8)!.filter!;
    expect(f & mask).toBe(0n);
    expect(f).not.toBe(0n);
    ui.applyOptionsBulk({ chatMainWindowCombat: true });
  });

  it('a chat opacity slider writes its own option; the other keeps its exact stored value', () => {
    login(serializeGameplayOptions(desktopModule()));
    ui.optionsSettings.chatInactiveOpacity = 20;
    ui.markChatOpacityOptionsPresent(['chatInactiveOpacity']);
    const d = parseGameplayOptions(new BinaryReader(save(), 0))!;
    expect(d.defaultOpacity).toBeCloseTo(0.2, 6);
    expect(d.activeOpacity).toBeCloseTo(0.777, 6);
  });

  it('a maximized main chat is never stored; what was dragged meanwhile is, on the way back', () => {
    const main = { x: 100, y: 500, w: 500, h: 150 };
    login(serializeGameplayOptions({ chatWindows: new Map([[8, main]]) }));
    const box = ui.chatHandle.elements.get(MAIN_CHAT_WINDOW.maximizeButtonId) as HTMLElement;
    box.click();
    expect(rect(ui.chatContainer)).toEqual([100, 150, 500, 500]);
    press(bar(ui.chatHandle, 2), 40, 0);
    expect(windowsOf(save()).get(8)).toEqual(main);
    box.click();
    expect(windowsOf(save()).get(8)).toEqual({ ...main, x: 140 });
  });

  it('a chat larger than the browser window is drawn to fit, and grows back with the window', () => {
    login(serializeGameplayOptions({ chatWindows: new Map([[2, { x: 200, y: 300, w: 1000, h: 900, visible: true }], [8, { x: 0, y: 100, w: 1900, h: 1200 }]]) }));
    // Both fit, and stay under the vitals they stood under.
    for (const el of [chat(1).panelEl, ui.chatContainer]) {
      const [x, y, w, h] = rect(el);
      expect([x >= 0, y >= 58, x + w <= 1280, y + h <= 700]).toEqual([true, true, true, true]);
    }
    screen(2560, 1440); ui.layoutFloatyWindows();
    expect(rect(chat(1).panelEl)).toEqual([200, 300, 1000, 900]);
    expect(rect(ui.chatContainer)).toEqual([0, 100, 1900, 1200]);
  });

  it('resizing the browser keeps the text of an open chat (moved and refitted in place)', () => {
    login(serializeGameplayOptions({ chatWindows: new Map([[2, { x: 200, y: 300, w: 1000, h: 900, visible: true }]]) }));
    chat(1).appendLocalLine('still here', '#fff');
    const log = chat(1).logEl;
    screen(1000, 640); ui.layoutFloatyWindows();
    expect(chat(1).logEl).toBe(log);
    expect(log.childElementCount).toBe(1);
  });

  // ── @saveui / @loadui ──

  it('/saveui then /loadui puts every window back, live and in the module', () => {
    const stored = serializeGameplayOptions(desktopModule());
    login(stored);
    ui.saveScreenLayout('work');
    const layout = parseScreenLayout(domWindow.localStorage.getItem('ac_ui_layout_v1:work')!);
    expect(layout.size).toBe(16);
    expect(layout.get('RADA')).toEqual({ x: 2440, y: 700, w: 120, h: 140 }); // stored spot, not the clamped one
    expect(layout.get('FCH2')).toEqual({ x: -40, y: -12, w: 1000, h: 900 });
    const at = (): number[][] => [ui.radarContainer, ui.chatContainer, ui.vitalsContainer, ui.indicatorsContainer, chat(1).panelEl].map(rect);
    const drawn = at();
    press(ui.radarDragButton, -300, 100);
    press(bar(ui.chatHandle, 9, 44), -500, 0);
    press(chatBar(1), -200, 0);
    expect(at()).not.toEqual(drawn);
    ui.loadScreenLayout('WORK');
    expect(at()).toEqual(drawn);
    const after = windowsOf(save());
    for (const [id, o] of desktopModule().chatWindows) if (o.w !== undefined) expect(after.get(id), `window ${id}`).toEqual(o);
    expect(after.get(14)).toMatchObject({ x: 2440, y: 700 });
  });

  it('a default (CSS-anchored) window moved after /saveui goes back to where it was', () => {
    login(null);
    ui.saveScreenLayout('');
    press(ui.radarDragButton, -300, 100);
    press(bar(ui.toolbarHandle, 2), -300, -100);
    ui.loadScreenLayout('');
    expect(rect(ui.radarContainer).slice(0, 2)).toEqual([1160, 0]);
    expect(rect(ui.hudContainer.querySelector('#hud-toolbar-window')).slice(0, 2)).toEqual([970, 600]);
  });

  it('an unknown name, and the open-panels JSON older builds stored, change nothing', () => {
    login(serializeGameplayOptions(desktopModule()));
    domWindow.localStorage.setItem('ac_ui_state', '{"inventoryVisible":true}');
    domWindow.localStorage.setItem('ac_ui_state:work', '{"magicVisible":true}');
    ui.loadScreenLayout(''); ui.loadScreenLayout('work');
    expect(ui.magicVisible).toBe(false);
    ui.flushChatOptionsSave();
    expect(sent).toHaveLength(0);
    ui.saveScreenLayout('');
    expect(domWindow.localStorage.getItem('ac_ui_state')).toBe('{"inventoryVisible":true}');
  });

  it('login takes positions from an #auto layout and everything else from the module', () => {
    login(serializeGameplayOptions({ chatWindows: new Map([[2, { x: 50, y: 60, w: 300, h: 200 }]]) }), 'Autumn');
    ui.saveScreenLayout('#auto');
    const desktop = serializeGameplayOptions({ chatWindows: new Map([[2, { x: 900, y: 400, w: 200, h: 100, visible: true, title: 'Tells', filter: 5n }]]) });
    login(desktop, 'Autumn');
    expect(rect(chat(1).panelEl)).toEqual([50, 60, 300, 200]);
    expect(ui.isFloatyChatWindowOpen(1)).toBe(true);
    expect(windowsOf(save()).get(2)).toEqual({ x: 50, y: 60, w: 300, h: 200, visible: true, title: 'Tells', filter: 5n });
    // Nothing stored on the server: the layout still applies. Another character: it does not.
    login(null, 'Autumn');
    expect(rect(chat(1).panelEl)).toEqual([50, 60, 300, 200]);
    login(desktop, 'Winter');
    expect(rect(chat(1).panelEl)).toEqual([900, 400, 200, 100]);
  });

  it('moving to a monitor of another resolution loads its #auto layout; resizing the browser does not', () => {
    login(null, 'Monitors');
    const real = ui.screenResolution.bind(ui);
    try {
      ui.screenResolution = () => '2560x1440';
      press(chatBar(1), 100, 100);
      ui.saveScreenLayout('#auto');
      press(chatBar(1), 100, 100);
      expect(ui.loadAutoLayoutForNewScreen()).toBe(true); // login was on the other monitor
      ui.layoutFloatyWindows(true);
      expect(rect(chat(1).panelEl).slice(0, 2)).toEqual([100, 135]);
      press(chatBar(1), 100, 100);
      expect(ui.loadAutoLayoutForNewScreen()).toBe(false);
      expect(rect(chat(1).panelEl).slice(0, 2)).toEqual([200, 235]);
    } finally { ui.screenResolution = real; }
  });

  it('a layout loaded with the inventory open moves the panel it is shown in', () => {
    login(null);
    if (ui.inventoryVisible) ui.toggleInventory();
    ui.toggleInventory();
    const wrapper = () => ui.panelsWindowFrameHandle.root.closest('[data-panels-window-frame]').parentElement;
    ui.saveScreenLayout('p');
    const at = rect(wrapper()).slice(0, 2);
    press(bar(ui.panelsWindowFrameHandle, 2), -200, -50);
    expect(rect(wrapper()).slice(0, 2)).not.toEqual(at);
    ui.loadScreenLayout('p');
    expect(rect(wrapper()).slice(0, 2)).toEqual(at);
    ui.toggleInventory();
  });

  it('sanity: the four chats are windows 2-5', () => expect(FLOATY_CHAT_WINDOWS.map((d) => d.windowId)).toEqual([2, 3, 4, 5]));
});
