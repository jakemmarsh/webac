/**
 * DreamWeave front door preview: held items on the select doll over the REAL dats (LOCAL ONLY: skips without them;
 * ACJS_DAT_DIR=<dir holding client_portal.dat>).
 *
 * The hosted set is built in memory from the portal.dat by the set tool's own builder and served through a fake
 * fetch (as verify-frontdoor-preview-local-gear.ts); the local source is the real createLocalPortal over a fake OPFS
 * root whose client_portal.dat is the real file read lazily from disk.
 *
 * The items are two retail weenies, as ACE's look.held carries them (setup = the weenie's Setup DID, scale = its
 * DefaultScale, the ObjDesc from its ClothingBase table entry for that setup with the table's first palette template at
 * shade 0 over its PaletteBase; loc / placement from ACE Creature_Equipment.GetPlacementLocation):
 *  - wcid 351 swordlong: Setup 0x02000065, PaletteBase 0x04000BEF, ClothingBase 0x10000139, scale 1.1, MeleeWeapon ->
 *    loc 1 (RightHand), placement 1 (RightHandCombat);
 *  - wcid 91 shieldkite: Setup 0x02000164, PaletteBase 0x04000BEF, ClothingBase 0x1000009A, scale 0.75, ItemType
 *    Armor -> loc 3 (Shield), placement 6 (Shield).
 * (ace_world weenie_properties_d_i_d types 1/6/7 and weenie_properties_float type 39, read 2026-11-30.)
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { existsSync, openAsBlob } from 'node:fs';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { ClothingTable } from '../packages/dat-parser/src/file-types/ClothingTable.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { objectPath, packPath, pointerPath, readPack } from '../packages/renderer/src/dreamweave/chargenSet/format.js';
import { DAT_FILE_NAMES, DAT_PINS, OPFS_DATS_DIR, STATE_FILE_NAME } from '../packages/renderer/src/dreamweave/files/pins.js';
import { emptyState, serializeDatState } from '../packages/renderer/src/dreamweave/files/state.js';
import { ChargenSetFetcher, type FetchFn } from '../packages/renderer/src/dreamweave/frontdoor/preview/fetcher.js';
import { PreviewFigures, type CharacterLook } from '../packages/renderer/src/dreamweave/frontdoor/preview/figure.js';
import { PreviewController, type PreviewStatus, type ShownFigure } from '../packages/renderer/src/dreamweave/frontdoor/preview/controller.js';
import { heldRoots, type HeldItemLook } from '../packages/renderer/src/dreamweave/frontdoor/preview/held.js';
import { createLocalPortal, type LocalPortalDir, type LocalPortalFile } from '../packages/renderer/src/dreamweave/frontdoor/preview/localPortal.js';
import { AppearanceManager } from '../packages/renderer/src/models/AppearanceManager.js';
import { collectLiveResources } from '../packages/renderer/src/models/ResourceSweep.js';
import { heldCopiesUnder } from '../packages/renderer/src/models/WieldedItemVisual.js';
import { buildChargenSet, type BuiltSet } from '../tools/lib/chargen-set-build.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const present = existsSync(DAT_PATHS.portal);

type Tree = Map<string, Uint8Array>;
function treeOf(built: BuiltSet): Tree {
  const t: Tree = new Map([[pointerPath(), built.pointerBytes]]);
  for (const p of built.packs) t.set(packPath(p.hash), p.stored);
  for (const [h, o] of built.objects) t.set(objectPath(h), o);
  return t;
}
function serve(tree: Tree) {
  const log: string[] = [];
  const fn: FetchFn = async (url) => {
    const path = url.replace(/^\//, '');
    log.push(path);
    const b = tree.get(path);
    return b ? new Response(b.slice() as BlobPart) : new Response('', { status: 404 });
  };
  return { fn, log };
}

/** A fake OPFS root over the real portal.dat on disk (lazy: only sliced ranges are read). Counts the bytes read. */
async function diskOpfs(path: string) {
  const blob = await openAsBlob(path);
  const stats = { reads: 0, bytes: 0 };
  const state = serializeDatState({
    ...emptyState(),
    files: { portal: { name: DAT_FILE_NAMES.portal, size: blob.size, sha256: DAT_PINS.portal!.sha256, pinned: blob.size === DAT_PINS.portal!.size, source: 'local', complete: true, resume: null, error: null } },
  });
  const dat: LocalPortalFile & { text(): Promise<string> } = {
    size: blob.size,
    text: async () => { throw new Error('not text'); },
    slice: (start, end) => ({
      arrayBuffer: async () => {
        const b = await blob.slice(start, end).arrayBuffer();
        stats.reads++;
        stats.bytes += b.byteLength;
        return b;
      },
    }),
  };
  const notFound = () => new DOMException('not found', 'NotFoundError');
  const leaf: LocalPortalDir = {
    getDirectoryHandle: async () => { throw notFound(); },
    getFileHandle: async (name) => {
      if (name === STATE_FILE_NAME) return { getFile: async () => ({ size: state.length, slice: () => { throw new Error('x'); }, text: async () => state }) };
      if (name === DAT_FILE_NAMES.portal) return { getFile: async () => dat };
      throw notFound();
    },
  };
  const dirAt = (depth: number): LocalPortalDir => ({
    getDirectoryHandle: async (name) => {
      if (name !== OPFS_DATS_DIR[depth]) throw notFound();
      return depth + 1 === OPFS_DATS_DIR.length ? leaf : dirAt(depth + 1);
    },
    getFileHandle: async () => { throw notFound(); },
  });
  return { root: dirAt(0), stats };
}

const grantAll = { request: async <T>(_n: string, _o: unknown, cb: (l: unknown) => Promise<T>) => cb({}) };

/** A retail item as ACE's look.held carries it: its ClothingBase entry for its setup, first template, shade 0. */
function heldItem(real: DatDatabase, w: { setup: number; palette: number; clothing: number; scale: number; loc: number; placement: number }): HeldItemLook {
  const t = new ClothingTable(new DatReader(real.getFileData(w.clothing)!));
  const base = t.clothingBaseEffects.get(w.setup);
  const template = [...t.clothingSubPalEffects.values()][0];
  const pals = new AppearanceManager(real);
  const sub_palettes = (template?.cloSubPalettes ?? []).flatMap((sp) => {
    const pal = pals.loadPaletteSet(sp.paletteSet)?.getPaletteId(0) ?? 0;
    return pal ? sp.ranges.map((r) => ({ id: pal, offset: r.offset / 8, length: r.numColors / 8 })) : [];
  });
  return {
    loc: w.loc, placement: w.placement, setup: w.setup, scale: w.scale, palette: w.palette, sub_palettes,
    texture_changes: (base?.cloObjectEffects ?? []).flatMap((e) => e.cloTextureEffects.map((x) => ({ part: e.index, old: x.oldTexture, new: x.newTexture }))),
    anim_parts: (base?.cloObjectEffects ?? []).map((e) => ({ part: e.index, model: e.modelId })),
  };
}

const SWORD = { setup: 0x02000065, palette: 0x04000bef, clothing: 0x10000139, scale: 1.1, loc: 1, placement: 1 };
const SHIELD = { setup: 0x02000164, palette: 0x04000bef, clothing: 0x1000009a, scale: 0.75, loc: 3, placement: 6 };

describe.skipIf(!present)('front door preview: held items from the player\'s own portal.dat (real portal.dat)', () => {
  let real: DatDatabase;
  let built: BuiltSet;
  let tree: Tree;

  beforeAll(async () => {
    real = openDat(DAT_PATHS.portal);
    built = await buildChargenSet(real, DAT_PINS.portal!.sha256);
    tree = treeOf(built);
  }, 300_000);

  it('a long sword and a kite shield hang under the figure\'s holding parts; hosted alone draws neither', async () => {
    const p = built.packs[0]!;
    const index = readPack(p.raw).index;
    const owner = { heritage: p.heritage, gender: p.gender };
    const globalFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('no request outside chargen/v1/'); });
    const env = { setTimer: () => 0, clearTimer: () => undefined, intentAllowed: () => false };

    const held = [heldItem(real, SWORD), heldItem(real, SHIELD)];
    // The items' setups are not in the hosted set: only the player's files can draw them.
    for (const h of held) expect(index.files[String(h.setup)], `0x${h.setup.toString(16)}`).toBeUndefined();

    // Control: hosted only.
    const hs = serve(tree);
    const hostedFetcher = new ChargenSetFetcher({ fetch: hs.fn, sleep: async () => undefined });
    const hostedFigures = new PreviewFigures(hostedFetcher);
    await hostedFetcher.pack(p.heritage, p.gender);
    const sex = hostedFigures.sex(p.heritage, p.gender)!;
    const body: CharacterLook = {
      setup: sex.setupId, motion: sex.motionTable, palette: sex.basePalette, sub_palettes: [],
      texture_changes: sex.baseObjDesc.textureChanges.map((x) => ({ part: x.partIndex, old: x.oldTexture, new: x.newTexture })),
      anim_parts: sex.baseObjDesc.animPartChanges.map((a) => ({ part: a.partIndex, model: a.partId })),
    };
    const look: CharacterLook = { ...body, held };
    const hShown: ShownFigure[] = [];
    const hc = new PreviewController(hostedFigures, (f) => hShown.push(f), env);
    const hStatuses: PreviewStatus[] = [];
    hc.onStatus((s) => hStatuses.push(s));
    await hc.setLook(look, owner, { useLocal: true });
    expect(hStatuses.at(-1)).toEqual({ state: 'ready' });
    expect(heldCopiesUnder(hShown.at(-1)!.group)).toEqual([]);
    for (const path of hs.log) expect(path.startsWith('chargen/v1/'), path).toBe(true);
    hc.dispose();
    hostedFigures.dispose();

    // The hosted set keeps the figure Setup's HoldingLocations (the set stores the dat file whole).
    const rawSetup = new SetupModel(new DatReader(real.getFileData(sex.setupId)!));
    const hand = rawSetup.holdingLocations.get(SWORD.loc)!;
    const shieldAt = rawSetup.holdingLocations.get(SHIELD.loc)!;
    expect(hand).toBeDefined();
    expect(shieldAt).toBeDefined();

    // With the player's portal.dat.
    const opfs = await diskOpfs(DAT_PATHS.portal);
    const local = createLocalPortal({ root: opfs.root, locks: grantAll as never });
    const s = serve(tree);
    const fetcher = new ChargenSetFetcher({ fetch: s.fn, sleep: async () => undefined });
    const figures = new PreviewFigures(fetcher, { local });
    await fetcher.pack(p.heritage, p.gender);
    expect(figures.setups.loadSetupModel(sex.setupId)?.holdingLocations.get(SWORD.loc)?.partId).toBe(hand.partId);

    const shown: ShownFigure[] = [];
    const c = new PreviewController(figures, (f) => shown.push(f), env);
    const statuses: PreviewStatus[] = [];
    c.onStatus((x) => statuses.push(x));
    await c.setLook(look, owner, { useLocal: true });
    expect(statuses.at(-1)).toEqual({ state: 'ready' });
    const group = shown.at(-1)!.group;
    const copies = heldCopiesUnder(group).sort((x, y) => x.name.localeCompare(y.name)); // traversal order is by part
    expect(copies.map((o) => [o.name, o.parent?.name])).toEqual([['wielded_1', `part_${hand.partId}`], ['wielded_3', `part_${shieldAt.partId}`]]);
    for (const o of copies) {
      let meshes = 0;
      o.traverse((m) => { if ((m as THREE.Mesh).isMesh) meshes++; });
      expect(meshes, o.name).toBeGreaterThan(0);
    }

    // A direct attach over the same files: every item attached, no read of a missing file anywhere.
    const prepared = await figures.prepareLook(look, owner, true);
    expect(prepared.held?.map((h) => h.setup)).toEqual([SWORD.setup, SHIELD.setup]);
    const b = figures.buildLook(prepared.look, { local: (prepared.local?.length ?? 0) > 0 });
    expect(b.misses).toEqual([]);
    expect(figures.attachHeld(b.group!, prepared.look.setup, prepared.held!)).toEqual(['attached', 'attached']);
    expect(fetcher.resident.takeMisses()).toEqual([]);

    const heldIds = new Set(held.flatMap(heldRoots));
    console.info(`held: sword 0x${SWORD.setup.toString(16)} on part_${hand.partId}, shield 0x${SHIELD.setup.toString(16)} on part_${shieldAt.partId} (${p.name}); `
      + `${heldIds.size} held roots, local files held ${[...local.ids()].length}; ${opfs.stats.reads} range reads, ${opfs.stats.bytes} bytes read of ${DAT_PINS.portal!.size}`);
    expect(opfs.stats.bytes).toBeLessThan(8 * 1024 * 1024);
    for (const id of heldIds) if (!index.files[String(id)]) expect(fetcher.resident.has(id), `0x${id.toString(16)}`).toBe(false);
    for (const path of s.log) expect(path.startsWith('chargen/v1/'), path).toBe(true);
    expect(globalFetch).not.toHaveBeenCalled();

    // A figure swap releases the held items' textures: whatever the next figure (no held) does not draw is disposed.
    const heldTextures = [...collectLiveResources(copies).textures];
    expect(heldTextures.length).toBeGreaterThan(0);
    const disposed = new Set<THREE.Texture>();
    for (const t of heldTextures) t.addEventListener('dispose', () => disposed.add(t));
    await c.setLook(body, owner, { useLocal: true });
    const next = shown.at(-1)!.group;
    expect(next).not.toBe(group);
    expect(heldCopiesUnder(next)).toEqual([]);
    const nextLive = collectLiveResources([next]).textures;
    const heldOnly = heldTextures.filter((t) => !nextLive.has(t));
    expect(heldOnly.length).toBeGreaterThan(0);
    expect(heldOnly.filter((t) => !disposed.has(t)).length).toBe(0);
    console.info(`held: ${heldTextures.length} held textures, ${heldOnly.length} held-only, all disposed on the swap`);
    c.dispose();
    figures.dispose();
  }, 300_000);
});
