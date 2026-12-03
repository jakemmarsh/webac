/**
 * The boot side of DAT streaming (RELEASE.dat-streaming phase 3): open the
 * set named by the runtime config's `datSet`, hand main.ts four ordinary
 * DatDatabases, and own the closure walker + portal-space gate that keep
 * them fed. main.ts keeps its raw whole-DAT path when no set is configured
 * (local dev with Vite serving dat/, tests, tools).
 *
 * Boot order (docs/dat-streaming.md §5 phase 1 item 4, §6.6):
 *   pointer → manifest + boot + local + skeleton packs (splash, fonts, tables,
 *             strings, every structural file the pre-world code parses)
 *           → the pre-world layouts' art (PREWORLD_LAYOUTS: launcher, char
 *             select, dialogs) — open() resolves here: the character screen
 *             can draw with no streamed miss
 *           → world + terrain packs in the background (`worldPacks`): GameUI's
 *             preload art, chargen, the terrain materials, portal space. main()
 *             defers what needs them and awaits `worldPacks` before chargen and
 *             before entering the world (at the latest in the login gate).
 *           → with a split world pack (STREAM.login-pack-split, WorldSplit.ts):
 *             worldCore (+ worldLand + terrain where the set serves the world)
 *             stand in for `worldPacks`; worldChargen follows in the background
 *             and only character creation waits for it (`chargenArtReady`).
 */
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { parseMasterProperty, setMasterPropertyTypes } from '@ac/dat-parser/file-types/LayoutDesc.js';
import type { RegionDesc } from '@ac/dat-parser/file-types/RegionDesc.js';
import type { DatSetPointer, ObjectRef, PackRole } from '@ac/dat-parser/streaming/DatSetFormat.js';
import { DatClosure, layoutArtIds } from './DatClosure.js';
import { type CacheHedgePolicy, DATSTORE_OPEN_STEPS, DEFAULT_CACHE_HEDGE, DatStore, boundedHas, type DatStoreOptions, FetchPriority, type FileKey, type MissScope, type OpenLead, fileKey, splitFileKey } from './DatStore.js';
import { type ObjectCache, NullObjectCache, OpfsObjectCache, SlowReadObjectCache } from './ObjectCache.js';
import { streamHandlerCost } from '../../telemetry/MainThreadCost.js';
import { type BootWatchEnv, startBootWatch } from './BootWatch.js';
import { type BootNetSummary, type ResourceTimingSource, browserResourceTiming, summarizeBootNet } from './BootNetTiming.js';
import { CHARGEN_LAYOUTS, hasWorldSplit, inWorldLayoutIds } from './WorldSplit.js';

export interface StreamingDats {
  store: DatStore;
  closure: DatClosure;
  portal: DatDatabase;
  cell: DatDatabase;
  local: DatDatabase;
  highres: DatDatabase;
  /** Late-bound inputs of the closure walker (RegionDesc is parsed after boot). */
  setRegionDesc(r: RegionDesc | null): void;
  setWantsHighRes(fn: () => boolean): void;
  /**
   * Run a synchronous build; when it missed files, call `rebuild` once they
   * (and the closure of `roots`, so one rebuild sees every dependent file)
   * are resident — the "rebuild on arrival" hook. Returns the build's result.
   * The rebuild runs in a miss scope of its own and is redone when it misses
   * in turn (rebuildOnArrival, at most MAX_STREAMED_REBUILDS times).
   */
  buildOrRebuild<T>(build: () => T, rebuild: () => void, roots?: readonly FileKey[]): T;
  /**
   * Run a synchronous probe: null when it read every file it wanted, else a
   * promise that resolves once the missed files and the closure of `roots`
   * are resident — for work that must wait rather than draw incomplete (a
   * particle emitter without its sprite draws white squares).
   */
  pendingFor(probe: () => unknown, roots?: readonly FileKey[]): Promise<void> | null;
  /**
   * The in-world LayoutDescs' portal art (layoutArtIds over every layout but
   * character creation's, WorldSplit.inWorldLayoutIds) as closure roots,
   * computed once: what the HUD and the world's panels draw, and the login
   * gate's HUD roots. Call after MasterProperty is registered.
   */
  uiArtRoots(): readonly FileKey[];
  /**
   * Character creation's art resident (STREAM.login-pack-split): with a split
   * world pack, the worldCore + worldChargen packs and the chargen layouts'
   * art (CHARGEN_LAYOUTS), loaded in the background behind the login's own
   * packs. Null when the set has no split (chargen then waits for
   * `worldPacks` + `uiArtReady`, which carry it). Never rejects.
   */
  chargenArtReady: Promise<void> | null;
  /** Character creation was asked for: fetch its pack first (Critical). No-op without a split. */
  wantChargenArt(): void;
  /**
   * A portal file whose read should wait for chargenArtReady: it is not
   * resident and the set's worldChargen pack (which likely holds it) has not
   * landed, so reading it now would fetch it again as a leaf. Always false
   * without a split, and once the pack is resident.
   */
  chargenArtDeferred(id: number): boolean;
  /** Whether this set's world pack is split (the pointer names worldCore / worldChargen / worldLand). */
  readonly worldSplit: boolean;
  /**
   * Kept for callers: the UI art now loads as part of `uiArtReady` (started
   * at open()); returns it.
   */
  prefetchUiArt(): Promise<void>;
  /**
   * Every LayoutDesc's art (uiArtRoots) resident, fetched right after the
   * world packs (and the 'ui' pack, when the set has one) so it never
   * re-downloads their files as leaves. main() awaits it with the world
   * packs before entering the world: the login gate then waits for the
   * destination only, as when the art loaded before char select. Never rejects.
   */
  uiArtReady: Promise<void>;
  /** The world + terrain packs (background after open()); rejects if a fetch fails after retries. */
  worldPacks: Promise<void>;
  /** Whether `worldPacks` has resolved. */
  worldPacksResident(): boolean;
  /**
   * What open() awaited before resolving, for probes and the docs. `worldCached`:
   * the world + terrain packs were already in the object cache (a warm
   * profile), so open() also awaited them and the UI art — no download to hide
   * behind char select, and main() builds the world up front as with whole DATs.
   * `worldCacheMs`: how much of `ms` that warm-cache wait took (0 when not worldCached).
   */
  readonly bootReport: StreamingBootReport;
}

/**
 * The LayoutDescs the pre-world screens draw (art fetched before open()
 * resolves): 0x21000004 = character select and the launcher (+ its
 * 0x21000040 button templates, reached through baseLayout), 0x21000042 =
 * DialogFactory (the connecting "Please Wait" plate, message / confirm
 * dialogs), 0x2100003c = the text-entry dialog. The patch splash 0x21000000
 * draws from the boot pack.
 */
export const PREWORLD_LAYOUTS: readonly number[] = [0x21000004, 0x21000042, 0x2100003c];

/**
 * OBS.boot-stall-open-step — every step openStreamingDats awaits, in order
 * (OpenStreamingOptions.onOpenStep; PreworldReporter BOOT_STREAM_STEPS and the
 * bridge's clientPreworld BOOT_STREAM_STEPS are the same list).
 */
export const STREAM_OPEN_STEPS = [...DATSTORE_OPEN_STEPS, 'split', 'art', 'has', 'world_cache'] as const;
export type StreamOpenStep = typeof STREAM_OPEN_STEPS[number];

/** What openStreamingDats awaited before resolving (StreamingDats.bootReport). */
export interface StreamingBootReport {
  netBytes: number;
  netObjects: number;
  cacheBytes: number;
  cacheObjects: number;
  preWorldArtFiles: number;
  ms: number;
  worldCached: boolean;
  worldCacheMs: number;
  /** Where `ms` went (PERF.warm-boot-slow-breakdown). */
  phases: StreamBootPhases;
  /**
   * OBS.cold-art-network — what the network did for the boot's downloads (BootNetTiming): the
   * manifest + boot packs, and the pre-world art, each only when it went to the network. Absent
   * on a warm boot (nothing downloaded), so its report is what it was.
   */
  net?: BootNetSummary;
}

/**
 * PERF.warm-boot-slow-breakdown — openStreamingDats's time, step by step, and
 * what the page and the object cache did meanwhile. Numbers only (no URLs,
 * hashes or ids). The steps run in this order, each timed from its own start:
 *
 *   pointerMs   the set pointer: the one network request a warm boot awaits
 *               (pointerTries attempts, pointerBytes of JSON; not in netBytes)
 *   manifestMs  then the manifest (by hash, cache or network) parsed
 *   packsMs     then (from the same start) the boot / local / skeleton packs resident
 *   splashMs    of which, the onBootPacks hook (the DAT splash, built synchronously)
 *   layoutMs    MasterProperty + the pre-world layouts' art list (synchronous)
 *   artMs       the pre-world art's closure resident (artFiles roots)
 *   splitMs     (before layoutMs) whether the cache holds the pre-split whole world pack
 *   hasMs       the warm-profile check (are the world packs in the cache)
 *   worldCacheMs (on the report itself) the warm world + UI art wait
 *
 * Alongside: dirMs (opening OPFS: getDirectory + the objects directory),
 * the object cache's cacheReadMs (summed over objects) / cacheReadMaxMs /
 * cacheMisses, inflateMs (gunzip + hash check, summed), the network's
 * retries / failures / rcvBytes (body bytes received, failed attempts
 * included), and the page's lagMs / lagMaxMs (main thread blocked) and
 * hiddenMs (a background tab) — BootWatch.
 */
export interface StreamBootPhases {
  pointerMs: number;
  pointerTries: number;
  pointerBytes: number;
  dirMs: number;
  manifestMs: number;
  packsMs: number;
  splashMs: number;
  layoutMs: number;
  artMs: number;
  artFiles: number;
  hasMs: number;
  cacheReadMs: number;
  cacheReadMaxMs: number;
  cacheMisses: number;
  inflateMs: number;
  retries: number;
  failures: number;
  rcvBytes: number;
  lagMs: number;
  lagMaxMs: number;
  hiddenMs: number;
  /** PERF.cache-read-slower-than-network: cache reads that passed their deadline (the network asked too), and the ones it won. */
  hedges: number;
  hedgeWins: number;
  /** How long the page was prerendering (Chrome defers OPFS until it is shown; BootWatch). */
  prerenderMs: number;
  /**
   * PERF.slow-cache-bypass: the split-pack check's time (it was untimed: 40 s of a 46.6 s boot,
   * 2026-11-06), this set's has() checks that passed their bound (answered "not stored"), reads sent
   * straight to the network because the page's cache was bypassed, and whether it was (0 / 1).
   */
  splitMs: number;
  hasTimeouts: number;
  bypassReads: number;
  cacheBypassed: number;
}

export interface OpenStreamingOptions {
  pointerUrl: string;
  /** Bypass the OPFS object cache (?nocache). */
  bypassCache?: boolean;
  cache?: ObjectCache;
  fetchObject?: DatStoreOptions['fetchObject'];
  fetchPointer?: DatStoreOptions['fetchPointer'];
  /**
   * gzip bytes done / total over manifest + packs, then the pre-world art (the patch meter).
   * `network`: some of the art came over the network (not the object cache), so the total's
   * growth after the first report is a download the meter must announce (StreamedPatchFeed).
   */
  onProgress?: (doneBytes: number, totalBytes: number, network?: boolean) => void;
  /**
   * Called once the splash's files are resident (the splash can draw): the `splash` pack, or the
   * boot + local packs, whichever lands first.
   */
  onBootPacks?: (store: DatStore) => void;
  /**
   * BOOT.black-before-splash — this boot draws the patch splash from this set: its files are
   * fetched ahead of the rest (splashLead). False (a quiet era-switch boot, a world-only set):
   * everything starts together, as before.
   */
  splashFirst?: boolean;
  /** DatStore LRU bound (default DEFAULT_RESIDENT_CAP_BYTES). */
  residentCapBytes?: number;
  /** The page's network link, shared with its other streamed sets (DatStore NetworkLink). */
  network?: DatStoreOptions['network'];
  /**
   * Which side of the game this set serves (StreamScope). Default 'all'.
   */
  scope?: StreamScope;
  /**
   * OBS.boot-stall-open-step — open() entered a step (StreamOpenStep), with the
   * pointer attempts started so far: DatStore.open's pointer (each attempt) /
   * manifest / packs, then the split-pack check, the pre-world art, the
   * warm-profile check and, on a warm profile only, 'world_cache': once,
   * before open() starts awaiting the world + terrain packs and the UI art
   * from the object cache (bootReport.worldCached; the boot telemetry's
   * 'world_cache' stage). A reporting hook: what it throws is ignored.
   */
  onOpenStep?: (step: StreamOpenStep, pointerTries: number) => void;
  /** The page watch's timers + document (tests; default the browser's). */
  watchEnv?: BootWatchEnv;
  /**
   * Dev only (`?cacheReadDelayMs=N[&cacheReadDelayMinBytes=B]`, tools/probe-warm-boot-cache.ts): object-cache
   * reads of B bytes or more (default 1 MB) take N ms longer (SlowReadObjectCache), to measure a stalled disk.
   */
  cacheReadDelayMs?: number;
  cacheReadDelayMinBytes?: number;
  /** DatStore's cacheHedge (default DEFAULT_CACHE_HEDGE; null: never hedge; dev `?noCacheHedge`). */
  cacheHedge?: CacheHedgePolicy | null;
  /**
   * OBS.cold-art-network — the Resource Timing entries under the set's object root (default the
   * browser's, browserResourceTiming; tests pass a fake). Read only for bootReport.net.
   */
  resourceTiming?: (prefix: string) => ResourceTimingSource | null;
}

/**
 * What one streamed set serves. 'all': the interface and the world (end of
 * retail, a classic era). 'interface': the interface only, for an era whose
 * world is a second portal (AC1999: era/EraBoot.ts eraStreamPlan): the set's
 * terrain pack (every end-of-retail CellLandblock) is never fetched and the
 * world never reads this set's cell or landblocks; its 'world' pack still
 * loads, since it carries GameUI's preload art, chargen's art and portal
 * space. 'world': a world-only set (no boot / local / ui art): the
 * interface comes from another set.
 */
export type StreamScope = 'all' | 'interface' | 'world';

/**
 * The background packs main() awaits before entering the world, per scope.
 * With a split world pack (STREAM.login-pack-split) the world pack's
 * worldCore part (and, where the set serves the world, worldLand) stands in
 * for it: worldChargen loads behind them and only character creation waits.
 */
export function backgroundPacks(scope: StreamScope, split = false): PackRole[] {
  if (split) return scope === 'interface' ? ['worldCore'] : ['worldCore', 'worldLand', 'terrain'];
  return scope === 'interface' ? ['world'] : ['world', 'terrain'];
}

/**
 * The whole `world` pack is in the object cache and the split parts a scope would load are not
 * (STREAM.login-pack-split): a profile warmed before the split keeps using what it has.
 */
async function wholeWorldPackCached(store: DatStore, scope: StreamScope, cacheHas: ((hash: string) => Promise<boolean>) | null): Promise<boolean> {
  if (!cacheHas) return false;
  const has = (role: PackRole): Promise<boolean> => {
    const ref = store.pointer.packs[role];
    return ref ? cacheHas(ref.hash) : Promise.resolve(false);
  };
  if (!(await has('world'))) return false;
  const parts: PackRole[] = scope === 'interface' ? ['worldCore', 'worldChargen'] : ['worldCore', 'worldChargen', 'worldLand'];
  return !(await Promise.all(parts.map(has))).every(Boolean);
}

/** Awaited before the character screen. */
const FIRST: PackRole[] = ['boot', 'local', 'skeleton'];

/**
 * BOOT.black-before-splash — what a boot that draws the patch splash fetches first. A cold first
 * visit (production, 330 KB/s) showed a black page for ~25 s: the splash drew only once the boot
 * pack had landed, and the boot pack shared the link with the manifest and the skeleton pack, so it
 * landed with the last of 6.7 MB. Retail drew gmDataPatchUI from local DATs on its first frame.
 *
 * - A set whose pointer names a `splash` pack (DatSetFormat PackRole; ui/PatchScreen.ts
 *   splashPackFileIds, ~0.9 MB): that first, alone. A profile whose cache holds the boot and local
 *   packs never downloads it (they draw the splash from the disk at once).
 * - Any other set (every set published before it): the boot + local packs first (3.1 of 6.7 MB),
 *   the manifest and the skeleton behind them.
 * Only the network order changes: cache reads all start at once.
 */
export function splashLead(pointer: DatSetPointer): OpenLead {
  if (pointer.packs.splash) return { packs: ['splash'], skipIfCached: ['boot', 'local'] };
  return { packs: ['boot', 'local'] };
}

/** The splash's files are resident: the splash pack, or the boot + local packs. */
export function splashFilesResident(s: Pick<DatStore, 'isPackResident'>): boolean {
  return s.isPackResident('splash') || (s.isPackResident('boot') && s.isPackResident('local'));
}
export async function openStreamingDats(opts: OpenStreamingOptions): Promise<StreamingDats> {
  const watch = startBootWatch(opts.watchEnv);
  const t0 = performance.now();
  let timing: ResourceTimingSource | null = null;
  try {
    timing = (opts.resourceTiming ?? browserResourceTiming)(`${DatStore.baseUrlOf(opts.pointerUrl)}/`);
  } catch { /* telemetry only: a bad pointer URL fails in DatStore.open */ }
  try {
    return await openStreamingDatsWatched(opts, watch, t0, timing);
  } finally {
    watch.stop();
    timing?.stop();
  }
}

async function openStreamingDatsWatched(opts: OpenStreamingOptions, watch: ReturnType<typeof startBootWatch>, t0: number, timing: ResourceTimingSource | null): Promise<StreamingDats> {
  let splashMs = 0;
  const bootPacksHook = (s: DatStore): void => {
    const ts = performance.now();
    try { opts.onBootPacks?.(s); } finally { splashMs += performance.now() - ts; }
  };
  const scope = opts.scope ?? 'all';
  const servesInterface = scope !== 'world';
  const baseCache: ObjectCache = opts.cache ?? (opts.bypassCache ? new NullObjectCache() : OpfsObjectCache.create());
  const cache: ObjectCache = opts.cacheReadDelayMs && opts.cacheReadDelayMs > 0 ? new SlowReadObjectCache(baseCache, opts.cacheReadDelayMs, opts.cacheReadDelayMinBytes || undefined) : baseCache;
  let firstDone = 0;
  let firstTotal = 0;
  let bootPacksSignalled = false;
  let pointerTries = 0;
  const step = (st: StreamOpenStep): void => {
    try { opts.onOpenStep?.(st, pointerTries); } catch { /* a reporting hook never blocks boot */ }
  };
  const store = await DatStore.open({
    pointerUrl: opts.pointerUrl,
    cache,
    packs: FIRST,
    ...(opts.fetchObject ? { fetchObject: opts.fetchObject } : {}),
    ...(opts.fetchPointer ? { fetchPointer: opts.fetchPointer } : {}),
    ...(opts.residentCapBytes !== undefined ? { residentCapBytes: opts.residentCapBytes } : {}),
    ...(opts.network ? { network: opts.network } : {}),
    ...(opts.cacheHedge !== undefined ? { cacheHedge: opts.cacheHedge } : {}),
    // The packs' last report (done = total) waits for the art step's first one (BUG.patch-meter-art):
    // a meter at 100% of the packs before the art's download is known would read "done" too early.
    onProgress: (done, total) => { firstDone = done; firstTotal = total; if (done < total) opts.onProgress?.(done, total); },
    onOpenStep: (st, tries) => { pointerTries = tries; step(st); },
    ...(opts.splashFirst && servesInterface ? { lead: splashLead } : {}),
    // The splash draws from the splash pack, or boot + local: as soon as they are in, not after the skeleton.
    onPackResident: (_role, s) => {
      if (bootPacksSignalled || !splashFilesResident(s)) return;
      bootPacksSignalled = true;
      bootPacksHook(s);
    },
  });
  if (!bootPacksSignalled) { bootPacksSignalled = true; bootPacksHook(store); } // a set without one of them
  // OBS.cold-art-network: what open() sent to the network (the manifest and the boot / splash packs).
  const packsNetObjects = store.stats.netObjects;
  const packUrls = new Set([store.pointer.manifest, ...[...FIRST, 'splash' as PackRole].map((r) => store.pointer.packs[r])]
    .filter((r): r is NonNullable<typeof r> => !!r).map((r) => store.objectUrl(r.hash)));
  // PERF.slow-cache-bypass: a has() check that passes its bound answers "not stored" (a stalled OPFS
  // took 5-46 s to answer one, 2026-11-06), and a bypassed cache answers at once.
  const hedgePolicy = opts.cacheHedge === undefined ? DEFAULT_CACHE_HEDGE : opts.cacheHedge;
  let hasTimeouts = 0;
  const cacheHas = cache.has
    ? (hash: string): Promise<boolean> => boundedHas((h) => cache.has!(h), hash, hedgePolicy, store.cacheHealth, () => { hasTimeouts++; })
    : null;
  // STREAM.login-pack-split: a pointer that names the world pack's parts loads them instead of the whole,
  // unless this profile already holds the whole pack (a returning player from before the split) and not
  // the parts: then the cached whole pack serves, and nothing is downloaded again.
  const tSplit = performance.now();
  step('split');
  const split = hasWorldSplit(store.pointer.packs, scope) && !(await wholeWorldPackCached(store, scope, cacheHas));
  const splitMs = performance.now() - tSplit;
  // Background: awaited before entering the world (a pack the set lacks is skipped).
  const WORLD = backgroundPacks(scope, split);
  const tLayout = performance.now();

  let region: RegionDesc | null = null;
  let wantsHighRes: () => boolean = () => false;
  const closure = new DatClosure(store, { regionDesc: () => region, wantsHighRes: () => wantsHighRes() });

  // The pre-world screens' art (LayoutRenderer draws once and never repaints):
  // resident before open() resolves, on the same patch meter. Layout
  // properties need MasterProperty (main() registers it again; same table).
  const mp = store.db('portal').getFileData(0x39000001);
  if (mp) setMasterPropertyTypes(parseMasterProperty(new DatReader(mp)));
  const preWorld = !servesInterface ? [] : layoutArtIds(store.db('local'), PREWORLD_LAYOUTS)
    .filter((id) => store.exists('portal', id))
    .map((id) => fileKey('portal', id));
  const artTotal = preWorld.reduce((s, k) => {
    const { id } = splitFileKey(k);
    return s + (store.isResident('portal', id) ? 0 : (store.manifest.leaves.portal.get(id)?.gzSize ?? 0));
  }, 0);
  let artDone = 0;
  const pending = new Set(preWorld);
  // BUG.patch-meter-art — the roots above are mostly skeleton files (Surfaces, SurfaceTextures,
  // fonts: resident from the skeleton pack, 0 bytes); the bytes are their textures and palettes,
  // which the closure walk below finds and fetches. What of that goes over the NETWORK joins the
  // progress: each object as its download starts (DatStore.onNetworkFetch), and a downloaded
  // file's own leaves (a texture's palette) the moment it lands, before they are asked for, so
  // the total stays ahead of the bytes in until the last one lands. (A cold first visit on a slow
  // link read "100% of 6,538K complete..." for 30 s while 4 MB of art downloaded, trace
  // 2fde40b75afe58fb.) What the object cache serves adds nothing: a warm boot reports what it
  // did before. `network` tells the patch meter its total grew by a download (StreamedPatchFeed).
  const leafRef = (k: FileKey): ObjectRef | undefined => {
    const { dat, id } = splitFileKey(k);
    return dat === 'portal' || dat === 'highres' ? store.manifest.leaves[dat].get(id) : undefined;
  };
  const rootHashes = new Set<string>();
  for (const k of preWorld) {
    if (store.isResident('portal', splitFileKey(k).id)) continue;
    const ref = leafRef(k);
    if (ref) rootHashes.add(ref.hash);
  }
  /** Art bytes beyond the roots' (downloads and a download's leaves): hash → landed. */
  const extra = new Map<string, boolean>();
  const netHashes = new Set<string>();
  let extraTotal = 0;
  let extraDone = 0;
  let network = false;
  const track = (ref: ObjectRef): boolean => {
    if (rootHashes.has(ref.hash) || extra.has(ref.hash)) return false;
    extra.set(ref.hash, false);
    extraTotal += ref.gzSize;
    return true;
  };
  const credit = (ref: ObjectRef): boolean => {
    if (extra.get(ref.hash) !== false) return false;
    extra.set(ref.hash, true);
    extraDone += ref.gzSize;
    return true;
  };
  const report = (): void => opts.onProgress?.(firstDone + artDone + extraDone, firstTotal + artTotal + extraTotal, network);
  const offNet = store.onNetworkFetch((ref, phase) => {
    if (phase === 'start') {
      netHashes.add(ref.hash);
      const first = !network;
      network = true;
      if (track(ref) || first) report();
    } else if (credit(ref)) {
      report();
    }
  });
  const off = store.onResident((k) => {
    let changed = false;
    if (pending.delete(k)) {
      artDone += store.manifest.leaves.portal.get(splitFileKey(k).id)?.gzSize ?? 0;
      changed = true;
    }
    const ref = leafRef(k);
    if (ref) {
      if (credit(ref)) changed = true;
      // A downloaded file's leaves are downloads too (this profile lacks them): counted now.
      if (netHashes.has(ref.hash)) {
        for (const c of closure.edges(k)) {
          const { dat, id } = splitFileKey(c);
          const cref = store.isResident(dat, id) ? undefined : leafRef(c);
          if (cref && track(cref)) changed = true;
        }
      }
    }
    if (changed) report();
  });
  // No report here: the art's first event (a download starting, a cache-served root landing)
  // reports, or the step's end does; until then the meter shows the packs short of their end.
  const tArt = performance.now();
  const layoutMs = tArt - tLayout;
  step('art');
  try {
    await closure.ensure(preWorld, FetchPriority.Critical);
  } catch (err) {
    // A dead file never blocks boot: what is missing draws when the screen next renders.
    console.warn('[AC:DatStream] pre-world art: a fetch failed', err);
  } finally {
    off();
    offNet();
  }
  const artEndTotal = firstTotal + artTotal + extraTotal;
  opts.onProgress?.(artEndTotal, artEndTotal, network);
  const artMs = performance.now() - tArt;

  // The world + terrain packs, then the 'ui' pack (every other panel's art)
  // when the set has one, then every LayoutDesc's art.
  let worldDone = false;
  const worldPacks = Promise.all(WORLD.map((role) => store.ensurePack(role, FetchPriority.Prefetch))).then(() => { worldDone = true; });
  worldPacks.catch(() => { /* main() reports it where it awaits */ });
  const uiPack = worldPacks.then(() => (servesInterface && store.pointer.packs.ui ? store.ensurePack('ui', FetchPriority.Prefetch) : undefined));
  uiPack.catch(() => { /* panels stream on miss */ });
  // RELEASE.streaming-area-packs: the area index with the world packs (small;
  // every gate reads it), then the common pack in the background. An
  // interface-only set's world is another set's, so it loads neither.
  if (scope !== 'interface') {
    void worldPacks.then(() => store.loadAreaIndex(FetchPriority.Prefetch), () => undefined);
    void uiPack.then(() => store.ensureCommonPack(FetchPriority.Background), () => undefined);
  }
  const artRoots = (layouts: readonly number[]): FileKey[] => layoutArtIds(store.db('local'), layouts).filter((id) => store.exists('portal', id)).map((id) => fileKey('portal', id));
  let uiArt: FileKey[] | null = null;
  const uiArtRoots = (): FileKey[] => (uiArt ??= !servesInterface ? [] : artRoots(inWorldLayoutIds(store.db('local'))));
  // Prefetch, not Background: entering the world waits for it (a background
  // load joined by the gate's critical requests made the gate wait behind it).
  const uiArtReady = uiPack.then(() => closure.ensure(uiArtRoots(), FetchPriority.Prefetch)).then(() => undefined, () => { /* panels stream on miss */ });
  // STREAM.login-pack-split: character creation's pack behind the login's own (Background: it yields
  // to a gate and starts on an idle link; wantChargenArt asks for it first), then the chargen layouts' art.
  let chargenArtReady: Promise<void> | null = null;
  let chargenWanted = false;
  let startChargen: (p: FetchPriority) => void = () => undefined;
  if (split) {
    // Started behind the login's packs, or at once (Critical) when the player opens character creation:
    // a second ensurePack joins the first and promotes it.
    const landed = new Promise<void>((resolve, reject) => {
      startChargen = (p) => { store.ensurePack('worldChargen', p).then(resolve, reject); };
    });
    void uiArtReady.then(() => startChargen(FetchPriority.Background));
    chargenArtReady = Promise.all([store.ensurePack('worldCore', FetchPriority.Prefetch), landed])
      .then(() => closure.ensure(artRoots(CHARGEN_LAYOUTS), chargenWanted ? FetchPriority.Critical : FetchPriority.Prefetch))
      .then(() => undefined, () => { /* chargen streams on miss */ });
  }
  const wantChargenArt = (): void => {
    if (!split || chargenWanted) return;
    chargenWanted = true;
    void store.ensurePack('worldCore', FetchPriority.Critical).catch(() => undefined);
    startChargen(FetchPriority.Critical);
  };
  const chargenArtDeferred = (id: number): boolean => split && !store.isPackResident('worldChargen') && !store.isResident('portal', id);

  // A warm profile already holds the world packs: nothing to download behind
  // char select, so load them (and the UI art) now and let main() build the
  // world before char select exactly as with whole DATs. Deferring that build
  // only moved its main-thread cost next to the login gate (2026-10-05: warm
  // login gate 0.57 s → 2.5 s). Cold profiles keep the light char select.
  const tHas = performance.now();
  step('has');
  const worldRefs = WORLD.map((role) => store.manifest.packs.get(role) ?? store.pointer.packs[role]).filter((r): r is NonNullable<typeof r> => !!r);
  const worldCached = worldRefs.length > 0 && cacheHas !== null
    && (await Promise.all(worldRefs.map((r) => cacheHas(r.hash)))).every(Boolean);
  const hasMs = performance.now() - tHas;
  let worldCacheMs = 0;
  if (worldCached) {
    const tw = performance.now();
    step('world_cache');
    try {
      await worldPacks;
      await uiArtReady;
    } catch { /* a corrupt cache entry refetches; main() awaits worldPacks again */ }
    worldCacheMs = Math.round(performance.now() - tw);
  }
  const st = store.stats;
  const ot = store.openTimings;
  const page = watch.stop();
  const r = Math.round;
  const phases: StreamBootPhases = {
    pointerMs: ot.pointerMs, pointerTries: ot.pointerTries, pointerBytes: ot.pointerBytes,
    dirMs: r(cache.openMs ?? 0), manifestMs: ot.manifestMs, packsMs: ot.packsMs, splashMs: r(splashMs),
    layoutMs: r(layoutMs), artMs: r(artMs), artFiles: preWorld.length, hasMs: r(hasMs),
    cacheReadMs: r(st.cacheReadMs), cacheReadMaxMs: r(st.cacheReadMaxMs), cacheMisses: st.cacheMisses, inflateMs: r(st.inflateMs),
    retries: st.retries, failures: st.failures, rcvBytes: st.netReceivedBytes,
    lagMs: page.lagMs, lagMaxMs: page.lagMaxMs, hiddenMs: page.hiddenMs,
    hedges: st.cacheHedges, hedgeWins: st.cacheHedgeWins, prerenderMs: page.prerenderMs,
    splitMs: r(splitMs), hasTimeouts, bypassReads: st.cacheBypassReads, cacheBypassed: store.cacheHealth?.bypassed ? 1 : 0,
  };
  let net: BootNetSummary | null = null;
  if (timing) {
    try {
      net = summarizeBootNet(timing.take(), {
        packs: { urls: packUrls, objs: packsNetObjects },
        art: { urls: new Set([...netHashes].map((h) => store.objectUrl(h))), objs: netHashes.size },
      }, t0);
    } catch { /* telemetry only */ }
  }
  const bootReport: StreamingBootReport = { netBytes: st.netBytes, netObjects: st.netObjects, cacheBytes: st.cacheBytes, cacheObjects: st.cacheObjects, preWorldArtFiles: preWorld.length, ms: Math.round(performance.now() - t0), worldCached, worldCacheMs, phases, ...(net ? { net } : {}) };
  return {
    uiArtReady,
    chargenArtReady,
    wantChargenArt,
    chargenArtDeferred,
    worldSplit: split,
    worldPacks,
    worldPacksResident: () => worldDone,
    bootReport,
    store,
    closure,
    portal: store.db('portal'),
    cell: store.db('cell'),
    local: store.db('local'),
    highres: store.db('highres'),
    setRegionDesc: (r) => { region = r; },
    setWantsHighRes: (fn) => { wantsHighRes = fn; },
    uiArtRoots,
    prefetchUiArt: () => uiArtReady,
    buildOrRebuild<T>(build: () => T, rebuild: () => void, roots: readonly FileKey[] = []): T {
      const { result, scope } = store.scoped(build);
      if (scope.missed) void rebuildOnArrival(store, closure, scope, rebuild, roots);
      return result;
    },
    pendingFor(probe: () => unknown, roots: readonly FileKey[] = []): Promise<void> | null {
      const { scope } = store.scoped(probe);
      if (!scope.missed) return null;
      return Promise.all([whenResident(store, scope), closure.ensure(roots, FetchPriority.Critical)]).then(() => undefined);
    },
  };
}

/**
 * STREAM.object-rebuild-not-rescoped — how many times one build is redone on
 * arrival. A rebuild can miss files the first build never reached (the parts
 * a newer ObjDesc names, a link animation); each such miss waits for its
 * files and rebuilds again. The bound stops a file that is truly absent from
 * the set (known absent: ensure resolves, the read misses again) from looping.
 */
export const MAX_STREAMED_REBUILDS = 4;

/**
 * RELEASE.dat-streaming "rebuild on arrival": once the files `scope` missed and
 * the closure of `roots` are resident, run `rebuild` in a miss scope of its
 * own; when it misses, wait for those files and rebuild again, up to
 * `attempts` rebuilds in all. A failed fetch leaves the object as built.
 */
export function rebuildOnArrival(
  store: Pick<DatStore, 'ensure' | 'scoped'>, closure: Pick<DatClosure, 'ensure'>,
  scope: MissScope, rebuild: () => void, roots: readonly FileKey[] = [], attempts = MAX_STREAMED_REBUILDS,
): Promise<void> {
  return Promise.all([store.ensure(scope.keys, FetchPriority.Critical), closure.ensure(roots, FetchPriority.Critical)])
    .then(() => {
      // PERF.slow-first-minute-diagnostics — the rebuild's main-thread cost (telemetry/MainThreadCost.ts).
      const again = streamHandlerCost.time('rebuild', () => store.scoped(rebuild).scope);
      if (again.missed && attempts > 1) return rebuildOnArrival(store, closure, again, rebuild, roots, attempts - 1);
      return undefined;
    }, () => { /* failed fetch: stays as built */ });
}

/** Resolves once every file a scope missed is resident (or known absent). */
export function whenResident(store: DatStore, scope: MissScope): Promise<void> {
  return store.ensure(scope.keys, FetchPriority.Critical);
}
