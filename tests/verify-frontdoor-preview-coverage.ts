/**
 * DreamWeave front door preview: the kit's figure path over the REAL set
 * (LOCAL ONLY: skips without the dats; ACJS_DAT_DIR=<dir holding
 * client_portal.dat>).
 *
 * The set is built in memory from the portal.dat by the set tool's own
 * builder and served through a fake fetch as the HTTP tree it writes. For
 * every heritage + sex and every option value (each click variant and the
 * tool's colour / shade coverage variants) the kit's PreviewFigures fetches
 * through ChargenSetFetcher and builds; its DatDatabase holds ONLY what the
 * fetcher made resident. A read of a file that exists in the DAT but is not
 * resident fails the test (indexed or not), and so does a miss in the view's
 * idle / rest animation. A mutation case drops one dep from one index (the
 * pack re-written, re-hashed and re-pointed, so it travels the wire) and
 * expects the same walk to fail.
 *
 * With ACJS_CHARGEN_SET_DIR (a generated tree, e.g. the hosted one), its
 * pointer.json is also compared with the fresh build's.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import {
  hashBytes, objectPath, packPath, pointerPath, readPack, writePack, writePointer, type ChargenPackIndex,
} from '../packages/renderer/src/dreamweave/chargenSet/format.js';
import { DAT_PINS } from '../packages/renderer/src/dreamweave/files/pins.js';
import { ChargenSetFetcher, type FetchFn } from '../packages/renderer/src/dreamweave/frontdoor/preview/fetcher.js';
import { PreviewFigures, type CharacterLook } from '../packages/renderer/src/dreamweave/frontdoor/preview/figure.js';
import { PreviewController, type PreviewStatus } from '../packages/renderer/src/dreamweave/frontdoor/preview/controller.js';
import { ChargenViewAnimator } from '../packages/renderer/src/ui/ChargenViewAnimation.js';
import { createPreviewEffects } from '../packages/renderer/src/dreamweave/frontdoor/preview/effects.js';
import * as THREE from 'three';
import { textureSamplerPrefs } from '../packages/renderer/src/models/TextureSamplerPrefs.js';
import { buildChargenSet, chargenClickVariants, defaultAppearance, chargenCoverageVariants, gzipStable, type BuiltSet } from '../tools/lib/chargen-set-build.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const present = existsSync(DAT_PATHS.portal);

/** ACE Docs/WebClient/character-summaries-v1.md, Golden sample (byte for byte). */
const GOLDEN_SUMMARIES = `{"v":1,"enabled":true,"characters":[{"guid":1342177281,"name":"Aerin Vale","level":126,"heritage":1,"gender":1,"template":"Swordsman","town":"Holtburg","indoors":false,"last_played_unix":1794996400,"offline_bonus":{"enabled":true,"multiplier":1,"seconds":4600},"look":{"setup":33554433,"motion":150994945,"palette":67108990,"sub_palettes":[{"id":67113524,"offset":0,"length":24},{"id":67131000,"offset":24,"length":8}],"texture_changes":[{"part":0,"old":83886371,"new":83887190}],"anim_parts":[{"part":16,"model":16779964}]}},{"guid":1342177282,"name":"Tal'mor","level":12,"heritage":2,"gender":2,"template":null,"town":null,"indoors":true,"last_played_unix":null,"offline_bonus":{"enabled":true,"multiplier":1,"seconds":0},"look":null}]}`;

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

interface WalkResult { failures: string[]; builds: number; firstRequests: number; firstBytes: number; clickObjects: number[] }

/** One heritage + sex through the kit's own path, from a cold fetcher. */
async function walk(real: DatDatabase, tree: Tree, heritage: number, gender: number, name: string): Promise<WalkResult> {
  const s = serve(tree);
  const fetcher = new ChargenSetFetcher({ fetch: s.fn, sleep: async () => undefined });
  const figures = new PreviewFigures(fetcher);
  const failures: string[] = [];
  const check = (label: string, b: { misses: { id: number }[]; unknownReads: number[] }) => {
    for (const m of b.misses) failures.push(`${name} ${label}: 0x${m.id.toString(16)} (indexed, not fetched)`);
    for (const id of b.unknownReads) if (real.hasFile(id)) failures.push(`${name} ${label}: 0x${id.toString(16)} (not in the set)`);
  };
  // First figure: exactly what setAppearance does.
  await fetcher.pack(heritage, gender);
  const sex = figures.sex(heritage, gender)!;
  const variants = chargenCoverageVariants(sex, figures.sources);
  const clicks = new Set(chargenClickVariants(sex).map(([n]) => n));
  const def = defaultAppearance(sex);
  await figures.prepareAppearance(heritage, gender, def as never);
  const firstRequests = s.log.length;
  const firstBytes = fetcher.stats.bytes;
  check('first figure', figures.buildAppearance(heritage, gender, def as never));
  // The view's animation on the first figure.
  fetcher.resident.takeMisses();
  const anim = new ChargenViewAnimator(figures.db);
  const g = figures.buildAppearance(heritage, gender, def as never).group!;
  anim.bind(g, heritage);
  if (!anim.start()) failures.push(`${name}: idle animation did not start`);
  if (!anim.stop()) failures.push(`${name}: rest animation did not start`);
  check('animation', { misses: fetcher.resident.takeMisses().filter((m) => m.known), unknownReads: [] });
  // The figure's Setup DefaultScript (effects.ts): the script, its emitters and their sprite textures (the
  // Umbraen smoke body). A sprite whose texture is not resident draws as a solid square, so a miss fails.
  const scene = new THREE.Scene();
  scene.add(g);
  const fx = createPreviewEffects(scene, { db: figures.db, textures: figures.textures, setupDefaultScript: (id) => figures.setups.loadSetupModel(id)?.defaultScript });
  fetcher.resident.takeMisses();
  fx.attach(g, sex.setupId);
  fx.update(1 / 30);
  check('default script', { misses: fetcher.resident.takeMisses().filter((m) => m.known), unknownReads: [] });
  fx.dispose();

  let builds = 1;
  const clickObjects: number[] = [];
  for (const [label, a] of variants) {
    const fetched = await figures.prepareAppearance(heritage, gender, a as never);
    if (clicks.has(label)) clickObjects.push(fetched.length);
    check(label, figures.buildAppearance(heritage, gender, a as never));
    builds++;
    fetcher.resident.forgetForTest(fetched); // the next click starts from the first figure again
  }
  figures.dispose();
  return { failures, builds, firstRequests, firstBytes, clickObjects };
}

describe.skipIf(!present)('front door preview: the kit never misses over the real set (real portal.dat)', () => {
  let real: DatDatabase;
  let built: BuiltSet;
  let tree: Tree;

  beforeAll(async () => {
    real = openDat(DAT_PATHS.portal);
    built = await buildChargenSet(real, DAT_PINS.portal!.sha256);
    tree = treeOf(built);
  }, 300_000);
  afterAll(() => { tree?.clear(); });

  it('matches the generated tree on disk, when one is given', () => {
    const dir = process.env.ACJS_CHARGEN_SET_DIR;
    if (!dir) return;
    const onDisk = readFileSync(join(dir, pointerPath()));
    expect(new TextDecoder().decode(onDisk)).toBe(new TextDecoder().decode(built.pointerBytes));
  });

  it('every heritage + sex, every option value: no miss; first figure = pointer + pack + its big files; a click ~1 request', async () => {
    const failures: string[] = [];
    let builds = 0;
    const firsts: Array<{ pair: string; requests: number; bytes: number }> = [];
    const clickObjs: number[] = [];
    for (const p of built.packs) {
      const r = await walk(real, tree, p.heritage, p.gender, p.name);
      failures.push(...r.failures);
      builds += r.builds;
      firsts.push({ pair: p.name, requests: r.firstRequests, bytes: r.firstBytes });
      clickObjs.push(...r.clickObjects);
      // The kit's first figure costs what the tool's report says: 1 pack + its figure's big files (+ the pointer).
      const rep = built.report.pairs.find((x) => x.pair === p.name)!;
      expect(r.firstRequests, p.name).toBe(1 + rep.firstFigureRequests);
    }
    const sorted = [...clickObjs].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    console.info(`front door preview coverage: ${builds} builds over ${built.packs.length} packs, ${failures.length} misses; `
      + `first figure requests ${Math.min(...firsts.map((f) => f.requests))}..${Math.max(...firsts.map((f) => f.requests))}, `
      + `bytes ${Math.min(...firsts.map((f) => f.bytes))}..${Math.max(...firsts.map((f) => f.bytes))}; `
      + `click requests median ${median} p90 ${sorted[Math.floor(sorted.length * 0.9)]} max ${sorted.at(-1)} over ${sorted.length} clicks`);
    // ACJS_PREVIEW_REPORT=<file>: the walk's numbers as JSON (request / byte counts for the write-up).
    if (process.env.ACJS_PREVIEW_REPORT) writeFileSync(process.env.ACJS_PREVIEW_REPORT, JSON.stringify({ builds, misses: failures.length, firsts, clicks: { n: sorted.length, median, p90: sorted[Math.floor(sorted.length * 0.9)], max: sorted.at(-1) } }, null, 1));
    expect(failures.slice(0, 20)).toEqual([]);
    expect(builds).toBeGreaterThan(1000);
    expect(median).toBeLessThanOrEqual(1);
  }, 1_800_000);

  it('setLook: a starter look draws complete; a worn part the set lacks falls back to the base part (partial)', async () => {
    const p = built.packs[0];
    const s = serve(tree);
    const fetcher = new ChargenSetFetcher({ fetch: s.fn, sleep: async () => undefined });
    const figures = new PreviewFigures(fetcher);
    const shown: string[] = [];
    const statuses: PreviewStatus[] = [];
    const setups: Array<number | undefined> = [];
    const c = new PreviewController(figures, (f) => { shown.push(f.kind); setups.push(f.setupId); }, { setTimer: () => 0, clearTimer: () => undefined, intentAllowed: () => false });
    c.onStatus((x) => statuses.push(x));
    await fetcher.pack(p.heritage, p.gender);
    const sex = figures.sex(p.heritage, p.gender)!;
    // A server-shaped look of the starter figure: base ObjDesc + hair, base palette, skin over wire bytes 0x00/0x18.
    const hair = sex.hairStyleList[0]?.objDesc;
    const skin = figures.appearance.loadPaletteSet(sex.skinPalSet)!.getPaletteId(0);
    const owner = { heritage: p.heritage, gender: p.gender };
    const look: CharacterLook = {
      setup: sex.setupId, motion: sex.motionTable, palette: sex.basePalette,
      sub_palettes: [{ id: skin, offset: 0x00, length: 0x18 }],
      texture_changes: [...sex.baseObjDesc.textureChanges, ...(hair?.textureChanges ?? [])].map((t) => ({ part: t.partIndex, old: t.oldTexture, new: t.newTexture })),
      anim_parts: [...sex.baseObjDesc.animPartChanges, ...(hair?.animPartChanges ?? [])].map((a) => ({ part: a.partIndex, model: a.partId })),
    };
    await c.setLook(look, owner);
    expect(statuses.at(-1)).toEqual({ state: 'ready' });
    // Worn gear outside the set: a real GfxObj the pack's index does not name.
    const index = readPack(p.raw).index;
    const foreign = real.listFileIds(0x01).find((id) => !index.files[String(id)])!;
    expect(real.hasFile(foreign)).toBe(true);
    const before = fetcher.stats.requests;
    await c.setLook({ ...look, anim_parts: [...look.anim_parts, { part: 9, model: foreign }] }, owner);
    expect(statuses.at(-1)).toEqual({ state: 'partial', dropped: 1 });
    expect(fetcher.stats.requests).toBe(before); // nothing asked for the missing piece
    // A setup the set does not carry: the heritage + sex's own base setup stands in, counted as dropped.
    const foreignSetup = real.listFileIds(0x02).find((id) => !index.files[String(id)])!;
    expect(real.hasFile(foreignSetup)).toBe(true);
    await c.setLook({ ...look, setup: foreignSetup }, owner);
    expect(statuses.at(-1)).toEqual({ state: 'partial', dropped: 1 });
    expect(c.shown?.group.children.length).toBeGreaterThan(0);
    // The contract's golden sample, as received: its pieces the set lacks are exactly the ones dropped.
    const golden = JSON.parse(GOLDEN_SUMMARIES).characters[0] as { heritage: number; gender: number; look: CharacterLook };
    const gIndex = readPack(built.packs.find((k) => k.heritage === golden.heritage && k.gender === golden.gender)!.raw).index;
    const inSet = (id: number) => !!gIndex.files[String(id)];
    const gl = golden.look;
    const expectDropped = gl.anim_parts.filter((a) => !inSet(a.model)).length + gl.texture_changes.filter((t) => !inSet(t.new)).length
      + (inSet(gl.palette) ? gl.sub_palettes.filter((x) => !inSet(x.id)).length : gl.sub_palettes.length + 1);
    await c.setLook(gl, { heritage: golden.heritage, gender: golden.gender });
    expect(statuses.at(-1)).toEqual(expectDropped ? { state: 'partial', dropped: expectDropped } : { state: 'ready' });
    console.info(`golden look over the real set: ${JSON.stringify(statuses.at(-1))}`);
    // A null look draws the default figure.
    await c.setLook(null, owner);
    expect(statuses.at(-1)).toEqual({ state: 'ready' });
    expect(shown).toEqual(['look', 'look', 'look', 'look', 'look']);
    // Each shown figure names the setup it was built on (its DefaultScript plays: preview/effects.ts); a foreign
    // setup gives way to the heritage + sex's own.
    expect(setups.slice(0, 3)).toEqual([sex.setupId, sex.setupId, sex.setupId]);
    expect(setups.at(-1)).toBe(sex.setupId);
    c.dispose();
    figures.dispose();
  }, 300_000);

  it('N rebuilds do not grow the global texture sampler registry (or the kit\'s own texture set)', async () => {
    const p = built.packs[0];
    const fetcher = new ChargenSetFetcher({ fetch: serve(tree).fn, sleep: async () => undefined });
    const figures = new PreviewFigures(fetcher);
    const c = new PreviewController(figures, () => undefined, { setTimer: () => 0, clearTimer: () => undefined, intentAllowed: () => false });
    await fetcher.pack(p.heritage, p.gender);
    const sex = figures.sex(p.heritage, p.gender)!;
    const base = defaultAppearance(sex);
    const looks = [base, { ...base, shirtStyle: 1, shirtHue: 0.4 }, { ...base, hairStyle: 1, pantsStyle: 1 }, { ...base, shirtColor: 1, footwearHue: 0.7 }];
    const start = textureSamplerPrefs.registeredCount;
    const after: number[] = [];
    const owned: number[] = [];
    for (let i = 0; i < 24; i++) {
      await c.setAppearance(p.heritage, p.gender, looks[i % looks.length] as never);
      after.push(textureSamplerPrefs.registeredCount - start);
      owned.push(figures.textures.ownedCount);
    }
    console.info(`registry growth per figure: ${after.join(',')}; kit-owned textures: ${owned.join(',')}`);
    // Each look's count is the same every time it comes round: nothing accumulates across rebuilds.
    for (let i = looks.length; i < after.length; i++) expect(after[i], `rebuild ${i}`).toBe(after[i - looks.length]);
    expect(Math.max(...after)).toBeLessThan(200);
    expect(after[0]).toBeGreaterThan(0); // positive control: a figure does register textures
    c.dispose();
    figures.dispose();
    expect(textureSamplerPrefs.registeredCount).toBe(start); // dispose() takes the rest out
  }, 300_000);

  it('MUTATION: dropping one dep from one index (re-packed, re-pointed) makes the same walk fail', async () => {
    const i = 0;
    const p = built.packs[i];
    const clean = await walk(real, tree, p.heritage, p.gender, p.name);
    expect(clean.failures).toEqual([]);
    const pack = readPack(p.raw);
    const victims = Object.entries(pack.index.files).filter(([, e]) => !e.big && e.deps && e.deps.length > 0);
    expect(victims.length).toBeGreaterThan(0);
    for (const [id, e] of victims) {
      const index: ChargenPackIndex = { ...pack.index, files: { ...pack.index.files, [id]: { ...e, deps: e.deps!.slice(1) } } };
      const raw = writePack(index, [...pack.files].map(([fid, data]) => ({ id: fid, data })));
      const hash = hashBytes(raw);
      const stored = gzipStable(raw);
      const packs = built.pointer.packs.map((k) => (k.heritage === p.heritage && k.gender === p.gender ? { ...k, hash, size: raw.byteLength, stored: stored.byteLength } : k));
      const mutated: Tree = new Map(tree);
      mutated.set(pointerPath(), writePointer({ portal: built.pointer.portal, chargen: built.pointer.chargen, packs }).bytes);
      mutated.set(packPath(hash), stored);
      const r = await walk(real, mutated, p.heritage, p.gender, p.name);
      // Another file may also name the dep; the mutation only has teeth where it was the sole path.
      if (r.failures.length) {
        console.info(`mutation: dropping dep 0x${e.deps![0].toString(16)} from 0x${Number(id).toString(16)} -> ${r.failures.length} misses, e.g. ${r.failures[0]}`);
        expect(r.failures.some((f) => f.includes(`0x${e.deps![0].toString(16)} `))).toBe(true);
        return;
      }
    }
    throw new Error('no single-dep mutation produced a miss');
  }, 1_800_000);
});

