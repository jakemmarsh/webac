/**
 * PERF.dxt-decode — the rewritten DXT1/3/5 decoder (tables, direct byte
 * reads, no BigInt) produces exactly the bytes of the decoder it replaced
 * (tests/_harness/dxt-reference.ts, the pre-2026-12-12 DxtUtil kept as the
 * oracle): random blocks at awkward sizes, every colour endpoint and every
 * DXT5 alpha endpoint pair, and the real DXT textures of the end-of-retail DATs.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import { DxtUtil } from '@ac/dat-parser/file-types/DxtUtil.js';
import { Texture, SurfacePixelFormat } from '@ac/dat-parser/file-types/Texture.js';
import { DxtReference } from './_harness/dxt-reference.js';
import { openDat, DAT_PATHS } from './_harness/dat.js';

type Decode = (src: Uint8Array, w: number, h: number) => Uint8Array;
const FORMATS: Array<{ name: string; format: number; blockBytes: number; shipped: Decode; reference: Decode }> = [
  { name: 'DXT1', format: SurfacePixelFormat.PFID_DXT1, blockBytes: 8, shipped: DxtUtil.decompressDxt1, reference: DxtReference.decompressDxt1 },
  { name: 'DXT3', format: SurfacePixelFormat.PFID_DXT3, blockBytes: 16, shipped: DxtUtil.decompressDxt3, reference: DxtReference.decompressDxt3 },
  { name: 'DXT5', format: SurfacePixelFormat.PFID_DXT5, blockBytes: 16, shipped: DxtUtil.decompressDxt5, reference: DxtReference.decompressDxt5 },
];

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) & 0xff; };
}

/** Index of the first differing byte, or -1 (a cheap whole-buffer compare with a useful failure). */
function firstDifference(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== b.length) return Math.min(a.length, b.length);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return i;
  return -1;
}

const blocksFor = (w: number, h: number) => Math.ceil(w / 4) * Math.ceil(h / 4);

describe('DXT decode is byte-identical to the previous decoder', () => {
  for (const f of FORMATS) {
    it(`${f.name}: random blocks at sizes that are and are not multiples of four`, () => {
      const next = rng(0xac1999 + f.blockBytes);
      for (const [w, h] of [[1, 1], [2, 3], [4, 4], [5, 7], [13, 4], [3, 130], [64, 64], [127, 33], [256, 256]]) {
        const src = new Uint8Array(blocksFor(w, h) * f.blockBytes);
        for (let i = 0; i < src.length; i++) src[i] = next();
        const got = f.shipped(src, w, h);
        expect(got.length).toBe(w * h * 4);
        expect(firstDifference(got, f.reference(src, w, h)), `${w}x${h}`).toBe(-1);
      }
    });

    it(`${f.name}: a source view at an offset into a larger buffer`, () => {
      const next = rng(77);
      const backing = new Uint8Array(1000 + blocksFor(32, 32) * f.blockBytes);
      for (let i = 0; i < backing.length; i++) backing[i] = next();
      const src = backing.subarray(1000);
      expect(firstDifference(f.shipped(src, 32, 32), f.reference(src, 32, 32))).toBe(-1);
    });

    it(`${f.name}: every RGB565 endpoint, in both endpoint orders, with all four colour indices`, () => {
      // 65,536 blocks: block n has c0 = n; c1 takes values below, equal to and above it.
      const w = 1024, h = 256;
      const colourAt = f.blockBytes - 8;
      for (const c1Of of [(n: number) => (n * 40503) & 0xffff, (n: number) => n, (n: number) => 0xffff - n]) {
        const src = new Uint8Array(65536 * f.blockBytes);
        const next = rng(5);
        for (let n = 0; n < 65536; n++) {
          const o = n * f.blockBytes;
          for (let i = 0; i < colourAt; i++) src[o + i] = next();
          const c1 = c1Of(n);
          src[o + colourAt] = n & 0xff; src[o + colourAt + 1] = n >> 8;
          src[o + colourAt + 2] = c1 & 0xff; src[o + colourAt + 3] = c1 >> 8;
          src.set([0xe4, 0x1b, 0xe4, 0x1b], o + colourAt + 4); // rows 0,1,2,3 / 3,2,1,0 / ...
        }
        expect(firstDifference(f.shipped(src, w, h), f.reference(src, w, h))).toBe(-1);
      }
    });

    it(`${f.name}: data shorter than its blocks is refused, as before`, () => {
      const src = new Uint8Array(blocksFor(8, 8) * f.blockBytes - 1);
      expect(() => f.reference(src, 8, 8)).toThrow(RangeError);
      expect(() => f.shipped(src, 8, 8)).toThrow(RangeError);
      expect(f.shipped(new Uint8Array(0), 0, 0).length).toBe(0);
    });
  }

  it('DXT5: every pair of alpha endpoints with all eight alpha indices', () => {
    // 65,536 blocks: block n has alpha0 = n & 255, alpha1 = n >> 8; the 16 pixels use indices 0-7 twice.
    const src = new Uint8Array(65536 * 16);
    let bits = 0n;
    for (let i = 0; i < 16; i++) bits |= BigInt(i & 7) << BigInt(3 * i);
    const indexBytes = Array.from({ length: 6 }, (_, i) => Number((bits >> BigInt(8 * i)) & 0xffn));
    for (let n = 0; n < 65536; n++) {
      const o = n * 16;
      src[o] = n & 0xff; src[o + 1] = n >> 8;
      src.set(indexBytes, o + 2);
      src.set([0x1f, 0xf8, 0xe0, 0x07, 0x1b, 0x1b, 0x1b, 0x1b], o + 8);
    }
    expect(firstDifference(DxtUtil.decompressDxt5(src, 1024, 256), DxtReference.decompressDxt5(src, 1024, 256))).toBe(-1);
  });

  it('DXT3: every alpha byte', () => {
    const src = new Uint8Array(256 * 16);
    for (let n = 0; n < 256; n++) { src.fill(n, n * 16, n * 16 + 8); src.set([0x34, 0x12, 0x78, 0x56, 0xe4, 0xe4, 0xe4, 0xe4], n * 16 + 8); }
    expect(firstDifference(DxtUtil.decompressDxt3(src, 64, 16), DxtReference.decompressDxt3(src, 64, 16))).toBe(-1);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.highres))('real DXT textures (end-of-retail portal + highres DATs)', () => {
  /** Megapixels of real textures compared per format (largest and smallest alternate, so both ends are covered). */
  const BUDGET_MP = 12;
  const byFormat = new Map<number, Texture[]>(FORMATS.map(f => [f.format, []]));

  beforeAll(() => {
    for (const path of [DAT_PATHS.portal, DAT_PATHS.highres]) {
      const db = openDat(path);
      for (const id of db.listFileIds(0x06)) {
        const tex = Texture.read(db.getReader(id));
        byFormat.get(tex.format)?.push(tex);
      }
    }
  });

  for (const f of FORMATS) {
    it(`${f.name}: Texture.toRGBA gives the previous decoder's bytes`, () => {
      const all = byFormat.get(f.format)!.sort((a, b) => a.width * a.height - b.width * b.height);
      expect(all.length).toBeGreaterThan(0);
      let px = 0, compared = 0;
      for (let lo = 0, hi = all.length - 1; lo <= hi && px < BUDGET_MP * 1e6;) {
        for (const tex of lo === hi ? [all[lo]] : [all[lo], all[hi]]) {
          const got = tex.toRGBA();
          expect(got.width).toBe(tex.width);
          expect(got.height).toBe(tex.height);
          expect(firstDifference(got.data, f.reference(tex.sourceData, tex.width, tex.height)), `0x${tex.id.toString(16)}`).toBe(-1);
          px += tex.width * tex.height;
          compared++;
        }
        lo++; hi--;
      }
      expect(compared).toBeGreaterThanOrEqual(Math.min(all.length, 5));
    });
  }
});
