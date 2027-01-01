/**
 * OBS.gtx960-context-lost — with KHR_parallel_shader_compile (Chrome, Safari) the cover warm uploaded every
 * texture of the new area in the frame that started its compiles. Production 2027-01-01: a GTX 960 lost the GPU
 * 1.4-5.9 s after a teleport three times, with 278-1131 textures made in the 2-3 s before. The uploads now go
 * through the sliced warm's job, WARM_UPLOAD_BYTES a frame at most, beside the links.
 *
 * The REAL RendererWarmup drives a REAL three.js WebGLRenderer on the stub context; what a frame uploads is read
 * at gl.texSubImage2D, so an upload made by a draw counts as much as one made by the warm.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import {
  RendererWarmup, WARM_UPLOAD_BYTES, WARM_UPLOAD_MIN_TEXTURE_BYTES, WARM_HEADINGS, WARM_PHASES, QUIET_MS, MAX_WAIT_MS,
  PARALLEL_COMPILE_EXT, textureUploadBytes,
} from '../packages/renderer/src/scene/RendererWarmup.js';
import { WARM_PHASES as BRIDGE_WARM_PHASES } from '../services/ws-tcp-bridge/src/clientWorld.js';
import { createStubRenderer } from './_harness/stubGl.js';

const PIXELS = new Map<number, Uint8Array>();
/** A DAT surface texture as TextureManager makes it: RGBA DataTexture, mip chain built by the GPU. */
function tex(size = 256): THREE.DataTexture {
  let data = PIXELS.get(size);
  if (!data) { data = new Uint8Array(size * size * 4); PIXELS.set(size, data); }
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.needsUpdate = true;
  return t;
}

const box = new THREE.BoxGeometry();
const mesh = (t: THREE.Texture): THREE.Mesh => {
  const m = new THREE.Mesh(box, new THREE.MeshBasicMaterial({ map: t }));
  m.frustumCulled = false; // every draw reaches every mesh, so a draw uploads whatever the warm left
  return m;
};

function harness(opts: { parallel?: boolean; textures?: THREE.Texture[] } = {}) {
  const { renderer, stub } = createStubRenderer(64, 64, { extensions: opts.parallel === false ? [] : [PARALLEL_COMPILE_EXT] });
  /** Level 0 bytes of each texture upload since the last frame() began. */
  let uploads: number[] = [];
  (stub.gl as unknown as Record<string, unknown>).texSubImage2D = (...a: unknown[]) => {
    const data = a[a.length - 1] as Uint8Array | null;
    // three.js fills its 1x1 empty textures at construction; only the scene's count here.
    if (data && data.byteLength > 4) uploads.push(data.byteLength);
  };
  // Each program has one active uniform, its `map` sampler, so a draw binds (and uploads) its texture as a real one does.
  const gl = stub.gl as unknown as Record<string, unknown>;
  const param = gl.getProgramParameter as (p: unknown, n: unknown) => unknown;
  gl.getProgramParameter = (p: unknown, n: unknown) => (n === gl.ACTIVE_UNIFORMS ? 1 : param(p, n));
  gl.getActiveUniform = () => ({ name: 'map', type: 0x8b5e /* SAMPLER_2D */, size: 1 });
  gl.getUniformLocation = () => ({});
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(55, 1, 0.1, 2000);
  const textures = opts.textures ?? Array.from({ length: 100 }, () => tex());
  for (const t of textures) scene.add(mesh(t));
  const env = { covered: true, version: 1, lost: false };
  const warm = new RendererWarmup(renderer, scene, camera, {
    isCovered: () => env.covered, isContextLost: () => env.lost, contentVersion: () => env.version, clock: () => now,
  });
  let now = 0;
  const frame = (ms = 16): number[] => { uploads = []; now += ms; warm.tick(now); return uploads; };
  const draw = (): number[] => { uploads = []; renderer.render(scene, camera); return uploads; };
  const start = (): number[] => { frame(); return frame(QUIET_MS); };
  return { renderer, scene, camera, textures, env, warm, frame, draw, start };
}

/** three.js's compileAsync polls its programs every 10 ms. */
const links = () => new Promise(res => setTimeout(res, 30));
const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
/** One 256² RGBA texture with its mip chain. */
const ONE = 256 * 256 * 4 * 4 / 3;
const PER_FRAME = Math.floor(WARM_UPLOAD_BYTES / ONE);

describe('OBS.gtx960-context-lost — a parallel-compile cover warm uploads a bounded amount a frame', () => {
  it('no frame passes WARM_UPLOAD_BYTES, every texture is up before the sweep, and the sweep\'s draws upload nothing', async () => {
    const h = harness();
    const perFrame = [h.start()];
    await links(); // the links are ready long before the textures are
    for (let i = 0; i < 200 && h.warm.phaseName === 'uploading'; i++) {
      expect(h.warm.stats.sweepRenders).toBe(0);
      perFrame.push(h.frame());
    }
    expect(perFrame.length).toBe(Math.ceil(100 / PER_FRAME));
    for (const f of perFrame) expect(sum(f) * 4 / 3).toBeLessThanOrEqual(WARM_UPLOAD_BYTES);
    expect(perFrame.flat().length).toBe(100);
    for (let i = 0; i < WARM_HEADINGS + 1; i++) expect(h.frame()).toEqual([]);
    expect(h.warm.stats.sweepRenders).toBe(WARM_HEADINGS + 1);
    expect(h.warm.busy).toBe(false);
  });

  it('the links start in the first frame, before the uploads, and the tunnel is never held', async () => {
    const h = harness();
    const order: string[] = [];
    const compile = h.renderer.compileAsync.bind(h.renderer), init = h.renderer.initTexture.bind(h.renderer);
    h.renderer.compileAsync = (s, c, t) => { order.push(s === h.scene ? 'compile' : 'set'); return compile(s, c, t); };
    h.renderer.initTexture = (t) => { order.push('texture'); init(t); };
    h.start();
    expect(order[0]).toBe('compile');
    expect(order.filter(o => o === 'compile')).toHaveLength(1);
    expect(order.filter(o => o === 'texture')).toHaveLength(PER_FRAME);
    for (let i = 0; i < 30; i++) { expect(h.warm.slicing).toBe(false); h.frame(); await links(); }
    expect(h.warm.busy).toBe(false);
  });

  it('small textures are bounded by count, and one over the budget still goes, alone', () => {
    const small = harness({ textures: Array.from({ length: 400 }, () => tex(8)) });
    expect(small.start()).toHaveLength(WARM_UPLOAD_BYTES / WARM_UPLOAD_MIN_TEXTURE_BYTES);
    const big = harness({ textures: [tex(2048), tex(2048), tex(8)] });
    expect(big.start()).toHaveLength(1);
    expect(big.frame()).toHaveLength(1);
    expect(big.frame()).toHaveLength(1);
  });

  it('a texture already on the GPU costs nothing: the next warm of the same world uploads and waits for none', async () => {
    const h = harness();
    h.start();
    await links();
    for (let i = 0; i < 60; i++) h.frame();
    expect(h.warm.busy).toBe(false);
    const extra = tex();
    h.scene.add(mesh(extra));
    h.env.version++;
    h.warm.requestWarm();
    h.frame();
    expect(h.frame(QUIET_MS)).toHaveLength(1); // the new one, in the warm's first frame
    expect(h.warm.phaseName).toBe('compiling');
    expect(h.warm.stats.texturesInitialized).toBe(101);
  });

  it('textureUploadBytes: the image, a third more for a GPU-built chain, its own chain as it is', () => {
    expect(textureUploadBytes(tex(256))).toBeCloseTo(ONE);
    const plain = tex(256);
    plain.generateMipmaps = false;
    expect(textureUploadBytes(plain)).toBe(256 * 256 * 4);
    plain.mipmaps = [{ data: new Uint8Array(300_000), width: 1, height: 1 }, { data: new Uint8Array(100_000), width: 1, height: 1 }] as never;
    expect(textureUploadBytes(plain)).toBe(400_000);
    expect(textureUploadBytes(tex(1))).toBe(WARM_UPLOAD_MIN_TEXTURE_BYTES);
  });
});

describe('OBS.gtx960-context-lost — what the bound could break', () => {
  it('the cover lifting mid-upload: the warm stops at once and the first draw uploads the rest, none missing', () => {
    const h = harness();
    const before = h.start().length;
    h.env.covered = false;
    expect(h.frame()).toEqual([]);
    expect(h.warm.busy).toBe(false);
    expect(h.draw()).toHaveLength(100 - before);
  });

  it('content that arrived during the uploads is uploaded within the budget before the sweep, not by its draws', async () => {
    const h = harness();
    h.start();
    for (let i = 0; i < 60; i++) h.scene.add(mesh(tex()));
    h.env.version++;
    await links();
    let total = 0;
    for (let i = 0; i < 200 && h.warm.stats.sweepRenders === 0; i++) {
      const f = h.frame();
      expect(sum(f) * 4 / 3).toBeLessThanOrEqual(WARM_UPLOAD_BYTES);
      total += f.length;
    }
    expect(total).toBe(160 - PER_FRAME);
  });

  it('content streaming in every frame never keeps the sweep away', async () => {
    const h = harness({ textures: [tex()] });
    h.frame();
    const tick = () => { h.scene.add(mesh(tex())); h.env.version++; h.frame(); };
    for (let t = 0; t <= MAX_WAIT_MS + 32; t += 16) tick();
    expect(h.warm.stats.coverWarms).toBe(1);
    await links();
    for (let i = 0; i < 20; i++) tick();
    expect(h.warm.stats.sweepRenders).toBe(WARM_HEADINGS + 1);
  });

  it('a texture disposed before its turn is not uploaded again; drawn later, it is', () => {
    const h = harness();
    h.start();
    const gone = h.textures[90];
    gone.dispose();
    let n = PER_FRAME;
    for (let i = 0; i < 30; i++) n += h.frame().length;
    expect(n).toBe(99);
    expect(h.renderer.info.memory.textures).toBe(99);
    expect(h.draw()).toHaveLength(1);
  });

  it('the context lost mid-upload: nothing more goes up; after a restore the warm starts over', async () => {
    const h = harness();
    h.start();
    h.env.lost = true;
    for (let i = 0; i < 5; i++) expect(h.frame()).toEqual([]);
    await links();
    expect(h.warm.busy).toBe(false);
    h.env.lost = false;
    expect(h.frame(QUIET_MS)).toHaveLength(PER_FRAME);
    expect(h.warm.stats.coverWarms).toBe(2);
    expect(h.warm.phaseName).toBe('uploading');
  });

  it('without the extension (Firefox) nothing changes: the clock is the only budget', () => {
    const h = harness({ parallel: false });
    expect(h.frame()).toHaveLength(100);
  });
});

describe('OBS.gtx960-context-lost — RendererWarmup.lossState, for the loss report', () => {
  it('names the phase the loss interrupted, though frames ran before the loss event, and the time since the warm started', () => {
    const h = harness();
    expect(h.warm.lossState).toEqual({ phase: 'idle', sinceStartMs: null });
    h.start();
    h.frame();
    h.env.lost = true;
    h.frame();
    h.frame();
    expect(h.warm.phaseName).toBe('idle');
    expect(h.warm.lossState).toEqual({ phase: 'uploading', sinceStartMs: 48 });
    h.env.lost = false;
    h.env.covered = false;
    h.frame();
    expect(h.warm.lossState).toEqual({ phase: 'idle', sinceStartMs: 64 });
  });

  it('the bridge knows every phase', () => { expect(BRIDGE_WARM_PHASES).toEqual(WARM_PHASES); });
});
