/**
 * DreamWeave select doll and creator: the figure draws retail's close-range meshes and the look's clothing colours.
 *
 * 1. Ids as the client reads them: ACE's ObjDesc wire drops a DID class the id carries and the reader adds it back
 *    (WritePackedDwordOfKnownType / readPackedDwordOfKnownType), and ACE keeps many clothing sub-palette ids without
 *    the class. A stage character's stored look (WebLookSnapshot 9035, read 2026-11-30) carries 0x5C4, 0x472, 0x1094...
 *    beside full 0x04001FC7 ids. Read raw they named no palette, so the doll drew worn clothing untinted.
 * 2. Detail (REAL portal.dat, LOCAL ONLY: ACJS_DAT_DIR=<dir holding client_portal.dat>): every doll part draws its
 *    degrades[0] GfxObj, as retail's chargen and paperdoll do. Before, the doll drew the base GfxObj (Aluvian female
 *    chest in a Smock: 0x010004b9, 41 polygons, instead of 0x01001797, 83): boxy, no waist.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import * as THREE from 'three';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { ClothingTable } from '../packages/dat-parser/src/file-types/ClothingTable.js';
import { knownTypeId, parseSummariesJson } from '../packages/renderer/src/dreamweave/select/summaries.js';
import { objectPath, packPath, pointerPath } from '../packages/renderer/src/dreamweave/chargenSet/format.js';
import { DAT_PINS } from '../packages/renderer/src/dreamweave/files/pins.js';
import { ChargenSetFetcher, type FetchFn } from '../packages/renderer/src/dreamweave/frontdoor/preview/fetcher.js';
import { PreviewFigures, type CharacterLook } from '../packages/renderer/src/dreamweave/frontdoor/preview/figure.js';
import { AppearanceManager } from '../packages/renderer/src/models/AppearanceManager.js';
import { buildChargenSet, type BuiltSet } from '../tools/lib/chargen-set-build.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { DegradeLod, type DegradeChain } from '../packages/renderer/src/models/DegradeLod.js';
import { DAT_ARRIVAL_COALESCE_MS, noteDatMiss, noteDatMissResolved } from '@ac/dat-parser/streaming/DatMiss.js';

const GOLDEN = readFileSync(resolve(__dirname, 'fixtures/dreamweave-character-summaries-v1-golden.json'), 'utf8');

describe('look ids are read the way the ObjDesc wire reads them', () => {
  it('knownTypeId adds a missing DID class, keeps a present one, leaves 0 alone', () => {
    expect(knownTypeId(0x5c4, 0x04000000)).toBe(0x040005c4);
    expect(knownTypeId(0x04001fc7, 0x04000000)).toBe(0x04001fc7);
    expect(knownTypeId(0x1233, 0x01000000)).toBe(0x01001233);
    expect(knownTypeId(0x0500025c, 0x05000000)).toBe(0x0500025c);
    expect(knownTypeId(0, 0x04000000)).toBe(0);
  });

  it('a summary look and its held items carry full palette, texture and part ids', () => {
    const doc = JSON.parse(GOLDEN) as { characters: Array<Record<string, unknown>> };
    const row = doc.characters.find((c) => c.look !== null && typeof c.look === 'object')!;
    row.look = {
      setup: 0x0200004e, motion: 0x09000001, palette: 0x7e,
      sub_palettes: [{ id: 0x5c4, offset: 0x40, length: 8 }, { id: 0x04001fc7, offset: 0x18, length: 8 }],
      texture_changes: [{ part: 9, old: 0x3de, new: 0x0500025e }],
      anim_parts: [{ part: 9, model: 0x4b9 }, { part: 0, model: 0x01000477 }],
      held: [{ loc: 1, placement: 1, setup: 0x02000065, scale: 1.1, palette: 0xbef, sub_palettes: [{ id: 0x472, offset: 0, length: 8 }], texture_changes: [], anim_parts: [] }],
    };
    const r = parseSummariesJson(JSON.stringify(doc));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const look = r.summaries.characters.find((c) => c.look?.setup === 0x0200004e)!.look!;
    expect(look.palette).toBe(0x0400007e);
    expect(look.sub_palettes.map((s) => s.id)).toEqual([0x040005c4, 0x04001fc7]);
    expect(look.texture_changes).toEqual([{ part: 9, old: 0x050003de, new: 0x0500025e }]);
    expect(look.anim_parts.map((a) => a.model)).toEqual([0x010004b9, 0x01000477]);
    expect(look.held?.[0]?.palette).toBe(0x04000bef);
    expect(look.held?.[0]?.sub_palettes[0]?.id).toBe(0x04000472);
  });
});

describe('the doll registers its parts with a level-0 degrade system (no DAT)', () => {
  const BASE = 0x010004b9;
  const DETAIL = 0x01001797;
  const chain: DegradeChain = {
    infoId: 0x110007a0,
    degrades: [
      { gfxObjId: DETAIL, degradeMode: 1, minDist: 0, idealDist: 8, maxDist: 8 },
      { gfxObjId: BASE, degradeMode: 1, minDist: 2, idealDist: 10, maxDist: 10 },
    ],
    levelIds: [DETAIL, BASE],
    sortCenter: new THREE.Vector3(),
  };
  const noFetch: FetchFn = async () => new Response('', { status: 404 });
  const basePart = () => {
    const part = new THREE.Group();
    const m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    m.name = 'base';
    part.add(m);
    return part;
  };
  const detail = () => {
    const g = new THREE.Group();
    g.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()));
    return g;
  };

  it('pinned at level 0, and wired into the doll\'s setup builds', () => {
    const figures = new PreviewFigures(new ChargenSetFetcher({ fetch: noFetch }));
    expect(figures.lod.forceLevel).toBe(0);
    expect((figures.setups as unknown as { degradeLod: unknown }).degradeLod).toBe(figures.lod);
    const built = new THREE.Group();
    vi.spyOn(figures.setups, 'createSetupMeshWithOverrides').mockReturnValue(built);
    const look: CharacterLook = { setup: 0x0200004e, motion: 0, palette: 0, sub_palettes: [], texture_changes: [], anim_parts: [] };
    const b = figures.buildLook(look);
    // The player's own figure: never degraded, never re-oriented by a distance pass.
    expect(b.group?.userData[DegradeLod.NO_DEGRADE_KEY]).toBe(true);
    figures.dispose();
  });

  it('releaseExcept retires the degrade entries of figures that left the screen', () => {
    const figures = new PreviewFigures(new ChargenSetFetcher({ fetch: noFetch }));
    figures.lod.setChain(BASE, chain);
    const scene = new THREE.Scene();
    const shown = new THREE.Group();
    const gone = new THREE.Group();
    const a = basePart(); shown.add(a); scene.add(shown);
    const b = basePart(); gone.add(b);
    figures.lod.attachPart(a, BASE, detail, shown);
    figures.lod.attachPart(b, BASE, detail, gone);
    expect(figures.lod.partCount).toBe(2);
    figures.releaseExcept([shown]);
    expect(figures.lod.partCount).toBe(1);
    figures.dispose();
    expect(figures.lod.partCount).toBe(0);
  });

  it('a part whose level-0 GfxObj missed falls back to its own base instead of drawing nothing', () => {
    const lod = new DegradeLod(null);
    lod.setChain(BASE, chain);
    const part = basePart();
    lod.attachPart(part, BASE, () => { noteDatMiss(); return null; });
    expect(part.getObjectByName('base')!.visible).toBe(false);
    lod.fallBackToBase();
    expect(part.getObjectByName('base')!.visible).toBe(true);
    expect(lod.partCount).toBe(0);
    lod.dispose();
  });

  it('a disposed degrade system no longer hears DAT arrivals', async () => {
    const lod = new DegradeLod(null);
    lod.setChain(BASE, chain);
    lod.attachPart(basePart(), BASE, () => { noteDatMiss(); return null; });
    lod.dispose();
    noteDatMissResolved();
    await new Promise((r) => setTimeout(r, DAT_ARRIVAL_COALESCE_MS * 3));
    expect((lod as unknown as { retryUnresolved: boolean }).retryUnresolved).toBe(false);
  });
});

const present = existsSync(DAT_PATHS.portal);

type Tree = Map<string, Uint8Array>;
function treeOf(built: BuiltSet): Tree {
  const t: Tree = new Map([[pointerPath(), built.pointerBytes]]);
  for (const p of built.packs) t.set(packPath(p.hash), p.stored);
  for (const [h, o] of built.objects) t.set(objectPath(h), o);
  return t;
}
const serve = (tree: Tree): FetchFn => async (url) => {
  const b = tree.get(url.replace(/^\//, ''));
  return b ? new Response(b.slice() as BlobPart) : new Response('', { status: 404 });
};

/** The GfxObj ids whose meshes draw under `part` (every ancestor visible), read from the meshes' userData. */
function drawnGfx(part: THREE.Object3D, levelIds: Map<string, number>, baseId: number): number[] {
  const out = new Set<number>();
  part.traverse((o) => {
    if (!(o as THREE.Mesh).isMesh) return;
    let holder: string | null = null;
    for (let n: THREE.Object3D | null = o; n && n !== part; n = n.parent) {
      if (!n.visible) return;
      if (n.name.startsWith('lod_')) holder = n.name;
    }
    out.add(holder ? levelIds.get(holder)! : baseId);
  });
  return [...out];
}

describe.skipIf(!present)('select doll draws the close-range meshes (real portal.dat)', () => {
  let real: DatDatabase;
  let built: BuiltSet;

  beforeAll(async () => {
    real = openDat(DAT_PATHS.portal);
    built = await buildChargenSet(real, DAT_PINS.portal!.sha256);
  }, 300_000);

  it('an Aluvian female in Smock and Trousers draws chest 0x01001797, not the base 0x010004b9', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('no request outside the fake set'); });
    const p = built.packs.find((x) => x.heritage === 1 && x.gender === 2)!;
    expect(p).toBeDefined();
    const fetcher = new ChargenSetFetcher({ fetch: serve(treeOf(built)), sleep: async () => undefined });
    const figures = new PreviewFigures(fetcher);
    await fetcher.pack(p.heritage, p.gender);
    const sex = figures.sex(p.heritage, p.gender)!;
    expect(sex.setupId >>> 0).toBe(0x0200004e);

    // Trousers then Smock, ACE's ClothingPriority order (22 before 104), as a summary look carries them.
    const anim_parts: Array<{ part: number; model: number }> = sex.baseObjDesc.animPartChanges.map((a) => ({ part: a.partIndex, model: a.partId }));
    for (const table of [0x100000f4, 0x100000fc]) {
      const t = new ClothingTable(new DatReader(real.getFileData(table)!));
      for (const e of t.clothingBaseEffects.get(0x0200004e)!.cloObjectEffects) anim_parts.push({ part: e.index, model: e.modelId });
    }
    const look: CharacterLook = { setup: sex.setupId, motion: sex.motionTable, palette: sex.basePalette, sub_palettes: [], texture_changes: [], anim_parts };
    const prepared = await figures.prepareLook(look, { heritage: p.heritage, gender: p.gender }, false);
    expect(prepared.look.anim_parts.some((a) => a.part === 9 && a.model === 0x010004b9), 'the Smock chest is in the hosted set').toBe(true);
    const b = figures.buildLook(prepared.look);
    expect(b.misses).toEqual([]);
    const chest = b.group!.getObjectByName('part_9')!;
    expect(chest.userData.acDegrade?.level).toBe(0);
    expect(drawnGfx(chest, new Map([['lod_0', 0x01001797]]), 0x010004b9)).toEqual([0x01001797]);
    figures.dispose();
    vi.restoreAllMocks();
  });

  it('a short clothing sub-palette id names a palette only with its DID class', () => {
    const pals = new AppearanceManager(real);
    expect(pals.loadPaletteColors(0x5c4) ?? null).toBeNull();
    expect(pals.loadPaletteColors(knownTypeId(0x5c4, 0x04000000))).toBeTruthy();
  });
});
