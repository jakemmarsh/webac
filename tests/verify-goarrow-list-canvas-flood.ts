/**
 * BUG.goarrow-list-canvas-flood (prod 2026-12-22, end of retail): one page's 15-minute resource beat read
 * textCanvasPeak 18,389, textCanvasSettledPeak 9,444 and textCanvasBurst 8,945, the burst and the peak both
 * owned by `vtank-aux-goarrow:vvs-text`. The machine's graphics-surface limit is 16,384.
 *
 * Cause: GoArrow's Atlas > Search with the Text box empty matches every location of the era's database (4,463
 * at end of retail). The results list drew every row, two text canvases a row (name, coords): 8,926 backed
 * canvases held for as long as the list showed, and every redraw of the window (any click in it) built all of
 * them again before the old build's were retired.
 *
 * Driven through the real GameUI in happy-dom (its real VVS kit and list scrollbar, the real GoArrow runtime,
 * model and window, the era's real location database) and counted with CanvasBacking's own counters.
 * Measured with this file, the code before the fix and after it:
 *
 *                                                          before    after
 *   rows drawn, empty search (4,463 results)                 4,463       15
 *   text canvases in the window                              8,946       50
 *   text canvases made by a redraw that changes nothing      8,945        0
 *   backed peak during that redraw, over what was held      +8,945       +0
 *   largest single retirement (the beat's textCanvasBurst)   8,945        0   (burstAt vtank-aux-goarrow:vvs-text)
 *
 * 8,945 is prod's textCanvasBurst to the canvas. (Before the fix a second redraw in the same test file ran
 * happy-dom out of its 1.5 GB heap, so the "before" column was read with one redraw.)
 *
 * happy-dom lays nothing out: a list's viewport height is the height the window gives its list box, and a
 * scroll is the scroller's scrollTop set and its scroll event sent, as a browser does.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { installTextCanvasRetirement, takeTextCanvasBackedPeak, takeTextCanvasWindow, textCanvasCounts } from '../packages/renderer/src/ui/CanvasBacking.js';
import { GoArrowRuntime, type GoArrowDeps } from '../packages/renderer/src/ui/goarrow/goArrowRuntime.js';
import { GOARROW_ROW } from '../packages/renderer/src/ui/goarrow/GoArrowWindow.js';
import { WINDOWED_ROWS_OVERSCAN, windowedRange, windowedRows } from '../packages/renderer/src/ui/automation/windowedRows.js';
import { rebuildKeepingTextCanvases } from '../packages/renderer/src/ui/CanvasBacking.js';
import { keepVvsText, renderVvsText } from '../packages/renderer/src/ui/automation/vvsText.js';

let H: GameUIFixture;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ui = () => H.ui as any;
let rt: GoArrowRuntime;

/** What a canvas drew since its last resize. */
class InkCtx {
  ink: string[] = [];
  font = '';
  fillStyle = '';
  textBaseline = '';
  private size = '';
  constructor(private readonly canvas: { width: number; height: number }) {}
  measureText(s: string) { return { width: s.length * 5.4 }; }
  fillText(ch: string): void { const s = `${this.canvas.width}x${this.canvas.height}`; if (s !== this.size) { this.size = s; this.ink = []; } this.ink.push(ch); }
  isContextLost(): boolean { return false; }
  clearRect(): void {} fillRect(): void {} strokeRect(): void {} beginPath(): void {} closePath(): void {} arc(): void {}
  moveTo(): void {} lineTo(): void {} fill(): void {} stroke(): void {} save(): void {} restore(): void {} translate(): void {}
  rotate(): void {} scale(): void {} setTransform(): void {} drawImage(): void {} putImageData(): void {}
  createImageData(w: number, h: number) { return { data: new Uint8ClampedArray(w * h * 4) }; }
}
const ctxs = new WeakMap<object, InkCtx>();
let realGetContext: unknown;

class Mem { m = new Map<string, string>(); getItem(k: string) { return this.m.get(k) ?? null; } setItem(k: string, v: string) { this.m.set(k, v); } }

beforeAll(async () => {
  H = await mountGameUI();
  const proto = H.win.HTMLCanvasElement.prototype;
  realGetContext = proto.getContext;
  proto.getContext = function (this: { width: number; height: number }, id: string) {
    if (id !== '2d') return null;
    let c = ctxs.get(this);
    if (!c) { c = new InkCtx(this); ctxs.set(this, c); }
    return c;
  };
  installTextCanvasRetirement(H.win.document, H.win.MutationObserver);
  const store = new Mem();
  const deps: GoArrowDeps = {
    era: () => 'eol',
    self: () => ({ cell: 0xa9b40019, x: 84, y: 84, headingRadians: 0 }),
    seenOutside: () => false, selected: () => null, object: () => null, findByName: () => [], select: () => {},
    say: () => {}, chat: () => {}, copy: () => {}, storage: () => store, enabled: () => true,
  };
  rt = new GoArrowRuntime(deps);
  ui().setGoArrow(rt);
  await rt.ensureData();
});
afterAll(() => {
  ui().setGoArrow(null);
  H.win.HTMLCanvasElement.prototype.getContext = realGetContext;
  H.teardown();
});

const flush = async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); };
const made = () => textCanvasCounts().tracked;
const backed = () => textCanvasCounts().backed;
const win = () => ui().hudContainer.querySelector('[data-vtank-aux="goarrow"]') as HTMLElement | null;
const redraw = () => ui().vtankWindows.get('goarrow').redraw();
const listBox = (name: string) => win()!.querySelector(`[data-goarrow-list="${name}"]`) as HTMLElement;
const scroller = (name: string) => (listBox(name).querySelector('[data-scroll-key]') ?? listBox(name)) as HTMLElement;
const rows = (name: string) => [...listBox(name).querySelectorAll('[data-goarrow-location]')] as HTMLElement[];
const ids = (name: string) => rows(name).map((r) => Number(r.dataset.goarrowLocation));
const winCanvases = () => win()!.querySelectorAll('canvas').length;
const scrollTo = (name: string, top: number) => { const s = scroller(name); s.scrollTop = top; s.dispatchEvent(new H.win.Event('scroll')); };
const press = (el: Element, o: Record<string, unknown> = {}) => el.dispatchEvent(new H.win.MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true, ...o }));
const inkOf = (c: Element) => (ctxs.get(c)?.ink ?? []).join('');
/** The Search page's results list holds 182 px: 11 rows in view (the last one cut), and the overscan either side. */
const VIEW = 182;
const MAX_ROWS = Math.ceil(VIEW / GOARROW_ROW) + 2 * WINDOWED_ROWS_OVERSCAN + 1;

async function openOnEmptySearch(): Promise<void> {
  if (win()) ui().toggleGoArrowWindow();
  ui().toggleGoArrowWindow();
  const m = rt.model;
  m.setTop('Atlas'); m.setAtlasTab('Search');
  m.searchText = true; m.searchNearby = false; m.searchName = '';
  m.search();
  redraw();
  await flush();
}

describe('GoArrow\'s location lists hold only the rows in view (BUG.goarrow-list-canvas-flood)', () => {
  it('the reported case: an empty Text search matches the era\'s whole database', async () => {
    await openOnEmptySearch();
    expect(rt.locations().length).toBe(4463);
    expect(rt.model.results.length).toBe(4463);
    // The footer still counts every match.
    expect(win()!.querySelector('[data-goarrow-label="4,463 - "]')).not.toBeNull();
  });

  it('holds a bounded number of text canvases for 4,463 results (8,946 before)', async () => {
    await openOnEmptySearch();
    expect(rows('lstSearchResults').length).toBeLessThanOrEqual(MAX_ROWS);
    expect(rows('lstSearchResults').length).toBeGreaterThanOrEqual(Math.ceil(VIEW / GOARROW_ROW));
    expect(rows('lstSearchResults').length).toBe(15);
    expect(winCanvases()).toBe(50);
    // The first rows are the first results, in order, each drawn.
    expect(ids('lstSearchResults')).toEqual(rt.model.results.slice(0, rows('lstSearchResults').length).map((l) => l.id));
    for (const r of rows('lstSearchResults')) {
      const name = r.querySelector('[data-goarrow-cell="name"] canvas')!;
      expect(inkOf(name)).toBe(r.dataset.goarrowName!.replace(/ /g, ''));
      expect(inkOf(r.querySelector('[data-goarrow-cell="coords"] canvas')!)).not.toBe('');
      expect(r.querySelectorAll('[data-icon]').length).toBe(2);
    }
  });

  it('the scroll extent is the whole list\'s, as it was with every row drawn', async () => {
    await openOnEmptySearch();
    const inner = rows('lstSearchResults')[0]!.parentElement!;
    expect(inner.style.height).toBe(`${4463 * GOARROW_ROW}px`);
    expect(inner.parentElement).toBe(scroller('lstSearchResults'));
    // Rows sit where a full list puts them: the spacer above stands for the rows not drawn.
    scrollTo('lstSearchResults', 1000 * GOARROW_ROW);
    const first = Number(rows('lstSearchResults')[0]!.dataset.windowedRow);
    expect((inner.querySelector('[data-windowed-spacer]') as HTMLElement).style.height).toBe(`${first * GOARROW_ROW}px`);
    for (const r of rows('lstSearchResults')) expect(r.style.height).toBe(`${GOARROW_ROW}px`);
  });

  it('a redraw that changes nothing makes no canvas (8,945 before), and the backed peak does not move', async () => {
    await openOnEmptySearch();
    const shown = ids('lstSearchResults');
    const canvases = [...win()!.querySelectorAll('canvas')];
    takeTextCanvasBackedPeak();
    const before = made();
    const held = backed();
    for (let i = 0; i < 5; i++) redraw();
    await flush();
    expect(made() - before).toBe(0);
    expect(takeTextCanvasBackedPeak()).toBe(held);
    expect(backed()).toBe(held);
    expect(ids('lstSearchResults')).toEqual(shown);
    // The same canvases, attached, tagged and still showing their text.
    const now = [...win()!.querySelectorAll('canvas')];
    expect(new Set(now)).toEqual(new Set(canvases));
    for (const c of now) {
      const el = c as HTMLCanvasElement;
      expect(el.isConnected).toBe(true);
      expect(el.dataset.vvsText).toBeDefined();
      expect(inkOf(el)).toBe(el.dataset.acRunText!.replace(/ /g, ''));
      expect(el.style.width).toBe(`${el.width}px`);
    }
  });

  it('scrolling draws the rows that come into view and drops the ones that left: every result is reachable, none twice, none extra', async () => {
    await openOnEmptySearch();
    const results = rt.model.results;
    const seen: number[] = [];
    let most = 0;
    const page = 9 * GOARROW_ROW;
    const end = results.length * GOARROW_ROW - VIEW;
    takeTextCanvasWindow();
    for (let top = 0; ; top = Math.min(end, top + page)) {
      scrollTo('lstSearchResults', top);
      const list = rows('lstSearchResults');
      most = Math.max(most, list.length);
      const firstInView = Math.floor(top / GOARROW_ROW), lastInView = Math.min(results.length - 1, Math.ceil((top + VIEW) / GOARROW_ROW) - 1);
      const idx = list.map((r) => Number(r.dataset.windowedRow));
      // In order, contiguous, and covering everything in view.
      expect(idx).toEqual(Array.from({ length: idx.length }, (_, k) => idx[0]! + k));
      expect(idx[0]).toBeLessThanOrEqual(firstInView);
      expect(idx.at(-1)).toBeGreaterThanOrEqual(lastInView);
      for (const r of list) {
        const i = Number(r.dataset.windowedRow);
        expect(Number(r.dataset.goarrowLocation)).toBe(results[i]!.id);
        expect(inkOf(r.querySelector('[data-goarrow-cell="name"] canvas')!)).toBe(results[i]!.name.replace(/ /g, ''));
        if (i >= firstInView && i <= lastInView && seen.at(-1)! !== i && !(seen.length && i <= seen.at(-1)!)) seen.push(i);
      }
      if (top >= end) break;
    }
    expect(seen).toEqual(results.map((_, i) => i));
    expect(most).toBeLessThanOrEqual(MAX_ROWS);
    await flush();
    // Scrolled the whole list: the canvases of rows that left were retired as they went.
    expect(winCanvases()).toBeLessThanOrEqual(2 * MAX_ROWS + 30);
    const w = takeTextCanvasWindow();
    expect(w.settledPeak).toBeLessThan(backed() + 8926);
    // Back to the top and a far jump: nothing blank.
    scrollTo('lstSearchResults', 0);
    expect(ids('lstSearchResults')[0]).toBe(results[0]!.id);
    scrollTo('lstSearchResults', 3000 * GOARROW_ROW);
    expect(ids('lstSearchResults')).toContain(results[3000]!.id);
    expect(ids('lstSearchResults')).not.toContain(results[0]!.id);
  });

  it('a small scroll keeps the rows that stay: only the entering rows are built', async () => {
    await openOnEmptySearch();
    scrollTo('lstSearchResults', 200 * GOARROW_ROW);
    const before = new Map(rows('lstSearchResults').map((r) => [r.dataset.windowedRow!, r]));
    const m0 = made();
    scrollTo('lstSearchResults', 202 * GOARROW_ROW);
    const after = rows('lstSearchResults');
    expect(made() - m0).toBe(4);
    let same = 0;
    for (const r of after) if (before.get(r.dataset.windowedRow!) === r) same++;
    expect(same).toBe(after.length - 2);
  });

  it('a click deep in the list acts on that row, keeps the scroll, and makes no canvas (8,945 before, on top of the 8,946 held)', async () => {
    await openOnEmptySearch();
    const results = rt.model.results;
    const at = results.findIndex((l, i) => i > 2500 && !!l.coords);
    scrollTo('lstSearchResults', at * GOARROW_ROW);
    await flush();
    const row = rows('lstSearchResults').find((r) => Number(r.dataset.windowedRow) === at)!;
    takeTextCanvasBackedPeak();
    const held = backed();
    const m0 = made();
    press(row.querySelector('[data-goarrow-cell="go"]')!);
    await flush();
    expect(rt.arrowTarget()).toMatchObject({ kind: 'location', name: results[at]!.name });
    expect(scroller('lstSearchResults').scrollTop).toBe(at * GOARROW_ROW);
    expect(ids('lstSearchResults')).toContain(results[at]!.id);
    expect(made() - m0).toBe(0);
    expect(takeTextCanvasBackedPeak()).toBe(held);
    // The name cell opens that location's details (the same click target as before).
    scrollTo('lstSearchResults', at * GOARROW_ROW);
    press(rows('lstSearchResults').find((r) => Number(r.dataset.windowedRow) === at + 1)!.querySelector('[data-goarrow-cell="name"]')!);
    await flush();
    expect(rt.model.selected?.id).toBe(results[at + 1]!.id);
  });

  it('a narrower search covers the whole database and shows from the top of a shorter list', async () => {
    await openOnEmptySearch();
    scrollTo('lstSearchResults', 4000 * GOARROW_ROW);
    rt.model.searchName = 'zzzz-no-such-place';
    rt.model.search(); redraw();
    await flush();
    expect(rows('lstSearchResults').length).toBe(0);
    // A match that sits last in the database's order is found (the search reads every location, not the rows drawn).
    const last = rt.model.locationById(rt.locations().at(-1)!.id)!;
    rt.model.searchName = last.name;
    rt.model.search(); redraw();
    await flush();
    expect(rt.model.results.map((l) => l.id)).toContain(last.id);
    expect(ids('lstSearchResults')).toEqual(rt.model.results.slice(0, MAX_ROWS).map((l) => l.id).slice(0, ids('lstSearchResults').length));
    expect(ids('lstSearchResults').length).toBe(Math.min(rt.model.results.length, ids('lstSearchResults').length));
    expect(ids('lstSearchResults')[0]).toBe(rt.model.results[0]!.id);
    expect(scroller('lstSearchResults').scrollTop).toBe(0);
    const inner = listBox('lstSearchResults').querySelector('[data-windowed-rows]') as HTMLElement;
    expect(inner.style.height).toBe(`${rt.model.results.length * GOARROW_ROW}px`);
  });

  it('switching tabs, closing and reopening, and a rebuilt HUD window all show the rows again', async () => {
    await openOnEmptySearch();
    const first = ids('lstSearchResults');
    rt.model.setAtlasTab('Favorites'); redraw();
    await flush();
    expect(win()!.querySelector('[data-goarrow-list="lstSearchResults"]')).toBeNull();
    expect(winCanvases()).toBeLessThan(30);
    rt.model.setAtlasTab('Search'); redraw();
    await flush();
    expect(ids('lstSearchResults')).toEqual(first);
    for (const c of listBox('lstSearchResults').querySelectorAll('canvas')) expect(inkOf(c)).not.toBe('');
    // Close: nothing of it stays backed. Reopen: the rows again.
    const heldOpen = backed();
    ui().toggleGoArrowWindow();
    await flush();
    expect(win()).toBeNull();
    expect(heldOpen - backed()).toBeGreaterThanOrEqual(2 * first.length);
    ui().toggleGoArrowWindow();
    await flush();
    expect(ids('lstSearchResults')).toEqual(first);
    for (const c of listBox('lstSearchResults').querySelectorAll('canvas')) { expect(inkOf(c)).not.toBe(''); expect((c as HTMLElement).isConnected).toBe(true); }
    // The runtime's own redraw (a `/goarrow` command, the database arriving) is the same path.
    const m0 = made();
    rt.onRedraw!();
    await flush();
    expect(made() - m0).toBe(0);
    expect(ids('lstSearchResults')).toEqual(first);
  });

  it('Favorites and Recent draw through the same list: rows, icons and click targets as before', async () => {
    await openOnEmptySearch();
    const picks = rt.model.results.filter((l) => l.coords).slice(100, 140);
    for (const l of picks) { rt.model.selected = l; rt.model.addFavorite(); }
    rt.model.setAtlasTab('Favorites'); redraw();
    await flush();
    const favs = rt.model.favorites();
    expect(favs.length).toBe(40);
    // 239 px of list: 14 rows in view.
    expect(rows('lstFavorites').length).toBeLessThanOrEqual(Math.ceil(239 / GOARROW_ROW) + 2 * WINDOWED_ROWS_OVERSCAN + 1);
    expect(ids('lstFavorites')).toEqual(favs.slice(0, rows('lstFavorites').length).map((l) => l.id));
    scrollTo('lstFavorites', 40 * GOARROW_ROW - 239);
    expect(ids('lstFavorites').at(-1)).toBe(favs.at(-1)!.id);
    // Ctrl+click on the last row's icon removes that favorite.
    press(rows('lstFavorites').at(-1)!.querySelector('[data-goarrow-cell="icon"]')!, { ctrlKey: true });
    await flush();
    expect(rt.model.favorites().map((l) => l.id)).toEqual(favs.slice(0, -1).map((l) => l.id));
    expect(ids('lstFavorites').at(-1)).toBe(favs.at(-2)!.id);
  });
});

describe('windowedRows / windowedRange', () => {
  it('the range covers the viewport plus the overscan, clamped to the list', () => {
    expect(windowedRange(0, 18, 0, 182)).toEqual({ first: 0, last: 0 });
    expect(windowedRange(3, 18, 0, 182)).toEqual({ first: 0, last: 3 });
    expect(windowedRange(4463, 18, 0, 182, 4)).toEqual({ first: 0, last: 15 });
    expect(windowedRange(4463, 18, 1800, 182, 4)).toEqual({ first: 96, last: 115 });
    // Past the end (a list that got shorter): the last page.
    expect(windowedRange(100, 18, 99999, 182, 4)).toEqual({ first: 85, last: 100 });
    expect(windowedRange(100, 18, Number.NaN, 182, 0)).toEqual({ first: 0, last: 11 });
  });

  it('builds each row once while it stays in view and keeps document order', () => {
    const doc = H.win.document;
    const sc = doc.createElement('div'); const inner = doc.createElement('div');
    sc.appendChild(inner); doc.body.appendChild(sc);
    const built: number[] = [];
    const w = windowedRows({ inner, scroller: sc, count: 500, rowHeight: 10, viewHeight: 50, overscan: 2, row: (i) => { built.push(i); const r = doc.createElement('div'); r.dataset.i = String(i); return r; } });
    expect(w.range()).toEqual({ first: 0, last: 7 });
    sc.scrollTop = 30; sc.dispatchEvent(new H.win.Event('scroll'));
    sc.scrollTop = 10; sc.dispatchEvent(new H.win.Event('scroll'));
    sc.scrollTop = 2000; sc.dispatchEvent(new H.win.Event('scroll'));
    sc.scrollTop = 1990; sc.dispatchEvent(new H.win.Event('scroll'));
    expect([...inner.querySelectorAll('[data-i]')].map((e) => Number((e as HTMLElement).dataset.i))).toEqual([197, 198, 199, 200, 201, 202, 203, 204, 205]);
    // 0-6, then 7-9 entering at 30 (row 0 leaves); back to 10 builds row 0 alone; the jump builds 198-206; one row back builds 197.
    expect(built).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 198, 199, 200, 201, 202, 203, 204, 205, 206, 197]);
    expect(inner.style.height).toBe('5000px');
    sc.remove();
  });
});

describe('renderVvsText inside a rebuild takes back the canvas drawn for the same text', () => {
  it('same text, colour and font: the old canvas; anything different, a slot-owned or a retired one: a new canvas', async () => {
    const doc = H.win.document;
    const host = doc.createElement('div');
    doc.body.appendChild(host);
    const a = renderVvsText('Holtburg', 'rgb(255, 255, 255)');
    const b = renderVvsText('Holtburg', 'rgb(255, 255, 255)');
    const slot = keepVvsText(null, 'Yaraq', 'rgb(255, 255, 255)');
    host.append(a, b, slot);
    await flush();
    const m0 = made();
    const out = rebuildKeepingTextCanvases(host, () => {
      host.innerHTML = '';
      const r = [renderVvsText('Holtburg', 'rgb(255, 255, 255)'), renderVvsText('Holtburg', 'rgb(255, 255, 255)'), renderVvsText('Holtburg', 'rgb(255, 255, 255)'),
        renderVvsText('Holtburg', 'rgb(255, 215, 0)'), renderVvsText('Holtburg', 'rgb(255, 255, 255)', { bold: true }), renderVvsText('Yaraq', 'rgb(255, 255, 255)')];
      host.append(...r);
      return r;
    });
    // Two on offer, each handed over once; the third Holtburg, the gold one, the bold one and the slot's Yaraq are drawn.
    expect(new Set([out[0], out[1]])).toEqual(new Set([a, b]));
    expect(made() - m0).toBe(4);
    expect(out[5]).not.toBe(slot);
    expect(out[0]!.dataset.acRunText).toBe('Holtburg');
    expect(out[0]!.style.display).toBe('block');
    // Outside a rebuild nothing is taken back.
    expect(renderVvsText('Holtburg', 'rgb(255, 255, 255)')).not.toBe(a);
    await flush();
    host.remove();
    await flush();
    // Retired with their tree: a later rebuild draws anew.
    const again = rebuildKeepingTextCanvases(host, () => renderVvsText('Holtburg', 'rgb(255, 255, 255)'));
    expect(out).not.toContain(again);
  });
});

describe('the same shape elsewhere: UB Dungeon Maps\' Search list (637 dungeons at end of retail, two texts a row)', () => {
  it('draws the rows in view, keeps the whole scroll extent, and a search refills under the list\'s own scrollbar', async () => {
    const { UbMaps, UB_DUNGEON_ROW } = await import('../packages/renderer/src/ui/maps/UbMaps.ts');
    const { UbStore } = await import('../packages/renderer/src/agent/ub/ubSettings.ts');
    const { parseMapTable } = await import('../packages/renderer/src/ui/maps/landscapeMapModel.ts');
    const table = parseMapTable((await import('../packages/renderer/src/ui/maps/markers/eol.ts')).default as string);
    expect(table.dungeons.size).toBe(637);
    const mem = new Map<string, string>();
    const store = new UbStore(() => ({ server: 'T', character: 'C' }), () => ({ getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); } }));
    const maps = new UbMaps({
      me: () => null, objects: () => [], dungeonSource: () => ({ cellIds: () => [], cell: () => null }), envCellFlags: () => null, terrain: () => null,
      mapTable: async () => table,
    } as never, ui().ubMapUi(), store);
    ui().setUbMaps(maps);
    maps.toggle('dungeon');
    await flush();
    const w = () => H.container.querySelector('[data-ub-map-window="ubDungeonMaps"]') as HTMLElement;
    const list = () => w().querySelector('[data-ub-map="dungeon-list"]') as HTMLElement;
    const inner = () => list().querySelector('[data-ub-map="dungeon-rows"]') as HTMLElement;
    const drawn = () => [...list().querySelectorAll('[data-ub-dungeon]')] as HTMLElement[];
    const m0 = made();
    (w().querySelector('[data-ub-map-tab="Search"]') as HTMLElement).click();
    await flush();
    const viewH = parseInt(list().style.height, 10);
    const most = Math.ceil(viewH / UB_DUNGEON_ROW) + 2 * WINDOWED_ROWS_OVERSCAN + 1;
    const all = maps.dungeon.dungeonList();
    expect(all.length).toBe(637);
    // 1,274 row canvases before; now the rows in view.
    expect(drawn().length).toBeLessThanOrEqual(most);
    expect(drawn().length).toBeGreaterThanOrEqual(Math.ceil(viewH / UB_DUNGEON_ROW));
    expect(made() - m0).toBeLessThanOrEqual(2 * most + 8);
    expect(drawn().map((r) => r.dataset.ubDungeon)).toEqual(all.slice(0, drawn().length).map(([hex]) => hex));
    expect(inner().style.height).toBe(`${637 * UB_DUNGEON_ROW}px`);
    for (const r of drawn()) expect(r.querySelectorAll('canvas').length).toBe(2);
    // The end of the list is reachable.
    const sc = inner().parentElement!;
    sc.scrollTop = 637 * UB_DUNGEON_ROW - viewH; sc.dispatchEvent(new H.win.Event('scroll'));
    expect(drawn().at(-1)!.dataset.ubDungeon).toBe(all.at(-1)![0]);
    expect(inkOf(drawn().at(-1)!.querySelectorAll('canvas')[1]!)).toBe(all.at(-1)![1].replace(/ /g, ''));
    // A search reads every dungeon (the last one is found from a list scrolled anywhere) and starts at the top.
    const input = w().querySelector('[data-ub-map="search"]') as HTMLInputElement;
    const wrapper = list().querySelector('[data-scroll-key]');
    expect(wrapper).not.toBeNull();
    input.value = all.at(-1)![1]; input.dispatchEvent(new H.win.Event('input'));
    const hits = maps.dungeon.dungeonList();
    expect(hits.map(([hex]) => hex)).toContain(all.at(-1)![0]);
    expect(drawn().map((r) => r.dataset.ubDungeon)).toEqual(hits.slice(0, drawn().length).map(([hex]) => hex));
    expect(drawn().length).toBe(Math.min(hits.length, most, drawn().length));
    expect(drawn().length).toBeGreaterThan(0);
    expect(sc.scrollTop).toBe(0);
    expect(inner().style.height).toBe(`${hits.length * UB_DUNGEON_ROW}px`);
    // The list's scroll wrapper and scrollbar are still the ones the kit made (a refill used to replace them with bare rows).
    expect(list().querySelector('[data-scroll-key]')).toBe(wrapper);
    expect(inner().parentElement).toBe(wrapper);
    // Clearing the search: everything again; the old list's scroll listener is gone (no rows of it come back).
    input.value = ''; input.dispatchEvent(new H.win.Event('input'));
    sc.scrollTop = 100 * UB_DUNGEON_ROW; sc.dispatchEvent(new H.win.Event('scroll'));
    const idx = drawn().map((r) => Number(r.dataset.windowedRow));
    expect(idx).toEqual(Array.from({ length: idx.length }, (_, k) => idx[0]! + k));
    expect(drawn().map((r) => r.dataset.ubDungeon)).toEqual(idx.map((i) => all[i]![0]));
    // A click on a row opens that dungeon's map.
    drawn()[5]!.click();
    await flush();
    expect(w().querySelector('canvas[data-ub-map-canvas="ubDungeonMaps"]')).not.toBeNull();
    maps.toggle('dungeon');
    ui().setUbMaps(null);
  });
});
