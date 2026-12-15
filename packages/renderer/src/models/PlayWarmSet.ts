/**
 * PERF.cellobject-prewarm — the lit programs play creates and no scene holds
 * at cover time, as a fixed set of drawables the cover warm compiles
 * (scene/RendererWarmup.ts `warmSet`).
 *
 * Production, first minutes of a week (1,681 samples): on Windows (ANGLE /
 * D3D11) a `Lambert/cellobject:*` program linked after the cover cost p50
 * 19 ms, p90 280 ms, max 1,345 ms EACH (its vertex stage loops the whole
 * retail light pool, 78 point lights), against p90 25 ms for
 * `Lambert/object:*`; 431 of 1,105 Windows sessions linked at least one in
 * play. The kinds seen most, none ever compiled by a warm: `mf2`, `mf`
 * (a part fading inside a cell), `if2o` (instanced cell furniture with a
 * solid-colour surface), `m`, `m2`.
 *
 * Why the scene's own compile misses them: a `cellobject` material exists
 * only once something is drawn in an env cell (RetailLighting.setCellLighting
 * / cellObjectVariantOf: a creature spawning in a dungeon, a cell's furniture
 * streaming in), and a faded one only once a part fades (ObjectTranslucency:
 * a materialize, a death). Both usually first happen in play.
 *
 * The set is small because the materials are few. three.js keys a program on
 * the material's map / side / transparency / alpha test / fog / defines, the
 * object's instancing, the scene's fog and light counts, and our
 * customProgramCacheKey (WebGLPrograms.getProgramCacheKey). For a lit DAT
 * surface (MaterialFactory.createLitSurfaceMaterial):
 *
 *  - map or solid colour, front-sided or double-sided: 4 bases;
 *  - a blended or clip-map surface never becomes `cellobject`
 *    (RetailLighting.drawsFromDelayedList keeps it on the landscape set), so
 *    a `cellobject` variant is always opaque with no alpha test;
 *  - a fade (ObjectTranslucency.applyFadeToMeshes) leaves any lit surface
 *    transparent with the alpha test off, whatever it was authored as;
 *  - only cell furniture is instanced (EnvCellRenderer's `envfurninst` pool),
 *    and a pool's parts never fade.
 *
 * So per base: the cell variant on a mesh, the cell variant on an instanced
 * mesh, the faded cell variant, and the faded landscape (`object`) copy: 16
 * programs, 12 of them `cellobject`. The light counts and the fog are the
 * scene's at compile time, and the era's point-light rule is in the key
 * through applyRetailLighting (AC1999: `cellobject+software1999`), so the
 * same set serves every era with no era branch. Build it after the era's
 * rules are set (main.ts builds it at the first cover warm).
 *
 * Every material comes from the shipped functions real objects go through
 * (createLitSurfaceMaterial → cellObjectVariantOf → fadedMaterialVariant), on
 * a geometry with the attributes ModelRenderer's meshes carry (position,
 * normal, uv). Nothing here is ever added to a scene or drawn: the objects
 * are compile targets only, and they stay referenced for the page's life so
 * three.js keeps their programs.
 *
 * The `cell-faded` four exist because a part that starts fading inside a cell
 * copies its `cellobject` variant (MaterialOwnership.copyForMutation). Retail
 * draws such a batch from the alpha list under the sun set (see
 * drawsFromDelayedList; task VISUAL.fade-in-cell-light-set): when that is
 * matched, those four go, and tests/verify-perf-cellobject-prewarm.ts says so.
 *
 * PERF.prewarm-lightless-variants (2026-12-14) — two more, both named by the
 * first production day of the set (first_minute after-cover kinds):
 *
 *  - `viewport`, per base: the paperdoll and the examine portrait draw a clone
 *    of the figure in their own scene (CreatureMode: ambient + ONE distant
 *    light, no point lights, no fog) into a render target, through
 *    ObjectTranslucency.authoredMaterialCopy. Those are other programs than
 *    the world's (`Lambert/object:mo.d1`: no `.p78`, and the target's linear
 *    colour space), linked in the frame the panel first opens, which also
 *    reads the target back, so even a parallel link is waited for. The caller
 *    passes the viewport's scene and a target (ui/CreatureViewRender
 *    creatureModeWarmView); RendererWarmup compiles these four there
 *    (WARM_VIEW_KEY). Not the world's light state gone wrong: a second scene.
 *  - `punch`: a building's portal punch (world/PortalPunch createPortalPunch),
 *    its mark and erase meshes. Position-only geometry: the play-time upload
 *    draw's override material takes a second program for it (three.js keys on
 *    the normal attribute), and the two unlit punch programs come with it.
 *
 * So 4 × 5 + 2 = 22 drawables: 16 + 4 + 2 programs, and three upload programs
 * (mesh, instanced mesh, mesh without normals).
 *
 * PERF.prewarm-particle-variant (2026-12-14) — `particle`: an emitter's
 * draws. Production (end of retail, Holtburg, Windows / ANGLE on Intel UHD
 * 600): the one program created after the cover was
 * `Lambert/object+ParticleAlph…:maif2x.p78.d1+n`, a 233 ms link. Every emitter
 * builds its own materials (effects/ParticleSystem makeParticleMaterial), and
 * emitters are made in play by a script hook and never reach
 * RendererWarmup.noteAdded, so a particle program exists at the cover only if
 * an emitter of the same key happens to be alive in the scene then, and
 * three.js frees it with the last material using it. A particle material is
 * always the landscape (`object`) kind on an InstancedMesh, double-sided,
 * transparent and with the cull-none define; what is left to vary is the map,
 * the fog (off for an Additive surface: SetSurface @ 0x0059c4d0) and the alpha
 * test (a Base1ClipMap surface on an emitter whose particles never fade; a
 * fading one has material alpha, which turns the test off). The blend factors
 * and the sky pass's depth state are not in a program key. Every 0x32 emitter
 * of each DAT set, through resolveEmitterSprite + makeParticleMaterial
 * (emitters per key):
 *
 *                         end of retail / Dark Majesty   AC1999
 *   map, fog   (`mif2x`)   414                            134
 *   map        (`mi2x`)    1,567                          521
 *   map, alpha test, fog   31 (0x32000478, 0x3200061a…)   0
 *              (`maif2x`)
 *   solid, fog (`if2x`)    5 (0x320007cc, 0x320009ae…)    0
 *   solid      (`i2x`)     1 (0x320002c2)                 1
 *   `cellobject` map, fog  6 (non-fading Base1Image)      0
 *
 * The set holds the first five, built by makeParticleMaterial itself. The
 * clip one is production's program: PlayScript 155 on the human script table
 * (0x34000004) plays 0x3200061a / 0x32000638, and 0x32000478 is the default
 * script of a dozen Setups. The solid ones are the default scripts of static
 * objects in cell.dat (end of retail: `i2x` from Setups 0x0200058b, 0x02000ba6,
 * 0x020010b4 / b6, 122 placements, 117 of them in env cells; `if2x` from
 * 0x020010b4 / b6, 0x020015db, 0x02001810-12, 126 placements), and a live
 * first minute inside the Holtburg tavern linked `i2x` after the cover
 * (2026-12-15). A first version left them out on the world DB alone (no
 * weenie uses those Setups); statics are not in it. AC1999's DAT has no
 * clip or solid-fog emitter; those two programs are compiled there and not
 * drawn (no era branch here, and the DAT cannot be asked at warm time: it
 * streams).
 *
 * So 4 × 5 + 2 + 5 = 27 drawables: 16 + 4 + 2 + 5 programs, and three upload
 * programs (a particle draw is an instanced mesh with normals, the cell
 * furniture's kind).
 *
 * Not in the set (decided, not forgotten): the
 * `cellobject+ParticleAlphaNoCut` particle (a non-fading Base1Image surface
 * whose parent is tagged in a cell). Of its six emitters, five are the
 * default script of Setup 0x02000e19, a static in two env cells (0x5651034b,
 * 0xb6870129), which EnvCellRenderer instances: its script anchor carries no
 * cell tag, so those particles draw in the landscape pass (a set program).
 * The sixth (0x32000a79, Setup 0x02001c2b) is on no static and no weenie.
 * No weenie Setup, script table or animation hook plays any of the six.
 * Env-cell wall programs (`envcell`: their
 * materials are per cell, built by EnvCellRenderer); a viewport figure's
 * blended or clip-map surfaces (hair, a translucent creature: one small
 * sun-only program each, and which exist depends on the figure); the terrain
 * (its meshes go through RendererWarmup.noteAdded like other streamed content).
 */
import * as THREE from 'three';
import { SurfaceType } from '@ac/dat-parser/file-types/Surface.js';
import { createLitSurfaceMaterial } from './MaterialFactory.js';
import { cellObjectVariantOf } from './RetailLighting.js';
import { authoredMaterialCopy, fadedMaterialVariant } from './ObjectTranslucency.js';
import { createPortalPunch } from '../world/PortalPunch.js';
import { WARM_VIEW_KEY, type WarmView } from '../scene/RendererWarmup.js';
import { makeParticleMaterial } from '../effects/ParticleSystem.js';
import type { ParticleSurface } from '../effects/ParticleGfx.js';

/** What a warm-set drawable stands for (its `name` is `warm:<what>:<map|solid>:<front|double>`). */
export type PlayWarmKind = 'cell' | 'cell-instanced' | 'cell-faded' | 'object-faded' | 'viewport';
export const PLAY_WARM_KINDS: readonly PlayWarmKind[] = ['cell', 'cell-instanced', 'cell-faded', 'object-faded', 'viewport'];
/** The drawables that are not per lit base: a portal punch's two meshes (`warm:punch:mark`, `warm:punch:erase`). */
export const PLAY_WARM_PUNCH_NAMES: readonly string[] = ['warm:punch:mark', 'warm:punch:erase'];
/**
 * An emitter's draws (`warm:particle:<what>`): an alpha-blended surface and an Additive one on particles that
 * fade, a Base1ClipMap surface on particles that never do (the alpha-tested program), and a solid-colour
 * surface, fogged and Additive (a static's default script).
 */
export const PLAY_WARM_PARTICLE_NAMES: readonly string[] = [
  'warm:particle:blended', 'warm:particle:additive', 'warm:particle:clip', 'warm:particle:solid', 'warm:particle:solid-additive',
];

/** A triangle with the attributes every DAT mesh has (ModelRenderer.createMesh: position, normal, uv). */
function warmGeometry(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3));
  g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
  g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1]), 2));
  return g;
}

/** A 1×1 stand-in for a surface texture: a program keys on the map being there and its uv channel (0), not its pixels. */
function warmTexture(): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  t.colorSpace = THREE.SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}

/**
 * The fixed set: 4 lit bases × PLAY_WARM_KINDS, an emitter's five draws and
 * a portal punch's two meshes, each a detached Mesh / InstancedMesh. `view`: the UI viewports'
 * scene and target, which the `viewport` drawables are compiled in.
 */
export function buildPlayWarmSet(view: WarmView): THREE.Object3D[] {
  const geometry = warmGeometry();
  const texture = warmTexture();
  const out: THREE.Object3D[] = [];
  for (const textured of [true, false]) {
    for (const frontSide of [true, false]) {
      const base = createLitSurfaceMaterial({
        type: textured ? SurfaceType.Base1Image : SurfaceType.Base1Solid,
        translucency: 0,
        texture: textured ? texture : null,
        colorValue: 0xcccccc,
        luminosity: 0,
        frontSide,
      });
      const cell = cellObjectVariantOf(base, geometry);
      const tag = `${textured ? 'map' : 'solid'}:${frontSide ? 'front' : 'double'}`;
      const add = (kind: PlayWarmKind, object: THREE.Object3D): void => {
        object.name = `warm:${kind}:${tag}`;
        out.push(object);
      };
      add('cell', new THREE.Mesh(geometry, cell));
      add('cell-instanced', new THREE.InstancedMesh(geometry, cell, 1));
      add('cell-faded', new THREE.Mesh(geometry, fadedMaterialVariant(cell, geometry)));
      add('object-faded', new THREE.Mesh(geometry, fadedMaterialVariant(base, geometry)));
      // The doll / portrait figure's part: the landscape-pass material, as authoredMaterialCopy hands it to the viewport.
      const viewport = new THREE.Mesh(geometry, authoredMaterialCopy(base));
      viewport.userData[WARM_VIEW_KEY] = view;
      add('viewport', viewport);
    }
  }
  // An emitter's draw as ParticleSystem builds it: the surface's material on an InstancedMesh whose geometry carries instanceAlpha.
  const particleGeometry = geometry.clone();
  particleGeometry.setAttribute('instanceAlpha', new THREE.InstancedBufferAttribute(new Float32Array([1]), 1));
  const particle = (type: number): ParticleSurface => ({
    map: (type & SurfaceType.Base1Solid) !== 0 ? null : texture,
    additive: (type & SurfaceType.Additive) !== 0, color: 0xffffff, opacity: 1, alphaTest: 0, type, luminosity: 1,
  });
  const white = new THREE.Color(0xffffff);
  [
    makeParticleMaterial(particle(SurfaceType.Base1Image | SurfaceType.Alpha), white, 'object', true, true),
    makeParticleMaterial(particle(SurfaceType.Base1Image | SurfaceType.Alpha | SurfaceType.Additive), white, 'object', true, true),
    makeParticleMaterial(particle(SurfaceType.Base1ClipMap), white, 'object', true, false),
    // The DAT's solid particle surfaces: 0x11 (Base1Solid | Translucent) and 0x10011 (with Additive), on fading emitters.
    makeParticleMaterial(particle(SurfaceType.Base1Solid | SurfaceType.Translucent), white, 'object', true, true),
    makeParticleMaterial(particle(SurfaceType.Base1Solid | SurfaceType.Translucent | SurfaceType.Additive), white, 'object', true, true),
  ].forEach((material, i) => {
    const mesh = new THREE.InstancedMesh(particleGeometry, material, 1);
    mesh.name = PLAY_WARM_PARTICLE_NAMES[i];
    out.push(mesh);
  });
  // One portal polygon, as LandblockObjectStreamer builds a gate's punch; its two meshes leave their (hidden) group.
  const punch = createPortalPunch([[{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }]]);
  if (punch) {
    [...punch.children].forEach((mesh, i) => {
      punch.remove(mesh);
      mesh.name = PLAY_WARM_PUNCH_NAMES[i];
      out.push(mesh);
    });
  }
  return out;
}
