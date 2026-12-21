/**
 * BUG.text-blank-after-gpu-crash (2026-12-21; OBS.canvas2d-lost-despite-cpu-backing) —
 * a 2D canvas whose context was lost and restored is drawn again.
 *
 * tools/perf-soak.ts --surfaces-only --loss=gpu-process: 1 WebGL and 125 2D
 * context losses; visible label canvases went from 97 inked / 1 blank to
 * 90 inked / 7 blank and stayed so. Chrome clears a 2D canvas whose context
 * it restores; labels the font heal repaints were fine (it makes new
 * canvases), every canvas drawn once and kept was not.
 *
 * What this file drives (ui/CanvasBacking.ts, the real ACFontRenderer and
 * NametagOverlay, a fake 2D context that keeps pixels and clears on a loss):
 *  - lost + restored: one redraw, by the canvas's own closure, ink back;
 *  - a loss storm (125 losses, one each): one redraw per canvas, no more;
 *  - the inverse: a canvas never lost is not redrawn; a restore with no loss
 *    before it does nothing; a retired (0 x 0) or detached canvas is not
 *    revived by a restore, and an unregistered canvas is ignored;
 *  - a text canvas that sat a loss out detached (no event reaches it) is
 *    drawn again when it enters the document, once;
 *  - a text canvas restored while its font's sheets are down draws on the
 *    font's heal;
 *  - the window's capture listeners deliver both events (they do not bubble);
 *  - a nametag's texture canvas is drawn again after a loss.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as THREE from 'three';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { ACFont } from '../packages/dat-parser/src/file-types/ACFont.ts';
import { ACFontRenderer } from '../packages/renderer/src/ui/ACFontRenderer.ts';
import {
  canvasContextEvent, canvasLossEpoch, canvasRestoreCounts, installCanvasRestore, onCanvasRestored,
  retryUnfinishedCanvasRedraws, settleTextCanvases, trackTextCanvas,
} from '../packages/renderer/src/ui/CanvasBacking.ts';
import { NametagOverlay } from '../packages/renderer/src/scene/Nametags.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow();
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'requestAnimationFrame', 'cancelAnimationFrame'] as const;

const ctxOf = new WeakMap<object, FakeCtx>();
/** While true nothing drawn sticks: the stretch between a crash and the contexts coming back. */
let contextsDown = false;

/** Pixels kept per canvas; a resize clears them, as a real canvas does. */
class FakeCtx {
  px: Uint8ClampedArray | null = null;
  /** Glyph blits from a source that has ink there, since the last clear. */
  inked = 0;
  private size = '';
  globalCompositeOperation = 'source-over';
  fillStyle = '#000';
  constructor(readonly canvas: { width: number; height: number }) {}
  buf(): Uint8ClampedArray {
    const size = `${this.canvas.width}x${this.canvas.height}`;
    if (!this.px || this.size !== size) { this.px = new Uint8ClampedArray(this.canvas.width * this.canvas.height * 4); this.size = size; this.inked = 0; }
    return this.px;
  }
  /** What a restored context leaves: a cleared canvas of the same size. */
  clear(): void { this.px = null; this.inked = 0; }
  createImageData(w: number, h: number) { return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }; }
  putImageData(img: { data: Uint8ClampedArray }): void { if (!contextsDown) this.buf().set(img.data); }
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
const inked = (c: object): number => ctxOf.get(c)?.inked ?? 0;
/** The browser's part of a loss: the event, and a cleared canvas. */
const lose = (c: object): void => { canvasContextEvent('contextlost', c); ctxOf.get(c)?.clear(); };
const restore = (c: object): boolean => canvasContextEvent('contextrestored', c);
/** A kept canvas in the document with a counted redraw. */
function kept(register: (c: HTMLCanvasElement, redraw: () => void) => void, attach = true): { c: HTMLCanvasElement; draws: () => number } {
  const c = document.createElement('canvas');
  c.width = 20; c.height = 10;
  let n = 0;
  register(c, () => { n++; });
  if (attach) document.body.appendChild(c);
  return { c, draws: () => n };
}
const asText = (c: HTMLCanvasElement, redraw: () => void): void => { trackTextCanvas(c, redraw); };
const asOther = (c: HTMLCanvasElement, redraw: () => void): void => { onCanvasRestored(c, redraw); };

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
});
afterAll(() => {
  domWindow.HTMLCanvasElement.prototype.getContext = savedGetContext;
  restoreDomGlobals(DOM_GLOBALS, saved);
});

describe('a registered canvas is drawn again on its restore', () => {
  for (const [name, register] of [['a text canvas (trackTextCanvas)', asText], ['a kept canvas (onCanvasRestored)', asOther]] as const) {
    it(`${name}: lost then restored = one redraw; the loss alone draws nothing`, () => {
      const { c, draws } = kept(register);
      const before = canvasRestoreCounts();
      lose(c);
      expect(draws()).toBe(0);
      expect(canvasRestoreCounts().unrestored).toBe(before.unrestored + 1);
      expect(restore(c)).toBe(true);
      expect(draws()).toBe(1);
      const after = canvasRestoreCounts();
      expect([after.lost - before.lost, after.redrawn - before.redrawn, after.unrestored - before.unrestored]).toEqual([1, 1, 0]);
      // A second restore with no loss between: nothing.
      expect(restore(c)).toBe(false);
      expect(draws()).toBe(1);
      c.remove();
    });

    it(`${name}: a restore with no loss before it, and a loss on another canvas, leave it alone`, () => {
      const { c, draws } = kept(register);
      const other = kept(register);
      expect(restore(c)).toBe(false);
      lose(other.c);
      restore(other.c);
      expect(draws()).toBe(0);
      expect(other.draws()).toBe(1);
      c.remove(); other.c.remove();
    });

    it(`${name}: out of the document, a restore does not draw it`, () => {
      const { c, draws } = kept(register, false);
      lose(c);
      expect(restore(c)).toBe(false);
      expect(draws()).toBe(0);
    });
  }

  it('the real font: a label cleared by a loss has its glyphs again after the restore, at the same size', () => {
    const font = readyFont();
    const c = font.renderTextToCanvas('AB', '#ffffff');
    document.body.appendChild(c);
    expect(inked(c)).toBe(2);
    lose(c);
    expect(inked(c)).toBe(0);
    restore(c);
    expect(inked(c)).toBe(2);
    expect([c.width, c.height]).toEqual([12, 12]);
    c.remove();
  });

  it('a crash\'s storm (125 canvases lost, then restored): each is drawn once', () => {
    const all = Array.from({ length: 125 }, (_, i) => kept(i % 2 ? asText : asOther));
    const before = canvasRestoreCounts();
    for (const k of all) lose(k.c);
    for (const k of all) restore(k.c);
    expect(all.map((k) => k.draws())).toEqual(all.map(() => 1));
    const after = canvasRestoreCounts();
    expect(after.redrawn - before.redrawn).toBe(125);
    expect(after.unrestored).toBe(before.unrestored);
    for (const k of all) k.c.remove();
  });

  it('a canvas lost twice before its restore is drawn once', () => {
    const { c, draws } = kept(asText);
    lose(c); lose(c);
    restore(c);
    expect(draws()).toBe(1);
    c.remove();
  });

  it('an unregistered canvas, and things that are not canvases, are ignored', () => {
    const c = document.createElement('canvas');
    document.body.appendChild(c);
    const before = canvasRestoreCounts();
    lose(c);
    expect(restore(c)).toBe(false);
    expect(canvasContextEvent('contextrestored', null)).toBe(false);
    expect(canvasContextEvent('click', c)).toBe(false);
    expect(canvasRestoreCounts()).toEqual(before);
    c.remove();
  });
});

describe('the inverse: a restore never revives a retired canvas', () => {
  it('a text canvas removed (retired, 0 x 0) between its loss and its restore stays 0 x 0 and is not counted unrestored', () => {
    const font = readyFont();
    const c = font.renderTextToCanvas('AB', '#ffffff');
    document.body.appendChild(c);
    settleTextCanvases([c]);
    const before = canvasRestoreCounts();
    lose(c);
    c.remove();
    expect(settleTextCanvases([c])).toBe(1);
    expect([c.width, c.height]).toEqual([0, 0]);
    expect(canvasRestoreCounts().unrestored).toBe(before.unrestored);
    expect(restore(c)).toBe(false);
    expect([c.width, c.height]).toEqual([0, 0]);
    // Back in the document it is drawn by the retirement path, once.
    document.body.appendChild(c);
    expect(settleTextCanvases([c])).toBe(1);
    expect(inked(c)).toBe(2);
    expect(settleTextCanvases([c])).toBe(0);
    c.remove();
    settleTextCanvases([c]);
  });
});

describe('a text canvas that sat a loss out of the document', () => {
  it('is drawn again when it enters the document, once; one drawn after the loss is not', () => {
    const font = readyFont();
    const old = font.renderTextToCanvas('AB', '#ffffff');       // made, not yet attached
    const elsewhere = kept(asOther);
    lose(elsewhere.c);                                          // the crash; `old` gets no event
    ctxOf.get(old)!.clear();
    const fresh = font.renderTextToCanvas('A', '#ffffff');      // drawn after the loss
    const freshInk = inked(fresh);
    document.body.append(old, fresh);
    expect(settleTextCanvases([old, fresh])).toBe(1);
    expect(inked(old)).toBe(2);
    expect(inked(fresh)).toBe(freshInk);
    expect(settleTextCanvases([old, fresh])).toBe(0);
    old.remove(); fresh.remove(); elsewhere.c.remove();
    settleTextCanvases([old, fresh]);
  });

  it('canvasLossEpoch counts the losses seen', () => {
    const { c } = kept(asOther);
    const e = canvasLossEpoch();
    lose(c);
    expect(canvasLossEpoch()).toBe(e + 1);
    restore(c);
    expect(canvasLossEpoch()).toBe(e + 1);
    c.remove();
  });
});

describe('a redraw that could not draw yet is run again', () => {
  it('a redraw answering false is retried by retryUnfinishedCanvasRedraws, once', () => {
    const c = document.createElement('canvas');
    document.body.appendChild(c);
    let ready = false; let n = 0;
    onCanvasRestored(c, () => { n++; return ready; });
    lose(c); restore(c);
    expect(n).toBe(1);
    expect(canvasRestoreCounts().unfinished).toBe(1);
    ready = true;
    expect(retryUnfinishedCanvasRedraws()).toBe(1);
    expect(n).toBe(2);
    expect(retryUnfinishedCanvasRedraws()).toBe(0);
    expect(n).toBe(2);
    c.remove();
  });

  it('the real font: a label restored while the sheets are down gets its glyphs when the font heals', () => {
    const made: HTMLCanvasElement[] = [];
    const orig = document.createElement;
    (document as { createElement: unknown }).createElement = (t: string) => { const el = orig.call(document, t); if (t === 'canvas') made.push(el as HTMLCanvasElement); return el; };
    const savedInterval = ACFontRenderer.rebuildIntervalMs;
    try {
      const font = readyFont();
      const sheet = made[0];
      const c = font.renderTextToCanvas('AB', '#ffffff');
      document.body.appendChild(c);
      expect(inked(c)).toBe(2);
      // The crash: the sheet and the label both lose their context; the label's restore comes first.
      ACFontRenderer.rebuildIntervalMs = 0;
      contextsDown = true;
      sheet.dispatchEvent(new domWindow.Event('contextlost'));
      lose(c);
      restore(c);
      expect(font.needsRebuild).toBe(true);
      expect(inked(c)).toBe(0);
      contextsDown = false;
      sheet.dispatchEvent(new domWindow.Event('contextrestored'));
      expect(font.isReady).toBe(true);
      expect(inked(c)).toBe(2);
      c.remove();
    } finally {
      contextsDown = false;
      ACFontRenderer.rebuildIntervalMs = savedInterval;
      (document as { createElement: unknown }).createElement = orig;
    }
  });
});

describe('installCanvasRestore — the window hears every canvas', () => {
  it('captures contextlost / contextrestored dispatched on a canvas in the document; installing twice adds nothing', () => {
    const first = installCanvasRestore(domWindow);
    expect(installCanvasRestore(domWindow)).toBe(false);
    const { c, draws } = kept(asOther);
    const before = canvasRestoreCounts();
    c.dispatchEvent(new domWindow.Event('contextlost'));
    c.dispatchEvent(new domWindow.Event('contextrestored'));
    expect(draws()).toBe(1);
    expect(canvasRestoreCounts().lost - before.lost).toBe(1);
    expect(typeof first).toBe('boolean');
    c.remove();
  });

  it('tolerates no window', () => {
    expect(installCanvasRestore(undefined)).toBe(false);
    expect(installCanvasRestore({})).toBe(false);
  });
});

describe('nametags — the texture canvas is kept out of the document', () => {
  it('a loss draws each shown tag\'s texture again, once', () => {
    const scene = new THREE.Scene();
    const o = new NametagOverlay(scene, (text) => ({ texture: new THREE.Texture(), width: text.length * 6, height: 12 }));
    const tags = [1, 2].map((guid) => ({
      guid, type: 'Monster' as const, tag: `Rat ${guid}`, ticker: null, lift: 2, dist: 1,
      display: { enabled: true, tagColor: -65536, tagSize: 0.15, tickerColor: -16711936, tickerSize: 0.1 },
    }));
    o.setTags(tags);
    const before = o.textureDraws;
    o.setTags(tags);
    expect(o.textureDraws).toBe(before);
    const { c } = kept(asOther);
    lose(c);
    o.setTags(tags);
    expect(o.textureDraws).toBe(before + 2);
    o.setTags(tags);
    expect(o.textureDraws).toBe(before + 2);
    c.remove();
  });
});
