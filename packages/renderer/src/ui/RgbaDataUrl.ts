/**
 * BUG.fingerprint-resist-ui-art — RGBA pixels as a PNG data URL, for the UI's
 * DAT art (`<img>` sources and CSS backgrounds).
 *
 * The usual way is a 2D canvas: putImageData, then toDataURL. Browsers that
 * resist fingerprinting (Firefox `privacy.resistFingerprinting`, the default
 * in Tor Browser, Mullvad Browser and LibreWolf) answer every canvas read
 * (toDataURL, toBlob, getImageData) with scrambled pixels, so every button,
 * field and panel frame the launcher drew that way came out as coloured noise
 * (playwebac.com in Firefox with the pref on, 2026-12-28). Where a read does
 * not give back what was written, the PNG is encoded here from the pixels
 * themselves and no canvas is read. Everywhere else the canvas path is
 * unchanged, so its images are byte for byte what they were.
 */
import { releaseCanvas } from './CanvasBacking.js';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function u32(out: Uint8Array, at: number, v: number): void {
  out[at] = (v >>> 24) & 0xff; out[at + 1] = (v >>> 16) & 0xff; out[at + 2] = (v >>> 8) & 0xff; out[at + 3] = v & 0xff;
}

/** A deflate "stored" block holds at most this many bytes. */
const STORED_MAX = 0xffff;

/**
 * The PNG file for `width` x `height` RGBA pixels (8 bits a channel, straight
 * alpha, rows top to bottom). The image data is stored, not compressed: these
 * are small UI images, and a decoder reads the same pixels either way.
 */
export function encodePng(width: number, height: number, rgba: ArrayLike<number>): Uint8Array {
  const stride = width * 4;
  const rawLen = (stride + 1) * height;
  const blocks = Math.max(1, Math.ceil(rawLen / STORED_MAX));
  const idatLen = 2 + rawLen + blocks * 5 + 4;
  const out = new Uint8Array(8 + (12 + 13) + (12 + idatLen) + 12);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  let at = 8;
  // IHDR
  u32(out, at, 13); out.set([0x49, 0x48, 0x44, 0x52], at + 4);
  u32(out, at + 8, width); u32(out, at + 12, height);
  out[at + 16] = 8; out[at + 17] = 6; out[at + 18] = 0; out[at + 19] = 0; out[at + 20] = 0;
  u32(out, at + 21, crc32(out, at + 4, at + 21));
  at += 25;
  // IDAT: a zlib stream of stored blocks over the filtered rows (filter 0 on each).
  u32(out, at, idatLen); out.set([0x49, 0x44, 0x41, 0x54], at + 4);
  const dataStart = at + 8;
  let w = dataStart;
  out[w++] = 0x78; out[w++] = 0x01;
  let a = 1, b = 0;            // Adler-32 of the filtered rows
  let inBlock = 0, written = 0;
  const put = (v: number): void => {
    if (inBlock === 0) {
      const len = Math.min(STORED_MAX, rawLen - written);
      out[w++] = written + len >= rawLen ? 1 : 0;
      out[w++] = len & 0xff; out[w++] = len >>> 8; out[w++] = ~len & 0xff; out[w++] = (~len >>> 8) & 0xff;
      inBlock = len;
    }
    out[w++] = v; inBlock--; written++;
    a += v; if (a >= 65521) a -= 65521;
    b += a; if (b >= 65521) b -= 65521;
  };
  if (rawLen === 0) { out[w++] = 1; out[w++] = 0; out[w++] = 0; out[w++] = 0xff; out[w++] = 0xff; }
  for (let y = 0; y < height; y++) {
    put(0);
    const row = y * stride;
    for (let x = 0; x < stride; x++) put((rgba[row + x] ?? 0) & 0xff);
  }
  u32(out, w, ((b << 16) | a) >>> 0); w += 4;
  u32(out, w, crc32(out, at + 4, w)); w += 4;
  at = w;
  // IEND
  u32(out, at, 0); out.set([0x49, 0x45, 0x4e, 0x44], at + 4);
  u32(out, at + 8, crc32(out, at + 4, at + 8));
  return out;
}

function base64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** The PNG data URL encoded from the pixels, with no canvas. */
export function encodePngDataUrl(width: number, height: number, rgba: ArrayLike<number>): string {
  return `data:image/png;base64,${base64(encodePng(width, height, rgba))}`;
}

/** The pixels the probe writes: opaque, so nothing is lost to alpha premultiplication. */
const PROBE = 8;
function probePixel(i: number): [number, number, number] {
  return [(i * 37 + 11) & 0xff, (i * 101 + 59) & 0xff, (i * 197 + 3) & 0xff];
}

let readbackExact: boolean | null = null;

/**
 * Whether this browser's 2D canvas gives back the pixels written to it
 * (probed once: an 8x8 opaque pattern, written and read). False under
 * fingerprint resistance. A context that cannot be read at all (test stubs)
 * counts as exact: nothing shows the canvas path is wrong there.
 */
export function canvasReadbackIsExact(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): boolean {
  if (readbackExact !== null) return readbackExact;
  if (!doc) return true;
  let exact = true;
  let canvas: HTMLCanvasElement | null = null;
  try {
    canvas = doc.createElement('canvas');
    canvas.width = PROBE; canvas.height = PROBE;
    const ctx = canvas.getContext('2d');
    if (ctx && typeof ctx.createImageData === 'function' && typeof ctx.getImageData === 'function') {
      const img = ctx.createImageData(PROBE, PROBE);
      for (let i = 0; i < PROBE * PROBE; i++) {
        const [r, g, bl] = probePixel(i);
        img.data[i * 4] = r; img.data[i * 4 + 1] = g; img.data[i * 4 + 2] = bl; img.data[i * 4 + 3] = 255;
      }
      ctx.putImageData(img, 0, 0);
      const back = ctx.getImageData(0, 0, PROBE, PROBE)?.data;
      if (back && back.length === PROBE * PROBE * 4) {
        for (let i = 0; i < PROBE * PROBE && exact; i++) {
          const [r, g, bl] = probePixel(i);
          exact = back[i * 4] === r && back[i * 4 + 1] === g && back[i * 4 + 2] === bl && back[i * 4 + 3] === 255;
        }
      }
    }
  } catch {
    exact = true;
  }
  if (canvas) releaseCanvas(canvas);
  readbackExact = exact;
  return exact;
}

/** Test seam: forget the probe's answer (or force one). */
export function setCanvasReadbackExactForTest(v: boolean | null): void {
  readbackExact = v;
}

/**
 * `width` x `height` RGBA pixels as a PNG data URL: through a 2D canvas where
 * the canvas reads back exactly, encoded here where it does not. Null when
 * there is neither a document nor a way to encode.
 */
export function rgbaToPngDataUrl(width: number, height: number, rgba: ArrayLike<number>): string | null {
  if (typeof document === 'undefined') return null;
  if (!canvasReadbackIsExact()) {
    // An image with no pixels (a streamed texture not resident yet) throws on the canvas path below
    // (createImageData), and callers take the throw as "not ready, ask again". The same here: an
    // empty PNG would be kept as the answer (the launcher's label patches stayed blank).
    if (!(width > 0 && height > 0)) throw new RangeError(`no pixels to encode (${width} x ${height})`);
    return encodePngDataUrl(width, height, rgba);
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const imageData = ctx.createImageData(width, height);
  imageData.data.set(rgba);
  ctx.putImageData(imageData, 0, 0);
  const url = canvas.toDataURL('image/png');
  releaseCanvas(canvas);
  return url;
}
