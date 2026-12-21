/**
 * BUG.drag-ghost-missing — every item drag sets the item's drag icon (a
 * canvas painted synchronously from RenderIcons' m_pDragIcon) at the
 * (16, 16) hotspot (UIElementManager::StartDragandDrop), instead of the
 * browser snapshot, which was empty for the paperdoll.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { renderIconsKey, resolveRenderIconsDids } from '../packages/renderer/src/ui/ItemIconComposite.js';

describe('setItemDragImage (BUG.drag-ghost-missing)', () => {
  let H: GameUIFixture;
  beforeAll(async () => { H = await mountGameUI(); }, 60_000);
  afterAll(() => H?.teardown());

  it('hands the drag icon canvas to setDragImage at (16, 16), mounted in the document while the browser snapshots it', () => {
    const canvas = H.win.document.createElement('canvas');
    canvas.width = 32; canvas.height = 32;
    const calls: Array<[unknown, number, number, boolean]> = [];
    H.ui.itemDragIconCanvas = () => canvas;
    const dt = { setDragImage: (el: Element, x: number, y: number) => { calls.push([el, x, y, el.isConnected]); } } as unknown as DataTransfer;
    H.ui.setItemDragImage(dt, { iconDid: 0x06001234 });
    expect(calls).toEqual([[canvas, 16, 16, true]]);
  });

  // AUDIT.canvas2d-other-kinds — a new canvas per drag was dropped still backed: one canvas serves every drag.
  it('paints each drag\'s icon into the one drag canvas: the icon\'s own size and pixels, no second canvas', () => {
    // A second GameUI: the test above replaced H.ui's itemDragIconCanvas.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ui: any = new H.mod.GameUI(H.win.document.createElement('div'), {});
    const maps = { backgrounds: new Map<number, number>(), effects: new Map<number, number>(), playerIconDid: 0 };
    ui.iconEnumMaps = maps;
    ui.getRenderedItemIconURL = () => 'data:image/png;base64,';
    const rgba = (w: number, h: number, seed: number) => ({ width: w, height: h, data: Uint8Array.from({ length: w * h * 4 }, (_v, i) => (seed + i) & 0xff) });
    const specA = { iconDid: 0x06001234 }, specB = { iconDid: 0x06005678, overlayDid: 0x06000001 };
    const a = rgba(32, 32, 1), b = rgba(16, 24, 9);
    ui.renderedIconCache.set(renderIconsKey(resolveRenderIconsDids(specA, maps)), { icon: '', drag: '', dragRgba: a });
    ui.renderedIconCache.set(renderIconsKey(resolveRenderIconsDids(specB, maps)), { icon: '', drag: '', dragRgba: b });
    // A 2D context that keeps what putImageData gave it (happy-dom has none).
    const puts: Array<{ canvas: unknown; w: number; h: number; data: number[] }> = [];
    const proto = H.win.HTMLCanvasElement.prototype;
    const savedGetContext = proto.getContext;
    proto.getContext = function (this: HTMLCanvasElement) {
      const canvas = this;
      return {
        createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
        putImageData: (img: { data: Uint8ClampedArray }) => { puts.push({ canvas, w: canvas.width, h: canvas.height, data: [...img.data] }); },
      };
    };
    const made: Element[] = [];
    const doc = H.win.document;
    const create = doc.createElement;
    doc.createElement = function (this: unknown, t: string, ...rest: unknown[]) { const el = create.call(doc, t, ...rest); if (t === 'canvas') made.push(el); return el; };
    try {
      const first = ui.itemDragIconCanvas(specA);
      expect([first.width, first.height]).toEqual([32, 32]);
      const second = ui.itemDragIconCanvas(specB);
      expect(second).toBe(first);
      expect([second.width, second.height]).toEqual([16, 24]);
      const third = ui.itemDragIconCanvas(specA);
      expect(third).toBe(first);
      expect([third.width, third.height]).toEqual([32, 32]);
      expect(made).toEqual([first]);
      expect(puts.map((p) => [p.w, p.h])).toEqual([[32, 32], [16, 24], [32, 32]]);
      expect(puts[0].data).toEqual([...a.data]);
      expect(puts[1].data).toEqual([...b.data]);
      expect(puts[2].data).toEqual([...a.data]);
      // The whole path: set as the drag image while mounted, then taken out of the document.
      const calls: Array<[unknown, number, number, boolean]> = [];
      ui.setItemDragImage({ setDragImage: (el: Element, x: number, y: number) => { calls.push([el, x, y, el.isConnected]); } } as unknown as DataTransfer, specB);
      expect(calls).toEqual([[first, 16, 16, true]]);
      expect([first.width, first.height]).toEqual([16, 24]);
    } finally {
      doc.createElement = create;
      proto.getContext = savedGetContext;
    }
  });

  it('no icon → leaves the browser default alone; a missing DataTransfer is a no-op', () => {
    H.ui.itemDragIconCanvas = () => null;
    let called = false;
    H.ui.setItemDragImage({ setDragImage: () => { called = true; } } as unknown as DataTransfer, { iconDid: 1 });
    expect(called).toBe(false);
    expect(() => H.ui.setItemDragImage(null, { iconDid: 1 })).not.toThrow();
  });
});
