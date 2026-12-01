/**
 * Enhanced Graphics - the off-screen frame pipeline (Phase 0 plumbing).
 *
 * With a non-classic preset active, `renderFrame` redirects the world's own draw (one ordinary pass,
 * or the indoor view's several passes: SceneManager hands over whichever closure it would run) into
 * an off-screen scene target, runs the registered effect passes in order, and composites the result
 * to the canvas through one full-screen draw. With no passes registered (Phase 0) the composite is a
 * passthrough. Classic never reaches this file: install.ts removes the frame hook altogether.
 *
 * Scene target: the approved spike's form (gfx-spike EnhancedGraphics.ts, ensureTargets), a
 * depth-stencil DepthTexture and `texture.colorSpace = SRGBColorSpace` with `isXRRenderTarget = true`,
 * with two refinements measured on the GPU (RTX 4080, 0x8602 dungeon, 2026-12-01):
 *  - STORAGE: 8-bit RGBA8 unless an enabled pass declares `hdr`. The canvas is 8-bit and rounds after
 *    every blended layer; a HalfFloat target keeps the extra precision, so where many blended layers
 *    stack (the dungeon floor glow) Classic drawn into HalfFloat came out 1-3/255 off on 0.6-1.3% of
 *    pixels, while the same draw into RGBA8 was bit-exact (max diff 0, twice). `internalFormat` is
 *    pinned to 'RGBA8': an sRGB-tagged 8-bit target would otherwise get SRGB8_ALPHA8 and encode twice.
 *    HalfFloat (the spike's storage) is for passes that need values above 1 (HDR bloom, grade).
 *  - MSAA follows the canvas: 4 samples when the context is antialiased, none when it is not
 *    (contextAntialias() off). Without it, edge pixels differ.
 * three.js honours a target's colour space (and the renderer's tone
 * mapping) only for the canvas or an XR target, so the scene target stores DISPLAY-encoded values,
 * byte for byte what the canvas would receive, and every world program keeps the cache key it has
 * in Classic (setProgram's outputColorSpace check). Several world shaders (fog applied after the
 * encode, the sky layers) are authored against the canvas encoding; with a linear target the sky
 * and fog turn lavender. The composite therefore does NOT encode again: its material includes no
 * colorspace or tonemapping chunk and is not tone mapped.
 *
 * Telemetry (renderer.info): three.js resets info.render at every renderer.render() call, so the
 * post passes and the composite would replace the world's draw calls and triangles with their own
 * (one full-screen triangle). The pipeline snapshots info.render after the world draw, lets the post
 * draws run with autoReset off, then writes the snapshot back: WorldReporter's drawStats and
 * RenderStats.getRendererInfo keep reporting the world draw exactly as in Classic. The post draws'
 * own cost is kept separately in `postStats` (calls and triangles of the last frame).
 *
 * Composite: an exact texel copy (texelFetch at the fragment's own pixel), never a filtered sample,
 * so the copy does not depend on interpolated texture coordinates landing on texel centres. It needs
 * the scene target at exactly the drawing-buffer size, which is why:
 *
 * Resize: the scene target always matches the drawing buffer. A size change reallocates at once:
 * a stale size would also put the indoor view's scissor rectangles (canvas pixels times the pixel
 * ratio) in the wrong place. Dynamic resolution moves the size often, so the previous target is kept
 * as a spare for REALLOC_DEBOUNCE_MS and taken back without a reallocation if the size returns.
 */
import * as THREE from 'three';
import type { GfxEffects, GfxState } from './contract.js';

/** How long the previous size's scene target is kept for reuse after a resize (ms). */
export const REALLOC_DEBOUNCE_MS = 500;

/** What an effect pass gets each frame. */
export interface GfxPassContext {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.Camera;
  /** The world's own frame: display-encoded colour plus its depth texture. Read-only for passes. */
  readonly sceneTarget: THREE.WebGLRenderTarget;
  /** The size every pipeline target has this frame (pixels). */
  readonly width: number;
  readonly height: number;
  readonly effects: Readonly<GfxEffects>;
}

/**
 * One post effect. Passes run between the scene render and the composite, lowest `order` first
 * (ties by registration order). Each enabled pass reads `input` and writes `output`, a pipeline-owned
 * target of the frame's size; the next pass reads what it wrote, and the composite reads the last one.
 */
export interface GfxPass {
  readonly id: string;
  readonly order: number;
  /** Whether the pass runs this frame (usually one effect flag). */
  enabled(effects: Readonly<GfxEffects>): boolean;
  /**
   * The pass needs a HalfFloat scene target (it reads or produces values above 1). While no enabled pass
   * does, the scene target is 8-bit, which reproduces Classic exactly (see the header).
   */
  readonly hdr?: boolean;
  render(ctx: GfxPassContext, input: THREE.Texture, output: THREE.WebGLRenderTarget): void;
  /** The pipeline's targets were (re)allocated at this size. */
  resize?(width: number, height: number): void;
  /** Free the pass's own GPU resources (the pipeline is going back to Classic). The pass stays registered. */
  dispose?(): void;
}

/** Draw calls and triangles of the last frame's post draws (passes and composite), kept out of renderer.info. */
export interface GfxPostStats { calls: number; triangles: number }

export interface GfxPipelineOptions {
  scene: () => THREE.Scene;
  camera: () => THREE.Camera;
  state: () => GfxState;
  /** Clock (ms); tests inject one. */
  now?: () => number;
}

const COMPOSITE_VERT = 'void main() { gl_Position = vec4( position.xy, 0.0, 1.0 ); }';
/** Exact copy of the input's texel at this pixel (see the header): no filtering, no encode. */
const COMPOSITE_FRAG = `
precision highp float;
uniform sampler2D tColor;
out highp vec4 pc_fragColor;
void main() {
	pc_fragColor = vec4( texelFetch( tColor, ivec2( gl_FragCoord.xy ), 0 ).rgb, 1.0 );
}`;

/** One triangle that covers clip space. */
function fullScreenGeometry(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, 3, 0, -1, -1, 0, 3, -1, 0], 3));
  return g;
}

/** The canvas's multisampling: 4 when the context is antialiased (three's MSAA target maximum used by the spike), else 0. */
function canvasSamples(renderer: THREE.WebGLRenderer): number {
  const attrs = (renderer as { getContext?: () => WebGL2RenderingContext }).getContext?.()?.getContextAttributes?.();
  return attrs && attrs.antialias === false ? 0 : 4;
}

interface RenderCounts { calls: number; triangles: number; points: number; lines: number; frame: number }

function readCounts(r: RenderCounts): RenderCounts {
  return { calls: r.calls, triangles: r.triangles, points: r.points, lines: r.lines, frame: r.frame };
}

function writeCounts(r: RenderCounts, c: RenderCounts): void {
  r.calls = c.calls; r.triangles = c.triangles; r.points = c.points; r.lines = c.lines; r.frame = c.frame;
}

export class GfxPipeline {
  private readonly passes: GfxPass[] = [];
  private registered = 0;
  private readonly passSeq = new WeakMap<GfxPass, number>();
  private readonly getScene: () => THREE.Scene;
  private readonly getCamera: () => THREE.Camera;
  private readonly getState: () => GfxState;
  private readonly now: () => number;

  private sceneRT: THREE.WebGLRenderTarget | null = null;
  /** Ping-pong outputs for the passes, allocated only once a pass runs. */
  private passRT: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget] | null = null;
  private quad: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial> | null = null;
  private readonly quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly size = new THREE.Vector2();
  /** The previous size's scene target, kept for reuse until `until`. */
  private spare: { rt: THREE.WebGLRenderTarget; until: number } | null = null;
  private readonly active: GfxPass[] = [];

  /** The last frame's post draws (not in renderer.info). */
  readonly postStats: GfxPostStats = { calls: 0, triangles: 0 };

  constructor(opts: GfxPipelineOptions) {
    this.getScene = opts.scene;
    this.getCamera = opts.camera;
    this.getState = opts.state;
    this.now = opts.now ?? (() => performance.now());
  }

  /** Register an effect pass. Returns its removal. */
  addPass(pass: GfxPass): () => void {
    if (this.passes.includes(pass)) return () => this.removePass(pass);
    this.passSeq.set(pass, this.registered++);
    this.passes.push(pass);
    this.passes.sort((a, b) => a.order - b.order || this.passSeq.get(a)! - this.passSeq.get(b)!);
    if (this.sceneRT) pass.resize?.(this.sceneRT.width, this.sceneRT.height);
    return () => this.removePass(pass);
  }

  private removePass(pass: GfxPass): void {
    const i = this.passes.indexOf(pass);
    if (i < 0) return;
    this.passes.splice(i, 1);
    pass.dispose?.();
  }

  /** The registered passes in run order (tests, debug). */
  get passIds(): string[] { return this.passes.map((p) => p.id); }

  /** Whether any GPU target is allocated. */
  get allocated(): boolean { return this.sceneRT !== null || this.passRT !== null || this.quad !== null; }

  /** The scene target's size, or null when none is allocated. */
  get targetSize(): { width: number; height: number } | null {
    return this.sceneRT ? { width: this.sceneRT.width, height: this.sceneRT.height } : null;
  }

  /**
   * One Enhanced frame: `draw` is the world's own render (one pass or the indoor view's passes),
   * redirected into the scene target, then the passes, then the composite to whatever target was
   * current (the canvas). The renderer's target, autoClear, toneMapping and info.autoReset are
   * restored whatever throws.
   */
  renderFrame(renderer: THREE.WebGLRenderer, draw: () => void): void {
    const prevTarget = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    const prevToneMapping = renderer.toneMapping;
    const info = renderer.info;
    const prevAutoReset = info.autoReset;
    let world: RenderCounts | null = null;
    try {
      const effects = this.getState().effects;
      const active = this.active;
      active.length = 0;
      let hdr = false;
      for (const p of this.passes) if (p.enabled(effects)) { active.push(p); if (p.hdr) hdr = true; }
      const sceneRT = this.ensureTargets(renderer, hdr);
      renderer.setRenderTarget(sceneRT);
      renderer.clear(true, true, true);
      draw();
      world = readCounts(info.render);
      info.autoReset = false;
      renderer.autoClear = true;

      let input: THREE.Texture = sceneRT.texture;
      if (active.length) {
        const ctx: GfxPassContext = {
          renderer, scene: this.getScene(), camera: this.getCamera(), sceneTarget: sceneRT,
          width: sceneRT.width, height: sceneRT.height, effects,
        };
        const pp = this.ensurePassTargets(sceneRT.width, sceneRT.height);
        for (let i = 0; i < active.length; i++) {
          const out = pp[i & 1];
          active[i].render(ctx, input, out);
          input = out.texture;
        }
      }

      const quad = this.ensureQuad();
      quad.material.uniforms.tColor.value = input;
      renderer.setRenderTarget(prevTarget);
      renderer.render(quad, this.quadCamera);
    } finally {
      if (world) {
        this.postStats.calls = info.render.calls - world.calls;
        this.postStats.triangles = info.render.triangles - world.triangles;
        writeCounts(info.render, world);
      }
      info.autoReset = prevAutoReset;
      renderer.toneMapping = prevToneMapping;
      renderer.autoClear = prevAutoClear;
      renderer.setRenderTarget(prevTarget);
    }
  }

  /** The scene target at exactly this frame's drawing-buffer size and storage (the previous one kept as a spare). */
  private ensureTargets(renderer: THREE.WebGLRenderer, hdr: boolean): THREE.WebGLRenderTarget {
    renderer.getDrawingBufferSize(this.size);
    const w = Math.max(1, Math.floor(this.size.x)), h = Math.max(1, Math.floor(this.size.y));
    const type = hdr ? THREE.HalfFloatType : THREE.UnsignedByteType;
    const fits = (rt: THREE.WebGLRenderTarget) => rt.width === w && rt.height === h && rt.texture.type === type;
    const cur = this.sceneRT;
    const now = this.now();
    if (cur && fits(cur)) {
      if (this.spare && now >= this.spare.until) { this.spare.rt.dispose(); this.spare = null; }
      return cur;
    }
    const spare = this.spare;
    this.spare = null;
    if (cur) this.spare = { rt: cur, until: now + REALLOC_DEBOUNCE_MS };
    if (spare && fits(spare.rt)) {
      this.sceneRT = spare.rt;
      for (const p of this.passes) p.resize?.(w, h);
      return spare.rt;
    }
    spare?.rt.dispose();
    const depth = new THREE.DepthTexture(w, h, THREE.UnsignedInt248Type);
    depth.format = THREE.DepthStencilFormat;
    const rt = new THREE.WebGLRenderTarget(w, h, {
      type, samples: canvasSamples(renderer), depthBuffer: true, stencilBuffer: true, depthTexture: depth,
    });
    // Display-encoded storage, like the canvas (see the header): sky and fog depend on it.
    rt.texture.colorSpace = THREE.SRGBColorSpace;
    if (!hdr) rt.texture.internalFormat = 'RGBA8';
    (rt as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget = true;
    this.sceneRT = rt;
    for (const p of this.passes) p.resize?.(w, h);
    return rt;
  }

  private ensurePassTargets(w: number, h: number): [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget] {
    const pp = this.passRT;
    if (pp && pp[0].width === w && pp[0].height === h) return pp;
    pp?.[0].dispose(); pp?.[1].dispose();
    const make = () => new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: false });
    this.passRT = [make(), make()];
    return this.passRT;
  }

  private ensureQuad(): THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial> {
    if (!this.quad) {
      const material = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: COMPOSITE_VERT, fragmentShader: COMPOSITE_FRAG, uniforms: { tColor: { value: null } },
        depthTest: false, depthWrite: false,
      });
      material.toneMapped = false;
      this.quad = new THREE.Mesh(fullScreenGeometry(), material);
      this.quad.frustumCulled = false;
    }
    return this.quad;
  }

  private freeTargets(): void {
    this.sceneRT?.dispose();
    this.sceneRT = null;
    this.spare?.rt.dispose();
    this.spare = null;
    if (this.passRT) { this.passRT[0].dispose(); this.passRT[1].dispose(); }
    this.passRT = null;
  }

  /** Free every GPU resource (back to Classic). Passes stay registered and free their own. */
  dispose(): void {
    this.freeTargets();
    if (this.quad) { this.quad.geometry.dispose(); this.quad.material.dispose(); }
    this.quad = null;
    for (const p of this.passes) p.dispose?.();
    this.postStats.calls = 0;
    this.postStats.triangles = 0;
  }
}
