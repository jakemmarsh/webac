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
 * The data side is injected (`SwatchData`), so the resolution is testable over a fixture palette; the kit wires it to
 * its resident DAT (`figureSwatchData`). A colour the set does not carry resolves to null (the view keeps a neutral
 * placeholder for it).
 */
import { CHARGEN_SPOT_SAMPLE, palSetSpotColor, paletteSpotColor, rgbCss, type Rgb } from '../../../ui/ChargenColorWheel.js';
import type { SexCG } from '@ac/dat-parser/file-types/CharacterGenerator.js';
import type { PreviewFigures } from './figure.js';

export type SwatchGarment = 'headgear' | 'shirts' | 'pants' | 'footwear';

/** One swatch to resolve. `index` / `style` are the creator's own indices; `template` is a clothing_color_ids entry. */
export type SwatchRef =
  | { kind: 'hair'; index: number }
  | { kind: 'eyes'; index: number }
  | { kind: 'skin'; shade: number }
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
  return plans.map((p): string | null => {
    let c: Rgb | null = null;
    if (p.paletteId) c = paletteSpotColor(data.palette(p.paletteId), p.sample);
    else if (p.setId && p.skinShade !== undefined) { const id = data.paletteForShade(p.setId, p.skinShade); c = id ? paletteSpotColor(data.palette(id), p.sample) : null; }
    else if (p.setId) { const ids = data.paletteSet(p.setId); c = ids ? palSetSpotColor(ids, p.sample, (id) => data.palette(id)) : null; }
    return c ? rgbCss(c) : null;
  });
}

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
  };
}
