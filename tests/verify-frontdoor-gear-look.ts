/**
 * DreamWeave front door: the Gear Knight's look (heritage 6), owner report 2026-11-30: "The skin swatches are far
 * too light relative to how they show."
 *
 * The retail swatch is a spot colour: one palette entry near the light end of each face range (skin 0xB0, eyes
 * 0x103; hair 0xD0 averaged over the set). A Gear Knight's whole body is one paletted atlas that the face colours
 * recolour directly, and it uses mostly the dark end of the skin and eye ranges, so those spots are far lighter
 * than the body. For heritage 6 the swatch is now the pixel-weighted mean of the chosen palette over the indices
 * the figure's own body textures use in that range (preview/swatches.ts).
 *
 * The fixture block (no DATs) pins the arithmetic and the heritage gate. The DAT block checks the Gear data the
 * look list relies on (its eye strip / nose / mouth choices are identity ObjDescs; its hair styles swap the body
 * atlas) and compares every Gear swatch with the texels the renderer's own decode (TextureManager.getRGBAWithPalette)
 * draws in that colour's range.
 */
import { describe, expect, it, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import {
  BODY_WEIGHTS_TRIES, BodyWeightsPending, figureSwatchData, resolveSwatches, retryingBodyWeights, skinShadeOf, weightedRangeColor, type SwatchData, type SwatchRef,
} from '../packages/renderer/src/dreamweave/frontdoor/preview/swatches.js';
import type { PreviewFigures } from '../packages/renderer/src/dreamweave/frontdoor/preview/figure.js';
import { openDat, DAT_PATHS } from './_harness/dat.js';

const argb = (r: number, g: number, b: number): number => (0xff000000 | (r << 16) | (g << 8) | b) >>> 0;
/** A 2048-entry palette: entry i is fill(i). */
const pal = (fill: (i: number) => number): number[] => Array.from({ length: 2048 }, (_, i) => fill(i) >>> 0);

describe('Gear Knight swatches: the body\'s own colour (no DATs)', () => {
  // Skin palette: a light spot at 0xB0, dark entries where the body texels are (0x10, 0x20).
  const skin = pal((i) => (i === 0xb0 ? argb(250, 250, 250) : i === 0x10 ? argb(30, 60, 90) : i === 0x20 ? argb(90, 0, 30) : 0));
  const eyes = pal((i) => (i === 0x103 ? argb(255, 255, 0) : i === 0x110 ? argb(80, 40, 0) : 0));
  const hairA = pal((i) => (i === 0xd0 ? argb(100, 100, 100) : i === 0xc8 ? argb(10, 20, 30) : 0));
  const hairB = pal((i) => (i === 0xd0 ? argb(100, 100, 100) : i === 0xc8 ? argb(30, 40, 50) : 0));
  const weights = new Map([[0x10, 3], [0x20, 1], [0xc8, 2], [0x110, 5], [0x150, 9]]);

  function data(over: Partial<SwatchData> = {}): SwatchData {
    const palettes = new Map([[0x04000001, skin], [0x04000002, eyes], [0x04000003, hairA], [0x04000004, hairB]]);
    const sets = new Map([[0x0f000001, [0x04000001]], [0x0f000002, [0x04000003, 0x04000004]]]);
    return {
      sex: () => ({ hairColorList: [0x0f000002], eyeColorList: [0x04000002], skinPalSet: 0x0f000001 }) as never,
      clothingPalSet: () => null,
      paletteSet: (id) => sets.get(id) ?? null,
      palette: (id) => palettes.get(id) ?? null,
      paletteForShade: (setId) => sets.get(setId)?.[0] ?? 0,
      ensure: async () => undefined,
      ...over,
    };
  }
  const refs: SwatchRef[] = [{ kind: 'skin', shade: 0.5 }, { kind: 'eyes', index: 0 }, { kind: 'hair', index: 0 }];

  it('without body weights (every other heritage) the swatches stay the retail spot colours', async () => {
    expect(await resolveSwatches(data(), refs)).toEqual(['#fafafa', '#ffff00', '#646464']);
  });

  it('with body weights each face swatch is the texel-weighted mean of its range (a hair set averages its palettes)', async () => {
    const out = await resolveSwatches(data({ bodyIndexWeights: async () => weights }), refs);
    // skin: (3 x (30,60,90) + 1 x (90,0,30)) / 4 = (45,45,75); eyes: (80,40,0); hair: mean of (10,20,30) and (30,40,50)
    expect(out).toEqual(['#2d2d4b', '#502800', '#141e28']);
    expect(weightedRangeColor(skin, weights, 'skin')).toEqual({ r: 45, g: 45, b: 75 });
    // 0x150 is outside every face range: it never enters a swatch
    expect(weightedRangeColor(eyes, new Map([[0x150, 9]]), 'eyes')).toBeNull();
  });

  it('a range the body does not use keeps its retail spot; a weights read that rejects rejects the call (the view asks again), never a silent spot', async () => {
    expect(await resolveSwatches(data({ bodyIndexWeights: async () => new Map([[0x10, 1]]) }), refs)).toEqual(['#1e3c5a', '#ffff00', '#646464']);
    await expect(resolveSwatches(data({ bodyIndexWeights: () => Promise.reject(new BodyWeightsPending(0, 1)) }), refs)).rejects.toBeInstanceOf(BodyWeightsPending);
  });

  it(`retryingBodyWeights: a null or failed read rejects (pending) until miss ${BODY_WEIGHTS_TRIES} of ${BODY_WEIGHTS_TRIES}, which settles for null; per style; a usable read resets`, async () => {
    const answers: Array<Map<number, number> | null | 'throw'> = [null, 'throw', null, new Map([[1, 1]])];
    const read = retryingBodyWeights(async () => { const a = answers.shift(); if (a === 'throw') throw new Error('404'); return a ?? null; });
    await expect(read(2)).rejects.toBeInstanceOf(BodyWeightsPending);
    await expect(read(2)).rejects.toBeInstanceOf(BodyWeightsPending);
    expect(await read(2)).toBeNull(); // the cap: the retail spots from here on
    expect(await read(4)).toEqual(new Map([[1, 1]])); // another style has its own count
    const flaky = [null, new Map([[1, 1]]), null];
    const r2 = retryingBodyWeights(async () => flaky.shift() ?? null);
    await expect(r2(0)).rejects.toBeInstanceOf(BodyWeightsPending);
    expect(await r2(0)).not.toBeNull();
    await expect(r2(0)).rejects.toBeInstanceOf(BodyWeightsPending); // the count restarted after the usable read
  });

  it('each ref is coloured from the body weights of its own hair style (absent = style 0); one read per style', async () => {
    const asked: number[] = [];
    const perStyle = new Map([[0, new Map([[0x10, 1]])], [3, new Map([[0x20, 1]])]]);
    const out = await resolveSwatches(data({ bodyIndexWeights: async (st) => { asked.push(st); return perStyle.get(st) ?? null; } }), [
      { kind: 'skin', shade: 0.5 }, { kind: 'skin', shade: 0.5, bodyStyle: 3 }, { kind: 'skin', shade: 0.5, bodyStyle: 3 }, { kind: 'skin', shade: 0.5, bodyStyle: 5 },
    ]);
    expect(out).toEqual(['#1e3c5a', '#5a001e', '#5a001e', '#fafafa']); // style 5 has no weights: the retail spot
    expect(asked.sort()).toEqual([0, 3, 5]);
  });

  it('only heritage 6 (by id) reads body weights', () => {
    const figures = {} as PreviewFigures;
    expect(typeof figureSwatchData(figures, 6, 1).bodyIndexWeights).toBe('function');
    expect(typeof figureSwatchData(figures, 6, 2).bodyIndexWeights).toBe('function');
    for (const h of [1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 13]) expect(figureSwatchData(figures, h, 1).bodyIndexWeights, `heritage ${h}`).toBeUndefined();
  });
});

const datPresent = existsSync(DAT_PATHS.portal);

describe.skipIf(!datPresent)('Gear Knight look data and swatches (needs DAT files)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let dat: any;
  const GEAR_ATLAS = 0x05002f81;

  beforeAll(async () => {
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
    const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
    const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
    const { ClothingRenderer } = await import('../packages/renderer/src/models/ClothingRenderer.js');
    const { AppearanceManager } = await import('../packages/renderer/src/models/AppearanceManager.js');
    const { CharacterModelBuilder } = await import('../packages/renderer/src/models/CharacterModelBuilder.js');
    const { FACE_SUBPALETTE_RANGES } = await import('../packages/renderer/src/models/AppearanceOverrides.js');
    const { CHARGEN_SPOT_SAMPLE, palSetSpotColor, paletteSpotColor } = await import('../packages/renderer/src/ui/ChargenColorWheel.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const { GfxObj } = await import('../packages/dat-parser/src/file-types/GfxObj.js');
    const { Surface } = await import('../packages/dat-parser/src/file-types/Surface.js');
    const db = openDat(DAT_PATHS.portal);
    const textures = new TextureManager(db);
    const materials = new MaterialFactory(db, textures);
    const models = new ModelRenderer(db, materials);
    const setups = new SetupModelRenderer(db, models);
    const appearance = new AppearanceManager(db);
    const clothing = new ClothingRenderer(db, setups, models, materials);
    const builder = new CharacterModelBuilder(db, setups, clothing, appearance);
    // The PreviewFigures surface figureSwatchData reads, over the whole DAT (everything is "resident").
    const figures = {
      db, textures, setups, appearance, clothing,
      sex: (h: number, g: number) => builder.getSexCG(h as never, g as never),
      fetcher: { ensure: async () => ({ fetched: [], unknownRoots: [] }) },
    } as unknown as PreviewFigures;
    dat = { db, textures, builder, appearance, figures, FACE_SUBPALETTE_RANGES, CHARGEN_SPOT_SAMPLE, palSetSpotColor, paletteSpotColor, DatReader, GfxObj, Surface };
  }, 120_000);

  type Obj = { textureChanges: Array<{ oldTexture: number; newTexture: number }>; animPartChanges: unknown[]; subPalettes: unknown[]; paletteId: number };
  const identity = (o: Obj): boolean => o.textureChanges.every((t) => t.oldTexture === t.newTexture) && o.animPartChanges.length === 0 && o.subPalettes.length === 0 && !o.paletteId;

  for (const gender of [1, 2]) {
    it(`Gear ${gender === 1 ? 'male' : 'female'}: eye strip, nose and mouth choices change nothing; every hair style past the first swaps the body atlas`, () => {
      const sex = dat.builder.getSexCG(6, gender);
      expect(sex.eyeStripList.length).toBeGreaterThan(1);
      for (const e of sex.eyeStripList) { expect(identity(e.objDesc)).toBe(true); expect(identity(e.objDescBald)).toBe(true); }
      for (const n of sex.noseStripList) expect(identity(n.objDesc)).toBe(true);
      for (const m of sex.mouthStripList) expect(identity(m.objDesc)).toBe(true);
      // The head part those identity changes name is the invisible GfxObj the base ObjDesc puts there.
      expect(sex.baseObjDesc.animPartChanges.find((a: { partIndex: number }) => a.partIndex === 16)?.partId).toBe(0x010001ec);
      const swaps = sex.hairStyleList.map((h: { objDesc: Obj }) => [...new Set(h.objDesc.textureChanges.filter((t) => t.oldTexture !== t.newTexture).map((t) => `${t.oldTexture.toString(16)}>${t.newTexture.toString(16)}`))]);
      expect(swaps[0]).toEqual([]);
      for (const s of swaps.slice(1)) { expect(s).toHaveLength(1); expect(s[0].startsWith(GEAR_ATLAS.toString(16))).toBe(true); }
      expect(new Set(swaps.slice(1).map((s: string[]) => s[0])).size).toBe(swaps.length - 1); // each a different atlas
    });

    it(`Gear ${gender === 1 ? 'male' : 'female'}: for every hair style, every swatch is the mean colour the renderer's decode draws in its range of that style's body atlas; style 0's are darker than the retail spot`, async () => {
      const sex = dat.builder.getSexCG(6, gender);
      const atlasOf = (style: number): number => sex.hairStyleList[style].objDesc.textureChanges.find((t: { oldTexture: number }) => t.oldTexture === GEAR_ATLAS)?.newTexture ?? GEAR_ATLAS;
      expect(sex.hairStyleList).toHaveLength(7);
      for (let style = 0; style < sex.hairStyleList.length; style++) {
      // Every base part draws the one atlas.
      for (const a of sex.baseObjDesc.animPartChanges) {
        if (a.partId === 0x010001ec) continue;
        const g = new dat.GfxObj(new dat.DatReader(dat.db.getFileData(a.partId)));
        for (const sid of g.surfaces) expect(dat.Surface.read(new dat.DatReader(dat.db.getFileData(sid))).origTextureId).toBe(GEAR_ATLAS);
      }
      /** Decode the atlas with `colors` over the face range and transparent black elsewhere; mean of the opaque texels. */
      const atlas = atlasOf(style);
      const drawn = (colors: readonly number[], kind: 'skin' | 'hair' | 'eyes'): [number, number, number] => {
        const { offset, numColors } = dat.FACE_SUBPALETTE_RANGES[kind];
        const p = Array.from({ length: 2048 }, (_, i) => (i >= offset && i < offset + numColors ? (colors[i] | 0xff000000) >>> 0 : 0));
        const img = dat.textures.getRGBAWithPalette(atlas, p);
        let r = 0, g = 0, b = 0, n = 0;
        for (let i = 0; i < img.data.length; i += 4) if (img.data[i + 3] === 255) { r += img.data[i]; g += img.data[i + 1]; b += img.data[i + 2]; n++; }
        expect(n).toBeGreaterThan(0);
        return [r / n, g / n, b / n];
      };
      const hex = (c: readonly number[]) => c.map((v) => Math.round(v));
      const parse = (css: string) => [1, 3, 5].map((i) => parseInt(css.slice(i, i + 2), 16));
      const luma = (c: readonly number[]) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
      const data = figureSwatchData(dat.figures, 6, gender);
      const refs: SwatchRef[] = [
        ...sex.hairColorList.map((_: number, i: number) => ({ kind: 'hair', index: i, bodyStyle: style }) as SwatchRef),
        ...sex.eyeColorList.map((_: number, i: number) => ({ kind: 'eyes', index: i, bodyStyle: style }) as SwatchRef),
        ...Array.from({ length: 30 }, (_, i) => ({ kind: 'skin', shade: skinShadeOf(i, 30), bodyStyle: style }) as SwatchRef),
      ];
      const out = await resolveSwatches(data, refs);
      let spotLighter = 0, skinGap = 0, hairGap = 0;
      refs.forEach((ref, i) => {
        let expected: number[];
        let spot: { r: number; g: number; b: number };
        if (ref.kind === 'hair') {
          const ids: number[] = dat.appearance.loadPaletteSet(sex.hairColorList[ref.index]).paletteList;
          const each = ids.map((id) => drawn(dat.appearance.loadPaletteColors(id), 'hair'));
          expected = [0, 1, 2].map((k) => each.reduce((a, c) => a + Math.floor(c[k]), 0) / each.length);
          spot = dat.palSetSpotColor(ids, dat.CHARGEN_SPOT_SAMPLE.hair, (id: number) => dat.appearance.loadPaletteColors(id));
        } else if (ref.kind === 'eyes') {
          const colors = dat.appearance.loadPaletteColors(sex.eyeColorList[ref.index]);
          expected = drawn(colors, 'eyes');
          spot = dat.paletteSpotColor(colors, dat.CHARGEN_SPOT_SAMPLE.eyes);
        } else {
          const id = dat.appearance.loadPaletteSet(sex.skinPalSet).getPaletteId((ref as { shade: number }).shade);
          const colors = dat.appearance.loadPaletteColors(id);
          expected = drawn(colors, 'skin');
          spot = dat.paletteSpotColor(colors, dat.CHARGEN_SPOT_SAMPLE.skin);
        }
        const got = parse(out[i]!);
        got.forEach((v, k) => expect(Math.abs(v - expected[k]), `style ${style} ${JSON.stringify(ref)} channel ${k}: got ${got} drawn ${hex(expected)}`).toBeLessThanOrEqual(1));
        const spotRgb = [spot.r, spot.g, spot.b];
        if (ref.kind !== 'hair' && luma(spotRgb) > luma(got)) spotLighter++;
        if (ref.kind === 'skin') skinGap += luma(spotRgb) - luma(got);
        if (ref.kind === 'hair') hairGap = Math.max(hairGap, Math.abs(luma(spotRgb) - luma(got)));
      });
      // The finding (style 0, the setup's own atlas): the skin and eye spots are lighter than the body for every
      // choice but the black eye, the skin tones by a lot; the hair spot (0xD0) sits inside the band the atlas uses.
      if (style === 0) {
        expect(spotLighter).toBe(30 + sex.eyeColorList.length - 1);
        expect(skinGap / 30).toBeGreaterThan(80);
        expect(hairGap).toBeLessThan(20);
      }
      }
    });

    it(`Gear ${gender === 1 ? 'male' : 'female'}: a weights read that found its atlas missing is not kept; the next ask, once it arrived, gets the colours`, async () => {
      // The atlas level texture of style 0 is not resident until after the first ask (a fetch that failed or was late).
      const level = dat.textures.resolveLevelTextureId(GEAR_ATLAS, 'portal');
      let ensures = 0, firstAskDone = false;
      const figures = {
        ...dat.figures,
        db: { getFileData: (id: number) => ((id >>> 0) === level && !firstAskDone ? null : dat.db.getFileData(id)) },
        fetcher: { ensure: async () => { ensures++; return { fetched: [], unknownRoots: [] }; } },
      } as unknown as PreviewFigures;
      const data = figureSwatchData(figures, 6, gender);
      await expect(data.bodyIndexWeights!(0)).rejects.toBeInstanceOf(BodyWeightsPending); // not yet: ask again
      firstAskDone = true;
      const before = ensures;
      const w = await data.bodyIndexWeights!(0);
      expect(w).not.toBeNull();
      expect(ensures).toBeGreaterThan(before); // a real second read, not the remembered null
      expect(await data.bodyIndexWeights!(0)).toBe(w); // a usable count is kept
    });
  }
});
