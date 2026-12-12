/**
 * DXT1/3/5 texture decompression.
 * The arithmetic is ACE DxtUtil.cs's (a port of MonoGame's, Ms-PL license).
 *
 * Output format: RGBA (r,g,b,a) byte order, 4 bytes per pixel.
 *
 * PERF.dxt-decode (2026-12-12): one loop for the three formats, reading the
 * source bytes directly, with the RGB565 expansion in tables, a four-entry
 * colour palette and a sixteen-entry alpha row built once per block, and
 * DXT5's 48-bit alpha indices read as two 24-bit halves (no BigInt). Output
 * is byte-identical to the decoder it replaced (tests/verify-perf-dxt-decode.ts
 * keeps that one as the oracle; tools/bench-dxt.ts times both).
 */

/** ACE ConvertRgb565ToRgb888, per channel: 5-bit (red, blue) and 6-bit (green). */
const EXPAND5 = new Uint8Array(32);
const EXPAND6 = new Uint8Array(64);
for (let v = 0; v < 32; v++) { const t = v * 255 + 16; EXPAND5[v] = ((t / 32 + t) / 32) | 0; }
for (let v = 0; v < 64; v++) { const t = v * 255 + 32; EXPAND6[v] = ((t / 64 + t) / 64) | 0; }

/** The block's four colours (RGBA each; alpha is DXT1's) and, for DXT3 / DXT5, its sixteen pixel alphas. */
const palette = new Uint8Array(16);
const alphas = new Uint8Array(16);
const alphaRamp = new Uint8Array(8);

type DxtFormat = 1 | 3 | 5;

function decompress(src: Uint8Array, width: number, height: number, format: DxtFormat): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  const blocksX = ((width + 3) / 4) | 0;
  const blocksY = ((height + 3) / 4) | 0;
  const blockBytes = format === 1 ? 8 : 16;
  // Truncated data is an error, as it was when the bytes were read through a DataView.
  if (src.length < blocksX * blocksY * blockBytes) throw new RangeError('DXT data is shorter than its blocks');

  let o = 0;
  for (let by = 0; by < blocksY; by++) {
    const y0 = by << 2;
    const rows = Math.min(4, height - y0);
    for (let bx = 0; bx < blocksX; bx++, o += blockBytes) {
      const x0 = bx << 2;
      const cols = Math.min(4, width - x0);

      if (format === 3) {
        // 4-bit alpha per pixel, low nibble first, widened to 8 bits.
        for (let i = 0; i < 8; i++) {
          const byte = src[o + i];
          alphas[i << 1] = (byte & 0x0f) * 17;
          alphas[(i << 1) + 1] = (byte >> 4) * 17;
        }
      } else if (format === 5) {
        const a0 = src[o], a1 = src[o + 1];
        alphaRamp[0] = a0;
        alphaRamp[1] = a1;
        if (a0 > a1) {
          for (let k = 2; k < 8; k++) alphaRamp[k] = (((8 - k) * a0 + (k - 1) * a1) / 7) | 0;
        } else {
          for (let k = 2; k < 6; k++) alphaRamp[k] = (((6 - k) * a0 + (k - 1) * a1) / 5) | 0;
          alphaRamp[6] = 0;
          alphaRamp[7] = 0xff;
        }
        // 16 × 3-bit indices: pixels 0-7 in bytes 2-4, pixels 8-15 in bytes 5-7.
        const lo = src[o + 2] | (src[o + 3] << 8) | (src[o + 4] << 16);
        const hi = src[o + 5] | (src[o + 6] << 8) | (src[o + 7] << 16);
        for (let i = 0; i < 8; i++) {
          alphas[i] = alphaRamp[(lo >> (3 * i)) & 7];
          alphas[i + 8] = alphaRamp[(hi >> (3 * i)) & 7];
        }
      }

      const c = format === 1 ? o : o + 8;
      const c0 = src[c] | (src[c + 1] << 8);
      const c1 = src[c + 2] | (src[c + 3] << 8);
      const indices = src[c + 4] | (src[c + 5] << 8) | (src[c + 6] << 16) | (src[c + 7] << 24);
      const r0 = EXPAND5[c0 >> 11], g0 = EXPAND6[(c0 >> 5) & 0x3f], b0 = EXPAND5[c0 & 0x1f];
      const r1 = EXPAND5[c1 >> 11], g1 = EXPAND6[(c1 >> 5) & 0x3f], b1 = EXPAND5[c1 & 0x1f];
      palette[0] = r0; palette[1] = g0; palette[2] = b0; palette[3] = 255;
      palette[4] = r1; palette[5] = g1; palette[6] = b1; palette[7] = 255;
      if (format !== 1 || c0 > c1) {
        palette[8] = ((2 * r0 + r1) / 3) | 0; palette[9] = ((2 * g0 + g1) / 3) | 0; palette[10] = ((2 * b0 + b1) / 3) | 0; palette[11] = 255;
        palette[12] = ((r0 + 2 * r1) / 3) | 0; palette[13] = ((g0 + 2 * g1) / 3) | 0; palette[14] = ((b0 + 2 * b1) / 3) | 0; palette[15] = 255;
      } else {
        // DXT1 with c0 <= c1: the midpoint, then transparent black.
        palette[8] = ((r0 + r1) / 2) | 0; palette[9] = ((g0 + g1) / 2) | 0; palette[10] = ((b0 + b1) / 2) | 0; palette[11] = 255;
        palette[12] = 0; palette[13] = 0; palette[14] = 0; palette[15] = 0;
      }

      for (let py = 0; py < rows; py++) {
        let d = ((y0 + py) * width + x0) << 2;
        for (let px = 0, i = py << 2; px < cols; px++, i++, d += 4) {
          const p = ((indices >> (i << 1)) & 3) << 2;
          out[d] = palette[p];
          out[d + 1] = palette[p + 1];
          out[d + 2] = palette[p + 2];
          out[d + 3] = format === 1 ? palette[p + 3] : alphas[i];
        }
      }
    }
  }
  return out;
}

export class DxtUtil {
  static decompressDxt1(sourceData: Uint8Array, width: number, height: number): Uint8Array {
    return decompress(sourceData, width, height, 1);
  }

  static decompressDxt3(sourceData: Uint8Array, width: number, height: number): Uint8Array {
    return decompress(sourceData, width, height, 3);
  }

  static decompressDxt5(sourceData: Uint8Array, width: number, height: number): Uint8Array {
    return decompress(sourceData, width, height, 5);
  }
}
