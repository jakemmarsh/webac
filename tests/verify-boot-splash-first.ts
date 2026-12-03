/**
 * BOOT.black-before-splash (2026-12-02) — a cold first visit on a slow link showed a black page
 * for ~25 s before the gmDataPatchUI splash. Production, build 14218e6444aa, end of retail, a fresh
 * headless profile at 330 KB/s + 40 ms: black from 0 to 25 s, the splash at ~27 s, and
 * "boot packs resident in ~20.7 s (net 6,695,622 B / 4 objects)". The splash drew only once the
 * boot pack had landed, and the boot pack shared the link with the manifest and the skeleton pack,
 * so it landed with the last of the 6.7 MB char-select set. Retail drew the splash from its local
 * DATs on its first frame (gmDataPatchUI's ctor @ 004ee2b0 runs before any patch byte moves).
 *
 * The fix (StreamingDats.splashLead, DatStore.open's `lead`): a boot that draws the splash fetches
 * the splash's files first: the set's pointer-only `splash` pack (0.9 MB) when it has one, else
 * the boot + local packs (3.3 MB); the manifest and the skeleton wait for them on the network only.
 *
 * These tests drive the real openStreamingDats / DatStore over a modelled link: a fixed byte rate
 * shared evenly by every transfer in flight (one HTTP/2 connection), a virtual clock, real gzip
 * objects at a tenth of the live set's sizes (and a tenth of 330 KB/s, so every time is the live
 * one). They assert when the splash's files are resident, i.e. when the first visible feedback
 * (the splash, its meters and "N% of NK complete...") can draw.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { gunzipSync } from 'node:zlib';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { openStreamingDats, splashLead } from '../packages/renderer/src/dat/streaming/StreamingDats.js';
import { DatStore, type ObjectFetcher } from '../packages/renderer/src/dat/streaming/DatStore.js';
import { MemoryObjectCache } from '../packages/renderer/src/dat/streaming/ObjectCache.js';
import type { BootWatchEnv } from '../packages/renderer/src/dat/streaming/BootWatch.js';
import { parseSetManifest, parseSetPointer, type PackRole } from '../packages/dat-parser/src/streaming/DatSetFormat.js';
import { PATCH_SPLASH_DAT_FILES, PATCH_TITLE_IMAGE, splashPackFileIds } from '../packages/renderer/src/ui/PatchScreen.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { FakeBucket, buildManifest, buildPack, hash8, type Obj } from './_harness/datSet.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

/** The live end-of-retail set's gzip sizes (pointer of 2026-12-02; splash = tools/publish-dats-r2.ts --splash-only). */
const LIVE = { manifest: 740_084, boot: 3_121_823, local: 139_311, skeleton: 2_694_404, splash: 917_081 } as const;
/** Scale: a tenth of the bytes over a tenth of the rate keeps every time as it is live. */
const SCALE = 10;
const RATE_BYTES_PER_S = 330_000 / SCALE;
const TICK_MS = 50;

/** `n` incompressible bytes, so a pack's gzip is as big as its payload (as the textures' nearly are). */
function noise(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n);
  let x = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < n; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; out[i] = x & 0xff; }
  return out;
}

/** A set shaped like the live one: manifest (padded with leaf entries), boot, local, skeleton, and optionally a splash pack. */
function makeSet(withSplash: boolean) {
  const bucket = new FakeBucket();
  const pack = (id: number, bytes: number, seed: number) => ({ ...bucket.put(buildPack([{ id, data: noise(Math.round(bytes / SCALE), seed) }])), files: 1 });
  const packs: Partial<Record<PackRole, Obj & { files: number }>> = {
    boot: pack(PATCH_TITLE_IMAGE, LIVE.boot, 1),
    local: pack(0x23000001, LIVE.local, 2),
    skeleton: pack(0x40000001, LIVE.skeleton, 3),
  };
  if (withSplash) packs.splash = pack(PATCH_TITLE_IMAGE, LIVE.splash, 4);
  // The manifest's leaf table: random hashes, so it gzips about as the live one does.
  const leafCount = Math.round(LIVE.manifest / SCALE / 20);
  const leaves = Array.from({ length: leafCount }, (_, i) => {
    const h = hash8(noise(16, 100 + i));
    return { id: 0x06100000 + i, hash: h, size: 1000, gzSize: 900 };
  });
  const code = { boot: 1, skeleton: 3, local: 5 } as const;
  const manifest = bucket.put(buildManifest({
    leaves: { portal: leaves },
    packs: (['boot', 'local', 'skeleton'] as const).map((r) => ({ role: code[r], ...packs[r]! })),
  }));
  const pointer = {
    format: 1, set: 'eol-test', iterations: { portal: 2072, cell: 982, highres: 497, local: 994 },
    manifest: { key: `v1/o/${manifest.hash}`, size: manifest.size, gzSize: manifest.gzSize },
    packs: Object.fromEntries(Object.entries(packs).map(([r, p]) => [r, { key: `v1/o/${p.hash}`, size: p.size, gzSize: p.gzSize, files: p.files }])),
  };
  const firstBytes = manifest.gzSize + packs.boot!.gzSize + packs.local!.gzSize + packs.skeleton!.gzSize;
  return { bucket, pointer, packs, manifest, firstBytes };
}

/** One HTTP/2 link: a fixed rate shared evenly by the transfers in flight, on a virtual clock. */
class ModelLink {
  t = 0;
  readonly started: Array<{ hash: string; t: number }> = [];
  private readonly active: Array<{ left: number; done: () => void; onBytes?: (n: number) => void }> = [];
  constructor(private readonly bucket: FakeBucket, private readonly rate = RATE_BYTES_PER_S) {}
  readonly fetch: ObjectFetcher = async (url, opts) => {
    const hash = url.slice(url.lastIndexOf('/') + 1);
    const gz = this.bucket.objects.get(hash);
    if (!gz) throw new Error(`404 ${hash}`);
    this.started.push({ hash, t: this.t });
    await new Promise<void>((done) => this.active.push({ left: gz.byteLength, done, ...(opts.onBytes ? { onBytes: opts.onBytes } : {}) }));
    return gz;
  };
  get busy(): boolean { return this.active.length > 0; }
  /** Move `ms` of link time: each transfer gets an even share, a finished one's share goes to the rest. */
  step(ms: number): void {
    this.t += ms;
    let budget = (this.rate * ms) / 1000;
    while (budget > 0.5 && this.active.length > 0) {
      const share = budget / this.active.length;
      let used = 0;
      for (const a of [...this.active]) {
        const n = Math.min(share, a.left);
        a.left -= n;
        used += n;
        a.onBytes?.(Math.round(n));
        if (a.left <= 0.5) { this.active.splice(this.active.indexOf(a), 1); a.done(); }
      }
      budget -= used;
    }
  }
}

const flush = async (): Promise<void> => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

const quietWatch = (): BootWatchEnv => ({ now: () => 0, setInterval: () => 0, clearInterval: () => undefined, doc: null });

interface BootRun { splashAtMs: number | null; openAtMs: number; link: ModelLink; progress: Array<{ done: number; total: number; t: number }> }

/** Boot a set over the model link; returns when its splash files were resident and when open() resolved (link time). */
async function boot(set: ReturnType<typeof makeSet>, opts: { splashFirst: boolean; cache?: MemoryObjectCache }): Promise<BootRun> {
  const link = new ModelLink(set.bucket);
  let splashAtMs: number | null = null;
  let openAtMs: number | null = null;
  const progress: BootRun['progress'] = [];
  const opened = openStreamingDats({
    pointerUrl: 'https://dats.test/v1/sets/eol-test.json',
    fetchPointer: async () => JSON.parse(JSON.stringify(set.pointer)),
    fetchObject: link.fetch,
    cache: opts.cache ?? new MemoryObjectCache(),
    watchEnv: quietWatch(),
    splashFirst: opts.splashFirst,
    onBootPacks: () => { if (splashAtMs === null) splashAtMs = link.t; },
    onProgress: (done, total) => progress.push({ done, total, t: link.t }),
  }).then((s) => { openAtMs = link.t; return s; });
  opened.catch(() => undefined);
  // Link time moves only while something is downloading: cache reads, inflating and parsing are
  // real async work that takes no link time here (the live warm boot's disk time is not modelled).
  for (let i = 0; openAtMs === null && i < 20_000; i++) {
    await flush();
    if (openAtMs !== null) break;
    if (link.busy) link.step(TICK_MS);
    else await new Promise((r) => setTimeout(r, 1));
  }
  await opened;
  return { splashAtMs, openAtMs: openAtMs!, link, progress };
}

const secondsFor = (bytes: number): number => (bytes / RATE_BYTES_PER_S) * 1000;

describe('BOOT.black-before-splash: the splash files come first on a cold first visit', () => {
  it('the model reproduces production: everything at once puts the splash at the end of the 6.7 MB set (~20 s)', async () => {
    const set = makeSet(false);
    const r = await boot(set, { splashFirst: false });
    const all = secondsFor(set.firstBytes);
    expect(all).toBeGreaterThan(19_000);
    expect(all).toBeLessThan(22_000);
    // The boot pack shares the link with the manifest and the skeleton: it lands near the end.
    expect(r.splashAtMs!).toBeGreaterThan(0.85 * all);
  });

  it("today's sets (no splash pack): boot + local go first, the splash draws in half the time and the boot ends no later", async () => {
    const set = makeSet(false);
    const all = secondsFor(set.firstBytes);
    const old = await boot(set, { splashFirst: false });
    const r = await boot(set, { splashFirst: true });
    const lead = secondsFor(set.packs.boot!.gzSize + set.packs.local!.gzSize);
    expect(r.splashAtMs).not.toBeNull();
    expect(r.splashAtMs!).toBeLessThan(lead + 1000);
    expect(r.splashAtMs!).toBeLessThan(0.55 * all);
    // The same bytes in a different order: char select is not later.
    expect(r.openAtMs).toBeLessThanOrEqual(old.openAtMs + 2 * TICK_MS);
    // The manifest and skeleton reached the network only after boot + local had landed.
    const at = (h: string) => r.link.started.find((s) => s.hash === h)!.t;
    expect(at(set.manifest.hash)).toBeGreaterThanOrEqual(r.splashAtMs! - TICK_MS);
    expect(at(set.packs.skeleton!.hash)).toBeGreaterThanOrEqual(r.splashAtMs! - TICK_MS);
  });

  it('a set with a splash pack: the splash draws within ~3 s, well under the boot packs\' download, at the cost of its 0.9 MB', async () => {
    const set = makeSet(true);
    const all = secondsFor(set.firstBytes);
    const r = await boot(set, { splashFirst: true });
    const splashPack = secondsFor(set.packs.splash!.gzSize);
    expect(r.splashAtMs).not.toBeNull();
    expect(r.splashAtMs!).toBeLessThan(splashPack + 1000);
    expect(r.splashAtMs!).toBeLessThan(0.2 * all);
    expect(r.splashAtMs!).toBeLessThan(4000);
    // Char select: the set plus the splash pack's bytes, nothing more.
    expect(r.openAtMs).toBeLessThan(secondsFor(set.firstBytes + set.packs.splash!.gzSize) + 1000);
    // The meter counts the splash pack too, and the first report after the splash already says something.
    const total = set.firstBytes + set.packs.splash!.gzSize;
    expect(r.progress.some((p) => p.total === total && p.done === set.packs.splash!.gzSize)).toBe(true);
  });

  it('a splash pack that fails: the boot goes on and the splash draws from boot + local', async () => {
    const set = makeSet(true);
    set.bucket.objects.delete(set.packs.splash!.hash);
    const errors: string[] = [];
    const store = await DatStore.open({
      pointerUrl: 'https://dats.test/v1/sets/eol-test.json',
      fetchPointer: async () => JSON.parse(JSON.stringify(set.pointer)),
      fetchObject: (url) => set.bucket.fetch(url),
      packs: ['boot', 'local', 'skeleton'], retries: 0, lead: splashLead,
      onError: (d) => errors.push(d),
    });
    expect(store.isPackResident('boot') && store.isPackResident('local') && store.isPackResident('skeleton')).toBe(true);
    expect(store.isPackResident('splash')).toBe(false);
    expect(errors.some((e) => /optional lead pack splash failed/.test(e))).toBe(true);
  });
});

describe('BOOT.black-before-splash: warm and quiet boots are as they were', () => {
  const warmCache = (set: ReturnType<typeof makeSet>, withSplash: boolean): MemoryObjectCache => {
    const c = new MemoryObjectCache();
    for (const [hash, gz] of set.bucket.objects) if (withSplash || hash !== set.packs.splash?.hash) c.map.set(hash, gz);
    return c;
  };

  it('every object cached: nothing goes to the network and the splash draws at once', async () => {
    const set = makeSet(true);
    const r = await boot(set, { splashFirst: true, cache: warmCache(set, true) });
    expect(r.link.started).toEqual([]);
    expect(r.splashAtMs).toBe(0);
    expect(r.openAtMs).toBe(0);
  });

  it('a returning profile from before the splash pack (boot + local cached, splash pack not): the pack is never downloaded', async () => {
    const set = makeSet(true);
    const r = await boot(set, { splashFirst: true, cache: warmCache(set, false) });
    expect(r.link.started).toEqual([]);
    expect(r.splashAtMs).toBe(0);
    expect(r.openAtMs).toBe(0);
  });

  it('a cache whose has() check misses (a stalled disk) but reads fine: open() never waits for the splash pack, and the meter ends full', async () => {
    const set = makeSet(true);
    const cache = warmCache(set, false);
    cache.has = async () => false;
    set.bucket.hold(); // the splash pack's download never lands
    const progress: Array<[number, number]> = [];
    const resident: PackRole[] = [];
    const store = await DatStore.open({
      pointerUrl: 'https://dats.test/v1/sets/eol-test.json',
      fetchPointer: async () => JSON.parse(JSON.stringify(set.pointer)),
      fetchObject: (url) => set.bucket.fetch(url), cache,
      packs: ['boot', 'local', 'skeleton'], lead: splashLead,
      onProgress: (d, t) => progress.push([d, t]),
      onPackResident: (role) => resident.push(role),
    });
    // The splash pack went to the network; boot + local + skeleton + manifest came from the disk.
    expect(set.bucket.requests).toEqual([set.packs.splash!.hash]);
    expect(resident.sort()).toEqual(['boot', 'local', 'skeleton']);
    expect(store.stats.cacheObjects).toBe(4);
    const [done, total] = progress[progress.length - 1];
    expect(done).toBe(total);
    expect(total).toBe(set.firstBytes);
    set.bucket.release();
  });

  it("a quiet boot (no splash: an era switch, a world-only set) starts everything together and never asks for the splash pack", async () => {
    const set = makeSet(true);
    const r = await boot(set, { splashFirst: false });
    const hashes = r.link.started.map((s) => s.hash).sort();
    expect(hashes).toEqual([set.manifest.hash, set.packs.boot!.hash, set.packs.local!.hash, set.packs.skeleton!.hash].sort());
    expect(r.link.started.every((s) => s.t === 0)).toBe(true);
  });

  it('a pointer without a splash pack parses as before, and one with it names the pointer-only role', () => {
    const set = makeSet(true);
    const p = parseSetPointer(JSON.parse(JSON.stringify(set.pointer)));
    expect(p.packs.splash?.gzSize).toBe(set.packs.splash!.gzSize);
    expect(splashLead(p)).toEqual({ packs: ['splash'], skipIfCached: ['boot', 'local'] });
    const old = makeSet(false);
    expect(splashLead(parseSetPointer(JSON.parse(JSON.stringify(old.pointer))))).toEqual({ packs: ['boot', 'local'] });
    // The manifest never lists the splash role.
    const m = parseSetManifest(new Uint8Array(gunzipSync(set.bucket.objects.get(set.manifest.hash)!)));
    expect(m.packs.has('splash')).toBe(false);
  });
});

const PACK_SETS = resolve(__dirname, '..', 'verification/dat-streaming/pack-sets.json');

describe.skipIf(!existsSync(DAT_PATHS.portal))('BOOT.black-before-splash: the splash pack draws the splash from the real portal', () => {
  let ids: number[] = [];
  let missing: number[] = [];
  let store: DatStore;
  beforeAll(() => {
    const portal = openDat(DAT_PATHS.portal);
    ({ ids, missing } = splashPackFileIds((id) => portal.getFileData(id)));
    const bucket = new FakeBucket();
    const packObj = bucket.put(buildPack(ids.map((id) => ({ id, data: new Uint8Array(portal.getFileData(id)!) }))));
    const manifest = buildManifest({});
    const pointer = parseSetPointer({
      format: 1, set: 'eol-test', iterations: { portal: 2072, cell: 982, highres: 497, local: 994 },
      manifest: { key: `v1/o/${hash8(manifest)}`, size: manifest.length, gzSize: manifest.length },
      packs: { splash: { key: `v1/o/${packObj.hash}`, size: packObj.size, gzSize: packObj.gzSize, files: ids.length } },
    });
    store = DatStore.fromParts('https://dats.test', pointer, parseSetManifest(manifest));
    store.addPackBytes('splash', new Uint8Array(gunzipSync(bucket.objects.get(packObj.hash)!)));
  });

  it('holds the 46 files of the ranged splash read, all of which the boot + skeleton packs carry today', () => {
    expect(missing).toEqual([]);
    expect(ids.length).toBe(46);
    for (const id of PATCH_SPLASH_DAT_FILES) expect(ids).toContain(id >>> 0);
    if (existsSync(PACK_SETS)) {
      const boot = new Set((JSON.parse(readFileSync(PACK_SETS, 'utf8')).boot.portal as string[]).map((h) => parseInt(h, 16)));
      // The skeleton pack carries every skeleton-type file (fonts, the sound table); the rest is in boot.
      const notInBoot = ids.filter((id) => !boot.has(id));
      expect(notInBoot.filter((id) => ![0x40, 0x20].includes(id >>> 24))).toEqual([]);
    }
  });

  it('with only the splash pack resident, every splash texture and font sheet decodes with no streamed miss', () => {
    const tex = new TextureManager(store.db('portal'));
    for (const id of ids.filter((i) => (i >>> 24) === 0x06)) expect(tex.getIconRGBA(id), `0x${id.toString(16)}`).toBeTruthy();
    expect(store.stats.misses).toBe(0);
  });
});
