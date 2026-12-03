/**
 * OBS.cold-art-network — a streamed set's boot report says what the network did for its
 * downloads (the manifest + boot packs, and the pre-world art), read from Resource Timing.
 *
 * Evidence (production, trace 2fde40b75afe58fb, end of retail, a cold first visit): the four boot
 * packs moved at ~1 MB/s, then the art step took 32.6 s for 36 small objects fired at once. A cold
 * Cloudflare edge costs ~0.5 s from the US (all MISS: TTFB median 134 ms), so the time went
 * outside our code; the telemetry could not say whether to an HTTP/1.1 connection (6 per host),
 * a far edge, an inspecting proxy or packet loss.
 *
 * Drives the real BootNetTiming, DatStore / openStreamingDats over a fake bucket with a fake
 * Resource Timing source fed by the fetcher, the real PreworldReporter and the bridge's real
 * sanitizer. A warm boot (nothing downloaded) must report exactly what it did before.
 */
import { describe, expect, it } from 'vitest';
import {
  BOOT_NET_GROUPS, BOOT_NET_KEYS, BOOT_NET_MAX, type ResourceTimingLike, browserResourceTiming, summarizeBootNet, summarizeNetGroup,
} from '../packages/renderer/src/dat/streaming/BootNetTiming.js';
import { MemoryObjectCache } from '../packages/renderer/src/dat/streaming/ObjectCache.js';
import { openStreamingDats } from '../packages/renderer/src/dat/streaming/StreamingDats.js';
import { PreworldReporter, BOOT_STREAM_PHASE_KEYS, BOOT_SLOW_MS, type PreworldEvent, type PreworldScreen } from '../packages/renderer/src/telemetry/PreworldReporter.js';
import {
  sanitizeClientPreworld, CLIENT_PREWORLD_MAX_BODY, BOOT_NET_GROUPS as BRIDGE_NET_GROUPS, BOOT_NET_KEYS as BRIDGE_NET_KEYS,
} from '../services/ws-tcp-bridge/src/clientPreworld.js';
import { FakeBucket, buildManifest, buildPack, type Obj } from './_harness/datSet.js';

const enc = (s: string) => new TextEncoder().encode(s);
const BASE = 'https://dats.test';
const POINTER_URL = `${BASE}/v1/sets/test-set.json`;

const entry = (p: Partial<ResourceTimingLike> & { name?: string }): ResourceTimingLike => ({
  name: `${BASE}/v1/o/x`, startTime: 0, requestStart: 0, responseStart: 0, responseEnd: 0, connectStart: 0, connectEnd: 0, nextHopProtocol: '', ...p,
});

describe('summarizeNetGroup', () => {
  it('HTTP/1.1 with Timing-Allow-Origin: 36 objects fired at once go on the wire 6 at a time', () => {
    // Each wave of 6 waits for the previous one: the page has 36 in flight, the wire 6.
    const es = Array.from({ length: 36 }, (_, i) => {
      const wave = Math.floor(i / 6);
      const req = 100 + wave * 1000;
      return entry({
        name: `${BASE}/v1/o/${i}`, startTime: 50, requestStart: req, responseStart: req + 300, responseEnd: req + 900,
        connectStart: i < 6 ? 60 : req, connectEnd: i < 6 ? 90 : req, nextHopProtocol: 'http/1.1',
      });
    });
    const g = summarizeNetGroup(es, 36);
    expect(g).toEqual({
      objs: 36, n: 36, h1: 36, h2: 0, h3: 0, unk: 0, timed: 36, ttfbMed: 300, ttfbMax: 300,
      totMed: Math.round(((100 + 2 * 1000 + 900 - 50) + (100 + 3 * 1000 + 900 - 50)) / 2), totMax: 100 + 5 * 1000 + 900 - 50,
      overlap: 36, wireOverlap: 6, reused: 30,
    });
  });

  it('h2 / h3 / unknown protocols are counted apart; ttfb takes the median and the max', () => {
    const g = summarizeNetGroup([
      entry({ startTime: 0, requestStart: 1, responseStart: 11, responseEnd: 20, nextHopProtocol: 'h2' }),
      entry({ startTime: 0, requestStart: 1, responseStart: 31, responseEnd: 40, nextHopProtocol: 'h3' }),
      entry({ startTime: 0, requestStart: 1, responseStart: 351, responseEnd: 400, nextHopProtocol: 'h2' }),
      entry({ startTime: 0, requestStart: 1, responseStart: 2, responseEnd: 5, nextHopProtocol: 'spdy/3' }),
    ], 4);
    expect(g).toMatchObject({ h1: 0, h2: 2, h3: 1, unk: 1, timed: 4, ttfbMed: 20, ttfbMax: 350, totMed: 30, totMax: 400, overlap: 4, wireOverlap: 4, reused: 4 });
  });

  it('without Timing-Allow-Origin (cross-origin zeros): count, totals and overlap still read; ttfb / reuse are 0 and timed says so', () => {
    const es = [0, 10, 20].map((s, i) => entry({ name: `${BASE}/v1/o/${i}`, startTime: s, responseEnd: s + 1000 }));
    expect(summarizeNetGroup(es, 3)).toEqual({
      objs: 3, n: 3, h1: 0, h2: 0, h3: 0, unk: 3, timed: 0, ttfbMed: 0, ttfbMax: 0, totMed: 1000, totMax: 1000, overlap: 3, wireOverlap: 0, reused: 0,
    });
  });

  it('back-to-back requests do not overlap; values are bounded integers', () => {
    const g = summarizeNetGroup([
      entry({ startTime: 0, responseEnd: 10.4 }),
      entry({ startTime: 10.4, responseEnd: 1e12 }),
    ], 1e12);
    expect(g.overlap).toBe(1);
    expect(g.totMax).toBe(BOOT_NET_MAX);
    expect(g.objs).toBe(BOOT_NET_MAX);
    for (const k of BOOT_NET_KEYS) expect(Number.isInteger(g[k])).toBe(true);
  });
});

describe('summarizeBootNet', () => {
  const a = `${BASE}/v1/o/aa`, b = `${BASE}/v1/o/bb`;
  it('matches each group by its own URLs, from the set\'s start; a group with nothing is left out', () => {
    const es = [
      entry({ name: a, startTime: 100, responseEnd: 200, nextHopProtocol: 'h2' }),
      entry({ name: a, startTime: 5, responseEnd: 50 }), // an earlier set's fetch of the same object
      entry({ name: b, startTime: 300, responseEnd: 900 }),
      entry({ name: `${BASE}/v1/sets/test-set.json`, startTime: 100, responseEnd: 110 }), // the pointer
      entry({ name: 'https://playwebac.com/assets/main.js', startTime: 100, responseEnd: 120 }),
    ];
    const s = summarizeBootNet(es, { packs: { urls: new Set([a]), objs: 1 }, art: { urls: new Set([b]), objs: 1 } }, 60)!;
    expect(s.packs).toMatchObject({ objs: 1, n: 1, h2: 1, totMax: 100 });
    expect(s.art).toMatchObject({ objs: 1, n: 1, unk: 1, totMax: 600 });
    expect(summarizeBootNet(es, { packs: { urls: new Set([a]), objs: 1 }, art: { urls: new Set(), objs: 0 } }, 60)).not.toHaveProperty('art');
  });

  it('a warm boot (nothing sent to the network, nothing matched) has no summary', () => {
    expect(summarizeBootNet([], { packs: { urls: new Set([a]), objs: 0 }, art: { urls: new Set(), objs: 0 } }, 0)).toBeNull();
  });

  it('objects we fetched with no entry to match (no Resource Timing) still say how many', () => {
    expect(summarizeBootNet([], { packs: { urls: new Set([a]), objs: 4 } }, 0)!.packs).toMatchObject({ objs: 4, n: 0, overlap: 0 });
  });
});

describe('browserResourceTiming', () => {
  it('keeps entries under the prefix from the observer and the timeline, once each; takeRecords flushes; stop disconnects', () => {
    const timeline: unknown[] = [entry({ name: `${BASE}/v1/o/1`, startTime: 1 }), entry({ name: 'https://other/x', startTime: 1 })];
    let cb: ((l: { getEntries(): unknown[] }) => void) | null = null;
    let queued: unknown[] = [];
    let observed: object | null = null;
    let disconnected = false;
    class FakeObserver {
      constructor(f: (l: { getEntries(): unknown[] }) => void) { cb = f; }
      observe(o: object) { observed = o; }
      takeRecords() { const q = queued; queued = []; return q; }
      disconnect() { disconnected = true; }
    }
    const src = browserResourceTiming(`${BASE}/`, { getEntriesByType: (t) => (t === 'resource' ? timeline : []) }, FakeObserver)!;
    expect(observed).toEqual({ type: 'resource', buffered: true });
    cb!({ getEntries: () => [timeline[0], entry({ name: `${BASE}/v1/o/2`, startTime: 2 })] }); // past a full timeline buffer
    queued = [entry({ name: `${BASE}/v1/o/3`, startTime: 3 })];
    expect(src.take().map((e) => e.name).sort()).toEqual([`${BASE}/v1/o/1`, `${BASE}/v1/o/2`, `${BASE}/v1/o/3`]);
    src.stop();
    expect(disconnected).toBe(true);
  });

  it('null without a performance timeline; an observer that throws falls back to the timeline', () => {
    expect(browserResourceTiming(`${BASE}/`, {}, undefined)).toBeNull();
    class Throws { constructor() { throw new Error('no'); } observe() {} takeRecords() { return []; } disconnect() {} }
    const src = browserResourceTiming(`${BASE}/`, { getEntriesByType: () => [entry({ name: `${BASE}/v1/o/1` })] }, Throws as never)!;
    expect(src.take()).toHaveLength(1);
  });
});

function makeSet() {
  const bucket = new FakeBucket();
  const pack = (files: Array<[number, string]>) => ({ ...bucket.put(buildPack(files.map(([id, s]) => ({ id, data: enc(s) })))), files: files.length });
  const packs = {
    boot: pack([[0x06000100, 'boot-texture']]),
    local: pack([[0x23000001, 'strings']]),
    skeleton: pack([[0x02000001, 'setup']]),
    world: pack([[0x06000200, 'world-texture']]),
    terrain: pack([[0xA9B4FFFF, 'land-a9b4']]),
  };
  const role = { boot: 1, world: 2, skeleton: 3, terrain: 4, local: 5 } as const;
  const manifest = bucket.put(buildManifest({
    leaves: { portal: [], highres: [] },
    packs: (Object.entries(packs) as Array<[keyof typeof role, Obj & { files: number }]>).map(([r, p]) => ({ role: role[r], ...p })),
    bundles: [],
  }));
  const pointer = {
    format: 1, set: 'test-set', iterations: { portal: 2072, cell: 982, highres: 497, local: 994 },
    manifest: { key: `v1/o/${manifest.hash}`, hash: manifest.hash, size: manifest.size, gzSize: manifest.gzSize },
    packs: Object.fromEntries(Object.entries(packs).map(([r, p]) => [r, { key: `v1/o/${p.hash}`, size: p.size, gzSize: p.gzSize, files: p.files }])),
  };
  return { bucket, pointer, packs, manifest };
}

/** A fetcher that leaves a Resource Timing entry per request (h2, TAO passed), and the source that reads them. */
function timedFetch(bucket: FakeBucket) {
  const entries: ResourceTimingLike[] = [];
  let stopped = 0;
  const fetchObject = async (url: string): Promise<Uint8Array> => {
    const startTime = performance.now();
    const bytes = await bucket.fetch(url);
    const end = performance.now() + 1;
    entries.push(entry({ name: url, startTime, requestStart: startTime + 0.2, responseStart: startTime + 0.6, responseEnd: end, connectStart: startTime + 0.2, connectEnd: startTime + 0.2, nextHopProtocol: 'h2' }));
    return bytes;
  };
  const prefixes: string[] = [];
  const resourceTiming = (prefix: string) => {
    prefixes.push(prefix);
    return { take: () => [...entries, entry({ name: `${BASE}/v1/sets/test-set.json`, startTime: performance.now() })], stop: () => { stopped++; } };
  };
  return { fetchObject, resourceTiming, entries, prefixes, get stopped() { return stopped; } };
}

describe('openStreamingDats: bootReport.net', () => {
  it('cold: the manifest + boot packs, matched by URL; no art group when no art went to the network; the source is stopped', async () => {
    const set = makeSet();
    const t = timedFetch(set.bucket);
    const s = await openStreamingDats({
      pointerUrl: POINTER_URL, fetchPointer: async () => JSON.parse(JSON.stringify(set.pointer)),
      fetchObject: t.fetchObject, cache: new MemoryObjectCache(), resourceTiming: t.resourceTiming,
    });
    expect(t.prefixes).toEqual([`${BASE}/`]);
    expect(t.stopped).toBe(1);
    const net = s.bootReport.net!;
    expect(Object.keys(net)).toEqual(['packs']);
    expect(net.packs).toMatchObject({ objs: 4, n: 4, h2: 4, h1: 0, unk: 0, timed: 4, reused: 4 });
    expect(net.packs!.overlap).toBeGreaterThanOrEqual(1);
    for (const k of BOOT_NET_KEYS) expect(Number.isInteger(net.packs![k])).toBe(true);
    // The world / terrain packs start after the report: not in the boot's group even once they land.
    await s.worldPacks;
    expect(s.bootReport.net!.packs!.n).toBe(4);
  });

  it('warm: no network, so the report has no net field (unchanged)', async () => {
    const set = makeSet();
    const cache = new MemoryObjectCache();
    const cold = await openStreamingDats({
      pointerUrl: POINTER_URL, fetchPointer: async () => JSON.parse(JSON.stringify(set.pointer)), fetchObject: set.bucket.fetch, cache,
      resourceTiming: () => null,
    });
    await cold.worldPacks;
    await new Promise((r) => setTimeout(r, 0));
    expect(cold.bootReport).not.toHaveProperty('net'); // no Resource Timing: nothing to say
    const t = timedFetch(set.bucket);
    const warm = await openStreamingDats({
      pointerUrl: POINTER_URL, fetchPointer: async () => JSON.parse(JSON.stringify(set.pointer)),
      fetchObject: async () => { throw new Error('network used on a warm profile'); }, cache, resourceTiming: t.resourceTiming,
    });
    expect(warm.store.stats.netObjects).toBe(0);
    expect(warm.bootReport).not.toHaveProperty('net');
    expect(Object.keys(warm.bootReport).sort()).toEqual(['cacheBytes', 'cacheObjects', 'ms', 'netBytes', 'netObjects', 'phases', 'preWorldArtFiles', 'worldCacheMs', 'worldCached']);
  });
});

describe('PreworldReporter + bridge: stream[].net', () => {
  function harness() {
    const sent: PreworldEvent[] = [];
    const clock = { t: 1000 };
    const state: { screen: PreworldScreen } = { screen: 'boot' };
    const r = new PreworldReporter({
      endpoint: 'https://bridge.example/client-preworld', build: 'abc1234', era: () => 'eor', server: () => null,
      screen: () => state.screen, now: () => clock.t, trace: 'feedc0de12345678',
      send: (_url, raw) => sent.push(JSON.parse(raw) as PreworldEvent),
    });
    const ticks: Array<() => void> = [];
    r.install({ addEventListener: () => undefined, setInterval: (f: () => void) => { ticks.push(f); return 1; } } as never,
      { visibilityState: 'visible', addEventListener: () => undefined } as never);
    const advance = (ms: number) => { for (let i = 0; i < ms; i += 1000) { clock.t += Math.min(1000, ms - i); ticks.forEach((f) => f()); } };
    return { r, sent, state, advance };
  }
  const group = (base: number) => Object.fromEntries(BOOT_NET_KEYS.map((k, i) => [k, base + i + 0.4]));
  const report = { netBytes: 10_631_321, netObjects: 40, cacheBytes: 0, cacheObjects: 0, preWorldArtFiles: 193, ms: 49_000, worldCached: false, worldCacheMs: 0 };
  const doneOf = (h: ReturnType<typeof harness>) => {
    h.advance(BOOT_SLOW_MS);
    h.state.screen = 'server-select';
    h.advance(1000);
    return h.sent.find((e) => e.outcome === 'boot_done')!;
  };

  it('both lists name the same groups and keys', () => {
    expect([...BRIDGE_NET_GROUPS]).toEqual([...BOOT_NET_GROUPS]);
    expect([...BRIDGE_NET_KEYS]).toEqual([...BOOT_NET_KEYS]);
  });

  it('boot_done carries net rounded; a group with a non-number or a missing key, unknown groups and keys never leave the page; the bridge keeps it whole', () => {
    const h = harness();
    h.r.bootStage('patch_download');
    h.r.bootStream('all', { ...report, net: { packs: group(10), art: { ...group(100), ttfbMed: 'slow' }, url: { n: 1 }, extra: 5 } });
    const done = doneOf(h);
    const net = done.stream![0].net!;
    expect(Object.keys(net)).toEqual(['packs']);
    expect(net.packs).toEqual(Object.fromEntries(BOOT_NET_KEYS.map((k, i) => [k, 10 + i])));
    expect(sanitizeClientPreworld(done)).toEqual(done);
    // The bridge drops a group a client should never send, keeping the entry.
    const bad = sanitizeClientPreworld({ ...done, stream: [{ ...done.stream![0], net: { packs: { ...net.packs, n: -1 }, art: { ...net.packs, host: 'x' } } }] })!;
    expect(bad.stream![0].net).toEqual({ art: net.packs });
    expect(sanitizeClientPreworld({ ...done, stream: [{ ...done.stream![0], net: 'h1' }] })!.stream![0]).not.toHaveProperty('net');
    expect(sanitizeClientPreworld({ ...done, stream: [{ ...done.stream![0], net: { packs: { ...net.packs, totMax: 1.5 } } }] })!.stream![0]).not.toHaveProperty('net');
  });

  it('a report without net (a warm boot) sends what it did before', () => {
    const h = harness();
    h.r.bootStream('all', report);
    const s = doneOf(h).stream![0];
    expect(s).not.toHaveProperty('net');
    expect(Object.keys(s).sort()).toEqual(['cacheBytes', 'cacheObjects', 'ms', 'netBytes', 'scope', 'worldCacheMs', 'worldCached']);
  });

  it('two sets with every phase and every net field at its bound still fit the route body', () => {
    const h = harness();
    const big = Object.fromEntries(BOOT_STREAM_PHASE_KEYS.map((k) => [k, 1e12]));
    const bigNet = { packs: group(1e12), art: group(1e12) };
    const full = { ...report, netBytes: 1e12, cacheBytes: 1e12, cacheObjects: 1e12, ms: 1e12, worldCacheMs: 1e12, phases: big, net: bigNet };
    h.r.bootStream('interface', full);
    h.r.bootStream('world', full);
    h.r.bootCache('partial');
    h.r.capabilityIssues(['webgl2', 'websocket', 'memory', 'pointer', 'software_gpu']);
    const done = doneOf(h);
    expect(done.stream).toHaveLength(2);
    expect(done.stream![0].net!.art!.totMax).toBe(BOOT_NET_MAX);
    const bytes = new TextEncoder().encode(JSON.stringify(done)).byteLength;
    expect(bytes).toBeLessThan(CLIENT_PREWORLD_MAX_BODY);
    expect(sanitizeClientPreworld(done)).toEqual(done);
  });
});
