/**
 * DreamWeave tutorial tips: the card (happy-dom, no dats) and the real `notify` entry point the upstream hooks call.
 *
 * Covers: the card follows a moved anchor, a clicked checkbox is blurred (so the game's movement keys keep working),
 * a press on the card does not reach what is beneath it, the card hides when its anchor is removed, the placement
 * clamps inside the viewport; and, through `notify` with a manual clock, the hooks' events reach the screen:
 * welcome -> chat -> radar, a combat mode, the logout, the persisted state, and the Options helpers.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { CombatMode } from '@ac/shared';
import { loadDomWindow } from './_harness/dom.js';
import { ZLayer } from '../packages/renderer/src/ui/ZIndexRegistry.js';
import { createTipsView, placeCard, TIPS_COPY, TIPS_ROOT_ID, type Rect } from '../packages/renderer/src/dreamweave/tips/view.js';
import { TIPS } from '../packages/renderer/src/dreamweave/tips/catalog.js';
import { CHAT_AFTER_WELCOME_MS } from '../packages/renderer/src/dreamweave/tips/catalog.js';
import { GAP_MS, ITEM_SETTLE_MS, WORLD_ENTRY_DELAY_MS } from '../packages/renderer/src/dreamweave/tips/engine.js';
import { TIPS_STORE_KEY } from '../packages/renderer/src/dreamweave/tips/store.js';
import { RETAIL_DEFAULT_KEYBINDS } from '../packages/renderer/src/input/KeybindDefaults.generated.js';
import { configureTips, keysFromSource, makeKeyLookup, notify, setTipsKeyRegistrySource, notifyLevel, resetTips, resetTipsHost, setTipsEnabled, tipsEnabled } from '../packages/renderer/src/dreamweave/tips/index.js';

afterEach(() => resetTipsHost());

async function dom() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1000, innerHeight: 700 });
  return { win, doc: win.document as Document };
}

/** An element with a fixed (movable) rect, standing in for a HUD piece or a panel. */
function anchorEl(doc: Document, attrs: Record<string, string>, rect: Rect): { el: HTMLElement; move(r: Rect): void } {
  const el = doc.createElement('div');
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  let r = rect;
  el.getBoundingClientRect = () => ({ left: r.left, top: r.top, width: r.width, height: r.height, right: r.left + r.width, bottom: r.top + r.height, x: r.left, y: r.top, toJSON: () => ({}) }) as DOMRect;
  doc.body.appendChild(el);
  return { el, move: (n) => { r = n; } };
}

/** A manual frame queue: `frame()` runs what was requested, once. */
function frames() {
  const q = new Map<number, () => void>();
  let n = 0;
  return {
    timers: { raf: (cb: () => void) => { q.set(++n, cb); return n; }, caf: (h: number) => { q.delete(h); } },
    frame() { const run = [...q.values()]; q.clear(); for (const f of run) f(); },
    pending: () => q.size,
  };
}

function viewFixture(doc: Document, opts: { onDisable?: (c: boolean) => void } = {}) {
  const f = frames();
  const log = { got: 0, disabled: [] as boolean[], lost: 0 };
  const view = createTipsView(doc, {
    onGotIt: () => { log.got++; },
    onDisable: (c) => { log.disabled.push(c); opts.onDisable?.(c); },
    onAnchorLost: () => { log.lost++; view.hide(); },
  }, f.timers);
  return { view, f, log };
}
const card = (doc: Document): HTMLElement | null => doc.querySelector(`#${TIPS_ROOT_ID} .dwtip-card`);
const px = (v: string): number => parseFloat(v);

describe('placeCard', () => {
  const vw = 1000, vh = 700;
  it('sits above an anchor with room, pointing down at it, clamped inside the viewport', () => {
    const p = placeCard({ left: 10, top: 600, width: 100, height: 40 }, 320, 150, vw, vh);
    expect(p.side).toBe('above');
    expect(p.left).toBeGreaterThanOrEqual(8);
    expect(p.top + 150).toBeLessThanOrEqual(600);
    expect(p.arrow).toBeGreaterThan(0);
  });
  it('goes below an anchor at the top, and to a side when neither fits', () => {
    expect(placeCard({ left: 400, top: 5, width: 100, height: 40 }, 320, 150, vw, vh).side).toBe('below');
    const side = placeCard({ left: 0, top: 0, width: 40, height: 700 }, 320, 150, vw, vh);
    expect(side.side).toBe('right');
    expect(side.left).toBeGreaterThanOrEqual(40);
  });
  it('centres an anchorless card in the lower third with no pointer', () => {
    const p = placeCard(null, 320, 150, vw, vh);
    expect(p.side).toBeNull();
    expect(p.top).toBeGreaterThanOrEqual(vh * (2 / 3));
    expect(p.left + 160).toBeCloseTo(vw / 2, 0);
  });
  it('never leaves the viewport, even for an anchor in a corner', () => {
    for (const a of [{ left: 990, top: 690, width: 10, height: 10 }, { left: 0, top: 0, width: 10, height: 10 }]) {
      const p = placeCard(a, 320, 150, vw, vh);
      expect(p.left).toBeGreaterThanOrEqual(8);
      expect(p.top).toBeGreaterThanOrEqual(8);
      expect(p.left + 320).toBeLessThanOrEqual(vw - 8);
      expect(p.top + 150).toBeLessThanOrEqual(vh - 8);
    }
  });
});

describe('tips view', () => {
  it('draws a titled card on the TUTORIAL tier whose container ignores the mouse, with the owner-facing controls', async () => {
    const { doc } = await dom();
    anchorEl(doc, { id: 'hud-chat' }, { left: 100, top: 500, width: 400, height: 150 });
    const { view } = viewFixture(doc);
    view.show({ title: 'Chat', body: 'Press Enter to talk.', anchor: 'chat' });
    const root = doc.getElementById(TIPS_ROOT_ID)!;
    expect(root.style.zIndex).toBe(String(ZLayer.TUTORIAL));
    expect(ZLayer.TUTORIAL).toBeGreaterThanOrEqual(ZLayer.PANEL_MAX);
    expect(ZLayer.TUTORIAL).toBeLessThan(ZLayer.TOOLTIP);
    const c = card(doc)!;
    expect(c.textContent).toContain('Chat');
    expect(c.textContent).toContain('Press Enter to talk.');
    expect(c.textContent).toContain(TIPS_COPY.gotIt);
    expect(c.textContent).toContain(TIPS_COPY.disable);
    expect(c.querySelector('button')!.type).toBe('button');
    expect(c.querySelector('input')!.type).toBe('checkbox');
  });

  it('follows an anchor that moves (re-measured every frame), and stops measuring once hidden', async () => {
    const { doc } = await dom();
    const a = anchorEl(doc, { id: 'hud-radar' }, { left: 800, top: 20, width: 150, height: 150 });
    const { view, f } = viewFixture(doc);
    view.show({ title: 'Radar', body: 'x', anchor: 'radar' });
    const before = { left: px(card(doc)!.style.left), top: px(card(doc)!.style.top) };
    a.move({ left: 100, top: 400, width: 150, height: 150 });
    f.frame();
    const after = { left: px(card(doc)!.style.left), top: px(card(doc)!.style.top) };
    expect(after.top).not.toBe(before.top);
    expect(after.left).not.toBe(before.left);
    expect(f.pending()).toBe(1); // still tracking
    view.hide();
    expect(f.pending()).toBe(0); // no frames while nothing is visible
  });

  it('blurs the checkbox after a click, so the game keeps its movement keys', async () => {
    const { doc } = await dom();
    anchorEl(doc, { id: 'hud-vitals' }, { left: 10, top: 500, width: 200, height: 80 });
    // The host would hide the card on a tick; here it stays, so the blur is what is under test.
    const { view, log } = viewFixture(doc);
    view.show({ title: 'Vitals', body: 'x', anchor: 'vitals' });
    const input = card(doc)!.querySelector('input')! as HTMLInputElement;
    input.focus();
    input.click();
    expect(log.disabled).toEqual([true]);
    expect(doc.activeElement).not.toBe(input);
    expect(card(doc)).not.toBeNull();
  });

  it('keeps a press on the card from reaching the world or the panels beneath it', async () => {
    const { win, doc } = await dom();
    anchorEl(doc, { id: 'hud-chat' }, { left: 100, top: 500, width: 400, height: 150 });
    const { view, log } = viewFixture(doc);
    view.show({ title: 'Chat', body: 'x', anchor: 'chat' });
    const seen: string[] = [];
    for (const t of ['mousedown', 'mouseup', 'click', 'pointerdown', 'pointerup', 'dblclick', 'wheel']) doc.addEventListener(t, () => seen.push(t));
    const c = card(doc)!;
    for (const t of ['mousedown', 'click', 'pointerdown', 'dblclick', 'wheel']) c.dispatchEvent(new win.MouseEvent(t, { bubbles: true }));
    expect(seen).toEqual([]);
    // Positive control: the same listeners do hear a press anywhere else.
    doc.body.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true }));
    expect(seen).toEqual(['mousedown']);
    // And the card's own button still works through that.
    (c.querySelector('button') as HTMLButtonElement).click();
    expect(log.got).toBe(1);
  });

  it('lets a release bubble (a panel drag ends on a document mouseup) and cancels the native context menu', async () => {
    const { win, doc } = await dom();
    anchorEl(doc, { id: 'hud-chat' }, { left: 100, top: 500, width: 400, height: 150 });
    const { view } = viewFixture(doc);
    view.show({ title: 'Chat', body: 'x', anchor: 'chat' });
    const heard: string[] = [];
    for (const t of ['mouseup', 'pointerup', 'contextmenu']) doc.addEventListener(t, () => heard.push(t));
    const c = card(doc)!;
    c.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true }));
    c.dispatchEvent(new win.MouseEvent('pointerup', { bubbles: true }));
    expect(heard).toEqual(['mouseup', 'pointerup']);
    const menu = new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    c.dispatchEvent(menu);
    expect(menu.defaultPrevented).toBe(true);
    expect(heard).toEqual(['mouseup', 'pointerup']); // and it stops there
  });

  it('never keeps focus on the checkbox, even when a press on it ends without a change', async () => {
    const { doc } = await dom();
    anchorEl(doc, { id: 'hud-vitals' }, { left: 10, top: 500, width: 200, height: 80 });
    const { view } = viewFixture(doc);
    view.show({ title: 'Vitals', body: 'x', anchor: 'vitals' });
    const input = card(doc)!.querySelector('input')! as HTMLInputElement;
    input.focus();
    expect(doc.activeElement?.tagName).not.toBe('INPUT');
  });

  it('puts the illustration inside div.dwtip-art, between the title and the body', async () => {
    const { doc } = await dom();
    const { view } = viewFixture(doc);
    view.show({ title: 'Moving', body: 'body text', anchor: 'none', art: '<svg id="probe" viewBox="0 0 10 10"></svg>' });
    const art = card(doc)!.querySelector('.dwtip-art')!;
    expect(art.querySelector('svg#probe')).not.toBeNull();
    const order = [...card(doc)!.children].map((c) => c.className.split(' ')[0]);
    expect(order.indexOf('dwtip-title')).toBeLessThan(order.indexOf('dwtip-art'));
    expect(order.indexOf('dwtip-art')).toBeLessThan(order.indexOf('dwtip-body'));
    view.show({ title: 'No art', body: 'x', anchor: 'none' });
    expect(card(doc)!.querySelector('.dwtip-art')).toBeNull();
  });

  it('hides, and tells the host, when the anchor is removed', async () => {
    const { doc } = await dom();
    const a = anchorEl(doc, { 'data-dock-panel': 'vendor' }, { left: 200, top: 450, width: 500, height: 110 });
    const { view, f, log } = viewFixture(doc);
    view.show({ title: 'Vendors', body: 'x', anchor: 'vendorWindow' });
    expect(card(doc)).not.toBeNull();
    a.el.remove();
    f.frame();
    expect(log.lost).toBe(1);
    expect(card(doc)).toBeNull();
    expect(view.isVisible()).toBe(false);
    expect(view.anchorRect('vendorWindow')).toBeNull();
  });

  it('treats a zero-sized or off-screen anchor as absent', async () => {
    const { doc } = await dom();
    anchorEl(doc, { id: 'hud-radar' }, { left: 0, top: 0, width: 0, height: 0 });
    anchorEl(doc, { id: 'hud-chat' }, { left: 5000, top: 5000, width: 100, height: 100 });
    const { view } = viewFixture(doc);
    expect(view.anchorRect('radar')).toBeNull();
    expect(view.anchorRect('chat')).toBeNull();
    expect(view.anchorRect('none')).not.toBeNull();
  });
});

/** A host over a fresh DOM with the given extra deps (the manual clock and timers as in `hosted`). */
async function hostedWith(extra: { keys?: (id: number) => readonly string[] }) {
  resetTipsHost();
  const { doc } = await dom();
  const f = frames();
  let now = 0;
  const poll: { fn: (() => void) | null } = { fn: null };
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } } as unknown as Storage;
  const host = configureTips({
    doc, storage: () => storage, now: () => now, ...extra,
    timers: { setInterval: (cb) => { poll.fn = cb; return 1; }, clearInterval: () => { poll.fn = null; }, raf: f.timers.raf, caf: f.timers.caf },
  });
  return { doc, host, at: (t: number) => { now = t; poll.fn?.(); host.pump(); } };
}

/** The real entry point, on a manual clock: what the hook lines in main.ts / GameUI.ts / frontDoor.ts do. */
async function hosted(seed?: unknown) {
  resetTipsHost();
  const { win, doc } = await dom();
  const f = frames();
  let now = 0;
  let poll: (() => void) | null = null;
  const store = new Map<string, string>();
  if (seed !== undefined) store.set(TIPS_STORE_KEY, JSON.stringify(seed));
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } } as unknown as Storage;
  const anchors = {
    chat: anchorEl(doc, { id: 'hud-chat' }, { left: 20, top: 500, width: 400, height: 150 }),
    radar: anchorEl(doc, { id: 'hud-radar' }, { left: 800, top: 20, width: 150, height: 150 }),
    vitals: anchorEl(doc, { id: 'hud-vitals' }, { left: 20, top: 20, width: 200, height: 80 }),
    inv: anchorEl(doc, { id: 'tb-inv' }, { left: 700, top: 650, width: 30, height: 30 }),
    combat: anchorEl(doc, { id: 'combat-mode-btn' }, { left: 740, top: 650, width: 40, height: 30 }),
    magic: anchorEl(doc, { id: 'tb-magic' }, { left: 780, top: 650, width: 30, height: 30 }),
    character: anchorEl(doc, { id: 'tb-char' }, { left: 820, top: 650, width: 30, height: 30 }),
    vendor: anchorEl(doc, { 'data-dock-panel': 'vendor' }, { left: 200, top: 450, width: 500, height: 110 }),
  };
  const host = configureTips({
    doc, storage: () => storage, now: () => now,
    timers: { setInterval: (cb) => { poll = cb; return 1; }, clearInterval: () => { poll = null; }, raf: f.timers.raf, caf: f.timers.caf },
  });
  /** Move the clock and let the poll run, as the real interval would. */
  const at = (t: number): void => { now = t; poll?.(); host.pump(); };
  return { win, doc, host, at, anchors, store, frames: f, polling: () => poll !== null };
}
const text = (doc: Document): string => card(doc)?.textContent ?? '';
const bodyOf = (id: string): string => TIPS.find((t) => t.id === id)!.body;

describe('notify (the entry point the upstream hooks call)', () => {
  it('worldEntered shows the welcome card after the settle delay; Got it persists it and camera follows after the normal gap, then chat after 20 s', async () => {
    const h = await hosted();
    notify({ type: 'worldEntered' });
    expect(card(h.doc)).toBeNull();
    h.at(WORLD_ENTRY_DELAY_MS - 1);
    expect(card(h.doc)).toBeNull();
    h.at(WORLD_ENTRY_DELAY_MS);
    expect(text(h.doc)).toContain(bodyOf('welcome'));
    (card(h.doc)!.querySelector('button') as HTMLButtonElement).click();
    expect(card(h.doc)).toBeNull();
    expect(JSON.parse(h.store.get(TIPS_STORE_KEY)!)).toEqual({ v: 1, disabled: false, seen: ['welcome'] });
    const t = WORLD_ENTRY_DELAY_MS;
    h.at(t + GAP_MS - 1);
    expect(card(h.doc)).toBeNull();
    h.at(t + GAP_MS);
    expect(text(h.doc)).toContain(bodyOf('camera'));
    (card(h.doc)!.querySelector('button') as HTMLButtonElement).click();
    const t2 = t + GAP_MS;
    h.at(t2 + CHAT_AFTER_WELCOME_MS - 1);
    expect(card(h.doc)).toBeNull();
    h.at(t2 + CHAT_AFTER_WELCOME_MS);
    expect(text(h.doc)).toContain(bodyOf('chat'));
    // The chat card points at the chat box: it sits above it (the box is low on the screen).
    expect(px(card(h.doc)!.style.top)).toBeLessThan(500);
    (card(h.doc)!.querySelector('button') as HTMLButtonElement).click();
    h.at(t2 + CHAT_AFTER_WELCOME_MS + GAP_MS);
    expect(text(h.doc)).toContain(bodyOf('radar'));
  });

  it('a player who has seen welcome but not camera gets camera on the next entry', async () => {
    const h = await hosted({ v: 1, disabled: false, seen: ['welcome'] });
    notify({ type: 'worldEntered' });
    h.at(WORLD_ENTRY_DELAY_MS);
    expect(text(h.doc)).toContain(bodyOf('camera'));
  });

  it('a combat-mode event shows that mode\'s tip at the combat button, peace shows none, and magic chains to the spellbook button', async () => {
    const h = await hosted({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] });
    notify({ type: 'worldEntered' });
    notify({ type: 'combatMode', mode: CombatMode.NonCombat });
    h.at(10);
    expect(card(h.doc)).toBeNull();
    notify({ type: 'combatMode', mode: CombatMode.Magic });
    h.at(11);
    expect(text(h.doc)).toContain(bodyOf('combat-magic'));
    // The card sits above the combat button (the button is low on the screen).
    expect(px(card(h.doc)!.style.top)).toBeLessThan(650);
    (card(h.doc)!.querySelector('button') as HTMLButtonElement).click();
    h.at(11 + GAP_MS + 100);
    expect(text(h.doc)).toContain(bodyOf('spellbook'));
  });

  it('worldLeft removes the card and the queue but keeps what was seen; the next entry resumes at the next step', async () => {
    const h = await hosted();
    notify({ type: 'worldEntered' });
    h.at(WORLD_ENTRY_DELAY_MS);
    (card(h.doc)!.querySelector('button') as HTMLButtonElement).click();
    notify({ type: 'worldLeft' });
    h.at(1e6);
    expect(card(h.doc)).toBeNull();
    expect(h.polling()).toBe(false);
    expect(JSON.parse(h.store.get(TIPS_STORE_KEY)!).seen).toEqual(['welcome']);
    notify({ type: 'worldEntered' });
    h.at(1e6 + WORLD_ENTRY_DELAY_MS);
    expect(text(h.doc)).toContain(bodyOf('camera'));
  });

  it('ticking "do not show" through the real card disables, hides and persists; the Options helpers read and reverse it', async () => {
    const h = await hosted();
    notify({ type: 'worldEntered' });
    h.at(WORLD_ENTRY_DELAY_MS);
    expect(tipsEnabled()).toBe(true);
    (card(h.doc)!.querySelector('input') as HTMLInputElement).click();
    expect(card(h.doc)).toBeNull();
    expect(tipsEnabled()).toBe(false);
    expect(JSON.parse(h.store.get(TIPS_STORE_KEY)!)).toEqual({ v: 1, disabled: true, seen: [] });
    h.at(1e6);
    expect(card(h.doc)).toBeNull();
    setTipsEnabled(true);
    expect(tipsEnabled()).toBe(true);
    resetTips();
    h.at(2e6 + WORLD_ENTRY_DELAY_MS);
    expect(text(h.doc)).toContain(bodyOf('welcome'));
  });

  it('a card that is up is removed when the player dies, and when the world is entered a second time', async () => {
    const h = await hosted();
    notify({ type: 'worldEntered' });
    h.at(WORLD_ENTRY_DELAY_MS);
    expect(card(h.doc)).not.toBeNull();
    notify({ type: 'died' });
    expect(card(h.doc)).toBeNull();
    notify({ type: 'revived' });
    h.at(1e6);
    expect(text(h.doc)).toContain(bodyOf('welcome')); // still unseen, so it comes back after the revive

    notify({ type: 'worldEntered' });
    expect(card(h.doc)).toBeNull();
    h.at(1e6 + WORLD_ENTRY_DELAY_MS);
    expect(text(h.doc)).toContain(bodyOf('welcome'));
  });

  it('a stale card cannot be dismissed into a lost "seen": after death the Got it is gone with the card', async () => {
    const h = await hosted();
    notify({ type: 'worldEntered' });
    h.at(WORLD_ENTRY_DELAY_MS);
    notify({ type: 'died' });
    expect(h.doc.querySelector('.dwtip-btn')).toBeNull();
    expect(h.store.get(TIPS_STORE_KEY) ?? '').not.toContain('welcome');
  });

  it('level-up: the first update before PlayerDescription is the login load; real increases after it fire', async () => {
    const seen = { v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] };
    let h = await hosted(seen);
    notify({ type: 'worldEntered' });
    notifyLevel(false, 1, 25); // PlayerState.level starts at 1: this is 1 -> 25 on the wire but not a level-up
    h.at(10);
    expect(card(h.doc)).toBeNull();

    h = await hosted(seen);
    notify({ type: 'worldEntered' });
    notifyLevel(true, 1, 2); // a new character's real first level
    h.at(10);
    expect(text(h.doc)).toContain(bodyOf('levelup'));

    h = await hosted(seen);
    notify({ type: 'worldEntered' });
    notifyLevel(false, 1, 25);
    notifyLevel(true, 25, 26);
    h.at(10);
    expect(text(h.doc)).toContain(bodyOf('levelup'));
  });

  it('keeps one frame loop when the anchor is lost while a second tip is due', async () => {
    const h = await hosted({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] });
    notify({ type: 'worldEntered' });
    notify({ type: 'panel', key: 'inventory', show: true });
    notify({ type: 'vendorOpened' });
    h.at(10);
    expect(text(h.doc)).toContain(bodyOf('inventory'));
    expect(h.frames.pending()).toBe(1);
    h.anchors.inv.el.remove();
    h.frames.frame(); // track: the anchor is gone, the host shows the vendor tip
    expect(text(h.doc)).toContain(bodyOf('vendor'));
    expect(h.frames.pending()).toBe(1);
  });

  it('item-received inside the 3 s settle window after world entry is ignored, and counts after it', async () => {
    const h = await hosted({ v: 1, disabled: false, seen: ['welcome', 'camera', 'chat', 'radar', 'vitals'] });
    notify({ type: 'worldEntered' });
    h.at(ITEM_SETTLE_MS - 1);
    notify({ type: 'itemReceived' });
    h.at(ITEM_SETTLE_MS);
    expect(ITEM_SETTLE_MS).toBe(3000);
    expect(card(h.doc)).toBeNull();
    notify({ type: 'itemReceived' });
    h.at(ITEM_SETTLE_MS + 1);
    expect(text(h.doc)).toContain(bodyOf('inventory'));
  });

  /** The label next to "forward" in the welcome card's legend. */
  const forwardLabel = (doc: Document): string | null =>
    card(doc)?.querySelector('.dwtip-art')?.innerHTML.match(/<tspan[^>]*>([^<]*)<\/tspan><tspan[^>]*>forward</)?.[1] ?? null;

  it('the host draws the illustration from the live registry when there is one, and from the retail defaults when not', async () => {
    const reg = { getMappings: (id: number) => (id === 0x29 ? ['KeyI', null, null] : (RETAIL_DEFAULT_KEYBINDS[id] ?? []) as (string | null)[]) };
    let live: typeof reg | null = reg;
    const lookup = makeKeyLookup(() => live);
    expect(lookup(0x29)).toEqual(['KeyI']); // nulls dropped
    live = null;
    expect(lookup(0x29)).toEqual(RETAIL_DEFAULT_KEYBINDS[0x29]);

    // Through the host: the registry is read when the card is SHOWN, so a rebind before the first tip is reflected.
    const doc = (await dom()).doc;
    const f = frames();
    let now = 0;
    const poll: { fn: (() => void) | null } = { fn: null };
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } } as unknown as Storage;
    live = reg;
    const host = configureTips({
      doc, storage: () => storage, now: () => now, keys: lookup,
      timers: { setInterval: (cb) => { poll.fn = cb; return 1; }, clearInterval: () => { poll.fn = null; }, raf: f.timers.raf, caf: f.timers.caf },
    });
    notify({ type: 'worldEntered' });
    now = WORLD_ENTRY_DELAY_MS; poll.fn?.(); host.pump();
    expect(forwardLabel(doc)).toBe('I');
    (card(doc)!.querySelector('button') as HTMLButtonElement).click();

    // And with no registry (null), the next welcome shows the default W.
    live = null;
    resetTips();
    now += 10_000; poll.fn?.(); host.pump();
    expect(text(doc)).toContain(bodyOf('welcome'));
    expect(forwardLabel(doc)).toBe('W');
  });

  it('the real wiring: the registry main.ts hands over is what a default-keys host draws', async () => {
    const reg = { getMappings: (id: number) => (id === 0x29 ? ['KeyI'] : (RETAIL_DEFAULT_KEYBINDS[id] ?? [])) };
    const h = await hostedWith({ keys: keysFromSource() });
    setTipsKeyRegistrySource(() => reg);
    notify({ type: 'worldEntered' });
    h.at(WORLD_ENTRY_DELAY_MS);
    expect(forwardLabel(h.doc)).toBe('I');
    setTipsKeyRegistrySource(() => null);
    (card(h.doc)!.querySelector('button') as HTMLButtonElement).click();
    resetTips();
    h.at(100_000);
    expect(forwardLabel(h.doc)).toBe('W'); // read at show time: the registry going away is reflected too
  });

  it('a lookup that throws still shows the card, without art', async () => {
    const h = await hostedWith({ keys: () => { throw new Error('bindings unavailable'); } });
    const quiet = console.error;
    console.error = () => undefined;
    try {
      notify({ type: 'worldEntered' });
      h.at(WORLD_ENTRY_DELAY_MS);
    } finally { console.error = quiet; }
    expect(text(h.doc)).toContain(bodyOf('welcome'));
    expect(card(h.doc)!.querySelector('.dwtip-art')).toBeNull();
    (card(h.doc)!.querySelector('button') as HTMLButtonElement).click(); // and it can be dismissed: no phantom
    expect(card(h.doc)).toBeNull();
  });

  it('is a no-op before the first world entry, and never throws into the caller', async () => {
    const h = await hosted();
    resetTipsHost();
    expect(() => notify({ type: 'itemReceived' })).not.toThrow();
    expect(() => notify({ type: 'worldLeft' })).not.toThrow();
    expect(card(h.doc)).toBeNull();
  });
});
