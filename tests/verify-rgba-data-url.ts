/**
 * BUG.fingerprint-resist-ui-art — the UI's DAT art as PNG data URLs when the browser scrambles canvas
 * reads (Firefox privacy.resistFingerprinting; Tor Browser, Mullvad Browser, LibreWolf): the PNG is
 * encoded from the pixels and no canvas is read (renderer ui/RgbaDataUrl.ts).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { inflateSync, crc32 } from 'node:zlib';
import { encodePng, encodePngDataUrl, canvasReadbackIsExact, setCanvasReadbackExactForTest, rgbaToPngDataUrl } from '../packages/renderer/src/ui/RgbaDataUrl.js';
import { iconRgbaToDataURL } from '../packages/renderer/src/ui/ItemIconComposite.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';

/** A strict PNG reader: signature, chunk lengths and CRCs, IHDR, one zlib stream, filter 0 rows. */
function decodePng(png: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let at = 8; let width = 0; let height = 0; const idat: Uint8Array[] = []; const names: string[] = [];
  while (at < png.length) {
    const len = dv.getUint32(at);
    const name = String.fromCharCode(...png.subarray(at + 4, at + 8));
    const body = png.subarray(at + 8, at + 8 + len);
    expect(dv.getUint32(at + 8 + len), `${name} crc`).toBe(crc32(png.subarray(at + 4, at + 8 + len)));
    names.push(name);
    if (name === 'IHDR') {
      width = dv.getUint32(at + 8); height = dv.getUint32(at + 12);
      expect([...body.subarray(8)]).toEqual([8, 6, 0, 0, 0]);
    }
    if (name === 'IDAT') idat.push(body);
    at += 12 + len;
  }
  expect(at).toBe(png.length);
  expect(names).toEqual(['IHDR', 'IDAT', 'IEND']);
  const raw = inflateSync(Buffer.concat(idat));
  expect(raw.length).toBe((width * 4 + 1) * height);
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    expect(raw[y * (width * 4 + 1)]).toBe(0);
    rgba.set(raw.subarray(y * (width * 4 + 1) + 1, (y + 1) * (width * 4 + 1)), y * width * 4);
  }
  return { width, height, rgba };
}

function pixels(width: number, height: number): Uint8Array {
  const d = new Uint8Array(width * height * 4);
  for (let i = 0; i < d.length; i++) d[i] = (i * 73 + (i >> 3) * 19 + 5) & 0xff;
  return d;
}

/** A document whose canvas reads back what was written (`scramble` false) or noise (true), and counts reads. */
function fakeDocument(scramble: boolean) {
  const reads = { toDataURL: 0, getImageData: 0 };
  const doc = {
    createElement: () => {
      let stored = new Uint8ClampedArray(0);
      const canvas = {
        width: 0, height: 0,
        getContext: () => ({
          createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
          putImageData: (img: { data: Uint8ClampedArray }) => { stored = new Uint8ClampedArray(img.data); },
          getImageData: () => {
            reads.getImageData++;
            return { data: scramble ? stored.map((v, i) => (v ^ (i * 31 + 7)) & 0xff) : stored };
          },
        }),
        toDataURL: () => { reads.toDataURL++; return scramble ? 'data:image/png;base64,NOISE' : 'data:image/png;base64,CANVAS'; },
      };
      return canvas;
    },
  };
  return { doc: doc as unknown as Document, reads };
}

const g = globalThis as unknown as { document?: Document };
const realDocument = g.document;
afterEach(() => { setCanvasReadbackExactForTest(null); g.document = realDocument; });

describe('encodePng', () => {
  it.each([[1, 1], [32, 32], [3, 7], [300, 80], [800, 600]])('%i x %i decodes to the same pixels', (w: number, h: number) => {
    const src = pixels(w, h);
    const out = decodePng(encodePng(w, h, src));
    expect(out.width).toBe(w);
    expect(out.height).toBe(h);
    expect(Buffer.compare(Buffer.from(out.rgba), Buffer.from(src))).toBe(0);
  });

  it('keeps straight alpha exactly, fully transparent colour included', () => {
    const src = new Uint8Array([255, 0, 0, 0, 10, 20, 30, 1, 200, 100, 50, 128, 1, 2, 3, 255]);
    expect([...decodePng(encodePng(2, 2, src)).rgba]).toEqual([...src]);
  });

  it('an image with no pixels is still a valid PNG', () => {
    expect(decodePng(encodePng(0, 0, new Uint8Array(0))).rgba.length).toBe(0);
  });

  it('the data URL is that file in base64', () => {
    const src = pixels(5, 4);
    const url = encodePngDataUrl(5, 4, src);
    expect(url.startsWith('data:image/png;base64,')).toBe(true);
    expect([...decodePng(new Uint8Array(Buffer.from(url.slice(22), 'base64'))).rgba]).toEqual([...src]);
  });
});

describe('canvasReadbackIsExact', () => {
  it('a canvas that gives back what was written is exact; one that scrambles reads is not', () => {
    expect(canvasReadbackIsExact(fakeDocument(false).doc)).toBe(true);
    setCanvasReadbackExactForTest(null);
    expect(canvasReadbackIsExact(fakeDocument(true).doc)).toBe(false);
  });

  it('probes once', () => {
    const a = fakeDocument(true);
    expect(canvasReadbackIsExact(a.doc)).toBe(false);
    const b = fakeDocument(false);
    expect(canvasReadbackIsExact(b.doc)).toBe(false);
    expect(a.reads.getImageData).toBe(1);
    expect(b.reads.getImageData).toBe(0);
  });

  it('a context that cannot be read at all counts as exact', () => {
    const doc = { createElement: () => ({ width: 0, height: 0, getContext: () => null }) } as unknown as Document;
    expect(canvasReadbackIsExact(doc)).toBe(true);
  });
});

describe('the art paths', () => {
  it('where the canvas reads back exactly, they use the canvas as before', () => {
    const { doc, reads } = fakeDocument(false);
    g.document = doc;
    const src = pixels(4, 4);
    expect(rgbaToPngDataUrl(4, 4, src)).toBe('data:image/png;base64,CANVAS');
    expect(iconRgbaToDataURL({ width: 4, height: 4, data: src })).toBe('data:image/png;base64,CANVAS');
    expect(TextureManager.rgbaToDataURL(4, 4, src)).toBe('data:image/png;base64,CANVAS');
    expect(reads.toDataURL).toBe(3);
  });

  it('where reads are scrambled, no canvas is read after the probe and the image holds the real pixels', () => {
    const { doc, reads } = fakeDocument(true);
    g.document = doc;
    const src = pixels(32, 32);
    const urls = [rgbaToPngDataUrl(32, 32, src)!, iconRgbaToDataURL({ width: 32, height: 32, data: src })!, TextureManager.rgbaToDataURL(32, 32, src)];
    for (const url of urls) {
      expect(url).not.toContain('NOISE');
      expect(Buffer.compare(Buffer.from(decodePng(new Uint8Array(Buffer.from(url.slice(22), 'base64'))).rgba), Buffer.from(src))).toBe(0);
    }
    expect(reads).toEqual({ toDataURL: 0, getImageData: 1 });
  });

  it('an image with no pixels throws in both, so a caller asks again instead of keeping an empty picture', () => {
    for (const scramble of [false, true]) {
      setCanvasReadbackExactForTest(null);
      const { doc } = fakeDocument(scramble);
      (doc as unknown as { createElement: () => unknown }).createElement = ((make) => () => {
        const c = make() as { getContext: () => { createImageData: (w: number, h: number) => unknown } };
        const getContext = c.getContext;
        c.getContext = () => {
          const ctx = getContext();
          const create = ctx.createImageData;
          // As a browser: createImageData(0, 0) is an IndexSizeError.
          ctx.createImageData = (w: number, h: number) => { if (!(w > 0 && h > 0)) throw new RangeError('IndexSizeError'); return create(w, h); };
          return ctx;
        };
        return c;
      })((doc as unknown as { createElement: () => unknown }).createElement);
      g.document = doc;
      expect(rgbaToPngDataUrl(4, 4, pixels(4, 4)), String(scramble)).toMatch(/^data:image\/png;base64,/);
      expect(() => rgbaToPngDataUrl(0, 0, new Uint8Array(0)), String(scramble)).toThrow();
      expect(() => TextureManager.rgbaToDataURL(0, 16, new Uint8Array(0)), String(scramble)).toThrow();
    }
  });
});
