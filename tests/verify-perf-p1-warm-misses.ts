/**
 * PERF.p1-warm-misses - with KHR_parallel_shader_compile (Chrome) the cover
 * warm left programs for the world's first visible draws.
 *
 * Real GPU, Windows, 4x CPU throttle (2026-11-30, tools/perf-login-hitch.ts):
 * every program created after the cover started lifting was a part_16
 * MeshLambertMaterial with warmed: false - a material no warm traversal had
 * seen: a creature built after the warm's scene traversal (an object-kind
 * surface with no map, a new key), a cellobject clone (setCellLighting) on an
 * indoor creature, and the player's own faded copy (the materialize fade after
 * LoginComplete, a transparent key no warm compiled). The scene's
 * compileAsync took ~1.4 s there; in one run the cover lifted before it
 * resolved, so the warm never reached its re-warm or its sweep (coverWarms 1,
 * sweepRenders 0).
 *
 * These tests drive the REAL RendererWarmup through a REAL three.js
 * WebGLRenderer on the recording stub context (tests/_harness/stubGl.ts) with
 * the extension present, holding the scene's compileAsync open the way a slow
 * machine does, and count the programs the world's draw creates after the
 * cover.
 */
import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { RendererWarmup, PARALLEL_COMPILE_EXT, QUIET_MS, WARM_SLICE_BUDGET_MS, CATCH_UP_SCAN_TICKS, SCENE_ADDED_MERGE_MS, programSignature } from '../packages/renderer/src/scene/RendererWarmup.js';
import { createStubRenderer } from './_harness/stubGl.js';
import { applyRetailLighting, setCellLighting } from '../packages/renderer/src/models/RetailLighting.js';
import { markSharedMaterial } from '../packages/renderer/src/models/MaterialOwnership.js';
import { setPartTranslucency, setObjectTranslucency, fadedMaterialVariant, PHYSICS_STATE_KEY } from '../packages/renderer/src/models/ObjectTranslucency.js';

/** A frame at a 4x throttle: the measured covered frames ran 200-730 ms. */
const SLOW_FRAME_MS = 500;
const POINT_LIGHTS = 4;

function tex(): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array(4), 1, 1);
  t.needsUpdate = true;
  return t;
}

/** A shared MaterialFactory-style lit surface. */
function surface(p: THREE.MeshLambertMaterialParameters): THREE.MeshLambertMaterial {
  return markSharedMaterial(applyRetailLighting(new THREE.MeshLambertMaterial(p), 'object'));
}

/**
 * A material with its own base program and programSignature (a define of its
 * own; colour alone shares one signature). Its faded copy does not keep the
 * define (Material.clone drops `defines`), so only variant counts can rest on it.
 */
function ownProgram<T extends THREE.Material>(m: T, tag: string): T {
  m.defines = { ...(m.defines ?? {}), [tag]: '' };
  return m;
}

/** A server object (setup group): part_N groups, one mesh each. */
function creature(name: string, materials: THREE.Material[]): THREE.Group {
  const root = new THREE.Group();
  root.name = name;
  root.userData[PHYSICS_STATE_KEY] = 0;
  materials.forEach((m, i) => {
    const part = new THREE.Group();
    part.name = `part_${i === materials.length - 1 ? 16 : i}`;
    part.add(new THREE.Mesh(new THREE.BoxGeometry(), m));
    root.add(part);
  });
  return root;
}

function setup(opts: { variants: boolean; before?: THREE.Object3D[]; sliced?: boolean }) {
  const clock = { ms: 0 };
  const { renderer, stub } = createStubRenderer(64, 64, { extensions: opts.sliced ? [] : [PARALLEL_COMPILE_EXT] });
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x808080, 10, 500);
  for (let i = 0; i < POINT_LIGHTS; i++) scene.add(new THREE.PointLight(0xffffff, 0, 10, 1));
  scene.add(new THREE.DirectionalLight(0xffffff, 1), new THREE.AmbientLight(0x404040));
  const camera = new THREE.PerspectiveCamera(55, 16 / 9, 0.1, 2000);
  camera.position.set(0, 2, 10);
  camera.updateMatrixWorld(true);
  const skin = surface({ map: tex(), side: THREE.DoubleSide });
  const cloth = surface({ map: tex(), side: THREE.FrontSide });
  // The arrival ring as the cover warm first sees it: a grocer standing indoors, the player outdoors.
  const grocer = creature('server_7a9b4024_Fispur Ansel the Grocer', [cloth, skin]);
  const player = creature('player_+Perf Tester', [cloth, skin]);
  for (const o of opts.before ?? []) scene.add(o);
  scene.add(grocer, player);
  scene.updateMatrixWorld(true);

  // A slow machine: the scene's compileAsync stays pending until released.
  const held: Array<() => void> = [];
  const compileAsync = renderer.compileAsync.bind(renderer);
  renderer.compileAsync = (s, c, t) => {
    const p = compileAsync(s, c, t);
    if (s !== scene) return p;
    return new Promise(res => { held.push(() => { void p.then(res); }); });
  };
  const env = { covered: true };
  const variants = new WeakMap<THREE.Material, THREE.Material>();
  const variantForCalls = { n: 0 };
  const warm = new RendererWarmup(renderer, scene, camera, {
    isCovered: () => env.covered,
    contentVersion: () => scene.children.length,
    clock: () => clock.ms,
    ...(opts.variants ? {
      // main.ts's variantFor: a server object's lit (or basic) surface, faded.
      variantFor: (o: THREE.Object3D, m: THREE.Material) => {
        variantForCalls.n++;
        let server = false;
        for (let q: THREE.Object3D | null = o; q; q = q.parent) if (q.userData[PHYSICS_STATE_KEY] !== undefined) server = true;
        if (!server || !(m instanceof THREE.MeshLambertMaterial || m instanceof THREE.MeshBasicMaterial)) return null;
        let v = variants.get(m);
        if (!v) { v = fadedMaterialVariant(m, (o as THREE.Mesh).geometry); variants.set(m, v); }
        return v;
      },
    } : {}),
  });
  const frame = () => { clock.ms += SLOW_FRAME_MS; warm.tick(clock.ms); };
  const settle = () => new Promise(res => setImmediate(res));
  return { clock, renderer, stub, scene, camera, warm, env, frame, settle, held, grocer, player, skin, cloth, variantForCalls };
}

/**
 * Run 1 of the 4x baseline, replayed: the cover warm starts, its compile is
 * still pending when a creature's CreateObject lands and the grocer's cell
 * lighting is applied, and the cover lifts before the compile resolves.
 * Returns the programs the first world draw after the cover creates.
 */
async function slowArrival(opts: { variants: boolean }) {
  const h = setup(opts);
  for (let i = 0; i < 4 && h.warm.stats.coverWarms === 0; i++) { h.frame(); await h.settle(); }
  expect(h.warm.stats.coverWarms).toBe(1);
  expect(h.warm.phaseName).toBe('compiling');
  // Under the cover, after the warm's traversal: Rand arrives (a head surface
  // with no map: its own key), and the grocer turns out to stand in a cell.
  const bareHead = surface({ color: 0xcc9977, side: THREE.FrontSide });
  const rand = creature('server_8000379b_Rand, Game Hunter', [h.cloth, bareHead]);
  h.scene.add(rand);
  setCellLighting(h.grocer, true);
  h.scene.updateMatrixWorld(true);
  // Up to CATCH_UP_SCAN_TICKS slow covered frames until the next whole-scene scan.
  for (let i = 0; i < CATCH_UP_SCAN_TICKS; i++) { h.frame(); await h.settle(); }
  expect(h.warm.phaseName).toBe('compiling'); // the slow compile has not resolved
  // The cover lifts (TunnelFadeOut's world draw, then Off).
  h.env.covered = false;
  h.frame();
  const created0 = h.stub.log.programsCreated;
  h.renderer.render(h.scene, h.camera);
  const worldDraw = h.stub.log.programsCreated - created0;
  const grocerHead = (h.grocer.getObjectByName('part_16')!.children[0] as THREE.Mesh).material as THREE.Material;
  return { h, rand, bareHead, grocerHead, worldDraw };
}

describe('PERF.p1-warm-misses - late content under a slow cover warm (KHR path)', () => {
  it('a creature that arrives and a cell-lighting swap made while the scene compile is pending are compiled under the cover', async () => {
    const { h, bareHead, grocerHead, worldDraw } = await slowArrival({ variants: false });
    expect(worldDraw).toBe(0);
    expect(h.warm.compiledMaterial(bareHead)).toBe(true);
    expect(h.warm.compiledMaterial(grocerHead)).toBe(true); // the cellobject clone, not the base
    expect(h.warm.stats.catchUpCompiles).toBeGreaterThanOrEqual(1);
    expect(h.warm.stats.sweepRenders).toBe(0); // the cover still lifted before the sweep: the hold is a separate change
  });

  it('a material swap alone (no content version change) is found by the next whole-scene scan, QUIET_MS later at 60 fps', async () => {
    const h = setup({ variants: false });
    for (let i = 0; i < 4 && h.warm.stats.coverWarms === 0; i++) { h.frame(); await h.settle(); }
    h.held.splice(0).forEach(r => r());
    await h.settle();
    const version = h.scene.children.length;
    const step = () => { h.clock.ms += 16; h.warm.tick(h.clock.ms); };
    const scans0 = h.warm.stats.catchUpScans;
    for (let i = 0; i < 100 && h.warm.stats.catchUpScans === scans0; i++) step(); // anchor: a whole-scene scan, nothing new
    expect(h.warm.stats.catchUpScans).toBe(scans0 + 1);
    const before = h.warm.stats.catchUpCompiles;
    setCellLighting(h.player, true);
    // 16 ms frames: QUIET_MS is the binding gate (CATCH_UP_SCAN_TICKS frames are shorter).
    expect(CATCH_UP_SCAN_TICKS * 16).toBeLessThan(QUIET_MS);
    const frames = Math.ceil(QUIET_MS / 16);
    for (let i = 1; i < frames; i++) step();
    expect(h.scene.children.length).toBe(version);
    expect(h.warm.stats.catchUpCompiles).toBe(before);
    step();
    expect(h.warm.stats.catchUpCompiles).toBe(before + 1);
    const created0 = h.stub.log.programsCreated;
    h.env.covered = false;
    h.renderer.render(h.scene, h.camera);
    expect(h.stub.log.programsCreated - created0).toBe(0);
  });

  it('the catch-up is transparent: no draw, no re-parenting, every mesh keeps its material, the render target is restored', async () => {
    const h = setup({ variants: true });
    const rt = new THREE.WebGLRenderTarget(4, 4);
    h.renderer.setRenderTarget(rt);
    const draws0 = h.stub.log.draws;
    for (let i = 0; i < 4 && h.warm.stats.coverWarms === 0; i++) { h.frame(); await h.settle(); }
    const late = creature('server_late', [ownProgram(surface({ map: tex(), side: THREE.FrontSide, alphaTest: 0.5 }), 'LATE')]);
    h.scene.add(late);
    h.scene.updateMatrixWorld(true);
    const parents = new Map<THREE.Object3D, THREE.Object3D | null>();
    const mats = new Map<THREE.Mesh, unknown>();
    h.scene.traverse(o => { parents.set(o, o.parent); if ((o as THREE.Mesh).isMesh) mats.set(o as THREE.Mesh, (o as THREE.Mesh).material); });
    for (let i = 0; i < CATCH_UP_SCAN_TICKS + 2; i++) { h.frame(); await h.settle(); }
    expect(h.warm.stats.catchUpCompiles).toBeGreaterThanOrEqual(1);
    expect(h.warm.stats.variantsCompiled).toBeGreaterThanOrEqual(3);
    expect(h.stub.log.draws).toBe(draws0); // still compiling: no sweep, and the catch-up never draws
    expect(h.renderer.getRenderTarget()).toBe(rt);
    h.scene.traverse(o => { expect(o.parent).toBe(parents.get(o)); });
    for (const [m, mat] of mats) expect(m.material).toBe(mat);
  });

  it('uncovered, nothing is scanned or compiled by the catch-up', () => {
    const h = setup({ variants: true });
    h.env.covered = false;
    const calls: unknown[] = [];
    const inner = h.renderer.compileAsync;
    h.renderer.compileAsync = (s, c, t) => { calls.push(s); return inner(s, c, t); };
    h.scene.add(creature('server_late', [surface({ color: 0x123456 })]));
    for (let i = 0; i < 6; i++) h.frame();
    expect(calls).toEqual([]);
    expect(h.warm.stats.catchUpCompiles).toBe(0);
    expect(h.warm.stats.variantsCompiled).toBe(0);
  });
});

describe('PERF.p1-warm-misses - covered-frame cost (the tunnel draws from the same thread)', () => {
  /** A warm that has started, with the scene compile released, on a 16 ms frame clock. */
  async function started(opts: { variants: boolean; before?: THREE.Object3D[] }) {
    const h = setup(opts);
    for (let i = 0; i < 4 && h.warm.stats.coverWarms === 0; i++) { h.frame(); await h.settle(); }
    h.held.splice(0).forEach(r => r());
    await h.settle();
    const step = () => { h.clock.ms += 16; h.warm.tick(h.clock.ms); };
    return { ...h, step };
  }

  it('a streamed subtree (noteAdded) is compiled the next frame; the whole scene is scanned at most every QUIET_MS', async () => {
    const h = await started({ variants: false });
    const scans0 = h.warm.stats.catchUpScans;
    for (let i = 0; i < 100 && h.warm.stats.catchUpScans === scans0; i++) h.step(); // anchor: a whole-scene scan
    const scans = h.warm.stats.catchUpScans, compiles = h.warm.stats.catchUpCompiles;
    expect(scans).toBe(scans0 + 1);
    const block = new THREE.Group();
    block.add(new THREE.Mesh(new THREE.BoxGeometry(), surface({ color: 0x224466, side: THREE.FrontSide })));
    h.scene.add(block);
    h.warm.noteAdded(block);
    h.step();
    expect(h.warm.stats.catchUpCompiles).toBe(compiles + 1);
    expect(h.warm.stats.catchUpScans).toBe(scans);
    // A subtree added below a scene child (a held item on a part: no noteAdded, no scene 'childadded') waits for the next whole-scene scan.
    const npc = creature('server_npc', [surface({ color: 0x446622, side: THREE.FrontSide })]);
    h.grocer.add(npc);
    for (let ms = 16; ms < QUIET_MS - 16; ms += 16) h.step();
    expect(h.warm.stats.catchUpCompiles).toBe(compiles + 1);
    expect(h.warm.stats.catchUpScans).toBe(scans);
    h.clock.ms += 16;
    h.step();
    expect(h.warm.stats.catchUpScans).toBe(scans + 1);
    expect(h.warm.stats.catchUpCompiles).toBe(compiles + 2);
  });

  it('the catch-up\'s textures upload under WARM_SLICE_BUDGET_MS a frame, not all at once', async () => {
    const h = await started({ variants: false });
    const uploads: number[] = [];
    const init = h.renderer.initTexture.bind(h.renderer);
    let thisFrame = 0;
    h.renderer.initTexture = (t: THREE.Texture) => { thisFrame++; h.clock.ms += 1; init(t); }; // 1 ms an upload
    const block = new THREE.Group();
    for (let i = 0; i < 60; i++) block.add(new THREE.Mesh(new THREE.BoxGeometry(), surface({ map: tex(), side: THREE.FrontSide })));
    h.scene.add(block);
    h.warm.noteAdded(block);
    // (Before QUIET_MS: after that the content has gone quiet and the existing re-warm re-runs initTextures over the scene.)
    for (let i = 0; i < 10; i++) { thisFrame = 0; h.step(); uploads.push(thisFrame); }
    expect(uploads.reduce((a, b) => a + b, 0)).toBe(60);
    expect(Math.max(...uploads)).toBeLessThanOrEqual(WARM_SLICE_BUDGET_MS + 1);
  });

  it('about 50 queued faded variants compile in a few batched compileAsync calls, not 50', async () => {
    // 50 distinct programs (a define each): colour alone would share one signature, so one variant.
    const crowd = Array.from({ length: 50 }, (_, i) => creature(`server_crowd_${i}`, [ownProgram(surface({ color: 0x010101 * (i + 1), side: THREE.FrontSide }), `CROWD_${i}`)]));
    const h = await started({ variants: true, before: crowd });
    let calls = 0;
    const inner = h.renderer.compileAsync;
    h.renderer.compileAsync = (s, c, t) => { calls++; return inner(s, c, t); };
    for (let i = 0; i < 20; i++) h.step();
    expect(h.warm.stats.variantsCompiled).toBeGreaterThanOrEqual(50);
    expect(calls).toBeLessThanOrEqual(5);
    expect(h.warm.stats.variantBatches).toBeLessThanOrEqual(5);
  });

  it('textures still queued when the cover lifts are dropped (their first draw uploads them), never uploaded under a later cover', async () => {
    const h = await started({ variants: false });
    const init = h.renderer.initTexture.bind(h.renderer);
    const uploaded: THREE.Texture[] = [];
    h.renderer.initTexture = (t: THREE.Texture) => { uploaded.push(t); h.clock.ms += 1; init(t); };
    const block = new THREE.Group();
    const late: THREE.Texture[] = [];
    for (let i = 0; i < 60; i++) { const t = tex(); late.push(t); block.add(new THREE.Mesh(new THREE.BoxGeometry(), surface({ map: t, side: THREE.FrontSide }))); }
    h.scene.add(block);
    h.warm.noteAdded(block);
    h.step(); // the catch-up queues 60, uploads about WARM_SLICE_BUDGET_MS of them
    const firstFrame = uploaded.length;
    expect(firstFrame).toBeLessThan(60);
    h.env.covered = false;
    h.step();
    // The next arrival: a new cover warm (its own initTextures pass), then covered frames with no new content.
    h.warm.requestWarm();
    h.env.covered = true;
    for (let i = 0; i < 200 && h.warm.stats.coverWarms < 2; i++) h.step();
    expect(h.warm.stats.coverWarms).toBe(2);
    const afterWarm = uploaded.length;
    for (let i = 0; i < 10; i++) h.step();
    expect(uploaded.length).toBe(afterWarm);
  });

  it('a variant batch whose compileAsync throws, or a texture upload that throws, is contained and not counted as compiled', async () => {
    const h = await started({ variants: true });
    const inner = h.renderer.compileAsync;
    let threw = 0;
    h.renderer.compileAsync = (s, c, t) => {
      // Only a variant batch: its items draw a faded (transparent) copy.
      let faded = false;
      s.traverse(o => { const m = (o as THREE.Mesh).material; if (m && !Array.isArray(m) && (m as THREE.Material).transparent) faded = true; });
      if (faded) { threw++; throw new Error('variant batch failed'); }
      return inner(s, c, t);
    };
    const lateTex = tex();
    const init = h.renderer.initTexture.bind(h.renderer);
    h.renderer.initTexture = (t: THREE.Texture) => { if (t === lateTex) throw new Error('texture upload failed'); init(t); };
    const after = creature('server_after', [surface({ map: lateTex, side: THREE.FrontSide })]);
    h.scene.add(after);
    h.warm.noteAdded(after);
    // 16 ms frames, well inside QUIET_MS: the catch-up's own queue and batches, not a re-warm.
    for (let i = 0; i < 6; i++) expect(() => h.step()).not.toThrow();
    expect(threw).toBeGreaterThanOrEqual(1);
    expect(h.warm.stats.variantsCompiled).toBe(0);
    expect(h.warm.stats.variantBatches).toBe(0);
    expect(h.warm.stats.compileErrors).toBeGreaterThanOrEqual(2);
  });

  it('a compileAsync that throws never leaves the warm stuck in compiling, and tick does not throw', async () => {
    const h = setup({ variants: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.renderer.compileAsync = () => { throw new Error('context lost mid-compile'); };
    h.warm.requestWarm();
    h.scene.add(creature('server_late', [surface({ color: 0x777777 })]));
    for (let i = 0; i < 6; i++) { expect(() => h.frame()).not.toThrow(); await h.settle(); }
    expect(h.warm.stats.coverWarms).toBeGreaterThanOrEqual(1);
    expect(h.warm.phaseName).not.toBe('compiling');
    expect(h.warm.stats.compileErrors).toBeGreaterThanOrEqual(1);
    expect(h.warm.tunnelHold).toBe(false); // a failed warm counts as done for the tunnel
    // Its catch-up compile of later content throws too: still contained.
    const errors = h.warm.stats.compileErrors;
    const later = creature('server_later', [surface({ color: 0x888888, side: THREE.FrontSide })]);
    h.scene.add(later);
    h.warm.noteAdded(later);
    expect(() => h.frame()).not.toThrow();
    expect(h.warm.stats.catchUpCompiles).toBeGreaterThanOrEqual(1);
    expect(h.warm.stats.compileErrors).toBeGreaterThan(errors);
    // One warning, with the error's message, however many warms threw.
    h.warm.requestWarm();
    for (let i = 0; i < 4; i++) h.frame();
    expect(h.warm.stats.coverWarms).toBeGreaterThanOrEqual(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('context lost mid-compile');
    warn.mockRestore();
  });
});

describe('PERF.p1-warm-misses - the materialize fade after the cover (KHR path)', () => {
  it('an object warmed outdoors that steps into a cell after the warm gets its cellobject clone\'s faded variant too', async () => {
    const h = setup({ variants: true });
    for (let i = 0; i < 4 && h.warm.stats.coverWarms === 0; i++) { h.frame(); await h.settle(); }
    h.held.splice(0).forEach(r => r());
    for (let i = 0; i < 4; i++) { h.frame(); await h.settle(); }
    setCellLighting(h.player, true); // the player's cell resolves after the warm: its parts swap to cellobject clones
    for (let i = 0; i < 10; i++) { h.frame(); await h.settle(); }
    h.env.covered = false;
    h.frame();
    h.renderer.render(h.scene, h.camera);
    const created0 = h.stub.log.programsCreated;
    for (const part of h.player.children) setPartTranslucency(part, 0.889);
    h.renderer.render(h.scene, h.camera);
    expect(h.stub.log.programsCreated - created0).toBe(0);
  });

  it('a static prop drawn first with a creature\'s material does not stop that creature\'s faded variant', async () => {
    // One MaterialFactory material per (surface, palette): a static prop can share it, and has no variant.
    const shared = surface({ map: tex(), side: THREE.FrontSide, vertexColors: true });
    const prop = new THREE.Group();
    prop.name = 'static_prop';
    prop.add(new THREE.Mesh(new THREE.BoxGeometry(), shared));
    const guard = creature('server_guard', [shared]);
    const h = setup({ variants: true, before: [prop, guard] });
    for (let i = 0; i < 4 && h.warm.stats.coverWarms === 0; i++) { h.frame(); await h.settle(); }
    h.held.splice(0).forEach(r => r());
    for (let i = 0; i < 10; i++) { h.frame(); await h.settle(); }
    h.env.covered = false;
    h.frame();
    h.renderer.render(h.scene, h.camera);
    const created0 = h.stub.log.programsCreated;
    for (const part of guard.children) setPartTranslucency(part, 0.5);
    h.renderer.render(h.scene, h.camera);
    expect(h.stub.log.programsCreated - created0).toBe(0);
  });

  it('the cover warm compiles the faded variants (variantFor) on the KHR path too: the player\'s fade then creates no program', async () => {
    const h = setup({ variants: true });
    for (let i = 0; i < 4 && h.warm.stats.coverWarms === 0; i++) { h.frame(); await h.settle(); }
    for (let i = 0; i < 4; i++) { h.frame(); await h.settle(); }
    h.held.splice(0).forEach(r => r());
    for (let i = 0; i < 10; i++) { h.frame(); await h.settle(); }
    expect(h.warm.stats.variantsCompiled).toBeGreaterThanOrEqual(2);
    h.env.covered = false;
    h.frame();
    h.renderer.render(h.scene, h.camera);
    // LoginComplete -> the server clears Hidden -> the player fades in, in Off.
    const created0 = h.stub.log.programsCreated;
    for (const part of h.player.children) setPartTranslucency(part, 0.889);
    h.renderer.render(h.scene, h.camera);
    expect(h.stub.log.programsCreated - created0).toBe(0);
  });

  it('without variantFor the same fade creates the faded program in that visible frame (the 4x run\'s state-0 part_16 miss)', async () => {
    const h = setup({ variants: false });
    for (let i = 0; i < 4 && h.warm.stats.coverWarms === 0; i++) { h.frame(); await h.settle(); }
    h.held.splice(0).forEach(r => r());
    for (let i = 0; i < 10; i++) { h.frame(); await h.settle(); }
    h.env.covered = false;
    h.frame();
    h.renderer.render(h.scene, h.camera);
    const created0 = h.stub.log.programsCreated;
    for (const part of h.player.children) setPartTranslucency(part, 0.889);
    h.renderer.render(h.scene, h.camera);
    expect(h.stub.log.programsCreated - created0).toBeGreaterThanOrEqual(1);
  });
});

/**
 * PERF.p1-warm-cost - the catch-up's main-thread cost under the tunnel. At a
 * 4x throttle (Arwic, 2026-11-30) every covered frame outlasted QUIET_MS, so
 * every frame ran a whole-scene scan, and the variant batches ran on top.
 */
describe('PERF.p1-warm-cost - the catch-up\'s cost under the tunnel (KHR path)', () => {
  /** The cover warm compiled and its variants drained, at slow frames. */
  async function warmed(opts: { variants: boolean }) {
    const h = setup(opts);
    for (let i = 0; i < 4 && h.warm.stats.coverWarms === 0; i++) { h.frame(); await h.settle(); }
    h.held.splice(0).forEach(r => r());
    for (let i = 0; i < CATCH_UP_SCAN_TICKS * 2; i++) { h.frame(); await h.settle(); }
    return h;
  }

  it('at slow covered frames (each longer than QUIET_MS) consecutive whole-scene scans are exactly CATCH_UP_SCAN_TICKS frames apart, counted afresh from a cover warm\'s traversal', async () => {
    expect(CATCH_UP_SCAN_TICKS).toBe(8); // golden: one scan in 8 slow frames
    expect(SLOW_FRAME_MS).toBeGreaterThan(QUIET_MS);
    const h = await warmed({ variants: false });
    const scanTicks: number[] = [];
    for (let i = 0; i < CATCH_UP_SCAN_TICKS * 4 + 1; i++) {
      const before = h.warm.stats.catchUpScans;
      h.frame();
      await h.settle();
      if (h.warm.stats.catchUpScans > before) scanTicks.push(i);
    }
    expect(scanTicks.length).toBeGreaterThanOrEqual(4);
    for (let k = 1; k < scanTicks.length; k++) expect(scanTicks[k] - scanTicks[k - 1]).toBe(CATCH_UP_SCAN_TICKS);
    // A re-warm (an arrival) 5 frames after a scan: its traversal restarts the count.
    const anchor = h.warm.stats.catchUpScans;
    for (let i = 0; i < 40 && h.warm.stats.catchUpScans === anchor; i++) { h.frame(); await h.settle(); }
    for (let i = 0; i < 5; i++) { h.frame(); await h.settle(); }
    const warms = h.warm.stats.coverWarms;
    h.warm.requestWarm();
    h.frame(); // the cover warm starts (its scene compile is held open)
    await h.settle();
    expect(h.warm.stats.coverWarms).toBe(warms + 1);
    const scans = h.warm.stats.catchUpScans;
    let n = 0;
    while (h.warm.stats.catchUpScans === scans && n < 40) { h.frame(); await h.settle(); n++; }
    expect(n).toBe(CATCH_UP_SCAN_TICKS);
  });

  it('stats: catchUpMsTotal / catchUpScanMsTotal / variantMsTotal add the clock time of the catch-up, its whole-scene traversals and the variant batches; variantQueueMax and texturesDrained count the queue and the uploads', async () => {
    const crowd = Array.from({ length: 10 }, (_, i) => creature(`server_crowd_${i}`, [ownProgram(surface({ color: 0x020202 * (i + 1), side: THREE.FrontSide }), `CROWD_${i}`)]));
    const h = setup({ variants: true, before: crowd });
    for (let i = 0; i < 4 && h.warm.stats.coverWarms === 0; i++) { h.frame(); await h.settle(); }
    // Every queued variant at once: 10 crowd surfaces plus the shared cloth and skin.
    expect(h.warm.stats.variantQueueMax).toBe(12);
    h.held.splice(0).forEach(r => r());
    await h.settle();
    const inner = h.renderer.compileAsync;
    h.renderer.compileAsync = (s, c, t) => {
      let faded = false;
      s.traverse(o => { const m = (o as THREE.Mesh).material; if (m && !Array.isArray(m) && (m as THREE.Material).transparent) faded = true; });
      h.clock.ms += faded ? 7 : 5; // a variant batch 7 ms, a catch-up compile 5 ms
      return inner(s, c, t);
    };
    const s0 = { ...h.warm.stats };
    const late = creature('server_late', [surface({ map: tex(), side: THREE.FrontSide }), surface({ map: tex(), side: THREE.FrontSide }), surface({ map: tex(), side: THREE.FrontSide })]);
    h.scene.add(late);
    h.warm.noteAdded(late);
    // A whole-scene traversal costs 11 ms on this clock.
    const traverse = h.scene.traverse.bind(h.scene);
    h.scene.traverse = (cb: (o: THREE.Object3D) => void) => { h.clock.ms += 11; traverse(cb); };
    for (let i = 0; i < 20; i++) { h.clock.ms += 16; h.warm.tick(h.clock.ms); }
    const d = <K extends keyof typeof s0>(k: K) => h.warm.stats[k] - s0[k];
    expect(d('catchUpCompiles')).toBeGreaterThanOrEqual(1);
    expect(d('catchUpScans')).toBeGreaterThanOrEqual(1);
    expect(d('variantBatches')).toBeGreaterThanOrEqual(1);
    expect(d('catchUpScanMsTotal')).toBe(11 * d('catchUpScans'));
    expect(d('catchUpMsTotal')).toBe(5 * d('catchUpCompiles') + 11 * d('catchUpScans'));
    expect(d('variantMsTotal')).toBe(7 * d('variantBatches'));
    expect(d('texturesDrained')).toBe(3);
  });

  it('a server object scene.add-ed without noteAdded while the scene compile is pending is compiled by the next slow frame, whatever the scan phase (scene childadded)', async () => {
    for (let phase = 0; phase < CATCH_UP_SCAN_TICKS; phase++) {
      const h = setup({ variants: false });
      for (let i = 0; i < 4 && h.warm.stats.coverWarms === 0; i++) { h.frame(); await h.settle(); }
      expect(h.warm.phaseName).toBe('compiling');
      const scans0 = h.warm.stats.catchUpScans;
      for (let i = 0; i < 40 && h.warm.stats.catchUpScans === scans0; i++) { h.frame(); await h.settle(); }
      for (let i = 0; i < phase; i++) { h.frame(); await h.settle(); }
      const head = surface({ color: 0xcc9977, side: THREE.FrontSide });
      h.scene.add(creature(`server_phase_${phase}`, [head])); // ServerObjectManager: scene.add, no noteAdded
      h.frame();
      expect(h.warm.phaseName).toBe('compiling');
      expect(h.warm.compiledMaterial(head), `phase ${phase}`).toBe(true);
    }
  });

  it('repeated fade cycles and new palette materials of an already-queued program queue no further variant and create no program; their fade later creates none either', async () => {
    const h = await warmed({ variants: true });
    const v0 = h.warm.stats.variantsCompiled, p0 = h.stub.log.programsCreated, skipped0 = h.warm.stats.variantsSkippedBySignature;
    const settleFrames = async () => { for (let i = 0; i < CATCH_UP_SCAN_TICKS * 2; i++) { h.frame(); await h.settle(); } };
    for (let cycle = 0; cycle < 3; cycle++) {
      // A materialize / death fade: fresh owned copies on every part, then the restore releases them.
      setObjectTranslucency(h.grocer, 0.5); setObjectTranslucency(h.player, 0.6);
      await settleFrames();
      setObjectTranslucency(h.grocer, 0); setObjectTranslucency(h.player, 0);
      await settleFrames();
    }
    // Ten spawns, each with its own palette's materials (same surfaces, new objects), mid materialize fade.
    const spawns = Array.from({ length: 10 }, (_, i) => creature(`server_palette_${i}`, [surface({ map: tex(), side: THREE.FrontSide }), surface({ map: tex(), side: THREE.DoubleSide })]));
    for (const c of spawns) { h.scene.add(c); setObjectTranslucency(c, 0.7); }
    await settleFrames();
    for (const c of spawns) setObjectTranslucency(c, 0);
    await settleFrames();
    expect(h.warm.stats.variantsCompiled).toBe(v0);
    expect(h.warm.stats.variantsSkippedBySignature - skipped0).toBeGreaterThanOrEqual(20);
    expect(h.stub.log.programsCreated - p0).toBe(0);
    h.env.covered = false;
    h.frame();
    h.renderer.render(h.scene, h.camera);
    const created0 = h.stub.log.programsCreated;
    for (const c of spawns) setObjectTranslucency(c, 0.5);
    h.renderer.render(h.scene, h.camera);
    expect(h.stub.log.programsCreated - created0).toBe(0);
  });

  it('programSignature never merges two programs: a material differing from a base in any one keyed input still gets its fade compiled under the cover (and a same-program twin is skipped)', async () => {
    type Spec = { name: string; mat: () => THREE.Material; mesh?: (m: THREE.Material) => THREE.Mesh; same?: string };
    const lambert = (p: THREE.MeshLambertMaterialParameters = {}) => surface({ map: tex(), side: THREE.FrontSide, ...p });
    const texFormat = (format: THREE.PixelFormat) => { const t = new THREE.DataTexture(new Uint8Array(2), 1, 1, format); t.needsUpdate = true; return t; };
    // Not used by the app today; keyed so a future use cannot share a faded program by accident.
    const videoTex = (cs: THREE.ColorSpace) => { const t = tex() as THREE.DataTexture & { isVideoTexture?: boolean; update?: () => void }; t.isVideoTexture = true; t.update = () => {}; t.colorSpace = cs; return t; };
    const cubeUv = (h: number) => { const t = new THREE.DataTexture(new Uint8Array(4 * h * h), h, h); t.mapping = THREE.CubeUVReflectionMapping; t.needsUpdate = true; return t; };
    const noNormals = () => { const g = new THREE.BoxGeometry(); g.deleteAttribute('normal'); return g; };
    const rgba = () => { const g = new THREE.BoxGeometry(); g.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(g.attributes.position.count * 4), 4)); return g; };
    const specs: Spec[] = [
      { name: 'base', mat: () => lambert() },
      { name: 'type', mat: () => markSharedMaterial(applyRetailLighting(new THREE.MeshBasicMaterial({ map: tex() }), 'object')) },
      { name: 'customKey', mat: () => markSharedMaterial(applyRetailLighting(new THREE.MeshLambertMaterial({ map: tex() }), 'cellobject')) },
      { name: 'defines', mat: () => ownProgram(lambert(), 'SIG_DEFINE') },
      { name: 'noMap', mat: () => surface({ side: THREE.FrontSide }) },
      { name: 'alphaMap', mat: () => lambert({ alphaMap: tex() }) },
      { name: 'emissiveMap', mat: () => lambert({ emissiveMap: tex() }) },
      { name: 'lightMap', mat: () => lambert({ lightMap: tex() }) },
      { name: 'aoMap', mat: () => lambert({ aoMap: tex() }) },
      { name: 'specularMap', mat: () => lambert({ specularMap: tex() }) },
      { name: 'bumpMap', mat: () => lambert({ bumpMap: tex() }) },
      { name: 'normalMap', mat: () => lambert({ normalMap: tex() }) },
      { name: 'normalMapFormat', mat: () => lambert({ normalMap: texFormat(THREE.RGFormat) }) },
      { name: 'videoMapSrgb', mat: () => lambert({ map: videoTex(THREE.SRGBColorSpace) }) },
      { name: 'videoMapLinear', mat: () => lambert({ map: videoTex(THREE.LinearSRGBColorSpace) }) },
      { name: 'videoEmissiveSrgb', mat: () => lambert({ emissiveMap: videoTex(THREE.SRGBColorSpace) }) },
      { name: 'videoEmissiveLinear', mat: () => lambert({ emissiveMap: videoTex(THREE.LinearSRGBColorSpace) }) },
      { name: 'clip1', mat: () => lambert({ clippingPlanes: [new THREE.Plane()] }) },
      { name: 'clip2', mat: () => lambert({ clippingPlanes: [new THREE.Plane(), new THREE.Plane()] }) },
      { name: 'clip2Intersect', mat: () => lambert({ clippingPlanes: [new THREE.Plane(), new THREE.Plane()], clipIntersection: true }) },
      { name: 'envCubeUV64', mat: () => lambert({ envMap: cubeUv(64) }) },
      { name: 'envCubeUV128', mat: () => lambert({ envMap: cubeUv(128) }) },
      { name: 'displacementMap', mat: () => lambert({ displacementMap: tex() }) },
      { name: 'combine', mat: () => lambert({ combine: THREE.MixOperation }) },
      { name: 'doubleSided', mat: () => lambert({ side: THREE.DoubleSide }) },
      { name: 'backSided', mat: () => lambert({ side: THREE.BackSide }) },
      { name: 'vertexColors', mat: () => lambert({ vertexColors: true }) },
      { name: 'flatShading', mat: () => lambert({ flatShading: true }) },
      { name: 'premultipliedAlpha', mat: () => lambert({ premultipliedAlpha: true }) },
      { name: 'toneMapped', mat: () => lambert({ toneMapped: false }) },
      { name: 'dithering', mat: () => lambert({ dithering: true }) },
      { name: 'fog', mat: () => lambert({ fog: false }) },
      { name: 'alphaHash', mat: () => lambert({ alphaHash: true }) },
      { name: 'alphaToCoverage', mat: () => lambert({ alphaToCoverage: true }) },
      // The fade overwrites these (transparent, alpha test 0): keyed out, so they share the base's variant.
      { name: 'alphaTest', mat: () => lambert({ alphaTest: 0.5 }), same: 'base' },
      { name: 'transparent', mat: () => lambert({ transparent: true, blending: THREE.AdditiveBlending }), same: 'base' },
      { name: 'instanced', mat: () => lambert(), mesh: m => new THREE.InstancedMesh(new THREE.BoxGeometry(), m, 2) },
      { name: 'noNormals', mat: () => lambert(), mesh: m => new THREE.Mesh(noNormals(), m) },
      { name: 'rgbaColors', mat: () => lambert({ vertexColors: true }), mesh: m => new THREE.Mesh(rgba(), m) },
    ];
    const build = (spec: Spec, i: number) => {
      const root = new THREE.Group();
      root.name = `server_sig_${spec.name}_${i}`;
      root.userData[PHYSICS_STATE_KEY] = 0;
      const part = new THREE.Group();
      part.name = 'part_0';
      const m = spec.mat();
      (m as THREE.MeshLambertMaterial).color?.setHex(i ? 0x224466 : 0x112233); // the twin differs in colour only
      part.add(spec.mesh ? spec.mesh(m) : new THREE.Mesh(new THREE.BoxGeometry(), m));
      root.add(part);
      return root;
    };
    const objects = specs.flatMap(spec => [build(spec, 0), build(spec, 1)]);
    // Every spec has its own signature (but the keyed-out ones share base's); each twin shares its spec's.
    const sigOf = (o: THREE.Object3D) => { const m = o.getObjectByProperty('isMesh', true) as THREE.Mesh; return programSignature(m, m.material as THREE.Material); };
    const sigs = new Map(specs.map((spec, k) => [spec.name, sigOf(objects[2 * k])]));
    const twinSigs = specs.map((_, k) => sigOf(objects[2 * k + 1])); // before the fade swaps in owned copies
    const h = setup({ variants: true, before: objects });
    for (let i = 0; i < 4 && h.warm.stats.coverWarms === 0; i++) { h.frame(); await h.settle(); }
    h.held.splice(0).forEach(r => r());
    for (let i = 0; i < 20; i++) { h.frame(); await h.settle(); }
    expect(h.warm.stats.variantsSkippedBySignature).toBeGreaterThanOrEqual(specs.length);
    h.env.covered = false;
    h.frame();
    h.renderer.render(h.scene, h.camera);
    const created0 = h.stub.log.programsCreated;
    for (const o of objects) setObjectTranslucency(o, 0.5);
    h.renderer.render(h.scene, h.camera);
    expect(h.stub.log.programsCreated - created0).toBe(0); // no fade program left for a visible frame
    // After the program check, so a mutant that merges two programs fails on the programs first.
    specs.forEach((spec, k) => expect(twinSigs[k], spec.name).toBe(sigs.get(spec.name)));
    for (const spec of specs) if (spec.same) expect(sigs.get(spec.name), spec.name).toBe(sigs.get(spec.same));
    expect(new Set(sigs.values()).size).toBe(specs.filter(x => !x.same).length);
  });

  it('a variant whose object despawns before its batch hands its signature to a waiting material, whose fade then creates no program', async () => {
    // A faded program of its own (a define would not do: Material.clone drops it, so the fade copy loses it).
    const spec = () => surface({ map: tex(), side: THREE.BackSide, dithering: true });
    const gone = creature('server_gone', [spec()]);
    const h = setup({ variants: true, before: [gone] });
    for (let i = 0; i < 4 && h.warm.stats.coverWarms === 0; i++) { h.frame(); await h.settle(); }
    const compiled0 = h.warm.stats.variantsCompiled;
    h.scene.remove(gone); // queued by the cover warm, not batched yet
    const stays = creature('server_stays', [spec()]);
    h.scene.add(stays);
    h.frame(); // the catch-up skips stays' material (same signature), then the batch drops gone's unit
    await h.settle();
    h.held.splice(0).forEach(r => r());
    for (let i = 0; i < 10; i++) { h.frame(); await h.settle(); }
    expect(h.warm.stats.variantsSkippedBySignature).toBeGreaterThanOrEqual(1);
    expect(h.warm.stats.variantsCompiled).toBeGreaterThan(compiled0);
    h.env.covered = false;
    h.frame();
    h.renderer.render(h.scene, h.camera);
    const created0 = h.stub.log.programsCreated;
    setObjectTranslucency(stays, 0.5);
    h.renderer.render(h.scene, h.camera);
    expect(h.stub.log.programsCreated - created0).toBe(0);
  });

  /** Whether a compile batch draws a faded (transparent) copy: a variant batch. */
  const drawsFaded = (s: THREE.Object3D) => {
    let faded = false;
    s.traverse(o => { const m = (o as THREE.Mesh).material; if (m && !Array.isArray(m) && (m as THREE.Material).transparent) faded = true; });
    return faded;
  };

  for (const path of ['KHR', 'sliced'] as const) {
    it(`a variant batch that throws once frees its signature: a later same-program creature's fade still creates no program (${path} path)`, async () => {
      const spec = () => surface({ map: tex(), side: THREE.BackSide, dithering: true });
      const first = creature('server_first', [spec()]);
      const h = setup({ variants: true, before: [first], sliced: path === 'sliced' });
      h.held.splice(0).forEach(r => r());
      let thrown = 0;
      if (path === 'KHR') {
        const inner = h.renderer.compileAsync;
        h.renderer.compileAsync = (sc, c, t) => {
          if (thrown === 0 && drawsFaded(sc)) { thrown++; throw new Error('variant batch failed'); }
          return inner(sc, c, t);
        };
      } else {
        const inner = h.renderer.compile.bind(h.renderer);
        h.renderer.compile = (sc, c, t) => {
          if (thrown === 0 && drawsFaded(sc)) { thrown++; throw new Error('variant compile failed'); }
          return inner(sc, c, t);
        };
      }
      for (let i = 0; i < 40 && thrown === 0; i++) { expect(() => h.frame()).not.toThrow(); await h.settle(); h.held.splice(0).forEach(r => r()); }
      expect(thrown).toBe(1);
      const later = creature('server_later', [spec()]);
      h.scene.add(later);
      for (let i = 0; i < 30; i++) { h.frame(); await h.settle(); h.held.splice(0).forEach(r => r()); }
      expect(h.warm.stats.compileErrors).toBeGreaterThanOrEqual(1);
      h.env.covered = false;
      h.frame();
      h.renderer.render(h.scene, h.camera);
      const created0 = h.stub.log.programsCreated;
      setObjectTranslucency(later, 0.5);
      h.renderer.render(h.scene, h.camera);
      expect(h.stub.log.programsCreated - created0).toBe(0);
    });
  }

  it('one new scene child a frame at 60 fps costs a catch-up compile at most every SCENE_ADDED_MERGE_MS, and each is still compiled within it', async () => {
    const h = await warmed({ variants: false });
    const step = () => { h.clock.ms += 16; h.warm.tick(h.clock.ms); };
    step();
    const compiles0 = h.warm.stats.catchUpCompiles;
    const TICKS = 160;
    const heads: Array<{ mat: THREE.Material; at: number }> = [];
    let worst = 0;
    for (let i = 0; i < TICKS; i++) {
      const head = surface({ color: 0x010203 * (i + 1), side: THREE.FrontSide });
      h.scene.add(creature(`server_stream_${i}`, [head]));
      heads.push({ mat: head, at: i });
      step();
      for (const x of heads.splice(0)) {
        if (h.warm.compiledMaterial(x.mat)) worst = Math.max(worst, i - x.at + 1);
        else heads.push(x);
      }
    }
    expect(h.warm.stats.catchUpCompiles - compiles0).toBeLessThanOrEqual(Math.floor(TICKS * 16 / SCENE_ADDED_MERGE_MS) + 1);
    expect(worst).toBeLessThanOrEqual(Math.ceil(SCENE_ADDED_MERGE_MS / 16) + 1);
  });
});
