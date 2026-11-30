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
import { RendererWarmup, PARALLEL_COMPILE_EXT, QUIET_MS, WARM_SLICE_BUDGET_MS } from '../packages/renderer/src/scene/RendererWarmup.js';
import { createStubRenderer } from './_harness/stubGl.js';
import { applyRetailLighting, setCellLighting } from '../packages/renderer/src/models/RetailLighting.js';
import { markSharedMaterial } from '../packages/renderer/src/models/MaterialOwnership.js';
import { setPartTranslucency, fadedMaterialVariant, PHYSICS_STATE_KEY } from '../packages/renderer/src/models/ObjectTranslucency.js';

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

function setup(opts: { variants: boolean; before?: THREE.Object3D[] }) {
  const clock = { ms: 0 };
  const { renderer, stub } = createStubRenderer(64, 64, { extensions: [PARALLEL_COMPILE_EXT] });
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
  const warm = new RendererWarmup(renderer, scene, camera, {
    isCovered: () => env.covered,
    contentVersion: () => scene.children.length,
    clock: () => clock.ms,
    ...(opts.variants ? {
      // main.ts's variantFor: a server object's lit surface, faded.
      variantFor: (o: THREE.Object3D, m: THREE.Material) => {
        let server = false;
        for (let q: THREE.Object3D | null = o; q; q = q.parent) if (q.userData[PHYSICS_STATE_KEY] !== undefined) server = true;
        if (!server || !(m instanceof THREE.MeshLambertMaterial)) return null;
        let v = variants.get(m);
        if (!v) { v = fadedMaterialVariant(m, (o as THREE.Mesh).geometry); variants.set(m, v); }
        return v;
      },
    } : {}),
  });
  const frame = () => { clock.ms += SLOW_FRAME_MS; warm.tick(clock.ms); };
  const settle = () => new Promise(res => setImmediate(res));
  return { clock, renderer, stub, scene, camera, warm, env, frame, settle, held, grocer, player, skin, cloth };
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
  for (let i = 0; i < 3; i++) { h.frame(); await h.settle(); }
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

  it('a material swap alone (no content version change) is found within QUIET_MS of covered frames', async () => {
    const h = setup({ variants: false });
    for (let i = 0; i < 4 && h.warm.stats.coverWarms === 0; i++) { h.frame(); await h.settle(); }
    h.held.splice(0).forEach(r => r());
    await h.settle();
    const version = h.scene.children.length;
    const t = h.clock.ms + QUIET_MS;
    h.clock.ms = t;
    h.warm.tick(t); // a whole-scene scan: nothing new
    const before = h.warm.stats.catchUpCompiles;
    setCellLighting(h.player, true);
    h.clock.ms = t + QUIET_MS - 1;
    h.warm.tick(h.clock.ms);
    expect(h.scene.children.length).toBe(version);
    expect(h.warm.stats.catchUpCompiles).toBe(before);
    h.clock.ms = t + QUIET_MS;
    h.warm.tick(h.clock.ms);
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
    const late = creature('server_late', [surface({ map: tex(), side: THREE.FrontSide, alphaTest: 0.5 })]);
    h.scene.add(late);
    h.scene.updateMatrixWorld(true);
    const parents = new Map<THREE.Object3D, THREE.Object3D | null>();
    const mats = new Map<THREE.Mesh, unknown>();
    h.scene.traverse(o => { parents.set(o, o.parent); if ((o as THREE.Mesh).isMesh) mats.set(o as THREE.Mesh, (o as THREE.Mesh).material); });
    for (let i = 0; i < 6; i++) { h.frame(); await h.settle(); }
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
    h.clock.ms += QUIET_MS;
    h.step(); // anchor: a whole-scene scan
    const scans = h.warm.stats.catchUpScans, compiles = h.warm.stats.catchUpCompiles;
    const block = new THREE.Group();
    block.add(new THREE.Mesh(new THREE.BoxGeometry(), surface({ color: 0x224466, side: THREE.FrontSide })));
    h.scene.add(block);
    h.warm.noteAdded(block);
    h.step();
    expect(h.warm.stats.catchUpCompiles).toBe(compiles + 1);
    expect(h.warm.stats.catchUpScans).toBe(scans);
    // An object added without noteAdded (a server object) waits for the next whole-scene scan.
    const npc = creature('server_npc', [surface({ color: 0x446622, side: THREE.FrontSide })]);
    h.scene.add(npc);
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
    const crowd = Array.from({ length: 50 }, (_, i) => creature(`server_crowd_${i}`, [surface({ color: 0x010101 * (i + 1), side: THREE.FrontSide })]));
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
    h.scene.add(creature('server_later', [surface({ color: 0x888888, side: THREE.FrontSide })]));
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
