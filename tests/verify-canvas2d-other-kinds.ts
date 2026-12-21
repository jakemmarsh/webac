/**
 * AUDIT.canvas2d-other-kinds (2026-12-21) — BUG.text-canvas-backing-churn's fix covered the DAT-font text
 * canvases only. The other kept 2D canvases had the same shape: made per examine / panel open / chargen
 * click / changed nametag line, then dropped to the garbage collector still holding a backing (on Chrome
 * for macOS, a GPU surface each).
 *
 * Driven here with a happy-dom document, its MutationObserver and a fake 2D context that keeps pixels:
 *  - a view canvas (CanvasBacking trackViewCanvas) is released when it leaves the document and comes back
 *    at its size with the same pixels; one only moved is left alone; a restored context redraws it;
 *  - a panel opened 30 times holds one view canvas, not 30;
 *  - the view counters are apart from the text counters;
 *  - a nametag line that changes 40 times holds one canvas; the shown line's canvas keeps its pixels;
 *  - the UB map label cache releases what it evicts and draws its labels again after a 2D context loss;
 *  - the go-arrow closes a replaced sheet picture, and never the one in use.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as THREE from 'three';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import {
  canvasContextEvent, installTextCanvasRetirement, releaseCanvas, settleTextCanvases, textCanvasCounts,
  trackTextCanvas, trackViewCanvas, viewCanvasCounts, noteTextCanvasCollected,
} from '../packages/renderer/src/ui/CanvasBacking.ts';
import { NametagOverlay, nametagTextCanvas, nametagTextureFromCanvas } from '../packages/renderer/src/scene/Nametags.ts';
import { UbMaps } from '../packages/renderer/src/ui/maps/UbMaps.ts';
import { ArrowHud, type ArrowHudHost, type ArrowHudSettings } from '../packages/renderer/src/ui/goarrow/ArrowHud.ts';
import { GOARROW_DEFAULT_SETTINGS } from '../packages/shared/src/goarrow/index.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow();
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'requestAnimationFrame', 'cancelAnimationFrame'] as const;

const ctxOf = new WeakMap<object, FakeCtx>();

/** Pixels kept per canvas; a resize (same size or not) clears them, as a real canvas does. */
class FakeCtx {
  private px: Uint8ClampedArray | null = null;
  private size = '';
  font = '';
  textBaseline = '';
  fillStyle = '#000';
  strokeStyle = '#000';
  lineWidth = 1;
  constructor(readonly canvas: { width: number; height: number }) {}
  buf(): Uint8ClampedArray {
    const size = `${this.canvas.width}x${this.canvas.height}`;
    if (!this.px || this.size !== size) { this.px = new Uint8ClampedArray(this.canvas.width * this.canvas.height * 4); this.size = size; }
    return this.px;
  }
  createImageData(w: number, h: number) { return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }; }
  putImageData(img: { data: Uint8ClampedArray }): void { this.buf().set(img.data); }
  measureText(s: string) { return { width: s.length * 20 }; }
  /** Ink that depends on the text and the colour, so two draws of the same line can be compared. */
  fillText(s: string): void {
    const b = this.buf();
    const seed = [...`${this.fillStyle}|${s}`].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) & 0xff, 7);
    for (let i = 0; i < b.length; i += 4) b[i] = b[i + 3] = (seed + i) & 0xff || 1;
  }
  clearRect(): void { this.buf().fill(0); }
  drawImage(): void {}
  save(): void {}
  restore(): void {}
  isContextLost(): boolean { return false; }
}

const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};
let savedGetContext: unknown;
let savedCreate: typeof document.createElement;
let made: HTMLCanvasElement[] = [];
const isBacked = (c: { width: number; height: number }): boolean => c.width > 0 && c.height > 0;
const backedOf = (list: HTMLCanvasElement[]): number => list.filter(isBacked).length;
const pixels = (c: object): number[] => [...(ctxOf.get(c)?.buf() ?? [])];
/** Waits for the observer's delivery (see verify-text-canvas-retirement.ts). */
const delivered = async (until?: () => boolean): Promise<void> => {
  for (let i = 0; i < 400; i++) {
    await new Promise((r) => setTimeout(r, 5));
    if (!until || until()) return;
  }
};

/** A view canvas of `w` x `h` whose one draw function fills it with a pattern of `seed`. */
function view(w: number, h: number, seed: number): { c: HTMLCanvasElement; draws: () => number } {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  let n = 0;
  const draw = (): void => {
    n++;
    const ctx = c.getContext('2d') as unknown as FakeCtx;
    const img = ctx.createImageData(c.width, c.height);
    for (let i = 0; i < img.data.length; i++) img.data[i] = (seed + i * 7) & 0xff;
    ctx.putImageData(img);
  };
  draw();
  trackViewCanvas(c, draw);
  return { c, draws: () => n };
}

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

describe('trackViewCanvas — a kept canvas that is not text', () => {
  it('out of the document: released. Back in: its size, one redraw, the same pixels', () => {
    const { c, draws } = view(300, 265, 3);
    const first = pixels(c);
    expect(first.some((v) => v !== 0)).toBe(true);
    document.body.appendChild(c);
    expect(settleTextCanvases([c])).toBe(0);     // shown, never retired: left alone
    expect(draws()).toBe(1);
    const before = viewCanvasCounts();
    c.remove();
    expect(settleTextCanvases([c])).toBe(1);
    expect([c.width, c.height]).toEqual([0, 0]);
    expect(viewCanvasCounts()).toMatchObject({ retired: before.retired + 1, backed: before.backed - 1 });
    expect(settleTextCanvases([c])).toBe(0);     // already retired
    document.body.appendChild(c);
    expect(settleTextCanvases([c])).toBe(1);
    expect([c.width, c.height]).toEqual([300, 265]);
    expect(draws()).toBe(2);
    expect(pixels(c)).toEqual(first);
    expect(viewCanvasCounts()).toMatchObject({ revived: before.revived + 1, backed: before.backed });
    c.remove();
    settleTextCanvases([c]);
  });

  it('the other direction: a view only moved keeps its pixels and is not redrawn; one still shown is never released', () => {
    const { c, draws } = view(120, 18, 9);
    const first = pixels(c);
    const a = document.createElement('div'), b = document.createElement('div');
    document.body.append(a, b);
    a.appendChild(c);
    b.appendChild(c);                             // removed from a, added to b: in the document now
    expect(settleTextCanvases([c, c])).toBe(0);
    expect([c.width, c.height]).toEqual([120, 18]);
    expect(draws()).toBe(1);
    expect(pixels(c)).toEqual(first);
    a.remove(); b.remove();
    settleTextCanvases([b]);
    expect(isBacked(c)).toBe(false);
  });

  it('its counters are not the text canvases\'', () => {
    const text0 = textCanvasCounts(), view0 = viewCanvasCounts();
    const { c } = view(10, 10, 1);
    expect(textCanvasCounts()).toEqual(text0);
    expect(viewCanvasCounts()).toMatchObject({ tracked: view0.tracked + 1, backed: view0.backed + 1 });
    const t = document.createElement('canvas');
    t.width = 8; t.height = 8;
    trackTextCanvas(t, () => {});
    expect(viewCanvasCounts().backed).toBe(view0.backed + 1);
    expect(textCanvasCounts().backed).toBe(text0.backed + 1);
    releaseCanvas(t);
    releaseCanvas(c);
    expect(textCanvasCounts().backed).toBe(text0.backed);
    expect(viewCanvasCounts().backed).toBe(view0.backed);
  });

  it('releaseCanvas on a registered canvas counts it out once, and it is drawn again if it comes back', () => {
    const { c, draws } = view(64, 32, 5);
    const first = pixels(c);
    const before = viewCanvasCounts();
    releaseCanvas(c);
    releaseCanvas(c);
    expect(viewCanvasCounts()).toMatchObject({ retired: before.retired + 1, backed: before.backed - 1 });
    expect(settleTextCanvases([c])).toBe(0);     // out of the document and already retired: not counted twice
    expect(viewCanvasCounts().retired).toBe(before.retired + 1);
    document.body.appendChild(c);
    expect(settleTextCanvases([c])).toBe(1);
    expect([c.width, c.height]).toEqual([64, 32]);
    expect(draws()).toBe(2);
    expect(pixels(c)).toEqual(first);
    c.remove();
    settleTextCanvases([c]);
  });

  it('registered again while released and still 0 x 0 (a render asked of a closed view): stays retired, then revives whole', () => {
    const { c, draws } = view(204, 440, 2);
    const before = viewCanvasCounts();
    releaseCanvas(c);
    trackViewCanvas(c, () => {});                 // the owner's render registers on every call
    expect(viewCanvasCounts().backed).toBe(before.backed - 1);
    expect(isBacked(c)).toBe(false);
    let again = 0;
    trackViewCanvas(c, () => { again++; });
    document.body.appendChild(c);
    expect(settleTextCanvases([c])).toBe(1);
    expect([c.width, c.height, again, draws()]).toEqual([204, 440, 1, 1]);
    c.remove();
    settleTextCanvases([c]);
  });

  it('a collected view canvas is counted out as a view, a text canvas as text', () => {
    const { c } = view(4, 4, 1);
    const v = viewCanvasCounts().backed, t = textCanvasCounts().backed;
    noteTextCanvasCollected({ retired: false, text: false });
    expect([viewCanvasCounts().backed, textCanvasCounts().backed]).toEqual([v - 1, t]);
    releaseCanvas(c);
    // (the counter is now one low for `c`, which this test made and no other reads: the checks below take deltas)
  });

  it('its restored 2D context redraws it in place: same size, same pixels, once', () => {
    const { c, draws } = view(257, 267, 11);
    const first = pixels(c);
    document.body.appendChild(c);
    canvasContextEvent('contextlost', c);
    ctxOf.get(c)!.clearRect();
    expect(pixels(c).every((v) => v === 0)).toBe(true);
    expect(canvasContextEvent('contextrestored', c)).toBe(true);
    expect(canvasContextEvent('contextrestored', c)).toBe(false);
    expect(draws()).toBe(2);
    expect([c.width, c.height]).toEqual([257, 267]);
    expect(pixels(c)).toEqual(first);
    c.remove();
    settleTextCanvases([c]);
  });
});

describe('the document observer settles view canvases as it does text', () => {
  it('a panel opened 30 times with a new view each time holds one view canvas, and the open one keeps its pixels', async () => {
    expect(installTextCanvasRetirement(document, domWindow.MutationObserver)).toBe(true);
    const host = document.createElement('div');
    document.body.appendChild(host);
    await delivered();
    made = [];
    const before = viewCanvasCounts();
    let last: HTMLCanvasElement | null = null;
    let lastPixels: number[] = [];
    for (let i = 0; i < 30; i++) {
      const panel = document.createElement('div');
      const { c } = view(300, 265, i);
      panel.appendChild(c);
      host.replaceChildren(panel);                // the next examine / the reopened panel replaces the last
      last = c;
      lastPixels = pixels(c);
    }
    await delivered(() => backedOf(made) === 1);
    expect(made).toHaveLength(30);
    expect(backedOf(made)).toBe(1);
    expect(isBacked(last!)).toBe(true);
    expect(pixels(last!)).toEqual(lastPixels);
    expect(viewCanvasCounts().backed - before.backed).toBe(1);
    host.replaceChildren();                       // closed
    await delivered(() => backedOf(made) === 0);
    expect(backedOf(made)).toBe(0);
    expect(viewCanvasCounts().backed).toBe(before.backed);
    host.remove();
  });
});

describe('nametags — a replaced line\'s canvas is released with its texture', () => {
  const entry = (guid: number, tag: string, ticker: string | null = null) => ({
    guid, type: 'Monster' as const, tag, ticker, lift: 2, dist: 1,
    display: { enabled: true, tagColor: -65536, tagSize: 0.15, tickerColor: -16711936, tickerSize: 0.1 },
  });
  const overlay = () => new NametagOverlay(new THREE.Scene(), (text, css) => {
    const canvas = nametagTextCanvas(text, css);
    return canvas ? nametagTextureFromCanvas(canvas) : null;
  });

  it('the canvas keeps its pixels while its texture lives and is 0 x 0 once the texture is disposed', () => {
    const canvas = nametagTextCanvas('Drudge Skulker', '#ff0000')!;
    const size = [canvas.width, canvas.height];
    const ink = pixels(canvas);
    const t = nametagTextureFromCanvas(canvas);
    expect([t.width, t.height]).toEqual(size);
    expect(t.texture.image).toBe(canvas);
    expect([canvas.width, canvas.height]).toEqual(size);
    expect(pixels(canvas)).toEqual(ink);
    t.texture.dispose();
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
    expect([t.width, t.height]).toEqual(size);    // the sprite's aspect was read before
  });

  it('a ticker that changes 40 times holds two canvases (tag + ticker), and the shown ones are whole', () => {
    made = [];
    const o = overlay();
    for (let hp = 100; hp > 60; hp--) o.setTags([entry(1, 'Drudge Skulker', `${hp}%`)]);
    expect(made).toHaveLength(41);                // one tag line, forty ticker lines
    expect(backedOf(made)).toBe(2);
    const s = o.spritesOf(1)!;
    for (const sprite of [s.tag, s.ticker]) {
      const c = sprite.material.map!.image as HTMLCanvasElement;
      expect(isBacked(c)).toBe(true);
      expect(pixels(c).some((v) => v !== 0)).toBe(true);
    }
    // Drawn the same as a fresh line of the same text and colour.
    const fresh = nametagTextCanvas('61%', '#00ff00')!;
    const shown = s.ticker.material.map!.image as HTMLCanvasElement;
    expect([shown.width, shown.height]).toEqual([fresh.width, fresh.height]);
    expect(pixels(shown)).toEqual(pixels(fresh));
    releaseCanvas(fresh);
    // Unchanged text draws nothing and releases nothing.
    const draws = o.textureDraws;
    o.setTags([entry(1, 'Drudge Skulker', '61%')]);
    expect(o.textureDraws).toBe(draws);
    expect(backedOf(made)).toBe(2);
  });

  it('a tag that goes away, and clear(), release theirs', () => {
    made = [];
    const o = overlay();
    o.setTags([entry(1, 'A', 'x'), entry(2, 'B', 'y')]);
    expect(backedOf(made)).toBe(4);
    o.setTags([entry(2, 'B', 'y')]);
    expect(backedOf(made)).toBe(2);
    o.clear();
    expect(backedOf(made)).toBe(0);
    o.dispose();
  });
});

describe('UB map labels — the cache releases what it drops', () => {
  const maps = () => new UbMaps({} as never, {
    textCanvas: (text: string, color: string) => {
      const c = document.createElement('canvas');
      c.width = 10 + text.length; c.height = 13;
      (c.getContext('2d') as unknown as FakeCtx).fillStyle = color;
      (c.getContext('2d') as unknown as FakeCtx).fillText(text);
      return c;
    },
  } as never, { num: () => 0, bool: () => false } as never);

  it('a label is drawn once and handed back whole each time', () => {
    made = [];
    const m = maps();
    const a = m.text('Holtburg', 'rgb(255, 255, 255)')!;
    const ink = pixels(a);
    expect(m.text('Holtburg', 'rgb(255, 255, 255)')).toBe(a);
    expect(m.text('Holtburg', 'rgb(0, 0, 0)')).not.toBe(a);
    expect(made).toHaveLength(2);
    expect(pixels(a)).toEqual(ink);
    expect(isBacked(a)).toBe(true);
  });

  it('1500 distinct labels: never more than 601 cached or backed, and the one just asked for is whole', () => {
    made = [];
    const m = maps();
    let peak = 0;
    for (let i = 0; i < 1500; i++) {
      const c = m.text(`label ${i}`, 'rgb(255, 255, 255)')!;
      expect(isBacked(c)).toBe(true);
      peak = Math.max(peak, backedOf(made));
    }
    expect(made).toHaveLength(1500);
    expect(m.cachedTexts).toBeLessThanOrEqual(601);
    expect(peak).toBeLessThanOrEqual(601);
    expect(backedOf(made)).toBe(m.cachedTexts);
  });

  it('after a 2D context loss (cleared unseen, out of the document) every label is drawn afresh and the old ones released', () => {
    made = [];
    const m = maps();
    const a = m.text('Holtburg', 'rgb(255, 255, 255)')!;
    const ink = pixels(a);
    canvasContextEvent('contextlost', document.createElement('canvas'));   // any canvas's loss counts
    const b = m.text('Holtburg', 'rgb(255, 255, 255)')!;
    expect(b).not.toBe(a);
    expect(isBacked(a)).toBe(false);
    expect([b.width, b.height]).toEqual([18, 13]);
    expect(pixels(b)).toEqual(ink);
    expect(m.text('Holtburg', 'rgb(255, 255, 255)')).toBe(b);   // one redraw per loss
  });
});

describe('the go-arrow — a replaced sheet picture is closed', () => {
  it('closes the old set\'s picture when another set loads, never the one drawn from', async () => {
    const loaded: Array<{ url: string; closed: number; close(): void }> = [];
    let s: ArrowHudSettings = { ...structuredClone(GOARROW_DEFAULT_SETTINGS), visible: true, arrowName: 'Chrome' };
    const sheets = [
      { name: 'Chrome', frames: 1, width: 8, height: 8, cols: 1, url: () => 'chrome' },
      { name: 'Simple', frames: 1, width: 8, height: 8, cols: 1, url: () => 'simple' },
    ];
    const host = {
      player: () => ({ coords: { ns: 0, ew: 0 }, heading: 0, inDungeon: false }),
      target: () => ({ kind: 'location', name: 'Holtburg', coords: { ns: 42.1, ew: 33.6 } }),
      settings: () => s,
      savePosition: () => {}, hide: () => {}, setTarget: () => {},
      sheets: () => sheets,
      // A canvas whose context takes every call (the paint itself is verify-goarrow-ui.ts's).
      createCanvas: () => {
        const c = document.createElement('canvas');
        const ctx = new Proxy({}, { get: (_t, k) => (k === 'measureText' ? () => ({ width: 10 }) : () => {}), set: () => true });
        (c as unknown as { getContext: unknown }).getContext = () => ctx;
        return c;
      },
      loadImage: (url: string) => { const img = { url, closed: 0, close() { this.closed++; } }; loaded.push(img); return Promise.resolve(img as unknown as CanvasImageSource); },
    } as unknown as ArrowHudHost;
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const hud = new ArrowHud(host, parent);
    const settle = async (): Promise<void> => { hud.update(); await new Promise((r) => setTimeout(r, 0)); hud.update(); };
    await settle();
    const chrome = loaded.find((i) => i.url === 'chrome')!;
    expect(chrome.closed).toBe(0);
    await settle();                               // the same set: nothing loads, nothing closes
    expect(loaded.filter((i) => i.url === 'chrome')).toHaveLength(1);
    expect(chrome.closed).toBe(0);
    s = { ...s, arrowName: 'Simple' };
    await settle();
    const simple = loaded.find((i) => i.url === 'simple')!;
    expect(chrome.closed).toBe(1);
    expect(simple.closed).toBe(0);
    expect(loaded.filter((i) => i.url !== 'chrome' && i.url !== 'simple').every((i) => i.closed === 0)).toBe(true);   // the close box
    hud.dispose();
    parent.remove();
  });
});
