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
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { ACFont } from '../packages/dat-parser/src/file-types/ACFont.ts';
import { ACFontRenderer } from '../packages/renderer/src/ui/ACFontRenderer.ts';
import {
  installTextCanvasRetirement, releaseCanvas, settleTextCanvases, textCanvasCounts, trackTextCanvas,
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
const delivered = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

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

  it('one label painted 40 times, same text then changing text: 40 canvases made each way, one left backed', async () => {
    const lr = new LayoutRenderer({} as never, {} as never, readyFont());
    for (const texts of [Array.from({ length: 40 }, () => 'AB'), Array.from({ length: 40 }, (_, i) => 'AB'.repeat(1 + (i % 5)))]) {
      const el = host();
      paint(lr, el, 'A');                                 // the colour's tinted sheet is made once, here
      made = [];
      for (const t of texts) paint(lr, el, t);
      expect(made).toHaveLength(40);
      await delivered();
      expect(backed()).toBe(1);
      const shown = el.querySelector('.layout-text > canvas') as HTMLCanvasElement;
      expect(shown).toBe(made[39]);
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
    await delivered();
    expect(backed(rowsMade.filter((c) => !c.isConnected))).toBe(0);
    expect(backed(rowsMade.filter((c) => c.isConnected))).toBe(60);
    for (const c of list.querySelectorAll('canvas')) expect(inked(c as HTMLCanvasElement)).toBeGreaterThan(0);

    // The panel closes: nothing of it stays backed. Shown again later (the same nodes), every row draws again.
    list.remove();
    await delivered();
    expect(rowsMade.every(holdsNothing)).toBe(true);
    document.body.appendChild(list);
    await delivered();
    const rows = [...list.querySelectorAll('canvas')] as HTMLCanvasElement[];
    expect(rows).toHaveLength(60);
    expect(rows.map((c) => c.width)).toEqual(Array.from({ length: 30 }, () => [12, 6]).flat());
    for (const c of rows) expect(inked(c)).toBeGreaterThan(0);
    list.remove();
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
    expect(lr.repaintAllLabels(big)).toBe(1);
    expect(shown(a)).toBe(before[0]);
    expect(shown(b)).toBe(before[1]);
    expect(shown(c)).not.toBe(before[2]);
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
    expect(iconRgbaToDataURL({ width: 32, height: 32, data: new Uint8ClampedArray(32 * 32 * 4) } as never)).toBe('data:image/png;base64,AA');
    expect(made).toHaveLength(1);
    expect(backed()).toBe(0);
    const font = readyFont();
    made = [];
    expect(font.renderTextToDataURL('AB', '#ffffff')).toBe('data:image/png;base64,AA');
    expect(made.filter((c) => c.width === 12)).toHaveLength(0);   // the label canvas is released (its tint stays cached)
  });
});
