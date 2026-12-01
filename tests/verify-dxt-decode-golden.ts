/**
 * DXT1/3/5 decode golden test: the optimised decoder in DxtUtil.ts (no BigInt, no per-block
 * array allocations, DXT buffers returned directly from Texture.toRGBA) must be BYTE-IDENTICAL
 * to the pre-change implementation for every input.
 *
 * The ORACLE below is the origin/main (d810a5a) decoder copied verbatim (renamed only).
 * Do not "fix" or optimise it. Inputs come from a local seeded LCG, never the global RNG.
 */
import { describe, it, expect } from 'vitest';
import { DxtUtil } from '../packages/dat-parser/src/file-types/DxtUtil';
import { Texture, SurfacePixelFormat } from '../packages/dat-parser/src/file-types/Texture';

// ---------------------------------------------------------------- pre-change oracle (verbatim)
function oracleConvertRgb565(color: number): [number, number, number] {
  let temp: number;
  temp = (color >> 11) * 255 + 16;
  const r = ((temp / 32 + temp) / 32) | 0;
  temp = ((color & 0x07e0) >> 5) * 255 + 32;
  const g = ((temp / 64 + temp) / 64) | 0;
  temp = (color & 0x001f) * 255 + 16;
  const b = ((temp / 32 + temp) / 32) | 0;
  return [r, g, b];
}

function oracleDecompressDxt1Block(
  data: DataView,
  dataOffset: number,
  x: number,
  y: number,
  width: number,
  height: number,
  imageData: Uint8Array,
): number {
  const c0 = data.getUint16(dataOffset, true);
  const c1 = data.getUint16(dataOffset + 2, true);
  dataOffset += 4;

  const [r0, g0, b0] = oracleConvertRgb565(c0);
  const [r1, g1, b1] = oracleConvertRgb565(c1);

  const lookupTable = data.getUint32(dataOffset, true);
  dataOffset += 4;

  for (let blockY = 0; blockY < 4; blockY++) {
    for (let blockX = 0; blockX < 4; blockX++) {
      let r = 0, g = 0, b = 0, a = 255;
      const index = (lookupTable >> (2 * (4 * blockY + blockX))) & 0x03;

      if (c0 > c1) {
        switch (index) {
          case 0: r = r0; g = g0; b = b0; break;
          case 1: r = r1; g = g1; b = b1; break;
          case 2: r = ((2 * r0 + r1) / 3) | 0; g = ((2 * g0 + g1) / 3) | 0; b = ((2 * b0 + b1) / 3) | 0; break;
          case 3: r = ((r0 + 2 * r1) / 3) | 0; g = ((g0 + 2 * g1) / 3) | 0; b = ((b0 + 2 * b1) / 3) | 0; break;
        }
      } else {
        switch (index) {
          case 0: r = r0; g = g0; b = b0; break;
          case 1: r = r1; g = g1; b = b1; break;
          case 2: r = ((r0 + r1) / 2) | 0; g = ((g0 + g1) / 2) | 0; b = ((b0 + b1) / 2) | 0; break;
          case 3: r = 0; g = 0; b = 0; a = 0; break;
        }
      }

      const px = (x << 2) + blockX;
      const py = (y << 2) + blockY;
      if (px < width && py < height) {
        const offset = ((py * width) + px) << 2;
        imageData[offset] = r;
        imageData[offset + 1] = g;
        imageData[offset + 2] = b;
        imageData[offset + 3] = a;
      }
    }
  }

  return dataOffset;
}

function oracleDecompressDxt3Block(
  data: DataView,
  dataOffset: number,
  x: number,
  y: number,
  width: number,
  height: number,
  imageData: Uint8Array,
): number {
  // Read 8 alpha bytes
  const alphaBytes: number[] = [];
  for (let i = 0; i < 8; i++) {
    alphaBytes.push(data.getUint8(dataOffset++));
  }

  const c0 = data.getUint16(dataOffset, true);
  const c1 = data.getUint16(dataOffset + 2, true);
  dataOffset += 4;

  const [r0, g0, b0] = oracleConvertRgb565(c0);
  const [r1, g1, b1] = oracleConvertRgb565(c1);

  const lookupTable = data.getUint32(dataOffset, true);
  dataOffset += 4;

  let alphaIndex = 0;
  for (let blockY = 0; blockY < 4; blockY++) {
    for (let blockX = 0; blockX < 4; blockX++) {
      let r = 0, g = 0, b = 0, a = 0;
      const index = (lookupTable >> (2 * (4 * blockY + blockX))) & 0x03;

      // Extract 4-bit alpha
      const byteIdx = alphaIndex >> 1;
      if ((alphaIndex & 1) === 0) {
        a = (alphaBytes[byteIdx] & 0x0f) | ((alphaBytes[byteIdx] & 0x0f) << 4);
      } else {
        a = (alphaBytes[byteIdx] & 0xf0) | ((alphaBytes[byteIdx] & 0xf0) >> 4);
      }
      alphaIndex++;

      switch (index) {
        case 0: r = r0; g = g0; b = b0; break;
        case 1: r = r1; g = g1; b = b1; break;
        case 2: r = ((2 * r0 + r1) / 3) | 0; g = ((2 * g0 + g1) / 3) | 0; b = ((2 * b0 + b1) / 3) | 0; break;
        case 3: r = ((r0 + 2 * r1) / 3) | 0; g = ((g0 + 2 * g1) / 3) | 0; b = ((b0 + 2 * b1) / 3) | 0; break;
      }

      const px = (x << 2) + blockX;
      const py = (y << 2) + blockY;
      if (px < width && py < height) {
        const offset = ((py * width) + px) << 2;
        imageData[offset] = r;
        imageData[offset + 1] = g;
        imageData[offset + 2] = b;
        imageData[offset + 3] = a;
      }
    }
  }

  return dataOffset;
}

function oracleDecompressDxt5Block(
  data: DataView,
  dataOffset: number,
  x: number,
  y: number,
  width: number,
  height: number,
  imageData: Uint8Array,
): number {
  const alpha0 = data.getUint8(dataOffset++);
  const alpha1 = data.getUint8(dataOffset++);

  // Read 6 bytes of alpha mask (48 bits)
  let alphaMask = 0n;
  for (let i = 0; i < 6; i++) {
    alphaMask += BigInt(data.getUint8(dataOffset++)) << BigInt(i * 8);
  }

  const c0 = data.getUint16(dataOffset, true);
  const c1 = data.getUint16(dataOffset + 2, true);
  dataOffset += 4;

  const [r0, g0, b0] = oracleConvertRgb565(c0);
  const [r1, g1, b1] = oracleConvertRgb565(c1);

  const lookupTable = data.getUint32(dataOffset, true);
  dataOffset += 4;

  for (let blockY = 0; blockY < 4; blockY++) {
    for (let blockX = 0; blockX < 4; blockX++) {
      let r = 0, g = 0, b = 0, a = 255;
      const index = (lookupTable >> (2 * (4 * blockY + blockX))) & 0x03;

      const alphaIdx = Number((alphaMask >> BigInt(3 * (4 * blockY + blockX))) & 0x07n);
      if (alphaIdx === 0) {
        a = alpha0;
      } else if (alphaIdx === 1) {
        a = alpha1;
      } else if (alpha0 > alpha1) {
        a = (((8 - alphaIdx) * alpha0 + (alphaIdx - 1) * alpha1) / 7) | 0;
      } else if (alphaIdx === 6) {
        a = 0;
      } else if (alphaIdx === 7) {
        a = 0xff;
      } else {
        a = (((6 - alphaIdx) * alpha0 + (alphaIdx - 1) * alpha1) / 5) | 0;
      }

      switch (index) {
        case 0: r = r0; g = g0; b = b0; break;
        case 1: r = r1; g = g1; b = b1; break;
        case 2: r = ((2 * r0 + r1) / 3) | 0; g = ((2 * g0 + g1) / 3) | 0; b = ((2 * b0 + b1) / 3) | 0; break;
        case 3: r = ((r0 + 2 * r1) / 3) | 0; g = ((g0 + 2 * g1) / 3) | 0; b = ((b0 + 2 * b1) / 3) | 0; break;
      }

      const px = (x << 2) + blockX;
      const py = (y << 2) + blockY;
      if (px < width && py < height) {
        const offset = ((py * width) + px) << 2;
        imageData[offset] = r;
        imageData[offset + 1] = g;
        imageData[offset + 2] = b;
        imageData[offset + 3] = a;
      }
    }
  }

  return dataOffset;
}

class OracleDxt {
  static oracleDxt1(sourceData: Uint8Array, width: number, height: number): Uint8Array {
    const imageData = new Uint8Array(width * height * 4);
    const view = new DataView(sourceData.buffer, sourceData.byteOffset, sourceData.byteLength);
    const blockCountX = ((width + 3) / 4) | 0;
    const blockCountY = ((height + 3) / 4) | 0;
    let offset = 0;

    for (let y = 0; y < blockCountY; y++) {
      for (let x = 0; x < blockCountX; x++) {
        offset = oracleDecompressDxt1Block(view, offset, x, y, width, height, imageData);
      }
    }

    return imageData;
  }

  static oracleDxt3(sourceData: Uint8Array, width: number, height: number): Uint8Array {
    const imageData = new Uint8Array(width * height * 4);
    const view = new DataView(sourceData.buffer, sourceData.byteOffset, sourceData.byteLength);
    const blockCountX = ((width + 3) / 4) | 0;
    const blockCountY = ((height + 3) / 4) | 0;
    let offset = 0;

    for (let y = 0; y < blockCountY; y++) {
      for (let x = 0; x < blockCountX; x++) {
        offset = oracleDecompressDxt3Block(view, offset, x, y, width, height, imageData);
      }
    }

    return imageData;
  }

  static oracleDxt5(sourceData: Uint8Array, width: number, height: number): Uint8Array {
    const imageData = new Uint8Array(width * height * 4);
    const view = new DataView(sourceData.buffer, sourceData.byteOffset, sourceData.byteLength);
    const blockCountX = ((width + 3) / 4) | 0;
    const blockCountY = ((height + 3) / 4) | 0;
    let offset = 0;

    for (let y = 0; y < blockCountY; y++) {
      for (let x = 0; x < blockCountX; x++) {
        offset = oracleDecompressDxt5Block(view, offset, x, y, width, height, imageData);
      }
    }

    return imageData;
  }
}

// ---------------------------------------------------------------- helpers

function makeLcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s >>> 8;
  };
}

function randomBytes(n: number, seed: number): Uint8Array {
  const next = makeLcg(seed);
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = next() & 0xff;
  return out;
}

function blockCount(w: number, h: number): number {
  return (((w + 3) / 4) | 0) * (((h + 3) / 4) | 0);
}

type Fmt = 'dxt1' | 'dxt3' | 'dxt5';
const BLOCK_BYTES: Record<Fmt, number> = { dxt1: 8, dxt3: 16, dxt5: 16 };

function decodeNew(fmt: Fmt, src: Uint8Array, w: number, h: number): Uint8Array {
  return fmt === 'dxt1' ? DxtUtil.decompressDxt1(src, w, h)
    : fmt === 'dxt3' ? DxtUtil.decompressDxt3(src, w, h)
      : DxtUtil.decompressDxt5(src, w, h);
}

function decodeOld(fmt: Fmt, src: Uint8Array, w: number, h: number): Uint8Array {
  return fmt === 'dxt1' ? OracleDxt.oracleDxt1(src, w, h)
    : fmt === 'dxt3' ? OracleDxt.oracleDxt3(src, w, h)
      : OracleDxt.oracleDxt5(src, w, h);
}

function expectIdentical(fmt: Fmt, src: Uint8Array, w: number, h: number, label: string): void {
  const a = decodeOld(fmt, src, w, h);
  const b = decodeNew(fmt, src, w, h);
  expect(b.length, `${label} length`).toBe(w * h * 4);
  expect(b.length).toBe(a.length);
  // Buffer equality without building huge diff strings on failure.
  let firstDiff = -1;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) { firstDiff = i; break; }
  }
  expect(firstDiff, `${label}: first differing byte index`).toBe(-1);
}

/** One 8-byte colour half: c0, c1 (LE u16) + 32-bit lookup (LE). */
function colourBlock(c0: number, c1: number, lookup: number): number[] {
  return [c0 & 0xff, c0 >> 8, c1 & 0xff, c1 >> 8, lookup & 0xff, (lookup >>> 8) & 0xff, (lookup >>> 16) & 0xff, (lookup >>> 24) & 0xff];
}

function repeatBlock(block: number[], count: number): Uint8Array {
  const out = new Uint8Array(block.length * count);
  for (let i = 0; i < count; i++) out.set(block, i * block.length);
  return out;
}

const SIZES: Array<[number, number]> = [[4, 4], [8, 8], [64, 64], [5, 3], [1, 1], [13, 7], [256, 256], [3, 9], [17, 1], [2, 16]];

describe('DXT decode is byte-identical to the pre-change decoder', () => {
  for (const fmt of ['dxt1', 'dxt3', 'dxt5'] as Fmt[]) {
    for (const [w, h] of SIZES) {
      it(`${fmt} random ${w}x${h}`, () => {
        for (let seed = 1; seed <= 3; seed++) {
          const src = randomBytes(blockCount(w, h) * BLOCK_BYTES[fmt], seed * 7919 + w * 31 + h);
          expectIdentical(fmt, src, w, h, `${fmt} ${w}x${h} seed ${seed}`);
        }
      });
    }
  }

  it('dxt1 c0 > c1 (4-colour) and c0 <= c1 (3-colour + transparent), every lookup index', () => {
    // Lookup 0xE4E4E4E4 = indices 0,1,2,3 repeating.
    for (const [c0, c1] of [[0xffff, 0x0000], [0x0000, 0xffff], [0x1234, 0x1234], [0x07e0, 0xf800], [0xf800, 0x07e0], [0x8410, 0x8411], [0x0001, 0x0000]]) {
      const src = repeatBlock(colourBlock(c0, c1, 0xe4e4e4e4), 4);
      expectIdentical('dxt1', src, 4, 16, `dxt1 c0=${c0} c1=${c1}`);
      expectIdentical('dxt1', src, 3, 13, `dxt1 odd c0=${c0} c1=${c1}`);
    }
    // c0 == c1 must take the 3-colour path (c0 > c1 is false).
    const eq = colourBlock(0x4321, 0x4321, 0xe4e4e4e4);
    const d = DxtUtil.decompressDxt1(Uint8Array.from(eq), 4, 4);
    expect(d[3 * 4 + 3], 'index 3 transparent when c0 <= c1').toBe(0);
  });

  it('dxt3 explicit alpha nibbles incl. 0x0 / 0xf / mixed, all lookups', () => {
    for (const alphaPattern of [
      [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
      [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
      [0x10, 0x32, 0x54, 0x76, 0x98, 0xba, 0xdc, 0xfe],
      [0xef, 0xcd, 0xab, 0x89, 0x67, 0x45, 0x23, 0x01],
      [0x80, 0x7f, 0x01, 0xfe, 0x55, 0xaa, 0x0f, 0xf0],
    ]) {
      const blk = [...alphaPattern, ...colourBlock(0xf81f, 0x07e0, 0xe4e4e4e4)];
      const src = repeatBlock(blk, 4);
      expectIdentical('dxt3', src, 8, 8, 'dxt3 forced alpha');
      expectIdentical('dxt3', src, 7, 5, 'dxt3 forced alpha odd');
    }
  });

  it('dxt5 both alpha modes (alpha0 > alpha1 and <=), every index 0-7', () => {
    // Index masks cycling through all 8 values: 16 pixels * 3 bits = 48 bits.
    const masks: number[][] = [];
    for (let rot = 0; rot < 8; rot++) {
      let bits = 0n;
      for (let p = 0; p < 16; p++) bits |= BigInt((p + rot) & 7) << BigInt(3 * p);
      const bytes: number[] = [];
      for (let k = 0; k < 6; k++) bytes.push(Number((bits >> BigInt(8 * k)) & 0xffn));
      masks.push(bytes);
    }
    masks.push([0xff, 0xff, 0xff, 0xff, 0xff, 0xff], [0, 0, 0, 0, 0, 0], [0x92, 0x24, 0x49, 0x92, 0x24, 0x49]);
    const alphaPairs: Array<[number, number]> = [[255, 0], [0, 255], [200, 17], [17, 200], [90, 90], [1, 0], [0, 1], [255, 254], [128, 127]];
    for (const [a0, a1] of alphaPairs) {
      for (const mask of masks) {
        const blk = [a0, a1, ...mask, ...colourBlock(0xabcd, 0x1357, 0xe4e4e4e4)];
        const src = repeatBlock(blk, 4);
        expectIdentical('dxt5', src, 8, 8, `dxt5 a0=${a0} a1=${a1}`);
        expectIdentical('dxt5', src, 6, 7, `dxt5 odd a0=${a0} a1=${a1}`);
      }
    }
  });

  it('every 565 endpoint value decodes identically (DXT1, 65536 endpoints)', () => {
    // 4 pixels per block: lookup 0xE4 -> indices 0,1,2,3 so both endpoints and both interpolants show.
    const n = 65536;
    const src = new Uint8Array(n * 8);
    const next = makeLcg(99);
    for (let i = 0; i < n; i++) {
      const c1 = next() & 0xffff;
      src.set(colourBlock(i, c1, 0xe4e4e4e4), i * 8);
    }
    expectIdentical('dxt1', src, 4 * 256, 4 * 256, 'dxt1 endpoint sweep');
  });

  it('Texture.toRGBA returns a w*h*4 buffer identical to the oracle for DXT1/3/5, and keeps the length-0 path', () => {
    const cases: Array<[Fmt, SurfacePixelFormat]> = [
      ['dxt1', SurfacePixelFormat.PFID_DXT1], ['dxt3', SurfacePixelFormat.PFID_DXT3], ['dxt5', SurfacePixelFormat.PFID_DXT5],
    ];
    for (const [fmt, pf] of cases) {
      for (const [w, h] of [[13, 7], [64, 64]] as Array<[number, number]>) {
        const src = randomBytes(blockCount(w, h) * BLOCK_BYTES[fmt], 4242 + w);
        const tex = new Texture();
        tex.width = w;
        tex.height = h;
        tex.format = pf;
        tex.length = src.length;
        tex.sourceData = src;
        const out = tex.toRGBA();
        expect(out.width).toBe(w);
        expect(out.height).toBe(h);
        expect(out.data.length).toBe(w * h * 4);
        expect(Object.keys(out).sort()).toEqual(['data', 'height', 'width']);
        expect(Buffer.compare(Buffer.from(out.data), Buffer.from(decodeOld(fmt, src, w, h)))).toBe(0);
        // Each call yields its own buffer (callers may mutate one without affecting another).
        expect(tex.toRGBA().data).not.toBe(out.data);
      }
      const empty = new Texture();
      empty.width = 5;
      empty.height = 3;
      empty.format = pf;
      empty.length = 0;
      empty.sourceData = new Uint8Array(0);
      const e = empty.toRGBA();
      expect(e.data.length).toBe(5 * 3 * 4);
      expect(e.data.every((v) => v === 0)).toBe(true);
    }
  });
});
