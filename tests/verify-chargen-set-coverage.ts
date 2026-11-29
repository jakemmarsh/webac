/**
 * DreamWeave chargen preview set: coverage on the real portal.dat (LOCAL ONLY:
 * skips when the dats are absent, like the other dat-dependent tests; point
 * ACJS_DAT_DIR at a directory holding client_portal.dat).
 *
 * For every heritage + sex and every option value (each hair / eye / nose /
 * mouth / clothing choice, each hair / skin / clothing shade and colour), the
 * character model is built over a STRICT resident DAT fed only from the
 * generated set, the way the browser will: the pack (inflated, hashes
 * verified), plus the big files the pack's index names for the ids the build
 * is about to read (bigFilesNeeded), fetched from the object store. A read of
 * a file that exists in the DAT but is not resident is a miss, and a miss
 * fails the test. A mutation check drops one dep from one index and expects
 * the same check to fail.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { DatDatabase, type DatResidentSource } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { CharacterGenerator } from '../packages/dat-parser/src/file-types/CharacterGenerator.js';
import { DatClosure, type ClosureStore } from '../packages/renderer/src/dat/streaming/DatClosure.js';
import { fileKey, splitFileKey } from '../packages/renderer/src/dat/streaming/DatStore.js';
import { loadChargenDidMapper, resolveChargenAnimationDids } from '../packages/renderer/src/ui/ChargenViewAnimation.js';
import { LocalClosureStore } from '../tools/lib/area-packs.js';
import { chargenAppearanceIds, chargenBaseIds } from '../packages/renderer/src/models/ChargenPrefetch.js';
import { CHARGEN_ALLOWED_TYPES, bigFilesNeeded, openObject, openPack, packFor, type ChargenPack } from '../packages/renderer/src/dreamweave/chargenSet/format.js';
import { buildChargenSet, chargenClickVariants, chargenCoverageVariants, defaultAppearance, type BuiltSet } from '../tools/lib/chargen-set-build.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const present = existsSync(DAT_PATHS.portal);

interface Strict { db: DatDatabase; misses: Set<number>; resident: Map<number, Uint8Array> }

/** A DatDatabase whose resident files are exactly `resident`; a read of an existing, non-resident file is recorded in `misses`. */
function strictDat(real: DatDatabase, resident: Map<number, Uint8Array>): Strict {
  const misses = new Set<number>();
  const src: DatResidentSource = {
    kind: 'resident',
    header: { blockSize: real.blockSize, dataSet: real.dataSet, dataSubset: real.dataSubset, masterMapId: real.masterMapId },
    get: (id) => {
      const f = resident.get(id >>> 0);
      if (f) return f.slice().buffer as ArrayBuffer;
      if (real.hasFile(id)) misses.add(id >>> 0);
      return null;
    },
    has: (id) => real.hasFile(id),
    listIds: (t) => real.listFileIds(t),
    count: real.fileCount,
    sizeOf: () => -1,
  };
  return { db: new DatDatabase(src), misses, resident };
}

/**
 * A throwaway builder's textures stay registered in the process-wide TextureSamplerPrefs until its
 * TextureManager is cleared: left alone, a full walk retains ~0.65 MB per build (heap snapshot: all
 * textures under TextureSamplerPrefs.registry) and reached 16.7 GB. Call `tm.clear()` when a builder is dropped.
 */
async function makeBuilder(db: DatDatabase) {
  const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
  const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
  const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
  const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
  const { ClothingRenderer } = await import('../packages/renderer/src/models/ClothingRenderer.js');
  const { AppearanceManager } = await import('../packages/renderer/src/models/AppearanceManager.js');
  const { CharacterModelBuilder } = await import('../packages/renderer/src/models/CharacterModelBuilder.js');
  const tm = new TextureManager(db); const mf = new MaterialFactory(db, tm); const mr = new ModelRenderer(db, mf);
  const smr = new SetupModelRenderer(db, mr); const cr = new ClothingRenderer(db, smr, mr, mf); const am = new AppearanceManager(db);
  return { builder: new CharacterModelBuilder(db, smr, cr, am), tm };
}

describe.skipIf(!present)('chargen set covers every build of every option (real portal.dat)', () => {
  let real: DatDatabase;
  let built: BuiltSet;
  const objectCache = new Map<string, Uint8Array>();

  /** The client's fetch of one big file: inflate o/<hash> and verify it. */
  async function fetchBig(pack: ChargenPack, id: number): Promise<Uint8Array> {
    const e = pack.index.files[String(id)];
    let b = objectCache.get(e.hash);
    if (!b) {
      const stored = built.objects.get(e.hash);
      if (!stored) throw new Error(`object ${e.hash} (0x${id.toString(16)}) is not in the set`);
      b = await openObject(stored, e.hash, e.size, `object 0x${id.toString(16)}`);
      objectCache.set(e.hash, b);
    }
    return b;
  }

  /** Walk one heritage + sex; returns every (variant, missed id) and how many big files the clicks fetched. */
  async function walk(pairIdx: number, pack: ChargenPack, quick = false): Promise<{ misses: string[]; builds: number; bigFetched: number }> {
    const entry = built.packs[pairIdx];
    const resident = new Map(pack.files);
    const s = strictDat(real, resident);
    // A fresh builder every REBUILD builds: its texture / material / palette caches (decoded RGBA per
    // palette variant) grow with every variant and would otherwise hold gigabytes for one pair.
    const REBUILD = 100;
    let made = await makeBuilder(s.db);
    let builder = made.builder;
    const { sex } = builder.sexes().find((x) => x.heritage === entry.heritage && x.gender === entry.gender)!;
    let src = builder.prefetchSources;
    const misses: string[] = [];
    let bigFetched = 0, builds = 0;
    // First figure: the pack plus the big files the figure's roots name.
    const figureRoots = [...chargenAppearanceIds(sex, defaultAppearance(sex), src), ...chargenBaseIds(sex, src, entry.heritage)];
    const have = new Set<number>();
    for (const id of bigFilesNeeded(pack.index, figureRoots)) { resident.set(id, await fetchBig(pack, id)); have.add(id); }
    for (const [name, a] of [['default', defaultAppearance(sex)] as [string, unknown], ...(quick ? chargenClickVariants(sex) : chargenCoverageVariants(sex, src))]) {
      if (builds > 0 && builds % REBUILD === 0) { made.tm.clear(); made = await makeBuilder(s.db); builder = made.builder; src = builder.prefetchSources; }
      s.misses.clear();
      const roots = chargenAppearanceIds(sex, a as never, src);
      const added: number[] = [];
      for (const id of bigFilesNeeded(pack.index, roots, new Set([...have, ...resident.keys()]))) { resident.set(id, await fetchBig(pack, id)); added.push(id); bigFetched++; }
      const model = builder.buildCharacterModel(entry.heritage, entry.gender, a as never);
      model?.traverse((o) => { (o as { geometry?: { dispose(): void } }).geometry?.dispose?.(); }); // nothing retains the mesh
      builds++;
      for (const m of s.misses) misses.push(`${entry.name} ${name}: 0x${m.toString(16)}`);
      for (const id of added) resident.delete(id); // the next click starts from the first figure
    }
    made.tm.clear();
    return { misses, builds, bigFetched };
  }

  async function openPackOf(i: number): Promise<ChargenPack> {
    const p = built.packs[i];
    const e = packFor(built.pointer, p.heritage, p.gender)!;
    return openPack(p.stored, e);
  }

  beforeAll(async () => {
    real = openDat(DAT_PATHS.portal);
    built = await buildChargenSet(real, 'f'.repeat(64));
  }, 300_000);
  afterAll(() => objectCache.clear());

  it('builds every heritage + sex the CharGen offers', () => {
    expect(built.packs.length).toBeGreaterThanOrEqual(24);
    expect(built.report.totals.bigObjects).toBeGreaterThan(100);
  });

  it('never reads a file outside the pack + the deps its index names, for every option value of every heritage + sex', async () => {
    const failures: string[] = [];
    let builds = 0, big = 0;
    for (let i = 0; i < built.packs.length; i++) {
      const r = await walk(i, await openPackOf(i));
      failures.push(...r.misses);
      builds += r.builds; big += r.bigFetched;
    }
    console.info(`chargen set coverage: ${builds} builds over ${built.packs.length} packs, ${big} big-file fetches, ${failures.length} misses`);
    expect(failures).toEqual([]);
    // Positive control: the walk really exercised big-file fetches through the index.
    expect(builds).toBeGreaterThan(1000);
    expect(big).toBeGreaterThan(500);
  }, 900_000);

  it('type fence: every built index key is an allowed chargen file type', () => {
    for (const p of built.packs) {
      for (const k of Object.keys(p.index.files)) expect(CHARGEN_ALLOWED_TYPES.has(Number(k) >>> 24), `${p.name} 0x${Number(k).toString(16)}`).toBe(true);
    }
  });

  it('selector icons and the view animations are in every index and resolvable, from ids read off the CharGen itself', async () => {
    // Read independently of ChargenPrefetch: straight off the CharGen's own lists and the view's DidMapper.
    const cg = new CharacterGenerator(new DatReader(real.getFileData(0x0e000002)!));
    const mapper = loadChargenDidMapper(real);
    let checked = 0;
    for (let i = 0; i < built.packs.length; i++) {
      const p = built.packs[i];
      const sex = cg.heritageGroups.get(p.heritage)!.genders.get(p.gender)!;
      const ids = new Set<number>();
      for (const h of sex.hairStyleList) ids.add(h.iconImage);
      for (const e of sex.eyeStripList) { ids.add(e.iconImage); ids.add(e.iconImageBald); }
      for (const n of sex.noseStripList) ids.add(n.iconImage);
      for (const m of sex.mouthStripList) ids.add(m.iconImage);
      const d = resolveChargenAnimationDids(p.heritage, mapper);
      for (const a of [d.animation, d.rest, ...d.gestures]) ids.add(a);
      const pack = await openPackOf(i);
      expect(ids.size).toBeGreaterThanOrEqual(3);
      for (const raw of ids) {
        const id = raw >>> 0;
        if (!id || !real.hasFile(id)) continue;
        const e = pack.index.files[String(id)];
        expect(e, `${p.name}: 0x${id.toString(16)} missing from the index`).toBeDefined();
        const need = bigFilesNeeded(pack.index, [id]);
        for (const n of need) expect(pack.index.files[String(n)]?.big, `${p.name}: dep 0x${n.toString(16)} of 0x${id.toString(16)}`).toBe(true);
        if (e.big) expect(need, `${p.name}: 0x${id.toString(16)} must name itself`).toContain(id);
        else expect(pack.files.has(id), `${p.name}: 0x${id.toString(16)} not in the pack`).toBe(true);
        // Resolvable: after fetching what the index names, the file is resident.
        const have = new Map(pack.files);
        for (const n of need) have.set(n, await fetchBig(pack, n));
        expect(have.has(id), `${p.name}: 0x${id.toString(16)} unresolvable`).toBe(true);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(150);
  }, 300_000);

  it('every index entry (roots and non-roots) lists exactly the big files of its own closure', async () => {
    const memo = new Map<number, Set<number>>();
    const closureOf = async (id: number): Promise<Set<number>> => {
      let s = memo.get(id);
      if (!s) {
        const c = new DatClosure(new LocalClosureStore({ portal: real }) as unknown as ClosureStore);
        const { keys } = await c.ensure([fileKey('portal', id)]);
        s = new Set<number>([id]);
        for (const k of keys) { const { dat, id: x } = splitFileKey(k); if (dat === 'portal' && real.hasFile(x)) s.add(x >>> 0); }
        memo.set(id, s);
      }
      return s;
    };
    let entries = 0, withDeps = 0;
    for (const p of built.packs) {
      for (const [k, e] of Object.entries(p.index.files)) {
        const id = Number(k);
        const truth = [...await closureOf(id)].filter((x) => x !== id && p.index.files[String(x)]?.big).sort((a, b) => a - b);
        expect(e.deps ?? [], `${p.name} 0x${id.toString(16)}`).toEqual(truth);
        entries++; if (truth.length) withDeps++;
      }
    }
    // Surface 0x08000519 (a non-root whose texture is big) is the reviewer's example.
    const surf = built.packs.flatMap((p) => (p.index.files[String(0x08000519)] ? [p.index.files[String(0x08000519)]] : []));
    console.info(`deps check: ${entries} entries, ${withDeps} with deps; 0x08000519 in ${surf.length} packs, deps ${JSON.stringify(surf[0]?.deps)}`);
    expect(withDeps).toBeGreaterThan(500);
  }, 600_000);

  it('MUTATION: dropping one dep from one index makes the same check fail', async () => {
    // Pick, on the first pair, an in-pack root whose deps are exercised by a click: drop its first dep.
    const idx = 0;
    const clean = await walk(idx, await openPackOf(idx), true);
    expect(clean.misses).toEqual([]);
    const pack = await openPackOf(idx);
    const victims = Object.entries(pack.index.files).filter(([, e]) => !e.big && e.deps && e.deps.length > 0);
    expect(victims.length).toBeGreaterThan(0);
    let failed = false, tried = 0;
    for (const [id, e] of victims) {
      tried++;
      const dropped = e.deps![0];
      const mutated: ChargenPack = { ...pack, index: { ...pack.index, files: { ...pack.index.files, [id]: { ...e, deps: e.deps!.slice(1) } } } };
      // Another file may also name `dropped`; the mutation only has teeth where it was the sole path.
      const r = await walk(idx, mutated, true);
      if (r.misses.length > 0) { failed = true; console.info(`mutation: dropping dep 0x${dropped.toString(16)} from 0x${Number(id).toString(16)} (victim ${tried}/${victims.length}) -> ${r.misses.length} misses, e.g. ${r.misses[0]}`); expect(r.misses.some((m) => m.endsWith(`0x${dropped.toString(16)}`))).toBe(true); break; }
    }
    expect(failed).toBe(true);
  }, 900_000);
});
