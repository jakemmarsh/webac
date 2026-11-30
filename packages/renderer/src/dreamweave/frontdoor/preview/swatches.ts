/**
 * DreamWeave front door preview: the creator's colour swatches as real colours, from the chargen set's palette data.
 *
 * What the retail creator shows (gmCGAppearancePage::SetSelection, documented in ui/ChargenColorWheel.ts, which owns
 * the colour maths used here):
 *  - hair: Sex_CG.hairColorList[i] is a palette SET; the spot is the average, over every palette of the set, of the
 *    palette's entry 0xd0 (CHARGEN_SPOT_SAMPLE.hair);
 *  - eyes: Sex_CG.eyeColorList[i] is a single PALETTE; the spot is its entry 0x103;
 *  - skin: ONE spot in retail (the average of Sex_CG.skinPalSet at entry 0xb0). This creator offers discrete skin
 *    tones, one per `skin_shades` step, so each tone's swatch is the entry 0xb0 of the palette the set gives for that
 *    tone's shade (PaletteSet.GetPaletteID(shade), the palette ACE's PlayerFactory stores for it);
 *  - clothing: the chosen style's ClothingTable template (the catalog's clothing_color_ids are these template ids)
 *    names a CloSubPalEffect whose FIRST sub-palette's palette set is the spot's set (StoreColorInformation), averaged
 *    at entry 0x520.
 * The shade does not enter a hair or clothing spot.
 *
 * The Gear Knight (heritage 6) is the exception. Its body is one paletted texture atlas that the face colours
 * recolour directly (FACE_SUBPALETTE_RANGES: hair 0xC0..0xFF over about 80% of the atlas, skin 0x00..0xBF, eyes
 * 0x100..0x13F), and its atlas uses the DARK end of each range: the retail spots (skin 0xB0, eyes 0x103) are near-white
 * highlights of those ramps, so the swatches read far lighter than the body. For heritage 6 each face swatch is
 * instead the pixel-weighted mean of the chosen palette over the palette indices the figure's own body textures use
 * in that colour's range (`bodyIndexWeights`); a hair set averages that over its palettes, as the retail spot does.
 *
 * The data side is injected (`SwatchData`), so the resolution is testable over a fixture palette; the kit wires it to
 * its resident DAT (`figureSwatchData`). A colour the set does not carry resolves to null (the view keeps a neutral
 * placeholder for it).
 */
import { CHARGEN_SPOT_SAMPLE, palSetSpotColor, paletteColor32, paletteSpotColor, rgbCss, type Rgb } from '../../../ui/ChargenColorWheel.js';
import { FACE_SUBPALETTE_RANGES } from '../../../models/AppearanceOverrides.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import type { SexCG } from '@ac/dat-parser/file-types/CharacterGenerator.js';
import { GfxObj } from '@ac/dat-parser/file-types/GfxObj.js';
import { Surface } from '@ac/dat-parser/file-types/Surface.js';
import { SurfacePixelFormat, Texture } from '@ac/dat-parser/file-types/Texture.js';
import { GEAR_KNIGHT_HERITAGE } from '../../onboarding/catalog.js';
import type { PreviewFigures } from './figure.js';

export type SwatchGarment = 'headgear' | 'shirts' | 'pants' | 'footwear';

/** One swatch to resolve. `index` / `style` are the creator's own indices; `template` is a clothing_color_ids entry. */
/**
 * `bodyStyle` (the Gear Knight only): the hair style the body is drawn with. Its style swaps the body atlas, and the
 * swatch is that atlas's colour (absent = style 0, the setup's own atlas).
 */
export type SwatchRef =
  | { kind: 'hair'; index: number; bodyStyle?: number }
  | { kind: 'eyes'; index: number; bodyStyle?: number }
  | { kind: 'skin'; shade: number; bodyStyle?: number }
  | { kind: 'clothing'; garment: SwatchGarment; style: number; template: number };

/** What resolution reads. Every read is synchronous over what is resident; `ensure` makes ids resident first. */
export interface SwatchData {
  sex(): SexCG | null;
  /** The palette set a clothing template's first sub-palette names (null: no such table, style or template). */
  clothingPalSet(garment: SwatchGarment, style: number, template: number): number | null;
  /** A palette set's palette ids (null: not resident). */
  paletteSet(id: number): readonly number[] | null;
  /** A palette's colours (null: not resident). */
  palette(id: number): readonly number[] | null;
  /** The shade -> palette choice of a set (PaletteSet.GetPaletteID). */
  paletteForShade(setId: number, shade: number): number;
  /** Make these files resident (a no-op for ids already there or not in the set). */
  ensure(ids: readonly number[]): Promise<void>;
  /**
   * The figure's own body textures as palette-index pixel counts (index -> pixels), for a heritage whose body the
   * face colours recolour directly (the Gear Knight), drawn with hair style `style` (which swaps the atlas). Absent
   * or null: the retail spot colours.
   */
  bodyIndexWeights?(style: number): Promise<IndexWeights | null>;
}

/** Palette index -> how many texels of the figure's body textures use it. */
export type IndexWeights = ReadonlyMap<number, number>;

type FaceKind = keyof typeof FACE_SUBPALETTE_RANGES;

/**
 * The colour a palette gives the texels of `weights` that fall in a face range: their pixel-weighted mean (each
 * channel floored, as the retail spot average is). Null when no texel uses that range.
 */
export function weightedRangeColor(colors: readonly number[], weights: IndexWeights, kind: FaceKind): Rgb | null {
  const { offset, numColors } = FACE_SUBPALETTE_RANGES[kind];
  let r = 0, g = 0, b = 0, n = 0;
  for (const [index, count] of weights) {
    if (index < offset || index >= offset + numColors || count <= 0) continue;
    const c = paletteColor32(colors, index);
    r += ((c >>> 16) & 0xff) * count; g += ((c >>> 8) & 0xff) * count; b += (c & 0xff) * count; n += count;
  }
  return n ? { r: Math.floor(r / n), g: Math.floor(g / n), b: Math.floor(b / n) } : null;
}

/** A skin swatch's shade: the middle of its step, the same value the creator stores when the swatch is picked. */
export const skinShadeOf = (step: number, steps: number): number => (step + 0.5) / steps;

interface Plan { setId: number | null; paletteId: number | null; sample: number; skinShade?: number }

function plan(ref: SwatchRef, data: SwatchData, sex: SexCG): Plan {
  switch (ref.kind) {
    case 'hair': return { setId: sex.hairColorList[ref.index] ?? null, paletteId: null, sample: CHARGEN_SPOT_SAMPLE.hair };
    case 'eyes': return { setId: null, paletteId: sex.eyeColorList[ref.index] ?? null, sample: CHARGEN_SPOT_SAMPLE.eyes };
    case 'skin': return { setId: sex.skinPalSet || null, paletteId: null, sample: CHARGEN_SPOT_SAMPLE.skin, skinShade: ref.shade };
    case 'clothing': return { setId: data.clothingPalSet(ref.garment, ref.style, ref.template), paletteId: null, sample: CHARGEN_SPOT_SAMPLE.clothing };
  }
}

/** The colour of each ref as `#rrggbb`, null where the set does not carry it. Never throws on missing data. */
export async function resolveSwatches(data: SwatchData, refs: readonly SwatchRef[]): Promise<Array<string | null>> {
  const sex = data.sex();
  if (!sex) return refs.map(() => null);
  const plans = refs.map((r) => plan(r, data, sex));
  // 1. the palette sets and the eye palettes
  await data.ensure([...new Set(plans.flatMap((p) => [p.setId ?? 0, p.paletteId ?? 0]).filter((id) => id !== 0))]);
  // 2. the palettes those sets list (a skin tone needs only the one its shade picks)
  const need = new Set<number>();
  for (const p of plans) {
    if (!p.setId) continue;
    if (p.skinShade !== undefined) { const id = data.paletteForShade(p.setId, p.skinShade); if (id) need.add(id); continue; }
    for (const id of data.paletteSet(p.setId) ?? []) need.add(id);
  }
  await data.ensure([...need]);
  // One weights read per body style the refs name (the Gear Knight's hair style picks its atlas).
  const styleOf = (r: SwatchRef): number => (r.kind !== 'clothing' && r.bodyStyle !== undefined ? r.bodyStyle : 0);
  const byStyle = new Map<number, IndexWeights | null>();
  if (data.bodyIndexWeights) {
    for (const st of new Set(refs.filter((r) => r.kind !== 'clothing').map(styleOf))) {
      // A rejection (the atlas not resident yet: retryingBodyWeights) rejects the whole call, so the view keeps its
      // placeholders and asks again; resolving with the retail spots would cache the too-light colours for good.
      byStyle.set(st, await data.bodyIndexWeights(st));
    }
  }
  return plans.map((p, i): string | null => {
    const kind = refs[i].kind;
    const weights = kind === 'clothing' ? null : byStyle.get(styleOf(refs[i])) ?? null;
    if (weights && kind !== 'clothing') {
      const w = bodyColor(p, kind, weights, data);
      if (w !== undefined) return w ? rgbCss(w) : null;
    }
    let c: Rgb | null = null;
    if (p.paletteId) c = paletteSpotColor(data.palette(p.paletteId), p.sample);
    else if (p.setId && p.skinShade !== undefined) { const id = data.paletteForShade(p.setId, p.skinShade); c = id ? paletteSpotColor(data.palette(id), p.sample) : null; }
    else if (p.setId) { const ids = data.paletteSet(p.setId); c = ids ? palSetSpotColor(ids, p.sample, (id) => data.palette(id)) : null; }
    return c ? rgbCss(c) : null;
  });
}

/**
 * A face swatch from the figure's own body texels (the Gear Knight): undefined when the body uses none of that
 * range (the retail spot stands), null when the palette is not there.
 */
function bodyColor(p: Plan, kind: FaceKind, weights: IndexWeights, data: SwatchData): Rgb | null | undefined {
  const { offset, numColors } = FACE_SUBPALETTE_RANGES[kind];
  let used = false;
  for (const [index, count] of weights) if (count > 0 && index >= offset && index < offset + numColors) { used = true; break; }
  if (!used) return undefined;
  const one = (id: number): Rgb | null => { const colors = id ? data.palette(id) : null; return colors ? weightedRangeColor(colors, weights, kind) : null; };
  if (p.paletteId) return one(p.paletteId);
  if (!p.setId) return null;
  if (p.skinShade !== undefined) return one(data.paletteForShade(p.setId, p.skinShade));
  const each = (data.paletteSet(p.setId) ?? []).map(one).filter((c): c is Rgb => c !== null);
  if (!each.length) return null;
  const sum = each.reduce((a, c) => ({ r: a.r + c.r, g: a.g + c.g, b: a.b + c.b }), { r: 0, g: 0, b: 0 });
  return { r: Math.floor(sum.r / each.length), g: Math.floor(sum.g / each.length), b: Math.floor(sum.b / each.length) };
}

/**
 * The palette-index texel counts of a heritage + sex's figure drawn with hair style `style`: its setup's parts as the
 * sex's base ObjDesc swaps them, each part's surfaces' textures with the style's texture changes applied (the Gear
 * Knight's style swaps its body atlas), at the level the preview draws, paletted formats only. Null when none of them
 * is a paletted texture, or when any of them is not readable (a partial count would colour the swatches wrongly).
 */
export async function figureBodyIndexWeights(figures: PreviewFigures, heritage: number, gender: number, style = 0): Promise<IndexWeights | null> {
  const sex = figures.sex(heritage, gender);
  if (!sex) return null;
  await figures.fetcher.ensure(heritage, gender, [sex.setupId >>> 0]);
  const parts = [...(figures.setups.loadSetupModel(sex.setupId)?.parts ?? [])];
  for (const a of sex.baseObjDesc.animPartChanges) parts[a.partIndex] = a.partId;
  const ids = [...new Set(parts.map((id) => id >>> 0).filter((id) => id !== 0))];
  // The style's texture changes, per part: old surface texture -> new (CharacterModelBuilder applies the same ObjDesc).
  const swaps = new Map<string, number>();
  for (const t of sex.hairStyleList[style]?.objDesc.textureChanges ?? []) swaps.set(`${t.partIndex}:${t.oldTexture >>> 0}`, t.newTexture >>> 0);
  await figures.fetcher.ensure(heritage, gender, [...ids, ...new Set(swaps.values())]);
  const read = <T>(id: number, parse: (r: DatReader) => T): T | null => {
    const bytes = figures.db.getFileData(id);
    if (!bytes) return null;
    try { return parse(new DatReader(bytes)); } catch { return null; }
  };
  const textures = new Set<number>();
  parts.forEach((pid, partIndex) => {
    if (!pid) return;
    for (const sid of read(pid >>> 0, (r) => new GfxObj(r))?.surfaces ?? []) {
      const orig = read(sid, (r) => Surface.read(r))?.origTextureId ?? 0;
      const tex = swaps.get(`${partIndex}:${orig >>> 0}`) ?? orig;
      const level = tex ? figures.textures.resolveLevelTextureId(tex, 'portal') : null;
      if (level) textures.add(level >>> 0);
    }
  });
  const weights = new Map<number, number>();
  for (const id of textures) {
    const t = read(id, (r) => Texture.read(r));
    if (!t) return null; // not resident (a fetch that failed): no partial count
    if (t.length === 0) continue;
    const n = t.width * t.height;
    if (t.format === SurfacePixelFormat.PFID_INDEX16) {
      const v = new DataView(t.sourceData.buffer, t.sourceData.byteOffset, t.sourceData.byteLength);
      for (let i = 0; i < n && i * 2 + 1 < v.byteLength; i++) { const k = v.getInt16(i * 2, true); weights.set(k, (weights.get(k) ?? 0) + 1); }
    } else if (t.format === SurfacePixelFormat.PFID_P8) {
      // Indexed straight into the composite palette, as Texture.toRGBAWithPalette draws it.
      for (let i = 0; i < n && i < t.sourceData.length; i++) { const k = t.sourceData[i]; weights.set(k, (weights.get(k) ?? 0) + 1); }
    }
  }
  return weights.size ? weights : null;
}

/** One body-weights read per PreviewFigures + heritage + sex + style; only a usable (non-null) count is kept. */
const bodyWeightsCache = new WeakMap<PreviewFigures, Map<string, Promise<IndexWeights | null>>>();

/** How many reads a style's body weights get before its swatches settle for the retail spots. */
export const BODY_WEIGHTS_TRIES = 3;

/** The body weights of a style are not readable yet (its atlas has not arrived): ask again later. */
export class BodyWeightsPending extends Error {
  constructor(readonly style: number, readonly tries: number) { super(`body weights for style ${style} not readable yet (try ${tries})`); }
}

/**
 * `read` with a per-style retry cap: a null or failed read rejects (BodyWeightsPending) for the first `tries - 1`
 * misses, so the caller asks again, and resolves null on the last, so a set that never carries the atlas settles
 * for the retail spots instead of asking forever. A usable read resets that style's count.
 */
export function retryingBodyWeights(read: (style: number) => Promise<IndexWeights | null>, tries = BODY_WEIGHTS_TRIES): (style: number) => Promise<IndexWeights | null> {
  const misses = new Map<number, number>();
  return async (style) => {
    let w: IndexWeights | null = null;
    try { w = await read(style); } catch { w = null; }
    if (w) { misses.delete(style); return w; }
    const n = (misses.get(style) ?? 0) + 1;
    misses.set(style, n);
    if (n < tries) throw new BodyWeightsPending(style, n);
    return null;
  };
}

/** One retrying reader per PreviewFigures + heritage + sex (figureSwatchData is made per call; the counts must last). */
const bodyWeightsReaders = new WeakMap<PreviewFigures, Map<string, (style: number) => Promise<IndexWeights | null>>>();

/** SwatchData over a PreviewFigures' resident DAT for one heritage + sex (its pack must be loaded: `fetcher.pack`). */
export function figureSwatchData(figures: PreviewFigures, heritage: number, gender: number): SwatchData {
  const gearList = (sex: SexCG, g: SwatchGarment) => g === 'headgear' ? sex.headgearList : g === 'shirts' ? sex.shirtList : g === 'pants' ? sex.pantsList : sex.footwearList;
  return {
    sex: () => figures.sex(heritage, gender),
    clothingPalSet: (garment, style, template) => {
      const sex = figures.sex(heritage, gender);
      const gear = sex ? gearList(sex, garment)[style] : undefined;
      const table = gear ? figures.clothing.loadClothingTable(gear.clothingTable) : null;
      return table?.clothingSubPalEffects.get(template)?.cloSubPalettes[0]?.paletteSet ?? null;
    },
    paletteSet: (id) => figures.appearance.loadPaletteSet(id)?.paletteList ?? null,
    palette: (id) => figures.appearance.loadPaletteColors(id),
    paletteForShade: (setId, shade) => figures.appearance.loadPaletteSet(setId)?.getPaletteId(shade) ?? 0,
    ensure: async (ids) => { if (ids.length) await figures.fetcher.ensure(heritage, gender, ids); },
    // Only the Gear Knight, by heritage id: its body is the face colours (see the module comment).
    bodyIndexWeights: heritage === GEAR_KNIGHT_HERITAGE ? (style) => {
      let readers = bodyWeightsReaders.get(figures);
      if (!readers) { readers = new Map(); bodyWeightsReaders.set(figures, readers); }
      let reader = readers.get(`${heritage}:${gender}`);
      if (!reader) { reader = retryingBodyWeights((st) => cachedBodyWeights(figures, heritage, gender, st)); readers.set(`${heritage}:${gender}`, reader); }
      return reader(style);
    } : undefined,
  };
}

/** figureBodyIndexWeights, kept per style once usable (a null or failed read is dropped: the next ask reads again). */
function cachedBodyWeights(figures: PreviewFigures, heritage: number, gender: number, style: number): Promise<IndexWeights | null> {
  let byPair = bodyWeightsCache.get(figures);
  if (!byPair) { byPair = new Map(); bodyWeightsCache.set(figures, byPair); }
  const key = `${heritage}:${gender}:${style}`;
  let p = byPair.get(key);
  if (!p) {
    const read = figureBodyIndexWeights(figures, heritage, gender, style);
    p = read;
    // A failed fetch, or a null count (a texture that did not arrive), is not remembered: the next ask tries again.
    read.then((w) => { if (!w && byPair!.get(key) === read) byPair!.delete(key); }, () => { if (byPair!.get(key) === read) byPair!.delete(key); });
    byPair.set(key, read);
  }
  return p;
}
