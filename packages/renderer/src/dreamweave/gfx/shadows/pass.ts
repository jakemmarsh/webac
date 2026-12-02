/**
 * Enhanced Graphics Phase 4: the caster pass (gfx-wave-c-plan.md 3.1, option A).
 *
 * Two private DirectionalLights, never added to the scene, each with its own DirectionalLightShadow. Once per
 * Enhanced frame (the frame hook's `before`, ahead of the world draw) three's own caster renderer draws their
 * maps: `shadowMap.enabled` is true only for that call. The world draw then sees no shadow-casting light and
 * `enabled = false`, so no retail program is re-keyed, and the indoor view's several `render()` calls never
 * redraw a map (three's per-render shadow call returns at once while disabled).
 *
 * three r186 can only run its caster renderer inside a `render()` call (renderBufferDirect reads the render
 * state `render()` pushes; called bare it dereferences null), so the maps are drawn from the `onAfterRender` of
 * an empty private carrier scene, rendered into a private 1x1 target with autoClear off: nothing of the
 * carrier is drawn and the caller's target is never touched.
 *
 * Renderer state restored inside the same call: the render target, autoClear, the clear colour and alpha (three
 * sets white and never restores it), `shadowMap.enabled`. `shadowMap.type` is never written (it stays three's
 * PCF default), so three's recompile-every-material traversal never runs.
 *
 * Cadence: the near cascade renders every frame; the far one every SH_FAR_EVERY frames, and at once after
 * enabling, a map (re)allocation or a sun-step change. Each cascade keeps the matrix it was rendered with; the
 * receiver's uniform is that matrix times this frame's camera.matrixWorld (the receiver works in view space).
 */
import * as THREE from 'three';
import type { GfxFrameContext } from '../GfxPipeline.js';
import {
  SH_BLEND_BAND_M, SH_DEPTH_BIAS_M, SH_FAR_END_M, SH_FAR_EVERY, SH_FREE_AFTER_MS, SH_MAP_SIZE, SH_NEAR_SPLIT_M,
  SH_NORMAL_OFFSET_TEXELS, SH_PULLBACK_M, SH_SUN_STEP_DEG,
} from './constants.js';
import { hideNearOnly, showNearOnly } from './casters.js';
import {
  fitCascade, lightBasis, newCascadeFit, quantizeSunDir, shadowsActive, shadowStrength, sliceSphere,
  type CascadeFit, type LightBasis, type SliceSphere,
} from './cascade.js';

/** The renderer surface the pass uses (structural, so tests pass a stub). */
export type ShadowRenderer = Pick<THREE.WebGLRenderer,
  'shadowMap' | 'info' | 'getRenderTarget' | 'setRenderTarget' | 'render' | 'getClearColor' | 'getClearAlpha' | 'setClearColor'
> & { autoClear: boolean };

/** The receiver's uniforms (prefix dwSh). Exported for the step and tests. */
export interface ShadowUniforms {
  dwShOn: THREE.IUniform<number>;
  dwShStrength: THREE.IUniform<number>;
  dwShMat: THREE.IUniform<THREE.Matrix4[]>;
  dwShSunView: THREE.IUniform<THREE.Vector3>;
  /** Normal offset (m) per cascade. */
  dwShOffset: THREE.IUniform<THREE.Vector2>;
  /** Depth bias (map depth units) per cascade. */
  dwShBias: THREE.IUniform<THREE.Vector2>;
  /** One texel in map uv per cascade. */
  dwShTexel: THREE.IUniform<THREE.Vector2>;
  /** x: the split depth, y: the blend band, z: the far cascade's end (m, view depth). */
  dwShSplit: THREE.IUniform<THREE.Vector3>;
  dwShMap0: THREE.IUniform<THREE.Texture>;
  dwShMap1: THREE.IUniform<THREE.Texture>;
}

/** Per-cascade report (`gfxDebug.info().shadows`). */
export interface CascadeReport { size: number; calls: number; triangles: number; renders: number; lastFrame: number }

export interface ShadowReport {
  active: boolean;
  strength: number;
  allocated: boolean;
  near: CascadeReport;
  far: CascadeReport;
}

class Cascade {
  readonly light = new THREE.DirectionalLight();
  readonly shadow: THREE.DirectionalLightShadow;
  readonly fit: CascadeFit = newCascadeFit();
  /** The world-to-map matrix the map was last rendered with (valid while `rendered`). */
  readonly stored = new THREE.Matrix4();
  rendered = false;
  /** Mutated in place per render (no per-frame allocation). */
  readonly report: CascadeReport;
  /** The one-light array shadowMap.render takes, reused every render. */
  readonly lights: THREE.Light[];

  constructor(readonly size: number, name: string) {
    this.light.name = `dwShadow.${name}`;
    this.light.castShadow = true;
    this.shadow = this.light.shadow;
    this.shadow.mapSize.set(size, size);
    this.shadow.autoUpdate = true;
    this.report = { size, calls: 0, triangles: 0, renders: 0, lastFrame: 0 };
    this.lights = [this.light];
  }

  /** Point the private light and its ortho camera at this frame's fit. */
  place(basis: LightBasis): void {
    const f = this.fit, cam = this.shadow.camera;
    if (cam.right !== f.radius || cam.far !== f.depthRange || cam.near !== 0) {
      cam.left = -f.radius; cam.right = f.radius; cam.top = f.radius; cam.bottom = -f.radius;
      cam.near = 0; cam.far = f.depthRange;
      cam.updateProjectionMatrix();
    }
    cam.up.copy(basis.u);
    this.light.position.copy(f.eye);
    this.light.target.position.copy(f.center);
    this.light.updateMatrixWorld();
    this.light.target.updateMatrixWorld();
  }

  get map(): THREE.DepthTexture | null { return this.shadow.map?.depthTexture as THREE.DepthTexture | null ?? null; }

  free(): void {
    const m = this.shadow.map;
    if (m) {
      m.depthTexture?.dispose();
      m.depthTexture = null;
      m.dispose();
      this.shadow.map = null;
    }
    this.rendered = false;
  }
}

/** The 1x1 depth texture bound whenever a map is unallocated (a null shadow sampler blacked the spike's world at night). */
export function createPlaceholderDepth(): THREE.DepthTexture {
  const t = new THREE.DepthTexture(1, 1, THREE.UnsignedIntType);
  t.format = THREE.DepthFormat;
  t.compareFunction = THREE.LessEqualCompare;
  t.name = 'dwShadow.placeholder';
  // three uploads a texture only once its version is above 0 (WebGLTextures.setTexture2D); a fresh DepthTexture is
  // version 0, so without this it never gets storage, the shadow sampler binds nothing, and every draw of a program
  // carrying the receiver fails with GL_INVALID_OPERATION (GPU, 2026-12-01: the midnight and dungeon captures).
  t.needsUpdate = true;
  return t;
}

export interface ShadowFrameOptions {
  /** Milliseconds now (tests inject a clock). */
  now?: () => number;
  sizes?: { near: number; far: number };
  farEvery?: number;
}

export class ShadowFrame {
  readonly uniforms: ShadowUniforms;
  readonly placeholder = createPlaceholderDepth();
  private readonly near: Cascade;
  private readonly far: Cascade;
  private readonly carrier = new THREE.Scene();
  private target: THREE.WebGLRenderTarget | null = null;
  private readonly basis: LightBasis = lightBasis(new THREE.Vector3(0, 1, 0));
  private readonly sunQ = new THREE.Vector3();
  private readonly sunRaw = new THREE.Vector3();
  private sunKey = Number.NaN;
  private readonly clearColor = new THREE.Color();
  private readonly now: () => number;
  private readonly farEvery: number;
  /** Gate state for the frame last decided. */
  private gateFrame = -1;
  private gateOn = false;
  private strength = 0;
  /** Frames since the far cascade last rendered (forced to render when >= farEvery). */
  private farAge = Infinity;
  /** When the effect turned off (ms), or null while on. */
  private offSince: number | null = null;
  /** fov, aspect, near and far end the spheres were fitted for (NaN: never). */
  private readonly sphereFor = [Number.NaN, Number.NaN, Number.NaN, Number.NaN];
  private nearSphere: SliceSphere = { centerDepth: 0, radius: 0 };
  private farSphere: SliceSphere = { centerDepth: 0, radius: 0 };
  private farEnd = SH_FAR_END_M;
  /** What the carrier's onAfterRender draws this time (one record, reused; `active` only during the carrier render). */
  private readonly pending: { active: boolean; scene: THREE.Scene | null; camera: THREE.Camera | null; renderer: ShadowRenderer | null; frame: number; far: boolean } =
    { active: false, scene: null, camera: null, renderer: null, frame: 0, far: false };
  /**
   * An error thrown by the caster renderer inside the carrier's onAfterRender. It is caught there, so three's
   * render() still pops its render-state and render-list stacks, and rethrown once render() has returned.
   */
  private drawError: { err: unknown } | null = null;
  /** How many carrier renders ran (tests: once per frame). */
  passes = 0;

  constructor(opts: ShadowFrameOptions = {}) {
    const sizes = opts.sizes ?? SH_MAP_SIZE;
    this.near = new Cascade(sizes.near, 'near');
    this.far = new Cascade(sizes.far, 'far');
    this.now = opts.now ?? (() => performance.now());
    this.farEvery = Math.max(1, Math.floor(opts.farEvery ?? SH_FAR_EVERY));
    this.uniforms = {
      dwShOn: { value: 0 },
      dwShStrength: { value: 0 },
      dwShMat: { value: [new THREE.Matrix4(), new THREE.Matrix4()] },
      dwShSunView: { value: new THREE.Vector3(0, 1, 0) },
      dwShOffset: { value: new THREE.Vector2() },
      dwShBias: { value: new THREE.Vector2() },
      dwShTexel: { value: new THREE.Vector2(1 / sizes.near, 1 / sizes.far) },
      dwShSplit: { value: new THREE.Vector3(SH_NEAR_SPLIT_M, SH_BLEND_BAND_M, SH_FAR_END_M) },
      dwShMap0: { value: this.placeholder },
      dwShMap1: { value: this.placeholder },
    };
    this.carrier.name = 'dwShadow.carrier';
    this.carrier.matrixWorldAutoUpdate = false;
    this.carrier.onAfterRender = () => this.drawMaps();
  }

  /** Whether a map is allocated. */
  get allocated(): boolean { return this.near.shadow.map !== null || this.far.shadow.map !== null; }

  /**
   * This frame's gate (idempotent by ctx.frame): the effect is on, the viewer is outdoors, the camera is a
   * perspective camera, and the strength (dusk fade) is above 0. The receiver's `needsDirect` and the frame hook
   * both ask; the first decides.
   */
  gate(ctx: GfxFrameContext): boolean {
    if (ctx.frame === this.gateFrame) return this.gateOn;
    this.gateFrame = ctx.frame;
    const sun = ctx.env.sun();
    let strength = 0;
    if (sun && ctx.effects.shadows) {
      this.sunRaw.subVectors(sun.position, sun.target.position);
      if (this.sunRaw.lengthSq() > 0) {
        this.sunRaw.normalize();
        strength = shadowStrength(this.sunRaw.y, sun.intensity);
      }
    }
    const persp = (ctx.camera as THREE.PerspectiveCamera).isPerspectiveCamera === true;
    this.strength = strength;
    this.gateOn = persp && shadowsActive(ctx.effects.shadows, ctx.env.sealedInterior(), strength);
    return this.gateOn;
  }

  /**
   * The frame hook's `before`: free the maps after the debounce, and, when the gate is on, draw this frame's
   * cascades and set the receiver's uniforms. `dwShOn` becomes 1 only after the maps are drawn, so a throw
   * leaves the receiver off.
   */
  render(ctx: GfxFrameContext): void {
    this.uniforms.dwShOn.value = 0;
    this.tickFree(ctx.effects.shadows);
    if (!this.gate(ctx)) { this.farAge = Infinity; return; }
    const renderer = ctx.renderer as unknown as ShadowRenderer;
    const camera = ctx.camera as THREE.PerspectiveCamera;
    camera.updateMatrixWorld();
    ctx.env.playerRoot()?.updateWorldMatrix(true, true);

    const key = quantizeSunDir(this.sunRaw, SH_SUN_STEP_DEG, this.sunQ);
    if (key !== this.sunKey) { this.sunKey = key; lightBasis(this.sunQ, this.basis); this.farAge = Infinity; }
    this.fitSpheres(camera);
    fitCascade(camera.matrixWorld, this.nearSphere, this.basis, this.near.size, SH_PULLBACK_M, this.near.fit);
    this.near.place(this.basis);
    const far = this.farAge + 1 >= this.farEvery || !this.far.rendered || this.far.shadow.map === null;
    if (far) {
      fitCascade(camera.matrixWorld, this.farSphere, this.basis, this.far.size, SH_PULLBACK_M, this.far.fit);
      this.far.place(this.basis);
    }

    const pend = this.pending;
    pend.active = true; pend.scene = ctx.scene; pend.camera = camera; pend.renderer = renderer; pend.frame = ctx.frame; pend.far = far;
    this.drawError = null;
    const sm = renderer.shadowMap;
    const prevTarget = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    const prevEnabled = sm.enabled;
    renderer.getClearColor(this.clearColor);
    const prevAlpha = renderer.getClearAlpha();
    try {
      this.target ??= new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false });
      sm.enabled = true;
      renderer.autoClear = false;
      renderer.setRenderTarget(this.target);
      this.passes++;
      renderer.render(this.carrier, camera);
      const failed = this.takeDrawError();
      if (failed) throw failed.err;
    } finally {
      pend.active = false; pend.scene = null; pend.camera = null; pend.renderer = null;
      sm.enabled = prevEnabled;
      renderer.autoClear = prevAutoClear;
      renderer.setRenderTarget(prevTarget);
      renderer.setClearColor(this.clearColor, prevAlpha);
    }
    this.farAge = far ? 0 : this.farAge + 1;
    if (!this.near.rendered || !this.far.rendered) return;
    this.writeUniforms(camera);
  }

  /** The error drawMaps caught during the last carrier render, cleared. */
  private takeDrawError(): { err: unknown } | null {
    const e = this.drawError;
    this.drawError = null;
    return e;
  }

  /** The carrier's onAfterRender: inside three's render(), so its caster renderer has a render state. */
  private drawMaps(): void {
    const p = this.pending;
    if (!p.active) return;
    try {
      this.drawCascade(this.near);
      if (p.far) {
        hideNearOnly();
        try { this.drawCascade(this.far); } finally { showNearOnly(); }
      }
    } catch (err) {
      this.drawError = { err };
    }
  }

  private drawCascade(c: Cascade): void {
    const p = this.pending;
    const r = p.renderer!;
    const info = r.info.render;
    const calls = info.calls, tris = info.triangles;
    c.shadow.needsUpdate = true;
    r.shadowMap.render(c.lights, p.scene!, p.camera!);
    c.stored.copy(c.shadow.matrix);
    c.rendered = true;
    const rep = c.report;
    rep.calls = info.calls - calls; rep.triangles = info.triangles - tris; rep.renders++; rep.lastFrame = p.frame;
  }

  /** The slice spheres: recomputed only when the field of view, aspect or far plane change. */
  private fitSpheres(camera: THREE.PerspectiveCamera): void {
    const farEnd = Math.min(SH_FAR_END_M, camera.far);
    const k = this.sphereFor;
    if (k[0] === camera.fov && k[1] === camera.aspect && k[2] === camera.near && k[3] === farEnd) return;
    k[0] = camera.fov; k[1] = camera.aspect; k[2] = camera.near; k[3] = farEnd;
    this.farEnd = farEnd;
    const split = Math.min(SH_NEAR_SPLIT_M, farEnd);
    this.nearSphere = sliceSphere(camera.fov, camera.aspect, camera.near, split);
    this.farSphere = sliceSphere(camera.fov, camera.aspect, Math.max(camera.near, split - SH_BLEND_BAND_M), farEnd);
    this.farAge = Infinity;
  }

  private writeUniforms(camera: THREE.Camera): void {
    const u = this.uniforms;
    u.dwShMat.value[0].multiplyMatrices(this.near.stored, camera.matrixWorld);
    u.dwShMat.value[1].multiplyMatrices(this.far.stored, camera.matrixWorld);
    u.dwShSunView.value.copy(this.sunQ).transformDirection(camera.matrixWorldInverse);
    u.dwShOffset.value.set(this.near.fit.texel * SH_NORMAL_OFFSET_TEXELS, this.far.fit.texel * SH_NORMAL_OFFSET_TEXELS);
    u.dwShBias.value.set(SH_DEPTH_BIAS_M / this.near.fit.depthRange, SH_DEPTH_BIAS_M / this.far.fit.depthRange);
    u.dwShTexel.value.set(1 / this.near.size, 1 / this.far.size);
    u.dwShSplit.value.set(Math.min(SH_NEAR_SPLIT_M, this.farEnd), SH_BLEND_BAND_M, this.farEnd);
    u.dwShMap0.value = this.near.map ?? this.placeholder;
    u.dwShMap1.value = this.far.map ?? this.placeholder;
    u.dwShStrength.value = this.strength;
    u.dwShOn.value = 1;
  }

  /** The frame hook's `after`: the receiver is off outside the Enhanced frame (the portal-space renderer). */
  endFrame(): void {
    this.uniforms.dwShOn.value = 0;
  }

  /** Free the maps SH_FREE_AFTER_MS after the effect turned off. */
  private tickFree(effectOn: boolean): void {
    if (effectOn) { this.offSince = null; return; }
    const t = this.now();
    if (this.offSince === null) { this.offSince = t; return; }
    if (this.allocated && t - this.offSince >= SH_FREE_AFTER_MS) this.free();
  }

  /** Free both maps and the carrier target now; the placeholder stays bound. */
  free(): void {
    this.near.free();
    this.far.free();
    this.target?.dispose();
    this.target = null;
    this.farAge = Infinity;
    this.uniforms.dwShOn.value = 0;
    this.uniforms.dwShMap0.value = this.placeholder;
    this.uniforms.dwShMap1.value = this.placeholder;
  }

  /** `gfxDebug.info().shadows`. */
  report(): ShadowReport {
    return { active: this.gateOn, strength: this.strength, allocated: this.allocated, near: { ...this.near.report }, far: { ...this.far.report } };
  }

  /** Tests: the private lights and their stored matrices. */
  get cascades(): { near: { light: THREE.DirectionalLight; stored: THREE.Matrix4; fit: CascadeFit }; far: { light: THREE.DirectionalLight; stored: THREE.Matrix4; fit: CascadeFit } } {
    return { near: this.near, far: this.far };
  }
}
