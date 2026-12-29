/**
 * BUG.text-canvas-backing-churn (2026-12-20, prod, Chrome on Apple silicon):
 * chrome://gpu logged "Failed to allocate IOSurface of size 7x18 / 115x16 /
 * 364x16 …" by the hundred, the same ordered run four or five times inside
 * 400 ms, and then the GPU process died. Those sizes are the UI's bitmap-font
 * text canvases. Three things made them pile up:
 *  - a label's text is replaced by making a new canvas and dropping the old
 *    one, and panels are rebuilt the same way; a dropped canvas kept its
 *    backing until a garbage collection;
 *  - a font renderer's heal repainted every label of every font, and a 2D
 *    context restore fired one heal per glyph sheet and per tint, dropped
 *    ones included;
 *  - temp canvases (data-URL encodes, the agent's screenshot) were left to GC.
 *
 * Driven here with a happy-dom document and a fake 2D context: how many
 * canvases are made and how many still hold a backing (width > 0) across
 * re-renders of the same and of changing content; a canvas that comes back
 * into the document is drawn again; a canvas only moved is left alone; the
 * heal repaints only the healed font's labels, once per loss.
 */
import { canvasReadbackIsExact, setCanvasReadbackExactForTest } from '../packages/renderer/src/ui/RgbaDataUrl.js';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { ACFont } from '../packages/dat-parser/src/file-types/ACFont.ts';
import { ACFontRenderer } from '../packages/renderer/src/ui/ACFontRenderer.ts';
import {
  installTextCanvasRetirement, noteTextCanvasFrame, releaseCanvas, settleTextCanvases, takeTextCanvasBackedPeak, takeTextCanvasWindow,
  textCanvasCounts, trackTextCanvas, TEXT_CANVAS_BURST_LABEL_FLOOR, TEXT_CANVAS_PEAK_LABEL_FLOOR,
} from '../packages/renderer/src/ui/CanvasBacking.ts';
import { renderVvsText } from '../packages/renderer/src/ui/automation/vvsText.ts';
import { iconRgbaToDataURL } from '../packages/renderer/src/ui/ItemIconComposite.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow();
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'requestAnimationFrame', 'cancelAnimationFrame'] as const;

const ctxOf = new WeakMap<object, FakeCtx>();

/** Pixels kept per canvas; a resize clears them, as a real canvas does. */
class FakeCtx {
  px: Uint8ClampedArray | null = null;
  /** Glyph blits from a source that has ink there, since the last resize. */
  inked = 0;
  private size = '';
  globalCompositeOperation = 'source-over';
  fillStyle = '#000';
  font = '';
  textBaseline = '';
  texts = 0;
  constructor(readonly canvas: { width: number; height: number }) {}
  buf(): Uint8ClampedArray {
    const size = `${this.canvas.width}x${this.canvas.height}`;
    if (!this.px || this.size !== size) { this.px = new Uint8ClampedArray(this.canvas.width * this.canvas.height * 4); this.size = size; this.inked = 0; this.texts = 0; }
    return this.px;
  }
  createImageData(w: number, h: number) { return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }; }
  putImageData(img: { data: Uint8ClampedArray }): void { this.buf().set(img.data); }
  getImageData(x: number, y: number) { const i = (y * this.canvas.width + x) * 4; return { data: this.buf().slice(i, i + 4) }; }
  drawImage(src: object, ...a: number[]): void {
    this.buf();
    const s = ctxOf.get(src);
    if (!s) return;
    if (a.length === 2) { this.buf().set(s.buf()); return; }
    const [sx, sy, sw, sh] = a;
    const b = s.buf();
    for (let y = sy; y < sy + sh; y++) for (let x = sx; x < sx + sw; x++) if (b[(y * s.canvas.width + x) * 4 + 3]) { this.inked++; return; }
  }
  fillRect(): void {}
  scale(): void {}
  measureText(s: string) { return { width: s.length * 5 }; }
  fillText(): void { this.buf(); this.texts++; }
  isContextLost(): boolean { return false; }
}

function testFont(): ACFont {
  const f = new ACFont();
  f.maxCharHeight = 12;
  const glyph = (ch: string, x: number) => ({ unicode: ch.charCodeAt(0), offsetX: x, offsetY: 0, width: 6, height: 10, horizontalOffsetBefore: 0, horizontalOffsetAfter: 0, verticalOffsetBefore: 0 });
  f.charDescs = [glyph('A', 0), glyph('B', 8)];
  f.numCharacters = 2;
  f.foregroundSurfaceDataId = 0x06005ee5;
  return f;
}
function sheetPixels(): Uint8Array {
  const d = new Uint8Array(32 * 16 * 4);
  for (const x0 of [0, 8]) for (let y = 2; y < 8; y++) for (let x = x0 + 1; x < x0 + 5; x++) { const i = (y * 32 + x) * 4; d[i] = d[i + 1] = d[i + 2] = d[i + 3] = 255; }
  return d;
}
function readyFont(): ACFontRenderer {
  const r = new ACFontRenderer(testFont());
  r.initSpritesheet(32, 16, sheetPixels());
  return r;
}

const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};
let savedGetContext: unknown;
let savedCreate: typeof document.createElement;
/** Every canvas made since the last reset, in order. */
let made: HTMLCanvasElement[] = [];
const backed = (list: HTMLCanvasElement[] = made): number => list.filter((c) => c.width > 0 && c.height > 0).length;
const inked = (c: HTMLCanvasElement): number => ctxOf.get(c)?.inked ?? 0;
/** A released canvas holds no pixels (and the fake's draw counts start over, as its pixels do). */
const holdsNothing = (c: HTMLCanvasElement): boolean => c.width === 0 && c.height === 0 && (ctxOf.get(c)?.buf().length ?? 0) === 0;
/** The font's own sheets (the 32 px glyph sheet and its tints), not label canvases. */
const isSheet = (c: HTMLCanvasElement): boolean => c.width === 32;
/** Let the document's MutationObserver deliver. */
/** Waits for the observer's delivery: 5 ms, then (given `until`) on until it holds, up to 2 s. A fixed 5 ms was not
 * enough under a loaded full run. (The 2026-12-21 gate failures with nothing retired at all were not timing: the
 * happy-dom had dropped the observer's callback at a garbage collection, see keepObserverCallbacks in _harness/dom.ts.) */
const delivered = async (until?: () => boolean): Promise<void> => {
  for (let i = 0; i < 400; i++) {
    await new Promise((r) => setTimeout(r, 5));
    if (!until || until()) return;
  }
};

beforeAll(() => {
  installDomGlobals(domWindow, DOM_GLOBALS, saved);
  const g = globalThis as Record<string, unknown>;
  if (typeof g.requestAnimationFrame !== 'function') { g.requestAnimationFrame = () => 0; g.cancelAnimationFrame = () => {}; }
  const proto = domWindow.HTMLCanvasElement.prototype;
  savedGetContext = proto.getContext;
  proto.getContext = function (this: object, id: string) {
    if (id !== '2d') return null;
    let c = ctxOf.get(this);
    if (!c) { c = new FakeCtx(this as never); ctxOf.set(this, c); }
    return c;
  };
  savedCreate = document.createElement;
  const orig = document.createElement.bind(document);
  (document as { createElement: unknown }).createElement = (t: string) => { const el = orig(t); if (t === 'canvas') made.push(el as HTMLCanvasElement); return el; };
});
afterAll(() => {
  (document as { createElement: unknown }).createElement = savedCreate;
  domWindow.HTMLCanvasElement.prototype.getContext = savedGetContext;
  restoreDomGlobals(DOM_GLOBALS, saved);
});

describe('releaseCanvas / settleTextCanvases — a text canvas out of the document holds no backing', () => {
  it('releaseCanvas makes the canvas 0 x 0 and tolerates nothing', () => {
    const c = document.createElement('canvas');
    c.width = 40; c.height = 16;
    releaseCanvas(c);
    expect([c.width, c.height]).toEqual([0, 0]);
    expect(() => releaseCanvas(null)).not.toThrow();
  });

  it('removed: released. Put back: drawn again at the same size with the same glyphs', () => {
    const font = readyFont();
    const c = font.renderTextToCanvas('AB', '#ffffff');
    const size = [c.width, c.height];
    expect(size).toEqual([12, 12]);
    expect(inked(c)).toBe(2);
    document.body.appendChild(c);
    expect(settleTextCanvases([c])).toBe(0);            // in the document, never retired: nothing to do
    const before = textCanvasCounts();
    c.remove();
    expect(settleTextCanvases([c])).toBe(1);
    expect(holdsNothing(c)).toBe(true);
    expect(settleTextCanvases([c])).toBe(0);            // already retired
    document.body.appendChild(c);
    expect(settleTextCanvases([c])).toBe(1);
    expect([c.width, c.height]).toEqual(size);
    expect(inked(c)).toBe(2);
    const after = textCanvasCounts();
    expect(after.retired - before.retired).toBe(1);
    expect(after.revived - before.revived).toBe(1);
    c.remove();
  });

  it('a wrapped run and a scaled, outlined run come back as they were', () => {
    const font = readyFont();
    const wrapped = font.renderWrappedTextToCanvas('AB AB AB', 20, '#ffffff');
    const scaled = font.renderTextToCanvas('AB', '#ffffff', 2, '#000000');
    for (const c of [wrapped, scaled]) {
      const size = [c.width, c.height];
      const ink = inked(c);
      expect(ink).toBeGreaterThan(0);
      document.body.appendChild(c);
      c.remove();
      settleTextCanvases([c]);
      expect(holdsNothing(c)).toBe(true);
      document.body.appendChild(c);
      settleTextCanvases([c]);
      expect([c.width, c.height]).toEqual(size);
      expect(inked(c)).toBe(ink);
      c.remove();
    }
  });

  it('a VVS text canvas (Times New Roman) is retired and drawn again the same way', () => {
    const c = renderVvsText('Monster Range:', 'rgb(255, 255, 255)', { px: 13 });
    const size = [c.width, c.height];
    const texts = ctxOf.get(c)!.texts;
    expect(texts).toBe(13);                              // every letter but the space
    expect(c.style.width).toBe(`${size[0]}px`);
    document.body.appendChild(c);
    c.remove();
    settleTextCanvases([c]);
    expect(holdsNothing(c)).toBe(true);
    document.body.appendChild(c);
    settleTextCanvases([c]);
    expect([c.width, c.height]).toEqual(size);
    expect(ctxOf.get(c)!.texts).toBe(texts);
    c.remove();
  });

  it('every text canvas under a removed subtree is released; other canvases and a subtree only moved are left alone', () => {
    const font = readyFont();
    const panel = document.createElement('div');
    const row = document.createElement('div');
    const a = font.renderTextToCanvas('A', '#ffffff');
    const b = font.renderTextToCanvas('B', '#ffffff');
    const radar = document.createElement('canvas');     // not a text canvas: nobody can redraw it for us
    radar.width = 120; radar.height = 120;
    row.append(a, b);
    panel.append(row, radar);
    document.body.appendChild(panel);

    // Moved: out and straight back in before the observer runs.
    panel.remove();
    document.body.appendChild(panel);
    expect(settleTextCanvases([panel, panel])).toBe(0);
    expect(backed([a, b, radar])).toBe(3);

    panel.remove();
    expect(settleTextCanvases([panel])).toBe(2);
    expect(backed([a, b])).toBe(0);
    expect(radar.width).toBe(120);

    // A canvas that never entered the document is nobody's to retire (UB's map labels are drawn from, never attached).
    const loose = font.renderTextToCanvas('AB', '#ffffff');
    expect(settleTextCanvases([document.createElement('div')])).toBe(0);
    expect(loose.width).toBe(12);
  });

  it('a redraw that throws is reported, not thrown into the observer', () => {
    const c = trackTextCanvas(document.createElement('canvas'), () => { throw new Error('no'); });
    document.body.appendChild(c); c.remove();
    settleTextCanvases([c]);
    document.body.appendChild(c);
    const warn = console.warn; let warned = 0; console.warn = () => { warned++; };
    try { expect(() => settleTextCanvases([c])).not.toThrow(); } finally { console.warn = warn; }
    expect(warned).toBe(1);
    c.remove();
  });
});

describe('installTextCanvasRetirement — label and panel re-renders hold one build of canvases', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let LayoutRenderer: any;
  beforeAll(async () => {
    ({ LayoutRenderer } = await import('../packages/renderer/src/ui/LayoutRenderer.ts'));
    expect(installTextCanvasRetirement(document, domWindow.MutationObserver)).toBe(true);
    expect(installTextCanvasRetirement(document, domWindow.MutationObserver)).toBe(false);   // once per document
  });
  const host = (): HTMLElement => { const el = document.createElement('div'); document.body.appendChild(el); return el; };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const paint = (lr: any, el: HTMLElement, text: string): void => lr['renderTextInto'](el, text, '#ffffff', null);

  it('nothing to watch: no document or no MutationObserver installs nothing', () => {
    expect(installTextCanvasRetirement(undefined, domWindow.MutationObserver)).toBe(false);
    expect(installTextCanvasRetirement({ documentElement: {} }, undefined)).toBe(false);
  });

  it('the observer outlives a garbage collection (tests/_harness/dom.ts keeps the callback happy-dom holds weakly)', async () => {
    const v8 = await import('node:v8');
    const vm = await import('node:vm');
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc') as () => void;
    for (let i = 0; i < 4; i++) { gc(); await new Promise((r) => setTimeout(r, 0)); }
    const el = host();
    const c = trackTextCanvas(document.createElement('canvas'), () => {});
    c.width = 8; c.height = 8;
    el.appendChild(c);
    await delivered();
    el.removeChild(c);
    await delivered(() => c.width === 0);
    expect([c.width, c.height]).toEqual([0, 0]);          // retired by the observer, after the collections
    el.remove();
  });

  // PERF.char-panel-rebuilds: a label painted again with the text it shows keeps its canvas (40 were made).
  it('one label painted 40 times: the same text makes 1 canvas, changing text 40; one left backed either way', async () => {
    const lr = new LayoutRenderer({} as never, {} as never, readyFont());
    const cases: Array<[string[], number]> = [[Array.from({ length: 40 }, () => 'AB'), 1], [Array.from({ length: 40 }, (_, i) => 'AB'.repeat(1 + (i % 5))), 40]];
    for (const [texts, canvasesMade] of cases) {
      const el = host();
      paint(lr, el, 'A');                                 // the colour's tinted sheet is made once, here
      made = [];
      for (const t of texts) paint(lr, el, t);
      expect(made).toHaveLength(canvasesMade);
      await delivered(() => backed() === 1);
      expect(backed()).toBe(1);
      const shown = el.querySelector('.layout-text > canvas') as HTMLCanvasElement;
      expect(shown).toBe(made[canvasesMade - 1]);
      expect(shown.width).toBe(lr.uiFontRenderer.measureText(texts[39]));
      expect(inked(shown)).toBe(texts[39].length);
      el.remove();
    }
  });

  it('a panel of 30 rows rebuilt five times in one burst leaves only the last build backed', async () => {
    const font = readyFont();
    const list = host();
    made = [];
    for (let build = 0; build < 5; build++) {
      list.replaceChildren();
      for (let i = 0; i < 30; i++) {
        const row = document.createElement('div');
        row.append(font.renderTextToCanvas('AB', '#ffffff'), font.renderTextToCanvas('A', '#ffcc00'));
        list.appendChild(row);
      }
    }
    const rowsMade = made.filter((c) => !isSheet(c));
    expect(rowsMade).toHaveLength(300);
    expect(backed(rowsMade)).toBe(300);                   // before the observer runs: every build still backed
    await delivered(() => backed(rowsMade.filter((c) => !c.isConnected)) === 0);
    expect(backed(rowsMade.filter((c) => !c.isConnected))).toBe(0);
    expect(backed(rowsMade.filter((c) => c.isConnected))).toBe(60);
    for (const c of list.querySelectorAll('canvas')) expect(inked(c as HTMLCanvasElement)).toBeGreaterThan(0);

    // The panel closes: nothing of it stays backed. Shown again later (the same nodes), every row draws again.
    list.remove();
    await delivered(() => rowsMade.every(holdsNothing));
    expect(rowsMade.every(holdsNothing)).toBe(true);
    document.body.appendChild(list);
    await delivered(() => [...list.querySelectorAll('canvas')].every((c) => inked(c as HTMLCanvasElement) > 0));
    const rows = [...list.querySelectorAll('canvas')] as HTMLCanvasElement[];
    expect(rows).toHaveLength(60);
    expect(rows.map((c) => c.width)).toEqual(Array.from({ length: 30 }, () => [12, 6]).flat());
    for (const c of rows) expect(inked(c)).toBeGreaterThan(0);
    list.remove();
  });
});

/**
 * TELEM.text-canvas-peak-source — the raw peak counts canvases as they are made, mid-task; the settled peak, the
 * loose count and the owner labels say what it was made of. Real DOM, the real observer.
 */
describe('TELEM.text-canvas-peak-source — settled peak, loose canvases and who owned a burst', () => {
  const LABEL = /^[A-Za-z0-9_#.:-]{1,40}$/;
  /** Text every label below is drawn from: none of it may reach an owner label. */
  const SECRET = 'BABAAB';
  let now = 5_000_000;
  /** The top of the next animation frame, a second on (the loose count is taken at most once a second). */
  const frame = (): void => { now += 1000; noteTextCanvasFrame(now); };
  /** Start a window: everything earlier taken. */
  const fresh = (): { backed: number; loose: number } => {
    frame();
    takeTextCanvasBackedPeak();
    const loose = takeTextCanvasWindow().loose!;
    return { backed: textCanvasCounts().backed, loose };
  };
  const backedIs = (n: number) => (): boolean => textCanvasCounts().backed === n;
  const el = (tag: string, attrs: Record<string, string> = {}, parent?: Element): HTMLElement => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    (parent ?? document.body).appendChild(e);
    return e;
  };
  /** A row as LayoutRenderer leaves one: a text element carrying its text as an attribute, the canvas inside. */
  const row = (font: ACFontRenderer, into: Element): HTMLCanvasElement => {
    const r = document.createElement('div');
    r.setAttribute('data-element-id', '0x1000004a');
    r.setAttribute('data-ac-text', SECRET);
    r.setAttribute('title', SECRET);
    const span = document.createElement('span');
    span.className = 'layout-text';
    span.textContent = SECRET;
    const c = font.renderTextToCanvas(SECRET, '#ffffff');
    span.appendChild(c);
    r.appendChild(span);
    into.appendChild(r);
    return c;
  };
  const fontWithSheet = (): ACFontRenderer => { const f = readyFont(); f.renderTextToCanvas('A', '#ffffff'); return f; }; // the tinted sheet is made here

  beforeAll(() => { installTextCanvasRetirement(document, domWindow.MutationObserver); });

  it('a list rebuilt 100 times inside one task: a large raw peak, a small settled peak, and the burst names the list', async () => {
    const font = fontWithSheet();
    const hud = el('div', { id: 'hud-chat' });
    const list = el('div', { class: 'spew-item extra' }, hud);
    const base = fresh();
    for (let build = 0; build < 100; build++) {
      list.replaceChildren();
      for (let i = 0; i < 10; i++) row(font, list);
    }
    expect(textCanvasCounts().backedPeak).toBe(base.backed + 1000);      // counted as made, mid-task
    await delivered(backedIs(base.backed + 10));
    frame();
    expect(takeTextCanvasBackedPeak()).toBe(base.backed + 1000);
    const w = takeTextCanvasWindow();
    expect(w).toMatchObject({ settledPeak: base.backed + 10, loose: base.loose, loosePeak: base.loose, burst: 990, peakAt: null });
    expect(w.burstAt).toBe('#hud-chat:e0x1000004a');
    expect(w.burstAt).toMatch(LABEL);
    expect(w.burstAt).not.toContain(SECRET);
    hud.remove();
    await delivered(backedIs(base.backed));
    expect(textCanvasCounts().backed).toBe(base.backed);
  });

  it('canvases left in the document across frames: the settled peak equals the raw peak', async () => {
    const font = fontWithSheet();
    const panel = el('div', { 'data-panel': '0x21000031' });
    const base = fresh();
    for (let i = 0; i < 40; i++) row(font, panel);
    frame();
    expect(takeTextCanvasBackedPeak()).toBe(base.backed + 40);
    expect(takeTextCanvasWindow()).toMatchObject({ settledPeak: base.backed + 40, loose: base.loose, burst: 0, burstAt: null });
    // The next window starts from what is held now; a burst below the floor carries its count and no label.
    const few = TEXT_CANVAS_BURST_LABEL_FLOOR - 1;
    for (const r of [...panel.children].slice(0, few)) r.remove();
    await delivered(backedIs(base.backed + 40 - few));
    const w = takeTextCanvasWindow();
    expect(w).toMatchObject({ settledPeak: base.backed + 40, burstAt: null });
    expect(w.burst).toBeGreaterThan(0);
    expect(w.burst).toBeLessThanOrEqual(few);
    expect(takeTextCanvasWindow()).toMatchObject({ settledPeak: base.backed + 40 - few, burst: 0, burstAt: null });
    panel.remove();
    await delivered(backedIs(base.backed));
    expect(takeTextCanvasWindow()).toMatchObject({ burst: 40 - few, burstAt: null });
  });

  it('a canvas made and never attached is loose; attached, or retired, it is not', async () => {
    const font = fontWithSheet();
    const base = fresh();
    const loose = Array.from({ length: 5 }, () => font.renderTextToCanvas(SECRET, '#ffffff'));
    const offscreen = document.createElement('div');       // a panel built and kept out of the document
    for (let i = 0; i < 3; i++) row(font, offscreen);
    frame();
    expect(takeTextCanvasWindow()).toMatchObject({ loose: base.loose + 8, loosePeak: base.loose + 8, settledPeak: base.backed + 8 });
    // Two are attached, and the panel goes into the document: none of those is loose any more.
    const host = el('div', { id: 'game-hud' });
    host.append(loose[0], loose[1], offscreen);
    frame();
    expect(takeTextCanvasWindow()).toMatchObject({ loose: base.loose + 3, loosePeak: base.loose + 8 });
    // One leaves the document again: the observer retires it, so it is not loose either.
    loose[0].remove();
    await delivered(() => holdsNothing(loose[0]));
    frame();
    expect(takeTextCanvasWindow()).toMatchObject({ loose: base.loose + 3, loosePeak: base.loose + 3 });
    // The other three are let go without ever being attached: retired by hand here (in the page, a collection).
    expect(settleTextCanvases(loose.slice(2))).toBe(3);
    expect(takeTextCanvasWindow().loose).toBe(base.loose);
    host.remove();
    await delivered(backedIs(base.backed));
    expect(textCanvasCounts().backed).toBe(base.backed);
  });

  it('a settled peak past the floor names who holds most of the canvases: a window, or "loose"', async () => {
    const font = fontWithSheet();
    const base = fresh();
    const n = TEXT_CANVAS_PEAK_LABEL_FLOOR + 40;
    // An automation window with n lines of VVS text, beside a small panel.
    const win = el('div', { 'data-automation-panel': '1' });
    const body = el('div', { style: 'position:absolute' }, win);
    for (let i = 0; i < n; i++) body.appendChild(renderVvsText(SECRET));
    const small = el('div', { 'data-layout-id': '0x21000024' });
    for (let i = 0; i < 20; i++) row(font, small);
    frame();
    const w = takeTextCanvasWindow();
    expect(w.settledPeak).toBe(base.backed + n + 20);
    expect(w.peakAt).toBe('automation-panel:vvs-text');
    expect(w.peakAt).toMatch(LABEL);
    // Taken: no label until a new peak passes the floor again.
    frame();
    expect(takeTextCanvasWindow()).toMatchObject({ settledPeak: base.backed + n + 20, peakAt: null });
    win.remove();
    await delivered(backedIs(base.backed + 20));
    expect(takeTextCanvasWindow()).toMatchObject({ burst: n, burstAt: 'automation-panel:vvs-text', peakAt: null });

    // Most of them out of the document: the holder is "loose".
    const kept = Array.from({ length: base.backed + n }, () => renderVvsText(SECRET));
    frame();
    expect(takeTextCanvasWindow()).toMatchObject({ loose: base.loose + kept.length, peakAt: 'loose' });
    expect(settleTextCanvases(kept)).toBe(kept.length);
    small.remove();
    await delivered(backedIs(base.backed));
    expect(textCanvasCounts().backed).toBe(base.backed);
  });

  it('labels come from ids, layout ids, attribute names and classes: a long id is cut, odd characters are replaced, text is never read', async () => {
    const font = fontWithSheet();
    const base = fresh();
    const per = TEXT_CANVAS_BURST_LABEL_FLOOR;
    const cases: Array<[HTMLElement, HTMLElement, string | null]> = [];
    const add = (outer: Record<string, string>, inner: Record<string, string>, label: string | null): void => {
      const o = el('div', outer);
      const i = el('div', inner, o);
      for (let k = 0; k < per; k++) {
        const s = document.createElement('span');
        s.textContent = SECRET;
        s.setAttribute('data-ac-text', SECRET);
        s.appendChild(font.renderTextToCanvas(SECRET, '#ffffff'));
        i.appendChild(s);
      }
      cases.push([o, i, label]);
    };
    add({ id: 'x'.repeat(60) }, {}, `#${'x'.repeat(39)}`);
    add({ id: 'odd id/with "things"' }, { class: 'char-slot' }, '#odd_id_with__things_:.char-slot');
    add({ 'data-panel': '0x21000033' }, { 'data-vcs': SECRET }, 'p0x21000033:vcs');
    add({ 'data-layout-id': '0x2100002b' }, { 'data-element-id': '0x10000205', class: 'options-list-row' }, 'l0x2100002b:e0x10000205');
    add({}, { class: 'layout-text ac-book-menu-row' }, '.ac-book-menu-row');
    add({ 'data-vtank-aux': 'history' }, { 'data-vtank': SECRET }, 'vtank-aux-history:vtank');
    add({ 'data-floaty-chat': '2', 'data-ac-chat-text': SECRET }, {}, 'floaty-chat-2');
    add({ 'data-vtank-window': '1' }, { 'data-element-id': '0x10000048' }, 'vtank-window:e0x10000048');
    add({ title: SECRET }, { 'aria-label': SECRET }, null);
    frame();
    takeTextCanvasWindow();
    let left = cases.length;
    for (const [outer, inner, label] of cases) {
      inner.replaceChildren();                             // the lines leave; their parent stays in the document
      left--;
      await delivered(backedIs(base.backed + left * per));
      const w = takeTextCanvasWindow();
      expect(w.burst, String(label)).toBe(per);
      expect(w.burstAt, String(label)).toBe(label);
      if (w.burstAt) { expect(w.burstAt).toMatch(LABEL); expect(w.burstAt).not.toContain(SECRET); }
      outer.remove();
    }
    expect(textCanvasCounts().backed).toBe(base.backed);
  });
});

describe('heals — one repaint per lost font, only that font\'s labels', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let LayoutRenderer: any;
  beforeAll(async () => { ({ LayoutRenderer } = await import('../packages/renderer/src/ui/LayoutRenderer.ts')); });
  const host = (): HTMLElement => { const el = document.createElement('div'); document.body.appendChild(el); return el; };
  const shown = (el: HTMLElement): HTMLCanvasElement => el.querySelector('.layout-text > canvas') as HTMLCanvasElement;

  it('a restore on the sheet and on each tint heals once; dropped sheets are released and say nothing more', () => {
    made = [];
    const font = readyFont();
    const sheet = made[0];
    const heals: number[] = [];
    font.onHeal(() => heals.push(1));
    font.renderTextToCanvas('A', '#ff0000');
    font.renderTextToCanvas('A', '#00ff00');
    font.renderTextToCanvas('A', '#0000ff');
    // sheet, then per colour: the label canvas and the colour's tinted sheet.
    const tints = made.filter((c) => c !== sheet && c.width === 32);
    expect(tints).toHaveLength(3);
    const saved = ACFontRenderer.rebuildIntervalMs;
    try {
      for (const c of [sheet, ...tints]) c.dispatchEvent(new domWindow.Event('contextrestored'));
    } finally { ACFontRenderer.rebuildIntervalMs = saved; }
    expect(heals).toHaveLength(1);
    expect(backed([sheet, ...tints])).toBe(0);
    expect(font.isReady).toBe(true);
    // A late contextlost from a dropped tint does not take the rebuilt sheet down.
    tints[0].dispatchEvent(new domWindow.Event('contextlost'));
    expect(font.needsRebuild).toBe(false);
  });

  it('the tint cache gives an evicted tint\'s backing back', () => {
    made = [];
    const font = readyFont();
    for (let i = 0; i < 60; i++) font.renderTextToCanvas('A', `#0000${i.toString(16).padStart(2, '0')}`);
    const tints = made.slice(1).filter((c) => c.width === 32 || c.width === 0);
    expect(tints.filter((c) => c.width === 32)).toHaveLength(48);
    expect(tints.filter((c) => c.width === 0)).toHaveLength(12);
  });

  it('a heal of one font repaints its labels and leaves the other font\'s canvases in place', () => {
    const ui = readyFont();
    const big = readyFont();
    const lr = new LayoutRenderer({} as never, {} as never, ui);
    lr.setFontResolver((did: number) => (did === 0x40000001 ? big : null));
    const bigDesc = { properties: new Map([[26, { valueDataFile: 0x40000001 }]]) };
    const a = host(); const b = host(); const c = host();
    lr['renderTextInto'](a, 'AB', '#ffffff', null);
    lr['renderTextInto'](b, 'BA', '#ffffff', null);
    lr['renderTextInto'](c, 'AB', '#ffffff', bigDesc);
    const before = [shown(a), shown(b), shown(c)];
    expect(before[2].dataset.acFont).toBe('40000001');
    // Called with no heal behind it (the font's sheets are as they were), the repaint of the big font's label
    // lays it out again and keeps its canvas (PERF.char-panel-rebuilds); the real heal below draws a new one.
    expect(lr.repaintAllLabels(big)).toBe(1);
    expect(shown(a)).toBe(before[0]);
    expect(shown(b)).toBe(before[1]);
    expect(shown(c)).toBe(before[2]);
    expect(inked(shown(c))).toBe(2);
    expect(lr.repaintAllLabels(ui)).toBe(2);
    expect(shown(c).dataset.acFont).toBe('40000001');
    // The real path: the big font's sheet loses its context and comes back.
    made = [];
    const again = [shown(a), shown(b), shown(c)];
    (big as unknown as { spritesheetCanvas: HTMLCanvasElement }).spritesheetCanvas.dispatchEvent(new domWindow.Event('contextrestored'));
    expect(shown(a)).toBe(again[0]);
    expect(shown(b)).toBe(again[1]);
    expect(shown(c)).not.toBe(again[2]);
    expect(inked(shown(c))).toBe(2);
    // Unscoped (a new UI font handed over) still repaints every label.
    expect(lr.repaintAllLabels()).toBe(3);
    for (const el of [a, b, c]) el.remove();
  });

  it('a label that fell back while its font was blank is repainted by that font\'s heal', () => {
    const ui = readyFont();
    const big = new ACFontRenderer(testFont());           // no sheet yet: not ready
    const lr = new LayoutRenderer({} as never, {} as never, ui);
    lr.setFontResolver((did: number) => (did === 0x40000001 ? big : null));
    const el = host();
    lr['renderTextInto'](el, 'AB', '#ffffff', { properties: new Map([[26, { valueDataFile: 0x40000001 }]]) });
    expect(shown(el).dataset.acFont).toBe('40000000');     // drawn with the UI font meanwhile
    expect(lr.repaintAllLabels(big)).toBe(1);              // the font it asked for
    expect(lr.repaintAllLabels(ui)).toBe(1);               // and the font that drew it
    el.remove();
  });
});

describe('temp canvases give their backing back', () => {
  it('a data-URL encode releases its canvas', () => {
    made = [];
    (domWindow.HTMLCanvasElement.prototype as { toDataURL: unknown }).toDataURL = function () { return 'data:image/png;base64,AA'; };
    // The one-off read-back probe (BUG.fingerprint-resist-ui-art) makes its own canvas, and gives it back.
    setCanvasReadbackExactForTest(null);
    canvasReadbackIsExact();
    expect(backed()).toBe(0);
    setCanvasReadbackExactForTest(true);
    made = [];
    expect(iconRgbaToDataURL({ width: 32, height: 32, data: new Uint8ClampedArray(32 * 32 * 4) } as never)).toBe('data:image/png;base64,AA');
    expect(made).toHaveLength(1);
    expect(backed()).toBe(0);
    const font = readyFont();
    made = [];
    expect(font.renderTextToDataURL('AB', '#ffffff')).toBe('data:image/png;base64,AA');
    expect(made.filter((c) => c.width === 12)).toHaveLength(0);   // the label canvas is released (its tint stays cached)
    setCanvasReadbackExactForTest(null);
  });
});
