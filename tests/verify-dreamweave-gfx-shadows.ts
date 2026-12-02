/**
 * DreamWeave Enhanced Graphics Phase 4: sun shadows (dreamweave/gfx/shadows/*; gfx-wave-c-plan.md 3.1 and
 * section 6, "Phase 4 unit tests"). Functions are called; no source text is read.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import {
  fitCascade, lightBasis, newCascadeFit, quantizeSunDir, shadowsActive, shadowStrength, sliceSphere,
} from '../packages/renderer/src/dreamweave/gfx/shadows/cascade.js';
import {
  casterClassOf, casterSwitches, clearNearOnly, CLIP_SHADOW_HOOK, flagCaster, flagScene, meshCasterClass, nearOnlyCasters, pendingCasters, pruneNearOnly, resolveCasters,
  type CharacterSource,
} from '../packages/renderer/src/dreamweave/gfx/shadows/casters.js';
import { ShadowFrame, type ShadowUniforms } from '../packages/renderer/src/dreamweave/gfx/shadows/pass.js';
import { createShadowsStep, receiverShadow, SHADOWS_FRAGMENT_LIGHT, SHADOWS_FRAGMENT_PARS, type ShadowTap } from '../packages/renderer/src/dreamweave/gfx/shadows/receiver.js';
import { createShadowsPhase, installShadows, SHADOW_CASTER_HOOK } from '../packages/renderer/src/dreamweave/gfx/shadows/index.js';
import {
  SH_FAR_END_M, SH_BLEND_BAND_M, SH_DEPTH_BIAS_M, SH_FAR_EVERY, SH_FAR_MIN_CASTER_RADIUS_M, SH_FREE_AFTER_MS, SH_MIN_CASTER_RADIUS_M, SH_NORMAL_OFFSET_TEXELS, SH_PRUNE_EVERY_FRAMES, SH_PULLBACK_M, SH_STRENGTH_FLOOR, SH_NEAR_SPLIT_M, SH_STRENGTH, SH_SUN_STEP_DEG,
} from '../packages/renderer/src/dreamweave/gfx/shadows/constants.js';
import { NO_EFFECTS, type GfxEffects } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import type { GfxFrameContext } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import { createRetailShaderRegistry } from '../packages/renderer/src/dreamweave/gfx/shaderRegistry.js';
import { installEnhancedGraphics, GFX_DEBUG_TOOLS, type GfxDebugTools } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import type { GfxController, GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { applyRetailLighting, CULL_NONE_DEFINE, setRetailShaderExtension, type RetailLightingKind } from '../packages/renderer/src/models/RetailLighting.js';
import { applySurfaceMaterialState, prepareSurfaceMesh, surfaceMaterialState, surfaceMeshHooks, TRANSLUCENT_SURFACE_KEY } from '../packages/renderer/src/models/MaterialFactory.js';
import { SH_MIN_TRANSLUCENT_CASTER_OPACITY } from '../packages/renderer/src/dreamweave/gfx/shadows/constants.js';
import { setPartTranslucency } from '../packages/renderer/src/models/ObjectTranslucency.js';
import { SHADOWS_TABLE } from '../tools/lib/gfx-ab-expect/shadows.ts';
import { resolveExpect } from '../tools/lib/gfx-ab-expect/index.ts';

afterEach(() => { surfaceMeshHooks.prepared = null; casterSwitches.alphaCasters = true; setRetailShaderExtension(null); clearNearOnly(); });

const NO_CHARACTERS: CharacterSource = { playerRoot: () => null, serverObjects: () => [] };
/** Resolve the pending casters under `o`'s top-level ancestor (no characters): what the next frame's `before` does. */
function settle(o: THREE.Object3D): number {
  let top = o;
  while (top.parent !== null) top = top.parent;
  return resolveCasters(top, NO_CHARACTERS);
}

// ---------------------------------------------------------------- cascade math

describe('Phase 4: cascade fit', () => {
  it('the slice sphere holds every corner of the slice, and its radius depends only on fov, aspect and depths', () => {
    for (const [fov, aspect, n, f] of [[90, 2, 0.1, 18], [60, 1.6, 16, 120], [40, 1, 1, 2]] as const) {
      const s = sliceSphere(fov, aspect, n, f);
      const t = Math.tan((fov * Math.PI) / 360);
      for (const z of [n, f]) for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
        const d = Math.hypot(sx * z * t * aspect, sy * z * t, z - s.centerDepth);
        expect(d).toBeLessThanOrEqual(s.radius + 1e-9);
      }
    }
  });

  it('the cascade radius does not change as the camera turns or moves', () => {
    const sphere = sliceSphere(90, 1.8, 0.1, SH_NEAR_SPLIT_M);
    const basis = lightBasis(new THREE.Vector3(0.3, 0.8, 0.2).normalize());
    const cam = new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000);
    const radii = new Set<number>();
    for (let i = 0; i < 12; i++) {
      cam.position.set(100 + i * 3.7, 20, -40 + i);
      cam.rotation.set(i * 0.1, i * 0.53, 0);
      cam.updateMatrixWorld();
      radii.add(fitCascade(cam.matrixWorld, sphere, basis, 2048, 150, newCascadeFit()).radius);
    }
    expect(radii.size).toBe(1);
  });

  it('the snapped centre moves only in whole texels, and a fixed world point keeps its fractional texel position', () => {
    const size = 2048;
    const sphere = sliceSphere(90, 1.8, 0.1, SH_NEAR_SPLIT_M);
    const basis = lightBasis(new THREE.Vector3(0.4, 0.7, -0.3).normalize());
    const cam = new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000);
    const world = new THREE.Vector3(43210.123, 12.5, 9876.54);
    const fracs: Array<[number, number]> = [];
    const centres: THREE.Vector3[] = [];
    for (let i = 0; i < 8; i++) {
      cam.position.set(43200 + i * 0.137, 10 + i * 0.05, 9870 - i * 0.311);
      cam.rotation.set(-0.2, i * 0.29, 0);
      cam.updateMatrixWorld();
      const fit = fitCascade(cam.matrixWorld, sphere, basis, size, 150, newCascadeFit());
      centres.push(fit.center.clone());
      // The map's texel coordinate of `world`: (x - (cx - r)) / texel.
      const tx = (world.dot(basis.r) - (fit.center.dot(basis.r) - fit.radius)) / fit.texel;
      const ty = (world.dot(basis.u) - (fit.center.dot(basis.u) - fit.radius)) / fit.texel;
      fracs.push([tx - Math.floor(tx), ty - Math.floor(ty)]);
    }
    const texel = (2 * sphere.radius) / size;
    for (const c of centres) {
      for (const axis of [basis.r, basis.u]) {
        const q = c.dot(axis) / texel;
        expect(Math.abs(q - Math.round(q))).toBeLessThan(1e-6);
      }
    }
    for (const fr of fracs) {
      expect(Math.abs(fr[0] - fracs[0][0])).toBeLessThan(1e-5);
      expect(Math.abs(fr[1] - fracs[0][1])).toBeLessThan(1e-5);
    }
  });

  it('the light basis is orthonormal with z toward the sun and matches Matrix4.lookAt (what three builds the shadow camera with)', () => {
    for (const d of [new THREE.Vector3(0.1, 0.99, 0.05), new THREE.Vector3(0.7, 0.3, -0.6), new THREE.Vector3(0, 1, 0)]) {
      const b = lightBasis(d.clone().normalize());
      expect(b.r.dot(b.u)).toBeCloseTo(0, 12);
      expect(b.z.dot(b.u)).toBeCloseTo(0, 12);
      const m = new THREE.Matrix4().lookAt(b.z, new THREE.Vector3(), b.u);
      const x = new THREE.Vector3().setFromMatrixColumn(m, 0), y = new THREE.Vector3().setFromMatrixColumn(m, 1);
      expect(x.distanceTo(b.r)).toBeLessThan(1e-9);
      expect(y.distanceTo(b.u)).toBeLessThan(1e-9);
    }
  });

  it('the sun is quantized to SH_SUN_STEP_DEG: a sub-step move keeps the key and the direction', () => {
    const a = new THREE.Vector3(), b = new THREE.Vector3();
    const d = new THREE.Vector3(0.3, 0.8, 0.2).normalize();
    const k1 = quantizeSunDir(d, SH_SUN_STEP_DEG, a);
    const d2 = d.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), (SH_SUN_STEP_DEG * Math.PI) / 180 / 10);
    expect(quantizeSunDir(d2, SH_SUN_STEP_DEG, b)).toBe(k1);
    expect(a.distanceTo(b)).toBe(0);
    const d3 = d.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), (SH_SUN_STEP_DEG * Math.PI) / 180 * 3);
    expect(quantizeSunDir(d3, SH_SUN_STEP_DEG, b)).not.toBe(k1);
    expect(a.length()).toBeCloseTo(1, 12);
  });
});

describe('Phase 4: gating and strength (truth table)', () => {
  it('strength: 0 at night, full by day, faded at dusk and with a weak sun', () => {
    expect(shadowStrength(-0.3, 1)).toBe(0);
    expect(shadowStrength(0.02, 1)).toBe(0);
    expect(shadowStrength(0.9, 1)).toBeCloseTo(SH_STRENGTH, 12);
    expect(shadowStrength(0.9, 0.75)).toBeCloseTo(SH_STRENGTH, 12);
    expect(shadowStrength(0.9, 0.375)).toBeCloseTo(SH_STRENGTH / 2, 12);
    expect(shadowStrength(0.9, 0)).toBe(0);
    const dusk = shadowStrength(0.08, 1);
    expect(dusk).toBeGreaterThan(0);
    expect(dusk).toBeLessThan(SH_STRENGTH);
  });

  it('active = effect on, outdoors, strength above 0', () => {
    const rows: Array<[boolean, boolean, number, boolean]> = [
      [true, false, 0.5, true], [false, false, 0.5, false], [true, true, 0.5, false], [true, false, 0, false],
    ];
    for (const [on, sealed, s, want] of rows) expect([on, sealed, s, shadowsActive(on, sealed, s)]).toEqual([on, sealed, s, want]);
  });
});

// ---------------------------------------------------------------- casters

/** A 2 m box: above SH_MIN_CASTER_RADIUS_M (lever 2), so the size rule never decides a fixture by accident. */
const box = (): THREE.BufferGeometry => new THREE.BoxGeometry(2, 2, 2);

function mat(kind: RetailLightingKind | null, st: Partial<THREE.Material> = {}): THREE.Material {
  const m = new THREE.MeshLambertMaterial();
  Object.assign(m, st);
  return kind ? applyRetailLighting(m, kind) : m;
}

describe('Phase 4: the caster rule', () => {
  it('truth table: object and cellobject casters when opaque or a clip-map; never additive, blended, landscape, envcell, sky or unlit', () => {
    const rows: Array<[string, THREE.Material, ReturnType<typeof casterClassOf>]> = [
      ['object opaque', mat('object'), 'opaque'],
      ['cellobject opaque', mat('cellobject'), 'opaque'],
      ['object clip-map', mat('object', { transparent: true, alphaTest: 0.4, depthWrite: true }), 'clip'],
      ['object alpha-blended', mat('object', { transparent: true, depthWrite: false }), null],
      ['object alpha test without depth write', mat('object', { transparent: true, alphaTest: 0.4, depthWrite: false }), null],
      ['object additive', mat('object', { blending: THREE.AdditiveBlending }), null],
      ['object AC_CULL_NONE (particles, portal tunnel)', mat('object', { defines: { [CULL_NONE_DEFINE]: '' } } as Partial<THREE.Material>), null],
      ['landscape', mat('landscape'), null],
      ['envcell', mat('envcell'), null],
      ['sky', mat('sky'), null],
      ['not retail-lit', mat(null), null],
    ];
    for (const [name, m, want] of rows) expect([name, casterClassOf(m)]).toEqual([name, want]);
  });

  it('a Translucent-only surface casts as opaque from 25% opacity; any other blend, or a part fade, never does', () => {
    expect(SH_MIN_TRANSLUCENT_CASTER_OPACITY).toBe(0.25);
    // 2x2 RGBA images: one fully opaque, one with a single see-through texel.
    const rgba = (lowAlpha: number | null): THREE.DataTexture => {
      const d = new Uint8Array(16).fill(255);
      if (lowAlpha !== null) d[7] = lowAlpha;
      return new THREE.DataTexture(d, 2, 2, THREE.RGBAFormat);
    };
    const tex = rgba(null);
    // Built through the real surface path, so the tag the rule reads is the one the factory writes.
    const surf = (type: number, translucency: number, fade = false, t: THREE.Texture | null = tex): THREE.Material => {
      const m = new THREE.MeshLambertMaterial();
      applySurfaceMaterialState(m, surfaceMaterialState(type, translucency, t, fade));
      return applyRetailLighting(m, 'object');
    };
    const rows: Array<[string, THREE.Material, ReturnType<typeof casterClassOf>]> = [
      ['lifestone crystal 0x12 t=0.25', surf(0x12, 0.25), 'opaque'],
      ['0x12 t=0 (blended, fully opaque)', surf(0x12, 0), 'opaque'],
      ['0x12 t=0.75 (25%, the floor)', surf(0x12, 0.75), 'opaque'],
      ['0x12 t=0.76 (24%)', surf(0x12, 0.76), null],
      ['cellobject 0x12 t=0.5', applyRetailLighting((() => { const m = new THREE.MeshLambertMaterial(); applySurfaceMaterialState(m, surfaceMaterialState(0x12, 0.5, tex)); return m; })(), 'cellobject'), 'opaque'],
      ['Alpha + Translucent 0x112', surf(0x112, 0.25), null],
      ['InvAlpha + Translucent 0x212', surf(0x212, 0.25), null],
      ['Additive + Translucent 0x10012', surf(0x10012, 0.25), null],
      ['clip-map + Translucent 0x14', surf(0x14, 0.25), null],
      ['opaque 0x2 faded (part alpha)', surf(0x2, 0, true), null],
      ['0x12 particle fade (materialHasAlpha)', surf(0x12, 0.25, true), null],
      ['0x12 texel alpha 127 (cut-out)', surf(0x12, 0.25, false, rgba(127)), null],
      ['0x12 texel alpha 128', surf(0x12, 0.25, false, rgba(128)), 'opaque'],
      ['0x12 unreadable image', surf(0x12, 0.25, false, new THREE.Texture()), null],
      ['0x12 short image data', surf(0x12, 0.25, false, new THREE.DataTexture(new Uint8Array(8).fill(255), 2, 2, THREE.RGBAFormat)), null],
      ['solid-colour 0x11 t=0.5 (no texture)', surf(0x11, 0.5, false, null), 'opaque'],
      ['tagged + AC_CULL_NONE', (() => { const m = surf(0x12, 0.25) as THREE.Material & { defines?: Record<string, unknown> }; m.defines = { ...(m.defines ?? {}), [CULL_NONE_DEFINE]: '' }; return m; })(), null],
    ];
    for (const [name, m, want] of rows) expect([name, casterClassOf(m)]).toEqual([name, want]);

    // The tag follows the latest state written to a material.
    const m = new THREE.MeshLambertMaterial();
    applySurfaceMaterialState(m, surfaceMaterialState(0x12, 0.25, tex));
    expect(m.userData[TRANSLUCENT_SURFACE_KEY]).toBe(true);
    applySurfaceMaterialState(m, surfaceMaterialState(0x112, 0.25, tex));
    expect(m.userData[TRANSLUCENT_SURFACE_KEY]).toBeUndefined();

    // A real part fade (ObjectTranslucency): the faded copy keeps the tag but no longer casts, even above 25%.
    const part = new THREE.Group();
    const faded = new THREE.Mesh(box(), surf(0x12, 0.25));
    part.add(faded);
    setPartTranslucency(part, 0.3); // opacity 0.75 * 0.7 = 0.525
    const fm = faded.material as THREE.Material;
    expect([fm.userData[TRANSLUCENT_SURFACE_KEY], fm.opacity > SH_MIN_TRANSLUCENT_CASTER_OPACITY, casterClassOf(fm)]).toEqual([true, true, null]);
    setPartTranslucency(part, 0); // restored: casts again
    expect(casterClassOf(faded.material as THREE.Material)).toBe('opaque');

    // And the mesh path: a crystal-shaped mesh is flagged, settles and casts with DoubleSide.
    const crystal = new THREE.Mesh(box(), surf(0x12, 0.25));
    expect(flagCaster(crystal)).toBe('opaque');
    expect(settle(crystal)).toBe(1);
    expect([crystal.castShadow, (crystal.material as THREE.Material).shadowSide]).toEqual([true, THREE.DoubleSide]);
  });

  it('a multi-material mesh casts only when every material does', () => {
    const g = new THREE.BufferGeometry();
    expect(meshCasterClass(new THREE.Mesh(g, [mat('object'), mat('object', { transparent: true, alphaTest: 0.5, depthWrite: true })]))).toBe('clip');
    expect(meshCasterClass(new THREE.Mesh(g, [mat('object'), mat('object', { transparent: true, depthWrite: false })]))).toBeNull();
  });

  it('flagCaster sets castShadow and DoubleSide shadowSide; clip-maps carry the alpha hook, which honours the switch', () => {
    const opaque = new THREE.Mesh(box(), mat('object'));
    expect(flagCaster(opaque)).toBe('opaque');
    expect([opaque.castShadow, pendingCasters.has(opaque)]).toEqual([false, true]); // off until classified
    expect(settle(opaque)).toBe(1);
    expect([opaque.castShadow, pendingCasters.has(opaque)]).toEqual([true, false]);
    expect((opaque.material as THREE.Material).shadowSide).toBe(THREE.DoubleSide);
    expect(Object.prototype.hasOwnProperty.call(opaque, 'onBeforeShadow')).toBe(false);

    const clipMat = mat('object', { transparent: true, alphaTest: 0.4, depthWrite: true });
    const clip = new THREE.Mesh(box(), clipMat);
    expect(flagCaster(clip)).toBe('clip');
    settle(clip);
    expect(clip.onBeforeShadow).toBe(CLIP_SHADOW_HOOK);
    const depth = new THREE.MeshDepthMaterial();
    const tex = new THREE.Texture();
    depth.alphaTest = 0.4; depth.map = tex;
    clip.onBeforeShadow(null as never, clip as never, null as never, null as never, null as never, depth, null as never);
    expect([depth.alphaTest, depth.map]).toEqual([0.4, tex]); // switch on: leaves shapes
    casterSwitches.alphaCasters = false;
    clip.onBeforeShadow(null as never, clip as never, null as never, null as never, null as never, depth, null as never);
    expect([depth.alphaTest, depth.map]).toEqual([0, null]); // switch off: solid

    const blended = new THREE.Mesh(box(), mat('object', { transparent: true, depthWrite: false }));
    expect(flagCaster(blended)).toBeNull();
    expect([blended.castShadow, pendingCasters.has(blended)]).toEqual([false, false]);
    expect((blended.material as THREE.Material).shadowSide).toBeNull();
  });

  it('lever 2: a caster whose bounding radius (times its scale) is under SH_MIN_CASTER_RADIUS_M never casts', () => {
    expect(SH_MIN_CASTER_RADIUS_M).toBe(0.5);
    const small = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.4, 0.4), mat('object'));
    expect(flagCaster(small)).toBe('opaque');
    expect(settle(small)).toBe(0);
    expect([small.castShadow, pendingCasters.has(small)]).toEqual([false, false]);
    small.scale.setScalar(3); // the same model scaled up casts
    flagCaster(small);
    expect(settle(small)).toBe(1);
    expect(small.castShadow).toBe(true);
  });

  it('lever b: a caster between SH_MIN_CASTER_RADIUS_M and SH_FAR_MIN_CASTER_RADIUS_M casts near only; the far pass leaves it out and restores it', () => {
    expect([SH_MIN_CASTER_RADIUS_M, SH_FAR_MIN_CASTER_RADIUS_M]).toEqual([0.5, 1.0]);
    const mid = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat('object')); // radius 0.87
    const big = new THREE.Mesh(box(), mat('object'));
    const scene = new THREE.Scene();
    scene.add(mid, big);
    flagCaster(mid); flagCaster(big);
    settle(scene);
    expect([mid.castShadow, big.castShadow, nearOnlyCasters.has(mid), nearOnlyCasters.has(big)]).toEqual([true, true, true, false]);
    const r = stubRenderer();
    const seen: Array<[string, boolean, boolean]> = [];
    const render = r.shadowMap.render;
    r.shadowMap.render = (lights, sc, cam) => { seen.push([lights[0]?.name ?? '', mid.castShadow, big.castShadow]); render(lights, sc, cam); };
    const phase = createShadowsPhase();
    runFrame(phase, r, ctxFor(r, 1, { scene }));
    expect(seen.filter((x) => x[0] !== '')).toEqual([['dwShadow.near', true, true], ['dwShadow.far', false, true]]);
    expect(mid.castShadow).toBe(true); // restored after the far pass
  });

  it('F1: near-only casters under a removed GROUP are pruned (every SH_PRUNE_EVERY_FRAMES frames, whatever the gate); new entries survive one prune; disable clears', () => {
    clearNearOnly();
    const scene = new THREE.Scene();
    const group = new THREE.Group();
    const parts = [0, 1, 2].map(() => new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat('object')));
    group.add(...parts);
    scene.add(group);
    for (const m of parts) flagCaster(m);
    settle(scene);
    expect([nearOnlyCasters.size, pendingCasters.size]).toEqual([3, 0]);
    scene.remove(group); // ServerObjectManager removes the object's group: the parts keep their parent
    expect(parts.every((m) => m.parent === group)).toBe(true);
    // Medium: the gate is off and no far pass ever runs, yet the periodic prune still runs.
    const r = stubRenderer();
    const phase = createShadowsPhase();
    const medium = { ...presetEffects('medium') };
    // Entries added since the last prune are skipped once, so the group's parts go at the second periodic prune.
    for (let f = 1; f <= SH_PRUNE_EVERY_FRAMES; f++) runFrame(phase, r, ctxFor(r, f, { scene, effects: medium }));
    expect(nearOnlyCasters.size).toBe(3);
    for (let f = SH_PRUNE_EVERY_FRAMES + 1; f <= 2 * SH_PRUNE_EVERY_FRAMES; f++) runFrame(phase, r, ctxFor(r, f, { scene, effects: medium }));
    expect(nearOnlyCasters.size).toBe(0);
    // A pending caster (never classified: a small part) under a group removed before it resolved: the new entry
    // survives the next prune (it was added this epoch), then goes at the one after.
    const g3 = new THREE.Group();
    const small = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 0.3), mat('object'));
    g3.add(small); scene.add(g3);
    flagCaster(small);
    expect(pendingCasters.has(small)).toBe(true);
    scene.remove(g3);
    expect(pruneNearOnly(scene)).toBe(0);
    expect(pendingCasters.has(small)).toBe(true);
    expect(pruneNearOnly(scene)).toBe(1);
    expect(pendingCasters.size).toBe(0);
    // An attached one stays, near-only or pending.
    const kept = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat('object'));
    const waiting = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat('object'));
    const g2 = new THREE.Group(); g2.add(kept, waiting); scene.add(g2);
    flagCaster(kept); settle(scene); flagCaster(waiting);
    pruneNearOnly(scene); pruneNearOnly(scene);
    expect([nearOnlyCasters.has(kept), pendingCasters.has(waiting)]).toEqual([true, true]);
    phase.casters.disable();
    expect([nearOnlyCasters.size, pendingCasters.size]).toEqual([0, 0]);
  });

  it('F5: any part of the player or a creature (small or 1.2 m) casts once attached, in the near cascade only; other meshes keep the size rule', () => {
    clearNearOnly();
    const scene = new THREE.Scene();
    const part = () => new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 0.3), mat('object')); // radius 0.26: under both cutoffs
    const player = new THREE.Group(); const limb = part(); player.add(new THREE.Group().add(limb));
    const npc = new THREE.Group(); const npcLimb = part(); npc.add(npcLimb);
    const crate = new THREE.Group(); const lid = part(); crate.add(lid);
    const bigPart = () => new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.4, 1.4), mat('object')); // radius 1.21: over both cutoffs
    const npcTorso = bigPart(); npc.add(npcTorso);
    const crateBody = bigPart(); crate.add(crateBody);
    const all = [limb, npcLimb, lid, npcTorso, crateBody];
    for (const m of all) expect(flagCaster(m)).toBe('opaque'); // pending: off at creation
    expect(all.map((m) => m.castShadow)).toEqual([false, false, false, false, false]);
    expect(pendingCasters.size).toBe(5);
    const e = env({ playerRoot: () => player, serverObjects: () => [{ mesh: npc, itemType: 0x10 }, { mesh: crate, itemType: 0x80 }] as never });
    const r = stubRenderer();
    const phase = createShadowsPhase({ farEvery: 1 });
    runFrame(phase, r, ctxFor(r, 1, { scene, env: e })); // nothing attached yet: all wait
    expect(pendingCasters.size).toBe(5);
    scene.add(player, npc, crate);
    runFrame(phase, r, ctxFor(r, 2, { scene, env: e }));
    expect(all.map((m) => m.castShadow)).toEqual([true, true, false, true, true]);
    expect(pendingCasters.size).toBe(0);
    expect(all.map((m) => nearOnlyCasters.has(m))).toEqual([true, true, false, true, false]);
    // The next frame draws both cascades: every character part casts into the near map and is off for the far one
    // (the 1.2 m torso too); the crate's 1.2 m body casts into both. All come back after the far pass.
    const seen: Array<[string, boolean[]]> = [];
    const render = r.shadowMap.render;
    const watched = [limb, npcLimb, npcTorso, crateBody];
    r.shadowMap.render = (lights, sc, cam) => { seen.push([lights[0]?.name ?? '', watched.map((m) => m.castShadow)]); render(lights, sc, cam); };
    runFrame(phase, r, ctxFor(r, 3, { scene, env: e }));
    expect(seen.filter((x) => x[0] !== '')).toEqual([['dwShadow.near', [true, true, true, true]], ['dwShadow.far', [false, false, false, true]]]);
    expect(watched.map((m) => m.castShadow)).toEqual([true, true, true, true]);
    expect((limb.material as THREE.Material).shadowSide).toBe(THREE.DoubleSide);
  });

  it('flagScene flags every mesh under the root once', () => {
    const root = new THREE.Group();
    const a = new THREE.Mesh(box(), mat('object'));
    const b = new THREE.Mesh(box(), mat('landscape'));
    const c = new THREE.InstancedMesh(box(), mat('object'), 4);
    root.add(a, b); a.add(c);
    expect(flagScene(root)).toBe(2);
    expect([pendingCasters.has(a), pendingCasters.has(b), pendingCasters.has(c)]).toEqual([true, false, true]);
    expect(settle(root)).toBe(2);
    expect([a.castShadow, b.castShadow, c.castShadow]).toEqual([true, false, true]);
  });

  it('the hook runs through prepareSurfaceMesh (all four mesh factories) once set', () => {
    const m = new THREE.Mesh(box(), mat('object'));
    prepareSurfaceMesh(m);
    expect(m.castShadow).toBe(false);
    surfaceMeshHooks.prepared = SHADOW_CASTER_HOOK;
    prepareSurfaceMesh(m);
    expect(pendingCasters.has(m)).toBe(true);
    settle(m);
    expect(m.castShadow).toBe(true);
  });
});

// ---------------------------------------------------------------- the pass

interface StubRenderer {
  shadowMap: { enabled: boolean; type: THREE.ShadowMapType; render(lights: THREE.Light[], scene: THREE.Scene, camera: THREE.Camera): void };
  info: { render: { calls: number; triangles: number } };
  autoClear: boolean;
  target: THREE.WebGLRenderTarget | null;
  clear: THREE.Color; alpha: number;
  log: string[];
  shadowCalls: Array<{ lights: string[]; enabled: boolean }>;
  typeWrites: number;
  /** Each light's shadow.matrix as the caster renderer computed it, at render time. */
  matrices: Record<string, THREE.Matrix4>;
  /** three's renderStateStack / renderListStack depth: render() pushes on entry and pops at its end (no finally). */
  depth: number;
  getRenderTarget(): THREE.WebGLRenderTarget | null;
  setRenderTarget(t: THREE.WebGLRenderTarget | null): void;
  render(scene: THREE.Scene, camera: THREE.Camera): void;
  getClearColor(c: THREE.Color): THREE.Color;
  getClearAlpha(): number;
  setClearColor(c: THREE.Color, a: number): void;
}

/**
 * Mimics three: every render() runs the shadow call (a no-op while disabled), then the scene's onAfterRender;
 * the shadow call sets white clear colour and leaves it, allocates a map, and counts one call per caster.
 */
function stubRenderer(): StubRenderer {
  let type: THREE.ShadowMapType = THREE.PCFShadowMap;
  const r: StubRenderer = {
    shadowMap: {
      enabled: false,
      get type() { return type; },
      set type(v) { type = v; r.typeWrites++; },
      render(lights, scene) {
        if (!r.shadowMap.enabled) return;
        if (lights.length === 0) return; // three: WebGLShadowMap.render returns at once with no lights
        r.shadowCalls.push({ lights: lights.map((l) => l.name), enabled: r.shadowMap.enabled });
        r.clear.setRGB(1, 1, 1); r.alpha = 1;
        for (const l of lights as THREE.DirectionalLight[]) {
          const s = l.shadow;
          if (!s.map) { s.map = new THREE.WebGLRenderTarget(s.mapSize.x, s.mapSize.y); s.map.depthTexture = new THREE.DepthTexture(s.mapSize.x, s.mapSize.y); }
          s.updateMatrices(l);
          r.matrices[l.name] = s.matrix.clone();
          let casters = 0;
          scene.traverse((o) => { if ((o as THREE.Mesh).isMesh && o.castShadow) casters++; });
          r.info.render.calls += casters; r.info.render.triangles += casters * 2;
        }
      },
    } as StubRenderer['shadowMap'],
    info: { render: { calls: 0, triangles: 0 } },
    autoClear: true, target: null, clear: new THREE.Color(0.2, 0.3, 0.4), alpha: 0.5, log: [], shadowCalls: [], typeWrites: 0, matrices: {}, depth: 0,
    getRenderTarget() { return r.target; },
    setRenderTarget(t) { r.target = t; },
    render(scene, camera) {
      r.log.push(scene.name || 'world');
      r.depth++; // renderStateStack.push / renderListStack.push
      r.shadowMap.render([], scene, camera);
      (scene.onAfterRender as (...a: unknown[]) => void)(r, scene, camera, r.target);
      r.depth--; // the pops: skipped when onAfterRender throws (three has no finally there)
    },
    getClearColor(c) { return c.copy(r.clear); },
    getClearAlpha() { return r.alpha; },
    setClearColor(c, a) { r.clear.copy(c); r.alpha = a; },
  };
  return r;
}

function sun(y: number, intensity = 1): THREE.DirectionalLight {
  const s = new THREE.DirectionalLight(0xffffff, intensity);
  s.position.set(Math.sqrt(1 - y * y) * 200, y * 200, 0);
  return s;
}

function env(over: Partial<GfxWorldEnv> = {}, sunLight: THREE.DirectionalLight | null = sun(0.8)): GfxWorldEnv {
  return { ...NULL_ENV, sun: () => sunLight, ...over };
}

const SHADOWS_ON: GfxEffects = { ...NO_EFFECTS, shadows: true };

function worldScene(): THREE.Scene {
  const s = new THREE.Scene();
  const caster = new THREE.Mesh(box(), mat('object'));
  flagCaster(caster);
  s.add(caster);
  return s;
}

function ctxFor(r: StubRenderer, frame: number, o: { effects?: GfxEffects; env?: GfxWorldEnv; scene?: THREE.Scene; camera?: THREE.Camera } = {}): GfxFrameContext {
  const camera = o.camera ?? new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000);
  return { renderer: r as never, scene: o.scene ?? worldScene(), camera, effects: o.effects ?? SHADOWS_ON, env: o.env ?? env(), frame };
}

/** One Enhanced frame as GfxPipeline runs it: before, then a draw that calls render() three times (the indoor view), then after. */
function runFrame(phase: ReturnType<typeof createShadowsPhase>, r: StubRenderer, ctx: GfxFrameContext): { onDuringDraw: number[] } {
  const onDuringDraw: number[] = [];
  phase.before(ctx);
  for (let i = 0; i < 3; i++) { r.render(ctx.scene, ctx.camera); onDuringDraw.push(phase.frame.uniforms.dwShOn.value); }
  phase.after();
  return { onDuringDraw };
}

describe('Phase 4: the pass with a stub renderer (draw calls render() three times)', () => {
  it('the caster renderer runs once per frame, enabled is false again afterwards, type is never written, clear colour, alpha, target and autoClear are restored', () => {
    const r = stubRenderer();
    const phase = createShadowsPhase();
    const prevTarget = new THREE.WebGLRenderTarget(4, 4);
    r.target = prevTarget;
    const camera = new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000);
    camera.position.set(12, 3, -7);
    camera.rotation.set(-0.3, 0.8, 0); // turned, so view space differs from world space
    const scene = worldScene();
    const ctxSun = sun(0.8, 0.5); // below SH_FULL_INTENSITY: the strength is not SH_STRENGTH itself
    const { onDuringDraw } = runFrame(phase, r, ctxFor(r, 1, { camera, scene, env: env({}, ctxSun) }));
    expect(phase.frame.passes).toBe(1);
    expect(r.shadowCalls.map((c) => c.lights)).toEqual([['dwShadow.near'], ['dwShadow.far']]); // first frame: both cascades
    expect(r.shadowMap.enabled).toBe(false);
    expect(r.typeWrites).toBe(0);
    expect([r.clear.getHex(), r.alpha]).toEqual([new THREE.Color(0.2, 0.3, 0.4).getHex(), 0.5]);
    expect(r.target).toBe(prevTarget);
    expect(r.autoClear).toBe(true);
    expect(onDuringDraw).toEqual([1, 1, 1]); // the receiver is on during the world draw
    expect(phase.frame.uniforms.dwShOn.value).toBe(0); // and off after it (after zeroes dwShOn)
    expect(phase.frame.uniforms.dwShMap0.value).toBeInstanceOf(THREE.DepthTexture);
    expect(phase.frame.uniforms.dwShMap0.value).not.toBe(phase.frame.placeholder);
    expect(phase.frame.uniforms.dwShStrength.value).toBeGreaterThan(0);
    const rep = phase.frame.report();
    expect([rep.near.calls, rep.near.triangles, rep.far.calls]).toEqual([1, 2, 1]);

    // F3: every receiver uniform, pinned to the value it must have.
    const u = phase.frame.uniforms;
    const c = phase.frame.cascades;
    const nearR = sliceSphere(90, 1.8, 0.1, SH_NEAR_SPLIT_M).radius;
    const farR = sliceSphere(90, 1.8, SH_NEAR_SPLIT_M - SH_BLEND_BAND_M, SH_FAR_END_M).radius; // the far slice starts at the blend band
    expect(c.near.fit.radius).toBeCloseTo(nearR, 9);
    expect(c.far.fit.radius).toBeCloseTo(farR, 9);
    const nearTexel = (2 * nearR) / 2048, farTexel = (2 * farR) / 1024;
    expect(u.dwShOffset.value.x).toBeCloseTo(nearTexel * SH_NORMAL_OFFSET_TEXELS, 12);
    expect(u.dwShOffset.value.y).toBeCloseTo(farTexel * SH_NORMAL_OFFSET_TEXELS, 12);
    expect(u.dwShBias.value.x).toBeCloseTo(SH_DEPTH_BIAS_M / (2 * nearR + SH_PULLBACK_M), 12);
    expect(u.dwShBias.value.y).toBeCloseTo(SH_DEPTH_BIAS_M / (2 * farR + SH_PULLBACK_M), 12);
    expect(u.dwShTexel.value.toArray()).toEqual([1 / 2048, 1 / 1024]);
    const sunDir = ctxSun.position.clone().sub(ctxSun.target.position).normalize();
    expect(u.dwShStrength.value).toBe(shadowStrength(sunDir.y, ctxSun.intensity));
    expect(u.dwShStrength.value).toBeCloseTo(SH_STRENGTH * 0.5 / 0.75, 12);
    const q = new THREE.Vector3();
    quantizeSunDir(sunDir, SH_SUN_STEP_DEG, q);
    const sunView = q.clone().transformDirection(camera.matrixWorldInverse);
    expect(u.dwShSunView.value.distanceTo(sunView)).toBeLessThan(1e-12);
    expect(u.dwShSunView.value.distanceTo(q)).toBeGreaterThan(0.1); // really in view space, not world (the camera is turned)
    expect(u.dwShMap0.value).toBe(c.near.light.shadow.map!.depthTexture);
    expect(u.dwShMap1.value).toBe(c.far.light.shadow.map!.depthTexture);
    expect(u.dwShMap0.value).not.toBe(u.dwShMap1.value);
    // stored = the shadow matrix three rendered with (not identity), and the uniform = stored x camera.matrixWorld.
    for (const [i, k] of [[0, 'near'], [1, 'far']] as const) {
      const stored = c[k].stored;
      expect(stored.equals(new THREE.Matrix4())).toBe(false);
      expect(stored.equals(r.matrices[`dwShadow.${k}`])).toBe(true);
      expect(u.dwShMat.value[i].equals(new THREE.Matrix4().multiplyMatrices(stored, camera.matrixWorld))).toBe(true);
    }
  });

  it('cadence: the near cascade every frame, the far one every other frame (farEvery 2), keeping the matrix it was rendered with', () => {
    const r = stubRenderer();
    const phase = createShadowsPhase({ farEvery: 2 });
    const camera = new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000);
    const scene = worldScene();
    const lights: string[][] = [];
    let storedFar = new THREE.Matrix4();
    for (let f = 1; f <= 5; f++) {
      camera.position.set(f * 3, 0, 0); // move enough that the fit changes every frame
      r.shadowCalls.length = 0;
      runFrame(phase, r, ctxFor(r, f, { camera, scene }));
      lights.push(r.shadowCalls.flatMap((c) => c.lights));
      const far = phase.frame.cascades.far.stored;
      expect(far.equals(new THREE.Matrix4())).toBe(false);
      expect(far.equals(r.matrices['dwShadow.far'])).toBe(true); // the matrix three rendered the far map with
      expect(phase.frame.cascades.near.stored.equals(r.matrices['dwShadow.near'])).toBe(true);
      if (f % 2 === 0) expect(far.equals(storedFar)).toBe(true); // not re-rendered: same stored matrix
      storedFar = far.clone();
      // The uniform is the stored matrix times this frame's camera.matrixWorld.
      expect(phase.frame.uniforms.dwShMat.value[1].equals(new THREE.Matrix4().multiplyMatrices(far, camera.matrixWorld))).toBe(true);
    }
    expect(lights).toEqual([
      ['dwShadow.near', 'dwShadow.far'], ['dwShadow.near'], ['dwShadow.near', 'dwShadow.far'], ['dwShadow.near'], ['dwShadow.near', 'dwShadow.far'],
    ]);
  });

  it('the default far cadence is SH_FAR_EVERY (S1 lever 1 and tuning lever a: every 4th frame)', () => {
    expect(SH_FAR_EVERY).toBe(4);
    const r = stubRenderer();
    const phase = createShadowsPhase();
    const camera = new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000);
    const scene = worldScene();
    const far: boolean[] = [];
    for (let f = 1; f <= 7; f++) {
      r.shadowCalls.length = 0;
      runFrame(phase, r, ctxFor(r, f, { camera, scene }));
      far.push(r.shadowCalls.some((c) => c.lights.includes('dwShadow.far')));
    }
    expect(far).toEqual([true, false, false, false, true, false, false]);
  });

  it('a sun-step change renders the far cascade at once', () => {
    const r = stubRenderer();
    const phase = createShadowsPhase();
    const s = sun(0.8);
    const e = env({}, s);
    const scene = worldScene();
    const camera = new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000);
    runFrame(phase, r, ctxFor(r, 1, { env: e, scene, camera }));
    s.position.set(150, 120, 30); // a different step
    r.shadowCalls.length = 0;
    runFrame(phase, r, ctxFor(r, 2, { env: e, scene, camera }));
    expect(r.shadowCalls.flatMap((c) => c.lights)).toEqual(['dwShadow.near', 'dwShadow.far']);
  });

  it('no map is rendered while sealed, at strength 0 (night), with the effect off, or with no sun; the receiver stays off', () => {
    const cases: Array<[string, Partial<Parameters<typeof ctxFor>[2]>]> = [
      ['sealed', { env: env({ sealedInterior: () => true }) }],
      ['night', { env: env({}, sun(-0.4)) }],
      ['dusk below the fade', { env: env({}, sun(0.01)) }],
      ['effect off', { effects: { ...NO_EFFECTS, lights: true } }],
      ['no sun', { env: env({}, null) }],
    ];
    for (const [name, over] of cases) {
      const r = stubRenderer();
      const phase = createShadowsPhase();
      const { onDuringDraw } = runFrame(phase, r, ctxFor(r, 1, over));
      expect([name, r.shadowCalls.length, phase.frame.passes, onDuringDraw]).toEqual([name, 0, 0, [0, 0, 0]]);
      expect([name, phase.frame.allocated]).toEqual([name, false]);
    }
  });

  it('a throwing caster render leaves the receiver off and the renderer state restored', () => {
    const r = stubRenderer();
    r.shadowMap.render = () => { throw new Error('boom'); };
    const phase = createShadowsPhase();
    expect(() => phase.before(ctxFor(r, 1))).toThrow('boom');
    expect(phase.frame.uniforms.dwShOn.value).toBe(0);
    expect(r.shadowMap.enabled).toBe(false);
    expect([r.clear.getHex(), r.alpha, r.autoClear, r.target]).toEqual([new THREE.Color(0.2, 0.3, 0.4).getHex(), 0.5, true, null]);
  });

  it('maps are freed SH_FREE_AFTER_MS after the effect turns off, leaving the placeholder bound; at Classic at once', () => {
    let t = 0;
    const r = stubRenderer();
    const phase = createShadowsPhase({ now: () => t });
    const scene = worldScene();
    runFrame(phase, r, ctxFor(r, 1, { scene }));
    expect(phase.frame.allocated).toBe(true);
    const off = { ...NO_EFFECTS, lights: true };
    phase.effects(off);
    runFrame(phase, r, ctxFor(r, 2, { scene, effects: off }));
    t = SH_FREE_AFTER_MS - 1;
    runFrame(phase, r, ctxFor(r, 3, { scene, effects: off }));
    expect(phase.frame.allocated).toBe(true); // a shed flipping back within the debounce keeps them
    t = SH_FREE_AFTER_MS;
    runFrame(phase, r, ctxFor(r, 4, { scene, effects: off }));
    expect(phase.frame.allocated).toBe(false);
    expect(phase.frame.uniforms.dwShMap0.value).toBe(phase.frame.placeholder);
    expect(phase.frame.uniforms.dwShMap1.value).toBe(phase.frame.placeholder);
    // Back on: allocates and renders again; then Classic frees at once.
    phase.effects(SHADOWS_ON);
    runFrame(phase, r, ctxFor(r, 5, { scene }));
    expect(phase.frame.allocated).toBe(true);
    phase.effects(NO_EFFECTS);
    expect(phase.frame.allocated).toBe(false);
    expect(phase.frame.uniforms.dwShMap0.value).toBe(phase.frame.placeholder);
  });

  it('the placeholder is a 1x1 compare-mode depth texture that three will upload (version above 0)', () => {
    const f = new ShadowFrame();
    expect([f.placeholder.image.width, f.placeholder.image.height, f.placeholder.compareFunction]).toEqual([1, 1, THREE.LessEqualCompare]);
    // three's setTexture2D uploads only when version > 0: at 0 the sampler binds nothing and every receiver draw fails on the GPU.
    expect(f.placeholder.version).toBeGreaterThan(0);
    expect(f.uniforms.dwShMap0.value).toBe(f.placeholder);
  });

  it('the cascades are fitted to the documented split and far end', () => {
    const r = stubRenderer();
    const phase = createShadowsPhase();
    const camera = new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000);
    runFrame(phase, r, ctxFor(r, 1, { camera }));
    expect(phase.frame.cascades.near.fit.radius).toBeCloseTo(sliceSphere(90, 1.8, 0.1, SH_NEAR_SPLIT_M).radius, 9);
    expect(phase.frame.uniforms.dwShSplit.value.toArray()).toEqual([SH_NEAR_SPLIT_M, 2, SH_FAR_END_M]);
  });

  it('the far slice starts at the blend band (split - band): pinned with a narrow camera, where the sphere is not clamped to the far cap', () => {
    const r = stubRenderer();
    const phase = createShadowsPhase();
    const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 4000);
    runFrame(phase, r, ctxFor(r, 1, { camera }));
    const want = sliceSphere(40, 1, SH_NEAR_SPLIT_M - SH_BLEND_BAND_M, SH_FAR_END_M);
    expect(want.centerDepth).toBeLessThan(SH_FAR_END_M); // not clamped: the start changes the radius
    expect(sliceSphere(40, 1, SH_NEAR_SPLIT_M, SH_FAR_END_M).radius).not.toBeCloseTo(want.radius, 3);
    expect(phase.frame.cascades.far.fit.radius).toBeCloseTo(want.radius, 9);
  });
});

describe('Phase 4: caster hook lifetime', () => {
  it('shadows on sets the hook and traverses the scene once on the next frame; Classic clears it; a shed (effects without shadows) keeps it', () => {
    const r = stubRenderer();
    const phase = createShadowsPhase();
    const scene = new THREE.Scene();
    const early = new THREE.Mesh(box(), mat('object'));
    scene.add(early);
    phase.effects(SHADOWS_ON);
    expect(surfaceMeshHooks.prepared).toBe(SHADOW_CASTER_HOOK);
    runFrame(phase, r, ctxFor(r, 1, { scene }));
    runFrame(phase, r, ctxFor(r, 2, { scene }));
    expect(phase.casters.traversals).toBe(1);
    expect(early.castShadow).toBe(true);
    phase.effects({ ...presetEffects('medium') }); // a shed to Medium
    expect(surfaceMeshHooks.prepared).toBe(SHADOW_CASTER_HOOK);
    phase.effects(SHADOWS_ON);
    runFrame(phase, r, ctxFor(r, 3, { scene }));
    expect(phase.casters.traversals).toBe(1); // no second traversal on restore
    phase.effects(NO_EFFECTS);
    expect(surfaceMeshHooks.prepared).toBeNull();
    phase.effects(SHADOWS_ON);
    runFrame(phase, r, ctxFor(r, 4, { scene }));
    expect(phase.casters.traversals).toBe(2);
  });
});

// ---------------------------------------------------------------- the receiver

function fixedController(effects: GfxEffects): GfxController {
  const state = { chosen: 'high', active: 'high', effects, chosenEffects: effects } as GfxState;
  return { get: () => state, subscribe: () => () => {}, setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false };
}

function compileKind(kind: RetailLightingKind) {
  const m = applyRetailLighting(new THREE.MeshLambertMaterial(), kind);
  const shader = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader: THREE.ShaderLib.lambert.vertexShader, fragmentShader: THREE.ShaderLib.lambert.fragmentShader };
  m.onBeforeCompile(shader as never, null as never);
  return shader;
}

describe('Phase 4: the receiver step', () => {
  it('compiles only into landscape and object kinds, and only when the chosen preset has shadows', () => {
    const f = new ShadowFrame();
    const step = createShadowsStep(f.uniforms, () => true);
    expect([step.id, step.kinds, step.compile, step.usesDirect]).toEqual(['shadows', ['landscape', 'object'], { effect: 'shadows' }, true]);
    const reg = createRetailShaderRegistry();
    reg.add(step);
    reg.setCompiled(presetEffects('medium'));
    expect(reg.compiledIds).toEqual([]);
    reg.setCompiled(presetEffects('high'));
    expect(reg.compiledIds).toEqual(['shadows']);
    setRetailShaderExtension(reg.extension(), reg.cacheKey());
    for (const kind of ['landscape', 'object', 'envcell', 'cellobject'] as const) {
      const s = compileKind(kind);
      const has = 'dwShOn' in s.uniforms;
      expect([kind, has, s.fragmentShader.includes('dwShadow *=')]).toEqual([kind, kind === 'landscape' || kind === 'object', kind === 'landscape' || kind === 'object']);
    }
  });

  it('needsDirect follows the frame gate: on at noon, off sealed (the scaffold then takes the retail line)', () => {
    const f = new ShadowFrame();
    const step = createShadowsStep(f.uniforms, (ctx) => f.gate(ctx));
    const reg = createRetailShaderRegistry();
    reg.add(step);
    reg.setCompiled(presetEffects('high'));
    const r = stubRenderer();
    reg.updateScaffold(ctxFor(r, 1));
    expect([reg.scaffold.dwRawLight.value, reg.scaffold.dwDirectOn.value]).toEqual([1, 1]);
    reg.updateScaffold(ctxFor(r, 2, { env: env({ sealedInterior: () => true }) }));
    expect([reg.scaffold.dwRawLight.value, reg.scaffold.dwDirectOn.value]).toEqual([0, 0]);
  });

  it('install: the step, the frame hook, the switch and the report are registered; info().shadows reports per-cascade counts', () => {
    const bag: Record<string, unknown> = {};
    const host = { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null };
    const inst = installEnhancedGraphics({ sceneManager: host, controller: fixedController({ ...presetEffects('high') }), setShaderExtension: () => {}, debugBag: bag, features: [installShadows] });
    expect(inst.shader.ids).toEqual(['shadows']);
    expect(inst.pipeline.frameHookIds).toEqual(['scaffold', 'shadows']);
    const dbg = bag[GFX_DEBUG_TOOLS] as GfxDebugTools;
    expect(dbg.set('shadowAlphaCasters', false)).toBe(true);
    expect(casterSwitches.alphaCasters).toBe(false);
    const info = dbg.info().shadows as { near: { calls: number; size: number }; far: { size: number } };
    expect([info.near.size, info.far.size, info.near.calls]).toEqual([2048, 1024, 0]);
    inst.uninstall();
    expect(surfaceMeshHooks.prepared).toBeNull();
  });
});

const wavecScenes = (): string[] => resolveExpect('wavec').scenes.map((x) => x.name);

describe('Phase 4: gfx-ab rows', () => {
  it('noon differs, midnight and dungeon identical, opaque-vs-shadows differs at noon; wavec carries them', () => {
    const key = (r: { scene: string; a?: string; b: string }) => `${r.scene}|${r.a ?? 'classic'}|${r.b}`;
    const rows = new Map(SHADOWS_TABLE.rows.map((r) => [key(r), r.expect]));
    expect(rows.get('holtburg-noon|classic|fx:shadows')).toBe('differs');
    expect(rows.get('holtburg-midnight|classic|fx:shadows')).toBe('identical');
    expect(rows.get('dungeon|classic|fx:shadows')).toBe('identical');
    expect(rows.get('holtburg-noon-trees|fx:shadows-opaque|fx:shadows')).toBe('differs');
    expect(rows.get('holtburg-noon-trees|classic|fx:shadows')).toBe('differs');
    expect(wavecScenes()).toContain('holtburg-noon-trees');
    const wavec = resolveExpect('wavec');
    expect(wavec.rows.filter((r) => r.table === 'shadows').length).toBe(SHADOWS_TABLE.rows.length);
  });
});

// ---------------------------------------------------------------- F3 / F4 / F6 (whole-branch review)

/**
 * The receiver GLSL, pinned. receiverShadow (receiver.ts) is its TS reference, tested below; any change to the GLSL
 * must change the reference and these pins together.
 */
const RECEIVER_PARS_PIN = "uniform float dwShOn;\nuniform float dwShStrength;\nuniform mat4 dwShMat[ 2 ];\nuniform vec3 dwShSunView;\nuniform vec2 dwShOffset;\nuniform vec2 dwShBias;\nuniform vec2 dwShTexel;\nuniform vec3 dwShSplit;\nuniform sampler2DShadow dwShMap0;\nuniform sampler2DShadow dwShMap1;\nfloat dwShPcf( sampler2DShadow m, vec3 c, float t ) {\n\tfloat o = t * 0.75;\n\treturn 0.25 * ( texture( m, vec3( c.xy + vec2( - o, - o ), c.z ) ) + texture( m, vec3( c.xy + vec2( o, - o ), c.z ) )\n\t\t+ texture( m, vec3( c.xy + vec2( - o, o ), c.z ) ) + texture( m, vec3( c.xy + vec2( o, o ), c.z ) ) );\n}\nbool dwShInside( vec3 c ) {\n\treturn all( greaterThanEqual( c, vec3( 0.0 ) ) ) && all( lessThanEqual( c, vec3( 1.0 ) ) );\n}\nfloat dwShNear( vec3 p, vec3 n ) {\n\tvec3 c = ( dwShMat[ 0 ] * vec4( p + n * dwShOffset.x, 1.0 ) ).xyz;\n\tc.z -= dwShBias.x;\n\treturn dwShInside( c ) ? dwShPcf( dwShMap0, c, dwShTexel.x ) : 1.0;\n}\nfloat dwShFar( vec3 p, vec3 n ) {\n\tvec3 c = ( dwShMat[ 1 ] * vec4( p + n * dwShOffset.y, 1.0 ) ).xyz;\n\tc.z -= dwShBias.y;\n\treturn dwShInside( c ) ? dwShPcf( dwShMap1, c, dwShTexel.y ) : 1.0;\n}\n";
const RECEIVER_LIGHT_PIN = "\t\tif ( dwShOn > 0.5 ) {\n\t\t\tvec3 dwShP = - vViewPosition;\n\t\t\tfloat dwShD = vViewPosition.z;\n\t\t\tvec3 dwShN = dot( dwPN, dwShSunView ) >= 0.0 ? dwPN : - dwPN;\n\t\t\tfloat dwShW = smoothstep( dwShSplit.x - dwShSplit.y, dwShSplit.x, dwShD );\n\t\t\tfloat dwShVis = 1.0;\n\t\t\tif ( dwShD < dwShSplit.z ) {\n\t\t\t\tfloat dwShA = dwShW < 1.0 ? dwShNear( dwShP, dwShN ) : 1.0;\n\t\t\t\tfloat dwShB = dwShW > 0.0 ? dwShFar( dwShP, dwShN ) : 1.0;\n\t\t\t\tdwShVis = mix( dwShA, dwShB, dwShW );\n\t\t\t\tdwShVis = mix( dwShVis, 1.0, smoothstep( dwShSplit.z * 0.85, dwShSplit.z, dwShD ) );\n\t\t\t}\n\t\t\tdwShadow *= mix( 1.0, dwShVis, dwShStrength );\n\t\t}";

/** Uniforms for the reference: an identity-ish cascade pair whose map coordinates are easy to reason about. */
function refUniforms(): ShadowUniforms {
  const f = new ShadowFrame();
  const u = f.uniforms;
  u.dwShOn.value = 1;
  u.dwShStrength.value = 0.5;
  // View (x, y) map straight to uv with a 0.5 shift; view z maps to depth via -z * dz (so depth grows with distance:
  // near 1/100 per m, far 1/200 per m, both inside 0..1 over their cascade).
  const m = (scale: number, dz: number) => new THREE.Matrix4().set(scale, 0, 0, 0.5, 0, scale, 0, 0.5, 0, 0, -dz, 0, 0, 0, 0, 1);
  u.dwShMat.value[0].copy(m(0.01, 0.01));
  u.dwShMat.value[1].copy(m(0.002, 0.005));
  u.dwShOffset.value.set(0.1, 0.5);
  u.dwShBias.value.set(0.001, 0.002);
  u.dwShTexel.value.set(1 / 2048, 1 / 1024);
  u.dwShSunView.value.set(0, 1, 0);
  u.dwShSplit.value.set(18, 2, 120);
  return u;
}

describe('Phase 4: the receiver (TS reference of the GLSL)', () => {
  it('the GLSL is exactly the text the reference mirrors', () => {
    expect(SHADOWS_FRAGMENT_PARS).toBe(RECEIVER_PARS_PIN);
    expect(SHADOWS_FRAGMENT_LIGHT).toBe(RECEIVER_LIGHT_PIN);
  });

  it('off, fully lit, fully shadowed: dwShadow = mix(1, vis, strength)', () => {
    const u = refUniforms();
    const at = (z: number) => ({ p: new THREE.Vector3(0, 0, -z), n: new THREE.Vector3(0, 1, 0), u });
    expect(receiverShadow(at(5), () => 0)).toBeCloseTo(0.5, 12);
    expect(receiverShadow(at(5), () => 1)).toBe(1);
    u.dwShOn.value = 0;
    expect(receiverShadow(at(5), () => 0)).toBe(1);
  });

  it('cascade choice and blend: near only before the band, far only past the split, a smoothstep mix inside it', () => {
    const u = refUniforms();
    const seen: number[] = [];
    const tap: ShadowTap = (i) => { seen.push(i); return i === 0 ? 0 : 1; };
    const vis = (z: number) => { seen.length = 0; return receiverShadow({ p: new THREE.Vector3(0, 0, -z), n: new THREE.Vector3(0, 1, 0), u }, tap); };
    expect(vis(10)).toBeCloseTo(0.5, 12); // near, shadowed
    expect([...new Set(seen)]).toEqual([0]);
    expect(vis(30)).toBe(1); // far, lit
    expect([...new Set(seen)]).toEqual([1]);
    const mid = vis(17); // inside the band: both
    expect([...new Set(seen)].sort()).toEqual([0, 1]);
    const w = 0.5 * 0.5 * (3 - 2 * 0.5); // smoothstep(16, 18, 17)
    expect(mid).toBeCloseTo(1 + ((0 + (1 - 0) * w) - 1) * 0.5, 12);
  });

  it('the far fade: fully lit at and past the far end, partly faded in the last 15%', () => {
    const u = refUniforms();
    const dark: ShadowTap = () => 0;
    const at = (z: number) => receiverShadow({ p: new THREE.Vector3(0, 0, -z), n: new THREE.Vector3(0, 1, 0), u }, dark);
    expect(at(100)).toBeCloseTo(0.5, 12); // before the fade starts (102)
    expect(at(120)).toBe(1);
    const t = (111 - 102) / 18;
    expect(at(111)).toBeCloseTo(1 - 0.5 * (1 - t * t * (3 - 2 * t)), 12);
  });

  it('the normal offset points toward the sun, the bias is subtracted, and the taps sit SH_PCF_OFFSET_TEXELS off', () => {
    const u = refUniforms();
    const taps: Array<[number, number, number, number]> = [];
    const tap: ShadowTap = (i, x, y, z) => { taps.push([i, x, y, z]); return 1; };
    // A normal facing away from the sun (down) is flipped up: the offset is +y.
    receiverShadow({ p: new THREE.Vector3(0, 0, -10), n: new THREE.Vector3(0, -1, 0), u }, tap);
    const ys = taps.map((t) => t[2]);
    const centreY = (Math.max(...ys) + Math.min(...ys)) / 2;
    expect(centreY).toBeCloseTo(0.5 + 0.01 * 0.1, 12); // 0.5 + scale * (+offset)
    const o = (1 / 2048) * 0.75;
    expect(Math.max(...ys) - Math.min(...ys)).toBeCloseTo(2 * o, 12);
    expect(taps.every((t) => t[0] === 0)).toBe(true);
    expect(taps[0][3]).toBeCloseTo(0.1 - 0.001, 12); // depth 10/100, bias subtracted
  });
});

describe('Phase 4: F4, a throw inside the caster renderer', () => {
  it('is caught inside onAfterRender (three pops its stacks), rethrown after render() returns, and leaves the state restored', () => {
    const r = stubRenderer();
    const render = r.shadowMap.render;
    r.shadowMap.render = (lights, sc, cam) => { if (lights.length) throw new Error('caster boom'); render(lights, sc, cam); };
    const phase = createShadowsPhase();
    expect(() => phase.before(ctxFor(r, 1))).toThrow('caster boom');
    expect(r.depth).toBe(0); // balanced: every push popped
    expect([phase.frame.uniforms.dwShOn.value, r.shadowMap.enabled, r.autoClear, r.target]).toEqual([0, false, true, null]);
    // The next frame works.
    r.shadowMap.render = render;
    runFrame(phase, r, ctxFor(r, 2));
    expect(r.depth).toBe(0);
    expect(phase.frame.passes).toBe(2);
  });
});

describe('Phase 4: F6', () => {
  it('a strength below SH_STRENGTH_FLOOR counts as off: no map', () => {
    // Find a sun height whose raw strength is just under the floor.
    let y = 0.02;
    while (SH_STRENGTH * ((t) => t * t * (3 - 2 * t))((y - 0.02) / 0.13) < SH_STRENGTH_FLOOR * 0.9) y += 0.0005;
    expect(shadowStrength(y, 1)).toBe(0);
    expect(shadowStrength(y + 0.03, 1)).toBeGreaterThanOrEqual(SH_STRENGTH_FLOOR);
    const r = stubRenderer();
    const phase = createShadowsPhase();
    runFrame(phase, r, ctxFor(r, 1, { env: env({}, sun(y)) }));
    expect([phase.frame.passes, r.shadowCalls.length]).toEqual([0, 0]);
  });

  it('the hook is cleared SH_FREE_AFTER_MS after shadows leave the effects in force (a short shed keeps it)', () => {
    let t = 0;
    const r = stubRenderer();
    const phase = createShadowsPhase({ now: () => t });
    const scene = worldScene();
    phase.effects(SHADOWS_ON);
    runFrame(phase, r, ctxFor(r, 1, { scene }));
    const medium = { ...presetEffects('medium') };
    phase.effects(medium);
    runFrame(phase, r, ctxFor(r, 2, { scene, effects: medium }));
    t = SH_FREE_AFTER_MS - 1;
    runFrame(phase, r, ctxFor(r, 3, { scene, effects: medium }));
    expect(surfaceMeshHooks.prepared).toBe(SHADOW_CASTER_HOOK);
    t = SH_FREE_AFTER_MS;
    runFrame(phase, r, ctxFor(r, 4, { scene, effects: medium }));
    expect(surfaceMeshHooks.prepared).toBeNull();
    phase.effects(SHADOWS_ON); // back: set again, one more traversal
    runFrame(phase, r, ctxFor(r, 5, { scene }));
    expect([surfaceMeshHooks.prepared === SHADOW_CASTER_HOOK, phase.casters.traversals]).toEqual([true, 2]);
  });

  it('the sun-step key is a number, and per-cascade reports and light arrays are reused across frames', () => {
    expect(typeof quantizeSunDir(new THREE.Vector3(0.3, 0.8, 0.2), SH_SUN_STEP_DEG, new THREE.Vector3())).toBe('number');
    const r = stubRenderer();
    const phase = createShadowsPhase();
    const arrays = new Set<unknown>();
    const render = r.shadowMap.render;
    r.shadowMap.render = (lights, sc, cam) => { if (lights.length) arrays.add(lights); render(lights, sc, cam); };
    const scene = worldScene();
    for (let f = 1; f <= 9; f++) runFrame(phase, r, ctxFor(r, f, { scene }));
    expect(arrays.size).toBe(2); // one array per cascade, for every render
  });
});
