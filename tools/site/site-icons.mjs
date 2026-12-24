/**
 * playwebac.com's icons, all from one source: the game's portal icon (0x0600106B, 32x32, exported to
 * deploy/web/site-src/art/favicon.png by export-site-art.ts). The game has no larger version of it, so
 * the large sizes repeat its pixels a whole number of times and stay sharp. 16 and 48 are not multiples
 * of 32: they average whole source pixels. build-site.mjs writes them at the site root.
 */
import { PNG } from 'pngjs';

/** The page background (site.css --stone-deep): iOS draws transparent pixels black. */
const APPLE_BACKGROUND = [0x0d, 0x16, 0x28];

const blank = (size) => new PNG({ width: size, height: size });

/** Each pixel repeated n × n. */
function enlarge(src, n) {
  const out = blank(src.width * n);
  for (let y = 0; y < out.height; y++) for (let x = 0; x < out.width; x++) {
    const s = (Math.floor(y / n) * src.width + Math.floor(x / n)) * 4;
    src.data.copy(out.data, (y * out.width + x) * 4, s, s + 4);
  }
  return out;
}

/** Each n × n block averaged, weighted by alpha so transparent pixels don't darken the edge. */
function shrink(src, n) {
  const out = blank(src.width / n);
  for (let y = 0; y < out.height; y++) for (let x = 0; x < out.width; x++) {
    const sum = [0, 0, 0];
    let alpha = 0;
    for (let by = 0; by < n; by++) for (let bx = 0; bx < n; bx++) {
      const s = ((y * n + by) * src.width + x * n + bx) * 4;
      const a = src.data[s + 3];
      for (let k = 0; k < 3; k++) sum[k] += src.data[s + k] * a;
      alpha += a;
    }
    const d = (y * out.width + x) * 4;
    for (let k = 0; k < 3; k++) out.data[d + k] = alpha ? Math.round(sum[k] / alpha) : 0;
    out.data[d + 3] = Math.round(alpha / (n * n));
  }
  return out;
}

/** The icon centred on an opaque square. */
function onBackground(src, size, [r, g, b]) {
  const out = blank(size);
  for (let i = 0; i < out.data.length; i += 4) out.data.set([r, g, b, 255], i);
  const at = (size - src.width) / 2;
  for (let y = 0; y < src.height; y++) for (let x = 0; x < src.width; x++) {
    const s = (y * src.width + x) * 4, d = ((y + at) * size + x + at) * 4;
    const a = src.data[s + 3] / 255;
    for (let k = 0; k < 3; k++) out.data[d + k] = Math.round(src.data[s + k] * a + out.data[d + k] * (1 - a));
  }
  return out;
}

/** A .ico holding each image as a PNG entry. */
function ico(images) {
  const files = images.map((img) => PNG.sync.write(img));
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(1, 2); // type: icon
  head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach((img, i) => {
    const at = 6 + 16 * i;
    head.writeUInt8(img.width, at);
    head.writeUInt8(img.height, at + 1);
    head.writeUInt16LE(1, at + 4); // colour planes
    head.writeUInt16LE(32, at + 6); // bits per pixel
    head.writeUInt32LE(files[i].length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += files[i].length;
  });
  return Buffer.concat([head, ...files]);
}

/** File name at the site root → its bytes. */
export function siteIcons(sourcePng) {
  const icon = PNG.sync.read(sourcePng);
  if (icon.width !== 32 || icon.height !== 32) throw new Error(`the favicon source is ${icon.width}x${icon.height}, not the game's 32x32`);
  const x3 = enlarge(icon, 3);
  return {
    'favicon.ico': ico([shrink(icon, 2), icon, shrink(x3, 2)]),
    'favicon.png': PNG.sync.write(x3),
    'icon-192.png': PNG.sync.write(enlarge(icon, 6)),
    'icon-512.png': PNG.sync.write(enlarge(icon, 16)),
    'apple-touch-icon.png': PNG.sync.write(onBackground(enlarge(icon, 5), 180, APPLE_BACKGROUND)),
  };
}

/** The <link> tags that name them; packages/renderer/index.html carries the same ones. */
export const ICON_LINKS = [
  '<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">',
  '<link rel="icon" type="image/png" href="/favicon.png" sizes="96x96">',
  '<link rel="icon" type="image/png" href="/icon-192.png" sizes="192x192">',
  '<link rel="icon" type="image/png" href="/icon-512.png" sizes="512x512">',
  '<link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180">',
];
