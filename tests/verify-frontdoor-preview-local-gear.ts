/**
 * DreamWeave front door preview: worn gear on the select doll from the player's own portal.dat, over the REAL dats
 * (LOCAL ONLY: skips without them; ACJS_DAT_DIR=<dir holding client_portal.dat>).
 *
 * The hosted set is built in memory from the portal.dat by the set tool's own builder and served through a fake
 * fetch, as verify-frontdoor-preview-coverage.ts does. The local source is the real createLocalPortal over a fake
 * OPFS root whose client_portal.dat is the real file read lazily from disk (fs.openAsBlob: File.slice reads only
 * the requested bytes), with a fake lock manager. The look is a starter figure wearing one non-starter
 * ClothingTable (every model it puts on the figure absent from the set), built the way ACE builds a worn ObjDesc.
 *
 * The doll draws it complete (ready, dropped 0) with no read of a file it does not hold, reads only a few MB of
 * the 900 MB file, asks nothing beyond `chargen/v1/`, and the hosted store never takes a local-only file. The
 * control: the same look without the local source is partial.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync, openAsBlob } from 'node:fs';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { ClothingTable } from '../packages/dat-parser/src/file-types/ClothingTable.js';
import { objectPath, packPath, pointerPath, readPack, type ChargenPackIndex } from '../packages/renderer/src/dreamweave/chargenSet/format.js';
import { DAT_FILE_NAMES, DAT_PINS, OPFS_DATS_DIR, STATE_FILE_NAME } from '../packages/renderer/src/dreamweave/files/pins.js';
import { emptyState, serializeDatState } from '../packages/renderer/src/dreamweave/files/state.js';
import { ChargenSetFetcher, type FetchFn } from '../packages/renderer/src/dreamweave/frontdoor/preview/fetcher.js';
import { PreviewFigures, type CharacterLook } from '../packages/renderer/src/dreamweave/frontdoor/preview/figure.js';
import { PreviewController, type PreviewStatus } from '../packages/renderer/src/dreamweave/frontdoor/preview/controller.js';
import { createLocalPortal, LOCAL_PORTAL_CAP_BYTES, type LocalPortalDir, type LocalPortalFile } from '../packages/renderer/src/dreamweave/frontdoor/preview/localPortal.js';
import { AppearanceManager } from '../packages/renderer/src/models/AppearanceManager.js';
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

/**
 * A starter figure (base ObjDesc + first hair, base palette, skin) wearing one ClothingTable the set does not carry,
 * as ACE's worn ObjDesc has it: each CloObjectEffect replaces its part and adds its texture changes; the table's
 * first palette template's sub-palettes (shade 0 of each palette set) over its ranges, in wire bytes (/8).
 */
function gearedLook(real: DatDatabase, figures: PreviewFigures, index: ChargenPackIndex, heritage: number, gender: number) {
  const sex = figures.sex(heritage, gender)!;
  const hair = sex.hairStyleList[0]?.objDesc;
  const skin = figures.appearance.loadPaletteSet(sex.skinPalSet)!.getPaletteId(0);
  const inSet = (id: number) => !!index.files[String(id >>> 0)];
  const realPalettes = new AppearanceManager(real);
  for (const tid of real.listFileIds(0x10)) {
    let t: ClothingTable;
    try { t = new ClothingTable(new DatReader(real.getFileData(tid)!)); } catch { continue; }
    const base = t.clothingBaseEffects.get(sex.setupId);
    if (!base || base.cloObjectEffects.length < 3) continue;
    if (base.cloObjectEffects.some((e) => inSet(e.modelId) || !real.hasFile(e.modelId))) continue;
    const template = [...t.clothingSubPalEffects.values()][0];
    if (!template || template.cloSubPalettes.length === 0) continue;
    const subs = template.cloSubPalettes.flatMap((sp) => {
      const pal = realPalettes.loadPaletteSet(sp.paletteSet)?.getPaletteId(0) ?? 0;
      return pal ? sp.ranges.map((r) => ({ id: pal, offset: r.offset / 8, length: r.numColors / 8 })) : [];
    });
    if (!subs.some((s) => !inSet(s.id))) continue; // the gear's own colours must be outside the set too
    const worn = new Set(base.cloObjectEffects.map((e) => e.index));
    const look: CharacterLook = {
      setup: sex.setupId, motion: sex.motionTable, palette: sex.basePalette,
      sub_palettes: [{ id: skin, offset: 0x00, length: 0x18 }, ...subs],
      texture_changes: [
        ...[...sex.baseObjDesc.textureChanges, ...(hair?.textureChanges ?? [])].filter((x) => !worn.has(x.partIndex)).map((x) => ({ part: x.partIndex, old: x.oldTexture, new: x.newTexture })),
        ...base.cloObjectEffects.flatMap((e) => e.cloTextureEffects.map((x) => ({ part: e.index, old: x.oldTexture, new: x.newTexture }))),
      ],
      anim_parts: [
        ...[...sex.baseObjDesc.animPartChanges, ...(hair?.animPartChanges ?? [])].filter((a) => !worn.has(a.partIndex)).map((a) => ({ part: a.partIndex, model: a.partId })),
        ...base.cloObjectEffects.map((e) => ({ part: e.index, model: e.modelId })),
      ],
    };
    return { table: tid, look };
  }
  throw new Error('no non-starter ClothingTable for this setup');
}

describe.skipIf(!present)('front door preview: worn gear from the player\'s own portal.dat (real portal.dat)', () => {
  let real: DatDatabase;
  let built: BuiltSet;
  let tree: Tree;

  beforeAll(async () => {
    real = openDat(DAT_PATHS.portal);
    built = await buildChargenSet(real, DAT_PINS.portal!.sha256);
    tree = treeOf(built);
  }, 300_000);

  it('a non-starter ClothingTable draws complete from local byte ranges; hosted alone is partial', async () => {
    const p = built.packs[0];
    const index = readPack(p.raw).index;
    const owner = { heritage: p.heritage, gender: p.gender };
    const globalFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('no request outside chargen/v1/'); });

    // Control: hosted only.
    const hs = serve(tree);
    const hostedFetcher = new ChargenSetFetcher({ fetch: hs.fn, sleep: async () => undefined });
    const hostedFigures = new PreviewFigures(hostedFetcher);
    await hostedFetcher.pack(p.heritage, p.gender);
    const { table, look } = gearedLook(real, hostedFigures, index, p.heritage, p.gender);
    const hc = new PreviewController(hostedFigures, () => undefined, { setTimer: () => 0, clearTimer: () => undefined, intentAllowed: () => false });
    const hStatuses: PreviewStatus[] = [];
    hc.onStatus((s) => hStatuses.push(s));
    await hc.setLook(look, owner, { useLocal: true }); // no local source: useLocal changes nothing
    expect(hStatuses.at(-1)?.state).toBe('partial');
    hc.dispose();
    hostedFigures.dispose();

    // With the player's portal.dat.
    const opfs = await diskOpfs(DAT_PATHS.portal);
    const local = createLocalPortal({ root: opfs.root, locks: grantAll as never });
    const s = serve(tree);
    const fetcher = new ChargenSetFetcher({ fetch: s.fn, sleep: async () => undefined });
    const figures = new PreviewFigures(fetcher, { local });
    const prepared = await figures.prepareLook(look, owner, true);
    expect(prepared.dropped).toBe(0);
    const b = figures.buildLook(prepared.look, { local: (prepared.local?.length ?? 0) > 0 }); // as the controller builds it
    expect(b.group).not.toBeNull();
    expect(b.misses).toEqual([]);
    expect(b.unknownReads.map((id) => `0x${id.toString(16)}`)).toEqual([]);
    // Through the controller, as the select doll draws it.
    const c = new PreviewController(figures, () => undefined, { setTimer: () => 0, clearTimer: () => undefined, intentAllowed: () => false });
    const statuses: PreviewStatus[] = [];
    c.onStatus((x) => statuses.push(x));
    await c.setLook(look, owner, { useLocal: true });
    expect(statuses.at(-1)).toEqual({ state: 'ready' });
    expect(statuses.some((x) => x.state === 'unavailable')).toBe(false);

    const localIds = [...local.ids()];
    let held = 0;
    for (const id of localIds) held += local.peek(id)!.byteLength;
    const localOnly = localIds.filter((id) => !index.files[String(id)]);
    console.info(`local gear: ClothingTable 0x${table.toString(16)} on ${p.name}; local roots ${prepared.local?.length}, files held ${localIds.length} `
      + `(${localOnly.length} not in the set), ${held} bytes held; ${opfs.stats.reads} range reads, ${opfs.stats.bytes} bytes read of ${DAT_PINS.portal!.size}`);
    expect(prepared.local!.length).toBeGreaterThan(0);
    expect(opfs.stats.bytes).toBeLessThan(8 * 1024 * 1024); // measured 0.93 MB
    expect(held).toBeLessThan(LOCAL_PORTAL_CAP_BYTES);
    for (const id of localOnly) expect(fetcher.resident.has(id), `0x${id.toString(16)}`).toBe(false);
    for (const path of s.log) expect(path.startsWith('chargen/v1/'), path).toBe(true);
    expect(globalFetch).not.toHaveBeenCalled();
    c.dispose();
    figures.dispose();
  }, 300_000);
});
