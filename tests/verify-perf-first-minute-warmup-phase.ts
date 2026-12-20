/**
 * PERF.first-minute-warmup-phase (2026-12-02) — the first_minute `warmup`
 * frame phase cost tens to hundreds of ms a frame on weak GPUs/CPUs after the
 * portal-space cover lifted, with no program compiled after the cover
 * (Chromebook, Intel ADL-N: warmup 36.4 ms of a 293 ms mean frame; worst
 * trace 268 ms). The cause: during play RendererWarmup.warmAddedDuringPlay
 * ran renderer.compileAsync(subtree, camera, scene) once PER streamed
 * subtree (every building, cell mesh and scripted object the landblock
 * streamer adds), and three.js's compile() walks the WHOLE target scene for
 * its lights on every call: subtrees × scene nodes each frame, growing with
 * the world (tools/bench-warmup-play.ts, Apple M-series: 30 subtrees a frame
 * in a 4,000-node scene 7.9 ms → 1.5 ms; 50 in a 15,000-node scene 32 ms →
 * 2.6 ms). Each call also walked the subtree's own lights a second time
 * (they are in the scene already), so a block with a DAT light compiled a
 * program keyed on one light too many, one the next draw never used.
 *
 * Now the frame's subtrees compile in ONE call, through a stand-in root that
 * lists their drawables (the sliced cover warm's WarmBatchRoot): one light
 * walk a frame, lights from the scene only.
 *
 * These tests drive the REAL RendererWarmup against a REAL three.js
 * WebGLRenderer on the stub GL context (tests/_harness/stubGl.ts).
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { RendererWarmup, PARALLEL_COMPILE_EXT } from '../packages/renderer/src/scene/RendererWarmup.js';
import { createStubRenderer } from './_harness/stubGl.js';
import { WorldReporter, type WorldEvent, type FirstMinuteEvent } from '../packages/renderer/src/telemetry/WorldReporter.js';
import { FRAME_PHASES, PHASE } from '../packages/renderer/src/telemetry/MainThreadCost.js';
import { sanitizeClientWorld } from '../services/ws-tcp-bridge/src/clientWorld.js';
import { CLIENT_PREWORLD_MAX_BODY } from '../services/ws-tcp-bridge/src/clientPreworld.js';

function setup(opts: { parallel?: boolean; covered?: boolean; lost?: () => boolean } = {}) {
  const { renderer, stub } = createStubRenderer(64, 64, { extensions: opts.parallel === false ? [] : [PARALLEL_COMPILE_EXT] });
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(55, 1, 0.1, 2000);
  camera.position.set(0, 0, 10);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld(true);
  const lit = new THREE.MeshLambertMaterial();
  scene.add(new THREE.DirectionalLight(), new THREE.AmbientLight());
  // A town's worth of objects already standing (their nodes are what each compile's light walk visits).
  for (let i = 0; i < 200; i++) {
    const g = new THREE.Group();
    for (let j = 0; j < 4; j++) g.add(new THREE.Mesh(new THREE.BoxGeometry(), lit));
    scene.add(g);
  }
  scene.updateMatrixWorld(true);
  const env = { covered: !!opts.covered, version: 1 };
  const warm = new RendererWarmup(renderer, scene, camera, {
    isCovered: () => env.covered,
    contentVersion: () => env.version,
    isContextLost: opts.lost,
  });
  // The arrival's programs exist before play (programsAfterCover 0 in the production report).
  renderer.render(scene, camera);
  warm.tick(0);
  return { renderer, stub, scene, camera, lit, warm, env };
}

/** A streamed landblock object: a group of part meshes, added to the scene and noted, as LandblockObjectStreamer.addToScene does. */
function streamIn(h: ReturnType<typeof setup>, material: THREE.Material, parts = 3): THREE.Group {
  const g = new THREE.Group();
  for (let i = 0; i < parts; i++) g.add(new THREE.Mesh(new THREE.BoxGeometry(), material));
  h.scene.add(g);
  g.updateMatrixWorld(true);
  h.warm.noteAdded(g);
  return g;
}

/** Counts the scene-wide light walks three.js's compile() makes (targetScene.traverseVisible). */
function countSceneWalks(scene: THREE.Scene): { walks: number } {
  const n = { walks: 0 };
  const orig = scene.traverseVisible.bind(scene);
  scene.traverseVisible = (cb: (o: THREE.Object3D) => unknown) => { n.walks++; orig(cb); };
  return n;
}

describe('BUG.warmup-on-lost-context — nothing is warmed while the WebGL context is lost', () => {
  it('subtrees streamed in during a loss start no compile and no upload draw, frame after frame; after the restore, warming goes on', () => {
    const state = { lost: false };
    const h = setup({ lost: () => state.lost });
    const walks = countSceneWalks(h.scene);
    streamIn(h, h.lit);
    h.warm.tick(16);
    expect(h.warm.stats.playCompiles).toBe(1);
    expect(h.warm.stats.playUploadRenders).toBe(1);
    // Lost (a hidden tab keeps streaming while an agent travels): 200 frames, each with new subtrees.
    state.lost = true;
    walks.walks = 0;
    for (let f = 0; f < 200; f++) { streamIn(h, new THREE.MeshLambertMaterial()); h.warm.tick(32 + f * 50); }
    expect(walks.walks).toBe(0); // no compile() call: no 10 ms ready-poller left behind per frame
    expect(h.warm.stats.playCompiles).toBe(1);
    expect(h.warm.stats.playUploadRenders).toBe(1);
    // Restored: what streamed in during the loss is three.js's to rebuild at its first draw; new arrivals warm again.
    state.lost = false;
    h.warm.tick(20_000);
    expect(h.warm.stats.playCompiles).toBe(1);
    streamIn(h, new THREE.MeshLambertMaterial());
    h.warm.tick(20_016);
    expect(h.warm.stats.playCompiles).toBe(2);
    expect(h.warm.stats.playUploadRenders).toBe(2);
  });

  it('a cover-time warm under way is dropped at the loss and the scene is warmed again under the next cover', () => {
    const state = { lost: false };
    const h = setup({ covered: true, lost: () => state.lost });
    h.env.version++;
    h.warm.tick(10);
    state.lost = true;
    h.warm.tick(5000);
    expect(h.warm.busy).toBe(false);
    state.lost = false;
    for (let t = 5016; t < 9000 && !h.warm.busy; t += 16) h.warm.tick(t);
    expect(h.warm.busy).toBe(true);
  });
});

describe('PERF.first-minute-warmup-phase — the play-time compile of streamed subtrees', () => {
  it('walks the scene for lights once a frame, however many subtrees streamed in that frame', () => {
    const h = setup();
    const walks = countSceneWalks(h.scene);
    for (let i = 0; i < 30; i++) streamIn(h, h.lit);
    h.warm.tick(16);
    // Before: one compileAsync per subtree, each walking the whole scene (30 walks of ~1,000 nodes).
    expect(walks.walks).toBe(1);
    expect(h.warm.stats.playCompiles).toBe(30);
    expect(h.warm.stats.playUploadRenders).toBe(1);

    // The queue is drained: a frame with nothing new does no warm work at all.
    walks.walks = 0;
    h.stub.reset();
    h.warm.tick(32);
    expect(walks.walks).toBe(0);
    expect(h.stub.log.draws).toBe(0);
    expect(h.warm.stats.playUploadRenders).toBe(1);
  });

  it('still compiles every new drawable of every subtree (nested parts included), so the next draw creates no program', () => {
    const h = setup();
    const fresh = [new THREE.MeshLambertMaterial({ color: 0xff0000 }), new THREE.MeshBasicMaterial({ color: 0x00ff00 })];
    const a = streamIn(h, fresh[0]);
    const b = new THREE.Group();
    const inner = new THREE.Group();
    inner.add(new THREE.Mesh(new THREE.BoxGeometry(), fresh[1]));
    b.add(inner);
    h.scene.add(b);
    b.updateMatrixWorld(true);
    h.warm.noteAdded(b);
    h.stub.reset();
    h.warm.tick(16);
    // The upload draw's MeshBasic override was compiled at setup... the two new materials compile now.
    expect(h.stub.log.programsCreated).toBeGreaterThanOrEqual(2);
    expect(a.parent).toBe(h.scene);
    h.stub.reset();
    h.renderer.render(h.scene, h.camera);
    expect(h.stub.log.programsCreated).toBe(0);
  });

  it('a subtree holding a light compiles with the light total the scene draws with (its lights are not counted twice)', () => {
    const h = setup();
    const g = streamIn(h, h.lit);
    const light = new THREE.PointLight(0xffffff, 1, 10);
    g.add(light);
    g.updateMatrixWorld(true);
    h.warm.tick(16);
    h.stub.reset();
    // The scene now holds one more point light; the warm compiled the lit material for exactly that total.
    h.renderer.render(h.scene, h.camera);
    expect(h.stub.log.programsCreated).toBe(0);
  });

  it('without KHR_parallel_shader_compile nothing is compiled during play (a link would block); the upload draw still runs', () => {
    const h = setup({ parallel: false });
    const walks = countSceneWalks(h.scene);
    for (let i = 0; i < 10; i++) streamIn(h, new THREE.MeshLambertMaterial());
    h.stub.reset();
    h.warm.tick(16);
    expect(walks.walks).toBe(0);
    expect(h.stub.log.programsCreated).toBe(1); // the upload draw's own MeshBasic override, its first use
    expect(h.warm.stats.playCompiles).toBe(0);
    expect(h.warm.stats.playUploadRenders).toBe(1);
  });

  it('under the cover the cover-time warm is unchanged: one compileAsync of the whole scene, no per-subtree compile', () => {
    const h = setup({ covered: true });
    const calls: THREE.Object3D[] = [];
    const orig = h.renderer.compileAsync.bind(h.renderer);
    h.renderer.compileAsync = (s: THREE.Object3D, c: THREE.Camera, t?: THREE.Scene | null) => { if (c === h.camera) calls.push(s); return orig(s, c, t); }; // world compiles; the upload draw's override program has its own camera
    h.warm.requestWarm();
    for (let i = 0; i < 5; i++) streamIn(h, h.lit);
    for (let t = 16; t <= 2000; t += 16) h.warm.tick(t);
    expect(calls).toEqual([h.scene]);
    expect(h.warm.stats.playCompiles).toBe(0);
    expect(h.warm.stats.coverWarms).toBe(1);
  });
});

describe('PERF.first-minute-warmup-phase telemetry — the phases after the cover, steady or spiky, and what the warm ran', () => {
  /** 20 covered frames (the cover-time warm: 300 ms of warmup each), then 100 world-drawn ones. */
  function minute(warm: { playCompiles: number; playUploadRenders: number } | null) {
    const events: WorldEvent[] = [];
    const clock = { t: 1000 };
    const r = new WorldReporter({
      endpoint: 'http://x/client-preworld', build: 'abc1234', trace: 'feedc0de12345678', era: () => 'eor', server: () => 'levistras',
      now: () => clock.t, send: (_u, b) => { events.push(JSON.parse(b) as WorldEvent); }, cpuProbe: () => 0.9,
    });
    r.setSources({ screen: () => 'world', ...(warm ? { warmState: () => warm } : {}) });
    if (warm) { warm.playCompiles = 7; warm.playUploadRenders = 3; } // before this world entry: not counted
    r.enteredWorld();
    for (let i = 0; i < 20; i++) {
      clock.t += 100;
      const a = new Float64Array(FRAME_PHASES.length);
      a[PHASE.warmup] = 300;
      r.frame(clock.t, false, 300, a);
    }
    for (let i = 0; i < 100; i++) {
      clock.t += 100;
      const a = new Float64Array(FRAME_PHASES.length);
      a[PHASE.render] = 50;
      a[PHASE.warmup] = i === 10 ? 400 : 2; // one long frame among steady ones
      if (warm) { warm.playCompiles += 12; warm.playUploadRenders += 1; }
      r.frame(clock.t, true, 60, a);
      if (i % 3 === 0) r.tick();
    }
    clock.t += 60_000; r.tick();
    return events.find(e => e.outcome === 'first_minute') as FirstMinuteEvent;
  }

  it('phaseMs stays the whole minute (cover frames in); the after-cover keys leave the cover-time warm out', () => {
    const ev = minute({ playCompiles: 0, playUploadRenders: 0 });
    // (20 × 300 + 99 × 2 + 400) / 120 = 55; render 100 × 50 / 120 = 41.7
    expect(ev.phaseMs).toEqual({ warmup: 55, render: 41.7 });
    expect(ev.phaseMsAfterCover).toEqual({ render: 50, warmup: 6 });
    expect(ev.phaseMaxMsAfterCover).toEqual({ warmup: 400, render: 50 }); // the cover frames' 300 ms are not in it
    expect(ev.warmPlayCompiles).toBe(1200);
    expect(ev.warmPlayUploads).toBe(100);
    expect(ev).not.toHaveProperty('phaseMaxMs');
  });

  it('no warm (no WebGL renderer): the counts are null', () => {
    const ev = minute(null);
    expect(ev.warmPlayCompiles).toBeNull();
    expect(ev.warmPlayUploads).toBeNull();
    expect(ev.phaseMaxMsAfterCover).toEqual({ warmup: 400, render: 50 });
  });

  it('the bridge keeps them, bounded (and the 2026-12-02 build\'s phaseMaxMs), and the largest event still fits the body limit', () => {
    const ev = minute({ playCompiles: 0, playUploadRenders: 0 });
    expect(sanitizeClientWorld(ev)).toEqual(ev);
    const bad = sanitizeClientWorld({
      ...ev, phaseMsAfterCover: { warmup: 9999, evil: 1, render: 3 }, phaseMaxMsAfterCover: [1], phaseMaxMs: { warmup: 4 },
      warmPlayCompiles: -1, warmPlayUploads: 'x',
    }) as FirstMinuteEvent & { phaseMaxMs?: unknown };
    expect(bad.phaseMsAfterCover).toEqual({ render: 3 });
    expect(bad.phaseMaxMsAfterCover).toBeNull();
    expect(bad.phaseMaxMs).toEqual({ warmup: 4 });
    expect(bad.warmPlayCompiles).toBeNull();
    expect(bad.warmPlayUploads).toBeNull();
    const max = Object.fromEntries(FRAME_PHASES.slice(0, 10).map(p => [p, 4999.9]));
    const largest = {
      ...ev, gpuName: 'x'.repeat(96), longestHandlerOp: 'x'.repeat(24), phaseMs: max, phaseMsAfterCover: max, phaseMaxMsAfterCover: max,
      warmPlayCompiles: 1_000_000, warmPlayUploads: 1_000_000,
    };
    expect(JSON.stringify(largest).length).toBeLessThan(CLIENT_PREWORLD_MAX_BODY);
  });
});
