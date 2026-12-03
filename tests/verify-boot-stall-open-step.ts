/**
 * OBS.boot-stall-open-step — a boot screen left while a streamed set is still
 * opening says which step that set was in.
 *
 * Prod trace c1c8793ff38c08ec (AC1999, warm cache, build 1f0cd507076a): a
 * boot-screen page_left at patch_download after 10.7 s whose `stream` held
 * only the interface set. The world set never finished, and the report could
 * not say where it was: a set's stats appeared only once its open resolved.
 * Now every still-opening set rides beside `stream` as `streamOpen`: its
 * scope, its step (DatStore.open's pointer / manifest / packs, then
 * openStreamingDats' split / art / has / world_cache), ms since its boot
 * began and the pointer attempts started (1 = the first is still in flight).
 * Reports where every set has finished are unchanged.
 */
import { describe, expect, it } from 'vitest';
import { DATSTORE_OPEN_STEPS, DatStore, fetchPointerRetried } from '../packages/renderer/src/dat/streaming/DatStore.js';
import { MemoryObjectCache } from '../packages/renderer/src/dat/streaming/ObjectCache.js';
import { STREAM_OPEN_STEPS, openStreamingDats } from '../packages/renderer/src/dat/streaming/StreamingDats.js';
import type { BootWatchEnv } from '../packages/renderer/src/dat/streaming/BootWatch.js';
import {
  BOOT_OPEN_SCOPES, BOOT_STAGES, BOOT_STREAM_SCOPES, BOOT_STREAM_STEPS, PreworldReporter, type PreworldEvent, type PreworldScreen,
} from '../packages/renderer/src/telemetry/PreworldReporter.js';
import {
  BOOT_OPEN_SCOPES as BRIDGE_OPEN_SCOPES, BOOT_STAGES as BRIDGE_BOOT_STAGES, BOOT_STREAM_STEPS as BRIDGE_STREAM_STEPS,
  CLIENT_PREWORLD_MAX_BODY, sanitizeClientPreworld, streamOpenField,
} from '../services/ws-tcp-bridge/src/clientPreworld.js';
import { DAT_ROLES, eraProfile } from '../packages/renderer/src/era/EraProfiles.js';
import { eraDatProbesWith, headLooksLikeDat, planEraDats, type ProbeFetch } from '../packages/renderer/src/era/EraBoot.js';
import { resolveRuntimeConfig } from '../packages/renderer/src/config/RuntimeConfig.js';
import { resolveBridgeConfig } from '../services/ws-tcp-bridge/src/bridgeUtil.js';
import { createBridgeServer } from '../services/ws-tcp-bridge/src/server.js';
import { FakeBucket, buildManifest, buildPack, type Obj } from './_harness/datSet.js';

const enc = (s: string) => new TextEncoder().encode(s);
const BASE = 'https://dats.test';
const POINTER_URL = `${BASE}/v1/sets/test-set.json`;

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
  return { bucket, pointer, packs };
}
const pointerOf = (set: ReturnType<typeof makeSet>) => async () => JSON.parse(JSON.stringify(set.pointer));
const watchEnv = (): BootWatchEnv => ({
  now: () => 0, setInterval: () => 1, clearInterval: () => undefined,
  doc: { visibilityState: 'visible', addEventListener: () => undefined, removeEventListener: () => undefined },
});
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('the open steps are exposed as they start', () => {
  it('fetchPointerRetried names each attempt as it starts (a stall on attempt 1 vs a retry)', async () => {
    const attempts: number[] = [];
    let calls = 0;
    const got = await fetchPointerRetried(POINTER_URL, () => {
      calls++;
      return calls === 1 ? new Promise(() => { /* never answers */ }) : Promise.resolve({ format: 1 });
    }, 3, 20, (n) => attempts.push(n));
    expect(attempts).toEqual([1, 2]);
    expect(got.tries).toBe(2);
    // A throwing hook never breaks the fetch.
    const ok = await fetchPointerRetried(POINTER_URL, async () => ({ format: 1 }), 3, 1000, () => { throw new Error('hook'); });
    expect(ok.tries).toBe(1);
  });

  it('DatStore.open: pointer (each attempt, while it is in flight), then manifest, then packs', async () => {
    const set = makeSet();
    const steps: Array<[string, number]> = [];
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let calls = 0;
    const opening = DatStore.open({
      pointerUrl: POINTER_URL,
      pointerTimeoutMs: 30,
      fetchPointer: async () => { calls++; if (calls === 1) await new Promise(() => { /* stalls: timed out */ }); await held; return JSON.parse(JSON.stringify(set.pointer)); },
      fetchObject: set.bucket.fetch,
      cache: new MemoryObjectCache(),
      packs: ['boot', 'local', 'skeleton'],
      onOpenStep: (step, tries) => steps.push([step, tries]),
    });
    await tick();
    expect(steps).toEqual([['pointer', 1]]); // the first attempt is still in flight
    for (let i = 0; i < 100 && steps.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(steps).toEqual([['pointer', 1], ['pointer', 2]]); // timed out, backed off, tried again
    release();
    const store = await opening;
    expect(steps).toEqual([['pointer', 1], ['pointer', 2], ['manifest', 2], ['packs', 2]]);
    expect(store.openTimings.pointerTries).toBe(2);
  });

  it('openStreamingDats: DatStore.open\'s steps, then split / art / has, and world_cache only on a warm profile', async () => {
    const set = makeSet();
    const cache = new MemoryObjectCache();
    const steps: Array<[string, number]> = [];
    const open = (fetchObject: (url: string) => Promise<Uint8Array>) => openStreamingDats({
      pointerUrl: POINTER_URL, fetchPointer: pointerOf(set), fetchObject, cache, watchEnv: watchEnv(),
      onOpenStep: (step, tries) => steps.push([step, tries]),
    });
    const cold = await open((url) => set.bucket.fetch(url));
    expect(steps).toEqual([['pointer', 1], ['manifest', 1], ['packs', 1], ['split', 1], ['art', 1], ['has', 1]]);
    await cold.worldPacks;
    await tick(); // cache writes are fire-and-forget
    steps.length = 0;
    await open(async () => { throw new Error('network used on a warm profile'); });
    expect(steps.map(([s]) => s)).toEqual(['pointer', 'manifest', 'packs', 'split', 'art', 'has', 'world_cache']);
  });

  it('the renderer, the reporter and the bridge name the same steps and scopes, in order', () => {
    expect([...STREAM_OPEN_STEPS].slice(0, DATSTORE_OPEN_STEPS.length)).toEqual([...DATSTORE_OPEN_STEPS]);
    expect([...BOOT_STREAM_STEPS]).toEqual([...STREAM_OPEN_STEPS, 'probe', 'download']);
    expect([...BRIDGE_STREAM_STEPS]).toEqual([...BOOT_STREAM_STEPS]);
    expect([...BOOT_OPEN_SCOPES]).toEqual([...BOOT_STREAM_SCOPES, ...DAT_ROLES]);
    expect([...BRIDGE_OPEN_SCOPES]).toEqual([...BOOT_OPEN_SCOPES]);
    expect([...BRIDGE_BOOT_STAGES]).toEqual([...BOOT_STAGES]);
    expect(BOOT_STAGES.indexOf('patch_restore')).toBe(BOOT_STAGES.indexOf('dat_parse') + 1);
    expect(BOOT_STAGES.indexOf('sky_art')).toBe(BOOT_STAGES.indexOf('world_init') + 1);
  });
});

describe('PreworldReporter: sets still opening ride beside stream', () => {
  function harness() {
    const sent: PreworldEvent[] = [];
    const clock = { t: 1000 };
    const state: { screen: PreworldScreen } = { screen: 'boot' };
    const r = new PreworldReporter({
      endpoint: 'https://bridge.example/client-preworld', build: 'abc1234', era: () => 'ac1999-retail', server: () => null,
      screen: () => state.screen, now: () => clock.t, trace: 'feedc0de12345678',
      send: (_url, raw) => sent.push(JSON.parse(raw) as PreworldEvent),
    });
    return { r, sent, state, clock };
  }
  const iface = { netBytes: 0, netObjects: 0, cacheBytes: 9_000_000, cacheObjects: 80, preWorldArtFiles: 80, ms: 633, worldCached: false, worldCacheMs: 0, phases: { pointerMs: 336, pointerTries: 1 } };

  it('the prod shape: interface done, world stuck on its first pointer attempt; page_left names it (and the bridge keeps it)', () => {
    const h = harness();
    h.r.bootStage('patch_download');
    h.r.bootStreamStep('world', 'pointer', 0); // bootStreamedDats starts the set
    h.r.bootStreamStep('interface', 'pointer', 0);
    h.r.bootStreamStep('world', 'pointer', 1);
    h.r.bootStreamStep('interface', 'pointer', 1);
    h.clock.t += 400;
    h.r.bootStreamStep('interface', 'manifest', 1);
    h.r.bootStreamStep('interface', 'packs', 1);
    h.clock.t += 233;
    h.r.bootStream('interface', iface);
    h.clock.t += 10_066;
    h.r.pageLeft();
    const ev = h.sent.find((e) => e.outcome === 'page_left')!;
    expect(ev.stage).toBe('patch_download');
    expect(ev.stream!.map((s) => s.scope)).toEqual(['interface']);
    expect(ev.streamOpen).toEqual([{ scope: 'world', step: 'pointer', ms: 10_699, pointerTries: 1 }]);
    // No URL, host or set name anywhere in the new field.
    expect(JSON.stringify(ev.streamOpen)).not.toMatch(/https?:|\/|\./);
    expect(sanitizeClientPreworld(ev)).toEqual(ev);
  });

  it('a single set (end of retail / Dark Majesty) still opening is reported the same way, with no stream yet', () => {
    const h = harness();
    h.r.bootStreamStep('all', 'pointer', 0);
    h.r.bootStreamStep('all', 'pointer', 1);
    h.clock.t += 8000;
    h.r.bootStreamStep('all', 'pointer', 2); // the first attempt timed out
    h.clock.t += 3000;
    h.r.bootStreamStep('all', 'manifest', 2);
    h.clock.t += 500;
    h.r.pageHidden();
    const ev = h.sent.find((e) => e.outcome === 'page_hidden')!;
    expect(ev).not.toHaveProperty('stream');
    expect(ev.streamOpen).toEqual([{ scope: 'all', step: 'manifest', ms: 11_500, pointerTries: 2 }]);
    expect(sanitizeClientPreworld(ev)).toEqual(ev);
  });

  it('every set finished: the report is exactly what it was (no streamOpen)', () => {
    const a = harness();
    const b = harness();
    for (const h of [a, b]) h.r.bootStage('patch_download');
    // a went through the steps; b reported only the finished set (the old path).
    a.r.bootStreamStep('all', 'pointer', 1);
    a.r.bootStreamStep('all', 'world_cache', 1);
    for (const h of [a, b]) { h.r.bootStream('all', { ...iface, worldCached: true, worldCacheMs: 120 }); h.clock.t += 5000; h.r.pageLeft(); }
    expect(a.sent).toHaveLength(1);
    expect(a.sent[0]).not.toHaveProperty('streamOpen');
    const { eid: _ea, ...sa } = a.sent[0] as PreworldEvent & { eid?: string };
    const { eid: _eb, ...sb } = b.sent[0] as PreworldEvent & { eid?: string };
    expect(sa).toEqual(sb); // the event id is random per event
  });

  it('off the boot screen (no stream on the event) there is no streamOpen either; unknown scopes and steps are dropped', () => {
    const h = harness();
    h.r.bootStreamStep('world', 'pointer', 1);
    h.r.bootStreamStep('elsewhere', 'pointer', 1);
    h.r.bootStreamStep('world', 'https://dats.example/v1/sets/x.json', 1);
    h.state.screen = 'server-select';
    h.r.pageHidden();
    expect(h.sent[0].screen).toBe('server-select');
    expect(h.sent[0]).not.toHaveProperty('streamOpen');
    h.state.screen = 'boot';
    h.r.pageLeft();
    expect(h.sent[1].streamOpen).toEqual([{ scope: 'world', step: 'pointer', ms: 0, pointerTries: 1 }]);
  });

  it('two finished sets and two still opening fit the route body', () => {
    const h = harness();
    h.r.bootStreamStep('interface', 'world_cache', 1e9);
    h.r.bootStreamStep('all', 'world_cache', 1e9);
    h.r.bootStream('interface', { ...iface, netBytes: 1e12, cacheBytes: 1e12, cacheObjects: 1e12, ms: 1e12 });
    h.r.bootStream('world', { ...iface, netBytes: 1e12, cacheBytes: 1e12, cacheObjects: 1e12, ms: 1e12 });
    h.clock.t += 1e12;
    h.r.pageLeft();
    const ev = h.sent[0];
    expect(ev.streamOpen).toHaveLength(1); // bootStream ended interface's; 'all' remains
    expect(ev.streamOpen![0].pointerTries).toBe(100);
    expect(new TextEncoder().encode(JSON.stringify({ ...ev, streamOpen: [ev.streamOpen![0], { ...ev.streamOpen![0], scope: 'world' }] })).byteLength).toBeLessThan(CLIENT_PREWORLD_MAX_BODY);
  });
});

describe('the bridge: streamOpen', () => {
  it('keeps known scopes and steps with in-bounds numbers; drops anything else whole; one per scope, at most two', () => {
    expect(streamOpenField(undefined)).toEqual({});
    expect(streamOpenField([
      { scope: 'world', step: 'pointer', ms: 10_699, pointerTries: 1, url: 'https://dats.example/v1/sets/x.json' },
      { scope: 'world', step: 'packs', ms: 5, pointerTries: 1 }, // a second entry for the scope
      { scope: 'interface', step: 'download-from:dats.example', ms: 5, pointerTries: 1 },
      { scope: 'interface', step: 'art', ms: -1, pointerTries: 1 },
      { scope: 'interface', step: 'art', ms: 5, pointerTries: 101 },
      { scope: 'interface', step: 'art', ms: 1.5, pointerTries: 1 },
      { scope: 'nope', step: 'art', ms: 5, pointerTries: 1 },
      { scope: 'all', step: 'has', ms: 7, pointerTries: 4 },
      { scope: 'interface', step: 'split', ms: 9, pointerTries: 1 },
      { scope: 'https://dats.example/client_cell_1.dat', step: 'download', ms: 9, pointerTries: 0 },
      { scope: 'cell', step: 'download', ms: 9, pointerTries: 0 },
    ])).toEqual({ streamOpen: [
      { scope: 'world', step: 'pointer', ms: 10_699, pointerTries: 1 }, { scope: 'all', step: 'has', ms: 7, pointerTries: 4 },
      { scope: 'interface', step: 'split', ms: 9, pointerTries: 1 }, { scope: 'cell', step: 'download', ms: 9, pointerTries: 0 },
    ] });
    // Every set scope and DAT role at once is the most kept.
    const all = BOOT_OPEN_SCOPES.map((scope) => ({ scope, step: 'download', ms: 1, pointerTries: 0 }));
    expect(streamOpenField([...all, ...all]).streamOpen).toHaveLength(BOOT_OPEN_SCOPES.length);
  });

  it('a page_left with a set still opening reaches the client_preworld log line', async () => {
    const body = {
      outcome: 'page_left', era: 'ac1999-retail', server: null, trace: 'feedc0de12345678', build: 'abc1234', screen: 'boot', step: null,
      code: null, table: null, token: null, count: null, pageMs: 11_000, screenMs: 10_699, sinceLoginMs: null, sinceEnterMs: null,
      stage: 'patch_download', progress: 100, doneKB: 10, totalKB: 10, cache: 'warm', caps: [],
      streamOpen: [{ scope: 'world', step: 'pointer', ms: 10_699, pointerTries: 1 }],
    };
    const c = resolveBridgeConfig([], { BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none' });
    c.wsPort = 0;
    const lines: Array<[string, string, Record<string, unknown>]> = [];
    const bridge = createBridgeServer(c, { log: (level, event, fields) => { lines.push([level, event, fields ?? {}]); } });
    const port = await bridge.listen();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/client-preworld`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'text/plain' } });
      expect(res.status).toBe(204);
      const line = lines.find((l) => l[1] === 'client_preworld')!;
      expect(line[2]).toMatchObject({ outcome: 'page_left', stage: 'patch_download', streamOpen: [{ scope: 'world', step: 'pointer', ms: 10_699, pointerTries: 1 }] });
    } finally {
      await bridge.shutdown();
    }
  });
});

describe('era stage: the hosted-file probes are time-limited and named by role', () => {
  const datHead = (): Pick<Response, 'ok' | 'headers'> => ({ ok: true, headers: new Headers({ 'content-type': 'application/octet-stream', 'content-length': '900000000' }) });

  it('a HEAD that never answers is aborted at the limit and reads as a failed probe (false), like a network error', async () => {
    const signals: AbortSignal[] = [];
    const never: ProbeFetch = (_u, init) => { if (init.signal) signals.push(init.signal); return new Promise(() => { /* never answers */ }); };
    const t0 = Date.now();
    expect(await headLooksLikeDat('/sets/ac1999-retail/portal.dat', { fetchFn: never, timeoutMs: 25 })).toBe(false);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(true);
    expect(await headLooksLikeDat('/x', { fetchFn: async () => { throw new TypeError('Failed to fetch'); } })).toBe(false);
    expect(await headLooksLikeDat('/x', { fetchFn: async () => datHead() })).toBe(true);
  });

  it('planEraDats with stalled probes ends exactly as with failed ones, and each probe is named by its role while in flight', async () => {
    const p = eraProfile('ac1999-retail')!;
    const cfg = resolveRuntimeConfig(null, '');
    const events: Array<[string, boolean]> = [];
    const stalled = await planEraDats(p, cfg, eraDatProbesWith({
      fetchFn: () => new Promise(() => { /* never answers */ }), timeoutMs: 20,
      onProbe: (role, running) => events.push([role, running]),
    }));
    const failed = await planEraDats(p, cfg, { headOk: async () => false });
    expect(stalled).toEqual(failed);
    expect(stalled).toMatchObject({ missing: ['worldPortal', 'cell'] });
    // Every start has its end, and only closed-list roles are named.
    for (const role of ['worldPortal', 'cell']) {
      const mine = events.filter(([r]) => r === role).map(([, run]) => run);
      expect(mine.length).toBeGreaterThan(0);
      expect(mine.filter((x) => x).length).toBe(mine.filter((x) => !x).length);
    }
    for (const [r] of events) expect(DAT_ROLES).toContain(r);
    // Hosted: the same plan as a plain probe gives.
    const ok = await planEraDats(p, cfg, eraDatProbesWith({ fetchFn: async () => datHead() }));
    expect(ok).toEqual(await planEraDats(p, cfg, { headOk: async () => true }));
  });

  it('the reporter: a stalled probe is a streamOpen entry by role (step probe); a settled one leaves nothing', () => {
    const sent: PreworldEvent[] = [];
    const clock = { t: 0 };
    const r = new PreworldReporter({
      endpoint: 'https://bridge.example/client-preworld', build: 'abc1234', era: () => 'ac1999-retail', server: () => null,
      screen: () => 'boot', now: () => clock.t, trace: 'feedc0de12345678', send: (_u, raw) => sent.push(JSON.parse(raw) as PreworldEvent),
    });
    r.bootStage('era');
    r.bootStreamStep('worldPortal', 'probe', 0);
    r.bootStreamStep('cell', 'probe', 0);
    r.bootStreamDone('cell');
    clock.t += 7000;
    r.pageHidden();
    expect(sent[0].stage).toBe('era');
    expect(sent[0].streamOpen).toEqual([{ scope: 'worldPortal', step: 'probe', ms: 7000, pointerTries: 0 }]);
    expect(sanitizeClientPreworld(sent[0])).toEqual(sent[0]);
    r.bootStreamDone('worldPortal');
    r.pageLeft();
    expect(sent[1]).not.toHaveProperty('streamOpen');
  });
});

describe('patch_download: whole-DAT loads named by role; patch_restore and sky_art stages', () => {
  function harness(era = 'classic-dereth') {
    const sent: PreworldEvent[] = [];
    const clock = { t: 0 };
    const state: { screen: PreworldScreen } = { screen: 'boot' };
    const r = new PreworldReporter({
      endpoint: 'https://bridge.example/client-preworld', build: 'abc1234', era: () => era, server: () => null,
      screen: () => state.screen, now: () => clock.t, trace: 'feedc0de12345678', send: (_u, raw) => sent.push(JSON.parse(raw) as PreworldEvent),
    });
    return { r, sent, clock, state };
  }

  it('a whole-DAT boot left mid-load names the DAT (cell), not a URL; the bridge keeps it', () => {
    const h = harness();
    h.r.bootStage('patch_download');
    h.r.bootStreamStep('portal', 'download', 0);
    h.clock.t += 3000;
    h.r.bootStreamDone('portal');
    h.r.bootStreamStep('cell', 'download', 0);
    h.clock.t += 4500;
    h.r.pageLeft();
    expect(h.sent[0].streamOpen).toEqual([{ scope: 'cell', step: 'download', ms: 4500, pointerTries: 0 }]);
    expect(sanitizeClientPreworld(h.sent[0])).toEqual(h.sent[0]);
  });

  it('a whole-DAT boot whose loads all finished reports exactly what it did before (no streamOpen)', () => {
    const a = harness();
    const b = harness();
    for (const h of [a, b]) h.r.bootStage('patch_download');
    for (const role of DAT_ROLES) { a.r.bootStreamStep(role, 'download', 0); a.r.bootStreamDone(role); }
    for (const h of [a, b]) { h.clock.t += 2000; h.r.bootStage('ui_init'); h.r.pageLeft(); }
    const { eid: _ea, ...sa } = a.sent[0] as PreworldEvent & { eid?: string };
    const { eid: _eb, ...sb } = b.sent[0] as PreworldEvent & { eid?: string };
    expect(sa).not.toHaveProperty('streamOpen');
    expect(sa).toEqual(sb);
  });

  it('patch_restore and sky_art are stages the bridge accepts; afterwards the stage is back where it was', () => {
    for (const stage of ['patch_restore', 'sky_art'] as const) {
      const h = harness('ac1999-retail');
      h.r.bootStage(stage === 'sky_art' ? 'world_init' : 'dat_parse');
      h.r.bootStage(stage);
      h.r.pageHidden();
      expect(h.sent[0].stage).toBe(stage);
      expect(sanitizeClientPreworld(h.sent[0])!.stage).toBe(stage);
      h.r.bootStage(stage === 'sky_art' ? 'world_init' : 'dat_parse');
      h.r.pageLeft();
      expect(h.sent[1].stage).toBe(stage === 'sky_art' ? 'world_init' : 'dat_parse');
    }
  });
});
