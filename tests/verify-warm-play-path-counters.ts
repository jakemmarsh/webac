/**
 * PERF.first-minute-warmup-phase, follow-up (2026-12-03): on 63342517e002 every production first_minute
 * read warmPlayCompiles 0 / warmPlayUploads 0, KHR or not, while programs were still created after the
 * cover for content that arrived after it. The path and the counters were right (the first test); only
 * LandblockObjectStreamer's per-object adds were ever noted, so server objects (ServerObjectManager adds
 * obj.mesh itself) and the instanced pools' families (main.ts poolAdd) got their programs from the draw.
 * Both now reach RendererWarmup.noteAdded (ServerObjectManager.onMeshAdded; poolAdd). Driven end to end
 * with the real modules wired as main.ts wires them, through a real three.js renderer on the stub GL:
 *  - a landblock object streamed in during play reaches the batched compileAsync and moves both counters;
 *  - a creature arriving after the cover is compiled by the play warm, and its draws create no program
 *    (without the hook, the draw creates them);
 *  - a burst of creatures stays within WARM_PLAY_MAX_DRAWABLES drawables and one scene walk a frame, is
 *    taken whole over frames, and a surface shared across the burst is compiled once. */
import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { RendererWarmup, PARALLEL_COMPILE_EXT, WARM_PLAY_MAX_DRAWABLES } from '../packages/renderer/src/scene/RendererWarmup.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { LandblockObjectStreamer, type LandblockObjectStreamerDeps, type BlockInstancePool } from '../packages/renderer/src/world/LandblockObjectStreamer.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import type { ObjectPhysicsModel } from '../packages/renderer/src/world/ObjectCollision.js';
import type { CellStruct } from '@ac/dat-parser/file-types/Environment.js';
import type { Frame } from '@ac/dat-parser/file-types/Frame.js';
import { WorldReporter, type WorldEvent, type FirstMinuteEvent } from '../packages/renderer/src/telemetry/WorldReporter.js';
import { FRAME_PHASES } from '../packages/renderer/src/telemetry/MainThreadCost.js';
import { createStubRenderer } from './_harness/stubGl.js';

const PER_OBJECT_STATIC = 0x02000002; // the instancer cannot pool it → a per-object mesh through addToScene

/** LandblockInfo bytes: one per-object static, no buildings, no cells. */
function landblockInfoBytes(infoId: number): ArrayBuffer {
  const words: Array<['u32' | 'u16' | 'f32', number]> = [
    ['u32', infoId], ['u32', 0], ['u32', 1],
    ['u32', PER_OBJECT_STATIC], ['f32', 20], ['f32', 30], ['f32', 5], ['f32', 1], ['f32', 0], ['f32', 0], ['f32', 0],
    ['u16', 0], ['u16', 0],
  ];
  const buf = new ArrayBuffer(words.reduce((n, [t]) => n + (t === 'u16' ? 2 : 4), 0));
  const dv = new DataView(buf);
  let o = 0;
  for (const [t, v] of words) {
    if (t === 'u32') { dv.setUint32(o, v >>> 0, true); o += 4; }
    else if (t === 'u16') { dv.setUint16(o, v, true); o += 2; }
    else { dv.setFloat32(o, v, true); o += 4; }
  }
  return buf;
}

const POST: ObjectPhysicsModel = {
  parts: [], hasPhysicsBSP: false, cylSpheres: [{ origin: { x: 0, y: 0, z: 0 }, radius: 0.5, height: 2 }],
  spheres: [], sortingSphere: { origin: { x: 0, y: 0, z: 0 }, radius: 0.5 },
};
const pool = (): BlockInstancePool => ({ addBlock() {}, removeBlock() {}, setVisible() {} });

function world() {
  const { renderer, stub } = createStubRenderer(64, 64, { extensions: [PARALLEL_COMPILE_EXT] });
  const scene = new THREE.Scene();
  scene.add(new THREE.DirectionalLight(), new THREE.AmbientLight());
  const camera = new THREE.PerspectiveCamera(55, 1, 0.1, 5000);
  camera.position.set(4000, 10, 4000);
  camera.updateMatrixWorld(true);
  const env = { covered: true };
  let warm: RendererWarmup | null = null;
  const collision = new DungeonCollision();
  vi.spyOn(collision, 'addCell').mockImplementation(() => {});
  let nextColor = 1;
  const deps: LandblockObjectStreamerDeps = {
    cellDb: { getFileData: id => ((id & 0xffff) === 0xfffe ? landblockInfoBytes(id) : null) },
    // main.ts: addToScene: o => { sceneManager.add(o); rendererWarmup?.noteAdded(o); }
    addToScene: o => { scene.add(o); warm?.noteAdded(o); },
    removeFromScene: o => { scene.remove(o); },
    setTerrainVisible: () => {},
    instancer: { hasModel: () => false, getWorldBBox: (_id, m) => new THREE.Box3(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 2, 1)).applyMatrix4(m) },
    sceneryPool: pool(), staticsPool: pool(), buildingsPool: pool(),
    envCells: {
      createCellMesh: () => new THREE.Group(),
      getCellCollisionData: () => ({ cellStruct: {} as CellStruct, position: {} as Frame }),
      loadEnvCell: () => ({ staticObjects: [], cellPortals: [] }),
    },
    setupModels: {
      // Each static a lit mesh with a material of its own colour key (a distinct program per vertex-colour flag below).
      createSetupMesh: () => {
        const g = new THREE.Group();
        g.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial({ vertexColors: (nextColor++ & 1) === 0 })));
        return g;
      },
      loadSetupModel: () => null,
    },
    models: { createMesh: () => new THREE.Group(), loadGfxObj: () => null },
    degradeLod: { attachPart: () => {} } as unknown as LandblockObjectStreamerDeps['degradeLod'],
    collision,
    objectPhysics: () => POST,
    warn: { warn: d => { throw new Error(`unexpected streaming warning: ${d}`); } },
    onCollisionMeshesChanged: () => {},
    loadRadius: 1,
    budgetMs: 1e9,
  };
  const streamer = new LandblockObjectStreamer(deps);
  warm = new RendererWarmup(renderer, scene, camera, {
    isCovered: () => env.covered,
    contentVersion: () => streamer.totalModelsPlaced + scene.children.length,
  });
  const events: WorldEvent[] = [];
  const clock = { t: 1000 };
  const reporter = new WorldReporter({
    endpoint: 'http://x/client-preworld', build: 'abc1234', trace: 'feedc0de12345678', era: () => 'eor', server: () => 'levistras',
    now: () => clock.t, send: (_u, b) => { events.push(JSON.parse(b) as WorldEvent); }, cpuProbe: () => 0.9,
  });
  // main.ts: warmState: () => rendererWarmup?.stats ?? null
  const w = warm;
  reporter.setSources({ screen: () => 'world', warmState: () => w.stats });
  /** One frameStep: the warm's tick, then the regular draw when the world shows; the reporter's frame + tick. */
  const frame = () => {
    clock.t += 100;
    w.tick(clock.t);
    if (!env.covered) renderer.render(scene, camera);
    reporter.frame(clock.t, !env.covered, 10, new Float64Array(FRAME_PHASES.length));
    reporter.tick();
  };
  const minute = (): FirstMinuteEvent => {
    clock.t += 70_000; reporter.tick();
    return events.find(e => e.outcome === 'first_minute') as FirstMinuteEvent;
  };
  return { renderer, stub, scene, camera, env, warm: w, streamer, reporter, frame, minute };
}

describe('the play-time warm, end to end: streamer addToScene → noteAdded → tick → compileAsync → first_minute counters', () => {
  it('a landblock object streamed in during play is compiled by the batched compileAsync and counted', () => {
    const h = world();
    h.reporter.enteredWorld();
    h.streamer.loadNow(0x14, 0x14); // the arrival's block, under the cover
    for (let i = 0; i < 20; i++) h.frame();
    expect(h.warm.stats.playCompiles).toBe(0); // the cover warm took it

    h.env.covered = false;
    h.frame();
    const compileAsync = vi.spyOn(h.renderer, 'compileAsync');
    const created = h.stub.log.programsCreated;
    h.streamer.loadNow(0x15, 0x14); // a block that streams in after the cover
    h.frame();
    expect(compileAsync).toHaveBeenCalledTimes(1);
    expect(compileAsync.mock.calls[0][0]).not.toBe(h.scene); // the batch root, not the scene
    expect(compileAsync.mock.calls[0][2]).toBe(h.scene);
    expect(h.warm.stats.playCompiles).toBe(1);
    expect(h.warm.stats.playUploadRenders).toBe(1);
    expect(h.stub.log.programsCreated).toBeGreaterThanOrEqual(created); // the warm, not a later draw, made any new program
    const afterWarm = h.stub.log.programsCreated;
    h.frame();
    expect(h.stub.log.programsCreated).toBe(afterWarm); // the next draws need nothing new

    const ev = h.minute();
    expect(ev.warmPlayCompiles).toBe(1);
    expect(ev.warmPlayUploads).toBe(1);
  });

  it('a creature arriving after the cover (ServerObjectManager → onMeshAdded → noteAdded) is compiled by the play warm, not the draw', () => {
    const h = world();
    const som = creatures(h, () => [new THREE.MeshPhongMaterial(), new THREE.MeshLambertMaterial({ vertexColors: true })]);
    h.reporter.enteredWorld();
    h.streamer.loadNow(0x14, 0x14);
    for (let i = 0; i < 20; i++) h.frame();
    h.env.covered = false;
    h.frame();
    const compileAsync = vi.spyOn(h.renderer, 'compileAsync');
    const before = h.stub.log.programsCreated;
    const obj = som.createObject(creatureData(0x80000001))!;
    aimAt(h, obj.mesh!);
    // The warm's turn alone first: it creates the creature's programs (its compile), before any draw.
    h.warm.tick(1e9);
    expect(compileAsync).toHaveBeenCalledTimes(1);
    const byWarm = h.stub.log.programsCreated - before;
    expect(byWarm).toBeGreaterThan(0);
    expect(h.warm.stats.playCompiles).toBe(1);
    expect(h.warm.stats.playUploadRenders).toBe(1);
    // The next frames draw it with what the warm made: no program created at draw.
    const afterWarm = h.stub.log.programsCreated;
    const draws = h.stub.log.draws;
    h.frame(); h.frame();
    expect(h.stub.log.draws).toBeGreaterThan(draws); // it is drawn
    expect(h.stub.log.programsCreated).toBe(afterWarm);
    const ev = h.minute();
    expect(ev.warmPlayCompiles).toBe(1);
    expect(ev.warmPlayUploads).toBe(1);
  });

  it('the same creature without the hook (the old wiring) gets its programs from the draw: the regression this closes', () => {
    const h = world();
    const som = creatures(h, () => [new THREE.MeshPhongMaterial(), new THREE.MeshLambertMaterial({ vertexColors: true })]);
    som.onMeshAdded = null;
    h.reporter.enteredWorld();
    for (let i = 0; i < 20; i++) h.frame();
    h.env.covered = false;
    h.frame();
    const before = h.stub.log.programsCreated;
    const compileAsync = vi.spyOn(h.renderer, 'compileAsync');
    aimAt(h, som.createObject(creatureData(0x80000001))!.mesh!);
    h.warm.tick(1e9); // the warm's turn: nothing queued
    expect(compileAsync).not.toHaveBeenCalled();
    expect(h.stub.log.programsCreated).toBe(before);
    h.renderer.render(h.scene, h.camera); // the draw creates them
    expect(h.stub.log.programsCreated).toBeGreaterThan(before);
    expect(h.minute().warmPlayCompiles).toBe(0);
  });

  it('a burst of creatures: at most WARM_PLAY_MAX_DRAWABLES drawables and one scene walk a frame, the whole set compiled over frames, shared surfaces compiled once', () => {
    const h = world();
    // One creature type: its surfaces are shared (AppearanceManager caches them), as a spawn wave's are.
    const shared = [new THREE.MeshPhongMaterial(), new THREE.MeshLambertMaterial({ vertexColors: true }), new THREE.MeshLambertMaterial()];
    const som = creatures(h, () => shared, 4);
    h.reporter.enteredWorld();
    for (let i = 0; i < 20; i++) h.frame();
    h.env.covered = false;
    h.frame();
    const N = 300; // 1,200 part meshes
    for (let i = 0; i < N; i++) som.createObject(creatureData(0x80001000 + i));
    let walks = 0;
    const realWalk = h.scene.traverseVisible.bind(h.scene);
    h.scene.traverseVisible = (cb: (o: THREE.Object3D) => unknown) => { walks++; realWalk(cb); };
    const sizes: number[] = [];
    const realCompileAsync = h.renderer.compileAsync.bind(h.renderer);
    const compileAsync = vi.spyOn(h.renderer, 'compileAsync').mockImplementation((root, cam, target) => {
      let n = 0; root.traverse(() => { n++; }); sizes.push(n);
      return realCompileAsync(root, cam, target);
    });
    const uploads0 = h.warm.stats.playUploadRenders;
    for (let f = 0; f < 6; f++) {
      walks = 0;
      h.warm.tick(2e9 + f); // the warm's share of each frame
      expect(walks).toBeLessThanOrEqual(1);
    }
    const perFrame = Math.floor(WARM_PLAY_MAX_DRAWABLES / 4);
    expect(h.warm.stats.playCompiles).toBe(N);                           // every creature taken
    expect(h.warm.stats.playUploadRenders - uploads0).toBe(Math.ceil(N / perFrame)); // over 3 frames
    expect(h.warm.stats.playDeferredFrames).toBe(Math.ceil(N / perFrame) - 1);
    // Shared surfaces: the first frame's compile set is the first creature's parts that carry them; later frames skip.
    expect(compileAsync).toHaveBeenCalledTimes(1);
    expect(sizes[0]).toBeLessThanOrEqual(4);
    expect(h.warm.stats.playSkipped).toBe(N * 4 - sizes[0]);
    // Turn round: drawing all of them creates no program.
    const n = h.stub.log.programsCreated;
    const draws = h.stub.log.draws;
    aimAt(h, som.getObject(0x80001000)!.mesh!);
    h.renderer.render(h.scene, h.camera);
    expect(h.stub.log.draws).toBeGreaterThan(draws);
    expect(h.stub.log.programsCreated).toBe(n);
  });
});

/** A ServerObjectManager on the world's scene, wired as main.ts wires it (onMeshAdded → rendererWarmup.noteAdded). */
function creatures(h: ReturnType<typeof world>, surfaces: () => THREE.Material[], parts = 2): ServerObjectManager {
  const smr = {
    createSetupMeshWithOverrides: () => {
      const g = new THREE.Group();
      const mats = surfaces();
      for (let i = 0; i < parts; i++) g.add(new THREE.Mesh(new THREE.BoxGeometry(), mats[i % mats.length]));
      return g;
    },
    loadSetupModel: () => ({ lights: new Map(), cylSpheres: [], spheres: [] }),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const som = new ServerObjectManager(smr as any, { loadPaletteColors: () => null } as any, h.scene);
  som.onMeshAdded = m => h.warm.noteAdded(m);
  return som;
}

function aimAt(h: ReturnType<typeof world>, o: THREE.Object3D): void {
  h.scene.updateMatrixWorld(true);
  const p = o.getWorldPosition(new THREE.Vector3());
  h.camera.position.copy(p).add(new THREE.Vector3(0, 2, 12));
  h.camera.lookAt(p);
  h.camera.updateMatrixWorld(true);
}

function creatureData(guid: number) {
  return {
    guid, name: 'Drudge', weenieClassId: 1, itemType: 0x10, setupId: 0x02000001,
    position: { landblock: 0x15150001, x: 10, y: 10, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 },
    motionTableId: 0, iconId: 0, physicsState: 0, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
    basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], containerId: 0,
    wielderId: 0, currentWieldedLocation: 0, parentLocation: 0, validLocations: 0, stackSize: 0,
    maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 0, velocityX: 0, velocityY: 0,
    velocityZ: 0, soundTableId: 0, objScale: 1, translucency: 0, defaultScript: 0,
    defaultScriptIntensity: 1, iconOverlayId: 0, iconUnderlayId: 0,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}
