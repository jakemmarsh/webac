/**
 * PERF.prewarm-lightless-variants — the programs production still linked
 * after the cover on the first day of the warm set (first_minute
 * `programsAfterCoverKinds`, 2026-12-14), each traced to its cause and pinned:
 *
 *  - `Lambert/object:*.d1+n` (no `.p78`): the paperdoll / examine portrait's
 *    own scene (one distant light, no point lights, no fog, a render target).
 *    A second scene, not a light state: warmed there (PlayWarmSet `viewport`).
 *  - `Lambert/cellobject:*.d1+n`: a selection-lighting copy of a cell variant
 *    had no base, so the viewport could not take it out of the cell pass.
 *    A bug (SelectionLighting.copyLitMaterial), fixed; never warmed.
 *  - `Basic:o+n`: the play-time upload draw's program for a mesh without
 *    normals (a portal punch). Warmed (PlayWarmSet `punch`, uploadKind).
 *  - `Lambert/landscape:*+n`: terrain pool meshes never reached the play-time
 *    warm (BaseTerrainPool / OverlayMergePool.onMeshAdded).
 *  - every material again without the fog bit (an AC1999 session): fog turned
 *    off in play nulled `scene.fog`; tests/verify-disable-distance-fog.ts.
 *
 * PERF.prewarm-particle-variant — `Lambert/object+ParticleAlph…:maif2x.p78.d1+n`
 * (end of retail, Holtburg, a 233 ms link on Intel UHD 600): an emitter's
 * alpha-tested draw (a Base1ClipMap surface on particles that never fade).
 * Emitters are made in play with their own materials, so no cover scene is
 * sure to hold their programs. Warmed (PlayWarmSet `particle`): the blended,
 * the Additive and the alpha-tested draw, through real ParticleSystems here.
 * And `Lambert/object+ParticleAlph:i2x.p78.d1+n` (a live first minute in the
 * Holtburg tavern, 2026-12-15): a solid-colour Additive particle, with its
 * fogged twin the default script of static objects in cell.dat. Warmed too.
 *
 * PERF.prewarm-leftovers (2026-12-15) — the three kinds still linked after the
 * cover, one a session, each drawn here by its real path:
 *
 *  - `Lambert/object:maf2.p78.d1+n`: a Base1ClipMap surface on a plain mesh
 *    (hair, fur, a banner) arriving when the cover's scene held none.
 *  - `Lambert/object:m.d1+n`: the EMPTY PART (GfxObj 0x010001EC, parts 17-33
 *    of the human Setup 0x02000001) in the paperdoll / examine viewport: a
 *    Base1ClipMap | Translucent surface at translucency 1, blended at alpha 0.
 *    The 1999 DAT's is solid. The DAT facts are pinned at the end of this file.
 *  - `LineBasic:vo.p78.d1+n`: VirindiTank's nav lines (scene/NavLines), added
 *    to the scene in play, on a page with Disable Distance Fog on.
 *
 * Both directions: every warmed program's key is the key three.js gives the
 * real material in play state (the real light pool: DatLightBudget under
 * fixedLightCount, 78 point lights), in end of retail's and AC1999's
 * point-light rule; and the set compiles no program play never draws with.
 *
 * Shipped code on a real THREE.WebGLRenderer over the recording stub context:
 * three.js's own WebGLPrograms computes every key.
 */
import { describe, it, expect, afterEach, beforeAll } from 'vitest';
import * as THREE from 'three';
import { SurfaceType } from '../packages/dat-parser/src/file-types/Surface.js';
import { RendererWarmup, PARALLEL_COMPILE_EXT, uploadKind } from '../packages/renderer/src/scene/RendererWarmup.js';
import { SceneManager, FOG_OFF_NEAR } from '../packages/renderer/src/scene/SceneManager.js';
import {
  buildPlayWarmSet, EMPTY_PART_SURFACE_TYPES, PLAY_WARM_CLIP_NAMES, PLAY_WARM_EMPTY_PART_NAMES, PLAY_WARM_NAV_LINES_NAME,
  PLAY_WARM_PARTICLE_NAMES, PLAY_WARM_PUNCH_NAMES,
} from '../packages/renderer/src/models/PlayWarmSet.js';
import { NavLinesOverlay } from '../packages/renderer/src/scene/NavLines.js';
import { Surface } from '../packages/dat-parser/src/file-types/Surface.js';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { ac1999PortalOverlay } from '../packages/dat-parser/src/era1999/Ac1999Overlay.js';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DAT_PATHS, DAT_SETS_DIR, openDat } from './_harness/dat.js';
import { createLitSurfaceMaterial } from '../packages/renderer/src/models/MaterialFactory.js';
import {
  cellObjectVariantOf, pointLightRule, retailLightingKindOf, setCellLighting, type PointLightRule,
} from '../packages/renderer/src/models/RetailLighting.js';
import { markSharedMaterial } from '../packages/renderer/src/models/MaterialOwnership.js';
import { morphTranslucencyToOriginal, setPartTranslucency, PHYSICS_STATE_KEY } from '../packages/renderer/src/models/ObjectTranslucency.js';
import { programKindLabel } from '../packages/renderer/src/telemetry/MainThreadCost.js';
import { buildCreatureModeScene, creatureModeWarmView, renderSceneToCanvas } from '../packages/renderer/src/ui/CreatureViewRender.js';
import { EXAMINE_LIGHT_DIRECTION, EXAMINE_LIGHT_INTENSITY } from '../packages/renderer/src/ui/CreatureViewCamera.js';
import { setObjectLighting, restoreObjectLighting, type LightingCopies, type LightingLevels } from '../packages/renderer/src/world/SelectionLighting.js';
import { createPortalPunch } from '../packages/renderer/src/world/PortalPunch.js';
import {
  DatLightBudget, RETAIL_STARTUP_LIGHT_CAPS, AC1999_STARTUP_LIGHT_CAPS, type LightCaps,
} from '../packages/renderer/src/effects/DatLightBudget.js';
import { createViewerLight } from '../packages/renderer/src/effects/ViewerLight.js';
import { BaseTerrainPool } from '../packages/renderer/src/terrain/BaseTerrainPool.js';
import { OverlayMergePool, type PooledOverlayBucket } from '../packages/renderer/src/terrain/OverlayMergePool.js';
import { TerrainRenderer } from '../packages/renderer/src/terrain/TerrainRenderer.js';
import { ParticleSystem, type ParticleFrameSource } from '../packages/renderer/src/effects/ParticleSystem.js';
import { fallbackParticleGfx } from '../packages/renderer/src/effects/ParticleGfx.js';
import { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { createStubRenderer } from './_harness/stubGl.js';

const FRAME_MS = 16;
/** DatLightBudget's constant total: 60 static + 10 dynamic + 8 reserved, in every era. */
const POOL_TOTAL = 78;

interface Era { name: string; rule: PointLightRule; caps: Readonly<LightCaps> }
const ERAS: Era[] = [
  { name: 'end of retail / Dark Majesty (d3d point lights)', rule: 'd3d', caps: RETAIL_STARTUP_LIGHT_CAPS },
  { name: 'AC1999 (software1999 point lights)', rule: 'software1999', caps: AC1999_STARTUP_LIGHT_CAPS },
];

function tex(): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array(4), 1, 1);
  t.needsUpdate = true;
  return t;
}

/** The four lit surfaces MaterialFactory makes (map / solid × front / double), shared as its cache hands them out. */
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

function serverObject(): THREE.Group {
  const root = new THREE.Group();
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

/** A figure as ModelRenderer builds its parts: one mesh per material, under a `part_N` node each. */
function figure(materials: THREE.Material[]): THREE.Group {
  const root = new THREE.Group();
  root.userData[PHYSICS_STATE_KEY] = 0;
  materials.forEach((m, i) => {
    const part = new THREE.Group();
    part.name = `part_${i}`;
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), m);
    mesh.frustumCulled = false;
    part.add(mesh);
    root.add(part);
  });
  return root;
}

/** A creature with clip-map parts (hair, fur): MaterialFactory's lit material for a Base1ClipMap surface, one-sided and two-sided. */
function clipCreature(): THREE.Group {
  return figure([true, false].map(frontSide => markSharedMaterial(createLitSurfaceMaterial({
    type: SurfaceType.Base1ClipMap, translucency: 0, texture: tex(), colorValue: 0, luminosity: 0, frontSide,
  }))));
}

/**
 * A figure's empty parts (GfxObj 0x010001EC: one one-sided polygon at translucency 1): end of retail's textured
 * surface (0x08000015, type 0x14) and the 1999 DAT's solid one (0x0800047E, type 0x11).
 */
function emptyParts(): THREE.Group {
  return figure(EMPTY_PART_SURFACE_TYPES.map(type => markSharedMaterial(createLitSurfaceMaterial({
    type, translucency: 1, texture: (type & SurfaceType.Base1Solid) !== 0 ? null : tex(), colorValue: 0, luminosity: 0, frontSide: true,
  }))));
}

function instancedFurniture(): THREE.Group {
  const group = new THREE.Group();
  for (const m of litSurfaces()) {
    const box = new THREE.BoxGeometry();
    const inst = new THREE.InstancedMesh(box, cellObjectVariantOf(m, box), 2);
    inst.frustumCulled = false;
    group.add(inst);
  }
  return group;
}

/**
 * A live emitter as PhysicsScriptPlayer makes one: the real ParticleSystem over a one-surface particle GfxObj of
 * the given DAT surface type, two particles out, riding a parent that is in an env cell when `inCell`.
 */
function emitter(type: number, fades: boolean, inCell = false): ParticleSystem {
  const info = Object.assign(Object.create(ParticleEmitterInfo.prototype), {
    id: 0x32000478, emitterType: 1, particleType: 1, gfxObjId: 0, hwGfxObjId: 0,
    birthrate: 0, maxParticles: 2, initialParticles: 2, totalParticles: 2, totalSeconds: 0,
    lifespan: 5, lifespanRand: 0, offsetDir: { x: 0, y: 0, z: 1 }, minOffset: 0, maxOffset: 0,
    a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0,
    c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0, startScale: 1, finalScale: 1, scaleRand: 0,
    startTrans: 0, finalTrans: fades ? 1 : 0, transRand: 0, isParentLocal: 0,
  }) as ParticleEmitterInfo;
  const gfx = fallbackParticleGfx(1, (type & SurfaceType.Base1Solid) !== 0 ? null : tex());
  gfx.gfxObjs[0][0].surface = { ...gfx.gfxObjs[0][0].surface, type, additive: (type & SurfaceType.Additive) !== 0 };
  const parent: ParticleFrameSource = {
    offset: { x: 0, y: 0, z: 0 },
    getFrame: (pos, quat) => { pos.set(0, 0, 0); quat.identity(); return true; },
    inCell: () => inCell,
  };
  return new ParticleSystem(info, 0xffffff, { gfx }, parent);
}

/** The emitters play makes, by the draw each stands for (PLAY_WARM_PARTICLE_NAMES order), and one whose parent is in a cell. */
function emitters(): ParticleSystem[] {
  return [
    emitter(SurfaceType.Base1Image | SurfaceType.Alpha, true),
    emitter(SurfaceType.Base1Image | SurfaceType.Alpha | SurfaceType.Additive, true),
    emitter(SurfaceType.Base1ClipMap, false),
    emitter(SurfaceType.Base1Solid | SurfaceType.Translucent, true),
    emitter(SurfaceType.Base1Solid | SurfaceType.Translucent | SurfaceType.Additive, true),
    // In a cell these are still the landscape set's draws (retail's alpha list): the same three programs.
    emitter(SurfaceType.Base1Image | SurfaceType.Alpha, true, true),
    emitter(SurfaceType.Base1ClipMap, false, true),
    // A static in an env cell (117 of the solid Additive emitter's 122 placements).
    emitter(SurfaceType.Base1Solid | SurfaceType.Translucent | SurfaceType.Additive, true, true),
  ];
}

const settle = () => new Promise(res => setImmediate(res));
const fakeCanvas = { width: 8, height: 8, getContext: () => null } as unknown as HTMLCanvasElement;

type Programs = Map<string, unknown>;
const meshesOf = (root: THREE.Object3D): THREE.Mesh[] => {
  const out: THREE.Mesh[] = [];
  root.traverse(o => { if ((o as THREE.Mesh).isMesh || (o as THREE.Line).isLine) out.push(o as THREE.Mesh); });
  return out;
};
const materialsOf = (roots: readonly THREE.Object3D[]): THREE.Material[] =>
  roots.flatMap(r => meshesOf(r)).flatMap(m => (Array.isArray(m.material) ? m.material : [m.material]));

/**
 * The world as main.ts builds its light state: the real SceneManager (its
 * fog), the real DatLightBudget under fixedLightCount with the era's caps,
 * the viewer light, a sun; one outdoor creature. Then one whole cover warm.
 */
async function world(era: Era, parallel: boolean, withSet = true, fog = true, fogOffNull = false) {
  pointLightRule.value = era.rule;
  const clock = { ms: 0 };
  const { renderer, stub } = createStubRenderer(64, 64, { extensions: parallel ? [PARALLEL_COMPILE_EXT] : [] });
  const sm = new SceneManager({ fogColor: 0x808080, fogNear: 100, fogFar: 500 });
  // Disable Distance Fog (CharacterOption 0x30), applied at startup: no fog is drawn from the first cover on.
  // PERF.fog-off-keeps-programs: scene.fog is then the stand-in that draws nothing; `fogOffNull` is the build
  // production's label came from (scene.fog null), kept reachable by the review switch.
  sm.reviewFogOffNull = fogOffNull;
  if (!fog) sm.setFogEnabled(false);
  const scene = sm.scene;
  const camera = sm.camera;
  camera.position.set(0, 0, 10);
  camera.updateMatrixWorld(true);
  scene.add(new THREE.DirectionalLight(0xffffff, 1), new THREE.AmbientLight(0x404040));
  const viewer = createViewerLight();
  scene.add(viewer);
  const budget = new DatLightBudget(scene, { fixedLightCount: true });
  budget.registerExternalLight(viewer);
  const lights = () => budget.update(camera.position, clock.ms, era.caps);
  lights();
  const outdoor = serverObject();
  scene.add(outdoor);
  scene.updateMatrixWorld(true);
  const env = { covered: true };
  const set = withSet ? buildPlayWarmSet(creatureModeWarmView()) : [];
  const warm = new RendererWarmup(renderer, scene, camera, {
    isCovered: () => env.covered, contentVersion: () => 1, clock: () => clock.ms, warmSet: () => set,
  });
  warm.requestWarm();
  for (let i = 0; i < 2000; i++) {
    clock.ms += FRAME_MS;
    warm.tick(clock.ms);
    await settle();
    if (i > 5 && !warm.busy && warm.stats.sweepRenders >= 5) break;
  }
  env.covered = false;
  clock.ms += FRAME_MS;
  warm.tick(clock.ms);
  renderer.render(scene, camera);
  const programs = () => renderer.info.programs ?? [];
  const keysOf = (m: THREE.Material): string[] =>
    [...((renderer.properties.get(m) as { programs?: Programs }).programs?.keys() ?? [])];
  /** Run `act` (which draws), and report the programs it created, by kind label. */
  const created = (act: () => void): string[] => {
    const before = new Set(programs());
    act();
    return programs().filter(p => !before.has(p)).map(p => programKindLabel(p));
  };
  const frame = (act: () => void): string[] => created(() => {
    act();
    lights();
    scene.updateMatrixWorld(true);
    renderer.render(scene, camera);
  });
  /** The examine portrait / paperdoll draw of a clone of `source`, as GameUI does it. */
  const viewport = (source: THREE.Object3D): { created: string[]; clone: THREE.Object3D } => {
    const clone = source.clone(true);
    const out = created(() => {
      const s = buildCreatureModeScene(clone, EXAMINE_LIGHT_DIRECTION, EXAMINE_LIGHT_INTENSITY);
      setCellLighting(clone, false, true);
      morphTranslucencyToOriginal(clone);
      renderSceneToCanvas(renderer, s, camera, fakeCanvas);
    });
    return { created: out, clone };
  };
  return { renderer, stub, sm, scene, camera, warm, clock, set, outdoor, programs, keysOf, created, frame, viewport };
}

/** Everything play draws that the warm set stands in for. Returns what each step created and the objects drawn. */
function play(h: Awaited<ReturnType<typeof world>>) {
  const made: Record<string, string[]> = {};
  const drawn: THREE.Object3D[] = [h.outdoor];
  const tickWarm = () => { h.clock.ms += FRAME_MS; h.warm.tick(h.clock.ms); };
  // The doll of the outdoor player (the inventory panel opens).
  const doll = h.viewport(h.outdoor);
  made.viewportOutdoor = doll.created; drawn.push(doll.clone);
  // Into a building, fading there; a spawn that materializes in the cell and one outdoors.
  made.enterCell = h.frame(() => setCellLighting(h.outdoor, true));
  const fader = serverObject(); drawn.push(fader);
  made.fadeInCell = h.frame(() => { setCellLighting(fader, true); h.scene.add(fader); for (const p of fader.children) setPartTranslucency(p, 0.5); });
  const spawn = serverObject(); drawn.push(spawn);
  made.fadeOutdoors = h.frame(() => { h.scene.add(spawn); for (const p of spawn.children) setPartTranslucency(p, 0.5); });
  // The doll of the player standing in the cell.
  const cellDoll = h.viewport(h.outdoor);
  made.viewportInCell = cellDoll.created; drawn.push(cellDoll.clone);
  // Instanced cell furniture and a building's portal punch stream in: the play-time warm, then their draws.
  const furniture = instancedFurniture(); drawn.push(furniture);
  const punch = createPortalPunch([[{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }]])!;
  drawn.push(punch);
  made.streamed = h.created(() => {
    h.scene.add(furniture, punch);
    h.scene.updateMatrixWorld(true);
    h.warm.noteAdded(furniture); h.warm.noteAdded(punch);
    tickWarm();
  });
  made.streamedDrawn = h.frame(() => { punch.visible = true; });
  // Script hooks make emitters (a spell, a default script): blended, Additive, alpha-tested and solid draws, outdoors and in a cell.
  const systems = emitters();
  made.particles = h.frame(() => { for (const s of systems) { h.scene.add(s.object3D); drawn.push(s.object3D); } });
  for (const s of systems) expect(s.drawnCount).toBe(2);
  // The first ones end (three.js frees a program with its last material); the next of each kind still links nothing.
  for (const s of systems) { h.scene.remove(s.object3D); s.dispose(); }
  const later = emitters();
  made.particlesLater = h.frame(() => { for (const s of later) { h.scene.add(s.object3D); drawn.push(s.object3D); } });
  // PERF.prewarm-leftovers — a creature with clip-map parts walks in, drawn the frame it arrives.
  const hairy = clipCreature(); drawn.push(hairy);
  made.clipSpawn = h.frame(() => { h.scene.add(hairy); });
  // The doll of a figure with empty parts (every human: Setup 0x02000001 parts 17-33).
  const emptyDoll = h.viewport(emptyParts());
  made.viewportEmptyParts = emptyDoll.created; drawn.push(emptyDoll.clone);
  // Show Nav Lines goes on with a route loaded: the overlay adds its line object to the scene itself.
  const nav = new NavLinesOverlay(h.scene); drawn.push(nav.object);
  made.navLines = h.frame(() => nav.update(
    { points: [{ x: 0, z: 0, y: 0 }, { x: 4, z: 0, y: 0 }], circular: false, current: 0, radius: 1, outdoor: false }, () => 0));
  expect(nav.object.parent).toBe(h.scene);
  return { made, drawn, hairy, emptyDoll: emptyDoll.clone, nav: nav.object };
}

const total = (m: Record<string, string[]>) => Object.values(m).flat();

afterEach(() => { pointLightRule.value = 'd3d'; });

for (const era of ERAS) {
  for (const parallel of [true, false]) {
    describe(`PERF.prewarm-lightless-variants — ${era.name}, ${parallel ? 'KHR compileAsync' : 'sliced warm'}`, () => {
      it('the world carries the real pool total, and the warm set is 32 drawables', async () => {
        const h = await world(era, parallel);
        let points = 0;
        h.scene.traverseVisible(o => { if ((o as THREE.PointLight).isPointLight) points++; });
        expect(points).toBe(POOL_TOTAL);
        expect(h.set.length).toBe(32);
        const lit = h.programs().map(p => programKindLabel(p)).filter(l => l.startsWith('Lambert/') && l.includes('.p'));
        expect(lit.length).toBeGreaterThan(0);
        for (const l of lit) expect(l).toContain(`.p${POOL_TOTAL}.d1`);
      });

      it('play creates no program: the doll, the cell pass, fades, instanced furniture, a portal punch, the upload draw and particle emitters', async () => {
        const h = await world(era, parallel);
        const { made } = play(h);
        expect(made).toEqual({
          viewportOutdoor: [], enterCell: [], fadeInCell: [], fadeOutdoors: [], viewportInCell: [], streamed: [], streamedDrawn: [],
          particles: [], particlesLater: [], clipSpawn: [], viewportEmptyParts: [], navLines: [],
        });
      });

      it('the control: without the set the same play creates the cell, faded, viewport, punch, upload and particle programs', async () => {
        const h = await world(era, parallel, false);
        const { made } = play(h);
        const p = `.p${POOL_TOTAL}.d1`;
        const sw = era.rule === 'software1999';
        // programKindLabel cuts the lighting tag at 20 characters (`cellobject+software1`).
        const kind = (k: string) => `Lambert/${`${k}${sw ? '+software1999' : ''}`.slice(0, 20)}`;
        // The viewport's programs: one distant light, no point lights, no fog (the labels production reported with `+n`).
        expect(made.viewportOutdoor.sort()).toEqual(['2o', 'm2o', 'mo', 'o'].map(k => `${kind('object')}:${k}.d1`));
        // The doll of a figure in a cell is the SAME landscape-pass set: nothing more.
        expect(made.viewportInCell).toEqual([]);
        expect(made.enterCell.sort()).toEqual(['f2o', 'fo', 'mf2o', 'mfo'].map(k => `${kind('cellobject')}:${k}${p}`));
        expect(made.fadeInCell.sort()).toEqual(['f', 'f2', 'mf', 'mf2'].map(k => `${kind('cellobject')}:${k}${p}`));
        expect(made.fadeOutdoors.sort()).toEqual(['f', 'f2', 'mf', 'mf2'].map(k => `${kind('object')}:${k}${p}`));
        // The upload draw: an instanced mesh, and a mesh without normals (production's `Basic:o+n`).
        const streamed = [...made.streamed, ...made.streamedDrawn].sort();
        expect(streamed).toEqual([
          `Basic/portal-punch:2o${p}`, `Basic:2o${p}`, 'Basic:io', 'Basic:o',
          ...['if2o', 'ifo', 'mif2o', 'mifo'].map(k => `${kind('cellobject')}:${k}${p}`),
        ].sort());
        // An emitter's five draws (production's `maif2x` the alpha-tested one, the tavern's `i2x` the solid Additive one); a parent in a cell adds none.
        // programKindLabel cuts each custom part at 12 characters and the whole tag at 20.
        const particle = `Lambert/${`object${sw ? '+software1999' : ''}+ParticleAlph`.slice(0, 20)}`;
        expect(made.particles.sort()).toEqual(['i2x', 'if2x', 'maif2x', 'mi2x', 'mif2x'].map(k => `${particle}:${k}${p}`));
        // Without the set nothing holds them: the next emitters link all five again.
        expect(made.particlesLater.sort()).toEqual(made.particles);
        // PERF.prewarm-leftovers: the clip-map mesh (production's `maf2`), the empty part in the viewport (`m.d1`; solid in the 1999 DAT), the nav lines.
        expect(made.clipSpawn.sort()).toEqual(['maf', 'maf2'].map(k => `${kind('object')}:${k}${p}`));
        expect(made.viewportEmptyParts.sort()).toEqual(['', 'm'].map(k => `${kind('object')}:${k}.d1`));
        expect(made.navLines).toEqual([`LineBasic:vfo${p}`]);
        // 4 viewport + 4 cell + 4 + 4 faded + 4 instanced + 2 punch + 2 upload + 5 particle (twice) + 2 clip + 2 empty part + 1 line:
        // the 32 set programs and the 2 upload ones.
        expect(total(made).length).toBe(39);
      });

      it('each set drawable\'s program key is the key the real material gets in play, and the set holds no key play never draws with', async () => {
        const h = await world(era, parallel);
        const setKeys = new Map<string, string[]>();
        for (const o of h.set) setKeys.set(o.name, h.keysOf((o as THREE.Mesh).material as THREE.Material));
        // Every set material was compiled (a cell variant twice: its `cell` and `cell-instanced` drawables share it).
        for (const [name, keys] of setKeys) expect(keys.length, name).toBe(name.startsWith('warm:cell:') || name.startsWith('warm:cell-instanced:') ? 2 : 1);
        expect(PLAY_WARM_PARTICLE_NAMES.every(n => setKeys.has(n))).toBe(true);
        const before = h.programs().length;
        const { drawn, hairy, emptyDoll, nav } = play(h);
        expect(h.programs().length).toBe(before);
        const playKeys = new Set(materialsOf(drawn).flatMap(m => h.keysOf(m)));
        // Forward and reverse at once: every set key is a key a play material drew with.
        const unused = [...setKeys].filter(([, keys]) => !keys.every(k => playKeys.has(k))).map(([name]) => name);
        expect(unused).toEqual([]);
        // The 32 drawables are 32 different programs: none of the set is a duplicate of another.
        expect(new Set([...setKeys.values()].flat()).size).toBe(32);
        // PERF.prewarm-leftovers: each new drawable's key is the one key its real material drew with, and no other.
        const keysDrawnBy = (root: THREE.Object3D) => new Set(materialsOf([root]).flatMap(m => h.keysOf(m)));
        expect(keysDrawnBy(hairy)).toEqual(new Set(PLAY_WARM_CLIP_NAMES.flatMap(n => setKeys.get(n)!)));
        expect(keysDrawnBy(emptyDoll)).toEqual(new Set(PLAY_WARM_EMPTY_PART_NAMES.flatMap(n => setKeys.get(n)!)));
        expect(keysDrawnBy(nav)).toEqual(new Set(setKeys.get(PLAY_WARM_NAV_LINES_NAME)!));
        expect([keysDrawnBy(hairy).size, keysDrawnBy(emptyDoll).size, keysDrawnBy(nav).size]).toEqual([2, 2, 1]);
        // A particle material draws with a set program and nothing else: play's emitters have no key the set lacks.
        const particleKeys = new Set(PLAY_WARM_PARTICLE_NAMES.flatMap(n => setKeys.get(n)!));
        const emitterKeys = materialsOf(drawn.filter(o => meshesOf(o).some(m => m.name.startsWith('particle_gfx')))).flatMap(m => h.keysOf(m));
        expect(emitterKeys.length).toBe(8);
        expect(new Set(emitterKeys)).toEqual(particleKeys);
        // The upload draw's programs: exactly one per upload kind play adds (mesh, instanced mesh, mesh without normals).
        const kinds = new Set(drawn.filter(o => o.parent === h.scene).flatMap(r => meshesOf(r)).map(uploadKind));
        expect(kinds.size).toBe(3);
        expect(h.programs().map(p => programKindLabel(p)).filter(l => l === 'Basic:o' || l === 'Basic:io').length).toBe(kinds.size);
        expect(h.warm.stats.uploadKindsLinked).toBe(kinds.size);
      });
    });
  }
}

describe('PERF.prewarm-leftovers — Disable Distance Fog on (production\'s `LineBasic:vo.p78.d1+n`)', () => {
  // fogOffNull: the build production's label came from (fog off = scene.fog null). Without it, PERF.fog-off-keeps-programs:
  // fog off keeps a fog that draws nothing, so the programs are the fog-on ones (`f` in the label).
  for (const fogOffNull of [false, true]) {
    for (const parallel of [true, false]) {
      it(`${fogOffNull ? 'scene.fog null (old)' : 'the no-op fog'}, ${parallel ? 'KHR compileAsync' : 'sliced warm'}: the set is compiled against the scene as fog-off leaves it, and the same play creates no program`, async () => {
        const h = await world(ERAS[0], parallel, true, false, fogOffNull);
        if (fogOffNull) expect(h.scene.fog).toBeNull();
        else expect((h.scene.fog as THREE.Fog).near).toBe(FOG_OFF_NEAR);
        const { made } = play(h);
        expect(total(made)).toEqual([]);
      });
    }

    it(`${fogOffNull ? 'scene.fog null (old)' : 'the no-op fog'}, the control: without the set the nav lines link ${fogOffNull ? 'production\'s program' : 'the fog-on program'}, and no other line program exists`, async () => {
      const h = await world(ERAS[0], true, false, false, fogOffNull);
      const { made } = play(h);
      expect(made.navLines).toEqual([`LineBasic:v${fogOffNull ? '' : 'f'}o.p${POOL_TOTAL}.d1`]);
      expect(h.programs().map(p => programKindLabel(p)).filter(l => l.startsWith('Line'))).toEqual(made.navLines);
    });
  }
});

/**
 * The DAT facts the `viewport-empty` drawables stand on: which GfxObj the empty part is, where a figure holds it,
 * and that MaterialFactory's lit material for its surface is the set's (blended, no alpha test, one-sided, alpha 0).
 */
const ERA_SETS = [
  { name: 'end of retail', portal: DAT_PATHS.portal, overlay: false, humanEmptyParts: 17, surface: 0x08000015, type: EMPTY_PART_SURFACE_TYPES[0] },
  {
    name: 'Dark Majesty (classic-dereth-1.1)', portal: resolve(DAT_SETS_DIR, 'classic-dereth-1.1/client_portal.dat'), overlay: false,
    humanEmptyParts: 17, surface: 0x08000015, type: EMPTY_PART_SURFACE_TYPES[0],
  },
  {
    name: 'AC1999', portal: resolve(DAT_SETS_DIR, 'ac1999-retail/portal.dat'), overlay: true,
    humanEmptyParts: 0, surface: 0x0800047e, type: EMPTY_PART_SURFACE_TYPES[1],
  },
];
const EMPTY_PART_GFXOBJ = 0x010001ec;
const HUMAN_SETUP = 0x02000001;

for (const set of ERA_SETS) {
  describe.skipIf(!existsSync(set.portal))(`PERF.prewarm-leftovers — the empty part in the ${set.name} DAT`, () => {
    let db: DatDatabase;
    beforeAll(() => {
      if (set.overlay) {
        db = new DatDatabase(new FileDatBytes(set.portal));
        db.setOverlay(ac1999PortalOverlay());
      } else {
        db = openDat(set.portal);
      }
    });

    it('GfxObj 0x010001EC is one one-sided polygon of a surface at translucency 1, and the human Setup holds it where the era does', () => {
      const gfx = new GfxObj(new DatReader(db.getFileData(EMPTY_PART_GFXOBJ)!));
      expect(gfx.polygons.length).toBe(1);
      // SidesType 1 (CULL_NONE) is the two-sided draw (GfxObjMesh); this one is not.
      expect(gfx.polygons[0].sidesType).not.toBe(1);
      expect(gfx.surfaces).toEqual([set.surface]);
      const surface = Surface.read(new DatReader(db.getFileData(set.surface)!));
      expect(surface.type).toBe(set.type);
      expect(surface.translucency).toBe(1);
      const human = new SetupModel(new DatReader(db.getFileData(HUMAN_SETUP)!));
      expect(human.parts.filter(p => p === EMPTY_PART_GFXOBJ).length).toBe(set.humanEmptyParts);
      if (set.humanEmptyParts > 0) expect(human.parts.slice(17)).toEqual(new Array(17).fill(EMPTY_PART_GFXOBJ));

      // The lit material of that surface, one-sided: the state the set's `viewport-empty` drawable has, key input for key input.
      const textured = (surface.type & SurfaceType.Base1Solid) === 0;
      const real = createLitSurfaceMaterial({
        type: surface.type, translucency: surface.translucency, texture: textured ? tex() : null,
        colorValue: surface.colorValue, luminosity: surface.luminosity, frontSide: true,
      });
      const warm = buildPlayWarmSet(creatureModeWarmView())
        .find(o => o.name === PLAY_WARM_EMPTY_PART_NAMES[textured ? 0 : 1]) as THREE.Mesh;
      const w = warm.material as THREE.MeshLambertMaterial;
      const state = (m: THREE.MeshLambertMaterial) => [
        m.type, m.transparent, m.alphaTest, m.blending, m.side, m.opacity, m.map !== null, m.fog, m.vertexColors, retailLightingKindOf(m),
        m.customProgramCacheKey(),
      ];
      expect(state(w)).toEqual(state(real));
      expect(state(real).slice(1, 7)).toEqual([true, 0, THREE.NormalBlending, THREE.FrontSide, 0, textured]);
    });
  });
}

describe('PERF.prewarm-lightless-variants — a selected creature in a cell, drawn in a viewport (BUG.selected-cell-copy-stuck-in-cell-pass)', () => {
  const levels = { luminosity: 0.5, diffuse: 1 } as unknown as LightingLevels;

  it('its selection-lighting copies leave the cell pass in the portrait: the landscape set, no cellobject program', async () => {
    const h = await world(ERAS[0], true);
    setCellLighting(h.outdoor, true);
    h.frame(() => { /* in the cell */ });
    const copies: LightingCopies = new Map();
    expect(h.frame(() => setObjectLighting(h.outdoor, levels, copies))).toEqual([]);
    expect(new Set(materialsOf([h.outdoor]).map(m => retailLightingKindOf(m)))).toEqual(new Set(['cellobject']));
    const view = h.viewport(h.outdoor);
    // Before the fix: four `Lambert/cellobject:*.d1` programs here, and a sunless figure.
    expect(view.created).toEqual([]);
    expect(new Set(materialsOf([view.clone]).map(m => retailLightingKindOf(m)))).toEqual(new Set(['object']));
    // The world object is untouched by the portrait and still in the cell pass.
    expect(new Set(materialsOf([h.outdoor]).map(m => retailLightingKindOf(m)))).toEqual(new Set(['cellobject']));
  });

  it('the copies follow the object out of the cell and back, and restore puts the shared materials back', () => {
    const o = serverObject();
    const shared = materialsOf([o]);
    setCellLighting(o, true);
    const inCell = materialsOf([o]);
    const copies: LightingCopies = new Map();
    setObjectLighting(o, levels, copies);
    const lit = materialsOf([o]);
    lit.forEach((m, i) => { expect(m).not.toBe(inCell[i]); expect(retailLightingKindOf(m)).toBe('cellobject'); });
    setCellLighting(o, false);
    materialsOf([o]).forEach(m => expect(retailLightingKindOf(m)).toBe('object'));
    setCellLighting(o, true);
    expect(materialsOf([o])).toEqual(lit);
    let disposed = 0;
    for (const m of lit) m.addEventListener('dispose', () => { disposed++; });
    restoreObjectLighting(copies);
    expect(disposed).toBe(lit.length);
    expect(materialsOf([o])).toEqual(inCell);
    // The shared bases and their cell variants were never disposed or changed.
    setCellLighting(o, false);
    expect(materialsOf([o])).toEqual(shared);
  });
});

describe('PERF.prewarm-lightless-variants — terrain pool meshes reach the play-time warm', () => {
  it('BaseTerrainPool and OverlayMergePool report each mesh they add to the scene, through TerrainRenderer.onMeshAdded', () => {
    const scene = new THREE.Scene();
    const tr = Object.create(TerrainRenderer.prototype) as TerrainRenderer;
    const basePool = new BaseTerrainPool(scene);
    const overlayPool = new OverlayMergePool(scene);
    Object.assign(tr as unknown as Record<string, unknown>, { basePool, overlayPool });
    const seen: THREE.Object3D[] = [];
    tr.onMeshAdded = m => seen.push(m);
    expect(basePool.onMeshAdded).toBe(overlayPool.onMeshAdded);
    expect(basePool.onMeshAdded).not.toBeNull();
    const block = (material: THREE.Material) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1]), 3));
      g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
      g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1]), 2));
      g.setIndex([0, 1, 2]);
      return new THREE.Mesh(g, material);
    };
    const baseMat = new THREE.MeshLambertMaterial();
    basePool.addBlock(1, block(baseMat));
    basePool.flush();
    const overlayMat = new THREE.MeshLambertMaterial();
    const bucket = (): PooledOverlayBucket => ({
      verts: [0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 1, 2, 0, 2, 3],
      quadCount: 1, material: overlayMat, layer: 0, rank: 0, name: 'roadmerge',
    });
    overlayPool.addBlock(1, new Map([['road', bucket()]]));
    overlayPool.flush();
    expect(seen.length).toBe(2);
    for (const m of seen) expect(m.parent).toBe(scene);
    expect(seen.map(m => (m as THREE.Mesh).material)).toEqual([baseMat, overlayMat]);
    // The overlay quads carry a second uv set: their own upload kind (and their own lit program).
    expect(uploadKind(seen[1])).not.toBe(uploadKind(seen[0]));
    // A rebuild keeps the mesh: reported once per material, not per flush.
    basePool.addBlock(2, block(baseMat));
    basePool.flush();
    overlayPool.addBlock(2, new Map([['road', bucket()]]));
    overlayPool.flush();
    expect(seen.length).toBe(2);
  });

  it('uploadKind tells apart what three.js keys the upload program on: normals and uv1-3', () => {
    const g = (attrs: string[]) => {
      const geo = new THREE.BufferGeometry();
      for (const a of attrs) geo.setAttribute(a, new THREE.BufferAttribute(new Float32Array(9), 3));
      return new THREE.Mesh(geo);
    };
    const kinds = [['position', 'normal', 'uv'], ['position'], ['position', 'uv', 'uv1'], ['position', 'normal', 'uv', 'uv1']].map(a => uploadKind(g(a)));
    expect(new Set(kinds).size).toBe(4);
    // uv alone changes nothing for a map-less override material.
    expect(uploadKind(g(['position', 'normal']))).toBe(kinds[0]);
  });
});
