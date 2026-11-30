/**
 * DreamWeave perf: the worker-drawn tunnel over the REAL DATs (skips without
 * them, as every DAT test: dat/ in this checkout or ACJS_DAT_DIR).
 *
 * 1. recordPortalTunnelAssets reads exactly the files PortalSpaceRenderer's
 *    constructor reads, and the real constructor over the replay reads
 *    nothing outside the recording.
 * 2. A miss (a file left out, or a later prefs change needing the highres
 *    level) fails the worker loudly: `failed`, never a tunnel with a hole.
 * 3. Material parity: the tunnel built the main thread's way (main.ts's chain,
 *    today's PortalSpaceRenderer) and the worker's way (recorded bytes, a FRESH
 *    module graph with the mirrored render state applied) match mesh for mesh:
 *    material type and every parameter, defines, customProgramCacheKey(), the
 *    shaders and uniforms onBeforeCompile produces, texture bytes and samplers.
 *    vi.resetModules gives the "worker" its own RetailLighting /
 *    TextureSamplerPrefs / RenderScale, starting at their defaults, as a real
 *    worker's do. (three itself is an external node module and stays shared.)
 *
 * WebGL is a recording stub (tests/_harness/stubGl.ts).
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import * as THREE from 'three';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createStubGl } from './_harness/stubGl.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { PortalSpaceRenderer, PORTAL_SETUP_ID } from '../packages/renderer/src/effects/PortalSpaceRenderer.js';
import { installRetailFog } from '../packages/renderer/src/effects/RetailFog.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { pointLightRule, lightColourRule, setObjectAmbientScale, currentObjectAmbientScale } from '../packages/renderer/src/models/RetailLighting.js';
import { textureSamplerPrefs } from '../packages/renderer/src/models/TextureSamplerPrefs.js';
import { setRenderAdaptConfig } from '../packages/renderer/src/scene/RenderScale.js';
import { recordPortalTunnelAssets } from '../packages/renderer/src/dreamweave/perf/PortalTunnelAssets.js';
import { RecordingDatSource, ReplayDatSource, type ReplayMiss } from '../packages/renderer/src/dreamweave/perf/RecordedDatSource.js';
import { captureTunnelRenderState, type TunnelRenderState } from '../packages/renderer/src/dreamweave/perf/PortalTunnelState.js';
import type { PortalTunnelAssets } from '../packages/renderer/src/dreamweave/perf/PortalTunnelAssets.js';
import type { MainToWorker, WorkerToMain } from '../packages/renderer/src/dreamweave/perf/PortalTunnelProtocol.js';

const HAS_PORTAL = existsSync(DAT_PATHS.portal);
const HAS_HIGHRES = existsSync(DAT_PATHS.highres);

let portal: DatDatabase;
let highRes: DatDatabase | null;

beforeAll(() => {
  if (!HAS_PORTAL) return;
  portal = openDat(DAT_PATHS.portal);
  highRes = HAS_HIGHRES ? openDat(DAT_PATHS.highres) : null;
  installRetailFog(); // main.ts does, before any program compiles
});

/** The main thread's tunnel: main.ts's interface chain and today's constructor, on a stub context. */
function mainThreadTunnel(p: DatDatabase, h: DatDatabase | null): PortalSpaceRenderer {
  const uiTextureManager = new TextureManager(p, 2048, 4096, h);
  const smr = new SetupModelRenderer(p, new ModelRenderer(p, new MaterialFactory(p, uiTextureManager)));
  return new PortalSpaceRenderer(800, 600, smr, p, 90, { canvas: createStubGl(800, 600).canvas, pixelRatio: 1, updateStyle: false });
}

const sortIds = (ids: Iterable<number>): number[] => [...ids].sort((a, b) => a - b);

describe.skipIf(!HAS_PORTAL)('worker tunnel over the real DATs: recording and replay', () => {
  it('the tunnel GfxObj has no degrade chain (the world\'s DegradeLod, which the shared renderer carries, never swaps it)', () => {
    const setup = new SetupModel(new DatReader(portal.getFileData(PORTAL_SETUP_ID)!));
    for (const id of new Set(setup.parts)) {
      expect(new GfxObj(new DatReader(portal.getFileData(id)!)).didDegrade, `GfxObj 0x${id.toString(16)}`).toBe(0);
    }
  });

  it('records exactly the files PortalSpaceRenderer\'s constructor reads', () => {
    const rec = recordPortalTunnelAssets(portal, highRes);
    expect(rec.complete, rec.reason ?? '').toBe(true);
    expect(rec.anim?.partFrames.length).toBe(120);
    // The real constructor over plain recording wrappers (no replay): what does it read?
    const p = new RecordingDatSource(portal);
    const h = highRes ? new RecordingDatSource(highRes) : null;
    mainThreadTunnel(p.db, h?.db ?? null);
    const recorded = { files: sortIds(rec.assets.portal.files.map(([id]) => id)), has: sortIds(rec.assets.portal.has.map(([id]) => id)) };
    const real = p.recording();
    expect(recorded).toEqual({ files: sortIds(real.files.map(([id]) => id)), has: sortIds(real.has.map(([id]) => id)) });
    expect(sortIds((rec.assets.highRes?.files ?? []).map(([id]) => id))).toEqual(sortIds((h?.recording().files ?? []).map(([id]) => id)));
    expect(recorded.files.length).toBeGreaterThan(5);
  });

  it('the real constructor over the replay reads nothing outside the recording', () => {
    const rec = recordPortalTunnelAssets(portal, highRes);
    const misses: ReplayMiss[] = [];
    const assets = structuredClone(rec.assets);
    const p = new ReplayDatSource(assets.portal, (m) => misses.push(m));
    const h = assets.highRes ? new ReplayDatSource(assets.highRes, (m) => misses.push(m)) : null;
    const r = mainThreadTunnel(p.db, h?.db ?? null);
    r.render();
    expect(misses).toEqual([]);
    expect(r.incomplete).toBe(false);
    let meshes = 0;
    (r as unknown as { scene: THREE.Scene }).scene.traverse((o) => { if ((o as THREE.Mesh).isMesh) meshes++; });
    expect(meshes).toBeGreaterThan(0);
  });
});

/** The worker's side of the module graph, imported fresh after vi.resetModules. */
async function freshWorkerGraph() {
  vi.resetModules();
  return {
    state: await import('../packages/renderer/src/dreamweave/perf/PortalTunnelState.js'),
    assets: await import('../packages/renderer/src/dreamweave/perf/PortalTunnelAssets.js'),
    replay: await import('../packages/renderer/src/dreamweave/perf/RecordedDatSource.js'),
    core: await import('../packages/renderer/src/dreamweave/perf/PortalTunnelWorkerCore.js'),
    psr: await import('../packages/renderer/src/effects/PortalSpaceRenderer.js'),
    fog: await import('../packages/renderer/src/effects/RetailFog.js'),
    lighting: await import('../packages/renderer/src/models/RetailLighting.js'),
    sampler: await import('../packages/renderer/src/models/TextureSamplerPrefs.js'),
    scale: await import('../packages/renderer/src/scene/RenderScale.js'),
    entry: await import('../packages/renderer/src/dreamweave/perf/portalTunnelWorkerEnv.js'),
  };
}
type WorkerGraph = Awaited<ReturnType<typeof freshWorkerGraph>>;

/**
 * The worker as portalTunnel.worker.ts starts it (startTunnelWorker on a fake
 * scope, in the fresh graph), sent init + assets over its message handler.
 */
function startWorker(W: WorkerGraph, state: TunnelRenderState, assets: PortalTunnelAssets) {
  const out: WorkerToMain[] = [];
  const scope = {
    postMessage: (m: WorkerToMain) => { out.push(m); },
    onmessage: null as ((e: MessageEvent<MainToWorker>) => void) | null,
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {}, close: () => {},
  };
  const core = W.entry.startTunnelWorker(scope);
  const send = (msg: MainToWorker): void => scope.onmessage!({ data: msg } as MessageEvent<MainToWorker>);
  send({ type: 'init', canvas: createStubGl(800, 600).canvas as unknown as OffscreenCanvas, mainTimeOrigin: 0, cssW: 800, cssH: 600, dpr: 1, state });
  send({ type: 'assets', assets });
  return { core, out, send };
}

/** The pinned main-clock time both tunnels draw at (animation frame 0, no roll, no fade). */
const AT_MS = 5000;
const STILL = { state: 3, transitionStart: 0, gameVDist: 1, rotStart: 0, rotDuration: 0, rotStartAngle: 0, rotEndAngle: 0 } as const;

/** The worker's tunnel after a pinned begin and its first view, as the proxy sends them. */
function workerTunnel(W: WorkerGraph, state: TunnelRenderState, assets: PortalTunnelAssets, ambient: number): { r: PortalSpaceRenderer; out: WorkerToMain[] } {
  const { core, out, send } = startWorker(W, state, assets);
  send({ type: 'begin', animStartMs: AT_MS, gameFovDeg: 90, ambientScaleAtMount: ambient, cssW: 800, cssH: 600, clock: { kind: 'pinned', ms: AT_MS } });
  send({ type: 'view', nowMs: AT_MS, snapshot: STILL, frame: { rollDeg: 0, viewDistanceRatio: null }, ambientScale: ambient });
  return { r: core.drawTarget as unknown as PortalSpaceRenderer, out };
}

const hash = (data: ArrayBufferView | null | undefined): string | null =>
  data ? createHash('sha1').update(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)).digest('hex') : null;

function texSig(t: THREE.Texture | null | undefined): unknown {
  if (!t) return null;
  const img = t.image as { data?: Uint8Array; width?: number; height?: number } | null;
  return {
    hash: hash(img?.data), w: img?.width, h: img?.height, format: t.format, type: t.type, colorSpace: t.colorSpace,
    minFilter: t.minFilter, magFilter: t.magFilter, anisotropy: t.anisotropy, generateMipmaps: t.generateMipmaps,
    wrapS: t.wrapS, wrapT: t.wrapT, flipY: t.flipY, repeat: t.repeat.toArray(), offset: t.offset.toArray(),
    premultiplyAlpha: t.premultiplyAlpha, unpackAlignment: t.unpackAlignment, version: t.version,
  };
}

function valueSig(v: unknown): unknown {
  if (v === null || v === undefined || typeof v !== 'object') return v;
  if ((v as THREE.Texture).isTexture) return texSig(v as THREE.Texture);
  if ((v as THREE.Color).isColor) return ['color', (v as THREE.Color).getHexString()];
  if (typeof (v as { toArray?: unknown }).toArray === 'function') return (v as { toArray(): number[] }).toArray();
  if (Array.isArray(v)) return v.map(valueSig);
  if (ArrayBuffer.isView(v)) return hash(v);
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, valueSig(x)]));
}

const SHADER_OF: Record<string, string> = { MeshLambertMaterial: 'lambert', MeshBasicMaterial: 'basic', MeshPhongMaterial: 'phong' };
const SKIP = new Set(['uuid', 'id', '_listeners', 'version', 'onBeforeCompile', 'customProgramCacheKey', 'onBeforeRender', 'onBuild', '_alphaTest']);

function materialSig(m: THREE.Material): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(m).sort()) {
    if (SKIP.has(k)) continue;
    const v = (m as unknown as Record<string, unknown>)[k];
    if (typeof v === 'function') continue;
    out[k] = valueSig(v);
  }
  out.alphaTest = m.alphaTest;
  out.cacheKey = m.customProgramCacheKey();
  const lib = THREE.ShaderLib[SHADER_OF[m.type] as keyof typeof THREE.ShaderLib];
  expect(lib, m.type).toBeDefined();
  const shader = {
    uniforms: THREE.UniformsUtils.clone(lib.uniforms), vertexShader: lib.vertexShader, fragmentShader: lib.fragmentShader, defines: {},
  } as unknown as THREE.WebGLProgramParametersWithUniforms;
  m.onBeforeCompile(shader, null as unknown as THREE.WebGLRenderer);
  out.vertexShader = shader.vertexShader;
  out.fragmentShader = shader.fragmentShader;
  out.uniforms = Object.fromEntries(Object.entries(shader.uniforms).sort(([a], [b]) => a.localeCompare(b)).map(([k, u]) => [k, valueSig(u.value)]));
  return out;
}

function sceneSig(r: PortalSpaceRenderer): unknown[] {
  const rows: unknown[] = [];
  const scene = (r as unknown as { scene: THREE.Scene }).scene;
  scene.traverse((o) => {
    const light = o as THREE.Light;
    if (light.isLight) { rows.push({ light: o.type, intensity: light.intensity, color: light.color.getHexString(), pos: o.position.toArray() }); return; }
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) { rows.push({ node: o.type, name: o.name, matrix: o.matrix.toArray() }); return; }
    const geo = Object.fromEntries(Object.entries(mesh.geometry.attributes).map(([k, a]) => [k, hash((a as THREE.BufferAttribute).array as ArrayBufferView)]));
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    rows.push({ mesh: mesh.name, matrix: mesh.matrix.toArray(), userData: JSON.stringify(mesh.userData), geo, index: hash(mesh.geometry.index?.array as ArrayBufferView | undefined), groups: mesh.geometry.groups, materials: mats.map(materialSig) });
  });
  const cam = (r as unknown as { camera: THREE.PerspectiveCamera }).camera;
  rows.push({ camera: cam.projectionMatrix.toArray(), fov: cam.fov });
  return rows;
}

interface ParityCase {
  name: string;
  needsHighRes: boolean;
  set(): void;
}

const CASES: ParityCase[] = [
  {
    name: 'end of retail, Very High environment detail with client_highres.dat, anisotropic x8, software adapt',
    needsHighRes: true,
    set() {
      setRenderAdaptConfig({ dynamic: true, software: true });
      textureSamplerPrefs.set({ textureFiltering: 3, environmentTextureDetail: 0, landscapeTextureDetail: 1 });
      textureSamplerPrefs.setMaxAnisotropy(8);
      textureSamplerPrefs.setHighResMounted(true);
      setObjectAmbientScale(1.37);
    },
  },
  {
    name: '1999 rules: software point lights, white lights, bilinear no mips, the era\'s environment shifts',
    needsHighRes: false,
    set() {
      pointLightRule.value = 'software1999';
      lightColourRule.value = 'intensityOnly';
      textureSamplerPrefs.setSamplingRule('bilinearNoMips');
      textureSamplerPrefs.setEnvironmentShifts({ values: [4, 3, 2, 1], shifts: [0, 1, 2, 4] });
      textureSamplerPrefs.set({ textureFiltering: 0, environmentTextureDetail: 1, landscapeTextureDetail: 4 });
      setObjectAmbientScale(0.62);
    },
  },
];

describe.skipIf(!HAS_PORTAL)('worker tunnel over the real DATs: material parity with the main thread', () => {
  for (const c of CASES) {
    it.skipIf(c.needsHighRes && !HAS_HIGHRES)(c.name, async () => {
      c.set();
      const main = mainThreadTunnel(portal, c.needsHighRes ? highRes : null);
      const ambient = currentObjectAmbientScale();
      const state = structuredClone(captureTunnelRenderState());
      const assets = structuredClone(recordPortalTunnelAssets(portal, c.needsHighRes ? highRes : null).assets);
      if (c.needsHighRes) expect(assets.highRes!.files.some(([, b]) => b !== null)).toBe(true); // the highres level was read
      const W = await freshWorkerGraph();
      // The worker's modules start at their defaults: without the mirror they would differ.
      expect(W.lighting.pointLightRule).not.toBe(pointLightRule);
      expect(W.lighting.pointLightRule.value).toBe('d3d');
      expect(W.sampler.textureSamplerPrefs.values).toEqual({ textureFiltering: 1, landscapeTextureDetail: 2, environmentTextureDetail: 1 });
      expect(W.lighting.currentObjectAmbientScale()).toBe(1);
      const { r: worker, out } = workerTunnel(W, state, assets, ambient);
      expect(out).toEqual([{ type: 'ready' }]); // no miss, no failure: the warm draw and the first view drew
      expect(W.state.captureTunnelRenderState()).toEqual(state);
      expect(W.lighting.currentObjectAmbientScale()).toBe(ambient);
      // The main thread's tunnel at the same pinned time.
      main.clock = () => AT_MS;
      main.startAnimation(AT_MS);
      main.setView(0, null);
      main.render();
      const a = sceneSig(main);
      const b = sceneSig(worker);
      expect(a.length).toBeGreaterThan(4);
      for (let i = 0; i < Math.max(a.length, b.length); i++) expect(b[i], `scene node ${i}`).toEqual(a[i]);
    });
  }
});

describe.skipIf(!HAS_PORTAL)('worker tunnel over the real DATs: a miss fails loudly', () => {
  async function runCore(assets: PortalTunnelAssets, state: TunnelRenderState) {
    const W = await freshWorkerGraph();
    const { out, send } = startWorker(W, state, assets);
    return { out, send };
  }

  it('a file left out of the recording: failed at build, never ready', async () => {
    const rec = recordPortalTunnelAssets(portal, null);
    const assets = structuredClone(rec.assets);
    const dropped = assets.portal.files.findIndex(([id]) => (id >>> 24) === 0x06);
    expect(dropped).toBeGreaterThanOrEqual(0);
    const [id] = assets.portal.files.splice(dropped, 1)[0];
    const { out } = await runCore(assets, structuredClone(captureTunnelRenderState()));
    expect(out.map((m) => m.type)).toEqual(['failed']);
    expect((out[0] as { reason: string }).reason).toContain(`0x${id.toString(16).padStart(8, '0')}`);
  });

  it.skipIf(!HAS_HIGHRES)('a later switch to Very High needs highres bytes the recording lacks: failed, not a silent lower level', async () => {
    textureSamplerPrefs.set({ environmentTextureDetail: 2 });
    textureSamplerPrefs.setHighResMounted(false);
    const state = structuredClone(captureTunnelRenderState());
    const rec = recordPortalTunnelAssets(portal, highRes);
    const { send, out } = await runCore(structuredClone(rec.assets), state);
    expect(out).toEqual([{ type: 'ready' }]);
    send({ type: 'prefs', sampler: { ...state.sampler, environmentTextureDetail: 0, highResMounted: true } });
    expect(out.map((m) => m.type)).toEqual(['ready', 'failed']);
    expect((out[1] as { reason: string }).reason).toMatch(/^asset miss: /);
  });
});
