/**
 * Enhanced water High: the planar mirror (dreamweave/gfx/water/mirror.ts, mirrorMath.ts; plan
 * docs/superpowers/plans/2026-12-02-enhanced-water.md, section 3.4 and the 1M row of section 5).
 *
 * Math: the reflected camera, the oblique near plane on the water plane, dwWaMirrorMat against projecting through the
 * mirror camera, the target size. H: scoring, hysteresis, the minimum, the camera below the plane. The pass, with a
 * stub renderer: every skip renders nothing, renderer state is restored (also on a throw), the render and the compiles
 * run inside retailOnly, water roles are never proxied, a new material stays hidden until its compileAsync resolves,
 * `after` zeroes and binds the dummy, and the every-2nd-frame lever renders on alternate frames only.
 */
import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NO_EFFECTS, type GfxEffects } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { NULL_ENV, type GfxReflectables, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxFrameContext } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import type { WaterBlockSummary } from '../packages/renderer/src/dreamweave/gfx/water/contract.js';
import { WATER_MIRROR_FREE_AFTER_MS, WATER_MIRROR_HYSTERESIS, WATER_MIRROR_SCALE } from '../packages/renderer/src/dreamweave/gfx/water/constants.js';
import {
  createMirrorDummy, WATER_MIRROR_MIN_SCORE, WATER_MIRROR_QUARTER_SCALE, WaterMirror,
  type MirrorUniformSink,
} from '../packages/renderer/src/dreamweave/gfx/water/mirror.js';
import {
  applyObliqueNearPlane, MIRROR_BIAS, mirrorTargetSize, mirrorTextureMatrix, mirrorViewProjection, pickMirrorHeight,
  reflectCamera, scoreWaterHeights,
} from '../packages/renderer/src/dreamweave/gfx/water/mirrorMath.js';
import { recordTerrainMaterial, resetWaterMaterialsForTests } from '../packages/renderer/src/dreamweave/gfx/water/registry.js';

// ------------------------------------------------------------------------------------------------ helpers

function mainCamera(pos: [number, number, number], look: [number, number, number]): THREE.PerspectiveCamera {
  const c = new THREE.PerspectiveCamera(60, 16 / 9, 0.5, 4000);
  c.position.set(...pos);
  c.lookAt(new THREE.Vector3(...look));
  c.updateMatrixWorld(true);
  return c;
}

function mirrorFor(main: THREE.PerspectiveCamera, h: number): THREE.PerspectiveCamera {
  const mc = new THREE.PerspectiveCamera();
  reflectCamera(main.matrixWorld, h, mc);
  mc.projectionMatrix.copy(main.projectionMatrix);
  applyObliqueNearPlane(mc.projectionMatrix, mc.matrixWorldInverse, h);
  return mc;
}

function ndc(cam: THREE.Camera, p: THREE.Vector3): THREE.Vector4 {
  const v = new THREE.Vector4(p.x, p.y, p.z, 1).applyMatrix4(cam.matrixWorldInverse).applyMatrix4(cam.projectionMatrix);
  return new THREE.Vector4(v.x / v.w, v.y / v.w, v.z / v.w, v.w);
}

const summary = (h: number, min: [number, number], max: [number, number], cells: number, id = 1): WaterBlockSummary => ({
  id, heights: [{ height: h, min: { x: min[0], y: h, z: min[1] }, max: { x: max[0], y: h, z: max[1] }, cells }],
});

// ------------------------------------------------------------------------------------------------ math

describe('water mirror math: the reflected camera', () => {
  it('sits at the reflection of the camera about y = H, looking along the reflected direction, as a proper rotation', () => {
    const main = mainCamera([10, 30, 5], [60, 4, -20]);
    const mc = new THREE.PerspectiveCamera();
    reflectCamera(main.matrixWorld, 2, mc);
    expect(mc.position.x).toBeCloseTo(10, 9);
    expect(mc.position.y).toBeCloseTo(2 * 2 - 30, 9);
    expect(mc.position.z).toBeCloseTo(5, 9);
    const fwdMain = new THREE.Vector3(0, 0, -1).transformDirection(main.matrixWorld);
    const fwdMirror = new THREE.Vector3(0, 0, -1).transformDirection(mc.matrixWorld);
    expect(fwdMirror.x).toBeCloseTo(fwdMain.x, 9);
    expect(fwdMirror.y).toBeCloseTo(-fwdMain.y, 9);
    expect(fwdMirror.z).toBeCloseTo(fwdMain.z, 9);
    expect(mc.matrixWorld.determinant()).toBeGreaterThan(0); // no handedness flip, so face culling is unchanged
  });

  it('a point on the water plane in view lands on the oblique near plane; above is kept, below is clipped', () => {
    const H = 3;
    const main = mainCamera([0, 25, 0], [80, 0, 40]);
    const mc = mirrorFor(main, H);
    for (const [x, z] of [[60, 30], [120, 70], [40, 10], [200, 90]] as const) {
      const on = ndc(mc, new THREE.Vector3(x, H, z));
      expect(on.w).toBeGreaterThan(0);
      expect(on.z).toBeCloseTo(-1, 5);
      const above = ndc(mc, new THREE.Vector3(x, H + 5, z));
      expect(above.z).toBeGreaterThan(-1);
      expect(above.z).toBeLessThan(1);
      const below = ndc(mc, new THREE.Vector3(x, H - 5, z));
      expect(below.z).toBeLessThan(-1);
    }
  });

  it('dwWaMirrorMat maps a main view-space position to the UV of projecting it through the mirror camera', () => {
    const H = -1.5;
    const main = mainCamera([20, 14, -30], [90, -1.5, 10]);
    const mc = mirrorFor(main, H);
    const vp = mirrorViewProjection(mc.projectionMatrix, mc.matrixWorldInverse, new THREE.Matrix4());
    const mat = mirrorTextureMatrix(vp, main.matrixWorld, new THREE.Matrix4());
    for (const p of [new THREE.Vector3(70, 8, 5), new THREE.Vector3(40, 2, 30), new THREE.Vector3(120, 20, -10)]) {
      const view = new THREE.Vector4(p.x, p.y, p.z, 1).applyMatrix4(main.matrixWorldInverse);
      const t = view.applyMatrix4(mat);
      const n = ndc(mc, p);
      expect(t.x / t.w).toBeCloseTo(n.x * 0.5 + 0.5, 6);
      expect(t.y / t.w).toBeCloseTo(n.y * 0.5 + 0.5, 6);
    }
    expect(MIRROR_BIAS.elements[12]).toBe(0.5);
  });

  it('the target is the scale of each axis, shrunk with its aspect to fit 1280 x 720', () => {
    expect(mirrorTargetSize(1920, 1080, 0.5, [1280, 720])).toEqual([960, 540]);
    expect(mirrorTargetSize(2560, 1440, 0.5, [1280, 720])).toEqual([1280, 720]);
    expect(mirrorTargetSize(3840, 2160, 0.5, [1280, 720])).toEqual([1280, 720]);
    expect(mirrorTargetSize(3440, 1440, 0.5, [1280, 720])).toEqual([1280, 535]);
    expect(mirrorTargetSize(1920, 1080, 0.25, [1280, 720])).toEqual([480, 270]);
    expect(mirrorTargetSize(1, 1, 0.25, [1280, 720])).toEqual([1, 1]);
  });
});

describe('water mirror math: choosing H', () => {
  const cam = new THREE.Vector3(0, 10, 0);
  const all = (): boolean => true;

  it('scores cells / max(d, 48)^2 per height, merges heights within 1 cm, and drops boxes out of view', () => {
    const scores = scoreWaterHeights([
      summary(0, [100, -10], [120, 10], 12, 1),       // d = 100 (box at y 0, camera 10 up: sqrt(100^2 + 10^2))
      summary(0.004, [10, -5], [20, 5], 4, 2),          // same plane (within 1 cm), d = sqrt(10^2 + 10^2) -> 48
      summary(5, [-300, -10], [-200, 10], 30, 3),       // out of view below
    ], cam, (b) => b.min.x > 0, 48);
    expect(scores).toHaveLength(1);
    expect(scores[0].height).toBe(0);
    expect(scores[0].score).toBeCloseTo(12 / (100 * 100 + 100) + 4 / (48 * 48), 12);
  });

  it('keeps the current H unless another beats it by more than the hysteresis factor', () => {
    const s = (a: number, b: number) => [{ height: 0, score: a }, { height: 7, score: b }].sort((x, y) => y.score - x.score);
    const min = WATER_MIRROR_MIN_SCORE;
    expect(pickMirrorHeight(s(1, 1.4), 0, min, WATER_MIRROR_HYSTERESIS)).toBe(0);
    expect(pickMirrorHeight(s(1, 1.5), 0, min, WATER_MIRROR_HYSTERESIS)).toBe(0);
    expect(pickMirrorHeight(s(1, 1.51), 0, min, WATER_MIRROR_HYSTERESIS)).toBe(7);
    expect(pickMirrorHeight(s(1, 1.4), null, min, WATER_MIRROR_HYSTERESIS)).toBe(7);
    // the current H out of view: the best wins at once
    expect(pickMirrorHeight([{ height: 7, score: 0.01 }], 0, min, WATER_MIRROR_HYSTERESIS)).toBe(7);
  });

  it('renders nothing below the minimum score', () => {
    expect(pickMirrorHeight([], null, WATER_MIRROR_MIN_SCORE, 1.5)).toBeNull();
    expect(pickMirrorHeight([{ height: 0, score: WATER_MIRROR_MIN_SCORE * 0.99 }], 0, WATER_MIRROR_MIN_SCORE, 1.5)).toBeNull();
    expect(pickMirrorHeight([{ height: 0, score: WATER_MIRROR_MIN_SCORE }], null, WATER_MIRROR_MIN_SCORE, 1.5)).toBe(0);
    // one water cell a landblock away is exactly the minimum
    const one = scoreWaterHeights([summary(0, [192, 0], [192, 0], 1)], new THREE.Vector3(0, 0, 0), all, 48);
    expect(one[0].score).toBeCloseTo(WATER_MIRROR_MIN_SCORE, 15);
  });
});

// ------------------------------------------------------------------------------------------------ the pass

interface Deferred { resolve: () => void; reject: () => void; materials: string[] }

interface StubRenderer {
  info: { autoReset: boolean; render: { calls: number; triangles: number } };
  autoClear: boolean;
  target: THREE.WebGLRenderTarget | null;
  clearC: THREE.Color; alpha: number;
  inRetail: boolean;
  renders: Array<{ scene: string; target: THREE.WebGLRenderTarget | null; inRetail: boolean; autoClear: boolean; alpha: number; drawn: string[]; lights: number }>;
  compiles: Deferred[];
  compileInRetail: boolean[];
  clears: number;
  throwOnRender: boolean;
  getRenderTarget(): THREE.WebGLRenderTarget | null;
  setRenderTarget(t: THREE.WebGLRenderTarget | null): void;
  render(scene: THREE.Scene, camera: THREE.Camera): void;
  getClearColor(c: THREE.Color): THREE.Color;
  getClearAlpha(): number;
  setClearColor(c: THREE.Color, a: number): void;
  clear(color?: boolean, depth?: boolean, stencil?: boolean): void;
  compileAsync(scene: THREE.Object3D, camera: THREE.Camera, target?: THREE.Scene | null): Promise<THREE.Object3D>;
  getDrawingBufferSize(v: THREE.Vector2): THREE.Vector2;
}

/** Mimics three's surface: render() resets info (autoReset) and counts one call per visible mesh. */
function stubRenderer(): StubRenderer {
  const r: StubRenderer = {
    info: { autoReset: true, render: { calls: 0, triangles: 0 } },
    autoClear: true, target: null, clearC: new THREE.Color(0.2, 0.3, 0.4), alpha: 0.5, inRetail: false,
    renders: [], compiles: [], compileInRetail: [], clears: 0, throwOnRender: false,
    getRenderTarget() { return r.target; },
    setRenderTarget(t) { r.target = t; },
    render(scene) {
      if (r.throwOnRender) throw new Error('boom');
      const drawn: string[] = [];
      let lights = 0;
      scene.traverseVisible((o) => { if ((o as THREE.Mesh).isMesh) drawn.push(((o as THREE.Mesh).material as THREE.Material).name); if ((o as THREE.Light).isLight) lights++; });
      r.info.render.calls = drawn.length; r.info.render.triangles = drawn.length * 2;
      r.renders.push({ scene: scene.name, target: r.target, inRetail: r.inRetail, autoClear: r.autoClear, alpha: r.alpha, drawn: drawn.sort(), lights });
    },
    getClearColor(c) { return c.copy(r.clearC); },
    getClearAlpha() { return r.alpha; },
    setClearColor(c, a) { r.clearC.copy(c); r.alpha = a; },
    clear() { r.clears++; },
    compileAsync(scene) {
      const materials: string[] = [];
      scene.traverse((o) => { if ((o as THREE.Mesh).isMesh) materials.push(((o as THREE.Mesh).material as THREE.Material).name); });
      r.compileInRetail.push(r.inRetail);
      return new Promise((resolve, reject) => { r.compiles.push({ resolve: () => resolve(scene), reject: () => reject(new Error('x')), materials }); });
    },
    getDrawingBufferSize(v) { return v.set(1920, 1080); },
  };
  return r;
}

const flush = (): Promise<void> => new Promise((res) => setTimeout(res, 0));

function namedMat(name: string): THREE.MeshLambertMaterial {
  const m = new THREE.MeshLambertMaterial();
  m.name = name;
  return m;
}

interface World {
  scene: THREE.Scene;
  reflectables: GfxReflectables;
  sun: THREE.DirectionalLight;
  ambient: THREE.AmbientLight;
  mats: Record<'waterBase' | 'waterOverlay' | 'landBase' | 'landOverlay' | 'building', THREE.Material>;
}

/** Terrain pool meshes of each role plus one pooled building, in a scene, with the materials recorded. */
function world(): World {
  const scene = new THREE.Scene();
  const geo = new THREE.PlaneGeometry(10, 10);
  const mats = {
    waterBase: namedMat('waterBase'), waterOverlay: namedMat('waterOverlay'), landBase: namedMat('landBase'),
    landOverlay: namedMat('landOverlay'), building: namedMat('building'),
  };
  recordTerrainMaterial(mats.waterBase, { terrainType: 0x11, role: 'base', coarse: false });
  recordTerrainMaterial(mats.waterOverlay, { terrainType: 0x10, role: 'blend', coarse: false });
  recordTerrainMaterial(mats.landBase, { terrainType: 0x01, role: 'base', coarse: false });
  recordTerrainMaterial(mats.landOverlay, { terrainType: 0x02, role: 'blend', coarse: false });
  const terrain = (['waterBase', 'waterOverlay', 'landBase', 'landOverlay'] as const).map((k) => {
    const m = new THREE.Mesh(geo, mats[k]);
    m.name = k;
    m.frustumCulled = false;
    scene.add(m);
    return m;
  });
  const bld = new THREE.InstancedMesh(geo, mats.building, 4);
  bld.count = 2;
  bld.name = 'bldginst';
  scene.add(bld);
  const sun = new THREE.DirectionalLight(0xffeedd, 1.2);
  sun.position.set(100, 200, 50);
  scene.add(sun);
  const ambient = new THREE.AmbientLight(0x404040, 0.6);
  scene.add(ambient);
  scene.updateMatrixWorld(true);
  return { scene, sun, ambient, mats, reflectables: { version: 1, terrain, buildings: [bld] } };
}

const HIGH: GfxEffects = { ...NO_EFFECTS, water: true, waterdetail: true, watermirror: true };
const MEDIUM: GfxEffects = { ...NO_EFFECTS, water: true, waterdetail: true };

/** River water at y = 0 ahead of a camera at y = 20 looking along +x. */
const RIVER = [summary(0, [100, -20], [200, 20], 16)];

function setup(o: { summaries?: WaterBlockSummary[]; renderEvery?: number; retail?: 'wrap' | 'drop' } = {}) {
  const w = world();
  const r = stubRenderer();
  const uniforms: MirrorUniformSink = { mirror: { value: createMirrorDummy() }, mirrorMat: { value: new THREE.Matrix4() }, mirrorH: { value: 0 }, mirrorOn: { value: 0 } };
  let clock = 0;
  const mirror = new WaterMirror({
    uniforms, summaries: () => o.summaries ?? RIVER, now: () => clock,
    levers: o.renderEvery ? { renderEvery: o.renderEvery } : undefined,
    retailOnly: <T>(fn: () => T): T => {
      if (o.retail === 'drop') return undefined as T;
      r.inRetail = true;
      try { return fn(); } finally { r.inRetail = false; }
    },
  });
  const camera = mainCamera([0, 20, 0], [150, 0, 0]);
  const envOver: Partial<GfxWorldEnv> = { sun: () => w.sun, ambient: () => w.ambient, reflectables: () => w.reflectables };
  const ctx = (frame: number, over: { effects?: GfxEffects; env?: Partial<GfxWorldEnv>; camera?: THREE.Camera } = {}): GfxFrameContext => ({
    renderer: r as never, scene: w.scene, camera: over.camera ?? camera, effects: over.effects ?? HIGH,
    env: { ...NULL_ENV, ...envOver, ...over.env }, frame,
  });
  return { w, r, uniforms, mirror, camera, ctx, tick: (ms: number) => { clock += ms; } };
}

/** Run frames until every compile has resolved, then return the next frame number. */
async function warm(s: ReturnType<typeof setup>, frame = 1): Promise<number> {
  s.mirror.before(s.ctx(frame)); s.mirror.after();
  for (const c of s.r.compiles) c.resolve();
  await flush();
  return frame + 1;
}

beforeEach(() => resetWaterMaterialsForTests());
afterEach(() => resetWaterMaterialsForTests());

describe('water mirror pass: skips render nothing', () => {
  const cases: Array<[string, (s: ReturnType<typeof setup>, f: number) => GfxFrameContext, string]> = [
    ['shed or inactive (Medium in force)', (s, f) => s.ctx(f, { effects: MEDIUM }), 'off'],
    ['sealed interior', (s, f) => s.ctx(f, { env: { sealedInterior: () => true } }), 'sealed'],
    ['indoor view drawing', (s, f) => s.ctx(f, { env: { indoorView: () => true } }), 'indoor'],
    ['orthographic camera', (s, f) => s.ctx(f, { camera: new THREE.OrthographicCamera() }), 'camera'],
  ];
  for (const [name, make, reason] of cases) {
    it(`${name}: no render, no compile, uniforms off`, async () => {
      const s = setup();
      const f = await warm(s);
      s.mirror.before(s.ctx(f)); s.mirror.after();
      const renders = s.r.renders.length, compiles = s.r.compiles.length;
      expect(renders).toBe(1); // the control: the same setup does render
      s.mirror.before(make(s, f + 1));
      expect(s.r.renders.length).toBe(renders);
      expect(s.r.compiles.length).toBe(compiles);
      expect(s.uniforms.mirrorOn.value).toBe(0);
      expect(s.uniforms.mirror.value).toBe(s.mirror.dummy);
      expect(s.mirror.report().reason).toBe(reason);
    });
  }

  it('no water in view: nothing renders', async () => {
    const s = setup({ summaries: [summary(0, [-300, -20], [-200, 20], 16)] }); // behind the camera
    s.mirror.before(s.ctx(1));
    expect(s.r.renders).toHaveLength(0);
    expect(s.r.compiles).toHaveLength(0);
    expect(s.uniforms.mirrorOn.value).toBe(0);
    expect(s.mirror.report().reason).toBe('nowater');
  });

  it('camera not above H + 0.05: nothing renders', async () => {
    const s = setup({ summaries: [summary(20, [100, -20], [200, 20], 16)] });
    // camera at 20, looking slightly down: the plane at 20 is in view but the camera is on it
    s.mirror.before(s.ctx(1, { camera: mainCamera([0, 20.04, 0], [150, 0, 0]) }));
    expect(s.r.renders).toHaveLength(0);
    expect(s.mirror.report()).toMatchObject({ reason: 'below', H: 20 });
    expect(s.uniforms.mirrorOn.value).toBe(0);
  });
});

describe('water mirror pass: the carrier', () => {
  it('never proxies the water roles 1-2; land bases, land overlays and buildings are proxied', () => {
    const s = setup();
    s.mirror.before(s.ctx(1));
    const names = s.mirror.proxyList.map((p) => p.src.name).sort();
    expect(names).toEqual(['bldginst', 'landBase', 'landOverlay']);
    // and the compiles asked for are exactly those materials
    expect(s.r.compiles.map((c) => c.materials.join()).sort()).toEqual(['building', 'landBase', 'landOverlay']);
  });

  it('a new material stays hidden until its compileAsync resolves', async () => {
    const s = setup();
    s.mirror.before(s.ctx(1)); s.mirror.after();
    expect(s.r.renders).toHaveLength(0); // everything compiling: nothing drawn, image unbound
    expect(s.mirror.report()).toMatchObject({ reason: 'compiling', pendingCompiles: 3 });
    expect(s.uniforms.mirrorOn.value).toBe(0);
    s.r.compiles.find((c) => c.materials[0] === 'landBase')!.resolve();
    await flush();
    s.mirror.before(s.ctx(2));
    expect(s.r.renders).toHaveLength(1);
    expect(s.r.renders[0].drawn).toEqual(['landBase']);
    expect(s.uniforms.mirrorOn.value).toBe(1);
    s.mirror.after();
    for (const c of s.r.compiles) c.resolve();
    await flush();
    s.mirror.before(s.ctx(3));
    expect(s.r.renders[1].drawn).toEqual(['building', 'landBase', 'landOverlay']);
    expect(s.r.compiles).toHaveLength(3); // each pair compiled once
    expect(s.mirror.report().pendingCompiles).toBe(0);
  });

  it('carries two proxy lights copying the sun and the ambient', async () => {
    const s = setup();
    const f = await warm(s);
    s.mirror.before(s.ctx(f));
    expect(s.r.renders[0].lights).toBe(2);
    const sun = s.mirror.carrier.children.find((o) => (o as THREE.DirectionalLight).isDirectionalLight) as THREE.DirectionalLight;
    expect(sun.matrixWorld.equals(s.w.sun.matrixWorld)).toBe(true);
    expect(sun.intensity).toBe(1.2);
    expect(s.mirror.carrier.fog).toBe(s.w.scene.fog);
    expect(s.mirror.carrier.background).toBeNull();
  });
});

describe('water mirror pass: frame state', () => {
  it('renders into the mirror target inside retailOnly and restores target, autoClear, clear colour and alpha', async () => {
    const s = setup();
    const prior = new THREE.WebGLRenderTarget(4, 4);
    s.r.target = prior;
    const f = await warm(s);
    expect(s.r.compileInRetail.every(Boolean)).toBe(true);
    s.mirror.before(s.ctx(f));
    const rec = s.r.renders[0];
    expect(rec.inRetail).toBe(true);
    expect(rec.target).not.toBe(prior);
    expect(rec.target!.width).toBe(960);
    expect(rec.target!.height).toBe(540);
    expect(rec.target!.texture.colorSpace).toBe(THREE.SRGBColorSpace);
    expect((rec.target as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget).toBe(true);
    expect(rec.autoClear).toBe(false);
    expect(rec.alpha).toBe(0);
    expect(s.r.target).toBe(prior);
    expect(s.r.autoClear).toBe(true);
    expect(s.r.alpha).toBe(0.5);
    expect([s.r.clearC.r, s.r.clearC.g, s.r.clearC.b]).toEqual([0.2, 0.3, 0.4]);
    expect(s.mirror.report()).toMatchObject({ rendered: true, reason: 'rendered', H: 0, size: [960, 540], calls: 3, triangles: 6 });
    // Every drawn material is shared with the main scene: gfx-ab attributes the main-scene lookups through this count.
    const drawn = new Set(s.mirror.proxyList.filter((p) => p.proxy.visible).map((p) => p.proxy.material as THREE.Material));
    expect(drawn.size).toBeGreaterThan(0);
    expect(s.mirror.report().sharedMaterials).toBe(drawn.size);
  });

  it('renders only through retailOnly: a retailOnly that never runs its callback draws nothing', async () => {
    const s = setup({ retail: 'drop' });
    s.mirror.before(s.ctx(1));
    expect(s.r.compiles).toHaveLength(0);
    expect(s.r.renders).toHaveLength(0);
  });

  it('binds the image and the matrix after a render; after() zeroes mirrorOn and binds the dummy', async () => {
    const s = setup();
    const f = await warm(s);
    s.mirror.before(s.ctx(f));
    expect(s.uniforms.mirrorOn.value).toBe(1);
    expect(s.uniforms.mirrorH.value).toBe(0);
    expect(s.uniforms.mirror.value).toBe(s.r.renders[0].target!.texture);
    const mc = s.mirror.camera;
    const expected = mirrorTextureMatrix(mirrorViewProjection(mc.projectionMatrix, mc.matrixWorldInverse, new THREE.Matrix4()), s.camera.matrixWorld, new THREE.Matrix4());
    expect(s.uniforms.mirrorMat.value.equals(expected)).toBe(true);
    s.mirror.after();
    expect(s.uniforms.mirrorOn.value).toBe(0);
    expect(s.uniforms.mirror.value).toBe(s.mirror.dummy);
  });

  it('a throw in the render restores the renderer and leaves the uniforms off', async () => {
    const s = setup();
    const f = await warm(s);
    s.r.throwOnRender = true;
    expect(() => s.mirror.before(s.ctx(f))).toThrow('boom');
    expect(s.r.target).toBeNull();
    expect(s.r.autoClear).toBe(true);
    expect(s.r.alpha).toBe(0.5);
    expect(s.uniforms.mirrorOn.value).toBe(0);
    expect(s.uniforms.mirror.value).toBe(s.mirror.dummy);
    expect(s.mirror.report().reason).toBe('error');
  });

  it('before is idempotent per frame', async () => {
    const s = setup();
    const f = await warm(s);
    s.mirror.before(s.ctx(f));
    s.mirror.before(s.ctx(f));
    expect(s.r.renders).toHaveLength(1);
    expect(s.uniforms.mirrorOn.value).toBe(1);
  });

  it('the every-2nd-frame lever renders on alternate frames only, reusing the image between', async () => {
    const s = setup({ renderEvery: 2 });
    let f = await warm(s);
    const rendered: boolean[] = [];
    for (let i = 0; i < 6; i++, f++) {
      const before = s.r.renders.length;
      s.mirror.before(s.ctx(f));
      rendered.push(s.r.renders.length > before);
      expect(s.uniforms.mirrorOn.value).toBe(1); // the reused image stays bound
      s.mirror.after();
    }
    expect(rendered).toEqual([true, false, true, false, true, false]);
    // and without the lever, every frame renders
    const d = setup();
    let g = await warm(d);
    for (let i = 0; i < 4; i++, g++) { d.mirror.before(d.ctx(g)); d.mirror.after(); }
    expect(d.r.renders).toHaveLength(4);
  });

  it('frees the target 5 s after the mirror turns off', async () => {
    const s = setup();
    let f = await warm(s);
    s.mirror.before(s.ctx(f++));
    expect(s.mirror.allocated).toBe(true);
    s.mirror.before(s.ctx(f++, { effects: MEDIUM }));
    s.tick(WATER_MIRROR_FREE_AFTER_MS - 1);
    s.mirror.before(s.ctx(f++, { effects: MEDIUM }));
    expect(s.mirror.allocated).toBe(true);
    s.tick(1);
    s.mirror.before(s.ctx(f++, { effects: MEDIUM }));
    expect(s.mirror.allocated).toBe(false);
  });
});
