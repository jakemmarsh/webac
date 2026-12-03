/**
 * BUG.patch-meter-art — the patch meter counts the pre-world art a cold boot downloads.
 *
 * Evidence (production, trace 2fde40b75afe58fb, build 14218e6444aa, end of retail, a first
 * visit on a ~330 KB/s link): boot_slow at 19 s said stage patch_download progress=100
 * doneKB=6538 totalKB=6538; boot_done came at 49 s with artMs 32638 over 193 art files and
 * netBytes 10,631,321. About 4 MB of art downloaded while the meter (and the telemetry) read
 * "100% of 6,538K complete...".
 *
 * Root cause: openStreamingDats counted only the art ROOTS the layouts name. In a published
 * set those are mostly skeleton files (Surfaces, SurfaceTextures, fonts), resident from the
 * skeleton pack at 0 bytes; the bytes are their textures and palettes (leaves), which the
 * closure walk fetched uncounted. And StreamedPatchFeed never re-sent its Begin, so even
 * counted growth only reached the telemetry.
 *
 * These drive the real openStreamingDats over a set shaped like the published one (built
 * from the EoL DATs: the real PREWORLD_LAYOUTS, their closure split into skeleton files and
 * leaves) with a fake fetch that delivers the art slowly, through the real StreamedPatchFeed
 * into the real PatchStatus meter and PreworldReporter. A warm boot must be unchanged.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { parseMasterProperty, setMasterPropertyTypes } from '../packages/dat-parser/src/file-types/LayoutDesc.js';
import { SKELETON_TYPES } from '../packages/dat-parser/src/streaming/DatSetFormat.js';
import { DatClosure, layoutArtIds, type ClosureStore } from '../packages/renderer/src/dat/streaming/DatClosure.js';
import { fileKey, splitFileKey } from '../packages/renderer/src/dat/streaming/DatStore.js';
import { MemoryObjectCache } from '../packages/renderer/src/dat/streaming/ObjectCache.js';
import { openStreamingDats, PREWORLD_LAYOUTS } from '../packages/renderer/src/dat/streaming/StreamingDats.js';
import { PreworldReporter } from '../packages/renderer/src/telemetry/PreworldReporter.js';
import { PatchStatus, StreamedPatchFeed, patchProgressText, type PatchEvent } from '../packages/renderer/src/ui/PatchScreen.js';
import { FakeBucket, buildManifest, buildPack } from './_harness/datSet.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const HAVE_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.local);
const BASE = 'https://dats.test';
const ITERATION = 0xffff0001;

function reporter(): PreworldReporter {
  return new PreworldReporter({
    endpoint: null, build: 'test', era: () => 'eor', server: () => null, screen: () => 'boot',
    now: () => 0, trace: 'feedc0de12345678', send: () => {},
  });
}

interface Seen { event: PatchEvent; level: number; label: string; expected: number; progress: number | null; doneKB: number | null; totalKB: number | null; artIn: boolean }

/** main()'s bootStreamedDats over one set: feed → meter (onPatchEvent → PatchStatus) + reporter. */
function bootSet(r: PreworldReporter, meter: PatchStatus, running: { bytes: number }, artIn: () => boolean = () => true, wholeBytes = 0) {
  const seen: Seen[] = [];
  const feed = new StreamedPatchFeed({
    wholeBytes,
    announce: (bytes) => (running.bytes += bytes),
    emit: (e) => {
      r.bootPatchEvent(e);
      meter.onEvent(e);
      seen.push({ event: e, level: meter.level, label: meter.label.text, expected: meter.expected, ...r.bootSnapshot(), artIn: artIn() });
    },
    grew: (bytes) => r.bootPatchGrew(bytes),
  });
  return { feed, seen, events: () => seen.map((s) => s.event) };
}

const sum = (events: PatchEvent[]) => events.reduce((s, e) => s + (e.kind === 'downloaded' ? e.bytes : 0), 0);

describe('StreamedPatchFeed: downloaded growth re-announces the Begin (no DATs)', () => {
  it('cache-served growth keeps the one Begin (telemetry top-up only); downloaded growth re-bases the meter', () => {
    const r = reporter();
    const meter = new PatchStatus();
    const running = { bytes: 0 };
    const s = bootSet(r, meter, running);
    s.feed.onProgress(400, 1000);
    s.feed.onProgress(1000, 1300); // roots from the cache: telemetry only
    expect(s.events().filter((e) => e.kind === 'begin')).toEqual([{ kind: 'begin', expected: 1000 }]);
    expect(r.bootSnapshot()).toMatchObject({ totalKB: Math.trunc(1300 / 1024) });
    // A download starts: the whole growth (the cached roots' too) joins the meter's total.
    s.feed.onProgress(1000, 4000, true);
    expect(s.events().slice(-2)).toEqual([{ kind: 'begin', expected: 4000 }, { kind: 'downloaded', bytes: 0 }]);
    expect(meter.label.text).toBe(patchProgressText(0.25, 4000));
    expect(meter.level).toBe(0.25);
    expect(r.bootSnapshot().progress).toBe(25); // the grew top-up was taken back: not counted twice
    s.feed.onProgress(2000, 5000, true);
    expect(s.events().slice(-2)).toEqual([{ kind: 'begin', expected: 5000 }, { kind: 'downloaded', bytes: 1000 }]);
    s.feed.onProgress(5000, 5000, true);
    expect(meter.level).toBe(1);
    expect(meter.label.text).toBe(patchProgressText(1, 5000));
    expect(r.bootSnapshot()).toMatchObject({ progress: 100, doneKB: Math.trunc(5000 / 1024), totalKB: Math.trunc(5000 / 1024) });
    for (const x of s.seen) expect(x.doneKB!).toBeLessThanOrEqual(x.totalKB!);
  });

  it('AC1999: the interface set\'s downloaded art joins the running total over the world set and the whole DATs', () => {
    const r = reporter();
    const meter = new PatchStatus();
    const running = { bytes: 0 };
    const ui = bootSet(r, meter, running, () => true, 500);
    const world = bootSet(r, meter, running);
    ui.feed.onProgress(400, 1000); // Begin 1500 (with the whole DATs)
    world.feed.onProgress(100, 200); // Begin 1700
    ui.feed.onProgress(1000, 1600, true); // art downloads: Begin 2300
    world.feed.onProgress(200, 200);
    world.feed.finish();
    ui.feed.onProgress(1600, 1600, true);
    ui.feed.finish();
    r.bootPatchEvent({ kind: 'downloaded', bytes: 500 });
    meter.onEvent({ kind: 'downloaded', bytes: 500 });
    const begins = [...ui.events(), ...world.events()].filter((e) => e.kind === 'begin').map((e) => (e as { expected: number }).expected).sort((a, b) => a - b);
    expect(begins).toEqual([1500, 1700, 2300]);
    expect(running.bytes).toBe(2300);
    expect(meter.expected).toBe(2300);
    expect(meter.received).toBe(2300);
    expect(r.bootSnapshot()).toMatchObject({ progress: 100, doneKB: Math.trunc(2300 / 1024), totalKB: Math.trunc(2300 / 1024) });
  });
});

describe.skipIf(!HAVE_DATS)('a cold boot\'s pre-world art on the patch meter (published-set shape, real EoL layouts)', () => {
  let bucket: FakeBucket;
  let pointer: unknown;
  let firstTotal = 0;
  let leafHashes: Set<string>;
  let leafBytes = 0;
  let rootLeafIds: number[];

  beforeAll(async () => {
    const portal: DatDatabase = openDat(DAT_PATHS.portal);
    const local: DatDatabase = openDat(DAT_PATHS.local);
    const read = (db: DatDatabase, id: number) => new Uint8Array(db.getFileData(id)!);
    setMasterPropertyTypes(parseMasterProperty(new DatReader(portal.getFileData(0x39000001)!)));
    // The closure the boot's walk reaches, walked over the whole DAT (everything resident).
    const roots = layoutArtIds(local, PREWORLD_LAYOUTS).filter((id) => portal.hasFile(id));
    const whole = {
      onEvict: () => () => {}, isResident: () => true, ensure: async () => {},
      peek: (dat: string, id: number) => { const b = dat === 'portal' ? portal.getFileData(id) : null; return b ? new Uint8Array(b) : null; },
      exists: (dat: string, id: number) => dat === 'portal' && portal.hasFile(id),
      bundleIds: () => [], isBundleResident: () => true, ensureBundle: async () => {},
    } as unknown as ClosureStore;
    const { keys } = await new DatClosure(whole).ensure(roots.map((id) => fileKey('portal', id)));
    const ids = [...keys].map((k) => splitFileKey(k).id);
    // What the publish tool does: skeleton types go in the skeleton pack, the rest are leaves.
    const skeletonIds = ids.filter((id) => SKELETON_TYPES.has(id >>> 24) && id !== 0x39000001 && id !== 0x13000000);
    const leafIds = ids.filter((id) => !SKELETON_TYPES.has(id >>> 24));
    rootLeafIds = roots.filter((id) => !SKELETON_TYPES.has(id >>> 24));
    bucket = new FakeBucket();
    const pack = (files: Array<{ id: number; data: Uint8Array }>) => ({ ...bucket.put(buildPack(files)), files: files.length });
    const packs = {
      boot: pack([{ id: 0x39000001, data: read(portal, 0x39000001) }]),
      local: pack(local.listFileIds(0x21).filter((id) => id !== ITERATION).map((id) => ({ id, data: read(local, id) }))),
      skeleton: pack([{ id: 0x13000000, data: read(portal, 0x13000000) }, ...skeletonIds.map((id) => ({ id, data: read(portal, id) }))]),
      world: pack([]),
      terrain: pack([]),
    };
    const leaves = leafIds.map((id) => ({ id, ...bucket.put(read(portal, id)) }));
    leafHashes = new Set(leaves.map((l) => l.hash));
    leafBytes = [...new Map(leaves.map((l) => [l.hash, l.gzSize])).values()].reduce((a, b) => a + b, 0);
    const role = { boot: 1, world: 2, skeleton: 3, terrain: 4, local: 5 } as const;
    const manifest = bucket.put(buildManifest({
      leaves: { portal: leaves },
      packs: (Object.keys(packs) as Array<keyof typeof packs>).map((r) => ({ role: role[r], ...packs[r] })),
    }));
    pointer = {
      format: 1, set: 'test-eol', iterations: { portal: 2072, cell: 982, local: 994, highres: 497 },
      manifest: { key: `v1/o/${manifest.hash}`, hash: manifest.hash, size: manifest.size, gzSize: manifest.gzSize },
      packs: Object.fromEntries(Object.entries(packs).map(([r, p]) => [r, { key: `v1/o/${p.hash}`, size: p.size, gzSize: p.gzSize, files: p.files }])),
    };
    firstTotal = manifest.gzSize + packs.boot.gzSize + packs.local.gzSize + packs.skeleton.gzSize;
  });

  const open = (cache: MemoryObjectCache, onProgress: (d: number, t: number, n?: boolean) => void, fetchObject: (url: string) => Promise<Uint8Array>) => openStreamingDats({
    pointerUrl: `${BASE}/v1/sets/test-eol.json`,
    fetchPointer: async () => JSON.parse(JSON.stringify(pointer)),
    fetchObject,
    cache,
    onProgress,
  });

  it('the set has the published shape: most art bytes are leaves under skeleton roots', () => {
    expect(leafHashes.size).toBeGreaterThan(20);
    expect(leafBytes).toBeGreaterThan(100_000);
    // Roots the layouts name directly as leaves are few; the walk finds the rest.
    expect(rootLeafIds.length).toBeLessThan(leafHashes.size);
  });

  it('cold: the meter stays under 100% until the last art file is in, and ends on every byte downloaded', async () => {
    const delivered = new Set<string>();
    const artIn = () => [...leafHashes].every((h) => delivered.has(h));
    // A slow link for the art: each leaf takes a few ms, one at a time.
    let chain = Promise.resolve();
    const slowFetch = async (url: string): Promise<Uint8Array> => {
      const hash = url.slice(url.lastIndexOf('/') + 1);
      const bytes = await bucket.fetch(url);
      if (!leafHashes.has(hash)) return bytes;
      const turn = chain.then(() => new Promise<void>((res) => setTimeout(res, 2)));
      chain = turn;
      await turn;
      delivered.add(hash);
      return bytes;
    };
    const r = reporter();
    const meter = new PatchStatus();
    const s = bootSet(r, meter, { bytes: 0 }, artIn);
    const cold = await open(new MemoryObjectCache(), (d, t, n) => s.feed.onProgress(d, t, n), slowFetch);
    s.feed.finish();
    const netBytes = cold.store.stats.netBytes;
    expect(cold.store.stats.netObjects).toBeGreaterThan(leafHashes.size);
    // Before the fix: one Begin at the packs' total, "100% of <packs>K" for the whole art download.
    const before = s.seen.filter((x) => !x.artIn);
    expect(before.length).toBeGreaterThan(5);
    for (const x of before) {
      expect(x.level).toBeLessThan(1);
      expect(x.label).not.toBe(patchProgressText(1, x.expected));
      expect(x.progress!).toBeLessThan(100);
    }
    // The meter re-announced its total as the art went out, and never shrank it.
    const begins = s.events().filter((e): e is Extract<PatchEvent, { kind: 'begin' }> => e.kind === 'begin').map((e) => e.expected);
    expect(begins[0]).toBe(firstTotal); // DatStore.open's total: manifest + packs
    expect(begins.length).toBeGreaterThan(1);
    for (let i = 1; i < begins.length; i++) expect(begins[i]).toBeGreaterThan(begins[i - 1]);
    // The end: one download, the meter and the telemetry on the same bytes (every byte fetched).
    expect(meter.expected).toBe(netBytes);
    expect(meter.expected - firstTotal).toBe(leafBytes);
    expect(meter.received).toBe(netBytes);
    expect(meter.label.text).toBe(patchProgressText(1, netBytes));
    expect(r.bootSnapshot()).toMatchObject({ progress: 100, doneKB: Math.trunc(netBytes / 1024), totalKB: Math.trunc(netBytes / 1024) });
    for (const x of s.seen) expect(x.doneKB!).toBeLessThanOrEqual(x.totalKB!);
  });

  it('OBS.cold-art-network: a cold boot\'s report names the art downloads apart from the packs (Resource Timing by URL); warm has none', async () => {
    const entries: Array<{ name: string; startTime: number; requestStart: number; responseStart: number; responseEnd: number; connectStart: number; connectEnd: number; nextHopProtocol: string }> = [];
    const fetchObject = async (url: string): Promise<Uint8Array> => {
      const startTime = performance.now();
      const bytes = await bucket.fetch(url);
      // No Timing-Allow-Origin (what dats.playwebac.com sends today): the cross-origin zeros.
      entries.push({ name: url, startTime, requestStart: 0, responseStart: 0, responseEnd: performance.now() + 1, connectStart: 0, connectEnd: 0, nextHopProtocol: '' });
      return bytes;
    };
    const cache = new MemoryObjectCache();
    const opts = (f: (url: string) => Promise<Uint8Array>) => ({
      pointerUrl: `${BASE}/v1/sets/test-eol.json`, fetchPointer: async () => JSON.parse(JSON.stringify(pointer)), fetchObject: f, cache,
      resourceTiming: () => ({ take: () => [...entries], stop: () => {} }),
    });
    const cold = await openStreamingDats(opts(fetchObject));
    const net = cold.bootReport.net!;
    expect(net.packs).toMatchObject({ objs: 4, n: 4 });
    // Every leaf the walk downloaded, and only those (the world packs started after the step).
    const artUrls = new Set([...leafHashes].map((h) => cold.store.objectUrl(h)));
    const artEntries = entries.filter((e) => artUrls.has(e.name));
    expect(net.art!.objs).toBe(leafHashes.size);
    expect(net.art!.n).toBe(artEntries.length);
    expect(net.art).toMatchObject({ unk: leafHashes.size, h1: 0, h2: 0, timed: 0, ttfbMed: 0, ttfbMax: 0, wireOverlap: 0, reused: 0 });
    expect(net.art!.overlap).toBeGreaterThan(1); // fired together, not one by one
    expect(net.art!.totMax).toBeGreaterThan(0);
    await cold.worldPacks;
    await new Promise((res) => setTimeout(res, 0));
    const warm = await openStreamingDats(opts(async () => { throw new Error('network used on a warm profile'); }));
    expect(warm.bootReport).not.toHaveProperty('net');
  });

  it('warm: one Begin at the packs\' total, the same Downloaded bytes and telemetry as before the fix', async () => {
    const cache = new MemoryObjectCache();
    const cold = await open(cache, () => {}, bucket.fetch);
    await cold.worldPacks;
    await new Promise((res) => setTimeout(res, 0)); // cache writes are fire-and-forget
    const r = reporter();
    const meter = new PatchStatus();
    const s = bootSet(r, meter, { bytes: 0 });
    const warm = await open(cache, (d, t, n) => s.feed.onProgress(d, t, n), async () => { throw new Error('network used on a warm profile'); });
    s.feed.finish();
    expect(warm.store.stats.netObjects).toBe(0);
    // The leaf roots the layouts name (from the cache) count as they always did; nothing else.
    const rootArt = rootLeafIds.reduce((t, id) => t + (cold.store.manifest.leaves.portal.get(id)?.gzSize ?? 0), 0);
    expect(rootArt).toBeGreaterThan(0);
    expect(s.events().filter((e) => e.kind === 'begin')).toEqual([{ kind: 'begin', expected: firstTotal }]);
    expect(sum(s.events())).toBe(firstTotal + rootArt);
    expect(meter.expected).toBe(firstTotal);
    expect(meter.level).toBe(1);
    expect(meter.label.text).toBe(patchProgressText(1, firstTotal));
    expect(r.bootSnapshot()).toMatchObject({
      progress: 100, doneKB: Math.trunc((firstTotal + rootArt) / 1024), totalKB: Math.trunc((firstTotal + rootArt) / 1024),
    });
    for (const x of s.seen) expect(x.doneKB!).toBeLessThanOrEqual(x.totalKB!);
  });
});
