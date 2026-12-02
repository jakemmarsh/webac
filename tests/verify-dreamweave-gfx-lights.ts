/**
 * Enhanced Graphics Phase 3 (lights): outdoor lamps and torches, elemental-weapon lights, the nearest-8
 * light array and its shader step. Plan: gfx-wave-b-plan.md, "Phase 3, lights".
 */
import { describe, it, expect, afterEach, beforeAll, vi } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import type { CreateObjectData } from '@ac/network';
import { installEnhancedGraphics, GFX_DEBUG_TOOLS, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxEffects, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxFrameContext } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import { createRetailShaderRegistry } from '../packages/renderer/src/dreamweave/gfx/shaderRegistry.js';
import { STEP_ORDER } from '../packages/renderer/src/dreamweave/gfx/uniforms.js';
import { gfxStreamerDeps, gfxWorldHooks } from '../packages/renderer/src/dreamweave/gfx/worldHooks.js';
import { installLights, LightsFrame, setWeaponLightsEnabled, weaponLightsEnabled } from '../packages/renderer/src/dreamweave/gfx/lights/index.js';
import {
  createLightsStep, daylightGain, DW_L_MAX, LIGHT_UNIFORMS, LightPicker, MAX_EDGE_DISTANCE, POINT_GAIN_NIGHT, selectLights, writeLightUniforms,
} from '../packages/renderer/src/dreamweave/gfx/lights/lightSet.js';
import {
  recentreLight, setupWorldLights, staticLightIndex, StaticLightIndex, STATIC_MAX_INTENSITY, STATIC_RANGE_SCALE,
  type SetupLightsLike, type WorldLight,
} from '../packages/renderer/src/dreamweave/gfx/lights/staticLights.js';
import {
  elementLightColor, WeaponLightTracker, WEAPON_INTENSITY, WEAPON_RANGE, WEAPON_SCAN_FRAMES, weaponUiEffects, wieldedUnder,
} from '../packages/renderer/src/dreamweave/gfx/lights/weaponLights.js';
import { applyRetailLighting, GLSL_IN_CELL, retailLightRange, setRetailShaderExtension, type RetailLightingKind } from '../packages/renderer/src/models/RetailLighting.js';
import { ServerObjectManager, type ServerObject } from '../packages/renderer/src/world/ServerObjectManager.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

afterEach(() => { setRetailShaderExtension(null); vi.restoreAllMocks(); });

// ---------------------------------------------------------------- helpers

function setup(lights: Array<{ x: number; y: number; z: number; color?: number; intensity?: number; falloff?: number }>,
  sphere?: { x: number; y: number; z: number; r: number }): SetupLightsLike {
  return {
    lights: new Map(lights.map((l, i) => [i, {
      color: l.color ?? 0xffc89664, intensity: l.intensity ?? 1, falloff: l.falloff ?? 5,
      viewerSpaceLocation: { origin: { x: l.x, y: l.y, z: l.z } },
    }])),
    sortingSphere: sphere ? { origin: { x: sphere.x, y: sphere.y, z: sphere.z }, radius: sphere.r } : undefined,
  };
}

const at = (x: number, y: number, z: number) => new THREE.Matrix4().makeTranslation(x, y, z);

function light(x: number, y: number, z: number, range = 5, w: 0 | 1 = 0): WorldLight {
  return { x, y, z, r: 1, g: 1, b: 1, range, w };
}

function env(over: Partial<GfxWorldEnv> = {}): GfxWorldEnv {
  return { ...NULL_ENV, ...over };
}

function ctx(over: Partial<GfxFrameContext> & { effects?: Readonly<GfxEffects> } = {}): GfxFrameContext {
  const camera = new THREE.PerspectiveCamera();
  camera.updateMatrixWorld();
  return {
    renderer: {} as THREE.WebGLRenderer, scene: new THREE.Scene(), camera,
    effects: { ...NO_EFFECTS, lights: true }, env: NULL_ENV, frame: 1, ...over,
  };
}

/** A holder like a creature's setup group: root > part_N > wielded_<loc> (userData.wieldedGuid). */
function holder(guid: number, opts: { inScene?: boolean; depth?: 2 | 3 } = {}): { root: THREE.Group; held: THREE.Object3D } {
  const root = new THREE.Group();
  const part = new THREE.Group();
  part.name = 'part_1';
  root.add(part);
  const held = new THREE.Group();
  held.name = 'wielded_1';
  held.userData.wieldedGuid = guid;
  if (opts.depth === 3) { const mid = new THREE.Group(); part.add(mid); mid.add(held); } else part.add(held);
  if (opts.inScene !== false) new THREE.Scene().add(root);
  return { root, held };
}

function sobj(guid: number, mesh: THREE.Object3D | null, extra: Partial<ServerObject> = {}): ServerObject {
  return { guid, mesh, ...extra } as ServerObject;
}

function sun(elevY: number, intensity = 1): THREE.DirectionalLight {
  const s = new THREE.DirectionalLight(0xffffff, intensity);
  const horiz = Math.sqrt(Math.max(0, 1 - elevY * elevY));
  s.position.set(horiz * 200, elevY * 200, 0);
  s.target.position.set(0, 0, 0);
  return s;
}

// ---------------------------------------------------------------- colour map

describe('Phase 3: element colours (UiEffects)', () => {
  it('Fire 0x20 orange, Lightning 0x40 violet, Frost 0x80 pale blue, Acid 0x100 green; none otherwise', () => {
    expect(elementLightColor(0x20)).toEqual([1.0, 0.55, 0.22]);
    expect(elementLightColor(0x40)).toEqual([0.72, 0.55, 1.0]);
    expect(elementLightColor(0x80)).toEqual([0.5, 0.75, 1.0]);
    expect(elementLightColor(0x100)).toEqual([0.45, 1.0, 0.4]);
    expect(elementLightColor(0)).toBeNull();
    expect(elementLightColor(undefined)).toBeNull();
    expect(elementLightColor(0x1 | 0x10 | 0x200)).toBeNull(); // Magical, Poisoned and the rest give no light
  });

  it('one element per item: Fire wins, then Lightning, Frost, Acid', () => {
    expect(elementLightColor(0x20 | 0x40 | 0x80 | 0x100)).toEqual(elementLightColor(0x20));
    expect(elementLightColor(0x40 | 0x80 | 0x100)).toEqual(elementLightColor(0x40));
    expect(elementLightColor(0x80 | 0x100)).toEqual(elementLightColor(0x80));
  });

  it('UiEffects lookup: own equipment, then the update mirror, then CreateObject\'s value (0 is a value, not missing)', () => {
    const o = { guid: 7, mesh: null, uiEffects: 0x40, wireUiEffects: 0x80 };
    expect(weaponUiEffects(7, env({ ownItemUiEffects: () => 0x20 }), o)).toBe(0x20);
    expect(weaponUiEffects(7, env(), o)).toBe(0x40);
    expect(weaponUiEffects(7, env(), { ...o, uiEffects: undefined })).toBe(0x80);
    expect(weaponUiEffects(7, env(), { ...o, uiEffects: 0 })).toBe(0); // an update that cleared the glow
    expect(weaponUiEffects(7, env(), undefined)).toBeUndefined();
  });
});

// ---------------------------------------------------------------- recentre + world lights

describe('Phase 3: the recentre rule and a Setup\'s world lights', () => {
  const sphere = { origin: { x: 0, y: 0, z: 1 }, radius: 1 };
  it('a single light outside a real sorting sphere moves over its centre', () => {
    expect(recentreLight(-2, -2, sphere, 1)).toEqual({ x: 0, y: 0 });
  });
  it('a sphere at or below 0.5 m is not a real one: no recentre', () => {
    expect(recentreLight(-2, -2, { origin: { x: 0, y: 0, z: 0 }, radius: 0.5 }, 1)).toEqual({ x: -2, y: -2 });
    expect(recentreLight(-2, -2, { origin: { x: 0, y: 0, z: 0 }, radius: 0 }, 1)).toEqual({ x: -2, y: -2 });
    expect(recentreLight(-2, -2, undefined, 1)).toEqual({ x: -2, y: -2 });
  });
  it('two lights never collapse onto one point', () => {
    expect(recentreLight(-2, -2, sphere, 2)).toEqual({ x: -2, y: -2 });
  });
  it('a light inside the sphere (ground plane) stays', () => {
    expect(recentreLight(0.5, 0.5, sphere, 1)).toEqual({ x: 0.5, y: 0.5 });
  });

  it('world lights: AC (x, y, z up) to three (x, z, y) through the static\'s matrix; intensity capped at 1.5; range x 1.4', () => {
    const s = setup([{ x: 0.5, y: 1, z: 2, color: 0xff806040, intensity: 3, falloff: 6 }]);
    const m = new THREE.Matrix4().compose(new THREE.Vector3(100, 10, 200), new THREE.Quaternion(), new THREE.Vector3(1, 1, 1));
    const [l] = setupWorldLights(s, m);
    expect([l.x, l.y, l.z]).toEqual([100.5, 12, 201]);
    expect(l.r).toBeCloseTo((0x80 / 255) * STATIC_MAX_INTENSITY, 6);
    expect(l.g).toBeCloseTo((0x60 / 255) * STATIC_MAX_INTENSITY, 6);
    expect(l.b).toBeCloseTo((0x40 / 255) * STATIC_MAX_INTENSITY, 6);
    expect(l.range).toBeCloseTo(retailLightRange(6) * STATIC_RANGE_SCALE, 6);
    expect(l.w).toBe(0);
    const [weak] = setupWorldLights(setup([{ x: 0, y: 0, z: 0, color: 0xffffffff, intensity: 0.5 }]), m);
    expect(weak.r).toBeCloseTo(0.5, 6); // under the cap: unchanged
  });

  it('world lights follow the static\'s rotation, and the recentred light keeps its height', () => {
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
    const m = new THREE.Matrix4().compose(new THREE.Vector3(0, 0, 0), q, new THREE.Vector3(1, 1, 1));
    const [l] = setupWorldLights(setup([{ x: 1, y: 0, z: 0 }]), m);
    expect(l.x).toBeCloseTo(0, 6);
    expect(l.z).toBeCloseTo(-1, 6);
    const [c] = setupWorldLights(setup([{ x: -2, y: -2, z: 2.5 }], { x: 0, y: 0, z: 1, r: 1 }), at(10, 0, 20));
    expect([c.x, c.y, c.z]).toEqual([10, 2.5, 20]);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('Phase 3: the Holtburg lamp post (portal.dat)', () => {
  let lamp: SetupModel;
  beforeAll(() => { lamp = new SetupModel(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x020005D8)!)); });
  it('0x020005D8 has one light offset outside its sorting sphere, and the rule pulls it back over the post', () => {
    expect(lamp.lights.size).toBe(1);
    const o = [...lamp.lights.values()][0].viewerSpaceLocation.origin;
    const ss = lamp.sortingSphere;
    expect(ss.radius).toBeGreaterThan(0.5);
    expect(Math.hypot(o.x - ss.origin.x, o.y - ss.origin.y)).toBeGreaterThan(ss.radius);
    const [l] = setupWorldLights(lamp, at(0, 0, 0));
    expect(l.x).toBeCloseTo(ss.origin.x, 5);
    expect(l.z).toBeCloseTo(ss.origin.y, 5);
    expect(l.y).toBeCloseTo(o.z, 5);
  });
});

// ---------------------------------------------------------------- block index

describe('Phase 3: the static light block index', () => {
  const lit = setup([{ x: 0, y: 0, z: 2 }]);
  const two = setup([{ x: -1, y: 0, z: 2 }, { x: 1, y: 0, z: 2 }]);
  const dark = setup([]);
  const resolver = (id: number) => (id === 1 ? lit : id === 2 ? two : id === 3 ? dark : null);

  it('adds a lit static\'s lights; statics with no lights, or no Setup, add nothing', () => {
    const idx = new StaticLightIndex();
    idx.setResolver(resolver);
    idx.staticPlaced(0xA9B4, 1, at(0, 0, 0));
    idx.staticPlaced(0xA9B4, 2, at(10, 0, 0));
    idx.staticPlaced(0xA9B4, 3, at(20, 0, 0));
    idx.staticPlaced(0xA9B4, 9, at(30, 0, 0));
    expect(idx.all()).toHaveLength(3);
    expect(idx.blockCount).toBe(1);
  });

  it('dedupes a repeat report of the same static in a block (an aborted load reporting again, no unload)', () => {
    const idx = new StaticLightIndex();
    idx.setResolver(resolver);
    idx.staticPlaced(1, 1, at(5, 0, 5));
    idx.staticPlaced(1, 1, at(5, 0, 5));
    idx.staticPlaced(1, 1, at(5.001, 0, 5)); // same centimetre
    expect(idx.all()).toHaveLength(1);
    idx.staticPlaced(1, 1, at(6, 0, 5)); // a second lamp of the same Setup elsewhere in the block
    expect(idx.all()).toHaveLength(2);
    idx.staticPlaced(2, 1, at(5, 0, 5)); // another block: its own statics
    expect(idx.all()).toHaveLength(3);
  });

  it('unload drops only that block; a rebuild (unload, then its statics again) ends with one copy', () => {
    const idx = new StaticLightIndex();
    idx.setResolver(resolver);
    idx.staticPlaced(1, 1, at(0, 0, 0));
    idx.staticPlaced(2, 1, at(50, 0, 0));
    idx.blockUnloaded(1);
    expect(idx.all().map((l) => l.x)).toEqual([50]);
    idx.blockUnloaded(2);
    idx.staticPlaced(2, 1, at(50, 0, 0));
    expect(idx.all()).toHaveLength(1);
    idx.blockUnloaded(77); // unknown block: no-op
    expect(idx.all()).toHaveLength(1);
  });

  it('statics before the resolver wait, deduped, and resolve when it is set; an unload drops them', () => {
    const idx = new StaticLightIndex();
    idx.staticPlaced(1, 1, at(0, 0, 0));
    idx.staticPlaced(1, 1, at(0, 0, 0));
    idx.staticPlaced(2, 1, at(9, 0, 0));
    idx.blockUnloaded(2);
    expect(idx.pendingCount).toBe(1);
    expect(idx.all()).toHaveLength(0);
    idx.setResolver(resolver);
    expect(idx.pendingCount).toBe(0);
    expect(idx.all().map((l) => l.x)).toEqual([0]);
  });

  it('keeps a copy of the matrix while pending (the streamer may reuse its own)', () => {
    const idx = new StaticLightIndex();
    const m = at(3, 0, 0);
    idx.staticPlaced(1, 1, m);
    m.makeTranslation(99, 0, 0);
    idx.setResolver(resolver);
    expect(idx.all()[0].x).toBe(3);
  });

  it('the world hooks feed the shared index (gfxWorldHooks.impl), and their errors stay inside', () => {
    expect(gfxWorldHooks.impl).toBe(staticLightIndex);
    staticLightIndex.clear();
    staticLightIndex.setResolver(resolver);
    try {
      gfxWorldHooks.staticPlaced(0x1234, 1, at(1, 2, 3));
      expect(staticLightIndex.all()).toHaveLength(1);
      gfxWorldHooks.blockUnloaded(0x1234);
      expect(staticLightIndex.all()).toHaveLength(0);
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      staticLightIndex.setResolver(() => { throw new Error('dat'); });
      expect(() => gfxWorldHooks.staticPlaced(0x1234, 1, at(0, 0, 0))).not.toThrow();
      void err;
    } finally {
      staticLightIndex.setResolver(null);
      staticLightIndex.clear();
    }
  });
});

// ---------------------------------------------------------------- selection + gain

describe('Phase 3: selection and daylight gain', () => {
  it('nearest first by distance to the light\'s sphere, ties by centre distance; capped', () => {
    const near = light(3, 0, 0, 1);    // edge 2
    const big = light(10, 0, 0, 9.5);  // edge 0.5: wins over `near`
    const inside1 = light(1, 0, 0, 5); // edge 0, centre 1
    const inside2 = light(2, 0, 0, 5); // edge 0, centre 2
    const out = selectLights([near, big, inside2, inside1], { x: 0, y: 0, z: 0 }, 3);
    expect(out).toEqual([inside1, inside2, big]);
    const many = Array.from({ length: 20 }, (_, i) => light(i + 10, 0, 0, 1));
    expect(selectLights(many, { x: 0, y: 0, z: 0 }, DW_L_MAX)).toEqual(many.slice(0, DW_L_MAX));
  });

  it('drops lights whose sphere is farther than MAX_EDGE_DISTANCE, and zero-range lights', () => {
    const far = light(MAX_EDGE_DISTANCE + 6, 0, 0, 5);
    const edge = light(MAX_EDGE_DISTANCE + 5, 0, 0, 5);
    expect(selectLights([far, edge, light(0, 0, 0, 0)], { x: 0, y: 0, z: 0 }, 8)).toEqual([edge]);
  });

  it('reuses the out array', () => {
    const out: WorldLight[] = [light(9, 9, 9)];
    const r = selectLights([light(1, 0, 0)], { x: 0, y: 0, z: 0 }, 8, out);
    expect(r).toBe(out);
    expect(out).toHaveLength(1);
    expect(out[0].x).toBe(1);
  });

  it('gain: 0.8 with no sun or the sun down; full daylight keeps 15% of it; a dim sun fades less', () => {
    expect(daylightGain(null)).toBe(POINT_GAIN_NIGHT);
    expect(POINT_GAIN_NIGHT).toBe(0.8);
    expect(daylightGain(sun(-0.5))).toBeCloseTo(0.8, 9);
    expect(daylightGain(sun(0))).toBeCloseTo(0.8, 9);
    expect(daylightGain(sun(0.9, 1))).toBeCloseTo(0.8 * 0.15, 9);
    const dim = daylightGain(sun(0.9, 0.375)); // intensity/0.75 = 0.5
    expect(dim).toBeCloseTo(0.8 * (1 - 0.85 * 0.5), 9);
    const dawn = daylightGain(sun(0.2, 1));
    expect(dawn).toBeLessThan(0.8);
    expect(dawn).toBeGreaterThan(0.12);
  });

  it('the gain reads the direction from the sun\'s target, not the world origin', () => {
    const s = sun(-0.5);
    s.position.y += 1000; // above the origin, but...
    s.target.position.set(0, 2000, 0); // ...below its own target: still night
    expect(daylightGain(s)).toBeCloseTo(0.8, 9);
  });
});

// ---------------------------------------------------------------- uniforms + step

describe('Phase 3: the light array uniforms and the shader step', () => {
  it('positions go to view space, w carries the dynamic flag; colour times gain, a = range; the rest zeroed', () => {
    const view = new THREE.Matrix4().makeTranslation(0, 0, -10);
    const n = writeLightUniforms([light(1, 2, 3, 6, 0), { ...light(4, 5, 6, 8, 1), r: 0.5 }], view, 0.5);
    expect(n).toBe(2);
    expect(LIGHT_UNIFORMS.dwLCount.value).toBe(2);
    expect(LIGHT_UNIFORMS.dwLPos.value[0].toArray()).toEqual([1, 2, -7, 0]);
    expect(LIGHT_UNIFORMS.dwLPos.value[1].toArray()).toEqual([4, 5, -4, 1]);
    expect(LIGHT_UNIFORMS.dwLCol.value[0].toArray()).toEqual([0.5, 0.5, 0.5, 6]);
    expect(LIGHT_UNIFORMS.dwLCol.value[1].toArray()).toEqual([0.25, 0.5, 0.5, 8]);
    for (let i = 2; i < DW_L_MAX; i++) expect(LIGHT_UNIFORMS.dwLCol.value[i].toArray()).toEqual([0, 0, 0, 0]);
    expect(writeLightUniforms([], null, 1)).toBe(0);
    expect(LIGHT_UNIFORMS.dwLCount.value).toBe(0);
    expect(LIGHT_UNIFORMS.dwLCol.value[0].toArray()).toEqual([0, 0, 0, 0]);
    expect(writeLightUniforms(Array.from({ length: 12 }, () => light(0, 0, 0)), view, 1)).toBe(DW_L_MAX);
    writeLightUniforms([], null, 0);
  });

  /** Compile a retail program through a registry holding only the lights step. */
  function compileWithLights(kind: RetailLightingKind) {
    const reg = createRetailShaderRegistry();
    reg.add(createLightsStep(() => 0));
    const mat = applyRetailLighting(new THREE.MeshLambertMaterial(), kind);
    setRetailShaderExtension(reg.extension(), reg.cacheKey());
    const shader = {
      uniforms: {} as Record<string, THREE.IUniform>,
      vertexShader: THREE.ShaderLib.lambert.vertexShader,
      fragmentShader: THREE.ShaderLib.lambert.fragmentShader,
    };
    mat.onBeforeCompile(shader as never, null as never);
    return { mat, shader, reg };
  }

  it('the step runs in every lit kind with its uniforms; the fragment loop is tag-free and runs to dwLCount', () => {
    const s = createLightsStep(() => 0);
    expect(s.id).toBe('lights');
    expect(s.order).toBe(STEP_ORDER.lights);
    expect([...s.kinds].sort()).toEqual(['cellobject', 'envcell', 'landscape', 'object']);
    expect(Object.keys(s.uniforms!).every((n) => n.startsWith('dwL'))).toBe(true);
    for (const kind of ['landscape', 'object', 'envcell', 'cellobject'] as const) {
      const { shader } = compileWithLights(kind);
      expect(shader.uniforms.dwLPos).toBe(LIGHT_UNIFORMS.dwLPos);
      expect(shader.uniforms.dwLCount).toBe(LIGHT_UNIFORMS.dwLCount);
      expect(shader.fragmentShader).toContain('if ( dwLI >= dwLCount ) break;');
      expect(shader.fragmentShader).not.toContain('decay'); // no tag check against three.js's pool
      expect(shader.fragmentShader).not.toContain('pointLights[');
      setRetailShaderExtension(null);
    }
  });

  it('the static-light skip sits under the cell guard, and only the cell kinds define it', () => {
    const glsl = createLightsStep(() => 0).fragmentLight!;
    const gate = glsl.indexOf(`#if ${GLSL_IN_CELL}`);
    const skip = glsl.indexOf('if ( dwLp.w < 0.5 ) continue;');
    const end = glsl.indexOf('#endif', gate);
    expect(gate).toBeGreaterThanOrEqual(0);
    expect(skip).toBeGreaterThan(gate);
    expect(end).toBeGreaterThan(skip);
    expect(glsl.split('#if').length - 1).toBe(1); // nothing else is gated
    const defines = (kind: RetailLightingKind) => {
      const fs = compileWithLights(kind).shader.fragmentShader;
      setRetailShaderExtension(null);
      const at = fs.indexOf(`#if ${GLSL_IN_CELL}`);
      expect(at).toBeGreaterThan(0);
      const head = fs.slice(0, at);
      return { env: head.includes('#define AC_ENVCELL'), obj: head.includes('#define AC_CELLOBJECT') };
    };
    expect(defines('envcell')).toEqual({ env: true, obj: false });
    expect(defines('cellobject')).toEqual({ env: false, obj: true });
    expect(defines('object')).toEqual({ env: false, obj: false });
    expect(defines('landscape')).toEqual({ env: false, obj: false });
  });

  it('needsRawLight is whatever prepare returns for this frame', () => {
    let n = 0;
    const s = createLightsStep(() => n);
    expect(s.needsRawLight!(ctx())).toBe(false);
    n = 3;
    expect(s.needsRawLight!(ctx())).toBe(true);
  });
});

// ---------------------------------------------------------------- weapons

describe('Phase 3: weapon lights', () => {
  it('finds held items two levels down only (root > part > wielded_*), with a wieldedGuid', () => {
    const { root, held } = holder(5);
    const deep = holder(6, { depth: 3 });
    const noGuid = new THREE.Group(); noGuid.name = 'wielded_2'; root.children[0].add(noGuid);
    const out: THREE.Object3D[] = [];
    wieldedUnder(root, out);
    wieldedUnder(deep.root, out);
    expect(out).toEqual([held]);
  });

  it('scans server-object meshes and the player root, never the scene; colour x 1.8, range 8, w 1, at the item\'s +0.6 m', () => {
    const npc = holder(0x10);
    npc.root.position.set(10, 0, 0);
    const me = holder(0x20);
    me.root.position.set(0, 0, 5);
    const traverse = vi.spyOn(THREE.Object3D.prototype, 'traverse');
    const e = env({
      serverObjects: () => [sobj(1, npc.root), sobj(0x10, null, { wireUiEffects: 0x20 })],
      playerRoot: () => me.root,
      ownItemUiEffects: (g) => (g === 0x20 ? 0x80 : undefined),
    });
    const t = new WeaponLightTracker();
    const out: WorldLight[] = [];
    t.collect(e, 1, out);
    expect(traverse).not.toHaveBeenCalled();
    expect(out).toHaveLength(2);
    const fire = out.find((l) => l.x === 10)!;
    expect([fire.x, fire.y, fire.z]).toEqual([10, 0.6, 0]);
    expect(fire.r).toBeCloseTo(1.0 * WEAPON_INTENSITY, 9);
    expect(fire.g).toBeCloseTo(0.55 * WEAPON_INTENSITY, 9);
    expect(fire.range).toBe(WEAPON_RANGE);
    expect(fire.w).toBe(1);
    const frost = out.find((l) => l.z === 5)!;
    expect(frost.b).toBeCloseTo(1.0 * WEAPON_INTENSITY, 9);
    expect(WEAPON_INTENSITY).toBe(1.8);
    expect(WEAPON_RANGE).toBe(8);
  });

  it('the player root counted once when it is also a server object\'s mesh', () => {
    const me = holder(0x20);
    const t = new WeaponLightTracker();
    const out: WorldLight[] = [];
    t.collect(env({ serverObjects: () => [sobj(1, me.root)], playerRoot: () => me.root, ownItemUiEffects: () => 0x20 }), 1, out);
    expect(out).toHaveLength(1);
  });

  it('scans every WEAPON_SCAN_FRAMES frames, but moves the light with the weapon every frame', () => {
    const npc = holder(0x10);
    const objs = vi.fn(() => [sobj(1, npc.root), sobj(0x10, null, { uiEffects: 0x40 })]);
    const t = new WeaponLightTracker();
    const out: WorldLight[] = [];
    t.collect(env({ serverObjects: objs }), 100, out);
    npc.root.position.set(3, 0, 0);
    out.length = 0;
    t.collect(env({ serverObjects: objs }), 101, out);
    expect(objs).toHaveBeenCalledTimes(2); // one scan: holders, then the guid lookup (a weapon was found)
    expect(out[0].x).toBe(3);
    t.collect(env({ serverObjects: objs }), 100 + WEAPON_SCAN_FRAMES - 1, []);
    expect(objs).toHaveBeenCalledTimes(2);
    t.collect(env({ serverObjects: objs }), 100 + WEAPON_SCAN_FRAMES, []);
    expect(objs).toHaveBeenCalledTimes(4);
    t.collect(env({ serverObjects: objs }), 2, []); // the frame counter restarted (pipeline rebuilt)
    expect(objs).toHaveBeenCalledTimes(6);
  });

  it('no light for a weapon put away, a hidden or removed holder, or an item with no element', () => {
    const npc = holder(0x10);
    const plain = holder(0x11);
    const e = env({ serverObjects: () => [sobj(1, npc.root), sobj(2, plain.root), sobj(0x10, null, { uiEffects: 0x20 }), sobj(0x11, null, { uiEffects: 0x1 })] });
    const t = new WeaponLightTracker();
    const out: WorldLight[] = [];
    t.collect(e, 1, out);
    expect(out).toHaveLength(1);
    npc.root.visible = false;
    out.length = 0; t.collect(e, 2, out);
    expect(out).toHaveLength(0);
    npc.root.visible = true;
    npc.held.parent!.remove(npc.held);
    out.length = 0; t.collect(e, 3, out);
    expect(out).toHaveLength(0);
    const again = holder(0x10);
    again.root.removeFromParent();
    t.reset();
    out.length = 0; t.collect(env({ serverObjects: () => [sobj(1, again.root), sobj(0x10, null, { uiEffects: 0x20 })] }), 4, out);
    expect(out).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- the frame

describe('Phase 3: the per-frame light set (LightsFrame)', () => {
  const lamp = light(0, 0, -5, 6);
  const statics = { all: () => [lamp] };

  it('lights off: nothing uploaded, and the weapons are forgotten', () => {
    const f = new LightsFrame(statics);
    expect(f.prepare(ctx({ effects: NO_EFFECTS }))).toBe(0);
    expect(LIGHT_UNIFORMS.dwLCount.value).toBe(0);
  });

  it('lights on: the lamp near the camera is uploaded, in view space after the camera\'s own update', () => {
    const f = new LightsFrame(statics);
    const c = ctx();
    c.camera.position.set(0, 0, 10); // moved since its last matrix update
    expect(f.prepare(c)).toBe(1);
    expect(LIGHT_UNIFORMS.dwLPos.value[0].toArray()).toEqual([0, 0, -15, 0]);
    expect(LIGHT_UNIFORMS.dwLCol.value[0].x).toBeCloseTo(POINT_GAIN_NIGHT, 9);
  });

  it('once per frame: a second call in the same frame returns the same count without rebuilding', () => {
    const all = vi.fn(() => [lamp]);
    const f = new LightsFrame({ all });
    const c = ctx({ frame: 7 });
    expect(f.prepare(c)).toBe(1);
    expect(f.prepare(c)).toBe(1);
    expect(all).toHaveBeenCalledTimes(1);
    f.prepare({ ...c, frame: 8 });
    expect(all).toHaveBeenCalledTimes(2);
  });

  it('sealed interior: no static light, but a weapon still glows', () => {
    const npc = holder(0x10);
    const e = env({ sealedInterior: () => true, serverObjects: () => [sobj(1, npc.root), sobj(0x10, null, { uiEffects: 0x20 })] });
    const f = new LightsFrame(statics);
    expect(f.prepare(ctx({ env: e }))).toBe(1);
    expect(LIGHT_UNIFORMS.dwLPos.value[0].w).toBe(1);
    const f2 = new LightsFrame(statics);
    expect(f2.prepare(ctx({ env: env({ sealedInterior: () => true }) }))).toBe(0);
  });

  it('the daylight gain scales every colour', () => {
    const f = new LightsFrame(statics);
    f.prepare(ctx({ env: env({ sun: () => sun(0.9, 1) }) }));
    expect(LIGHT_UNIFORMS.dwLCol.value[0].x).toBeCloseTo(0.8 * 0.15, 9);
  });

  it('reset clears the uniforms and lets the same frame number prepare again', () => {
    const f = new LightsFrame(statics);
    const c = ctx({ frame: 3 });
    f.prepare(c);
    f.reset();
    expect(LIGHT_UNIFORMS.dwLCount.value).toBe(0);
    expect(f.prepare(c)).toBe(1);
    f.reset();
  });
});

// ---------------------------------------------------------------- install

function fakeController(chosen: GfxPreset): GfxController & { set(p: GfxPreset): void } {
  const subs = new Set<(s: GfxState) => void>();
  let state: GfxState = { chosen, active: chosen, effects: presetEffects(chosen), chosenEffects: presetEffects(chosen) };
  return {
    get: () => state,
    subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn); },
    setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false,
    set(p) { state = { chosen: p, active: p, effects: presetEffects(p), chosenEffects: presetEffects(p) }; for (const fn of subs) fn(state); },
  };
}

function host(): GfxSceneHost {
  const camera = new THREE.PerspectiveCamera();
  return { scene: new THREE.Scene(), camera, frameHook: null, frameShed: null };
}

describe('Phase 3: install', () => {
  afterEach(() => { staticLightIndex.setResolver(null); staticLightIndex.clear(); });

  it('registers the lights step and a lights frame hook after the scaffold; resolves Setups through the env', () => {
    const lamp = setup([{ x: 0, y: 0, z: 2 }]);
    const loadSetupModel = vi.fn((id: number) => (id === 0x020005D8 ? lamp : null));
    const inst = installEnhancedGraphics({
      sceneManager: host(), controller: fakeController('classic'), setShaderExtension: () => {},
      env: env({ loadSetupModel: loadSetupModel as never }),
    });
    expect(inst.shader.ids).toContain('lights');
    expect(inst.pipeline.frameHookIds.indexOf('lights')).toBeGreaterThan(inst.pipeline.frameHookIds.indexOf('scaffold'));
    gfxWorldHooks.staticPlaced(1, 0x020005D8, at(0, 0, 0));
    expect(loadSetupModel).toHaveBeenCalledWith(0x020005D8);
    expect(staticLightIndex.all()).toHaveLength(1);
    inst.uninstall();
  });

  it('medium with a lamp in range: the scaffold takes the raw branch; lights off or Classic: it does not', () => {
    const h = host();
    const ctl = fakeController('classic');
    const inst = installEnhancedGraphics({
      sceneManager: h, controller: ctl, setShaderExtension: () => {},
      env: env({ loadSetupModel: (() => setup([{ x: 0, y: 0, z: 0 }])) as never }),
    });
    gfxWorldHooks.staticPlaced(1, 7, at(0, 0, -3));
    expect(presetEffects('medium').lights).toBe(true);
    ctl.set('medium');
    const before = (fctx: GfxFrameContext) => inst.shader.updateScaffold(fctx);
    before(ctx({ camera: h.camera, effects: presetEffects('medium'), frame: 1 }));
    expect(inst.shader.scaffold.dwRawLight.value).toBe(1);
    expect(LIGHT_UNIFORMS.dwLCount.value).toBe(1);
    ctl.set('classic'); // straight from a lit frame: the NO_EFFECTS reset clears the set
    expect(LIGHT_UNIFORMS.dwLCount.value).toBe(0);
    ctl.set('medium');
    before(ctx({ camera: h.camera, effects: { ...presetEffects('medium'), lights: false, hemi: false, grade: false }, frame: 2 }));
    expect(inst.shader.scaffold.dwRawLight.value).toBe(0);
    expect(LIGHT_UNIFORMS.dwLCount.value).toBe(0);
    ctl.set('classic');
    expect(LIGHT_UNIFORMS.dwLCount.value).toBe(0);
    expect(inst.shader.scaffold.dwRawLight.value).toBe(0);
    inst.uninstall();
  });
});

// ---------------------------------------------------------------- ServerObjectManager

describe('Phase 3: CreateObject UiEffects reach the server object (wireUiEffects)', () => {
  function create(uiEffects: number): ServerObject {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const som = new ServerObjectManager({} as any, {} as any, { add: () => {}, remove: () => {} } as any);
    const data = {
      guid: 0x80000001 + uiEffects, name: 'Flaming Sword', weenieClassId: 1, itemType: 1,
      position: null, setupId: 0x02000001, motionTableId: 0, iconId: 0,
      physicsState: 0, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
      basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
      containerId: 0, wielderId: 0, currentWieldedLocation: 0, parentLocation: 0,
      validLocations: 0, stackSize: 0, maxStackSize: 0, value: 0, burden: 0,
      uiEffects, usable: 0, useRadius: 0.6,
      velocityX: 0, velocityY: 0, velocityZ: 0, soundTableId: 0,
    } as unknown as CreateObjectData;
    return som.createObject(data)!;
  }
  it('keeps the CreateObject UiEffects apart from the update mirror; 0 is stored as absent', () => {
    const o = create(0x20);
    expect(o.wireUiEffects).toBe(0x20);
    expect(o.uiEffects).toBeUndefined();
    expect(create(0).wireUiEffects).toBeUndefined();
  });
});

// ---------------------------------------------------------------- review F2: the static-only switch and the streamer deps

describe('Phase 3: the weapon-light debug switch (gfx-ab fx:lights-static)', () => {
  afterEach(() => setWeaponLightsEnabled(true));

  it('off: only the outdoor statics are uploaded; on again: the weapon is back', () => {
    const npc = holder(0x10);
    npc.root.position.set(0, 0, -2);
    const e = env({ serverObjects: () => [sobj(1, npc.root), sobj(0x10, null, { uiEffects: 0x20 })] });
    const f = new LightsFrame({ all: () => [light(0, 0, -5, 6)] });
    expect(f.prepare(ctx({ env: e, frame: 1 }))).toBe(2);
    setWeaponLightsEnabled(false);
    expect(f.prepare(ctx({ env: e, frame: 2 }))).toBe(1);
    expect(LIGHT_UNIFORMS.dwLPos.value[0].w).toBe(0);
    expect(f.weapons.count).toBe(0);
    setWeaponLightsEnabled(true);
    expect(f.prepare(ctx({ env: e, frame: 3 }))).toBe(2);
  });

  it('off in a sealed interior with an armed character: nothing is uploaded (the dungeon interior-leak row)', () => {
    const me = holder(0x20);
    const e = env({ sealedInterior: () => true, playerRoot: () => me.root, ownItemUiEffects: () => 0x20 });
    const f = new LightsFrame({ all: () => [light(0, 0, -1, 6)] });
    setWeaponLightsEnabled(false);
    expect(f.prepare(ctx({ env: e, frame: 1 }))).toBe(0);
  });

  it('__ac.gfxDebug.weaponLights drives the switch; uninstall removes the tool and turns weapon lights back on', () => {
    const bag: Record<string, unknown> = {};
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: fakeController('high'), setShaderExtension: () => {}, debugBag: bag, features: [installLights] });
    const dbg = bag[GFX_DEBUG_TOOLS] as GfxDebugTools;
    dbg.weaponLights(false);
    expect(weaponLightsEnabled()).toBe(false);
    dbg.weaponLights(true);
    expect(weaponLightsEnabled()).toBe(true);
    dbg.weaponLights(false);
    inst.uninstall();
    expect(bag[GFX_DEBUG_TOOLS]).toBeUndefined();
    expect(weaponLightsEnabled()).toBe(true);
    staticLightIndex.setResolver(null);
  });
});

describe('Phase 3: gfxStreamerDeps (main.ts spreads it into the streamer deps)', () => {
  it('forwards statics and unloads to the static light index, through the guarded forwarders', () => {
    staticLightIndex.clear();
    staticLightIndex.setResolver(() => setup([{ x: 0, y: 0, z: 2 }]));
    try {
      const deps = gfxStreamerDeps();
      expect(Object.keys(deps).sort()).toEqual(['blockUnloaded', 'staticPlaced']);
      deps.staticPlaced(0x2233, 7, at(4, 0, 4));
      expect(staticLightIndex.all().map((l) => l.x)).toEqual([4]);
      deps.blockUnloaded(0x2233);
      expect(staticLightIndex.all()).toHaveLength(0);
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      staticLightIndex.setResolver(() => { throw new Error('dat'); });
      expect(() => deps.staticPlaced(1, 7, at(0, 0, 0))).not.toThrow();
      void err;
    } finally {
      staticLightIndex.setResolver(null);
      staticLightIndex.clear();
    }
  });
});

// ---------------------------------------------------------------- review F3: allocation-free selection

/** A seeded stream (no global random source in tests): Park-Miller. */
function seeded(seed: number): () => number {
  let x = seed % 2147483647;
  return () => (x = (x * 48271) % 2147483647) / 2147483647;
}

/** The reference ranking: build, sort by edge, centre distance, then position. */
function referencePick(cands: readonly WorldLight[], cam: { x: number; y: number; z: number }, max: number): WorldLight[] {
  return cands
    .filter((l) => l.range > 0)
    .map((l) => { const d = Math.hypot(l.x - cam.x, l.y - cam.y, l.z - cam.z); return { l, d, edge: Math.max(0, d - l.range) }; })
    .filter((k) => k.edge <= MAX_EDGE_DISTANCE)
    .sort((a, b) => a.edge - b.edge || a.d - b.d || a.l.x - b.l.x || a.l.y - b.l.y || a.l.z - b.l.z)
    .slice(0, max)
    .map((k) => k.l);
}

describe('Phase 3: the top-8 picker', () => {
  it('matches the build-and-sort reference over seeded random sets', () => {
    const rnd = seeded(12345);
    for (let trial = 0; trial < 200; trial++) {
      const n = Math.floor(rnd() * 40);
      const cands = Array.from({ length: n }, () => light((rnd() - 0.5) * 300, (rnd() - 0.5) * 20, (rnd() - 0.5) * 300, Math.floor(rnd() * 4) * 3));
      const cam = { x: (rnd() - 0.5) * 50, y: 2, z: (rnd() - 0.5) * 50 };
      expect(selectLights(cands, cam, DW_L_MAX)).toEqual(referencePick(cands, cam, DW_L_MAX));
    }
  });

  it('deterministic: the same set in any order picks the same lights in the same order, exact ties included', () => {
    // Twelve lights exactly 5 m out (3-4-5 triangles): edge and centre distance tie exactly, position decides.
    const pts: Array<[number, number]> = [[5, 0], [-5, 0], [0, 5], [0, -5], [3, 4], [3, -4], [-3, 4], [-3, -4], [4, 3], [4, -3], [-4, 3], [-4, -3]];
    const ring = pts.map(([x, z]) => light(x, 0, z, 2));
    expect(new Set(ring.map((l) => Math.hypot(l.x, l.y, l.z))).size).toBe(1);
    const first = selectLights(ring, { x: 0, y: 0, z: 0 }, DW_L_MAX).slice();
    const rnd = seeded(99);
    for (let k = 0; k < 50; k++) {
      const shuffled = ring.slice();
      for (let i = shuffled.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]; }
      expect(selectLights(shuffled, { x: 0, y: 0, z: 0 }, DW_L_MAX)).toEqual(first);
    }
  });

  it('a reused picker starts empty after reset and never holds more than its capacity', () => {
    const p = new LightPicker(DW_L_MAX);
    p.reset(0, 0, 0);
    for (let i = 0; i < 30; i++) p.offer(light(i, 0, 0, 1));
    expect(p.count).toBe(DW_L_MAX);
    p.reset(0, 0, 0, 3);
    expect(p.count).toBe(0);
    p.offer(light(5, 0, 0)); p.offer(light(1, 0, 0)); p.offer(light(9, 0, 0)); p.offer(light(2, 0, 0));
    expect(p.picked([]).map((l) => l.x)).toEqual([1, 2, 5]);
  });

  it('weapons: the guid lookup is built only when a wielded item is found; a light object is reused frame to frame', () => {
    const bare = new THREE.Group(); new THREE.Scene().add(bare);
    const iter = vi.fn(() => [sobj(1, bare)]);
    const t = new WeaponLightTracker();
    t.collect(env({ serverObjects: iter }), 1, []);
    expect(iter).toHaveBeenCalledTimes(1); // nobody holds anything: one pass, no lookup
    const npc = holder(0x10);
    const iter2 = vi.fn(() => [sobj(1, npc.root), sobj(0x10, null, { uiEffects: 0x20 })]);
    const t2 = new WeaponLightTracker();
    const a: WorldLight[] = [];
    t2.collect(env({ serverObjects: iter2 }), 1, a);
    expect(iter2).toHaveBeenCalledTimes(2); // holders, then the lookup
    const b: WorldLight[] = [];
    t2.collect(env({ serverObjects: iter2 }), 2, b);
    expect(b[0]).toBe(a[0]);
  });
});

// ---------------------------------------------------------------- review F4: no light outside the Enhanced frame

describe('Phase 3: the light uniforms are inert outside the Enhanced frame', () => {
  afterEach(() => { staticLightIndex.setResolver(null); staticLightIndex.clear(); });

  it('live during the world draw, back to nothing after it (a portal-space draw between frames reads no light)', () => {
    const h = host();
    const inst = installEnhancedGraphics({
      sceneManager: h, controller: fakeController('medium'), setShaderExtension: () => {}, features: [installLights],
      env: env({ loadSetupModel: (() => setup([{ x: 0, y: 0, z: 0 }])) as never }),
    });
    gfxWorldHooks.staticPlaced(1, 7, at(0, 0, -3));
    const r = {
      info: { autoReset: true, render: { calls: 0, triangles: 0, points: 0, lines: 0, frame: 0 } },
      autoClear: true, toneMapping: THREE.NoToneMapping, target: null as THREE.WebGLRenderTarget | null,
      getRenderTarget() { return this.target; }, setRenderTarget(t: THREE.WebGLRenderTarget | null) { this.target = t; },
      clear() {}, render() {}, getDrawingBufferSize(v: THREE.Vector2) { return v.set(64, 32); },
    };
    let during = -1;
    h.frameHook!(r as unknown as THREE.WebGLRenderer, () => { during = LIGHT_UNIFORMS.dwLCount.value; });
    expect(during).toBe(1);
    expect(LIGHT_UNIFORMS.dwLCount.value).toBe(0);
    expect(LIGHT_UNIFORMS.dwLCol.value[0].toArray()).toEqual([0, 0, 0, 0]);
    // the next frame prepares again
    during = -1;
    h.frameHook!(r as unknown as THREE.WebGLRenderer, () => { during = LIGHT_UNIFORMS.dwLCount.value; });
    expect(during).toBe(1);
    inst.uninstall();
  });
});
