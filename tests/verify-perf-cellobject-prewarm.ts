/**
 * PERF.cellobject-prewarm — the cover warm compiles the `cellobject` and
 * faded programs no scene holds at cover time (models/PlayWarmSet through
 * scene/RendererWarmup's `warmSet`), so play links none of them.
 *
 * Production (a week of first minutes): on Windows / D3D11 a
 * `Lambert/cellobject:*` program linked after the cover cost p90 280 ms, max
 * 1,345 ms each; the kinds seen most were `mf2`, `mf`, `if2o`, `m`, `m2`, none
 * ever compiled by a warm.
 *
 * Everything here runs the shipped code on a real THREE.WebGLRenderer over the
 * recording stub context (tests/_harness/stubGl.ts): three.js's own
 * WebGLPrograms decides which program a draw gets, so "zero programs created
 * after the warm" is key equality as three.js computes it, and the control
 * run (no warm set) shows the same draws do create programs without it.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import { SurfaceType } from '../packages/dat-parser/src/file-types/Surface.js';
import { RendererWarmup, PARALLEL_COMPILE_EXT, WARM_VIEW_KEY } from '../packages/renderer/src/scene/RendererWarmup.js';
import {
  buildPlayWarmSet, PLAY_WARM_CLIP_NAMES, PLAY_WARM_EMPTY_PART_NAMES, PLAY_WARM_KINDS, PLAY_WARM_NAV_LINES_NAME, PLAY_WARM_PARTICLE_NAMES,
  PLAY_WARM_PUNCH_NAMES,
} from '../packages/renderer/src/models/PlayWarmSet.js';
import { NavLinesOverlay } from '../packages/renderer/src/scene/NavLines.js';
import { createLitSurfaceMaterial } from '../packages/renderer/src/models/MaterialFactory.js';
import {
  cellObjectVariantOf, pointLightRule, retailLightingKindOf, setCellLighting,
} from '../packages/renderer/src/models/RetailLighting.js';
import { isSharedMaterial, markSharedMaterial } from '../packages/renderer/src/models/MaterialOwnership.js';
import { setPartTranslucency, PHYSICS_STATE_KEY } from '../packages/renderer/src/models/ObjectTranslucency.js';
import { programKindLabel } from '../packages/renderer/src/telemetry/MainThreadCost.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { drawsFromDelayedList } from '../packages/renderer/src/models/RetailLighting.js';
import { existsSync } from 'node:fs';
import { creatureModeWarmView } from '../packages/renderer/src/ui/CreatureViewRender.js';
import { portalPunchEraseMaterial, portalPunchMarkMaterial } from '../packages/renderer/src/world/PortalPunch.js';
import { createStubRenderer } from './_harness/stubGl.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const FRAME_MS = 16;
const LINK_MS = 160;
/** The pinned light total stands in for DatLightBudget's fixedLightCount (78 at end of retail, 49 seen in AC1999). */
const POINT_LIGHTS = 6;

function tex(): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array(4), 1, 1);
  t.needsUpdate = true;
  return t;
}

/** The four lit surfaces MaterialFactory makes (map / solid × front / double), as its cache hands them out: shared. */
function litSurfaces(): THREE.MeshLambertMaterial[] {
  const out: THREE.MeshLambertMaterial[] = [];
  for (const textured of [true, false]) {
    for (const frontSide of [true, false]) {
      out.push(markSharedMaterial(createLitSurfaceMaterial({
        type: textured ? SurfaceType.Base1Image : SurfaceType.Base1Solid,
        translucency: 0, texture: textured ? tex() : null, colorValue: 0x884422, luminosity: 0, frontSide,
      })));
    }
  }
  return out;
}

/** A server object (a creature, the player): one part per lit surface, in front of the camera. */
function serverObject(name: string): THREE.Group {
  const root = new THREE.Group();
  root.name = name;
  root.userData[PHYSICS_STATE_KEY] = 0;
  litSurfaces().forEach((m, i) => {
    const part = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), m);
    mesh.frustumCulled = false;
    part.add(mesh);
    part.position.set(i, 0, 0);
    root.add(part);
  });
  return root;
}

/** A cell's instanced furniture as EnvCellRenderer's `envfurninst` pool builds it (SceneryInstancePool: the cell variant on an InstancedMesh). */
function instancedFurniture(): THREE.Group {
  const group = new THREE.Group();
  for (const m of litSurfaces()) {
    const box = new THREE.BoxGeometry();
    const inst = new THREE.InstancedMesh(box, cellObjectVariantOf(m, box), 3);
    inst.frustumCulled = false;
    group.add(inst);
  }
  return group;
}

function buildWorld(fog: boolean) {
  const scene = new THREE.Scene();
  if (fog) scene.fog = new THREE.Fog(0x808080, 10, 500);
  const camera = new THREE.PerspectiveCamera(55, 16 / 9, 0.1, 2000);
  camera.position.set(0, 0, 10);
  camera.updateMatrixWorld(true);
  for (let i = 0; i < POINT_LIGHTS; i++) {
    const l = new THREE.PointLight(0xffffff, i === 0 ? 1 : 0, 10, 1);
    l.position.set(i, 1, 0);
    scene.add(l);
  }
  scene.add(new THREE.DirectionalLight(0xffffff, 1), new THREE.AmbientLight(0x404040));
  // The outdoor scene a login cover sees: a creature in the landscape pass, nothing in a cell, nothing fading.
  const outdoor = serverObject('outdoor');
  scene.add(outdoor);
  scene.updateMatrixWorld(true);
  return { scene, camera, outdoor };
}

const settle = () => new Promise(res => setImmediate(res));

interface RunOpts { parallel: boolean; warmSet: boolean; fog?: boolean; extra?: THREE.Object3D }

/** A cover warm to its end (compile, extras, sweep), then the cover lifts and the world draws once. */
async function warmThenUncover(o: RunOpts) {
  const clock = { ms: 0 };
  const { renderer, stub } = createStubRenderer(64, 64, {
    extensions: o.parallel ? [PARALLEL_COMPILE_EXT] : [],
    onLinkWait: () => { clock.ms += LINK_MS; },
  });
  const w = buildWorld(o.fog ?? true);
  if (o.extra) { w.scene.add(o.extra); w.scene.updateMatrixWorld(true); }
  const env = { covered: true };
  let set: THREE.Object3D[] | null = null;
  const warm = new RendererWarmup(renderer, w.scene, w.camera, {
    isCovered: () => env.covered, contentVersion: () => 1, clock: () => clock.ms,
    ...(o.warmSet ? { warmSet: () => (set ??= buildPlayWarmSet(creatureModeWarmView())) } : {}),
  });
  const perTick: number[] = [];
  let ticks = 0;
  const cover = async () => {
    env.covered = true;
    warm.requestWarm();
    const sweeps0 = warm.stats.sweepRenders;
    for (let i = 0; i < 1000; i++) {
      clock.ms += FRAME_MS;
      const l0 = stub.log.linkWaits;
      warm.tick(clock.ms);
      perTick.push(stub.log.linkWaits - l0);
      ticks++;
      await settle();
      if (i > 5 && !warm.busy && warm.stats.sweepRenders >= sweeps0 + 5) break;
    }
    env.covered = false;
    clock.ms += FRAME_MS;
    warm.tick(clock.ms);
    renderer.render(w.scene, w.camera);
  };
  await cover();
  const labels = () => (renderer.info.programs ?? []).map(p => programKindLabel(p));
  /** Run `act`, draw a frame, and report the programs it created (by kind label). */
  const draw = (act: () => void): string[] => {
    const before = new Set(renderer.info.programs ?? []);
    act();
    w.scene.updateMatrixWorld(true);
    renderer.render(w.scene, w.camera);
    return (renderer.info.programs ?? []).filter(p => !before.has(p)).map(p => programKindLabel(p));
  };
  return { renderer, stub, warm, clock, env, perTick, cover, labels, draw, ticks: () => ticks, set: () => set, ...w };
}

/** Everything play does with a lit surface that the outdoor scene at cover time never showed. */
function playSequence(h: Awaited<ReturnType<typeof warmThenUncover>>): Record<string, string[]> {
  const created: Record<string, string[]> = {};
  // 1. The creature walks into a building: every part takes its `cellobject` variant.
  created.enterCell = h.draw(() => setCellLighting(h.outdoor, true));
  // 2. It fades there (a death, a cloak): each part's own faded copy of the cell variant.
  created.fadeInCell = h.draw(() => { for (const part of h.outdoor.children) setPartTranslucency(part, 0.5); });
  // 3. A creature materializes outdoors: the faded landscape copies.
  const outdoorSpawn = serverObject('outdoorSpawn');
  created.fadeOutdoors = h.draw(() => {
    h.scene.add(outdoorSpawn);
    for (const part of outdoorSpawn.children) setPartTranslucency(part, 0.5);
  });
  // 4. A creature spawns inside a cell (new materials, never in the scene under the cover) and materializes.
  const spawn = serverObject('spawn');
  created.spawnInCell = h.draw(() => { setCellLighting(spawn, true); h.scene.add(spawn); });
  created.spawnFades = h.draw(() => { for (const part of spawn.children) setPartTranslucency(part, 0.3); });
  // 5. A cell's instanced furniture streams in.
  const furniture = instancedFurniture();
  created.furniture = h.draw(() => { h.scene.add(furniture); });
  // 6. ...and the play-time warm's upload draw takes it (the unlit override program per object kind).
  created.upload = h.draw(() => {
    h.warm.noteAdded(furniture);
    h.warm.noteAdded(spawn);
    h.clock.ms += FRAME_MS;
    h.warm.tick(h.clock.ms);
  });
  return created;
}

const total = (c: Record<string, string[]>) => Object.values(c).reduce((n, l) => n + l.length, 0);

afterEach(() => { pointLightRule.value = 'd3d'; });

describe('PERF.cellobject-prewarm — the fixed set (models/PlayWarmSet)', () => {
  it('holds 4 lit bases × 5 kinds, an emitter\'s five draws and a portal punch, each a detached drawable built by the shipped surface / cell / fade / viewport / punch functions', () => {
    const view = creatureModeWarmView();
    const set = buildPlayWarmSet(view);
    // PERF.prewarm-lightless-variants: 16 drawables before (4 × cell, cell-instanced, cell-faded, object-faded), 22 now.
    expect(PLAY_WARM_KINDS.length).toBe(5);
    // PERF.prewarm-particle-variant: 27 with an emitter's five draws.
    // PERF.prewarm-leftovers: 32 with a clip-map surface's two meshes, the empty part's two viewport draws and the nav lines.
    expect(set.length).toBe(4 * PLAY_WARM_KINDS.length + PLAY_WARM_PARTICLE_NAMES.length + PLAY_WARM_PUNCH_NAMES.length
      + PLAY_WARM_CLIP_NAMES.length + PLAY_WARM_EMPTY_PART_NAMES.length + 1);
    expect(set.length).toBe(32);
    expect(new Set(set.map(o => o.name)).size).toBe(set.length);
    // The upload draw's no-normals representative is the punch (the lines are never in that draw): the lines come after it.
    expect(set.map(o => o.name).indexOf(PLAY_WARM_NAV_LINES_NAME)).toBeGreaterThan(set.map(o => o.name).indexOf(PLAY_WARM_PUNCH_NAMES[1]));
    for (const o of set) {
      const mesh = o as THREE.Mesh;
      expect(o.parent).toBeNull();
      if (o.name === PLAY_WARM_NAV_LINES_NAME) {
        // NavLinesOverlay's own object kind and material state, with the attributes its update() writes.
        const overlay = new NavLinesOverlay(new THREE.Scene()).object;
        const mat = mesh.material as THREE.LineBasicMaterial;
        const live = overlay.material as THREE.LineBasicMaterial;
        expect((o as THREE.LineSegments).isLineSegments).toBe(true);
        expect(mat).toBeInstanceOf(THREE.LineBasicMaterial);
        expect([mat.vertexColors, mat.transparent, mat.fog, mat.blending]).toEqual([live.vertexColors, live.transparent, live.fog, live.blending]);
        expect(mat.vertexColors).toBe(true);
        expect(Object.keys(mesh.geometry.attributes).sort()).toEqual(['color', 'position']);
        expect(mesh.geometry.attributes.color.itemSize).toBe(3);
        expect(o.userData[WARM_VIEW_KEY]).toBeUndefined();
        continue;
      }
      if (PLAY_WARM_CLIP_NAMES.includes(o.name) || PLAY_WARM_EMPTY_PART_NAMES.includes(o.name)) {
        const mat = mesh.material as THREE.MeshLambertMaterial;
        const clip = PLAY_WARM_CLIP_NAMES.includes(o.name);
        expect(mat).toBeInstanceOf(THREE.MeshLambertMaterial);
        expect(retailLightingKindOf(mat)).toBe('object');
        expect(Object.keys(mesh.geometry.attributes).sort()).toEqual(['normal', 'position', 'uv']);
        expect((o as THREE.InstancedMesh).isInstancedMesh === true).toBe(false);
        // Both draw from the blended list; only the clip-map surface keeps its alpha test, and it never takes the cell pass.
        expect(mat.transparent).toBe(true);
        expect(mat.alphaTest > 0).toBe(clip);
        expect(drawsFromDelayedList(mat)).toBe(true);
        expect(cellObjectVariantOf(mat, mesh.geometry)).toBe(mat);
        if (clip) {
          expect(mat.side).toBe(o.name.endsWith('front') ? THREE.FrontSide : THREE.DoubleSide);
          expect(mat.map).not.toBeNull();
          expect(o.userData[WARM_VIEW_KEY]).toBeUndefined();
        } else {
          // The empty part: one-sided, alpha 0 (translucency 1), compiled in the viewport's scene.
          expect(mat.side).toBe(THREE.FrontSide);
          expect(mat.opacity).toBe(0);
          expect(mat.map === null).toBe(o.name.endsWith('solid'));
          expect(o.userData[WARM_VIEW_KEY]).toBe(view);
        }
        expect(isSharedMaterial(mat)).toBe(false);
        continue;
      }
      if (PLAY_WARM_PUNCH_NAMES.includes(o.name)) {
        // The punch's own shared unlit materials, on its position-only geometry.
        expect(mesh.material).toBe(o.name === 'warm:punch:mark' ? portalPunchMarkMaterial() : portalPunchEraseMaterial());
        expect(Object.keys(mesh.geometry.attributes)).toEqual(['position']);
        expect(o.userData[WARM_VIEW_KEY]).toBeUndefined();
        continue;
      }
      const [, kind] = o.name.split(':');
      const mat = mesh.material as THREE.MeshLambertMaterial;
      expect(mat).toBeInstanceOf(THREE.MeshLambertMaterial);
      if (PLAY_WARM_PARTICLE_NAMES.includes(o.name)) {
        // makeParticleMaterial's own state: the landscape pass on an instanced mesh, both faces, always in the blended list.
        expect((o as THREE.InstancedMesh).isInstancedMesh).toBe(true);
        expect(Object.keys(mesh.geometry.attributes).sort()).toEqual(['instanceAlpha', 'normal', 'position', 'uv']);
        expect(retailLightingKindOf(mat)).toBe('object');
        expect(mat.transparent).toBe(true);
        expect(mat.side).toBe(THREE.DoubleSide);
        expect(mat.map === null).toBe(o.name.startsWith('warm:particle:solid'));
        // Only the clip-map surface on particles that never fade keeps its alpha test; only the Additive ones are unfogged.
        expect(mat.alphaTest > 0).toBe(o.name === 'warm:particle:clip');
        expect(mat.fog).toBe(!o.name.endsWith('additive'));
        expect(o.userData[WARM_VIEW_KEY]).toBeUndefined();
        expect(isSharedMaterial(mat)).toBe(false);
        continue;
      }
      expect(Object.keys(mesh.geometry.attributes).sort()).toEqual(['normal', 'position', 'uv']);
      expect((o as THREE.InstancedMesh).isInstancedMesh === true).toBe(kind === 'cell-instanced');
      expect(retailLightingKindOf(mat)).toBe(kind === 'object-faded' || kind === 'viewport' ? 'object' : 'cellobject');
      expect(mat.transparent).toBe(kind === 'cell-faded' || kind === 'object-faded');
      expect(mat.alphaTest).toBe(0);
      // Only the viewport drawables compile in the viewport's scene and target.
      expect(o.userData[WARM_VIEW_KEY]).toBe(kind === 'viewport' ? view : undefined);
      // Nothing of the set is in a cache real objects draw from.
      expect(isSharedMaterial(mat)).toBe(false);
    }
  });
});

for (const parallel of [true, false]) {
  const path = parallel ? 'KHR_parallel_shader_compile (compileAsync)' : 'no extension (the sliced warm)';

  describe(`PERF.cellobject-prewarm — ${path}`, () => {
    it('control, no warm set: entering a cell, fading, a spawn and instanced furniture each create programs in play, of the kinds production reported', async () => {
      const h = await warmThenUncover({ parallel, warmSet: false });
      const created = playSequence(h);
      expect(created.enterCell.length).toBe(4);
      expect(created.fadeInCell.length).toBe(4);
      expect(created.fadeOutdoors.length).toBe(4);
      expect(created.furniture.length).toBe(4);
      const all = Object.values(created).flat();
      const p = `.p${POINT_LIGHTS}.d1`;
      for (const kind of ['mf2', 'mf', 'if2o', 'mfo', 'mf2o', 'ifo', 'f2', 'f']) {
        expect(all, kind).toContain(`Lambert/cellobject:${kind}${p}`);
      }
      // The upload draw's instanced override program is the `Basic:io` of the telemetry.
      expect(created.upload).toContain('Basic:io');
    });

    it('with the warm set: the same play creates and links no program at all', async () => {
      const h = await warmThenUncover({ parallel, warmSet: true });
      const created0 = h.stub.log.programsCreated;
      const links0 = h.stub.log.linkWaits;
      const created = playSequence(h);
      expect(created).toEqual({
        enterCell: [], fadeInCell: [], fadeOutdoors: [], spawnInCell: [], spawnFades: [], furniture: [], upload: [],
      });
      expect(h.stub.log.programsCreated).toBe(created0);
      if (!parallel) expect(h.stub.log.linkWaits).toBe(links0);
      expect(h.warm.stats.warmSetCompiled).toBe(32);
    });

    it('the warm compiled exactly the 12 cellobject programs, the 4 faded landscape ones, the 4 viewport ones, the punch\'s 2, an emitter\'s 5, a clip-map mesh\'s 2, the empty part\'s 2 and the nav lines\' 1, each with its own scene\'s lights and fog in its key', async () => {
      const without = await warmThenUncover({ parallel, warmSet: false });
      const withSet = await warmThenUncover({ parallel, warmSet: true });
      const base = new Set(without.labels());
      const extra = withSet.labels().filter(l => !base.has(l)).sort();
      const p = `.p${POINT_LIGHTS}.d1`;
      const cell = ['f', 'f2', 'f2o', 'fo', 'if2o', 'ifo', 'mf', 'mf2', 'mf2o', 'mfo', 'mif2o', 'mifo'].map(k => `Lambert/cellobject:${k}${p}`);
      const faded = ['f', 'f2', 'mf', 'mf2'].map(k => `Lambert/object:${k}${p}`);
      // The viewport's scene: one distant light, no point lights, no fog.
      const viewport = ['2o', 'm2o', 'mo', 'o'].map(k => `Lambert/object:${k}.d1`);
      const punch = [`Basic:2o${p}`, `Basic/portal-punch:2o${p}`];
      // An emitter's draws: blended, Additive (no fog), alpha-tested (production's `maif2x`), solid, solid Additive (the tavern's `i2x`).
      const particle = ['mif2x', 'mi2x', 'maif2x', 'if2x', 'i2x'].map(k => `Lambert/object+ParticleAlph:${k}${p}`);
      // PERF.prewarm-leftovers: a clip-map surface's mesh (production's `maf2`), the empty part in the viewport (`m.d1`), the nav lines.
      const clip = ['maf', 'maf2'].map(k => `Lambert/object:${k}${p}`);
      const emptyPart = ['', 'm'].map(k => `Lambert/object:${k}.d1`);
      const lines = [`LineBasic:vfo${p}`];
      expect(extra).toEqual([...cell, ...faded, ...viewport, ...punch, ...particle, ...clip, ...emptyPart, ...lines, 'Basic:io'].sort());
      // The upload draw's programs: a mesh (the scene has one, so both runs), an instanced mesh, a mesh without normals (the punch).
      expect(without.labels().filter(l => l === 'Basic:o').length).toBe(1);
      expect(withSet.labels().filter(l => l === 'Basic:o').length).toBe(2);
      expect(withSet.labels().length - without.labels().length).toBe(34);
    });

    it('fog off (the player\'s Disable Distance Fog): the set follows the scene, so the fog-less kinds (`m`, `m2`) are the ones warmed', async () => {
      const h = await warmThenUncover({ parallel, warmSet: true, fog: false });
      const p = `.p${POINT_LIGHTS}.d1`;
      for (const kind of ['m', 'm2', 'i2o', 'mo']) expect(h.labels(), kind).toContain(`Lambert/cellobject:${kind}${p}`);
      expect(h.labels().some(l => l.startsWith('Lambert/cellobject:') && /:[a-z0-9]*f/.test(l.split('.')[0]))).toBe(false);
      expect(total(playSequence(h))).toBe(0);
    });

    it('AC1999 (the software point-light rule in the key): the same set, built under that rule, covers the same play', async () => {
      pointLightRule.value = 'software1999';
      const control = await warmThenUncover({ parallel, warmSet: false });
      const controlCreated = Object.values(playSequence(control)).flat();
      expect(controlCreated.some(l => l.startsWith('Lambert/cellobject+software1:'))).toBe(true);
      const h = await warmThenUncover({ parallel, warmSet: true });
      expect(h.labels().filter(l => l.startsWith('Lambert/cellobject+software1:')).length).toBe(12);
      expect(h.labels().some(l => l.startsWith('Lambert/cellobject:'))).toBe(false);
      expect(total(playSequence(h))).toBe(0);
    });

    it('the set is only a compile target: never adopted into the scene, its materials put back, and a second cover creates nothing', async () => {
      const h = await warmThenUncover({ parallel, warmSet: true });
      const set = h.set()!;
      const fresh = buildPlayWarmSet(creatureModeWarmView());
      set.forEach((o, i) => {
        expect(o.parent).toBeNull();
        // The upload-program compile borrows the slot for the override material and hands it back.
        expect(retailLightingKindOf((o as THREE.Mesh).material as THREE.Material)).toBe(
          retailLightingKindOf((fresh[i] as THREE.Mesh).material as THREE.Material));
      });
      let inScene = 0;
      h.scene.traverse(o => { if (o.name.startsWith('warm:')) inScene++; });
      expect(inScene).toBe(0);
      const created0 = h.stub.log.programsCreated;
      const links0 = h.stub.log.linkWaits;
      await h.cover();
      expect(h.stub.log.programsCreated).toBe(created0);
      if (!parallel) expect(h.stub.log.linkWaits).toBe(links0);
      expect(h.set()).toBe(set);
      expect(h.warm.stats.warmSetCompiled).toBe(64);
    });
  });
}

describe('PERF.cellobject-prewarm — what the warm set costs the cover', () => {
  it('with KHR_parallel_shader_compile the warm waits for none of it: the cover warm ends on the same frame with and without the set, and no link is waited for', async () => {
    const without = await warmThenUncover({ parallel: true, warmSet: false });
    const withSet = await warmThenUncover({ parallel: true, warmSet: true });
    expect(withSet.ticks()).toBe(without.ticks());
  });

  it('without it the set goes through the sliced warm: each drawable its own unit, never more than two links in a frame', async () => {
    const h = await warmThenUncover({ parallel: false, warmSet: true });
    expect(Math.max(...h.perTick)).toBeLessThanOrEqual(2);
    // 16 set programs + the two upload programs, each linked under the cover.
    expect(h.perTick.reduce((n, l) => n + l, 0)).toBeGreaterThanOrEqual(18);
  });

  it('a cover that lifts mid-set leaves no duplicate work for the next one', async () => {
    const clock = { ms: 0 };
    const { renderer, stub } = createStubRenderer(64, 64, { onLinkWait: () => { clock.ms += LINK_MS; } });
    const w = buildWorld(true);
    const env = { covered: true };
    const set = buildPlayWarmSet(creatureModeWarmView());
    const warm = new RendererWarmup(renderer, w.scene, w.camera, {
      isCovered: () => env.covered, contentVersion: () => 1, clock: () => clock.ms, warmSet: () => set,
    });
    const tick = () => { clock.ms += FRAME_MS; warm.tick(clock.ms); };
    for (let i = 0; i < 400 && warm.stats.warmSetCompiled < 5; i++) tick();
    expect(warm.stats.warmSetCompiled).toBe(5);
    env.covered = false;
    tick();
    env.covered = true;
    warm.requestWarm();
    for (let i = 0; i < 400 && !(warm.stats.sweepRenders >= 5 && !warm.busy); i++) tick();
    // The 5 done before come back as one unit (5), the other 27 one each: 5 + 5 + 27, none twice.
    expect(warm.stats.warmSetCompiled).toBe(37);
    const created = stub.log.programsCreated;
    renderer.render(w.scene, w.camera);
    expect(stub.log.programsCreated).toBe(created);
  });
});

/**
 * The same proof on real DAT content: GfxObjs built by the shipped
 * ModelRenderer + MaterialFactory + TextureManager (their geometry, their
 * surfaces' materials). They stand outdoors under the cover (so the scene
 * warm compiles their landscape programs); in play they enter a cell and fade.
 */
describe.skipIf(!existsSync(DAT_PATHS.portal))('PERF.cellobject-prewarm — real DAT objects (end-of-retail portal.dat)', () => {
  /** Real meshes covering every lit base the DAT yields in its first GfxObjs: `map|solid:front|double` → how many. */
  function realObjects(): { root: THREE.Group; combos: Map<string, number> } {
    const portalDb = openDat(DAT_PATHS.portal);
    const mr = new ModelRenderer(portalDb, new MaterialFactory(portalDb, new TextureManager(portalDb)));
    const root = new THREE.Group();
    root.userData[PHYSICS_STATE_KEY] = 0;
    const combos = new Map<string, number>();
    for (let id = 0x01000001; id < 0x01000c00 && (combos.size < 4 || root.children.length < 40); id++) {
      let group: THREE.Group | null = null;
      try { group = mr.createMesh(id); } catch { group = null; }
      if (!group) continue;
      let wanted = false;
      group.traverse(o => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        mesh.frustumCulled = false;
        for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
          if (!(m instanceof THREE.MeshLambertMaterial) || drawsFromDelayedList(m)) continue;
          const combo = `${m.map ? 'map' : 'solid'}:${m.side === THREE.DoubleSide ? 'double' : 'front'}`;
          const n = combos.get(combo) ?? 0;
          if (n < 10) { combos.set(combo, n + 1); wanted = true; }
        }
      });
      if (wanted) root.add(group); // each GfxObj a part of the object
    }
    return { root, combos };
  }

  for (const parallel of [true, false]) {
    it(`${parallel ? 'KHR' : 'sliced'}: real parts entering a cell and fading there create programs without the set, none with it`, async () => {
      const play = (h: Awaited<ReturnType<typeof warmThenUncover>>, root: THREE.Group) => [
        ...h.draw(() => setCellLighting(root, true)),
        ...h.draw(() => { for (const part of root.children) setPartTranslucency(part, 0.5); }),
      ];
      const a = realObjects();
      // The DAT's first GfxObjs hold every lit base: textured and solid, one-sided and two-sided.
      expect([...a.combos.keys()].sort()).toEqual(['map:double', 'map:front', 'solid:double', 'solid:front']);
      const control = await warmThenUncover({ parallel, warmSet: false, extra: a.root });
      const controlCreated = play(control, a.root);
      expect(controlCreated.filter(l => l.startsWith('Lambert/cellobject:')).length).toBe(8);

      const b = realObjects();
      const h = await warmThenUncover({ parallel, warmSet: true, extra: b.root });
      const created0 = h.stub.log.programsCreated;
      expect(play(h, b.root)).toEqual([]);
      expect(h.stub.log.programsCreated).toBe(created0);
    });
  }
});
