/**
 * The Veil night sky, steps 4 and 5: the GPU objects, the `sky` feature's lifecycle and frame hook, and its gfx-ab rows.
 * Every assertion calls the shipped functions (no source text is read).
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { installEnhancedGraphics, GFX_FEATURES, GFX_DEBUG_TOOLS, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxFrameContext, GfxFrameHook } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../packages/renderer/src/dreamweave/gfx/runtime.js';
import { BLOOM_THRESHOLD } from '../packages/renderer/src/dreamweave/gfx/post/bloom.js';
import {
  BASE_SKY_HORIZON, BASE_SKY_ZENITH, FLUX_CUTOFF, PAL, POINT_SIZE_FALLBACK_MAX, REPLACED_GFX_IDS, SPLAT_CORE_MUL, SPLAT_DISCARD_BELOW, SPLAT_GAIN,
  SPLAT_CORE_RADIUS_MUL, SPLAT_HALO_MUL, SPLAT_HALO_WEIGHT, SPLAT_MIN_SIGMA_DEV, SPLAT_RADIUS_MUL, TONE_GAIN, TONE_GAMMA, VEIL_STAR_PEAK,
} from '../packages/renderer/src/dreamweave/gfx/sky/constants.js';
import {
  createSkyInstaller, installSky, readMaxPointSize, SKY_DEBUG_INFO, SKY_DEBUG_SWITCH, SKY_HOOK_ID, type SkyFeature, type SkyInstallerDeps,
} from '../packages/renderer/src/dreamweave/gfx/sky/index.js';
import {
  createVeilCube, createVeilObjects, glslFloat, prepareStars, splatParams, splatSigma, starFlux, VEIL_ROOT_NAME, veilMatrixElements, veilStarAdd, veilTone, type VeilStars,
} from '../packages/renderer/src/dreamweave/gfx/sky/veil.js';
import { buildCatalog } from '../packages/renderer/src/dreamweave/gfx/sky/catalog.js';
import { bakeFaces } from '../packages/renderer/src/dreamweave/gfx/sky/clouds.js';
import { bakeVeil } from '../packages/renderer/src/dreamweave/gfx/sky/veilBake.js';
import { refToThree, rotateRef } from '../packages/renderer/src/dreamweave/gfx/sky/rotation.js';
import { dirAzAlt } from '../packages/renderer/src/dreamweave/gfx/sky/skyMath.js';
import { HOLTBURG_MIDNIGHT_SKY, SKY_SCENE_MIN_PCT, SKY_STARS_MIN_PCT, SKY_TABLE } from '../tools/lib/gfx-ab-expect/sky.ts';
import { BASE_TABLE } from '../tools/lib/gfx-ab-expect/base.ts';
import { EXPECT_TABLES } from '../tools/lib/gfx-ab-expect/index.ts';

// ---------------------------------------------------------------- fixtures

function fakeController(chosen: GfxPreset = 'classic'): GfxController {
  const fx = (p: GfxPreset) => (p === 'classic' ? NO_EFFECTS : presetEffects(p));
  let state: GfxState = { chosen, active: chosen, effects: fx(chosen), chosenEffects: fx(chosen) };
  const subs = new Set<(s: GfxState) => void>();
  const set = (s: GfxState) => { state = s; for (const f of [...subs]) f(state); };
  return {
    get: () => state,
    subscribe: (f) => { subs.add(f); return () => { subs.delete(f); }; },
    setPreset: (p) => set({ chosen: p, active: p, effects: fx(p), chosenEffects: fx(p) }),
    setEffects: (patch) => set({ ...state, effects: { ...state.effects, ...patch }, chosenEffects: { ...state.chosenEffects, ...patch } }),
    shed: () => false,
    restore: () => false,
  };
}

/** A sky-object group with one tagged star dome (pivot -> mesh, one material) plus an unrelated sibling. */
function skyGroup(opts: { visible?: boolean; opacity?: number; fog?: boolean; renderOrder?: number; gfxId?: number } = {}) {
  const group = new THREE.Group();
  const base = new THREE.Group();
  base.userData.skyStaticOverlay = false; base.userData.skyGfxId = 0x010015EE;
  group.add(base);
  const pivot = new THREE.Group();
  pivot.userData.skyStaticOverlay = true;
  pivot.userData.skyGfxId = opts.gfxId ?? REPLACED_GFX_IDS[0];
  pivot.renderOrder = opts.renderOrder ?? -49;
  pivot.visible = opts.visible ?? true;
  const mat = new THREE.MeshBasicMaterial({ transparent: false, opacity: opts.opacity ?? 0.8, fog: opts.fog ?? false });
  pivot.add(new THREE.Mesh(new THREE.BoxGeometry(), mat));
  group.add(pivot);
  return { group, pivot, mat };
}

const TINY = 2;
const tinyFaces = (): Uint8Array[] => Array.from({ length: 6 }, () => new Uint8Array(TINY * TINY * 4).fill(40));
const tinyStars = (): VeilStars => ({
  count: 2,
  dir: new Float32Array([0, 1, 0, 0, 0, 1]),
  color: new Float32Array([1, 1, 1, 0.5, 0.5, 0.5]),
  sigma: new Float32Array([0.6, 0.9]),
  halo: new Float32Array([0, 1]),
});

interface Rig {
  host: GfxSceneHost & { scene: THREE.Scene };
  ctrl: GfxController;
  inst: ReturnType<typeof installEnhancedGraphics>;
  hook: () => GfxFrameHook;
  feature: () => SkyFeature;
  env: GfxWorldEnv & { sealed: boolean; tod: number };
  sky: ReturnType<typeof skyGroup>;
  debug: GfxDebugTools;
  bakeCalls: number;
  ctx(over?: Partial<GfxFrameContext>): GfxFrameContext;
  renderer: { getPixelRatio(): number; compileAsync(o: THREE.Object3D, c: THREE.Camera): Promise<unknown>; compiled: THREE.Object3D[] };
}

function rig(opts: { preset?: GfxPreset; bake?: SkyInstallerDeps['bake']; dome?: Parameters<typeof skyGroup>[0] } = {}): Rig {
  const host = { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null } as Rig['host'];
  const ctrl = fakeController(opts.preset ?? 'classic');
  const sky = skyGroup(opts.dome);
  const env = {
    ...NULL_ENV, sealed: false, tod: 0,
    skyObjects: () => sky.group,
    sealedInterior: () => env.sealed,
    timeOfDay: () => env.tod,
  } as Rig['env'];
  let hook: GfxFrameHook | null = null;
  let feature: SkyFeature | null = null;
  const r: Rig = {} as Rig;
  r.bakeCalls = 0;
  const installer = createSkyInstaller({
    bake: opts.bake ?? (async () => { r.bakeCalls++; return { faces: tinyFaces(), stars: tinyStars() }; }),
    size: TINY,
  }, (f) => { feature = f; });
  const capture: GfxFeatureInstaller = (rt) => installer({
    ...rt,
    onEffects: rt.onEffects, debugSwitch: rt.debugSwitch, debugInfo: rt.debugInfo, env: rt.env, shader: rt.shader,
    pipeline: {
      addPass: (p) => rt.pipeline.addPass(p),
      addCompositeStage: (s) => rt.pipeline.addCompositeStage(s),
      addFrameHook: (h) => { hook = h; return rt.pipeline.addFrameHook(h); },
    },
  });
  const bag: Record<string, unknown> = {};
  const inst = installEnhancedGraphics({ sceneManager: host, controller: ctrl, setShaderExtension: () => {}, env, features: [capture], debugBag: bag });
  const compiled: THREE.Object3D[] = [];
  const renderer = {
    getPixelRatio: () => 2,
    compileAsync: async (o: THREE.Object3D) => { if (!o.visible) throw new Error('compiled an invisible root'); compiled.push(o); },
    compiled,
  };
  Object.assign(r, {
    host, ctrl, inst, env, sky, renderer,
    debug: bag[GFX_DEBUG_TOOLS] as GfxDebugTools,
    hook: () => hook!, feature: () => feature!,
    ctx: (over: Partial<GfxFrameContext> = {}) => ({
      renderer: renderer as unknown as THREE.WebGLRenderer, scene: host.scene, camera: host.camera,
      effects: ctrl.get().effects, env, frame: 1, ...over,
    }),
  });
  return r;
}

/** Run one Enhanced frame's sky hook around a draw that records what it saw. */
function frame(r: Rig, over?: Partial<GfxFrameContext>) {
  const ctx = r.ctx(over);
  const seen = { pivot: true, root: false };
  r.hook().before!(ctx);
  try {
    const root = r.host.scene.getObjectByName(VEIL_ROOT_NAME);
    seen.pivot = r.sky.pivot.visible;
    seen.root = root?.visible ?? false;
  } finally { r.hook().after!(ctx); }
  return seen;
}

async function ready(r: Rig): Promise<void> {
  frame(r); // starts the build
  await r.feature().building;
  expect(r.feature().state).toBe('ready');
}

const veilRoots = (s: THREE.Object3D) => { let n = 0; s.traverse((o) => { if (o.name === VEIL_ROOT_NAME) n++; }); return n; };

// ---------------------------------------------------------------- constants, presets, features

describe('Veil: constants and wiring', () => {
  it('sky plus a star core never passes VEIL_STAR_PEAK, which is under the bloom threshold, whatever sky the star sits on', () => {
    expect(VEIL_STAR_PEAK).toBeLessThan(BLOOM_THRESHOLD);
    // the brightest star of the catalog (The Anchor, m 0.6) at its centre, in the whitest colour the ramp has
    const white = PAL[2].map((v) => v / 255);
    const s = white.map((c) => c * starFlux(0.6) * SPLAT_CORE_MUL * SPLAT_GAIN * (1 + SPLAT_HALO_WEIGHT));
    const luma = (c: readonly number[]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    // linear sky under it: none, the base gradient's horizon and zenith, the brightest cloud glow (0.259) over the horizon
    for (const g of [[0, 0, 0], [...BASE_SKY_HORIZON], [...BASE_SKY_ZENITH], BASE_SKY_HORIZON.map((v) => v + 0.259)]) {
      const add = veilStarAdd(g, s)!;
      const pixel = g.map((v, k) => veilTone(v) + add[k]); // the sphere wrote T(g); the star adds over it
      for (const c of pixel) expect(c).toBeLessThanOrEqual(VEIL_STAR_PEAK + 1e-12);
      expect(luma(pixel)).toBeLessThanOrEqual(VEIL_STAR_PEAK + 1e-12);
      expect(Math.max(...pixel)).toBeGreaterThan(VEIL_STAR_PEAK - 1e-6); // the core does reach the cap (not a vacuous pass)
    }
  });

  it('sky is an effect flag, off in Classic, on from Low', () => {
    expect(NO_EFFECTS.sky).toBe(false);
    expect(presetEffects('classic').sky).toBe(false);
    for (const p of ['low', 'medium', 'high'] as const) expect(presetEffects(p).sky).toBe(true);
  });

  it('the sky installer is the default feature before the cut-out edges (then water) and registers one hook, the veil switch and the sky report', () => {
    expect(GFX_FEATURES.at(-3)).toBe(installSky);
    const r = rig({ preset: 'low' });
    try {
      expect(r.inst.pipeline.frameHookIds).toEqual(['scaffold', SKY_HOOK_ID]);
      expect(SKY_DEBUG_SWITCH).toBe('veil');
      expect(SKY_DEBUG_INFO).toBe('sky');
      expect(Object.keys(r.debug.info())).toContain('sky');
      expect(r.debug.set('veil', false)).toBe(true);
      expect(r.debug.set('veil', true)).toBe(true);
    } finally { r.inst.uninstall(); }
  });
});

// ---------------------------------------------------------------- lifecycle

describe('Veil: lifecycle', () => {
  it('Classic attaches no hook and adds nothing; Low builds and adds the root; back to Classic removes and disposes everything', async () => {
    const r = rig({ preset: 'classic' });
    try {
      expect(r.host.frameHook).toBeNull(); // Classic: no Enhanced frame, so the sky hook never runs
      expect(r.host.scene.children).toHaveLength(0);
      expect(r.bakeCalls).toBe(0);

      r.ctrl.setPreset('low');
      expect(r.host.frameHook).not.toBeNull();
      expect(r.feature().state).toBe('idle'); // nothing is built until a frame wants it
      await ready(r);
      expect(r.bakeCalls).toBe(1);
      expect(r.renderer.compiled).toHaveLength(1);
      const objs = r.feature().objects!;
      expect(objs.root.visible).toBe(false); // compileAsync saw it visible, then it went back
      const seen = frame(r);
      expect(seen).toEqual({ pivot: false, root: true });
      expect(veilRoots(r.host.scene)).toBe(1);
      expect((r.debug.info().sky as { pending: boolean }).pending).toBe(false);
      expect(objs.root.parent).toBe(r.host.scene);
      expect(objs.root.visible).toBe(false); // after() hid it again
      expect(r.sky.pivot.visible).toBe(true);

      const disposed: string[] = [];
      for (const o of [objs.sphere.material, objs.sphere.geometry, objs.points.material, objs.points.geometry, objs.cube]) {
        (o as THREE.EventDispatcher<{ dispose: object }>).addEventListener('dispose', () => disposed.push(o.constructor.name));
      }
      r.ctrl.setPreset('classic');
      expect(r.host.frameHook).toBeNull();
      expect(veilRoots(r.host.scene)).toBe(0);
      expect(r.host.scene.children).toHaveLength(0);
      expect(disposed.sort()).toEqual(['BufferGeometry', 'CubeTexture', 'ShaderMaterial', 'ShaderMaterial', 'SphereGeometry'].sort());
      expect(r.feature().objects).toBeNull();
      expect(r.feature().state).toBe('idle');
    } finally { r.inst.uninstall(); }
  });

  it('an override turning sky off while Enhanced stays attached tears down the same way; on again rebuilds at once from the kept bake', async () => {
    const r = rig({ preset: 'medium' });
    try {
      await ready(r);
      frame(r);
      r.ctrl.setEffects({ sky: false });
      expect(r.host.frameHook).not.toBeNull();
      expect(veilRoots(r.host.scene)).toBe(0);
      expect(frame(r)).toEqual({ pivot: true, root: false });
      expect(r.feature().lastReason).toBe('off');
      r.ctrl.setEffects({ sky: true });
      // the bake is kept: the rebuild is immediate, and the Veil draws in that very frame (gfx-ab captures in one task)
      expect(frame(r)).toEqual({ pivot: false, root: true });
      expect(r.feature().state).toBe('ready');
      expect(r.bakeCalls).toBe(1);
      r.ctrl.setPreset('classic');
      expect(veilRoots(r.host.scene)).toBe(0);
      r.ctrl.setPreset('low');
      expect(frame(r)).toEqual({ pivot: false, root: true });
      expect(r.bakeCalls).toBe(1);
    } finally { r.inst.uninstall(); }
  });

  it('sky toggled off and on while the bake is still running reuses that bake (one worker)', async () => {
    let release: (f: { faces: Uint8Array[]; stars: VeilStars }) => void = () => {};
    let calls = 0;
    const r = rig({ preset: 'low', bake: () => { calls++; return new Promise((res) => { release = res; }); } });
    try {
      frame(r);
      r.ctrl.setEffects({ sky: false });
      r.ctrl.setEffects({ sky: true });
      frame(r);
      r.ctrl.setPreset('classic');
      r.ctrl.setPreset('low');
      frame(r);
      expect(calls).toBe(1);
      const pending = r.feature().building;
      release({ faces: tinyFaces(), stars: tinyStars() });
      await pending;
      expect(r.feature().state).toBe('ready');
      expect(frame(r)).toEqual({ pivot: false, root: true });
      expect(calls).toBe(1);
    } finally { r.inst.uninstall(); }
  });

  it('a build still baking when the player goes back to Classic is discarded when it lands', async () => {
    let release: (f: { faces: Uint8Array[]; stars: VeilStars }) => void = () => {};
    const r = rig({ preset: 'low', bake: () => new Promise((res) => { release = res; }) });
    try {
      frame(r);
      expect(r.feature().state).toBe('baking');
      expect((r.debug.info().sky as { pending: boolean }).pending).toBe(true); // gfx-ab waits on this
      const pending = r.feature().building;
      r.ctrl.setPreset('classic');
      release({ faces: tinyFaces(), stars: tinyStars() });
      await pending;
      expect(r.feature().objects).toBeNull();
      expect(r.feature().state).toBe('idle');
      expect(veilRoots(r.host.scene)).toBe(0);
      // the landed bake is still kept for the next build
      r.ctrl.setPreset('low');
      expect(frame(r)).toEqual({ pivot: false, root: true });
    } finally { r.inst.uninstall(); }
  });

  const throwingFallback = () => { throw new Error('main-thread bake failed'); };
  const silentWorker = () => ({ onmessage: null, onerror: null, onmessageerror: null, postMessage() {}, terminate() {} }) as unknown as Worker;
  const erroringWorker = (): Worker => {
    const w = { onmessage: null, onerror: null as null | (() => void), onmessageerror: null,
      postMessage() { queueMicrotask(() => w.onerror?.()); }, terminate() {} };
    return w as unknown as Worker;
  };
  for (const [name, makeWorker] of [['a worker that never replies', silentWorker], ['a worker error', erroringWorker]] as const) {
    it(`${name} with a throwing main-thread fallback ends failed, never hangs, and a later build bakes again`, async () => {
      let calls = 0;
      const err = console.error;
      console.error = () => {};
      const r = rig({ preset: 'low', bake: (size) => { calls++; return calls === 1 ? bakeVeil(size, { makeWorker, local: throwingFallback, timeoutMs: 5 }) : Promise.resolve({ faces: tinyFaces(), stars: tinyStars() }); } });
      try {
        frame(r);
        await r.feature().building;
        expect(r.feature().state).toBe('failed');
        expect((r.debug.info().sky as { error: string }).error).toBe('main-thread bake failed');
        r.ctrl.setEffects({ sky: false });
        r.ctrl.setEffects({ sky: true });
        frame(r);
        expect(calls).toBe(2); // the failed bake was not kept: a new one started
        await r.feature().building;
        expect(r.feature().state).toBe('ready');
        expect(frame(r)).toEqual({ pivot: false, root: true });
      } finally { console.error = err; r.inst.uninstall(); }
    });
  }

  it('failed, then sky off and on: the second bake succeeds and the Veil draws', async () => {
    let calls = 0;
    const err = console.error;
    console.error = () => {};
    const r = rig({ preset: 'low', bake: async () => { calls++; if (calls === 1) throw new Error('first bake failed'); return { faces: tinyFaces(), stars: tinyStars() }; } });
    try {
      frame(r);
      await r.feature().building;
      expect(r.feature().state).toBe('failed');
      expect(frame(r)).toEqual({ pivot: true, root: false });
      r.ctrl.setEffects({ sky: false });
      r.ctrl.setEffects({ sky: true });
      frame(r);
      await r.feature().building;
      expect([calls, r.feature().state]).toEqual([2, 'ready']);
      expect(frame(r)).toEqual({ pivot: false, root: true });
    } finally { console.error = err; r.inst.uninstall(); }
  });

  it('a failed bake leaves the retail dome drawing and reports failed', async () => {
    const r = rig({ preset: 'low', bake: async () => { throw new Error('no worker'); } });
    const err = console.error;
    console.error = () => {};
    try {
      frame(r);
      await r.feature().building;
      expect(r.feature().state).toBe('failed');
      expect(frame(r)).toEqual({ pivot: true, root: false });
      expect((r.debug.info().sky as { error: string }).error).toBe('no worker');
    } finally { console.error = err; r.inst.uninstall(); }
  });
});

// ---------------------------------------------------------------- before / after

describe('Veil: the frame hook leaves the dome exactly as found', () => {
  it('stands in for a visible dome with its opacity and draw order, and restores it after', async () => {
    const r = rig({ preset: 'low', dome: { opacity: 0.6, renderOrder: -47 } });
    try {
      await ready(r);
      expect(frame(r)).toEqual({ pivot: false, root: true });
      const o = r.feature().objects!;
      expect((o.root as THREE.Object3D & { isGroup?: boolean }).isGroup).toBeUndefined(); // a Group would set the group order (see veil.ts)
      expect(o.root.renderOrder).toBe(0); // the Veil's order lives on its meshes, never on the root (live regression 2026-12-01)
      expect(o.sphere.renderOrder).toBe(-47);
      expect(o.points.renderOrder).toBe(-46.5);
      expect(o.sphere.material.uniforms.uVeilOpacity.value).toBe(0.6);
      expect(o.points.material.uniforms.uVeilPixelRatio.value).toBe(2);
      expect(r.sky.pivot.visible).toBe(true);
      expect(r.feature().lastReason).toBe('drawn');
    } finally { r.inst.uninstall(); }
  });

  const bails: Array<[string, (r: Rig) => void, boolean, string]> = [
    ['the dome is hidden (day)', (r) => { r.sky.pivot.visible = false; }, false, 'dome-hidden'],
    ['the dome is fogged (server fog override)', (r) => { r.sky.mat.fog = true; }, true, 'fogged'],
    ['a sealed interior', (r) => { r.env.sealed = true; }, true, 'sealed'],
    ['the sky group is hidden', (r) => { r.sky.group.visible = false; }, true, 'sky-hidden'],
    ['the dome is untagged', (r) => { r.sky.pivot.userData.skyStaticOverlay = undefined; }, true, 'no-dome'],
    ['another gfx id', (r) => { r.sky.pivot.userData.skyGfxId = 0x01001234; }, true, 'no-dome'],
    ['the veil debug switch is off', (r) => { r.debug.set('veil', false); }, true, 'switch'],
  ];
  for (const [name, set, visible, reason] of bails) {
    it(`stands down and touches nothing when ${name}`, async () => {
      const r = rig({ preset: 'low' });
      try {
        await ready(r);
        set(r);
        expect(frame(r)).toEqual({ pivot: visible, root: false });
        expect(r.sky.pivot.visible).toBe(visible);
        expect(r.feature().lastReason).toBe(reason);
      } finally { r.inst.uninstall(); }
    });
  }

  it('draws nothing (retail draws) until the build is ready, and with no sky group', async () => {
    const r = rig({ preset: 'low' });
    try {
      expect(frame(r)).toEqual({ pivot: true, root: false });
      expect(r.feature().lastReason).toBe('building');
      await r.feature().building;
      const keep = r.env.skyObjects;
      r.env.skyObjects = () => null;
      expect(frame(r)).toEqual({ pivot: true, root: false });
      expect(r.feature().lastReason).toBe('no-sky');
      r.env.skyObjects = keep;
    } finally { r.inst.uninstall(); }
  });

  it('a day-group rebuild between frames: the new dome pivot is the one hidden and restored, the old one is never touched', async () => {
    const r = rig({ preset: 'low' });
    try {
      await ready(r);
      frame(r);
      const old = r.sky.pivot;
      r.sky.group.remove(old);
      old.visible = true;
      const fresh = skyGroup().pivot; // a new pivot for the same dome, as SkyboxRenderer builds on a day-group change
      fresh.removeFromParent();
      r.sky.group.add(fresh);
      const ctx = r.ctx();
      r.hook().before!(ctx);
      expect([fresh.visible, old.visible, r.feature().objects!.root.visible]).toEqual([false, true, true]);
      r.hook().after!(ctx);
      expect([fresh.visible, old.visible, r.feature().objects!.root.visible]).toEqual([true, true, false]);
    } finally { r.inst.uninstall(); }
  });

  it('a before that throws partway still leaves the pivot as found and the Veil hidden', async () => {
    const r = rig({ preset: 'low' });
    try {
      await ready(r);
      const ctx = r.ctx({ renderer: { getPixelRatio: () => { throw new Error('lost context'); } } as unknown as THREE.WebGLRenderer });
      expect(() => r.hook().before!(ctx)).toThrow('lost context');
      r.hook().after!(ctx);
      expect(r.sky.pivot.visible).toBe(true);
      expect(r.feature().objects!.root.visible).toBe(false);
      // and when the dome started hidden by some other rule, after() does not reveal it
      r.sky.pivot.visible = false;
      frame(r);
      expect(r.sky.pivot.visible).toBe(false);
    } finally { r.inst.uninstall(); }
  });
});

// ---------------------------------------------------------------- objects and maths

describe('Veil: objects', () => {
  it('both materials write display-encoded colour: no colorspace or tonemapping chunk, not tone mapped, no fog, no depth', () => {
    const o = createVeilObjects(tinyStars(), tinyFaces(), TINY);
    try {
      for (const m of [o.sphere.material, o.points.material]) {
        expect(m.fragmentShader).not.toMatch(/colorspace_fragment|tonemapping_fragment|linearToOutputTexel/);
        expect([m.toneMapped, m.fog, m.lights, m.depthTest, m.depthWrite, m.transparent]).toEqual([false, false, false, false, false, false]);
        expect(m.blending).toBe(THREE.CustomBlending);
      }
      expect([o.sphere.material.blendSrc, o.sphere.material.blendDst]).toEqual([THREE.SrcAlphaFactor, THREE.OneMinusSrcAlphaFactor]);
      expect([o.points.material.blendSrc, o.points.material.blendDst]).toEqual([THREE.OneFactor, THREE.OneFactor]);
      expect([o.sphere.frustumCulled, o.points.frustumCulled, o.root.visible]).toEqual([false, false, false]);
      expect(o.root.name).toBe(VEIL_ROOT_NAME);
    } finally { o.dispose(); }
  });

  it('the SHIPPED shaders carry the lines the JS mirrors model (built from the same constants)', () => {
    const o = createVeilObjects(tinyStars(), tinyFaces(), TINY);
    try {
      const f = glslFloat;
      const frag = o.points.material.fragmentShader, vert = o.points.material.vertexShader;
      expect(frag).toContain(`vec3 d = max(min(dwVeilTone(vG + vColor * v), vec3(${f(VEIL_STAR_PEAK)})) - vBase, vec3(0.0));`);
      expect(frag).toContain(`if (max(d.r, max(d.g, d.b)) < ${f(SPLAT_DISCARD_BELOW)}) discard;`);
      expect(frag).toContain(`float v = exp(-r2 / vSig2) + vHaloOn * ${f(SPLAT_HALO_WEIGHT)} * exp(-r2 / vHalo2);`);
      expect(vert).toContain(`float sig = max(${f(SPLAT_MIN_SIGMA_DEV)}, ref);`);
      expect(vert).toContain('float amp = (ref / sig) * (ref / sig);');
      expect(vert).toContain(`float halo = ${f(SPLAT_HALO_MUL)} * sig;`);
      expect(vert).toContain(`float radius = aHalo > 0.5 ? ceil(halo * ${f(SPLAT_RADIUS_MUL)}) : ceil(sig * ${f(SPLAT_CORE_RADIUS_MUL)});`);
      expect(vert).toContain('vSize = min(2.0 * radius + 1.0, uVeilMaxPointSize);');
      expect(vert).toContain('vBase = dwVeilTone(vG);');
      expect(frag).toContain(`vec3 dwVeilTone(vec3 v) { return pow(min(vec3(1.0), 1.0 - exp(-v * ${f(TONE_GAIN)})), vec3(1.0 / ${f(TONE_GAMMA)})); }`);
    } finally { o.dispose(); }
  });

  it('the probes: veilProbe recolours the sphere, veilProbeStars the star fragments, both off by default', () => {
    const o = createVeilObjects(tinyStars(), tinyFaces(), TINY);
    try {
      const sky = o.sphere.material.uniforms, st = o.points.material.uniforms;
      expect([sky.uVeilProbe.value, st.uVeilProbeStars.value]).toEqual([0, 0]);
      o.update({ timeOfDay: 0, opacity: 1, renderOrder: -49, pixelRatio: 1, probeStars: true });
      expect([sky.uVeilProbe.value, st.uVeilProbeStars.value]).toEqual([0, 1]);
      o.update({ timeOfDay: 0, opacity: 1, renderOrder: -49, pixelRatio: 1, probe: true });
      expect([sky.uVeilProbe.value, st.uVeilProbeStars.value]).toEqual([1, 0]);
      expect(o.points.material.fragmentShader).toContain('if (uVeilProbeStars > 0.5) { gl_FragColor = vec4(1.0, 0.0, 1.0, 0.0); return; }');
    } finally { o.dispose(); }
  });

  it('the cube is uploaded as raw RGBA8 bytes, unflipped, with no colour space', () => {
    const c = createVeilCube(tinyFaces(), TINY);
    expect([c.flipY, c.colorSpace, c.type, c.format, c.generateMipmaps]).toEqual([false, THREE.NoColorSpace, THREE.UnsignedByteType, THREE.RGBAFormat, false]);
    expect((c.images as THREE.DataTexture[]).map((t) => [t.isDataTexture, t.image.width, t.flipY])).toEqual(Array(6).fill([true, TINY, false]));
    expect(() => createVeilCube(tinyFaces().slice(1), TINY)).toThrow(/6 cube faces/);
  });

  it('veilMatrix is celestialMatrix then refToThree: it maps a REF direction where rotateRef + refToThree put it', () => {
    for (const t of [0, 0.02, 0.25, 0.61]) {
      const m = veilMatrixElements(t);
      for (const [az, alt] of [[0, 48], [140, 28], [160, 45], [270, -10]]) {
        const v = dirAzAlt(az, alt);
        const want = refToThree(rotateRef(v, t));
        const got = [0, 1, 2].map((row) => m[row * 3] * v[0] + m[row * 3 + 1] * v[1] + m[row * 3 + 2] * v[2]);
        for (let k = 0; k < 3; k++) expect(Math.abs(got[k] - want[k])).toBeLessThan(1e-12);
      }
    }
    // at T_REF, east on the horizon is three +x and up is three +y
    const m0 = veilMatrixElements(0);
    expect([m0[0], m0[3], m0[6]]).toEqual([1, 0, 0]);
    expect([m0[2], m0[5], m0[8]]).toEqual([0, 1, 0]);
  });

  it('the splat keeps its CSS size across pixel ratios, and never drops under the device floor (flux kept there)', () => {
    const sigma = splatSigma(starFlux(7.6)); // the faintest field star
    const at1 = splatParams(sigma, 1), at2 = splatParams(sigma, 2), at05 = splatParams(sigma, 0.5);
    expect(at1.sigmaDev).toBeCloseTo(sigma, 12);
    expect(at1.amp).toBe(1);
    expect(at2.sigmaDev).toBeCloseTo(2 * sigma, 12);
    expect(at2.amp).toBe(1);
    expect(at05.sigmaDev).toBe(SPLAT_MIN_SIGMA_DEV);
    expect(at05.amp).toBeLessThan(1);
    // total flux in device pixels (sigma^2 * amp) is what the unfloored splat would have had
    expect(at05.sigmaDev ** 2 * at05.amp).toBeCloseTo((sigma * 0.5) ** 2, 12);
    expect(at2.size % 2).toBe(1);
    expect(at2.size).toBeGreaterThan(at1.size);
  });

  it('a star without a halo has a 4-sigma window, a halo star the full halo window, both cut to the GPU point-size limit', () => {
    const sigma = splatSigma(0.25);
    expect(splatParams(sigma, 1, false).radius).toBe(Math.ceil(4 * sigma));
    expect(splatParams(sigma, 1, true).radius).toBe(Math.ceil(2.4 * sigma * 3));
    expect(splatParams(sigma, 1, false).size).toBeLessThan(splatParams(sigma, 1, true).size);
    expect(splatParams(splatSigma(1.6), 40, true, 63).size).toBe(63);
    expect(readMaxPointSize({ getContext: () => ({ ALIASED_POINT_SIZE_RANGE: 33901, getParameter: () => new Float32Array([1, 1024]) }) } as unknown as THREE.WebGLRenderer)).toBe(1024);
    expect(readMaxPointSize({} as THREE.WebGLRenderer)).toBe(POINT_SIZE_FALLBACK_MAX);
    expect(readMaxPointSize({ getContext: () => { throw new Error('lost'); } } as unknown as THREE.WebGLRenderer)).toBe(POINT_SIZE_FALLBACK_MAX);
  });

  it('the narrower window and the discard drop less than 1/255 from any pixel, for every catalog star over the darkest sky', () => {
    const stars = prepareStars(buildCatalog());
    const g = [...BASE_SKY_ZENITH]; // the darkest sky: the tone map is steepest there
    let worst = 0;
    for (const pr of [0.5, 1, 2, 3]) {
      for (let i = 0; i < stars.count; i++) {
        const halo = stars.halo[i] > 0.5;
        const p = splatParams(stars.sigma[i], pr, halo);
        const r = p.radius + 0.5; // the nearest pixel centre the square window leaves out
        const v = Math.exp(-(r * r) / (2 * p.sigmaDev * p.sigmaDev)) + (halo ? SPLAT_HALO_WEIGHT * Math.exp(-(r * r) / (2 * p.halo * p.halo)) : 0);
        for (let k = 0; k < 3; k++) worst = Math.max(worst, veilTone(g[k] + stars.color[i * 3 + k] * p.amp * v) - veilTone(g[k]));
      }
    }
    expect(worst).toBeLessThan(1 / 255);
    // the discard: a fragment is dropped only when every channel adds under SPLAT_DISCARD_BELOW (half a step)
    expect(SPLAT_DISCARD_BELOW).toBeLessThanOrEqual(0.5 / 255);
    expect(veilStarAdd(g, [1e-6, 1e-6, 1e-6])).toBeNull();
    expect(veilStarAdd(g, [0.01, 0, 0])).not.toBeNull();
  });

  it('prepareStars drops what the reference drops and keeps the rest in catalog order', () => {
    const cat = buildCatalog();
    const s = prepareStars(cat);
    let kept = 0;
    for (let i = 0; i < cat.count; i++) if (starFlux(cat.mag[i]) >= FLUX_CUTOFF) kept++;
    expect(s.count).toBe(kept);
    expect(s.dir.length).toBe(3 * kept);
    // the last star (the last figure's last point) is kept, with its direction
    const last = cat.count - 1;
    for (let k = 0; k < 3; k++) expect(s.dir[(s.count - 1) * 3 + k]).toBeCloseTo(cat.dir[last * 3 + k], 6);
  });
});

describe('Veil: the bake worker builds the stars too', () => {
  const fakeWorker = (reply: (req: { size: number; stars?: boolean }) => unknown) => ({
    onmessage: null as null | ((e: { data: unknown }) => void), onerror: null, terminated: 0, req: null as unknown,
    postMessage(m: { size: number; stars?: boolean }) { this.req = m; queueMicrotask(() => this.onmessage?.({ data: reply(m) })); },
    terminate() { this.terminated++; },
  });

  it('asks the worker for the stars and takes its reply', async () => {
    const stars = tinyStars(), faces = tinyFaces();
    const w = fakeWorker(() => ({ faces, stars }));
    const got = await bakeVeil(TINY, { makeWorker: () => w as unknown as Worker });
    expect(w.req).toEqual({ size: TINY, stars: true });
    expect(got.stars).toBe(stars);
    expect(got.faces).toBe(faces);
    expect(w.terminated).toBe(1);
  });

  it('falls back to the main thread (the same catalog output) with no worker, or a reply without stars', async () => {
    const want = prepareStars(buildCatalog());
    const fromNone = await bakeVeil(4, { makeWorker: () => null });
    const w = fakeWorker(() => ({ faces: tinyFaces() }));
    const fromOld = await bakeVeil(4, { makeWorker: () => w as unknown as Worker });
    for (const got of [fromNone, fromOld]) {
      expect(got.stars.count).toBe(want.count);
      expect(Array.from(got.stars.dir)).toEqual(Array.from(want.dir));
      expect(Array.from(got.stars.color)).toEqual(Array.from(want.color));
      expect(Array.from(got.stars.sigma)).toEqual(Array.from(want.sigma));
      expect(Array.from(got.stars.halo)).toEqual(Array.from(want.halo));
      const faces = bakeFaces(4);
      expect(got.faces.length).toBe(6);
      for (let f = 0; f < 6; f++) expect(Array.from(got.faces[f])).toEqual(Array.from(faces[f]));
    }
  });

  it('a worker that never replies is terminated at the timeout and the main thread bakes instead', async () => {
    const silent = { onmessage: null, onerror: null, onmessageerror: null, terminated: 0, postMessage() {}, terminate() { this.terminated++; } };
    const reply = { faces: tinyFaces(), stars: tinyStars() };
    const got = await bakeVeil(TINY, { makeWorker: () => silent as unknown as Worker, local: () => reply, timeoutMs: 5 });
    expect(got.faces).toBe(reply.faces);
    expect(silent.terminated).toBe(1);
  });

  it('onmessageerror falls back too, and a late reply after settling is ignored', async () => {
    const w = { onmessage: null as null | ((e: { data: unknown }) => void), onerror: null, onmessageerror: null as null | (() => void), terminated: 0,
      postMessage() { queueMicrotask(() => { this.onmessageerror?.(); this.onmessage?.({ data: { faces: [], stars: tinyStars() } }); }); }, terminate() { this.terminated++; } };
    const reply = { faces: tinyFaces(), stars: tinyStars() };
    const got = await bakeVeil(TINY, { makeWorker: () => w as unknown as Worker, local: () => reply });
    expect(got.faces).toBe(reply.faces);
    expect(w.terminated).toBe(1);
  });
});

// ---------------------------------------------------------------- gfx-ab rows

describe('Veil: gfx-ab rows', () => {
  it('the sky-facing midnight scene must differ (floor from the live mutation runs), stock midnight is report-only, noon and the dungeon are Classic', () => {
    expect(SKY_TABLE.rows.map((r) => [r.scene, r.a ?? 'classic', r.b, r.expect])).toEqual([
      ['holtburg-midnight-sky', 'classic', 'fx:sky', 'differs'],
      ['holtburg-midnight-sky', 'fx:sky', 'fx:sky-probe', 'differs'],
      ['holtburg-midnight-sky', 'fx:sky', 'fx:sky-probe-stars', 'differs'],
      ['holtburg-midnight', 'classic', 'fx:sky', 'any'],
      ['holtburg-noon', 'classic', 'fx:sky', 'identical'],
      ['holtburg-noon', 'fx:sky', 'fx:sky-probe', 'identical'],
      ['holtburg-noon', 'fx:sky', 'fx:sky-probe-stars', 'identical'],
      ['dungeon', 'classic', 'fx:sky', 'identical'],
    ]);
    expect(SKY_TABLE.rows.slice(0, 3).map((r) => r.minPctOver)).toEqual([SKY_SCENE_MIN_PCT, SKY_SCENE_MIN_PCT, SKY_STARS_MIN_PCT]);
    expect(SKY_STARS_MIN_PCT).toBeGreaterThan(0);
    expect(SKY_TABLE.scenes).toEqual([HOLTBURG_MIDNIGHT_SKY]);
    expect(HOLTBURG_MIDNIGHT_SKY.look).toEqual({ az: 140, alt: 28, hfov: 80 });
    expect(HOLTBURG_MIDNIGHT_SKY.timeOfDay).toBeLessThan(0.1);
    expect(EXPECT_TABLES.sky).toEqual([BASE_TABLE, SKY_TABLE]);
    expect(EXPECT_TABLES.wavec.at(-2)).toBe(SKY_TABLE);
  });
});

