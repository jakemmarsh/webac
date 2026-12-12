/**
 * DXT1/3/5 decode bench: the shipped DxtUtil against the pre-2026-12-12
 * decoder (tests/_harness/dxt-reference.ts), on real textures from the
 * end-of-retail DATs and on random blocks.
 *
 *   npx tsx tools/bench-dxt.ts            (needs dat/client_portal.dat, dat/client_highres.dat)
 *
 * Prints, per format: textures, megapixels, ms per pass for each decoder
 * (best of 7 passes) and the ratio; every output is compared byte for byte.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.ts';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.ts';
import { DxtUtil } from '../packages/dat-parser/src/file-types/DxtUtil.ts';
import { Texture, SurfacePixelFormat } from '../packages/dat-parser/src/file-types/Texture.ts';
import { DxtReference } from '../tests/_harness/dxt-reference.ts';

type Decode = (src: Uint8Array, w: number, h: number) => Uint8Array;
interface Sample { src: Uint8Array; w: number; h: number }
const FORMATS: Array<{ name: string; format: number; blockBytes: number; shipped: Decode; reference: Decode }> = [
  { name: 'DXT1', format: SurfacePixelFormat.PFID_DXT1, blockBytes: 8, shipped: DxtUtil.decompressDxt1, reference: DxtReference.decompressDxt1 },
  { name: 'DXT3', format: SurfacePixelFormat.PFID_DXT3, blockBytes: 16, shipped: DxtUtil.decompressDxt3, reference: DxtReference.decompressDxt3 },
  { name: 'DXT5', format: SurfacePixelFormat.PFID_DXT5, blockBytes: 16, shipped: DxtUtil.decompressDxt5, reference: DxtReference.decompressDxt5 },
];
/** Real textures per format, most pixels first, up to this many megapixels. */
const REAL_MEGAPIXELS = 24;

function realSamples(): Map<number, Sample[]> {
  const out = new Map<number, Sample[]>(FORMATS.map(f => [f.format, []]));
  for (const rel of ['dat/client_portal.dat', 'dat/client_highres.dat']) {
    const path = resolve(import.meta.dirname, '..', rel);
    if (!existsSync(path)) continue;
    const db = new DatDatabase(new FileDatBytes(path));
    for (const id of db.listFileIds(0x06)) {
      const tex = Texture.read(db.getReader(id));
      out.get(tex.format)?.push({ src: tex.sourceData, w: tex.width, h: tex.height });
    }
  }
  for (const [format, list] of out) {
    list.sort((a, b) => b.w * b.h - a.w * a.h);
    let px = 0, n = 0;
    while (n < list.length && px < REAL_MEGAPIXELS * 1e6) px += list[n].w * list[n++].h;
    out.set(format, list.slice(0, n));
  }
  return out;
}

function randomSample(blockBytes: number, w: number, h: number): Sample {
  const src = new Uint8Array(Math.ceil(w / 4) * Math.ceil(h / 4) * blockBytes);
  let s = 0x9e3779b9;
  for (let i = 0; i < src.length; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; src[i] = s & 0xff; }
  return { src, w, h };
}

function bestMs(decode: Decode, samples: Sample[]): number {
  let best = Infinity;
  for (let pass = 0; pass < 7; pass++) {
    const t = performance.now();
    for (const s of samples) decode(s.src, s.w, s.h);
    best = Math.min(best, performance.now() - t);
  }
  return best;
}

function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const real = realSamples();
for (const f of FORMATS) {
  for (const [label, samples] of [['real', real.get(f.format)!], ['random 1024x1024 x4', Array.from({ length: 4 }, () => randomSample(f.blockBytes, 1024, 1024))]] as const) {
    if (samples.length === 0) { console.log(`${f.name} ${label}: no textures`); continue; }
    const identical = samples.every(s => same(f.shipped(s.src, s.w, s.h), f.reference(s.src, s.w, s.h)));
    const mp = samples.reduce((a, s) => a + s.w * s.h, 0) / 1e6;
    bestMs(f.reference, samples); bestMs(f.shipped, samples); // warm both
    const ref = bestMs(f.reference, samples), ship = bestMs(f.shipped, samples);
    console.log(`${f.name} ${label}: ${samples.length} textures, ${mp.toFixed(1)} MP, reference ${ref.toFixed(1)} ms, shipped ${ship.toFixed(1)} ms, ${(ref / ship).toFixed(2)}x, identical ${identical}`);
  }
}
