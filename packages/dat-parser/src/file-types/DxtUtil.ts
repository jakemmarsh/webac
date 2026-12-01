/**
 * DXT1/3/5 texture decompression.
 * Ported from MonoGame (Ms-PL license) via ACE DxtUtil.cs.
 *
 * Output format: RGBA (r,g,b,a) byte order, 4 bytes per pixel.
 */

// Scratch tables reused across blocks (decode is synchronous and single-threaded):
// 4 colour entries as r,g,b,a quads, and the 8 DXT5 alpha values.
const palette = new Uint8Array(16);
const alphaTable = new Uint8Array(8);

/** Expand a 565 colour to 888 into palette[o..o+2] with the original rounding. */
function setRgb565(color: number, o: number): void {
  let temp: number;
  temp = (color >> 11) * 255 + 16;
  palette[o] = ((temp / 32 + temp) / 32) | 0;
  temp = ((color & 0x07e0) >> 5) * 255 + 32;
  palette[o + 1] = ((temp / 64 + temp) / 64) | 0;
  temp = (color & 0x001f) * 255 + 16;
  palette[o + 2] = ((temp / 32 + temp) / 32) | 0;
}

/** Build the 4-entry colour palette. `fourColor` selects the c0 > c1 (or DXT3/5) interpolation. */
function buildPalette(c0: number, c1: number, fourColor: boolean): void {
  setRgb565(c0, 0);
  setRgb565(c1, 4);
  const r0 = palette[0], g0 = palette[1], b0 = palette[2];
  const r1 = palette[4], g1 = palette[5], b1 = palette[6];
  palette[3] = 255;
  palette[7] = 255;
  if (fourColor) {
    palette[8] = ((2 * r0 + r1) / 3) | 0; palette[9] = ((2 * g0 + g1) / 3) | 0; palette[10] = ((2 * b0 + b1) / 3) | 0; palette[11] = 255;
    palette[12] = ((r0 + 2 * r1) / 3) | 0; palette[13] = ((g0 + 2 * g1) / 3) | 0; palette[14] = ((b0 + 2 * b1) / 3) | 0; palette[15] = 255;
  } else {
    palette[8] = ((r0 + r1) / 2) | 0; palette[9] = ((g0 + g1) / 2) | 0; palette[10] = ((b0 + b1) / 2) | 0; palette[11] = 255;
    palette[12] = 0; palette[13] = 0; palette[14] = 0; palette[15] = 0;
  }
}

/**
 * Write one 4x4 block's colour (and optional per-pixel alpha) into imageData.
 * alphaMode: 0 = alpha from palette, 1 = DXT3 (alpha lo/hi 32-bit words of nibbles), 2 = DXT5 (alphaTable + 24-bit index halves).
 */
function writeBlock(
  x: number, y: number, width: number, height: number, imageData: Uint8Array,
  lookupTable: number, alphaMode: number, aLo: number, aHi: number,
): void {
  for (let blockY = 0; blockY < 4; blockY++) {
    const py = (y << 2) + blockY;
    for (let blockX = 0; blockX < 4; blockX++) {
      const px = (x << 2) + blockX;
      if (px >= width || py >= height) continue;
      const i = 4 * blockY + blockX;
      const po = ((lookupTable >> (2 * i)) & 0x03) << 2;
      const offset = ((py * width) + px) << 2;
      imageData[offset] = palette[po];
      imageData[offset + 1] = palette[po + 1];
      imageData[offset + 2] = palette[po + 2];
      let a: number;
      if (alphaMode === 0) {
        a = palette[po + 3];
      } else if (alphaMode === 1) {
        // 4-bit alpha, nibble i of the 64-bit field, replicated to 8 bits.
        const nib = i < 8 ? (aLo >> (4 * i)) & 0x0f : (aHi >> (4 * (i - 8))) & 0x0f;
        a = nib | (nib << 4);
      } else {
        a = alphaTable[i < 8 ? (aLo >> (3 * i)) & 7 : (aHi >> (3 * (i - 8))) & 7];
      }
      imageData[offset + 3] = a;
    }
  }
}

function decompressDxt1Block(
  data: DataView, dataOffset: number, x: number, y: number, width: number, height: number, imageData: Uint8Array,
): number {
  const c0 = data.getUint16(dataOffset, true);
  const c1 = data.getUint16(dataOffset + 2, true);
  dataOffset += 4;
  const lookupTable = data.getUint32(dataOffset, true);
  dataOffset += 4;
  buildPalette(c0, c1, c0 > c1);
  writeBlock(x, y, width, height, imageData, lookupTable, 0, 0, 0);
  return dataOffset;
}

function decompressDxt3Block(
  data: DataView, dataOffset: number, x: number, y: number, width: number, height: number, imageData: Uint8Array,
): number {
  const aLo = data.getUint32(dataOffset, true);
  const aHi = data.getUint32(dataOffset + 4, true);
  dataOffset += 8;
  const c0 = data.getUint16(dataOffset, true);
  const c1 = data.getUint16(dataOffset + 2, true);
  dataOffset += 4;
  const lookupTable = data.getUint32(dataOffset, true);
  dataOffset += 4;
  buildPalette(c0, c1, true);
  writeBlock(x, y, width, height, imageData, lookupTable, 1, aLo, aHi);
  return dataOffset;
}

function decompressDxt5Block(
  data: DataView, dataOffset: number, x: number, y: number, width: number, height: number, imageData: Uint8Array,
): number {
  const alpha0 = data.getUint8(dataOffset++);
  const alpha1 = data.getUint8(dataOffset++);

  // 48-bit alpha index mask as two 24-bit halves (pixels 0-7, pixels 8-15); no BigInt.
  const aLo = data.getUint8(dataOffset) | (data.getUint8(dataOffset + 1) << 8) | (data.getUint8(dataOffset + 2) << 16);
  const aHi = data.getUint8(dataOffset + 3) | (data.getUint8(dataOffset + 4) << 8) | (data.getUint8(dataOffset + 5) << 16);
  dataOffset += 6;

  const c0 = data.getUint16(dataOffset, true);
  const c1 = data.getUint16(dataOffset + 2, true);
  dataOffset += 4;
  const lookupTable = data.getUint32(dataOffset, true);
  dataOffset += 4;

  alphaTable[0] = alpha0;
  alphaTable[1] = alpha1;
  if (alpha0 > alpha1) {
    for (let k = 2; k < 8; k++) alphaTable[k] = (((8 - k) * alpha0 + (k - 1) * alpha1) / 7) | 0;
  } else {
    for (let k = 2; k < 6; k++) alphaTable[k] = (((6 - k) * alpha0 + (k - 1) * alpha1) / 5) | 0;
    alphaTable[6] = 0;
    alphaTable[7] = 0xff;
  }

  buildPalette(c0, c1, true);
  writeBlock(x, y, width, height, imageData, lookupTable, 2, aLo, aHi);
  return dataOffset;
}

export class DxtUtil {
  static decompressDxt1(sourceData: Uint8Array, width: number, height: number): Uint8Array {
    const imageData = new Uint8Array(width * height * 4);
    const view = new DataView(sourceData.buffer, sourceData.byteOffset, sourceData.byteLength);
    const blockCountX = ((width + 3) / 4) | 0;
    const blockCountY = ((height + 3) / 4) | 0;
    let offset = 0;

    for (let y = 0; y < blockCountY; y++) {
      for (let x = 0; x < blockCountX; x++) {
        offset = decompressDxt1Block(view, offset, x, y, width, height, imageData);
      }
    }

    return imageData;
  }

  static decompressDxt3(sourceData: Uint8Array, width: number, height: number): Uint8Array {
    const imageData = new Uint8Array(width * height * 4);
    const view = new DataView(sourceData.buffer, sourceData.byteOffset, sourceData.byteLength);
    const blockCountX = ((width + 3) / 4) | 0;
    const blockCountY = ((height + 3) / 4) | 0;
    let offset = 0;

    for (let y = 0; y < blockCountY; y++) {
      for (let x = 0; x < blockCountX; x++) {
        offset = decompressDxt3Block(view, offset, x, y, width, height, imageData);
      }
    }

    return imageData;
  }

  static decompressDxt5(sourceData: Uint8Array, width: number, height: number): Uint8Array {
    const imageData = new Uint8Array(width * height * 4);
    const view = new DataView(sourceData.buffer, sourceData.byteOffset, sourceData.byteLength);
    const blockCountX = ((width + 3) / 4) | 0;
    const blockCountY = ((height + 3) / 4) | 0;
    let offset = 0;

    for (let y = 0; y < blockCountY; y++) {
      for (let x = 0; x < blockCountX; x++) {
        offset = decompressDxt5Block(view, offset, x, y, width, height, imageData);
      }
    }

    return imageData;
  }
}
