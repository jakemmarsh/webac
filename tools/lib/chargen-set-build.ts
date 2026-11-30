/**
 * DreamWeave chargen preview set: plan and build (in memory) from a local
 * portal.dat. What a build READS is not restated here: it is the fork's own
 * ChargenPrefetch id sets (chargenBaseIds / chargenOptionIds /
 * chargenAppearanceIds) over chargenSources, walked down to files by the
 * client's own DatClosure. This module classifies the result into the format
 * of packages/renderer/src/dreamweave/chargenSet/format.ts:
 *
 *   structural  every file the id computation reads (recorded as it happens)
 *   small       reachable, gzip -6 under SMALL_GZIP_LIMIT  -> inside the pack
 *   big         reachable, gzip -6 at or above it          -> o/<sha256>, shared
 *
 * Used by tools/build-chargen-set.ts (writes the tree) and
 * tests/verify-chargen-set-coverage.ts (feeds a strict resident DAT from it).
 */
import { gzipSync } from 'node:zlib';
import type { DatDatabase } from '../../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../../packages/dat-parser/src/DatReader.js';
import { CharacterGenerator, type SexCG } from '../../packages/dat-parser/src/file-types/CharacterGenerator.js';
import { DatClosure, type ClosureStore } from '../../packages/renderer/src/dat/streaming/DatClosure.js';
import { fileKey, splitFileKey } from '../../packages/renderer/src/dat/streaming/DatStore.js';
import { chargenAppearanceIds, chargenBaseIds, chargenOptionIds } from '../../packages/renderer/src/models/ChargenPrefetch.js';
import { chargenSetupId } from '../../packages/renderer/src/ui/BarberModel.js';
import {
  CHARGEN_ALLOWED_TYPES, CHARGEN_FILE_ID, CHARGEN_SET_VERSION, SMALL_GZIP_LIMIT, bigFilesNeeded, hashBytes, isAllowedChargenId, writePack, writePointer,
  type ChargenPackIndex, type ChargenPointer, type IndexEntry, type PointerPack,
} from '../../packages/renderer/src/dreamweave/chargenSet/format.js';
import { chargenSources } from '../measure-chargen-prefetch.js';
import { LocalClosureStore } from './area-packs.js';

/** gzip level 6, header mtime 0, OS byte pinned: same bytes on every run on one machine and Node version (zlib's deflate output is not specified across versions). */
export function gzipStable(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(gzipSync(data, { level: 6 }));
  out[4] = out[5] = out[6] = out[7] = 0; // mtime
  out[9] = 0xff; // OS: unknown (zlib writes the host's code)
  return out;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Appearance = any;

/** The default figure's appearance fields (the first choice of every list). */
export function defaultAppearance(sex: SexCG): Appearance {
  return {
    hairStyle: sex.hairStyleList.length ? 0 : -1, hairColor: 0, hairHue: 0, eyesStrip: 0, eyeColor: 0, noseStyle: 0, mouthStyle: 0, skinHue: 0,
    headgearStyle: -1, headgearColor: 0, headgearHue: 0, shirtStyle: 0, shirtColor: 0, shirtHue: 0, pantsStyle: 0, pantsColor: 0, pantsHue: 0,
    footwearStyle: 0, footwearColor: 0, footwearHue: 0,
  };
}

/** One click on the Appearance page: exactly one field of the default figure changed, over every option value. */
export function chargenClickVariants(sex: SexCG): Array<[string, Appearance]> {
  const app = defaultAppearance(sex);
  const v: Array<[string, Appearance]> = [];
  sex.hairStyleList.forEach((_, i) => v.push([`hair${i}`, { ...app, hairStyle: i }]));
  sex.hairColorList.forEach((_, i) => v.push([`haircol${i}`, { ...app, hairColor: i }]));
  sex.eyeColorList.forEach((_, i) => v.push([`eyecol${i}`, { ...app, eyeColor: i }]));
  sex.eyeStripList.forEach((_, i) => v.push([`eyes${i}`, { ...app, eyesStrip: i }]));
  sex.noseStripList.forEach((_, i) => v.push([`nose${i}`, { ...app, noseStyle: i }]));
  sex.mouthStripList.forEach((_, i) => v.push([`mouth${i}`, { ...app, mouthStyle: i }]));
  for (const [list, f] of [[sex.headgearList, 'headgear'], [sex.shirtList, 'shirt'], [sex.pantsList, 'pants'], [sex.footwearList, 'footwear']] as const) {
    list.forEach((_, i) => v.push([`${f}${i}`, { ...app, [`${f}Style`]: i }]));
  }
  return v;
}

/** The shades that land on every palette of a PalSet of `n` palettes: the middle of each palette's slot. */
const palSetHues = (n: number): number[] => Array.from({ length: n }, (_, i) => (i + 0.5) / n);
type Src = ReturnType<typeof chargenSources>;

/** Shades covering every palette of every PalSet a gear item's colour templates reference. */
function gearHues(g: { clothingTable: number }, src: Src): number[] {
  const hues = new Set<number>();
  const table = g.clothingTable ? src.loadClothingTable(g.clothingTable) : null;
  for (const effect of table?.clothingSubPalEffects.values() ?? []) {
    for (const sub of effect.cloSubPalettes) {
      const n = src.loadPaletteSet(sub.paletteSet)?.paletteList.length ?? 0;
      for (const h of palSetHues(n)) hues.add(h);
    }
  }
  return [...hues].sort((a, b) => a - b);
}

/**
 * Every option value a player can reach, including the colour / shade
 * dimensions the click variants leave at default: every skin shade, every
 * hair colour at every shade, and every clothing item at every shade that
 * picks a distinct palette of any of its PalSets (colour template 0), plus
 * every offered colour template at a shade rotated with item and template.
 * Shades are derived per PalSet from its palette count, never a fixed grid.
 */
export function chargenCoverageVariants(sex: SexCG, src: Src): Array<[string, Appearance]> {
  const app = defaultAppearance(sex);
  const v = chargenClickVariants(sex);
  const skinN = sex.skinPalSet ? src.loadPaletteSet(sex.skinPalSet)?.paletteList.length ?? 0 : 0;
  for (const h of palSetHues(skinN)) v.push([`skinHue${h}`, { ...app, skinHue: h }]);
  sex.hairColorList.forEach((palSet, i) => {
    for (const h of palSetHues(src.loadPaletteSet(palSet)?.paletteList.length ?? 0)) v.push([`haircol${i}@${h}`, { ...app, hairColor: i, hairHue: h }]);
  });
  for (const [list, f] of [[sex.headgearList, 'headgear'], [sex.shirtList, 'shirt'], [sex.pantsList, 'pants'], [sex.footwearList, 'footwear']] as const) {
    list.forEach((g, i) => {
      const hues = gearHues(g, src);
      for (const h of hues) v.push([`${f}${i}@${h}`, { ...app, [`${f}Style`]: i, [`${f}Hue`]: h }]);
      if (!hues.length) return;
      sex.clothingColorsList.forEach((_c, c) => {
        const h = hues[(i + c) % hues.length];
        v.push([`${f}${i}c${c}@${h}`, { ...app, [`${f}Style`]: i, [`${f}Color`]: c, [`${f}Hue`]: h }]);
      });
    });
  }
  return v;
}

export interface PairPlan {
  heritage: number;
  gender: number;
  name: string;
  sex: SexCG;
  /** Files the id computation reads (any size). */
  structural: Set<number>;
  /** The default figure: base figure + default appearance + the view's animations, closures included. */
  figure: Set<number>;
  /** Every file this heritage + sex can reach (figure, every option, every click variant), closures included. */
  reachable: Set<number>;
  /** Per click variant: its files (closure included). */
  clicks: Array<{ name: string; files: Set<number>; roots: number[] }>;
  /** The roots of the default figure (what the first figure's reads name). */
  figureRoots: number[];
}

export interface Plan {
  chargenHash: string;
  pairs: PairPlan[];
  /** id -> closure (the id itself included), over files that exist. */
  closureOf(id: number): ReadonlySet<number>;
  gz(id: number): number;
  payload(id: number): Uint8Array;
}

/** Walk the CharGen and every heritage + sex's reachable files. Slow part: DatClosure over ~2.4k roots (seconds). */
export async function planChargenSet(db: DatDatabase): Promise<Plan> {
  const orig = db.getFileData.bind(db);
  let rec: Set<number> | null = null;
  (db as unknown as { getFileData: (id: number) => ArrayBuffer | null }).getFileData = (id: number) => { if (rec) rec.add(id >>> 0); return orig(id); };
  try {
    const cgData = orig(CHARGEN_FILE_ID);
    if (!cgData) throw new Error('portal.dat has no CharGen 0x0E000002');
    const cg = new CharacterGenerator(new DatReader(cgData));
    const chargenHash = hashBytes(new Uint8Array(cgData));

    const memo = new Map<number, Set<number>>();
    const closure = async (root: number): Promise<Set<number>> => {
      let s = memo.get(root);
      if (!s) {
        const c = new DatClosure(new LocalClosureStore({ portal: db }) as unknown as ClosureStore);
        const { keys } = await c.ensure([fileKey('portal', root)]);
        s = new Set<number>([root]);
        for (const k of keys) { const { dat, id } = splitFileKey(k); if (dat === 'portal' && db.hasFile(id)) s.add(id >>> 0); }
        memo.set(root, s);
      }
      return s;
    };
    const closureOfAll = async (roots: Iterable<number>): Promise<Set<number>> => {
      const out = new Set<number>();
      for (const r of roots) { const id = r >>> 0; if (!id) continue; for (const x of await closure(id)) if (db.hasFile(x)) out.add(x); }
      return out;
    };

    const gzC = new Map<number, number>();
    const pairs: PairPlan[] = [];
    for (const [heritage, group] of cg.heritageGroups) {
      for (const [gender, sex] of group.genders as Map<number, SexCG>) {
        // A fresh source per pair: its caches would otherwise hide a re-read from the recording.
        rec = new Set<number>([CHARGEN_FILE_ID]);
        const src = chargenSources(db);
        const run = (fn: () => number[]): number[] => fn();
        const app = defaultAppearance(sex);
        // The kit's first-figure roots (preview/figure.ts appearanceRoots): the setup itself too, for its DefaultScript's
        // sprites, and the appearance's own setup (an Undead hair style's AlternateSetup, the one the world draws).
        const appSetup = chargenSetupId(sex, app.hairStyle) >>> 0;
        const figureRoots = [...new Set([...run(() => chargenAppearanceIds(sex, app, src, appSetup)), ...run(() => chargenBaseIds(sex, src, heritage)), sex.setupId >>> 0, appSetup])];
        const optionRoots = run(() => chargenOptionIds(sex, src, heritage));
        // A click's roots as the kit's optionRoots has them: the appearance's own setup included.
        const variantRoots = chargenClickVariants(sex).map(([name, a]) => { const st = chargenSetupId(sex, a.hairStyle) >>> 0; return { name, roots: [...new Set([...run(() => chargenAppearanceIds(sex, a, src, st)), st])] }; });
        for (const [, a] of chargenCoverageVariants(sex, src)) run(() => chargenAppearanceIds(sex, a, src));
        const structural = new Set([...rec].filter((id) => db.hasFile(id)));
        rec = null;
        const figure = await closureOfAll([...figureRoots, ...structural]);
        const clicks: PairPlan['clicks'] = [];
        for (const v of variantRoots) clicks.push({ name: v.name, roots: v.roots, files: await closureOfAll([...v.roots, ...structural]) });
        const reachable = new Set<number>(figure);
        for (const x of await closureOfAll(optionRoots)) reachable.add(x);
        for (const c of clicks) for (const x of c.files) reachable.add(x);
        for (const x of structural) reachable.add(x);
        pairs.push({ heritage, gender, name: `${heritage} ${group.name} ${gender === 1 ? 'M' : 'F'}`, sex, structural, figure, reachable, clicks, figureRoots });
      }
    }
    // Every reachable id's own closure (not just the roots'): an index entry's deps are its true closure's big files.
    for (const p of pairs) {
      for (const id of [...p.reachable]) {
        for (const x of await closure(id)) if (!p.reachable.has(x)) throw new Error(`${p.name}: closure of 0x${id.toString(16)} reaches 0x${x.toString(16)}, which is not reachable`);
      }
    }
    const payloadC = new Map<number, Uint8Array>();
    const payload = (id: number): Uint8Array => {
      let p = payloadC.get(id);
      if (!p) { const d = orig(id); if (!d) throw new Error(`0x${id.toString(16)} not in the DAT`); p = new Uint8Array(d); payloadC.set(id, p); }
      return p;
    };
    return {
      chargenHash, pairs,
      closureOf: (id) => memo.get(id >>> 0) ?? new Set([id >>> 0]),
      gz: (id) => { let g = gzC.get(id); if (g === undefined) { g = gzipStable(payload(id)).byteLength; gzC.set(id, g); } return g; },
      payload,
    };
  } finally {
    // Leave the caller's db as found (the recorder is an instance override).
    delete (db as unknown as Record<string, unknown>).getFileData;
  }
}

export interface BuiltPack { heritage: number; gender: number; name: string; index: ChargenPackIndex; raw: Uint8Array; hash: string; stored: Uint8Array }

export interface BuiltSet {
  pointer: ChargenPointer;
  pointerBytes: Uint8Array;
  packs: BuiltPack[];
  /** sha256 of payload -> gzip bytes, every big file once. */
  objects: Map<string, Uint8Array>;
  report: SizeReport;
}

export interface Stat { n: number; median: number; p90: number; max: number }
export interface SizeReport {
  portal: string;
  set: string;
  pairs: Array<{ pair: string; packFiles: number; packStored: number; figureBigFiles: number; figureBigBytes: number; firstFigureBytes: number; firstFigureRequests: number }>;
  firstFigureBytes: Stat;
  clickBytes: Stat;
  clickRequests: Stat;
  clickCount: number;
  totals: {
    packs: number; packsStoredBytes: number; packsSumOfFileGzip: number; indexBytes: number;
    bigFiles: number; bigObjects: number; bigStoredBytes: number;
    reachableFiles: number; reachableGzipBytes: number; storedBytes: number;
  };
}

const stat = (xs: number[]): Stat => {
  const s = [...xs].sort((a, b) => a - b);
  return { n: s.length, median: s[Math.floor(s.length / 2)] ?? 0, p90: s[Math.floor(s.length * 0.9)] ?? 0, max: s[s.length - 1] ?? 0 };
};

export async function buildChargenSet(db: DatDatabase, portalSha256: string): Promise<BuiltSet> {
  const plan = await planChargenSet(db);
  const offenders = new Map<number, string>();
  for (const p of plan.pairs) for (const id of p.reachable) if (!isAllowedChargenId(id)) offenders.set(id, p.name);
  if (offenders.size) {
    throw new Error(`reachable files of a type outside CHARGEN_ALLOWED_TYPES (${[...CHARGEN_ALLOWED_TYPES].map((t) => t.toString(16)).join(',')}): ` +
      [...offenders].map(([id, n]) => `0x${id.toString(16)} (${n})`).slice(0, 20).join(', ') + ` (${offenders.size} total)`);
  }
  const objects = new Map<string, Uint8Array>();
  const hashes = new Map<number, string>();
  const hashOf = (id: number): string => { let h = hashes.get(id); if (!h) hashes.set(id, h = hashBytes(plan.payload(id))); return h; };
  const packs: BuiltPack[] = [];
  const pointerPacks: PointerPack[] = [];
  const reportPairs: SizeReport['pairs'] = [];
  const firstBytes: number[] = [], clickBytes: number[] = [], clickReqs: number[] = [];
  const allReachable = new Set<number>(), allBig = new Set<number>();
  let sumOfFileGzip = 0, indexBytes = 0;

  for (const pair of plan.pairs) {
    const isBig = (id: number): boolean => !pair.structural.has(id) && plan.gz(id) >= SMALL_GZIP_LIMIT;
    const ids = [...pair.reachable].sort((a, b) => a - b);
    const files: Record<string, IndexEntry> = {};
    const inPack: Array<{ id: number; data: Uint8Array }> = [];
    for (const id of ids) {
      const e: IndexEntry = { hash: hashOf(id), size: plan.payload(id).byteLength };
      if (isBig(id)) {
        e.big = true;
        const h = e.hash;
        if (!objects.has(h)) objects.set(h, gzipStable(plan.payload(id)));
        allBig.add(id);
      } else {
        inPack.push({ id, data: plan.payload(id) });
        sumOfFileGzip += plan.gz(id);
      }
      const deps = [...plan.closureOf(id)].filter((x) => x !== id && pair.reachable.has(x) && isBig(x)).sort((a, b) => a - b);
      if (deps.length) e.deps = deps;
      files[String(id)] = e;
      allReachable.add(id);
    }
    const index: ChargenPackIndex = { v: CHARGEN_SET_VERSION, heritage: pair.heritage, gender: pair.gender, files };
    const raw = writePack(index, inPack);
    const stored = gzipStable(raw);
    const hash = hashBytes(raw);
    indexBytes += raw.byteLength - inPack.reduce((s, f) => s + f.data.byteLength, 0) - (8 + (inPack.length + 1) * 12);
    packs.push({ heritage: pair.heritage, gender: pair.gender, name: pair.name, index, raw, hash, stored });
    pointerPacks.push({ heritage: pair.heritage, gender: pair.gender, hash, size: raw.byteLength, stored: stored.byteLength });

    // First figure and clicks, read through the INDEX exactly as the client will.
    const storedSize = (id: number): number => objects.get(files[String(id)].hash)?.byteLength ?? 0;
    const figBig = bigFilesNeeded(index, pair.figureRoots);
    const figBytes = figBig.reduce((s, id) => s + storedSize(id), 0);
    const have = new Set(figBig);
    reportPairs.push({
      pair: pair.name, packFiles: inPack.length, packStored: stored.byteLength, figureBigFiles: figBig.length, figureBigBytes: figBytes,
      firstFigureBytes: stored.byteLength + figBytes, firstFigureRequests: 1 + figBig.length,
    });
    firstBytes.push(stored.byteLength + figBytes);
    for (const c of pair.clicks) {
      const need = bigFilesNeeded(index, c.roots, have);
      // The index must name at least every big file the true closure adds to the figure.
      const truth = [...c.files].filter((x) => isBig(x) && !pair.figure.has(x));
      const missing = truth.filter((x) => !need.includes(x) && !have.has(x));
      if (missing.length) throw new Error(`${pair.name} ${c.name}: index misses big file(s) ${missing.map((x) => x.toString(16)).join(',')}`);
      clickBytes.push(need.reduce((s, id) => s + storedSize(id), 0));
      clickReqs.push(need.length);
    }
  }
  const { pointer, bytes: pointerBytes } = writePointer({ portal: portalSha256, chargen: plan.chargenHash, packs: pointerPacks });
  let bigStored = 0;
  for (const o of objects.values()) bigStored += o.byteLength;
  const packsStored = packs.reduce((s, p) => s + p.stored.byteLength, 0);
  const reachableGz = [...allReachable].reduce((s, id) => s + plan.gz(id), 0);
  const report: SizeReport = {
    portal: portalSha256, set: pointer.set, pairs: reportPairs,
    firstFigureBytes: stat(firstBytes), clickBytes: stat(clickBytes), clickRequests: stat(clickReqs), clickCount: clickBytes.length,
    totals: {
      packs: packs.length, packsStoredBytes: packsStored, packsSumOfFileGzip: sumOfFileGzip, indexBytes,
      bigFiles: allBig.size, bigObjects: objects.size, bigStoredBytes: bigStored,
      reachableFiles: allReachable.size, reachableGzipBytes: reachableGz, storedBytes: packsStored + bigStored,
    },
  };
  return { pointer, pointerBytes, packs, objects, report };
}
