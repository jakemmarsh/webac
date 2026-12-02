/**
 * Enhanced Graphics sky detail (effect `skydetail`, dreamweave/gfx/skydetail): the moon bake against golden values
 * computed by the owner-approved REFERENCE (dw-web-sky-samples moons.mjs M2 path with lib.mjs, run unchanged on the
 * same input), the moon geometry (1.5x about the disc centroid, exact restore), and the material lifecycle (patched
 * only while on, restored exactly when off, uniforms reused across a program-cache hit). Every assertion calls the
 * shipped functions (no source text is read).
 */
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { installEnhancedGraphics, GFX_DEBUG_TOOLS, GFX_FEATURES, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxFrameContext, GfxFrameHook } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../packages/renderer/src/dreamweave/gfx/runtime.js';
import { applyRetailLighting } from '../packages/renderer/src/models/RetailLighting.js';
import {
  createSkyDetailInstaller, discCentroid, installSkyDetail, MOON_SCALE, SKYDETAIL_DEBUG_INFO, SKYDETAIL_DEBUG_PROBE, SKYDETAIL_DISC_KEY,
  SKYDETAIL_DOME_KEY, SKYDETAIL_HOOK_ID, skyDetailTargets, skyUniformsOf, SUN_GFX_ID, type SkyDetailFeature,
} from '../packages/renderer/src/dreamweave/gfx/skydetail/index.js';
import { bakeMoon, fnv1a, MOON_BAKE_PARAMS, type MoonBakeParams } from '../packages/renderer/src/dreamweave/gfx/skydetail/moonBake.js';
import { bakeSun, SUN_BAKE_SIZE } from '../packages/renderer/src/dreamweave/gfx/skydetail/sunBake.js';
import { runMoonBake } from '../packages/renderer/src/dreamweave/gfx/skydetail/moonBakeRunner.js';
import { patchSkyFragment, SKY_PATCH_MARK } from '../packages/renderer/src/dreamweave/gfx/skydetail/shader.js';
import { SKYDETAIL_TABLE } from '../tools/lib/gfx-ab-expect/skydetail.ts';
import { EXPECT_TABLES } from '../tools/lib/gfx-ab-expect/index.ts';
import { variantSpec } from '../tools/lib/gfx-ab-lib.ts';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';

const MOON_A = 0x01001f67;
const MOON_B = 0x01001f6a;

// ---------------------------------------------------------------- golden input (identical text in the reference run)

/**
 * A deterministic 256 x 256 clip-map disc: centre (131, 123), radius 98, 1-bit alpha, colour 0 outside (as
 * Texture.toRGBAWithPalette writes a clip-map's cut-out texels). The reference golden run built the same bytes.
 */
function synthDisc(W = 256, cx = 131, cy = 123, r = 98): Uint8Array<ArrayBuffer> {
  const d = new Uint8Array(W * W * 4);
  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
      if (dx * dx + dy * dy > r * r) continue;
      const h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663)) >>> 0;
      const k = (y * W + x) * 4;
      d[k] = Math.min(255, 40 + Math.floor(x * 0.6) + (h % 40));
      d[k + 1] = Math.min(255, 30 + Math.floor(y * 0.5) + ((h >>> 8) % 50));
      d[k + 2] = Math.min(255, 60 + ((h >>> 16) % 120));
      d[k + 3] = 255;
    }
  }
  return d;
}

/**
 * Golden values printed by the REFERENCE on synthDisc() (moons.mjs functions verbatim, lib.mjs helpers; output =
 * save(toSrgb(big)) colour and aaDisc(big, fit, 512) alpha, both rounded as save() rounds), 2026-12-02. Texels are
 * [x, y, r, g, b, a] at the 512 bake.
 */
const GOLDEN = {
  fit: { cx: 0.51171875, cy: 0.48046875, r: 0.38281341449861533 },
  A: {
    fnv: 3865402007,
    texels: [[0, 0, 0, 0, 0, 0], [100, 100, 0, 0, 0, 0], [262, 246, 144, 124, 110, 255], [300, 200, 161, 106, 156, 255], [262, 50, 121, 57, 90, 255],
      [460, 246, 190, 97, 120, 0], [459, 246, 192, 97, 122, 0], [200, 420, 140, 147, 166, 255], [511, 511, 0, 0, 0, 0]],
  },
  B: {
    fnv: 3348213757,
    texels: [[0, 0, 0, 0, 0, 0], [100, 100, 0, 0, 0, 0], [262, 246, 143, 123, 109, 255], [300, 200, 163, 108, 159, 255], [262, 50, 117, 55, 87, 255],
      [460, 246, 193, 98, 122, 0], [459, 246, 199, 102, 127, 0], [200, 420, 133, 140, 157, 255], [511, 511, 0, 0, 0, 0]],
  },
  /** The reference on the real retail discs (the recon's palette-decoded clip-map PNGs of 0x06003894 / 0x06003898). */
  realA: 3142608690,
  realB: 2225606792,
};

function texel(r: { width: number; data: Uint8Array }, x: number, y: number): number[] {
  const k = (y * r.width + x) * 4;
  return [x, y, ...r.data.slice(k, k + 4)];
}

describe('skydetail: the moon bake matches the approved reference', () => {
  it('Moon A parameters (seed 5, 900 craters): checksum, texels and fit equal the reference run', () => {
    const r = bakeMoon({ width: 256, height: 256, data: synthDisc() }, MOON_BAKE_PARAMS[MOON_A]);
    expect([r.width, r.height]).toEqual([512, 512]);
    expect(r.fit).toEqual(GOLDEN.fit);
    expect(GOLDEN.A.texels.map(([x, y]) => texel(r, x, y))).toEqual(GOLDEN.A.texels);
    expect(fnv1a(r.data)).toBe(GOLDEN.A.fnv);
  });

  it('Moon B parameters (seed 9, no craters): checksum and texels equal the reference run', () => {
    const r = bakeMoon({ width: 256, height: 256, data: synthDisc() }, MOON_BAKE_PARAMS[MOON_B]);
    expect(GOLDEN.B.texels.map(([x, y]) => texel(r, x, y))).toEqual(GOLDEN.B.texels);
    expect(fnv1a(r.data)).toBe(GOLDEN.B.fnv);
  });

  it('is deterministic, and the per-moon parameters are the reference\'s', () => {
    expect(MOON_BAKE_PARAMS[MOON_A]).toEqual({ seed: 5, craters: 900 });
    expect(MOON_BAKE_PARAMS[MOON_B]).toEqual({ seed: 9, craters: 0 });
    const src = { width: 64, height: 64, data: synthDisc(64, 30, 33, 24) };
    expect(Buffer.from(bakeMoon(src, MOON_BAKE_PARAMS[MOON_A]).data).equals(Buffer.from(bakeMoon(src, MOON_BAKE_PARAMS[MOON_A]).data))).toBe(true);
  });

  it('the rim is anti-aliased: partial alpha only in a thin band at the fitted radius, opaque inside, clear outside', () => {
    const r = bakeMoon({ width: 256, height: 256, data: synthDisc() }, MOON_BAKE_PARAMS[MOON_B]);
    const S = r.width, cx = r.fit.cx * S, cy = r.fit.cy * S, R = r.fit.r * S;
    let partial = 0, wrong = 0;
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const a = r.data[(y * S + x) * 4 + 3];
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        if (a > 0 && a < 255) { partial++; if (Math.abs(d - R) > 1) wrong++; }
        if (d < R - 1 && a !== 255) wrong++;
        if (d > R + 1 && a !== 0) wrong++;
      }
    }
    expect(wrong).toBe(0);
    expect(partial).toBeGreaterThan(2 * Math.PI * R * 0.8); // roughly one texel all the way round
  });

  it('rejects a non-square or empty disc', () => {
    expect(() => bakeMoon({ width: 4, height: 8, data: new Uint8Array(128) }, MOON_BAKE_PARAMS[MOON_A])).toThrow(/square/);
    expect(() => bakeMoon({ width: 8, height: 8, data: new Uint8Array(256) }, MOON_BAKE_PARAMS[MOON_A])).toThrow(/no opaque/);
  });
});

const HAS_PORTAL = existsSync(DAT_PATHS.portal);

describe.skipIf(!HAS_PORTAL)('skydetail: the real retail discs, decoded by the renderer itself', () => {
  it('the disc map ModelRenderer builds for each moon bakes to the reference\'s bytes (palette-decoded clip map, not greyscale)', () => {
    const portal = openDat(DAT_PATHS.portal);
    const mr = new ModelRenderer(portal, new MaterialFactory(portal, new TextureManager(portal)));
    for (const [gfxId, want] of [[MOON_A, GOLDEN.realA], [MOON_B, GOLDEN.realB]] as const) {
      const group = mr.createMesh(gfxId)!;
      const maps = group.children.map((c) => ((c as THREE.Mesh).material as THREE.MeshBasicMaterial).map!);
      const disc = maps.find((m) => (m.image as { width: number }).width === 256)!;
      const img = disc.image as { width: number; height: number; data: Uint8Array };
      expect(fnv1a(bakeMoon(img, MOON_BAKE_PARAMS[gfxId]).data)).toBe(want);
    }
  });
});

// ---------------------------------------------------------------- the sun bake

/**
 * A deterministic sun-like source (identical text in the reference run): a flat bright core of radius 9 at (cx, cy),
 * an exponential halo with 12 rays, and a little per-texel hash noise; R8G8B8 decoded, so alpha 255.
 */
function synthSun(N = 128, cx = 62.3, cy = 66.1): Uint8Array<ArrayBuffer> {
  const d = new Uint8Array(N * N * 4);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const dx = x + 0.5 - cx, dy = y + 0.5 - cy, r = Math.hypot(dx, dy), th = Math.atan2(dy, dx);
      const core = r < 9 ? 1 : Math.exp(-(r - 9) / 7);
      const rays = 1 + 0.35 * Math.cos(th * 12) * Math.min(1, r / 12);
      const h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663)) >>> 0;
      const k = (y * N + x) * 4;
      const v = Math.min(1, core * rays);
      d[k] = Math.min(255, Math.round(255 * v) + (h % 5));
      d[k + 1] = Math.min(255, Math.round(235 * v) + ((h >>> 8) % 5));
      d[k + 2] = Math.min(255, Math.round(180 * v) + ((h >>> 16) % 5));
      d[k + 3] = 255;
    }
  }
  return d;
}

/**
 * Golden values printed by the REFERENCE (dw-web-sky-samples sun.mjs, its code from `const N=sun.w;` up to the render
 * section run verbatim with lib.mjs's rand) evaluating rebuilt(u, v, true, true) at the texel centres of a 512 square,
 * each channel round(clamp01(v) * 255), alpha 255, 2026-12-02. Texels are [x, y, r, g, b, a].
 */
const SUN_GOLDEN = {
  synth: {
    cx: 62.3031005846317, cy: 66.09513801986132, edge: 20, fnv: 101804685,
    texels: [[0, 0, 1, 1, 1, 255], [256, 256, 249, 231, 177, 255], [249, 264, 120, 112, 86, 255], [300, 200, 49, 45, 35, 255],
      [200, 330, 55, 51, 39, 255], [380, 256, 13, 12, 10, 255], [256, 120, 9, 9, 7, 255], [511, 511, 1, 1, 1, 255]],
  },
  /** The reference on the real retail sun (the recon's decode of 0x0600388d). */
  real: { cx: 61.496129496103784, cy: 63.657263127745935, edge: 8.75, fnv: 1913368600 },
};

describe('skydetail: the sun bake matches the approved reference', () => {
  it('synthetic sun: centre, core edge, checksum and texels equal the reference run', () => {
    const r = bakeSun({ width: 128, height: 128, data: synthSun() });
    expect([r.width, r.height]).toEqual([SUN_BAKE_SIZE, SUN_BAKE_SIZE]);
    expect([r.centre[0], r.centre[1], r.edge]).toEqual([SUN_GOLDEN.synth.cx, SUN_GOLDEN.synth.cy, SUN_GOLDEN.synth.edge]);
    expect(SUN_GOLDEN.synth.texels.map(([x, y]) => texel(r, x, y))).toEqual(SUN_GOLDEN.synth.texels);
    expect(fnv1a(r.data)).toBe(SUN_GOLDEN.synth.fnv);
  });

  it('rejects a non-square or black source', () => {
    expect(() => bakeSun({ width: 4, height: 8, data: new Uint8Array(128) })).toThrow(/square/);
    expect(() => bakeSun({ width: 8, height: 8, data: new Uint8Array(256) })).toThrow(/black/);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('skydetail: the real retail sun, decoded by the renderer itself', () => {
  it('the sun map ModelRenderer builds for 0x01001348 bakes to the reference\'s bytes', () => {
    const portal = openDat(DAT_PATHS.portal);
    const mr = new ModelRenderer(portal, new MaterialFactory(portal, new TextureManager(portal)));
    const group = mr.createMesh(SUN_GFX_ID)!;
    const map = ((group.children[0] as THREE.Mesh).material as THREE.MeshBasicMaterial).map!;
    const img = map.image as { width: number; height: number; data: Uint8Array };
    expect([img.width, img.height]).toEqual([128, 128]);
    const r = bakeSun(img);
    expect([r.centre[0], r.centre[1], r.edge]).toEqual([SUN_GOLDEN.real.cx, SUN_GOLDEN.real.cy, SUN_GOLDEN.real.edge]);
    expect(fnv1a(r.data)).toBe(SUN_GOLDEN.real.fnv);
  });
});

// ---------------------------------------------------------------- the bake runner

describe('skydetail: the bake runner', () => {
  const src = { width: 32, height: 32, data: synthDisc(32, 16, 16, 12) };
  const p: MoonBakeParams = { seed: 3, craters: 4 };
  const want = (): string => Buffer.from(bakeMoon(src, p).data).toString('hex');

  it('bakes on the main thread when there is no worker', async () => {
    const r = await runMoonBake(src, p, { makeWorker: () => null });
    expect(Buffer.from(r.data).toString('hex')).toBe(want());
  });

  it('a sun request bakes the sun (512 square), and a moon-sized worker answer for it is refused', async () => {
    const sunSrc = { width: 32, height: 32, data: synthSun(32, 15.6, 16.4) };
    const sunWant = Buffer.from(bakeSun(sunSrc).data).toString('hex');
    expect(Buffer.from((await runMoonBake(sunSrc, { kind: 'sun' }, { makeWorker: () => null })).data).toString('hex')).toBe(sunWant);
    const w = {
      onmessage: null as ((e: MessageEvent) => void) | null, onerror: null, onmessageerror: null, terminate() {},
      postMessage() { queueMicrotask(() => w.onmessage!({ data: { width: 64, height: 64, data: new Uint8Array(64 * 64 * 4) } } as MessageEvent)); },
    };
    const r = await runMoonBake(sunSrc, { kind: 'sun' }, { makeWorker: () => w as unknown as Worker });
    expect([r.width, Buffer.from(r.data).toString('hex') === sunWant]).toEqual([SUN_BAKE_SIZE, true]);
  });

  it('falls back to the main thread when the worker errors or answers with nothing usable, and copies the source', async () => {
    const posted: unknown[] = [];
    const fake = (behave: 'error' | 'junk'): Worker => {
      const w = {
        onmessage: null as ((e: MessageEvent) => void) | null, onerror: null as (() => void) | null, onmessageerror: null,
        terminate() {}, postMessage(msg: { data: Uint8Array }) {
          posted.push(msg);
          expect(msg.data).not.toBe(src.data);
          queueMicrotask(() => (behave === 'error' ? w.onerror!() : w.onmessage!({ data: { width: 1, height: 1, data: new Uint8Array(4) } } as MessageEvent)));
        },
      };
      return w as unknown as Worker;
    };
    for (const b of ['error', 'junk'] as const) {
      const r = await runMoonBake(src, p, { makeWorker: () => fake(b) });
      expect(Buffer.from(r.data).toString('hex')).toBe(want());
    }
    expect(posted).toHaveLength(2);
  });
});

// ---------------------------------------------------------------- fixtures for the feature

function fakeController(chosen: GfxPreset = 'classic'): GfxController {
  const fx = (pp: GfxPreset) => (pp === 'classic' ? NO_EFFECTS : presetEffects(pp));
  let state: GfxState = { chosen, active: chosen, effects: fx(chosen), chosenEffects: fx(chosen) };
  const subs = new Set<(s: GfxState) => void>();
  const set = (s: GfxState) => { state = s; for (const f of [...subs]) f(state); };
  return {
    get: () => state,
    subscribe: (f) => { subs.add(f); return () => { subs.delete(f); }; },
    setPreset: (pp) => set({ chosen: pp, active: pp, effects: fx(pp), chosenEffects: fx(pp) }),
    setEffects: (patch) => set({ ...state, effects: { ...state.effects, ...patch }, chosenEffects: { ...state.chosenEffects, ...patch } }),
    shed: () => false,
    restore: () => false,
  };
}

type SkyMat = THREE.MeshLambertMaterial & { map: THREE.DataTexture };

/** A retail-lit sky material as SkyboxRenderer builds one (CustomBlending SRC_ALPHA / ONE for an arc). */
function skyMaterial(map: THREE.DataTexture, opts: { base?: boolean; additive?: boolean } = {}): SkyMat {
  const m = new THREE.MeshLambertMaterial({
    map, transparent: false, depthWrite: false, depthTest: false,
    ...(opts.base ? { blending: THREE.NormalBlending } : {
      blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneFactor,
    }),
  });
  applyRetailLighting(m, 'sky');
  m.userData.skyDatAdditive = opts.additive === true;
  return m as SkyMat;
}

function dataTex(w: number, h: number, data = new Uint8Array(w * h * 4)): THREE.DataTexture {
  const t = new THREE.DataTexture(data, w, h);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/**
 * Moon B's GfxObj as SkyboxRenderer builds it: pivot (skyGfxId) > gfxobj group (scale 1/4) > disc + halo sub-meshes
 * sharing one position array (the vertices from the dat, AC axes swizzled to x, z, y like buildGfxObjGeometry),
 * each with its own index.
 */
function moonB(discMap: THREE.DataTexture) {
  const ac = [[2122.2, 334.9, -185], [2122.2, 334.9, 185], [2010, 738, 185], [2010, 738, -185],
    [2143.5, 288.3, -259], [2143.5, 288.3, 259], [1990.1, 817.7, 259], [1990.1, 817.7, -259]];
  const positions = new Float32Array(ac.flatMap(([x, y, z]) => [x, z, y]));
  const attr = new THREE.BufferAttribute(positions, 3);
  const mk = (idx: number[], mat: THREE.Material): THREE.Mesh => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', attr);
    g.setIndex(idx);
    return new THREE.Mesh(g, mat);
  };
  const disc = mk([0, 1, 2, 0, 2, 3], skyMaterial(discMap));
  const halo = mk([4, 5, 6, 4, 6, 7], skyMaterial(dataTex(8, 8), { additive: true }));
  const gfx = new THREE.Group();
  gfx.scale.setScalar(1 / 4);
  gfx.add(disc, halo);
  const pivot = new THREE.Group();
  pivot.userData.skyGfxId = MOON_B;
  pivot.rotation.set(0.3, 1.1, -0.2);
  pivot.position.set(5, 6, 7);
  pivot.add(gfx);
  return { pivot, disc, halo, positions };
}

function domePivot(gfxId: number): { pivot: THREE.Group; mats: SkyMat[] } {
  const pivot = new THREE.Group();
  pivot.userData.skyBase = true;
  pivot.userData.skyGfxId = gfxId;
  const gfx = new THREE.Group();
  const mats = [skyMaterial(dataTex(64, 128), { base: true }), skyMaterial(dataTex(128, 128), { base: true })];
  for (const m of mats) gfx.add(new THREE.Mesh(new THREE.BufferGeometry(), m));
  pivot.add(gfx);
  return { pivot, mats };
}

/** Compile a material's sources the way three.js hands them to onBeforeCompile. */
function compile(m: THREE.Material) {
  const shader = {
    uniforms: {} as Record<string, THREE.IUniform>,
    vertexShader: THREE.ShaderLib.lambert.vertexShader,
    fragmentShader: THREE.ShaderLib.lambert.fragmentShader,
  };
  m.onBeforeCompile(shader as never, null as never);
  return shader;
}

/**
 * three.js's per-material program cache (WebGLRenderer getProgram, three.module.js ~18260-18290): one program per
 * cache key; onBeforeCompile runs and the uniform set is installed only on a MISS, so the set in use is the last
 * miss's; the material's `dispose` event forgets all of it. Returns a draw(m) giving the uniform set in use.
 */
function programSim(): (m: THREE.Material) => Record<string, THREE.IUniform> {
  const state = new WeakMap<THREE.Material, { programs: Set<string>; active: Record<string, THREE.IUniform> | null }>();
  return (m) => {
    let st = state.get(m);
    if (!st) {
      st = { programs: new Set(), active: null };
      state.set(m, st);
      const onDispose = (): void => { m.removeEventListener('dispose', onDispose); state.delete(m); };
      m.addEventListener('dispose', onDispose);
    }
    const key = m.customProgramCacheKey();
    if (!st.programs.has(key)) { st.active = compile(m).uniforms; st.programs.add(key); }
    return st.active!;
  };
}

function snapshot(m: SkyMat) {
  return {
    onBeforeCompile: m.onBeforeCompile,
    ownCompile: Object.prototype.hasOwnProperty.call(m, 'onBeforeCompile'),
    customProgramCacheKey: m.customProgramCacheKey,
    ownKey: Object.prototype.hasOwnProperty.call(m, 'customProgramCacheKey'),
    key: m.customProgramCacheKey(),
    map: m.map,
    dithering: m.dithering,
    transparent: m.transparent,
    alphaTest: m.alphaTest,
    blending: m.blending,
    blendSrc: m.blendSrc,
    blendDst: m.blendDst,
    fragment: compile(m).fragmentShader,
  };
}

interface Rig {
  ctrl: GfxController;
  inst: ReturnType<typeof installEnhancedGraphics>;
  group: THREE.Group;
  moon: ReturnType<typeof moonB>;
  dome: ReturnType<typeof domePivot>;
  other: SkyMat;
  /** The sun pivot's mesh, when the rig was asked for one. */
  sun: THREE.Mesh | null;
  env: GfxWorldEnv & { sealed: boolean };
  debug: GfxDebugTools;
  feature: () => SkyDetailFeature;
  frame(): void;
}

function rig(preset: GfxPreset = 'classic', opts: { sun?: boolean } = {}): Rig {
  const host = { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null } as GfxSceneHost & { scene: THREE.Scene };
  const ctrl = fakeController(preset);
  const moon = moonB(dataTex(32, 32, synthDisc(32, 16, 16, 12)));
  const dome = domePivot(0x010015ee);
  const other = skyMaterial(dataTex(16, 16));
  const otherPivot = new THREE.Group();
  otherPivot.userData.skyGfxId = 0x010015ef; // the star dome: neither a moon, the sun nor the base dome
  otherPivot.add(new THREE.Mesh(new THREE.BufferGeometry(), other));
  const group = new THREE.Group();
  group.add(dome.pivot, otherPivot, moon.pivot);
  let sun: THREE.Mesh | null = null;
  if (opts.sun) {
    const sunPivot = new THREE.Group();
    sunPivot.userData.skyGfxId = SUN_GFX_ID;
    sun = new THREE.Mesh(new THREE.BufferGeometry(), skyMaterial(dataTex(32, 32, synthSun(32, 15.6, 16.4)), { additive: true }));
    const gfx = new THREE.Group();
    gfx.scale.setScalar(1 / 4);
    gfx.add(sun);
    sunPivot.add(gfx);
    group.add(sunPivot);
  }
  const env = { ...NULL_ENV, sealed: false, skyObjects: () => group, sealedInterior: () => env.sealed } as Rig['env'];
  let hook: GfxFrameHook | null = null;
  let feature: SkyDetailFeature | null = null;
  const installer = createSkyDetailInstaller({ onCreated: (f) => { feature = f; }, bakeDeps: { makeWorker: () => null } });
  const capture: GfxFeatureInstaller = (rt) => installer({
    ...rt,
    pipeline: {
      addPass: (pp) => rt.pipeline.addPass(pp),
      addCompositeStage: (s) => rt.pipeline.addCompositeStage(s),
      addFrameHook: (h) => { hook = h; return rt.pipeline.addFrameHook(h); },
    },
  });
  const bag: Record<string, unknown> = {};
  const inst = installEnhancedGraphics({ sceneManager: host, controller: ctrl, setShaderExtension: () => {}, env, features: [capture], debugBag: bag });
  const renderer = { capabilities: { getMaxAnisotropy: () => 16 } } as unknown as THREE.WebGLRenderer;
  return {
    ctrl, inst, group, moon, dome, other, sun, env,
    debug: bag[GFX_DEBUG_TOOLS] as GfxDebugTools,
    feature: () => feature!,
    frame: () => {
      const ctx: GfxFrameContext = { renderer, scene: host.scene, camera: host.camera, effects: ctrl.get().effects, env, frame: 1 };
      hook!.before!(ctx);
    },
  };
}

/** World positions of the vertices a mesh's index references, in index order of first use. */
function worldVerts(mesh: THREE.Mesh): THREE.Vector3[] {
  mesh.updateWorldMatrix(true, false);
  const pos = mesh.geometry.getAttribute('position');
  const ids = [...new Set(Array.from(mesh.geometry.getIndex()!.array))];
  return ids.map((i) => new THREE.Vector3(pos.getX(i), pos.getY(i), pos.getZ(i)).applyMatrix4(mesh.matrixWorld));
}
const centroid = (vs: THREE.Vector3[]): THREE.Vector3 => vs.reduce((a, v) => a.add(v), new THREE.Vector3()).divideScalar(vs.length);

// ---------------------------------------------------------------- the fragment patch

describe('skydetail: the fragment patch', () => {
  const retail = (): string => compile(skyMaterial(dataTex(64, 128), { base: true })).fragmentShader;

  it('dome: B-spline sampling behind dwSkyOn (the retail sample line kept for 0), the probe after opaque_fragment, the dither chunk kept', () => {
    const p = patchSkyFragment(retail(), 'dome');
    expect(p).toContain(SKY_PATCH_MARK);
    expect(p).toContain('dwSkyBicubic( map, vMapUv )');
    expect(p).toContain('sampledDiffuseColor = texture2D( map, vMapUv, acMipBias );');
    expect(p).toContain('exp2( acMipBias )');
    expect(p).toContain('gl_FragColor.rgb = vec3( 1.0, 0.0, 1.0 )');
    // material.dithering only defines DITHERING; the chunk that applies it must survive both patches.
    expect(p).toContain('#include <dithering_fragment>');
    expect(p.indexOf(SKY_PATCH_MARK)).toBeLessThan(p.indexOf('void main() {'));
    expect(patchSkyFragment(p, 'dome')).toBe(p);
  });

  it('disc: the probe only, no sampling change', () => {
    const p = patchSkyFragment(retail(), 'disc');
    expect(p).toContain(SKY_PATCH_MARK);
    expect(p).not.toContain('dwSkyBicubic');
    expect(p).toContain('vec4 sampledDiffuseColor = texture2D( map, vMapUv, acMipBias );');
  });

  it('throws when an anchor is missing (a three.js upgrade must not silently draw retail)', () => {
    expect(() => patchSkyFragment('void main() { gl_FragColor = vec4(1.0); }', 'dome')).toThrow(/anchor/);
  });
});

// ---------------------------------------------------------------- the feature

describe('skydetail: wiring', () => {
  it('skydetail is an effect flag, off in Classic, on from Low', () => {
    expect(NO_EFFECTS.skydetail).toBe(false);
    expect(presetEffects('classic').skydetail).toBe(false);
    for (const pp of ['low', 'medium', 'high'] as const) expect(presetEffects(pp).skydetail).toBe(true);
  });

  it('is a default feature and registers one hook, the probe switch and the skydetail report', () => {
    expect(GFX_FEATURES).toContain(installSkyDetail);
    const r = rig('low');
    try {
      expect(r.inst.pipeline.frameHookIds).toEqual(['scaffold', SKYDETAIL_HOOK_ID]);
      expect(Object.keys(r.debug.info())).toContain(SKYDETAIL_DEBUG_INFO);
      expect(r.debug.set(SKYDETAIL_DEBUG_PROBE, true)).toBe(true);
      expect(r.debug.set(SKYDETAIL_DEBUG_PROBE, false)).toBe(true);
    } finally { r.inst.uninstall(); }
  });

  it('finds the base dome materials and the moons (disc = the non-additive sub-mesh), nothing else', () => {
    const r = rig();
    const t = skyDetailTargets(r.group);
    expect(t.domes).toEqual(r.dome.mats);
    expect(t.moons.map((m) => [m.gfxId, m.disc, m.others])).toEqual([[MOON_B, r.moon.disc, [r.moon.halo]]]);
    expect(t.suns).toEqual([]); // the rig's other pivot is the star dome
    expect(skyDetailTargets(null)).toEqual({ domes: [], moons: [], suns: [] });
  });
});

describe('skydetail: moon geometry', () => {
  it('scales the disc 1.5x about its own centroid and the halo about the disc centroid; Classic puts every position back byte for byte', async () => {
    const r = rig('classic');
    const bytes = Buffer.from(r.moon.positions.buffer.slice(0));
    const disc0 = worldVerts(r.moon.disc), halo0 = worldVerts(r.moon.halo);
    const c0 = centroid(disc0);
    const tr0 = [r.moon.disc, r.moon.halo].map((m) => [m.position.toArray(), m.scale.toArray()]);
    r.ctrl.setPreset('low');
    r.frame();
    const disc1 = worldVerts(r.moon.disc), halo1 = worldVerts(r.moon.halo);
    const c1 = centroid(disc1);
    expect(c1.distanceTo(c0)).toBeLessThan(1e-3);
    for (let i = 0; i < disc0.length; i++) {
      const want = disc0[i].clone().sub(c0).multiplyScalar(MOON_SCALE).add(c0);
      expect(disc1[i].distanceTo(want)).toBeLessThan(1e-3);
    }
    for (let i = 0; i < halo0.length; i++) {
      const want = halo0[i].clone().sub(c0).multiplyScalar(MOON_SCALE).add(c0);
      expect(halo1[i].distanceTo(want)).toBeLessThan(1e-3);
    }
    // Extents: the disc quad's diagonal and the halo's are 1.5x.
    expect(disc1[0].distanceTo(disc1[2]) / disc0[0].distanceTo(disc0[2])).toBeCloseTo(MOON_SCALE, 5);
    expect(halo1[0].distanceTo(halo1[2]) / halo0[0].distanceTo(halo0[2])).toBeCloseTo(MOON_SCALE, 5);
    // The shared geometry array is never written.
    expect(Buffer.from(r.moon.positions.buffer).equals(bytes)).toBe(true);
    // A second frame does not scale again.
    r.frame();
    expect(worldVerts(r.moon.disc)[0].distanceTo(disc1[0])).toBeLessThan(1e-6);
    await r.feature().idle();
    r.ctrl.setPreset('classic');
    expect([r.moon.disc, r.moon.halo].map((m) => [m.position.toArray(), m.scale.toArray()])).toEqual(tr0);
    const back = worldVerts(r.moon.disc);
    for (let i = 0; i < back.length; i++) expect(back[i].toArray()).toEqual(disc0[i].toArray());
    expect(Buffer.from(r.moon.positions.buffer).equals(bytes)).toBe(true);
    r.inst.uninstall();
  });

  it('discCentroid averages only the vertices the index uses', () => {
    const r = rig();
    const c = discCentroid(r.moon.disc);
    expect(c.toArray().map((v) => +v.toFixed(2))).toEqual([2066.1, 0, 536.45]);
  });
});

describe('skydetail: material lifecycle', () => {
  it('patches the dome (B-spline + dither) and the disc (baked map once ready); Classic restores every material exactly', async () => {
    const r = rig('classic');
    const domeBefore = r.dome.mats.map(snapshot);
    const disc = r.moon.disc.material as SkyMat;
    const discBefore = snapshot(disc);
    const halo = r.moon.halo.material as SkyMat;
    const haloBefore = snapshot(halo);
    const otherBefore = snapshot(r.other);
    r.ctrl.setPreset('low');
    r.frame();
    for (let i = 0; i < r.dome.mats.length; i++) {
      const m = r.dome.mats[i];
      expect(m.customProgramCacheKey()).toBe(domeBefore[i].key + SKYDETAIL_DOME_KEY);
      expect(m.dithering).toBe(true);
      const c = compile(m);
      expect(c.fragmentShader).toContain('dwSkyBicubic( map, vMapUv )');
      expect(c.uniforms.dwSkyOn.value).toBe(1);
      expect(c.uniforms.acMipBias).toBeDefined(); // the retail patch still ran first
    }
    expect(r.dome.mats[0] && compile(r.dome.mats[0]).uniforms.dwSkyTexel.value.toArray()).toEqual([1 / 64, 1 / 128, 64, 128]);
    expect(disc.customProgramCacheKey()).toBe(discBefore.key + SKYDETAIL_DISC_KEY);
    expect(disc.dithering).toBe(false);
    expect(disc.map).toBe(discBefore.map); // the bake is not ready yet: retail draws meanwhile
    await r.feature().idle();
    r.frame();
    expect(disc.map).not.toBe(discBefore.map);
    expect([disc.map.image.width, disc.map.colorSpace, disc.map.generateMipmaps]).toEqual([64, THREE.SRGBColorSpace, true]);
    expect(Buffer.from(disc.map.image.data as Uint8Array).equals(Buffer.from(bakeMoon(discBefore.map.image as never, MOON_BAKE_PARAMS[MOON_B]).data))).toBe(true);
    // The blend is untouched: the disc already blends by the texel alpha.
    expect([disc.transparent, disc.alphaTest, disc.blending, disc.blendSrc, disc.blendDst]).toEqual([discBefore.transparent, discBefore.alphaTest, discBefore.blending, discBefore.blendSrc, discBefore.blendDst]);
    expect(snapshot(halo)).toEqual(haloBefore); // the halo's material and texture are unchanged
    expect(snapshot(r.other)).toEqual(otherBefore); // the sun is untouched
    const baked = disc.map;
    let disposed = false;
    baked.addEventListener('dispose', () => { disposed = true; });
    r.ctrl.setPreset('classic');
    expect(r.dome.mats.map(snapshot)).toEqual(domeBefore);
    expect(snapshot(disc)).toEqual(discBefore);
    expect(disposed).toBe(true);
    expect(r.feature().patched).toEqual([]);
    expect(r.feature().scaled).toEqual([]);
    r.inst.uninstall();
  });

  it('the bake is made once per source image: re-enabling, and a rebuilt material on the same texture, reuse the bytes', async () => {
    let bakes = 0;
    const r = rig('low');
    r.frame();
    await r.feature().idle();
    r.frame();
    const disc = r.moon.disc.material as SkyMat;
    const first = disc.map.image.data;
    r.ctrl.setPreset('classic');
    r.ctrl.setPreset('low');
    r.frame();
    expect(disc.map.image.data).toBe(first); // ready at once: no second bake
    bakes = (r.debug.info()[SKYDETAIL_DEBUG_INFO] as { bakes: unknown[] }).bakes.length;
    expect(bakes).toBe(1);
    r.inst.uninstall();
  });

  it('survives a day-group rebuild: new materials are patched, the old ones restored and forgotten', async () => {
    const r = rig('low');
    r.frame();
    const oldDome = r.dome.mats[0];
    const oldKey = oldDome.customProgramCacheKey();
    r.group.remove(r.dome.pivot);
    const fresh = domePivot(0x010015f0);
    r.group.add(fresh.pivot);
    r.frame();
    expect(oldDome.customProgramCacheKey()).toBe(oldKey.slice(0, -SKYDETAIL_DOME_KEY.length));
    expect(oldDome.dithering).toBe(false);
    expect(r.feature().patched).toContain(fresh.mats[0]);
    expect(r.feature().patched).not.toContain(oldDome);
    await r.feature().idle();
    r.inst.uninstall();
  });

  it('first compile patched -> Classic -> on again: the program in use carries the patch uniforms (the program-cache trap)', async () => {
    // The day-group case: before() patches fresh materials before their first draw, so their FIRST program is the patched one.
    const draw = programSim();
    const r = rig('low');
    r.frame();
    const dome = r.dome.mats[0];
    const disc = r.moon.disc.material as SkyMat;
    expect(draw(dome).dwSkyOn).toBe(skyUniformsOf(dome).dwSkyOn); // miss 1: patched
    draw(disc);
    r.ctrl.setPreset('classic');
    expect(draw(dome).dwSkyOn).toBeUndefined(); // miss 2: retail
    draw(disc);
    r.ctrl.setPreset('low');
    r.frame();
    // Without the restore dropping the programs this is a HIT on the first patched program, and three keeps miss 2's
    // (retail) uniform set: dwSkyOn would never reach the GPU.
    for (const m of [dome, disc]) {
      const active = draw(m);
      expect(active.dwSkyOn).toBe(skyUniformsOf(m).dwSkyOn);
      expect(active.dwSkyProbe).toBe(skyUniformsOf(m).dwSkyProbe);
    }
    expect(draw(dome).dwSkyTexel).toBe(skyUniformsOf(dome).dwSkyTexel);
    await r.feature().idle();
    r.inst.uninstall();
  });

  it('the stand-down and the probe drive the uniforms of the program in use, across off -> on', async () => {
    const draw = programSim();
    const r = rig('low');
    r.frame();
    const dome = r.dome.mats[0];
    const disc = r.moon.disc.material as SkyMat;
    draw(dome); draw(disc);
    r.ctrl.setPreset('classic');
    draw(dome); draw(disc);
    r.ctrl.setPreset('low');
    r.frame();
    const d = draw(dome), c = draw(disc);
    r.env.sealed = true;
    r.frame();
    expect([d.dwSkyOn.value, c.dwSkyOn.value]).toEqual([0, 0]);
    r.env.sealed = false;
    r.frame();
    expect([d.dwSkyOn.value, c.dwSkyOn.value]).toEqual([1, 1]);
    r.debug.set(SKYDETAIL_DEBUG_PROBE, true);
    expect([d.dwSkyProbe.value, c.dwSkyProbe.value]).toEqual([1, 1]);
    r.debug.set(SKYDETAIL_DEBUG_PROBE, false);
    expect([d.dwSkyProbe.value, c.dwSkyProbe.value]).toEqual([0, 0]);
    await r.feature().idle();
    r.inst.uninstall();
  });

  it('a disc map without an RGBA8 image is reported (bakes + error) and drawn retail, while the moon still scales', () => {
    const r = rig('low');
    const disc = r.moon.disc.material as SkyMat;
    const bad = new THREE.DataTexture(new Float32Array(32 * 32 * 4) as never, 32, 32);
    disc.map = bad;
    r.frame();
    r.frame();
    const info = r.debug.info()[SKYDETAIL_DEBUG_INFO] as { error: string | null; bakes: Array<{ state: string; error: string | null }>; pending: boolean };
    expect(info.error).toMatch(/moon disc 0x01001f6a map has no RGBA8 image/);
    expect(info.bakes).toEqual([expect.objectContaining({ state: 'failed', error: info.error })]);
    expect(info.pending).toBe(false);
    expect(disc.map).toBe(bad);
    expect(r.feature().scaled).toContain(r.moon.disc);
    r.inst.uninstall();
  });

  it('a re-decoded disc (a new image object, same bytes) reuses the bake: one entry, no second 1 MB', async () => {
    const r = rig('low');
    r.frame();
    await r.feature().idle();
    r.frame();
    const disc = r.moon.disc.material as SkyMat;
    const baked = disc.map;
    r.ctrl.setPreset('classic');
    const orig = disc.map;
    const img = orig.image as { width: number; height: number; data: Uint8Array };
    disc.map = dataTex(img.width, img.height, new Uint8Array(img.data)); // TextureManager decoded it again
    r.ctrl.setPreset('low');
    r.frame();
    expect(disc.map.image.data).toBe(baked.image.data);
    expect((r.debug.info()[SKYDETAIL_DEBUG_INFO] as { bakes: unknown[] }).bakes).toHaveLength(1);
    r.inst.uninstall();
  });

  it('an override turning skydetail off restores too; other effects keep running', async () => {
    const r = rig('low');
    const before = snapshot(r.dome.mats[0]);
    r.frame();
    r.ctrl.setEffects({ skydetail: false });
    expect(snapshot(r.dome.mats[0])).toEqual(before);
    r.frame(); // wanted is false: nothing is patched again
    expect(r.feature().patched).toEqual([]);
    await r.feature().idle();
    r.inst.uninstall();
  });
});

describe('skydetail: the sun', () => {
  it('swaps the sun map for the rebuilt bake (same size, same additive material) and Classic restores it exactly', async () => {
    const r = rig('classic', { sun: true });
    const m = r.sun!.material as SkyMat;
    const before = snapshot(m);
    const tr = [r.sun!.position.toArray(), r.sun!.scale.toArray()];
    r.ctrl.setPreset('low');
    r.frame();
    expect(r.feature().patched).toContain(m);
    expect(m.customProgramCacheKey()).toBe(before.key + SKYDETAIL_DISC_KEY);
    await r.feature().idle();
    r.frame();
    expect(m.map).not.toBe(before.map);
    expect([m.map.image.width, m.map.image.height, m.map.colorSpace]).toEqual([SUN_BAKE_SIZE, SUN_BAKE_SIZE, THREE.SRGBColorSpace]);
    expect(Buffer.from(m.map.image.data as Uint8Array).equals(Buffer.from(bakeSun(before.map.image as never).data))).toBe(true);
    expect([m.blending, m.blendSrc, m.blendDst, m.transparent, m.alphaTest]).toEqual([before.blending, before.blendSrc, before.blendDst, before.transparent, before.alphaTest]);
    expect([r.sun!.position.toArray(), r.sun!.scale.toArray()]).toEqual(tr); // no scale
    expect(r.feature().scaled).not.toContain(r.sun);
    r.ctrl.setPreset('classic');
    expect(snapshot(m)).toEqual(before);
    r.inst.uninstall();
  });

  it('first compile patched -> Classic -> on again: the sun program in use carries the patch uniforms', async () => {
    const draw = programSim();
    const r = rig('low', { sun: true });
    const m = r.sun!.material as SkyMat;
    r.frame();
    expect(draw(m).dwSkyOn).toBe(skyUniformsOf(m).dwSkyOn);
    r.ctrl.setPreset('classic');
    expect(draw(m).dwSkyOn).toBeUndefined();
    r.ctrl.setPreset('low');
    r.frame();
    const active = draw(m);
    expect(active.dwSkyOn).toBe(skyUniformsOf(m).dwSkyOn);
    r.debug.set(SKYDETAIL_DEBUG_PROBE, true);
    expect(active.dwSkyProbe.value).toBe(1);
    r.debug.set(SKYDETAIL_DEBUG_PROBE, false);
    await r.feature().idle();
    r.inst.uninstall();
  });

  it('a sun map without an RGBA8 image is reported and drawn retail', () => {
    const r = rig('low', { sun: true });
    const m = r.sun!.material as SkyMat;
    const bad = new THREE.DataTexture(new Float32Array(8 * 8 * 4) as never, 8, 8);
    m.map = bad;
    r.frame();
    const info = r.debug.info()[SKYDETAIL_DEBUG_INFO] as { error: string | null };
    expect(info.error).toMatch(/sun 0x01001348 map has no RGBA8 image/);
    expect(m.map).toBe(bad);
    r.inst.uninstall();
  });
});

describe('skydetail: gfx-ab rows', () => {
  it('the skydetail table is the base rows plus the sky-detail rows, with probe rows that must differ', () => {
    expect(EXPECT_TABLES.skydetail.map((t) => t.id)).toEqual(['base', 'skydetail']);
    const probes = SKYDETAIL_TABLE.rows.filter((row) => row.b === 'fx:skydetail-probe' && row.expect === 'differs');
    expect(probes.length).toBeGreaterThanOrEqual(2);
    expect(variantSpec('fx:skydetail-probe')).toEqual({ preset: 'high', effects: { ...NO_EFFECTS, skydetail: true }, debug: { skydetailProbe: true } });
  });
});
