/**
 * PERF.p1-warm-timeline - RendererWarmup's debug-only timeline
 * (scene/WarmupTimeline.ts), CompileTrace's signature / ancestry details and
 * FirstDrawUploads.
 *
 * The timeline must change nothing the warm decides: the same scenarios run
 * with the debug gate off and on must produce the same compile calls (in the
 * same order), the same stats, phases and programs created on the stub GL.
 * With the gate off it must not exist at all (no record method runs).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as THREE from 'three';
import { RendererWarmup, PARALLEL_COMPILE_EXT, CATCH_UP_SCAN_TICKS, QUIET_MS, MAX_WAIT_MS } from '../packages/renderer/src/scene/RendererWarmup.js';
import { WarmupTimeline, ancestryKind, SERVER_OBJECT_KEY, STEPS, TOP_STEPS, type TimelineRecord } from '../packages/renderer/src/scene/WarmupTimeline.js';
import { CompileTrace } from '../packages/renderer/src/telemetry/MainThreadCost.js';
import { FirstDrawUploads } from '../packages/renderer/src/telemetry/FirstDrawUploads.js';
import { setDebugGlobalsEnabledForTest, exposeDebugGlobal } from '../packages/renderer/src/utils/debugGlobals.js';
import { createStubRenderer } from './_harness/stubGl.js';
import { applyRetailLighting, setCellLighting } from '../packages/renderer/src/models/RetailLighting.js';
import { markSharedMaterial } from '../packages/renderer/src/models/MaterialOwnership.js';
import { fadedMaterialVariant, PHYSICS_STATE_KEY } from '../packages/renderer/src/models/ObjectTranslucency.js';

afterEach(() => { setDebugGlobalsEnabledForTest(null); vi.restoreAllMocks(); });

const FRAME_MS = 500;

function tex(): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array(4), 1, 1);
  t.needsUpdate = true;
  return t;
}
function surface(p: THREE.MeshLambertMaterialParameters): THREE.MeshLambertMaterial {
  return markSharedMaterial(applyRetailLighting(new THREE.MeshLambertMaterial(p), 'object'));
}
function creature(name: string, materials: THREE.Material[]): THREE.Group {
  const root = new THREE.Group();
  root.name = name;
  root.userData[PHYSICS_STATE_KEY] = 0;
  materials.forEach((m, i) => {
    const part = new THREE.Group();
    part.name = `part_${i}`;
    part.add(new THREE.Mesh(new THREE.BoxGeometry(), m));
    root.add(part);
  });
  return root;
}

/** The warm-misses harness (real three on a stub GL, held scene compileAsync), plus a log of every compile call. */
function setup(opts: { sliced?: boolean; gate: boolean }) {
  setDebugGlobalsEnabledForTest(opts.gate);
  const clock = { ms: 0 };
  const { renderer, stub } = createStubRenderer(64, 64, { extensions: opts.sliced ? [] : [PARALLEL_COMPILE_EXT] });
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x808080, 10, 500);
  for (let i = 0; i < 2; i++) scene.add(new THREE.PointLight(0xffffff, 0, 10, 1));
  scene.add(new THREE.DirectionalLight(0xffffff, 1), new THREE.AmbientLight(0x404040));
  const camera = new THREE.PerspectiveCamera(55, 16 / 9, 0.1, 2000);
  camera.position.set(0, 2, 10);
  camera.updateMatrixWorld(true);
  const skin = surface({ map: tex(), side: THREE.DoubleSide });
  const cloth = surface({ map: tex(), side: THREE.FrontSide });
  const grocer = creature('grocer', [cloth, skin]);
  const player = creature('player', [cloth, skin]);
  const statue = new THREE.Mesh(new THREE.BoxGeometry(), surface({ map: tex(), side: THREE.BackSide }));
  statue.name = 'statue';
  scene.add(grocer, player, statue);
  scene.updateMatrixWorld(true);

  const calls: string[] = [];
  const names = (o: THREE.Object3D) => {
    const items = (o as unknown as { items?: THREE.Object3D[] }).items;
    if (items) return `[${items.map(x => x.name || x.parent?.parent?.name || x.type).join(',')}]`;
    return o === scene ? 'scene' : o.name || o.type;
  };
  const held: Array<() => void> = [];
  const compileAsync = renderer.compileAsync.bind(renderer);
  renderer.compileAsync = (s, c, t) => {
    calls.push(`compileAsync ${names(s)}`);
    const p = compileAsync(s, c, t);
    if (s !== scene) return p;
    return new Promise(res => { held.push(() => { void p.then(res); }); });
  };
  const compile = renderer.compile.bind(renderer);
  renderer.compile = (s, c, t) => { calls.push(`compile ${names(s)}`); return compile(s, c, t); };
  const render = renderer.render.bind(renderer);
  renderer.render = (s, c) => { calls.push(`render ${names(s)}`); render(s, c); };
  const initTexture = renderer.initTexture.bind(renderer);
  renderer.initTexture = (t) => { calls.push('initTexture'); initTexture(t); };

  const env = { covered: true };
  const variants = new WeakMap<THREE.Material, THREE.Material>();
  const variantForCalls = { n: 0 };
  // A stepping fake clock (each read moves it 0.25 ms): an extra read by the timeline would change the warm's budgets.
  const clockReads = { n: 0 };
  const warm = new RendererWarmup(renderer, scene, camera, {
    isCovered: () => env.covered,
    contentVersion: () => scene.children.length,
    clock: () => clock.ms + ++clockReads.n * 0.25,
    variantFor: (o: THREE.Object3D, m: THREE.Material) => {
      variantForCalls.n++;
      let server = false;
      for (let q: THREE.Object3D | null = o; q; q = q.parent) if (q.userData[PHYSICS_STATE_KEY] !== undefined) server = true;
      if (!server || !(m instanceof THREE.MeshLambertMaterial)) return null;
      let v = variants.get(m);
      if (!v) { v = fadedMaterialVariant(m, (o as THREE.Mesh).geometry); variants.set(m, v); }
      return v;
    },
  });
  const phases: string[] = [];
  const wall: number[] = [];
  const frame = (ms = FRAME_MS) => {
    clock.ms += ms;
    const t0 = performance.now();
    warm.tick(clock.ms);
    wall.push(performance.now() - t0);
    phases.push(warm.phaseName);
  };
  const settle = () => new Promise(res => setImmediate(res));
  return { clock, renderer, stub, scene, camera, warm, env, frame, settle, held, grocer, player, cloth, variantForCalls, calls, phases, wall, clockReads };
}

/**
 * A login-like arrival: the cover warm starts, a creature arrives while its
 * compile is pending, a cell-lighting swap, the catch-up scan, the compile
 * resolves, the sweep, a requestWarm and a later arrival, then the cover
 * lifts and a subtree streams in during play.
 */
async function loginLike(opts: { sliced?: boolean; gate: boolean }) {
  const h = setup(opts);
  for (let i = 0; i < 4 && h.warm.stats.coverWarms === 0; i++) { h.frame(); await h.settle(); }
  const rand = creature('rand', [h.cloth, surface({ color: 0xcc9977, side: THREE.FrontSide })]);
  h.scene.add(rand);
  setCellLighting(h.grocer, true);
  h.scene.updateMatrixWorld(true);
  for (let i = 0; i < CATCH_UP_SCAN_TICKS + 2; i++) { h.frame(); await h.settle(); }
  h.held.splice(0).forEach(r => r());
  await h.settle();
  for (let i = 0; i < 12; i++) { h.frame(); await h.settle(); }
  h.warm.requestWarm();
  const late = creature('late', [surface({ color: 0x3366aa, side: THREE.DoubleSide, map: tex() })]);
  h.scene.add(late);
  h.scene.updateMatrixWorld(true);
  for (let i = 0; i < 16; i++) { h.frame(); await h.settle(); h.held.splice(0).forEach(r => r()); await h.settle(); }
  h.env.covered = false;
  h.frame();
  const streamed = creature('streamed', [surface({ color: 0x22aa22, side: THREE.FrontSide })]);
  h.scene.add(streamed);
  h.warm.noteAdded(streamed);
  h.scene.updateMatrixWorld(true);
  h.frame(16);
  h.frame(16);
  return h;
}

/** Everything the warm decided, as the renderer and the stub saw it. */
function observable(h: ReturnType<typeof setup>) {
  return {
    calls: h.calls, phases: h.phases, stats: { ...h.warm.stats },
    programsCreated: h.stub.log.programsCreated, linkWaits: h.stub.log.linkWaits, draws: h.stub.log.draws,
    variantForCalls: h.variantForCalls.n, clockReads: h.clockReads.n,
  };
}

function sumTop(r: TimelineRecord): number {
  // programSignature and variantFor are a breakdown of queueVariants / variantBatch: not added again.
  let s = 0;
  for (const k of TOP_STEPS) s += r.ms[k];
  return s;
}

describe('PERF.p1-warm-timeline - the ring', () => {
  const tick = (tl: WarmupTimeline, t: number, before: string, after: string, work?: number) => {
    tl.begin(t, true, before);
    if (work !== undefined) tl.step('catchUpScan', work);
    if (tl.end(after, 1)) tl.commit(work ?? 0, 0, 0, 0, 0, 0);
  };
  it('keeps only ticks that did work or changed phase, and wraps oldest-first', () => {
    const tl = new WarmupTimeline(4);
    tick(tl, 1, 'idle', 'idle'); // nothing: dropped
    expect(tl.records()).toEqual([]);
    tick(tl, 2, 'idle', 'compiling'); // phase change: kept
    for (let t = 3; t <= 8; t++) tick(tl, t, 'compiling', 'compiling', t);
    const recs = tl.records();
    expect(tl.committed).toBe(7);
    expect(recs.map(r => r.t)).toEqual([5, 6, 7, 8]);
    expect(recs.map(r => r.ms.catchUpScan)).toEqual([5, 6, 7, 8]); // each slot reset, not accumulated across reuse
    expect(recs.map(r => r.queues.pendingExtras)).toEqual([5, 6, 7, 8]);
    expect(recs.map(r => r.tickMs)).toEqual([1, 1, 1, 1]);
    tl.noteRequestWarm();
    tick(tl, 9, 'compiling', 'compiling');
    expect(tl.records().map(r => r.t)).toEqual([6, 7, 8, 9]);
    expect(tl.records()[3].why).toEqual(['requestWarm']);
    expect(tl.records()[3].ms.catchUpScan).toBe(0);
  });

  it('an idle tick after the ring has wrapped leaves every committed record intact (the tick is written outside the ring)', () => {
    const tl = new WarmupTimeline(4);
    for (let t = 1; t <= 6; t++) tick(tl, t, 'compiling', 'compiling', t);
    const before = tl.records();
    expect(before.map(r => r.t)).toEqual([3, 4, 5, 6]);
    for (let t = 7; t <= 10; t++) tick(tl, t, 'compiling', 'compiling'); // no work, no phase change: dropped
    expect(tl.records()).toEqual(before);
    expect(tl.committed).toBe(6);
    // Preallocated: the ring and its scratch slot are the same objects however many ticks run (no slot allocated per tick).
    const slotsOf = (x: WarmupTimeline) => { const i = x as unknown as { slots: object[]; cur: object }; return new Set([...i.slots, i.cur]); };
    const owned = slotsOf(tl);
    for (let t = 11; t <= 40; t++) tick(tl, t, 'compiling', 'compiling', 1);
    expect(slotsOf(tl)).toEqual(owned);
  });

  it('a throwing recorder never breaks or masks the warm (faults are counted), whichever recording method throws', async () => {
    const proto = WarmupTimeline.prototype as unknown as Record<string, () => void>;
    const off = observable(await loginLike({ gate: false }));
    const impls = ['beginImpl', 'stepImpl', 'endImpl', 'commitImpl', 'noteRequestWarmImpl', 'setCoveredImpl', 'whyImpl', 'compileAsyncImpl',
      'signatureImpl', 'variantForImpl', 'textureUploadImpl', 'warmStartImpl'];
    // Every public recording method has its Impl (a new public method without one is not covered here).
    const publics = Object.getOwnPropertyNames(WarmupTimeline.prototype).filter(n => n !== 'constructor' && !n.endsWith('Impl') && n !== 'records' && n !== 'committed');
    expect(publics.map(n => `${n}Impl`).sort()).toEqual([...impls].sort());
    // Two runs: a throwing endImpl keeps every tick from reaching commit, so commitImpl is injected in the run where end works.
    for (const group of [impls.filter(m => m !== 'endImpl'), ['endImpl']]) {
      const spies = group.map(m => vi.spyOn(proto, m as never).mockImplementation(() => { throw new Error(`recorder ${m}`); }));
      const h = await loginLike({ gate: true });
      expect(observable(h)).toEqual(off);
      expect(h.warm.timelineStats()!.faults).toBeGreaterThan(5);
      for (const [i, sp] of spies.entries()) expect(sp, group[i]).toHaveBeenCalled(); // every injected fault was reached
      vi.restoreAllMocks();
    }
  });

  it('the server-object key is ObjectTranslucency\'s, and ancestry tells server, cell and static apart', () => {
    expect(SERVER_OBJECT_KEY).toBe(PHYSICS_STATE_KEY);
    const server = creature('s', [new THREE.MeshBasicMaterial()]);
    const cell = new THREE.Group(); cell.userData.envCellId = 0x01020100;
    const inCell = new THREE.Mesh(); cell.add(inCell);
    const serverInCell = creature('c', [new THREE.MeshBasicMaterial()]); cell.add(serverInCell);
    expect(ancestryKind(server.children[0].children[0])).toBe('server');
    expect(ancestryKind(inCell)).toBe('cell');
    expect(ancestryKind(serverInCell.children[0].children[0])).toBe('server');
    expect(ancestryKind(new THREE.Mesh())).toBe('static');
  });
});

describe('PERF.p1-warm-timeline - gate off', () => {
  it('no timeline exists and no record method runs, through a whole login-like arrival', async () => {
    const methods = ['begin', 'end', 'step', 'why', 'compileAsync', 'signature', 'variantFor', 'textureUpload', 'warmStart', 'setCovered', 'noteRequestWarm'] as const;
    const spies = methods.map(m => vi.spyOn(WarmupTimeline.prototype, m));
    const h = await loginLike({ gate: false });
    expect(h.warm.timeline()).toBeNull();
    expect((h.warm as unknown as { tl: unknown }).tl).toBeNull();
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    expect(h.warm.stats.coverWarms).toBeGreaterThan(0); // the scenario did run the warm
  });

  it('the window field is absent', () => {
    setDebugGlobalsEnabledForTest(false);
    const target: Record<string, unknown> = {};
    expect(exposeDebugGlobal('__ac', { rendererWarmup: null }, target)).toBe(false);
    expect('__ac' in target).toBe(false);
    setDebugGlobalsEnabledForTest(true);
    expect(exposeDebugGlobal('__ac', { rendererWarmup: null }, target)).toBe(true);
  });
});

describe('PERF.p1-warm-timeline - no behaviour change', () => {
  for (const sliced of [false, true]) {
    it(`gate off and gate on make the same compile calls in the same order, stats, phases and programs (${sliced ? 'sliced' : 'KHR'} path)`, async () => {
      const off = observable(await loginLike({ sliced, gate: false }));
      const on = observable(await loginLike({ sliced, gate: true }));
      expect(off.calls.length).toBeGreaterThan(5);
      expect(on).toEqual(off);
    });
  }
});

describe('PERF.p1-warm-timeline - a login-like arrival (KHR path)', () => {
  it('records why each warm happened, matching the decisions the stats count, with step ms inside each tick', async () => {
    const h = await loginLike({ gate: true });
    const recs = h.warm.timeline()!;
    const s = h.warm.stats;
    expect(recs.length).toBeGreaterThan(0);
    // Every warm start is recorded once, with its reason and the scene it traversed.
    const starts = recs.filter(r => r.warmStart);
    expect(starts.length).toBe(s.coverWarms);
    expect(starts[0].why).toEqual(['quiet']); // 500 ms frames: the content went quiet (QUIET_MS) before MAX_WAIT_MS
    expect(starts[0].warmStart!.sinceVersionMs).toBeGreaterThanOrEqual(QUIET_MS);
    expect(starts[0].warmStart!.serverObjects).toBe(2); // grocer, player
    expect(starts[0].warmStart!.drawables).toBe(5);
    expect(starts[0].warmStart!.materials).toBe(3);
    expect(starts[0].warmStart!.textures).toBe(3);
    expect(starts[0].warmStart!.sinceCoverMs).not.toBeNull();
    const later = starts.slice(1);
    expect(later.length).toBeGreaterThan(0);
    const requested = recs.filter(r => r.why.includes('requestWarm'));
    expect(requested.length).toBe(1);
    expect(later.some(r => r.t >= requested[0].t)).toBe(true);
    for (const r of later) expect(r.why).toContain('quiet');
    // The catch-up's choices.
    expect(recs.filter(r => r.why.includes('scan')).length).toBe(s.catchUpScans);
    expect(recs.reduce((n, r) => n + r.ms.catchUpScan, 0)).toBeGreaterThan(0);
    expect(recs.filter(r => r.why.includes('childaddedMerge')).length).toBeGreaterThan(0);
    expect(recs.filter(r => r.why.includes('tickGate')).length).toBeGreaterThan(0);
    // compileAsync: cover warms, catch-up compiles and variant batches, each counted once.
    expect(recs.reduce((n, r) => n + r.compileAsyncCalls, 0)).toBe(s.coverWarms + s.catchUpCompiles + s.variantBatches + s.compileErrors);
    expect(recs.reduce((n, r) => n + r.variantForCalls, 0)).toBe(h.variantForCalls.n);
    expect(recs.reduce((n, r) => n + r.programSignatureCalls, 0)).toBeGreaterThanOrEqual(h.variantForCalls.n);
    expect(recs.filter(r => r.ms.sweepPass > 0 || (r.phaseBefore === 'sweeping' && r.covered)).length).toBe(s.sweepRenders);
    expect(recs.reduce((n, r) => n + r.textureUploads, 0)).toBe(s.texturesInitialized);
    // Play: the noteAdded subtree.
    const play = recs.filter(r => !r.covered);
    expect(play.some(r => r.why.includes('noteAdded') && r.ms.playWarm > 0)).toBe(true);
    // Step ms: finite, non-negative, and within the tick that ran them (performance.now, as the test's own wall clock).
    const byT = new Map<number, number>();
    h.phases.forEach((_, i) => byT.set(i, h.wall[i]));
    const ticks = h.phases.length;
    expect(recs.length).toBeLessThanOrEqual(ticks);
    let tickIndex = 0;
    const tickTimes: number[] = [];
    for (let i = 0, t = 0; i < ticks; i++) { t += i < ticks - 2 ? FRAME_MS : 16; tickTimes.push(t); }
    for (const r of recs) {
      for (const k of STEPS) { expect(Number.isFinite(r.ms[k])).toBe(true); expect(r.ms[k]).toBeGreaterThanOrEqual(0); }
      while (tickIndex < ticks && tickTimes[tickIndex] !== r.t) tickIndex++;
      expect(tickIndex).toBeLessThan(ticks);
      expect(sumTop(r)).toBeLessThanOrEqual(h.wall[tickIndex] + 0.5);
      expect(r.ms.programSignature + r.ms.variantFor).toBeLessThanOrEqual(h.wall[tickIndex] + 0.5);
    }
    expect(recs.map(r => r.t)).toEqual([...recs.map(r => r.t)].sort((a, b) => a - b));
  });

  it('content that never goes quiet starts the warm on MAX_WAIT_MS: why waitedOut', async () => {
    const h = setup({ gate: true });
    for (let i = 0; i < 40 && h.warm.stats.coverWarms === 0; i++) {
      h.scene.add(new THREE.Group()); // a CreateObject every 100 ms frame
      h.frame(100);
      await h.settle();
    }
    expect(h.warm.stats.coverWarms).toBe(1);
    const start = h.warm.timeline()!.find(r => r.warmStart)!;
    expect(start.why).toContain('waitedOut');
    expect(start.why).not.toContain('quiet');
    expect(start.why).toContain('versionMoved');
    expect(start.warmStart!.sinceCoverMs).toBeGreaterThanOrEqual(MAX_WAIT_MS);
    expect(start.warmStart!.sinceVersionMs).toBeLessThan(QUIET_MS);
  });

  it('a slow variantFor is attributed: the top-level steps cover the tick, leaving little unattributed', async () => {
    const h = setup({ gate: true });
    const inner = (h.warm as unknown as { opts: { variantFor: (o: THREE.Object3D, m: THREE.Material) => THREE.Material | null } }).opts;
    const fast = inner.variantFor;
    inner.variantFor = (o, m) => { const end = performance.now() + 3; while (performance.now() < end) { /* a slow fade copy */ } return fast(o, m); };
    for (let i = 0; i < 6; i++) { h.frame(); await h.settle(); }
    const rand = creature('rand2', [surface({ color: 0x123456, side: THREE.FrontSide }), surface({ color: 0x654321, side: THREE.DoubleSide, map: tex() })]);
    h.scene.add(rand);
    h.scene.updateMatrixWorld(true);
    for (let i = 0; i < CATCH_UP_SCAN_TICKS + 2; i++) { h.frame(); await h.settle(); }
    const recs = h.warm.timeline()!;
    const slow = recs.filter(r => r.variantForCalls > 0);
    expect(slow.length).toBeGreaterThanOrEqual(2); // the cover warm's traversal, and the catch-up of rand2
    for (const r of slow) {
      const top = sumTop(r);
      expect(r.ms.queueVariants).toBeGreaterThanOrEqual(r.ms.variantFor);
      expect(r.ms.variantFor).toBeGreaterThanOrEqual(3 * r.variantForCalls - 0.5);
      expect(top).toBeLessThanOrEqual(r.tickMs + 0.01);
      expect(r.tickMs - top).toBeLessThan(Math.max(2, 0.15 * r.tickMs)); // unattributed
    }
    const st = h.warm.timelineStats()!;
    expect(st).toEqual({ committed: recs.length, capacity: 512, faults: 0 });
  });

  it('the sliced path records its slice steps and warm starts', async () => {
    const h = await loginLike({ gate: true, sliced: true });
    const recs = h.warm.timeline()!;
    expect(recs.filter(r => r.ms.sliceStep > 0 || r.phaseBefore !== r.phaseAfter).length).toBeGreaterThan(0);
    expect(recs.reduce((n, r) => n + (r.ms.sliceStep > 0 ? 1 : 0), 0)).toBeLessThanOrEqual(h.warm.stats.sliceSteps);
    expect(recs.reduce((n, r) => n + (r.ms.sliceStep > 0 ? 1 : 0), 0)).toBeGreaterThan(0);
  });
});

describe('PERF.p1-warm-timeline - CompileTrace details and first-draw uploads', () => {
  function traced(info: CompileTrace['materialInfo']) {
    const trace = new CompileTrace();
    trace.materialInfo = info;
    const renderer = { renderBufferDirect: (..._a: unknown[]) => { trace.noteProgram({ type: 'MeshLambertMaterial', cacheKey: 'a,b' }); } };
    trace.wrapRenderer(renderer as never);
    const o = creature('s', [new THREE.MeshLambertMaterial()]).children[0].children[0];
    trace.frameBegin();
    renderer.renderBufferDirect(null, null, null, (o as THREE.Mesh).material, o, null);
    trace.frameEnd({ at: 0, workMs: 0, warmupMs: 0, renderMs: 0, covered: false, worldHidden: false, tunnelState: 0, warm: 'idle' } as never);
    return trace.frames[0].details![0];
  }
  it('adds the material signature and ancestry when materialInfo is set, and nothing otherwise', () => {
    const d = traced((_o, _m) => ({ signature: 'abc', ancestry: 'server' }));
    expect(d.signature).toBe('abc');
    expect(d.ancestry).toBe('server');
    const none = traced(null);
    expect('signature' in none).toBe(false);
    expect('ancestry' in none).toBe(false);
  });

  it('first-draw uploads keep the frames whose counters moved, with created (lower bound) and signed net', () => {
    const u = new FirstDrawUploads(2);
    u.frame(1, 0, false, { textures: 5, geometries: 3 }, { textures: 5, geometries: 3 }, 1);
    u.frame(2, 0, false, { textures: 5, geometries: 3 }, { textures: 9, geometries: 4 }, 7);
    u.frame(3, 0, false, { textures: 9, geometries: 4 }, { textures: 10, geometries: 4 }, 2);
    u.frame(4, 0, false, { textures: 10, geometries: 4 }, { textures: 8, geometries: 6 }, 3); // 2 disposed, 2 geometries created
    expect(u.frames.map(f => f.t)).toEqual([3, 4]);
    expect(u.frames[1]).toMatchObject({ textures: 0, netTextures: -2, geometries: 2, netGeometries: 2 });
    expect(u.totals).toEqual({ frames: 3, textures: 5, geometries: 3, netTextures: 3, netGeometries: 3, renderMs: 12 });
    u.frame(5, 0, false, { textures: 8, geometries: 6 }, { textures: 7, geometries: 6 }, 4); // a dispose alone is still a counted frame
    expect(u.frames.map(f => f.netTextures)).toEqual([-2, -1]);
    expect(u.totals.frames).toBe(4);
  });
});
