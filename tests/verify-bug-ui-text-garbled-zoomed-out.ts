/**
 * BUG.ui-text-garbled-zoomed-out (webac#39, 2026-12-17) — a browser zoomed
 * out to 75 % (devicePixelRatio 0.75) showed every UI canvas at 0.75 device
 * px per canvas px, and the inline `image-rendering: pixelated` then dropped
 * whole pixel columns of the DAT glyphs' 1-px strokes.
 *
 * ui/UiSampling.ts owns the rule: a UI surface whose effective scale
 * (devicePixelRatio x its own CSS scale) is under 1 is sampled smoothly; at
 * 1 and above nothing changes. These tests run the real module: the decision
 * over dpr x HUD scale x pre-world scale, and the applier in a happy-dom
 * document (computed styles through the real stylesheet rule), with the live
 * zoom-change path and removal.
 */
import { describe, it, expect } from 'vitest';
import {
  uiEffectiveScale, uiSamplingFor, uiSamplingClass, attachUiSampling, installUiSamplingStyle,
  UI_SMOOTH_CLASS, UI_CRISP_CLASS, UI_SAMPLING_STYLE_ID, type UiSamplingWindow,
} from '../packages/renderer/src/ui/UiSampling.js';
import { attachPreworldScale, preworldPlacement } from '../packages/renderer/src/ui/PreworldScale.js';
import { loadDomWindow } from './_harness/dom.js';

/** GameUI.hudScaleFactor's formula: 1 at or above the 800x600 design minimum. */
const hudScale = (w: number, h: number): number => Math.min(1, w / 800, h / 600);

/** A window double: resize listeners and the armed `(resolution: N dppx)` queries, fired by the test. */
function fakeWindow(dpr: number, innerWidth = 1920, innerHeight = 1080) {
  const resize: Array<() => void> = [];
  const queries: Array<{ query: string; fn: () => void; once: boolean; removed: boolean }> = [];
  const win = {
    devicePixelRatio: dpr, innerWidth, innerHeight,
    addEventListener(type: string, fn: () => void) { if (type === 'resize') resize.push(fn); },
    removeEventListener(type: string, fn: () => void) {
      const i = resize.indexOf(fn);
      if (type === 'resize' && i >= 0) resize.splice(i, 1);
    },
    matchMedia(query: string) {
      const entry = { query, fn: () => {}, once: false, removed: false };
      return {
        addEventListener(_t: 'change', fn: () => void, options?: AddEventListenerOptions) {
          entry.fn = fn; entry.once = options?.once === true; queries.push(entry);
        },
        removeEventListener(_t: 'change', fn: () => void) { if (entry.fn === fn) entry.removed = true; },
      };
    },
  };
  /** The browser's zoom changing: the armed query stops matching and fires once. */
  const zoomTo = (next: number, fireResize = false): void => {
    win.devicePixelRatio = next;
    const live = queries.filter((q) => !q.removed);
    for (const q of live) { q.removed = q.once; q.fn(); }
    if (fireResize) for (const fn of [...resize]) fn();
  };
  const live = () => queries.filter((q) => !q.removed);
  return { win: win as unknown as UiSamplingWindow & Window & { devicePixelRatio: number; innerWidth: number; innerHeight: number }, resize, queries, live, zoomTo };
}

describe('uiSamplingFor — smooth only while UI pixels are minified', () => {
  it('browser zoom-out on a full-size window (HUD scale 1)', () => {
    for (const dpr of [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9]) expect(uiSamplingFor(dpr, 1), `dpr ${dpr}`).toBe('smooth');
  });

  it('nothing changes at an effective scale of 1 or more', () => {
    for (const dpr of [1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3]) expect(uiSamplingFor(dpr, 1), `dpr ${dpr}`).toBe('pixelated');
  });

  it('the HUD downscale under 800x600 combines with the pixel ratio (product)', () => {
    expect(hudScale(640, 480)).toBeCloseTo(0.8, 9);
    expect(uiEffectiveScale(1, hudScale(640, 480))).toBeCloseTo(0.8, 9);
    expect(uiSamplingFor(1, hudScale(640, 480))).toBe('smooth');
    // A phone-sized viewport on a 2x / 3x screen still has a device pixel or more per UI pixel.
    expect(uiSamplingFor(2, hudScale(640, 480))).toBe('pixelated');
    expect(uiSamplingFor(2, hudScale(390, 600))).toBe('smooth'); // 2 x 0.4875 = 0.975
    expect(uiSamplingFor(3, hudScale(390, 600))).toBe('pixelated');
    expect(uiSamplingFor(0.75, hudScale(640, 480))).toBe('smooth');
  });

  it('the pre-world 800x600 frame: its letterbox scale times the pixel ratio', () => {
    // webac#39's player: 1080p at 75 % is a 2560x1440 CSS viewport, frame x2.4, 1.8 device px per pixel.
    const zoomedOut = preworldPlacement(2560, 1440).scale;
    expect(uiEffectiveScale(0.75, zoomedOut)).toBeCloseTo(1.8, 9);
    expect(uiSamplingFor(0.75, zoomedOut)).toBe('pixelated');
    // The same frame in a small window is minified.
    expect(uiSamplingFor(1, preworldPlacement(640, 480).scale)).toBe('smooth');
    expect(uiSamplingFor(0.75, preworldPlacement(1000, 700).scale)).toBe('smooth'); // 1.1667 x 0.75 = 0.875
    expect(uiSamplingFor(2, preworldPlacement(640, 480).scale)).toBe('pixelated');
  });

  it('an exact 1:1 reached through float arithmetic is not minified; a missing ratio counts as 1', () => {
    expect(uiSamplingFor(0.75, 4 / 3)).toBe('pixelated');
    expect(uiSamplingFor(1.25, 0.8)).toBe('pixelated');
    expect(uiSamplingFor(undefined, 1)).toBe('pixelated');
    expect(uiSamplingFor(0, 1)).toBe('pixelated');
    expect(uiSamplingFor(Number.NaN, 0.5)).toBe('smooth');
    expect(uiEffectiveScale(0.75, Number.NaN)).toBe(0.75);
  });

  it('a top-level surface carries no class when not minified; a nested one marks itself crisp', () => {
    expect(uiSamplingClass('smooth', false)).toBe(UI_SMOOTH_CLASS);
    expect(uiSamplingClass('smooth', true)).toBe(UI_SMOOTH_CLASS);
    expect(uiSamplingClass('pixelated', false)).toBeNull();
    expect(uiSamplingClass('pixelated', true)).toBe(UI_CRISP_CLASS);
  });
});

describe('attachUiSampling in a document (happy-dom cascade)', async () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dom: any = await loadDomWindow({ innerWidth: 1920, innerHeight: 1080 });
  const doc: Document = dom.document;
  const sampling = (el: Element): string => dom.getComputedStyle(el).imageRendering;

  /** A page like the game's: the WebGL canvas, the HUD with every kind of pixelated site, a body-level dialog. */
  function page() {
    doc.body.innerHTML = '';
    doc.documentElement.className = '';
    const game = doc.createElement('canvas');
    game.id = 'game-canvas';
    const tunnel = doc.createElement('div');
    tunnel.id = 'portal-space-tunnel';
    const tunnelCanvas = doc.createElement('canvas');
    tunnel.appendChild(tunnelCanvas);
    const hud = doc.createElement('div');
    hud.id = 'game-hud';
    const text = doc.createElement('canvas'); // renderACText: style.imageRendering = 'pixelated'
    text.style.imageRendering = 'pixelated';
    const bg = doc.createElement('div'); // Object.assign(style, { backgroundImage, imageRendering })
    Object.assign(bg.style, { backgroundImage: 'url(data:image/png;base64,AA==)', backgroundRepeat: 'no-repeat', imageRendering: 'pixelated' });
    const html = doc.createElement('div'); // an innerHTML string with the property written tight
    html.innerHTML = '<img draggable="false" style="position:absolute;width:32px;height:32px;image-rendering:pixelated;">';
    const img = html.firstElementChild as HTMLElement;
    const paperdoll = doc.createElement('canvas'); // the 3D paperdoll view: inline auto
    paperdoll.style.imageRendering = 'auto';
    const plain = doc.createElement('div');
    hud.append(text, bg, html, paperdoll, plain);
    const dialog = doc.createElement('div'); // appended to <body>, outside the HUD
    const dialogText = doc.createElement('canvas');
    dialogText.style.imageRendering = 'pixelated';
    dialog.appendChild(dialogText);
    doc.body.append(game, tunnel, hud, dialog);
    return { game, tunnelCanvas, hud, text, bg, img, paperdoll, plain, dialogText, pixelated: [text, bg, img, dialogText], untouched: [game, tunnelCanvas, plain] };
  }

  it('dpr 0.75: every inline-pixelated element is sampled smoothly; the 3D canvases are untouched', () => {
    const p = page();
    const before = [p.game, p.tunnelCanvas, p.plain, p.paperdoll].map(sampling);
    expect(p.pixelated.map(sampling)).toEqual(['pixelated', 'pixelated', 'pixelated', 'pixelated']);
    const { win } = fakeWindow(0.75);
    const handle = attachUiSampling(doc.documentElement, () => 1, win);
    expect(doc.documentElement.classList.contains(UI_SMOOTH_CLASS)).toBe(true);
    expect(p.pixelated.map(sampling)).toEqual(['auto', 'auto', 'auto', 'auto']);
    expect([p.game, p.tunnelCanvas, p.plain, p.paperdoll].map(sampling)).toEqual(before);
    expect(p.paperdoll.style.imageRendering).toBe('auto');
    // The inline styles themselves are never rewritten.
    expect(p.text.style.imageRendering).toBe('pixelated');
    handle.detach();
    expect(doc.documentElement.className).toBe('');
    expect(p.pixelated.map(sampling)).toEqual(['pixelated', 'pixelated', 'pixelated', 'pixelated']);
  });

  it('elements created after the class is on are reached too (later panels, innerHTML rebuilds)', () => {
    const p = page();
    const { win } = fakeWindow(0.75);
    const handle = attachUiSampling(doc.documentElement, () => 1, win);
    const late = doc.createElement('canvas');
    late.style.imageRendering = 'pixelated';
    p.hud.appendChild(late);
    const lateHost = doc.createElement('div');
    lateHost.innerHTML = '<img style="left:5px;image-rendering:pixelated;"><div style="background-size: 32px 32px; image-rendering: pixelated"></div>';
    doc.body.appendChild(lateHost);
    expect([late, ...Array.from(lateHost.children)].map(sampling)).toEqual(['auto', 'auto', 'auto']);
    // An element that turns pixelated after it was built (el.style.imageRendering = 'pixelated').
    expect(sampling(p.plain)).not.toBe('auto');
    p.plain.style.imageRendering = 'pixelated';
    expect(sampling(p.plain)).toBe('auto');
    handle.detach();
  });

  it('at an effective scale of 1 or more the computed styles are exactly as without the module', () => {
    for (const dpr of [1, 1.25, 1.5, 2, 3]) {
      const p = page();
      const all = [...p.pixelated, ...p.untouched, p.paperdoll];
      const before = all.map(sampling);
      const { win } = fakeWindow(dpr);
      const handle = attachUiSampling(doc.documentElement, () => 1, win);
      expect(doc.documentElement.className, `dpr ${dpr}`).toBe('');
      expect(all.map(sampling), `dpr ${dpr}`).toEqual(before);
      expect(p.pixelated.map(sampling), `dpr ${dpr}`).toEqual(['pixelated', 'pixelated', 'pixelated', 'pixelated']);
      handle.detach();
    }
  });

  it('follows the zoom live: the resolution query is re-armed on every change, with no resize needed', () => {
    const p = page();
    const f = fakeWindow(1);
    const handle = attachUiSampling(doc.documentElement, () => 1, f.win);
    expect(f.live().map((q) => [q.query, q.once])).toEqual([['(resolution: 1dppx)', true]]);
    expect(sampling(p.text)).toBe('pixelated');

    f.zoomTo(0.75);
    expect(doc.documentElement.classList.contains(UI_SMOOTH_CLASS)).toBe(true);
    expect(sampling(p.text)).toBe('auto');
    expect(f.live().map((q) => q.query)).toEqual(['(resolution: 0.75dppx)']);

    f.zoomTo(0.5);
    expect(sampling(p.text)).toBe('auto');
    expect(f.live().map((q) => q.query)).toEqual(['(resolution: 0.5dppx)']);

    // Back to 100 %: the class goes and the rule gives pixelated again.
    f.zoomTo(1);
    expect(doc.documentElement.className).toBe('');
    expect(sampling(p.text)).toBe('pixelated');

    f.zoomTo(1.25);
    expect(doc.documentElement.className).toBe('');
    expect(sampling(p.text)).toBe('pixelated');
    expect(f.live().map((q) => q.query)).toEqual(['(resolution: 1.25dppx)']);
    handle.detach();
  });

  it('a resize alone carries a ratio change (no matchMedia), and re-arms a stale query', () => {
    const p = page();
    const f = fakeWindow(1);
    const noMedia = { ...f.win, matchMedia: undefined } as unknown as UiSamplingWindow & { devicePixelRatio: number };
    const listeners: Array<() => void> = [];
    noMedia.addEventListener = (_t: string, fn: () => void) => { listeners.push(fn); };
    noMedia.removeEventListener = (_t: string, fn: () => void) => { listeners.splice(listeners.indexOf(fn), 1); };
    const handle = attachUiSampling(doc.documentElement, () => 1, noMedia);
    (noMedia as { devicePixelRatio: number }).devicePixelRatio = 0.75;
    expect(sampling(p.text)).toBe('pixelated');
    listeners[0]();
    expect(sampling(p.text)).toBe('auto');
    handle.detach();
    expect(listeners).toHaveLength(0);

    // With matchMedia: a resize that arrives before the query's change arms the new ratio's query.
    const g = fakeWindow(1);
    const h2 = attachUiSampling(doc.documentElement, () => 1, g.win);
    g.win.devicePixelRatio = 0.8;
    g.resize[0]();
    expect(sampling(p.text)).toBe('auto');
    expect(g.live().map((q) => q.query)).toEqual(['(resolution: 0.8dppx)']);
    // A plain resize at the same ratio arms nothing more.
    g.resize[0]();
    expect(g.queries).toHaveLength(2);
    h2.detach();
  });

  it('the HUD scale changing (window under 800x600) is followed on resize and by update()', () => {
    const p = page();
    const f = fakeWindow(1, 1920, 1080);
    const scale = () => hudScale(f.win.innerWidth, f.win.innerHeight);
    const handle = attachUiSampling(doc.documentElement, scale, f.win);
    expect(sampling(p.text)).toBe('pixelated');
    f.win.innerWidth = 640; f.win.innerHeight = 480;
    f.resize[0]();
    expect(sampling(p.text)).toBe('auto');
    f.win.innerWidth = 1920; f.win.innerHeight = 1080;
    handle.update();
    expect(doc.documentElement.className).toBe('');
    expect(sampling(p.text)).toBe('pixelated');
    handle.detach();
  });

  it('detach stops everything: no listeners left, later zooms change nothing', () => {
    const p = page();
    const f = fakeWindow(0.75);
    const handle = attachUiSampling(doc.documentElement, () => 1, f.win);
    const armed = f.queries[0];
    handle.detach();
    expect(f.resize).toHaveLength(0);
    expect(armed.removed).toBe(true);
    expect(doc.documentElement.className).toBe('');
    // A change event already on its way is ignored.
    f.win.devicePixelRatio = 0.5;
    armed.fn();
    handle.update();
    expect(doc.documentElement.className).toBe('');
    expect(sampling(p.text)).toBe('pixelated');
    expect(f.live()).toHaveLength(0);
  });

  it('the rule set is installed once per document', () => {
    page();
    const a = attachUiSampling(doc.documentElement, () => 1, fakeWindow(1).win);
    const b = attachUiSampling(doc.body, () => 1, fakeWindow(1).win, { nested: true });
    installUiSamplingStyle(doc);
    expect(doc.querySelectorAll(`#${UI_SAMPLING_STYLE_ID}`)).toHaveLength(1);
    a.detach(); b.detach();
    expect(doc.body.className).toBe('');
  });

  it('surfaces at different scales at once: an upscaled pre-world frame stays pixelated in a zoomed-out page', () => {
    const p = page();
    // webac#39's setup: dpr 0.75, a 2560x1440 CSS viewport. Page (HUD scale 1) is minified, the frame is x1.8.
    const f = fakeWindow(0.75, 2560, 1440);
    const pageHandle = attachUiSampling(doc.documentElement, () => hudScale(f.win.innerWidth, f.win.innerHeight), f.win);
    const inner = doc.createElement('div');
    const label = doc.createElement('canvas');
    label.style.imageRendering = 'pixelated';
    inner.appendChild(label);
    doc.body.appendChild(inner);
    const detach = attachPreworldScale(inner, f.win);
    expect(inner.style.transform).toBe('scale(2.4)');
    expect(inner.classList.contains(UI_CRISP_CLASS)).toBe(true);
    expect(sampling(label)).toBe('pixelated');
    expect(sampling(p.text)).toBe('auto');
    expect(sampling(p.dialogText)).toBe('auto');

    // The window shrinks until the frame itself is minified (1000x700: x1.1667 x 0.75).
    f.win.innerWidth = 1000; f.win.innerHeight = 700;
    for (const fn of [...f.resize]) fn();
    expect(inner.classList.contains(UI_SMOOTH_CLASS)).toBe(true);
    expect(inner.classList.contains(UI_CRISP_CLASS)).toBe(false);
    expect(sampling(label)).toBe('auto');

    // Zoom back to 100 % at that size: frame x1.1667, page 1: all pixelated, the page root clean.
    f.zoomTo(1);
    expect(doc.documentElement.className).toBe('');
    expect(sampling(label)).toBe('pixelated');
    expect(sampling(p.text)).toBe('pixelated');

    // A small window at 100 %: the frame and the HUD both scale down (x0.8) and both smooth.
    f.win.innerWidth = 640; f.win.innerHeight = 480;
    for (const fn of [...f.resize]) fn();
    expect(sampling(label)).toBe('auto');
    expect(sampling(p.text)).toBe('auto');

    detach();
    expect(inner.className).toBe('');
    pageHandle.detach();
    expect(f.resize).toHaveLength(0);
    expect(f.live()).toHaveLength(0);
  });
});
